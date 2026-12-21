"""Plugin handoffs point to the live enemy without rewriting other notes."""
from __future__ import annotations

from genshin_app.equipment.files import fingerprint, input_view
from genshin_app.equipment.schema import new_plan
from genshin_app.whiteboard import make_handoff
from tests.test_dsh_plugin_fill import prepared_board
from tests.test_dsh_plugin_guided_input import worker as worker  # noqa: PLC0414
from tests.test_dsh_plugin_worker import bind, call

LEGACY = "敌人默认90级、默认10%抗性仅为待核实场景占位，Agent须在交接说明中明确最终采用条件。"


def imported(worker, name, plan):
    scope = bind(worker, name)
    call(worker, "candidate.edit", {"expected_revision": 0, "plan": plan}, scope=scope, op="import")
    assert call(worker, "candidate.read", scope=scope)["plan"] == plan
    return scope


def test_bound_and_direct_prepare_preserve_the_same_board_and_current_enemy_reference(worker):
    scope, receipt = prepared_board(worker)
    prepared = call(worker, "candidate.read", scope=scope)["plan"]
    board = prepared["extensions"]["whiteboard_handoff"]["board"]
    notes = prepared["manual_template"]["meta"]["assumptions"]
    assert LEGACY not in notes and any("manual_template.enemy" in row for row in notes)
    assert receipt["revision"] == 3 and prepared["revision"] == 0
    assert call(worker, "candidate.progress", scope=scope)["input_sha256"] == receipt["input_sha256"]

    direct = imported(worker, "direct-prepare", board)
    call(worker, "candidate.change", {"action": "prepare", "expected_revision": 1}, scope=direct, op="prepare")
    other = call(worker, "candidate.read", scope=direct)["plan"]
    assert other["extensions"]["whiteboard_handoff"]["board"] == board
    assert other["manual_template"]["meta"]["assumptions"] == notes
    assert other["manual_template"]["enemy"] == prepared["manual_template"]["enemy"]

    # Unmodified App handoffs, imports and restores keep their exact bytes.
    # Only an explicit edit of the target should update the generated note.
    with worker.jobs.database_read_scope():
        legacy = make_handoff(board, worker.database)
    before = legacy["manual_template"]["meta"]["assumptions"]
    assert before[1] == LEGACY
    before[:] = ["自定假设", *before, "引用原说明：" + LEGACY, "对照情景为敌人默认90级。"]
    current = legacy["manual_template"]["enemy"]
    for method in ("fill", "patch", "assist"):
        target = {"level": current["level"], "resistance": {"default": 0.28}}
        editing = imported(worker, "legacy-" + method, legacy)
        if method == "fill":
            params = {"expected_revision": 1, "request": {
                "source": "假设仅改抗性", "expected_enemy": current, "enemy": target}}
            tool = "candidate.fill"
        else:
            edits = [{"op": "replace", "path": "/manual_template/enemy", "value": target}]
            if method == "patch":
                params = {"action": "patch", "expected_revision": 1, "request": {"operations": edits}}
                tool = "candidate.change"
            else:
                params = {"expected_revision": 1, "request": {"name": "gs_patch_candidate", "arguments": {
                    "operations": edits, "reason": "假设仅改抗性"}}}
                tool = "candidate.assist"
        preview = call(worker, tool, {**params, "preview": True}, scope=editing, op="preview")
        assert not preview["writes"] and call(worker, "candidate.read", scope=editing)["plan"] == legacy
        changed = call(worker, tool, params, scope=editing, op="change")
        saved = call(worker, "candidate.read", scope=editing)["plan"]
        result = saved["manual_template"]
        assert result["enemy"] == target and changed["revision"] == 2
        assert result["meta"]["assumptions"] == [*before[:2], notes[1], *before[3:]]
        if method == "assist":
            receipt = changed["operation"]["data"]
            assert receipt["input_fingerprint"] == receipt["current_input"]["input_fingerprint"] == fingerprint(input_view(saved))
            assert call(worker, "candidate.progress", scope=editing)["input_sha256"] == changed["input_sha256"]
        call(worker, "candidate.change", {"action": "restore", "expected_revision": 2,
             "request": {"revision": 1}}, scope=editing, op="restore")
        assert call(worker, "candidate.read", scope=editing)["plan"] == legacy


def test_native_user_note_even_with_the_same_text_is_not_a_board_placeholder(worker):
    plan = new_plan()
    plan["manual_template"]["meta"]["assumptions"] = [LEGACY]
    scope = imported(worker, "native-note", plan)
    call(worker, "candidate.change", {"action": "patch", "expected_revision": 1, "request": {"operations": [
        {"op": "replace", "path": "/manual_template/enemy/level", "value": 77}]}}, scope=scope, op="change")
    changed = call(worker, "candidate.read", scope=scope)["plan"]["manual_template"]
    assert changed["enemy"]["level"] == 77 and changed["meta"]["assumptions"] == [LEGACY]
