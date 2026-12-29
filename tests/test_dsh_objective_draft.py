"""Draft-only witnesses. All timings and balances below are synthetic."""
from __future__ import annotations

import copy
import json

import pytest

from genshin_app.dsh_plugin_worker.objective_draft import inspect_objective_draft
from genshin_engine.execution_control import ExecutionCancelled


def plan(*, count=3, switch=False, at=2.25, required=10):
    evidence = {"status": "assumed", "source": "untrusted-marker"}
    once = {"repeat": {"mode": "once"}, **evidence}
    actor = "untrusted-actor"
    producer = "helper" if switch else actor
    ids = [producer, actor] if switch else [actor]
    template = {"version": 2, "loop_duration": 6, "characters": [{"id": c} for c in ids],
                "hits": [], "switches": []}
    rotation = {
        "schema_version": 1, "period": 6, "initial_frontline": producer,
        "characters": [{"id": c, "element": "cryo", "energy_recharge": 1,
                        "energy_capacity": 10, "initial_energy": 0, **evidence} for c in ids],
        "abilities": [
            {"id": "e", "character": producer, "action_type_id": "action.elemental_skill",
             "cooldown": None, "energy": None, **evidence},
            {"id": "q", "character": actor, "action_type_id": "action.elemental_burst",
             "cooldown": None, "energy": {"required": required, "amount": required}, **evidence}],
        "actions": [
            {"id": "producer", "ability_id": "e", "start": 0, "occupation_end": 1, "order": 0, **once},
            {"id": "burst", "ability_id": "q", "start": 2, "occupation_end": 3, "order": 1, **once}],
        "events": [
            {"id": "spend", "type": "energy_spend", "action_id": "burst", "t": 2, "order": 2,
             "character": actor, "required": required, "amount": required, **once},
            {"id": "spawn", "type": "energy_spawn", "action_id": "producer", "t": 0.5,
             "order": 3, "count": count, "lost_count": 0, "element": "cryo",
             "particle_type": "particle", "source_kind": "skill", **once},
            {"id": "pickup", "type": "energy_credit", "action_id": "producer", "credit_at": at,
             "order": 4, "count": count, "spawn_id": "spawn", **once}]}
    if switch:
        rotation["abilities"].append({"id": "switch", "character": producer,
            "action_type_id": "action.switch", "cooldown": None, "energy": None, **evidence})
        rotation["actions"].insert(1, {"id": "move", "ability_id": "switch", "start": 1.8,
            "occupation_end": 1.9, "switch_to": actor, "order": 0, **once})
    return {"kind": "genshin-plan", "manual_template": template, "rotation_model": rotation,
            "mechanics_model": {"hit_patterns": [], "hit_events": []}}


def test_whiteboard_first_budget_before_preparing_no_inferred_end_or_fps():
    board = {"kind": "genshin-whiteboard", "duration": 10, "actions": [
        {"id": "untrusted-marker", "start": 3, "action_type_id": "action.normal_attack"},
        {"id": "last", "start": 9.875, "action_type_id": "action.elemental_skill"}]}
    output = inspect_objective_draft(board)
    assert output["timing"] == {"actions": 2, "first": 3, "last": 9.875, "window": 10,
                                "remaining_from_start": .125, "window_source": "axis", "gaps": []}
    assert "占用" in output["facts"][0] and "元素战技" in output["facts"][0]
    assert output["energy"]["status"] == "not_checked"
    assert "untrusted" not in json.dumps(output)
    board["damage_report"] = {"mode": "explicit", "end": 9.5}
    output = inspect_objective_draft(board)
    assert output["timing"]["remaining_from_start"] == -.375 and "截止" in output["guidance"]
    assert inspect_objective_draft(board, window=10)["timing"]["window_source"] == "requested"


def test_only_last_action_bound_hits_affect_deadline():
    p = plan()
    p["manual_template"]["hits"] = [{"id": "prototype", "t": 400}, {"id": "bound", "t": 5}]
    p["mechanics_model"] = {"hit_patterns": [{"id": "p", "prototype_hit_id": "prototype",
        "action_id": "burst", "offsets": [.2, .5], "orders": [4, 5]}],
        "hit_events": [{"hit_id": "bound", "action_id": "producer", "order": 6}],
        "special_reaction_events": [{"kind": "direct_stellar_damage", "action_id": "producer", "t": 7}]}
    out = inspect_objective_draft(p, window=2.5)
    assert out["timing"]["latest_declared_hit"] == 7
    assert out["timing"]["last_action_hit"] == 2.5
    assert out["timing"]["remaining_after_hit"] == 0
    assert out["timing"]["remaining_after_occupation"] == -.5
    assert "guidance" not in out
    out = inspect_objective_draft(p, window=2.4)
    assert "超出截止" in out["guidance"] and "段次" in out["guidance"]


@pytest.mark.parametrize("kind", ["direct_lunar_damage", "direct_stellar_damage"])
def test_last_special_hit_shares_deadline_with_ordinary_hits(kind):
    p = plan()
    p["manual_template"]["hits"] = [{"id": "ordinary", "t": 2.25}]
    model = p["mechanics_model"]
    model["hit_events"] = [{"hit_id": "ordinary", "action_id": "burst", "order": 7}]
    model["special_reaction_events"] = [
        {"kind": kind, "action_id": "burst", "t": 2.6},
        {"kind": "lunar_bloom_consume", "action_id": "burst", "t": 2.8},
        {"kind": kind, "action_id": "producer", "t": 3.1},
    ]
    before = copy.deepcopy(p)
    out = inspect_objective_draft(p, window=2.5)
    assert out["timing"]["latest_declared_hit"] == 3.1
    assert out["timing"]["last_action_hit"] == 2.6
    assert out["timing"]["remaining_after_hit"] == -.1
    assert "超出截止" in out["guidance"]
    assert "超出截止" not in inspect_objective_draft(p, window=2.6).get("guidance", "")
    assert p == before


def test_declared_misses_never_count_as_the_last_hit_or_as_a_deadline_overrun():
    p = plan()
    p["manual_template"]["hits"] = [{"id": "a", "t": 2.8}, {"id": "b", "t": 400}]
    model = p["mechanics_model"]
    model["hit_events"] = [{"hit_id": "a", "action_id": "burst", "order": 7, "application": {"landed": False}}]
    model["hit_patterns"] = [{"prototype_hit_id": "b", "action_id": "burst", "offsets": [.3, .7],
                              "orders": [5, 6], "application": {"landed": False}}]
    out = inspect_objective_draft(p, window=2.5)
    assert not {"latest_declared_hit", "last_action_hit", "remaining_after_hit"} & out["timing"].keys()
    assert "落空" in out["facts"][0] and "超出截止" not in out.get("guidance", "")
    model["hit_patterns"][0]["application"]["landed"] = True
    out = inspect_objective_draft(p, window=2.5)
    assert out["timing"]["last_action_hit"] == out["timing"]["latest_declared_hit"] == 2.7
    assert "超出截止" in out["guidance"]


def test_wait_moves_group_only_until_gap_and_rechecks_point_rate():
    p = plan()
    model = p["rotation_model"]
    model["actions"].extend([
        {**model["actions"][0], "id": "follow", "start": 3, "occupation_end": 3.5},
        {**model["actions"][0], "id": "anchor", "start": 4.5, "occupation_end": 6}])
    original = copy.deepcopy(p)
    out = inspect_objective_draft(p, fps=60)
    assert p == original
    assert "untrusted" not in json.dumps(out, allow_nan=False)
    assert out["scope"] == "declared_only" and "仅核这次扣能" in out["guidance"]
    assert out["timing"]["gaps"] == [{"start": 1, "end": 2, "duration": 1},
                                    {"start": 3.5, "end": 4.5, "duration": 1}]
    energy = out["energy"]
    assert energy["status"] == "failed" and energy["spends"] == 1
    assert energy["character_index"] == 0 and "第1人" in out["facts"][-2]
    assert energy["first_gap"] == {"cycle": 0, "t": 2, "before": 0, "required": 10, "deficit": 10}
    assert energy["probe"] == {"kind": "wait", "frames": 16, "fps": 60, "delay": .266667,
            "pickup": 2.25, "scope": "single_debit", "start": 2.266667, "moved_actions": 2,
            "next_anchor": 4.5, "remaining": .733333, "before": 9, "deficit": 1, "debit_passed": False,
            "recharge_trial": {"from": 1, "to": 1.12, "before": 10}}


@pytest.mark.parametrize("fps,frames,start", [(None, None, 2.000001), (30, 1, 2.033333),
                                              (59.94, 1, 2.016683), (True, None, 2.000001)])
def test_same_tick_late_receipt_only_tested_after_it_arrives(fps, frames, start):
    out = inspect_objective_draft(plan(at=2, count=4), fps=fps)
    probe = out["energy"]["probe"]
    assert probe.get("frames") == frames and probe["start"] == start
    assert probe["pickup"] == 2 and probe["before"] == 10 and probe["debit_passed"]
    assert "recharge_trial" not in probe
    assert ("未核操作帧" in out["facts"][-1]) == (frames is None)


def test_same_tick_legacy_pass_is_not_proof_of_start_balance():
    p = plan(count=4, at=2)
    p["rotation_model"]["events"][0]["order"] = 6
    out = inspect_objective_draft(p)
    energy = out["energy"]
    assert energy["opening_status"] == "passed" and energy["status"] == "check_start"
    assert energy["income_after_start"] == {"start": 2, "receipt": 2, "before": 0}
    assert "到账顺序" in out["guidance"] and "probe" not in energy
    p["rotation_model"]["actions"][1]["order"] = 5
    energy = inspect_objective_draft(p)["energy"]
    assert energy["status"] == "passed" and "income_after_start" not in energy


def test_unknown_energy_is_not_zero_and_does_not_hide_time_facts():
    p = plan()
    p["rotation_model"]["characters"][0]["initial_energy"] = None
    out = inspect_objective_draft(p)
    assert out["energy"] == {"status": "pending", "spends": 1}
    assert out["timing"]["remaining_after_occupation"] == 3
    assert "初始能量" in out["facts"][-1] and "guidance" not in out


def test_unknown_period_does_not_hide_declared_gaps_or_replace_current_check():
    old = plan()
    del old["rotation_model"]["period"]
    out = inspect_objective_draft(old)
    assert "window" not in out["timing"] and out["timing"]["gaps"][0]["duration"] == 1
    assert "尚未声明计时边界" in out["facts"][0]
    old["rotation_model"]["events"][2]["credit_at"] = None
    current = inspect_objective_draft(plan(), previous=old)
    assert current["energy"]["status"] == "failed" and "income_changed" not in current["energy"]


def test_advance_switch_to_receive_instead_of_moving_pickup():
    p = plan(switch=True, at=1.6, required=9)
    original = copy.deepcopy(p)
    energy = inspect_objective_draft(p, fps=60)["energy"]
    assert p == original and energy["first_gap"]["before"] == 7.2
    probe = energy["probe"]
    assert probe["kind"] == "catch" and probe["frames"] == 13
    assert probe["switch"] == 1.583333 and probe["pickup"] == 1.6 and probe["start"] == 2
    assert probe["before"] == 9 and probe["debit_passed"]
    p["rotation_model"]["actions"][0]["occupation_end"] = 1.7
    failed = inspect_objective_draft(p, fps=60)["energy"]
    assert failed["first_gap"] == energy["first_gap"] and "probe" not in failed
    delayed = plan(switch=True, at=1.6, required=9)
    delayed["rotation_model"]["events"][1]["t"] = 1.59
    failed = inspect_objective_draft(delayed, fps=60)["energy"]
    assert failed["first_gap"] == energy["first_gap"] and "probe" not in failed


def test_no_wait_if_window_full_or_producer_has_not_acted():
    p = plan(count=4)
    out = inspect_objective_draft(p, window=3)
    assert out["energy"]["status"] == "failed" and "probe" not in out["energy"]
    assert "尚未验证" in out["facts"][-1]
    _, spawn, credit = p["rotation_model"]["events"]
    spawn.update(t=2.1, action_id="burst")
    credit["action_id"] = "burst"
    out = inspect_objective_draft(p)
    assert out["energy"]["status"] == "failed" and "probe" not in out["energy"]


def test_no_wait_across_authored_gap_or_if_repeat_or_static_hit_conflicts():
    p = plan()
    p["rotation_model"]["gap_explanations"] = [{"start": 3, "end": 4, "reason": "reserved"}]
    assert "probe" not in inspect_objective_draft(p)["energy"]
    p = plan()
    for row in p["rotation_model"]["actions"] + p["rotation_model"]["events"]:
        row["repeat"] = {"mode": "each_cycle"}
    out = inspect_objective_draft(p)
    assert "probe" not in out["energy"] and not out["timing"]["gaps"]
    p = plan()
    p["manual_template"]["hits"] = [{"id": "hit", "t": 2.1, "character": "untrusted-actor"}]
    p["mechanics_model"]["hit_events"] = [{"hit_id": "hit", "action_id": "burst", "order": 3}]
    out = inspect_objective_draft(p)
    assert out["energy"]["status"] == "failed" and "probe" not in out["energy"]


def test_income_changes_only_same_plan_semantic_changes_and_switch_across_pickup():
    p = plan(switch=True, at=1.6, required=9)
    previous = copy.deepcopy(p)
    p["rotation_model"]["events"].reverse()
    p["rotation_model"]["events"][0]["source"] = "untrusted-new-source"
    switch = p["rotation_model"]["actions"][1]
    switch.update(start=1.7, occupation_end=1.8)
    assert "income_changed" not in inspect_objective_draft(p, previous=previous)["energy"]
    switch.update(start=1.5, occupation_end=1.6)
    out = inspect_objective_draft(p, previous=previous)
    assert out["energy"]["income_changed"] and out["energy"]["status"] == "passed"
    assert "充能与输出" in out["guidance"] and "untrusted" not in json.dumps(out)
    previous["plan_id"] = "other"
    assert "income_changed" not in inspect_objective_draft(p, previous=previous)["energy"]
    q = plan(count=4, at=1.75)
    out = inspect_objective_draft(q, previous=plan(count=3, at=1.75))
    assert out["energy"]["income_changed"] and out["energy"]["opening_overflow_events"] == 1


def test_average_scenario_and_no_unverified_recharge_claim():
    out = inspect_objective_draft(plan(count=2.5))
    assert out["energy"]["average_particles"] and "平均产球" in "".join(out["facts"])
    p = plan(count=2)
    p["rotation_model"]["characters"][0]["initial_energy"] = 2
    # A proportional test point (125%) still falls short with a fixed opening balance.
    out = inspect_objective_draft(p)
    assert out["energy"]["probe"]["before"] == 8
    assert "recharge_trial" not in out["energy"]["probe"]


def test_missing_or_large_inputs_are_advisory_and_skip_expensive_replays(monkeypatch):
    def forbidden(*args):
        pytest.fail("unexpected replay")
    monkeypatch.setattr("genshin_app.dsh_plugin_worker.objective_draft_probe._replay", forbidden)
    giant = plan()
    giant["rotation_model"]["events"] *= 2000
    broken = {"rotation_model": {"actions": [{"start": None}, False, {"start": float("nan")}]}}
    for p in (None, {}, giant, broken, {"kind": "genshin-whiteboard", "actions": [{"start": False}]}):
        out = inspect_objective_draft(p, window=float("inf"))
        json.dumps(out, allow_nan=False)
        assert out["energy"]["status"] == "not_checked" and "guidance" not in out


def test_cancellation_propagates(monkeypatch):
    def cancel(*args):
        raise ExecutionCancelled()
    monkeypatch.setattr("genshin_app.dsh_plugin_worker.objective_draft_probe._replay", cancel)
    with pytest.raises(ExecutionCancelled):
        inspect_objective_draft(plan())

