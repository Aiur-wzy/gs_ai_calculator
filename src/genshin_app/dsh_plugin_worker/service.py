"""Translate private Host requests into existing App and database services."""
from __future__ import annotations

import base64
import hashlib
import json
import secrets
import sqlite3
import sys
import re
from pathlib import Path

from genshin_app.calculation_delivery_files import LIMITS
from genshin_app.equipment.schema import PlanError
from genshin_app.version import APP_VERSION
from genshin_db.equipment import EquipmentError
from genshin_db.locking import LockBusyError

from .documents import Documents
from .jobs import Jobs, bounded_bytes
from .protocol import (
    MAX_FRAME,
    VERSION,
    WorkerError,
    failure,
    fields,
    identifier,
    integer,
)

METHODS = (
    "runtime.hello", "domain.bind", "domain.unbind", "data.query", "editor.exchange", "editor.grant",
    "candidate.edit", "candidate.read", "candidate.preflight", "candidate.assist", "candidate.change", "candidate.history",
    "candidate.summary", "candidate.research", "candidate.inspect", "run.list", "decision.list", "decision.answer", "action.request", "action.status", "action.perform", "action.list",
    "run.submit", "run.get", "run.cancel", "artifact.review", "artifact.read", "artifact.save_copy",
    "whiteboard.draft", "whiteboard.bytes", "whiteboard.abandon", "whiteboard.review", "whiteboard.apply", "whiteboard.recover", "whiteboard.current",
)
CHUNK_BYTES = 512 * 1024


def _stamp(stat):
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns


class Worker:
    def __init__(self, database: Path | None, state_dir: Path, *, immutable_database=False):
        if (database is not None and not database.is_absolute()) or not state_dir.is_absolute():
            raise WorkerError("runtime_configuration", "数据库及领域目录必须为绝对路径。")
        self.database = database.resolve(strict=True) if database is not None else None
        self.methods = METHODS if self.database else (
            "runtime.hello", "domain.bind", "domain.unbind", "editor.exchange", "editor.grant",
            "run.get", "run.list", "artifact.read", "artifact.save_copy", "whiteboard.bytes", "whiteboard.current", "whiteboard.recover",
        )
        if self.database and not self.database.is_file():
            raise WorkerError("runtime_configuration", "没有找到所选数据库。")
        self.db_stamp = _stamp(self.database.stat()) if self.database else None
        self.jobs = Jobs(self.database, state_dir.resolve(), immutable_database=bool(self.database and immutable_database))
        self.documents = Documents(self.jobs)
        self.editor = None
        self.scopes = {}
        self.hello = False
        self.review_cache = None
        self.file_identity = None

    def close(self):
        if self.editor is not None:
            self.editor.close()
        self.jobs.close()

    def dispatch(self, req):
        rid = None
        try:
            fields(req, ("protocol", "request_id", "method", "params"), ("scope_id", "operation_id"))
            rid = identifier(req["request_id"])
            if type(req["protocol"]) is not int or req["protocol"] != VERSION:
                raise WorkerError("incompatible_protocol", "宿主与工作进程的协议版本不一致。", retry="update_runtime")
            method, params = identifier(req["method"]), req["params"]
            if not isinstance(params, dict):
                raise WorkerError("invalid_request", "方法参数需要使用对象。")
            data = self.call(method, params, req.get("scope_id"), req.get("operation_id"))
            return {"protocol": VERSION, "request_id": rid, "ok": True, "data": data}
        except WorkerError as exc:
            return failure(rid, exc)
        except (PlanError, EquipmentError) as exc:
            details = exc.details if isinstance(exc.details, dict) else {}
            safe = {k: details[k] for k in ("maximum", "minimum", "phase", "cause_reason", "total_rows", "path", "index") if k in details}
            return failure(rid, WorkerError(exc.reason, str(exc)[:384], details=safe))
        except (LockBusyError, sqlite3.OperationalError) as exc:
            if isinstance(exc, LockBusyError) or getattr(exc, "sqlite_errorcode", 0) in (sqlite3.SQLITE_LOCKED, sqlite3.SQLITE_BUSY):
                return failure(rid, WorkerError("storage_busy", "存储正在使用，请稍后重试。", retry="retry_later"))
            return failure(rid, WorkerError("storage_error", "无法读取或写入存储，请检查安装。", retry="check_storage"))
        except (ValueError, UnicodeError, TypeError, RecursionError) as exc:
            return failure(rid, WorkerError("invalid_request", "输入与当前接口不符。", details={"type": type(exc).__name__}))
        except Exception as exc:  # noqa: BLE001 - exclude arguments, source text and local paths
            from .run_diagnostics import record_fault
            ref = record_fault(self.jobs.root, exc)
            return failure(rid, WorkerError("worker_error", "工作进程无法完成这项操作。" + ("本机诊断编号 " + ref if ref else ""),
                                            details={"diagnostic_id": ref}, retry="inspect_runtime"))

    def call(self, method, params, scope, operation):
        if method == "runtime.hello":
            fields(params, optional=("required_methods",))
            required = params.get("required_methods", [])
            if not isinstance(required, list) or any(not isinstance(m, str) or m not in self.methods for m in required):
                raise WorkerError("unsupported_capability", "此工作进程未提供宿主要求的全部能力。")
            self.hello = True
            build_id = None
            if getattr(sys, "frozen", False):
                build_id = (Path(sys._MEIPASS) / "dsh-worker-build.txt").read_text(encoding="ascii").strip()
                if not re.fullmatch(r"worker-[0-9a-f]{32}", build_id):
                    raise ValueError("invalid_worker_identity")
            return {"protocol": VERSION, "worker_version": APP_VERSION, "worker_build_id": build_id,
                    "max_frame_bytes": MAX_FRAME,
                    "methods": list(self.methods), "limits": {"input_bytes": LIMITS["native_plan_bytes"],
                    "artifact_chunk_bytes": CHUNK_BYTES, "editor_inline_bytes": 384 * 1024}, "database": {"status": "host_selected" if self.database else "history_only"}}
        if not self.hello:
            raise WorkerError("handshake_required", "请先协商协议。")
        if method == "domain.bind":
            fields(params, ("session_id",))
            session = identifier(params["session_id"])
            for token, owner in self.scopes.items():
                if owner == session:
                    return {"scope_id": token}
            token = secrets.token_urlsafe(24)
            self.scopes[token] = session
            return {"scope_id": token}
        owner = self.scopes.get(scope) if isinstance(scope, str) else None
        if owner is None:
            raise WorkerError("scope_required", "会话未绑定或已断开，请重新连接。", retry="rebind")
        if self.database is None and method not in self.methods:
            raise WorkerError("database_required", "当前仅可查看历史计算包，请先配置或修复数据库。")
        if method in ("editor.exchange", "editor.grant"):
            if self.database and _stamp(self.database.stat()) != self.db_stamp:
                raise WorkerError("database_changed", "资料库已切换，请重新连接。", retry="rebind")
            if self.editor is None:
                from .editor_exchange import EditorExchange
                self.editor = EditorExchange(self.jobs)
            return self.editor.request(owner, params, grant=method == "editor.grant")
        if method == "domain.unbind":
            fields(params)
            del self.scopes[scope]
            return {"unbound": True}
        if method in ("data.query", "candidate.preflight", "candidate.assist", "candidate.inspect", "candidate.change", "whiteboard.apply", "run.submit") and _stamp(self.database.stat()) != self.db_stamp:
            raise WorkerError("database_changed", "所选数据库已变化，请重新连接运行代。", retry="rebind")
        if method == "data.query":
            with self.jobs.database_read_scope():
                if params.get("view") in ("publication", "publication_request"):
                    from .decisions import publication
                    fields(params, ("view", "request"))
                    return publication(self.jobs, owner, params["request"], queue=params["view"] == "publication_request")
                return self.query(params)
        if method in ("action.request", "action.status", "action.perform", "action.list"):
            from . import user_actions
            if method == "action.request":
                return user_actions.ask(self.jobs, owner, identifier(operation), params)
            if method == "action.status":
                fields(params, ("ticket",))
                with self.jobs.connection() as db:
                    return user_actions.status(user_actions._get(db, identifier(params["ticket"]), owner))
            if owner != "desktop-editor:decisions":
                raise WorkerError("owner_required", "请在本机操作。")
            if method == "action.list":
                fields(params)
                return {"items":user_actions.pending(self.jobs)}
            return user_actions.perform(self.jobs,params)
        if method in ("decision.list", "decision.answer"):
            from .decisions import decide, pending
            if owner != "desktop-editor:decisions":
                raise WorkerError("owner_required", "请在本机方案审核页确认。")
            if _stamp(self.database.stat()) != self.db_stamp:
                raise WorkerError("database_changed", "资料库已切换，请重新连接。")
            with self.jobs.database_read_scope():
                if method == "decision.list":
                    fields(params)
                    return {"items": pending(self.jobs)}
                fields(params, ("ticket", "answer"))
                return decide(self.jobs, identifier(params["ticket"]), params["answer"])
        if method == "run.list":
            fields(params)
            with self.jobs.connection() as db:
                rows = db.execute("SELECT id AS run_id,state,sequence,sha AS input_sha256 FROM runs "
                                  "WHERE owner=? ORDER BY rowid DESC LIMIT 50", (owner,))
                return {"recent": [dict(row) for row in rows]}
        if method in ("candidate.summary", "candidate.research"):
            from . import continuity
            if method == "candidate.summary":
                fields(params)
                return continuity.summary(self.jobs, owner)
            return continuity.research(self.jobs, owner, params)
        if method == "candidate.history":
            fields(params, optional=("before",))
            return self.jobs.history(owner, integer(params.get("before", 2**53-1), 1, 2**53-1))
        if method == "candidate.assist":
            from .assistance import assist
            return assist(self.jobs, owner, params, operation)
        if method == "candidate.change":
            fields(params, ("action", "expected_revision"), ("request", "preview"))
            action, request = identifier(params["action"]), params.get("request", {})
            keys = {"new_board": (), "new_plan": (), "receive": ("share",), "prepare": (), "patch": ("operations",), "restore": ("revision",)}
            if action not in keys or type(params.get("preview", False)) is not bool:
                raise WorkerError("unsupported_edit", "可用 new_board、new_plan、receive、prepare、patch 或 restore。")
            fields(request, keys[action])
            if action == "receive":
                identifier(request["share"])
            if action == "restore":
                integer(request["revision"], 1, 2**53-1)
            return self.jobs.change(owner, identifier(operation), integer(params["expected_revision"], 0, 2**53-1),
                                    action, request, params.get("preview", False))
        if method == "candidate.inspect":
            fields(params, ("action",), ("request",))
            if params["action"] == "diagnostics":
                from .inspect_run import inspect_run
                return inspect_run(self.jobs, owner, params.get("request", {}))
            draft = self.jobs.candidate(owner)
            if draft["plan"] is None:
                raise WorkerError("candidate_empty", "请先建立或导入候选。")
            plan, action = draft.pop("plan"), params["action"]
            from genshin_app.gui.ports.equipment import EquipmentGuiPort
            from genshin_app.whiteboard import whiteboard_response
            api = EquipmentGuiPort(self.jobs.root, self.database, manager_provider=lambda: None)
            with self.jobs.database_read_scope():
                if action == "compose":
                    from .domain_state import workspace
                    with workspace(self.jobs, owner, draft["revision"]) as session:
                        if session is None:
                            result = api.compose_equipment_plan(plan)
                        else:
                            from genshin_app.equipment.composer import compose_equipment_plan
                            result = {"code": 0, "data": compose_equipment_plan(plan, self.database, candidate_session=session)}
                elif action == "validate_board":
                    result = whiteboard_response(plan)
                elif action in ("assemble_attack", "assemble_periodic"):
                    fn = api.assemble_attack_source if action == "assemble_attack" else api.assemble_periodic_source
                    result = fn(plan, params.get("request", {}))
                else:
                    raise WorkerError("unsupported_inspection", "请选择 compose、validate_board、diagnostics 或组装。")
            return {**draft, "writes": False, "result": result}
        if method == "candidate.read":
            fields(params)
            return self.jobs.candidate(owner)
        if method == "candidate.edit":
            fields(params, ("expected_revision", "plan"))
            expected = integer(params["expected_revision"], 0, 2**53 - 1)
            return self.jobs.edit(owner, identifier(operation), expected, params["plan"])
        if method == "candidate.preflight":
            from genshin_app.rotation_check import check_document
            fields(params)
            draft = self.jobs.candidate(owner)
            if draft["plan"] is None:
                raise WorkerError("candidate_empty", "请先导入或编写候选。")
            with self.jobs.database_read_scope():
                from .domain_state import workspace
                with workspace(self.jobs, owner, draft["revision"]) as session:
                    check = check_document(draft["plan"], self.database, preflight=True,
                                           **({"candidate_session": session} if session else {}))
            return {"revision": draft["revision"], "input_sha256": draft["input_sha256"], "preflight": check}
        if method == "run.submit":
            identifier(operation)
            if "plan" in params:
                fields(params, ("plan",))
                return self.jobs.submit(owner, operation, plan=params["plan"])
            fields(params, ("expected_revision", "input_sha256"))
            return self.jobs.submit(owner, operation, revision=integer(params["expected_revision"], 1, 2**53 - 1),
                                    expected_sha=identifier(params["input_sha256"]))
        if method in ("run.get", "run.cancel"):
            fields(params, ("run_id",))
            run = identifier(params["run_id"])
            return self.jobs.get(owner, run) if method == "run.get" else self.jobs.cancel(owner, run, identifier(operation))
        if method == "artifact.review":
            fields(params, ("run_id",), ("request",))
            return self.review(owner, identifier(params["run_id"]), params.get("request"))
        if method == "artifact.save_copy":
            from .save_copy import save_copy
            return save_copy(self, owner, params)
        if method == "artifact.read":
            fields(params, ("run_id", "role"), ("offset", "limit"))
            return self.chunk(owner, identifier(params["run_id"]), identifier(params["role"]), params)
        if method == "whiteboard.draft":
            fields(params, ("revision",))
            return self.documents.draft_review(owner, integer(params["revision"], 1, 2**53 - 1))
        if method == "whiteboard.bytes":
            fields(params, ("offset",), ("operation_id", "revision"))
            raw = self.document_bytes(owner, {k: v for k, v in params.items() if k != "offset"})
            start = integer(params["offset"], 0, len(raw))
            end = min(start + CHUNK_BYTES, len(raw))
            return {"bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
                    "offset": start, "next_offset": end if end < len(raw) else None,
                    "content_base64": base64.b64encode(raw[start:end]).decode()}
        if method == "whiteboard.review":
            fields(params, ("run_id",))
            return self.documents.review(owner, identifier(params["run_id"]))
        if method == "whiteboard.abandon":
            fields(params, ("operation_id", "review"))
            return self.documents.abandon(owner, identifier(params["operation_id"]), params["review"])
        if method == "whiteboard.apply":
            fields(params, ("review",))
            return self.documents.apply(owner, identifier(operation), params["review"])
        if method == "whiteboard.recover":
            fields(params, ("operation_id",))
            return self.documents.recover(owner, identifier(params["operation_id"]))
        if method == "whiteboard.current":
            fields(params, optional=("operation_id",))
            return self.documents.current(owner, identifier(params["operation_id"]) if "operation_id" in params else None)
        raise WorkerError("unsupported_method", "工作进程未声明该方法。")

    def query(self, params):
        from genshin_db.queries import get_meta, list_characters, search
        view = params.get("view")
        if view in ("runtime", "panel", "character_input", "mechanics", "edit_contract"):
            fields(params, ("view",), ("request",))
            request = params.get("request", {})
            if not isinstance(request, dict):
                raise ValueError("request")
            from genshin_app.gui.ports.equipment import EquipmentGuiPort
            api = EquipmentGuiPort(self.jobs.root, self.database, manager_provider=lambda: None)
            if view == "runtime":
                return api.query_runtime(request)
            if view == "panel":
                return api.equipment_reference_panel(request)
            if view == "character_input":
                return api.prepare_character_input(**request)
            if view == "mechanics":
                return api.mechanics_capabilities()
            from genshin_app.input_editing import edit_contract
            return edit_contract()
        if view == "meta":
            fields(params, ("view",))
            meta = get_meta(self.database)
            return {k: meta[k] for k in ("game_version", "game_version_exact", "upstream_track", "upstream_commit",
                "upstream_commit:release", "game_version:release", "schema_version",
                "version_lines", "manual_content_fingerprint", "entity_publication_fingerprint") if k in meta}
        if view == "search":
            fields(params, ("view", "q"))
            return search(self.database, identifier(params["q"]))
        if view == "characters":
            fields(params, ("view",), ("q", "page", "page_size"))
            return list_characters(self.database, name=identifier(params["q"]) if "q" in params else None,
                                   page=integer(params.get("page", 1), 1, 2**31 - 1),
                                   page_size=integer(params.get("page_size", 20), 1, 100))
        if view == "appendix":
            from genshin_app.public_appendix_query import read_appendix
            fields(params, ("view", "request"))
            return read_appendix(self.database, params["request"])
        if view == "context":
            from genshin_db.context_query import query_context
            fields(params, ("view", "request"))
            return query_context(self.database, params["request"])
        if view == "qualification":
            from genshin_app.equipment.special_capability_authority import (
                catalog_summary,
                load_database_capability_catalog,
            )
            from genshin_app.paths import is_frozen
            from genshin_db.equipment_queries import equipment_read_session
            fields(params, ("view",))
            with equipment_read_session(self.database):
                catalog, proof = load_database_capability_catalog(self.database)
            if not catalog or not proof:
                raise WorkerError("database_qualification_missing", "数据库缺少所需的已审阅资格目录。", retry="check_installation")
            authority = ("signed_pair" if proof["signed_pair"] else
                         "verified_bundled_catalog" if is_frozen() else "development_manifest")
            return {"qualified": True, "database_release_id": proof["manifest"]["database_release_id"],
                    "authority": authority, "fingerprint": catalog["content_hash"], "catalog": catalog_summary(catalog)}
        if view == "capabilities":
            from genshin_app.public_appendix_query import appendix_query_contract
            from genshin_db.context_query import context_request_schema
            fields(params, ("view",))
            return {"views": ["meta", "search", "characters", "context", "appendix", "qualification", "capabilities",
                              "runtime", "panel", "character_input", "mechanics", "edit_contract"],
                    "context_request_schema": context_request_schema(), "appendix": appendix_query_contract()}
        raise WorkerError("unsupported_query", "请用 capabilities 查看可用资料查询。")

    def document_bytes(self, owner, source):
        if "operation_id" in source:
            fields(source, ("operation_id",))
            return self.documents.selected_bytes(owner, identifier(source["operation_id"]))
        fields(source, ("revision",))
        from genshin_app.equipment.files import json_bytes
        _, _, document, _, _ = self.documents._draft_material(
            owner, integer(source["revision"], 1, 2**53 - 1))
        return json_bytes(document)

    def chunk(self, owner, run, role, params):
        import os
        path, entry = self.jobs.artifact(owner, run, role)
        start = integer(params.get("offset", 0), 0, entry["bytes"])
        length = integer(params.get("limit", CHUNK_BYTES), 1, CHUNK_BYTES)
        with path.open("rb") as stream:
            stamp = _stamp(os.fstat(stream.fileno()))
            key = (run, entry["sha256"], stamp)
            if self.file_identity != key:
                if stamp[2] != entry["bytes"] or hashlib.file_digest(stream, "sha256").hexdigest() != entry["sha256"]:
                    raise WorkerError("artifact_changed", "工件内容已改变。")
                self.file_identity = key
            stream.seek(start)
            raw = stream.read(length)
            if _stamp(os.fstat(stream.fileno())) != stamp:
                self.file_identity = None
                raise WorkerError("artifact_changed", "读取时工件内容已改变。")
        end = start + len(raw)
        return {**entry, "offset": start, "next_offset": end if end < entry["bytes"] else None,
                "content_base64": base64.b64encode(raw).decode("ascii")}

    def review(self, owner, run, request):
        from genshin_app import calculation_review as api
        from genshin_app.equipment.execution_verification import (
            ExecutionVerificationSession,
        )
        path, entry = self.jobs.artifact(owner, run, "calculated")
        key = (run, entry["sha256"], _stamp(path.stat()))
        # A pointer is resolved only under this run's verified calculation.
        # It is never interpreted as a filename or a reference to the live draft.
        resource = None
        if isinstance(request, dict) and "resource" in request:
            fields(request, ("resource",), ("pointer", "offset", "limit"))
            resource = request["resource"]
            pointer = request.get("pointer", "")
            if (resource not in ("calculated", "report", "default_assistance")
                    or not isinstance(pointer, str) or len(pointer) > 4096
                    or (pointer and not pointer.startswith("/"))):
                raise WorkerError("invalid_review_input", "请指定 calculated、report 或 default_assistance。下级位置使用以 / 开头的 JSON 指针。")
            offset = integer(request.get("offset", 0), 0, 2**53 - 1)
            limit = integer(request.get("limit", 50), 1, 100)
        else:
            parsed = api._request(request)
        if self.review_cache is None or self.review_cache[0] != key:
            self.review_cache = None
            raw = bounded_bytes(path, entry["bytes"])
            if hashlib.sha256(raw).hexdigest() != entry["sha256"]:
                raise WorkerError("artifact_changed", "工件内容已改变。")
            value = json.loads(raw)
            with ExecutionVerificationSession() as session:
                result, receipt, validation = api._unpack(value, _session=session)
            prefix = "/calculated" if "calculated" in value else ""
            self.review_cache = (key, result, receipt, validation, prefix, api._lineage(result),
                                 value.get("calculated", value))
        _, result, receipt, validation, prefix, lineage, calculated = self.review_cache
        if resource:
            from genshin_app.agent_chat.native_tool_receipt import DIRECT_RESULT_MAX_BYTES
            from genshin_app.agent_chat.tools import page
            report = calculated.get("report")
            data = {"calculated": calculated, "report": report,
                    "default_assistance": (report or {}).get("default_assistance")}[resource]
            if data is None:
                raise WorkerError("review_resource_missing", "本次保存的计算没有这项记录。可省略 request 查看摘要，或读取 report。")
            return {**page(data, resource, pointer, offset, limit, byte_budget=DIRECT_RESULT_MAX_BYTES),
                    "run_id": run, "artifact_sha256": entry["sha256"]}
        return {**api._project_review(result, receipt, validation, prefix, parsed, lineage),
                "artifact_sha256": entry["sha256"]}
