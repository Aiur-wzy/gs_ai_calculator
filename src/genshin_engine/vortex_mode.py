"""Area-scoped conversion and aftermath from committed casts and vortex events."""
from __future__ import annotations

from .rotation_port import TICKS


class VortexModes:
    def __init__(self, declarations):
        self.sources = {row["id"]: row for row in declarations}
        self.states = {key: {"convert_until": -1, "exists": False, "roaming": False, "after_until": -1}
                       for key in self.sources}

    def cast(self, action, time):
        for key, source in self.sources.items():
            if action not in source["action_ids"]:
                continue
            state = self.states[key]
            state["convert_until"] = time + round(source["duration_seconds"] * TICKS)
            if state["exists"]:
                state["roaming"] = True

    def observe(self, event):
        if event.get("reaction_type") != "stellar_swirl" or event.get("type") != "special_reaction_state":
            return
        for key, source in self.sources.items():
            if source["area_id"] != event.get("area_id"):
                continue
            state, time = self.states[key], event["time_tick"]
            if event.get("operation") in ("create_or_upgrade_vortex", "create_vortex_from_packet",
                                           "advance_existing_vortex_from_packet_child"):
                state["exists"] = True
                state["roaming"] |= time < state["convert_until"]
            elif event.get("operation") == "detonate_vortex":
                if state["roaming"]:
                    state["after_until"] = time + round(source["after_seconds"] * TICKS)
                state.update(exists=False, roaming=False)

    def matches(self, selector, time, *, spawning=False):
        state = self.states[selector["source_id"]]
        active = state["roaming"] or time < state["after_until"] or spawning and time < state["convert_until"]
        return bool(active) == (selector["mode"] == "roaming")
