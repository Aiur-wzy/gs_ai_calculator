"""Credit belongs to a formula, not a declaration or a displayed buff window."""
import copy

import pytest

from genshin_app.dsh_plugin_worker.hit_matches import hit_matches
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from genshin_app.effect_observation import observe_effects
from genshin_app.equipment.files import json_bytes


def example():
    plan = {"mechanics_model": {"rules": [{"id": "r", "source_id": "s",
            "effects": [{"id": k} for k in ("one", "two", "three")]}]}}
    hit = {"t": 0.0, "character": "a", "skill": "burst", "damage_system": "classic", "count": 7}
    result = {"hits": [dict(hit, id="physical", t=5), dict(hit, id="no", t=0),
                       dict(hit, id="other", t=3, character="b", damage_system="stellar")],
              "mechanics_trace": [{"type": "effect_applied", "rule_id": "r", "effect_id": eff, "event_id": name,
                                   "projected_effect_id": eff} for eff in ("one", "two", "three")
                                  for name in ("no", "physical", "other")],
              "damage_explanations": {"status": "complete",
                  "modifiers": {"x": {"effect_id": "one"}, "y": {"effect_id": "two"}},
                  "events": {key: {"event_id": key, "modifier_refs": refs, "outcome": {"origin": origin}}
                             for key, refs, origin in (("physical", ["x", "x", "y"], "engine_formula"),
                                                       ("other", ["x"], "engine_formula"),
                                                       ("no", ["y"], "fixed_override"))}}}
    return {"plan": plan, "result": result}


def test_exact_formula_edges_union_by_source_and_do_not_change_existing_observations():
    value = example()
    original = copy.deepcopy(value)
    query = {"view": "hit_matches", "source_id": "s", "limit": 1}
    report = hit_matches(value, query)
    assert report["selected_hit_rows"] == 3 and report["matched_union_rows"] == 2
    assert report["first_without_match"] == {"id": "no", "t": 0}
    assert report["total"] == 3 and report["next_offset"] == 1
    first, = report["items"]
    assert first["matched_rows"] == 2
    assert first["first"]["t"] == 3 and first["last"]["t"] == 5
    assert first["by_character"] == {"a": 1, "b": 1}
    assert first["by_system"] == {"classic": 1, "stellar": 1}
    second = hit_matches(value, dict(query, offset=1, character="b", damage_system="stellar"))
    assert second["selected_hit_rows"] == second["matched_union_rows"] == 1
    assert second["items"][0]["matched_rows"] == 0
    assert second["items"][0]["saved_state"] == "formula_consumed"
    third = hit_matches(value, dict(query, effect_id="three"))
    assert not third["matched_union_rows"] and third["items"][0]["saved_state"] == "applied_no_formula_evidence"
    assert value == original
    observed = []
    args = value["plan"], value["result"]
    assert observe_effects(*args) == observe_effects(*args, on_consumed=lambda h, key: observed.append((h, key)))
    assert len(observed) == len(set(observed)) == 3


def test_scope_is_explicit_when_formulas_are_absent_or_ambiguous():
    value = example()
    del value["result"]["damage_explanations"]
    response = hit_matches(value, {"view": "hit_matches"})
    assert response["explanation_status"] is None
    assert response["matched_union_rows"] == 0 and response["acceptance_effect"] == "none"
    value["result"]["hits"].append(value["result"]["hits"][0])
    with pytest.raises(WorkerError) as exc:
        hit_matches(value, {"view": "hit_matches"})
    assert exc.value.code == "ambiguous_hit_reference"


@pytest.mark.parametrize("query", [{"start": 2, "end": 1}, {"start": -1}, {"end": float("nan")}, {"owner": "a"},
                                   {"limit": 65}, {"offset": True}, {"skill": ""}, {"effect_id": None}])
def test_filter_errors_never_widen_a_query(query):
    with pytest.raises(WorkerError):
        hit_matches(example(), {"view": "hit_matches", **query})


def test_long_identity_pagination_makes_monotone_progress():
    value = example()
    value["plan"]["mechanics_model"]["rules"][0]["effects"] += [
        {"id": str(i) + "效"*230} for i in range(150)]
    offset = 0
    found = []
    while offset is not None:
        page = hit_matches(value, {"view": "hit_matches", "limit": 64, "offset": offset})
        assert len(json_bytes(page)) < 26 * 1024
        assert page["next_offset"] is None or page["next_offset"] > offset
        found.extend(item["effect_id"] for item in page["items"])
        offset = page["next_offset"]
    assert len(set(found)) == len(found) == 153
