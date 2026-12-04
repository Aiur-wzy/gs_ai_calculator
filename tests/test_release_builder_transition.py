from __future__ import annotations

import hashlib
from datetime import UTC, datetime, timedelta

import pytest

from genshin_app.product_release_index import canonical
from genshin_db.release_profile import (
    PAIR_MANIFEST_FILENAME,
    DatabaseReleaseError,
    create_release_pair_manifest,
)
from scripts import build_dist
from tests.test_product_release_index import _signed, _verify, releases  # noqa: F401


@pytest.mark.parametrize(("case", "reason"), [
    ("valid_signed_baseline", None),
    ("missing_baseline", "predecessor_not_immediate"),
    ("wrong_pinned_bytes", "legacy_update_index_sha256_mismatch"),
    ("retired_signing_key", "index_signature_untrusted"),
    ("occupied_pair_sequence", "legacy_update_index_bridge_invalid"),
    ("baseline_has_target_database", "legacy_update_index_bridge_invalid"),
])
def test_exact_stable_builder_only_reserves_the_bridge_with_a_verified_public_baseline(
    tmp_path, monkeypatch, releases, case, reason,  # noqa: F811
):
    _, _, documents, _, payload = releases
    predecessor = documents[2, 2]["pair_manifest"]
    database = documents[2, 2]["database_manifest"]
    pair = create_release_pair_manifest(
        database, release_pair_id="pair-product-3-2", pair_sequence=6, pair_policy="exact",
        app_release_id="app-product-3", app_version="1.0.4", app_artifact_manifest_sha256="c" * 64,
        released_at=datetime.now(UTC).isoformat(),
    )
    predecessor_path = tmp_path / PAIR_MANIFEST_FILENAME
    predecessor_raw = canonical(predecessor)
    predecessor_path.write_bytes(predecessor_raw)
    deployed = documents[1, 2] if case == "baseline_has_target_database" else documents[1, 1]
    if case == "occupied_pair_sequence":
        signed_payload = {key: value for key, value in deployed.items() if key != "signature"}
        signed_payload["pair_manifest"] = {**deployed["pair_manifest"], "pair_sequence": 4}
        deployed = _signed(signed_payload)
    legacy = _signed({
        **payload, "pairs": [deployed], "apps": payload["apps"][:1],
        "latest_app_release_id": deployed["pair_manifest"]["app"]["app_release_id"],
        "latest_database_release_id": deployed["database_manifest"]["database_release_id"],
        "expires_at": (datetime.now(UTC) - timedelta(minutes=1)).isoformat(),
    })
    legacy_raw = canonical(legacy)
    legacy_path = tmp_path / "stable-latest.json"
    legacy_path.write_bytes(legacy_raw)
    pinned = hashlib.sha256(legacy_raw).hexdigest()
    if case == "missing_baseline":
        legacy_path = pinned = None
    elif case == "wrong_pinned_bytes":
        pinned = "f" * 64
    elif case == "retired_signing_key":
        legacy["signature"]["key_id"] = "retired"
        raw_with_retired_key = canonical(legacy)
        legacy_path.write_bytes(raw_with_retired_key)
        pinned = hashlib.sha256(raw_with_retired_key).hexdigest()
    monkeypatch.setattr(build_dist, "build_trust_verifier", lambda _keys: _verify)

    def admit():
        return build_dist._load_accepted_predecessor_pair(
            predecessor_path, workspace_root=tmp_path, build_root=tmp_path / "build", dist_root=tmp_path / "dist",
            pair_manifest=pair, database_manifest=database, expected_sha256=hashlib.sha256(predecessor_raw).hexdigest(),
            allow_database_upgrade=True, app_only_bridge_from_to=(4, 6),
            legacy_update_index_path=legacy_path, expected_legacy_update_index_sha256=pinned,
        )

    if reason is not None:
        with pytest.raises(DatabaseReleaseError, match=reason):
            admit()
    else:
        assert admit() == predecessor
        assert legacy_path.read_bytes() == legacy_raw
