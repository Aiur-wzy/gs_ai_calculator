"""Small, advisory projections of the bound input and its latest verified run."""
from __future__ import annotations

import json
import sqlite3
from collections import Counter

from genshin_app.equipment.files import fingerprint
from genshin_app.task_evidence import compact_review, review_records, source_record
from genshin_app.task_evidence_scope import database_snapshot, evidence_scope
from genshin_db import queries
from genshin_db.equipment_queries import equipment_read_session
from genshin_engine.execution_control import ExecutionCancelled

from . import task_records
from .buff_coverage import coverage_summary
from .cast_comparison import component_example
from .damage_review import damage_examples
from .decisive_income import decisive_income
from .energy_hits import timing_summary
from .energy_sources import burst_credit_timing, energy_sources
from .factor_review import executed_factors
from .hit_review import missed_hits
from .jobs import digest
from .mechanic_review import db_element, formation
from .panel_review import panel_review
from .protocol import WorkerError
from .prototype_fields import declaration_summary
from .publication_review import publication_review
from .review_checks import current_checks


def _object(value):
    return value if isinstance(value, dict) else {}


def _text(value):
    # Never collapse two different IDs into a single truncated identity.
    return value if isinstance(value, str) and len(value) <= 128 else None


def _number(value):
    return value if type(value) in (int, float) else None


def _refinement(weapon):
    # A native weapon can have several independently selected affix slots.
    # A single summary rank is only meaningful when all known choices agree.
    slots = weapon.get("refinements", [])
    if not isinstance(slots, list):
        return None
    choices = [_object(slot).get("refinement") for slot in slots]
    if "refinement" in weapon:
        choices.append(weapon["refinement"])
    if any(type(rank) is not int or not 1 <= rank <= 5 for rank in choices):
        return None
    return choices[0] if len(set(choices)) == 1 else None


def _characters(plan, database, board):
    template = _object(plan.get("manual_template"))
    team = plan.get("team") if board else template.get("characters")
    if not isinstance(team, list):
        return [], True
    gear = _object(plan.get("equipment_inputs"))
    rows = []
    for actor in team[:4]:
        actor = _object(actor)
        cid = _text(actor.get("id"))
        equipment = actor if board else _object(gear.get(cid))
        ref = _object(equipment.get("character_ref"))
        progression = actor if board else _object(equipment.get("progression"))
        weapon = _object(equipment.get("weapon"))
        line = (ref.get("version_line") or _object(equipment.get("data_version")).get("version_line")
                or plan.get("version_line") or _object(template.get("meta")).get("version_line"))
        line = line if line in ("release", "beta") else "release"
        row = {"id": cid, "name": _text(actor.get("name")), "version_line": line,
               "db_character_id": _number((actor if board else ref).get("db_character_id")),
               "constellation": _number(progression.get("constellation")),
               "weapon_id": _number(weapon.get("weapon_id")), "weapon_name": _text(weapon.get("name")),
               "refinement": _refinement(weapon)}
        rows.append(row)
    # A manually entered display label is not a reliable database identity.
    if rows:
        with equipment_read_session(database):
            for index, row in enumerate(rows):
                for kind, identity, field, lookup in (
                        ("character", row["db_character_id"], "name", queries.get_character_detail),
                        ("weapon", row["weapon_id"], "weapon_name", queries.get_weapon_detail)):
                    if type(identity) is int and 0 < identity <= 2**53 - 1:
                        try:
                            item = lookup(database, identity, version_line=row["version_line"], sections=[kind])
                            row[field] = _text(item[kind].get("name"))
                            if kind == "character":
                                member = _object(team[index]) if board else _object(gear.get(row["id"]))
                                ref = _object(member.get("character_ref"))
                                if board and (ref.get("kind") != "database" or ref.get("entity_type") != "character"
                                              or ref.get("database_id") != identity):
                                    continue
                                if not board and ref.get("version_line") != _object(member.get("data_version")).get("version_line"):
                                    continue
                                elem = db_element(item[kind], ref, board_element=member.get("element") if board else None)
                                if elem:
                                    row["element"] = elem
                        except (queries.NotFoundError, OSError, ValueError, sqlite3.Error):
                            row[field] = None
    return rows, len(team) > len(rows) or any(row["id"] is None for row in rows)


def _actions(rows, *, abilities=None):
    if not isinstance(rows, list):
        return {"action_count": None, "actions": [], "actions_truncated": True}
    counts = Counter()
    for row in rows:
        row = _object(row)
        if abilities is not None:
            row = abilities.get(_text(row.get("ability_id")), {})
        counts[_text(row.get("character")), _text(row.get("action_type_id"))] += 1
    return {"action_count": len(rows), "actions_truncated": len(counts) > 32 or any(None in pair for pair in counts),
            "actions": [{"character": cid, "action_type_id": kind, "count": count}
                        for (cid, kind), count in list(counts.items())[:32]]}


def input_summary(plan, database):
    if plan is None:
        return None
    board = plan.get("kind") == "genshin-whiteboard"
    characters, truncated = _characters(plan, database, board)
    team = formation(characters, plan) if not truncated else None
    model = plan if board else _object(plan.get("rotation_model"))
    abilities = model.get("abilities")
    by_id = {item["id"]: item for item in (abilities if isinstance(abilities, list) else [])
             if isinstance(item, dict) and _text(item.get("id"))}
    duration = plan.get("duration") if board else _object(plan.get("manual_template")).get("loop_duration")
    return {"kind": _text(plan.get("kind")), "duration": _number(duration), "characters": characters,
            **({"resonance": team} if team else {}),
            **({} if board else {"declarations": declaration_summary(plan)}),
            "characters_truncated": truncated, **_actions(model.get("actions"), abilities=None if board else by_id)}


def _burst_samples(bursts):
    """Summarize the whole observed window, including casts beyond the detail page."""
    actors = {}
    unknown = 0
    for row in bursts:
        actor = _text(row.get("character"))
        if not actor or actor not in actors and len(actors) >= 4:
            unknown += 1
            continue
        entry = actors.setdefault(actor, {"character": actor, "rows": 0, "start_samples": 0,
                                          "deficits": 0, "largest_deficit": None, "last_t": None,
                                          "last_action_id": None, "last_before": None})
        entry["rows"] += 1
        entry["last_t"] = _number(row.get("t"))
        entry["last_action_id"] = _text(row.get("action_id"))
        entry["last_before"] = None
        deficit = _number(row.get("deficit"))
        if row.get("balance_sample") != "action_start" or deficit is None or row.get("status") == "not_verified":
            continue
        entry["start_samples"] += 1
        entry["last_before"] = _number(row.get("before"))
        entry["deficits"] += int(deficit > 0)
        entry["largest_deficit"] = max(entry["largest_deficit"] or 0, deficit)
    return {"actors": list(actors.values()), "unmapped_rows": unknown, "observed_rows": len(bursts),
            "scope": "只汇总当前输入内的爆发记录。start_samples 仅含可核对的起手余额，未覆盖项请查原始事件。"}


def _optional(check, *args):
    # Additional review data must not change the availability of existing checks.
    try:
        return check(*args)
    except ExecutionCancelled:
        raise
    except (ValueError, TypeError, AttributeError, IndexError, KeyError, ArithmeticError):
        return None


def _followup(check, *args):
    try:
        return check(*args)
    except ExecutionCancelled:
        raise
    except Exception:  # noqa: BLE001 - never retry a progress read for an optional sample.
        return None


def execution_summary(calculated, *, observation=None):
    from genshin_app.calculation_assistance import energy_summary

    result = calculated["result"]
    rotation = _object(result.get("rotation_check"))
    log = rotation.get("event_log")
    # A checked repeat window is not another user-supplied rotation.
    actions = trace = None
    if observation is not None and log:
        from .action_observation import Handover
        trace = _followup(Handover, calculated)
        if trace and trace.eligible:
            actions = _followup(trace.starts, log)
        if actions is None or not trace.pair or not trace.eligible:
            trace = None
    if actions is None and log:
        actions = [row for row in log if row.get("type") == "action" and row.get("status") == "passed"
                   and row.get("source_cycle", row.get("cycle")) == 0]
    energy = energy_summary(result, calculated["plan"])
    bursts = [row for row in energy["bursts"] if row.get("source_cycle") == 0]
    checks = energy["energy_check"]
    counts = Counter()
    by_system = Counter()
    complete = True
    for i, hit in enumerate(result["hits"]):
        if trace:
            try:
                trace.hit(i, hit)
                if not trace.eligible:
                    trace = None
            except ExecutionCancelled:
                raise
            except Exception:  # noqa: BLE001 - a partial join cannot affect the progress read.
                trace = None
        counts[hit["character"], hit["skill"], tuple(hit.get("damage_type_ids", []))] += hit.get("count", 1)
        system = _text(hit.get("damage_system"))
        amount = _number(hit.get("expected"))
        if not system or amount is None or system not in by_system and len(by_system) >= 16:
            complete = False
        else:
            # The recorded amount already includes count and result_weight.
            by_system[system] += amount
    if trace and (candidate := _followup(trace.candidate)):
        observation.update(candidate)
    groups = [{"character": _text(cid), "skill": _text(skill), "damage_type_ids": [_text(t) for t in kinds[:8]],
               "count": count} for (cid, skill, kinds), count in list(counts.items())[:24]]
    window = _object(result.get("damage_report_window"))
    total = result.get("calculation_totals", result["summary"])
    comparison = {}
    coverage = coverage_summary(calculated, comparison=comparison)
    components = _optional(component_example, calculated)
    return {
        "total_damage": total.get("total_damage"),
        "by_character": total.get("by_character", {}),
        "by_system": dict(by_system) if complete else None,
        "damage_examples": _optional(damage_examples, result["hits"], total.get("total_damage"),
                                     result.get("damage_explanations")),
        "hit_outcomes": missed_hits(log),
        "multipliers": executed_factors(result["hits"]),
        "buff_coverage": coverage,
        **({"component_example": components} if components else {}),
        **({"cast_comparison": comparison} if comparison else {}),
        "validation_scope": result.get("validation_scope"),
        "observations": _object(_object(_object(calculated.get("report")).get(
            "default_assistance")).get("observations")).get("summary"),
        "report_end": window.get("end") if window.get("status") == "complete" else None,
        "hit_count": sum(counts.values()), "hit_groups": groups,
        "hit_groups_truncated": len(groups) < len(counts) or any(
            len(kinds) > 8 or any(len(key) > 128 for key in (cid, skill, *kinds)) for cid, skill, kinds in counts),
        **_actions(actions),
        "energy": {"state": energy["state"], "planned_burst_count": energy["planned_burst_count"],
                   "sources": energy_sources(calculated["plan"], log) if isinstance(log, list) else None,
                   "hit_timing": timing_summary(calculated["plan"], result),
                   "credit_timing": burst_credit_timing(bursts, log),
                   "decisive_income": _optional(decisive_income, calculated["plan"], log),
                   "declared_income_event_count": energy["declared_income_event_count"],
                   "energy_check": {key: checks.get(key) for key in (
                       "status", "opening_status", "cycle_status", "checked_cycles", "completed_cycles", "failed_cycle")},
                   "bursts": [{"action_id": _text(row.get("action_id")), "character": _text(row.get("character")),
                               **{key: row.get(key) for key in (
                                   "t", "status", "source_cycle", "before", "required", "deficit",
                                   "balance_sample", "credited_since_previous_q")}} for row in bursts[:16]],
                   "bursts_truncated": len(bursts) > 16, "burst_samples": _burst_samples(bursts)},
    }


def run_snapshot(jobs, owner, draft, latest):
    """Only the exact revision's latest submission may supply execution facts."""
    if latest is None:
        return None, None
    run = {"run_id": latest["id"], "state": latest["state"], "sequence": latest["sequence"],
           "input_revision": draft["revision"], "input_sha256": draft["input_sha256"]}
    saved = json.loads(latest["result"] or "{}")
    if "error" in saved:
        error = saved["error"]
        run["error"] = {"code": error.get("code"), "message": error.get("message", "")[:256]}
    if run["state"] != "settled":
        return run, None
    run["calculation_status"] = saved.get("calculation_status")
    try:
        key, _, receipt, _, _, _, calculated = jobs.reviewed_calculation(owner, run["run_id"])
        if receipt.get("result_fingerprint") != saved.get("receipt", {}).get("result_fingerprint"):
            raise WorkerError("artifact_changed", "保存的结果与本次运行不符。")
        run["artifact_sha256"] = key[1]
        return run, calculated
    except ExecutionCancelled:
        raise
    except (OSError, ValueError, KeyError, TypeError) as exc:
        run["evidence_error"] = getattr(exc, "code", None) or getattr(exc, "reason", "artifact_unavailable")
        return run, None


def _query_resources(jobs, owner, draft, notes):
    from .domain_state import workspace
    from .query_pages import QueryPages
    refs = (ref for row in notes for ref in [*row.get("source_refs", []), *row.get("adopted_refs", []), *row.get("input_refs", []),
                                             _object(row.get("source_part")).get("source_ref")])
    if not any(str(ref.get("reference", ref.get("id")) if isinstance(ref, dict) else ref).startswith("query-")
               for ref in refs):
        return {}
    with workspace(jobs, owner, draft["revision"], draft["plan"]) as session:
        QueryPages(jobs, owner, draft["revision"], session)
        return session.resources


def _host_turn(turn):
    """Only exact retained text can participate. A digest confers no approval."""
    if not isinstance(turn, dict) or turn.keys() - {"message", "text", "hash", "truncated"}:
        return "unknown", None
    if turn.get("truncated") is True:
        return "truncated", None
    message, text = turn.get("message"), turn.get("text")
    if (turn.get("truncated", False) is not False or not isinstance(text, str)
            or not (isinstance(message, str) and 0 < len(message) <= 256 and message.isprintable()
                    or type(message) is int and 0 <= message < 2**53)):
        return "unknown", None
    try:
        # The host stores at most 32,768 UTF-16 code units, potentially
        # splitting a surrogate pair. Never hash a prefix as a complete turn.
        if len(text) > 32768 or len(text.encode("utf-16-le")) > 65536:
            return "truncated", None
        if not text.strip() or not isinstance(turn.get("hash"), str):
            return "unknown", None
        # For a Unicode string, json_bytes is UTF-8 JSON.stringify(text).
        if turn["hash"] != fingerprint(text):
            return "hash_mismatch", None
        record = source_record(text, "host." + fingerprint(message), authority="plugin_host_turn")
    except UnicodeEncodeError:
        return "unknown", None
    return "verified", record


def _host_sources(turns, total, notes):
    # Mirror task-store's initial turn plus its latest retained history.
    retained = turns if len(turns) <= 12 else [turns[0], *turns[-11:]]
    total = len(turns) if total is None else total
    reserved = {record["id"] for record in notes}
    checked = [_host_turn(turn) for turn in retained]
    messages = {}
    for i, (_, record) in enumerate(checked):
        if record is not None:
            messages.setdefault(record["source_refs"][0]["reference"], []).append(i)
    for indices in messages.values():
        ids = {checked[i][1]["id"] for i in indices}
        if len(ids) != 1 or ids & reserved:
            for i in indices:
                checked[i] = "identity_conflict", None
        else:
            for i in indices[:-1]:
                checked[i] = "duplicate", None
    sources = [record for _, record in checked if record is not None]
    states = [status for status, _ in checked]
    return sources, {
        "mode": "request_only", "coverage": "not_assessed", "total": total,
        "status": ("empty" if not total else "complete" if len(sources) == total else
                   "partial" if sources else "unavailable"),
        "verified": len(sources), "omitted": total - len(retained),
        "truncated": states.count("truncated"), "statuses": states,
        "latest_status": states[-1] if states else "unknown",
        "first_text_fingerprint": retained[0]["hash"] if states and states[0] == "verified" else None,
        "latest_text_fingerprint": retained[-1]["hash"] if states and states[-1] == "verified" else None,
        "note": "仅在本次查询核对宿主保留的原题摘要。未验证或已截断的轮次未参与对照。"
                "不写入原生记录，不证明要求已落实或获得批准。",
    }


def progress(jobs, owner, *, user_turns=None, user_turn_count=None, pilot_topics=(), recheck=None, source_effects=False):
    for _ in range(2):
        snapshot = _progress(jobs, owner, user_turns, user_turn_count, pilot_topics,
                             recheck=recheck, source_effects=source_effects)
        # A simultaneous edit, retry or completion can race an expensive
        # saved-package check. Never publish the old run as the new head.
        with jobs.connection() as db:
            db.execute("BEGIN")
            if task_records.current(db, jobs, owner, snapshot):
                return snapshot
    raise WorkerError("progress_changed", "读取期间方案或运行已变化，请刷新进度。", retry="refresh_then_resubmit")


def _progress(jobs, owner, user_turns, user_turn_count, pilot_topics=(), *, recheck=None, source_effects=False):
    with jobs.connection() as db:
        db.execute("BEGIN")
        head = db.execute("SELECT revision,sha,input FROM candidates WHERE owner=?", (owner,)).fetchone()
        if head and digest(head["input"]) != head["sha"]:
            raise WorkerError("checkpoint_changed", "当前输入与保存的摘要不符，请核对候选。")
        draft = {"revision": head["revision"] if head else 0, "input_sha256": head["sha"] if head else None,
                 "plan": json.loads(head["input"]) if head else None}
        panels = panel_review(db, owner, draft)
        task_revision, notes = task_records.load(db, owner, draft["revision"])
        latest = jobs.matching_run(db, owner, draft["revision"], draft["input_sha256"])
    run, calculated = run_snapshot(jobs, owner, draft, latest)
    scope = (evidence_scope(database_snapshot(jobs.database), database_path=jobs.database)
             if notes or calculated else None)
    resources = _query_resources(jobs, owner, draft, notes)
    saved_notes = notes
    if user_turns is not None:
        # Append only to this private comparison. Host text never enters the
        # task journal, shared resource cache, candidate, or a run receipt.
        ephemeral, turn_summary = _host_sources(user_turns, user_turn_count, notes)
        notes = [*notes, *ephemeral]
    review = compact_review(review_records(notes, draft["plan"], task_id=task_records.task_id(owner),
                                          resources=resources, calculated=calculated, scope=scope, trusted_result=True))
    if user_turns is not None:
        review["host_turns"] = turn_summary
        review["details_ref"]["scope"] = "saved_findings_only"
        if turn_summary["total"] and turn_summary["latest_status"] != "verified":
            # The last complete source might belong to an earlier request.
            review["latest_task_text_fingerprint"] = review["execution_intent"] = None
    currency = review["report_basis"]["calculation_currency"]
    if run and run["state"] == "settled":
        run["calculation_currency"] = currency
        run["can_accept"] = (json.loads(latest["result"]).get("qualification", {}).get("can_accept")
                             if currency == "current" else None)
    observation = None
    if ((recheck or {}).get("observation") and run and run.get("can_accept") is True
            and run.get("calculation_status") == "complete"):
        from .action_observation import unregistered
        if _followup(unregistered, saved_notes):
            observation = {}
    execution = execution_summary(calculated, observation=observation) if currency == "current" else None
    focus = {}
    checks = current_checks(jobs, draft["plan"], execution, focus=focus) if execution else None
    if execution and draft["plan"].get("kind") == "genshin-plan":
        from .revision_review import boundary_samples
        views = ["mechanic_review", "revision_review"]
        focus.update(acceptance_effect="none", run_id=run["run_id"], samples=boundary_samples(calculated["result"]),
                     available_views=views, requests={view: {"action": "diagnostics",
                     "request": {"view": view, "run_id": run["run_id"]}} for view in views})
    publication = publication_review(draft["plan"], jobs.database)
    reply = {"revision": draft["revision"], "input_sha256": draft["input_sha256"], "task_revision": task_revision,
            **({"publication_review": publication} if publication else {}),
            "input": input_summary(draft["plan"], jobs.database), "task_review": review, "panel_review": panels,
            "run": run, "execution": execution,
            **({"review_checks": checks, "review_focus": focus} if execution else {})}
    if pilot_topics:
        from .pilot_facts import with_progress
        return with_progress(reply, pilot_topics, draft, saved_notes, calculated, scope, recheck=recheck,
                             observation=observation, source_effects=source_effects)
    return reply
