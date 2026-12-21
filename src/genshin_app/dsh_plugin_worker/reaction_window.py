"""Find shared-cooldown opportunities on executed reactions, never on damage counts."""
from __future__ import annotations

from collections import Counter

from .arrangement import _time
from .protocol import WorkerError, fields, identifier, integer


def _fail(message, path=None):
    raise WorkerError("invalid_reaction_window", message, details={"writes": False, "path": path})


def _tick(value):
    return _time(value, "reaction_window", invalid=_fail)


def _read(result):
    window = result.get("damage_report_window") or {}
    trace = result.get("mechanics_trace")
    if (not isinstance(trace, list) or window.get("status") != "complete"
            or window.get("boundary") != "inclusive_time" or window.get("start") != 0):
        _fail("需要有完整截止时间和机制流水的已计算方案。")
    end = _tick(window["end"])
    counts = Counter()
    ignored = Counter()
    events = []
    for index, event in enumerate(trace):
        if event.get("type") != "elemental_reaction":
            continue
        if event.get("cycle") != 0 or event.get("status") != "executed":
            ignored["other_cycle_or_unexecuted"] += 1
            continue
        # Older ordinary reactions have no explicit commit_state.
        if event.get("commit_state", "committed") != "committed":
            ignored["uncommitted"] += 1
            continue
        t = _tick(event.get("t"))
        if t > end:
            ignored["after_cutoff"] += 1
            continue
        kind = identifier(event.get("reaction_type"))
        counts[kind] += 1
        events.append((t, index, event))
    return window["end"], counts, ignored, sorted(events)


def reaction_window(calculated, query):
    fields(query, ("view",), ("reaction_types", "cooldown", "ready_at", "trigger_owner", "target_id",
                             "offset", "limit"))
    end, counts, ignored, events = _read(calculated["result"])
    report = {"view": "reaction_window", "basis": "executed_elemental_reaction_cycle_0",
              "authority": "recorded_events_only", "acceptance_effect": "none",
              "through_seconds": end, "observed": dict(counts), "excluded": dict(ignored)}
    if set(query) == {"view"}:
        return {**report, "next": "按 observed 选择 reaction_types 数组和有依据的 cooldown 秒数，按需传 ready_at。"}
    kinds = query.get("reaction_types")
    if (not isinstance(kinds, list) or not 1 <= len(kinds) <= 32
            or len({identifier(kind) for kind in kinds}) != len(kinds)):
        _fail("请选择 1 至 32 种不重复的 reaction_types。")
    cooldown = _tick(query.get("cooldown"))
    if cooldown == 0:
        _fail("同一组共享冷却的 cooldown 必须大于零秒。")
    ready = _tick(query.get("ready_at", 0))
    offset = integer(query.get("offset", 0), 0, 1_000_000)
    limit = integer(query.get("limit", 16), 1, 40)
    filters = {key: identifier(query[key]) for key in ("trigger_owner", "target_id") if key in query}
    selected, matched = [], 0
    for t, index, event in events:
        if event["reaction_type"] not in kinds or any(event.get(k) != v for k, v in filters.items()):
            continue
        matched += 1
        if t < ready:
            continue
        selected.append({"trace_index": index, **{key: event[key] for key in (
            "t", "reaction_type", "trigger_owner", "target_id", "action_id", "event_id") if key in event}})
        ready = t + cooldown
    if offset > len(selected):
        _fail("offset 超出候选时点，请从第一页核实。")
    return {**report, "authority": "assumed_shared_cooldown_only", "game_facts_verified": False,
            "matched": matched, "not_observed": [kind for kind in kinds if kind not in counts],
            "cooldown": query["cooldown"], "ready_at": query.get("ready_at", 0), "filters": filters,
            "opportunities": len(selected), "items": selected[offset:offset + limit],
            "next_offset": offset + limit if offset + limit < len(selected) else None,
            "scope": "同一冷却从 ready_at 后的首笔匹配反应开始，同刻按流水只取首笔。非伤害或附着计数。"
                     "未核实距离、目标、概率、飞行与接球，也未产生能量。改动反应、动作或附着后须重新计算核对。"}
