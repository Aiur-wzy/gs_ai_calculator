"""Stage an isolated DB with its existing, verified public App release envelope for acceptance."""

import argparse
import hashlib
import json
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from genshin_app.database_bootstrap import (
    LIVE_MANIFEST_FILENAME,
    LIVE_PAIR_MANIFEST_FILENAME,
)
from genshin_app.product_release_index import (
    LIVE_PAIR_PROOF_FILENAME,
    validate_live_pair_proof,
)
from genshin_app.release_pair_trust import build_trust_verifier
from genshin_app.version import (
    APP_RELEASE_ID,
    DATABASE_RELEASE_ID,
    DATABASE_RELEASE_TRUST_KEYS,
)


def stage(index, source, output):
    envelope = json.loads(index.read_bytes())
    rows = [
        row
        for row in envelope["pairs"]
        if row["pair_manifest"]["app"]["app_release_id"] == APP_RELEASE_ID
        and row["database_manifest"]["database_release_id"] == DATABASE_RELEASE_ID
    ]
    if len(rows) != 1:
        raise ValueError("Expected one published combination for this baseline")
    signed = rows[0]
    pair = signed["pair_manifest"]
    manifest = signed["database_manifest"]
    validate_live_pair_proof(
        signed,
        pair,
        manifest,
        trust_verifier=build_trust_verifier(DATABASE_RELEASE_TRUST_KEYS),
    )
    output.mkdir(parents=True, exist_ok=False)
    database = output / "genshin.db"
    shutil.copyfile(source, database)
    with database.open("rb") as handle:
        if (
            hashlib.file_digest(handle, "sha256").hexdigest()
            != manifest["database"]["sha256"]
        ):
            raise ValueError("Selected database differs from the signed release")
    for name, value in (
        (LIVE_MANIFEST_FILENAME, manifest),
        (LIVE_PAIR_MANIFEST_FILENAME, pair),
        (LIVE_PAIR_PROOF_FILENAME, signed),
    ):
        with (output / name).open("x", encoding="utf-8") as handle:
            json.dump(value, handle, ensure_ascii=False)
    print(pair["release_pair_id"], database)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("index", "source", "output"):
        parser.add_argument("--" + flag, type=Path, required=True)
    stage(**vars(parser.parse_args()))
