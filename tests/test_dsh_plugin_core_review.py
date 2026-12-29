"""Advisory review is about how an input is evaluated, never whether it is legal to submit."""
from copy import deepcopy
import random

import pytest

from genshin_app.dsh_plugin_worker.damage_review import damage_entry, damage_examples
from genshin_app.dsh_plugin_worker.decisive_income import decisive_income, income_page
from genshin_engine.energy_credit import plan_energy_gain
from tests.test_dsh_plugin_fill import declaration, prepared_board, worker  # noqa: F401
from tests.test_dsh_plugin_worker import bind, call


def manual(system="stellar", kind="stellar_superconduct", **fields):
    return {"damage_system": system, "reaction": {"type": kind, **fields}}


def plan(*hits):
    return {"manual_template": {"hits": list(hits)}}


@pytest.mark.parametrize("hit,mode,coef", [
    (manual(), "default_layers", 1),
    (manual(layers=0), "fixed_layers", 1),
    (manual(layers=8), "fixed_layers", 1.8),
    (manual(layers=8, factor=1.1), "explicit_factor", 1.1),
    (manual("lunar", "lunar_electro"), "constant", 3),
    (manual("transformative", "bloom"), "constant", 2),
    (manual("classic", "amplify", factor=1.5), "amplify", 1.5),
    (manual("classic", "amplify"), "unresolved", None),
    (manual(layers=False), "unresolved", None),
    (manual(factor=-1), "unresolved", None),
    ({"damage_system": "stellar"}, "unresolved", None),
    ({"damage_system": "classic"}, "ordinary", None),
])
def test_formula_routes_distinguish_explicit_assumptions_and_engine_defaults(hit, mode, coef):
    p = plan(None, hit, hit)
    receipt = damage_entry({}, p)["damage_entry"]
    g, = receipt["groups"]
    assert g["first"] == "/manual_template/hits/1" and g["declarations"] == 2
    assert g["mode"] == mode
    if coef is None:
        assert "factor" not in g
    else:
        assert g["factor"] == pytest.approx(coef)
    assert ("未给 reaction.layers" in receipt["check"]) == (mode == "default_layers")
    assert not damage_entry(p, plan(hit, hit, {**hit, "multiplier": 23}))
    assert receipt["acceptance_effect"] == "none"


def test_dynamic_and_manual_are_separate_even_with_identical_reaction_type():
    p = plan(manual())
    new = deepcopy(p)
    new["mechanics_model"] = {"special_reaction_model": {
        "handler_bindings": {"stellar_superconduct": {"contract": "test"}}},
        "special_reaction_events": [{"kind": "direct_stellar_damage", "ability_profile": {
            "parameters": {"reaction_type": "stellar_superconduct"}}}]}
    dynamic = damage_entry(p, new)["damage_entry"]
    group, = dynamic["groups"]
    assert group["mode"] == "dynamic" and group["handler_declared"] and "factor" not in group
    assert "按 0 层" not in dynamic["check"]
    # Just adding a handler never rewrites the manual prototype.
    assert damage_entry({}, new)["damage_entry"]["groups"][0]["mode"] == "default_layers"
    assert damage_entry(p, plan(manual(layers=0)))["damage_entry"]["groups"][0]["mode"] == "fixed_layers"
    assert not damage_entry(None, {"manual_template": {"hits": [5, {"damage_system": []}]}})


def test_extended_document_receipt_is_opt_in_and_does_not_change_edit_or_replay(worker):
    scope = bind(worker)
    assert "candidate.edit.damage_entry.v1" in call(worker, "runtime.hello")["features"]
    args = {"expected_revision": 0, "plan": plan(manual())}
    enhanced = call(worker, "candidate.edit", {**args, "include_damage_entry": True}, scope=scope, op="new")
    plain = call(worker, "candidate.edit", args, scope=scope, op="new")
    assert enhanced["damage_entry"]["groups"][0]["mode"] == "default_layers"
    assert set(plain) == {"revision", "input_sha256"}
    assert call(worker, "candidate.read", scope=scope) == {**plain, "plan": args["plan"]}


def test_worker_fill_preview_commit_and_patch_are_bound_to_input_not_the_previous_receipt(worker):
    scope, current = prepared_board(worker)
    data = declaration(1)
    data["actions"][0]["attacks"][0]["prototype_hit"].update(manual())
    args = {"expected_revision": current["revision"], "request": data}
    preview = call(worker, "candidate.fill", {**args, "preview": True}, scope=scope)
    assert not preview["writes"]
    saved = call(worker, "candidate.fill", args, scope=scope, op="explicit")
    assert saved["damage_entry"] == preview["damage_entry"]
    assert saved["damage_entry"]["groups"][0]["mode"] == "default_layers"
    assert call(worker, "candidate.fill", args, scope=scope, op="explicit") == saved
    update = {"action": "patch", "expected_revision": saved["revision"], "request": {"operations": [
        {"op": "add", "path": "/manual_template/hits/0/reaction/layers", "value": 8}]}}
    adjusted = call(worker, "candidate.change", update, scope=scope, op="layer8")
    assert adjusted["damage_entry"]["groups"][0]["factor"] == pytest.approx(1.8)
    assert call(worker, "candidate.fill", args, scope=scope, op="explicit") == saved


def test_peak_is_within_largest_system_sum_without_double_weighting():
    hits = [dict(id=str(i), t=i, damage_system=system, expected=value, count=99-i, result_weight=0.4,
                 zones={"resistance": .9, "big_mult": 1+i}) for i, (system, value) in enumerate(
                     [("classic", 80), ("lunar", 50), ("lunar", 51)])]
    review = damage_examples(hits, 181)
    main, other = review["examples"]
    assert main["system"] == "lunar" and main["amount"] == 101 and main["sample"]["expected"] == 51
    assert main["ranges"]["big_mult"] == {"min": 2, "max": 3, "rows": 2}
    assert other["sample"]["zones"]["resistance"] == .9
    assert not damage_examples(hits, 182)
    assert not damage_examples([dict(hits[0], expected=float("nan"))], 80)


def ledger(ops, *, capacity=100, start=0):
    model = {"actions": [], "abilities": [], "events": []}
    rows, balance = [], start
    for i, (kind, amount, t) in enumerate(ops):
        key = f"r{i}"
        row = {"id": key, "source_cycle": 0, "status": "passed", "type": kind, "t": t}
        if kind == "action":
            cost, threshold = amount
            assert balance >= max(cost, threshold)
            row.update(character="p", action_id=key, energy_admission={
                "before": balance, "amount": cost, "after": balance - cost})
            model["actions"].append({"id": key, "ability_id": key})
            model["abilities"].append({"id": key, "energy": {"required": threshold, "amount": cost}})
            balance -= cost
        elif kind == "energy_spawn":
            model["events"].append({"id": key, "type": kind, "status": "reference"})
        else:
            sample = plan_energy_gain("p", balance, capacity, amount, frontline="p")
            row["energy"] = [sample]
            balance = sample["after"]
            if kind == "energy_credit":
                row["spawn_id"] = f"r{i-1}"
            else:
                model["events"].append({"id": key, "type": kind, "status": "assumed", "source": "free text"})
        rows.append(row)
    return {"rotation_model": model}, rows


def test_timing_is_not_dependency_overflow_recovers_missing_credit():
    p, log = ledger([("energy_direct", 60, 1), ("energy_direct", 90, 2), ("action", (80, 80), 3)])
    d = decisive_income(p, log)
    item, = d["actors"]
    assert d["decisive_pairs"] == 1 and item["credit_id"] == "r1"
    assert (item["gain"], item["raw"], item["without"], item["deficit"]) == (40, 90, 60, 20)
    assert item["basis"] == "declared" and item["assumption"]
    assert "free text" not in str(d)


def test_single_omissions_can_cross_partial_spend_and_do_not_reuse_an_ineligible_cast():
    p, log = ledger([("energy_direct", 30, 1), ("action", (10, 5), 2), ("action", (10, 65), 3),
                     ("action", (20, 55), 4)], start=50)
    d = decisive_income(p, log)
    item, = d["actors"]
    assert item["cast_t"] == 3 and item["without"] == 40 and item["deficit"] == 25
    assert d["decisive_pairs"] == 1
    log[1]["energy_admission"]["after"] -= 1
    assert not decisive_income(p, log)["actors"]


def test_same_tick_order_source_chain_credit_counts_and_unverified_spend():
    p, log = ledger([("action", (20, 20), 0), ("energy_spawn", 0, 0), ("energy_credit", 20, 0),
                     ("action", (20, 20), 0)], start=20)
    d = decisive_income(p, log)
    item, = d["actors"]
    assert item["action_id"] == "r3" and item["spawn_t"] == 0 and item["basis"] == "declared"
    assert (d["linked_credits"], d["energy_spawn"], d["energy_credit"]) == (1, 1, 1)
    log[1]["resource_cause"] = {"contract": "resource-cause-v1", "origin": 0, "run_id": "0:parent",
                                "source_id": "actual", "owner": "q"}
    item, = decisive_income(p, log)["actors"]
    assert item["basis"] == "executed_parent" and item["provider"] == "q"
    log[1]["source_cycle"] = 1
    d = decisive_income(p, log)
    assert d["linked_credits"] == 0 and d["actors"][0]["basis"] == "unlinked"
    log[3]["status"] = "not_verified"
    assert not decisive_income(p, log)["actors"]


def test_no_global_claim_on_truncated_or_inconsistent_ledger():
    p, log = ledger([("energy_direct", 50, 1), ("action", (50, 50), 2)])
    for field in ["overflow", "after", "before", "gain", "raw"]:
        bad = deepcopy(log)
        del bad[0]["energy"][0][field]
        d = decisive_income(p, bad)
        assert d["unverified"] and not d["actors"]
    log[0]["energy"][0]["character"] = "other"
    assert not decisive_income(p, log)["actors"]
    assert decisive_income(p, None) is None


def test_every_dependency_is_pageable_and_windows_filter_cast_not_income_time():
    p, log = ledger([("energy_direct", 20, 1), ("energy_direct", 30, 2), ("action", (50, 50), 3),
                     ("energy_direct", 10, 4), ("action", (10, 10), 5)])
    records = []
    for offset in range(3):
        part = income_page(p, log, "p", None, offset, 1)
        assert part["decisive_credit_rows"] == 3
        records.extend(part["decisive_credits"])
    assert {(r["credit_t"], r["cast_t"], r["deficit"]) for r in records} == {(1, 3, 20), (2, 3, 30), (4, 5, 10)}
    window = {"from": 2.5, "through": 3}
    assert income_page(p, log, "p", window, 0, 16)["decisive_credit_rows"] == 2
    assert not income_page(p, log, "other", None, 0, 16)


def test_scan_matches_independent_one_credit_replays_with_caps_and_residuals():
    rng = random.Random(3791)
    for _ in range(120):
        ops, balance = [], 10
        for t in range(40):
            if balance and rng.random() < .4:
                amount, need = rng.randint(1, balance), rng.randint(0, balance)
                ops.append(("action", (amount, need), t))
                balance -= amount
            else:
                raw = rng.randint(1, 140)
                ops.append(("energy_direct", raw, t))
                balance = min(100, balance + raw)
        expected = {}
        for i, (event, _, _) in enumerate(ops):
            if event == "action":
                continue
            after = 10
            for j, (kind, amount, _) in enumerate(ops):
                if j == i:
                    continue
                if kind == "action":
                    if after < max(amount):
                        expected[i] = (j, max(amount) - after)
                        break
                    after -= amount[0]
                else:
                    after = min(100, after + amount)
        records = []
        d = decisive_income(*ledger(ops, start=10), collect=records.append)
        assert d["decisive_pairs"] == len(expected)
        assert {item["log_index"]: (item["cast_t"], item["deficit"]) for item in records} == expected
