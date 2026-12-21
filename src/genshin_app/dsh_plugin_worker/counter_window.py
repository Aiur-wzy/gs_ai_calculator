"""Read-only threshold trials for a single explicitly bounded progress window.

The saved run supplies observed casts and contacts. The caller supplies the
resource hypothesis. This does not modify execution or certify a skill unlock.
"""
from __future__ import annotations

from collections import Counter

from genshin_engine.timed_resource_window import (
    ResourceWindowPolicy,
    ResourceWindowState,
    add_quantity,
    consume_resource,
    grant_resource,
)

from .arrangement import _time
from .energy_sources import _owners
from .protocol import WorkerError, fields, identifier, integer

_LIMIT = 4096
_SECOND = 1_000_000


def _fail(message, path=None):
    raise WorkerError("invalid_counter_window", message, details={"writes": False, "path": path})


def _ticks(value):
    return _time(value, "counter_window", invalid=_fail)


def _amount(value, *, zero=False):
    if (type(value) not in (int, float) or not 0 <= value <= 1_000_000
            or value == 0 and not zero or round(value, 6) != value):
        _fail("数量须在 0 至 100 万内，至多六位小数。检查门槛和每次增加量须为正。")
    return value


def _actions(calculated):
    owners = _owners(calculated["plan"].get("rotation_model") or {})
    actions = {}
    for row in (calculated["result"].get("rotation_check") or {}).get("event_log") or []:
        if (row.get("type") != "action" or row.get("status") != "passed"
                or row.get("source_cycle", row.get("cycle")) != 0):
            continue
        key = row.get("action_id", row.get("id"))
        actor = row.get("character")
        if actor and key and owners.get(key) == actor:
            actions[key] = None if key in actions else (actor, _ticks(row["t"]))
    return actions


def _checks(query, actions, start, end, capacity):
    checks = query["checks"]
    if not isinstance(checks, list) or not 1 <= len(checks) <= 16:
        _fail("按时间顺序提供 1 至 16 个要核查的动作。")
    result = []
    last = start - 1
    for check in checks:
        fields(check, ("action_id", "required", "spend"))
        key = identifier(check["action_id"])
        action = actions.get(key)
        if not action or not last < action[1] <= end:
            _fail("检查点须是本窗口内唯一执行通过的动作，按起点严格递增。")
        required = _amount(check["required"])
        spend = _amount(check["spend"], zero=True)
        if not spend <= required <= capacity:
            _fail("消耗不可大于门槛，门槛不可超过容量。")
        last = action[1]
        result.append((last, key, required, spend))
    return result


def _hit_grants(calculated, selected, start, end):
    """Select individual observed damage components, not a proxy hit count."""
    if not isinstance(selected, list) or not 1 <= len(selected) <= 128:
        _fail("逐击试算每次须指定 1 至 128 条独立记录。")
    by_id = {}
    for index, row in enumerate(calculated["result"].get("hits") or []):
        key = row.get("id")
        by_id[key] = None if key in by_id else (index, row)
    grants = []
    for spec in selected:
        fields(spec, ("hit_id", "character", "delay", "amount"))
        found = by_id.pop(identifier(spec["hit_id"]), None)
        if not found:
            _fail("请核对本次运行中唯一的 hit_id，同一笔只能使用一次。")
        index, hit = found
        t = _ticks(hit["t"])
        if (not start <= t <= end or hit.get("character") != identifier(spec["character"])
                or hit.get("count") != 1 or hit.get("result_weight", 1) != 1):
            _fail("只接受窗口内指定角色单次、未加权的伤害行。")
        amount = _amount(spec["amount"])
        tick = t + _ticks(spec["delay"])
        if tick <= end:
            grants.append((tick, t, amount, index))
    return grants


def _grants(calculated, query, actions, start, end):
    grants = []
    sources = query.get("contacts", [])
    if not isinstance(sources, list) or len(sources) > 16 or not (sources or "periodic" in query or "hits" in query):
        _fail("至少给一种来源，最多 16 组命中条件。")
    if "periodic" in query:
        spec = query["periodic"]
        fields(spec, ("first_after", "interval", "amount"))
        first = start + _ticks(spec["first_after"])
        interval, amount = _ticks(spec["interval"]), _amount(spec["amount"])
        if not interval or first > end or (end-first)//interval >= _LIMIT:
            _fail("首笔须在窗口内，间隔须为正，单次试算至多 4096 笔。")
        grants.extend((t, t, amount, None) for t in range(first, end+1, interval))
    if "hits" in query:
        if "contacts" in query or "target_id" in query:
            _fail("逐击和附着尝试须分开核对，避免同一笔收入重复入账。")
        extra = _hit_grants(calculated, query["hits"], start, end)
        grants.extend(extra)
        if len(grants) > _LIMIT:
            _fail("单次最多核对 4096 笔，缩短窗口或拆开检查。")
        grants.sort(key=lambda row: row[0])
        return grants, {"hits": {"selected": len(query["hits"]), "after_window": len(query["hits"])-len(extra)}}
    selectors = {}
    for i, source in enumerate(sources):
        fields(source, ("character", "profile_id", "on", "amount", "delay"), ("cooldown", "once_per_action"))
        pair = identifier(source["character"]), identifier(source["profile_id"])
        if (pair in selectors or source["on"] not in ("direct_hit", "application", "reaction")
                or type(source.get("once_per_action", False)) is not bool):
            _fail("同一角色和档案只能声明一次。按 direct_hit、application 或 reaction 选择来源。")
        selectors[pair] = (i, source, _amount(source["amount"]), _ticks(source["delay"]),
                           _ticks(source.get("cooldown", 0)))
    target = identifier(query["target_id"]) if selectors and "target_id" in query else None
    if selectors and not target:
        _fail("核对命中须指定 target_id，单次只取一个目标。")
    seen, once, next_at = set(), set(), {}
    counts = [Counter() for _ in sources]
    last = -1
    for index, row in enumerate((calculated["result"].get("elemental") or {}).get("trace") or []):
        pair = row.get("character"), row.get("profile_id")
        if (pair not in selectors or row.get("type") != "elemental_application"
                or row.get("target_id") != target or row.get("status") != "executed"
                or row.get("application_attempted") is not True or row.get("cycle") != 0):
            continue
        t = _ticks(row["t"])
        if not start <= t <= end:
            continue
        action = row.get("action_id")
        origin = actions.get(action)
        event = row.get("event_id")
        if (not origin or origin[0] != pair[0] or origin[1] > t or not event or event in seen or t < last):
            _fail("命中缺少唯一可追溯的动作与事件，或时点乱序，请查原始记录。")
        last = t
        seen.add(event)
        i, source, amount, delay, cooldown = selectors[pair]
        stats = counts[i]
        stats["attempts"] += 1
        flag = {"direct_hit": "direct_hit", "application": "application_allowed",
                "reaction": "reaction_occurred"}[source["on"]]
        if row.get(flag) is not True:
            continue
        stats["matched"] += 1
        if next_at.get(pair, 0) > t or (source.get("once_per_action") and (pair, action) in once):
            stats["skipped"] += 1
            continue
        next_at[pair] = t + cooldown
        once.add((pair, action))
        if t + delay > end:
            stats["after_window"] += 1
            continue
        grants.append((t + delay, t, amount, index))
        if len(grants) > _LIMIT:
            _fail("单次最多核对 4096 笔，缩短窗口或拆开检查。")
        stats["scheduled"] += 1
    if any(not count["attempts"] for count in counts):
        _fail("指定来源在窗口内无已执行的附着尝试，请核实角色、目标、档案和时间。")
    grants.sort(key=lambda row: row[0])
    return grants, {"contacts": [dict(count) for count in counts]}


def counter_window(calculated, query):
    fields(query, ("view", "start_action", "start_offset", "duration", "capacity", "initial", "checks"),
           ("contacts", "target_id", "periodic", "hits"))
    actions = _actions(calculated)
    anchor = actions.get(identifier(query["start_action"]))
    duration = _ticks(query["duration"])
    capacity, initial = integer(query["capacity"], 1, 1_000_000), _amount(query["initial"], zero=True)
    if not anchor or not duration or initial > capacity:
        _fail("请指定唯一执行的起始动作、有效窗口和不超过容量的初始值。")
    start = anchor[1] + _ticks(query["start_offset"])
    end = start + duration
    checks = _checks(query, actions, start, end, capacity)
    grants, counts = _grants(calculated, query, actions, start, end)
    # Only grant events are fed to the shared resource kernel. No expiry,
    # regeneration or cross-window carry beyond the explicit test interval.
    policy = ResourceWindowPolicy(interval=1, lifetime=duration+1, capacity=capacity)
    state = ResourceWindowState(time=start, count=initial, expires_at=end+1 if initial else None)
    rows, cursor, overflow, previous = [], 0, 0, start
    for t, key, required, spend in checks:
        reached = previous if state.count >= required else None
        while cursor < len(grants) and grants[cursor][0] < t:
            tick, _, amount, _ = grants[cursor]
            state, records = grant_resource(state, policy, tick, amount)
            overflow += sum(r.operation == "overflow" for r in records)
            if reached is None and state.count >= required:
                reached = tick
            cursor += 1
        row = {"action_id": key, "t": t/_SECOND, "before": state.count, "required": required,
               "spend": spend, "first_ready_since_previous_check": reached/_SECOND if reached is not None else None}
        rows.append(row)
        if reached is None:
            row["shortfall"] = add_quantity(required, -state.count)
            # A hit selected at this exact instant might be a finishing hit
            # of the previous cast, or the first hit of the checked cast.
            # Expose the ambiguity instead of granting either in advance.
            ties = [tick for tick, triggered, _, index in grants[cursor:] if index is not None and triggered == t]
            if ties:
                row["excluded_equal_time_hits"] = {"count": len(ties), "earliest_credit": min(ties)/_SECOND}
            # Never borrow a hit at/after the blocked action, including the
            # action's own first hit. Future passive ticks are explicit input.
            for tick, triggered, amount, index in grants[cursor:]:
                if index is not None and triggered >= t:
                    continue
                state, _ = grant_resource(state, policy, tick, amount)
                if state.count >= required:
                    row.update(ready_if_waiting=tick/_SECOND, wait_seconds=(tick-t)/_SECOND, same_tick=tick == t)
                    if index is not None:
                        row["crossing_hit_index" if "hits" in query else "crossing_trace_index"] = index
                    break
            break
        if spend:
            state, _ = consume_resource(state, policy, t, spend)
        row["after"] = state.count
        previous = t
    return {"view": "counter_window", "authority": "assumed_trial_only", "game_facts_verified": False,
            "acceptance_effect": "none", "start": start/_SECOND, "end": end/_SECOND, "checks": rows,
            "unchecked": len(checks)-len(rows), **counts, "overflows_before_checks": overflow,
            "status": "shortfall" if "shortfall" in rows[-1] else "covered_under_assumptions",
            "scope": "只核对本窗口显式假设和选定记录，按声明的时间和数量入账。严格早于动作才计入。"
                     "同刻须核实际顺序。首个缺口后只推演此前命中的延迟到账和指定周期，后续动作须改轴复算。"}
