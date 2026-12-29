"""Opt-in reads of rule clauses, chosen parameter tables and matching saved hits."""

from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker import (
    damage_review,
    pilot_facts,
    protocol,
    selected_rules,
    source_evidence,
    source_parts,
    talent_inputs,
)
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from genshin_engine.execution_control import ExecutionCancelled, execution_control_scope
from tests.test_dsh_plugin_component_examples import casts
from tests.test_dsh_plugin_evidence import _edit, _inspect, _read
from tests.test_dsh_plugin_pilot_facts import frame
from tests.test_dsh_plugin_sources import QUERY, SOURCE, catalog, read, roster
from tests.test_dsh_plugin_worker import bind, call, req
from tests.test_dsh_plugin_worker import worker as worker  # noqa: PLC0414

PASSIVE = {"kind": "passive", "record": 981}
PARTS = {"mode": "parts", "source": PASSIVE}
SKILL = {"kind": "skill", "slot": "burst", "skill_id": 654, "level": 8, "param": 2}
QUESTION = {
    "mode": "parameter",
    "source": SKILL,
    "site": {"kind": "hit", "id": "P"},
    "basis": "atk",
}
TEXT = (
    r"获得{LINK#N77}印记{/LINK}时，攻击力提高12.3%（同刻。限一次）。\n"
    "处于状态时，还会使当前场上角色增伤20%。\n此外，满足条件后恢复{param2:F1P}。"
)


@pytest.fixture
def records(monkeypatch):
    data = catalog()
    refs = data["depot_navigation"]["depots"][0]["references"]
    refs += [
        {
            "kind": "inherent_skill",
            "status": "own_record",
            "source_id": 98,
            "raw_sources": [{"proud_skill_id": 981}],
        },
        {"kind": "skill", "status": "own_record", "source_id": 654, "slot": "burst"},
    ]
    data["talents"][0].update(
        desc_template=r"{LINK#P981}印记{/LINK}改为造成原本130%的伤害。持续5秒。",
        param_list=[1.3, 5],
    )
    data["extra_info"] = [
        {
            "id": 22,
            "target_id": 78,
            "source_id": 98,
            "info_type": "inherent_skill",
            "proud_skill_group_id": 98,
            "version_line": "release",
            "desc_status": "present",
            "desc_template": TEXT,
            "desc_source": {
                "table": "ProudSkillExcelConfigData",
                "upstream_commit": "checked",
                "record_id": 981,
            },
        }
    ]
    data["skills"] = [
        {
            "id": 654,
            "character_id": 78,
            "slot": "burst",
            "version_line": "release",
            "desc_status": "present",
            "desc_template": r"施放时可获得{LINK#N77}印记{/LINK}。",
            "desc_source": {
                "table": "AvatarSkillExcelConfigData",
                "upstream_commit": "checked",
                "record_id": 654,
            },
        }
    ]
    monkeypatch.setattr(
        source_evidence, "_read_line", lambda *_: ("checked", {("character", 78): data})
    )
    return data


def selected(plan):
    f = read(plan, effects=PARTS)["items"][1]["facts"]
    return {"mode": "match", "source": PASSIVE, "component": f["component"]}


def test_whiteboard_actual_record_and_component_bound_to_text_form_and_actor(
    worker, records
):
    scope = bind(worker)
    board = {
        "kind": "genshin-whiteboard",
        "team": [
            {
                "id": "giver",
                "constellation": 0,
                "db_character_id": 78,
                "character_ref": {
                    "kind": "database",
                    "database_id": 78,
                    "entity_type": "character",
                    "version_line": "release",
                },
            }
        ],
    }
    _edit(worker, scope, board)
    first = _read(worker, scope, "sources", actor="giver", effects=PARTS, limit=1)
    assert first["checked"] == 3 and first["next_offset"] == 1
    f = first["items"][0]["facts"]
    assert f["locator"] == {
        "section": "extra_info",
        "record": 981,
        "ordinal": 1,
        "total": 3,
    }
    assert f["text"] == "获得印记时，攻击力提高12.3%（同刻。限一次）。"
    assert f["related"] == [
        {"source": SOURCE, "check": "locked", "basis": "reference"},
        {
            "source": {"kind": "skill", "slot": "burst", "skill_id": 654},
            "check": "selected",
            "basis": "term_only",
        },
    ]
    more = _read(worker, scope, "sources", actor="giver", effects=PARTS, offset=1)
    x, y = [i["facts"] for i in more["items"]]
    assert (
        x["context"] == f["text"]
        and "场上" in x["text"]
        and "{param2:F1P}" in y["text"]
    )
    assert len({i["component"] for i in [x, y, f]}) == 3 and not x["condition_verified"]
    for e in (selected(board), QUESTION):
        assert (
            _inspect(worker, scope, "sources", actor="giver", effects=e)["error"][
                "code"
            ]
            == "native_plan_required"
        )
    _edit(worker, scope, roster(), 1)
    old = selected(roster())
    assert read(roster(), effects=old)["items"][0]["facts"]["check"] == "unbound"
    assert (
        read(roster(), effects={**PARTS, "source": dict(PASSIVE, record=22)})["items"][
            0
        ]["state"]
        == "unknown"
    )
    records["extra_info"][0]["desc_template"] += "文字变更。"
    assert (
        _inspect(worker, scope, "sources", actor="giver", effects=old)["error"]["code"]
        == "source_component_changed"
    )
    records["extra_info"][0]["desc_template"] = TEXT
    renamed = roster()
    renamed["equipment_inputs"]["other"] = renamed["equipment_inputs"].pop("giver")
    with pytest.raises(WorkerError, match="分项键"):
        read(renamed, actor="other", effects=old)
    records["depot_navigation"]["depots"].append(
        dict(records["depot_navigation"]["depots"][0], skill_depot_id=999)
    )
    changed = roster()
    changed["equipment_inputs"]["giver"]["character_ref"]["skill_depot_id"] = 999
    with pytest.raises(WorkerError, match="分项键"):
        read(changed, effects=old)
    assert call(worker, "candidate.read", scope=scope)["revision"] == 2


def test_large_and_unbalanced_templates_return_locations_not_half_a_condition(records):
    for template in (
        "前提" * 600 + "增伤10%。",
        "括号内（第一句。另一句。",
        "{unsupported:bad}20%。",
    ):
        records["extra_info"][0]["desc_template"] = template
        f = read(roster(), effects=PARTS)["items"][0]["facts"]
        assert "text" not in f and f["component"].startswith("v1_") and "locator" in f
    records["extra_info"].append(deepcopy(records["extra_info"][0]))
    assert read(roster(), effects=PARTS)["items"][0]["facts"]["check"] == "unresolved"


@pytest.mark.parametrize("newline", [r"\n", "\n", "\r\n"])
def test_parts_keep_the_list_heading_but_do_not_attach_one_branch_to_a_new_paragraph(
    records, newline
):
    heading = "施放后，按状态分别获得以下效果："
    records["extra_info"][0]["desc_template"] = newline.join(
        [
            heading,
            "·甲状态提高攻击力。持续5秒。",
            "·乙状态提高防御力。",
            "  ",
            "此外，全队伤害提高5%。",
        ]
    )
    items = read(roster(), effects=PARTS, limit=8)["items"]
    first, a, more, b, extra = [item["facts"] for item in items]
    assert first["text"] == a["context"] == b["context"] == heading
    assert more["context"] == a["text"]
    assert "context" not in extra and extra["text"] == "此外，全队伤害提高5%。"
    assert extra["locator"]["ordinal"] == extra["locator"]["total"] == 5
    assert len({item["facts"]["component"] for item in items}) == 5


def test_preflight_selects_the_clause_with_the_active_reference(records, monkeypatch):
    monkeypatch.setattr(source_parts, "perf_counter", lambda: 0)
    records["talents"][0]["desc_template"] = (
        r"依选择获得以下效果：\n·{LINK#P123}另一项{/LINK}提高10%。\n"
        r"·{LINK#P981}印记{/LINK}额外提高20%。"
    )
    plan = roster(1)
    loaded = [("giver", ("release", "checked", {("character", 78): records}))]
    part = read(plan, effects={"mode": "parts", "source": SOURCE})["items"][2]["facts"]
    draft = {"revision": 1, "input_sha256": "a" * 64}
    line = source_parts.preflight_line(plan, loaded, draft)
    assert line["source"] == SOURCE and line["locator"]["ordinal"] == 3
    assert line["component"] == part["component"]
    assert line["context"] == part["context"] == "依选择获得以下效果："
    assert line["text"] == part["text"] == "·印记额外提高20%。"
    assert len(protocol.json_bytes(line)) <= 1024
    assert source_parts.preflight_line(roster(0), loaded, draft)["source"] == PASSIVE


@pytest.mark.parametrize(
    "effects",
    [
        None,
        [],
        {"mode": "path"},
        dict(PARTS, site={}),
        dict(PARTS, source={"kind": "binding", "binding_id": "a", "part_id": "b"}),
        dict(QUESTION, source=dict(SKILL, param=0)),
        dict(QUESTION, times=SOURCE),
        dict(QUESTION, basis="unknown"),
        dict(QUESTION, site={"kind": "buff", "buff_id": "x", "effect_id": "a"}),
        dict(QUESTION, computed=1),
        dict(QUESTION, source=dict(SKILL, checked_ranks=[1, 1])),
        {"mode": "match", "source": SOURCE, "component": "old"},
        {
            "mode": "match",
            "source": SOURCE,
            "component": "v1_" + "a" * 64,
            "trigger": {"path": "x"},
        },
    ],
)
def test_no_extensions_outside_the_closed_query(effects):
    with pytest.raises(WorkerError):
        source_evidence.validate_sources(dict(QUERY, effects=effects), None)


def test_invalid_combinations_and_private_options(worker):
    scope = bind(worker)
    for e in (
        PARTS,
        {"mode": "match", "source": SOURCE, "component": "v1_" + "a" * 64},
    ):
        with pytest.raises(WorkerError):
            source_evidence.validate_sources(dict(QUERY, effects=e), "run")
        with pytest.raises(WorkerError):
            source_evidence.validate_sources(dict(QUERY, effects=e, link={}), None)
    expected = {
        "candidate.inspect.evidence.sources.effects.v1",
        "candidate.preflight.source_effects.v1",
        "candidate.progress.source_effects.v1",
    }
    assert expected.issubset(call(worker, "runtime.hello")["features"])
    for method in ("candidate.progress", "candidate.preflight"):
        for bad in (1, 0, False, None, {}, "true"):
            assert (
                worker.dispatch(req(method, {"source_effects": bad}, scope=scope))[
                    "error"
                ]["code"]
                == "invalid_request"
            )
    for opts in ({}, {"pilot_topics": ["requirements"]}):
        assert not worker.dispatch(
            req("candidate.progress", {**opts, "source_effects": True}, scope=scope)
        )["ok"]
    assert "pilot_facts" not in call(
        worker,
        "candidate.progress",
        {"pilot_topics": ["sources"], "source_effects": True},
        scope=scope,
    )


def test_source_references_are_not_per_sentence_and_typed_attributes_do_not_prove_conditions(
    records,
):
    plan = roster()
    plan["effect_bindings"] = [
        {
            "provider_character_id": "giver",
            "binding_id": "a",
            "owner": {
                "kind": "character_skill",
                "character_id": 78,
                "version_line": "release",
                "proud_skill_group_id": 98,
            },
        }
    ]
    plan["manual_template"] = {
        "characters": [{"id": "other", "stats": {"atk": 312}}],
        "buffs": [
            {
                "id": "boost",
                "start": 1,
                "end": 2,
                "scope": "frontline",
                "effects": [
                    {
                        "id": "atk",
                        "stat": "atk",
                        "value": 0.2,
                        "zone": "stat_pct",
                        "applies_to": {"mode": "types", "damage_type_ids": ["type"]},
                    }
                ],
            }
        ],
    }
    plan["rotation_model"] = {
        "events": [
            {"id": "x", "type": "energy_direct", "amounts": {"other": 2}, "t": 1}
        ]
    }
    q = selected(plan)
    row = read(plan, effects=q)["items"][0]["facts"]
    assert (
        row["reference_scope"] == "source"
        and row["check"] == "references_only"
        and row["reference_count"] == 1
    )
    assert row["reference"] == {"binding_index": 0}
    opt = dict(
        q,
        site={"kind": "buff", "buff_id": "boost", "effect_id": "atk"},
        trigger="x",
        beneficiary="other",
    )
    f = read(plan, effects=opt)["items"][0]["facts"]
    assert f["trigger"]["index"] == 0 and f["trigger"]["type"] == "energy_direct"
    assert f["scope"] == "current_input" and f["effect_scope"] == "frontline"
    assert f["value"] == 0.2 and f["stat"] == "atk" and not f["condition_verified"]
    assert f["filters"] == {"damage_type_ids": ["type"]}
    for alt in (
        {"beneficiary": "foreign"},
        {"trigger": "t>1"},
        {"trigger": "/manual_template"},
    ):
        with pytest.raises(WorkerError):
            read(plan, effects={**opt, **alt})
    panel = dict(q, site={"kind": "panel", "actor": "other", "stat": "atk"})
    sample = read(plan, effects=panel, result={"attribute_ledger": {}})["items"][0]
    assert (
        sample["state"] == "unknown"
        and sample["facts"]["value"] == 312
        and "sample" not in sample["facts"]
    )
    event = {
        "id": "x",
        "type": "energy_direct",
        "t": 1,
        "status": "passed",
        "cycle": 0,
        "source_cycle": 0,
        "energy": [{"character": "other", "gain": 2, "overflow": 0}],
    }
    resource = dict(q, site={"kind": "resource", "id": "x"}, beneficiary="other")
    d = read(plan, effects=resource, result={"rotation_check": {"event_log": [event]}})[
        "items"
    ][0]
    assert (
        d["state"] == "observed" and d["facts"]["evidence_path"] == "resource_observed"
    )
    assert d["facts"]["sample"]["gain"] == 2 and not d["facts"]["condition_verified"]


def test_explicit_match_locations_require_real_rule_and_adopted_receipt(records):
    plan = roster()
    plan["effect_bindings"] = [
        {
            "binding_id": "b",
            "provider_character_id": "giver",
            "owner": {
                "kind": "character_skill",
                "character_id": 78,
                "version_line": "release",
                "proud_skill_group_id": 98,
            },
            "parts": [
                {
                    "part_id": "p",
                    "state": "resolved",
                    "rule": {"kind": "mechanics", "rule_id": "R"},
                }
            ],
        }
    ]
    plan["manual_template"] = {"characters": [{"id": "other", "stats": {"atk": 300}}]}
    plan["mechanics_model"] = {
        "rules": [
            {"id": "R", "owner": "giver", "source_id": "b:p", "effects": [{"id": "e"}]}
        ]
    }
    query = selected(plan)
    declared = read(plan, effects=query)["items"][0]["facts"]
    assert declared["reference_sites"] == [
        {"kind": "rule", "rule_id": "R", "effect_id": "e"}
    ]
    component = {
        "provider": "giver",
        "part_id": "b:p",
        "effect_id": "e",
        "recipient": "other",
        "source_fingerprint": "effect",
    }
    classification = {
        "component": deepcopy(component),
        "effect_ref": {"kind": "rule", "rule_id": "R", "effect_id": "e"},
    }
    contribution = {
        "component": component,
        "stat": "atk",
        "evaluated_value": 20,
        "decision": "included",
    }
    receipt = {
        "receipt_id": "q",
        "status": "known",
        "query": {"frame": {"id": "f", "phase": "capture"}},
        "contributions": [contribution],
    }
    result = {
        "attribute_ledger": {
            "receipts": [receipt],
            "declarations": {"effect_classifications": [classification]},
        }
    }
    opt = dict(query, site={"kind": "panel", "actor": "other", "stat": "atk"})
    observed = read(plan, effects=opt, result=result)["items"][0]["facts"]
    assert (
        observed["evidence_path"] == "receipt_included"
        and observed["sample"]["binding_id"] == "b"
    )
    assert (
        observed["sample"]["evaluated_value"] == 20
        and observed["value"] == 300
        and not observed["condition_verified"]
    )
    contribution["decision"] = "excluded"
    assert read(plan, effects=opt, result=result)["items"][0]["state"] == "unknown"
    plan["mechanics_model"]["rules"][0]["owner"] = "other"
    assert "reference_sites" not in read(plan, effects=query)["items"][0]["facts"]


def _parameter_case(monkeypatch, value):
    plan = roster(1)
    plan.update(
        manual_template={
            "hits": [
                {
                    "id": "P",
                    "character": "giver",
                    "damage_system": "classic",
                    "multiplier": value,
                }
            ]
        },
        rotation_model={
            "abilities": [
                {
                    "id": "ability",
                    "character": "giver",
                    "variant": "trigger",
                    "action_type_id": "action.elemental_skill",
                    "effective_level": 13,
                }
            ],
            "actions": [{"id": "cast", "ability_id": "ability"}],
        },
        mechanics_model={"hit_events": [{"hit_id": "P", "action_id": "cast"}]},
    )
    table = {
        "param_list": [1, 0.5],
        "parameter_references": {
            "items": [
                {
                    "text": "特殊段|{param2:F1P}*5",
                    "references": [{"index": 1, "format": "F1P", "raw_value": 0.5}],
                }
            ]
        },
    }

    def lookup(self, actor, slot, skill, path, level, ranks):
        assert (actor, slot, skill) == ("giver", "burst", 654)
        return 8, table

    monkeypatch.setattr(talent_inputs.TalentInputs, "_table", lookup)
    return plan, table


def test_table_independent_of_action_same_value_is_arithmetic_only(
    records, monkeypatch
):
    plan, table = _parameter_case(monkeypatch, 0.65)

    def facts(q):
        return read(plan, effects=q)["items"][0]["facts"]

    f = facts(QUESTION)
    assert f["cast_slot"] == "skill" and f["level"] == 13 and f["table_level"] == 8
    assert (
        f["check"] == "different"
        and f["computed"] == 0.5
        and f["parameter_label"].endswith("*5")
    )
    assert (
        facts(dict(QUESTION, source=dict(SKILL, level=13)))["check"]
        == "unresolved_parameter"
    )
    product = dict(QUESTION, times=dict(SOURCE, param=1))
    assert (
        facts(product)["check"] == "arithmetic_only"
        and not facts(product)["condition_verified"]
    )
    assert (
        facts(dict(QUESTION, times=dict(SOURCE, param=2)))["check"]
        == "unresolved_parameter"
    )
    records["talents"][0].update(desc_template="增益提高{param1:F1P}。")
    assert facts(product)["check"] == "unresolved_parameter"
    records["talents"][0].update(desc_template="改为原本的{param1:F1P}。")
    assert facts(product)["check"] == "arithmetic_only"
    plan["equipment_inputs"]["giver"]["progression"]["constellation"] = 0
    assert facts(product)["check"] == "locked" and "computed" not in facts(product)
    assert facts(QUESTION)["check"] == "different"
    table["parameter_references"]["items"][0]["text"] = (
        "分量" * 70 + "|{param2:F1P}防御力"
    )
    assert (
        facts(QUESTION)["check"] == "incompatible"
        and facts(QUESTION)["label_basis"] == "def"
    )
    plan["manual_template"]["hits"][0]["count"] = 3
    assert "computed" not in facts(QUESTION)
    plan["mechanics_model"]["hit_events"] = []
    plan["mechanics_model"]["hit_patterns"] = [
        {
            "id": k,
            "prototype_hit_id": "P",
            "action_id": k,
            "offsets": [1],
            "orders": [2],
        }
        for k in ("cast", "other")
    ]
    assert facts(QUESTION)["candidate_actions"] == [
        "cast",
        "other",
    ] and "computed" not in facts(QUESTION)


def test_locked_assumption_and_exact_saved_hit_are_separate_evidence(records):
    data = casts()
    plan, result = data["plan"], data["result"]
    plan.update(roster())
    plan["manual_template"] = {
        "hits": [
            {
                "id": "0",
                "character": "caster",
                "damage_system": "classic",
                "multiplier": 1.3,
            }
        ],
        "characters": [{"id": "caster"}],
    }
    plan["mechanics_model"] = {"hit_events": [{"hit_id": "0", "action_id": "right"}]}
    hit = result["hits"][0]
    hit.update(zones={"base_mult": 1, "resistance": 0.88, "other": 5}, snapshot_at=0)
    log = {
        "type": "mechanics_hit",
        "status": "passed",
        "id": "0",
        "t": hit["t"],
        "source_cycle": 0,
        "action_id": "right",
        "frontline": "other",
        "order": 4,
    }
    result["rotation_check"]["event_log"].append(log)
    part = read(plan, effects={"mode": "parts", "source": SOURCE})["items"][0]["facts"]
    e = {
        "mode": "match",
        "source": SOURCE,
        "component": part["component"],
        "site": {"kind": "hit", "id": "0"},
        "beneficiary": "caster",
    }
    item = read(plan, effects=e, result=result)["items"][0]
    f = item["facts"]
    assert (
        item["state"] == "observed"
        and f["check"] == "locked"
        and not f["condition_verified"]
    )
    assert f["evidence_path"] == "site_observed" and f["sample"]["frontline"] == "other"
    assert (
        f["sample"]["zones"] == {"base_mult": 1, "resistance": 0.88}
        and f["sample"]["target_id"] == "T"
    )
    assert f["sample"]["hit_index"] == f["sample"]["snapshot_at"] == 0
    log["id"] = "unrelated"
    assert (
        "frontline"
        not in read(plan, effects=e, result=result)["items"][0]["facts"]["sample"]
    )
    hit["target_id"] = "wrong"
    assert read(plan, effects=e, result=result)["items"][0]["state"] == "unknown"


def test_preflight_reuses_one_read_and_loses_only_the_projection_on_failure(
    records, monkeypatch
):
    calls = []

    def serve(*_):
        calls.append(True)
        return "checked", {("character", 78): records}

    monkeypatch.setattr(selected_rules, "_read_line", serve)
    monkeypatch.setattr(
        source_evidence, "_read_line", lambda *_: pytest.fail("second SQL query")
    )
    plan, loaded = roster(), []
    public = selected_rules.selected_rules(plan, "database", loaded=loaded)
    draft = {"revision": 1, "input_sha256": "a" * 64}
    line = source_parts.preflight_line(plan, loaded, draft)
    assert len(calls) == 1 and len(protocol.json_bytes(public)) <= 4096
    assert (
        line["source"] == PASSIVE
        and line["locator"]["ordinal"] == 2
        and len(protocol.json_bytes(line)) <= 1024
    )
    assert line["text"].endswith("20%。") and "component" not in public
    with pytest.raises(ExecutionCancelled), execution_control_scope(lambda: True):
        source_parts.preflight_line(plan, loaded, draft)
    with monkeypatch.context() as clock:
        clock.setattr(source_parts, "perf_counter", iter([0, 0.013]).__next__)
        assert source_parts.preflight_line(plan, loaded, draft) is None
    monkeypatch.setattr(source_parts, "components", lambda *_, **__: 1 / 0)
    assert source_parts.preflight_line(plan, loaded, draft) is None
    assert selected_rules.selected_rules(plan, "database") == public


def test_optional_ranges_require_complete_coverage_and_explained_sample():
    sample = {
        "explained": True,
        "hit_index": 1,
        "event_id": "evt",
        "zones": {"base_bonus": 1, "elevate": 1.5},
    }
    group = {
        "system": "lunar",
        "rows": 3,
        "amount": 20,
        "sample": sample,
        "ranges": {
            "base_bonus": {"rows": 2, "min": 1, "max": 1},
            "elevate": {"rows": 3, "min": 1, "max": 1.5},
        },
    }
    execution = {
        "damage_examples": {
            "basis": "saved_hit_zones",
            "acceptance_effect": "none",
            "examples": [group],
        },
        "by_system": {"lunar": 20},
    }
    assert damage_review.zone_candidate(execution)["facts"]["ranges"] == {
        "elevate": [1, 1.5]
    }
    run = {
        "run_id": "r",
        "state": "settled",
        "calculation_currency": "current",
        "calculation_status": "complete",
        "can_accept": True,
        "artifact_sha256": "e" * 64,
        "input_revision": 1,
        "input_sha256": "a" * 64,
    }
    reply = {
        "revision": 1,
        "input_sha256": "a" * 64,
        "execution": execution,
        "run": run,
        "task_review": {
            "report_basis": {"binding": "bound", "result_fingerprint": "b" * 64}
        },
    }
    plan = roster()

    def get(enabled):
        return pilot_facts.with_progress(
            deepcopy(reply),
            ("sources",),
            {"plan": plan},
            [],
            {"result": {}},
            {},
            source_effects=enabled,
        )

    assert get(False) == reply
    assert get(True)["pilot_facts"]["sources"]["reason"] == "observed_zone_range"
    run["input_revision"] = 2
    assert get(True) == reply
    run["input_revision"] = 1
    sample["explained"] = False
    assert get(True) == reply
    sample["explained"] = True
    plan["manual_template"] = {
        "hits": [
            {
                "id": "H",
                "character": "x",
                "damage_system": "stellar",
                "reaction": {"type": "stellar_superconduct"},
            }
        ]
    }
    assert get(True)["pilot_facts"]["sources"]["reason"] == "beneficiary_sample"


def test_private_preflight_projection_never_displaces_required_bytes(monkeypatch):
    raw = {"ok": True, "request_id": "x", "data": {"public": '中文"'}}
    monkeypatch.setattr(protocol, "MAX_FRAME", len(protocol.json_bytes(raw)))
    assert (
        frame({**raw, "data": {**raw["data"], "source_effects": {"text": "extra"}}})
        == raw
    )
