"""Compare complete manual buff declarations before editing a detached candidate."""
from __future__ import annotations

import math
from collections import defaultdict
from copy import deepcopy

from genshin_app.agent_chat.sessions import MAX_NATIVE
from genshin_app.equipment.files import fingerprint, json_bytes
from genshin_app.equipment.schema import BUFF
from genshin_engine.constants import ENEMY_ZONES, MULTIPLICATIVE_ZONES
from genshin_engine.registry import BENEFIT_TYPES
from genshin_engine.v2_validation import check_v2

from .fill_events import _validate
from .protocol import WorkerError, fields, identifier, integer

_ROOT = "/buff_corrections"
_LIMIT = 1024
_GROUP_LIMIT = 64
_SCOPE = ("team", "frontline")
_EFFECT = ("id", "benefit_type_id", "value", "applies_to")
_HINT = ("仅统计手工增益的声明窗口。owner 是提供者，frontline 限制在场，指定人物用 team 和 target。"
         "乘算区填写完整乘数，小于 1 会降低该乘区。实算后另查 hit_matches。")


def _fail(message, path=_ROOT, code="invalid_buff_correction", **details):
    raise WorkerError(code, message, details={"writes": False, "path": path, **details})


def _text(value):
    return isinstance(value, str) and value.strip() and len(value) <= 256 and value.isprintable()


def _number(value):
    return type(value) in (int, float) and abs(value) < 2**53 and math.isfinite(value)


def _sources(plan):
    if (not isinstance(plan, dict) or plan.get("kind") != "genshin-plan" or plan.get("plan_version") != 3
            or not isinstance(plan.get("manual_template"), dict)):
        _fail("请先准备原生 v3 方案。", "/manual_template", "authoring_native_plan_required")
    rows = plan["manual_template"].get("buffs", [])
    if not isinstance(rows, list):
        _fail("请先核对手工增益数组。", "/manual_template/buffs")
    ids, groups = set(), defaultdict(list)
    for i, buff in enumerate(rows):
        path = f"/manual_template/buffs/{i}"
        if not isinstance(buff, dict) or not _text(buff.get("id")) or buff["id"] in ids:
            _fail("手工增益编号缺失、重复或过长，请先逐项核对。", path + "/id")
        ids.add(buff["id"])
        origin = buff.get("extensions")
        if not isinstance(origin, dict) or not all(_text(origin.get(k)) for k in ("owner", "source_id")):
            _fail("请先核对增益提供者 extensions.owner 和来源分项 extensions.source_id。", path + "/extensions")
        groups[origin["owner"], origin["source_id"]].append((i, buff))
    return groups


def _expected(index, buff):
    path = f"/manual_template/buffs/{index}"
    if ("scope" in buff and buff["scope"] not in _SCOPE or not isinstance(buff.get("source", ""), str)
            or buff.get("target") is not None and not _text(buff["target"])
            or not _number(buff.get("start")) or not _number(buff.get("end")) or not 0 <= buff["start"] < buff["end"]
            or not isinstance(buff.get("effects"), list) or not buff["effects"]):
        _fail("请先核对增益的起止、受益人和效果数组。", path)
    effects, ids = [], set()
    for j, effect in enumerate(buff["effects"]):
        spec = effect if isinstance(effect, dict) else {}
        key = spec.get("benefit_type_id")
        entry = BENEFIT_TYPES.get(key) if isinstance(key, str) else None
        if (not entry or any(spec.get(k) != entry[k] for k in ("zone", "stat"))
                or not _text(spec.get("id")) or spec["id"] in ids or not _number(spec.get("value"))
                or not isinstance(spec.get("applies_to"), dict)):
            _fail("请先检查效果编号、收益类型与 zone/stat、数值和适用范围。", f"{path}/effects/{j}")
        ids.add(spec["id"])
        effects.append({k: spec[k] for k in _EFFECT})
    return {"scope": buff.get("scope"), "target": buff.get("target"), "effects": effects}


def _windows(rows):
    return [{"id": b["id"], "start": b["start"], "end": b["end"]} for _, b in rows]


def _parts(rows, individual):
    # An explicit subset is never shortened. Split into independent, reusable ID lists instead.
    part, size = [], 0
    for row in rows:
        length = len(json_bytes(row[1]["id"])) + 1
        if part and (individual or size + length > 6 * 1024 or len(part) == _LIMIT):
            yield part
            part, size = [], 0
        part.append(row)
        size += length
    if part:
        yield part


def _groups(plan, filters, individual):
    for (owner, source), rows in _sources(plan).items():
        where = {"owner": owner, "source_id": source}
        if any(where[k] != v for k, v in filters.items()):
            continue
        exact = defaultdict(list)
        for row in rows:
            exact[json_bytes(_expected(*row))].append(row)
        for group in exact.values():
            separate = individual or len(exact) > 1 or len(group) > _LIMIT
            parts = _parts(group, individual) if separate else (group,)
            for part in parts:
                yield ({**where, "ids": [b["id"] for _, b in part]} if separate else where), part


def inspect_buff_groups(plan, request):
    fields(request, ("view",), ("where", "offset", "limit", "individual"))
    filters = request.get("where", {})
    fields(filters, optional=("owner", "source_id"))
    for item in filters.values():
        identifier(item)
    offset = integer(request.get("offset", 0), 0, 100_000)
    limit = integer(request.get("limit", 16), 1, 64)
    individual = request.get("individual", False)
    if type(individual) is not bool:
        _fail("individual 仅接受布尔值。", "/individual", "invalid_diagnostic_query")
    items, used, total, matched, sealed = [], 0, 0, 0, False
    for where, rows in _groups(plan, filters, individual):
        total += 1
        matched += len(rows)
        if total <= offset or len(items) >= limit or sealed:
            continue
        expected = _expected(*rows[0])
        semantics = [BENEFIT_TYPES[e["benefit_type_id"]]["value_semantics"] for e in expected["effects"]]
        windows = _windows(rows[:1] if len(rows) == 1 else (rows[0], rows[-1]))
        row = {"where": where, "expected_count": len(rows), "expected": expected, "value_semantics": semantics,
               "sample_windows": windows, "windows_omitted": len(rows) - len(windows)}
        size = len(json_bytes(row)) + 1
        if size + used > 24 * 1024:
            if not items:
                _fail("单个增益声明过大。请用 individual=true 分窗口查询，仍超限时用 read 和 patch 核对。",
                      "/manual_template/buffs", "diagnostic_result_too_large")
            sealed = True
            continue
        items.append(row)
        used += size
    if offset > total:
        _fail("请按 next_offset 翻页。", "/offset", "invalid_diagnostic_query")
    end = offset + len(items)
    return {"view": "buff_groups", "authority": "declarations_only", "scope": _HINT, "items": items,
            "total": total, "matched_windows": matched, "offset": offset, "next_offset": end if end < total else None,
            "usage": "复制 where、expected_count、expected 并另填 replace。特例和长清单按 ids 分组，请保留完整 ids。"}


def _selection(sources, group, path):
    fields(group, ("where", "expected_count", "expected", "replace"))
    where = group["where"]
    fields(where, ("owner", "source_id"), ("ids",))
    key = identifier(where["owner"]), identifier(where["source_id"])
    rows = sources.get(key, [])
    n = integer(group["expected_count"], 1, _LIMIT)
    if "ids" in where:
        ids = where["ids"]
        if not isinstance(ids, list) or not 1 <= len(ids) <= _LIMIT:
            _fail("ids 须为 1 至 1024 项的明确编号，可用 individual=true 分窗口核对。", path + "/where/ids")
        selected = {identifier(v) for v in ids}
        if len(selected) != len(ids) or len(ids) != n:
            _fail("ids 不得重复，且数量必须等于 expected_count。", path + "/where/ids")
        rows = [(i, b) for i, b in rows if b["id"] in selected]
    if len(rows) != n:
        _fail("匹配窗口数与预期不符，请重新查 buff_groups。", path, "fill_selection_changed",
              expected=n, actual=len(rows))
    old = group["expected"]
    fields(old, ("scope", "target", "effects"))
    if (not isinstance(old["effects"], list) or not old["effects"] or
            any(not isinstance(e, dict) or not _number(e.get("value")) for e in old["effects"])):
        _fail("expected 必须完整保留原效果及数值。", path + "/expected")
    for i, buff in rows:
        if _expected(i, buff) != old:
            _fail("原值或同一窗口内的其他效果已变化，请用 buff_groups 核对并拆组。",
                  path + "/expected", "fill_conflict", buff_id=buff["id"])
    return rows


def _replacement(before, change, actors, path):
    fields(change, optional=("scope", "target", "effects"))
    after = deepcopy(before)
    if "scope" in change:
        if change["scope"] not in _SCOPE:
            _fail("scope 须为 team 或 frontline。", path + "/scope")
        after["scope"] = change["scope"]
    if "target" in change:
        target = change["target"]
        if target is not None and (not _text(target) or target not in actors):
            _fail("target 须为队内角色编号，或用 null 明确解除人物限制。", path + "/target")
        after["target"] = target
    if after["target"] is not None and after["target"] not in actors:
        _fail("受益人不在队内。", path + "/target")
    effects = {row["id"]: row for row in after["effects"]}
    if (after["scope"], after["target"]) != (before["scope"], before["target"]) and all(
            BENEFIT_TYPES[e["benefit_type_id"]]["zone"] in ENEMY_ZONES for e in effects.values()):
        _fail("敌方减益不按我方前台或受益人筛选。", path)
    replacements = change.get("effects", [])
    if "effects" in change and (not isinstance(replacements, list) or not replacements):
        _fail("请按 id 明确指定要改的效果。", path + "/effects")
    seen = set()
    for i, update in enumerate(replacements):
        ep = f"{path}/effects/{i}"
        fields(update, ("id",), _EFFECT[1:])
        identity = identifier(update["id"])
        if identity in seen or identity not in effects or len(update) < 2:
            _fail("需要非重复、已存在的效果 id 和要改的字段。", ep)
        seen.add(identity)
        effect = effects[identity]
        original = BENEFIT_TYPES[effect["benefit_type_id"]]
        if "benefit_type_id" in update:
            benefit = BENEFIT_TYPES.get(identifier(update["benefit_type_id"]))
            if not benefit or "value" not in update:
                _fail("切换收益类型须使用已登记编号并明确新 value，不能自动换算。", ep)
            if (benefit["zone"] in ENEMY_ZONES) != (original["zone"] in ENEMY_ZONES):
                _fail("不能把我方增益改为敌方减益或反向转换。", ep)
        effect.update(deepcopy(update))
        zone = BENEFIT_TYPES[effect["benefit_type_id"]]["zone"]
        if not _number(effect["value"]) or zone in MULTIPLICATIVE_ZONES and effect["value"] < 0:
            _fail("value 须为有限数，完整乘数不能为负。", ep + "/value")
        if not isinstance(effect["applies_to"], dict):
            _fail("applies_to 须为完整原生选择器。", ep + "/applies_to")
    if not change:
        _fail("请显式指定待校正字段。", path)
    return after


def _revise(buff, after, source):
    for key in ("scope", "target"):
        if buff.get(key) != after[key]:
            buff[key] = after[key]
    for effect, replacement in zip(buff["effects"], after["effects"], strict=True):
        if any(effect[k] != replacement[k] for k in _EFFECT):
            effect.update(replacement)
            definition = BENEFIT_TYPES[effect["benefit_type_id"]]
            effect.update(zone=definition["zone"], stat=definition["stat"])
    # Preserve previous prose and every dependency/proof. No technical refresh or implicit review.
    previous = buff.get("source", "")
    buff["source"] = previous + ("。" if previous else "") + "手工修正待复核，原有说明不证明新值。" + source


def _diff(before, after):
    scope = {key: {"before": before[key], "after": after[key]} for key in ("scope", "target")
             if before[key] != after[key]}
    effects = []
    for old, new in zip(before["effects"], after["effects"], strict=True):
        if old == new:
            continue
        changes = {k: {"before": old[k], "after": new[k]} for k in _EFFECT if old[k] != new[k]}
        for key in ("zone", "stat", "value_semantics"):
            a, b = (BENEFIT_TYPES[e["benefit_type_id"]][key] for e in (old, new))
            if a != b:
                changes[key] = {"before": a, "after": b}
        effects.append({"id": old["id"], **changes})
    return {**scope, **({"effects": effects} if effects else {})}


def _actors(container):
    rows = container.get("characters") if isinstance(container, dict) else None
    if not isinstance(rows, list) or any(not isinstance(r, dict) or not _text(r.get("id")) for r in rows):
        _fail("请先明确模板和动作中的角色编号。")
    actors = {r["id"] for r in rows}
    if len(actors) != len(rows):
        _fail("队伍角色编号重复。")
    return actors


def _protected_windows(plan):
    protected = set()
    tuning = plan.get("rotation_tuning", {})
    if not isinstance(tuning, dict):
        _fail("请先检查轴微调。", "/rotation_tuning")
    for rows, path in ((tuning.get("buff_hit_matches", []), "/rotation_tuning/buff_hit_matches"),
                       (plan.get("manual_effect_dependencies", []), "/manual_effect_dependencies")):
        if not isinstance(rows, list):
            _fail("请先检查增益引用数组。", path)
        for row in rows:
            if not isinstance(row, dict) or not isinstance(row.get("effect_ref"), dict):
                _fail("请先检查增益引用。", path)
            ref = row["effect_ref"]
            if path == "/manual_effect_dependencies" and row.get("mode") in ("source_only", "unreviewed"):
                continue
            if "buff_id" in ref:
                protected.add(identifier(ref["buff_id"]))
    return protected


def missing_manual_refs(plan):
    """Locate dangling dependencies after a manual edit. Never infer a removal.

    A missing source can mean the buff itself needs to be restored. Show
    positions only, without repeating user notes or identifiers in errors.
    """
    template = plan.get("manual_template")
    deps = plan.get("manual_effect_dependencies")
    if not isinstance(template, dict) or not isinstance(deps, list) or not deps:
        return None
    buffs = template.get("buffs", [])
    if not isinstance(buffs, list):
        return None
    ids, pairs = set(), set()
    for buff in buffs:
        if not isinstance(buff, dict) or not isinstance(buff.get("id"), str) or buff["id"] in ids:
            return None
        ids.add(buff["id"])
        if not isinstance(buff.get("effects"), list):
            return None
        for effect in buff["effects"]:
            if not isinstance(effect, dict) or not isinstance(effect.get("id"), str):
                return None
            pairs.add((buff["id"], effect["id"]))
    total, sample = 0, []
    for i, dep in enumerate(deps):
        ref = dep.get("effect_ref") if isinstance(dep, dict) else None
        if not isinstance(ref, dict) or not all(isinstance(ref.get(k), str) for k in ("buff_id", "effect_id")):
            return None
        if (ref["buff_id"], ref["effect_id"]) not in pairs:
            total += 1
            if len(sample) < 12:
                sample.append({"path": f"/manual_effect_dependencies/{i}",
                               "missing": "effect" if ref["buff_id"] in ids else "buff",
                               "source_only": dep.get("mode") == "source_only"})
    if total:
        return {"count": total, "items": sample, "omitted": total - len(sample),
                "scope": "当前输入存在找不到手工增益或效果的引用。先读对应路径，核对是否应恢复增益。"
                         "确认是误留的引用时才按下标从大到小修正，并重新预检。"}


def _correct(plan, request):
    fields(request, ("source", "buff_corrections"), ("expected_input_fingerprint",))
    groups = request["buff_corrections"]
    if not isinstance(groups, list) or not 1 <= len(groups) <= _GROUP_LIMIT:
        _fail("每次提交 1 至 64 组，请按来源和明确窗口拆分。")
    sources = _sources(plan)
    template = plan["manual_template"]
    actors = _actors(template) & _actors(plan.get("rotation_model"))
    matched = set()
    summary, pending, edited = [], [], []
    used = extra = 0
    protected = _protected_windows(plan)
    for index, group in enumerate(groups):
        path = f"{_ROOT}/{index}"
        rows = _selection(sources, group, path)
        where = group["where"]
        if where["owner"] not in actors:
            _fail("提供者不在队内。", path + "/where/owner")
        ids = {b["id"] for _, b in rows}
        if ids & matched:
            _fail("同一增益窗口不得多次选中。请合并该窗口的效果和范围修改。", path, "fill_conflict")
        if ids & protected:
            _fail("已有关联轴微调或上下文确认。请单独核实来源和适用范围后通过 patch 修改。",
                  path, "fill_conflict", buff_id=min(ids & protected))
        matched.update(ids)
        if len(matched) > _LIMIT:
            _fail("一次至多核对 1024 个窗口，请按来源和明确 ids 分批。", path)
        before = _expected(*rows[0])
        after = _replacement(before, group["replace"], actors, path + "/replace")
        delta = _diff(before, after)
        windows = _windows(rows)
        sample = windows if len(rows) <= 8 else windows[:4] + windows[-4:]
        entry = {"owner": where["owner"], "source_id": where["source_id"], "matched": len(rows),
                 "changed": len(rows) if delta else 0, "changes": delta, "windows": sample,
                 "windows_omitted": len(rows) - len(sample), "windows_sha256": fingerprint(windows)}
        used += len(json_bytes(entry))
        if used > 16 * 1024:
            _fail("变更明细过长，请缩小组数或按 ids 分批，全部未写入。", path)
        summary.append(entry)
        if not delta:
            continue
        extra += (len(json_bytes(after)) + len(json_bytes(request["source"])) + 128) * len(rows)
        if extra > MAX_NATIVE:
            _fail("增益展开超过原生输入容量，请分批。", path)
        pending.append((rows, after))
    # Compare every group with the same immutable starting revision.
    for rows, after in pending:
        for i, buff in rows:
            _revise(buff, after, request["source"])
            _validate(buff, BUFF, f"/manual_template/buffs/{i}")
            edited.append(buff)
    if edited:
        errors = []
        check_v2({**template, "buffs": edited}, errors)
        if errors:
            _fail("请核对原生收益类型及选择器。" + errors[0][:256])
    return {"matched_windows": len(matched), "changed_windows": len(edited), "groups": summary,
            "review": "只改手工窗口。原依赖和审核记录未更新，不能作为新值依据。请核对来源、受益人与公式，重新计算后查 hit_matches。"}


def correct_buffs(plan, request):
    """Apply only to fill's private clone. The existing native editor commits the batch."""
    try:
        return _correct(plan, request)
    except WorkerError as error:
        error.details.setdefault("writes", False)
        error.details.setdefault("path", _ROOT)
        raise
