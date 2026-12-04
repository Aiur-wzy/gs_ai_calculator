"""Paired causal counterexamples from the 1.0.4-r2 effect audit."""
import copy

import pytest

from genshin_engine.mechanics import execute_mechanics
from tests.test_mechanics_execution import EVIDENCE, add, damages, fixture, rule, second_character
from tests.test_sacrificial_cooldown_authoring import weapon_scenario
from tests.test_health_mechanics import health_fixture, operation
from tests.test_shared_pools import config


@pytest.mark.parametrize("locked,initial_hp,expected", [
    (False, .4, [90, 45, 45]), (True, .4, [90, 45, 90]), (True, .6, [45, 90, 45]),
])
def test_continuous_health_benefit_uses_live_or_selected_cast_frame(locked, initial_hp, expected):
    template, rotation, model = health_fixture((.2, .205, .4))
    health = model["health_model"]
    health["characters"][0].update(initial_hp_fraction=initial_hp, initial_bond_fraction=0)
    health["conditions"] = [{"id": "low", "character": "a", "quantity": "hp_fraction",
                             "operator": "lt", "threshold": .5, **EVIDENCE}]
    health["events"] = [operation("cross", .203, "heal" if initial_hp < .5 else "hp_loss", 2000)]
    add(model, rule(benefit="benefit.stat_add.atk",
                    value={"kind":"health","subject":"owner","quantity":"max_hp","factor":.01,"sample":"current"},
                    beneficiaries={"mode": "self", "scope": "locked"},
                    trigger={"event":"health_state","phase":"pre","condition":"low"}, duration=0))
    if locked:
        model["hit_events"][2]["self_snapshot_event"] = "cast"
    result = execute_mechanics(template, rotation, model)
    assert not result["issues"], result["issues"]
    assert damages(result) == pytest.approx(expected)
    transitions = [e for e in result["mechanics_trace"] if e["type"] == "health_state_effect"]
    assert [(e["event_id"], e["active"]) for e in transitions] == (
        [("initial", True), ("cross", False)] if initial_hp < .5 else [("cross", True)])


def test_overlapping_initial_shared_sources_can_be_repaired_per_recipient():
    from genshin_engine.mechanics_validation import validate_mechanics_model
    t,r,m = fixture()
    second_character(t,r,"b")
    for identifier in ("s1","s2"):
        add(m,rule(identifier,stacking={"max":1,"add":1,"policy":"refresh","shared_key":"team-attack"}))
    for row in m["initial_state"]["rules"]:
        row["instances"]=[{"beneficiaries":["a"],"remaining":[1]}]
    issues = validate_mechanics_model(m)["issues"]
    assert any(e["code"]=="shared_buff_initial_source" and e["rule_ids"]==["s1","s2"] for e in issues)
    m["initial_state"]["rules"][1]["instances"][0]["beneficiaries"]=["b"]
    assert not validate_mechanics_model(m)["issues"]


@pytest.mark.parametrize("opening,used,reason", [(1,100,"matched"),(.5,0,"condition_not_met")])
def test_healing_followups_use_actual_parent_and_group_clock(opening,used,reason):
    t,r,m = health_fixture((.6,))
    health = m["health_model"]
    health["characters"][0].update(initial_hp_fraction=opening,initial_bond_fraction=0)
    after = {"event_id":"first","outcome":"overheal","cooldown_group":"passive","cooldown_seconds":2}
    health["events"] = [operation("first",.1,"heal",100), operation("second",.15,"heal",100),
        operation("loss",.2,"hp_loss",500), operation("child",.3,"heal",100,after=after),
        operation("from-second",.35,"heal",100,after={**after,"event_id":"second"}),
        operation("grandchild",.4,"heal",50,after={"event_id":"child","outcome":"hp_gained"})]
    out = execute_mechanics(t,r,m)
    assert out["result"] is not None,out["issues"]
    trace = out["mechanics_trace"]
    receipts = [e for e in trace if e["type"]=="health_change" and e.get("followup")]
    assert [e["actual_hp_delta"] for e in receipts] == ([used,50] if used else [])
    skipped = {e["event_id"]:e["reason"] for e in trace if e["type"]=="health_followup_skipped"}
    if used:
        assert skipped == {"from-second":"cooldown"}
        assert receipts[0]["followup"]["parent_event_id"] == "first"
    else:
        assert skipped == {"child":reason,"from-second":reason,"grandchild":"source_not_executed"}


def test_cyclic_health_followups_identify_the_field_before_any_healing():
    t,r,m = health_fixture()
    m["health_model"]["events"] = [operation("one",.1,"heal",100,after={"event_id":"two","outcome":"overheal"}),
                                   operation("two",.2,"heal",100,after={"event_id":"one","outcome":"overheal"})]
    out = execute_mechanics(t,r,m)
    assert out.get("result") is None and any(e["code"]=="health_followup_source" for e in out["issues"])


@pytest.mark.parametrize("landed", [True, False])
def test_charge_restore_depends_on_the_real_parent_hit(landed):
    template, rotation, model = weapon_scenario(first_landed=landed, assume_success=False)
    add(model, rule("sacrificial", effects=[], trigger={
        "event": "hit", "phase": "post", "event_ids": ["h0", "h2"], "owner_presence": "frontline"},
        timing={"delay": 0, "duration": 0, "cooldown": 16, "cooldown_anchor": "success"},
        resources=[{"id": "reset", "source_part": "reset", "kind": "cooldown_restore",
                    "delay": 0, "character": "a", "group": "skill", "operation": "restore", "charges": 1}]))
    model["resource_ownership"] = [{"rule_id": "sacrificial", "source_part": "reset",
        "source_ref": {"kind": "current_trigger", "contract": "resource-trigger-source-v1"},
        "replaces_event_ids": []}]
    outcome = execute_mechanics(template, rotation, model)
    rows = outcome.get("rotation_check", {}).get("event_log", [])
    assert rows, outcome["issues"]
    restores = [row for row in rows if row["type"] == "cooldown_change"]
    assert [(row["t"], row["charges_restored"]) for row in restores] == ([(1.2, 1), (30.2, 1)] if landed else [])
    assert next(row for row in rows if row["id"] == "cast.2")["status"] == ("passed" if landed else "failed")


@pytest.mark.parametrize("opening,minimum,qualified,used", [
    (99, 100, False, 0), (100, 100, True, 60),
    (49, 50, False, 0), (50, 50, True, 50), (62, 50, True, 60),
])
def test_action_admission_uses_pool_before_cast_and_caps_only_damage(opening, minimum, qualified, used):
    template, rotation, model = fixture((.2,))
    rotation["actions"][0]["repeat"] = {"mode": "once"}
    rotation["abilities"][0]["pool_cost"] = {"pool_id": "pool", "minimum": minimum, "spend": "all", "damage_cap": 60}
    pools = config()
    pools["pools"][0].update(capacity=200, initial={"team": opening})
    pools.update(operations=[], consumers=[])
    model["shared_pools"] = pools
    add(model, rule("spent", benefit="benefit.base_add.all", value={"kind": "action_resource", "sample": "current", "factor": 1}))
    template_before = copy.deepcopy(template)
    outcome = execute_mechanics(template, rotation, model)
    rows = outcome.get("rotation_check", {}).get("event_log", [])
    assert rows, outcome["issues"]
    cast = next(row for row in rows if row["id"] == "cast")
    assert cast["status"] == ("passed" if qualified else "failed"), cast
    receipt = cast["action_pool_spend"]
    assert (receipt["qualified"], receipt["accepted"], receipt["after"], receipt["damage_quantity"]) == (
        qualified, opening if qualified else 0, 0 if qualified else opening, used)
    if qualified:
        assert damages(outcome)[0] == pytest.approx((100 + used) * .45)
    assert template == template_before


def ordinary_axis(elements, initial=(), times=None):
    from tests.test_elemental_multiaura_v4 import model as elemental_model
    template, rotation, mechanics = fixture(times or tuple(.2 + .6*i for i in range(len(elements))))
    rotation["actions"][0]["repeat"] = {"mode": "once"}
    clock = {"contract": "isolated-origin-v1", **EVIDENCE}
    elemental = mechanics["elemental_model"] = {**elemental_model(initial, freezable=False), "ordinary_reactions": clock}
    elemental["profiles"].append({**elemental["profiles"][0], "id": "dendro", "element": "dendro"})
    for element, hit, event in zip(elements, template["hits"], mechanics["hit_events"]):
        hit["element"] = element
        event["application"] = {"profile_id": element, "target_id": "enemy", "area_id": "battlefield.primary", "landed": True}
    return template, rotation, mechanics


@pytest.mark.parametrize("landed, expected", [(True, 49.5), (False, 45)])
def test_overload_attack_bonus_follows_elemental_contact(landed, expected):
    from tests.test_elemental_multiaura_v4 import aura
    t, r, m = ordinary_axis(("electro", "electro"), [aura("pyro", .5, "a")])
    m["hit_events"][0]["application"]["landed"] = landed
    # Avoid reacting on the control hit after the initial miss.
    m["elemental_model"]["profiles"].append({"id": "plain", "element": "electro", "application": "none", **EVIDENCE})
    m["hit_events"][1]["application"]["profile_id"] = "plain"
    add(m, rule("darkiron", benefit="benefit.stat_pct.atk", value=.2,
                trigger={"event": "elemental_reaction", "phase": "post", "reaction_types": ["overload"], "characters":["a"]}))
    out = execute_mechanics(t, r, m)
    assert out.get("result"), out["issues"]
    hits = out["result"]["hits"]
    assert next(row["expected"] for row in hits if row["id"] == "h1") == pytest.approx(expected)
    assert sum(row["damage_system"] == "transformative" for row in hits) == int(landed)


@pytest.mark.parametrize("first,second,expected", [("electro","dendro","spread"), ("dendro","electro","aggravate")])
def test_catalyze_occurs_before_the_next_additive_hit(first, second, expected):
    from tests.test_elemental_multiaura_v4 import aura
    t, r, m = ordinary_axis((first, second), [aura(second, .5, "a")])
    add(m, rule("listener", value=.1, trigger={"event":"reaction_damage","phase":"post","reaction_types":[expected]}))
    out = execute_mechanics(t,r,m)
    assert out.get("result"), out["issues"]
    values = damages(out)
    assert len(values) == 2 and values[0] == 45 and values[1] > 700


@pytest.mark.parametrize("initial,element,count", [("electro","hydro",2), ("dendro","pyro",2), ("cryo","electro",1)])
def test_ordinary_damaging_clocks(initial, element, count):
    from tests.test_elemental_multiaura_v4 import aura
    t,r,m = ordinary_axis((element,),[aura(initial, 1, "a")])
    out = execute_mechanics(t,r,m)
    assert out.get("result"), out["issues"]
    generated = [hit for hit in out["result"]["hits"] if hit["damage_system"] == "transformative"]
    assert len(generated) >= count
    assert all(hit["expected"] > 0 for hit in generated)


def core_operation(kind, time, **values):
    return {"id": kind, "kind": kind, "t": time, "order": 20, "repeat": {"mode": "once"},
            "target_id": "enemy", "area_id": "battlefield.primary", "character": "a",
            "action_id": "cast", **EVIDENCE, **values}


@pytest.mark.parametrize("element,landed,expected", [("pyro",True,"burgeon"), ("electro",True,"hyperbloom"),
                                                     ("pyro",False,"bloom")])
def test_core_contact_prevents_later_ordinary_rupture(element, landed, expected):
    from tests.test_elemental_multiaura_v4 import aura
    t,r,m = ordinary_axis(("hydro",),[aura("dendro", .7, "a")])
    baseline = execute_mechanics(t,r,m)
    assert baseline.get("result"), baseline["issues"]
    core = next(e["core"]["id"] for e in baseline["mechanics_trace"] if e["type"] == "ordinary_bloom_core_created")
    m["elemental_state_events"] = [core_operation("bloom_core_contact", .3, element=element, landed=landed,
        core_ids=[core], damage_target_ids=["enemy"])]
    out = execute_mechanics(t,r,m)
    assert out.get("result"), out["issues"]
    generated = [row for row in out["result"]["hits"] if row["damage_system"] == "transformative"]
    assert len(generated) == 1
    assert (expected == "bloom") == (generated[0]["t"] > 6)
    assert any(e.get("reaction_type") == expected and e.get("allowed") for e in out["mechanics_trace"])


@pytest.mark.parametrize("teammate,bountiful", [("dendro",True), ("electro",False)])
def test_bounty_uses_actual_team_and_dance_action(teammate,bountiful):
    from tests.test_elemental_multiaura_v4 import aura
    t,r,m = ordinary_axis(("hydro",),[aura("dendro", .7, "a")])
    second_character(t,r,"b")
    r["characters"][0]["element"] = "hydro"
    r["characters"][1]["element"] = teammate
    m["elemental_state_events"] = [core_operation("bloom_core_bounty_open", .1, source_character_id=10000070, dance_step=3,
                                                  core_lifetime_seconds=.4)]
    out = execute_mechanics(t,r,m)
    assert out.get("result"), out["issues"]
    generated = [row for row in out["result"]["hits"] if row["damage_system"] == "transformative"]
    assert [row["t"] for row in generated] == pytest.approx([.6 if bountiful else 6.2])


def test_dynamic_base_attack_scales_each_percentage_once():
    t,r,m = fixture((.2,))
    t["characters"][0]["stats"].update(atk=1000,base_atk=500,static_atk_percent=.4)
    add(m,rule("base",benefit="benefit.base_stat_add.atk",value=100),
        rule("percent",benefit="benefit.stat_pct.atk",value=.2))
    out=execute_mechanics(t,r,m)
    assert out.get("result"), out["issues"]
    assert damages(out)==pytest.approx([.45*(1000+100*1.4+600*.2)])


def test_actual_healing_reads_both_panels_once_and_records_overflow():
    from tests.test_health_mechanics import health_fixture, operation
    t,r,m = health_fixture()
    t["characters"][0]["stats"].update(healing_bonus=.359,incoming_healing_bonus=.2)
    h=m["health_model"]
    h["characters"][0]["initial_bond_fraction"]=0
    h["events"]=[operation("panel",.15,"heal",1000),operation("resolved",.35,"heal",1000,healing_multiplier=1)]
    out=execute_mechanics(t,r,m)
    assert out.get("result"), out["issues"]
    assert out["health_ledger"]["final_state"]["a"]["current_hp"]==pytest.approx(7559)


@pytest.mark.parametrize("outcome,credits,pending", [("critical",1,False),("noncritical",0,False),(None,0,True)])
def test_favonius_only_credits_particles_after_a_qualified_hit(outcome,credits,pending):
    t,r,m=fixture((.2,.4))
    r["actions"][0]["repeat"]={"mode":"once"}
    if outcome:
        m["hit_events"][0]["critical_outcome"]=outcome
    add(m,rule("favonius",effects=[],trigger={"event":"hit","phase":"post","event_ids":["h0"],
        "owner_presence":"frontline","critical_outcome":"critical"},
        resources=[{"id":"balls","source_part":"proc","kind":"particles","element":"clear","particle_type":"particle",
                    "count":3,"delay":0,"travel_time":.1}]))
    m["resource_ownership"]=[{"rule_id":"favonius","source_part":"proc","source_ref":{
        "kind":"current_trigger","contract":"resource-trigger-source-v1"},"replaces_event_ids":[]}]
    out=execute_mechanics(t,r,m)
    assert ("critical_outcome_required" in [i["code"] for i in out["issues"]]) == pending, out["issues"]
    if not pending:
        assert out.get("result"), out["issues"]
        rows=out["rotation_check"]["event_log"]
        assert len([row for row in rows if row["type"]=="energy_spawn"])==credits
        assert len([row for row in rows if row["type"]=="energy_credit"])==credits


@pytest.mark.parametrize("multiplier,critical,expected", [(0,None,0),(1,"critical",1),(1,"noncritical",0)])
def test_reviewed_favonius_source_uses_the_resolved_hit_not_just_contact(multiplier,critical,expected):
    from genshin_app.equipment.reviewed_effects import _review_hit_resource
    t,r,m = fixture((.2,))
    r["actions"][0]["repeat"] = {"mode":"once"}
    t["hits"][0]["multiplier"] = multiplier
    if critical:
        m["hit_events"][0]["critical_outcome"] = critical
    attached = rule("favonius", effects=[], trigger={"event":"hit","phase":"post","event_ids":["h0"]},
        timing={"delay":0,"duration":0,"cooldown":6,"cooldown_anchor":"success"},
        resources=[{"id":"orbs","source_part":"passive","kind":"particles","element":"clear","particle_type":"particle",
                    "count":3,"delay":0,"travel_time":.1}])
    assert _review_hit_resource(attached,"a",{"open_config":"Weapon_Sword_GenerateBallWhenCritic","param_list":[1,6]}) is None
    add(m,attached)
    m["resource_ownership"]=[{"rule_id":"favonius","source_part":"passive","source_ref":{
        "kind":"current_trigger","contract":"resource-trigger-source-v1"},"replaces_event_ids":[]}]
    result = execute_mechanics(t,r,m)
    assert result["result"],result["issues"]
    credits = [e for e in result["rotation_check"]["event_log"] if e["type"]=="energy_credit"]
    assert len(credits)==expected


def test_group_revival_uses_one_cast_and_a_later_cast_obeys_cooldown():
    from tests.test_health_mechanics import health_fixture, operation
    from tests.test_mechanics_execution import action
    t,r,m=health_fixture()
    h=m["health_model"]
    h["knockout_mode"]="track"
    for cid in ("b","c"):
        second_character(t,r,cid)
        t["characters"][-1]["stats"].update(hp=5000,base_hp=5000)
        h["characters"].append({**h["characters"][0],"id":cid,"initial_hp_fraction":0,"initial_bond_fraction":0})
    r["actions"].append({**action("again",start=1,end=1.1),"repeat":{"mode":"once"}})
    for cid in ("b","c"):
        revive = operation("revive."+cid,.15,"revive",0,character=cid,source_character="a",
                           action_id="cast",revival={"group":"qiqi-c6","cooldown_seconds":900})
        revive["order"] = 5 + ("b","c").index(cid)
        revive["amount"] = {"basis":"max_hp","factor":.5}
        h["events"].append(revive)
    h["events"].append(operation("fall",.8,"hp_damage",5000,character="b"))
    h["events"].append(operation("revive.later",1.15,"revive",2500,character="b",source_character="a",
        action_id="again",revival={"group":"qiqi-c6","cooldown_seconds":900}))
    out=execute_mechanics(t,r,m)
    assert out.get("result"),out["issues"]
    receipts=[row for row in out["health_ledger"]["trace"] if row.get("operation")=="revive"]
    assert [row["revival_status"] for row in receipts]==["revived","revived","revival_cooldown"]
    assert [row["after"]["current_hp"] for row in receipts]==[2500,2500,0]


@pytest.mark.parametrize("zone,expected", [(None,495),("benefit.stat_add.atk",585),("benefit.base_stat_add.atk",603)])
def test_dynamic_base_attack_control_from_original_audit(zone,expected):
    t,r,m=fixture((.2,))
    t["characters"][0]["stats"].update(atk=1000,base_atk=500,static_atk_percent=0)
    add(m,rule("percentage",benefit="benefit.stat_pct.atk",value=.2))
    if zone:
        add(m,rule("base-or-flat",benefit=zone,value=200))
    result=execute_mechanics(t,r,m)
    assert damages(result)==pytest.approx([expected])


def test_resource_and_dynamic_base_attack_replay_share_one_accepted_cast():
    t, r, m = fixture((.2,))
    r["actions"][0]["repeat"] = {"mode": "once"}
    t["characters"][0]["stats"].update(atk=1000, base_atk=500, static_atk_percent=0)
    r["abilities"][0]["pool_cost"] = {"pool_id":"pool", "minimum":50, "spend":"all", "damage_cap":60}
    pools = config()
    pools["pools"][0].update(capacity=100, initial={"team":62})
    pools.update(operations=[], consumers=[])
    m["shared_pools"] = pools
    add(m, rule("percentage", benefit="benefit.stat_pct.atk", value=.2))
    add(m, rule("base", benefit="benefit.base_stat_add.atk", value=200))
    add(m, rule("spent", benefit="benefit.base_add.all", value={"kind":"action_resource","sample":"current","factor":1}))
    first = execute_mechanics(t,r,m)
    assert damages(first) == pytest.approx([630])
    pools["pools"][0]["initial"]["team"] = 49
    denied = execute_mechanics(t,r,m)
    cast = next(e for e in denied["rotation_check"]["event_log"] if e["id"]=="cast")
    assert cast["status"]=="failed" and cast["action_pool_spend"]["after"]==49
    pools["pools"][0]["initial"]["team"] = 62
    assert execute_mechanics(t,r,m)["result"]["hits"] == first["result"]["hits"]


def test_same_action_reads_each_targets_pre_hit_aura_and_only_hits_declared_targets():
    from tests.test_elemental_multiaura_v4 import aura
    from tests.test_general_target_conditions import source
    from tests.test_mechanics_target_scene import _static_scene
    t, r, m = _static_scene("pyro",primary_auras=[aura("cryo",.8,"a")],times=(.2,.2,.4,.4))
    third = copy.deepcopy(m["target_scene"]["additional_targets"][0])
    third["target"]["id"] = "untouched"
    m["target_scene"]["additional_targets"].append(third)
    m["fixed_effect_sources"] = [source()]
    result = execute_mechanics(t,r,m)
    assert result["status"] in ("passed","unproven"),result["issues"]
    checks = [c for c in result["target_condition_trace"] if c["cycle"]==0]
    assert [(c["event_id"], c["automatic_value"]) for c in checks] == [
        ("h0",True),("h1",False),("h2",False),("h3",False)]
    assert [(h["target_id"], h["expected"]) for h in result["result"]["hits"]] == [
        ("enemy",pytest.approx(99)),("enemy.b",45),("enemy",45),("enemy.b",45)]


def test_roaming_conversion_requires_actual_vortex_and_aftermath_is_half_open():
    from genshin_engine.vortex_mode import VortexModes
    mode=VortexModes([{"id":"woya","area_id":"a","action_ids":["skill"],"duration_seconds":12,"after_seconds":5}])
    wanted={"source_id":"woya","mode":"roaming"}
    def event(operation,time,area="a"):
        mode.observe({"type":"special_reaction_state","reaction_type":"stellar_swirl","operation":operation,
                      "time_tick":time,"area_id":area})
    mode.cast("skill",0)
    assert not mode.matches(wanted,0)
    event("create_or_upgrade_vortex",1_000_000,"other")
    assert not mode.matches(wanted,1_000_000)
    event("create_or_upgrade_vortex",1_000_000)
    event("detonate_vortex",2_000_000)
    assert mode.matches(wanted,6_999_999)
    assert not mode.matches(wanted,7_000_000)
    event("create_or_upgrade_vortex",12_000_000)
    assert not mode.matches(wanted,12_000_000)
    mode.cast("skill",13_000_000)
    assert mode.matches(wanted,13_000_000)


@pytest.mark.parametrize("targets", [[],["a"],["a","b"]])
def test_natural_core_rupture_uses_declared_contact_targets_once(targets):
    from genshin_engine.elemental_bloom_core import BloomCoreState
    state=BloomCoreState()
    state.create(time=0,event_id="core",target_id="origin",area_id="world",owner="owner",
                 parent_reaction_id="bloom",contributor_ids=["owner"],source="scope",rupture_targets=targets)
    rows=state.advance(6_000_000)
    assert [row["target_id"] for row in rows]==targets
    assert len({row["event_id"] for row in rows})==len(targets)
    assert all(row["creator"]=="owner" and row["core_id"]=="core" for row in rows)
    assert not state.advance(6_100_000)


def test_reader_contention_preserves_request_and_releases_snapshot(tmp_path,monkeypatch):
    import sqlite3
    from concurrent.futures import ThreadPoolExecutor
    from genshin_db import equipment_queries as queries
    from genshin_db.equipment import EquipmentError
    from genshin_db.locking import database_lock
    db=tmp_path/"db.sqlite"
    with sqlite3.connect(db) as conn:
        conn.execute("CREATE TABLE snap(gen INTEGER)")
        conn.execute("INSERT INTO snap VALUES (1)")
    monkeypatch.setattr(queries,"database_lock",lambda path: database_lock(path,timeout=.04))
    def read():
        with queries.equipment_read_session(db):
            return queries._SESSION.get()["conn"].execute("SELECT gen FROM snap").fetchone()[0]
    with ThreadPoolExecutor(max_workers=1) as pool:
        with queries.equipment_read_session(db):
            assert read()==1
            with pytest.raises(EquipmentError) as busy:
                pool.submit(read).result()
            assert (busy.value.reason,busy.value.status,busy.value.details["retryable"])==("database_access_busy",503,True)
        with database_lock(db):
            with sqlite3.connect(db) as conn:
                conn.execute("UPDATE snap SET gen=2")
        assert pool.submit(read).result()==2
