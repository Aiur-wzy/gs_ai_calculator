"""Decision aids are independent from acceptance and from untrusted source prose."""
import json
from types import SimpleNamespace

import pytest

from genshin_app.dsh_plugin_worker import review_checks as notes
from genshin_app.dsh_plugin_worker.protocol import WorkerError


def test_notes_use_execution_and_do_not_guess_weapon_holders_or_unused_levels():
    levels = {"different_abilities": 7, "items": [
        {"status": "pending"}, {"status": "ready", "declared": {"9": 1}},
        {"status": "pending", "declared": {"6": 2}}]}
    groups = [{"type": "energy_spawn", "source_kind": "weapon", "action_owner": "untrusted", "other_frontline": 2},
              {"type": "energy_direct", "source_kind": "weapon", "other_frontline": 3},
              {"type": "energy_spawn", "source_kind": "ability", "other_frontline": 4}]
    execution = {"energy": {"sources": {"groups": groups}, "burst_samples": {
        "actors": [{"rows": 5, "start_samples": 3}], "unmapped_rows": 1}},
        "hit_outcomes": {"missed": 8, "samples": [{"action_id": "untrusted"}]},
        "buff_coverage": {"mixed_crit_groups": 3}}
    response = notes.summarize(levels, execution)
    assert "untrusted" not in json.dumps(response)
    assert response == {"scope": "current", "version": 1, "acceptance_effect": "none",
                        "counts": {"level_differences": 7, "pending_slots": 1, "weapon_other_frontline": 2,
                                   "missed_contacts": 8, "unsampled_bursts": 3, "mixed_crit_groups": 3}}
    groups[0]["unknown_frontline"] = 1
    assert notes.summarize(levels, execution)["scope"] == "partial"
    groups[0]["unknown_frontline"] = 0
    execution["energy"]["sources"]["groups_truncated"] = True
    assert notes.summarize(levels, execution)["scope"] == "partial"
    assert notes.summarize(None, {})["scope"] == "partial"


def test_missing_evidence_has_no_clean_bill_and_identity_errors_remain_errors():
    review = {"run_id": "r", "result_fingerprint": "result"}
    jobs = SimpleNamespace(database=None)
    with pytest.raises(WorkerError, match="计算结果"):
        notes.card_checks(jobs, "owner", review, {"result_receipt": {"result_fingerprint": "another"}})
    for body in ({}, {"result_receipt": {"result_fingerprint": "result"}}):
        assert notes.card_checks(jobs, "owner", review, body)["scope"] == "unavailable"
