"""Single-target ordinary reaction clocks. Times are integer engine ticks."""
from __future__ import annotations

from .rotation_port import TICKS

ORDINARY_TYPES = ("overload", "superconduct", "electro_charged", "burning", "quicken", "aggravate", "spread",
                  "bloom", "hyperbloom", "burgeon")
DAMAGE_ELEMENTS = {"overload": "pyro", "superconduct": "cryo", "electro_charged": "electro", "burning": "pyro"}


def deadline(state):
    return min((clock["next"] for clock in state.ordinary_clocks.values()), default=None)


def _damage(runtime, reaction, time, sequence=0):
    kind = reaction["type"]
    component = f"{reaction['run_id']}:{kind}:damage:{time}:{sequence}"
    runtime.generated_events.append({"type": "ordinary_reaction_damage", "event_id": component,
        "time_tick": time, "t": time / TICKS, "reaction_type": kind, "element": DAMAGE_ELEMENTS[kind],
        "owner": reaction["owner"], "target_id": reaction["target_id"], "action_id": reaction["action_id"],
        "parent_event_id": reaction["parent_event_id"], "reaction_id": reaction["id"],
        "reaction_run_id": reaction["run_id"], "source": reaction["source"]})


def _pulse(runtime, clock, time):
    state = runtime.multi_state
    reaction = clock["reaction"]
    kind = reaction["type"]
    if kind == "electro_charged":
        if not {"hydro", "electro"} <= state.auras.keys():
            return False
        for element in ("hydro", "electro"):
            state.consume(element, .4)
    elif "dendro" not in state.auras:
        return False
    _damage(runtime, reaction, time, clock["sequence"])
    clock["sequence"] += 1
    clock["next"] = time + (TICKS if kind == "electro_charged" else TICKS // 4)
    if kind == "burning" and time >= clock["next_pyro"]:
        state.add_or_refresh("pyro", 1, reaction["run_id"], reaction["owner"])
        clock["next_pyro"] = time + 2 * TICKS
    return True


def advance(runtime, time):
    state = runtime.multi_state
    for key, clock in list(state.ordinary_clocks.items()):
        if clock["next"] != time:
            continue
        if "reaction" not in clock or not _pulse(runtime, clock, time):
            del state.ordinary_clocks[key]


def committed(contact, reaction):
    """Start a clock only for the ordinary branch actually committed by the router."""
    kind = reaction["type"]
    state, runtime = contact.state, contact.runtime
    time = runtime.time
    if kind in ("overload", "superconduct"):
        key = f"icd:{kind}:{reaction['owner']}"
        window = state.ordinary_clocks.get(key)
        limit = 1 if kind == "overload" else 2
        if window is None:
            window = state.ordinary_clocks[key] = {"next": time + TICKS // 2, "hits": 0}
        if window["hits"] < limit:
            _damage(runtime, reaction, time, window["hits"])
            window["hits"] += 1
        if kind == "superconduct":
            state.ordinary_clocks["physical_res_down"] = {"next": time + 12 * TICKS, "parent": reaction["run_id"]}
    elif kind in ("electro_charged", "burning"):
        clock = state.ordinary_clocks.get(kind)
        if clock is None:
            clock = state.ordinary_clocks[kind] = {"reaction": reaction, "sequence": 0,
                "next": time + TICKS // 4, "next_pyro": time + TICKS // 4}
            if kind == "electro_charged":
                _pulse(runtime, clock, time)
        else:
            clock["reaction"] = reaction


def resolve(contact):
    """Handle ordinary-only pairs before the legacy amplifying fallback."""
    state, element, row = contact.state, contact.element, contact.row
    time, gu = contact.runtime.time, float(contact.gu)
    quicken = state.ordinary_clocks.get("quicken")
    burning = state.ordinary_clocks.get("burning")
    if ((quicken and element not in ("dendro", "electro", "cryo")) or
            (burning and element not in ("dendro", "pyro"))):
        raise contact.pending_error("ordinary_reaction_mixed_contact",
            "此接触会穿透燃烧或激化状态。请提供该时点的实际元素反应和后继元素底。",
            row["event_id"], {"trigger_element": element, "target_id": row["target_id"]})
    if quicken and element in ("dendro", "electro"):
        kind = "spread" if element == "dendro" else "aggravate"
        opposite = "electro" if element == "dendro" else "dendro"
        opposite_aura = state.auras.get(opposite)
        reaction = contact.runtime.multi_reaction(row, kind, "quicken", 0, gu)
        reaction["reaction_element"] = element
        reactions = [reaction]
        if opposite_aura:
            used = state.consume(opposite, gu)
            state.ordinary_clocks["quicken"] = {"next": time + round((6 + 5 * used) * TICKS)}
            reactions.append(contact.runtime.multi_reaction(row, "quicken", opposite, used, gu, index=1))
        else:
            state.add_or_refresh(element, gu, row["event_id"], row["character"])
        contact.publish(reactions)
        return True
    for kind, elements in (("overload", ("pyro", "electro")), ("quicken", ("electro", "dendro")),
                           ("burning", ("pyro", "dendro"))):
        if element not in elements:
            continue
        opposite = next(e for e in elements if e != element)
        if opposite not in state.auras:
            continue
        if set(state.auras) - set(elements):
            raise contact.pending_error("ordinary_reaction_priority_required", "多个元素底同时能反应，请核对实际反应顺序。",
                row["event_id"], {"trigger_element": element, "auras": sorted(state.auras)})
        aura = contact.route((opposite,))[0]
        before, owner = aura["remaining_gu"], aura.get("source_owner")
        used = 0 if kind == "burning" else state.consume(opposite, gu)
        reaction = contact.runtime.multi_reaction(row, kind, opposite, used, gu, aura_owner=owner)
        contact.route_step(0, status="reacted", skip_reason=None, consumed_gu=used, aura_gu_before=before,
                           aura_gu_after=before-used, trigger_gu_before=gu, trigger_gu_after=max(0., gu-used))
        if kind == "quicken":
            state.ordinary_clocks["quicken"] = {"next": time + round((6 + 5 * used) * TICKS)}
        elif kind == "burning":
            state.add_or_refresh(element, gu, row["event_id"], row["character"])
        committed(contact, reaction)
        contact.publish([reaction])
        return True
    return False
