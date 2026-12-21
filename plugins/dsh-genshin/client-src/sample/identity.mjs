// Version selection uses the running database. A pending update, installed
// version or worker version alone cannot identify the input we may recalculate.
export const original = {database:'db-7.2.54-r1',upstream:'770b88c8baccce9ff8923f5fbc95978671342232',producer:'1.0.4'}
export const revised = {database:'db-7.3.50-r1',upstream:'4919a2dd6159828a24b9b9f82e60eac1fee29245',producer:'1.0.7'}

export function selectSample(runtime) {
  const active = runtime?.state==='ready' && !runtime.historyOnly && runtime.database?.status!=='history_only'
    ? runtime.database_version : null
  const pair = active===revised.database ? revised : original
  return {pair,canCalculate:active===pair.database}
}

export function checkSample(pair, source, snapshot) {
  const saved = snapshot?.calculated
  const matches = plan => {
    const members = Object.values(plan?.equipment_inputs ?? {})
    return plan?.kind==='genshin-plan' && members.length===2 &&
      members.every(row=>row?.data_version?.upstream_commit===pair.upstream)
  }
  if (!matches(source) || !matches(saved?.plan) || saved.plan.plan_id!==source.plan_id ||
      snapshot.kind!=='historical_calculation_snapshot' || snapshot.producer?.app_version!==pair.producer ||
      saved.completion?.task_admission!=='accepted') {
    throw Error('示例输入和历史结果的资料版本未能对齐。')
  }
}
