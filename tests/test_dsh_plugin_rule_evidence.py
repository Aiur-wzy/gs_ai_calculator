"""Independent, read-only evidence. No character names or combat results drive the selectors."""
import copy
import sqlite3

import pytest

from genshin_app.dsh_plugin_worker import rule_sources as sources
from genshin_app.dsh_plugin_worker import selected_rules as selections
from genshin_app.dsh_plugin_worker.effect_evidence import _same_time, add_evidence
from genshin_app.equipment.files import json_bytes
from genshin_engine.special_reaction_contracts import DIRECT_ONLY_TAGS, REQUIRED_CAPABILITY_TAGS
from test_effect_observation_causal import assemble_damage_explanations, attribute_fixture, saved_result
from test_general_target_conditions import execute_mechanics, fixture, model, source

LINE = "beta"
COMMIT = "test-snapshot"


def character():
    board = {"kind": "genshin-whiteboard", "version_line": LINE,
             "team": [{"id": "custom", "db_character_id": 78, "constellation": 1, "character_ref": {
                 "kind": "database", "entity_type": "character", "database_id": 78,
                 "version_line": LINE, "skill_depot_id": 201}}]}
    data = {"character": {"id": 78, "version_line": LINE}, "depot_navigation": {
        "character_id": 78, "state": "ready", "depots": [{"skill_depot_id": 201, "references": [
            {"source_id": 8, "kind": "inherent_skill", "status": "own_record"},
            {"source_id": 9, "kind": "talent", "slot": "C1", "status": "own_record"}]}]},
        "extra_info": [{"source_id": 8, "target_id": 78, "info_type": "inherent_skill",
                        "name": "同名词条", "proud_skill_group_id": 8, "version_line": LINE,
                        "desc_status": "present", "desc_template": "满足条件的角色获得加成，同时回复能量。",
                        "desc_source": {"upstream_commit": COMMIT, "record_id": 85,
                                        "table": "ProudSkillExcelConfigData", "text_map_hash": 99}}],
        "talents": [{"character_id": 78, "version_line": LINE, "id": 9, "level": 1,
                     "desc_template": "{LINK#P85}同名词条{/LINK}的持续时间增加。",
                     "desc_source": {"upstream_commit": COMMIT, "record_id": 9, "table": "AvatarTalentExcelConfigData"}}]}
    return board, data


def test_catalog_source_requires_matching_proof_and_form():
    _, data = character()
    entry = {"character_id": 78, "required_skill_depot_id": 201,
             "capability_tags": [REQUIRED_CAPABILITY_TAGS["stellar_superconduct"]],
             "evidence": {"desc_text_map_hash": 99, "proud_skill_group_id": 8, "proud_skill_id": 85}}
    found = sources._source(entry, data, COMMIT, {})
    assert found["conversion"] == ["stellar_superconduct"]
    assert "回复能量" in found["text"] and not found["conditional_direct"]
    assert sources._source(entry, data, "other", {}) is None
    assert sources._source(dict(entry, required_skill_depot_id=202), data, COMMIT, {}) is None
    data["depot_navigation"]["depots"][0]["references"][0]["kind"] = "special_passive"
    entry["capability_tags"] = [DIRECT_ONLY_TAGS["stellar_superconduct"]]
    assert sources._source(entry, data, COMMIT, {}) is None
    limited = sources._source(entry, data, COMMIT, {99: "限定场地"})
    assert limited["conditional_direct"] == ["stellar_superconduct"] and not limited["conversion"]
    assert sources.qualification_sources(None, {}, set(range(5))) is None


def test_roster_does_not_leak_previews_or_other_forms(monkeypatch):
    board, data = character()
    monkeypatch.setattr(selections, "_read_line", lambda *_: (COMMIT, {("character", 78): data}))
    before = copy.deepcopy(board)
    preview = selections.selected_rules(board, "db", additions=[{"actor_id": "custom"}], preview=True)
    rank = preview["actors"][0]["unlocked"][0]
    assert preview["scope"] == "preview" and rank["reference"] == ["P85"]
    assert rank["compare"]["base"] == data["extra_info"][0]["desc_template"]
    assert selections.selected_rules(board, "db", additions=[{"actor_id": "elsewhere"}]) is None
    assert board == before
    board["team"][0]["constellation"] = 0
    assert selections.selected_rules(board, "db")["actors"][0]["unlocked"] == []
    board["team"][0]["character_ref"]["skill_depot_id"] = 999
    assert selections.selected_rules(board, "db")["actors"][0]["status"] == "check_form"
    board["team"][0]["character_ref"]["database_id"] = 123
    assert selections.selected_rules(board, "db") is None


def test_roster_unknown_and_large_sources_are_optional(monkeypatch):
    board, data = character()
    data["extra_info"][0]["desc_template"] *= 200
    monkeypatch.setattr(selections, "_read_line", lambda *_: (COMMIT, {("character", 78): data}))
    rules = selections.selected_rules(board, "db")
    row = rules["actors"][0]["unlocked"][0]
    assert row["reference"] == ["P85"] and "compare" not in row
    assert len(json_bytes(rules)) <= 4096

    def broken(*_):
        raise sqlite3.OperationalError("old table")
    monkeypatch.setattr(selections, "_read_line", broken)
    assert selections.selected_rules(board, "db") is None


def test_explicit_conflict_and_ambiguous_title_do_not_silently_fall_back():
    rows = [(("S", 7), {"name": "同名词条"}), (("P", 8), {"name": "同名词条"})]
    assert not list(selections._links("同名词条", rows))
    assert not list(selections._links("{LINK#P7}同名词条{/LINK}", rows[:1]))
    assert list(selections._links("同名词条", rows[:1]))[0][0] == "title_only"
    assert list(selections._links("{LINK#P8}同名词条{/LINK}", rows[::-1]))[0][1] == ("P", 8)


def test_multi_slot_equipment_and_thresholds_are_selected_not_summed():
    groups = [{"source_index": i, "affix_group_id": 12 + i, "refinements": [
        {"refinement": r, "affix_id": i * 10 + r, "affix_group_id": 12 + i} for r in (1, 5)]} for i in (0, 1)]
    pick = {"refinements": [{"source_index": i, "affix_group_id": 12 + i, "refinement": r}
                            for i, r in ((0, 1), (1, 5))]}
    assert [r["affix"] for r in selections._affixes("weapon", {"effects": groups}, pick)] == [1, 15]
    pick["refinements"][0]["affix_group_id"] = 99
    assert [r["affix"] for r in selections._affixes("weapon", {"effects": groups}, pick)] == [15]
    effects = [{"required_count": i, "relation_status": "present", "effect": {"affix_id": i}} for i in (2, 4)]
    for n in (2, 4, 2):
        rows = selections._affixes("artifact_set", {"effects": effects}, {"count": n})
        assert [r["affix"] for r in rows] == [k for k in (2, 4) if k <= n]


def conditions(matches=None):
    template, rotation, mechanics = fixture((0, 0, 0))
    mechanics["elemental_model"] = model()
    mechanics["elemental_model"]["profiles"][0]["gauge_units"] = 4
    for n, element in enumerate(("cryo", "pyro", "cryo")):
        template["hits"][n]["element"] = element
        mechanics["hit_events"][n]["application"] = {"profile_id": element, "target_id": "enemy", "landed": True}
    mechanics["fixed_effect_sources"] = [source()]
    out = execute_mechanics(template, rotation, mechanics, matches=matches)
    plan = {"manual_template": template, "mechanics_model": mechanics}
    result = saved_result(out)
    result["rotation_check"]["damage_interpretation"] = {"kind": result["rotation_check"]["damage_interpretation"]}
    report = {"mechanics_model": mechanics, "plan": {"resolved_template": out["resolved_template"]},
              "input_fingerprint": "fixture", "output_fingerprint": "fixture", "source_fingerprint": "fixture"}
    assemble_damage_explanations(plan, result, report)
    return {"plan": plan, "result": result}


def project(calc, index=None, budget=32768):
    page = {"view": "summary"} if index is None else {"view": "hits", "items": [
        {"origin": "engine", "json_pointer": f"/result/hits/{index}"}]}
    add_evidence(page, calc, "historic", summary=index is None, max_bytes=budget)
    return page.get("effect_evidence")


def test_condition_before_application_and_same_tick_order_are_preserved():
    calc = conditions()
    before = copy.deepcopy(calc)
    samples = [project(calc, index)["condition"] for index in range(3)]
    assert [v["automatic"] for v in samples] == [False, True, False]
    assert [v["formula_reference"] for v in samples] == [False, True, False]
    assert all(v["phase"] == "before_application" for v in samples)
    assert samples[0]["auras"] == [] and "cryo" in samples[1]["auras"]
    assert calc == before
    assert project(calc, 0, 190) is None
    assert project(calc, 99) is None
    sample = calc["result"]["target_state_samples"][calc["result"]["target_condition_trace"][1]["target_sample_ref"]]
    for key, other in (("event_id", "h0"), ("cycle", 1), ("target_id", "other"), ("t", 1)):
        saved = sample[key]
        sample[key] = other
        check = project(calc, 1)["condition"]
        assert check["sample"] == "unconfirmed" and "automatic" not in check
        sample[key] = saved
    calc["result"]["target_state_samples"].clear()
    assert project(calc, 1)["condition"]["sample"] == "unconfirmed"


def test_user_inclusion_and_exclusion_are_not_rejudged():
    calc = conditions([{"fixed_source_id": "condition", "effect_id": "crit", "hit_id": hit, "operation": op}
                       for hit, op in (("h0", "include"), ("h1", "exclude"))])
    included, excluded = (project(calc, i)["condition"] for i in range(2))
    assert not included["automatic"] and included["applied"] and included["formula_reference"]
    assert excluded["automatic"] and not excluded["applied"] and not excluded["formula_reference"]
    assert (included["override"], excluded["override"]) == ("include", "exclude")


def test_same_time_other_actor_is_context_only_no_cross_target():
    state = {"knowledge": "known", "target_id": "enemy", "t": 1, "auras": []}
    record = {"target_id": "enemy", "type": "elemental_application", "status": "executed", "cycle": 0, "t": 1,
              "character": "a", "before": state, "after": {**state, "auras": [{"element": "cryo"}]}}
    trace = [dict(record, target_id="other"), dict(record, cycle=1), record, dict(record, character="b")]
    context = _same_time({"elemental": {"trace": trace}}, "enemy", 0, 1)
    assert [r["index"] for r in context["applications"]] == [2, 3]
    assert "applied" not in context
    assert _same_time({"elemental": {"trace": trace * 3}}, "enemy", 0, 1) is None


def test_attribute_path_distinguishes_provider_and_recipient_and_overlap():
    plan, result = attribute_fixture(assembled=True)
    calc = {"plan": plan, "result": result}
    row = project(calc)
    assert row["character"] == "a" and row["attribute_example"]["provider"] == "b"
    assert row["attribute_example"]["stat"] == "hp"
    assert row["attribute_example"]["t_us"] == 200000
    assert row["direct"] == 1 and row["attribute"] == 2 and row["both"] == 1
    assert row["attribute_example"]["read"]["pointer"].startswith("/result/attribute_ledger/receipts/")
    assert len(json_bytes(row)) <= 1024
    event = next(iter(result["damage_explanations"]["events"].values()))
    event["outcome"]["origin"] = "external"
    assert project(calc) is None


def test_resources_do_not_equate_spending_or_opportunities_to_credits():
    log = [{"cycle": 0, "type": "energy_spawn", "status": "passed", "id": "p", "t": 0.1, "frontline": "caster"},
           {"cycle": 0, "type": "energy_spend", "status": "passed", "t": 0.2, "energy": [{"before": 20}]},
           {"cycle": 0, "type": "energy_credit", "status": "passed", "spawn_id": "p", "frontline": "receiver",
            "t": 0.4, "energy": [{"character": "receiver", "gain": 6, "before": 15, "after": 21}]}]
    calc = {"plan": {}, "result": {"hits": [], "rotation_check": {"event_log": log}}}
    sample = project(calc)
    assert sample["first_credit"]["character"] == "receiver" and sample["spawn"]["frontline"] == "caster"
    assert sample["first_credit"]["after"] == 21
    log[0]["t"] = 1
    assert "spawn" not in project(calc)
    log.pop()
    assert project(calc) is None
