"""Candidate argument rejection is a fact about this call, never about a prior attempt."""
import json

import pytest

from genshin_app.dsh_plugin_worker import authoring
from genshin_app.dsh_plugin_worker.protocol import WorkerError, fields
from genshin_app.equipment.schema import PlanError
from genshin_app.whiteboard import new_whiteboard
from tests.test_dsh_plugin_author import metadata as metadata  # noqa: PLC0414
from tests.test_dsh_plugin_author import move, recipe, start
from tests.test_dsh_plugin_worker import PLAN_7350, call, req
from tests.test_dsh_plugin_worker import worker as worker  # noqa: PLC0414


def ledger(worker):
    with worker.jobs.connection() as db:
        return {name: [tuple(row) for row in db.execute(f"SELECT * FROM {name}")]
                for name in ("candidates", "candidate_history", "edits", "domain_revisions")}


@pytest.mark.parametrize(("method", "payload"), [
    ("arrange", {"team": [{"actor_id": "a", "db_character_id": 1, "name": "extra"}]}),
    ("arrange", {"initial_frontline": "a"}),
    ("arrange", {"segments": [{"id": "s", "starts": [0], "actions": [{"unknown": True}]}]}),
    ("fill", {"source": "test", "characters": [{"id": "a", "status": "assumed"}]}),
    ("change", {"operations": [], "reason": "extra"}),
    ("change", {"operations": [], "writes": False}),
    ("author", {"version": 1, "kind": "batch", "payload": {"steps": []}, "extra": True}),
])
def test_rejected_candidate_fields_preserve_original_error_and_all_storage(worker, method, payload):
    scope = start(worker, new_whiteboard() if method == "arrange" else json.loads(PLAN_7350.read_bytes()))
    args = {"expected_revision": 1, "request": payload}
    if method == "change":
        args["action"] = "patch"
    before = ledger(worker)
    for preview in (False, True):
        result = worker.dispatch(req("candidate." + method, {**args, "preview": preview}, scope=scope, op="bad"))
        assert not result["ok"]
        error = result["error"]
        assert error["details"].get("writes") is False, error
        if method != "author":
            assert error["code"] == "invalid_request" and error["retry"] == "correct_request"
            assert "required" in error["details"] and "optional" in error["details"]
        assert ledger(worker) == before


def test_late_bad_batch_step_does_not_publish_earlier_edit(worker):
    scope = start(worker, json.loads(PLAN_7350.read_bytes()))
    args = recipe("batch", {"steps": [move(), {**move("missing"), "id": "late"}]})
    before = ledger(worker)
    error = worker.dispatch(req("candidate.author", args, scope=scope, op="batch"))["error"]
    assert error["details"]["step_index"] == 1 and error["details"]["step_id"] == "late"
    assert error["details"]["writes"] is False and ledger(worker) == before


def test_stale_revision_and_invalid_patch_are_rejected_without_losing_a_prior_receipt(worker):
    plan = json.loads(PLAN_7350.read_bytes())
    scope = start(worker, plan)
    first = req("candidate.author", recipe("action_move", move()["payload"]), scope=scope, op="shift")
    receipt = worker.dispatch(first)
    assert receipt["data"]["revision"] == 2
    before = ledger(worker)
    patch = {"operations": [{"op": "replace", "path": "/rotation_model/unknown", "value": 0.2}]}
    for method, params, expected in (
        ("arrange", {"expected_revision": 2, "request": {"duration": 3}}, "not_whiteboard"),
        ("fill", {"expected_revision": 2, "request": {"source": "test", "expected_input_fingerprint": "0" * 64}},
         "agent_stale_revision"),
        ("author", first["params"], "stale_revision"),
        ("author", recipe("action_move", move()["payload"], revision=2, expected_revision=1), "stale_revision"),
        ("change", {"action": "patch", "expected_revision": 1, "request": patch}, "stale_revision"),
        ("change", {"action": "patch", "expected_revision": 2, "request": patch}, "input_edit_reference"),
        ("change", {"action": "patch", "expected_revision": 2, "request": {"operations": [None]}}, "input_edit_request"),
        ("change", {"action": "restore", "expected_revision": 2, "request": {"revision": 77}}, "revision_missing"),
        ("change", {"action": "prepare", "expected_revision": 2}, "not_whiteboard"),
        ("edit", {"expected_revision": 1, "plan": plan}, "stale_revision"),
        ("edit", {"expected_revision": 2, "plan": plan, "request": {}}, "invalid_request"),
        ("assist", {"expected_revision": 1, "request": {"name": "gs_patch_candidate"}}, "stale_revision"),
        ("assist", {"expected_revision": 2, "request": {"name": "gs_patch_candidate",
                    "arguments": {"expected_revision": 1}}}, "stale_revision"),
        ("assist", {"expected_revision": 2, "request": {"name": "gs_patch_candidate", "arguments": []}}, "invalid_request"),
        ("assist", {"expected_revision": 2, "request": {"name": "gs_patch_whiteboard"}}, "unsupported_assistance"),
    ):
        error = worker.dispatch(req("candidate." + method, params, scope=scope, op="retry"))["error"]
        assert error["code"] == expected and error["details"]["writes"] is False, error
        if expected == "stale_revision":
            assert error["details"]["current_revision"] == 2
        if expected == "input_edit_reference":
            assert error["details"]["path"] == "/rotation_model/unknown"
        assert ledger(worker) == before
    for method, params in [("author", recipe("action_move", move(start=0.2)["payload"])),
                           ("change", {"action": "patch", "expected_revision": 2, "request": patch})]:
        conflict = worker.dispatch(req("candidate." + method, params, scope=scope, op="shift"))["error"]
        assert conflict["code"] == "operation_conflict" and conflict["details"]["writes"] is False
        assert worker.dispatch(first) == receipt and ledger(worker) == before
    patch["operations"][0]["path"] = "/rotation_model/actions/0/start"
    corrected = {"action": "patch", "expected_revision": 2, "request": patch}
    assert call(worker, "candidate.change", corrected, scope=scope, op="retry")["revision"] == 3


@pytest.mark.parametrize("failure", [WorkerError("invalid_request", "failure building response"),
                                     PlanError("late schema failure", details=[{"path": "reply"}])])
def test_stage_and_after_commit_errors_do_not_claim_prewrite_rejection(worker, monkeypatch, failure):
    scope = start(worker, json.loads(PLAN_7350.read_bytes()))
    args = recipe("action_move", move()["payload"])
    request = req("candidate.author", args, scope=scope, op="move")
    before = ledger(worker)
    with monkeypatch.context() as patch:
        patch.setattr(authoring, "stage", lambda _: fields({"unexpected": 1}))
        assert "writes" not in worker.dispatch(request)["error"]["details"]
    assert ledger(worker) == before
    commit = worker.jobs._commit

    def interrupted(*a, **kw):
        commit(*a, **kw)
        raise failure

    with monkeypatch.context() as patch:
        patch.setattr(worker.jobs, "_commit", interrupted)
        assert "writes" not in worker.dispatch(request)["error"]["details"]
    after = ledger(worker)
    assert len(after["edits"]) == len(before["edits"]) + 1
    assert worker.dispatch(request)["data"]["revision"] == 2
    conflict = req("candidate.author", recipe("action_move", move(start=0.2)["payload"]), scope=scope, op="move")
    assert worker.dispatch(conflict)["error"]["code"] == "operation_conflict"
    assert ledger(worker) == after
    assert call(worker, "candidate.read", scope=scope)["revision"] == 2


def test_submit_revision_guard_and_post_insert_fault_have_distinct_delivery_evidence(worker, monkeypatch):
    scope = start(worker, json.loads(PLAN_7350.read_bytes()))
    source = call(worker, "candidate.read", scope=scope)
    args = {"expected_revision": 1, "input_sha256": source["input_sha256"]}
    submit = req("run.submit", args, scope=scope, op="first")
    changed = req("run.submit", {**args, "input_sha256": "0" * 64}, scope=scope, op="first")
    malformed = req("run.submit", {**args, "plan": source["plan"]}, scope=scope, op="first")
    error = worker.dispatch(malformed)["error"]
    assert error["code"] == "invalid_request" and error["details"]["writes"] is False
    error = worker.dispatch(changed)["error"]
    assert error["code"] == "stale_revision" and error["details"]["writes"] is False
    assert not call(worker, "run.list", scope=scope)["recent"]

    def interrupted(*_):
        raise PlanError("failure after durable submission", details=[{"path": "summary"}])

    with monkeypatch.context() as patch:
        patch.setattr(worker.jobs.pool, "submit", interrupted)
        error = worker.dispatch(submit)["error"]
        assert "writes" not in error["details"] and error["details"]["path"] == "summary"
    original, = call(worker, "run.list", scope=scope)["recent"]
    conflict = worker.dispatch(changed)["error"]
    assert conflict["code"] == "operation_conflict" and conflict["details"]["writes"] is False
    assert worker.dispatch(submit)["data"]["run_id"] == original["run_id"]
    assert call(worker, "run.list", scope=scope)["recent"] == [original]


def test_no_blanket_marker_on_unrelated_or_uncertain_errors(worker, monkeypatch):
    scope = start(worker, new_whiteboard())
    read = worker.dispatch(req("candidate.summary", {"writes": False}, scope=scope))
    assert read["error"]["code"] == "invalid_request" and "writes" not in read["error"]["details"]
    monkeypatch.setattr(worker.jobs, "change", lambda *_: fields({"unexpected": 1}))
    args = {"action": "patch", "expected_revision": 1, "request": {"operations": []}}
    assert "writes" not in worker.dispatch(req("candidate.change", args, scope=scope, op="x"))["error"]["details"]
