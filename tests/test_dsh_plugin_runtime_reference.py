"""Reference navigation neither invents a particle count nor edits the input."""
from contextlib import nullcontext

import pytest

from genshin_app.dsh_plugin_worker import runtime_reference as reference
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import bind, call, req


def test_runtime_request_recovery_and_paginated_evidence(worker):
    scope = bind(worker)
    features = call(worker, "runtime.hello")["features"]
    assert {"data.energy_origins.v1", "data.runtime_guide.v1", "candidate.progress.panel_review.v1",
            "candidate.inspect.buff_groups.v1", "candidate.fill.buff_corrections.v1"} <= set(features)

    def query(view, **request):
        return call(worker, "data.query", {"view": view, "request": request}, scope=scope)

    action = "energy_generation_profile"
    assert action in query("runtime_guide")["actions"]
    guide = query("runtime_guide", action=action)
    assert "origin_reference_id" in guide["input_schema"]["required"]
    invalid = query("runtime", action=action, character_id=10000015)
    assert invalid["code"] == 1 and invalid["request_guide"]["action"] == action
    assert "energy_origins" in invalid["request_guide"]["lookup"]
    sample = {"character_id": 10000015, "constellation": 0}
    first = query("energy_origins", **sample, limit=1)
    assert first["whole_source_status"] == "partial" and first["execution_support"] == "not_evaluated"
    assert first["owner_publication"][0]["entity"]["id"] == sample["character_id"]
    assert first["next_request"] == {**sample, "limit": 1, "snapshot_id": first["snapshot_id"], "offset": 1}
    rest = query("energy_origins", **{**first["next_request"], "limit": 8})
    assert rest["next_request"] is None
    assert first["closure_fingerprint"] == rest["closure_fingerprint"]
    items = first["items"] + rest["items"]
    assert len({row["runtime_request"]["origin_reference_id"] for row in items}) == first["reference_count"]
    projections = [item["reference_projection"] for item in items]
    ready = next(row for row in items if row["reference_projection"]["status"] == "ready")
    raw = query("runtime", **ready["runtime_request"])
    assert raw["code"] == 0
    assert ready["reference_projection"]["count"] == raw["data"]["reference_projection"]["count"]
    assert any(projection["status"] == "pending" for projection in projections)
    for projection in projections:
        if projection["status"] != "ready":
            assert "count" not in projection
    assert call(worker, "candidate.progress", scope=scope)["revision"] == 0
    for bad in ({"character_id": True}, {"constellation": 7}, {"version_line": "forged"}, {"limit": 9},
                {"offset": -1}, {"character_id": "10000015"}, {"ignore_status": True}):
        reply = worker.dispatch(req("data.query", {"view": "energy_origins", "request": {**sample, **bad}}, scope=scope))
        assert not reply["ok"]


def test_empty_and_mixed_snapshots_do_not_confirm_output(monkeypatch):
    request = {"character_id": 1, "constellation": 0}
    root = {"snapshot": {"snapshot_id": "one", "version_line": "release"},
            "owner_publication": [], "content_fingerprint": "fp", "issues": [], "status": "partial", "roots": []}
    closure = {"snapshot": root["snapshot"], "references": [], "unresolved": [1], "closure_fingerprint": "c",
               "truncated": True}
    monkeypatch.setattr(reference, "equipment_read_session", lambda db: nullcontext())
    monkeypatch.setattr(reference, "query_runtime_public", lambda db, ask: root if ask["action"] == "roots" else closure)
    assert reference.energy_origins(None, request)["status"] == "no_roots"
    root["roots"].append("root")
    missing = reference.energy_origins(None, request)
    assert missing["status"] == "no_reachable_reference" and missing["truncated"]
    assert missing["items"] == [] and missing["unresolved"] == 1
    closure["snapshot"] = {**root["snapshot"], "snapshot_id": "two"}
    with pytest.raises(WorkerError) as conflict:
        reference.energy_origins(None, request)
    assert conflict.value.code == "database_changed"
