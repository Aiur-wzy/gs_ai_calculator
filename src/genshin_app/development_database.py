"""Source-only pairing for a reviewed local DB ahead of the signed release.

Never changes the frozen App, the update feed or the stable build inputs.
The manifest selects the expected identity. Admission still verifies the
actual SQLite, local receipt, component policy and migration journal.
"""
from pathlib import Path

from genshin_app.paths import is_frozen
from genshin_db.release_profile import (
    DatabaseReleaseError, load_database_release_manifest, manifest_fingerprint,
)

PREVIEW_MANIFEST = "163cd3ea196ab0170c38c625a857f183c2037d449a9350fc5f31a63c89821a2f"
PREVIEW_PAIR = "dev-1.0.8-db-7.3.52-r1"


def matches_preview(manifest):
    return (not is_frozen() and manifest is not None and manifest.get("channel") == "dev"
            and manifest_fingerprint(manifest) == PREVIEW_MANIFEST)


def local_preview(directory: Path):
    """For diagnostics and cache identity only. This cannot admit a database."""
    if is_frozen():
        return None
    path = directory / "database-live-manifest.json"
    try:
        if path.stat().st_size > 1024 * 1024:
            return None
        manifest = load_database_release_manifest(path)
    except (OSError, DatabaseReleaseError):
        return None
    return manifest if matches_preview(manifest) else None
