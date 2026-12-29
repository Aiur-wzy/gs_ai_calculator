"""Read one current, explicitly averaged weapon group. Never fetch a baseline here."""
from __future__ import annotations

import re
from bisect import bisect_left

from genshin_app.equipment.files import fingerprint
from genshin_app.equipment.reviewed_effects import RESOURCE_WEAPONS
from genshin_engine.execution_control import check_execution_cancelled
from genshin_engine.particle_quantities import (
    close_quantity,
    quantity,
    quantity_model_issue,
)

from .action_evidence import _id
from .impact_evidence import _Input, _number

_DIGESTS = ("basis_sha256", "dependency_sha256", "members_sha256")


def _natural(n):
    return type(n) is int and 0 <= n < 2**53


def valid_locator(ref):
    return (isinstance(ref, dict) and ref.keys() == {
        "v", "actor", "weapon_id", "basis_revision", "sample_event", *_DIGESTS}
        and type(ref["v"]) is int and ref["v"] == 1
        and _natural(ref["basis_revision"]) and ref["basis_revision"] > 0
        and _natural(ref["weapon_id"]) and ref["weapon_id"] > 0
        and all(_id(ref[key]) for key in ("actor", "sample_event"))
        and all(isinstance(ref[k], str) and re.fullmatch("[a-f0-9]{64}", ref[k]) for k in _DIGESTS))


def _group(plan, side, actor, wid):
    """Return nothing on partial groups, ambiguous ownership, unknown modes or rebinding."""
    rotation = plan["rotation_model"]
    gear = side.gear[actor]
    weapon = gear["weapon"]
    stats = side.actors[actor]["stats"]
    rate = stats["crit_rate"]
    if (not _number(rate) or not _id(plan.get("plan_id")) or weapon.get("weapon_id") != wid
            or not RESOURCE_WEAPONS.get(wid, "").endswith("GenerateBallWhenCritic")
            or not _natural(gear.get("character_ref", {}).get("db_character_id"))
            or not gear["character_ref"]["db_character_id"]):
        return
    for rows, index in (("actions", side.actions), ("abilities", side.abilities), ("events", side.events)):
        if len(index) != len(rotation[rows]) or not all(index.values()):
            return
    roster = side.index(rotation, "characters")
    if (not 1 <= len(roster) <= 4 or not all(roster.values()) or set(roster) != set(side.actors)
            or not all(side.actors.values()) or len(side.actors) != len(plan["manual_template"]["characters"])
            or len(roster) != len(rotation["characters"]) or actor not in roster
            or rotation.get("initial_frontline") not in roster):
        return
    # Who receives each pickup also depends on the occupants, not just
    # the pickup's own ID. Preserve switch order even at identical times.
    recipients = [(k, side.gear.get(k, {}).get("character_ref"), roster[k].get("element")) for k in sorted(roster)]
    if any(not isinstance(ref, dict) or not _natural(ref.get("db_character_id")) or not ref["db_character_id"]
           for _, ref, _ in recipients) or len({ref["db_character_id"] for _, ref, _ in recipients}) != len(roster):
        return
    switches = []
    for key, action in side.actions.items():
        if "switch_to" in action:
            if (action["switch_to"] not in roster or not _number(action["start"]) or not _natural(action["order"])
                    or action.get("repeat") != {"mode": "once"}):
                return
            switches.append((action["start"], action["order"], action["switch_to"], key))
    switches.sort()
    if len({row[:2] for row in switches}) != len(switches):
        return
    members = []
    amounts = set()
    for key, event in side.events.items():
        if event.get("type") != "energy_spawn" or event.get("source_kind") != "weapon":
            continue
        cast = _id(event.get("action_id"))
        if side.actor(cast) not in roster:
            return
        if side.actor(cast) != actor:
            continue
        check_execution_cancelled()
        action = side.actions[cast]
        credits = side.credits[key]
        if (len(credits) != 1 or len(members) >= 32 or event.get("count_mode") != "average"
                or event.get("resource_cause") or event.get("element") != "clear"
                or event.get("particle_type") != "particle" or event.get("lost_count", 0) != 0
                or not _number(event["count"]) or event["count"] <= 0):
            return
        credit = credits[0]
        if (credit.get("action_id", cast) != cast or credit.get("resource_cause")
                or credit.get("count_mode", "average") != "average"
                or any(row.get("repeat") != {"mode": "once"} or not _natural(row.get("order"))
                       for row in (action, event, credit))
                or not all(map(_number, (action["start"], event["t"], credit["credit_at"], credit["count"])))
                or not (action["start"], action["order"]) < (event["t"], event["order"])
                < (credit["credit_at"], credit["order"])
                or not close_quantity(quantity(credit["count"]), quantity(event["count"]))):
            return
        drop = dict(event)
        if "count_distribution" in event:
            distribution = side.rows(event, "count_distribution")
            if (len(distribution) > 64 or any(row.keys() != {"count", "probability"} or
                    not _natural(row["count"]) or not _number(row["probability"]) or row["probability"] > 1
                    for row in distribution)
                    or len({row["count"] for row in distribution}) != len(distribution)
                    or quantity_model_issue(event, credits)):
                return
            drop["count_distribution"] = sorted(distribution, key=lambda row: row["count"])
        at = credit["credit_at"], credit["order"]
        i = bisect_left(switches, at)
        if i < len(switches) and switches[i][:2] == at:
            return
        frontline = switches[i-1][2] if i else rotation["initial_frontline"]
        members.append((key, drop, credit, action, side.abilities[action["ability_id"]], frontline))
        amounts.add(event["count"])
    if len(amounts) != 1:
        return
    members.sort(key=lambda x: x[0])
    # Only digests leave this call. No prose, executable recipe or previous value.
    dependency = [plan["plan_id"], actor, gear["character_ref"], gear.get("character_entity_ref"),
                  gear.get("data_version"), weapon, rate]
    group = [recipients, rotation["initial_frontline"], switches, members]
    return fingerprint(dependency), fingerprint(group), members, rate


def locate(draft, previous, left, right, facts):
    """Only called after _income has found an actual, selected panel delta."""
    actor, wid = facts["character"], facts["weapon_id"]
    before = _group(previous, left, actor, wid)
    now = _group(draft["plan"], right, actor, wid)
    if (not now or not before or before[1] != now[1] or before[0] == now[0]
            or before[3] != facts["before"] or now[3] != facts["after"]
            or len(now[2]) != facts["count"] or facts["count"] != facts["credit_count"]):
        return
    descriptor = {"v": 1, "actor": actor, "weapon_id": wid, "basis_revision": draft["revision"],
                  "basis_sha256": draft["input_sha256"], "dependency_sha256": now[0], "members_sha256": now[1],
                  "sample_event": facts["event_id"]}
    if valid_locator(descriptor):
        return descriptor


def _executed(log, members, actor, recipients):
    """Confirm each declared member reached this run's ledger, never infer why it proc'd."""
    if not isinstance(log, list) or len(log) > 2048:
        return False
    wanted = {row["id"] for _, drop, credit, *_ in members for row in (drop, credit)}
    found = {}
    for i, row in enumerate(log):
        if i % 128 == 0:
            check_execution_cancelled()
        key = row.get("id")
        if key not in wanted or row.get("source_cycle", row.get("cycle")) != 0:
            continue
        if key in found or row.get("status") != "passed":
            return False
        found[key] = i, row
    if found.keys() != wanted:
        return False
    for key, drop, credit, action, ability, frontline in members:
        start, spawn = found[key]
        end, take = found[credit["id"]]
        if (start >= end or take.get("spawn_id") != key or ability["character"] != actor
                or spawn.get("lost_count") != 0 or take.get("remaining_count") != 0):
            return False
        for declaration, event, when in ((drop, spawn, "t"), (credit, take, "credit_at")):
            if (event.get("type") != declaration["type"] or event.get("t") != declaration[when]
                    or event.get("order") != declaration["order"] or event.get("count") != declaration["count"]
                    or event.get("count_mode") != "average" or event.get("action_id") != action["id"]):
                return False
        rows = take.get("energy", [])
        if (len(rows) != len(recipients) or {r.get("character") for r in rows} != recipients
                or take.get("frontline") != frontline
                or any(r.get("on_field") is not (r["character"] == take["frontline"])
                       or not _number(r.get("gain")) or not _number(r.get("overflow")) for r in rows)):
            return False
    return True


def recheck_income(draft, ref, package):
    if not valid_locator(ref) or draft["revision"] <= ref["basis_revision"]:
        return
    plan = draft["plan"]
    actor, wid = ref["actor"], ref["weapon_id"]
    side = _Input(plan, 1, income_only=True)
    now = _group(plan, side, actor, wid)
    if not now or now[:2] != (ref["dependency_sha256"], ref["members_sha256"]):
        return
    _, _, members, rate = now
    sample = next((m for m in members if m[0] == ref["sample_event"]), None)
    if not sample or package and not _executed(package["result"]["rotation_check"]["event_log"],
                                              members, actor, set(side.actors)):
        return
    key, event, credit, *_ = sample
    return {"state": "check", "reason": "income_recheck",
            "facts": {"income": ref, "character": actor, "weapon_id": wid, "mode": "average",
                      "action_id": event["action_id"], "event_id": key, "credit_id": credit["id"],
                      "count": len(members), "credit_count": len(members), "quantity": event["count"],
                      "after": rate}}
