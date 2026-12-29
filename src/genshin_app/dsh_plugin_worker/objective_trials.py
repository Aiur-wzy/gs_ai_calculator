"""Read-only comparisons at a fixed reporting boundary on the current native input."""
from __future__ import annotations

import math
from contextvars import copy_context
from pathlib import Path
from time import monotonic

from genshin_app.calculation_qualification import ENERGY_INTENTS
from genshin_app.energy_trials import MAX_REQUEST_BYTES, trial_energy_recharge
from genshin_app.equipment.files import fingerprint, input_view, json_bytes
from genshin_app.input_editing import prepare_input_edit
from genshin_app.task_evidence_scope import (
    database_snapshot,
    evidence_scope,
    scope_verified,
)
from genshin_db import equipment_queries
from genshin_engine.damage_report_window import CONTRACT as WINDOW_CONTRACT
from genshin_engine.execution_control import (
    ExecutionCancelled,
    check_execution_cancelled,
    execution_control_scope,
)

from .objective_trials_options import alternatives

CONTRACT = "dsh-objective-trials-v1"
# One baseline plus the controls share a single cooperative budget. Leave
# time for the response and the final identity checks before the host stops.
_SECONDS = 24


def _empty(reason, message, status="skipped"):
    return {"contract": CONTRACT, "status": status, "reason": reason, "message": message,
            "candidate_effect": "none", "acceptance_effect": "none", "authority": "advisory_only",
            "tested": 0, "trials": [], "baseline": None, "best": None}


def _number(n):
    return type(n) in (int, float) and math.isfinite(n)


def _window(plan, requested):
    rotation = plan.get("rotation_model") or {}
    period = rotation.get("period")
    if not _number(period) or period <= 0 or not rotation.get("actions"):
        return None
    report = rotation.get("damage_report")
    if report is None:
        # Legacy native inputs use the explicit execution period.
        if plan["manual_template"].get("loop_duration") != period:
            return None
        end = period
    elif report.get("contract") == WINDOW_CONTRACT and report.get("mode") == "explicit":
        end = report.get("end")
    else:
        return None
    if not _number(end) or not 0 < end <= period or requested is not None and (
            not _number(requested) or requested != end):
        return None
    return end


def _score(row, cid, expected_er, end, report, intent):
    """Use only the common engine's actual, qualified execution and ledger."""
    done = row.get("calculation", {})
    qualified = row.get("energy_qualification", {})
    energy = row.get("energy", {})
    bursts = [b for b in energy.get("bursts", []) if b.get("source_cycle", 0) == 0]
    failed = next((b for b in bursts if b.get("status") == "failed"
                   and _number(b.get("deficit")) and b["deficit"] > 0), None)
    if failed:
        return {"status": "excluded", "issue": "insufficient_energy",
                "shortfall": {k: failed.get(k) for k in ("character", "action_id", "t", "before", "required", "deficit")}}
    if (row.get("status") != "tested" or done.get("execution_admission", done.get("task_admission")) != "accepted"
            or done.get("complete_input_window") is not True or done.get("required_validation") != "complete"
            or qualified.get("execution_passed") is not True or qualified.get("energy_intent") != intent
            or qualified.get("generic_engine_validation") != "passed" or qualified.get("energy_validation") != "passed"):
        return {"status": "excluded", "issue": row.get("failure", {}).get("reason", "execution_unverified")}
    actors = [a for a in energy.get("characters", []) if a["id"] == cid]
    if (len(actors) != 1 or actors[0].get("energy_recharge") != expected_er
            or energy.get("state") != "observed" or energy.get("energy_check", {}).get("opening_status") != "passed"
            or energy.get("planned_burst_count") != energy.get("observed_burst_count")
            or any(b.get("status") != "passed" for b in bursts)):
        return {"status": "excluded", "issue": "energy_unverified"}
    cutoff = energy.get("report_cutoff", {})
    if report and (cutoff.get("t") != end or cutoff.get("boundary") != "inclusive"
                   or done.get("damage_report") != "complete"):
        return {"status": "excluded", "issue": "window_changed"}
    summary = row.get("tested_damage_summary", {})
    total, dps = summary.get("total_damage"), summary.get("dps")
    if (not _number(total) or total < 0 or not _number(dps) or dps < 0
            or not math.isclose(total / end, dps, rel_tol=1e-12)):
        return {"status": "excluded", "issue": "score_unverified"}
    return {"status": "comparable", "total_damage": total, "dps": dps,
            "bursts": len(bursts), "input_fingerprint": row["input_fingerprint"]}


def _compare(plan, db_path, actor, limit, window, intent):
    if (not isinstance(plan, dict) or plan.get("kind") != "genshin-plan" or not db_path
            or actor is not None and (not isinstance(actor, str) or not actor)
            or type(limit) is not int or not 1 <= limit <= 4 or intent not in ENERGY_INTENTS):
        return _empty("input_unavailable", "当前输入或比较范围尚不明确，保留原稿。")
    end = _window(plan, window)
    if end is None:
        return _empty("window_unverified", "尚未核对固定统计截止与分母，暂不排名。")
    snapshot = database_snapshot(db_path)
    scope = evidence_scope(snapshot, database_path=db_path)
    if not snapshot or snapshot.get("state") == "missing" or not scope_verified(scope):
        return _empty("database_unverified", "无法核对当前资料与计算版本，暂不比较。")
    source = fingerprint(input_view(plan))
    selected = alternatives(plan, db_path, snapshot, actor, limit)
    if selected is None:
        return _empty("no_candidate", "没有能核对来源、原面板和五件整数分配的同预算换法，保留原稿。")
    cid, base, options = selected
    declarations = []
    details = [{"id": "baseline", **base}]
    expected = [source]
    for i, (change, ops) in enumerate(options, 1):
        check_execution_cancelled()
        item = {"id": f"exchange-{i}", "operations": ops}
        if len(json_bytes({"trials": [*declarations, item]})) > MAX_REQUEST_BYTES:
            break
        edited = prepare_input_edit(plan, {"operations": ops})
        identity = fingerprint(input_view(edited))
        if identity not in expected:
            expected.append(identity)
            details.append({"id": item["id"], **change})
            declarations.append(item)
    if not declarations:
        return _empty("no_trial", "没有适合本次小范围试算的变动，保留原稿。")
    check_execution_cancelled()
    result = trial_energy_recharge(plan, db_path, {"trials": declarations}, energy_intent=intent)
    check_execution_cancelled()
    if result.get("status") == "cancelled":
        raise ExecutionCancelled()
    rows = result.get("trials", [])
    if (scope != evidence_scope(database_snapshot(db_path), database_path=db_path)
            or fingerprint(input_view(plan)) != source or result.get("source_input_fingerprint") != source
            or result.get("energy_intent") != intent or result.get("status") != "completed"
            or result.get("not_tested_ids") or result.get("completed") != len(details)
            or len(rows) != len(details)):
        return _empty("comparison_unverified", "当前资料、原稿或试算回执无法核对，保留原稿。", "inconclusive")
    for row, info, identity in zip(rows, details, expected, strict=True):
        if row.get("id") != info["id"] or row.get("status") == "tested" and row.get("input_fingerprint") != identity:
            return _empty("trial_changed", "试算与预定输入不一致，保留原稿。", "inconclusive")
        info.update(_score(row, cid, info["energy_recharge"], end, plan["rotation_model"].get("damage_report"), intent))
    baseline, *trials = details
    response = {**_empty("baseline_unverified", "原稿执行、能量或伤害尚未核实，暂不排名。", "inconclusive"),
                "source_input_fingerprint": source, "scope_fingerprint": fingerprint(scope),
                "actor": cid, "window": end, "energy_intent": intent,
                "tested": sum(r["status"] == "tested" for r in rows[1:]), "baseline": baseline,
                "scope": "仅比本稿同口径下已核对的换法。五星满级按每件四初始、五强化核对有效词条整数分配，未验证实际掉落和档位组合。"}
    if baseline["status"] != "comparable":
        return response
    best = baseline
    for trial in trials:
        if trial["status"] == "comparable":
            trial["delta"] = trial["total_damage"] - baseline["total_damage"]
            trial["delta_dps"] = trial["dps"] - baseline["dps"]
            if trial["total_damage"] > best["total_damage"] and not math.isclose(
                    trial["total_damage"], best["total_damage"], rel_tol=1e-12):
                best = trial
        response["trials"].append({k: v for k, v in trial.items() if k not in {
            "pieces", "expected_panel", "request_fingerprint", "panel_selection_fingerprint", "counts", "input_fingerprint"}})
    if not any(t["status"] == "comparable" for t in trials):
        return {**response, "reason": "no_comparable_trial", "message": "换配后没有通过同口径核验的结果，保留原稿。"}
    improved = best is not baseline
    return {**response, "status": "compared", "best": best, "reason": "improved" if improved else "keep_baseline",
            "message": ("同预算换配后全队期望伤害更高。请核对题面与关联效果，采用后完整复算。"
                        if improved else "已核对的同预算换法没有提高全队期望伤害，保留原稿。")}


def suggest_trials(plan, db_path, *, actor=None, limit=3, window=None, energy_intent=None):
    """The caller owns the current draft and database read scope. Never publish or adopt."""
    deadline = monotonic() + _SECONDS
    outer = copy_context()

    def cancelled():
        outer.run(check_execution_cancelled)
        return monotonic() >= deadline

    try:
        with execution_control_scope(cancelled):
            if not db_path or not Path(db_path).is_file():
                return _empty("database_unverified", "没有可核实的当前资料，保留原稿。")
            # Keep the source, recomputed panels and trials on one snapshot.
            # This also reuses the ordinary session's expensive data validation.
            with equipment_queries.equipment_read_session(db_path):
                data = _compare(plan, db_path, actor, limit, window,
                                "single_window_legal" if energy_intent is None else energy_intent)
            check_execution_cancelled()
            return data
    except ExecutionCancelled:
        return _empty("timeout" if monotonic() >= deadline else "cancelled", "比较已停止，保留原稿。", "cancelled")
    except Exception:  # noqa: BLE001 - optional comparisons must not block the main run.
        return _empty("trial_unavailable", "未能核实本次词条比较，原稿不受影响。", "inconclusive")
