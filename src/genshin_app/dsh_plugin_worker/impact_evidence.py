"""Bounded, read-only comparisons. Use original declarations and verified hit references only."""

from __future__ import annotations

from collections import Counter, defaultdict

from genshin_app.equipment.files import json_bytes
from genshin_app.equipment.reviewed_effects import RESOURCE_WEAPONS
from genshin_engine.execution_control import (
    ExecutionCancelled,
    check_execution_cancelled,
)
from genshin_engine.particle_quantities import (
    close_quantity,
    quantity,
    quantity_model_issue,
    uses_average,
)

from .action_evidence import _id, _rows, _unique
from .damage_review import _manual, _obj
from .factor_review import _valid
from .jobs import digest, file_stamp, input_bytes
from .protocol import WorkerError, fields, integer

# Bound processing before allocating joins. Limits apply to projections only.
_DECLARATIONS = 512
_RECORDS = 2048
_LINKS = 4096
_PROPERTIES = ("crit_rate", "crit_dmg", "energy_recharge")
_RESOURCE = ("energy_spawn", "energy_credit", "energy_direct", "energy_spend")


class _Limit(Exception):
    pass


def _limited(rows, limit):
    if not isinstance(rows, list) or len(rows) > limit:
        raise _Limit
    return rows


def _number(n):
    return _valid(n) and n >= 0


class _Input:
    """One side of the comparison. Duplicate ids remain unresolved."""

    def __init__(self, plan, multiplier, *, income_only=False):
        template = _obj(plan.get("manual_template"))
        rotation = _obj(plan.get("rotation_model"))
        model = _obj(plan.get("mechanics_model"))
        self.gear = _obj(plan.get("equipment_inputs"))
        self.remaining = _LINKS * multiplier
        self.limit = _RECORDS * multiplier
        if len(rotation.get("actions", [])) + len(rotation.get("events", [])) > _DECLARATIONS * multiplier:
            raise _Limit
        self.actors = self.index(template, "characters")
        self.actions = self.index(rotation, "actions")
        self.abilities = self.index(rotation, "abilities")
        self.events = self.index(rotation, "events")
        self.credits = defaultdict(list)
        self.attached = Counter()
        for event in self.rows(rotation, "events"):
            if event.get("type") == "energy_credit" and (key := _id(event.get("spawn_id"))):
                self.credits[key].append(event)
            if event.get("type") in _RESOURCE and (action := _id(event.get("action_id"))):
                self.attached[action] += 1
        if income_only:
            return
        self.rotation_actors = self.index(rotation, "characters")
        self.hits = self.index(template, "hits")
        self.buffs = self.index(template, "buffs")
        self.rules = self.index(model, "rules")
        self.bindings = {}
        for group, section in (
            ("hit_events", model),
            ("hit_patterns", model),
            ("action_hit_links", rotation),
        ):
            for row in self.rows(section, group):
                cast = _id(row.get("action_id"))
                if group == "hit_patterns":
                    offsets = row.get("offsets", [])
                    orders = row.get("orders", [])
                    if (
                        not isinstance(offsets, list)
                        or not isinstance(orders, list)
                        or len(offsets) != len(orders)
                    ):
                        continue
                    self.charge(len(offsets))
                    if token := _id(row.get("id")):
                        for i, order in enumerate(orders, 1):
                            # Exact instance IDs from mechanics_projection.project_action_hits.
                            self.bind(f"{token}:{i}", row.get("prototype_hit_id"), cast, order)
                else:
                    key = _id(row.get("hit_id"))
                    if key and not (
                        group == "action_hit_links"
                        and key in self.bindings
                        and (self.bindings[key] or (None, None))[1] == cast
                    ):
                        self.bind(key, key, cast, row.get("order"))
        self.by_prototype = Counter()
        for value in self.bindings.values():
            if value is not None:
                self.by_prototype[value[0]] += 1
                self.attached[value[1]] += 1

    def charge(self, n):
        self.remaining -= n
        if self.remaining < 0:
            raise _Limit
        if self.remaining % 128 < n:
            check_execution_cancelled()

    def rows(self, obj, key):
        items = _limited(obj.get(key, []), self.limit)
        self.charge(len(items))
        return _rows(obj, key)

    def index(self, obj, key):
        return _unique(self.rows(obj, key))

    def actor(self, cast):
        row = self.actions.get(cast) or {}
        ability = self.abilities.get(_id(row.get("ability_id"))) or {}
        return _id(ability.get("character"))

    def bind(self, event, prototype, cast, order):
        prototype = _id(prototype)
        self.bindings[event] = (
            (prototype, cast, order)
            if event not in self.bindings and self.hits.get(prototype) and self.actor(cast)
            else None
        )


def _shared(left, right):
    for key, original in left.items():
        if original is not None and (updated := right.get(key)) is not None and original != updated:
            yield key, original, updated


def _panels(left, right):
    for key, a, b in _shared(left.actors, right.actors):
        for field in _PROPERTIES:
            old, new = (_obj(side.get("stats")).get(field) for side in (a, b))
            if _number(old) and _number(new) and old != new:
                yield {
                    "source_type": "panel",
                    "source_id": key,
                    "character": key,
                    "field": field,
                    "before": old,
                    "after": new,
                }


def _declarations(left, right):
    """Changes to named inputs, not an estimate of what executed."""
    yield from _panels(left, right)
    for key, a, b in _shared(left.rotation_actors, right.rotation_actors):
        old, new = a.get("energy_recharge"), b.get("energy_recharge")
        if not _number(old) or not _number(new) or old == new:
            continue
        # The usual equipment change updates both declarations in lockstep.
        # Retain the separate ledger change only if the panels do not say it.
        if all(
            _obj(_obj(side.actors.get(key)).get("stats")).get("energy_recharge") == value
            for side, value in ((left, old), (right, new))
        ):
            continue
        yield {
            "source_type": "rotation",
            "source_id": key,
            "character": key,
            "field": "energy_recharge",
            "before": old,
            "after": new,
        }
    for key, a, b in _shared(left.actions, right.actions):
        actor = right.actor(key)
        if (
            actor
            and actor == left.actor(key)
            and _number(a.get("start"))
            and _number(b.get("start"))
            and a["start"] != b["start"]
            and a.get("ability_id") == b.get("ability_id")
        ):
            yield {
                "source_type": "action",
                "source_id": key,
                "character": actor,
                "field": "start",
                "before": a["start"],
                "after": b["start"],
                "count": right.attached[key],
            }
    for key, a, b in _shared(left.events, right.events):
        if a.get("type") == b.get("type") and a.get("type") in _RESOURCE:
            facts = {"source_type": b["type"], "source_id": key}
            if b["type"] == "energy_spawn":
                facts["count"] = len(right.credits[key])
            yield facts
    for key, a, b in _shared(left.hits, right.hits):
        if _id(a.get("character")) and a["character"] == b.get("character"):
            yield {
                "source_type": "prototype",
                "source_id": key,
                "character": a["character"],
                "count": right.by_prototype[key],
            }
    for kind, old, new in (
        ("buff", left.buffs, right.buffs),
        ("rule", left.rules, right.rules),
    ):
        for key, a, b in _shared(old, new):
            if any(a.get(k) != b.get(k) for k in a.keys() | b.keys() if k != "effects"):
                yield {"source_type": kind, "source_id": key}
                continue
            previous, current = left.index(a, "effects"), right.index(b, "effects")
            for eid, *_ in _shared(previous, current):
                yield {"source_type": kind, "source_id": key, "effect_id": eid}


def _income(left, right, changes, watched):
    """A conditional lead only. A recorded spawn never proves a hit, chance or provider."""
    eligible = {}
    for fact in changes:
        if fact.get("field") != "crit_rate" or min(fact["before"], fact["after"]) >= 1:
            continue
        actor = fact["character"]
        old, new = (_obj(side.gear.get(actor)) for side in (left, right))
        weapon = _obj(new.get("weapon"))
        wid = weapon.get("weapon_id")
        if (
            type(wid) is int
            and RESOURCE_WEAPONS.get(wid, "").endswith("GenerateBallWhenCritic")
            and old.get("weapon") == weapon
            and old.get("character_ref") == new.get("character_ref")
            and old.get("character_entity_ref") == new.get("character_entity_ref")
        ):
            eligible[actor] = (wid, fact)
    if not eligible:
        return
    groups = {}
    for key, event in right.events.items():
        if not event or event.get("type") != "energy_spawn" or event.get("source_kind") != "weapon":
            continue
        cast = _id(event.get("action_id"))
        actor = right.actor(cast)
        if (
            actor not in eligible
            or actor != left.actor(cast)
            or left.events.get(key) != event
            or event.get("count_mode") not in (None, "average")
            or event.get("resource_cause")
            or event.get("element") != "clear"
            or event.get("particle_type") != "particle"
            or event.get("repeat") != {"mode": "once"}
            or event.get("lost_count", 0) != 0
            or not _number(event.get("count"))
            or event["count"] <= 0
            or not _number(event.get("t"))
        ):
            continue
        credits = right.credits[key]
        if (
            not credits
            or credits != left.credits[key]
            or any(
                not right.events.get(_id(c.get("id")))
                or not left.events.get(c["id"])
                or not _number(c.get("count"))
                or not _number(c.get("credit_at"))
                or c["credit_at"] < event["t"]
                for c in credits
            )
            or not close_quantity(sum(quantity(c["count"]) for c in credits), quantity(event["count"]))
        ):
            continue
        if "count_distribution" in event:
            distribution = right.rows(event, "count_distribution")
            if any(
                type(item.get("count")) is not int
                or item["count"] < 0
                or not _number(item.get("probability"))
                or item["probability"] > 1
                for item in distribution
            ) or quantity_model_issue(event, credits):
                continue
        wid, change = eligible[actor]
        mode = "average" if uses_average(event, credits) else "unspecified"
        row = groups.setdefault(
            (actor, mode, event["count"]),
            {
                "character": actor,
                "weapon_id": wid,
                "mode": mode,
                "action_id": cast,
                "event_id": key,
                "credit_id": credits[0]["id"],
                "count": 0,
                "credit_count": 0,
                "quantity": event["count"],
                "before": change["before"],
                "after": change["after"],
            },
        )
        row["count"] += 1
        row["credit_count"] += len(credits)
        watched.add(key)
    yield from groups.values()


def _effect_links(side, hit, event, graph, result):
    """Recover the actual rule or manual buff from the engine's trace pointer."""
    matches = {
        (_id(row.get("buff_id")), _id(row.get("effect_id"))) for row in side.rows(hit, "matched_effect_refs")
    }
    refs = _limited(event.get("modifier_refs", []), side.limit)
    # Several formula fields can point at the same modifier. Charge the
    # larger of the two lists even if their lengths are inconsistent.
    side.charge(max(0, len(refs) - len(matches)))
    traces = result.get("mechanics_trace", [])
    if not isinstance(traces, list):
        return
    modifiers = _obj(graph.get("modifiers"))
    for ref in refs:
        mod = _obj(modifiers.get(_id(ref)))
        if (mod.get("buff_id"), mod.get("effect_id")) not in matches:
            continue
        link = _obj(mod.get("execution"))
        pointer = _id(link.get("trace_ref")) or ""
        index = pointer.removeprefix("/mechanics_trace/")
        if not pointer.startswith("/mechanics_trace/") or not index.isdecimal() or int(index) >= len(traces):
            continue
        trace = _obj(traces[int(index)])
        if (
            trace.get("event_id") != hit.get("id")
            or trace.get("projected_effect_id") != mod.get("effect_id")
            or not _id(trace.get("effect_id"))
            or trace["effect_id"] != link.get("effect_id")
        ):
            continue
        if trace.get("type") == "effect_applied" and _id(trace.get("rule_id")) == link.get("rule_id"):
            yield "rule", _id(trace.get("rule_id")), trace["effect_id"]
        elif trace.get("type") == "manual_effect_applied":
            yield "buff", _id(trace.get("buff_id")), trace["effect_id"]


def _bound_hit(side, hit, source):
    """Join declared prototype to execution, never by label, nearest time or string prefix."""
    key = hit["id"]
    binding = side.bindings.get(key)
    if not binding or source.get("lineage_status") != "execution_bound":
        return None
    prototype, cast, order = binding
    original = side.hits[prototype]
    if (
        source.get("cycle") != 0
        or source.get("action_id") != cast
        or side.actions[cast].get("ability_id") != source.get("ability_id")
        or original.get("character") != hit.get("character")
        or hit.get("character") != side.actor(cast)
        or original.get("damage_system") != hit.get("damage_system")
    ):
        return None
    return prototype, order


def _samples(side, calculated, changed, *, defaults=False):
    """Index references by changed object. A sample may belong to several groups."""
    result = calculated["result"]
    graph = _obj(result.get("damage_explanations"))
    hits = _limited(result.get("hits", []), side.limit)
    log = _limited(_obj(result.get("rotation_check")).get("event_log", []), side.limit)
    if len(hits) + len(log) > side.limit:
        raise _Limit
    ids = Counter(_id(h.get("id")) for h in hits)
    events, sources = _obj(graph.get("events")), _obj(graph.get("sources"))
    output = defaultdict(dict)
    matched = 0
    effect_change = any(k in ("rule", "buff") for k, *_ in changed)
    for index, hit in enumerate(hits):
        if index % 128 == 0:
            check_execution_cancelled()
        key = _id(hit.get("id"))
        actor = _id(hit.get("character"))
        event = _obj(events.get(_id(hit.get("explanation_ref"))))
        source = _obj(sources.get(_id(event.get("source_ref"))))
        if (
            not key
            or not actor
            or ids[key] != 1
            or not _number(hit.get("t"))
            or not _number(hit.get("expected"))
            or event.get("event_id") != key
            or event.get("character") != actor
            or event.get("t") != hit["t"]
            or _obj(event.get("outcome")).get("origin") != "engine_formula"
            or source.get("character") != actor
            or source.get("damage_system") != hit.get("damage_system")
            or hit.get("target_id", source.get("target_id")) != source.get("target_id")
        ):
            continue
        matched += 1
        bound = _bound_hit(side, hit, source)
        links = set()
        if bound:
            prototype, _order = bound
            cast = source["action_id"]
            for tag in (("prototype", prototype, None), ("action", cast, None)):
                if tag in changed:
                    links.add(tag)
            if defaults and hit.get("damage_system") == "stellar":
                route = _manual(side.hits[prototype], "stellar")
                if (
                    route[1] == "default_layers"
                    and _number(route[2])
                    and route[2] == _obj(hit.get("zones")).get("system_factor")
                ):
                    links.add(("default_layers", actor, None))
        if effect_change:
            for kind, label, effect in _effect_links(side, hit, event, graph, result):
                for tag in ((kind, label, None), (kind, label, effect)):
                    if tag in changed:
                        links.add(tag)
        if not links:
            continue
        # Weight and expected damage are outputs, not identity fields.
        identity = (
            actor,
            hit.get("damage_system"),
            key,
            hit["t"],
            hit.get("count", 1),
            bound,
            source.get("cycle"),
            source.get("target_id"),
            source.get("action_id"),
            source.get("component_id"),
            source.get("ability_id"),
            hit.get("damage_type_ids"),
        )
        for link in links:
            output[link, actor][key] = (identity, hit, index)
    return output, len(hits) - matched


def _differences(left, right, previous, current, changes):
    targets = {(f["source_type"], f["source_id"], f.get("effect_id")) for f in changes}
    before, missing = _samples(left, previous, targets) if left and targets else ({}, 0)
    after, unknown = _samples(right, current, targets, defaults=True)
    rows = []
    for (key, actor), group in after.items():
        kind, label, part = key
        sample = max(group.values(), key=lambda item: (item[1]["expected"], item[1]["id"]))
        _identity, hit, index = sample
        facts = {
            "source_type": kind,
            "source_id": label,
            "character": actor,
            "count": len(group),
            "event_id": hit["id"],
            "hit_index": index,
            "expected": hit["expected"],
            "t": hit["t"],
            "amount": sum(item[1]["expected"] for item in group.values()),
        }
        if part:
            facts["effect_id"] = part
        if kind != "default_layers":
            old = before.get((key, actor), {})
            paired = {k for k, item in group.items() if k in old and old[k][0] == item[0]}
            facts.update(
                previous_count=len(old),
                paired=len(paired),
                previous_amount=sum(item[1]["expected"] for item in old.values()),
                changed=sum(old[k][1]["expected"] != group[k][1]["expected"] for k in paired),
            )
            if hit["id"] in paired:
                facts.update(
                    previous_hit_index=old[hit["id"]][2],
                    previous_expected=old[hit["id"]][1]["expected"],
                )
        rows.append(facts)
    for (key, actor), old in before.items():
        if (key, actor) in after:
            continue
        _, sample, index = max(old.values(), key=lambda item: item[1]["expected"])
        facts = {
            "source_type": key[0],
            "source_id": key[1],
            "character": actor,
            "previous_count": len(old),
            "previous_hit_index": index,
            "event_id": sample["id"],
            "previous_expected": sample["expected"],
        }
        if key[2]:
            facts["effect_id"] = key[2]
        rows.append(facts)
    return rows, missing + unknown


def _credits(side, result, changes, watched):
    """Per-recipient observations in log order. A later same-tick pickup cannot fund an earlier start."""
    actions = {row["source_id"] for row in changes if row["source_type"] == "action"}
    recharge = {row["character"] for row in changes if row.get("field") == "energy_recharge"}
    watched.update(row["source_id"] for row in changes if row["source_type"] in _RESOURCE)
    if not (watched or actions or recharge):
        return
    log = _limited(_obj(result.get("rotation_check")).get("event_log", []), side.limit)
    next_start, at, origins = {}, {}, {}
    for index, event in enumerate(log):
        if event.get("source_cycle", event.get("cycle")) != 0 or event.get("status") != "passed":
            continue
        if event.get("type") == "energy_spawn" and (key := _id(event.get("id"))):
            origins[key] = None if key in origins else index
        if event.get("type") == "action" and event.get("energy_admission") and _number(event.get("t")):
            at.setdefault((_id(event.get("character")), event["t"]), index)
    for index in range(len(log) - 1, -1, -1):
        if index % 128 == 0:
            check_execution_cancelled()
        event = log[index]
        if event.get("source_cycle", event.get("cycle")) != 0 or event.get("status") != "passed":
            continue
        t = event.get("t")
        if not _number(t):
            continue
        if event.get("type") == "action" and event.get("energy_admission"):
            next_start[_id(event.get("character"))] = index
            continue
        key = _id(event.get("id"))
        declaration = side.events.get(key)
        if (
            not declaration
            or event.get("type") not in ("energy_credit", "energy_direct")
            or event["type"] != declaration.get("type")
        ):
            continue
        spawn = _id(event.get("spawn_id"))
        extra = {}
        if event["type"] == "energy_credit":
            origin = origins.get(spawn)
            if (
                origin is None
                or origin >= index
                or declaration.get("spawn_id") != spawn
                or not side.events.get(spawn)
                or not _number(log[origin].get("t"))
                or log[origin]["t"] > t
            ):
                continue
            extra.update(spawn_id=spawn, spawn_t=log[origin]["t"])
        linked = (
            key in watched
            or spawn in watched
            or (side.events.get(spawn) or declaration).get("action_id") in actions
        )
        for receipt in side.rows(event, "energy"):
            who = _id(receipt.get("character"))
            if (
                not who
                or not (linked or who in recharge)
                or not _number(receipt.get("gain"))
                or not _number(receipt.get("overflow"))
            ):
                continue
            fact = {
                "reason": "credit_timing",
                "event_id": key,
                "character": who,
                "log_index": index,
                "t": t,
                "gain": receipt["gain"],
                "overflow": receipt["overflow"],
                "after_same_tick_start": at.get((who, t), index) < index,
                **extra,
            }
            if type(receipt.get("on_field")) is bool:
                fact["on_field"] = receipt["on_field"]
            if who in next_start:
                later = log[next_start[who]]
                if later["t"] >= t and _id(later.get("action_id")):
                    fact.update(next_action_id=later["action_id"], next_action_t=later["t"])
            yield fact


def _projection(previous, current, saved, *, active=False, income_pair=None):
    check_execution_cancelled()
    if active and not saved:
        # Only this relation can be actionable on an unsimulated draft.
        # In particular, never scan the damage graph or full buff definitions.
        if not previous:
            return [], 0, 0
        left = _Input(previous, 1, income_only=True)
        right = _Input(current, 1, income_only=True)
        if income_pair is not None:
            income_pair.extend((left, right))
        incomes = _income(left, right, _panels(left, right), set())
        rows = [("declared", {"reason": "income_dependency", **facts}) for facts in incomes]
        return rows, len(right.actors), 0
    scale = 1 if active else 8
    left = _Input(previous["plan"] if saved else previous, scale) if previous else None
    right = _Input(current["plan"] if saved else current, scale)
    if income_pair is not None and left:
        income_pair.extend((left, right))
    changes = list(_declarations(left, right)) if left else []
    watched = set()
    incomes = list(_income(left, right, changes, watched)) if left else []
    samples, missing = _differences(left, right, previous, current, changes) if saved else ([], 0)
    rows = []
    for facts in incomes:
        rows.append(("declared", dict(reason="income_dependency", **facts)))
    for fact in samples:
        rows.append(
            (
                "observed" if "hit_index" in fact else "unknown",
                dict(reason="effect_sample", **fact),
            )
        )
    if saved and not active:
        rows.extend(("observed", row) for row in _credits(right, current["result"], changes, watched))
    for facts in changes:
        rows.append(("declared", dict(reason="source_changed", **facts)))
    checked = sum(
        map(
            len,
            (
                right.hits,
                right.buffs,
                right.rules,
                right.actors,
                right.rotation_actors,
                right.actions,
                right.events,
            ),
        )
    )
    return rows, checked, missing


def _priority(row):
    state, facts = row
    reason = facts["reason"]
    if reason == "income_dependency":
        priority = 0
    elif facts.get("source_type") == "default_layers":
        priority = 1
    else:
        priority = {"observed": 2, "unknown": 3, "declared": 4}[state]
    return (
        priority,
        -facts.get("amount", 0),
        facts.get("source_type", ""),
        facts.get("source_id", ""),
        facts.get("event_id", ""),
        facts.get("character", ""),
        facts.get("effect_id", ""),
    )


def capture_impact(output, draft, meta, previous, current, *, run=None, locate_income=False):
    """Optional candidate from material already read for a successful ordinary diagnostic."""
    try:
        sides = [] if locate_income else None
        rows, _, _ = _projection(previous, current, run is not None, active=True, income_pair=sides)
        eligible = (
            row
            for row in rows
            if row[1]["reason"] == "income_dependency"
            or row[0] == "observed"
            and row[1].get("amount", 0) > 0
            and (row[1].get("source_type") == "default_layers" or row[1].get("changed"))
        )
        selected = min(eligible, key=_priority, default=None)
        if selected is None:
            return
        state, info = selected
        facts = dict(info)
        reason = facts.pop("reason")
        if isinstance(meta, dict):
            facts["previous"] = meta
        item = {
            "revision": draft["revision"],
            "input_sha256": draft["input_sha256"],
            "state": "check" if state == "declared" or facts.get("source_type") == "default_layers" else "changed",
            "reason": reason,
            "facts": facts,
        }
        if run is not None:
            item["run_id"] = run
        if len(json_bytes(item)) <= 1024:
            output["impact"] = item
            if sides and reason == "income_dependency" and facts["mode"] == "average":
                from .income_recheck import locate
                locator = locate({**draft, "plan": current["plan"] if run else current},
                                 previous["plan"] if run else previous, *sides, facts)
                if locator:
                    rich = {**item, "facts": {**facts, "income": locator}}
                    if run:
                        # The already verified review carries both endpoints. Bind
                        # its exact predecessor without duplicating four identities.
                        rich["facts"] = {k: v for k, v in rich["facts"].items()
                                         if k not in ("character", "weapon_id", "event_id", "previous")}
                        rich["facts"]["prior_sha256"] = digest(json_bytes([
                            meta[k] for k in ("revision", "input_sha256", "run_id", "artifact_sha256")]))
                    if len(json_bytes(rich)) <= 1024:
                        output["impact"] = rich
    except ExecutionCancelled:
        raise
    except Exception:  # noqa: BLE001 - optional projections must not fail the original diagnostic.
        return


def _fill(page, previous, current):
    saved = page["basis"] == "saved_calculation"
    try:
        rows, page["checked"], missing = _projection(previous, current, saved)
    except _Limit:
        page["reason"] = "scope_too_large"
        return
    except (AttributeError, KeyError, TypeError, ValueError, ArithmeticError) as exc:
        raise WorkerError("invalid_diagnostic_query", "当前输入的引用结构不完整，请核对原始记录。") from exc
    if missing:
        page["unverified_hits"] = missing
    if not rows:
        page["reason"] = "no_verified_change_in_scope" if previous else "no_baseline"
    for state, fact in sorted(rows, key=_priority):
        page.add("impact", state, fact)


def saved_impact(jobs, owner, draft, run, scope, calculated, query, page, *, can_accept):
    """Called inside mechanism_evidence._saved's verified, current read scope."""
    from .revision_review import _previous, _previous_attempts

    if not can_accept:
        page["reason"] = "current_incomplete"
        return
    guard = {}
    try:
        meta, previous = _previous(jobs, owner, draft, run, scope, checked=guard)
    except ExecutionCancelled:
        raise
    except (WorkerError, KeyError, ValueError, TypeError, OSError):
        meta, previous = "previous_unverified", None
    if previous is not None:
        page["previous"] = meta
    else:
        page["baseline_reason"] = meta
    _fill(page, previous, calculated)
    # Even if both selected artifacts are intact, a newer eligible attempt
    # submitted before this run may have just finished. Check only on an
    # explicit read. Never open any of the artifacts a second time.
    if "attempts" in guard and guard["attempts"] != _previous_attempts(jobs, owner, draft, run):
        raise WorkerError("progress_changed", "前稿的运行状态发生变化，请从第一页重新读取。")
    if previous is not None:
        path, entry = jobs.artifact(owner, meta["run_id"], "calculated")
        with jobs.connection() as db:
            same = db.execute(
                "SELECT 1 FROM candidate_history h JOIN runs r ON r.owner=h.owner AND r.sha=h.sha "
                "WHERE h.owner=? AND h.revision=? AND h.sha=? AND h.input=? AND r.id=? AND r.result=? AND r.state='settled'",
                (
                    owner,
                    meta["revision"],
                    meta["input_sha256"],
                    guard["saved"],
                    meta["run_id"],
                    guard["result"],
                ),
            ).fetchone()
        if not same or guard["key"] != (
            meta["run_id"],
            entry["sha256"],
            file_stamp(path),
        ):
            raise WorkerError("progress_changed", "对照期间前稿或运行发生变化，请从第一页重新读取。")


def inspect_impact(jobs, owner, draft, run, query):
    from .mechanism_evidence import _current_input, _Page, _saved
    from .objective_read import _previous

    fields(query, ("view", "topic"), ("offset", "limit"))
    integer(query.get("offset", 0), 0, 2**53 - 1)
    integer(query.get("limit", 4), 1, 8)
    page = _Page(query, run is not None)
    check_execution_cancelled()
    plan = draft["plan"]
    if not plan or plan.get("kind") != "genshin-plan":
        raise WorkerError("native_plan_required", "请先准备本次计算的原生输入，再查看改动影响。")
    raw = input_bytes(plan)
    if digest(raw) != draft["input_sha256"]:
        raise WorkerError("candidate_changed", "输入与登记摘要不一致，请刷新。")
    source = {
        "source": page["basis"],
        "revision": draft["revision"],
        "input_sha256": draft["input_sha256"],
    }
    if run is not None:
        _saved(jobs, owner, draft, raw, run, query, page, source)
    else:
        identity = {}
        previous = _previous(jobs, owner, draft["revision"], plan, identity=identity)
        if previous is not None:
            page["previous"] = identity
            _fill(page, previous, plan)
            with jobs.connection() as db:
                saved = db.execute(
                    "SELECT input FROM candidate_history WHERE owner=? AND revision=? AND sha=?",
                    (owner, identity["revision"], identity["input_sha256"]),
                ).fetchone()
            if (
                not saved
                or not isinstance(saved["input"], bytes)
                or digest(saved["input"]) != identity["input_sha256"]
            ):
                raise WorkerError("progress_changed", "前稿内容发生变化，请从第一页重新读取。")
        else:
            page["reason"] = "no_adjacent_input"
        _current_input(jobs, owner, draft, raw)
    check_execution_cancelled()
    return page.finish(), source
