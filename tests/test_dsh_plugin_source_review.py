"""Review the declaration, then independently inspect the reported clock and formula."""
from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker.energy_hits import energy_hit_timing, timing_summary
from genshin_app.dsh_plugin_worker.energy_sources import (
    burst_credit_timing,
    declared_spend_timing,
    energy_sources,
    preflight_energy_review,
    remove_particles,
    source_trial,
)
from genshin_app.dsh_plugin_worker.factor_review import executed_factors
from genshin_app.dsh_plugin_worker.hit_review import (
    missed_hits,
    order_review,
    unlanded_review,
)
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from genshin_app.dsh_plugin_worker.prototype_fields import declaration_summary
from genshin_engine.constants import MULTIPLICATIVE_ZONES


def test_energy_hit_neighbors_keep_trigger_distinct_from_owner_and_use_only_reported_times():
    events = [{"id": str(i), "action_id": "use", "type": "energy_direct"} for i in range(3)]
    drop = {"id": "drop", "type": "energy_spawn", "action_id": "use", "element": "clear", "source_kind": "weapon"}
    plan = {"rotation_model": {"characters": [{"id": "a"}, {"id": "b"}],
                               "abilities": [{"id": "ability", "character": "a"}],
                               "actions": [{"id": "use", "ability_id": "ability"}], "events": [*events, drop]}}
    log = [dict(event, status="passed", source_cycle=0, t=i) for i, event in enumerate([*events, drop])]
    log.extend([dict(log[0], source_cycle=1), dict(log[0], status="failed"), dict(log[0], action_id="other")])
    hit = {"character": "b", "t": 1, "damage_system": "classic", "damage_type_ids": ["skill"]}
    hits = [hit, hit, dict(hit, character="a"), dict(hit, t=2, result_weight=0),
            dict(hit, t=2.5, damage_system="stellar"), dict(hit, t=3), dict(hit, t=2, damage_type_ids=["attack"])]
    result = {"hits": hits, "rotation_check": {"event_log": log}}
    data = {"plan": plan, "result": result}
    before = deepcopy(data)
    summary = timing_summary(plan, result)
    assert [g["without_same_time_hit"] for g in summary["groups"]] == [2, 1]
    request = {"view": "energy_hit_timing", "action_owner": "a", "trigger_character": "b",
               "event_type": "energy_direct", "damage_system": "classic", "damage_type_id": "skill"}
    report = energy_hit_timing(data, {**request, "limit": 2})
    assert report["events"] == 3 and report["without_same_time_hit"] == 2
    assert report["damage_times"] == 2 and report["next_offset"] == 2
    assert report["rows"] == [
        {"id": "0", "t": 0, "same_time_rows": 0, "previous_t": None, "next_t": 1},
        {"id": "1", "t": 1, "same_time_rows": 2, "previous_t": None, "next_t": 3}]
    tail = energy_hit_timing(data, {**request, "offset": report["next_offset"]})
    assert tail["next_offset"] is None and tail["rows"][0]["previous_t"] == 1
    assert tail["rows"][0]["next_t"] == 3
    assert energy_hit_timing(data, {**request, "event_type": "energy_spawn", "source_kind": "weapon",
                                    "element": "clear"})["rows"][0]["same_time_rows"] == 1
    assert energy_hit_timing(data, {**request, "action_owner": "b"})["events"] == 0
    for bad in ({"view2": "query"}, {"limit": True}, {"offset": -1}, {"trigger_character": []},
                {"action_owner": "missing"}, {"damage_system": None}, {"event_type": "energy_credit"}):
        with pytest.raises(WorkerError):
            energy_hit_timing(data, {**request, **bad})
    assert data == before


def _weapon_scenario(initial=4):
    from genshin_app.rotation_check import _check_preflight

    source = {"status": "assumed", "source": "两人限时测试"}
    once = {**source, "repeat": {"mode": "once"}, "order": 0}
    member = {**source, "energy_capacity": 10, "initial_energy": initial, "energy_recharge": 1}
    ability = {**source, "cooldown": None, "energy": None, "rules": [], "character": "one"}
    model = {
        "schema_version": 1, "period": 10, "initial_frontline": "one", "initial_cooldowns": [],
        "characters": [dict(member, id="one", element="anemo"), dict(member, id="two", element="hydro")],
        "abilities": [dict(ability, id="e", action_type_id="action.elemental_skill"),
                      dict(ability, id="s", action_type_id="action.switch"),
                      dict(ability, id="q", character="two", action_type_id="action.elemental_burst",
                           energy={"required": 10, "amount": 10})],
        "actions": [dict(once, id="cast", ability_id="e", start=0, occupation_end=.4),
                    dict(once, id="switch", ability_id="s", start=.5, occupation_end=.6, switch_to="two"),
                    dict(once, id="burst", ability_id="q", start=2, occupation_end=3)],
        "events": [dict(once, id="drop", type="energy_spawn", action_id="cast", count=3, t=1,
                        source_kind="weapon", particle_type="particle", element="clear"),
                   dict(once, id="gain", type="energy_credit", credit_at=1.2, count=3, spawn_id="drop"),
                   dict(once, id="spend", type="energy_spend", action_id="burst", t=2, order=1,
                        character="two", required=10, amount=10)]}
    template = {"characters": [{**c, "stats": {"energy_recharge": 1}} for c in model["characters"]],
                "hits": [], "switches": [{"t": .5, "character": "two"}]}
    return {"rotation_model": model}, _check_preflight(template, model, native=True)


def test_preflight_reports_declared_sensitivity_once_and_preserves_baseline():
    plan, check = _weapon_scenario()
    original = deepcopy((plan, check))
    reviewed = preflight_energy_review(plan, check)
    comparison = reviewed["without_group"]
    assert reviewed["acceptance_effect"] == "none"
    assert comparison["basis"] == "declared_rotation_only" and comparison["status"] == "shortfall"
    assert comparison["action_owner"] == "one" and comparison["spawn_count"] == comparison["credit_count"] == 1
    assert comparison["first_shortfall"] == {"id": "spend", "action_id": "burst", "t": 2,
                                             "character": "two", "before": 4, "required": 10, "deficit": 6}
    assert original == (plan, check)
    covered = preflight_energy_review(*_weapon_scenario(10))["without_group"]
    assert covered["status"] == "no_shortfall_observed" and "first_shortfall" not in covered
    assert "without_group" not in (preflight_energy_review(*_weapon_scenario(1)) or {})


def test_energy_repair_selects_exact_declarations_and_preserves_spend_and_other_sources():
    plan, check = _weapon_scenario()
    selection = preflight_energy_review(plan, check)["without_group"]["particle_removal"]
    query = {"view": "energy_source_trial", "action_owner": "one", "source_kind": "weapon",
             "element": "clear", "expected_count": 1}
    trial, how = source_trial(plan, check["event_log"], query)
    assert how["particle_removal"] == selection
    model = deepcopy(plan["rotation_model"])
    before = deepcopy(model)
    receipt = remove_particles(model, selection)
    assert receipt["removed_spawns"] == receipt["removed_credits"] == 1
    assert model == {**before, "events": before["events"][2:]}
    assert [op["path"] for op in trial["trials"][0]["operations"]] == [
        "/rotation_model/events/1", "/rotation_model/events/0"]
    with pytest.raises(WorkerError):
        remove_particles(model, selection)


@pytest.mark.parametrize("case", ["order", "owner", "shift", "amount", "bool", "repeat", "pick",
                                  "link", "count", "dupe", "digest", "direct", "other"])
def test_particle_selection_rejects_stale_invalid_and_unrelated_inputs_before_writing(case):
    plan, check = _weapon_scenario()
    spec = preflight_energy_review(plan, check)["without_group"]["particle_removal"]
    model = plan["rotation_model"]
    rows = model["events"]
    if case == "order":
        rows.reverse()
    elif case == "owner":
        spec["action_owner"] = "two"
    elif case == "shift":
        model["actions"][0]["start"] = 0.1
    elif case == "amount":
        rows[0]["count"] = 1.5
    elif case == "bool":
        spec["spawn_indices"] = [False]
    elif case == "repeat":
        rows[1]["repeat"] = {"mode": "each_cycle"}
    elif case == "pick":
        spec["spawn_indices"] = [2]
    elif case == "link":
        rows[1]["spawn_id"] = "other"
    elif case == "count":
        spec["credit_count"] = 2
    elif case == "dupe":
        rows.append(rows[0])
    elif case == "digest":
        spec["digest"] = "0" * 64
    elif case == "direct":
        rows[0]["type"] = "energy_direct"
    else:
        rows[0]["source_kind"] = "skill"
    original = deepcopy(model)
    with pytest.raises(WorkerError):
        remove_particles(model, spec)
    assert model == original


@pytest.mark.parametrize("case", ["compiled", "repeat", "budget", "different_owner", "partial", "multiple"])
def test_preflight_skips_unsafe_or_ambiguous_energy_comparison(case, monkeypatch):
    plan, check = _weapon_scenario()
    model = check["resolved_rotation_model"]
    if case == "compiled":
        model["events"].reverse()
    elif case == "repeat":
        model["events"][0]["repeat"] = {"mode": "each_cycle"}
        plan["rotation_model"]["events"][0]["repeat"] = {"mode": "each_cycle"}
    elif case == "budget":
        model["max_cycles"] = 5
    elif case == "different_owner":
        model["abilities"][0]["character"] = "two"
    elif case == "partial":
        check["event_log"].append({"type": "energy_direct", "status": "passed", "cycle": 0, "id": "unknown", "t": 1})
    else:
        second = dict(model["events"][0], id="another", element="hydro")
        model["events"].append(second)
        plan["rotation_model"]["events"].append(second)
        drop = next(row for row in check["event_log"] if row["id"] == "drop")
        check["event_log"].append(dict(drop, id="another"))
    monkeypatch.setattr("genshin_engine.rotation.check_rotation", lambda *_: pytest.fail("unexpected replay"))
    assert "without_group" not in preflight_energy_review(plan, check)


def test_discarding_credit_that_invalidates_a_rule_is_inconclusive():
    plan, check = _weapon_scenario()
    model = check["resolved_rotation_model"]
    model["abilities"][0]["rules"] = [{"id": "trigger", "kind": "energy_spawn"}]
    model["actions"][0]["rule_outcomes"] = [{"rule_id": "trigger", "status": "triggered", "event_ids": ["drop"]}]
    plan["rotation_model"] = deepcopy(model)
    comparison = preflight_energy_review(plan, check)["without_group"]
    assert comparison["status"] == "inconclusive" and "first_shortfall" not in comparison


def test_preflight_advisory_never_promotes_owner_estimate_to_trigger_or_calculation_proof():
    drop = {"id": "drop", "type": "energy_spawn", "action_id": "x", "source_kind": "weapon",
            "element": "clear", "t": 3, "source_cycle": 0, "status": "passed"}
    plan = {"rotation_model": {"abilities": [{"id": "cast", "character": "a"}],
                               "actions": [{"id": "x", "ability_id": "cast"}], "events": [drop]}}
    check = {"event_log": [dict(drop, frontline="a"), dict(drop, source_cycle=1, frontline="b")]}
    assert preflight_energy_review(plan, check) is None
    check["event_log"][0]["frontline"] = "b"
    snapshot = deepcopy(check)
    report = preflight_energy_review(plan, check)
    assert check == snapshot
    assert report["weapon_other_frontline"] == 1 and report["first_other"]["t"] == 3
    assert report["basis"] == "declared_preflight_only" and report["acceptance_effect"] == "none"
    assert report["credit_timing"] is None and preflight_energy_review(plan, {}) is None


def test_declared_margin_does_not_imply_a_verified_start_or_reorder_same_tick_events():
    base = {"source_cycle": 0, "status": "passed", "character": "p"}
    gain = dict(base, type="energy_credit", id="gain", t=0.965,
                energy=[{"character": "p", "before": 8, "after": 12, "gain": 4}])
    cast = dict(base, type="action", action_id="q", t=1, run_id="0:q")
    debit = dict(base, type="energy_spend", action_id="q", t=1, before=12, required=9, amount=11)
    burst = dict(cast, before=12, spend=11, required=9, balance_sample="declared_spend_event")
    log = [gain, cast, debit]
    result = declared_spend_timing([burst], log)
    assert result["basis"] == "declared_spend_only"
    entry, = result["nearest"]
    assert entry["short_before_credit"] == 3 and entry["seconds_to_spend"] == 0.035
    assert "at_start" not in entry and burst_credit_timing([burst], log) is None
    assert declared_spend_timing([dict(burst, balance_sample="action_start")], log) is None
    assert declared_spend_timing([burst, burst], log) is None
    assert declared_spend_timing([burst], [cast, dict(gain, t=1), debit]) is None
    assert declared_spend_timing([burst], [gain, cast, dict(gain, t=1), debit]) is None
    for change in ({"status": "failed"}, {"t": 1.2}, {"action_id": "wrong"}, {"before": 8},
                   {"source_cycle": 1}, {"amount": 10}):
        assert declared_spend_timing([burst], [gain, cast, {**debit, **change}]) is None


def test_threshold_crossing_follows_order_and_start_sample_not_spend_time():
    common = {"source_cycle": 0, "status": "passed"}
    particle = dict(common, type="energy_spawn", id="e", t=0.6)
    gain = {"character": "p", "before": 9, "gain": 3, "after": 12}
    credit = dict(common, type="energy_credit", t=1, spawn_id="e", id="c", energy=[gain])
    cast = dict(common, type="action", t=1, run_id="0:q", action_id="q", character="p")
    burst = dict(cast, before=12, required=10, spend=11, balance_sample="action_start")
    log = [particle, credit, cast]
    actor, = burst_credit_timing([burst], log)["actors"]
    assert actor["observed"] == 1 and actor["nearest"]["travel"] == 0.4
    assert actor["nearest"]["short_before_credit"] == 2 and actor["nearest"]["seconds_to_cast"] == 0
    assert burst_credit_timing([burst], [particle, cast, credit]) is None
    assert burst_credit_timing([burst], [particle, credit, dict(cast, type="energy_spend"), cast]) is None
    assert burst_credit_timing([burst], [particle, dict(credit, source_cycle=1), cast]) is None
    assert burst_credit_timing([burst], [particle, dict(credit, t=1.1), cast]) is None
    for delta in ({"balance_sample": "unknown"}, {"status": "not_verified"}, {"before": 11},
                  {"character": "else"}, {"required": 8, "spend": 8}, {"run_id": "0:other"}):
        assert burst_credit_timing([{**burst, **delta}], log) is None
    assert burst_credit_timing([burst, burst], log) is None
    assert burst_credit_timing([burst], None) is None


def test_threshold_reports_one_nearest_gain_per_actor_without_borrowing_spawn_time():
    bursts, log = [], []
    for i, margin in enumerate((0.4, 0.025, 0.1), 1):
        common = {"t": i, "source_cycle": 0, "status": "passed"}
        gain = {"character": "p", "before": 5, "after": 10, "gain": 5}
        log.append(dict(common, type="energy_direct", id=f"d{i}", energy=[gain]))
        log.append(dict(common, type="energy_credit", id=f"over{i}",
                        energy=[dict(gain, before=10, gain=0, overflow=1)]))
        cast = dict(common, type="action", run_id=f"0:{i}", character="p", action_id=f"q{i}")
        cast["t"] += margin
        log.append(cast)
        bursts.append(dict(cast, spend=10, required=10, before=10, balance_sample="action_start"))
    group, = burst_credit_timing(bursts, log)["actors"]
    assert group["observed"] == 3
    assert group["nearest"]["seconds_to_cast"] == 0.025 and group["nearest"]["credit_id"] == "d2"
    assert "travel" not in group["nearest"]


def test_uncertain_unrestricted_application_counts_inputs_not_runtime_outcomes():
    spec = {"application": "apply", "status": "assumed", "icd": {"kind": "none"}}
    profiles = [dict(spec, id="a"), dict(spec, id="b", status="confirmed"), dict(spec, id="c", application="none"),
                dict(spec, id="d", icd={"kind": "sequence"})]
    patterns = [{"application": {"profile_id": x["id"], "landed": True}, "offsets": [0, 0.5]} for x in profiles]
    model = {"elemental_model": {"profiles": profiles}, "hit_patterns": patterns,
             "hit_events": [{"application": {"profile_id": "a", "landed": False}}],
             "application_events": [{"application": {"profile_id": "a", "landed": True}}]}
    result = declaration_summary({"mechanics_model": model})["assumed_no_icd"]
    assert result["samples"] == [{"profile_id": "a", "attempts": 3}]
    profiles[0]["status"] = "confirmed"
    assert "assumed_no_icd" not in declaration_summary({"mechanics_model": model})


def test_hit_declarations_missing_an_element_are_independent_of_actual_contact():
    profile = {"id": "empty", "application": "none"}
    miss = {"application": {"profile_id": "empty", "landed": False}, "offsets": [0.1, 0.2]}
    model = {"elemental_model": {"profiles": [profile]},
             "hit_patterns": [miss], "application_events": [miss], "hit_events": [miss]}
    report = declaration_summary({"mechanics_model": model})["unlanded"]
    assert report["declared_attempts"] == 3
    assert report["samples"][1]["path"] == "/mechanics_model/hit_patterns/0/application/landed"
    miss["application"]["landed"] = True
    assert unlanded_review(model) is None
    miss["application"]["landed"] = False
    profile["application"] = "apply"
    assert unlanded_review(model) is None
    row = {"type": "mechanics_hit", "status": "missed", "source_cycle": 0, "action_id": "e"}
    counts = missed_hits([row, dict(row, source_cycle=1), dict(row, type="action"),
                          dict(row, status="passed"), dict(row, action_id=None)])
    assert counts["missed"] == 2 and counts["unmapped"] == 1
    assert counts["samples"] == [{"action_id": "e", "count": 1}]
    assert missed_hits(None) is None


def test_event_positions_are_advisory_and_include_both_exact_pointers():
    sample = {"t": 1.02, "order": 10}
    model = {"application_events": [sample], "condition_events": [dict(sample, t=1.020001)],
             "special_reaction_events": [dict(sample, order=11), dict(sample)]}
    review = order_review(model)
    assert review["collisions"] == 1 and review["acceptance_effect"] == "none"
    assert review["samples"][0]["paths"] == ["/mechanics_model/application_events/0/order",
                                            "/mechanics_model/special_reaction_events/1/order"]
    model["special_reaction_events"].pop()
    assert not order_review(model)
    model["target_status_events"] = [dict(sample, t=1.0200001), {}, None] + [sample] * 25
    assert order_review(model)["collisions"] == 25 and len(order_review(model)["samples"]) == 8


def test_source_trial_can_separate_a_declared_action_from_the_provider():
    sample = {"action_id": "e", "type": "energy_spawn", "source_kind": "weapon",
              "element": "clear", "repeat": {"mode": "once"}}
    spawns = [dict(sample, id=str(i), t=i) for i in range(3)]
    credits = [{"type": "energy_credit", "id": "get"+e["id"], "spawn_id": e["id"], "repeat": e["repeat"]}
               for e in spawns]
    model = {"abilities": [{"id": "s", "character": "a"}], "characters": [{"id": "a"}, {"id": "b"}],
             "actions": [{"id": "e", "ability_id": "s"}], "events": spawns + credits}
    plan = {"rotation_model": model}
    records = [dict(e, cycle=0, status="passed", frontline=front)
               for e, front in zip(spawns, ("a", "a", "b"), strict=True)]
    request = {"view": "energy_source_trial", "action_owner": "a", "source_kind": "weapon",
               "element": "clear", "provider": "b", "expected_count": 2}
    group, = energy_sources(plan, records)["groups"]
    assert group["other_frontline"] == 1 and group["frontline_counts"] == {"a": 2, "b": 1}
    trial, excluded = source_trial(plan, records, request)
    assert excluded["assumed_provider"] == "b" and excluded["spawn_count"] == 2
    assert [op["path"] for op in trial["trials"][0]["operations"]] == [
        f"/rotation_model/events/{i}" for i in (4, 3, 1, 0)]
    with pytest.raises(WorkerError):
        source_trial(plan, records, dict(request, provider="missing"))
    with pytest.raises(WorkerError):
        source_trial(plan, records, dict(request, expected_count=1))


def test_background_trial_removes_only_proven_pairs_on_a_disposable_input():
    once = {"mode": "once"}
    sample = {"action_id": "e", "type": "energy_spawn", "source_kind": "weapon", "element": "clear",
              "repeat": once}
    events = [{**sample, "id": "on"}, {**sample, "id": "later"}, {**sample, "id": "skill", "source_kind": "skill"},
              {**sample, "id": "unknown"},
              {"id": "take", "type": "energy_credit", "spawn_id": "later", "repeat": once}]
    model = {"abilities": [{"id": "s", "character": "a"}],
             "actions": [{"id": "e", "ability_id": "s"}], "events": events}
    plan = {"rotation_model": model}
    records = [{**e, "cycle": 0, "status": "passed", "frontline": front}
               for e, front in zip(events, ("a", "b", "b", None, "b"), strict=True)]
    records.extend([dict(records[1], source_cycle=1), dict(records[1], status="failed")])
    request = {"view": "energy_source_trial", "action_owner": "a", "source_kind": "weapon",
               "element": "clear", "expected_count": 1}
    before = deepcopy((plan, records, request))
    trial, selected = source_trial(plan, records, request)
    assert selected["spawn_count"] == selected["credit_count"] == 1
    assert not trial["include_baseline"] and trial["trials"][0]["operations"] == [
        {"op": "remove", "path": f"/rotation_model/events/{i}"} for i in (4, 1)]
    assert before == (plan, records, request)
    for bad in ({"expected_count": True}, {"expected_count": 2}, {"action_owner": "b"}, {"unsafe": 1}):
        with pytest.raises(WorkerError):
            source_trial(plan, records, {**request, **bad})
    with pytest.raises(WorkerError):
        source_trial(plan, records + [records[1]], request)
    events.pop()
    with pytest.raises(WorkerError):
        source_trial(plan, records, request)


def test_minimum_interval_crosses_segments_and_only_verified_log_reports_the_frontline():
    events = [{"action_id": "use", "type": "energy_spawn", "id": str(i),
               "source_kind": "weapon", "element": "clear", "t": t} for i, t in enumerate([13.4, 5, 11])]
    others = [dict(events[0], id="income", t=11, source_kind="skill"),
              dict(events[1], id="credit", type="energy_credit")]
    plan = {"rotation_model": {"abilities": [{"id": "ability", "character": "b"}],
                               "actions": [{"id": "use", "ability_id": "ability"}], "events": events+others}}
    before = deepcopy(plan)
    summary = declaration_summary(plan)["energy_sources"]
    assert summary["basis"] == "declared_templates" and len(summary["groups"]) == 2
    group = summary["groups"][0]
    assert group["min_interval"] == 2.4
    assert all(item["frontline"] is None for item in group["nearest"])
    log = [{**row, "frontline": actor, "status": "passed", "cycle": 0} for row, actor in zip(events, "abb")]
    log.extend([dict(log[0], source_cycle=1), dict(log[0], status="failed"),
                dict(log[0], id="unrelated"), dict(log[0], t=False)])
    actual = energy_sources(plan, log)
    assert actual["unmatched_events"] == 2
    verified, = actual["groups"]
    assert verified["first_other"] == {"id": "0", "t": 13.4, "frontline": "a"}
    assert verified["other_frontline"] == 1 and verified["events"] == 3
    assert [v["frontline"] for v in verified["nearest"]] == ["b", "a"]
    assert plan == before


def test_signed_enemy_reductions_distinguish_declarations_from_deltas_and_effective_resistance():
    effects = [{"zone": "res_shred", "value": 0.2}, {"zone": "res_shred", "id": "e", "value": -0.2},
               {"zone": "def_reduction", "value": -0.12}, {"zone": "def_ignore", "value": -0.09},
               {"zone": "physical_res_delta", "value": -0.4}, {"zone": "stat_pct", "value": -0.1},
               {"zone": "res_shred", "value": "-1"}, {"zone": [], "value": -1}]
    plan = {"manual_template": {"enemy": {"resistance": -0.15},
                                "buffs": [{"id": "b", "effects": effects}]}}
    before = deepcopy(plan)
    info = declaration_summary(plan)["enemy_reductions"]
    assert info["negative_count"] == 3 and info["acceptance_effect"] == "none"
    assert info["by_zone"] == {"res_shred": 1, "def_reduction": 1, "def_ignore": 1}
    assert info["samples"][0]["path"] == "/manual_template/buffs/0/effects/1/value"
    assert info["samples"][0]["effect_id"] == "e" and plan == before
    for item in effects[1:4]:
        item["value"] *= -1
    assert "enemy_reductions" not in declaration_summary(plan)
    effects.extend([{"zone": "res_shred", "value": -0.5}]*10)
    info = declaration_summary(plan)["enemy_reductions"]
    assert len(info["samples"]) == 6 and info["omitted"] == 4


def test_ratio_and_multiplier_separate_and_diagnostics_do_not_enforce_intent():
    effects = [{"zone": "reaction_bonus", "value": 0.35},
               *({"zone": z, "value": 0.7} for z in MULTIPLICATIVE_ZONES),
               {"zone": "base_mult", "value": 1.1}]
    plan = {"manual_template": {"buffs": [{"id": "down", "scope": "team", "target": "p", "effects": effects}]}}
    before = deepcopy(plan)
    factors = declaration_summary(plan)["multipliers"]
    assert factors["below_one"] == 3 and factors["total_groups"] == 4
    assert sorted(f["formula"] for f in factors["groups"] if f["below_one"]) == ["classic", "lunar", "stellar"]
    assert all(f["target"] == "p" for f in factors["groups"])
    actual = executed_factors([{"character": "q", "damage_system": "stellar", "zones": {"big_mult": value}}
                               for value in [1, 0.49, 1.01]] +
                              [{"character": "q", "damage_system": "classic", "zones": {"base_mult": 0.9}},
                               {"character": "q", "damage_system": "transformative", "zones": {"resistance": 0.1}}])
    assert [g["min"] for g in actual["groups"]] == [0.49, 0.9]
    assert actual["groups"][0]["below_one"] == 1 and actual["groups"][0]["rows"] == 3
    assert not actual["classic_only_boosts"]
    sample = [{"character": "a", "damage_system": "classic", "zones": {"base_mult": 1.2}},
              {"character": "a", "damage_system": "stellar", "zones": {"big_mult": 1}},
              {"character": "b", "damage_system": "stellar", "zones": {"big_mult": 1}}]
    assert executed_factors(sample)["classic_only_boosts"] == [
        {"character": "a", "damage_system": "stellar", "classic_boosted_rows": 1, "unit_factor_rows": 1}]
    assert not executed_factors(sample + [{**sample[1], "zones": {"big_mult": 1.2}}])["classic_only_boosts"]
    assert plan == before


def test_partial_drafts_and_large_group_sets_are_bounded():
    plan = {"manual_template": {"hits": [None, {"damage_system": "lunar", "reaction": "?"}],
                                 "buffs": [{"effects": [{"zone": "base_mult", "value": n} for n in range(16)]}]},
            "mechanics_model": {"special_reaction_events": [False]}}
    receipt = declaration_summary(plan)
    assert len(receipt["multipliers"]["groups"]) == 12 and receipt["multipliers"]["total_groups"] == 16
    assert receipt["first_missing_index"] == {"lunar": 1}
