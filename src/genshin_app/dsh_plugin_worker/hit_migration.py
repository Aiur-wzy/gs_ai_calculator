"""Move explicitly selected v3 patterns to the native elemental execution path.

The caller owns a detached candidate. A failed check publishes neither a
partial migration nor any of the other declarations in the same fill.
"""
from __future__ import annotations

import copy
from collections import Counter, defaultdict

from genshin_app.agent_chat.native_special_reaction_contracts import (
    with_database_capability_catalog,
)
from genshin_app.agent_chat.sessions import MAX_NATIVE
from genshin_app.equipment.files import fingerprint, json_bytes
from genshin_engine.elemental_schema import APPLICATION, SWIRL_RULESETS
from genshin_engine.mechanics_projection import project_mechanics_inputs
from genshin_engine.mechanics_schema import MECHANICS_SCHEMA
from genshin_engine.mechanics_validation import validate_mechanics_model
from genshin_engine.special_reaction_capabilities import (
    project_special_reaction_party_capabilities,
)
from genshin_engine.special_reaction_integration import (
    validate_special_reaction_bindings,
)

from .fill_events import EventTemplates, _direct_profile, absolute, invalid
from .protocol import WorkerError, fields, identifier, integer

_ORIGIN = "dsh_hit_migration_v1"
_ROOT = "/hit_migration"
_MAX_DIRECT = MECHANICS_SCHEMA["properties"]["special_reaction_events"]["maxItems"]
_MAX_HITS = 40_000
_FILTERS = ("damage_system", "character", "skill", "hit_name", "element")


def _reject(message, path, code="invalid_hit_migration", **details):
    raise WorkerError(code, message, details={"path": path, "writes": False, **details})


def _unique(rows, path):
    indexed = {row["id"]: row for row in rows}
    if len(indexed) != len(rows):
        _reject("已有编号重复。请先更正来源。", path)
    return indexed


def _remaining_patterns(plan):
    """Explain the attempted projection, without changing the plan or counting diagnostics as hits."""
    model = plan["mechanics_model"]
    if not model.get("elemental_model"):
        return {}
    hits = {hit["id"]: hit for hit in plan["manual_template"]["hits"]}
    rows = {}
    for pattern in model.get("hit_patterns", ()):
        hit = hits.get(pattern["prototype_hit_id"])
        if not hit:
            continue
        system = hit.get("damage_system")
        if system in ("stellar", "lunar"):
            destination = "direct"
        elif system == "classic" and hit.get("reaction") is None:
            if pattern.get("application") is not None:
                continue
            destination = "applications"
        else:
            destination = "review_manual_reaction"
        group = rows.setdefault((destination, system), {
            "damage_system": system, "destination": destination, "patterns": 0, "events": 0,
            "sample_pattern_id": pattern["id"][:160]})
        group["patterns"] += 1
        group["events"] += len(pattern["offsets"])
    if not rows:
        return {}
    return {"remaining_patterns": list(rows.values())[:8],
            "remaining_groups_omitted": max(0, len(rows) - 8),
            "hint": "统计的是本次尝试后剩余的模式，未写入。按 hit_groups 核对原稿，在同一次 fill 中补齐"
                    "普通命中的 applications 并将全部星月能力直伤移入 direct。另有手填反应时核实后显式调整。"}


def _first_issue(issues, *, projection=None, ruleset=None):
    if issues:
        row = issues[0]
        detail = {}
        if projection and any(i.get("code") in ("duplicate_reaction", "reference") for i in issues):
            detail = _remaining_patterns(projection)
        if row.get("path") == "elemental_model.swirl_damage" and ruleset in SWIRL_RULESETS:
            detail["hint"] = f"{ruleset} 需要显式声明 elemental_model.swirl_damage，即使队伍里没有风元素。"
        _reject(row["message"][:384], str(row.get("path", _ROOT))[:384],
                issue=row.get("code"), issue_count=len(issues), **detail)


def _validate(plan):
    """Run native projection and qualification checks on a private view only."""
    model, rotation = plan["mechanics_model"], plan["rotation_model"]
    verdict = validate_mechanics_model(model)
    elemental = model.get("elemental_model")
    _first_issue(verdict["issues"], ruleset=elemental.get("ruleset") if isinstance(elemental, dict) else None)
    issues = []
    project_mechanics_inputs(plan["manual_template"], rotation, model, issues)
    _first_issue(issues, projection=plan)
    if not (model.get("special_reaction_model") or model.get("special_reaction_events")):
        return
    abilities = _unique(rotation["abilities"], "/rotation_model/abilities")
    bindings = {}
    for action in rotation["actions"]:
        ability = abilities.get(action["ability_id"])
        if not ability:
            _reject("来源动作引用了缺失的能力。", action["id"])
        bindings[action["id"]] = {
            "ability_id": ability["id"], "character_id": ability["character"],
            "variant": ability.get("variant"), "effective_level": ability.get("effective_level"),
            "start": action["start"], "order": action["order"], "repeat": action["repeat"]}
    projected = {**model, "special_reaction_party_capabilities":
                 project_special_reaction_party_capabilities(plan.get("equipment_inputs", {}))}
    _first_issue(validate_special_reaction_bindings(
        projected, character_ids=[c["id"] for c in plan["manual_template"]["characters"]],
        action_ids=set(bindings), action_bindings=bindings))


def _external_references(value, removed, path=""):
    """Check remaining owners, selectors, anchors and nested extension references."""
    if isinstance(value, dict):
        for key, child in value.items():
            pointer = path + "/" + key.replace("~", "~0").replace("/", "~1")
            if key in removed:
                _reject("仍有外部记录引用待迁移编号。", pointer, identity=key)
            _external_references(child, removed, pointer)
    elif isinstance(value, list):
        for i, child in enumerate(value):
            _external_references(child, removed, path + "/" + str(i))
    elif isinstance(value, str) and value in removed:
        _reject("原型、模式或展开命中仍有外部引用。请先核对引用用途，不能自动改成直伤事件。", path, identity=value)


def _runtime_layers(group, path):
    if "expected_reaction" not in group and "use_runtime_layers" not in group:
        return
    expected = group.get("expected_reaction")
    if group.get("use_runtime_layers") is not True:
        _reject("替换固定层数须显式指定 use_runtime_layers=true 和完整的 expected_reaction。",
                path + "/use_runtime_layers")
    if (not isinstance(expected, dict) or set(expected) != {"type", "layers"}
            or group["where"]["damage_system"] != "stellar"
            or expected["type"] != "stellar_superconduct" or expected["type"] != group["reaction_type"]
            or type(expected["layers"]) is not int or not 0 <= expected["layers"] <= 12):
        _reject("只支持同一星超导反应的固定层数。expected_reaction 只能含 type 和 0 至 12 的整数 layers。",
                path + "/expected_reaction")


def _groups(request):
    fields(request, optional=("applications", "direct"))
    count = 0
    for name in ("applications", "direct"):
        entries = request.get(name, [])
        if not isinstance(entries, list) or len(entries) > 128:
            invalid("请提供最多 128 项的声明数组。", _ROOT + "/" + name)
        for i, group in enumerate(entries):
            path = f"{_ROOT}/{name}/{i}"
            count += 1
            required = ("where", "source", "expected_count")
            if name == "direct":
                fields(group, (*required, "reaction_type", "component", "scaling_stat", "target_id", "area_id"),
                       ("variant", "effective_level", "expected_events", "expected_reaction", "use_runtime_layers"))
                for key in ("reaction_type", "component", "scaling_stat", "target_id", "area_id"):
                    identifier(group[key])
            else:
                fields(group, (*required, "application"), ("expected_application", "expected_events"))
                fields(group["application"], tuple(APPLICATION["required"]), tuple(APPLICATION["properties"]))
            source = group["source"]
            if not isinstance(source, str) or not source.strip() or len(source) > 1024:
                invalid("每组均需有具体来源或假设。", path + "/source")
            integer(group["expected_count"], 1, _MAX_HITS)
            if "expected_events" in group:
                integer(group["expected_events"], 1, _MAX_HITS)
            where = group["where"]
            fields(where, ("damage_system",), (*_FILTERS[1:], "pattern_ids"))
            for key in _FILTERS:
                if key in where:
                    identifier(where[key])
            allowed = ("lunar", "stellar") if name == "direct" else ("classic",)
            if where["damage_system"] not in allowed:
                invalid("直伤迁移只选 stellar 或 lunar，附着只选 classic。", path + "/where/damage_system")
            if name == "direct":
                _runtime_layers(group, path)
            ids = where.get("pattern_ids")
            if "pattern_ids" in where and (not isinstance(ids, list) or not 1 <= len(ids) <= _MAX_HITS
                                            or len({identifier(v) for v in ids}) != len(ids)):
                invalid("pattern_ids 需要非空且不重复的模式编号。", path + "/where/pattern_ids")
            yield name, group, set(ids or ()), path
    if not count:
        invalid("请至少提供一组明确的直伤迁移或普通附着声明。", _ROOT)


def _apply(group, matches, model, path):
    application = group["application"]
    affected = []
    for pattern, hit in matches:
        if hit.get("reaction") is not None:
            _reject("普通命中已有手填反应。请核实后显式删除，不能同时启用附着。", pattern["id"])
        given = pattern.get("application")
        if json_bytes(given) == json_bytes(application):
            continue
        if json_bytes(given) != json_bytes(group.get("expected_application")):
            _reject("原有附着与预期不同。请用 expected_application 指定当前完整声明。",
                    path + "/expected_application", "fill_conflict", pattern_id=pattern["id"])
        pattern["application"] = copy.deepcopy(application)
        affected.append(pattern["id"])
    if not affected:
        return
    note = f"附着档案 {application['profile_id']} 用于 {len(affected)} 个命中模式，首项 {affected[0]}。{group['source']}"
    notes = model.setdefault("assumptions", [])
    if note not in notes:
        notes.append(note)


def _direct(group, signature, action, ability, pattern, hit, path, events, occupied):
    if action.get("repeat") != {"mode": "once"} or action.get("start") is None:
        _reject("直伤为单次事件。请明确展开周期动作及起点。", path, action_id=action["id"])
    if hit["character"] != ability["character"]:
        _reject("伤害角色必须是该动作实际能力的角色。", path, pattern_id=pattern["id"])
    if (hit.get("reaction") is not None and "expected_reaction" not in group
            and hit["reaction"] != {"type": group["reaction_type"]}):
        _reject("不能覆盖原反应或系数。星超导固定层数改用运行时须核对 expected_reaction 并指定 use_runtime_layers=true。",
                path, prototype_id=hit["id"])
    if (hit.get("scaling_stat", group["scaling_stat"]) != group["scaling_stat"]
            or hit.get("reaction_base") or hit.get("snapshot") or hit.get("count", 1) != 1
            or "cast_t" in hit or hit.get("extensions") or "multiplier" not in hit):
        _reject("只转换同一反应族的单次能力倍率。不能覆盖反应系数、层数、属性或丢弃快照和扩展。",
                path, prototype_id=hit["id"])
    if (pattern.keys() - {"id", "action_id", "prototype_hit_id", "offsets", "orders", "report", "target_id"}
            or not pattern.get("report", True) or pattern.get("target_id", group["target_id"]) != group["target_id"]):
        _reject("模式包含不能直接迁移的附着、目标、快照、暴击或统计限制。", path, pattern_id=pattern["id"])
    for key in ("variant", "effective_level"):
        if key in group:
            value = identifier(group[key]) if key == "variant" else integer(group[key], 1, 20)
            if ability.get(key) is not None and ability[key] != value:
                _reject("已声明的能力分支或等级不同。", path + "/" + key, "fill_conflict", ability_id=ability["id"])
            ability[key] = value
    times = [(absolute(action["start"], offset, path), order)
             for offset, order in zip(pattern["offsets"], pattern["orders"], strict=True)]
    origin = {"kind": _ORIGIN, "group_sha256": signature, "prototype_id": hit["id"],
              "pattern_id": pattern["id"], "schedule_sha256": fingerprint(times),
              "original_sha256": fingerprint([hit, pattern]),
              **{key: hit[key] for key in ("skill", "hit_name", "description", "damage_type_ids") if key in hit}}
    if group.get("use_runtime_layers"):
        origin.update(previous_reaction=copy.deepcopy(hit["reaction"]), use_runtime_layers=True)
    base = {"kind": f"direct_{hit['damage_system']}_damage", "action_id": action["id"],
            "area_id": group["area_id"], "target_id": group["target_id"],
            "ability_profile": {
                "profile_id": "migration." + pattern["id"], "profile_revision": 1,
                "authority": "explicit_assumption", "source_refs": [origin],
                "parameters": {"reaction_type": group["reaction_type"], "element": hit["element"],
                               "component": group["component"], "multiplier": hit["multiplier"],
                               "scaling_stat": group["scaling_stat"], "count": 1}}}
    evidence = {"status": "assumed", "source": group["source"]}
    _direct_profile(base, ability, evidence, events.snapshot, path)
    for i, (t, order) in enumerate(times, 1):
        if (t, order) <= (action["start"], action["order"]):
            _reject("迁移的命中必须位于来源动作之后，不能自动调整顺序。", path, pattern_id=pattern["id"])
        if (t, order) in occupied:
            _reject("此时刻和顺序已经有事件。请核对重复来源，不能自动改序。",
                    path, "fill_conflict", pattern_id=pattern["id"], t=t, order=order)
        occupied.add((t, order))
        events.add("special_reaction_events",
                   {**base, **evidence, "id": f"{pattern['id']}:{i}", "t": t, "order": order}, path)


def _prior_migration(model, signature, path):
    """A retry against a newer head must still match every emitted occurrence."""
    schedules = defaultdict(list)
    for event in model.get("special_reaction_events", []):
        refs = (event.get("ability_profile") or {}).get("source_refs", [])
        if not refs or refs[0].get("kind") != _ORIGIN or refs[0].get("group_sha256") != signature:
            continue
        pattern = refs[0].get("pattern_id")
        schedule = schedules[pattern]
        if event["id"] != f"{pattern}:{len(schedule) + 1}":
            _reject("此前迁移的事件身份已变化，请重新核对。", path, "fill_conflict")
        schedule.append((event["t"], event["order"], refs[0].get("schedule_sha256")))
    for values in schedules.values():
        if {row[2] for row in values} != {fingerprint([(t, order) for t, order, _ in values])}:
            _reject("此前迁移的时序已变化，请重新核对。", path, "fill_conflict")
    return schedules


def _check_deliveries(events):
    # Same identity used by the runtime for manual direct damage. Distinct
    # order numbers do not turn repeated delivery into another component.
    seen = {}
    for row in events:
        if row["kind"] not in ("direct_stellar_damage", "direct_lunar_damage"):
            continue
        component = row["ability_profile"]["parameters"]["component"]
        key = (row["action_id"], row["target_id"], row["area_id"], row["t"], component)
        if key in seen:
            _reject("同一动作在相同目标、区域和时刻重复交付同一组件。仅修改编号或顺序不能去重。",
                    "/mechanics_model/special_reaction_events", "fill_conflict",
                    event_id=row["id"], previous_event=seen[key], component=component)
        seen[key] = row["id"]


def migrate_hits(plan, request, session, *, original_hits):
    try:
        return _migrate(plan, request, session, original_hits)
    except WorkerError as error:
        error.details.setdefault("writes", False)
        error.details.setdefault("path", _ROOT)
        raise


def _migrate(plan, request, session, original_hits):
    model = plan.get("mechanics_model") or {}
    if not model.get("elemental_model"):
        _reject("请明确声明元素模型及逐击附着。动态星月还需要 v4 和对应的特殊反应模型。", "/mechanics_model/elemental_model")
    if "special_reaction_party_capabilities" in model:
        _reject("角色资格由资料库投影，不能由输入指定。", "/mechanics_model/special_reaction_party_capabilities")
    template, rotation = plan["manual_template"], plan["rotation_model"]
    if not rotation.get("initial_frontline"):
        _reject("请先明确初始前台角色，才能检查队列。", "/rotation_model/initial_frontline")
    hits = _unique(template.get("hits", []), "/manual_template/hits")
    original = {hit["id"]: hit.get("reaction") for hit in original_hits}
    patterns = _unique(model["hit_patterns"], "/mechanics_model/hit_patterns")
    actions = _unique(rotation["actions"], "/rotation_model/actions")
    abilities = _unique(rotation["abilities"], "/rotation_model/abilities")
    owners = Counter(p["prototype_hit_id"] for p in patterns.values())
    owners.update(e["hit_id"] for e in model["hit_events"])
    count, size = len(model["hit_events"]), 0
    slots = Counter()
    for p in patterns.values():
        hit = hits.get(p["prototype_hit_id"])
        if not hit or not p["offsets"] or len(p["orders"]) != len(p["offsets"]):
            _reject("模式需引用有效原型，偏移与顺序须一一对应。", p["id"])
        count += len(p["offsets"])
        size += len(json_bytes(hit)) * len(p["offsets"])
        if count > _MAX_HITS or size > MAX_NATIVE * 2:
            _reject("展开命中超过验证容量，请拆分输入。", p["id"])
        action = actions.get(p["action_id"])
        if not action or action.get("start") is None:
            _reject("模式缺少动作或明确起点。", p["id"])
        slots.update((absolute(action["start"], offset), order)
                     for offset, order in zip(p["offsets"], p["orders"], strict=True))
    application_bytes = 0
    events = EventTemplates({}, session.database_snapshot)
    existing = model.get("special_reaction_events", [])
    occupied = {slot for slot, n in slots.items() if n > 1}
    occupied.update((a["start"], a["order"]) for a in actions.values())
    occupied.update((hits[e["hit_id"]]["t"], e["order"]) for e in model["hit_events"] if e["hit_id"] in hits)
    for rows in (existing, rotation["events"], model.get("application_events", []), model["condition_events"],
                 model.get("target_status_events", []), model.get("elemental_state_events", [])):
        occupied.update((e.get("t"), e.get("order")) for e in rows)
    selected, migrated, removed, selected_actions = set(), set(), set(), set()
    summary = []
    updated = set()
    for kind, group, ids, path in _groups(request):
        where = group["where"]
        matches = [(p, hits[p["prototype_hit_id"]]) for p in patterns.values()
                   if (not ids or p["id"] in ids)
                   and all(hits[p["prototype_hit_id"]].get(k) == where[k] for k in _FILTERS if k in where)]
        signature = fingerprint(group)
        prior = _prior_migration(model, signature, path) if kind == "direct" else {}
        if prior and matches:
            _reject("同一声明既有旧直伤事件又有待迁移原型，请核对重复来源。", path, "fill_conflict")
        names = {p["id"] for p, _ in matches} | prior.keys()
        total = sum(len(p["offsets"]) for p, _ in matches) + sum(map(len, prior.values()))
        if (len(names) != group["expected_count"] or ids and names != ids
                or "expected_events" in group and total != group["expected_events"]):
            _reject("模式或展开次数不符合预期。请核对选择器和原始命中。", path, "fill_selection_changed",
                    actual=len(names), expected=group["expected_count"], actual_events=total)
        if selected.intersection(names):
            _reject("同一模式不能由多组迁移或补充。", path)
        selected.update(names)
        for p, hit in matches:
            if owners[hit["id"]] != 1:
                _reject("原型还被其他模式或独立命中使用，不能单独迁移。", path, prototype_id=hit["id"])
            if group.get("use_runtime_layers"):
                # A default or attack inserted in this fill cannot supply evidence for the previous input.
                old = json_bytes(group["expected_reaction"])
                if json_bytes(original.get(hit["id"])) != old or json_bytes(hit.get("reaction")) != old:
                    _reject("草稿原反应与 expected_reaction 不一致。请核对该组原型，必要时拆组。",
                            path + "/expected_reaction", "fill_conflict", prototype_id=hit["id"])
        summary.append({"kind": kind, "patterns": len(names), "events": total, "already_migrated": bool(prior)})
        if group.get("use_runtime_layers"):
            summary[-1].update(previous_reaction=group["expected_reaction"], use_runtime_layers=True)
        if kind == "applications":
            application_bytes += len(json_bytes(group["application"])) * len(matches)
            if application_bytes > MAX_NATIVE:
                _reject("展开附着声明超过原生输入容量。", path + "/application")
            _apply(group, matches, model, path)
            continue
        if len(existing) + len(events.rows["special_reaction_events"]) + (0 if prior else total) > _MAX_DIRECT:
            _reject(f"迁移后星月操作超过原生上限 {_MAX_DIRECT}。", path)
        for p, hit in matches:
            action = actions.get(p["action_id"])
            if not action or action["ability_id"] not in abilities:
                _reject("模式没有唯一的动作和能力。", path, pattern_id=p["id"])
            ability = abilities[action["ability_id"]]
            if any(k in group and ability.get(k) is None for k in ("variant", "effective_level")):
                updated.add(ability["id"])
            _direct(group, signature, action, ability, p, hit, path, events, occupied)
            migrated.add(p["id"])
            removed.add(hit["id"])
            selected_actions.add(action["id"])

    if any(a["ability_id"] in updated and a["id"] not in selected_actions for a in actions.values()):
        _reject("其他动作共用本次补齐的能力。请先用 actions 明确选择所有关联动作。", _ROOT)
    if migrated:
        template["hits"] = [h for h in hits.values() if h["id"] not in removed]
        model["hit_patterns"] = [p for p in patterns.values() if p["id"] not in migrated]
        emitted = events.rows["special_reaction_events"]
        _external_references(plan, removed | migrated | {e["id"] for e in emitted})
        _check_deliveries([*existing, *emitted])
        events.publish(plan)
    with_database_capability_catalog(session.db_path, lambda: _validate(plan))
    return {"direct_patterns": len(migrated), "direct_events": len(events.rows["special_reaction_events"]),
            "review": "直伤以 damage.reaction 交付。请实算核对实际附着、领域生效时点和收益筛选。",
            "groups": summary[:16], "groups_omitted": max(0, len(summary) - 16)}
