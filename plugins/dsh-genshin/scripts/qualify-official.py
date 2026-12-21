"""Install a built tarball into a throwaway official Windows DSH profile and read real game data."""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def qualification_input(repo, database, override):
    if override is not None:
        return override.resolve(strict=True)
    # Use only reviewed native documents. Do not re-label an older input to silence source_changed.
    examples = {"db-7.2.54-r1": "two-noblesse.plan.json",
                "db-7.3.50-r1": "two-noblesse-7.3.50.plan.json"}
    if database not in examples:
        raise ValueError("No reviewed sample for this database. Supply a matching --plan.")
    return (repo / "plugins/dsh-genshin/client-src/sample" / examples[database]).resolve(strict=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dsh-install", type=Path, required=True)
    parser.add_argument("--tarball", type=Path, required=True)
    parser.add_argument("--database", type=Path, required=True)
    parser.add_argument("--expected-database", default="db-7.2.54-r1",
                        help="Expected release ID for the external database selected for this run")
    parser.add_argument("--worker", type=Path, help="Optional production-format frozen worker EXE")
    parser.add_argument("--immutable-database", action="store_true", help="Use a verified, immutable QA database")
    parser.add_argument("--zod-tarball", type=Path, help="Optional offline dependency for legacy packages only")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--agent-only", action="store_true", help="Only verify the actual Agent tool surface and calculation handoff")
    parser.add_argument("--dialogs", action="store_true", help="Attended test. Cancel the save dialog and decline the test confirmation.")
    parser.add_argument("--plan", type=Path, help="Accepted native QA fixture for both the official tools and desktop gateway")
    args = parser.parse_args()
    repo = Path(__file__).resolve().parents[3]
    plan = qualification_input(repo, args.expected_database, args.plan)
    args.output.mkdir(parents=True, exist_ok=True)
    scratch = Path(tempfile.mkdtemp(prefix="official-", dir=args.output.resolve()))
    home = scratch / "home"
    env = {**os.environ, "ELECTRON_RUN_AS_NODE": "1", "DSH_HOME": str(home), "DSH_TELEMETRY_DISABLED": "1", "NO_COLOR": "1"}
    env["GENSHIN_QA_DIALOG"] = "1" if args.dialogs else "0"
    dsh = [args.dsh_install / "DeepSeek Harness.exe", "--expose-internals",
           args.dsh_install / "resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js"]
    profile = home / "profiles/genshin-qa"
    def run(*arguments):
        result = subprocess.run([*dsh, *arguments], env=env, stdin=subprocess.DEVNULL, capture_output=True,
                                timeout=90, check=False)
        if result.returncode:
            raise RuntimeError(result.stdout[-2000:].decode(errors="replace") + result.stderr[-1500:].decode(errors="replace"))
        return result.stdout

    run("--profile", "genshin-qa", "--from-default-profile", "web", "--dump-config")
    if args.zod_tarball:
        with (profile / "pnpm-workspace.yaml").open("a", encoding="utf-8") as stream:
            stream.write("\noverrides:\n  zod: " + json.dumps("file:" + args.zod_tarball.resolve().as_posix()) + "\n")
    flags = ["--store-dir", str(scratch / "store"), "--offline"]
    package = "@genshin-calc/dsh-genshin"
    def install():
        run("plugin", "--profile", "genshin-qa", "add", *flags, str(args.tarball.resolve()))
        assert package.encode() in run("--profile", "genshin-qa", "--dump-config")
    install()
    run("plugin", "--profile", "genshin-qa", "remove", "--store-dir", str(scratch / "store"), package)
    assert package.encode() not in run("--profile", "genshin-qa", "--dump-config")
    install()
    config = profile / "package.json"
    package_json = json.loads(config.read_text(encoding="utf-8"))
    # Mount the official client-module graph with its listener and web entrypoint
    # disabled. Resolve actual browser bundles without starting a server or UI.
    config.write_text(json.dumps(package_json), encoding="utf-8")
    fixture = profile / "node_modules/genshin-local-qa"
    fixture.mkdir()
    shutil.copyfile(Path(__file__).resolve().parents[1] / "tests/official-probe.mjs", fixture / "index.mjs")
    (fixture / "package.json").write_text(json.dumps({"name": "genshin-local-qa", "version": "0.0.0",
        "type": "module", "main": "index.mjs"}), encoding="utf-8")
    report = scratch / "report.json"
    worker = {"command": sys.executable, "args": ["-m", "genshin_app.dsh_plugin_worker"], "pythonPath": str(repo / "src"),
              "cwd": str(repo), "database": str(args.database.resolve(strict=True))}
    if args.worker:
        executable = args.worker.resolve(strict=True)
        worker = {"command": str(executable), "cwd": str(executable.parent), "database": worker["database"]}
    if args.immutable_database:
        worker.setdefault("args", []).append("--immutable-database")
    overlay = [{"id": key, "disabled": True} for key in ("web-startup", "webserver", "web-runtime")]
    overlay += [{"id": "genshin-calculator", "config": {"stateDir": str(scratch / "domain"), "worker": worker}},
               {"insert": [{"id":"genshin-qa-connection","name":"@deepseek-ai/dsh-client-connection"},
                           {"id": "genshin-qa-read", "name": "genshin-local-qa",
                            "config": {"report": str(report), "plan": str(plan), "frozen": bool(args.worker),
                                       "expectedDatabase": args.expected_database,
                                       "stateDir": str(scratch / "domain"), "agentOnly": args.agent_only}}]}]
    (profile / "cordis.patch.yml").write_text(json.dumps(overlay), encoding="utf-8")
    log_file = scratch / "host.log"
    with log_file.open("wb") as log:
        proc = subprocess.Popen([*dsh, "--profile", "genshin-qa"], env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log)
        try:
            end = time.monotonic() + (600 if args.plan or args.dialogs else 120)
            while proc.poll() is None and time.monotonic() < end and not report.exists():
                time.sleep(0.2)
            if not report.exists():
                raise RuntimeError("Host did not complete. See " + str(log_file))
        finally:
            if proc.poll() is None:
                proc.terminate()
            proc.wait(timeout=10)
    summary = json.loads(report.read_text(encoding="utf-8"))
    print(json.dumps({**summary, "report": str(report)}, ensure_ascii=False))
    return 0 if summary.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
