"""Show ratio-versus-factor mistakes without rejecting intentional debuffs."""
from __future__ import annotations

import math
from collections import defaultdict

from genshin_engine.constants import ENEMY_ZONES, MULTIPLICATIVE_ZONES

_FACTORS = {"base_mult": ("classic", "base_mult"), "lunar_mult": ("lunar", "big_mult"),
            "stellar_mult": ("stellar", "big_mult")}


def _short(value):
    return value if isinstance(value, str) and len(value) <= 128 else None


def _valid(value):
    return type(value) in (int, float) and abs(value) < 2**53 and math.isfinite(value)


def enemy_reductions(template):
    """Report authored signed reductions, including intentional enemy advantages.

    Only these engine zones consume positive values as reductions. In
    particular, raw resistance deltas and enemy base stats are not reductions.
    """
    buffs = template.get("buffs") if isinstance(template, dict) else None
    counts, samples = {}, []
    for i, buff in enumerate(buffs if isinstance(buffs, list) else ()):
        effects = buff.get("effects") if isinstance(buff, dict) else None
        for j, effect in enumerate(effects if isinstance(effects, list) else ()):
            if not isinstance(effect, dict):
                continue
            zone, value = effect.get("zone"), effect.get("value")
            if zone not in ENEMY_ZONES or not _valid(value) or value >= 0:
                continue
            counts[zone] = counts.get(zone, 0) + 1
            if len(samples) < 6:
                samples.append({"path": f"/manual_template/buffs/{i}/effects/{j}/value",
                                "zone": zone, "value": value, "stat": _short(effect.get("stat")),
                                "buff_id": _short(buff.get("id")), "effect_id": _short(effect.get("id"))})
    if not counts:
        return None
    count = sum(counts.values())
    return {"negative_count": count, "by_zone": counts, "samples": samples, "omitted": count - len(samples),
            "acceptance_effect": "none", "basis": "manual_declarations",
            "scope": "减抗、减防、无视防御填正的减幅。res_shred=-0.2 表示加抗 20 个百分点。"
                     "核实原意和受益目标。有意提高敌方抗性时可保留。此处只核对声明，未判断覆盖。"}


def declared_factors(template):
    """Count manual declarations once per effect. Duration and stacking are not evaluated."""
    buffs = template.get("buffs") if isinstance(template, dict) else None
    groups = {}
    for buff in buffs if isinstance(buffs, list) else ():
        effects = buff.get("effects") if isinstance(buff, dict) else None
        for effect in effects if isinstance(effects, list) else ():
            if not isinstance(effect, dict) or effect.get("zone") not in MULTIPLICATIVE_ZONES:
                continue
            zone, factor = effect["zone"], effect.get("value")
            if not _valid(factor) or zone not in _FACTORS:
                continue
            idx = zone, factor, _short(buff.get("scope")), _short(buff.get("target"))
            if idx not in groups:
                groups[idx] = {"zone": zone, "formula": _FACTORS[zone][0], "factor": factor,
                               "below_one": factor < 1, "scope": idx[2], "target": idx[3],
                               "first_buff_id": _short(buff.get("id")), "count": 0}
            groups[idx]["count"] += 1
    if not groups:
        return None
    return {"groups": sorted(groups.values(), key=lambda g: g["factor"])[:12],
            "total_groups": len(groups), "below_one": sum(g["count"] for g in groups.values() if g["below_one"]),
            "meaning": "这是整倍乘算。0.5 表示将该部分乘至一半。独立提高 50% 才写 1.5。"
                       "加算比例用对应加算区。核对适用公式、目标和时段。frontline 随切人改变。"}


def executed_factors(hits):
    """Use the exact result rows. Do not infer the effect of removing a buff."""
    groups = defaultdict(list)
    columns = dict(_FACTORS.values())
    for hit in hits:
        system = _short(hit.get("damage_system"))
        column = columns.get(system)
        zones = hit.get("zones")
        if not column or not isinstance(zones, dict):
            continue
        value = zones.get(column)
        if _valid(value):
            groups[_short(hit.get("character")), system].append(value)
    values = []
    comparisons = []
    for (actor, system), factors in groups.items():
        values.append({"character": actor, "damage_system": system, "column": columns[system],
                       "min": min(factors), "max": max(factors), "rows": len(factors),
                       "below_one": sum(f < 1 for f in factors)})
        if not actor or system == "classic" or any(f != 1 for f in factors):
            continue
        classic = groups.get((actor, "classic"), ())
        boosted = sum(f > 1 for f in classic)
        if boosted:
            comparisons.append({"character": actor, "classic_boosted_rows": boosted,
                                "damage_system": system, "unit_factor_rows": len(factors)})
    return {"groups": sorted(values, key=lambda g: g["min"])[:12], "total_groups": len(values),
            "classic_only_boosts": comparisons[:8],
            "meaning": "报告逐行实际乘数，按伤害体系和角色汇总。小于 1 时核对是否意在压低该乘区。"}
