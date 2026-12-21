"""Finite, fictional declarations. No authored identity or game rule is inferred."""
import copy

import pytest

from genshin_app.agent_chat.native_special_reaction_contracts import (
    with_database_capability_catalog,
)
from genshin_app.equipment.files import json_bytes
from genshin_engine.special_reaction_capabilities import (
    effective_capability_entries,
    load_reviewed_special_reaction_capabilities,
)
from genshin_engine.special_reactions import (
    REQUIRED_CAPABILITY_TAGS,
    REVIEWED_SPECIAL_REACTION_PROFILES,
    validate_direct_lunar_damage_profile,
    validate_direct_stellar_damage_profile,
)
from tests.test_dsh_plugin_fill import declaration, prepared_board
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import call, req, wait_for


def income_and_buffs():
    args = declaration(2)
    args["actions"][0].update(
        rotation_events=[
            {"id": "drop", "type": "energy_spawn", "particle_type": "particle", "source_kind": "skill",
             "element": "cryo", "count": 1, "offsets": [0.3], "orders": [20]},
            {"id": "take", "type": "energy_credit", "spawn_id": "drop", "count": 1, "offsets": [0.6], "orders": [21]},
        ],
        buffs=[{"id": "boost", "start": 0, "end": 1, "scope": "team", "dependency": "source_only",
                "extensions": {"owner": "a", "source_id": "skill.boost"},
                "effects": [{"id": "atk", "benefit_type_id": "benefit.stat_add.atk", "zone": "stat_add",
                             "stat": "atk", "value": 100, "applies_to": {"mode": "all"}}]}])
    return args


def calculate(worker, scope, receipt):
    checked = call(worker, "candidate.preflight", scope=scope)
    assert checked["input_sha256"] == receipt["input_sha256"]
    run = call(worker, "run.submit", {"expected_revision": receipt["revision"], "input_sha256": receipt["input_sha256"]},
               scope=scope, op="calculate")["run_id"]
    result = wait_for(worker, scope, run)
    assert result.get("calculation_status") == "complete", result.get("error", result.get("state"))

    def review(pointer):
        rows, offset = [], 0
        while offset is not None:
            page = call(worker, "artifact.review", {"run_id": run, "request": {
                "resource": "calculated", "pointer": "/result/" + pointer, "offset": offset}}, scope=scope)
            rows.extend(row["value"] for row in page["items"])
            assert page["next_offset"] is None or page["next_offset"] > offset
            offset = page["next_offset"]
        return rows

    return review


def reject(worker, scope, revision, request):
    response = worker.dispatch(req("candidate.fill", {"expected_revision": revision, "request": request},
                                   scope=scope, op="refused"))
    assert not response["ok"], response
    error = response["error"]
    assert error["details"]["writes"] is False and error["details"].get("path")
    return error


@pytest.mark.parametrize("location", ["root", "rotation", "rotation_with_offsets"])
def test_misplaced_buff_is_explained_without_auto_binding_or_saving(worker, location):
    scope, current = prepared_board(worker, turns=2)
    request = income_and_buffs()
    action = request["actions"][0]
    buffs = action.pop("buffs")
    if location == "root":
        request["buffs"] = buffs
    else:
        if location == "rotation_with_offsets":
            buffs[0].update(offsets=[0], orders=[3], source="unconfirmed")
        action["rotation_events"] = buffs
    error = reject(worker, scope, current["revision"], request)
    assert error["details"]["path"] == ("/buffs" if location == "root" else "/actions/0/rotation_events/0")
    assert "request.actions[i].buffs" in error["message"] and "request.source" in error["message"]
    assert call(worker, "candidate.read", {}, scope=scope)["revision"] == current["revision"]


def test_replace_particle_pairs_with_author_selected_events_in_one_edit(worker):
    from genshin_app.dsh_plugin_worker.energy_sources import source_trial
    assert "candidate.fill.particle_removal.v1" in call(worker, "runtime.hello")["features"]
    scope, current = prepared_board(worker, turns=2)
    request = income_and_buffs()
    call(worker, "candidate.fill", {"expected_revision": current["revision"], "request": request},
         scope=scope, op="start_drops")
    before = call(worker, "candidate.read", scope=scope)
    rows = before["plan"]["rotation_model"]["events"]
    # Simulate a diagnostic ledger with just the second pair selected.
    log = [dict(r, status="passed", cycle=0, frontline="a" if "sample.1." in r["id"] else "b")
           for r in rows if r["type"] == "energy_spawn"]
    query = {"view": "energy_source_trial", "action_owner": "a", "element": "cryo",
             "source_kind": "skill", "expected_count": 1}
    _, selection = source_trial(before["plan"], log, query)
    events = request["actions"][0]["rotation_events"]
    for row in events:
        row["count"] = 0.75
    correction = {"source": "按接球时序和平均值修正第二次产球", "particle_removal": selection["particle_removal"],
                  "actions": [{"select": {"id": "sample.2.cast"}, "rotation_events": events}]}
    params = {"expected_revision": before["revision"], "request": correction}
    preview = call(worker, "candidate.fill", {**params, "preview": True}, scope=scope)
    assert not preview["writes"] and preview["particle_removal"]["removed_credits"] == 1
    assert call(worker, "candidate.read", scope=scope)["plan"] == before["plan"]
    edit = call(worker, "candidate.fill", params, scope=scope, op="redo_drops")
    assert edit["particle_removal"] == preview["particle_removal"]
    after = call(worker, "candidate.read", scope=scope)
    updated = {r["id"]: r for r in after["plan"]["rotation_model"]["events"]}
    assert len(updated) == len(rows)
    for original in rows:
        new = updated[original["id"]]
        if "sample.2." in original["id"] and original["type"] in ("energy_spawn", "energy_credit"):
            assert new == {**original, "count": 0.75, "source": correction["source"]}
        else:
            assert new == original
    assert reject(worker, scope, edit["revision"], correction)["code"] == "fill_selection_changed"
    assert call(worker, "candidate.read", scope=scope)["plan"] == after["plan"]


def test_two_turns_credit_matching_spawns_and_apply_each_explicit_buff_once(worker):
    assert "candidate.fill.events.v1" in call(worker, "runtime.hello")["features"]
    scope, current = prepared_board(worker, turns=2)
    params = {"expected_revision": current["revision"], "request": income_and_buffs()}
    before = copy.deepcopy(params)
    preview = call(worker, "candidate.fill", {**params, "preview": True}, scope=scope)
    assert not preview["writes"] and preview["expanded_events"]["buffs"] == 2
    receipt = call(worker, "candidate.fill", params, scope=scope, op="fill")
    assert params == before and receipt["expanded_events"]["rotation_events"] == 6
    assert receipt["revision"] == 4 and not receipt["gaps"]
    native = call(worker, "candidate.read", scope=scope)
    assert native["plan"]["mechanics_model"]["manual_buff_repeat"] == "once"
    assert [row["effect_ref"]["buff_id"] for row in native["plan"]["manual_effect_dependencies"]] == [
        "sample.1.cast.boost", "sample.2.cast.boost"]
    assert call(worker, "candidate.fill", {**params, "expected_revision": 4}, scope=scope,
                op="same")["edit_status"] == "no_op"
    review = calculate(worker, scope, receipt)
    ledger = review("rotation_check/event_log")
    credits = [row for row in ledger if row["type"] == "energy_credit"]
    assert [row["spawn_id"] for row in credits] == ["sample.1.cast.drop", "sample.2.cast.drop"]
    assert [row["t"] for row in credits] == pytest.approx([0.6, 2.6])
    assert [row["energy"][0]["after"] for row in credits] == [9, 8]
    hits = review("hits")
    assert [row["expected"] for row in hits] == pytest.approx([495, 495])
    assert [row["matched_effect_refs"][0]["effect_id"] for row in hits] == [
        "manual:sample.1.cast.boost:atk:0", "manual:sample.2.cast.boost:atk:0"]
    progress = call(worker, "candidate.progress", scope=scope)["execution"]
    assert progress["validation_scope"]["summary"] and progress["by_character"]["a"] == pytest.approx(990)
    assert "candidate.inspect.hit_matches.v1" in call(worker, "runtime.hello")["features"]

    def inspect(**filters):
        return call(worker, "candidate.inspect", {"action": "diagnostics",
                    "request": {"view": "hit_matches", **filters}}, scope=scope)["result"]["data"]

    first = inspect(source_id="skill.boost", character="a", limit=1)
    assert first["total"] == 2 and first["next_offset"] == 1
    assert first["matched_union_rows"] == first["selected_hit_rows"] == 2
    second = inspect(source_id="skill.boost", offset=1)
    assert second["next_offset"] is None and second["items"][0]["parent_id"] == "sample.2.cast.boost"
    assert second["items"][0]["by_character"] == {"a": 1}
    first_t = hits[0]["t"]
    sample = inspect(start=first_t, end=first_t, damage_system="classic", parent_id="sample.1.cast.boost")
    assert sample["matched_union_rows"] == sample["selected_hit_rows"] == 1
    assert sample["items"][0]["first"] == sample["items"][0]["last"] == {"id": hits[0]["id"], "t": first_t}
    assert inspect(effect_id="missing")["first_without_match"] == sample["items"][0]["first"]
    for field in ("rotation_events", "buffs"):
        different = income_and_buffs()
        if field == "rotation_events":
            different["actions"][0][field][0]["count"] = 3
        else:
            different["actions"][0][field][0]["end"] = 1.5
        assert reject(worker, scope, 4, different)["code"] == "authoring_identity_conflict"
    assert call(worker, "candidate.read", scope=scope) == native


def test_wrong_buff_recipient_reports_the_native_choices_and_preserves_the_revision(worker):
    scope, current = prepared_board(worker, turns=2)
    args = income_and_buffs()
    buff = args["actions"][0]["buffs"][0]
    buff["scope"] = "self"
    error = reject(worker, scope, current["revision"], args)
    assert all(word in error["message"] for word in ("team", "frontline", "target"))
    assert call(worker, "candidate.read", scope=scope)["revision"] == current["revision"]
    buff.update(scope="team", target="a")
    submitted = call(worker, "candidate.fill", {"expected_revision": current["revision"], "request": args},
                     scope=scope, op="corrected")
    assert submitted["revision"] == current["revision"] + 1


def test_bad_event_template_never_publishes_the_partial_expansion(worker):
    scope, current = prepared_board(worker, turns=2)
    before = call(worker, "candidate.read", scope=scope)
    for block, index, change, field in (
        ("buffs", 0, {"end": 0}, "end"),
        ("buffs", 0, {"dependency": "manual_context"}, "dependency"),
        ("buffs", 0, {"extensions": {}}, "extensions"),
        ("rotation_events", 0, {"status": "confirmed"}, "status"),
        ("rotation_events", 0, {"action_id": "other"}, "action_id"),
        ("rotation_events", 0, {"orders": []}, "rotation_events/0"),
        ("rotation_events", 0, {"offsets": [-1]}, "offsets/0"),
        ("rotation_events", 0, {"particle_type": "energy"}, "particle_type"),
        ("rotation_events", 1, {"spawn_id": "missing"}, "spawn_id"),
        ("rotation_events", 1, {"spawn_id": "take"}, "spawn_id"),
        ("rotation_events", 1, {"offsets": [0.25]}, "spawn_id"),
    ):
        args = income_and_buffs()
        args["actions"][0][block][index].update(change)
        error = reject(worker, scope, current["revision"], args)
        assert error["code"] == "invalid_fill" and field in error["details"]["path"], error
    assert call(worker, "candidate.read", scope=scope) == before


def provider(worker, family):
    """Select a real supported form from this installation's directory; never supply a projection."""
    def select():
        entries = effective_capability_entries(load_reviewed_special_reaction_capabilities())
        return next((row["character_id"] for row in entries if row["runtime_support_status"] == "supported"
                     and REQUIRED_CAPABILITY_TAGS[family] in row["capability_tags"]
                     and not row["form_selection_required"]), None)

    identity = with_database_capability_catalog(worker.database, select)
    if identity is None:
        pytest.skip("active database does not supply this reaction family")
    return identity


def special_input(family, turns=2):
    args = declaration(turns)
    evidence = {"status": "assumed", "source": args["source"]}
    args["characters"][0]["stats"] = {**args["characters"][0]["stats"], "em": 500}
    action = args["actions"][0]
    action.update(variant="tap", effective_level=10)
    attack = action["attacks"][0]
    attack["application"].update(profile_id="apply", area_id="arena")
    args["elemental_model"] = {
        "schema_version": 1, "ruleset": "gauge-multi-aura-v4",
        "target": {"id": "target", "kind": "ordinary", "knowledge": "known", "initial_auras": [],
                   "freeze": {"freezable": False, "resistance": 0, **evidence}},
        "profiles": [{**attack.pop("application_profile"), "id": "apply", **evidence}],
        "swirl_damage": {"icd": {"kind": "sequence", "reset_seconds": 0.5, "sequence": [1, 1, 0]}, **evidence},
    }
    action["application_events"] = [
        {"id": "aura", "offsets": [0.25], "orders": [11], "application": dict(attack["application"])}]
    catalog = REVIEWED_SPECIAL_REACTION_PROFILES[family]
    profile = {k: catalog[k] for k in ("profile_id", "profile_revision", "profile_content_hash")}
    profile.update(**catalog["parameters"], **evidence, override_reason="虚构资源与消耗声明，仅验证时序。")
    args["special_reaction_model"] = {"schema_version": 1, "replacements": {family: {
        "enabled": True, "qualification": {**evidence, "provider_ids": ["a"],
                                           "capability_tag": REQUIRED_CAPABILITY_TAGS[family]},
        "mechanics": profile}}}
    if family == "lunar_bloom":
        grant = {"kind": "lunar_bloom_reserve_grant", "pool_id": "bonus", "amount": 2,
                 "capacity": 2, "duration_seconds": 1.5}
        debit = {"kind": "lunar_bloom_consume", "reserve_pool_ids": ["bonus"], "dew": 1}
        link, kind, element, stat = "dew_consumption", "direct_lunar_damage", "dendro", "em"
    else:
        profile["periodic_resource"] = {"owner_id": "a", "area_id": "arena", "interval_seconds": 1.5,
                                        "lifetime_seconds": 6, "capacity": 4, "window_seconds": 3,
                                        "extended_window_seconds": 6, "refresh_mode": "extend_window_preserve_cadence"}
        grant = {"kind": "stellar_resource_operation", "operation": "grant", "amount": 2}
        debit = {"kind": "stellar_resource_operation", "operation": "consume", "amount": 1}
        link, kind, element, stat = "resource_consumption", "direct_stellar_damage", "cryo", "atk"
    target = {"target_id": "target", "area_id": "arena"}
    action["special_reaction_events"] = [
        {**target, "id": "grant", "offsets": [0.3], "orders": [20], **grant},
        {**target, "id": "debit", "offsets": [0.5, 0.7], "orders": [21, 23], **debit},
        {**target, "id": "damage", "kind": kind, "offsets": [0.5, 0.7], "orders": [22, 24],
         link: {"event_id": "debit", "mode": "require"},
         "ability_profile": {"profile_id": "example", "profile_revision": 1, "authority": "explicit_assumption",
                             "source_refs": [{"kind": "manual", "note": args["source"]}],
                             "parameters": {"reaction_type": family, "element": element, "scaling_stat": stat,
                                            "multiplier": 1, "count": 1, "component": "tick"}}},
    ]
    return args


@pytest.mark.parametrize("family", ["stellar_superconduct", "lunar_bloom"])
def test_explicit_current_handlers_preserve_author_configuration_and_preview(worker, family):
    from genshin_engine.special_handler_registry import resolved_handler_binding
    scope, current = prepared_board(worker, turns=2, db_id=provider(worker, family))
    request = special_input(family)
    request["bind_current_handlers"] = True
    original = copy.deepcopy(request)
    params = {"expected_revision": current["revision"], "request": request}
    before = call(worker, "candidate.read", scope=scope)
    preview = call(worker, "candidate.fill", {**params, "preview": True}, scope=scope, op="preview")
    assert preview["selected_handlers"] == {family: resolved_handler_binding(family)}
    assert not preview["writes"] and call(worker, "candidate.read", scope=scope) == before
    filled = call(worker, "candidate.fill", params, scope=scope, op="save")
    model = call(worker, "candidate.read", scope=scope)["plan"]["mechanics_model"]["special_reaction_model"]
    assert model["schema_version"] == 2 and model["handler_bindings"] == preview["selected_handlers"]
    assert filled["selected_handlers"] == model["handler_bindings"]
    assert request == original
    assert model["replacements"] == original["special_reaction_model"]["replacements"]
    assert not filled["game_facts_verified"]


@pytest.mark.parametrize("change", ["no_model", "no_enabled", "false", "explicit", "new_schema"])
def test_bind_current_handlers_never_guesses_or_replaces(change):
    from genshin_app.dsh_plugin_worker.fill_inputs import _special_model
    from genshin_app.dsh_plugin_worker.protocol import WorkerError
    request = special_input("stellar_superconduct")
    model = request["special_reaction_model"]
    assert _special_model(request) == (model, {})
    request["bind_current_handlers"] = True
    if change == "no_model":
        del request["special_reaction_model"]
    if change == "no_enabled":
        model["replacements"] = {}
    if change == "false":
        request["bind_current_handlers"] = False
    if change == "explicit":
        model["handler_bindings"] = {}
    if change == "new_schema":
        model["schema_version"] = 2
    with pytest.raises(WorkerError, match="绑定|反应"):
        _special_model(request)


def test_field_area_review_previews_one_explicit_group_and_does_not_create_a_field(worker):
    family = "stellar_superconduct"
    scope, current = prepared_board(worker, turns=2, db_id=provider(worker, family))
    request = special_input(family)
    request["special_reaction_model"]["replacements"][family]["mechanics"].pop("periodic_resource")
    action = request["actions"][0]
    hit = action["special_reaction_events"][-1]
    hit.pop("resource_consumption")
    action["special_reaction_events"] = [hit]
    for name in ("application_events", "attacks"):
        action[name][0]["application"].pop("area_id")
    saved = call(worker, "candidate.fill", {"expected_revision": current["revision"], "request": request},
                 scope=scope, op="first")
    review = saved["declarations"]["field_areas"]
    checked = call(worker, "candidate.preflight", scope=scope)
    assert checked["field_areas"] == review and checked["input_sha256"] == saved["input_sha256"]
    assert review["direct_count"] == 4 and review["authority"] == "declarations_only"
    spec = review["field_area_correction"]
    assert spec == {"target_id": "target", "expected_area_id": "arena", "expected_count": 4,
                    "area_id": "battlefield.primary"}
    before = call(worker, "candidate.read", scope=scope)
    patch = {"expected_revision": saved["revision"], "request": {
        "source": "本例使用同一战场。", "field_area_correction": spec}}
    preview = call(worker, "candidate.fill", {**patch, "preview": True}, scope=scope)
    assert not preview["writes"] and not preview["field_area_correction"]["field_creation_verified"]
    for wrong in ({"expected_count": 2}, {"area_id": "invented"}, {"target_id": "different"}):
        bad = {**patch, "request": {**patch["request"], "field_area_correction": {**spec, **wrong}}}
        rejected = worker.dispatch(req("candidate.fill", bad, scope=scope, op="bad"))
        assert rejected["error"]["code"] == "fill_conflict"
    assert before == call(worker, "candidate.read", scope=scope)
    receipt = call(worker, "candidate.fill", patch, scope=scope, op="correct")
    assert receipt["writes"] and receipt["field_area_correction"]["changed_events"] == 4
    assert "field_areas" not in receipt["declarations"]
    assert "field_areas" not in call(worker, "candidate.preflight", scope=scope)
    expected = before["plan"]["mechanics_model"]
    for event in expected["special_reaction_events"]:
        event["area_id"] = "battlefield.primary"
    assert call(worker, "candidate.read", scope=scope)["plan"]["mechanics_model"] == expected


@pytest.mark.parametrize(("family", "system", "link", "validate"), [
    ("stellar_superconduct", "stellar", "resource_consumption", validate_direct_stellar_damage_profile),
    ("lunar_bloom", "lunar", "dew_consumption", validate_direct_lunar_damage_profile),
])
def test_special_events_use_real_party_qualification_and_local_debits(worker, family, system, link, validate):
    scope, current = prepared_board(worker, turns=2, db_id=provider(worker, family))
    params = {"expected_revision": current["revision"], "request": special_input(family)}
    original = copy.deepcopy(params)
    receipt = call(worker, "candidate.fill", params, scope=scope, op="special")
    assert params == original and not receipt["gaps"] and not receipt["game_facts_verified"]
    assert receipt["expanded_events"]["application_events"] == 2 and receipt["counts"]["delta"]["special_events"] == 10
    plan = call(worker, "candidate.read", scope=scope)["plan"]
    model = plan["mechanics_model"]
    assert not model.get("special_reaction_party_capabilities")
    assert [r["t"] for r in model["application_events"]] == pytest.approx([0.25, 2.25])
    for direct in (r for r in model["special_reaction_events"] if link in r):
        assert direct[link]["event_id"] == direct["id"].replace(".damage.", ".debit.")
        profile = direct["ability_profile"]
        assert not validate(profile) and profile["status"] == direct["status"] == "assumed"
        corresponding = next(row for row in plan["rotation_model"]["actions"] if row["id"] == direct["action_id"])
        assert profile["ability_binding"]["ability_id"] == corresponding["ability_id"]
    review = calculate(worker, scope, receipt)
    hits = review("hits")
    assert len(hits) == 6
    assert [row["t"] for row in hits if row["damage_system"] == system] == pytest.approx([0.5, 0.7, 2.5, 2.7])
    trace = review("mechanics_trace")
    assert [row["t"] for row in trace if row["type"] == "elemental_application"] == pytest.approx([0.2, 0.25, 2.2, 2.25])


@pytest.mark.parametrize("family", ["lunar_bloom", "stellar_superconduct"])
def test_direct_event_field_hints_preserve_missing_and_extra_information(worker, family):
    scope, current = prepared_board(worker, turns=2)
    args = special_input(family)
    direct = args["actions"][0]["special_reaction_events"][-1]
    profile = direct.pop("ability_profile")
    direct.update(profile["parameters"])
    current_plan = call(worker, "candidate.read", scope=scope)
    detail = reject(worker, scope, current["revision"], copy.deepcopy(args))["details"]
    assert detail["path"].endswith("/multiplier")
    assert detail["expected_parent"].endswith("/ability_profile/parameters")
    for name in profile["parameters"]:
        del direct[name]
    direct["ability_profile"] = {"parameters": profile["parameters"]}
    detail = reject(worker, scope, current["revision"], copy.deepcopy(args))["details"]
    assert set(detail["missing"]) == {"authority", "source_refs", "profile_revision", "profile_id"}
    direct["ability_profile"] = {**profile, "source": "not sent", "status": "assumed"}
    detail = reject(worker, scope, current["revision"], copy.deepcopy(args))["details"]
    assert detail["missing"] == [] and detail["extra_count"] == 2
    assert detail["misplaced"] == [detail["path"] + "/" + k for k in ("source", "status")]
    assert call(worker, "candidate.read", scope=scope) == current_plan


def test_special_event_expansion_is_bounded_and_never_promotes_evidence(worker):
    scope, current = prepared_board(worker, turns=60)
    args = special_input("stellar_superconduct", turns=60)
    before = call(worker, "candidate.read", scope=scope)
    for case, path in (("identity", "ability_profile"), ("level", "ability_profile"), ("layers", "parameters"),
                       ("reference", "event_id"), ("width", "event_id"), ("oversize", "special_reaction_events")):
        request = copy.deepcopy(args)
        action = request["actions"][0]
        events = action["special_reaction_events"]
        direct = events[-1]
        if case == "identity":
            direct["ability_profile"]["authority"] = "reviewed_database_projection"
        elif case == "level":
            del action["effective_level"]
        elif case == "layers":
            direct["ability_profile"]["parameters"]["layers"] = 5
        elif case == "reference":
            direct["resource_consumption"]["event_id"] = "sample.1.cast.debit"
        elif case == "width":
            events[1].update(offsets=[0.5, 0.6, 0.7], orders=[21, 22, 23])
        else:
            events[0].update(offsets=[i / 100 for i in range(35)], orders=list(range(40, 75)))
        error = reject(worker, scope, current["revision"], request)
        assert error["code"] == "invalid_fill" and path in error["details"]["path"], error
    assert call(worker, "candidate.read", scope=scope) == before
    del args["special_reaction_model"]
    result = call(worker, "candidate.fill", {"expected_revision": 3, "request": args}, scope=scope, op="long")
    assert result["expanded_events"]["special_reaction_events"] == 300
    assert result["gaps"][0]["code"] == "special_reaction_model_missing"
    assert len(json_bytes(result)) < 8192
    model = call(worker, "candidate.read", scope=scope)["plan"]["mechanics_model"]
    assert "special_reaction_model" not in model
    assert model["special_reaction_events"][-1]["resource_consumption"]["event_id"] == "sample.60.cast.debit.2"
