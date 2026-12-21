"""Group repeated missing declarations without guessing a reaction or changing existing facts."""
from __future__ import annotations

import copy
from collections import Counter

from genshin_app.agent_chat.sessions import MAX_NATIVE
from genshin_app.equipment.files import json_bytes

from .application_review import application_review
from .energy_sources import energy_sources
from .equipment_sources import equipment_source_review
from .factor_review import declared_factors, enemy_reductions
from .field_areas import field_area_review
from .fill_events import invalid
from .hit_review import order_review, unlanded_review
from .protocol import WorkerError, fields, identifier, integer

_FILTERS = ("character", "skill", "hit_name", "element")
_FIELDS = ("reaction", "multiplier", "scaling_stat", "reaction_base", "damage_type_ids")


def complete_prototypes(hits, requests):
    """Operate on an unpublished v3 clone. Require exact counts and disjoint rows."""
    if not isinstance(requests, list) or not 1 <= len(requests) <= 32:
        invalid("请分批提交 1 至 32 组命中补充。", "/prototype_defaults")
    modified = set()
    added_bytes = 0
    summary = []
    for index, request in enumerate(requests):
        path = f"/prototype_defaults/{index}"
        fields(request, ("where", "expected_count", "values"))
        selector, values = request["where"], request["values"]
        fields(selector, ("damage_system",), _FILTERS)
        fields(values, (), _FIELDS)
        for value in selector.values():
            identifier(value)
        if not values or any(v is None for v in values.values()):
            invalid("请明确填写要补的字段及非空值。", path + "/values")
        expected = integer(request["expected_count"], 1, 100_000)
        indices = [i for i, hit in enumerate(hits) if all(hit.get(k) == v for k, v in selector.items())]
        if len(indices) != expected:
            raise WorkerError("fill_selection_changed", "匹配命中数与预期不符，请核对当前模板和筛选条件。",
                              details={"path": path, "writes": False, "expected": expected, "actual": len(indices)})
        if modified.intersection(indices):
            invalid("同一命中不可多次选中，请合并需补字段。", path)
        added_bytes += len(indices) * len(json_bytes(values))
        if added_bytes > MAX_NATIVE:
            invalid("命中补充量超过原生输入容量。", path)
        for i in indices:
            row = hits[i]
            for key in values:
                if row.get(key) is not None:
                    raise WorkerError("fill_conflict", "只补未填写项。已提供的声明请单独核对后用 patch 明确修改。",
                                      details={"path": f"/manual_template/hits/{i}/{key}", "writes": False})
            row.update(copy.deepcopy(values))
        modified.update(indices)
        summary.append({"count": len(indices), "fields": sorted(values), "first_index": indices[0],
                        "last_index": indices[-1]})
    return summary


def _unverified_application_groups(model):
    """Report repeated declarations, never infer cooldowns from timing or hit spacing."""
    elemental = model.get("elemental_model")
    if not isinstance(elemental, dict) or not isinstance(elemental.get("profiles"), list):
        return None
    counts = Counter()
    for key, single in (("hit_patterns", False), ("hit_events", True), ("application_events", True)):
        records = model.get(key)
        for record in records if isinstance(records, list) else ():
            use = record.get("application") if isinstance(record, dict) else None
            ref = use.get("profile_id") if isinstance(use, dict) else None
            if isinstance(ref, str) and use.get("landed") is True and use.get("attempted") is not False:
                offsets = record.get("offsets")
                counts[ref] += 1 if single else len(offsets) if isinstance(offsets, list) else 0
    projected = []
    for profile in elemental["profiles"]:
        if not isinstance(profile, dict) or profile.get("application") != "apply":
            continue
        ref, icd = profile.get("id"), profile.get("icd")
        if (isinstance(ref, str) and counts[ref] > 1 and isinstance(icd, dict)
                and icd.get("kind") == "none" and profile.get("status") != "confirmed"):
            projected.append({"profile_id": ref if len(ref) <= 128 else None, "attempts": counts[ref]})
    if projected:
        return {"groups": len(projected), "attempts": sum(p["attempts"] for p in projected),
                "samples": projected[:6], "basis": "landed_declarations_before_repeat"}
    return None


def declaration_summary(plan):
    """Counts refer to declared manual prototypes, not resolved damage hits."""
    template = plan.get("manual_template")
    hits = template.get("hits") if isinstance(template, dict) else None
    model = plan.get("mechanics_model")
    model = model if isinstance(model, dict) else {}
    counts = Counter()
    missing = Counter()
    first = {}
    for i, hit in enumerate(hits if isinstance(hits, list) else ()):
        if not isinstance(hit, dict):
            continue
        system = hit.get("damage_system")
        if system not in ("stellar", "lunar", "transformative", "classic"):
            continue
        counts[system] += 1
        reaction = hit.get("reaction")
        if system != "classic" and not (isinstance(reaction, dict) and reaction.get("type")):
            missing[system] += 1
            first.setdefault(system, i)
    events = model.get("special_reaction_events")
    direct = Counter(row.get("kind") for row in (events if isinstance(events, list) else ())
                     if isinstance(row, dict) and row.get("kind") in ("direct_stellar_damage", "direct_lunar_damage"))
    summary = {"manual_by_system": dict(counts), "direct_events": dict(direct),
               "elemental_model_declared": bool(model.get("elemental_model")),
               "special_model_declared": bool(model.get("special_reaction_model")),
               "missing_reaction_type": dict(missing), "first_missing_index": first,
               "authority": "declarations_only"}
    factors = declared_factors(template)
    if factors:
        summary["multipliers"] = factors
    reductions = enemy_reductions(template)
    if reductions:
        summary["enemy_reductions"] = reductions
    equipment = equipment_source_review(plan)
    if equipment:
        summary["equipment_sources"] = equipment
    sources = energy_sources(plan)
    if sources:
        summary["energy_sources"] = sources
    applications = _unverified_application_groups(model)
    if applications:
        summary["assumed_no_icd"] = applications
    mismatches = application_review(plan)
    if mismatches:
        summary["application_review"] = mismatches
    areas = field_area_review(model)
    if areas:
        summary["field_areas"] = areas
    order = order_review(model)
    if order:
        summary["event_order"] = order
    unlanded = unlanded_review(model)
    if unlanded:
        summary["unlanded"] = unlanded
    if missing:
        summary["next"] = ("非普通体系的手填命中还需要 reaction.type。请先区分手填反应与动态生成。"
                           "可预览 prototype_defaults 补空位。动态星月能力用 special_reaction_events，"
                           "同一笔伤害不能同时手填和自动生成。")
    return summary
