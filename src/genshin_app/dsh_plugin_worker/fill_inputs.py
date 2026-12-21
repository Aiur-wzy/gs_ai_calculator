"""Complete explicitly selected v3 draft rows using native declarations only."""
from __future__ import annotations

import copy
import re
from collections import Counter

from genshin_app.agent_chat.sessions import MAX_NATIVE
from genshin_app.authoring_assistance import _counts
from genshin_app.authoring_fragments import _attack, _native_fragment
from genshin_app.equipment.files import fingerprint, input_view, json_bytes
from genshin_app.equipment.schema import HEALING_STATS
from genshin_app.input_editing import execution_issues, prepare_input_edit
from genshin_app.whiteboard_schema import MAX_ACTIONS, PANEL_KEYS
from genshin_engine.damage_report_window import CONTRACT

from .authoring import _limited
from .fill_events import (
    COLLECTIONS,
    EventTemplates,
    misplaced_buff,
    validate_special_model,
)
from .fill_events import absolute as _absolute
from .fill_events import invalid as _invalid
from .fill_events import micros as _time
from .fill_events import relative_order as _order
from .handoff_notes import refresh_enemy_note
from .protocol import WorkerError, fields, identifier, integer
from .prototype_fields import complete_prototypes, declaration_summary
from .rotation_advice import action_inputs


def _conflict(path):
    raise WorkerError("fill_conflict", "已有声明与补入值冲突。请检查该位置，需替换时用 patch 明确修改。",
                      details={"path": path, "writes": False})


def _action_fields(value, path, required, optional=()):
    """Locate bad fields in the caller's template, never in the expanded draft."""
    try:
        fields(value, required, optional)
    except WorkerError as error:
        # Never copy arbitrary keys or contents from a malformed request to hints.
        keys = set(value) if isinstance(value, dict) else set()
        unknown = keys.difference(required, optional)
        details = {**error.details, "path": path, "writes": False,
                   "missing": [name for name in required if name not in keys],
                   "unsupported_count": len(unknown)}
        evidence = sorted(unknown.intersection({"source", "status"}))
        message = "请按 path 检查对应对象的必填和可选字段。"
        if evidence:
            details["misplaced"] = [f"{path}/{k}" for k in evidence]
            message = "请把依据合并到 request.source，再移除 misplaced 中的字段。补入状态由工具记录。"
        raise WorkerError(error.code, message, details=details) from error


def _array(value, path):
    if not isinstance(value, list):
        _invalid("请提供数组。", path)
    return value


def _index(rows, path):
    result = {}
    for index, row in enumerate(rows):
        if row["id"] in result:
            _invalid("已有身份重复，请先修正原生输入。", path)
        result[row["id"]] = (row, f"{path}/{index}")
    return result


def _find(rows, identity, path):
    if identifier(identity) not in rows:
        _invalid("未找到唯一对应的原生输入，请核对当前角色或动作编号。", path)
    return rows[identity]


def _selection_list(values, field):
    path = "select/" + field
    if not 1 <= len(_array(values, path)) <= MAX_ACTIONS:
        _invalid(f"选择器数组须包含 1 至 {MAX_ACTIONS} 项。", path)
    checked = [integer(v, 1, MAX_ACTIONS) if field == "turns" else identifier(v) for v in values]
    if len(set(checked)) != len(checked):
        _invalid("选择器数组不得重复。", path)
    return checked


def _segment_rows(rows, segment, action, turns):
    pattern = re.compile(rf"{re.escape(segment)}\.([1-9][0-9]{{0,3}})\.{re.escape(action)}")
    found = {int(m[1]): row for name, row in rows.items() if (m := pattern.fullmatch(name))}
    if not found:
        _invalid(f"动作段 {segment} 不含动作 {action}，请检查组合或改用 ids。", "select")
    for turn in turns if turns is not None else found:
        if turn not in found or turn > MAX_ACTIONS:
            _invalid(f"动作段 {segment} 的 {action} 缺少指定轮次 {turn}。", "select/turns")
        yield found[turn]


def _select(rows, selector, path="/select"):
    """Explicit ordered union for identical recipes whose segment-local names differ."""
    if not isinstance(selector, dict) or "parts" not in selector:
        return _select_part(rows, selector, path)
    _action_fields(selector, path, ("parts",))
    parts = _array(selector["parts"], path + "/parts")
    if not 1 <= len(parts) <= MAX_ACTIONS:
        _invalid(f"parts 必须包含 1 至 {MAX_ACTIONS} 个明确选择器。", path + "/parts")
    matched = {}
    for index, part in enumerate(parts):
        pointer = f"{path}/parts/{index}"
        if not isinstance(part, dict) or "parts" in part:
            _invalid("parts 每项须为单层选择器，不支持嵌套。", pointer)
        for item in _select_part(rows, part, pointer):
            identity = item[0]["id"]
            if identity in matched or len(matched) >= MAX_ACTIONS:
                _invalid("不同 parts 选中了相同动作或超过容量，请核对各段和轮次。", pointer)
            matched[identity] = item
    return list(matched.values())


def _select_part(rows, selector, path):
    if isinstance(selector, dict) and "id" in selector:
        _action_fields(selector, path, ("id",))
        return [_find(rows, selector["id"], "select/id")]
    if isinstance(selector, dict) and "ids" in selector:
        _action_fields(selector, path, ("ids",))
        return [_find(rows, name, f"select/ids/{i}") for i, name in enumerate(_selection_list(selector["ids"], "ids"))]
    if isinstance(selector, dict) and ("segments" in selector or "actions" in selector):
        _action_fields(selector, path, ("segments", "actions"), ("turns",))
        segments = _selection_list(selector["segments"], "segments")
        actions = _selection_list(selector["actions"], "actions")
    else:
        _action_fields(selector, path, ("segment", "action"), ("turns",))
        segments, actions = [identifier(selector["segment"])], [identifier(selector["action"])]
    turns = _selection_list(selector["turns"], "turns") if "turns" in selector else None
    if len(segments) * len(actions) * (len(turns) if turns else 1) > MAX_ACTIONS:
        _invalid(f"选择器组合超过 {MAX_ACTIONS} 项，请拆分。", "select")
    matched = {}
    for segment in segments:
        for action in actions:
            for item in _segment_rows(rows, segment, action, turns):
                identity = item[0]["id"]
                if identity in matched or len(matched) >= MAX_ACTIONS:
                    _invalid("不同组合重复选中同一动作或超出上限，请改用明确的 ids。", "select")
                matched[identity] = item
    return list(matched.values())


def _set(row, key, value, path, *, replace=False):
    if key in row and row[key] == value and type(row[key]) is not bool and type(value) is not bool:
        return
    if row.get(key) is not None and not replace:
        _conflict(f"{path}/{key}")
    row[key] = copy.deepcopy(value)


def _stamp(row, evidence, ready):
    if ready and row.get("status") in (None, "pending"):
        row.update(evidence)


def _cooldowns(rotation, requested):
    path = "/rotation_model/initial_cooldowns"
    rows = rotation.setdefault("initial_cooldowns", [])
    known = {(a["character"], a["cooldown"]["group"]): a["cooldown"]
             for a in rotation["abilities"] if a.get("cooldown")}
    by_key = {(r["character"], r["group"]): r for r in rows}
    if len(by_key) != len(rows):
        _conflict(path)
    # Explicit opt-in only. The exact set is determined after switch
    # ownership and this batch's ability declarations have been resolved.
    if requested == "all_declared_ready":
        if not known:
            _invalid("尚无已声明的冷却组。请先声明动作 cooldown，也可同批提交。", path)
        requested = [{"character": actor, "group": group, "ready_in": []} for actor, group in known]
    for index, entry in enumerate(_array(requested, "initial_cooldowns")):
        fields(entry, ("character", "group", "ready_in"))
        key = (identifier(entry["character"]), identifier(entry["group"]))
        if key not in known:
            raise WorkerError("invalid_fill", "初始冷却的角色和组未共同出现。切换组属于切出者。"
                              "请先声明对应动作的 cooldown，或仅填写已声明的组。", details={
                                  "path": f"{path}/{index}", "writes": False,
                                  "character": key[0], "group": key[1],
                                  "declared": [{"character": a, "group": g} for a, g in list(known)[:16]],
                                  "omitted": max(0, len(known) - 16)})
        ready = _array(entry["ready_in"], "initial_cooldowns/ready_in")
        times = [_time(value, "initial_cooldowns/ready_in") for value in ready]
        charges = known[key].get("charges")
        if times != sorted(times) or (charges is not None and len(times) > charges):
            _invalid("初始恢复队列须按时间递增，且不能超过本组最大次数。", path)
        if key in by_key:
            _set(by_key[key], "ready_in", ready, path)
        else:
            by_key[key] = copy.deepcopy(entry)
            rows.append(by_key[key])


def _actor(plan, rotation, spec, evidence, database):
    fields(spec, ("id",), ("stats", "panel_reference", "element", "energy_capacity", "initial_energy", "expected_panel"))
    identity = spec["id"]
    template = plan["manual_template"]
    actor, base = _find(_index(rotation["characters"], "/rotation_model/characters"), identity, "characters/id")
    character, path = _find(_index(template["characters"], "/manual_template/characters"), identity, "characters/id")
    stats = spec.get("stats", {})
    selection = None
    replacing = "expected_panel" in spec
    if replacing and "panel_reference" not in spec:
        _invalid("expected_panel 仅供选择完整参考面板时换配。", path + "/stats")
    if "panel_reference" in spec:
        from .panel_selection import panel_guard, resolve_panel

        if "stats" in spec:
            _invalid("手填 stats 与选择 panel_reference 只能使用一项。", path + "/stats")
        try:
            stats, provenance, selection = resolve_panel(plan, spec, database)
        except WorkerError as exc:
            if replacing or exc.code != "fill_conflict":
                raise
            raise WorkerError(exc.code, str(exc) + " 核对后把 expected_panel 和新面板编号放在同一角色项，"
                              "先预览 panel_selections[].replacement。无需删除旧来源或分开改充能。",
                              details={**exc.details, "actor": identity,
                                       "expected_panel": panel_guard(plan, character, actor)}) from exc
        gear = plan["equipment_inputs"][identity]
        unknown = {"origin": "unknown", "entered_by": "unknown"}
        _set(gear, "panel_provenance", provenance, f"/equipment_inputs/{identity}",
             replace=replacing or gear.get("panel_provenance") == unknown)
    fields(stats, optional=(*PANEL_KEYS, *HEALING_STATS, "dmg_bonus"))
    if replacing:
        # Full replacement removes an obsolete goblet bonus/healing stat too.
        # All edits are to fill's detached copy until the entire request passes.
        character["stats"] = {}
    for key, value in stats.items():
        current = character.setdefault("stats", {})
        if key == "dmg_bonus":
            if not isinstance(value, dict):
                _invalid("dmg_bonus 需要按元素列出明确数值。", path + "/stats/dmg_bonus")
            if selection is not None:
                # An empty map is part of the exact reference-panel fingerprint.
                current.setdefault("dmg_bonus", {})
            for element, bonus in value.items():
                _set(current.setdefault("dmg_bonus", {}), element, bonus, path + "/stats/dmg_bonus")
        else:
            _set(current, key, value, path + "/stats")
    for key in ("element", "energy_capacity", "initial_energy"):
        if key in spec:
            _set(actor, key, spec[key], base)
    if "energy_recharge" in stats:
        _set(actor, "energy_recharge", stats["energy_recharge"], base, replace=replacing)
    _stamp(actor, evidence, all(actor.get(k) is not None for k in
                                ("element", "energy_capacity", "initial_energy", "energy_recharge")))
    return selection


def _spend(action, ability, spec, evidence, existing, path):
    _action_fields(spec, path, ("offset", "order"))
    energy = ability.get("energy")
    if not isinstance(energy, dict) or "delivery" in energy or any(energy.get(k) is None for k in ("required", "amount")):
        _invalid("显式扣能需在能力上声明 required 和 amount。自动扣能不能再加消耗事件。", "spend")
    event = {"id": action["id"] + ".spend", "type": "energy_spend",
             "t": _absolute(action["start"], spec["offset"]), "order": _order(action, spec["offset"], spec["order"]),
             "action_id": action["id"], "character": ability["character"],
             "repeat": {"mode": "once"}, **energy, **evidence}
    if action["id"] in existing and existing[action["id"]] != event:
        _conflict("/rotation_model/events")
    return event


def _hit(plan, action, ability, attack, evidence, path, icd_sources):
    _action_fields(attack, path, ("id", "prototype_hit", "offsets", "orders"), ("application", "application_profile"))
    name = action["id"] + "." + identifier(attack["id"])
    prototype = attack["prototype_hit"]
    if not isinstance(prototype, dict) or prototype.keys() & {"id", "t", "character"}:
        _invalid("原型的 id、t 和 character 由选择的动作和首个偏移确定。", "prototype_hit")
    if "variant" in prototype:
        _invalid("variant 是能力分支。填在 actions[] 内，与 select 同级。命中使用 skill 和 hit_name。",
                 "prototype_hit/variant")
    offsets = _array(attack["offsets"], "offsets")
    orders = _array(attack["orders"], "orders")
    if not offsets or len(offsets) != len(orders) or any(type(value) is not int for value in orders):
        _invalid("每个命中均需明确偏移 offsets 和对应的整数 orders。", "attacks")
    for offset in offsets:
        _time(offset, "offsets")
    pattern = {"id": name, "action_id": action["id"], "offsets": offsets,
               "orders": [_order(action, offset, order) for offset, order in zip(offsets, orders, strict=True)]}
    payload = {"prototype_hit": {**prototype, "id": name + ".prototype", "character": ability["character"],
                                 "t": _absolute(action["start"], offsets[0])},
               "hit_pattern": pattern}
    if "application" in attack:
        link = attack["application"]
        if not isinstance(link, dict) or not {"landed", "target_id"} <= link.keys():
            _invalid("附着需明确 target_id 与 landed。", path + "/application")
        pattern["application"] = dict(link)
    if "application_profile" in attack:
        profile = attack["application_profile"]
        if not isinstance(profile, dict):
            _invalid("请用对象提供附着档案。", path + "/application_profile")
        if "application" not in pattern:
            _invalid("附着档案需同时提供 application，填写 target_id 与 landed。", path + "/application")
        misplaced = [f"{path}/application_profile/{k}" for k in ("source", "status") if k in profile]
        if misplaced:
            raise WorkerError("invalid_fill", "请把附着依据合并到 request.source，再移除 misplaced 中的字段。"
                              "工具会记录假设状态。", details={"writes": False, "path": path + "/application_profile",
                                                        "misplaced": misplaced})
        payload["application_profile"] = {"id": name + ".application", **profile, **evidence}
        icd_sources.apply(payload["application_profile"], evidence["source"], ability["character"])
        pattern["application"].setdefault("profile_id", payload["application_profile"]["id"])
    # Same append/conflict/link semantics as attack_bundle. Expand on one
    # private plan, avoiding a full-plan copy per action on long rotations.
    _attack(plan, payload, name)


def _switch_sources(plan, actions, abilities):
    """A whiteboard switch names the destination. The ledger needs the departing actor."""
    handoff = (plan.get("extensions") or {}).get("whiteboard_handoff")
    if not isinstance(handoff, dict) or not isinstance(handoff.get("board"), dict):
        return {}
    intents = {row["id"]: row["character"] for row in handoff["board"].get("actions", [])
               if row.get("action_type_id") == "action.switch"}
    mapped = {row["native_action_id"]: intents[row["board_action_id"]] for row in handoff.get("action_map", [])
              if row.get("board_action_id") in intents}
    if not mapped:
        return {}
    rotation = plan["rotation_model"]
    frontline = rotation.get("initial_frontline")
    actors = {row["id"] for row in rotation["characters"]}
    switches = [action for action, _ in actions.values()
                if action.get("ability_id") in abilities
                and abilities[action["ability_id"]][0].get("action_type_id") == "action.switch"]
    result = dict.fromkeys(mapped)
    if (frontline not in actors or any(row.get("repeat") != {"mode": "once"} or row.get("switch_to") not in actors
            or type(row.get("start")) not in (int, float) or type(row.get("order")) is not int for row in switches)
            or len({(row["start"], row["order"]) for row in switches}) != len(switches)):
        return result
    # Only explicit switch targets advance the frontline. A non-switch
    # action by another character is an input error, never an implicit swap.
    for row in sorted(switches, key=lambda a: (a["start"], a["order"])):
        if mapped.get(row["id"]) == row["switch_to"]:
            result[row["id"]] = frontline
        frontline = row["switch_to"]
    return result


def _actions(plan, rotation, templates, evidence, snapshot, talents, icd_sources):
    actions = _index(rotation["actions"], "/rotation_model/actions")
    abilities = _index(rotation["abilities"], "/rotation_model/abilities")
    switch_from = _switch_sources(plan, actions, abilities)
    switches = []
    existing = {row["action_id"]: row for row in rotation["events"] if row.get("type") == "energy_spend"}
    selected, changed_abilities, events, byte_count = {}, set(), EventTemplates(evidence, snapshot), 0
    for i, spec in enumerate(templates):
        root = f"/actions/{i}"
        _action_fields(spec, root, ("select",), ("occupation", "switch_after", "cooldown", "energy", "spend",
                                                "attacks", "variant", "effective_level", "talent_source", *COLLECTIONS))
        matches = _select(actions, spec["select"], root + "/select")
        actors = {_find(abilities, row["ability_id"], path + "/ability_id")[0]["character"] for row, path in matches}
        spec = talents.resolve(spec, actors, root)
        byte_count += len(matches) * len(json_bytes(spec))
        if byte_count > MAX_NATIVE or len(selected) + len(matches) > MAX_ACTIONS:
            _invalid("模板展开超过原生输入容量，请拆分。", "actions")
        for action, path in matches:
            if action["id"] in selected:
                _invalid("不同模板选中了同一动作，请合并为一项。", path)
            selected[action["id"]] = action
            if action.get("repeat") != {"mode": "once"} or action.get("start") is None:
                _invalid("只补入有明确起点的单次动作，周期动作请用原生配方。", path)
            ability, base = _find(abilities, action["ability_id"], path + "/ability_id")
            previous = copy.deepcopy(ability)
            if action["id"] in switch_from:
                owner = switch_from[action["id"]]
                if owner is None:
                    _invalid("请先明确 initial_frontline、每次切换的目标及唯一的起点与顺序。周期切换请用原生编辑。", path)
                if owner != ability.get("character"):
                    # prepare temporarily uses the destination in this pending
                    # field. Never rewrite a supplied actor or shared ability.
                    if (ability.get("status") != "pending" or ability.get("character") != action["switch_to"]
                            or ability["id"] != "wb.ability." + action["id"]):
                        _conflict(base + "/character")
                    ability["character"] = owner
                switches.append({"action_id": action["id"], "from": owner, "to": action["switch_to"]})
            if "variant" in spec:
                _set(ability, "variant", identifier(spec["variant"]), base)
            if "effective_level" in spec:
                _set(ability, "effective_level", integer(spec["effective_level"], 1, 20), base)
            for key, field in (("occupation", "occupation_end"), ("switch_after", "switch_allowed_at")):
                if key in spec:
                    if key == "switch_after" and spec[key] == "occupation_end":
                        # An explicit same-end declaration, per selected action.
                        # Never infer the end from the next input or edit an
                        # already supplied, earlier cancel time.
                        value = action.get("occupation_end")
                        if value is None or _time(value, path + "/occupation_end") < _time(action["start"], path + "/start"):
                            _invalid("请先提供有效的动作占用时长，再令可切人时点与结束时点相同。",
                                     root + "/switch_after")
                    else:
                        value = _absolute(action["start"], spec[key])
                    _set(action, field, value, path)
            if "occupation" in spec or "switch_after" in spec:
                _stamp(action, evidence, all(action.get(k) is not None for k in ("occupation_end", "switch_allowed_at")))
            if "cooldown" in spec or "energy" in spec:
                for key in ("cooldown", "energy"):
                    if key in spec:
                        if spec[key] is not None:
                            if key == "cooldown":
                                _action_fields(spec[key], root + "/cooldown", ("group",),
                                               ("duration", "start", "charges", "recovery"))
                                identifier(spec[key]["group"])
                            else:
                                _action_fields(spec[key], root + "/energy", ("required", "amount"), ("delivery",))
                        if ability.get("status") != "pending" and key in ability and ability[key] != spec[key]:
                            _conflict(f"{base}/{key}")
                        _set(ability, key, spec[key], base)
                # A pending null can mean unknown. Require explicit nulls to
                # declare no cooldown/cost before advancing an ability.
                _stamp(ability, evidence, all(k in spec or ability.get(k) is not None for k in ("cooldown", "energy")))
            if previous != ability:
                changed_abilities.add(ability["id"])
            if "spend" in spec:
                spend = _spend(action, ability, spec["spend"], evidence, existing, root + "/spend")
                events.add("rotation_events", spend, root + "/spend")
            for j, attack in enumerate(_array(spec.get("attacks", []), root + "/attacks")):
                _hit(plan, action, ability, attack, evidence, f"{root}/attacks/{j}", icd_sources)
            events.expand(action, ability, spec, root)
    if any(a["ability_id"] in changed_abilities and a["id"] not in selected for a in rotation["actions"]):
        _invalid("同一能力还被未选中的动作使用。请明确选中全部关联动作或通过 patch 调整。", "actions")
    return list(selected), events.publish(plan), switches


def _event_gaps(plan, model, special):
    switches = model.get("special_reaction_model")
    if special and not switches:
        yield {"code": "special_reaction_model_missing", "path": "/mechanics_model/special_reaction_model",
               "message": "需明确声明适用的星月模型和资格来源，事件模板不会开启反应或证明队伍资格。"}
    elif special and isinstance(switches, dict) and isinstance(switches.get("replacements"), dict):
        checked = set()
        for row in special:
            kind = row.get("kind")
            family = {"lunar_bloom_consume": "lunar_bloom", "lunar_bloom_reserve_grant": "lunar_bloom",
                      "stellar_resource_operation": "stellar_superconduct"}.get(kind)
            if family is None:
                family = ((row.get("ability_profile") or {}).get("parameters") or {}).get("reaction_type")
            if not family or (family, kind) in checked:
                continue
            checked.add((family, kind))
            path = "/mechanics_model/special_reaction_model/replacements/" + family
            selected = switches["replacements"].get(family) or {}
            if not selected.get("enabled"):
                yield {"code": "special_switch_disabled", "path": path}
            elif kind == "stellar_resource_operation" and not (selected.get("mechanics") or {}).get("periodic_resource"):
                yield {"code": "stellar_resource_config_missing", "path": path + "/mechanics/periodic_resource"}
    if special and not plan["manual_template"].get("hits"):
        yield {"code": "check_resolved_hits", "path": "/manual_template/hits",
               "message": "请预检核对组合是否能生成非空命中，勿为绕过检查虚构普通伤害。"}
    if (special or model.get("application_events")) and not model.get("elemental_model"):
        yield {"code": "elemental_model_missing", "path": "/mechanics_model/elemental_model"}


def _gaps(plan):
    rotation = plan["rotation_model"]
    if not rotation.get("initial_frontline"):
        yield {"code": "initial_frontline_required", "path": "/rotation_model/initial_frontline"}
    initial = {(row["character"], row["group"]) for row in rotation.get("initial_cooldowns", [])
               if row.get("ready_in") is not None}
    for ability in rotation["abilities"]:
        cd = ability.get("cooldown")
        if cd:
            key = (ability["character"], cd["group"])
            if key not in initial:
                yield {"code": "initial_cooldown_missing", "path": "/rotation_model/initial_cooldowns",
                       "message": f"{key[0]} 的 {key[1]} 缺初始恢复队列。仅确定全就绪时填 ready_in: []。"}
                initial.add(key)
    for key in ("characters", "abilities", "actions"):
        for i, row in enumerate(rotation[key]):
            if row.get("status") == "pending":
                yield {"code": "pending_" + key, "path": f"/rotation_model/{key}/{i}", "message": row["id"]}
    for i, row in enumerate(plan["manual_template"]["characters"]):
        missing = [k for k in PANEL_KEYS[:7] if row.get("stats", {}).get(k) is None]
        if missing:
            yield {"code": "unknown_panel", "path": f"/manual_template/characters/{i}/stats", "message": ", ".join(missing)}
    report = rotation.get("damage_report") or {}
    if report.get("mode") == "last_active_damage" and not (report.get("active_hit_ids") or report.get("active_operation_ids")):
        yield {"code": "damage_anchor_missing", "path": "/rotation_model/damage_report"}
    model = plan.get("mechanics_model") or {}
    special = model.get("special_reaction_events", [])
    yield from _event_gaps(plan, model, special)
    linked = {r.get("action_id") for key in ("hit_events", "hit_patterns") for r in model.get(key, [])}
    linked.update(r.get("action_id") for r in special if r.get("kind") in ("direct_lunar_damage", "direct_stellar_damage"))
    paid = {row.get("action_id") for row in rotation["events"] if row.get("type") == "energy_spend"}
    abilities = {row["id"]: row for row in rotation["abilities"]}
    for action in rotation["actions"]:
        ability = abilities.get(action["ability_id"], {})
        energy = ability.get("energy")
        if energy and not energy.get("delivery") and action["id"] not in paid:
            yield {"code": "energy_spend_missing", "action_id": action["id"]}
        if (action["id"] not in linked and action["id"] not in report.get("non_damage_action_ids", [])
                and ability.get("action_type_id") not in ("action.switch", "action.wait")):
            yield {"code": "check_hit_binding", "action_id": action["id"]}


def _special_model(request):
    """Pin only explicitly enabled families. Never replace a supplied binding."""
    from genshin_engine.special_handler_registry import (
        freeze_special_reaction_handler_bindings,
    )
    model = request.get("special_reaction_model")
    if "bind_current_handlers" not in request:
        validate_special_model(model)
        return model, {}
    if (request["bind_current_handlers"] is not True or not isinstance(model, dict)
            or type(model.get("schema_version")) is not int or model["schema_version"] != 1
            or "handler_bindings" in model):
        _invalid("bind_current_handlers 只接受 true 和未指定绑定的版本 1 反应模型。已有明确绑定请保留原值单独核对。",
                 "bind_current_handlers")
    validate_special_model(model)
    pinned = freeze_special_reaction_handler_bindings(model)
    if pinned.get("schema_version") != 2 or not pinned.get("handler_bindings"):
        _invalid("未能为已启用的反应取得当前引擎绑定，请核对反应类型和启用状态。", "bind_current_handlers")
    validate_special_model(pinned)
    return pinned, {"selected_handlers": copy.deepcopy(pinned["handler_bindings"])}


def fill(session, document, request, *, jobs=None):
    from .icd_sources import IcdSources
    from .talent_inputs import TalentInputs
    if isinstance(request, dict) and "buffs" in request:
        misplaced_buff("/buffs")
    fields(request, ("source",), ("initial_frontline", "initial_cooldowns", "damage_report", "enemy", "expected_enemy",
                                  "characters", "actions", "elemental_model", "special_reaction_model", "bind_current_handlers",
                                  "expected_input_fingerprint", "prototype_defaults", "hit_migration", "buff_corrections",
                                  "field_area_correction", "nonapplying_splits", "icd_splits", "individual",
                                  "particle_removal", "icd_sources"))
    if "individual" in request and "icd_splits" not in request:
        _invalid("individual 仅用于逐条选择 icd_splits。", "individual")
    if document.get("plan_version") != 3 or not isinstance(document.get("rotation_model"), dict):
        raise WorkerError("authoring_native_plan_required", "请先 prepare 白板，或提供带动作模型的原生 v3 方案。")
    if "expected_input_fingerprint" in request and request["expected_input_fingerprint"] != fingerprint(input_view(document)):
        raise WorkerError("agent_stale_revision", "输入指纹已改变，请刷新后再补入。")
    source = request["source"]
    if not isinstance(source, str) or not source.strip() or len(source) > 1024:
        _invalid("请在 source 提供不超过1024字的明确依据或假设。", "source")
    evidence = {"status": "assumed", "source": source}
    plan = copy.deepcopy(document)
    rotation, template = plan["rotation_model"], plan["manual_template"]
    removal = None
    if "particle_removal" in request:
        from .energy_sources import remove_particles
        removal = remove_particles(rotation, request["particle_removal"])
    corrections = None
    area_change = None
    split = None
    icd_change = None
    if "icd_splits" in request:
        from .icd_groups import split_icd
        icd_change = split_icd(plan, request)
    if "nonapplying_splits" in request:
        from .application_review import split_nonapplying
        split = split_nonapplying(plan, request)
    if "field_area_correction" in request:
        from .field_areas import correct_field_area
        area_change = correct_field_area(plan, request)
    if "buff_corrections" in request:
        from .buff_corrections import correct_buffs
        corrections = correct_buffs(plan, request)
    if "initial_frontline" in request:
        _find(_index(rotation["characters"], "characters"), request["initial_frontline"], "initial_frontline")
        _set(rotation, "initial_frontline", request["initial_frontline"], "/rotation_model")
    if "damage_report" in request:
        report = request["damage_report"]
        if not isinstance(report, dict):
            _invalid("请明确伤害统计窗口。", "damage_report")
        default = {"contract": CONTRACT, "mode": "last_active_damage"}
        _set(rotation, "damage_report", {"contract": CONTRACT, **report}, "/rotation_model",
             replace=rotation.get("damage_report") == default)
    current_enemy = template.get("enemy")
    if "expected_enemy" in request and "enemy" not in request:
        _invalid("expected_enemy 需与新 enemy 一起提供。", "expected_enemy")
    if ("expected_enemy" in request and json_bytes(request["expected_enemy"]) != json_bytes(current_enemy)
            or "expected_enemy" not in request and current_enemy is not None and "enemy" in request
            and request["enemy"] != current_enemy):
        details = {"writes": False, "path": "/manual_template/enemy"}
        if len(json_bytes(current_enemy)) <= 2048:
            details["current_enemy"] = current_enemy
        raise WorkerError("fill_conflict", "expected_enemy 要填草稿当前敌人原值，enemy 填新目标。"
                          "请核对 current_enemy 或用 read 查询。", details=details)
    if "enemy" in request:
        _set(template, "enemy", request["enemy"], "/manual_template", replace="expected_enemy" in request)
        refresh_enemy_note(plan, before=document)
    selections = []
    characters = _array(request.get("characters", []), "characters")
    if any(isinstance(row, dict) and "expected_panel" in row for row in characters):
        ids = [identifier(row.get("id")) for row in characters if isinstance(row, dict)]
        if len(ids) != len(set(ids)):
            _invalid("换配时同一角色只能出现一次，请合并该角色的声明。", "characters")
    for spec in characters:
        selection = _actor(plan, rotation, spec, evidence, session.db_path)
        if selection is not None:
            selections.append(selection)
    actions = _array(request.get("actions", []), "actions")
    icd_sources = IcdSources(plan, request, session.db_path)
    model = {}
    if "elemental_model" in request:
        elemental = copy.deepcopy(request["elemental_model"])
        if not isinstance(elemental, dict) or not isinstance(elemental.get("target"), dict):
            _invalid("请明确元素规则集和目标初态。", "elemental_model")
        elemental["target"].update(evidence)
        elemental.setdefault("profiles", [])
        if isinstance(elemental["profiles"], list):
            for profile in elemental["profiles"]:
                icd_sources.apply(profile, source)
        model["elemental_model"] = elemental
    handlers = {}
    if "special_reaction_model" in request or "bind_current_handlers" in request:
        model["special_reaction_model"], handlers = _special_model(request)
    if model or any(isinstance(a, dict) and any(a.get(k) for k in ("attacks", "spend", *COLLECTIONS)) for a in actions):
        _native_fragment(plan, {"mechanics_model": model}, "fill")
    talents = TalentInputs(plan, jobs)
    matched, expanded, switches = _actions(plan, rotation, actions, evidence, session.database_snapshot, talents, icd_sources)
    completed = []
    if "prototype_defaults" in request:
        completed = complete_prototypes(plan["manual_template"]["hits"], request["prototype_defaults"])
    if "initial_cooldowns" in request:
        _cooldowns(rotation, request["initial_cooldowns"])
    migration = {}
    if "hit_migration" in request:
        from .hit_migration import migrate_hits
        migration = migrate_hits(plan, request["hit_migration"], session, original_hits=document["manual_template"]["hits"])
        expanded["special_reaction_events"] += migration["direct_events"]
    if removal and document["rotation_model"]["events"] == rotation["events"]:
        _invalid("产球与到账没有变化，请核对替代事件。", "/particle_removal")
    icd_summary = icd_sources.verify(plan, document)
    paths = ["/" + k for k in ("manual_template", "rotation_model", "mechanics_model", "manual_effect_dependencies",
                               "equipment_inputs")
             if document.get(k) != plan.get(k)]
    if paths:
        operations = [{"op": "add", "path": path, "value": plan[path[1:]]} for path in paths]
        handoff = document.get("extensions", {}).get("whiteboard_handoff")
        if isinstance(handoff, dict) and isinstance(handoff.get("completion_notes"), list):
            change = (f"校正 {corrections['changed_windows']} 个手工增益窗口，待复核" if corrections
                      else f"补入 {len(matched)} 个动作")
            if area_change:
                change = f"调整 {area_change['changed_events']} 条直伤的区域，待核实建域时点"
            if split:
                change = f"为 {split['records']} 项命中拆分同元素的不附着档案，保留命中和附着选择"
            if icd_change:
                change = f"为 {icd_change['records']} 条记录单独指定附着冷却，待复核触发和共享计数"
            if icd_summary:
                change += f"，{len(icd_sources.owners)} 份档案引用完整附着规则，攻击映射待核实"
            if removal:
                change += f"，按选择移除 {removal['removed_spawns']} 次产球和 {removal['removed_credits']} 条到账，待重新核实"
            if replaced := sum("replacement" in s for s in selections):
                change += f"，同步替换 {replaced} 份面板、来源与排轴充能"
            if talents.bindings:
                change += f"，{len(talents.bindings)} 项引用当前角色技能表，参数摘要 {fingerprint(talents.bindings)}"
            operations.append({"op": "add", "path": "/extensions/whiteboard_handoff/completion_notes/-",
                               "value": f"{source}（{change}，声明摘要 {fingerprint(request)}）"})
        plan = prepare_input_edit(document, {"mode": "patch", "operations": operations})
        session.replace_candidate(plan, session.revision, source)
    issues = execution_issues(plan)
    gaps = list(_gaps(plan))
    inputs = action_inputs(plan)
    return {"authority": "authoring_only", "source": source, "declaration_sha256": fingerprint(request),
            **({"action_inputs": inputs} if inputs else {}),
            **talents.summary(), **handlers, **icd_summary,
            "game_facts_verified": False, "calculation_executed": False, "changed_paths": paths,
            "declarations": declaration_summary(plan), "completed_prototypes": completed,
            **({"hit_migration": migration} if migration else {}),
            **({"buff_corrections": corrections} if corrections else {}),
            **({"field_area_correction": area_change} if area_change else {}),
            **({"nonapplying_splits": split} if split else {}),
            **({"icd_splits": icd_change} if icd_change else {}),
            **({"particle_removal": removal} if removal else {}),
            "gap_counts": dict(Counter(row["code"] for row in gaps)),
            "counts": _counts(document, plan), "panel_selections": selections,
            "expanded_events": expanded, "matched_actions": matched[:16],
            "switches": switches[:16], "switches_omitted": max(0, len(switches) - 16),
            "matched_actions_omitted": max(0, len(matched) - 16), **_limited(gaps, "gaps"),
            "execution_validation": {"status": "issues" if issues else "structurally_valid",
                                     "semantic_calculation": "not_run", **_limited(issues, "issues")}}
