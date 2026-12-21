"""Only an explicit percentage parameter from the selected static talent may be copied."""
from contextlib import closing
from copy import deepcopy
from types import SimpleNamespace

import pytest

from genshin_app.dsh_plugin_worker import talent_inputs as inputs
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from genshin_app.dsh_plugin_worker.service import Worker
from genshin_db.parameter_references import project_parameter_descriptions
from genshin_db.queries import get_skill
from tests.test_dsh_plugin_arrange import SEGMENT, TEAM
from tests.test_dsh_plugin_talent_review import payload
from tests.test_dsh_plugin_worker import bind, call, req


def _binding():
    return {"talent_source": {"slot": "skill", "skill_id": 48},
            "attacks": [{"prototype_hit": {"multiplier": {"param": 1}}},
                        {"prototype_hit": {"multiplier": 7.8}}],
            "special_reaction_events": [{"ability_profile": {"parameters": {"multiplier": {"param": 3}}}}]}


@pytest.fixture
def lookup(monkeypatch):
    records = []
    levels = {"items": [{"actor": "a", "slot": "skill", "status": "ready", "skill_id": 48, "table_level": 8}]}
    monkeypatch.setattr(inputs, "talent_review", lambda plan, jobs: levels)

    def table(path, skill, line, character, *, levels):
        records.append((path, skill, line, character, levels))
        data = [1.2034, 9, 2.6, 0, 7, 0.95]
        labels = ["A|{param1:P}", "CD|{param2:F1}", "B|{param3:F1P}", "C|{param4:F1P}", "D|{param60:P}"]
        return {"items": [{"id": skill, "character_id": character, "version_line": line,
                           "params": {"8": {"param_list": data, "parameter_references":
                                            project_parameter_descriptions(labels, data, level=8)}}}]}

    monkeypatch.setattr(inputs, "get_skill", table)
    return inputs.TalentInputs(payload(), SimpleNamespace(database="current")), records, levels["items"][0]


def test_string_parameters_and_nested_level_report_exact_paths_before_lookup(lookup):
    resolver, calls, _ = lookup
    spec = _binding()
    spec["talent_source"]["effective_level"] = 8
    spec["attacks"][0]["prototype_hit"]["multiplier"] = "{param:1}"
    spec["special_reaction_events"][0]["ability_profile"]["parameters"]["multiplier"] = "opaque"
    original = deepcopy(spec)
    with pytest.raises(WorkerError) as exc:
        resolver.resolve(spec, {"a"}, "/actions/2")
    assert exc.value.details["level_path"] == "/actions/2/effective_level"
    assert exc.value.details["string_multipliers"] == 2
    assert exc.value.details["misplaced"] == [
        "/actions/2/talent_source/effective_level", "/actions/2/attacks/0/prototype_hit/multiplier",
        "/actions/2/special_reaction_events/0/ability_profile/parameters/multiplier"]
    assert not calls and not exc.value.details["writes"] and spec == original
    assert "opaque" not in str(exc.value)


def test_explicit_table_is_shared_for_repeats_and_keeps_manual_values(lookup):
    resolver, records, _ = lookup
    spec = _binding()
    for i in range(2):
        out = resolver.resolve(spec, {"a"}, f"/actions/{i}")
        assert out["effective_level"] == 8 and "talent_source" not in out
        assert [v["prototype_hit"]["multiplier"] for v in out["attacks"]] == [1.2034, 7.8]
        assert out["special_reaction_events"][0]["ability_profile"]["parameters"]["multiplier"] == 2.6
    assert spec == _binding()
    assert records == [("current", 48, "beta", 123, [8])]
    assert resolver.summary()["talent_inputs"]["items"][1]["parameters"][1]["param"] == 3
    direct = {"effective_level": 11, "attacks": [{"prototype_hit": {"multiplier": .7}}]}
    assert resolver.resolve(direct, {"a"}, "/x") == direct


def test_manual_numbers_keep_their_level_without_becoming_table_values(lookup):
    resolver, _, _ = lookup
    spec = _binding()
    spec["effective_level"] = 8
    spec["attacks"][0]["prototype_hit"]["multiplier"] = 1.2034003
    spec["special_reaction_events"][0]["ability_profile"]["parameters"]["multiplier"] = 9
    source = deepcopy(spec)
    result = resolver.resolve(spec, {"a"}, "/actions/2")
    assert spec == source and result == {k: v for k, v in source.items() if k != "talent_source"}
    info = resolver.summary()["talent_inputs"]["items"][0]
    assert info["parameters"] == [] and info["table_level"] == 8
    assert info["manual"]["assigned_by_table"] is False
    assert [s["nearby_params"] for s in info["manual"]["samples"]] == [[1], [], []]
    assert info["manual"]["samples"][0]["path"] == "/actions/2/attacks/0/prototype_hit/multiplier"
    del spec["effective_level"]
    with pytest.raises(WorkerError, match="effective_level"):
        resolver.resolve(spec, {"a"}, "/actions/2")


def test_manual_candidates_are_bounded_and_not_counted_as_references(lookup):
    resolver, _, _ = lookup
    spec = _binding()
    spec["attacks"] += [{"prototype_hit": {"multiplier": 2.6}}] * 10
    resolver.resolve(spec, {"a"}, "/actions/0")
    item = resolver.summary()["talent_inputs"]["items"][0]
    assert item["manual"]["count"] == 11 and item["manual"]["omitted"] == 3
    assert len(item["manual"]["samples"]) == 8
    assert [p["param"] for p in item["parameters"]] == [1, 3]
    empty = {"talent_source": spec["talent_source"], "effective_level": 8}
    with pytest.raises(WorkerError):
        resolver.resolve(empty, {"a"}, "/actions/1")


@pytest.mark.parametrize("index", [False, -1, 0, 1.0, "1", 2, 4, 5, 6, 9])
def test_rejects_non_percent_missing_or_unlabelled_parameter(lookup, index):
    spec = _binding()
    spec["attacks"][0]["prototype_hit"]["multiplier"] = {"param": index}
    with pytest.raises(WorkerError) as rejected:
        lookup[0].resolve(spec, {"a"}, "/actions/0")
    assert rejected.value.details["writes"] is False
    assert rejected.value.details["path"] == "/actions/0/attacks/0/prototype_hit/multiplier"


def test_ambiguous_wrong_stale_or_pending_selection_is_never_guessed(lookup):
    resolver, _, fact = lookup
    spec = _binding()
    for actors, item in [({"a", "b"}, spec), ({"b"}, spec), ({"a"}, {**spec, "effective_level": 10}),
                         ({"a"}, {**spec, "talent_source": {"slot": "skill", "skill_id": 100}}),
                         ({"a"}, {"attacks": spec["attacks"]})]:
        with pytest.raises(WorkerError):
            resolver.resolve(item, actors, "/x")
    fact["status"] = "pending"
    with pytest.raises(WorkerError, match="尚未确认"):
        inputs.TalentInputs(payload(), resolver.jobs).resolve(spec, {"a"}, "/actions/2")


def test_explicit_checked_ranks_allow_table_read_without_upgrading_pending_evidence(lookup):
    resolver, requests, fact = lookup
    fact.update(status="pending", candidate_level=8, level_ranks=[1])
    fact.pop("table_level")
    spec = _binding()
    spec["effective_level"] = 8
    spec["talent_source"]["checked_ranks"] = [1]
    answer = resolver.resolve(spec, {"a"}, "/actions/0")
    assert answer["effective_level"] == 8 and answer["attacks"][0]["prototype_hit"]["multiplier"] == 1.2034
    item, = resolver.summary()["talent_inputs"]["items"]
    assert item["checked_ranks"] == [1] and item["level_basis"] == "author_declared"
    assert item["projection"] == fact["status"] == "pending"
    for level, ranks in [(8, [True]), (8, None), (8, []), (9, [1]), (8, [1, 1]), (8, [3]), (8, "1"), (None, [1])]:
        invalid = deepcopy(spec)
        invalid["effective_level"] = level
        invalid["talent_source"]["checked_ranks"] = ranks
        with pytest.raises(WorkerError):
            resolver.resolve(invalid, {"a"}, "/actions/1")
    # An earlier author declaration cannot turn into a default through the table cache.
    with pytest.raises(WorkerError):
        resolver.resolve(_binding(), {"a"}, "/actions/2")
    assert len(requests) == 1 and resolver.summary()["talent_inputs"]["templates"] == 1


def test_native_fill_reads_the_current_skill_and_serializes_literal_coefficients(tmp_path, accepted_source_database):
    if not accepted_source_database.is_file():
        pytest.skip("local release database not available")
    with closing(Worker(accepted_source_database, tmp_path / "domain", immutable_database=True)) as service:
        scope = bind(service)
        call(service, "candidate.change", {"action": "new_board", "expected_revision": 0}, scope=scope, op="new")
        setup = call(service, "candidate.arrange", {"expected_revision": 1, "request": {
            "duration": 40, "team": TEAM, "segments": [SEGMENT]}}, scope=scope, op="roster")
        level = setup["talent_review"]["items"][0]
        skill = get_skill(accepted_source_database, level["skill_id"], character_id=TEAM[0]["db_character_id"],
                          levels=[level["table_level"]])["items"][0]
        expected = skill["params"][str(level["table_level"])]["param_list"][0]
        call(service, "candidate.change", {"action": "prepare", "expected_revision": 2}, scope=scope, op="native")
        spec = {"select": {"segment": "loop", "action": "e"},
                "talent_source": {"slot": "skill", "skill_id": level["skill_id"]},
                "attacks": [{"id": "hit", "offsets": [.3], "orders": [2], "prototype_hit": {
                    "skill": "战技", "hit_name": "命中", "damage_type_ids": ["damage.elemental_skill"],
                    "damage_system": "classic", "element": "cryo", "multiplier": {"param": 1}}}]}
        params = {"request": {"source": "技能表第一个参数", "actions": [spec]}, "expected_revision": 3}
        prior = call(service, "candidate.read", scope=scope)
        bad = deepcopy(params)
        bad["request"]["actions"][0]["effective_level"] = 13
        assert "error" in service.dispatch(req("candidate.fill", bad, scope=scope, op="conflict"))
        preview = call(service, "candidate.fill", {**params, "preview": True}, scope=scope)
        assert preview["talent_inputs"]["items"][0]["parameters"][0]["value"] == expected
        assert call(service, "candidate.read", scope=scope) == prior
        saved = call(service, "candidate.fill", params, scope=scope, op="use")
        assert saved["talent_inputs"] == preview["talent_inputs"]
        assert saved["talent_review"]["different_abilities"] == 0
        plan = call(service, "candidate.read", scope=scope)["plan"]
        assert [h["multiplier"] for h in plan["manual_template"]["hits"]] == [expected] * 2
        assert [a["effective_level"] for a in plan["rotation_model"]["abilities"]
                if a.get("action_type_id") == "action.elemental_skill"] == [level["table_level"]] * 2
