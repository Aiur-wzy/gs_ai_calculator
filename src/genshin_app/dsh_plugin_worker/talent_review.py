"""Compare claimed action levels with the existing static constellation projection."""
from __future__ import annotations

import sqlite3
from collections import Counter, defaultdict

from genshin_db.equipment import EquipmentError
from genshin_db.equipment_queries import equipment_read_session
from genshin_db.runtime_talent_level import get_runtime_talent_level
from genshin_db.validation import QueryValidationError

_SLOTS = {"action.normal_attack": "normal", "action.elemental_skill": "skill", "action.elemental_burst": "burst"}
_UNAVAILABLE = (EquipmentError, QueryValidationError, OSError, sqlite3.Error)
_NOTE = ("按本角色静态命座和天赋槽核对，强化攻击或外部加级需另查。pending 不表示按基础等级取值。"
         "candidate_level 仅为待核线索，先对照 level_ranks 对应的命座原文，再明确填写等级和倍率。"
         "未声明等级按有命中绑定的能力计数，不代表倍率有误。")


def _actors(plan):
    if plan.get("kind") == "genshin-whiteboard":
        for actor in plan.get("team", ()):
            ref = actor.get("character_ref") or {}
            if (ref.get("kind") == "database" and ref.get("entity_type") == "character"
                    and ref.get("database_id") == actor.get("db_character_id")):
                yield actor["id"], ref.get("database_id"), ref, actor
    else:
        for actor, gear in (plan.get("equipment_inputs") or {}).items():
            ref = gear.get("character_ref") or {}
            yield actor, ref.get("db_character_id"), ref, gear.get("progression") or {}


def _selections(plan):
    for actor, db_id, ref, growth in _actors(plan):
        c, line = growth.get("constellation"), ref.get("version_line")
        levels = growth.get("talent_base_levels") or {}
        if (type(c) is not int or not 0 <= c <= 6 or type(db_id) is not int or db_id <= 0
                or line not in ("beta", "release") or not isinstance(actor, str) or len(actor) > 256):
            continue
        for slot in _SLOTS.values():
            if type(levels.get(slot)) is int and 1 <= levels[slot] <= 10:
                yield actor, {"character_id": db_id, "slot": slot, "version_line": line,
                              "skill_depot_id": ref.get("skill_depot_id"), "constellation": c, "base_level": levels[slot]}


def _lookup(db_path, spec):
    result = get_runtime_talent_level(db_path, **spec)
    if result.get("status") != "ready":
        # Preserve uncertainty even if a recognised level operation coexists
        # with an unreviewed operation. Candidate values never drive fill.
        row = {"status": "pending"}
        level = (result.get("level") or {}).get("candidate_effective_level")
        wanted = result.get("selection") or {}
        if (result.get("status") == "pending" and type(level) is int and 1 <= level <= 20
                and wanted.get("character_id") == spec["character_id"] and wanted.get("slot") == spec["slot"]
                and wanted.get("constellation") == spec["constellation"]
                and type(wanted.get("skill_id")) is int and wanted["skill_id"] > 0):
            ranks = sorted({item["rank"] for item in result.get("contributions", [])
                            if item.get("matches_selected_group") is True and type(item.get("rank")) is int
                            and 1 <= item["rank"] <= spec["constellation"]})
            if ranks:
                row.update(candidate_level=level, level_ranks=ranks, skill_id=wanted["skill_id"])
        return row
    level = result["level"]["effective_level"]
    if type(level) is not int:
        return {"status": "unavailable"}
    return {"status": "ready", "skill_id": result["selection"]["skill_id"], "table_level": level}


def _bound_abilities(plan, rotation):
    """Count an ability only once even when a hit pattern fans out to many events."""
    model = plan.get("mechanics_model") or {}
    actions = {hit["action_id"] for key in ("hit_patterns", "hit_events", "special_reaction_events")
               for hit in model.get(key, []) if isinstance(hit, dict) and isinstance(hit.get("action_id"), str)
               and (key != "special_reaction_events" or hit.get("ability_profile"))}
    return {action["ability_id"] for action in rotation.get("actions", [])
            if action.get("id") in actions and isinstance(action.get("ability_id"), str)}


def talent_review(plan, jobs):
    """Cache only static facts within one immutable worker, never actor identities or claims."""
    if not jobs.database or not plan:
        return None
    selections = list(_selections(plan))
    if not selections or len(selections) > 12:
        return None
    cache = jobs.static_talent_levels if jobs.immutable_database else {}
    needed = {tuple(sorted(spec.items())) for _, spec in selections}
    levels = {key: cache[key] for key in needed if key in cache}
    if len(levels) < len(needed):
        try:
            with equipment_read_session(jobs.database):
                for key in needed.difference(levels):
                    try:
                        levels[key] = _lookup(jobs.database, dict(key))
                    except _UNAVAILABLE:
                        levels[key] = {"status": "unavailable"}
        except _UNAVAILABLE:
            return {"status": "unavailable", "acceptance_effect": "none"}
        if len(cache) + len(levels) > 256:
            cache.clear()
        cache.update({k: v for k, v in levels.items() if v["status"] != "unavailable"})
    claims = defaultdict(Counter)
    undeclared = Counter()
    ability_ids = defaultdict(list)
    rotation = plan.get("rotation_model") or {}
    bound = _bound_abilities(plan, rotation)
    for ability in rotation.get("abilities", []):
        value = ability.get("effective_level")
        slot = _SLOTS.get(ability.get("action_type_id"))
        if slot and type(value) is int and 1 <= value <= 20:
            claims[ability.get("character"), slot][value] += 1
        elif slot and ability.get("id") in bound:
            undeclared[ability.get("character"), slot] += 1
            value = None
        else:
            continue
        if ability.get("id"):
            ability_ids[ability.get("character"), slot].append((value, ability["id"]))
    items = []
    for actor, spec in selections:
        slot = spec["slot"]
        row = {"actor": actor, "constellation": spec["constellation"], "slot": slot,
               "base": spec["base_level"], **levels[tuple(sorted(spec.items()))]}
        declared = claims[actor, slot]
        if undeclared[actor, slot]:
            row["undeclared"] = undeclared[actor, slot]
        if declared:
            row["declared"] = {str(k): n for k, n in sorted(declared.items())}
            if row["status"] == "ready":
                row["different"] = sum(n for value, n in declared.items() if value != row["table_level"])
        if row.get("different") or row.get("undeclared"):
            ids = [key for value, key in ability_ids[actor,slot]
                   if value is None or (row["status"] == "ready" and value != row["table_level"])]
            row.update(ability_ids=ids[:4], ability_ids_truncated=len(ids) > 4)
        items.append(row)
    pending = sum(row["status"] != "ready" for row in items)
    return {"status": "partial" if pending else "ready", "acceptance_effect": "none",
            "different_abilities": sum(row.get("different", 0) for row in items),
            "undeclared_abilities": sum(row.get("undeclared", 0) for row in items),
            "pending_level_slots": sum(row["status"] == "pending" and "level_ranks" in row
                                       and bool(row.get("declared") or row.get("undeclared")) for row in items),
            "unresolved_slots": pending, "items": items, "interpretation": _NOTE}
