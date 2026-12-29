"""A same-tick handover in this run is an observation, never a task requirement."""
from __future__ import annotations

from genshin_engine.execution_control import check_execution_cancelled

from .action_evidence import _ability_conflict, _id, _unique
from .cast_comparison import action_lineage
from .requirement_evidence import _IGNORED, _integer, _Read, _time


def unregistered(notes):
    """Use the same supersession rules as the full action check, without building an index."""
    return not notes or not _Read(None, None, notes, None).records


class Handover:
    """Keep at most one candidate. Reuse progress' log and hit passes, no full hit index."""

    def __init__(self, package):
        self.result = package["result"]
        self.rotation = package["plan"]["rotation_model"]
        self.graph = self.result["damage_explanations"]
        window = self.result.get("damage_report_window")
        self.eligible = (self.graph.get("status") == "complete" and
                         (window is None and not self.rotation.get("damage_report") or
                          window and window.get("status") == "complete" and window.get("excluded_hit_count") == 0)
                         and len(self.rotation["actions"]) <= 256 and len(self.rotation["abilities"]) <= 256
                         and len(self.result["hits"]) <= 2048
                         and len(self.result["rotation_check"]["event_log"]) <= 2048)
        self.pair = self.tail = self.sample = self.target = None

    def starts(self, log):
        """Return all ordinary progress starts, collecting only a directly ordered equal-time pair."""
        prior = current = None
        starts = []
        for i, row in enumerate(log):
            if i % 128 == 0:
                check_execution_cancelled()
            if row.get("source_cycle", row.get("cycle")) != 0:
                continue
            if row.get("type") == "action":
                prior, current = current, row
                if row.get("status") == "passed":
                    starts.append(row)
                continue
            direct = row.get("type") == "special_reaction_operation"
            if (not direct and row.get("type") != "mechanics_hit") or (
                    direct and not row.get("special_reaction_damage_request")):
                continue
            if self.tail is not None:
                if row.get("action_id") == self.pair[0]["action_id"]:
                    self.eligible = False
                continue
            if (not prior or not current or
                    row.get("status") != ("executed" if direct else "passed") or
                    row.get("action_id") != prior.get("action_id") or prior.get("status") != "passed" or
                    current.get("status") != "passed" or prior.get("character") != current.get("character") or
                    current.get("action_type_id") not in ("action.dash", "action.jump")
                    or prior.get("action_type_id") in _IGNORED or
                    row["t"] != current["t"] or not _integer(row["order"]) or not _integer(current["order"]) or
                    row["order"] <= current["order"]):
                continue
            self.pair = prior, current
            self.tail = row
        if self.pair:
            self.actions = _unique(self.rotation["actions"])
            self.abilities = _unique(self.rotation["abilities"])
            for row in self.pair:
                key = _id(row["action_id"])
                action = self.actions[key]
                ability = self.abilities[action["ability_id"]]
                if (sum(other.get("action_id") == key for other in starts) != 1
                        or ability.get("character") != row["character"]
                        or ability.get("action_type_id") != row["action_type_id"]
                        or (action["start"], action["order"]) != (row["t"], row["order"])
                        or (action.get("repeat") or {}).get("mode", "once") != "once"):
                    self.eligible = False
            previous, following = self.pair
            self.eligible = (self.eligible and previous["action_id"] != following["action_id"] and
                             previous["t"] < following["t"] <= self.actions[previous["action_id"]]["occupation_end"])
        return starts

    def hit(self, i, hit):
        """A late, ambiguous or untraceable member makes this observation unavailable."""
        event = self.graph["events"][hit["explanation_ref"]]
        source = self.graph["sources"][event["source_ref"]]
        prior = self.pair[0]
        if source.get("action_id") != prior["action_id"]:
            if not _id(source.get("action_id")):
                self.eligible = False
            return
        ability = action_lineage(hit, event, source, self.actions, self.abilities)
        if (not ability or _ability_conflict(ability, source) or not _id(source.get("target_id"))
                or source.get("target_id") != hit.get("target_id", source["target_id"])
                or self.target and self.target != source["target_id"]
                or not prior["t"] <= hit["t"] <= self.tail["t"]):
            self.eligible = False
            return
        self.target = source["target_id"]
        if hit["t"] == self.tail["t"]:
            direct = self.tail["type"] == "special_reaction_operation"
            key = source.get("source_event_id") if direct else event.get("event_id")
            if self.sample or not _id(key) or key != self.tail["run_id" if direct else "id"]:
                self.eligible = False
                return
            self.sample = (i, source["target_id"])

    def candidate(self):
        if not self.eligible or not self.sample or (tick := _time(self.tail["t"])) is None:
            return
        prior, current = self.pair
        return {"reason": "action_observation", "state": "check", "facts": {
            "evidence_type": "observed", "actor": prior["character"], "previous_action": prior["action_id"],
            "action": current["action_id"], "previous_op": prior["action_type_id"], "op": current["action_type_id"],
            "prior_us": tick, "current_us": tick, "prior_order": self.tail["order"],
            "current_order": current["order"], "hit_index": self.sample[0], "target_id": self.sample[1]}}
