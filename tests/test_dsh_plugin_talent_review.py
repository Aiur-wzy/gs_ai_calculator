"""Advisory action levels stay scoped to one snapshot, without inferring game effects."""
from contextlib import nullcontext
from copy import deepcopy
from types import SimpleNamespace

import pytest

from genshin_app.dsh_plugin_worker import talent_review as review


def payload():
    return {"equipment_inputs": {"a": {"character_ref": {"db_character_id": 123, "skill_depot_id": 44,
                                                         "version_line": "beta"},
                                       "progression": {"constellation": 1, "talent_base_levels": {"skill": 8}}}},
            "rotation_model": {"abilities": [
                {"action_type_id": "action.elemental_skill", "character": "a", "effective_level": 8},
                {"action_type_id": "action.elemental_skill", "character": "a", "effective_level": 11},
                {"action_type_id": "action.switch", "character": "a", "effective_level": 10},
                {"action_type_id": "action.elemental_skill", "character": "a"}]}}


@pytest.mark.parametrize("immutable", [True, False])
def test_level_projection_uses_real_slot_and_only_caches_immutable_facts(monkeypatch, immutable):
    jobs = SimpleNamespace(immutable_database=immutable, database="fixture", static_talent_levels={})
    calls = []

    def lookup(db, **params):
        assert db == jobs.database and params["skill_depot_id"] == 44 and params["version_line"] == "beta"
        assert params["character_id"] == 123 and params["slot"] == "skill"
        calls.append(params)
        level = params["base_level"] + (3 if params["constellation"] == 4 else 0)
        return {"status": "ready", "level": {"effective_level": level}, "selection": {"skill_id": 48}}

    monkeypatch.setattr(review, "equipment_read_session", nullcontext)
    monkeypatch.setattr(review, "get_runtime_talent_level", lookup)
    plan = payload()
    original = deepcopy(plan)
    evidence = review.talent_review(plan, jobs)
    assert evidence["different_abilities"] == 1 and evidence["acceptance_effect"] == "none"
    assert evidence["items"][0]["declared"] == {"8": 1, "11": 1}
    assert plan == original
    plan["rotation_model"]["abilities"][1]["effective_level"] = 8
    assert review.talent_review(plan, jobs)["different_abilities"] == 0
    assert len(calls) == (1 if immutable else 2)
    plan["equipment_inputs"]["a"]["progression"]["constellation"] = 4
    assert review.talent_review(plan, jobs)["different_abilities"] == 2
    assert calls[-1]["constellation"] == 4
    del plan["equipment_inputs"]["a"]["progression"]["constellation"]
    assert review.talent_review(plan, jobs) is None


def test_levels_with_incomplete_or_unavailable_source_never_confirm_or_block(monkeypatch):
    jobs = SimpleNamespace(immutable_database=True, database="fixture", static_talent_levels={})
    monkeypatch.setattr(review, "equipment_read_session", nullcontext)
    monkeypatch.setattr(review, "get_runtime_talent_level", lambda db, **spec:
                        {"status": "pending", "level": {"candidate_effective_level": 11}})
    pending = review.talent_review(payload(), jobs)
    assert pending["unresolved_slots"] == 1 and "table_level" not in pending["items"][0]
    assert pending["different_abilities"] == 0
    jobs.static_talent_levels.clear()

    def unavailable(_db):
        raise OSError("unavailable")

    monkeypatch.setattr(review, "equipment_read_session", unavailable)
    assert review.talent_review(payload(), jobs) == {"status": "unavailable", "acceptance_effect": "none"}


def test_pending_levels_show_only_matching_ranks_and_bound_undeclared_abilities(monkeypatch):
    from genshin_app.dsh_plugin_worker.review_checks import summarize

    jobs = SimpleNamespace(immutable_database=False, database="fixture", static_talent_levels={})
    plan = payload()
    abilities = plan["rotation_model"]["abilities"]
    abilities.pop(0)
    abilities[-1]["id"] = "bound"
    abilities.append({**abilities[-1], "id": "no_attack"})
    plan["rotation_model"]["actions"] = [
        {"id": "e", "ability_id": "bound"}, {"id": "extra", "ability_id": "bound"},
        {"id": "prep", "ability_id": "no_attack"}]
    plan["mechanics_model"] = {"hit_patterns": [{"action_id": "e"}, {"action_id": "extra"}],
                               "special_reaction_events": [{"action_id": "prep", "kind": "counter"}]}
    selection = {"character_id": 123, "slot": "skill", "skill_id": 48, "constellation": 1}
    source = {"selection": selection, "status": "pending", "level": {"candidate_effective_level": 11},
              "contributions": [{"rank": 1, "matches_selected_group": True},
                                {"rank": 1, "matches_selected_group": True},
                                {"rank": 2, "matches_selected_group": True},
                                {"rank": 5, "matches_selected_group": False}]}
    monkeypatch.setattr(review, "equipment_read_session", nullcontext)
    monkeypatch.setattr(review, "get_runtime_talent_level", lambda *args, **kwargs: source)
    levels = review.talent_review(plan, jobs)
    slot = levels["items"][0]
    assert slot["level_ranks"] == [1] and slot["candidate_level"] == 11
    assert slot["status"] == "pending" and "table_level" not in slot
    assert levels["pending_level_slots"] == levels["undeclared_abilities"] == 1
    assert levels["different_abilities"] == 0
    assert summarize(levels, {})["counts"] == {"pending_slots": 1, "undeclared_levels": 1}
    abilities.pop(0)
    assert review.talent_review(plan, jobs)["pending_level_slots"] == 1
    selection["character_id"] = 7
    assert "candidate_level" not in review.talent_review(plan, jobs)["items"][0]
    selection["character_id"] = 123
    source["contributions"] = [{"rank": 1, "matches_selected_group": False}]
    assert "level_ranks" not in review.talent_review(plan, jobs)["items"][0]
    del plan["mechanics_model"]["hit_patterns"]
    levels = review.talent_review(plan, jobs)
    assert levels["undeclared_abilities"] == levels["pending_level_slots"] == 0
    assert summarize(levels, {})["counts"] == {}
