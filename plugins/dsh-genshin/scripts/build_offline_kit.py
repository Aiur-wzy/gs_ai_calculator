"""Assemble one offline kit from the same signed files as the online channel.

Requires an independently supplied set of public keys. Does not sign, change
the index, copy a feed directory wholesale or modify an installed profile.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import zipfile

HERE = Path(__file__).resolve().parent
REQUIRED = {"package/package.json", "package/cordis.patch.yml", "package/LICENSE",
            "package/client/THIRD-PARTY.txt", "package/native/GenshinWorkbenchDialog.exe",
            "package/client/index.mjs", "package/client/typert.mjs", "package/host.mjs"}


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def reviewed_plugin(path, channel, keys):
    with tarfile.open(path, "r:gz") as archive:
        names = archive.getnames()
        if len(set(names)) != len(names) or not REQUIRED.issubset(names):
            raise ValueError("incomplete plugin")
        metadata = json.load(archive.extractfile("package/package.json"))
        patch = json.load(archive.extractfile("package/cordis.patch.yml"))
    if metadata["name"] != "@genshin-calc/dsh-genshin" or any(metadata.get(k) for k in
            ("dependencies", "optionalDependencies", "peerDependencies")):
        raise ValueError("unexpected plugin or unresolved offline dependency")
    insert, = patch
    plugin, = insert["insert"]
    updates = plugin["config"]["updates"]
    if plugin["name"] != metadata["name"] or updates["channel"] != channel or updates["publicKeys"] != keys:
        raise ValueError("plugin trust does not match the supplied channel")
    if updates.get("networkDisabled") or str(updates.get("indexUrl", "")).startswith("file:"):
        raise ValueError("a machine-local test path is not portable")
    if channel != "qa" and not all(str(updates.get(k, "")).startswith("https://") for k in ("indexUrl", "noticeUrl")):
        raise ValueError("distribution requires both update addresses")
    return metadata["version"]


def instructions(version, host, channel):
    warning = "仅供隔离验收，不得分发。\n\n" if channel == "qa" else ""
    return warning + f"""原神拉表工作台 {version} · {channel} · Windows x64
需要预先安装 DeepSeek Harness。验收所用宿主为 {host}。

1. 从项目发布页核对整个压缩包的 SHA-256。解压到准备长期保留的目录。
   本地安装可能引用这里的 plugin.tgz。不要在压缩包里直接运行。
2. 使用 DSH 的插件管理器把 plugin.tgz 加入实际使用的配置。使用命令行时，
   在本目录执行 dsh plugin --profile desktop add --offline ./plugin.tgz
   如果使用其他配置，请把 desktop 换成相应名称。保存工作并完全退出后重新打开 DSH。
3. 进入原神拉表的「组件更新」，选「选择离线更新包的 index.json」，
   选择解压目录中 components 下的 index.json。查看更新内容、位置和所需空间，确认安装。
4. 重开工作台，核对正在运行的版本。打开内置示例，算一次并查看报告。
   若安装被拒，请核对渠道、有效期和版本。过期时重新下载，请勿修改清单或关闭验证。
5. 后续可在组件页恢复默认来源。插件由 DSH 管理，计算组件分开检查和更新。
   移除前另存个人文档。停用自管组件不会移除独立 App 和个人文档。

SHA256SUMS 用于核对解压内容。notice.json 和 components/index.json 保留原始签名。
第三方声明随插件和计算组件提供。游戏资料来自公开上游及项目补充，仅供学习参考。
未上线或无法核实状态的实体应在使用前确认。请人工核对假设、版本及计算结果。
"""


def archive_verified(folder, target):
    entries = sorted(p for p in folder.rglob("*") if p.is_file())
    checks = {p.relative_to(folder).as_posix(): digest(p) for p in entries}
    (folder / "SHA256SUMS").write_text("".join(f"{h}  {k}\n" for k,h in checks.items()), encoding="utf8", newline="\n")
    checks["SHA256SUMS"] = digest(folder / "SHA256SUMS")
    # The members are already compressed. Stream the large database and read
    # the finished archive back before making the destination visible.
    with zipfile.ZipFile(target, "x", allowZip64=True) as output:
        for name in checks:
            info = zipfile.ZipInfo(name)
            info.external_attr = 0o100644 << 16
            with (folder / name).open("rb") as src, output.open(info, "w", force_zip64=True) as dst:
                shutil.copyfileobj(src, dst, 1024*1024)
    with zipfile.ZipFile(target) as saved:
        if saved.namelist() != list(checks):
            raise ValueError("offline file set changed")
        for name, expected in checks.items():
            with saved.open(name) as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
                    raise ValueError("offline bytes changed")
    return len(checks)


def build(args):
    target = args.output.absolute()
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        raise FileExistsError(target)
    with tempfile.TemporaryDirectory(dir=target.parent, prefix="kit-") as temp:
        stage = Path(temp)
        root = stage / "kit"
        root.mkdir()
        anchor = stage / "keys.json"
        shutil.copyfile(args.keys, anchor)
        for src, name in ((args.package,"plugin.tgz"), (args.notice,"notice.json")):
            shutil.copyfile(src, root/name)
        version = reviewed_plugin(root/"plugin.tgz", args.channel, json.loads(anchor.read_bytes()))
        subprocess.run([args.node, HERE/"verify-feed.mjs", "--index", args.index, "--notice", root/"notice.json",
                        "--package", root/"plugin.tgz", "--keys", anchor, "--channel", args.channel,
                        "--plugin", version, "--host", args.host, "--scratch", stage, "--mirror", root/"components"],
                       check=True, stdout=subprocess.DEVNULL)
        inventory = json.loads((root/"components/inventory.json").read_bytes())
        if inventory["plugin"]["version"] != version:
            raise ValueError("signed notice and plugin versions differ")
        (root/"README.txt").write_text(instructions(version, args.host, args.channel),encoding="utf-8-sig", newline="\r\n")
        packed = stage/"kit.zip"
        count = archive_verified(root, packed)
        summary = dict(version=version, channel=args.channel, sequence=inventory["sequence"], files=count,
                       bytes=packed.stat().st_size, sha256=digest(packed), index_sha256=inventory["index_sha256"])
        # Same-volume, no-clobber publication. The temporary link is released
        # by TemporaryDirectory after the final name exists.
        os.link(packed, target)
        return summary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("index", "notice", "package", "keys", "output"):
        parser.add_argument("--"+name,type=Path,required=True)
    parser.add_argument("--host",required=True)
    parser.add_argument("--channel",required=True)
    parser.add_argument("--node",default="node")
    print(json.dumps(build(parser.parse_args())))
