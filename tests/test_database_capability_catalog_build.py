from contextlib import closing
import json
import sqlite3

import pytest

from genshin_db.capability_catalog_build import (
    CATALOG_META_KEY,
    CATALOG_REVIEW_META_KEY,
    _SOURCES,
    _binding,
    _changes,
    _discovered,
    _evidence_source,
    _fingerprint,
    publish_capability_catalog,
)

BASE = "1" * 40
TARGET = "2" * 40
SOURCE_FILES = {name: {"sha256": "a" * 64} for name in _SOURCES}


def _database(path, commit, *, desc="队员的普通反应转化为星扩散",
              desc_hash=7001, present=True, discovered=False):
    conn = sqlite3.connect(path)
    conn.executescript("""
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE raw_table (source_file TEXT PRIMARY KEY, data_json TEXT);
    """)
    conn.execute("INSERT INTO meta VALUES ('upstream_commit',?)", (commit,))
    characters = [{"id": 10, "skillDepotId": 20}]
    depots = [{"id": 20, "inherentProudSkillOpens": [{"proudSkillGroupId": 30}]}] if present else []
    skills = [{"proudSkillId": 31, "proudSkillGroupId": 30, "descTextMapHash": desc_hash,
               "openConfig": "StableUnlock", "proudSkillType": 2}]
    text = {str(desc_hash): desc}
    if discovered:
        characters.append({"id": 11, "skillDepotId": 21})
        depots.append({"id": 21, "inherentProudSkillOpens": [{"proudSkillGroupId": 32}]})
        skills.append({"proudSkillId": 33, "proudSkillGroupId": 32, "descTextMapHash": 7003})
        text["7003"] = "队员的反应转化为<color=#112233>星扩散</color>"
    for file, rows in zip(_SOURCES, (characters, depots, skills, text), strict=True):
        conn.execute("INSERT INTO raw_table VALUES (?,?)",
                     (file.rsplit("/", 1)[1].removesuffix(".json"), json.dumps(rows)))
    conn.commit()
    return conn


def _seed(conn):
    entry = {"character_id": 10, "required_skill_depot_id": 20,
             "display_name": "工程样例", "form_selection_required": False,
             "runtime_profile_id": "native.special-reactions.v1", "runtime_support_status": "supported",
             "capability_tags": ["native_reaction_qualification.stellar_swirl"],
             "evidence": {"proud_skill_id": 31, "proud_skill_group_id": 30, "desc_text_map_hash": "7001"}}
    entry["entry_fingerprint"] = _fingerprint(entry)
    catalog = {"schema_version": 1, "collection_id": "native.special-reaction-capabilities.v1",
               "revision": 8, "status": "reviewed", "version_line": "release", "source_upstream_commit": BASE,
               "source_target_version": "OSCBWin7.4.50",
               "source_files": {p: row["sha256"] for p, row in SOURCE_FILES.items()}, "entries": [entry]}
    catalog["content_hash"] = _fingerprint(catalog)
    with conn:
        conn.execute("INSERT INTO meta VALUES (?,?)", (CATALOG_META_KEY, json.dumps(catalog)))


@pytest.mark.parametrize("description,present,expected,status", [
    ("队员的普通反应转化为{LINK#N12}星扩散{/LINK}", True, "unchanged_qualification_evidence", "supported"),
    ("队员的普通反应转化为星超导", True, "target_qualification_evidence_changed", "pending"),
    ("队员的普通反应转化为星扩散", False, "target_binding_missing", "pending"),
])
def test_capability_catalog_comes_from_matching_source_evidence(tmp_path, description, present, expected, status):
    base = tmp_path / "base.db"
    with closing(_database(base, BASE)) as conn:
        _seed(conn)
    with closing(_database(tmp_path / "target.db", TARGET, desc=description,
                           desc_hash=7002, present=present, discovered=True)) as conn:
        result = publish_capability_catalog(conn, base, "OSCBWin7.4.51", SOURCE_FILES)
        entries = dict(conn.execute("SELECT key,value FROM meta"))
        review = json.loads(entries[CATALOG_REVIEW_META_KEY])
        catalog = json.loads(entries[CATALOG_META_KEY])
        assert result[status] == 1 and result["discoveries"] == 1
        assert review["rows"][0]["reason"] == expected
        assert review["discoveries"][0]["character_id"] == 11
        assert review["discoveries"][0]["status"] == "pending"
        assert catalog["revision"] == 9 and catalog["source_upstream_commit"] == TARGET
        assert catalog["content_hash"] == _fingerprint({k: v for k, v in catalog.items() if k != "content_hash"})
        assert len(catalog["entries"]) == 1
        row = catalog["entries"][0]
        assert row["runtime_support_status"] == status
        assert row["evidence"]["desc_text_map_hash"] == ("7002" if present else "7001")


def test_only_reviewed_quest_key_rename_preserves_enhanced_damage():
    revisions = dict(base_commit="770b88c8baccce9ff8923f5fbc95978671342232",
                     target_commit="4919a2dd6159828a24b9b9f82e60eac1fee29245")
    entry = {"runtime_profile_id": "native.direct-stellar.in-field.v1",
             "evidence": {"desc_text_map_hash": "7001"}}
    opening = {"unlockCondition": "SPECIAL_PROUD_SKILL_OPEN_CONDITION_TYPE_QUEST_FINISH",
               "proudSkillGroupId": 5851}
    before = {"description_hash": "7001", "opening": {**opening, "IPCOMNMKAGB": [1001]},
              "enhanced_claims": {"id:12": "星超导"}}
    after = {**before, "opening": {**opening, "JFOHJLGBKCJ": [1001]}}
    changed = "target_qualification_evidence_changed"
    assert _changes(before, after, entry, **revisions) is None
    assert _changes(before, after, entry, **{**revisions, "target_commit": "f" * 40}) == changed
    assert _changes(before, after, {**entry, "runtime_profile_id": "native.special-reactions.v1"},
                    **revisions) == changed
    assert _changes(before, {**after, "enhanced_claims": {}}, entry, **revisions) == changed
    for diff in ({"JFOHJLGBKCJ": [1002]}, {"unlockCondition": "other"}, {"proudSkillGroupId": 5852},
                 {"extra": True}, {"JFOHJLGBKCJ": []}, {"JFOHJLGBKCJ": [1001.0]}):
        candidate = {**after, "opening": {**after["opening"], **diff}}
        assert _changes(before, candidate, entry, **revisions) == changed
    assert before["opening"]["IPCOMNMKAGB"] == [1001]


def test_enhanced_damage_discovery_and_carry_forward_check_the_actual_burst(tmp_path):
    with closing(_database(tmp_path / "upgrade.db", BASE)) as conn:
        def put(table, data):
            conn.execute("INSERT OR REPLACE INTO raw_table VALUES (?, ?)", (table, json.dumps(data)))

        put("AvatarSkillDepotExcelConfigData", [{
            "id": 20, "energySkill": 42, "specialProudSkillOpens": [{"proudSkillGroupId": 30}],
        }])
        put("AvatarSkillExcelConfigData", [{"id": 42, "uniqueDescTextMapHash": 7002}])
        texts = {"7001": "处于极星辉域时，进入辉映·星超导状态。",
                 "7002": "额外造成一次视为{LINK#N10}星超导{/LINK}反应伤害的冰元素伤害。"}
        put("TextMap_MediumCHS", texts)
        source = _evidence_source(conn)
        candidate, = _discovered(source, set())
        assert candidate["kind"] == "enhanced_direct_damage" and candidate["status"] == "pending"
        assert candidate["phrases"] == ["星超导"]
        entry = {"character_id": 10, "required_skill_depot_id": 20, "form_selection_required": False,
                 "runtime_profile_id": "native.direct-stellar.in-field.v1",
                 "evidence": {"proud_skill_id": 31, "proud_skill_group_id": 30, "desc_text_map_hash": "7001"}}
        before = _binding(source, entry)
        assert before and _changes(before, before, entry) is None
        put("TextMap_MediumCHS", {**texts, "7002": "使星超导反应伤害提高50%。"})
        changed = _evidence_source(conn)
        assert _discovered(changed, set()) == []
        assert _changes(before, _binding(changed, entry), entry) == "target_binding_missing"
