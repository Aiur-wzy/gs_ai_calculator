"""Public README package counts. No network, checkouts or GitHub credentials."""

import runpy
from pathlib import Path
from xml.etree import ElementTree

import pytest

root = Path(__file__).resolve().parents[1]
public = root / "docs/publication/public-main"
if not public.is_dir():
    public = root
script = runpy.run_path(str(public / ".github/downloads.py"))


def release(names):
    return {
        "prerelease": False,
        "draft": False,
        "assets": [
            {
                "id": i,
                "name": name,
                "state": "uploaded",
                "download_count": (i + 1) * 100,
            }
            for i, name in enumerate(names)
        ],
    }


def test_public_package_counts_exclude_engine_drafts_and_duplicate_pages():
    data = release(
        [
            "GenshinCalcSetup-1.0.7-windows-x64.zip",
            "GenshinCalc-1.0.6-full-offline-windows-x64.zip",
            "genshin-calc-dsh-genshin-0.2.0.tgz",
            "GenshinCalc-DSH-0.2.0-windows-x64-offline.zip",
            "app-1.0.6.app.zip",
            "SHASUMS256.txt",
            "payload-part-1.gz",
            "db.sqlite.gz",
            "GenshinCalcSetup-1.0.7-windows-x64.zip.sha256",
        ]
    )
    data["assets"].append({**data["assets"][0], "id": 101, "state": "starter"})
    hidden = release(["GenshinCalcSetup-1.0.9-windows-x64.zip"])
    hidden["assets"][0]["id"] = 500
    counts = script["collect"](
        [{**hidden, "draft": True}, {**hidden, "prerelease": True}, data, data]
    )
    assert list(counts.values()) == [100, 200, 300, 400]
    svg = ElementTree.fromstring(script["render"](counts))
    assert svg.get("aria-label").startswith("累计下载 1,000 · 安装器 100")
    readme = (public / "README.md").read_text(encoding="utf8")
    assert "https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/download-stats/downloads.svg" in readme
    workflow = (public / ".github/workflows/downloads.yml").read_text(encoding="utf8")
    assert "ref: download-stats" in workflow
    assert "working-directory: stats" in workflow
    assert "git push origin HEAD:refs/heads/download-stats" in workflow
    assert "git push origin HEAD:refs/heads/main" not in workflow


@pytest.mark.parametrize("bad", [-1, True, 1.3, "7", None])
def test_refuse_to_replace_a_good_counter_on_bad_data(bad):
    data = release(["GenshinCalcSetup-1.0.7-windows-x64.zip"])
    data["assets"][0]["download_count"] = bad
    with pytest.raises(ValueError):
        script["collect"]([data])
    with pytest.raises(ValueError):
        script["collect"]([release(["app-1.0.7.app.zip"])])


def test_pagination_and_non_list_error(monkeypatch):
    import io
    import json

    pages = iter([[{}] * 100, [{}], {"message": "limit"}])
    urls = []

    def fetch(request, timeout):
        urls.append(request.full_url)
        return io.BytesIO(json.dumps(next(pages)).encode())

    monkeypatch.setitem(script["releases"].__globals__, "urlopen", fetch)
    monkeypatch.setenv("GITHUB_REPOSITORY", "example/sample")
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    assert len(list(script["releases"]())) == 101
    assert urls[-1].endswith("?per_page=100&page=2")
    with pytest.raises(TypeError):
        list(script["releases"]())
