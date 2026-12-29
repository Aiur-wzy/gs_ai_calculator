"""Optional bounded projections. They never issue a read, edit or computation."""
from __future__ import annotations

import json

from genshin_engine.execution_control import ExecutionCancelled

from .protocol import WorkerError


def pilot_topics(params, allowed):
    if "pilot_topics" not in params:
        return ()
    topics = params["pilot_topics"]
    if (not isinstance(topics, list) or not 0 < len(topics) <= len(allowed)
            or not all(isinstance(t, str) and t in allowed for t in topics)
            or len(set(topics)) != len(topics)):
        raise WorkerError("invalid_request", "该读取不支持指定的核对主题。")
    return tuple(topics)


def progress_topics(params):
    if "recheck" not in params:
        return pilot_topics(params, ("requirements", "sources"))
    from .income_recheck import valid_locator
    check = params["recheck"]
    topics = pilot_topics(params, ("requirements", "sources", "impact"))
    if (not isinstance(check, dict) or not check or check.keys() - {"observation", "income"}
            or ("observation" in check and (check["observation"] is not True or "requirements" not in topics))
            or ("income" in check) != ("impact" in topics)
            or ("income" in check and not valid_locator(check["income"]))):
        raise WorkerError("invalid_request", "复查需要对应主题与有效的当前定位。")
    return topics


def _fits(entry):
    return len(json.dumps(entry, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()) <= 1024


def attach(reply, candidates, *, run=None, fingerprint=None):
    """Never allow an untrusted subprojection to choose its own scope."""
    for key, candidate in candidates.items():
        try:
            if not isinstance(candidate, dict) or not isinstance(candidate.get("facts"), dict):
                continue
            entry = {k: candidate[k] for k in ("state", "reason", "facts")}
            entry.update(revision=reply["revision"], input_sha256=reply["input_sha256"])
            if key == "requirements" or entry["reason"] == "income_recheck":
                entry["task_revision"] = reply["task_revision"]
            if run is not None:
                if not fingerprint or not run.get("artifact_sha256"):
                    continue
                entry.update(run_id=run["run_id"], artifact_sha256=run["artifact_sha256"],
                             result_fingerprint=fingerprint)
            if entry["reason"] == "income_dependency" and "income" in entry["facts"] and not _fits(entry):
                facts = dict(entry["facts"])
                ref = facts.pop("income")
                if "prior_sha256" in facts:
                    del facts["prior_sha256"]
                    facts.update(character=ref["actor"], weapon_id=ref["weapon_id"], event_id=ref["sample_event"],
                                 previous=reply["result"]["data"]["previous"])
                entry["facts"] = facts
            if _fits(entry):
                reply.setdefault("pilot_facts", {})[key] = entry
        except (KeyError, TypeError, ValueError, RecursionError, OverflowError):
            continue
    return reply


def with_progress(reply, topics, draft, notes, calculated, scope, *, recheck=None, observation=None,
                  source_effects=False):
    if not topics or not draft["plan"]:
        return reply
    run = reply.get("run") or {}
    verified = (calculated and run.get("calculation_currency") == "current"
                and run.get("calculation_status") == "complete" and run.get("can_accept") is True)
    package = calculated if verified else None
    basis = reply.get("task_review", {}).get("report_basis", {})
    fingerprint = basis.get("result_fingerprint")
    current = (verified and run.get("state") == "settled" and basis.get("binding") == "bound"
               and run.get("input_revision") == reply.get("revision")
               and run.get("input_sha256") == reply.get("input_sha256"))
    for key in topics:
        try:
            if key == "requirements":
                from .requirement_evidence import requirement_candidate
                item = requirement_candidate(draft["plan"], notes, package, scope)
                if not item and observation and current and (recheck or {}).get("observation"):
                    from .action_observation import unregistered
                    if unregistered(notes):
                        item = observation
            elif key == "impact" and (recheck or {}).get("income") and (not run or current):
                from .income_recheck import recheck_income
                item = recheck_income(draft, recheck["income"], package)
            elif key == "sources":
                from .source_evidence import source_pilot
                item = source_pilot(draft["plan"], package["result"] if package else None)
                if not item and source_effects is True and current:
                    from .damage_review import zone_candidate
                    item = zone_candidate(reply.get("execution"))
            else:
                continue
            attach(reply, {key: item}, run=run if verified else None, fingerprint=fingerprint)
        except ExecutionCancelled:
            raise
        except Exception:  # noqa: BLE001, S112 - optional projections cannot fail the original read.
            # A failed hint cannot convert a successful read into a retry.
            continue
    return reply
