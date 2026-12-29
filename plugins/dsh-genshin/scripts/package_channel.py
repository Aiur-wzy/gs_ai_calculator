"""Build a separate official plugin package with a pinned component source.

Reads public anchors only. Does not publish, sign, install or touch the input.
An offline QA source is valid only for the explicitly selected QA channel.
"""
import argparse
import gzip
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import re
import sys
import tarfile
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "src"))
from genshin_app.release_pair_trust import build_trust_verifier


def unique_pairs(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate JSON field")
    return result


def https(value, *, origin=False):
    parsed = urlsplit(value)
    if (parsed.scheme != "https" or not parsed.hostname or parsed.username is not None
            or parsed.port == 0 or (origin and parsed.port == 443)
            or not re.fullmatch(r"[a-zA-Z0-9.-]+", parsed.hostname)
            or parsed.query or parsed.fragment or "\\" in value
            or any(ord(c) <= 32 for c in value)
            or (origin and (parsed.path or parsed.netloc != parsed.netloc.lower()))):
        raise ValueError("expected HTTPS address without credentials, query or fragment")
    return value


def make_config(channel, keys, index_url=None, origins=(), qa_file=None):
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,39}", channel):
        raise ValueError("invalid channel")
    if not isinstance(keys, list) or not build_trust_verifier(keys):
        raise ValueError("supply pinned public keys")
    # Host reads public exponents as exact JS integers and accepts lower-case hex.
    if any(not re.fullmatch(r"[0-9a-f]{512,4096}", key["modulus_hex"]) or
           key["exponent"] > 2**53-1 for key in keys):
        raise ValueError("public key cannot be represented by the plugin")
    config = dict(channel=channel, publicKeys=keys)
    if qa_file is not None:
        if channel != "qa" or origins or index_url:
            raise ValueError("a local fixture belongs only to an isolated QA profile")
        config.update(indexUrl=qa_file.resolve(strict=True).as_uri(), networkDisabled=True)
    elif index_url:
        config.update(indexUrl=https(index_url),
                      trustedAssetOrigins=sorted({https(s, origin=True) for s in origins}))
    elif origins:
        raise ValueError("asset origins require an HTTPS index")
    # With pins alone the user can select an independently signed offline feed.
    return config


def build(source, output, config):
    plugin = Path(__file__).resolve().parents[1]
    expected = (plugin / "cordis.patch.yml").read_text(encoding="utf-8").strip()
    settings = {"updates": config}
    defaults_name = "package/host/flow/defaults.json"
    if config["channel"] == "stable":
        # Separate from assistant.* so a profile's explicit choices stay
        # authoritative even when the host replaces the package patch.
        defaults = (plugin / "host/flow/defaults.json").read_bytes()
        settings["flowDefaults"] = json.loads(defaults, object_pairs_hook=unique_pairs)
    patch = [{"insert": [{"id": "genshin-calculator", "name": "@genshin-calc/dsh-genshin",
                          "config": settings}]}]
    replacement = (json.dumps(patch, ensure_ascii=True, separators=(",", ":")) + "\n").encode()
    seen = set()
    buffer = io.BytesIO()
    with tarfile.open(source, "r:gz") as original, gzip.GzipFile(fileobj=buffer, mode="wb", mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w") as result:
            for entry in original:
                path = PurePosixPath(entry.name)
                if (not entry.isfile() or entry.name in seen or not entry.name.startswith("package/")
                        or ".." in path.parts or str(path) != entry.name or "\\" in entry.name):
                    raise ValueError("unexpected package member")
                seen.add(entry.name)
                data = original.extractfile(entry).read()
                if entry.name == "package/package.json":
                    meta = json.loads(data, object_pairs_hook=unique_pairs)
                    if meta["name"] != "@genshin-calc/dsh-genshin" or meta["dsh"]["bundle"]["patch"] != "./cordis.patch.yml":
                        raise ValueError("wrong plugin")
                if entry.name == "package/cordis.patch.yml":
                    if data.decode().replace("\r\n", "\n").strip() != expected:
                        raise ValueError("refuse to replace an existing channel or a different patch")
                    data = replacement
                if entry.name == defaults_name and "flowDefaults" in settings and data != defaults:
                    raise ValueError("package and stable flow defaults differ")
                item = tarfile.TarInfo(entry.name)
                item.mode = entry.mode & 0o777
                item.size = len(data)
                result.addfile(item, io.BytesIO(data))
    if not {"package/package.json", "package/host.mjs", "package/client/index.mjs",
            "package/cordis.patch.yml"} <= seen:
        raise ValueError("incomplete plugin")
    if "flowDefaults" in settings and defaults_name not in seen:
        raise ValueError("missing stable flow defaults")
    with output.open("xb") as stream:
        stream.write(buffer.getvalue())
    return hashlib.sha256(buffer.getvalue()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--public-keys", required=True, type=Path)
    parser.add_argument("--channel", required=True)
    parser.add_argument("--index-url")
    parser.add_argument("--notice-url")
    parser.add_argument("--asset-origin", action="append", default=[])
    parser.add_argument("--isolated-qa-index", type=Path)
    args = parser.parse_args()
    config = make_config(args.channel, json.loads(args.public_keys.read_bytes(), object_pairs_hook=unique_pairs),
                         args.index_url, args.asset_origin, args.isolated_qa_index)
    if args.notice_url:
        if not args.index_url or args.isolated_qa_index:
            parser.error("a notice URL requires a network channel")
        config["noticeUrl"] = https(args.notice_url)
    print(json.dumps(dict(channel=args.channel, sha256=build(args.package, args.output, config))))


if __name__ == "__main__":
    main()
