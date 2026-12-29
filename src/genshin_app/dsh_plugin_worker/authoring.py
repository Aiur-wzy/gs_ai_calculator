"""Expand existing App recipes privately and publish one guarded candidate edit."""
from __future__ import annotations

from genshin_app.equipment.files import fingerprint, input_view, json_bytes
from genshin_app.equipment.schema import PlanError

from .domain_state import projected, stage, workspace
from .jobs import digest, input_bytes
from .protocol import ArgumentError, WorkerError, fields, identifier, integer
from .query_pages import QueryPages


def _details(row):
    if isinstance(row, list):
        row = row[0] if row else None
    if not isinstance(row, dict):
        return {}
    keys = ("code", "path", "message", "id", "index", "step_id", "step_index", "action_id", "binding_id", "field",
            "recovery", "maximum", "minimum", "before", "delta_us", "binding_index")
    return {key: row[key] for key in keys if key in row and len(json_bytes(row[key])) <= 1024
            and isinstance(row[key], (int, float, str))}


def _limited(rows, name):
    return {name: [_details(row) for row in rows[:8]], name + "_omitted": max(len(rows) - 8, 0)}


def _needs_report(request):
    from genshin_app.authoring_fragments import refresh_targets

    steps = request.get("payload", {}).get("steps") if request["kind"] == "batch" else [request]
    for row in steps if isinstance(steps, list) else ():
        if not isinstance(row, dict) or row.get("kind") != "binding_refresh":
            continue
        try:
            ids, _ = refresh_targets(row.get("payload", {}))
        except PlanError:
            # The ordered expansion owns the first error and its batch step.
            return False
        if ids:
            return True
    return False


def _author(session, document, request, expected):
    from genshin_app.agent_chat.tools import validate_tool_arguments_for_session
    from genshin_app.authoring_assistance import authoring_assistance
    from genshin_app.equipment.composer import compose_equipment_plan

    if type(request.get("expected_revision", expected)) is not int or request.get("expected_revision", expected) != expected:
        raise ArgumentError("stale_revision", "内外请求请使用同一个候选修订号。", details={"current_revision": expected})
    args = validate_tool_arguments_for_session(session, "gs_validate_agent_materialization", {
        "expected_revision": session.revision, "request": {**request, "expected_revision": session.revision}})
    # A newly opened session can add empty topology scaffolding. Bind the
    # recipe and any technical refresh to the actual current input instead.
    local = {**args["request"], "expected_revision": document["revision"]}
    report = (compose_equipment_plan(document, session.db_path, candidate_session=session)
              if _needs_report(local) and document.get("kind") == "genshin-plan" else None)
    result = authoring_assistance(local, plan=document, composition_report=report)
    if request["kind"] == "catalog":
        return result
    edit = result["edit_request"]
    if edit is not None:
        # This is the helper's prepared native input after prepare_input_edit.
        # Do not transmit or re-accept a model-supplied generated patch.
        session.replace_candidate(result["preview_input"], session.revision, edit["reason"])
    validation = result["execution_validation"]
    return {key: result[key] for key in ("contract", "authority", "calculation_executed", "game_facts_verified",
                                         "input_identity", "changed_paths", "counts")} | {
        "request_id": request["request_id"],
        "execution_validation": {**validation, **_limited(validation["issues"], "issues")},
        **_limited(result["gaps"], "gaps"), **_limited(result["binding_changes"], "binding_changes")}


def validate_write_arguments(parser, *args, **kwargs):
    # Only argument errors in these pre-write phases establish non-delivery.
    # A previously dispatched attempt with this operation id may still exist.
    try:
        return parser(*args, **kwargs)
    except ArgumentError as exc:
        if exc.details.get("writes", False) is not False:
            raise
        raise WorkerError(exc.code, str(exc), retry=exc.retry, details={**exc.details, "writes": False}) from exc


def _change_arguments(params, operation):
    fields(params, ("action", "expected_revision"), ("request", "preview"))
    action, request = identifier(params["action"]), params.get("request", {})
    keys = {"new_board": (), "new_plan": (), "receive": ("share",), "prepare": (), "patch": ("operations",),
            "restore": ("revision",)}
    if action not in keys or type(params.get("preview", False)) is not bool:
        raise ArgumentError("unsupported_edit", "可用 new_board、new_plan、receive、prepare、patch 或 restore。")
    fields(request, keys[action])
    if action == "receive":
        identifier(request["share"])
    if action == "restore":
        integer(request["revision"], 1, 2**53-1)
    if action == "patch" and isinstance(request["operations"], list):
        for index, item in enumerate(request["operations"]):
            if (not isinstance(item, dict) or not isinstance(item.get("op"), str)
                    or not isinstance(item.get("path", ""), str)):
                raise ArgumentError("input_edit_request", "每项修改须为对象，op 和 path 使用字符串。",
                                    details={"index": index, "path": f"request.operations[{index}]"})
    return identifier(operation), integer(params["expected_revision"], 0, 2**53-1), action, request, params.get("preview", False)


def change_arguments(params, operation):
    return validate_write_arguments(_change_arguments, params, operation)


def _recipe_arguments(params):
    from genshin_app.agent_chat.tools import MAX_ARGUMENTS

    fields(params, ("expected_revision", "request"), ("preview",))
    if type(params["expected_revision"]) is int and params["expected_revision"] == 0:
        raise WorkerError("candidate_empty", "此操作需要已有方案的修订号。先用 summary 核对同一 document，"
                          "空白时请先 new_board 再 arrange。", details={"writes": False})
    expected = integer(params["expected_revision"], 1, 2**53 - 1)
    request, preview = params["request"], params.get("preview", False)
    if not isinstance(request, dict) or type(preview) is not bool:
        raise ArgumentError("invalid_request", "request 须为对象，preview 须为布尔值。")
    if len(json_bytes(request)) > MAX_ARGUMENTS:
        raise ArgumentError("agent_size_limit", "工具输入超过512KiB，请拆分操作。")
    return expected, request, preview


def apply_recipe(jobs, owner, method, params, operation):
    expected, request, preview = validate_write_arguments(_recipe_arguments, params)
    catalog = method == "candidate.author" and request.get("kind") == "catalog"
    additions = request.get("team") if method == "candidate.arrange" else None
    intent = method + "/" + digest(json_bytes(params))
    if not preview and not catalog:
        operation = validate_write_arguments(identifier, operation)
        previous = jobs.replay_edit(owner, operation, intent)
        if previous is not None:
            if additions:
                # Never re-label a past receipt with a later loadout.
                from .selected_rules import replay_selection
                rules = replay_selection(jobs, owner, previous, additions)
                if rules:
                    return {**previous, "selected_rules": rules}
            return previous
    source = jobs.candidate(owner)
    document = source["plan"]
    if source["revision"] != expected or document is None:
        raise WorkerError("stale_revision", "请读取当前修订后再操作。", retry="refresh_then_resubmit",
                          details={"current_revision": source["revision"], "writes": False})
    with jobs.database_read_scope(), workspace(jobs, owner, expected, document) as session:
        pages = QueryPages(jobs, owner, expected, session)
        before = session.revision
        try:
            if method == "candidate.author":
                result = validate_write_arguments(_author, session, document, request, expected)
            elif method == "candidate.fill":
                from .fill_inputs import fill
                result = validate_write_arguments(fill, session, document, request, jobs=jobs)
                if any("effective_level" in item or "talent_source" in item or item.get("attacks")
                       or item.get("special_reaction_events")
                       for item in request.get("actions", [])):
                    from .talent_review import talent_review
                    levels = talent_review(session.candidate, jobs)
                    if levels and (levels.get("different_abilities") or levels.get("undeclared_abilities")
                                   or levels.get("pending_level_slots") or result.get("talent_inputs")):
                        result["talent_review"] = levels
            else:
                from .arrangement import arrange
                result = validate_write_arguments(arrange, session, document, request)
                if request.get("team"):
                    from .talent_review import talent_review
                    from .weapon_triggers import weapon_trigger_review
                    levels = talent_review(session.candidate, jobs)
                    if levels:
                        result["talent_review"] = levels
                    resources = weapon_trigger_review(session.candidate, jobs.database)
                    if resources:
                        result["weapon_trigger_review"] = resources
            if catalog:
                return {**result, "revision": expected, "writes": False, "input_sha256": source["input_sha256"]}
            changed = before != session.revision
            updated = (session.candidate if preview else projected(session)) if changed else document
            rules = None
            if additions:
                from .selected_rules import selected_rules
                rules = selected_rules(updated, jobs.database, additions=additions, preview=preview)
            raw = input_bytes(updated)
        except PlanError as error:
            details = error.details
            if isinstance(details, list):
                from .run_diagnostics import schema_error
                raise schema_error(error) from error
            cause = _details(details.get("cause")) if isinstance(details, dict) else {}
            safe = {**cause, **_details(details), "writes": False}
            if cause:
                safe["cause"] = cause
            raise WorkerError(error.reason, str(error)[:384], details=safe) from error
        checkpoint = stage(session) if changed and not preview else None
        roots = sorted(k for k in updated.keys() | document.keys() if updated.get(k) != document.get(k))
        from .damage_review import damage_entry
        extra = {**result, **damage_entry(document, updated), "changed_roots": roots, "input_sha256": source["input_sha256"],
                 "input_fingerprint": fingerprint(input_view(document if preview else updated)),
                 "edit_status": "committed", "writes": True}
    receipt = jobs._commit(owner, None if preview else operation, expected, intent, lambda *_: raw, preview,
                           extra=extra, staged=checkpoint, query_guard=pages.guard, skip_unchanged=True)
    return {**receipt, "selected_rules": rules} if rules else receipt
