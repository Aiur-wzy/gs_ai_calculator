from pathlib import Path
import hashlib
import importlib.util
import io
import json
import tarfile
import zipfile

import pytest

path = Path(__file__).resolve().parents[1] / "scripts/build_offline_kit.py"
spec = importlib.util.spec_from_file_location("offline_kit", path)
kit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(kit)


def plugin(tmp_path, *, extra=None, deps=False, omit=None):
    dest = tmp_path/"plugin.tgz"
    name = "@genshin-calc/dsh-genshin"
    config = {"channel":"qa", "publicKeys":[{"key_id":"example"}], **(extra or {})}
    metadata = {"name":name,"version":"0.1.0-alpha.11"}
    if deps:
        metadata["dependencies"]={"needs-network":"1"}
    patch = [{"insert":[{"name":name,"config":{"updates":config}}]}]
    data = {"package/package.json":metadata, "package/cordis.patch.yml":patch}
    with tarfile.open(dest, "w:gz") as archive:
        for member in kit.REQUIRED - {omit}:
            raw = json.dumps(data.get(member,{})).encode()
            entry = tarfile.TarInfo(member)
            entry.size = len(raw)
            archive.addfile(entry,io.BytesIO(raw))
    return dest


@pytest.mark.parametrize("options", [
    {"deps":True}, {"omit":"package/client/THIRD-PARTY.txt"},
    {"extra":{"indexUrl":"file:///temporary/index.json"}},
    {"extra":{"channel":"other"}}, {"extra":{"publicKeys":[]}},
])
def test_no_partial_or_machine_bound_kit(tmp_path, options):
    with pytest.raises(ValueError):
        kit.reviewed_plugin(plugin(tmp_path, **options), "qa", [{"key_id":"example"}])


def test_kit_needs_no_extra_install_and_checks_every_file(tmp_path):
    root = tmp_path/"kit"
    root.mkdir()
    assert kit.reviewed_plugin(plugin(root), "qa", [{"key_id":"example"}]) == "0.1.0-alpha.11"
    (root/"中文 说明").write_bytes(b"document")
    target = tmp_path/"kit.zip"
    assert kit.archive_verified(root,target)==3
    with zipfile.ZipFile(target) as saved:
        hashes=saved.read("SHA256SUMS").decode().splitlines()
        for row in hashes:
            digest,name=row.split("  ",1)
            assert hashlib.sha256(saved.read(name)).hexdigest()==digest
    with pytest.raises(FileExistsError):
        kit.archive_verified(root,target)
