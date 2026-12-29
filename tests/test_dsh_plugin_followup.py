"""F1/F2 control pairs. No task writes, simulations, retries or history reads by rechecks."""
from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker import (
    action_observation,
    income_recheck,
    pilot_facts,
)
from genshin_app.dsh_plugin_worker.impact_evidence import capture_impact
from genshin_app.dsh_plugin_worker.requirement_evidence import _Read
from genshin_app.equipment.files import json_bytes
from genshin_app.task_evidence import prepare_record
from tests.test_dsh_plugin_evidence import _edit, _inspect
from tests.test_dsh_plugin_impact import plan
from tests.test_dsh_plugin_progress import metadata  # noqa: F401
from tests.test_dsh_plugin_requirements import BASE, A, D, E, S, hit, native, note
from tests.test_dsh_plugin_worker import bind, call, req
from tests.test_dsh_plugin_worker import worker as worker  # noqa: PLC0414

BOUNDS = {"space": "native", "left": "n0", "right": "n3"}
DASH = {**D, "after": "last_hit"}
SPEC = {**BASE, "between": BOUNDS, "items": [A, DASH]}


def test_probe_exact_scope_and_original_comparator_without_persistence(worker, monkeypatch):
    owner = bind(worker)
    p = native(E, A, D, S)
    hit(p, 2, cast=1)
    _edit(worker, owner, p)
    saved = prepare_record(note(A, DASH, between=BOUNDS), p)
    _, expected = _Read(p, None, [saved], None).rows(saved)[1]
    monkeypatch.setattr("genshin_app.dsh_plugin_worker.task_records.publish", lambda *_: pytest.fail("no writes"))
    monkeypatch.setattr(worker.jobs, "matching_run", lambda *_: pytest.fail("no run request"))
    for _ in range(2):
        reply = _inspect(worker, owner, "requirements", probe=SPEC)
        assert reply["ok"], reply
        result = reply["data"]
        assert not result["writes"] and result["task_revision"] == 0
        data = result["result"]["data"]
        assert data["probe"] == SPEC and data["checked"] == 2
        assert not {"anchor", "next", "next_offset"} & data.keys()
        item, = data["items"]
        assert item["state"] == "declared" and item["facts"]["reason"] == "order_conflict"
        assert item["facts"] == {"evidence_type": "tested",
                                 **{k: v for k, v in expected.items() if k != "requirement_id" and v is not None}}
    for field, value in (("requirement_id", "probe"), ("limit", 1), ("offset", 0), ("anchor", "a"*64)):
        assert not _inspect(worker, owner, "requirements", probe=SPEC, **{field: value})["ok"]
    for extra in ({"v": True}, {"sources": BASE["sources"]*2}, {"through": 0}, {"links": []},
                  {"items": [A]*8+[DASH]}, {"items": [A, D]}, {"items": [A, DASH, DASH]},
                  {"items": [A, {**DASH, "after": "natural_language"}]}, {"between": {"space": "native", "left": "n0"}}):
        assert not _inspect(worker, owner, "requirements", probe={**SPEC, **extra})["ok"]
    for patch, why in (({"between": {**BOUNDS, "left": "absent"}}, "binding_changed"),
                       ({"items": [A, E | {"after": "last_hit"}]}, "missing_declaration")):
        page = _inspect(worker, owner, "requirements", probe=SPEC | patch)["data"]["result"]["data"]
        assert page["items"][0]["facts"]["evidence_type"] == "insufficient"
        assert page["items"][0]["facts"]["reason"] == why
    for items, reason in (([{**A, "minimum": 1}], "minimum_met"),
                          ([A, {**D, "gap_us": 1000000}], "gap_checked")):
        page = _inspect(worker, owner, "requirements", probe=SPEC | {"items": items})["data"]["result"]["data"]
        assert page["items"][0]["facts"]["reason"] == reason
        assert page["items"][0]["facts"]["evidence_type"] == "tested"
    assert _inspect(worker, owner, "requirements")["data"]["result"]["data"]["reason"] == "no_requirements"


def _observed():
    p = native(E, A, D, S)
    p["rotation_model"]["actions"][1]["occupation_end"] = 2
    hit(p, 2, cast=1)
    starts = [{"type": "action", "status": "passed", "cycle": 0, "action_id": "n"+str(i),
               "t": i, "order": i, "character": "a", "action_type_id": it["op"]} for i, it in ((1, A), (2, D))]
    event = {"type": "mechanics_hit", "status": "passed", "cycle": 0, "action_id": "n1",
             "id": "h0", "order": 9, "t": 2}
    graph = {"status": "complete", "events": {"e": {"event_id": "h0", "source_ref": "s", "t": 2,
              "character": "a", "outcome": {"origin": "engine_formula"}}},
             "sources": {"s": {"action_id": "n1", "ability_id": "n1", "target_id": "x", "element": "pyro",
                               "character": "a", "lineage_status": "execution_bound", "cycle": 0}}}
    result = {"rotation_check": {"event_log": [*starts, event]}, "damage_explanations": graph,
              "hits": [{"id": "h0", "explanation_ref": "e", "character": "a", "t": 2, "expected": 10}]}
    return {"plan": p, "result": result}


def _candidate(package):
    trace = action_observation.Handover(package)
    trace.starts(package["result"]["rotation_check"]["event_log"])
    if trace.pair and trace.eligible:
        for i, h in enumerate(package["result"]["hits"]):
            trace.hit(i, h)
        return trace.candidate()


def test_observation_only_on_unique_same_tick_and_existing_requirements_take_priority():
    package = _observed()
    sample = _candidate(package)
    assert sample["state"] == "check" and sample["facts"]["evidence_type"] == "observed"
    assert sample["facts"]["prior_order"] == 9 and sample["facts"]["current_order"] == 2
    record = prepare_record(note(A, DASH, between=BOUNDS), package["plan"])
    reply = {"revision": 1, "input_sha256": "a"*64, "task_revision": 1,
             "run": {"calculation_currency": "current", "calculation_status": "complete", "can_accept": True,
                     "input_revision": 1, "input_sha256": "a"*64, "state": "settled",
                     "run_id": "r", "artifact_sha256": "b"*64},
             "task_review": {"report_basis": {"result_fingerprint": "c"*64, "binding": "bound"}}}
    params = {"observation": sample, "recheck": {"observation": True}}
    for notes, reason in (([], "action_observation"), ([record], "order_conflict")):
        projection = pilot_facts.with_progress(deepcopy(reply), ["requirements"], package, notes, package, None, **params)
        assert projection["pilot_facts"]["requirements"]["reason"] == reason
    assert action_observation.unregistered([record, {"id": "closed", "supersedes": [record["id"]]}])
    for field, value in (("state", "failed"), ("input_revision", 2), ("input_sha256", "c"*64)):
        wrong = deepcopy(reply)
        wrong["run"][field] = value
        assert "pilot_facts" not in pilot_facts.with_progress(wrong, ["requirements"], package, [], package, None,
                                                             **params)
    reply["run"]["can_accept"] = False
    assert "pilot_facts" not in pilot_facts.with_progress(reply, ["requirements"], package, [], package, None, **params)
    for change in ("other", "ambiguous", "late", "unassociated", "aggregate", "before", "unfinished", "miss"):
        sample = _observed()
        result = sample["result"]
        log = result["rotation_check"]["event_log"]
        if change == "other":
            log[1]["character"] = "b"
        elif change == "ambiguous":
            result["hits"] *= 2
        elif change == "late":
            sample["plan"]["rotation_model"]["actions"][1]["occupation_end"] = 1.9
        elif change == "unassociated":
            result["damage_explanations"]["sources"]["s"]["action_id"] = "n0"
        elif change == "aggregate":
            result["hits"][0]["count"] = 2
        elif change == "before":
            log[2]["order"] = 1
        elif change == "miss":
            log.append({**log[2], "status": "failed", "order": 10, "id": "another"})
        else:
            result["damage_explanations"]["status"] = "partial"
        assert not _candidate(sample), change


def _weapon(crit):
    p = plan(crit)
    p["equipment_inputs"]["x"]["character_ref"] = {"db_character_id": 7}
    rot = p["rotation_model"]
    rot.update(initial_frontline="x", characters=[{"id": "x", "element": "pyro"}])
    cast = rot["actions"][0]
    once = {"mode": "once"}
    cast.update(order=1, repeat=once)
    drop, take = rot["events"]
    drop.update(order=2, count_distribution=[{"count": 0, "probability": .2}, {"count": 3, "probability": .8}])
    take.update(order=3, repeat=once, action_id="cast")
    rot["events"].extend([{**drop, "id": "other", "t": 2, "order": 4},
                          {**take, "id": "other_take", "spawn_id": "other", "credit_at": 2.1, "order": 5}])
    return p


def _lead(left, right, *, locate=True):
    output = {}
    capture_impact(output, {"revision": 2, "input_sha256": "b"*64, "plan": right},
                   {"revision": 1, "input_sha256": "a"*64}, left, right, locate_income=locate)
    return output.get("impact", {}).get("facts", {})


def test_locator_all_members_stable_semantics_change_detection_and_no_stale_values():
    previous, current = _weapon(.8), _weapon(.7)
    lead = _lead(previous, current)
    locator = lead.pop("income")
    assert lead == _lead(previous, current, locate=False)
    assert income_recheck.valid_locator(locator) and "before" not in locator and "after" not in locator
    assert not income_recheck.valid_locator({**locator, "plan": {}})
    assert not income_recheck.valid_locator({**locator, "v": True})

    def inspect(p, revision=3, ref=locator):
        return income_recheck.recheck_income({"revision": revision, "plan": p}, ref, None)

    assert not inspect(current, 2)
    for field in ("dependency_sha256", "members_sha256"):
        assert not inspect(current, ref={**locator, field: "c"*64})
    updated = deepcopy(current)
    updated["rotation_model"]["events"].reverse()
    updated["rotation_model"]["events"][1]["count_distribution"].reverse()
    row = inspect(updated)
    assert row["facts"]["after"] == .7 and row["facts"]["count"] == 2 and "before" not in row["facts"]
    assert row["facts"]["event_id"] == locator["sample_event"]
    assert not inspect(previous)
    assert not _lead(_weapon(1), _weapon(1.1))
    for change in ("second_time", "same_mean", "credit", "recipient", "duplicate", "split", "order",
                   "source", "fixed", "unknown", "weapon", "loss", "rebind", "condition"):
        p = deepcopy(current)
        rot = p["rotation_model"]
        first, _, drop, take = rot["events"]
        if change == "second_time":
            drop["t"] -= .3
        elif change == "same_mean":
            drop["count_distribution"] = [{"count": 2, "probability": .6}, {"count": 3, "probability": .4}]
        elif change == "credit":
            take["credit_at"] += .2
        elif change == "recipient":
            take["recipient"] = "other"
        elif change == "duplicate":
            rot["events"].append(dict(take))
        elif change == "split":
            take["count"] = 1.2
            rot["events"].append({**take, "id": "second_half"})
        elif change == "order":
            take["order"] += 1
        elif change == "source":
            drop["action_id"] = "other"
        elif change == "fixed":
            drop["count_mode"] = "fixed"
        elif change == "unknown":
            drop.pop("count_mode")
        elif change == "weapon":
            p["equipment_inputs"]["x"]["weapon"]["refinement"] = 4
        elif change == "loss":
            take["count"] -= .1
        elif change == "rebind":
            rot["abilities"][0]["character"] = "someone"
        elif change == "condition":
            drop["resource_cause"] = {"provider": "other"}
        assert first == current["rotation_model"]["events"][0]
        assert not inspect(p), change


def test_recheck_requires_one_complete_credit_for_each_spawn_and_matching_recipients():
    plan = _weapon(.7)
    ref = _lead(_weapon(.8), plan)["income"]
    log = []
    for event in plan["rotation_model"]["events"]:
        row = {**event, "status": "passed", "cycle": 0, "count_mode": "average"}
        if event["type"] == "energy_spawn":
            row.update(lost_count=0)
        else:
            row.update(t=row["credit_at"], remaining_count=0, frontline="x",
                       energy=[{"character": "x", "on_field": True, "gain": 1, "overflow": 0}])
        log.append(row)

    def read(rows):
        return income_recheck.recheck_income({"revision": 3, "plan": plan}, ref,
                                             {"result": {"rotation_check": {"event_log": rows}}})

    assert read(log)["reason"] == "income_recheck"
    assert not read(log[:-1]) and not read(log+[log[-1]]) and not read(log[::-1])
    for change in ({"frontline": "other"}, {"energy": []}, {"status": "failed"}, {"count": 2.5},
                   {"spawn_id": "drop"}, {"order": 12}, {"remaining_count": .2}, {"count_mode": "fixed"}):
        assert not read([*log[:-1], {**log[-1], **change}])


def test_private_byte_boundary_keeps_original_adjacent_fact_and_never_partially_publishes():
    current = {"revision": 2, "input_sha256": "b"*64}
    facts = _lead(_weapon(.8), _weapon(.7))
    base = {**current, "reason": "income_dependency", "state": "check", "facts": facts}
    room = 1024-len(json_bytes(base))
    assert room > 0
    for off in (-1, 0, 1):
        row = deepcopy(base)
        row["facts"]["action_id"] += "字"*((room+off)//3)+"x"*((room+off) % 3)
        assert len(json_bytes(row)) == 1024+off
        result = pilot_facts.attach(dict(current), {"impact": row})["pilot_facts"]["impact"]
        assert ("income" in result["facts"]) == (off <= 0)
        assert result["facts"]["previous"] == facts["previous"]
        assert len(json_bytes(result)) <= 1024


def test_private_recheck_is_negotiated_drops_on_overflow_and_reuses_current_input(worker, metadata, monkeypatch):  # noqa: F811
    owner = bind(worker)
    _edit(worker, owner, _weapon(.8))
    revision = _edit(worker, owner, _weapon(.7), 1)
    query = {"action": "diagnostics", "request": {"view": "objective_draft", **revision}}
    options = {"pilot_topics": ["impact"], "recheck": {"locate_income": True}}
    normal = call(worker, "candidate.inspect", query, scope=owner)
    rich = call(worker, "candidate.inspect", {**query, **options}, scope=owner)
    locator = rich.pop("pilot_facts")["impact"]["facts"]["income"]
    assert normal == rich
    later = _weapon(.7)
    later["note"] = "unrelated"
    _edit(worker, owner, later, 2)
    monkeypatch.setattr(worker.jobs, "reviewed_calculation", lambda *_: pytest.fail("no run"))
    monkeypatch.setattr("genshin_app.dsh_plugin_worker.objective_read._previous", lambda *_: pytest.fail("no archive"))
    checked = {"pilot_topics": ["impact", "requirements"], "recheck": {"income": locator, "observation": True}}
    progress = call(worker, "candidate.progress", checked, scope=owner)
    row = progress.pop("pilot_facts")["impact"]
    assert row["reason"] == "income_recheck" and row["task_revision"] == 0 and len(json_bytes(row)) <= 1024
    assert "run_id" not in row and progress == call(worker, "candidate.progress", scope=owner)
    for bad in ({"pilot_topics": ["impact"]}, {"recheck": {"observation": True}},
                {"pilot_topics": ["requirements"], "recheck": {"income": locator}},
                {**checked, "recheck": {"income": {**locator, "basis_revision": True}}},
                {**checked, "recheck": {"income": locator, "observation": 1}},
                {**checked, "recheck": {"income": locator, "unknown": True}}):
        assert not worker.dispatch(req("candidate.progress", bad, scope=owner))["ok"]
    for bad in ({"recheck": {"locate_income": True}}, {**options, "recheck": {"locate_income": 1}},
                {**options, "request": {"view": "evidence", "topic": "impact"}}):
        assert not worker.dispatch(req("candidate.inspect", {**query, **bad}, scope=owner))["ok"]
    assert not call(worker, "run.list", scope=owner)["recent"]
