import base64
import hashlib
import io
import json
import sqlite3
import struct
import threading
import time
from pathlib import Path

import pytest

from genshin_app.dsh_plugin_worker import jobs
from genshin_app.dsh_plugin_worker.__main__ import serve
from genshin_app.dsh_plugin_worker.protocol import (
    MAX_FRAME,
    WorkerError,
    decode_request,
    read_frame,
    write_frame,
)
from genshin_app.dsh_plugin_worker.service import Worker
from genshin_db.queries import get_meta

ROOT = Path(__file__).resolve().parents[1]
PLAN = ROOT / "plugins/dsh-genshin/client-src/sample/two-noblesse.plan.json"
PLAN_7350 = ROOT / "tests/fixtures/dsh_plugin/two-noblesse-7.3.50.plan.json"
PLAN_7352 = ROOT / "tests/fixtures/dsh_plugin/two-noblesse-7.3.52.plan.json"


def reviewed_plan_path(database):
    # The plugin's original demo must stay paired with its sealed 7.2.54 report.
    # Use a separately reviewed input for each live DB. Never rewrite proof at runtime.
    release = get_meta(database)["datasets"]["equipment"]["lines"]["release"]
    for path in (PLAN, PLAN_7350, PLAN_7352):
        inputs = json.loads(path.read_bytes())["equipment_inputs"]
        if inputs and all(item["data_version"]["upstream_commit"] == release["upstream_commit"]
                          for item in inputs.values()):
            return path
    pytest.fail(f"Review the two-Noblesse fixture for {release['upstream_commit']}")


def req(method, params=None, *, scope=None, op=None):
    value = {"protocol": 1, "request_id": "query-1", "method": method, "params": params or {}}
    if scope:
        value["scope_id"] = scope
    if op:
        value["operation_id"] = op
    return value


def call(worker, *args, **kwargs):
    response = worker.dispatch(req(*args, **kwargs))
    assert response["ok"], response
    return response["data"]


def bind(worker, owner="session-A"):
    call(worker, "runtime.hello")
    return call(worker, "domain.bind", {"session_id": owner})["scope_id"]


def wait_for(worker, scope, run):
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        data = call(worker, "run.get", {"run_id": run}, scope=scope)
        if data["state"] not in jobs.ACTIVE:
            return data
        time.sleep(.04)
    pytest.fail("run failed to reach a terminal state")


@pytest.fixture
def worker(tmp_path):
    database = tmp_path / "placeholder.db"
    database.touch()
    service = Worker(database, tmp_path / "state")
    try:
        yield service
    finally:
        service.close()


@pytest.mark.parametrize("kind", ["native", "whiteboard"])
def test_read_unsubmitted_revision_is_the_exact_reviewed_input(worker, monkeypatch, kind):
    from genshin_app.dsh_plugin_worker import service
    from genshin_app.equipment.files import json_bytes, native_input
    from genshin_app.whiteboard import new_whiteboard

    scope = bind(worker)
    other = bind(worker, "session-B")
    if kind == "native":
        plan = json.loads(PLAN.read_bytes())
        plan["resolved_template"] = {"ignored": True}
        expected = native_input(plan)
    else:
        plan = expected = new_whiteboard()
    call(worker, "candidate.edit", {"expected_revision": 0, "plan": plan}, scope=scope, op="draft")
    before = call(worker, "candidate.read", scope=scope)
    preview = call(worker, "whiteboard.draft", {"revision": 1}, scope=scope)
    assert preview["draft_only"] and preview["review"]["target_kind"] == kind
    raw = json_bytes(expected)
    monkeypatch.setattr(service, "CHUNK_BYTES", len(raw)//2 + 1)
    data = bytearray()
    while True:
        part = call(worker, "whiteboard.bytes", {"revision": 1, "offset": len(data)}, scope=scope)
        assert part["sha256"] == preview["review"]["target_fingerprint"]
        assert part["bytes"] == len(raw) and part["offset"] == len(data)
        data += base64.b64decode(part["content_base64"], validate=True)
        if part["next_offset"] is None:
            break
        assert part["next_offset"] == len(data)
    assert data == raw
    assert call(worker, "candidate.read", scope=scope) == before
    assert call(worker, "run.list", scope=scope)["recent"] == []
    read = {"revision": 1, "offset": 0}
    assert worker.dispatch(req("whiteboard.bytes", read, scope=other))["error"]["code"] == "stale_revision"
    call(worker, "candidate.edit", {"expected_revision": 1, "plan": plan}, scope=scope, op="next")
    assert worker.dispatch(req("whiteboard.bytes", read, scope=scope))["error"]["code"] == "stale_revision"


@pytest.mark.parametrize("value", [b'{"n":1,"n":2}', b'1e999', b'NaN', b'["\xff"]', b'[' * 102 + b']' * 102])
def test_rejects_nonportable_json(value):
    with pytest.raises(WorkerError):
        decode_request(value)


def test_framing_and_handshake(worker):
    class Pieces(io.BytesIO):
        def read(self, n=-1):
            return super().read(min(3, n))

    source, reply = io.BytesIO(), io.BytesIO()
    write_frame(source, req("domain.bind", {"session_id": "中文"}))
    write_frame(source, req("runtime.hello"))
    write_frame(source, req("domain.bind", {"session_id": "中文"}))
    assert serve(worker, Pieces(source.getvalue()), reply) == 0
    reply.seek(0)
    assert json.loads(read_frame(reply))["error"]["code"] == "handshake_required"
    assert json.loads(read_frame(reply))["data"]["max_frame_bytes"] == MAX_FRAME
    assert json.loads(read_frame(reply))["data"]["scope_id"]
    assert read_frame(reply) is None
    for broken in (b"\x00", struct.pack(">I", MAX_FRAME + 1), struct.pack(">I", 10) + b"{"):
        assert serve(worker, Pieces(broken), io.BytesIO()) == 2


def test_durable_edit_operation_and_scope(worker):
    scope = bind(worker)
    draft = {"expected_revision": 0, "plan": {"title": "草稿"}}
    edited = call(worker, "candidate.edit", draft, scope=scope, op="edit-1")
    assert call(worker, "candidate.edit", draft, scope=scope, op="edit-1") == edited
    assert worker.dispatch(req("candidate.edit", {**draft, "plan": {}}, scope=scope, op="edit-1"))["error"]["code"] == "operation_conflict"
    assert worker.dispatch(req("candidate.edit", draft, scope=scope, op="edit-2"))["error"]["code"] == "stale_revision"
    other = bind(worker, "other")
    assert call(worker, "candidate.read", scope=other)["plan"] is None
    call(worker, "domain.unbind", scope=scope)
    assert worker.dispatch(req("candidate.read", scope=scope))["error"]["code"] == "scope_required"
    resumed = bind(worker)
    assert resumed != scope
    assert call(worker, "candidate.read", scope=resumed)["plan"] == draft["plan"]


def test_inflight_scope_cancel_and_retry(worker, monkeypatch):
    from genshin_engine.execution_control import check_execution_cancelled
    started = threading.Event()

    def until_cancelled(*args, **kwargs):
        started.set()
        while True:
            check_execution_cancelled()
            time.sleep(.002)

    monkeypatch.setattr(jobs, "deliver_plan_file", until_cancelled)
    scope = bind(worker)
    other = bind(worker, "other")
    run = call(worker, "run.submit", {"plan": {}}, op="run-1", scope=scope)["run_id"]
    assert started.wait(10)
    same = call(worker, "run.submit", {"plan": {}}, op="run-1", scope=scope)
    assert same["run_id"] == run
    assert worker.dispatch(req("run.get", {"run_id": run}, scope=other))["error"]["code"] == "run_not_found"
    queued = call(worker, "run.submit", {"plan": {}}, op="run-2", scope=scope)["run_id"]
    assert call(worker, "run.cancel", {"run_id": queued}, scope=scope, op="cancel-queued")["state"] == "cancelled"
    assert worker.dispatch(req("run.cancel", {"run_id": run}, scope=scope, op="cancel-queued"))["error"]["code"] == "operation_conflict"
    call(worker, "run.cancel", {"run_id": run}, scope=scope, op="cancel-running")
    assert wait_for(worker, scope, run)["state"] == "cancelled"


def test_native_calculation_reopen_and_review(tmp_path, accepted_source_database):
    database = accepted_source_database
    if not database.is_file():
        pytest.skip("local release database not available")
    state = tmp_path / "domain"
    plan = json.loads(reviewed_plan_path(database).read_bytes())
    worker = Worker(database, state)
    try:
        scope = bind(worker)
        query = call(worker, "data.query", {"view": "characters", "page_size": 1}, scope=scope)
        assert query["items"]
        meta = call(worker, "data.query", {"view": "meta"}, scope=scope)
        assert meta["upstream_commit"]
        qualification = call(worker, "data.query", {"view": "qualification"}, scope=scope)
        assert qualification["qualified"] and len(qualification["fingerprint"]) == 64
        lookup = call(worker, "data.query", {"view": "context", "request": {
            "characters": [{"id": query["items"][0]["id"], "sections": ["character"]}]}}, scope=scope)
        assert lookup["items"][0]["status"] == "ok"
        draft = call(worker, "candidate.edit", {"expected_revision": 0, "plan": plan}, scope=scope, op="import")
        assert "preflight" in call(worker, "candidate.preflight", scope=scope)
        run = call(worker, "run.submit", {"expected_revision": draft["revision"],
                   "input_sha256": draft["input_sha256"]}, scope=scope, op="run-1")["run_id"]
        result = wait_for(worker, scope, run)
        assert result["state"] == "settled", result
        assert result["summary"]["total_damage"] == pytest.approx(6156.0)
        review = call(worker, "whiteboard.review", {"run_id": run}, scope=scope)["review"]
        assert review["target_kind"] == "native"
        assert not worker.documents.root.exists()
        first = call(worker, "whiteboard.apply", {"review": review}, scope=scope, op="approval")
        assert first["status"] == "applied"
        assert call(worker, "whiteboard.current", {"operation_id": "approval"}, scope=scope)["document"]["plan_id"] == plan["plan_id"]
        assert call(worker, "whiteboard.apply", {"review": review}, scope=scope, op="approval") == first
        # The independently committed file survives a lost result acknowledgement.
        with worker.jobs.connection() as db:
            db.execute("UPDATE applications SET result=NULL WHERE operation='approval'")
        assert call(worker, "whiteboard.recover", {"operation_id": "approval"}, scope=scope) == first
        other = bind(worker, "other")
        assert worker.dispatch(req("whiteboard.current", {"operation_id": "approval"}, scope=other))["error"]["code"] == "application_not_found"
        # Simulate loss of the process immediately after the durable file index
        # commit and before the job journal transaction.
        with worker.jobs.connection() as db:
            db.execute("UPDATE runs SET state='running',result=NULL WHERE id=?", (run,))
    finally:
        worker.close()
    next_database = tmp_path / "new-generation.db"
    next_database.touch()
    worker = Worker(next_database, state, immutable_database=True)
    try:
        scope = bind(worker)
        call(worker, "candidate.edit", {"expected_revision": 1, "plan": {}}, scope=scope, op="edit-again")
        assert call(worker, "run.submit", {"expected_revision": draft["revision"],
                    "input_sha256": draft["input_sha256"]}, scope=scope, op="run-1")["run_id"] == run
        # The new DB cannot be read until repaired. Historical pages must still
        # come from the old, locally committed artifact with its own evidence.
        (tmp_path / "new-generation.db-wal").touch()
        page = call(worker, "artifact.review", {"run_id": run, "request": {"view": "hits", "limit": 1}}, scope=scope)
        assert len(page["items"]) == 1
        # The caller changed both the live draft and the database. A historical
        # pointer still follows this specific checked run and its original bytes.
        for resource, pointer in (("report", ""), ("calculated", "/report")):
            part = call(worker, "artifact.review", {"run_id": run, "request": {
                "resource": resource, "pointer": pointer, "limit": 1}}, scope=scope)
            assert part["run_id"] == run and part["artifact_sha256"] == page["artifact_sha256"]
            assert part["next_offset"] == 1 and len(part["items"]) == 1
        for invalid in ({"resource": "other"}, {"resource": "report", "limit": 0},
                        {"resource": "report", "view": "hits"}, {"resource": "report", "pointer": "unrooted"}):
            assert not worker.dispatch(req("artifact.review", {"run_id": run, "request": invalid}, scope=scope))["ok"]
        other = bind(worker, "other")
        assert not worker.dispatch(req("artifact.review", {"run_id": run,
            "request": {"resource": "report"}}, scope=other))["ok"]
        parts, offset = [], 0
        while offset is not None:
            part = call(worker, "artifact.read", {"run_id": run, "role": "native_plan",
                        "offset": offset, "limit": 1024}, scope=scope)
            parts.append(base64.b64decode(part["content_base64"]))
            offset = part["next_offset"]
        raw = b"".join(parts)
        assert hashlib.sha256(raw).hexdigest() == part["sha256"]
        assert json.loads(raw)["plan_id"] == plan["plan_id"]
    finally:
        worker.close()


def test_abandoned_job_without_commit_never_claims_success(worker):
    scope = bind(worker)
    with worker.jobs.connection() as db:
        db.execute("INSERT INTO runs(id,owner,operation,instance,sha,input,state,intent) "
                   "VALUES('lost','session-A','run-1','dead','sha',?,'running','file:sha')", (b"{}",))
    data = call(worker, "run.get", {"run_id": "lost"}, scope=scope)
    assert data["state"] == "interrupted"
    assert data["error"]["code"] == "delivery_unconfirmed"


def test_immutable_database_does_not_create_app_lock_or_accept_a_live_journal(tmp_path):
    from genshin_db.equipment_queries import (
        equipment_read_session,
        immutable_database_scope,
    )
    db = tmp_path / "component" / "genshin.db"
    db.parent.mkdir()
    with sqlite3.connect(db) as connection:
        connection.execute("CREATE TABLE fixture (value TEXT)")
    original = list(db.parent.iterdir())
    with immutable_database_scope(db), equipment_read_session(db):
        assert sorted(db.parent.iterdir()) == original
    worker = Worker(db, tmp_path / "profile", immutable_database=True)
    try:
        scope = bind(worker)
        assert call(worker, "data.query", {"view": "capabilities"}, scope=scope)["views"]
        (db.parent / "genshin.db-wal").touch()
        blocked = worker.dispatch(req("data.query", {"view": "meta"}, scope=scope))
        assert blocked["error"]["code"] == "database_generation_not_immutable"
    finally:
        worker.close()
    (db.parent / "genshin.db-wal").unlink()
    with equipment_read_session(db):
        assert (db.parent / ".genshin.db.write.lock").is_file()
