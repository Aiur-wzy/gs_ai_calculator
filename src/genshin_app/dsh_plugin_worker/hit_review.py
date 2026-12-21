"""Separate declared contacts, actual misses and same-tick order collisions."""
from __future__ import annotations

from collections import Counter
from decimal import InvalidOperation

from genshin_engine.mechanics_validation import _tick


def _rows(model, key):
    values = model.get(key)
    if isinstance(values, list):
        yield from ((i, row) for i, row in enumerate(values) if isinstance(row, dict))


def order_review(model):
    """Bounded hints for explicit event positions. The execution engine handles expansion."""
    if not isinstance(model, dict):
        return None
    seen, collisions = {}, []
    count = 0
    for key in ("application_events", "condition_events", "target_status_events", "special_reaction_events"):
        for i, row in _rows(model, key):
            t, order = row.get("t"), row.get("order")
            if type(t) not in (int, float) or type(order) is not int:
                continue
            try:
                position = (_tick(t), order)
            except (ValueError, InvalidOperation, OverflowError):
                continue
            path = f"/mechanics_model/{key}/{i}/order"
            if position not in seen:
                seen[position] = path
                continue
            count += 1
            if len(collisions) < 8:
                collisions.append({"t": t, "order": order, "paths": [seen[position], path]})
    if count:
        return {"collisions": count, "samples": collisions, "acceptance_effect": "none",
                "scope": "仅对照已声明时点的附着、条件、目标状态和特殊反应事件。按实际先后顺序区分 order。"
                         "仍须计算核对动作展开、同刻其他事件和最终执行。"}


def unlanded_review(model):
    """A non-applying profile with landed=false still suppresses the hit itself."""
    if not isinstance(model, dict):
        return None
    elemental = model.get("elemental_model")
    if not isinstance(elemental, dict):
        return None
    non_applying = {p["id"] for _, p in _rows(elemental, "profiles")
                    if p.get("application") == "none" and isinstance(p.get("id"), str)}
    count, samples = 0, []
    for key in ("hit_events", "hit_patterns"):
        for i, hit in _rows(model, key):
            app = hit.get("application")
            if (not isinstance(app, dict) or app.get("landed") is not False
                    or not isinstance(app.get("profile_id"), str) or app["profile_id"] not in non_applying):
                continue
            offsets = hit.get("offsets") if key == "hit_patterns" else [0]
            if not isinstance(offsets, list) or not offsets:
                continue
            count += len(offsets)
            if len(samples) < 8:
                samples.append({"path": f"/mechanics_model/{key}/{i}/application/landed", "count": len(offsets)})
    if count:
        return {"declared_attempts": count, "samples": samples, "acceptance_effect": "none",
                "scope": "无附着档案且未命中的声明次数。命中但不挂元素应使用 none 档案和 landed=true。"
                         "有意落空可保留 false。实际次数查执行记录。"}


def missed_hits(log):
    if not isinstance(log, list):
        return None
    missed = Counter()
    for row in log:
        if (isinstance(row, dict) and row.get("type") == "mechanics_hit" and row.get("status") == "missed"
                and row.get("source_cycle", row.get("cycle")) == 0):
            actor = row.get("action_id")
            missed[actor if isinstance(actor, str) and len(actor) <= 128 else None] += 1
    return {"source_cycle": 0, "missed": sum(missed.values()), "distinct_actions": len(missed) - int(None in missed),
            "unmapped": missed[None], "samples": [{"action_id": aid, "count": n}
                                                   for aid, n in missed.most_common(6) if aid is not None]}
