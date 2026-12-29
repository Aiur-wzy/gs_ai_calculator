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


def inspect_run(jobs, owner, request, *, pilot_topics=(), locate_income=False, repair_profiles=False):
    if not isinstance(request, dict):
        raise WorkerError("invalid_diagnostic_query", "请用对象指定诊断范围。")
    query = dict(request)
    run = identifier(query.pop("run_id")) if "run_id" in query else None
    draft = jobs.candidate(owner)
    rev, sha = draft["revision"], draft["input_sha256"]
    facts = {}
    extras = {"pilot_facts": facts} if "impact" in pilot_topics else {}
    if extras and locate_income:
        extras["locate_income"] = True
    if query.get("view") == "evidence":
        # Absence of run_id deliberately requests declarations, even when a
        # newer successful result exists. Never recover a live job here.
        from .mechanism_evidence import inspect_evidence
        data, source = inspect_evidence(jobs, owner, draft, run, query)
        return _reply(data, **source)
    if query.get("view") in ("objective_draft", "objective_trials"):
        if run is not None:
            raise WorkerError("invalid_diagnostic_query", "排轴取舍和配装对照只读当前输入，请省略 run_id。")
        from .objective_read import current_objective
        reply = _reply(current_objective(jobs, owner, draft, query, **extras), source="current_input_trial",
                       revision=rev, input_sha256=sha)
        if facts:
            from .pilot_facts import attach
            return attach(reply, facts)
        return reply
    if query.get("view") == "application_review":
        from .application_review import inspect_application_review
        if run is not None:
            raise WorkerError("invalid_diagnostic_query", "附着声明只读取当前输入，不能指定历史 run_id。")
        return _reply(inspect_application_review(draft["plan"], query), source="current_input",
                      revision=rev, input_sha256=sha)
    if query.get("view") == "icd_groups":
        from .icd_groups import inspect_icd_groups
        if run is not None:
            raise WorkerError("invalid_diagnostic_query", "附着冷却分组只读取当前输入，不能指定历史 run_id。")
        return _reply(inspect_icd_groups(draft["plan"], query), source="current_input",
                      revision=rev, input_sha256=sha)
    if query.get("view") == "buff_groups":
        from .buff_corrections import inspect_buff_groups
        if run is not None:
            raise WorkerError("invalid_diagnostic_query", "增益分组只读取当前输入，不能指定历史 run_id。")
        return _reply(inspect_buff_groups(draft["plan"], query), source="current_input",
                      revision=rev, input_sha256=sha)
    if query.get("view") == "hit_groups":
        from .hit_groups import inspect_hit_groups
        if run is not None:
            raise WorkerError("invalid_diagnostic_query", "命中分组只读取当前输入，不能指定历史 run_id。")
        return _reply(inspect_hit_groups(draft["plan"], query), source="current_input",
                      revision=rev, input_sha256=sha)
    if query.get("view") in ("energy_trials", "input_trials"):
        if run is not None:
            raise WorkerError("invalid_diagnostic_query", "试算只改当前输入的副本。请核对当前版本并省略 run_id。")
        return _trial(jobs, owner, draft, query)
    if run is None:
        # Never fall back to an earlier success after a failure or an edit,
        # even when the user has reverted to the same bytes in another revision.
        with jobs.connection() as db:
            row = jobs.matching_run(db, owner, rev, sha)
        if not row:
            raise WorkerError("matching_run_required", "当前版本还没有计算记录。可以先预检，或用 gs_run 的 list 找到历史编号，"
                              "再在 request 中指定 run_id。")
        run = row[0]
    receipt = jobs.get(owner, run, repair_profiles=repair_profiles)
    same = receipt.get("input_revision") == rev and receipt["input_sha256"] == sha
    source = {"run_id": run, "state": receipt["state"], "revision": receipt.get("input_revision"),
              "input_sha256": receipt["input_sha256"], "matches_current_revision": same}
    if receipt["state"] == "failed":
        if set(query) - {"view"} or query.get("view") not in (None, "issues", "groups"):
            raise WorkerError("diagnostic_result_unavailable", "这次计算失败，没有可供筛选的报告。省略视图查看失败字段。")
        return _reply({"accepted_result": False, "error": receipt.get("error", {})},
                      source="run_failure", **source)
    if receipt["state"] != "settled":
        raise WorkerError("diagnostic_result_unavailable", "该次计算尚无可读结果。请用 gs_run 的 get 查看状态。",
                          details={"run_id": run, "state": receipt["state"]})
    if query.get("view") in ("mechanic_review", "revision_review"):
        from genshin_app.task_evidence_scope import (
            calculation_currency,
            database_snapshot,
            evidence_scope,
        )

        from .mechanic_review import inspect_mechanics
        from .progress import _characters
        from .revision_review import inspect_changes

        def current_head():
            with jobs.connection() as db:
                head = db.execute("SELECT revision,sha FROM candidates WHERE owner=?", (owner,)).fetchone()
                latest = jobs.matching_run(db, owner, rev, sha)
                return (head and head["revision"] == rev and head["sha"] == sha and latest
                        and latest["id"] == run and latest["state"] == "settled")
        if (not same or not jobs.database or (draft["plan"] or {}).get("kind") != "genshin-plan"
                or not current_head()):
            raise WorkerError("matching_run_required", "当前稿须有对应的最新实算。历史记录请按原编号查阅。")
        key, _, saved, _, _, _, calculated = jobs.reviewed_calculation(owner, run)
        # Match the run and progress readers. Immutable components may live in
        # read-only directories, while ordinary databases still need their lock.
        with jobs.database_read_scope():
            scope = evidence_scope(database_snapshot(jobs.database), database_path=jobs.database)
            if (not saved.get("result_fingerprint")
                    or saved.get("result_fingerprint") != receipt.get("receipt", {}).get("result_fingerprint")
                    or calculation_currency(calculated, draft["plan"], scope, trusted_result=True) != "current"):
                raise WorkerError("matching_run_required", "当前数据库、计算口径或输入与本次实算不一致。")
            if query["view"] == "revision_review":
                data = inspect_changes(jobs, owner, draft, run, scope, calculated, query,
                                       status=receipt.get("calculation_status"),
                                       can_accept=receipt.get("qualification", {}).get("can_accept"), **extras)
            else:
                characters, truncated = _characters(draft["plan"], jobs.database, False)
                data = inspect_mechanics(draft["plan"], calculated, [] if truncated else characters, query)
        if not current_head():
            raise WorkerError("progress_changed", "对照期间主稿或运行已变化，请刷新。")
        reply = _reply(data, source="saved_calculation", artifact_sha256=key[1], **source)
        if facts and receipt.get("calculation_status") == "complete" and receipt.get("qualification", {}).get("can_accept") is True:
            from .pilot_facts import attach
            return attach(reply, facts, run=reply, fingerprint=saved["result_fingerprint"])
        return reply
    if query.get("view") in ("hit_matches", "buff_coverage", "energy_source_trial", "energy_hit_timing",
                             "counter_window", "reaction_window"):
        from .buff_coverage import buff_coverage
        from .counter_window import counter_window
        from .energy_hits import energy_hit_timing
        from .energy_sources import source_trial
        from .hit_matches import hit_matches
        from .reaction_window import reaction_window
        key, _, saved, _, _, _, calculated = jobs.reviewed_calculation(owner, run)
        if saved.get("result_fingerprint") != receipt.get("receipt", {}).get("result_fingerprint"):
            raise WorkerError("artifact_changed", "保存的结果与运行记录不一致。")
        if query["view"] == "energy_source_trial":
            if not same or not draft.get("plan") or not receipt.get("qualification", {}).get("can_accept"):
                raise WorkerError("matching_run_required", "请先对当前修订完成一次可接纳的试算。")
            log = (calculated["result"].get("rotation_check") or {}).get("event_log")
            trial, selection = source_trial(draft["plan"], log, query)
            return {**_trial(jobs, owner, draft, trial), "reference_run_id": run,
                    "reference_artifact_sha256": key[1], "excluded": selection}
        analyze = {"hit_matches": hit_matches, "buff_coverage": buff_coverage, "counter_window": counter_window,
                   "reaction_window": reaction_window, "energy_hit_timing": energy_hit_timing}[query["view"]]
        return _reply(analyze(calculated, query), source="saved_calculation",
                      artifact_sha256=key[1], **source)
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
