"""Inspect and rebind selected application attempts, preserving all unselected inputs."""
from __future__ import annotations

from collections import defaultdict
from copy import deepcopy

from genshin_app.equipment.files import fingerprint, json_bytes
from genshin_engine.elemental import validate_elemental_model

from .hit_groups import _ITEM_BUDGET, _index, _label, _rows
from .protocol import WorkerError, fields, identifier, integer


def _fail(text, **details):
    raise WorkerError("icd_selection_invalid", text, details={"writes": False, **details})


def _groups(plan, individual):
    if not isinstance(plan, dict) or not all(isinstance(plan.get(k), dict)
                                             for k in ("rotation_model", "manual_template")):
        _fail("请先准备含动作的原生方案。")
    model = plan.get("mechanics_model") or {}
    if not isinstance(model, dict) or not isinstance(model.get("elemental_model", {}), dict):
        _fail("请先核对原生方案的 elemental_model。")
    elemental = model.get("elemental_model") or {}
    profiles = _index(elemental, "profiles")
    hits = _index(plan["manual_template"], "hits")
    actions = _index(plan["rotation_model"], "actions", "ability_id")
    abilities = _index(plan["rotation_model"], "abilities", "character")
    batches = defaultdict(list)
    skipped = 0
    for kind, ref in (("hit_patterns", "prototype_hit_id"), ("hit_events", "hit_id"), ("application_events", None)):
        for index, row in enumerate(_rows(model, kind)):
            app = row.get("application")
            if not isinstance(app, dict) or not app.get("landed") or app.get("attempted") is False:
                continue
            profile = profiles.get(_label(app.get("profile_id")))
            if not profile or profile.get("application") != "apply":
                continue
            action = actions.get(_label(row.get("action_id")), {})
            ability = abilities.get(action.get("ability_id"), {})
            hit = hits.get(_label(row.get(ref))) if ref else None
            count = len(row["offsets"]) if kind == "hit_patterns" and isinstance(row.get("offsets"), list) else 1
            actor = _label(ability.get("character"))
            if (not actor or not count or app["landed"] is not True or not _label(app.get("target_id"))
                    or (ref and (not hit or hit.get("element") != profile.get("element")
                                 or hit.get("character") != actor))):
                skipped += 1
                continue
            # No implicit coalescing of standalone applications, anonymous hits or different variants.
            info = {"character": actor, "action_type_id": _label(ability.get("action_type_id")),
                    "variant": _label(ability.get("variant")), "kind": kind, "profile_id": profile["id"],
                    "target": app["target_id"], "area": _label(app.get("area_id")),
                    "element": _label(profile.get("element")), "skill": _label((hit or {}).get("skill")),
                    "hit_name": _label((hit or {}).get("hit_name"))}
            if (individual or not info["hit_name"] or not info["skill"] or not info["action_type_id"]
                    or info["variant"] != ability.get("variant") or info["area"] != app.get("area_id")):
                info["record"] = index
            key = tuple(info.items())
            batches[key].append((index, row, count, profile))
    return batches, skipped


def _selection(key, batch):
    # Include the underlying input positions and their original application references.
    return fingerprint([dict(key), batch[0][3], [(i, row) for i, row, _, _ in batch]])


def inspect_icd_groups(plan, query):
    fields(query, ("view",), ("individual", "character", "offset", "limit"))
    offset = integer(query.get("offset", 0), 0, 100_000)
    limit = integer(query.get("limit", 16), 1, 64)
    individual = query.get("individual", False)
    if type(individual) is not bool:
        _fail("individual 应为布尔值。")
    actor = identifier(query["character"]) if "character" in query else None
    batches, skipped = _groups(plan, individual)
    elemental = (plan.get("mechanics_model") or {}).get("elemental_model") or {}
    positions = {p["id"]: i for i, p in enumerate(elemental.get("profiles", []))}
    selected = [(key, rows) for key, rows in batches.items() if actor is None or dict(key)["character"] == actor]
    if offset > len(selected):
        _fail("offset 超出分组数。")
    items, size = [], 0
    for key, batch in selected[offset:offset + limit]:
        index, first, _, profile = batch[0]
        item = {**dict(key), "digest": _selection(key, batch), "records": len(batch),
                "attempts_before_repeat": sum(row[2] for row in batch),
                "first_action": _label(first.get("action_id")), "first_index": index,
                "profile_index": positions[profile["id"]], "profile_digest": fingerprint(profile),
                "gauge_units": profile.get("gauge_units"), "icd": profile.get("icd")}
        size += len(json_bytes(item)) + 1
        if size > _ITEM_BUDGET:
            break
        items.append(item)
    if offset < len(selected) and not items:
        _fail("当前分组过大，请逐条核对原始附着档案。")
    end = offset + len(items)
    return {"view": "icd_groups", "authority": "declarations_only", "individual": individual,
            "total": len(selected), "items": items, "unresolved_in_plan": skipped,
            "next_offset": end if end < len(selected) else None}


def split_icd(plan, request):
    fields(request, ("source", "icd_splits"), ("expected_input_fingerprint", "individual"))
    individual = request.get("individual", False)
    specs = request["icd_splits"]
    if type(individual) is not bool or not isinstance(specs, list) or not 1 <= len(specs) <= 24:
        _fail("请从 icd_groups 选择 1 至 24 项修订，individual 与查询保持相同。")
    batches, _ = _groups(plan, individual)
    available = {_selection(k, rows): rows for k, rows in batches.items()}
    changes, additions = [], []
    for i, spec in enumerate(specs):
        fields(spec, ("groups", "icd"))
        tags, icd = spec["groups"], spec["icd"]
        if not isinstance(tags, list) or not 1 <= len(tags) <= 64 or not isinstance(icd, dict):
            _fail("groups 应包含 1 至 64 个原分组 digest，icd 为新的附着冷却规则。")
        if icd.get("kind") not in ("sequence", "standard", "timer_counter", "none"):
            _fail("请明确指定附着规则。")
        if icd["kind"] != "none" and not all(isinstance(icd.get(k), str) and icd[k].strip()
                                             for k in ("counter_tag", "rule_group")):
            _fail("请分别给出共享计数标签 counter_tag 和规则组 rule_group。")
        selected = []
        for tag in tags:
            rows = available.pop(identifier(tag), None)
            if not rows:
                _fail("选区重复、过期或不完整，请重新读取 icd_groups。", path=f"/icd_splits/{i}/groups")
            selected.extend(rows)
        original = selected[0][3]
        if any(row[3] is not original and row[3] != {**original, "id": row[3]["id"]} for row in selected):
            _fail("同一项修订只能合并原规则、元素量和来源等均相同的档案。其他档案请分项填写。")
        if original.get("icd") == icd:
            _fail("所选档案已有相同规则，无需拆分。")
        target = "icd." + fingerprint([original["id"], tags, icd])[:24]
        additions.append({**original, "id": target, "icd": deepcopy(icd), "source": request["source"], "status": "assumed"})
        changes.append((selected, target))
    elemental = plan["mechanics_model"]["elemental_model"]
    old = {json_bytes(error) for error in validate_elemental_model(elemental)}
    pending = {**elemental, "profiles": elemental["profiles"] + additions}
    introduced = [error for error in validate_elemental_model(pending) if json_bytes(error) not in old]
    if introduced:
        reason = "新增附着规则未通过引擎校验，原方案保持不变。"
        if any(issue.get("code") == "icd_rule_group_conflict" for issue in introduced):
            reason += ("同一规则组不能同时声明不同序列。核对 icd_groups 的所有引用。若整组都要修正，"
                       "用 patch 更新 /mechanics_model/elemental_model/profiles/{profile_index}/icd "
                       "及对应依据，保留共享计数。仅部分命中不同则先确认其独立规则。")
        _fail(reason,
              issues=[{k: str(err[k])[:256] for k in ("code", "path", "message") if k in err}
                      for err in introduced[:3]])
    elemental["profiles"] = pending["profiles"]
    for selected, target in changes:
        for _, row, _, _ in selected:
            row["application"] = {**row["application"], "profile_id": target}
    return {"records": sum(len(rows) for rows, _ in changes),
            "attempts_before_repeat": sum(r[2] for rows, _ in changes for r in rows),
            "source_profiles_unchanged": True, "new_profiles": [target for _, target in changes]}
