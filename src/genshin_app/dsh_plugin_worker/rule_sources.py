"""Read-only source links for the same snapshot as a selected capability catalog."""
from __future__ import annotations

import sqlite3

from genshin_app.equipment.files import json_bytes
from genshin_db.context_query import query_context
from genshin_db.equipment import EquipmentError
from genshin_db.equipment_queries import borrow_read_connection, equipment_read_session
from genshin_engine.execution_control import ExecutionCancelled
from genshin_engine.special_reaction_contracts import DIRECT_ONLY_TAGS, REQUIRED_CAPABILITY_TAGS

OPTIONAL_ERRORS = (EquipmentError, sqlite3.Error, OSError, ValueError, TypeError, IndexError, KeyError, AttributeError)
_MAX_BYTES = 4096


def unique(rows):
    rows = list(rows)
    return rows[0] if len(rows) == 1 else None


def depot_of(data, selected):
    nav = data.get("depot_navigation") or {}
    if nav.get("state") != "ready" or nav.get("character_id") != data["character"]["id"]:
        return None
    return unique(d for d in nav["depots"] if selected is None or d.get("skill_depot_id") == selected)


def source_commit(response):
    snapshot = response["snapshot"]
    return snapshot.get("upstream_commit:" + response["version_line"], snapshot.get("upstream_commit"))


def _originals(db, response, entries, commit):
    # The normalized character layout omits some special passives. Only resolve
    # text keys explicitly vouched for by this catalog in this read transaction.
    meta = response["snapshot"]
    if meta.get("raw_version_line") != response["version_line"] or meta.get("raw_upstream_commit") != commit:
        return {}
    keys = sorted({row["evidence"]["desc_text_map_hash"] for row in entries})
    conn = borrow_read_connection(db)
    if not keys or conn is None:
        return {}
    return dict(conn.execute("SELECT hash,text FROM text_map WHERE locale='CHS' AND hash IN (" +
                             ",".join("?" for _ in keys) + ")", keys))


def _source(entry, data, commit, originals):
    depot = depot_of(data, entry["required_skill_depot_id"])
    proof = entry["evidence"]
    group = proof["proud_skill_group_id"]
    if not depot or data["character"]["id"] != entry["character_id"]:
        return None
    ref = unique(r for r in depot["references"] if r["kind"] in ("inherent_skill", "special_passive")
                 and r["source_id"] == group)
    if not ref:
        return None
    key = proof["desc_text_map_hash"]
    if ref["kind"] == "special_passive":
        text = originals.get(key)
    else:
        passive = unique(p for p in data.get("extra_info", []) if p.get("info_type") == "inherent_skill"
                         and p.get("target_id") == entry["character_id"] and p.get("proud_skill_group_id") == group
                         and p.get("version_line") == data["character"].get("version_line"))
        if not passive or passive.get("desc_status") != "present":
            return None
        src = passive.get("desc_source") or {}
        if (src.get("upstream_commit") != commit or src.get("table") != "ProudSkillExcelConfigData"
                or src.get("record_id") != proof["proud_skill_id"] or src.get("text_map_hash") != key):
            return None
        text = passive.get("desc_template")
    if not isinstance(text, str) or not text.strip():
        return None
    tags = entry["capability_tags"]
    return {"kind": ref["kind"], "text": text,
            "conversion": [name for name, tag in REQUIRED_CAPABILITY_TAGS.items() if tag in tags],
            "conditional_direct": [name for name, tag in DIRECT_ONLY_TAGS.items() if tag in tags]}


def qualification_sources(db, catalog, selected):
    """Only a small explicitly requested roster. Preserve catalog and authority as-is."""
    if not 1 <= len(selected) <= 4:
        return None
    try:
        line, commit = catalog["version_line"], catalog["source_upstream_commit"]
        entries = [row for row in catalog["entries"] if row["character_id"] in selected]
        if not entries or not commit:
            return None
        with equipment_read_session(db):
            response = query_context(db, {"version_line": line, "characters": [
                {"id": n, "sections": ["extra_info", "depot_navigation"], "levels": [1]}
                for n in sorted({e["character_id"] for e in entries})]})
            if response["version_line"] != line or source_commit(response) != commit:
                return None
            if any(ref.get("kind") == "special_passive" for i in response["items"]
                   for d in (i.get("data", {}).get("depot_navigation") or {}).get("depots", [])
                   for ref in d.get("references", [])):
                try:
                    texts = _originals(db, response, entries, commit)
                except sqlite3.Error:
                    # A missing raw text table must not hide normalized passives.
                    texts = {}
            else:
                texts = {}
        out = {"version_line": line, "items": [],
               "reading": "entry 是本页 entries 下标，原文编号见 evidence。核实形态和支持状态。"
                          "转换资格、条件直伤与同一条款中的数值提升、上限或事件要分别落实。资格本身不结算收益。"}
        seen = set()
        for index, entry in enumerate(entries):
            identity = (entry["character_id"], entry["required_skill_depot_id"], entry["evidence"]["proud_skill_id"])
            item = unique(i for i in response["items"] if i["status"] == "ok" and i["id"] == identity[0])
            if not item or identity in seen:
                continue
            data = item["data"]
            actor = data["character"]
            if actor["id"] != identity[0] or actor["version_line"] != line:
                continue
            row = _source(entry, data, commit, texts)
            if not row:
                continue
            seen.add(identity)
            row["entry"] = index
            if (actor.get("publication") or {}).get("requires_usage_confirmation") is not False:
                row["requires_usage_confirmation"] = True
            out["items"].append(row)
            if len(json_bytes(out)) > _MAX_BYTES:
                out["items"].pop()
        return out if out["items"] else None
    except ExecutionCancelled:
        raise
    except OPTIONAL_ERRORS:
        return None
