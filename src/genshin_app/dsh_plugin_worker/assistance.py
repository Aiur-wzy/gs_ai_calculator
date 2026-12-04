"""Use App business operations against a captured input, never against the desktop conversation."""
from __future__ import annotations

import json
from .domain_state import projected, stage, workspace

from genshin_app.equipment.files import json_bytes

from .query_pages import ConcurrentQuery, QueryPages
from .jobs import digest, input_bytes
from .protocol import WorkerError, fields, identifier, integer


READ = frozenset("""
gs_hash_input gs_search_catalog gs_query_context gs_query_runtime gs_get_character_appendix_index
gs_list_appendix_categories gs_query_appendix gs_character_panel_basis gs_weapon_stats gs_reference_panel
gs_preview_attribute_recovery gs_validate_topology gs_validate_execution_bindings
gs_validate_agent_materialization gs_read_context
""".split())
EDIT = frozenset("""
gs_verify_public_data_lookup gs_attest_database_missing gs_request_public_data_patch_approval gs_record_finding
 gs_patch_whiteboard gs_add_character gs_patch_candidate gs_assemble_attack gs_assemble_periodic
gs_refresh_data_refs gs_adopt_attributes
""".split())


def assist(jobs, owner, params, operation):
    # Resolve simultaneous allocation of query-N by replaying against the new
    # private pages, without holding a database write lock while fetching data.
    for attempt in range(3):
        try:
            return _assist(jobs, owner, params, operation)
        except ConcurrentQuery:
            if attempt == 2:
                raise


def _desktop_hint(resource):
    if resource in {"calculation_attempt", "diagnostic_error"}:
        return ("插件按每次计算保存记录。用 gs_run 的 list 找到编号，再用 get 查看当时的状态、输入摘要和错误。"
                "新版的失败字段见 error.details.issues。旧记录可能只保存原因。先比对输入，勿将旧错误当作当前结论。")
    if resource in {"calculated", "report", "default_assistance"} or resource.startswith("review-"):
        return "用 gs_run 的 list 找到计算记录，再用 get 查状态，成功后用 gs_review_result 查逐击结果，或传 request.resource 为 report、calculated、default_assistance 分页读原记录。"
    if resource in {"candidate_board", "original_board"}:
        return "这两个入口只用于白板。当前方案内容可用 gs_candidate 的 read 查看。"
    if resource == "publication_usage":
        return "用 gs_query_data 的 publication 核对资料，需用户确认时使用 publication_request。"
    if resource.startswith(("query-", "source-notebook:")):
        return "请在同一文档和当前修订中重新查询，用返回的资料编号翻页。替换输入后原编号可能失效。"
    return "用 gs_candidate 的 summary 查看当前输入和最近运行，或用 assist、空 request 查看可用操作。"


def _session_arguments(name, args, expected, local):
    """Translate only the documented edit guards, never a stored plan or its proof."""
    def translate(values):
        given = values.get("expected_revision", expected)
        if type(given) is not int or given != expected:
            raise WorkerError("stale_revision", "请先读取当前候选。外层和编排请求都使用同一个候选修订号。",
                              details={"current_revision": expected})
        return {**values, "expected_revision": local}

    result = translate(args)
    if name == "gs_validate_agent_materialization":
        author = args.get("request")
        if isinstance(author, dict) and "expected_revision" in author:
            result["request"] = translate(author)
    return result


def _author_reply(response, expected):
    # The public candidate, the temporary App session and the input file
    # have independent revision counters. Only the first guards plugin edits.
    data = response.get("data")
    if response.get("code") or not isinstance(data, dict) or "candidate_revision" not in data:
        return response
    public = {**data, "candidate_revision": expected}
    edit = data.get("edit_request")
    if isinstance(edit, dict):
        public["edit_request"] = {**edit, "expected_revision": expected}
    return {**response, "data": public}


def _assist(jobs, owner, params, operation):
    from genshin_app.agent_chat.tools import call_tool, definitions_for_session

    fields(params, ("expected_revision", "request"), ("preview",))
    expected = integer(params["expected_revision"], 1, 2**53 - 1)
    request = params["request"]
    fields(request, optional=("name", "arguments", "describe"))
    name = request.get("name")
    preview = params.get("preview", False)
    if type(preview) is not bool:
        raise ValueError("preview")
    write = name in EDIT and not preview and not request.get("describe")
    intent = "assist/" + digest(json_bytes(params))
    if write:
        operation = identifier(operation)
        with jobs.connection() as db:
            previous = db.execute("SELECT sha,response FROM edits WHERE owner=? AND operation=?",
                                  (owner, operation)).fetchone()
        if previous:
            if previous["sha"] != intent:
                raise WorkerError("operation_conflict", "同一操作编号已用于另一项修改。")
            return json.loads(previous["response"])
    source = jobs.candidate(owner)
    if source["revision"] != expected or source["plan"] is None:
        raise WorkerError("stale_revision", "请读取当前修订后再操作。", details={"current_revision": source["revision"]})
    document = source["plan"]
    with jobs.database_read_scope(), workspace(jobs, owner, expected, document) as session:
        specs = {s["name"]: s for s in definitions_for_session(session) if s["name"] in READ | EDIT}
        result = {"revision": expected, "input_sha256": source["input_sha256"], "writes": False}
        if name is None:
            return {**result, "actions": [{"name": key, "edits_input": key in EDIT} for key in sorted(specs)]}
        if name not in specs:
            raise WorkerError("unsupported_assistance", "请省略 name 查询当前文档可用的业务操作。")
        if name == "gs_validate_agent_materialization":
            result["desktop_hint"] = (
                "请求中的 expected_revision 都填当前候选修订号，见最外层 revision。"
                "input_identity 描述原文件。拿到 edit_request 后，可用其中的 operations 预览或修改候选。"
            )
        if request.get("describe"):
            return {**result, "definition": specs[name]}
        args = request.get("arguments", {})
        if not isinstance(args, dict):
            raise ValueError("arguments")
        if "expected_revision" in specs[name]["inputSchema"].get("properties", {}):
            args = _session_arguments(name, args, expected, session.revision)
        pages = QueryPages(jobs, owner, expected, session)
        response = call_tool(session, name, args)
        if name == "gs_validate_agent_materialization" and "request" in args:
            response = _author_reply(response, expected)
        result["operation"] = response
        if response.get("code"):
            if name == "gs_read_context" and isinstance(args.get("resource"), str):
                result["desktop_hint"] = _desktop_hint(args["resource"])
            return result
        if name not in EDIT:
            pages.retain(session)
            return result
        updated = projected(session)
        result["changed_roots"] = sorted(k for k in document.keys() | updated.keys() if document.get(k) != updated.get(k))
        if not write:
            return result
        raw = input_bytes(updated)
        staged = stage(session)
    # The expensive operation did not hold the writer lock. Publish only if
    # the user has not changed the source, using the ordinary edit journal.
    return jobs._commit(owner, operation, expected, intent, lambda *_: raw,
                        extra={"operation": response, "changed_roots": result["changed_roots"], "writes": True}, staged=staged,
                        query_guard=pages.guard)
