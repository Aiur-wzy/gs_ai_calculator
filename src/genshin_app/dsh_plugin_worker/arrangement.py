"""Append a finite, explicitly timed set of intentions to an existing whiteboard."""
from __future__ import annotations

from collections import defaultdict

from genshin_app.equipment.files import json_bytes
from genshin_app.input_editing import edit_candidate
from genshin_app.whiteboard_schema import (
    ACTION_TYPES,
    MAX_ACTIONS,
    MAX_BYTES,
    pending_items,
)

from .protocol import ArgumentError, WorkerError, fields, identifier


def _invalid(message, path):
    raise WorkerError("invalid_arrangement", message, details={"path": path, "writes": False})


def _time(value, path, *, invalid=_invalid):
    if type(value) in (int, float) and 0 <= value <= 3600:
        micros = value * 1_000_000
        if abs(micros - round(micros)) <= 0.0001:
            return round(micros)
    invalid("时间须为0至3600秒之间的数字，最多保留六位小数。", path)


def _timed_segments(segments):
    """Expand explicit spacings into ordinary offsets. Never infer cast or hit timing."""
    normalized, spans = [], {}
    total = 0
    for index, segment in enumerate(segments):
        path = f"segments/{index}"
        if not isinstance(segment, dict) or "steps" not in segment:
            normalized.append(segment)
            continue
        fields(segment, ("id", "starts", "steps"), ("fps",))
        name = identifier(segment["id"])
        starts, steps = segment["starts"], segment["steps"]
        if not isinstance(starts, list) or not starts or not isinstance(steps, list) or not steps:
            _invalid("starts 和 steps 均须为非空数组。", path)
        total += len(starts) * len(steps)
        if total > MAX_ACTIONS:
            _invalid(f"紧凑分段展开后不能超过 {MAX_ACTIONS} 个动作。", path)
        # No fps means integer microseconds internally. In frame mode round
        # each absolute boundary once, never a per-step rounded increment.
        fps = segment.get("fps", 1_000_000)
        if "fps" in segment and (type(fps) is not int or not 1 <= fps <= 1_000_000):
            _invalid("fps 须为 1 至 1000000 的整数。按秒输入时省略 fps。", path + "/fps")
        actions, ticks = [], 0
        for i, step in enumerate(steps):
            field = f"{path}/steps/{i}"
            if not isinstance(step, list) or len(step) not in (4, 5):
                _invalid("逐行动作用 [id,角色,action_type_id,间隔,可选variant]。", field)
            key, actor, kind, spacing = step[:4]
            delta = spacing if "fps" in segment else _time(spacing, field + "/3")
            if type(delta) is not int or delta < 0 or ticks + delta > 3600 * fps:
                _invalid("间隔须非负，按帧时须为整数，单段累计至多 3600 秒。", field + "/3")
            offset = (ticks * 1_000_000 + fps // 2) // fps
            actions.append({"id": key, "character": actor, "action_type_id": kind, "offset": offset / 1_000_000,
                            **({"variant": step[4]} if len(step) == 5 else {})})
            ticks += delta
        spans[name] = (ticks * 1_000_000 + fps // 2) // fps
        normalized.append({"id": name, "starts": starts, "actions": actions})
    return normalized, spans


def _spacing_summary(segments, spans, duration):
    """Only compare explicitly requested spans in this batch, including the last gap."""
    end = _time(duration, "duration")
    origins = sorted((_time(t, "starts"), s["id"]) for s in segments for t in s["starts"])
    examples = []
    for i, (start, name) in enumerate(origins):
        if name not in spans:
            continue
        boundary = min(end, origins[i+1][0]) if i+1 < len(origins) else end
        stop = start + spans[name]
        examples.append({"segment": name, "start": start / 1e6, "end": stop / 1e6,
                         "boundary": boundary / 1e6, "remaining": (boundary-stop) / 1e6})
    examples.sort(key=lambda row: row["remaining"])
    return {"basis": "declared_spacings_only", "acceptance_effect": "none",
            "samples": examples[:6], "omitted": max(0, len(examples)-6),
            "scope": "仅按本批下一段起点或白板末端算余秒，含最后一项间隔。未检查旧动作、实际占用、命中和冷却。"}


def _actions(board, segments):
    """Explicit starts describe input repetitions. Engine audit cycles are independent."""
    expanded, used = [], set()
    for index, segment in enumerate(segments):
        path = f"segments/{index}"
        fields(segment, ("id", "starts", "actions"))
        name = identifier(segment["id"])
        if name in used:
            _invalid("每个动作段需要唯一的 id。", path + "/id")
        used.add(name)
        starts, actions = segment["starts"], segment["actions"]
        if not isinstance(starts, list) or not starts or not isinstance(actions, list) or not actions:
            _invalid("每段须提供至少一个起点和一个明确动作。", path)
        if len(board["actions"]) + len(expanded) + len(starts) * len(actions) > MAX_ACTIONS:
            _invalid(f"展开后白板动作总数不能超过 {MAX_ACTIONS}。", path)
        if len(json_bytes(actions)) * len(starts) > MAX_BYTES:
            _invalid("展开后的白板超过容量，请缩短动作说明。", path)
        offsets = []
        for i, action in enumerate(actions):
            fields(action, ("id", "character", "action_type_id", "offset"), ("label", "variant", "notes"))
            identifier(action["id"])
            identifier(action["character"])
            if identifier(action["action_type_id"]) not in ACTION_TYPES:
                _invalid("请填写白板支持的动作类型。", f"{path}/actions/{i}/action_type_id")
            offsets.append(_time(action["offset"], f"{path}/actions/{i}/offset"))
        previous = -1
        for turn, start in enumerate(starts, 1):
            origin = _time(start, f"{path}/starts/{turn - 1}")
            if origin <= previous:
                _invalid("各次起点须严格递增，动作序号按起点从1开始。", path + "/starts")
            previous = origin
            for action, offset in zip(actions, offsets, strict=True):
                kind = action["action_type_id"]
                expanded.append({"id": f"{name}.{turn}.{action['id']}", "character": action["character"],
                                 "action_type_id": kind, "start": (origin + offset) / 1_000_000,
                                 "label": action.get("label", ACTION_TYPES[kind]),
                                 "variant": action.get("variant", ""), "notes": action.get("notes", "")})
    return expanded


def _edges(actions):
    """Check both ends of the entire board, including earlier appends and tie order."""
    rows = [row for row in actions if row["action_type_id"] not in ("action.switch", "action.wait")]
    if not rows:
        return None
    rows.sort(key=lambda row: row["start"])
    return {"excluded": ["action.switch", "action.wait"], "total": len(rows),
            "samples": [{k: row[k] for k in ("character", "action_type_id", "start", "id")}
                        for row in (rows if len(rows) <= 6 else rows[:3] + rows[-3:])],
            "omitted_middle": max(0, len(rows) - 6)}


def _switch_review(actions):
    """Signal boundaries in the declared order without inventing an initial actor or switch time."""
    missing, repeated, samples = 0, 0, []
    previous = None
    for row in actions:
        if previous is not None:
            same = previous["character"] == row["character"]
            switch = row["action_type_id"] == "action.switch"
            if same == switch:
                missing += int(not switch)
                repeated += int(switch)
                if len(samples) < 8:
                    samples.append({"kind": "same_destination" if switch else "missing_switch",
                                    "previous": previous["id"], "from": previous["character"],
                                    "after_start": previous["start"], "action": row["id"],
                                    "to": row["character"], "at_start": row["start"]})
        # Start again at the stated intent to avoid counting every subsequent attack as a new gap.
        previous = row
    if missing or repeated:
        return {"scope": "adjacent_intents_only", "missing": missing, "same_destination": repeated,
                "samples": samples, "omitted": missing + repeated - len(samples),
                "hint": "请在 prepare 前核对分段和重复边界。另段追加明确的 action.switch，character 是切入者。"
                        "同刻追加排在旧动作之后。未核对初始前台、动作占用和切换冷却。"}


def _shared(segments, prior):
    """Suggest explicit selectors only for unambiguous names in this append."""
    if len(segments) < 2:
        return None
    occurrences = defaultdict(list)
    prior_prefixes = {row["id"].split(".", 1)[0] for row in prior}
    prior_prefixes.update(s["id"].split(".", 1)[0] for s in segments if "." in s["id"])
    for segment in segments:
        name = segment["id"]
        # Existing rows and dotted segment names can make an otherwise valid
        # selector match more turns than the request suggests.
        if "." in name or name in prior_prefixes:
            continue
        for action in segment["actions"]:
            kind = action["action_type_id"]
            if kind == "action.switch":
                continue  # the outgoing actor may differ across segment boundaries
            key = (action["id"], action["character"], kind, action.get("variant", ""),
                   action.get("label", ACTION_TYPES[kind]), action.get("notes", ""))
            occurrences[key].append((name, len(segment["starts"])))
    examples = []
    total = 0
    size = 0
    for (action, actor, kind, *_), parts in occurrences.items():
        if len(parts) < 2:
            continue
        total += 1
        row = {"character": actor, "action_type_id": kind, "expected_rows": sum(n for _, n in parts),
               "select": {"segments": [s for s, _ in parts], "actions": [action]}}
        length = len(json_bytes(row)) + 1
        if length + size <= 4800 and len(examples) < 24:
            examples.append(row)
            size += length
    if total:
        return {"items": examples, "omitted": total - len(examples), "authority": "suggestion_only",
                "usage": "同名动作可以跨段写一次。只在占用、冷却、相对命中、事件和触发条件相同时，"
                         "把对应 select 放进 fill 的动作模板。首尾段有差异则分开。先预览匹配数量。"}
    return None


def _loadout(actor):
    # BoardCandidateSession resolves display names against the board's own
    # database line and checks weapon types before any checkpoint is published.
    result = {key: actor[key] for key in ("ascension", "talent_base_levels") if key in actor}
    if "weapon" in actor:
        weapon = actor["weapon"]
        fields(weapon, ("weapon_id",), ("level", "ascension", "refinement"))
        result["weapon"] = {"name": str(weapon["weapon_id"]), "level": None, "ascension": None,
                            "refinement": None, **weapon}
    if "artifact_sets" in actor:
        sets = actor["artifact_sets"]
        if not isinstance(sets, list) or len(sets) > 5:
            _invalid("套装选择须为最多五项的数组。", "team/artifact_sets")
        result["artifact_sets"] = []
        for row in sets:
            fields(row, ("set_id", "count"))
            result["artifact_sets"].append({"name": str(row["set_id"]), **row})
    return result


def _add_team(session, team, reason):
    from genshin_app.agent_chat.tools import validate_tool_arguments_for_session

    operations = []
    for actor in team:
        fields(actor, ("actor_id", "db_character_id"),
               ("level", "constellation", "ascension", "talent_base_levels", "weapon", "artifact_sets"))
        identifier(actor["actor_id"])
        index = len(session.candidate["team"])
        additions = _loadout(actor)
        values = {key: actor[key] for key in ("actor_id", "db_character_id", "level", "constellation") if key in actor}
        args = validate_tool_arguments_for_session(session, "gs_add_character",
                                                  {**values, "expected_revision": session.revision, "reason": reason})
        session.add_character(**args)
        operations.extend({"op": "add", "path": f"/team/{index}/{key}", "value": value}
                          for key, value in additions.items())
    return operations


def arrange(session, board, request):
    if board.get("kind") != "genshin-whiteboard":
        raise ArgumentError("not_whiteboard", "排轴只用于白板。原生方案的动作和事件请通过作者配方明确调整。")
    fields(request, optional=("team", "duration", "segments", "note"))
    team, segments = request.get("team", []), request.get("segments", [])
    if not isinstance(team, list) or len(board["team"]) + len(team) > 4:
        _invalid("team 须为待追加角色数组，队伍总数最多为4人。", "team")
    if not isinstance(segments, list) or not (team or segments or "duration" in request):
        _invalid("请提供待追加的队伍、分段动作数组或轴长。", "segments")
    reason = request.get("note", "按明确角色、起点与偏移追加白板输入")
    segments, spans = _timed_segments(segments)
    expanded = _actions(board, segments)
    operations = _add_team(session, team, reason)
    if "duration" in request:
        operations.append({"op": "replace", "path": "/duration", "value": request["duration"]})
    if expanded:
        # At a tie preserve existing order, then the explicit request order.
        ordered = sorted([*board["actions"], *expanded], key=lambda row: row["start"])
        operations.append({"op": "replace", "path": "/actions", "value": ordered})
    if operations:
        edit_candidate(session, {"expected_revision": session.revision, "reason": reason,
                                 "mode": "patch", "operations": operations})
    after = session.candidate
    initial = {key: len(board[key]) for key in ("team", "actions")}
    final = {key: len(after[key]) for key in initial}
    pending = pending_items(after)
    shared = _shared(segments, board["actions"])
    switches = _switch_review(after["actions"])
    edges = _edges(after["actions"])
    return {"authority": "authoring_only", "calculation_executed": False, "game_facts_verified": False,
            **({"spacing": _spacing_summary(segments, spans, after["duration"])} if spans else {}),
            **({"shared_actions": shared} if shared else {}),
            **({"switch_review": switches} if switches else {}),
            **({"action_edges": edges} if edges else {}),
            "duration": after["duration"],
            "counts": {"before": initial, "after": final, "delta": {k: final[k] - initial[k] for k in initial}},
            "changed_paths": ["/" + k for k in ("duration", "team", "actions") if board[k] != after[k]],
            "expanded_actions": [{k: row[k] for k in ("id", "character", "action_type_id", "start")}
                                 for row in expanded[:16]],
            "expanded_actions_omitted": max(0, len(expanded) - 16),
            "gaps": pending[:8], "gaps_omitted": max(0, len(pending) - 8)}
