"""Rebind a reviewed historical engine build when the user requests a draft update."""
from genshin_engine.special_handler_registry import resolved_handler_binding, validate_resolved_handler_binding


_REGISTRY_104 = "2a589dc09a140e98e0551f5e01a99cab66d20ec6c7b0b1591aa42852cc6f622f"
_HANDLERS_104 = {
    "lunar_bloom": "d3f0235f19d5c3357e63637a3dc158d38589fa8957c71b99eafe5be38395c3b4",
    "lunar_crystallize": "e23335de52450b365b5d5c53e336227f1353936ad3e97e95c16a2745947f7ab8",
    "lunar_electro": "9f10653c10c99605671759dda97a09759a50c0085e056c350e7aec1ac2d34043",
    "stellar_superconduct": "d562f0849d043c288d36212dfe8883c4deed636435861143ec861ef54b58c1a6",
    "stellar_swirl": "33c000e4caee1e5b4410a12060f08a4f93e9d7ceba6cf5987480439faacf9b50",
}


def refresh_reviewed_bindings(draft):
    model = (draft.get("mechanics_model") or {}).get("special_reaction_model") or {}
    changes = []
    for family, old in (model.get("handler_bindings") or {}).items():
        if family not in _HANDLERS_104 or validate_resolved_handler_binding(old, family=family):
            continue
        if old["registry_fingerprint"] != _REGISTRY_104 or old["handler_fingerprint"] != _HANDLERS_104[family]:
            continue
        current = resolved_handler_binding(family)
        changed = {key for key in current if old.get(key) != current[key]}
        if changed and changed <= {"registry_fingerprint", "handler_fingerprint"}:
            model["handler_bindings"][family] = current
            changes.append({"family": family, "previous": old, "current": current})
    return changes
