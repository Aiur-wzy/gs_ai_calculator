"""Opt-in evidence queries never edit, trial, recover or change the reviewed input."""

import json
from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker import mechanism_evidence as evidence
from genshin_app.dsh_plugin_worker.service import Worker
from genshin_engine.execution_control import ExecutionCancelled
from tests.test_dsh_plugin_component_examples import casts
from tests.test_dsh_plugin_core_review import ledger
from tests.test_dsh_plugin_run_diagnostics import submit
from tests.test_dsh_plugin_worker import bind, call, req, reviewed_plan_path
from tests.test_dsh_plugin_worker import worker as worker  # noqa: PLC0414


def _inspect(worker, scope, topic="actions", **options):
    return worker.dispatch(
        req(
            "candidate.inspect",
            {"action": "diagnostics", "request": {"view": "evidence", "topic": topic, **options}},
            scope=scope,
        )
    )


def _read(worker, scope, topic="actions", **options):
    answer = _inspect(worker, scope, topic, **options)
    assert answer["ok"], answer
    payload = answer["data"]
    data = payload["result"]["data"]
    assert payload["writes"] is False and payload["result"]["code"] == 0
    assert data["basis"] == payload["source"] == ("saved_calculation" if "run_id" in options else "current_input")
    assert data["acceptance_effect"] == "none" and data["view"] == "evidence" and data["topic"] == topic
    assert len(data["items"]) <= options.get("limit", 4)
    return data


def _edit(worker, scope, plan, revision=0):
    return call(
        worker,
        "candidate.edit",
        {"expected_revision": revision, "plan": plan},
        scope=scope,
        op=f"edit-evidence-{revision}",
    )


def _plan():
    rows = (
        ("first", "skill"),
        ("second", "skill"),
        ("move", "dash"),
        ("pause", "wait"),
        ("out", "switch"),
        ("opt-out", "skill"),
        ("special", "burst"),
    )
    rotation = {
        "actions": [{"id": cast, "ability_id": ability, "start": i} for i, (cast, ability) in enumerate(rows)],
        "abilities": [
            {"id": name, "action_type_id": "action." + name, "character": "a"}
            for name in ("skill", "burst", "dash", "wait", "switch")
        ],
        "damage_report": {"non_damage_action_ids": ["opt-out"]},
        "events": [
            {
                "id": "one",
                "action_id": "second",
                "type": "energy_spawn",
                "t": 1.4,
                "source": "private free text",
                "status": "assumed",
            }
        ],
    }
    return {
        "kind": "genshin-plan",
        "rotation_model": rotation,
        "manual_template": {
            "hits": [
                {
                    "id": "p",
                    "character": "a",
                    "damage_system": "stellar",
                    "reaction": {"type": "stellar_superconduct", "factor": 1, "layers": 5},
                },
                {"id": "orphan", "character": "b", "damage_system": "classic"},
            ]
        },
        "mechanics_model": {
            "hit_patterns": [
                {
                    "id": "pattern",
                    "action_id": "first",
                    "prototype_hit_id": "p",
                    "offsets": [0.1, 0.2],
                    "orders": [1, 2],
                }
            ],
            "special_reaction_events": [
                {
                    "action_id": "special",
                    "kind": "direct_lunar_damage",
                    "ability_profile": {"ability_binding": {"character_id": "a"}},
                }
            ],
        },
    }


def test_features_absent_from_history_only_and_legacy_inspects_are_unchanged(tmp_path, worker):
    expected = {
        "candidate.inspect.evidence.v1",
        *("candidate.inspect.evidence." + topic + ".v1" for topic in ("actions", "energy", "damage")),
    }
    assert expected.issubset(call(worker, "runtime.hello")["features"])
    old = Worker(None, tmp_path / "history")
    try:
        assert expected.isdisjoint(call(old, "runtime.hello")["features"])
        assert _inspect(old, bind(old))["error"]["code"] == "database_required"
    finally:
        old.close()
    scope = bind(worker)
    assert _inspect(worker, scope)["error"]["code"] == "candidate_empty"
    _edit(worker, scope, {"kind": "genshin-whiteboard"})
    assert _inspect(worker, scope)["error"]["code"] == "native_plan_required"
    _edit(worker, scope, {"kind": "genshin-plan", "manual_template": {"hits": [{"id": "static"}]}}, 1)
    assert _read(worker, scope)["reason"] == "no_rotation"
    legacy = worker.dispatch(req("candidate.inspect", {"action": "diagnostics"}, scope=scope))
    assert legacy["error"]["code"] == "matching_run_required"


def test_whole_input_pages_find_action_without_hit_and_hit_without_action(worker, monkeypatch):
    scope = bind(worker)
    plan = _plan()
    saved = _edit(worker, scope, plan)
    before = call(worker, "candidate.read", scope=scope)
    assert set(saved) == {"revision", "input_sha256"}
    for name in ("get", "submit", "matching_run", "reviewed_calculation", "edit", "change"):
        monkeypatch.setattr(
            worker.jobs, name, lambda *a, **kw: pytest.fail("input-only query touched job or write path")
        )
    data = _read(worker, scope, limit=1)
    assert data["checked"] == 4 and data["omitted"] == 3 and data["first_unbound_offset"] == 1
    assert data["items"][0]["facts"]["declared_occurrences"] == 2
    assert data["items"][0]["facts"]["binding_count"] == 1
    assert "reported_rows" not in data["items"][0]["facts"]
    second = _read(worker, scope, offset=data["next_offset"], limit=1)
    (item,) = second["items"]
    assert item["state"] == "unknown"
    assert item["facts"]["action_id"] == "second" and item["facts"]["first_spawn_index"] == 0
    assert item["facts"]["reason"] == "no_direct_binding"
    end = _read(worker, scope, offset=2)
    special, orphan = end["items"]
    assert special["facts"]["declared_occurrences"] == 1
    assert special["facts"]["first_binding"] == "/mechanics_model/special_reaction_events/0"
    assert orphan["facts"]["prototype_index"] == 1 and orphan["facts"]["reason"] == "unbound_prototype"
    assert "next_offset" not in end
    assert _read(worker, scope, offset=4)["reason"] == "page_end"
    assert _read(worker, scope, actor="a", action_id="second")["items"] == [item]
    assert _inspect(worker, scope, actor="b", action_id="second")["error"]["code"] == "invalid_diagnostic_query"
    assert _read(worker, scope, actor="b")["items"] == [orphan]
    assert _read(worker, scope, actor="not-here")["reason"] == "no_match"
    assert _read(worker, scope, action_id="move")["items"] == []
    assert _read(worker, scope, topic="energy")["items"][0]["state"] == "assumed"
    assert "private free text" not in str(_read(worker, scope, topic="energy"))
    assert before == call(worker, "candidate.read", scope=scope)


def test_single_and_pattern_cannot_both_claim_one_prototype(worker):
    scope = bind(worker)
    plan = _plan()
    plan["mechanics_model"]["hit_events"] = [{"action_id": "second", "hit_id": "p"}]
    _edit(worker, scope, plan)
    first, second = _read(worker, scope, limit=2)["items"]
    for item in (first, second):
        assert item["facts"]["reason"] == "unresolved_binding"
        assert "declared_occurrences" not in item["facts"]


def test_conflicting_damage_owners_do_not_supply_action_counts(worker):
    scope = bind(worker)
    plan = _plan()
    plan["manual_template"]["hits"][0]["character"] = "b"
    model = plan["mechanics_model"]
    model["hit_events"] = [{"action_id": "second", "hit_id": "orphan"}]
    profile = model["special_reaction_events"][0]["ability_profile"]
    profile["ability_binding"].update(character_id="b", ability_id="burst")
    _edit(worker, scope, plan)
    rows = _read(worker, scope, "actions", actor="a")["items"]
    assert len(rows) == 3
    for item, group in zip(rows, ("hit_patterns", "hit_events", "special_reaction_events"), strict=True):
        facts = item["facts"]
        assert item["state"] == "unknown" and facts["reason"] == "unresolved_binding"
        assert facts["invalid_binding"] == f"/mechanics_model/{group}/0"
        assert facts["binding_count"] == 1 and "declared_occurrences" not in facts
    assert len(_read(worker, scope, "damage", actor="b")["items"]) == 3
    profile["ability_binding"].update(character_id="a", ability_id="skill")
    _edit(worker, scope, plan, 1)
    (item,) = _read(worker, scope, action_id="special")["items"]
    assert item["state"] == "unknown" and "declared_occurrences" not in item["facts"]


@pytest.mark.parametrize(
    "case", ("legacy", "both", "partial", "pattern", "conflict", "duplicate", "shared", "shared-exact")
)
def test_legacy_action_links_agree_with_declared_preflight(worker, case):
    from genshin_engine.rotation_preflight_bindings import prepare_mechanics_bindings
    from tests.test_mechanics_execution import action, fixture

    template, rotation, model = fixture((0.2, 0.3))
    links = rotation["action_hit_links"] = [{"hit_id": h, "action_id": "cast"} for h in ("h0", "h1")]
    if case in ("legacy", "duplicate"):
        model["hit_events"] = []
    elif case == "partial":
        model["hit_events"].pop()
    elif case in ("pattern", "shared", "shared-exact"):
        template["hits"].pop()
        model["hit_events"] = []
        pattern = {"id": "p", "action_id": "cast", "prototype_hit_id": "h0", "offsets": [0.2, 0.3], "orders": [1, 2]}
        model["hit_patterns"] = [pattern]
        links[1]["hit_id"] = "p:1"
    if case == "duplicate":
        links.append(dict(links[0]))
    elif case in ("conflict", "shared", "shared-exact"):
        rotation["actions"].append(action("other", start=0.1, end=0.2, order=1))
        if case in ("shared", "shared-exact"):
            model["hit_patterns"].append(dict(pattern, id="q", action_id="other"))
            if case == "shared-exact":
                links[0].update(action_id="other", hit_id="q:2")
        else:
            links[0]["action_id"] = "other"

    issues = []
    _, _, projected = prepare_mechanics_bindings(template, rotation, model, issues)
    scope = bind(worker)
    plan = {"kind": "genshin-plan", "manual_template": template, "rotation_model": rotation, "mechanics_model": model}
    _edit(worker, scope, plan)
    page = _read(worker, scope)
    assert "unbound_actions" not in page and len(page["items"]) == len(rotation["actions"])
    if case in ("conflict", "duplicate", "shared"):
        assert issues[0]["code"] == ("action_hit_link_duplicate" if case == "duplicate" else "action_hit_link_conflict")
        for item in page["items"]:
            facts = item["facts"]
            assert item["state"] == "unknown" and facts["reason"] == "unresolved_binding"
            assert facts["invalid_binding"].startswith("/rotation_model/action_hit_links/")
            assert "declared_occurrences" not in facts
    else:
        assert not issues
        for item in page["items"]:
            facts = item["facts"]
            matching = [row for row in projected if row["action_id"] == facts["action_id"]]
            assert item["state"] == "declared" and facts["declared_occurrences"] == len(matching) == 2
            assert facts["binding_count"] == (1 if model["hit_patterns"] else 2)
            assert facts["first_binding"].startswith("/rotation_model/" if case == "legacy" else "/mechanics_model/")
            assert facts["first_prototype_index"] == 0


def test_old_rotation_links_do_not_infer_missing_actions_or_count_aggregates(worker):
    scope = bind(worker)
    plan = _plan()
    del plan["mechanics_model"]
    plan["manual_template"]["hits"][0]["count"] = 2
    plan["rotation_model"]["action_hit_links"] = [
        {"action_id": "first", "hit_id": "p"},
        {"action_id": "missing", "hit_id": "orphan"},
        {"action_id": "second", "hit_id": "missing-hit"},
    ]
    _edit(worker, scope, plan)
    for cast in ("first", "second"):
        (item,) = _read(worker, scope, action_id=cast)["items"]
        assert item["state"] == "unknown" and item["facts"]["reason"] == "unresolved_binding"
        assert "declared_occurrences" not in item["facts"]
    (dangling,) = _read(worker, scope, actor="b")["items"]
    assert dangling["facts"]["reason"] == "unresolved_action"
    assert dangling["facts"]["binding"] == "/rotation_model/action_hit_links/1"
    plan["manual_template"]["hits"][0].update(count=1, t=0.5)
    plan["manual_template"]["hits"].append({"id": "early", "character": "a", "t": 0.9})
    plan["rotation_model"]["action_hit_links"][2]["hit_id"] = "early"
    _edit(worker, scope, plan, 1)
    first, second = _read(worker, scope, limit=2)["items"]
    assert first["state"] == "declared" and first["facts"]["declared_occurrences"] == 1
    assert second["state"] == "unknown" and second["facts"]["reason"] == "unresolved_binding"


def test_import_with_shared_pattern_and_bad_references_keeps_unambiguous_paths(worker):
    scope = bind(worker)
    plan = _plan()
    model = plan["mechanics_model"]
    model["hit_patterns"].append(dict(model["hit_patterns"][0], id="repeat", action_id="second"))
    model["hit_events"] = [{"action_id": "unknown", "hit_id": "orphan"}]
    _edit(worker, scope, plan)
    items = _read(worker, scope)["items"]
    assert [i["facts"]["declared_occurrences"] for i in items[:2]] == [2, 2]
    assert items[-1]["facts"]["direction"] == "reference_to_action"
    assert items[-1]["facts"]["binding"] == "/mechanics_model/hit_events/0"
    model["hit_patterns"][1]["orders"] = []
    _edit(worker, scope, plan, 1)
    facts = _read(worker, scope, action_id="second")["items"][0]["facts"]
    assert facts["reason"] == "unresolved_binding" and "declared_occurrences" not in facts
    assert facts["invalid_binding"] == "/mechanics_model/hit_patterns/1"
    plan["rotation_model"]["actions"].append({"id": "first", "ability_id": "skill"})
    _edit(worker, scope, plan, 2)
    assert all(i["state"] == "unknown" for i in _read(worker, scope, action_id="first")["items"])


@pytest.mark.parametrize(
    "bad",
    [
        {"topic": "objective_trials"},
        {"topic": "equipment"},
        {"topic": "energy", "action_id": "first"},
        {"topic": "actions", "hit_index": 1},
        {"topic": "damage", "hit_index": 0},
        {"topic": "damage", "run_id": "r", "hit_index": False},
        {"topic": "damage", "action_id": "first"},
        {"limit": True},
        {"offset": False},
        {"limit": 9},
        {"offset": -1},
        {"offset": 2**53},
        {"actor": []},
        {"action_id": "\n"},
        {"actor": ""},
        {"run_id": None},
        {"query": {"view": "objective_trials"}},
        {"recorded_only": False},
        {"user_turns": []},
    ],
)
def test_no_nested_trials_or_broadened_filters(worker, bad):
    scope = bind(worker)
    _edit(worker, scope, _plan())
    assert _inspect(worker, scope, **bad)["error"]["code"] in {"invalid_request", "invalid_diagnostic_query"}


def test_all_routes_available_without_edit_delta_and_input_never_claims_coverage(worker):
    scope = bind(worker)
    plan = _plan()
    _edit(worker, scope, plan)
    _edit(worker, scope, plan, 1)
    groups = _read(worker, scope, "damage")["items"]
    assert len(groups) == 3
    first = groups[0]["facts"]
    assert first["mode"] == "explicit_factor" and first["factor"] == 1 and "layers" not in first
    assert not first["elemental_model"] and first["first"] == "/manual_template/hits/0"
    assert groups[-1]["facts"]["mode"] == "dynamic" and groups[-1]["state"] == "declared"
    assert _read(worker, scope, "damage", actor="a")["items"] == [groups[0], groups[2]]
    assert _read(worker, scope, "damage", actor="b")["items"] == groups[1:2]


def test_only_exact_current_head_can_supply_saved_evidence(worker, monkeypatch):
    scope = bind(worker)
    saved = _edit(worker, scope, _plan())
    owner = worker.scopes[scope]
    with worker.jobs.connection() as db:
        sha = saved["input_sha256"]
        db.execute(
            "INSERT INTO runs(id,owner,operation,instance,sha,input,intent,state)"
            " SELECT ?,?,?,?,sha,input,?,? FROM candidates WHERE owner=?",
            ("active", owner, "test", "older-worker", f"candidate:1:{sha}", "running", owner),
        )
    monkeypatch.setattr(worker.jobs, "get", lambda *a: pytest.fail("query would recover an active job"))
    for run in ("active", "other"):
        assert _inspect(worker, scope, run_id=run)["error"]["code"] == "matching_run_required"
    assert _read(worker, scope)["basis"] == "current_input"
    original = evidence._INSPECTORS["actions"]

    def edit_during_read(*args):
        original(*args)
        _edit(worker, scope, _plan(), 1)

    monkeypatch.setitem(evidence._INSPECTORS, "actions", edit_during_read)
    assert _inspect(worker, scope)["error"]["code"] == "candidate_changed"
    with worker.jobs.connection() as db:
        db.execute("UPDATE candidates SET sha='corrupt' WHERE owner=?", (owner,))
    assert _inspect(worker, scope)["error"]["code"] == "candidate_changed"


def _fixture(topic, value, **options):
    query = {"topic": topic, "view": "evidence", **options}
    page = evidence._Page(query, True)
    evidence._INSPECTORS[topic](value["plan"], value["result"], query, page)
    return page.finish()


def test_unmapped_record_missed_damage_and_verified_entries_are_distinct():
    value = casts()
    value["plan"]["mechanics_model"] = {
        "special_reaction_events": [{"kind": "direct_lunar_damage", "action_id": key} for key in ("left", "right")]
    }
    original = deepcopy(value)
    (left,) = _fixture("actions", value, action_id="left")["items"]
    assert left["facts"]["reported_rows"] == 4 and left["state"] == "observed"
    assert value == original
    result = value["result"]
    result["damage_explanations"]["sources"]["5"]["lineage_status"] = "unknown"
    left, unverified = _fixture("actions", value, action_id="left")["items"]
    assert left["facts"]["verified_rows"] == 3 and left["facts"]["partial"]
    assert "reported_rows" not in left["facts"]
    assert unverified["facts"]["hit_index"] == 5 and unverified["facts"]["reason"] == "unverified_lineage"
    result["hits"] = result["hits"][:5]
    log = result["rotation_check"]["event_log"]
    log.extend({"action_id": "left", "type": "mechanics_hit", "status": "missed", "cycle": n} for n in (0, 1))
    (left,) = _fixture("actions", value, action_id="left")["items"]
    assert left["facts"]["reported_rows"] == 0 and left["facts"]["missed"] == 1
    assert left["facts"]["reason"] == "recorded_miss"
    result["damage_report_window"]["excluded_hit_count"] = 1
    assert "reported_rows" not in _fixture("actions", value, action_id="left")["items"][0]["facts"]


@pytest.mark.parametrize(
    "kind",
    ("repeat", "other-target", "no-lineage", "duplicate", "weight", "aggregate", "late", "pre-start", "wrong-variant"),
)
def test_ambiguous_or_weighted_rows_have_no_reverse_attribution(kind):
    value = casts()
    result, plan = value["result"], value["plan"]
    hit = result["hits"][0]
    if kind == "repeat":
        result["rotation_check"]["event_log"][0]["source_cycle"] = 1
    elif kind == "other-target":
        hit["target_id"] = "other"
    elif kind == "no-lineage":
        del result["damage_explanations"]["sources"]["0"]["action_id"]
    elif kind == "duplicate":
        result["hits"].append(hit)
    elif kind == "weight":
        hit["result_weight"] = 0.5
    elif kind == "aggregate":
        hit["count"] = 2
    elif kind == "pre-start":
        hit["t"] = result["damage_explanations"]["events"]["0"]["t"] = 0.8
    elif kind == "wrong-variant":
        result["damage_explanations"]["sources"]["0"]["variant_id"] = "hold"
    else:
        result["rotation_check"]["event_log"][0]["t"] += 0.01
    assert evidence.hit_action(plan, result, 0) == {}
    first = _fixture("actions", value)["items"][0]["facts"]
    assert "reported_rows" not in first


def test_declared_particle_pickup_preserves_its_own_time_quantity_and_order(worker):
    scope = bind(worker)
    plan = _plan()
    events = plan["rotation_model"]["events"]
    events[0].update(t=1.0, count=5, order=202, particle_type="particle", lost_count=1)
    events.extend(
        [
            {"id": "pickup", "type": "energy_credit", "spawn_id": "one", "credit_at": 1.3, "count": 4, "order": 203},
            {"id": "direct", "type": "energy_direct", "t": 1.3, "order": 204, "amounts": {"a": 2}},
        ]
    )
    _edit(worker, scope, plan)
    spawn, credit, direct = _read(worker, scope, "energy")["items"]
    assert spawn["facts"]["t"] == 1.0 and spawn["facts"]["count"] == 5 and spawn["facts"]["lost_count"] == 1
    facts = credit["facts"]
    assert facts["credit_at"] == 1.3 and facts["count"] == 4 and facts["spawn_id"] == "one"
    assert facts["order"] == 203 < direct["facts"]["order"]
    assert "t" not in facts and "recipient" not in facts and "gain" not in facts
    events[1].update(t=99, character="a")
    _edit(worker, scope, plan, 1)
    assert _read(worker, scope, "energy", offset=1, limit=1)["items"] == [credit]
    (recipient,) = _read(worker, scope, "energy", actor="a")["items"]
    assert recipient["facts"]["id"] == "direct" and recipient["facts"]["declared_amount"] == 2


def test_critical_income_is_single_omission_not_theoretical_spawn():
    plan, log = ledger(
        [("energy_spawn", 0, 25.054), ("energy_credit", 4.31403, 25.18), ("action", (60, 60), 25.22)], start=55.68597
    )
    plan["rotation_model"]["events"][0]["status"] = "assumed"
    value = {"plan": plan, "result": {"rotation_check": {"event_log": log}}}
    data = _fixture("energy", value, actor="p")
    (row,) = data["items"]
    facts = row["facts"]
    assert facts["source_basis"] == "declared" and facts["assumption"] is True
    assert facts["spawn_log_index"] == 0 and facts["log_index"] == 1
    assert (facts["spawn_t"], facts["credit_t"], facts["cast_t"]) == (25.054, 25.18, 25.22)
    assert facts["deficit"] == pytest.approx(4.31403)
    assert facts["without"] == pytest.approx(55.68597)
    assert _fixture("energy", value, actor="other")["items"] == []
    # The compatibility path retains the original wire shape.
    old = evidence.decisive_income(plan, log)["actors"][0]
    assert "spawn_log_index" not in old
    log[1]["status"] = "not_verified"
    data = _fixture("energy", value)
    assert data["unverified"] and not data["items"] and data["reason"] == "partial_ledger"
    assert _fixture("energy", {"plan": plan, "result": {}})["reason"] == "no_ledger"


def test_cancel_before_inspection_is_not_translated_to_an_empty_page(worker, monkeypatch):
    scope = bind(worker)
    _edit(worker, scope, _plan())
    owner = worker.scopes[scope]

    def cancel():
        raise ExecutionCancelled()

    monkeypatch.setattr(evidence, "check_execution_cancelled", cancel)
    with pytest.raises(ExecutionCancelled):
        evidence.inspect_evidence(
            worker.jobs, owner, worker.jobs.candidate(owner), None, {"view": "evidence", "topic": "actions"}
        )


def test_read_real_reviewed_calculation_without_recovery_mutation_or_trials(
    tmp_path, accepted_source_database, monkeypatch
):
    from genshin_db import queries

    if not accepted_source_database.is_file():
        pytest.skip("local release database not available")
    runtime = Worker(accepted_source_database, tmp_path / "immutable", immutable_database=True)
    try:
        scope = bind(runtime)
        with runtime.jobs.database_read_scope():
            plan = json.loads(reviewed_plan_path(accepted_source_database).read_bytes())
        saved = submit(runtime, scope, plan, 0)
        run = saved["run_id"]
        assert saved["state"] == "settled" and saved["calculation_status"] == "complete"
        before = call(runtime, "candidate.read", scope=scope)
        owner = runtime.scopes[scope]

        def all_records():
            with runtime.jobs.connection() as db:
                return list(db.iterdump())

        initial = all_records()
        with monkeypatch.context() as guard:
            for method in ("_recover", "submit", "edit", "change"):
                guard.setattr(runtime.jobs, method, lambda *a, **kw: pytest.fail("unexpected mutation"))
            response = _inspect(runtime, scope, run_id=run)["data"]
            assert response["matches_current_revision"] is True and response["revision"] == 1
            assert response["calculation_currency"] == "current"
            assert response["input_sha256"] == before["input_sha256"]
            assert response["result_fingerprint"] == saved["receipt"]["result_fingerprint"]
            rows = response["result"]["data"]["items"]
            assert [r["facts"]["reported_rows"] for r in rows] == [1, 2, 3]
            assert all(r["state"] == "observed" for r in rows)
            assert all(r["state"] == "declared" for r in _read(runtime, scope)["items"])
            (sample,) = _read(runtime, scope, "damage", run_id=run, hit_index=1)["items"]
            facts = sample["facts"]
            assert facts["hit_index"] == facts["effect_evidence"]["hit_index"] == 1
            assert facts["event_id"] == facts["effect_evidence"]["event_id"] == "h1"
            assert facts["action_id"] == "burst-cast" and facts["action_index"] == 1
            assert facts["expected"] == facts["amount"]
            assert _read(runtime, scope, "damage", run_id=run, actor="b")["items"][0]["facts"]["rows"] == 3
            for bad in ({"hit_index": 1, "actor": "b"}, {"hit_index": 6}):
                assert (
                    _inspect(runtime, scope, "damage", run_id=run, **bad)["error"]["code"] == "invalid_diagnostic_query"
                )
            assert _read(runtime, scope, "energy", run_id=run)["checked"] == 2
            assert all_records() == initial
        with monkeypatch.context() as during:
            inspect = evidence._INSPECTORS["actions"]

            def invalidate(*args):
                inspect(*args)
                with runtime.jobs.connection() as db:
                    db.execute("UPDATE runs SET sequence=sequence+1 WHERE id=?", (run,))

            during.setitem(evidence._INSPECTORS, "actions", invalidate)
            assert _inspect(runtime, scope, run_id=run)["error"]["code"] == "progress_changed"
        with monkeypatch.context() as during:
            read = runtime.jobs.reviewed_calculation

            def disagree(*args):
                key, result, receipt, *rest = read(*args)
                return key, result, {**receipt, "result_fingerprint": "0" * 64}, *rest

            during.setattr(runtime.jobs, "reviewed_calculation", disagree)
            assert _inspect(runtime, scope, run_id=run)["error"]["code"] == "artifact_changed"
        other = bind(runtime, "other")
        _edit(runtime, other, plan)
        assert _inspect(runtime, other, run_id=run)["error"]["code"] == "matching_run_required"
        get_meta = queries.get_meta
        with monkeypatch.context() as changed:
            changed.setattr(queries, "get_meta", lambda path: {**get_meta(path), "replaced": True})
            assert _inspect(runtime, scope, run_id=run)["error"]["code"] == "matching_run_required"
        path, _ = runtime.jobs.artifact(owner, run, "calculated")
        path.write_bytes(b"{}")
        assert _inspect(runtime, scope, run_id=run)["error"]["code"] == "artifact_changed"
        with runtime.jobs.connection() as db:
            db.execute(
                "INSERT INTO runs(id,owner,operation,instance,sha,input,intent,state)"
                " SELECT 'later', owner, 'subsequent', instance, sha, input, intent, 'failed' "
                "FROM runs WHERE id=?",
                (run,),
            )
        assert _inspect(runtime, scope, run_id=run)["error"]["code"] == "matching_run_required"
        _edit(runtime, scope, plan, 1)
        assert _inspect(runtime, scope, run_id=run)["error"]["code"] == "matching_run_required"
    finally:
        runtime.close()
