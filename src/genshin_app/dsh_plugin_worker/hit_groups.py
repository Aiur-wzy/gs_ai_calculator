"""Read-only summaries of existing native hit patterns for a later explicit fill."""
from __future__ import annotations

from collections import Counter, defaultdict
from copy import deepcopy

from genshin_app.equipment.files import json_bytes

from .fill_events import absolute
from .hit_migration import _FILTERS, _MAX_HITS
from .protocol import WorkerError, fields, identifier, integer

_KEYS = {"skill": ("character", "skill"), "hit_name": ("character", "hit_name"),
         "character": ("character",), "element": ("element",), "pattern": (), "damage_system": ()}
_ITEM_BUDGET = 24 * 1024  # Leave space below the host's 32 KiB envelope for metadata and the worker reply.


def _invalid(message):
    raise WorkerError("invalid_diagnostic_query", message, details={"writes": False})


def _rows(source, key, *references):
    rows = source.get(key, [])
    if not isinstance(rows, list) or len(rows) > _MAX_HITS:
        _invalid(f"请核对 {key} 的数组结构和长度。")
    for row in rows:
        if not isinstance(row, dict) or any(not isinstance(row.get(k), str) for k in references):
            _invalid(f"请核对 {key} 里的编号和引用。")
    return rows


def _index(source, key, *references):
    rows = _rows(source, key, "id", *references)
    indexed = {row["id"]: row for row in rows}
    if len(indexed) != len(rows):
        _invalid(f"{key} 有重复编号，请先核对。")
    return indexed


def _label(value):
    if isinstance(value, str) and 0 < len(value) <= 256 and value.isprintable():
        return value
    return None


def _selector(where, patterns, individual):
    if not individual and all(_label(v) for v in where.values()):
        return where
    # Never silently drop a missing or oversized field and thereby broaden the selection.
    if len(patterns) <= 8 and all(_label(p["id"]) for p in patterns) and _label(where["damage_system"]):
        return {"damage_system": where["damage_system"], "pattern_ids": [p["id"] for p in patterns]}
    return None


def _common(item, key, values):
    value = next(values)
    encoded = json_bytes(value)
    if len(encoded) > 768:
        item.setdefault("omitted_fields", []).append(key)
    elif any(json_bytes(other) != encoded for other in values):
        item.setdefault("mixed_fields", []).append(key)
    elif value is not None:
        item[key] = deepcopy(value)


def _group(where, patterns, hits, actions, abilities, owners, *, individual):
    records = [hits[p["prototype_hit_id"]] for p in patterns]
    selected = {p["action_id"]: actions.get(p["action_id"], {}) for p in patterns}
    bindings = [abilities.get(a.get("ability_id"), {}) for a in selected.values()]
    item = {"where": _selector(where, patterns, individual), "expected_count": len(patterns),
            "expected_events": sum(len(p["offsets"]) for p in patterns),
            "sample_pattern_id": _label(patterns[0]["id"]), "action_count": len(selected),
            "shared_prototypes": len({h["id"] for h in records if owners[h["id"]] > 1}),
            "missing_variant": sum(not a.get("variant") for a in bindings),
            "missing_effective_level": sum(a.get("effective_level") is None for a in bindings),
            "same_time_conflicts": 0, "unresolved_patterns": 0, "first_t": None}
    if item["where"] is None:
        item["selector_issue"] = "分组字段为空或过长，请换分组或读取原模式编号。"
    if individual:
        item.update({key: _label(records[0].get(key)) for key in ("character", "skill", "hit_name")})
    for key in ("reaction", "element", "scaling_stat"):
        _common(item, key, (h.get(key) for h in records))
    for key in ("variant", "effective_level"):
        _common(item, key, (a.get(key) for a in bindings))
    _common(item, "application", (p.get("application") for p in patterns))
    direct = where["damage_system"] in ("stellar", "lunar")
    seen = {}
    for p in patterns:
        action_id = p["action_id"]
        action = selected[action_id]
        if (action.get("repeat") != {"mode": "once"} or action.get("ability_id") not in abilities
                or not p["offsets"] or len(p["offsets"]) != len(p["orders"])
                or any(type(order) is not int for order in p["orders"])):
            item["unresolved_patterns"] += 1
            continue
        try:
            times = [absolute(action.get("start"), t) for t in p["offsets"]]
        except WorkerError:
            item["unresolved_patterns"] += 1
            continue
        for t, order in zip(times, p["orders"], strict=True):
            if item["first_t"] is None or item["first_t"] > t:
                item["first_t"] = t
            # Direct delivery ignores order. Separate ordinary contacts may share a timestamp.
            slot = (action_id, t, None if direct else order)
            if slot in seen:
                item["same_time_conflicts"] += 1
                if "same_time_example" not in item:
                    item["same_time_example"] = {"t": t, "action_id": _label(action_id),
                                                 "pattern_ids": [_label(seen[slot]), _label(p["id"])]}
            else:
                seen[slot] = p["id"]
    return item


def inspect_hit_groups(plan, request):
    fields(request, ("view",), ("group_by", "where", "offset", "limit"))
    by = identifier(request.get("group_by", "skill"))
    if by not in _KEYS:
        _invalid("请按 damage_system、skill、hit_name、character、element 或 pattern 分组。")
    filters = request.get("where", {})
    fields(filters, optional=_FILTERS)
    for value in filters.values():
        identifier(value)
    offset = integer(request.get("offset", 0), 0, _MAX_HITS)
    limit = integer(request.get("limit", 16), 1, 64)
    if (not isinstance(plan, dict) or plan.get("kind") != "genshin-plan" or plan.get("plan_version") != 3
            or not isinstance(plan.get("manual_template"), dict) or not isinstance(plan.get("rotation_model"), dict)):
        raise WorkerError("authoring_native_plan_required", "请先准备含动作的原生 v3 方案。", details={"writes": False})
    rotation = plan["rotation_model"]
    model = plan.get("mechanics_model")
    if model is None:  # A prepared board can have actions before its first hit declaration.
        model = {}
    if not isinstance(model, dict):
        _invalid("请先检查 mechanics_model。")
    hits = _index(plan["manual_template"], "hits")
    actions = _index(rotation, "actions", "ability_id")
    abilities = _index(rotation, "abilities")
    patterns = _index(model, "hit_patterns", "prototype_hit_id", "action_id")
    standalone = _rows(model, "hit_events", "hit_id")
    owners = Counter(p["prototype_hit_id"] for p in patterns.values())
    owners.update(e["hit_id"] for e in standalone)
    groups = defaultdict(list)
    individual = by == "pattern"
    keys = ("damage_system", *_KEYS[by])
    matched = occurrences = 0
    for p in patterns.values():
        hit = hits.get(p["prototype_hit_id"])
        if (not hit or not isinstance(p.get("offsets"), list) or not isinstance(p.get("orders"), list)
                or any(k in hit and not isinstance(hit[k], str) for k in _FILTERS)):
            _invalid("请核对命中模式的原型、偏移、顺序和筛选字段。")
        if any(hit.get(k) != v for k, v in filters.items()):
            continue
        values = tuple((key, hit.get(key)) for key in keys)
        groups[(values, p["id"] if individual else None)].append(p)
        matched += 1
        occurrences += len(p["offsets"])
        if occurrences > _MAX_HITS:
            _invalid("展开命中数超过上限，请用 where 缩小范围。")
    if offset > len(groups):
        _invalid("offset 超出分组总数，请按 next_offset 翻页。")
    items, used = [], 0
    for (values, _), batch in list(groups.items())[offset:offset + limit]:
        item = _group({**filters, **dict(values)}, batch, hits, actions, abilities, owners, individual=individual)
        size = len(json_bytes(item)) + 1
        if used + size > _ITEM_BUDGET:
            if not items:
                _invalid("该组摘要过大，请换用更短的筛选字段。")
            break
        used += size
        items.append(item)
    end = offset + len(items)
    return {"view": "hit_groups", "authority": "declarations_only", "group_by": by,
            "total": len(groups), "offset": offset, "next_offset": end if end < len(groups) else None,
            "matched_patterns": matched, "matched_events": occurrences, "items": items,
            "independent_hit_events": len(standalone), "unlinked_prototypes": len(hits.keys() - owners.keys()),
            "scope": "仅统计 hit_patterns 及其偏移，不代表实际执行。缺少分支和等级按动作计。"
                     "同动作同刻的直伤若共用目标和区域，须核实不同组件。混合字段请拆组再核对。"}
