"""Fictional manual windows, with a real isolated worker and no saved plan or approval."""
from __future__ import annotations

from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker.buff_corrections import (
    correct_buffs,
    inspect_buff_groups,
    missing_manual_refs,
)
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from genshin_app.equipment.files import json_bytes
from tests.test_dsh_plugin_fill import prepared_board
from tests.test_dsh_plugin_fill_events import calculate, income_and_buffs
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import call, req

SOURCE = "虚构原生窗口校正。倍率、受益人和分类只为验证编辑行为。"
REPLACE = {"scope": "team", "target": "a", "effects": [
    {"id": "factor", "benefit_type_id": "benefit.dmg_bonus.all", "value": 0.5}]}


def setup_buffs(worker, turns=2, *, extra=False):
    scope, draft = prepared_board(worker, turns=turns)
    request = income_and_buffs()
    buffs = request["actions"][0]["buffs"]
    buff, = buffs
    buff["scope"] = "frontline"
    buff["effects"].append({"id": "factor", "benefit_type_id": "benefit.base_mult.all",
                            "zone": "base_mult", "stat": "all", "value": 0.5, "applies_to": {"mode": "all"}})
    if extra:
        buffs.append({**deepcopy(buff), "id": "other", "extensions": {"owner": "a", "source_id": "another"}})
    call(worker, "candidate.fill", {"expected_revision": draft["revision"], "request": request}, scope=scope, op="initial")
    return scope, call(worker, "candidate.read", scope=scope)


def inspect(worker, scope, **query):
    reply = call(worker, "candidate.inspect", {"action": "diagnostics", "request": {"view": "buff_groups", **query}},
                 scope=scope)
    assert not reply["writes"] and reply["source"] == "current_input" and len(json_bytes(reply)) < 32768
    data = reply["result"]["data"]
    assert data["authority"] == "declarations_only"
    return data


def correction(row, change=REPLACE):
    return deepcopy({**{k: row[k] for k in ("where", "expected_count", "expected")}, "replace": change})


def submit(saved, *groups):
    return {"expected_revision": saved["revision"], "request": {"source": SOURCE, "buff_corrections": list(groups)}}


def rejected(worker, scope, params):
    reply = worker.dispatch(req("candidate.fill", params, scope=scope, op="must-reject"))
    assert not reply["ok"], reply
    error = reply["error"]
    assert error["code"] != "worker_error" and error["details"]["writes"] is False
    return error


def test_orphan_references_are_bounded_and_do_not_disclose_source_content():
    deps = [{"effect_ref": {"buff_id": "a", "effect_id": str(i)}, "mode": "source_only", "note": "private"}
            for i in range(15)]
    plan = {"manual_template": {"buffs": [{"id": "a", "effects": [{"id": "0"}]}]},
            "manual_effect_dependencies": deps}
    before = deepcopy(plan)
    out = missing_manual_refs(plan)
    assert plan == before and "private" not in str(out)
    assert out["count"] == 14 and out["omitted"] == 2 and len(out["items"]) == 12
    assert out["items"][0] == {"path": "/manual_effect_dependencies/1", "source_only": True, "missing": "effect"}
    assert missing_manual_refs({**plan, "manual_effect_dependencies": deps[:1]}) is None
    assert missing_manual_refs({**plan, "manual_effect_dependencies": [None]}) is None


def test_preflight_identifies_exact_deleted_buff_refs_without_modifying_the_input(worker):
    scope, saved = setup_buffs(worker)
    native = saved["plan"]
    native["manual_template"]["buffs"].pop(0)
    changed = call(worker, "candidate.edit", {"expected_revision": saved["revision"], "plan": native},
                   scope=scope, op="remove-manual-window")
    error = worker.dispatch(req("candidate.preflight", {}, scope=scope))["error"]
    assert error["code"] == "invalid_plan"
    data = error["details"]
    assert not data["writes"] and data["revision"] == changed["revision"]
    assert data["manual_refs"]["items"] == [
        {"path": f"/manual_effect_dependencies/{i}", "missing": "buff", "source_only": True} for i in (0, 1)]
    current = call(worker, "candidate.read", scope=scope)
    assert current["revision"] == changed["revision"] and current["input_sha256"] == changed["input_sha256"]


def test_preview_then_apply_and_recalculate_the_actual_windows(worker):
    features = call(worker, "runtime.hello")["features"]
    assert {"candidate.inspect.buff_groups.v1", "candidate.fill.buff_corrections.v1"} <= set(features)
    scope, saved = setup_buffs(worker)
    native = saved["plan"]
    data = inspect(worker, scope)
    assert data["matched_windows"] == 2 and data["next_offset"] is None
    invalid = {"action": "diagnostics", "request": {"view": "buff_groups", "run_id": "past"}}
    result = worker.dispatch(req("candidate.inspect", invalid, scope=scope))
    assert result["error"]["code"] == "invalid_diagnostic_query"
    item, = data["items"]
    assert item["value_semantics"] == ["add", "multiply"]
    assert item["where"] == {"owner": "a", "source_id": "skill.boost"}
    assert item["expected"]["scope"] == "frontline" and item["expected"]["target"] is None
    params = submit(saved, correction(item))
    untouched = deepcopy(params)
    preview = call(worker, "candidate.fill", {**params, "preview": True}, scope=scope)
    assert not preview["writes"] and preview["revision"] == saved["revision"] and params == untouched
    assert call(worker, "candidate.read", scope=scope) == saved
    assert not call(worker, "run.list", scope=scope)["recent"]
    summary = preview["buff_corrections"]
    entry, = summary["groups"]
    assert summary["changed_windows"] == entry["matched"] == 2
    assert entry["windows"] == item["sample_windows"] and not entry["windows_omitted"]
    assert entry["changes"]["scope"] == {"before": "frontline", "after": "team"}
    assert entry["changes"]["target"] == {"before": None, "after": "a"}
    diff, = entry["changes"]["effects"]
    assert diff["value_semantics"] == {"before": "multiply", "after": "add"}
    assert diff["zone"] == {"before": "base_mult", "after": "dmg_bonus"}
    assert not preview["calculation_executed"] and not preview["game_facts_verified"]
    committed = call(worker, "candidate.fill", params, scope=scope, op="correct")
    assert committed["writes"] and committed["revision"] == saved["revision"] + 1
    assert committed["buff_corrections"] == summary and params == untouched
    assert call(worker, "candidate.fill", params, scope=scope, op="correct") == committed
    assert worker.dispatch(req("candidate.fill", params, scope=scope, op="late"))["error"]["code"] == "stale_revision"
    updated = call(worker, "candidate.read", scope=scope)["plan"]
    for key in ("manual_effect_dependencies", "effect_bindings", "equipment_inputs", "rotation_model", "mechanics_model"):
        assert updated[key] == native[key]
    for old, new in zip(native["manual_template"]["buffs"], updated["manual_template"]["buffs"], strict=True):
        for key in ("id", "extensions", "start", "end"):
            assert new[key] == old[key]
        assert new["scope"] == "team" and new["target"] == "a"
        assert new["source"].startswith(old["source"]) and "待复核" in new["source"] and SOURCE in new["source"]
        assert new["effects"][0] == old["effects"][0]
        assert new["effects"][1]["zone"] == "dmg_bonus" and new["effects"][1]["value"] == 0.5
    current = inspect(worker, scope, where={"source_id": "skill.boost"})["items"][0]
    noop = call(worker, "candidate.fill", submit(committed, correction(current)), scope=scope, op="same")
    assert not noop["writes"] and noop["edit_status"] == "no_op" and noop["buff_corrections"]["changed_windows"] == 0
    assert rejected(worker, scope, submit(committed, correction(item)))["code"] == "fill_conflict"
    rows = calculate(worker, scope, committed)("hits")
    assert [r["expected"] for r in rows] == pytest.approx([742.5, 742.5])
    matched = call(worker, "candidate.inspect", {"action": "diagnostics", "request": {
        "view": "hit_matches", "source_id": "skill.boost", "effect_id": "factor"}}, scope=scope)
    assert matched["result"]["data"]["matched_union_rows"] == 2
    call(worker, "candidate.change", {"action": "restore", "expected_revision": committed["revision"],
         "request": {"revision": saved["revision"]}}, scope=scope, op="undo")
    restored = call(worker, "candidate.read", scope=scope)
    assert restored["input_sha256"] == saved["input_sha256"] and restored["plan"] == saved["plan"]
    assert call(worker, "candidate.progress", scope=scope)["execution"] is None


def test_atomic_conflict_on_last_group_including_unedited_sibling_and_bad_selector(worker):
    scope, saved = setup_buffs(worker, extra=True)
    first_page = inspect(worker, scope, limit=1)
    assert first_page["total"] == 2 and first_page["next_offset"] == 1
    first = correction(first_page["items"][0])
    second = correction(inspect(worker, scope, offset=first_page["next_offset"])["items"][0])
    for kind in ("wrong_count", "wrong_owner", "wrong_stat", "wrong_sibling", "missing_sibling",
                 "wrong_scope", "shared", "selector", "mix"):
        other = deepcopy(second)
        expected = other["expected"]
        if kind == "wrong_count":
            other["expected_count"] = 1
        elif kind == "wrong_owner":
            other["where"]["owner"] = "absent"
        elif kind == "wrong_stat":
            expected["effects"][1]["benefit_type_id"] = "benefit.stellar_mult.all"
        elif kind == "wrong_sibling":
            expected["effects"][0]["value"] = 99
        elif kind == "missing_sibling":
            expected["effects"].pop(0)
        elif kind == "wrong_scope":
            expected["scope"] = "team"
        elif kind == "shared":
            other = deepcopy(first)
        elif kind == "selector":
            other["replace"] = {"effects": [{"id": "factor", "applies_to": {
                "mode": "types", "damage_type_ids": ["damage.unregistered"]}}]}
        params = submit(saved, first, other)
        if kind == "mix":
            params["request"]["initial_cooldowns"] = "all_declared_ready"
        rejected(worker, scope, params)
        assert call(worker, "candidate.read", scope=scope) == saved
    applied = call(worker, "candidate.fill", submit(saved, first, second), scope=scope, op="all")
    assert applied["revision"] == saved["revision"] + 1
    assert applied["buff_corrections"]["changed_windows"] == 4


def test_repeated_source_preserves_exceptions_and_supports_individual_selection(worker):
    scope, saved = setup_buffs(worker, turns=3)
    edit = {"action": "patch", "expected_revision": saved["revision"], "request": {"operations": [
        {"op": "replace", "path": "/manual_template/buffs/1/effects/1/value", "value": 0.8}]}}
    call(worker, "candidate.change", edit, scope=scope, op="exception")
    before = call(worker, "candidate.read", scope=scope)
    default, exception = inspect(worker, scope, where={"owner": "a"})["items"]
    assert default["where"]["ids"] == ["sample.1.cast.boost", "sample.3.cast.boost"]
    assert exception["where"]["ids"] == ["sample.2.cast.boost"]
    assert len(inspect(worker, scope, individual=True)["items"]) == 3
    broad = correction(default)
    del broad["where"]["ids"]
    broad["expected_count"] = 3
    assert rejected(worker, scope, submit(before, broad))["code"] == "fill_conflict"
    fixed = correction(default, {"effects": [{"id": "factor", "value": 1.2}]})
    receipt = call(worker, "candidate.fill", submit(before, fixed), scope=scope, op="subset")
    change, = receipt["buff_corrections"]["groups"][0]["changes"]["effects"]
    assert change["value"] == {"before": 0.5, "after": 1.2}
    rows = call(worker, "candidate.read", scope=scope)["plan"]["manual_template"]["buffs"]
    assert rows[1] == before["plan"]["manual_template"]["buffs"][1]
    assert [b["effects"][1]["value"] for b in rows] == [1.2, 0.8, 1.2]


def synthetic(count=2):
    actors = [{"id": "a"}, {"id": "b"}]
    buffs = [{"id": f"window-{i}", "scope": "frontline", "extensions": {"owner": "a", "source_id": "bonus"},
              "start": i * 2, "end": i * 2 + 1, "source": "旧说明",
              "effects": [{"id": "factor", "benefit_type_id": "benefit.base_mult.all", "zone": "base_mult",
                           "stat": "all", "value": 0.5, "applies_to": {"mode": "all"}}]} for i in range(count)]
    return {"kind": "genshin-plan", "plan_version": 3, "rotation_model": {"characters": actors},
            "manual_template": {"id_registry_version": 1, "type_definitions": {"damage_types": []}, "characters": actors,
                                "buffs": buffs, "hits": []}}


def grouped(plan, **kwargs):
    return inspect_buff_groups(plan, {"view": "buff_groups", **kwargs})


def test_large_id_groups_split_by_capacity_and_cannot_lose_a_window():
    plan = synthetic(207)
    old = plan["manual_template"]["buffs"]
    for i, buff in enumerate(old):
        buff["id"] = "空" * 126 + str(i)
    old[91]["target"] = "b"
    first = grouped(plan, limit=64)
    assert first["next_offset"] is not None
    pages, offset = [], 0
    while offset is not None:
        page = grouped(plan, limit=64, offset=offset)
        assert len(json_bytes(page)) < 32 * 1024 and page["matched_windows"] == 207
        assert page["items"]
        pages.extend(page["items"])
        offset = page["next_offset"]
    all_ids = [identity for row in pages for identity in row["where"]["ids"]]
    assert len(all_ids) == len(set(all_ids)) == 207 and set(all_ids) == {b["id"] for b in old}
    # These selectors remain usable as issued, including when submitted individually.
    plan_before = deepcopy(plan)
    for part in pages:
        work = deepcopy(plan_before)
        result = correct_buffs(work, {"source": SOURCE, "buff_corrections": [correction(part)]})
        assert result["changed_windows"] == part["expected_count"]
        assert result["groups"][0]["windows_omitted"] == max(part["expected_count"] - 8, 0)
        edited = {b["id"] for b in work["manual_template"]["buffs"] if b["source"] != "旧说明"}
        assert edited == set(part["where"]["ids"])
    with pytest.raises(WorkerError, match="变更明细"):
        correct_buffs(plan, {"source": SOURCE, "buff_corrections": [correction(r) for r in pages]})
    assert plan == plan_before


def test_incomplete_filters_unsupported_mutations_and_stale_evidence_fail_closed():
    plan = synthetic()
    row, = grouped(plan)["items"]
    baseline = correction(row)
    invalid = []
    for k in ("owner", "source_id"):
        altered = deepcopy(baseline)
        del altered["where"][k]
        invalid.append(altered)
    for ids in ([], ["window-1"], ["window-1", "window-1"], ["window-1", "missing"], ["x"] * 1025):
        invalid.append({**baseline, "where": {**row["where"], "ids": ids}})
    for count in (-1, True, 0, 3, 1025):
        invalid.append({**baseline, "expected_count": count})
    for replacement in ({}, {"id": "new"}, {"target": "absent"}, {"target": "b", "start": 99}, {"scope": "owner"},
                        {"source": "approved"}, {"extensions": {"owner": "b"}}, {"effects": []},
                        {"effects": [{"id": "factor", "value": 1}] * 2}):
        invalid.append(correction(row, replacement))
    for effect in ({"id": "missing", "value": 1}, {"id": "factor", "zone": "stat_pct"},
                   {"id": "factor", "benefit_type_id": "benefit.stat_pct.atk"},
                   {"id": "factor", "value": 1, "benefit_type_id": "benefit.invalid"},
                   {"id": "factor", "value": 1, "benefit_type_id": "benefit.res_shred.all"},
                   {"id": "factor", "value": -0.1}, {"id": "factor", "value": True},
                   {"id": "factor", "value": 2**53}, {"id": "factor", "applies_to": None}):
        invalid.append(correction(row, {"effects": [effect]}))
    for change in invalid:
        with pytest.raises(WorkerError) as caught:
            correct_buffs(deepcopy(plan), {"source": SOURCE, "buff_corrections": [change]})
        assert caught.value.details["writes"] is False
    for protected in ("tuning", "manual_context"):
        work = deepcopy(plan)
        ref = {"effect_ref": {"buff_id": "window-0", "effect_id": "factor"}}
        if protected == "tuning":
            work["rotation_tuning"] = {"buff_hit_matches": [{**ref, "mode": "replace"}]}
        else:
            work["manual_effect_dependencies"] = [{**ref, "mode": "manual_context", "context_fingerprint": "old"}]
        before = deepcopy(work)
        with pytest.raises(WorkerError, match="上下文"):
            correct_buffs(work, {"source": SOURCE, "buff_corrections": [baseline]})
        assert work == before


def test_independent_value_scope_and_type_restrictions_reuse_unedited_siblings():
    plan = synthetic()
    current, = grouped(plan)["items"]
    selector = {"mode": "types", "damage_type_ids": ["damage.elemental_skill"]}
    value_only = {"effects": [{"id": "factor", "value": 0.9, "applies_to": selector}]}
    result = correct_buffs(plan, {"source": SOURCE, "buff_corrections": [correction(current, value_only)]})
    effect, = result["groups"][0]["changes"]["effects"]
    assert effect["applies_to"] == {"before": {"mode": "all"}, "after": selector}
    current, = grouped(plan)["items"]
    assert current["expected"]["effects"][0]["value"] == 0.9  # Intentional reductions are legal.
    for target in ("b", None):
        recipient = {"scope": "team", "target": target}
        correct_buffs(plan, {"source": SOURCE, "buff_corrections": [correction(current, recipient)]})
        current, = grouped(plan)["items"]
        assert current["expected"]["target"] == target and current["expected"]["scope"] == "team"
        assert current["expected"]["effects"][0]["applies_to"] == selector
        assert current["where"]["owner"] == "a"


def test_unknown_or_ambiguous_declarations_do_not_expand_selectors():
    for corruption in ("missing_origin", "duplicate", "zone", "unknown_effect", "empty_effects"):
        plan = synthetic()
        a, b = plan["manual_template"]["buffs"]
        if corruption == "missing_origin":
            del a["extensions"]["owner"]
        elif corruption == "duplicate":
            b["id"] = a["id"]
        elif corruption == "zone":
            a["effects"][0]["zone"] = "reaction_bonus"
        elif corruption == "unknown_effect":
            a["effects"][0]["benefit_type_id"] = "unknown"
        else:
            b["effects"] = []
        with pytest.raises(WorkerError):
            grouped(plan)
    for query in ({"where": {"value": 0.5}}, {"individual": "true"}, {"offset": 2}, {"limit": True},
                  {"where": {"id": "window-0"}}, {"limit": 65}):
        with pytest.raises(WorkerError):
            grouped(synthetic(), **query)
