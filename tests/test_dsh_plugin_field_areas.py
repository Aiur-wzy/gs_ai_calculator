from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker.field_areas import (
    correct_field_area,
    field_area_review,
)
from genshin_app.dsh_plugin_worker.protocol import WorkerError


def _input():
    return {"elemental_model": {"target": {"id": "enemy"}},
            "special_reaction_model": {"replacements": {"stellar_superconduct": {"enabled": True, "mechanics": {}}}},
            "hit_events": [{"application": {"target_id": "enemy", "landed": True, "area_id": "west"}}],
            "special_reaction_events": [
                {"kind": "direct_stellar_damage", "target_id": "enemy", "area_id": "east",
                 "ability_profile": {"parameters": {"reaction_type": "stellar_superconduct"}}}]}


@pytest.mark.parametrize("case", ("matched", "swirl", "lunar", "multi", "miss", "absent"))
def test_no_false_approval_or_alert(case):
    model = _input()
    hit = model["special_reaction_events"][0]
    if case == "matched":
        hit["area_id"] = "west"
    elif case == "swirl":
        hit["ability_profile"]["parameters"]["reaction_type"] = "stellar_swirl"
    elif case == "lunar":
        hit["kind"] = "direct_lunar_damage"
    elif case == "multi":
        model["target_scene"] = {}
    elif case == "miss":
        model["hit_events"][0]["application"]["landed"] = False
    else:
        model.pop("hit_events")
    assert field_area_review(model) is None


@pytest.mark.parametrize("case", ("debit", "trigger", "periodic", "mixed", "targets", "rules", "new_id"))
def test_ambiguous_or_linked_entries_never_get_a_bulk_edit(case):
    model = _input()
    spec = field_area_review(model)["field_area_correction"]
    hit = model["special_reaction_events"][0]
    if case == "debit":
        hit["resource_consumption"] = {"event_id": "fee"}
    elif case == "trigger":
        hit["resource_trigger"] = {"event_id": "bonus"}
    elif case == "periodic":
        config = model["special_reaction_model"]["replacements"]["stellar_superconduct"]["mechanics"]
        config["periodic_resource"] = {"area_id": "east"}
    elif case == "mixed":
        model["hit_patterns"] = [{"application": {"target_id": "enemy", "landed": True}}]
    elif case == "targets":
        model["hit_events"][0]["application"]["target_id"] = "other"
    elif case == "rules":
        model["rules"] = [{"id": "other"}]
    else:
        hit["area_id"] = "north"
    report = field_area_review(model)
    assert report["code"] == "stellar_area_mismatch"
    if case != "new_id":
        assert "field_area_correction" not in report
    before = deepcopy(model)
    with pytest.raises(WorkerError, match="请刷新"):
        correct_field_area({"mechanics_model": model}, {"source": "q", "field_area_correction": spec})
    assert model == before


def test_group_counts_bound_output_even_for_many_distinct_areas():
    model = _input()
    hit, = model["special_reaction_events"]
    model["special_reaction_events"] = [{**hit, "area_id": "x" * 1024 + str(i)} for i in range(50)]
    report = field_area_review(model)
    assert report["direct_count"] == report["group_count"] == 50 and len(report["groups"]) == 4
    assert report["groups"][0]["area_id"] is None and "x" * 32 not in str(report)
