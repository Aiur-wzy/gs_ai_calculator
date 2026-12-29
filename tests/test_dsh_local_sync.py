"""No GUI, network, signing keys or installed profiles needed."""

import argparse
import gzip
import hashlib
import json
import runpy
from pathlib import Path

import pytest

from scripts import dsh_local_sync as sync


def identity(content):
    return {"size_bytes": len(content), "sha256": hashlib.sha256(content).hexdigest()}


def test_official_carrier_qualification_selects_the_reviewed_input_for_each_generation(tmp_path):
    from genshin_app.equipment.calculation_wire import calculated_package_bytes

    script = sync.REPO / "plugins/dsh-genshin/scripts/qualify-official.py"
    select = runpy.run_path(str(script))["qualification_input"]
    for database, commit in (
        ("db-7.2.54-r1", "770b88c8baccce9ff8923f5fbc95978671342232"),
        ("db-7.3.50-r1", "4919a2dd6159828a24b9b9f82e60eac1fee29245"),
        ("db-7.3.52-r1", "c8358b0778556b0b2fa4797281b9f9142d673ea1"),
    ):
        sample = select(sync.REPO, database, None)
        assert sample.parent == sync.REPO / "plugins/dsh-genshin/client-src/sample"
        native = json.loads(sample.read_bytes())
        archive = sample.with_name(sample.name.replace(".plan.json", ".calculated.json.gz"))
        payload = gzip.decompress(archive.read_bytes())
        report = json.loads(payload)
        assert calculated_package_bytes(report["calculated"]) == payload
        assert report["calculated"]["plan"]["equipment_inputs"] == native["equipment_inputs"]
        assert {m["data_version"]["upstream_commit"] for m in native["equipment_inputs"].values()} == {commit}
        bindings = native["effect_bindings"]
        assert len(bindings) == 4
        for binding in bindings:
            assert {ref["upstream_commit"] for ref in binding["source_refs"]} == {commit}
            assert binding["source_fingerprint"] == binding["coverage"]["source_fingerprint"]
    with pytest.raises(ValueError, match="--plan"):
        select(sync.REPO, "other", None)
    explicit = tmp_path / "custom.plan.json"
    explicit.touch()
    assert select(sync.REPO, "other", explicit) == explicit.resolve()


@pytest.mark.parametrize("outcome", ("released", "busy", "occupied", "other"))
def test_worker_rename_handles_short_locks_without_clobbering(tmp_path, monkeypatch, outcome):
    stage, dest = tmp_path / "stage", tmp_path / "worker"
    stage.mkdir()
    waits = []
    rename = Path.rename

    def locked(path, target):
        if waits and outcome == "released":
            return rename(path, target)
        if outcome == "occupied":
            dest.mkdir()
        error = PermissionError("fixture")
        error.winerror = 5 if outcome != "other" else 87
        raise error

    monkeypatch.setattr(Path, "rename", locked)
    monkeypatch.setattr(sync.time, "sleep", waits.append)
    if outcome == "released":
        sync.finish_worker(stage, dest)
        assert dest.exists() and not stage.exists() and len(waits) == 1
    else:
        with pytest.raises(FileExistsError if outcome == "occupied" else PermissionError):
            sync.finish_worker(stage, dest)
        assert stage.exists() and dest.exists() == (outcome == "occupied")
        assert len(waits) == {"busy": 8, "other": 0, "occupied": 1}[outcome]


@pytest.fixture
def staging(tmp_path, monkeypatch):
    content = b"SQLite fixture for the staging boundary"
    source = tmp_path / "input.sqlite.gz"
    source.write_bytes(gzip.compress(content))
    pair = {"channel": "stable", "app": {"app_release_id": sync.APP_RELEASE_ID,
                                       "app_version": sync.APP_VERSION},
            "release_pair_id": sync.RELEASE_PAIR_ID}
    manifest = {"database_release_id": sync.DATABASE_RELEASE_ID, "database": identity(content)}
    proof = {"pair_manifest": pair, "database_manifest": manifest,
             "artifacts": {"database": identity(source.read_bytes())}}
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    monkeypatch.setattr(sync, "ROOT", tmp_path)
    monkeypatch.setattr(sync, "select_proof", lambda _: proof)

    def checked(value, selected_pair, selected_manifest, **kwargs):
        if value != proof or selected_pair != pair or selected_manifest != manifest:
            raise ValueError("unexpected proof")

    monkeypatch.setattr(sync, "validate_live_pair_proof", checked)
    return source, proof, scratch, tmp_path / "databases" / sync.DATABASE_RELEASE_ID


def test_copy_once_and_reverify_before_reuse(staging):
    source, proof, scratch, directory = staging
    assert sync.prepare_database(scratch, None, source) == proof
    assert {p.name for p in directory.iterdir()} == sync.DB_FILES
    sqlite = directory / "genshin.db"
    initial = sqlite.stat()
    assert sync.prepare_database(scratch, None, None) == proof
    assert sqlite.stat().st_mtime_ns == initial.st_mtime_ns
    sqlite.write_bytes(b"x" * initial.st_size)
    with pytest.raises(ValueError, match="differs"):
        sync.prepare_database(scratch, None, source)
    assert sqlite.read_bytes() == b"x" * initial.st_size


@pytest.mark.parametrize("invalid", ["wrong-gzip", "wrong-sqlite", "too-long", "too-short"])
def test_failed_stage_never_publishes_a_database(staging, invalid):
    source, proof, scratch, directory = staging
    if invalid == "wrong-gzip":
        source.write_bytes(b"bad")
    elif invalid == "wrong-sqlite":
        proof["database_manifest"]["database"]["sha256"] = "0" * 64
    else:
        proof["database_manifest"]["database"]["size_bytes"] += 1 if invalid == "too-short" else -1
    with pytest.raises(ValueError):
        sync.prepare_database(scratch, None, source)
    assert not directory.exists()


def test_normal_reader_lock_allows_reuse_but_never_a_payload(staging):
    source, proof, scratch, directory = staging
    sync.prepare_database(scratch, None, source)
    lock = directory / ".genshin.db.write.lock"
    lock.write_bytes(b"\x00")
    assert sync.check_database(directory) == proof
    assert lock.read_bytes() == b"\x00"
    lock.write_bytes(b"bad")
    with pytest.raises(ValueError, match="lock marker"):
        sync.check_database(directory)


def test_lock_marker_must_be_read_and_never_replaced(tmp_path):
    import os
    import threading

    from genshin_db.locking import file_lock

    path = tmp_path / "marker"
    path.write_bytes(b"\x00")
    identity = path.stat().st_ino
    ready, release = threading.Event(), threading.Event()

    def hold():
        with file_lock(path):
            ready.set()
            release.wait(timeout=5)

    thread = threading.Thread(target=hold)
    thread.start()
    try:
        assert ready.wait(timeout=3)
        if os.name == "nt":
            with pytest.raises(PermissionError, match="still unreadable"):
                sync._verify_marker(path, timeout=0)
        threading.Timer(0.1, release.set).start()
        sync._verify_marker(path, timeout=2)
    finally:
        release.set()
        thread.join()
    assert path.stat().st_ino == identity
    path.write_bytes(b"x")
    with pytest.raises(ValueError, match="lock marker"):
        sync._verify_marker(path)


def test_sidecars_and_pair_are_all_required(staging):
    source, _, scratch, directory = staging
    sync.prepare_database(scratch, None, source)
    stale = directory / "genshin.db-wal"
    stale.touch()
    with pytest.raises(ValueError, match="exactly three"):
        sync.check_database(directory)
    stale.unlink()
    (directory / sync.LIVE_PAIR_MANIFEST_FILENAME).write_text("{}", encoding="utf-8")
    with pytest.raises(ValueError, match="unexpected proof"):
        sync.check_database(directory)


def test_disk_shortage_stops_before_copy(staging, monkeypatch):
    source, _, scratch, directory = staging
    monkeypatch.setattr(sync.shutil, "disk_usage", lambda _: argparse.Namespace(free=1))
    with pytest.raises(ValueError, match="space"):
        sync.prepare_database(scratch, None, source)
    assert not directory.exists() and not list(scratch.iterdir())


def test_in_place_worker_rebuild_is_refused(tmp_path):
    target = tmp_path / "old"
    target.mkdir()
    with pytest.raises(FileExistsError):
        sync.freeze(tmp_path, target)
    assert not list(target.iterdir())
    for wrong in ("", "..", str(tmp_path), "../dev", "nested/name", "host.tgz", "x" * 49):
        with pytest.raises(argparse.ArgumentTypeError):
            sync.name_arg(wrong)


def test_external_config_is_read_only_and_never_chooses_a_user_profile(tmp_path):
    config = sync.desktop_config(tmp_path / "worker", tmp_path / "db" / "genshin.db")
    assert set(config) == {"worker", "updates"}
    assert config["updates"] == {"networkDisabled": True}
    assert config["worker"]["args"] == ["--immutable-database"]
    assert Path(config["worker"]["command"]).parent == tmp_path / "worker"


def test_strictly_local_worker_inventory(tmp_path):
    (tmp_path / "_internal").mkdir()
    stamp = tmp_path / "_internal/dsh-worker-build.txt"
    stamp.write_text("unverified", encoding="ascii")
    with pytest.raises(ValueError, match="build ID"):
        sync.worker_manifest(tmp_path, "sources")
    stamp.write_text("worker-" + "0" * 32, encoding="ascii")
    (tmp_path / "GenshinDSHWorker.exe").write_bytes(b"stub")
    files = sync.worker_manifest(tmp_path, "sources")["inventory"]
    assert {row["path"] for row in files} == {"_internal/dsh-worker-build.txt", "GenshinDSHWorker.exe"}
    assert all(len(row["sha256"]) == 64 for row in files)


def test_unsigned_index_cannot_prepare_a_local_database(tmp_path):
    index = tmp_path / "index.json"
    index.write_text(json.dumps({"pairs": []}), encoding="utf-8")
    with pytest.raises(ValueError):
        sync.select_proof(index)
