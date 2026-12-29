"""Same-hit references across separately named windows, without merging sources."""
from __future__ import annotations

import math
from heapq import nsmallest

from genshin_app.equipment.files import json_bytes


def _signature(effect):
    value = effect.get("value")
    if (type(value) not in (int, float) or not value or abs(value) >= 2**53 or not math.isfinite(value)
            or not isinstance(effect.get("zone"), str) or not effect["zone"]
            or not isinstance(effect.get("applies_to"), dict) or not effect["applies_to"].get("mode")):
        return None
    # Compare the full selector and operation, not an ID stem or a label.
    return json_bytes({k: v for k, v in effect.items() if k != "id"})


class SharedEffects:
    """One pass over formula paths, bounded samples. Never awards or removes a buff."""

    def __init__(self, buffs, index, selected):
        self.selected = selected
        self.lookup = {}
        self.totals = {}
        self.union = set()
        signatures, bundles = {}, {}
        for i, buff in enumerate(buffs):
            # Keep independent grants with different companion effects separate.
            if not isinstance(buff.get("id"), str) or any(
                    not isinstance(e.get("id"), str) for e in buff.get("effects", ())):
                # The ordinary coverage view can skip an unmapped legacy source.
                # Never require its identifiers just to build an optional example.
                continue
            parts = [_signature(e) for e in buff.get("effects", ())]
            if not parts or None in parts:
                continue
            bundle = bundles.setdefault(tuple(sorted(parts)), len(bundles))
            for effect, part in zip(buff["effects"], parts, strict=True):
                key = "buff", buff["id"], effect["id"]
                if key not in index:
                    continue
                owner, source, benefit, scope, target = index[key]
                signature = owner, benefit, scope, target, bundle, part
                group = signatures.setdefault(signature, len(signatures))
                self.lookup[key] = group, source, i

    def observe(self, identity, direct, indirect):
        if identity not in self.selected:
            return
        # A panel and a direct formula path can refer to the very same effect.
        # Keep only the smallest parent index for each distinct source.
        here = {}
        for key in direct | indirect.keys():
            item = self.lookup.get(key)
            if item:
                group, source, i = item
                parents = here.setdefault(group, {})
                parents[source] = min(i, parents.get(source, i))
        for group, parents in here.items():
            if len(parents) < 2:
                continue
            sample = self.selected[identity]["t"], identity, nsmallest(2, parents.values())
            rows, first = self.totals.get(group, (0, sample))
            self.totals[group] = rows + 1, min(first, sample)
            self.union.add(identity)

    def summary(self, hits):
        if not self.totals:
            return {}
        indices = {hit["id"]: i for i, hit in enumerate(hits)}
        # Reuse exact positions from the saved artifact. No untrusted names in
        # flow guidance and no ambiguity if source labels are unusually long.
        rows = []
        for group in nsmallest(12, self.totals):
            count, (t, identity, pair) = self.totals[group]
            rows.append({"rows": count, "buff_indices": pair, "hit_index": indices[identity], "t": t})
        return {"basis": "same_hit_distinct_manual_sources", "groups": len(self.totals),
                "union_rows": len(self.union), "examples": rows,
                "scope": "同提供者、作用范围、目标及效果定义，不同来源编号被同一伤害的公式或属性依赖引用。"
                         "每组举首次同击的一对，索引对应本次计算包。独立效果、合法叠层与刷新需区分，不能据此去重。"}
