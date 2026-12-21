"""Re-evaluate an explicitly selected panel against the native draft and snapshot."""
from __future__ import annotations

import math
from copy import deepcopy

from genshin_app.equipment.files import fingerprint
from genshin_app.equipment.panel_basis import character_panel_basis
from genshin_app.equipment.panel_reference import reference_panel
from genshin_app.equipment.schema import ELEMENTS, HEALING_STATS
from genshin_app.task_evidence_scope import (
    database_snapshot,
    evidence_scope,
    scope_verified,
)
from genshin_app.whiteboard_schema import PANEL_KEYS
from genshin_db.queries import equipment_read_session

from .protocol import WorkerError, fields, identifier


def _reject(path, message, *, conflict=False, **details):
    raise WorkerError("fill_conflict" if conflict else "invalid_fill", message,
                      details={"path": path, "writes": False, **details})


def panel_selection_fingerprint(database, result, *, snapshot=None):
    """Bind the native response (including warnings) to its data and engine versions."""
    if snapshot is None:
        snapshot = database_snapshot(database)
    scope = evidence_scope(snapshot, database_path=database)
    if not snapshot or snapshot.get("state") == "missing" or not scope_verified(scope):
        _reject("panel_reference", "当前资料快照无法核对，请检查安装并重新查询面板。")
    return fingerprint({"contract": "candidate.fill.panel_reference.v1", "scope": scope, "result": result})


def assisted_panel_selection(session, request, result):
    """Keep the App comparison binding on the read. Only the common panel is selectable."""
    data = result["operation"]["data"]
    binding = data.get("comparison_binding")
    # gs_reference_panel checked the session snapshot under its own read lock.
    # The comparison belongs to that session's input. It cannot be reused as a
    # comparison against a later draft. Fill re-evaluates the original request.
    if (data.get("database_source", {}).get("version_line") != "release"
            or not isinstance(binding, dict) or binding.get("database_fingerprint") != fingerprint(session.database_snapshot)
            or data.get("request_fingerprint") != fingerprint(request)):
        return result
    panel = {key: value for key, value in data.items() if key != "comparison_binding"}
    try:
        selection = panel_selection_fingerprint(session.db_path, panel, snapshot=session.database_snapshot)
    except WorkerError:
        # Unavailable release/engine evidence must not revoke the pure read.
        return result
    return {**result, "panel_selection_fingerprint": selection}


def _database_entity(ref, kind, identity, path):
    if ref is not None and ref != {"kind": "database", "entity_type": kind, "database_id": identity,
                                   "version_line": "release"}:
        _reject(path, "引用与当前正式服数据库实体不一致，不能采用该参考面板。")


def check_selection(plan, identity, request):
    """Check native identity and equipment without consulting the active catalog."""
    template = plan["manual_template"]
    actors = [(i, row) for i, row in enumerate(template["characters"]) if row["id"] == identity]
    if len(actors) != 1:
        _reject("/manual_template/characters", "请按当前草稿中唯一的角色编号选择参考面板。")
    index, actor = actors[0]
    path = f"/equipment_inputs/{identity}"
    gear = plan["equipment_inputs"].get(identity) or {}
    if (gear.get("mode") != "panel" or gear.get("panel_policy") != "static_included"
            or gear.get("panel_basis_mode", "database") != "database"):
        _reject(path, "请在使用数据库基础值的固定面板中采用参考面板。")
    ref = gear.get("character_ref") or {}
    if (ref.get("db_character_id") != request["db_character_id"] or ref.get("version_line") != "release"
            or template["meta"].get("version_line", "release") != "release" or actor["level"] != request["level"]):
        _reject(path + "/character_ref", "角色、等级或资料线已变化，请按当前草稿重查 panel。")
    _database_entity(gear.get("character_entity_ref"), "character", request["db_character_id"], path)
    weapon, selected = gear.get("weapon") or {}, request.get("weapon") or {}
    if not selected or any(selected.get(k) != weapon.get(k) for k in ("weapon_id", "level", "ascension", "refinement")):
        _reject(path + "/weapon", "请按当前武器编号、等级、突破及精炼重新查询 panel。")
    if any(row.get("refinement") not in (None, selected.get("refinement")) for row in weapon.get("refinements", [])):
        _reject(path + "/weapon/refinements", "武器属性槽精炼与参考面板不同。")
    _database_entity(weapon.get("entity_ref"), "weapon", selected["weapon_id"], path + "/weapon")
    for item in gear["artifact_sets"]:
        _database_entity(item.get("entity_ref"), "artifact_set", item["set_id"], path + "/artifact_sets")
    if (sorted((item["set_id"], item["count"]) for item in gear["artifact_sets"])
            != sorted((item["set_id"], item["count"]) for item in request.get("artifact_sets", []))):
        _reject(path + "/artifact_sets", "套装编号或件数已变化，请按当前草稿重查 panel。")
    if "empty" in gear.get("artifact_presence", {}).values():
        _reject(path + "/artifact_presence", "当前草稿已声明空槽，不能采用含五件主词条的参考面板。")
    return gear, actor, f"/manual_template/characters/{index}/stats"


def _number(value):
    return type(value) in (int, float) and math.isfinite(value)


def panel_guard(plan, actor, rotation_actor):
    """Bind the current values being replaced, including both copies of ER."""
    if actor["id"] != rotation_actor["id"]:
        _reject("expected_panel", "面板与排轴角色不一致。")
    return fingerprint({"contract": "candidate.fill.panel_reselect.v1", "id": actor["id"],
                        "level": actor.get("level"), "gear": plan["equipment_inputs"][actor["id"]],
                        "stats": actor.get("stats"), "energy_recharge": rotation_actor.get("energy_recharge")})


def _replacement(plan, actor, stats, expected, path):
    rows = [row for row in plan["rotation_model"]["characters"] if row["id"] == actor["id"]]
    if len(rows) != 1 or expected != panel_guard(plan, actor, rows[0]):
        _reject(path, "原面板已变化或 expected_panel 不匹配。请读 progress.panel_review 重新核对。", conflict=True)
    previous = actor.get("stats") or {}
    if previous.keys() - {*PANEL_KEYS, *HEALING_STATS, "dmg_bonus", "static_atk_percent"}:
        _reject(path, "旧面板含未知属性，无法整体替换。请核对原始输入。")

    def numbers(panel, recharge):
        flat = {k: v for k, v in panel.items() if k != "dmg_bonus"}
        flat.update({"dmg_bonus." + k: v for k, v in (panel.get("dmg_bonus") or {}).items()})
        return {**flat, "rotation_model.energy_recharge": recharge}

    before = numbers(previous, rows[0].get("energy_recharge"))
    after = numbers(stats, stats["energy_recharge"])
    return {"expected_panel": expected,
            "differences": [{"stat": k, "previous": before.get(k), "selected": after.get(k)}
                            for k in sorted(before.keys() | after.keys())
                            if before.get(k) != after.get(k)]}


def _check_stats(stats, previous, path):
    for stat in (*PANEL_KEYS, *HEALING_STATS):
        if stat in HEALING_STATS and stat not in stats:
            continue
        value = stats.get(stat)
        if not _number(value) or value < 0:
            _reject(path + "/" + stat, "参考面板缺少可采用的数值，请核对资料和输入。")
        if previous.get(stat) is not None and previous[stat] != value:
            _reject(path + "/" + stat, "参考面板与已有数值冲突。请核对后显式换配。", conflict=True)
    bonuses = stats.get("dmg_bonus")
    if not isinstance(bonuses, dict) or any(k not in ELEMENTS or not _number(v) for k, v in bonuses.items()):
        _reject(path + "/dmg_bonus", "参考面板含无法确认的伤害加成。")
    for key, value in previous.get("dmg_bonus", {}).items():
        if value is not None and value != bonuses.get(key):
            _reject(path + "/dmg_bonus/" + key, "已有伤害加成与参考面板冲突，请先核对。", conflict=True)


def resolve_panel(plan, spec, database):
    """Return detached values for strict fill. Never mutate the plan or accept supplied totals."""
    fields(spec, ("id", "panel_reference"), ("element", "energy_capacity", "initial_energy", "expected_panel"))
    identity = identifier(spec["id"])
    choice = spec["panel_reference"]
    fields(choice, ("request", "request_fingerprint", "panel_selection_fingerprint"))
    request = choice["request"]
    if not isinstance(request, dict) or fingerprint(request) != choice["request_fingerprint"]:
        _reject("panel_reference/request_fingerprint", "请求与参考回执指纹不一致，请重新查询 panel。")
    with equipment_read_session(database):
        result = reference_panel(database, request)
        if result["request_fingerprint"] != choice["request_fingerprint"]:
            _reject("panel_reference/request_fingerprint", "原生复算未返回同一请求的指纹。")
        selection = panel_selection_fingerprint(database, result)
        if selection != choice["panel_selection_fingerprint"]:
            _reject("panel_reference/panel_selection_fingerprint", "资料、引擎或面板结果已变化，请重查 panel 后再选择。")
        gear, actor, path = check_selection(plan, identity, request)
        if result["missing_inputs"] or result["completeness"] != "declared_scope_only":
            _reject("panel_reference/request", "参考面板资料不完整，请先核对缺项。", missing=result["missing_inputs"])
        basis = character_panel_basis(database, request["db_character_id"], request["level"], weapon=request["weapon"])
    version = basis["data_version"]
    if (basis["state"] != "ready" or not version or version != gear.get("data_version")
            or version != result["weapon_basis"]["data_version"]
            or result["database_source"] != {k: version[k] for k in ("version_line", "upstream_commit")}):
        _reject(f"/equipment_inputs/{identity}/data_version", "角色、武器的基础值或快照无法核对，请刷新资料后重查。",
                missing=basis["missing_inputs"])
    stats = result["reference_panel"]
    replacing = "expected_panel" in spec
    _check_stats(stats, {} if replacing else actor["stats"], path)
    if any(stats.get(k) != v for k, v in basis["panel_base"].items()):
        _reject(path, "原生基础值与参考面板不同，请检查当前角色与武器。")
    provenance = {
        "origin": "agent_constructed", "entered_by": "agent", "reference_request": deepcopy(request),
        "note": "显式采用静态参考面板。请求指纹 " + result["request_fingerprint"],
    }
    if not replacing and gear.get("panel_provenance") not in (None, {"origin": "unknown", "entered_by": "unknown"}, provenance):
        _reject(f"/equipment_inputs/{identity}/panel_provenance", "已有面板来源，请核对后显式修改。", conflict=True)
    summary = {key: deepcopy(result[key]) for key in (
        "contract", "authority", "request_fingerprint", "database_source", "completeness", "budget",
        "roll_feasibility", "warnings", "differences")}
    summary.update(id=identity, panel_fingerprint=fingerprint(stats), panel_selection_fingerprint=selection)
    if replacing:
        summary["replacement"] = _replacement(plan, actor, stats, spec["expected_panel"], path)
    # Retain a compact check on the receipt itself. Historical revisions hold
    # the adopted numbers and request, so no duplicate native plan is needed.
    summary["record_fingerprint"] = fingerprint(summary)
    return deepcopy(stats), provenance, summary
