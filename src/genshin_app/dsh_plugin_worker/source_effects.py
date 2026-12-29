"""Explicit read-only comparisons. Never bind a description to a combat effect."""

from __future__ import annotations

import math
import re

from genshin_engine.execution_control import check_execution_cancelled

from .action_evidence import _id, _occurrences, _rows, _unique
from .damage_review import _obj
from .protocol import WorkerError
from .rule_sources import unique
from .source_evidence import _key, _references
from .source_parts import components, related
from .source_sites import (
    _bound,
    _descriptors,
    _hit_rows,
    _number,
    _numbers,
    _one,
    _strings,
    binding_part,
    locate,
    observations,
)
from .talent_inputs import TalentInputs

_ZONES = (
    "base",
    "base_mult",
    "aggravate_flat",
    "dmg_bonus",
    "resistance",
    "defense",
    "amplify",
    "crit_expected",
    "reaction_base",
    "em_zone",
    "reaction_flat",
    "base_in",
    "system_factor",
    "base_bonus",
    "big_mult",
    "elevate",
)
_UNIT = {"生命值上限": "hp_max", "防御力": "def", "攻击力": "atk", "元素精通": "em"}


def _trigger(plan, key):
    rotation = _obj(plan.get("rotation_model"))
    model = _obj(plan.get("mechanics_model"))
    rows = [
        (group, i, row)
        for owner, group in (
            (rotation, "actions"),
            (rotation, "events"),
            (model, "events"),
            (model, "hit_events"),
            (model, "special_reaction_events"),
            (model, "elemental_events"),
        )
        for i, row in enumerate(_rows(owner, group))
        if row.get("id", row.get("hit_id")) == key
    ]
    if len(rows) != 1:
        raise WorkerError(
            "invalid_diagnostic_query", "trigger 必须是本稿唯一可定位的事件键。"
        )
    group, index, row = rows[0]
    return {
        "id": key,
        "group": group,
        "index": index,
        **_numbers(row, "t", "order", "start", "credit_at"),
        **_strings(row, "action_id", "character", "type", "kind"),
    }


def _choice(plan, question):
    facts = {}
    actor = question.get("beneficiary")
    if actor is not None:
        roster = _rows(_obj(plan.get("manual_template")), "characters")
        if not (
            _unique(roster).get(actor)
            if roster
            else actor in _obj(plan.get("equipment_inputs"))
        ):
            raise WorkerError(
                "invalid_diagnostic_query", "beneficiary 需要本稿唯一的队内角色键。"
            )
        facts["beneficiary"] = actor
    if "trigger" in question:
        facts["trigger"] = _trigger(plan, question["trigger"])
    return facts


def _factor(row, pos):
    """Reject e.g. a duration, a stack count or an additive amount as a factor."""
    values = row.get("param_list") or []
    if pos > len(values) or not _number(values[pos - 1]) or values[pos - 1] <= 0:
        return
    factor = values[pos - 1]
    text = row["desc_template"]
    prefix = r"(?:原本|原来|原有|原伤害|原倍率|原数值|变为|改为)(?:的)?\s*"
    token = r"\{param" + str(pos) + r":(?:F[0-6])?P\}"
    if re.search(prefix + token, text):
        return factor
    if re.search(r"\{param" + str(pos) + r"[:}]", text):
        return
    # Some constellation templates contain literals, with no typed mapping.
    # Only permit a unique multiplier-shaped value as a *question*. Do not
    # infer the modified ability, combat branch, or effect from that number.
    matches = re.findall(prefix + r"(\d+(?:\.\d+)?)\s*[%％]", text)
    if (
        sum(
            _number(n) and math.isclose(n, factor, rel_tol=0, abs_tol=5e-7)
            for n in values
        )
        == 1
        and sum(
            math.isclose(float(n) / 100, factor, rel_tol=0, abs_tol=5e-7)
            for n in matches
        )
        == 1
    ):
        return factor


def _arithmetic(jobs, plan, actor, selected, question, facts):
    source, times = question["source"], question.get("times")
    facts.update(parameter_slot=source["slot"], basis=question["basis"])
    if "slot" in facts:
        facts["cast_slot"] = facts.pop("slot")
    if times:
        facts["times"] = times
    if not selected or _key(source) not in selected[1]:
        return "unresolved_parameter"
    meta, records, _ = selected
    if times:
        extra = records.get(_key(times))
        if not extra:
            return "unresolved_parameter"
        if times["rank"] > meta["rank"]:
            return "locked"
        factor = _factor(extra, times["param"])
        if factor is None:
            return "unresolved_parameter"
        reuse = next(_references(plan, actor, selected, times), None)
        facts.update(
            times_value=factor,
            duplicate_application="check_reference" if reuse else "unverified",
        )
        if reuse:
            facts["times_reference"] = reuse
    if (
        facts.get("hit_owner") != actor
        or facts.get("action_owner") != actor
        or "cast_slot" not in facts
        or facts.get("input_basis") != question["basis"]
        or "entered" not in facts
    ):
        return "incompatible"
    if question["site"]["kind"] == "hit":
        descriptors = _descriptors(
            _obj(plan.get("mechanics_model")), question["site"]["id"]
        )
        if not descriptors or any(
            d.get("action_id") != facts.get("action_id")
            or "prototype_hit_id" in d
            and (not _id(d.get("id")) or not _occurrences("hit_patterns", d))
            for d in descriptors
        ):
            return "incompatible"
    else:
        event = _one(
            plan["mechanics_model"],
            "special_reaction_events",
            "id",
            question["site"]["id"],
        )[1]
        params = event["ability_profile"]["parameters"]
        if params.get("reaction_base") or params.get("count", 1) != 1:
            return "incompatible"
    if any(
        r in meta["unresolved"] or r > meta["rank"]
        for r in source.get("checked_ranks", [])
    ):
        return "unresolved_parameter"
    param = source["param"]
    spec = {
        "talent_source": {
            k: source[k] for k in ("slot", "skill_id", "checked_ranks") if k in source
        },
        "effective_level": source["level"],
        "attacks": [{"prototype_hit": {"multiplier": {"param": param}}}],
    }
    resolver = TalentInputs(plan, jobs)
    try:
        # The specified table has its own projected level. The cast level
        # remains a separate observation even when the slots differ.
        resolver.resolve(spec, [actor], "/effects", full_labels=True)
    except WorkerError as exc:
        if exc.code not in ("invalid_request", "invalid_fill"):
            raise
        level = unique(
            row
            for row in (resolver.levels or {}).get("items", [])
            if row.get("actor") == actor and row.get("slot") == source["slot"]
        )
        if level:
            facts.update(
                {
                    k: level[k]
                    for k in ("candidate_level", "level_ranks", "table_level")
                    if k in level
                }
            )
        return "unresolved_parameter"
    binding = resolver.bindings[0]
    resolved = binding["parameters"][0]
    label, value = resolved["description"], resolved["value"]
    if not _id(label) or not _number(value) or value <= 0:
        return "unresolved_parameter"
    facts.update(
        parameter_label=label,
        value=value,
        table_level=binding["table_level"],
        level_basis=binding.get("level_basis", "static_selection"),
    )
    unit = re.search(
        r"\{param"
        + str(param)
        + r":(?:F[0-6])?P\}\s*(生命值上限|防御力|攻击力|元素精通)",
        label,
    )
    if unit:
        facts["label_basis"] = _UNIT[unit[1]]
        if facts["label_basis"] != question["basis"]:
            return "incompatible"
    computed = value * facts.get("times_value", 1)
    if not _number(computed):
        return "unresolved_parameter"
    facts["computed"] = computed
    return (
        "arithmetic_only"
        if math.isclose(facts["entered"], computed, rel_tol=0, abs_tol=5e-7)
        else "different"
    )


def _hit_detail(result, sample, log):
    hit = result["hits"][sample["hit_index"]]
    graph = result["damage_explanations"]
    event = graph["events"][hit["explanation_ref"]]
    source = _obj(graph.get("sources")).get(event.get("source_ref"), {})
    panel = _obj(_obj(graph.get("panels")).get(event.get("panel_ref")))
    inputs = _numbers(
        _obj(panel.get("inputs")),
        "multiplier",
        "scaling",
        "reaction_bonus",
        "em",
        "crit_rate_raw",
        "crit_rate_effective",
        "crit_dmg",
    )
    zones = _numbers(_obj(hit.get("zones")), *_ZONES)
    if inputs:
        sample["inputs"] = inputs
    if zones:
        sample["zones"] = zones
    sample.update(_numbers(hit, "count", "result_weight"))
    sample.update(_strings(hit, "damage_system", "element"))
    tags = hit.get("damage_type_ids")
    if isinstance(tags, list) and 0 < len(tags) <= 8 and all(_id(t) for t in tags):
        sample["damage_type_ids"] = tags
    sample.update(_strings(source, "component_id", "variant_id", "ability_id"))
    delivery = source.get("source_event_id")
    entry = log.get(("direct", delivery) if delivery else ("hit", sample["event_id"]))
    if (
        entry
        and entry.get("t") == sample["t"]
        and entry.get("source_cycle") == sample.get("cycle")
        and entry.get("action_id") == sample.get("action_id")
    ):
        sample.update(_strings(entry, "frontline"))
        sample.update(_numbers(entry, "order"))
        request = _obj(entry.get("special_reaction_damage_request"))
        if (
            delivery
            and request.get("event_id") == delivery
            and request.get("owner") == sample["beneficiary"]
            and request.get("target_id") == sample.get("target_id")
        ):
            sample.update(_strings(request, "reaction_type", "actor_sample_policy"))
            if type(request.get("layers")) is int:
                sample["layers"] = request["layers"]


def _samples(plan, result, actor, question, facts, refs):
    site = question["site"]
    kind = site["kind"]
    if kind == "panel":
        # The receipt is evidence for a bound contribution, not a binding
        # between that contribution and the natural-language sentence.
        for ref in refs:
            if "binding_index" not in ref:
                continue
            binding = plan["effect_bindings"][ref["binding_index"]]
            for item in _rows(binding, "parts"):
                if not _id(binding.get("binding_id")) or not _id(item.get("part_id")):
                    continue
                key = {"binding_id": binding["binding_id"], "part_id": item["part_id"]}
                part = binding_part(plan, actor, key, [])
                for sample in observations(plan, result, question, facts, part):
                    yield "receipt_included", {**sample, **key}
        return
    if kind == "resource":
        for sample in observations(plan, result, question, facts, None):
            if sample.get("resource") == "energy_spend" and "beneficiary" in facts:
                sample["beneficiary"] = facts["beneficiary"]
            yield "resource_observed", sample
        return
    log = {}
    for entry in _rows(_obj(result.get("rotation_check")), "event_log"):
        if entry.get("type") == "mechanics_hit" and entry.get("status") == "passed":
            key = "hit", entry.get("id")
        elif (
            entry.get("type") == "special_reaction_operation"
            and entry.get("status") == "executed"
        ):
            key = "direct", entry.get("run_id")
        else:
            continue
        log[key] = entry if key not in log else None
    if kind in ("hit", "direct_event"):
        samples = _hit_rows(plan, result, site, facts, include_direct_log=True)
        path = "site_observed"
    else:
        samples = observations(plan, result, question, facts, None)
        path = "effect_consumed"
    for sample in samples:
        _hit_detail(result, sample, log)
        yield path, sample


def _parts(plan, actor, selected, source, common, emit):
    found = False
    if selected:
        meta, records, entries = selected
        for entry in entries:
            current = entry.get("source")
            if not current or source and current != source:
                continue
            row = records[_key(current)]
            refs = sum(1 for _ in _references(plan, actor, selected, current))
            lines = related(selected, current, row)
            for part in components(meta, actor, current, row):
                found = True
                emit(
                    "source_part",
                    "declared",
                    **common,
                    source=current,
                    check=entry["check"],
                    reference_count=refs,
                    reference_scope="source",
                    **part,
                    **lines,
                )
        if not source and meta["unresolved"]:
            emit(
                "source_part",
                "unknown",
                **common,
                check="unresolved",
                unresolved_ranks=meta["unresolved"],
            )
            found = True
    if not found:
        emit("source_part", "unknown", **common, source=source, check="unresolved")


def _reference_sites(plan, actor, ref):
    """Only suggest positions proved by a typed reference, never by a title or number."""
    if "hit_id" in ref:
        return [{"kind": "hit", "id": ref["hit_id"]}]
    binding = plan["effect_bindings"][ref["binding_index"]]
    if not _id(binding.get("binding_id")):
        return
    sites = []
    for part in _rows(binding, "parts"):
        if not _id(part.get("part_id")):
            continue
        key = {"binding_id": binding["binding_id"], "part_id": part["part_id"]}
        bound = _bound(plan, actor, key, binding_part(plan, actor, key, []))
        if bound:
            for effect, item in _unique(_rows(bound[1], "effects")).items():
                if item:
                    sites.append(
                        {"kind": "rule", "rule_id": bound[1]["id"], "effect_id": effect}
                    )
                    if len(sites) == 3:
                        return sites
    return sites or None


def inspect_effects(jobs, plan, result, actor, selected, question, emit):
    mode, source = question["mode"], question.get("source")
    common = {
        "condition_verified": False,
        "scope": "saved_calculation" if result is not None else "current_input",
    }
    if selected:
        common.update(
            {
                k: selected[0][k]
                for k in (
                    "character_id",
                    "depot",
                    "rank",
                    "version_line",
                    "upstream_commit",
                )
            }
        )
    if mode == "parts":
        return _parts(plan, actor, selected, source, common, emit)
    facts = {**common, "source": source, **_choice(plan, question)}
    refs = []
    if mode == "match":
        row = selected and selected[1].get(_key(source))
        part = row and unique(
            p
            for p in components(selected[0], actor, source, row)
            if p["component"] == question["component"]
        )
        if not part:
            raise WorkerError(
                "source_component_changed",
                "当前角色、形态或原文与分项键不符，请从当前稿 parts 重选。",
            )
        facts.update(component=part["component"], locator=part["locator"])
        facts["availability"] = (
            "locked" if source.get("rank", 0) > selected[0]["rank"] else "selected"
        )
        refs = list(_references(plan, actor, selected, source))
        facts.update(reference_count=len(refs), reference_scope="source")
        if "site" not in question:
            for ref in refs or [None]:
                emit(
                    "source_match",
                    "declared"
                    if ref or facts["availability"] == "locked"
                    else "unknown",
                    **facts,
                    check="references_only" if ref else "unbound",
                    reference=ref,
                    reference_sites=_reference_sites(plan, actor, ref) if ref else None,
                )
            return
    kind = "source_match" if mode == "match" else "source_parameter"
    site = question["site"]
    facts["site"] = site
    position = locate(plan, actor, question, None)
    if position:
        facts.update(
            {
                ("effect_scope" if k == "scope" else k): v
                for k, v in position.items()
                if v is not None
            }
        )
        if site["kind"] == "hit":
            actions = sorted(
                {
                    _id(r.get("action_id"))
                    for r in _descriptors(_obj(plan.get("mechanics_model")), site["id"])
                    if _id(r.get("action_id"))
                }
            )
            if len(actions) > 1:
                facts["candidate_actions"] = actions[:4]
        if site["kind"] in ("buff", "rule"):
            group, collection = (
                ("manual_template", "buffs")
                if site["kind"] == "buff"
                else ("mechanics_model", "rules")
            )
            parent = _one(plan[group], collection, "id", site[site["kind"] + "_id"])[1]
            effect = _one(parent, "effects", "id", site["effect_id"])[1]
            facts.update(
                _strings(_obj(parent.get("extensions")), "owner", "source_id")
                if "owner" not in facts
                else {}
            )
            filters = _obj(effect.get("applies_to"))
            for key in ("damage_type_ids", "elements", "reaction_types", "hit_ids"):
                values = filters.get(key)
                if (
                    isinstance(values, list)
                    and 0 < len(values) <= 8
                    and all(_id(v) for v in values)
                ):
                    facts.setdefault("filters", {})[key] = values
    if mode == "parameter":
        facts["check"] = _arithmetic(jobs, plan, actor, selected, question, facts)
    elif facts["availability"] == "locked":
        facts["check"] = "locked"
    else:
        facts["check"] = "condition_unverified" if position else "unbound"
    if position and result is not None:
        observed = False
        for path, sample in _samples(plan, result, actor, question, facts, refs):
            check_execution_cancelled()
            observed = True
            emit(kind, "observed", **facts, evidence_path=path, sample=sample)
        if observed:
            return
    known = facts["check"] in (
        "locked",
        "condition_unverified",
        "arithmetic_only",
        "different",
    )
    emit(kind, "declared" if known and result is None else "unknown", **facts)
