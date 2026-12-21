"""Read-only navigation from reachable definitions to application rules.

Use the public runtime interface for all source reads. An attack node may be
conditional, repeated, overridden or never executed. It is not a hit count.
"""
from __future__ import annotations

import json

from genshin_app.equipment.files import fingerprint
from genshin_db.runtime_action_resource import ELEMENT_NAMES
from genshin_db.runtime_catalog import RuntimeConfigError
from genshin_db.runtime_queries import query_runtime_public

from .protocol import WorkerError
from .runtime_fragments import inspect_definitions, short_text

ATTACK_GUIDE = ("按原始攻击节点分组。先核对 example 中的攻击分支和倍率表达式，再用 fragment_request 查原文。"
                "tag 是计数标签，group 是规则名。sequence 仅指附着通道，reset_seconds 指重置时间。"
                "节点数不代表命中次数。父条件、技能映射、共享计数及触发仍待核实。缺记录不代表无附着冷却。"
                "确认对应攻击后可在 fill 档案用 icd={kind:from_attack,character:角色键,icd_ref:本行引用,"
                "counter_tag:实际共享计数标签}，自动抄入完整序列和重置时间。")


def _nodes(value, pointer=""):
    if isinstance(value, dict):
        for key, part in value.items():
            path = pointer + "/" + key.replace("~", "~0").replace("/", "~1")
            if key == "attackInfo" and isinstance(part, dict) and isinstance(part.get("attackProperty"), dict):
                yield path, part
            yield from _nodes(part, path)
    elif isinstance(value, list):
        for i, part in enumerate(value):
            yield from _nodes(part, pointer + "/" + str(i))


def _get(db, query):
    row = query_runtime_public(db, query)
    if any(row["snapshot"][k] != query[k] for k in ("snapshot_id", "version_line")):
        raise WorkerError("database_changed", "攻击节点或附着组的快照已变化。")
    return row


def _rule(db, group, context):
    query = {**context, "action": "attenuation_profile", "group": group, "channel": "application"}
    try:
        row = _get(db, query)
    except RuntimeConfigError as exc:
        if exc.reason not in ("not_found", "ambiguous_reference", "unsupported_source"):
            raise
        return {"rule_status": exc.reason, "rule_request": query}
    if row["group"] != group:
        raise WorkerError("database_changed", "返回的附着规则组与请求不符。")
    info = {"rule_status": row["execution"]["status"], "rule_request": query,
            "rule_fingerprint": row["content_fingerprint"]}
    if info["rule_status"] == "ready":
        projection = row["projection"]
        info.update(sequence=projection["durability_sequence"],
                    reset_seconds=projection["reset_cycle_seconds_rounded"])
    return info


def _collect(db, closure, context):
    seen, groups = set(), {}
    skipped = 0

    def visit(source, query, payload):
        nonlocal skipped
        for pointer, node in _nodes(payload):
            identity = source["source_path"], source["json_pointer"] + pointer
            if identity in seen:
                continue
            seen.add(identity)
            props = node["attackProperty"]
            tag = short_text(node.get("attenuationTag"))
            group = short_text(node.get("attenuationGroup"))
            if not group or len(pointer) > 1024:
                skipped += 1
                continue
            element = short_text(props.get("elementType"))
            key = group, tag, element
            if key not in groups:
                raw = props.get("damagePercentage")
                example = {"definition": short_text(source.get("exact_key")), "relative_pointer": pointer,
                           "definition_id": query["definition_id"]}
                if raw is not None and len(json.dumps(raw, ensure_ascii=False).encode("utf-8")) <= 320:
                    example["raw_damage_expression"] = raw
                groups[key] = {"group": group, "tag": tag, "element": element, "node_count": 0,
                               "example": example, "fragment_request": {**query, "relative_pointer": pointer}}
            groups[key]["node_count"] += 1

    scan = inspect_definitions(query_runtime_public, db, closure, context, visit)
    return list(groups.values()), {**scan, "unclassified_nodes": skipped}


def _selected(db, groups, context, request, positions):
    rules = {}
    for index in positions:
        if index >= len(groups):
            continue
        group = groups[index]
        name = group["group"]
        if name not in rules:
            rules[name] = _rule(db, name, context)
        item = {**group, **rules[name]}
        if item["rule_status"] == "ready" and item["element"] in ELEMENT_NAMES:
            # Use the offset only to locate a candidate. Verify all semantics
            # against a fresh read for the actual actor, never just the offset.
            key = [context, request.get("character_id"), request.get("constellation"), item]
            item["icd_ref"] = f"{index}." + fingerprint(key)[:24]
        yield item


def attack_groups(db, closure, request, offset, limit):
    context = {k: closure["snapshot"][k] for k in ("snapshot_id", "version_line")}
    groups, evidence = _collect(db, closure, context)
    if offset > len(groups):
        raise WorkerError("invalid_request", "offset 超出攻击来源分组，请从第一页重新核实。")
    items = list(_selected(db, groups, context, request, range(offset, min(offset + limit, len(groups)))))
    end = offset + len(items)
    return {"status": "references" if groups else "no_reachable_reference", "scan": evidence, "items": items,
            "offset": offset, "group_count": len(groups), "attack_binding": "not_evaluated",
            "next_request": {**request, **context, "offset": end} if end < len(groups) else None}


def resolve_attacks(db, selection, positions):
    """Collect a character's runtime closure once even for non-contiguous rows."""
    from .runtime_reference import _origins

    def selected(database, closure, request, offset, limit):
        context = {k: closure["snapshot"][k] for k in ("snapshot_id", "version_line")}
        groups, _ = _collect(database, closure, context)
        return {"items": list(_selected(database, groups, context, request, sorted(positions)))}

    rows = _origins(db, selection, usage=ATTACK_GUIDE, project=selected)["items"]
    return {row["icd_ref"]: row for row in rows if "icd_ref" in row}
