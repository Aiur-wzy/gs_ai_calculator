"""Read-only contextual leads. Neither a reaction nor an unlabelled event proves a benefit."""

from __future__ import annotations

from collections import Counter, defaultdict

from genshin_engine.target_condition_evidence import resolve_condition_observation

from .decisive_income import income_page
from .protocol import WorkerError, fields, identifier, integer
from .reaction_window import reaction_window

# Source and scope: skill/references/mechanics/artifacts.md, team resonance.
# Older or unreviewed snapshots still expose the trace, never an assumed cooldown.
_ELECTRO_REVISIONS = {
    "c8358b0778556b0b2fa4797281b9f9142d673ea1",  # Identical TeamResonance ability and talent.
    "4919a2dd6159828a24b9b9f82e60eac1fee29245",
    "770b88c8baccce9ff8923f5fbc95978671342232",
}
_TRIGGERS = (
    "overload",
    "electro_charged",
    "lunar_electro",
    "superconduct",
    "stellar_superconduct",
    "quicken",
    "aggravate",
    "hyperbloom",
)
_ELEMENTS = dict(
    zip(
        "火水冰雷风岩草",
        ("pyro", "hydro", "cryo", "electro", "anemo", "geo", "dendro"),
        strict=True,
    )
)
_LOOK_FOR = {
    "pyro": "核对初始攻击是否已含共鸣。",
    "hydro": "核对生命面板及生命转化的取样。",
    "cryo": "逐击核对命中前的冰附着或冻结及公式实际暴击率。",
    "electro": "对照反应、产球、飞行和扣能。机会不等于收入。",
    "geo": "核对护盾或月笼、伤害类型与减抗窗口。",
    "anemo": "核对排轴里的技能冷却和体力。",
    "dendro": "核对常驻与反应后精通，按条件分开取样。",
    "distinct": "四元素防御共鸣，无直接伤害加成。",
}


def formation(actors, plan):
    """Use database identity plus selected element. Never use display names."""
    if len(actors) != 4 or len({row.get("db_character_id") for row in actors}) != 4:
        return None
    if len({row.get("version_line") for row in actors}) != 1 or actors[0].get(
        "version_line"
    ) not in ("release", "beta"):
        return None
    declared = (plan.get("rotation_model") or {}).get("characters", [])
    if not isinstance(declared, list):
        return None
    by_actor = {r.get("id"): r.get("element") for r in declared if isinstance(r, dict)}
    ids = [row.get("id") for row in actors]
    if (
        not all(ids)
        or len(set(ids)) != 4
        or (declared and (len(declared) != 4 or set(ids) != set(by_actor)))
    ):
        return None
    counts = Counter()
    for row in actors:
        elem = row.get("element")
        if (
            type(row.get("db_character_id")) is not int
            or row["db_character_id"] <= 0
            or elem not in _LOOK_FOR
            or elem == "distinct"
        ):
            return None
        if by_actor.get(row["id"]) not in (None, elem):
            return None
        counts[elem] += 1
    kinds = (
        ["distinct"]
        if len(counts) == 4
        else sorted(k for k, n in counts.items() if n >= 2)
    )
    return {
        "basis": "roster_only",
        "acceptance_effect": "none",
        "check": {kind: _LOOK_FOR[kind] for kind in kinds},
        "source": "references/mechanics/artifacts.md",
        "find": "元素共鸣",
    }


def db_element(character, ref, *, board_element=None):
    # Multi-form avatars have no single database element. No choice by name.
    elem = _ELEMENTS.get(character.get("element"))
    if board_element not in (None, elem):
        return None
    if ref.get("skill_depot_id") is not None and ref["skill_depot_id"] != character.get(
        "skill_depot_id"
    ):
        return None
    return elem


def _electro(plan, calculated, *, recorded_only=False):
    try:
        seen = reaction_window(calculated, {"view": "reaction_window"})
    except WorkerError:
        return {"state": "window_unavailable"}
    out = {"state": "recorded_only", "observed": seen["observed"]}
    if seen.get("partial"):
        out.update({k: seen[k] for k in ("partial", "before_seconds", "coverage", "stop_reason")})
    gear = plan.get("equipment_inputs") or {}
    commits = {
        (row.get("data_version") or {}).get("upstream_commit") for row in gear.values()
    }
    if (
        recorded_only
        or len(gear) != 4
        or len(commits) != 1
        or not commits <= _ELECTRO_REVISIONS
        or any(
            (g.get("data_version") or {}).get("version_line") != "release"
            for g in gear.values()
        )
    ):
        return out
    matches = reaction_window(
        calculated,
        {
            "view": "reaction_window",
            "reaction_types": list(_TRIGGERS),
            "cooldown": 5,
            "limit": 8,
        },
    )
    if seen.get("partial"):
        # Future credits can still be present as unevaluated ledger rows.
        return {**out, "state": "prefix_reactions_only", "source_commit": next(iter(commits)),
                "cooldown_s": 5, "matched_reactions": matches["matched"],
                "opportunities": matches["opportunities"], "first_times": [x["t"] for x in matches["items"]],
                "reaction_query": {"view": "reaction_window", "reaction_types": list(_TRIGGERS), "cooldown": 5},
                "interpretation": "假定范围满足且起初冷却就绪。只列失败前的触发机会，产球和实际到账另查。"}
    log = (calculated["result"].get("rotation_check") or {}).get("event_log") or []
    declared = {
        r["id"]: r
        for r in (plan.get("rotation_model") or {}).get("events", [])
        if r.get("type") == "energy_spawn" and r.get("id")
    }
    seen_spawns = Counter()
    spawns, credits = {}, {}
    spawn_ids = Counter(
        row.get("id")
        for row in log
        if row.get("type") == "energy_spawn"
        and row.get("source_cycle", row.get("cycle")) == 0
    )
    for row in log:
        if (
            row.get("status") != "passed"
            or row.get("source_cycle", row.get("cycle")) != 0
        ):
            continue
        if row.get("type") == "energy_credit" and row.get("spawn_id"):
            key = row["spawn_id"]
            credits[key] = row if key not in credits else None
        if row.get("type") != "energy_spawn" or row["t"] > seen["through_seconds"]:
            continue
        key = row.get("id")
        entry = declared.get(key, {})
        cause = row.get("resource_cause") or {}
        kind = (
            row.get("source_kind")
            or entry.get("source_kind")
            or ("derived" if cause else "unspecified")
        )
        seen_spawns[kind] += 1
        # Only an explicit event reference identifies the parent. No
        # association by time proximity, element, actor name or source prose.
        if (
            key
            and spawn_ids[key] == 1
            and row.get("element") == "electro"
            and cause.get("event_id")
        ):
            spawns[key] = row
    trace = calculated["result"]["mechanics_trace"]
    parents = Counter(
        (r.get("event_id"), r.get("run_id"))
        for r in trace
        if r.get("type") == "elemental_reaction"
    )
    candidates = {}
    for point in matches["items"]:
        parent = trace[point["trace_index"]]
        identity = (parent.get("event_id"), parent.get("run_id"))
        if all(identity) and parents[identity] == 1:
            candidates[identity] = point["trace_index"]
    linked = []
    for key, spawn in spawns.items():
        cause = spawn["resource_cause"]
        credit = credits.get(key)
        link = {
            "event_id": cause["event_id"],
            "source_part": cause.get("source_part"),
            "spawn_id": key,
            "spawn_t": spawn["t"],
        }
        trace_index = candidates.get((cause["event_id"], cause.get("run_id")))
        if trace_index is not None:
            link["candidate_trace_index"] = trace_index
        if credit:
            link.update(
                credit_t=credit["t"],
                credit_frontline=credit.get("frontline"),
                in_window=credit["t"] <= seen["through_seconds"],
                recipients=[
                    {k: r[k] for k in ("character", "gain", "overflow") if k in r}
                    for r in credit.get("energy", [])[:4]
                ],
            )
        linked.append(link)
    linked.sort(key=lambda x: ("candidate_trace_index" not in x, x["spawn_t"]))
    return {
        **out,
        "state": "eligible_reactions_only",
        "source_commit": next(iter(commits)),
        "cooldown_s": 5,
        "matched_reactions": matches["matched"],
        "opportunities": matches["opportunities"],
        "first_times": [x["t"] for x in matches["items"]],
        "through": seen["through_seconds"],
        "all_element_spawn_rows_by_source": dict(seen_spawns),
        "linked_electro_spawns": len(linked),
        "linked_examples": linked[:3],
        "reaction_query": {
            "view": "reaction_window",
            "reaction_types": list(_TRIGGERS),
            "cooldown": 5,
        },
        "interpretation": "首轮执行周期的统计窗内，假定范围满足且起初冷却就绪。按反应共享冷却，仅列机会。"
        "产球行含所有元素。另列显式关联的雷粒来源，可能含技能等其他产球。"
        "未关联也可能已手填或合并。核对到账前台与溢出。",
    }


def _cryo(result):
    # Sample only saved, explicitly linked BEFORE observations. No interpolation
    # from the nearest elemental trace or the result of this attack.
    hits = result.get("hits", [])
    ids = Counter(h.get("id") for h in hits)
    selected = {
        h["id"]: (i, h) for i, h in enumerate(hits) if h.get("id") and ids[h["id"]] == 1
    }
    rows = result.get("target_condition_trace") or []
    grouped = defaultdict(dict)
    for i, row in enumerate(rows):
        key = row.get("event_id")
        if key not in selected or row.get("reason") == "filter_mismatch":
            continue
        idx, hit = selected[key]
        detail = resolve_condition_observation(
            row, result.get("target_state_samples") or {}
        )
        sample = detail.get("target_sample") or {}
        if (
            sample.get("status") == "known"
            and sample.get("phase") == "before_application"
            and row.get("t") == hit.get("t")
            and isinstance(sample.get("auras"), list)
            and isinstance(sample.get("statuses") or [], list)
            and all(
                isinstance(x, str)
                for x in sample["auras"] + (sample.get("statuses") or [])
            )
            and all(
                row.get(k) is not None and row[k] == sample.get(k)
                for k in ("t", "event_id", "target_id", "cycle", "run_id")
            )
        ):
            # Multiple filters may consult the very same target snapshot.
            # Preserve ambiguity if they refer to different observed states.
            states = (
                row["target_id"],
                row["cycle"],
                row["run_id"],
                tuple(sorted(sample["auras"])),
                tuple(sorted(sample.get("statuses") or [])),
            )
            grouped[key].setdefault(
                states,
                {
                    "hit_index": idx,
                    "trace_index": i,
                    "t": hit["t"],
                    "event_id": key,
                    "target_id": row["target_id"],
                    "phase": sample["phase"],
                    "auras": sample["auras"],
                    "statuses": sample.get("statuses") or [],
                },
            )
    samples = [next(iter(v.values())) for v in grouped.values() if len(v) == 1]
    examples = {}
    for sample in samples:
        examples.setdefault(
            bool({"cryo", "frozen"}.intersection(sample["auras"] + sample["statuses"])),
            sample,
        )
    return {
        "hit_rows": len(hits),
        "linked_known_samples": len(samples),
        "examples": list(examples.values()),
        "check": "只列同一事件可回查的目标样本。按 phase 核实命中前状态和有效暴击。无记录不代表无冰。",
    }


def _direct_credits(log, model, actor, window):
    """Expose both the selected recipient and any explicitly identified source."""
    declared = {
        item["id"]: (idx, item)
        for idx, item in enumerate(model.get("events") or [])
        if item.get("type") == "energy_direct" and item.get("id")
    }
    for idx, event in enumerate(log):
        if (
            event.get("type") != "energy_direct"
            or event.get("status") != "passed"
            or event.get("source_cycle", event.get("cycle")) != 0
        ):
            continue
        if window and not window["from"] <= event["t"] <= window["through"]:
            continue
        target = next(
            (e for e in event.get("energy", []) if e.get("character") == actor), None
        )
        if not target:
            continue
        item = {
            "event_id": event.get("id"),
            "t": event["t"],
            "log_index": idx,
            "recipient": actor,
            "action_id": event.get("action_id"),
            **{
                key: target[key]
                for key in ("base_amount", "raw", "gain", "overflow")
                if key in target
            },
        }
        cause = event.get("resource_cause") or {}
        if cause:
            item["source"] = {
                k: cause[k] for k in ("owner", "source_id", "source_part") if k in cause
            }
        if event.get("id") in declared:
            i, source = declared[event["id"]]
            item.update(
                declared_amount=(source.get("amounts") or {}).get(actor),
                declaration=f"/rotation_model/events/{i}",
            )
        yield item


def _actor_slice(plan, result, row, offset, limit, query):
    actor = row["id"]
    model = plan.get("rotation_model") or {}
    abilities = {
        a["id"]: a for a in model.get("abilities", []) if a.get("character") == actor
    }
    log = (result.get("rotation_check") or {}).get("event_log") or []
    passed = {}
    for x in log:
        if (
            x.get("type") == "action"
            and x.get("status") == "passed"
            and x.get("character") == actor
            and x.get("source_cycle", x.get("cycle")) == 0
        ):
            key = x.get("action_id", x.get("id"))
            passed[key] = None if key in passed else x
    actions = [
        {
            "action_id": a["id"],
            "t": passed[a["id"]]["t"],
            "slot": abilities[a["ability_id"]].get("action_type_id"),
        }
        for a in model.get("actions", [])
        if a.get("ability_id") in abilities and passed.get(a.get("id"))
    ]
    window = None
    if "start_action" in query or "check_action" in query:
        first, last = (
            identifier(query.get(k)) for k in ("start_action", "check_action")
        )
        if (
            not passed.get(first)
            or not passed.get(last)
            or passed[first]["t"] >= passed[last]["t"]
        ):
            raise WorkerError(
                "invalid_request", "请指定该角色先后执行且唯一的起点动作与待检查动作。"
            )
        a, b = passed[first]["t"], passed[last]["t"]
        window = {
            "start_action": first,
            "check_action": last,
            "from": a,
            "through": b,
            "elapsed": round(b - a, 6),
            "scope": "从动作开始到检查点。delay_limit_s 是最晚到账的时间差，相等须查同刻顺序。"
            "按资料选择独立来源、起算偏移、消耗与门槛。可编辑时可用 counter_window 另行试算。",
        }
        actions = [x for x in actions if a <= x["t"] <= b]
    occurrences = Counter(h.get("id") for h in result.get("hits", []))
    hits = [
        {
            "hit_id": h["id"],
            "t": h["t"],
            "hit_index": i,
            "single_record": occurrences[h["id"]] == 1
            and h.get("count") == 1
            and h.get("result_weight", 1) == 1,
            **(
                {"delay_limit_s": round(window["through"] - h["t"], 6)}
                if window
                else {}
            ),
        }
        for i, h in enumerate(result.get("hits", []))
        if not window or window["from"] <= h["t"] <= window["through"]
        if h.get("character") == actor and h.get("id")
    ]
    direct = list(_direct_credits(log, model, actor, window))
    income = income_page(plan, log, actor, window, offset, limit)
    size = max(len(actions), len(hits), len(direct), income.get("decisive_credit_rows", 0))
    if offset > size:
        raise WorkerError("invalid_request", "偏移超过当前角色的记录范围。")
    detail = {
        "actor": actor,
        "observed_actions": len(actions),
        "hit_rows": len(hits),
        "actions": actions[offset : offset + limit],
        "hits": hits[offset : offset + limit],
        "constellation": row.get("constellation"),
        "direct_credits": direct[offset : offset + limit],
        "direct_credit_rows": len(direct),
        **income,
        **({"window": window} if window else {}),
        "next_offset": offset + limit if offset + limit < size else None,
        "scope": "动作、命中、直接回能独立分页。直接回能按受益者列出，沿来源查实际提供者的命座和触发依据。"
        "一段多击不等于多次进度。"
        "若动作需要层数或资源，查对应来源和计时起点，再试算最晚到账。",
    }
    if (
        type(row.get("db_character_id")) is int
        and type(row.get("constellation")) is int
        and 0 <= row["constellation"] <= 6
        and row.get("element")
    ):
        detail["counter_origins"] = {
            "view": "counter_origins",
            "request": {
                "character_id": row["db_character_id"],
                "constellation": row["constellation"],
                "version_line": row["version_line"],
            },
        }
    return detail


def inspect_mechanics(plan, calculated, characters, query):
    query = dict(query)
    recorded = query.pop("recorded_only", False)
    if type(recorded) is not bool:
        raise WorkerError("invalid_request", "recorded_only 必须是布尔值。")
    fields(
        query, ("view",), ("actor", "offset", "limit", "start_action", "check_action")
    )
    team = formation(characters, plan)
    out = {
        "view": "mechanic_review",
        "acceptance_effect": "none",
        "authority": "recorded_leads_only",
        "team": team,
        "actors": [x["id"] for x in characters],
    }
    for kind in (team or {}).get("check", {}):
        if kind == "electro":
            out["electro"] = _electro(plan, calculated, recorded_only=recorded)
        if kind == "cryo":
            out["cryo"] = _cryo(calculated["result"])
    if "actor" in query:
        who = identifier(query["actor"])
        rows = [r for r in characters if r["id"] == who]
        if len(rows) != 1:
            raise WorkerError("invalid_request", "请用本方案唯一的角色 ID。")
        out["resource_review"] = _actor_slice(
            plan,
            calculated["result"],
            rows[0],
            integer(query.get("offset", 0), 0, 1_000_000),
            integer(query.get("limit", 8), 1, 16),
            query,
        )
    elif len(query) != 1:
        raise WorkerError("invalid_request", "分页或选择动作时请指定 actor。")
    return out
