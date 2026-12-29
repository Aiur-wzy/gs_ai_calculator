"""Offline recovery checks for binding targets and direct damage profile errors."""
import copy
import json

import pytest

from genshin_app.authoring_assistance import authoring_assistance, handler_matrix
from genshin_app.dsh_plugin_worker import run_diagnostics
from genshin_app.equipment import compose_equipment_plan, composer, new_plan
from genshin_app.equipment.agent_execution_materialization import (
    plan_binding_fingerprint,
)
from genshin_app.equipment.files import json_bytes
from genshin_app.equipment.mechanics import enable_mechanics
from genshin_app.equipment.schema import PlanError
from tests.test_agent_execution_materialization import (
    _runtime_base,
    _runtime_document,
    _runtime_topology,
)
from tests.test_authoring_assistance import request
from tests.test_direct_stellar_damage_contract import direct_stellar_profile
from tests.test_dsh_plugin_author import metadata as metadata  # noqa: PLC0414
from tests.test_dsh_plugin_author import move, recipe, start
from tests.test_dsh_plugin_worker import PLAN_7350, call, req
from tests.test_dsh_plugin_worker import worker as worker  # noqa: PLC0414
from tests.test_skill_native_causal_example import draft
from tests.test_special_reactions import direct_lunar_profile


@pytest.mark.parametrize("ids", [None, [], True, {}, "", "a", [""], [" "], [1], ["x", "x"]])
def test_invalid_ids_do_not_ask_for_a_report(ids):
    plan = draft()
    with pytest.raises(PlanError) as exc:
        authoring_assistance(request(plan, "binding_refresh", {"binding_ids": ids}), plan=plan)
    assert exc.value.details["path"] == "payload.binding_ids"
    assert "effect_bindings" in exc.value.details["recovery"] and "组合" not in str(exc.value)
    if ids != []:
        with pytest.raises(PlanError) as exc:
            authoring_assistance(request(plan, "binding_refresh", {"materialization": True, "binding_ids": ids}),
                                 plan=plan)
        assert exc.value.details["path"] == "payload.binding_ids"


def test_invalid_target_is_reported_at_the_correct_step_without_a_lookup(worker, monkeypatch):
    scope = start(worker, json.loads(PLAN_7350.read_bytes()))
    before = call(worker, "candidate.read", scope=scope)
    monkeypatch.setattr(composer, "compose_equipment_plan", lambda *_a, **_kw: pytest.fail("unexpected compose"))
    for _ in range(2):
        result = worker.dispatch(req("candidate.author", recipe("binding_refresh"), scope=scope, op="empty"))
        error = result["error"]
        assert "effect_bindings" in error["details"]["recovery"]
        assert "组合" not in error["message"] and error["details"]["writes"] is False
    row = {"id": "refresh", "kind": "binding_refresh", "payload": {"binding_ids": [" "]}}
    for first, index in [(move(), 1), (move("not-here"), 0)]:
        args = recipe("batch", {"steps": [first, row]})
        details = worker.dispatch(req("candidate.author", args, scope=scope, op="batch"))["error"]["details"]
        assert details["step_index"] == index and details["writes"] is False
        if index == 1:
            assert details["path"] == "payload.binding_ids" and "effect_bindings" in details["recovery"]
            assert details["cause"]["path"] == details["path"]
    assert call(worker, "candidate.read", scope=scope) == before


def test_binding_identity_and_stale_batch_report(tmp_path):
    report = compose_equipment_plan(draft(), tmp_path / "no.db")
    plan = report["plan"]
    correct = handler_matrix()["binding_refresh"]["example"]
    correct["binding_ids"][0] = plan["effect_bindings"][0]["binding_id"]
    for ids in (["old-id"], ["teaching"]):
        ambiguous = copy.deepcopy(report)
        ambiguous["effect_requirements"] *= 2
        with pytest.raises(PlanError) as exc:
            authoring_assistance(request(plan, "binding_refresh", {"binding_ids": ids}),
                                 plan=plan, composition_report=ambiguous)
        assert exc.value.details["path"] == "payload.binding_ids"
    action = plan["rotation_model"]["actions"][0]
    steps = [move(action["id"], action["start"] + 1), {"kind": "binding_refresh", "id": "rebind", "payload": correct}]
    with pytest.raises(PlanError) as exc:
        authoring_assistance(request(plan, "batch", {"steps": steps}), plan=plan, composition_report=report)
    assert exc.value.reason == "authoring_composition_stale"
    assert exc.value.details["step_index"] == 1 and "分开" in exc.value.details["recovery"]
    initial = copy.deepcopy(plan)
    initial["effect_bindings"][0]["source_fingerprint"] = "0" * 64
    initial["effect_bindings"][0]["coverage"].update(state="complete", reviewed_by="old",
        source_fingerprint=report["effect_requirements"][0]["source_fingerprint"])
    restored = authoring_assistance(request(initial, "binding_refresh", correct), plan=initial,
                                     composition_report={**report, "plan": initial})["preview_input"]
    coverage = restored["effect_bindings"][0]["coverage"]
    assert coverage["state"] == "unreviewed" and coverage["reviewed_by"] is None
    assert authoring_assistance(request(restored, "binding_refresh", correct), plan=restored,
                               composition_report={**report, "plan": restored})["edit_request"] is None


def test_explicit_materialization_alone_and_both_targets_are_atomic():
    source, _, rotation, mechanics = _runtime_base()
    plan = enable_mechanics(new_plan(source["manual_template"]))
    plan.update(rotation_model=rotation, mechanics_model=mechanics)
    topology = _runtime_topology(periodic=False)
    doc = _runtime_document(plan, topology, periodic=False)
    plan["extensions"].update(event_topology=topology, agent_execution_materialization=doc)
    plan["effect_bindings"] = [{"binding_id": "b", "source_fingerprint": "a" * 64, "coverage": {
        "state": "complete", "reviewed_by": "old", "source_fingerprint": "a" * 64}}]
    original = copy.deepcopy(plan)
    for payload in ({"materialization": True}, {"materialization": True, "binding_ids": []}):
        result = authoring_assistance(request(plan, "binding_refresh", payload), plan=plan)
        updated = result["preview_input"]["extensions"]["agent_execution_materialization"]
        assert updated["sources"] == doc["sources"] and updated["entries"] == doc["entries"]
    with pytest.raises(PlanError) as exc:
        authoring_assistance(request(plan, "binding_refresh", {"materialization": 1}), plan=plan)
    assert exc.value.details["path"] == "payload.materialization"
    both = {"materialization": True, "binding_ids": ["b"]}
    with pytest.raises(PlanError):
        authoring_assistance(request(plan, "binding_refresh", both), plan=plan)
    assert plan == original
    report = {"plan": plan, "effect_requirements": [{"binding_id": "b", "source_fingerprint": "b" * 64}]}
    current = authoring_assistance(request(plan, "binding_refresh", both), plan=plan,
                                   composition_report=report)["preview_input"]
    assert current["effect_bindings"][0]["coverage"]["state"] == "unreviewed"
    materialized = current["extensions"]["agent_execution_materialization"]
    assert materialized["plan_binding"]["input_fingerprint"] == plan_binding_fingerprint(current)
    assert plan == original


def damaged_plan(variant, missing):
    profile = direct_stellar_profile() if variant == "stellar" else direct_lunar_profile()
    if missing:
        del profile["profile_content_hash"]
    else:
        profile["parameters"]["multiplier"] += 1
    plan = json.loads(PLAN_7350.read_bytes())
    event = {"id": "sample.unique", "kind": f"direct_{variant}_damage", "ability_profile": profile}
    plan["mechanics_model"]["special_reaction_events"] = [event]
    path = ("mechanics_model.special_reaction_events" + ("[0]" if missing else ".0")
            + ".ability_profile.profile_content_hash")
    return plan, {"issues": [{"path": path, "code": "schema" if missing else f"direct_{variant}_profile_hash"}]}


@pytest.mark.parametrize("variant", ["lunar", "stellar"])
@pytest.mark.parametrize("missing", [True, False])
def test_manual_profile_guidance_uses_current_public_assist_and_preserves_other_issues(worker, variant, missing):
    plan, details = damaged_plan(variant, missing)
    details["issues"].append({"code": "another_defect", "path": "unrelated"})
    before = copy.deepcopy(plan)
    hint = run_diagnostics.profile_recovery(details, plan, 1)
    assert "gs_hash_input" in hint and "expected_revision=1" in hint
    assert "组合" not in hint and "binding_refresh" not in hint
    row, other = details["issues"]
    assert row["profile_pointer"] == "/mechanics_model/special_reaction_events/0/ability_profile"
    assert row["hash_kind"] == f"direct_{variant}_damage_profile" and row["event_id"] == "sample.unique"
    assert row["hash_patch"] == {"op": "add" if missing else "replace",
                                 "path": row["profile_pointer"] + "/profile_content_hash"}
    assert other == {"code": "another_defect", "path": "unrelated"}
    scope = start(worker, plan)
    value = call(worker, "candidate.read", scope=scope)["plan"]["mechanics_model"]["special_reaction_events"][0]
    data = {"kind": row["hash_kind"], "value": value["ability_profile"]}
    response = call(worker, "candidate.assist", {"expected_revision": 1, "request": {
        "name": "gs_hash_input", "arguments": data}}, scope=scope)
    assert not response["writes"] and response["operation"]["code"] == 0
    assert len(response["operation"]["data"]["content_hash"]) == 64
    assert response["operation"]["data"]["authority"] == "none"
    patch = {**row["hash_patch"], "value": response["operation"]["data"]["content_hash"]}
    preview = call(worker, "candidate.change", {"action": "patch", "expected_revision": 1, "preview": True,
                   "request": {"operations": [patch]}}, scope=scope, op="preview")
    assert not preview["writes"] and "mechanics_model" in preview["changed_roots"]
    bad = {"name": "gs_hash_input", "arguments": {**data, "extra": True}}
    rejected = call(worker, "candidate.assist", {"expected_revision": 1, "request": bad}, scope=scope)
    assert rejected["operation"]["reason"] == "agent_tool_input" and not rejected["writes"]
    stale = worker.dispatch(req("candidate.assist", {"expected_revision": 2, "request": bad}, scope=scope))
    assert stale["error"]["code"] == "stale_revision"
    assert call(worker, "candidate.read", scope=scope)["plan"] == plan == before


@pytest.mark.parametrize("which", ["wrong_code", "wrong_type", "wrong_id", "missing_event", "ambiguous", "other_hash",
                                   "reviewed", "already_fixed", "unsupported"])
def test_profile_guidance_requires_identity_kind_and_capability(which, monkeypatch):
    plan, details = damaged_plan("stellar", False)
    rows = plan["mechanics_model"]["special_reaction_events"]
    if which == "wrong_code":
        details["issues"][0]["code"] = "direct_lunar_profile_hash"
    elif which == "wrong_type":
        rows[0]["kind"] = "unrelated"
    elif which == "wrong_id":
        details["issues"][0]["event_id"] = "different"
    elif which == "missing_event":
        rows.clear()
    elif which == "ambiguous":
        rows *= 2
    elif which == "other_hash":
        details["issues"][0]["path"] = "mechanics_model.special_reaction_events.0.other.profile_content_hash"
    elif which == "reviewed":
        rows[0]["ability_profile"]["status"] = "confirmed"
    elif which == "already_fixed":
        rows[0]["ability_profile"] = direct_stellar_profile()
    else:
        monkeypatch.setattr("genshin_app.dsh_plugin_worker.assistance.READ", frozenset())
    original = copy.deepcopy(details)
    assert not run_diagnostics.profile_recovery(details, plan, 1) and details == original


def test_failure_readback_rechecks_current_digest_revision_capability_and_optional_errors(worker, monkeypatch):
    plan, details = damaged_plan("stellar", False)
    scope = start(worker, plan)
    source = call(worker, "candidate.read", scope=scope)
    owner = worker.scopes[scope]
    original = {"code": "delivery_failed", "details": details, "next": "original failure"}
    sha = source["input_sha256"]
    with worker.jobs.connection() as db:
        db.execute("INSERT INTO runs(id,owner,operation,instance,sha,input,intent,state,result) "
                   "VALUES(?,?,?,?,?,?,?,'failed',?)",
                   ("failed", owner, "calc", worker.jobs.instance, sha, json_bytes(plan), "candidate:1:" + sha,
                    json_bytes({"error": original})))

    def error():
        current = call(worker, "run.get", {"run_id": "failed"}, scope=scope)["error"]
        inspected = call(worker, "candidate.inspect", {"action": "diagnostics", "request": {"run_id": "failed"}},
                         scope=scope)
        assert inspected["result"]["data"]["error"] == current
        return current

    assert "gs_hash_input" in error()["next"] and "gs_hash_input" in error()["next"]
    for missing in ("candidate.assist", "candidate.read", "candidate.change"):
        with monkeypatch.context() as patch:
            patch.setattr(worker, "methods", tuple(m for m in worker.methods if m != missing))
            assert error() == original
    with monkeypatch.context() as patch:
        patch.setattr(run_diagnostics, "profile_recovery", lambda *_: 1 / 0)
        assert error() == original
    # An identical reimport is a different revision. A reordered draft is also ineligible.
    call(worker, "candidate.edit", {"expected_revision": 1, "plan": plan}, scope=scope, op="same")
    assert error() == original
    plan["mechanics_model"]["special_reaction_events"].insert(0, {"id": "new"})
    call(worker, "candidate.edit", {"expected_revision": 2, "plan": plan}, scope=scope, op="reordered")
    assert error() == original
