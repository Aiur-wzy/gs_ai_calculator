"""Evidence travels with the saved summary, never with another revision's draft."""
import json
from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker import run_observations as review
from genshin_engine.execution_control import ExecutionCancelled
from tests.test_dsh_plugin_buff_coverage import sample
from tests.test_dsh_plugin_fill import declaration, prepared_board
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import call, wait_for


def test_exhausted_assumption_is_distinct_from_in_range_zero_and_periodic_counter():
    row = {"type": "elemental_application", "status": "executed", "reason": "icd_blocked",
           "profile_status": "assumed", "application_attempted": True, "application_allowed": False,
           "character": "private", "element": "electro", "target_id": "one", "profile_id": "p",
           "icd_audit": {"mode": "counter", "consumed": True, "sequence_length": 2,
                         "sequence_index": 2, "attempt_number": 3}}
    other = [dict(row, icd_audit={**row["icd_audit"], **delta}) for delta in (
        {"sequence_length": None}, {"sequence_index": 1, "attempt_number": 2},
        {"sequence_length": True}, {"attempt_number": 4}, {"consumed": False})]
    other.extend([dict(row, status="skipped"), dict(row, profile_status="confirmed")])
    value = {"result": {"elemental": {"trace": other}}, "plan": {}}
    assert review.run_observations(value) is None
    other.extend([row, dict(row, profile_id="q"), row])
    result = review.run_observations(value)
    assert result["sequence_exhausted"] == {"blocked": 3, "groups": 2, "largest_group": 2,
                                            "trace_index": 7, "length": 2, "attempt": 3}
    assert "assumed_no_icd" not in result and "private" not in json.dumps(result)


def test_eligible_attempts_require_execution_repetition_and_same_target():
    row = {"type": "elemental_application", "status": "executed", "reason": "no_icd",
           "profile_status": "assumed", "application_attempted": True, "application_allowed": True,
           "character": "private", "element": "electro", "target_id": "one", "profile_id": "p",
           "icd_audit": {"mode": "none"}}
    excluded = [dict(row, **delta) for delta in (
        {"application_allowed": False}, {"reason": "no_application"}, {"icd_audit": {"mode": "counter"}},
        {"profile_status": "confirmed"}, {"application_attempted": False}, {"character": "other"},
        {"target_id": "two"}, {"element": "geo"}, {"status": "skipped"})]
    value = {"result": {"elemental": {"trace": [*excluded, row]}}, "plan": {}}
    assert review.run_observations(value) is None
    value["result"]["elemental"]["trace"].append(dict(row, profile_id="q"))
    notes = review.run_observations(value)
    assert notes["assumed_no_icd"] == {"groups": 1, "group_profiles": 2, "allowed": 2,
                                       "largest_group": 2, "trace_index": 9}
    assert "private" not in json.dumps(notes)


def test_critical_overflow_uses_bound_formula_panels_only():
    value = sample()
    result = value["result"]
    graph = result["damage_explanations"]
    panels = graph["panels"] = {}
    for row in result["hits"]:
        row["explanation_ref"] = row["id"]
        graph["events"][row["id"]].update(character=row["character"], t=row["t"], panel_ref=row["id"])
        panels[row["id"]] = {"character": row["character"], "domain": "self",
                             "inputs": {"crit_rate": 1.1, "crit_rate_effective": 1}}
    panels["h1"]["character"] = "unrelated"
    assert review.run_observations(value)["crit_above_cap"] == {
        "rows": 1, "actors": 1, "examples": [{"hit_index": 0, "rows": 1, "peak": 1.1}]}
    for rate in (1.000000001, 1, -1, True, None, float("nan")):
        panels["h0"]["inputs"]["crit_rate"] = rate
        assert "crit_above_cap" not in (review.run_observations(value) or {})


def test_cross_system_crit_and_early_window_report_real_consumption():
    value = sample()
    plan = value["plan"]
    plan["equipment_inputs"] = {"a": {"weapon": {"weapon_id": 12345}}}
    buff = plan["manual_template"]["buffs"][0]
    buff["extensions"]["source_id"] = "weapon.12345.ref"
    buff["start"] = .5
    for effect in buff["effects"]:
        effect.update(benefit_type_id="benefit.crit_dmg.all", applies_to={"mode": "all"})
    for hit in value["result"]["hits"]:
        hit["t"] += 1
    action = {"type": "action", "status": "passed", "character": "a", "source_cycle": 0,
              "t": 1, "action_type_id": "action.normal_attack"}
    value["result"]["rotation_check"] = {"event_log": [dict(action, t=.2, action_type_id="action.switch"),
                                                          dict(action, t=.1, status="failed"), action]}
    before = deepcopy(value)
    obs = review.run_observations(value)
    assert obs["weapon_before_action"] == {"buff_index": 0, "start": .5, "first_action": 1, "weapon_id": 12345}
    assert obs["weapon_crit_example"] == {"weapon_id": 12345, "buff_index": 0, "rows": 2}
    assert obs["mixed_crit_groups"] == 1 and value == before
    buff["start"] = 0
    assert "weapon_before_action" not in review.run_observations(value)
    buff["start"] = .5
    plan["equipment_inputs"]["a"]["weapon"]["weapon_id"] = 11111
    assert "weapon_before_action" not in review.run_observations(value)
    assert "weapon_crit_example" not in review.run_observations(value)


def test_incomplete_optional_section_never_fabricates_success_or_swallows_cancel(monkeypatch):
    monkeypatch.setattr(review, "_contacts", lambda _: {"text": "private" * 500})
    monkeypatch.setattr(review, "_effects", lambda _: {}["missing"])
    result = review.run_observations({"result": {}, "plan": {}})
    assert result == {"scope": "saved_run_examples", "acceptance_effect": "none", "unavailable": ["contacts", "effects"]}

    def stop(_):
        raise ExecutionCancelled()
    monkeypatch.setattr(review, "_critical", stop)
    with pytest.raises(ExecutionCancelled):
        review.run_observations({"result": {}, "plan": {}})


def test_only_first_unfiltered_summary_uses_saved_evidence(worker):
    assert "artifact.review.observations.v1" in call(worker, "runtime.hello")["features"]
    scope, board = prepared_board(worker)
    body = declaration()
    body["actions"][0]["attacks"][0].update(offsets=[.2, .3], orders=[10, 11])
    filled = call(worker, "candidate.fill", {"expected_revision": board["revision"], "request": body},
                  scope=scope, op="fill")
    run = call(worker, "run.submit", {"expected_revision": filled["revision"],
               "input_sha256": filled["input_sha256"]}, scope=scope, op="calculate")["run_id"]
    assert wait_for(worker, scope, run)["calculation_status"] == "complete"

    def page(**options):
        body = {"run_id": run, **({"request": options} if options else {})}
        return call(worker, "artifact.review", body, scope=scope)

    first = page()
    assert first["run_observations"]["assumed_no_icd"]["allowed"] == 2
    for options in ({"view": "hits"}, {"view": "summary", "offset": 1},
                    {"view": "summary", "filters": {"character": "a"}},
                    {"resource": "calculated", "pointer": "/result/hits"}):
        assert "run_observations" not in page(**options)
    group, = call(worker, "candidate.inspect", {"action": "diagnostics", "request": {"view": "icd_groups"}},
                  scope=scope)["result"]["data"]["items"]
    rule = {"kind": "sequence", "counter_tag": "cast", "rule_group": "sample",
            "reset_seconds": 1.5, "sequence": [1, 0]}
    updated = call(worker, "candidate.fill", {"expected_revision": filled["revision"], "request": {
        "source": "QA", "icd_splits": [{"groups": [group["digest"]], "icd": rule}]}}, scope=scope, op="split")
    other = call(worker, "run.submit", {"expected_revision": updated["revision"],
                 "input_sha256": updated["input_sha256"]}, scope=scope, op="recalculate")["run_id"]
    assert wait_for(worker, scope, other)["calculation_status"] == "complete"
    revised = call(worker, "artifact.review", {"run_id": other}, scope=scope)
    assert "assumed_no_icd" not in revised.get("run_observations", {})
    assert page() == first
