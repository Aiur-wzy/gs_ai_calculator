"""A progress hypothesis can be checked, never used as proof of execution."""
from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker.counter_window import counter_window
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from tests.test_dsh_plugin_fill import declaration, prepared_board
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import call, req, wait_for


def sample():
    times = {"open": 1, "normal": 1.2, "first": 2, "next": 2.5, "last": 3}
    plan = {"rotation_model": {"actions": [{"id": key, "ability_id": "skill"} for key in times],
                               "abilities": [{"id": "skill", "character": "a"}]}}
    log = [{"character": "a", "action_id": key, "t": t, "status": "passed", "cycle": 0,
            "type": "action"} for key, t in times.items()]
    trace = [{"event_id": str(i), "t": t, "status": "executed", "type": "elemental_application",
              "action_id": "normal" if t < 2 else "first", "character": "a", "target_id": "t", "profile_id": "p",
              "application_attempted": True, "direct_hit": True, "cycle": 0, "reaction_occurred": i == 0,
              "application_allowed": i % 2 == 0} for i, t in enumerate((1.5, 1.9, 2, 2.1))]
    result = {"rotation_check": {"event_log": log}, "elemental": {"trace": trace}}
    request = {"view": "counter_window", "start_action": "open", "start_offset": 0,
               "duration": 2, "capacity": 5, "initial": 0, "target_id": "t",
               "contacts": [{"profile_id": "p", "character": "a", "on": "direct_hit", "delay": .3, "amount": 1}],
               "checks": [{"action_id": "first", "required": 2, "spend": 2},
                          {"action_id": "last", "required": 2, "spend": 1}]}
    return {"plan": plan, "result": result}, request


def test_delay_waits_only_on_earlier_hits_and_never_borrows_from_a_locked_action():
    data, query = sample()
    prior = deepcopy((data, query))
    answer = counter_window(data, query)
    first, = answer["checks"]
    assert answer["unchecked"] == 1 and answer["status"] == "shortfall"
    assert first["before"] == first["shortfall"] == 1
    assert first["wait_seconds"] == .2 and first["crossing_trace_index"] == 1
    assert first["excluded_equal_time_hits"] == {"count": 1, "earliest_credit": 2.3}
    assert prior == (data, query)
    query["checks"][0]["required"] = 3
    assert "ready_if_waiting" not in counter_window(data, query)["checks"][0]
    query["contacts"][0]["delay"] = 0
    assert "ready_if_waiting" not in counter_window(data, query)["checks"][0]


def test_distinct_hit_sources_delay_without_double_credit_or_reusing_contacts():
    data, query = sample()
    events = [{"id": str(i), "character": "a", "t": t, "count": 1, "result_weight": 1}
              for i, t in enumerate((1.3, 1.6, 1.8, 2.8))]
    data["result"]["hits"] = events
    query["hits"] = [{"character": "a", "hit_id": str(i), "delay": d, "amount": amount}
                     for i, d, amount in [(0, 0, .5), (2, .4, 1.5), (3, 1, 2)]]
    with pytest.raises(WorkerError):
        counter_window(data, query)
    del query["contacts"], query["target_id"]
    result = counter_window(data, query)
    assert result["hits"] == {"selected": 3, "after_window": 1}
    check, = result["checks"]
    assert check["wait_seconds"] == .2 and check["crossing_hit_index"] == 2
    assert "crossing_trace_index" not in check and check["before"] == .5
    for bad in ({"character": "other"}, {"result_weight": .5}, {"count": 2}):
        copy = deepcopy(data)
        copy["result"]["hits"][0].update(bad)
        with pytest.raises(WorkerError):
            counter_window(copy, query)
    query["hits"].append(query["hits"][0])
    with pytest.raises(WorkerError):
        counter_window(data, query)


def test_triggers_aggregation_targets_cooldown_and_limits():
    data, query = sample()
    trace = data["result"]["elemental"]["trace"]
    trace.extend([{**trace[0], "target_id": "other"}, {**trace[0], "application_attempted": False},
                  {**trace[0], "cycle": 1}, {**trace[0], "status": "skipped"}])
    spec, = query["contacts"]
    spec["delay"] = 0
    result = counter_window(data, query)
    assert result["status"] == "covered_under_assumptions" and result["contacts"][0]["attempts"] == 4
    assert [x["after"] for x in result["checks"]] == [0, 1]
    spec["on"] = "application"
    assert counter_window(data, query)["contacts"][0]["matched"] == 2
    spec["on"] = "reaction"
    assert counter_window(data, query)["contacts"][0]["matched"] == 1
    spec.update(on="direct_hit", once_per_action=True)
    assert counter_window(data, query)["contacts"][0]["skipped"] == 2
    spec.update(once_per_action=False, cooldown=.5)
    assert counter_window(data, query)["contacts"][0]["skipped"] == 2
    spec.update(delay=1, cooldown=0)
    assert counter_window(data, query)["contacts"][0]["after_window"] == 1


def test_periodic_fractions_boundary_and_zero_spend():
    data, query = sample()
    del query["contacts"], query["target_id"]
    query.update(periodic={"first_after": .5, "interval": .5, "amount": .1}, capacity=1, initial=.1)
    query["checks"] = [{"action_id": "first", "required": .3, "spend": 0}]
    check, = counter_window(data, query)["checks"]
    assert check["shortfall"] == .1 and check["same_tick"] and check["wait_seconds"] == 0
    query["periodic"]["first_after"] = 0
    query["checks"].append({"action_id": "last", "required": .3, "spend": .3})
    a, b = counter_window(data, query)["checks"]
    assert a["after"] == .3 and b["after"] == .2 and b["first_ready_since_previous_check"] == a["t"]
    query["initial"] = 1
    result = counter_window(data, query)
    assert result["overflows_before_checks"] == 4 and result["checks"][-1]["after"] == .7


@pytest.mark.parametrize("case", ["interval", "dup", "invalid", "late", "order", "tap", "identity",
                                  "evidence", "negative", "expensive", "off_target", "fraction", "cooldown"])
def test_invalid_or_missing_basis_cannot_look_like_valid_coverage(case):
    data, query = sample()
    c = query["contacts"][0]
    if case in ("interval", "expensive"):
        query["periodic"] = {"first_after": 0, "interval": 0 if case == "interval" else .000001, "amount": 1}
    if case == "dup":
        query["contacts"].append(c)
    if case == "invalid":
        c["on"] = "miss"
    if case == "late":
        query["duration"] = 1
    if case == "order":
        query["checks"].reverse()
    if case == "tap":
        query["checks"][0]["spend"] = 3
    if case == "identity":
        data["result"]["elemental"]["trace"][0]["action_id"] = "unknown"
    if case == "evidence":
        data["result"]["rotation_check"]["event_log"][0]["status"] = "failed"
    if case == "negative":
        c["delay"] = -1
    if case == "off_target":
        query["target_id"] = "missing"
    if case == "fraction":
        c["amount"] = .0000001
    if case == "cooldown":
        c["cooldown"] = True
    with pytest.raises(WorkerError):
        counter_window(data, query)


def test_verified_worker_run_can_be_checked_without_an_edit(worker):
    scope, board = prepared_board(worker, turns=2)
    assert "candidate.inspect.counter_window.v1" in call(worker, "runtime.hello")["features"]
    ready = call(worker, "candidate.fill", {"expected_revision": board["revision"], "request": declaration(2)},
                 scope=scope, op="fill")
    key = {"expected_revision": ready["revision"], "input_sha256": ready["input_sha256"]}
    run = call(worker, "run.submit", key, scope=scope, op="submit")["run_id"]
    assert wait_for(worker, scope, run)["calculation_status"] == "complete"
    before = call(worker, "candidate.read", scope=scope)
    profiles = before["plan"]["mechanics_model"]["elemental_model"]["profiles"]
    first, second = ready["matched_actions"]
    check = {"action": "diagnostics", "request": {
        "view": "counter_window", "run_id": run, "start_action": first, "start_offset": 0,
        "duration": 3, "initial": 0, "capacity": 3, "target_id": "target",
        "contacts": [{"character": "a", "profile_id": profiles[0]["id"], "on": "direct_hit", "delay": 2, "amount": 1}],
        "checks": [{"action_id": second, "required": 1, "spend": 1}]}}
    response = call(worker, "candidate.inspect", check, scope=scope)
    trial = response["result"]["data"]
    assert response["matches_current_revision"] and not response["writes"]
    assert response["artifact_sha256"] and trial["checks"][0]["wait_seconds"] == .2
    assert trial["authority"] == "assumed_trial_only" and not trial["game_facts_verified"]
    assert "candidate.inspect.reaction_window.v1" in call(worker, "runtime.hello")["features"]
    reactions = call(worker, "candidate.inspect", {"action": "diagnostics", "request": {
        "view": "reaction_window", "run_id": run}}, scope=scope)
    assert not reactions["writes"] and reactions["artifact_sha256"] == response["artifact_sha256"]
    assert reactions["result"]["data"]["authority"] == "recorded_events_only"
    assert call(worker, "candidate.read", scope=scope) == before
    check["request"]["run_id"] = "missing"
    assert not worker.dispatch(req("candidate.inspect", check, scope=scope))["ok"]
