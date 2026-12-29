"""Bounded leads for a first read of a saved run, independent of today's draft and DB."""
from __future__ import annotations

import math
from collections import Counter

from genshin_app.equipment.files import json_bytes
from genshin_engine.execution_control import ExecutionCancelled

from .buff_coverage import observed_groups
from .energy_sources import burst_credit_timing, energy_sources
from .equipment_sources import _LABEL, _equipped

_OPTIONAL = (ValueError, TypeError, AttributeError, IndexError, KeyError, ArithmeticError)


def _number(x):
    return type(x) in (int, float) and -2**53 < x < 2**53 and math.isfinite(x)


def _contacts(calculated):
    # Fill can generate one profile per action. Count the observations by
    # actor, target and element, without asserting that they share a timer.
    counts, first, profiles = Counter(), {}, set()
    exhausted, example = Counter(), {}
    for i, row in enumerate((calculated["result"].get("elemental") or {}).get("trace", [])):
        if (row.get("type") != "elemental_application" or row.get("status") != "executed"
                or row.get("profile_status") != "assumed" or row.get("application_attempted") is not True):
            continue
        key = (row.get("character"), row.get("target_id"), row.get("element"))
        profile = row.get("profile_id")
        if not all(isinstance(k, str) and k for k in (*key, profile)):
            continue
        audit = row.get("icd_audit") or {}
        length, index = audit.get("sequence_length"), audit.get("sequence_index")
        if (row.get("application_allowed") is False and row.get("reason") == "icd_blocked"
                and audit.get("mode") == "counter" and audit.get("consumed") is True
                and type(length) is int and type(index) is int and 0 < length <= index < 2**53
                and type(audit.get("attempt_number")) is int and audit["attempt_number"] == index + 1):
            group = (key, profile, length)
            exhausted[group] += 1
            example.setdefault(group, {"trace_index": i, "length": length, "attempt": index + 1})
        if row.get("application_allowed") is True and row.get("reason") == "no_icd" and audit.get("mode") == "none":
            counts[key] += 1
            first.setdefault(key, i)
            profiles.add((key, profile))
    repeated = {k: count for k, count in counts.items() if count > 1}
    out = {}
    if exhausted:
        group = max(exhausted, key=exhausted.get)
        out["sequence_exhausted"] = {"blocked": sum(exhausted.values()), "groups": len(exhausted),
                                     "largest_group": exhausted[group], **example[group]}
    if repeated:
        top = max(repeated, key=repeated.get)
        out["assumed_no_icd"] = {"allowed": sum(repeated.values()),
                                 "group_profiles": sum(k in repeated for k, _ in profiles),
                                 "groups": len(repeated), "largest_group": counts[top], "trace_index": first[top]}
    return out


def _critical(calculated):
    result = calculated["result"]
    graph = result.get("damage_explanations") or {}
    events, panels = graph.get("events", {}), graph.get("panels", {})
    over = {}
    for i, row in enumerate(result.get("hits", [])):
        event = events.get(row.get("explanation_ref")) or {}
        panel = panels.get(event.get("panel_ref")) or {}
        actor = row.get("character")
        if (not actor or not row.get("id") or event.get("event_id") != row["id"]
                or (event.get("outcome") or {}).get("origin") != "engine_formula"
                or not _number(row.get("t")) or row.get("result_weight", 1) <= 0
                or event.get("t") != row.get("t") or event.get("character") != actor
                or panel.get("character") != actor or panel.get("domain") != "self"):
            continue
        inputs = panel.get("inputs") or {}
        rate, effective = inputs.get("crit_rate"), inputs.get("crit_rate_effective")
        if _number(rate) and _number(effective) and rate > 1 + 1e-7 and effective == 1:
            item = over.setdefault(actor, {"rows": 0, "peak": rate, "hit_index": i})
            item["rows"] += 1
            if rate > item["peak"]:
                item.update(peak=rate, hit_index=i)
    if not over:
        return {}
    return {"crit_above_cap": {"rows": sum(x["rows"] for x in over.values()),
                               "actors": len(over), "examples": list(over.values())[:4]}}


def _energy(calculated):
    from genshin_app.calculation_assistance import energy_summary

    plan, result = calculated["plan"], calculated["result"]
    log = (result.get("rotation_check") or {}).get("event_log")
    if not isinstance(log, list) or not log:
        return {}
    out = {}
    sources = energy_sources(plan, log) or {}
    weapons = [g for g in sources.get("groups", []) if g.get("source_kind") == "weapon"
               and g.get("type") == "energy_spawn" and g.get("other_frontline")]
    if weapons:
        out["weapon_other_frontline"] = {"observed": sum(g["other_frontline"] for g in weapons),
                                         "first_t": min(g["first_other"]["t"] for g in weapons)}
    bursts = energy_summary(result, plan)["bursts"]
    timing = burst_credit_timing(bursts, log) or {}
    crossings = [actor["nearest"] for actor in timing.get("actors", [])]
    if crossings:
        row = min(crossings, key=lambda x: x["seconds_to_cast"])
        out["nearest_credit"] = {key: row[key] for key in (
            "cast_t", "credit_t", "seconds_to_cast", "short_before_credit", "travel") if key in row}
    return out


def _effects(calculated, on_paths=None):
    plan = calculated["plan"]
    buffs = (plan.get("manual_template") or {}).get("buffs")
    if not buffs:
        return {}
    groups, *_ = observed_groups(calculated, {}, on_paths=on_paths)
    # Use the full observation graph. The first display page may contain only
    # overlapping windows, with all unrestricted critical modifiers off-page.
    mixed = [g for g in groups if g.get("unrestricted_crit")]
    by_id = {b["id"]: i for i, b in enumerate(buffs)}
    first = {}
    for action in (calculated["result"].get("rotation_check") or {}).get("event_log") or []:
        actor, t = action.get("character"), action.get("t")
        if (actor and action.get("type") == "action" and action.get("status") == "passed"
                and action.get("source_cycle", action.get("cycle")) == 0 and _number(t)
                and action.get("action_type_id") and action["action_type_id"] != "action.switch"):
            first[actor] = min(t, first.get(actor, t))
    out, early = {}, {}
    for group in groups:
        match = _LABEL.fullmatch(group["source_id"])
        owner = group["owner"]
        if (not match or match[1] != "weapon" or not group["matched_rows"]
                or _equipped(plan.get("equipment_inputs", {}).get(owner), "weapon") != [int(match[3])]):
            continue
        index = by_id[group["first_parent_id"]]
        if group.get("unrestricted_crit") and "weapon_crit_example" not in out:
            out["weapon_crit_example"] = {"buff_index": index, "weapon_id": int(match[3]),
                                           "rows": sum(v["rows"] for v in group["unrestricted_crit"].values())}
        start = buffs[index].get("start")
        if (group["windows"] == 1 and owner in first and _number(start) and 0 < start < first[owner]):
            early[index] = {"buff_index": index, "weapon_id": int(match[3]), "start": start,
                            "first_action": first[owner]}
    if mixed:
        out["mixed_crit_groups"] = len(mixed)
    if early:
        out["weapon_before_action"] = next(iter(early.values()))
    return out


def run_observations(calculated, *, on_paths=None):
    """Keep numbers and fixed labels only. No score or requirement to edit a document."""
    out = {"scope": "saved_run_examples", "acceptance_effect": "none"}
    incomplete = []
    for key, check in (("contacts", _contacts), ("crit", _critical), ("effects", _effects), ("energy", _energy)):
        try:
            sample = check(calculated, on_paths) if check is _effects else check(calculated)
            if len(json_bytes({**out, **sample})) <= 1500:
                out.update(sample)
            else:
                incomplete.append(key)
        except ExecutionCancelled:
            raise
        except _OPTIONAL:
            incomplete.append(key)
    if incomplete:
        out["unavailable"] = incomplete
    return out if len(out) > 2 else None
