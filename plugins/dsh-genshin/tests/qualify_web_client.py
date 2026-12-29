"""Start an isolated official DSH web profile and drive a headless browser on loopback."""

import argparse
import hashlib
import json
import os
import re
import subprocess
import tarfile
import sys
import tempfile
import threading
import time
import zipfile
from pathlib import Path


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream,"sha256").hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("dsh", "tarball", "worker", "database", "browser", "node", "native", "calculated", "output"):
        parser.add_argument("--" + key, type=Path, required=True)
    parser.add_argument("--zod", type=Path, help="Offline dependency for legacy packages only")
    parser.add_argument("--with-feed",action="store_true",help="build an isolated, signed feed from the frozen inputs and inspect the actual update preview")
    parser.add_argument("--cold-install",action="store_true",help="No configured worker or profile patch. Installs only inside the isolated profile after a real Windows confirmation.")
    parser.add_argument("--kit-rehearsal",action="store_true",help="Build the portable QA kit, unpack into a new folder, install offline, and ask the operator to select its index and confirm.")
    parser.add_argument("--clean-runtime",action="store_true",help="Start the isolated Windows Host outside the repo with only OS tools on PATH. The build and test driver still use development tools.")
    parser.add_argument("--legacy-host",type=Path,help="Run the previous Host with just the new browser bundle, reproducing a partial hot reload.")
    parser.add_argument("--prepare-only", action="store_true",
                        help="Build and verify the isolated QA archive without opening an installation dialog.")
    args = parser.parse_args()
    if args.prepare_only and not args.kit_rehearsal:
        parser.error("--prepare-only requires --kit-rehearsal")
    if args.kit_rehearsal:
        args.cold_install = args.clean_runtime = True
    if args.cold_install:
        if args.legacy_host:
            parser.error("cold install requires the current host")
        args.with_feed=True
    output = args.output.absolute()
    output.mkdir(parents=True, exist_ok=False)
    with tempfile.TemporaryDirectory(prefix="web-", dir=output, ignore_cleanup_errors=True) as folder:
        base = Path(folder)
        home = base / "dsh"
        env = {**os.environ, "ELECTRON_RUN_AS_NODE":"1", "DSH_HOME":str(home), "NO_COLOR":"1", "DSH_TELEMETRY_DISABLED":"1"}
        if args.clean_runtime:
            if os.name != "nt":
                parser.error("--clean-runtime requires Windows")
            # DSH_HOME isolates conversations but the plugin also checks the Windows
            # user install location. Do this before the manager runs, not just at boot.
            user = base / "empty-user"
            for key, path in {"USERPROFILE":user, "HOME":user,
                              "LOCALAPPDATA":user/"AppData/Local", "APPDATA":user/"AppData/Roaming",
                              "TEMP":base/"tmp", "TMP":base/"tmp"}.items():
                path.mkdir(parents=True, exist_ok=True)
                env[key] = str(path)
            for name in ("Desktop", "Documents", "Downloads"):
                (user / name).mkdir()
            windows = Path(os.environ["SystemRoot"])
            for key in list(env):
                if key.upper().startswith(("PYTHON", "GENSHIN_", "CONDA_", "NPM_CONFIG_")) or key.upper() in {
                    "VIRTUAL_ENV", "NODE_OPTIONS", "NODE_PATH", "PNPM_HOME", "PATH"
                }:
                    del env[key]
            env["PATH"] = os.pathsep.join(str(p) for p in (windows/"System32", windows, windows/"System32/WindowsPowerShell/v1.0"))
        cli = [args.dsh / "DeepSeek Harness.exe", "--expose-internals",
               args.dsh / "resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js"]
        host_package = args.dsh / "resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/package.json"
        version_script = "process.stdout.write(JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8')).version)"
        host_version = subprocess.check_output(
            [cli[0], "-e", version_script, host_package], env=env, cwd=base, timeout=20,
            stdin=subprocess.DEVNULL, encoding="utf-8").strip()
        if not re.fullmatch(r"\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?", host_version):
            raise RuntimeError("Unable to identify the installed DSH host")
        def command(*argv):
            proc = subprocess.run([*cli,*argv], stdin=subprocess.DEVNULL, capture_output=True, env=env, cwd=base if args.clean_runtime else None, timeout=90)
            if proc.returncode:
                raise RuntimeError(proc.stderr.decode(errors="replace")[-1200:])
        command("--profile","browser-qa","--from-default-profile","web","--dump-config")
        profile = home / "profiles/browser-qa"
        if not args.legacy_host:
            for name in ("requests", "references"):
                (profile/"genshin-shortcuts-v1"/name).mkdir(parents=True,exist_ok=True)
        if args.legacy_host and args.zod:
            with (profile / "pnpm-workspace.yaml").open("a",encoding="utf-8") as stream:
                stream.write("\noverrides:\n  zod: " + json.dumps("file:"+args.zod.resolve(strict=True).as_posix())+"\n")
        def install(bundle):
            command("plugin","--profile","browser-qa","add","--offline","--store-dir",str(base/"store"),str(bundle.resolve(strict=True)))
        if not args.cold_install:
            install(args.legacy_host or args.tarball)
        if args.legacy_host:
            client=(profile/"node_modules/@genshin-calc/dsh-genshin/client/index.mjs").resolve(strict=True)
            if not client.is_relative_to(base.resolve()):
                raise ValueError("Isolated client bundle must remain in this test profile.")
            with tarfile.open(args.tarball,"r:gz") as archive:
                data=archive.extractfile("package/client/index.mjs").read()
            replacement=client.with_suffix(".mixed-generation-qa")
            replacement.write_bytes(data)
            replacement.replace(client)
        metadata = profile / "package.json"
        package = json.loads(metadata.read_bytes())
        bundles = package["dsh"]["profile"]["bundles"]
        if "@deepseek-ai/dsh-web-app" not in bundles:
            bundles.insert(bundles.index("@deepseek-ai/dsh-base")+1, "@deepseek-ai/dsh-web-app")
        metadata.write_text(json.dumps(package),encoding="utf-8")
        exe=args.worker.resolve(strict=True)
        config={"id":"genshin-calculator","config":{"stateDir":str(base/"domain"),"worker":{
            "command":str(exe),"cwd":str(exe.parent),"database":str(args.database.resolve(strict=True)),
            "args":["--immutable-database"]}}}
        db=args.database.resolve(strict=True)
        product=json.loads((db.parent/"release-pair-live-manifest.json").read_bytes())
        if args.with_feed:
            feed=base/"feed"
            prepare=[sys.executable,Path(__file__).parent.parent/"updates/prepare_feed.py","prepare","--output",feed,
                "--worker-directory",exe.parent,"--database",db,"--worker-id",((exe.parent/"_internal/dsh-worker-build.txt").read_text().strip() if (exe.parent/"_internal/dsh-worker-build.txt").exists() else product["app"]["app_version"]),
                "--database-id",product["database"]["database_release_id"],"--generation","browser-qa","--channel","qa"]
            if args.kit_rehearsal:
                prepare.extend(["--worker-base","https://engine.invalid/qa/","--database-base","https://data.invalid/qa/"])
            for filename in ("release-pair-live-manifest.json","release-pair-live-signed.json","database-live-manifest.json"):
                prepare.extend(["--sidecar",db.parent/filename])
            subprocess.run(prepare,check=True,timeout=120)
            subprocess.run([args.node,Path(__file__).with_name("sign-browser-qa-feed.mjs"),feed,sys.executable,
                            *([args.tarball.resolve()] if args.kit_rehearsal else [])],check=True,timeout=60)
            config["config"]["updates"]={"indexUrl":(feed/"index.json").as_uri(),"publicKeys":json.loads((feed/"public.json").read_bytes()),
                "networkDisabled":True,"channel":"qa"}
        if args.kit_rehearsal:
            kit=output/"offline-QA.zip"
            subprocess.run([sys.executable,Path(__file__).parent.parent/"scripts/build_offline_kit.py",
                "--index",feed/"index.json","--notice",feed/"notice.json","--package",feed/"plugin.tgz",
                "--keys",feed/"public.json","--channel","qa","--host",host_version,"--node",args.node,
                "--output",kit],check=True,timeout=480)
            if args.prepare_only:
                print(json.dumps({"scope":"archive_only", "sha256":sha256(kit),
                                  "bytes":kit.stat().st_size, "installed":False}))
                return
            media=base/"离线 安装"
            # Extract only the archive produced here, never an externally supplied ZIP.
            with zipfile.ZipFile(kit) as archive:
                archive.extractall(media)
            distribution=media/"plugin.tgz"
            print("Choose this offline index in the Windows dialog:", media/"components/index.json",flush=True)
            install(distribution)
        elif args.cold_install:
            distribution=base/"isolated-channel.tgz"
            subprocess.run([sys.executable,Path(__file__).parent.parent/"scripts/package_channel.py",
                "--package",args.tarball,"--output",distribution,"--channel","qa",
                "--public-keys",feed/"public.json","--isolated-qa-index",feed/"index.json"],check=True)
            install(distribution)
        else:
            (profile/"cordis.patch.yml").write_text(json.dumps([config]),encoding="utf-8")
        def exercise_host(reopen=False):
            proc = subprocess.Popen([*cli,"--profile","browser-qa","--no-open","--host","127.0.0.1","--port","0"],
                stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,env=env,
                cwd=base if args.clean_runtime else None)
            url = []
            lines=[]
            def collect():
                for raw in iter(proc.stdout.readline,b""):
                    text=raw.decode("utf-8",errors="replace").strip()
                    token=re.search(r"https?://127\.0\.0\.1:\d+/[^\s]*",text)
                    if token and "?" in token.group(0) and not url: url.append(token.group(0))
                    lines.append(re.sub(r"https?://[^\s]+","<local URL>",text)[:350])
            thread=threading.Thread(target=collect,daemon=True); thread.start()
            try:
                deadline=time.monotonic()+45
                while proc.poll() is None and not url and time.monotonic()<deadline: time.sleep(.1)
                if not url:
                    raise RuntimeError("Host did not advertise the authorized local URL. " + "\n".join(lines[-14:]))
                report=output/("reopened.json" if reopen else "browser.json")
                test_env = dict(os.environ, GENSHIN_QA_REOPEN_REVIEW="1" if reopen else "0")
                if reopen:
                    test_env.pop("GENSHIN_QA_USER_SAVE",None)
                result=subprocess.run([args.node.resolve(strict=True),Path(__file__).with_name("browser-client.mjs"),
                    args.browser.resolve(strict=True),base/("chromium-restart" if reopen else "chromium"),
                    args.native.resolve(strict=True),args.calculated.resolve(strict=True),report,
                    "kit" if args.kit_rehearsal else "cold" if args.cold_install else "available" if args.with_feed else "unconfigured", product["app"]["app_version"],
                    product["database"]["database_release_id"],"mixed" if args.legacy_host else "current",exe,db,profile],
                    env=test_env, input=url[0].encode(),timeout=15000 if args.kit_rehearsal else 420)
                if not report.is_file(): raise RuntimeError("headless browser did not return evidence")
                evidence=json.loads(report.read_bytes())
                if args.kit_rehearsal:
                    evidence["qa_offline_archive_sha256"]=sha256(kit)
                evidence["host_system_only_path"] = args.clean_runtime
                evidence["manager_and_host_empty_windows_profile_paths"] = args.clean_runtime
                if args.clean_runtime and (Path(env["LOCALAPPDATA"])/"GenshinCalcStable/data/genshin.db").exists():
                    raise RuntimeError("unexpected standalone database in the isolated install")
                evidence["dependency_override"] = bool(args.legacy_host and args.zod)
                if args.legacy_host:
                    evidence["legacy_host_tarball_sha256"]=sha256(args.legacy_host)
                if args.cold_install:
                    evidence["isolated_channel_bundle_sha256"]=sha256(distribution)
                evidence.update({"bundle_sha256":sha256(args.tarball),
                    "isolated_profile":True,"upstream_host":host_version,"user_profile_modified":False,
                    "update_source":"ephemeral signed offline QA feed" if args.with_feed else "unconfigured",
                    "windows_install_confirmation_clicked":bool(evidence.get("managed_install_completed")),
                    "harness":"plugins/dsh-genshin/tests/qualify_web_client.py",
                    "files":{role:{"bytes":path.stat().st_size,"sha256":sha256(path)}
                        for role,path in (("native",args.native),("calculated",args.calculated))}})
                report.write_text(json.dumps(evidence,ensure_ascii=False,indent=2)+"\n",encoding="utf-8")
                print(json.dumps({"passed":evidence["passed"],"problem":evidence.get("problem"),"output":str(report)},ensure_ascii=False))
                return result.returncode,evidence
            finally:
                if proc.poll() is None: proc.terminate()
                proc.wait(timeout=15)
                thread.join(timeout=1)

        code,evidence = exercise_host()
        if code == 0 and (evidence.get("seededTestHistory") or
                          (evidence.get("approvedByTester") and evidence.get("receiptLinksBack"))):
            # The first CLI and Chromium have both exited. Reuse the isolated
            # profile only and compare the original ticket and its saved report.
            code,reopened = exercise_host(reopen=True)
            if code == 0 and not reopened.get("sameSavedReviewAndReport"):
                raise RuntimeError("Missing review evidence after host restart")
        return code


if __name__=="__main__":
    raise SystemExit(main())
