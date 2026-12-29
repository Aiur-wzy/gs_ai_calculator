"""Per-capability controls. No model, user profile or live database required."""
from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker.arrangement import _actions, _timed_segments
from genshin_app.dsh_plugin_worker.buff_coverage import coverage_summary
from genshin_app.dsh_plugin_worker.effect_inventory import effect_inventory
from genshin_app.equipment.files import json_bytes
from tests.test_dsh_plugin_arrange import board as board  # noqa: PLC0414
from tests.test_dsh_plugin_buff_coverage import sample
from tests.test_dsh_plugin_worker import call, req
from tests.test_dsh_plugin_worker import worker as worker  # noqa: PLC0414


def test_features_are_discoverable(worker):
    hello = call(worker, "runtime.hello")
    assert {"candidate.arrange.steps.v1", "candidate.preflight.effect_inventory.v1",
            "candidate.progress.cast_comparison.v1"}.issubset(hello["features"])


def test_frame_carry_explicit_last_gap_and_original_offsets(worker, board):
    steps = [[f"n{i}", "a", "action.normal_attack", 1, f"hit{i}"] for i in range(4)]
    legacy = {"id": "old", "starts": [9], "actions": [
        {"id": "a", "character": "a", "action_type_id": "action.wait", "offset": 0.2}]}
    segments = [{"id": "loop", "starts": [1, 19.94], "steps": steps, "fps": 60}, legacy]
    args = {"request": {"segments": segments, "duration": 20}, "expected_revision": 1}
    before = call(worker, "candidate.read", scope=board)
    preview = call(worker, "candidate.arrange", {**args, "preview": True}, scope=board)
    assert not preview["writes"] and call(worker, "candidate.read", scope=board) == before
    saved = call(worker, "candidate.arrange", args, scope=board, op="timed")
    assert saved["spacing"] == preview["spacing"]
    assert saved["spacing"]["acceptance_effect"] == "none"
    late, first = saved["spacing"]["samples"]
    assert first["boundary"] == 9 and first["remaining"] == 7.933333
    assert late["remaining"] == -0.006667 and not saved["calculation_executed"]
    assert saved["counts"]["delta"]["actions"] == 9
    rows = call(worker, "candidate.read", scope=board)["plan"]["actions"]
    assert rows[0] == before["plan"]["actions"][0]
    assert [a["start"] for a in rows[1:]] == [
        1, 1.016667, 1.033333, 1.05, 9.2, 19.94, 19.956667, 19.973333, 19.99]
    assert rows[-1]["variant"] == "hit3" and rows[-1]["id"] == "loop.2.n3"
    stale = worker.dispatch(req("candidate.arrange", args, scope=board, op="stale"))
    assert not stale["ok"] and rows == call(worker, "candidate.read", scope=board)["plan"]["actions"]


@pytest.mark.parametrize(("fps", "gap"), [(None, 0.125), (60, 75), (384, 177), (177, 24)])
def test_steps_expand_like_explicit_offsets(fps, gap):
    n = 90
    steps = [[f"s{i}", "a", "action.wait", gap] for i in range(n)]
    segment = {"id": "part", "steps": steps, "starts": [0.111111, 200]}
    if fps:
        segment["fps"] = fps
    normalized, _ = _timed_segments([segment])
    rows = _actions({"actions": []}, normalized)
    assert len(rows) == 2*n
    for i, row in enumerate(rows):
        start = segment["starts"][i//n]
        assert abs(row["start"] - start - gap * (i % n) / (fps or 1)) <= 0.000000501
    assert _actions({"actions": []}, _timed_segments(normalized)[0]) == rows


def test_invalid_spacings_and_mixed_syntax_are_atomic(worker, board):
    step = ["q", "a", "action.wait", 2]
    good = {"id": "a", "starts": [0], "steps": [step]}
    bad = [{"fps": 60, "steps": [[*step[:3], gap]]} for gap in (-1, True, 0.5, 216001)]
    bad.extend({"fps": v} for v in (None, 0, 60.0, True, 1_000_001))
    bad.extend([{"steps": [step[:3]]}, {"steps": [[*step[:3], 0.0000001]]}, {"actions": []},
                {"starts": [0]*1001}, {"steps": []}, {"steps": [step, step]}, {"steps": [[*step, "", 1]]}])
    before = call(worker, "candidate.read", scope=board)
    for i, replacement in enumerate(bad):
        args = {"expected_revision": 1, "request": {"segments": [{**good, **replacement}]}}
        error = worker.dispatch(req("candidate.arrange", args, scope=board, op=f"bad-{i}"))
        assert not error["ok"], replacement
    assert call(worker, "candidate.read", scope=board) == before


def test_inventory_only_counts_current_report_and_labeled_sources():
    plan = {"kind": "genshin-plan", "manual_template": {"buffs": [
        {"extensions": {"owner": o, "source_id": s}} for o, s in
        (("a", "first"), ("a", "first"), ("b", "first"), ("b", None))]}}
    report = {"effect_requirements": [{"binding_id": key, "provider_character_id": "a",
                                      "owner": {"kind": "weapon"}} for key in "abcdefghij"],
              "missing_inputs": [{"binding_id": key, "code": "effect_pending"} for key in "aabcde?"] +
              [{"binding_id": "f", "code": "other"}]}
    original = deepcopy((plan, report))
    data = effect_inventory(plan, report)
    assert (plan, report) == original and data["acceptance_effect"] == "none"
    assert (data["effect_pending_rows"], data["pending_bindings"], data["unmapped_rows"]) == (7, 5, 1)
    assert data["samples"][0] == {"binding_id": "a", "provider": "a", "kind": "weapon"}
    assert len(data["samples"]) == 4 and data["omitted_bindings"] == 1
    assert data["manual_windows"] == 4 and data["identified_sources"] == 2 and data["unattributed_windows"] == 1
    assert data["providers"][0] == {"owner": "a", "sources": 1, "windows": 2}
    clean = effect_inventory({"kind": "genshin-plan"}, {**report, "missing_inputs": []})
    assert clean["pending_bindings"] == clean["manual_windows"] == 0 and not clean["samples"]
    assert not any(k in clean for k in ("failed", "warnings", "uncovered"))
    for broken in (None, {}, {"missing_inputs": [None]}, {"effect_requirements": "old"}):
        assert effect_inventory(plan, broken) is None
    assert effect_inventory({"kind": "whiteboard"}, report) is None


def cast_sample():
    data = sample()
    # The second window of the same source must not create a new source.
    data["plan"]["manual_template"]["buffs"].pop()
    data["plan"]["rotation_model"] = {"actions": [], "abilities": []}
    rotation = data["plan"]["rotation_model"]
    graph = data["result"]["damage_explanations"]
    graph["sources"] = {}
    data["result"]["hits"].pop()
    graph["events"].pop("h2")
    for i, hit in enumerate(data["result"]["hits"]):
        key, cast, ability = hit["id"], f"cast{i}", f"ability{i}"
        rotation["actions"].append({"id": cast, "ability_id": ability})
        rotation["abilities"].append({"id": ability, "character": "a", "action_type_id": "action.elemental_skill"})
        hit.update(character="a", count=1, damage_system="classic", expected=100-i, explanation_ref=key)
        graph["events"][key].update(character="a", t=i, source_ref=key,
                                     modifier_refs=["w11", "w31"] if i == 0 else ["w21"])
        graph["sources"][key] = {"ability_id": ability, "action_id": cast, "cycle": 0,
                                 "lineage_status": "execution_bound", "skill": "cast", "target_id": "enemy",
                                 "element": "anemo", "component_id": "wind", "variant_id": "tap",
                                 "character": "a", "damage_system": "classic"}
    return data


def test_casts_use_recorded_edges_not_duration_and_preserve_paging():
    data = cast_sample()
    before = deepcopy(data)
    pair = {}
    assert coverage_summary(data, comparison=pair) == coverage_summary(data)
    assert data == before and len(json_bytes(pair)) <= 1590
    assert pair["acceptance_effect"] == "none" and pair["later"]["only_here"] == []
    unique, = pair["earlier"]["only_here"]
    assert unique["owner"] == "b" and unique["source_id"] == "gear"
    assert "warning" not in pair and "loss" not in pair


@pytest.mark.parametrize(("area", "changes"), [
    ("source", {"lineage_status": "unknown"}), ("source", {"target_id": "other"}),
    ("source", {"character": "b"}), ("source", {"area_id": "different"}),
    ("source", {"cycle": 1}), ("source", {"component_id": "other"}), ("source", {"variant_id": "hold"}),
    ("source", {"variant_id": None}), ("source", {"effective_level": 12}),
    ("source", {"action_id": "cast0", "ability_id": "ability0"}),
    ("event", {"modifier_refs": ["w21", "w31"]}), ("event", {"event_id": "mismatch"}),
    ("event", {"outcome": {"origin": "fixed_override"}}), ("event", {"t": 2}),
    ("graph", {"status": "partial"}), ("hit", {"count": 2}), ("hit", {"result_weight": 0.5}),
    ("hit", {"explanation_ref": None}), ("graph", {"sources": None}),
])
def test_no_claim_from_incomparable_or_incomplete_hits(area, changes):
    data = cast_sample()
    graph = data["result"]["damage_explanations"]
    {"source": graph["sources"]["h1"], "event": graph["events"]["h1"], "graph": graph,
     "hit": data["result"]["hits"][1]}[area].update(changes)
    pair = {}
    assert coverage_summary(data, comparison=pair) == coverage_summary(data)
    assert not pair
