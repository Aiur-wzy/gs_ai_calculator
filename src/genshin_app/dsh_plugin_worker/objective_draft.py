"""Small, read-only planning hints from the currently declared timings and ledger."""
from __future__ import annotations

from genshin_engine.execution_control import ExecutionCancelled
from genshin_engine.rotation_schema import ACTION_TYPES

from .objective_draft_probe import inspect_ledger


def _time(value):
    return type(value) in (int, float) and 0 <= value <= 1e9


def _boundaries(model, window):
    report = model.get("damage_report")
    if _time(window) and window:
        return window, "requested"
    if (isinstance(report, dict) and report.get("mode") == "explicit"
            and _time(report.get("end")) and report["end"]):
        return report["end"], "report"
    axis = model.get("period", model.get("duration"))
    return (axis, "axis") if _time(axis) and axis else (None, None)


def _missed(descriptor):
    application = descriptor.get("application")
    return isinstance(application, dict) and application.get("landed") is False


def _hit_times(plan, actions):
    """Declared times with their action and explicit misses. Do not count the prototype itself."""
    hits = (plan.get("manual_template") or {}).get("hits", [])
    mechanics = plan.get("mechanics_model") or {}
    patterns = mechanics.get("hit_patterns", [])
    direct = mechanics.get("special_reaction_events", [])
    events = mechanics.get("hit_events", [])
    legacy = plan["rotation_model"].get("action_hit_links", [])
    if (len(hits) + len(patterns) + len(direct) + len(events) + len(legacy) > 4000
            or sum(len(p.get("offsets", [])) for p in patterns) > 4000):
        return
    prototypes = {p["prototype_hit_id"] for p in patterns}
    available = {h["id"] for h in hits}
    starts = {a["id"]: a["start"] for a in actions}
    links = {h["hit_id"]: h for h in legacy + events}
    for h in hits:
        if h["id"] not in prototypes and _time(h.get("t")):
            link = links.get(h["id"], {})
            yield h["t"], link.get("action_id"), _missed(link)
    for op in direct:
        if (op.get("kind") in ("direct_lunar_damage", "direct_stellar_damage") and op.get("action_id") in starts
                and _time(op.get("t"))):
            yield op["t"], op["action_id"], False
    for pattern in patterns:
        start = starts.get(pattern.get("action_id"))
        if start is not None and pattern["prototype_hit_id"] in available:
            for offset in pattern.get("offsets", []):
                if _time(offset):
                    yield round(start + offset, 6), pattern["action_id"], _missed(pattern)


def _occupation(model, ordered, timing):
    if any(not _time(a.get("occupation_end")) or a["occupation_end"] < a["start"] for a in ordered):
        return
    # Use the authored spans. Engine logs past a failed debit can have an unverified
    # suffix, which must never appear as one long free interval.
    end, gaps = ordered[0]["occupation_end"], []
    for action in ordered[1:]:
        start = action["start"]
        if start > end:
            gaps.append({"start": end, "end": start, "duration": round(start - end, 6)})
        end = max(end, action["occupation_end"])
    explained = model.get("gap_explanations", [])
    if explained:
        # Only list gaps that have no overlapping authored explanation.
        if len(explained) > 64:
            gaps = []
        else:
            gaps = [g for g in gaps if not any(
                _time(e.get("start")) and _time(e.get("end"))
                and e["start"] < g["end"] and e["end"] > g["start"] for e in explained)]
    timing["occupied_until"] = end
    timing["gaps"] = sorted(gaps, key=lambda g: -g["duration"])[:2]
    if timing.get("window"):
        timing["remaining_after_occupation"] = round(timing["window"] - end, 6)


def _timing(plan, model, whiteboard, timing, facts):
    actions = model.get("actions", [])
    if not isinstance(actions, list) or not actions:
        return
    timing["actions"] = len(actions)
    if len(actions) > 2000 or any(not isinstance(a, dict) or not _time(a.get("start")) for a in actions):
        return
    ordered = sorted(actions, key=lambda a: (a["start"], a.get("order", 0)))
    first, last = ordered[0], ordered[-1]
    timing.update(first=first["start"], last=last["start"])
    ability = last if whiteboard else next((a for a in model.get("abilities", [])
                                          if a.get("id") == last.get("ability_id")), {})
    kind = ACTION_TYPES.get(ability.get("action_type_id"), "动作")
    end = timing.get("window")
    axis = timing.get("window_source") == "axis"
    delta = "尚未声明计时边界"
    if end:
        scope = "轴末" if axis else "截止"
        remaining = round(end - last["start"], 6)
        timing["remaining_from_start"] = remaining
        delta = f"距{end}秒{scope}还有{remaining}秒" if remaining >= 0 else f"已过{end}秒{scope}{-remaining}秒"
    facts.append(f"末个{kind}在{last['start']}秒起手，{delta}。")
    if not whiteboard and all(a.get("repeat", {}).get("mode") == "once" for a in ordered):
        _occupation(model, ordered, timing)
        contacts = list(_hit_times(plan, ordered))
        hits = [(t, aid) for t, aid, missed in contacts if not missed]
        if hits:
            timing["latest_declared_hit"] = max(t for t, _ in hits)
        if any(missed and aid == last["id"] for _, aid, missed in contacts):
            facts[-1] += "末个动作有登记落空的段次，请核对必中的要求。"
        # An earlier action's lingering damage is not evidence of a missed final attack.
        bound = [t for t, aid in hits if aid == last["id"] and t >= last["start"]]
        if bound:
            hit = max(bound)
            timing["last_action_hit"] = hit
            if end:
                timing["remaining_after_hit"] = round(end - hit, 6)
            facts[-1] += f"此动作最晚登记命中在{hit}秒。"
            if end and not axis and hit <= end:
                facts[-1] += f"命中距截止{timing['remaining_after_hit']}秒，能否接招另看占用和取消。"
            if end and not axis and hit > end:
                return "核对末个动作超出截止的命中是否属于指定段次，区分后台余波。保留题面动作，先查可移的等待和取消点。"
    if end and last["start"] > end and not axis:
        return "末个起手已晚于截止，先核对它是否属于本窗要求，再从指定命中倒推起手。"
    if "occupied_until" not in timing or "last_action_hit" not in timing:
        facts[-1] += "请从指定末击倒推，另核占用和命中。"
    if timing["gaps"]:
        gap = timing["gaps"][0]
        facts.append(f"{gap['start']}到{gap['end']}秒无登记占用，先核冷却、切人和接球。")


def inspect_objective_draft(plan, *, window=None, previous=None, fps=None):
    """No writes, damage run, admission or guessed frame rate. Safe on partial drafts."""
    timing = {"actions": 0, "gaps": []}
    facts = []
    out = {"view": "objective_draft", "scope": "declared_only", "timing": timing,
           "energy": {"status": "not_checked", "spends": 0}, "facts": facts}
    if not isinstance(plan, dict):
        return out
    whiteboard = plan.get("kind") == "genshin-whiteboard"
    model = plan if whiteboard else plan.get("rotation_model")
    if not isinstance(model, dict):
        return out
    end, source = _boundaries(model, window)
    if end:
        timing.update(window=end, window_source=source)
    guidance = []
    try:
        hint = _timing(plan, model, whiteboard, timing, facts)
        if hint:
            guidance.append(hint)
    except ExecutionCancelled:
        raise
    except (ArithmeticError, AttributeError, IndexError, KeyError, TypeError, ValueError):
        pass  # An incomplete hit binding must not suppress an independent ledger check.
    if not whiteboard:
        try:
            inspect_ledger(plan, previous, end, fps, out["energy"], facts, guidance)
        except ExecutionCancelled:
            raise
        except (ArithmeticError, AttributeError, IndexError, KeyError, TypeError, ValueError):
            pass  # Drafts need not be valid native inputs yet.
    if guidance:
        out["guidance"] = "".join(guidance)
    return out
