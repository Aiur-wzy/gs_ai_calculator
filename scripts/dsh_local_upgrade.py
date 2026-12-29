"""Upgrade an existing external Windows Harness plugin with a verified local build.

    python -I -B scripts/dsh_local_upgrade.py prepare --name BUILD --store STORE
    python -I -B scripts/dsh_local_upgrade.py install --name BUILD --store STORE --dsh-home HOME --from-version PREVIOUS --expect DIGEST
    python -I -B scripts/dsh_local_upgrade.py check --name BUILD --store STORE --dsh-home HOME --expect DIGEST
    python -I -B scripts/dsh_local_upgrade.py rollback --dsh-home HOME --transaction ID
    python -I -B scripts/dsh_local_upgrade.py recover --dsh-home HOME --transaction ID

No default home or implicit installation. Never closes applications, relocates
user work, changes a managed activation, publishes or starts a desktop window.
Pass the same optional --flow-profile JSON to install and check to explicitly
set and verify local assistant.flowSupport, flowPilots and flowStudy switches.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts import dsh_local_delivery as delivery
from scripts import dsh_local_desktop as desktop
from scripts import dsh_local_sync as sync

PATCH = "cordis.patch.yml"
META = ("package.json", PATCH, "pnpm-lock.yaml", "pnpm-workspace.yaml")
MODULE = Path(desktop.BUNDLE)
TRANSACTIONS = Path(".plugin-manager/genshin-local")
MODULE_METADATA = {Path(".modules.yaml"), Path(".pnpm-workspace-state-v1.json"), Path(".pnpm/lock.yaml")}


def stopped():
    """Inspect only the two executable names. No titles, commands or arguments."""
    tasklist = Path(os.environ["SystemRoot"]) / "System32/tasklist.exe"
    for name in (desktop.EXE.name, "GenshinDSHWorker.exe"):
        result = subprocess.run([tasklist, "/NH", "/FO", "CSV", "/FI", "IMAGENAME eq " + name],
                                capture_output=True, check=False, timeout=20, creationflags=subprocess.CREATE_NO_WINDOW)
        if result.returncode or not result.stdout.strip():
            raise RuntimeError("Cannot verify that the desktop and workers have exited")
        for row in csv.reader(result.stdout.decode("mbcs", errors="replace").splitlines()):
            if row and row[0].casefold() == name.casefold():
                raise RuntimeError("请保存工作，完全退出 DSH 和拉表工作进程后再操作。")


@contextmanager
def exclusive(lock):
    sync.ordinary(lock)
    payload = f"{os.getpid()}\n".encode("ascii")
    temporary = getattr(os, "O_TEMPORARY", 0)
    fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY | temporary, 0o600)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
            yield
    finally:
        if not temporary and lock.is_file() and lock.read_bytes() == payload:
            lock.unlink()


@contextmanager
def desktop_lock(profile):
    stopped()
    with exclusive(profile / "lock"):
        stopped()
        if (profile / "package.json.lock").exists():
            raise RuntimeError("The official plugin manager is busy")
        yield


def guard_override(profile):
    extra = sync.ordinary(profile.parent.parent / PATCH)
    if extra.is_file() and any(name in extra.read_bytes() for name in (b"genshin-calculator", desktop.BUNDLE.encode())):
        raise ValueError("A higher priority DSH home patch also configures this plugin")


def component_stamp(worker, expected=None):
    """Pin the whole external runtime, its signed database and the live protocol."""
    delivery.check_paths(worker)
    command, database = Path(worker["command"]), Path(worker["database"])
    if command.name != "GenshinDSHWorker.exe" or not Path(worker["cwd"]).is_dir() or database.name != "genshin.db":
        raise ValueError("Unsupported external component layout")
    internal = sync.ordinary(command.parent / "_internal")
    if not internal.is_dir():
        raise ValueError("The previous frozen runtime is missing")
    runtime = hashlib.sha256()
    for parent, dirs, files in os.walk(internal, onerror=_walk_error):
        dirs.sort()
        for name in dirs:
            sync.ordinary(Path(parent) / name)
        for name in sorted(files):
            path = sync.ordinary(Path(parent) / name)
            runtime.update(path.relative_to(internal).as_posix().encode() + b"\0" + bytes.fromhex(sync.digest(path)))
    stamp = {"command": sync.digest(command), "internal": runtime.hexdigest(),
             "database": {name: sync.digest(sync.ordinary(database.parent / name)) for name in sorted(sync.DB_FILES)}}
    # Compare before launching any displaced runtime. Its files stay in their
    # original locations, so the profile backup alone cannot prove usability.
    if expected is not None and stamp != expected["files"]:
        raise ValueError("The original external components changed")
    pair = desktop.read(database.parent / sync.LIVE_PAIR_MANIFEST_FILENAME)
    manifest = desktop.read(database.parent / sync.LIVE_MANIFEST_FILENAME)
    proof = desktop.read(database.parent / sync.LIVE_PAIR_PROOF_FILENAME)
    sync.validate_live_pair_proof(proof, pair, manifest, trust_verifier=sync.VERIFY)
    if (manifest["database"]["sha256"] != stamp["database"][database.name]
            or manifest["database"]["size_bytes"] != database.stat().st_size):
        raise ValueError("The original database differs from its signed manifest")
    build = (internal / "dsh-worker-build.txt").read_text(encoding="ascii").strip()
    if not re.fullmatch(r"worker-[0-9a-f]{32}", build):
        raise ValueError("Cannot identify the original external worker")
    identity = delivery.probe(worker, build, previous=True)
    if (identity["version"] != pair["app"]["app_version"] or identity["database"] != manifest["database_release_id"]
            or expected is not None and identity != expected["identity"]):
        raise ValueError("The original external worker or qualified database differs")
    return {"files": stamp, "identity": identity}


def managed_guard(state):
    path = sync.ordinary(state / "dsh-genshin-runtime-v1/state.sqlite")
    if any(os.path.lexists(str(path) + suffix) for suffix in ("-journal", "-wal", "-shm")):
        raise ValueError("A component operation or unfinished journal is present")
    if path.exists():
        conn = sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)
        try:
            values = conn.execute("SELECT v FROM state WHERE k IN ('active','activeId','activation')")
            if any(json.loads(row[0]) is not None for row in values):
                raise ValueError("A managed component takes precedence. No activation has been changed")
        finally:
            conn.close()


def mapping(node):
    if not isinstance(node, yaml.MappingNode):
        raise TypeError("Expected a desktop plugin mapping")
    result = {}
    for key, value in node.value:
        if not isinstance(key, yaml.ScalarNode) or key.value in result or key.value == "<<":
            raise ValueError("Ambiguous desktop configuration")
        result[key.value] = value
    return result


_PILOTS = ("actions", "sources", "impact")
_STUDY = ("mechanics", "followup")


def read_assistant_profile(path):
    """This is a narrowly scoped development option, never an arbitrary config overlay."""
    def unique(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError("Duplicate assistant profile key")
        return result
    data = json.loads(sync.ordinary(path.absolute()).read_bytes(), object_pairs_hook=unique)
    if (not isinstance(data, dict) or set(data) != {"assistant"}
            or not isinstance(data["assistant"], dict)
            or set(data["assistant"]) - {"flowSupport", "flowPilots", "flowStudy"}):
        raise ValueError("Expected assistant.flowSupport and optionally flowPilots and flowStudy")
    flags = data["assistant"].get("flowSupport")
    if (not isinstance(flags, dict) or set(flags) != {"scope", "evidence", "comparison", "reminders"}
            or not all(type(v) is bool for v in flags.values())):
        raise ValueError("Expected four boolean flowSupport switches")
    if "flowPilots" in data["assistant"]:
        pilots = data["assistant"]["flowPilots"]
        if (not isinstance(pilots, dict) or set(pilots) != set(_PILOTS)
                or not all(type(v) is bool for v in pilots.values())):
            raise ValueError("Expected three boolean flowPilots switches")
    if "flowStudy" in data["assistant"]:
        study = data["assistant"]["flowStudy"]
        if ("flowPilots" not in data["assistant"] or not isinstance(study, dict)
                or set(study) != set(_STUDY) or not all(type(v) is bool for v in study.values())):
            raise ValueError("Expected flowPilots and two boolean flowStudy switches")
    return data["assistant"]


def read_flow_profile(path):
    return read_assistant_profile(path)["flowSupport"]


def _flow_edits(text, config_node, settings, flags, name="flowSupport"):
    """Keep existing indentation, comments and user options outside the switches."""
    node, value = config_node, settings
    for key, new in (("assistant", {name: flags}), (name, flags)):
        nodes = mapping(node)
        if key not in nodes:
            if node.flow_style:
                pos = node.start_mark.index + 1
                insertion = json.dumps(key) + ": " + json.dumps(new) + (", " if nodes else "")
            else:
                first = node.value[0][0].start_mark
                newline = "\r\n" if "\r\n" in text else "\n"
                pos = first.index
                insertion = key + ": " + json.dumps(new) + newline + " " * first.column
            value[key] = new
            return [(pos, pos, insertion)]
        node, value = nodes[key], value[key]
    nodes = mapping(node)
    if set(nodes) != set(flags) or not all(type(v) is bool for v in value.values()):
        raise ValueError(f"Existing {name} is ambiguous or incomplete")
    value.update(flags)
    return [(n.start_mark.index, n.end_mark.index, json.dumps(flags[k])) for k, n in nodes.items()]


def external_patch(original: bytes, profile: Path, worker: dict, *, flow_support=None, flow_pilots=None, flow_study=None):
    """Edit the worker paths and, only on request, local flow support."""
    text = original.decode("utf-8")
    if any(isinstance(t, (yaml.AliasToken, yaml.AnchorToken)) for t in yaml.scan(text, Loader=yaml.SafeLoader)):
        raise ValueError("Cannot safely change a shared YAML node")
    root = yaml.compose(text, Loader=yaml.SafeLoader)
    if not isinstance(root, yaml.SequenceNode):
        raise TypeError("Expected desktop patch entries")
    rows = [mapping(row) for row in root.value]
    targets = [i for i, row in enumerate(rows) if getattr(row.get("id"), "value", None) == "genshin-calculator"]
    if len(targets) != 1:
        raise ValueError("Expected exactly one configured Genshin plugin")
    index, = targets
    config = mapping(rows[index]["config"])
    nodes = mapping(config["worker"])
    before = yaml.safe_load(text)
    settings = before[index]["config"]
    prior = settings["worker"]
    keys = {"command", "database", "cwd"}
    if (set(nodes) != keys | {"args"} or not all(isinstance(nodes[key], yaml.ScalarNode) and
            str(nodes[key].style) not in ("|", ">") and isinstance(prior[key], str) for key in keys)
            or prior["args"] != worker["args"] or worker["args"] != ["--immutable-database"]):
        raise ValueError("An existing external immutable worker configuration is required")
    if before[index].get("disabled"):
        raise ValueError("The plugin is disabled")
    state = Path(settings.get("stateDir", profile / "genshin"))
    if not state.is_absolute() or state.is_relative_to(profile / "node_modules"):
        raise ValueError("Unexpected plugin state location")
    edits = [(nodes[k].start_mark.index, nodes[k].end_mark.index, json.dumps(worker[k], ensure_ascii=False))
             for k in keys]
    if flow_support is not None:
        edits.extend(_flow_edits(text, rows[index]["config"], settings, flow_support))
    for start, end, replacement in sorted(edits, reverse=True):
        text = text[:start] + replacement + text[end:]
    settings["worker"] = worker
    if flow_support is not None:
        # Resolve positions again: flowSupport may have just created assistant.
        for name, flags, keys in (("flowPilots", flow_pilots, _PILOTS), ("flowStudy", flow_study, _STUDY)):
            if flags is None:
                if name not in settings["assistant"]:
                    continue
                # A pinned older experiment must not silently inherit a later treatment.
                flags = dict.fromkeys(keys, False)
            modified = yaml.compose(text, Loader=yaml.SafeLoader)
            node = mapping(modified.value[index])["config"]
            changes = _flow_edits(text, node, settings, flags, name)
            for start, end, replacement in sorted(changes, reverse=True):
                text = text[:start] + replacement + text[end:]
    if yaml.safe_load(text) != before:
        raise ValueError("Unexpected desktop settings would change")
    return text.encode("utf-8"), prior, sync.ordinary(state)


def _linked_dependency(profile, path, relative):
    """Admit a declared, unrelated top-level pnpm link as a link, never its tree."""
    name = relative.as_posix()
    if (name.casefold() == desktop.BUNDLE.casefold()
            or not re.fullmatch(r"(?:@[a-zA-Z0-9_-][\w.-]*/)?[a-zA-Z0-9_-][\w.-]*", name)):
        raise ValueError("Unexpected linked module location")
    manifest = desktop.read(sync.ordinary(profile / "package.json"))
    lock = yaml.safe_load(sync.ordinary(profile / "pnpm-lock.yaml").read_bytes())
    spec = manifest["dependencies"].get(name)
    item = lock["importers"]["."]["dependencies"].get(name)
    if (not isinstance(spec, str) or not spec.startswith("link:") or not isinstance(item, dict)
            or item.get("specifier") != spec or item.get("version") != spec):
        raise ValueError("Unrecognised linked dependency or mismatched lockfile")
    target = Path(spec[5:])
    raw = os.readlink(path)
    if (not target.is_absolute() or target.drive.startswith("\\") or ".." in target.parts
            or target.is_relative_to(profile.parent) or profile.is_relative_to(target)
            or Path(raw.removeprefix("\\\\?\\")) != target or not sync.ordinary(target).is_dir()):
        raise ValueError("Unexpected external dependency link target")
    return b"link\0" + name.encode() + b"\0" + raw.encode() + b"\0"


def module_inventory(directory, *, profile=None):
    all_files, others = hashlib.sha256(), hashlib.sha256()
    modules = sync.ordinary(directory)
    if not modules.is_dir():
        raise ValueError("Missing desktop node_modules")
    for parent, dirs, files in os.walk(modules, onerror=_walk_error):
        dirs.sort()
        for name in dirs.copy():
            path = Path(parent) / name
            if path.is_symlink():
                binding = _linked_dependency(profile or modules.parent, path, path.relative_to(modules))
                all_files.update(binding)
                others.update(binding)
                dirs.remove(name)
            else:
                sync.ordinary(path)
        for name in sorted(files):
            path = sync.ordinary(Path(parent) / name)
            relative = path.relative_to(modules)
            binding = relative.as_posix().encode() + b"\0" + bytes.fromhex(sync.digest(path))
            all_files.update(binding)
            if not relative.is_relative_to(MODULE) and relative not in MODULE_METADATA:
                others.update(binding)
    return {"modules": all_files.hexdigest(), "unrelated": others.hexdigest()}


def inventory(profile):
    return {**module_inventory(profile / "node_modules"),
            **{name: sync.digest(sync.ordinary(profile / name)) for name in META}}


def _walk_error(error):
    raise error


def atomic(path, data):
    sync.ordinary(path)
    temp = path.with_name(".genshin-" + uuid4().hex + ".tmp")
    with temp.open("xb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temp, path)


def record(transaction, data, status):
    data["status"] = status
    atomic(transaction / "journal.json", json.dumps(data, indent=2).encode("utf-8"))


def snapshot(profile, target, *, stage=False):
    if not stage:
        target.mkdir()
    for name in META:
        if stage and name == PATCH:
            (target / name).write_bytes(b"[]\n")
        else:
            shutil.copyfile(profile / name, target / name)
    # On Windows copytree can recreate a long directory link as a file link.
    # Copy only its binding, never data or permissions from the other project.
    source = profile / "node_modules"
    links = {}

    def preserve_links(parent, names):
        omitted = []
        for name in names:
            path = Path(parent) / name
            if path.is_symlink():
                relative = path.relative_to(source)
                _linked_dependency(profile, path, relative)
                links[relative] = os.readlink(path)
                omitted.append(name)
        return omitted

    shutil.copytree(source, target / "node_modules", symlinks=True, ignore=preserve_links)
    for relative, link in links.items():
        (target / "node_modules" / relative).symlink_to(link, target_is_directory=True)


def _known_file(profile, journal, name):
    path = sync.ordinary(profile / name)
    if not path.is_file() or sync.digest(path) not in (journal["before"][name], journal["after"][name]):
        raise ValueError("Unknown profile metadata. Refusing to overwrite later edits")


def known_profile(profile, transaction, journal):
    """A stopped swap can only produce an exact old/new file or a parked tree."""
    if "after" not in journal:
        raise ValueError("No verified target inventory for this interrupted transaction")
    for name in META:
        _known_file(profile, journal, name)
    modules = sync.ordinary(profile / "node_modules")
    if not modules.exists():
        parked = journal.get("parked", "")
        if not re.fullmatch(r"parked-[a-f0-9]{32}", parked):
            raise ValueError("Missing modules outside an interrupted swap")
        modules = sync.ordinary(transaction / parked)
    if module_inventory(modules, profile=profile)["modules"] not in (journal["before"]["modules"], journal["after"]["modules"]):
        raise ValueError("Unknown module tree. Refusing to overwrite later plugin changes")


def exchange(profile, source, transaction, journal, status, *, patch=None):
    """Swap only between inventories measured before the first profile write."""
    known_profile(profile, transaction, journal)
    current = profile / "node_modules"
    if current.exists():
        journal["parked"] = "parked-" + uuid4().hex
        record(transaction, journal, status)
        current.rename(transaction / journal["parked"])
    (source / "node_modules").rename(current)
    journal.pop("parked", None)
    record(transaction, journal, status)
    expected = journal["before" if status == "restoring" else "after"]
    for name in META:
        _known_file(profile, journal, name)
        value = patch if name == PATCH and patch is not None else (source / name).read_bytes()
        if hashlib.sha256(value).hexdigest() != expected[name]:
            raise ValueError("Transaction source changed")
        if (profile / name).read_bytes() != value:
            atomic(profile / name, value)
    if inventory(profile) != expected:
        raise RuntimeError("Profile verification failed")


def _previous_worker(profile, before, journal):
    old = yaml.safe_load((before / PATCH).read_bytes())
    config, = [row["config"] for row in old if row.get("id") == "genshin-calculator"]
    managed_guard(Path(config.get("stateDir", profile / "genshin")))
    component_stamp(config["worker"], journal["previous_components"])
    return config["worker"]


def restore(profile, transaction, journal):
    before = transaction / "before"
    if inventory(before) != journal["before"]:
        raise ValueError("The recovery copy has changed")
    guard_override(profile)
    known_profile(profile, transaction, journal)
    previous = _previous_worker(profile, before, journal)
    # Keep the displaced files as well. Never roll back conversations, plans,
    # review decisions, the worker's domain or a managed component database.
    new = transaction / ("restore-" + uuid4().hex)
    snapshot(before, new)
    displaced = new / "displaced"
    displaced.mkdir()
    for name in META:
        if sync.ordinary(profile / name).is_file():
            shutil.copyfile(profile / name, displaced / name)
    if inventory(new) != journal["before"]:
        raise ValueError("The staged recovery copy has changed")
    stopped()
    record(transaction, journal, "restoring")
    exchange(profile, new, transaction, journal, "restoring")
    component_stamp(previous, journal["previous_components"])
    guard_override(profile)
    if inventory(profile) != journal["before"]:
        raise ValueError("The profile changed during the final recovery check")
    record(transaction, journal, "restored")


def manager(profile, archive):
    settings = yaml.safe_load(sync.ordinary(profile / "node_modules/.modules.yaml").read_bytes())
    store = Path(settings["storeDir"])
    if (not store.is_absolute() or settings.get("nodeLinker") != "hoisted"
            or not re.fullmatch(r"v[0-9]+", store.name)):
        raise ValueError("Unsupported desktop package store layout")
    with tempfile.TemporaryDirectory(prefix="dsh-offline-") as tmp:
        env = delivery.clean_environment(Path(tmp))
        env.update(ELECTRON_RUN_AS_NODE="1", DSH_HOME=str(profile.parent.parent))
        cmd = [desktop.EXE, "--expose-internals", desktop.CLI, "plugin", "--profile", profile.name, "add",
               "--offline", "--ignore-scripts", "--ignore-pnpmfile", "--store-dir", store.parent, archive]
        result = subprocess.run(cmd, env=env, cwd=tmp, stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                check=False, timeout=180, creationflags=subprocess.CREATE_NO_WINDOW)
        if result.returncode:
            raise RuntimeError("The official offline package manager failed")


def relocate_manager(stage, source, destination):
    """Sibling profiles share lockfile-relative URLs, but pnpm also stores absolute roots."""
    modules = stage / "node_modules"
    settings = sync.ordinary(modules / ".modules.yaml")
    if settings.is_file():
        data = yaml.safe_load(settings.read_bytes())
        virtual = Path(data["virtualStoreDir"])
        if virtual.is_absolute():
            if virtual != source / "node_modules/.pnpm":
                raise ValueError("Unsupported external virtual store")
            data["virtualStoreDir"] = str(destination / "node_modules/.pnpm")
            atomic(settings, json.dumps(data, ensure_ascii=False, indent=2).encode())
        elif virtual != Path(".pnpm"):
            raise ValueError("Unsupported relative virtual store")
    workspace = sync.ordinary(modules / ".pnpm-workspace-state-v1.json")
    if workspace.is_file():
        data = desktop.read(workspace)
        projects = data["projects"]
        if len(projects) != 1 or Path(next(iter(projects))) != source:
            raise ValueError("Expected a single desktop package-manager project")
        data["projects"] = {str(destination): next(iter(projects.values()))}
        atomic(workspace, json.dumps(data, ensure_ascii=False, indent=2).encode())


def unrelated(profile):
    manifest = desktop.read(profile / "package.json")
    if manifest["dsh"]["profile"]["bundles"].count(desktop.BUNDLE) != 1:
        raise ValueError("Expected an already installed Genshin plugin")
    manifest["dependencies"].pop(desktop.BUNDLE)
    lock = yaml.safe_load(sync.ordinary(profile / "pnpm-lock.yaml").read_bytes())
    lock["importers"]["."]["dependencies"].pop(desktop.BUNDLE)
    for section in ("packages", "snapshots"):
        lock[section] = {key: value for key, value in lock[section].items()
                         if not key.startswith(desktop.BUNDLE + "@")}
    return manifest, lock


def installed_version(profile):
    data = desktop.read(profile / "node_modules" / MODULE / "package.json")
    if data["name"] != desktop.BUNDLE:
        raise ValueError("Unexpected installed package")
    return data["version"]


def verify(profile, ready):
    guard_override(profile)
    package = ready["package"]
    manifest = desktop.read(profile / "package.json")
    if (manifest["dsh"]["profile"]["bundles"].count(desktop.BUNDLE) != 1
            or manifest["dependencies"][desktop.BUNDLE] != "file:" + Path(package["package"]).as_posix()):
        raise ValueError("The package manager selected a different source")
    desktop.check_files(profile, package)
    original = sync.ordinary(profile / PATCH).read_bytes()
    _, worker, state = external_patch(original, profile, ready["worker"])
    if worker != ready["worker"]:
        raise ValueError("The desktop worker configuration differs from this delivery")
    if "flow_support" in ready:
        expected, _, _ = external_patch(original, profile, ready["worker"], flow_support=ready["flow_support"],
                                        flow_pilots=ready.get("flow_pilots"), flow_study=ready.get("flow_study"))
        if yaml.safe_load(original) != yaml.safe_load(expected):
            raise ValueError("The desktop flowSupport, flowPilots or flowStudy configuration differs from the requested profile")
    managed_guard(state)


def install(profile, ready, previous):
    with desktop_lock(profile), exclusive(profile / "package.json.lock"):
        guard_override(profile)
        if installed_version(profile) != previous:
            raise ValueError("The installed version differs from --from-version")
        original = sync.ordinary(profile / PATCH).read_bytes()
        updated, prior, state = external_patch(original, profile, ready["worker"],
                                               flow_support=ready.get("flow_support"), flow_pilots=ready.get("flow_pilots"),
                                               flow_study=ready.get("flow_study"))
        managed_guard(state)
        prior_stamp = component_stamp(prior)
        before = inventory(profile)
        other = unrelated(profile)
        volume = sum(p.stat().st_size for p in (profile / "node_modules").rglob("*") if p.is_file())
        if shutil.disk_usage(profile).free < 4 * volume + 128 * 1024**2:
            raise ValueError("Insufficient space for a verified backup and rollback")
        tx = uuid4().hex
        transaction = sync.ordinary(profile / TRANSACTIONS / tx)
        # Let the official manager edit a short-lived sibling. Never infer
        # manager ownership of any unrecognised changes to the user's profile.
        with tempfile.TemporaryDirectory(prefix="genshin-stage-", dir=profile.parent) as work:
            stage = sync.ordinary(Path(work))
            snapshot(profile, stage, stage=True)
            relocate_manager(stage, profile, stage)
            manager(stage, ready["package"]["package"])
            relocate_manager(stage, stage, profile)
            desktop.check_files(stage, ready["package"])
            after = inventory(stage)
            after[PATCH] = hashlib.sha256(updated).hexdigest()
            if (unrelated(stage) != other or after["unrelated"] != before["unrelated"]
                    or after["pnpm-workspace.yaml"] != before["pnpm-workspace.yaml"]):
                raise ValueError("An unrelated package or workspace setting changed in staging")
            transaction.mkdir(parents=True)
            snapshot(profile, transaction / "before")
            if inventory(transaction / "before") != before or inventory(profile) != before:
                raise ValueError("The profile changed while taking the backup")
            stopped()
            guard_override(profile)
            managed_guard(state)
            journal = {"before": before, "after": after, "previous": previous, "version": ready["package"]["version"],
                       "profile": str(profile), "previous_components": prior_stamp}
            record(transaction, journal, "applying")
            try:
                exchange(profile, stage, transaction, journal, "applying", patch=updated)
                verify(profile, ready)
                if inventory(profile) != after:
                    raise ValueError("The profile changed after installation")
                record(transaction, journal, "installed")
            except BaseException as error:
                try:
                    stopped()
                    restore(profile, transaction, journal)
                except BaseException as recovery:
                    raise RuntimeError(f"Upgrade interrupted. Inspect transaction {tx} before restarting") from recovery
                raise RuntimeError(f"Upgrade failed. Previous installation verified and restored. Transaction {tx}") from error
        return {"transaction": tx, "from": previous, "to": journal["version"], "build": ready["build"]}


def rollback(profile, tx, *, interrupted=False):
    if not re.fullmatch("[a-f0-9]{32}", tx):
        raise ValueError("Expected a transaction ID")
    with desktop_lock(profile), exclusive(profile / "package.json.lock"):
        guard_override(profile)
        transaction = sync.ordinary(profile / TRANSACTIONS / tx)
        journal = desktop.read(transaction / "journal.json")
        if journal["profile"] != str(profile):
            raise ValueError("This recovery copy belongs to another profile")
        if interrupted:
            if journal["status"] not in ("applying", "restoring"):
                raise ValueError("No matching interrupted transaction. Refusing to overwrite configuration")
            known_profile(profile, transaction, journal)
        elif journal["status"] != "installed" or journal["after"] != inventory(profile):
            raise ValueError("The profile changed since installation. No automatic rollback is safe")
        restore(profile, transaction, journal)
        return {"transaction": tx, "restored": journal["previous"]}


def main(argv=None):
    cli = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = cli.add_subparsers(dest="action", required=True)
    for action in ("prepare", "install", "check", "rollback", "recover"):
        command = commands.add_parser(action)
        if action not in ("rollback", "recover"):
            command.add_argument("--name", required=True, type=sync.name_arg)
            command.add_argument("--store", required=True, type=Path)
        else:
            command.add_argument("--transaction", required=True)
        if action != "prepare":
            command.add_argument("--dsh-home", type=Path, required=True)
        if action in ("install", "check"):
            command.add_argument("--expect", required=True)
            command.add_argument("--flow-profile", type=Path, help="Local assistant.flowSupport and optional flowPilots/flowStudy JSON")
        if action == "install":
            command.add_argument("--from-version", required=True)
    args = cli.parse_args(argv)
    if args.action != "prepare":
        profile = sync.ordinary(args.dsh_home.absolute() / "profiles/desktop")
        if not profile.is_dir():
            raise ValueError("Missing existing desktop profile")
    if args.action in ("rollback", "recover"):
        return rollback(profile, args.transaction, interrupted=args.action == "recover")
    store = sync.ordinary(args.store.absolute())
    if args.action == "prepare":
        ready = delivery.prepare(store, args.name)
        return {"version": ready["package"]["version"], "build": ready["build"],
                "database": ready["database"], "expect": ready["identity"]}
    if args.action == "install":
        stopped()
    ready = delivery.staged(store, args.name, run=False)
    if ready["identity"] != args.expect:
        raise ValueError("Delivery fingerprint mismatch")
    if args.flow_profile is not None:
        settings = read_assistant_profile(args.flow_profile)
        ready["flow_support"] = settings["flowSupport"]
        if "flowPilots" in settings:
            ready["flow_pilots"] = settings["flowPilots"]
        if "flowStudy" in settings:
            ready["flow_study"] = settings["flowStudy"]
    if store.is_relative_to(profile) or profile.is_relative_to(store):
        raise ValueError("Keep component delivery separate from the desktop profile")
    delivery.probe(ready["worker"], ready["build"])
    if args.action == "install":
        return install(profile, ready, args.from_version)
    verify(profile, ready)
    return {"verified": ready["package"]["version"], "build": ready["build"], "database": ready["database"]}


if __name__ == "__main__":
    try:
        print(json.dumps(main(), ensure_ascii=False, indent=2))
    except (yaml.YAMLError, json.JSONDecodeError, KeyError, TypeError):
        sys.exit("Unsupported or damaged profile metadata. No configuration details are printed.")
    except (OSError, ValueError, RuntimeError, sqlite3.Error, subprocess.SubprocessError) as exc:
        sys.exit(str(exc) if isinstance(exc, (ValueError, RuntimeError)) else type(exc).__name__)
