"""Revalidate reviewed artifact mappings against a candidate SQLite snapshot.

Writes a staged compiler resource and an itemized report to the output directory.
Database bytes and installed compiler resources remain under the release process.
"""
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
from genshin_db.equipment_queries import equipment_read_session
from genshin_db.runtime_catalog import fingerprint
from genshin_db.runtime_queries import assemble_runtime_source, get_runtime_status
from genshin_engine.runtime_compiler import compile_source, compiler_caps
from genshin_engine.runtime_target_state_compiler import compile_target_state_source, target_state_compiler_caps
from genshin_engine.runtime_reaction_benefit_compiler import compile_reaction_benefit_source, reaction_benefit_compiler_caps
from genshin_runtime import equipment_effect_snapshots as profiles
from genshin_runtime.normalization import verify_receipt
from scripts import review_effects_7350 as readable


def nodes(bundle):
    if len(bundle["abilities"]) != 1 or not bundle["reference_closed"]:
        raise ValueError("来源不完整，或已经包含多个能力。")
    return {"ability": (bundle["abilities"][0], "payload"), "talent": (bundle["talent"], "operations"),
            "affix": (bundle["affix"], "record")}


def origin(row, value):
    return {key: row[key] for key in ("source_path", "source_sha256", "json_pointer")} | {"node_sha256": fingerprint(value)}


def compare_source(name, old, new):
    reviewed = profiles.recipe(old, name)
    if not reviewed:
        raise ValueError("基准快照没有该项已审核的映射。")
    for key in ("affix_id", "affix_group_id", "source_level", "version_line"):
        if old["source"][key] != new["source"][key]:
            raise ValueError("装备身份、资料线或效果变体变化。")
    for bundle in (old, new):
        verify_receipt(bundle["normalization"], commit=bundle["source"]["upstream_commit"])
    previous, current = nodes(old), nodes(new)
    candidate = copy.deepcopy(reviewed)
    transition = readable.applies(old["source"], new["source"])
    if transition:
        candidate.update(readable.equipment_rules(name))
    for kind, (source, field) in previous.items():
        old_value = source[field]
        new_source = current[kind][0]
        new_value = new_source[field]
        if origin(source, old_value) != reviewed["nodes"][kind]:
            raise ValueError("基准完整节点与已审核映射不符：" + kind)
        if new_source["source_path"] != source["source_path"]:
            raise ValueError("源文件归属变化：" + kind)
        candidate["nodes"][kind] = origin(new_source, new_value)
        if kind == "affix":
            before = old_value["paramList"]
            after = new_value["paramList"]
            if (len(before) != len(after) or after != new["param_list"]
                    or any(type(v) not in (float, int) or not math.isfinite(v) for v in after)):
                raise ValueError("参数数量、类型或数据库投影变化。")
            if old_value != {**new_value, "paramList": before}:
                raise ValueError("被动身份、分支或说明来源变化。")
        elif transition:
            if readable.canonical_node(old, reviewed, kind) != readable.canonical_node(new, candidate, kind):
                raise ValueError("字段对齐后完整节点仍发生变化：" + kind)
        elif old_value != new_value:
            raise ValueError("触发、受益者、字段或时钟所在的完整节点发生变化：" + kind)
    return candidate


def check_behavior(name, new):
    params = new["param_list"]
    if name == "target_state":
        scenario = target_state_compiler_caps()["default_scenario"]
        scenario.update(status="assumed", source="候选快照行为核对")
        compiler, extra = compile_target_state_source, {}
    elif name == "reaction_benefit":
        scenario = reaction_benefit_compiler_caps()["default_scenario"]
        scenario.update(target_id="enemy", origin_target_range="within_source_range", initial_source_effects="none",
                        event_order_policy="declared_atomic_hit_order", status="assumed", source="候选快照行为核对")
        compiler, extra = compile_reaction_benefit_source, {"period": 20}
    else:
        scenario = compiler_caps()["default_scenario"]
        scenario.update(static_policy="execute")
        compiler, extra = compile_source, {"period": 20}
    def run():
        return compiler(new, owner="a", source_id="audit:upstream", scenario=scenario, **extra)
    probe = run()
    scenario.update(probe.get("required_confirmation", {}))
    out = run()
    if out["status"] != "ready":
        raise ValueError("行为检查未能编译：" + str(out["issues"][:2]))
    if name == "target_state":
        effects = out["fixed_effect_sources"][0]["effects"]
        observations = [(e["value"], e["target_predicate"]["kind"]) for e in effects]
        expected = [(params[0], "any"), (params[1], "target_status")]
    elif name == "reaction_benefit":
        rules = out["rules"]
        observations = [out["static_parts"][0]["rule"]["value"],
                        sorted((r["effects"][0]["value"], r["timing"]["duration"],
                                tuple(r["trigger"]["reaction_elements"])) for r in rules)]
        expected = [params[0], sorted((params[1],params[2],(e,)) for e in ("cryo","hydro"))]
    elif name == "burst_damage":
        part, = out["static_parts"]
        observations = [part["rule"]["value"], part["delivery"]["effect"]["applies_to"]["damage_type_ids"]]
        expected = [params[0], ["damage.elemental_burst"]]
    else:
        rule, = out["rules"]
        observations = [rule["effects"][0]["value"], rule["timing"]["duration"], rule["stacking"].get("shared_key"),
                        rule["trigger"]["action_type_ids"]]
        expected = [params[0], params[1], "equipment.15007.4.team_attack", ["action.elemental_burst"]]
    if observations != expected:
        raise ValueError(f"来源参数与独立行为预期不符。实际 {observations}，预期 {expected}")
    return observations


def read_sources(path):
    output = {}
    with equipment_read_session(path):
        for name, affix in profiles.AFFIX_IDS.items():
            try:
                output[name] = assemble_runtime_source(path, affix)
            except (ValueError, LookupError) as error:
                output[name] = str(error)
    return output


def refresh(baseline, candidate, destination):
    old = read_sources(baseline)
    new = old if baseline.resolve() == candidate.resolve() else read_sources(candidate)
    staged, report = {}, {}
    commits = {b["source"]["upstream_commit"] for b in new.values() if isinstance(b, dict)}
    commit = get_runtime_status(candidate)["upstream_commit"]
    if commits - {commit}:
        raise ValueError("候选来源不能定位到同一快照。")
    for name in profiles.AFFIX_IDS:
        try:
            for label, entry in (("基准库",old[name]), ("候选库",new[name])):
                if not isinstance(entry,dict):
                    raise ValueError(f"{label}无法读取该项完整来源，{entry}")
            item = compare_source(name, old[name], new[name])
            # This isolated build command previews the exact candidate, with no installation.
            with patch.object(profiles, "_recipes", return_value={name:item}):
                observed = check_behavior(name, new[name])
            staged[name] = item
            report[name] = {"status":"verified","projection":observed}
        except (ValueError, KeyError, IndexError, TypeError) as error:
            report[name] = {"status":"pending","reason":str(error),"recovery":"保留显式输入，复核变化的来源。"}
    destination.mkdir(parents=True,exist_ok=True)
    for filename, value in ((f"equipment_effects_{commit}.json", staged), ("equipment-effect-review.json", report)):
        (destination/filename).write_text(json.dumps(value,ensure_ascii=False,indent=2)+"\n", encoding="utf-8")
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline-database", type=Path, required=True)
    parser.add_argument("--candidate-database", type=Path, required=True)
    parser.add_argument("--output-directory", type=Path, required=True)
    args = parser.parse_args()
    report = refresh(args.baseline_database, args.candidate_database, args.output_directory)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    sys.exit(int(any(row["status"] != "verified" for row in report.values())))
