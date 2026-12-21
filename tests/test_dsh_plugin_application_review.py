"""A landed elemental hit may deliberately apply no aura."""
from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker.application_review import (
    application_review,
    split_nonapplying,
)
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from tests.test_dsh_plugin_fill import declaration, prepared_board
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import call, req, wait_for


def _example():
    app = {"profile_id": "silent", "target_id": "t", "landed": True}
    return {"manual_template": {"hits": [{"id": "p", "element": "pyro"}, {"id": "h", "element": "hydro"},
                                         {"id": "ok", "element": "physical"}]},
            "mechanics_model": {"elemental_model": {"profiles": [
                {"id": "silent", "status": "assumed", "source": "qa", "application": "none", "element": "physical"}]},
                "hit_patterns": [{"prototype_hit_id": "p", "id": "pat", "offsets": [1, 2, 3],
                                  "application": {**app, "area_id": "field"}}],
                "hit_events": [{"hit_id": "h", "application": {**app, "landed": False, "attempted": False}},
                               {"hit_id": "ok", "application": dict(app)}],
                "application_events": [{"id": "independent", "application": dict(app)}]}}


def test_rebind_only_incompatible_none_uses_and_preserve_contacts():
    plan = _example()
    old = deepcopy(plan)
    report = application_review(plan)
    assert report["hits_before_repeat"] == 4 and len(report["groups"]) == 2
    specs = [g["split"] for g in report["groups"]]
    summary = split_nonapplying(plan, {"source": "QA", "nonapplying_splits": specs})
    assert summary["hits_before_repeat"] == 4 and summary["records"] == 2
    assert application_review(plan) is None
    expected = old["mechanics_model"]
    for item, spec in zip([expected["hit_patterns"][0], expected["hit_events"][0]], specs, strict=True):
        item["application"]["profile_id"] = spec["new_profile_id"]
        expected["elemental_model"]["profiles"].append({
            "id": spec["new_profile_id"], "element": spec["element"], "application": "none",
            "status": "assumed", "source": "QA"})
    assert plan == old


def test_splits_do_not_offer_apply_unknown_or_ambiguous_profiles():
    plan = _example()
    profiles = plan["mechanics_model"]["elemental_model"]["profiles"]
    for kind in ("unknown", "apply"):
        profiles[0]["application"] = kind
        assert all("split" not in g for g in application_review(plan)["groups"])
    profiles[0]["application"] = "none"
    profiles.append(dict(profiles[0]))
    assert application_review(plan) is None
    for item in ({}, {"mechanics_model": None}, {"mechanics_model": {"elemental_model": {}}}):
        assert application_review(item) is None


def test_selections_reject_repeats_forged_or_stale_inputs_without_partial_changes():
    original = _example()
    first, last = (g["split"] for g in application_review(original)["groups"])
    specs = [first, last]
    for change in ("repeat", "target", "offset", "collision", "forged", "count", "type"):
        plan = deepcopy(original)
        model = plan["mechanics_model"]
        request = {"source": "qa", "nonapplying_splits": deepcopy(specs)}
        if change == "repeat":
            request["nonapplying_splits"].append(first)
        if change == "target":
            model["hit_events"][0]["application"]["target_id"] = "other"
        if change == "offset":
            model["hit_patterns"][0]["offsets"][0] = 1.1
        if change == "collision":
            model["elemental_model"]["profiles"].append({"id": last["new_profile_id"]})
        if change == "forged":
            request["nonapplying_splits"][1]["new_profile_id"] = "other"
        if change == "count":
            request["nonapplying_splits"][1]["expected_hits"] += 1
        if change == "type":
            request["nonapplying_splits"][1]["expected_hits"] = True
        before = deepcopy(plan)
        with pytest.raises(WorkerError, match="选中命中"):
            split_nonapplying(plan, request)
        assert plan == before


def test_missing_contacts_count_expanded_patterns_and_respect_targets():
    plan = _example()
    model = plan["mechanics_model"]
    model["elemental_model"]["target"] = {"id": "t"}
    model["target_scene"] = {"additional_targets": [{"target": {"id": "two"}}]}
    del model["hit_patterns"][0]["application"]
    model["hit_events"][0]["application"]["profile_id"] = "gone"
    model["hit_events"][1]["application"]["target_id"] = "two"
    model["application_events"][0]["application"]["target_id"] = "three"
    before = deepcopy(plan)
    result = application_review(plan)
    assert result["code"] == "application_reference" and not result["groups"]
    missing = result["unbound"]
    assert (missing["records"], missing["hits_before_repeat"]) == (3, 5)
    assert [x["issue"] for x in missing["samples"]] == ["missing_application", "missing_profile", "missing_target"]
    assert missing["samples"][0]["element"] == "pyro" and before == plan
    model.pop("elemental_model")
    assert application_review(plan) is None


def test_worker_preview_repair_and_run_after_profile_mismatch(worker):
    scope, current = prepared_board(worker, turns=2)
    args = declaration(2)
    attack = args["actions"][0]["attacks"][0]
    attack["application_profile"] = {"element": "physical", "application": "none"}
    ready = call(worker, "candidate.fill", {"expected_revision": current["revision"], "request": args},
                 scope=scope, op="original")
    report = ready["declarations"]["application_review"]
    assert report["hits_before_repeat"] == 2
    inspect = {"action": "diagnostics", "request": {"view": "application_review"}}
    reviewed = call(worker, "candidate.inspect", inspect, scope=scope)
    assert not reviewed["writes"] and reviewed["result"]["data"]["groups"] == report["groups"]
    wrong = {"expected_revision": ready["revision"], "preview": True,
             "request": {"source": "qa", "nonapplying_splits": [{"hit_id": "a"}]}}
    error = worker.dispatch(req("candidate.fill", wrong, scope=scope))["error"]
    assert error["code"] == "invalid_fill" and "省略 gauge_units" in error["message"]
    check = call(worker, "candidate.preflight", scope=scope)
    assert check["application_review"] == report
    key = {"expected_revision": ready["revision"], "input_sha256": ready["input_sha256"]}
    bad = wait_for(worker, scope, call(worker, "run.submit", key, scope=scope, op="bad")["run_id"])
    assert bad["error"]["details"]["issues"][0]["code"] == "element_mismatch"
    assert "nonapplying_splits" in bad["error"]["next"]
    before = call(worker, "candidate.read", scope=scope)
    specs = [row["split"] for row in report["groups"]]
    params = {"expected_revision": ready["revision"], "request": {"nonapplying_splits": specs,
                                                                  "source": "只纠正档案元素，保留不附着。"}}
    preview = call(worker, "candidate.fill", {**params, "preview": True}, scope=scope)
    assert not preview["writes"] and "application_review" not in preview["declarations"]
    extra = {**params, "request": {**params["request"], "actions": []}}
    assert not worker.dispatch(req("candidate.fill", extra, scope=scope, op="mixed"))["ok"]
    assert call(worker, "candidate.read", scope=scope) == before
    done = call(worker, "candidate.fill", params, scope=scope, op="apply")
    assert done["writes"] and done["nonapplying_splits"] == preview["nonapplying_splits"]
    assert "application_review" not in call(worker, "candidate.preflight", scope=scope)
    assert not call(worker, "candidate.inspect", inspect, scope=scope)["result"]["data"]["groups"]
    after = call(worker, "candidate.read", scope=scope)
    for key in ("manual_template", "rotation_model", "equipment_inputs"):
        assert before["plan"][key] == after["plan"][key]
    key = {"expected_revision": done["revision"], "input_sha256": done["input_sha256"]}
    good = wait_for(worker, scope, call(worker, "run.submit", key, scope=scope, op="good")["run_id"])
    assert good["calculation_status"] == "complete"
