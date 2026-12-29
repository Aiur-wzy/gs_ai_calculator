"""The two kinds of per-hit change can overlap across a paged review."""

from copy import deepcopy

from genshin_app.dsh_plugin_worker.revision_review import compare


def hit(key, amount, *refs):
    return {
        "id": key,
        "t": 2,
        "character": "a",
        "expected": amount,
        "matched_effect_refs": [{"buff_id": buff, "effect_id": "atk"} for buff in refs],
    }


def calculation(*hits):
    return {"plan": {}, "result": {"hits": list(hits)}}


def test_each_kind_counts_a_hit_once_and_intersection_does_not_add_a_page_row():
    old = calculation(
        hit("both", 9, "p"), hit("amount", 9, "p"),
        hit("refs", 9, "p"), hit("same", 9, "p", "q"),
    )
    new = calculation(
        hit("refs", 9, "q"), hit("both", 12, "q", "r"),
        hit("amount", 12, "p"), hit("same", 9, "q", "p"),
    )
    full = compare(old, new, 0, 24)
    assert full["counts"] == {"formula_refs_changed": 2, "hit_amount_changed": 2}
    assert full["hit_amount_and_refs_changed"] == 1
    assert len(full["items"]) == 4
    for offset, row in enumerate(full["items"]):
        page = compare(old, new, offset, 1)
        assert page["items"] == [row] and page["counts"] == full["counts"]
        assert page["hit_amount_and_refs_changed"] == 1
        assert page["next_offset"] == (offset + 1 if offset < 3 else None)
    assert {
        i["event_id"]: i["amount_changed"]
        for i in full["items"] if i["kind"] == "formula_refs_changed"
    } == {"refs": False, "both": True}
    assert {
        i["event_id"]: i["expected"]
        for i in full["items"] if i["kind"] == "hit_amount_changed"
    } == {"amount": [9, 12], "both": [9, 12]}


def test_only_comparable_bindings_share_counts_including_hits_across_the_cutoff():
    old = calculation(*(hit(k, 10) for k in ("a", "b", "c", "lost", "duplicate", "duplicate")))
    new = calculation(*(hit(k, 20, "p") for k in ("a", "b", "new", "duplicate", "duplicate")))
    new["result"]["hits"][0]["character"] = "other"
    new["plan"]["rotation_model"] = {"action_hit_links": [{"action_id": "new", "hit_id": "b"}]}
    new["result"]["damage_report_audit_hits"] = [hit("c", 20, "p")]
    out = compare(old, new, 0, 24)
    assert out["counts"] == {
        "hit_binding_changed": 2, "cutoff_crossed": 1, "unpaired_hit": 2,
        "formula_refs_changed": 1, "hit_amount_changed": 1,
    }
    assert out["hit_amount_and_refs_changed"] == 1
    for row in out["items"]:
        if row["kind"] in ("formula_refs_changed", "hit_amount_changed"):
            assert row["event_id"] == "c"


def test_totals_cover_every_page_even_if_first_page_only_has_reference_changes():
    old = calculation(*(hit(str(n), n) for n in range(40)))
    new = calculation(*(hit(str(n), n + 1, "p") for n in range(40)))
    before = deepcopy((old, new))
    out = compare(old, new, 0, 24)
    assert out["next_offset"] == 24
    assert all(i["kind"] == "formula_refs_changed" for i in out["items"])
    assert out["counts"] == {"formula_refs_changed": 40, "hit_amount_changed": 40}
    assert out["hit_amount_and_refs_changed"] == 40
    assert (old, new) == before
