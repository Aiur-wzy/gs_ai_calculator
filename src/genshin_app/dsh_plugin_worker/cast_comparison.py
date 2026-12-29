"""One descriptive comparison of two distinct, execution-bound casts.

Only use saved evidence. Never deduce rounds from times, names or ID prefixes,
or turn differences in references into claims about missing gameplay effects.
"""
from __future__ import annotations

import math
from collections import defaultdict

from genshin_app.equipment.files import json_bytes


def _label(value):
    return isinstance(value, str) and 0 < len(value) <= 128


def _keyed(rows):
    result = {}
    for row in rows:
        key = row.get("id")
        if key in result:
            return {}
        result[key] = row
    return result


def action_lineage(hit, event, source, actions, abilities):
    """Common identity checks. Comparing casts additionally needs an explicit target."""
    actor, cast = hit["character"], source.get("action_id")
    action = actions.get(cast) or {}
    ability = abilities.get(source.get("ability_id")) or {}
    if (source.get("lineage_status") != "execution_bound" or source.get("cycle") != 0
            or not all(_label(v) for v in (actor, cast, hit["id"],
                                           source.get("element"), source.get("ability_id"), ability.get("action_type_id")))
            or source.get("ability_id") != action.get("ability_id") or ability.get("character") != actor
            or event.get("event_id") != hit["id"] or event.get("character") != actor
            or event.get("t") != hit["t"] or source.get("character") != actor
            or source.get("damage_system") != hit.get("damage_system")
            or source.get("skill") != hit.get("skill")
            or source.get("damage_type_ids") != hit.get("damage_type_ids")
            or (event.get("outcome") or {}).get("origin") != "engine_formula"
            or hit.get("count", 1) != 1 or hit.get("result_weight", 1) != 1
            or not math.isfinite(hit["expected"]) or hit["expected"] <= 0):
        return None
    return ability


def _signature(hit, event, source, actions, abilities):
    if not _label(source.get("target_id")):
        return None
    ability = action_lineage(hit, event, source, actions, abilities)
    if not ability:
        return None
    actor = hit["character"]
    # Across different abilities, require an explicit common component and
    # variant. With no component, only the identical ability can be paired.
    component = source.get("component_id")
    if _label(component) and _label(source.get("variant_id")):
        identity = ("component", component, ability.get("variant"))
    else:
        identity = ("ability", ability["id"], component)
    return (actor, ability["action_type_id"], identity, source.get("variant_id"),
            source.get("effective_level", ability.get("effective_level")), source["target_id"],
            source.get("area_id"), source["element"], hit.get("damage_system"), hit.get("skill"),
            tuple(hit.get("damage_type_ids") or ()))


def compare_casts(calculated, selected, groups):
    """Bound work by saved rows and consumed edges, never all pairs of casts."""
    graph = calculated["result"].get("damage_explanations") or {}
    if graph.get("status") != "complete" or not groups:
        return None
    rotation = calculated["plan"].get("rotation_model") or {}
    actions, abilities = _keyed(rotation.get("actions", [])), _keyed(rotation.get("abilities", []))
    if not actions or not abilities:
        return None
    sets = defaultdict(dict)
    for hit in selected.values():
        event = graph["events"].get(hit.get("explanation_ref"), {})
        source = graph["sources"].get(event.get("source_ref"), {})
        key = _signature(hit, event, source, actions, abilities)
        if key is not None:
            bucket, cast = sets[key], source["action_id"]
            # Repeated ticks within a single cast have no stable pairing.
            bucket[cast] = None if cast in bucket else hit
    pairs = [(k, v) for k, v in sets.items() if len(v) >= 2 and None not in v.values()]
    if not pairs:
        return None
    refs = {row["id"]: set() for _, bucket in pairs for row in bucket.values()}
    for group_key, group in groups.items():
        for row_id in group["hits"]:
            if row_id in refs:
                refs[row_id].add(group_key)
    best = None
    for key, bucket in pairs:
        ordered = sorted(bucket.items(), key=lambda row: (row[1]["t"], row[0]))
        left_cast, left = ordered[0]
        for right_cast, right in ordered[1:]:
            if left["t"] >= right["t"] or refs[left["id"]] == refs[right["id"]]:
                continue
            # The sample is ordered by recorded damage, not estimated marginal gain.
            priority = min(left["expected"], right["expected"])
            if best is None or priority > best[0]:
                best = (priority, key, left_cast, left, right_cast, right)
            break
    if best is None:
        return None
    _, key, left_cast, left, right_cast, right = best

    def side(cast, row, other):
        unique = refs[row["id"]] - refs[other["id"]]
        keys = ("owner", "source_id", "benefit_type_id", "scope", "target")
        names = sorted(unique, key=lambda values: tuple(v or "" for v in values))
        return {"action_id": cast, "hit_id": row["id"], "t": row["t"], "only_here": [
            dict(zip(keys, values, strict=True)) for values in names[:2]], "omitted": max(0, len(names)-2)}

    data = {"basis": "reported_formula_references", "acceptance_effect": "none",
            "character": key[0], "action_type_id": key[1], "target_id": key[5],
            "earlier": side(left_cast, left, right), "later": side(right_cast, right, left),
            "scope": "同类两击的手工增益引用样本。仅列已记录的不同来源组，未记录不代表未生效。不能据此推算伤害差额或整轮覆盖。"}
    return data if len(json_bytes(data)) <= 1590 else None


def component_example(calculated):
    """One matched timeline and one strict prefix, not a predicted hit count.

    A sequence can be shortened deliberately. Only describe records when the
    *other* component repeats all its timings, tags, element and skill. No
    pairs inferred from a clock, a localized name, or an action ID suffix.
    """
    plan, result = calculated["plan"], calculated["result"]
    graph = result.get("damage_explanations") or {}
    window = result.get("damage_report_window") or {}
    if (graph.get("status") != "complete" or window.get("status") != "complete"
            or window.get("excluded_hit_count") != 0):
        return None
    model = plan.get("rotation_model") or {}
    actions = _keyed(model.get("actions", ()))
    abilities = _keyed(model.get("abilities", ()))
    if not actions or not abilities:
        return None
    starts = {}
    for row in (result.get("rotation_check") or {}).get("event_log", ()):
        if row.get("type") == "action" and row.get("source_cycle", row.get("cycle")) == 0:
            cast = row.get("action_id")
            starts[cast] = row if cast not in starts and row.get("status") == "passed" else None

    seen, skip = set(), set()
    bound = defaultdict(lambda: defaultdict(list))
    for i, hit in enumerate(result["hits"]):
        if hit["id"] in seen:
            return None
        seen.add(hit["id"])
        event = graph["events"].get(hit.get("explanation_ref"), {})
        src = graph["sources"].get(event.get("source_ref"), {})
        cast = src.get("action_id")
        if not starts.get(cast):
            continue
        if not _signature(hit, event, src, actions, abilities):
            skip.add(cast)
            continue
        action, ability = actions[cast], abilities[src["ability_id"]]
        if (starts[cast]["character"] != hit["character"] or starts[cast]["t"] != action.get("start")
                or not window["start"] <= action["start"] <= hit["t"] <= action["occupation_end"] <= window["end"]
                or not _label(ability.get("variant")) or not _label(src.get("area_id"))
                or src.get("variant_id", ability["variant"]) != ability["variant"]
                or src.get("effective_level", ability.get("effective_level")) != ability.get("effective_level")):
            skip.add(cast)
            continue
        feature = (src["element"], hit["skill"], tuple(hit["damage_type_ids"]))
        place = src["target_id"], src["area_id"]
        bound[cast][hit["damage_system"]].append((round(hit["t"] - action["start"], 6), feature, place, i))

    # Group by one identical anchor, never a Cartesian comparison of casts.
    groups = defaultdict(list)
    for cast, (action_id, action) in enumerate(actions.items()):
        parts = bound.get(action_id, {})
        if action_id in skip or len(parts) != 2:
            continue
        ability = abilities[action["ability_id"]]
        locations = {p for rows in parts.values() for _, _, p, _ in rows}
        if len(locations) != 1:
            continue
        for anchor, rows in parts.items():
            if len(rows) < 2:
                continue
            other = next(k for k in parts if k != anchor)
            tail = sorted(parts[other])
            if any(row[1] != tail[0][1] for row in tail):
                continue
            key = (ability["character"], ability["action_type_id"], ability["variant"],
                   ability.get("effective_level"), next(iter(locations)), anchor,
                   tuple(sorted((offset, feature) for offset, feature, _, _ in rows)), other, tail[0][1])
            groups[key].append((cast, action["start"], action["occupation_end"], tail))

    for key, group in groups.items():
        if len(group) < 2:
            continue
        shorter = min(group, key=lambda x: len(x[3]))
        longer = max(group, key=lambda x: len(x[3]))
        n = len(shorter[3])
        if (n == len(longer[3]) or shorter[1] == longer[1]
                or any(a[0] != b[0] for a, b in zip(shorter[3], longer[3][:n], strict=True))
                or longer[3][-1][0] > round(shorter[2] - shorter[1], 6)):
            continue
        def brief(row):
            return {"action_index": row[0], "start": row[1], "rows": len(row[3])}

        return {"basis": "same_timed_anchor", "acceptance_effect": "none",
                "character": key[0], "anchor_system": key[5], "anchor_rows": len(key[6]),
                "other_system": key[7], "shorter": brief(shorter), "longer": brief(longer),
                "example_hit_index": longer[3][n][3],
                "scope": "两次同类动作中一个体系的相对时点一致，另一体系只匹配前段。"
                         "仅比较本稿已执行的公式行，请结合取消和触发条件判断，不能直接补击。"}
    return None
