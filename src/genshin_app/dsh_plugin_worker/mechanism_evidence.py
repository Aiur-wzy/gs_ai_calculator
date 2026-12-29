"""Explicit, read-only mechanism diagnostics on one verified candidate snapshot."""

from __future__ import annotations

import json
from collections import Counter

from genshin_engine.execution_control import check_execution_cancelled

from .action_evidence import _id, action_evidence, hit_action
from .damage_review import _obj, damage_examples, route_entries
from .decisive_income import decisive_income
from .factor_review import _short, _valid
from .jobs import digest, file_stamp, input_bytes
from .protocol import WorkerError, fields, identifier, integer


class _Page(dict):
    """Retain just the requested slice. The offset is relative to the exact filter."""

    def __init__(self, query, saved):
        super().__init__(
            view="evidence",
            topic=query["topic"],
            acceptance_effect="none",
            checked=0,
            basis="saved_calculation" if saved else "current_input",
            items=[],
        )
        self.offset = integer(query.get("offset", 0), 0, 2**53 - 1)
        self.limit = integer(query.get("limit", 4), 1, 8)
        self.matched = 0

    def add(self, kind, state, facts):
        if state == "unknown":
            self.setdefault("first_unknown_offset", self.matched)
            self["unknown_items"] = self.get("unknown_items", 0) + 1
        if facts.get("reason") == "no_direct_binding":
            self.setdefault("first_unbound_offset", self.matched)
            self["unbound_actions"] = self.get("unbound_actions", 0) + 1
        if self.offset <= self.matched < self.offset + self.limit:
            self["items"].append(
                {"kind": kind, "state": state, "facts": {k: v for k, v in facts.items() if v is not None}}
            )
        self.matched += 1

    def finish(self):
        if not self["items"]:
            self.setdefault("reason", "page_end" if self.matched else "no_match" if self["checked"] else "no_objects")
        remaining = max(0, self.matched - self.offset - self.limit)
        if remaining:
            self.update(omitted=remaining, next_offset=self.offset + self.limit)
        return dict(self)


def _damage_input(plan, query, page):
    model = _obj(plan.get("mechanics_model"))
    groups, first = Counter(), {}
    for route, pointer, source in route_entries(plan):
        page["checked"] += 1
        if page["checked"] % 256 == 0:
            check_execution_cancelled()
        if route[2] == "dynamic":
            binding = _obj(_obj(source.get("ability_profile")).get("ability_binding"))
            actor = _id(binding.get("character_id"))
        else:
            actor = _id(source.get("character"))
        if "actor" in query and query["actor"] != actor:
            continue
        group = actor, route
        first.setdefault(group, pointer)
        groups[group] += 1
    for (actor, route), n in groups.items():
        system, reaction, mode, factor, layers, base = route
        page.add(
            "damage_route",
            "unknown" if mode == "unresolved" else "declared",
            {
                "character": actor,
                "system": system,
                "reaction": reaction,
                "mode": mode,
                "base": base,
                "factor": factor,
                "layers": layers,
                "declarations": n,
                "first": first[actor, route],
                "elemental_model": bool(model.get("elemental_model")),
                "special_model": bool(model.get("special_reaction_model")),
            },
        )


def _damage(plan, result, query, page):
    if result is None:
        return _damage_input(plan, query, page)
    hits = result["hits"]
    page["checked"] = len(hits)
    if "hit_index" in query:
        i = query["hit_index"]
        if i >= len(hits) or "actor" in query and query["actor"] != hits[i].get("character"):
            raise WorkerError("invalid_diagnostic_query", "命中下标超出范围或与角色不符。")
    total = result.get("calculation_totals", result.get("summary", {})).get("total_damage")
    graph = result.get("damage_explanations")
    groups = damage_examples(hits, total, graph)
    if not groups:
        page["reason"] = "no_verified_damage_sample"
        return
    indices = None
    if "hit_index" in query:
        indices = [query["hit_index"]]
    elif "actor" in query:
        indices = [i for i, hit in enumerate(hits) if hit.get("character") == query["actor"]]
        if not indices:
            return
    if indices is not None:
        # Reuse the weighted rows verbatim. A filtered sum never stands for the whole team.
        selected = [hits[i] for i in indices]
        groups = damage_examples(selected, sum(row["expected"] for row in selected), graph)
        if not groups:
            page["reason"] = "no_verified_damage_sample"
            return
    for g in groups["examples"]:
        sample = g["sample"]
        i = sample["hit_index"]
        facts = dict(
            sample,
            hit_index=i if indices is None else indices[i],
            system=g["system"],
            rows=g["rows"],
            amount=g["amount"],
            scope="hit" if "hit_index" in query else "actor" if indices is not None else "team",
            ranges={k: v for k, v in g["ranges"].items() if v["rows"] == g["rows"]},
        )
        page.add("damage_sample", "observed", facts)


def _sample_effects(calculated, run, index, facts):
    # A single pointer uses the same capture logic as a saved hits page.
    # Never substitute its global representative or run an effect trial.
    from .effect_evidence import add_evidence

    item = {"origin": "engine", "json_pointer": f"/result/hits/{index}"}
    sample = {"view": "hits", "items": [item]}
    facts.update(hit_action(calculated["plan"], calculated["result"], index))
    add_evidence(sample, calculated, run, summary=False, max_bytes=2048)
    detail = sample.get("effect_evidence")
    if detail and detail.get("hit_index") == index:
        facts["effect_evidence"] = detail


# Input credits use credit_at. Only the execution log has a normalized t for every event.
_ENERGY_FIELDS = {
    "energy_spawn": (("element", "particle_type", "count_mode"), ("t", "count", "lost_count")),
    "energy_credit": (("spawn_id",), ("credit_at", "count")),
    "energy_direct": ((), ("t",)),
    "energy_spend": (("character",), ("t", "amount", "required")),
}


def _energy(plan, result, query, page):
    if result is None:
        events = _obj(plan.get("rotation_model")).get("events", [])
        if not isinstance(events, list):
            raise WorkerError("invalid_diagnostic_query", "请核对输入事件的数组结构。")
        for i, row in enumerate(events):
            if i % 256 == 0:
                check_execution_cancelled()
            kind = _obj(row).get("type")
            if not isinstance(kind, str) or kind not in _ENERGY_FIELDS:
                continue
            page["checked"] += 1
            # Only filter on an explicitly named character or a declared direct recipient.
            # A particle spawn cannot, by itself, identify its eventual recipients.
            actor = query.get("actor")
            amounts = _obj(row.get("amounts")) if kind == "energy_direct" else {}
            spending_actor = row.get("character") if kind == "energy_spend" else None
            if actor and actor != spending_actor and actor not in amounts:
                continue
            facts = {"event_index": i, "type": kind}
            labels, numbers = _ENERGY_FIELDS[kind]
            for k in ("action_id", "id", *labels):
                if _short(row.get(k)):
                    facts[k] = row[k]
            for k in ("order", *numbers):
                if _valid(row.get(k)):
                    facts[k] = row[k]
            if actor and _valid(amounts.get(actor)):
                facts.update(recipient=actor, declared_amount=amounts[actor])
            page.add("resource_credit", "assumed" if row.get("status") == "assumed" else "declared", facts)
        return

    def collect(row):
        check_execution_cancelled()
        if "actor" in query and row["character"] != query["actor"]:
            return
        facts = {k: v for k, v in row.items() if k != "basis"}
        facts.update(method="passed_action_start_single_omission", source_basis=row["basis"])
        page.add("resource_credit", "observed", facts)

    log = _obj(result.get("rotation_check")).get("event_log")
    ledger = decisive_income(plan, log, collect=collect, include_spawn_index=True)
    if not ledger:
        page["reason"] = "no_ledger"
        return
    page.update(checked=ledger["checked_actions"], unverified=ledger["unverified"])
    if not ledger["decisive_pairs"]:
        page["reason"] = (
            "partial_ledger"
            if ledger["unverified"]
            else "no_single_omission"
            if ledger["checked_actions"]
            else "no_verified_start"
        )


_INSPECTORS = {"actions": action_evidence, "damage": _damage, "energy": _energy}


def _current_input(jobs, owner, draft, raw, run=None):
    with jobs.connection() as db:
        db.execute("BEGIN")
        params = owner, draft["revision"], draft["input_sha256"]
        if not db.execute(
            "SELECT 1 FROM candidates WHERE owner=? AND revision=? AND sha=? AND input=?", (*params, raw)
        ).fetchone():
            raise WorkerError("candidate_changed", "读取期间输入发生变化，请刷新当前稿。")
        if run is not None:
            latest = jobs.matching_run(db, *params)
            if not latest or latest["state"] != "settled" or latest["id"] != run:
                raise WorkerError("matching_run_required", "请指定本稿当前修订的最新完整运行，历史记录按原编号读取。")
            return latest


def _saved(jobs, owner, draft, raw, run, query, page, source, *, inspector=None):
    from genshin_app.task_evidence_scope import (
        calculation_currency,
        database_snapshot,
        evidence_scope,
    )

    latest = _current_input(jobs, owner, draft, raw, run)
    record = json.loads(latest["result"] or "{}")
    if not jobs.database or record.get("calculation_status") != "complete":
        raise WorkerError("diagnostic_result_unavailable", "未取得完整结果，请按原运行读取诊断。")
    expected = _obj(record.get("receipt")).get("result_fingerprint")
    try:
        key, _, receipt, _, _, _, calculated = jobs.reviewed_calculation(owner, run)
        if not expected or expected != receipt.get("result_fingerprint"):
            raise WorkerError("artifact_changed", "运行与保存件的结果指纹不一致。")
        with jobs.database_read_scope():
            scope = evidence_scope(database_snapshot(jobs.database), database_path=jobs.database)
            if calculation_currency(calculated, draft["plan"], scope, trusted_result=True) != "current":
                raise WorkerError("matching_run_required", "当前输入、数据库或计算口径已变化，请按原编号核对。")
            if query["topic"] == "impact":
                from .impact_evidence import saved_impact
                saved_impact(jobs, owner, draft, run, scope, calculated, query, page,
                             can_accept=(record.get("qualification") or {}).get("can_accept") is True)
            else:
                (inspector or _INSPECTORS[query["topic"]])(calculated["plan"], calculated["result"], query, page)
            if "hit_index" in query and page["items"]:
                _sample_effects(calculated, run, query["hit_index"], page["items"][0]["facts"])
        path, entry = jobs.artifact(owner, run, "calculated")
        if key != (run, entry["sha256"], file_stamp(path)):
            raise WorkerError("artifact_changed", "读取期间计算文件已改变，请重新核对。")
    except OSError as exc:
        raise WorkerError("artifact_unavailable", "计算记录暂不可读。") from exc
    try:
        same_database = file_stamp(jobs.database) == jobs.database_stamp
    except OSError:
        same_database = False
    if not same_database:
        raise WorkerError("database_changed", "读取期间数据库已变化，请重新连接。", retry="rebind")
    current = _current_input(jobs, owner, draft, raw, run)
    if current["sequence"] != latest["sequence"] or current["result"] != latest["result"]:
        raise WorkerError("progress_changed", "读取期间运行发生变化，请刷新当前稿。")
    source.update(
        run_id=run,
        state="settled",
        calculation_status="complete",
        calculation_currency="current",
        result_fingerprint=expected,
        artifact_sha256=key[1],
        matches_current_revision=True,
    )


def inspect_evidence(jobs, owner, draft, run, query):
    """Never look up a run by default, create a checkpoint, or fall back to a trial."""
    topic = identifier(query.get("topic"))
    if topic == "requirements":
        from .requirement_evidence import inspect_requirements
        return inspect_requirements(jobs, owner, draft, run, query)
    if topic == "impact":
        from .impact_evidence import inspect_impact
        return inspect_impact(jobs, owner, draft, run, query)
    if topic == "sources":
        return _sources(jobs, owner, draft, run, query)
    if topic not in _INSPECTORS:
        raise WorkerError("invalid_diagnostic_query", "请选择 actions、damage 或 energy。")
    extra = {"actions": ("action_id",), "damage": ("hit_index",), "energy": ()}
    fields(query, ("view", "topic"), ("actor", "offset", "limit", *extra[topic]))
    for field in ("actor", "action_id"):
        if field in query:
            identifier(query[field])
    if "hit_index" in query:
        integer(query["hit_index"], 0, 2**53 - 1)
        if run is None:
            raise WorkerError("invalid_diagnostic_query", "实算命中下标需要指定 run_id。")
    page = _Page(query, run is not None)
    check_execution_cancelled()
    plan = draft["plan"]
    if not plan:
        raise WorkerError("candidate_empty", "当前稿尚无可读取的输入。")
    if plan.get("kind") != "genshin-plan":
        raise WorkerError("native_plan_required", "白板请用原有白板检查。该查询仅查看原生输入。")
    raw = input_bytes(plan)
    if digest(raw) != draft["input_sha256"]:
        raise WorkerError("candidate_changed", "候选输入与登记摘要不一致，请刷新。")
    source = {"source": page["basis"], "revision": draft["revision"], "input_sha256": draft["input_sha256"]}
    if run is None:
        _INSPECTORS[topic](plan, None, query, page)
        _current_input(jobs, owner, draft, raw)
    else:
        _saved(jobs, owner, draft, raw, run, query, page, source)
    check_execution_cancelled()
    return page.finish(), source


def _sources(jobs, owner, draft, run, query):
    from .source_evidence import inspect_sources, validate_sources
    validate_sources(query, run)
    page = _Page(query, run is not None)
    plan = draft.get("plan")
    if not plan:
        raise WorkerError("candidate_empty", "请先建立候选。")
    if not jobs.database:
        raise WorkerError("database_required", "请先接入当前稿使用的资料库。")
    if plan.get("kind") != "genshin-plan" and (
            run is not None or "link" in query or query.get("effects", {}).get("mode", "parts") != "parts"):
        raise WorkerError("native_plan_required", "白板仅支持角色选择和原文分项，请省略 link 和 run_id。")
    raw = input_bytes(plan)
    if digest(raw) != draft["input_sha256"]:
        raise WorkerError("candidate_changed", "当前输入与保存记录不符，请刷新。")
    source = {"source": page["basis"], "revision": draft["revision"], "input_sha256": draft["input_sha256"]}
    check_execution_cancelled()
    if run is not None:
        def inspect(current, result, selection, output):
            inspect_sources(jobs, current, result, selection, output)
        _saved(jobs, owner, draft, raw, run, query, page, source, inspector=inspect)
    else:
        with jobs.database_read_scope():
            inspect_sources(jobs, plan, None, query, page)
        try:
            same = file_stamp(jobs.database) == jobs.database_stamp
        except OSError:
            same = False
        if not same:
            raise WorkerError("database_changed", "资料库已发生变化，请重新连接。", retry="rebind")
        _current_input(jobs, owner, draft, raw)
    check_execution_cancelled()
    return page.finish(), source
