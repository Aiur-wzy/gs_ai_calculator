"""Grouped edits target only explicitly chosen fields of immutable input revisions."""
from tests.test_dsh_plugin_fill import declaration, prepared_board
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import bind, call, req


def test_discover_actual_damage_and_benefit_ids_before_filling_a_buff(worker):
    from genshin_engine.registry import REACTION_TYPES, get_registry

    scope = bind(worker)
    assert "data.registry.v1" in call(worker, "runtime.hello")["features"]
    expected = get_registry()
    request = {"view": "registry"}
    actual = call(worker, "data.query", request, scope=scope)
    assert {k: actual[k] for k in expected} == expected
    assert actual["reaction_types"] == list(REACTION_TYPES)
    subset = call(worker, "data.query", {**request, "request": {"zone": "crit_rate"}}, scope=scope)
    assert subset["benefit_types"] == [v for v in expected["benefit_types"] if v["zone"] == "crit_rate"]
    assert len(subset["benefit_types"]) == 1 and subset["benefit_types"][0]["stat"] == "all"
    error = worker.dispatch(req("data.query", {**request, "request": {"zone": "wrong"}}, scope=scope))
    assert error["error"]["details"]["available"] == actual["zones"]
    assert call(worker, "candidate.summary", scope=scope)["revision"] == 0


def test_missing_reaction_visible_before_preflight_and_can_fill_once_with_exact_count(worker):
    assert "candidate.fill.prototype_defaults.v1" in call(worker, "runtime.hello")["features"]
    scope, _ = prepared_board(worker, turns=2)
    fixture = declaration(2)
    fixture.pop("elemental_model")
    attack = fixture["actions"][0]["attacks"][0]
    attack.pop("application")
    attack.pop("application_profile")
    attack["prototype_hit"]["damage_system"] = "stellar"
    reply = call(worker, "candidate.fill", {"expected_revision": 3, "request": fixture}, scope=scope, op="add")
    assert reply["revision"] == 4
    original = call(worker, "candidate.read", scope=scope)
    summary = call(worker, "candidate.progress", scope=scope)["input"]["declarations"]
    assert summary == reply["declarations"]
    assert summary["first_missing_index"] == {"stellar": 0}
    assert summary["missing_reaction_type"] == {"stellar": 2}
    spec = {"where": {"damage_system": "stellar", "character": "a", "element": "cryo"}, "expected_count": 2,
            "values": {"reaction": {"type": "stellar_superconduct"}}}

    def params(rows, revision=4):
        return {"expected_revision": revision,
                "request": {"source": "虚构的静态模板，按指定反应补充", "prototype_defaults": rows}}

    for i, (rows, expected) in enumerate((
            ([dict(spec, expected_count=1)], "fill_selection_changed"),
            ([dict(spec, where={"damage_system": "lunar"})], "fill_selection_changed"),
            ([spec, spec], "invalid_fill"),
            ([dict(spec, values={"multiplier": 2})], "fill_conflict"),
            ([dict(spec, values={"character": "c"})], "invalid_request"),
            ([dict(spec, values={})], "invalid_fill"))):
        failed = worker.dispatch(req("candidate.fill", params(rows), scope=scope, op=f"invalid-{i}"))
        assert failed["error"]["code"] == expected, failed
    preview = call(worker, "candidate.fill", {**params([spec]), "preview": True}, scope=scope)
    assert not preview["writes"] and preview["declarations"]["missing_reaction_type"] == {}
    assert call(worker, "candidate.read", scope=scope) == original
    committed = call(worker, "candidate.fill", params([spec]), scope=scope, op="apply")
    assert committed["revision"] == 5 and committed["writes"]
    assert committed["completed_prototypes"] == [
        {"count": 2, "first_index": 0, "last_index": 1, "fields": ["reaction"]}]
    assert call(worker, "candidate.fill", params([spec]), scope=scope, op="apply") == committed
    changed = call(worker, "candidate.read", scope=scope)
    assert changed["plan"]["manual_template"]["hits"] == [
        {**hit, **spec["values"]} for hit in original["plan"]["manual_template"]["hits"]]
    again = worker.dispatch(req("candidate.fill", params([spec], revision=5), scope=scope, op="again"))
    assert again["error"]["code"] == "fill_conflict"
    assert call(worker, "candidate.read", scope=scope) == changed
