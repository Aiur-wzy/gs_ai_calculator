"""Finite whiteboard arrangements reuse the private App editor and handoff."""
import copy
from contextlib import closing

import pytest

from genshin_app.dsh_plugin_worker.service import Worker
from genshin_app.equipment.files import json_bytes
from genshin_app.whiteboard import default_panel, new_whiteboard
from genshin_db import queries
from tests.test_dsh_plugin_worker import bind, call, req
from tests.test_dsh_plugin_worker import worker as worker  # noqa: PLC0414

SKILL = {"id": "e", "character": "a", "action_type_id": "action.elemental_skill", "offset": 0}
SEGMENT = {"id": "loop", "starts": [0, 20], "actions": [SKILL,
           {"id": "to-b", "character": "b", "action_type_id": "action.switch", "offset": 1},
           {"id": "q", "character": "b", "action_type_id": "action.elemental_burst", "offset": 2},
           {"id": "to-a", "character": "a", "action_type_id": "action.switch", "offset": 3}]}
TEAM = [{"actor_id": "a", "db_character_id": 10000002, "constellation": 1,
         "weapon": {"weapon_id": 11509, "level": 90, "ascension": 6, "refinement": 2},
         "artifact_sets": [{"set_id": 15007, "count": 4}], "talent_base_levels": {"skill": 10}},
        {"actor_id": "b", "db_character_id": 10000003}]


@pytest.fixture
def board(worker, monkeypatch):
    monkeypatch.setattr(queries, "get_meta", lambda *_: {"version_lines": ["release"], "datasets": {}})
    scope = bind(worker)
    document = new_whiteboard()
    document["team"] = [{"id": "a", "db_character_id": 10000002, "name": "神里绫华", "level": 90,
                         "constellation": 0, "weapon": None, "artifact_sets": [], "panel": default_panel(), "notes": ""}]
    document["actions"] = [{"id": "original", "character": "a", "action_type_id": "action.wait",
                            "label": "保留旧动作", "start": 0.3, "variant": "", "notes": "旧意图"}]
    call(worker, "candidate.edit", {"expected_revision": 0, "plan": document}, scope=scope, op="start")
    return scope


def test_action_edges_include_prior_work_ignore_wait_and_use_stable_tie_order():
    from genshin_app.dsh_plugin_worker.arrangement import _actions, _edges
    expanded = _actions({"actions": []}, [{**SEGMENT, "starts": [0, 20, 40, 60]}])
    a, switch, b = expanded[:3]
    wait = {**a, "action_type_id": "action.wait"}
    assert _edges([wait, switch]) is None
    tied = [{**b, "start": 0}, a]
    assert [s["id"] for s in _edges(tied)["samples"]] == [b["id"], a["id"]]
    rows = [wait, *expanded[4:], *expanded[:4]]
    original = copy.deepcopy(rows)
    edges = _edges(rows)
    assert edges["total"] == 8 and edges["omitted_middle"] == 2
    assert [r["id"] for r in edges["samples"]] == [
        "loop.1.e", "loop.1.q", "loop.2.e", "loop.3.q", "loop.4.e", "loop.4.q"]
    assert rows == original


def test_switch_review_detects_expanded_boundaries_without_changing_inputs():
    from genshin_app.dsh_plugin_worker.arrangement import _actions, _switch_review
    segment = copy.deepcopy(SEGMENT)
    segment["starts"] = list(range(0, 220, 20))
    switch = segment["actions"].pop()
    whiteboard = {"actions": []}
    expanded = _actions(whiteboard, [segment])
    original = copy.deepcopy(expanded)
    result = _switch_review(expanded)
    assert result["missing"] == 10 and result["omitted"] == 2 and not result["same_destination"]
    assert result["samples"][0]["previous"] == "loop.1.q" and result["samples"][0]["action"] == "loop.2.e"
    assert expanded == original
    extra = _actions({"actions": expanded}, [{"id": "back", "starts": segment["starts"][:-1], "actions": [switch]}])
    joined = sorted([*expanded, *extra], key=lambda x: x["start"])
    assert _switch_review(joined) is None
    assert _switch_review([joined[1], joined[1]])["same_destination"] == 1
    assert _switch_review([joined[1], joined[2]]) is None


def test_real_team_repeated_actions_prepare_and_explicit_native_event(tmp_path, accepted_source_database):
    if not accepted_source_database.is_file():
        pytest.skip("local release database not available")
    with closing(Worker(accepted_source_database, tmp_path / "domain", immutable_database=True)) as service:
        scope = bind(service)
        call(service, "candidate.change", {"action": "new_board", "expected_revision": 0}, scope=scope, op="start")
        args = {"expected_revision": 1, "request": {"duration": 40, "team": TEAM, "segments": [SEGMENT]}}
        original = copy.deepcopy(args)
        preview = call(service, "candidate.arrange", {**args, "preview": True}, scope=scope)
        assert preview["revision"] == 1 and not preview["writes"] and preview["edit_status"] == "preview"
        assert preview["counts"]["after"] == {"team": 2, "actions": 8}
        assert not call(service, "candidate.read", scope=scope)["plan"]["team"]
        receipt = call(service, "candidate.arrange", args, scope=scope, op="add")
        assert receipt["revision"] == 2 and receipt["writes"] and args == original
        assert receipt["talent_review"] == preview["talent_review"]
        assert receipt["talent_review"]["items"][0]["base"] == 10
        assert receipt["talent_review"]["items"][0]["slot"] == "skill"
        assert receipt["expanded_actions"] == preview["expanded_actions"]
        assert receipt["action_edges"] == preview["action_edges"]
        assert [row["id"] for row in receipt["action_edges"]["samples"]] == [
            "loop.1.e", "loop.1.q", "loop.2.e", "loop.2.q"]
        assert receipt["gaps"][-1]["code"] == "agent_model_required"
        assert call(service, "candidate.arrange", args, scope=scope, op="add") == receipt
        assert len(call(service, "candidate.history", scope=scope)["items"]) == 1
        document = call(service, "candidate.read", scope=scope)["plan"]
        assert document["team"][0]["name"] == "神里绫华" and document["team"][0]["weapon"]["name"] == "雾切之回光"
        assert document["team"][0]["artifact_sets"][0]["name"] == "昔日宗室之仪"
        assert document["team"][0]["panel"]["atk"] is None
        assert document["team"][1]["constellation"] == 0 and document["team"][1]["level"] == 90
        assert [row["start"] for row in document["actions"]] == [0, 1, 2, 3, 20, 21, 22, 23]
        assert [row["id"] for row in document["actions"]][4:] == ["loop.2.e", "loop.2.to-b", "loop.2.q", "loop.2.to-a"]
        prepared = call(service, "candidate.change", {"action": "prepare", "expected_revision": 2}, scope=scope, op="p")
        assert prepared["revision"] == 3
        progress = call(service, "candidate.progress", scope=scope)
        assert progress["input"]["characters"][0]["refinement"] == 2
        assert progress["input"]["action_count"] == 8 and progress["execution"] is None
        native = call(service, "candidate.read", scope=scope)["plan"]
        assert native["plan_version"] == 3 and native["extensions"]["whiteboard_handoff"]["board"] == document
        actions = native["rotation_model"]["actions"]
        assert actions[5]["switch_to"] == "b" and actions[6]["ability_id"] == "wb.ability.loop.2.q"
        assert all(row["repeat"] == {"mode": "once"} and row["status"] == "pending" for row in actions)
        assert not native["rotation_model"]["events"] and not native["manual_template"]["hits"]
        assert native["equipment_inputs"]["a"]["progression"]["talent_base_levels"] == {"skill": 10}
        invalid = service.dispatch(req("candidate.arrange", {**args, "expected_revision": 3}, scope=scope, op="native"))
        assert invalid["error"]["code"] == "not_whiteboard"
        event = {"id": "test.q", "type": "energy_spend", "t": 22, "order": 7, "action_id": "loop.2.q",
                 "character": "b", "required": 60, "amount": 60, "repeat": {"mode": "once"},
                 "status": "assumed", "source": "工程样例，仅验证一条显式关联，不核实数值"}
        author = {"expected_revision": 3, "request": {"version": 1, "kind": "mechanics_fragment",
                  "request_id": "one", "payload": {"rotation_events": [event]}}}
        result = call(service, "candidate.author", author, scope=scope, op="event")
        assert result["revision"] == 4 and result["counts"]["delta"]["resource_events"] == 1
        after = call(service, "candidate.read", scope=scope)["plan"]
        assert after["rotation_model"]["events"] == [event] and after["rotation_model"]["actions"] == actions
        assert call(service, "candidate.progress", scope=scope)["execution"] is None
        check = call(service, "candidate.preflight", scope=scope)
        assert check["talent_review"] == receipt["talent_review"]


def test_interleave_existing_actions_microseconds_and_bounded_output(worker, board):
    before = call(worker, "candidate.read", scope=board)["plan"]
    segment = {"id": "more", "starts": [0.1, *range(1, 351)], "actions": [{**SKILL, "offset": 0.2}]}
    args = {"expected_revision": 1, "request": {"duration": 360, "segments": [segment]}}
    receipt = call(worker, "candidate.arrange", args, scope=board, op="long")
    assert receipt["counts"]["delta"] == {"team": 0, "actions": 351}
    assert len(receipt["expanded_actions"]) == 16 and receipt["expanded_actions_omitted"] == 335
    assert len(json_bytes(receipt)) < 8192
    after = call(worker, "candidate.read", scope=board)["plan"]
    assert after["actions"][0] == before["actions"][0] and before["team"] == after["team"]
    assert after["actions"][1]["id"] == "more.1.e" and after["actions"][1]["start"] == 0.3
    assert after["actions"][-1]["id"] == "more.351.e"
    again = worker.dispatch(req("candidate.arrange", {**args, "expected_revision": 2}, scope=board, op="duplicate"))
    assert again["error"]["code"] == "invalid_whiteboard"
    assert call(worker, "candidate.read", scope=board)["plan"] == after


def test_shared_actions_are_optional_selectors_against_the_actual_expansion(worker, board):
    from genshin_app.dsh_plugin_worker.fill_inputs import _index, _select

    rows = [{"id": "first", "starts": [0], "actions": [SKILL]},
            {"id": "loop", "starts": [5, 10], "actions": [{**SKILL, "offset": 0.7}]},
            {"id": "last", "starts": [15], "actions": [{**SKILL, "variant": "hold"}]}]
    args = {"expected_revision": 1, "request": {"duration": 20, "segments": rows}}
    preview = call(worker, "candidate.arrange", {**args, "preview": True}, scope=board)
    assert not preview["writes"] and len(call(worker, "candidate.read", scope=board)["plan"]["actions"]) == 1
    receipt = call(worker, "candidate.arrange", args, scope=board, op="segments")
    assert preview["shared_actions"] == receipt["shared_actions"]
    assert receipt["shared_actions"]["authority"] == "suggestion_only"
    item, = receipt["shared_actions"]["items"]
    actions = call(worker, "candidate.read", scope=board)["plan"]["actions"]
    selected = _select(_index(actions, "/actions"), item["select"])
    assert item["expected_rows"] == len(selected) == 3
    assert [row["id"] for row, _ in selected] == ["first.1.e", "loop.1.e", "loop.2.e"]
    assert len(actions) == 5 and receipt["counts"]["delta"]["actions"] == 4


def test_shared_actions_skip_ambiguous_prefixes_switches_and_altered_intent():
    from genshin_app.dsh_plugin_worker.arrangement import _shared

    first = {"id": "first", "starts": [0], "actions": [SKILL]}
    other = {**first, "id": "loop"}
    assert _shared([first, other], [{"id": "first.4.e"}]) is None
    assert _shared([first, other, {**first, "id": "first.2.x"}], []) is None
    for change in ({"character": "b"}, {"notes": "other"}, {"label": "other"}, {"variant": "hold"}):
        assert _shared([first, {**other, "actions": [{**SKILL, **change}]}], []) is None
    assert _shared([{**row, "actions": [SEGMENT["actions"][1]]} for row in (first, other)], []) is None


def test_invalid_expansion_or_event_never_changes_board(worker, board):
    before = call(worker, "candidate.read", scope=board)
    for segment in (
        {"starts": [20]}, {"starts": [0, 0]}, {"starts": [0, True]}, {"starts": [0.0000001]},
        {"starts": list(range(1000))}, {"actions": [SKILL, SKILL]},
        {"actions": [{**SKILL, "character": "missing"}]}, {"actions": [{**SKILL, "events": []}]},
        {"actions": [{**SKILL, "approval": "confirmed"}]}, {"actions": [{**SKILL, "offset": -1}]},
    ):
        value = {"id": "loop", "starts": [0], "actions": [SKILL], **segment}
        args = {"expected_revision": 1, "request": {"segments": [value]}}
        rejected = worker.dispatch(req("candidate.arrange", args, scope=board, op="invalid"))
        assert rejected["error"]["code"] in {"invalid_request", "invalid_whiteboard", "invalid_arrangement"}
    assert call(worker, "candidate.read", scope=board) == before
    assert call(worker, "candidate.history", scope=board)["items"] == []


def test_late_failure_disposes_earlier_private_team_edits(worker, board, monkeypatch):
    from genshin_app.agent_chat import board_candidate
    monkeypatch.setattr(queries, "get_character_detail", lambda *_a, **_kw: {"character": {"name": "测试"}})
    monkeypatch.setattr(board_candidate, "character_panel_basis", lambda *_a, **_kw: {"panel_base": {}})
    before = call(worker, "candidate.read", scope=board)
    args = {"expected_revision": 1, "request": {
        "team": [TEAM[1]], "segments": [{"id": "bad", "starts": [20], "actions": [SKILL]}]}}
    rejected = worker.dispatch(req("candidate.arrange", args, scope=board, op="invalid"))
    assert rejected["error"]["code"] == "invalid_whiteboard" and rejected["error"]["details"]["path"] == "actions[1]"
    assert call(worker, "candidate.read", scope=board) == before
    with worker.jobs.connection() as db:
        assert not db.execute("SELECT 1 FROM domain_revisions").fetchone()
