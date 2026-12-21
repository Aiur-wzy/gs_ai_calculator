"""DSH edit previews are read-only at either boundary and do not consume a CAS."""
import copy

import pytest

from genshin_app.whiteboard import new_whiteboard
from genshin_db import queries
from tests.test_authoring_assistance import attack_case
from tests.test_dsh_plugin_worker import bind, call, req
from tests.test_dsh_plugin_worker import worker as worker  # noqa: PLC0414


@pytest.fixture(autouse=True)
def metadata(monkeypatch):
    monkeypatch.setattr(queries, "get_meta", lambda *_: {"version_lines": ["release"], "datasets": {}})


@pytest.mark.parametrize("whiteboard", [True, False])
def test_inner_outer_and_conflicting_previews_preserve_revision_and_history(worker, whiteboard):
    scope = bind(worker)
    plan = new_whiteboard() if whiteboard else attack_case()[0]
    name = "gs_patch_whiteboard" if whiteboard else "gs_patch_candidate"
    path = "/title" if whiteboard else "/manual_template/meta/name"
    call(worker, "candidate.edit", {"expected_revision": 0, "plan": plan}, scope=scope, op="new")
    first = {"expected_revision": 1, "request": {"name": name, "arguments": {
        "operations": [{"op": "replace", "path": path, "value": "已写入"}], "reason": "建立带记录的方案"}}}
    assert call(worker, "candidate.assist", first, scope=scope, op="first")["revision"] == 2
    before = call(worker, "candidate.read", scope=scope)
    history = call(worker, "candidate.history", scope=scope)
    again = {**first, "expected_revision": 2}
    no_op = call(worker, "candidate.assist", again, scope=scope, op="no-op")
    assert no_op["edit_status"] == "no_op" and not no_op["writes"] and no_op["revision"] == 2
    update = copy.deepcopy(again)
    update["request"]["arguments"]["operations"][0]["value"] = "预览后采用"
    for outer, inner in ((None, True), (False, True), (True, None), (True, False)):
        args = copy.deepcopy(update)
        if outer is not None:
            args["preview"] = outer
        if inner is not None:
            args["request"]["arguments"]["preview"] = inner
        preview = call(worker, "candidate.assist", args, scope=scope)
        nested = preview["operation"]["data"]
        assert preview["edit_status"] == nested["edit_status"] == "preview"
        assert not preview["writes"] and not nested["writes"]
        assert preview["revision"] == nested["revision"] == before["revision"]
        assert preview["input_sha256"] == before["input_sha256"]
        assert preview["changed_roots"] == ["title" if whiteboard else "manual_template"]
        assert call(worker, "candidate.read", scope=scope) == before
    assert call(worker, "candidate.history", scope=scope) == history
    assert call(worker, "candidate.assist", update, scope=scope, op="commit")["revision"] == 3
    assert call(worker, "candidate.assist", again, scope=scope, op="no-op") == no_op


def test_generic_nested_preview_discards_task_and_share_state(worker):
    scope = bind(worker)
    call(worker, "candidate.change", {"action": "new_board", "expected_revision": 0}, scope=scope, op="board")
    params = {"expected_revision": 1, "request": {"name": "gs_record_finding", "arguments": {
        "preview": True, "record": {"id": "p", "type": "issue", "description": "只预览"}}}}
    receipt = call(worker, "candidate.assist", params, scope=scope, op="same")
    assert receipt["operation"]["code"] == 0 and receipt["edit_status"] == "preview"
    assert not receipt["writes"] and call(worker, "candidate.summary", scope=scope)["task_revision"] == 0
    del params["request"]["arguments"]["preview"]
    saved = call(worker, "candidate.assist", params, scope=scope, op="same")
    assert saved["task_revision"] == 1 and saved["revision"] == 1
    same = call(worker, "candidate.change", {"action": "patch", "expected_revision": 1,
                "request": {"operations": [{"op": "replace", "path": "/duration", "value": 20}]}},
                scope=scope, op="unchanged")
    assert same["edit_status"] == "no_op" and not same["writes"] and same["revision"] == 1


def test_preflight_returns_bounded_model_errors_with_paths(worker):
    scope = bind(worker)
    plan = attack_case()[0]
    plan["rotation_model"]["actions"][0]["occupation_end"] = "malformed"
    for index in range(10):
        plan["rotation_model"]["actions"].append({**plan["rotation_model"]["actions"][0], "id": str(index)})
    call(worker, "candidate.edit", {"expected_revision": 0, "plan": plan}, scope=scope, op="bad")
    error = worker.dispatch(req("candidate.preflight", scope=scope))["error"]
    details = error["details"]
    first = "rotation_model.actions[0].occupation_end"
    assert first in error["message"] and first == details["path"] == details["issues"][0]["path"]
    assert details["issue_count"] == 11 and len(details["issues"]) == 8 and details["omitted"] == 3
    assert not details["writes"] and "malformed" not in str(error)
    assert call(worker, "candidate.read", scope=scope)["plan"] == plan
