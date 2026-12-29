"""Advisory formula choices at edit time and actual, weighted samples at review time."""

from __future__ import annotations

import math
from collections import Counter

from genshin_engine.constants import AGGRAVATE_FACTOR, DAMAGE_SYSTEMS
from genshin_engine.core import _resolve_system_factor
from genshin_engine.execution_control import (
    ExecutionCancelled,
    check_execution_cancelled,
)

from .factor_review import _short, _valid
from .field_areas import field_area_review


def _obj(value):
    return value if isinstance(value, dict) else {}


def _rows(obj, key):
    rows = obj.get(key)
    return ((i, r) for i, r in enumerate(rows) if isinstance(r, dict)) if isinstance(rows, list) else ()


def _manual(hit, system):
    reaction = _obj(hit.get("reaction"))
    kind = _short(reaction.get("type"))
    if system == "classic":
        if hit.get("reaction") is None:
            return None, "ordinary", None, None
        if kind in AGGRAVATE_FACTOR:
            return kind, "additive", AGGRAVATE_FACTOR[kind], None
        if kind == "amplify" and _valid(reaction.get("factor")) and reaction["factor"] > 0:
            return kind, "amplify", reaction["factor"], None
        return kind, "unresolved", None, None
    layers = None
    mode = "constant"
    if not kind:
        return kind, "unresolved", None, None
    if "factor" in reaction:
        if not _valid(reaction["factor"]) or reaction["factor"] <= 0:
            return kind, "unresolved", None, None
        mode = "explicit_factor"
    elif system == "stellar" and kind == "stellar_superconduct":
        layers = reaction.get("layers", 0)
        if type(layers) is not int or not 0 <= layers < 2**53:
            return kind, "unresolved", None, None
        mode = "fixed_layers" if "layers" in reaction else "default_layers"
    try:
        # Same precedence and coefficient tables as the engine. No buff speculation.
        return kind, mode, _resolve_system_factor(hit), layers
    except (KeyError, ValueError, TypeError, OverflowError):
        return kind, "unresolved", None, None


def route_entries(plan):
    template = _obj(plan.get("manual_template"))
    for i, hit in _rows(template, "hits"):
        system = hit.get("damage_system")
        if system in DAMAGE_SYSTEMS:
            base = ("level" if system == "transformative" or system != "classic" and hit.get("reaction_base")
                    else "scaling")
            yield (system, *_manual(hit, system), base), f"/manual_template/hits/{i}", hit
    model = _obj(plan.get("mechanics_model"))
    for i, event in _rows(model, "special_reaction_events"):
        system = {"direct_stellar_damage": "stellar", "direct_lunar_damage": "lunar"}.get(_short(event.get("kind")))
        if system:
            params = _obj(_obj(event.get("ability_profile")).get("parameters"))
            yield (system, _short(params.get("reaction_type")), "dynamic", None, None, "profile"), (
                f"/mechanics_model/special_reaction_events/{i}"), event


def _routes(plan):
    for key, path, _ in route_entries(plan):
        yield key, path


def _entry(before, after):
    old = {key for key, _ in _routes(before)}
    counts, first = Counter(), {}
    for key, path in _routes(after):
        if key not in old:
            counts[key] += 1
            first.setdefault(key, path)
    if not counts:
        return {}
    model = _obj(after.get("mechanics_model"))
    special = _obj(model.get("special_reaction_model"))
    bindings = _obj(special.get("handler_bindings"))
    replacements = _obj(special.get("replacements"))
    priorities = ("default_layers", "unresolved", "dynamic", "explicit_factor", "fixed_layers", "constant")
    groups = []
    for key in sorted(counts, key=lambda k: priorities.index(k[2]) if k[2] in priorities else len(priorities))[:6]:
        system, reaction, mode, factor, layers, base = key
        item = {
            "system": system, "reaction": reaction, "mode": mode, "base": base,
            "declarations": counts[key], "first": first[key],
        }
        if system in ("stellar", "lunar") and reaction:
            item["replacement_enabled"] = _obj(replacements.get(reaction)).get("enabled") is True
            item["handler_declared"] = bool(bindings.get(reaction))
        if factor is not None:
            item["factor"] = factor
        if layers is not None:
            item["layers"] = layers
        groups.append(item)
    notes = []
    modes = {k[2] for k in counts}
    if "default_layers" in modes:
        factor = next(k[3] for k in counts if k[2] == "default_layers")
        notes.append(f"手填星超导未给 reaction.layers 或 factor，按 0 层、系数 {factor:g}。")
        if not model.get("elemental_model") and not special:
            notes.append("当前未声明元素附着模型和特殊反应模型，未建立动态建域、结算依据。")
    if any(k[0] == "stellar" and k[1] == "stellar_superconduct" and k[2] != "dynamic" for k in counts):
        notes.append("手填不读取辉域层数，factor 优先于 layers。可保留约定值，随场变化用动态直伤替换对应命中。")
    if "dynamic" in modes:
        if not special:
            notes.append("未声明特殊反应模型。")
        if not model.get("elemental_model"):
            notes.append("未声明元素附着模型。")
        if field_area_review(model):
            notes.append("部分星超导直伤区域未对应到普通附着声明，请核对区域。")
        notes.append("动态直伤由事件结算。核对处理器、触发、目标和区域，声明不证明已生效。")
    if "unresolved" in modes:
        notes.append("反应类型或系数尚不能解析，先核对该路径。")
    for system in ("stellar", "lunar"):
        if any(k[0] == system for k in counts):
            notes.append(f"未另加成时 {system}_base 加 0、{system}_mult 乘 1，常规 base_mult 不传入。")
    if any(k[0] in ("stellar", "lunar") for k in counts):
        notes.append("反应资格与额外增伤分开核对。")
    elif any(k[0] == "classic" for k in counts):
        notes.append("常规原型未另加成时 base_mult 为 1。附着与反应须看实际事件。")
    if any(k[0] == "transformative" for k in counts):
        notes.append("剧变使用等级基础值、反应系数和精通区，不读取常规暴击。")
    if not notes:
        notes.append("仅显示当前原型。核对附着和受益时点，实算后看实际乘区。")
    return {"damage_entry": {"scope": "new_formula_routes", "acceptance_effect": "none",
                             "elemental_model": bool(model.get("elemental_model")),
                             "special_model": bool(special), "groups": groups,
                             "omitted": len(counts) - len(groups), "check": "".join(notes)}}


def damage_entry(before, after):
    """Annotate new routes, including changes to a default. Never validate an edit here."""
    try:
        return _entry(_obj(before), _obj(after))
    except ExecutionCancelled:
        raise
    except (ValueError, TypeError, AttributeError, KeyError, ArithmeticError):
        return {}


def zone_candidate(execution):
    """Reuse the bounded summary, never visit the archive or the hits array."""
    check_execution_cancelled()
    examples = _obj(_obj(execution).get("damage_examples"))
    if examples.get("basis") != "saved_hit_zones" or examples.get("acceptance_effect") != "none":
        return
    rows = examples.get("examples")
    if not isinstance(rows, list) or not 1 <= len(rows) <= len(DAMAGE_SYSTEMS):
        return
    group = _obj(rows[0])
    sample = _obj(group.get("sample"))
    system, n = group.get("system"), group.get("rows")
    index = sample.get("hit_index")
    if (system not in DAMAGE_SYSTEMS or type(n) is not int or n <= 0 or sample.get("explained") is not True
            or type(index) is not int or index < 0 or not _short(sample.get("event_id"))
            or not _valid(group.get("amount")) or group["amount"] <= 0
            or _obj(execution.get("by_system")).get(system) != group["amount"]):
        return
    ranges = {}
    for key in ("base_bonus", "elevate", "base_mult", "big_mult", "system_factor", "resistance"):
        row = _obj(_obj(group.get("ranges")).get(key))
        lo, hi, value = row.get("min"), row.get("max"), _obj(sample.get("zones")).get(key)
        if (type(row.get("rows")) is int and row["rows"] == n and all(_valid(v) for v in (lo, hi, value))
                and lo <= value <= hi):
            ranges[key] = [lo, hi]
            if len(ranges) == 2:
                break
    if ranges:
        return {"state": "check", "reason": "observed_zone_range",
                "facts": {"system": system, "rows": n, "ranges": ranges, "sample_index": index}}


def damage_examples(hits, total, explanations=None):
    """Representative row for each formula, ranked by its sum, not by prototype count."""
    if not _valid(total) or total <= 0:
        return None
    groups = {}
    for i, row in enumerate(hits):
        system, amount = row.get("damage_system"), row.get("expected")
        if system not in DAMAGE_SYSTEMS or not _valid(amount) or amount < 0:
            return None
        group = groups.setdefault(system, {"rows": 0, "sum": 0, "peak": i, "ranges": {}})
        group["rows"] += 1
        group["sum"] += amount  # already includes count, result_weight and the reporting window
        if amount > hits[group["peak"]]["expected"]:
            group["peak"] = i
        for key in ("system_factor", "base_bonus", "big_mult", "base_mult", "resistance", "elevate"):
            value = _obj(row.get("zones")).get(key)
            if _valid(value):
                r = group["ranges"].setdefault(key, {"min": value, "max": value, "rows": 0})
                r.update(min=min(r["min"], value), max=max(r["max"], value), rows=r["rows"] + 1)
    if not math.isclose(sum(g["sum"] for g in groups.values()), total, rel_tol=1e-8):
        return None
    examples = []
    for system, group in sorted(groups.items(), key=lambda pair: -pair[1]["sum"]):
        if not group["sum"]:
            continue
        index = group["peak"]
        hit = hits[index]
        zones = {k: v for k, v in _obj(hit.get("zones")).items() if _valid(v)}
        if not zones or not _valid(hit.get("t")):
            continue
        event = _obj(_obj(_obj(explanations).get("events")).get(hit.get("explanation_ref")))
        explained = (bool(hit.get("id")) and event.get("event_id") == hit["id"] and
                     event.get("character") == hit.get("character") and event.get("t") == hit["t"]
                     and _obj(event.get("outcome")).get("origin") == "engine_formula")
        kinds = hit.get("damage_type_ids")
        examples.append({"system": system, "rows": group["rows"], "amount": group["sum"],
                         "ranges": group["ranges"], "sample": {
                             "hit_index": index, "event_id": _short(hit.get("id")), "explained": explained,
                             "damage_type_ids": [_short(k) for k in kinds[:8]] if isinstance(kinds, list) else [],
                             "count": hit.get("count", 1), "result_weight": hit.get("result_weight", 1),
                             "character": _short(hit.get("character")), "t": hit["t"],
                             "expected": hit["expected"], "zones": zones}})
    return {"basis": "saved_hit_zones", "examples": examples, "acceptance_effect": "none",
            "scope": "按统计区间内各体系期望伤害之和排序，每类取贡献最高的一行。范围仅涵盖有该乘区的记录，"
                     "系数为 1 不代表漏算。"} if examples else None
