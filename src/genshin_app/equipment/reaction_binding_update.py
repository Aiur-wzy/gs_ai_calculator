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


# Fingerprints recorded in the 1.0.5 native double-Cryo plans. Migration is
# opt-in via the draft update command and cannot grant a party capability.
_REVIEWED_BINDINGS = {
    _REGISTRY_104: _HANDLERS_104,
    # Development snapshot with field-only direct damage, before after-swirl support.
    "f7cb96f2016c35100c4a59dbc0c35f1c348a4ea3d8cd11eb6798e1fec9c67354": {
        "stellar_superconduct": "f8cb03af5786cf4b0063e12da852c976971b5e63ded392c85cdd8b4e617457f7",
        "stellar_swirl": "15a17b81b3676e4ba651a88c93233b2d1161d6d47a3b19c1d3bc436d05f9236d",
        "lunar_electro": "e8edeb0150e6eaf481ab2cfec0087c49ca04649b3e58ba19a3e2b91aef71cefb",
        "lunar_bloom": "0b54192dfbebd3c73b5b93ceb58a07cb762d029fa6bb54e1dcb315007fba5793",
        "lunar_crystallize": "3436bb7f1899936d0db4340baaaec682ae3e47cf0a4ce538b0b76834d73cdf93",
    },
    "2e282cd0e4779075734906bac1ab2886367e3c60bc9a5f90ebd9e6c00518dcdb": {
        "stellar_superconduct": "9eddfd42561551e30d5f5cf2b4cd0cc9fb4eb456f0d6dd10783796d330ed96e2",
    },
}


def refresh_reviewed_bindings(draft):
    model = (draft.get("mechanics_model") or {}).get("special_reaction_model") or {}
    changes = []
    for family, old in (model.get("handler_bindings") or {}).items():
        if family not in _HANDLERS_104 or validate_resolved_handler_binding(old, family=family):
            continue
        if old["handler_fingerprint"] != _REVIEWED_BINDINGS.get(old["registry_fingerprint"], {}).get(family):
            continue
        current = resolved_handler_binding(family)
        changed = {key for key in current if old.get(key) != current[key]}
        if changed and changed <= {"registry_fingerprint", "handler_fingerprint"}:
            model["handler_bindings"][family] = current
            changes.append({"family": family, "previous": old, "current": current})
    return changes
