"""Retain App-owned evidence with exactly the candidate revision which produced it.

One SQLite commit publishes the input, operation receipt and immutable file
references. The App reads its own validated checkpoint format in a private
scratch directory. No scratch directory is ever selected as the current head.
"""
import json
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from genshin_app.equipment.files import native_input

from .jobs import digest, input_bytes
from .protocol import WorkerError


def setup(db):
    db.executescript("""
        CREATE TABLE IF NOT EXISTS domain_blobs(sha TEXT PRIMARY KEY,content BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS domain_revisions(
            owner TEXT,revision INTEGER,session TEXT,sha TEXT,files TEXT,questions TEXT,
            PRIMARY KEY(owner,revision));
        CREATE TABLE IF NOT EXISTS task_records(
            owner TEXT PRIMARY KEY,revision INTEGER NOT NULL,sha TEXT NOT NULL,content BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS run_domains(run TEXT PRIMARY KEY,owner TEXT,revision INTEGER);
        CREATE TABLE IF NOT EXISTS user_decisions(ticket TEXT PRIMARY KEY,owner TEXT,kind TEXT,
            request TEXT,question TEXT,answer TEXT,receipt TEXT,created INTEGER,expires INTEGER);
    """)


def projected(session):
    if session.candidate.get("kind") == "genshin-whiteboard":
        return session.candidate
    return native_input(session.candidate)


def stage(session):
    from genshin_app.agent_chat.native_dsh_domain_approvals import approval_cards
    session.save()
    files = {}
    root = Path(session.root)
    for path in root.rglob("*"):
        if path.is_symlink():
            raise WorkerError("storage_changed", "工作目录已变化。")
        if path.is_file() and path.suffix != ".lock":
            files[path.relative_to(root).as_posix()] = path.read_bytes()
    return session.session_id, files, approval_cards(session)


def publish(db, owner, revision, sha, staged):
    session, files, questions = staged
    manifest = {}
    for name, raw in files.items():
        key = digest(raw)
        db.execute("INSERT OR IGNORE INTO domain_blobs VALUES(?,?)", (key, raw))
        manifest[name] = key
    db.execute("INSERT INTO domain_revisions VALUES(?,?,?,?,?,?)",
               (owner, revision, session, sha, json.dumps(manifest), json.dumps(questions)))


@contextmanager
def workspace(jobs, owner, revision, document=None, *, required=False, create=True):
    from genshin_app.agent_chat.artifact_candidate import ArtifactCandidateSession
    from genshin_app.agent_chat.candidate import CandidateSession

    # CandidateSession persists its own records even for a read-only tool
    # description. Protect this worker's selected DB for the entire lifetime
    # of the temporary session, including reload, staging and faults. A frozen
    # DSH worker has neither an App install registration nor a portable root.
    from genshin_app.output_policy import worker_output_scope
    with worker_output_scope(jobs.database), TemporaryDirectory(dir=jobs.root) as tmp:
        root = Path(tmp)
        with jobs.connection() as db:
            row = db.execute("SELECT * FROM domain_revisions WHERE owner=? AND revision=?", (owner, revision)).fetchone()
            if row:
                for name, sha in json.loads(row["files"]).items():
                    path = root / name
                    if not path.resolve().is_relative_to(root) or Path(name).is_absolute():
                        raise WorkerError("storage_changed", "历史记录位置无效。")
                    blob = db.execute("SELECT content FROM domain_blobs WHERE sha=?", (sha,)).fetchone()
                    if not blob or digest(blob[0]) != sha:
                        raise WorkerError("checkpoint_changed", "该修订的依据记录不完整。请保留原件并从输入副本重新核查。")
                    path.parent.mkdir(parents=True, exist_ok=True)
                    with path.open("xb") as stream:
                        stream.write(blob[0])
        if row:
            session = CandidateSession.load(row["session"], root, jobs.database, delivery_root=root / "out")
            actual = digest(input_bytes(projected(session)))
            if actual != row["sha"] or (document is not None and actual != digest(input_bytes(document))):
                raise WorkerError("checkpoint_changed", "输入与保存的依据不一致，不能沿用确认。")
        elif required:
            raise WorkerError("checkpoint_missing", "当前修订没有可沿用的依据。")
        elif document is None or not create:
            yield None
            return
        else:
            kind = "whiteboard" if document.get("kind") == "genshin-whiteboard" else "native"
            session = ArtifactCandidateSession(str(uuid4()), root, jobs.database, kind, document, delivery_root=root / "out")
        yield session


@contextmanager
def for_run(jobs, run, raw):
    with jobs.connection() as db:
        row = db.execute("SELECT owner,revision FROM run_domains WHERE run=?", (run,)).fetchone()
    if row is None:
        yield None
        return
    with workspace(jobs, *row, json.loads(raw), required=True) as session:
        yield session
