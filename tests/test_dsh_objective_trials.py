"""Fixed fixtures exercise the real panel selection, ordinary editor and two-Q engine."""
from contextlib import nullcontext
from copy import deepcopy
from statistics import fmean

import pytest

from genshin_app.dsh_plugin_worker import objective_trials as trials
from genshin_app.dsh_plugin_worker import objective_trials_options as options
from genshin_app.dsh_plugin_worker import objective_trials_rolls as rolls
from genshin_app.dsh_plugin_worker.panel_selection import resolve_panel
from genshin_app.equipment.files import fingerprint, input_view, json_bytes
from genshin_app.equipment.panel_reference import reference_panel
from genshin_db import equipment_queries, queries
from genshin_engine.execution_control import execution_control_scope
from tests.test_dsh_plugin_worker_panel import example as example  # noqa: PLC0414
from tests.test_energy_trials import plan as two_q
from tests.test_panel_reference import source as source  # noqa: PLC0414

ATK = "FIGHT_PROP_ATTACK_PERCENT"
CR, CD, ER = options.CR, options.CD, options.ER
RATES = {ATK: .0495, CR: .033, CD: .066, ER: .055}


@pytest.fixture
def build(example, monkeypatch):
    path, template, spec, _ = example
    gear = template["equipment_inputs"]["actor"]
    gear["weapon"].update(selected_by="agent", refinements=[])
    gear.update(artifact_sets=[], source_refs=[{"kind": "manual", "note": "Synthetic test only"}])
    monkeypatch.setattr(queries, "get_weapon_detail", lambda *a, **kw: {
        "weapon": {"id": 1, "weapon_type": "synthetic"}, "effects": [],
        "annotations": [], "data_version": gear["data_version"]})
    monkeypatch.setattr(equipment_queries, "equipment_read_session", nullcontext)
    monkeypatch.setattr(options, "get_codex_substat_tiers", lambda *a: {
        "state": "ready", "tiers": {p: [v] for p, v in RATES.items()}})

    def prepare(counts=None, *, income=5, crit=30, total=40):
        raw = deepcopy(spec["panel_reference"]["request"])
        raw.pop("static_contributions")
        raw["artifact_sets"] = []
        raw["budget"] = {"total": total, "crit_total": crit}
        counts = counts or {ATK: 3, CR: 10, CD: 7, ER: 4}
        raw["substats"] = [{"prop_type": prop, "count": n, "value_per_roll": RATES[prop],
                            "source": "synthetic mean"} for prop, n in counts.items()]
        panel = reference_panel(path, raw)["reference_panel"]
        plan = two_q()
        plan["manual_template"]["characters"][0]["stats"] = panel
        plan["rotation_model"]["characters"][0]["energy_recharge"] = panel["energy_recharge"]
        plan["rotation_model"]["events"][0]["amounts"]["a"] = income
        plan["rotation_model"]["damage_report"] = {"contract": "damage-report-window-v1", "mode": "explicit", "end": 8}
        plan["equipment_inputs"]["a"] = {**deepcopy(gear), "panel_provenance": {
            "origin": "agent_constructed", "entered_by": "agent", "reference_request": raw}}
        return plan, path

    return prepare


def test_actual_same_budget_comparison_and_manual_reselect(build):
    plan, path = build()
    before = deepcopy(plan)
    actual = trials.suggest_trials(plan, path, window=8, energy_intent="multi_round_legal")
    assert plan == before
    assert actual["status"] == "compared", actual
    assert actual["tested"] == 3 and actual["actor"] == "a" and actual["window"] == 8
    assert actual["source_input_fingerprint"] == fingerprint(input_view(before))
    assert actual["reason"] == "improved" and actual["candidate_effect"] == "none"
    best = actual["best"]
    assert best["from_prop"] == ER and best["rolls"] == 2
    assert sum(actual["baseline"]["counts"].values()) == sum(best["counts"].values()) == 24
    assert best["energy_recharge"] == pytest.approx(1.11)
    assert best["dps"] * 8 == pytest.approx(best["total_damage"])
    assert best["delta"] == pytest.approx(best["total_damage"] - actual["baseline"]["total_damage"])
    assert best["total_damage"] == max(t["total_damage"] for t in actual["trials"] if t["status"] == "comparable")
    request = deepcopy(plan["equipment_inputs"]["a"]["panel_provenance"]["reference_request"])
    for item in request["substats"]:
        item["count"] = best["counts"][item["prop_type"]]
    selection = {key: best[key] for key in ("request_fingerprint", "panel_selection_fingerprint")}
    stats, _, summary = resolve_panel(plan, {"id": "a", "expected_panel": best["expected_panel"],
                                           "panel_reference": {"request": request, **selection}}, path)
    assert stats["energy_recharge"] == best["energy_recharge"]
    assert summary["budget"]["used"] == 24
    assert plan == before and len(json_bytes(actual)) < 8192


def test_recheck_after_income_change_never_scores_a_missed_burst(build):
    plan, path = build(income=4.55)
    initial = trials.suggest_trials(plan, path, actor="a", limit=2)
    assert initial["reason"] == "no_comparable_trial", initial
    assert initial["best"] is None and initial["baseline"]["bursts"] == 2
    assert [r["rolls"] for r in initial["trials"]] == [1, 2]
    for choice in initial["trials"]:
        assert choice["issue"] == "insufficient_energy" and "dps" not in choice
        assert choice["shortfall"]["action_id"] == "q2"
        assert choice["shortfall"]["deficit"] == pytest.approx(10 - 4.55 * (1 + choice["energy_recharge"]))
    plan["rotation_model"]["events"][0]["amounts"]["a"] = 5
    updated = trials.suggest_trials(plan, path, actor="a", limit=2)
    assert updated["reason"] == "improved" and updated["best"]["rolls"] == 2
    assert updated["source_input_fingerprint"] != initial["source_input_fingerprint"]
    assert updated["baseline"]["total_damage"] == initial["baseline"]["total_damage"]


def test_crit_cap_and_overflow_keep_same_crit_and_total(build):
    plan, path = build({CR: 21, CD: 4, ATK: 2}, crit=25)
    data = trials.suggest_trials(plan, path, limit=1)
    assert data["reason"] == "improved", data
    assert data["baseline"]["crit_rate"] > 1
    assert data["best"]["counts"] == {CR: 20, CD: 5, ATK: 2}
    assert data["best"]["rolls"] == 1
    assert data["best"]["total_damage"] > data["baseline"]["total_damage"]


def test_one_further_exchange_follows_the_resource_boundary_without_growing_trial_budget(build):
    plan, path = build({CR: 10, CD: 7, ER: 6, ATK: 3}, income=8.8)
    plan["rotation_model"]["energy_recharge_windows"] = []
    original = deepcopy(plan)
    result = trials.suggest_trials(plan, path, limit=2)
    assert result["status"] == "compared", result
    assert [r["rolls"] for r in result["trials"]] == [1, 3]
    assert result["best"]["rolls"] == 3 and result["tested"] == 2
    assert result["best"]["energy_recharge"] == pytest.approx(1.165)
    assert plan == original
    plan["rotation_model"]["events"][0]["amounts"]["a"] = 10
    more = trials.suggest_trials(plan, path, limit=2)
    assert more["tested"] == 2 and more["best"]["rolls"] == 6
    # Leave precisely enough income at the starting rate. A second attempt
    # to cut ER would repeat the same failure. Compare a crit swap instead.
    plan["rotation_model"]["events"][0]["amounts"]["a"] = 7.53
    tight = trials.suggest_trials(plan, path, limit=2)
    assert tight["tested"] == 2 and tight["status"] == "compared"
    assert tight["trials"][0]["issue"] == "insufficient_energy"
    assert tight["trials"][1]["status"] == "comparable"
    assert tight["trials"][1]["energy_recharge"] == tight["baseline"]["energy_recharge"]


def test_one_roll_local_result_matches_all_independently_built_legal_points(build):
    """For a single crit roll in either direction, the reference domain has three points."""
    points = {}
    for cr in (20, 21, 22):
        panel, path = build({CR: cr, CD: 25 - cr, ATK: 2}, crit=25)
        # Build each configuration from scratch. Read only its unedited baseline,
        # without using the optimizer's own choice, operations or scoring helper.
        reference = trials.trial_energy_recharge(
            panel, path, {"trials": [{"id": "control", "stats": {"a": {"energy_recharge": 1.1}}}]},
            energy_intent="multi_round_legal")["trials"][0]
        assert reference["id"] == "baseline"
        assert reference["energy_qualification"]["execution_passed"]
        points[cr] = reference["tested_damage_summary"]["total_damage"]
    plan, path = build({CR: 21, CD: 4, ATK: 2}, crit=25)
    actual = trials.suggest_trials(plan, path, limit=1, energy_intent="multi_round_legal")
    assert actual["best"]["counts"][CR] == max(points, key=points.get) == 20
    assert actual["best"]["total_damage"] == pytest.approx(max(points.values()))


def test_crit_limit_and_missing_er_use_only_a_compatible_tier(build):
    plan, path = build({CR: 10, CD: 7, ATK: 3}, crit=17)
    data = trials.suggest_trials(plan, path)
    assert data["status"] == "compared", data
    [candidate] = [r for r in data["trials"] if r["to_prop"] == ER]
    assert candidate["add_substat"]["value_per_roll"] == RATES[ER]
    assert candidate["energy_recharge"] == pytest.approx(1.055)
    assert all(r["to_prop"] not in (CR, CD) or r["from_prop"] in (CR, CD) for r in data["trials"])
    assert ER not in data["baseline"]["counts"]
    assert not any(s["prop_type"] == ER for s in plan["equipment_inputs"]["a"]["panel_provenance"]["reference_request"]["substats"])
    assert not options._extra_rates(path, {CR: .045, CD: .066})


def test_saturated_crit_limit_redirects_er_to_existing_attack(build):
    plan, path = build(crit=17)
    result = trials.suggest_trials(plan, path, limit=1)
    assert result["reason"] == "improved", result
    assert result["best"]["from_prop"] == ER and result["best"]["to_prop"] == ATK
    assert result["best"]["counts"] == {ATK: 4, CR: 10, CD: 7, ER: 3}


def test_lower_first_score_does_not_hide_a_later_improvement(build, monkeypatch):
    plan, path = build()
    execute = trials.trial_energy_recharge

    def dip(*args, **kwargs):
        result = execute(*args, **kwargs)
        baseline, first, _ = result["trials"]
        for key in ("total_damage", "dps"):
            first["tested_damage_summary"][key] = baseline["tested_damage_summary"][key] * .99
        return result

    monkeypatch.setattr(trials, "trial_energy_recharge", dip)
    result = trials.suggest_trials(plan, path, limit=2)
    assert result["trials"][0]["delta"] < 0 < result["best"]["delta"]
    assert result["best"]["id"] == result["trials"][1]["id"]


def test_auto_actor_skips_a_stale_higher_priority_choice_but_explicit_never_falls_back(build):
    plan, path = build()
    gear = plan["equipment_inputs"]["a"]
    plan["equipment_inputs"]["other"] = deepcopy(gear)
    plan["manual_template"]["characters"].insert(0, {
        "id": "other", "level": 90, "stats": {**plan["manual_template"]["characters"][0]["stats"], "crit_rate": 1.5}})
    plan["rotation_model"]["characters"].append({**plan["rotation_model"]["characters"][0], "id": "other"})
    snapshot = trials.database_snapshot(path)
    assert options.alternatives(plan, path, snapshot, None, 1)[0] == "a"
    assert options.alternatives(plan, path, snapshot, "other", 1) is None


def test_legacy_period_must_match_duration_and_requested_denominator(build):
    plan, path = build()
    del plan["rotation_model"]["damage_report"]
    assert trials.suggest_trials(plan, path, window=10, limit=1)["status"] == "compared"
    assert trials.suggest_trials(plan, path, window=8)["reason"] == "window_unverified"
    plan["manual_template"]["loop_duration"] = 8
    assert trials.suggest_trials(plan, path)["reason"] == "window_unverified"


def test_invalid_baseline_is_not_a_score_to_beat(build):
    plan, path = build(income=3)
    data = trials.suggest_trials(plan, path)
    assert data["reason"] == "baseline_unverified" and data["best"] is None
    assert data["baseline"]["issue"] == "insufficient_energy" and "dps" not in data["baseline"]
    assert "delta" not in data["baseline"]


@pytest.mark.parametrize("what", [
    "user", "no_reference", "actor", "level", "panel", "er", "weapon", "version", "budget", "crit",
    "fractional", "duplicate", "unplaceable", "window", "automatic", "missing_db", "limit", "boolean_time",
])
def test_unknown_or_locked_input_skips_without_testing(build, monkeypatch, what, tmp_path):
    plan, path = build()
    gear = plan["equipment_inputs"]["a"]
    raw = gear["panel_provenance"]["reference_request"]
    query = {}
    if what == "user":
        gear["panel_provenance"]["entered_by"] = "user"
    elif what == "no_reference":
        gear.pop("panel_provenance")
    elif what == "actor":
        query["actor"] = "unknown"
    elif what == "level":
        plan["manual_template"]["characters"][0]["level"] = 100
    elif what == "panel":
        plan["manual_template"]["characters"][0]["stats"]["atk"] += .1
    elif what == "er":
        plan["rotation_model"]["characters"][0]["energy_recharge"] += .1
    elif what == "weapon":
        gear["weapon"]["refinement"] = 1
    elif what == "version":
        gear["data_version"]["built_at"] = "outdated"
    elif what == "budget":
        raw["budget"]["total"] = 23
    elif what == "crit":
        raw["budget"]["crit_total"] = 16
    elif what == "fractional":
        plan, path = build({ATK: 1.5, CR: 3.5})
    elif what == "duplicate":
        raw["substats"].append({**raw["substats"][0], "count": 0})
    elif what == "unplaceable":
        plan, path = build({ATK: 25, CR: 3})
    elif what == "window":
        query["window"] = 7
    elif what == "automatic":
        plan["rotation_model"]["damage_report"].update(mode="last_active_damage")
    elif what == "missing_db":
        path = tmp_path / "missing.db"
    elif what == "limit":
        query["limit"] = 64
    elif what == "boolean_time":
        query["window"] = True
    before = deepcopy(plan)
    monkeypatch.setattr(trials, "trial_energy_recharge", lambda *a, **kw: pytest.fail("engine was called"))
    data = trials.suggest_trials(plan, path, **query)
    assert plan == before and data["status"] == "skipped" and data["best"] is None


def test_timeout_and_caller_cancellation_do_not_start_trials(build, monkeypatch):
    plan, path = build()
    monkeypatch.setattr(trials, "trial_energy_recharge", lambda *a, **kw: pytest.fail("engine was called"))
    flag = [False]
    with execution_control_scope(lambda: flag[0]):
        flag[0] = True
        assert trials.suggest_trials(plan, path)["reason"] == "cancelled"
    monkeypatch.setattr(trials, "_SECONDS", 0)
    assert trials.suggest_trials(plan, path)["reason"] == "timeout"


@pytest.mark.parametrize("edit", [
    "old_db", "old_input", "other_candidate", "cancelled", "denominator", "cutoff", "qualification", "tie",
])
def test_cross_check_scope_qualification_and_denominator(build, monkeypatch, edit):
    plan, path = build()
    execute = trials.trial_energy_recharge

    def altered(*args, **kwargs):
        answer = execute(*args, **kwargs)
        base, changed = answer["trials"]
        if edit == "old_db":
            monkeypatch.setattr(trials, "database_snapshot", lambda p: {"release": "later"})
        elif edit == "old_input":
            answer["source_input_fingerprint"] = "b" * 64
        elif edit == "other_candidate":
            changed["input_fingerprint"] = base["input_fingerprint"]
        elif edit == "cancelled":
            answer["status"] = "cancelled"
        elif edit == "denominator":
            changed["tested_damage_summary"]["dps"] *= 2
        elif edit == "cutoff":
            changed["energy"]["report_cutoff"]["t"] -= 1
        elif edit == "qualification":
            changed["energy_qualification"]["execution_passed"] = False
        elif edit == "tie":
            changed["tested_damage_summary"] = base["tested_damage_summary"]
        return answer

    monkeypatch.setattr(trials, "trial_energy_recharge", altered)
    result = trials.suggest_trials(plan, path, limit=1)
    if edit == "tie":
        assert result["best"]["id"] == "baseline" and result["reason"] == "keep_baseline"
    else:
        assert result["status"] in ("cancelled", "inconclusive") and result["best"] is None


def test_piece_witness_for_dense_integer_rolls_and_hard_failures(monkeypatch):
    em = "FIGHT_PROP_ELEMENT_MASTERY"
    artifacts = {"rarity": 5, "level": 20, "sands": ATK, "goblet": "FIGHT_PROP_FIRE_ADD_HURT", "circlet": CR}
    counts = {ATK: 10, CR: 9, CD: 9, ER: 5, em: 9}
    witness = rolls.allocation(artifacts, counts)
    assert witness is not None
    props, rows = witness["properties"], witness["slots"]
    assert tuple(rows) == rolls.SLOTS
    for key, row in rows.items():
        n = sum(v > 0 for v in row)
        assert n <= 4 and sum(row) - n <= 5
        if n == 4:
            assert sum(row) == 9
        if artifacts.get(key) in props:
            assert row[props.index(artifacts[key])] == 0
    assert {p: sum(row[i] for row in rows.values()) for i, p in enumerate(props)} == counts
    assert rolls.allocation(artifacts, {ATK: 1, CR: 14, CD: 24, ER: 3}) is None
    assert rolls.allocation(artifacts, {CR: 25}) is None
    assert rolls.allocation(artifacts, {CR: .5}) is None
    monkeypatch.setattr(rolls, "_WORK_LIMIT", 1)
    assert rolls.allocation(artifacts, counts) is None


def test_fixed_release_snapshot_with_a_fictional_two_burst_rotation(accepted_source_database):
    """Use unrelated release identities. The action data are engineering assumptions only."""
    db = accepted_source_database
    if not db.is_file():
        pytest.skip("local release database not available")
    with equipment_queries.immutable_database_scope(db):
        tiers = equipment_queries.get_codex_substat_tiers(db, 5)["tiers"]
        raw = {"db_character_id": 10000003, "level": 90, "weapon": {
            "weapon_id": 11101, "level": 1, "ascension": 0, "refinement": 1},
            "artifacts": {"rarity": 5, "level": 20, "sands": ATK, "goblet": "FIGHT_PROP_ICE_ADD_HURT",
                          "circlet": CR},
            "substats": [{"prop_type": p, "count": n, "value_per_roll": fmean(tiers[p]), "source": "catalog mean"}
                         for p, n in ((CR, 10), (CD, 7), (ATK, 3))], "budget": {"total": 26, "crit_total": 20}}
        ref = reference_panel(db, raw)
        assert ref["missing_inputs"] == []
        panel = ref["reference_panel"]
        plan = two_q()
        plan["manual_template"]["characters"][0]["stats"] = panel
        plan["rotation_model"]["characters"][0]["energy_recharge"] = panel["energy_recharge"]
        plan["rotation_model"]["events"][0]["amounts"]["a"] = 5
        plan["rotation_model"]["damage_report"] = {"contract": "damage-report-window-v1", "mode": "explicit", "end": 9}
        plan["equipment_inputs"]["a"] = {"mode": "panel", "panel_policy": "static_included",
            "character_ref": {"db_character_id": raw["db_character_id"], "version_line": "release"},
            "weapon": {**raw["weapon"], "selected_by": "agent", "refinements": []},
            "artifact_sets": [], "source_refs": [{"kind": "manual", "note": "synthetic two Q"}],
            "data_version": ref["weapon_basis"]["data_version"], "panel_provenance": {
                "origin": "agent_constructed", "entered_by": "agent", "reference_request": raw}}
        original = deepcopy(plan)
        result = trials.suggest_trials(plan, db, window=9)
        assert plan == original
        assert result["status"] == "compared", result
        assert result["tested"] == 3
        added = next(row["add_substat"] for row in result["trials"] if row["to_prop"] == ER)
        assert added["value_per_roll"] == fmean(tiers[ER])
        assert sum(result["best"]["counts"].values()) == 20
