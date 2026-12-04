"""Retain repairable calculation issues in the owning run, never the input tree or a result."""
from __future__ import annotations

import math
from pathlib import Path
import re
import traceback
from uuid import uuid4

from genshin_app.agent_chat.native_text_safety import sanitize_public_text
from genshin_app.equipment.files import json_bytes
from genshin_app.equipment.schema import PlanError

from .protocol import WorkerError

# Replies can use the ordinary tool pagination. Bound the stored projection too:
# a repeated invalid input must not turn every status poll into a document transfer.
MAX_ISSUES = 256
MAX_BYTES = 128 * 1024
_FIELDS = ('path', 'field', 'code', 'message', 'action', 'expected', 'actual', 'binding_id', 'part_id')
_CODE = re.compile(r'[a-zA-Z][a-zA-Z0-9_.-]{0,127}')


def record_fault(root, exc):
    """Keep only file basenames and positions in the local diagnostic."""
    ref = uuid4().hex
    try:
        frames = [f"{Path(f.filename).name}:{f.lineno} {f.name}" for f in traceback.extract_tb(exc.__traceback__)[-12:]]
        (root / ("worker-fault-" + ref + ".txt")).write_text(
            "\n".join([type(exc).__name__, *frames]), encoding="utf-8")
    except OSError:
        return None
    return ref


def _code(value, fallback):
    return value if isinstance(value, str) and _CODE.fullmatch(value) else fallback


def _field(value):
    if type(value) in (int, bool) or type(value) is float and math.isfinite(value):
        return value
    if isinstance(value, str) and value:
        # Never slice first. Removing the start or end of a path can defeat redaction.
        if len(value) > 8192:
            return '内容过长，请在本地检查对应输入'
        safe = sanitize_public_text(value).encode('utf8', 'replace').decode('utf8')
        return safe if len(safe) <= 1024 else safe[:1023] + '…'
    return None


def _issues(source):
    if isinstance(source, list):
        return source
    if isinstance(source, dict):
        for key in ('missing_inputs', 'issues', 'errors'):
            if isinstance(source.get(key), list) and source[key]:
                return source[key]
        if 'path' in source or 'field' in source:
            return [source]
    return []


def describe_failure(root, exc):
    code = _code(getattr(exc, 'reason', None) or getattr(exc, 'code', None), 'calculation_failed')
    meta = getattr(exc, 'details', None)
    meta = meta if isinstance(meta, dict) else {}
    cause = _code(meta.get('cause_reason'), code)
    if code == 'calculation_cancelled' or cause == 'calculation_cancelled':
        return 'cancelled', {}
    details = {}
    if 'phase' in meta:
        details['phase'] = _code(meta['phase'], 'unknown')
    if 'cause_reason' in meta:
        details['cause_reason'] = cause
    for key in ('missing_input_count', 'limit', 'bytes', 'attempted'):
        if type(meta.get(key)) is int:
            details[key] = meta[key]
    # delivery.py wraps domain errors to keep the public CLI receipt short. Use
    # exactly its direct cause. A deeper exception may be unrelated or private.
    original = exc.__cause__ if code == 'delivery_failed' and exc.__cause__ is not None else exc
    if isinstance(original, (PlanError, WorkerError)):
        rows = _issues(original.details)
        issues, size = [], 0
        for item in rows[:MAX_ISSUES]:
            if not isinstance(item, dict):
                continue
            row = {key: value for key in _FIELDS if (value := _field(item.get(key))) is not None}
            # A free-form actual/expected string may be a user document. Keep
            # scalar measurements and short enum-like names only.
            for key in ('actual', 'expected'):
                if isinstance(row.get(key), str) and not _CODE.fullmatch(row[key]):
                    row.pop(key)
            if not row:
                continue
            size += len(json_bytes(row))
            if size > MAX_BYTES:
                break
            issues.append(row)
        details.update(issues=issues, issue_count=len(rows), omitted=len(rows)-len(issues))
        message = _field(str(original)) or '请核对本次计算使用的输入。'
        if issues:
            message = str(issues[0].get('message') or message)
        next_step = '核对本次输入摘要和当前方案。先修正列出的字段，重新检查后再提交。'
    else:
        ref = record_fault(root, original)
        details['diagnostic_id'] = ref
        message = '计算过程出现异常。' + ('本机诊断编号 ' + ref if ref else '本机未能写入诊断记录。')
        next_step = '请保留计算编号和错误信息，检查组件状态。'
    return 'failed', {'error': {'code': code, 'message': message, 'details': details, 'next': next_step}}
