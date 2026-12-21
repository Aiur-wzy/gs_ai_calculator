"""Compare conventional manual effect source labels to the provider's loadout.

Labels are editable references, not trusted binding identities. Keep arbitrary
labels valid and surface disagreement only as a prompt to inspect the input.
"""
from __future__ import annotations

import re

_LABEL = re.compile(r"(weapon|artifact_set|artifact|set)([.:])([1-9][0-9]{0,8})(?:\2[\w.:-]+)?")
_MAX_SAMPLES = 8


def _entity(value, field, kind):
    if not isinstance(value, dict):
        return None
    identifier = value.get(field)
    if type(identifier) is not int or identifier <= 0:
        return None
    ref = value.get("entity_ref")
    if ref is not None and (not isinstance(ref, dict) or ref.get("kind") != "database"
                            or ref.get("entity_type") != kind or type(ref.get("database_id")) is not int
                            or ref["database_id"] != identifier):
        return None
    return identifier


def _equipped(item, kind):
    if not isinstance(item, dict):
        return None
    if kind == "weapon":
        ids = [_entity(item.get("weapon"), "weapon_id", kind)]
    else:
        sets = item.get("artifact_sets")
        if not isinstance(sets, list) or not 1 <= len(sets) <= 5:
            return None
        ids = [_entity(value, "set_id", kind) for value in sets]
    return sorted(set(ids)) if None not in ids else None


def equipment_source_review(plan):
    """Count each provider/source once across refreshes. No names or notes in hints."""
    equipment, template = plan.get("equipment_inputs"), plan.get("manual_template")
    buffs = template.get("buffs") if isinstance(template, dict) else None
    if not isinstance(equipment, dict) or not isinstance(buffs, list):
        return None
    seen, samples = set(), []
    conflicts = 0
    for index, buff in enumerate(buffs):
        ext = buff.get("extensions") if isinstance(buff, dict) else None
        if not isinstance(ext, dict):
            continue
        owner, label = ext.get("owner"), ext.get("source_id")
        if not isinstance(owner, str) or not owner or not isinstance(label, str) or len(label) > 128:
            continue
        if (owner, label) in seen:
            continue
        match = _LABEL.fullmatch(label)
        if not match:
            continue
        kind = "weapon" if match[1] == "weapon" else "artifact_set"
        actual = _equipped(equipment.get(owner), kind)
        if not actual:
            continue
        seen.add((owner, label))
        expected = int(match[3])
        if expected not in actual:
            conflicts += 1
            if len(samples) < _MAX_SAMPLES:
                samples.append({"path": f"/manual_template/buffs/{index}/extensions",
                                "entity_type": kind, "label_id": expected, "equipped_ids": actual})
    if conflicts:
        return {"basis": "conventional_source_labels", "acceptance_effect": "none",
                "compared_groups": len(seen), "conflicting_groups": conflicts, "samples": samples}
    return None
