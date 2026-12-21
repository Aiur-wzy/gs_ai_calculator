"""Navigation and provenance of counter mutations, independent of character mechanics."""
import json

import pytest

from genshin_app.dsh_plugin_worker import counter_references as evidence
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from genshin_db.runtime_catalog import RuntimeConfigError
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import bind, call

STATE = {"version_line": "release", "snapshot_id": "one"}


def fixture(monkeypatch):
    ability = {"definition_id": "a", "definition_kind": "ability", "source_path": "f", "json_pointer": "/a"}
    modifier = {"definition_id": "m", "definition_kind": "modifier", "owner_definition_id": "a",
                "source_path": "f", "json_pointer": "/a/modifiers/k~10"}
    closure = {"snapshot": STATE, "definitions": [ability, modifier]}
    params = {"cap": 13, "wait": 0.25, "gain": 7}
    write = {"$type": "AddGlobalValue", "key": "progress", "value": "gain", "useLimitRange": True, "maxValue": "cap"}
    child = {"thinkInterval": "wait", "onThinkInterval": [write], "onAdded": [
        {"$type": "SetGlobalValue", "key": "progress", "value": 0},
        {"$type": "ClearGlobalValue", "key": "progress"},
        {"$type": "AddGlobalValue", "key": "other", "value": "dynamic"},
        {"$type": "AddGlobalValue", "value": 1}]}
    root = {"modifiers": {"k/0": child}, "abilitySpecials": params}
    calls = []

    def read(db, req):
        calls.append(req)
        assert req["version_line"] == "release" and req["snapshot_id"] == "one"
        definition, payload = (ability, root) if req["definition_id"] == "a" else (modifier, child)
        pointer = req["relative_pointer"]
        if pointer:
            assert pointer == "/abilitySpecials" and definition == ability
            payload = params
        text = json.dumps(payload)
        return {"definition_id": definition["definition_id"], "source": {"source_path": definition["source_path"],
                "json_pointer": definition["json_pointer"] + pointer}, "snapshot": STATE, "size_bytes": len(text),
                "payload_json": text}
    monkeypatch.setattr(evidence, "query_runtime_public", read)
    return closure, calls


def test_directory_counts_each_physical_write_and_points_to_bounded_originals(monkeypatch):
    closure, calls = fixture(monkeypatch)
    first = evidence.counter_groups(None, closure, {"limit": 1}, 0, 1)
    assert first["scan"]["unclassified_writes"] == 1 and first["total"] == 2
    item, = first["items"]
    assert item["key"] == "progress" and item["limited_writes"] == 1
    assert item["writes"] == {"AddGlobalValue": 1, "SetGlobalValue": 1, "ClearGlobalValue": 1}
    assert first["next_request"] == {**STATE, "offset": 1, "limit": 1}
    assert item["detail_request"] == {**STATE, "key": "progress", "limit": 1, "offset": 0}
    lookup = evidence.counter_groups(None, closure, item["detail_request"], 0, 3)
    add, reset, clear = lookup["items"]
    assert add["fragment_request"]["relative_pointer"] == "/onThinkInterval/0"
    assert add["fragment_request"]["definition_id"] == "m"
    assert add["timer_request"]["relative_pointer"] == "/thinkInterval"
    assert add["interval"] == {"expression": "wait", "ability_default": 0.25}
    assert add["value"] == {"expression": "gain", "ability_default": 7}
    assert add["maxValue"]["ability_default"] == 13
    assert reset["value"] == {"literal": 0} and "interval" not in reset
    assert "value" not in clear and "timer_request" not in clear
    assert sum(q["relative_pointer"] == "/abilitySpecials" for q in calls) == 1
    unresolved = evidence.counter_groups(None, closure, {"key": "other"}, 0, 1)
    assert unresolved["items"][0]["value"]["status"] == "unresolved"


def test_partial_source_missing_defaults_and_snapshot_mismatch(monkeypatch):
    closure, _ = fixture(monkeypatch)
    original = evidence.query_runtime_public

    def large(db, req):
        if req["definition_id"] == "a":
            raise RuntimeConfigError("large", "fragment_too_large", 413)
        return original(db, req)

    monkeypatch.setattr(evidence, "query_runtime_public", large)
    missing = evidence.counter_groups(None, closure, {"key": "progress"}, 0, 1)
    assert missing["scan"]["oversized"] == 1
    row, = missing["items"]
    assert row["value"]["status"] == "unresolved" and "defaults_request" not in row
    assert evidence.counter_groups(None, closure, {"key": "absent"}, 0, 1)["status"] == "no_reachable_reference"
    with pytest.raises(WorkerError, match="offset"):
        evidence.counter_groups(None, closure, {}, 99, 1)
    with pytest.raises(WorkerError, match="key"):
        evidence.counter_groups(None, closure, {"key": []}, 0, 1)
    monkeypatch.setattr(evidence, "query_runtime_public", lambda *_: {"snapshot": {**STATE, "snapshot_id": "changed"}})
    with pytest.raises(WorkerError, match="快照"):
        evidence.counter_groups(None, closure, {}, 0, 1)


def test_character_counter_and_operation_can_be_read_back_from_same_database(worker):
    scope = bind(worker)
    assert "data.counter_origins.v1" in call(worker, "runtime.hello")["features"]

    def read(view, req):
        return call(worker, "data.query", {"view": view, "request": req}, scope=scope)

    groups = read("counter_origins", {"character_id": 10000015, "constellation": 0, "limit": 1})
    assert groups["execution_support"] == "not_evaluated" and groups["whole_source_status"] == "partial"
    item = groups["items"][0]
    detail = read("counter_origins", item["detail_request"])
    sample = detail["items"][0]
    original = read("runtime", sample["fragment_request"])["data"]
    assert original["snapshot"]["snapshot_id"] == groups["snapshot_id"] == detail["snapshot_id"]
    raw = json.loads(original["payload_json"])
    assert raw["$type"] == sample["operation"] and raw["key"] == item["key"]
    assert call(worker, "candidate.progress", scope=scope)["revision"] == 0
