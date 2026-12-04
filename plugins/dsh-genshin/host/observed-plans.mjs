import {NativePlanFile} from './plan-file.mjs'

// Use the exact DSH filesystem target and observed version from this Agent.
// A model-supplied string is a lookup key, never a path for host filesystem I/O.
export function observedPlans(ctx) {
  let source
  ctx.inject(['fs'], child => {
    const byAgent = new WeakMap()
    child.on('fs/observed', (target, observation, exec) => {
      if (!exec?.agent) return
      const path = child.fs.processPath(target)
      if (!path.toLowerCase().endsWith('.json')) return
      let recent = byAgent.get(exec.agent)
      if (!recent) byAgent.set(exec.agent, recent = new Map())
      recent.delete(path)
      if (observation.kind === 'present') {
        recent.set(path, { target, version: observation.version })
        if (recent.size > 32) recent.delete(recent.keys().next().value)
      }
    })
    const active = { byAgent, fs:child.fs }
    source = active
    child.effect(() => () => { if (source === active) source = undefined })
  })
  return {
    async read(path, exec) {
      if (!source) throw new Error('candidate_file_import_unavailable：此宿主未提供文件读取，使用 edit 提交原生方案。')
      const { byAgent, fs } = source
      const row = byAgent.get(exec.agent)?.get(path)
      if (!row) throw new Error('candidate_file_not_observed：请在本会话用 DSH 的 read 读文件第一行，再传回它给出的完整路径。')
      const check = async () => {
        const stat = await fs.stat(row.target, exec.signal)
        if (stat?.type !== 'file' || stat.version !== row.version) {
          throw new Error('candidate_file_changed：文件已变动，请重新 read 后导入。')
        }
        if (stat.size > 8 * 1024 * 1024) throw new Error('input_too_large：原生输入文件上限为 8 MiB。')
      }
      await check()
      if(typeof fs.readBytes!=='function') throw new Error('candidate_file_import_unavailable：此版本 DSH 无法逐字节读取方案。请更新 DSH 后重试。')
      const bytes = await fs.readBytes(row.target,exec.signal,8*1024*1024)
      await check()
      try {
        return new NativePlanFile(bytes)
      } catch (error) {
        if(error.code==='invalid_plan') throw new Error('candidate_file_wrong_kind：请选择 kind 为 genshin-plan 的原生输入。')
        if(error.code==='unsupported_plan_number') throw new Error('candidate_numeric_precision：'+error.message)
        if(error instanceof SyntaxError || error.code==='invalid_plan_encoding') throw new Error('candidate_file_invalid_json：请提供 UTF-8 编码的原生方案 JSON。')
        throw error
      }
    },
  }
}

