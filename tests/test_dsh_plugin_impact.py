"""Impact diagnostics preserve write, authorization and recovery paths."""

import json
from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker import impact_evidence as impact
from genshin_app.dsh_plugin_worker.service import Worker
from genshin_app.equipment.reviewed_effects import RESOURCE_WEAPONS
from genshin_engine.execution_control import ExecutionCancelled
from tests.test_dsh_plugin_evidence import _edit, _inspect, _read
from tests.test_dsh_plugin_run_diagnostics import submit
from tests.test_dsh_plugin_worker import bind, call, req, reviewed_plan_path
from tests.test_dsh_plugin_worker import worker as worker  # noqa: PLC0414


def plan(crit=0.8):
    wid = next(w for w, cfg in RESOURCE_WEAPONS.items() if cfg.endswith("GenerateBallWhenCritic"))
    return {
        "kind": "genshin-plan",
        "plan_id": "test-pair",
        "equipment_inputs": {"x": {"weapon": {"weapon_id": wid, "refinement": 5}}},
        "manual_template": {
            "characters": [{"id": "x", "stats": {"crit_rate": crit, "energy_recharge": 1.1}}],
            "hits": [{"id": "origin", "character": "x", "damage_system": "classic", "multiplier": 2}],
        },
        "mechanics_model": {
            "hit_patterns": [
                {"id": "ptr", "prototype_hit_id": "origin", "action_id": "cast", "offsets": [0.1], "orders": [1]}
            ]
        },
        "rotation_model": {
            "abilities": [{"id": "skill", "character": "x"}],
            "actions": [{"id": "cast", "ability_id": "skill", "start": 0}],
            "events": [
                {
                    "type": "energy_spawn",
                    "id": "drop",
                    "action_id": "cast",
                    "t": 0.1,
                    "source_kind": "weapon",
                    "particle_type": "particle",
                    "element": "clear",
                    "count_mode": "average",
                    "count": 2.4,
                    "repeat": {"mode": "once"},
                },
                {"id": "take", "type": "energy_credit", "spawn_id": "drop", "credit_at": 0.4, "count": 2.4},
            ],
        },
    }


def candidate(left, right):
    output = {}
    impact.capture_impact(
        output, {"revision": 2, "input_sha256": "d" * 64}, {"revision": 1, "input_sha256": "a" * 64}, left, right
    )
    return output.get("impact")


def test_declarations_and_internal_read_same_evidence_and_no_extra_history(worker, monkeypatch):
    scope = bind(worker)
    first = _edit(worker, scope, plan())
    assert _read(worker, scope, "impact")["reason"] == "no_adjacent_input"
    after = plan(0.9)
    after["manual_template"]["characters"][0]["stats"]["energy_recharge"] = 1.25
    second = _edit(worker, scope, after, 1)
    monkeypatch.setattr(worker.jobs, "get", lambda *_: pytest.fail("do not recover a run"))
    monkeypatch.setattr(worker.jobs, "matching_run", lambda *_: pytest.fail("implicit run lookup"))
    page = _read(worker, scope, "impact", limit=1)
    assert page["previous"] == first and page["next_offset"] == 1
    (item,) = page["items"]
    assert item["state"] == "declared"
    assert item["facts"]["reason"] == "income_dependency" and item["facts"]["quantity"] == 2.4
    assert item["facts"]["credit_count"] == 1
    tail = _read(worker, scope, "impact", offset=1)
    assert len(tail["items"]) == 2 and "next_offset" not in tail
    probe = {"action": "diagnostics", "request": {"view": "objective_draft", **second}}
    normal = call(worker, "candidate.inspect", probe, scope=scope)
    pilot = call(worker, "candidate.inspect", {**probe, "pilot_topics": ["impact"]}, scope=scope)
    hint = pilot.pop("pilot_facts")["impact"]
    assert normal == pilot and hint["state"] == "check" and hint["facts"]["previous"] == first
    assert _read(worker, scope, "impact", limit=1) == page
    assert call(worker, "candidate.read", scope=scope) == dict(second, plan=after)
    assert call(worker, "run.list", scope=scope)["recent"] == []


@pytest.mark.parametrize(
    "key", ["actor", "hit_index", "run", "previous", "pair", "anchor", "trials", "operations"]
)
def test_cannot_smuggle_other_queries(worker, key):
    scope = bind(worker)
    _edit(worker, scope, plan())
    assert not _inspect(worker, scope, "impact", **{key: "forbidden"})["ok"]


@pytest.mark.parametrize(
    "case",
    [
        "source",
        "fixed",
        "no_credit",
        "split_mismatch",
        "changed_drop",
        "changed_pickup",
        "clamped",
        "other",
        "weapon",
        "same",
        "duplicate",
        "executed",
        "replaced",
    ],
)
def test_conditional_crit_does_not_claim_a_trigger(case):
    original, updated = plan(0.8), plan(0.9)
    for p in original, updated:
        drop, credit = p["rotation_model"]["events"]
        if case == "source":
            del drop["source_kind"]
        elif case == "fixed":
            drop.update(count_mode="fixed", count=3)
            credit["count"] = 3
        elif case == "no_credit":
            p["rotation_model"]["events"].pop()
        elif case == "split_mismatch":
            p["rotation_model"]["events"].append(dict(credit, id="extra", count=1))
        elif case == "other":
            p["rotation_model"]["abilities"][0]["character"] = "y"
        elif case == "duplicate":
            p["rotation_model"]["actions"].append(dict(p["rotation_model"]["actions"][0]))
        elif case == "executed":
            drop["resource_cause"] = {"source_id": "special"}
    if case == "changed_drop":
        updated["rotation_model"]["events"][0]["count"] = 2.7
    elif case == "changed_pickup":
        updated["rotation_model"]["events"][1]["credit_at"] += 0.5
    elif case == "weapon":
        updated["equipment_inputs"]["x"]["weapon"]["weapon_id"] = 1
    elif case == "replaced":
        updated["equipment_inputs"]["x"]["character_ref"] = {"db_character_id": 1}
    elif case == "clamped":
        original, updated = plan(1.2), plan(1.1)
    elif case == "same":
        updated = plan()
    assert not candidate(original, updated)


def test_conservation_and_probabilities_use_engine_quantities():
    a, b = plan(), plan(0.9)
    for value in (a, b):
        drop, take = value["rotation_model"]["events"]
        take["count"] += 1e-13
    assert not candidate(a, b)
    for value in (a, b):
        drop, take = value["rotation_model"]["events"]
        take["count"] = drop["count"]
        drop["count_distribution"] = [{"count": 3, "probability": 1}]
    assert not candidate(a, b)
    for value in (a, b):
        value["rotation_model"]["events"][0]["count_distribution"] = [
            {"count": 0, "probability": 0.2},
            {"count": 3, "probability": 0.8},
        ]
    assert candidate(a, b)["facts"]["mode"] == "average"


def test_rotation_changes_are_distinct_when_the_manual_panel_did_not_change():
    a, b = plan(), plan()
    a["rotation_model"]["characters"] = [{"id": "x", "energy_recharge": 1.1}]
    b["rotation_model"]["characters"] = [{"id": "x", "energy_recharge": 1.5}]
    rows, _, _ = impact._projection(a, b, False)
    assert [fact["source_type"] for _, fact in rows] == ["rotation"]
    b["manual_template"]["characters"][0]["stats"]["energy_recharge"] = 1.5
    rows, _, _ = impact._projection(a, b, False)
    assert [fact["source_type"] for _, fact in rows] == ["panel"]


def test_split_credit_and_execution_order():
    a, b = plan(), plan(0.9)
    for p in a, b:
        rows = p["rotation_model"]["events"]
        rows[1]["count"] = 1
        rows.append(dict(rows[1], id="second", count=1.4))
    assert candidate(a, b)["facts"]["credit_count"] == 2
    credit = {
        "status": "passed",
        "type": "energy_credit",
        "t": 0.4,
        "cycle": 0,
        "spawn_id": "drop",
        "energy": [{"character": "x", "gain": 0.7, "overflow": 0.3}],
    }
    start = {
        "status": "passed",
        "type": "action",
        "action_id": "spend",
        "character": "x",
        "t": 0.4,
        "cycle": 0,
        "energy_admission": {"amount": 10},
    }
    log = [
        {"status": "passed", "type": "energy_spawn", "t": 0.1, "id": "drop", "cycle": 0},
        dict(credit, id="take"),
        start,
        dict(credit, id="second"),
    ]
    rows, _, _ = impact._projection(
        {"plan": a, "result": {}}, {"plan": b, "result": {"rotation_check": {"event_log": log}}}, True
    )
    observations = {f["event_id"]: f for state, f in rows if state == "observed"}
    assert observations["take"]["next_action_id"] == "spend" and not observations["take"]["after_same_tick_start"]
    assert observations["second"]["after_same_tick_start"] and "next_action_id" not in observations["second"]
    assert observations["take"]["overflow"] == 0.3


def sample():
    hit = {
        "id": "ptr:1",
        "character": "x",
        "t": 0.1,
        "expected": 200,
        "result_weight": 1,
        "count": 1,
        "damage_system": "classic",
        "explanation_ref": "e",
    }
    event = {
        "event_id": hit["id"],
        "character": "x",
        "t": 0.1,
        "source_ref": "s",
        "outcome": {"origin": "engine_formula"},
    }
    source = {
        "character": "x",
        "damage_system": "classic",
        "action_id": "cast",
        "ability_id": "skill",
        "target_id": "one",
        "cycle": 0,
        "lineage_status": "execution_bound",
    }
    return {
        "plan": plan(),
        "result": {"hits": [hit], "damage_explanations": {"events": {"e": event}, "sources": {"s": source}}},
    }


@pytest.mark.parametrize(
    "case", ["weight", "same_tick_order", "other_target", "ambiguous", "duplicate", "no_origin", "timing"]
)
def test_only_unique_same_source_identity_paired(case):
    a = sample()
    b = deepcopy(a)
    b["plan"]["manual_template"]["hits"][0]["multiplier"] = 1
    hit = b["result"]["hits"][0]
    hit.update(expected=100, result_weight=0.999999999999999)
    if case == "same_tick_order":
        b["plan"]["mechanics_model"]["hit_patterns"][0]["orders"] = [2]
    elif case == "other_target":
        b["result"]["damage_explanations"]["sources"]["s"]["target_id"] = "two"
    elif case == "ambiguous":
        b["plan"]["mechanics_model"]["hit_patterns"] *= 2
    elif case == "duplicate":
        b["result"]["hits"] *= 2
    elif case == "no_origin":
        b["result"]["damage_explanations"]["sources"] = {}
    elif case == "timing":
        hit["t"] = b["result"]["damage_explanations"]["events"]["e"]["t"] = 0.2
    rows, _, _ = impact._projection(a, b, True)
    (f,) = [f for _, f in rows if f["reason"] == "effect_sample"]
    if case == "weight":
        assert f["paired"] == f["changed"] == 1 and f["previous_expected"] == 200
    elif "hit_index" in f:
        assert not f.get("paired") and "previous_expected" not in f
    else:
        assert "previous_hit_index" in f


def test_pointer_missing_cancel_and_malformed_hint(worker, monkeypatch):
    scope = bind(worker)
    _edit(worker, scope, plan())
    _edit(worker, scope, plan(0.7), 1)
    request = {"action": "diagnostics", "request": {"view": "objective_draft"}}
    baseline = call(worker, "candidate.inspect", request, scope=scope)

    def crash(*_, **__):
        raise RuntimeError("auxiliary")

    monkeypatch.setattr(impact, "_projection", crash)
    assert call(worker, "candidate.inspect", dict(request, pilot_topics=["impact"]), scope=scope) == baseline

    def cancel():
        raise ExecutionCancelled()

    monkeypatch.setattr(impact, "check_execution_cancelled", cancel)
    with pytest.raises(ExecutionCancelled):
        impact.inspect_impact(
            worker.jobs,
            worker.scopes[scope],
            worker.jobs.candidate(worker.scopes[scope]),
            None,
            {"view": "evidence", "topic": "impact"},
        )


def test_different_plan_missing_or_invalid_history(worker):
    scope = bind(worker)
    _edit(worker, scope, plan())
    _edit(worker, scope, dict(plan(0.7), plan_id="other"), 1)
    assert _read(worker, scope, "impact")["reason"] == "no_adjacent_input"
    _edit(worker, scope, dict(plan(0.8), plan_id="other"), 2)
    with worker.jobs.connection() as db:
        db.execute("UPDATE candidate_history SET sha='corrupt' WHERE revision=2")
    assert _read(worker, scope, "impact")["reason"] == "no_adjacent_input"


def test_current_pair_rejects_a_replaced_left_input_during_read(worker, monkeypatch):
    scope = bind(worker)
    _edit(worker, scope, plan())
    _edit(worker, scope, plan(0.9), 1)
    fill = impact._fill

    def replace(*args):
        fill(*args)
        with worker.jobs.connection() as db:
            db.execute("UPDATE candidate_history SET input=? WHERE revision=1", (b"{}",))

    monkeypatch.setattr(impact, "_fill", replace)
    assert _inspect(worker, scope, "impact")["error"]["code"] == "progress_changed"


@pytest.mark.parametrize("mode", ["omitted", "layers", "factor", "dynamic", "different_result"])
def test_default_not_inferred_from_a_unit_coefficient(mode):
    current = sample()
    proto = current["plan"]["manual_template"]["hits"][0]
    event = current["result"]["hits"][0]
    source = current["result"]["damage_explanations"]["sources"]["s"]
    for item in proto, event, source:
        item["damage_system"] = "stellar"
    event["zones"] = {"system_factor": 1}
    proto["reaction"] = {"type": "stellar_superconduct"}
    if mode == "layers":
        proto["reaction"]["layers"] = 0
    elif mode == "factor":
        proto["reaction"]["factor"] = 1
    elif mode == "dynamic":
        del current["plan"]["manual_template"]["hits"][:]
        current["plan"]["mechanics_model"]["special_reaction_events"] = [{"kind": "direct_stellar_damage"}]
    elif mode == "different_result":
        event["zones"]["system_factor"] = 2
    rows, _, _ = impact._projection(None, current, True)
    assert bool(rows) == (mode == "omitted")


def test_saved_requires_current_and_prior_intact(tmp_path, accepted_source_database, monkeypatch):
    if not accepted_source_database.is_file():
        pytest.skip("accepted source database unavailable")
    runtime = Worker(accepted_source_database, tmp_path / "isolated", immutable_database=True)
    try:
        scope = bind(runtime)
        with runtime.jobs.database_read_scope():
            p = json.loads(reviewed_plan_path(accepted_source_database).read_bytes())
        prior = submit(runtime, scope, p, 0)
        now = submit(runtime, scope, p, 1)
        assert now["state"] == prior["state"] == "settled"
        page = _read(runtime, scope, "impact", run_id=now["run_id"])
        assert page["previous"]["run_id"] == prior["run_id"] and page["previous"]["revision"] == 1
        assert (
            _inspect(runtime, scope, "impact", run_id=prior["run_id"])["error"]["code"] == "matching_run_required"
        )
        request = {"action": "diagnostics", "request": {"view": "revision_review", "run_id": now["run_id"]}}
        original = call(runtime, "candidate.inspect", request, scope=scope)
        optional = call(runtime, "candidate.inspect", dict(request, pilot_topics=["impact"]), scope=scope)
        optional.pop("pilot_facts", None)
        assert original == optional
        with runtime.jobs.connection() as db:
            db.execute("UPDATE runs SET state='running' WHERE id=?", (prior["run_id"],))
        fill = impact._fill

        def late_completion(*args):
            fill(*args)
            with runtime.jobs.connection() as db:
                db.execute("UPDATE runs SET state='settled' WHERE id=?", (prior["run_id"],))

        with monkeypatch.context() as patch:
            patch.setattr(impact, "_fill", late_completion)
            assert _inspect(runtime, scope, "impact", run_id=now["run_id"])["error"]["code"] == "progress_changed"
        assert _read(runtime, scope, "impact", run_id=now["run_id"]) == page
        _edit(runtime, scope, p, 2)
        assert not runtime.dispatch(
            req(
                "candidate.inspect",
                {
                    "action": "diagnostics",
                    "request": {"view": "evidence", "topic": "impact", "run_id": now["run_id"]},
                },
                scope=scope,
            )
        )["ok"]
    finally:
        runtime.close()
