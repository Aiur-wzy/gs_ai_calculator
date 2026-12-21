import json

import pytest

from genshin_app.dsh_plugin_worker.service import Worker
from genshin_app.whiteboard import make_handoff
from tests.test_dsh_plugin_worker import ROOT, bind, call, req, wait_for
from tests.test_whiteboard_review import board_fixture


def release_board_plan(db):
    """One engineering hit using a real public character and DB/board handoff."""
    board = board_fixture()
    board["title"] = "插件白板验收 · 单次战技工程输入"
    board["team"][0].update(db_character_id=10000002, name="神里绫华", weapon=None, artifact_sets=[])
    board["team"][0]["panel"].update(hp=12000, **{"def": 500}, crit_dmg=.5, em=0)
    board["actions"] = board["actions"][:1]
    board["notes"] = "动作、倍率和面板仅用于检查审核后能否打开白板。"
    plan = make_handoff(board, db)
    evidence = {"status": "assumed", "source": "插件单命中工程验收"}
    rotation = plan["rotation_model"]
    rotation.update(initial_frontline="a", max_cycles=3)
    rotation["characters"][0].update(element="cryo", energy_capacity=80, initial_energy=80, **evidence)
    rotation["abilities"][0].update(**evidence)
    rotation["actions"][0].update(occupation_end=1.2, switch_allowed_at=1.2, **evidence)
    rotation["damage_report"]["active_hit_ids"] = ["h"]
    plan["manual_template"]["hits"] = [{"id": "h", "t": 1.1, "character": "a", "skill": "战技",
        "hit_name": "工程命中", "damage_type_ids": ["damage.elemental_skill"], "damage_system": "classic",
        "element": "cryo", "multiplier": 1}]
    plan["mechanics_model"] = {"schema_version": 1, "rules": [], "hit_events": [
        {"hit_id": "h", "action_id": "e", "order": 10}], "hit_patterns": [], "condition_events": [],
        "initial_state": {"rules": []}}
    return board, plan


@pytest.fixture
def workspace(tmp_path):
    db = ROOT / "data/genshin.db"
    if not db.is_file():
        pytest.skip("local release database not available")
    board, plan = release_board_plan(db)
    worker = Worker(db, tmp_path / "domain")
    try:
        scope = bind(worker)
        run = call(worker, "run.submit", {"plan": plan}, scope=scope, op="run-board")["run_id"]
        result = wait_for(worker, scope, run)
        assert result["calculation_status"] == "complete", result
        yield worker, scope, run, board
    finally:
        worker.close()


def test_user_review_to_real_whiteboard(workspace):
    worker, scope, run, board = workspace
    reviewed = call(worker, "whiteboard.review", {"run_id": run}, scope=scope)
    assert reviewed["review_checks"]["scope"] in ("partial", "current")
    assert reviewed["review_checks"]["acceptance_effect"] == "none"
    assert "review_checks" not in reviewed["review"]
    assert reviewed["review"]["target_kind"] == "whiteboard"
    assert reviewed["changes"]["kind"] == "create"
    assert set(reviewed["changes"]["fields"]) == set(board)
    assert reviewed["current_revision"] is None
    assert not worker.documents.root.exists()
    args = {"review": reviewed["review"]}
    applied = call(worker, "whiteboard.apply", args, scope=scope, op="review-click")
    assert applied["status"] == "applied"
    result = call(worker, "whiteboard.current", {"operation_id": "review-click"}, scope=scope)
    assert result["document"] == board
    assert result["receipt"] == applied
    assert call(worker, "whiteboard.current", {}, scope=scope) == result
    refreshed = call(worker, "whiteboard.review", {"run_id": run}, scope=scope)
    assert refreshed["review_checks"] == reviewed["review_checks"]
    assert refreshed["changes"]["kind"] == "same" and not refreshed["changes"]["fields"]
    assert refreshed["current_revision"] == board["revision"]
    assert refreshed["review"]["expected_target_sha256"] == applied["file_sha256"]
    new_click = call(worker, "whiteboard.apply", {"review": refreshed["review"]}, scope=scope, op="second-click")
    assert new_click["status"] == "already_current"


def test_changed_inputs_cannot_be_written_after_review(workspace):
    worker, scope, run, _ = workspace
    review = call(worker, "whiteboard.review", {"run_id": run}, scope=scope)["review"]
    call(worker, "candidate.edit", {"expected_revision": 0, "plan": {}}, scope=scope, op="edit")
    failure = worker.dispatch(req("whiteboard.apply", {"review": review}, scope=scope, op="stale-click"))
    assert failure["error"]["code"] == "stale_revision"
    assert not worker.documents.root.exists()


def test_review_detects_changed_destination_and_diagnostic(workspace):
    worker, scope, run, _ = workspace
    review = call(worker, "whiteboard.review", {"run_id": run}, scope=scope)["review"]
    call(worker, "whiteboard.apply", {"review": review}, op="first-click", scope=scope)
    old_target = worker.dispatch(req("whiteboard.apply", {"review": review}, op="different-click", scope=scope))
    assert old_target["error"]["code"] == "stale_review"
    assert worker.dispatch(req("whiteboard.review", {"run_id": "missing"}, scope=scope))["error"]["code"] == "run_not_found"
    # A real successfully persisted diagnostic package still requires a fix.
    path, _ = worker.jobs.artifact("session-A", run, "native_plan")
    incomplete = json.loads(path.read_bytes())
    del incomplete["rotation_model"]["damage_report"]["active_hit_ids"]
    another = call(worker, "run.submit", {"plan": incomplete}, scope=scope, op="diagnostic")["run_id"]
    assert wait_for(worker, scope, another)["calculation_status"] == "diagnostic"
    rejected = worker.dispatch(req("whiteboard.review", {"run_id": another}, scope=scope))
    assert rejected["error"]["code"] == "calculation_not_accepted"


def test_native_export_pins_owner_revision_destination_and_confirms_disk(workspace, tmp_path, monkeypatch):
    import hashlib

    from genshin_app.dsh_plugin_worker import save_copy

    worker, scope, run, _ = workspace
    target = tmp_path / "中文 带空格.calculated.json"
    source = {"run_id": run, "role": "calculated"}
    original = call(worker, "artifact.read", source, scope=scope)
    request = {"source": source, "path": str(target), "sha256": original["sha256"], "previous": None}

    def save(**changes):
        return call(worker, "artifact.save_copy", {**request, **changes}, scope=scope)

    other = bind(worker, "other-session")
    assert not worker.dispatch(req("artifact.save_copy", request, scope=other))["ok"]
    assert save(sha256="0" * 64)["reason"] == "target_changed"
    assert save(path=str(worker.jobs.root / "inside.json"))["reason"] == "destination_unavailable"
    assert not target.exists()
    receipt = save()
    assert receipt["saved"] and receipt["path"] == str(target)
    assert hashlib.sha256(target.read_bytes()).hexdigest() == original["sha256"]
    target.write_bytes(b"other writer")
    assert "reason" in save()
    assert target.read_bytes() == b"other writer"
    old = hashlib.sha256(target.read_bytes()).hexdigest()
    assert save(previous=old)["saved"]
    assert target.with_name(target.name + ".previous").read_bytes() == b"other writer"
    monkeypatch.setattr(save_copy, "digest", lambda _: None)
    assert save(path=str(tmp_path / "readback.json"))["reason"] == "save_unconfirmed"


def test_applied_document_export_is_the_approved_revision(workspace, tmp_path):
    import hashlib
    worker, scope, run, _ = workspace
    review = call(worker, "whiteboard.review", {"run_id": run}, scope=scope)["review"]
    approved = call(worker, "whiteboard.apply", {"review": review}, scope=scope, op="save-old")
    target = tmp_path / "审核原件.json"
    request = {"source": {"operation_id": "save-old"}, "path": str(target),
               "sha256": approved["file_sha256"], "previous": None}
    assert call(worker, "artifact.save_copy", request, scope=scope)["saved"]
    assert hashlib.sha256(target.read_bytes()).hexdigest() == approved["file_sha256"]
