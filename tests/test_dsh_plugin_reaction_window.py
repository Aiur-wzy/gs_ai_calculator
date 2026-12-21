"""Reaction timing comes only from actual executed events. No authored energy."""
from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker.protocol import WorkerError
from genshin_app.dsh_plugin_worker.reaction_window import reaction_window


def _reaction(t, kind="melt", owner="a", target="one", **extra):
    return {"t": t, "cycle": 0, "type": "elemental_reaction", "reaction_type": kind,
            "status": "executed", "trigger_owner": owner, "target_id": target, **extra}


def _sample():
    return {"result": {"damage_report_window": {"start": 0, "end": 10.25, "status": "complete",
                                                "boundary": "inclusive_time"},
                       "mechanics_trace": [_reaction(.25), _reaction(.25, target="two"),
                                           _reaction(5.249999, "swirl", "b"),
                                           _reaction(5.25, "swirl", "b", commit_state="committed"),
                                           _reaction(7, cycle=1), _reaction(7, status="suppressed"),
                                           _reaction(8, commit_state="proposed"),
                                           _reaction(9, type="reaction_damage"),
                                           _reaction(10.25), _reaction(10.250001)]}}


Q = {"view": "reaction_window", "reaction_types": ["melt", "swirl"], "cooldown": 5}


def test_multiple_enemies_and_reaction_types_share_one_clock_across_pages():
    data = _sample()
    original = deepcopy(data)
    summary = reaction_window(data, {"view": "reaction_window"})
    assert summary["observed"] == {"melt": 3, "swirl": 2}
    assert summary["excluded"] == {"other_cycle_or_unexecuted": 2, "uncommitted": 1, "after_cutoff": 1}
    first = reaction_window(data, {**Q, "limit": 1})
    assert first["opportunities"] == 3 and first["matched"] == 5
    assert first["items"][0]["target_id"] == "one" and first["items"][0]["trace_index"] == 0
    second = reaction_window(data, {**Q, "offset": first["next_offset"]})
    assert [e["t"] for e in second["items"]] == [5.25, 10.25]
    assert second["next_offset"] is None and not second["game_facts_verified"]
    assert data == original


def test_filter_before_scheduling_and_distinguish_missing_types():
    data = _sample()
    result = reaction_window(data, {**Q, "ready_at": 1})
    assert [e["t"] for e in result["items"]] == [5.249999, 10.25]
    only = reaction_window(data, {**Q, "target_id": "two", "trigger_owner": "a"})
    assert only["matched"] == 1 and only["items"][0]["trace_index"] == 1
    empty = reaction_window(data, {**Q, "reaction_types": ["other"]})
    assert empty["not_observed"] == ["other"] and empty["opportunities"] == 0


@pytest.mark.parametrize("invalid", [{"cooldown": True}, {"cooldown": -5}, {"cooldown": 0},
                                     {"reaction_types": ["melt", "melt"]}, {"offset": 4},
                                     {"ready_at": .0000001}, {"limit": 41}, {"write_back": True}])
def test_bad_hypotheses_are_rejected(invalid):
    with pytest.raises(WorkerError):
        reaction_window(_sample(), {**Q, **invalid})


def test_pending_window_and_missing_evidence_cannot_look_like_zero_reactions():
    data = _sample()
    data["result"]["damage_report_window"]["status"] = "pending"
    with pytest.raises(WorkerError):
        reaction_window(data, Q)
    with pytest.raises(WorkerError):
        reaction_window({"result": {}}, Q)
