"""Different source IDs can share one formula. Never infer game stacking rules."""
from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker.buff_coverage import coverage_summary
from genshin_app.dsh_plugin_worker.shared_effects import SharedEffects
from genshin_app.equipment.files import json_bytes
from tests.test_dsh_plugin_buff_coverage import query, sample


def setup_windows():
    value = sample()
    # Three windows from the same owner. Deliberately avoid any common ID stem.
    buffs = value["plan"]["manual_template"]["buffs"]
    for window, source in zip(buffs, ("frost", "独立", "sun", "wind", None), strict=True):
        window["extensions"]["source_id"] = source
        for effect in window["effects"]:
            effect.update(zone="stat_pct", stat="atk", value=0.2, applies_to={"mode": "all"})
    return value


def test_unknown_legacy_source_cannot_hide_mapped_evidence():
    value = setup_windows()
    value["plan"]["manual_template"]["buffs"][-1]["effects"][0].pop("id")
    report = query(value)
    assert report["unmapped_effects"] == 2
    assert report["matched_union_rows"] == 2
    assert report["shared_effects"]["union_rows"] == 1


def test_optional_witness_does_not_evict_a_regular_page(monkeypatch):
    from genshin_app.dsh_plugin_worker import buff_coverage
    value = setup_windows()
    first = query(value, limit=1)["items"][0]
    # Simulate the exact remaining budget of an unusually large first row.
    monkeypatch.setattr(buff_coverage, "_MAX_BYTES", len(json_bytes(first)) + 1)
    report = query(value)
    assert report["items"] == [first]
    assert report["next_offset"] == 1
    assert "shared_effects" not in report


def test_large_labels_do_not_leave_an_empty_first_summary():
    value = setup_windows()
    for buff in value["plan"]["manual_template"]["buffs"][:2]:
        buff["extensions"]["owner"] = "张"*512
        buff["extensions"]["source_id"] = buff["id"] + "大"*510
        buff["target"] = "组"*400
    report = coverage_summary(value)
    assert report["items"] == query(value, limit=1)["items"]
    assert report["next_offset"] == 1 and len(json_bytes(report)) <= 5600


def test_observation_is_not_an_instruction_to_merge_or_add_hits():
    value = setup_windows()
    before = deepcopy(value)
    output = query(value, limit=1)
    data = output["shared_effects"]
    assert output["multiple_window_groups"] == 0
    assert output["acceptance_effect"] == "none"
    assert (data["groups"], data["union_rows"]) == (1, 1)
    assert data["examples"] == [{"buff_indices": [0, 1], "hit_index": 1, "t": 1, "rows": 1}]
    assert "叠层" in data["scope"] and data == query(value, offset=2)["shared_effects"]
    assert value == before
    assert data == coverage_summary(value)["shared_effects"]
    for filters in ({"source_id": "独立"}, {"owner": "b"}, {"end": 0.99}, {"character": "a"},
                    {"damage_system": "classic"}, {"start": 2}):
        assert "shared_effects" not in query(value, **filters)


@pytest.mark.parametrize("field", ["different_amount", "scope", "target", "source", "rule", "broken",
                                   "extra_effect", "override", "unused", "empty", "zero", "different_owner"])
def test_no_inference_from_names_or_windows(field):
    value = setup_windows()
    a, b = value["plan"]["manual_template"]["buffs"][:2]
    a["extensions"]["source_id"] = "repeat_1"
    b["extensions"]["source_id"] = "repeat_2"
    event = value["result"]["damage_explanations"]["events"]["h1"]
    if field == "different_amount":
        b["effects"][0]["value"] += 0.001
    elif field == "scope":
        b["scope"] = "team"
    elif field == "target":
        b["target"] = "b"
    elif field == "source":
        b["extensions"]["source_id"] = "repeat_1"
        assert query(value)["multiple_window_groups"] == 1
    elif field == "rule":
        b["effects"][0]["applies_to"] = {"mode": "hits", "hit_ids": ["h1"]}
    elif field == "broken":
        b["effects"][0].pop("zone")
    elif field == "extra_effect":
        b["effects"].append(dict(b["effects"][0], id="new"))
    elif field == "override":
        event["outcome"]["origin"] = "fixed_override"
    elif field == "unused":
        event["modifier_refs"] = ["w11", "w11"]
    elif field == "different_owner":
        b["extensions"]["owner"] = "elsewhere"
    else:
        for w in (a, b):
            for effect in w["effects"]:
                effect["value"] = 0 if field == "zero" else None
    assert "shared_effects" not in query(value)


def test_many_identical_grants_counted_once_per_hit_without_pair_expansion():
    base = setup_windows()["plan"]["manual_template"]["buffs"][0]
    buffs, index, refs = [], {}, set()
    for i in range(400):
        w = dict(base, id=str(i), effects=[dict(base["effects"][0], value=1 + i // 20)])
        buffs.append(w)
        key = ("buff", w["id"], w["effects"][0]["id"])
        index[key] = ("a", str(i), "benefit.stat_pct.atk", "frontline", None)
        refs.add(key)
    hits = [{"id": "later", "t": 10}, {"id": "first", "t": 2}]
    check = SharedEffects(buffs, index, {hit["id"]: hit for hit in hits})
    for hit in hits:
        check.observe(hit["id"], refs, dict.fromkeys(refs))
    data = check.summary(hits)
    assert (data["groups"], data["union_rows"], len(data["examples"])) == (20, 2, 12)
    assert all(row["rows"] == 2 and row["hit_index"] == 1 for row in data["examples"])
    assert len(json_bytes(data)) < 1800
