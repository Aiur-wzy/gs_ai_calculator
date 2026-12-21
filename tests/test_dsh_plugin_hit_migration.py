"""Public v3 edits for existing patterns, with only fictional game parameters."""
from __future__ import annotations

import copy
from collections import Counter

import pytest

from genshin_app.equipment.files import json_bytes
from tests.test_dsh_plugin_fill import declaration, prepared_board
from tests.test_dsh_plugin_fill_events import calculate, provider, special_input
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import call, req

SOURCE = "工程示例。仅借用数据库角色身份，命中、倍率、领域状态和附着均为明确假设。"
TARGET = {"target_id": "target", "area_id": "arena"}


def prepared(worker, family="stellar_superconduct", *, turns=2, with_type=True, identity=None):
    scope, draft = prepared_board(worker, turns=turns, db_id=identity or provider(worker, family))
    old = declaration(turns)
    del old["elemental_model"]
    action, = old["actions"]
    ordinary, = action["attacks"]
    ordinary.pop("application")
    ordinary.pop("application_profile")
    ordinary.update(offsets=[0.1, 0.21], orders=[6, 8])
    direct = copy.deepcopy(ordinary)
    direct.update(id="beam", offsets=[0.12, 0.21, 0.345678], orders=[7, 9, 10])
    system = family.partition("_")[0]
    element, stat = ("cryo", "atk") if system == "stellar" else ("dendro", "em")
    prototype = direct["prototype_hit"]
    prototype.update(damage_system=system, element=element, hit_name="独立分量", multiplier=0.97, scaling_stat=stat)
    if with_type:
        prototype["reaction"] = {"type": family}
    action["attacks"].append(direct)
    saved = call(worker, "candidate.fill", {"expected_revision": draft["revision"], "request": old},
                 scope=scope, op="static")
    assert saved["counts"]["after"]["prototype_hits"] == 2 * turns
    models = special_input(family, turns)
    application = {**TARGET, "profile_id": "apply", "landed": True}
    migration = {"source": SOURCE, "elemental_model": models["elemental_model"],
                 "special_reaction_model": models["special_reaction_model"],
                 "hit_migration": {
                     "applications": [{"where": {"damage_system": "classic", "element": "cryo"}, "expected_count": turns,
                                       "source": "假设两次冰接触均尝试附着。", "application": application}],
                     "direct": [{"where": {"damage_system": system, "character": "a", "hit_name": "独立分量"},
                                 "expected_count": turns, "expected_events": 3 * turns,
                                 "reaction_type": family, "variant": "tap", "effective_level": 9,
                                 "component": "beam", "scaling_stat": stat, "source": SOURCE, **TARGET}]}}
    return scope, {"expected_revision": saved["revision"], "request": migration}


@pytest.mark.parametrize(("family", "with_type"), [("stellar_superconduct", True), ("lunar_bloom", False)])
def test_existing_patterns_migrate_atomically_preserving_all_occurrences(worker, family, with_type):
    assert "candidate.fill.hit_migration.v1" in call(worker, "runtime.hello")["features"]
    scope, params = prepared(worker, family, with_type=with_type)
    if not with_type:
        group, = params["request"]["hit_migration"]["direct"]
        params["request"]["actions"] = [{"select": {"segment": "sample", "action": "cast"},
                                         "variant": group.pop("variant"),
                                         "effective_level": group.pop("effective_level")}]
    initial = copy.deepcopy(params)
    saved = call(worker, "candidate.read", scope=scope)
    preview = call(worker, "candidate.fill", {**params, "preview": True}, scope=scope)
    assert not preview["writes"] and not preview["gaps"]
    assert preview["hit_migration"]["direct_patterns"] == 2 and preview["hit_migration"]["direct_events"] == 6
    assert call(worker, "candidate.read", scope=scope) == saved
    result = call(worker, "candidate.fill", params, scope=scope, op="migrate")
    assert result["writes"] and result["revision"] == saved["revision"] + 1
    assert result["hit_migration"] == preview["hit_migration"] and params == initial
    assert call(worker, "candidate.fill", params, scope=scope, op="migrate") == result
    assert result["declarations"]["manual_by_system"] == {"classic": 2}
    assert result["expanded_events"]["special_reaction_events"] == 6
    native = call(worker, "candidate.read", scope=scope)["plan"]
    model = native["mechanics_model"]
    assert len(model["hit_patterns"]) == 2 and "special_reaction_party_capabilities" not in model
    assert all(p["application"]["profile_id"] == "apply" for p in model["hit_patterns"])
    assert any("假设两次冰接触" in source for source in model["assumptions"])
    events = model["special_reaction_events"]
    actions = {a["id"]: a for a in native["rotation_model"]["actions"]}
    expected = [(p["id"] + f":{i}", round(actions[p["action_id"]]["start"] + offset, 6), order)
                for p in saved["plan"]["mechanics_model"]["hit_patterns"] if p["id"].endswith(".beam")
                for i, (offset, order) in enumerate(zip(p["offsets"], p["orders"], strict=True), 1)]
    assert [(event["id"], event["t"], event["order"]) for event in events] == expected
    for event in events:
        profile = event["ability_profile"]
        assert profile["parameters"]["count"] == 1 and profile["parameters"]["multiplier"] == 0.97
        assert profile["status"] == "assumed" and profile["source"] == SOURCE
        assert profile["ability_binding"]["ability_id"] == actions[event["action_id"]]["ability_id"]
        assert profile["ability_binding"]["effective_level"] == 9
        assert profile["source_refs"][0]["prototype_id"].endswith(".beam.prototype")
    retry = call(worker, "candidate.fill", {**params, "expected_revision": result["revision"]}, scope=scope, op="same")
    assert retry["edit_status"] == "no_op" and not retry["writes"]
    assert retry["input_sha256"] == result["input_sha256"]
    review = calculate(worker, scope, result)
    hits = review("hits")
    system = family.partition("_")[0]
    assert Counter(h["damage_system"] for h in hits) == {"classic": 4, system: 6}
    assert [h["t"] for h in hits if h["damage_system"] == system] == pytest.approx([t for _, t, _ in expected])
    assert len([r for r in review("mechanics_trace") if r.get("type") == "elemental_application"]) == 4
    call(worker, "candidate.change", {"action": "restore", "expected_revision": result["revision"],
         "request": {"revision": saved["revision"]}}, scope=scope, op="restore")
    restored = call(worker, "candidate.read", scope=scope)
    assert restored["input_sha256"] == saved["input_sha256"] and restored["plan"] == saved["plan"]
    assert call(worker, "candidate.progress", scope=scope)["execution"] is None


def rejected(worker, scope, params):
    response = worker.dispatch(req("candidate.fill", params, scope=scope, op="must-fail"))
    assert not response["ok"], response
    error = response["error"]
    assert error["code"] != "worker_error" and error["details"].get("writes") is False, error
    return error


def test_failed_projection_counts_patterns_and_events_only_once(worker):
    scope, params = prepared(worker)
    before = call(worker, "candidate.read", scope=scope)
    request = params["request"]
    direct = request["hit_migration"].pop("direct")
    details = rejected(worker, scope, params)["details"]
    assert details["issue_count"] == 12
    assert details["remaining_patterns"] == [{"damage_system": "stellar", "destination": "direct",
          "patterns": 2, "events": 6, "sample_pattern_id": "sample.1.cast.beam"}]
    request["hit_migration"] = {"direct": direct}
    details = rejected(worker, scope, params)["details"]
    missing, = details["remaining_patterns"]
    assert missing["destination"] == "applications" and missing["events"] == 4
    request["elemental_model"]["ruleset"] = "gauge-multi-aura-v4"
    request["elemental_model"].pop("swirl_damage", None)
    assert "gauge-multi-aura-v4" in rejected(worker, scope, params)["details"]["hint"]
    assert call(worker, "candidate.read", scope=scope) == before


def test_selection_source_and_qualification_checks_cannot_publish_partial_changes(worker):
    scope, original = prepared(worker)
    before = call(worker, "candidate.read", scope=scope)
    for field, value in (("expected_count", 1), ("expected_events", 5), ("source", "  "),
                         ("scaling_stat", "hp"), ("reaction_type", "stellar_swirl"),
                         ("target_id", "another"), ("effective_level", True), ("variant", "")):
        params = copy.deepcopy(original)
        group, = params["request"]["hit_migration"]["direct"]
        group[field] = value
        rejected(worker, scope, params)
    for case in ("shared", "leftover", "unknown", "missing", "unqualified", "unlinked", "conflict", "no_model"):
        params = copy.deepcopy(original)
        request = params["request"]
        direct, = request["hit_migration"]["direct"]
        if case == "shared":
            request["hit_migration"]["direct"].append(direct)
        elif case == "leftover":
            direct.update(expected_count=1, expected_events=3)
            direct["where"]["pattern_ids"] = ["sample.1.cast.beam"]
        elif case == "unknown":
            direct["where"]["pattern_ids"] = ["sample.1.cast.beam", "absent"]
        elif case == "missing":
            del direct["effective_level"]
        elif case == "unqualified":
            config = request["special_reaction_model"]["replacements"]["stellar_superconduct"]
            config["mechanics"].pop("periodic_resource")
            config["qualification"]["provider_ids"] = ["absent"]
        elif case == "unlinked":
            request["hit_migration"]["applications"] = []
        elif case == "conflict":
            request["actions"] = [{"select": {"segment": "sample", "action": "cast"}, "effective_level": 8}]
        else:
            del request["special_reaction_model"]
        error = rejected(worker, scope, params)
        if case == "unqualified":
            assert error["details"]["issue"] == "special_capability_unproven"
        if case == "shared":
            assert "同一模式" in error["message"]
        if case == "unknown":
            assert error["code"] == "fill_selection_changed"
    assert call(worker, "candidate.read", scope=scope) == before


def test_reject_shared_or_referenced_prototypes_and_nontransferable_semantics(worker):
    scope, params = prepared(worker)
    initial = call(worker, "candidate.read", scope=scope)["plan"]
    pattern = initial["mechanics_model"]["hit_patterns"][1]
    assert pattern["id"] == "sample.1.cast.beam"
    changes = [
        ("/mechanics_model/hit_patterns/-", {**pattern, "id": "shared-owner"}),
        ("/mechanics_model/hit_patterns/0/self_snapshot_event", "sample.1.cast.beam:2"),
        ("/mechanics_model/hit_patterns/1/report", False),
        ("/mechanics_model/hit_patterns/1/orders/1", initial["mechanics_model"]["hit_patterns"][0]["orders"][1]),
        ("/manual_template/hits/1/reaction_base", True),
        ("/manual_template/hits/1/reaction/factor", 1.25),
        ("/mechanics_model/hit_patterns/1/offsets/2", 0.21),
    ]
    for i, (path, value) in enumerate(changes):
        method = "replace" if "orders" in path or "offsets" in path else "add"
        edit = {"action": "patch", "expected_revision": params["expected_revision"],
                "request": {"operations": [{"op": method, "path": path, "value": value}]}}
        edited = call(worker, "candidate.change", edit, scope=scope, op=f"patch-{i}")
        before = call(worker, "candidate.read", scope=scope)
        proposed = copy.deepcopy(params)
        proposed["expected_revision"] = edited["revision"]
        proposed["request"]["hit_migration"]["direct"][0]["where"]["pattern_ids"] = [
            "sample.1.cast.beam", "sample.2.cast.beam"]
        failure = rejected(worker, scope, proposed)
        if i == 1:
            assert failure["details"]["path"] == path
        if i in (3, 6):
            assert failure["code"] == "fill_conflict"
        if i == 6:
            assert failure["details"]["component"] == "beam"
        assert call(worker, "candidate.read", scope=scope) == before
        reverted = call(worker, "candidate.change", {"action": "restore", "expected_revision": edited["revision"],
                        "request": {"revision": 4}}, scope=scope, op=f"restore-{i}")
        params["expected_revision"] = reverted["revision"]


def test_periodic_ordinary_patterns_require_current_application_for_changes(worker):
    scope, params = prepared(worker, "lunar_bloom")
    original = call(worker, "candidate.fill", params, scope=scope, op="first")
    before = call(worker, "candidate.read", scope=scope)["plan"]
    previous = before["mechanics_model"]["hit_patterns"][0]["application"]
    group = {"where": {"damage_system": "classic", "pattern_ids": [
        "sample.1.cast.impact", "sample.2.cast.impact"]}, "expected_count": 2, "expected_events": 4,
        "source": "本次假设周期命中跳过附着。", "application": {**previous, "attempted": False}}
    update = {"expected_revision": original["revision"], "request": {"source": SOURCE,
              "hit_migration": {"applications": [group]}}}
    assert rejected(worker, scope, update)["code"] == "fill_conflict"
    group["expected_application"] = {**previous, "landed": False}
    assert rejected(worker, scope, update)["code"] == "fill_conflict"
    group["expected_application"] = previous
    result = call(worker, "candidate.fill", update, scope=scope, op="apply")
    assert result["hit_migration"]["direct_events"] == 0
    saved = call(worker, "candidate.read", scope=scope)["plan"]
    assert saved["manual_template"]["hits"] == before["manual_template"]["hits"]
    assert saved["mechanics_model"]["special_reaction_events"] == before["mechanics_model"]["special_reaction_events"]
    assert all(not row["application"]["attempted"] for row in saved["mechanics_model"]["hit_patterns"])
    review = calculate(worker, scope, result)
    assert len(review("hits")) == 10
    attempts = [r for r in review("mechanics_trace") if r.get("type") == "elemental_application"]
    assert len(attempts) == 4 and not any(row["application_allowed"] for row in attempts)


def test_long_migration_is_bounded_and_compact(worker):
    scope, params = prepared(worker, turns=130)
    before = call(worker, "candidate.read", scope=scope)
    heavy = copy.deepcopy(params)
    heavy["request"]["hit_migration"]["applications"][0]["application"]["atomic_parent_id"] = "p" * 72000
    failure = rejected(worker, scope, heavy)
    assert "容量" in failure["message"]
    assert call(worker, "candidate.read", scope=scope) == before
    receipt = call(worker, "candidate.fill", params, scope=scope, op="long")
    assert receipt["hit_migration"]["direct_events"] == 390
    assert receipt["hit_migration"]["direct_patterns"] == 130
    assert receipt["hit_migration"]["groups"][0]["events"] == 260 and len(json_bytes(receipt)) < 8192
    assert receipt["declarations"]["manual_by_system"] == {"classic": 130}
    assert not receipt["calculation_executed"] and not receipt["gaps"]
    model = call(worker, "candidate.read", scope=scope)["plan"]["mechanics_model"]
    assert len(model["special_reaction_events"]) == 390
    assert model["special_reaction_events"][-1]["t"] == pytest.approx(258.345678)
