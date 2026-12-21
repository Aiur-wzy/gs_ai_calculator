"""An editable panel may diverge from the last explicit selection, even by one ULP."""
import json
import sqlite3
from contextlib import closing
from copy import deepcopy
from math import inf, nextafter

import pytest

from genshin_app.dsh_plugin_worker import panel_review as review
from genshin_app.dsh_plugin_worker.fill_inputs import _actor
from genshin_app.equipment.files import fingerprint, input_view, json_bytes
from tests.test_dsh_plugin_worker_panel import example as example  # noqa: PLC0414
from tests.test_panel_reference import source as source  # noqa: PLC0414


def _receipt(plan, revision, items):
    return {"revision": revision, "input_sha256": fingerprint(plan), "input_fingerprint": fingerprint(input_view(plan)),
            "writes": True, "edit_status": "committed", "panel_selections": items}


def _store(db, plan, receipt, *, owner="current", method="candidate.fill"):
    db.execute("INSERT INTO candidate_history VALUES (?,?,?,?)",
               (owner, receipt["revision"], fingerprint(plan), json_bytes(plan)))
    db.execute("INSERT INTO edits VALUES (?,?,?)", (owner, method + "/hash", json.dumps(receipt)))


def _read(db, plan, owner="current"):
    original = deepcopy(plan)
    before = db.total_changes
    data = review.panel_review(db, owner, {"revision": 9, "input_sha256": fingerprint(plan), "plan": plan})
    assert plan == original and db.total_changes == before
    return data


@pytest.fixture
def saved(example):
    database, plan, spec, _ = example
    plan.update(kind="genshin-plan", plan_id="test-plan")
    item = _actor(plan, plan["rotation_model"], spec, {"status": "assumed", "source": "example"}, database)
    with closing(sqlite3.connect(":memory:")) as db:
        db.executescript("CREATE TABLE candidate_history (owner,revision,sha,input);"
                         "CREATE TABLE edits (owner,sha,response);")
        yield db, plan, _receipt(plan, 4, [item])


def test_roll_conflicts_follow_only_the_current_reference_request(saved, monkeypatch):
    from genshin_app.dsh_plugin_worker import review_checks
    db, plan, _ = saved
    gear = plan["equipment_inputs"]["actor"]
    req = gear["panel_provenance"]["reference_request"]
    req["artifacts"] = {"rarity": 5, "level": 20, "sands": "FIGHT_PROP_ATTACK_PERCENT",
                        "goblet": "FIGHT_PROP_ATTACK_PERCENT", "circlet": "FIGHT_PROP_CRITICAL_HURT"}
    req["substats"] = [{"prop_type": prop, "count": n, "value_per_roll": 0.039, "source": "do not echo"}
                       for prop, n in (("FIGHT_PROP_CRITICAL", 20), ("FIGHT_PROP_CRITICAL_HURT", 15))]
    data = _read(db, plan)
    row, = data["declared_roll_conflicts"]
    assert row["basis"] == "declared_reference_request" and row["acceptance_effect"] == "none"
    assert row["issues"][0]["maximum_allocatable_upper_bound"] == 34
    assert "do not echo" not in str(row) and data["status"] == "unavailable"
    monkeypatch.setattr(review_checks, "talent_review", lambda *_: None)
    checks = review_checks.current_checks(None, plan, {})
    assert checks["counts"]["declared_roll_conflicts"] == 1
    assert checks["acceptance_effect"] == "none" and "actor" not in str(checks)
    req["substats"][1]["count"] = 14
    assert "declared_roll_conflicts" not in _read(db, plan)
    req["substats"][1]["count"] = 14.5
    assert review.declared_roll_conflicts(plan)
    req["artifacts"]["rarity"] = 4
    assert not review.declared_roll_conflicts(plan)
    req["artifacts"]["rarity"] = 5
    req["substats"][1]["count"] = "15"
    assert not review.declared_roll_conflicts(plan)
    req["substats"][1]["count"] = 15
    req["db_character_id"] += 1
    assert not review.declared_roll_conflicts(plan)


def test_imported_reference_only_exposes_the_declared_triplet_and_never_claims_selection(saved):
    db, plan, _ = saved
    gear = plan["equipment_inputs"]["actor"]
    req = gear["panel_provenance"]["reference_request"]
    original = deepcopy(plan)
    plan["manual_template"]["characters"][0]["stats"]["atk"] = 1
    result = _read(db, plan)
    row, = result["characters"]
    assert result["status"] == row["state"] == "unavailable" and result["selected_count"] == 0
    assert row["reason"] == "receipt_missing"
    assert row["declaration_only"] == {
        "db_character_id": req["db_character_id"],
        "artifacts": {k: req["artifacts"][k] for k in ("sands", "goblet", "circlet")}}
    assert "source_state" not in row and "artifacts" not in row
    req["db_character_id"] += 1
    assert "declaration_only" not in _read(db, plan)["characters"][0]
    original["equipment_inputs"]["actor"]["panel_provenance"]["reference_request"]["artifacts"]["goblet"] = "unsafe"
    assert "declaration_only" not in _read(db, original)["characters"][0]


def test_legacy_selection_tracks_removed_source_and_exact_changes_without_recalculation(saved):
    db, plan, receipt = saved
    receipt["panel_selections"][0].pop("record_fingerprint")
    _store(db, plan, receipt)
    assert _read(db, plan)["status"] == "matched"
    stats = plan["manual_template"]["characters"][0]["stats"]
    old = deepcopy(stats)
    stats.update(crit_rate=nextafter(stats["crit_rate"], inf), dmg_bonus={"hydro": 0})
    del stats["healing_bonus"]
    plan["rotation_model"]["characters"][0]["energy_recharge"] = 1.25
    plan["equipment_inputs"]["actor"].pop("panel_provenance")
    result = _read(db, plan)
    assert result["status"] == "changed" and result["changed_count"] == result["selected_count"] == 1
    row, = result["characters"]
    assert row["evidence"] == "legacy_revision"
    assert row["source_state"] == "missing" and row["selection_revision"] == 4
    assert row["substats"] == [{"prop_type": "FIGHT_PROP_ATTACK_PERCENT", "count": 5, "value_per_roll": .0495},
                                {"prop_type": "FIGHT_PROP_CRITICAL", "count": 10.5, "value_per_roll": .033}]
    assert row["artifacts"]["goblet"] == "FIGHT_PROP_FIRE_ADD_HURT"
    assert row["budget"] == {"used": 15.5, "crit_used": 10.5, "limits": {"total": 1}, "exceeded": True}
    assert result["difference_count"] == 5
    assert row["differences"] == [
        {"stat": "crit_rate", "selected": old["crit_rate"], "current": stats["crit_rate"]},
        {"stat": "dmg_bonus:hydro", "selected": None, "current": 0},
        {"stat": "dmg_bonus:pyro", "selected": .466, "current": None},
        {"stat": "healing_bonus", "selected": old["healing_bonus"], "current": None},
        {"stat": "rotation_model.energy_recharge", "selected": old["energy_recharge"], "current": 1.25},
    ]
    assert len(json_bytes(result)) < 2600


def test_actor_equipment_request_and_database_identity_are_separate_from_numbers(saved):
    db, plan, receipt = saved
    _store(db, plan, receipt)
    gear = plan["equipment_inputs"]["actor"]
    source = gear["panel_provenance"]["reference_request"]
    source["substats"][0]["count"] = 0
    gear["data_version"]["built_at"] = "different"
    row, = _read(db, plan)["characters"]
    assert row["state"] == row["source_state"] == "changed" and not row["differences"]
    assert row["current_request_fingerprint"] != row["request_fingerprint"]
    assert row["substats"][0]["count"] == 5 and row["equipment_state"] == "version_changed"
    gear["weapon"]["refinement"] = 1
    row, = _read(db, plan)["characters"]
    assert row["equipment_state"] == "changed" and row["equipment_path"].endswith("/weapon")
    gear["character_ref"]["db_character_id"] = 2
    row, = _read(db, plan)["characters"]
    assert row["equipment_state"] == "identity_changed" and row["differences"] is None


def test_only_current_owner_plan_and_committed_fills_can_supply_choices(saved):
    db, plan, receipt = saved
    _store(db, plan, receipt, owner="someone-else")
    _store(db, plan, {**receipt, "writes": False, "edit_status": "no_op"})
    _store(db, plan, _receipt(plan, 5, receipt["panel_selections"]), method="candidate.author")
    other = {**plan, "plan_id": "different"}
    _store(db, other, _receipt(other, 6, receipt["panel_selections"]))
    assert _read(db, plan)["status"] == "unavailable"
    assert _read(db, plan)["selected_count"] == 0
    assert _read(db, plan, "someone-else")["status"] == "matched"
    plan["equipment_inputs"]["actor"]["panel_provenance"] = {"origin": "user_panel", "entered_by": "user"}
    assert _read(db, plan)["status"] == "no_selection"
    assert _read(db, None) is None and _read(db, {"kind": "genshin-whiteboard"}) is None


def test_restore_prefers_matching_reference_and_keeps_roles_independent(saved):
    db, plan, receipt = saved
    _store(db, plan, receipt)
    new = deepcopy(plan)
    request = new["equipment_inputs"]["actor"]["panel_provenance"]["reference_request"]
    request["substats"][0]["source"] = "a different declaration"
    item, = deepcopy(receipt["panel_selections"])
    item.pop("record_fingerprint")
    item["request_fingerprint"] = fingerprint(request)
    _store(db, new, _receipt(new, 7, [item]))
    plan["manual_template"]["characters"].insert(0, {"id": "manual"})
    result = _read(db, plan)
    manual, restored = result["characters"]
    assert manual["state"] == "no_selection"
    assert restored["state"] == "matched" and restored["selection_revision"] == 4
    assert _read(db, new)["characters"][0]["selection_revision"] == 7


def test_reordered_actors_never_share_values_or_lose_the_other_actors_evidence(saved):
    db, plan, receipt = saved
    actor = deepcopy(plan["manual_template"]["characters"][0])
    actor["id"] = "second"
    plan["manual_template"]["characters"].append(actor)
    plan["equipment_inputs"]["second"] = deepcopy(plan["equipment_inputs"]["actor"])
    item, = receipt["panel_selections"]
    second = {**item, "id": "second"}
    second.pop("record_fingerprint")
    second["record_fingerprint"] = fingerprint(second)
    _store(db, plan, _receipt(plan, 5, [item, second]))
    actor["stats"]["atk"] = 0
    plan["manual_template"]["characters"].reverse()
    data = _read(db, plan)
    assert data["selected_count"] == 2 and data["changed_count"] == 1
    changed, matched = data["characters"]
    assert changed["id"] == "second" and changed["differences"][0]["current"] == 0
    assert matched["state"] == "matched" and matched["id"] == "actor"
    assert matched["evidence"] == "receipt_and_revision"


def test_history_and_composition_are_bounded_without_echoing_freeform_sources(saved, monkeypatch):
    db, plan, receipt = saved
    item, = receipt["panel_selections"]
    request = plan["equipment_inputs"]["actor"]["panel_provenance"]["reference_request"]
    request["substats"].extend([{"prop_type": "FIGHT_PROP_ELEMENT_MASTERY", "count": 0,
                                "value_per_roll": 1, "source": "sensitive text"}] * 20)
    item.pop("record_fingerprint")
    item["request_fingerprint"] = fingerprint(request)
    _store(db, plan, _receipt(plan, 5, [item]))
    output = _read(db, plan)
    row, = output["characters"]
    assert len(row["substats"]) == 12 and row["substats_omitted"] == 10
    assert "sensitive text" not in json.dumps(output)
    monkeypatch.setattr(review, "_SNAPSHOT_LIMIT", 0)
    limited = _read(db, plan)
    assert limited["history_truncated"] and limited["status"] == "unavailable"


def test_optional_review_respects_cancellation(saved, monkeypatch):
    db, plan, receipt = saved
    _store(db, plan, receipt)

    def cancel(*args):
        raise review.ExecutionCancelled()

    monkeypatch.setattr(review, "_compare", cancel)
    with pytest.raises(review.ExecutionCancelled):
        _read(db, plan)


@pytest.mark.parametrize("corruption", ["missing", "hash", "snapshot", "actor", "panel", "record", "json", "truncated"])
def test_missing_and_inconsistent_evidence_is_never_reported_as_a_match(saved, corruption, monkeypatch):
    db, plan, receipt = saved
    item, = receipt["panel_selections"]
    if corruption in ("actor", "panel"):
        item.pop("record_fingerprint")
        item["request_fingerprint" if corruption == "actor" else "panel_fingerprint"] = "b" * 64
    if corruption == "record":
        item["panel_selection_fingerprint"] = "f" * 64
    if corruption == "hash":
        receipt["input_sha256"] = "a" * 64
    _store(db, plan, receipt)
    if corruption == "missing":
        db.execute("DELETE FROM candidate_history")
    if corruption == "snapshot":
        db.execute("UPDATE candidate_history SET input=?", (b"{}",))
    if corruption == "json":
        db.execute("UPDATE edits SET response='{'")
    if corruption == "truncated":
        monkeypatch.setattr(review, "_FILL_LIMIT", 0)
    result = _read(db, plan)
    assert result["status"] == "unavailable"
    assert result["unavailable_count"] == 1 and not result["selected_count"] and not result["changed_count"]
