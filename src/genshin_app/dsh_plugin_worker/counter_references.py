"""Navigate changes to named ability counters without inferring activation or timing."""
from __future__ import annotations

from collections import Counter, defaultdict

from genshin_db.runtime_catalog import RuntimeConfigError
from genshin_db.runtime_queries import query_runtime_public

from .protocol import WorkerError
from .runtime_fragments import inspect_definitions, read_fragment, short_text

COUNTER_GUIDE = ("按 key 列出发现加法的运行计数器。用 detail_request 核对增加、设置、清除、原始上限和计时。"
                 "同名键可能分属不同目标。interval 仅指相应回调的调度间隔，起点、持续时间、次数、"
                 "命中条件和实际解锁均需核对。参数可能被等级或其他效果覆盖。缺少字段不代表零。")
_WRITES = ("AddGlobalValue", "SetGlobalValue", "ClearGlobalValue")


def _operations(node, pointer="", interval=None):
    if isinstance(node, dict):
        if node.get("$type") in _WRITES:
            yield pointer, node, interval
        for field, part in node.items():
            child = pointer + "/" + field.replace("~", "~0").replace("/", "~1")
            # Only the immediate timer callback gets its parent's interval.
            timer = None
            if field == "onThinkInterval" and "thinkInterval" in node:
                timer = node["thinkInterval"], pointer + "/thinkInterval"
            yield from _operations(part, child, timer)
    elif isinstance(node, list):
        for i, part in enumerate(node):
            yield from _operations(part, pointer + "/" + str(i), interval)


def _project(value, parameters):
    if type(value) in (float, int):
        return {"literal": value}
    name = short_text(value)
    if not name:
        return {"status": "unresolved"}
    number = parameters.get(name)
    if type(number) in (float, int):
        return {"expression": name, "ability_default": number}
    return {"expression": name, "status": "unresolved"}


def counter_groups(db, closure, request, offset, limit):
    context = {k: closure["snapshot"][k] for k in ("snapshot_id", "version_line")}
    key = request.get("key")
    if "key" in request and not short_text(key):
        raise WorkerError("invalid_request", "key 请使用目录给出的计数名称。")
    abilities = {a["definition_id"]: a for a in closure["definitions"] if a["definition_kind"] == "ability"}
    seen, rows = set(), defaultdict(list)
    skipped = 0

    def visit(source, query, payload):
        nonlocal skipped
        for pointer, node, interval in _operations(payload):
            identity = source["source_path"], source["json_pointer"] + pointer
            if identity in seen:
                continue
            seen.add(identity)
            name = short_text(node.get("key"))
            if not name or len(pointer) > 1024:
                skipped += 1
                continue
            # Use the actual containing ability, never a global name lookup.
            aid = source["definition_id"] if source["definition_kind"] == "ability" else source.get("owner_definition_id")
            ability = abilities.get(aid)
            if ability and (source["source_path"] != ability["source_path"]
                            or not identity[1].startswith(ability["json_pointer"] + "/")):
                ability = None
            rows[name].append((node, interval, {**query, "relative_pointer": pointer}, ability, source))

    scan = inspect_definitions(query_runtime_public, db, closure, context, visit)
    scan["unclassified_writes"] = skipped
    context_request = {**request, **context}
    if key is None:
        entries = []
        for name, operations in rows.items():
            counts = Counter(row[0]["$type"] for row in operations)
            if counts["AddGlobalValue"]:
                limited = sum(1 for row in operations if row[0].get("useLimitRange") is True)
                entries.append({"key": name, "writes": dict(counts), "limited_writes": limited,
                                "detail_request": {**context_request, "key": name, "offset": 0}})
        entries.sort(key=lambda row: (-row["limited_writes"], -row["writes"]["AddGlobalValue"], row["key"]))
    else:
        entries = rows.get(key, [])
    if offset > len(entries):
        raise WorkerError("invalid_request", "offset 超过本次计数资料的范围。")
    page = entries[offset:offset + limit]
    if key is not None:
        # At most one small parameters read per owner on this page.
        cache = {}
        page = [_detail(db, context, cache, *row) for row in page]
    end = offset + len(page)
    return {"status": "references" if entries else "no_reachable_reference",
            "mode": "counter_writes" if key is not None else "additive_counters",
            "key": key, "scan": scan, "total": len(entries), "offset": offset, "items": page,
            "next_request": {**context_request, "offset": end} if end < len(entries) else None}


def _detail(db, context, cache, node, interval, query, ability, source):
    info = {"operation": node["$type"], "fragment_request": query,
            "definition": short_text(source.get("exact_key"))}
    values = {}
    if ability:
        aid = ability["definition_id"]
        if aid not in cache:
            try:
                req, payload, _ = read_fragment(query_runtime_public, db, ability, context, "/abilitySpecials", 16384)
                cache[aid] = req, payload if isinstance(payload, dict) else {}
            except RuntimeConfigError as exc:
                if exc.reason not in ("not_found", "fragment_too_large"):
                    raise
                cache[aid] = None, {}
        req, values = cache[aid]
        info["ability"] = short_text(ability.get("exact_key"))
        if req:
            info["defaults_request"] = req
    for field in ("value", "minValue", "maxValue"):
        if field in node:
            info[field] = _project(node[field], values)
    if "useLimitRange" in node and type(node["useLimitRange"]) is bool:
        info["useLimitRange"] = node["useLimitRange"]
    if interval is not None:
        info["interval"] = _project(interval[0], values)
        info["timer_request"] = {**query, "relative_pointer": interval[1]}
    return info
