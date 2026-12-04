"""Replay the previously reviewed source bindings into a new QA copy of the 120 s plan."""

import argparse
import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
from genshin_app.equipment.composer import apply_data_update


def prepare(database, output):
    review = json.loads(
        (
            ROOT
            / "docs/pm/audits/2026-12-01-engine-effect-corrections/long-axis-review.json"
        ).read_bytes()
    )
    raw = (ROOT / "plans" / (review["plan"] + ".plan.json")).read_bytes()
    if hashlib.sha256(raw).hexdigest() != review["input_sha256"] or review["changed"]:
        raise ValueError("Long fixture source no longer matches its reviewed baseline")
    draft = apply_data_update(json.loads(raw), database)
    plan = draft["plan"]
    bindings = {row["binding_id"]: row for row in plan["effect_bindings"]}
    wanted = set(review["rebound"])
    for requirement in draft["effect_requirements"]:
        key = requirement["binding_id"]
        if key not in wanted:
            continue
        refs = requirement["source_refs"]
        if not refs or any(
            ref["upstream_commit"] != review["upstream_commit"] for ref in refs
        ):
            raise ValueError("Equipment source changed; a new review is required")
        binding = bindings[key]
        binding["source_refs"] = refs
        binding["source_fingerprint"] = binding["coverage"]["source_fingerprint"] = (
            requirement["source_fingerprint"]
        )
        wanted.remove(key)
    if wanted:
        raise ValueError("Some equipment sources were not rebound")
    with output.open("x", encoding="utf-8", newline="\n") as handle:
        json.dump(
            plan, handle, ensure_ascii=False, sort_keys=True, separators=(",", ":")
        )
    print(hashlib.sha256(output.read_bytes()).hexdigest())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    prepare(**vars(parser.parse_args()))
