"""Current loadout identities only. A status lookup cannot create or answer a notice."""
from __future__ import annotations

import sqlite3
from collections import defaultdict

from genshin_app.equipment.schema import PlanError
from genshin_app.publication_usage import prepare_publication_usage
from genshin_engine.execution_control import ExecutionCancelled


def _obj(value):
    return value if isinstance(value, dict) else {}


def _references(plan):
    """Read at most four selected actors. Never resolve display names or unused gear."""
    board = plan.get("kind") == "genshin-whiteboard"
    template = _obj(plan.get("manual_template"))
    roster = plan.get("team") if board else template.get("characters")
    if not isinstance(roster, list):
        return
    default = (plan if board else _obj(template.get("meta"))).get("version_line", "release")
    if len(roster) > 4:
        yield None
    for raw in roster[:4]:
        actor = _obj(raw)
        name = actor.get("id")
        if not board and not isinstance(name, str):
            yield None
            continue
        gear = actor if board else _obj(_obj(plan.get("equipment_inputs")).get(name))
        legacy = actor if board else _obj(gear.get("character_ref"))
        line = default if board else (legacy or _obj(gear.get("data_version"))).get("version_line", default)
        ref = gear.get("character_ref" if board else "character_entity_ref")
        yield _identity("character", legacy.get("db_character_id"), line, ref)
        if gear.get("weapon") is not None:
            weapon = _obj(gear["weapon"])
            yield _identity("weapon", weapon.get("weapon_id"), line, weapon.get("entity_ref"))
        sets = gear.get("artifact_sets", [])
        if not isinstance(sets, list):
            yield None
            continue
        if len(sets) > 5:
            yield None
        for selected in sets[:5]:
            item = _obj(selected)
            yield _identity("artifact_set", item.get("set_id"), line, item.get("entity_ref"))


def _identity(kind, ident, line, ref):
    if type(ident) is not int or not 0 < ident < 2**53 or line not in ("release", "beta"):
        return None
    if ref is not None and (not isinstance(ref, dict) or ref.get("kind") != "database"
                            or ref.get("entity_type") != kind or ref.get("version_line") != line
                            or type(ref.get("database_id")) is not int or ref["database_id"] != ident):
        return None
    return kind, line, ident


def publication_review(plan, database):
    if not database or _obj(plan).get("kind") not in ("genshin-plan", "genshin-whiteboard"):
        return None
    refs = list(_references(plan))
    if not refs:
        return None
    # Group by kind and line. The application notice merges identical
    # IDs across lines, whereas the review must preserve both identities.
    groups = defaultdict(set)
    unresolved = refs.count(None)
    for kind, line, ident in filter(None, refs):
        groups[kind, line].add(ident)
    items = []
    for (kind, line), ids in groups.items():
        current = None
        # One stale ID must not conceal a known warning on a different item.
        # Retry only with the exact missing subset reported by the shared query.
        for attempt in range(2):
            request = {"purpose": "calculation", "entities": [
                {"type": kind, "id": n, "version_line": line} for n in sorted(ids)]}
            try:
                current = prepare_publication_usage(database, request, task_id="loadout-status")
            except ExecutionCancelled:
                raise
            except PlanError as exc:
                if attempt == 0 and exc.reason == "publication_usage_entity_not_found":
                    missing = ids.intersection(_obj(exc.details).get("ids", ()))
                    if missing and missing != ids:
                        unresolved += len(missing)
                        ids = ids - missing
                        continue
            except (OSError, ValueError, sqlite3.Error):
                pass
            break
        if current is None:
            unresolved += len(ids)
            continue
        for row in current["entities"]:
            items.append({**row["entity"], "version_line": line, "name": row["name"],
                          "entity_status": row["entity_status"],
                          "requires_usage_confirmation": row["requires_usage_confirmation"]})
    return {"basis": "current_database_loadout", "acceptance_effect": "none",
            "status": ("partial" if items else "unavailable") if unresolved else "checked",
            "unresolved": unresolved, "entities": items,
            "notice_count": sum(row["requires_usage_confirmation"] for row in items),
            "scope": "仅核对当前库中已声明的角色、武器、套装。未核实项另查。此处不判断用户是否已同意。"
                     "核实原题和对应资料线，已有同一授权保留标注，未决定先询问。"}
