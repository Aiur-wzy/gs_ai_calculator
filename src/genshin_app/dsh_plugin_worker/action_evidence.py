"""Join explicit damage bindings to recorded actions without simulating the rotation."""

from __future__ import annotations

from collections import Counter, defaultdict

from genshin_engine.execution_control import check_execution_cancelled

from .cast_comparison import action_lineage
from .damage_review import _obj
from .factor_review import _valid
from .protocol import WorkerError

DIRECT_DAMAGE = ("direct_lunar_damage", "direct_stellar_damage")


def needs_hit_binding(ability, action_id, excluded):
    """Candidate for inspection only. No inference about required damage or segments."""
    kind = ability.get("action_type_id")
    if (
        kind == "action.dash"
        and not ability.get("rules")
        and ability.get("effective_level") is None
        and not ability.get("energy")
    ):
        return False
    return kind not in ("action.switch", "action.wait") and action_id not in excluded


def _id(value):
    return value if isinstance(value, str) and 0 < len(value) <= 256 and value.isprintable() else None


def _rows(section, name):
    rows = section.get(name, [])
    if not isinstance(rows, list) or not all(isinstance(r, dict) for r in rows):
        raise WorkerError("invalid_diagnostic_query", f"请核对 {name} 的数组结构。")
    return rows


def _unique(rows):
    index = {}
    for row in rows:
        key = _id(row.get("id"))
        if key:
            index[key] = None if key in index else row
    return index


def _occurrences(group, entry):
    if group != "hit_patterns":
        return 1
    times, orders = entry.get("offsets"), entry.get("orders")
    if (
        not isinstance(times, list)
        or not times
        or not isinstance(orders, list)
        or len(times) != len(orders)
        or not all(_valid(t) for t in times)
        or not all(type(n) is int for n in orders)
    ):
        return None
    return len(times)


def _ability_conflict(ability, binding):
    """Check explicit identities without requiring profile fields on ordinary hits."""
    return (
        binding.get("character_id", ability.get("character")) != ability.get("character")
        or binding.get("ability_id", ability.get("id")) != ability.get("id")
        or binding.get("variant_id", ability.get("variant")) != ability.get("variant")
        or binding.get("effective_level", ability.get("effective_level")) != ability.get("effective_level")
    )


def _legacy_overlaps(links, events, patterns):
    """Follow prepare_mechanics_bindings precedence without projecting a whole rotation.

    Only input links can name a pattern occurrence or its shared prototype.
    Never use either convention to infer the origin of a saved hit.
    """
    redundant, conflicts = set(), {}
    if not links:
        return redundant, conflicts
    claims, exact, prototypes = defaultdict(list), defaultdict(set), defaultdict(set)
    for i, row in enumerate(links):
        if i % 256 == 0:
            check_execution_cancelled()
        if ref := _id(row.get("hit_id")):
            claims[ref].append((i, _id(row.get("action_id"))))
    for event in events:
        ref = _id(event.get("hit_id"))
        if ref in claims:
            exact[ref].add(_id(event.get("action_id")))
    prefixes = {ref.rpartition(":")[0] for ref in claims}
    for pattern in patterns:
        cast, ref = _id(pattern.get("action_id")), _id(pattern.get("prototype_hit_id"))
        if ref in claims:
            prototypes[ref].add(cast)
        key, offsets = _id(pattern.get("id")), pattern.get("offsets")
        if key in prefixes and isinstance(offsets, list):
            for n in range(1, len(offsets) + 1):
                if n % 256 == 0:
                    check_execution_cancelled()
                occurrence = f"{key}:{n}"
                if occurrence in claims:
                    exact[occurrence].add(cast)
    for ref, entries in claims.items():
        owners = exact.get(ref) or prototypes.get(ref, set())
        if owners:
            redundant.update(i for i, cast in entries if cast in owners)
            bad = next((i for i, cast in entries if len(owners) != 1 or cast not in owners), None)
        else:
            # Only a repeated legacy-only declaration is a duplicate.
            bad = entries[1][0] if len(entries) > 1 else None
        if bad is not None:
            for cast in owners | {cast for _, cast in entries}:
                conflicts.setdefault(cast, f"/rotation_model/action_hit_links/{bad}")
    return redundant, conflicts


def _single_hit_conflict(hit, action):
    count, t, start = hit.get("count", 1), hit.get("t"), action.get("start")
    return type(count) is not int or count != 1 or (_valid(t) and _valid(start) and t < start)


def _bindings(model, rotation, actions, abilities, hits):
    """Count declarations without materializing repeated occurrences."""
    bindings, used, dangling = defaultdict(dict), set(), []
    events = _rows(model, "hit_events")
    patterns = _rows(model, "hit_patterns")
    links = _rows(rotation, "action_hit_links")
    redundant, conflicts = _legacy_overlaps(links, events, patterns)
    groups = (
        ("hit_events", "hit_id", events),
        ("hit_patterns", "prototype_hit_id", patterns),
        ("special_reaction_events", None, _rows(model, "special_reaction_events")),
        ("action_hit_links", "hit_id", links),
    )
    pattern_ids = _unique(patterns)
    prototypes = {_id(row.get("prototype_hit_id")) for row in patterns}
    singles = Counter(_id(row.get("hit_id")) for row in events)
    for group, field, rows in groups:
        legacy = group == "action_hit_links"
        section = "rotation_model" if legacy else "mechanics_model"
        for i, row in enumerate(rows):
            if i % 256 == 0:
                check_execution_cancelled()
            if (field is None and row.get("kind") not in DIRECT_DAMAGE) or (legacy and i in redundant):
                continue
            cast = _id(row.get("action_id"))
            ref = _id(row.get(field)) if field else None
            pointer = f"/{section}/{group}/{i}"
            hit = hits.get(ref)
            if ref:
                used.add(ref)
            if not actions.get(cast):
                dangling.append(
                    {
                        "direction": "reference_to_action",
                        "action_id": cast,
                        "binding": pointer,
                        "character": _id(hit.get("character")) if hit else None,
                        "reason": "unresolved_action",
                    }
                )
                continue
            facts = bindings[cast]
            facts["binding_count"] = facts.get("binding_count", 0) + 1
            facts.setdefault("first_binding", pointer)
            if hit:
                facts.setdefault("first_prototype_index", hit["_index"])
            count = _occurrences(group, row)
            ability = abilities.get(_id(actions[cast].get("ability_id"))) or {}
            profile = _obj(row.get("ability_profile"))
            if (
                (field and not hit)
                or (hit and hit.get("character") != ability.get("character"))
                or (field == "hit_id" and _single_hit_conflict(hit, actions[cast]))
                or (field is None and _ability_conflict(ability, _obj(profile.get("ability_binding"))))
                or (group == "hit_events" and (singles[ref] != 1 or ref in prototypes))
                or (group == "hit_patterns" and (singles[ref] or not pattern_ids.get(_id(row.get("id")))))
            ):
                count = None
            if count is None:
                facts.setdefault("invalid_binding", pointer)
            else:
                facts["declared_occurrences"] = facts.get("declared_occurrences", 0) + count
    for cast, pointer in conflicts.items():
        if cast in bindings:
            bindings[cast].setdefault("invalid_binding", pointer)
    return bindings, used, dangling


def _start_log(log):
    starts, missed = {}, Counter()
    for i, row in enumerate(log):
        if i % 256 == 0:
            check_execution_cancelled()
        if row.get("source_cycle", row.get("cycle")) != 0:
            continue
        cast = _id(row.get("action_id"))
        if cast and row.get("type") == "action":
            starts[cast] = row if cast not in starts and row.get("status") == "passed" else None
        if cast and row.get("type") == "mechanics_hit" and row.get("status") == "missed":
            missed[cast] += 1
    return starts, missed


def _execution(result, actions, abilities, model, rotation, *, selected=None):
    log = _obj(result.get("rotation_check")).get("event_log")
    starts, missed = _start_log(log if isinstance(log, list) else ())
    graph = _obj(result.get("damage_explanations"))
    events, sources = _obj(graph.get("events")), _obj(graph.get("sources"))
    window = _obj(result.get("damage_report_window"))
    window_complete = (
        window.get("status") == "complete"
        and window.get("excluded_hit_count") == 0
        or not rotation.get("damage_report")
        and "damage_report_window" not in result
    )
    complete = graph.get("status") == "complete" and window_complete and isinstance(log, list)
    targeted = model.get("target_scene") or model.get("elemental_model")
    hits = _rows(result, "hits")
    ids = Counter(_id(h.get("id")) for h in hits)
    observed, unknown = defaultdict(dict), []
    for i, hit in enumerate(hits):
        if i % 256 == 0:
            check_execution_cancelled()
        if selected is not None and i != selected:
            continue
        event = _obj(events.get(hit.get("explanation_ref")))
        source = _obj(sources.get(event.get("source_ref")))
        cast = _id(source.get("action_id"))
        start = starts.get(cast)
        ability = abilities.get(_id(source.get("ability_id")))
        if (
            not start
            or not actions.get(cast)
            or not ability
            or _ability_conflict(ability, source)
            or ids[_id(hit.get("id"))] != 1
            or start.get("character") != hit.get("character")
            or start.get("t") != actions[cast].get("start")
            or not _valid(start.get("t"))
            or not _valid(hit.get("t"))
            or hit["t"] < start["t"]
            or hit.get("target_id", source.get("target_id")) != source.get("target_id")
            or (targeted and not _id(source.get("target_id")))
            or not action_lineage(hit, event, source, actions, abilities)
        ):
            unknown.append(
                {
                    "direction": "result_to_action",
                    "hit_index": i,
                    "character": _id(hit.get("character")),
                    "action_id": cast,
                    "reason": "unverified_lineage",
                }
            )
            continue
        facts = observed[cast]
        facts["verified_rows"] = facts.get("verified_rows", 0) + 1
        facts.setdefault("first_hit_index", i)
    # An unbound or aggregated hit could belong to any action. Never fill
    # missing totals with zero in a partial report.
    return observed, unknown, starts, missed, complete and not unknown


def hit_action(plan, result, index):
    """For an exact saved row only. Do not infer an action from hit IDs or names."""
    rotation = _obj(plan.get("rotation_model"))
    rows = _rows(rotation, "actions")
    if not rows:
        return {}
    actions, abilities = _unique(rows), _unique(_rows(rotation, "abilities"))
    observed, *_ = _execution(result, actions, abilities, _obj(plan.get("mechanics_model")), rotation, selected=index)
    for i, action in enumerate(rows):
        if _id(action.get("id")) in observed:
            return {"action_id": action["id"], "action_index": i}
    return {}


def action_evidence(plan, result, query, page):
    rotation = _obj(plan.get("rotation_model"))
    model = _obj(plan.get("mechanics_model"))
    if not rotation:
        page["reason"] = "no_rotation"
        return
    rows = _rows(rotation, "actions")
    actions = _unique(rows)
    abilities = _unique(_rows(rotation, "abilities"))
    if "action_id" in query and "actor" in query:
        selected = actions.get(query["action_id"])
        ability = abilities.get(_id(selected.get("ability_id"))) if selected else None
        if ability and _id(ability.get("character")) and ability["character"] != query["actor"]:
            raise WorkerError("invalid_diagnostic_query", "动作与角色筛选条件不一致。")
    prototypes = _rows(_obj(plan.get("manual_template")), "hits")
    hits = _unique(
        {"id": h.get("id"), "character": h.get("character"), "count": h.get("count", 1), "t": h.get("t"), "_index": i}
        for i, h in enumerate(prototypes)
    )
    excluded = _obj(rotation.get("damage_report")).get("non_damage_action_ids", [])
    if not isinstance(excluded, list):
        raise WorkerError("invalid_diagnostic_query", "请核对 non_damage_action_ids。")
    excluded = {_id(v) for v in excluded if _id(v)}
    bindings, used, dangling = _bindings(model, rotation, actions, abilities, hits)
    spawns = {}
    for i, event in enumerate(_rows(rotation, "events")):
        cast = _id(event.get("action_id"))
        if event.get("type") == "energy_spawn" and actions.get(cast):
            spawns.setdefault(cast, i)
    if result is not None:
        observed, unverified, starts, missed, complete = _execution(result, actions, abilities, model, rotation)

    def include(facts, state="unknown"):
        page["checked"] += 1
        if ("actor" in query and query["actor"] != facts.get("character")) or (
            "action_id" in query and query["action_id"] != facts.get("action_id")
        ):
            return
        page.add("action_binding", state, facts)

    for i, row in enumerate(rows):
        if i % 256 == 0:
            check_execution_cancelled()
        cast = _id(row.get("id"))
        ability = abilities.get(_id(row.get("ability_id")))
        actor = _id(ability.get("character")) if ability else None
        facts = {"direction": "action_to_hits", "action_index": i, "action_id": cast, "character": actor}
        if _valid(row.get("start")):
            facts["start"] = row["start"]
        if not actions.get(cast) or not actor:
            include({**facts, "reason": "unresolved_action"})
            continue
        bound = bindings.get(cast)
        if not bound and not needs_hit_binding(ability, cast, excluded):
            continue
        facts.update(bound or {"binding_count": 0})
        if cast in spawns:
            facts["first_spawn_index"] = spawns[cast]
        state = "declared"
        if not bound:
            facts["reason"] = "no_direct_binding"
        elif "invalid_binding" in facts:
            facts.pop("declared_occurrences", None)
            facts["reason"] = "unresolved_binding"
        if result is not None:
            facts.update(observed.get(cast, {}))
            if missed[cast]:
                facts["missed"] = missed[cast]
            start = starts.get(cast)
            if not start or start.get("character") != actor or start.get("t") != row.get("start"):
                facts.setdefault("reason", "unverified_start")
            elif not complete:
                if "verified_rows" in facts:
                    facts["partial"] = True
                    state = "observed"
                else:
                    facts.setdefault("reason", "partial_execution_evidence")
            else:
                facts["reported_rows"] = facts.get("verified_rows", 0)
                if not facts["reported_rows"]:
                    facts.setdefault("reason", "recorded_miss" if missed[cast] else "no_reported_row")
                state = "observed"
        include(facts, "unknown" if "reason" in facts else state)
    for i, hit in enumerate(prototypes):
        key = _id(hit.get("id"))
        if not hits.get(key) or key not in used:
            include(
                {
                    "direction": "prototype_to_action",
                    "prototype_index": i,
                    "character": _id(hit.get("character")),
                    "reason": "unbound_prototype" if hits.get(key) else "unresolved_prototype",
                }
            )
    for facts in dangling:
        include(facts)
    if result is not None:
        for facts in unverified:
            include(facts)
