"""Keep the App's scenario reminder without baking a starting value into it."""

_LEGACY_ENEMY = "敌人默认90级、默认10%抗性仅为待核实场景占位，Agent须在交接说明中明确最终采用条件。"
_ENEMY = "敌人等级与抗性以当前计算输入 manual_template.enemy 为准。未经核实的数值仅作占位，交接时请注明实际条件和依据。"


def refresh_enemy_note(plan, *, before=None):
    """Update a detached handoff only at creation or on an explicit enemy edit.

    Do not infer ownership from mentions of a level, a resistance or a phrase
    inside a longer note. No migration on read, restore or submit.
    """
    if plan.get("kind") != "genshin-plan":
        return False
    handoff = plan.get("extensions", {}).get("whiteboard_handoff")
    if not isinstance(handoff, dict) or not isinstance(handoff.get("board"), dict):
        return False
    template = plan["manual_template"]
    notes = template.get("meta", {}).get("assumptions")
    if not isinstance(notes, list) or _LEGACY_ENEMY not in notes:
        return False
    if before is not None:
        previous = before.get("manual_template", {})
        previous_notes = previous.get("meta", {}).get("assumptions", [])
        if previous.get("enemy") == template.get("enemy") or _LEGACY_ENEMY not in previous_notes:
            return False
    notes[notes.index(_LEGACY_ENEMY)] = _ENEMY
    return True


def refresh_session_enemy_note(session, *, before=None):
    """Finish the pending edit without a second native write or board projection."""
    if not refresh_enemy_note(session.candidate, before=before):
        return False
    from genshin_app.agent_chat.provisional_authority import (
        invalidate_after_candidate_change,
    )
    if before is None:
        # Only whiteboard preparation creates a new baseline. A later edit
        # must retain the actual former assumptions for comparison.
        refresh_enemy_note(session.baseline)
    invalidate_after_candidate_change(session)
    return True
