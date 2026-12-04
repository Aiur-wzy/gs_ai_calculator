"""Private, revision-local query pages for the desktop worker.

The embedded assistant owns a long-lived CandidateSession. A plugin call only
borrows one. Save its bounded database queries, without mutating a sealed run,
approving a finding, or creating a new input revision. An assist edit takes the
pages into its normal evidence checkpoint. A whole-input edit discards them.
"""
import json
import re
from uuid import uuid4

from genshin_app.equipment.files import json_bytes

from .jobs import digest
from .protocol import WorkerError


def setup(db):
    db.execute("""CREATE TABLE IF NOT EXISTS query_pages(
        owner TEXT PRIMARY KEY, revision INTEGER NOT NULL, stamp TEXT NOT NULL,
        token TEXT NOT NULL, sha TEXT NOT NULL, content BLOB NOT NULL)""")


class ConcurrentQuery(WorkerError):
    def __init__(self):
        super().__init__("query_changed", "同时有其他资料写入。请在当前修订重试本次请求。",
                         retry="refresh_then_resubmit")


def _queries(session):
    state = session.stage_state
    return {name: [value, state["resource_stages"][name],
                   state.get("resource_descriptors", {}).get(name)]
            for name, value in session.resources.items() if re.fullmatch(r"query-[1-9][0-9]*", name)}


class QueryPages:
    def __init__(self, jobs, owner, revision, session):
        from genshin_app.agent_chat.sessions import write_owned
        from genshin_app.agent_chat.tools import MAX_RESOURCE, MAX_RESOURCES, MAX_RESOURCE_TOTAL

        self.jobs, self.owner, self.revision = jobs, owner, revision
        self.stamp = json.dumps(jobs.database_stamp)
        self.original = _queries(session)
        self.initial = dict(self.original)
        with jobs.connection() as db:
            row = db.execute("SELECT * FROM query_pages WHERE owner=?", (owner,)).fetchone()
        self.token = row["token"] if row else None
        if not row or row["revision"] != revision or row["stamp"] != self.stamp:
            return
        error = WorkerError("checkpoint_changed", "保存的查询资料已损坏。请保留原件，在新输入副本重新查询。")
        if digest(row["content"]) != row["sha"]:
            raise error
        changes = json.loads(row["content"])
        for name, (value, stage, descriptor) in changes.items():
            if not re.fullmatch(r"query-[1-9][0-9]*", name):
                raise error
            if name in session.resources:
                if session.resources[name] != value:
                    raise error
            else:
                write_owned(session.root, name + ".json", value, MAX_RESOURCE)
                session.resources[name] = value
            session.stage_state["resource_stages"][name] = stage
            if descriptor is not None:
                session.stage_state.setdefault("resource_descriptors", {})[name] = descriptor
        if (len(session.resources) > MAX_RESOURCES or
                sum(len(json_bytes(item)) for item in session.resources.values()) > MAX_RESOURCE_TOTAL):
            raise error
        self.initial.update(changes)

    def guard(self, db):
        current = db.execute("SELECT revision FROM candidates WHERE owner=?", (self.owner,)).fetchone()
        if not current or current[0] != self.revision:
            raise WorkerError("stale_revision", "候选已变化。请读取当前修订后重试。", retry="refresh_then_resubmit")
        row = db.execute("SELECT token FROM query_pages WHERE owner=?", (self.owner,)).fetchone()
        if (row[0] if row else None) != self.token:
            raise ConcurrentQuery()

    def retain(self, session):
        current = _queries(session)
        if current == self.initial:
            return
        delta = {key: value for key, value in current.items() if value != self.original.get(key)}
        raw = json_bytes(delta)
        with self.jobs.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            self.guard(db)
            db.execute("INSERT OR REPLACE INTO query_pages VALUES(?,?,?,?,?,?)",
                       (self.owner, self.revision, self.stamp, uuid4().hex, digest(raw), raw))
