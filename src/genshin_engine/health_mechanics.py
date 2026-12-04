"""Health adapter into the existing mechanics clock, attributes and rules."""
from __future__ import annotations

import copy
import math

from genshin_engine.attribute_ledger import AttributeLedgerError
from genshin_engine.health_runtime import finite


def validate_health_declarations(model):
    from genshin_engine.mechanics_validation import _tick
    from genshin_engine.registry import BENEFIT_TYPES
    from genshin_engine.rotation_port import rotation_issue
    issues = []
    health = model.get('health_model')
    expressions = [(rule, effect) for rule in model['rules'] for effect in rule['effects']
                   if isinstance(effect['value'], dict) and effect['value'].get('kind') == 'health']
    continuous = [r for r in model['rules'] if r['trigger'].get('event') == 'health_state']
    if health is None:
        if expressions or continuous or any(r['trigger'].get('event') == 'health_change' for r in model['rules']):
            issues.append(rotation_issue('health_model_missing', '生命表达式及触发需要health_model。', 'health_model'))
        return issues
    if continuous:
        conditions = {row["id"]: row["character"] for row in health["conditions"]}
        initial = {row["rule_id"]: row for row in model["initial_state"]["rules"]}
        for rule in continuous:
            state = initial.get(rule["id"], {})
            if conditions.get(rule["trigger"]["condition"]) != rule["owner"]:
                issues.append(rotation_issue("health_state_rule", "请选择持有者已登记的生命条件。", rule["id"]+".trigger.condition"))
            if (rule["beneficiaries"] != {"mode": "self", "scope": "locked"}
                    or rule["stacking"] != {"max": 1, "add": 1, "policy": "refresh"}
                    or any(rule.get(key) for key in ("quota", "resource_gate", "resource_damage", "resources"))):
                issues.append(rotation_issue("health_state_rule", "持续生命收益作用于自身一层。需要事件扣费或发放资源时可另建触发规则。", rule["id"]))
            if any(rule["timing"][key] != 0 for key in ("duration", "delay", "cooldown")) or state.get("instances") or state.get("cooldown_remaining"):
                issues.append(rotation_issue("health_state_rule", "持续生命收益随生命账生效。延迟、持续和冷却均填零，初始实例留空。", rule["id"]+".timing"))
            for effect in rule["effects"]:
                value = effect["value"]
                if (effect["domain"] != "self" or effect.get("filter") or not BENEFIT_TYPES.get(effect["benefit_type_id"])
                        or BENEFIT_TYPES[effect["benefit_type_id"]].get("stat") == "hp"
                        or (isinstance(value, dict) and (value.get("kind") != "health" or value["sample"] != "current"))):
                    issues.append(rotation_issue("health_state_rule", "请选择自身的常数收益或当前生命读数，生命上限需由独立来源决定。", rule["id"]+"."+effect["id"]))
    for group in ('characters', 'conditions', 'events'):
        for row in health[group]:
            if row['status'] == 'pending':
                issues.append(rotation_issue('health_source_pending', '生命输入来源尚未确定。', row['id'], severity='pending'))
    parents = {row["id"]:row for row in health["events"]}
    cooldowns = {}
    for row in health['events']:
        try:
            _tick(row['t'])
            if cause := row.get("after"):
                parent = parents.get(cause["event_id"])
                if (not parent or parent["repeat"] != row["repeat"]
                        or (parent["t"],parent["order"]) >= (row["t"],row["order"])):
                    issues.append(rotation_issue("health_followup_source",
                        "后继生命事件需要同一轮次内严格更早的来源生命事件；同刻请指定先后次序。",
                        row["id"]+".after.event_id", source_event_id=cause["event_id"]))
                if ("cooldown_group" in cause) != ("cooldown_seconds" in cause):
                    issues.append(rotation_issue("health_followup_cooldown","请同时填写后继效果的冷却组和秒数。",row["id"]+".after"))
                elif "cooldown_seconds" in cause:
                    ticks = _tick(cause["cooldown_seconds"])
                    key = (row.get("source_character",row["character"]),cause["cooldown_group"])
                    if cooldowns.setdefault(key,ticks) != ticks:
                        issues.append(rotation_issue("health_followup_cooldown","同一施治者的共用冷却组须使用同一冷却时长。",row["id"]+".after"))
        except ValueError as exc:
            issues.append(rotation_issue('time_precision', str(exc), row['id']))
        repeat = row['repeat']
        cycles = repeat.get('cycles', [])
        if (repeat['mode'] == 'cycles' and (not cycles or len(cycles) != len(set(cycles)))) or (repeat['mode'] != 'cycles' and 'cycles' in repeat):
            issues.append(rotation_issue('repeat', '生命事件的重复轮次必须非空且不重复；其他模式不填写cycles。', row['id']))
    for rule, effect in expressions:
        info = BENEFIT_TYPES.get(effect['benefit_type_id'], {})
        if (info.get('stat') == 'hp' and info.get('zone') in ('stat_add', 'stat_pct')
                and effect['value']['sample'] == 'current'
                and effect['value']['quantity'] in ('current_hp', 'max_hp', 'hp_fraction', 'bond', 'bond_fraction')):
            issues.append(rotation_issue('health_feedback_ambiguous',
                '当前生命依赖最大生命，不能同时用当前生命反向定义最大生命；请指定trigger或event取样断开反馈。', rule['id']))
    return issues


def read_health_expression(runtime, expr, owner, recipient, *, instance=None, snapshot=None, event=None):
    health = runtime.health_runtime
    if health is None:
        raise AttributeLedgerError('health_model_missing', '生命读数需要health_model', 'health_model')
    sample = snapshot
    if expr['sample'] == 'trigger':
        sample = (instance or {}).get('trigger_snapshot')
    elif expr['sample'] == 'event':
        context = event if event is not None else getattr(runtime, 'health_event_context', {})
        sample = runtime.snapshots.get((context.get('origin', 0), expr['event_id']))
    states = sample.get('health') if sample else None
    if expr['sample'] != 'current' and states is None:
        raise AttributeLedgerError('health_frame_missing', '生命取样事件尚未执行，不能改用当前生命', 'health_model', status='pending')
    return health.expression(expr, owner, recipient, states)


def current_stat(runtime, cid, stat):
    if runtime.attribute_runtime and runtime.attribute_runtime.supports_read(stat):
        return runtime.attribute_runtime.read(cid, 'total', runtime.snapshot(), stat=stat)['value']
    from genshin_engine.attribute_stats import STATS
    return runtime.ordinary_panel(cid, None, defer_stats=tuple(s for s in STATS if s != stat))[0].get(stat)


def update_health_conditions(runtime, event):
    """Keep continuous benefits in the same state that hit and cast snapshots read."""
    values = runtime.health_runtime.conditions()
    runtime.conditions.update(values)
    for rule in runtime.health_state_rules:
        condition = rule["trigger"]["condition"]
        instances = runtime.state[rule["id"]]["instances"]
        if bool(instances) == values[condition]:
            continue
        from genshin_engine.rotation_port import TICKS
        if values[condition]:
            instance = {"beneficiaries": [rule["owner"]], "expires": [None], "continuous_health": True,
                "instance_id": f"{rule['id']}:{event['run_id']}", "quota": {},
                "trigger_time": runtime.time, "trigger_snapshot": None, "layer_snapshots": [None],
                "origin": event["origin"], "event_id": event["id"]}
            if runtime.attribute_runtime:
                instance["attribute_layers"] = runtime.new_attribute_layers(1)
            instances.append(instance)
        else:
            instance = instances.pop()
        runtime.trace.append({"type": "health_state_effect", "rule_id": rule["id"], "source_id": rule["source_id"],
                              "condition": condition, "active": values[condition], "event_id": event["id"],
                              "instance_id": instance["instance_id"], "beneficiaries": [rule["owner"]],
                              "cycle": event["origin"], "time_tick": runtime.time, "t": runtime.time/TICKS})


def sync_health(runtime, event):
    health = runtime.health_runtime
    if health is None:
        return
    # Freeze all reads before committing resizes: no party iteration-order effect.
    maxima = {cid:current_stat(runtime, cid, 'hp') for cid in health.states}
    before = health.snapshot()
    trace_mark, runtime_mark = len(health.trace), len(runtime.trace)
    changed = False
    try:
        for cid, value in maxima.items():
            receipt = health.sync_maximum(cid, value, event_id=event['run_id'], time=runtime.time)
            if receipt:
                changed = True
                runtime.trace.append(copy.deepcopy(receipt))
        if changed:
            if runtime.attribute_runtime:
                runtime.attribute_runtime.stage(event, 'pre')
            # Detect an indirect health -> other attribute -> max HP feedback.
            # No iterative solver and no silently reused previous-event answer.
            for cid, value in maxima.items():
                actual = current_stat(runtime, cid, 'hp')
                if not math.isclose(actual, value, rel_tol=1e-12, abs_tol=1e-9):
                    raise AttributeLedgerError('health_feedback_ambiguous',
                        '生命上限同步后反向改变了自身属性依赖；请对生命输入指定trigger/event取样。', cid)
    except Exception:
        health.states = before
        del health.trace[trace_mark:]
        del runtime.trace[runtime_mark:]
        raise
    update_health_conditions(runtime, event)


def handle_health_event(runtime, ev, row, payload):
    health = runtime.health_runtime
    if health is None:
        raise AttributeLedgerError('health_model_missing', '生命事件没有所属生命模型', ev['id'])
    cid = payload['character']
    evidence = None
    if cause := payload.get("after"):
        evidence = health.followup_evidence.pop((ev["origin"],ev["id"]), {
            "parent_event_id":cause["event_id"],"outcome":cause["outcome"],"reason":"source_not_executed"})
        if evidence["reason"] != "matched":
            row.update(status="skipped", health_followup=evidence)
            runtime.trace.append({"type":"health_followup_skipped","event_id":ev["id"],
                                  "cycle":ev["origin"],"time_tick":runtime.time,**evidence})
            return runtime.queue
    event = {'id':ev['id'], 'run_id':ev['run_id'], 'origin':ev['origin'],
             'event':'health_change', 'character':cid, 'action_id':payload.get('action_id'),
             'health_operation':payload['operation'], 'conditions':dict(runtime.conditions)}
    runtime.phase(event, 'pre', ev)
    sync_health(runtime, ev)
    source = payload.get('source_character', cid)
    def term_amount(term):
        basis = term['basis']
        if basis == 'flat':
            raw = 1
        elif basis.startswith('source_'):
            raw = current_stat(runtime, source, basis.removeprefix('source_'))
        else:
            raw = health.quantity(cid, basis)
        return finite(raw, 'health.basis') * term['factor'] + term.get('add', 0)

    terms = payload['amount']
    amount = math.fsum(term_amount(term) for term in (terms, *terms.get('additional_terms', ())))
    healing_sample = {}
    if payload['operation'] == 'heal':
        multiplier = payload.get('healing_multiplier')
        if isinstance(multiplier, dict):
            multiplier = read_health_expression(runtime, multiplier, source, cid, event=event)
        elif multiplier is None:
            # Select the actual caster and recipient independently, including self-healing.
            outgoing = current_stat(runtime, source, 'healing_bonus') or 0
            incoming = current_stat(runtime, cid, 'incoming_healing_bonus') or 0
            multiplier = 1 + outgoing + incoming
            healing_sample.update(outgoing_bonus=outgoing, incoming_bonus=incoming)
        healing_sample.update(source_character=source, base_amount=amount,
                              healing_multiplier=finite(multiplier, 'health.healing_multiplier'))
        amount *= multiplier
    runtime.count_event('health_change')
    receipt = health.apply({**payload, "origin": ev["origin"]}, amount, event_id=ev['run_id'], time=runtime.time)
    receipt.update(healing_sample)
    if evidence:
        receipt["followup"] = evidence
    receipt['cycle'] = ev['origin']
    runtime.trace.append(copy.deepcopy(receipt))
    update_health_conditions(runtime, ev)
    if health.states[cid]['current_hp'] == 0 and health.declaration.get("knockout_mode") != "track":
        raise AttributeLedgerError('health_depleted',
            '当前生命已归零。如需继续，启用 health_model.knockout_mode=track，并安排存活角色行动或复苏。', cid, status='pending')
    event.update(conditions=dict(runtime.conditions), health_receipt=copy.deepcopy(receipt))
    runtime.phase(event, 'post', ev)
    health.record_followups(ev, receipt, runtime.time)
    # A health-triggered max-HP buff takes effect after the heal/loss that
    # triggered it, and before the next queued hit. Resizing is not healing.
    sync_health(runtime, ev)
    if ev['id'] in runtime.snapshot_ids:
        runtime.snapshots[(ev['origin'], ev['id'])] = runtime.observed_snapshot(event)
    row.update(status='executed', health=copy.deepcopy(receipt))
    return runtime.queue


def validate_health_bindings(model, template, rotation):
    health = model.get('health_model')
    if health is None:
        return []
    issues = []
    from genshin_engine.rotation_port import rotation_issue
    def issue(message, path, **details):
        issues.append(rotation_issue('health_binding_invalid', message, path, **details))
    chars = {c['id']:c for c in template['characters']}
    ids = [r['id'] for r in health['characters']]
    if len(ids) != len(set(ids)) or not ids or not set(ids) <= chars.keys():
        issue('生命模型的角色必须属于队伍且不能重复。', 'health_model.characters')
    for r in health['characters']:
        if r['initial_hp_fraction'] == 0 and health.get("knockout_mode") != "track":
            issues.append(rotation_issue('health_depleted',
                '开场生命为零。如题面包含倒下与复苏，请启用 health_model.knockout_mode=track 并填写队友的复苏事件。', r['id'], severity='pending'))
        if r['id'] in chars:
            try:
                finite(chars[r['id']]['stats'].get('hp'), r['id']+'.hp', positive=True)
            except AttributeLedgerError:
                issue('生命模型角色必须提供正的最大生命面板。', 'health_model.characters', character=r['id'])
    conditions = [r['id'] for r in health['conditions']]
    explicit = {r['condition'] for r in model['condition_events']}
    if len(set(conditions)) != len(conditions) or set(conditions) & explicit:
        issue('自动生命条件不可重复或被手工条件覆盖。', 'health_model.conditions')
    for r in health['conditions']:
        if r['character'] not in ids:
            issue('生命条件角色未登记。', 'health_model.conditions', condition=r['id'])
    actions = {r['id']:r for r in rotation['actions']}
    abilities = {ability["id"]: ability for ability in rotation["abilities"]}
    for r in health['events']:
        if r["operation"] == "revive":
            action = actions.get(r.get("action_id"), {})
            actor = r.get("source_character")
            if (health.get("knockout_mode") != "track" or "revival" not in r or actor not in ids
                    or actor == r["character"] or abilities.get(action.get("ability_id"), {}).get("character") != actor):
                issue("复苏须启用倒下状态，绑定存活队友的来源动作并指定复苏冷却。", r["id"])
        elif "revival" in r:
            issue("仅复苏事件使用 revival 设置。", r["id"])
        if r['character'] not in ids or r.get('source_character', r['character']) not in chars:
            issue('生命事件的受益者或来源角色未登记。', r['id'])
        if 'action_id' in r and r['action_id'] not in actions:
            issue('生命事件的来源动作不存在。', r['id'])
        if 'action_id' in r and r['action_id'] in actions:
            a = actions[r['action_id']]
            if (r['t'],r['order']) <= (a['start'],a['order']) or r['repeat'] != a['repeat']:
                issue('生命事件须晚于来源动作，并使用同一重复范围。', r['id'])
        if r['operation'] != 'heal' and any(k in r for k in ('healing_multiplier','bypass_bond','allow_hp_restore','external_heal_to_bond')):
            issue('只有治疗事件可声明治疗修正。', r['id'])
        multiplier = r.get('healing_multiplier')
        if isinstance(multiplier, dict):
            if multiplier['sample'] == 'trigger' or (multiplier['sample'] == 'event') != ('event_id' in multiplier):
                issue('治疗倍率可取当时生命或明确事件快照。', r['id']+'.healing_multiplier')
            if multiplier['subject'] == 'owner' and r.get('source_character', r['character']) not in ids:
                issue('治疗倍率所读取的来源角色须登记生命状态。', r['id']+'.healing_multiplier')
            if multiplier.get('min', -math.inf) > multiplier.get('max', math.inf):
                issue('治疗倍率下限大于上限。', r['id']+'.healing_multiplier')
        if r['operation'] not in ('hp_loss','hp_damage') and 'remaining_hp_floor' in r:
            issue('只有耗血或扣血事件可声明最低剩余生命。', r['id'])
        if r['operation'] == 'reset_counters' and r['amount'] != {'basis':'flat','factor':0}:
            issue('清空累计不携带数值变化；amount须为flat、factor=0。', r['id'])
    for rule in model['rules']:
        for effect in rule['effects']:
            expr = effect['value']
            if isinstance(expr, dict) and expr.get('kind') == 'health':
                if expr['subject'] == 'owner' and rule['owner'] not in ids:
                    issue('生命表达式的提供者未登记。', rule['id'])
                if expr['subject'] == 'recipient' and not set(chars) <= set(ids):
                    issue('受益者生命表达式需要登记全部可能的队伍角色。', rule['id'])
    return issues
