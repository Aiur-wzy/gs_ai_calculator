import copy
from unittest.mock import patch

from genshin_app.dsh_plugin_worker import review_checks
from genshin_app.dsh_plugin_worker.equipment_sources import equipment_source_review
from genshin_app.dsh_plugin_worker.prototype_fields import declaration_summary


def _plan(*labels):
    items = {"a": {"weapon": {"weapon_id": 12}, "artifact_sets": [{"set_id": 33}, {"set_id": 42}]},
             "b": {"weapon": {"weapon_id": 39}, "artifact_sets": [{"set_id": 19}]}}
    return {"equipment_inputs": items, "manual_template": {"buffs": [
        {"target": "b", "extensions": {"owner": "a", "source_id": label}} for label in labels]}}


def test_compare_owner_not_beneficiary_or_any_equipped_item_in_party():
    plan = _plan("weapon.12.team", "artifact.42.team", "set:33:2:party", "artifact_set.19.bonus",
                 "weapon:39:passive", "artifact_set.19.bonus")
    before = copy.deepcopy(plan)
    review = declaration_summary(plan)["equipment_sources"]
    assert review["acceptance_effect"] == "none"
    assert review["compared_groups"] == 5 and review["conflicting_groups"] == 2
    assert review["samples"] == [
        {"path": "/manual_template/buffs/3/extensions", "entity_type": "artifact_set",
         "label_id": 19, "equipped_ids": [33, 42]},
        {"path": "/manual_template/buffs/4/extensions", "entity_type": "weapon",
         "label_id": 39, "equipped_ids": [12]}]
    with patch.object(review_checks, "talent_review", return_value={}):
        result = review_checks.current_checks(None, plan, {})
    assert result["counts"]["equipment_source_conflicts"] == 2
    assert plan == before


def test_free_labels_ambiguous_custom_or_missing_equipment_are_not_proof():
    plan = _plan("test.weapon.9", "weapon.12", "weapon.01", "artifact.19x", "artifact.bad",
                 "weapon:12:team", "set:42:2", "passive.3.foo", "artifact.-42", 7, None)
    assert "equipment_sources" not in declaration_summary(plan)
    plan = _plan("artifact.19", "weapon.39")
    a = plan["equipment_inputs"]["a"]
    a["weapon"]["entity_ref"] = {"kind": "custom"}
    a["artifact_sets"][0]["set_id"] = True
    assert equipment_source_review(plan) is None
    del plan["equipment_inputs"]["a"]
    assert equipment_source_review(plan) is None
    assert equipment_source_review({"manual_template": {}}) is None


def test_source_samples_are_bounded_and_exclude_arbitrary_text():
    plan = _plan(*(f"weapon.999.untrusted_{i}" for i in range(18)))
    info = equipment_source_review(plan)
    assert info["conflicting_groups"] == 18
    assert len(info["samples"]) == 8
    assert "untrusted" not in str(info)
