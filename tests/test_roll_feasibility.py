import copy

from genshin_app.equipment.roll_feasibility import aggregate_roll_feasibility


def construction(main="FIGHT_PROP_ELEMENT_MASTERY", level=20):
    return {"rarity": 5, "level": level, "sands": main, "goblet": main, "circlet": main}


def roll(prop, count):
    return {"prop_type": prop, "count": count, "value_per_roll": 1, "source": "explicit test"}


def test_three_em_mains_cannot_have_35_em_subrolls_without_changing_inputs():
    mains, rolls = construction(), [roll("FIGHT_PROP_ELEMENT_MASTERY", 35)]
    before = copy.deepcopy((mains, rolls))
    out = aggregate_roll_feasibility(mains, rolls)
    assert out["status"] == "infeasible"
    assert out["issues"][0]["maximum"] == 12
    assert out["issues"][0]["available_slots"] == ["flower", "feather"]
    assert (mains, rolls) == before


def test_duplicate_rows_share_capacity_not_independent_roll_limits():
    out = aggregate_roll_feasibility(construction(), [roll("FIGHT_PROP_ELEMENT_MASTERY", 7)] * 2)
    assert out["status"] == "infeasible"
    assert out["issues"][0]["requested"] == 14


def test_fractional_crit_balancing_remains_a_bound_not_item_proof():
    out = aggregate_roll_feasibility(construction(), [roll("FIGHT_PROP_CRITICAL", 13.3),
                                                     roll("FIGHT_PROP_CRITICAL_HURT", 16.7)])
    assert out["status"] == "bounds_passed"
    assert out["proof_scope"] == "necessary_aggregate_bounds_not_item_allocation"


def test_early_artifact_levels_and_non_substat_properties_are_explained():
    out = aggregate_roll_feasibility(construction(level=0), [roll("FIGHT_PROP_CRITICAL", 6)])
    assert out["issues"][0]["maximum"] == 5
    out = aggregate_roll_feasibility(construction(), [roll("FIGHT_PROP_FIRE_ADD_HURT", 1)])
    assert out["status"] == "infeasible"
    assert out["issues"][0]["maximum"] == 0


def test_missing_template_and_unreviewed_rarity_are_unknown_not_illegal():
    assert aggregate_roll_feasibility(None, [])['status'] == "unknown"
    other = {**construction(), "rarity": 4}
    assert aggregate_roll_feasibility(other, [])['status'] == "unknown"


def test_two_crit_types_cannot_count_unrelated_initial_lines_as_upgrades():
    mains = {**construction(), "circlet": "FIGHT_PROP_CRITICAL"}
    out = aggregate_roll_feasibility(mains, [roll("FIGHT_PROP_CRITICAL", 17), roll("FIGHT_PROP_CRITICAL_HURT", 18)])
    assert out["status"] == "infeasible"
    assert out["requested_type_slot_upper_bounds"] == [7, 7, 7, 7, 6]
    assert out["issues"][0]["maximum_allocatable_upper_bound"] == 34


def test_few_initial_lines_can_preclude_an_otherwise_admissible_42_roll_panel():
    mains = {**construction("FIGHT_PROP_ATTACK_PERCENT"), "circlet": "FIGHT_PROP_CRITICAL"}
    rolls = [roll("FIGHT_PROP_ATTACK_PERCENT", 1), roll("FIGHT_PROP_CRITICAL", 14),
             roll("FIGHT_PROP_CRITICAL_HURT", 24), roll("FIGHT_PROP_CHARGE_EFFICIENCY", 3)]
    out = aggregate_roll_feasibility(mains, rolls)
    assert out["authority"] == "advisory_only" and out["status"] == "infeasible"
    issue, = out["issues"]
    assert issue["code"] == "initial_line_capacity_exceeded"
    assert issue["initial_upper_bound"] == 13 and issue["upgrade_upper_bound"] == 25
    assert issue["maximum"] == 38 and issue["requested"] == 42
    # Same total, but five initial EM lines are possible.
    rolls[0] = roll("FIGHT_PROP_ELEMENT_MASTERY", 5)
    rolls[2]["count"] = 20
    assert aggregate_roll_feasibility(mains, rolls)["status"] == "bounds_passed"


def test_initial_line_bound_merges_duplicates_and_respects_fractional_panels():
    mains = {**construction("FIGHT_PROP_HP_PERCENT"), "circlet": "FIGHT_PROP_CRITICAL_HURT"}
    rows = [roll("FIGHT_PROP_HP_PERCENT", 1), roll("FIGHT_PROP_CRITICAL_HURT", 14),
            roll("FIGHT_PROP_CRITICAL", 24), roll("FIGHT_PROP_DEFENSE", 1),
            roll("FIGHT_PROP_DEFENSE", 2)]
    assert aggregate_roll_feasibility(mains, rows)["issues"][0]["initial_by_stat"]["FIGHT_PROP_DEFENSE"] == 3
    rows[0]["count"] = 0.5
    assert aggregate_roll_feasibility(mains, rows)["status"] == "bounds_passed"
