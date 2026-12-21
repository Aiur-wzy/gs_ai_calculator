"""Small restart receipts and optional research against the same candidate as the editor."""
import json

from genshin_app.external_research import (
    call_bound_research,
    ledger_for_external_task,
    reference_ids,
    research_capabilities,
)

from . import task_records
from .protocol import WorkerError, fields, integer


def summary(jobs, owner):
    # A prior completed job may belong to another revision or database.
    # Show the relationship without turning completion into acceptance.
    with jobs.connection() as db:
        db.execute("BEGIN")
        head = db.execute("SELECT revision,sha FROM candidates WHERE owner=?", (owner,)).fetchone()
        jobs_seen = db.execute(
            "SELECT id AS run_id,state,sha,sequence,intent FROM runs WHERE owner=? ORDER BY rowid DESC LIMIT 6", (owner,))
        return {"revision": head["revision"] if head else 0, "input_sha256": head["sha"] if head else None,
                "task_revision": task_records.revision(db, owner),
                "recent_runs": [{"run_id": r["run_id"], "state": r["state"], "sha": r["sha"], "sequence": r["sequence"],
                                 "same_input_bytes": bool(head and r["sha"] == head["sha"]),
                                 "matches_current_revision": bool(head and r["sha"] == head["sha"] and
                                                                  r["intent"] == f"candidate:{head['revision']}:{head['sha']}")}
                                for r in jobs_seen],
                "next": "用 read 核对输入，计算结论以 gs_run get 和结果为准。输入相同仍须核对数据库。审核、应用和文件写入分别查对应回执。"}


def research(jobs, owner, params):
    fields(params, ("request",), ("expected_revision",))
    request = params["request"]
    fields(request, ("operation",), ("offset", "limit", "body"))
    method = request["operation"]
    if method == "describe":
        info = research_capabilities()
        return {"schemas": info["schemas"], "authority": "external_only", "network_execution_verified": False,
                "instructions": "先 list。写入用 expected_revision 和 request.body。候选修订由工作台填入。换修订先 bind。采用时引用当前输入 ID 或资料 ID。记录仅供复核，不能批准资料或修改数据库。"}
    if method not in ("list", "append", "bind", "report"):
        raise ValueError("research operation")
    write = method != "list"
    fields(request, ("operation", "body") if write else ("operation",), () if write else ("offset", "limit"))
    task = task_records.task_id(owner)
    # Stable document slot survives conversion from a board to an executable
    # plan. The exact revision and input digest distinguish each physical copy.
    # Serialize only local journal changes, never external lookups.
    with jobs.connection() as db:
        if write:
            db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT revision,sha,input FROM candidates WHERE owner=?", (owner,)).fetchone()
        if not row:
            raise WorkerError("candidate_missing", "请先建立白板或方案，再为这份候选记录资料。")
        if write or "expected_revision" in params:
            expected = integer(params.get("expected_revision"), 1, 2**53-1)
            if row["revision"] != expected:
                raise WorkerError("stale_revision", "候选已更新。请核对当前输入，再决定旧资料是否适用。")
        context = {"task_id": task, "candidate_id": task, "candidate_revision": row["revision"],
                   "candidate_fingerprint": row["sha"]}
        body = request.get("body")
        if write:
            if not isinstance(body, dict):
                raise ValueError("research body")
            body = {"candidate_revision": row["revision"], **body}
        result = call_bound_research(ledger_for_external_task(jobs.root, task), context,
                                      lambda: reference_ids(json.loads(row["input"]), task), method, body,
                                      offset=integer(request.get("offset", 0), 0, 2**31-1),
                                      limit=integer(request.get("limit", 20), 1, 50))
        return {**result, "revision": row["revision"], "network_execution_verified": False}
