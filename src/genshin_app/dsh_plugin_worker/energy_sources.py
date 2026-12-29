"""Advisory energy evidence. Only the shared engine evaluates a resource ledger."""
from __future__ import annotations

import math
from collections import Counter, defaultdict
from itertools import pairwise

from genshin_app.equipment.files import fingerprint

from .protocol import WorkerError, fields, identifier, integer
from .rotation_advice import shortfall_window


def _text(value):
    return value if isinstance(value, str) and 0 < len(value) <= 128 else None


def _rows(obj, name):
    data = obj.get(name)
    return (r for r in (data if isinstance(data, list) else ()) if isinstance(r, dict))


def _owners(model):
    owners = {_text(a.get("id")): _text(a.get("character")) for a in _rows(model, "abilities")}
    return {_text(a.get("id")): owners.get(_text(a.get("ability_id"))) for a in _rows(model, "actions")}


def energy_sources(plan, event_log=None):
    """Only join exact action and event IDs. Actor is the action owner, not necessarily the provider."""
    model = plan.get("rotation_model")
    if not isinstance(model, dict):
        return None
    actions = _owners(model)
    kinds = ("energy_spawn", "energy_direct")
    declarations = {_text(r.get("id")): r for r in _rows(model, "events") if r.get("type") in kinds}
    rows = declarations.values() if event_log is None else event_log
    groups = defaultdict(list)
    skipped = 0
    for row in rows:
        if not isinstance(row, dict) or row.get("type") not in kinds:
            continue
        if event_log is not None and (row.get("source_cycle", row.get("cycle")) != 0 or row.get("status") != "passed"):
            continue
        instant = row.get("t")
        if type(instant) not in (float, int) or not 0 <= instant < 2**53 or not math.isfinite(instant):
            skipped += 1
            continue
        entry_id = _text(row.get("id"))
        declared = declarations.get(entry_id) if entry_id else None
        if not declared or declared.get("type") != row["type"]:
            skipped += 1
            continue
        action = _text(declared.get("action_id"))
        actor = actions.get(action) if action else None
        source = _text(declared.get("source_kind"))
        element = _text(declared.get("element"))
        amounts = declared.get("amounts")
        recipients = tuple(sorted(amounts)) if row["type"] == "energy_direct" and isinstance(amounts, dict) else ()
        groups[actor, row["type"], source, element, recipients].append(
            (instant, entry_id, _text(row.get("frontline")) if event_log is not None else None))
    if not groups and not skipped:
        return None
    summaries = []
    for (actor, kind, source, element, recipients), items in list(groups.items())[:12]:
        items.sort(key=lambda item: item[:2])
        group = {"action_owner": actor, "type": kind, "source_kind": source, "element": element,
                 "events": len(items), "first_t": items[0][0], "last_t": items[-1][0]}
        if recipients:
            group["direct_recipients"] = list(recipients)
        if len(items) > 1:
            left, right = min(pairwise(items), key=lambda pair: pair[1][0] - pair[0][0])
            group.update(min_interval=round(right[0]-left[0], 9), nearest=[
                {"t": t, "id": eid, "frontline": front} for t, eid, front in (left, right)])
        if event_log is not None and actor:
            other = [row for row in items if row[2] and row[2] != actor]
            if kind == "energy_spawn":
                group["frontline_counts"] = dict(Counter(row[2] for row in items if row[2]).most_common(8))
            group.update(other_frontline=len(other), unknown_frontline=sum(not item[2] for item in items))
            if other:
                t, eid, front = other[0]
                group["first_other"] = {"t": t, "id": eid, "frontline": front}
        summaries.append(group)
    return {"basis": "declared_templates" if event_log is None else "passed_source_cycle_0",
            "groups": summaries, "groups_truncated": len(groups) > len(summaries), "unmatched_events": skipped,
            "check": "按关联动作角色、来源类别、元素和直接回能对象分组。最短间隔仅供定位，不能视作冷却。"
                     "不同来源可能同组，时点为产球或直接回能。须另查触发资格、内置冷却和实际接球。"}


def burst_credit_timing(bursts, event_log):
    """Summarize actual threshold crossings. Never infer an unobserved drop.

    Walk execution order rather than sorting on time. A same-tick pickup
    processed after the action cannot fund that action. Do not reuse a last
    gain across a spend, or include later simulation windows as extra casts.
    """
    if not isinstance(event_log, list):
        return None

    def finite(value):
        return type(value) in (float, int) and 0 <= value < 2**53 and math.isfinite(value)

    by_run = {}
    for burst in bursts:
        key = _text(burst.get("run_id"))
        if key and burst.get("source_cycle") == 0:
            by_run[key] = None if key in by_run else burst
    if not by_run:
        return None
    last, created, groups = {}, {}, {}
    for event in event_log:
        if not isinstance(event, dict):
            continue
        kind, t = event.get("type"), event.get("t")
        actor = _text(event.get("character"))
        valid = (event.get("source_cycle", event.get("cycle")) == 0
                 and event.get("status") == "passed" and finite(t))
        if kind == "energy_spawn":
            key = _text(event.get("id"))
            if key and valid:
                created[key] = None if key in created else event
        if kind in ("energy_credit", "energy_direct"):
            for sample in _rows(event, "energy"):
                who = _text(sample.get("character"))
                if not who:
                    continue
                if not valid or not all(finite(sample.get(k)) for k in ("before", "after", "gain")):
                    last.pop(who, None)
                elif sample["gain"] > 0:
                    last[who] = event, sample
        if kind == "energy_spend":
            last.pop(actor, None)
        if kind != "action" or not actor:
            continue
        burst = by_run.get(_text(event.get("run_id")))
        if not burst and not event.get("energy_admission"):
            continue
        gain = last.pop(actor, None)
        if (not valid or not burst or not gain or burst.get("status") != "passed"
                or burst.get("character") != actor or burst.get("balance_sample") != "action_start"
                or burst.get("t") != t or burst.get("action_id") != event.get("action_id")
                or not all(finite(burst.get(k)) for k in ("before", "required", "spend"))):
            continue
        row, sample = gain
        threshold = max(burst["required"], burst["spend"])
        if (row["t"] > t or sample["after"] != burst["before"]
                or not sample["before"] < threshold <= sample["after"]):
            continue
        item = {"action_id": _text(event.get("action_id")), "cast_t": t, "credit_t": row["t"],
                "seconds_to_cast": round(t - row["t"], 9), "type": row["type"],
                "credit_id": _text(row.get("id")), "threshold": threshold, "before_credit": sample["before"],
                "at_start": burst["before"], "short_before_credit": threshold - sample["before"]}
        if row["type"] == "energy_credit":
            drop = created.get(_text(row.get("spawn_id")))
            if drop and drop["t"] <= row["t"]:
                item.update(spawn_id=drop["id"], spawn_t=drop["t"], travel=round(row["t"] - drop["t"], 9))
        if actor not in groups and len(groups) >= 4:
            continue
        group = groups.setdefault(actor, {"character": actor, "observed": 0, "nearest": item})
        group["observed"] += 1
        if item["seconds_to_cast"] < group["nearest"]["seconds_to_cast"]:
            group["nearest"] = item
    if not groups:
        return None
    return {"actors": list(groups.values()), "scope": "按执行顺序核对本次输入中有起手余额的爆发。"
            "每人列出最后一笔正收益从不足到够用且最接近开大的实例。时间差不代表实战安全余量。"
            "核实触发、飞行、前台和同刻顺序。未列出不代表缺能。"}


def declared_spend_timing(bursts, log):
    """Show critical credits at explicit spend events, separately from execution admissions."""
    # This is a sensitivity hint, not a second energy ledger. Only report a
    # threshold crossing recorded before a unique burst and its same-tick debit.
    def valid(value):
        return type(value) in (float, int) and 0 <= value < 2**53 and math.isfinite(value)

    casts = {}
    for burst in bursts:
        action = _text(burst.get("action_id"))
        if action and burst.get("source_cycle") == 0:
            casts[action] = None if action in casts else burst
    amounts, upcoming, groups = {}, {}, {}
    for row in log:
        if not isinstance(row, dict) or row.get("source_cycle", row.get("cycle")) != 0:
            continue
        t, kind = row.get("t"), row.get("type")
        actor, action = _text(row.get("character")), _text(row.get("action_id"))
        good = row.get("status") == "passed" and valid(t)
        if kind in ("energy_direct", "energy_credit"):
            for part in _rows(row, "energy"):
                who = _text(part.get("character"))
                if not who:
                    continue
                if not good or not all(valid(part.get(k)) for k in ("before", "gain", "after")):
                    amounts.pop(who, None)
                    upcoming.pop(who, None)
                elif part["gain"] > 0:
                    amounts[who] = row, part
                    upcoming.pop(who, None)
            continue
        if not actor:
            continue
        if kind == "action" and action in casts:
            burst = casts[action]
            gain = amounts.pop(actor, None)
            upcoming.pop(actor, None)
            if (gain and good and burst and burst.get("status") == "passed" and burst.get("t") == t
                    and burst.get("character") == actor and burst.get("balance_sample") != "action_start"
                    and burst.get("run_id") and burst["run_id"] == row.get("run_id")):
                upcoming[actor] = burst, gain
        if kind != "energy_spend":
            continue
        amounts.pop(actor, None)
        record = upcoming.pop(actor, None)
        if not good or not record:
            continue
        burst, (credit, sample) = record
        if (action != burst["action_id"] or t != burst["t"] or credit["t"] > t
                or not all(valid(row.get(k)) for k in ("before", "amount", "required"))
                or sample["after"] != row["before"] or burst.get("before") != row["before"]
                or burst.get("required") != row["required"] or burst.get("spend") != row["amount"]):
            continue
        need = max(row["required"], row["amount"])
        if not sample["before"] < need <= sample["after"]:
            continue
        gap = round(t - credit["t"], 9)
        if len(groups) >= 4 and actor not in groups:
            continue
        if actor not in groups or groups[actor]["seconds_to_spend"] > gap:
            groups[actor] = {"character": actor, "action_id": action, "credit_id": _text(credit.get("id")),
                             "credit_t": credit["t"], "spend_t": t, "seconds_to_spend": gap,
                             "short_before_credit": need - sample["before"]}
    if groups:
        return {"nearest": sorted(groups.values(), key=lambda x: x["seconds_to_spend"]),
                "basis": "declared_spend_only",
                "scope": "只查与爆发同刻的声明扣能。各人最接近扣能的补足记录，不能证明起手能量、手法和产球成立。"}


def pending_energy_gap(report, check):
    """A negative-only observation on the composer's explicit resource ledger.

    The resolved panel does not yet exist. Never fill in missing ER, clear an
    effect, execute mechanics or promote the normal preflight status.
    """
    from genshin_engine.rotation import check_rotation

    if not report or report.get("state") != "pending" or check.get("event_log"):
        return None
    if not check.get("input_fingerprint") or check["input_fingerprint"] != report.get("input_fingerprint"):
        return None
    sections = check.get("preflight", {}).get("checks", {})
    missing = report.get("missing_inputs") or []
    blocking = (report.get("task_capability") or {}).get("blocking") or []
    if (sections.get("declared_energy", {}).get("status") != "not_checked" or not missing
            or any(issue.get("code") != "effect_pending" for issue in (*missing, *blocking))):
        return None
    model = report.get("compiled_rotation_model")
    if not model or report.get("compiled_rotation_model_fingerprint") != fingerprint(model):
        return None
    template = report["plan"].get("manual_template") or {}
    panels = {row["id"]: row["stats"].get("energy_recharge") for row in _rows(template, "characters")}
    actors = list(_rows(model, "characters"))
    if not actors or len(actors) != len(panels):
        return None
    for actor in actors:
        er = actor.get("energy_recharge")
        if type(er) not in (int, float) or er <= 0 or panels.get(actor.get("id")) != er:
            return None
    trial = check_rotation(None, model)
    if trial["energy_check"]["status"] != "failed":
        return None
    failed = next((row for row in trial["event_log"] if row["status"] == "failed"), None)
    if not failed or failed.get("deficit", 0) <= 0 or not any(
        issue.get("code") == "insufficient_energy" and issue.get("event_id") == failed["id"]
        and issue.get("cycle") == failed["cycle"] for issue in trial["issues"]
    ):
        return None
    gap = {key: failed[key] for key in (
        "id", "cycle", "t", "action_id", "character", "before", "required", "amount", "deficit"
    ) if key in failed}
    if failed["type"] == "action":
        gap["action_id"] = failed["id"]
    window = shortfall_window(trial)
    return {"basis": "declared_rotation_pending_effects", "acceptance_effect": "none",
            "mechanics_executed": False, "pending_effects": len(missing), "first_shortfall": gap,
            **({"shortfall_window": window} if window else {}),
            "compiled_rotation_model_fingerprint": report["compiled_rotation_model_fingerprint"],
            "scope": "效果待核，正式预检未执行。仅按声明的动作、能量事件及与手填面板一致的充能检查。"
                     "未计机制派生事件。核实效果与产球来源后重做预检和完整计算。"}


def preflight_energy_review(plan, check):
    """Expose anomalies in declared events without granting execution proof."""
    from genshin_app.calculation_assistance import energy_summary

    log = check.get("event_log")
    if not isinstance(log, list) or not log:
        return None
    sources = energy_sources(plan, log)
    if not sources:
        return None
    weapons = [g for g in sources["groups"] if g.get("source_kind") == "weapon"
               and g["type"] == "energy_spawn" and g.get("other_frontline")]
    bursts = energy_summary(check, plan)["bursts"]
    timing = burst_credit_timing(bursts, log)
    spend = declared_spend_timing(bursts, log)
    if not weapons and not timing and not spend:
        return None
    comparison = _weapon_comparison(plan, check, sources, weapons) if weapons else None
    return {"basis": "declared_preflight_only", "acceptance_effect": "none",
            **({"declared_spend_timing": spend} if spend else {}),
            "weapon_other_frontline": sum(g["other_frontline"] for g in weapons),
            "first_other": weapons[0]["first_other"] if weapons else None,
            **({"without_group": comparison} if comparison else {}),
            "groups_truncated": sources["groups_truncated"], "credit_timing": timing,
            "scope": "只检查已声明并通过预检的事件，未执行战斗机制。按关联动作归属统计，"
                     "需核实实际武器持有者和触发条件。"}


def _excluded_indices(model, event_log, query):
    """Select exact one-shot production/credit pairs for both kinds of copy."""
    fields(query, ("view", "action_owner", "source_kind", "element", "expected_count"), ("provider",))
    actor, origin, element = (identifier(query[k]) for k in ("action_owner", "source_kind", "element"))
    expected = integer(query["expected_count"], 1, 128)
    provider = identifier(query["provider"]) if "provider" in query else actor
    actions = _owners(model)
    events = model.get("events", [])
    index = {row["id"]: row for row in events}

    def refuse(message, **info):
        raise WorkerError("invalid_energy_source_trial", message, details={"writes": False, **info})

    if not isinstance(event_log, list) or len(index) != len(events):
        refuse("原始事件或执行记录不足。请查已完成的计算。")
    if "provider" in query and sum(x.get("id") == provider for x in _rows(model, "characters")) != 1:
        refuse("提供者须为本方案内唯一的角色。")
    drops = set()
    for row in event_log:
        if (row.get("type") != "energy_spawn" or row.get("status") != "passed"
                or row.get("source_cycle", row.get("cycle")) != 0):
            continue
        linked = index.get(row.get("id"))
        if not linked or linked.get("type") != "energy_spawn":
            continue
        if (actions.get(linked.get("action_id")), linked.get("source_kind"), linked.get("element")) != (
                actor, origin, element):
            continue
        if not _text(row.get("frontline")) or row["frontline"] == provider:
            continue
        if linked.get("repeat") != {"mode": "once"} or linked["id"] in drops:
            refuse("重复事件不能按单次移除。请另行核对轮次。")
        drops.add(linked["id"])
    if len(drops) != expected:
        refuse("符合条件的后台产球数与预期不一致。请核对已执行的来源分组。", actual=len(drops))
    return _paired_indices(events, drops), len(drops), provider


def _paired_indices(events, drops):
    def refuse(message):
        raise WorkerError("invalid_energy_source_trial", message, details={"writes": False})

    indices, credited = [], set()
    for i, row in enumerate(events):
        if row["id"] in drops:
            indices.append(i)
        elif row.get("spawn_id") in drops:
            if row.get("type") != "energy_credit" or row.get("repeat") != {"mode": "once"}:
                refuse("关联事件无法按单次到账识别，请核对原始输入。")
            credited.add(row["spawn_id"])
            indices.append(i)
    if credited != drops or len(indices) > 256:
        refuse("缺少关联到账事件或涉及的记录过多。")
    return indices


def _removal(model, indices, query):
    """Bind selected *input* indices and their credits to the exact declaration, never to a sorted log."""
    events = model["events"]
    selected = [i for i in indices if events[i]["type"] == "energy_spawn"]
    spec = {k: query[k] for k in ("action_owner", "source_kind", "element")}
    spec.update(spawn_indices=selected, credit_count=len(indices) - len(selected))
    return {**spec, "digest": fingerprint([model, spec])}


def remove_particles(model, spec):
    """Explicit author edit on fill's private copy. Never infer ownership or a legal trigger."""
    def refuse():
        raise WorkerError("fill_selection_changed", "请重新预检或试算，原样使用本版 particle_removal。",
                          details={"writes": False, "path": "/particle_removal"})

    fields(spec, ("action_owner", "source_kind", "element", "spawn_indices", "credit_count", "digest"))
    events = model.get("events") or []
    picks = spec["spawn_indices"]
    if (not isinstance(picks, list) or not 1 <= len(picks) <= 128
            or any(type(i) is not int or not 0 <= i < len(events) for i in picks)
            or picks != sorted(set(picks)) or type(spec["credit_count"]) is not int
            or len({e["id"] for e in events}) != len(events)):
        refuse()
    owners = _owners(model)
    for i in picks:
        item = events[i]
        if (item.get("type") != "energy_spawn" or item.get("repeat") != {"mode": "once"}
                or owners.get(item.get("action_id")) != identifier(spec["action_owner"])
                or any(item.get(k) != identifier(spec[k]) for k in ("source_kind", "element"))):
            refuse()
    indices = _paired_indices(events, {events[i]["id"] for i in picks})
    if spec != _removal(model, indices, spec):
        refuse()
    excluded = set(indices)
    model["events"] = [row for i, row in enumerate(events) if i not in excluded]
    return {"removed_spawns": len(picks), "removed_credits": spec["credit_count"], "digest": spec["digest"]}


def source_trial(plan, event_log, query):
    """Build a *read-only* counterfactual from recorded spawns and their exact credits."""
    indices, count, provider = _excluded_indices(plan.get("rotation_model") or {}, event_log, query)
    ops = [{"op": "remove", "path": f"/rotation_model/events/{i}"} for i in reversed(indices)]
    return ({"view": "energy_trials", "include_baseline": False,
             "trials": [{"id": "exclude_other_frontline", "operations": ops}]},
            {"spawn_count": count, "credit_count": len(indices) - count,
             "particle_removal": _removal(plan["rotation_model"], indices, query),
             **({"assumed_provider": provider} if "provider" in query else {}),
             "scope": "仅在副本排除产球当时指定提供者不在前台的同组事件及对应到账。未指定时按关联动作角色。"
                      "触发时点可能更早，结果只用于判断对该组回能的依赖。"})


def _weapon_comparison(plan, check, sources, groups):
    """One bounded, declared-only replay. Never guess which of several groups to omit."""
    from genshin_engine.rotation import check_rotation

    sections = (check.get("preflight") or {}).get("checks") or {}
    declared = sections.get("declared_energy") or {}
    model = check.get("resolved_rotation_model")
    if (len(groups) != 1 or sources["groups_truncated"] or sources["unmatched_events"]
            or declared.get("status") != "passed" or not declared.get("completed_cycles")
            or not declared.get("burst_spends") or (sections.get("action_timing") or {}).get("status") != "passed"
            or not isinstance(model, dict)):
        return None
    group = groups[0]
    if not group.get("action_owner") or group.get("unknown_frontline") or not group.get("element"):
        return None
    # Panel ER comes from composition. Do not transfer event indices between
    # a compiled/reordered event stream and the author's original declaration.
    original = plan["rotation_model"]
    events = model.get("events", [])
    if (len(check["event_log"]) > 2048 or len(events) + len(model.get("actions", [])) > 512
            or model.get("max_cycles", 3) > 4 or events != original.get("events")
            or _owners(model) != _owners(original)):
        return None
    query = {"view": "energy_source_trial", "action_owner": group["action_owner"],
             "source_kind": "weapon", "element": group["element"], "expected_count": group["other_frontline"]}
    try:
        indices, count, _ = _excluded_indices(model, check["event_log"], query)
    except WorkerError:
        return None
    excluded = set(indices)
    other = check_rotation(None, {**model, "events": [e for i, e in enumerate(events) if i not in excluded]})
    sample = {"basis": "declared_rotation_only", "action_owner": group["action_owner"],
              "element": group["element"], "spawn_count": count, "credit_count": len(indices) - count,
              "scope": "副本仅移除该组产球时关联角色在后台的事件和对应到账。未判定实际触发者或延迟。"
                       "只检查声明的动作和能量，原输入不变。"}
    if other["status"] in ("passed", "unproven"):
        return {**sample, "status": "no_shortfall_observed"}
    failure = next((e for e in other["event_log"] if e["status"] == "failed"), None)
    if (other["status"] != "failed" or not failure or not any(
            issue.get("event_id") == failure["id"] and issue.get("code") == "insufficient_energy"
            for issue in other["issues"])):
        return {**sample, "status": "inconclusive"}
    return {**sample, "status": "shortfall", "particle_removal": _removal(original, indices, query),
            "first_shortfall": {
        key: failure[key] for key in ("id", "action_id", "t", "character", "before", "required", "deficit")
        if key in failure}}
