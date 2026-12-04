"""Prepare a DSH component feed for the existing offline release signer."""

import argparse
import base64
import gzip
import hashlib
import json
import os
import re
import shutil
import sys
import tarfile
from contextlib import ExitStack
from datetime import datetime, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "src"))
from genshin_app.release_pair_trust import ALGORITHM, build_trust_verifier


def canonical(data):
    return json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":"), sort_keys=True).encode("utf-8")


def write_json(path, data):
    with path.open("xb") as file:
        file.write(canonical(data))


def base_url(value):
    url = urlsplit(value)
    if (not value.startswith("https://") or not url.hostname or url.username is not None
            or url.port == 0 or not re.fullmatch(r"[A-Za-z0-9.-]+(?::\d+)?", url.netloc)
            or not re.fullmatch(r"/[A-Za-z0-9._~+/-]+", url.path)
            or any(part in ("", ".", "..", "latest") for part in url.path.strip("/").split("/"))
            or url.geturl() != value):
        raise argparse.ArgumentTypeError("expected an immutable HTTPS asset directory")
    return value.rstrip("/")


def publish_paths(files, base, blobs, *, batch=False):
    if not base:
        return
    for file in files:
        file["source"] = f"{base}/{file['download_sha256']}.gz"
    if batch and len(files) > 1:
        # The signed order and compressed sizes delimit each member. No archive
        # paths or unsigned metadata are accepted from this optional transport.
        members = [[f["download_sha256"], f["download_bytes"]] for f in files]
        key = hashlib.sha256(canonical(members)).hexdigest()
        with (blobs / f"batch-{key}.bin").open("xb") as dest:
            for digest, _ in members:
                with (blobs / f"{digest}.gz").open("rb") as src:
                    shutil.copyfileobj(src, dest)


def regular(path):
    if path.is_symlink() or path.resolve() != path.absolute() or not path.is_file():
        raise ValueError(f"expected a regular release file: {path.name}")
    return path


def pack(path, name, blobs):
    source_hash = hashlib.sha256()
    with ExitStack() as cleanup:
        scratch = NamedTemporaryFile(dir=blobs, delete=False)
        temp = Path(scratch.name)
        cleanup.callback(temp.unlink, missing_ok=True)
        size = 0
        with scratch, regular(path).open("rb") as src, gzip.GzipFile(
            filename="", mode="wb", fileobj=scratch, compresslevel=1, mtime=0
        ) as dst:
            while chunk := src.read(1024 * 1024):
                source_hash.update(chunk)
                size += len(chunk)
                dst.write(chunk)
        with temp.open("rb") as archive:
            transport_hash = hashlib.file_digest(archive, "sha256").hexdigest()
        target = blobs / f"{transport_hash}.gz"
        transport_size = temp.stat().st_size
        if not target.exists():
            os.replace(temp, target)
        return dict(path=name, source="assets/" + target.name, bytes=size, sha256=source_hash.hexdigest(),
                    encoding="gzip", download_bytes=transport_size, download_sha256=transport_hash)


def prepare(args):
    worker = args.worker_directory.absolute()
    identity = worker / "_internal/dsh-worker-build.txt"
    if identity.exists():
        stamp = regular(identity).read_text(encoding="ascii").strip()
        if not re.fullmatch(r"worker-[0-9a-f]{32}", stamp) or stamp != args.worker_id:
            raise ValueError("worker-id must match the frozen dsh-worker-build.txt")
    db = regular(args.database.absolute())
    destination = args.output.absolute()
    if (not worker.is_dir() or worker.resolve() != worker or destination.is_relative_to(worker)
            or destination.resolve() != destination):
        raise ValueError("use a dedicated output outside the frozen worker directory")
    worker_files = []
    for directory, names, files in os.walk(worker, followlinks=False):
        parent = Path(directory)
        if any((parent / name).resolve() != parent / name for name in names):
            raise ValueError("a worker release cannot include redirected directories")
        worker_files.extend(regular(parent / name) for name in files)
    entries = sorted((f.relative_to(worker).as_posix(), f) for f in worker_files)
    if args.worker_entry not in dict(entries):
        raise ValueError("worker entry missing from the frozen directory")
    database_files = [db, *(regular(p.absolute()) for p in args.sidecar)]
    if len({f.name.casefold() for f in database_files}) != len(database_files):
        raise ValueError("duplicate database file name")
    destination.mkdir(parents=True, exist_ok=False)
    blobs = destination / "assets"
    blobs.mkdir()
    document = dict(
        contract="genshin-dsh-runtime-combination-v1", id=args.generation, platform=args.platform,
        arch=args.arch, channel=args.channel, protocol=1, plugins=args.plugin, hosts=args.host,
        worker=dict(id=args.worker_id, entry=args.worker_entry, files=[pack(f,n,blobs) for n,f in entries]),
        database=dict(id=args.database_id, entry=db.name, files=[pack(f,f.name,blobs) for f in database_files]),
    )
    if args.plugin or args.host:
        if not (args.plugin and args.host) or args.format == "v2":
            raise ValueError("legacy format requires both plugin and host lists")
    elif args.format == "v1":
        raise ValueError("v1 requires both plugin and host lists")
    else:
        for key in ("protocol", "plugins", "hosts"):
            del document[key]
        document.update(contract="genshin-dsh-runtime-combination-v2", protocols=[1],
                        maintenance={"min": 2, "max": 2}, storage={"read": [1], "write": 1})
    publish_paths(document["worker"]["files"], args.worker_base, blobs, batch=True)
    publish_paths(document["database"]["files"], args.database_base, blobs)
    write_json(destination / "combination.signing.json", document)


def attach(args, name):
    unsigned = json.loads((args.output / name).read_bytes())
    signature = dict(algorithm=ALGORITHM, key_id=args.key_id,
                     value=base64.urlsafe_b64encode(args.signature.read_bytes()).rstrip(b"=").decode("ascii"))
    verifier = build_trust_verifier(json.loads(args.trust_keys.read_bytes()))
    if not verifier or not verifier(unsigned, signature):
        raise ValueError("offline signature does not match payload and supplied trust anchors")
    return {**unsigned, "signature": signature}


def index(args):
    now = datetime.now(timezone.utc)
    expiry = datetime.fromisoformat(args.expires_at)
    if args.sequence < 1 or expiry.tzinfo is None or expiry <= now:
        raise ValueError("positive sequence and future expiry with time zone required")
    if args.reuse_combination:
        if args.signature or args.key_id:
            raise ValueError("use a previous signed combination or a new signature, not both")
        raw = regular(args.reuse_combination).read_bytes()
        combination = json.loads(raw)
        if raw != canonical(combination):
            raise ValueError("expected canonical signed combination")
        unsigned = combination.copy()
        signature = unsigned.pop("signature")
        verifier = build_trust_verifier(json.loads(args.trust_keys.read_bytes()))
        if not verifier or not verifier(unsigned, signature):
            raise ValueError("invalid reused combination signature")
        expected = args.output / "combination.signing.json"
        if expected.exists() and expected.read_bytes() != canonical(unsigned):
            raise ValueError("reused combination differs from prepared assets")
    else:
        if not args.signature or not args.key_id:
            raise ValueError("provide --signature and --key-id or --reuse-combination")
        combination = attach(args, "combination.signing.json")
    payload = dict(sequence=args.sequence, channel=combination["channel"],
                   issued_at=now.isoformat(timespec="seconds"), expires_at=expiry.isoformat(timespec="seconds"))
    if combination["contract"].endswith("-v2"):
        target = combination["id"]
        combinations = [combination]
        graph = dict(targets=[dict(platform=combination["platform"], arch=combination["arch"], id=target)],
                     steps=[dict(to=target, **{"from": origin}) for origin in [None, *args.upgrade_from]], revoked=[])
        if args.graph:
            if args.upgrade_from:
                raise ValueError("choose graph or upgrade-from")
            graph = json.loads(args.graph.read_bytes())
            if set(graph) != {"targets", "steps", "revoked", "additional"}:
                raise ValueError("graph requires targets, steps, revoked and additional signed combinations")
            combinations.extend(graph.pop("additional"))
        payload.update(contract="genshin-dsh-runtime-index-v2", combinations=[
            dict(payload=c, sha256=hashlib.sha256(json.dumps(c, ensure_ascii=False, separators=(",", ":"),
                                                           sort_keys=True).encode()).hexdigest())
            for c in combinations], **graph)
    else:
        if args.graph or args.upgrade_from:
            raise ValueError("upgrade paths require v2")
        payload.update(contract="genshin-dsh-runtime-index-v1", combination=combination)
    args.output.mkdir(parents=True, exist_ok=True)
    saved = args.output / "combination.signed.json"
    if saved.exists():
        if saved.read_bytes() != canonical(combination):
            raise ValueError("previous signed combination changed")
    else:
        write_json(saved, combination)
    write_json(args.output / "index.signing.json", payload)


def finalize(args):
    index_doc = attach(args, "index.signing.json")
    combinations = ([index_doc["combination"]] if "combination" in index_doc else
                    [row["payload"] for row in index_doc["combinations"]])
    for signed in combinations:
        combination = signed.copy()
        signature = combination.pop("signature")
        if not build_trust_verifier(json.loads(args.trust_keys.read_bytes()))(combination, signature):
            raise ValueError("invalid nested signature")
    write_json(args.output / "index.json", index_doc)


def notice(args):
    now = datetime.now(timezone.utc)
    expiry = datetime.fromisoformat(args.expires_at)
    if args.sequence < 1 or expiry.tzinfo is None or expiry <= now:
        raise ValueError("positive sequence and future expiry with time zone required")
    if not re.fullmatch(r"https://github.com/Aiur-wzy/gs_ai_calculator/releases/tag/[A-Za-z0-9._-]+", args.page, re.I):
        raise ValueError("use a specific project release page")
    with tarfile.open(regular(args.package), "r:gz") as archive:
        metadata = json.load(archive.extractfile("package/package.json"))
        if metadata["name"] != "@genshin-calc/dsh-genshin":
            raise ValueError("unexpected plugin")
    args.output.mkdir(parents=True, exist_ok=True)
    write_json(args.output / "notice.signing.json", dict(
        contract="genshin-dsh-plugin-notice-v1", channel=args.channel, sequence=args.sequence,
        issued_at=now.isoformat(timespec="seconds"), expires_at=expiry.isoformat(timespec="seconds"),
        version=metadata["version"], page=args.page, package_sha256=hashlib.sha256(args.package.read_bytes()).hexdigest()))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    build = actions.add_parser("prepare", help="compress frozen files and emit a canonical signing payload")
    build.add_argument("--worker-directory", type=Path, required=True)
    build.add_argument("--worker-entry", default="GenshinDSHWorker.exe")
    build.add_argument("--database", type=Path, required=True)
    build.add_argument("--worker-base", type=base_url, help="immutable HTTPS directory for engine release assets")
    build.add_argument("--database-base", type=base_url, help="immutable HTTPS directory for database release assets")
    build.add_argument("--sidecar", type=Path, action="append", default=[])
    for name in ("worker-id", "database-id", "generation"):
        build.add_argument("--" + name, required=True)
    build.add_argument("--format", choices=["v1", "v2"])
    for name in ("plugin", "host"):
        build.add_argument("--" + name, action="append")
    build.add_argument("--platform", default="win32")
    build.add_argument("--arch", default="x64")
    build.add_argument("--channel", default="stable")
    build.set_defaults(run=prepare)
    add_index = actions.add_parser("index", help="verify the combination signature and prepare the index")
    add_index.add_argument("--upgrade-from", action="append", default=[])
    add_index.add_argument("--graph", type=Path)
    add_index.add_argument("--reuse-combination", type=Path, help="verify and reuse combination.signed.json when renewing")
    add_index.add_argument("--sequence", type=int, required=True)
    add_index.add_argument("--expires-at", required=True)
    add_index.set_defaults(run=index)
    finish = actions.add_parser("finalize", help="verify both signatures and emit index.json")
    finish.set_defaults(run=finalize)
    announce = actions.add_parser("notice", help="prepare an independent plugin version notice")
    announce.add_argument("--package", required=True, type=Path)
    announce.add_argument("--channel", default="stable")
    announce.add_argument("--page", required=True)
    announce.add_argument("--sequence", required=True, type=int)
    announce.add_argument("--expires-at", required=True)
    announce.set_defaults(run=notice)
    publish = actions.add_parser("finalize-notice")
    publish.set_defaults(run=lambda a: write_json(a.output / "notice.json", attach(a, "notice.signing.json")))
    for action in (add_index, finish, publish):
        action.add_argument("--signature", required=action is not add_index, type=Path, help="raw RSA-PSS signature file")
        action.add_argument("--trust-keys", required=True, type=Path, help="JSON array of pinned public keys")
        action.add_argument("--key-id", required=action is not add_index)
    for action in (build, add_index, finish, announce, publish):
        action.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    args.run(args)


if __name__ == "__main__":
    main()
