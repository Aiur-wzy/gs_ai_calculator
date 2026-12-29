"""Rebuild the reviewed character projections from a pair of local database snapshots."""
from __future__ import annotations

import argparse
import copy
import json
import math
from pathlib import Path
import sys
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "src"))
from scripts import review_effects_7350 as readable
from scripts.review_effects_7352 import check_quill_transition
from genshin_db import runtime_action_resource as sequences, runtime_talent_level as talents
from genshin_db.runtime_catalog import fingerprint, resolve_pointer
from genshin_db.runtime_limited_hit_benefit import get_runtime_limited_hit_benefit_profile
from genshin_db.runtime_queries import _Nodes, _read
from genshin_runtime import limited_hit_benefit_snapshot as quill
from genshin_runtime.limited_hit_benefit_identity import verify_limited_hit_benefit_projection
from genshin_runtime.normalization import verify_receipt


def require(condition, message):
    if not condition:
        raise ValueError(message)


def snapshot(path):
    with _read(path, "release") as (_, state):
        return state


def compare_parameters(before, after):
    """All original keys, conditions, writers and positions must still have the same meaning."""
    require(set(before) == set(after) and "paramList" in after, "倍率行字段改变")
    old, new = before["paramList"], after["paramList"]
    require(isinstance(new, list) and len(old) == len(new) and
            all(type(v) in (int, float) and math.isfinite(v) for v in new), "倍率参数数量或类型改变")
    require(before == {**after, "paramList": old}, "参数的等级、技能组、用途或来源文本改变")


def quill_sources(path, state, *, check_ready):
    samples = {}
    with _read(path, "release", state["snapshot_id"]) as (conn, _):
        locations = {}
        def location(ident):
            if ident is None:
                return None
            if ident not in locations:
                row = conn.execute("SELECT source_path,json_pointer,exact_key_json FROM runtime_definition "
                                   "WHERE version_line=? AND definition_id=?", ("release", ident)).fetchone()
                require(row is not None, "被引用的来源节点不存在")
                locations[ident] = tuple(row)
            return locations[ident]

        for index in (0, 1):
            for level in range(1, 16):
                result = get_runtime_limited_hit_benefit_profile(path, character_id=10000063, slot="skill",
                    param_index=index, talent_level=level, snapshot_id=state["snapshot_id"])
                bundle = result["source_bundle"]
                if check_ready:
                    verify_limited_hit_benefit_projection(result)
                else:
                    require(all(i["code"] == "limited_hit_benefit_source_unreviewed" for i in result["issues"]),
                            "父技能、参数、写入者或受益目标没有唯一定位")
                ids = bundle["entry_ids"]
                proud = next(e for e in bundle["entries"] if e["definition"]["definition_id"] == ids["proud_skill"])
                graph = {}
                for entry in bundle["entries"]:
                    d = entry["definition"]
                    require(fingerprint(entry["payload"]) == entry["node_sha256"], "来源原文指纹不一致")
                    if d["definition_id"] != ids["proud_skill"]:
                        graph[location(d["definition_id"])] = (entry["node_sha256"], d["definition_kind"],
                            d["variant_key"], location(d["owner_definition_id"]))
                edges = []
                for ref in bundle["references"]:
                    fields = {k: ref[k] for k in ("source_path","json_pointer","field_name","relation_kind",
                                                   "target_kind","target_key","presence_status","resolution_status","source_order")}
                    edges.append(fingerprint([fields, location(ref["from_definition_id"]),
                        location(ref["resolved_definition_id"]), sorted(location(i) for i in ref["candidate_ids"])]))
                samples[index, level] = (graph, sorted(edges), bundle["boundaries"], proud, quill.graph_identity(bundle))
    return samples


def refresh_quill(baseline, candidate, old, new):
    commit = new["upstream_commit"]
    staged = copy.deepcopy(quill.reviewed(old["upstream_commit"]))
    require(staged and set(staged["variants"]) == {"0","1"}, "基准库缺少点按和长按的完整已审核来源")
    previous = quill_sources(baseline, old, check_ready=True)
    staged.update(snapshot_id=new["snapshot_id"], normalization=new["normalization"], levels={})
    transition = readable.applies(old, new)
    if transition:
        staged["readable_fields"] = True
        for idx, (_, path) in readable.QUILL.items():
            staged["variants"][str(idx)]["attack_path"] = path
    original = quill.reviewed
    def preview(value=None):
        return staged if value == commit else original(value)
    values = []
    with patch.object(quill, "reviewed", preview):
        current = quill_sources(candidate, new, check_ready=False)
        for (idx, level), prior in previous.items():
            live = current[idx, level]
            if transition:
                require(prior[2] == live[2] and live[4] == readable.QUILL[idx][0],
                        "冰翎父节点、引用图或适用边界与 7.3.50 复核记录不同")
            elif not check_quill_transition(old, new, idx, prior, live):
                require(prior[:3] == live[:3], "选中的冰翎完整父节点、引用目标或适用边界变化")
            compare_parameters(prior[3]["payload"], live[3]["payload"])
            proud = live[3]
            digest = fingerprint({k:v for k,v in proud.items() if k != "payload"})
            require(staged["levels"].setdefault(str(level), digest) == digest, "两个分支使用了不同等级来源")
            if level > 1:
                require(staged["variants"][str(idx)]["graph"] == live[4], "同一分支的触发图随等级变化")
            staged["variants"][str(idx)]["graph"] = live[4]
        with _read(candidate, "release", new["snapshot_id"]):
            for (idx, level), sample in current.items():
                result = get_runtime_limited_hit_benefit_profile(candidate, character_id=10000063, slot="skill",
                    param_index=idx, talent_level=level, snapshot_id=new["snapshot_id"])
                verified = verify_limited_hit_benefit_projection(result)
                p = sample[3]["payload"]["paramList"]
                actual = [verified["projection"][k]["value"] for k in ("coefficient","duration_seconds","capacity")]
                require(actual == [p[2], p[3+idx], p[5+idx]], "冰翎倍率、时间或次数与对应等级的参数不符")
                values.append([idx, level, *actual])
    return staged, values


def sequence_source(path, state, profile):
    with _read(path, "release", state["snapshot_id"]) as (conn, _):
        nodes = _Nodes(conn, "release")
        return tuple(nodes.source(profile[key]["source_path"]) for key in ("skill_source", "ability_source"))


def refresh_sequence(baseline, candidate, old, new):
    matches = [r for r in sequences._cast_sequence_recipes(old["upstream_commit"])["profiles"]
               if r["upstream_commit"] == old["upstream_commit"] and r["character_id"] == 10000016]
    require(len(matches) == 1, "基准库未提供唯一的三段战技来源")
    profile = copy.deepcopy(matches[0])
    before, after = (sequence_source(path, state, profile) for path,state in ((baseline,old),(candidate,new)))
    for key, (prior, _), (live, _) in zip(("skill_source","ability_source"), before, after):
        require(prior["source_sha256"] == profile[key]["source_sha256"], "旧库与受审来源不同")
        profile[key]["source_sha256"] = live["source_sha256"]
    profile.update(upstream_commit=new["upstream_commit"], normalization_profile_id=new["normalization"]["profile_id"])
    compare_ability = copy.deepcopy(after[1][1])
    transition = readable.applies(old, new)
    if transition:
        readable.rebind_sequence(profile, before[1][1], compare_ability)
    field = profile["ability_source"]["duration_field"]
    for stage in profile["stages"]:
        old_skill = resolve_pointer(before[0][1], stage["skill_pointer"])
        found = [(i,row) for i,row in enumerate(after[0][1]) if row.get("id") == stage["skill_id"]]
        require(len(found) == 1 and old_skill["id"] == stage["skill_id"], "阶段身份不唯一")
        pos, live_skill = found[0]
        cd = live_skill.get("cdTime")
        require(type(cd) in (float,int) and math.isfinite(cd) and cd >= 0 and
                old_skill == {**live_skill, "cdTime":old_skill["cdTime"]}, "阶段技能、冷却单位或动作关系变化")
        stage.update(skill_pointer=f"/{pos}", raw_cooldown_seconds=cd)
        if not transition and "continuation_modifier_pointer" in stage:
            ptr = stage["continuation_modifier_pointer"]
            parent = resolve_pointer(compare_ability, ptr)
            duration = parent[field]
            require(type(duration) in (int,float) and math.isfinite(duration) and duration>0, "阶段窗口不是正时长")
            stage["continuation_window"] = duration
            parent[field] = resolve_pointer(before[1][1], ptr)[field]
    parent_paths = {s.get("continuation_modifier_pointer", s.get("terminal_modifier_pointer")).rsplit("/",2)[0]
                    for s in profile["stages"]}
    for pointer in (() if transition else parent_paths):
        require(resolve_pointer(compare_ability,pointer) == resolve_pointer(before[1][1],pointer),
                "连段、重置、终段或时钟执行条件变化")
    if any(old_stage["continuation_window"] != new_stage["continuation_window"] or
           old_stage["raw_cooldown_seconds"] != new_stage["raw_cooldown_seconds"]
           for old_stage,new_stage in zip(matches[0]["stages"], profile["stages"])):
        profile["review"]["basis"] = "同一组连续施放、终段回到初态。续段期限及各阶段冷却取当前技能和切换节点，冷却从第一段开始。"
    with patch.object(sequences, "_cast_sequence_recipes", return_value={"profiles":[profile]}):
        values = []
        with _read(candidate, "release", new["snapshot_id"]):
            for stage in profile["stages"]:
                projected = sequences.get_runtime_action_resource_profile(candidate, character_id=10000016,
                                    skill_id=stage["skill_id"], snapshot_id=new["snapshot_id"])["cast_sequence"]
                value, policy = projected["value"], projected["resource_policy"]
                require(projected["status"] == "ready" and value["stage"] == stage["stage"] and value["max_stages"] == 3
                        and value["continuation_window"] == stage["continuation_window"] and
                        policy["sequence_cooldown_seconds"] == profile["stages"][0]["raw_cooldown_seconds"]
                        and value["cooldown_start"] == "sequence_start" and not policy["terminal_stage_restarts_cooldown"],
                        "三段连击的行为检查失败")
                values.append(value)
    return profile, values


def level_operations(path, state, recipe):
    index = {}
    with _read(path,"release",state["snapshot_id"]) as (conn, _):
        nodes = _Nodes(conn,"release")
        sources = conn.execute("SELECT source_path FROM runtime_source WHERE version_line=? AND source_path "
            "LIKE 'BinOutput/Talent/AvatarTalents/%' ORDER BY source_path", ("release",))
        for (source,) in sources:
            raw = nodes.source(source)[1]
            for name, members in raw.items():
                if not isinstance(members, list):
                    continue
                for i, op in enumerate(members):
                    if not isinstance(op,dict) or recipe["types"].get(op.get("$type"), op.get("$type")) != "AddTalentExtraLevel":
                        continue
                    fields = {recipe["fields"].get(k,k):v for k,v in op.items()}
                    require(len(fields)==len(op) and set(fields)==set(recipe["level_operation_fields"])
                        and fields["CLGIKOPIKBC"] is True and fields["talentType"] == "AvatarSkill"
                        and type(fields["extraLevel"]) is int and 1 <= fields["extraLevel"] <= 15
                        and type(fields["talentIndex"]) is int and str(fields["talentIndex"]) in recipe["talent_index_slots"],
                        f"加级字段、目标槽或单位发生变化 {source} {name}")
                    index[(source,name,i)] = (fields["talentIndex"], fields["extraLevel"])
    require(index, "未发现基准映射指向的加级操作")
    return index


def refresh_talents(baseline, candidate, old, new):
    original = talents._recipe_for_snapshot(old["upstream_commit"])
    require(original["commit"] == old["upstream_commit"], "基准库没有受审的命座字段")
    previous = level_operations(baseline,old,original)
    staged = {key: original[key] for key in ("fields","types","recipe_version")}
    if readable.applies(old, new):
        staged.update(fields={"JEPAGEOLHAB": "CLGIKOPIKBC"}, types={}, recipe_version=4)
    current = previous if old["snapshot_id"] == new["snapshot_id"] else level_operations(candidate,new,{**original, **staged})
    for identity,(slot, _) in previous.items():
        require(identity in current and current[identity][0] == slot, f"等级操作、所作用的技能或字段变化 {identity}")
    preview = {**original, **staged, "commit":new["upstream_commit"]}
    preview["recipe_fingerprint"] = fingerprint({k:v for k,v in preview.items() if k!="recipe_fingerprint"})
    values = []
    with patch.object(talents, "_recipe_for_snapshot", return_value=preview), _read(candidate, "release", new["snapshot_id"]):
        for rank in (0,3,5):
            for slot in ("skill","burst"):
                row = talents.get_runtime_talent_level(candidate, character_id=10000054, slot=slot, constellation=rank)
                require(row["status"] == "ready", "心海对照未通过，详情见当前库的命座等级查询")
                expected = 10
                for entry in row["records"]["talents"]:
                    raw = entry["config"]
                    for i in range(len(raw["raw"])):
                        source = current.get((raw["source_path"],entry["record"]["openConfig"],i))
                        if source and original["talent_index_slots"][str(source[0])] == slot:
                            expected += source[1]
                require(row["level"]["effective_level"] == expected, "该技能的实际加级与源操作不符")
                values.append([rank,slot,expected])
    return staged, {"source_operations":len(current),"checked_slots":values}


def refresh(baseline, candidate, destination):
    old, new = snapshot(baseline), snapshot(candidate)
    mappings, report = {}, {}
    for key, projection in (("cast_sequence",refresh_sequence),("talent_level",refresh_talents),("quill",refresh_quill)):
        try:
            for state in (old, new):
                verify_receipt(state["normalization"], commit=state["upstream_commit"])
            mappings[key], behavior = projection(baseline,candidate,old,new)
            report[key] = {"status":"verified","projection":behavior}
        except (ValueError, LookupError, TypeError, StopIteration) as exc:
            report[key] = {"status":"pending","reason":str(exc),"recovery":"按当前来源显式输入，复查变化的自动映射。"}
    destination.mkdir(parents=True,exist_ok=True)
    for name, data in ((f"character_effects_{new['upstream_commit']}.json",mappings),("character-effect-review.json",report)):
        (destination/name).write_text(json.dumps(data,ensure_ascii=False,indent=2)+"\n", encoding="utf-8")
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline-database", required=True, type=Path)
    parser.add_argument("--candidate-database", required=True, type=Path)
    parser.add_argument("--output-directory", required=True, type=Path)
    args = parser.parse_args()
    rows = refresh(args.baseline_database,args.candidate_database,args.output_directory)
    print(json.dumps({k:v.get("reason",v["status"]) for k,v in rows.items()},ensure_ascii=False))
    sys.exit(int(any(v["status"] != "verified" for v in rows.values())))
