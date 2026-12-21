"""Worker model templates are a read-only view of native engine inputs."""
import copy

import pytest

from genshin_app.agent_chat.native_special_reaction_contracts import (
    special_reaction_capabilities,
)
from genshin_app.dsh_plugin_worker import reaction_profiles as api
from genshin_app.dsh_plugin_worker.service import Worker
from genshin_app.equipment.files import json_bytes
from genshin_engine.special_reaction_profiles import (
    load_reviewed_special_reaction_profiles,
)
from genshin_engine.special_reactions import validate_special_reaction_model


def test_live_contract_retains_raw_parameters_evidence_and_pending_qualification(tmp_path):
    database = tmp_path / "empty.db"
    database.touch()
    native = special_reaction_capabilities(database)
    result = api.read_reaction_profiles(database)
    catalog = native["engine_catalog"]
    assert result["profiles"] == catalog["profiles"] == load_reviewed_special_reaction_profiles()
    assert set(result["profiles"]) == set(result["types"]) == set(result["model_templates"])
    assert result["required_capability_tags"] == catalog["qualification"]["required_capability_tags"]
    assert result["qualification_schema"] == native["qualification_schema"]
    assert result["model_schema"] == native["input_contract"]["schemas"]["model"]
    assert result["capability_catalog"] == native["input_contract"]["capability_catalog"]
    assert result["execution_authority"] == "none"
    assert len(json_bytes(result)) < 24 * 1024
    assert "request.special_reaction_model" in result["filling"]["candidate_fill"]
    assert "request.actions[].special_reaction_events" in result["filling"]["candidate_fill"]
    assert result["disabled_model"] == native["examples"]["disabled_sparse"]
    assert not validate_special_reaction_model(result["disabled_model"])
    for family, template in result["model_templates"].items():
        assert template == native["examples"]["by_family"][family]["catalog_model"]
        assert not validate_special_reaction_model(template)
        row = template["replacements"][family]
        assert row["qualification"]["status"] == "pending"
        assert row["qualification"]["capability_tag"] == result["required_capability_tags"][family]
        assert template["handler_bindings"][family]["family"] == family
        profile = result["profiles"][family]
        assert profile["evidence_refs"]
        mechanics = row["mechanics"]
        for key in ("profile_id", "profile_revision", "profile_content_hash"):
            assert mechanics[key] == profile[key]
        assert "parameters" not in mechanics
        assert {k: mechanics[k] for k in profile["parameters"]} == profile["parameters"]
        assert mechanics["status"] == ("confirmed" if profile["confirmed_ready"] else "pending")


def test_projection_uses_selected_database_and_returns_detached_values(tmp_path, monkeypatch):
    database = tmp_path / "selected.db"
    source = special_reaction_capabilities()
    source["input_contract"]["capability_catalog"]["revision"] += 1
    before = copy.deepcopy(source)
    calls = []

    def selected(path):
        calls.append(path)
        return source

    monkeypatch.setattr(api, "special_reaction_capabilities", selected)
    result = api.read_reaction_profiles(database)
    assert calls == [database]
    assert result["capability_catalog"] == source["input_contract"]["capability_catalog"]
    family = next(iter(result["profiles"]))
    result["profiles"][family]["parameters"].clear()
    result["model_templates"][family]["handler_bindings"].clear()
    result["required_capability_tags"].clear()
    result["qualification_schema"].clear()
    result["model_schema"].clear()
    assert source == before


def test_feature_and_request_are_read_only_and_database_scoped(tmp_path):
    database = tmp_path / "empty.db"
    database.touch()
    for path in (database, None):
        worker = Worker(path, tmp_path / ("active" if path else "history"), immutable_database=True)
        try:
            hello = worker.call("runtime.hello", {}, None, None)
            assert ("data.reaction_profiles.v1" in hello["features"]) == bool(path)
            scope = worker.call("domain.bind", {"session_id": "reaction-test"}, None, None)["scope_id"]
            params = {"view": "reaction_profiles"}
            call = {"protocol": 1, "request_id": "profiles", "scope_id": scope,
                    "method": "data.query", "params": params}
            result = worker.dispatch(call)
            if path is None:
                assert result["error"]["code"] == "database_required"
                continue
            assert result["ok"]
            assert worker.call("data.query", {**params, "request": {}}, scope, None) == result["data"]
            caps = worker.call("data.query", {"view": "capabilities"}, scope, None)
            assert "reaction_profiles" in caps["views"]
            assert result["data"]["contract_id"] == caps["reaction_profiles"]["contract_id"]
            assert worker.dispatch({**call, "scope_id": "wrong"})["error"]["code"] == "scope_required"
            for invalid in ({"provider_ids": []}, {"enabled": True}, None, []):
                rejected = worker.dispatch({**call, "params": {**params, "request": invalid}})
                assert rejected["error"]["code"] == "invalid_request"
        finally:
            worker.close()


def test_unusable_catalog_does_not_become_a_successful_fallback(monkeypatch):
    def unavailable(path):
        raise RuntimeError("unavailable")

    monkeypatch.setattr(api, "special_reaction_capabilities", unavailable)
    with pytest.raises(RuntimeError, match="unavailable"):
        api.read_reaction_profiles(None)
