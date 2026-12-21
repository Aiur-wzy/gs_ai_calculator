"""Read-only pattern discovery and explicit opt-in for native runtime layer sampling."""
from __future__ import annotations

from contextlib import closing
from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker.service import Worker
from genshin_app.equipment.files import json_bytes
from tests.test_dsh_plugin_fill_events import calculate
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_hit_migration import prepared, rejected
from tests.test_dsh_plugin_worker import bind, call, req

OLD = {"type": "stellar_superconduct", "layers": 3}


@pytest.fixture
def empty_worker(tmp_path):
    database = tmp_path / "placeholder.db"
    database.touch()
    with closing(Worker(database, tmp_path / "worker")) as service:
        yield service


def inspect(worker, scope, **query):
    reply = call(worker, "candidate.inspect", {"action": "diagnostics", "request": {"view": "hit_groups", **query}},
                 scope=scope)
    assert reply["source"] == "current_input" and reply["writes"] is False
    assert reply["result"]["code"] == 0 and len(json_bytes(reply)) < 32 * 1024
    return reply["result"]["data"]


def fixed(worker, layers=(3, 3)):
    scope, params = prepared(worker)
    before = call(worker, "candidate.read", scope=scope)
    indices = [i for i, hit in enumerate(before["plan"]["manual_template"]["hits"]) if hit["damage_system"] == "stellar"]
    ops = [{"op": "add", "path": f"/manual_template/hits/{idx}/reaction/layers", "value": value}
           for idx, value in zip(indices, layers, strict=True)]
    current = call(worker, "candidate.change", {"expected_revision": before["revision"], "action": "patch",
                   "request": {"operations": ops}}, scope=scope, op="fixed")
    params["expected_revision"] = current["revision"]
    return scope, params


def test_read_current_groups_then_opt_in_to_runtime_layers(worker):
    features = call(worker, "runtime.hello")["features"]
    assert {"candidate.inspect.hit_groups.v1", "candidate.fill.runtime_layers.v1"} <= set(features)
    scope, params = fixed(worker)
    saved = call(worker, "candidate.read", scope=scope)
    page = inspect(worker, scope, limit=1)
    assert page["authority"] == "declarations_only" and page["total"] == 2
    assert page["matched_patterns"] == 4 and page["matched_events"] == 10
    assert "candidate.inspect.hit_groups.by_system.v1" in features
    totals = inspect(worker, scope, group_by="damage_system")
    assert [r["where"] for r in totals["items"]] == [{"damage_system": "classic"}, {"damage_system": "stellar"}]
    assert [r["expected_events"] for r in totals["items"]] == [4, 6]
    assert page["items"][0]["where"]["damage_system"] == "classic"
    assert inspect(worker, scope, offset=page["next_offset"])["next_offset"] is None
    row, = inspect(worker, scope, where={"damage_system": "stellar", "element": "cryo"})["items"]
    assert row["where"] == {"damage_system": "stellar", "character": "a", "element": "cryo", "skill": "演示技能"}
    assert row["reaction"] == OLD and row["sample_pattern_id"] == "sample.1.cast.beam"
    assert row["expected_count"] == 2 and row["expected_events"] == 6 and row["first_t"] == 0.12
    assert row["missing_variant"] == row["missing_effective_level"] == row["action_count"] == 2
    assert not row["same_time_conflicts"] and not row["unresolved_patterns"]
    old_error = rejected(worker, scope, params)
    assert "use_runtime_layers" in old_error["message"]
    group, = params["request"]["hit_migration"]["direct"]
    group.update({k: row[k] for k in ("where", "expected_count", "expected_events")},
                 expected_reaction=row["reaction"], use_runtime_layers=True)
    preview = call(worker, "candidate.fill", {**params, "preview": True}, scope=scope)
    assert call(worker, "candidate.read", scope=scope) == saved
    assert not call(worker, "run.list", scope=scope)["recent"]
    applied = call(worker, "candidate.fill", params, scope=scope, op="migrate")
    assert preview["hit_migration"] == applied["hit_migration"]
    assert applied["hit_migration"]["groups"][1]["previous_reaction"] == OLD
    assert inspect(worker, scope, where={"damage_system": "stellar"})["total"] == 0
    classic, = inspect(worker, scope, group_by="element")["items"]
    assert classic["application"]["profile_id"] == "apply"
    assert not classic["missing_variant"] and classic["effective_level"] == 9
    native = call(worker, "candidate.read", scope=scope)["plan"]
    for event in native["mechanics_model"]["special_reaction_events"]:
        profile = event["ability_profile"]
        origin, = profile["source_refs"]
        assert origin["previous_reaction"] == OLD and origin["use_runtime_layers"] is True
        assert "layers" not in profile["parameters"]
    retry = call(worker, "candidate.fill", {**params, "expected_revision": applied["revision"]},
                 scope=scope, op="again")
    assert not retry["writes"] and retry["input_sha256"] == applied["input_sha256"]
    rows = calculate(worker, scope, applied)("mechanics_trace")
    # No electro in this synthetic example. All six projections read zero, never the old fixed three.
    assert [r["settled_layers"] for r in rows if r.get("type") == "special_reaction_damage_projection"] == [0] * 6
    call(worker, "candidate.change", {"action": "restore", "expected_revision": applied["revision"],
         "request": {"revision": saved["revision"]}}, scope=scope, op="undo")
    assert call(worker, "candidate.read", scope=scope)["input_sha256"] == saved["input_sha256"]


def test_expected_reaction_requires_exact_original_per_group_and_explicit_consent(worker):
    scope, params = fixed(worker)
    saved = call(worker, "candidate.read", scope=scope)
    cases = [{"expected_reaction": OLD}, {"use_runtime_layers": True}, {"use_runtime_layers": 1, "expected_reaction": OLD},
             {"use_runtime_layers": False, "expected_reaction": OLD}]
    for old in (None, {}, {**OLD, "factor": 1.2}, {"type": OLD["type"]}, {**OLD, "type": "stellar_swirl"},
                *({**OLD, "layers": value} for value in (2, True, -1, 13, "3", 3.0))):
        cases.append({"expected_reaction": old, "use_runtime_layers": True})
    cases.append({"expected_reaction": OLD, "use_runtime_layers": True, "reaction_type": "stellar_swirl"})
    for extra in cases:
        attempt = deepcopy(params)
        attempt["request"]["hit_migration"]["direct"][0].update(extra)
        error = rejected(worker, scope, attempt)
        assert error["details"]["path"].startswith("/hit_migration/direct/0/")
    assert call(worker, "candidate.read", scope=scope) == saved


def test_same_fill_cannot_seed_the_expected_reaction(worker):
    scope, params = prepared(worker, with_type=False)
    saved = call(worker, "candidate.read", scope=scope)
    request = params["request"]
    request["prototype_defaults"] = [{"where": {"damage_system": "stellar"}, "expected_count": 2,
                                      "values": {"reaction": OLD}}]
    request["hit_migration"]["direct"][0].update(use_runtime_layers=True, expected_reaction=OLD)
    assert rejected(worker, scope, params)["code"] == "fill_conflict"
    assert call(worker, "candidate.read", scope=scope) == saved


def test_mixed_layers_split_to_explicit_pattern_ids(worker):
    scope, params = fixed(worker, layers=(3, 0))
    where = {"damage_system": "stellar"}
    merged, = inspect(worker, scope, group_by="hit_name", where=where)["items"]
    assert "reaction" in merged["mixed_fields"] and "reaction" not in merged
    group, = params["request"]["hit_migration"]["direct"]
    group.update(use_runtime_layers=True, expected_reaction=OLD)
    assert rejected(worker, scope, params)["code"] == "fill_conflict"
    parts = inspect(worker, scope, group_by="pattern", where=merged["where"])["items"]
    assert [r["reaction"]["layers"] for r in parts] == [3, 0]
    params["request"]["hit_migration"]["direct"] = [
        {**group, "where": item["where"], "expected_count": item["expected_count"],
         "expected_events": item["expected_events"], "expected_reaction": item["reaction"]} for item in parts]
    assert [item["where"]["pattern_ids"] for item in parts] == [["sample.1.cast.beam"], ["sample.2.cast.beam"]]
    result = call(worker, "candidate.fill", params, scope=scope, op="split")
    assert result["hit_migration"]["direct_events"] == 6


def test_group_budget_same_time_and_invalid_queries_have_no_side_effects(empty_worker):
    scope = bind(empty_worker)
    hits, patterns = [], []
    for i in range(74):
        hits.append({"id": f"h{i}", "character": "a", "damage_system": "stellar", "element": "cryo",
                     "skill": "技" * 236 + str(i), "reaction": OLD})
        patterns.append({"id": f"p{i}", "prototype_hit_id": f"h{i}", "action_id": "cast",
                         "offsets": [0.1 if i == 0 else i / 10], "orders": [i + 1]})
    draft = {"kind": "genshin-plan", "plan_version": 3, "manual_template": {"hits": hits},
             "rotation_model": {"actions": [{"id": "cast", "ability_id": "x", "start": 1.111111, "repeat": {"mode": "once"}}],
                                "abilities": [{"id": "x", "variant": "tap", "effective_level": 5}]},
             "mechanics_model": {"hit_patterns": patterns, "hit_events": [{"hit_id": "h0"}]}}
    saved = call(empty_worker, "candidate.edit", {"expected_revision": 0, "plan": draft}, scope=scope, op="initial")
    row, = inspect(empty_worker, scope, group_by="character")["items"]
    assert row["same_time_conflicts"] == 1 and row["shared_prototypes"] == 1
    assert row["same_time_example"] == {"t": 1.211111, "action_id": "cast", "pattern_ids": ["p0", "p1"]}
    offset, names = 0, []
    while offset is not None:
        data = inspect(empty_worker, scope, limit=64, offset=offset)
        assert 0 < len(data["items"]) < 64 and data["total"] == 74
        names.extend(v["where"]["skill"] for v in data["items"])
        offset = data["next_offset"]
    assert names == [h["skill"] for h in hits]
    for change in ({"group_by": "value"}, {"where": {"unsupported": 1}}, {"offset": 75}, {"limit": True},
                   {"run_id": "old"}, {"group_by": "element", "write": True}):
        error = empty_worker.dispatch(req("candidate.inspect", {"action": "diagnostics", "request": {
            "view": "hit_groups", **change}}, scope=scope))["error"]
        assert error["code"] in ("invalid_diagnostic_query", "invalid_request")
    assert call(empty_worker, "candidate.read", scope=scope) == {**saved, "plan": draft}
    assert call(empty_worker, "run.list", scope=scope)["recent"] == []


def test_ordinary_contacts_keep_distinct_order_and_missing_labels_cannot_broaden_selection(empty_worker):
    scope = bind(empty_worker)
    first = {"id": "a", "character": "actor", "damage_system": "classic", "element": "cryo", "skill": "基础"}
    pattern = {"id": "contact", "prototype_hit_id": "a", "action_id": "cast",
               "offsets": [0.2, 0.2], "orders": [1, 2]}
    draft = {"kind": "genshin-plan", "plan_version": 3, "manual_template": {
        "hits": [first, {**first, "id": "b", "hit_name": "第二击"}, {**first, "id": "unused"}]},
        "rotation_model": {"actions": [{"id": "cast", "ability_id": "x", "start": 0, "repeat": {"mode": "once"}}],
                           "abilities": [{"id": "x"}]},
        "mechanics_model": {"hit_patterns": [pattern, {**pattern, "id": "next", "prototype_hit_id": "b",
                                                      "offsets": [0.2], "orders": [3]}]}}
    call(empty_worker, "candidate.edit", {"expected_revision": 0, "plan": draft}, scope=scope, op="input")
    row, = inspect(empty_worker, scope, group_by="element")["items"]
    assert row["same_time_conflicts"] == 0 and row["expected_events"] == 3 and row["missing_variant"] == 1
    named = inspect(empty_worker, scope, group_by="hit_name", where={"character": "actor"})
    assert named["unlinked_prototypes"] == 1 and named["matched_patterns"] == 2
    assert named["items"][0]["where"] == {"damage_system": "classic", "pattern_ids": ["contact"]}
    assert named["items"][1]["where"] == {"damage_system": "classic", "hit_name": "第二击", "character": "actor"}


def test_empty_v3_input_before_first_fill_is_a_valid_empty_group_query(empty_worker):
    scope = bind(empty_worker)
    query = {"action": "diagnostics", "request": {"view": "hit_groups"}}
    error = empty_worker.dispatch(req("candidate.inspect", query, scope=scope))["error"]
    assert error["code"] == "authoring_native_plan_required"
    draft = {"kind": "genshin-plan", "plan_version": 3, "manual_template": {"hits": []},
             "rotation_model": {"actions": [], "abilities": []}, "mechanics_model": None}
    saved = call(empty_worker, "candidate.edit", {"expected_revision": 0, "plan": draft}, scope=scope, op="pre")
    data = inspect(empty_worker, scope)
    assert data["items"] == [] and data["next_offset"] is None
    assert data["matched_patterns"] == data["matched_events"] == data["total"] == 0
    assert call(empty_worker, "candidate.read", scope=scope) == {**saved, "plan": draft}
