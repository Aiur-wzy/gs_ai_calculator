"""Detached input templates from the native special-reaction contract."""
from __future__ import annotations

from copy import deepcopy

from genshin_app.agent_chat.native_special_reaction_contracts import (
    special_reaction_capabilities,
)

CONTRACT = "dsh-reaction-profiles-v1"


def reaction_profiles_contract():
    return {
        "contract_id": CONTRACT,
        "request_schema": {"type": "object", "properties": {}, "additionalProperties": False},
        "scope": "省略 request。读取当前引擎的星月反应替换模型、资格标签、证据和格式示例。",
        "execution_authority": "none",
    }


def read_reaction_profiles(database):
    # Use the same database catalog selection, reviewed profiles, handler
    # fingerprints and syntax examples as the native tools. Do not synthesize
    # replacements or choose providers based on a team's names.
    native = special_reaction_capabilities(database)
    engine = native["engine_catalog"]
    inputs = native["input_contract"]
    examples = native["examples"]
    qualification = dict(engine["qualification"])
    tags = qualification.pop("required_capability_tags")
    filling = {key: value for key, value in native["filling"].items() if key != "hash"}
    filling.update(
        candidate_fill="candidate.fill 的 request.special_reaction_model 填原生模型对象，"
                       "对应动作的事件放在 request.actions[].special_reaction_events。",
        provider_ids="model_templates 的 provider_ids 是格式占位。启用时换成本队实际成员的唯一 ID，"
                     "按族键核对 required_capability_tags 并填写真实来源。"
                     "在队条件、能力和 reviewed 资格由原生校验器判断。",
        examples=examples["notice"],
    )
    return deepcopy({
        "contract_id": CONTRACT, "source_contract": native["contract"],
        "schema_version": engine["schema_version"], "supported_model_versions": engine["supported_model_versions"],
        "default": engine["default"], "types": engine["types"],
        "required_capability_tags": tags, "qualification_conditions": qualification,
        "qualification_schema": native["qualification_schema"], "capability_catalog": inputs["capability_catalog"],
        "profiles": engine["profiles"], "model_schema": inputs["schemas"]["model"],
        "model_templates": {family: examples["by_family"][family]["catalog_model"] for family in engine["profiles"]},
        "disabled_model": examples["disabled_sparse"], "filling": filling,
        "execution_authority": native["filling"]["execution_authority"],
    })
