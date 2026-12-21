"""Trigger sources must agree with the shared catalog. Hit timing remains advisory."""
from contextlib import closing
from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker import weapon_triggers as triggers
from genshin_app.dsh_plugin_worker.energy_hits import energy_hit_timing
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from genshin_app.dsh_plugin_worker.service import Worker
from genshin_app.equipment.reviewed_effects import RESOURCE_WEAPONS, SNAPSHOT
from tests.test_dsh_plugin_worker import bind, call


def _gear(wid, rank):
    return {"character_ref": {"version_line": "release"},
            "weapon": {"weapon_id": wid, "refinement": rank}}


def _sample():
    rule = {"version_line": "release", "refinement": 2, "param_list": [0.7, 10.5],
            "source_refs": [{"upstream_commit": SNAPSHOT}], "open_config": RESOURCE_WEAPONS[14401]}
    data = {"data_version": {"version_line": "release", "upstream_commit": SNAPSHOT},
            "effects": [{"refinements": [rule]}]}
    return {"version_line": "release", "items": [{"entity_type": "weapon", "status": "ok", "id": 14401,
                                                   "data": data}]}


@pytest.mark.parametrize("fault", ["unknown_commit", "mixed", "other_ref", "missing", "duplicate", "config",
                                    "wrong_rank", "rating", "nan", "ambiguous", "missing_db", "pin", "line"])
def test_do_not_supply_unsupported_terms(fault, monkeypatch):
    raw = _sample()
    gear = _gear(14401, 2)
    data = raw["items"][0]["data"]
    rows = data["effects"][0]["refinements"]
    rule = rows[0]
    if fault == "unknown_commit":
        rule["source_refs"][0]["upstream_commit"] = data["data_version"]["upstream_commit"] = "unchecked"
    elif fault == "mixed":
        rule["source_refs"].append({"upstream_commit": "unchecked"})
    elif fault == "other_ref":
        gear["weapon"]["entity_ref"] = {"kind": "database", "entity_type": "weapon", "database_id": 15401}
    elif fault == "missing":
        rows.clear()
    elif fault == "duplicate":
        rows.append(rule.copy())
    elif fault == "config":
        rule["open_config"] = RESOURCE_WEAPONS[14403]
    elif fault == "wrong_rank":
        gear["weapon"]["refinement"] = 1
    elif fault == "rating":
        gear["weapon"]["refinement"] = True
    elif fault == "nan":
        rule["param_list"][1] = float("nan")
    elif fault == "ambiguous":
        gear["weapon"]["weapon_id"] = None
    elif fault == "line":
        raw["version_line"] = "beta"
    elif fault == "pin":
        gear["data_version"] = {"upstream_commit": "prior"}

    def read(*args):
        if fault == "missing_db":
            raise OSError()
        return raw

    monkeypatch.setattr(triggers, "query_context", read)
    plan = {"equipment_inputs": {"a": gear}}
    before = deepcopy(plan)
    assert triggers.weapon_trigger_review(plan, "a") is None and plan == before


def test_real_equipment_queries_share_weapon_but_separate_rank_and_family(accepted_source_database):
    if not accepted_source_database.is_file():
        pytest.skip("requires local release database")
    plan = {"equipment_inputs": {"a": _gear(15401, 1), "b": _gear(15401, 5), "c": _gear(12403, 2),
                                 "d": _gear(11509, 1)}}
    result = triggers.weapon_trigger_review(plan, accepted_source_database)
    assert result["acceptance_effect"] == "none"
    terms = {r["actor"]: r for r in result["items"]}
    assert set(terms) == {"a", "b", "c"}
    assert terms["a"]["success_cooldown"] == 12 and terms["b"]["success_cooldown"] == 6
    assert terms["a"]["chance_on_eligible_hit"] == pytest.approx(.6)
    assert terms["b"]["critical_outcome"] == "critical" and terms["b"]["count"] == 3
    assert terms["c"]["damage_type_id"] == "damage.elemental_skill" and "count" not in terms["c"]


def test_real_board_receipt_only_returns_matching_trigger(accepted_source_database, tmp_path):
    if not accepted_source_database.is_file():
        pytest.skip("requires local release database")
    with closing(Worker(accepted_source_database, tmp_path / "domain", immutable_database=True)) as service:
        scope = bind(service)
        call(service, "candidate.change", {"action": "new_board", "expected_revision": 0}, scope=scope, op="start")
        team = [{"actor_id": "a", "db_character_id": 10000002,
                 "weapon": {"weapon_id": 11403, "level": 90, "ascension": 6, "refinement": 3}}]
        args = {"expected_revision": 1, "request": {"team": team, "duration": 40}}
        preview = call(service, "candidate.arrange", {**args, "preview": True}, scope=scope)
        result = call(service, "candidate.arrange", args, scope=scope, op="add")
        assert preview["weapon_trigger_review"] == result["weapon_trigger_review"]
        item, = result["weapon_trigger_review"]["items"]
        assert (item["actor"], item["owner_presence"], item["success_cooldown"]) == ("a", "frontline", 22)
        assert "weapon_trigger_review" not in call(service, "candidate.read", {}, scope=scope)["plan"]


def sample():
    team = [{"id": "a"}, {"id": "b"}]
    hits, events = [], []
    for n, time in enumerate((.1, .1, .15, .2, .3, .4, .5, .6, .7)):
        hits.append({"t": time, "id": str(n), "expected": 10, "character": "a", "damage_type_ids": ["skill"]})
        events.append({"t": time, "id": str(n), "status": "passed", "type": "mechanics_hit",
                       "source_cycle": 0, "frontline": "a"})
    events[2]["frontline"] = "b"
    events[3]["source_cycle"] = 1
    events.append(events[5].copy())
    hits[7]["expected"] = 0
    hits[8]["damage_type_ids"] = ["normal"]
    return {"plan": {"rotation_model": {"characters": team}},
            "result": {"hits": hits, "rotation_check": {"event_log": events}}}


QUERY = {"view": "energy_hit_timing", "event_type": "energy_spawn", "action_owner": "b",
         "trigger_character": "a", "damage_type_id": "skill", "limit": 2}


def test_trigger_time_filters_by_owner_identity_and_frontline_without_claiming_a_proc():
    data = sample()
    before = deepcopy(data)
    assert "frontline" not in energy_hit_timing(data, QUERY)
    query = {**QUERY, "frontline_cooldown": .2}
    result = energy_hit_timing(data, query)
    assert result["events"] == 0
    slots = result["frontline"]
    assert (slots["off_field_rows"], slots["unmatched_rows"]) == (1, 2)
    assert (slots["frontline_times"], slots["max_separated_times"]) == (3, 3)
    assert slots["earliest"] == [{"t": .1, "hit_index": 0, "rows": 2}, {"t": .3, "hit_index": 4, "rows": 1}]
    page = energy_hit_timing(data, {**query, "frontline_offset": slots["next_frontline_offset"]})["frontline"]
    assert page["next_frontline_offset"] is None and page["earliest"][0]["t"] == .5
    assert energy_hit_timing(data, {**query, "frontline_cooldown": .21})["frontline"]["max_separated_times"] == 2
    assert data == before


@pytest.mark.parametrize("extra", [{"frontline_cooldown": x} for x in (True, -1, 0, None, float("inf"))]
                         + [{"frontline_offset": 1}, {"frontline_offset": True, "frontline_cooldown": 1}])
def test_trigger_window_rejects_invalid_filters(extra):
    with pytest.raises(WorkerError):
        energy_hit_timing(sample(), {**QUERY, **extra})
