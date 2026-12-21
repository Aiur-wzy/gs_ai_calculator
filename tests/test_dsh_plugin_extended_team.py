"""Four catalog identities, fictional finite action and effect declarations."""
from __future__ import annotations

import copy
from collections import Counter

import pytest

from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import bind, call, wait_for

SOURCE = "虚构四人实验。仅借用资料库身份和已发布反应资格，面板、动作、资源、增益与直伤均为显式假设。"
EVIDENCE = {"status": "assumed", "source": SOURCE}
FAMILIES = {"lunar": "lunar_electro", "stellar": "stellar_superconduct"}
STARTS = [round(1.8 + i * 8.7, 1) for i in range(6)]
TARGET = {"target_id": "dummy", "area_id": "arena"}


def roster(worker, scope, profiles):
    catalog = call(worker, "data.query", {"view": "qualification"}, scope=scope)
    assert catalog["qualified"]
    actors = {}
    for key, family in FAMILIES.items():
        tag = profiles["required_capability_tags"][family]
        supported = [row["character_id"] for row in catalog["entries"] if tag in row["capability_tags"]
                     and row["runtime_support_status"] == "supported" and not row["form_selection_required"]]
        if not supported:
            pytest.skip(f"installed catalog does not supply a standalone {family} provider")
        actors[key] = min(supported)
    directory = []
    while True:
        page = call(worker, "data.query", {
            "view": "characters", "page": len(directory) // 100 + 1, "page_size": 100}, scope=scope)
        directory.extend(page["items"])
        if len(directory) >= page["total"]:
            break
        assert len(page["items"]) == 100
    for key, weapon in (("start", "WEAPON_CATALYST"), ("relay", "WEAPON_BOW")):
        actors[key] = next(row["id"] for row in directory if row["rarity"] == 4 and row["weapon_type"] == weapon
                           and row["element"] == "雷" and row["id"] not in actors.values())
    assert len(set(actors.values())) == 4
    team, elements = [], {}
    for key, identity in actors.items():
        actor = next(row for row in directory if row["id"] == identity)
        matches = call(worker, "data.query", {"view": "catalog", "request": {
            "kind": "character", "query": actor["name"]}}, scope=scope)
        publication = next(row["publication"] for row in matches["items"] if row["id"] == identity)
        assert publication["entity_status"] == "released" and not publication["requires_usage_confirmation"]
        team.append({"actor_id": key, "db_character_id": identity, "level": 88, "constellation": 0})
        elements[key] = {"冰": "cryo", "雷": "electro"}[actor["element"]]
    return team, elements


def segment(name, starts, rows):
    return {"id": name, "starts": starts, "actions": [
        {"id": identity, "character": actor, "action_type_id": "action." + kind, "offset": offset}
        for identity, actor, kind, offset in rows]}


def sections():
    return [
        segment("intro", [0], [
            ("startE", "start", "elemental_skill", 0),
            ("toLunar", "lunar", "switch", 0.94),
        ]),
        segment("cycle", STARTS, [
            ("lunarQ", "lunar", "elemental_burst", 0),
            ("lunarE", "lunar", "elemental_skill", 0.89),
            ("toStellar", "stellar", "switch", 1.74),
            ("stellarQ", "stellar", "elemental_burst", 2.03),
            ("stellarE", "stellar", "elemental_skill", 2.90),
            ("toRelay", "relay", "switch", 3.85),
            ("relayE", "relay", "elemental_skill", 4.11),
            ("toStart", "start", "switch", 4.93),
            ("startE", "start", "elemental_skill", 5.23),
            ("toLunar", "lunar", "switch", 6.04),
        ]),
        segment("tail", [54.7], [
            ("lunarE", "lunar", "elemental_skill", 0),
            ("toStellar", "stellar", "switch", 0.91),
            ("stellarQ", "stellar", "elemental_burst", 1.2),
            ("stellarE", "stellar", "elemental_skill", 2.08),
            ("toRelay", "relay", "switch", 3.04),
            ("relayE", "relay", "elemental_skill", 3.4),
        ]),
    ]


def reaction_model(catalog):
    model = {"schema_version": catalog["schema_version"], "replacements": {}, "handler_bindings": {}}
    for key, family in FAMILIES.items():
        block = copy.deepcopy(catalog["model_templates"][family])
        entry = block["replacements"][family]
        entry["qualification"].update(**EVIDENCE, provider_ids=[key])
        entry["mechanics"]["source"] = "本次采用已发布的原生反应档案，角色能力资格另由引擎核验。"
        model["replacements"][family] = entry
        model["handler_bindings"].update(block["handler_bindings"])
    return model


def direct(owner, element):
    return {**TARGET, "id": "extra", "kind": "direct_" + owner + "_damage",
            "offsets": [0.24, 0.38, 0.57], "orders": [27, 28, 29],
            "ability_profile": {"profile_id": "test.extra." + owner, "profile_revision": 1,
                                "authority": "explicit_assumption", "source_refs": [{"kind": "manual", "note": SOURCE}],
                                "parameters": {"reaction_type": FAMILIES[owner], "element": element,
                                               "multiplier": 0.63, "scaling_stat": "atk", "count": 1, "component": "extra"}}}


def templates(elements):
    actions = []
    for group, segments, names in (
        ("switch", ["intro", "cycle"], ["toLunar"]),
        ("switch", ["cycle", "tail"], ["toStellar", "toRelay"]),
        ("switch", ["cycle"], ["toStart"]),
        ("skill", ["intro", "cycle"], ["startE"]),
        ("skill", ["cycle", "tail"], ["relayE", "lunarE"]),
        ("skill", ["cycle", "tail"], ["stellarE"]),
        ("burst", ["cycle"], ["lunarQ"]),
        ("burst", ["cycle", "tail"], ["stellarQ"]),
    ):
        burst, switch = group == "burst", group == "switch"
        duration = 0.16 if switch else 0.67
        item = {"select": {"segments": segments, "actions": names}, "occupation": duration, "switch_after": duration,
                "cooldown": {"group": group, "duration": 1.13 if switch else 5.42 if burst else 2.73,
                             "start": "action_start", "charges": 1, "recovery": "sequential"},
                "energy": {"required": 7, "amount": 7} if burst else None}
        actions.append(item)
        if switch:
            continue
        owner = names[0][:-1]
        element = elements[owner]
        assert all(elements[name[:-1]] == element for name in names)
        application = {"profile_id": element, **TARGET, "landed": True}
        item["attacks"] = [{"id": "base", "offsets": [0.14, 0.44], "orders": [7, 8], "application": application,
                            "prototype_hit": {"skill": "测试" + group, "damage_type_ids": ["damage.elemental_" + group],
                                              "damage_system": "classic", "element": element, "multiplier": 1.07}}]
        if burst:
            item.update(variant="tap", effective_level=9, spend={"offset": 0, "order": 1},
                        special_reaction_events=[direct(owner, element)],
                        application_events=[{"id": "aura", "offsets": [0.53], "orders": [23], "application": application}])
        else:
            item["rotation_events"] = [
                {"id": "spawn", "type": "energy_spawn", "particle_type": "particle", "source_kind": "skill",
                 "element": "clear", "count": 2, "offsets": [0.19], "orders": [12]},
                {"id": "receive", "type": "energy_credit", "spawn_id": "spawn", "count": 1,
                 "offsets": [0.31, 1.23], "orders": [14, 17]}]
    return actions


def declare(elements, profiles):
    stats = {"atk": 1372, "hp": 15311, "def": 724, "em": 128,
             "crit_rate": 0, "crit_dmg": 0.61, "energy_recharge": 1.07}
    return {"source": SOURCE, "initial_frontline": "start", "initial_cooldowns": "all_declared_ready",
            "damage_report": {"mode": "explicit", "end": 59.9},
            "characters": [{"id": key, "element": element, "stats": stats, "energy_capacity": 47, "initial_energy": 11}
                           for key, element in elements.items()],
            "actions": templates(elements),
            "elemental_model": {"schema_version": 1, "ruleset": "gauge-multi-aura-v4",
                                "target": {"id": "dummy", "kind": "ordinary", "knowledge": "known", "initial_auras": [],
                                           "freeze": {"freezable": False, "resistance": 0, **EVIDENCE}},
                                "profiles": [{"id": element, "element": element, "application": "apply", "gauge_units": 1,
                                              "icd": {"kind": "none"}, **EVIDENCE} for element in sorted(set(elements.values()))],
                                "swirl_damage": {"icd": {"kind": "sequence", "reset_seconds": 0.5,
                                                           "sequence": [1, 1, 0]}, **EVIDENCE}},
            "special_reaction_model": reaction_model(profiles)}


def conditional():
    condition = "alternating"
    rule = {"id": "conditional", "source_id": "fiction:effect", "name_zh": "虚构条件增益", "owner": "relay",
            "trigger": {"event": "condition", "phase": "post", "condition": condition},
            "beneficiaries": {"mode": "team", "scope": "locked"},
            "timing": {"delay": 0, "duration": 1.67, "cooldown": 0, "cooldown_anchor": "success"},
            "stacking": {"max": 1, "add": 1, "policy": "refresh"},
            "effects": [{"id": "bonus", "benefit_type_id": "benefit.stat_add.atk", "value": 83, "domain": "self"}],
            **EVIDENCE}
    return {"mechanics_model": {"rules": [rule], "initial_state": {
        "rules": [{"rule_id": rule["id"], "cooldown_remaining": 0, "instances": []}]},
        "condition_events": [{"id": f"gate.{i}", "t": round(start + 4.08, 2), "order": 111,
                              "condition": condition, "value": i % 2 == 1, "repeat": {"mode": "once"}, **EVIDENCE}
                             for i, start in enumerate(STARTS, 1)]}}


def build(worker, scope):
    profiles = call(worker, "data.query", {"view": "reaction_profiles"}, scope=scope)
    team, elements = roster(worker, scope, profiles)
    created = call(worker, "candidate.change", {"expected_revision": 0, "action": "new_board"}, scope=scope, op="new")
    arranged = call(worker, "candidate.arrange", {"expected_revision": created["revision"], "request": {
        "team": team, "duration": 59.9, "segments": sections()}}, scope=scope, op="arrange")
    prepared = call(worker, "candidate.change", {"expected_revision": arranged["revision"], "action": "prepare"},
                    scope=scope, op="native")
    params = declare(elements, profiles)
    filled = call(worker, "candidate.fill", {"expected_revision": prepared["revision"], "request": params},
                  scope=scope, op="fill")
    assert not filled["gaps"] and filled["counts"]["after"]["actions"] == 68
    assert filled["counts"]["after"]["hit_patterns"] == 41
    assert len(filled["switches"]) + filled["switches_omitted"] == 27
    assert filled["expanded_events"] == {"rotation_events": 97, "special_reaction_events": 39,
                                         "application_events": 13, "buffs": 0}

    def author(kind, payload, revision):
        return call(worker, "candidate.author", {"expected_revision": revision, "request": {
            "kind": kind, "version": 1, "request_id": kind, "payload": payload}}, scope=scope, op=kind)

    effect = author("mechanics_fragment", conditional(), filled["revision"])
    assert not effect["gaps"] and not effect["execution_validation"]["issues"]
    fresh = author("binding_refresh", {"binding_ids": ["fiction"]}, effect["revision"])
    assert fresh["binding_changes"]
    native = call(worker, "candidate.read", scope=scope)["plan"]
    cooldowns = native["rotation_model"]["initial_cooldowns"]
    expected = {(key, group) for key in elements for group in ("switch", "skill")}
    expected.update((key, "burst") for key in FAMILIES)
    assert len(cooldowns) == len(expected)
    assert {(row["character"], row["group"]) for row in cooldowns if row["ready_in"] == []} == expected
    assert "special_reaction_party_capabilities" not in native["mechanics_model"]

    # Check the synthetic rule and its provenance before marking coverage.
    # A binding refresh alone must not claim this review was performed.
    [binding] = native["effect_bindings"]
    assert binding["binding_id"] == "fiction" and binding["owner"]["kind"] == "manual"
    assert binding["coverage"]["state"] == "unreviewed" and binding["coverage"]["reviewed_by"] is None
    assert binding["source_fingerprint"] and binding["coverage"]["source_fingerprint"] == binding["source_fingerprint"]
    assert native["mechanics_model"]["rules"] == conditional()["mechanics_model"]["rules"]
    assert native["mechanics_model"]["condition_events"] == conditional()["mechanics_model"]["condition_events"]
    assert binding["parts"][0]["rule"] == {"kind": "mechanics", "rule_id": "conditional"}
    note = "只核对本测试明定的交替开关与假设加成，不确认游戏事实或用户批准。"
    coverage = {**binding["coverage"], "state": "complete", "reviewed_by": "synthetic fixture author", "note": note}
    result = call(worker, "candidate.assist", {"expected_revision": fresh["revision"], "request": {
        "name": "gs_patch_candidate", "arguments": {"reason": note, "operations": [{
            "op": "replace", "path": "/effect_bindings/0/coverage", "value": coverage}]}}}, scope=scope, op="coverage")
    assert result["writes"] and result["operation"]["code"] == 0, result
    return result



def reviewed_rows(worker, scope, run, digest, table):
    def read(pointer):
        items, offset = [], 0
        while offset is not None:
            page = call(worker, "artifact.review", {"run_id": run, "request": {
                "resource": "calculated", "pointer": pointer, "offset": offset, "limit": 100}}, scope=scope)
            assert page["artifact_sha256"] == digest
            items.extend(page["items"])
            assert page["next_offset"] is None or page["next_offset"] > offset
            offset = page["next_offset"]
        assert len(items) == page["total"]
        return items

    # Some application traces exceed the inline object budget. Follow the
    # explicit reference so these events cannot disappear from the tally.
    rows = []
    for entry in read("/result/" + table):
        item = entry["value"]
        if "reference" in item:
            assert item["kind"] == "object" and item["reference"]["resource"] == "calculated"
            item = {field["key"]: field["value"] for field in read(item["reference"]["pointer"])}
        rows.append(item)
    return rows


def check_energy(events):
    swaps = [row for row in events if row.get("action_type_id") == "action.switch"]
    cycle = [("lunar", "stellar"), ("stellar", "relay"), ("relay", "start"), ("start", "lunar")]
    switches = [("start", "lunar")] + cycle * 6 + cycle[:2]
    assert [(row["character"], row["frontline_after"]) for row in swaps] == switches
    assert [row["occupation_end"] - row["t"] for row in swaps] == pytest.approx([0.16] * 27)
    spawns = [row for row in events if row["type"] == "energy_spawn"]
    credits = [row for row in events if row["type"] == "energy_credit"]
    spends = [row for row in events if row["type"] == "energy_spend"]
    assert len(spawns) == 28 and len(credits) == 56
    assert [row["character"] for row in spends] == ["lunar", "stellar"] * 6 + ["stellar"]
    assert all(row["status"] == "passed" and row["amount"] == 7 and row["deficit"] == 0 for row in spends)
    # Each skill creates two particles. One arrives before the swap and one
    # afterwards. At the very end both are received by the same actor.
    for spawn, first, second, pair in zip(spawns, credits[::2], credits[1::2], switches + [("relay", "relay")],
                                          strict=True):
        assert spawn["lost_count"] == 0 and spawn["count"] == 2
        assert first["spawn_id"] == second["spawn_id"] == spawn["id"]
        assert first["frontline"] == spawn["frontline"]
        assert (first["frontline"], second["frontline"]) == pair
        assert [first["t"] - spawn["t"], second["t"] - spawn["t"]] == pytest.approx([0.12, 1.04])
    for credit in credits:
        assert credit["status"] == "passed" and credit["count"] == 1
        assert len(credit["energy"]) == 4
        for share in credit["energy"]:
            assert share["on_field"] == (share["character"] == credit["frontline"])
            assert share["raw"] == pytest.approx(2.14 if share["on_field"] else 1.284)


def check_effects(trace, hits):
    applications = [row for row in trace if row["type"] == "elemental_application"]
    assert len(applications) == 95
    assert all(row["application_allowed"] and row["application_gu"] == 1 for row in applications)
    ordinary = {row["id"] for row in hits if row["damage_system"] == "classic"}
    assert len(ordinary) == 82 and ordinary <= {row["stable_event_id"] for row in applications}
    assert Counter(row["action_id"] for row in applications if row["stable_event_id"] not in ordinary) == {
        **{f"cycle.{turn}.{actor}Q": 1 for turn in range(1, 7) for actor in FAMILIES}, "tail.1.stellarQ": 1}
    assert Counter(row["damage_system"] for row in hits) == {"classic": 82, "lunar": 18, "stellar": 21}
    assert all(hit["character"] == hit["damage_system"] for hit in hits if hit["damage_system"] != "classic")
    activations = [row for row in trace if row.get("rule_id") == "conditional" and row["type"] == "activation"]
    assert [row["event_id"] for row in activations] == ["gate.1", "gate.3", "gate.5"]
    # Compare pre-mitigation base damage so the independent stellar aura
    # and its changing elemental bonus cannot mask the alternating effect.
    for actor in ("relay", "start"):
        boosted = [hit for hit in hits if hit["character"] == actor and hit["id"].startswith("cycle.")]
        assert [row["zones"]["base"] for row in boosted] == pytest.approx(
            [stat * 1.07 for stat in [1455, 1372] * 3 for _ in range(2)])


def test_four_actors_intro_six_rounds_and_tail_with_two_direct_reaction_families(worker):
    scope = bind(worker)
    built = build(worker, scope)
    checked = call(worker, "candidate.preflight", scope=scope)
    assert checked["input_sha256"] == built["input_sha256"] and checked["revision"] == built["revision"]
    checks = checked["preflight"]["preflight"]["checks"]
    assert all(row["status"] == "passed" for row in checks.values()), checks
    assert checks["action_associations"]["inspected_hit_count"] == 82
    assert checks["action_timing"]["executed_actions"] == 68
    assert checks["declared_energy"]["burst_spends"] == 13
    run = call(worker, "run.submit", {"expected_revision": built["revision"], "input_sha256": built["input_sha256"]},
               scope=scope, op="run")["run_id"]
    result = wait_for(worker, scope, run)
    assert result.get("calculation_status") == "complete", result.get("error")
    progress = call(worker, "candidate.progress", scope=scope)
    execution, digest = progress["execution"], progress["run"]["artifact_sha256"]
    assert progress["run"]["can_accept"] and execution["report_end"] == 59.9
    assert execution["hit_count"] == 121 and execution["action_count"] == 68
    assert execution["energy"]["energy_check"]["cycle_status"] == "unproven"
    check_energy(reviewed_rows(worker, scope, run, digest, "rotation_check/event_log"))
    hits = reviewed_rows(worker, scope, run, digest, "hits")
    check_effects(reviewed_rows(worker, scope, run, digest, "mechanics_trace"), hits)
    assert sum(hit["expected"] for hit in hits) == pytest.approx(execution["total_damage"])
    review = call(worker, "whiteboard.review", {"run_id": run}, scope=scope)["review"]
    assert review["target_kind"] == "whiteboard" and review["revision"] == built["revision"]
    assert review["input_sha256"] == built["input_sha256"] and not worker.documents.root.exists()
