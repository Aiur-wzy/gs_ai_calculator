"""Bounded integer witnesses for *effective roll counts*, not dropped gear."""
from __future__ import annotations

from functools import lru_cache
from itertools import combinations
from math import ceil

from genshin_app.equipment.roll_feasibility import SUBSTATS
from genshin_engine.execution_control import check_execution_cancelled

SLOTS = ("flower", "feather", "sands", "goblet", "circlet")
_WORK_LIMIT = 24000


class _Limit(Exception):
    pass


def allocation(artifacts, counts):
    """Return five piece rows or None (including unsupported/unknown).

    Use four distinct starting lines and five upgrades per +20 five-star.
    Any slack must fit uncounted lines. Never use a declared zero as a filler.
    """
    if (artifacts.get("rarity") != 5 or artifacts.get("level") != 20
            or counts.keys() - SUBSTATS or not counts or sum(counts.values()) > 45
            or any(type(n) is not int or not 0 <= n <= 30 for n in counts.values())):
        return None
    mains = ("FIGHT_PROP_HP", "FIGHT_PROP_ATTACK", artifacts["sands"], artifacts["goblet"], artifacts["circlet"])
    slots = sorted(zip(SLOTS, mains, strict=True), key=lambda pair: -counts.get(pair[1], 0))
    props = tuple(sorted(counts, key=lambda prop: (-counts[prop], prop)))
    # Per-slot exclusions and remaining opportunities for each tracked stat.
    left = [tuple(sum(main != prop for _, main in slots[i:]) for prop in props) for i in range(6)]
    work = 0

    def charge():
        nonlocal work
        work += 1
        if work > _WORK_LIMIT:
            raise _Limit
        if work % 64 == 1:
            check_execution_cancelled()

    @lru_cache(maxsize=2048)
    def place(i, need):
        charge()
        if i == 5:
            return () if not any(need) else None
        if any(n > 6 * k for n, k in zip(need, left[i], strict=True)):
            return None
        initial = sum(min(n, k) for n, k in zip(need, left[i], strict=True))
        if sum(need) > min(4 * (5 - i), initial) + 5 * (5 - i):
            return None
        _, main = slots[i]
        free = len(SUBSTATS - counts.keys() - {main})
        floor = tuple(max(0, n - 6 * k) for n, k in zip(need, left[i + 1], strict=True))
        forced = tuple(j for j, n in enumerate(floor) if n)
        optional = [j for j, n in enumerate(need) if n and not floor[j] and props[j] != main]

        def distribute(active, here, k, upgrades):
            charge()
            if k == len(active):
                if k == 4 and upgrades:
                    return None
                tail = place(i + 1, tuple(n - x for n, x in zip(need, here, strict=True)))
                if tail is not None:
                    return (tuple(here), *tail)
                return None
            j = active[k]
            low = max(1, floor[j])
            high = min(need[j], 1 + upgrades)
            # Try a balanced split first, without assuming a greedy split works.
            target = ceil(need[j] / left[i][j])
            for value in sorted(range(low, high + 1), key=lambda x: abs(x - target)):
                here[j] = value
                result = distribute(active, here, k + 1, upgrades - value + 1)
                if result is not None:
                    return result
            return None

        for size in range(min(4, len(forced) + len(optional)), max(len(forced), 4 - free) - 1, -1):
            for extra in combinations(optional, size - len(forced)):
                answer = distribute(forced + extra, [0] * len(props), 0, 5)
                if answer is not None:
                    return answer
        return None

    try:
        answer = place(0, tuple(counts[p] for p in props))
    except _Limit:
        return None
    finally:
        place.cache_clear()
    if answer is None:
        return None
    rows = {slot: row for (slot, _), row in zip(slots, answer, strict=True)}
    return {"properties": list(props), "slots": {slot: list(rows[slot]) for slot in SLOTS}}
