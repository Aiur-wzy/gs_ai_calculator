"""Corrections for typed, source-verified equipment bindings on the audited snapshot."""
from __future__ import annotations

import math

SNAPSHOT = "770b88c8baccce9ff8923f5fbc95978671342232"
REVIEWED_COMMITS = frozenset((
    SNAPSHOT,
    "4919a2dd6159828a24b9b9f82e60eac1fee29245",
    "c8358b0778556b0b2fa4797281b9f9142d673ea1",
))
HOMA_BRANCHES = ("maximum_hp", "hp_to_atk", "low_hp_to_atk")
HOMA_NAMES = {"maximum_hp": "生命上限提高", "hp_to_atk": "按生命上限常驻加攻", "low_hp_to_atk": "半血以下额外加攻"}
RESOURCE_WEAPONS = {
    11403:"Weapon_Sword_ResetCDWhenSkillHit", 12403:"Weapon_Claymore_ResetCDWhenSkillHit",
    14403:"Weapon_Catalyst_ResetCDWhenSkillHit", 15403:"Weapon_Bow_ResetCDWhenSkillHit",
    11401:"Weapon_Sword_GenerateBallWhenCritic", 12401:"Weapon_Claymore_GenerateBallWhenCritic",
    13407:"Weapon_Pole_GenerateBallWhenCritic", 14401:"Weapon_Catalyst_GenerateBallWhenCritic",
    15401:"Weapon_Bow_GenerateBallWhenCritic",
}


def _matches(value, expected):
    return type(value) in (float, int) and math.isclose(value, expected, rel_tol=1e-6)


def _review_hit_resource(rule, actor, effect):
    """Supply the fixed source conditions, preserving the author's eligible opportunities and travel time."""
    trigger = rule["trigger"]
    sacrificial = effect["open_config"].endswith("ResetCDWhenSkillHit")
    kind = "cooldown_restore" if sacrificial else "particles"
    resources = [r for r in rule.get("resources", ()) if r["kind"] == kind]
    if not resources:
        return
    if (trigger["event"], trigger["phase"]) != ("hit", "post"):
        return "此武器按真实命中触发。请在 hit/post 绑定该武器持有者的命中。"
    if trigger.get("characters", [actor]) != [actor] or trigger.get("owner_presence","frontline") != "frontline":
        return "被动需要持有者在场且由持有者命中。可用独立来源声明其他恢复。"
    if trigger.get("positive_damage", True) is not True:
        return "此武器需要该击实际造成伤害。"
    if not _matches(rule["timing"]["cooldown"], effect["param_list"][1]) or rule["timing"]["cooldown_anchor"] != "success":
        return f"武器这档精炼的成功触发冷却是 {effect['param_list'][1]:g} 秒，请核对 timing。"
    if sacrificial:
        if "damage_type_ids" in trigger and "damage.elemental_skill" not in trigger["damage_type_ids"]:
            return "祭礼仅在元素战技伤害命中时恢复次数。"
        if any(r.get("character") != actor or r.get("charges") != 1 for r in resources):
            return "祭礼只恢复持有者本次战技的一次使用机会。"
        trigger["damage_type_ids"] = ["damage.elemental_skill"]
    else:
        if trigger.get("critical_outcome", "critical") != "critical":
            return "西风须由一笔暴击触发；可在命中事件填写实际暴击情景。"
        if any((r.get("element"), r.get("particle_type"), r.get("count")) != ("clear", "particle", 3) for r in resources):
            return "每次西风成功触发生成 3 枚无色微粒，需另行结算接取。"
        trigger["critical_outcome"] = "critical"
    trigger.update(characters=[actor], owner_presence="frontline", positive_damage=True)


def _bind_low_health_attack(linked, owner, conditions, factor):
    """A reviewed continuous conversion must include windows with no preceding weapon hit."""
    trigger = linked["trigger"]
    condition = trigger.get("condition")
    threshold = conditions.get(condition, {})
    if (threshold.get("character") != owner or threshold.get("quantity") != "hp_fraction"
            or threshold.get("threshold") != .5 or threshold.get("operator") not in ("lt", "le")
            or linked["owner"] != owner or linked["beneficiaries"] != {"mode": "self", "scope": "locked"}
            or linked["stacking"] != {"max": 1, "add": 1, "policy": "refresh"}
            or any(linked.get(key) for key in ("resources", "quota", "resource_gate", "resource_damage"))
            or len(linked["effects"]) != 1 or linked["timing"]["delay"] or linked["timing"]["cooldown"]):
        return False
    source = {"event": "health_state", "phase": "pre", "condition": condition}
    legacy = {"event": "hit", "phase": "pre", "condition": condition}
    if trigger not in (source, legacy, {**legacy, "characters": [owner]}):
        return False
    if trigger == source and linked["timing"]["duration"] != 0:
        return False
    effect = linked["effects"][0]
    value = effect["value"]
    if (effect["benefit_type_id"] != "benefit.stat_add.atk" or effect["domain"] != "self" or effect.get("filter")
            or not isinstance(value, dict) or value.get("kind") != "health" or value.get("subject") != "owner"
            or value.get("quantity") != "max_hp" or value.get("sample") != "current"
            or value.get("add", 0) != 0 or "min" in value or "max" in value or not _matches(value.get("factor"), factor)):
        return False
    linked["trigger"] = source
    linked["timing"]["duration"] = 0
    return True


def _homa_branch(part, linked, owner, conditions, params):
    rule, delivery = part.get("rule") or {}, part.get("delivery") or {}
    if delivery.get("kind") == "panel" and delivery.get("target_character_id") == owner:
        if (rule.get("kind") == "constant" and delivery.get("stat") == "hp"
                and delivery.get("operation") == "percent" and _matches(rule.get("value"), params[0])):
            return "maximum_hp"
        source = rule.get("from", {})
        if (rule.get("kind") == "stat_scale" and delivery.get("stat") == "atk" and source.get("stage") == "static"
                and rule.get("offset", 0) == 0 and "min" not in rule and "max" not in rule
                and delivery.get("operation") == "flat" and source.get("stat") == "hp"
                and source.get("character_id") == owner and _matches(rule.get("factor"), params[1])):
            return "hp_to_atk"
    if linked and _bind_low_health_attack(linked, owner, conditions, params[2]):
        return "low_hp_to_atk"
    return None


def _proven_above_half(model, actor):
    health = model.get("health_model", {})
    policy = next((p for p in health.get("characters", ()) if p["id"] == actor), {})
    if policy.get("initial_hp_fraction", 0) <= .5:
        return False
    if policy.get("max_hp_change_policy") != "preserve_fraction":
        return False
    return not any(e["character"] == actor and e["operation"] in ("hp_damage", "hp_loss") for e in health["events"])


def _combined_low_health_panel(part, actor, plan, params):
    """A static HP conversion can cover both ATK lines over a certified, always-low window."""
    if set(part.get("reviewed_branches", ())) != {"hp_to_atk", "low_hp_to_atk"}:
        return False
    model = plan.get("mechanics_model") or {}
    health = model.get("health_model", {})
    state = next((r for r in health.get("characters", ()) if r["id"] == actor), {})
    if state.get("initial_hp_fraction", 1) >= .5 or state.get("max_hp_change_policy") != "preserve_fraction":
        return False
    if any(e["character"] == actor and e["operation"] in ("heal","revive") for e in health["events"]):
        return False
    from genshin_engine.registry import BENEFIT_TYPES
    sources = [*model.get("rules", ()), *model.get("fixed_effect_sources", ()),
               *((plan.get("manual_template") or {}).get("buffs", ()))]
    if any(e.get("stat") == "hp" or BENEFIT_TYPES.get(e.get("benefit_type_id"), {}).get("stat") == "hp"
           for s in sources for e in s.get("effects", ())):
        return False
    return _homa_branch(part, None, actor, {}, [params[0], params[1]+params[2], params[2]]) == "hp_to_atk"


def apply_reviewed_binding(context, binding, requirement):
    owner = binding["owner"]
    if owner["kind"] not in ("weapon", "artifact_set"):
        return
    refs = requirement["source_refs"]
    if not refs or refs[0].get("upstream_commit") not in REVIEWED_COMMITS or any(
            ref.get("upstream_commit") != refs[0]["upstream_commit"] for ref in refs):
        return
    bid = binding["binding_id"]
    actor = binding["provider_character_id"]
    model = context.plan.get("mechanics_model") or {}
    rules = {r["id"]: r for r in model.get("rules", ())}
    health = model.get("health_model", {})
    conditions = {c["id"]: c for c in health.get("conditions", ())}
    affix = owner.get("affix_id")
    homa = (owner.get("weapon_id") == 13501 and requirement["effect"].get("open_config") == "Weapon_Pole_Homa"
            and affix in range(1135010, 1135015))
    observed = {}
    limited_low_rule = None
    for part in binding["parts"]:
        rule = part.get("rule") or {}
        linked = rules.get(rule.get("rule_id")) if rule.get("kind") == "mechanics" else None
        if linked and (linked["owner"] != actor or linked["source_id"] != f"{bid}:{part['part_id']}"):
            linked = None
        if linked and part["state"] == "resolved":
            trigger = linked["trigger"]
            benefits = {e["benefit_type_id"] for e in linked["effects"]}
            source_name = RESOURCE_WEAPONS.get(owner.get("weapon_id"))
            if source_name and requirement["effect"].get("open_config") == source_name:
                if error := _review_hit_resource(linked, actor, requirement["effect"]):
                    context.missing("effect_pending", f"effect_bindings.{bid}.parts.{part['part_id']}", error,
                                    binding_id=bid, repair_hint="修正关联的命中、冷却或资源部件，然后重新组合计算。")
            if (affix == 2150071 and owner.get("set_id") == 15007 and trigger.get("event") == "action_start"
                    and linked["beneficiaries"] == {"mode": "team", "scope": "locked"}
                    and benefits == {"benefit.stat_pct.atk"}):
                linked["stacking"]["shared_key"] = "equipment.15007.4.team_attack"
            if (affix == 2150311 and owner.get("set_id") == 15031 and trigger.get("event") == "health_change"
                    and trigger.get("phase") == "post" and benefits == {"benefit.crit_rate.all"}):
                if trigger.get("health_outcome") not in (None, "hp_changed", "hp_gained", "hp_lost"):
                    context.missing("effect_pending", f"effect_bindings.{bid}.parts.{part['part_id']}",
                                    "逐影四件需要生命值实际升降。仅清契或溢出不能触发。请修正关联生命规则。", binding_id=bid)
                else:
                    trigger.setdefault("health_outcome", "hp_changed")
        if not homa:
            continue
        if part["state"] == "resolved":
            params = requirement["effect"]["param_list"]
            if _combined_low_health_panel(part, actor, context.plan, params):
                for key in ("hp_to_atk", "low_hp_to_atk"):
                    observed[key] = {"part_id":part["part_id"], "status":"matched", "panel_scope":"always_below_half"}
                continue
            branch = _homa_branch(part, linked, actor, conditions, params)
            if branch:
                observed[branch] = {"part_id": part["part_id"], "status": "matched"}
            elif linked and linked["trigger"].get("condition") in conditions:
                limited_low_rule = linked["id"]
        if part["state"] == "excluded" and part.get("reason"):
            for branch in part.get("reviewed_branches", ()):
                if branch in HOMA_BRANCHES:
                    observed.setdefault(branch, {"part_id": part["part_id"], "status": "excluded", "reason": part["reason"]})
    if homa:
        if "low_hp_to_atk" not in observed and _proven_above_half(model, actor):
            observed["low_hp_to_atk"] = {"status": "inactive", "reason": "开场在半血以上，本轴没有扣血事件，上限变化保持生命比例。"}
        for branch in HOMA_BRANCHES:
            if branch not in observed:
                observed[branch] = {"status": "missing"}
                repair = "补对应的生命/攻击效果或低血规则。若已计入成品面板或本场景明确排除，填写 excluded、reviewed_branches 和具体理由。"
                if branch == "low_hp_to_atk" and limited_low_rule:
                    repair = (f"检查 mechanics_model.rules 中的 {limited_low_rule}。低血时的自身加攻持续生效，"
                              "可用 health_state/pre 和持有者的半血条件表达。指定单击、冷却或延迟的规则只能证明所选范围。")
                context.missing("effect_pending", f"effect_bindings.{bid}.parts",
                    f"护摩的「{HOMA_NAMES[branch]}」尚未计入。请核对 {actor} 的面板和该条件下的命中。",
                    binding_id=bid, repair_hint=repair)
        context.preview.setdefault("reviewed_branches", {})[bid] = observed


def executed_branch_report(report, result):
    """Describe only branches for which composition matched a reviewed source."""
    reviewed = report.get("contribution_report", {}).get("reviewed_branches", {})
    if not reviewed:
        return {}
    by_source = {}
    health_changes = {}
    for entry in result.get("mechanics_trace", ()):
        if entry["type"] == "effect_applied":
            by_source.setdefault(entry["source_id"], []).append({
                "hit_id": entry["event_id"], "cycle": entry["cycle"], "time": entry["t"]})
        elif entry["type"] == "health_state_effect":
            health_changes.setdefault(entry["source_id"], []).append({
                key: entry[key] for key in ("event_id", "cycle", "time_tick", "active", "condition")})
    output = {}
    for binding, branches in reviewed.items():
        rows = output[binding] = {}
        for branch, match in branches.items():
            row = rows[branch] = {**match, "name": HOMA_NAMES[branch]}
            if match["status"] != "matched":
                continue
            if branch == "low_hp_to_atk" and match.get("panel_scope") != "always_below_half":
                source = binding + ":" + match["part_id"]
                rows_fired = by_source.get(source, [])
                row.update(hit_count=len(rows_fired), hits=rows_fired,
                           health_transitions=health_changes.get(source, []),
                           execution="applied_to_hits" if rows_fired else "no_matching_hit")
                if not rows_fired:
                    row["reason"] = "no_hit_during_active_interval" if health_changes.get(source) else "hp_condition_never_met"
            else:
                row["execution"] = "included_in_resolved_panel"
    return output
