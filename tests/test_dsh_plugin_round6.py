"""Context and revision evidence must stay advisory, versioned and owner scoped."""

import json
import sqlite3
from contextlib import closing
from copy import deepcopy
from types import SimpleNamespace

import pytest

from genshin_app.dsh_plugin_worker import mechanic_review as mr
from genshin_app.dsh_plugin_worker import revision_review as rr
from genshin_app.dsh_plugin_worker.energy_sources import energy_sources
from genshin_app.dsh_plugin_worker.protocol import WorkerError


def team(elements=("cryo", "electro", "cryo", "electro")):
    return [
        {
            "id": key,
            "element": e,
            "version_line": "release",
            "db_character_id": i,
            "constellation": 0,
        }
        for i, (key, e) in enumerate(zip("abcd", elements, strict=True), 1)
    ]


def event(key, t, kind="action", **kw):
    return dict(id=key, t=t, type=kind, cycle=0, status="passed", **kw)


def test_no_guess_from_name_missing_form_or_wrong_rotation():
    actors = team()
    assert (
        mr.db_element({"element": "雷", "skill_depot_id": 2}, {"skill_depot_id": 1})
        is None
    )
    assert mr.db_element({"element": "风"}, {}, board_element="cryo") is None
    assert mr.db_element({"element": "冰"}, {}) == "cryo"
    assert mr.formation(actors[:3], {}) is None
    assert mr.formation([*actors[:3], actors[1]], {}) is None
    assert set(mr.formation(actors, {})["check"]) == {"cryo", "electro"}
    assert list(
        mr.formation(team(("anemo", "hydro", "pyro", "cryo")), {})["check"]
    ) == ["distinct"]
    plan = {
        "rotation_model": {
            "characters": [{"id": x["id"], "element": x["element"]} for x in actors]
        }
    }
    assert mr.formation(actors, plan)
    plan["rotation_model"]["characters"][0]["element"] = "anemo"
    assert mr.formation(actors, plan) is None
    actors[0]["version_line"] = "beta"
    assert mr.formation(actors, {}) is None


def test_before_only_linked_samples_accept_repeated_lookups_but_not_disagreement():
    hit = {"id": "h", "t": 4}
    record = {
        "event_id": "h",
        "t": 4,
        "cycle": 0,
        "run_id": "0:h",
        "target_id": "enemy",
    }
    states = {
        "x": dict(**record, status="known", phase="before_application", auras=["cryo"])
    }
    x = dict(**record, target_sample_ref="x")
    result = {
        "hits": [hit],
        "target_state_samples": states,
        "target_condition_trace": [x, x, dict(x, reason="filter_mismatch")],
    }
    assert mr._cryo(result)["linked_known_samples"] == 1
    original = deepcopy(result)
    for change in [
        {"phase": "after_application"},
        {"target_id": "other"},
        {"status": "unknown"},
        {"t": 3.99},
    ]:
        states["x"] = {**original["target_state_samples"]["x"], **change}
        assert mr._cryo(result)["linked_known_samples"] == 0
    states["x"] = original["target_state_samples"]["x"]
    states["y"] = dict(states["x"], auras=[])
    result["target_condition_trace"].append(dict(x, target_sample_ref="y"))
    assert mr._cryo(result)["linked_known_samples"] == 0
    result["hits"].append(hit)
    assert mr._cryo(result)["linked_known_samples"] == 0


def test_electro_opportunities_do_not_count_hits_or_imply_missing_particles():
    p = {
        "equipment_inputs": {
            i: {
                "data_version": {
                    "version_line": "release",
                    "upstream_commit": next(iter(mr._ELECTRO_REVISIONS)),
                }
            }
            for i in "abcd"
        },
        "rotation_model": {
            "events": [{"id": "ball", "type": "energy_spawn", "source_kind": "manual"}]
        },
    }

    def reaction(t, kind="superconduct"):
        return {
            "t": t,
            "cycle": 0,
            "type": "elemental_reaction",
            "status": "executed",
            "reaction_type": kind,
        }

    r = {
        "result": {
            "damage_report_window": {
                "start": 0,
                "end": 10,
                "boundary": "inclusive_time",
                "status": "complete",
            },
            "mechanics_trace": [
                reaction(0),
                reaction(0),
                reaction(1, "swirl"),
                dict(reaction(5), commit_state="rolled_back"),
                reaction(5, "overload"),
                reaction(10, "aggravate"),
                reaction(11),
            ],
            "rotation_check": {
                "event_log": [
                    event("ball", 5, "energy_spawn", element="electro"),
                    event(
                        "derived",
                        10,
                        "energy_spawn",
                        element="electro",
                        resource_cause={"event_id": "linked"},
                    ),
                    event(
                        "credit",
                        10.1,
                        "energy_credit",
                        spawn_id="derived",
                        frontline="b",
                    ),
                ]
            },
        }
    }
    old = deepcopy(r)
    detail = mr._electro(p, r)
    recorded = mr.inspect_mechanics(
        p, r, team(), {"view": "mechanic_review", "recorded_only": True}
    )
    assert recorded["electro"] == {
        "state": "recorded_only",
        "observed": detail["observed"],
    }
    assert detail["first_times"] == [0, 5, 10] and detail["matched_reactions"] == 4
    assert detail["all_element_spawn_rows_by_source"] == {"manual": 1, "derived": 1}
    assert (
        detail["linked_electro_spawns"] == 1
        and not detail["linked_examples"][0]["in_window"]
    )
    assert "missing" not in detail and r == old
    r["result"]["mechanics_trace"] = [reaction(1, "swirl")]
    assert mr._electro(p, r)["opportunities"] == 0
    p["equipment_inputs"]["a"]["data_version"]["upstream_commit"] = "unknown"
    assert mr._electro(p, r) == {"state": "recorded_only", "observed": {"swirl": 1}}
    r["result"]["damage_report_window"]["status"] = "pending"
    assert mr._electro(p, r)["state"] == "window_unavailable"


def test_progress_checkpoint_keeps_ties_and_repeated_hits_independent():
    actors = team()
    plan = {
        "rotation_model": {
            "abilities": [
                {
                    "id": "e",
                    "character": "a",
                    "action_type_id": "action.elemental_skill",
                }
            ],
            "actions": [{"id": i, "ability_id": "e"} for i in ("in", "out")],
        }
    }
    r = {
        "result": {
            "hits": [
                {"id": "outside", "t": 0, "character": "a"},
                {"id": "single", "t": 3.6, "character": "a", "count": 1},
                {"id": "tie", "t": 4, "character": "a", "count": 2},
                {"id": "other", "t": 3, "character": "b", "count": 1},
            ],
            "rotation_check": {
                "event_log": [
                    event("in", 1, character="a"),
                    event("out", 4, character="a"),
                ]
            },
        }
    }
    query = {
        "view": "mechanic_review",
        "actor": "a",
        "start_action": "in",
        "check_action": "out",
        "limit": 1,
    }

    def view(**kw):
        return mr.inspect_mechanics(plan, r, actors, dict(query, **kw))[
            "resource_review"
        ]

    first = view()
    assert first["counter_origins"]["request"]["character_id"] == 1
    assert first["window"]["elapsed"] == 3 and first["hits"][0]["delay_limit_s"] == 0.4
    last = view(offset=first["next_offset"])["hits"][0]
    assert last["delay_limit_s"] == 0 and not last["single_record"]
    with pytest.raises(WorkerError):
        view(actor="b")
    with pytest.raises(WorkerError):
        view(check_action="no-such-id")
    with pytest.raises(WorkerError):
        view(write=True)


def test_direct_energy_separate_for_distinct_recipients():
    plan = {
        "rotation_model": {
            "events": [
                {"id": k, "amounts": {k: 5}, "t": t, "type": "energy_direct"}
                for t, k in enumerate(["a", "b"])
            ]
        }
    }
    assert [row["direct_recipients"] for row in energy_sources(plan)["groups"]] == [
        ["a"],
        ["b"],
    ]


def test_equal_energy_amounts_do_not_identify_their_source():
    model = {
        "events": [
            {"type": "energy_direct", "id": "transfer", "amounts": {"a": 5, "b": 5}}
        ]
    }
    log = [
        event(
            "transfer",
            2,
            "energy_direct",
            resource_cause={"owner": "c", "source_id": "support"},
            energy=[
                {"character": "a", "gain": 5},
                {"character": "b", "gain": 2, "overflow": 3},
            ],
        ),
        event("other", 3, "energy_direct", energy=[{"character": "b", "gain": 5}]),
    ]
    first, second = mr._direct_credits(log, model, "b", None)
    assert first["source"]["owner"] == "c" and first["declared_amount"] == 5
    assert first["gain"] == 2 and first["overflow"] == 3
    assert "declaration" not in second and "source" not in second
    assert list(mr._direct_credits(log, model, "b", {"from": 3, "through": 4})) == [
        second
    ]


def old_calculation():
    return {
        "plan": {"manual_template": {"buffs": [{"id": "boost", "start": 0, "end": 2}]}},
        "result": {
            "rotation_check": {
                "event_log": [
                    event("e", 1, character="a"),
                    event(
                        "orb",
                        2,
                        "energy_credit",
                        action_id="e",
                        frontline="a",
                        energy=[{"character": "a", "gain": 1, "overflow": 2}],
                    ),
                ],
                "resolved_rotation_model": {
                    "action_hit_links": [{"action_id": "e", "hit_id": "h"}]
                },
            },
            "mechanics_trace": [
                {
                    "type": "elemental_reaction",
                    "id": "r",
                    "t": 2,
                    "cycle": 0,
                    "status": "executed",
                    "reaction_type": "swirl",
                    "reaction_element": "hydro",
                }
            ],
            "damage_report_window": {
                "boundary": "inclusive_time",
                "end": 2,
                "status": "complete",
            },
            "hits": [
                {
                    "id": "h",
                    "t": 2,
                    "character": "a",
                    "matched_effect_refs": [{"buff_id": "boost", "effect_id": "x"}],
                }
            ],
        },
    }


def test_compare_explicit_links_resource_amount_element_and_boundary():
    old = old_calculation()
    assert rr.compare(old, deepcopy(old), 0, 8)["counts"] == {}
    new = deepcopy(old)
    r = new["result"]
    r["mechanics_trace"][0]["reaction_element"] = "cryo"
    log = r["rotation_check"]["event_log"]
    log[0]["t"] = 1.5
    log[1]["energy"][0].update(gain=3, overflow=0)
    new["plan"]["manual_template"]["buffs"][0]["end"] = 1.9
    r["damage_report_window"]["end"] = 1.99
    r["damage_report_audit_hits"], r["hits"] = r["hits"], []
    r["damage_report_audit_hits"][0]["matched_effect_refs"] = []
    out = rr.compare(old, new, 0, 24)
    assert {
        "cutoff_crossed",
        "window_changed",
        "action_moved",
        "relative_time_changed",
        "hit_offset_changed",
        "resource_sample_changed",
        "reaction_changed",
        "formula_refs_changed",
    } <= out["counts"].keys()
    assert rr.boundary_samples(old["result"])["last_included"]["t"] == 2
    assert rr.boundary_samples(r)["first_after"]["event_id"] == "h"
    assert (
        rr.compare(old, new, 0, 2)["items"] + rr.compare(old, new, 2, 24)["items"]
        == out["items"]
    )
    with pytest.raises(WorkerError):
        rr.compare(old, new, 999, 2)
    r["damage_report_audit_hits"][0]["character"] = "b"
    counts = rr.compare(old, new, 0, 24)["counts"]
    assert counts["hit_binding_changed"] == 1 and "formula_refs_changed" not in counts


def test_changed_level_and_outcome_are_visible_even_with_identical_refs():
    old = old_calculation()
    old["plan"]["manual_template"]["characters"] = [
        {"id": "a", "level": 90, "stats": {"em": 10}}
    ]
    old["result"]["hits"][0]["expected"] = 10
    new = deepcopy(old)
    new["plan"]["manual_template"]["characters"][0].update(level=100, stats={"em": 12})
    new["result"]["hits"][0]["expected"] = 12
    result = rr.compare(old, new, 0, 8)
    assert result["counts"] == {"actor_input_changed": 1, "hit_amount_changed": 1}
    assert result["items"][0]["stats"] == ["em"]


def test_moved_declarations_visible_even_if_execution_stops_at_cutoff():
    old = old_calculation()
    old["result"]["damage_report_window"]["start"] = 0
    old["plan"]["manual_template"]["buffs"][0]["start"] = 0.97
    old["plan"]["mechanics_model"] = {
        "special_reaction_events": [
            {"id": "burst", "action_id": "e", "t": 2},
            {"id": "tick", "action_id": "e", "t": 1.5},
            {"id": "retarget", "action_id": "e", "target_id": "x", "t": 1.5},
        ]
    }
    old["result"]["hits"].append({"id": "stationary", "t": 1.500001, "character": "b"})
    new = deepcopy(old)
    for row in new["plan"]["mechanics_model"]["special_reaction_events"]:
        row["t"] += 0.25
    new["plan"]["mechanics_model"]["special_reaction_events"][2]["target_id"] = "y"
    new["result"]["hits"][0].update(t=1.75, matched_effect_refs=[])
    out = rr.compare(old, new, 0, 2)
    crossing, edit = out["items"]
    assert crossing["kind"] == "declared_cutoff_crossed"
    assert (
        crossing["in_report_interval"] == [True, False]
        and "cutoff_crossed" not in out["counts"]
    )
    assert out["counts"]["declared_time_changed"] == 1 and edit["event_id"] == "tick"
    context = edit["timeline_context"]
    assert context["nearest_fixed_hit"] == {
        "event_id": "stationary",
        "t": 1.500001,
        "offset_from_old_s": 0.000001,
    }
    assert context["fixed_edges_before_old_action"]["gap_s"] == 0.03
    assert out["counts"]["hit_moved"] == out["counts"]["formula_refs_changed"] == 1
    del old["result"]["damage_report_window"]["start"]
    assert "declared_cutoff_crossed" not in rr.compare(old, new, 0, 2)["counts"]


def test_diagnostic_is_not_a_deletion_diff():
    old = old_calculation()
    trial = {
        "result": {
            "damage_report_window": {"status": "pending"},
            "rotation_check": {
                "event_log": [
                    dict(event("q", 7), status="failed", before=59, required=60)
                ],
                "issues": [{"code": "insufficient_energy", "t": 7}],
            },
        }
    }
    result = rr.compare(old, trial, 0, 8)
    assert (
        result["status"] == "current_incomplete"
        and result["failure"]["id"] == "q"
        and "counts" not in result
    )


def test_history_latest_attempt_per_revision_not_raw_last_32(monkeypatch):
    with closing(sqlite3.connect(":memory:")) as db:
        db.row_factory = sqlite3.Row
        db.executescript(
            "CREATE TABLE runs(owner,id,sha,intent,state,result);"
            "CREATE TABLE candidate_history(owner,revision INT,sha,input);"
        )
        raw = b'{"plan_id":"p"}'
        sig = rr.digest(raw)
        receipt = {"result_fingerprint": "proof"}
        info = json.dumps({"receipt": receipt, "qualification": {"can_accept": True}})

        def add(owner, key, n, state="settled"):
            db.execute(
                "INSERT INTO runs VALUES(?,?,?,?,?,?)",
                (owner, key, sig, f"candidate:{n}:{sig}", state, info),
            )

        for n in range(1, 4):
            db.execute(
                "INSERT INTO candidate_history VALUES(?,?,?,?)", ("s", n, sig, raw)
            )
        add("s", "first", 1)
        add("s", "second", 2)
        add("s", "failed", 2, "failed")
        add("other", "other", 2)
        for n in range(45):
            add("s", f"try-{n}", 3)
        draft = {"revision": 3, "plan": {"plan_id": "p"}}

        def verified(owner, key):
            assert owner == "s" and key == "first"
            return ((key, "digest"), None, receipt, None, None, None, {})

        jobs = SimpleNamespace(connection=lambda: db, reviewed_calculation=verified)

        def previous():
            return rr._previous(jobs, "s", draft, "try-44", {})

        monkeypatch.setattr(rr, "calculation_currency", lambda *a, **k: "current")
        assert previous()[0]["revision"] == 1
        monkeypatch.setattr(rr, "calculation_currency", lambda *a, **k: "stale")
        assert previous() == ("previous_not_comparable", None)
        draft["plan"]["plan_id"] = "other"
        assert previous() == ("different_plan", None)
        db.execute("UPDATE candidate_history SET input=? WHERE revision=1", (b"{}",))
        assert previous() == ("previous_input_unavailable", None)
