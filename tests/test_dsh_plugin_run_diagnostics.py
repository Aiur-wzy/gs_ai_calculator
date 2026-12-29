"""Actual failed runs, restart and repair via the same public surface as the plugin."""
import json
import os
from pathlib import Path

import pytest

from genshin_app.dsh_plugin_worker import jobs
from genshin_app.dsh_plugin_worker.run_diagnostics import MAX_ISSUES, describe_failure
from genshin_app.dsh_plugin_worker.service import Worker
from genshin_app.equipment.schema import PlanError
from tests.test_dsh_plugin_worker import (
    PLAN,
    bind,
    call,
    req,
    reviewed_plan_path,
    wait_for,
)
from tests.test_dsh_plugin_worker import worker as worker  # noqa: PLC0414


def submit(runtime, scope, plan, old):
    edit = call(runtime, "candidate.edit", {"expected_revision": old, "plan": plan}, scope=scope, op=f"edit-{old}")
    receipt = call(runtime, "run.submit", {"expected_revision": edit["revision"],
                   "input_sha256": edit["input_sha256"]}, scope=scope, op=f"run-{old}")
    return wait_for(runtime, scope, receipt["run_id"])


def test_current_reviews_use_the_same_immutable_generation_as_the_run(
        tmp_path, accepted_source_database, monkeypatch):
    from genshin_db import equipment_queries, queries

    database = accepted_source_database
    if not database.is_file():
        pytest.skip("local release database not available")
    runtime = Worker(database, tmp_path / "state", immutable_database=True)
    try:
        owner = bind(runtime)
        with runtime.jobs.database_read_scope():
            plan = json.loads(reviewed_plan_path(database).read_bytes())
        fixed = submit(runtime, owner, plan, 0)
        assert fixed["state"] == "settled"

        def inspect(view):
            return runtime.dispatch(req("candidate.inspect", {"action": "diagnostics",
                "request": {"view": view, "run_id": fixed["run_id"]}}, scope=owner))

        attempts = []

        def readonly(path):
            attempts.append(path)
            raise PermissionError("component directory is read-only")

        monkeypatch.setattr(equipment_queries, "database_lock", readonly)
        for view in ("mechanic_review", "revision_review"):
            reply = inspect(view)
            assert reply["ok"], reply
            assert reply["data"]["result"]["data"]["view"] == view
            assert reply["data"]["run_id"] == fixed["run_id"]
        assert attempts == []

        # A mutable worker still needs a successful lock before trusting the database.
        with monkeypatch.context() as mutable:
            mutable.setattr(runtime.jobs, "immutable_database", False)
            assert inspect("mechanic_review")["error"]["code"] == "matching_run_required"
            assert attempts == [database.resolve()]

        # An actual change of database metadata must still invalidate both views.
        original_meta = queries.get_meta
        with monkeypatch.context() as changed:
            changed.setattr(queries, "get_meta", lambda path: {**original_meta(path), "new_generation": True})
            for view in ("mechanic_review", "revision_review"):
                assert inspect(view)["error"]["code"] == "matching_run_required"

        # Simulate an active journal without touching the real release database.
        original_exists = os.path.lexists
        wal = str(database.resolve()) + "-wal"
        with monkeypatch.context() as live:
            live.setattr(os.path, "lexists", lambda path: path == wal or original_exists(path))
            for view in ("mechanic_review", "revision_review"):
                assert inspect(view)["error"]["code"] == "database_generation_not_immutable"
    finally:
        runtime.close()


def test_failed_field_survives_restart_and_repair(tmp_path, accepted_source_database):
    database = accepted_source_database
    if not database.is_file():
        pytest.skip("local release database not available")
    plan_path = reviewed_plan_path(database)
    state = tmp_path / "state"
    runtime = Worker(database, state)
    try:
        plan = json.loads(plan_path.read_bytes())
        plan["equipment_inputs"]["a"]["character_ref"]["db_character_id"] = 10009999
        failed = submit(runtime, bind(runtime), plan, 0)
        assert failed["state"] == "failed" and failed["input_revision"] == 1
        assert "receipt" not in failed and "artifacts" not in failed
        detail = failed["error"]["details"]
        assert detail["cause_reason"] == "missing_input" and detail["missing_input_count"] == 1
        assert detail["issues"][0]["path"] == "equipment_inputs.a"
        assert "10009999" in failed["error"]["message"] and detail["omitted"] == 0
    finally:
        runtime.close()
    runtime = Worker(database, state)
    try:
        owner = bind(runtime)
        def inspect(**query):
            return call(runtime, "candidate.inspect", {"action": "diagnostics", "request": query}, scope=owner)

        def error(who=owner, **query):
            return runtime.dispatch(req("candidate.inspect", {"action": "diagnostics", "request": query},
                                        scope=who))["error"]["code"]

        diagnostic = inspect()
        assert diagnostic["source"] == "run_failure" and diagnostic["matches_current_revision"]
        assert diagnostic["result"]["data"]["error"] == failed["error"]
        assert not diagnostic["writes"] and diagnostic["revision"] == 1
        assert error(view="assistance") == "diagnostic_result_unavailable"
        fixed = submit(runtime, owner, json.loads(plan_path.read_bytes()), 1)
        assert fixed["state"] == "settled" and fixed["qualification"]["can_accept"]
        assert fixed["input_revision"] == 2 and fixed["input_sha256"] != failed["input_sha256"]
        query = {"run_id": failed["run_id"]}
        assert call(runtime, "run.get", query, scope=owner) == failed
        other = call(runtime, "domain.bind", {"session_id": "another"})["scope_id"]
        assert runtime.dispatch(req("run.get", query, scope=other))["error"]["code"] == "run_not_found"
        assert error(other, **query) == "run_not_found"
        assert error(other) == "matching_run_required"
        assert inspect(**query)["matches_current_revision"] is False
        before = call(runtime, "candidate.read", scope=owner)
        for view in ("issues", "groups", "assistance", "hit_matches", "buff_coverage"):
            current = inspect(view=view)
            assert current["source"] == "saved_calculation" and current["matches_current_revision"]
            assert current["revision"] == 2 and current["run_id"] == fixed["run_id"]
            assert current["artifact_sha256"] and current["result"]["code"] == 0
        trial = {"view": "energy_trials", "trials": [{"id": "er-200", "stats": {"a": {"energy_recharge": 2}},
                  "roll_costs": {"ER": 3}, "note": "工程试算，不声明最佳"}]}
        assert error(run_id=fixed["run_id"], **trial) == "invalid_diagnostic_query"
        assert inspect(**trial)["source"] == "current_input_trial"
        exclusion = {"view": "energy_source_trial", "action_owner": "a", "element": "clear",
                     "source_kind": "weapon", "expected_count": 1}
        assert error(**exclusion) == "invalid_energy_source_trial"
        assert call(runtime, "candidate.read", scope=owner) == before
        call(runtime, "candidate.edit", {"expected_revision": 2, "plan": before["plan"]}, scope=owner, op="same")
        assert error() == "matching_run_required"
        assert not inspect(run_id=fixed["run_id"])["matches_current_revision"]
        assert not inspect(view="hit_matches", run_id=fixed["run_id"])["matches_current_revision"]
        assert error(run_id=fixed["run_id"], **exclusion) == "matching_run_required"
        assert error(other, run_id=fixed["run_id"], **exclusion) == "run_not_found"
        assert error(other, view="hit_matches", run_id=fixed["run_id"]) == "run_not_found"
        path, _ = runtime.jobs.artifact(runtime.scopes[owner], fixed["run_id"], "calculated")
        verify_saved_reference(tmp_path, path, other)
        path.write_bytes(b"{}")
        assert error(run_id=fixed["run_id"]) == "artifact_changed"
        assert error(run_id=fixed["run_id"], view="hit_matches") == "artifact_changed"
    finally:
        runtime.close()


def verify_saved_reference(tmp_path, path, other):
    from genshin_app.calculation_diagnostics import inspect_calculation_diagnostics
    from genshin_app.dsh_plugin_worker.editor import Editor
    history = Worker(None, tmp_path / "history")
    try:
        first = Editor(history.jobs, "history-a")
        second = Editor(history.jobs, "history-b")
        first.grant("open", str(path))
        saved = first.execute("open_saved_calculation", json.dumps([str(path)]))["data"]
        source = json.loads(path.read_bytes())["calculated"]["result"]
        assert saved["result"]["validation_scope"] == source["validation_scope"]
        assert saved["result"]["validation_scope"]["summary"]
        assert "hits" not in saved["result"]
        handle = {"report_handle": saved["report_handle"]}
        query = {"view": "issues"}
        method = "inspect_calculation_diagnostics"
        expected = inspect_calculation_diagnostics(json.loads(path.read_bytes())["calculated"], query)
        assert first.execute(method, json.dumps([handle, query]))["data"] == expected
        assert second.execute(method, json.dumps([handle]))["reason"] == "report_delivery_unavailable"
        assert first.execute(method, json.dumps([dict(handle, calculated={})]))["reason"] == "invalid_diagnostic_input"
        assert first.execute(method, json.dumps([{"report_handle": other}]))["reason"] == "report_delivery_unavailable"
    finally:
        history.close()


def test_public_projection_is_bounded_and_omissions_are_visible(tmp_path):
    row = {"path": "rotation_model.actions[1]", "code": "invalid", "message": r"检查 C:\private\local.json",
           "expected": 3, "actual": 0, "internal": "never echo", "children": [{"message": "never echo"}]}
    state, result = describe_failure(tmp_path, PlanError("invalid", details=[row] * (MAX_ISSUES + 7)))
    assert state == "failed"
    detail = result["error"]["details"]
    assert detail["issue_count"] == MAX_ISSUES + 7
    assert len(detail["issues"]) + detail["omitted"] == detail["issue_count"] and detail["omitted"] >= 7
    assert detail["issues"][0]["actual"] == 0 and detail["issues"][0]["expected"] == 3
    assert "private" not in str(result) and "never echo" not in str(result)
    state, result = describe_failure(tmp_path, PlanError("invalid", details={"issues":[
        {"field":"owner","message":"x"*10000,"expected":"never echo","actual":{"secret":True}}]}))
    assert "never echo" not in str(result) and "secret" not in str(result)
    assert "过长" in str(result)


def test_stellar_area_error_explains_both_location_and_timing(tmp_path):
    state, result = describe_failure(tmp_path, PlanError("mechanics_pending", details=[
        {"code": "direct_stellar_area_unbound", "path": "hit.e1"}]))
    assert state == "failed" and result["error"]["details"]["issues"][0]["path"] == "hit.e1"
    assert "battlefield.primary" in result["error"]["next"] and "顺序" in result["error"]["next"]


def test_unknown_error_records_only_local_positions(tmp_path):
    try:
        raise RuntimeError("never echo")
    except RuntimeError as exc:
        state, result = describe_failure(tmp_path, exc)
    assert state == "failed"
    ref = result["error"]["details"]["diagnostic_id"]
    trace = (tmp_path / f"worker-fault-{ref}.txt").read_text(encoding="utf8")
    assert Path(__file__).name in trace and "never echo" not in str(result) + trace
    assert str(tmp_path) not in trace
    assert describe_failure(tmp_path, PlanError("stop", "calculation_cancelled")) == ("cancelled", {})


def test_diagnostic_problem_cannot_leave_a_job_running(worker, monkeypatch):
    from genshin_app.dsh_plugin_worker import run_diagnostics

    def fail(*args, **kwargs):
        raise RuntimeError("unexpected")

    monkeypatch.setattr(jobs, "deliver_plan_file", fail)
    monkeypatch.setattr(run_diagnostics, "describe_failure", fail)
    scope = bind(worker)
    run = call(worker, "run.submit", {"plan": json.loads(PLAN.read_bytes())}, scope=scope, op="diagnose")
    failed = wait_for(worker, scope, run["run_id"])
    assert failed["state"] == "failed" and failed["error"]["code"] == "diagnostic_failed"
