"""Alternate real CLI delivery and a frozen DSH worker, preserving every sample."""
import argparse
import hashlib
import json
import statistics
import subprocess
import sys
import time
from pathlib import Path

root = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(root / "scripts"))
from check_dsh_frozen_worker import compare


def measure(args):
    args.output.mkdir(parents=True, exist_ok=False)
    cli_data = args.cli_data or args.database.parent
    if not (cli_data / "genshin.db").samefile(args.database):
        def digest_file(path):
            with path.open("rb") as stream:
                return hashlib.file_digest(stream,"sha256").digest()
        if digest_file(cli_data / "genshin.db") != digest_file(args.database):
            raise ValueError("CLI and worker must use identical database bytes")
    manifest = "database-live-manifest.json"
    if (cli_data/manifest).read_bytes() != (args.database.parent/manifest).read_bytes():
        raise ValueError("Use identical manifest bytes for exact comparisons")
    rows = []
    reference = args.reference
    for i in range(args.repeat):
        row = dict(sample=i + 1)
        for mode in (("cli", "plugin") if i % 2 == 0 else ("plugin", "cli")):
            started = time.perf_counter()
            if mode == "cli":
                out = args.output / f"direct-{i}"
                with (args.output / f"cli-{i}.log").open("wb") as log:
                    subprocess.run([sys.executable, "-m", "genshin_app", "--data-dir", cli_data,
                                    "equipment", "deliver", "--plan", args.native, "--output-dir", out,
                                    "--roles", "native_plan,calculated"], cwd=root, stdout=log,
                                   stderr=subprocess.STDOUT, check=True)
                saved = time.perf_counter()
                result, = out.glob("generation-*/calculated.json")
                content = result.read_bytes()
                digest = hashlib.sha256(content).hexdigest()
                actual = json.loads(content)["calculated"]["result"]
                expected = json.loads(reference.read_bytes())["calculated"]["result"]
                read_finished=time.perf_counter()
                if i == 0 and args.historical_data:
                    # Prove the historical scope independently. Only the initial
                    # archive may use equivalent JSON with a different byte hash.
                    from genshin_app.task_evidence_scope import database_snapshot, evidence_scope
                    old = args.historical_data / "genshin.db"
                    if json.loads((old.parent/manifest).read_bytes()) != json.loads((cli_data/manifest).read_bytes()):
                        raise ValueError("historical manifest contents differ")
                    with old.open("rb") as a, args.database.open("rb") as b:
                        if hashlib.file_digest(a,"sha256").digest()!=hashlib.file_digest(b,"sha256").digest():
                            raise ValueError("historical database differs")
                    for data,db in [(expected,old),(actual,args.database)]:
                        if data["task_evidence_scope"] != evidence_scope(database_snapshot(db),database_path=db):
                            raise ValueError("unexplained historical or live scope")
                    if expected["task_evidence_scope"]["policy_fingerprint"]!=actual["task_evidence_scope"]["policy_fingerprint"]:
                        raise ValueError("historical policy differs")
                    row["archive_scope"]=expected["task_evidence_scope"]
                    row["live_scope"]=actual["task_evidence_scope"]
                    expected={**expected,"task_evidence_scope":actual["task_evidence_scope"]}
                if actual != expected:
                    raise ValueError("independent CLI and baseline differ: " + str(sorted(
                        k for k in set(actual) | set(expected) if k not in actual or k not in expected or actual[k] != expected[k])))
                row[mode] = dict(delivery=round(saved-started,4), sha256=digest,
                                 seconds=round(read_finished-started,4))
                del actual, expected, content
                reference = result
            else:
                row[mode] = compare(args.worker, args.database, args.native, reference, immutable_database=True)
                row[mode]["wall"] = round(time.perf_counter()-started,4)
            (args.output / f"sample-{i+1}-{mode}.json").write_text(json.dumps(row[mode],indent=2),encoding="utf-8")
        rows.append(row)
    cli = statistics.median(r["cli"]["seconds"] for r in rows)
    plugin = statistics.median(r["plugin"]["wall"] for r in rows)
    report = dict(samples=rows, cli_median=cli, plugin_median=plugin, relative=plugin/cli-1,
                  scope="Cold process to complete read and exact result comparison. No UI or model.")
    (args.output / "report.json").write_text(json.dumps(report,indent=2),encoding="utf-8")
    print(cli,plugin,report["relative"])


if __name__ == "__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    for key in ("worker","database","native","reference","output"):
        parser.add_argument("--"+key,type=lambda p:Path(p).resolve(),required=True)
    parser.add_argument("--cli-data",type=Path)
    parser.add_argument("--historical-data",type=Path)
    parser.add_argument("--repeat",type=int,choices=range(1,11),default=3)
    measure(parser.parse_args())
