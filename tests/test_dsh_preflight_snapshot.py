"""A party lookup may reuse raw definitions only inside one read snapshot."""

from collections import Counter

import pytest

from genshin_db import runtime_queries
from genshin_db.equipment_queries import equipment_read_session, immutable_database_scope
from genshin_db.queries import get_character_detail


def test_team_navigation_decodes_shared_sources_once_per_snapshot(accepted_source_database, monkeypatch):
    if not accepted_source_database.is_file():
        pytest.skip("local release database not available")
    decoded = Counter()
    original = runtime_queries.decode_source

    def observe(row):
        decoded[row["source_path"]] += 1
        return original(row)

    monkeypatch.setattr(runtime_queries, "decode_source", observe)

    def read_party():
        with immutable_database_scope(accepted_source_database), equipment_read_session(accepted_source_database):
            return [
                get_character_detail(accepted_source_database, actor, sections=["depot_navigation"])
                for actor in (10000016, 10000002)
            ]

    first = read_party()
    assert all(item["depot_navigation"]["state"] == "ready" for item in first)
    assert any(key.endswith("ProudSkillExcelConfigData.json") for key in decoded)
    assert set(decoded.values()) == {1}, decoded
    assert read_party() == first
    assert set(decoded.values()) == {2}, decoded
