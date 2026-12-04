"""Save the original bytes of a selected review or calculation on the local desktop."""
from __future__ import annotations

import hashlib
from pathlib import Path

from genshin_app.equipment.files import publish_files
from genshin_app.equipment.schema import PlanError
from genshin_app.output_policy import history_reader_output_scope, worker_output_scope

from .editor import digest, named_path
from .jobs import bounded_bytes
from .protocol import WorkerError, fields, identifier


def save_copy(worker, owner, params):
    fields(params, ("path", "source", "sha256", "previous"))
    path = named_path(params["path"])
    root = worker.jobs.root.resolve()
    if (path.suffix.lower() != ".json" or path.is_relative_to(root)
            or Path(params["path"]).is_symlink() or not path.parent.is_dir()):
        return {"reason": "destination_unavailable"}
    previous = params["previous"]
    source = params["source"]
    protected = []
    if "run_id" in source:
        fields(source, ("run_id", "role"))
        if source["role"] not in ("native_plan", "calculated"):
            raise ValueError("source")
        original, entry = worker.jobs.artifact(owner, identifier(source["run_id"]), source["role"])
        if entry["sha256"] != params["sha256"]:
            return {"reason": "target_changed"}
        raw = bounded_bytes(original, entry["bytes"])
        if len(raw) != entry["bytes"]:
            raise WorkerError("artifact_changed", "原计算文件有变化，请重新打开。")
        protected.append(original)
    else:
        raw = worker.document_bytes(owner, source)
    expected = hashlib.sha256(raw).hexdigest()
    if expected != params["sha256"]:
        return {"reason": "target_changed"}
    scope = worker_output_scope(worker.database) if worker.database else history_reader_output_scope(root)
    with scope:
        try:
            publish_files([(path, raw)], overwrite=previous is not None, expected_shas={path: previous},
                          input_paths=protected)
        except PlanError as exc:
            details = getattr(exc, "details", None) or {}
            if isinstance(details, dict) and details.get("publication_state") == "not_written":
                return {"reason": "destination_unavailable", "path": str(path)}
            return {"reason": "save_unconfirmed", "path": str(path)}
        try:
            verified = digest(path) == expected
        except OSError:
            verified = False
    if not verified:
        return {"reason": "save_unconfirmed", "path": str(path)}
    return {"saved": True, "path": str(path), "sha256": expected, "bytes": len(raw)}
