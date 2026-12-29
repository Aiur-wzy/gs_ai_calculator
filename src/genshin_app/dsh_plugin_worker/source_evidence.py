"""Read a candidate's selected sources. A link is a question, never a persistent attribution."""
from __future__ import annotations

import math
import re

from genshin_app.equipment.files import fingerprint
from genshin_engine.execution_control import check_execution_cancelled

from .action_evidence import _id, _rows, _unique
from .damage_review import _obj, route_entries
from .protocol import WorkerError, fields, identifier, integer
from .rule_sources import depot_of, unique
from .selected_rules import _affixes, _candidates, _equipment, _read_line
from .talent_inputs import TalentInputs
from .talent_review import _actors

_SLOTS = ("normal", "skill", "burst")
_SITE_FIELDS = {"hit": ("id",), "direct_event": ("id",), "resource": ("id",),
                "panel": ("actor", "stat"), "buff": ("buff_id", "effect_id"),
                "rule": ("rule_id", "effect_id")}
_KINDS = {"skill": ("slot", "skill_id"), "talent": ("record", "rank"),
          "passive": ("record",), "binding": ("binding_id", "part_id")}


def _require(ok):
    if not ok:
        raise WorkerError("invalid_diagnostic_query", "请核对 sources 的角色、来源、参数位与查证位置。")


def _source(value, param=False):
    kind = _obj(value).get("kind")
    _require(isinstance(kind, str) and kind in _KINDS)
    fields(value, ("kind", *_KINDS[kind], *(("param",) if param else ())),
           ("level", "checked_ranks") if param and kind == "skill" else ())
    if kind == "skill":
        _require(value["slot"] in _SLOTS)
        integer(value["skill_id"], 1, 2**31 - 1)
        if param:
            integer(value.get("level"), 1, 20)
            if "checked_ranks" in value:
                ranks = value["checked_ranks"]
                _require(isinstance(ranks, list) and 1 <= len(ranks) <= 6)
                _require([integer(x, 1, 6) for x in ranks] == sorted(set(ranks)))
    elif kind == "binding":
        identifier(value["binding_id"])
        identifier(value["part_id"])
    else:
        integer(value["record"], 1, 2**31 - 1)
        if kind == "talent":
            integer(value["rank"], 1, 6)
    if param:
        integer(value["param"], 1, 2**31 - 1)


def _site(site, *, damage_only):
    kind = _obj(site).get("kind")
    _require(isinstance(kind, str) and kind in _SITE_FIELDS and (not damage_only or kind in ("hit", "direct_event")))
    fields(site, ("kind", *_SITE_FIELDS[kind]))
    for key in _SITE_FIELDS[kind]:
        identifier(site[key])


def _effects(value, run):
    mode = _obj(value).get("mode")
    if mode == "parts":
        fields(value, ("mode",), ("source",))
        _require(run is None)
        if "source" not in value:
            return
    elif mode == "match":
        fields(value, ("mode", "source", "component"), ("site", "beneficiary", "trigger"))
        _require(re.fullmatch(r"v1_[0-9a-f]{64}", identifier(value["component"])))
        _require(run is None or "site" in value)
        for field in ("beneficiary", "trigger"):
            if field in value:
                identifier(value[field])
    else:
        _require(mode == "parameter")
        fields(value, ("mode", "source", "site", "basis"), ("times",))
        _require(value["basis"] in ("atk", "hp_max", "def", "em") and _obj(value["source"]).get("kind") == "skill")
        if "times" in value:
            _require(_obj(value["times"]).get("kind") == "talent")
            _source(value["times"], True)
    _source(value["source"], mode == "parameter")
    _require(value["source"]["kind"] != "binding")
    if "site" in value:
        _site(value["site"], damage_only=mode == "parameter")


def validate_sources(query, run):
    fields(query, ("view", "topic", "actor"), ("offset", "limit", "link", "effects"))
    identifier(query["actor"])
    if "effects" in query:
        _require("link" not in query)
        return _effects(query["effects"], run)
    if "link" not in query:
        _require(run is None)
        return
    link = query["link"]
    mode = _obj(link).get("mode")
    if mode == "effect":
        fields(link, ("mode", "source"), ("site", "beneficiary", "trigger"))
        for key in ("beneficiary", "trigger"):
            if key in link:
                identifier(link[key])
    else:
        _require(mode in ("direct", "product"))
        fields(link, ("mode", "source", "site", "basis", *(("times",) if mode == "product" else ())))
        _require(link["basis"] in ("atk", "hp_max", "def", "em") and _obj(link["source"]).get("kind") == "skill")
        if mode == "product":
            _require(_obj(link["times"]).get("kind") == "talent")
            _source(link["times"], True)
    _source(link["source"], mode != "effect")
    if "site" in link:
        _site(link["site"], damage_only=mode != "effect")


def _load(plan, db, actor):
    return verified_selection(plan, actor, db=db)


def verified_selection(plan, actor, *, db=None, loaded=None):
    """Resolve this instance only. A missing form on a multi-form character stays unknown."""
    board = plan.get("kind") == "genshin-whiteboard"
    gear = (unique(x for x in plan.get("team", []) if x.get("id") == actor)
            if board else _obj(plan.get("equipment_inputs")).get(actor))
    item = unique(entry for entry in _actors(plan) if entry[0] == actor)
    if not item or not gear:
        return None
    _, ident, ref, growth = item
    line = ref.get("version_line", plan.get("version_line", "release") if board else None)
    rank, depot = growth.get("constellation"), ref.get("skill_depot_id")
    entity, stamp = gear.get("character_entity_ref"), _obj(gear.get("data_version"))
    if (type(ident) is not int or not 0 < ident < 2**31 or type(rank) is not int or not 0 <= rank <= 6
            or depot is not None and (type(depot) is not int or depot <= 0)
            or line not in ("release", "beta") or stamp.get("version_line", line) != line
            or board and plan.get("version_line", line) != line
            or entity is not None and (entity.get("kind") != "database" or entity.get("entity_type") != "character"
                                       or entity.get("database_id") != ident or entity.get("version_line") != line)):
        return None
    if loaded is None:
        commit, catalog = _read_line(db, [(actor, ident, ref, rank, gear)], line)
    else:
        if loaded[0] != line:
            return None
        _, commit, catalog = loaded
    data = catalog.get(("character", ident))
    if not commit or not data or stamp.get("upstream_commit", commit) != commit:
        return None
    return _catalog(data, line, commit, rank, depot, gear, catalog)


def _catalog(data, line, commit, rank, depot_id, gear, catalog):
    form = depot_of(data, depot_id)
    if not form:
        return None
    cid = data["character"]["id"]
    meta = {"character_id": cid, "version_line": line, "depot": form["skill_depot_id"], "rank": rank,
                "upstream_commit": commit, "unlocked": [], "locked": [], "unresolved": [],
                "context_request": {"version_line": line, "characters": [{"id": cid, "sections": ["talents"]}]}}
    if len(data["depot_navigation"]["depots"]) == 1:
        meta["counter_request"] = {"character_id": cid, "constellation": rank, "version_line": line}
    refs = form["references"]
    candidates = list(_candidates(data, form, line, commit, 6))
    records, items = {}, []

    def add(clause, source, section, **extra):
        items.append({"source": source, "check": "selected", **extra,
                      "context_request": {"version_line": line, "characters": [
                          {"id": cid, "sections": [section], **({"levels": [1]} if section == "skills" else {})}]}})
        records[_key(source)] = clause

    for slot in _SLOTS:
        ref = unique(r for r in refs if r["kind"] == "skill" and r.get("slot") == slot)
        if not ref or ref["status"] != "own_record":
            continue
        skill = ref["source_id"]
        clause = unique(c for k, c in candidates if k == ("S", skill) and c.get("slot") == slot)
        if clause:
            add(clause, {"kind": "skill", "slot": slot, "skill_id": skill}, "skills",
                group=clause.get("proud_skill_group_id"))
    for key, clause in candidates:
        if key[0] != "P":
            continue
        group = clause.get("proud_skill_group_id")
        ref = unique(r for r in refs if r["kind"] == "inherent_skill" and r.get("source_id") == group)
        if (ref and ref["status"] == "own_record" and clause.get("source_id") == group
                and unique(c for k, c in candidates if k == key)
                and unique(s for s in ref.get("raw_sources", []) if s.get("proud_skill_id") == key[1])):
            add(clause, {"kind": "passive", "record": key[1]}, "extra_info", group=group)
    for level in range(1, 7):
        ref = unique(r for r in refs if r["kind"] == "talent" and r.get("slot") == f"C{level}")
        ident = ref["source_id"] if ref and ref["status"] == "own_record" else None
        clause = unique(c for k, c in candidates if k == ("T", ident))
        if (not clause or clause.get("level") != level or clause.get("desc_status") != "present"
                or not unique(r for r in refs if r["kind"] == "talent" and r["source_id"] == ident)
                or not unique(t for t in data["talents"] if t.get("id") == ident)):
            meta["unresolved"].append(level)
            continue
        meta["unlocked" if level <= rank else "locked"].append({"rank": level, "record": ident})
        add(clause, {"kind": "talent", "rank": level, "record": ident}, "talents",
            check="selected" if level <= rank else "locked")
    for kind, ident, selection in _equipment(gear, line):
        base = catalog.get((kind, ident))
        if base:
            for affix in _affixes(kind, base, selection):
                if kind == "weapon":
                    group = unique(g for g in base.get("effects", []) if g.get("source_index") == affix["slot"])
                    if not group or type(group.get("affix_group_id")) is not int:
                        continue
                    affix["affix_group_id"] = group["affix_group_id"]
                items.append({"check": "equipped", "equipment": {"kind": kind, "id": ident, **affix},
                              "context_request": {"version_line": line, f"{kind}s": [{"id": ident, "sections": ["effects"]}]}})
    return meta, records, items


def _key(source):
    return tuple(source[k] for k in ("kind", *_KINDS[source["kind"]]))


def _references(plan, actor, selected, src):
    """Reverse only typed references; never interpret notes, labels or raw values."""
    if not selected or src["kind"] == "binding":
        return
    meta, records, _ = selected
    clause = records.get(_key(src))
    if not clause:
        return
    field, value = {"skill": ("skill_id", src.get("skill_id")), "talent": ("talent_id", src.get("record")),
                    "passive": ("proud_skill_group_id", clause.get("proud_skill_group_id"))}[src["kind"]]
    for i, row in enumerate(_rows(plan, "effect_bindings")):
        owner = _obj(row.get("owner"))
        if (row.get("provider_character_id") == actor and owner.get("kind") == "character_skill"
                and owner.get("character_id") == meta["character_id"] and owner.get("version_line") == meta["version_line"]
                and value and owner.get(field) == value):
            yield {"binding_index": i}
    if src["kind"] != "skill":
        return
    hits = _unique(_rows(_obj(plan.get("manual_template")), "hits"))
    for i, row in enumerate(_rows(plan, "hit_parameter_sources")):
        choice = _obj(row.get("selection"))
        hit = hits.get(_id(row.get("hit_id")))
        if (hit and hit.get("character") == actor and row.get("version_line") == meta["version_line"]
                and choice.get("character_id") == meta["character_id"] and choice.get("constellation") == meta["rank"]
                and choice.get("skill_depot_id", meta["depot"]) == meta["depot"]
                and (choice.get("slot") == src["slot"] or choice.get("skill_id") == src["skill_id"])
                and choice.get("slot", src["slot"]) == src["slot"]
                and choice.get("skill_id", src["skill_id"]) == src["skill_id"]
                and type(row.get("param_index")) is int and 0 <= row["param_index"] <= 63):
            yield {"parameter_index": i, "hit_id": row["hit_id"], "param": row["param_index"] + 1}


def _compare(jobs, plan, actor, selection, link, facts):
    source = link["source"]
    level, param = source["level"], source["param"]
    clause = selection[1][_key(source)]
    if (facts.get("hit_owner") != actor or facts.get("action_owner") != actor
            or facts.get("level") != level or facts.get("slot") != source["slot"]
            or facts.get("input_basis") != link["basis"] or "entered" not in facts):
        return "incompatible"
    if any(r in selection[0]["unresolved"] or r > selection[0]["rank"] for r in source.get("checked_ranks", [])):
        return "unresolved_parameter"
    spec = {"talent_source": {k: source[k] for k in ("slot", "skill_id", "checked_ranks") if k in source},
            "effective_level": level, "attacks": [{"prototype_hit": {"multiplier": {"param": param}}}]}
    resolver = TalentInputs(plan, jobs)
    try:
        resolver.resolve(spec, [actor], "/link")
    except WorkerError as exc:
        if exc.code not in ("invalid_request", "invalid_fill"):
            raise
        return "unresolved_parameter"
    param_row = resolver.bindings[0]["parameters"][0]
    value = param_row["value"]
    label = param_row["description"]
    facts.update(group=clause.get("proud_skill_group_id"), value=value, component=label)
    # An explicit unit immediately after this exact percentage may contradict
    # the hypothesis. An unlabelled percentage never proves which stat applies.
    match = re.search(r"\{param" + str(param) + r":(?:F[0-6])?P\}\s*(生命值上限|防御力|攻击力|元素精通)", label)
    if match:
        facts["label_basis"] = {"生命值上限": "hp_max", "防御力": "def", "攻击力": "atk", "元素精通": "em"}[match[1]]
        if facts["label_basis"] != link["basis"]:
            return "incompatible"
    if link["mode"] == "product":
        times = link["times"]
        extra = selection[1].get(_key(times))
        if not extra:
            return "missing_source"
        if times["rank"] > selection[0]["rank"]:
            return "locked"
        values = extra.get("param_list") or []
        factor = values[times["param"]-1] if times["param"] <= len(values) else None
        if type(factor) not in (int, float) or not math.isfinite(factor) or factor <= 0:
            return "unresolved_parameter"
        duplicate = next(_references(plan, actor, selection, times), None)
        facts.update(times_value=factor, duplicate_application="check_reference" if duplicate else "unverified")
        if duplicate:
            facts["times_reference"] = duplicate
        value *= factor
    facts["computed"] = value
    return "arithmetic_only" if math.isclose(facts["entered"], value, rel_tol=0, abs_tol=5e-7) else "different"


def inspect_sources(jobs, plan, result, query, page):
    from .source_sites import binding_part, locate, observations

    actor, link = query["actor"], query.get("link")
    check_execution_cancelled()
    selected = _load(plan, jobs.database, actor)
    meta, records, items = selected or ({}, {}, [])
    page["source_stamp"] = fingerprint({"database": jobs.database_stamp, "actor": actor, "selection": meta})

    def emit(kind, state, **facts):
        page["checked"] += 1
        page.add(kind, state, {"character": actor, **facts})

    if "effects" in query:
        from .source_effects import inspect_effects
        inspect_effects(jobs, plan, result, actor, selected, query["effects"], emit)
        check_execution_cancelled()
        return

    if link is None:
        emit("source_selection", "declared" if selected else "unknown",
             check="selection" if selected else "missing_source", **meta)
        for row in items:
            emit("source_selection", "declared", **row)
        return
    src = link["source"]
    part = binding_part(plan, actor, src, items) if src["kind"] == "binding" else None
    found = part is not None if src["kind"] == "binding" else _key(src) in records
    facts = {"link": link, "condition_verified": False}
    if "trigger" in link:
        facts["trigger"] = link["trigger"]
    if not link.get("site") and found and src["kind"] != "binding":
        refs = list(_references(plan, actor, selected, src))
        facts["references"] = refs[:4]
        facts["reference_count"] = len(refs)
    if meta:
        facts.update({k: meta[k] for k in ("rank", "depot", "character_id", "version_line")})
    if part is not None:
        facts["binding_index"], facts["part_index"] = part[:2]
        facts["part_state"] = _id(part[2].get("state"))
    site = locate(plan, actor, link, part)
    if site:
        facts.update(site)
    if not found:
        check = "missing_source"
    elif not site and "site" in link:
        check = "unbound"
    elif src["kind"] == "talent" and src["rank"] > meta["rank"]:
        check = "locked"
    elif not site and facts.get("reference_count"):
        check = "references_only"
    elif not site:
        check = "unbound"
    elif link["mode"] != "effect":
        check = _compare(jobs, plan, actor, selected, link, facts)
    else:
        check = "condition_unverified"
    facts["check"] = check
    if site and result is not None:
        for sample in observations(plan, result, link, site, part):
            emit("source_link", "observed", **facts, execution=sample)
    if not page.matched:
        known = check in ("locked", "different", "arithmetic_only", "condition_unverified", "references_only")
        emit("source_link", "declared" if known and result is None else "unknown", **facts)
    check_execution_cancelled()


def source_pilot(plan, result=None):
    """No lookups. Flag a specific defaulted input, never infer a constellation from labels."""
    explicit, default = {}, {}
    for i, (route, pointer, hit) in enumerate(route_entries(plan)):
        if i % 256 == 0:
            check_execution_cancelled()
        system, reaction, mode, factor, layers, _ = route
        actor = _id(hit.get("character"))
        if not actor or not _id(hit.get("id")) or not reaction:
            continue
        key = actor, system, reaction
        if mode == "default_layers":
            default.setdefault(key, {"character": actor, "hit_id": hit["id"], "pointer": pointer,
                                         "system": system, "reaction": reaction, "factor": factor, "layers": layers})
        elif mode in ("fixed_layers", "explicit_factor"):
            explicit.setdefault(key, pointer)
    if not default:
        return
    key = next((k for k in default if k in explicit), next(iter(default)))
    facts = default[key]
    if key in explicit:
        facts["explicit_pointer"] = explicit[key]
    if result:
        from .source_sites import _hit_rows
        site = {"kind": "hit", "id": facts["hit_id"]}
        sample = next(_hit_rows(plan, result, site, {"hit_owner": facts["character"]}), None)
        if sample and "system_factor" in sample:
            facts["execution"] = {k: sample[k] for k in ("hit_index", "event_id", "t", "system_factor")}
    return {"state": "check", "reason": "beneficiary_sample", "facts": facts}
