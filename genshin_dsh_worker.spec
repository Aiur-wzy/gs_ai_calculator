# One-dir stdio worker for official DSH. Database and Host are separate components.
import json
import sys
import uuid
import sqlite3
import ssl
from importlib.metadata import distribution
from pathlib import Path

root = Path(SPECPATH).resolve()
sys.path[:0] = [str(root), str(root / "src")]
from genshin_engine.runtime_dependencies import CONTRACT, FROZEN_MANIFEST, engine_runtime_module_closure
from scripts.packaging_windows_runtime import omit_windows_system_crt, runtime_validation_datas
from scripts.app_runtime_release import verify_worker_inventory

engine_modules = sorted(engine_runtime_module_closure(root / "src"))
manifest = Path(workpath) / FROZEN_MANIFEST
manifest.parent.mkdir(parents=True, exist_ok=True)
manifest.write_text(json.dumps({"contract": CONTRACT, "modules": engine_modules}, sort_keys=True) + "\n", encoding="utf-8")
# Issued before freezing. Archive hashes attest the entire directory separately.
identity = Path(workpath) / "dsh-worker-build.txt"
identity.write_text("worker-" + uuid.uuid4().hex + "\n", encoding="ascii")
# Carry the actual interpreter redistribution notices, including the supplied
# Windows runtime and libffi terms, plus the freezer's bootloader exception.
freezer = distribution("pyinstaller")
copying, = [freezer.locate_file(f) for f in freezer.files if f.name == "COPYING.txt" and ".dist-info/" in f.as_posix()]
terms = (Path(sys.base_prefix) / "LICENSE.txt").read_text(encoding="utf-8")
if "Apache License" not in terms or "libffi" not in terms or "Microsoft" not in terms:
    raise ValueError("Review Windows Python redistribution terms before packaging")
notices = Path(workpath) / "THIRD-PARTY.txt"
notices.write_text(
    f"CPython {sys.version.split()[0]} and its bundled libraries (including Windows runtime terms below)\n"
    f"{ssl.OPENSSL_VERSION} | Copyright The OpenSSL Project Authors | Apache License 2.0 below\n"
    f"SQLite {sqlite3.sqlite_version} | public domain | https://www.sqlite.org/copyright.html\n\n"
    + terms + f"\n\nPyInstaller {freezer.version}\n\n" + copying.read_text(encoding="utf-8"),
    encoding="utf-8",
)
analysis = Analysis(
    [str(root / "scripts" / "dsh_worker_entry.py")],
    pathex=[str(root / "src")],
    binaries=[], datas=[
        (str(manifest), "genshin_engine"),
        (str(identity), "."),
        (str(root / "plugins/dsh-genshin/LICENSE"), "licenses"),
        (str(notices), "licenses"),
        *[(str(p), str(p.parent.relative_to(root))) for p in (root / "skill").rglob("*.md")],
        (str(root / "src/genshin_db/display_alias_reference.json"), "genshin_db"),
        (str(root / "src/genshin_db/resources/mechanics"), "genshin_db/resources/mechanics"),
        (str(root / "src/genshin_db/resources/mechanisms"), "genshin_db/resources/mechanisms"),
        *runtime_validation_datas(root),
    ],
    hiddenimports=engine_modules,
    excludes=["webview", "PySide6", "PyQt6", "pytest", "tkinter"],
)
verify_worker_inventory(root / "src", (row[0] for row in analysis.pure))
analysis.binaries = omit_windows_system_crt(analysis.binaries)
archive = PYZ(analysis.pure)
exe = EXE(archive, analysis.scripts, [], name="GenshinDSHWorker", exclude_binaries=True, console=True, upx=False)
collect = COLLECT(exe, analysis.binaries, analysis.datas, name="GenshinDSHWorker", upx=False)
