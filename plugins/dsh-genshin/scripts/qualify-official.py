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
    samples = repo / "plugins/dsh-genshin/client-src/sample"
    examples = json.loads((samples / "catalog.json").read_bytes())
    if database not in examples:
        raise ValueError("No reviewed sample for this database. Supply a matching --plan.")
    stem = examples[database]["stem"]
    if Path(stem).name != stem:
        raise ValueError("Invalid sample name")
    (samples / f"{stem}.calculated.json.gz").resolve(strict=True)
    return (samples / f"{stem}.plan.json").resolve(strict=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dsh-install", type=Path, required=True)
    parser.add_argument("--tarball", type=Path, required=True)
    parser.add_argument("--database", type=Path, required=True)
    parser.add_argument("--expected-database", default="db-7.3.52-r1",
                        help="Expected release ID for the external database selected for this run")
    parser.add_argument("--worker", type=Path, help="Optional production-format frozen worker EXE")
    parser.add_argument("--immutable-database", action="store_true", help="Use a verified, immutable QA database")
    parser.add_argument("--zod-tarball", type=Path, help="Optional offline dependency for legacy packages only")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--agent-only", action="store_true", help="Only verify the actual Agent tool surface and calculation handoff")
    parser.add_argument("--operator", type=Path, help="Co-install the independent local operator for its offline smoke test")
    parser.add_argument("--operator-build", help="Expected worker identity in the operator test")
    parser.add_argument("--flow-profile", type=Path, help="Local assistant.flowSupport JSON for the operator test")
    parser.add_argument("--dialogs", action="store_true", help="Attended test. Cancel the save dialog and decline the test confirmation.")
    parser.add_argument("--plan", type=Path, help="Accepted native QA fixture for both the official tools and desktop gateway")
    args = parser.parse_args()
    if args.flow_profile and not args.operator:
        parser.error("--flow-profile requires --operator")
    repo = Path(__file__).resolve().parents[3]
    plan = qualification_input(repo, args.expected_database, args.plan)
    args.output.mkdir(parents=True, exist_ok=True)
    scratch = Path(tempfile.mkdtemp(prefix="official-", dir=args.output.resolve()))
    home = scratch / "home"
    env = {**os.environ, "ELECTRON_RUN_AS_NODE": "1", "DSH_HOME": str(home), "DSH_TELEMETRY_DISABLED": "1", "NO_COLOR": "1"}
    if args.operator:
        sys.path.insert(0, str(repo))
        from scripts.dsh_local_delivery import clean_environment
        env = {**clean_environment(scratch), "ELECTRON_RUN_AS_NODE": "1", "DSH_HOME": str(home)}
        if args.dialogs or args.agent_only or not args.operator_build:
            parser.error("Admission smoke must run alone")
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
    if args.operator:
        companion = "@local/dsh-desktop-operator"
        def add_operator():
            run("plugin", "--profile", "genshin-qa", "add", *flags, "--ignore-scripts",
                "--ignore-pnpmfile", str(args.operator.resolve(strict=True)))
        add_operator()
        run("plugin", "--profile", "genshin-qa", "remove", "--store-dir", str(scratch / "store"), companion)
        separate = run("--profile", "genshin-qa", "--dump-config")
        assert companion.encode() not in separate and package.encode() in separate
        add_operator()
        both = run("--profile", "genshin-qa", "--dump-config")
        assert all(x.encode() in both for x in (companion, package))
    config = profile / "package.json"
    package_json = json.loads(config.read_text(encoding="utf-8"))
    # Mount the official client-module graph with its listener and web entrypoint
    # disabled. Resolve actual browser bundles without starting a server or UI.
    config.write_text(json.dumps(package_json), encoding="utf-8")
    fixture = profile / "node_modules/genshin-local-qa"
    fixture.mkdir()
    probe = (repo / "plugins/dsh-desktop-operator/tests/official-experiment.mjs" if args.operator
             else Path(__file__).resolve().parents[1] / "tests/official-probe.mjs")
    shutil.copyfile(probe, fixture / "index.mjs")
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
    if args.operator:
        overlay.append({"id": "connection", "disabled": True})
    overlay += [{"id": "genshin-calculator", "config": {"stateDir": str(scratch / "domain"), "worker": worker}},
               {"insert": [{"id":"genshin-qa-connection","name":"@deepseek-ai/dsh-client-connection"},
                           {"id": "genshin-qa-read", "name": "genshin-local-qa",
                            "config": {"report": str(report), "plan": str(plan), "frozen": bool(args.worker),
                                       "expectedDatabase": args.expected_database,
                                       "stateDir": str(scratch / "domain"), "agentOnly": args.agent_only}}]}]
    if args.operator:
        overlay[-1]["insert"][-1]["config"]["operatorBuild"] = args.operator_build
        if args.flow_profile:
            from scripts.dsh_local_upgrade import read_assistant_profile
            settings = read_assistant_profile(args.flow_profile)
            overlay[-2]["config"].setdefault("assistant", {}).update(settings)
            overlay[-1]["insert"][-1]["config"]["expectedSupport"] = settings["flowSupport"]
            if "flowPilots" in settings:
                overlay[-1]["insert"][-1]["config"]["expectedPilots"] = settings["flowPilots"]
            if "flowStudy" in settings:
                overlay[-1]["insert"][-1]["config"]["expectedStudy"] = settings["flowStudy"]
    (profile / "cordis.patch.yml").write_text(json.dumps(overlay), encoding="utf-8")
    log_file = scratch / "host.log"
    with log_file.open("wb") as log:
        proc = subprocess.Popen([*dsh, "--profile", "genshin-qa"], env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log)
        try:
            end = time.monotonic() + (75 if args.operator else 600 if args.plan or args.dialogs else 120)
            while proc.poll() is None and time.monotonic() < end and not report.exists():
                time.sleep(0.2)
            if not report.exists():
                raise RuntimeError("Host did not complete. See " + str(log_file))
        finally:
            if proc.poll() is None:
                proc.terminate()
            proc.wait(timeout=10)
    summary = json.loads(report.read_text(encoding="utf-8"))
    print(json.dumps({**summary, "report": str(report)}, ensure_ascii=False), flush=True)
    return 0 if summary.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
