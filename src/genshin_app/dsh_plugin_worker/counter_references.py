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


def counter_groups(db, closure, request, offset, limit, *, examples=False):
    context = {k: closure["snapshot"][k] for k in ("snapshot_id", "version_line")}
    key = request.get("key")
    if "key" in request and not short_text(key):
        raise WorkerError("invalid_request", "key 请使用目录给出的计数名称。")
    abilities = {a["definition_id"]: a for a in closure["definitions"] if a["definition_kind"] == "ability"}
    seen, rows = set(), defaultdict(list)
    steps = {}
    skipped = 0

    def visit(source, query, payload):
        nonlocal skipped
        if examples and source["definition_kind"] == "modifier" and isinstance(payload, dict):
            mixins = payload.get("modifierMixins")
            for i, mixin in enumerate(mixins if isinstance(mixins, list) else []):
                seq = mixin.get("modifierNameSteps") if isinstance(mixin, dict) else None
                if isinstance(seq, list) and 1 < len(seq) <= 32 and all(short_text(s) for s in seq):
                    steps[source["definition_id"]] = {**query, "relative_pointer": f"/modifierMixins/{i}/modifierNameSteps"}
                    break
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
    result = {"status": "references" if entries else "no_reachable_reference",
            "mode": "counter_writes" if key is not None else "additive_counters",
            "key": key, "scan": scan, "total": len(entries), "offset": offset, "items": page,
            "next_request": {**context_request, "offset": end} if end < len(entries) else None}
    if examples and key is None:
        try:
            result["examples"] = _examples(db, context, entries, rows, steps)
        except (KeyError, TypeError, IndexError, OverflowError):
            # A malformed optional projection must not invalidate a complete
            # catalog. Snapshot, cancellation and permission errors propagate.
            result["examples"] = {"status": "no_sample", "items": [], "game_facts_verified": False,
                                  "reason": "无法核对样例字段，请按目录中的 detail_request 读取。"}
    return result


def _examples(db, context, entries, rows, steps):
    """Sample distinctive writes from this same bounded scan. Never simulate the counter."""
    from genshin_app.equipment.files import json_bytes

    def signature(sample):
        def scalar(value):
            if isinstance(value, dict):
                return value.get("literal", value.get("ability_default", value.get("expression", "?")))
            return value
        return tuple(scalar(sample.get(k)) for k in ("operation", "value", "minValue", "maxValue",
                                                      "interval", "useLimitRange"))

    timed, stepped = [], []
    for entry in entries:
        ops = rows[entry["key"]]
        if any(r[4]["definition_id"] in steps for r in ops):
            stepped.append(entry)
        elif any(r[1] is not None and r[0]["$type"] == "AddGlobalValue" for r in ops):
            timed.append(entry)
    cache, items = {}, []
    for entry in timed[:1] + stepped[:1] + entries:
        if len(items) == 2:
            break
        key = entry["key"]
        if any(s["key"] == key for s in items):
            continue
        ops = rows[key]
        # Prefer an Add with a timer, then a different Add. Preserve original
        # detail indexes. A "set" or "clear" is never reported as a gain.
        order = sorted(range(len(ops)), key=lambda i: (ops[i][0]["$type"] != "AddGlobalValue",
                                                        ops[i][1] is None, i))
        samples, unresolved = [], []
        for i in order:
            node, timer, query, owner, source = ops[i]
            if owner and owner["definition_id"] not in cache and len(cache) >= 2:
                owner = None
            detail = _detail(db, context, cache, node, timer, query, owner, source)
            sample = {k: detail[k] for k in ("operation", "value", "minValue", "maxValue",
                                              "interval", "useLimitRange") if k in detail}
            deferred = node["$type"] == "AddGlobalValue" and sample.get("value", {}).get("status") == "unresolved"
            if deferred:
                if len(unresolved) < 2 and not any(signature(sample) == signature(prev) for _, prev in unresolved):
                    unresolved.append((i, sample))
                continue
            if any(signature(sample) == signature(prev) for _, prev in samples):
                continue
            samples.append((i, sample))
            if len(samples) == 2:
                break
        samples.extend(unresolved[:2 - len(samples)])
        indexes = [i for i, _ in samples]
        start = 0 if max(indexes) < 8 else min(indexes)
        if start > 10000:
            continue
        read = {**entry["detail_request"], "offset": start, "limit": 8}
        item = {"key": key, "total": len(ops), "detail_request": read,
                "samples": [{"index": i, **s} for i, s in samples if start <= i < start + 8]}
        if start:
            item.update(prefix_omitted=True, first_request={**read, "offset": 0})
        for i, row in enumerate(ops):
            lookup = steps.get(row[4]["definition_id"])
            if lookup:
                item["steps"] = {"write_index": i, "fragment_request": lookup}
                break
        items.append(item)
    out = {"status": "partial" if items else "no_sample", "items": items, "game_facts_verified": False,
           "usage": "样本按原行 index 回查，非时间顺序。见 scan 的跳过项。同名可能不同目标。"
                    "同修饰器步进表可能含空位。零间隔、上限、默认值和步数不能证明收益或命中次数。"}
    while items and len(json_bytes(out)) > 2560:
        items.pop()
        out["status"] = "limited"
    return out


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
