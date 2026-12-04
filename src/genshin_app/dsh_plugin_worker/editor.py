"""Official desktop adapter. Only the authenticated interactive Host owns this port."""
from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path
import time

from genshin_app.gui import document_transport as wire
from genshin_app.gui.ports.database import DatabaseGuiPort
from genshin_app.gui.ports.document import DocumentGuiPort
from genshin_app.gui.ports.equipment import EquipmentGuiPort
from genshin_app.version import APP_VERSION

from genshin_app.equipment.schema import PlanError
from . import editor_files
from .editor_recent import RecentFiles
from .protocol import WorkerError

# These names are shared with the standalone editor. Never dispatch a renderer
# supplied attribute directly. In particular, no embedded session, window,
# release, implicit export destination or arbitrary filesystem interface.
DB = """get_display_catalog db_overview db_capabilities list_weapons weapon_detail
weapon_stats list_artifact_sets artifact_set_detail list_artifacts artifact_detail
artifact_main_props artifact_substats artifact_main_stats equip_affix_detail
list_characters character_detail search_data list_annotations""".split()
DOC = """get_enums whiteboard_capabilities whiteboard_new whiteboard_validate
whiteboard_load whiteboard_save whiteboard_handoff whiteboard_read_result
whiteboard_apply_equipment inspect_plan_file new_template load_template save_template
run_calc rotation_capabilities check_rotation load_rotation_model export_result""".split()
EQUIP = """plan_capabilities action_capacity_model_candidates action_admission_model_candidates
action_admission_preview whiteboard_action_admission_model_candidates
whiteboard_action_capacity_model_candidates new_plan enable_mechanics assemble_attack_source
assemble_periodic_source mechanics_capabilities validate_mechanics_model query_context
equipment_reference_panel query_runtime load_plan save_plan compose_equipment_plan
prepare_attribute_review preview_equipment_edit apply_data_update detach_character
prepare_character_input character_panel_basis run_plan_calc inspect_calculation_diagnostics
export_viewed_report read_viewed_report export_resolved_plan""".split()
READ = dict.fromkeys(("whiteboard_load", "inspect_plan_file", "open_saved_calculation",
                     "load_template", "load_rotation_model", "load_plan"), 0)
READ["whiteboard_read_result"] = 1
READ["editor_read_draft"] = 0
WRITE = {"editor_deliver": 0, "editor_save_draft": 0, "save_plan": 0, "whiteboard_save": 0, "save_template": 0, "whiteboard_handoff": 1,
         "export_formula_workbook": 0, "export_viewed_report": 2, "export_resolved_plan": 1, "export_result": 3}


def ok(data):
    return {"code": 0, "data": data}


def problem(reason, message):
    return {"code": 1, "reason": reason, "message": message}


def digest(path):
    if not path.exists():
        return None
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def named_path(value):
    if not isinstance(value, str) or not value or not Path(value).is_absolute():
        raise WorkerError("file_selection_required", "请在系统窗口选择文件。")
    return Path(value).resolve()


class Editor:
    def __init__(self, jobs, owner):
        self.jobs, self.owner = jobs, owner
        self.root = jobs.root / "editor" / hashlib.sha256(owner.encode()).hexdigest()
        self.root.mkdir(parents=True, exist_ok=True)
        self.grants = {}
        self.recent = RecentFiles(jobs, owner)
        self.history_only = jobs.database is None
        # Ports require an explicit path. An absent private path prevents a
        # history reader from silently selecting a machine-wide default.
        database = jobs.database or (self.root / "no-live-database")
        db = DatabaseGuiPort(database)
        doc = DocumentGuiPort(self.root, self.root / "plans", database, display_catalog=db.get_display_catalog)
        equipment = EquipmentGuiPort(self.root, database, manager_provider=lambda: None)
        self.actions = {name: getattr(port, name) for port, names in
                        ((db, DB), (doc, DOC), (equipment, EQUIP)) for name in names}
        def expected_export_sha(path):
            return self.grants[Path(path)][1]

        self.actions.update({
            "ping": lambda: ok({"app": "genshin_app", "version": APP_VERSION, "history_only": self.history_only, "recent_files": True}),
            "editor_initialized": lambda: ok({}), "get_startup_file": lambda: ok(None),
            "list_plans": doc.list_plans, "list_plan_details": doc.list_plan_details,
            "open_saved_calculation": lambda *a: doc.open_saved_calculation(*a, reports=equipment.viewed_reports),
            "export_formula_workbook": lambda path, plan, name="", session_id=None: equipment.export_formula_workbook(
                plan, name, None, selected_path=path, expected_file_sha=expected_export_sha(path)),
            "editor_import": self.import_copy, "editor_resume": self.resume, "editor_checkpoint": self.checkpoint,
            "editor_read_draft": lambda *a: ok(editor_files.read_draft(self, *a)),
            "editor_save_draft": lambda *a: ok(editor_files.save_draft(self, *a)),
            "editor_deliver": lambda *a: ok(editor_files.deliver(self, *a)),
            "editor_spaces": self.spaces, "editor_label": self.label,
            "editor_recent": self.recent.list, "editor_forget": self.recent.forget,
            "editor_reopen": lambda ref, mode: self.recent.read(self, ref, mode),
            "editor_manage_history": self.manage_history, "editor_history": self.history, "editor_share": jobs.share,
        })
        with jobs.connection() as conn:
            conn.execute("""CREATE TABLE IF NOT EXISTS editor_drafts(
                owner TEXT, revision INTEGER, created INTEGER, content BLOB, sha TEXT,
                PRIMARY KEY(owner,revision))""")

            from . import editor_history
            editor_history.initialize(conn)
            conn.execute("CREATE TABLE IF NOT EXISTS editor_labels(owner TEXT PRIMARY KEY, label TEXT NOT NULL)")

    def label(self, label):
        if not isinstance(label, str) or len(label) > 80:
            raise ValueError("label")
        with self.jobs.connection() as conn:
            conn.execute("INSERT OR REPLACE INTO editor_labels VALUES(?,?)", (self.owner, label.strip()))
        return ok({})

    def spaces(self):
        if not self.owner.startswith("desktop-editor:"):
            raise ValueError("workspace")
        with self.jobs.connection() as conn:
            rows = conn.execute("""SELECT d.owner,max(d.revision),max(d.created),coalesce(l.label,'')
                FROM editor_drafts d LEFT JOIN editor_labels l ON d.owner=l.owner
                WHERE d.owner LIKE 'desktop-editor:%' GROUP BY d.owner ORDER BY max(d.created) DESC,d.owner""")
            return ok([{"id": owner.split(":", 1)[1], "revision": rev, "created": created, "label": label}
                       for owner, rev, created, label in rows if re.fullmatch("desktop-editor:[a-f0-9-]{36}", owner)])

    def grant(self, action, value):
        path = named_path(value)
        if action == "directory":
            if not path.is_dir():
                raise ValueError("directory")
            path = path / ("拉表交付-" + str(time.time_ns()))
            self.grants[path] = ("directory", None)
            return ok({"path": str(path), "cancelled": False})
        if (action not in ("open", "save", "export") or path.suffix.lower() not in (".json", ".csv", ".xlsx")
                or (action == "open" and not path.is_file())):
            raise ValueError("file")
        sha = digest(path)
        self.grants[path] = (action, sha)
        return ok({"path": str(path), "cancelled": False, "file_sha": sha})

    def import_copy(self, value):
        # Copy selected inbox bytes into private storage. Never grant write access
        # to this historical source, even if the editor presses Ctrl+S.
        import base64
        raw = base64.b64decode(value, validate=True)
        path = self.root / (hashlib.sha256(raw).hexdigest() + ".json")
        if not path.exists():
            import tempfile
            with tempfile.NamedTemporaryFile(dir=self.root, delete=False) as tmp:
                tmp.write(raw)
            os.replace(tmp.name, path)
        if digest(path) != path.stem:
            raise ValueError("changed")
        return self.grant("open", str(path))

    def checkpoint(self, expected, draft):
        if type(expected) is not int or not isinstance(draft, dict):
            raise ValueError("draft")
        raw = json.dumps(draft, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
        sha = hashlib.sha256(raw).hexdigest()
        with self.jobs.connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT revision,sha FROM editor_drafts WHERE owner=? ORDER BY revision DESC LIMIT 1",
                               (self.owner,)).fetchone()
            latest = row[0] if row else 0
            if row and row[1] == sha:
                return ok({"revision": latest})
            if latest != expected:
                return problem("draft_changed", "另一窗口已保存更新的草稿。请先另存当前输入，再重新打开。")
            conn.execute("INSERT INTO editor_drafts VALUES(?,?,?,?,?)",
                         (self.owner, latest + 1, int(time.time()), raw, sha))
            conn.execute("DELETE FROM editor_drafts WHERE owner=? AND revision<=?", (self.owner, latest - 9))
        return ok({"revision": latest + 1})

    def history(self):
        from . import editor_history
        with self.jobs.connection() as conn:
            return ok(editor_history.entries(conn, self.owner))

    def manage_history(self, *args):
        from . import editor_history
        return editor_history.manage(self, *args)

    def resume(self, revision=None):
        from . import editor_history
        with self.jobs.connection() as conn:
            row = editor_history.read(conn, self.owner, revision)
        if not row:
            return ok({"revision": 0, "draft": None})
        if not editor_history.checked(row):
            return problem("draft_corrupt", "草稿未通过校验，请选其他恢复点。")
        return ok({"revision": row["revision"], "draft": json.loads(row["content"])})

    def execute(self, name, raw):
        if self.history_only and name not in (
            "ping", "get_enums", "get_startup_file", "editor_initialized", "list_plan_details", "list_plans",
            "plan_capabilities", "rotation_capabilities", "mechanics_capabilities", "editor_import",
            "editor_recent", "editor_reopen", "editor_forget",
            "editor_read_draft", "inspect_plan_file", "open_saved_calculation", "read_viewed_report", "export_viewed_report",
            "new_template", "new_plan", "whiteboard_capabilities", "inspect_calculation_diagnostics",
        ):
            return problem("database_required", "当前仅供查看历史计算包，请先配置或修复数据库。")
        if name not in self.actions:
            return problem("unsupported_editor_action", "当前工作台未提供这项操作。请检查组件版本。")
        wire._check_text(raw)
        args = json.loads(raw, object_pairs_hook=wire._unique_object, parse_constant=wire._reject_constant)
        if not isinstance(args, list):
            raise ValueError("args")
        wire._check_tree(args)
        read_index = READ.get(name)
        if name == "whiteboard_apply_equipment" and len(args) > 2 and args[2] is not None:
            read_index = 2
        if read_index is not None:
            path = named_path(args[read_index])
            if path not in self.grants or self.grants[path][0] == "directory":
                return problem("file_selection_required", "请用“打开”重新选择文件。")
            if digest(path) != self.grants[path][1]:
                return problem("file_conflict", "文件已变化，请重新选择。")
            args[read_index] = str(path)
        if name in WRITE:
            index = WRITE[name]
            if len(args) <= index or not args[index]:
                return problem("file_selection_required", "请先选择保存位置。")
            path = named_path(args[index])
            grant = self.grants.get(path)
            action = "directory" if name in ("whiteboard_handoff", "editor_deliver") else (
                "export" if name in ("export_result", "export_viewed_report", "export_formula_workbook", "editor_save_draft") else "save")
            if not grant or grant[0] != action:
                return problem("file_selection_required", "请使用“另存为”选择目标。打开的原件不会自动被覆盖。")
            args[index] = str(path)
            if action != "directory":
                if digest(path) != grant[1]:
                    return problem("file_conflict", "文件已被其他程序修改。请另存，或重新打开核对。")
                if name in ("save_plan", "save_template", "whiteboard_save"):
                    if len(args) == 2:
                        args.append(None)
                    if args[2] is None:
                        args[2] = grant[1]
            if name == "export_formula_workbook" and path.suffix.lower() != ".xlsx":
                raise ValueError("xlsx")
        try:
            from genshin_app.output_policy import history_reader_output_scope, worker_output_scope
            output = history_reader_output_scope(self.root) if self.history_only else worker_output_scope(self.jobs.database)
            from genshin_app.equipment.special_capability_authority import replay_release_scope
            with self.jobs.database_read_scope(), output, replay_release_scope(self.jobs.database):
                response = self.actions[name](*args)
        except PlanError as exc:
            response = {**problem(exc.reason, str(exc)), "details": getattr(exc, "details", None)}
        finally:
            if name in WRITE and action != "save":
                self.grants.pop(path, None)
        if name in WRITE and response.get("code") == 0 and action == "save":
            self.grants[path] = ("save", digest(path))
        kinds = {"open_saved_calculation": "report", "whiteboard_load": "board", "load_plan": "plan",
                 "load_template": "template", "save_plan": "plan", "whiteboard_save": "board", "save_template": "template"}
        if name in kinds and response.get("code") == 0:
            import sqlite3
            data = response.get("data") or {}
            plan = data.get("plan") or {}
            template = plan.get("manual_template") or data.get("template") or {}
            title = (data.get("board") or {}).get("title") or (template.get("meta") or {}).get("name")
            try:
                self.recent.remember(path, self.grants[path][1], kinds[name], title)
            except (OSError, sqlite3.Error):
                # The original file operation already completed. Never invite
                # a repeated save when the optional list cannot be persisted.
                response["recent_unavailable"] = True
        return response
