"""Causal HP/Bond ledger. Caller owns queue, attributes and rule activation."""
from __future__ import annotations

import copy
import math
import operator
from collections import defaultdict

from genshin_engine.attribute_ledger import AttributeLedgerError

_COMPARE = {"lt": operator.lt, "le": operator.le, "eq": operator.eq,
            "ge": operator.ge, "gt": operator.gt}


def health_signature(states):
    return {cid:{key:value for key,value in state.items() if key not in ('revision','last_event_id')}
            for cid,state in states.items()}


def health_outcome_matches(outcome, receipt):
    delta = receipt.get("actual_hp_delta", 0)
    return {"hp_changed": delta != 0, "hp_gained": delta > 0, "hp_lost": delta < 0,
            "bond_cleared": receipt.get("bond_absorbed", 0) > 0,
            "overheal": receipt.get("overheal", 0) > 0}[outcome]


def finite(value, label, *, positive=False):
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0 or positive and value == 0:
        raise AttributeLedgerError("health_value_invalid", f"{label}必须为有限{'正' if positive else '非负'}数", label)
    return value


class HealthRuntime:
    def __init__(self, declaration, template):
        self.declaration = copy.deepcopy(declaration)
        self.states, self.trace = {}, []
        self.revival_cooldowns = {}
        self.followups = defaultdict(list)
        self.followup_evidence = {}
        self.followup_cooldowns = {}
        for row in declaration["events"]:
            if cause := row.get("after"):
                self.followups[cause["event_id"]].append(row)
        chars = {c['id']: c for c in template['characters']}
        for row in declaration['characters']:
            cid = row['id']
            maximum = finite(chars[cid]['stats'].get('hp'), f'{cid}.max_hp', positive=True)
            self.states[cid] = {'max_hp': maximum, 'current_hp': finite(maximum*row['initial_hp_fraction'], f'{cid}.current_hp'),
                'bond': finite(maximum*row['initial_bond_fraction'], f'{cid}.bond'), 'hp_gained':0.0, 'hp_lost':0.0,
                'hp_change_fraction':0.0, 'overheal':0.0, 'bond_cleared':0.0,
                'last_event_id':None, 'revision':0}
        self.policies = {r['id']:r for r in declaration['characters']}

    def snapshot(self):
        return copy.deepcopy(self.states)

    def record_followups(self, parent, receipt, time):
        for row in self.followups.get(parent["id"], ()):
            cause = row["after"]
            matches = health_outcome_matches(cause["outcome"], receipt)
            reason = "matched" if matches else "condition_not_met"
            if matches and "cooldown_group" in cause:
                key = (row.get("source_character",row["character"]), cause["cooldown_group"])
                ready, original = self.followup_cooldowns.get(key, (0, None))
                # A single trigger may heal several teammates under the same clock.
                if time < ready and original != parent["run_id"]:
                    reason = "cooldown"
                else:
                    self.followup_cooldowns[key] = (time + round(cause["cooldown_seconds"]*1_000_000), parent["run_id"])
            self.followup_evidence[(parent["origin"],row["id"])] = {
                "parent_event_id": parent["id"], "parent_run_id": parent["run_id"],
                "outcome": cause["outcome"], "source_time_tick":time, "reason":reason}

    def boundary(self, time=0):
        state = health_signature(self.states)
        active = [(key, clock) for key, clock in sorted(self.revival_cooldowns.items()) if clock[0] > time]
        pending = sorted((rid, value["parent_event_id"], time-value["source_time_tick"]) for
                         (_,rid),value in self.followup_evidence.items() if value["reason"]=="matched")
        cooldowns = sorted((actor, group, ready-time) for (actor,group),(ready,_) in self.followup_cooldowns.items() if ready>time)
        if active or pending or cooldowns:
            state = {"characters": state, "revival_cooldowns": [
                {"source": key[0], "group": key[1], "remaining_ticks": clock[0] - time}
                for key, clock in active]}
            if pending:
                state["pending_followups"] = pending
            if cooldowns:
                state["followup_cooldowns"] = cooldowns
        return state

    def sync_maximum(self, cid, maximum, *, event_id, time):
        maximum = finite(maximum, f'{cid}.max_hp', positive=True)
        before = self.states[cid]
        if maximum == before['max_hp']:
            return None
        state = copy.deepcopy(before)
        ratio = maximum / before['max_hp']
        p = self.policies[cid]
        state['current_hp'] = min(maximum, state['current_hp'] * ratio if p['max_hp_change_policy'] == 'preserve_fraction' else state['current_hp'])
        if p['bond_max_hp_policy'] == 'preserve_fraction':
            state['bond'] *= ratio
        state['max_hp'] = maximum
        return self._commit(cid, state, 'max_hp_sync', event_id, time, source=p['source'])

    def quantity(self, cid, quantity, states=None):
        state = (states if states is not None else self.states)[cid]
        if quantity == 'hp_fraction':
            return state['current_hp']/state['max_hp']
        if quantity == 'bond_fraction':
            return state['bond']/state['max_hp']
        return state[quantity]

    def expression(self, expr, owner, recipient, states=None):
        ids = list(self.states) if expr['subject'] == 'team' else [owner if expr['subject'] == 'owner' else recipient]
        raw = math.fsum(self.quantity(cid, expr['quantity'], states) for cid in ids)
        value = raw*expr['factor']+expr.get('add', 0)
        if not math.isfinite(value):
            raise AttributeLedgerError('health_value_invalid', '生命读数换算溢出', 'health_expression')
        return min(expr.get('max', math.inf), max(expr.get('min', -math.inf), value))

    def conditions(self):
        return {r['id']:_COMPARE[r['operator']](self.quantity(r['character'], r['quantity']), r['threshold'])
                for r in self.declaration['conditions']}

    def apply(self, event, amount, *, event_id, time):
        amount = finite(amount, 'health.amount')
        cid, operation = event['character'], event['operation']
        before = self.states[cid]
        state = copy.deepcopy(before)
        absorbed, overflow = 0.0, 0.0
        details = {}
        if operation == 'revive':
            actor, config = event['source_character'], event['revival']
            key = (actor, config['group'])
            cast = (event.get('origin', 0), event['action_id'])
            ready, previous, recipients = self.revival_cooldowns.get(key, (0, None, ()))
            if self.states[actor]['current_hp'] <= 0:
                reason = 'source_downed'
            elif state['current_hp'] > 0:
                reason = 'already_alive'
            elif previous == cast and cid in recipients:
                reason = 'already_revived_this_cast'
            elif previous != cast and time < ready:
                reason = 'revival_cooldown'
            else:
                reason = 'revived'
                state['current_hp'] = min(amount, state['max_hp'])
                if state['current_hp'] <= 0:
                    raise AttributeLedgerError('revival_amount', '复苏需要正的恢复量', event_id)
                from genshin_engine.mechanics_validation import _tick
                if previous != cast:
                    ready = time + _tick(config['cooldown_seconds'])
                    recipients = ()
                self.revival_cooldowns[key] = (ready, cast, (*recipients, cid))
            details = {'revival_status': reason, 'source_character': actor, 'next_ready_at': ready / 1_000_000}
        elif operation == 'heal':
            if (before['current_hp'] > 0 and 'external_heal_to_bond' in event
                    and event.get('source_character', cid) != cid):
                converted = amount * event['external_heal_to_bond']
                state['bond'] += converted
                details = {'converted_healing_to_bond': converted}
            elif before['current_hp'] > 0:
                if not event.get('bypass_bond', False):
                    absorbed = min(state['bond'], amount)
                    state['bond'] -= absorbed
                    state['bond_cleared'] += absorbed
                if event.get('allow_hp_restore', True):
                    restored = min(amount-absorbed, state['max_hp']-state['current_hp'])
                    state['current_hp'] += restored
                    overflow = amount-absorbed-restored
                    state['overheal'] += overflow
        elif operation in ('hp_loss','hp_damage'):
            floor = min(before['current_hp'], event.get('remaining_hp_floor', 0))
            state['current_hp'] = max(floor, state['current_hp']-amount)
        elif operation == 'bond_grant':
            state['bond'] += amount
        elif operation == 'bond_reduce':
            absorbed = min(state['bond'], amount)
            state['bond'] -= absorbed
            state['bond_cleared'] += absorbed
        elif operation == 'reset_counters':
            for key in ('hp_gained','hp_lost','hp_change_fraction','overheal','bond_cleared'):
                state[key] = 0.0
        else:
            raise AttributeLedgerError('health_operation_invalid', '未知生命操作', operation)
        delta = state['current_hp']-before['current_hp']
        state['hp_gained'] += max(0, delta)
        state['hp_lost'] += max(0, -delta)
        state['hp_change_fraction'] += abs(delta)/before['max_hp']
        return self._commit(cid, state, operation, event_id, time, source=event['source'],
                            requested_amount=amount, actual_hp_delta=delta, bond_absorbed=absorbed, overheal=overflow, **details)

    def _commit(self, cid, state, operation, event_id, time, **details):
        for key, value in state.items():
            if key not in ('last_event_id',):
                finite(value, f'{cid}.{key}')
        before = copy.deepcopy(self.states[cid])
        state['revision'] += 1
        state['last_event_id'] = event_id
        receipt = {'type':'health_change', 'character':cid, 'operation':operation,
                   'event_id':event_id, 'time_tick':time, 't':time/1_000_000,
                   'before':before, 'after':copy.deepcopy(state), **details}
        self.states[cid] = state
        self.trace.append(receipt)
        return receipt
