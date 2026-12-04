// An iframe can disappear before its debounce fires. The parent outlives a
// panel switch, so finish only the local input checkpoint there. Never complete
// a file operation, confirmation, share or calculation for a detached frame.
const closing = new Map()
const warnings = new Map()

export async function beforeResume(workspace) {
  while (closing.has(workspace)) await closing.get(workspace)
  const warning = warnings.get(workspace)
  warnings.delete(workspace)
  return warning
}

export function checkpointDrain(workspace, write) {
  let last, departed = false, finish
  const departedMessage = new Promise(resolve => { finish = resolve })
  function track(id, text) {
    const reply = Promise.resolve().then(() => write(text))
    last = {id,reply}
    return reply
  }
  function depart({base,inFlight,text}) {
    if (departed) return
    departed = true
    finish((async () => {
      let expected = base
      if (inFlight != null) {
        // Advance only from the acknowledgment of this frame's exact write.
        // Never read "latest" and overwrite a concurrent editor's newer draft.
        if (last?.id !== inFlight) throw Error('checkpoint_ack_missing')
        const prior = JSON.parse(await last.reply)
        if (prior.code || !Number.isSafeInteger(prior.data?.revision)) throw Error('checkpoint_failed')
        expected = prior.data.revision
      }
      if (text == null) return
      if (!Number.isSafeInteger(expected) || expected < 0 || typeof text !== 'string') throw Error('bad_checkpoint')
      // Preserve lossless numeric fields in the shared editor's serialized input.
      const reply = JSON.parse(await write('['+expected+','+text+']'))
      if (reply.code || !Number.isSafeInteger(reply.data?.revision)) throw Error('checkpoint_failed')
    })().catch(() => {
      warnings.set(workspace,'上次关闭工作区时，最后的输入未能确认保存。请核对恢复点，保留其他窗口的修改。')
    }))
  }
  function detach(closePort) {
    // A frame that never initialized cannot send pagehide. Bound the wait
    // for a message, but always wait for a write already accepted by the host.
    const timer=setTimeout(()=>finish(last?.reply.catch(()=>{})),1000)
    const prior=closing.get(workspace)
    const done=Promise.all([prior,departedMessage]).then(()=>{
      clearTimeout(timer)
      closePort()
      if(closing.get(workspace)===done)closing.delete(workspace)
    })
    closing.set(workspace,done)
  }
  return {track,depart,detach}
}
