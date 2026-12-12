"""A field beneficiary may deal direct damage but cannot enable the replacement."""

import pytest
from test_direct_stellar_damage_contract import (
    _established_runtime,
    direct_stellar_profile,
)
from test_special_reactions import reaction, runtime
from genshin_engine.special_reaction_contracts import (
    FIELD_DIRECT_STELLAR_TAG, SWIRL_DIRECT_STELLAR_TAG, supports_direct_damage,
)
from genshin_engine.special_reaction_profiles import direct_stellar_damage_profile_content_hash
from genshin_engine.special_reactions import SpecialReactionPending


def hit(rt, tick):
    return rt.request_direct_stellar_damage(
        event_id="yae.star",
        target_id="enemy",
        area_id="battlefield.primary",
        actor="consumer",
        action_id="place",
        ability_id="ability.star",
        ability_variant="tap",
        ability_effective_level=10,
        time=tick,
        ability_profile=direct_stellar_profile(character_id="consumer"),
    )


def test_direct_only_holder_can_hit_in_an_allied_field_but_not_after_expiry():
    rt = _established_runtime()
    rt.party_capability_tags["consumer"] = (FIELD_DIRECT_STELLAR_TAG,)
    assert (
        hit(rt, 2_000_000)["damage_event"]["type"] == "special_reaction_damage_request"
    )
    rt = _established_runtime()
    rt.party_capability_tags["consumer"] = (FIELD_DIRECT_STELLAR_TAG,)
    with pytest.raises(SpecialReactionPending) as err:
        hit(rt, 6_000_000)
    assert err.value.issue["code"] == "direct_stellar_active_field_required"
    # A failed request must not consume its event id or commit clock advancement.
    assert (
        hit(rt, 2_000_000)["damage_event"]["type"] == "special_reaction_damage_request"
    )


def test_direct_only_holder_cannot_be_a_replacement_provider():
    rt = runtime("stellar_superconduct", with_tags=False)
    rt.party_capability_tags["qualification.provider"] = (FIELD_DIRECT_STELLAR_TAG,)
    with pytest.raises(SpecialReactionPending):
        rt.replace(reaction("stellar_superconduct"), time=0)


def swirl_hit(rt, tick, area="battlefield.primary", event_id="dream"):
    profile = direct_stellar_profile(character_id="consumer")
    profile["parameters"].update(reaction_type="stellar_swirl", element="anemo",
                                 multiplier=10, scaling_stat="em", count=1)
    profile["profile_content_hash"] = direct_stellar_damage_profile_content_hash(profile)
    return rt.request_direct_stellar_damage(
        event_id=event_id, target_id="enemy", area_id=area, actor="consumer",
        action_id="dreamcast", ability_id="ability.star", ability_variant="tap",
        ability_effective_level=10, time=tick, ability_profile=profile,
    )


@pytest.mark.parametrize("packet", [False, True])
def test_swirl_direct_needs_recent_reaction_in_area_and_survives_detonation(packet):
    rt = runtime("stellar_swirl")
    rt.party_capability_tags["consumer"] = (SWIRL_DIRECT_STELLAR_TAG,)
    with pytest.raises(SpecialReactionPending) as err:
        swirl_hit(rt, 0)
    assert err.value.issue["code"] == "direct_stellar_recent_swirl_required"
    if packet:
        children = [reaction("stellar_swirl", i, target=f"enemy.{i}", parent="hit.aoe") for i in (1, 2)]
        rt.replace_stellar_swirl_packet(children, time=0)
    else:
        rt.replace(reaction("stellar_swirl"), time=0)
    with pytest.raises(SpecialReactionPending) as err:
        swirl_hit(rt, 1, area="other")
    assert err.value.issue["code"] == "direct_stellar_recent_swirl_required"
    with pytest.raises(SpecialReactionPending) as err:
        swirl_hit(rt, 8_000_000)
    assert err.value.issue["code"] == "direct_stellar_recent_swirl_required"
    event = swirl_hit(rt, 7_999_999)["damage_event"]
    assert event["settled_snapshot"]["last_stellar_swirl_trigger_at"] == 0
    assert event["scaling_stat"] == "em" and event["multiplier"] == 10
    with pytest.raises(SpecialReactionPending) as err:
        swirl_hit(rt, 8_000_000, event_id="late")
    assert err.value.issue["code"] == "direct_stellar_recent_swirl_required"
    rt.replace(reaction("stellar_swirl", 3), time=8_000_000)
    assert swirl_hit(rt, 9_000_000, event_id="new")["damage_event"]["time_tick"] == 9_000_000


def test_swirl_beneficiary_cannot_enable_or_cross_families():
    rt = runtime("stellar_swirl", with_tags=False)
    rt.party_capability_tags["qualification.provider"] = (SWIRL_DIRECT_STELLAR_TAG,)
    with pytest.raises(SpecialReactionPending):
        rt.replace(reaction("stellar_swirl"), time=0)
    assert not supports_direct_damage([SWIRL_DIRECT_STELLAR_TAG], "stellar_superconduct")
    assert not supports_direct_damage([FIELD_DIRECT_STELLAR_TAG], "stellar_swirl")


def test_reviewed_enhanced_roster_is_direct_only_and_snapshot_scoped(monkeypatch):
    from test_special_reaction_integration import equipment_snapshot
    from genshin_engine import special_reaction_capabilities as caps
    from genshin_engine.special_reaction_schema import special_reaction_input_capabilities

    catalog = caps.load_reviewed_special_reaction_capabilities()
    assert len(caps.effective_capability_entries(catalog)) == len(catalog["entries"])
    # Keep the fixture's validated catalog intact and scope the supplement to it.
    supplement = dict(caps._field_direct_supplement(), compatible_catalog_hashes=[catalog["content_hash"]])
    monkeypatch.setattr(caps, "_field_direct_supplement", lambda: supplement)
    expected = {10000035, 10000058, 10000071, 10000086, 10000109}
    entries = caps.effective_capability_entries(catalog)[len(catalog["entries"]):]
    assert {row["character_id"] for row in entries} == expected
    with caps.use_special_reaction_capability_catalog(catalog):
        assert len(special_reaction_input_capabilities()["direct_only_characters"]) == 5
        for entry in entries:
            cid = entry["character_id"]
            eq = equipment_snapshot(cid, skill_depot_id=entry["required_skill_depot_id"])
            row, = caps.project_special_reaction_party_capabilities({"consumer": eq})
            tag = SWIRL_DIRECT_STELLAR_TAG if cid == 10000109 else FIELD_DIRECT_STELLAR_TAG
            assert caps.verified_capability_tags(row) == (tag,)
            assert caps.verified_capability_tags(dict(row, capability_tags=[
                "native_reaction_qualification.stellar_superconduct"])) == ()


def test_draft_update_recognizes_pre_field_direct_handler_but_requires_exact_pair():
    from genshin_app.equipment.reaction_binding_update import refresh_reviewed_bindings
    from genshin_engine.special_handler_registry import resolved_handler_binding

    family = "stellar_superconduct"
    current = resolved_handler_binding(family)
    old = {
        **current,
        "registry_fingerprint": "2e282cd0e4779075734906bac1ab2886367e3c60bc9a5f90ebd9e6c00518dcdb",
        "handler_fingerprint": "9eddfd42561551e30d5f5cf2b4cd0cc9fb4eb456f0d6dd10783796d330ed96e2",
    }
    bindings = {family: old}
    draft = {
        "mechanics_model": {"special_reaction_model": {"handler_bindings": bindings}}
    }
    assert refresh_reviewed_bindings(draft)
    assert bindings[family] == current
    bindings[family] = {**old, "handler_fingerprint": "0" * 64}
    assert not refresh_reviewed_bindings(draft)
