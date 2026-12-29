"""Current roster selections, not a second evaluator of what triggers in combat."""
from __future__ import annotations

import re
from collections import defaultdict

from genshin_app.equipment.files import json_bytes
from genshin_db.context_query import query_context
from genshin_engine.execution_control import ExecutionCancelled

from .equipment_sources import _entity
from .rule_sources import OPTIONAL_ERRORS, depot_of, source_commit, unique
from .talent_review import _actors

_LIMIT = 4096
_LINK = re.compile(r"\{LINK#([PST])([0-9]{1,12})\}")
_TABLES = {"P": "ProudSkillExcelConfigData", "S": "AvatarSkillExcelConfigData",
           "T": "AvatarTalentExcelConfigData"}


def _candidates(data, depot, line, commit, rank):
    # Only the selected depot can supply a base clause. A title occurrence
    # can suggest reading two records; it never proves a mechanical override.
    allowed = {(r["kind"], r["source_id"]) for r in depot["references"] if r["status"] == "own_record"}
    for section, kind in (("skills", "skill"), ("extra_info", None), ("talents", "talent")):
        for row in data.get(section, []):
            role = kind or row.get("info_type")
            ident = row.get("id" if kind else "source_id")
            if role not in ("skill", "sub_skill", "inherent_skill", "talent") or (role, ident) not in allowed:
                continue
            if role == "talent" and not 1 <= row.get("level", 0) <= rank:
                continue
            if (row.get("character_id" if kind else "target_id") != data["character"]["id"]
                    or row.get("version_line") != line or not row.get("desc_template")
                    or row.get("desc_status", "present") != "present"):
                continue
            prefix = {"inherent_skill": "P", "talent": "T"}.get(role, "S")
            src = row.get("desc_source") or {}
            if (src.get("table") != _TABLES[prefix] or type(src.get("record_id")) is not int
                    or (prefix != "P" and src["record_id"] != ident) or src.get("upstream_commit") != commit):
                continue
            yield (prefix, src["record_id"]), row


def _links(text, bases):
    explicit = {(tag, int(value)) for tag, value in _LINK.findall(text)}
    if explicit or re.search(r"\{LINK#[PST]", text):
        for key in sorted(explicit):
            row = unique(b for k, b in bases if k == key)
            if row:
                yield "reference", key, row
        return
    names = defaultdict(list)
    for key, row in bases:
        title = row.get("name")
        if isinstance(title, str) and len(title) >= 2 and title in text:
            names[title].append((key, row))
    for matches in names.values():
        if len(matches) == 1:
            yield "title_only", *matches[0]


def _character(data, depot_id, line, commit, rank):
    depot = depot_of(data, depot_id)
    if not depot:
        return {"status": "check_form"}, []
    out = {"depot": depot["skill_depot_id"], "rank": rank, "unlocked": []}
    rows = list(_candidates(data, depot, line, commit, rank))
    details = []
    for level in range(1, rank + 1):
        ref = unique(r for r in depot["references"] if r["kind"] == "talent" and r.get("slot") == f"C{level}")
        if not ref:
            out.setdefault("unresolved_ranks", []).append(level)
            continue
        ident = ref["source_id"]
        entry = {"rank": level, "id": ident}
        out["unlocked"].append(entry)
        clause = unique(b for k, b in rows if k == ("T", ident) and b.get("level") == level)
        if not clause:
            entry["text_unavailable"] = True
            continue
        bases = [(k, b) for k, b in rows if k[0] != "T" or b["level"] < level]
        for basis, (tag, source), base in _links(clause["desc_template"], bases):
            entry.setdefault(basis, []).append(tag + str(source))
            details.append((basis, entry, base, clause))
    return out, details


def _equipment(gear, line):
    def checked(row, field, kind):
        ident = _entity(row, field, kind)
        if ident and (row.get("entity_ref") or {}).get("version_line", line) == line:
            return ident
        return None

    w = gear.get("weapon")
    wid = checked(w, "weapon_id", "weapon")
    if wid and (w.get("refinements") or type(w.get("refinement")) is int):
        yield "weapon", wid, w
    for part in gear.get("artifact_sets") or []:
        sid = checked(part, "set_id", "artifact_set")
        if sid and type(part.get("count")) is int and 1 <= part["count"] <= 5:
            yield "artifact_set", sid, part


def _affixes(kind, data, selection):
    if kind == "weapon":
        for group in data.get("effects", []):
            slot, group_id = group["source_index"], group["affix_group_id"]
            requested = selection.get("refinements")
            rank = selection.get("refinement")
            if requested:
                pick = unique(r for r in requested if r.get("source_index") == slot
                              and r.get("affix_group_id") == group_id)
                rank = pick.get("refinement") if pick else None
            if type(rank) is not int or not 1 <= rank <= 5:
                continue
            selected = unique(r for r in group["refinements"] if r["refinement"] == rank
                              and r["affix_group_id"] == group_id)
            if selected:
                yield {"slot": slot, "refinement": rank, "affix": selected["affix_id"]}
    else:
        for row in data.get("effects", []):
            count = row.get("required_count")
            if (type(count) is int and 1 <= count <= selection["count"]
                    and row.get("relation_status") == "present" and row.get("effect")):
                yield {"threshold": count, "affix": row["effect"]["affix_id"]}


def _read_line(db, roster, line):
    result = {}
    requests = {"character": set(), "weapon": set(), "artifact_set": set()}
    for _, ident, _, _, gear in roster:
        requests["character"].add(ident)
        for kind, item, _ in _equipment(gear, line):
            requests[kind].add(item)
    # Avoid N+1 reads. Fetch the text only once even for repeated equipment.
    sets = sorted(requests["artifact_set"])
    commit = None
    for offset in range(0, max(len(sets), 1), 8):
        request = {"version_line": line, "artifact_sets": [{"id": n, "sections": ["effects"]}
                                                          for n in sets[offset:offset + 8]]}
        if not offset:
            request["characters"] = [{"id": n, "sections": ["talents", "skills", "extra_info", "depot_navigation"],
                                      "levels": [1]} for n in sorted(requests["character"])]
            request["weapons"] = [{"id": n, "sections": ["effects"]} for n in sorted(requests["weapon"])]
        response = query_context(db, request)
        current = source_commit(response)
        if not current or response["version_line"] != line or (commit and current != commit):
            return None, {}
        commit = current
        for item in response["items"]:
            if item.get("status") != "ok":
                continue
            kind, ident, data = item["entity_type"], item["id"], item["data"]
            entity = data[kind]
            if (entity["id"] == ident and entity["version_line"] == line
                    and (data.get("data_version") or {}).get("upstream_commit", commit) == commit):
                result[kind, ident] = data
    return commit, result

def _selection(plan, db, only, loaded=None):
    if not plan or not db:
        return None
    board = plan.get("kind") == "genshin-whiteboard"
    packs = ({row["id"]: row for row in plan.get("team", [])} if board else plan.get("equipment_inputs") or {})
    if not 1 <= len(packs) <= 4:
        return None
    grouped = defaultdict(list)
    for actor, ident, ref, growth in _actors(plan):
        if only is not None and actor not in only:
            continue
        line = ref.get("version_line", plan.get("version_line", "release") if board else None)
        rank = growth.get("constellation")
        gear = packs[actor]
        stamp = gear.get("data_version") or {}
        entity = gear.get("character_entity_ref")
        if (not isinstance(actor, str) or not 0 < len(actor) <= 256 or type(ident) is not int or ident <= 0
                or type(rank) is not int or not 0 <= rank <= 6 or line not in ("release", "beta")
                or stamp.get("version_line", line) != line or (board and plan.get("version_line", line) != line)):
            continue
        if entity and (entity.get("kind") != "database" or entity.get("entity_type") != "character"
                       or entity.get("database_id") != ident or entity.get("version_line") != line):
            continue
        grouped[line].append((actor, ident, ref, rank, gear))
    out = {"scope": "input", "acceptance_effect": "none", "snapshots": {}, "actors": [],
           "reading": "用当前快照 context_summary 按角色、武器或套装编号查原文。unlocked 按命座列出。"
                      "reference 是原文引用，title_only 仅为名称线索。对读原条款和新增条款，逐项核实修改、"
                      "保留条件和受益对象。技能等级见 talent_review。配装满足门槛不证明战斗触发。"}
    details = []
    for line, roster in grouped.items():
        commit, data = _read_line(db, roster, line)
        if not commit:
            continue
        out["snapshots"][line] = commit
        for actor, ident, ref, rank, gear in roster:
            character = data.get(("character", ident))
            if not character or (gear.get("data_version") or {}).get("upstream_commit", commit) != commit:
                continue
            if loaded is not None:
                loaded.append((actor, (line, commit, data)))
            terms, links = _character(character, ref.get("skill_depot_id"), line, commit, rank)
            row = {"actor": actor, "character_id": ident, "version_line": line, **terms}
            for kind, item, selection in _equipment(gear, line):
                source = data.get((kind, item))
                if not source:
                    continue
                equipment = {"id": item, "effects": list(_affixes(kind, source, selection))}
                if kind == "weapon":
                    row["weapon"] = equipment
                else:
                    equipment["count"] = selection["count"]
                    row.setdefault("sets", []).append(equipment)
            out["actors"].append(row)
            details.extend(links)
    if not out["actors"]:
        return None
    if len(json_bytes(out)) > _LIMIT:
        # Keep every actor addressable even for many slots or long names.
        for row in out["actors"]:
            for key in ("sets", "weapon"):
                row.pop(key, None)
        out["equipment_omitted"] = True
    if len(json_bytes(out)) > _LIMIT:
        return None
    # Exact references first. Never clip a condition, fabricate a link, or
    # concatenate two different clauses into a single claimed transformation.
    for basis, entry, base, clause in sorted(details, key=lambda link: link[0] != "reference"):
        if "compare" in entry:
            continue
        entry["compare"] = {"basis": basis, "base_id": base["desc_source"]["record_id"],
                            "base": base["desc_template"], "change": clause["desc_template"]}
        if len(json_bytes(out)) > _LIMIT:
            del entry["compare"]
    return out


def selected_rules(plan, db, *, additions=None, preview=False, loaded=None):
    try:
        only = None if additions is None else {row["actor_id"] for row in additions}
        result = _selection(plan, db, only, loaded)
        if result and additions is not None:
            result["scope"] = "preview" if preview else "added"
        return result
    except ExecutionCancelled:
        raise
    except OPTIONAL_ERRORS:
        return None


def replay_selection(jobs, owner, previous, additions):
    """A missing current candidate cannot invalidate a previously committed receipt."""
    try:
        now = jobs.candidate(owner)
        if (now["revision"], now["input_sha256"]) != (previous["revision"], previous["input_sha256"]):
            return None
        with jobs.database_read_scope():
            return selected_rules(now["plan"], jobs.database, additions=additions)
    except ExecutionCancelled:
        raise
    except OPTIONAL_ERRORS:
        return None
