"""Check the examples actually handed to the model against the working calculation engine."""
import json
import subprocess
from pathlib import Path

from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import bind, call, req, wait_for

ROOT = Path(__file__).resolve().parents[1]


def test_live_assistant_guide_uses_real_methods(worker):
    scope = bind(worker)
    hello = call(worker, "runtime.hello", {"required_methods": ["candidate.arrange", "candidate.fill"]})
    script = ("import {candidateGuide} from './plugins/dsh-genshin/host/guide.mjs'; "
              "console.log(JSON.stringify(candidateGuide(JSON.parse(process.argv[1]))))")
    guide = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", script, json.dumps(hello)], cwd=ROOT))
    selection = call(worker, "data.query", {"view": "characters", "page_size": 50}, scope=scope)
    sample = next(row["id"] for row in selection["items"] if row["element"] == "水")
    guide["arrange"]["request"]["team"][0]["db_character_id"] = sample
    for index, name in enumerate(("start", "arrange", "prepare", "fill"), 1):
        args = guide[name]
        method = "candidate.change"
        if name in ("arrange", "fill"):
            method = "candidate." + args.pop("action")
        reply = call(worker, method, args, scope=scope, op="step-" + name)
        assert reply["revision"] == index
    assert not reply["gaps"]
    checked = call(worker, "candidate.preflight", {}, scope=scope)
    run = call(worker, "run.submit", {"expected_revision": checked["revision"],
                                      "input_sha256": checked["input_sha256"]}, scope=scope, op="submit")
    finished = wait_for(worker, scope, run["run_id"])
    assert finished["state"] == "settled", finished.get("error")
    assert finished["calculation_status"] == "complete"
    status = call(worker, "candidate.progress", scope=scope)
    assert status["execution"]["hit_count"] == 2
    assert status["run"]["can_accept"]
    assert status["execution"]["report_end"] == 24


def test_search_covers_equipment_and_qualification_cannot_grant_a_tag(worker):
    scope = bind(worker)
    for kind, name, key in (("weapon", "剑", "weapons"), ("artifact_set", "者", "artifact_sets")):
        first = call(worker, "data.query", {"view": "catalog", "request": {
            "kind": kind, "query": name, "page_size": 10}}, scope=scope)
        short = call(worker, "data.query", {"view": "search", "q": name}, scope=scope)
        assert short[key] == first["items"] and short[key]
        assert short[key + "_total"] == first["total"]
        assert all("publication" in row for row in short[key])
        assert {"skills", "characters", "talents"} <= short.keys()

    check = {"view": "qualification"}
    whole = call(worker, "data.query", check, scope=scope)
    first = whole["entries"][0]
    ids = [first["character_id"], 1]
    subset = call(worker, "data.query", {**check, "request": {"character_ids": ids}}, scope=scope)
    assert subset["entries"] == [r for r in whole["entries"] if r["character_id"] in ids]
    assert subset["not_listed"] == [1]
    assert subset["fingerprint"] == whole["fingerprint"]
    assert not any("native_reaction_qualification." in tag for row in whole["entries"]
                   for tag in row["capability_tags"] if tag.startswith("native_direct_damage."))
    for bad in ({"character_ids": []}, {"character_ids": [True]}, {"character_ids": ["client-alias"]},
                {"provider_ids": ["a"]}, {"character_ids": ids, "approved": True}):
        response = worker.dispatch(req("data.query", {**check, "request": bad}, scope=scope))
        assert response["error"]["code"] == "invalid_request"
    bad = worker.dispatch(req("data.query", {"view": "catalog", "request": {"q": "剑"}}, scope=scope))
    assert "kind" in bad["error"]["message"]
