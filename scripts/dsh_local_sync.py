"""Build and exercise a local DSH component pair without changing a profile.

    python -B scripts/dsh_local_sync.py prepare --name dev1 --rehearse --package
    python -B scripts/dsh_local_sync.py verify --name dev1 --rehearse
    python -B scripts/dsh_local_sync.py package --name host2

Use a new name for each rebuild. All outputs stay under build/dsh-local-sync.
Only the existing release envelopes are verified. A locally frozen worker is
an external development component, never a signed DSH update.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from uuid import uuid4

REPO = Path(__file__).resolve().parents[1]
ROOT = REPO / "build/dsh-local-sync"
sys.path[:0] = [str(REPO / "src"), str(REPO)]

from genshin_app.database_bootstrap import (
    LIVE_MANIFEST_FILENAME,
    LIVE_PAIR_MANIFEST_FILENAME,
)
from genshin_app.product_release_index import (
    LIVE_PAIR_PROOF_FILENAME,
    validate_live_pair_proof,
    validate_product_release_index,
)
from genshin_app.release_pair_trust import build_trust_verifier
from genshin_app.version import (
    APP_RELEASE_ID,
    APP_VERSION,
    DATABASE_RELEASE_ID,
    DATABASE_RELEASE_TRUST_KEYS,
    RELEASE_PAIR_ID,
)

PUBLICATION = REPO / f"build/publication-{APP_VERSION}"
APP_INDEX = PUBLICATION / "verified-index/latest.json"
FIRST_INDEX = REPO / "build/dsh-plugin-release/0.1.0/feed/index.json"
NODE = REPO / "agent-runtime/node.exe"
VERIFY = build_trust_verifier(DATABASE_RELEASE_TRUST_KEYS)
DB_FILES = {"genshin.db", LIVE_MANIFEST_FILENAME, LIVE_PAIR_MANIFEST_FILENAME, LIVE_PAIR_PROOF_FILENAME}


def name_arg(value: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,48}", value) or Path(value).is_reserved():
        raise argparse.ArgumentTypeError("Use 1–48 ASCII letters, numbers, _ or - for the build name")
    return value


def ordinary(path: Path) -> Path:
    if path.resolve() != path or path.is_junction() or path.is_symlink():
        raise ValueError(f"Expected an ordinary local path: {path}")
    return path


def write_json(path: Path, value: object) -> None:
    with path.open("x", encoding="utf-8") as f:
        json.dump(value, f, ensure_ascii=False, indent=2)
        f.write("\n")


def digest(path: Path) -> str:
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def verify_file(path: Path, spec: dict) -> None:
    if path.stat().st_size != spec["size_bytes"] or digest(path) != spec["sha256"]:
        raise ValueError(f"File differs from the signed artifact: {path.name}")


def space_required(size: int) -> None:
    if shutil.disk_usage(ROOT).free < size + 64 * 1024**2:
        raise ValueError(f"Insufficient free space for {size} bytes and staging reserve")


def select_proof(index: Path) -> dict:
    valid = validate_product_release_index(json.loads(index.read_bytes()), channel="stable",
                                           trust_verifier=VERIFY)
    if valid["combinations"].get((APP_RELEASE_ID, DATABASE_RELEASE_ID)) != RELEASE_PAIR_ID:
        raise ValueError("The App index does not cover the workspace's exact release pair")
    return valid["pairs"][RELEASE_PAIR_ID]


def _verify_marker(path: Path, timeout: float = 15) -> None:
    """Read the existing lock byte only. Windows denies even reads while the App holds it."""
    deadline = time.monotonic() + timeout
    while True:
        marker = ordinary(path)
        stat = marker.stat()
        if not marker.is_file() or stat.st_nlink != 1 or stat.st_size != 1:
            raise ValueError("Unexpected database lock marker")
        try:
            with marker.open("rb") as f:
                value = f.read(2)
        except PermissionError as exc:
            if os.name != "nt" or getattr(exc, "winerror", None) not in (None, 32, 33):
                raise
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise PermissionError("Database lock marker still unreadable. Close active queries and retry.") from exc
            time.sleep(min(0.1, remaining))
            continue
        if value != b"\x00":
            raise ValueError("Unexpected database lock marker")
        return


def check_database(directory: Path) -> dict:
    names = {p.name for p in ordinary(directory).iterdir()}
    # The App leaves its one-byte advisory lock after a normal data query.
    # Preserve the lock inode, but never accept SQLite journals or extra data.
    lock = ".genshin.db.write.lock"
    if lock in names:
        _verify_marker(directory / lock)
        names = {p.name for p in ordinary(directory).iterdir()}
        names.remove(lock)
    if names != DB_FILES:
        raise ValueError("Expected an isolated database and exactly three proof files")
    for name in DB_FILES:
        path = ordinary(directory / name)
        if not path.is_file() or path.stat().st_nlink != 1:
            raise ValueError(f"Expected an independent database component: {name}")
    pair = json.loads((directory / LIVE_PAIR_MANIFEST_FILENAME).read_bytes())
    manifest = json.loads((directory / LIVE_MANIFEST_FILENAME).read_bytes())
    proof = json.loads((directory / LIVE_PAIR_PROOF_FILENAME).read_bytes())
    validate_live_pair_proof(proof, pair, manifest, trust_verifier=VERIFY)
    if (pair["channel"], pair["release_pair_id"], pair["app"]["app_release_id"],
        pair["app"]["app_version"], manifest["database_release_id"]) != (
            "stable", RELEASE_PAIR_ID, APP_RELEASE_ID, APP_VERSION, DATABASE_RELEASE_ID):
        raise ValueError("Database proof is for a different App or database release")
    verify_file(directory / "genshin.db", manifest["database"])
    return proof


def copy_database(source: Path, output: Path, proof: dict) -> None:
    expected = proof["database_manifest"]["database"]
    compressed = source.suffix == ".gz"
    if compressed:
        verify_file(source, proof["artifacts"]["database"])
    elif source.stat().st_size != expected["size_bytes"]:
        raise ValueError("Unexpected SQLite file length")
    read = gzip.open if compressed else open
    with read(source, "rb") as src, output.open("xb") as dest:
        remaining = expected["size_bytes"]
        while chunk := src.read(min(1024**2, remaining + 1)):
            remaining -= len(chunk)
            if remaining < 0:
                raise ValueError("Database expands beyond its signed size")
            dest.write(chunk)
    # The final digest is checked on the actual staged bytes in check_database.


def prepare_database(scratch: Path, index: Path | None, source: Path | None) -> dict:
    directory = ordinary(ROOT / "databases" / DATABASE_RELEASE_ID)
    if directory.exists():
        proof = check_database(directory)
        if index and select_proof(index) != proof:
            raise ValueError("Cached proof differs from the requested index")
        if source:
            spec = proof["artifacts"]["database"] if source.suffix == ".gz" else proof["database_manifest"]["database"]
            verify_file(source, spec)
        return proof
    proof = select_proof(index or APP_INDEX)
    info = proof["database_manifest"]["database"]
    if source is None:
        source = (REPO / "build" / ("db-" + info["upstream_commit"][:8]) /
                  DATABASE_RELEASE_ID / f"{DATABASE_RELEASE_ID}.sqlite")
        if not source.is_file():
            source = PUBLICATION / "database-assets" / f"{DATABASE_RELEASE_ID}.sqlite.gz"
    space_required(info["size_bytes"])
    tmp = scratch / "database"
    tmp.mkdir()
    copy_database(source, tmp / "genshin.db", proof)
    for name, value in ((LIVE_MANIFEST_FILENAME, proof["database_manifest"]),
                        (LIVE_PAIR_MANIFEST_FILENAME, proof["pair_manifest"]),
                        (LIVE_PAIR_PROOF_FILENAME, proof)):
        write_json(tmp / name, value)
    check_database(tmp)
    directory.parent.mkdir(exist_ok=True)
    tmp.rename(directory)
    return proof


def environment(scratch: Path) -> dict:
    env = dict(os.environ)
    for key in ("PYTHONPATH", "PYTHONHOME", "NODE_OPTIONS", "NODE_PATH"):
        env.pop(key, None)
    env.update(TEMP=str(scratch), TMP=str(scratch), TMPDIR=str(scratch),
               PYTHONDONTWRITEBYTECODE="1", PYTHONUTF8="1", PYTHON=sys.executable,
               PYINSTALLER_CONFIG_DIR=str(scratch / "pyinstaller"),
               PATH=str(NODE.parent) + os.pathsep + env["PATH"])
    return env


def source_digest() -> str:
    paths = [REPO / name for name in ("genshin_dsh_worker.spec", "scripts/dsh_worker_entry.py",
                                      "scripts/packaging_windows_runtime.py", "scripts/app_runtime_release.py")]
    paths.extend((REPO / "src").rglob("*.py"))
    paths.extend((REPO / "skill").rglob("*.md"))
    result = hashlib.sha256()
    for path in sorted(paths):
        result.update(path.relative_to(REPO).as_posix().encode() + b"\0" + bytes.fromhex(digest(path)))
    return result.hexdigest()


def worker_manifest(dist: Path, source: str) -> dict:
    build = (dist / "_internal/dsh-worker-build.txt").read_text(encoding="ascii").strip()
    if not re.fullmatch(r"worker-[0-9a-f]{32}", build):
        raise ValueError("Missing or malformed frozen build ID")
    files = [{"path": p.relative_to(dist).as_posix(), "bytes": p.stat().st_size, "sha256": digest(p)}
             for p in sorted(dist.rglob("*")) if p.is_file()]
    return {"version": APP_VERSION, "database": DATABASE_RELEASE_ID, "build": build,
            "pythonAndSkillSourceSha256": source, "inventory": files}


def finish_worker(stage: Path, target: Path) -> None:
    """Allow scanners to release newly frozen binaries without replacing an existing build."""
    for attempt in range(9):
        if os.path.lexists(target):
            raise FileExistsError(f"Worker destination occupied: {target.name}")
        try:
            stage.rename(target)
            return
        except PermissionError as exc:
            if getattr(exc, "winerror", None) not in (5, 32) or attempt == 8:
                raise
            time.sleep(min(0.1 * 2**attempt, 1))


def freeze(scratch: Path, target: Path) -> None:
    if target.exists():
        raise FileExistsError(f"Build already exists: {target.name}. Use verify or choose a fresh --name")
    space_required(128 * 1024**2)
    stage = scratch / "worker"
    stage.mkdir()
    before = source_digest()
    cmd = [sys.executable, "-B", "-m", "PyInstaller", "--log-level", "WARN",
           "--distpath", str(stage / "dist"), "--workpath", str(scratch / "work"),
           "genshin_dsh_worker.spec"]
    subprocess.run(cmd, cwd=REPO, env=environment(scratch), check=True, timeout=600)
    if source_digest() != before:
        raise ValueError("Worker or Skill sources changed during freezing. Retry with a stable source tree")
    manifest = worker_manifest(stage / "dist/GenshinDSHWorker", before)
    write_json(stage / "worker-manifest.json", manifest)
    target.parent.mkdir(exist_ok=True)
    finish_worker(stage, target)


def desktop_config(directory: Path, database: Path) -> dict:
    return {"worker": {"command": (directory / "GenshinDSHWorker.exe").as_posix(),
                       "cwd": directory.as_posix(), "database": database.as_posix(),
                       "args": ["--immutable-database"]},
            "updates": {"networkDisabled": True}}


def verify(scratch: Path, args, target: Path, proof: dict) -> dict:
    manifest = json.loads(ordinary(target / "worker-manifest.json").read_bytes())
    if (manifest["version"], manifest["database"]) != (APP_VERSION, DATABASE_RELEASE_ID):
        raise ValueError("Worker manifest does not match the current App and database")
    if args.rehearse and not (ROOT / "first-release").exists():
        space_required(760 * 1024**2)
    request = {**manifest, "name": args.name, "scratch": str(scratch), "required": args.require,
               "keys": DATABASE_RELEASE_TRUST_KEYS, "rehearse": args.rehearse,
               "index": str(args.first_index.resolve())}
    result = subprocess.run([NODE, REPO / "scripts/dsh_local_probe.mjs"], cwd=REPO,
                            env=environment(scratch), input=json.dumps(request).encode(),
                            stdout=subprocess.PIPE, check=True, timeout=920)
    report = json.loads(result.stdout)
    report.update(databaseSha256=proof["database_manifest"]["database"]["sha256"],
                  releasePairId=RELEASE_PAIR_ID, localWorkerSigned=False,
                  pythonAndSkillSourceMatches=manifest["pythonAndSkillSourceSha256"] == source_digest())
    config = desktop_config(target / "dist/GenshinDSHWorker", ROOT / "databases" / DATABASE_RELEASE_ID / "genshin.db")
    report["desktop"] = config
    if args.rehearse:
        base = ROOT / "first-release"
        report["rollbackDesktop"] = desktop_config(base / "worker", base / "database/genshin.db")
    receipt = target / ("check-" + uuid4().hex[:10] + ".json")
    write_json(receipt, report)
    return {"receipt": str(receipt), "build": manifest["build"], "desktop": config,
            "sourceMatches": report["pythonAndSkillSourceMatches"],
            "verified": [row["version"] for row in report["checks"]]}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="action", required=True)
    for action in ("prepare", "verify", "package"):
        cmd = commands.add_parser(action)
        cmd.add_argument("--name", type=name_arg, required=True)
        if action != "package":
            cmd.add_argument("--rehearse", action="store_true", help="Cold open old → new → old → new")
            cmd.add_argument("--require", action="append", default=[], help="Require a new worker method, repeatable")
            cmd.add_argument("--first-index", type=Path, default=FIRST_INDEX, help="Local first-release DSH index")
        if action == "prepare":
            cmd.add_argument("--index", type=Path, help="Local signed App product index")
            cmd.add_argument("--source", type=Path, help="Released SQLite or .sqlite.gz file")
            cmd.add_argument("--package", action="store_true", help="Also build a local host tarball")
    args = parser.parse_args(argv)
    started = time.monotonic()
    ordinary(ROOT / "tmp").mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="sync-", dir=ROOT / "tmp") as temp:
        scratch = Path(temp)
        info = {}
        if args.action != "package":
            target = ordinary(ROOT / "workers" / args.name)
            if args.action == "prepare":
                proof = prepare_database(scratch, args.index, args.source)
                freeze(scratch, target)
            else:
                proof = check_database(ROOT / "databases" / DATABASE_RELEASE_ID)
            info.update(verify(scratch, args, target, proof))
        if args.action == "package" or getattr(args, "package", False):
            from scripts.dsh_local_package import package_plugin
            package = ordinary(ROOT / "packages" / args.name)
            space_required(128 * 1024**2)
            info["package"] = package_plugin(REPO, NODE, scratch, package, environment(scratch))
    print(json.dumps({**info, "seconds": round(time.monotonic() - started, 2)}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
