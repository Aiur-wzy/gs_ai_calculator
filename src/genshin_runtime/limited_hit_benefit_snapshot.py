"""Audited source graphs for the tap/hold variants of Icy Quill."""
import json
import math
from decimal import Decimal
from functools import lru_cache
from importlib import resources

from .limited_hit_benefit_identity import fingerprint, pointer
from .equipment_effect_snapshots import COMMIT, character_recipes


@lru_cache(maxsize=8)
def reviewed(commit=COMMIT):
    if commit != COMMIT:
        return character_recipes(commit).get("quill", {})
    return json.loads(resources.files("genshin_runtime").joinpath(
        "resources/limited_hit_benefit_7254.json").read_text("utf8"))


def graph_identity(bundle):
    ids = bundle["entry_ids"]
    nodes = sorted(((e["definition"]["definition_id"], e["definition"], e["source_path"],
                     e["source_sha256"], e["json_pointer"], e["node_sha256"]) for e in bundle["entries"]
                    if e["definition"]["definition_id"] != ids["proud_skill"]), key=lambda row: row[0])
    return fingerprint({"entries": nodes, "ids": {k: v for k, v in ids.items() if k != "proud_skill"},
                        "references": bundle["references"], "boundaries": bundle["boundaries"]})


def selection_boundaries(variant):
    return [{"scope": "parent_variant", "status": "only_selected_parent", "variant": variant},
            {"scope": "constellation", "status": "c0_only"},
            {"scope": "spatial_recheck", "status": "declared_contact_required"},
            *[{"scope": item, "status": "not_compiled"} for item in
              ("other_passive_benefit", "energy_generation", "full_damage_formula")]]


def rebuild(profile):
    state, selection = profile["snapshot"], profile["selection"]
    catalog = reviewed(state["upstream_commit"])
    level = profile["level"]["effective_level"]
    idx = profile["param_index"]
    if (type(idx) is not int or idx not in (0, 1) or state["snapshot_id"] != catalog["snapshot_id"]
            or state["normalization"] != catalog["normalization"] or selection["constellation"] != 0
            or (selection["character_id"], selection["skill_depot_id"], selection["skill_id"]) != (10000063, 6301, 10632)
            or selection["matching_slots"] != ["skill"] or type(level) is not int):
        raise ValueError("选择与已核查的 C0 冰翎战技不符")
    variant = catalog["variants"][str(idx)]
    bundle = profile["source_bundle"]
    ids = bundle["entry_ids"]
    if graph_identity(bundle) != variant["graph"]:
        raise ValueError("冰翎的触发、受益节点或引用关系改变，需要重新核对该分支")
    entries = {e["definition"]["definition_id"]: e for e in bundle["entries"]}
    for entry in bundle["entries"]:
        if fingerprint(entry["payload"]) != entry["node_sha256"]:
            raise ValueError("完整节点与来源指纹不一致")
    proud = entries[ids["proud_skill"]]
    if fingerprint({k: v for k, v in proud.items() if k != "payload"}) != catalog["levels"].get(str(level)):
        raise ValueError("选定等级的参数来源已改变")
    prefix = "H" if idx else "L"
    benefit_id = ids.get("benefit_ability", ids["ability"])
    parent = entries[ids["ability"]]
    talent = entries[ids["talent"]]
    readable = catalog.get("readable_fields", False)
    writer_keys = (("abilityName", "paramSpecial", "paramDelta") if readable else
                   ("MMMADNCKFLA", "AMFPGNAGNGD", "DKCGFJGMIJG"))

    def writer(index, special, ability_id):
        name = entries[ability_id]["definition"]["exact_key"]
        matches = [i for i, op in enumerate(talent["payload"])
                   if tuple(op.get(k) for k in writer_keys) == (name, special, f"%{index+1}")]
        if len(matches) != 1:
            raise ValueError("该技能参数没有唯一受益写入来源")
        return {"param_index": index, "special": special, "writer_entry_id": ids["talent"],
                "writer_pointer": f"{talent['json_pointer']}/{matches[0]}", "parameter_entry_id": ids["proud_skill"],
                "parameter_pointer": f"{proud['json_pointer']}/paramList/{index}", "target_ability_entry_id": ability_id}

    info_path = variant["attack_path"] + ("/attackInfo" if readable else "/LONMFMMEPNN")
    info = pointer(parent["payload"], info_path)
    property_key = "attackProperty" if readable else "IHBPPDOIFAL"
    prop = info[property_key]
    attack = {"entry_id": ids["ability"], "operation_pointer": parent["json_pointer"] + variant["attack_path"],
              "attack_info_pointer": parent["json_pointer"] + info_path,
              "attack_property_pointer": parent["json_pointer"] + info_path + "/" + property_key,
              "attack_tag": info["attackTag" if readable else "EOBMOFPGMLP"],
              "attack_type": prop["attackType" if readable else "CEFEGAGIMNL"], "element": "cryo"}
    bridge = {"kind": "scalar_target_calibrated_contact", "status": "ready", "variant": variant["name"],
              "parameter": writer(idx, prop["damagePercentage" if readable else "KALPFBNJPMJ"], ids["ability"]), "attack": attack,
              "identity_scope": "source_identity_only_not_full_damage_semantics"}
    fields = {"coefficient": (2, "Attack2ExtraRatio"), "duration_seconds": (3 + idx, f"ElementalArt_{prefix}_Buff_Time"),
              "capacity": (5 + idx, f"ElementalArt_{prefix}_Buff_Count")}
    projection = {key: {"status": "ready", "value": proud["payload"]["paramList"][number],
                  "origin": writer(number, special, benefit_id)} for key, (number, special) in fields.items()}
    values = {key: row["value"] for key, row in projection.items()}
    if any(type(v) not in (int, float) or not math.isfinite(v) or not 0 <= v <= 1_000_000_000
           for v in values.values()):
        raise ValueError("冰翎的倍率、持续时间或额度超出可执行范围")
    duration = Decimal(str(values["duration_seconds"])) * 1_000_000
    if duration <= 0 or duration != duration.to_integral_value():
        raise ValueError("持续时间需为正且可精确表示为微秒")
    if not (1 <= values["capacity"] <= 40000 and int(values["capacity"]) == values["capacity"]):
        raise ValueError("冰翎次数需为可执行的正整数")
    family = f"current-atk-limited-hit-{variant['name']}-v1"
    candidate = {"candidate_id": "benefit." + fingerprint({"family": family, "entry_id": ids["ability"], "param_index": idx}),
                 "family_id": family, "variant": variant["name"], "status": "ready"}
    return {"parent_bridge": bridge, "projection": projection, "candidate": candidate}
