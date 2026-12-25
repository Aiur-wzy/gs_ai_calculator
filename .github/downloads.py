"""Render only user-facing packages. A failed request leaves the previous image intact."""

import json
import os
import re
from collections import Counter
from pathlib import Path
from urllib.request import Request, urlopen

PACKAGES = {
    "安装器": r"GenshinCalcSetup-[0-9][\w.-]*-windows-x64\.zip",
    "完整离线包": r"GenshinCalc-[0-9][\w.-]*-full-offline-windows-x64\.zip",
    "DSH 插件": r"genshin-calc-dsh-genshin-[0-9][\w.-]*\.tgz",
    "插件离线包": r"GenshinCalc-DSH-[0-9][\w.-]*-windows-x64-offline\.zip",
}


def collect(releases):
    counts = Counter()
    seen = set()
    for release in releases:
        if release["draft"] or release["prerelease"]:
            continue
        for asset in release["assets"]:
            if asset["state"] != "uploaded" or asset["id"] in seen:
                continue
            seen.add(asset["id"])
            for label, pattern in PACKAGES.items():
                if re.fullmatch(pattern, asset["name"]):
                    count = asset["download_count"]
                    if type(count) is not int or count < 0:
                        raise ValueError("Invalid download count")
                    counts[label] += count
                    break
    if not counts:
        raise ValueError("No public packages found")
    return counts


def releases():
    repo = os.environ["GITHUB_REPOSITORY"]
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo):
        raise ValueError("Unexpected repository name")
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "release-package-counts",
    }
    if token := os.environ.get("GITHUB_TOKEN"):
        headers["Authorization"] = f"Bearer {token}"
    page = 1
    while True:
        url = f"https://api.github.com/repos/{repo}/releases?per_page=100&page={page}"
        with urlopen(Request(url, headers=headers), timeout=30) as response:
            rows = json.load(response)
        if not isinstance(rows, list):
            raise TypeError("Unexpected release data")
        yield from rows
        if len(rows) < 100:
            return
        page += 1


def render(counts):
    # No external CSS, scripts, fonts, links, user names or release text in SVG.
    cells = [
        ("累计下载", sum(counts.values())),
        *((label, counts[label]) for label in PACKAGES),
    ]
    desc = " · ".join(f"{key} {number:,}" for key, number in cells)
    body = []
    for i, (label, value) in enumerate(cells):
        x = i * 178
        if i > 1:
            body.append(f'<path d="M{x} 22v58" stroke="#435470"/>')
        body.append(
            f'<text x="{x + 89}" y="33" fill="{"#99f6e4" if not i else "#bfdbfe"}" font-size="16">{label}</text>'
        )
        body.append(
            f'<text x="{x + 89}" y="76" font-size="32" font-weight="bold">{value:,}</text>'
        )
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 890 102" width="890" role="img" aria-label="{desc}">
<title>{desc}</title>
<rect width="890" height="102" rx="12" fill="#16243d"/>
<rect width="178" height="102" rx="12" fill="#115e59"/>
<g text-anchor="middle" fill="#fff" font-family="Segoe UI,Microsoft YaHei,sans-serif">
{chr(10).join(body)}
</g></svg>
'''


if __name__ == "__main__":
    svg = render(collect(releases()))
    Path(__file__).with_name("downloads.svg").write_text(
        svg, encoding="utf-8", newline="\n"
    )
