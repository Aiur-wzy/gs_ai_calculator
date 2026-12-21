"""A draft can display database notices without creating a pending decision."""
import sqlite3
from contextlib import closing
from copy import deepcopy

import pytest

from genshin_app.dsh_plugin_worker.publication_review import publication_review
from genshin_db.publication_evidence import ENTITY_TYPES, SCHEMA


@pytest.fixture
def catalog(tmp_path):
    path = tmp_path / "test.db"
    with closing(sqlite3.connect(path)) as db, db:
        db.execute(SCHEMA)
        for kind in ENTITY_TYPES:
            db.execute(f"CREATE TABLE {kind} (id INTEGER, name TEXT, version_line TEXT)")
            db.executemany(f"INSERT INTO {kind} VALUES(1, ?, ?)", [(kind+"1", "release"), (kind+"2", "beta")])
        for kind, line, status in (("character", "release", "released"), ("character", "beta", "unreleased"),
                                   ("weapon", "release", "conflicting")):
            db.execute("INSERT INTO entity_publication VALUES (?, 1, ?, ?, '', '', '', '[]')", (kind, line, status))
    return path


def test_status_checks_real_identities_and_both_lines_without_authorizing(catalog):
    plan = {"kind": "genshin-plan", "manual_template": {"characters": [{"id": "x"}, {"id": "y"}]},
            "equipment_inputs": {"x": {"character_ref": {"db_character_id": 1, "version_line": "release"},
                                       "weapon": {"weapon_id": 1, "name": "invented"}, "artifact_sets": [{"set_id": 1}]},
                                 "y": {"character_ref": {"db_character_id": 1, "version_line": "beta"}},
                                 "unselected": {"weapon": {"weapon_id": 999}}}}
    original = deepcopy(plan)
    raw = catalog.read_bytes()
    result = publication_review(plan, catalog)
    assert plan == original and raw == catalog.read_bytes()
    assert result["notice_count"] == 3 and result["unresolved"] == 0 and result["status"] == "checked"
    assert result["acceptance_effect"] == "none" and "ticket" not in result
    assert {e["name"]: e["entity_status"] for e in result["entities"]} == {
        "character1": "released", "weapon1": "conflicting", "artifact_set1": "unknown", "character2": "unreleased"}
    assert all("response" not in e for e in result["entities"])


def test_board_deduplicates_and_does_not_claim_manual_or_temporary_actors(catalog):
    board = {"kind": "genshin-whiteboard", "version_line": "release", "team": [
        {"db_character_id": 1, "artifact_sets": [{"set_id": 1}]},
        {"db_character_id": None, "name": "character1", "artifact_sets": [{"set_id": 1}]},
        {"db_character_id": 1, "character_ref": {"kind": "provisional"}}]}
    result = publication_review(board, catalog)
    assert result["unresolved"] == 2 and result["status"] == "partial" and result["notice_count"] == 1
    assert [e["type"] for e in result["entities"]] == ["character", "artifact_set"]
    assert publication_review({**board, "team": []}, catalog) is None
    assert publication_review(None, catalog) is None


@pytest.mark.parametrize("change", [{"db_character_id": True}, {"db_character_id": 999},
                                    {"character_ref": {"kind": "database", "database_id": 1,
                                                       "entity_type": "character", "version_line": "beta"}}])
def test_unverified_data_is_never_declared_checked(catalog, change):
    plan = {"kind": "genshin-whiteboard", "team": [{"db_character_id": 1, **change}]}
    result = publication_review(plan, catalog)
    assert result["status"] == "unavailable" and result["unresolved"] == 1 and not result["entities"]


def test_stale_identity_does_not_hide_a_known_notice_on_the_same_line(catalog):
    plan = {"kind": "genshin-whiteboard", "version_line": "beta",
            "team": [{"db_character_id": 1}, {"db_character_id": 2}]}
    result = publication_review(plan, catalog)
    assert result["notice_count"] == result["unresolved"] == 1
    assert result["status"] == "partial" and result["entities"][0]["entity_status"] == "unreleased"
