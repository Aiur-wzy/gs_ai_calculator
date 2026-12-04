"""Per-workspace reopen references. Only remember paths the user actually opened.

A reference grants a checked read of the exact bytes previously selected. It
does not authorize overwriting a file, opening a replacement, or a model tool.
"""
import base64
import hashlib
from pathlib import Path
import time


class RecentFiles:
    def __init__(self, jobs, owner):
        self.jobs, self.owner = jobs, owner
        with jobs.connection() as conn:
            conn.execute("""CREATE TABLE IF NOT EXISTS editor_recent(
                owner TEXT NOT NULL, ref TEXT NOT NULL, path TEXT NOT NULL,
                sha TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
                opened INTEGER NOT NULL, PRIMARY KEY(owner, ref))""")

    def remember(self, path, sha, kind, title):
        ref = hashlib.sha256((str(path) + "\0" + sha).encode()).hexdigest()
        with self.jobs.connection() as conn:
            conn.execute("INSERT OR REPLACE INTO editor_recent VALUES(?,?,?,?,?,?,?)",
                         (self.owner, ref, str(path), sha, kind, str(title or path.name)[:100], time.time_ns()))
            conn.execute("""DELETE FROM editor_recent WHERE owner=? AND ref NOT IN
                (SELECT ref FROM editor_recent WHERE owner=? ORDER BY opened DESC,ref LIMIT 12)""",
                         (self.owner, self.owner))
        return ref

    def list(self):
        with self.jobs.connection() as conn:
            return {"code": 0, "data": [dict(row) for row in conn.execute(
                "SELECT ref,sha,kind,title FROM editor_recent WHERE owner=? ORDER BY opened DESC,ref", (self.owner,))]}

    def forget(self, ref):
        with self.jobs.connection() as conn:
            conn.execute("DELETE FROM editor_recent WHERE owner=? AND ref=?", (self.owner, ref))
        return {"code": 0, "data": {}}

    def read(self, editor, ref, mode):
        if mode not in ("open", "axis", "copy"):
            raise ValueError("recent mode")
        with self.jobs.connection() as conn:
            row = conn.execute("SELECT path,sha,kind FROM editor_recent WHERE owner=? AND ref=?",
                               (self.owner, ref)).fetchone()
        error = {"code": 1, "reason": "recent_changed",
                 "message": "这份文件已移动、发生变化或记录已移除。请重新选择文件，当前内容已保留。"}
        if not row or (mode != "open" and row["kind"] != "report"):
            return error
        path = Path(row["path"])
        try:
            if path.resolve(strict=True) != path or not path.is_file():
                return error
            if mode == "open":
                with path.open("rb") as stream:
                    if hashlib.file_digest(stream, "sha256").hexdigest() != row["sha"]:
                        return error
                editor.grants[path] = ("open", row["sha"])
                return {"code": 0, "data": {"path": str(path)}}
            if path.stat().st_size > 96 * 1024 * 1024:
                return {"code": 1, "reason": "preview_size", "message": "这份计算包超过快速看轴的容量。仍可从报告页查看。"}
            raw = path.read_bytes()
        except (OSError, RuntimeError):
            return error
        if hashlib.sha256(raw).hexdigest() != row["sha"]:
            return error
        if mode == "copy":
            # Reuse the native reader for validation and exact input extraction.
            # A historical calculation never confers a live calculation receipt.
            import json
            package = json.loads(raw)
            plan = package.get("calculated", {}).get("plan")
            if not isinstance(plan, dict) or plan.get("kind") != "genshin-plan":
                return {"code": 1, "reason": "no_native_input", "message": "这份历史报告不含可复制的原生方案。"}
            plan.update(resolution={"state": "pending"}, resolved_template=None)
            raw = json.dumps(plan, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
        return {"code": 0, "data": {"bytes": base64.b64encode(raw).decode()}}
