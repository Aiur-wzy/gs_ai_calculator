"""Version one of the length-prefixed host/worker protocol."""
from __future__ import annotations

import json
import math
import struct

from genshin_app.equipment.files import json_bytes

VERSION = 1
MAX_FRAME = 12 * 1024 * 1024
HELLO_LIMIT = 16 * 1024
MAX_DEPTH = 96


class WorkerError(ValueError):
    def __init__(self, code, message, *, retry="correct_request", details=None):
        super().__init__(message)
        self.code = code
        self.retry = retry
        self.details = details or {}


class ArgumentError(WorkerError):
    """A protocol validator rejected a field. The caller alone knows the write phase."""


def fields(params, required=(), optional=()):
    if (not isinstance(params, dict) or set(required) - params.keys()
            or params.keys() - set(required) - set(optional)):
        raise ArgumentError("invalid_request", "请求字段不完整或包含未支持的字段。",
                            details={"required": list(required), "optional": list(optional)})


def identifier(value):
    if not isinstance(value, str) or not 0 < len(value) <= 256 or not value.isprintable():
        raise ArgumentError("invalid_request", "标识必须为 1 至 256 个可显示字符。")
    return value


def integer(value, minimum, maximum):
    if type(value) is not int or not minimum <= value <= maximum:
        raise ArgumentError("invalid_request", "整数参数超出范围。",
                            details={"minimum": minimum, "maximum": maximum})
    return value


def _object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result


def _constant(_):
    raise ValueError("non-finite number")


def decode_request(raw):
    try:
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=_object, parse_constant=_constant)
        stack = [(value, 0)]
        while stack:
            item, depth = stack.pop()
            if depth > MAX_DEPTH or isinstance(item, float) and not math.isfinite(item):
                raise ValueError("JSON bounds")
            if isinstance(item, dict):
                stack.extend((child, depth + 1) for child in item.values())
            elif isinstance(item, list):
                stack.extend((child, depth + 1) for child in item)
        return value
    except (ValueError, UnicodeError, RecursionError, OverflowError) as exc:
        raise WorkerError("invalid_json", "请使用格式正确且层数在限制内的 UTF-8 JSON。") from exc


def _read(stream, n):
    buf = bytearray()
    while len(buf) < n:
        part = stream.read(n - len(buf))
        if not part:
            if buf:
                raise EOFError("incomplete frame")
            return b""
        buf.extend(part)
    return bytes(buf)


def read_frame(stream, maximum=MAX_FRAME):
    header = _read(stream, 4)
    if not header:
        return None
    length, = struct.unpack(">I", header)
    if not 0 < length <= maximum:
        raise EOFError("invalid frame length")
    raw = _read(stream, length)
    if not raw:
        raise EOFError("incomplete frame")
    return raw


def write_frame(stream, value):
    raw = json_bytes(value)
    if len(raw) > MAX_FRAME and value.get("ok") is True:
        # A private projection must never replace a valid answer with an
        # oversized-frame error. Only the reserved outer field is optional.
        data = value.get("data")
        private = {"pilot_facts", "source_effects"}
        if isinstance(data, dict) and private.intersection(data):
            public = {k: v for k, v in data.items() if k not in private}
            raw = json_bytes({**value, "data": public})
    if len(raw) > MAX_FRAME:
        raw = json_bytes(failure(value.get("request_id"),
            WorkerError("response_too_large", "请缩小查询范围或分块读取工件。")))
    stream.write(struct.pack(">I", len(raw)) + raw)
    stream.flush()


def failure(request_id, exc):
    return {"protocol": VERSION, "request_id": request_id, "ok": False, "error": {
        "code": exc.code, "message": str(exc), "retry": exc.retry, "details": exc.details}}
