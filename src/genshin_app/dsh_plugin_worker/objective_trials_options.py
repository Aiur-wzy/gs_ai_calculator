"""Small, explainable exchanges of existing aggregate panel rolls."""
from __future__ import annotations

import math
import sqlite3
from copy import deepcopy
from statistics import fmean

from genshin_app.equipment.panel_provenance import provenance_of
from genshin_app.equipment.panel_reference import reference_panel
from genshin_app.equipment.roll_feasibility import SUBSTATS
from genshin_db.equipment_queries import get_codex_substat_tiers
from genshin_engine.execution_control import (
    ExecutionCancelled,
    check_execution_cancelled,
)

from .objective_draft_probe import farther_recharge_exchange
from .objective_trials_rolls import allocation
from .panel_selection import panel_guard, panel_selection_fingerprint, resolve_panel

CR = "FIGHT_PROP_CRITICAL"
CD = "FIGHT_PROP_CRITICAL_HURT"
ER = "FIGHT_PROP_CHARGE_EFFICIENCY"
_INPUT_ERRORS = (ValueError, TypeError, ArithmeticError, KeyError, AttributeError, OSError, sqlite3.Error)


def _counts(request):
    result = {}
    for row in request.get("substats", []):
        key, count = row["prop_type"], row["count"]
        if (key not in SUBSTATS or key in result or type(count) not in (int, float)
                or not 0 <= count <= 30 or not float(count).is_integer() or row["value_per_roll"] <= 0):
            return {}
        result[key] = int(count)
    return result


def _options(counts, rates, stats, has_burst, crit_room, plan, actor):
    """Order trials only. No damage score is inferred from these ratios."""
    rate, dmg = stats["crit_rate"], stats["crit_dmg"]
    others = sorted((p for p in counts if p not in (CR, CD, ER)), key=lambda p: -counts[p])
    crit = [p for p in (CR, CD) if p in rates]
    if len(crit) == 2 and min(max(0, 1 - rate), rates[CR]) * dmg < min(1, rate) * rates[CD]:
        crit.reverse()
    spend = [*crit, *others]
    if counts.get(CR) and rate + rates[CR] > 1:
        for target in (CD, *others):
            if target in rates:
                yield CR, target, 1, "暴击率接近或超过上限，比较换出一条。"
                break
    # A capped crit budget must not suppress a legal ER-to-attack comparison.
    outputs = spend if crit_room >= 1 else others
    defer_second = False
    if counts.get(ER) and outputs:
        target = outputs[0]
        yield ER, target, 1, "沿用当前接球与回能，少一条充能能否放完并提高全队伤害。"
        if has_burst and counts[ER] >= 3:
            # With a fixed rate, keep room for an independent control when
            # a wider ER point is not supported by the recorded income.
            defer_second = not plan["rotation_model"].get("energy_recharge_windows")
            try:
                farther = farther_recharge_exchange(plan, actor, counts[ER], rates[ER])
            except ExecutionCancelled:
                raise
            except _INPUT_ERRORS:
                farther = None
            if farther and (target not in (CR, CD) or farther <= crit_room or others):
                destination = target if target not in (CR, CD) or farther <= crit_room else others[0]
                yield ER, destination, farther, "按已登记的收入试探更低充能，通过本窗扣能预检后再比全队实算。"
        if counts[ER] >= 2 and not defer_second:
            yield ER, target, 2, "再少一条充能，独立核对各次施放和全队伤害。"
    if len(crit) == 2:
        yield crit[1], crit[0], 1, "保持双暴总条数，比较一次互换。"
    if defer_second:
        yield ER, outputs[0], 2, "核对少两条充能时的中间分配。"
    if ER in rates and has_burst:
        for donor in (*reversed(crit), *others):
            if counts.get(donor):
                yield donor, ER, 1, "用一条输出词条换充能，核对实际施放和队伍收益。"
                break
    if len(crit) == 2:
        yield crit[0], crit[1], 1, "反向互换双暴，核对实战增益后的收益。"
    for target in spend:
        for donor in (ER, *reversed(spend)):
            if donor != target:
                yield donor, target, 1, "保留总条数，比较两项副词条之间的一条调配。"


def _extra_rates(database, rates):
    """Only extend an existing mean-roll convention. Never replace a specified tier."""
    if all(p in rates for p in (ER, CR, CD)):
        return {}
    try:
        pool = get_codex_substat_tiers(database, 5)
        if pool["state"] != "ready":
            return {}
        means = {key: fmean(values) for key, values in pool["tiers"].items() if values}
        # Allow ordinary display rounding of the mean, but never infer a tier
        # from a custom or max-roll build.
        if any(p not in means or not math.isclose(v, means[p], rel_tol=.003) for p, v in rates.items()):
            return {}
        return {p: means[p] for p in (ER, CR, CD) if p not in rates and means.get(p, 0) > 0}
    except ExecutionCancelled:
        raise
    except _INPUT_ERRORS:  # Optional pool absence must not prevent explicit exchanges.
        return {}


def _panel(plan, cid, raw, database, snapshot, guard):
    data = reference_panel(database, raw)
    if (data["missing_inputs"] or data["budget"]["exceeded"]
            or data["roll_feasibility"]["status"] != "bounds_passed"):
        return None
    counts = _counts(raw)
    if not counts or not sum(counts.values()):
        return None
    witness = allocation(raw["artifacts"], counts)
    if witness is None:
        return None
    choice = {"request": raw, "request_fingerprint": data["request_fingerprint"],
              "panel_selection_fingerprint": panel_selection_fingerprint(database, data, snapshot=snapshot)}
    stats, provenance, _ = resolve_panel(plan, {"id": cid, "panel_reference": choice, "expected_panel": guard}, database)
    info = {"counts": counts, "pieces": witness, "request_fingerprint": choice["request_fingerprint"],
            "panel_selection_fingerprint": choice["panel_selection_fingerprint"], "expected_panel": guard,
            **{key: stats[key] for key in ("energy_recharge", "crit_rate", "crit_dmg")}}
    return info, stats, provenance


def _for_actor(plan, database, snapshot, actor, limit):
    cid = actor["id"]
    provenance = provenance_of(plan["equipment_inputs"].get(cid, {}))
    raw = provenance.get("reference_request")
    if (provenance.get("origin") != "agent_constructed" or provenance.get("entered_by") != "agent"
            or not isinstance(raw, dict) or not raw.get("substats")):
        return None
    rotation = plan["rotation_model"]
    [row] = [r for r in rotation["characters"] if r["id"] == cid]
    guard = panel_guard(plan, actor, row)
    original = _panel(plan, cid, raw, database, snapshot, guard)
    if not original:
        return None
    base, stats, _ = original
    if stats != actor["stats"] or stats["energy_recharge"] != row.get("energy_recharge"):
        return None
    counts = base["counts"]
    rates = {r["prop_type"]: r["value_per_roll"] for r in raw["substats"]}
    rates.update(_extra_rates(database, rates))
    has_burst = any(a["character"] == cid and a["action_type_id"] == "action.elemental_burst"
                    for a in rotation.get("abilities", []))
    # Keep the original total, even if the budget allows more. Without an
    # explicit crit cap, do not silently grow the allocation to crit stats.
    crit_used = counts.get(CR, 0) + counts.get(CD, 0)
    crit_room = raw.get("budget", {}).get("crit_total", crit_used) - crit_used
    seen, candidates = set(), []
    for donor, target, n, why in _options(counts, rates, stats, has_burst, crit_room, plan, cid):
        check_execution_cancelled()
        if counts.get(donor, 0) < n or (donor, target, n) in seen:
            continue
        if len(seen) >= 16:
            break
        seen.add((donor, target, n))
        if target in (CR, CD) and donor not in (CR, CD) and n > crit_room:
            continue
        changed = deepcopy(raw)
        rows = {s["prop_type"]: s for s in changed["substats"]}
        rows[donor]["count"] -= n
        extra = {}
        if target not in rows:
            added = {"prop_type": target, "count": n, "value_per_roll": rates[target],
                     "source": "五星图鉴副词条等权平均，按当前配装的均值口径试算。"}
            changed["substats"].append(added)
            extra["add_substat"] = added
        else:
            rows[target]["count"] += n
        checked = _panel(plan, cid, changed, database, snapshot, guard)
        if not checked:
            continue
        info, panel, source = checked
        if panel == stats or sum(info["counts"].values()) != sum(counts.values()):
            continue
        # Patch the actual reference, both ER copies and the complete stats
        # together. The ordinary editor will refresh any whiteboard projection.
        escaped = cid.replace("~", "~0").replace("/", "~1")
        operations = [{"op": "replace", "path": f"/equipment_inputs/{escaped}/panel_provenance", "value": source},
                      {"op": "replace", "selector": {"collection": "/manual_template/characters", "id": cid},
                       "path": "/stats", "value": panel},
                      {"op": "replace", "selector": {"collection": "/rotation_model/characters", "id": cid},
                       "path": "/energy_recharge", "value": panel["energy_recharge"]}]
        candidates.append(({**info, "from_prop": donor, "to_prop": target, "rolls": n, "reason": why, **extra}, operations))
        if len(candidates) == limit:
            break
    if candidates:
        return cid, base, candidates
    return None


def alternatives(plan, database, snapshot, actor, limit):
    team = plan["manual_template"]["characters"]
    if not 1 <= len(team) <= 4:
        return None

    def priority(a):
        req = provenance_of(plan["equipment_inputs"].get(a["id"], {})).get("reference_request")
        if not isinstance(req, dict) or not isinstance(req.get("substats"), list):
            return 0
        props = {r.get("prop_type") for r in req["substats"] if isinstance(r, dict) and r.get("count")}
        rate = a.get("stats", {}).get("crit_rate")
        return 3 if CR in props and type(rate) in (int, float) and rate >= 1 else 2 if ER in props else 1

    for character in sorted(team, key=priority, reverse=True):
        if actor is not None and character["id"] != actor:
            continue
        check_execution_cancelled()
        try:
            result = _for_actor(plan, database, snapshot, character, limit)
        except ExecutionCancelled:
            raise
        except _INPUT_ERRORS:  # Malformed optional provenance cannot enable or block other actors.
            result = None
        if result is not None:
            return result
    return None
