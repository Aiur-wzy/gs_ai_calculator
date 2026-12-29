"""Retain repairable calculation issues in the owning run, never the input tree or a result."""
from __future__ import annotations

import json
import math
import re
import traceback
from pathlib import Path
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
_PROFILE = re.compile(r'mechanics_model\.special_reaction_events(?:\.(\d+)|\[(\d+)\])'
                      r'\.ability_profile\.profile_content_hash')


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


def _public_issues(source, maximum=MAX_ISSUES):
    rows = _issues(source)
    issues, size = [], 0
    for item in rows[:maximum]:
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
    return {"issues": issues, "issue_count": len(rows), "omitted": len(rows) - len(issues)}


def schema_error(error, *, prewrite=True):
    """Expose the same bounded repair locations for preflight and native edits."""
    details = _public_issues(error.details, 8)
    message = _field(str(error)) or "请检查原生输入。"
    if details["issues"]:
        first = details["issues"][0]
        path = first.get("path") or first.get("field")
        if isinstance(path, str):
            details["path"] = path
            message = f"{message}（{path}）{first.get('message', '')}"
    if prewrite:
        details["writes"] = False
    return WorkerError(error.reason, message[:384], details=details)


def optional_profile_recovery(details, plan, revision):
    """Keep the original diagnostic even if its optional explanation fails."""
    try:
        return profile_recovery(details, json.loads(plan) if isinstance(plan, bytes) else plan, revision)
    except Exception:  # noqa: BLE001 - no enrichment can prevent the original failure from being read
        return None


def profile_recovery(details, plan, revision):
    """Annotate only a uniquely identified, current, manually authored profile."""
    from .assistance import READ
    from .fill_events import DIRECT_PROFILES

    if "gs_hash_input" not in READ or not isinstance(details, dict):
        return
    rows = (plan.get("mechanics_model") or {}).get("special_reaction_events")
    if not isinstance(rows, list):
        return
    updates = []
    for issue in details.get("issues", [])[:8]:
        match = _PROFILE.fullmatch(issue.get("path") or "")
        if not match:
            continue
        index = int(match[1] or match[2])
        event = rows[index] if index < len(rows) else None
        if not isinstance(event, dict) or event.get("kind") not in DIRECT_PROFILES:
            continue
        identity, kind, profile = event.get("id"), event["kind"], event.get("ability_profile")
        if (not _code(identity, None) or issue.get("event_id", identity) != identity
                or sum(isinstance(r, dict) and r.get("id") == identity for r in rows) != 1
                or not isinstance(profile, dict) or profile.get("authority") != "explicit_assumption"
                or profile.get("status") != "assumed"):
            continue
        schema, make_hash, _ = DIRECT_PROFILES[kind]
        content = profile.get("profile_content_hash")
        if not set(schema["required"]).difference({"profile_content_hash"}).issubset(profile):
            continue
        if issue.get("code") == "schema":
            if content is not None:
                continue
        elif (issue.get("code") != kind.removesuffix("_damage") + "_profile_hash" or not isinstance(content, str)
              or make_hash(profile) == content):
            continue
        pointer = f"/mechanics_model/special_reaction_events/{index}/ability_profile"
        patch = {"op": "replace" if "profile_content_hash" in profile else "add", "path": pointer + "/profile_content_hash"}
        updates.append((issue, {"event_id": identity, "profile_pointer": pointer,
                                "hash_kind": kind + "_profile", "hash_patch": patch}))
    if not updates:
        return
    hint = (f"在同一文档用 gs_candidate，expected_revision={revision}。先用 read 将 request.pointer 设为"
            "对应问题的 profile_pointer，按 event_id 核对完整 ability_profile、等级、倍率及面板。"
            "用 assist，request.name=gs_hash_input，request.arguments 中 kind 取对应 hash_kind，"
            "value 传完整当前档案。将 operation.data.content_hash 填到该条 hash_patch 的 value，"
            "放入 patch 的 request.operations 数组，先传顶层 preview=true。核对后去掉 preview 提交，"
            "用新稿回执复算。摘要不证明游戏条件成立。")
    if len(json_bytes(details)) + len(json_bytes([v for _, v in updates])) + len(hint.encode()) > MAX_BYTES:
        return
    for issue, facts in updates:
        issue.update(facts)
    details.update(revision=revision, recovery=hint)
    return hint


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
        details.update(_public_issues(original.details))
        message = _field(str(original)) or '请核对本次计算使用的输入。'
        if details["issues"]:
            message = str(details["issues"][0].get('message') or message)
        next_step = '核对本次输入摘要和当前方案。先修正列出的字段，重新检查后再提交。'
        if any(row.get("code") == "element_mismatch" for row in details["issues"]):
            next_step = ("查 preflight 的 application_review。命中不附着时也要指定相同元素的 none 档案。"
                         "核实后预览 nonapplying_splits。改成 apply 或落空会改变计算。")
        elif any(row.get("code") == "direct_stellar_area_unbound" for row in details["issues"]):
            next_step = ("用 preflight 核对 field_areas。普通附着省略 area_id 时使用 battlefield.primary。"
                         "若区域匹配，检查报错命中前的雷冰附着、反应资格和同刻事件顺序，确认已经建域。")
    else:
        ref = record_fault(root, original)
        details['diagnostic_id'] = ref
        message = '计算过程出现异常。' + ('本机诊断编号 ' + ref if ref else '本机未能写入诊断记录。')
        next_step = '请保留计算编号和错误信息，检查组件状态。'
    return 'failed', {'error': {'code': code, 'message': message, 'details': details, 'next': next_step}}
