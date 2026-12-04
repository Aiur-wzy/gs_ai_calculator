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


def test_channel_artifact_contains_only_pinned_updates_and_cannot_replace_input(tmp_path):
    source, result = tmp_path / "source.tgz", tmp_path / "result.tgz"
    files = {"package/host.mjs": b"host", "package/client/index.mjs": b"client",
             "package/package.json": (script.parents[1] / "package.json").read_bytes(),
             "package/cordis.patch.yml": (script.parents[1] / "cordis.patch.yml").read_bytes()}
    with tarfile.open(source, "w:gz") as archive:
        for name, data in files.items():
            member = tarfile.TarInfo(name)
            member.size = len(data)
            archive.addfile(member, io.BytesIO(data))
    original = source.read_bytes()
    config = channel.make_config("stable", keys, "https://example.com/plugin/index.json",
                                 ["https://assets.example.com"])
    channel.build(source, result, config)
    assert source.read_bytes() == original
    with tarfile.open(result) as archive:
        assert set(archive.getnames()) == set(files)
        assert archive.extractfile("package/host.mjs").read() == b"host"
        patch = json.load(archive.extractfile("package/cordis.patch.yml"))
        assert patch[0]["insert"][0]["config"] == {"updates":config}
    with pytest.raises(FileExistsError):
        channel.build(source, result, config)
    with pytest.raises(ValueError):
        channel.build(result, tmp_path/"again.tgz", config)
