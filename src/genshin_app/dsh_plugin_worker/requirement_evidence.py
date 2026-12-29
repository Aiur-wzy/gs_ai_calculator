"""Read-only, bounded action comparisons for explicitly annotated requirements.

Text ownership is checked by the host. A note is an interpretation, never
authority to change a candidate, its approval status, or the user's intent.
"""
from __future__ import annotations

import re
from collections import Counter, defaultdict
from dataclasses import dataclass
from decimal import Decimal

from genshin_app.equipment.files import fingerprint, input_view
from genshin_app.task_evidence_scope import (
    database_snapshot,
    evidence_scope,
    scope_verified,
)
from genshin_app.whiteboard_identity import board_fingerprint
from genshin_engine.execution_control import check_execution_cancelled
from genshin_engine.rotation_schema import ACTION_TYPES

from . import task_records
from .action_evidence import (
    DIRECT_DAMAGE,
    _bindings,
    _execution,
    _id,
    _legacy_overlaps,
    _rows,
    _unique,
)
from .jobs import digest, file_stamp, input_bytes
from .protocol import WorkerError, fields, identifier

_MAX = 2**53 - 1
_IGNORED = {"action.switch", "action.wait"}
_PRIORITY = {
    "order_conflict": "conflict", "gap_conflict": "conflict",
    "missing_declaration": "check", "extra_declaration": "check",
    "binding_changed": "changed", "limited_scope": "partial", "ambiguous_binding": "unknown",
}
_REASONS = list(_PRIORITY)


class _Unknown(Exception):
    """A local ambiguity cannot invalidate a neighbour or an otherwise valid read."""


def _need(ok, why="unsupported_scope"):
    if not ok:
        raise _Unknown(why)


def _integer(n, low=0, high=_MAX):
    return type(n) is int and low <= n <= high


def _time(value):
    if type(value) not in (int, float) or not 0 <= value <= _MAX / 1_000_000:
        return None
    ticks = Decimal(str(value)) * 1_000_000
    return int(ticks) if ticks == int(ticks) else None


def _keys(value, required, extra=()):
    return isinstance(value, dict) and set(required) <= value.keys() <= set(required) | set(extra)


def _sources(scope):
    refs = scope.get("sources")
    _need(isinstance(refs, list) and 1 <= len(refs) <= 4 and _integer(scope.get("through"), 1))
    for ref in refs:
        _need(_keys(ref, ("key", "lines"), ("columns",)) and _id(ref["key"])
              and re.fullmatch("[a-f0-9]{64}", ref["key"]))
        for name in ("lines", "columns"):
            if name not in ref:
                continue
            pair = ref[name]
            _need(isinstance(pair, list) and len(pair) == 2 and all(_integer(x, 0, 32769) for x in pair))
            _need(1 <= pair[0] <= pair[1] if name == "lines" else
                  ref["lines"][0] == ref["lines"][1] and pair[0] < pair[1])
    return {"through": scope["through"], "sources": refs}


def _check(scope):
    _need(_keys(scope, ("v", "sources", "through", "items"), ("exact", "between", "links", "concession")))
    _need(_integer(scope["v"], 1, 1) and type(scope.get("exact", False)) is bool)
    items = scope["items"]
    _need(isinstance(items, list) and 0 < len(items) <= 32)
    bounds = scope.get("between", {})
    if "between" in scope:
        _need(_keys(bounds, ("space",), ("left", "right")) and bounds["space"] in ("board", "native")
              and len(bounds) > 1 and all(_id(bounds[k]) for k in ("left", "right") if k in bounds))
    if scope.get("exact"):
        _need("left" in bounds and "right" in bounds)
    for i, item in enumerate(items):
        _need(_keys(item, ("actor", "op"), ("variant", "stages", "optional", "after", "gap_us", "minimum")))
        _need(_id(item["actor"]) and _id(item["op"]) and item["op"] in ACTION_TYPES)
        _need(type(item.get("optional", False)) is bool and ("variant" not in item or _id(item["variant"])))
        if "stages" in item:
            _need(_integer(item["stages"], 1, 32) and item["op"] == "action.normal_attack")
        if "minimum" in item:
            _need(len(items) == 1 and _integer(item["minimum"], 1, 128)
                  and not scope.get("exact") and not item.get("optional"))
        if "after" in item or "gap_us" in item:
            _need(i and not item.get("optional") and not items[i-1].get("optional"))
            _need(item["after"] == "last_hit" and "gap_us" not in item if "after" in item
                  else _integer(item["gap_us"]))
    links = scope.get("links", [])
    _need(isinstance(links, list) and len(links) <= len(items))
    total, seen = 0, set()
    for link in links:
        _need(_keys(link, ("item", "space", "action_ids"), ("members",)))
        i = link["item"]
        _need(_integer(i, 0, len(items)-1) and i not in seen and link["space"] in ("board", "native"))
        seen.add(i)
        ids, members = link["action_ids"], link.get("members", [])
        _need(isinstance(ids, list) and 1 <= len(ids) <= 128 and all(map(_id, ids)) and len(set(ids)) == len(ids))
        _need(isinstance(members, list))
        total += len(members)
        _need(total <= 256, "range_too_large")
        for m in members:
            _need(_keys(m, ("pointer",), ("occurrence", "stage", "target_id")) and _id(m["pointer"]))
            _need(("stage" not in m or _integer(m["stage"], 1, 32))
                  and ("occurrence" not in m or _integer(m["occurrence"], 0, 255))
                  and ("target_id" not in m or _id(m["target_id"])))
    if "concession" in scope:
        c = scope["concession"]
        _need(_keys(c, ("item", "condition", "finding_ids", "disclosed")))
        _need(_integer(c["item"], 0, len(items)-1) and _integer(c["condition"], 0, len(scope["sources"])-1)
              and type(c["disclosed"]) is bool and isinstance(c["finding_ids"], list)
              and 1 <= len(c["finding_ids"]) <= 8 and all(map(_id, c["finding_ids"])))


@dataclass(frozen=True)
class _Row:
    key: str
    actor: str
    op: str
    variant: str
    pos: int
    time: int | None
    order: int | None


@dataclass(frozen=True)
class _Member:
    action: str
    pointer: str
    occurrence: int | None
    target: str | None
    time: int | None
    order: int | None
    missed: bool
    event_id: str | None


class _Index:
    """Index an immutable snapshot once. Never infer an action from a hit's label or ID."""

    def __init__(self, plan, result):
        self.plan, self.result = plan, result
        self.board = plan.get("kind") == "genshin-whiteboard"
        self.rot = plan if self.board else plan["rotation_model"]
        self.model = plan.get("mechanics_model") or {}
        self.actions = _unique(_rows(self.rot, "actions"))
        self.abilities = _unique(_rows(self.rot, "abilities"))
        self.team = _unique(_rows(self.rot, "team" if self.board else "characters"))
        self.rows = []
        self.invalid = set()
        self.members = defaultdict(list)
        self.by_member = {}
        self.observed = {}
        self.started = set()
        self.loaded = False
        self.signature = None
        self.white = (plan.get("extensions") or {}).get("whiteboard_handoff") or {}
        self.original = plan if self.board else self.white.get("board") or {}
        self.mapping = {}
        self.positions = {}
        for i, a in enumerate(_rows(self.rot, "actions")):
            if i % 256 == 0:
                check_execution_cancelled()
            b = a if self.board else self.abilities.get(a.get("ability_id"))
            _need(b and self.actions.get(a.get("id")) and b.get("action_type_id") in ACTION_TYPES, "unresolved_action")
            op = b["action_type_id"]
            actor = a.get("switch_to") if op == "action.switch" and not self.board else b.get("character")
            _need(self.team.get(actor) and self.team.get(b.get("character")), "unresolved_action")
            _need((a.get("repeat") or {}).get("mode", "once") == "once", "unresolved_repeat")
            t = _time(a.get("start"))
            _need(t is not None, "unresolved_action")
            self.rows.append(_Row(a["id"], actor, op, b.get("variant") or "", i, t,
                                  a["order"] if _integer(a.get("order")) and not self.board else None))
        self.rows.sort(key=lambda x: (x.time, x.order or 0))
        self.positions = {r.key: i for i, r in enumerate(self.rows)}

    def _board_map(self):
        _need(self.original.get("kind") == "genshin-whiteboard"
              and self.original.get("schema_version") in (1, 2, 3)
              and self.original["schema_version"] == self.white.get("schema_version")
              and board_fingerprint(self.original) == self.white.get("board_fingerprint"), "binding_changed")
        original = _rows(self.original, "actions")
        pairs = _rows(self.white, "action_map")
        _need(len(original) == len(pairs) and original, "binding_changed")
        _need(sorted(row["id"] for row in _rows(self.original, "team")) == sorted(self.team), "binding_changed")
        mapping = {}
        used = set()
        last = -1
        for i, (a, pair) in enumerate(zip(original, pairs)):
            if i % 256 == 0:
                check_execution_cancelled()
            k, aid = a.get("id"), pair.get("native_action_id")
            _need(_keys(pair, ("native_action_id", "board_action_id")) and _id(k)
                  and k == pair.get("board_action_id") and k not in mapping and aid in self.positions
                  and self.positions[aid] > last, "binding_changed")
            last = self.positions[aid]
            used.add(aid)
            r = self.rows[self.positions[aid]]
            _need((a.get("character"), a.get("action_type_id"), _time(a.get("start"))) == (r.actor, r.op, r.time)
                  and (not a.get("variant") or a["variant"] == r.variant), "binding_changed")
            mapping[k] = aid
        aux = self.white.get("auxiliary_action_ids")
        _need(isinstance(aux, list) and sorted(aux) == sorted(set(self.positions)-used), "binding_changed")
        return mapping

    def position(self, key, space):
        if space == "board" and not self.board:
            if not self.mapping:
                self.mapping = self._board_map()
            key = self.mapping.get(key)
        _need(not (space == "native" and self.board) and key in self.positions, "binding_changed")
        return self.positions[key]

    def dependencies(self, record, scope):
        """Validate a selected row by value, including retained board rows after prepare."""
        selected = scope.get("between") or scope.get("links")
        if not selected:
            return
        basis = record.get("basis") or {}
        if self.signature is None:
            self.signature = fingerprint(input_view(self.plan))
        if basis.get("input_fingerprint") == self.signature:
            return
        deps = basis.get("dependencies") or []
        _need(isinstance(deps, list) and 0 < len(deps) <= 260, "binding_changed")
        refs = set()
        for d in deps:
            p = d.get("reference")
            _need(_id(p) and d.get("state") == "resolved", "binding_changed")
            match = re.fullmatch(r"/(actions|rotation_model/(?:actions|abilities|action_hit_links)|"
                                 r"mechanics_model/(?:hit_events|hit_patterns|special_reaction_events)|"
                                 r"manual_template/hits)/(\d+)", p)
            _need(match, "binding_changed")
            path, i = match.groups()
            origin = self.original if path == "actions" else self.plan
            section = origin
            for key in path.split("/"):
                _need(isinstance(section, dict) and key in section, "binding_changed")
                section = section[key]
            _need(isinstance(section, list) and int(i) < len(section), "binding_changed")
            value = section[int(i)]
            _need(fingerprint(value) == d.get("fingerprint"), "binding_changed")
            refs.add((path, value.get("id")))
            refs.add(("pointer", p))
        for link in [scope.get("between", {}), *scope.get("links", [])]:
            path = "actions" if link.get("space") == "board" else "rotation_model/actions"
            for k in [link.get("left"), link.get("right"), *link.get("action_ids", [])]:
                if k:
                    _need((path, k) in refs, "binding_changed")
                    if path == "rotation_model/actions":
                        _need(("rotation_model/abilities", self.actions[k]["ability_id"]) in refs, "binding_changed")
            for m in link.get("members", []):
                _need(("pointer", m["pointer"]) in refs, "binding_changed")
                _, section, group, n = m["pointer"].split("/")
                selected = self.plan[section][group][int(n)]
                hit_id = selected.get("hit_id") or selected.get("prototype_hit_id")
                if hit_id:
                    _need(("manual_template/hits", hit_id) in refs, "binding_changed")

    def load(self):
        if self.loaded or self.board:
            return
        m, rot = self.model, self.rot
        hits = _unique([{**row, "_index": i} for i, row in enumerate(
            _rows(self.plan.get("manual_template") or {}, "hits"))])
        groups, _, _ = _bindings(m, rot, self.actions, self.abilities, hits)
        self.invalid = {k for k, row in groups.items() if row.get("invalid_binding") is not None}
        legacy = _rows(rot, "action_hit_links")
        redundant, _ = _legacy_overlaps(legacy, _rows(m, "hit_events"), _rows(m, "hit_patterns"))
        for group in ("hit_events", "hit_patterns", "special_reaction_events", "action_hit_links"):
            old = group == "action_hit_links"
            section = "rotation_model" if old else "mechanics_model"
            for i, row in enumerate(_rows(rot if old else m, group)):
                if i % 256 == 0:
                    check_execution_cancelled()
                k = row.get("action_id")
                if k in self.invalid or k not in self.positions or old and i in redundant:
                    continue
                start = self.rows[self.positions[k]].time
                direct = group == "special_reaction_events"
                if direct and row.get("kind") not in DIRECT_DAMAGE:
                    continue
                proto = hits.get(row.get("prototype_hit_id", row.get("hit_id"))) or {}
                app = row.get("application") or {}
                target = row.get("target_id") or app.get("target_id") or proto.get("target_id")
                pointer = f"/{section}/{group}/{i}"
                if group == "hit_patterns":
                    occurrences = ((j, start+t if (t := _time(o)) is not None else None, row["orders"][j],
                                    f"{row['id']}:{j+1}") for j, o in enumerate(row["offsets"]))
                else:
                    occurrences = [(None, _time(row.get("t") if direct else proto.get("t")), row.get("order"),
                                    row.get("id") if direct else row.get("hit_id"))]
                for j, t, order, eid in occurrences:
                    if len(self.members[k]) >= 256 or t is None or t < start:
                        self.invalid.add(k)
                        break
                    member = _Member(k, pointer, j, target, t, order if _integer(order) else None,
                                     app.get("landed") is False, eid)
                    self.members[k].append(member)
                    self.by_member[pointer, j] = member
        if self.result is not None:
            self._observe()
        self.loaded = True

    def _observe(self):
        result = self.result
        observed, _, starts, _, complete = _execution(result, self.actions, self.abilities, self.model, self.rot)
        if not complete:
            return
        self.started = {k for k, start in starts.items() if start and k in self.positions and
                        _time(start.get("t")) == self.rows[self.positions[k]].time and
                        start.get("order") == self.rows[self.positions[k]].order}
        by_event = {}
        for n, e in enumerate(result.get("rotation_check", {}).get("event_log", [])):
            if n % 256 == 0:
                check_execution_cancelled()
            if e.get("type") not in ("mechanics_hit", "special_reaction_operation") or e.get("source_cycle", e.get("cycle")) != 0:
                continue
            if e.get("status") != ("passed" if e["type"] == "mechanics_hit" else "executed"):
                continue
            key = (e.get("action_id"), e.get("id"), _time(e.get("t")), e.get("order"))
            by_event[key] = e if key not in by_event else None
        # Restrict the second join to rows with complete, checked lineage. In particular,
        # a timestamp shared by two targets never substitutes for a source reference.
        sources = (result.get("damage_explanations") or {}).get("sources", {})
        events = (result.get("damage_explanations") or {}).get("events", {})
        rows = {}
        counts = Counter()
        for i, h in enumerate(_rows(result, "hits")):
            if i % 256 == 0:
                check_execution_cancelled()
            e = events.get(h.get("explanation_ref")) or {}
            s = sources.get(e.get("source_ref")) or {}
            cast = s.get("action_id")
            counts[cast] += 1
            if cast not in observed:
                continue
            # Direct reactions record the source operation's run_id. Standard
            # damage records the expanded event_id, already verified by lineage.
            direct = "source_event_id" in s
            ref = s.get("source_event_id") if direct else e.get("event_id")
            key = (cast, direct, ref, _time(h.get("t")), s.get("target_id"))
            rows[key] = i if key not in rows else None
        for k, members in self.members.items():
            if counts[k] != observed.get(k, {}).get("verified_rows") or k not in self.started:
                continue
            for h in members:
                event = by_event.get((k, h.event_id, h.time, h.order))
                if not event:
                    continue
                direct = event["type"] == "special_reaction_operation"
                ref = event.get("run_id") if direct else event.get("id")
                idx = rows.get((k, direct, ref, h.time, h.target)) if _id(ref) else None
                if idx is not None:
                    self.observed[h] = idx



@dataclass(frozen=True)
class _Part:
    rows: tuple
    item: int | None = None
    members: tuple = ()
    stages: int | None = None
    shared: bool = False

    @property
    def first(self):
        return self.rows[0]


def _precedes(t1, order1, t2, order2):
    if t1 != t2:
        return t1 < t2
    if order1 is not None and order2 is not None and order1 != order2:
        return order1 < order2
    return None


def _partition(index, scope, left, right):
    """Virtual parts exist for this read only. Check exclusive use in both directions."""
    items = scope["items"]
    parts = defaultdict(list)
    used, reserved = set(), {}
    previous = left
    for link in sorted(scope.get("links", []), key=lambda x: x["item"]):
        i = link["item"]
        ids = [index.position(k, link["space"]) for k in link["action_ids"]]
        _need(ids == list(range(ids[0], ids[-1]+1)) and left < ids[0] and ids[-1] < right
              and previous <= ids[0], "unresolved_group")
        previous = ids[-1]
        rows = tuple(index.rows[n] for n in ids)
        _need(all((r.actor, r.op) == (items[i]["actor"], items[i]["op"]) for r in rows), "unresolved_group")
        selected, stages = [], []
        if link.get("members"):
            index.load()
            names = {r.key for r in rows}
            for ref in link["members"]:
                m = index.by_member.get((ref["pointer"], ref.get("occurrence")))
                _need(m and m.action in names and m.action not in index.invalid and m not in used
                      and ref.get("target_id", m.target) == m.target, "unresolved_member")
                if selected:
                    last = selected[-1]
                    _need(_precedes(last.time, last.order, m.time, m.order), "unresolved_group")
                used.add(m)
                selected.append(m)
                if "stage" in ref:
                    stages.append(ref["stage"])
            _need(list(dict.fromkeys(m.action for m in selected)) == [r.key for r in rows], "unresolved_group")
            _need(len({m.target for m in selected}) == 1, "target_unknown")
            if stages:
                _need(len(stages) == len(selected) and stages == sorted(stages)
                      and set(stages) == set(range(1, stages[-1]+1)), "unresolved_group")
        if len(rows) > 1:
            _need(stages and items[i].get("stages") == stages[-1], "unresolved_group")
        for n in ids:
            _need(n not in reserved or reserved[n] == ids[0] == ids[-1], "unresolved_group")
            reserved[n] = ids[0]
        parts[ids[0]].append(_Part(rows, i, tuple(selected), stages[-1] if stages else None))

    result = []
    for n in range(left+1, right):
        if n not in reserved:
            result.append(_Part((index.rows[n],)))
            continue
        if reserved[n] != n:
            continue
        split = parts[n]
        if len(split) > 1:
            prev = None
            for part in split:
                _need(part.stages and part.stages == items[part.item].get("stages")
                      and not items[part.item].get("after") and "gap_us" not in items[part.item], "unresolved_group")
                m = part.members[0]
                _need(not prev or _precedes(prev.time, prev.order, m.time, m.order), "unresolved_group")
                prev = part.members[-1]
            _need(all(h in used for h in index.members[index.rows[n].key]), "unresolved_group")
        for part in split:
            result.append(_Part(part.rows, part.item, part.members, part.stages, len(split) > 1))
    _need(len(result) <= 128, "range_too_large")
    return result


def _relation(i, item, part, linked):
    """0 incompatible, 1 possible, 2 declared. Never infer a stage from damage counts."""
    if (part.item is not None or i in linked) and part.item != i:
        return 0
    if (item["actor"], item["op"]) != (part.first.actor, part.first.op):
        return 0
    if "variant" in item:
        # Tap and hold are the two mutually exclusive action forms in the
        # catalogue. A build label, default, or a spelling difference is not.
        if any({r.variant, item["variant"]} == {"tap", "hold"} for r in part.rows):
            return 0
        if any(r.variant != item["variant"] for r in part.rows):
            return 1
    if "stages" in item:
        # An explicit variant such as 3A is a declaration, never observed stages.
        label = re.fullmatch(r"([1-9][0-9]?)A", part.first.variant) if len(part.rows) == 1 else None
        declared = int(label[1]) if label and not part.shared else None
        if part.stages and declared and declared != part.stages:
            return 1
        count = part.stages or declared
        if count is None:
            return 1
        if count != item["stages"]:
            return 0
    return 2


def _align(edges, weights, minimum):
    """All optimal-path edges, including skips, in O(items * local actions)."""
    n, m = len(edges), len(edges[0])
    p = [[0]*(m+1) for _ in range(n+1)]
    q = [[0]*(m+1) for _ in range(n+1)]
    for i in range(n):
        check_execution_cancelled()
        for j in range(m):
            v = p[i][j]+weights[i] if edges[i][j] >= minimum else 0
            p[i+1][j+1] = max(p[i][j+1], p[i+1][j], v)
    for i in reversed(range(n)):
        check_execution_cancelled()
        for j in reversed(range(m)):
            v = q[i+1][j+1]+weights[i] if edges[i][j] >= minimum else 0
            q[i][j] = max(q[i+1][j], q[i][j+1], v)
    best = p[n][m]
    candidates, fixed = [], {}
    for i in range(n):
        choices = [j for j in range(m) if edges[i][j] >= minimum and
                   p[i][j]+weights[i]+q[i+1][j+1] == best]
        candidates.append(choices)
        if len(choices) == 1 and not any(p[i][j]+q[i+1][j] == best for j in range(m+1)):
            fixed[i] = choices[0]
    return candidates, fixed


def _timing(index, item, prev, current, data):
    """The comparison is against the chosen members, never a guessed cancel window."""
    previous = prev.first
    row = current.first
    data.update(previous_index=previous.pos)
    if current.shared:
        return "unknown", "unresolved_group"
    observed = index.result is not None
    if observed or "after" in item:
        index.load()
    if observed and any(r.key not in index.started for r in (*prev.rows, row)):
        return "unknown", "start_unverified"
    if "after" in item:
        _need(not any(r.key in index.invalid for r in prev.rows), "unresolved_member")
        members = prev.members or tuple(index.members[previous.key])
        _need(members, "no_members")
        targets = {m.target for m in members}
        _need(len(targets) == 1 and (None not in targets or not (
            index.model.get("target_scene") or index.model.get("elemental_model"))), "target_unknown")
        if any(m.missed for m in members):
            return "unknown", "declared_miss"
        if observed and any(m not in index.observed for m in members):
            return "unknown", "hit_unverified"
        end = max(m.time for m in members)
        tail = [m for m in members if m.time == end]
        _need(len(tail) == 1 or None not in {m.order for m in tail}
              and len({m.order for m in tail}) == len(tail), "order_unknown")
        last = max(tail, key=lambda m: m.order or 0)
        # An implicitly selected late follow-up is not evidence for a cancel.
        if not prev.members:
            stop = _time(index.actions[previous.key].get("occupation_end"))
            _need(stop is None or last.time <= stop, "unresolved_member")
        t, order = last.time, last.order
        data.update(pointer=last.pointer, occurrence=last.occurrence, target_id=last.target,
                    hit_index=index.observed.get(last), member_count=len(members))
    else:
        _need(not prev.shared, "unresolved_group")
        t, order = previous.time, previous.order
        data.update(gap_us=item["gap_us"])
    data.update(prior_us=t, current_us=row.time, prior_order=order, current_order=row.order)
    if "after" in item:
        ok = _precedes(t, order, row.time, row.order)
        _need(ok is not None, "order_unknown")
        reason = "after_checked" if ok else "order_conflict"
    else:
        reason = "gap_checked" if row.time-t == item["gap_us"] else "gap_conflict"
    return ("observed" if observed else "declared"), reason



def _concession(scope, active, index, current_scope):
    c = scope["concession"]
    rows = [active.get(k) for k in c["finding_ids"]]
    if not c["disclosed"] or not all(rows) or not scope_verified(current_scope):
        return False
    if index.signature is None:
        index.signature = fingerprint(input_view(index.plan))
    # Both an issue with an input location, and a separately recorded comparison.
    types = set()
    for r in rows:
        basis = r.get("basis") or {}
        deps = basis.get("dependencies") or []
        if (basis.get("input_fingerprint") != index.signature or basis.get("scope") != current_scope
                or not deps or any(d.get("state") != "resolved" for d in deps)):
            return False
        types.add(r["type"])
    return "issue" in types and bool(types & {"decision", "observation"})


def _compare(index, scope, base, active, current_scope):
    items, bounds = scope["items"], scope.get("between", {})
    left = index.position(bounds["left"], bounds["space"]) if "left" in bounds else -1
    end = len(index.rows)
    right = index.position(bounds["right"], bounds["space"]) if "right" in bounds else end
    _need(left < right, "binding_changed")
    _need(right-left-1 <= 128, "range_too_large")
    _need(all(index.team.get(it["actor"]) for it in items), "unresolved_actor")
    # List position does not decide a tie, even at an interval boundary.
    for j in range(max(0, left), min(right, end-1)):
        a, b = index.rows[j:j+2]
        _need(_precedes(a.time, a.order, b.time, b.order), "order_unknown")
    parts = _partition(index, scope, left, right)
    linked = {link["item"] for link in scope.get("links", [])}
    edges = [[_relation(i, it, p, linked) for p in parts] for i, it in enumerate(items)]
    weights = [int(not it.get("optional")) for it in items]
    choices, possible = _align(edges, weights, 1)
    _, certain = _align(edges, weights, 2)
    fixed = {i: parts[j] for i, j in possible.items() if j == certain.get(i)}

    def endpoints(i):
        before = next((fixed[x].rows[-1].pos for x in reversed(range(i)) if x in fixed),
                      index.rows[left].pos if left >= 0 else None)
        after = next((fixed[x].first.pos for x in range(i+1, len(items)) if x in fixed),
                     index.rows[right].pos if right < end else None)
        return {"left_index": before, "right_index": after}

    def compare(i, item, data):
        if "minimum" in item:
            low, high = edges[i].count(2), sum(bool(x) for x in edges[i])
            data.update(minimum=item["minimum"], lower=low, upper=high, **endpoints(i))
            if low >= item["minimum"]:
                return "declared", "minimum_met"
            if left < 0 or right == end:
                return "unknown", "pending"
            if high < item["minimum"]:
                return "declared", "missing_declaration"
            return "unknown", "possible_match"
        if i not in fixed:
            if i and not item.get("optional") and not items[i-1].get("optional"):
                earlier, later = edges[i-1:i+1]
                if all(e.count(2) == 1 and not e.count(1) for e in (earlier, later)):
                    a, b = parts[earlier.index(2)].first, parts[later.index(2)].first
                    if _precedes(a.time, a.order, b.time, b.order) is False:
                        data.update(previous_index=a.pos, action_index=b.pos, prior_us=a.time, current_us=b.time,
                                    prior_order=a.order, current_order=b.order)
                        return "declared", "sequence_conflict"
            data.update(endpoints(i))
            hits = choices[i]
            if item.get("optional"):
                return "declared", "optional"
            if len(hits) > 1:
                data.update(candidate_indices=[parts[j].first.pos for j in hits[:2]], alternatives=len(hits))
                return "unknown", "ambiguous_binding"
            if hits or any(edges[i]):
                return "unknown", "possible_match"
            if None in (data["left_index"], data["right_index"]):
                return "unknown", "pending"
            if data["left_index"] == data["right_index"]:
                return "unknown", "possible_match"
            return "declared", "missing_declaration"
        part = fixed[i]
        data.update(action_index=part.first.pos)
        if len(part.rows) > 1:
            data.update(end_index=part.rows[-1].pos)
        if part.members:
            data.update(first_pointer=part.members[0].pointer, selected_count=len(part.members))
        if "after" in item or "gap_us" in item:
            if i-1 not in fixed:
                return "unknown", "prior_unknown"
            return _timing(index, item, fixed[i-1], part, data)
        return "declared", "matched"

    rows = []
    for i, item in enumerate(items):
        facts = dict(base, item=i, actor=item["actor"], op=item["op"], stages=item.get("stages"))
        try:
            state, reason = compare(i, item, facts)
        except _Unknown as e:
            state, reason = "unknown", str(e)
        c = scope.get("concession")
        if c and c["item"] == i and reason == "missing_declaration":
            if _concession(scope, active, index, current_scope):
                reason = "limited_scope"
            else:
                state, reason = "unknown", "concession_unverified"
        rows.append((state, dict(facts, reason=reason)))
    if scope.get("exact") and len(fixed) == sum(weights):
        covered = {j for a in choices for j in a}
        for j, p in enumerate(parts):
            if j not in covered and p.first.op not in _IGNORED:
                rows.append(("declared", dict(base, reason="extra_declaration", op=p.first.op, actor=p.first.actor,
                                              action_index=p.first.pos, left_index=index.rows[left].pos,
                                              right_index=index.rows[right].pos)))
                break
    return rows


class _Read:
    """Single snapshot shared across selected notes. Superseded notes are not revived."""

    def __init__(self, plan, result, notes, scope):
        self.plan, self.result, self.scope = plan, result, scope
        self.index = None
        replaced = {k for note in notes for k in note.get("supersedes", [])}
        self.active = {r["id"]: r for r in notes if r["id"] not in replaced}
        self.records = [r for r in self.active.values() if r.get("type") == "requirement"
                        and _id(r["id"]) and isinstance(r.get("expectation"), dict)
                        and "action_scope" in r["expectation"]]

    def rows(self, record):
        check_execution_cancelled()
        base = {"requirement_id": record["id"]}
        try:
            scope = record["expectation"]["action_scope"]
            _need(isinstance(scope, dict))
            base.update(_sources(scope))
            _check(scope)
            saved = (record.get("basis") or {}).get("scope")
            if saved is not None or self.scope is not None:
                _need(scope_verified(saved) and scope_verified(self.scope), "scope_unknown")
                _need(saved == self.scope, "binding_changed")
            if self.index is None:
                self.index = _Index(self.plan, self.result)
            self.index.dependencies(record, scope)
            return _compare(self.index, scope, base, self.active, self.scope)
        except _Unknown as e:
            reason = str(e)
        except (KeyError, AttributeError, IndexError, ValueError, TypeError):
            reason = "unsupported_scope"
        return [("unknown", dict(base, reason=reason))]


def _priority(row):
    state, data = row
    reason = data["reason"]
    if reason in _REASONS:
        return _REASONS.index(reason)
    return len(_REASONS) + int(state != "unknown")


def requirement_candidate(plan, notes, calculated=None, scope=None):
    """No lookup or fallback. The caller owns checkout, calculation and response identity."""
    if not plan or not notes:
        return None
    read = _Read(plan, calculated["result"] if calculated else None, notes, scope)
    if not read.records or len(read.records) > 8:
        return None
    _, data = min((r for record in read.records for r in read.rows(record)), key=_priority)
    reason = data["reason"]
    if reason not in _PRIORITY:
        return None
    facts = {k: v for k, v in data.items() if k != "reason" and v is not None}
    return {"state": _PRIORITY[reason], "reason": reason, "facts": facts}


def _probe_selection(spec):
    """The host has already resolved one unmodified source turn. No record IDs or cursors."""
    try:
        _need(_keys(spec, ("v", "through", "sources", "between", "items")))
        _sources(spec)
        _check(spec)
        bounds = spec["between"]
        _need(len(spec["sources"]) == 1 and "columns" not in spec["sources"][0]
              and "left" in bounds and "right" in bounds and bounds["left"] != bounds["right"]
              and len(spec["items"]) <= 8)
        relations = [i for i, item in enumerate(spec["items"])
                     if item.keys() & {"after", "gap_us", "minimum"}]
        _need(len(relations) == 1)
        return relations[0]
    except _Unknown as exc:
        raise WorkerError("invalid_diagnostic_query", "短查只选一段原文和两个不同的动作边界，"
                          "最多 8 项。仅指定一次末击先后、起手间隔或单项最低次数。") from exc


def _project_probe(plan, result, spec, page, scope):
    from genshin_app.task_evidence import prepare_record

    selected = _probe_selection(spec)
    # Keep this interpretation separate from all notes, including supersession,
    # concessions and task persistence. Only the selected relation is returned.
    record = prepare_record({"type": "requirement", "id": "probe", "expectation": {"action_scope": spec}},
                            plan, scope=scope)
    rows = _Read(plan, result, [record], scope).rows(record)
    state, facts = rows[selected] if len(rows) > 1 else rows[0]
    tested = facts["reason"] in ("after_checked", "order_conflict", "gap_checked", "gap_conflict",
                                 "minimum_met") or ("minimum" in facts and facts["reason"] == "missing_declaration")
    page.update(checked=len(rows), probe=spec)
    page.add("probe", state, {"evidence_type": "tested" if tested else "insufficient",
                              **{k: v for k, v in facts.items() if k != "requirement_id"}})


def _project(plan, result, query, page, notes, scope):
    if "probe" in query:
        return _project_probe(plan, result, query["probe"], page, scope)
    read = _Read(plan, result, notes, scope)
    records = read.records
    if "requirement_id" in query:
        record = next((r for r in records if r["id"] == query["requirement_id"]), None)
        if not record:
            page["reason"] = "no_match"
            return
        rows = read.rows(record)
        page["checked"] = len(rows)
        for state, facts in rows:
            page.add("requirement", state, facts)
        return
    if not records:
        page["reason"] = "no_requirements"
        return
    page.matched = page.offset
    for record in records[page.offset:page.offset+page.limit]:
        rows = read.rows(record)
        state, facts = min(rows, key=_priority)
        page.add("requirement", state, dict(facts, other_items=len(rows)-1))
        page["checked"] += 1
    page.matched = len(records)


def inspect_requirements(jobs, owner, draft, run, query):
    from .mechanism_evidence import _current_input, _Page, _saved

    if "probe" in query:
        fields(query, ("view", "topic", "probe"))
        _probe_selection(query["probe"])
    else:
        fields(query, ("view", "topic"), ("requirement_id", "offset", "limit"))
    if "requirement_id" in query:
        identifier(query["requirement_id"])
    page = _Page(query, run is not None)
    plan = draft.get("plan")
    if not plan:
        raise WorkerError("candidate_empty", "请先建立候选。")
    if plan.get("kind") != "genshin-plan" and (run is not None or plan.get("kind") != "genshin-whiteboard"):
        raise WorkerError("native_plan_required", "白板仅支持核对动作声明，请省略 run_id。")
    raw = input_bytes(plan)
    if digest(raw) != draft["input_sha256"]:
        raise WorkerError("candidate_changed", "候选输入与登记摘要不一致，请刷新。")
    check_execution_cancelled()
    with jobs.connection() as db:
        revision, notes = task_records.load(db, owner, draft["revision"])
    source = {"source": page["basis"], "revision": draft["revision"], "input_sha256": draft["input_sha256"],
              "task_revision": revision}
    scope = (evidence_scope(database_snapshot(jobs.database), database_path=jobs.database)
             if notes and jobs.database else None)
    if run is None:
        _project(plan, None, query, page, notes, scope)
        _current_input(jobs, owner, draft, raw)
    else:
        def inspect(current, result, selection, output):
            _project(current, result, selection, output, notes, scope)
        _saved(jobs, owner, draft, raw, run, query, page, source, inspector=inspect)
    with jobs.connection() as db:
        db.execute("BEGIN")
        if not task_records.current(db, jobs, owner, source):
            raise WorkerError("progress_changed", "输入或任务备注已更新，请从第一页重读。")
    if scope is not None and run is None:
        try:
            same = file_stamp(jobs.database) == jobs.database_stamp
        except OSError:
            same = False
        if not same:
            raise WorkerError("database_changed", "资料库已发生变化，请重新连接。", retry="rebind")
    check_execution_cancelled()
    return page.finish(), source
