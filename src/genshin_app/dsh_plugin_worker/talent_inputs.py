"""Resolve opt-in, one-based skill parameters before constructing native hits.

The caller chooses the skill and component. A static table cannot tell us
which hit to model, how many times to repeat it or how to combine factors.
"""
from __future__ import annotations

import math
import re
from copy import deepcopy

from genshin_db.queries import NotFoundError, get_skill
from genshin_db.validation import QueryValidationError

from .fill_events import direct_shape
from .protocol import WorkerError, fields, integer
from .talent_review import _selections, talent_review


def _fail(path, message):
    raise WorkerError("invalid_fill", message, details={"path": path, "writes": False})


def _multiplier_fields(spec):
    for collection, keys in (("attacks", ("prototype_hit",)),
                             ("special_reaction_events", ("ability_profile", "parameters"))):
        entries = spec.get(collection)
        if not isinstance(entries, list):
            continue
        for i, component in enumerate(entries):
            for k in keys:
                component = component.get(k) if isinstance(component, dict) else None
            if not isinstance(component, dict):
                continue
            if "multiplier" in component:
                yield component, f"/{collection}/{i}/{'/'.join(keys)}/multiplier"


def _locations(spec, *, numbers=False):
    for component, ptr in _multiplier_fields(spec):
        multiplier = component["multiplier"]
        if ((numbers and type(multiplier) in (int, float) and multiplier > 0 and math.isfinite(multiplier))
                or (not numbers and isinstance(multiplier, dict))):
            yield component, ptr


def _check_shape(spec, path):
    source = spec.get("talent_source")
    nested = isinstance(source, dict) and "effective_level" in source
    strings = [path + ptr for obj, ptr in _multiplier_fields(spec) if isinstance(obj["multiplier"], str)]
    if nested or strings:
        advice = []
        errors = []
        if nested:
            errors.append(path + "/talent_source/effective_level")
            advice.append("effective_level 与 talent_source 同级。若动作已有等级，先核实一致性。")
        if strings:
            errors.extend(strings[:6])
            advice.append('multiplier 不能用字符串。查表按实际编号填 JSON 对象，如 {"param":1}，'
                          '同一动作须提供 talent_source。手填用数值并明确 effective_level。')
        raise WorkerError("invalid_fill", "".join(advice), details={
            "path": errors[0], "writes": False, "misplaced": errors, "string_multipliers": len(strings),
            **({"level_path": path + "/effective_level"} if nested else {})})
    direct = spec.get("special_reaction_events")
    if isinstance(direct, list):
        for index, row in enumerate(direct):
            direct_shape(row, f"{path}/special_reaction_events/{index}")


def _percentages(table, *, full_labels=False):
    """Only labelled percentage parameters are eligible even for a numeric comparison."""
    values = table["param_list"]
    labels = {}
    for item in table.get("parameter_references", {}).get("items", []):
        if not isinstance(item.get("text"), str):
            continue
        for ref in item.get("references", []):
            idx = ref.get("index")
            if type(idx) is not int or not 0 <= idx < len(values):
                continue
            value = values[idx]
            if (type(value) in (int, float) and math.isfinite(value) and value > 0
                    and ref.get("raw_value") == value and re.fullmatch(r"(?:F[0-6])?P", ref.get("format") or "")):
                labels.setdefault(idx+1, item["text"] if full_labels else item["text"][:128])
    return labels


class TalentInputs:
    """Short-lived view of the current session, never a cache across revisions."""

    def __init__(self, plan, jobs):
        self.jobs = jobs
        self.plan = plan
        self.tables = {}
        self.bindings = []
        self.levels = None

    def _table(self, actor, slot, expected, path, manual_level, ranks):
        if self.jobs is None or not self.jobs.database:
            _fail(path, "缺少当前计算组件的数据库，不能代填倍率。")
        if self.levels is None:
            self.levels = talent_review(self.plan, self.jobs) or {}
        facts = [row for row in self.levels.get("items", [])
                 if row["actor"] == actor and row["slot"] == slot]
        selections = [s for who, s in _selections(self.plan) if who == actor and s["slot"] == slot]
        if len(facts) != 1 or len(selections) != 1:
            _fail(path, "该角色的天赋等级尚未确认。请查原文后显式给出 effective_level 与数值。")
        fact, = facts
        if ranks is not None:
            # The explicit level is the caller's choice. Only use the pending
            # projection to check the caller's stated source, never as a default.
            if (fact["status"] != "pending" or type(manual_level) is not int or not 1 <= manual_level <= 20
                    or fact.get("candidate_level") != manual_level or not isinstance(ranks, list)
                    or not 1 <= len(ranks) <= 6 or any(type(r) is not int or not 1 <= r <= 6 for r in ranks)
                    or ranks != fact.get("level_ranks")):
                _fail(path, "核对后的 effective_level、checked_ranks 须与当前待核的候选等级、命座编号一致。"
                      "外部加级或口径不同时仍可直接填数。")
            level = manual_level
        elif fact["status"] == "ready":
            level = fact["table_level"]
        else:
            _fail(path, "该角色的天赋等级尚未确认。请对照命座原文后填写 effective_level 与 checked_ranks，或显式填数。")
        skill = fact.get("skill_id")
        if skill != expected:
            _fail(path + "/skill_id", "技能编号与角色、形态或天赋槽不符，请查 talent_review。")
        key = actor, slot, expected, level
        if key in self.tables:
            return self.tables[key]
        cid, line = selections[0]["character_id"], selections[0]["version_line"]
        try:
            rows = get_skill(self.jobs.database, skill, line, cid, levels=[level])["items"]
        except (NotFoundError, QueryValidationError):
            _fail(path, "当前资料缺少对应技能表，请查证后另行填写。")
        if len(rows) != 1 or (rows[0].get("character_id"), rows[0].get("id"), rows[0].get("version_line")) != (
                cid, skill, line):
            _fail(path, "当前角色的技能表不唯一。")
        table = rows[0].get("params", {}).get(str(level))
        if not isinstance(table, dict) or not isinstance(table.get("param_list"), list):
            _fail(path, "没有该等级的参数表。")
        self.tables[key] = level, table
        return level, table

    def resolve(self, spec, actors, path, *, full_labels=False):
        _check_shape(spec, path)
        if "talent_source" not in spec:
            if next(_locations(spec), None):
                _fail(path, "引用参数时请在同一项 actions[] 里提供 talent_source={slot,skill_id}。")
            return spec
        source = spec["talent_source"]
        fields(source, ("slot", "skill_id"), ("checked_ranks",))
        ranks = source.get("checked_ranks")
        if "checked_ranks" in source and ranks is None:
            _fail(path + "/talent_source/checked_ranks", "待核等级请明确给出已对照的命座编号数组。")
        slot, skill = source["slot"], integer(source["skill_id"], 1, 2**31 - 1)
        if len(actors) != 1 or slot not in ("normal", "skill", "burst"):
            _fail(path, "每个 talent_source 只对应一个角色。slot 使用 normal、skill 或 burst。")
        actor, = actors
        level, table = self._table(actor, slot, skill, path + "/talent_source", spec.get("effective_level"), ranks)
        if "effective_level" in spec and integer(spec["effective_level"], 1, 20) != level:
            _fail(path + "/effective_level", "等级与所选静态来源不同。外部加级请去掉 talent_source 并明确填写等级和倍率。")
        out = deepcopy(spec)
        # Collect manual values before resolving any references. Never use
        # equality with a number to choose the meaning or ordinal of a hit.
        manual = [(obj["multiplier"], ptr) for obj, ptr in _locations(spec, numbers=True)]
        out.pop("talent_source")
        out["effective_level"] = level
        values, used = table["param_list"], {}
        labels = _percentages(table, full_labels=full_labels)
        for obj, pointer in _locations(out):
            ref = obj["multiplier"]
            fields(ref, ("param",))
            index = ref["param"]
            if type(index) is not int or not 1 <= index <= len(values):
                _fail(path + pointer, "param 从 1 开始，与技能原文的 param 编号一致。")
            value = values[index - 1]
            if index not in labels:
                _fail(path + pointer, "该级说明未标出正的百分比参数。请核对伤害段，其他形式可显式填数。")
            obj["multiplier"] = value
            used[index] = {"param": index, "value": value, "description": labels[index]}
        if not used and not (manual and "effective_level" in spec):
            _fail(path, "请至少选择一项 multiplier={param:编号}。只填手工倍率时请同时声明 effective_level。")
        comparison = {}
        if manual:
            samples = []
            for number, ptr in manual[:8]:
                nearby = [n for n in labels if math.isclose(number, values[n-1], rel_tol=0, abs_tol=0.0000005)]
                samples.append({"path": path+ptr, "value": number, "nearby_params": nearby[:6],
                                "more": len(nearby) > 6})
            comparison = {"manual": {"count": len(manual), "samples": samples, "assigned_by_table": False,
                                      "omitted": max(0, len(manual)-8)}}
        self.bindings.append({"path": path, "actor": actor, "skill_id": skill, "slot": slot,
                              **comparison,
                              **({"level_basis": "author_declared", "projection": "pending",
                                  "checked_ranks": list(ranks)} if ranks is not None else {}),
                              "table_level": level, "parameters": list(used.values())})
        return out

    def summary(self):
        if not self.bindings:
            return {}
        return {"talent_inputs": {"templates": len(self.bindings), "items": self.bindings[:12],
                                  "omitted": max(0, len(self.bindings) - 12),
                                  "scope": "parameters 按原文编号取值。manual 保留手填数值。nearby_params 仅比较与百分比"
                                           "表项的差值是否在 0.0000005 以内。仍需核实伤害分项、次数、系数和条件。"}}
