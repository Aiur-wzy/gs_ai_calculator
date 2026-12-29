"""Durable ownership, idempotency and cooperative execution of native plans."""
from __future__ import annotations

import hashlib
import json
import sqlite3
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager, nullcontext
from time import monotonic
from uuid import uuid4

from genshin_app.calculation_delivery_files import LIMITS, _validate_old_index
from genshin_app.equipment.delivery import deliver_plan_file
from genshin_app.equipment.files import json_bytes
from genshin_app.version import APP_VERSION
from genshin_db.locking import LockBusyError, file_lock
from genshin_engine.execution_control import execution_control_scope

from .handoff_notes import refresh_enemy_note, refresh_session_enemy_note
from .protocol import WorkerError

ACTIVE = ("queued", "running", "cancelling")


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def file_stamp(path):
    stat = path.stat()
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns


def input_bytes(plan):
    if not isinstance(plan, dict):
        raise WorkerError("invalid_plan", "原生方案必须为 JSON 对象。")
    raw = json_bytes(plan)
    if len(raw) > LIMITS["native_plan_bytes"]:
        raise WorkerError("input_too_large", "原生方案超过大小限制。",
                          details={"maximum_bytes": LIMITS["native_plan_bytes"]})
    return raw


def child(root, name):
    path = root / name
    if path.resolve() != path or not path.is_relative_to(root):
        raise WorkerError("storage_changed", "受管目录位置已改变，请检查领域存储。")
    return path


def bounded_bytes(path, limit):
    with path.open("rb") as stream:
        raw = stream.read(limit + 1)
    if len(raw) > limit:
        raise WorkerError("artifact_changed", "已保存文件超出登记大小。")
    return raw


class Jobs:
    def __init__(self, database, root, *, immutable_database=False):
        self.database = database
        self.database_stamp = file_stamp(database) if database is not None else None
        self.immutable_database = immutable_database
        self.static_talent_levels = {}
        self.review_cache = None
        self.root = root
        root.mkdir(parents=True, exist_ok=True)
        self.db = child(root, "worker.sqlite3")
        self.instance = uuid4().hex
        self.lock = file_lock(child(root, self.instance + ".lock"), timeout=0)
        self.lock.__enter__()
        try:
            with self.connection() as db:
                from .domain_state import setup
                db.execute("PRAGMA journal_mode=WAL")
                setup(db)
                from . import query_pages
                query_pages.setup(db)
                from .user_actions import setup as setup_actions
                setup_actions(db)
                db.executescript("""
                    CREATE TABLE IF NOT EXISTS runs (
                        id TEXT PRIMARY KEY, owner TEXT NOT NULL, operation TEXT NOT NULL,
                        instance TEXT NOT NULL, sha TEXT NOT NULL, input BLOB NOT NULL, intent TEXT NOT NULL,
                        state TEXT NOT NULL, sequence INTEGER NOT NULL DEFAULT 1, result TEXT,
                        UNIQUE(owner, operation));
                    CREATE TABLE IF NOT EXISTS candidates (
                        owner TEXT PRIMARY KEY, revision INTEGER NOT NULL, sha TEXT NOT NULL, input BLOB NOT NULL);
                    CREATE TABLE IF NOT EXISTS candidate_history (
                        owner TEXT NOT NULL, revision INTEGER NOT NULL, sha TEXT NOT NULL, input BLOB NOT NULL,
                        PRIMARY KEY(owner,revision));
                    CREATE TABLE IF NOT EXISTS editor_shares (
                        id TEXT PRIMARY KEY, expires INTEGER NOT NULL, input BLOB NOT NULL);
                    CREATE TABLE IF NOT EXISTS edits (
                        owner TEXT NOT NULL, operation TEXT NOT NULL, sha TEXT NOT NULL, response TEXT NOT NULL,
                        PRIMARY KEY(owner, operation));
                    CREATE TABLE IF NOT EXISTS cancellations (
                        owner TEXT NOT NULL, operation TEXT NOT NULL, run TEXT NOT NULL,
                        PRIMARY KEY(owner, operation));
                """)
            self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="plan-calc")
            self.stopping = threading.Event()
        except BaseException:
            self.lock.__exit__(None, None, None)
            raise

    @contextmanager
    def connection(self):
        with closing(sqlite3.connect(self.db, timeout=5)) as db:
            db.row_factory = sqlite3.Row
            with db:
                yield db

    def database_read_scope(self):
        from genshin_db.equipment_queries import immutable_database_scope
        return immutable_database_scope(self.database) if self.immutable_database else nullcontext()

    def close(self):
        self.stopping.set()
        try:
            with self.connection() as db:
                db.execute("UPDATE runs SET state='cancelled', sequence=sequence+1 "
                           "WHERE instance=? AND state='queued'", (self.instance,))
            self.pool.shutdown(wait=True)
        finally:
            self.lock.__exit__(None, None, None)

    def share(self, document):
        """An explicit copy for one conversation. Never grant the agent editor/file access."""
        import time
        token = uuid4().hex
        raw = input_bytes(document)
        with self.connection() as db:
            db.execute("DELETE FROM editor_shares WHERE expires<=?", (int(time.time()),))
            db.execute("INSERT INTO editor_shares VALUES(?,?,?)", (digest(token.encode()), int(time.time()) + 1800, raw))
        return {"code": 0, "data": {"share": token, "input_sha256": digest(raw)}}

    def edit(self, owner, op, expected, plan, *, include_damage_entry=False):
        from .damage_review import damage_entry

        raw = input_bytes(plan)
        extra = {}

        def prepare(db, old):
            if include_damage_entry:
                extra.update(damage_entry(json.loads(old["input"]) if old else {}, plan))
            return raw

        receipt = self._commit(owner, op, expected, f"{expected}/{digest(raw)}", prepare, extra=extra)
        # A replay requesting just the native edit identity keeps its original shape.
        if not include_damage_entry:
            receipt.pop("damage_entry", None)
        return receipt

    def replay_edit(self, owner, operation, intent):
        """Check before opening a workspace. _commit repeats this under the writer lock."""
        with self.connection() as db:
            previous = db.execute("SELECT sha,response FROM edits WHERE owner=? AND operation=?",
                                  (owner, operation)).fetchone()
        if previous:
            if previous["sha"] != intent:
                raise WorkerError("operation_conflict", "同一操作编号已用于另一项修改。", details={"writes": False})
            return json.loads(previous["response"])
        return None

    def change(self, owner, op, expected, action, request, preview):
        from .damage_review import damage_entry

        extra = {}

        def prepare(db, old):
            if action in ("new_board", "new_plan"):
                from genshin_app.equipment.schema import new_plan
                from genshin_app.whiteboard import new_whiteboard
                if old:
                    raise WorkerError("candidate_exists", "这里已有候选。请先读取，或换一个空文档新建。",
                                      details={"writes": False})
                return input_bytes(new_whiteboard() if action == "new_board" else new_plan())
            if action == "receive":
                import time
                token = digest(request["share"].encode())
                row = db.execute("SELECT input FROM editor_shares WHERE id=? AND expires>?",
                                 (token, int(time.time()))).fetchone()
                if not row:
                    raise WorkerError("share_expired", "交接码无效、已用或已过期。请用户在编辑器重新生成。",
                                      details={"writes": False})
                db.execute("DELETE FROM editor_shares WHERE id=?", (token,))
                return row[0]
            if action == "restore":
                prior = db.execute("SELECT input FROM candidate_history WHERE owner=? AND revision=?",
                                   (owner, request["revision"])).fetchone()
                if not prior:
                    raise WorkerError("revision_missing", "未找到这个会话中的历史修订。", details={"writes": False})
                return prior[0]
            if not old:
                raise WorkerError("candidate_empty", "请先建立或导入候选。", details={"writes": False})
            original = json.loads(old["input"])
            if action == "prepare":
                from genshin_app.whiteboard import make_handoff
                if original.get("kind") != "genshin-whiteboard":
                    raise WorkerError("not_whiteboard", "只有白板需要转换为计算输入。", details={"writes": False})
                with self.database_read_scope():
                    plan = make_handoff(original, self.database)
                    refresh_enemy_note(plan)
                    return input_bytes(plan)
            if action == "patch":
                from genshin_app.equipment.schema import PlanError
                from genshin_app.input_editing import prepare_input_edit

                from .run_diagnostics import schema_error
                try:
                    plan = prepare_input_edit(original, {"mode": "patch", "operations": request["operations"]})
                except PlanError as error:
                    # A bad pointer is rejected by the pure edit, before any publication.
                    raise schema_error(error) from error
                refresh_enemy_note(plan, before=original)
                extra.update(damage_entry(original, plan))
                return input_bytes(plan)
            raise WorkerError("unsupported_edit", "未知候选操作。")

        intent = f"{action}/{expected}/{digest(json_bytes(request))}"
        if action == "prepare":
            # Keep the App's findings and provenance across the board-to-model
            # transition. Its own transition invalidates decisions that no
            # longer apply. A direct import without prior evidence stays light.
            from .domain_state import projected, stage, workspace
            with self.connection() as db:
                bound = db.execute("SELECT 1 FROM domain_revisions WHERE owner=? AND revision=?", (owner,expected)).fetchone()
                replay = db.execute("SELECT 1 FROM edits WHERE owner=? AND operation=?", (owner,op)).fetchone()
            if bound and not replay:
                with self.database_read_scope(), workspace(self,owner,expected,required=True) as session:
                    if session.candidate.get("kind") != "genshin-whiteboard":
                        raise WorkerError("not_whiteboard", "只有白板需要转换为计算输入。", details={"writes": False})
                    session.transition_phase(session.stage_state["phase"],session.revision,
                        session.stage_state["stage_revision"],"将白板输入交给计算模型",prepare_calculation=True)
                    # Finish the generated handoff before publishing it. A
                    # second native edit would reproject the board and could
                    # silently advance its independent whiteboard revision.
                    refresh_session_enemy_note(session)
                    raw, checkpoint = input_bytes(projected(session)), stage(session)
                return self._commit(owner,op,expected,intent,lambda *_:raw,preview,staged=checkpoint)
        return self._commit(owner, op, expected, intent, prepare, preview, extra=extra, skip_unchanged=action == "patch")

    def _commit(self, owner, op, expected, intent, prepare, preview=False, *, extra=None, staged=None,
                decision=None, query_guard=None, findings=None, skip_unchanged=False):
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            previous = db.execute("SELECT sha,response FROM edits WHERE owner=? AND operation=?", (owner, op)).fetchone()
            if previous:
                if preview or previous["sha"] != intent:
                    raise WorkerError("operation_conflict", "同一编辑编号已用于其他修改。", details={"writes": False})
                return json.loads(previous["response"])
            old = db.execute("SELECT revision,sha,input FROM candidates WHERE owner=?", (owner,)).fetchone()
            revision = old["revision"] if old else 0
            if revision != expected:
                raise WorkerError("stale_revision", "草稿已被修改，请读取当前版本。", retry="refresh_then_resubmit",
                                  details={"expected_revision": expected, "current_revision": revision, "writes": False})
            if query_guard is not None:
                query_guard(db)
            if findings is not None:
                from . import task_records
                task_revision = task_records.publish(db, owner, *findings)
                reply = {**extra, "revision": revision, "input_sha256": old["sha"], "task_revision": task_revision}
                db.execute("INSERT INTO edits VALUES(?,?,?,?)", (owner, op, intent, json.dumps(reply)))
                return reply
            raw = prepare(db, old)
            # A whole-input edit can preserve the old board's embedded
            # revision even as the private candidate CAS advances. Prepare the
            # revision before preview, hashing or review. Keep incomplete drafts
            # editable and leave the final file conflict checks in place.
            if old and staged is None and b'"genshin-whiteboard"' in raw:
                from genshin_app.equipment.schema import PlanError
                from genshin_app.whiteboard_revision import prepare_whiteboard_edit
                after = json.loads(raw)
                if after.get("kind") == "genshin-whiteboard":
                    before = json.loads(old["input"])
                    if (before.get("kind") == "genshin-whiteboard" and
                            before.get("board_id") == after.get("board_id") and
                            type(after.get("revision")) is int and type(before.get("revision")) is int and
                            after["revision"] <= before["revision"]):
                        try:
                            prepared = prepare_whiteboard_edit(before, after)
                        except PlanError:
                            pass
                        else:
                            raw = input_bytes(prepared)
            sha = digest(raw)
            if preview:
                before = json.loads(old["input"]) if old else {}
                after = json.loads(raw)
                db.rollback()
                return {**(extra or {}), "revision": revision, "writes": False, "edit_status": "preview",
                        "changed_roots": sorted(k for k in before.keys() | after.keys() if before.get(k) != after.get(k))}
            if skip_unchanged and old and raw == old["input"]:
                reply = {**(extra or {}), "revision": revision, "input_sha256": sha,
                         "writes": False, "edit_status": "no_op", "changed_roots": []}
                db.execute("INSERT INTO edits VALUES(?,?,?,?)", (owner, op, intent, json.dumps(reply)))
                return reply
            if old:
                db.execute("INSERT OR IGNORE INTO candidate_history VALUES(?,?,?,?)",
                           (owner, revision, old["sha"], old["input"]))
            revision += 1
            db.execute("INSERT INTO candidates VALUES(?,?,?,?) ON CONFLICT(owner) DO UPDATE SET "
                       "revision=excluded.revision,sha=excluded.sha,input=excluded.input", (owner, revision, sha, raw))
            reply = {**(extra or {}), "revision": revision, "input_sha256": sha}
            if staged is not None:
                from .domain_state import publish
                publish(db, owner, revision, sha, staged)
            elif db.execute("SELECT 1 FROM domain_revisions WHERE owner=? AND revision=?", (owner, revision-1)).fetchone():
                from . import task_records
                try:
                    task_records.preserve_legacy(db, owner, revision - 1)
                except WorkerError:
                    reply["notice"] = "原修订的任务记录无法核验，请查看历史副本。旧确认不适用于新修订。"
                else:
                    reply["notice"] = "原题与待办另存。旧确认不适用于新修订，请按当前输入重新核对依据。"
            if db.execute("DELETE FROM query_pages WHERE owner=?", (owner,)).rowcount and query_guard is None:
                reply["query_notice"] = "已更换输入。临时资料编号只在原修订有效，请重新查询。"
            if decision:
                decision(db, reply)
            db.execute("INSERT INTO edits VALUES(?,?,?,?)", (owner, op, intent, json.dumps(reply)))
        return reply

    def history(self, owner, before):
        with self.connection() as db:
            rows = db.execute("SELECT revision,sha AS input_sha256 FROM candidate_history "
                              "WHERE owner=? AND revision<? ORDER BY revision DESC LIMIT 51", (owner, before)).fetchall()
        return {"items": [dict(row) for row in rows[:50]], "next_before": rows[49][0] if len(rows) > 50 else None}

    def candidate(self, owner):
        with self.connection() as db:
            row = db.execute("SELECT revision,sha,input FROM candidates WHERE owner=?", (owner,)).fetchone()
        if not row:
            return {"revision": 0, "input_sha256": None, "plan": None}
        return {"revision": row["revision"], "input_sha256": row["sha"], "plan": json.loads(row["input"])}

    def submit(self, owner, op, *, plan=None, revision=None, expected_sha=None):
        raw = input_bytes(plan) if revision is None else None
        sha = digest(raw) if raw is not None else expected_sha
        intent = f"candidate:{revision}:{sha}" if revision is not None else "file:" + sha
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute("SELECT id,intent FROM runs WHERE owner=? AND operation=?", (owner, op)).fetchone()
            if existing and existing["intent"] != intent:
                raise WorkerError("operation_conflict", "同一提交编号已用于另一份方案。", details={"writes": False})
            if existing:
                run = existing["id"]
            else:
                if revision is not None:
                    draft = db.execute("SELECT revision,sha,input FROM candidates WHERE owner=?", (owner,)).fetchone()
                    if not draft or draft["revision"] != revision or draft["sha"] != expected_sha:
                        raise WorkerError("stale_revision", "候选已变动，请用同一文档的 summary 核对修订和输入摘要。",
                                          retry="refresh_then_resubmit",
                                          details={"expected_revision": revision, "current_revision": draft["revision"] if draft else 0,
                                                   "writes": False})
                    raw = draft["input"]
                run = uuid4().hex
                db.execute("INSERT INTO runs(id,owner,operation,instance,sha,input,intent,state) VALUES(?,?,?,?,?,?,?,'queued')",
                           (run, owner, op, self.instance, sha, raw, intent))
                if revision is not None:
                    db.execute("INSERT INTO run_domains SELECT ?,owner,revision FROM domain_revisions WHERE owner=? AND revision=?",
                               (run,owner,revision))
        if not existing:
            self.pool.submit(self._execute, run)
        return self.get(owner, run)

    def _read(self, owner, run, repair_profiles=False):
        with self.connection() as db:
            # Same snapshot as the failure. Never use a historical index against
            # a different draft or a detached file calculation.
            row = db.execute(
                "SELECT id,instance,sha,state,sequence,result,intent,"
                " CASE WHEN ? AND state='failed' THEN (SELECT c.input FROM candidates c"
                " WHERE c.owner=r.owner AND c.sha=r.sha AND r.intent='candidate:'||c.revision||':'||c.sha) END AS current_input"
                " FROM runs r WHERE id=? AND owner=?", (repair_profiles, run, owner)).fetchone()
        if row is None:
            raise WorkerError("run_not_found", "当前会话找不到该计算。")
        return row

    @staticmethod
    def matching_run(db, owner, revision, sha):
        """Latest submission for this candidate, including failures and retries."""
        return db.execute(
            "SELECT id,state,sequence,result FROM runs WHERE owner=? AND intent=? AND sha=? ORDER BY rowid DESC LIMIT 1",
            (owner, f"candidate:{revision}:{sha}", sha)).fetchone()

    def get(self, owner, run, *, repair_profiles=False):
        row = self._read(owner, run, repair_profiles)
        if row["instance"] != self.instance and row["state"] in ACTIVE:
            try:
                with file_lock(child(self.root, row["instance"] + ".lock"), timeout=0):
                    self._recover(run, row["sha"])
            except LockBusyError:
                pass
            row = self._read(owner, run, repair_profiles)
        value = {"run_id": run, "state": row["state"], "sequence": row["sequence"],
                 "input_sha256": row["sha"], **json.loads(row["result"] or "{}")}
        parts = (row["intent"] or "").split(":")
        if len(parts) == 3 and parts[0] == "candidate" and parts[1].isascii() and parts[1].isdigit():
            value["input_revision"] = int(parts[1])
            raw, error = row["current_input"], value.get("error")
            if raw and isinstance(error, dict) and digest(raw) == row["sha"]:
                from .run_diagnostics import optional_profile_recovery
                hint = optional_profile_recovery(error.get("details"), raw, value["input_revision"])
                if hint:
                    error["next"] = hint
        return value

    def cancel(self, owner, run, operation):
        self.get(owner, run)
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute("SELECT run FROM cancellations WHERE owner=? AND operation=?",
                                  (owner, operation)).fetchone()
            if existing and existing["run"] != run:
                raise WorkerError("operation_conflict", "同一取消编号已用于其他计算。")
            if not existing:
                db.execute("INSERT INTO cancellations VALUES(?,?,?)", (owner, operation, run))
            db.execute("UPDATE runs SET state=CASE state WHEN 'queued' THEN 'cancelled' ELSE 'cancelling' END,"
                       " sequence=sequence+1 WHERE id=? AND owner=? AND state IN ('queued','running')", (run, owner))
        return self.get(owner, run)

    def _finish(self, run, state, result):
        with self.connection() as db:
            db.execute("UPDATE runs SET state=?, sequence=sequence+1,result=? WHERE id=? "
                       "AND state IN ('queued','running','cancelling')", (state, json_bytes(result), run))

    def _execute(self, run):
        from genshin_app.output_policy import worker_output_scope

        with self.connection() as db:
            if not db.execute("UPDATE runs SET state='running',sequence=sequence+1 WHERE id=? AND state='queued'",
                              (run,)).rowcount:
                return
            row = db.execute("SELECT input,sha FROM runs WHERE id=?", (run,)).fetchone()
        next_check = 0.0

        def cancelled():
            nonlocal next_check
            if self.stopping.is_set():
                return True
            now = monotonic()
            if now >= next_check:
                with self.connection() as db:
                    if db.execute("SELECT state FROM runs WHERE id=?", (run,)).fetchone()[0] == "cancelling":
                        return True
                next_check = now + 0.15
            return False

        try:
            if file_stamp(self.database) != self.database_stamp:
                raise WorkerError("database_changed", "这项任务等待期间数据库已变化，请在新运行代重新提交。")
            folder = child(self.root, run)
            folder.mkdir()
            plan_path = child(folder, "input.plan.json")
            with plan_path.open("xb") as stream:
                stream.write(row["input"])
            from .domain_state import for_run
            with (self.database_read_scope(), worker_output_scope(self.database), execution_control_scope(cancelled),
                  for_run(self, run, row["input"]) as session):
                receipt = deliver_plan_file(plan_path, self.database, child(folder, "delivery"),
                                            roles=["native_plan", "calculated"], **({"candidate_session": session} if session else {}))
            self._settle(run, row["sha"], expected_index=receipt["data"]["index_sha256"])
        except Exception as exc:  # noqa: BLE001 - every detached job must persist its terminal outcome
            if (self.root / run / "delivery" / "index.json").exists():
                self._recover(run, row["sha"])
                return
            from .run_diagnostics import describe_failure, record_fault

            try:
                state, result = describe_failure(self.root, exc)
            except Exception as diagnostic_error:  # noqa: BLE001 - a broken diagnostic must not strand a running job
                ref = record_fault(self.root, diagnostic_error)
                state = "failed"
                result = {"error": {"code": "diagnostic_failed", "message": "计算失败，读取失败详情时也遇到异常。",
                                    "details": {"diagnostic_id": ref}}}
            self._finish(run, state, result)

    def _recover(self, run, sha):
        try:
            self._settle(run, sha, verify_contents=True)
        except (OSError, ValueError, KeyError, TypeError):
            self._finish(run, "interrupted", {"error": {"code": "delivery_unconfirmed"}})

    def _settle(self, run, sha, *, expected_index=None, verify_contents=False):
        root = child(child(self.root, run), "delivery")
        raw = bounded_bytes(child(root, "index.json"), LIMITS["index_bytes"])
        if expected_index and digest(raw) != expected_index:
            raise WorkerError("artifact_changed", "计算交付索引已变化。")
        _validate_old_index(raw)
        index = json.loads(raw)
        entry = index["manifest"]
        content = bounded_bytes(child(root, entry["path"]), entry["bytes"])
        manifest = json.loads(content)
        if (digest(content) != entry["sha256"] or manifest["input_file_sha"] != sha
                or manifest["generation"] != index["generation"]
                or manifest["result_fingerprint"] != index["result_fingerprint"]
                or manifest["calculation_status"] != index["calculation_status"]):
            raise WorkerError("artifact_changed", "交付内容与输入或索引不符。")
        if verify_contents:
            for item in index["artifacts"]:
                raw = bounded_bytes(child(root, item["path"]), item["bytes"])
                if digest(raw) != item["sha256"]:
                    raise WorkerError("artifact_changed", "交付内容校验失败。")
        self._finish(run, "settled", {
            "generation": index["generation"], "calculation_status": index["calculation_status"],
            "qualification": manifest["qualification"], "summary": manifest["summary"], "timings": manifest["timings"],
            "receipt": {k: manifest[k] for k in ("input_fingerprint", "result_fingerprint", "revision", "calculated_at")},
            "producer": manifest.get("producer", APP_VERSION),
            "artifacts": [{k: item[k] for k in ("role", "bytes", "sha256")} for item in index["artifacts"]],
        })

    def artifact(self, owner, run, role):
        result = self.get(owner, run)
        entry = next((item for item in result.get("artifacts", []) if item["role"] == role), None)
        if result["state"] != "settled" or entry is None:
            raise WorkerError("artifact_unavailable", "该计算尚无对应的已提交工件。")
        from genshin_app.calculation_delivery_files import ARTIFACT_NAMES
        root = child(child(child(self.root, run), "delivery"), result["generation"])
        path = child(root, ARTIFACT_NAMES[role])
        return path, entry

    def reviewed_calculation(self, owner, run):
        """A single verified generation shared by paged reviews and task evidence."""
        from genshin_app import calculation_review as api
        from genshin_app.equipment.execution_verification import (
            ExecutionVerificationSession,
        )

        path, entry = self.artifact(owner, run, "calculated")
        key = (run, entry["sha256"], file_stamp(path))
        snapshot = self.review_cache
        if snapshot is None or snapshot[0] != key:
            self.review_cache = None
            raw = bounded_bytes(path, entry["bytes"])
            if digest(raw) != entry["sha256"] or file_stamp(path) != key[2]:
                raise WorkerError("artifact_changed", "工件内容已改变。")
            value = json.loads(raw)
            with ExecutionVerificationSession() as session:
                result, receipt, validation = api._unpack(value, _session=session)
            prefix = "/calculated" if "calculated" in value else ""
            snapshot = (key, result, receipt, validation, prefix, api._lineage(result),
                        value.get("calculated", value))
            self.review_cache = snapshot
        return snapshot
