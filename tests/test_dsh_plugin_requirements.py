"""Model annotations are not authority. Verify inputs, source joins, and bounded reads."""
import json

import pytest

from genshin_app.dsh_plugin_worker import requirement_evidence as re
from genshin_app.dsh_plugin_worker.service import Worker
from genshin_app.task_evidence import prepare_record
from genshin_app.whiteboard import new_whiteboard
from genshin_app.whiteboard_identity import board_fingerprint
from tests.test_dsh_plugin_evidence import _edit, _inspect
from tests.test_dsh_plugin_progress import append, metadata, user_turn  # noqa: F401
from tests.test_dsh_plugin_run_diagnostics import submit
from tests.test_dsh_plugin_worker import PLAN, bind, call, reviewed_plan_path
from tests.test_dsh_plugin_worker import worker as worker  # noqa: PLC0414

E = {"op":"action.elemental_skill","actor":"a"}
Q = {"op":"action.elemental_burst","actor":"a"}
A = {"op":"action.normal_attack","actor":"a"}
D = {"op":"action.dash","actor":"a"}
S = {"op":"action.switch","actor":"b"}
BASE = {"v":1, "through":1, "sources":[{"key":"a"*64, "lines":[1,2]}]}
DB = {"database_fingerprint":"1", "policy_fingerprint":"2"}


def note(*items, key="tail", refs=(), **opts):
    return {"type":"requirement", "id":key, "description":"do not repeat this annotation", "disposition":"pending",
            "input_refs":list(refs), "expectation":{"action_scope":{**BASE,"items":list(items),**opts}}}


def rows(plan, record, *, result=None, notes=(), scope=None):
    read = re._Read(plan, result, [record,*notes], scope)
    return read.rows(read.records[0])


def reasons(plan, *items, **opts):
    return [f["reason"] for _,f in rows(plan,prepare_record(note(*items,**opts),plan))]


def board(*items):
    return {"kind":"genshin-whiteboard", "schema_version":3, "team":[{"id":x} for x in "ab"], "actions":[
        {"character":it["actor"],"action_type_id":it["op"],"variant":it.get("variant",""),
         "id":str(i),"start":i} for i,it in enumerate(items)]}


def native(*items):
    source = board(*items)
    actions, abilities, pairs = [], [], []
    for i, item in enumerate(items):
        actor = item["actor"]
        key = "n"+str(i)
        a = {"id": key, "ability_id": key, "start": i, "order": i}
        if item["op"] == S["op"]:
            a.update(switch_to=actor)
            actor = "a"
        actions.append(a)
        pairs.append({"board_action_id":str(i),"native_action_id":key})
        abilities.append({"id": key, "character": actor, "action_type_id": item["op"], "variant": item.get("variant","")})
    return {"kind":"genshin-plan", "rotation_model":{"characters":source["team"], "actions":actions,
            "abilities":abilities}, "mechanics_model":{}, "manual_template":{"hits":[]},
            "extensions":{"whiteboard_handoff":{"board":source,"action_map":pairs,"schema_version":3,
                           "auxiliary_action_ids":[],"board_fingerprint":board_fingerprint(source)}}}


def hit(plan, at, *, order=9, cast=0, target="x", landed=True):
    hits = plan["manual_template"]["hits"]
    key = "h"+str(len(hits))
    hits.append({"id": key,"character": "a","t": at,"count": 1,"target_id": target})
    events = plan["mechanics_model"].setdefault("hit_events",[])
    events.append({"hit_id":key,"action_id":"n"+str(cast),"order":order,"application":{"landed":landed}})
    return {"pointer":f"/mechanics_model/hit_events/{len(events)-1}","target_id":target}


def link(i,*members,ids=("n0",)):
    return {"item":i,"space":"native","action_ids":list(ids),"members":list(members)}


def closed(n, space="board"):
    return {"left":"0","right":str(n),"space":space}


def test_whiteboard_intervals_pending_candidates_minimum_and_exact():
    p = board(E,{**A,"variant":"5A"},{**A,"variant":"1A"},S)
    sequence = [{**A,"stages":3},D,{**A,"stages":5},D,{**A,"stages":1}]
    assert reasons(p,*sequence,between=closed(3)) == [
        "missing_declaration","missing_declaration","matched","missing_declaration","matched"]
    assert reasons(p,*sequence,E,between={"space":"board","left":"0"})[-1] == "pending"
    assert reasons(p,{**A,"minimum":1},between=closed(3)) == ["minimum_met"]
    assert reasons(p,{**A,"minimum":3},between=closed(3)) == ["missing_declaration"]
    assert reasons(p,{**A,"stages":1},between=closed(3),exact=True) == ["matched","extra_declaration"]
    assert reasons(p,A) == ["ambiguous_binding"]
    assert reasons(board(E,Q),{**D,"optional":True},E,Q) == ["optional","matched","matched"]
    assert reasons(board(E,A,S),{**A,"stages":5},between=closed(2)) == ["possible_match"]
    for variant,reason in (("c6","possible_match"),("hold","missing_declaration"),("tap","matched")):
        assert reasons(board(Q,{**E,"variant":variant},S),{**E,"variant":"tap"},between=closed(2)) == [reason]
    assert reasons(board(E,A,S),A,A,between=closed(2)) == ["possible_match","possible_match"]
    assert reasons(board(Q,E),E,Q)[-1] == "sequence_conflict"
    p["actions"][1]["start"] = 0
    assert reasons(p,A) == ["order_unknown"]


def test_switch_direction_and_board_handoff_with_dependency_change():
    p = native(E,Q,S)
    b = p["extensions"]["whiteboard_handoff"]["board"]
    record = prepare_record(note(Q,between=closed(2),refs=["/actions/0","/actions/2"]),b)
    assert rows(p,record)[0][1]["reason"] == "matched"
    assert reasons(p,E,Q,S) == ["matched"]*3
    p["extensions"]["whiteboard_handoff"]["action_map"][2]["native_action_id"] = "n1"
    assert rows(p,record)[0][1]["reason"] == "binding_changed"
    b["actions"][0]["start"] = 0.1
    assert rows(b,record)[0][1]["reason"] == "binding_changed"
    p.pop("extensions")
    assert reasons(p,E,Q,S) == ["matched"]*3
    assert rows(p,record)[0][1]["reason"] == "binding_changed"


@pytest.mark.parametrize(("t","order","reason"),[
    (0.999999,None,"after_checked"),(1,0,"after_checked"),(1,1,"order_unknown"),
    (1,None,"order_unknown"),(1,2,"order_conflict"),(1.000001,None,"order_conflict"),
    (1.00000001,0,"unresolved_member")])
def test_after_only_uses_comparable_event_order(t,order,reason):
    p = native(A,D)
    hit(p,t,order=order)
    assert reasons(p,A,{**D,"after":"last_hit"})[-1] == reason
    assert reasons(p,A,{**D,"gap_us":1_000_000})[-1] == "gap_checked"


def test_targets_tail_misses_and_legacy_link_overlap():
    p = native(A,D)
    first = hit(p,0.8)
    dash = {**D,"after":"last_hit"}
    p["rotation_model"]["actions"][0]["occupation_end"] = 1
    hit(p,1.2,target="y")
    assert reasons(p,A,dash)[-1] == "target_unknown"
    assert reasons(p,A,dash,links=[link(0,first)])[-1] == "after_checked"
    assert reasons(p,A,dash,links=[link(0,{**first,"target_id":"y"})]) == ["unresolved_member"]
    p["manual_template"]["hits"][1]["target_id"] = "x"
    assert reasons(p,A,dash)[-1] == "unresolved_member"
    p["mechanics_model"]["hit_events"][0]["application"]["landed"] = False
    assert reasons(p,A,dash,links=[link(0,first)])[-1] == "declared_miss"
    p["rotation_model"]["action_hit_links"] = [{"hit_id":"h0","action_id":"n1"}]
    assert reasons(p,A,dash,links=[link(0,first)]) == ["unresolved_member"]


def test_template_expansion_partial_result_and_shared_members():
    p = native(A,D)
    p["manual_template"]["hits"].append({"id":"h","character":"a","target_id":"t"})
    p["mechanics_model"]["hit_patterns"] = [
        {"id":"m","prototype_hit_id":"h","action_id":"n0","offsets":[0.2,0.4,0.6],"orders":[1,2,3]}]
    members = [{"pointer":"/mechanics_model/hit_patterns/0","occurrence":i,"stage":i+1} for i in range(3)]
    dash = {**D,"after":"last_hit"}
    assert reasons(p,A,dash) == ["matched","after_checked"]
    record = prepare_record(note(A,dash),p)
    assert rows(p,record,result={"hits":[]})[-1][0] == "unknown"
    assert reasons(p,A,links=[link(0,{"pointer":members[0]["pointer"]})]) == ["unresolved_member"]
    first, second = {**A,"stages":2},{**A,"stages":1}
    links = [link(0,*members[:2]),link(1,{**members[-1],"stage":1})]
    assert reasons(p,first,second,links=links) == ["matched","matched"]
    links[1]["members"][0]["occurrence"] = 1
    assert reasons(p,first,second,links=links) == ["unresolved_member"]
    assert reasons(p,A,D,links=[link(0),link(1)]) == ["unresolved_group"]
    p = native(A,A)
    one = {**hit(p,0.3),"stage":1}
    two = {**hit(p,1.3,cast=1),"stage":2}
    assert reasons(p,first,links=[link(0,one,two,ids=("n0","n1"))]) == ["matched"]
    assert reasons(p,first,links=[link(0,one,{**two,"stage":3},ids=("n0","n1"))]) == ["unresolved_group"]


def test_partial_requires_two_current_findings_and_does_not_approve():
    p = board(E,A,S)
    c = {"condition":0,"item":0,"finding_ids":["issue","decision"],"disclosed":True}
    rec = prepare_record(note(Q,between=closed(2),concession=c),p,scope=DB)
    def fact(k):
        return prepare_record({"type":k,"id":k,"input_refs":["/actions/1"]},p,scope=DB)
    evidence = [fact("issue"),fact("decision")]
    assert rows(p,rec,notes=evidence,scope=DB)[0][1]["reason"] == "limited_scope"
    assert re.requirement_candidate(p,[rec,*evidence],scope=DB)["state"] == "partial"
    assert rows(p,rec,notes=evidence[:1],scope=DB)[0][1]["reason"] == "concession_unverified"
    assert rows(p,rec,notes=evidence,scope={**DB,"policy_fingerprint":"x"})[0][1]["reason"] == "binding_changed"
    assert re.requirement_candidate(p,[rec,{"id":"new","supersedes":["tail"]}],scope=DB) is None
    assert rec["disposition"] == "pending"


@pytest.mark.parametrize("changes",[
    {"through":True},{"v":2},{"unexpected":"ignored?"},{"items":[A]*33},{"items":[{**A,"optional":1}]},
    {"items":[{**A,"op":"action.unsupported"}]},
    {"items":[{**D,"after":"last_hit"}]},{"items":[{**A,"minimum":True}]},{"items":[A,{**D,"after":"last_hit","gap_us":5}]},
    {"links":[link(0,*[{"pointer":"/x"}]*257)]},{"exact":True},{"sources":[]},
    {"sources":[{"key":"a"*64,"lines":[1,2],"columns":[1,2]}]},
])
def test_malformed_scope_local_only_and_no_short_fact(changes):
    p = board(E,A,Q)
    n = note(A)
    n["expectation"]["action_scope"].update(changes)
    assert rows(p,n)[0][0] == "unknown"
    assert re.requirement_candidate(p,[n]) is None


def test_no_budget_truncation_and_no_use_of_names():
    p = board(*[A]*129)
    assert reasons(p,A) == ["range_too_large"]
    assert reasons(board({**A,"variant":"nickname_5A"}),{**A,"stages":5}) == ["possible_match"]
    p = board(E,A,Q)
    records = [prepare_record(note(D,key=str(i),between=closed(2)),p) for i in range(9)]
    assert re.requirement_candidate(p,records) is None


def read(worker, scope, **filters):
    resp = _inspect(worker,scope,"requirements",**filters)
    assert resp["ok"], resp
    reply = resp["data"]
    assert reply["writes"] is False and reply["result"]["data"]["acceptance_effect"] == "none"
    return reply,reply["result"]["data"]


def test_worker_board_notes_revision_pages_and_progress(worker, metadata, monkeypatch):  # noqa: F811
    scope = bind(worker)
    _edit(worker,scope,new_whiteboard())
    assert read(worker,scope)[1]["reason"] == "no_requirements"
    p = json.loads(PLAN.read_bytes())
    _edit(worker,scope,p,1)
    turns = {"user_turns":[user_turn(1,"核对这两项")],"user_turn_count":1}
    params = append(note(E,{**Q,"gap_us":100}),note(S,key="switch"),revision=2,expected_task_revision=0)
    written = call(worker,"candidate.assist",params,scope=scope,op="append")
    assert written["revision"] == 2 and written["task_revision"] == 1
    before = call(worker,"candidate.progress",turns,scope=scope)
    reply,page = read(worker,scope,limit=1)
    assert reply["task_revision"] == 1 and page["next_offset"] == 1 and page["checked"] == 1
    assert page["items"][0]["facts"]["reason"] == "gap_conflict"
    assert read(worker,scope,limit=1,offset=1)[1]["items"][0]["facts"]["requirement_id"] == "switch"
    _,page = read(worker,scope,requirement_id="tail",limit=1,offset=1)
    assert page["checked"] == 2 and page["items"][0]["facts"]["current_us"] == 1_000_000
    assert read(worker,scope,requirement_id="old")[1]["reason"] == "no_match"
    after = call(worker,"candidate.progress",{**turns,"pilot_topics":["requirements"]},scope=scope)
    short = after.pop("pilot_facts")["requirements"]
    assert short["task_revision"] == 1 and short["state"] == "conflict"
    assert after == before and "do not repeat" not in json.dumps(short)
    assert "pilot_facts" not in before
    assert not _inspect(worker,scope,"requirements",target_id="not-allowed")["ok"]
    assert not _inspect(worker,scope,"requirements",limit=9)["ok"]
    assert not _inspect(worker,scope,"requirements",requirement_id=False)["ok"]
    monkeypatch.setattr(re.task_records,"current",lambda *_: False)
    assert _inspect(worker,scope,"requirements")["error"]["code"] == "progress_changed"


def test_current_saved_read_uses_complete_runs_and_preserves_revision(tmp_path,accepted_source_database):
    if not accepted_source_database.is_file():
        pytest.skip("local release database not available")
    runtime = Worker(accepted_source_database,tmp_path/"state",immutable_database=True)
    try:
        scope = bind(runtime)
        with runtime.jobs.database_read_scope():
            plan = json.loads(reviewed_plan_path(accepted_source_database).read_bytes())
        saved = submit(runtime,scope,plan,0)
        run = saved["run_id"]
        assert saved["state"] == "settled" and saved["calculation_status"] == "complete"
        call(runtime,"candidate.assist",append(note(E,{**Q,"gap_us":100})),scope=scope,op="note")
        response,page = read(runtime,scope,run_id=run,requirement_id="tail")
        assert response["run_id"] == run and response["task_revision"] == 1
        assert response["result_fingerprint"] == saved["receipt"]["result_fingerprint"]
        assert page["items"][-1]["state"] == "observed"
        assert read(runtime,scope,requirement_id="tail")[1]["items"][-1]["state"] == "declared"
    finally:
        runtime.close()
