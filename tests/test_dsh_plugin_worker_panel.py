"""Database-scoped panel choices and exact, opt-in transfer to a native draft."""
import sqlite3
from contextlib import closing, nullcontext
from copy import deepcopy
from math import inf, nextafter
from types import SimpleNamespace

import pytest

from genshin_app.dsh_plugin_worker import panel_options as options
from genshin_app.dsh_plugin_worker import panel_selection as selection
from genshin_app.dsh_plugin_worker.fill_inputs import _actor
from genshin_app.dsh_plugin_worker.panel_review import panel_review
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from genshin_app.dsh_plugin_worker.service import Worker
from genshin_app.equipment.files import fingerprint, json_bytes
from genshin_app.equipment.panel_calculation import PROP_MAP
from genshin_app.equipment.panel_reference import (
    panel_reference_contract,
    reference_panel,
)
from genshin_app.panel_assistance import compare_plan_panels
from genshin_db import queries
from genshin_db.equipment_queries import list_weapons
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import bind, call, req
from tests.test_panel_reference import request
from tests.test_panel_reference import source as source  # noqa: PLC0414


def test_codex_rolls_require_one_complete_depot_in_requested_version(monkeypatch):
    queries = options.equipment_queries
    with closing(sqlite3.connect(":memory:")) as db:
        db.executescript("""
            CREATE TABLE artifact_codex (version_line, id, rarity);
            CREATE TABLE artifact_codex_item (version_line, codex_id, artifact_id, equip_type);
            CREATE TABLE artifact (version_line, id, rarity, equip_type, append_prop_depot_id);
            CREATE TABLE artifact_substat (version_line, id, depot_id, prop_type, value);
            INSERT INTO artifact_codex VALUES ('release', 1, 5), ('test', 1, 5);
            INSERT INTO artifact_codex_item VALUES ('release', 1, 7, 'ring'), ('test', 1, 7, 'ring');
            INSERT INTO artifact VALUES ('release', 7, 5, 'ring', 10), ('test', 7, 5, 'ring', 20),
                                        ('release', 8, 5, 'bracer', 30);
            INSERT INTO artifact_substat VALUES ('release', 1, 10, 'X', 0.06), ('release', 2, 10, 'X', 0.04),
                                                ('test', 1, 10, 'X', 0.50), ('test', 2, 20, 'X', 0.70),
                                                ('release', 3, 30, 'X', 0.90);
        """)
        monkeypatch.setattr(queries, "_read", lambda path, version: nullcontext((db, {"line": version})))
        lookup = queries.get_codex_substat_tiers
        assert lookup(None, 5)["tiers"] == {"X": [0.04, 0.06]}
        assert lookup(None, 5, "test")["tiers"] == {"X": [0.7]}
        assert lookup(None, 4)["state"] == "source_missing"
        db.execute("INSERT INTO artifact_codex_item VALUES ('release', 1, 8, 'bracer')")
        assert lookup(None, 5)["state"] == "ambiguous"
        db.execute("UPDATE artifact SET equip_type='ring' WHERE id=8")
        assert lookup(None, 5)["state"] == "source_missing"
        db.execute("UPDATE artifact SET equip_type='bracer', append_prop_depot_id=10 WHERE id=8")
        assert lookup(None, 5)["tiers"] == {"X": [0.04, 0.06]}
        db.execute("UPDATE artifact_substat SET value=NULL WHERE id=2")
        assert lookup(None, 5)["tiers"] == {}


def test_options_project_native_selectors_with_one_snapshot(tmp_path, monkeypatch):
    database = tmp_path / "input.db"
    calls = []
    damage = {stat.split(":")[1]: code for code, (stat, _) in PROP_MAP.items()
              if stat.startswith("dmg_bonus:") and stat != "dmg_bonus:all"}

    def read(path, rarity, slot, level, code, line):
        assert (path, rarity, level, line) == (database, 4, 6, "release")
        calls.append((slot, code))
        present = {"EQUIP_BRACER": {"FIGHT_PROP_HP"}, "EQUIP_SHOES": {"FIGHT_PROP_ATTACK_PERCENT"},
                   "EQUIP_RING": set(damage.values()), "EQUIP_DRESS": {"FIGHT_PROP_CRITICAL"}}
        state = "ready" if code in present.get(slot, ()) else "source_missing"
        if code == damage["physical"] and slot == "EQUIP_RING":
            state = "ambiguous"
        return {"state": state, "eligible_depot_ids": [1] if state != "source_missing" else [],
                "data_version": {"built_at": "test"}, "candidate_values": [1, 2] if state == "ambiguous" else []}

    monkeypatch.setattr(options.equipment_queries, "get_artifact_main_stat_for_slot", read)
    monkeypatch.setattr(options.equipment_queries, "get_codex_substat_tiers",
                        lambda *_: {"state": "ambiguous", "tiers": {}})
    monkeypatch.setattr(options.equipment_queries, "equipment_read_session", nullcontext)
    before = deepcopy(PROP_MAP)
    result = options.read_panel_options(database, {"rarity": 4, "level": 6})
    assert result["source_contract"] == panel_reference_contract()["contract"]
    assert result["data_version"] == {"built_at": "test"}
    assert result["fixed"] == {"flower": "FIGHT_PROP_HP", "feather": None}
    assert result["main_stats"]["sands"] == ["FIGHT_PROP_ATTACK_PERCENT"]
    assert result["main_stats"]["circlet"] == ["FIGHT_PROP_CRITICAL"]
    assert result["damage_bonus_props"] == {k: v for k, v in damage.items() if k != "physical"}
    assert sorted(result["damage_bonus_props"].values()) == result["main_stats"]["goblet"]
    assert result["damage_bonus_props"]["electro"] == "FIGHT_PROP_ELEC_ADD_HURT"
    assert result["properties"][damage["electro"]] == {
        "stat": "dmg_bonus:electro", "operation": "flat", "unit": "ratio", "name": "雷元素伤害加成"}
    assert [(r["slot"], r["state"]) for r in result["missing"]] == [
        ("feather", "source_missing"), ("goblet", "ambiguous")]
    assert result["drop_eligibility"] == "unverified_by_pool_membership"
    assert result["substat_rolls"]["state"] == "ambiguous" and not result["substat_rolls"]["mean"]
    assert result["authority"] == "advisory_only" and result["candidate_effect"] == "none"
    assert len(calls) == len(set(calls))
    assert len(json_bytes(result)) < 8 * 1024
    result["properties"][damage["electro"]].clear()
    assert before == PROP_MAP


def test_panel_contract_and_request_validation(tmp_path):
    database = tmp_path / "empty.db"
    database.touch()
    for path in (database, None):
        with closing(Worker(path, tmp_path / ("active" if path else "history"), immutable_database=True)) as service:
            features = call(service, "runtime.hello")["features"]
            for name in ("data.panel_options.v1", "candidate.fill.panel_reference.v1"):
                assert (name in features) == bool(path)
            scope = bind(service)
            query = {"view": "panel_options", "request": {"rarity": 5, "level": 20}}
            if not path:
                assert service.dispatch(req("data.query", query, scope=scope))["error"]["code"] == "database_required"
                continue
            caps = call(service, "data.query", {"view": "capabilities"}, scope=scope)
            assert "panel_options" in caps["views"] and caps["panel_options"] == options.panel_options_contract()
            for invalid in (None, [], {}, {"level": 20}, {"rarity": 5}, {"rarity": 5, "level": True},
                            {"rarity": "5", "level": 20}, {"rarity": 0, "level": 0}, {"rarity": 6, "level": 20},
                            {"rarity": 1, "level": -1}, {"rarity": 5, "level": 21}, {**query["request"], "extra": 2}):
                reply = service.dispatch(req("data.query", {**query, "request": invalid}, scope=scope))
                assert reply["error"]["code"] == "invalid_request"


@pytest.fixture
def example(source, monkeypatch):
    # Exercise the real panel, white-value and provenance calculations on the
    # same synthetic source used by the App's own aggregate-panel tests.
    path, character = source
    character["weapon_type"] = "synthetic"
    version = {"upstream_commit": "a" * 40, "version_line": "release", "built_at": "test", "equipment_schema_version": 1}
    meta = {"upstream_commit:release": version["upstream_commit"], "datasets": {"equipment": {"lines": {
        "release": {**version, "state": "ready", "schema_version": 1}}}}}
    monkeypatch.setattr(selection, "equipment_read_session", nullcontext)
    monkeypatch.setattr(selection, "database_snapshot", lambda _: meta)
    monkeypatch.setattr(queries, "get_meta", lambda _: meta)
    monkeypatch.setattr(queries, "get_weapon_detail", lambda *a, **kw: {"weapon": {"weapon_type": "synthetic"}})
    original = queries.get_weapon_stats
    monkeypatch.setattr(queries, "get_weapon_stats", lambda *a: {**original(*a), "data_version": version})
    raw = request()
    raw["weapon"]["refinement"] = 3
    raw["budget"] = {"total": 1}
    raw["static_contributions"] = [{"contribution_id": "direct", "stat": "healing_bonus", "operation": "flat",
                                    "value": .1345678901234567, "source": "模拟常驻"}]
    result = reference_panel(path, raw)
    choice = {"request": raw, "request_fingerprint": result["request_fingerprint"],
              "panel_selection_fingerprint": selection.panel_selection_fingerprint(path, result)}
    spec = {"id": "actor", "panel_reference": choice, "element": "pyro", "energy_capacity": 60, "initial_energy": 60}
    gear = {"mode": "panel", "panel_policy": "static_included", "data_version": deepcopy(version),
            "character_ref": {"db_character_id": raw["db_character_id"], "version_line": "release"},
            "weapon": {**raw["weapon"], "refinements": [{"refinement": 3}]},
            "artifact_sets": deepcopy(raw["artifact_sets"]),
            "panel_provenance": {"origin": "unknown", "entered_by": "unknown"}}
    base = {k: v for k, v in result["reference_panel"].items() if k.startswith("base_")}
    plan = {"manual_template": {"meta": {"version_line": "release"}, "characters": [
        {"id": "actor", "level": raw["level"], "stats": {**base, "dmg_bonus": {}}}]},
        "rotation_model": {"characters": [{"id": "actor"}]}, "equipment_inputs": {"actor": gear}}
    return path, plan, spec, result


def test_exact_values_and_native_warnings_preserved(example):
    database, plan, spec, result = example
    before = deepcopy((plan, spec))
    stats, provenance, summary = selection.resolve_panel(plan, spec, database)
    assert (plan, spec) == before
    assert stats == result["reference_panel"]
    assert stats["healing_bonus"] == .1345678901234567 and stats["dmg_bonus"] == {"pyro": .466}
    assert summary["budget"]["exceeded"] and summary["warnings"] == result["warnings"]
    assert summary["panel_fingerprint"] == fingerprint(stats)
    assert summary["panel_selection_fingerprint"] == spec["panel_reference"]["panel_selection_fingerprint"]
    assert provenance["origin"] == "agent_constructed" and provenance["entered_by"] == "agent"
    assert provenance["reference_request"] == spec["panel_reference"]["request"]
    assert provenance["reference_request"] is not spec["panel_reference"]["request"]
    assert _actor(plan, plan["rotation_model"], spec, {"status": "assumed", "source": "test"}, database) == summary
    assert plan["manual_template"]["characters"][0]["stats"] == stats
    assert plan["rotation_model"]["characters"][0]["energy_recharge"] == stats["energy_recharge"]
    assert plan["equipment_inputs"]["actor"]["panel_provenance"] == provenance
    assert selection.resolve_panel(plan, spec, database) == (stats, provenance, summary)


@pytest.mark.parametrize("change", [
    lambda actor, gear, spec: spec.update(stats={}),
    lambda actor, gear, spec: spec["panel_reference"].pop("panel_selection_fingerprint"),
    lambda actor, gear, spec: spec["panel_reference"].update(request_fingerprint="0" * 64),
    lambda actor, gear, spec: spec["panel_reference"].update(panel_selection_fingerprint="0" * 64),
    lambda actor, gear, spec: spec["panel_reference"]["request"]["budget"].update(total=999),
    lambda actor, gear, spec: actor.update(level=100),
    lambda actor, gear, spec: gear["character_ref"].update(db_character_id=9),
    lambda actor, gear, spec: gear["character_ref"].update(version_line="beta"),
    lambda actor, gear, spec: gear.update(character_entity_ref={"kind": "provisional"}),
    lambda actor, gear, spec: gear.update(panel_basis_mode="manual"),
    lambda actor, gear, spec: gear["weapon"].update(weapon_id=2),
    lambda actor, gear, spec: gear["weapon"].update(level=1),
    lambda actor, gear, spec: gear["weapon"].update(ascension=1),
    lambda actor, gear, spec: gear["weapon"].update(refinement=4),
    lambda actor, gear, spec: gear["weapon"]["refinements"][0].update(refinement=5),
    lambda actor, gear, spec: gear["artifact_sets"][0].update(count=2),
    lambda actor, gear, spec: gear["artifact_sets"][0].update(set_id=42),
    lambda actor, gear, spec: gear.update(artifact_presence={"EQUIP_RING": "empty"}),
    lambda actor, gear, spec: gear["data_version"].update(built_at="old"),
    lambda actor, gear, spec: gear.update(panel_provenance={"origin": "user_panel", "entered_by": "user"}),
    lambda actor, gear, spec: actor["stats"].update(base_atk=nextafter(actor["stats"]["base_atk"], inf)),
    lambda actor, gear, spec: actor["stats"].update(crit_rate=.99),
    lambda actor, gear, spec: actor["stats"]["dmg_bonus"].update(pyro=.45),
])
def test_selection_never_overwrites_or_silently_repairs(example, change):
    database, plan, spec, _ = example
    change(plan["manual_template"]["characters"][0], plan["equipment_inputs"]["actor"], spec)
    before = deepcopy((plan, spec))
    with pytest.raises(WorkerError):
        _actor(plan, plan["rotation_model"], spec, {}, database)
    assert (plan, spec) == before


def test_reselect_updates_both_charges_removes_obsolete_bonus_and_binds_old_source(example):
    database, plan, spec, result = example
    evidence = {"status": "assumed", "source": "验收调整"}
    rotation = plan["rotation_model"]
    actor = plan["manual_template"]["characters"][0]
    participant = rotation["characters"][0]
    _actor(plan, rotation, spec, evidence, database)
    participant["energy_recharge"] = nextafter(participant["energy_recharge"], inf)
    actor["stats"]["dmg_bonus"]["electro"] = .3
    actor["stats"]["static_atk_percent"] = .14
    gear = plan["equipment_inputs"]["actor"]
    gear["panel_provenance"]["note"] = "已有调整"
    before = deepcopy(plan)
    with pytest.raises(WorkerError) as conflict:
        _actor(plan, rotation, spec, evidence, database)
    assert plan == before and conflict.value.code == "fill_conflict"
    expected = conflict.value.details["expected_panel"]
    assert expected == selection.panel_guard(plan, actor, participant)
    change = {**spec, "expected_panel": expected}
    for part, field, value in [(participant, "energy_recharge", 1.3), (actor["stats"], "atk", 1200),
                               (gear["panel_provenance"], "note", "另一份原始依据")]:
        old, part[field] = part[field], value
        with pytest.raises(WorkerError, match="expected_panel"):
            _actor(plan, rotation, change, evidence, database)
        part[field] = old
        assert plan == before
    with pytest.raises(WorkerError, match="expected_panel"):
        _actor(plan, rotation, {"id": "actor", "stats": {"atk": 1}, "expected_panel": expected}, evidence, database)
    summary = _actor(plan, rotation, change, evidence, database)
    assert {row["stat"] for row in summary["replacement"]["differences"]} == {
        "dmg_bonus.electro", "rotation_model.energy_recharge", "static_atk_percent"}
    assert actor["stats"] == result["reference_panel"]
    assert participant["energy_recharge"] == result["reference_panel"]["energy_recharge"]
    assert gear["panel_provenance"]["note"] != "已有调整"


def test_selection_bound_to_values_warnings_engine_and_snapshot(example, monkeypatch):
    database, plan, spec, original = example
    current = spec["panel_reference"]["panel_selection_fingerprint"]
    result = deepcopy(original)
    result["warnings"].append({"code": "new_warning"})
    assert selection.panel_selection_fingerprint(database, result) != current
    result = deepcopy(original)
    result["reference_panel"]["hp"] += 1
    assert selection.panel_selection_fingerprint(database, result) != current
    with monkeypatch.context() as patch:
        patch.setattr("genshin_app.version.APP_VERSION", "different-engine")
        with pytest.raises(WorkerError, match="引擎"):
            selection.resolve_panel(plan, spec, database)
    monkeypatch.setattr(selection, "database_snapshot", lambda _: {"version": "different"})
    with pytest.raises(WorkerError, match="资料"):
        selection.resolve_panel(plan, spec, database)


@pytest.mark.parametrize("missing", ["artifacts", "atk", "healing_bonus", "dmg_bonus"])
def test_panel_unknowns_are_not_adopted_as_zero(example, missing):
    database, plan, spec, _ = example
    raw = spec["panel_reference"]["request"]
    if missing == "artifacts":
        del raw["artifacts"]
    else:
        raw["static_contributions"][0].update(stat="dmg_bonus:pyro" if missing == "dmg_bonus" else missing, value=None)
    result = reference_panel(database, raw)
    spec["panel_reference"].update(request_fingerprint=result["request_fingerprint"],
                                   panel_selection_fingerprint=selection.panel_selection_fingerprint(database, result))
    with pytest.raises(WorkerError) as error:
        selection.resolve_panel(plan, spec, database)
    assert error.value.details["writes"] is False


def test_assist_selection_keeps_read_and_fails_closed_if_evidence_is_missing(example, monkeypatch):
    database, _, spec, data = example
    session = SimpleNamespace(db_path=database, database_snapshot=selection.database_snapshot(database))
    binding = {"candidate_revision": 9, "candidate_input_fingerprint": "previous",
               "database_fingerprint": fingerprint(session.database_snapshot)}
    read = {"revision": 6, "writes": False, "operation": {"code": 0, "data": {**data, "comparison_binding": binding}}}
    untouched = deepcopy(read)
    choice = spec["panel_reference"]
    monkeypatch.setattr(selection, "database_snapshot", lambda _: pytest.fail("duplicate snapshot read"))
    monkeypatch.setattr(selection, "reference_panel", lambda *_: pytest.fail("duplicate panel computation"))
    selected = selection.assisted_panel_selection(session, choice["request"], read)
    assert selected == {**read, "panel_selection_fingerprint": choice["panel_selection_fingerprint"]}
    assert read == untouched
    for mutate in (lambda row: row["comparison_binding"].update(database_fingerprint="old"),
                   lambda row: row["database_source"].update(version_line="beta"),
                   lambda row: row.pop("comparison_binding"),
                   lambda row: row.update(request_fingerprint="wrong")):
        value = deepcopy(read)
        mutate(value["operation"]["data"])
        assert selection.assisted_panel_selection(session, choice["request"], value) is value
    monkeypatch.setattr(selection, "evidence_scope", lambda *a, **kw: {})
    assert selection.assisted_panel_selection(session, choice["request"], read) is read


def test_live_worker_selects_only_matching_panel_and_preserves_exact_native_comparison(worker, monkeypatch):
    from genshin_app.agent_chat import tools

    scope = bind(worker)
    selectors = {"rarity": 5, "level": 20}
    options = call(worker, "data.query", {"view": "panel_options", "request": selectors}, scope=scope)
    rolls = options["substat_rolls"]
    prop = "FIGHT_PROP_CHARGE_EFFICIENCY"
    assert rolls["state"] == "ready" and len(rolls["tiers"][prop]) == 4
    assert rolls["mean"][prop] == pytest.approx(sum(rolls["tiers"][prop]) / 4)
    assert rolls["mean"][prop] == pytest.approx(0.05505)
    assert rolls["mean"][prop] != min(rolls["tiers"][prop])
    assert options["damage_bonus_props"]["electro"] == "FIGHT_PROP_ELEC_ADD_HURT"
    assert "FIGHT_PROP_ELECTRO_ADD_HURT" not in options["main_stats"]["goblet"]
    assert not options["missing"]
    assert len(json_bytes(options)) < 8 * 1024
    unavailable = call(worker, "data.query", {"view": "panel_options", "request": {"rarity": 1, "level": 20}},
                       scope=scope)
    assert not any(unavailable["main_stats"].values()) and unavailable["missing"]
    assert not unavailable["damage_bonus_props"]
    actor = next(r for r in call(worker, "data.query", {"view": "characters"}, scope=scope)["items"]
                 if r["element"] and r["weapon_type"] and r["atk_90"] is not None)
    with worker.jobs.database_read_scope():
        weapon = list_weapons(worker.database, weapon_type=actor["weapon_type"], rarity=3)["items"][0]
    item = {"weapon_id": weapon["id"], "level": 1, "ascension": 0, "refinement": 1}
    board = call(worker, "candidate.change", {"action": "new_board", "expected_revision": 0}, scope=scope, op="board")
    arranged = call(worker, "candidate.arrange", {"expected_revision": board["revision"], "request": {
        "team": [{"actor_id": "test", "db_character_id": actor["id"], "weapon": item, "level": 90}],
        "segments": [{"id": "test", "starts": [0], "actions": [
            {"id": "cast", "character": "test", "action_type_id": "action.elemental_skill", "offset": 0}]}],
    }}, scope=scope, op="arrange")
    raw = {"db_character_id": actor["id"], "level": 90, "weapon": item,
           "artifacts": {**selectors, "sands": "FIGHT_PROP_ATTACK_PERCENT", "goblet": "FIGHT_PROP_ELECTRO_ADD_HURT",
                         "circlet": "FIGHT_PROP_HEAL_ADD"}}
    invalid = call(worker, "data.query", {"view": "panel", "request": raw}, scope=scope)
    assert invalid["code"] == 1 and "panel_selection_fingerprint" not in invalid
    comparison = {"name": "gs_reference_panel", "arguments": {"request": raw}}
    bad = call(worker, "candidate.assist", {"expected_revision": arranged["revision"], "request": comparison}, scope=scope)
    assert bad["operation"]["code"] and not bad["writes"] and "panel_selection_fingerprint" not in bad
    raw["artifacts"]["goblet"] = options["damage_bonus_props"]["electro"]
    reply = call(worker, "data.query", {"view": "panel", "request": raw}, scope=scope)
    assert reply["code"] == 0
    data = reply["data"]
    calls = []

    def count_panels(*args):
        calls.append(args[1])
        return reference_panel(*args)

    monkeypatch.setattr(tools, "reference_panel", count_panels)

    def compare(head):
        before = call(worker, "candidate.read", scope=scope)
        assist = call(worker, "candidate.assist", {"expected_revision": head["revision"], "request": comparison}, scope=scope)
        assert assist["writes"] is False and assist["revision"] == head["revision"]
        assert assist["operation"]["code"] == 0
        native = assist["operation"]["data"]
        assert native["comparison_binding"]["stale_after_input_or_database_change"] is True
        assert {k: v for k, v in native.items() if k != "comparison_binding"} == data
        assert assist["panel_selection_fingerprint"] == reply["panel_selection_fingerprint"]
        assert call(worker, "candidate.read", scope=scope) == before
        return assist

    compare(arranged)
    prepared = call(worker, "candidate.change", {"action": "prepare", "expected_revision": arranged["revision"]},
                    scope=scope, op="prepare")
    assisted = compare(prepared)
    assert calls == [raw, raw]
    choice = {"request": raw, "request_fingerprint": data["request_fingerprint"],
              "panel_selection_fingerprint": assisted["panel_selection_fingerprint"]}
    params = {"expected_revision": prepared["revision"], "request": {
        "source": "显式选取当前资料库的静态参考面板", "characters": [{"id": "test", "panel_reference": choice}]}}
    stale = deepcopy(params)
    stale["request"]["characters"][0]["panel_reference"]["panel_selection_fingerprint"] = "0" * 64
    before = call(worker, "candidate.read", scope=scope)
    error = worker.dispatch(req("candidate.fill", stale, scope=scope, op="old"))["error"]
    assert error["details"]["writes"] is False
    assert call(worker, "candidate.read", scope=scope) == before
    filled = call(worker, "candidate.fill", params, scope=scope, op="adopt")
    assert len(filled["panel_selections"]) == 1
    assert filled["panel_selections"][0]["warnings"] == data["warnings"]
    after = call(worker, "candidate.read", scope=scope)["plan"]
    stats = after["manual_template"]["characters"][0]["stats"]
    assert stats == data["reference_panel"]
    assert stats["dmg_bonus"]["electro"] > 0 and stats["healing_bonus"] > 0
    assert after["equipment_inputs"]["test"]["panel_provenance"]["reference_request"] == raw
    with worker.jobs.database_read_scope():
        compared, = compare_plan_panels(after, worker.database)
    assert compared["state"] == "compared" and not compared["differences"]

    def review():
        owner = worker.scopes[scope]
        draft = worker.jobs.candidate(owner)
        with worker.jobs.connection() as db:
            db.execute("BEGIN")
            db.execute("PRAGMA query_only = ON")
            return panel_review(db, owner, draft)

    monkeypatch.setattr(selection, "reference_panel", lambda *_: pytest.fail("read should not recalculate"))
    checked = review()
    assert checked["status"] == "matched" and checked["selected_count"] == 1, checked
    row, = checked["characters"]
    assert row["selection_revision"] == filled["revision"] and row["selection_input_sha256"] == filled["input_sha256"]
    assert row["artifacts"] == raw["artifacts"] and row["differences"] == []
    adjusted = nextafter(stats["atk"], inf)
    patched = call(worker, "candidate.change", {"action": "patch", "expected_revision": filled["revision"],
                   "request": {"operations": [{"op": "replace", "path": "/manual_template/characters/0/stats/atk",
                                               "value": adjusted}]}}, scope=scope, op="adjust")
    changed = review()
    assert changed["changed_count"] == changed["difference_count"] == 1
    row, = changed["characters"]
    assert row["differences"] == [{"stat": "atk", "selected": stats["atk"], "current": adjusted}]
    assert row["source_state"] == row["equipment_state"] == "matched"
    assert call(worker, "candidate.read", scope=scope)["revision"] == patched["revision"]
    call(worker, "candidate.change", {"action": "restore", "expected_revision": patched["revision"],
         "request": {"revision": filled["revision"]}}, scope=scope, op="return")
    assert review() == checked

    # Re-select a panel from the real snapshot after the draft has been restored.
    monkeypatch.setattr(selection, "reference_panel", reference_panel)
    updated = deepcopy(raw)
    updated["artifacts"]["goblet"] = "FIGHT_PROP_ATTACK_PERCENT"
    updated["substats"] = [{"prop_type": "FIGHT_PROP_CHARGE_EFFICIENCY", "count": 3,
                            "value_per_roll": .055, "source": "平均档"}]
    lookup = call(worker, "data.query", {"view": "panel", "request": updated}, scope=scope)
    new_spec = {"id": "test", "panel_reference": {"request": updated,
                "request_fingerprint": lookup["data"]["request_fingerprint"],
                "panel_selection_fingerprint": lookup["panel_selection_fingerprint"]}}
    prior = call(worker, "candidate.read", scope=scope)
    payload = {"expected_revision": prior["revision"], "request": {
        "source": "新杯子与充能", "characters": [new_spec]}}
    refusal = worker.dispatch(req("candidate.fill", payload, scope=scope, op="strict"))["error"]
    new_spec["expected_panel"] = checked["characters"][0]["expected_panel"]
    assert refusal["details"]["expected_panel"] == new_spec["expected_panel"]
    assert call(worker, "candidate.read", scope=scope) == prior
    for invalid in (new_spec, {"id": "unknown", "stats": {}}):
        bad = deepcopy(payload)
        bad["request"]["characters"].append(invalid)
        assert "error" in worker.dispatch(req("candidate.fill", bad, scope=scope, op="bad_edit"))
        assert call(worker, "candidate.read", scope=scope) == prior
    preview = call(worker, "candidate.fill", {**payload, "preview": True}, scope=scope)
    assert call(worker, "candidate.read", scope=scope) == prior
    assert preview["panel_selections"][0]["replacement"]["differences"]
    committed = call(worker, "candidate.fill", payload, scope=scope, op="switch")
    assert committed["panel_selections"] == preview["panel_selections"]
    assert committed["revision"] == prior["revision"] + 1
    actual = call(worker, "candidate.read", scope=scope)["plan"]
    incoming = lookup["data"]["reference_panel"]
    assert actual["manual_template"]["characters"][0]["stats"] == incoming
    assert actual["rotation_model"]["characters"][0]["energy_recharge"] == incoming["energy_recharge"]
    assert actual["equipment_inputs"]["test"]["panel_provenance"]["reference_request"] == updated
    choice, = review()["characters"]
    assert choice["state"] == "matched" and choice["expected_panel"] != new_spec["expected_panel"]
    assert choice["selection_revision"] == committed["revision"]
    assert call(worker, "candidate.fill", payload, scope=scope, op="switch") == committed
