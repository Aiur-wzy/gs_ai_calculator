"""Existing reaction producer/listener capabilities, without source authority.

These checks describe dispatch requirements, not whether any reaction occurs in
the input window. A damage effect's pre filter is not a dispatched pre listener.
Full model/schema validation remains the caller's responsibility.
"""
from __future__ import annotations

from genshin_engine.elemental_schema import ELEMENTAL_SCHEMA, SWIRL_RULESETS
from genshin_engine.ordinary_reactions import ORDINARY_TYPES

OBSERVABLE_REACTION_TYPES = (
    "vaporize", "melt", "swirl", "freeze", "crystallize", "stellar_superconduct", "stellar_swirl",
    "lunar_electro", "lunar_bloom", "lunar_crystallize",
    *ORDINARY_TYPES,
)
STELLAR_SWIRL_DAMAGE_COMPONENTS = ("stellar_swirl_anemo", "stellar_swirl_cryo_lv2", "stellar_swirl_cryo_lv3")


def reaction_event_available(model, event, types=()):
    elemental = model.get("elemental_model", {})
    new_types = {"overload", "quicken", "aggravate", "spread", "burning", "hyperbloom", "burgeon"}
    if event == "reaction_damage":
        new_types.update(("electro_charged", "superconduct"))
        if types and set(types) == {"quicken"}:
            return False
    if event in ("elemental_reaction", "reaction_damage") and set(types) & new_types and not elemental.get("ordinary_reactions"):
        return False
    if event == "elemental_reaction":
        return "elemental_model" in model
    if event == "reaction_damage":
        return model.get("elemental_model", {}).get("ruleset") in SWIRL_RULESETS
    return True


def reaction_listener_phase_supported(selector):
    return selector.get("event") not in ("elemental_reaction", "reaction_damage") or selector["phase"] == "post"


def reaction_listener_capabilities():
    return {
        "contract": "reaction-listener-capabilities-v1",
        "applies_to": ["mechanics_model.rules[*].trigger", "mechanics_model.shared_pools.operations[*].trigger"],
        "events": {
            "elemental_reaction": {"phases": ["post"], "requires": "mechanics_model.elemental_model",
                "rulesets": list(ELEMENTAL_SCHEMA["properties"]["ruleset"]["enum"])},
            "reaction_damage": {"phases": ["post"], "requires": "mechanics_model.elemental_model",
                "rulesets": list(SWIRL_RULESETS)},
        },
        "isolated_origin": {"ruleset": "gauge-multi-aura-v4", "field": "elemental_model.ordinary_reactions",
            "occurrence": list(ORDINARY_TYPES),
            "separate_damage": ["overload", "superconduct", "electro_charged", "burning", "bloom", "hyperbloom", "burgeon"],
            "core_contact": "超／烈绽放由实际在场的普通核、所声明的雷火接触与受击目标产生。",
            "parent_damage": ["aggravate", "spread"], "no_damage_on_creation": ["quicken", "bloom"],
            "scope": "原目标的已知接触。单次反应、后续时钟伤害分别派发。"},
        "effect_filter": "收益筛选是独立用途；reaction_damage/pre可用于合法出伤收益筛选，不是pre监听。",
        "quota_consumption": "quota.consume支持hit/pre或实际reaction_damage/pre；消费在真实伤害入口执行，不新增pre触发监听。",
        "component_target_quota": {
            "unit": "damage_component_target",
            "selection": "星扩散分项使用 reaction_damage/pre。可用 ordinary_consume 将普通水冰命中接入同一库存。前台、后台按所选规则独立。",
            "events": [*STELLAR_SWIRL_DAMAGE_COMPONENTS, "stellar_swirl"],
            "scope": "实际出伤分项与目标，每个规则实例扣一次；一份凭据适用于同位置全部合格贡献者。",
        },
        "zero_occurrences": "完整模型本窗口没有实际反应是合法零触发；缺模型不能借手填反应倍率代替。",
        "authority": "仅声明实际事件产生与监听能力；不证明反应必然发生、数据库来源或游戏资格。",
    }
