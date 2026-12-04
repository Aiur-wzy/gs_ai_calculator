"""File interchange for user-selected paths. All publication belongs to App services."""
from functools import lru_cache
import hashlib
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from uuid import uuid4

from genshin_app.equipment.files import fingerprint, json_bytes, native_input
from genshin_app.equipment.schema import PlanError
from genshin_app.paths import is_frozen


@lru_cache(maxsize=1)
def worker_identity():
    from genshin_app.agent_chat import native_compatibility_identity as identity
    if is_frozen():
        root = Path(sys.executable).resolve().parent
        files = []
        for item in sorted(root.rglob("*")):
            if item.is_file() and item.suffix.lower() in (".exe", ".pyd", ".dll", ".json", ".zip"):
                with item.open("rb") as stream:
                    files.append((item.relative_to(root).as_posix(), hashlib.file_digest(stream, "sha256").hexdigest()))
        artifact = fingerprint(files)
    else:
        artifact = identity.app_artifact_identity_hash()
    return fingerprint({"producer": "official-plugin-worker", "artifact": artifact}), identity.skill_bundle_hash()


def identity_for(database):
    from genshin_app.agent_chat import native_compatibility_identity as identity
    artifact, skill = worker_identity()
    # The portable draft format contains a slot for the embedded shell. This
    # producer has no embedded shell pin. Never borrow the App's signed pin.
    return {"contract": identity.IDENTITY_CONTRACT,
            "native_shell_release": {"contract": identity.SHELL_RELEASE_IDENTITY_CONTRACT,
                                    "runtime_generation": "dsh_client_shell",
                                    "state": "pending", "manifest_sha256": None},
            "release_pair_identity_hash": identity.release_pair_identity_hash(Path(database).parent),
            "app_artifact_identity_hash": artifact, "skill_bundle_hash": skill}


def save_draft(editor, path, document):
    from genshin_app.agent_chat.artifact_candidate import ArtifactCandidateSession
    from genshin_app.agent_chat.candidate_input_draft_store import CandidateInputDraftStore
    db = editor.jobs.database
    kind = "whiteboard" if document.get("kind") == "genshin-whiteboard" else "native"
    if kind == "native":
        document = native_input(document)
    expected = editor.grants[Path(path)][1]
    with TemporaryDirectory(dir=editor.root) as tmp:
        session = ArtifactCandidateSession(str(uuid4()), Path(tmp), db, kind, document,
                                           delivery_root=Path(tmp) / "out")
        store = CandidateInputDraftStore(session, lambda: identity_for(db))
        return store.publish(store.capture(), path, expected_file_sha=expected, overwrite=expected is not None)


def read_draft(editor, path, expected_sha, action="preview", page=0):
    from genshin_app.agent_chat.candidate_input_draft import preview_draft
    from genshin_app.agent_chat.candidate_input_draft_store import load_candidate_input_draft_preview
    from genshin_db import queries
    if action not in ("preview", "copy", "page") or type(page) is not int or page < 0:
        raise ValueError("draft action")
    loaded = load_candidate_input_draft_preview(path)
    if loaded["file_sha"] != expected_sha:
        raise PlanError("文件已变化，请重新选择。", "file_conflict")
    if "metadata" in loaded:
        if action != "preview":
            raise PlanError("请使用支持这一格式的版本。", "draft_format")
        return {"compatible": False, "metadata": loaded["metadata"], "metadata_only": True,
                "message": "文件格式较新，只能查看来源。请保留原件，用支持该格式的版本打开。"}
    draft = loaded["draft"]
    if action == "page":
        text = json_bytes(draft["input"]).decode()
        width = 12000
        if page * width >= len(text):
            raise ValueError("page")
        return {"text": text[page*width:(page+1)*width], "page": page, "pages": (len(text)+width-1)//width}
    db = editor.jobs.database
    preview = preview_draft(draft, workspace_identity=identity_for(db) if db else None,
                            database_fingerprint=fingerprint(queries.get_meta(db)) if db else None)
    if action == "preview":
        return {**preview, "producer": draft["producer"], "database": draft["compatibility"]["database_release_id"]}
    if not preview["compatible"]:
        raise PlanError("来源版本不同，只可查看。请保留原件并另做适配。", "draft_incompatible")
    candidate = draft["input"]["candidate"]
    payload = candidate["payload"]
    if candidate["representation"] == "native":
        payload = native_input(payload)
    return {"document": payload, "representation": candidate["representation"],
            "source": {key: preview[key] for key in ("artifact_id", "source_revision", "input_snapshot_fingerprint")}}


def deliver(editor, path, plan):
    from genshin_app.equipment.delivery import deliver_plan_file
    with TemporaryDirectory(dir=editor.root) as tmp:
        source = Path(tmp) / "native.plan.json"
        source.write_bytes(json_bytes(native_input(plan)))
        result = deliver_plan_file(source, editor.jobs.database, path)
        return result["data"]
