"""Exercise Windows desktop staging without starting an executable."""
import io
import json
import tarfile
from pathlib import Path

import pytest

from scripts import dsh_local_desktop as desktop


def test_child_only_inherits_essential_system_fields(tmp_path, monkeypatch):
    monkeypatch.setenv("SystemRoot", str(tmp_path / "Windows"))
    for name in ("DSH_HOME", "DSH_DESKTOP_HOST_INSPECT_PORT", "OPENAI_API_KEY", "DEEPSEEK_API_KEY",
                 "DSH_API_KEY", "NODE_OPTIONS", "NODE_PATH", "ELECTRON_RUN_AS_NODE", "SSH_AUTH_SOCK",
                 "PATH", "APPDATA", "LOCALAPPDATA", "NPM_TOKEN", "HTTPS_PROXY", "ALL_PROXY", "USERPROFILE"):
        monkeypatch.setenv(name, "unexpected-inherited-value")
    env = desktop.isolated_env(tmp_path)
    assert "unexpected-inherited-value" not in ";".join(env.values())
    assert "ELECTRON_RUN_AS_NODE" not in env
    for name in ("USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOME", "TEMP", "TMP", "PNPM_HOME", "DSH_HOME"):
        assert Path(env[name]).is_relative_to(tmp_path)
    assert env["DSH_TELEMETRY_DISABLED"] == "1"
    assert env["NPM_CONFIG_OFFLINE"] == "true"
    assert env["HTTPS_PROXY"] == "http://127.0.0.1:1"
    assert f"--user-data-dir={tmp_path / 'electron'}" in desktop.launch_args(tmp_path)


def test_prepare_only_calls_cli_and_node_helper(tmp_path, monkeypatch):
    base = tmp_path / "new"
    monkeypatch.setenv("SystemRoot", str(tmp_path / "Windows"))
    monkeypatch.setattr(desktop.subprocess, "CREATE_NO_WINDOW", 0x08000000, raising=False)
    commands = []

    def fake_run(args, **kwargs):
        assert args[:2] == [desktop.EXE, "--expose-internals"]
        assert kwargs["env"]["ELECTRON_RUN_AS_NODE"] == "1"
        assert kwargs["env"]["DSH_HOME"] == str(base / "home")
        assert kwargs["creationflags"] == 0x08000000
        assert kwargs["cwd"] == base / "workspace"
        commands.append(args[2:])
        if args[2] == desktop.HELPER:
            desktop.profile_dir(base).mkdir(parents=True)
        return desktop.subprocess.CompletedProcess(args, 0, "", "")

    monkeypatch.setattr(desktop.subprocess, "run", fake_run)
    monkeypatch.setattr(desktop.subprocess, "Popen", lambda *a, **k: pytest.fail("GUI started"))
    package = {"package": str(tmp_path / "candidate.tgz")}
    config = {"updates": {"networkDisabled": True}}
    desktop.prepare(base, package, config)
    assert commands == [[desktop.HELPER, desktop.RUNTIME, "init"],
                        [desktop.CLI, "plugin", "--profile", "desktop", "add", "--offline",
                         "--store-dir", base / "store", package["package"]]]
    desktop.check_clean_paths(base)
    assert desktop.read(desktop.profile_dir(base) / "cordis.patch.yml") == [
        {"id": "genshin-calculator", "config": config}]
    with pytest.raises(FileExistsError):
        desktop.prepare(base, package, config)
    assert len(commands) == 2
    (base / "workspace/.env").write_text("DSH_HOME=unexpected", encoding="ascii")
    with pytest.raises(ValueError, match="overlay"):
        desktop.check_clean_paths(base)


def test_installed_files_must_match_archive(tmp_path):
    directory = tmp_path / "node_modules" / desktop.BUNDLE
    directory.mkdir(parents=True)
    archive = tmp_path / "package.tgz"
    version = "0.1.0-local.qa"
    files = {"package.json": json.dumps({"version": version}).encode(), "host.mjs": b"export {}"}
    with tarfile.open(archive, "w:gz") as tar:
        for name, data in files.items():
            member = tarfile.TarInfo("package/" + name)
            member.size = len(data)
            tar.addfile(member, io.BytesIO(data))
            (directory / name).write_bytes(data)
    package = {"package": str(archive), "version": version}
    desktop.check_files(tmp_path, package)
    (directory / "host.mjs").write_bytes(b"changed")
    with pytest.raises(ValueError, match="host.mjs"):
        desktop.check_files(tmp_path, package)


def test_changed_installation_prevents_launch(tmp_path, monkeypatch):
    base = tmp_path / "desktops/qa"
    base.mkdir(parents=True)
    monkeypatch.setattr(desktop.sync, "ROOT", tmp_path)
    monkeypatch.setattr(desktop, "candidate", lambda name: ({}, {}))
    monkeypatch.setattr(desktop, "check_clean_paths", lambda path: None)
    monkeypatch.setattr(desktop, "check_files", lambda directory, package: None)
    monkeypatch.setattr(desktop, "node", lambda *args: json.dumps({
        "config": {"stateDir": (base / "domain").as_posix()}}))
    monkeypatch.setattr(desktop.sync, "digest", lambda path: "current")
    monkeypatch.setattr(desktop.subprocess, "Popen", lambda *a, **k: pytest.fail("GUI started"))
    desktop.sync.write_json(base / "prepared.json", {"asarSha256": "previous"})
    with pytest.raises(ValueError, match="Desktop or candidate changed"):
        desktop.main(["launch", "--name", "qa"])
