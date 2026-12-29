"""Reaction timing comes only from actual executed events. No authored energy."""
from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker.protocol import WorkerError
from genshin_app.dsh_plugin_worker.reaction_window import reaction_window


def _reaction(t, kind="melt", owner="a", target="one", **extra):
    return {"t": t, "cycle": 0, "type": "elemental_reaction", "reaction_type": kind,
            "status": "executed", "trigger_owner": owner, "target_id": target, **extra}


def _sample():
    return {"result": {"damage_report_window": {"start": 0, "end": 10.25, "status": "complete",
                                                "boundary": "inclusive_time"},
                       "mechanics_trace": [_reaction(.25), _reaction(.25, target="two"),
                                           _reaction(5.249999, "swirl", "b"),
                                           _reaction(5.25, "swirl", "b", commit_state="committed"),
                                           _reaction(7, cycle=1), _reaction(7, status="suppressed"),
                                           _reaction(8, commit_state="proposed"),
                                           _reaction(9, type="reaction_damage"),
                                           _reaction(10.25), _reaction(10.250001)]}}


Q = {"view": "reaction_window", "reaction_types": ["melt", "swirl"], "cooldown": 5}


def test_multiple_enemies_and_reaction_types_share_one_clock_across_pages():
    data = _sample()
    original = deepcopy(data)
    summary = reaction_window(data, {"view": "reaction_window"})
    assert summary["observed"] == {"melt": 3, "swirl": 2}
    assert summary["excluded"] == {"other_cycle_or_unexecuted": 2, "uncommitted": 1, "after_cutoff": 1}
    first = reaction_window(data, {**Q, "limit": 1})
    assert first["opportunities"] == 3 and first["matched"] == 5
    assert first["items"][0]["target_id"] == "one" and first["items"][0]["trace_index"] == 0
    second = reaction_window(data, {**Q, "offset": first["next_offset"]})
    assert [e["t"] for e in second["items"]] == [5.25, 10.25]
    assert second["next_offset"] is None and not second["game_facts_verified"]
    assert data == original


def test_filter_before_scheduling_and_distinguish_missing_types():
    data = _sample()
    result = reaction_window(data, {**Q, "ready_at": 1})
    assert [e["t"] for e in result["items"]] == [5.249999, 10.25]
    only = reaction_window(data, {**Q, "target_id": "two", "trigger_owner": "a"})
    assert only["matched"] == 1 and only["items"][0]["trace_index"] == 1
    empty = reaction_window(data, {**Q, "reaction_types": ["other"]})
    assert empty["not_observed"] == ["other"] and empty["opportunities"] == 0


@pytest.mark.parametrize("invalid", [{"cooldown": True}, {"cooldown": -5}, {"cooldown": 0},
                                     {"reaction_types": ["melt", "melt"]}, {"offset": 4},
                                     {"ready_at": .0000001}, {"limit": 41}, {"write_back": True}])
def test_bad_hypotheses_are_rejected(invalid):
    with pytest.raises(WorkerError):
        reaction_window(_sample(), {**Q, **invalid})


def test_pending_window_and_missing_evidence_cannot_look_like_zero_reactions():
    data = _sample()
    data["result"]["damage_report_window"]["status"] = "pending"
    with pytest.raises(WorkerError):
        reaction_window(data, Q)
    with pytest.raises(WorkerError):
        reaction_window({"result": {}}, Q)


def _partial():
    calc = _sample()
    result = calc["result"]
    result["damage_report_window"]["status"] = "pending"
    result["mechanics"] = {"scope": "verified_first_cycle_prefix", "execution_status": "failed",
                           "complete_first_cycle": False}
    result["rotation_check"] = {
        "status": "failed", "energy_check": {"opening_status": "failed", "failed_cycle": 0, "completed_cycles": 0},
        "issues": [{"cycle": 0, "severity": "error", "code": "insufficient_energy", "t": 5.25, "event_id": "burst"}],
        "event_log": [{"type": "action", "status": "failed", "action_id": "burst",
                       "cycle": 0, "source_cycle": 0, "t": 5.25},
                      {"type": "energy_credit", "t": 9, "status": "skipped"}],
    }
    return calc


def test_verified_prefix_excludes_the_failed_tick_and_is_never_a_complete_window():
    calc = _partial()
    calc["result"]["mechanics_trace"].extend([
        _reaction(1, "freeze", commit_state="proposed"), _reaction(2, "freeze", cycle=1),
        _reaction(3, "freeze", status="suppressed"), _reaction(6, "freeze")])
    saved = deepcopy(calc)
    first = reaction_window(calc, {**Q, "reaction_types": ["swirl", "freeze"], "limit": 1})
    assert first["partial"] and first["before_seconds"] == 5.25
    assert first["acceptance_effect"] == "none" and not first["game_facts_verified"]
    assert "through_seconds" not in first and "not_observed" not in first
    assert first["not_observed_in_prefix"] == ["freeze"]
    assert first["observed"] == {"melt": 2, "swirl": 1}
    assert [e["t"] for e in first["items"]] == [5.249999]
    assert first["excluded"]["outside_prefix"] == 4
    assert calc == saved


@pytest.mark.parametrize("fault", ["no_attestation", "wrong_action", "different_tick", "different_cycle",
                                   "two_failures", "not_energy", "no_witness", "not_failed", "after_cutoff"])
def test_unknown_or_conflicting_stop_does_not_expose_a_prefix(fault):
    calc = _partial()
    result = calc["result"]
    rotation = result["rotation_check"]
    issue = rotation["issues"][0]
    stop = rotation["event_log"][0]
    if fault == "no_attestation":
        del result["mechanics"]["scope"]
    elif fault == "wrong_action":
        stop["action_id"] = "another"
    elif fault == "different_tick":
        stop["t"] += .000001
    elif fault == "different_cycle":
        stop["source_cycle"] = 1
    elif fault == "two_failures":
        rotation["event_log"].append(dict(stop))
    elif fault == "not_energy":
        issue["code"] = "cooldown"
    elif fault == "no_witness":
        rotation["issues"] = []
    elif fault == "not_failed":
        rotation["energy_check"]["opening_status"] = "passed"
    elif fault == "after_cutoff":
        issue["t"] = stop["t"] = 11
    with pytest.raises(WorkerError, match="未核实"):
        reaction_window(calc, Q)


def test_unexecuted_last_active_hit_has_no_end_and_still_allows_bounded_diagnostics():
    from types import SimpleNamespace

    from genshin_engine.damage_report_window import CONTRACT, resolve_report

    calc = _partial()
    result = calc["result"]
    rotation = {"period": 20, "damage_report": {"contract": CONTRACT, "mode": "last_active_damage"},
                "actions": [{"id": "burst", "ability_id": "q", "start": 5.25, "order": 1}],
                "abilities": [{"id": "q", "action_type_id": "action.elemental_burst"}]}
    runtime = SimpleNamespace(issues=[])
    window = result["damage_report_window"] = resolve_report(runtime, rotation, result["rotation_check"])
    assert window["end"] is None and window["status"] == "pending"
    assert runtime.issues[0]["code"] == "damage_report_last_action_failed"
    before = deepcopy(calc)
    rows = reaction_window(calc, Q)
    assert rows["partial"] and rows["before_seconds"] == 5.25 and "through_seconds" not in rows
    assert [r["t"] for r in rows["items"]] == [.25]
    assert calc == before
    for patch in [{"mode": "explicit"}, {"execution_period": 5}, {"status": "complete"},
                  {"required_validation": {"status": "pending"}}, {"anchor": {"t": 5}}]:
        result["damage_report_window"] = {**window, **patch}
        with pytest.raises(WorkerError):
            reaction_window(calc, Q)


def test_electro_prefix_never_links_unexecuted_income():
    from genshin_app.dsh_plugin_worker.mechanic_review import _ELECTRO_REVISIONS, _electro

    calc = _partial()
    calc["result"]["mechanics_trace"] = [_reaction(1, "overload"), _reaction(6, "superconduct")]
    ver = {"version_line": "release", "upstream_commit": next(iter(_ELECTRO_REVISIONS))}
    plan = {"equipment_inputs": {k: {"data_version": ver} for k in "abcd"}}
    sample = _electro(plan, calc)
    assert sample["state"] == "prefix_reactions_only" and sample["first_times"] == [1]
    assert "through" not in sample and "linked_electro_spawns" not in sample
    for limited in (_electro(plan, calc, recorded_only=True), _electro({}, calc)):
        assert limited["state"] == "recorded_only" and limited["partial"]
        assert limited["observed"] == {"overload": 1} and "opportunities" not in limited
