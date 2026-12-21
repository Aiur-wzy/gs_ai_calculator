"""No real user profile, desktop launch, provider, network or release channel."""
import io
import json
import os
import sqlite3
import subprocess
import tarfile
import tempfile
from pathlib import Path

import pytest
import yaml

from scripts import dsh_local_delivery as delivery
from scripts import dsh_local_desktop as desktop
from scripts import dsh_local_sync as sync
from scripts import dsh_local_upgrade as upgrade


def worker(root, name):
    directory = root / name
    directory.mkdir()
    (directory / "GenshinDSHWorker.exe").write_bytes(name.encode())
    (directory / "genshin.db").write_bytes(name.encode() * 8)
    internal = directory / "_internal"
    internal.mkdir()
    (internal / "dsh-worker-build.txt").write_text("worker-" + "0" * 32)
    (internal / "runtime.dll").write_bytes(b"library")
    manifest = {"database_release_id": "test-db", "database": {"sha256": sync.digest(directory / "genshin.db"),
                                                              "size_bytes": (directory / "genshin.db").stat().st_size}}
    sync.write_json(directory / sync.LIVE_MANIFEST_FILENAME, manifest)
    sync.write_json(directory / sync.LIVE_PAIR_MANIFEST_FILENAME, {"app": {"app_version": "1"}})
    sync.write_json(directory / sync.LIVE_PAIR_PROOF_FILENAME, {"synthetic": True})
    return sync.desktop_config(directory, directory / "genshin.db")["worker"]


@pytest.fixture
def fixture(tmp_path, monkeypatch):
    home = tmp_path / "synthetic-home"
    profile = home / "profiles/desktop"
    installed = profile / "node_modules" / desktop.BUNDLE
    installed.mkdir(parents=True)
    (profile / "node_modules/other").mkdir()
    (profile / "node_modules/other/data").write_bytes(b"untouched")
    (installed / "package.json").write_text(json.dumps({"name": desktop.BUNDLE, "version": "old"}))
    (installed / "host.mjs").write_bytes(b"old host")
    manifest = {"dsh": {"profile": {"bundles": ["first", desktop.BUNDLE, "other"]}},
                "dependencies": {desktop.BUNDLE: "file:old.tgz", "other": "1.0.0"}}
    (profile / "package.json").write_text(json.dumps(manifest))
    lock = {"importers": {".": {"dependencies": {desktop.BUNDLE: {}, "other": {}}}},
            "packages": {"other": {"version": 1}}, "snapshots": {}}
    (profile / "pnpm-lock.yaml").write_text(json.dumps(lock))
    (profile / "pnpm-workspace.yaml").write_text("nodeLinker: hoisted\n")
    state = tmp_path / "domain"
    state.mkdir()
    (state / "sentinel").write_bytes(b"fixture")
    previous = worker(tmp_path, "previous")
    config = {"stateDir": str(state), "worker": previous, "updates": {"channel": "stable"}}
    rows = [{"id": "other", "config": {"flag": True}}, {"id": "genshin-calculator", "config": config}]
    patch = "# 保留注释\r\n" + yaml.safe_dump(rows, sort_keys=False).replace("\n", "\r\n") + "# end\r\n"
    (profile / upgrade.PATCH).write_bytes(patch.encode("utf-8-sig"))
    path = tmp_path / "candidate.tgz"
    package = {"name": desktop.BUNDLE, "version": "0.1.0-local.test"}
    contents = {"package.json": json.dumps(package).encode(), "host.mjs": b"current host"}
    with tarfile.open(path, "w:gz") as tar:
        for key, data in contents.items():
            entry = tarfile.TarInfo("package/" + key)
            entry.size = len(data)
            tar.addfile(entry, io.BytesIO(data))

    def manager(destination, archive):
        assert destination != profile and destination.parent == profile.parent and archive == str(path)
        assert (destination / upgrade.PATCH).read_bytes() == b"[]\n"
        manifest["dependencies"][desktop.BUNDLE] = "file:" + path.as_posix()
        (destination / "package.json").write_text(json.dumps(manifest))
        for key, data in contents.items():
            (destination / "node_modules" / desktop.BUNDLE / key).write_bytes(data)

    def probe(selected, build, *, previous=False):
        assert previous and selected["command"].endswith("GenshinDSHWorker.exe")
        return {"version": "1", "build": build, "database": "test-db", "catalog": "fixture"}

    monkeypatch.setattr(upgrade, "stopped", lambda: None)
    monkeypatch.setattr(upgrade, "manager", manager)
    monkeypatch.setattr(sync, "validate_live_pair_proof", lambda *args, **kwargs: {})
    monkeypatch.setattr(delivery, "probe", probe)
    ready = {"package": {"package": str(path), "version": package["version"]},
             "worker": worker(tmp_path, "候选 build"), "build": "candidate"}
    return profile, ready, state, previous


def test_precise_yaml_upgrade_rollback_and_new_work_survives(fixture):
    profile, ready, state, prior = fixture
    before = upgrade.inventory(profile)
    original = (profile / upgrade.PATCH).read_bytes()
    receipt = upgrade.install(profile, ready, "old")
    upgrade.verify(profile, ready)
    updated = (profile / upgrade.PATCH).read_bytes()
    assert updated.startswith(b"\xef\xbb\xbf# ") and updated.endswith(b"# end\r\n")
    assert updated.count(b"\r\n") == original.count(b"\r\n")
    assert yaml.safe_load(updated)[1]["config"]["worker"] == ready["worker"]
    assert upgrade.inventory(profile)["unrelated"] == before["unrelated"]
    assert (state / "sentinel").read_bytes() == b"fixture"
    (state / "sentinel").write_bytes(b"new work after upgrade")
    upgrade.rollback(profile, receipt["transaction"])
    assert upgrade.inventory(profile) == before
    assert yaml.safe_load((profile / upgrade.PATCH).read_bytes())[1]["config"]["worker"] == prior
    assert (state / "sentinel").read_bytes() == b"new work after upgrade"
    with pytest.raises(ValueError, match="changed since"):
        upgrade.rollback(profile, receipt["transaction"])


@pytest.mark.parametrize("fault", ["manager", "package", "unrelated", "workspace", "metadata"])
def test_failed_or_overbroad_staging_never_changes_original(fixture, fault, monkeypatch):
    profile, ready, state, _ = fixture
    before = upgrade.inventory(profile)
    real = upgrade.manager

    def broken(stage, archive):
        real(stage, archive)
        if fault == "manager":
            raise RuntimeError("interrupted")
        if fault == "metadata":
            (stage / "package.json").write_bytes(b"{}")
        if fault == "package":
            (stage / "node_modules" / desktop.BUNDLE / "host.mjs").write_bytes(b"tamper")
        if fault == "unrelated":
            (stage / "node_modules/other/data").write_bytes(b"tamper")
        if fault == "workspace":
            (stage / "pnpm-workspace.yaml").write_bytes(b"tamper")

    monkeypatch.setattr(upgrade, "manager", broken)
    with pytest.raises((ValueError, RuntimeError, KeyError)):
        upgrade.install(profile, ready, "old")
    assert upgrade.inventory(profile) == before
    assert (state / "sentinel").read_bytes() == b"fixture"
    assert not (profile / upgrade.TRANSACTIONS).exists()
    assert list(profile.parent.iterdir()) == [profile]
    assert not (profile / "lock").exists() and not (profile / "package.json.lock").exists()


@pytest.mark.parametrize("issue", ["managed", "app", "lock", "manager", "wrong_version", "override", "duplicate"])
def test_unsafe_profile_stops_before_package_operations(fixture, issue, monkeypatch):
    profile, ready, state, _ = fixture
    monkeypatch.setattr(upgrade, "manager", lambda *args: pytest.fail("unexpected install"))
    if issue == "managed":
        active = state / "dsh-genshin-runtime-v1"
        active.mkdir()
        with sqlite3.connect(active / "state.sqlite") as conn:
            conn.executescript("""CREATE TABLE state(k TEXT PRIMARY KEY,v TEXT);
                                INSERT INTO state VALUES('active','{"id":"managed"}');""")
    if issue == "app":
        def busy():
            raise RuntimeError("busy")
        monkeypatch.setattr(upgrade, "stopped", busy)
    if issue == "lock":
        (profile / "lock").write_text("1234")
    if issue == "manager":
        (profile / "package.json.lock").write_text("1234")
    if issue == "override":
        (profile.parent.parent / upgrade.PATCH).write_text("- id: genshin-calculator\n")
    if issue == "duplicate":
        with (profile / upgrade.PATCH).open("ab") as stream:
            stream.write(b"- id: genshin-calculator\n")
    before = upgrade.inventory(profile)
    with pytest.raises((ValueError, RuntimeError, FileExistsError)):
        upgrade.install(profile, ready, "wrong" if issue == "wrong_version" else "old")
    assert upgrade.inventory(profile) == before
    assert not (profile / upgrade.TRANSACTIONS).exists()
    if issue == "lock":
        assert (profile / "lock").read_text() == "1234"


@pytest.mark.parametrize("change", ["config", "worker", "backup", "dll", "db", *sorted(sync.DB_FILES - {"genshin.db"})])
def test_rollback_cannot_clobber_a_later_edit_or_restore_damaged_components(fixture, change):
    profile, ready, _, previous = fixture
    tx = upgrade.install(profile, ready, "old")["transaction"]
    if change == "config":
        with (profile / upgrade.PATCH).open("ab") as stream:
            stream.write(b"# changed after install")
    if change == "worker":
        Path(previous["command"]).write_bytes(b"changed")
    if change == "dll":
        (Path(previous["cwd"]) / "_internal/runtime.dll").unlink()
    if change == "db":
        Path(previous["database"]).write_bytes(b"changed")
    if change in sync.DB_FILES:
        (Path(previous["database"]).parent / change).write_bytes(b"changed")
    if change == "backup":
        (profile / upgrade.TRANSACTIONS / tx / "before/package.json").write_bytes(b"changed")
    before = upgrade.inventory(profile)
    with pytest.raises(ValueError):
        upgrade.rollback(profile, tx)
    assert upgrade.inventory(profile) == before


@pytest.mark.parametrize("later_edit", [*upgrade.META, "node_modules/other/data",
                                         "node_modules/added-plugin/package.json"])
def test_interrupted_recovery_preserves_later_writes_even_with_unchanged_patch(fixture, monkeypatch, later_edit):
    profile, ready, _, _ = fixture
    before = upgrade.inventory(profile)
    target = profile / later_edit
    previous = {}

    def conflict(*args):
        previous["patch"] = (profile / upgrade.PATCH).read_bytes()
        previous["content"] = target.read_bytes() if target.is_file() else None
        target.parent.mkdir(exist_ok=True)
        target.write_bytes(b"concurrent edit")
        raise RuntimeError("interrupted verification")

    monkeypatch.setattr(upgrade, "verify", conflict)
    with pytest.raises(RuntimeError, match="interrupted"):
        upgrade.install(profile, ready, "old")
    transaction, = (profile / upgrade.TRANSACTIONS).iterdir()
    if later_edit != upgrade.PATCH:
        assert (profile / upgrade.PATCH).read_bytes() == previous["patch"]
    assert target.read_bytes() == b"concurrent edit"
    later = upgrade.inventory(profile)
    with pytest.raises(ValueError, match="Unknown"):
        upgrade.rollback(profile, transaction.name, interrupted=True)
    assert upgrade.inventory(profile) == later
    if previous["content"] is None:
        target.unlink()
        target.parent.rmdir()
    else:
        target.write_bytes(previous["content"])
    upgrade.rollback(profile, transaction.name, interrupted=True)
    assert upgrade.inventory(profile) == before


def test_manager_cannot_claim_unrelated_dependency_written_during_staging(fixture, monkeypatch):
    profile, ready, _, _ = fixture
    original = upgrade.manager
    target = profile / "package.json"

    def concurrent(stage, archive):
        original(stage, archive)
        package = desktop.read(target)
        package["dependencies"]["other"] = "2.0.0"
        target.write_text(json.dumps(package))

    monkeypatch.setattr(upgrade, "manager", concurrent)
    with pytest.raises(ValueError, match="profile changed"):
        upgrade.install(profile, ready, "old")
    assert desktop.read(target)["dependencies"]["other"] == "2.0.0"
    assert upgrade.installed_version(profile) == "old"


@pytest.mark.parametrize("fault", ["parked", "metadata"])
def test_recognized_partial_swap_restores_automatically(fixture, monkeypatch, fault):
    profile, ready, _, _ = fixture
    before = upgrade.inventory(profile)
    original_rename, original_write = Path.rename, upgrade.atomic
    failures = []

    def rename(path, destination):
        if fault == "parked" and destination == profile / "node_modules" and not failures:
            failures.append(fault)
            raise RuntimeError("test failure between renames")
        return original_rename(path, destination)

    def write(path, data):
        original_write(path, data)
        if fault == "metadata" and path == profile / "package.json" and not failures:
            failures.append(fault)
            raise RuntimeError("test failure during metadata switch")

    monkeypatch.setattr(Path, "rename", rename)
    monkeypatch.setattr(upgrade, "atomic", write)
    with pytest.raises(RuntimeError, match="verified and restored"):
        upgrade.install(profile, ready, "old")
    assert failures == [fault] and upgrade.inventory(profile) == before


@pytest.mark.parametrize("when", ["before", "after"])
def test_rollback_requires_live_prior_worker_both_before_and_after_swap(fixture, monkeypatch, when):
    profile, ready, _, _ = fixture
    before = upgrade.inventory(profile)
    tx = upgrade.install(profile, ready, "old")["transaction"]
    after = upgrade.inventory(profile)
    original = delivery.probe
    calls = []

    def probe(*args, **kwargs):
        info = original(*args, **kwargs)
        calls.append(info)
        if len(calls) == (1 if when == "before" else 2):
            return {**info, "database": "wrong-database"}
        return info

    monkeypatch.setattr(delivery, "probe", probe)
    with pytest.raises(ValueError, match="qualified database"):
        upgrade.rollback(profile, tx)
    assert upgrade.inventory(profile) == (after if when == "before" else before)
    journal = desktop.read(profile / upgrade.TRANSACTIONS / tx / "journal.json")
    assert journal["status"] == ("installed" if when == "before" else "restoring")
    upgrade.rollback(profile, tx, interrupted=when == "after")
    assert upgrade.inventory(profile) == before


def test_late_profile_change_cannot_be_reported_as_restored(fixture, monkeypatch):
    profile, ready, _, _ = fixture
    tx = upgrade.install(profile, ready, "old")["transaction"]
    original = delivery.probe
    edited = profile / "node_modules/other/data"

    def concurrent(*args, **kwargs):
        if upgrade.installed_version(profile) == "old":
            edited.write_bytes(b"new changes")
        return original(*args, **kwargs)

    monkeypatch.setattr(delivery, "probe", concurrent)
    with pytest.raises(ValueError, match="final recovery check"):
        upgrade.rollback(profile, tx)
    assert desktop.read(profile / upgrade.TRANSACTIONS / tx / "journal.json")["status"] == "restoring"
    with pytest.raises(ValueError, match="Unknown module"):
        upgrade.rollback(profile, tx, interrupted=True)
    assert edited.read_bytes() == b"new changes"


@pytest.mark.skipif(os.name != "nt", reason="Windows desktop process guard")
@pytest.mark.parametrize("busy", ["DeepSeek Harness.exe", "GenshinDSHWorker.exe", "permission-error", None])
def test_process_guard_checks_only_exact_image_names_without_terminating_anything(monkeypatch, busy):
    queried = []

    def tasklist(argv, **kwargs):
        assert Path(argv[0]).name == "tasklist.exe"
        assert kwargs["creationflags"] == subprocess.CREATE_NO_WINDOW
        assert argv[1:-1] == ["/NH", "/FO", "CSV", "/FI"]
        image = argv[-1].removeprefix("IMAGENAME eq ")
        queried.append(image)
        output = f'"{image}","234","session","0","354 K"' if image == busy else "INFO: No tasks"
        return subprocess.CompletedProcess(argv, int(busy == "permission-error"), stdout=output.encode("ascii"))

    monkeypatch.setattr(subprocess, "run", tasklist)
    if busy:
        with pytest.raises(RuntimeError):
            upgrade.stopped()
    else:
        upgrade.stopped()
        assert len(queried) == 2
    assert set(queried) <= {"DeepSeek Harness.exe", "GenshinDSHWorker.exe"}


@pytest.mark.skipif(os.name != "nt" or not os.environ.get("DSH_UPGRADE_TEST_BUILD"),
                    reason="Opt in with a local build, official Windows carrier and archived alpha package")
def test_real_carrier_and_frozen_delivery_in_a_fresh_temporary_profile(monkeypatch):
    """The sole profile used here is created below the isolated build tree."""
    name = sync.name_arg(os.environ["DSH_UPGRADE_TEST_BUILD"])
    alpha = sync.REPO / "build/dsh-plugin-development/migration/genshin-calc-dsh-genshin-0.1.0-alpha.24.tgz"
    assert sync.digest(alpha) == "62c6d7b132ec5dd2d4b92bee4e05e77b6d963129d7cf6b25687eebf26c652630"
    parent = sync.ordinary(sync.ROOT / "desktops")
    parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="upgrade-test-", dir=parent) as temp:
        base = Path(temp)
        delivery.clean_environment(base)
        for directory in ("workspace", "domain", "store"):
            (base / directory).mkdir()
        desktop.node(base, desktop.HELPER, desktop.RUNTIME, "init")
        desktop.node(base, desktop.CLI, "plugin", "--profile", "desktop", "add", "--offline",
                     "--store-dir", base / "store", alpha)
        profile = desktop.profile_dir(base)
        assert profile.resolve().is_relative_to(parent)
        original = sync.desktop_config(sync.ROOT / "first-release/worker", sync.ROOT / "first-release/database/genshin.db")
        original.pop("updates")
        original["stateDir"] = str(base / "domain")
        patch = [{"id": "genshin-calculator", "config": original}]
        (profile / upgrade.PATCH).write_text(yaml.safe_dump(patch, sort_keys=False), encoding="utf-8")
        before = upgrade.inventory(profile)
        # No inspection of running user processes for this test-only profile.
        monkeypatch.setattr(upgrade, "stopped", lambda: None)
        source = ["--name", name, "--store", str(base / "standalone")]
        target = ["--dsh-home", str(base / "home")]
        ready = upgrade.main(["prepare", *source])
        assert ready == upgrade.main(["prepare", *source])
        with pytest.raises(ValueError, match="fingerprint mismatch"):
            upgrade.main(["install", *source, *target, "--expect", "0" * 64, "--from-version", "0.1.0-alpha.24"])
        assert upgrade.inventory(profile) == before
        args = [*source, *target, "--expect", ready["expect"]]
        change = ["install", *args, "--from-version", "0.1.0-alpha.24"]
        installed = upgrade.main(change)
        assert upgrade.main(["check", *args])["build"] == ready["build"]
        assert not list(profile.parent.glob("genshin-stage-*"))
        modules = profile / "node_modules"
        pnpm = yaml.safe_load((modules / ".modules.yaml").read_bytes())
        assert Path(pnpm["virtualStoreDir"]) == modules / ".pnpm"
        assert list(desktop.read(modules / ".pnpm-workspace-state-v1.json")["projects"]) == [str(profile)]
        transaction = profile / upgrade.TRANSACTIONS / installed["transaction"]
        identity = desktop.read(transaction / "journal.json")["previous_components"]["identity"]
        assert (identity["version"], identity["database"]) == ("1.0.4", "db-7.2.54-r1")
        resolved = json.loads(desktop.node(base, desktop.HELPER, desktop.RUNTIME, "check"))
        assert resolved["config"]["stateDir"] == original["stateDir"]
        for key in ("database", "cwd", "command"):
            assert Path(resolved["config"]["worker"][key]).is_relative_to(base / "standalone")
        (base / "domain/sentinel").write_bytes(b"work created after upgrade")
        upgrade.main(["rollback", *target, "--transaction", installed["transaction"]])
        assert desktop.read(transaction / "journal.json")["status"] == "restored"
        assert (base / "domain/sentinel").read_bytes() == b"work created after upgrade"
        assert upgrade.inventory(profile) == before
        assert json.loads(desktop.node(base, desktop.HELPER, desktop.RUNTIME, "check"))["config"] == original

        def reject(*_):
            raise RuntimeError("Injected post-install failure")

        monkeypatch.setattr(upgrade, "verify", reject)
        with pytest.raises(RuntimeError, match="verified and restored"):
            upgrade.main(change)
        assert upgrade.inventory(profile) == before
