"""Owner-driven navigation and file operations. No path or write authority in the model API."""
import base64
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import time
from uuid import uuid4

from genshin_app.equipment.files import json_bytes, native_input
from genshin_app.output_policy import publish_ordinary_files, worker_output_scope
from .domain_state import workspace
from .editor import digest as file_sha
from .editor_files import identity_for
from .jobs import digest
from .protocol import fields, identifier, integer, WorkerError

LABELS = {"save_current":"保存这份候选的输入", "save_as":"另存候选输入",
          "export_result":"保存完整计算包", "export_candidate_input_draft":"导出候选草稿",
          "open_document":"自行选择文件打开", "navigate_whiteboard":"打开白板副本",
          "navigate_rotation":"打开计算模型副本", "navigate_result":"打开历史报告"}
SAVE = {"save_current","save_as","export_result","export_candidate_input_draft"}
REPORT = {"export_result","navigate_result"}


def setup(db):
    db.execute("""CREATE TABLE IF NOT EXISTS user_actions(
        ticket TEXT PRIMARY KEY,owner TEXT,operation TEXT,intent TEXT,action TEXT,revision INTEGER,
        run TEXT,state TEXT,sha TEXT,suffix TEXT,created INTEGER,destination TEXT,UNIQUE(owner,operation))""")


def status(row):
    return {"ticket":row["ticket"], "action":row["action"], "revision":row["revision"],
            "run_id":row["run"], "state":row["state"], "file_verified":row["state"]=="saved",
            "navigation_verified":row["state"]=="opened"}


def _get(db,ticket,owner=None):
    row=db.execute("SELECT * FROM user_actions WHERE ticket=?",(ticket,)).fetchone()
    if not row or owner is not None and row["owner"]!=owner:
        raise WorkerError("request_missing","当前对话找不到这项操作。")
    return row


def _input(jobs,owner,action,revision,run):
    if action=="open_document":
        return None,None
    if action in REPORT:
        path,entry=jobs.artifact(owner,run,"calculated")
        raw=path.read_bytes()
        if digest(raw)!=entry["sha256"]:
            raise WorkerError("artifact_changed","计算包校验未通过。")
        return raw,".calculated.json"
    source=jobs.candidate(owner)
    if source["revision"]!=revision or not source["plan"]:
        raise WorkerError("stale_revision","请先读取当前候选修订。")
    value=source["plan"]
    if action=="export_candidate_input_draft":
        from genshin_app.agent_chat.candidate_input_draft_store import CandidateInputDraftStore
        with workspace(jobs,owner,revision,value) as session, TemporaryDirectory(dir=jobs.root) as tmp:
            store=CandidateInputDraftStore(session,lambda:identity_for(jobs.database))
            path=Path(tmp)/"input.gencdraft.json"
            store.publish(store.capture(),path)
            return path.read_bytes(),".gencdraft.json"
    if action=="navigate_whiteboard" and value.get("kind")!="genshin-whiteboard":
        value=value.get("extensions",{}).get("whiteboard_handoff",{}).get("board") or {}
    board=value.get("kind")=="genshin-whiteboard"
    if action=="navigate_whiteboard" and not board or action=="navigate_rotation" and board:
        raise WorkerError("document_kind","当前输入没有对应页面所需的数据。请先准备计算模型，或选择已有白板。")
    if board:
        from genshin_app.whiteboard import validate_whiteboard
        validate_whiteboard(value)
    else:
        value=native_input(value)
    return json.dumps(value,ensure_ascii=False,indent=2,allow_nan=False).encode(),(".whiteboard.json" if board else ".plan.json")


def ask(jobs,owner,operation,params):
    action=params.get("action")
    if action not in LABELS:
        raise ValueError("action")
    fields(params,("action",) if action=="open_document" else ("action","run_id" if action in REPORT else "revision"))
    run=identifier(params["run_id"]) if action in REPORT else None
    revision=integer(params["revision"],1,2**53-1) if "revision" in params else None
    intent=digest(json_bytes(params))
    with jobs.connection() as db:
        old=db.execute("SELECT * FROM user_actions WHERE owner=? AND operation=?",(owner,operation)).fetchone()
        if old:
            if old["intent"]!=intent:
                raise WorkerError("operation_conflict","此编号已用于其他请求。")
            return status(old)
    with jobs.database_read_scope(),worker_output_scope(jobs.database):
        raw,suffix=_input(jobs,owner,action,revision,run)
    sha=digest(raw) if raw is not None else None
    ticket=uuid4().hex
    with jobs.connection() as db:
        db.execute("BEGIN IMMEDIATE")
        if revision and db.execute("SELECT revision FROM candidates WHERE owner=?",(owner,)).fetchone()[0]!=revision:
            raise WorkerError("stale_revision","输入在准备期间变化，请重新提交。")
        if raw is not None:
            db.execute("INSERT OR IGNORE INTO domain_blobs VALUES(?,?)",(sha,raw))
        db.execute("INSERT OR IGNORE INTO user_actions VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL)",
                   (ticket,owner,operation,intent,action,revision,run,"waiting_for_user",sha,suffix,int(time.time())))
        row=db.execute("SELECT * FROM user_actions WHERE owner=? AND operation=?",(owner,operation)).fetchone()
        if row["intent"]!=intent:
            raise WorkerError("operation_conflict","此编号已用于其他请求。")
        return {**status(row),"next":"请用户到原神拉表 → 方案审核 → 文件和页面操作处理。用票号查实际结果。"}


def pending(jobs):
    with jobs.connection() as db:
        rows=db.execute("SELECT * FROM user_actions WHERE state IN ('waiting_for_user','writing','unknown') ORDER BY created")
        return [{**status(r),"label":LABELS[r["action"]],"session":r["owner"],"suffix":r["suffix"],
                 "save":r["action"] in SAVE,"sha":r["sha"]} for r in rows]


def perform(jobs,params):
    fields(params,("ticket","step"),("path","offset"))
    # A recovery attempt cannot decide "unknown" while the original writer
    # is between the durable intent and the final read-back. The OS drops
    # this lock after a crash, so the next process can still recover.
    from genshin_db.locking import file_lock
    ticket=identifier(params["ticket"])
    lock=jobs.root/"action-locks"/(digest(ticket.encode())+".lock")
    with file_lock(lock, timeout=0):
        return _perform(jobs,params)


def _perform(jobs,params):
    ticket,step=params["ticket"],params["step"]
    with jobs.connection() as db:
        db.execute("BEGIN IMMEDIATE")
        row=_get(db,ticket)
        state,action=row["state"],row["action"]
        if state in ("writing","unknown"):
            if step=="recover":
                match=file_sha(Path(row["destination"]))==row["sha"]
                db.execute("UPDATE user_actions SET state=? WHERE ticket=?",("saved" if match else "unknown",ticket))
            elif step=="abandon" and state=="unknown":
                db.execute("UPDATE user_actions SET state='abandoned_unknown' WHERE ticket=?",(ticket,))
            return status(_get(db,ticket))
        if state!="waiting_for_user":
            return status(row)
        if step in ("declined","cancelled"):
            db.execute("UPDATE user_actions SET state=? WHERE ticket=?",(step,ticket))
            return status(_get(db,ticket))
        if row["revision"] and db.execute("SELECT revision FROM candidates WHERE owner=?",(row["owner"],)).fetchone()[0]!=row["revision"]:
            db.execute("UPDATE user_actions SET state='stale' WHERE ticket=?",(ticket,))
            return status(_get(db,ticket))
        if step=="opened" and action not in SAVE:
            db.execute("UPDATE user_actions SET state='opened' WHERE ticket=?",(ticket,))
            return status(_get(db,ticket))
        if step=="read" and action not in SAVE and action!="open_document":
            total=db.execute("SELECT length(content) FROM domain_blobs WHERE sha=?",(row["sha"],)).fetchone()[0]
            offset=integer(params["offset"],0,total)
            raw=db.execute("SELECT substr(content,?,393216) FROM domain_blobs WHERE sha=?",(offset+1,row["sha"])).fetchone()[0]
            end=offset+len(raw)
            return {"bytes":total,"offset":offset,"next_offset":end if end<total else None,
                    "sha256":row["sha"],"content_base64":base64.b64encode(raw).decode()}
        if step!="publish" or action not in SAVE:
            raise ValueError("step")
        path=Path(params["path"])
        if not path.is_absolute() or path.suffix.lower()!=".json":
            raise WorkerError("file_type","请选择 JSON 文件。")
        path=path.resolve()
        if path.is_relative_to(jobs.root):
            raise WorkerError("managed_path","请在插件工作目录之外保存。")
        if action=="export_candidate_input_draft" and not path.name.lower().endswith(".gencdraft.json"):
            raise WorkerError("file_type","草稿文件名需以 .gencdraft.json 结尾。")
        raw=db.execute("SELECT content FROM domain_blobs WHERE sha=?",(row["sha"],)).fetchone()[0]
        if digest(raw)!=row["sha"]:
            raise WorkerError("artifact_changed","选中内容校验失败。")
        # Never assume permission to replace a file which appeared after the
        # picker. Existing documents use the editor's own version-aware save.
        if path.exists():
            raise WorkerError("new_destination","请另选新文件名。要更新旧文件，请在编辑器打开原件核对版本。")
        db.execute("UPDATE user_actions SET state='writing',destination=? WHERE ticket=?",(str(path),ticket))
    with worker_output_scope(jobs.database):
        publish_ordinary_files([(path,raw)],jobs.database,overwrite=False,expected_shas={path:None},input_paths=[jobs.database])
    return _perform(jobs,{"ticket":ticket,"step":"recover"})
