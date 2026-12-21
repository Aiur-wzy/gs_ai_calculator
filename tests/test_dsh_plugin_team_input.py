"""From an empty board to two real roster entries, swaps, energy and a reviewed run.

The release catalog supplies actor and equipment identities only. The parameters
and team bonus below are a fictional scenario, unrelated to the selected kits.
"""
from __future__ import annotations

import copy

import pytest

from tests.test_dsh_plugin_guided_input import ASSUMED, PANEL
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import bind, call, req, wait_for


def equipped_team(worker, scope):
    """Resolve two different weapon classes and two single pieces by public ID."""
    def released(kind, text):
        reply = call(worker, "data.query", {"view": "catalog", "request": {
            "kind": kind, "query": text, "page_size": 30}}, scope=scope)
        return [r for r in reply["items"] if r["publication"]["entity_status"] == "released"
                and not r["publication"]["requires_usage_confirmation"]]

    roster = call(worker, "data.query", {"view": "characters", "page_size": 100}, scope=scope)["items"]
    weapons = [w for token in ("笔", "剑") for w in released("weapon", token) if w["rarity"] == 1]
    sets = released("artifact_set", "者")
    chosen = {}
    for actor in roster:
        if actor["rarity"] == 4 and actor["element"] == "岩":
            weapon = next((w for w in weapons if w["weapon_type"] == actor["weapon_type"]), None)
            if weapon and actor["weapon_type"] not in chosen:
                chosen[actor["weapon_type"]] = actor, weapon
        if len(chosen) == 2:
            break
    assert len(chosen) == 2 and len(sets) >= 2
    return [{"actor_id": "ab"[i], "db_character_id": actor["id"], "level": 90, "constellation": 0,
             "weapon": {"weapon_id": weapon["id"], "level": 70, "ascension": 4, "refinement": 1},
             "artifact_sets": [{"set_id": sets[i]["id"], "count": 1}]}
            for i, (actor, weapon) in enumerate(chosen.values())]


def segment():
    # A whiteboard switch names the actor arriving on the field.
    return {"id": "loop", "starts": [0, 8], "actions": [
        {"id": name, "offset": t, "character": actor, "action_type_id": "action." + kind}
        for name, t, actor, kind in (
            ("ae", 0, "a", "elemental_skill"), ("toB", 0.8, "b", "switch"),
            ("bq", 1.1, "b", "elemental_burst"), ("be", 2.1, "b", "elemental_skill"),
            ("toA", 3, "a", "switch"), ("aq", 3.3, "a", "elemental_burst"),
        )]}


def team_input(*, switch_seconds=0.2, switch_cooldown=1):
    actions = []
    for action in segment()["actions"]:
        kind = action["action_type_id"]
        switch, burst = kind == "action.switch", kind == "action.elemental_burst"
        occupation = switch_seconds if switch else 0.6
        # Cooldowns are per actor. A swap consumes the departing actor's slot.
        item = {"select": {"segment": "loop", "action": action["id"]},
                "occupation": occupation, "switch_after": occupation,
                "cooldown": {"group": "swap" if switch else "q" if burst else "e",
                             "duration": switch_cooldown if switch else 6, "start": "action_start",
                             "charges": 1, "recovery": "sequential"},
                "energy": {"required": 8, "amount": 8} if burst else None}
        if burst:
            item["spend"] = {"offset": 0, "order": 1}
        elif not switch:
            # Spawn before the swap. The same two particles arrive after it.
            item["rotation_events"] = [
                {"id": "spawn", "type": "energy_spawn", "particle_type": "particle", "source_kind": "skill",
                 "element": "geo", "count": 2, "offsets": [0.15], "orders": [10]},
                {"id": "credit", "type": "energy_credit", "spawn_id": "spawn", "count": 2,
                 "offsets": [1.05], "orders": [11]}]
        if not switch:
            item["attacks"] = [{"id": "hit", "offsets": [0.2], "orders": [12],
                                "prototype_hit": {"skill": "假设爆发" if burst else "假设战技",
                                                  "damage_type_ids": [kind.replace("action.", "damage.")],
                                                  "damage_system": "classic", "element": "geo", "multiplier": 1}}]
        actions.append(item)
    return {"source": ASSUMED["source"], "initial_frontline": "a",
            "damage_report": {"mode": "explicit", "end": 16},
            "characters": [{"id": cid, "element": "geo", "stats": PANEL, "energy_capacity": 20,
                            "initial_energy": 4} for cid in "ab"],
            "initial_cooldowns": [{"character": cid, "group": group, "ready_in": []}
                                  for cid in "ab" for group in ("e", "q", "swap")],
            "actions": actions}


def first_burst_bonus():
    return {"source": ASSUMED["source"], "actions": [{
        "select": {"segment": "loop", "action": "bq", "turns": [1]},
        "buffs": [{"id": "boost", "start": 0, "end": 3, "scope": "team", "dependency": "source_only",
                   "extensions": {"owner": "b", "source_id": "skill.boost"},
                   "effects": [{"id": "atk", "benefit_type_id": "benefit.stat_add.atk", "zone": "stat_add",
                                "stat": "atk", "value": 100, "applies_to": {"mode": "all"}}]}]}]}


def prepare_team(worker):
    scope = bind(worker)
    team = equipped_team(worker, scope)
    board = call(worker, "candidate.change", {"action": "new_board", "expected_revision": 0}, scope=scope, op="new")
    first = call(worker, "candidate.arrange", {"expected_revision": board["revision"], "request": {
        "duration": 16, "team": team[:1]}}, scope=scope, op="start")
    second = call(worker, "candidate.arrange", {"expected_revision": first["revision"], "request": {
        "team": team[1:], "segments": [segment()]}}, scope=scope, op="append")
    assert second["counts"]["after"] == {"team": 2, "actions": 12}
    saved = call(worker, "candidate.read", scope=scope)["plan"]
    for actor, supplied in zip(saved["team"], team, strict=True):
        assert actor["db_character_id"] == supplied["db_character_id"]
        assert actor["weapon"]["weapon_id"] == supplied["weapon"]["weapon_id"]
        assert actor["artifact_sets"][0]["set_id"] == supplied["artifact_sets"][0]["set_id"]
        assert actor["name"] and actor["weapon"]["name"] and actor["artifact_sets"][0]["name"]
    prepared = call(worker, "candidate.change", {"action": "prepare", "expected_revision": second["revision"]},
                    scope=scope, op="native")
    return scope, prepared["revision"]


def test_two_equipped_actors_switch_and_catch_particles_across_two_turns(worker):
    scope, revision = prepare_team(worker)
    request = team_input()
    # A template's position in the batch cannot change who was on field.
    request["actions"].reverse()
    params = {"expected_revision": revision, "request": request}
    before = call(worker, "candidate.read", scope=scope)
    unknown = copy.deepcopy(params)
    del unknown["request"]["initial_frontline"]
    error = worker.dispatch(req("candidate.fill", unknown, scope=scope, op="missing"))["error"]
    assert error["code"] == "invalid_fill" and "initial_frontline" in error["message"]
    preview = call(worker, "candidate.fill", {**params, "preview": True}, scope=scope)
    assert not preview["writes"] and call(worker, "candidate.read", scope=scope) == before
    filled = call(worker, "candidate.fill", params, scope=scope, op="declare")
    assert filled["switches"] == preview["switches"] and not filled["gaps"]
    assert {r["action_id"]: (r["from"], r["to"]) for r in filled["switches"]} == {
        "loop.1.toB": ("a", "b"), "loop.2.toB": ("a", "b"),
        "loop.1.toA": ("b", "a"), "loop.2.toA": ("b", "a")}
    with_bonus = call(worker, "candidate.fill", {"expected_revision": filled["revision"], "request": first_burst_bonus()},
                      scope=scope, op="bonus")
    assert with_bonus["revision"] == 6 and with_bonus["expanded_events"]["buffs"] == 1
    native = call(worker, "candidate.read", scope=scope)["plan"]
    board = native["extensions"]["whiteboard_handoff"]["board"]
    assert [a["character"] for a in board["actions"] if a["action_type_id"] == "action.switch"] == ["b", "a"] * 2
    checked = call(worker, "candidate.preflight", scope=scope)
    checks = checked["preflight"]["preflight"]["checks"]
    assert all(row["status"] == "passed" for row in checks.values()), checks
    assert checks["action_timing"]["executed_actions"] == 12 and checks["declared_energy"]["burst_spends"] == 4
    run = call(worker, "run.submit", {"expected_revision": checked["revision"], "input_sha256": checked["input_sha256"]},
               scope=scope, op="calculate")["run_id"]
    result = wait_for(worker, scope, run)
    assert result.get("calculation_status") == "complete", result.get("error")
    progress = call(worker, "candidate.progress", scope=scope)
    assert progress["run"]["can_accept"] and progress["execution"]["hit_count"] == 8
    assert progress["execution"]["total_damage"] == pytest.approx(450 * 5 + 495 * 3)
    assert progress["execution"]["energy"]["energy_check"]["cycle_status"] == "unproven"
    bursts = progress["execution"]["energy"]["bursts"]
    assert [row["before"] for row in bursts] == pytest.approx([10, 14.8, 12.8, 17.6])
    assert all(row["status"] == "passed" and row["required"] == 8 for row in bursts)

    def evidence(pointer):
        rows, offset = [], 0
        while offset is not None:
            response = call(worker, "artifact.review", {"run_id": run, "request": {
                "resource": "calculated", "pointer": "/result/" + pointer, "offset": offset, "limit": 10}}, scope=scope)
            assert response["artifact_sha256"] == progress["run"]["artifact_sha256"]
            rows.extend(row["value"] for row in response["items"])
            offset = response["next_offset"]
        return rows

    events = evidence("rotation_check/event_log")
    swaps = [row for row in events if row.get("action_type_id") == "action.switch"]
    assert [(row["character"], row["frontline_after"]) for row in swaps] == [("a", "b"), ("b", "a")] * 2
    assert [row["occupation_end"] for row in swaps] == pytest.approx([1, 3.2, 9, 11.2])
    spawns = [row for row in events if row["type"] == "energy_spawn"]
    credits = [row for row in events if row["type"] == "energy_credit"]
    assert [row["spawn_id"] for row in credits] == [row["id"] for row in spawns]
    assert [row["frontline"] for row in spawns] == ["a", "b"] * 2
    assert [row["frontline"] for row in credits] == ["b", "a"] * 2
    for credit in credits:
        assert len(credit["energy"]) == 2
        for entry in credit["energy"]:
            assert entry["on_field"] == (entry["character"] == credit["frontline"])
            assert entry["gain"] == pytest.approx(6 if entry["on_field"] else 4.8)
    assert [h["expected"] for h in evidence("hits")] == pytest.approx([450, 495, 495, 495, 450, 450, 450, 450])
    review = call(worker, "whiteboard.review", {"run_id": run}, scope=scope)["review"]
    assert review["target_kind"] == "whiteboard" and review["revision"] == with_bonus["revision"]
    assert review["input_sha256"] == with_bonus["input_sha256"] and not worker.documents.root.exists()


@pytest.mark.parametrize(("options", "error", "action"), [
    ({"switch_seconds": 0.4}, "action_overlap", "loop.1.bq"),
    ({"switch_cooldown": 8.1}, "cooldown_unavailable", "loop.2.toB"),
])
def test_swap_occupation_and_cooldown_remain_subject_to_engine_checks(worker, options, error, action):
    scope, revision = prepare_team(worker)
    result = call(worker, "candidate.fill", {"expected_revision": revision, "request": team_input(**options)},
                  scope=scope, op="bad-timing")
    assert result["execution_validation"]["semantic_calculation"] == "not_run"
    checked = call(worker, "candidate.preflight", scope=scope)
    issue = checked["preflight"]["preflight"]["checks"]["action_timing"]["first_issue"]
    assert (issue["code"], issue["event_id"]) == (error, action)
    assert call(worker, "candidate.progress", scope=scope)["execution"] is None
