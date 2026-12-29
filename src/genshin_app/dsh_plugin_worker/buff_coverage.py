"""Group saved formula references by declared manual source and recipient scope."""
from __future__ import annotations

from genshin_app.effect_observation import observe_effects
from genshin_app.equipment.files import json_bytes
from genshin_engine.execution_control import ExecutionCancelled

from .hit_matches import _MAX_BYTES, _check, _Counts, _index, _small
from .protocol import WorkerError
from .shared_effects import SharedEffects

_SOURCE = ("owner", "source_id", "benefit_type_id")
_FILTERS = (*_SOURCE, "character", "damage_system", "skill")
_CRIT = frozenset(("benefit.crit_rate.all", "benefit.crit_dmg.all"))
_NOTE = ("仅手工增益。每组按来源、收益类型及作用范围去重，计入公式直接引用和属性依赖。"
         "非本人是伤害归属不同，未必给错人。同一行受多个窗口影响时应核对叠加和刷新。"
         "无引用也可能是资料不足或未命中筛选范围。不能用行数衡量增伤幅度。")


def _definitions(plan, query):
    sources = {}
    groups = {}
    skipped = 0
    for buff in (plan.get("manual_template") or {}).get("buffs", []):
        ext = buff.get("extensions") or {}
        owner, source = _small(ext.get("owner")), _small(ext.get("source_id"))
        for effect in buff.get("effects", []):
            benefit = _small(effect.get("benefit_type_id"))
            if not (owner and source and benefit):
                skipped += 1
                continue
            values = owner, source, benefit, buff.get("scope"), buff.get("target")
            if any(name in query and query[name] != v for name, v in zip(_SOURCE, values[:3], strict=True)):
                continue
            key = ("buff", buff["id"], effect["id"])
            if key in sources:
                raise WorkerError("ambiguous_effect_reference", "手工增益或效果编号重复，请查看原始记录。")
            sources[key] = values
            group = groups.setdefault(values, {"parents": set(), "first_parent": buff["id"], "hits": {},
                                               "multiple": set(), "counts": _Counts(),
                                               "all_crit": set(), "crit_rows": set()})
            group["parents"].add(buff["id"])
            if benefit in _CRIT and effect.get("applies_to") == {"mode": "all"}:
                group["all_crit"].add(key)
    return sources, groups, skipped


def _exclusive_types(hits):
    """Single-tag selectors equivalent to one system on this entire result only."""
    common, owners = {}, {}
    for hit in hits:
        system, tags = hit["damage_system"], hit.get("damage_type_ids")
        if not (_small(system) and isinstance(tags, list) and tags and all(_small(tag) for tag in tags)):
            return {}
        common.setdefault(system, set(tags)).intersection_update(tags)
        for tag in tags:
            owners.setdefault(tag, set()).add(system)
    # Bound the optional evidence, even for custom damage types.
    return {system: min(unique) for system, tags in sorted(common.items())[:8]
            if (unique := [tag for tag in tags if len(owners[tag]) == 1 and len(tag) <= 96])}


def _mixed_crit(group, selected):
    """Do not combine 'all' and narrower effects under the same source."""
    counts, first = {}, {}
    for identity in group["crit_rows"]:
        hit = selected[identity]
        system = hit["damage_system"]
        counts[system] = counts.get(system, 0) + 1
        pair = hit["t"], identity
        if system not in first or first[system] > pair:
            first[system] = pair
    if len(counts) <= 1:
        return {}
    samples = {system: {"rows": counts[system], "t": t, "id": _small(identity)}
               for system, (t, identity) in sorted(first.items())}
    return {"unrestricted_crit": samples}


def _summarize(values, group, selected):
    owner, source, benefit, scope, target = values
    multiple = group["multiple"]
    overlap = min(((selected[key]["t"], key) for key in multiple), default=None)
    return {"owner": owner, "source_id": source, "benefit_type_id": benefit, "scope": scope,
            "target": _small(target), "first_parent_id": _small(group["first_parent"]),
            "windows": len(group["parents"]), **group["counts"].summary(), **_mixed_crit(group, selected),
            "other_character_rows": len(group["hits"]) - group["counts"].characters[owner],
            "multiple_window_rows": len(multiple),
            "first_multiple": {"id": _small(overlap[1]), "t": overlap[0]} if overlap else None}


def observed_groups(calculated, query, *, comparison=None, on_paths=None, shared=None):
    """Collect all groups before paging. Use only recorded effect references."""
    plan, result = calculated["plan"], calculated["result"]
    index, groups, skipped = _definitions(plan, query)
    selected = _index(result["hits"], query)
    union = set()
    overlaps = None
    if shared is not None and index:
        overlaps = SharedEffects(plan["manual_template"]["buffs"], index, selected)

    def paths(identity, direct, indirect):
        overlaps.observe(identity, direct, indirect)
        if on_paths is not None:
            on_paths(identity, direct, indirect)

    def consume(identity, key):
        if identity not in selected or key not in index:
            return
        group = groups[index[key]]
        if key in group["all_crit"]:
            group["crit_rows"].add(identity)
        parents = group["hits"]
        if identity not in parents:
            parents[identity] = key[1]
            group["counts"].record(selected[identity])
            union.add(identity)
        elif parents[identity] != key[1]:
            group["multiple"].add(identity)

    evidence = observe_effects(plan, result, calculated.get("report"), on_consumed=consume,
                               on_paths=paths if overlaps is not None else on_paths)
    if overlaps is not None:
        shared.update(overlaps.summary(result["hits"]))
    if comparison is not None and not skipped:
        from .cast_comparison import compare_casts
        try:
            example = compare_casts(calculated, selected, groups)
            if example:
                comparison.update(example)
        except ExecutionCancelled:
            raise
        except (ValueError, KeyError, TypeError, AttributeError, IndexError, OverflowError):
            # Optional, including for older result layouts. Keep normal coverage.
            pass
    rows = [_summarize(values, group, selected) for values, group in groups.items()]
    return rows, evidence, len(selected), len(union), skipped


def buff_coverage(calculated, query, *, comparison=None):
    """Do not infer use from time overlap, names, application or preview counters."""
    offset, limit = _check(query, _FILTERS)
    result = calculated["result"]
    shared = {}
    rows, evidence, selected_count, union_count, skipped = observed_groups(
        calculated, query, comparison=comparison, shared=shared)
    mixed = sum("unrestricted_crit" in row for row in rows)
    # Stable tie breaks preserve input order and pagination for the same receipt.
    rows.sort(key=lambda r: (r["multiple_window_rows"] > 0, "unrestricted_crit" in r,
                            r["scope"] == "frontline" and r["other_character_rows"] > 0,
                            r["matched_rows"] == 0), reverse=True)
    page, size = [], 0
    for row in rows[offset:offset+limit]:
        step = len(json_bytes(row)) + 1
        if size + step > _MAX_BYTES:
            break
        size += step
        page.append(row)
    # Keep ordinary pages and offsets identical when a cross-source example
    # would crowd them out. A narrower query can still retrieve the example.
    if shared and size + len(json_bytes({"shared_effects": shared})) > _MAX_BYTES:
        shared = {}
    if offset < len(rows) and not page:
        raise WorkerError("diagnostic_result_too_large", "单组过大，请缩小查阅范围。")
    next_offset = offset + len(page)
    return {"source": "reported_manual_formula_references", "acceptance_effect": "none",
            "explanation_status": (result.get("damage_explanations") or {}).get("status"),
            "attribute_dependencies": evidence["summary"].get("attribute_dependency_observation_status"),
            "selected_hit_rows": selected_count, "matched_union_rows": union_count,
            "mixed_crit_groups": mixed,
            **({"shared_effects": shared} if shared else {}),
            "observed_exclusive_types": _exclusive_types(result["hits"]) if mixed else {},
            "multiple_window_groups": sum(row["multiple_window_rows"] > 0 for row in rows),
            "frontline_other_groups": sum(row["scope"] == "frontline" and row["other_character_rows"] > 0
                                          for row in rows),
            "unmatched_groups": sum(row["matched_rows"] == 0 for row in rows), "unmapped_effects": skipped,
            "total": len(rows), "items": page, "next_offset": next_offset if next_offset < len(rows) else None,
            "interpretation": _NOTE}


def coverage_summary(calculated, *, comparison=None):
    if not (calculated["plan"].get("manual_template") or {}).get("buffs"):
        return None
    try:
        data = buff_coverage(calculated, {"view": "buff_coverage", "limit": 4}, comparison=comparison)
    except ExecutionCancelled:
        raise
    except (ValueError, KeyError, TypeError, AttributeError, IndexError):
        # Some older inputs have no usable effect graph. Never make this
        # optional diagnosis a prerequisite for the rest of progress.
        return {"status": "unavailable", "acceptance_effect": "none"}
    if data.get("shared_effects"):
        data["shared_effects"]["examples"] = data["shared_effects"]["examples"][:8]
    while data["items"] and len(json_bytes(data)) > 5600:
        if len(data["items"]) == 1 and data.pop("shared_effects", None):
            continue
        data["items"].pop()
        data["next_offset"] = len(data["items"])
    if len(json_bytes(data)) > 5600:
        data["observed_exclusive_types"] = {}
    return data
