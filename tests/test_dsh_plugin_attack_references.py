"""Attack evidence is discoverable but never becomes a gameplay decision."""
import json

import pytest

from genshin_app.dsh_plugin_worker import attack_references as refs
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from genshin_db.runtime_catalog import RuntimeConfigError
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import bind, call

STATE = {"version_line": "release", "snapshot_id": "same"}


def _row(key, prefix, kind="modifier"):
    return {"definition_id": key, "definition_kind": kind, "source_path": "file", "json_pointer": prefix}


def _fixture(monkeypatch):
    definitions = [_row("base", "", "ability"), _row("child", "/a~1b"), _row("skip", "/x")]
    child = {"attackInfo": {"attenuationGroup": "shared", "attenuationTag": "one",
                            "attackProperty": {"elementType": "Fire", "damagePercentage": ["N1"]}}}
    parent = {"a/b": child, "sibling": {"attackInfo": {"attenuationGroup": "shared",
                                                       "attackTag": "not-a-counter",
                                                       "attackProperty": {"elementType": "Fire"}}},
              "other": [{"attackInfo": {"attenuationGroup": "none", "attackProperty": {}}},
                        {"attackInfo": {"attackProperty": {}}}]}
    calls = []

    def query(db, req):
        calls.append(req)
        assert all(req[k] == v for k, v in STATE.items())
        if req["action"] == "fragment":
            source = next(r for r in definitions if r["definition_id"] == req["definition_id"])
            if req["definition_id"] == "skip":
                raise RuntimeConfigError("max", "fragment_too_large", 413)
            payload = json.dumps(child if req["definition_id"] == "child" else parent)
            return {"snapshot": STATE, "source": source, "definition_id": source["definition_id"],
                    "payload_json": payload, "size_bytes": len(payload)}
        assert req["action"] == "attenuation_profile" and req["channel"] == "application"
        if req["group"] == "none":
            raise RuntimeConfigError("missing", "not_found", 404)
        return {"snapshot": STATE, "group": "shared", "execution": {"status": "ready"},
                "projection": {"durability_sequence": [1, 0], "reset_cycle_seconds_rounded": 1.4},
                "content_fingerprint": "fingerprint"}

    monkeypatch.setattr(refs, "query_runtime_public", query)
    return calls, {"snapshot": STATE, "definitions": definitions}


def test_physical_node_is_seen_once_across_definitions_and_counter_tags_are_not_inferred(monkeypatch):
    calls, closure = _fixture(monkeypatch)
    first = refs.attack_groups(None, closure, {"character_id": 10, "constellation": 0}, 0, 2)
    assert first["scan"] == {"definitions": 3, "inspected": 3, "oversized": 1,
                             "not_scanned": 0, "unclassified_nodes": 1}
    assert first["group_count"] == 3 and first["attack_binding"] == "not_evaluated"
    a, b = first["items"]
    assert a["node_count"] == b["node_count"] == 1 and a["tag"] == "one" and b["tag"] is None
    assert a["sequence"] == [1, 0] and a["reset_seconds"] == 1.4
    assert a["icd_ref"] != b["icd_ref"]
    assert a["fragment_request"]["relative_pointer"] == "/attackInfo"
    assert len([r for r in calls if r["action"] == "attenuation_profile"]) == 1
    nxt = first["next_request"]
    assert nxt["offset"] == 2 and nxt["snapshot_id"] == "same"
    item, = refs.attack_groups(None, closure, nxt, 2, 2)["items"]
    assert item["rule_status"] == "not_found" and "sequence" not in item
    with pytest.raises(WorkerError, match="offset"):
        refs.attack_groups(None, closure, {}, 4, 2)


def test_unverified_and_cross_snapshot_values_never_bind(monkeypatch):
    _, closure = _fixture(monkeypatch)
    original = refs.query_runtime_public

    def query(db, req):
        row = original(db, req)
        if req["action"] == "attenuation_profile":
            row["execution"]["status"] = "pending"
        return row

    monkeypatch.setattr(refs, "query_runtime_public", query)
    item, = refs.attack_groups(None, closure, {}, 0, 1)["items"]
    assert item["rule_status"] == "pending" and "sequence" not in item and "reset_seconds" not in item
    monkeypatch.setattr(refs, "query_runtime_public", lambda *_: {"snapshot": {**STATE, "snapshot_id": "other"}})
    with pytest.raises(WorkerError, match="快照"):
        refs.attack_groups(None, closure, {}, 0, 1)


def test_attack_reference_covers_rank_actor_snapshot_and_group(monkeypatch):
    _, closure = _fixture(monkeypatch)
    spec = {"character_id": 10, "constellation": 1}
    a, b, missing = refs.attack_groups(None, closure, spec, 0, 3)["items"]
    assert "icd_ref" not in missing
    assert refs.attack_groups(None, closure, spec, 1, 1)["items"][0]["icd_ref"] == b["icd_ref"]
    assert all(refs.attack_groups(None, closure, change, 0, 1)["items"][0]["icd_ref"] != a["icd_ref"]
               for change in ({**spec, "character_id": 11}, {**spec, "constellation": 2}))
    monkeypatch.setitem(STATE, "snapshot_id", "another")
    assert refs.attack_groups(None, closure, spec, 0, 1)["items"][0]["icd_ref"] != a["icd_ref"]


def test_other_character_read_only_public_runtime_round_trip(worker):
    scope = bind(worker)
    assert "data.attack_origins.v1" in call(worker, "runtime.hello")["features"]

    def read(view, body):
        return call(worker, "data.query", {"view": view, "request": body}, scope=scope)

    source = read("attack_origins", {"character_id": 10000015, "constellation": 0, "limit": 1})
    assert source["owner_publication"][0]["entity"]["id"] == 10000015
    assert source["whole_source_status"] == "partial" and source["execution_support"] == "not_evaluated"
    row, = source["items"]
    original = read("runtime", row["fragment_request"])["data"]
    assert json.loads(original["payload_json"])["attenuationGroup"] == row["group"]
    rule = read("runtime", row["rule_request"])["data"]
    assert row["rule_fingerprint"] == rule["content_fingerprint"]
    assert row["sequence"] == rule["projection"]["durability_sequence"]
    assert read("attack_origins", source["next_request"])["offset"] == 1
    assert call(worker, "candidate.progress", scope=scope)["revision"] == 0
