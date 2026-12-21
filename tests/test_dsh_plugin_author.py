"""A batch stays inside the worker, including when the native input is large."""
import copy
import json
from contextlib import closing

import pytest

from genshin_app.dsh_plugin_worker.service import Worker
from genshin_app.equipment import compose_equipment_plan
from genshin_app.equipment.files import fingerprint, input_view, json_bytes
from genshin_app.whiteboard import new_whiteboard
from genshin_db import queries
from tests.test_authoring_assistance import attack_case
from tests.test_dsh_plugin_worker import PLAN_7350, bind, call, req
from tests.test_dsh_plugin_worker import worker as worker  # noqa: PLC0414
from tests.test_skill_native_causal_example import draft


@pytest.fixture(autouse=True)
def metadata(monkeypatch):
    monkeypatch.setattr(queries, "get_meta", lambda *_: {"version_lines": ["release"], "datasets": {}})


def start(worker, plan):
    scope = bind(worker)
    call(worker, "candidate.edit", {"expected_revision": 0, "plan": plan}, scope=scope, op="start")
    return scope


def recipe(kind, payload=None, revision=1, **extra):
    return {"expected_revision": revision, "request": {
        "version": 1, "kind": kind, "request_id": "timing1", "payload": payload or {}, **extra}}


def move(identity="cast", start=0.05, **kwargs):
    return {"id": "shift", "kind": "action_move", "payload": {"action_id": identity, "start": start, **kwargs}}


def test_author_capability_preview_atomic_move_and_idempotency(worker, tmp_path):
    required = ["candidate.author", "candidate.arrange"]
    assert call(worker, "runtime.hello", {"required_methods": required})["methods"]
    with closing(Worker(None, tmp_path / "history")) as history:
        assert not set(required) & set(call(history, "runtime.hello")["methods"])
    plan = json.loads(PLAN_7350.read_bytes())
    scope = start(worker, plan)
    args = recipe("batch", {"steps": [move()]})
    before = call(worker, "candidate.read", scope=scope)
    preview = call(worker, "candidate.author", {**args, "preview": True}, scope=scope)
    assert preview["execution_validation"]["status"] == "structurally_valid"
    assert not preview["writes"] and preview["edit_status"] == "preview"
    assert preview["input_sha256"] == before["input_sha256"]
    assert preview["input_fingerprint"] == fingerprint(input_view(plan))
    assert any(gap["code"] == "absolute_time_not_moved" for gap in preview["gaps"])
    assert call(worker, "candidate.read", scope=scope) == before
    receipt = call(worker, "candidate.author", args, scope=scope, op="apply")
    assert receipt["writes"] and receipt["revision"] == 2 and receipt["edit_status"] == "committed"
    assert not receipt["calculation_executed"] and not receipt["game_facts_verified"]
    assert call(worker, "candidate.author", args, scope=scope, op="apply") == receipt
    assert worker.dispatch(req("candidate.author", args, scope=scope, op="other"))["error"]["code"] == "stale_revision"
    changed = recipe("action_move", move()["payload"])
    assert worker.dispatch(req("candidate.author", changed, scope=scope, op="apply"))["error"]["code"] == "operation_conflict"
    after = call(worker, "candidate.read", scope=scope)
    assert after["input_sha256"] == receipt["input_sha256"]
    assert receipt["input_fingerprint"] == fingerprint(input_view(after["plan"]))
    assert after["plan"]["manual_template"]["hits"] == plan["manual_template"]["hits"]
    assert after["plan"]["rotation_model"]["actions"][0]["occupation_end"] == pytest.approx(0.15)
    assert len(call(worker, "candidate.history", scope=scope)["items"]) == 1
    with closing(Worker(worker.database, worker.jobs.root)) as resumed:
        bound = bind(resumed)
        assert call(resumed, "candidate.author", args, scope=bound, op="apply") == receipt
        catalog = call(resumed, "candidate.author", recipe("catalog", revision=2), scope=bound)
        assert not catalog["writes"] and "batch" in catalog["handler_matrix"]
        assert catalog["input_identity"]["input_fingerprint"] == receipt["input_fingerprint"]


def test_author_large_input_avoids_duplicating_native_fragments_and_retains_unreviewed(worker):
    plan, payload = attack_case()
    plan["manual_template"]["meta"]["assumptions"] = ["工程草稿" * 200] * 140
    assert len(json_bytes(plan)) > 256 * 1024
    scope = start(worker, plan)
    catalog = recipe("catalog", expected_revision=1)["request"]
    prior = call(worker, "candidate.assist", {"expected_revision": 1, "request": {
        "name": "gs_validate_agent_materialization", "arguments": {"request": catalog}}}, scope=scope)
    basis = prior["operation"]["data"]["input_identity"]["input_fingerprint"]
    assert basis == fingerprint(input_view(plan))
    args = recipe("batch", {"steps": [{"id": "attack", "kind": "attack_bundle", "payload": payload},
                                      move("skill.cast", 0.05)]}, expected_revision=1,
                  expected_input_fingerprint=basis)
    original = copy.deepcopy(args)
    reply = call(worker, "candidate.author", args, scope=scope, op="bundle")
    assert args == original and reply["revision"] == 2
    assert reply["counts"]["delta"]["hit_patterns"] == reply["counts"]["delta"]["rules"] == 1
    assert len(json_bytes(reply)) < 8192
    assert not {"fragment", "edit_request", "preview_input", "handler_matrix"}.intersection(reply)
    candidate = call(worker, "candidate.read", scope=scope)["plan"]
    assert candidate["effect_bindings"][0]["coverage"]["state"] == "unreviewed"
    assert candidate["mechanics_model"]["rules"][0]["status"] == "assumed"
    assert candidate["rotation_model"]["actions"][0]["start"] == 0.05


def test_author_rollback_on_bad_step_and_invalid_guards(worker):
    plan = json.loads(PLAN_7350.read_bytes())
    scope = start(worker, plan)
    invalid = {**move("not-found"), "id": "missing"}
    failed = worker.dispatch(req("candidate.author", recipe("batch", {"steps": [move(), invalid]}),
                                 scope=scope, op="invalid"))["error"]
    assert failed["details"]["step_id"] == "missing" and not failed["details"]["writes"]
    for args, reason in (
        (recipe("action_move", move()["payload"], expected_revision=True), "stale_revision"),
        (recipe("action_move", move()["payload"], expected_revision=0), "stale_revision"),
        (recipe("action_move", move()["payload"], expected_input_fingerprint="a" * 64), "agent_stale_revision"),
        (recipe("mechanics_fragment", {"calculated_result": {"total_damage": 1}}), "authoring_fragment_invalid"),
        (recipe("mechanics_fragment", {"approval": "approved"}), "authoring_fragment_invalid"),
        ({**recipe("action_move"), "preview": 1}, "invalid_request"),
    ):
        reply = worker.dispatch(req("candidate.author", args, scope=scope, op="reject"))
        assert reply["error"]["code"] == reason, reply
    assert call(worker, "candidate.read", scope=scope)["plan"] == plan
    assert call(worker, "candidate.history", scope=scope)["items"] == []
    no_change = recipe("action_move", move(start=0)["payload"])
    same = call(worker, "candidate.author", no_change, scope=scope, op="noop")
    assert same["revision"] == 1 and not same["writes"] and same["edit_status"] == "no_op"
    call(worker, "candidate.edit", {"expected_revision": 1, "plan": new_whiteboard()}, scope=scope, op="replace")
    assert call(worker, "candidate.author", no_change, scope=scope, op="noop") == same
    error = worker.dispatch(req("candidate.author", {**no_change, "expected_revision": 2}, scope=scope, op="board"))
    assert error["error"]["code"] == "authoring_native_plan_required"


def test_author_uses_explicit_time_binding_and_limits_gaps(worker):
    plan = json.loads(PLAN_7350.read_bytes())
    scope = start(worker, plan)
    link = {"collection": "/manual_template/hits", "id": "h0", "fields": ["t"]}
    steps = [{**move(start=0.01 * index, relative_bindings=[link]), "id": str(index)} for index in range(1, 11)]
    reply = call(worker, "candidate.author", recipe("batch", {"steps": steps}), scope=scope, op="timing")
    assert len(reply["gaps"]) == 8 and reply["gaps_omitted"] == 2
    result = call(worker, "candidate.read", scope=scope)["plan"]
    assert result["manual_template"]["hits"][0]["t"] == pytest.approx(0.3)
    assert result["rotation_model"]["events"] == plan["rotation_model"]["events"]


def test_refresh_uses_current_report_without_confirming(worker, tmp_path):
    report = compose_equipment_plan(draft(), tmp_path / "absent.db")
    scope = start(worker, report["plan"])
    args = recipe("binding_refresh", {"binding_ids": ["teaching"]})
    reply = call(worker, "candidate.author", args, scope=scope, op="refresh")
    assert reply["writes"] and reply["binding_changes"]
    result = call(worker, "candidate.read", scope=scope)["plan"]
    binding = result["effect_bindings"][0]
    assert binding["source_fingerprint"] == report["effect_requirements"][0]["source_fingerprint"]
    assert binding["coverage"]["state"] == "unreviewed" and binding["coverage"]["reviewed_by"] is None
