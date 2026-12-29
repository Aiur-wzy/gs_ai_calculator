from __future__ import annotations

import json
import re
from pathlib import Path

from genshin_app.agent_chat import tools
from genshin_app.version import DATABASE_RELEASE_ID
from genshin_db.runtime_catalog import INDEXER_VERSION
from genshin_runtime.normalization import NORMALIZATION_VERSION, for_commit

ROOT = Path(__file__).resolve().parents[1]
README = ROOT / "skill" / "references" / "data" / "database-readme.md"
PROFILE_RESOURCE = ROOT / "src" / "genshin_runtime" / "resources" / "profiles.json"
FACTS = README.with_name("readme-facts.json")
AUDITED_FACTS = ROOT / "docs/pm/audits/2026-12-29-7352/readme-facts.json"


def _contract() -> tuple[str, dict[str, str]]:
    text = README.read_text(encoding="utf-8")
    match = re.search(
        r"<!-- database-readme-contract\s+(.*?)\s+-->",
        text,
        flags=re.DOTALL,
    )
    assert match is not None, "database README must carry a version contract"
    fields: dict[str, str] = {}
    for raw_line in match.group(1).splitlines():
        key, separator, value = raw_line.strip().partition("=")
        assert separator and key and value, f"invalid database README contract line: {raw_line!r}"
        assert key not in fields, f"duplicate database README contract field: {key}"
        fields[key] = value
    return text, fields


def test_database_readme_tracks_the_current_database_and_interpretation_versions():
    _, contract = _contract()

    assert contract == {
        "schema_version": "1",
        "database_release_id": DATABASE_RELEASE_ID,
        "game_version": re.fullmatch(r"db-(.+)-r\d+", DATABASE_RELEASE_ID).group(1),
        "upstream_commit": contract["upstream_commit"],
        "runtime_indexer_version": INDEXER_VERSION,
        "normalization_version": str(NORMALIZATION_VERSION),
        "last_reviewed": contract["last_reviewed"],
    }
    assert re.fullmatch(r"[0-9a-f]{40}", contract["upstream_commit"])
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", contract["last_reviewed"])

    profiles = json.loads(PROFILE_RESOURCE.read_text(encoding="utf-8"))["profiles"]
    assert any(contract["upstream_commit"] in profile["commits"] for profile in profiles)


def test_database_readme_is_discoverable_without_becoming_an_execution_rule():
    text, _ = _contract()
    resource = "references/data/database-readme.md"

    assert resource in tools.skill_resource_names()
    assert resource in tools._ACTION_SKILL_RESOURCES
    assert resource in tools._EVENT_SKILL_RESOURCES
    for required in (
        "## 4. 关系范式",
        "### G. 名称引用候选的 Agent 材料化",
        "### H. opaque字段与未知`$type`的Agent研究入口",
        "## 5. 当前版本能力快照",
        "## 6. Agent最短读取流程",
        "## 7. 禁止推断",
        "## 8. 版本维护检查",
        "不是数据库外键定义",
        "不授予引擎执行权",
        "不得直接复制为引擎执行规则",
        "系统计算链会使用本数据库",
        "纯公式／状态层不查询live SQLite",
        "数据库生成的派生机制候选或预填只是便利入口",
        "`engine_agent_input_gap`",
        "`agent_input=supported | partial | unsupported`",
        "event_topology",
        "numeric_model",
    ):
        assert required in text


def test_database_readme_registers_current_opaque_tokens_as_agent_evidence_only():
    text, contract = _contract()
    assert contract["upstream_commit"] == "c8358b0778556b0b2fa4797281b9f9142d673ea1"

    for token in (
        "HPLMANJLCFK",
        "PGFIJHCHADK",
        "GNAFJHHPBBM",
    ):
        assert f"`{token}`" in text or f"$type={token}" in text

    for required in (
        "当前库原文次数",
        "不推断未导入的Monster",
        "代表`source_path + JSON pointer`",
        "ConfigAbility_Avatar_Mitya.json",
        "/0/Default/modifiers/UNIQUE_Mitya_C2_Domain_Listen/modifierMixins/0/HPLMANJLCFK",
        "ConfigAbility_Animal_JellyFish_N_01.json",
        "/9/Default/abilityMixins/1/$type",
        "可直接作为检索、版本diff和研究证据",
        "不直接执行opaque节点",
        "当前方案中的一次材料化不反写公共数据库",
        "重新扫描相对上次采用快照新增、删除或改变形状的opaque字段和未知`$type`",
    ):
        assert required in text

    facts = json.loads(FACTS.read_text(encoding="utf-8"))
    scan = facts["opaque_scan"]
    assert scan["current"]["upstream_commit"] == facts["upstream_commit"] == contract["upstream_commit"]
    assert scan["current"]["runtime_sources"] == facts["counts"]["runtime_source"]
    assert scan["previous"]["upstream_commit"] == "4919a2dd6159828a24b9b9f82e60eac1fee29245"
    assert {row["token"] for row in scan["entries"]} == {
        "HPLMANJLCFK", "PGFIJHCHADK", "GNAFJHHPBBM",
    }
    for row in scan["entries"]:
        assert row["token"] in text
        assert row["mapped"] is False
        assert row["occurrences"] == len(row["samples"])
        assert row["files"] == len({sample["source_path"] for sample in row["samples"]})
        for sample in row["samples"]:
            assert Path(sample["source_path"]).name in text
            assert sample["json_pointer"] in text
            assert re.fullmatch(r"[0-9a-f]{64}", sample["source_sha256"])
            owner = sample["nearest_definition"]
            assert sample["json_pointer"].startswith(owner["json_pointer"] + "/")
            assert re.fullmatch(r"[0-9a-f]{64}", owner["node_sha256"])


def test_database_readme_matches_reviewed_snapshot_and_publication_evidence():
    text, contract = _contract()
    facts = json.loads(FACTS.read_text(encoding="utf-8"))
    # Internal evidence stays out of the public source export. Both the public
    # copy and the release-specific assertions below are required everywhere.
    if (ROOT / "docs/pm").is_dir() or not (ROOT / "SOURCE-SNAPSHOT.json").is_file():
        assert facts == json.loads(AUDITED_FACTS.read_text(encoding="utf-8"))
    assert f"]({FACTS.name})" in text
    assert FACTS.relative_to(ROOT).as_posix() in text
    for field in contract.keys() - {"schema_version"}:
        assert facts[field] == contract[field]
    profile = for_commit(contract["upstream_commit"])
    assert profile is not None
    assert profile.id == facts["profile_id"] and profile.id in text
    assert profile.mapping_fingerprint == facts["mapping_fingerprint"] and profile.mapping_fingerprint in text
    assert re.fullmatch(r"[0-9a-f]{64}", facts["database_sha256"])
    assert facts["database_sha256"] in text
    counts = facts["counts"]
    assert counts["character"] == 173
    assert counts["skill"] == counts["skill_with_character"] == 448
    assert counts["runtime_source"] == sum(facts["sources"].values()) == 3669
    assert counts["runtime_reference"] == sum(facts["reference"].values())
    assert facts["reference"]["unsupported_reference_form"] == sum(facts["unsupported_reference_fields"].values())
    for key in ("runtime_source", "runtime_definition", "runtime_reference", "runtime_parameter_binding"):
        assert str(counts[key]) in text
    assert facts["publication"] == {"released": 450, "unknown": 84}
    assert sum(facts["publication"].values()) == sum(counts[k] for k in ("character", "weapon", "artifact_set"))
    assert "450 个已上线、84 个未知" in text
    assert {(row["type"], row["id"], row["name"], row["status"]) for row in facts["release_status"]} == {
        ("character", 10000149, "安娜丝塔夏", "released"),
        ("character", 10000147, "达妮卡", "released"),
        ("weapon", 15517, "银昼", "released"),
        ("weapon", 12517, "春潮", "released"),
    }
    for row in facts["release_status"]:
        assert f"{row['name']}（{row['id']}）" in text


def test_database_readme_defers_only_nonproduction_equipment_candidates():
    text, _ = _contract()

    for required in (
        "### I. 装备非正式候选与延期边界",
        "`deferred_nonproduction_candidate`",
        "套装 `15000`",
        "武器 `10009`～`10012`",
        "共享主词条池 `1000`",
        "`23300`、`23316`、`23318`、`23339`、`23340`",
        "正常圣遗物",
        "武器 `11420`「一心传」名刀",
        "正式“游医”效果",
        "不能删除原始记录",
        "重新核对“I”节候选",
    ):
        assert required in text

    assert "不写成数据库实体状态" in text
    assert "仅缺TextMap本身不足以证明废弃" in text
