"""Refresh or check the public plan inventory. Does not run the game engine."""
import argparse
import hashlib
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / "examples" / "plans"
START = "<!-- catalog:start -->"
END = "<!-- catalog:end -->"
RAW = "https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans"


def handle(name):
    if not isinstance(name, str) or not re.fullmatch(r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?", name):
        raise ValueError(f"Invalid GitHub username: {name!r}")
    return f"[@{name}](https://github.com/{name})"


def cell(value):
    return str(value).replace("\n", " ").replace("|", "\\|")


def refresh(write):
    index = ROOT / "catalog.json"
    data = json.loads(index.read_bytes())
    found = set()
    groups = {}
    for row in data["plans"]:
        slug = row["id"]
        if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", slug) or slug in found:
            raise ValueError(f"Invalid or duplicate ID: {slug}")
        found.add(slug)
        filename = slug + ".plan.json"
        path = ROOT / filename
        if row["file"] != filename or path.is_symlink():
            raise ValueError(f"Unexpected file for {slug}")
        raw = path.read_bytes()
        plan = json.loads(raw)
        if plan.get("kind") != "genshin-plan":
            raise ValueError(f"Expected a native input: {filename}")
        digest = hashlib.sha256(raw).hexdigest()
        if not write and row.get("sha256") != digest:
            raise ValueError(f"Hash mismatch: {slug}")
        row["sha256"] = digest
        contributors = row["contributors"]
        if not isinstance(contributors, list):
            raise ValueError(f"Expected a list of contributors: {slug}")
        names = [handle(row["uploader"])] + [handle(n) for n in contributors]
        if not all(row.get(k) for k in ("title", "category", "team", "description", "database_release", "source_app")):
            raise ValueError(f"Missing source or description: {slug}")
        version = f'{row["source_app"]} / {row["database_release"]}'
        if row.get("experimental_game_data"):
            version += f' / {row["experimental_game_data"]} 实验覆盖'
        people = names[0]
        if len(names) > 1:
            people += " · 修订 " + "、".join(names[1:])
        if row.get("credit"):
            people += " · " + cell(row["credit"])
        link = f"[下载]({RAW}/{filename})"
        values = [f'[{cell(row["title"])}]({filename}) · {link}', cell("、".join(row["team"])),
                  cell(row["description"]), f'{row["rounds"]} 轮 / {row["damage_window_seconds"]} 秒',
                  cell(version), people]
        groups.setdefault(row["category"], []).append("| " + " | ".join(values) + " |")
    if {p.name for p in ROOT.glob("*.plan.json")} != {s + ".plan.json" for s in found}:
        raise ValueError("Unlisted or missing native input")
    allowed = {"README.md", "catalog.json"} | {s + ".plan.json" for s in found}
    if {p.name for p in ROOT.iterdir()} != allowed:
        raise ValueError("Unexpected file in download directory")
    lines = []
    for group, rows in groups.items():
        lines += [f"### {group}", "", "| 方案 | 队伍 | 打法与条件 | 统计窗口 | 来源 App / 数据库 | 上传者与署名 |",
                  "|---|---|---|---|---|---|", *rows, ""]
    readme = ROOT / "README.md"
    old = readme.read_text(encoding="utf-8")
    if old.count(START) != 1 or old.count(END) != 1 or old.index(START) >= old.index(END):
        raise ValueError("Missing catalog markers")
    before, after = old.split(START)
    new = before + START + "\n\n" + "\n".join(lines) + "\n" + END + after.split(END)[1]
    if write:
        index.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
        readme.write_text(new, encoding="utf-8", newline="\n")
    elif new != old:
        raise ValueError("Download table is stale; run with --write")
    print(f"{len(found)} native inputs checked")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true")
    refresh(parser.parse_args().write)
