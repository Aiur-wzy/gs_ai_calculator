"""Detached, verified components for same-machine development upgrades."""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path
from threading import Timer

from scripts import dsh_local_desktop as desktop
from scripts import dsh_local_sync as sync

REQUIRED_FEATURES = {"candidate.fill.events.v1", "data.character_appendices.v1", "data.reaction_profiles.v1"}


def clean_environment(scratch: Path):
    env = desktop.isolated_env(scratch)
    for key in ("APPDATA", "LOCALAPPDATA", "TEMP", "PNPM_HOME", "NPM_CONFIG_CACHE", "DSH_HOME"):
        Path(env[key]).mkdir(parents=True, exist_ok=True)
    Path(env["NPM_CONFIG_USERCONFIG"]).touch()
    return env


def check_paths(worker):
    for field in ("command", "cwd", "database"):
        path = Path(worker[field])
        if not path.is_absolute() or not sync.ordinary(path).exists():
            raise ValueError("The configured external component cannot be found")
    if worker.get("args") != ["--immutable-database"]:
        raise ValueError("Expected an immutable external database")
    for suffix in ("-wal", "-journal", "-shm"):
        if os.path.lexists(worker["database"] + suffix):
            raise ValueError("Cannot reuse a database with an active journal")


def probe(worker, expected_build, *, previous=False):
    """Run an external pair with a disposable domain only, never the user's state."""
    from genshin_app.dsh_plugin_worker.protocol import read_frame, write_frame

    check_paths(worker)
    with tempfile.TemporaryDirectory(prefix="dsh-component-") as work:
        scratch = Path(work)
        with subprocess.Popen(
            [worker["command"], *worker["args"], "--database", worker["database"],
             "--state-dir", str(scratch / "domain")], cwd=worker["cwd"], env=clean_environment(scratch),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW,
        ) as process:
            deadline = Timer(90, process.kill)
            deadline.start()
            try:
                def request(method, params, scope=None):
                    packet = {"protocol": 1, "request_id": method, "method": method, "params": params}
                    if scope is not None:
                        packet["scope_id"] = scope
                    write_frame(process.stdin, packet)
                    reply = json.loads(read_frame(process.stdout) or b"{}")
                    if not reply.get("ok") or reply["request_id"] != method:
                        raise ValueError(f"Local component probe failed at {method}")
                    return reply["data"]

                required = ["domain.bind", "data.query"]
                if not previous:
                    required.append("candidate.fill")
                hello = request("runtime.hello", {"required_methods": required})
                if (hello["protocol"] != 1 or hello["worker_build_id"] != expected_build
                        or not set(required).issubset(hello["methods"])):
                    raise ValueError("Unexpected external worker identity or protocol")
                if not previous and (hello["worker_version"] != sync.APP_VERSION
                                     or not REQUIRED_FEATURES.issubset(hello.get("features", []))):
                    raise ValueError("Missing required worker features or unexpected worker identity")
                scope = request("domain.bind", {"session_id": "local-component-check"})["scope_id"]
                qualification = request("data.query", {"view": "qualification"}, scope)
                if (qualification.get("qualified") is not True or qualification.get("authority") != "signed_pair"
                        or not qualification.get("fingerprint")
                        or qualification["catalog"]["content_hash"] != qualification["fingerprint"]):
                    raise ValueError("The frozen worker could not verify its database")
                if not previous:
                    reactions = request("data.query", {"view": "reaction_profiles"}, scope)
                    if (qualification["database_release_id"] != sync.DATABASE_RELEASE_ID
                            or reactions["capability_catalog"]["content_hash"] != qualification["fingerprint"]):
                        raise ValueError("The candidate database or capability catalog differs")
            finally:
                process.stdin.close()
                process.wait()
                deadline.cancel()
            if process.returncode:
                raise ValueError("The frozen worker did not exit cleanly")
            return {"version": hello["worker_version"], "build": hello["worker_build_id"],
                    "database": qualification["database_release_id"], "catalog": qualification["fingerprint"]}


def validate_package(package):
    archive = sync.ordinary(Path(package["package"]))
    if sync.digest(archive) != package["sha256"]:
        raise ValueError("The staged plugin has changed")
    with tarfile.open(archive, "r:gz") as tar:
        members = set()
        for member in tar:
            relative = Path(member.name).relative_to("package")
            if (not member.isfile() or ".." in relative.parts or relative.drive or relative.root
                    or relative in members or "\\" in member.name or ":" in member.name):
                raise ValueError("Invalid plugin archive member")
            members.add(relative)
        metadata = json.load(tar.extractfile("package/package.json"))
    if (metadata["name"] != desktop.BUNDLE or metadata["version"] != package["version"]
            or "-local." not in metadata["version"] or len(members) != package["files"]
            or metadata.get("dependencies") or metadata.get("optionalDependencies")
            or not {Path("host.mjs"), Path("client/index.mjs"), Path("host/data-summary.mjs")} <= members):
        raise ValueError("Expected a standalone, locally built Genshin desktop package")


def staged(store: Path, name: str, *, run=True):
    directory = sync.ordinary(store / "builds" / name)
    package = desktop.read(directory / "package-check.json")
    if Path(package["package"]).parent != directory:
        raise ValueError("Invalid staged package location")
    validate_package(package)
    manifest = desktop.read(directory / "worker-manifest.json")
    worker_dir = sync.ordinary(directory / "worker")
    for path in worker_dir.rglob("*"):
        sync.ordinary(path)
        if path.is_file() and path.stat().st_nlink != 1:
            raise ValueError("The worker contains shared external files")
    if sync.worker_manifest(worker_dir, manifest["pythonAndSkillSourceSha256"]) != manifest:
        raise ValueError("The staged worker has changed")
    database = store / "databases" / sync.DATABASE_RELEASE_ID
    sync.check_database(database)
    worker = sync.desktop_config(worker_dir, database / "genshin.db")["worker"]
    if run:
        probe(worker, manifest["build"])
    identity = hashlib.sha256(bytes.fromhex(package["sha256"])
                              + bytes.fromhex(sync.digest(directory / "worker-manifest.json"))).hexdigest()
    return {"package": package, "worker": worker, "build": manifest["build"], "identity": identity,
            "database": sync.DATABASE_RELEASE_ID}


def prepare(store: Path, name: str):
    """Copy once, independently of build/ and of the release/update system."""
    package, _ = desktop.candidate(name)
    validate_package(package)
    directory = sync.ordinary(store / "builds" / name)
    database = sync.ordinary(store / "databases" / sync.DATABASE_RELEASE_ID)
    source = sync.ROOT / "workers" / name
    original = sync.ROOT / "databases" / sync.DATABASE_RELEASE_ID
    if directory.exists():
        ready = staged(store, name, run=False)
        if (sync.digest(source / "worker-manifest.json") != sync.digest(directory / "worker-manifest.json")
                or ready["package"]["sha256"] != package["sha256"]):
            raise FileExistsError("Choose a fresh build name. An existing delivery is never overwritten")
        probe(ready["worker"], ready["build"])
        return ready
    directory.parent.mkdir(parents=True, exist_ok=True)
    database.parent.mkdir(parents=True, exist_ok=True)
    required = sum(p.stat().st_size for p in source.rglob("*") if p.is_file()) + package["bytes"]
    if not database.exists():
        required += sum(p.stat().st_size for p in original.iterdir())
    if shutil.disk_usage(store).free < required + 128 * 1024**2:
        raise ValueError("Insufficient free space for an independent local delivery")
    with tempfile.TemporaryDirectory(prefix="staging-", dir=store) as tmp:
        scratch = Path(tmp)
        if not database.exists():
            copy = scratch / "database"
            shutil.copytree(original, copy)
            sync.check_database(copy)
            copy.rename(database)
        else:
            sync.check_database(database)
        candidate = scratch / "build"
        shutil.copytree(source / "dist/GenshinDSHWorker", candidate / "worker")
        shutil.copyfile(source / "worker-manifest.json", candidate / "worker-manifest.json")
        archive = Path(package["package"])
        shutil.copyfile(archive, candidate / archive.name)
        sync.write_json(candidate / "package-check.json", {**package, "package": str(directory / archive.name)})
        candidate.rename(directory)
    return staged(store, name)
