"""Read-only formula-use breakdowns from the existing effect observation graph."""
from __future__ import annotations

import math
from collections import Counter, defaultdict

from genshin_app.effect_observation import observe_effects
from genshin_app.equipment.files import json_bytes

from .protocol import WorkerError, fields

_FILTERS = ("character", "skill", "damage_system", "kind", "parent_id", "effect_id", "source_id")
_MAX_BYTES = 24 * 1024


def _invalid():
    raise WorkerError("invalid_diagnostic_query", "命中与覆盖查询接受可选的过滤条件、非负秒数 start/end、"
                      "非负整数 offset 及 1 至 64 的 limit。")


def _check(query, filters=_FILTERS):
    fields(query, ("view",), (*filters, "start", "end", "limit", "offset"))
    for name in filters:
        if name in query and (not isinstance(query[name], str) or not 0 < len(query[name]) <= 512):
            _invalid()
    for name in ("start", "end"):
        if name in query and (type(query[name]) not in (int, float) or not 0 <= query[name] < math.inf):
            _invalid()
    if query.get("start", 0) > query.get("end", math.inf):
        _invalid()
    offset, limit = query.get("offset", 0), query.get("limit", 12)
    if type(offset) is not int or not 0 <= offset <= 1_000_000 or type(limit) is not int or not 1 <= limit <= 64:
        _invalid()
    return offset, limit


def _small(value):
    return value if isinstance(value, str) and len(value) <= 512 else None


def _index(hits, query):
    selected, seen = {}, set()
    for hit in hits:
        identity = hit["id"]
        if identity in seen:
            raise WorkerError("ambiguous_hit_reference", "伤害编号存在歧义，请查原始报告。")
        seen.add(identity)
        if not query.get("start", -math.inf) <= hit["t"] <= query.get("end", math.inf):
            continue
        if all(key not in query or hit.get(key) == query[key] for key in ("character", "skill", "damage_system")):
            selected[identity] = hit
    return selected


class _Counts:
    def __init__(self):
        self.characters = Counter()
        self.systems = Counter()
        self.first = None
        self.last = None

    def record(self, hit):
        self.characters[hit["character"]] += 1
        self.systems[hit["damage_system"]] += 1
        entry = hit["t"], hit["id"]
        if self.first is None or entry < self.first:
            self.first = entry
        if self.last is None or entry > self.last:
            self.last = entry

    def summary(self):
        def sample(row):
            return {"t": row[0], "id": _small(row[1])} if row else None

        actors = {name: count for name, count in self.characters.most_common(8) if _small(name)}
        return {"matched_rows": sum(self.systems.values()), "by_character": actors,
                "characters_omitted": len(self.characters)-len(actors), "by_system": dict(self.systems),
                "first": sample(self.first), "last": sample(self.last)}


def hit_matches(calculated, query):
    offset, limit = _check(query)
    result, plan = calculated["result"], calculated["plan"]
    report = calculated.get("report") or {}
    selected = _index(result["hits"], query)
    counts = defaultdict(_Counts)
    union = set()
    sources = {}
    for buff in (plan.get("manual_template") or {}).get("buffs", []):
        sources["buff", buff["id"]] = (buff.get("extensions") or {}).get("source_id")
    for rule in (report.get("mechanics_model") or plan.get("mechanics_model") or {}).get("rules", []):
        sources["rule", rule["id"]] = rule.get("source_id")

    def include(key):
        kind, parent, effect = key
        return all(name not in query or query[name] == value for name, value in (
            ("kind", kind), ("parent_id", parent), ("effect_id", effect),
            ("source_id", sources.get((kind, parent)))))

    def consume(identity, key):
        if identity in selected and include(key):
            counts[key].record(selected[identity])
            union.add(identity)

    evidence = observe_effects(plan, result, report, on_consumed=consume)
    items, total, size = [], 0, 0
    sealed = False
    for record in evidence["effects"]:
        key = record["kind"], record["parent_id"], record["effect_id"]
        if not include(key):
            continue
        total += 1
        if total <= offset or len(items) >= limit or sealed:
            continue
        row = {k: _small(record.get(k)) for k in ("kind", "parent_id", "effect_id", "benefit_type_id")}
        row["source_id"] = _small(sources.get(key[:2]))
        row.update(saved_state=record["state"], **counts[key].summary())
        size += len(json_bytes(row)) + 1
        if size > _MAX_BYTES:
            sealed = True
            continue
        items.append(row)
    if total > offset and not items:
        raise WorkerError("diagnostic_result_too_large", "单组过大，请缩小筛选范围。")
    first = min(((h["t"], i) for i, h in selected.items() if i not in union), default=None)
    nxt = offset + len(items)
    return {"source": "reported_engine_formula", "acceptance_effect": "none",
            "explanation_status": (result.get("damage_explanations") or {}).get("status"),
            "attribute_dependencies": evidence["summary"].get("attribute_dependency_observation_status"),
            "selected_hit_rows": len(selected), "matched_union_rows": len(union),
            "first_without_match": {"id": _small(first[1]), "t": first[0]} if first else None,
            "items": items, "total": total, "next_offset": nxt if nxt < total else None,
            "interpretation": "按报告伤害行去重，时间含两端。saved_state 表示整次运行。每项只计筛选内的公式引用，"
                              "含属性依赖。并集跨页合并，未匹配可能由于不适用或缺证。不能据此推断边际增伤。"}
