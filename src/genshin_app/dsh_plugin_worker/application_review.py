"""Audit hit-to-profile references without guessing elemental application or ICD.

A non-applying hit still has a damage element. If explicitly requested, split
plain 'none' profiles by damage element on a detached draft. Never modify the
source profile, independent application events or the landed/attempted flags.
"""
from __future__ import annotations

from collections import defaultdict

from genshin_app.equipment.files import fingerprint, json_bytes
from genshin_engine.elemental_schema import PROFILE
from genshin_engine.target_scene import target_ids

from .protocol import WorkerError, fields

_ELEMENTS = frozenset(PROFILE["properties"]["element"]["enum"])
_LIMIT = 8


def _index(rows):
    result = {}
    for row in rows if isinstance(rows, list) else ():
        ref = row.get("id") if isinstance(row, dict) else None
        if isinstance(ref, str):
            result[ref] = None if ref in result else row
    return result


def _groups(plan):
    model = plan.get("mechanics_model")
    elemental = model.get("elemental_model") if isinstance(model, dict) else None
    template = plan.get("manual_template")
    if not isinstance(elemental, dict) or not isinstance(template, dict):
        return
    profiles = _index(elemental.get("profiles"))
    if not profiles:
        return
    hits = _index(template.get("hits"))
    groups = defaultdict(list)
    for kind, key in (("hit_patterns", "prototype_hit_id"), ("hit_events", "hit_id")):
        rows = model.get(kind)
        for i, row in enumerate(rows if isinstance(rows, list) else ()):
            if not isinstance(row, dict) or not isinstance(row.get(key), str):
                continue
            app, hit = row.get("application"), hits.get(row[key])
            if not hit or not isinstance(app, dict) or not isinstance(app.get("profile_id"), str):
                continue
            profile, element = profiles.get(app["profile_id"]), hit.get("element")
            if (not profile or not isinstance(element, str) or element not in _ELEMENTS
                    or not isinstance(profile.get("element"), str) or profile["element"] not in _ELEMENTS
                    or profile["element"] == element):
                continue
            n = 1 if kind == "hit_events" else len(row["offsets"]) if isinstance(row.get("offsets"), list) else 0
            if n:
                groups[profile["id"], element].append((kind, i, row, n))
    for (ref, element), rows in groups.items():
        p = profiles[ref]
        simple = p.get("application") == "none" and not p.keys() - {"id", "source", "status", "element", "application"}
        records = len(rows)
        total = sum(row[3] for row in rows)
        kind, i, _, _ = rows[0]
        visible = 0 < len(ref) <= 128 and ref.isprintable()
        info = {"profile_id": ref if visible else None, "profile_element": p["element"], "hit_element": element,
                "records": records, "hits_before_repeat": total,
                "first_path": f"/mechanics_model/{kind}/{i}/application/profile_id"}
        if visible and simple:
            # Include the actual selected paths and inputs. Requesting a stale
            # group with the same count must not rebind newly authored rows.
            digest = fingerprint([p, element, rows])
            new_id = f"none.{element}.{digest[:16]}"
            if new_id not in profiles:
                info["split"] = {"expected_digest": digest, "expected_profile_id": ref, "element": element,
                                 "expected_records": records, "expected_hits": total, "new_profile_id": new_id}
        yield info, rows


def _unbound(plan):
    """Preflight can pass action timing with no elemental bindings. Count inputs before repeat."""
    model = plan.get("mechanics_model")
    elemental = model.get("elemental_model") if isinstance(model, dict) else None
    if not isinstance(elemental, dict) or not isinstance(elemental.get("target"), dict):
        return None
    try:
        targets = target_ids(model)
    except (KeyError, TypeError, AttributeError):
        return None
    profiles = _index(elemental.get("profiles"))
    template = plan.get("manual_template")
    hits = _index(template.get("hits")) if isinstance(template, dict) else {}
    total = count = 0
    samples = []
    for kind, ref in (("hit_patterns", "prototype_hit_id"), ("hit_events", "hit_id"), ("application_events", None)):
        records = model.get(kind)
        for i, row in enumerate(records if isinstance(records, list) else ()):
            if not isinstance(row, dict):
                continue
            app = row.get("application")
            if not isinstance(app, dict):
                issue = "missing_application"
            elif not isinstance(app.get("profile_id"), str) or app["profile_id"] not in profiles:
                issue = "missing_profile"
            elif not isinstance(app.get("target_id"), str) or app["target_id"] not in targets:
                issue = "missing_target"
            else:
                continue
            n = len(row["offsets"]) if kind == "hit_patterns" and isinstance(row.get("offsets"), list) else 1
            count += 1
            total += n
            if len(samples) < _LIMIT:
                hit = hits.get(row[ref]) if ref and isinstance(row.get(ref), str) else None
                element = hit.get("element") if hit else None
                samples.append({"issue": issue, "path": f"/mechanics_model/{kind}/{i}/application",
                                "element": element if isinstance(element, str) and element in _ELEMENTS else None,
                                "hits_before_repeat": n})
    if count:
        return {"records": count, "hits_before_repeat": total, "samples": samples,
                "omitted": count - len(samples),
                "next": "补齐 application、profile_id 和 target_id。附着模拟下即使只造成伤害也要绑定"
                        "同元素 application:none 档案，省略 gauge_units 和 icd。不能用 nonapplying_splits 补空引用。"}


def application_review(plan):
    unbound = _unbound(plan)
    groups = [item for item, _ in _groups(plan)]
    if not groups:
        return ({"code": "application_reference", "authority": "declarations_only",
                 "groups": [], "unbound": unbound} if unbound else None)
    return {"code": "element_mismatch", "authority": "declarations_only",
            **({"unbound": unbound} if unbound else {}),
            "hits_before_repeat": sum(item["hits_before_repeat"] for item in groups),
            "groups": groups[:_LIMIT], "omitted": max(0, len(groups) - _LIMIT),
            "next": "即使不附着，档案元素也应与伤害元素一致。核对原始意图。保留不附着时可用 fill 单独预览"
                    " nonapplying_splits，值为选中的 split 对象数组，另写 source。其余情况逐项核对命中、附着与 ICD。"}


def inspect_application_review(plan, query):
    fields(query, ("view",))
    report = application_review(plan)
    return {"view": "application_review", **(report or {
        "authority": "declarations_only", "groups": [], "omitted": 0, "hits_before_repeat": 0,
        "scope": "只查已有命中与档案元素不符。没有可拆分组不表示附着已完整。"
                 "不附着用同元素 application:none，省略 gauge_units 和 icd。"})}


def split_nonapplying(plan, request):
    fields(request, ("source", "nonapplying_splits"), ("expected_input_fingerprint",))
    specs = request["nonapplying_splits"]
    if not isinstance(specs, list) or not 1 <= len(specs) <= _LIMIT:
        raise WorkerError("invalid_fill", f"请选择 1 至 {_LIMIT} 组明确不附着的命中。",
                          details={"writes": False, "path": "/nonapplying_splits"})
    available = {json_bytes(g["split"]): (g["split"], rows) for g, rows in _groups(plan) if "split" in g}
    selected = []
    ids = set()
    for i, spec in enumerate(specs):
        if not isinstance(spec, dict) or "expected_digest" not in spec:
            raise WorkerError("invalid_fill", "选中命中必须使用 application_review.groups 返回的原始 split。"
                              "仅支持修正已有不附着档案的元素。要声明不附着，请用同元素 application:none，"
                              "省略 gauge_units 和 icd。不要填写单个命中编号。",
                              details={"writes": False, "path": f"/nonapplying_splits/{i}"})
        pair = available.pop(json_bytes(spec), None)
        if pair is None or pair[0]["new_profile_id"] in ids:
            raise WorkerError("fill_conflict", "档案或选中命中已变化，或重复选择。请重新核对 application_review。",
                              details={"writes": False, "path": f"/nonapplying_splits/{i}"})
        selected.append(pair)
        ids.add(pair[0]["new_profile_id"])
    profiles = plan["mechanics_model"]["elemental_model"]["profiles"]
    for spec, rows in selected:
        profiles.append({"id": spec["new_profile_id"], "element": spec["element"], "application": "none",
                         "status": "assumed", "source": request["source"]})
        for _, _, row, _ in rows:
            row["application"]["profile_id"] = spec["new_profile_id"]
    return {"profiles_added": len(ids), "records": sum(spec["expected_records"] for spec, _ in selected),
            "hits_before_repeat": sum(spec["expected_hits"] for spec, _ in selected),
            "application": "none", "source_profiles_unchanged": True}
