"""Exercise the shared editor with a private worker and no installed desktop profile."""
import base64
import hashlib
import json

import pytest

from genshin_app.dsh_plugin_worker.editor import Editor
from genshin_app.dsh_plugin_worker.editor_exchange import EditorExchange, CHUNK
from genshin_app.dsh_plugin_worker.jobs import Jobs
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from genshin_app.whiteboard import new_whiteboard


@pytest.fixture
def jobs(tmp_path):
    path = tmp_path / "test.db"
    path.touch()
    store = Jobs(path, tmp_path / "work")
    try:
        yield store
    finally:
        store.close()


def invoke(editor, name, *args):
    return editor.execute(name, json.dumps(args))


def test_private_file_round_trip_and_external_change(jobs, tmp_path):
    a, b = Editor(jobs, "one"), Editor(jobs, "two")
    board = invoke(a, "whiteboard_new")["data"]["board"]
    board["title"] = "新白板"
    file = str(tmp_path / "留 白.json")
    assert invoke(a, "whiteboard_save", file, board)["code"]
    a.grant("save", file)
    saved = invoke(a, "whiteboard_save", file, board)
    assert saved["code"] == 0, saved
    assert invoke(a, "whiteboard_load", file)["data"]["board"]["title"] == "新白板"
    assert invoke(b, "whiteboard_load", file)["reason"] == "file_selection_required"
    b.grant("open", file)
    assert invoke(b, "whiteboard_save", file, board)["code"]
    with open(file, "ab") as stream:
        stream.write(b" ")
    assert invoke(a, "whiteboard_save", file, board)["reason"] == "file_conflict"
    assert invoke(a, "unknown")["reason"] == "unsupported_editor_action"


def test_drafts_keep_ten_separate_and_detect_conflict(jobs):
    a, b = Editor(jobs, "one"), Editor(jobs, "two")
    for i in range(12):
        assert a.checkpoint(i, {"n": i})["data"]["revision"] == i + 1
    assert a.checkpoint(1, {"n": 11})["data"]["revision"] == 12
    assert a.checkpoint(10, {"n": 2})["reason"] == "draft_changed"
    assert [x["revision"] for x in a.history()["data"]] == list(range(12, 2, -1))
    assert Editor(jobs, "one").resume(3)["data"]["draft"] == {"n": 2}
    assert b.resume()["data"]["draft"] is None
    with jobs.connection() as db:
        db.execute("UPDATE editor_drafts SET content=x'00' WHERE revision=12")
    assert a.resume()["reason"] == "draft_corrupt"


def test_preview_does_not_consume_share_and_restore_makes_new_revision(jobs):
    board = new_whiteboard()
    share = jobs.share(board)["data"]["share"]
    def receive(owner, preview):
        return jobs.change(owner, "get", 0, "receive", {"share": share}, preview)
    assert receive("one", True)["writes"] is False
    assert jobs.candidate("one")["revision"] == 0
    assert receive("one", False) == receive("one", False)
    with pytest.raises(WorkerError) as error:
        receive("one", True)
    assert error.value.code == "operation_conflict"
    with pytest.raises(WorkerError) as error:
        receive("two", False)
    assert error.value.code == "share_expired"
    op = {"operations": [{"op": "replace", "path": "/title", "value": "修改"}]}
    jobs.change("one", "edit", 1, "patch", op, False)
    assert jobs.candidate("one")["plan"]["title"] == "修改"
    jobs.change("one", "back", 2, "restore", {"revision": 1}, False)
    # Restoring the same content is a new board edit. Reusing revision 0 would
    # make the next approved write conflict with the version already applied.
    assert jobs.candidate("one")["plan"] == {**board, "revision": board["revision"] + 2}
    assert [x["revision"] for x in jobs.history("one", 4)["items"]] == [2, 1]


def test_wire_inline_and_chunked_no_replay_or_cross_document(jobs):
    wire = EditorExchange(jobs)
    def send(op, owner="one", **values):
        return wire.request(owner, dict(ticket="transfer", op=op, **values))
    sha = lambda data: hashlib.sha256(data).hexdigest()
    enc = lambda data: base64.b64encode(data).decode()
    raw = b'[0,{"number":9007199254740993}]'
    with pytest.raises(WorkerError) as error:
        send("call", method="editor_checkpoint", data=enc(raw), sha="0"*64)
    assert error.value.code == "transfer_mismatch"
    answer = send("call", method="editor_checkpoint", data=enc(raw), sha=sha(raw))
    assert json.loads(base64.b64decode(answer["data"]))["data"]["revision"] == 1
    assert not wire.transfers
    assert wire.editors["one"].resume()["data"]["draft"]["number"] == 9007199254740993
    raw = json.dumps([1, {"note": "x"*(CHUNK+128)}]).encode()
    send("begin", method="editor_checkpoint", total=len(raw), sha=sha(raw))
    with pytest.raises(ValueError):
        send("write", offset=2, data=enc(raw[:8]))
    for i in range(0, len(raw), CHUNK):
        send("write", offset=i, data=enc(raw[i:i+CHUNK]))
    send("execute")
    with pytest.raises(ValueError):
        send("execute")
    send("drop")
    reply = send("call", method="editor_resume", sha=sha(b"[]"), data=enc(b"[]"))
    assert reply["total"] > CHUNK
    with pytest.raises(WorkerError):
        send("read", "two", offset=0)
    result = b"".join(base64.b64decode(send("read", offset=n)["data"])
                      for n in range(0, reply["total"], CHUNK))
    assert sha(result) == reply["sha"]
    wire.close()

def test_review_input_without_claiming_calculation_and_read_exact_file(jobs):
    from genshin_app.dsh_plugin_worker.documents import Documents

    docs = Documents(jobs)
    board = new_whiteboard()
    jobs.edit("session", "first", 0, board)
    proposal = docs.draft_review("session", 1)
    assert proposal["draft_only"] and proposal["summary"] is None
    assert proposal["review"]["result_fingerprint"] is None
    receipt = docs.apply("session", "approve-one", proposal["review"])
    raw = docs.selected_bytes("session", "approve-one")
    assert hashlib.sha256(raw).hexdigest() == receipt["file_sha256"]
    assert json.loads(raw)["board_id"] == board["board_id"]
    with pytest.raises(WorkerError):
        docs.selected_bytes("other", "approve-one")
    jobs.edit("session", "second", 1, {**board, "title": "修订后"})
    with pytest.raises(WorkerError):
        docs.apply("session", "late", proposal["review"])
    assert docs.selected_bytes("session", "approve-one") == raw
    newer = docs.draft_review("session", 2)
    docs.apply("session", "approve-two", newer["review"])
    assert json.loads(docs.selected_bytes("session", "approve-two"))["title"] == "修订后"
    assert docs.selected_bytes("session", "approve-one") == raw
    assert docs.current("session")["document"]["title"] == "修订后"

def test_abandon_is_permanent_and_does_not_hide_completed_write(jobs):
    from genshin_app.dsh_plugin_worker.documents import Documents

    docs = Documents(jobs)
    jobs.edit("s", "e", 0, new_whiteboard())
    review = docs.draft_review("s", 1)["review"]
    state = docs.abandon("s", "old", review)
    assert state["outcome"] == "unknown"
    assert docs.apply("s", "old", review) == state
    assert not list(docs.root.glob("*.whiteboard.json"))
    written = docs.apply("s", "new", review)
    assert docs.abandon("s", "new", review) == written
    assert docs.recover("s", "old") == state


def test_history_worker_does_not_offer_mutation_or_live_lookup(tmp_path):
    from genshin_app.dsh_plugin_worker.service import Worker

    worker = Worker(None, tmp_path)
    try:
        hello = worker.call("runtime.hello", {}, None, None)
        assert "run.submit" not in hello["methods"]
        scope = worker.call("domain.bind", {"session_id": "a"}, None, None)["scope_id"]
        with pytest.raises(WorkerError) as err:
            worker.call("run.submit", {}, scope, "attempt")
        assert err.value.code == "database_required"
        for name in ("run_plan_calc", "save_plan", "list_characters", "editor_share"):
            assert invoke(Editor(worker.jobs, "one"), name)["reason"] == "database_required"
    finally:
        worker.close()


def test_assist_uses_app_add_character_and_checks_before_publish(tmp_path, monkeypatch):
    def no_app_directory():
        raise AssertionError("a standalone plugin worker cannot resolve the App installation")
    monkeypatch.setattr("genshin_app.paths.default_data_dir", no_app_directory)
    from pathlib import Path
    from genshin_app.dsh_plugin_worker.assistance import assist

    database = Path(__file__).resolve().parents[1] / "data/genshin.db"
    if not database.is_file():
        pytest.skip("local release database not available")
    jobs = Jobs(database, tmp_path, immutable_database=True)
    try:
        jobs.edit("s", "start", 0, new_whiteboard())
        args = {"expected_revision": 1, "request": {"name": "gs_add_character", "arguments": {
            "db_character_id": 10000002, "reason": "工程验证"}}}
        assert not assist(jobs, "s", {**args, "preview": True}, "preview")["writes"]
        assert not jobs.candidate("s")["plan"]["team"]
        result = assist(jobs, "s", args, "apply")
        assert result["writes"] and result["revision"] == 2
        assert jobs.candidate("s")["plan"]["team"][0]["name"] == "神里绫华"
        assert assist(jobs, "s", args, "apply") == result
        reopened = assist(jobs, "s", {"expected_revision": 2, "request": {}}, "read")
        assert any(row["name"] == "gs_add_character" for row in reopened["actions"])
        with pytest.raises(WorkerError, match="修订"):
            assist(jobs, "s", args, "stale")
    finally:
        jobs.close()

def test_workspaces_recover_after_renderer_storage_loss(jobs):
    key = "10000000-0000-4000-8000-000000000000"
    editor = Editor(jobs, "desktop-editor:" + key)
    other = Editor(jobs, "other")
    invoke(editor, "editor_label", "演示")
    invoke(editor, "editor_checkpoint", 0, {"board": {"title": "private"}})
    invoke(other, "editor_checkpoint", 0, {"board": {"title": "other"}})
    reopened = Editor(jobs, "desktop-editor:" + "0"*36)
    rows = invoke(reopened, "editor_spaces")["data"]
    assert len(rows) == 1 and rows[0]["id"] == key and rows[0]["label"] == "演示"
    assert set(rows[0]) == {"id", "label", "revision", "created"}
    with pytest.raises(ValueError):
        invoke(other, "editor_spaces")


@pytest.mark.parametrize("action", ["new_board", "new_plan"])
def test_agent_can_start_without_prebuilt_file(jobs, action):
    assert jobs.change("a", "peek", 0, action, {}, True)["writes"] is False
    reply = jobs.change("a", "start", 0, action, {}, False)
    assert reply["revision"] == 1
    assert jobs.change("a", "start", 0, action, {}, False) == reply
    with pytest.raises(WorkerError, match="这里已有候选"):
        jobs.change("a", "again", 1, action, {}, False)

def test_owner_file_request_exact_private_and_retry(jobs,tmp_path):
    from genshin_app.dsh_plugin_worker import user_actions as a
    board=new_whiteboard()
    jobs.edit("s","initial",0,board)
    req={"action":"save_as","revision":1}
    ticket=a.ask(jobs,"s","send",req)["ticket"]
    assert ticket==a.ask(jobs,"s","send",req)["ticket"]
    with jobs.connection() as db,pytest.raises(WorkerError):
        a._get(db,ticket,"different")
    file=tmp_path/"数据.json"
    reply=a.perform(jobs,dict(ticket=ticket,step="publish",path=str(file)))
    assert reply["file_verified"] and str(file) not in json.dumps(reply)
    assert json.loads(file.read_bytes())==board
    assert a.perform(jobs,dict(ticket=ticket,step="publish",path=str(tmp_path/"second.json")))==reply
    assert not (tmp_path/"second.json").exists()
    with jobs.connection() as db:
        db.execute("UPDATE user_actions SET state='writing' WHERE ticket=?",(ticket,))
    assert a.perform(jobs,dict(ticket=ticket,step="recover"))==reply


def test_request_navigation_is_distinct_from_save_and_rechecks_revision(jobs):
    from genshin_app.dsh_plugin_worker import user_actions as a
    jobs.edit("s","initial",0,new_whiteboard())
    req={"action":"navigate_whiteboard","revision":1}
    ticket=a.ask(jobs,"s","send",req)["ticket"]
    raw=a.perform(jobs,dict(ticket=ticket,step="read",offset=0))
    assert hashlib.sha256(base64.b64decode(raw["content_base64"])).hexdigest()==raw["sha256"]
    assert a.pending(jobs)[0]["state"]=="waiting_for_user"
    result=a.perform(jobs,dict(ticket=ticket,step="opened"))
    assert result["navigation_verified"] and not result["file_verified"]
    other=a.ask(jobs,"s","again",req)["ticket"]
    jobs.edit("s","replace",1,new_whiteboard())
    assert a.perform(jobs,dict(ticket=other,step="read",offset=0))["state"]=="stale"
    with pytest.raises(WorkerError):
        a.ask(jobs,"s","bad",{"action":"open_document","path":"not allowed"})

def test_recent_files_follow_workspace_and_recheck_original_without_write(jobs, tmp_path):
    a, b = Editor(jobs, "one"), Editor(jobs, "two")
    path = tmp_path / "方案.json"
    board = invoke(a, "whiteboard_new")["data"]["board"]
    a.grant("save", str(path))
    assert invoke(a, "whiteboard_save", str(path), board)["code"] == 0
    reopened = Editor(jobs, "one")
    item, = invoke(reopened, "editor_recent")["data"]
    assert item["kind"] == "board" and "path" not in item
    ref = item["ref"]
    assert invoke(b, "editor_reopen", ref, "open")["code"]
    assert invoke(reopened, "editor_reopen", ref, "axis")["code"]
    assert invoke(reopened, "editor_reopen", ref, "open")["data"]["path"] == str(path)
    assert invoke(reopened, "whiteboard_load", str(path))["code"] == 0
    assert invoke(reopened, "whiteboard_save", str(path), board)["code"]
    path.write_bytes(path.read_bytes() + b" ")
    assert invoke(reopened, "editor_reopen", ref, "open")["reason"] == "recent_changed"
    invoke(reopened, "editor_forget", ref)
    assert invoke(reopened, "editor_recent")["data"] == [] and path.exists()


def test_recent_limit_deduplicates_and_rejects_changed_report_bytes(jobs, tmp_path):
    editor = Editor(jobs, "one")
    for i in range(15):
        path = tmp_path / f"{i}.json"
        path.write_bytes(str(i).encode())
        ref = editor.recent.remember(path, hashlib.sha256(path.read_bytes()).hexdigest(), "report", str(i))
    rows = invoke(editor, "editor_recent")["data"]
    assert len(rows) == 12 and rows[0]["ref"] == ref
    assert base64.b64decode(invoke(editor, "editor_reopen", ref, "axis")["data"]["bytes"]) == b"14"
    path.write_bytes(b"15")
    for mode in ("open", "copy", "axis"):
        assert invoke(editor, "editor_reopen", ref, mode)["reason"] == "recent_changed"

def test_research_and_restart_receipt_stay_bound_to_candidate(jobs):
    from genshin_app.dsh_plugin_worker.continuity import research, summary

    def call(method, body=None, *, owner="one", revision=1):
        request = {"operation": method}
        if body is not None:
            request["body"] = body
        return research(jobs, owner, {"expected_revision": revision, "request": request})

    assert summary(jobs, "one")["revision"] == 0
    for name in ("one", "two"):
        jobs.change(name, "initial-" + name, 0, "new_plan", {}, False)
    assert "append" in call("describe")["schemas"]
    source = {"contract": "external-research-request-v1", "request_id": "lookup-1",
              "expected_ledger_revision": 0, "query": "核对公开持续时间"}
    item = call("append", source)
    assert call("append", source)["status"] == "already_recorded"
    assert not call("list")["network_execution_verified"]
    assert call("list", owner="two")["items"] == []
    plan = jobs.candidate("one")["plan"]
    report = {"contract": "external-research-usage-report-v1", "research_ledger_revision": 1,
              "entries": [{"research_id": item["research_id"], "disposition": "adopted",
                           "claim_summary": "核对持续时间", "applied_to": [plan["plan_id"]],
                           "system_gap_class": "database_missing", "reason": "当前资料未覆盖"}],
              "complete_for_turn": True}
    assert call("report", report)["status"] == "complete"
    assert summary(jobs, "one")["revision"] == 1
    jobs.edit("one", "again", 1, plan)
    assert call("list", revision=2)["requires_candidate_rebind"]
    with pytest.raises(WorkerError):
        call("append", source)

def test_recovery_waits_for_original_file_writer(jobs, tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    from genshin_app.dsh_plugin_worker import user_actions as actions
    from genshin_db.locking import LockBusyError

    jobs.edit("s", "initial", 0, new_whiteboard())
    ticket = actions.ask(jobs, "s", "save", {"action": "save_as", "revision": 1})["ticket"]
    publish = actions.publish_ordinary_files
    started, finish = Event(), Event()

    def pause(*args, **kwargs):
        started.set()
        assert finish.wait(5)
        return publish(*args, **kwargs)

    monkeypatch.setattr(actions, "publish_ordinary_files", pause)
    with ThreadPoolExecutor(max_workers=1) as pool:
        writer = pool.submit(actions.perform, jobs, dict(ticket=ticket, step="publish", path=str(tmp_path / "checked.json")))
        try:
            assert started.wait(5)
            for step in ("recover", "abandon"):
                with pytest.raises(LockBusyError):
                    actions.perform(jobs, dict(ticket=ticket, step=step))
        finally:
            finish.set()
        assert writer.result()["file_verified"]
    assert actions.perform(jobs, dict(ticket=ticket, step="recover"))["file_verified"]


def test_named_history_survives_auto_trim_restart_and_old_editor(jobs):
    a, b = Editor(jobs, "a"), Editor(jobs, "b")
    a.checkpoint(0, {"plan":{"n":1}})
    def ref(editor, position=0):
        row = editor.history()["data"][position]
        return {key:row[key] for key in ("revision","sha","label")}
    old = ref(a)
    assert a.manage_history("label",old,"  ")["code"] == 1
    assert a.execute("editor_manage_history",json.dumps(["label",old,"第一轮"]))["code"] == 0
    assert a.manage_history("remove",old)["reason"] == "checkpoint_changed"
    pinned = ref(a)
    assert a.manage_history("remove",pinned)["reason"] == "current_checkpoint"
    for revision in range(1,14):
        a.checkpoint(revision,{"plan":{"n":revision+1}})
    a = Editor(jobs, "a")
    assert len(a.history()["data"]) == 11 and ref(a,-1) == pinned
    assert a.resume(1)["data"]["draft"] == {"plan":{"n":1}}
    assert a.resume()["data"]["revision"] == 14
    assert a.manage_history("preview",ref(a),pinned)["data"]["changes"]["examples"] == [
        {"path":"/plan/n","before":"1","after":"14"}]
    assert a.manage_history("restore",pinned,13)["reason"] == "draft_changed"
    assert b.manage_history("label",pinned,"其他")["code"] == 1
    assert b.manage_history("preview",pinned)["code"] == 1
    assert b.manage_history("remove",pinned)["code"] == 1
    assert b.manage_history("restore",pinned,0)["code"] == 1
    assert a.manage_history("label",pinned,"原方案")["code"] == 0
    assert a.manage_history("remove",pinned)["code"] == 1
    newer = ref(a,-1)
    copy = a.manage_history("restore",newer,14)["data"]["draft"]
    assert a.checkpoint(14,copy)["data"]["revision"] == 15
    assert a.manage_history("remove",newer)["code"] == 0
    assert a.resume(1)["data"]["draft"] is None
    assert a.resume()["data"]["draft"] == copy


def test_named_history_removal_and_integrity(jobs):
    a = Editor(jobs,"one")
    for n in range(2):
        a.checkpoint(n,{"n":n})
    item = a.history()["data"][1]
    ref = {key:item[key] for key in ("revision","sha","label")}
    assert a.manage_history("label",ref,"keep")["code"] == 0
    ref["label"]="keep"
    with jobs.connection() as db:
        db.execute("UPDATE editor_kept SET content=x'00'")
    assert a.manage_history("preview",ref)["reason"] == "draft_corrupt"
    assert a.resume(1)["reason"] == "draft_corrupt"
    assert a.resume()["data"]["draft"] == {"n":1}


def test_private_query_pages_survive_restart_concurrency_and_assist_edit(tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    from pathlib import Path
    from genshin_app.dsh_plugin_worker.assistance import assist

    database = Path(__file__).resolve().parents[1] / "data/genshin.db"
    if not database.is_file():
        pytest.skip("local release database not available")
    worker = Jobs(database, tmp_path, immutable_database=True)

    def invoke(name, args, owner="first", revision=1):
        return assist(worker, owner, {"expected_revision": revision,
                      "request": {"name": name, "arguments": args}}, "operation")

    def lookup(character):
        reply = invoke("gs_query_context", {"request": {"characters": [{"id": character}]}})
        assert reply["revision"] == 1 and not reply["writes"]
        return reply["operation"]["data"]["resource"]

    def read(resource, **kwargs):
        return invoke("gs_read_context", {"resource": resource}, **kwargs)

    try:
        for owner in ("first", "second"):
            worker.edit(owner, "start", 0, new_whiteboard())
        with ThreadPoolExecutor(max_workers=2) as pool:
            pages = list(pool.map(lookup, (10000002, 10000003)))
        assert len(set(pages)) == 2
        assert lookup(10000002) == pages[0]
        assert read(pages[0], owner="second")["operation"]["code"] != 0
        assert "重新查询" in read(pages[0], owner="second")["desktop_hint"]
        worker.close()
        worker = Jobs(database, tmp_path, immutable_database=True)
        for resource in pages:
            assert read(resource)["operation"]["code"] == 0
            assert read("source-notebook:" + resource)["operation"]["code"] == 0
        assert read("report")["desktop_hint"].startswith("用 gs_run")
        assert invoke("gs_add_character", {"db_character_id": 10000002, "reason": "工程验证"})["revision"] == 2
        assert read(pages[1], revision=2)["operation"]["code"] == 0
        assert worker.candidate("first")["revision"] == 2
    finally:
        worker.close()


def test_query_checkpoint_corruption_and_replacement(tmp_path):
    from pathlib import Path
    from genshin_app.dsh_plugin_worker.assistance import assist

    database = Path(__file__).resolve().parents[1] / "data/genshin.db"
    if not database.is_file():
        pytest.skip("local release database not available")
    worker = Jobs(database, tmp_path, immutable_database=True)
    try:
        worker.edit("s", "start", 0, new_whiteboard())
        request = {"name": "gs_query_context", "arguments": {"request": {"characters": [{"id": 10000002}]}}}
        assert assist(worker, "s", {"expected_revision": 1, "request": request}, "q")["operation"]["code"] == 0
        with worker.connection() as db:
            db.execute("UPDATE query_pages SET content=x'00'")
        with pytest.raises(WorkerError, match="损坏"):
            assist(worker, "s", {"expected_revision": 1, "request": request}, "q")
        replaced = worker.edit("s", "replace", 1, new_whiteboard())
        assert "重新查询" in replaced["query_notice"]
        with worker.connection() as db:
            assert not db.execute("SELECT 1 FROM query_pages").fetchone()
    finally:
        worker.close()
