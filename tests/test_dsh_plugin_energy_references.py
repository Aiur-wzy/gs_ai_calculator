"""Sibling references remain hypotheses. Quantity and reachability stay separate."""
from __future__ import annotations

import json

import pytest

from genshin_app.dsh_plugin_worker import runtime_reference as reference
from genshin_app.dsh_plugin_worker.energy_references import trigger_evidence
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import bind, call, req


def test_same_ability_source_keeps_reachable_references_and_branches_separate(worker):
    scope = bind(worker)
    assert "data.energy_origins.source_candidates.v1" in call(worker, "runtime.hello")["features"]

    def query(request, view="energy_origins"):
        return call(worker, "data.query", {"view": view, "request": request}, scope=scope)

    # Two different operations in the same modifier must never be summed.
    sample = {"character_id": 10000047, "constellation": 0, "limit": 1}
    page = query(sample)
    assert page["status"] == "no_reachable_reference" and page["items"] == []
    assert page["next_request"] is None and page["reference_count"] == 0
    group = page["source_candidates"]
    assert group["status"] == "searched" and group["reference_count"] == 2
    assert group["next_request"] == {**sample, "snapshot_id": page["snapshot_id"], "offset": 1,
                                     "scope": "source_candidates"}
    again = query(group["next_request"])
    assert again["owner_publication"] == page["owner_publication"]
    assert again["closure_fingerprint"] == page["closure_fingerprint"]
    last = again["source_candidates"]
    assert last["offset"] == 1 and last["next_request"] is None
    rows = group["items"] + last["items"]
    assert len({r["pointer"] for r in rows}) == 2
    assert len({r["definition_id"] for r in rows}) == 1
    assert sorted(r["reference_projection"]["count"] for r in rows) == [3, 4]
    for row in rows:
        assert row["reachability"] == "unverified"
        evidence = row["trigger_evidence"]
        assert evidence["dispatch"] == "not_evaluated"
        fragment = query(evidence["local_writers"][0]["fragment_request"], "runtime")["data"]
        assert fragment["snapshot"]["snapshot_id"] == page["snapshot_id"]
        assert evidence["modifier"]["name"] in fragment["payload_json"]
        profile = query(row["runtime_request"], "runtime")["data"]
        assert profile["origin"]["reference"]["source_path"] == row["source_path"]
        assert profile["source_fingerprint"] == row["source_fingerprint"]

    mixed = query({**sample, "character_id": 10000027, "limit": 8})
    direct = {r["runtime_request"]["origin_reference_id"] for r in mixed["items"]}
    peers = {r["runtime_request"]["origin_reference_id"] for r in mixed["source_candidates"]["items"]}
    assert direct and peers and direct.isdisjoint(peers)
    for bad in ({"scope": "all"}, {"scope": "source_candidates", "offset": 3},
                {"source_path": "foreign.json"}, {"scope": "source_candidates", "snapshot_id": "0" * 64}):
        args = {"view": "energy_origins", "request": {**sample, **bad}}
        assert not worker.dispatch(req("data.query", args, scope=scope))["ok"]
    assert call(worker, "candidate.progress", scope=scope)["revision"] == 0


def test_matching_guard_does_not_count_as_a_modifier_write():
    name = "a/b~c"
    payload = {"duration": 2, "onAdded": [{"$type": "Randomed", "chance": .6,
                                          "successActions": [{"$type": "GenerateElemBall", "doOffStage": False}]}]}
    guard = {"$type": "ByNot", "predicates": [{"$type": "ByHasModifier", "modifierName": name}]}
    test = {"$type": "Predicated", "targetPredicates": [guard],
            "failActions": [{"$type": "ApplyModifier", "modifierName": name}]}
    owner = {"definition": {"definition_id": "a"}, "json_pointer": "/3",
             "payload": {"modifiers": {name: payload}, "onHittingOther": [test]}}
    parent = {"definition": {"definition_id": "b"}, "json_pointer": "/3/modifiers/a~1b~0c", "payload": payload}
    node = {"owner": owner, "parent": parent,
            "operation": {"raw": payload["onAdded"][0]["successActions"][0],
                          "raw_pointer": parent["json_pointer"] + "/onAdded/0/successActions/0"}}
    view = trigger_evidence(node, {"version_line": "beta", "snapshot_id": "s"})
    assert view["modifier"] == {"name": name, "duration": 2}
    assert view["operation"] == {"doOffStage": False}
    assert view["generation"]["gates"] == [{"$type": "Randomed", "chance": .6, "branch": "successActions"}]
    writer, = view["local_writers"]
    assert writer["gates"][0]["targetPredicates"] == [guard]
    assert writer["gates"][0]["branch"] == "failActions"
    assert writer["fragment_request"]["relative_pointer"] == "/onHittingOther/0"
    assert writer["fragment_request"]["version_line"] == "beta"
    assert "expected_count" not in json.dumps(view)


def test_mismatched_material_path_is_not_projected(monkeypatch):
    ref = {"reference_id": "x", "from_definition_id": "d", "source_path": "a", "json_pointer": "/0"}
    profile = {"snapshot": {"snapshot_id": "s", "version_line": "release"},
               "selection": {"origin_reference_id": "x"}, "origin": {"reference": {**ref, "source_path": "b"}}}
    monkeypatch.setattr(reference, "query_runtime_public", lambda *args: profile)
    with pytest.raises(WorkerError) as exc:
        reference._project(None, ref, "release", "s")
    assert exc.value.code == "database_changed"
