"""Check the worker projection against real SQLite ownership and body readers."""
import hashlib
import json
import sqlite3

import pytest

from genshin_app.dsh_plugin_worker import character_appendices as api
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from genshin_app.dsh_plugin_worker.service import Worker
from genshin_app.equipment.files import fingerprint
from genshin_app.equipment.schema import PlanError
from genshin_db.equipment_queries import borrow_read_connection


@pytest.fixture
def database(tmp_path):
    path = tmp_path / "appendices.db"
    with sqlite3.connect(path) as conn:
        conn.executescript("""
            CREATE TABLE character(id INTEGER,name TEXT,skill_depot_id INTEGER,version_line TEXT);
            CREATE TABLE skill(id INTEGER,character_id INTEGER,proud_skill_group_id INTEGER,version_line TEXT);
            CREATE TABLE talent(id INTEGER,character_id INTEGER,version_line TEXT);
            CREATE TABLE skill_param(proud_skill_group_id INTEGER,version_line TEXT);
            CREATE TABLE extra_info(id INTEGER,info_type TEXT,content TEXT,version_line TEXT,
                source_id INTEGER,proud_skill_group_id INTEGER,target_type TEXT,target_id INTEGER);
            CREATE TABLE annotation(id INTEGER,target_type TEXT,target_id INTEGER,version_line TEXT,
                status TEXT,category TEXT,title TEXT,content TEXT);
            INSERT INTO character VALUES(1,'甲',11,'release'),(1,'测试甲',12,'beta'),
                (2,'乙',22,'release'),(3,'丙',33,'release');
            INSERT INTO skill VALUES(11,1,111,'release'),(11,1,111,'beta');
            INSERT INTO talent VALUES(12,1,'release');
            INSERT INTO extra_info VALUES
                (1,'sub_skill','共享','release',31,NULL,'character',1),
                (2,'sub_skill','共享','release',31,NULL,'character',2),
                (3,'inherent_skill','固有','release',NULL,41,'character',1);
            INSERT INTO annotation VALUES
                (1,'skill',11,'release','approved','duration','技能','原文甲'),
                (2,'skill',11,'beta','pending','duration','测试条目','原文乙'),
                (3,'skill',31,NULL,'pending','rules','共享附属技','原文丙'),
                (4,'inherent_skill',41,'release','pending','rules','固有','原文丁'),
                (5,'skill_param',111,'release','approved','stats','数值','原文戊'),
                (6,'talent',12,'release','approved','rules','命座','原文己'),
                (7,'character',1,'release','rejected','rules','拒绝','不应返回'),
                (8,'skill',999,'release','pending','rules','无关联','不应返回'),
                (9,'weapon',1,'release','approved','rules','武器','不应返回'),
                (10,'character',1,'release','draft','rules','草稿','不应返回');
        """)
    return path


def request(character_id=1, **options):
    return {"character_id": character_id, "version_line": "release", **options}


def test_emptiness_requires_an_existing_character_and_complete_index(database, monkeypatch):
    monkeypatch.setattr(api, "read_appendix", lambda *a: pytest.fail("Empty index requested a body"))
    empty = api.read_character_appendices(database, request(3))
    assert empty["status"] == "complete" and empty["reading"]["confirmed_empty"]
    assert empty["scope"]["target_ids"] == {"character": [3]}
    assert empty["coverage"]["total_by_status"] == {"approved": 0, "pending": 0}
    assert empty["next_request"] is None and empty["items"] == []
    absent = api.read_character_appendices(database, request(4))
    assert absent["status"] == "not_found" and not absent["reading"]["confirmed_empty"]
    assert absent["issues"] == [{"code": "character_not_found"}]
    with sqlite3.connect(database) as conn:
        conn.execute("DROP TABLE annotation")
    partial = api.read_character_appendices(database, request(3))
    assert partial["status"] == "partial" and not partial["reading"]["confirmed_empty"]
    assert partial["issues"] == [{"code": "appendix_dataset_unavailable"}]


def test_exact_ownership_status_line_and_complete_body_survive_one_read_snapshot(database, monkeypatch):
    before = hashlib.sha256(database.read_bytes()).hexdigest()
    index, read = api.character_appendix_index, api.read_appendix
    transactions = []

    def capture_index(connection, *args):
        assert connection.in_transaction
        transactions.append(connection.connection)
        return index(connection, *args)

    def capture_body(path, selector):
        assert borrow_read_connection(path).connection is transactions[-1]
        assert selector["category"] and selector["status"] in ("approved", "pending")
        return read(path, selector)

    monkeypatch.setattr(api, "character_appendix_index", capture_index)
    monkeypatch.setattr(api, "read_appendix", capture_body)
    result = api.read_character_appendices(database, request())
    assert result["reading"]["all_bodies_in_reply"] and result["next_request"] is None
    assert not result["reading"]["confirmed_empty"] and result["execution_authority"] == "none"
    assert result["coverage"]["total_by_status"] == {"approved": 3, "pending": 2}
    assert result["scope"]["target_ids"] == {
        "character": [1], "skill": [11, 31], "inherent_skill": [41], "skill_param": [41, 111], "talent": [12]}
    items = {row["id"]: row for row in result["items"]}
    assert set(items) == {1, 3, 4, 5, 6}
    assert items[3]["owner_scope"]["character_ids"] == [1, 2]
    assert items[3]["version_line"] is None and items[3]["content"] == "原文丙"
    assert items[1]["status"] == "approved" and items[3]["status"] == "pending"
    assert all(row["annotation_authority"] == row["status"] and row["execution_authority"] == "none"
               for row in result["items"])
    assert result["content_fingerprint"] == fingerprint(result["items"])
    assert "不应返回" not in json.dumps(result, ensure_ascii=False)
    beta = api.read_character_appendices(database, request(version_line="beta"))
    assert beta["character_name"] == "测试甲" and [row["id"] for row in beta["items"]] == [2]
    assert result["index_fingerprint"] != beta["index_fingerprint"]
    assert hashlib.sha256(database.read_bytes()).hexdigest() == before


def test_pagination_uses_index_counts_across_categories_and_internal_pages(database, monkeypatch):
    long_body = '正文💠"\n' * 1500
    with sqlite3.connect(database) as conn:
        conn.executemany("INSERT INTO annotation VALUES(?,'character',1,'release','approved','facts','正文',?)",
                         [(i, long_body + str(i)) for i in range(100, 113)])
    read = api.read_appendix
    calls = []

    def capture(path, selector):
        calls.append(selector)
        return read(path, selector)

    monkeypatch.setattr(api, "read_appendix", capture)
    cursor = request(page_size=4)
    seen = []
    fingerprints = set()
    while cursor is not None:
        result = api.read_character_appendices(database, cursor)
        if result["page"] == 1:
            assert len(calls) == 1 and calls[0]["category"] == "facts"
        fingerprints.add(result["index_fingerprint"])
        assert result["status"] == "complete" and result["total"] == 18
        assert not result["reading"]["all_bodies_in_reply"]
        assert len(result["items"]) <= 4
        for item in result["items"]:
            seen.append(item["id"])
            if item["id"] >= 100:
                assert item["content"] == long_body + str(item["id"])
        cursor = result["next_request"]
    assert len(fingerprints) == 1 and len(seen) == 18
    assert seen[:13] == list(range(100, 113)) and set(seen[13:]) == {1, 3, 4, 5, 6}
    assert any(call["page"] == 2 for call in calls)


def test_unreadable_category_or_unproven_target_never_becomes_an_empty_success(database, monkeypatch):
    with sqlite3.connect(database) as conn:
        conn.execute("INSERT INTO annotation VALUES(91,'character',3,'release','pending',NULL,'','无分类')")
        conn.execute("INSERT INTO extra_info VALUES(4,'inherent_skill','参数组 71','release',NULL,NULL,'character',3)")
        conn.execute("INSERT INTO annotation VALUES(92,'inherent_skill',71,'release','approved','test','','无归属证明')")
    monkeypatch.setattr(api, "read_appendix", lambda *a: pytest.fail("Unverified target requested"))
    result = api.read_character_appendices(database, request(3))
    assert result["status"] == "partial" and result["items"] == []
    assert not result["reading"]["confirmed_empty"]
    assert result["total"] == result["coverage"]["blocked_bodies"] == 2
    assert {"target_owner_unresolved", "appendix_category_not_queryable"} <= {
        issue["code"] for issue in result["issues"]}


@pytest.mark.parametrize("failure,reason", [
    ("owner", "appendix_index_mismatch"), ("count", "appendix_index_mismatch"),
    ("absent", "appendix_content_missing"), ("exception", "appendix_body_unavailable")])
def test_per_body_failure_is_visible_and_does_not_discard_other_categories(database, monkeypatch, failure, reason):
    read = api.read_appendix

    def changed(path, selector):
        body = read(path, selector)
        if selector["target_id"] == 11:
            if failure == "owner":
                body["owner_scope"]["character_ids"] = [999]
            elif failure == "count":
                body["total"] += 1
            elif failure == "absent":
                body["items"][0]["content"] = None
            else:
                raise PlanError("private detail", "agent_appendix_scope_invalid")
        return body

    monkeypatch.setattr(api, "read_appendix", changed)
    result = api.read_character_appendices(database, request())
    assert result["index_status"] == "complete" and result["status"] == "partial"
    assert result["issues"][0]["code"] == reason and "private detail" not in repr(result)
    assert {item["id"] for item in result["items"]} == {3, 4, 5, 6}
    assert not result["reading"]["all_bodies_in_reply"]


@pytest.mark.parametrize("invalid", [
    {}, request(True), request(0), request(2**53), request("1"), request(version_line="invalid"),
    request(page=0), request(page=2), request(page_size=11), request(page_size=True), request(status="draft")])
def test_request_schema_is_strict(database, invalid):
    with pytest.raises(WorkerError) as error:
        api.read_character_appendices(database, invalid)
    assert error.value.code == "invalid_request"


def test_worker_feature_contract_and_dispatch_are_bound_to_database(database, tmp_path):
    for path in (database, None):
        worker = Worker(path, tmp_path / ("active" if path else "history"), immutable_database=True)
        try:
            hello = worker.call("runtime.hello", {}, None, None)
            assert ("data.character_appendices.v1" in hello["features"]) == bool(path)
            assert ("candidate.fill.events.v1" in hello["features"]) == bool(path)
            scope = worker.call("domain.bind", {"session_id": "test"}, None, None)["scope_id"]
            query = {"view": "character_appendices", "request": request()}
            response = worker.dispatch({"protocol": 1, "request_id": "test", "method": "data.query",
                                        "scope_id": scope, "params": query})
            if path is None:
                assert response["error"]["code"] == "database_required"
                continue
            assert response["ok"] and response["data"]["total"] == 5
            caps = worker.call("data.query", {"view": "capabilities"}, scope, None)
            assert "character_appendices" in caps["views"]
            assert caps["character_appendices"]["contract_id"] == response["data"]["contract_id"]
        finally:
            worker.close()
