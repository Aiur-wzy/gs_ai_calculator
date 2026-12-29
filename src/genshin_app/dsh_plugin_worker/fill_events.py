"""Finite action-local declarations, expanded into existing native input types."""
from __future__ import annotations

import re
from functools import partial

from genshin_app.agent_chat.sessions import MAX_NATIVE
from genshin_app.authoring_fragments import _append, _native_fragment
from genshin_app.equipment.files import fingerprint, json_bytes
from genshin_app.equipment.schema import BUFF, PlanError
from genshin_engine.mechanics_schema import MECHANICS_SCHEMA
from genshin_engine.rotation_port import collect_schema_errors
from genshin_engine.rotation_schema import ROTATION_SCHEMA
from genshin_engine.special_reaction_schema import (
    DIRECT_LUNAR_DAMAGE_PROFILE_SCHEMA,
    DIRECT_STELLAR_DAMAGE_PROFILE_SCHEMA,
)
from genshin_engine.special_reactions import (
    direct_lunar_damage_profile_content_hash,
    direct_stellar_damage_profile_content_hash,
    validate_direct_lunar_damage_profile,
    validate_direct_stellar_damage_profile,
)

from .arrangement import _time
from .protocol import WorkerError, identifier

_MECHANICS = ("special_reaction_events", "application_events")
COLLECTIONS = ("rotation_events", "buffs", *_MECHANICS)
DIRECT_PROFILES = {
    "direct_lunar_damage": (DIRECT_LUNAR_DAMAGE_PROFILE_SCHEMA, direct_lunar_damage_profile_content_hash,
                            validate_direct_lunar_damage_profile),
    "direct_stellar_damage": (DIRECT_STELLAR_DAMAGE_PROFILE_SCHEMA, direct_stellar_damage_profile_content_hash,
                              validate_direct_stellar_damage_profile),
}


def invalid(message, path):
    raise WorkerError("invalid_fill", message, details={"path": path, "writes": False})


micros = partial(_time, invalid=invalid)


def absolute(start, offset, path="offset"):
    return (micros(start, "start") + micros(offset, path)) / 1_000_000


def relative_order(action, offset, delta, path="order"):
    # prepare assigns a distinct action order on each repetition.
    if type(delta) is not int or (offset == 0 and delta <= 0):
        invalid("顺序须为相对动作的整数增量，同一时刻的事件必须排在来源动作之后。", path)
    return action["order"] + delta


def _shape_hint(schema, suffix, error):
    """Only advise from unambiguous paths in the engine's own event schema."""
    cursor = schema
    while suffix:
        part = re.match(r"\.([A-Za-z_][A-Za-z0-9_]*)|\[\d+\]", suffix)
        if not part or not isinstance(cursor, dict) or "oneOf" in cursor:
            return ""
        key = part[1]
        suffix = suffix[part.end():]
        props = cursor.get("properties", {})
        if key and not suffix and error == "unknown_field" and props:
            return "本层可用字段为 " + "、".join(list(props)[:16]) + (" 等。" if len(props) > 16 else "。")
        cursor = props.get(key, {}) if key else cursor.get("items", {})
    options = cursor.get("enum") if isinstance(cursor, dict) else None
    if error == "unsupported" and options and len(options) <= 16 and all(isinstance(s, str) for s in options):
        return "可用值为 " + "、".join(options) + "。"
    return ""


def _validate(row, schema, path):
    issues = []
    collect_schema_errors(row, schema, path, issues)
    if issues:
        for issue in issues[:8]:
            pointer = issue.get("path", "")
            if pointer.startswith(path):
                extra = _shape_hint(schema, pointer[len(path):], issue.get("code"))
                issue["message"] += extra
                if schema is BUFF and pointer[len(path):] in (".scope", ".character", ".target"):
                    issue["message"] += ("人物增益给指定角色用 target 填队内角色 id，scope 填 team。"
                                         "frontline 表示仅限前台。extensions.owner 是提供者。")
        raise PlanError("事件模板不符合原生结构。", "invalid_fill", issues)


def validate_special_model(model):
    _validate(model, MECHANICS_SCHEMA["properties"]["special_reaction_model"], "/special_reaction_model")


def _name(action, local, index, size):
    return action["id"] + "." + local + (f".{index + 1}" if size > 1 else "")


def _reference(action, specs, local, index, size, path, destination):
    if not isinstance(local, str) or local not in specs:
        invalid("请引用同一动作模板内明确声明的事件 id。", path)
    source = specs[local]
    count = len(source["offsets"])
    if count not in (1, size):
        invalid("来源事件需为单次，或提供与引用方一一对应的偏移序列。", path)
    position = 0 if count == 1 else index
    offset = source["offsets"][position]
    when = (absolute(action["start"], offset, path), relative_order(action, offset, source["orders"][position], path))
    if when >= destination:
        invalid("来源事件须按偏移和顺序早于引用它的事件。", path)
    return _name(action, local, index, count)


def misplaced_buff(path):
    invalid("请将增益放在 request.actions[i].buffs，与 select、rotation_events 同级。"
            "start 和 end 相对所选动作，依据只放 request.source，增益项中省略 source、offsets 和 orders。"
            "重复动作会各自生成一个窗口，单次常驻请选择唯一动作。请先预览。", path)


def _templates(rows, root):
    if not isinstance(rows, list):
        invalid("请提供事件模板数组。", root)
    specs = {}
    for index, row in enumerate(rows):
        path = f"{root}/{index}"
        if (root.endswith("/rotation_events") and isinstance(row, dict)
                and {"start", "end", "effects"} <= row.keys() and "type" not in row):
            misplaced_buff(path)
        if not isinstance(row, dict) or not {"id", "offsets", "orders"} <= row.keys():
            invalid("每项须提供 id、offsets 和 orders。", path)
        reserved = row.keys() & {"status", "source", "action_id", "t", "credit_at", "repeat", "order"}
        if reserved:
            misplaced = [f"{path}/{name}" for name in sorted(reserved)]
            raise WorkerError("invalid_fill", "身份、绝对时刻、顺序、重复方式及依据由动作模板生成。"
                              "请核对 offsets、orders，将依据合并至 request.source 后移除 misplaced 中的字段。",
                              details={"path": misplaced[0], "misplaced": misplaced, "writes": False})
        identity = identifier(row["id"])
        if identity in specs:
            invalid("同一动作内的事件模板 id 必须唯一。", path + "/id")
        offsets, orders = row["offsets"], row["orders"]
        if (not isinstance(offsets, list) or not offsets or not isinstance(orders, list)
                or len(offsets) != len(orders)):
            invalid("每个偏移 offsets 均需一个对应的相对顺序 orders。", path)
        specs[identity] = row
    return specs


def _rotation(row, action, specs, index, size, t, evidence, path):
    kind = row.get("type")
    if kind == "energy_spend":
        invalid("扣能请使用动作的 energy 和 spend，避免重复扣能。", path + "/type")
    if kind == "energy_credit":
        source = row.get("spawn_id")
        row["spawn_id"] = _reference(action, specs, source, index, size, path + "/spawn_id", (t, row["order"]))
        if specs[source].get("type") != "energy_spawn":
            invalid("spawn_id 必须引用同一动作的 energy_spawn。", path + "/spawn_id")
        row["credit_at"] = t
    else:
        row["t"] = t
    row.update(repeat={"mode": "once"}, **evidence)
    _validate(row, ROTATION_SCHEMA["properties"]["events"]["items"], path)


def direct_shape(base, path):
    """Explain the input shape before a misplaced parameter can hide the actual error."""
    if not isinstance(base, dict) or not isinstance(base.get("kind"), str) or base["kind"] not in DIRECT_PROFILES:
        return
    misplaced = [k for k in ("multiplier", "scaling_stat", "component", "reaction_type", "element") if k in base]
    if misplaced:
        raise WorkerError("invalid_fill", "星月直伤的倍率、属性和伤害分量属于 ability_profile.parameters。"
                          "目标、区域、时点与资源引用保留在事件上。动作层需提供 variant 和实际等级。"
                          "档案字段为 profile_id、profile_revision、authority、source_refs、parameters，"
                          "仅接受 explicit_assumption。请核对来源后预览，已有参数不可直接覆盖。",
                          details={"path": path + "/" + misplaced[0], "writes": False,
                                   "misplaced": [path + "/" + k for k in misplaced],
                                   "expected_parent": path + "/ability_profile/parameters"})


def _direct_profile(base, ability, evidence, snapshot, path):
    direct_shape(base, path)
    path += "/ability_profile"
    profile = base.get("ability_profile")
    required = {"profile_id", "profile_revision", "authority", "source_refs", "parameters"}
    if (not isinstance(profile, dict) or set(profile) != required or not isinstance(profile["parameters"], dict)
            or profile["authority"] != "explicit_assumption"):
        keys = profile.keys() if isinstance(profile, dict) else set()
        managed = sorted({"status", "source", "ability_binding", "profile_content_hash"} & keys)
        raise WorkerError("invalid_fill", "直伤模板仅支持明确假设。请提供 profile_id、profile_revision、"
                          "authority 为 explicit_assumption、source_refs、parameters 对象。"
                          "不要另填 status、source、ability_binding、profile_content_hash。"
                          "将依据写入 request.source，保留逐项 source_refs。",
                          details={"path": path, "writes": False, "missing": sorted(required - keys),
                                   "extra_count": len(set(keys) - required),
                                   "misplaced": [path + "/" + k for k in managed]})
    if not ability.get("variant") or type(ability.get("effective_level")) is not int:
        invalid("请先在对应动作明确 variant 和 effective_level，不能猜测直伤能力。", path)
    bound = {**profile, **evidence, "ability_binding": {
        "character_id": ability["character"], "ability_id": ability["id"],
        "variant_id": ability["variant"], "effective_level": ability["effective_level"],
        "component_id": profile["parameters"].get("component"), "database_fingerprint": fingerprint(snapshot)}}
    schema, make_hash, validate = DIRECT_PROFILES[base["kind"]]
    bound["profile_content_hash"] = make_hash(bound)
    _validate(bound, schema, path)
    issues = validate(bound)
    if issues:
        for issue in issues:
            issue["path"] = path + issue.get("path", "").removeprefix("ability_profile")
        raise PlanError("直伤模板不符合原生能力档案。", "invalid_fill", issues)
    base["ability_profile"] = bound


def _special_links(row, action, specs, index, size, path):
    for key, kind in (("dew_consumption", "lunar_bloom_consume"), ("resource_consumption", "stellar_resource_operation")):
        if key not in row:
            continue
        link = row[key]
        where = path + "/" + key + "/event_id"
        local = link.get("event_id") if isinstance(link, dict) else None
        target = _reference(action, specs, local, index, size, where, (row["t"], row["order"]))
        if specs[local].get("kind") != kind or any(specs[local].get(f) != row.get(f) for f in ("target_id", "area_id")):
            invalid("请引用同一动作、目标、区域下对应类型的资源消耗模板。", where)
        row[key] = {**link, "event_id": target}


class EventTemplates:
    """Collect a bounded batch before one conflict-checked native append."""

    def __init__(self, evidence, snapshot):
        self.evidence = evidence
        self.snapshot = snapshot
        self.rows = {key: [] for key in COLLECTIONS}
        self.bytes = 0
        self.seen = set()

    def add(self, key, row, path):
        identity = (key, row["id"])
        if identity in self.seen:
            invalid("展开后的事件 id 重复，请检查动作与模板编号。", path + "/id")
        self.seen.add(identity)
        self.bytes += len(json_bytes(row))
        if self.bytes > MAX_NATIVE or len(self.rows[key]) >= 10_000:
            invalid("事件模板展开超过原生输入容量，请拆分。", path)
        self.rows[key].append(row)

    def expand(self, action, ability, spec, root):
        for key in COLLECTIONS:
            if key not in spec:
                continue
            path = root + "/" + key
            if key == "buffs":
                self._buffs(action, spec[key], path)
                continue
            specs = _templates(spec[key], path)
            for i, (local, template) in enumerate(specs.items()):
                where = f"{path}/{i}"
                base = {k: v for k, v in template.items() if k not in ("id", "offsets", "orders")}
                if key == "special_reaction_events" and isinstance(base.get("kind"), str) and base["kind"] in DIRECT_PROFILES:
                    _direct_profile(base, ability, self.evidence, self.snapshot, where)
                offsets = template["offsets"]
                size = len(offsets)
                for j, (offset, order) in enumerate(zip(offsets, template["orders"], strict=True)):
                    t = absolute(action["start"], offset, f"{where}/offsets/{j}")
                    row = {**base, "id": _name(action, local, j, size), "action_id": action["id"],
                           "order": relative_order(action, offset, order, f"{where}/orders/{j}")}
                    if key == "rotation_events":
                        _rotation(row, action, specs, j, size, t, self.evidence, where)
                    else:
                        row["t"] = t
                        if key == "special_reaction_events":
                            row.update(self.evidence)
                            _special_links(row, action, specs, j, size, where)
                        _validate(row, MECHANICS_SCHEMA["properties"][key]["items"], where)
                    self.add(key, row, where)

    def _buffs(self, action, specs, root):
        if not isinstance(specs, list):
            invalid("请提供增益模板数组。", root)
        for i, buff in enumerate(specs):
            path = f"{root}/{i}"
            if (not isinstance(buff, dict) or not {"id", "start", "end", "effects"} <= buff.keys()
                    or "source" in buff or "scope" not in buff and "target" not in buff):
                invalid("增益需 id、相对 start/end、scope 或 target 及 effects，依据由本次 source 给出。", path)
            origin = buff.get("extensions")
            if (not isinstance(origin, dict) or any(not isinstance(origin.get(k), str) or not origin[k].strip()
                                                    for k in ("owner", "source_id"))):
                invalid("请明确增益提供者 extensions.owner 和来源分项 extensions.source_id。", path + "/extensions")
            if buff.get("dependency") != "source_only":
                invalid("仅与装备、上下文无关的常量可声明 dependency: source_only。动态增益请用原生机制规则。",
                        path + "/dependency")
            start = absolute(action["start"], buff["start"], path + "/start")
            end = absolute(action["start"], buff["end"], path + "/end")
            if start >= end:
                invalid("增益结束必须晚于开始。", path + "/end")
            row = {**buff, "id": action["id"] + "." + identifier(buff["id"]),
                   "start": start, "end": end, "source": self.evidence["source"]}
            del row["dependency"]
            _validate(row, BUFF, path)
            if not row["effects"] or len({effect["id"] for effect in row["effects"]}) != len(row["effects"]):
                invalid("至少声明一个增益效果，且同一增益的效果 id 必须唯一。", path + "/effects")
            self.add("buffs", row, path)

    def publish(self, plan):
        buffs = self.rows["buffs"]
        if buffs:
            model = plan["mechanics_model"]
            current = plan["manual_template"].setdefault("buffs", [])
            if model.get("manual_buff_repeat", "each_cycle" if current else "once") != "once":
                invalid("已有增益按循环重复。请先核对并明确调整重复方式，再添加逐轮绝对窗口。",
                        "/mechanics_model/manual_buff_repeat")
            model["manual_buff_repeat"] = "once"
            actors = {actor["id"] for actor in plan["rotation_model"]["characters"]}
            existing = {buff["id"] for buff in current}
            _append(current, buffs, "manual_template.buffs")
            dependencies = plan.setdefault("manual_effect_dependencies", [])
            previous = {(d["effect_ref"]["buff_id"], d["effect_ref"]["effect_id"]): d for d in dependencies}
            for buff in buffs:
                if buff["extensions"]["owner"] not in actors:
                    invalid("增益的提供者不在当前队伍中。", buff["id"] + "/extensions/owner")
                for effect in buff["effects"]:
                    key = (buff["id"], effect["id"])
                    dependency = {"effect_ref": {"buff_id": key[0], "effect_id": key[1]}, "mode": "source_only",
                                  "context_fingerprint": None, "note": self.evidence["source"]}
                    if key[0] in existing or key in previous:
                        if previous.get(key) != dependency:
                            invalid("已有增益缺少相同依赖声明，请通过原生编辑核对，不能用模板覆盖。",
                                    "/manual_effect_dependencies")
                    else:
                        dependencies.append(dependency)
        declarations = {key: self.rows[key] for key in _MECHANICS if self.rows[key]}
        if self.rows["rotation_events"] or declarations:
            _native_fragment(plan, {"rotation_events": self.rows["rotation_events"], "mechanics_model": declarations}, "fill")
            for key in declarations:
                maximum = MECHANICS_SCHEMA["properties"][key].get("maxItems", 10_000)
                if len(plan["mechanics_model"][key]) > maximum:
                    invalid(f"展开后共用原生上限 {maximum} 项，请检查重复次数。", "/mechanics_model/" + key)
        return {key: len(rows) for key, rows in self.rows.items()}
