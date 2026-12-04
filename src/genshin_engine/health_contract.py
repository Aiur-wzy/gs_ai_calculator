"""Explicit actor health inputs; no character knowledge or enemy AI."""
from genshin_engine.rotation_schema import EVIDENCE, REPEAT, STRING, arr, obj

NONNEG = {"type": "number", "minimum": 0}
RATIO = {"type": "number", "minimum": 0, "maximum": 1}
QUANTITIES = ["current_hp", "max_hp", "hp_fraction", "bond", "bond_fraction",
              "hp_gained", "hp_lost", "hp_change_fraction", "overheal", "bond_cleared"]
HEALTH_EXPR = obj({
    "kind": {"const": "health"}, "subject": {"enum": ["owner", "recipient", "team"]},
    "quantity": {"enum": QUANTITIES}, "factor": {"type": "number"},
    "add": {"type": "number"}, "min": {"type": "number"}, "max": {"type": "number"},
    "sample": {"enum": ["current", "trigger", "event"]}, "event_id": STRING,
}, ["kind", "subject", "quantity", "factor", "sample"])
HEALTH_TERM = obj({
    "basis": {"enum": ["flat", "current_hp", "max_hp", "bond", "bond_fraction",
                       "source_atk", "source_hp", "source_def", "source_em"]},
    "factor": NONNEG, "add": NONNEG,
}, ["basis", "factor"])
HEALTH_AMOUNT = {**HEALTH_TERM, "properties": {**HEALTH_TERM["properties"],
    "additional_terms": {**arr(HEALTH_TERM), "minItems": 1}}}
HEALTH_OUTCOMES = ("hp_changed", "hp_gained", "hp_lost", "overheal", "bond_cleared")
HEALTH_EVENT = obj({
    "id": STRING, "t": NONNEG, "order": {"type": "integer"}, "repeat": REPEAT,
    "character": STRING, "source_character": STRING, "action_id": STRING,
    "after": obj({"event_id": STRING, "outcome":{"enum":list(HEALTH_OUTCOMES)},
                  "cooldown_group": STRING, "cooldown_seconds": NONNEG}, ["event_id","outcome"]),
    "operation": {"enum": ["heal", "hp_loss", "hp_damage", "bond_grant", "bond_reduce", "reset_counters", "revive"]},
    "revival": obj({"group": STRING, "cooldown_seconds": NONNEG}, ["group", "cooldown_seconds"]),
    "amount": HEALTH_AMOUNT, "remaining_hp_floor": NONNEG,
    "healing_multiplier": {"oneOf": [NONNEG, HEALTH_EXPR]}, "bypass_bond": {"type": "boolean"},
    "allow_hp_restore": {"type": "boolean"}, "external_heal_to_bond": NONNEG, **EVIDENCE,
}, ["id", "t", "order", "repeat", "character", "operation", "amount", *EVIDENCE])
HEALTH_SCHEMA = obj({
    "schema_version": {"const": 1},
    "knockout_mode": {"const": "track"},
    "characters": arr(obj({
        "id": STRING, "initial_hp_fraction": RATIO, "initial_bond_fraction": NONNEG,
        "max_hp_change_policy": {"enum": ["preserve_fraction", "preserve_amount"]},
        "bond_max_hp_policy": {"enum": ["preserve_fraction", "preserve_amount"]},
        **EVIDENCE,
    }, ["id", "initial_hp_fraction", "initial_bond_fraction", "max_hp_change_policy", "bond_max_hp_policy", *EVIDENCE])),
    "events": arr(HEALTH_EVENT),
    "conditions": arr(obj({
        "id": STRING, "character": STRING, "quantity": {"enum": QUANTITIES},
        "operator": {"enum": ["lt", "le", "eq", "ge", "gt"]}, "threshold": NONNEG,
        **EVIDENCE,
    }, ["id", "character", "quantity", "operator", "threshold", *EVIDENCE])),
}, ["schema_version", "characters", "events", "conditions"])


def health_capabilities():
    return {"contract": "actor-health-v1", "schema": HEALTH_SCHEMA,
            "expression": HEALTH_EXPR, "result_field": "health_ledger",
            "ordering": "shared_mechanics_queue_time_order",
            "notes": ["hp属性仍是最大生命，current_hp单独记账。",
                "按已声明数值处理治疗、生命之契抵扣、耗血与实际扣血；hp_damage是已完成护盾及减伤处理的HP扣除量。",
                "治疗先抵扣生命之契，再恢复存活角色生命；特殊效果显式声明bypass_bond/allow_hp_restore并注明来源。",
                "生命上限变化按显式policy同步，不冒充治疗或耗血，不增加生命变化累计。",
                "external_heal_to_bond 指定将他人治疗按实算治疗量的比例转成生命之契。自身治疗继续按普通治疗处理。",
                "health_change是生命操作。post筛选health_outcome可指定hp_changed/hp_gained/hp_lost/overheal/bond_cleared。",
                "health_state/pre 引用自身的生命条件。条件满足期间持续提供自身收益，初态由生命账计算，显式锁面板的命中沿用取样时的状态。",
                "后继生命事件可填 after.event_id 与 outcome。在声明的时点，仅当同轮来源实际产生指定结果才执行。可给同一施治者的被动指定共同 cooldown_group 与 cooldown_seconds。",
                "治疗默认取施治者healing_bonus与受治者incoming_healing_bonus之和。显式healing_multiplier是最终倍率，可按治疗前生命账读取。",
                "knockout_mode=track 记录友方倒下。revive 由存活施治者的动作触发，同一施放可以救起多个队友，共用该来源冷却。"]}
