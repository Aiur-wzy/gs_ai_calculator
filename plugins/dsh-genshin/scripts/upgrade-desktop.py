"""Replace the Genshin development bundle in an already configured Windows DSH desktop."""

import argparse
import csv
import hashlib
import json
import os
import shutil
import subprocess
import tarfile
from datetime import datetime, timezone
from pathlib import Path


PACKAGE = "@genshin-calc/dsh-genshin"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def check_stopped(rows, executable):
    """The desktop may close all windows while keeping its old plugin loaded."""
    processes = [(r[0], int(r[1])) for r in rows if len(r) >= 2 and r[1].isdigit()]
    if not processes:
        raise RuntimeError("无法核实 DSH 是否已退出，未安装。请在当前用户的 Windows 环境运行。")
    pids = [str(pid) for name, pid in processes if name.casefold() == executable.casefold()]
    if pids:
        raise RuntimeError("DSH 仍在运行（进程 " + ", ".join(pids) +
                           "）。请先保存，完全退出并等待后台进程结束，再安装。关闭窗口可能仍会驻留。")


def verify_desktop_exit(exe):
    listing = subprocess.run([Path(os.environ["SystemRoot"]) / "System32/tasklist.exe",
                              "/FO", "CSV", "/NH"], check=True, capture_output=True,
                             creationflags=subprocess.CREATE_NO_WINDOW, timeout=20)
    # No titles, paths, arguments or process list are written to the log.
    check_stopped(csv.reader(listing.stdout.decode("mbcs", errors="replace").splitlines()), exe.name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("tarball", type=Path)
    parser.add_argument("--sha256", required=True, type=str.lower, help="SHA-256 as shown by Get-FileHash or sha256sum")
    parser.add_argument("--archives", type=Path, required=True)
    args = parser.parse_args()
    src = args.tarball.resolve(strict=True)
    if digest(src.read_bytes()) != args.sha256:
        parser.error("tarball digest mismatch")
    with tarfile.open(src, "r:gz") as package:
        members = {entry.name.removeprefix("package/"): digest(package.extractfile(entry).read())
                   for entry in package if entry.isfile() and entry.name.startswith("package/")}
        metadata = json.load(package.extractfile("package/package.json"))
    if metadata["name"] != PACKAGE or not {"host.mjs", "client/index.mjs"} <= members.keys():
        parser.error("unexpected bundle contents")
    home = Path.home()
    profile = home / ".dsh/profiles/desktop"
    exe = home / "AppData/Local/Programs/DeepSeek Harness/DeepSeek Harness.exe"
    cli = exe.parent / "resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js"
    verify_desktop_exit(exe)
    manifest = profile / "package.json"
    local = profile / "node_modules" / PACKAGE
    before = json.loads(manifest.read_bytes())
    if PACKAGE not in before["dsh"]["profile"]["bundles"]:
        parser.error("the desktop plugin is not installed yet")
    config = profile / "cordis.patch.yml"
    original = config.read_bytes()
    backup = profile / ".plugin-manager" / datetime.now(timezone.utc).strftime("genshin-upgrade-%Y%m%dT%H%M%S%fZ")
    archive = args.archives.resolve() / args.sha256 / src.name
    archive.parent.mkdir(parents=True, exist_ok=True)
    if not archive.exists():
        shutil.copyfile(src, archive)
    if digest(archive.read_bytes()) != args.sha256:
        raise RuntimeError("archive digest mismatch")
    backup.mkdir()
    for name in ("cordis.patch.yml", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"):
        if (profile / name).is_file():
            shutil.copyfile(profile / name, backup / name)
    env = {**os.environ, "ELECTRON_RUN_AS_NODE": "1", "DSH_HOME": str(profile.parent.parent), "NO_COLOR": "1"}
    verify_desktop_exit(exe)
    subprocess.run([exe, "--expose-internals", cli, "plugin", "--profile", "desktop", "add",
                    "--offline", str(archive)], cwd=profile, env=env, check=True, timeout=150)
    after = json.loads(manifest.read_bytes())
    def other_packages(data):
        return {k: v for k, v in data["dependencies"].items() if k != PACKAGE}
    if (before["dsh"]["profile"]["bundles"] != after["dsh"]["profile"]["bundles"]
            or other_packages(before) != other_packages(after) or original != config.read_bytes()):
        raise RuntimeError(f"desktop configuration changed during the upgrade; compare {backup}")
    for name, expected in members.items():
        if digest((local / name).read_bytes()) != expected:
            raise RuntimeError(f"installed contents differ for {name}; previous profile metadata at {backup}")
    print(json.dumps({"profile": "desktop", "version": metadata["version"], "sha256": args.sha256,
                      "verified_files": len(members), "backup": str(backup)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
