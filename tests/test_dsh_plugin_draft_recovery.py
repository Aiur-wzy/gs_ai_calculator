"""From a blank board, input errors and movement need no speculative repair."""
import pytest

from genshin_app.dsh_plugin_worker.authoring import apply_recipe
from genshin_app.dsh_plugin_worker.fill_inputs import _gaps
from genshin_app.dsh_plugin_worker.protocol import WorkerError


@pytest.mark.parametrize("params", [
    {"request": {}}, {"expected_revision": True, "request": {}},
    {"expected_revision": 2, "request": []}, {"expected_revision": 3, "request": {}, "preview": "yes"},
])
def test_invalid_arguments_rejected_before_any_workspace_or_replay(params):
    with pytest.raises(WorkerError) as caught:
        apply_recipe(None, "scope", "candidate.arrange", params, "receipt")
    assert caught.value.code == "invalid_request"
    assert caught.value.details["writes"] is False


def test_movement_only_dash_is_not_a_missing_hit_and_does_not_hide_other_gaps():
    dash = {"id": "move", "action_type_id": "action.dash"}
    abilities = [dash, {**dash, "id": "rule", "rules": ["attack"]},
                 {**dash, "id": "pay", "energy": {"required": 1}},
                 {"id": "attack", "action_type_id": "action.normal_attack"}]
    actions = [{"id": a["id"], "ability_id": a["id"]} for a in abilities]
    plan = {"rotation_model": {"actions": actions, "abilities": abilities, "characters": [], "events": []},
            "manual_template": {"characters": []}}
    gaps = list(_gaps(plan))
    assert [r["action_id"] for r in gaps if r["code"] == "check_hit_binding"] == ["rule", "pay", "attack"]
    assert any(r["code"] == "energy_spend_missing" and r["action_id"] == "pay" for r in gaps)
