"""Advisory notes have their own sequence. Never restore authority from them."""
from __future__ import annotations

import json

from genshin_app.equipment.files import json_bytes

from .jobs import digest
from .protocol import WorkerError
from .query_pages import ConcurrentQuery


def task_id(owner):
    return "plugin." + digest(owner.encode())


def revision(db, owner):
    row = db.execute("SELECT revision FROM task_records WHERE owner=?", (owner,)).fetchone()
    return row[0] if row else 0


def current(db, jobs, owner, snapshot):
    head = db.execute("SELECT revision,sha FROM candidates WHERE owner=?", (owner,)).fetchone()
    if ((tuple(head) if head else (0, None)) != (snapshot["revision"], snapshot["input_sha256"])
            or revision(db, owner) != snapshot["task_revision"]):
        return False
    if "run" not in snapshot:
        return True
    latest = jobs.matching_run(db, owner, snapshot["revision"], snapshot["input_sha256"])
    run = snapshot["run"]
    return ((latest["id"], latest["sequence"]) if latest else None) == (
        (run["run_id"], run["sequence"]) if run else None)


def pin_queries(session, first):
    """A replacement may later allocate the same query-N to a different source."""
    from genshin_app.task_evidence import resolve_reference

    changed = False
    for row in session.findings[first:]:
        for ref in row.get("source_refs", []):
            name = ref.get("reference", ref.get("id"))
            if not isinstance(name, str) or not name.startswith("query-") or "fingerprint" in ref:
                continue
            resolved = resolve_reference(ref, session.candidate, session.resources)
            if resolved["state"] == "resolved":
                ref["fingerprint"] = resolved["fingerprint"]
                changed = True
    return changed


def _legacy(db, owner, candidate_revision):
    # Old workers put findings in the App checkpoint. Import only the current
    # bound copy, never an arbitrary earlier candidate or its confirmations.
    row = db.execute("SELECT files FROM domain_revisions WHERE owner=? AND revision=?",
                     (owner, candidate_revision)).fetchone()
    if not row:
        return []
    sha = json.loads(row[0]).get("checkpoint.json")
    blob = db.execute("SELECT content FROM domain_blobs WHERE sha=?", (sha,)).fetchone()
    if not blob or digest(blob[0]) != sha:
        raise WorkerError("checkpoint_changed", "原修订的任务记录不完整，请查看历史副本。")
    return json.loads(blob[0]).get("findings", [])


def load(db, owner, candidate_revision):
    row = db.execute("SELECT revision,sha,content FROM task_records WHERE owner=?", (owner,)).fetchone()
    if not row:
        return 0, _legacy(db, owner, candidate_revision)
    if digest(row["content"]) != row["sha"]:
        raise WorkerError("checkpoint_changed", "任务记录的内容已改变，请保留原件并核对历史。")
    return row["revision"], json.loads(row["content"])


def preserve_legacy(db, owner, candidate_revision):
    if revision(db, owner):
        return
    notes = _legacy(db, owner, candidate_revision)
    if notes:
        raw = json_bytes(notes)
        db.execute("INSERT INTO task_records VALUES(?,?,?,?)", (owner, 1, digest(raw), raw))


def publish(db, owner, expected, notes):
    # The input CAS and operation replay were checked by Jobs in this same
    # transaction. Re-run an overlapping append against the new note set.
    if revision(db, owner) != expected:
        raise ConcurrentQuery()
    db.execute("INSERT OR REPLACE INTO task_records VALUES(?,?,?,?)",
               (owner, expected + 1, digest(notes), notes))
    return expected + 1
