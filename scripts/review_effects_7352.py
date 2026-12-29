"""One audited transition of the C0 icy-quill skill, excluding the passive bonus.

Only the Enhanced modifier of the separate passive changed to the Liyue
writer. The selected skill retains its original duration, coefficient and
capacity writers. Do not generalise this to other snapshots or passives.
"""
BASE = "4919a2dd6159828a24b9b9f82e60eac1fee29245"
TARGET = "c8358b0778556b0b2fa4797281b9f9142d673ea1"
QUILL_GRAPHS = {
    0: ("894683bfe3aa9d1ded7efb3986e286f0d2d3c17ca10ff86b236fad1451030884",
        "0d7b879a415771fa5123cb672ada7d0f2eab4305bfc757bf1796a3294a442d6f"),
    1: ("beab5dc4865a4157f6ed42b7249ef24ec032b8ce4fabc83195d212e570043ef9",
        "696ac0e94aaa4e4f0e4b8909e44fe417228014352172ccc0100bfe7739afea75"),
}


def check_quill_transition(old, new, index, before, after):
    if (old["upstream_commit"], new["upstream_commit"]) != (BASE, TARGET):
        return False
    if (index not in QUILL_GRAPHS or (before[4], after[4]) != QUILL_GRAPHS[index]
            or before[2] != after[2] or {"scope": "other_passive_benefit", "status": "not_compiled"} not in after[2]):
        raise ValueError("冰翎的完整来源或独立天赋边界与 7.3.52 复核记录不同")
    return True
