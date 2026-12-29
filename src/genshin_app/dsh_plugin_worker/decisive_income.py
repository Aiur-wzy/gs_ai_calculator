"""Sensitivity of verified action-start balances to one missing credit at a time."""
from __future__ import annotations

import heapq
import math
from collections import Counter, defaultdict

from genshin_engine.execution_control import ExecutionCancelled
from genshin_engine.rotation import EPS

from .energy_sources import _rows, _text


def _energy(value):
    return type(value) in (int, float) and 0 <= value < 2**53 and math.isfinite(value)


def _close(x, y):
    return math.isclose(x, y, abs_tol=EPS, rel_tol=1e-12)


def _source(event, origin, declarations, index):
    direct = event["type"] == "energy_direct"
    record = event if direct else origin
    item = {"type": event["type"], "credit_id": _text(event.get("id")), "log_index": index,
            "credit_t": event["t"], "basis": "unlinked"}
    if not record:
        return item
    if not direct:
        item.update(spawn_id=record["id"], spawn_t=record["t"], element=_text(record.get("element")))
    cause = record.get("resource_cause")
    declared = declarations.get(_text(record.get("id")))
    if (isinstance(cause, dict) and cause.get("contract") == "resource-cause-v1"
            and _text(cause.get("run_id")) and _text(cause.get("source_id")) and cause.get("origin") == 0):
        item.update(basis="executed_parent", parent_run=cause["run_id"], provider=_text(cause.get("owner")),
                    source_id=cause["source_id"], source_part=_text(cause.get("source_part")))
    elif declared and declared[1].get("type") == record["type"]:
        i, row = declared
        item.update(basis="declared", declaration=f"/rotation_model/events/{i}",
                    assumption=row.get("status") == "assumed")
    return item


class _Balance:
    """Carry a possible loss forward only until the first action it would prevent.

    At a later credit, a missing amount d frees that much space under the cap.
    Its remaining effect is max(0, d - overflow). Fixed spends leave d unchanged
    if still affordable. Store d plus cumulative overflow so a heap can find
    every failing omission without replaying or enumerating combinations.
    """

    def __init__(self):
        self.reset()

    def reset(self):
        self.heap = []
        self.spill = 0
        self.balance = None

    def _start(self, before, after):
        linked = self.balance is None or _close(self.balance, before)
        if not linked:
            self.heap.clear()
        if not self.heap:
            self.spill = 0
        self.balance = after
        return linked

    def add(self, sample, source):
        before, after, gain, spill, raw = (sample.get(k) for k in ("before", "after", "gain", "overflow", "raw"))
        if not (all(_energy(n) for n in (before, after, gain, spill, raw)) and
                _close(before + gain, after) and _close(gain + spill, raw)):
            self.reset()
            return False
        linked = self._start(before, after)
        self.spill += spill
        if gain > 0:
            row = {**source, "gain": gain, "raw": raw, "overflow": spill}
            if _energy(sample.get("base_amount")):
                row["base_amount"] = sample["base_amount"]
            heapq.heappush(self.heap, (-(gain + self.spill), source["log_index"], row))
        return linked

    def spend(self, event, required, emit):
        data = event["energy_admission"]
        before, after, amount = (data.get(k) for k in ("before", "after", "amount"))
        if not (all(_energy(n) for n in (before, after, amount, required)) and
                before + EPS >= max(required, amount) and _close(after + amount, before)):
            self.reset()
            return False
        linked = self._start(before, after)
        threshold = max(required, amount)
        while self.heap:
            score, _, row = self.heap[0]
            balance = max(0, before - max(0, -score - self.spill))
            deficit = threshold - balance
            if deficit <= EPS:
                break
            heapq.heappop(self.heap)
            if row["credit_t"] > event["t"]:
                self.reset()
                return False
            emit({**row, "character": event["character"], "action_id": _text(event.get("action_id")),
                  "cast_t": event["t"], "seconds_to_cast": round(event["t"] - row["credit_t"], 9),
                  "at_start": before, "threshold": threshold, "without": balance, "deficit": deficit})
        if after == 0:
            self.heap.clear()
        return linked


def _priority(row):
    return (row["basis"] == "executed_parent", row["type"] != "energy_direct",
            row["seconds_to_cast"], -row["deficit"], row["log_index"])


def decisive_income(plan, log, *, collect=None, include_spawn_index=False):
    """Source cycle 0 only. Never infer a cast from an isolated spend or a declaration."""
    if not isinstance(log, list):
        return None
    model = plan.get("rotation_model") or {}
    events = model.get("events") or []
    declarations = {_text(r.get("id")): (i, r) for i, r in enumerate(events)
                    if isinstance(r, dict) and _text(r.get("id"))}
    requirements = {r.get("id"): r["energy"].get("required") for r in _rows(model, "abilities")
                    if isinstance(r.get("energy"), dict)}
    by_action = {row.get("id"): requirements.get(row.get("ability_id")) for row in _rows(model, "actions")}
    counts, affected = Counter(), Counter()
    balances, origins, best = defaultdict(_Balance), {}, {}

    def save(item):
        if collect:
            collect(item)
        actor = item["character"]
        affected[actor] += 1
        if actor not in best or _priority(item) < _priority(best[actor]):
            best[actor] = item

    for i, row in enumerate(log):
        if not isinstance(row, dict):
            continue
        kind = row.get("type")
        if kind not in ("energy_credit", "energy_spawn", "energy_direct", "energy_spend", "action"):
            continue
        if kind == "action" and "energy_admission" not in row:
            continue
        if row.get("source_cycle", row.get("cycle")) != 0:
            # A checked repeat cannot donate evidence to the submitted window.
            if kind != "energy_spawn":
                balances.clear()
            continue
        if row.get("status") != "passed" or not _energy(row.get("t")):
            counts["unverified"] += 1
            balances.clear()
            continue
        actor = _text(row.get("character"))
        if kind == "energy_spend":
            if row.get("committed_at_action_start") is not True:
                balances.pop(actor, None)
                counts["unverified"] += 1
            continue
        if kind == "action":
            if actor and isinstance(row["energy_admission"], dict) and balances[actor].spend(
                    row, by_action.get(row.get("action_id")), save):
                counts["checked_actions"] += 1
            else:
                balances.pop(actor, None)
                counts["unverified"] += 1
            continue
        counts[kind] += 1
        if kind == "energy_spawn":
            key = _text(row.get("id"))
            if key:
                origins[key] = None if key in origins else (row, i)
            continue
        pair = origins.get(_text(row.get("spawn_id"))) if kind == "energy_credit" else None
        origin = pair[0] if pair else None
        if origin and origin["t"] <= row["t"]:
            counts["linked_credits"] += 1
        else:
            origin = None
        source = _source(row, origin, declarations, i)
        if include_spawn_index and origin:
            source["spawn_log_index"] = pair[1]
        samples = list(_rows(row, "energy"))
        actors = {_text(s.get("character")) for s in samples}
        if not samples or len(samples) != len(actors) or None in actors:
            balances.clear()
            counts["unverified"] += 1
            continue
        for sample in samples:
            who = _text(sample.get("character"))
            if not who or not balances[who].add(sample, source):
                counts["unverified"] += 1
    if not counts:
        return None
    samples = [{**item, "decisive_credits": affected[item["character"]]}
               for item in sorted(best.values(), key=_priority)[:4]]
    return {"basis": "passed_action_start_single_omission", "acceptance_effect": "none",
            **{k: counts[k] for k in ("checked_actions", "unverified", "energy_direct", "energy_spawn",
                                        "energy_credit", "linked_credits")},
            "decisive_pairs": sum(affected.values()), "actors": samples, "omitted_actors": len(best) - len(samples),
            "scope": "仅看输入周期。保持其他事件与理论回能不变，每次只去掉一笔到账，计入后续溢出，"
                     "列其首次影响的起手。每人举一例，优先核对手填直接回能。缺口不能相加。"
                     "declared 仅有声明，assumption 为手填假设，executed_parent 有执行父事件，"
                     "unlinked 未关联。产球与到账是方案内记录，不证明游戏中必然触发。"}


def income_page(plan, log, actor, window, offset, limit):
    """Existing actor review paginates every single-credit dependency by affected cast."""
    page, total = [], 0

    def collect(row):
        nonlocal total
        if row["character"] != actor or window and not window["from"] <= row["cast_t"] <= window["through"]:
            return
        if offset <= total < offset + limit:
            page.append(row)
        total += 1

    try:
        decisive_income(plan, log, collect=collect)
    except ExecutionCancelled:
        raise
    except (ValueError, TypeError, AttributeError, IndexError, KeyError, ArithmeticError):
        return {}
    if not total:
        return {}
    return {"decisive_credits": page, "decisive_credit_rows": total,
            "omission_scope": "按起手时间筛选，收入可能早于窗口。每行单独去一笔到账，其余事件不变，"
                              "只列首次出现的假设缺口，不可相加。声明与触发记录不证明实战合法。"}
