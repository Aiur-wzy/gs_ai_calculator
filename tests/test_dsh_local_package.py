"""Offline package integrity checks, independent of any installed DSH profile."""

import tarfile

import pytest

from scripts.dsh_local_package import verify_package


def test_flow_configuration_must_be_present_and_byte_identical(tmp_path):
    plugin = tmp_path / "plugins/dsh-genshin"
    source = tmp_path / "agent-runtime/src/dsh-task-review.mjs"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"")
    config = "host/flow/defaults.json"
    names = [
        "package.json", "host.mjs", "host/flow/controller.mjs", config,
        "client/index.mjs", "client/typert.mjs", "client/THIRD-PARTY.txt",
        "client/DSH-Typert-LICENSE.txt", "generated/skill/SKILL.md",
        "generated/skill/resources.json", "generated/skill/dsh-task-review.mjs",
        "native/GenshinWorkbenchDialog.exe", "cordis.patch.yml",
    ]
    for name in names:
        path = plugin / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"[]" if name.endswith("resources.json") else b"")

    def pack(filename, *, omit=None):
        archive = tmp_path / filename
        with tarfile.open(archive, "w:gz") as bundle:
            for name in names:
                if name != omit:
                    bundle.add(plugin / name, arcname="package/" + name)
        return archive

    (plugin / config).write_bytes(b"{}")
    bundle = pack("complete.tgz")
    assert verify_package(bundle, plugin)["files"] == len(names)
    with pytest.raises(ValueError, match="Missing npm package members:.*defaults.json"):
        verify_package(pack("incomplete.tgz", omit=config), plugin)
    (plugin / config).write_bytes(b'{"flowStudy":{}}')
    with pytest.raises(ValueError, match="does not match the build: host/flow/defaults.json"):
        verify_package(bundle, plugin)
