"""Bounded evidence for particle generation. Never simulate dispatch from a path."""
from __future__ import annotations

from genshin_db.runtime_catalog import dumps, resolve_pointer, walk

from .runtime_fragments import MAX_FRAGMENT, short_text


def _scalar_fields(node, *keys):
    return {k: node[k] for k in keys if k in node and
            (type(node[k]) in (bool, int, float) or short_text(node[k]))}


def _fragment(source, pointer, context):
    return {**context, "action": "fragment", "definition_id": source["definition"]["definition_id"],
            "relative_pointer": pointer, "max_bytes": MAX_FRAGMENT}


def _ancestors(payload, pointer):
    """Return containing objects, retaining the chosen branch and its polarity."""
    parts = pointer.split("/")
    for depth in range(1, len(parts)):
        base = "/".join(parts[:depth])
        node = resolve_pointer(payload, base)
        if isinstance(node, dict):
            yield base, node, parts[depth]


def _branch(payload, pointer, owner, context):
    gates = []
    focus = pointer
    for base, node, branch in _ancestors(payload, pointer):
        if branch not in ("successActions", "failActions", "failureActions", "elseActions"):
            continue
        if not gates:
            focus = base
        gate = {**_scalar_fields(node, "$type", "chance"), "branch": branch}
        for key in ("targetPredicates", "predicates"):
            if key in node:
                raw = node[key]
                if len(dumps(raw).encode("utf-8")) <= 768:
                    gate[key] = raw
                else:
                    gate["conditions_omitted"] = True
        gates.append(gate)
    if len(focus) > 2048:
        return {"fragment_omitted": True}
    return {"fragment_request": _fragment(owner, focus, context), "gates": gates[:3],
            "more_gates": len(gates) > 3}


def trigger_evidence(origin, context):
    parent, op = origin["parent"], origin["operation"]
    owner = origin.get("owner") or parent
    payload = owner["payload"]
    result = {"ability": short_text(payload.get("abilityName")), "dispatch": "not_evaluated",
              "operation": _scalar_fields(op["raw"], "doOffStage")}
    relative = op["raw_pointer"][len(parent["json_pointer"]):]
    if len(relative) <= 2048:
        result["generation"] = _branch(parent["payload"], relative, parent, context)
    if not origin.get("owner"):
        return result
    path = parent["json_pointer"][len(owner["json_pointer"]):].split("/")
    if len(path) != 3 or path[1] != "modifiers":
        return result
    name = path[2].replace("~1", "/").replace("~0", "~")
    if not short_text(name):
        return result
    result["modifier"] = {"name": name, **_scalar_fields(parent["payload"], "duration", "stacking", "isUnique")}
    # Positive writes only. In particular a ByNot(ByHasModifier(...)) test
    # of the same name must not produce another apparent source of particles.
    writers = []
    for pointer, node in walk(payload):
        if (not isinstance(node, dict) or node.get("$type") not in ("ApplyModifier", "AttachModifier")
                or node.get("modifierName") != name):
            continue
        if len(writers) >= 3 or len(pointer) > 2048:
            result["truncated"] = True
            break
        writers.append({"path": pointer, **_scalar_fields(node, "$type", "doOffStage"),
                        **_branch(payload, pointer, owner, context)})
    result["local_writers"] = writers
    return result
