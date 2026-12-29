"""Apply a reviewed immutable calculation to a document owned by this DSH session.

Only the Host's user-confirmed channel exposes apply. The snapshot names both
the input being approved and the exact destination the reviewer saw. The job
journal and the native/whiteboard file stores remain the two authorities.
"""
from __future__ import annotations

import hashlib
import json

from genshin_app.equipment.files import fingerprint, json_bytes, native_input, read_plan, save_plan
from genshin_app.output_policy import worker_output_scope
from genshin_app.whiteboard_result_binding import read_whiteboard_result
from genshin_app.whiteboard_store import load_whiteboard, save_whiteboard
from genshin_db.locking import file_lock

from .jobs import bounded_bytes, child, digest
from .protocol import WorkerError, fields, identifier

REVIEW_FIELDS = ("run_id", "revision", "input_sha256", "result_fingerprint",
                 "target_kind", "document_id", "expected_target_sha256", "target_fingerprint")


class Documents:
    def __init__(self, jobs):
        self.jobs = jobs
        self.root = child(jobs.root, "documents")
        self.validated_binding = None
        with jobs.connection() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS applications (
                owner TEXT NOT NULL, operation TEXT NOT NULL, review TEXT NOT NULL,
                result TEXT, PRIMARY KEY(owner, operation))""")

    def _target(self, owner, kind, document_id):
        key = fingerprint([owner, kind, document_id])
        return child(self.root, key + (".whiteboard.json" if kind == "whiteboard" else ".plan.json"))

    @staticmethod
    def _read(path, kind):
        if not path.exists():
            return None, None
        if kind == "whiteboard":
            saved = load_whiteboard(path)
            return saved["board"], saved["file_sha"]
        saved = read_plan(path)
        return saved["plan"], saved["file_sha"]

    def _material(self, owner, run):
        result = self.jobs.get(owner, run)
        if (result["state"] != "settled" or result.get("calculation_status") != "complete"
                or result.get("qualification", {}).get("can_accept") is not True):
            raise WorkerError("calculation_not_accepted", "请先获得完整且通过准入的计算结果。")
        path, entry = self.jobs.artifact(owner, run, "native_plan")
        raw = bounded_bytes(path, entry["bytes"])
        if digest(raw) != entry["sha256"]:
            raise WorkerError("artifact_changed", "本次计算的原生输入已改变。")
        plan = native_input(json.loads(raw))
        calculated = None
        handoff = plan.get("extensions", {}).get("whiteboard_handoff")
        if handoff is None:
            kind, document, identity = "native", plan, plan["plan_id"]
        else:
            board = handoff.get("board") if isinstance(handoff, dict) else None
            artifact, evidence = self.jobs.artifact(owner, run, "calculated")
            # This existing reader proves the result package, the actual board
            # intent, the action/capacity bindings and its exact file SHA.
            binding = run, evidence["sha256"], fingerprint(board)
            if binding == self.validated_binding:
                # Approval still validates the exact bytes the user reviewed.
                # Replaying the whole saved calculation twice would cost much
                # more than streaming the digest for a long rotation.
                if artifact.stat().st_size != evidence["bytes"]:
                    raise WorkerError("artifact_changed", "审核后的计算工件已变化。")
                with artifact.open("rb") as stream:
                    if hashlib.file_digest(stream, "sha256").hexdigest() != evidence["sha256"]:
                        raise WorkerError("artifact_changed", "审核后的计算工件已变化。")
            else:
                calculated = read_whiteboard_result(board, artifact, expected_file_sha=evidence["sha256"])["calculated"]
                self.validated_binding = binding
            kind, document, identity = "whiteboard", board, board["board_id"]
        draft = self.jobs.candidate(owner)
        with self.jobs.connection() as db:
            source = db.execute("SELECT intent FROM runs WHERE id=? AND owner=?", (run, owner)).fetchone()
        if source and source[0].startswith("candidate:") and int(source[0].split(":")[1]) != draft["revision"]:
            raise WorkerError("stale_revision", "计算后候选或资料决定已有变化。请核对当前修订后重新计算。")
        if draft["plan"] is not None and draft["input_sha256"] != result["input_sha256"]:
            raise WorkerError("stale_revision", "草稿在计算后已变更，请重新计算或打开原运行。")
        target = self._target(owner, kind, identity)
        previous, sha = self._read(target, kind)
        review = {"run_id": run, "revision": draft["revision"], "input_sha256": result["input_sha256"],
                  "result_fingerprint": result["receipt"]["result_fingerprint"], "target_kind": kind,
                  "document_id": identity, "expected_target_sha256": sha, "target_fingerprint": fingerprint(document)}
        return review, target, document, result["summary"], previous, calculated

    def _draft_material(self, owner, revision):
        from genshin_app.whiteboard import validate_whiteboard

        draft = self.jobs.candidate(owner)
        if draft["revision"] != revision or not draft["plan"]:
            raise WorkerError("stale_revision", "请读取当前输入，再提交这个版本。")
        doc = draft["plan"]
        if doc.get("kind") == "genshin-whiteboard":
            validate_whiteboard(doc)
            kind, identity = "whiteboard", doc["board_id"]
        else:
            doc = native_input(doc)
            kind, identity = "native", doc["plan_id"]
        target = self._target(owner, kind, identity)
        previous, sha = self._read(target, kind)
        review = {"run_id": "draft-" + str(revision), "revision": revision,
                  "input_sha256": draft["input_sha256"], "result_fingerprint": None,
                  "target_kind": kind, "document_id": identity, "expected_target_sha256": sha,
                  "target_fingerprint": fingerprint(doc)}
        return review, target, doc, None, previous, None

    def draft_review(self, owner, revision):
        return self._card(self._draft_material(owner, revision), draft=True)

    def draft_bytes(self, owner, revision):
        """Serialize the same editable document that the draft card fingerprints."""
        _, _, document, *_ = self._draft_material(owner, revision)
        return json_bytes(document)

    def review(self, owner, run):
        from .review_checks import card_checks

        material = self._material(owner, run)
        card = self._card(material, draft=False)
        card["review_checks"] = card_checks(self.jobs, owner, card["review"], material[-1])
        return card

    @staticmethod
    def _differences(before, after, limit=32):
        """A bounded reading aid. Approval still binds both complete fingerprints."""
        import json
        missing = object()
        def describe(value):
            if value is missing:
                return "未填写"
            if isinstance(value, (list, dict)):
                return f"{len(value)} 项"
            text = json.dumps(value, ensure_ascii=False)
            return text if len(text) <= 100 else text[:99] + "…"

        def changes(a, b, path):
            if type(a) is type(b) and a == b:
                return
            if isinstance(a, dict) and isinstance(b, dict):
                for key in sorted(a.keys() | b.keys()):
                    part = key.replace("~","~0").replace("/","~1")
                    yield from changes(a.get(key, missing), b.get(key, missing), path + "/" + part)
            elif isinstance(a, list) and isinstance(b, list):
                for i in range(max(len(a), len(b))):
                    yield from changes(a[i] if i < len(a) else missing, b[i] if i < len(b) else missing,
                                       path + "/" + str(i))
            else:
                yield {"path": path[:200], "before": describe(a), "after": describe(b)}
        from itertools import islice
        rows = list(islice(changes(before or {}, after, ""), limit + 1))
        return {"examples": rows[:limit], "more": len(rows) > limit}

    @staticmethod
    def _card(material, *, draft):
        review, _, doc, summary, previous, _ = material
        missing = object()
        changed = (sorted(doc) if previous is None else
                   sorted(k for k in previous.keys() | doc.keys() if previous.get(k, missing) != doc.get(k, missing)))
        changes = {"kind": "create" if previous is None else "replace" if changed else "same",
                   "fields": changed, **Documents._differences(previous, doc), "previous_fingerprint": fingerprint(previous) if previous is not None else None,
                   "candidate_fingerprint": review["target_fingerprint"]}
        return {"review": review, "summary": summary, "can_apply": True, "draft_only": draft,
                "changes": changes, "current_revision": previous.get("revision") if previous else None,
                "title": doc.get("title") or doc.get("manual_template", {}).get("meta", {}).get("name")}

    def _intent(self, owner, operation):
        with self.jobs.connection() as db:
            return db.execute("SELECT review,result FROM applications WHERE owner=? AND operation=?",
                              (owner, operation)).fetchone()

    def _record(self, owner, op, review, sha, status):
        result = {"operation_id": op, "status": status, "target_kind": review["target_kind"],
                  "document_id": review["document_id"], "run_id": review["run_id"],
                  "result_fingerprint": review["result_fingerprint"],
                  "file_sha256": sha, "target_fingerprint": review["target_fingerprint"]}
        # The approved version remains available after later edits. Bind the
        # exact verified bytes and the receipt in one commit, including recovery.
        target = self._target(owner, review["target_kind"], review["document_id"])
        raw = bounded_bytes(target, 192 * 1024 * 1024)
        if digest(raw) != sha:
            raise WorkerError("target_changed", "核对期间正式文档已变化，请重新审核。")
        with self.jobs.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("INSERT OR IGNORE INTO domain_blobs VALUES(?,?)", (sha, raw))
            db.execute("UPDATE applications SET result=? WHERE owner=? AND operation=? AND result IS NULL",
                       (json.dumps(result), owner, op))
        return result

    def _inspect(self, owner, op, review, target):
        doc, sha = self._read(target, review["target_kind"])
        if doc is not None and fingerprint(doc) == review["target_fingerprint"]:
            status = "already_current" if sha == review["expected_target_sha256"] else "applied"
            return self._record(owner, op, review, sha, status)
        if sha != review["expected_target_sha256"]:
            raise WorkerError("target_changed", "正式文档已经被修改，请重新审核。")
        return {"operation_id": op, "status": "prepared", "target_kind": review["target_kind"]}

    def abandon(self, owner, operation, review):
        """Serialize against the writer. A late retry cannot revive this operation."""
        fields(review, REVIEW_FIELDS)
        target = self._target(owner, review["target_kind"], review["document_id"])
        self.root.mkdir(exist_ok=True)
        with file_lock(target.with_suffix(".apply.lock")):
            row = self._intent(owner, operation)
            if row:
                if json.loads(row["review"]) != review:
                    raise WorkerError("operation_conflict", "该编号已绑定其他内容。")
                if row["result"]:
                    return json.loads(row["result"])
                try:
                    state = self._inspect(owner, operation, review, target)
                    if state["status"] != "prepared":
                        return state
                except (WorkerError, OSError, ValueError):
                    # Unknown stays unknown. Nothing is written to the document.
                    pass
            result = {"status": "abandoned", "operation_id": operation, "outcome": "unknown"}
            with self.jobs.connection() as db:
                db.execute("BEGIN IMMEDIATE")
                db.execute("INSERT OR IGNORE INTO applications VALUES(?,?,?,NULL)",
                           (owner, operation, json.dumps(review)))
                actual = db.execute("SELECT review,result FROM applications WHERE owner=? AND operation=?",
                                    (owner, operation)).fetchone()
                if json.loads(actual["review"]) != review:
                    raise WorkerError("operation_conflict", "该编号已绑定其他内容。")
                if actual["result"]:
                    return json.loads(actual["result"])
                db.execute("UPDATE applications SET result=? WHERE owner=? AND operation=?",
                           (json.dumps(result), owner, operation))
            return result

    def recover(self, owner, operation):
        row = self._intent(owner, operation)
        if not row:
            raise WorkerError("application_not_found", "此会话没有该审核操作。")
        if row["result"]:
            return json.loads(row["result"])
        review = json.loads(row["review"])
        target = self._target(owner, review["target_kind"], review["document_id"])
        with file_lock(target.with_suffix(".apply.lock")):
            return self._inspect(owner, operation, review, target)

    def current(self, owner, operation=None):
        if operation is None:
            with self.jobs.connection() as db:
                row = db.execute("SELECT operation FROM applications WHERE owner=? AND result IS NOT NULL "
                                 "ORDER BY rowid DESC LIMIT 1", (owner,)).fetchone()
            if not row:
                return {"receipt": None, "document": None}
            operation = row["operation"]
        receipt = self.recover(owner, operation)
        if receipt["status"] not in ("applied", "already_current"):
            raise WorkerError("application_pending", "正式文档写入尚未确认。")
        target = self._target(owner, receipt["target_kind"], receipt["document_id"])
        document, sha = self._read(target, receipt["target_kind"])
        if sha != receipt["file_sha256"]:
            raise WorkerError("target_changed", "正式文档在此次审核后又有改动。")
        return {"receipt": receipt, "document": document}

    def selected_bytes(self, owner, operation):
        receipt = self.recover(owner, operation)
        if receipt["status"] not in ("applied", "already_current"):
            raise WorkerError("application_pending", "尚未确认写入。")
        with self.jobs.connection() as db:
            row = db.execute("SELECT content FROM domain_blobs WHERE sha=?", (receipt["file_sha256"],)).fetchone()
        if row:
            raw = row[0]
        else:
            # Earlier installations retained only the current file. Never
            # substitute a more recent document for the version on the card.
            target = self._target(owner, receipt["target_kind"], receipt["document_id"])
            raw = bounded_bytes(target, 192 * 1024 * 1024)
        if digest(raw) != receipt["file_sha256"]:
            raise WorkerError("target_changed", "正式文档已变化。")
        return raw

    def apply(self, owner, operation, review):
        fields(review, REVIEW_FIELDS)
        run = identifier(review["run_id"])
        row = self._intent(owner, operation)
        if row:
            if json.loads(row["review"]) != review:
                raise WorkerError("operation_conflict", "同一审核编号已用于其他内容。")
            state = self.recover(owner, operation)
            if state["status"] != "prepared":
                return state
        current, target, document, _, _, _ = (
            self._draft_material(owner, review["revision"]) if run.startswith("draft-")
            else self._material(owner, run))
        if current != review:
            raise WorkerError("stale_review", "候选、计算或正式文档已经变化，请重新查看。")
        self.root.mkdir(exist_ok=True)
        with file_lock(target.with_suffix(".apply.lock")):
            with self.jobs.connection() as db:
                db.execute("BEGIN IMMEDIATE")
                db.execute("INSERT OR IGNORE INTO applications(owner,operation,review) VALUES(?,?,?)",
                           (owner, operation, json.dumps(review)))
                row = db.execute("SELECT review,result FROM applications WHERE owner=? AND operation=?",
                                 (owner, operation)).fetchone()
                if json.loads(row["review"]) != review:
                    raise WorkerError("operation_conflict", "同一审核编号已用于其他内容。")
                if row["result"]:
                    return json.loads(row["result"])
            state = self._inspect(owner, operation, review, target)
            if state["status"] != "prepared":
                return state
            # Keep the draft revision fixed over the actual short disk CAS. A
            # crash here leaves a prepared intent for evidence-only recovery.
            with self.jobs.connection() as db:
                db.execute("BEGIN IMMEDIATE")
                draft = db.execute("SELECT revision,sha FROM candidates WHERE owner=?", (owner,)).fetchone()
                if ((draft is None and review["revision"] != 0) or
                        (draft and (draft["revision"] != review["revision"] or draft["sha"] != review["input_sha256"]))):
                    raise WorkerError("stale_revision", "审核后草稿已改变，请重新计算。")
                with worker_output_scope(self.jobs.database):
                    if review["target_kind"] == "whiteboard":
                        save_whiteboard(target, document, review["expected_target_sha256"], db_path=self.jobs.database)
                    else:
                        save_plan(target, document, review["expected_target_sha256"])
            return self._inspect(owner, operation, review, target)
