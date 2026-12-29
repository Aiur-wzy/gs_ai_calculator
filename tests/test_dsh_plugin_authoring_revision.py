"""Plugin revisions guard authoring requests even when an imported file starts at zero."""
import copy
import json

import pytest

from genshin_app.equipment.files import fingerprint, input_view
from genshin_db import queries
from tests.test_authoring_assistance import attack_case
from tests.test_dsh_plugin_worker import PLAN_7350, bind, call, req
from tests.test_dsh_plugin_worker import worker as worker  # noqa: PLC0414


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


def test_assist_patch_accepts_its_own_guarded_recipe_and_reports_the_public_revision(worker):
    scope = bind(worker)
    plan = json.loads(PLAN_7350.read_bytes())
    assert not plan.get("extensions", {}).get("event_topology")
    for revision in (0, 1):
        call(worker, "candidate.edit", {"expected_revision": revision, "plan": plan}, scope=scope, op=f"input-{revision}")
    before = call(worker, "candidate.read", scope=scope)
    generated = call(worker, "candidate.assist", author(2, 2, kind="action_move",
                     payload={"action_id": "cast", "start": 0.05}), scope=scope)
    recipe = generated["operation"]["data"]["edit_request"]
    assert recipe["expected_input_fingerprint"] == fingerprint(input_view(plan))
    assert "gs_patch_candidate" in generated["desktop_hint"]
    args = {"expected_revision": 2, "request": {"name": "gs_patch_candidate", "arguments": recipe}}
    original = copy.deepcopy(args)
    preview = call(worker, "candidate.assist", {**args, "preview": True}, scope=scope, op="apply")
    assert preview["operation"]["code"] == 0 and not preview["writes"]
    assert preview["operation"]["data"]["revision"] == preview["revision"] == 2
    assert preview["operation"]["data"]["input_fingerprint"] == recipe["expected_input_fingerprint"]
    assert args == original and call(worker, "candidate.read", scope=scope) == before
    saved = call(worker, "candidate.assist", args, scope=scope, op="apply")
    data = saved["operation"]["data"]
    assert saved["writes"] and data["revision"] == data["current_input"]["candidate_revision"] == saved["revision"] == 3
    current = call(worker, "candidate.read", scope=scope)
    assert current["plan"]["rotation_model"]["actions"][0]["start"] == 0.05
    assert data["current_input"]["input_fingerprint"] == fingerprint(input_view(current["plan"]))
    assert call(worker, "candidate.assist", args, scope=scope, op="apply") == saved
    # Updating only the revision must not bypass a now stale file fingerprint.
    stale = {"expected_revision": 3, "request": {"name": "gs_patch_candidate",
             "arguments": {**recipe, "expected_revision": 3}}}
    rejected = call(worker, "candidate.assist", stale, scope=scope, op="stale")
    assert not rejected["writes"] and rejected["operation"]["reason"] == "agent_stale_revision"
    assert call(worker, "candidate.read", scope=scope) == current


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
