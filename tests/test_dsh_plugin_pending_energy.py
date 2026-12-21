"""A provisional deficit must never certify a pending, stale or incomplete draft."""
from __future__ import annotations

from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker.energy_sources import pending_energy_gap
from genshin_app.equipment.files import fingerprint
from genshin_app.rotation_check import check_document, preflight_with_composition
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import bind, call
from tests.test_plan_mechanics import native as bound_plan
from tests.test_plan_mechanics import review
from tests.test_rotation_preflight_bindings import burst_fixture


def pending(energy):
    plan = burst_fixture(energy)
    other = bound_plan()
    for name in ("initial_state", "rules"):
        plan["mechanics_model"][name] = other["mechanics_model"][name]
    plan["effect_bindings"] = other["effect_bindings"]
    return plan


def test_one_composition_and_read_only_hint_do_not_promote_coverage(worker, monkeypatch):
    from genshin_app import equipment

    scope = bind(worker)
    plan = pending(9.75)
    baseline = check_document(plan, worker.database, preflight=True)
    created = call(worker, "candidate.edit", {"expected_revision": 0, "plan": plan}, scope=scope, op="initial")
    before = call(worker, "candidate.read", scope=scope)
    original, calls = equipment.compose_equipment_plan, []

    def track(*args, **kwargs):
        calls.append(1)
        return original(*args, **kwargs)

    monkeypatch.setattr(equipment, "compose_equipment_plan", track)
    result = call(worker, "candidate.preflight", scope=scope)
    assert calls == [1]
    assert result["revision"] == created["revision"] and result["input_sha256"] == created["input_sha256"]
    assert result["preflight"] == baseline and not baseline["event_log"]
    assert all(item["status"] == "not_checked" for item in baseline["preflight"]["checks"].values())
    assert not result.get("energy_review")
    gap = result["pending_energy_gap"]
    assert "shortfall_window" not in result
    assert gap["shortfall_window"]["credits"] == []
    assert gap["shortfall_window"]["deficit"] == .25
    assert gap["acceptance_effect"] == "none" and not gap["mechanics_executed"]
    assert gap["first_shortfall"] == {
        "id": "spend", "action_id": "cast", "character": "a", "cycle": 0, "t": 0,
        "before": 9.75, "required": 10, "amount": 10, "deficit": .25,
    }
    assert call(worker, "candidate.read", scope=scope) == before
    assert before["plan"]["effect_bindings"][0]["coverage"]["state"] == "unreviewed"

    review(plan, worker.database)
    call(worker, "candidate.edit", {"expected_revision": created["revision"], "plan": plan},
         scope=scope, op="reviewed")
    verified = call(worker, "candidate.preflight", scope=scope)
    assert "pending_energy_gap" not in verified
    assert verified["shortfall_window"] == gap["shortfall_window"]
    formal = verified["preflight"]["preflight"]["checks"]["declared_energy"]
    assert formal["status"] == "failed" and formal["first_issue"]["deficit"] == .25


def test_no_gap_is_not_a_success_receipt(tmp_path):
    check, report = preflight_with_composition(pending(10), tmp_path / "unused.db")
    before = deepcopy((check, report))
    assert pending_energy_gap(report, check) is None
    assert (check, report) == before
    assert check["preflight"]["checks"]["declared_energy"]["status"] == "not_checked"


@pytest.mark.parametrize("case", ["missing", "mixed", "other_blocker", "stale", "mismatch", "no_er", "no_model"])
def test_nonmatching_or_ambiguous_ledger_is_never_used(tmp_path, monkeypatch, case):
    from genshin_engine import rotation
    check, report = preflight_with_composition(pending(9.75), tmp_path / "unused.db")
    assert pending_energy_gap(report, check)
    monkeypatch.setattr(rotation, "check_rotation", lambda *args: pytest.fail("ambiguous input replayed"))
    if case == "missing":
        report = None
    elif case == "mixed":
        report["missing_inputs"].append({"code": "missing_input"})
    elif case == "other_blocker":
        report["task_capability"]["blocking"].append({"code": "missing_input"})
    elif case == "stale":
        check["input_fingerprint"] = "f" * 64
    elif case == "mismatch":
        report["plan"]["manual_template"]["characters"][0]["stats"]["energy_recharge"] = 1.5
    elif case == "no_er":
        report["compiled_rotation_model"]["characters"][0].pop("energy_recharge")
        report["compiled_rotation_model_fingerprint"] = fingerprint(report["compiled_rotation_model"])
    elif case == "no_model":
        report.pop("compiled_rotation_model")
    assert pending_energy_gap(report, check) is None
