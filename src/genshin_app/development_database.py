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

PREVIEW_MANIFEST = "57546f4b961ba05f02058b4f6dbef67cae0d17e1f22b551608d485d714b06e4a"
PREVIEW_PAIR = "dev-1.0.7-db-7.3.50-r1"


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
