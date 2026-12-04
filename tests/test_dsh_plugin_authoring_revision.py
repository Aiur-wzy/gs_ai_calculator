"""Plugin revisions guard authoring requests even when an imported file starts at zero."""
import copy

import pytest

from tests.test_authoring_assistance import attack_case
from tests.test_dsh_plugin_worker import bind, call, req, worker
from genshin_db import queries


@pytest.fixture(autouse=True)
def metadata(monkeypatch):
    monkeypatch.setattr(queries, "get_meta", lambda *_: {"version_lines":["release"], "datasets":{}})


def author(rev, inner, **extra):
    return {"expected_revision": rev, "request": {
        "name": "gs_validate_agent_materialization", "arguments": {
            "request": {"kind": "catalog", "version": 1, "request_id": "qa",
                        "expected_revision": inner, **extra}}}}


def test_authoring_public_revision_round_trip(worker):
    scope = bind(worker)
    plan, payload = attack_case()
    # Reimport so every counter is free to differ. Do not mutate the file.
    revision = 0
    for i in range(3):
        draft = call(worker, "candidate.edit", {"expected_revision": revision, "plan": plan},
                     scope=scope, op=f"import-{i}")
        revision = draft["revision"]
    assert revision != plan["revision"]
    before = call(worker, "candidate.read", scope=scope)
    catalog = call(worker, "candidate.assist", author(revision, revision), scope=scope)
    assert catalog["operation"]["code"] == 0
    data = catalog["operation"]["data"]
    assert data["candidate_revision"] == revision
    assert data["input_identity"]["revision"] == plan["revision"]
    assert data["edit_request"] is None
    args = author(revision, revision, kind="attack_bundle", payload=payload,
                  expected_input_fingerprint=data["input_identity"]["input_fingerprint"])
    original = copy.deepcopy(args)
    result = call(worker, "candidate.assist", args, scope=scope)
    assert result["operation"]["code"] == 0, result["operation"].get("reason")
    recipe = result["operation"]["data"]["edit_request"]
    assert recipe["expected_revision"] == revision
    assert recipe["expected_input_fingerprint"] == data["input_identity"]["input_fingerprint"]
    assert args == original and call(worker, "candidate.read", scope=scope) == before
    patch = {"action":"patch", "expected_revision":recipe["expected_revision"],
             "request":{"operations":recipe["operations"]}}
    call(worker, "candidate.change", {**patch, "preview":True}, scope=scope, op="preview")
    assert call(worker, "candidate.read", scope=scope) == before
    committed = call(worker, "candidate.change", patch, scope=scope, op="apply")
    assert committed["revision"] == revision+1
    stale = worker.dispatch(req("candidate.change",patch,scope=scope,op="stale"))
    assert not stale["ok"] and stale["error"]["code"]=="stale_revision"


def test_whiteboard_rejects_stale_and_mistyped_inner_guards(worker):
    scope = bind(worker)
    rev = call(worker, "candidate.change", {"action":"new_board","expected_revision":0},
               scope=scope, op="start")["revision"]
    before = call(worker, "candidate.read", scope=scope)
    assert rev == 1
    for bad in (0, 2, True, 1.0, "1", None):
        for outer in (False, True):
            args = author(rev, rev if outer else bad)
            if outer:
                args["request"]["arguments"]["expected_revision"] = bad
            reply = worker.dispatch(req("candidate.assist", args, scope=scope))
            assert not reply["ok"] and reply["error"]["code"]=="stale_revision"
    wrong = author(rev, rev, expected_input_fingerprint="1"*64)
    assert call(worker, "candidate.assist", wrong, scope=scope)["operation"]["code"] != 0
    result = call(worker, "candidate.assist", author(rev, rev), scope=scope)
    assert result["operation"]["data"]["candidate_revision"]==rev
    assert call(worker,"candidate.read",scope=scope)==before
