"""Compare recorded energy times with damage rows, without inferring a proc."""
from __future__ import annotations

from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict
from decimal import Decimal
from math import isfinite

from .energy_sources import _owners, _rows, _text
from .protocol import WorkerError, fields


def _time(value):
    return type(value) in (int, float) and 0 <= value < 2**53 and isfinite(value)


def _stamps(hits, query):
    """One timestamp may represent several damage rows or several targets."""
    counts = defaultdict(Counter)
    for hit in hits:
        if not isinstance(hit, dict) or not _time(hit.get("t")):
            continue
        owner = _text(hit.get("character"))
        if not owner or hit.get("result_weight") == 0 or hit.get("count") == 0:
            continue
        if "damage_system" in query and hit.get("damage_system") != query["damage_system"]:
            continue
        damage_types = hit.get("damage_type_ids")
        if "damage_type_id" in query and (not isinstance(damage_types, list)
                                          or query["damage_type_id"] not in damage_types):
            continue
        counts[owner][hit["t"]] += 1
    return counts


def _records(plan, log):
    model = plan.get("rotation_model") or {}
    actions = _owners(model)
    events = {}
    for event in _rows(model, "events"):
        key = _text(event.get("id"))
        if key:
            events[key] = None if key in events else event
    for row in log:
        if (not isinstance(row, dict) or row.get("status") != "passed" or not _time(row.get("t"))
                or row.get("type") not in ("energy_direct", "energy_spawn")
                or row.get("source_cycle", row.get("cycle")) != 0):
            continue
        event = events.get(_text(row.get("id")))
        if not event or event.get("type") != row["type"]:
            continue
        action = _text(event.get("action_id"))
        owner = actions.get(action) if action else None
        if owner and row.get("action_id", action) == action:
            yield row, owner, _text(event.get("source_kind")), _text(event.get("element"))


def timing_summary(plan, result):
    """Compact observation only. Skip a group if the action has no damage owner."""
    log = (result.get("rotation_check") or {}).get("event_log") or ()
    if not log:
        return None
    counts = _stamps(result.get("hits") or (), {})
    grouped = Counter()
    for row, owner, kind, _ in _records(plan, log):
        if owner in counts and (row["type"] == "energy_direct" or kind == "weapon") and row["t"] not in counts[owner]:
            grouped[owner, row["type"]] += 1
    if not grouped:
        return None
    return {"basis": "recorded_damage_times_source_cycle_0",
            "groups": [{"action_owner": a, "type": k, "without_same_time_hit": n}
                       for (a, k), n in grouped.most_common(8)],
            "groups_truncated": len(grouped) > 8,
            "scope": "关联动作角色在同一时刻未见伤害行。延迟、队友触发、按时回复等可能合理。"
                     "若来源要求命中，用 energy_hit_timing 指定触发者对照前后伤害。"}


def _opportunities(result, log, query):
    """Upper bound on a selected set of recorded impact times, not on all possible triggers."""
    actor, cd = query["trigger_character"], query["frontline_cooldown"]
    offset, limit = query.get("frontline_offset", 0), query.get("limit", 12)
    if not _time(cd) or cd <= 0 or type(offset) is not int or not 0 <= offset <= 1_000_000:
        raise WorkerError("invalid_diagnostic_query", "frontline_cooldown 须为正秒数，frontline_offset 为非负整数。")
    # At a swap boundary the execution ledger's actual hit is authoritative.
    # A nearby cast, or even another hit at the same instant, cannot replace it.
    ledger = {}
    for row in log:
        if (not isinstance(row, dict) or row.get("type") != "mechanics_hit" or row.get("status") != "passed"
                or row.get("source_cycle", row.get("cycle")) != 0 or not _time(row.get("t"))
                or not _text(row.get("id"))):
            continue
        key = row["id"], row["t"]
        ledger[key] = None if key in ledger else _text(row.get("frontline"))
    stamps = {}
    unmatched = off_field = 0
    for index, hit in enumerate(result.get("hits") or ()):
        if (not isinstance(hit, dict) or hit.get("character") != actor or not _time(hit.get("t"))
                or not _time(hit.get("expected")) or not hit["expected"]
                or hit.get("result_weight") == 0 or hit.get("count") == 0):
            continue
        if "damage_system" in query and hit.get("damage_system") != query["damage_system"]:
            continue
        types = hit.get("damage_type_ids")
        if "damage_type_id" in query and (not isinstance(types, list) or query["damage_type_id"] not in types):
            continue
        at = hit["t"]
        front = ledger.get((_text(hit.get("id")), at))
        if front is None:
            unmatched += 1
        elif front != actor:
            off_field += 1
        else:
            slot = stamps.setdefault(at, {"t": at, "hit_index": index, "rows": 0})
            slot["rows"] += 1
    # Equal separation between any two successes makes earliest-first optimal.
    # Use the same printed seconds for 0.1 + 0.2 vs. 0.3 comparisons.
    ready = Decimal(0)
    interval = Decimal(str(cd))
    selected = []
    for at in sorted(stamps):
        instant = Decimal(str(at))
        if instant >= ready:
            selected.append(stamps[at])
            ready = instant + interval
    return {"basis": "matched_frontline_hits_cycle_0", "cooldown": cd,
            "unmatched_rows": unmatched, "off_field_rows": off_field,
            "frontline_times": len(stamps), "max_separated_times": len(selected),
            "earliest": selected[offset:offset+limit],
            "next_frontline_offset": offset+limit if offset+limit < len(selected) else None,
            "scope": "仅限与首周期命中流水编号和时间都唯一对应的正伤害时点。按首击就绪、每次成功取最早一组。"
                     "未匹配行不参与。未判定暴击、触发概率、初始冷却或实际产球，不代表全轴可触发次数。"}


def energy_hit_timing(calculated, query):
    """A requested trigger character may differ from both the source action and the recipient."""
    fields(query, ("view", "action_owner", "trigger_character", "event_type"),
           ("damage_system", "damage_type_id", "source_kind", "element", "offset", "limit",
            "frontline_cooldown", "frontline_offset"))
    plan, result = calculated["plan"], calculated["result"]
    model = plan.get("rotation_model") or {}
    team = Counter(_text(c.get("id")) for c in _rows(model, "characters"))
    offset, limit = query.get("offset", 0), query.get("limit", 12)
    if (query["event_type"] not in ("energy_direct", "energy_spawn")
            or any(not _text(query[k]) or team[query[k]] != 1 for k in ("action_owner", "trigger_character"))
            or any(not _text(query[k]) for k in ("damage_system", "damage_type_id", "source_kind", "element") if k in query)
            or type(limit) is not int or not 1 <= limit <= 32 or type(offset) is not int or not 0 <= offset <= 1_000_000):
        raise WorkerError("invalid_diagnostic_query", "指定唯一的关联动作角色、触发角色、energy_direct 或 energy_spawn。"
                          "筛选项须为非空字符串。offset 为非负整数，limit 为 1 至 32。")
    amounts = _stamps(result.get("hits") or (), query)[query["trigger_character"]]
    times = sorted(amounts)
    log = (result.get("rotation_check") or {}).get("event_log") or ()
    if "frontline_offset" in query and "frontline_cooldown" not in query:
        raise WorkerError("invalid_diagnostic_query", "frontline_offset 仅与 frontline_cooldown 一起使用。")
    opportunities = _opportunities(result, log, query) if "frontline_cooldown" in query else None
    selected = sorted((row["t"], row["id"]) for row, owner, source, element in _records(plan, log)
                      if owner == query["action_owner"] and row["type"] == query["event_type"]
                      and query.get("source_kind", source) == source and query.get("element", element) == element)
    rows = []
    for instant, eid in selected[offset:offset+limit]:
        left, right = bisect_left(times, instant), bisect_right(times, instant)
        rows.append({"id": eid, "t": instant, "same_time_rows": amounts.get(instant, 0),
                     "previous_t": times[left-1] if left else None,
                     "next_t": times[right] if right < len(times) else None})
    return {"basis": "recorded_damage_times_source_cycle_0", "acceptance_effect": "none",
            "filters": {k: v for k, v in query.items() if k not in ("offset", "limit", "view", "frontline_offset")},
            **({"frontline": opportunities} if opportunities else {}),
            "damage_times": len(times), "events": len(selected),
            "without_same_time_hit": sum(t not in amounts for t, _ in selected), "rows": rows,
            "next_offset": offset+limit if offset+limit < len(selected) else None,
            "scope": "只对照已执行的首周期来源与报告内非零权重伤害时点。前后时点严格早于或晚于事件。"
                     "同刻多行可能是多目标。不能据此认定触发、暴击、附着、冷却、前后台资格或到账延迟。"}
