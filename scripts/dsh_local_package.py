"""Offline, isolated npm packaging used by dsh_local_sync.py."""

import hashlib
import json
import re
import shutil
import subprocess
import tarfile
from pathlib import Path, PurePosixPath


def snapshot(repo, stage):
    # Keep the checked-in prepack and Vite recipes. In particular, none of the
    # generated client, Skill, dialog or web files are written to the checkout.
    ignore = shutil.ignore_patterns("__pycache__", "node_modules", ".*", "*.lock", "*.tgz",
                                    "dist", "build", "GenshinWorkbenchDialog.exe")
    for name in ("frontend", "skill", "src", "agent-runtime/src"):
        shutil.copytree(repo / name, stage / name, ignore=ignore)
    name = "plugins/dsh-genshin"
    shutil.copytree(repo / name, stage / name,
                    ignore=shutil.ignore_patterns(".*", "node_modules", "__pycache__", "generated",
                                                  "client", "*.tgz", "GenshinWorkbenchDialog.exe"))
    shutil.copyfile(repo / "agent-runtime/package.json", stage / "agent-runtime/package.json")


def verify_package(archive: Path, plugin: Path) -> dict:
    files = {}
    with tarfile.open(archive, "r:gz") as tar:
        for item in tar:
            name = PurePosixPath(item.name)
            if (not item.isfile() or not name.is_relative_to("package") or ".." in name.parts
                    or "\\" in item.name or name in files):
                raise ValueError(f"Unexpected npm package member: {item.name}")
            relative = name.relative_to("package")
            data = tar.extractfile(item).read()
            if data != (plugin / relative).read_bytes():
                raise ValueError(f"Packed file does not match the build: {relative}")
            files[name] = item.size
    resources = json.loads((plugin / "generated/skill/resources.json").read_bytes())
    expected = {"package.json", "host.mjs", "host/flow/defaults.json", "client/index.mjs", "client/typert.mjs",
                "native/GenshinWorkbenchDialog.exe", "cordis.patch.yml", "generated/skill/resources.json",
                "generated/skill/SKILL.md", "generated/skill/dsh-task-review.mjs",
                "client/THIRD-PARTY.txt", "client/DSH-Typert-LICENSE.txt"}
    review = plugin / "generated/skill/dsh-task-review.mjs"
    source = plugin.parents[1] / "agent-runtime/src/dsh-task-review.mjs"
    if review.read_bytes() != source.read_bytes() or review.name in resources:
        raise ValueError("The shared task review must match the runtime and stay out of Skill resources")
    expected.update("generated/skill/" + path for path in resources)
    # Match both package.json patterns. Nested host/flow code is required,
    # while updates/tests stays out of the deployed update runtime.
    for pattern in ("host/**/*.mjs", "updates/*.mjs"):
        expected.update(path.relative_to(plugin).as_posix() for path in plugin.glob(pattern))
    missing = expected - {path.relative_to("package").as_posix() for path in files}
    if missing:
        raise ValueError(f"Missing npm package members: {sorted(missing)}")
    return {"bytes": archive.stat().st_size, "sha256": hashlib.sha256(archive.read_bytes()).hexdigest(),
            "files": len(files), "clientBytes": files[PurePosixPath("package/client/index.mjs")]}


def package_plugin(repo: Path, node: Path, scratch: Path, target: Path, env: dict) -> dict:
    if target.exists():
        raise FileExistsError(f"Package already exists: {target.name}. Choose a fresh --name")
    npm = shutil.which("npm.cmd")
    if not npm:
        raise FileNotFoundError("npm.cmd is required for an offline local package")
    npm_cli = Path(npm).parent / "node_modules/npm/bin/npm-cli.js"
    stage = scratch / "source"
    snapshot(repo, stage)
    plugin = stage / "plugins/dsh-genshin"
    metadata = plugin / "package.json"
    manifest = json.loads(metadata.read_bytes())
    label = target.name.replace("_", "-")
    if re.fullmatch(r"0[0-9]+", label):
        label = "b" + label
    manifest["version"] = manifest["version"].split("+")[0].split("-")[0] + "-local." + label
    metadata.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    empty = scratch / "empty.npmrc"
    empty.touch()
    env.update(NPM_CONFIG_USERCONFIG=str(empty), NPM_CONFIG_CACHE=str(scratch / "npm-cache"),
               NPM_CONFIG_OFFLINE="true", NPM_CONFIG_UPDATE_NOTIFIER="false", NPM_CONFIG_AUDIT="false")

    def run(*args, cwd):
        subprocess.run([node, *args], cwd=cwd, env=env, timeout=300, check=True, stdout=subprocess.DEVNULL)

    # Use the installed Vite and its pnpm dependency tree without junctions.
    # The cache and all generated files belong to the scratch directory.
    for name in ("@deepseek-ai/dsh-typert-protocol", "@deepseek-ai/dsh-brand", "zod"):
        relative = Path("agent-runtime/node_modules") / name
        shutil.copytree(repo / relative, stage / relative)
    frontend = stage / "frontend"
    vite = (repo / "frontend/node_modules/vite").resolve(strict=True)
    entry = vite / json.loads((vite / "package.json").read_bytes())["main"]
    proxy = frontend / "node_modules/vite"
    proxy.mkdir(parents=True)
    (proxy / "package.json").write_text('{"name":"vite","type":"module","exports":"./index.mjs"}', encoding="utf-8")
    (proxy / "index.mjs").write_text("export * from " + json.dumps(entry.as_uri()), encoding="utf-8")
    run(vite / "bin/vite.js", "build", "--config", "vite.business.config.ts", cwd=frontend)
    run("scripts/sync-business-ui.mjs", cwd=frontend)
    output = scratch / "package"
    output.mkdir()
    run(npm_cli, "pack", "--offline", "--silent", "--pack-destination", output, cwd=plugin)
    archive, = output.glob("*.tgz")
    receipt = verify_package(archive, plugin)
    run(repo / "plugins/dsh-genshin/tests/assistant-client.mjs", plugin / "client/index.mjs", cwd=stage)
    receipt["headlessClient"] = "passed"
    receipt.update(version=manifest["version"], package=str(target / archive.name))
    (output / "package-check.json").write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    target.parent.mkdir(exist_ok=True)
    output.rename(target)
    return receipt
