"""Bounded, lossless editor messages across the small Host and worker frames."""
import base64
import hashlib
import json
import re
import tempfile
import time

from genshin_app.gui.document_transport import MAX_BYTES
from .editor import Editor, problem
from .protocol import WorkerError, fields, identifier, integer

CHUNK = 384 * 1024


class EditorExchange:
    def __init__(self, jobs):
        self.jobs = jobs
        self.editors = {}
        self.transfers = {}

    def drop(self, key):
        item = self.transfers.pop(key, None)
        if item:
            item["file"].close()

    def close(self):
        for key in list(self.transfers):
            self.drop(key)
        self.editors.clear()

    def request(self, owner, params, *, grant=False):
        if owner not in self.editors:
            self.editors[owner] = Editor(self.jobs, owner)
        editor = self.editors[owner]
        if grant:
            fields(params, ("action", "path"))
            return editor.grant(params["action"], params["path"])
        now = time.monotonic()
        for key, item in list(self.transfers.items()):
            if now - item["touched"] > 300:
                self.drop(key)
        key = (owner, identifier(params.get("ticket")))
        op = params.get("op")
        if op == "call":
            fields(params, ("op", "ticket", "method", "sha", "data"))
            raw = base64.b64decode(params["data"], validate=True)
            if len(raw) > CHUNK:
                raise ValueError("chunk")
            self.request(owner, dict(op="begin", ticket=key[1], method=params["method"],
                                     total=len(raw), sha=params["sha"]))
            try:
                stream = self.transfers[key]["file"]
                stream.write(raw)
                result = self.request(owner, dict(op="execute", ticket=key[1]))
                if result["total"] <= CHUNK:
                    result = self.request(owner, dict(op="read", ticket=key[1], offset=0))
                    self.drop(key)
                return result
            except BaseException:
                self.drop(key)
                raise
        if op == "drop":
            self.drop(key)
            return {"closed": True}
        if op == "begin":
            fields(params, ("op", "ticket", "method", "total", "sha"))
            if key in self.transfers or len(self.transfers) >= 24:
                raise WorkerError("transfer_busy", "传输仍在进行。")
            total = integer(params["total"], 2, MAX_BYTES)
            if not re.fullmatch("[0-9a-f]{64}", identifier(params["sha"])):
                raise ValueError("sha")
            method = identifier(params["method"])
            self.transfers[key] = dict(method=method, total=total, sha=params["sha"], touched=now,
                                       file=tempfile.SpooledTemporaryFile(2**20, dir=editor.root), result=False)
            return {"received": 0}
        item = self.transfers.get(key)
        if not item:
            raise WorkerError("transfer_expired", "传输已结束或连接已切换，请核对保存状态后重试。")
        item["touched"] = now
        stream = item["file"]
        if op == "read" and item["result"]:
            fields(params, ("op", "ticket", "offset"))
            offset = integer(params["offset"], 0, item["total"])
            stream.seek(offset)
            raw = stream.read(CHUNK)
            return {"offset": offset, "total": item["total"], "sha": item["sha"],
                    "data": base64.b64encode(raw).decode("ascii")}
        if item["result"]:
            raise ValueError("already executed")
        if op == "write":
            fields(params, ("op", "ticket", "offset", "data"))
            raw = base64.b64decode(params["data"], validate=True)
            if (integer(params["offset"], 0, item["total"]) != stream.tell()
                    or not 0 < len(raw) <= CHUNK or stream.tell() + len(raw) > item["total"]):
                raise ValueError("chunk")
            stream.write(raw)
            return {"received": stream.tell()}
        if op != "execute" or stream.tell() != item["total"]:
            raise ValueError("incomplete")
        fields(params, ("op", "ticket"))
        stream.seek(0)
        raw = stream.read()
        if hashlib.sha256(raw).hexdigest() != item["sha"]:
            self.drop(key)
            raise WorkerError("transfer_mismatch", "传输内容校验失败，本次操作没有执行。")
        # Consume the request before doing any work. A lost reply never replays a write.
        self.transfers.pop(key)
        try:
            try:
                response = editor.execute(item["method"], raw.decode())
            except WorkerError as exc:
                response = problem(exc.code, str(exc))
            except (ValueError, TypeError, IndexError, KeyError, OSError):
                response = problem("editor_operation_failed", "操作未完成。请核对输入、文件位置和实际保存状态。")
            del raw
            out = json.dumps(response, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
            if len(out) > MAX_BYTES:
                raise WorkerError("editor_output_limit", "返回内容超过传输上限，请核对文件或缩小读取范围。")
            stream.seek(0)
            stream.truncate()
            stream.write(out)
            item.update(result=True, total=len(out), sha=hashlib.sha256(out).hexdigest(), touched=time.monotonic())
            self.transfers[key] = item
            return {"total": len(out), "sha": item["sha"]}
        except BaseException:
            stream.close()
            raise
