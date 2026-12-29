"""One checkable lead from a verified run. Never infer a trigger from a nearby hit."""
from __future__ import annotations

import math

from genshin_app.effect_observation import observe_effects
from genshin_app.equipment.files import json_bytes
from genshin_engine.execution_control import ExecutionCancelled
from genshin_engine.target_condition_evidence import resolve_condition_observation

_OPTIONAL = (ValueError, TypeError, KeyError, IndexError, AttributeError, ArithmeticError)
_LIMIT = 1024


def _number(x):
    return type(x) in (int, float) and math.isfinite(x)


def _attach(out, key, value):
    if value is not None and len(json_bytes({**out, key: value})) <= _LIMIT:
        out[key] = value


def _representative(result, page):
    hits = result.get("hits", [])
    graph = result.get("damage_explanations") or {}
    if page["view"] == "hits":
        # Read positions from this page rather than re-applying approximate
        # time or name filters to the whole artifact.
        indices = [int(row["json_pointer"].rsplit("/", 1)[-1]) for row in page["items"]
                   if row.get("origin") == "engine" and "/result/hits/" in row.get("json_pointer", "")]
    else:
        indices = range(len(hits))
    pick = None
    for index in indices:
        hit = hits[index]
        expected, weight, t = hit.get("expected"), hit.get("result_weight", 1), hit.get("t")
        if not all(map(_number, (expected, weight, t))) or weight <= 0:
            continue
        event = graph.get("events", {}).get(hit.get("explanation_ref")) or {}
        if (not hit.get("id") or event.get("event_id") != hit["id"] or event.get("character") != hit.get("character")
                or event.get("t") != t or (event.get("outcome") or {}).get("origin") != "engine_formula"):
            continue
        score = (-expected, t, index)
        if pick is None or score < pick[0]:
            pick = (score, hit, event)
    if pick and sum(h.get("id") == pick[1]["id"] for h in hits) == 1:
        return pick
    return None


def _condition(result, hit, target, cycle, projected):
    rows = [(i, row) for i, row in enumerate(result.get("target_condition_trace") or [])
            if row.get("event_id") == hit["id"] and row.get("t") == hit["t"]
            and row.get("cycle") == cycle and row.get("target_id") == target]
    if not rows:
        return None
    index, item = min(rows, key=lambda pair: pair[1].get("automatic_value") is None)
    detail = resolve_condition_observation(item, result.get("target_state_samples") or {},
                                           result.get("fixed_effect_sources") or [])
    out = {k: item[k] for k in ("source_id", "effect_id", "applied", "reason", "value", "override") if k in item}
    out.update(index=index, total=len(rows), formula_reference=item.get("projected_effect_id") in projected)
    sample = detail.get("target_sample")
    if (sample and sample.get("target_id") == target and sample.get("t") == hit["t"]
            and sample.get("cycle") == cycle and sample.get("event_id") == hit["id"]
            and sample.get("run_id") == item.get("run_id")):
        out.update(automatic=item.get("automatic_value"), phase=sample.get("phase"), status=sample.get("status"))
        if sample.get("status") == "known":
            out.update(auras=sample.get("auras"), statuses=sample.get("statuses"))
    else:
        out["sample"] = "unconfirmed"
    return out


def _same_time(result, target, cycle, t):
    # Only context, never a verdict. Preserve all actors and before/after
    # states at this instant. Don't pick one convenient row out of a tie.
    rows = []
    for index, row in enumerate((result.get("elemental") or {}).get("trace", [])):
        if (row.get("target_id") != target or row.get("t") != t or row.get("cycle") != cycle
                or row.get("type") != "elemental_application" or row.get("status") != "executed"):
            continue
        if len(rows) >= 4:
            return None
        current = {"index": index, "actor": row.get("character")}
        for key in ("before", "after"):
            state = row.get(key) or {}
            if (state.get("knowledge") != "known" or state.get("target_id") != target or state.get("t") != t
                    or not isinstance(state.get("auras"), list)):
                return None
            current[key] = [a["element"] for a in state["auras"]]
        rows.append(current)
    if rows:
        return {"source": "elemental.trace", "applications": rows,
                "reading": "同刻附着前后，仅供查证。不能替代本击条件取样。"}


def _resource(result):
    first = None
    log = (result.get("rotation_check") or {}).get("event_log", [])
    end = (result.get("damage_report_window") or {}).get("end")
    for path, items in (("rotation_check/event_log", log),
                        ("mechanics_trace", result.get("mechanics_trace", []))):
        for i, item in enumerate(items):
            if (not _number(item.get("t")) or item.get("source_cycle", item.get("cycle")) != 0
                    or (_number(end) and item["t"] > end)):
                continue
            if path == "mechanics_trace":
                if (item.get("commit_state", "committed") != "committed" or
                        not item.get("status") and type(item.get("applied")) is not bool):
                    continue
            elif (item.get("type") not in ("energy_credit", "energy_direct")
                  or item.get("status") != "passed" or not item.get("energy")):
                continue
            if first is None or item["t"] < first[0]:
                first = (item["t"], path, i, item)
    if not first:
        return None
    t, path, index, item = first
    out = {"t": t, "type": item.get("type"), "status": item.get("status"),
           "read": {"resource": "calculated", "pointer": f"/result/{path}/{index}"}}
    if path == "rotation_check/event_log":
        credit = item["energy"][0]
        out["first_credit"] = {k: credit[k] for k in ("character", "gain", "before", "after", "overflow") if k in credit}
        out["frontline"] = item.get("frontline")
        if item.get("spawn_id"):
            created = [(i, r) for i, r in enumerate(log[:index]) if r.get("type") == "energy_spawn"
                       and r.get("status") == "passed" and r.get("id") == item["spawn_id"]
                       and r.get("source_cycle", r.get("cycle")) == 0 and _number(r.get("t")) and r["t"] <= t]
            if len(created) == 1:
                i, origin = created[0]
                out["spawn"] = {"index": i, "t": origin["t"], "frontline": origin.get("frontline")}
        out["reading"] = "到账按实际记录。触发者、产球与溢出分别核对。"
    elif "applied" in item:
        out["applied"] = item["applied"]
    return out


def _attribute(result, indirect, direct):
    """One exact upstream contribution, preferring one absent from direct modifiers."""
    receipts = (result.get("attribute_ledger") or {}).get("receipts") or []
    for key in sorted(indirect, key=lambda k: (k in direct, str(k))):
        path = indirect[key]
        ref = path.get("receipt_ref", "").split("/")
        if len(ref) != 4 or ref[1:3] != ["attribute_ledger", "receipts"] or not ref[-1].isdigit():
            continue
        index = int(ref[-1])
        if index >= len(receipts):
            continue
        query = receipts[index].get("query") or {}
        frame = query.get("frame") or {}
        return {"effect": list(key), "also_direct": key in direct, "provider": query.get("actor"),
                "stat": path.get("stat"), "t_us": frame.get("t_us"), "phase": frame.get("phase"),
                "read": {"resource": "calculated", "pointer": "/result" + path["receipt_ref"]}}


def _sample(calculated, selected, paths, run):
    result = calculated["result"]
    (_, t, index), hit, event = selected
    graph = result["damage_explanations"]
    src = graph.get("sources", {}).get(event.get("source_ref")) or {}
    if src.get("character") != hit["character"] or src.get("skill") != hit.get("skill"):
        src = {}
    target, cycle = src.get("target_id"), src.get("cycle")
    out = {"run_id": run, "scope": "one_saved_example", "hit_index": index, "event_id": hit["id"], "t": t, "character": hit["character"],
           "origin": "engine_formula", "modifier_count": len(event.get("modifier_refs", [])),
           "read": {"view": "damage_explanations", "filters": {"event_id": hit["id"]}, "limit": 1}}
    if len(hit["id"]) > 128:
        out["read"] = {"resource": "calculated", "pointer": f"/result/hits/{index}"}
    if hit.get("snapshot_at") is not None:
        out["snapshot_at"] = hit["snapshot_at"]
    mods = [graph["modifiers"][r] for r in event.get("modifier_refs", [])]
    if paths:
        direct, indirect = paths
        out["direct"], out["attribute"], out["both"] = len(direct), len(indirect), len(direct & indirect.keys())
    if target and type(cycle) is int:
        out.update(target=target, cycle=cycle)
        condition = _condition(result, hit, target, cycle, {m["effect_id"] for m in mods if m.get("effect_id")})
        if condition:
            _attach(out, "condition", condition)
            _attach(out, "check", {"view": "target_conditions", "filters": {"event_id": hit["id"]}})
        elif hit.get("snapshot_at") in (None, t):
            _attach(out, "context", _same_time(result, target, cycle, t))
    if paths:
        _attach(out, "attribute_example", _attribute(result, indirect, direct))
        # Prefer all references to a longer description of only the first few.
        # Indices address the saved input, not any user's current draft.
        buffs = (calculated.get("plan", {}).get("manual_template") or {}).get("buffs", [])
        positions = {(b["id"], e["id"]): (i, j, e) for i, b in enumerate(buffs)
                     for j, e in enumerate(b.get("effects", []))}
        refs = {}
        for path, keys in (("via_attribute", indirect), ("via_formula", direct)):
            entries = sorted(positions[parent, eid] for kind, parent, eid in keys
                             if kind == "buff" and (parent, eid) in positions)
            if entries:
                refs[path] = [[i, j, effect.get("zone"), effect.get("value")] for i, j, effect in entries]
        if refs:
            columns = ["buff_index", "effect_index", "zone", "declared_value"]
            for layout in ((0, 1, 2, 3), (0, 1, 3), (0, 1)):
                compact = {path: [[p[k] for k in layout] for p in rows] for path, rows in refs.items()}
                compact["manual_columns"] = [columns[k] for k in layout]
                if len(json_bytes({**out, **compact})) <= _LIMIT:
                    out.update(compact)
                    _attach(out, "manual_path", "/plan/manual_template/buffs")
                    break
    return out


def add_evidence(page, calculated, run, *, summary, max_bytes):
    """Reuse the normal observations pass. Never append a different hit to an empty or filtered page."""
    from .run_observations import run_observations

    selected = None
    paths = []

    def capture(identity, direct, indirect):
        if identity == selected[1]["id"]:
            paths.append((direct, indirect))

    room = max_bytes - len(json_bytes(page))
    if room < 192:
        return
    try:
        selected = _representative(calculated["result"], page)
    except ExecutionCancelled:
        raise
    except _OPTIONAL:
        pass
    if summary and room >= 2048:
        notes = run_observations(calculated, on_paths=capture if selected else None)
        if notes:
            page["run_observations"] = notes
    try:
        if selected:
            if not paths:
                observe_effects(calculated["plan"], calculated["result"], calculated.get("report"), on_paths=capture)
            detail = _sample(calculated, selected, paths[0] if len(paths) == 1 else None, run)
        elif summary and not calculated["result"].get("hits"):
            detail = _resource(calculated["result"])
        else:
            return
        if not detail:
            return
        detail["run_id"] = run
        detail["scope"] = "one_saved_example"
        if len(json_bytes(detail)) <= _LIMIT and len(json_bytes({**page, "effect_evidence": detail})) <= max_bytes:
            page["effect_evidence"] = detail
    except ExecutionCancelled:
        raise
    except _OPTIONAL:
        return
