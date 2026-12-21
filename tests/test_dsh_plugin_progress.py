"""Worker-side task journal, candidate identity and real calculation evidence."""
import json
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

import pytest

from genshin_app.dsh_plugin_worker import decisions, domain_state, jobs
from genshin_app.dsh_plugin_worker.assistance import assist
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from genshin_app.dsh_plugin_worker.service import Worker
from genshin_app.equipment.files import fingerprint, input_view
from genshin_app.whiteboard import new_whiteboard
from genshin_db import queries
from tests.test_dsh_plugin_worker import bind, call, req, reviewed_plan_path, wait_for
from tests.test_dsh_plugin_worker import worker as worker  # noqa: PLC0414
from tests.test_native_dsh_domain_approvals import prepare
from tests.test_provisional_authority import staged as staged  # noqa: PLC0414

SOURCE = {"id": "question", "type": "task_source", "description": "两轮爆发都要核对回能。",
          "source_refs": [{"kind": "task_text", "reference": "original", "origin": "dsh_user_message"}]}
EXECUTE = {"id": "execute", "type": "decision", "description": "计算两轮", "execution_intent": "execute",
           "source_refs": [{"reference": "question"}]}
PENDING = {"id": "second", "type": "requirement", "description": "核对第二轮回能", "disposition": "pending"}
OBSERVE = {"id": "hits", "type": "observation", "description": "核对实际命中",
           "expectation": {"source": {"resource": "result", "pointer": "/hits"},
                           "check": {"kind": "count", "min": 6, "max": 6}}}


def append(*records, revision=1, **params):
    return {"expected_revision": revision, **params,
            "request": {"name": "gs_record_finding", "arguments": {"records": list(records)}}}


def read(service, scope, pointer, revision=1):
    reply = call(service, "candidate.assist", {"expected_revision": revision, "request": {
        "name": "gs_read_context", "arguments": {"resource": "task_evidence", "pointer": pointer}}}, scope=scope)
    assert not reply["writes"] and reply["operation"]["code"] == 0, reply
    return [row["value"] for row in reply["operation"]["data"]["items"]]


@pytest.fixture
def metadata(monkeypatch):
    monkeypatch.setattr(queries, "get_meta", lambda *_: {"version_lines": ["release"], "datasets": {}})


def user_turn(message, text):
    return {"message": message, "text": text, "hash": fingerprint(text)}


def test_host_turns_use_native_comparison_without_saving_or_implying_execution(worker, metadata):
    assert "candidate.progress.user_turns.v1" in call(worker, "runtime.hello")["features"]
    scope = bind(worker)
    # Reference digest computed with createHash('sha256').update(JSON.stringify(text)) in Node.
    first = user_turn("turn-1", '检查🧪\n第二轮\t / 引号"及反斜线\\')
    assert first["hash"] == "c0dc76bd71e440811a8c71036c7bdea049cfbb9ec5dec517bffddb9a0fb580cc"
    last = user_turn("turn-2", "保留前面的条件，增加一次后台核对。")
    params = {"user_turns": [{**first, "truncated": False}, last], "user_turn_count": 2}
    empty = call(worker, "candidate.progress", params, scope=scope)
    assert empty["revision"] == empty["task_revision"] == 0 and empty["input"] is empty["run"] is None
    assert empty["task_review"]["binding"] == "unbound" and empty["task_review"]["input_fingerprint"] is None
    plan = new_whiteboard()
    initial = call(worker, "candidate.edit", {"expected_revision": 0, "plan": plan}, scope=scope, op="start")
    baseline = call(worker, "candidate.progress", scope=scope)
    assert "host_turns" not in baseline["task_review"] and baseline["task_review"]["status"] == "no_task_source"
    first_only = call(worker, "candidate.progress", {"user_turns": [first]}, scope=scope)["task_review"]
    compared = call(worker, "candidate.progress", params, scope=scope)
    review = compared["task_review"]
    assert first_only["source_version"] != review["source_version"] == empty["task_review"]["source_version"]
    assert review["task_id"] == first_only["task_id"] and review["authority"] == "advisory_only"
    assert review["input_fingerprint"] == fingerprint(input_view(plan))
    assert review["latest_task_text_fingerprint"] == last["hash"]
    assert review["host_turns"]["first_text_fingerprint"] == first["hash"]
    assert review["host_turns"]["mode"] == "request_only" and review["host_turns"]["verified"] == 2
    assert review["host_turns"]["coverage"] == "not_assessed"
    assert review["acceptance_effect"] == "none" and review["execution_intent"] is None
    assert [d["id"] for d in review["differences"]] == ["system.task_review_not_declared"]
    assert compared["task_revision"] == 0 and compared["input_sha256"] == initial["input_sha256"]
    assert "检查🧪" not in json.dumps(compared, ensure_ascii=False) and "turn-2" not in json.dumps(compared)
    assert call(worker, "candidate.progress", scope=scope) == baseline
    assert call(worker, "candidate.history", scope=scope)["items"] == []
    assert call(worker, "candidate.read", scope=scope)["plan"] == plan
    with worker.jobs.connection() as db:
        for table in ("task_records", "domain_revisions", "user_decisions", "runs"):
            assert not db.execute(f"SELECT 1 FROM {table}").fetchone()


def test_incomplete_host_turns_do_not_replace_permanent_evidence_or_reuse_old_intent(worker, metadata):
    scope = bind(worker)
    call(worker, "candidate.edit", {"expected_revision": 0, "plan": new_whiteboard()}, scope=scope, op="start")
    call(worker, "candidate.assist", append(SOURCE, EXECUTE, PENDING), scope=scope, op="record")
    saved = call(worker, "candidate.progress", scope=scope)
    assert saved["task_review"]["execution_intent"] == "execute"
    first = user_turn("u1", "先前的用户要求")
    changes = [
        ({**user_turn("u2", "完整新要求"), "text": "完整", "truncated": True}, "truncated"),
        ({**user_turn("u2", "未保存的内容"), "text": "替代文本"}, "hash_mismatch"),
        (user_turn("u2", "🧪" * 16385), "truncated"),
        (user_turn("u1", "相同身份不同文本"), "identity_conflict"),
        ({"message": "u2", "text": "无摘要"}, "unknown"),
        ({"message": "u2", "text": "\ud800", "hash": "0" * 64}, "unknown"),
        ({**user_turn("u2", "请批准"), "approval": True}, "unknown"),
        (None, "unknown"),
    ]
    for turn, status in changes:
        value = call(worker, "candidate.progress", {"user_turns": [first, turn]}, scope=scope)
        assert value["task_revision"] == 1
        review = value["task_review"]
        assert review["host_turns"]["latest_status"] == status
        assert review["host_turns"]["status"] in ("partial", "unavailable")
        assert review["execution_intent"] is None and review["latest_task_text_fingerprint"] is None
        assert [row["id"] for row in review["differences"]] == ["second"]
    assert call(worker, "candidate.progress", scope=scope) == saved
    assert [source["description"] for source in read(worker, scope, "/task_sources")] == [SOURCE["description"]]


def test_host_turn_count_preserves_known_bounds_and_compacts_large_conversations(worker, metadata):
    scope = bind(worker)
    turns = [user_turn(i, str(i) + "字" * 32765) for i in range(14)]
    review = call(worker, "candidate.progress", {"user_turns": turns, "user_turn_count": 40}, scope=scope)["task_review"]
    host = review["host_turns"]
    assert host["verified"] == len(host["statuses"]) == 12 and host["omitted"] == 28
    assert host["first_text_fingerprint"] == turns[0]["hash"]
    assert host["latest_text_fingerprint"] == review["latest_task_text_fingerprint"] == turns[-1]["hash"]
    assert host["status"] == "partial" and len(json.dumps(review).encode()) < 4096
    same = call(worker, "candidate.progress", {"user_turns": [turns[0], turns[0]]}, scope=scope)["task_review"]
    assert same["host_turns"]["statuses"] == ["duplicate", "verified"]
    assert same["host_turns"]["verified"] == 1 and same["latest_task_text_fingerprint"] == turns[0]["hash"]
    for invalid in ({"user_turns": {}}, {"user_turn_count": 3}, {"user_turns": [turns[0]], "user_turn_count": 0}):
        assert worker.dispatch(req("candidate.progress", invalid, scope=scope))["error"]["code"] == "invalid_request"


def test_notes_replay_preview_restart_and_replacement(worker, metadata):
    assert "candidate.progress" in call(worker, "runtime.hello", {"required_methods": ["candidate.progress"]})["methods"]
    scope = bind(worker)
    assert call(worker, "candidate.progress", scope=scope)["input"] is None
    assert not worker.dispatch(req("candidate.progress", {"run_id": "other"}, scope=scope))["ok"]
    plan = new_whiteboard()
    initial = call(worker, "candidate.edit", {"expected_revision": 0, "plan": plan}, scope=scope, op="start")
    write = append(SOURCE, EXECUTE, PENDING, expected_task_revision=0)
    preview = call(worker, "candidate.assist", {**write, "preview": True}, scope=scope)
    assert not preview["writes"] and not preview["changed_roots"]
    assert call(worker, "candidate.summary", scope=scope)["task_revision"] == 0
    receipt = call(worker, "candidate.assist", write, scope=scope, op="note")
    assert receipt["writes"] and receipt["task_revision"] == receipt["revision"] == 1
    assert receipt["input_sha256"] == initial["input_sha256"] and receipt["changed_roots"] == []
    assert call(worker, "candidate.assist", write, scope=scope, op="note") == receipt
    assert call(worker, "candidate.history", scope=scope)["items"] == []
    assert call(worker, "candidate.read", scope=scope)["plan"] == plan
    assert worker.dispatch(req("candidate.assist", write, scope=scope, op="old"))["error"]["code"] == "stale_task_revision"
    assert worker.dispatch(req("candidate.assist", append(SOURCE), scope=scope, op="note"))["error"]["code"] == "operation_conflict"
    failed = call(worker, "candidate.assist", append(PENDING), scope=scope, op="invalid")
    assert not failed["writes"] and failed["operation"]["code"] != 0
    progress = call(worker, "candidate.progress", scope=scope)
    assert progress["task_revision"] == 1 and progress["run"] is progress["execution"] is None
    assert progress["task_review"]["execution_intent"] == "execute"
    assert progress["task_review"]["differences"][0]["id"] == "second"
    assert call(worker, "candidate.progress", scope=bind(worker, "other"))["task_revision"] == 0
    with worker.jobs.connection() as db:
        assert not db.execute("SELECT 1 FROM domain_revisions").fetchone()
    # Replace and restore the candidate without restoring the earlier task head.
    call(worker, "candidate.edit", {"expected_revision": 1, "plan": new_whiteboard()}, op="replace", scope=scope)
    with closing(Worker(worker.database, worker.jobs.root)) as resumed:
        scope = bind(resumed)
        [original] = read(resumed, scope, "/task_sources", 2)
        assert original["description"] == SOURCE["description"]
        assert original["source_refs"][0]["origin"] == "author_declared"
        assert read(resumed, scope, "/requirements", 2)[0]["freshness"] == "stale"
        revised = {**PENDING, "id": "update", "description": "另查产球", "supersedes": ["second"]}
        receipt = call(resumed, "candidate.assist", append(revised, revision=2, expected_task_revision=1),
                       scope=scope, op="amend")
        assert receipt["revision"] == 2 and receipt["task_revision"] == 2
        call(resumed, "candidate.change", {"action": "restore", "expected_revision": 2, "request": {"revision": 1}},
             scope=scope, op="restore")
        assert [r["id"] for r in read(resumed, scope, "/requirements", 3)] == ["update"]
        after = call(resumed, "candidate.progress", scope=scope)
        assert after["task_revision"] == 2
        assert after["task_review"]["task_id"] == progress["task_review"]["task_id"]


def test_note_race_preserves_both_without_losing_candidate_cas(worker, metadata, monkeypatch):
    from genshin_app.agent_chat import tools
    scope = bind(worker)
    call(worker, "candidate.edit", {"expected_revision": 0, "plan": new_whiteboard()}, scope=scope, op="start")
    barrier = threading.Barrier(2)
    original = tools.call_tool

    def overlap(session, name, args):
        if not session.findings:
            barrier.wait(timeout=30)
        return original(session, name, args)

    monkeypatch.setattr(tools, "call_tool", overlap)

    def note(i):
        params = append({**PENDING, "id": f"q{i}"})
        return call(worker, "candidate.assist", params, scope=scope, op=f"note-{i}")

    with ThreadPoolExecutor(max_workers=2) as pool:
        edits = list(pool.map(note, (1, 2)))
    assert sorted(r["task_revision"] for r in edits) == [1, 2]
    assert {r["id"] for r in read(worker, scope, "/requirements")} == {"q1", "q2"}
    assert call(worker, "candidate.summary", scope=scope)["revision"] == 1


def test_progress_refreshes_racing_replacement_and_ignores_same_file_run(worker, monkeypatch):
    from genshin_app.dsh_plugin_worker import progress
    scope = bind(worker)
    plan = new_whiteboard()
    draft = call(worker, "candidate.edit", {"expected_revision": 0, "plan": plan}, scope=scope, op="start")
    with worker.jobs.connection() as db:
        db.execute("INSERT INTO runs(id,owner,operation,instance,sha,input,intent,state) VALUES(?,?,?,?,?,?,?,?)",
                   ("file", "session-A", "file", "inactive", draft["input_sha256"], jobs.input_bytes(plan),
                    "file:" + draft["input_sha256"], "running"))
    assert call(worker, "candidate.progress", scope=scope)["run"] is None
    original = progress.input_summary

    def replace(draft, database):
        if draft["duration"] == 20:
            worker.jobs.edit("session-A", "race", 1, {**plan, "duration": 40})
        return original(draft, database)

    monkeypatch.setattr(progress, "input_summary", replace)
    after = call(worker, "candidate.progress", scope=scope)
    assert after["revision"] == 2 and after["input"]["duration"] == 40
    assert after["run"] is after["execution"] is None
    # Reading progress never tries to recover or cancel this separate file job.
    assert worker.jobs._read("session-A", "file")["state"] == "running"


def test_query_number_reuse_cannot_rebind_old_task_source(worker, metadata, monkeypatch):
    from genshin_app.agent_chat import tools
    monkeypatch.setattr(tools, "query_context", lambda _db, args: args)
    scope = bind(worker)
    board = new_whiteboard()
    call(worker, "candidate.edit", {"expected_revision": 0, "plan": board}, scope=scope, op="start")

    def query(rev, cid):
        request = {"name": "gs_query_context", "arguments": {"request": {"characters": [{"id": cid}]}}}
        answer = call(worker, "candidate.assist", {"expected_revision": rev, "request": request}, scope=scope)
        assert answer["operation"]["data"]["resource"] == "query-1"

    query(1, 10000002)
    source = {**PENDING, "disposition": "adopted", "source_refs": [{"reference": "query-1"}]}
    note = call(worker, "candidate.assist", append(SOURCE, source), scope=scope, op="records")
    assert note["task_revision"] == 1 and note["revision"] == 1
    assert read(worker, scope, "/requirements")[0]["reference_states"][0]["state"] == "resolved"
    call(worker, "candidate.edit", {"expected_revision": 1, "plan": board}, scope=scope, op="replace")
    query(2, 10000015)
    assert read(worker, scope, "/requirements", 2)[0]["reference_states"][0]["state"] == "changed"
    assert call(worker, "candidate.progress", scope=scope)["task_review"]["differences"][0]["id"] == "second"


def test_progress_reads_native_refinement_slots_without_guessing(worker):
    scope = bind(worker)
    first = {"affix_group_id": 113501, "source_index": 0, "refinement": 3}
    second = {**first, "source_index": 1}
    weapons = [{"refinements": [first]}, {"refinements": [first, second]},
               {"refinements": [first, {**second, "refinement": 2}]}, {"refinement": 5}]
    plan = {"kind": "genshin-plan", "manual_template": {"characters": [{"id": str(i)} for i in range(4)]},
            "equipment_inputs": {str(i): {"weapon": weapon} for i, weapon in enumerate(weapons)}}
    call(worker, "candidate.edit", {"expected_revision": 0, "plan": plan}, scope=scope, op="start")
    progress = call(worker, "candidate.progress", scope=scope)
    assert [row["refinement"] for row in progress["input"]["characters"]] == [3, 3, None, 5]


def test_bounded_execution_excludes_extra_audit_cycles_and_marks_unknown():
    from genshin_app.dsh_plugin_worker.progress import execution_summary
    hits = [{"character": "a", "skill": str(i), "count": 3} for i in range(30)]
    result = {"hits": hits, "summary": {"total_damage": 90}}
    calculated = {"result": result, "plan": {}}
    missing = execution_summary(calculated)
    assert missing["hit_count"] == 90 and missing["hit_groups_truncated"]
    assert len(missing["hit_groups"]) == 24 and missing["action_count"] is None
    assert missing["energy"]["state"] == "not_checked"
    assert missing["by_system"] is None
    for i, hit in enumerate(hits):
        hit.update(damage_system="classic" if i < 20 else "stellar", expected=3, result_weight=0.5)
    assert execution_summary(calculated)["by_system"] == {"classic": 60, "stellar": 30}
    action = {"character": "a", "action_type_id": "action.elemental_burst", "type": "action", "status": "passed"}
    result["rotation_check"] = {"event_log": [{**action, "id": str(i), "source_cycle": i // 20}
                                                 for i in range(40)]}
    actual = execution_summary(calculated)
    assert actual["action_count"] == 20 and actual["energy"]["bursts_truncated"]
    assert len(actual["energy"]["bursts"]) == 16
    assert all(row["source_cycle"] == 0 and row["deficit"] is None for row in actual["energy"]["bursts"])
    sample, = actual["energy"]["burst_samples"]["actors"]
    assert sample["rows"] == 20 and sample["start_samples"] == 0 and sample["largest_deficit"] is None
    log = result["rotation_check"]["event_log"]
    for i, row in enumerate(log):
        row.update(required=60, before=60 if i < 18 else 55, t=i)
    log[19].update(status="not_verified")
    sample, = execution_summary(calculated)["energy"]["burst_samples"]["actors"]
    assert sample["start_samples"] == 19 and sample["last_before"] is None
    assert sample["last_action_id"] == "19" and sample["last_t"] == 19
    assert sample["deficits"] == 1 and sample["largest_deficit"] == 5


def test_old_checkpoint_keeps_notes_and_never_carries_pending_approval(staged, tmp_path, monkeypatch):
    prepare(staged, monkeypatch)
    assert staged.call_tool("gs_record_finding", append(SOURCE)["request"]["arguments"])["code"] == 0
    worker = Worker(staged.db_path, tmp_path / "legacy")
    try:
        scope = bind(worker)
        raw = jobs.input_bytes(domain_state.projected(staged))
        worker.jobs._commit("session-A", "old", 0, "old", lambda *_: raw, staged=domain_state.stage(staged))
        [ticket] = decisions.pending(worker.jobs)
        assert call(worker, "candidate.progress", scope=scope)["task_review"]["task_id"]
        call(worker, "candidate.edit", {"expected_revision": 1, "plan": new_whiteboard()}, scope=scope, op="replace")
        assert read(worker, scope, "/task_sources", 2)[0]["id"] == "question"
        assert not decisions.pending(worker.jobs)
        with pytest.raises(WorkerError, match="问题已变化"):
            decisions.decide(worker.jobs, ticket["ticket"], "approved")
    finally:
        worker.close()


def test_record_preserves_pending_correction_and_its_original_authority(staged, tmp_path, monkeypatch):
    prepare(staged, monkeypatch)
    journal = jobs.Jobs(staged.db_path, tmp_path / "approval")
    try:
        journal._commit("s", "start", 0, "first", lambda *_: jobs.input_bytes(domain_state.projected(staged)),
                        staged=domain_state.stage(staged))
        [ticket] = decisions.pending(journal)
        note = assist(journal, "s", append(SOURCE, PENDING), "note")
        assert note["writes"] and note["revision"] == 1 and decisions.pending(journal) == [ticket]
        receipt = decisions.decide(journal, ticket["ticket"], "approved")
        assert receipt["revision"] == 2 and receipt["authority"] == "task_correction_only"
        assert not decisions.pending(journal)
        assert journal.candidate("s")["revision"] == 2
    finally:
        journal.close()


def test_real_progress_selects_only_current_bound_run_and_verified_evidence(tmp_path, accepted_source_database, monkeypatch):
    database = accepted_source_database
    if not database.is_file():
        pytest.skip("local release database not available")
    worker = Worker(database, tmp_path / "domain", immutable_database=True)
    try:
        scope = bind(worker)
        with worker.jobs.database_read_scope():
            plan = json.loads(reviewed_plan_path(database).read_bytes())
        draft = call(worker, "candidate.edit", {"expected_revision": 0, "plan": plan}, scope=scope, op="import")
        record = call(worker, "candidate.assist", append(SOURCE, OBSERVE), scope=scope, op="note")
        assert record["revision"] == 1 and record["input_sha256"] == draft["input_sha256"]
        assert record["operation"]["data"]["task_review"]["input_fingerprint"] == fingerprint(input_view(plan))
        args = {"expected_revision": 1, "input_sha256": draft["input_sha256"]}
        run = call(worker, "run.submit", args, scope=scope, op="run")["run_id"]
        assert wait_for(worker, scope, run)["calculation_status"] == "complete"
        before = call(worker, "candidate.read", scope=scope)
        card = call(worker, "whiteboard.review", {"run_id": run}, scope=scope)
        review = card["review"]
        assert card["review_checks"]["scope"] in ("current", "partial")
        assert "review_checks" not in review
        note = call(worker, "candidate.assist", append(PENDING), scope=scope, op="more-notes")
        assert note["task_revision"] == 2 and note["revision"] == 1
        assert note["operation"]["data"]["task_review"]["report_basis"]["calculation_currency"] == "current"
        assert call(worker, "whiteboard.review", {"run_id": run}, scope=scope)["review"] == review
        progress = call(worker, "candidate.progress", scope=scope)
        assert progress["task_review"]["report_basis"]["calculation_currency"] == "current"
        assert progress["run"]["run_id"] == run and progress["run"]["can_accept"]
        assert progress["input"]["characters"][0]["name"] == "神里绫华"
        execution = progress["execution"]
        assert progress["review_checks"] == card["review_checks"]
        assert execution["total_damage"] == pytest.approx(6156)
        assert execution["hit_count"] == sum(row["count"] for row in execution["hit_groups"]) == 6
        assert execution["action_count"] == progress["input"]["action_count"] == 4
        assert [row["before"] for row in execution["energy"]["bursts"]] == [80, 60]
        assert execution["energy"]["energy_check"]["cycle_status"] == "unproven"
        host = call(worker, "candidate.progress", {"user_turns": [user_turn("request", "另核对当前输入。")]}, scope=scope)
        assert host["run"] == progress["run"] and host["execution"] == execution
        assert host["task_review"]["report_basis"] == progress["task_review"]["report_basis"]
        assert host["task_revision"] == progress["task_revision"]
        with monkeypatch.context() as scoped:
            scoped.setattr("genshin_app.calculation_review._unpack", lambda *_a, **_kw: pytest.fail("re-verified"))
            assert read(worker, scope, "/observations")[0]["status"] == "observed_match"
            call(worker, "artifact.review", {"run_id": run, "request": {"view": "hits"}}, scope=scope)
            assert call(worker, "candidate.read", scope=scope) == before
        with closing(Worker(database, worker.jobs.root, immutable_database=True)) as resumed:
            bound = bind(resumed)
            assert call(resumed, "candidate.progress", scope=bound) == progress
            with monkeypatch.context() as scoped:
                scoped.setattr(queries, "get_meta", lambda *_: {"game_version": "changed"})
                stale = call(resumed, "candidate.progress", scope=bound)
                assert stale["execution"] is None and stale["run"]["can_accept"] is None
                assert "review_checks" not in stale
                old = call(resumed, "whiteboard.review", {"run_id": run}, scope=bound)
                assert old["review"] == review
                assert old["review_checks"]["scope"] == "historical"
                assert old["review_checks"]["counts"] == {}
                assert stale["task_review"]["report_basis"]["calculation_currency"] == "calculation_database_changed"
        path, _ = worker.jobs.artifact("session-A", run, "calculated")
        path.write_bytes(b"{}")
        corrupt = call(worker, "candidate.progress", scope=scope)
        assert corrupt["execution"] is None and corrupt["run"]["can_accept"] is None
        assert "review_checks" not in corrupt
        assert corrupt["run"]["evidence_error"] == "artifact_changed"

        def fail(*_args, **_kwargs):
            raise WorkerError("test_failure", "本次未完成")

        monkeypatch.setattr(jobs, "deliver_plan_file", fail)
        new = call(worker, "run.submit", args, scope=scope, op="retry")["run_id"]
        assert wait_for(worker, scope, new)["state"] == "failed"
        failed = call(worker, "candidate.progress", scope=scope)
        assert failed["run"]["run_id"] == new and failed["execution"] is None
        assert failed["run"]["error"]["code"] == "test_failure"
        assert read(worker, scope, "/observations")[0]["status"] == "unknown"
        call(worker, "candidate.edit", {"expected_revision": 1, "plan": plan}, scope=scope, op="replace")
        assert call(worker, "candidate.progress", scope=scope)["run"] is None
        history = call(worker, "candidate.summary", scope=scope)["recent_runs"]
        assert all(r["same_input_bytes"] and not r["matches_current_revision"] for r in history)
        assert call(worker, "run.get", {"run_id": run}, scope=scope)["state"] == "settled"
    finally:
        worker.close()
