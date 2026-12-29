"""Sources are read-only, explicitly chosen hypotheses scoped to one candidate."""
from __future__ import annotations

from copy import deepcopy
from types import SimpleNamespace

import pytest

from genshin_app.dsh_plugin_worker import counter_references, source_evidence
from genshin_app.dsh_plugin_worker.mechanism_evidence import _Page
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from genshin_app.dsh_plugin_worker.runtime_reference import counter_origins
from genshin_app.dsh_plugin_worker.source_sites import observations
from tests.test_dsh_plugin_counter_references import fixture as counter_fixture
from tests.test_dsh_plugin_evidence import _edit, _inspect, _read
from tests.test_dsh_plugin_worker import bind, call
from tests.test_dsh_plugin_worker import worker as worker  # noqa: PLC0414


def roster(rank=0):
    ref = {"db_character_id": 78, "version_line": "release", "skill_depot_id": 201}
    gear = {"character_ref": ref, "progression": {"constellation": rank}}
    return {"kind": "genshin-plan", "equipment_inputs": {"giver": gear}}


def catalog():
    refs = [{"kind": "talent", "slot": "C1", "source_id": 9, "status": "own_record"}]
    source = {"upstream_commit": "checked", "record_id": 9, "table": "AvatarTalentExcelConfigData"}
    return {"character": {"id": 78, "version_line": "release"},
            "depot_navigation": {"character_id": 78, "state": "ready",
                                 "depots": [{"skill_depot_id": 201, "references": refs}]},
            "talents": [{"character_id": 78, "id": 9, "level": 1, "version_line": "release", "desc_status": "present",
                             "desc_source": source, "desc_template": "Only under a condition."}]}


@pytest.fixture
def records(monkeypatch):
    data = catalog()
    monkeypatch.setattr(source_evidence, "_read_line", lambda *_: ("checked", {("character", 78): data}))
    return data


SOURCE = {"kind": "talent", "rank": 1, "record": 9}
LINK = {"mode": "effect", "source": SOURCE, "site": {"kind": "resource", "id": "R"}, "beneficiary": "other"}
QUERY = {"view": "evidence", "topic": "sources", "actor": "giver"}


def read(plan, link=None, result=None, **options):
    jobs = SimpleNamespace(database="fixture", database_stamp=(1, 2, 3, 4))
    q = {**QUERY, **options, **({"link": link} if link else {})}
    source_evidence.validate_sources(q, "run" if result else None)
    page = _Page(q, result is not None)
    before = deepcopy(plan)
    source_evidence.inspect_sources(jobs, plan, result, q, page)
    assert plan == before
    return page.finish()


def test_selection_document_scope_and_no_progress_side_effect(worker, records):
    first, second = bind(worker, "s-one"), bind(worker, "s-two")
    _edit(worker, first, roster())
    _edit(worker, second, roster(1))
    a = _read(worker, first, "sources", actor="giver", limit=1)
    b = _read(worker, second, "sources", actor="giver", limit=1)
    assert a["source_stamp"] != b["source_stamp"] and a["next_offset"] == 1
    assert a["items"][0]["facts"]["locked"] == [{"record": 9, "rank": 1}]
    assert b["items"][0]["facts"]["unlocked"] == [{"record": 9, "rank": 1}]
    assert "next_offset" not in _read(worker, first, "sources", actor="giver", offset=1, limit=1)
    assert _read(worker, first, "sources", actor="other")["items"][0]["state"] == "unknown"
    assert _inspect(worker, first, "sources", actor="giver", run_id="unspecified")["ok"] is False
    assert call(worker, "candidate.read", scope=first)["revision"] == 1


def test_whiteboard_and_unresolved_same_slot_or_missing_text(records):
    actor = {"id": "giver", "db_character_id": 78, "constellation": 0,
                 "character_ref": {"kind": "database", "database_id": 78, "entity_type": "character", "version_line": "release"}}
    board = {"kind": "genshin-whiteboard", "team": [actor]}
    assert read(board)["items"][0]["facts"]["locked"]
    depots = records["depot_navigation"]["depots"]
    depots.append(dict(depots[0], skill_depot_id=202))
    assert read(board)["items"][0]["state"] == "unknown"
    actor["character_ref"]["skill_depot_id"] = 201
    assert "counter_request" not in read(board)["items"][0]["facts"]
    refs = depots[0]["references"]
    refs.append(deepcopy(refs[0]))
    assert read(board)["items"][0]["facts"]["unresolved"] == list(range(1, 7))
    refs.pop()
    records["talents"][0]["desc_source"]["upstream_commit"] = "other"
    assert not read(board)["items"][0]["facts"]["locked"]
    board["team"].append(deepcopy(actor))
    assert read(board)["items"][0]["state"] == "unknown"


@pytest.mark.parametrize("mutation", [
    {"actor": ""}, {"actor": True}, {"actor": "\u0000"}, {"hit_index": 0},
    {"link": {}}, {"link": None}, {"link": dict(LINK, formula="a+b")},
    {"link": dict(LINK, times=SOURCE)}, {"link": dict(LINK, source=dict(SOURCE, rank=True))},
    {"link": dict(LINK, source=dict(SOURCE, rank=0))}, {"link": dict(LINK, source=dict(SOURCE, record=0))},
    {"link": dict(LINK, site={"kind": "path", "id": "../file"})},
    {"link": dict(LINK, mode="direct", basis="atk")}, {"link": dict(LINK, site=[])},
    {"link": dict(LINK, source={"kind": []})}, {"link": dict(LINK, trigger=False)},
])
def test_malformed_queries_cannot_select_arbitrary_paths_or_formulas(mutation):
    with pytest.raises(WorkerError):
        source_evidence.validate_sources({**QUERY, **mutation}, None)


def test_receiver_trigger_provider_and_payment_are_distinct(records):
    event = {"type": "energy_direct", "id": "R", "t": 3, "order": 7, "amounts": {"other": 20}, "action_id": "cast",
                 "source": "C1 note cannot identify a source"}
    plan = dict(roster(), rotation_model={"events": [event],
                "actions": [{"id": "cast", "ability_id": "a"}], "abilities": [{"id": "a", "character": "driver"}]})
    entry = dict(event, cycle=2, source_cycle=1, frontline="third", status="passed",
                 energy=[{"character": "other", "raw": 32, "gain": 0, "overflow": 32}])
    log = {"rotation_check": {"event_log": [entry]}}
    link = dict(LINK, trigger="driver")
    hit, = read(plan, link, log)["items"]
    f = hit["facts"]
    assert hit["state"] == "observed" and f["check"] == "locked" and f["condition_verified"] is False
    assert f["character"] == "giver" and f["action_owner"] == "driver" and f["beneficiary"] == "other"
    assert f["execution"]["frontline"] == "third" and f["execution"]["gain"] == 0
    assert f["execution"]["source_cycle"] == 1 and f["execution"]["cycle"] == 2
    assert read(plan, dict(link, beneficiary="driver"), log)["items"][0]["facts"]["check"] == "unbound"
    assert read(plan, dict(link, source=dict(SOURCE, record=10)))["items"][0]["facts"]["check"] == "missing_source"
    assert not source_evidence.source_pilot(plan, log)
    log["rotation_check"]["event_log"].append(deepcopy(entry))
    assert read(plan, link, log)["items"][0]["state"] == "unknown"


def test_spawn_and_credit_do_not_borrow_another_cycle():
    facts = {"resource": "energy_spawn", "action_id": "x"}
    log = [{"type": "energy_spawn", "id": "R", "action_id": "x", "cycle": 0, "source_cycle": 0, "status": "passed", "t": 0},
           {"type": "energy_credit", "id": "credit", "spawn_id": "R", "action_id": "x", "cycle": 1, "source_cycle": 1,
                "status": "passed", "t": 1, "energy": [{"character": "other", "gain": 8}]}]
    result = {"rotation_check": {"event_log": log}}
    assert len(list(observations({}, result, LINK, facts, None))) == 1
    log[1]["source_cycle"] = 0
    spawn, payment = observations({}, result, LINK, facts, None)
    assert "gain" not in spawn and payment["gain"] == 8 and payment["cycle"] == 1


def test_receipt_requires_matching_source_part_recipient_provider_and_frame():
    src = {"kind": "binding", "binding_id": "measured", "part_id": "p"}
    link = {"mode": "effect", "source": src, "site": {"kind": "panel", "actor": "other", "stat": "atk"}}
    binding = {"binding_id": "measured", "provider_character_id": "giver", "source_fingerprint": "sample",
                   "parts": [{"part_id": "p", "state": "resolved", "rule": {"kind": "mechanics", "rule_id": "A"}}],
                   "owner": {"kind": "manual"}}
    plan = {"kind": "genshin-plan", "effect_bindings": [binding],
            "mechanics_model": {"rules": [{"id": "A", "source_id": "measured:p", "owner": "giver", "effects": [{"id": "a"}]}]},
            "manual_template": {"characters": [{"id": "other", "stats": {"atk": 300}}]}}
    component = {"provider": "giver", "part_id": "measured:p", "effect_id": "a", "recipient": "other", "source_fingerprint": "effect"}
    classification = {"component": deepcopy(component), "effect_ref": {"kind": "rule", "rule_id": "A", "effect_id": "a"}}
    contribution = {"component": component, "stat": "atk", "evaluated_value": 20, "decision": "included"}
    receipt = {"receipt_id": "r", "status": "known", "query": {"frame": {"id": "f", "phase": "capture"}},
                   "contributions": [contribution]}
    result = {"attribute_ledger": {"receipts": [receipt], "declarations": {"effect_classifications": [classification]}}}
    facts = read(plan, link, result)["items"][0]["facts"]
    assert facts["execution"]["evaluated_value"] == 20 and facts["execution"]["phase"] == "capture"
    contribution["decision"] = "excluded"
    assert read(plan, link, result)["items"][0]["state"] == "unknown"
    contribution["decision"] = "included"
    component["provider"] = "other"
    assert read(plan, link, result)["items"][0]["state"] == "unknown"
    binding["provider_character_id"] = "other"
    assert read(plan, link)["items"][0]["facts"]["check"] == "missing_source"


def test_empty_reference_and_same_value_do_not_create_a_pilot(records):
    plan = roster()
    fixed = {"character": "giver", "id": "p", "damage_system": "stellar", "reaction": {"type": "stellar_superconduct", "layers": 0}}
    plan["manual_template"] = {"hits": [fixed]}
    assert not source_evidence.source_pilot(plan)
    plan["manual_template"]["hits"].append(dict(fixed, id="other", reaction={"type": "stellar_superconduct"}))
    item = source_evidence.source_pilot(plan)
    assert item["facts"]["pointer"].endswith("/1") and item["facts"]["explicit_pointer"].endswith("/0")
    assert item["state"] == "check" and "execution" not in item["facts"]
    assert read(plan, {"mode": "effect", "source": SOURCE})["items"][0]["facts"]["check"] == "locked"


def test_reverse_typed_references_use_provider_and_convert_index_once(records):
    plan = roster(1)
    plan["effect_bindings"] = [{"provider_character_id": "giver", "binding_id": "A",
        "owner": {"kind": "character_skill", "character_id": 78, "version_line": "release", "talent_id": 9}}]
    l = {"mode": "effect", "source": SOURCE}
    f = read(plan, l)["items"][0]["facts"]
    assert f["check"] == "references_only" and f["references"] == [{"binding_index": 0}]
    plan["effect_bindings"][0]["provider_character_id"] = "other"
    assert read(plan, l)["items"][0]["facts"]["check"] == "unbound"
    plan["manual_template"] = {"hits": [{"id": "hit", "character": "giver"}]}
    plan["hit_parameter_sources"] = [{"hit_id": "hit", "version_line": "release", "param_index": 3,
        "selection": {"character_id": 78, "slot": "skill", "constellation": 1}}]
    records["depot_navigation"]["depots"][0]["references"].append(
        {"kind": "skill", "slot": "skill", "source_id": 8, "status": "own_record"})
    records["skills"] = [{"id": 8, "character_id": 78, "version_line": "release", "slot": "skill",
        "desc_source": {"record_id": 8, "upstream_commit": "checked", "table": "AvatarSkillExcelConfigData"},
        "desc_template": "Test skill."}]
    l["source"] = {"kind": "skill", "slot": "skill", "skill_id": 8}
    assert read(plan, l)["items"][0]["facts"]["references"] == [{"parameter_index": 0, "param": 4, "hit_id": "hit"}]
    plan["hit_parameter_sources"][0]["selection"]["skill_depot_id"] = 999
    assert read(plan, l)["items"][0]["facts"]["check"] == "unbound"


def test_unavailable_form_reference_does_not_hide_the_actual_entered_value():
    plan = {"manual_template": {"hits": [{"id": "p", "character": "custom", "damage_system": "classic", "multiplier": .35}]}}
    facts = read(plan, {"mode": "effect", "source": SOURCE, "site": {"kind": "hit", "id": "p"}})["items"][0]["facts"]
    assert facts["check"] == "missing_source" and facts["entered"] == .35 and not facts["condition_verified"]


def test_disjoint_real_and_assumed_dynamic_zero_layers(records):
    plan = roster(1)
    binding = {"ability_id": "state", "character_id": "giver", "variant_id": "skill", "component_id": "n", "effective_level": 10}
    profile = {"ability_binding": binding, "parameters": {"component": "n", "multiplier": 3.4, "scaling_stat": "hp",
                                                           "reaction_type": "stellar_superconduct"}}
    plan.update(rotation_model={"actions": [{"id": "action", "ability_id": "state"}],
        "abilities": [{"id": "state", "action_type_id": "action.elemental_skill", "character": "giver", "variant": "skill", "effective_level": 10}]},
        mechanics_model={"special_reaction_events": [{"id": "E", "action_id": "action", "kind": "direct_stellar_damage",
                                                          "ability_profile": profile}]})
    link = {"mode": "effect", "source": SOURCE, "site": {"kind": "direct_event", "id": "E"}}
    f = read(plan, link)["items"][0]["facts"]
    assert f["input_basis"] == "hp_max" and f["route"] == "dynamic" and "layers" not in f and f["level"] == 10
    assert source_evidence.source_pilot(plan) is None
    binding["variant_id"] = "incorrect"
    assert "action_owner" not in read(plan, link)["items"][0]["facts"]


def test_command_staleness_rejected_after_read(worker, records, monkeypatch):
    scope = bind(worker)
    _edit(worker, scope, roster())
    original = source_evidence.inspect_sources

    def race(*args):
        original(*args)
        _edit(worker, scope, roster(1), 1)

    monkeypatch.setattr(source_evidence, "inspect_sources", race)
    answer = _inspect(worker, scope, "sources", actor="giver")
    assert not answer["ok"] and answer["error"]["code"] == "candidate_changed"
    assert call(worker, "candidate.read", scope=scope)["revision"] == 2


@pytest.mark.parametrize("extra", [
    {"examples": False}, {"examples": None}, {"examples": 1}, {"examples": True, "key": "not-allowed"},
    {"examples": True, "offset": 2}, {"examples": True, "offset": False},
])
def test_examples_are_explicit_first_page_only(extra):
    with pytest.raises(WorkerError):
        counter_origins(None, {"character_id": 3, "constellation": 0, **extra})


def test_samples_are_an_overlay_not_replacement(monkeypatch):
    closure, calls = counter_fixture(monkeypatch)
    req = {"character_id": 3, "constellation": 1, "limit": 1}
    plain = counter_references.counter_groups(None, closure, req, 0, 1)
    assert len(calls) == 2 and all(not c["relative_pointer"] for c in calls)
    calls.clear()
    extra = counter_references.counter_groups(None, closure, req, 0, 1, examples=True)
    examples = extra.pop("examples")
    assert plain == extra and examples["game_facts_verified"] is False
    assert len(calls) == 3 and len(examples["items"]) == 2
    assert examples["items"][0]["samples"][0]["interval"]["ability_default"] == .25
    assert examples["items"][1]["samples"][0]["value"]["status"] == "unresolved"
    assert all("examples" not in r["detail_request"] for r in examples["items"])
    def bad(*args):
        raise TypeError("invalid optional sample")
    monkeypatch.setattr(counter_references, "_examples", bad)
    fallback = counter_references.counter_groups(None, closure, req, 0, 1, examples=True)
    assert fallback.pop("examples")["status"] == "no_sample" and fallback == plain
    def stale(*args):
        raise WorkerError("database_changed", "stale")
    monkeypatch.setattr(counter_references, "_examples", stale)
    with pytest.raises(WorkerError, match="stale"):
        counter_references.counter_groups(None, closure, req, 0, 1, examples=True)


def test_step_pointer_and_zero_interval_no_implicit_hits(monkeypatch):
    def visit(fetch, db, closure, context, callback):
        source = {"source_path": "local", "json_pointer": "/r", "definition_kind": "modifier", "definition_id": "m"}
        root = {"modifierMixins": [{"modifierNameSteps": ["Blank", "Blank", "End"]}],
                "thinkInterval": 0, "onThinkInterval": [
                    dict(key="steps", value=0, useLimitRange=True, maxValue=0, **{"$type": "AddGlobalValue"}),
                    dict(key="other", value=1, **{"$type": "SetGlobalValue"})]}
        callback(source, {"definition_id": "m", "snapshot_id": "snapshot"}, root)
        return {"oversized": 1, "not_scanned": 2}

    monkeypatch.setattr(counter_references, "inspect_definitions", visit)
    closure = {"snapshot": {"version_line": "release", "snapshot_id": "snapshot"}, "definitions": []}
    result = counter_references.counter_groups(None, closure, {}, 0, 4, examples=True)
    assert result["scan"]["oversized"] and result["total"] == 1
    example, = result["examples"]["items"]
    assert example["samples"][0]["maxValue"] == example["samples"][0]["interval"] == {"literal": 0}
    assert example["steps"]["fragment_request"]["relative_pointer"] == "/modifierMixins/0/modifierNameSteps"
    assert "hits" not in example
