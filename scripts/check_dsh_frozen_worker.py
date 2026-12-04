"""Compare an actual stdio worker to the calculation delivered by the existing CLI."""

import argparse
import base64
import hashlib
import json
import os
import struct
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path


def compare(worker, database, native, reference, immutable_database=False):
    start = time.monotonic()
    counter = 0
    scope = None
    # The external database remains where the existing installation admitted it.
    # Only this temporary directory receives the standalone worker's records.
    with tempfile.TemporaryDirectory(prefix="原神 DSH QA ") as state:
        args = [
            str(worker.resolve()),
            "--database",
            str(database.resolve()),
            "--state-dir",
            state,
        ]
        if immutable_database:
            args.append("--immutable-database")
        env = {
            k: v
            for k, v in os.environ.items()
            if k.upper() not in ("PYTHONPATH", "PYTHONHOME")
        }
        with subprocess.Popen(
            args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env, cwd=state
        ) as proc:
            watchdog = threading.Timer(900, proc.kill)
            watchdog.start()

            def call(method, params=None, operation=None):
                nonlocal counter
                counter += 1
                body = {
                    "protocol": 1,
                    "request_id": str(counter),
                    "method": method,
                    "params": params or {},
                }
                if scope:
                    body["scope_id"] = scope
                if operation:
                    body["operation_id"] = operation
                data = json.dumps(body, ensure_ascii=False).encode()
                proc.stdin.write(struct.pack(">I", len(data)) + data)
                proc.stdin.flush()
                header = proc.stdout.read(4)
                if len(header) != 4:
                    raise ValueError(f"Worker exited during {method}")
                (length,) = struct.unpack(">I", header)
                if length > 12 * 1024**2:
                    raise ValueError(f"Unbounded worker response to {method}")
                reply = json.loads(proc.stdout.read(length))
                if reply["request_id"] != str(counter) or not reply["ok"]:
                    raise ValueError(f"{method}: {reply.get('error')}")
                return reply["data"]

            try:
                hello = call(
                    "runtime.hello",
                    {"required_methods": ["data.query", "run.submit", "artifact.read"]},
                )
                scope = call("domain.bind", {"session_id": "frozen-qualification"})[
                    "scope_id"
                ]
                meta = call("data.query", {"view": "meta"})
                qualification = call("data.query", {"view": "qualification"})
                ready = time.monotonic()
                plan = json.loads(native.read_bytes())
                run = call("run.submit", {"plan": plan}, "cli-comparison")["run_id"]
                for _ in range(3600):
                    result = call("run.get", {"run_id": run})
                    if result["state"] not in ("running", "queued", "cancelling"):
                        break
                    time.sleep(0.25)
                if result["state"] != "settled":
                    raise ValueError(f"Worker did not deliver: {result}")
                settled = time.monotonic()
                entry = next(
                    item for item in result["artifacts"] if item["role"] == "calculated"
                )
                content = bytearray()
                while len(content) < entry["bytes"]:
                    chunk = call(
                        "artifact.read",
                        {"run_id": run, "role": "calculated", "offset": len(content)},
                    )
                    block = base64.b64decode(chunk["content_base64"], validate=True)
                    if not block or chunk["sha256"] != entry["sha256"]:
                        raise ValueError("Invalid chunk identity or length")
                    content.extend(block)
                if (
                    len(content) != entry["bytes"]
                    or hashlib.sha256(content).hexdigest() != entry["sha256"]
                ):
                    raise ValueError("Delivered bytes disagree with the run receipt")
                delivered = time.monotonic()
                actual = json.loads(content)["calculated"]["result"]
                expected = json.loads(reference.read_bytes())["calculated"]["result"]
                transport_proof = None
                source = actual.get("special_capability_source")
                original = expected.get("special_capability_source")
                if (isinstance(source, dict) and isinstance(original, dict)
                        and source.get("signed_pair") and original.get("signed_pair") is None):
                    # The signed install must carry additional authentic evidence.
                    # Verify it before comparing the full remainder, including
                    # the raw catalog, DB manifest, witnesses and every result.
                    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
                    from genshin_app.equipment.special_capability_authority import _catalog_from_proof
                    if _catalog_from_proof(source) != _catalog_from_proof(original):
                        raise ValueError("Different capability catalogs")
                    transport_proof = "verified_additional_signed_pair"
                    expected = {**expected, "special_capability_source": {
                        **original, "signed_pair": source["signed_pair"]}}
                required = {"hits", "summary", "rotation_check", "buff_state_timeline"}
                if not required.issubset(expected) or actual != expected:
                    changed = sorted(k for k in set(actual) | set(expected)
                                     if k not in actual or k not in expected or actual[k] != expected[k])
                    raise ValueError(f"Calculation differs from independent CLI: {changed}. "
                                     f"Worker scope {actual.get('task_evidence_scope')!r}, "
                                     f"CLI scope {expected.get('task_evidence_scope')!r}")
            finally:
                watchdog.cancel()
                proc.stdin.close()
                try:
                    proc.wait(timeout=20)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    raise
    return {
        "worker_version": hello["worker_version"],
        "database": meta["game_version"],
        "qualification": qualification,
        "input_sha256": hashlib.sha256(native.read_bytes()).hexdigest(),
        "calculation_status": result["calculation_status"],
        "hits": len(actual["hits"]),
        "probe_hits": [
            h["expected"] for h in actual["hits"] if h["id"].startswith("probe")
        ],
        "total_damage": actual["summary"]["total_damage"],
        "dps": actual["summary"]["dps"],
        "calculated_bytes": len(content),
        "worker_build_id": hello.get("worker_build_id"),
        "compared": sorted(actual),
        "transport_proof": transport_proof,
        "seconds": {
            "start_and_qualification": round(ready - start, 4),
            "calculate_and_write": round(settled - ready, 4),
            "transfer_and_hash": round(delivered - settled, 4),
            "read_and_compare": round(time.monotonic() - delivered, 4),
        },
        "elapsed_seconds": round(time.monotonic() - start, 3),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("worker", "database", "native", "reference"):
        parser.add_argument("--" + flag, type=Path, required=True)
    parser.add_argument("--immutable-database", action="store_true")
    parser.add_argument(
        "--receipt", type=Path, help="Write the verified receipt for the acceptance log"
    )
    options = vars(parser.parse_args())
    receipt = options.pop("receipt")
    result = json.dumps(compare(**options), ensure_ascii=False, indent=2)
    if receipt:
        receipt.parent.mkdir(parents=True, exist_ok=True)
        receipt.write_text(result + "\n", encoding="utf-8")
    print(result)
