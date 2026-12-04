"""Build or reopen an isolated DB candidate and verify its automatic effect mappings."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from scripts import refresh_character_effect_profiles as characters, refresh_equipment_effect_profiles as equipment
from genshin_db.pipeline import build_candidate_database
from genshin_db.runtime_queries import get_runtime_status


def generate(baseline, candidate, destination, build_request=None):
    if build_request is not None:
        request = json.loads(build_request.read_bytes())
        # The caller supplies the ordinary candidate-build inputs, including version evidence.
        for key in ("repo_dir","receipt_path","content_receipt_path","base_release_manifest","base_live_receipt"):
            if isinstance(request.get(key),str):
                request[key] = (build_request.parent / request[key]).resolve()
        build_candidate_database(base_db=baseline,output_db=candidate,**request)
    identities = [get_runtime_status(path).get("snapshot_id") for path in (baseline,candidate)]
    if not all(identities):
        raise ValueError("资料库尚未构建成功，请先提供可独立查询的基准库和候选库。")
    destination.mkdir(exist_ok=True,parents=True)
    with tempfile.TemporaryDirectory(dir=destination) as temp:
        folder = Path(temp)/"profiles"
        tables = {"equipment":equipment.refresh(baseline,candidate,folder),
                  "characters":characters.refresh(baseline,candidate,folder)}
        if identities != [get_runtime_status(path).get("snapshot_id") for path in (baseline,candidate)]:
            raise ValueError("生成期间来源快照改变，请使用同一批隔离文件重试。")
        content = {p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(folder.iterdir())}
        pending = [f"{table}.{key}" for table, rows in tables.items()
                   for key,row in rows.items() if row["status"] != "verified"]
        manifest = {"base":identities[0],"candidate":identities[1],"files":content,"pending":pending}
        encoded = (json.dumps(manifest,indent=2,ensure_ascii=False)+"\n").encode()
        name = "review-" + hashlib.sha256(encoded).hexdigest()[:24]
        target = destination/name
        (folder/"review.json").write_bytes(encoded)
        try:
            folder.rename(target)
        except FileExistsError:
            if (target/"review.json").read_bytes() != encoded or any(
                    hashlib.sha256((target/file).read_bytes()).hexdigest() != digest for file,digest in content.items()):
                raise ValueError("同名暂存目录的文件校验失败")
        return target,pending


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline-database",type=Path,required=True)
    parser.add_argument("--candidate-database",type=Path,required=True)
    parser.add_argument("--output-directory",type=Path,required=True)
    parser.add_argument("--build-request",type=Path, help="build the candidate first using an existing build request JSON")
    args = parser.parse_args()
    target, pending = generate(args.baseline_database,args.candidate_database,args.output_directory,args.build_request)
    print(json.dumps({"directory":str(target),"pending":pending},ensure_ascii=False))
    sys.exit(int(bool(pending)))
