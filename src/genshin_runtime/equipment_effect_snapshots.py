"""Reviewed, node-scoped mappings for source-driven equipment compilers."""
from __future__ import annotations

import json
import re
from functools import lru_cache
from importlib import resources

from .normalization import Profile


COMMIT = "770b88c8baccce9ff8923f5fbc95978671342232"
AFFIX_IDS = {"target_state": 2140011, "reaction_benefit": 2150021,
             "burst_damage": 2150070, "burst_team_attack": 2150071}


@lru_cache(maxsize=8)
def _snapshot_resource(prefix, commit):
    if not isinstance(commit, str) or not re.fullmatch("[0-9a-f]{40}", commit):
        return {}
    suffix = "7254" if commit == COMMIT and prefix == "equipment_effects" else commit
    filename = f"{prefix}_{suffix}.json"
    path = resources.files("genshin_runtime").joinpath("resources", filename)
    return json.loads(path.read_text("utf-8")) if path.is_file() else {}


def _recipes(commit):
    return _snapshot_resource("equipment_effects", commit)


def character_recipes(commit):
    return _snapshot_resource("character_effects", commit)


@lru_cache(maxsize=8)
def reviewed_character_commits(section):
    candidates = resources.files("genshin_runtime").joinpath("resources").iterdir()
    return sorted(m[1] for path in candidates
                  if (m := re.fullmatch(r"character_effects_([0-9a-f]{40})\.json", path.name))
                  and section in character_recipes(m[1]))


def recipe(bundle, name):
    source = bundle.get("source") if isinstance(bundle, dict) else None
    if isinstance(source, dict) and name in AFFIX_IDS and source.get("affix_id") == AFFIX_IDS[name]:
        return _recipes(source.get("upstream_commit")).get(name)
    return None


def compiler_profile(bundle, name, previous):
    current = recipe(bundle, name)
    if not current:
        return previous
    nodes = current["nodes"]
    changed = dict(commit=bundle["source"]["upstream_commit"], fields=current["fields"], types=current["types"])
    if name == "target_state":
        target = {}
        for kind, node in nodes.items():
            target[kind + "_source_path"] = node["source_path"]
            if kind == "affix":
                target["affixes"] = [{"pointer": node["json_pointer"], "node_sha256": node["node_sha256"]}]
            else:
                target[kind + "_pointer"] = node["json_pointer"]
                target[kind + "_node_sha256"] = node["node_sha256"]
        changed.update(target=target, admission={"equivalent_complete_nodes": nodes, "fixture": current["equivalent_fixture"]},
                       raw_modifiers=current.get("raw_modifiers", "PGMKHCKJIKM"),
                       raw_mixins=current.get("raw_mixins", "BGPBLBIFCEG"))
    else:
        changed.update(admission=nodes, mapping_evidence={"parent_checks": list(nodes)})
    path_key = "source_path" if name == "target_state" else "path"
    changed["files"] = [{path_key: node["source_path"], "workspace_source_sha256": node["source_sha256"],
                         "git_blob_sha256": node["source_sha256"]} for node in nodes.values()]
    return {**previous, **changed}


def burst_mapping(bundle, normalizer, digest):
    """Only supplement fields on the complete reviewed burst modifier and its writer."""
    name = "burst_damage" if (bundle.get("affix") or {}).get("record", {}).get("affixId") == 2150070 else "burst_team_attack"
    data = recipe(bundle, name)
    if not data or len(bundle.get("abilities", ())) != 1:
        return normalizer
    nodes = data["nodes"]
    for kind, entry, payload in (("ability", bundle["abilities"][0], "payload"), ("talent", bundle.get("talent"), "operations"),
                                 ("affix", bundle.get("affix"), "record")):
        row = nodes[kind]
        if (not isinstance(entry, dict) or any(entry.get(k) != row[k] for k in ("source_path", "source_sha256", "json_pointer"))
                or digest(entry.get(payload)) != row["node_sha256"]):
            return normalizer
    return Profile("equipment-burst-effects", (bundle["source"]["upstream_commit"],),
                   {**normalizer.fields, **data["fields"]}, normalizer.types)
