import catalog from './catalog.json' with {type:'json'}

// Each running database has its own reviewed native input and sealed report.
// The browser and offline qualification must always look up the same pair.
const releases = new Map(Object.entries(catalog).map(([database,entry]) =>
  [database,Object.freeze({database,...entry})]))
export const sampleForDatabase = database => releases.get(database)
const fallback = sampleForDatabase('db-7.2.54-r1')
if (!fallback) throw Error('内置示例缺少首发版本记录。')
export const original = fallback

export function selectSample(runtime) {
  const active = runtime?.state==='ready' && !runtime.historyOnly && runtime.database?.status!=='history_only'
    ? runtime.database_version : null
  const pair = sampleForDatabase(active)
  return {pair:pair ?? original,canCalculate:!!pair}
}

export function checkSample(pair, source, snapshot) {
  const saved = snapshot?.calculated
  const matches = plan => {
    const members = Object.values(plan?.equipment_inputs ?? {})
    return plan?.kind==='genshin-plan' && members.length===2 &&
      members.every(row=>row?.data_version?.upstream_commit===pair.upstream) &&
      plan.effect_bindings?.length===4 && plan.effect_bindings.every(binding=>
        binding.source_refs?.length && binding.source_refs.every(ref=>ref.upstream_commit===pair.upstream) &&
        binding.source_fingerprint && binding.source_fingerprint===binding.coverage?.source_fingerprint)
  }
  if (!matches(source) || !matches(saved?.plan) || saved.plan.plan_id!==source.plan_id ||
      snapshot.kind!=='historical_calculation_snapshot' || snapshot.producer?.app_version!==pair.producer ||
      saved.completion?.task_admission!=='accepted') {
    throw Error('示例输入和历史结果的资料版本未能对齐。')
  }
}
