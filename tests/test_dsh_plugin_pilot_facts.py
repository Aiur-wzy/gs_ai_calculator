"""Optional transport data cannot replace or mutate a valid user response."""
import json
from io import BytesIO

import pytest

from genshin_app.dsh_plugin_worker import pilot_facts, protocol
from genshin_app.dsh_plugin_worker.protocol import WorkerError


def frame(value):
    buf = BytesIO()
    protocol.write_frame(buf, value)
    buf.seek(0)
    return json.loads(protocol.read_frame(buf, maximum=protocol.MAX_FRAME))


@pytest.mark.parametrize("extra", [-1, 0, 1])
def test_optional_facts_yield_to_the_original_frame(extra):
    body = {"protocol": 1, "request_id": "ok", "ok": True,
            "data": {"user": {"pilot_facts": "untouched"}, "description": '中文"'}}
    n = len(protocol.json_bytes(body))
    body["data"]["description"] += "x" * (protocol.MAX_FRAME - n + extra)
    with_extra = {**body, "data": {**body["data"], "pilot_facts": {"impact": {"facts": {}}}}}
    received = frame(with_extra)
    assert received == frame(body)
    assert "pilot_facts" in with_extra["data"]
    if extra > 0:
        assert received["error"]["code"] == "response_too_large"
    else:
        assert received == body


@pytest.mark.parametrize("topics", [None, [], True, "sources", ["sources", "sources"], ["impact"], [{}]])
def test_topics_never_expand_the_requested_method(topics):
    with pytest.raises(WorkerError):
        pilot_facts.pilot_topics({"pilot_topics": topics}, ("requirements", "sources"))


def test_single_private_item_limit_and_sanitization():
    for n in [1023, 1024, 1025]:
        reply = {"revision": 2, "input_sha256": "a" * 64}
        row = {"state": "check", "reason": "sample", "facts": {"s": '汉字"'}}
        measured = len(protocol.json_bytes({**row, **reply}))
        row["facts"]["s"] += "x" * (n - measured)
        pilot_facts.attach(reply, {"sources": {**row, "revision": 88, "read": "not a command"}})
        assert ("pilot_facts" in reply) == (n <= 1024)
        if n <= 1024:
            captured = reply["pilot_facts"]["sources"]
            assert captured["revision"] == 2 and "read" not in captured


def test_optional_reader_failure_does_not_erase_an_independent_topic(monkeypatch):
    from genshin_app.dsh_plugin_worker import requirement_evidence, source_evidence

    def broken(*_):
        raise ValueError("test failure")

    monkeypatch.setattr(requirement_evidence, "requirement_candidate", broken)
    monkeypatch.setattr(source_evidence, "source_pilot", lambda *_: {"state": "check", "reason": "test", "facts": {}})
    data = {"revision": 1, "task_revision": 2, "input_sha256": "a" * 64}
    original = data.copy()
    result = pilot_facts.with_progress(data, ["requirements", "sources"], {"plan": {"kind": "draft"}}, [], None, None)
    assert set(result.pop("pilot_facts")) == {"sources"}
    assert result == original
