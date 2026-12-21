"""Action and resource diagnostics must only describe the active draft or its verified log."""
from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker.rotation_advice import (
    action_inputs,
    shortfall_window,
)
from tests.test_dsh_plugin_fill import declaration, prepared_board
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import call, req


def test_explicit_switch_at_end_uses_each_occupation_and_never_fills_a_cost(worker):
    hello = call(worker, "runtime.hello", {"required_methods": ["candidate.fill", "candidate.preflight"]})
    assert {"candidate.fill.switch_at_end.v1", "candidate.preflight.shortfall_window.v1"} <= set(hello["features"])
    scope, draft = prepared_board(worker, turns=2)
    fields = {"source": "分别按两次假定的技能占用演示。", "actions": [
        {"select": {"id": "sample.1.cast"}, "occupation": .35},
        {"select": {"id": "sample.2.cast"}, "occupation": .56}]}
    first = call(worker, "candidate.fill", {"expected_revision": draft["revision"], "request": fields},
                 scope=scope, op="timing")
    hint = first["action_inputs"]
    assert hint["missing"] == {"switch_after": 2, "energy": 2, "cooldown": 2}
    assert hint["example_ids"]["switch_after"] == "sample.1.cast"
    before = call(worker, "candidate.read", scope=scope)
    request = {"expected_revision": first["revision"], "request": {"source": "两次假定都在结束时切人。",
               "actions": [{"select": {"segment": "sample", "action": "cast"}, "switch_after": "occupation_end"}]}}
    preview = call(worker, "candidate.fill", {**request, "preview": True}, scope=scope)
    assert preview["action_inputs"]["missing"] == {"energy": 2, "cooldown": 2}
    assert call(worker, "candidate.read", scope=scope) == before
    applied = call(worker, "candidate.fill", request, scope=scope, op="at-end")
    assert applied["action_inputs"] == preview["action_inputs"]
    rotation = call(worker, "candidate.read", scope=scope)["plan"]["rotation_model"]
    assert [v["switch_allowed_at"] for v in rotation["actions"]] == [.35, 2.56]
    assert all(v["status"] == "pending" for v in rotation["abilities"])
    assert all(v["status"] == "assumed" for v in rotation["actions"])


def test_matching_end_in_same_request_preserves_native_input_and_calculates(worker):
    scope, draft = prepared_board(worker, turns=2)
    body = declaration(2)
    body["actions"][0]["switch_after"] = "occupation_end"
    result = call(worker, "candidate.fill", {"expected_revision": draft["revision"], "request": body},
                  scope=scope, op="one")
    assert not result["action_inputs"]["missing"]
    assert result["action_inputs"]["skill_actions_without_declared_cooldown"] == {"action.elemental_skill": 2}
    preflight = call(worker, "candidate.preflight", scope=scope)
    assert preflight["action_inputs"] == result["action_inputs"]
    assert preflight["preflight"]["preflight"]["checks"]["declared_energy"]["status"] == "passed"
    assert "shortfall_window" not in preflight


def test_no_implicit_end_and_no_overwriting_cancellation(worker):
    scope, draft = prepared_board(worker, turns=2)
    selector = {"segment": "sample", "action": "cast"}
    bad = {"source": "拒绝猜测占用时点。", "actions": [{"select": selector, "switch_after": "occupation_end"}]}
    failed = worker.dispatch(req("candidate.fill", {"expected_revision": draft["revision"], "request": bad},
                                 scope=scope, op="missing-end"))
    assert failed["error"]["code"] == "invalid_fill"
    split = {"source": "第二轮可以提前切换。", "actions": [
        {"select": {**selector, "turns": [1]}, "occupation": .4},
        {"select": {**selector, "turns": [2]}, "occupation": .4, "switch_after": .2}]}
    saved = call(worker, "candidate.fill", {"expected_revision": draft["revision"], "request": split},
                 scope=scope, op="save")
    current = call(worker, "candidate.read", scope=scope)
    conflict = worker.dispatch(req("candidate.fill", {"expected_revision": saved["revision"], "request": bad},
                                   scope=scope, op="conflicting"))
    assert conflict["error"]["code"] == "fill_conflict"
    assert call(worker, "candidate.read", scope=scope) == current


def test_native_omitted_cancel_is_different_from_unknown_cancel():
    model = {"actions": [{"id": "a", "ability_id": "ab", "occupation_end": 1, "status": "assumed"}],
             "abilities": [{"id": "ab", "action_type_id": "action.normal_attack", "status": "assumed"}]}
    assert action_inputs({"rotation_model": model}) is None
    model["actions"][0]["switch_allowed_at"] = None
    assert action_inputs({"rotation_model": model})["missing"] == {"switch_after": 1}


def _ledger():
    def row(t, kind, ref, **more):
        return {"id": ref, "type": kind, "cycle": 0, "t": t, "status": "passed", **more}

    return {"energy_check": {"status": "failed"},
            "issues": [{"code": "insufficient_energy", "event_id": "fail", "cycle": 0}],
            "event_log": [
                row(0, "energy_credit", "early", energy=[{"character": "a", "gain": 0, "after": 10, "overflow": 4}]),
                row(.2, "action", "debit", character="a", energy_admission={"amount": 10}),
                row(.4, "energy_direct", "refund", energy=[{"character": "a", "gain": 2, "after": 2}]),
                row(.5, "energy_spend", "receipt", character="a", amount=10, committed_at_action_start=True),
                row(1, "energy_spend", "other", character="b", amount=3),
                row(2, "energy_credit", "before", spawn_id="spawn", element="cryo", frontline="b",
                    energy=[{"character": "b", "gain": 4, "after": 7},
                            {"character": "a", "gain": 1.5, "after": 3.5}]),
                row(2, "energy_spend", "fail", status="failed", character="a", before=3.5,
                    required=10, amount=10, deficit=6.5),
                row(2, "energy_credit", "after", status="not_verified", energy=[{"character": "a", "gain": 7, "after": 10}]),
            ]}


@pytest.mark.parametrize("kind", ["action", "energy_spend"])
def test_shortfall_follows_execution_order_not_timestamp_or_receiver_in_front(kind):
    check = _ledger()
    check["event_log"][-2]["type"] = kind
    before = deepcopy(check)
    window = shortfall_window(check)
    assert window["character"] == "a" and window["previous_spend"] == {"id": "debit", "t": .2}
    assert [r["id"] for r in window["credits"]] == ["refund", "before"]
    assert window["credits"][1]["gain"] == 1.5 and window["credits"][1]["frontline"] == "b"
    assert window["next_unverified_credit"] == {"id": "after", "t": 2, "delay": 0, "status": "not_verified"}
    assert window["before"] == 3.5 and window["deficit"] == 6.5
    assert check == before


def test_limited_window_keeps_overflow_without_recounting_and_resets_at_explicit_debit():
    check = _ledger()
    log = check["event_log"]
    log[3]["committed_at_action_start"] = False
    log[-2:-2] = [dict(log[0], id=f"credit{i}", t=2) for i in range(8)]
    window = shortfall_window(check)
    assert window["previous_spend"]["id"] == "receipt"
    assert window["omitted"] == 3
    assert [row["id"] for row in window["credits"]] == [f"credit{i}" for i in range(2, 8)]
    assert window["credits"][-1]["overflow"] == 4 and window["credits"][-1]["gain"] == 0


@pytest.mark.parametrize("case", ["status", "code", "cycle", "id", "no_actor", "invalid", "zero"])
def test_no_evidence_for_unproved_or_other_failures(case):
    check = _ledger()
    failing = check["event_log"][-2]
    if case == "status":
        check["energy_check"]["status"] = "not_checked"
    elif case == "code":
        check["issues"][0]["code"] = "missing_information"
    elif case == "cycle":
        check["issues"][0]["cycle"] = 1
    elif case == "id":
        check["issues"][0]["event_id"] = "other"
    elif case == "no_actor":
        del failing["character"]
    elif case == "invalid":
        failing["before"] = float("nan")
    else:
        failing["deficit"] = 0
    assert shortfall_window(check) is None
