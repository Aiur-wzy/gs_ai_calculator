"""Compact diagnostics for the authored rotation. No inference of game rules."""
from __future__ import annotations

import math
from collections import Counter, deque

_SKILLS = {"action.elemental_skill", "action.elemental_burst"}


def _id(value):
    return value if isinstance(value, str) and 0 < len(value) <= 128 else None


def _rows(model, field):
    rows = model.get(field)
    return (row for row in (rows if isinstance(rows, list) else ()) if isinstance(row, dict))


def _finite(value):
    return type(value) in (int, float) and 0 <= value < 2**53 and math.isfinite(value)


def action_inputs(plan):
    """Count missing literal fields even if a patch has only changed the status."""
    model = plan.get("rotation_model")
    if not isinstance(model, dict):
        return None
    abilities = {_id(a.get("id")): a for a in _rows(model, "abilities")}
    missing, examples = Counter(), {}
    no_cooldown = Counter()
    for action in _rows(model, "actions"):
        aid = _id(action.get("id"))
        ab = _id(action.get("ability_id"))
        if not aid or not ab or ab not in abilities:
            continue
        ability = abilities[ab]
        fields = []
        if action.get("occupation_end") is None:
            fields.append("occupation")
        # A native action can omit this member and inherit occupation_end.
        # Explicit null in a prepared draft is an unresolved time.
        if "switch_allowed_at" in action and action["switch_allowed_at"] is None:
            fields.append("switch_after")
        if action.get("status") == "pending" and not fields:
            fields.append("timing_source")
        if ability.get("status") == "pending":
            # Nulls in prepared, pending rows are placeholders. A model must
            # explicitly choose a value (or null) for every unresolved item.
            fields.extend(k for k in ("cooldown", "energy") if ability.get(k) is None)
            if ability.get("cooldown") is not None and ability.get("energy") is not None:
                fields.append("ability_source")
        elif _id(ability.get("action_type_id")) in _SKILLS and ability.get("cooldown") is None:
            no_cooldown[ability["action_type_id"]] += 1
        for field in fields:
            missing[field] += 1
            examples.setdefault(field, aid)
    if not missing and not no_cooldown:
        return None
    hints = []
    if missing["switch_after"]:
        hints.append('可切人时点按相对起手秒数填 switch_after。确认在动作结束时切人可写 "occupation_end"。')
    if missing["cooldown"] or missing["energy"]:
        hints.append("用 fill 的 request.actions 按组声明 cooldown 和 energy，不适用的项须明确写 null。")
    return {"basis": "authored_actions", "missing": dict(missing), "example_ids": examples,
            "skill_actions_without_declared_cooldown": dict(no_cooldown),
            "scope": "按动作统计。未声明冷却不代表可连续施放。仅改状态不能补时点和依据。" + "".join(hints)}


def _gap_row(check):
    if not isinstance(check, dict) or not isinstance(check.get("event_log"), list):
        return None
    if not isinstance(check.get("energy_check"), dict) or check["energy_check"].get("status") != "failed":
        return None
    row = next((r for r in _rows(check, "event_log") if r.get("status") == "failed"), None)
    if (not row or row.get("type") not in ("energy_spend", "action")
            or not _id(row.get("character")) or not _id(row.get("id"))
            or not all(_finite(row.get(k)) for k in ("t", "before", "deficit", "required"))
            or row["deficit"] <= 0):
        return None
    if any(i.get("code") == "insufficient_energy" and i.get("event_id") == row["id"]
           and i.get("cycle") == row.get("cycle") for i in _rows(check, "issues")):
        return row
    return None


def shortfall_window(check):
    """Project engine receipts since the debtor's last spend in execution order.

    A credit after the debit, even on the same frame, cannot fund this debit.
    The caller controls whether this is a formal preflight or a pending ledger.
    """
    failure = _gap_row(check)
    if not failure:
        return None
    actor = failure["character"]
    previous, next_credit = None, None
    credits = deque(maxlen=6)
    credit_count = 0
    passed_failure = False
    for row in _rows(check, "event_log"):
        if row is failure:
            passed_failure = True
            continue
        kind, when = row.get("type"), row.get("t")
        if passed_failure:
            if (kind == "energy_credit" and row.get("status") == "not_verified"
                    and _finite(when) and when >= failure["t"]):
                next_credit = {"id": _id(row.get("id")), "t": when,
                               "delay": round(when - failure["t"], 9), "status": "not_verified"}
                break
            continue
        if row.get("status") != "passed" or not _finite(when):
            continue
        if row.get("character") == actor:
            spent = row.get("energy_admission") if kind == "action" else None
            if kind == "energy_spend" and not row.get("committed_at_action_start"):
                spent = row
            if isinstance(spent, dict) and _finite(spent.get("amount")) and spent["amount"] > 0:
                previous = {"id": _id(row.get("id")), "t": when}
                credits.clear()
                credit_count = 0
                continue
        if kind not in ("energy_credit", "energy_direct"):
            continue
        for part in _rows(row, "energy"):
            if part.get("character") != actor or not all(_finite(part.get(k)) for k in ("gain", "after")):
                continue
            credit = {"id": _id(row.get("id")), "t": when, "type": kind, "gain": part["gain"],
                      "after": part["after"], "frontline": _id(row.get("frontline"))}
            if kind == "energy_credit":
                credit.update(spawn_id=_id(row.get("spawn_id")), element=_id(row.get("element")))
            if _finite(part.get("overflow")) and part["overflow"] > 0:
                credit["overflow"] = part["overflow"]
            credits.append(credit)
            credit_count += 1
    return {"character": actor, "failure_id": failure["id"], "t": failure["t"],
            "cycle": failure.get("cycle"), "before": failure["before"], "required": failure["required"],
            "amount": failure.get("amount"), "deficit": failure["deficit"],
            "previous_spend": previous, "credits": list(credits), "omitted": credit_count - len(credits),
            "next_unverified_credit": next_credit,
            "scope": "按引擎顺序列该角色上次扣能后的最后六笔到账。后续首笔粒子仅为待核时点，不计入余额，不保证延后即可开大。"}
