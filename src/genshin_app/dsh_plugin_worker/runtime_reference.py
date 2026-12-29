"""Navigate a selected entity's runtime evidence via the public database API."""
from __future__ import annotations

from genshin_db.equipment_queries import equipment_read_session
from genshin_db.runtime_catalog import RuntimeConfigError
from genshin_db.runtime_energy_generation import related_energy_references
from genshin_db.runtime_queries import query_runtime_public
from genshin_db.runtime_request_contracts import runtime_contracts

from .energy_references import trigger_evidence
from .protocol import WorkerError, fields, integer

_GUIDANCE = ("items 是角色入口可达引用。source_candidates 单列同文件的其他产球操作，未证实技能、命座或形态可触发。"
             "按 trigger_evidence 核对攻击标签、分支、目标与前后台。duration 是修饰器时长，不能直接当成产球冷却。"
             "count 仅为单次操作参考，不是每轮期望。候选不可相加，缺引用不等于零。"
             "用 runtime 查 fragment_request 原文或 runtime_request 完整资料。未知条件列为假设。")


def runtime_guide(request):
    fields(request, optional=("action",))
    contract = runtime_contracts()
    actions = contract["actions"]
    if "action" not in request:
        return {"actions": sorted(actions), "next": "用 request.action 按名称查当前库的必填字段及类型。"}
    key = request["action"]
    if not isinstance(key, str) or key not in actions:
        raise WorkerError("invalid_request", "运行资料没有该操作。请按 actions 中的名称查询。",
                          details={"actions": sorted(actions)})
    return {"action": key, **actions[key]}


def runtime_call(api, request):
    reply = api.query_runtime(request)
    if (request.get("action") == "attack_metadata_profile" and reply.get("code") == 0
            and isinstance(reply.get("data"), dict) and not reply["data"].get("candidates")):
        return {**reply, "next_lookup": "当前映射没有候选。用 view=attack_origins，request 给角色 character_id、"
                "实际 constellation 和相同 version_line，按攻击节点核实附着组和计数标签。"}
    if reply.get("code") != 1 or reply.get("reason") not in ("runtime_request_invalid", "runtime_query_failed"):
        return reply
    name = request.get("action")
    guide = runtime_guide({})
    if isinstance(name, str) and name in guide["actions"]:
        guide = runtime_guide({"action": name})
    if name == "energy_generation_profile":
        guide["lookup"] = ("没有 origin_reference_id 时，用 view=energy_origins，request 填整数 character_id、"
                           "constellation。角色 ID 和技能 ID 都不能代替产球引用。")
    return {**reply, "request_guide": guide}


def _project(db, ref, line, snapshot_id):
    ask = {"action": "energy_generation_profile", "origin_reference_id": ref["reference_id"],
           "snapshot_id": snapshot_id, "version_line": line}
    origin = {"definition_id": ref["from_definition_id"], "pointer": ref["json_pointer"],
              "runtime_request": ask}
    try:
        profile = query_runtime_public(db, ask)
    except RuntimeConfigError as exc:
        if exc.reason != "unsupported_source":
            raise
        return {**origin, "status": "unsupported_source", "message": str(exc)[:240]}
    if (profile["snapshot"]["snapshot_id"] != snapshot_id or profile["snapshot"]["version_line"] != line
            or profile["selection"]["origin_reference_id"] != ref["reference_id"]
            or any(profile["origin"]["reference"][k] != ref[k]
                   for k in ("reference_id", "source_path", "from_definition_id", "json_pointer"))):
        raise WorkerError("database_changed", "引用或快照与入口不一致，请重新查询。")
    projection = profile["reference_projection"]
    # Unresolved dynamic terms are never promoted to an expected mean.
    sample = {k: projection[k] for k in ("status", "field_states", "mapping_status", "evidence_tier",
                                         "raw_values", "formula")
              if k in projection}
    if sample.get("status") == "ready":
        sample.update({k: projection[k] for k in ("count", "unit", "particle_type")})
    return {**origin, "reference_projection": sample,
            "trigger_evidence": trigger_evidence(profile["origin"], {"version_line": line, "snapshot_id": snapshot_id}),
            **{k: profile[k] for k in ("status", "source_status", "whole_source_status", "execution_support",
                                       "source_fingerprint", "content_fingerprint", "parent_semantics")}}


def energy_origins(db, request):
    return _origins(db, request, usage=_GUIDANCE, optional=("scope",))


def _siblings(db, closure, request, offset, limit):
    snapshot = closure["snapshot"]
    line, sid = snapshot["version_line"], snapshot["snapshot_id"]
    result = related_energy_references(db, closure)
    refs = result.pop("references")
    if offset > len(refs):
        raise WorkerError("invalid_request", "offset 超出同源候选数量，请从第一页重新核实。")
    items = [{**_project(db, ref, line, sid), "source_path": ref["source_path"],
              "reachability": "unverified"} for ref in refs[offset:offset + limit]]
    end = offset + len(items)
    return {**result, "matched_by": "same_avatar_ability_source", "execution_support": "not_evaluated",
            "reference_count": len(refs), "items": items, "offset": offset,
            "next_request": ({**request, "scope": "source_candidates", "snapshot_id": sid, "offset": end}
                             if end < len(refs) else None)}


def attack_origins(db, request):
    from .attack_references import ATTACK_GUIDE, attack_groups

    return _origins(db, request, usage=ATTACK_GUIDE, project=attack_groups)


def counter_origins(db, request):
    from functools import partial

    from .counter_references import COUNTER_GUIDE, counter_groups

    if not isinstance(request, dict) or "examples" not in request:
        return _origins(db, request, usage=COUNTER_GUIDE, project=counter_groups, optional=("key",))
    if request["examples"] is not True or "key" in request or request.get("offset", 0) != 0:
        raise WorkerError("invalid_request", "仅在第一页计数目录可指定 examples=true。详情及翻页请去掉此字段。")
    base = {k: v for k, v in request.items() if k != "examples"}
    result = _origins(db, base, usage=COUNTER_GUIDE, project=partial(counter_groups, examples=True))
    if "examples" not in result:
        result["examples"] = {"status": "no_roots", "game_facts_verified": False, "items": []}
    return result


def _origins(db, request, *, usage, project=None, optional=()):
    fields(request, ("character_id", "constellation"), ("version_line", "offset", "limit", "snapshot_id", *optional))
    character = {"id": integer(request["character_id"], 1, 2**31 - 1),
                 "constellation": integer(request["constellation"], 0, 6)}
    offset = integer(request.get("offset", 0), 0, 10_000)
    limit = integer(request.get("limit", 6), 1, 8)
    line = request.get("version_line", "release")
    if line not in ("release", "beta"):
        raise WorkerError("invalid_request", "version_line 应为 release 或 beta。")
    scope = request.get("scope", "reachable")
    if scope not in ("reachable", "source_candidates"):
        raise WorkerError("invalid_request", "scope 应为 reachable 或 source_candidates。")
    sel = {"action": "roots", "characters": [character], "version_line": line}
    if "snapshot_id" in request:
        sel["snapshot_id"] = request["snapshot_id"]
    with equipment_read_session(db):
        root = query_runtime_public(db, sel)
        sid = root["snapshot"]["snapshot_id"]
        data = {"selection": character, "snapshot_id": sid, "version_line": line,
                "owner_publication": root["owner_publication"], "root_status": root["status"],
                "root_issue_count": len(root["issues"]), "root_issues": root["issues"][:4],
                "root_fingerprint": root["content_fingerprint"], "root_count": len(root["roots"]),
                "execution_support": "not_evaluated", "whole_source_status": "partial",
                "usage": usage}
        if not root["roots"]:
            return {**data, "status": "no_roots", "items": []}
        closure = query_runtime_public(db, {"action": "closure", "roots": root["roots"],
                                            "snapshot_id": sid, "version_line": line})
        if closure["snapshot"]["snapshot_id"] != sid or closure["snapshot"]["version_line"] != line:
            raise WorkerError("database_changed", "角色与运行资料快照不一致，请重新查询。")
        if project is not None:
            return {**data, "closure_fingerprint": closure["closure_fingerprint"],
                    "truncated": closure["truncated"], "unresolved": len(closure["unresolved"]),
                    **project(db, closure, request, offset, limit)}
        refs = [row for row in closure["references"] if row["field_name"] == "configID"]
        if scope == "source_candidates":
            return {**data, "status": "source_candidates", "closure_fingerprint": closure["closure_fingerprint"],
                    "truncated": closure["truncated"], "unresolved": len(closure["unresolved"]),
                    "source_candidates": _siblings(db, closure, request, offset, limit)}
        if offset > len(refs):
            raise WorkerError("invalid_request", "offset 超出可达的引用数量，请从第一页重新核实。")
        items = [_project(db, row, line, sid) for row in refs[offset:offset + limit]]
        next_offset = offset + len(items)
        if offset == 0:
            data["source_candidates"] = _siblings(db, closure, request, 0, min(2, limit))
        return {**data, "status": "references" if refs else "no_reachable_reference",
                "closure_fingerprint": closure["closure_fingerprint"], "truncated": closure["truncated"],
                "unresolved": len(closure["unresolved"]), "reference_count": len(refs), "items": items,
                "offset": offset, "next_request": ({**request, "snapshot_id": sid, "offset": next_offset}
                                                   if next_offset < len(refs) else None)}
