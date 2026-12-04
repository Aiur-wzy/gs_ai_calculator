"""Select a recorded run before diagnosis. A plan alone contains no execution evidence."""
from __future__ import annotations

import hashlib
import json

from .jobs import bounded_bytes
from .protocol import WorkerError, identifier


def _reply(data, **source):
    return {**source, "writes": False, "result": {"code": 0, "data": data}}


def _trial(jobs, owner, draft, query):
    from genshin_app.calculation_assistance import diagnose_assistance
    from .domain_state import workspace
    if draft["plan"] is None or draft["plan"].get("kind") != "genshin-plan":
        raise WorkerError("candidate_empty", "请先准备可计算的原生方案，再对当前输入试算。")
    if jobs.database is None:
        raise WorkerError("database_required", "试算需要可用的数据库。")
    with jobs.database_read_scope(), workspace(jobs, owner, draft["revision"]) as session:
        intent = (getattr(session, "stage_state", None) or {}).get("energy_intent")
        data = diagnose_assistance(None, query, plan=draft["plan"], db_path=jobs.database,
                                   candidate_session=session, energy_intent=intent)
    return _reply(data, source="current_input_trial", revision=draft["revision"],
                  input_sha256=draft["input_sha256"])


def inspect_run(jobs, owner, request):
    if not isinstance(request, dict):
        raise WorkerError("invalid_diagnostic_query", "请用对象指定诊断范围。")
    query = dict(request)
    run = identifier(query.pop("run_id")) if "run_id" in query else None
    draft = jobs.candidate(owner)
    rev, sha = draft["revision"], draft["input_sha256"]
    if query.get("view") in ("energy_trials", "input_trials"):
        if run is not None:
            raise WorkerError("invalid_diagnostic_query", "试算只改当前输入的副本。请核对当前版本并省略 run_id。")
        return _trial(jobs, owner, draft, query)
    if run is None:
        # Never fall back to an earlier success after a failure or an edit,
        # even when the user has reverted to the same bytes in another revision.
        with jobs.connection() as db:
            row = db.execute("SELECT id FROM runs WHERE owner=? AND intent=? AND sha=? ORDER BY rowid DESC LIMIT 1",
                             (owner, f"candidate:{rev}:{sha}", sha)).fetchone()
        if not row:
            raise WorkerError("matching_run_required", "当前版本还没有计算记录。可以先预检，或用 gs_run 的 list 找到历史编号，"
                              "再在 request 中指定 run_id。")
        run = row[0]
    receipt = jobs.get(owner, run)
    same = receipt.get("input_revision") == rev and receipt["input_sha256"] == sha
    source = dict(run_id=run, state=receipt["state"], revision=receipt.get("input_revision"),
                  input_sha256=receipt["input_sha256"], matches_current_revision=same)
    if receipt["state"] == "failed":
        if set(query) - {"view"} or query.get("view") not in (None, "issues", "groups"):
            raise WorkerError("diagnostic_result_unavailable", "这次计算失败，没有可供筛选的报告。省略视图查看失败字段。")
        return _reply({"accepted_result": False, "error": receipt.get("error", {})},
                      source="run_failure", **source)
    if receipt["state"] != "settled":
        raise WorkerError("diagnostic_result_unavailable", "该次计算尚无可读结果。请用 gs_run 的 get 查看状态。",
                          details={"run_id": run, "state": receipt["state"]})
    path, entry = jobs.artifact(owner, run, "calculated")
    try:
        raw = bounded_bytes(path, entry["bytes"])
    except OSError as exc:
        raise WorkerError("artifact_unavailable", "无法读取这次计算的完整文件。请检查保存目录或重新计算。") from exc
    if hashlib.sha256(raw).hexdigest() != entry["sha256"]:
        raise WorkerError("artifact_changed", "已保存结果发生变化，不能作为本次诊断依据。")
    value = json.loads(raw)
    if query.get("view") == "assistance":
        from genshin_app.calculation_assistance import diagnose_assistance
        with jobs.connection() as db:
            original = db.execute("SELECT input FROM runs WHERE id=? AND owner=?", (run, owner)).fetchone()
        if not original or hashlib.sha256(original[0]).hexdigest() != receipt["input_sha256"]:
            raise WorkerError("artifact_changed", "本次计算的原始输入与记录不符。")
        data = diagnose_assistance(value, query, plan=json.loads(original[0]))
    else:
        from genshin_app.calculation_diagnostics import inspect_calculation_diagnostics
        data = inspect_calculation_diagnostics(value, query)
    return _reply(data, source="saved_calculation", artifact_sha256=entry["sha256"], **source)
