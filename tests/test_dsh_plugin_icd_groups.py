"""Grouped edits must only change the explicit elemental cooldown choices."""
from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker.icd_groups import inspect_icd_groups, split_icd
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from genshin_app.dsh_plugin_worker.prototype_fields import declaration_summary
from tests.test_dsh_plugin_fill import declaration, prepared_board
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import call, req, wait_for

_RULE = {"kind": "sequence", "counter_tag": "example.share", "rule_group": "example.rule",
         "reset_seconds": 2.5, "sequence": [1, 0, 1, 0]}


def _plan():
    model = declaration()["elemental_model"]
    model["target"].update(status="assumed", source="qa")
    profile = {"id": "all", "element": "cryo", "application": "apply", "icd": {"kind": "none"},
               "source": "qa", "status": "assumed", "gauge_units": 1}
    model["profiles"] = [profile, {"id": "other", "element": "cryo", "application": "none",
                                  "source": "qa", "status": "confirmed"}]
    rot = {"abilities": [{"id": c, "character": c, "action_type_id": "action.elemental_skill"} for c in "ab"],
           "actions": [{"id": "a1", "ability_id": "a"}, {"id": "b1", "ability_id": "b"}]}
    hits, patterns = [], []
    for i, (actor, name) in enumerate([("a", "1"), ("a", "1"), ("a", "2"), ("b", "1")]):
        hits.append({"id": str(i), "character": actor, "element": "cryo", "skill": "skill", "hit_name": name})
        patterns.append({"id": str(i), "action_id": actor + "1", "offsets": [i, i + 0.5],
                         "prototype_hit_id": str(i),
                         "application": {"profile_id": "all", "target_id": "target", "landed": True}})
    events = [{"action_id": "a1", "hit_id": "1", "application": {**patterns[1]["application"], **extra}}
              for extra in ({"attempted": False}, {"profile_id": "other"}, {"landed": False})]
    return {"rotation_model": rot, "manual_template": {"hits": hits},
            "mechanics_model": {"elemental_model": model, "hit_patterns": patterns, "hit_events": events}}


def _inspect(plan, **options):
    return inspect_icd_groups(plan, {"view": "icd_groups", **options})


def _change(*rows):
    return {"source": "QA", "icd_splits": [{"groups": [r["digest"] for r in rows], "icd": deepcopy(_RULE)}]}


def test_only_selected_character_and_skill_change_despite_shared_profile():
    plan = _plan()
    before = deepcopy(plan)
    assert declaration_summary(plan)["assumed_no_icd"]["attempts"] == 8
    page = _inspect(plan, character="a", limit=1)
    assert page["total"] == 2 and page["next_offset"] == 1
    first = page["items"][0]
    assert first["profile_index"] == 0
    assert _inspect(plan, offset=1)["items"][0]["hit_name"] == "2"
    assert len(_inspect(plan, individual=True)["items"]) == 4
    assert plan == before
    result = split_icd(plan, _change(first))
    assert result["records"] == 2 and result["attempts_before_repeat"] == 4
    new, = result["new_profiles"]
    model = plan["mechanics_model"]
    assert model["elemental_model"]["profiles"].pop() == {
        **model["elemental_model"]["profiles"][0], "id": new, "source": "QA", "icd": _RULE}
    for rec in model["hit_patterns"][:2]:
        assert rec["application"]["profile_id"] == new
        rec["application"]["profile_id"] = "all"
    assert plan == before


def test_conflicting_rule_explains_whole_group_and_keeps_old_sequence():
    plan = _plan()
    plan["mechanics_model"]["elemental_model"]["profiles"][0]["icd"] = {**_RULE, "sequence": [1, 0]}
    before = deepcopy(plan)
    with pytest.raises(WorkerError, match="profile_index"):
        split_icd(plan, _change(_inspect(plan)["items"][0]))
    assert plan == before


@pytest.mark.parametrize("case", ["changed", "duplicate", "conflict", "wrong_type", "scope", "unchanged",
                                  "bad_time", "missing_id", "extra_edit", "invalid_tag", "changed_source"])
def test_mixed_invalid_groups_are_atomic(case):
    plan = _plan()
    first, second, _ = _inspect(plan)["items"]
    request = _change(first)
    request["icd_splits"] += _change(second)["icd_splits"]
    last = request["icd_splits"][-1]
    if case == "changed":
        plan["mechanics_model"]["hit_patterns"][2]["offsets"][0] += 0.2
    elif case == "changed_source":
        plan["mechanics_model"]["elemental_model"]["profiles"][0]["source"] = "updated"
    elif case == "duplicate":
        last["groups"].append(first["digest"])
    elif case == "conflict":
        last["icd"]["sequence"] = [1, 1]
    elif case == "wrong_type":
        last["icd"]["sequence"] = [True]
    elif case == "scope":
        request["individual"] = True
    elif case == "unchanged":
        last["icd"] = {"kind": "none"}
    elif case == "bad_time":
        last["icd"]["reset_seconds"] = 0
    elif case == "missing_id":
        last["icd"].pop("counter_tag")
    elif case == "invalid_tag":
        last["groups"] = ["wrong"]
    else:
        request["actions"] = []
    before = deepcopy(plan)
    with pytest.raises(WorkerError):
        split_icd(plan, request)
    assert plan == before


def test_candidate_preview_commit_and_runtime_share_one_counter(worker):
    features = call(worker, "runtime.hello")["features"]
    assert {"candidate.inspect.icd_groups.v1", "candidate.fill.icd_splits.v1"} <= set(features)
    scope, board = prepared_board(worker, turns=2)
    ready = call(worker, "candidate.fill", {"expected_revision": board["revision"], "request": declaration(2)},
                 scope=scope, op="original")
    before = call(worker, "candidate.read", scope=scope)
    invalid = {"action": "diagnostics", "request": {"view": "icd_groups", "run_id": "past"}}
    assert not worker.dispatch(req("candidate.inspect", invalid, scope=scope))["ok"]
    query = {"action": "diagnostics", "request": {"view": "icd_groups"}}
    reply = call(worker, "candidate.inspect", query, scope=scope)
    rows = reply["result"]["data"]["items"]
    assert sum(r["attempts_before_repeat"] for r in rows) == 2 and not reply["writes"]
    params = {"expected_revision": ready["revision"], "request": _change(*rows)}
    preview = call(worker, "candidate.fill", {**params, "preview": True}, scope=scope)
    assert not preview["writes"] and preview["icd_splits"]["attempts_before_repeat"] == 2
    assert call(worker, "candidate.read", scope=scope) == before
    done = call(worker, "candidate.fill", params, scope=scope, op="apply")
    assert done["writes"] and done["icd_splits"] == preview["icd_splits"]
    after = call(worker, "candidate.read", scope=scope)
    for key in ("manual_template", "rotation_model", "equipment_inputs"):
        assert before["plan"][key] == after["plan"][key]
    assert not worker.dispatch(req("candidate.fill", {**params, "expected_revision": done["revision"]},
                                   scope=scope, op="again"))["ok"]
    key = {"expected_revision": done["revision"], "input_sha256": done["input_sha256"]}
    run = call(worker, "run.submit", key, scope=scope, op="calculate")["run_id"]
    assert wait_for(worker, scope, run)["calculation_status"] == "complete"
    page = call(worker, "artifact.review", {"run_id": run, "request": {
        "resource": "calculated", "pointer": "/result/mechanics_trace"}}, scope=scope)
    applied = [r["value"]["application_allowed"] for r in page["items"]
               if r["value"]["type"] == "elemental_application"]
    assert applied == [True, False]
