"""Preflight inventory of this composition, never a judgment on gameplay coverage."""
from __future__ import annotations

from collections import Counter

from genshin_app.equipment.files import json_bytes


def _label(value):
    return value if isinstance(value, str) and 0 < len(value) <= 128 else None


def effect_inventory(plan, report):
    """Use the original plan for authored counts and the same composition for pending work."""
    if not isinstance(report, dict) or not report or plan.get("kind") != "genshin-plan":
        return None
    template = plan.get("manual_template") or {}
    if not isinstance(template, dict):
        return None
    buffs = template.get("buffs") or []
    required = report.get("effect_requirements") or []
    missing = report.get("missing_inputs") or []
    if not all(isinstance(rows, list) and all(isinstance(row, dict) for row in rows)
               for rows in (buffs, required, missing)):
        return None
    sources, windows = set(), Counter()
    for buff in buffs:
        metadata = buff.get("extensions") or {}
        if not isinstance(metadata, dict):
            continue
        owner = _label(metadata.get("owner"))
        source = _label(metadata.get("source_id"))
        if owner and source:
            sources.add((owner, source))
            windows[owner] += 1
    by_owner = Counter(owner for owner, _ in sources)
    requirements = {row["binding_id"]: row for row in required if _label(row.get("binding_id"))}
    # Some rows concern one part or a missing set reference. Never turn the
    # size of the full requirements list into a count of unresolved bindings.
    pending = [row for row in missing if row.get("code") == "effect_pending"]
    seen, examples, unmapped = set(), [], 0
    for issue in pending:
        key = _label(issue.get("binding_id"))
        if key not in requirements:
            unmapped += 1
            continue
        if key in seen:
            continue
        seen.add(key)
        info = requirements[key]
        owner = info.get("owner")
        example = {"binding_id": key, "provider": _label(info.get("provider_character_id")),
                   "kind": _label(owner.get("kind")) if isinstance(owner, dict) else None}
        if len(examples) < 4 and len(json_bytes([*examples, example])) <= 740:
            examples.append(example)
    if not (pending or requirements or buffs or plan.get("effect_bindings")):
        return None
    providers = []
    for owner, count in sorted(by_owner.items()):
        entry = {"owner": owner, "sources": count, "windows": windows[owner]}
        if len(providers) == 4:
            break
        if len(json_bytes([*providers, entry])) <= 360:
            providers.append(entry)
    return {"basis": "current_input_and_composition", "acceptance_effect": "none",
            "effect_pending_rows": len(pending), "unmapped_rows": unmapped,
            "pending_bindings": len(seen), "samples": examples, "omitted_bindings": len(seen)-len(examples),
            "manual_windows": len(buffs), "identified_sources": len(sources), "providers": providers,
            "omitted_providers": len(by_owner)-len(providers),
            "unattributed_windows": len(buffs)-sum(windows.values()),
            "scope": "仅统计组合报告的 effect_pending 和输入中手工增益的提供者与来源。未判断触发、自动效果或实际收益。"}
