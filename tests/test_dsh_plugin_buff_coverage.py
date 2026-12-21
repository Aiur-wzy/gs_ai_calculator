"""Aggregate real formula references without treating coincident windows as effects."""
from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker.buff_coverage import buff_coverage, coverage_summary
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from genshin_app.equipment.files import json_bytes


def sample():
    definitions = []
    mods = {}
    for name, owner, source in (("w1", "a", "gear"), ("w2", "a", "gear"), ("w3", "b", "gear"),
                                ("w4", "a", "passive"), ("w5", "a", None)):
        effects = []
        for index in (1, 2):
            code = name + str(index)
            effects.append({"id": code, "benefit_type_id": "benefit.stat_pct.atk"})
            mods[code] = {"buff_id": name, "effect_id": code}
        definitions.append({"id": name, "scope": "frontline", "start": 0, "end": 10,
                            "extensions": {"owner": owner, "source_id": source}, "effects": effects})
    hits = []
    events = {}
    for i, (actor, refs, origin) in enumerate([("a", ["w11", "w11", "w12", "w31"], "engine_formula"),
                                              ("b", ["w11", "w21", "w51"], "engine_formula"),
                                              ("b", ["w31", "w41"], "fixed_override")]):
        hid = "h"+str(i)
        events[hid] = {"event_id": hid, "modifier_refs": refs, "outcome": {"origin": origin}}
        hits.append({"id": hid, "t": i, "character": actor, "skill": "cast", "count": 5,
                     "damage_system": "classic" if i == 0 else "stellar"})
    return {"plan": {"manual_template": {"buffs": definitions}},
            "result": {"hits": hits, "damage_explanations": {"status": "complete",
                                                              "modifiers": mods, "events": events}}}


def query(value, **options):
    return buff_coverage(value, {"view": "buff_coverage", **options})


def test_specific_source_matches_multiple_windows_but_does_not_count_effects_as_hits():
    value = sample()
    before = deepcopy(value)
    overall = query(value)
    assert overall["matched_union_rows"] == 2 and overall["selected_hit_rows"] == 3
    assert overall["unmapped_effects"] == 2 and overall["unmatched_groups"] == 1
    assert overall["multiple_window_groups"] == 1 and overall["frontline_other_groups"] == 2
    main, = query(value, owner="a", source_id="gear")["items"]
    assert main["windows"] == 2 and main["matched_rows"] == 2
    assert main["by_character"] == {"a": 1, "b": 1} and main["other_character_rows"] == 1
    assert main["by_system"] == {"classic": 1, "stellar": 1}
    assert main["multiple_window_rows"] == 1 and main["first_multiple"] == {"id": "h1", "t": 1}
    assert query(value, owner="b", character="b")["matched_union_rows"] == 0
    assert query(value, owner="a", start=1, end=1)["matched_union_rows"] == 1
    assert query(value, damage_system="classic")["multiple_window_groups"] == 0
    assert query(value, skill="missing")["matched_union_rows"] == 0
    assert query(value, benefit_type_id="missing")["total"] == 0
    assert query(value, limit=1)["next_offset"] == 1
    assert query(value, offset=1)["items"] == overall["items"][1:]
    assert coverage_summary(value)["acceptance_effect"] == "none"
    assert value == before


def test_incomplete_and_ambiguous_evidence_cannot_block_progress():
    value = sample()
    value["result"]["damage_explanations"] = {"status": "unavailable"}
    assert coverage_summary(value)["explanation_status"] == "unavailable"
    assert coverage_summary(value)["matched_union_rows"] == 0
    value["result"]["hits"].append(value["result"]["hits"][0])
    with pytest.raises(WorkerError, match="歧义"):
        query(value)
    assert coverage_summary(value)["status"] == "unavailable"
    assert coverage_summary({"plan": {}}) is None


@pytest.mark.parametrize("kind", ["crit_rate", "crit_dmg"])
def test_unrestricted_crit_counts_actual_formula_rows_without_combining_narrow_selectors(kind):
    value = sample()
    first, second = value["plan"]["manual_template"]["buffs"][:2]
    for effect in first["effects"] + second["effects"]:
        effect.update(benefit_type_id=f"benefit.{kind}.all", applies_to={"mode": "all"})
    for hit in value["result"]["hits"]:
        hit["damage_type_ids"] = ["damage.common", "damage." + hit["damage_system"]]
    options = {"owner": "a", "source_id": "gear"}
    report = query(value, **options)
    assert report["mixed_crit_groups"] == 1
    assert report["observed_exclusive_types"] == {"classic": "damage.classic", "stellar": "damage.stellar"}
    assert report["items"][0]["unrestricted_crit"] == {
        "classic": {"rows": 1, "t": 0, "id": "h0"}, "stellar": {"rows": 1, "t": 1, "id": "h1"}}
    assert coverage_summary(value)["mixed_crit_groups"] == 1
    assert query(value, character="a")["mixed_crit_groups"] == 0
    assert query(value, start=1)["mixed_crit_groups"] == 0
    first["effects"][0]["applies_to"] = {"mode": "hits", "hit_ids": ["h0", "h1"]}
    second["effects"][0]["applies_to"] = {"mode": "types", "damage_type_ids": ["damage.stellar"]}
    report = query(value, **options)
    assert report["items"][0]["matched_rows"] == 2
    assert "unrestricted_crit" not in report["items"][0]
    assert not report["observed_exclusive_types"] and not report["mixed_crit_groups"]


def test_cross_system_crit_uses_entire_result_to_check_tag_even_when_filtered():
    value = sample()
    effect = value["plan"]["manual_template"]["buffs"][0]["effects"][0]
    effect.update(benefit_type_id="benefit.crit_dmg.all", applies_to={"mode": "all"})
    hits = value["result"]["hits"]
    hits[0]["damage_type_ids"] = ["damage.normal_attack"]
    hits[1]["damage_type_ids"] = hits[2]["damage_type_ids"] = ["damage.reaction"]
    hits[2]["damage_system"] = "lunar"
    report = query(value, end=1)
    assert report["mixed_crit_groups"] == 1
    assert report["observed_exclusive_types"] == {"classic": "damage.normal_attack"}
    hits[2].update(damage_system="stellar", damage_type_ids=["damage.other"])
    assert query(value, end=1)["observed_exclusive_types"] == {"classic": "damage.normal_attack"}
    del hits[2]["damage_type_ids"]
    assert query(value, end=1)["observed_exclusive_types"] == {}


def test_bounded_and_unambiguous_filters():
    value = sample()
    for bad in ({"owner": 1}, {"source_id": ""}, {"limit": 0}, {"offset": -1}, {"start": 3, "end": 2},
                {"damage_system": []}, {"change": True}):
        with pytest.raises(WorkerError):
            query(value, **bad)
    buffs = value["plan"]["manual_template"]["buffs"]
    for i in range(99):
        row = deepcopy(buffs[0])
        row["id"] = "source"+str(i)
        row["extensions"]["source_id"] = str(i)+"长"*480
        buffs.append(row)
    page = query(value, limit=64)
    assert len(json_bytes(page["items"])) < 24 * 1024 and page["next_offset"] < 64
    assert len(json_bytes(coverage_summary(value))) <= 5600
