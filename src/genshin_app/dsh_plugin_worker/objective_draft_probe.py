"""Declared-energy counterfactuals. Every reported balance comes from Rotation."""
from __future__ import annotations

from decimal import Decimal
from math import ceil

from genshin_engine.execution_control import check_execution_cancelled

from .rotation_advice import shortfall_window

_TICKS = 1_000_000


def _income(model):
    """Ignore prose, input array order and unrelated moves. Sample switches at receipt."""
    if any(not isinstance(r, dict) or type(r.get("order")) is not int or
           type(r.get("start", r.get("credit_at", r.get("t")))) not in (int, float)
           for r in model["actions"] + model["events"]):
        return None
    switches = sorted((a["start"], a["order"], a["switch_to"]) for a in model["actions"]
                      if a.get("switch_to"))
    events = sorted((e for e in model["events"] if e.get("type") in
                     ("energy_direct", "energy_credit", "energy_spawn")),
                    key=lambda e: (e.get("credit_at", e.get("t")), e["order"]))
    sources = {e["id"]: (e.get("element"), e.get("particle_type"), e.get("t"))
               for e in events if e["type"] == "energy_spawn"}
    front, index = model.get("initial_frontline"), 0
    records = []
    for event in events:
        time = event.get("credit_at", event.get("t"))
        while index < len(switches) and switches[index][:2] < (time, event["order"]):
            front = switches[index][2]
            index += 1
        records.append((time, event["order"], event["type"], event.get("repeat"),
                        front if event["type"] == "energy_credit" else None,
                        event.get("amounts"), event.get("element"), event.get("particle_type"),
                        event.get("count"), event.get("lost_count"), event.get("count_mode"),
                        sources.get(event.get("spawn_id"))))
    return records


def _small(model):
    return (isinstance(model, dict)
            and all(isinstance(model.get(k), list) for k in ("actions", "events", "abilities"))
            and type(model.get("max_cycles", 3)) is int
            and len(model["actions"]) <= 300 and len(model["events"]) <= 600
            and len(model.get("characters", [])) <= 4
            and len(model["abilities"]) <= 300 and len(model.get("energy_recharge_windows", [])) <= 100
            and len(model.get("action_hit_links", [])) <= 1000
            and (len(model["actions"]) + len(model["events"])) * model.get("max_cycles", 3) <= 4000)


def _replay(plan, model):
    from genshin_engine.rotation import inspect_declared_rotation
    return inspect_declared_rotation(plan["manual_template"], model, plan.get("mechanics_model"))


def farther_recharge_exchange(plan, actor, count, step):
    """Propose a wider point for a full trial, never certify a minimum or reject a build."""
    model = plan.get("rotation_model")
    if count < 3 or not _small(model) or model.get("energy_recharge_windows"):
        return None
    # Keep the neighbouring control. Spend at most six cheap ledger replays
    # on the farther control. A missing link or a late grant defeats this hint.
    for removed in range(min(count, 8), 2, -1):
        check_execution_cancelled()
        changed = [{**c, "energy_recharge": c["energy_recharge"] - removed * step} if c["id"] == actor else c
                   for c in model["characters"]]
        check, links = _replay(plan, {**model, "characters": changed})
        if not links or links.get("issues") or _late_income(check["event_log"]):
            return None
        if (check["energy_check"]["opening_status"] == "passed"
                and any(e["type"] == "energy_spend" and e.get("character") == actor
                        and e.get("cycle") == 0 and e.get("status") == "passed" for e in check["event_log"])):
            return removed
    return None


def _shift(action, delta):
    return {**action, **{k: round(action[k] + delta, 6)
                         for k in ("start", "occupation_end", "switch_allowed_at") if k in action}}


def _after(t, fps):
    """Strictly past a receipt (including same-tick late income), at engine precision."""
    ticks = round(t * _TICKS)
    if type(fps) not in (float, int) or not 0 < fps <= _TICKS:
        return (ticks + 1) / _TICKS, {}
    numerator, denominator = Decimal(str(fps)).as_integer_ratio()
    scale = denominator * _TICKS
    frames = ticks * numerator // scale + 1
    while (frames * scale + numerator // 2) // numerator <= ticks:
        frames += 1
    return ((frames * scale + numerator // 2) // numerator) / _TICKS, {"frames": frames, "fps": fps}


def _wait(model, actions, target, receipt, window, fps):
    """Move a contiguous group into the next sufficient gap. No pickup is edited alone."""
    start = actions[target]["start"]
    delay, frames = _after(receipt["t"] - start, fps)
    anchor = min(model["period"], window or model["period"])
    moved, busy = set(), start
    for action in actions[target:]:
        if moved and action["start"] >= round(busy + delay, 6):
            anchor = min(anchor, action["start"])
            break
        moved.add(action["id"])
        busy = max(busy, action["occupation_end"])
    left = round(anchor - busy - delay, 6)
    if left < 0 or any(g["start"] < busy + delay and g["end"] > start
                       for g in model.get("gap_explanations", [])):
        return
    events = []
    moving_spawns = {e["id"] for e in model["events"]
                     if e["type"] == "energy_spawn" and e.get("action_id") in moved}
    for event in model["events"]:
        follows = event.get("action_id") in moved
        if event["type"] == "energy_credit" and follows != (event["spawn_id"] in moving_spawns):
            return
        if follows:
            # An explicit conditional hypothesis for this replay only. No edits to
            # the plan, absolute hits, enemy grants, or independent reception times.
            if event.get("source_kind") == "enemy" or event.get("resource_identity"):
                return
            field = "credit_at" if event["type"] == "energy_credit" else "t"
            event = {**event, field: round(event[field] + delay, 6)}
        events.append(event)
    updated = [_shift(a, delay) if a["id"] in moved else a for a in actions]
    return {**model, "actions": updated, "events": events}, {
        "kind": "wait", "delay": delay, **frames, "moved_actions": len(moved),
        "next_anchor": anchor, "remaining": left, "start": round(start + delay, 6)}


def _catch(model, actions, actor, target, receipt, fps):
    """Only the immediately following switch may move. Actual receiver is checked on replay."""
    index = next((i for i, a in enumerate(actions[:target])
                  if (a["start"], a["order"]) > (receipt["t"], receipt["order"])), None)
    if index is None:
        return
    switch = actions[index]
    if (switch.get("switch_to") != actor or any(e.get("action_id") == switch["id"] for e in model["events"])):
        return
    advance, frames = _after(switch["start"] - receipt["t"], fps)
    moved = _shift(switch, -advance)
    if moved["start"] < 0 or (index and moved["start"] <= actions[index - 1]["start"]):
        return
    if any(e["id"] == receipt.get("spawn_id") and (e["t"], e["order"]) >= (moved["start"], moved["order"])
           for e in model["events"]):
        return  # The proposed switch may invalidate the particle source itself.
    if any(g["start"] < switch["start"] and g["end"] > moved["start"]
           for g in model.get("gap_explanations", [])):
        return
    updated = actions[:index] + [moved] + actions[index + 1:]
    return {**model, "actions": updated}, {
        "kind": "catch", "advance": advance, **frames,
        "from": switch["start"], "switch": moved["start"], "start": actions[target]["start"]}


def _balance(plan, model, spend, receipt):
    """Prove the specified, earlier airborne pickup was collected *before action start*."""
    check, links = _replay(plan, model)
    if not links or links["issues"]:
        return
    caught = admitted = False
    for row in check["event_log"]:
        if row["type"] == "energy_credit" and row["id"] == receipt["id"]:
            caught = (row["t"] == receipt["t"] and row["status"] == "passed"
                      and row["frontline"] == spend["character"]
                      and any(p["character"] == spend["character"] and p["gain"] > 0
                              for p in row.get("energy", [])))
        if row["type"] == "action" and row["id"] == spend["action_id"]:
            admitted = caught and row["status"] == "passed"
        if row["type"] == "energy_spend" and row["id"] == spend["id"] and admitted:
            if (row["status"] in ("passed", "failed") and row.get("deficit") is not None
                    and row["before"] > spend["before"]):
                return row
            return
        if admitted and row["type"] in ("energy_credit", "energy_direct"):
            return  # Do not fund the cast with income after its own start.


def _trial_rate(plan, model, spend, receipt, row):
    """One heuristic test point only. No claimed minimum, roll count or equipment feasibility."""
    actor = spend["character"]
    rate = next(c["energy_recharge"] for c in model["characters"] if c["id"] == actor)
    if row["before"] <= 0 or model.get("energy_recharge_windows"):
        return
    test = ceil(100 * rate * max(row["required"], row["amount"]) / row["before"]) / 100
    if not rate < test <= 5:
        return
    characters = [{**c, "energy_recharge": test} if c["id"] == actor else c for c in model["characters"]]
    verified = _balance(plan, {**model, "characters": characters}, spend, receipt)
    if verified and verified["status"] == "passed":
        return {"from": rate, "to": test, "before": round(verified["before"], 6)}


def _probe(plan, check, short, window, fps):
    model = plan["rotation_model"]
    if (short["cycle"] != 0 or any(a["repeat"]["mode"] != "once"
                                  for a in model["actions"] + model["events"])
            or any(e["type"] == "cooldown_change" for e in model["events"])):
        return
    log = check["event_log"]
    spend = next((e for e in log if e["id"] == short["failure_id"] and e["type"] == "energy_spend"), None)
    if not spend:
        return
    actions = sorted(model["actions"], key=lambda a: (a["start"], a["order"]))
    target = next(i for i, a in enumerate(actions) if a["id"] == spend["action_id"])
    if spend["t"] != actions[target]["start"]:
        return
    spawned = {r["id"] for r in log if r["type"] == "energy_spawn" and r["status"] == "passed"
               and r.get("action_id") != spend["action_id"] and r["t"] <= spend["t"]}
    eligible = {e["id"] for e in model["events"] if e.get("spawn_id") in spawned}
    receipt = next((r for r in log if r["id"] in eligible and r["status"] == "not_verified"
                    and r["t"] >= spend["t"]), None)
    if receipt:
        attempt = _wait(model, actions, target, receipt, window, fps)
    else:
        recent = {e["id"] for e in short["credits"] if e["type"] == "energy_credit"}
        candidates = recent & eligible
        receipt = next((r for r in reversed(log) if r["id"] in candidates
                        and r.get("frontline") != spend["character"]), None)
        if not receipt:
            return
        attempt = _catch(model, actions, spend["character"], target, receipt, fps)
    if not attempt:
        return
    trial, probe = attempt
    row = _balance(plan, trial, spend, receipt)
    if not row:
        return
    probe.update(scope="single_debit", pickup=receipt["t"], before=round(row["before"], 6),
                 deficit=round(row["deficit"], 6), debit_passed=row["status"] == "passed")
    if not probe["debit_passed"]:
        rate = _trial_rate(plan, trial, spend, receipt, row)
        if rate:
            probe["recharge_trial"] = rate
    return probe


def _describe(probe, facts, guidance):
    if probe["kind"] == "wait":
        count = probe["moved_actions"]
        group = f"连同后续共{count}个动作" if count > 1 else "本次动作"
        move = f"{group}延后{probe['delay']}秒"
    else:
        move = f"把{probe['from']}秒的切人提前到{probe['switch']}秒"
    frames = f"（{probe['frames']}帧）" if "frames" in probe else "（仅试到账排序边界，未核操作帧）"
    outcome = "本次扣能通过" if probe["debit_passed"] else f"仍差{probe['deficit']}"
    facts.append(f"假定关联回能相对起手的时差不变，{move}{frames}，{probe['pickup']}秒前台接球，"
                 f"扣前有{probe['before']}，{outcome}。")
    if probe["kind"] == "wait":
        facts[-1] += f"按占用到{probe['next_anchor']}秒还余{probe['remaining']}秒。"
    if rate := probe.get("recharge_trial"):
        facts[-1] += (f"同条件试充能从{round(rate['from']*100, 4)}%调至{round(rate['to']*100)}%，"
                      f"扣前有{rate['before']}，本次通过。仅为试点，最低值和配装可行性待核。")
    guidance.append("仅核这次扣能。若题面允许改时，复核前后冷却、真实接球、触发和末击，再比较增益与词条。")


def _late_income(log):
    """Legacy explicit debits can pass with income that arrived after the cast started."""
    active = {}
    for row in log:
        if row["status"] != "passed":
            continue
        if row["type"] == "action" and not row.get("energy_admission"):
            active[row["character"]] = (row, None)
        elif row["type"] in ("energy_credit", "energy_direct"):
            for part in row.get("energy", []):
                actor = part["character"]
                if actor in active and active[actor][1] is None and part["gain"] > 0:
                    active[actor] = active[actor][0], (row["t"], part["before"])
        elif row["type"] == "energy_spend":
            action, receipt = active.pop(row["character"], (None, None))
            if (receipt and action["id"] == row["action_id"]
                    and max(row["required"], row["amount"]) - receipt[1] > 1e-8):
                return {"start": action["t"], "receipt": receipt[0], "before": round(receipt[1], 6)}


def inspect_ledger(plan, previous, window, fps, energy, facts, guidance):
    model = plan["rotation_model"]
    if not _small(model):
        return
    priced = {a["id"] for a in model["abilities"] if a.get("energy")}
    energy["spends"] = sum(a.get("ability_id") in priced for a in model["actions"])
    old = previous.get("rotation_model") if isinstance(previous, dict) else None
    if _small(old) and previous.get("plan_id") == plan.get("plan_id"):
        prior, current = _income(old), _income(model)
        if prior is not None and current is not None and current != prior:
            energy["income_changed"] = True
            guidance.append("回能或接球记录有变，复查逐次扣能与溢出，按可调范围重比充能与输出分配。")
    mechanics = plan.get("mechanics_model") or {}
    if (not model["actions"] or not model["characters"] or not energy["spends"]
            or len(plan["manual_template"].get("hits", [])) > 500
            or len(mechanics.get("hit_events", [])) > 500
            or len(mechanics.get("hit_patterns", [])) > 500
            or sum(len(p["offsets"]) for p in mechanics.get("hit_patterns", [])) > 1000):
        return
    if any(c.get("initial_energy") is None or c.get("energy_recharge") is None
           or c.get("energy_capacity") is None for c in model["characters"]):
        energy["status"] = "pending"
        facts.append("初始能量、能量上限或充能效率有未填项，暂不判断能否扣能。")
        return
    check, links = _replay(plan, model)
    opening = check["energy_check"]["opening_status"]
    energy.update(status=opening, opening_status=opening, cycle_status=check["energy_check"]["cycle_status"])
    average = check["energy_check"].get("particle_quantity", {}).get("count_mode") == "average"
    if average:
        energy["average_particles"] = True
    received = [r for r in check["event_log"] if r["type"] in ("energy_credit", "energy_direct")
                and r["status"] == "passed" and r["cycle"] == 0]
    energy["opening_receipts_checked"] = len(received)
    energy["opening_overflow_events"] = sum(any(p.get("overflow", 0) > 0 for p in r["energy"]) for r in received)
    late = _late_income(check["event_log"])
    if late:
        energy.update(status="check_start", income_after_start=late)
        facts.append(f"{late['start']}秒的动作在起手后才靠{late['receipt']}秒的收入通过登记扣能。")
        guidance.append("按实际起手门槛核对到账顺序，不能用起手后的收入证明能施放。")
    short = shortfall_window(check)
    if not short:
        return
    energy["status"] = "failed"
    need = max(short["required"], short.get("amount") or 0)
    energy["first_gap"] = {"cycle": short["cycle"], "t": short["t"], "required": need,
                           "before": round(short["before"], 6), "deficit": round(short["deficit"], 6)}
    # Distinguish simultaneous debits without copying user-controlled labels.
    who = [i for i, row in enumerate(model["characters"]) if row.get("id") == short["character"]]
    debtor = ""
    if len(who) == 1:
        energy["character_index"] = who[0]
        debtor = f"动作轴角色表第{who[0]+1}人"
    scope = "按登记的平均产球情景" if average else "按登记回能"
    facts.append(f"{scope}，{debtor}在{short['t']}秒扣能前有{round(short['before'], 6)}/{need}，"
                 f"差{round(short['deficit'], 6)}。")
    if not late and links and not links["issues"] and (probe := _probe(plan, check, short, window, fps)):
        energy["probe"] = probe
        _describe(probe, facts, guidance)
    elif receipt := short["next_unverified_credit"]:
        facts[-1] += f"后续{receipt['t']}秒登记的接球尚未验证。"
