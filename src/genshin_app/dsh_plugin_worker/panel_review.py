"""Compare committed panel choices with editable inputs in one read transaction."""
from __future__ import annotations

import json
import math
import re
from collections import Counter

from genshin_app.equipment.files import fingerprint, input_view
from genshin_app.equipment.panel_calculation import PROP_MAP
from genshin_app.equipment.panel_provenance import provenance_of
from genshin_app.equipment.panel_reference import REQUEST_SCHEMA
from genshin_app.equipment.roll_feasibility import aggregate_roll_feasibility
from genshin_app.equipment.schema import ELEMENTS, HEALING_STATS, _check, _json_guard
from genshin_app.whiteboard_schema import PANEL_KEYS
from genshin_engine.execution_control import ExecutionCancelled

from .jobs import digest
from .panel_selection import check_selection, panel_guard
from .protocol import WorkerError

_FILL_LIMIT = 96
_SNAPSHOT_LIMIT = 12
_KEYS = ("request_fingerprint", "panel_fingerprint", "panel_selection_fingerprint")


def _gear(plan, cid):
    return plan.get("equipment_inputs", {}).get(cid, {})


def _request(plan, cid):
    return provenance_of(_gear(plan, cid)).get("reference_request")


def _snapshot(db, owner, draft, receipt):
    revision, sha = receipt["revision"], receipt["input_sha256"]
    if type(revision) is not int or not 1 <= revision <= draft["revision"]:
        return None
    if revision == draft["revision"]:
        if sha != draft["input_sha256"]:
            return None
        plan = draft["plan"]
    else:
        row = db.execute("SELECT input FROM candidate_history WHERE owner=? AND revision=? AND sha=?",
                         (owner, revision, sha)).fetchone()
        if not row or digest(row[0]) != sha:
            return None
        plan = json.loads(row[0])
    if fingerprint(input_view(plan)) != receipt.get("input_fingerprint"):
        return None
    return plan


def _choices(db, owner, draft, pending):
    # Prefer the current request (including a restore to an earlier choice).
    # If its provenance was removed or rewritten, retain the latest selection
    # for this actor in this same native plan, visibly labelled as historical.
    found = {}
    reads = 0
    cursor = db.execute("SELECT response FROM edits WHERE owner=? AND sha GLOB 'candidate.fill/*' "
                        "ORDER BY rowid DESC LIMIT ?", (owner, _FILL_LIMIT + 1))
    for index, (raw,) in enumerate(cursor):
        if index == _FILL_LIMIT:
            return found, True
        receipt = json.loads(raw)
        if receipt.get("writes") is not True or receipt.get("edit_status") != "committed":
            continue
        choices = [row for row in receipt.get("panel_selections", []) if row["id"] in pending]
        if not choices:
            continue
        if reads == _SNAPSHOT_LIMIT:
            return found, True
        reads += 1
        saved = _snapshot(db, owner, draft, receipt)
        if saved and saved.get("plan_id") != draft["plan"]["plan_id"]:
            continue
        for item in choices:
            cid = item["id"]
            if cid not in pending:
                continue
            pair = saved, receipt, item
            found.setdefault(cid, pair)
            if saved is None or pending[cid] in (None, item.get("request_fingerprint")):
                found[cid] = pair
                del pending[cid]
        if not pending:
            break
    return found, False


def _numbers(plan, actor):
    stats = actor["stats"]
    values = {k: stats[k] for k in (*PANEL_KEYS, *HEALING_STATS, "static_atk_percent") if k in stats}
    bonuses = stats.get("dmg_bonus", {})
    values.update({"dmg_bonus:" + k: bonuses[k] for k in ELEMENTS if k in bonuses})
    # fill also sets this independent energy input. A later edit can change
    # either it or the manual template without changing the other.
    rotation = plan.get("rotation_model", {}).get("characters", [])
    slots = [row for row in rotation if row.get("id") == actor["id"]]
    if len(slots) == 1:
        values["rotation_model.energy_recharge"] = slots[0].get("energy_recharge")
    if any(v is not None and (type(v) not in (int, float) or not math.isfinite(v)) for v in values.values()):
        raise ValueError("invalid panel")
    return values


def _composition(request):
    main = request["artifacts"]
    artifacts = {key: main[key] for key in ("rarity", "level", "sands", "goblet", "circlet")}
    rolls = request.get("substats", [])
    rows = [{key: item[key] for key in ("prop_type", "count", "value_per_roll")} for item in rolls[:12]]
    if (any(artifacts[k] not in PROP_MAP for k in ("sands", "goblet", "circlet"))
            or any(row["prop_type"] not in PROP_MAP for row in rows)):
        raise ValueError("unknown property")
    return {"artifacts": artifacts, "substats": rows, "substats_omitted": len(rolls) - len(rows),
            "static_contribution_count": len(request.get("static_contributions", []))}


def _declaration(plan, cid):
    """An imported request can flag a discrepancy, never attest to the actual panel."""
    try:
        request = _request(plan, cid)
        gear, _, _ = check_selection(plan, cid, request)
        provenance = provenance_of(gear)
        identity = request["db_character_id"]
        if (type(identity) is not int or identity <= 0 or provenance.get("origin") != "agent_constructed"
                or provenance.get("entered_by") != "agent"):
            return None
        props = {k: request["artifacts"][k] for k in ("sands", "goblet", "circlet")}
        if all(isinstance(v, str) and v in PROP_MAP for v in props.values()):
            return {"db_character_id": identity, "artifacts": props}
    except (WorkerError, AttributeError, KeyError, TypeError, ValueError):
        pass
    return None


def declared_roll_conflicts(plan):
    """Only flag impossible *requests*. This never attests to the numeric panel.

    Read the declaration attached to this particular input, including on
    re-import. Do not count discarded panel queries or use editable notes,
    a newer candidate, or a different database to judge a saved result.
    """
    rows = []
    if not isinstance(plan, dict) or plan.get("kind") != "genshin-plan":
        return rows
    template = plan.get("manual_template")
    team = template.get("characters") if isinstance(template, dict) else None
    if not isinstance(team, list):
        return rows
    for actor in team[:4]:
        try:
            cid = actor["id"]
            if not isinstance(cid, str) or not _declaration(plan, cid):
                continue
            request = _request(plan, cid)
            _json_guard(request)
            errors = []
            _check(request, REQUEST_SCHEMA, "request", errors)
            if errors:
                continue
            limits = aggregate_roll_feasibility(request["artifacts"], request.get("substats", []))
            if limits["status"] == "infeasible":
                rows.append({"character": cid, "basis": "declared_reference_request",
                             "issues": limits["issues"], "acceptance_effect": "none"})
        except ExecutionCancelled:
            raise
        except (ValueError, KeyError, TypeError, AttributeError, OverflowError, RecursionError):
            continue
    return rows


def _compare(plan, actor, pair):
    saved, receipt, item = pair
    cid = actor["id"]
    missing = {"id": cid, "state": "unavailable", "reason": "selection_unverified"}
    if saved is None:
        return {**missing, "reason": "revision_unverified"}
    request = _request(saved, cid)
    original, selected, _ = check_selection(saved, cid, request)
    if ("record_fingerprint" in item and item["record_fingerprint"] != fingerprint(
            {k: v for k, v in item.items() if k != "record_fingerprint"})):
        return missing
    if (fingerprint(request) != item["request_fingerprint"]
            or fingerprint(selected["stats"]) != item["panel_fingerprint"]
            or not re.fullmatch("[0-9a-f]{64}", item["panel_selection_fingerprint"])):
        return missing
    budget = item["budget"]
    if budget["limits"] != request.get("budget", {}) or type(budget["exceeded"]) is not bool or any(
            type(budget[k]) not in (int, float) or not math.isfinite(budget[k]) for k in ("used", "crit_used")):
        return missing
    row = {"id": cid, "selection_revision": receipt["revision"], "selection_input_sha256": receipt["input_sha256"],
           **{key: item[key] for key in _KEYS}, "db_character_id": request["db_character_id"],
           "evidence": "receipt_and_revision" if "record_fingerprint" in item else "legacy_revision",
           **_composition(request), "budget": {k: budget[k] for k in ("used", "crit_used", "limits", "exceeded")}}
    gear = _gear(plan, cid)
    provenance = provenance_of(gear)
    current = provenance.get("reference_request")
    if not isinstance(current, dict):
        row["source_state"] = "missing"
    elif (fingerprint(current) != item["request_fingerprint"] or provenance.get("origin") != "agent_constructed"
          or provenance.get("entered_by") != "agent"):
        row.update(source_state="changed", current_request_fingerprint=fingerprint(current))
    else:
        row["source_state"] = "matched"
    ref = gear.get("character_ref") or {}
    if ref.get("db_character_id") != request["db_character_id"]:
        identity = "identity_changed" if ref.get("db_character_id") is not None else "identity_missing"
        return {**row, "state": "changed", "equipment_state": identity, "differences": None}
    try:
        check_selection(plan, cid, request)
        row["equipment_state"] = "matched" if gear.get("data_version") == original.get("data_version") else "version_changed"
    except WorkerError as error:
        row.update(equipment_state="changed", equipment_path=error.details["path"])
    before, now = _numbers(saved, selected), _numbers(plan, actor)
    differences = [{"stat": key, "selected": before.get(key), "current": now.get(key)}
                   for key in sorted(before.keys() | now.keys()) if before.get(key) != now.get(key)]
    changed = differences or row["equipment_state"] != "matched" or row["source_state"] != "matched"
    return {**row, "state": "changed" if changed else "matched", "differences": differences}


def _review(db, owner, draft):
    plan = draft["plan"]
    team = plan["manual_template"]["characters"]
    actors = team[:4]
    pending = {a["id"]: fingerprint(req) if (req := _request(plan, a["id"])) is not None else None for a in actors}
    ids = Counter(actor["id"] for actor in team)
    if not plan["plan_id"] or any(ids[cid] != 1 for cid in pending):
        raise ValueError("uncertain panel identity")
    choices, truncated = _choices(db, owner, draft, pending) if actors else ({}, False)
    rotation = (plan.get("rotation_model") or {}).get("characters", [])
    rows = []
    for actor in actors:
        cid = actor["id"]
        if cid in choices:
            try:
                row = _compare(plan, actor, choices[cid])
            except ExecutionCancelled:
                raise
            except (ValueError, KeyError, TypeError, AttributeError, OverflowError, RecursionError):
                row = {"id": cid, "state": "unavailable", "reason": "invalid_evidence"}
        elif truncated or pending[cid] is not None:
            row = {"id": cid, "state": "unavailable", "reason": "history_limit" if truncated else "receipt_missing"}
            if not truncated and (declaration := _declaration(plan, cid)):
                row["declaration_only"] = declaration
        else:
            row = {"id": cid, "state": "no_selection"}
        rows.append(row)
    for actor, item in zip(actors, rows, strict=True):
        slots = [row for row in rotation if row.get("id") == actor["id"]]
        if len(slots) == 1 and _gear(plan, actor["id"]).get("mode") == "panel":
            item["expected_panel"] = panel_guard(plan, actor, slots[0])
    counts = Counter(row["state"] for row in rows)
    status = next((k for k in ("changed", "unavailable", "matched") if counts[k]), "no_selection")
    conflicts = declared_roll_conflicts(plan)
    return {"status": status, "changed_count": counts["changed"], "unavailable_count": counts["unavailable"],
            **({"declared_roll_conflicts": conflicts} if conflicts else {}),
            "selected_count": counts["changed"] + counts["matched"],
            "difference_count": sum(len(r.get("differences") or []) for r in rows),
            "characters": rows, "history_truncated": truncated, "characters_truncated": len(team) > len(actors),
            "note": "只对照本方案已提交的选用修订与当前输入。变化可能是主动编辑，请核对原题。未复算或验证当前资料，不影响编辑与接受。"}


def panel_review(db, owner, draft):
    """Optional progress projection. The caller holds the head's read transaction."""
    try:
        plan = draft.get("plan")
        if not plan or plan.get("kind") != "genshin-plan":
            return None
        return _review(db, owner, draft)
    except ExecutionCancelled:
        raise
    except Exception:  # noqa: BLE001 - optional history cannot prevent a normal progress read
        return {"status": "unavailable", "selected_count": 0, "changed_count": 0, "difference_count": 0,
                "unavailable_count": 1, "characters": [], "note": "面板选用记录暂时无法核对，未影响当前输入。"}
