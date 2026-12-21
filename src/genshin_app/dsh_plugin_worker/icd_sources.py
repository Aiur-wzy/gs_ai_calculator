"""Materialize only explicitly selected attack rules, never infer an attack binding."""
from __future__ import annotations

import re
from collections import defaultdict
from copy import deepcopy

from genshin_app.equipment.files import fingerprint, json_bytes
from genshin_db.runtime_action_resource import ELEMENT_NAMES
from genshin_engine.elemental import validate_elemental_model

from .attack_references import resolve_attacks
from .hit_groups import _index, _rows
from .protocol import WorkerError, fields, identifier, integer


def _fail(message, **details):
    raise WorkerError("icd_source_invalid", message, details={"writes": False, **details})


def _references(request):
    elemental = request.get("elemental_model")
    if isinstance(elemental, dict) and isinstance(elemental.get("profiles"), list):
        yield from elemental["profiles"]
    actions = request.get("actions")
    if isinstance(actions, list):
        for action in actions:
            if isinstance(action, dict) and isinstance(action.get("attacks"), list):
                for attack in action["attacks"]:
                    if isinstance(attack, dict):
                        yield attack.get("application_profile")


def _selection(plan, actor):
    gear = plan.get("equipment_inputs", {}).get(actor) or {}
    ref = gear.get("character_ref") or {}
    rank = (gear.get("progression") or {}).get("constellation")
    if (type(ref.get("db_character_id")) is not int or type(rank) is not int
            or ref.get("version_line") not in ("release", "beta")):
        _fail("请先核实角色键、数据库身份、资料线和命座。也可另行手填附着假设。")
    return {"character_id": ref["db_character_id"], "constellation": integer(rank, 0, 6),
            "version_line": ref["version_line"]}


class IcdSources:
    """One request and one database read scope. Cache only within this edit."""

    def __init__(self, plan, request, db):
        self.bindings = {}
        self.owners = {}
        self.rows = {}
        specs = []
        if "icd_sources" in request:
            fields(request, ("source", "icd_sources"), ("expected_input_fingerprint",))
            specs = request["icd_sources"]
            if not isinstance(specs, list) or not 1 <= len(specs) <= 24:
                _fail("整份档案修订须单独提交，每次 1 至 24 项。")
            for spec in specs:
                fields(spec, ("character", "profile_id", "profile_digest", "icd_ref", "counter_tag"))
        else:
            for row in _references(request):
                icd = row.get("icd") if isinstance(row, dict) else None
                if isinstance(icd, dict) and icd.get("kind") == "from_attack":
                    fields(icd, ("kind", "character", "icd_ref", "counter_tag"))
                    specs.append(icd)
        if not specs:
            return
        indices = defaultdict(set)
        for spec in specs:
            ref = identifier(spec["icd_ref"])
            if not re.fullmatch(r"[0-9]{1,5}\.[a-f0-9]{24}", ref) or not identifier(spec["counter_tag"]).strip():
                _fail("从 attack_origins 复制完整 icd_ref，另给实际共享计数标签 counter_tag。")
            indices[identifier(spec["character"])].add(int(ref.split(".")[0]))
        if len(indices) > 4 or sum(map(len, indices.values())) > 24:
            _fail("请分批选择来源，每次至多 4 名角色、24 个攻击节点组。")
        for actor, positions in indices.items():
            self.rows[actor] = resolve_attacks(db, _selection(plan, actor), positions)
        if "icd_sources" in request:
            profiles = _index((plan.get("mechanics_model") or {}).get("elemental_model") or {}, "profiles")
            for spec in specs:
                pid = identifier(spec["profile_id"])
                profile = profiles.get(pid)
                if not profile or pid in self.owners or fingerprint(profile) != spec["profile_digest"]:
                    _fail("所选档案不存在、已变化或重复，请重读 icd_groups。")
                self._bind(profile, spec, request["source"])

    def apply(self, profile, source, actor=None):
        icd = profile.get("icd") if isinstance(profile, dict) else None
        if not isinstance(icd, dict) or icd.get("kind") != "from_attack":
            return
        if actor is not None and actor != icd["character"]:
            _fail("攻击角色与附着来源角色不同。")
        self._bind(profile, icd, source)

    def _bind(self, profile, spec, source):
        actor, ref = spec["character"], spec["icd_ref"]
        item = self.rows.get(actor, {}).get(ref)
        if not item:
            _fail("当前角色、命座或快照无此可用规则，请重查 attack_origins。")
        if profile.get("application") != "apply" or ELEMENT_NAMES[item["element"]] != profile.get("element"):
            _fail("只可选择同元素且 application=apply 的档案。先核对实际攻击分支。")
        pid = identifier(profile.get("id"))
        rule = {"kind": "sequence", "counter_tag": spec["counter_tag"], "rule_group": item["group"],
                "sequence": deepcopy(item["sequence"]), "reset_seconds": item["reset_seconds"]}
        if profile.get("icd") == rule:
            _fail("该档案已有相同计数和规则，无需替换。")
        note = f"{source} [attack_origins {actor} {ref} {item['rule_fingerprint']}]"
        prior = profile.get("source")
        if isinstance(prior, str) and prior and prior != source:
            note += f" 原档案说明（冷却以本次修订为准）{prior}"
        profile.update(icd=rule, status="assumed", source=note)
        self.owners[pid] = actor
        key = actor, ref, spec["counter_tag"]
        row = self.bindings.setdefault(key, {"character": actor, "icd_ref": ref, "icd": rule,
                                             "origin_tag": item["tag"], "first_profile": pid, "profiles": 0})
        row["profiles"] += 1

    def verify(self, plan, document):
        if not self.owners:
            return {}
        rotation, model = plan["rotation_model"], plan["mechanics_model"]
        actions = _index(rotation, "actions", "ability_id")
        abilities = _index(rotation, "abilities", "character")
        hits = _index(plan["manual_template"], "hits")
        references = 0
        for kind, field in (("hit_events", "hit_id"), ("hit_patterns", "prototype_hit_id"),
                            ("application_events", None)):
            for event in _rows(model, kind):
                application = event.get("application")
                if (not isinstance(application, dict) or not isinstance(application.get("profile_id"), str)
                        or application["profile_id"] not in self.owners):
                    continue
                actor = self.owners[application["profile_id"]]
                action = actions.get(identifier(event.get("action_id")), {})
                if (abilities.get(action.get("ability_id"), {}).get("character") != actor
                        or (field and hits.get(identifier(event.get(field)), {}).get("character") != actor)):
                    _fail("档案被其他角色共用或存在无法归属的引用。核对 icd_groups，部分命中改用 icd_splits。")
                references += 1
        old = (document.get("mechanics_model") or {}).get("elemental_model")
        known = {json_bytes(e) for e in validate_elemental_model(old)} if old else set()
        issues = [e for e in validate_elemental_model(model["elemental_model"]) if json_bytes(e) not in known]
        if issues:
            _fail("选择后的附着规则未通过引擎校验，请核对共享规则组和目标。", issues=[
                {k: str(e[k])[:256] for k in ("code", "path", "message") if k in e} for e in issues[:3]])
        return {"icd_sources": {"profiles": len(self.owners), "referencing_records": references,
                                "groups": list(self.bindings.values())[:8], "group_count": len(self.bindings),
                                "attack_binding": "not_verified"}}
