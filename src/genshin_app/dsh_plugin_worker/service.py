"""Translate private Host requests into existing App and database services."""
from __future__ import annotations

import base64
import hashlib
import re
import secrets
import sqlite3
import sys
from contextlib import nullcontext
from pathlib import Path

from genshin_app.calculation_delivery_files import LIMITS
from genshin_app.equipment.schema import PlanError
from genshin_app.version import APP_VERSION
from genshin_db.equipment import EquipmentError
from genshin_db.locking import LockBusyError

from .documents import Documents
from .jobs import Jobs
from .protocol import (
    MAX_FRAME,
    VERSION,
    ArgumentError,
    WorkerError,
    failure,
    fields,
    identifier,
    integer,
)

METHODS = (
    "runtime.hello", "domain.bind", "domain.unbind", "data.query", "editor.exchange", "editor.grant",
    "candidate.edit", "candidate.read", "candidate.preflight", "candidate.assist", "candidate.change", "candidate.history",
    "candidate.author", "candidate.arrange", "candidate.fill",
    "candidate.summary", "candidate.progress", "candidate.research", "candidate.inspect", "run.list", "decision.list", "decision.answer", "action.request", "action.status", "action.perform", "action.list",
    "run.submit", "run.get", "run.cancel", "artifact.review", "artifact.read", "artifact.save_copy",
    "whiteboard.draft", "whiteboard.bytes", "whiteboard.abandon", "whiteboard.review", "whiteboard.apply", "whiteboard.recover", "whiteboard.current",
)
CHUNK_BYTES = 512 * 1024
_PROFILE_RECOVERY = frozenset({"candidate.read", "candidate.assist", "candidate.change"})


def _stamp(stat):
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns


def _edit_arguments(params, operation):
    fields(params, ("expected_revision", "plan"), ("include_damage_entry",))
    review = params.get("include_damage_entry", False)
    if type(review) is not bool:
        raise ArgumentError("invalid_request", "include_damage_entry 只能为布尔值。")
    return integer(params["expected_revision"], 0, 2**53 - 1), identifier(operation), review


def _submit_arguments(params, operation):
    identifier(operation)
    if "plan" in params:
        fields(params, ("plan",))
        return {"plan": params["plan"]}
    fields(params, ("expected_revision", "input_sha256"))
    return {"revision": integer(params["expected_revision"], 1, 2**53 - 1),
            "expected_sha": identifier(params["input_sha256"])}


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
            if isinstance(exc, PlanError) and isinstance(exc.details, list):
                from .run_diagnostics import schema_error
                # A schema error in a late projection does not prove that
                # an edit or run submission was rejected before publication.
                return failure(rid, schema_error(exc, prewrite=method == "candidate.preflight"))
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
            features = []
            if "candidate.edit" in self.methods:
                features.append("candidate.edit.damage_entry.v1")
            if "artifact.review" in self.methods:
                features.append("artifact.review.observations.v1")
                features.append("artifact.review.effect_evidence.v1")
            if "candidate.arrange" in self.methods:
                features.append("candidate.arrange.switch_review.v1")
                features.append("candidate.arrange.steps.v1")
            if {"candidate.arrange", "candidate.preflight"}.issubset(self.methods):
                features.append("candidate.preflight.selected_rules.v1")
                if "candidate.inspect" in self.methods:
                    features.append("candidate.preflight.source_effects.v1")
                features.append("candidate.preflight.talent_review.v1")
                features.append("candidate.preflight.weapon_triggers.v1")
            if "candidate.preflight" in self.methods:
                features.append("candidate.preflight.effect_inventory.v1")
                features.append("candidate.preflight.event_order.v1")
                features.append("candidate.preflight.energy_review.v1")
                features.append("candidate.preflight.pending_energy_gap.v1")
                features.append("candidate.preflight.shortfall_window.v1")
                features.append("candidate.preflight.manual_refs.v1")
            if "candidate.progress" in self.methods:
                features.append("candidate.progress.pilot_facts.v1")
                if "candidate.inspect" in self.methods:
                    features.append("candidate.progress.source_effects.v1")
                features.append("candidate.progress.recheck.v1")
                features.append("candidate.progress.credit_timing.v1")
                features.extend(("candidate.progress.damage_examples.v1", "candidate.progress.decisive_income.v1"))
                features.append("candidate.progress.cast_comparison.v1")
            if "candidate.fill" in self.methods:
                features.append("candidate.fill.damage_entry.v1")
            if {"candidate.progress", "candidate.preflight"}.issubset(self.methods):
                features.append("candidate.publication_review.v1")
                features.append("candidate.enemy_reductions.v1")
                features.append("candidate.equipment_sources.v1")
            if "candidate.fill" in self.methods:
                features.extend(("candidate.fill.prototype_defaults.v1", "candidate.fill.hit_migration.v1"))
                features.extend(("candidate.fill.runtime_layers.v1", "candidate.fill.buff_corrections.v1"))
                features.append("candidate.fill.field_area_correction.v1")
                features.append("candidate.fill.nonapplying_splits.v1")
                features.append("candidate.fill.icd_splits.v1")
                if "data.query" in self.methods:
                    features.append("candidate.fill.icd_sources.v1")
                features.append("candidate.fill.particle_removal.v1")
                features.append("candidate.fill.switch_at_end.v1")
                features.append("candidate.fill.panel_reselect.v1")
                features.append("candidate.fill.talent_source.v1")
                features.append("candidate.fill.talent_source.manual.v1")
                features.append("candidate.fill.talent_source.checked_ranks.v1")
                features.append("candidate.fill.bind_current_handlers.v1")
                features.extend(("candidate.fill.events.v1", "candidate.fill.groups.v1",
                                 "candidate.fill.select_parts.v1",
                                 "candidate.fill.declared_ready.v1", "candidate.fill.panel_reference.v1"))
            if "candidate.inspect" in self.methods:
                features.append("candidate.inspect.evidence.sources.effects.v1")
                features.extend(("candidate.inspect.pilot_facts.v1", "candidate.inspect.evidence.requirements.v1",
                                 "candidate.inspect.evidence.sources.v1", "candidate.inspect.evidence.impact.v1"))
                features.extend(("candidate.inspect.evidence.recheck.v1", "candidate.inspect.income_locator.v1"))
                features.extend(("candidate.inspect.evidence.v1", "candidate.inspect.evidence.actions.v1",
                                 "candidate.inspect.evidence.damage.v1", "candidate.inspect.evidence.energy.v1"))
                features.extend(("candidate.inspect.input_trials.v1", "candidate.inspect.objective_draft.v1",
                                 "candidate.inspect.objective_trials.v1"))
                features.append("candidate.inspect.application_review.v1")
                features.extend(("candidate.inspect.mechanic_review.v1", "candidate.inspect.revision_review.v1"))
                features.extend(("candidate.inspect.energy_hit_timing.v1", "candidate.inspect.reaction_window.v1"))
                features.append("candidate.inspect.reaction_window.prefix.v1")
                features.append("candidate.inspect.frontline_hits.v1")
                features.extend(("candidate.inspect.counter_window.v1", "candidate.inspect.icd_groups.v1",
                                 "candidate.inspect.hit_groups.v1",
                                 "candidate.inspect.hit_groups.by_system.v1",
                                 "candidate.inspect.hit_matches.v1", "candidate.inspect.energy_source_trial.v1",
                                 "candidate.inspect.buff_groups.v1", "candidate.inspect.buff_coverage.v1",
                                 "candidate.inspect.buff_scope.v1", "candidate.inspect.energy_provider.v1"))
            if "candidate.progress" in self.methods:
                features.extend(("candidate.progress.user_turns.v1", "candidate.progress.panel_review.v1"))
                features.append("candidate.progress.panel_declaration.v1")
            if {"whiteboard.review", "candidate.progress"}.issubset(self.methods):
                features.append("whiteboard.review.checks.v1")
            if "data.query" in self.methods:
                features.append("data.qualification.rule_sources.v1")
                features.extend(("data.runtime_guide.v1", "data.energy_origins.v1", "data.attack_origins.v1",
                                 "data.counter_origins.v1", "data.counter_origins.examples.v1",
                                 "data.energy_origins.source_candidates.v1"))
                features.append("data.panel_options.substat_rolls.v1")
                features.extend(("data.character_appendices.v1", "data.reaction_profiles.v1", "data.catalog.v1",
                                 "data.qualification.members.v1", "data.panel_options.v1", "data.registry.v1"))
            return {"protocol": VERSION, "worker_version": APP_VERSION, "worker_build_id": build_id,
                    "max_frame_bytes": MAX_FRAME, "features": features,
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
        if method in ("data.query", "candidate.preflight", "candidate.assist", "candidate.inspect", "candidate.change",
                      "candidate.progress", "candidate.author", "candidate.arrange", "candidate.fill",
                      "whiteboard.apply", "run.submit") and _stamp(self.database.stat()) != self.db_stamp:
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
        if method == "candidate.progress":
            from .pilot_facts import progress_topics
            from .progress import progress
            fields(params, optional=("user_turns", "user_turn_count", "pilot_topics", "recheck", "source_effects"))
            if "pilot_topics" in params or "recheck" in params:
                params = {**params, "pilot_topics": progress_topics(params)}
            if "recheck" in params and "candidate.inspect" not in self.methods:
                raise WorkerError("invalid_request", "复查仅限可读取本稿证据的组件。")
            if "source_effects" in params and (params["source_effects"] is not True or
                    "sources" not in params.get("pilot_topics", ()) or "candidate.inspect" not in self.methods):
                raise WorkerError("invalid_request", "只有已请求 sources 的进度查询可附 source_effects=true。")
            if "user_turns" in params:
                if not isinstance(params["user_turns"], list):
                    raise WorkerError("invalid_request", "user_turns 须为宿主提供的原题数组。")
                if "user_turn_count" in params:
                    integer(params["user_turn_count"], len(params["user_turns"]), 2**53 - 1)
            elif "user_turn_count" in params:
                raise WorkerError("invalid_request", "user_turn_count 需与 user_turns 一同提供。")
            with self.jobs.database_read_scope():
                return progress(self.jobs, owner, **params)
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
        if method in ("candidate.author", "candidate.arrange", "candidate.fill"):
            from .authoring import apply_recipe
            return apply_recipe(self.jobs, owner, method, params, operation)
        if method == "candidate.change":
            from .authoring import change_arguments
            return self.jobs.change(owner, *change_arguments(params, operation))
        if method == "candidate.inspect":
            from .pilot_facts import pilot_topics
            request = params.get("request")
            can_project = (params.get("action") == "diagnostics" and isinstance(request, dict)
                           and request.get("view") in ("objective_draft", "revision_review"))
            fields(params, ("action",), ("request", "pilot_topics", "recheck") if can_project else ("request",))
            if params["action"] == "diagnostics":
                from .inspect_run import inspect_run
                if "recheck" in params:
                    fields(params["recheck"], ("locate_income",))
                    if params["recheck"]["locate_income"] is not True or params.get("pilot_topics") != ["impact"]:
                        raise WorkerError("invalid_request", "仅能在改稿影响对照中定位收入。")
                    return inspect_run(self.jobs, owner, request, pilot_topics=("impact",), locate_income=True)
                if "pilot_topics" in params:
                    return inspect_run(self.jobs, owner, request, pilot_topics=pilot_topics(params, ("impact",)))
                return inspect_run(self.jobs, owner, params.get("request", {}),
                                   repair_profiles=_PROFILE_RECOVERY.issubset(self.methods))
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
                            from genshin_app.equipment.composer import (
                                compose_equipment_plan,
                            )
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
            from .authoring import validate_write_arguments
            expected, op, review = validate_write_arguments(_edit_arguments, params, operation)
            return self.jobs.edit(owner, op, expected, params["plan"], include_damage_entry=review)
        if method == "candidate.preflight":
            from genshin_app.rotation_check import preflight_with_composition

            from .application_review import application_review
            from .effect_inventory import effect_inventory
            from .energy_sources import pending_energy_gap, preflight_energy_review
            from .equipment_sources import equipment_source_review
            from .factor_review import enemy_reductions
            from .field_areas import field_area_review
            from .hit_review import order_review
            from .panel_review import declared_roll_conflicts
            from .publication_review import publication_review
            from .rotation_advice import action_inputs, shortfall_window
            from .talent_review import talent_review
            from .weapon_triggers import weapon_trigger_review
            fields(params, optional=("source_effects",))
            if "source_effects" in params and (params["source_effects"] is not True or
                    not {"candidate.arrange", "candidate.inspect"}.issubset(self.methods)):
                raise WorkerError("invalid_request", "预检的可选 source_effects 只接受布尔真。")
            draft = self.jobs.candidate(owner)
            if draft["plan"] is None:
                raise WorkerError("candidate_empty", "请先导入或编写候选。")
            # Reuse validated definitions only within this preflight of the pinned database.
            from genshin_db.equipment_queries import equipment_read_session

            snapshot = equipment_read_session(self.database) if self.jobs.immutable_database else nullcontext()
            with self.jobs.database_read_scope(), snapshot:
                from .domain_state import workspace
                with workspace(self.jobs, owner, draft["revision"]) as session:
                    try:
                        check, report = preflight_with_composition(
                            draft["plan"], self.database, candidate_session=session)
                    except PlanError as exc:
                        from .buff_corrections import missing_manual_refs
                        from .run_diagnostics import (
                            optional_profile_recovery,
                            schema_error,
                        )
                        refs = missing_manual_refs(draft["plan"]) if not exc.details else None
                        if not refs:
                            if isinstance(exc.details, list) and _PROFILE_RECOVERY.issubset(self.methods):
                                error = schema_error(exc)
                                optional_profile_recovery(error.details, draft["plan"], draft["revision"])
                                raise error from exc
                            raise
                        error = schema_error(exc)
                        error.details.update(manual_refs=refs, revision=draft["revision"])
                        raise error from exc
                levels = talent_review(draft["plan"], self.jobs)
                from .selected_rules import selected_rules
                loaded = [] if params.get("source_effects") else None
                rules = selected_rules(draft["plan"], self.database, loaded=loaded)
                publication = publication_review(draft["plan"], self.database)
                resources = weapon_trigger_review(draft["plan"], self.database)
            areas = field_area_review(draft["plan"].get("mechanics_model"))
            applications = application_review(draft["plan"])
            energy_review = preflight_energy_review(draft["plan"], check)
            gap = pending_energy_gap(report, check)
            window = shortfall_window(check)
            inputs = action_inputs(draft["plan"])
            order = order_review(draft["plan"].get("mechanics_model"))
            conflicts = declared_roll_conflicts(draft["plan"])
            reductions = enemy_reductions(draft["plan"].get("manual_template"))
            equipment = equipment_source_review(draft["plan"])
            inventory = effect_inventory(draft["plan"], report)
            line = None
            if loaded and rules:
                from .source_parts import preflight_line
                line = preflight_line(draft["plan"], loaded, draft)
            return {"revision": draft["revision"], "input_sha256": draft["input_sha256"], "preflight": check,
                    **({"source_effects": line} if line else {}),
                    **({"effect_inventory": inventory} if inventory else {}),
                    **({"action_inputs": inputs} if inputs else {}),
                    **({"shortfall_window": window} if window else {}),
                    **({"pending_energy_gap": gap} if gap else {}),
                    **({"enemy_reductions": reductions} if reductions else {}),
                    **({"equipment_sources": equipment} if equipment else {}),
                    **({"publication_review": publication} if publication else {}),
                    **({"declared_roll_conflicts": conflicts} if conflicts else {}),
                    **({"talent_review": levels} if levels else {}),
                    **({"selected_rules": rules} if rules else {}),
                    **({"event_order": order} if order else {}),
                    **({"application_review": applications} if applications else {}),
                    **({"energy_review": energy_review} if energy_review else {}),
                    **({"weapon_trigger_review": resources} if resources else {}),
                    **({"field_areas": areas} if areas else {})}
        if method == "run.submit":
            from .authoring import validate_write_arguments
            args = validate_write_arguments(_submit_arguments, params, operation)
            return self.jobs.submit(owner, operation, **args)
        if method in ("run.get", "run.cancel"):
            fields(params, ("run_id",))
            run = identifier(params["run_id"])
            if method == "run.get":
                return self.jobs.get(owner, run, repair_profiles=_PROFILE_RECOVERY.issubset(self.methods))
            return self.jobs.cancel(owner, run, identifier(operation))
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
        if view in ("runtime_guide", "energy_origins", "attack_origins", "counter_origins"):
            from .runtime_reference import (
                attack_origins,
                counter_origins,
                energy_origins,
                runtime_guide,
            )
            fields(params, ("view",), ("request",))
            query = params.get("request", {})
            if view == "attack_origins":
                return attack_origins(self.database, query)
            if view == "counter_origins":
                return counter_origins(self.database, query)
            return runtime_guide(query) if view == "runtime_guide" else energy_origins(self.database, query)
        if view in ("runtime", "panel", "character_input", "mechanics", "edit_contract"):
            fields(params, ("view",), ("request",))
            request = params.get("request", {})
            if not isinstance(request, dict):
                raise ValueError("request")
            from genshin_app.gui.ports.equipment import EquipmentGuiPort
            api = EquipmentGuiPort(self.jobs.root, self.database, manager_provider=lambda: None)
            if view == "runtime":
                from .runtime_reference import runtime_call
                return runtime_call(api, request)
            if view == "panel":
                from genshin_db.queries import equipment_read_session

                from .panel_selection import panel_selection_fingerprint

                with equipment_read_session(self.database):
                    response = api.equipment_reference_panel(request)
                    if response.get("code") == 0:
                        response["panel_selection_fingerprint"] = panel_selection_fingerprint(self.database, response["data"])
                    return response
            if view == "character_input":
                fields(request, ("db_character_id",), ("level", "version_line"))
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
        if view == "catalog":
            from genshin_db.catalog_query import query_catalog, validate_catalog_request
            fields(params, ("view", "request"))
            try:
                validate_catalog_request(params["request"])
            except (TypeError, ValueError) as exc:
                raise WorkerError("invalid_request", "catalog 的 request 须含 kind（character、weapon、artifact_set）和"
                                  "非空 query，可加 page、page_size（1～30）、version_line。") from exc
            return query_catalog(self.database, params["request"])
        if view == "search":
            from genshin_db.catalog_query import LIMITS, query_catalog
            fields(params, ("view", "q"))
            response = search(self.database, identifier(params["q"]))
            response["matching"] = "按名称查角色、技能、命座与图鉴装备。机制正文请按角色查 context_summary。"
            # Preserve the legacy character, skill and constellation response.
            # Equipment can share a substring with one of those. Keep every
            # match in the page and require the caller to choose by ID.
            phrase = response["q"]
            if len(phrase) <= LIMITS["query_chars"]:
                for family, output in (("weapon", "weapons"), ("artifact_set", "artifact_sets")):
                    catalog = query_catalog(self.database, {"kind": family, "query": phrase, "page_size": 10})
                    response[output] = catalog["items"]
                    response[output + "_total"] = catalog["total"]
            else:
                response["equipment_search"] = "请给出不超过 128 字的武器或套装检索词。"
            return response
        if view == "characters":
            fields(params, ("view",), ("q", "page", "page_size"))
            return list_characters(self.database, name=identifier(params["q"]) if "q" in params else None,
                                   page=integer(params.get("page", 1), 1, 2**31 - 1),
                                   page_size=integer(params.get("page_size", 20), 1, 100))
        if view == "appendix":
            from genshin_app.public_appendix_query import read_appendix
            fields(params, ("view", "request"))
            return read_appendix(self.database, params["request"])
        if view == "character_appendices":
            from .character_appendices import read_character_appendices
            fields(params, ("view", "request"))
            return read_character_appendices(self.database, params["request"])
        if view == "registry":
            from genshin_engine.registry import REACTION_TYPES, get_registry
            fields(params, ("view",), ("request",))
            fields(params.get("request", {}), optional=("zone",))
            registry = get_registry()
            registry["reaction_types"] = list(REACTION_TYPES)
            rows = registry["benefit_types"]
            registry["zones"] = sorted({item["zone"] for item in rows})
            if "zone" in params.get("request", {}):
                zone = identifier(params["request"]["zone"])
                if zone not in registry["zones"]:
                    raise WorkerError("invalid_request", "请按 registry.zones 选择收益乘区。",
                                      details={"available": registry["zones"]})
                registry["benefit_types"] = [item for item in rows if item["zone"] == zone]
                registry["selected_zone"] = zone
            return registry
        if view == "panel_options":
            from .panel_options import read_panel_options
            fields(params, ("view", "request"))
            return read_panel_options(self.database, params["request"])
        if view == "reaction_profiles":
            from .reaction_profiles import read_reaction_profiles
            fields(params, ("view",), ("request",))
            fields(params.get("request", {}))
            return read_reaction_profiles(self.database)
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
            fields(params, ("view",), ("request",))
            request = params.get("request", {})
            fields(request, optional=("character_ids",))
            selected = request.get("character_ids", [])
            if "character_ids" in request and (not isinstance(selected, list) or not 1 <= len(selected) <= 16):
                raise WorkerError("invalid_request", "角色筛选请给 1 至 16 个数据库整数编号。")
            ids = {integer(value, 1, 2**31 - 1) for value in selected}
            with equipment_read_session(self.database):
                catalog, proof = load_database_capability_catalog(self.database)
                from .rule_sources import qualification_sources
                sources = qualification_sources(self.database, catalog, ids) if catalog and proof and ids else None
            if not catalog or not proof:
                raise WorkerError("database_qualification_missing", "数据库缺少所需的已审阅资格目录。", retry="check_installation")
            authority = ("signed_pair" if proof["signed_pair"] else
                         "verified_bundled_catalog" if is_frozen() else "development_manifest")
            entries = [row for row in catalog["entries"] if not ids or row["character_id"] in ids]
            return {"qualified": True, "database_release_id": proof["manifest"]["database_release_id"],
                    "authority": authority, "fingerprint": catalog["content_hash"], "catalog": catalog_summary(catalog),
                    "entries": entries, **({"rule_sources": sources} if sources else {}),
                    "not_listed": sorted(ids.difference(row["character_id"] for row in entries)),
                    "reading": "qualified 表示目录通过校验。按角色编号、形态、runtime_support_status 及标签分别核对。"
                               "native_reaction_qualification 是反应替换资格，native_direct_damage 只允许条件直伤。"
                               "启用模型时 provider_ids 填在队且有该替换资格者的方案角色 ID。"}
        if view == "capabilities":
            from genshin_app.public_appendix_query import appendix_query_contract
            from genshin_db.catalog_query import catalog_capabilities
            from genshin_db.context_query import context_request_schema

            from .character_appendices import character_appendices_contract
            from .panel_options import panel_options_contract
            from .reaction_profiles import reaction_profiles_contract

            fields(params, ("view",))
            return {"views": ["meta", "search", "catalog", "characters", "context", "appendix", "character_appendices",
                              "reaction_profiles", "qualification", "capabilities",
                              "runtime", "runtime_guide", "energy_origins", "attack_origins", "counter_origins",
                              "panel", "panel_options", "registry", "character_input", "mechanics", "edit_contract"],
                    "runtime_guide": "request.action 查运行资料写法。省略 request 查目录。",
                    "energy_origins": "给整数 character_id 和 constellation 查产球。可达引用和同源候选分开翻页，先核实触发分支。",
                    "attack_origins": "给 character_id 和实际 constellation 查原始攻击节点、附着规则和计数标签。",
                    "counter_origins": "给 character_id 和实际 constellation 查计数和进度来源，再按 detail_request 看增加与延迟。",
                    "context_request_schema": context_request_schema(), "appendix": appendix_query_contract(),
                    "qualification": "省略 request 返回完整资格目录，也可传 request.character_ids 数据库整数编号数组。",
                    "character_appendices": character_appendices_contract(),
                    "panel_options": panel_options_contract(),
                    "registry": {"request": {"zone": "可选，按对应乘区筛选收益类型"},
                                 "description": "直接读取当前引擎的伤害和收益编号、适用方式、精确单位及反应名称。"},
                    "catalog": catalog_capabilities(), "reaction_profiles": reaction_profiles_contract()}
        raise WorkerError("unsupported_query", "请用 capabilities 查看可用资料查询。")

    def document_bytes(self, owner, source):
        if "operation_id" in source:
            fields(source, ("operation_id",))
            return self.documents.selected_bytes(owner, identifier(source["operation_id"]))
        fields(source, ("revision",))
        return self.documents.draft_bytes(
            owner, integer(source["revision"], 1, 2**53 - 1))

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
        key, result, receipt, validation, prefix, lineage, calculated = self.jobs.reviewed_calculation(owner, run)
        if resource:
            from genshin_app.agent_chat.native_tool_receipt import (
                DIRECT_RESULT_MAX_BYTES,
            )
            from genshin_app.agent_chat.tools import page
            report = calculated.get("report")
            data = {"calculated": calculated, "report": report,
                    "default_assistance": (report or {}).get("default_assistance")}[resource]
            if data is None:
                raise WorkerError("review_resource_missing", "本次保存的计算没有这项记录。可省略 request 查看摘要，或读取 report。")
            return {**page(data, resource, pointer, offset, limit, byte_budget=DIRECT_RESULT_MAX_BYTES),
                    "run_id": run, "artifact_sha256": key[1]}
        page = {**api._project_review(result, receipt, validation, prefix, parsed, lineage), "artifact_sha256": key[1]}
        # Only the first unfiltered summary describes the complete saved window.
        summary = parsed[0] == "summary" and parsed[1] == 0 and not parsed[3]
        if summary or parsed[0] == "hits" and page.get("items"):
            from .effect_evidence import add_evidence
            add_evidence(page, calculated, run, summary=summary, max_bytes=api.MAX_RESPONSE_BYTES)
        return page
