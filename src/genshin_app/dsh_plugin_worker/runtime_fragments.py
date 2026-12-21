"""Shared bounded traversal of definitions reached via one public runtime closure."""
from __future__ import annotations

import json

from genshin_db.runtime_catalog import RuntimeConfigError

from .protocol import WorkerError

MAX_FRAGMENT = 65536
MAX_SCAN = 2 * 1024 * 1024
MAX_DEFINITIONS = 384


def short_text(value):
    return value if isinstance(value, str) and value.strip() and len(value) <= 160 else None


def read_fragment(fetch, db, source, context, pointer="", limit=MAX_FRAGMENT):
    query = {**context, "action": "fragment", "definition_id": source["definition_id"],
             "relative_pointer": pointer, "max_bytes": limit}
    fragment = fetch(db, query)
    origin = fragment.get("source") or {}
    snapshot = fragment.get("snapshot") or {}
    if (not isinstance(origin, dict) or not isinstance(snapshot, dict)
            or any(snapshot.get(k) != context[k] for k in ("version_line", "snapshot_id"))
            or fragment.get("definition_id") != source["definition_id"]
            or origin.get("source_path") != source["source_path"]
            or origin.get("json_pointer") != source["json_pointer"] + pointer):
        raise WorkerError("database_changed", "运行资料与目标定义、片段或快照不符。")
    return query, json.loads(fragment["payload_json"]), fragment["size_bytes"]


def inspect_definitions(fetch, db, closure, context, visit):
    # Prefer small modifiers so a large ability need not be readable as a whole.
    # Parent and modifier definitions can contain the same physical operation.
    definitions = [row for kind in ("modifier", "ability") for row in closure["definitions"]
                   if row["definition_kind"] == kind]
    scanned = oversized = used = 0
    for source in definitions[:MAX_DEFINITIONS]:
        if used >= MAX_SCAN:
            break
        scanned += 1
        try:
            query, payload, size = read_fragment(fetch, db, source, context)
        except RuntimeConfigError as exc:
            if exc.reason != "fragment_too_large":
                raise
            oversized += 1
            continue
        if used + size > MAX_SCAN:
            scanned -= 1
            break
        used += size
        visit(source, query, payload)
    return {"definitions": len(definitions), "inspected": scanned, "oversized": oversized,
            "not_scanned": len(definitions) - scanned}
