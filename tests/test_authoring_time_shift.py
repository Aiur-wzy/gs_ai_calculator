"""Shared authoring semantics, independent of any particular character or team."""
import copy
import json

import pytest

from genshin_app.authoring_assistance import authoring_assistance
from genshin_app.equipment.files import json_bytes
from genshin_app.equipment.schema import PlanError
from tests.test_authoring_assistance import request
from tests.test_calculation_overrides_execution import native_plan


def sample():
    plan = native_plan()
    action = plan["rotation_model"]["actions"][0]
    action.update(id="other", start=22.100, occupation_end=22.150, switch_allowed_at=22.150)
    plan["rotation_model"]["events"] = [{"id": "paid", "action_id": "other", "t": 22.100, "order": 4},
                                       {"id": "other", "action_id": "other", "t": 22.100, "order": 6}]
    return plan


def link(*fields):
    return {"collection": "/rotation_model/events", "id": "paid", "fields": list(fields)}


def move(plan, start, *bindings):
    return authoring_assistance(request(plan, "action_move", {
        "action_id": "other", "start": start, "relative_bindings": list(bindings)}), plan=plan)


def test_exact_motion_and_reversal_retain_the_rest_of_the_input():
    plan = sample()
    original = json_bytes(plan)
    result = move(plan, 22.567, link("t"))
    assert json_bytes(plan) == original
    assert any(row["path"].endswith("/events/1/t") for row in result["gaps"] if "path" in row)
    moved = json.loads(json_bytes(result["preview_input"]))
    model = moved["rotation_model"]
    action = model["actions"][0]
    assert action["start"] == model["events"][0]["t"] == 22.567
    assert action["occupation_end"] == action["switch_allowed_at"] == 22.617
    assert model["events"][1] == plan["rotation_model"]["events"][1]
    assert [e["order"] for e in model["events"]] == [4, 6]
    restored = move(moved, 22.100, link("t"))["preview_input"]
    assert restored["rotation_model"] == plan["rotation_model"]
    assert restored["manual_template"] == plan["manual_template"]
    assert restored["mechanics_model"] == plan["mechanics_model"]


def test_omitted_null_zero_and_zero_delta_are_independent():
    plan = sample()
    row = plan["rotation_model"]["actions"][0]
    row.update(start=0, occupation_end=None)
    row.pop("switch_allowed_at")
    shifted = move(plan, 0.000001)["preview_input"]["rotation_model"]["actions"][0]
    assert shifted == {**row, "start": 0.000001}
    row.update(occupation_end=0, switch_allowed_at=0)
    shifted = move(plan, 1_000_000_000)["preview_input"]["rotation_model"]["actions"][0]
    assert shifted["start"] == shifted["occupation_end"] == shifted["switch_allowed_at"] == 1_000_000_000
    assert move(plan, 0.0)["edit_request"] is None


@pytest.mark.parametrize("bad", [True, None, -1, 1_000_000_000.000001, 22.616999999999997, 1e-7])
def test_invalid_user_times_are_not_repaired(bad):
    plan = sample()
    with pytest.raises(PlanError) as exc:
        move(plan, bad)
    assert exc.value.details["path"] == "payload.start"
    plan["rotation_model"]["actions"][0]["start"] = bad
    with pytest.raises(PlanError) as exc:
        move(plan, 0)
    assert exc.value.details["path"] == "/rotation_model/actions/0/start"


def test_explicit_missing_null_and_duplicate_bindings_are_rejected_before_mutation():
    for value in [None, False, -1, 1e-7, 1_000_000_000, "absent"]:
        plan = sample()
        event = plan["rotation_model"]["events"][0]
        if value == "absent":
            event.pop("t")
        else:
            event["t"] = value
        before = copy.deepcopy(plan)
        with pytest.raises(PlanError) as exc:
            move(plan, 22.101, link("t"))
        assert exc.value.details["path"] == "/rotation_model/events/0/t"
        assert exc.value.details["binding_index"] == 0 and plan == before
    with pytest.raises(PlanError):
        move(sample(), 23, link("t"), link("t"))
    duplicate = sample()
    duplicate["rotation_model"]["events"][1]["id"] = "paid"
    with pytest.raises(PlanError) as exc:
        move(duplicate, 23, link("t"))
    assert exc.value.details["binding_index"] == 0
    duplicate["rotation_model"]["actions"] *= 2
    with pytest.raises(PlanError):
        move(duplicate, 23)


def test_backward_motion_cannot_cross_zero_and_unscheduled_times_keep_their_precision():
    plan = sample()
    plan["rotation_model"]["events"][0]["t"] = 0.000001
    with pytest.raises(PlanError):
        move(plan, 22.099998, link("t"))
    plan.setdefault("extensions", {})["samples"] = [{"id": "sample", "t": 0.0000001}]
    fine = {"collection": "/extensions/samples", "id": "sample", "fields": ["t"]}
    moved = move(plan, 22.100001, fine)["preview_input"]
    assert moved["extensions"]["samples"][0]["t"] == 0.0000011
    plan["extensions"]["samples"][0]["t"] = 1e-20
    with pytest.raises(PlanError):
        move(plan, 23, fine)
