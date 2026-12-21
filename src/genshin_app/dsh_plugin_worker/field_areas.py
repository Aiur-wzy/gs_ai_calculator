"""Compare the spatial namespaces of ordinary applications and stellar direct hits.

This is an input consistency signal. Only the engine can decide if a field exists
at the hit timestamp. In particular different enemies may share one field.
"""
from __future__ import annotations

from collections import Counter

from .protocol import WorkerError, fields, identifier, integer


def _rows(model, key):
    values = model.get(key)
    if isinstance(values, list):
        yield from (item for item in values if isinstance(item, dict))


def _direct_hits(model):
    for row in _rows(model, "special_reaction_events"):
        if row.get("kind") != "direct_stellar_damage":
            continue
        profile = row.get("ability_profile")
        params = profile.get("parameters") if isinstance(profile, dict) else None
        if isinstance(params, dict) and params.get("reaction_type") == "stellar_superconduct":
            yield row


def _areas(model):
    for name in ("hit_patterns", "hit_events", "application_events"):
        for row in _rows(model, name):
            app = row.get("application")
            if not isinstance(app, dict) or app.get("landed") is not True:
                continue
            # Same fallback as ElementalRuntime. Count declarations, not procs.
            area = app.get("area_id", "battlefield.primary")
            if isinstance(area, str) and area:
                yield area


def _simple(model, old, new, target, count):
    """Only a single, independent group may be re-bound by the compact edit."""
    elemental = model.get("elemental_model")
    victim = elemental.get("target") if isinstance(elemental, dict) else None
    if (not isinstance(victim, dict) or victim.get("id") != target or "target_scene" in model
            or model.get("elemental_state_events") or model.get("rules")
            or set(_areas(model)) != {new} or new == old):
        return False
    for name in ("hit_patterns", "hit_events", "application_events"):
        for row in _rows(model, name):
            app = row.get("application")
            if isinstance(app, dict) and (app.get("target_id") != target
                                          or app.get("area_id", "battlefield.primary") != new):
                return False
    special = model.get("special_reaction_model")
    replacements = special.get("replacements") if isinstance(special, dict) else None
    reaction = replacements.get("stellar_superconduct") if isinstance(replacements, dict) else None
    settings = reaction.get("mechanics") if isinstance(reaction, dict) else None
    if (not isinstance(settings, dict) or reaction.get("enabled") is not True
            or settings.get("periodic_resource") is not None):
        return False
    events = model.get("special_reaction_events")
    if not isinstance(events, list) or not events or len(events) != count:
        return False
    matching = (row for row in _direct_hits(model)
                if row.get("area_id") == old and row.get("target_id") == target
                and "resource_consumption" not in row and "resource_trigger" not in row)
    return sum(1 for _ in matching) == count


def field_area_review(model):
    """Bound output, do not reject missing or incomplete declarations."""
    if not isinstance(model, dict) or "target_scene" in model or not model.get("special_reaction_events"):
        return None
    areas = Counter(_areas(model))
    if not areas:
        return None
    groups = Counter()
    for row in _direct_hits(model):
        target, area = row.get("target_id"), row.get("area_id")
        if isinstance(area, str) and area and area not in areas and isinstance(target, str) and target:
            groups[target, area] += 1
    if not groups:
        return None

    def display(value):
        return value if len(value) <= 256 and value.isprintable() else None

    result = {"code": "stellar_area_mismatch", "authority": "declarations_only",
              "direct_count": sum(groups.values()), "group_count": len(groups),
              "groups": [{"target_id": display(t), "area_id": display(a), "count": n}
                         for (t, a), n in groups.most_common(4)],
              "application_area_count": len(areas),
              "landed_declarations": [{"area_id": display(a), "count": n} for a, n in areas.most_common(4)],
              "next": "星超导直伤引用的区域没有对应的普通附着声明。省略区域时默认 battlefield.primary。"
                      "先核对战场划分，再核查首击前是否已实际触发建域。动作与能量预检不验证领域。"}
    if len(areas) == len(groups) == 1:
        (target, old), count = next(iter(groups.items()))
        new = next(iter(areas))
        if all(display(s) for s in (old, new, target)) and _simple(model, old, new, target, count):
            result["field_area_correction"] = {"target_id": target, "expected_area_id": old,
                                               "expected_count": count, "area_id": new}
            result["next"] += "确认同场且附着区域正确时，用 fill 单独预览 field_area_correction，注明 source。"
    return result


def correct_field_area(plan, request):
    fields(request, ("source", "field_area_correction"), ("expected_input_fingerprint",))
    spec = request["field_area_correction"]
    fields(spec, ("target_id", "expected_area_id", "expected_count", "area_id"))
    target = identifier(spec["target_id"])
    old, new = identifier(spec["expected_area_id"]), identifier(spec["area_id"])
    count = integer(spec["expected_count"], 1, 2**53 - 1)
    model = plan.get("mechanics_model")
    if not isinstance(model, dict) or not _simple(model, old, new, target, count):
        raise WorkerError("fill_conflict", "请刷新区域、目标和条数。仅限单个附着区域、独立直伤且全组一致时调整。"
                          "混合区域或资源联动请逐项核对。",
                          details={"writes": False, "path": "/field_area_correction"})
    for row in _direct_hits(model):
        row["area_id"] = new
    return {**spec, "changed_events": count, "field_creation_verified": False}
