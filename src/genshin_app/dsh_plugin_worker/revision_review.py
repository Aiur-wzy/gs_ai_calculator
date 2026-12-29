"""Compare the current checked result with an earlier candidate of the same document.

No inferred links from shared timestamps, labels or free-form source notes.
"""

from __future__ import annotations

import json
from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict

from genshin_app.task_evidence_scope import calculation_currency
from genshin_engine.execution_control import ExecutionCancelled

from .jobs import digest
from .protocol import WorkerError, fields, integer


def boundary_samples(result):
    """Complement the peak in summary with two direct pointers at the report edge."""
    window = result.get("damage_report_window") or {}
    if window.get("status") != "complete" or window.get("boundary") != "inclusive_time":
        return {}
    end = window.get("end")
    if type(end) not in (float, int):
        return {}
    out = {}
    for field, side in (
        ("hits", "last_included"),
        ("damage_report_audit_hits", "first_after"),
    ):
        selected = None
        included = field == "hits"
        for index, hit in enumerate(result.get(field) or []):
            t = hit.get("t")
            if (
                type(t) not in (float, int)
                or (t <= end) != included
                or not hit.get("id")
            ):
                continue
            if selected is None or (
                t > selected["t"] if included else t < selected["t"]
            ):
                selected = {
                    "t": t,
                    "event_id": hit["id"],
                    "pointer": f"/result/{field}/{index}",
                }
        if selected:
            out[side] = selected
    return out


def _unique(rows):
    by_key = {}
    for row in rows:
        key = row.get("id")
        if key:
            by_key[key] = None if key in by_key else row
    return {k: r for k, r in by_key.items() if r is not None}


def _executed(result):
    return _unique(
        r
        for r in (result.get("rotation_check") or {}).get("event_log", [])
        if r.get("source_cycle", r.get("cycle")) == 0 and r.get("status") == "passed"
    )


def incomplete_review(result, status):
    """Do not turn the unexecuted suffix of a failed calculation into deletions."""
    rotation = result.get("rotation_check") or {}
    failures = [r for r in rotation.get("event_log", []) if r.get("status") == "failed"]
    failed = min(failures, key=lambda r: r.get("t", float("inf")), default={})
    reason = next((r for r in rotation.get("issues", []) if r.get("code")), {})
    fields = (
        "id",
        "action_id",
        "character",
        "t",
        "type",
        "before",
        "required",
        "deficit",
        "code",
    )
    return {
        "status": "current_incomplete",
        "calculation_status": status,
        "failure": {k: failed[k] for k in fields if k in failed},
        "issue": {k: reason[k] for k in fields if k in reason},
        "next": "先查当前运行失败位置与能量。复算完成前，未执行的动作和命中不作增删比较。",
    }


def _energy(row):
    return {
        r["character"]: {k: r[k] for k in ("gain", "overflow", "on_field") if k in r}
        for r in row.get("energy", [])
        if r.get("character")
    }


def _parents(calculated):
    resolved = (calculated["result"].get("rotation_check") or {}).get(
        "resolved_rotation_model"
    ) or {}
    model = calculated["plan"].get("rotation_model") or {}
    links = resolved.get("action_hit_links", model.get("action_hit_links")) or []
    by_hit = defaultdict(set)
    for edge in links:
        if edge.get("action_id") and edge.get("hit_id"):
            by_hit[edge["hit_id"]].add(edge["action_id"])
    return {k: sorted(ids) for k, ids in by_hit.items()}


def _inputs(plan):
    """Compare declared values, not free-form notes or evidence hashes."""
    gear = plan.get("equipment_inputs") or {}
    template = plan.get("manual_template") or {}
    actors = {}
    for key, row in _unique(template.get("characters", [])).items():
        item = gear.get(key) or {}
        growth = item.get("progression") or {}
        weapon = item.get("weapon") or {}
        actors[key] = {
            "db_character_id": (item.get("character_ref") or {}).get("db_character_id"),
            "level": row.get("level"),
            "constellation": growth.get("constellation"),
            "talent_base_levels": growth.get("talent_base_levels"),
            "weapon_id": weapon.get("weapon_id"),
            "weapon_level": weapon.get("level"),
            "refinement": weapon.get("refinement"),
            "stats": row.get("stats") or {},
        }
    return actors


def _contacts(result):
    records = _unique(
        [*result.get("hits", []), *(result.get("damage_report_audit_hits") or [])]
    )
    return records, {h.get("id") for h in result.get("hits", [])}


def _in_interval(result, t):
    window = result.get("damage_report_window") or {}
    if (
        window.get("status") == "complete"
        and window.get("boundary") == "inclusive_time"
        and window.get("start") == 0
        and type(window.get("end")) in (int, float)
    ):
        return 0 <= t <= window["end"]
    return None


def _declaration_identity(row):
    binding = (row.get("ability_profile") or {}).get("ability_binding") or {}
    return tuple(
        row.get(k)
        for k in (
            "action_id",
            "character",
            "actor",
            "owner",
            "target_id",
            "kind",
            "type",
            "area_id",
        )
    ) + tuple(
        binding.get(k)
        for k in ("character_id", "ability_id", "component_id", "variant_id")
    )


def _timing_edits(previous, current, old_hits, new_hits, before, after, left, right):
    """A declared event can leave the run entirely. Its clock is not an execution log."""
    stationary = sorted(
        (row["t"], key)
        for key, row in old_hits.items()
        if type(row.get("t")) in (float, int)
        and key in new_hits
        and row["t"] == new_hits[key].get("t")
        and row.get("character") == new_hits[key].get("character")
    )
    edges = defaultdict(list)
    for key in sorted(left.keys() & right.keys()):
        for field in ("start", "end"):
            time = left[key].get(field)
            if type(time) in (float, int) and time == right[key].get(field):
                edges[time].append({"buff_id": key, "edge": field})
    clocks = sorted(edges)

    def declarations(calc, name):
        rows = (calc["plan"].get("mechanics_model") or {}).get(name)
        return _unique(rows or [])

    for collection in ("special_reaction_events", "hit_events", "condition_events"):
        p, q = declarations(previous, collection), declarations(current, collection)
        for key in sorted(p.keys() & q.keys()):
            a, b = p[key], q[key]
            t0, t1 = a.get("t"), b.get("t")
            if (
                type(t0) not in (float, int)
                or type(t1) not in (float, int)
                or t0 == t1
                or _declaration_identity(a) != _declaration_identity(b)
            ):
                continue
            flags = [
                _in_interval(previous["result"], t0),
                _in_interval(current["result"], t1),
            ]
            crossed = None not in flags and flags[0] != flags[1]
            context = {}
            i = bisect_left(stationary, (t0,))
            nearest = min(
                stationary[max(i - 1, 0) : i + 1],
                key=lambda x: abs(x[0] - t0),
                default=None,
            )
            if nearest:
                context["nearest_fixed_hit"] = {
                    "event_id": nearest[1],
                    "t": nearest[0],
                    "offset_from_old_s": round(nearest[0] - t0, 9),
                }
            parent = a.get("action_id")
            action = before.get(parent, {})
            if (
                action.get("type") == "action"
                and after.get(parent, {}).get("type") == "action"
                and type(action.get("t")) in (float, int)
            ):
                j = bisect_right(clocks, action["t"])
                if j:
                    edge = clocks[j - 1]
                    context["fixed_edges_before_old_action"] = {
                        "action_t": action["t"],
                        "t": edge,
                        "gap_s": round(action["t"] - edge, 9),
                        "count": len(edges[edge]),
                        "examples": edges[edge][:4],
                    }
            yield (
                (-2 if crossed else -1),
                {
                    "kind": "declared_cutoff_crossed"
                    if crossed
                    else "declared_time_changed",
                    "collection": collection,
                    "event_id": key,
                    "action_id": parent,
                    "event_times": [t0, t1],
                    "in_report_interval": flags,
                    "timeline_context": context,
                },
            )


def _changes(previous, current):
    old, new = previous["result"], current["result"]
    old_inputs, new_inputs = _inputs(previous["plan"]), _inputs(current["plan"])
    for actor in sorted(old_inputs.keys() & new_inputs.keys()):
        p, q = old_inputs[actor], new_inputs[actor]
        fields = [k for k in p if p[k] != q[k]]
        if fields:
            x, y = p["stats"], q["stats"]
            yield (
                1,
                {
                    "kind": "actor_input_changed",
                    "actor": actor,
                    "fields": fields,
                    "stats": [
                        k for k in sorted(x.keys() | y.keys()) if x.get(k) != y.get(k)
                    ][:16],
                },
            )
    before, after = _executed(old), _executed(new)
    moved = {}
    counts = Counter()
    for key in sorted(before.keys() & after.keys()):
        prior, row = before[key], after[key]
        if prior["type"] != row["type"]:
            yield (
                1,
                {
                    "kind": "event_type_changed",
                    "event_id": key,
                    "types": [prior["type"], row["type"]],
                },
            )
    for key, row in after.items():
        prior = before.get(key)
        if not prior or row["type"] != "action" or prior["type"] != "action":
            continue
        if (row.get("character"), row.get("action_type_id")) != (
            prior.get("character"),
            prior.get("action_type_id"),
        ):
            yield 1, {"kind": "action_identity_changed", "action_id": key}
        elif row["t"] != prior["t"]:
            moved[key] = (prior["t"], row["t"])
    for key, row in after.items():
        prior = before.get(key)
        if not prior or prior["type"] != row["type"]:
            continue
        parent = row.get("action_id")
        if (
            row["type"] != "action"
            and parent in moved
            and parent == prior.get("action_id")
        ):
            a, b = moved[parent]
            delta = round((row["t"] - b) - (prior["t"] - a), 6)
            if delta:
                counts[parent] += 1
                yield (
                    1,
                    {
                        "kind": "relative_time_changed",
                        "action_id": parent,
                        "event_id": key,
                        "type": row["type"],
                        "action_times": [a, b],
                        "event_times": [prior["t"], row["t"]],
                        "offset_change": delta,
                    },
                )
        if row["type"] in (
            "energy_spend",
            "energy_credit",
            "energy_direct",
            "energy_spawn",
        ):
            gains = [_energy(prior), _energy(row)]
            changed = {
                k: [prior.get(k), row.get(k)]
                for k in (
                    "t",
                    "character",
                    "action_id",
                    "spawn_id",
                    "before",
                    "amount",
                    "required",
                    "count",
                    "lost_count",
                    "element",
                    "particle_type",
                    "frontline",
                )
                if prior.get(k) != row.get(k)
            }
            if gains[0] != gains[1] or changed:
                yield (
                    3 if set(changed) == {"t"} and gains[0] == gains[1] else 0,
                    {
                        "kind": "resource_sample_changed",
                        "event_id": key,
                        "type": row["type"],
                        "event_times": [prior["t"], row["t"]],
                        "frontline": [prior.get("frontline"), row.get("frontline")],
                        "changes": changed,
                        "credits": gains if gains[0] != gains[1] else [],
                        "before": [prior.get("before"), row.get("before")],
                    },
                )
    for key in sorted(before.keys() ^ after.keys()):
        item = before.get(key) or after[key]
        if item["type"] == "action" or item["type"].startswith("energy_"):
            yield (
                2,
                {
                    "kind": "unpaired_execution",
                    "event_id": key,
                    "type": item["type"],
                    "t": item["t"],
                    "side": "previous" if key in before else "current",
                },
            )
    for action, times in moved.items():
        yield (
            4,
            {
                "kind": "action_moved",
                "action_id": action,
                "action_times": list(times),
                "changed_log_event_offsets": counts[action],
            },
        )

    # Absolute manual windows sometimes intentionally span the edit. Report
    # their own boundaries and only connect hits via real formula references.
    left = _unique(previous["plan"].get("manual_template", {}).get("buffs", []))
    right = _unique(current["plan"].get("manual_template", {}).get("buffs", []))
    old_hits, was = _contacts(old)
    new_hits, now = _contacts(new)
    yield from _timing_edits(
        previous, current, old_hits, new_hits, before, after, left, right
    )

    def span(records, key):
        if key in records:
            return [records[key].get("start"), records[key].get("end")]
        return None

    for key in sorted(left.keys() | right.keys()):
        ends = [span(left, key), span(right, key)]
        if ends[0] != ends[1]:
            yield (
                3,
                {
                    "kind": "window_changed",
                    "buff_id": key,
                    "times": ends,
                },
            )

    left, right = old_hits, new_hits
    old_parents, new_parents = _parents(previous), _parents(current)
    for key in sorted(left.keys() | right.keys()):
        a, b = left.get(key), right.get(key)
        if not a or not b:
            yield (
                3,
                {
                    "kind": "unpaired_hit",
                    "event_id": key,
                    "side": "current" if b else "previous",
                    "t": (b or a)["t"],
                },
            )
            continue

        def refs(hit):
            return {
                (x.get("buff_id"), x.get("effect_id"))
                for x in hit.get("matched_effect_refs") or []
            }

        old_refs, new_refs = refs(a), refs(b)
        pair = {"event_id": key, "event_times": [a["t"], b["t"]]}
        if a.get("character") != b.get("character") or old_parents.get(
            key
        ) != new_parents.get(key):
            yield (
                1,
                {
                    "kind": "hit_binding_changed",
                    **pair,
                    "characters": [a.get("character"), b.get("character")],
                    "actions": [
                        old_parents.get(key, [])[:4],
                        new_parents.get(key, [])[:4],
                    ],
                },
            )
            continue
        parents = new_parents.get(key, [])
        if len(parents) == 1 and parents[0] in moved:
            t0, t1 = moved[parents[0]]
            delta = round((b["t"] - t1) - (a["t"] - t0), 6)
            if delta:
                yield (
                    1,
                    {
                        "kind": "hit_offset_changed",
                        **pair,
                        "action_id": parents[0],
                        "offset_change": delta,
                    },
                )
        if (key in was) != (key in now):
            yield (
                0,
                {
                    "kind": "cutoff_crossed",
                    **pair,
                    "included": [key in was, key in now],
                },
            )
        amount_changed = a.get("expected") != b.get("expected")
        if old_refs != new_refs:
            yield (
                2,
                {
                    "kind": "formula_refs_changed",
                    **pair,
                    "amount_changed": amount_changed,
                    "lost_count": len(old_refs - new_refs),
                    "added_count": len(new_refs - old_refs),
                    "lost_examples": sorted(old_refs - new_refs, key=str)[:2],
                    "added_examples": sorted(new_refs - old_refs, key=str)[:2],
                },
            )
        if amount_changed:
            yield (
                4,
                {
                    "kind": "hit_amount_changed",
                    **pair,
                    "expected": [a.get("expected"), b.get("expected")],
                },
            )
        if a["t"] != b["t"]:
            yield 1, {"kind": "hit_moved", **pair}

    def reactions(result):
        return _unique(
            e
            for e in result.get("mechanics_trace", [])
            if e.get("type") == "elemental_reaction"
            and e.get("cycle") == 0
            and e.get("status") == "executed"
            and e.get("commit_state", "committed") == "committed"
        )

    left, right = reactions(old), reactions(new)
    for key in sorted(left.keys() | right.keys()):

        def fact(row):
            return (
                {
                    k: row.get(k)
                    for k in (
                        "t",
                        "reaction_type",
                        "trigger_owner",
                        "target_id",
                        "owner",
                        "trigger_element",
                        "reaction_element",
                        "aura_element",
                        "aura_owner",
                        "action_id",
                        "parent_event_id",
                    )
                    if k in row
                }
                if row
                else None
            )

        a, b = fact(left.get(key)), fact(right.get(key))
        if a != b:
            yield (
                1,
                {
                    "kind": "reaction_changed",
                    "event_id": key,
                    "previous": a,
                    "current": b,
                },
            )


def compare(previous, current, offset, limit):
    if (
        current.get("calculation_status") == "diagnostic"
        or (current["result"].get("damage_report_window") or {}).get("status")
        == "pending"
    ):
        return incomplete_review(current["result"], current.get("calculation_status"))
    buckets = defaultdict(list)
    totals = Counter()
    both_changed = 0
    for rank, item in _changes(previous, current):
        totals[item["kind"]] += 1
        if item["kind"] == "formula_refs_changed" and item["amount_changed"]:
            both_changed += 1
        buckets[rank].append(item)
    size = sum(totals.values())
    if offset > size:
        raise WorkerError("invalid_request", "偏移超过本次对照范围。")
    rows = [item for k in sorted(buckets) for item in buckets[k]]
    return {
        "status": "compared",
        "counts": dict(totals),
        # Intersection of two kinds across the full comparison. It has no
        # separate detail row, so keep it out of counts and pagination.
        "hit_amount_and_refs_changed": both_changed,
        "items": rows[offset : offset + limit],
        "next_offset": offset + limit if offset + limit < size else None,
        "scope": "仅比对唯一 ID。绑定相同的命中分别统计期望伤害与公式引用变化，二者可重叠，含截止线外的审计记录。"
        "declared_* 只反映声明时间，不证明执行。timeline_context 仅定位时间相邻的记录，不能据此推断触发或依赖。"
        "手填窗口可保持不变，公式原始引用变化不等于漏算。无关联、重命名或只写在文字里的关系须另核。",
    }


def _previous_attempts(jobs, owner, draft, run):
    # Use revision order, never completion order. Only consider the latest
    # attempt of a given revision. An older diagnostic is not a baseline.
    with jobs.connection() as db:
        return db.execute(
            "SELECT r.id,r.sha,r.state,r.result,h.revision FROM candidate_history h "
            "JOIN runs r ON r.rowid = (SELECT MAX(x.rowid) FROM runs x WHERE x.owner=h.owner "
            "AND x.intent='candidate:'||h.revision||':'||h.sha AND x.sha=h.sha "
            "AND x.rowid < (SELECT rowid FROM runs WHERE id=? AND owner=?)) "
            "WHERE h.owner=? AND h.revision>0 AND h.revision<? ORDER BY h.revision DESC LIMIT 32",
            (run, owner, owner, draft["revision"]),
        ).fetchall()


def _previous(jobs, owner, draft, run, scope, *, checked=None):
    rows = _previous_attempts(jobs, owner, draft, run)
    if checked is not None:
        checked["attempts"] = rows
    for row in rows:
        rev = row["revision"]
        if row["state"] != "settled":
            continue
        data = json.loads(row["result"] or "{}")
        if not (data.get("qualification") or {}).get("can_accept"):
            continue
        with jobs.connection() as db:
            saved = db.execute(
                "SELECT sha,input FROM candidate_history WHERE owner=? AND revision=?",
                (owner, rev),
            ).fetchone()
        if (
            not saved
            or row["sha"] != saved["sha"]
            or digest(saved["input"]) != row["sha"]
        ):
            return "previous_input_unavailable", None
        plan = json.loads(saved["input"])
        if not plan.get("plan_id") or plan["plan_id"] != draft["plan"].get("plan_id"):
            return "different_plan", None
        key, _, receipt, _, _, _, value = jobs.reviewed_calculation(owner, row["id"])
        if (
            not receipt.get("result_fingerprint")
            or receipt["result_fingerprint"]
            != (data.get("receipt") or {}).get("result_fingerprint")
            or calculation_currency(value, plan, scope, trusted_result=True)
            != "current"
        ):
            return "previous_not_comparable", None
        if checked is not None:
            checked.update(key=key, saved=saved["input"], result=row["result"])
        return {
            "run_id": row["id"],
            "revision": rev,
            "input_sha256": row["sha"],
            "artifact_sha256": key[1],
        }, value
    return "no_earlier_complete_in_last_32", None


def inspect_changes(
    jobs, owner, draft, run, scope, calculated, query, *, status, can_accept, pilot_facts=None, locate_income=False
):
    fields(query, ("view",), ("offset", "limit"))
    offset = integer(query.get("offset", 0), 0, 1_000_000)
    limit = integer(query.get("limit", 8), 1, 24)
    out = {"view": "revision_review", "acceptance_effect": "none"}
    if status != "complete" or not can_accept:
        return {**out, **incomplete_review(calculated["result"], status)}
    try:
        meta, previous = _previous(jobs, owner, draft, run, scope)
    except ExecutionCancelled:
        raise
    except (WorkerError, KeyError, ValueError, TypeError, OSError):
        return {**out, "status": "previous_unverified"}
    if previous is None:
        response = {**out, "status": meta}
    else:
        response = {**out, "previous": meta, **compare(previous, calculated, offset, limit)}
    if pilot_facts is not None and response["status"] != "current_incomplete":
        from .impact_evidence import capture_impact
        capture_impact(pilot_facts, draft, meta, previous, calculated, run=run, locate_income=locate_income)
    return response
