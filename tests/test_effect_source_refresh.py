"""The offline remapper distinguishes new numeric values from new behavior."""
import copy
import json

import pytest

from genshin_db.runtime_catalog import fingerprint
from genshin_runtime.equipment_effect_snapshots import COMMIT
from genshin_runtime.normalization import for_commit
from scripts import refresh_equipment_effect_profiles as artifacts
from scripts.refresh_character_effect_profiles import compare_parameters
from scripts import refresh_reviewed_effect_sources as combined


def source():
    def item(kind, field, value):
        return {"source_path":kind + ".json","source_sha256":"a"*64,"json_pointer":"/0",field:value}
    return {"source":{"affix_id":2150071,"affix_group_id":215007,"source_level":1,"version_line":"release",
                      "upstream_commit":COMMIT},"abilities":[item("ability","payload",{"condition":"burst"})],
            "reference_closed":True,"talent":item("talent","operations",[{"scope":"team"}]),
            "affix":item("affix","record",{"affixId":2150071,"paramList":[.2,12]}),
            "param_list":[.2,12],"normalization":for_commit(COMMIT).receipt(COMMIT)}


def test_refresh_rereads_numeric_values_but_refuses_a_changed_target_or_passive(monkeypatch):
    old = source()
    recipe = {"nodes":{kind:artifacts.origin(node,node[field]) for kind,(node,field) in artifacts.nodes(old).items()}}
    monkeypatch.setattr(artifacts.profiles,"_recipes",lambda commit:{"burst_team_attack":recipe})
    current = copy.deepcopy(old)
    current["param_list"] = current["affix"]["record"]["paramList"] = [.3,13]
    current["affix"].update(source_sha256="b"*64, json_pointer="/1")
    actual = artifacts.compare_source("burst_team_attack",old,current)
    assert actual["nodes"]["affix"]["node_sha256"] == fingerprint(current["affix"]["record"])
    assert actual["nodes"]["affix"] != recipe["nodes"]["affix"]
    current["talent"]["operations"][0]["scope"] = "self"
    with pytest.raises(ValueError,match="触发"):
        artifacts.compare_source("burst_team_attack",old,current)
    current["source"]["affix_id"] += 1
    with pytest.raises(ValueError,match="身份"):
        artifacts.compare_source("burst_team_attack",old,current)


def test_quill_only_transfers_numbers_in_known_parameter_slots():
    old = {"level":10,"group":6332,"paramList":[.3,5]}
    compare_parameters(old,{**old,"paramList":[.32,6]})
    for new in ({**old,"level":11},{**old,"paramList":[True,6]},{**old,"paramList":[.32]}):
        with pytest.raises(ValueError):
            compare_parameters(old,new)


def test_staging_preserves_other_verified_groups_when_one_is_unavailable(tmp_path, monkeypatch):
    def project(filename, rows):
        def refresh(baseline, candidate, folder):
            folder.mkdir(parents=True,exist_ok=True)
            accepted = {key:row for key,row in rows.items() if row["status"] == "verified"}
            (folder/filename).write_text(json.dumps(accepted),encoding="utf-8")
            return rows
        return refresh

    monkeypatch.setattr(combined,"get_runtime_status",lambda path:{"snapshot_id":path.name})
    monkeypatch.setattr(combined.equipment,"refresh",project("equipment.json",{"team":{"status":"pending"}}))
    monkeypatch.setattr(combined.characters,"refresh",project("characters.json",{"quill":{"status":"verified"}}))
    args = (tmp_path/"old", tmp_path/"new", tmp_path/"generated")
    folder, pending = combined.generate(*args)
    assert pending==["equipment.team"]
    assert json.loads((folder/"equipment.json").read_bytes()) == {}
    assert "quill" in json.loads((folder/"characters.json").read_bytes())
    assert combined.generate(*args) == (folder,pending)


def test_all_unsupported_artifacts_still_yield_individual_diagnostics(tmp_path,monkeypatch):
    monkeypatch.setattr(artifacts,"get_runtime_status",lambda path:{"upstream_commit":COMMIT})
    monkeypatch.setattr(artifacts,"read_sources",lambda path:{name:"来源节点缺失" for name in artifacts.profiles.AFFIX_IDS})
    report = artifacts.refresh(tmp_path/"old",tmp_path/"new",tmp_path/"out")
    assert set(report)==set(artifacts.profiles.AFFIX_IDS)
    assert all(row["status"]=="pending" and "来源节点缺失" in row["reason"] for row in report.values())
