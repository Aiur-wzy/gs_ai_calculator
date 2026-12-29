// Only respond to a click on a specific review. Never create a replacement
// conversation, send its feedback, or fall back to the user's active chat.
export function isSourceSessionId(id) {
  return typeof id==='string' && !!id.trim() &&
    !/^(?:document:|desktop-editor:|genshin-desktop-calculation:)/.test(id)
}
export function canOpenSourceSession(services,id) {
  if(!services || !isSourceSessionId(id))return false
  try {
    const {sessions,workspaces}=services
    const chats=sessions.list.getSnapshot(), spaces=workspaces.list.getSnapshot()
    const record=chats.byId[id]
    return chats.phase==='ready'&&spaces.phase==='ready'&&chats.ids.includes(id)&&record?.id===id&&
      !['side','subagent'].includes(record.origin)&&!spaces.archivedSessionIds.includes(id)
  } catch { return false }
}
export function openSourceSession(services,id) {
  if(!canOpenSourceSession(services,id))return false
  try {
    const {sessions,uiWorkspace,layout}=services
    uiWorkspace.openSession(id)
    return layout.panelInfo.getSnapshot().activePanelId===null &&
      (sessions.retainInfo(id).getSnapshot().retainedBy.mainView??0)>0
  } catch { return false }
}
