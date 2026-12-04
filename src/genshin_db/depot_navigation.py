"""Read-only provenance for skills shared by several actors or traveler forms."""
from __future__ import annotations

from .runtime_queries import _lookup, _Nodes


def _members(depot):
    for index, key in enumerate(depot.get("skills", [])):
        if key:
            yield ("skill" if index < 2 else "sub_skill"), key, ("normal", "skill")[index] if index < 2 else "skill_tail"
    if depot.get("energySkill"):
        yield "skill", depot["energySkill"], "burst"
    if depot.get("attackModeSkill"):
        yield "skill", depot["attackModeSkill"], "attackModeSkill"
    for rank, key in enumerate(depot.get("talents", []), 1):
        if key:
            yield "talent", key, f"C{rank}"
    for key in depot.get("subSkills", []):
        if key:
            yield "sub_skill", key, "subSkills"
    for field, kind in (("inherentProudSkillOpens", "inherent_skill"), ("specialProudSkillOpens", "special_passive")):
        for row in depot.get(field, []):
            if row.get("proudSkillGroupId"):
                yield kind, row["proudSkillGroupId"], field


def character_depot_navigation(conn, actor, line):
    nodes = _Nodes(conn, line)
    def find(table, key):
        return _lookup(conn, line, "excel_record", key, f"ExcelBinOutput/{table}ExcelConfigData.json")

    avatar = find("Avatar", {"id": actor})
    if len(avatar) != 1:
        return {"state": "source_missing", "character_id": actor, "depots": []}
    raw, _ = nodes.node(avatar[0])
    depots = []
    cache = {}
    for number in dict.fromkeys([raw.get("skillDepotId"), *raw.get("candSkillDepotIds", [])]):
        if not number:
            continue
        sources = find("AvatarSkillDepot", {"id": number})
        group = {"skill_depot_id": number, "references": []}
        depots.append(group)
        if len(sources) != 1:
            group["state"] = "source_missing"
            continue
        depot, _ = nodes.node(sources[0])
        group.update(state="ready", definition_id=sources[0]["definition_id"])
        for kind, key, slot in _members(depot):
            if (kind, key) not in cache:
                if kind in ("skill", "talent"):
                    owners = conn.execute(f"SELECT character_id FROM {kind} WHERE version_line=? AND id=? ORDER BY character_id", (line, key))
                else:
                    owners = conn.execute("SELECT DISTINCT target_id FROM extra_info WHERE version_line=? AND "
                        "target_type='character' AND info_type=? AND source_id=? ORDER BY target_id", (line, kind, key))
                owners = [row[0] for row in owners]
                if kind in ("skill", "talent", "sub_skill"):
                    records = find("AvatarTalent", {"talentId": key}) if kind == "talent" else find("AvatarSkill", {"id": key})
                    pointers = [{"definition_id": r["definition_id"], "source_path": r["source_path"], "pointer": r["json_pointer"]}
                                for r in records]
                else:
                    # A group ID has no unique proudSkillId. Derive pointers from actual rows, never from guessed IDs.
                    if "proud" not in cache:
                        path = "ExcelBinOutput/ProudSkillExcelConfigData.json"
                        _, rows = nodes.source(path)
                        index = {}
                        for i, row in enumerate(rows):
                            index.setdefault(row.get("proudSkillGroupId"), []).append(
                                {"source_path": path, "pointer": f"/{i}", "proud_skill_id": row.get("proudSkillId")})
                        cache["proud"] = index
                    pointers = cache["proud"].get(key, [])
                cache[kind, key] = {"normalized_owners": owners, "raw_sources": pointers,
                    "status": ("own_record" if actor in owners else "shared_depot_record" if owners
                               else "raw_only" if pointers else "source_missing")}
            group["references"].append({"kind": kind, "source_id": key, "slot": slot, **cache[kind, key]})
    return {"state": "ready", "character_id": actor, "depots": depots}
