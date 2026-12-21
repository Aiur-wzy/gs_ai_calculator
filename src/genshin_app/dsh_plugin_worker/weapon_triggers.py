"""Expose the App's reviewed resource conditions next to the selected loadout.

These observations never establish the provider of a manual event, modify
the plan, or infer a critical outcome. Unknown equipment keeps its old path.
"""
from __future__ import annotations

import math
import sqlite3
from collections import defaultdict

from genshin_app.equipment.reviewed_effects import RESOURCE_WEAPONS, REVIEWED_COMMITS
from genshin_db.context_query import query_context
from genshin_db.equipment import EquipmentError
from genshin_db.validation import QueryValidationError
from genshin_engine.execution_control import ExecutionCancelled

from .equipment_sources import _entity


def _obj(value):
    return value if isinstance(value, dict) else {}


def _gear(plan):
    if plan.get("kind") == "genshin-whiteboard":
        team = plan.get("team")
        if isinstance(team, list) and len(team) <= 4:
            for entry in team:
                yield _obj(entry).get("id"), _obj(entry), plan.get("version_line", "release")
    else:
        roster = _obj(plan.get("equipment_inputs"))
        if len(roster) <= 4:
            for actor, entry in roster.items():
                line = _obj(_obj(entry).get("character_ref")).get("version_line")
                yield actor, _obj(entry), line


def _selected(plan):
    for actor, gear, line in _gear(plan):
        if not isinstance(actor, str) or not 0 < len(actor) <= 128 or line not in ("release", "beta"):
            continue
        weapon = _obj(gear.get("weapon"))
        wid = _entity(weapon, "weapon_id", "weapon")
        if wid not in RESOURCE_WEAPONS:
            continue
        rank = weapon.get("refinement")
        if type(rank) is not int or not 1 <= rank <= 5:
            continue
        version = _obj(gear.get("data_version"))
        if any(_obj(ref).get("version_line", line) != line for ref in (version, weapon.get("entity_ref"))):
            continue
        yield line, wid, rank, actor, version.get("upstream_commit")


def _terms(data, wid, rank, line, pinned):
    stamp = _obj(data.get("data_version"))
    commit = stamp.get("upstream_commit")
    if (stamp.get("version_line") != line or not isinstance(commit, str) or commit not in REVIEWED_COMMITS
            or (pinned is not None and pinned != commit)):
        return None
    effects = [effect for group in data.get("effects", []) for effect in group.get("refinements", [])
               if effect.get("refinement") == rank and effect.get("open_config") == RESOURCE_WEAPONS[wid]]
    if len(effects) != 1:
        return None
    effect = effects[0]
    refs = effect.get("source_refs")
    values = effect.get("param_list")
    if (not refs or any(_obj(r).get("upstream_commit") != commit for r in refs)
            or effect.get("version_line") != line or not isinstance(values, list) or len(values) < 2
            or not all(type(v) in (int, float) and math.isfinite(v) for v in values[:2])
            or not 0 < values[0] <= 1 or not 0 < values[1] < 2**31):
        return None
    # Only the two resource families recognized by _review_hit_resource.
    # A later addition to the shared catalog must not inherit either by default.
    config = effect["open_config"]
    if config.endswith("GenerateBallWhenCritic"):
        terms = {"kind": "particles", "critical_outcome": "critical", "count": 3, "element": "clear"}
    elif config.endswith("ResetCDWhenSkillHit"):
        terms = {"kind": "cooldown_restore", "damage_type_id": "damage.elemental_skill", "charges": 1}
    else:
        return None
    return {"weapon_id": wid, "refinement": rank, "upstream_commit": commit, "version_line": line,
            "owner_presence": "frontline", "positive_damage": True, "event": "hit", "phase": "post",
            "chance_on_eligible_hit": values[0], "success_cooldown": values[1], **terms}


def weapon_trigger_review(plan, database):
    """One bounded context batch per selected DB line, only on team selection and preflight."""
    if not database or not isinstance(plan, dict):
        return None
    lines = defaultdict(lambda: defaultdict(list))
    for line, wid, rank, actor, pinned in _selected(plan):
        lines[line][wid, rank].append((actor, pinned))
    matches = []
    for line, selections in lines.items():
        # Context forbids duplicate IDs within a query. Query all ranks once
        # for the same weapon shared by different actors.
        try:
            request = {"version_line": line, "weapons": [
                {"id": wid, "sections": ["effects"]} for wid in sorted({k[0] for k in selections})]}
            batch = query_context(database, request)
            if batch.get("version_line") != line:
                continue
            for row in batch["items"]:
                if row.get("entity_type") != "weapon" or row.get("status") != "ok":
                    continue
                for (wid, rank), holders in selections.items():
                    if row["id"] != wid:
                        continue
                    for actor, pinned in holders:
                        terms = _terms(row["data"], wid, rank, line, pinned)
                        if terms:
                            matches.append({"actor": actor, **terms})
        except ExecutionCancelled:
            raise
        except (EquipmentError, QueryValidationError, OSError, sqlite3.Error, TypeError, ValueError, KeyError,
                OverflowError, AttributeError):
            continue
    if matches:
        return {"basis": "reviewed_hit_resource", "acceptance_effect": "none", "items": matches,
                "scope": "核对持有者在前台且实际造成伤害的命中。概率以符合条件为前提，暴击另判。"
                         "冷却从成功触发起算。手填到账不证明触发，接球人可与触发者不同。"}
    return None
