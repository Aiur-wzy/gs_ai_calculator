"""Whole application sequences from the active runtime, independent of team benchmarks."""
from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker.icd_groups import inspect_icd_groups
from genshin_app.dsh_plugin_worker.icd_sources import IcdSources
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from genshin_app.equipment.files import fingerprint
from tests.test_dsh_plugin_fill import declaration, prepared_board
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_icd_groups import _plan
from tests.test_dsh_plugin_worker import call, req, wait_for


def test_real_attack_source_fill_and_replace(worker):
    scope, start = prepared_board(worker, db_id=10000015, turns=2)
    assert "candidate.fill.icd_sources.v1" in call(worker, "runtime.hello")["features"]
    body = {"character_id": 10000015, "constellation": 0, "limit": 8}
    info = call(worker, "data.query", {"view": "attack_origins", "request": body}, scope=scope)
    node = next(row for row in info["items"] if row["element"] == "Ice" and row.get("icd_ref"))
    selection = {"icd_ref": node["icd_ref"], "character": "a", "counter_tag": "test.shared"}
    request = declaration(2)
    request["actions"][0]["attacks"][0]["application_profile"]["icd"] = {"kind": "from_attack", **selection}
    params = {"expected_revision": start["revision"], "request": request}
    preview = call(worker, "candidate.fill", {**params, "preview": True}, scope=scope)
    assert not preview["writes"] and preview["icd_sources"]["profiles"] == 2
    original = call(worker, "candidate.fill", params, scope=scope, op="apply")
    assert original["icd_sources"] == preview["icd_sources"]
    before = call(worker, "candidate.read", scope=scope)
    plan = before["plan"]
    rows = inspect_icd_groups(plan, {"view": "icd_groups"})["items"]
    assert len(rows) == 2
    for p in plan["mechanics_model"]["elemental_model"]["profiles"]:
        assert node["rule_fingerprint"] in p["source"] and p["status"] == "assumed"
        assert p["icd"] == {"kind": "sequence", "rule_group": node["group"], "counter_tag": "test.shared",
                            "reset_seconds": node["reset_seconds"], "sequence": node["sequence"]}
    repeat = call(worker, "candidate.fill", {**params, "expected_revision": original["revision"]},
                  scope=scope, op="repeat")
    assert not repeat["writes"]
    run = call(worker, "run.submit", {"expected_revision": original["revision"],
                                      "input_sha256": original["input_sha256"]}, scope=scope, op="calculate")["run_id"]
    assert wait_for(worker, scope, run)["calculation_status"] == "complete"
    page = call(worker, "artifact.review", {"run_id": run, "request": {
        "resource": "calculated", "pointer": "/result/mechanics_trace"}}, scope=scope)
    assert [r["value"]["application_allowed"] for r in page["items"]
            if r["value"]["type"] == "elemental_application"] == [True, False]
    fix = {**selection, "counter_tag": "test.new", "profile_id": rows[0]["profile_id"],
           "profile_digest": rows[0]["profile_digest"]}
    params = {"expected_revision": original["revision"], "request": {"source": "qa", "icd_sources": [fix]}}
    preview = call(worker, "candidate.fill", {**params, "preview": True}, scope=scope)
    assert not preview["writes"] and preview["icd_sources"]["referencing_records"] == 1
    assert call(worker, "candidate.read", scope=scope)["plan"] == plan
    saved = call(worker, "candidate.fill", params, scope=scope, op="fix")
    assert saved["writes"] and saved["icd_sources"] == preview["icd_sources"]
    edited = call(worker, "candidate.read", scope=scope)["plan"]
    old, new = [doc["mechanics_model"]["elemental_model"]["profiles"] for doc in (plan, edited)]
    assert new[0]["icd"]["counter_tag"] == "test.new" and old[1] == new[1]
    assert not worker.dispatch(req("candidate.fill", {**params, "expected_revision": saved["revision"]},
                                   scope=scope, op="stale"))["ok"]


_KEY = "3." + "7" * 24


def _fake(monkeypatch):
    def read(db, selection, positions):
        assert selection == {"character_id": 1, "constellation": 3, "version_line": "beta"}
        assert positions == {3}
        return {_KEY: {"element": "Ice", "group": "sample", "tag": "tag", "rule_fingerprint": "abc",
                       "sequence": [1, 0, 0, 1], "reset_seconds": 1.25}}
    monkeypatch.setattr("genshin_app.dsh_plugin_worker.icd_sources.resolve_attacks", read)
    plan = _plan()
    plan["equipment_inputs"] = {"a": {"character_ref": {"db_character_id": 1, "version_line": "beta"},
                                      "progression": {"constellation": 3}}}
    row = plan["mechanics_model"]["elemental_model"]["profiles"][0]
    fix = {"character": "a", "profile_id": "all", "profile_digest": fingerprint(row),
           "counter_tag": "tag", "icd_ref": _KEY}
    return plan, {"source": "qa", "icd_sources": [fix]}


def test_first_declaration_keeps_gauge_evidence_and_requires_caller_to_select_identity(monkeypatch):
    plan, rq = _fake(monkeypatch)
    row = plan["mechanics_model"]["elemental_model"]["profiles"][0]
    row["source"] = "gauge evidence"
    row["icd"] = {"kind": "from_attack", "icd_ref": _KEY, "character": "a", "counter_tag": "shared"}
    rq = {"source": "branch evidence", "elemental_model": {"profiles": [deepcopy(row)]}}
    sources = IcdSources(plan, rq, None)
    sources.apply(row, rq["source"])
    assert row["gauge_units"] == 1 and "gauge evidence" in row["source"] and "branch evidence" in row["source"]
    assert row["icd"]["sequence"] == [1, 0, 0, 1] and row["icd"]["counter_tag"] == "shared"
    next_row = rq["elemental_model"]["profiles"][0]
    assert next_row["icd"]["kind"] == "from_attack"
    with pytest.raises(WorkerError):
        sources.apply(next_row, rq["source"], "b")
    del next_row["icd"]["counter_tag"]
    with pytest.raises(WorkerError):
        IcdSources(plan, rq, None)


@pytest.mark.parametrize("error", ["stale", "duplicate", "element", "shared", "unknown", "extra", "new_rule",
                                   "counter", "actor", "no_profile"])
def test_invalid_source_rejected_on_private_copy(monkeypatch, error):
    plan, rq = _fake(monkeypatch)
    spec = rq["icd_sources"][0]
    profiles = plan["mechanics_model"]["elemental_model"]["profiles"]
    if error == "stale":
        spec["icd_ref"] = "3." + "8" * 24
    if error == "duplicate":
        rq["icd_sources"].append(spec)
    if error == "element":
        profiles[0]["element"] = "pyro"
        spec["profile_digest"] = fingerprint(profiles[0])
    if error == "unknown":
        spec["profile_id"] = "absent"
    if error == "extra":
        rq["actions"] = []
    if error == "new_rule":
        plan["mechanics_model"]["hit_patterns"].pop()
        profiles.append({**profiles[0], "id": "extra", "icd": {"kind": "standard", "rule_group": "sample",
                                                               "counter_tag": "other"}})
    if error == "counter":
        spec["counter_tag"] = " "
    if error == "actor":
        spec["character"] = "b"
    if error == "no_profile":
        del plan["mechanics_model"]["elemental_model"]
    draft = deepcopy(plan)
    with pytest.raises(WorkerError):
        sources = IcdSources(draft, rq, None)
        assert error in ("shared", "new_rule")
        sources.verify(draft, plan)
    if error != "no_profile":
        assert profiles[0]["icd"] == {"kind": "none"}
