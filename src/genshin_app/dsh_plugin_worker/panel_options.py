"""Project the native panel's artifact selectors onto the active equipment data."""
from __future__ import annotations

from statistics import fmean

from genshin_app.equipment.panel_calculation import PROP_MAP
from genshin_app.equipment.panel_reference import panel_reference_contract
from genshin_db import equipment_queries
from genshin_db.equipment import PROPERTIES

from .protocol import fields, integer

CONTRACT = "dsh-panel-options-v1"
# The aggregate panel API exposes these selectors under different names
# from the equipment lookup. Only the first two are fixed by reference_panel.
_FIXED = {"flower": ("EQUIP_BRACER", "FIGHT_PROP_HP"), "feather": ("EQUIP_NECKLACE", "FIGHT_PROP_ATTACK")}
_SLOTS = {"sands": "EQUIP_SHOES", "goblet": "EQUIP_RING", "circlet": "EQUIP_DRESS"}


def panel_options_contract():
    native = panel_reference_contract()
    definitions = native["request_schema"]["properties"]["artifacts"]["properties"]
    return {
        "contract_id": CONTRACT, "source_contract": native["contract"], "version_line": "release",
        "request_schema": {"type": "object", "additionalProperties": False, "required": ["rarity", "level"],
                           "properties": {key: definitions[key] for key in ("rarity", "level")}},
        "scope": "查询主词条代码、伤害杯映射及同星级图鉴圣遗物副词条档位，均不修改面板。",
        "authority": native["authority"], "candidate_effect": native["candidate_effect"],
        "acceptance_effect": native["acceptance_effect"],
    }


def read_panel_options(database, request):
    native = panel_reference_contract()
    definitions = native["request_schema"]["properties"]["artifacts"]["properties"]
    fields(request, ("rarity", "level"))
    for field in request:
        integer(request[field], definitions[field]["minimum"], definitions[field]["maximum"])
    selectors = {slot: (equip, [prop]) for slot, (equip, prop) in _FIXED.items()}
    selectors.update({slot: (equip, definitions[slot]["enum"]) for slot, equip in _SLOTS.items()})
    fixed, main_stats, properties, missing = {}, {}, {}, []
    with equipment_queries.equipment_read_session(database):
        pool = equipment_queries.get_codex_substat_tiers(database, request["rarity"])
        for slot, (equip, codes) in selectors.items():
            ready = []
            for code in codes:
                source = equipment_queries.get_artifact_main_stat_for_slot(
                    database, request["rarity"], equip, request["level"], code, "release")
                if source["state"] == "ready":
                    ready.append(code)
                    stat, operation = PROP_MAP[code]
                    properties[code] = {**PROPERTIES[code], "stat": stat, "operation": operation}
                elif source["eligible_depot_ids"] or slot in _FIXED:
                    missing.append({"slot": slot, "prop_type": code, "state": source["state"],
                                    "candidate_values": source["candidate_values"]})
            if slot in _FIXED:
                fixed[slot] = ready[0] if ready else None
            else:
                main_stats[slot] = ready
                if not ready and not any(item["slot"] == slot for item in missing):
                    missing.append({"slot": slot, "state": "no_matching_depot"})
    damage = {properties[code]["stat"].removeprefix("dmg_bonus:"): code for code in main_stats["goblet"]
              if properties[code]["stat"].startswith("dmg_bonus:")}
    tiers = pool["tiers"]
    rolls = {"state": pool["state"], "depot_id": pool.get("depot_id"),
             "mean": {k: fmean(v) for k, v in tiers.items() if k in PROP_MAP},
             "tiers": {k: v for k, v in tiers.items() if k in PROP_MAP},
             "scope": "同星级图鉴件，mean 为各档等权算术平均，可填 value_per_roll，单位同原始属性。"
                      "用户指定档位或舍入规则时按题面。单档和平均值要区分，未验证组合可掉落。"}
    return {
        "contract_id": CONTRACT, "source_contract": native["contract"], "authority": native["authority"],
        "candidate_effect": native["candidate_effect"], "acceptance_effect": native["acceptance_effect"],
        "data_version": source["data_version"], "rarity": request["rarity"], "level": request["level"],
        "fixed": fixed, "main_stats": main_stats, "properties": properties, "damage_bonus_props": damage,
        "substat_rolls": rolls,
        "missing": missing, "drop_eligibility": "unverified_by_pool_membership",
        "reading": "main_stats 按部位列出当前资料池和成长值均可解析的代码，原样填入 panel.request.artifacts。"
                   "花、羽由 panel 固定。damage_bonus_props 的键对应 dmg_bonus 的元素，值为杯位代码。"
                   "资料池收录不能证明实际可掉落。空项或 missing 请核对星级、等级与资料，勿自行补值。",
    }
