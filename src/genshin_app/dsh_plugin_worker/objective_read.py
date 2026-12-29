"""Read-only decision aids for a current draft. Never use an archived run as input."""
from __future__ import annotations

import json
import math

from .jobs import digest, file_stamp, input_bytes
from .protocol import WorkerError, fields, identifier, integer


def _previous(jobs, owner, revision, plan, *, identity=None):
    # Compare adjacent versions of one native document only. A whiteboard
    # conversion, import, missing history or another owner is not a baseline.
    if revision < 2 or not plan.get("plan_id") or plan.get("kind") != "genshin-plan":
        return None
    with jobs.connection() as db:
        row = db.execute("SELECT sha,input FROM candidate_history WHERE owner=? AND revision=?",
                         (owner, revision - 1)).fetchone()
    if not row or not isinstance(row["input"], bytes) or digest(row["input"]) != row["sha"]:
        return None
    try:
        previous = json.loads(row["input"])
    except (ValueError, RecursionError):
        return None
    if (isinstance(previous, dict) and previous.get("plan_id") == plan["plan_id"]
            and previous.get("kind") == plan["kind"]):
        if identity is not None:
            identity.update(revision=revision - 1, input_sha256=row["sha"])
        return previous
    return None


def _number(query, key, maximum):
    if key not in query:
        return None
    value = query[key]
    if type(value) not in (int, float) or not 0 < value <= maximum or not math.isfinite(value):
        raise WorkerError("invalid_diagnostic_query", f"请将 {key} 填为 0 到 {maximum} 之间的正数。")
    return value


def _database_stamp(path):
    try:
        return file_stamp(path)
    except OSError as exc:
        raise WorkerError("database_changed", "配套资料库已不可用，请重新连接。", retry="rebind") from exc


def current_objective(jobs, owner, draft, query, *, pilot_facts=None, locate_income=False):
    if query.get("view") not in ("objective_draft", "objective_trials"):
        raise WorkerError("invalid_diagnostic_query", "请选择当前草稿检查或配装试算。")
    preview = query["view"] == "objective_draft"
    fields(query, ("view",), ("window", "input_sha256", "revision", *(("fps",) if preview else ("actor", "limit"))))
    plan, rev, sha = draft["plan"], draft["revision"], draft["input_sha256"]
    if not plan:
        raise WorkerError("candidate_empty", "请先建立本次的动作草稿。")
    if "revision" in query:
        integer(query["revision"], 1, 2**53 - 1)
    raw = input_bytes(plan)
    if query.get("input_sha256", sha) != sha or query.get("revision", rev) != rev or digest(raw) != sha:
        raise WorkerError("candidate_changed", "待比较的输入已经改变，请读取当前稿。")
    window = _number(query, "window", 86400)
    if preview:
        from .objective_draft import inspect_objective_draft
        identity = {}
        previous = _previous(jobs, owner, rev, plan, identity=identity)
        data = inspect_objective_draft(plan, window=window, fps=_number(query, "fps", 1000),
                                       previous=previous)
        if pilot_facts is not None and previous is not None:
            from .impact_evidence import capture_impact
            capture_impact(pilot_facts, draft, identity, previous, plan, locate_income=locate_income)
    else:
        from .domain_state import projected, workspace
        from .objective_trials import suggest_trials
        if plan.get("kind") != "genshin-plan":
            raise WorkerError("native_plan_required", "先用白板确定手法。准备为原生方案后才可比较词条。")
        if not jobs.database:
            raise WorkerError("database_required", "配装试算需要当前配套数据库。")
        actor = identifier(query["actor"]) if "actor" in query else None
        limit = integer(query.get("limit", 3), 1, 4)
        stamp = _database_stamp(jobs.database)
        with jobs.database_read_scope(), workspace(jobs, owner, rev) as session:
            # A legacy draft can lack a checkpoint. Do not create a new one
            # just to inspect, or borrow the energy policy of a different input.
            if session is not None and input_bytes(projected(session)) != raw:
                raise WorkerError("checkpoint_changed", "输入与该修订的依据不一致，暂不比较。")
            intent = (getattr(session, "stage_state", None) or {}).get("energy_intent")
            data = suggest_trials(plan, jobs.database, actor=actor, window=window, limit=limit, energy_intent=intent)
        # The engine may have finished on a valid snapshot whose file has
        # since been replaced. Never attach that comparison to the new data.
        if _database_stamp(jobs.database) != stamp:
            raise WorkerError("database_changed", "比较期间配套资料已变化，请重新连接。", retry="rebind")
    with jobs.connection() as db:
        cursor = db.execute("SELECT 1 FROM candidates WHERE owner=? AND revision=? AND sha=? AND input=?",
                            (owner, rev, sha, raw))
        if not cursor.fetchone():
            raise WorkerError("candidate_changed", "比较期间输入已改变，原对照已丢弃。")
    return {**data, "view": query["view"], "acceptance_effect": "none"}
