"""Join only explicit input positions and exact archived execution identities."""
from __future__ import annotations

import math
from collections import Counter

from genshin_app.effect_observation import _component_key, observe_effects
from genshin_engine.execution_control import check_execution_cancelled

from .action_evidence import (
    DIRECT_DAMAGE,
    _ability_conflict,
    _execution,
    _id,
    _rows,
    _unique,
)
from .damage_review import _manual, _obj
from .rule_sources import unique
from .talent_review import _SLOTS


def _number(value):
    return type(value) in (int, float) and math.isfinite(value)


def _numbers(row, *keys):
    return {k: row[k] for k in keys if _number(row.get(k))}


def _strings(row, *keys):
    return {k: row[k] for k in keys if _id(row.get(k))}


def _one(obj, key, field, target):
    return unique((i, r) for i, r in enumerate(_rows(obj, key)) if r.get(field) == target)


def binding_part(plan, actor, source, equipment):
    pair = _one(plan, "effect_bindings", "binding_id", source["binding_id"])
    if not pair or pair[1].get("provider_character_id") != actor:
        return
    owner = _obj(pair[1].get("owner"))
    kind = owner.get("kind")
    if kind in ("weapon", "artifact_set"):
        item, slot = (("weapon_id", "source_index") if kind == "weapon" else ("set_id", "required_count"))
        applied = unique(e for row in equipment if (e := row.get("equipment")) and e["kind"] == kind
                         and e["id"] == owner.get(item) and e["affix"] == owner.get("affix_id")
                         and e.get("slot", e.get("threshold")) == owner.get(slot))
        if not applied:
            return
    chosen = _one(pair[1], "parts", "part_id", source["part_id"])
    if chosen:
        return pair[0], chosen[0], chosen[1]


def _action(plan, action_id, binding=None):
    if not _id(action_id):
        return {}
    rotation = _obj(plan.get("rotation_model"))
    action = _one(rotation, "actions", "id", action_id)
    if not action or not _id(action[1].get("ability_id")):
        return {}
    ability = _one(rotation, "abilities", "id", action[1]["ability_id"])
    if not ability or binding and _ability_conflict(ability[1], binding):
        return {}
    row = ability[1]
    out = {"action_id": action_id, "action_owner": _id(row.get("character")), "ability_id": row["id"],
           "slot": _SLOTS.get(row.get("action_type_id")), "variant": _id(row.get("variant"))}
    if type(row.get("effective_level")) is int and 1 <= row["effective_level"] <= 20:
        out["level"] = row["effective_level"]
    return {k: v for k, v in out.items() if v is not None}


def _descriptors(model, ident):
    exact = [r for r in _rows(model, "hit_events") if r.get("hit_id") == ident]
    patterns = [r for r in _rows(model, "hit_patterns") if r.get("prototype_hit_id") == ident]
    if exact and patterns or len(exact) > 1:
        return []
    return exact or patterns


def _hit(plan, site):
    model, template = _obj(plan.get("mechanics_model")), _obj(plan.get("manual_template"))
    ident = site["id"]
    if site["kind"] == "hit":
        position = _one(template, "hits", "id", ident)
        if not position:
            return
        index, row = position
        desc = _descriptors(model, ident)
        cast = unique({d.get("action_id") for d in desc if _id(d.get("action_id"))})
        facts = dict(pointer=f"/manual_template/hits/{index}", hit_owner=_id(row.get("character")),
                     system=_id(row.get("damage_system")), **_action(plan, cast))
        if facts["system"] in ("classic", "lunar", "stellar"):
            reaction, mode, factor, layers = _manual(row, facts["system"])
            facts.update(reaction=reaction, route=mode, input_factor=factor, layers=layers)
        if row.get("reaction_base") or row.get("damage_system") == "transformative" or row.get("count", 1) != 1:
            return facts
        basis = row.get("scaling_stat", "atk")
    else:
        position = _one(model, "special_reaction_events", "id", ident)
        if not position or position[1].get("kind") not in DIRECT_DAMAGE:
            return
        index, event = position
        profile = _obj(event.get("ability_profile"))
        binding = _obj(profile.get("ability_binding"))
        row = _obj(profile.get("parameters"))
        facts = {"pointer": f"/mechanics_model/special_reaction_events/{index}", "route": "dynamic",
                     "reaction": _id(row.get("reaction_type")), "hit_owner": _id(binding.get("character_id")),
                     "system": "stellar" if event["kind"] == "direct_stellar_damage" else "lunar"}
        if (all(_id(binding.get(k)) for k in ("ability_id", "character_id", "variant_id"))
                and binding.get("component_id") == row.get("component")):
            facts.update(_action(plan, event.get("action_id"), binding))
        basis = row.get("scaling_stat")
    if _number(row.get("multiplier")) and basis in ("atk", "hp", "def", "em"):
        facts.update(input_basis="hp_max" if basis == "hp" else basis, entered=row["multiplier"])
    return facts


def _resource(plan, ident, beneficiary):
    rotation = _obj(plan.get("rotation_model"))
    position = _one(rotation, "events", "id", ident)
    if not position:
        return
    i, event = position
    kind = event.get("type")
    if kind not in ("energy_spawn", "energy_credit", "energy_direct", "energy_spend"):
        return
    facts = dict(pointer=f"/rotation_model/events/{i}", resource=kind,
                 **_numbers(event, "t", "amount", "count", "order"))
    if kind == "energy_direct":
        amounts = _obj(event.get("amounts"))
        if beneficiary is None:
            beneficiary = unique(amounts)
        if beneficiary is not None:
            if not _number(amounts.get(beneficiary)):
                return
            facts.update(beneficiary=beneficiary, amount=amounts[beneficiary])
        facts["recipients"] = len(amounts)
    if kind == "energy_spend":
        if beneficiary is not None and event.get("character") != beneficiary:
            return
        facts.update(beneficiary=_id(event.get("character")))
    if kind == "energy_credit":
        parent = _one(rotation, "events", "id", event.get("spawn_id"))
        if not parent or parent[1].get("type") != "energy_spawn":
            return
        event = parent[1]
        facts.update(spawn_id=event["id"], spawn_index=parent[0])
    facts.update(_action(plan, event.get("action_id")))
    return facts


def _effect(plan, site):
    kind = site["kind"]
    group, key = ("mechanics_model", "rules") if kind == "rule" else ("manual_template", "buffs")
    pair = _one(_obj(plan.get(group)), key, "id", site[f"{kind}_id"])
    if not pair:
        return
    i, parent = pair
    part = _one(parent, "effects", "id", site["effect_id"])
    if not part:
        return
    j, row = part
    facts = {"pointer": f"/{group}/{key}/{i}/effects/{j}", **_numbers(parent, "start", "end"),
             **_strings(parent, "scope", "target", "owner"), **_strings(row, "zone", "stat", "benefit_type_id"),
             **_numbers(row, "value")}
    if _obj(row.get("applies_to")).get("mode"):
        facts["application"] = _id(row["applies_to"]["mode"])
    return facts


def _bound(plan, actor, source, part):
    """Only a validated binding and its own part can locate a native rule."""
    if not part or part[2].get("state") != "resolved":
        return
    rule = _obj(part[2].get("rule"))
    if rule.get("kind") != "mechanics" or not _id(rule.get("rule_id")):
        return
    pair = _one(_obj(plan.get("mechanics_model")), "rules", "id", rule["rule_id"])
    expected = f'{source["binding_id"]}:{source["part_id"]}'
    if pair and pair[1].get("owner") == actor and pair[1].get("source_id") == expected:
        return pair


def locate(plan, actor, link, part):
    site = link.get("site") or {}
    kind, recipient = site.get("kind"), link.get("beneficiary")
    if not kind:
        rule = _bound(plan, actor, link["source"], part)
        if rule:
            return {"pointer": f"/mechanics_model/rules/{rule[0]}", "rule_id": rule[1]["id"], "owner": actor}
        return
    if kind in ("hit", "direct_event"):
        facts = _hit(plan, site)
        if facts and (recipient is None or recipient == facts.get("hit_owner")):
            return facts
    elif kind == "resource":
        return _resource(plan, site["id"], recipient)
    elif kind == "panel":
        selected = _one(_obj(plan.get("manual_template")), "characters", "id", site["actor"])
        if selected and recipient in (None, site["actor"]):
            value = _obj(selected[1].get("stats")).get(site["stat"])
            if _number(value):
                return {"pointer": f"/manual_template/characters/{selected[0]}/stats",
                        "beneficiary": site["actor"], "value": value, "stat": site["stat"]}
    else:
        facts = _effect(plan, site)
        if facts and part:
            bound = _bound(plan, actor, link["source"], part)
            facts["binding_matches"] = bool(bound and kind == "rule" and bound[1]["id"] == site["rule_id"])
        return facts


def _energy(result, link, facts):
    log = _rows(_obj(result.get("rotation_check")), "event_log")
    kind, ident = facts["resource"], link["site"]["id"]
    if kind in ("energy_spawn", "energy_credit"):
        # A spawn is not a credit. Check each credit against its own source cycle.
        parents = Counter(r.get("source_cycle") for r in log if r.get("type") == "energy_spawn"
                          and r.get("id") == facts.get("spawn_id", ident)
                          and r.get("status") == "passed" and r.get("action_id") == facts.get("action_id"))
    ids = Counter((row.get("type"), row.get("id"), row.get("source_cycle")) for row in log)
    for i, row in enumerate(log):
        if i % 256 == 0:
            check_execution_cancelled()
        if (row.get("status") != "passed" or not _id(row.get("id")) or type(row.get("cycle")) is not int
                or type(row.get("source_cycle")) is not int or not _number(row.get("t"))
                or ids[row.get("type"), row["id"], row["source_cycle"]] != 1):
            continue
        if kind == "energy_spawn" and row.get("type") == "energy_credit":
            if row.get("spawn_id") != ident or parents[row["source_cycle"]] != 1:
                continue
        elif (row.get("type") != kind or row["id"] != ident
              or kind == "energy_credit" and (row.get("spawn_id") != facts["spawn_id"] or parents[row["source_cycle"]] != 1)):
            continue
        if facts.get("action_id") and facts["action_id"] != row.get("action_id"):
            continue
        base = dict(log_index=i, event_id=row["id"], resource=row["type"], **_strings(row, "frontline", "spawn_id"),
                    **_numbers(row, "t", "source_cycle", "cycle", "order", "count", "before", "after", "amount"))
        if row["type"] in ("energy_spend", "energy_spawn"):
            if row["type"] != "energy_spend" or row.get("character") == facts.get("beneficiary"):
                yield base
            continue
        gains = _rows(row, "energy")
        counts = Counter(g.get("character") for g in gains if _id(g.get("character")))
        for gain in gains:
            who = _id(gain.get("character"))
            if (not who or counts[who] != 1 or link.get("beneficiary", who) != who or not _number(gain.get("gain"))
                    or kind == "energy_direct" and facts.get("beneficiary", who) != who):
                continue
            yield {**base, "beneficiary": who, **_numbers(gain, "gain", "raw", "overflow", "before", "after",
                                                         "base_amount", "energy_recharge")}


def _hit_rows(plan, result, site, facts, *, include_direct_log=False):
    """Require a verified action edge AND the declared expansion identity."""
    rotation, model = _obj(plan.get("rotation_model")), _obj(plan.get("mechanics_model"))
    actions = _unique(_rows(rotation, "actions"))
    abilities = _unique(_rows(rotation, "abilities"))
    _, missing, *_ = _execution(result, actions, abilities, model, rotation)
    skip = {u["hit_index"] for u in missing}
    graph = _obj(result.get("damage_explanations"))
    delivery = None
    if site["kind"] == "hit":
        descriptors = _descriptors(model, site["id"])
        events = {}
        for row in descriptors:
            if "prototype_hit_id" in row:
                offsets, orders = row.get("offsets"), row.get("orders")
                if not isinstance(offsets, list) or not isinstance(orders, list) or len(offsets) != len(orders):
                    return
                for occurrence in range(1, len(offsets) + 1):
                    ident = f"{row['id']}:{occurrence}"
                    events[ident] = row.get("action_id") if ident not in events else None
            else:
                events[site["id"]] = row.get("action_id")
    elif include_direct_log:
        # The saved event is keyed by the executed delivery, whose ID can
        # include a cycle. Recover it from the log, never by trimming a prefix.
        entry = unique(row for row in _rows(_obj(result.get("rotation_check")), "event_log")
                       if row.get("type") == "special_reaction_operation" and row.get("id") == site["id"]
                       and row.get("source_cycle") == 0)
        if not entry or entry.get("status") != "executed" or entry.get("action_id") != facts.get("action_id"):
            return
        request = _obj(entry.get("special_reaction_damage_request"))
        delivery = _id(request.get("event_id"))
        if (not delivery or delivery != entry.get("run_id") or request.get("owner") != facts.get("hit_owner")
                or request.get("action_id") != facts.get("action_id") or request.get("t") != entry.get("t")):
            return
        events = {f"{delivery}:direct:{facts.get('hit_owner')}": facts.get("action_id")}
    else:
        events = {f"{site['id']}:direct:{facts.get('hit_owner')}": facts.get("action_id")}
    for index, hit in enumerate(_rows(result, "hits")):
        actor, ident = hit.get("character"), hit.get("id")
        if index in skip or actor != facts.get("hit_owner") or not events.get(ident):
            continue
        event = graph["events"][hit["explanation_ref"]]
        source = graph["sources"][event["source_ref"]]
        if delivery and (delivery != source.get("source_event_id") or entry["t"] != hit["t"]
                         or source.get("target_id") != request.get("target_id")):
            continue
        if source.get("action_id") == events[ident]:
            yield _sample(index, hit, source)


def _sample(index, hit, source):
    return {"event_id": hit["id"], "hit_index": index, "beneficiary": hit["character"],
            **_numbers(hit, "t", "expected", "snapshot_at"), **_strings(source, "target_id", "action_id"),
            **_numbers(source, "cycle"), **_numbers(_obj(hit.get("zones")), "system_factor")}


def _consumed(plan, result, link, facts):
    site = link.get("site") or {}
    kind = site.get("kind", "rule")
    parent = site.get(f"{kind}_id", facts.get("rule_id"))
    paths = {}

    def capture(event_id, direct, indirect):
        for key in direct | indirect.keys():
            if key[:2] != (kind, parent) or site.get("effect_id", key[2]) != key[2]:
                continue
            extra = _strings(indirect.get(key, {}), "receipt_id", "stat")
            paths.setdefault(event_id, []).append({"effect_id": key[2], "direct": key in direct,
                                                  "attribute": key in indirect, **extra})

    observe_effects(plan, result, on_paths=capture)
    graph = _obj(result.get("damage_explanations"))
    hits = _rows(result, "hits")
    ids = Counter(h.get("id") for h in hits)
    for index, hit in enumerate(hits):
        if index % 256 == 0:
            check_execution_cancelled()
        ident = hit.get("id")
        event = _obj(_obj(graph.get("events")).get(hit.get("explanation_ref")))
        if (not _id(ident) or ids[ident] != 1 or ident != event.get("event_id") or event.get("t") != hit.get("t")
                or event.get("character") != hit.get("character") or link.get("beneficiary", hit.get("character")) != hit.get("character")
                or _obj(event.get("outcome")).get("origin") != "engine_formula"):
            continue
        source = _obj(_obj(graph.get("sources")).get(event.get("source_ref")))
        for item in sorted(paths.get(ident, []), key=lambda x: x["effect_id"]):
            yield {**_sample(index, hit, source), **item}


def _receipts(plan, result, site, part):
    if not part:
        return
    binding = plan["effect_bindings"][part[0]]
    actor = binding["provider_character_id"]
    ref = {"binding_id": binding["binding_id"], "part_id": part[2]["part_id"]}
    bound = _bound(plan, actor, ref, part)
    if not bound:
        return
    ledger = _obj(result.get("attribute_ledger"))
    # Component fingerprints describe a classified effect, not the equipment
    # binding. Require the full source ID and a unique classification.
    classified = {}
    for entry in _rows(_obj(ledger.get("declarations")), "effect_classifications"):
        key = _component_key(entry.get("component"))
        if key:
            classified[key] = entry.get("effect_ref") if key not in classified else None
    rows = _rows(ledger, "receipts")
    counts = Counter(r.get("receipt_id") for r in rows)
    for i, receipt in enumerate(rows):
        key = _id(receipt.get("receipt_id"))
        if not key or counts[key] != 1 or receipt.get("status") != "known":
            continue
        frame = _obj(_obj(receipt.get("query")).get("frame"))
        if not _id(frame.get("id")) or not _id(frame.get("phase")):
            continue
        for j, c in enumerate(_rows(receipt, "contributions")):
            component = _obj(c.get("component"))
            resolved = _obj(classified.get(_component_key(component)))
            if (c.get("decision") == "included" and c.get("stat") == site["stat"]
                    and component.get("recipient") == site["actor"] and component.get("provider") == actor
                    and component.get("part_id") == bound[1]["source_id"] and resolved.get("kind") == "rule"
                    and resolved.get("rule_id") == bound[1]["id"] and resolved.get("effect_id") == component.get("effect_id")
                    and _one(bound[1], "effects", "id", component["effect_id"])):
                yield dict(receipt_index=i, contribution_index=j, receipt_id=key, beneficiary=site["actor"],
                           frame_id=frame["id"], **_strings(frame, "phase", "event_id"),
                           **_numbers(frame, "t_us", "origin"),
                           **_numbers(c, "evaluated_value"))


def observations(plan, result, link, facts, part):
    kind = _obj(link.get("site")).get("kind")
    if kind in ("hit", "direct_event"):
        yield from _hit_rows(plan, result, link["site"], facts)
    elif kind == "resource":
        yield from _energy(result, link, facts)
    elif kind == "panel":
        yield from _receipts(plan, result, link["site"], part)
    else:
        yield from _consumed(plan, result, link, facts)
