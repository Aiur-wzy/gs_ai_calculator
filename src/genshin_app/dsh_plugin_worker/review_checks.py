"""Small, advisory checks for a verified calculation. Never part of approval identity."""
from __future__ import annotations

from genshin_app.task_evidence_scope import (
    calculation_currency,
    database_snapshot,
    evidence_scope,
)
from genshin_engine.execution_control import ExecutionCancelled

from .equipment_sources import equipment_source_review
from .factor_review import enemy_reductions
from .panel_review import declared_roll_conflicts
from .protocol import WorkerError
from .talent_review import talent_review

_OPTIONAL = (OSError, ValueError, TypeError, AttributeError, IndexError, KeyError, OverflowError)


def _snapshot(state, **counts):
    # Only numbers and fixed labels cross the boundary. No actor IDs, user
    # instructions, arbitrary text from plans or source documents.
    return {"version": 1, "scope": state, "acceptance_effect": "none",
            "counts": {k: v for k, v in counts.items() if type(v) is int and v > 0}}


def summarize(levels, execution):
    """Absence of a signal is not proof of correct modelling."""
    energy = execution.get("energy") or {}
    sources = energy.get("sources") or {}
    coverage = execution.get("buff_coverage") or {}
    outcomes = execution.get("hit_outcomes") or {}
    samples = energy.get("burst_samples") or {}
    pending = sum(1 for item in (levels or {}).get("items", [])
                  if (item.get("declared") or item.get("undeclared")) and item.get("status") != "ready")
    # Frontline attribution is checked only for weapon particle production.
    # A direct refund can be paid to someone off the field.
    particle_groups = [g for g in sources.get("groups", [])
                       if g.get("source_kind") == "weapon" and g.get("type") == "energy_spawn"]
    weapon = sum(g.get("other_frontline", 0) for g in particle_groups)
    incomplete = (not levels or levels.get("status") == "unavailable" or not outcomes
                  or coverage.get("status") == "unavailable" or sources.get("groups_truncated")
                  or sources.get("unmatched_events") or any(
                      g.get("unknown_frontline") or not g.get("action_owner")
                      for g in particle_groups))
    return _snapshot("partial" if incomplete else "current",
                     level_differences=(levels or {}).get("different_abilities"),
                     undeclared_levels=(levels or {}).get("undeclared_abilities"),
                     pending_slots=pending, missed_contacts=outcomes.get("missed"),
                     weapon_other_frontline=weapon, mixed_crit_groups=coverage.get("mixed_crit_groups"),
                     unsampled_bursts=samples.get("unmapped_rows", 0) + sum(
                         a["rows"] - a["start_samples"] for a in samples.get("actors", [])))


def current_checks(jobs, plan, execution, *, focus=None):
    try:
        levels = talent_review(plan, jobs)
        result = summarize(levels, execution)
        conflicts = declared_roll_conflicts(plan)
        if conflicts:
            result["counts"]["declared_roll_conflicts"] = len(conflicts)
        reductions = enemy_reductions(plan.get("manual_template"))
        if reductions:
            result["counts"]["negative_enemy_reductions"] = reductions["negative_count"]
        equipment = equipment_source_review(plan)
        if equipment:
            result["counts"]["equipment_source_conflicts"] = equipment["conflicting_groups"]
        # Keep review cards free of plan identifiers. Only the originating
        # document's progress tool may include actionable details.
        if focus is not None:
            slots = [{k: row[k] for k in ("actor", "slot", "table_level", "undeclared", "different",
                                          "ability_ids", "ability_ids_truncated") if k in row}
                     for row in (levels or {}).get("items", []) if row.get("undeclared") or row.get("different")]
            if slots:
                focus["level_slots"] = slots
            if conflicts:
                focus["roll_limits"] = [{"character": c["character"], "first": c["issues"][0]} for c in conflicts]
        return result
    except ExecutionCancelled:
        raise
    except _OPTIONAL:
        return _snapshot("unavailable")


def card_checks(jobs, owner, review, calculated):
    """Use the board reader's verified result, or the shared native result cache.

    Never consult a more recent candidate or reinterpret an old build with a
    new database. Rechecking during approval uses only the original review.
    """
    from .progress import execution_summary

    try:
        if calculated is None:
            *_, calculated = jobs.reviewed_calculation(owner, review["run_id"])
        if calculated["result_receipt"]["result_fingerprint"] != review["result_fingerprint"]:
            raise WorkerError("artifact_changed", "计算结果与送审记录不一致。")
        if not jobs.database:
            return _snapshot("unavailable")
        scope = evidence_scope(database_snapshot(jobs.database), database_path=jobs.database)
        state = calculation_currency(calculated, calculated["plan"], scope, trusted_result=True)
        if state != "current":
            return _snapshot("historical" if state in {
                "calculation_database_changed", "calculation_policy_changed"} else "unavailable")
        return current_checks(jobs, calculated["plan"], execution_summary(calculated))
    except (ExecutionCancelled, WorkerError):
        raise
    except _OPTIONAL:
        return _snapshot("unavailable")
