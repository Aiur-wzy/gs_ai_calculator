"""The same fictional example can be built with one declarative fill after prepare."""
import copy

import pytest

from genshin_app.equipment.files import fingerprint, input_view, json_bytes
from tests.test_dsh_plugin_guided_input import ASSUMED, PANEL
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import bind, call, req, wait_for


def prepared_board(worker, *, turns=1, db_id=None):
    scope = bind(worker)
    if db_id is None:
        identities = call(worker, "data.query", {"view": "characters", "page_size": 50}, scope=scope)["items"]
        db_id = next(row["id"] for row in identities if row["element"] == "冰")
    board = call(worker, "candidate.change", {"action": "new_board", "expected_revision": 0}, scope=scope, op="new")
    arranged = call(worker, "candidate.arrange", {"expected_revision": board["revision"], "request": {
        "team": [{"actor_id": "a", "db_character_id": db_id}], "duration": 2 * turns,
        "segments": [{"id": "sample", "starts": [2 * i for i in range(turns)], "actions": [
            {"id": "cast", "character": "a", "action_type_id": "action.elemental_skill", "offset": 0}]}],
    }}, scope=scope, op="team")
    current = call(worker, "candidate.change", {"action": "prepare", "expected_revision": arranged["revision"]},
                   scope=scope, op="native")
    return scope, current


def declaration(turns=1):
    cost = 6 if turns == 1 else 4
    return {
        "source": ASSUMED["source"], "initial_frontline": "a",
        "damage_report": {"mode": "explicit", "end": 2 * turns},
        "enemy": {"level": 90, "resistance": {"default": 0.1}},
        "characters": [{"id": "a", "stats": PANEL, "element": "cryo", "energy_capacity": 10, "initial_energy": 10}],
        "elemental_model": {"schema_version": 1, "ruleset": "gauge-basic-v1", "target": {
            "id": "target", "kind": "ordinary", "knowledge": "known", "initial_aura": None}},
        "actions": [{
            "select": {"segment": "sample", "action": "cast"}, "occupation": 0.4, "switch_after": 0.4,
            "cooldown": None, "energy": {"required": cost, "amount": cost}, "spend": {"offset": 0, "order": 1},
            "attacks": [{"id": "impact", "offsets": [0.2], "orders": [10],
                         "prototype_hit": {"skill": "演示技能", "hit_name": "单次技能命中",
                                           "damage_type_ids": ["damage.elemental_skill"], "damage_system": "classic",
                                           "element": "cryo", "multiplier": 1},
                         "application": {"target_id": "target", "landed": True},
                         "application_profile": {"element": "cryo", "application": "apply", "gauge_units": 1,
                                                 "icd": {"kind": "none"}}}],
        }],
    }


@pytest.mark.parametrize("turns", [1, 2])
def test_minimal_fill_and_repeated_cast_execute_actual_declared_inputs(worker, turns):
    assert "candidate.fill" in call(worker, "runtime.hello", {"required_methods": ["candidate.fill"]})["methods"]
    scope, current = prepared_board(worker, turns=turns)
    args = {"expected_revision": current["revision"], "request": declaration(turns)}
    before = copy.deepcopy(args)
    filled = call(worker, "candidate.fill", args, scope=scope, op="fill")
    assert args == before and filled["revision"] == 4 and not filled["gaps"]
    assert filled["execution_validation"]["semantic_calculation"] == "not_run" and not filled["game_facts_verified"]
    assert filled["counts"]["delta"]["prototype_hits"] == filled["counts"]["delta"]["resource_events"] == turns
    assert filled["matched_actions"] == [f"sample.{i + 1}.cast" for i in range(turns)]
    assert call(worker, "candidate.fill", args, scope=scope, op="fill") == filled
    checked = call(worker, "candidate.preflight", scope=scope)
    checks = checked["preflight"]["preflight"]["checks"]
    assert checks["declared_energy"]["status"] == "passed" and checks["action_timing"]["executed_actions"] == turns
    run = call(worker, "run.submit", {"expected_revision": checked["revision"], "input_sha256": checked["input_sha256"]},
               scope=scope, op="calculate")["run_id"]
    assert wait_for(worker, scope, run)["calculation_status"] == "complete"
    result = call(worker, "candidate.progress", scope=scope)
    assert result["run"]["can_accept"]
    assert result["execution"]["hit_count"] == result["execution"]["action_count"] == turns
    assert result["execution"]["total_damage"] == pytest.approx(450 * turns)
    assert result["execution"]["energy"]["energy_check"]["cycle_status"] == "unproven"

    def evidence(pointer, kind):
        page = call(worker, "artifact.review", {"run_id": run, "request": {
            "resource": "calculated", "pointer": "/result/" + pointer}}, scope=scope)
        return [r["value"] for r in page["items"] if r["value"]["type"] == kind]

    costs = evidence("rotation_check/event_log", "energy_spend")
    applications = evidence("mechanics_trace", "elemental_application")
    assert [r["action_id"] for r in costs] == [r["action_id"] for r in applications] == filled["matched_actions"]
    assert [r["after"] for r in costs] == ([4] if turns == 1 else [6, 2])
    assert all(row["application_allowed"] and row["application_gu"] == 1 for row in applications)
    assert [r["t"] for r in applications] == pytest.approx([2 * i + 0.2 for i in range(turns)])
    # Repeating a template under a different operation ID leaves the verified
    # calculation, history and all generated identities alone.
    same = call(worker, "candidate.fill", {**args, "expected_revision": 4}, scope=scope, op="again")
    assert same["edit_status"] == "no_op" and not same["writes"]
    assert call(worker, "candidate.progress", scope=scope) == result


def test_partial_fill_and_later_turn_preserve_supplied_data_and_reject_conflicts(worker):
    scope, current = prepared_board(worker, turns=2)
    initial = call(worker, "candidate.read", scope=scope)
    first = declaration(2)
    first["actions"][0]["select"]["turns"] = [1]
    first["expected_input_fingerprint"] = fingerprint(input_view(initial["plan"]))
    params = {"expected_revision": current["revision"], "request": first}
    preview = call(worker, "candidate.fill", {**params, "preview": True}, scope=scope)
    assert not preview["writes"] and preview["matched_actions"] == ["sample.1.cast"]
    assert any(row.get("action_id") == "sample.2.cast" for row in preview["gaps"])
    assert call(worker, "candidate.read", scope=scope) == initial
    part = call(worker, "candidate.fill", params, scope=scope, op="first")
    assert part["revision"] == 4 and part["gaps"] == preview["gaps"]
    intermediate = call(worker, "candidate.read", scope=scope)
    assert intermediate["plan"]["rotation_model"]["actions"][1]["occupation_end"] is None
    assert intermediate["plan"]["rotation_model"]["abilities"][1]["status"] == "pending"
    assert intermediate["plan"]["rotation_model"]["abilities"][0]["source"] == first["source"]
    second = {"select": {"id": "sample.2.cast"}, **{k: v for k, v in first["actions"][0].items() if k != "select"}}
    baseline = {"source": "第二次虚构施放补入", "actions": [second]}
    for value, code in (
        (first, "agent_stale_revision"),
        ({**baseline, "actions": [second, {"select": {"id": "sample.1.cast"}, "occupation": 0.6}]}, "fill_conflict"),
        ({**baseline, "characters": [{"id": "a", "stats": {"atk": 5000}}]}, "fill_conflict"),
        ({**baseline, "actions": [second, second]}, "invalid_fill"),
        ({**baseline, "actions": [{"select": {"segment": "sample", "action": "cast", "turns": [2, 3]}}]}, "invalid_fill"),
        ({**baseline, "actions": [{**second, "spend": {"offset": 0, "order": 0}}]}, "invalid_fill"),
        ({**baseline, "approval": "confirmed"}, "invalid_request"),
    ):
        response = worker.dispatch(req("candidate.fill", {"expected_revision": 4, "request": value}, scope=scope, op="bad"))
        assert response["error"]["code"] == code, response
    assert call(worker, "candidate.read", scope=scope) == intermediate
    receipt = call(worker, "candidate.fill", {"expected_revision": 4, "request": baseline}, scope=scope, op="second")
    assert receipt["matched_actions"] == ["sample.2.cast"] and not receipt["gaps"]
    plan = call(worker, "candidate.read", scope=scope)["plan"]
    assert plan["rotation_model"]["actions"][0] == intermediate["plan"]["rotation_model"]["actions"][0]
    assert [a["source"] for a in plan["rotation_model"]["actions"]] == [first["source"], baseline["source"]]
    assert receipt["declaration_sha256"] in plan["extensions"]["whiteboard_handoff"]["completion_notes"][-1]
    assert [e["t"] for e in plan["rotation_model"]["events"]] == [0, 2]
    assert [e["order"] for e in plan["rotation_model"]["events"]] == [1, 2]
    assert len(plan["manual_template"]["hits"]) == len(plan["mechanics_model"]["hit_patterns"]) == 2


def test_fill_shows_request_paths_and_does_not_write_on_nested_input_mistakes(worker):
    scope, current = prepared_board(worker)
    before = call(worker, "candidate.read", scope=scope)
    draft = declaration()
    action = draft["actions"][0]
    attack = action["attacks"][0]

    def failure():
        reply = worker.dispatch(req("candidate.fill", {"expected_revision": current["revision"],
                                                       "request": draft}, scope=scope, op="wrong"))
        detail = reply["error"]["details"]
        assert detail["writes"] is False
        assert "arbitrary_key" not in str(detail)
        return detail

    action["source"] = "notes"
    action["arbitrary_key"] = "example"
    error = failure()
    assert error["misplaced"] == ["/actions/0/source"] and error["unsupported_count"] == 2
    del action["source"], action["arbitrary_key"]
    amount = action["energy"].pop("amount")
    error = failure()
    assert error["path"] == "/actions/0/energy" and error["missing"] == ["amount"]
    action["energy"]["amount"] = amount
    attack["application_profile"].update(status="assumed", source="notes")
    error = failure()
    assert error["misplaced"] == ["/actions/0/attacks/0/application_profile/" + k for k in ("source", "status")]
    attack.pop("application")
    error = failure()
    assert error["path"] == "/actions/0/attacks/0/application" and "misplaced" not in error
    assert call(worker, "candidate.read", scope=scope) == before


def test_large_template_can_expand_more_than_128_actions_without_transmitting_the_plan(worker):
    scope, current = prepared_board(worker, turns=130)
    request = declaration(130)
    action = request["actions"][0]
    action.update(energy=None)
    del action["spend"]
    result = call(worker, "candidate.fill", {"expected_revision": current["revision"], "request": request},
                  scope=scope, op="long")
    assert result["matched_actions_omitted"] == 114 and result["counts"]["delta"]["hit_patterns"] == 130
    assert len(json_bytes(result)) < 8192
    after = call(worker, "candidate.read", scope=scope)["plan"]
    assert after["rotation_model"]["actions"][-1]["occupation_end"] == 258.4
    assert after["mechanics_model"]["hit_patterns"][-1]["action_id"] == "sample.130.cast"
    assert not after["rotation_model"]["events"]


def test_select_action_products_across_heterogeneous_segments_and_explicit_ids(worker):
    scope = bind(worker)
    identity = next(row for row in call(worker, "data.query", {"view": "characters", "page_size": 50},
                                        scope=scope)["items"] if row["element"] == "冰")
    call(worker, "candidate.change", {"action": "new_board", "expected_revision": 0}, scope=scope, op="new")

    def segment(name, starts, names):
        return {"id": name, "starts": starts, "actions": [
            {"id": action, "character": "a", "action_type_id": "action.elemental_skill", "offset": i * 0.5}
            for i, action in enumerate(names)]}

    arranged = call(worker, "candidate.arrange", {"expected_revision": 1, "request": {
        "team": [{"actor_id": "a", "db_character_id": identity["id"]}], "duration": 6,
        "segments": [segment("first", [0], ["n11", "n21"]), segment("main", [2, 4], ["n11", "n21", "extra"])]}},
        scope=scope, op="arrange")
    draft = call(worker, "candidate.change", {"action": "prepare", "expected_revision": arranged["revision"]},
                 scope=scope, op="native")
    before = call(worker, "candidate.read", scope=scope)
    request = declaration(3)
    common = request["actions"][0]
    del common["spend"]
    common["energy"] = None
    product = {"segments": ["first", "main"], "actions": ["n11", "n21"]}
    explicit = {"ids": ["main.1.extra", "main.2.extra"]}
    parts = {"parts": [product, {"segment": "main", "action": "extra", "turns": [1]}, {"id": "main.2.extra"}]}
    assert "candidate.fill.select_parts.v1" in call(worker, "runtime.hello")["features"]

    def params(*selectors, revision=draft["revision"]):
        return {"expected_revision": revision, "request": {**request, "actions": [
            {**common, "select": selector} for selector in selectors]}}

    # All listed combinations must exist, including every requested turn.
    # An earlier valid expansion is discarded with any later error.
    for invalid in (
        {"ids": []}, {"ids": ["main.1.n11", "main.1.n11"]}, {"ids": ["main.1.n11", "missing"]},
        {**product, "segments": []}, {**product, "actions": []}, {**product, "turns": []},
        {**product, "turns": [1, 1]}, {**product, "turns": [1, 2]},
        {**product, "segments": ["first", "first"]}, {**product, "actions": ["n11", "n11"]},
        {**product, "actions": ["n11", "extra"]}, {**product, "segments": ["first", "unknown"]},
        {**product, "turns": list(range(1, 260))}, {"ids": ["main.2.extra"]},
        {"parts": []}, {"parts": [parts]}, {"parts": [product, {"id": "main.1.n11"}]},
        {"parts": [product, {"segment": "main", "action": "extra", "turns": [3]}]},
        {"parts": [product, None]},
    ):
        failure = worker.dispatch(req("candidate.fill", params(explicit, invalid), scope=scope, op="invalid"))
        assert failure["error"]["code"] == "invalid_fill" and not failure["error"]["details"]["writes"], failure
    assert call(worker, "candidate.read", scope=scope) == before
    preview = call(worker, "candidate.fill", {**params({**product, "turns": [1]}), "preview": True}, scope=scope)
    assert not preview["writes"] and preview["matched_actions"] == ["first.1.n11", "first.1.n21", "main.1.n11", "main.1.n21"]
    grouped = call(worker, "candidate.fill", {**params(parts), "preview": True}, scope=scope)
    assert not grouped["writes"] and grouped["matched_actions"][-2:] == explicit["ids"]
    assert call(worker, "candidate.read", scope=scope) == before
    batch = call(worker, "candidate.fill", params(product, explicit), scope=scope, op="all")
    assert not batch["gaps"] and len(batch["matched_actions"]) == 8 and batch["counts"]["delta"]["hit_patterns"] == 8
    assert set(batch["matched_actions"]) == {row["id"] for row in arranged["expanded_actions"]}
    same = params(product, explicit, revision=batch["revision"])
    assert call(worker, "candidate.fill", same, scope=scope, op="same")["edit_status"] == "no_op"
    grouped_again = params(parts, revision=batch["revision"])
    assert call(worker, "candidate.fill", grouped_again, scope=scope, op="grouped")["edit_status"] == "no_op"
    changed = copy.deepcopy(same)
    changed["request"]["actions"][-1]["occupation"] = 0.5
    failure = worker.dispatch(req("candidate.fill", changed, scope=scope, op="conflict"))
    assert failure["error"]["code"] == "fill_conflict" and not failure["error"]["details"]["writes"]
    preflight = call(worker, "candidate.preflight", scope=scope)
    assert preflight["revision"] == batch["revision"] and preflight["input_sha256"] == batch["input_sha256"]
    assert preflight["preflight"]["preflight"]["checks"]["action_timing"]["executed_actions"] == 8
    run = call(worker, "run.submit", {"expected_revision": batch["revision"], "input_sha256": batch["input_sha256"]},
               scope=scope, op="calculate")["run_id"]
    assert wait_for(worker, scope, run)["calculation_status"] == "complete"
    result = call(worker, "candidate.progress", scope=scope)["execution"]
    assert result["hit_count"] == 8 and result["total_damage"] == pytest.approx(450 * 8)


def test_repeated_cooldown_group_requires_explicit_queue_and_enemy_guard(worker):
    scope, current = prepared_board(worker, turns=2)
    args = declaration(2)
    args["actions"][0]["cooldown"] = {"group": "skill", "duration": 1.5, "start": "action_start",
                                      "charges": 1, "recovery": "sequential"}
    args["enemy"] = {"level": 100, "resistance": {"default": 0.1}}

    def failed(request, revision=3):
        response = worker.dispatch(req("candidate.fill", {"expected_revision": revision, "request": request},
                                       scope=scope, op="refused"))
        assert not response["ok"], response
        return response["error"]

    conflict = failed(args)
    assert conflict["code"] == "fill_conflict"
    assert conflict["details"]["current_enemy"] == {"level": 90, "resistance": {"default": 0.1}}
    assert failed({**args, "expected_enemy": {"level": 90}})["details"]["path"] == "/manual_template/enemy"
    args["expected_enemy"] = {"level": 90, "resistance": {"default": 0.1}}
    params = {"expected_revision": current["revision"], "request": args}
    preview = call(worker, "candidate.fill", {**params, "preview": True}, scope=scope)
    assert [gap["code"] for gap in preview["gaps"]] == ["initial_cooldown_missing"]
    assert call(worker, "candidate.read", scope=scope)["plan"]["rotation_model"]["initial_cooldowns"] == []
    ready = {"character": "a", "group": "skill", "ready_in": []}
    bad_group = failed({**args, "initial_cooldowns": [ready, {**ready, "group": "undeclared"}]})
    assert bad_group["details"] == {"path": "/rotation_model/initial_cooldowns/1", "group": "undeclared",
                                    "character": "a", "writes": False, "omitted": 0,
                                    "declared": [{"character": "a", "group": "skill"}]}
    bad_hit = copy.deepcopy(args)
    bad_hit["actions"][0]["attacks"][0]["prototype_hit"]["variant"] = "tap"
    assert "select" in failed(bad_hit)["message"]
    all_ready = call(worker, "candidate.fill", {**params, "preview": True,
                     "request": {**args, "initial_cooldowns": "all_declared_ready"}}, scope=scope)
    assert not all_ready["gaps"] and not all_ready["writes"]
    args["initial_cooldowns"] = [ready]
    result = call(worker, "candidate.fill", params, scope=scope, op="explicit")
    assert not result["gaps"] and result["revision"] == 4
    plan = call(worker, "candidate.read", scope=scope)["plan"]
    assert plan["manual_template"]["enemy"] == args["enemy"]
    assert plan["rotation_model"]["initial_cooldowns"] == [ready]
    assert all(row["cooldown"] == args["actions"][0]["cooldown"] for row in plan["rotation_model"]["abilities"])
    same = {"source": args["source"], "initial_cooldowns": [ready]}
    assert call(worker, "candidate.fill", {"expected_revision": 4, "request": same}, scope=scope,
                op="same")["edit_status"] == "no_op"
    conflict = {"source": args["source"], "initial_cooldowns": [{**ready, "ready_in": [1]}]}
    assert failed(conflict, 4)["code"] == "fill_conflict"
    assert failed(args, 4)["code"] == "fill_conflict"
    assert call(worker, "candidate.read", scope=scope)["plan"] == plan
    run = call(worker, "run.submit", {"expected_revision": 4, "input_sha256": result["input_sha256"]},
               scope=scope, op="cooldown")["run_id"]
    assert wait_for(worker, scope, run)["calculation_status"] == "complete"
    actual = call(worker, "candidate.progress", scope=scope)["execution"]
    assert actual["hit_count"] == 2 and actual["total_damage"] == pytest.approx(2 * 1000 * 190 / 390 * 0.9)
    report = call(worker, "artifact.review", {"run_id": run, "request": {
        "resource": "report", "pointer": "/assumptions"}}, scope=scope)
    notes = [item["value"] for item in report["items"]]
    assert not any("敌人默认90级" in item for item in notes)
    assert any("manual_template.enemy" in item for item in notes)
    target = call(worker, "artifact.review", {"run_id": run, "request": {
        "resource": "calculated", "pointer": "/plan/manual_template/enemy"}}, scope=scope)
    assert target["artifact_sha256"] == report["artifact_sha256"]
    assert {row["key"]: row["value"] for row in target["items"]} == args["enemy"]
