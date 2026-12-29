"""Contrast executed, mixed-system casts without declaring a required combo."""
from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker.cast_comparison import component_example


def casts():
    model = {"actions": [], "abilities": []}
    log, hits = [], []
    graph = {"status": "complete", "events": {}, "sources": {}}
    for cast, start, extras in [("right", 1, [0.6, 0.9, 1.4]), ("left", 11, [0.6, 0.9])]:
        ability = "cast-" + cast
        model["abilities"].append(dict(id=ability, character="caster", action_type_id="action.skill",
                                       variant="tap", effective_level=8))
        model["actions"].append(dict(id=cast, start=start, ability_id=ability, occupation_end=start + 2))
        log.append(dict(action_id=cast, type="action", character="caster", t=start, status="passed", cycle=0))
        for kind, offsets in [("classic", [0.4, 0.8]), ("lunar", extras)]:
            for offset in offsets:
                key = str(len(hits))
                binding = dict(character="caster", skill=kind + "-skill", damage_type_ids=["test"], damage_system=kind)
                hits.append(dict(id=key, t=start+offset, expected=1, explanation_ref=key, **binding))
                graph["events"][key] = dict(character="caster", event_id=key, source_ref=key,
                                            outcome={"origin": "engine_formula"}, t=start+offset)
                graph["sources"][key] = dict(action_id=cast, ability_id=ability, area_id="center", element="hydro",
                                             cycle=0, lineage_status="execution_bound", target_id="T", **binding)
    return {"plan": {"rotation_model": model},
            "result": {"hits": hits, "damage_explanations": graph, "rotation_check": {"event_log": log},
                       "damage_report_window": dict(status="complete", start=0, end=20, excluded_hit_count=0)}}


def test_mixed_casts_work_in_either_order_with_distinct_ability_and_action_ids():
    v = casts()
    for _ in range(2):
        baseline = deepcopy(v)
        example = component_example(v)
        assert example["acceptance_effect"] == "none"
        assert example["anchor_rows"] == 2 and example["other_system"] == "lunar"
        assert example["shorter"]["start"] == 11 and example["shorter"]["rows"] == 2
        assert example["longer"]["start"] == 1 and example["longer"]["rows"] == 3
        assert v["result"]["hits"][example["example_hit_index"]]["id"] == "4"
        assert v == baseline
        v["plan"]["rotation_model"]["actions"].reverse()
        v["result"]["hits"].reverse()


@pytest.mark.parametrize("case", ["different_variant", "different_actor", "different_level", "different_target",
                                  "different_area", "cancel", "late", "window", "duplicate", "excluded", "same",
                                  "report_pending", "not_bound", "missing", "failed", "repeat", "count", "weight",
                                  "override", "broken_anchor", "broken_prefix", "shifted_start", "different_skill"])
def test_no_cast_claim_for_partial_or_incompatible_evidence(case):
    v = casts()
    result = v["result"]
    model = v["plan"]["rotation_model"]
    graph = result["damage_explanations"]
    window = result["damage_report_window"]
    action = model["actions"][1]
    ability = model["abilities"][1]
    log = result["rotation_check"]["event_log"]
    if case == "different_variant":
        ability["variant"] = "hold"
    elif case == "different_actor":
        ability["character"] = "teammate"
    elif case == "different_level":
        ability["effective_level"] += 1
    elif case in ("different_target", "different_area"):
        for i in range(5, 9):
            graph["sources"][str(i)]["target_id" if case == "different_target" else "area_id"] = "other"
    elif case == "cancel":
        action["occupation_end"] = 12
    elif case == "late":
        model["actions"][0]["occupation_end"] = 2
    elif case == "window":
        window["end"] = 12.2
    elif case == "duplicate":
        log.append(log[1])
    elif case == "excluded":
        window["excluded_hit_count"] = 1
    elif case == "same":
        result["hits"].pop(4)
    elif case == "report_pending":
        window["status"] = "pending"
    elif case == "not_bound":
        graph["sources"]["8"]["lineage_status"] = "unknown"
    elif case == "missing":
        graph["status"] = "partial"
    elif case == "failed":
        log[1]["status"] = "failed"
    elif case == "repeat":
        log[1]["cycle"] = 1
    elif case in ("count", "weight"):
        result["hits"][5]["count" if case == "count" else "result_weight"] = 2
    elif case == "override":
        graph["events"]["6"]["outcome"]["origin"] = "fixed_override"
    elif case in ("broken_anchor", "broken_prefix"):
        i = 5 if case == "broken_anchor" else 7
        result["hits"][i]["t"] += 0.01
        graph["events"][str(i)]["t"] += 0.01
    elif case == "shifted_start":
        log[1]["t"] += 0.2
    elif case == "different_skill":
        result["hits"][7]["skill"] = graph["sources"]["7"]["skill"] = "another"
    assert component_example(v) is None
