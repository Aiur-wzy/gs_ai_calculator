import importlib.util
import io
import json
from pathlib import Path
import tarfile

import pytest


script = Path(__file__).resolve().parents[1] / "scripts" / "package_channel.py"
spec = importlib.util.spec_from_file_location("package_channel", script)
channel = importlib.util.module_from_spec(spec)
spec.loader.exec_module(channel)

# Only shape validation is exercised with this dummy modulus. The real
# end-to-end fixture signs a separate combination and index in memory.
keys = [dict(key_id="test", algorithm="rsa-pss-sha256", exponent=65537, modulus_hex="b"*512)]


def test_local_origin_never_becomes_a_release_default(tmp_path):
    index = tmp_path / "index.json"
    index.touch()
    with pytest.raises(ValueError):
        channel.make_config("stable", keys, qa_file=index)
    assert channel.make_config("qa", keys, qa_file=index)["networkDisabled"]
    assert "indexUrl" not in channel.make_config("stable", keys)
    with pytest.raises(ValueError):
        channel.make_config("stable", [])
    with pytest.raises(ValueError):
        channel.make_config("stable", [dict(keys[0], private="unexpected")])
    with pytest.raises(ValueError):
        json.loads('{"key_id":1,"key_id":2}', object_pairs_hook=channel.unique_pairs)


@pytest.mark.parametrize("address", ["file:///x", "http://example.com/", "https://user@example.com/",
                                    "https://example.com/?q=1", "https://example.com/#f",
                                    "https://example.com:65539/", "https://a b/", "https://*.example.com/"])
def test_reject_unusable_or_private_addresses(address):
    with pytest.raises(ValueError):
        channel.make_config("stable", keys, address)


def package(source, *, defaults=True):
    files = {"package/host.mjs": b"host", "package/client/index.mjs": b"client",
             "package/package.json": (script.parents[1] / "package.json").read_bytes(),
             "package/cordis.patch.yml": (script.parents[1] / "cordis.patch.yml").read_bytes()}
    if defaults is not None:
        files["package/host/flow/defaults.json"] = (
            (script.parents[1] / "host/flow/defaults.json").read_bytes() if defaults is True else defaults
        )
    with tarfile.open(source, "w:gz") as archive:
        for name, data in files.items():
            member = tarfile.TarInfo(name)
            member.size = len(data)
            archive.addfile(member, io.BytesIO(data))
    return files


def test_channel_artifact_keeps_updates_and_scoped_flow_defaults_separate(tmp_path):
    source, result = tmp_path / "source.tgz", tmp_path / "result.tgz"
    files = package(source)
    original = source.read_bytes()
    config = channel.make_config("stable", keys, "https://example.com/plugin/index.json",
                                 ["https://assets.example.com"])
    channel.build(source, result, config)
    assert source.read_bytes() == original
    with tarfile.open(result) as archive:
        assert set(archive.getnames()) == set(files)
        assert archive.extractfile("package/host.mjs").read() == b"host"
        patch = json.load(archive.extractfile("package/cordis.patch.yml"))
        expected = {
            "flowSupport": dict.fromkeys(("scope", "comparison", "evidence", "reminders"), True),
            "flowPilots": dict.fromkeys(("actions", "sources", "impact"), True),
            "flowStudy": dict.fromkeys(("mechanics", "followup"), True),
        }
        assert patch[0]["insert"][0]["config"] == {"updates": config, "flowDefaults": expected}
        assert json.load(archive.extractfile("package/host/flow/defaults.json")) == expected
    with pytest.raises(FileExistsError):
        channel.build(source, result, config)
    with pytest.raises(ValueError):
        channel.build(result, tmp_path/"again.tgz", config)


@pytest.mark.parametrize("defaults", [None, b'{"flowPilots":{}}'])
def test_stable_package_rejects_missing_or_different_host_defaults(tmp_path, defaults):
    source, result = tmp_path / "source.tgz", tmp_path / "result.tgz"
    package(source, defaults=defaults)
    with pytest.raises(ValueError, match="flow defaults"):
        channel.build(source, result, channel.make_config("stable", keys))
    assert not result.exists()


def test_qa_package_preserves_independent_assistant_configuration(tmp_path):
    source, result = tmp_path / "source.tgz", tmp_path / "result.tgz"
    package(source)
    config = channel.make_config("qa", keys)
    channel.build(source, result, config)
    with tarfile.open(result) as archive:
        patch = json.load(archive.extractfile("package/cordis.patch.yml"))
    assert patch[0]["insert"][0]["config"] == {"updates": config}
