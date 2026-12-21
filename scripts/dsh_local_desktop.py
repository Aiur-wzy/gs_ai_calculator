"""Prepare and check a throwaway Windows Harness desktop without opening it.

    python -B scripts/dsh_local_desktop.py prepare --name arrange
    python -B scripts/dsh_local_desktop.py check --name arrange

Only the explicit 'launch' action (also written to open-isolated.cmd) starts
the visible application. No install, patch or cleanup of the normal profile.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tarfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts import dsh_local_sync as sync

INSTALL = Path.home() / "AppData/Local/Programs/DeepSeek Harness"
EXE = INSTALL / "DeepSeek Harness.exe"
ASAR = INSTALL / "resources/app.asar"
RUNTIME = ASAR / "dsh"
CLI = RUNTIME / "node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js"
HELPER = Path(__file__).resolve().with_suffix(".cjs")
BUNDLE = "@genshin-calc/dsh-genshin"
REQUIRED = {"candidate.arrange", "candidate.author", "candidate.progress"}
PROXY = "http://127.0.0.1:1"


def isolated_env(base: Path) -> dict[str, str]:
    """Start from system essentials only. Never forward login or provider variables."""
    system = Path(os.environ["SystemRoot"])
    identity = base / "identity"
    env = {key: os.environ[key] for key in (
        "SystemRoot", "WINDIR", "SystemDrive", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
        "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432") if key in os.environ}
    env.update(
        COMSPEC=str(system / "System32/cmd.exe"),
        PATH=os.pathsep.join(map(str, (system / "System32", system, system / "System32/WindowsPowerShell/v1.0"))),
        PATHEXT=".COM;.EXE;.BAT;.CMD", USERPROFILE=str(identity), HOME=str(identity),
        HOMEDRIVE=identity.drive, HOMEPATH=str(identity)[len(identity.drive):],
        APPDATA=str(identity / "AppData/Roaming"), LOCALAPPDATA=str(identity / "AppData/Local"),
        TEMP=str(base / "temp"), TMP=str(base / "temp"), TMPDIR=str(base / "temp"),
        PNPM_HOME=str(base / "pnpm"), NPM_CONFIG_CACHE=str(base / "npm-cache"),
        NPM_CONFIG_USERCONFIG=str(base / "empty.npmrc"), NPM_CONFIG_OFFLINE="true",
        NPM_CONFIG_UPDATE_NOTIFIER="false", NO_COLOR="1",
        DSH_HOME=str(base / "home"), DSH_TELEMETRY_DISABLED="1",
        DSH_DESKTOP_DIAGNOSTIC_FILE=str(base / "startup-error.log"),
        DSH_DESKTOP_UPDATE_JOURNAL_DIR=str(base / "update-journal"),
        HTTP_PROXY=PROXY, HTTPS_PROXY=PROXY, NO_PROXY="localhost,127.0.0.1,::1",
    )
    return env


def profile_dir(base: Path) -> Path:
    return base / "home/profiles/desktop"


def node(base: Path, *arguments) -> str:
    result = subprocess.run(
        [EXE, "--expose-internals", *arguments], cwd=base / "workspace",
        env={**isolated_env(base), "ELECTRON_RUN_AS_NODE": "1"},
        stdin=subprocess.DEVNULL, capture_output=True, timeout=120, check=False,
        creationflags=subprocess.CREATE_NO_WINDOW, encoding="utf-8", errors="replace",
    )
    if result.returncode:
        raise RuntimeError((result.stdout + result.stderr)[-3000:])
    return result.stdout


def read(path: Path) -> dict:
    return json.loads(sync.ordinary(path).read_bytes())


def candidate(name: str) -> tuple[dict, dict]:
    worker = sync.ordinary(sync.ROOT / "workers" / name)
    dist = worker / "dist/GenshinDSHWorker"
    manifest = read(worker / "worker-manifest.json")
    if sync.worker_manifest(sync.ordinary(dist), manifest["pythonAndSkillSourceSha256"]) != manifest:
        raise ValueError("Frozen worker tree has changed")
    database = sync.ROOT / "databases" / sync.DATABASE_RELEASE_ID
    proof = sync.check_database(database)
    expected = sync.desktop_config(dist, database / "genshin.db")
    receipt = read(max(worker.glob("check-*.json"), key=lambda path: path.stat().st_mtime_ns))
    current = receipt["checks"][-1]
    if (receipt["desktop"] != expected or receipt["databaseSha256"] != proof["database_manifest"]["database"]["sha256"]
            or any(current[key] != manifest[key] for key in ("version", "database", "build"))
            or not REQUIRED.issubset(current["methods"])):
        raise ValueError("Worker receipt does not match the selected desktop candidate")
    directory = sync.ordinary(sync.ROOT / "packages" / name)
    package = read(directory / "package-check.json")
    archive, = directory.glob("*.tgz")
    if (str(sync.ordinary(archive)) != package["package"] or sync.digest(archive) != package["sha256"]
            or package["headlessClient"] != "passed" or "-local." not in package["version"]):
        raise ValueError("Expected the verified local package for this build")
    return package, expected


def check_files(profile: Path, package: dict) -> None:
    installed = sync.ordinary(profile / "node_modules" / BUNDLE)
    with tarfile.open(package["package"], "r:gz") as archive:
        for item in archive:
            relative = Path(item.name).relative_to("package")
            if not item.isfile() or ".." in relative.parts or relative.drive or relative.root:
                raise ValueError("Unexpected package member")
            if sync.ordinary(installed / relative).read_bytes() != archive.extractfile(item).read():
                raise ValueError(f"Installed file differs from the candidate: {relative}")
    if read(installed / "package.json")["version"] != package["version"]:
        raise ValueError("Wrong installed version")


def check_clean_paths(base: Path) -> None:
    for part in ("workspace", "identity", "identity/AppData/Local", "identity/AppData/Roaming",
                 "home", "home/profiles/desktop", "electron", "domain", "temp"):
        if not sync.ordinary(base / part).is_dir():
            raise ValueError(f"Missing isolation directory: {part}")
    for part in ("home/.env", "workspace/.env", "home/profiles/desktop/.env", "home/cordis.patch.yml"):
        if (base / part).exists():
            raise ValueError(f"Unexpected overlay in isolated desktop: {part}")


def launch_args(base: Path) -> list[str]:
    return [str(EXE), f"--user-data-dir={base / 'electron'}", "--disable-background-networking",
            f"--proxy-server={PROXY}", "--proxy-bypass-list=localhost;127.0.0.1;[::1]"]


def prepare(base: Path, package: dict, config: dict) -> None:
    base.mkdir(parents=True, exist_ok=False)
    for part in ("workspace", "identity/AppData/Local", "identity/AppData/Roaming", "home",
                 "electron", "domain", "temp", "store", "pnpm", "npm-cache", "update-journal"):
        (base / part).mkdir(parents=True)
    (base / "empty.npmrc").touch()
    node(base, HELPER, RUNTIME, "init")
    node(base, CLI, "plugin", "--profile", "desktop", "add", "--offline",
         "--store-dir", base / "store", package["package"])
    patch = profile_dir(base) / "cordis.patch.yml"
    sync.ordinary(patch).write_text(json.dumps([{"id": "genshin-calculator", "config": config}],
                                              indent=2) + "\n", encoding="utf-8")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("action", choices=("prepare", "check", "launch"))
    parser.add_argument("--name", required=True, type=sync.name_arg)
    parser.add_argument("--slot", type=sync.name_arg, help="Fresh desktop name, defaults to the build name")
    args = parser.parse_args(argv)
    slot = args.slot or args.name
    base = sync.ordinary(sync.ROOT / "desktops" / slot)
    package, desktop = candidate(args.name)
    config = {**desktop, "stateDir": (base / "domain").as_posix()}
    if args.action == "prepare":
        prepare(base, package, config)
    check_clean_paths(base)
    check_files(profile_dir(base), package)
    graph = json.loads(node(base, HELPER, RUNTIME, "check"))
    if graph.pop("config") != config:
        raise ValueError("Harness did not resolve the isolated plugin configuration")
    report = {"slot": slot, "build": args.name, "desktop": graph, "exeSha256": sync.digest(EXE),
              "asarSha256": sync.digest(ASAR), "package": package, "config": config,
              "dshHome": str(base / "home"), "launchArgs": launch_args(base)}
    manifest = base / "prepared.json"
    if args.action == "prepare":
        sync.write_json(manifest, report)
        launcher = base / "open-isolated.cmd"
        launcher.write_text(
            f'@echo off\n"{sys.executable}" -I -B -X utf8 "{Path(__file__).resolve()}" '
            f'launch --name {args.name} --slot {slot}\nif errorlevel 1 pause\n', encoding="ascii")
    elif report != read(manifest):
        raise ValueError("Desktop or candidate changed since preparation. Use a new --slot")
    print(json.dumps(report, indent=2))
    if args.action == "launch":
        subprocess.Popen(launch_args(base), cwd=base / "workspace", env=isolated_env(base),
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


if __name__ == "__main__":
    main()
