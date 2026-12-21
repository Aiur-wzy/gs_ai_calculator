"""Read only indexed character appendices, in the same database transaction."""
from __future__ import annotations

from genshin_app.equipment.files import fingerprint
from genshin_app.equipment.schema import PlanError
from genshin_app.public_appendix_query import APPENDIX_BODY_SCHEMA, read_appendix
from genshin_db.appendix_navigation import STATUSES, character_appendix_index
from genshin_db.equipment import MAX_PUBLIC_ID
from genshin_db.equipment_queries import borrow_read_connection, equipment_read_session
from genshin_db.validation import VERSION_LINES, QueryValidationError

from .protocol import WorkerError, fields, integer

CONTRACT = "dsh-character-appendices-v1"
BODY_FIELDS = APPENDIX_BODY_SCHEMA["properties"]
PAGE_SIZE = BODY_FIELDS["page_size"]["maximum"]
MAX_PAGE = BODY_FIELDS["page"]["maximum"]


def character_appendices_contract():
    return {
        "contract_id": CONTRACT,
        "request_schema": {
            "type": "object", "additionalProperties": False,
            "required": ["character_id", "version_line"],
            "properties": {
                "character_id": {"type": "integer", "minimum": 1, "maximum": MAX_PUBLIC_ID},
                "version_line": {"enum": list(VERSION_LINES)},
                "page": {**BODY_FIELDS["page"], "default": 1},
                "page_size": {**BODY_FIELDS["page_size"], "default": PAGE_SIZE},
            },
        },
        "scope": "一个角色及库内关联的技能、参数组、固有天赋、命座。含本版本线及通用附录，不含装备。",
        "selection": "先查索引，只读非空分类。逐条保留 approved 与 pending。按 next_request 读后续正文。",
        "execution_authority": "none",
    }


def _groups(index, issues):
    """Uncertain ownership and unqueryable labels cannot become body selectors."""
    for target in index["targets"]:
        if (not target["discovery_sources"]
                or index["db_character_id"] not in target["owner_scope"]["character_ids"]):
            # The native index already names the missing evidence in issues.
            continue
        for group in target["categories"]:
            if not group["body_query_supported"]:
                continue
            selection = {k: target[k] for k in ("target_type", "target_id", "version_line")}
            selection.update(status=group["status"], category=group["category"])
            category = group["category"]
            if (not isinstance(category, str) or len(category) > BODY_FIELDS["category"]["maxLength"]
                    or group["count"] > MAX_PAGE * PAGE_SIZE):
                issues.append({"code": "appendix_selector_out_of_range",
                               "target_type": target["target_type"], "target_id": target["target_id"],
                               "status": group["status"], "count": group["count"]})
                continue
            yield selection, group["count"], target["owner_scope"]


def _read_range(database, selection, count, owner, start, stop, issues):
    # Native appendix pages are local to a single status and category. Only
    # fetch the one or two pages intersecting the requested global window.
    for n in range(start // PAGE_SIZE, (stop - 1) // PAGE_SIZE + 1):
        request = {**selection, "page": n + 1, "page_size": PAGE_SIZE}
        try:
            body = read_appendix(database, request)
        except (PlanError, QueryValidationError) as exc:
            issues.append({"code": "appendix_body_unavailable", "reason": exc.reason, "request": request})
            continue
        offset = n * PAGE_SIZE
        if (body["total"] != count or body["owner_scope"] != owner
                or len(body["items"]) != min(PAGE_SIZE, count - offset)):
            issues.append({"code": "appendix_index_mismatch", "request": request})
            continue
        for item in body["items"][max(0, start - offset):stop - offset]:
            if not isinstance(item.get("content"), str) or not item["content"].strip():
                issues.append({"code": "appendix_content_missing", "id": item.get("id"), "request": request})
                continue
            yield {**item, "owner_scope": owner, "owner_publication": body.get("owner_publication", [])}


def read_character_appendices(database, request):
    fields(request, ("character_id", "version_line"), ("page", "page_size"))
    character = integer(request["character_id"], 1, MAX_PUBLIC_ID)
    line = request["version_line"]
    if line not in VERSION_LINES:
        raise WorkerError("invalid_request", "请指定 release 或 beta 版本线。")
    page = integer(request.get("page", 1), 1, MAX_PAGE)
    page_size = integer(request.get("page_size", PAGE_SIZE), 1, PAGE_SIZE)
    start = (page - 1) * page_size
    with equipment_read_session(database):
        # Same navigator as gs_get_character_appendix_index. It only counts
        # rows. Even a database-wide manual content hash would read all bodies.
        index = character_appendix_index(borrow_read_connection(database), character, line)
        issues = list(index["issues"])
        target_ids = {}
        for target in index["targets"]:
            target_ids.setdefault(target["target_type"], []).append(target["target_id"])
        queryable = 0
        items = []
        for selection, count, owner in _groups(index, issues):
            lo, hi = max(0, start - queryable), min(count, start + page_size - queryable)
            if lo < hi:
                items.extend(_read_range(database, selection, count, owner, lo, hi, issues))
            queryable += count
    if page > 1 and start >= queryable:
        raise WorkerError("invalid_request", "页码超出可读附录范围，请从第 1 页开始。")
    next_request = None
    if start + page_size < queryable:
        if page == MAX_PAGE:
            issues.append({"code": "appendix_pagination_limit", "retry_page_size": PAGE_SIZE})
        else:
            next_request = {"character_id": character, "version_line": line,
                            "page": page + 1, "page_size": page_size}
    total = sum(index["coverage"]["total_by_status"].values())
    status = "not_found" if index["status"] == "not_found" else "partial" if issues else "complete"
    return {
        "contract_id": CONTRACT, "schema_version": 1, "character_id": character,
        "character_name": index["character_name"], "version_line": line,
        "scope": {"target_ids": target_ids, "statuses": list(STATUSES), "includes_unversioned": True},
        "index_status": index["status"], "index_fingerprint": fingerprint(index),
        "status": status, "issues": issues, "execution_authority": "none",
        "coverage": {**index["coverage"], "queryable_bodies": queryable, "blocked_bodies": total - queryable},
        "total": total, "page": page, "page_size": page_size, "items": items,
        "content_fingerprint": fingerprint(items), "next_request": next_request,
        "reading": {"delivered_items": len(items), "understood": "not_asserted",
                    "all_bodies_in_reply": status == "complete" and len(items) == total,
                    "confirmed_empty": status == "complete" and total == 0,
                    "note": "仅覆盖所列角色关联目标及本版本线和通用附录。索引完整只表示枚举完成。"
                            "pending 尚待审核，正文没有执行权。按 next_request 继续读取，缺项见 issues。"},
    }
