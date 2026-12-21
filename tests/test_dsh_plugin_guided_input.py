"""Build a fictional single cast using only the public DSH worker requests.

The catalog supplies an identity. All panel values, timing, cost, target and
skill mechanics below are explicit engineering assumptions, independent of
that character's real kit. No prepared plan, approval or saved result is used.
"""
from contextlib import closing

import pytest

from tests.test_dsh_plugin_worker import Worker, bind, call, wait_for

ASSUMED = {"status": "assumed", "source": "虚构工程输入，仅借用资料库角色身份，面板、时点和技能数值均为假设。"}
PANEL = {"atk": 1000, "hp": 18000, "def": 1000, "crit_rate": 0, "crit_dmg": 0.5, "em": 0, "energy_recharge": 1}
COST = {"required": 6, "amount": 6}


def fields_at(collection, identity, values):
    """Patch only supplied fields. Preserve DB-derived base stats and every other action."""
    return [{"op": "add", "selector": {"collection": collection, "id": identity},
             "path": "/" + key, "value": value} for key, value in values.items()]


def native_fields(actor, element, action, initial_energy):
    # prepare has already created these rows. Resolve the ability through the
    # action returned by the worker instead of reconstructing an internal ID.
    return [
        *fields_at("/manual_template/characters", actor, {"stats/" + k: v for k, v in PANEL.items()}),
        *fields_at("/rotation_model/characters", actor, {
            "element": element, "initial_energy": initial_energy, "energy_capacity": 10,
            "energy_recharge": PANEL["energy_recharge"], **ASSUMED}),
        *fields_at("/rotation_model/abilities", action["ability_id"], {"cooldown": None, "energy": COST, **ASSUMED}),
        *fields_at("/rotation_model/actions", action["id"], {
            "occupation_end": action["start"] + 0.4, "switch_allowed_at": action["start"] + 0.4, **ASSUMED}),
        {"op": "add", "path": "/rotation_model/initial_frontline", "value": actor},
        {"op": "replace", "path": "/rotation_model/damage_report",
         "value": {"contract": "damage-report-window-v1", "mode": "explicit", "end": 2}},
        {"op": "replace", "path": "/manual_template/enemy", "value": {"level": 90, "resistance": {"default": 0.1}}},
    ]


def attack_bundle(actor, element, action):
    # One relative hit with one application attempt. The spend is an absolute
    # event explicitly linked to this action, including its own order.
    return {
        "prototype_hit": {"id": "prototype", "character": actor, "t": action["start"] + 0.2,
                          "skill": "演示技能", "hit_name": "单次技能命中", "damage_type_ids": ["damage.elemental_skill"],
                          "damage_system": "classic", "element": element, "multiplier": 1},
        "hit_pattern": {"id": "impact", "action_id": action["id"], "offsets": [0.2], "orders": [10],
                        "application": {"target_id": "target", "landed": True}},
        "mechanics_model": {"elemental_model": {
            "schema_version": 1, "ruleset": "gauge-basic-v1",
            "target": {"id": "target", "kind": "ordinary", "knowledge": "known", "initial_aura": None, **ASSUMED}}},
        "application_profile": {"id": "apply", "element": element, "application": "apply",
                                "gauge_units": 1, "icd": {"kind": "none"}, **ASSUMED},
        "rotation_events": [{"id": "cost", "type": "energy_spend", "t": action["start"], "order": 1,
                             "action_id": action["id"], "character": actor, "repeat": {"mode": "once"},
                             **COST, **ASSUMED}],
    }


def build_cast(service, scope, db_character_id, element, *, actor, initial_energy):
    board = call(service, "candidate.change", {"action": "new_board", "expected_revision": 0}, scope=scope, op="new")
    arranged = call(service, "candidate.arrange", {"expected_revision": board["revision"], "request": {
        "duration": 2, "team": [{"actor_id": actor, "db_character_id": db_character_id, "level": 90}],
        "segments": [{"id": "sample", "starts": [0], "actions": [
            {"id": "cast", "character": actor, "action_type_id": "action.elemental_skill", "offset": 0}]}],
    }}, scope=scope, op="arrange")
    prepared = call(service, "candidate.change", {"action": "prepare", "expected_revision": arranged["revision"]},
                    scope=scope, op="prepare")
    draft = call(service, "candidate.read", scope=scope)
    assert draft["revision"] == prepared["revision"] and draft["plan"]["plan_version"] == 3
    [action] = draft["plan"]["rotation_model"]["actions"]
    assert action["id"] == arranged["expanded_actions"][0]["id"] and action["occupation_end"] is None
    patch = call(service, "candidate.assist", {"expected_revision": draft["revision"], "request": {
        "name": "gs_patch_candidate", "arguments": {
            "reason": ASSUMED["source"], "operations": native_fields(actor, element, action, initial_energy)}}},
        scope=scope, op="panel-and-cast")
    assert patch["writes"] and patch["operation"]["code"] == 0, patch
    authored = call(service, "candidate.author", {"expected_revision": patch["revision"], "request": {
        "kind": "attack_bundle", "version": 1, "request_id": "single", "payload": attack_bundle(actor, element, action)}},
        scope=scope, op="hit-and-spend")
    assert authored["execution_validation"]["status"] == "structurally_valid"
    assert not authored["calculation_executed"] and not authored["game_facts_verified"]
    assert authored["counts"]["delta"]["hit_patterns"] == authored["counts"]["delta"]["resource_events"] == 1
    return action["id"], authored


@pytest.fixture
def worker(tmp_path, accepted_source_database):
    if not accepted_source_database.is_file():
        pytest.skip("local release database not available")
    with closing(Worker(accepted_source_database, tmp_path / "guided", immutable_database=True)) as service:
        yield service


@pytest.mark.parametrize("initial_energy", [10, 5])
def test_guided_input_from_empty_board_to_verified_hits(worker, initial_energy):
    scope = bind(worker)
    identities = call(worker, "data.query", {"view": "characters", "page_size": 50}, scope=scope)["items"]
    elements = {"冰": "cryo", "水": "hydro", "火": "pyro"}
    identity = next(row for row in identities if row["element"] in elements)
    element = elements[identity["element"]]
    action_id, candidate = build_cast(worker, scope, identity["id"], element, actor="example",
                                      initial_energy=initial_energy)
    checked = call(worker, "candidate.preflight", scope=scope)
    assert checked["input_sha256"] == candidate["input_sha256"] and checked["revision"] == candidate["revision"]
    preflight = checked["preflight"]["preflight"]
    assert preflight["checks"]["action_associations"]["status"] == "passed"
    assert not preflight["mechanics_executed"] and not preflight["closure_verified"]
    # Intentionally submit the negative control too, to check that no damage
    # or execution evidence escapes a failed action.
    run = call(worker, "run.submit", {"expected_revision": checked["revision"], "input_sha256": checked["input_sha256"]},
               scope=scope, op="calculate")["run_id"]
    result = wait_for(worker, scope, run)
    progress = call(worker, "candidate.progress", scope=scope)
    assert progress["run"]["run_id"] == run and progress["input"]["action_count"] == 1
    if initial_energy < COST["required"]:
        issue = preflight["checks"]["declared_energy"]["first_issue"]
        assert issue["code"] == "insufficient_energy" and issue["action_id"] == action_id and issue["deficit"] == 1
        assert result["state"] == "failed" and progress["execution"] is None
        assert any(i["code"] == "insufficient_energy" for i in result["error"]["details"]["issues"])
        return
    assert preflight["checks"]["declared_energy"]["status"] == "passed"
    assert result["calculation_status"] == "complete" and progress["run"]["can_accept"]
    actual = progress["execution"]
    assert actual["action_count"] == actual["hit_count"] == 1 and actual["report_end"] == 2
    assert actual["energy"]["energy_check"]["cycle_status"] == "unproven"

    def rows(pointer):
        reply = call(worker, "artifact.review", {"run_id": run, "request": {
            "resource": "calculated", "pointer": "/result/" + pointer}}, scope=scope)
        assert reply["artifact_sha256"] == progress["run"]["artifact_sha256"] and reply["next_offset"] is None
        return [item["value"] for item in reply["items"]]

    [hit] = rows("hits")
    assert hit["id"] == "impact:1" and hit["t"] == 0.2 and hit["character"] == "example"
    # Fixed attack × unit multiplier × equal-level defence × 10% resistance.
    assert hit["expected"] == actual["total_damage"] == pytest.approx(1000 * 1 * 0.5 * 0.9)
    [spend] = [row for row in rows("rotation_check/event_log") if row["type"] == "energy_spend"]
    assert (spend["action_id"], spend["before"], spend["amount"], spend["after"]) == (action_id, 10, 6, 4)
    [applied] = [row for row in rows("mechanics_trace") if row["type"] == "elemental_application"]
    assert applied["action_id"] == action_id and applied["application_allowed"] and applied["application_gu"] == 1
    assert applied["before"]["aura"] is None and applied["after"]["aura"]["element"] == element
    review = call(worker, "whiteboard.review", {"run_id": run}, scope=scope)
    assert review["review"]["target_kind"] == "whiteboard" and review["review"]["revision"] == candidate["revision"]
    assert not worker.documents.root.exists()
