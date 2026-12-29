"""Use App business operations against a captured input, never against the desktop conversation."""
from __future__ import annotations

from dataclasses import dataclass

from genshin_app.equipment.files import json_bytes

from . import task_records
from .authoring import validate_write_arguments
from .domain_state import projected, stage, workspace
from .handoff_notes import refresh_session_enemy_note
from .jobs import digest, input_bytes
from .protocol import ArgumentError, WorkerError, fields, identifier, integer
from .query_pages import ConcurrentQuery, QueryPages

READ = frozenset({
    "gs_hash_input", "gs_search_catalog", "gs_query_context", "gs_query_runtime", "gs_get_character_appendix_index",
    "gs_list_appendix_categories", "gs_query_appendix", "gs_character_panel_basis", "gs_weapon_stats",
    "gs_reference_panel", "gs_preview_attribute_recovery", "gs_validate_topology", "gs_validate_execution_bindings",
    "gs_validate_agent_materialization", "gs_read_context",
})
EDIT = frozenset({
    "gs_verify_public_data_lookup", "gs_attest_database_missing", "gs_request_public_data_patch_approval",
    "gs_record_finding", "gs_patch_whiteboard", "gs_add_character", "gs_patch_candidate", "gs_assemble_attack",
    "gs_assemble_periodic", "gs_refresh_data_refs", "gs_adopt_attributes",
})


@dataclass(frozen=True)
class _HashAccess:
    """Artifact permission context for hashing caller JSON, without importing an invalid draft."""
    revision: int
    board: bool
    workflow = "artifact"

    def _is_board(self):
        return self.board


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
            raise ArgumentError("stale_revision", "请先读取当前候选。外层和编排请求都使用同一个候选修订号。",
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


def _edit_revision(data, revision):
    # The App session is temporary. Expose the same optimistic edit guard as
    # the outer receipt without rewriting a native file or task revision.
    if not isinstance(data, dict) or "revision" not in data:
        return
    data["revision"] = revision
    current = data.get("current_input")
    if isinstance(current, dict) and "candidate_revision" in current:
        current["candidate_revision"] = revision


def _assist_arguments(params):
    fields(params, ("expected_revision", "request"), ("preview", "expected_task_revision"))
    expected = integer(params["expected_revision"], 1, 2**53 - 1)
    request = params["request"]
    fields(request, optional=("name", "arguments", "describe"))
    name = request.get("name")
    if (name is not None and not isinstance(name, str)) or type(request.get("describe", False)) is not bool:
        raise ArgumentError("invalid_request", "name 须为操作名，describe 须为布尔值。")
    if "expected_task_revision" in params and name != "gs_record_finding":
        raise ArgumentError("invalid_request", "只有 gs_record_finding 使用 expected_task_revision。")
    args = request.get("arguments", {})
    if not isinstance(args, dict):
        raise ArgumentError("invalid_request", "arguments 须为对象。")
    preview = params.get("preview", False)
    if type(preview) is not bool or type(args.get("preview", False)) is not bool:
        raise ArgumentError("invalid_request", "两层 preview 都须为布尔值。")
    # A preview at either boundary vetoes publication and never consumes an
    # edit ID. Patches also have an App preview, other edits use the scratch
    # session and discard it. Never let an outer false cancel an inner true.
    return expected, request, name, args, preview or args.get("preview", False)


def _assist(jobs, owner, params, operation):
    from genshin_app.agent_chat.tools import call_tool, definitions_for_session

    expected, request, name, args, preview = validate_write_arguments(_assist_arguments, params)
    record = name == "gs_record_finding"
    write = name in EDIT and not preview and not request.get("describe")
    intent = "assist/" + digest(json_bytes(params))
    if write:
        operation = validate_write_arguments(identifier, operation)
        previous = jobs.replay_edit(owner, operation, intent)
        if previous is not None:
            return previous
    source = jobs.candidate(owner)
    if source["revision"] != expected or source["plan"] is None:
        raise WorkerError("stale_revision", "请读取当前修订后再操作。", retry="refresh_then_resubmit",
                          details={"current_revision": source["revision"], "writes": False})
    document = source["plan"]
    # A missing required hash can make the document impossible to import.
    # This pure read still uses the App's tool gate and any existing checkpoint.
    pure_hash = name == "gs_hash_input"
    with jobs.database_read_scope(), workspace(jobs, owner, expected, document, create=not pure_hash) as session:
        if pure_hash and session is None:
            session = _HashAccess(expected, document.get("kind") == "genshin-whiteboard")
        specs = {s["name"]: s for s in definitions_for_session(session) if s["name"] in READ | EDIT}
        result = {"revision": expected, "input_sha256": source["input_sha256"], "writes": False}
        if name is None:
            return {**result, "actions": [{"name": key, "edits_input": key in EDIT and key != "gs_record_finding",
                                           "writes_task": key == "gs_record_finding"} for key in sorted(specs)]}
        if name not in specs:
            raise WorkerError("unsupported_assistance", "请省略 name 查询当前文档可用的业务操作。", details={"writes": False})
        if name == "gs_validate_agent_materialization":
            result["desktop_hint"] = "请求中的 expected_revision 都填最外层 revision。input_identity 描述原文件。"
            if "gs_patch_candidate" in specs:
                result["desktop_hint"] += (
                    "若有 edit_request，可在 assist 中作为 gs_patch_candidate 的完整 arguments，先传顶层 preview=true。"
                    "若回执分页，用 reply_page 读取 /operation/data/edit_request，不要提交截断的内容。"
                )
            elif document.get("kind") == "genshin-whiteboard":
                result["desktop_hint"] += "当前白板可查 catalog。原生配方须先用 prepare 转换，再用返回的修订号。"
        if request.get("describe"):
            return {**result, "definition": specs[name]}
        if pure_hash:
            return {**result, "operation": call_tool(session, name, args)}
        if preview and name in EDIT:
            result["edit_status"] = "preview"
            if "preview" in specs[name]["inputSchema"].get("properties", {}):
                args = {**args, "preview": True}
            elif args.get("preview") is True:
                args = {k: v for k, v in args.items() if k != "preview"}
        if "expected_revision" in specs[name]["inputSchema"].get("properties", {}):
            args = validate_write_arguments(_session_arguments, name, args, expected, session.revision)
        if (name == "gs_validate_agent_materialization" and "request" in args
                or name == "gs_patch_candidate" and "expected_input_fingerprint" in args):
            # Compare the generated patch's guard with the very same input
            # used to author it, before a scratch session adds topology shells.
            session.candidate = document
        pages = QueryPages(jobs, owner, expected, session)
        task_read = name == "gs_read_context" and args.get("resource") in ("findings", "task_evidence")
        if record or task_read:
            from .progress import run_snapshot
            with jobs.connection() as db:
                db.execute("BEGIN")
                task_revision, notes = task_records.load(db, owner, expected)
                latest = jobs.matching_run(db, owner, expected, source["input_sha256"])
            if (record and "expected_task_revision" in params
                    and validate_write_arguments(integer, params["expected_task_revision"], 0, 2**53 - 1) != task_revision):
                raise WorkerError("stale_task_revision", "任务记录已变化。请先读取最新待办。",
                                  details={"current_task_revision": task_revision, "writes": False}, retry="refresh_then_resubmit")
            result["task_revision"] = task_revision
            # A fresh App session can add topology scaffolding. Advisory notes
            # must refer to the actual submitted input, never to that projection.
            session.candidate = document
            session.findings = notes
            session.stage_state["finding_stages"] = [session.workflow_stage] * len(notes)
            if task_read:
                session.session_id = task_records.task_id(owner)
                if args["resource"] == "task_evidence":
                    run, session.calculated = run_snapshot(jobs, owner, source, latest)
                    result["run"] = run
        response = call_tool(session, name, args)
        if name == "gs_validate_agent_materialization" and "request" in args:
            response = _author_reply(response, expected)
        result["operation"] = response
        if response.get("code"):
            if name == "gs_read_context" and isinstance(args.get("resource"), str):
                result["desktop_hint"] = _desktop_hint(args["resource"])
            return result
        if task_read:
            with jobs.connection() as db:
                db.execute("BEGIN")
                if not task_records.current(db, jobs, owner, result):
                    raise ConcurrentQuery()
            return result
        if name not in EDIT:
            if not preview:
                pages.retain(session)
            if name == "gs_reference_panel":
                from .panel_selection import assisted_panel_selection
                return assisted_panel_selection(session, args["request"], result)
            return result
        data = response.get("data")
        if isinstance(data, dict) and (preview or data.get("edit_status") == "preview"):
            write = False
            result["edit_status"] = "preview"
            data.update(edit_status="preview", writes=False, revision=expected)
            _edit_revision(data, expected)
            if "changed_roots" in data:
                return {**result, "changed_roots": data["changed_roots"]}
        elif isinstance(data, dict) and (data.get("edit_status") == "no_op" or data.get("writes") is False):
            data.update(edit_status="no_op", writes=False, revision=expected)
            _edit_revision(data, expected)
            return jobs._commit(owner, operation, expected, intent, lambda _db, old: old["input"],
                                extra=result, query_guard=pages.guard, skip_unchanged=True)
        if record:
            # The App's record handler checkpoints its scratch session. Attach
            # the verified result only after that write, so a note never copies
            # the whole calculation into a candidate or mutates a sealed run.
            from genshin_app.agent_chat.tools import MAX_RESPONSE
            from genshin_app.task_evidence import compact_review, session_review
            result["run"], session.calculated = run_snapshot(jobs, owner, source, latest)
            if task_records.pin_queries(session, len(notes)) or session.calculated is not None:
                review = session_review(session, observe=True)
                response["data"]["task_review"] = review
                if len(json_bytes(response)) > MAX_RESPONSE:
                    response["data"]["task_review"] = compact_review(review)
            review = response["data"]["task_review"]
            if review.get("task_id"):
                review["task_id"] = task_records.task_id(owner)
            result["changed_roots"] = []
            if not write:
                return result
            def guard(db):
                pages.guard(db)
                if not task_records.current(db, jobs, owner, result):
                    raise ConcurrentQuery()
            return jobs._commit(owner, operation, expected, intent, None,
                                extra={**result, "writes": True},
                                findings=(task_revision, json_bytes(session.findings)), query_guard=guard)
        if (write and name == "gs_patch_candidate" and args.get("mode", "patch") == "patch"
                and refresh_session_enemy_note(session, before=document)):
            # This old App handoff still used the literal default. Rebuild
            # both the tool receipt and its current_input from the final edit.
            from genshin_app.equipment.files import fingerprint, input_view
            response["data"] = session.compact_tool_response({
                **session.summary(), "input_fingerprint": fingerprint(input_view(session.candidate)),
                **{key: data[key] for key in ("edit_status", "source_file", "calculation_invalidated") if key in data}})
        from .damage_review import damage_entry
        updated = projected(session)
        entry = damage_entry(document, updated)
        result["changed_roots"] = sorted(k for k in document.keys() | updated.keys() if document.get(k) != updated.get(k))
        if not write:
            return {**result, **entry}
        _edit_revision(response.get("data"), expected + 1)
        raw = input_bytes(updated)
        staged = stage(session)
    # The expensive operation did not hold the writer lock. Publish only if
    # the user has not changed the source, using the ordinary edit journal.
    return jobs._commit(owner, operation, expected, intent, lambda *_: raw,
                        extra={"operation": response, "changed_roots": result["changed_roots"], "writes": True, **entry}, staged=staged,
                        query_guard=pages.guard)
