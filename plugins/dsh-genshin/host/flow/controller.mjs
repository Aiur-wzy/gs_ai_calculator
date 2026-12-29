import {outcome,spentBalance} from './overview.mjs'
import {coreReview} from './core-review.mjs'
import {objectiveAdvice} from './objective.mjs'
import {trialReminder} from './choices.mjs'

// A projection of verified receipts, never a second combat simulator. Only
// fixed text and numbers from this module may reach the UI/system prompt.
export const flowVersion = 1
export const phases = Object.freeze({intake:'接题',draft:'起草',run:'实算',review:'复核',deliver:'交付'})
export const executionStates = ['selected_idle','active','read_only','paused','waiting_user','unverified']
export const available = value => Number.isSafeInteger(value) && value >= 0
const finite = Number.isFinite
const time = t => Number(t.toFixed(6))
const stamp = t => time(t)+' 秒'
const id = x => typeof x==='string' && x.length>0 && x.length<=128
export const validHash = x => typeof x==='string' && /^[a-f0-9]{64}$/.test(x)
export const same = (p,v) => !!p && validHash(p.sha) && v?.revision===p.revision && v.input_sha256===p.sha
export const currentRun = (p,r) => !!p?.run && p.run===r?.run_id &&
  r.input_revision===p.revision && r.input_sha256===p.sha && r.state==='settled' &&
  r.can_accept===true && r.calculation_status==='complete' && r.calculation_currency==='current'

export function preflightFacts(data) {
  const checks=data?.preflight?.preflight?.checks ?? data?.preflight?.checks
  const status = k => ['failed','passed','skipped','unproven','partial','not_applicable','not_checked'].includes(checks?.[k]?.status)
    ?checks[k].status:'unknown'
  const timing=status('action_timing'),energy=status('declared_energy')
  const near=data.energy_review?.declared_spend_timing?.nearest?.find(x=>id(x.character) && finite(x.seconds_to_spend))
  const first=[data.shortfall_window,checks?.declared_energy?.first_issue,data.pending_energy_gap?.first_shortfall]
    .find(f=>f && finite(f.deficit) && f.deficit>0)
  const actor=first?first.character:near?.character
  const issue=checks?.declared_energy?.first_issue
  const action=first?.action_id??(first===data.shortfall_window && id(first?.failure_id) &&
    first.failure_id===issue?.event_id && issue.character===actor && issue.t===first.t &&
    issue.cycle===first.cycle && issue.deficit===first.deficit?issue.action_id:undefined)
  const gap=first && {deficit:time(first.deficit),provisional:first===data.pending_energy_gap?.first_shortfall,
    ...(available(first.cycle)?{cycle:first.cycle}:{}),
    ...Object.fromEntries(['before','required','t'].filter(k=>finite(first[k])).map(k=>[k,time(first[k])])),
    ...(id(action)?{action}:{})}
  const inv=data.effect_inventory
  const bindings=inv?.basis==='current_input_and_composition' && inv.acceptance_effect==='none' &&
    available(inv.pending_bindings) && inv.pending_bindings>0?inv.pending_bindings:0
  return {timing,energy,...(bindings?{bindings}:{}),...(id(actor)?{actor}:{}),
    ...(gap?{gap}:near?{lead:time(near.seconds_to_spend)}:{})}
}

export function draftPriority(pre) {
  if(pre?.timing==='failed')return '预检发现动作冲突。先查 action_timing 的首个问题，再复核关联命中和资源。'
  if(pre?.gap && !pre.gap.provisional)
    return '先查 preflightGap 对应的扣能。预检有 shortfall_window 时核对产球、到账、前台和溢出。结合来源条件调整后复算。'
  if(pre?.bindings)
    return '先核对 effect_inventory 中的 '+pre.bindings+' 项待定绑定。'+
      (pre.gap?'缺口仅据未补齐效果的声明流水，补齐后再预检。':'按来源确认如何计入，再做预检。')
  if(pre?.gap?.provisional)return '先补齐待定效果再预检。当前缺口仅据声明流水。'
}

export function progressFacts(snapshot,pre,fingerprint) {
  const energy=snapshot.execution?.energy
  const groups=energy?.sources?.groups?.filter(g=>g.type==='energy_direct')??[]
  const bursts=energy?.bursts??[]
  const deficit=bursts.find(q=>finite(q.deficit)&&q.deficit>0)
  const recipients=groups.flatMap(g=>g.direct_recipients??[]).filter(id)
  const core=coreReview(snapshot.execution,snapshot.input)
  const pivotal=core?.energy?.actors.find(row=>row.type==='energy_direct' && recipients.includes(row.character))
  const actor=[deficit?.character,pre?.gap && pre.actor,pivotal?.character,pre?.actor && recipients.includes(pre.actor) && pre.actor,...recipients].find(id)
  const credits=[]
  for(const g of groups) {
    for(const row of [g.first_t,g.last_t,...(g.nearest??[]).map(v=>v.t)]) {
      if(finite(row) && id(g.action_owner))credits.push({t:time(row),owner:g.action_owner})
    }
  }
  const counts=snapshot.review_checks?.counts??{}
  const conflict=['declared_roll_conflicts','equipment_source_conflicts'].some(k=>counts[k]>0)
  const focus=snapshot.input?.resonance?.check
  const basis=snapshot.task_review?.report_basis
  const incomplete=!!(fingerprint && basis?.result_fingerprint===fingerprint && basis.binding==='bound' &&
    basis.calculation_currency==='current' && Array.isArray(basis.not_completed) && basis.not_completed.length)
  return {actor,core,credits:credits.slice(0,64),conflict,shortfall:deficit?.deficit,focus:!!(focus?.cryo||focus?.electro),
    total:snapshot.execution?.total_damage,incomplete,
    knownTeam:!!focus,hitCount:snapshot.execution?.hit_count,
    checkedIncome:energy?.decisive_income?.basis==='passed_action_start_single_omission',
    end:snapshot.execution?.report_end,bursts:bursts.length,overview:outcome(snapshot,fingerprint),
    balance:spentBalance(pre,energy)}
}

export function mechanismFacts(result) {
  const electric=result?.electro,ice=result?.cryo
  const details=[]
  if(available(electric?.opportunities) && !electric.partial)details.push('双雷有 '+electric.opportunities+' 次反应候选。'+
    (available(electric.linked_electro_spawns)?'各来源关联雷粒记录共 '+electric.linked_electro_spawns+
      (electric.linked_electro_spawns?' 条，可能含技能产球。':' 条。')+'另查手填和合并记录。':'')+
    '按来源查实际到账，不能据条数推算差额')
  if(available(ice?.linked_known_samples))details.push(ice.linked_known_samples?
    '双冰有 '+ice.linked_known_samples+' 条同击状态样本，按命中前状态和实际暴击率核对':
    '双冰暂无同击状态样本，无法据此判断是否挂冰')
  return details.join('。')
}

export function resourceFacts(result,actor) {
  const r=result?.resource_review
  if(!r || r.actor!==actor || !available(r.direct_credit_rows))return
  const credit=r.direct_credits?.find(c=>c.recipient===actor && finite(c.t) && finite(c.declared_amount))
  return {count:r.direct_credit_rows,more:r.next_offset!=null,
    ...(credit?{t:time(credit.t),amount:time(credit.declared_amount)}:{}),
    ...(available(r.constellation)?{rank:r.constellation}:{})}
}

export function changeFacts(data,credits=[]) {
  if(data?.status==='no_earlier_complete_in_last_32')return {baseline:false}
  if(data?.status!=='compared' || !available(data.previous?.revision) || !Array.isArray(data.items))return
  if(!data.counts || typeof data.counts!=='object' || Array.isArray(data.counts))return
  const count=k=>Object.hasOwn(data.counts,k)?data.counts[k]:0
  const changed=count('hit_amount_changed'),refsChanged=count('formula_refs_changed')
  const unpaired=count('unpaired_hit'),reactions=count('reaction_changed')
  if(![changed,refsChanged,unpaired,reactions].every(available))return
  // Older workers counted amount changes only when the references matched.
  // The intersection is computed across all pages by newer workers.
  const bothChanged=data.hit_amount_and_refs_changed
  if(bothChanged!==undefined && (!available(bothChanged) || bothChanged>Math.min(changed,refsChanged)))return
  const removed=data.items.filter(x=>x.kind==='reaction_changed' && !x.current && finite(x.previous?.t))
  const at=removed.find(x=>credits.some(c=>c.t===time(x.previous.t) && c.owner===x.previous.trigger_owner))
  const first=removed[0]?.previous??data.items.find(x=>finite(x.current?.t))?.current
  return {baseline:true,previous:data.previous.revision,changed,refsChanged,
    ...(bothChanged!==undefined?{bothChanged}:{}),unpaired,reactions,more:data.next_offset!=null,
    ...(at?{coincident:time(at.previous.t)}:finite(first?.t)?{sample:time(first.t)}:{})}
}

function preflightNote(pre) {
  if(!pre)return
  const g=pre.gap
  if(g)return (g.provisional?'待补效果的声明账本':'输入预检')+
    (finite(g.t)?'在 '+stamp(g.t):'')+
    (finite(g.before)&&finite(g.required)?'扣能前有 '+g.before+'，需要 '+g.required+'，':'')+'缺 '+g.deficit+' 点能量'
  const items=[['动作',pre.timing],['声明能量',pre.energy]]
    .filter(([,s])=>!['passed','not_applicable'].includes(s))
    .map(([label,s])=>label+(s==='failed'?'预检未通过':'预检未核实'))
  if(items.length)return items.join('，')
}
function reviewFacts(record) {
  const {progress:p,resource:r,changes:d,mechanics,pre}=record
  const notes=[]
  if(finite(p?.shortfall))notes.push('实算有爆发能量缺口 '+time(p.shortfall))
  if(p?.conflict)notes.push('配装或来源与声明有差异，请核对是否为约定的理论输入')
  const preNote=preflightNote(pre)
  if(preNote)notes.push(preNote+(finite(p?.balance)?
    '。实算同次扣能前有 '+p.balance+'，已通过。区分声明与实际到账，核对差额来源':
    '。请对照实算记录，分开判断'))
  if(d?.baseline) {
    const amounts=!d.refsChanged?d.changed+' 条命中数值改变':
      available(d.bothChanged)?d.changed+' 条命中数值改变，'+d.refsChanged+' 条命中公式引用改变，二者重合 '+d.bothChanged+' 条':
      d.refsChanged+' 条命中公式引用改变，'+(d.changed?'另有 '+d.changed+' 条引用未变但数值改变，':'')+'数值变化总数未知'
    notes.push('对照第 '+d.previous+' 稿，'+d.unpaired+' 条未配对命中，'+amounts+'，'+d.reactions+' 项反应变化'+(d.more?'，明细有后页':''))
    if(finite(d.coincident))notes.push(stamp(d.coincident)+'的反应已消失，同一角色同刻仍有直接回能，需查触发依据')
    else if(finite(d.sample))notes.push('可从 '+stamp(d.sample)+'附近检查相关事件')
  }
  const key=p?.core?.energy?.actors.find(x=>x.character===p.actor && x.type==='energy_direct')
  if(key)notes.push(stamp(key.credit_t)+'直接回能'+(finite(key.base_amount)?'基础量 '+time(key.base_amount)+'，':'')+
    '实收 '+time(key.gain)+'。仅去掉这笔，'+stamp(key.cast_t)+'起手会差 '+time(key.deficit)+' 点'+
    (key.source==='手填假设'?'，来源为手填假设':'')+(available(r?.rank)?'，受益者为 '+r.rank+' 命':''))
  else if(!p?.checkedIncome && finite(r?.amount))notes.push(stamp(r.t)+'声明了 '+r.amount+' 点直接回能基础量'+
    (available(r.rank)?'，受益者为 '+r.rank+' 命':'')+(r.more?'，仅抽取首批记录':'')+'。请查实际提供者与解锁条件')
  if(mechanics)notes.push(mechanics)
  if(!key && finite(pre?.lead))notes.push('预检中的一笔收入距扣能 '+stamp(pre.lead))
  if(d?.baseline===false)notes.push('最近 32 稿无可比完整结果，按单稿复核')
  return notes
}

// Supplementary slices do not decide if a calculation can be sent for
// human review. Keep every unavailable check visible, including on the card.
export function essentialMissing(missing) {
  return missing.filter(label=>!['修订对照','修订对照超时','角色回能记录'].includes(label))
}

// These are short projections of existing receipts, never prerequisites. A
// native import can skip all four whiteboard stages.
function authoringHint(phase) {
  switch(phase){
    case 'board':return '先填已确定的队伍、装备和时长，动作可以稍后补。'
    case 'roster':return '按委托添加动作，核对首轮、重复段和收尾。'
    case 'rotation':return '核对动作数量与时点，排好后再转为计算输入。'
    case 'prepared':return '按动作补齐命中、收益和回能声明，先核对一组再复用。'
  }
}

function handoffHint(p) {
  switch(p?.draftHandoff??p?.handoff){
    case 'waiting_for_user':return '已送到「原神拉表 → 方案审核 → 待处理」，等待用户确认，尚未保存正式文档。'
    case 'applying':return '正在核对保存结果，先查本次审核状态，避免重复提交。'
    case 'applied':return p.draftHandoff?'已保存输入草稿，可在「方案审核 → 已保存」打开文档继续编辑。':
      '已保存到正式文档。可在「方案审核 → 已保存」打开文档或计算报告，另存文件需单独确认。'
    case 'returned':return '已退回，读取审核意见，按用户要求修改后再送审。'
    case 'expired':return '审核卡已过期。核对当前稿和用户要求，需要保存时重新送审。'
    case 'stale':return '审核内容已有变化。先查当前稿与审核状态，再决定是否重新送审。'
    case 'dismissed':return '审核卡已移除，按用户要求决定是否继续。'
    case 'abandoned':
    case 'unverified':return '暂时无法确认保存结果。先核对审核状态与最近文档，避免重复提交。'
  }
}

export function projectFlow(p,record,state,goal={},advice) {
  const busy=['queued','running','cancelling'].includes(p?.state)
  const sameHead=same(p,record?.head)
  const r=sameHead?record:null
  const uncertain=state==='unverified'
  const pending=r?.checking===true
  const valid=!uncertain && !busy && !pending && r?.verified===true && r?.run===p?.run
  const failed=p?.state==='failed'||p?.state==='cancelled'||r?.incomplete
  const phase=p?.submitted || p?.draftHandoff || p?.handoff==='applying'?'deliver':valid||pending?'review':busy?'run':p?'draft':'intake'
  const calculation=uncertain?'unknown':valid?'current':pending?'checking':busy?'running':failed?'incomplete':p?.run?'unverified':'none'
  const missing=r?.missing??[]
  const checks=uncertain?'unknown':pending?'running':!valid?'not_run':r.summaryOnly?'identity_only':
    missing.length||preflightNote(r.pre)?'partial':'executed'
  const facts=valid?reviewFacts(r):[]
  if(!valid && !uncertain && preflightNote(r?.pre))facts.push(preflightNote(r.pre))
  if(!valid && !uncertain && r?.failure)facts.push(r.failure)
  const target=finite(goal.window)?'题面提及 '+stamp(goal.window):''
  const aim=goal.aim
  const direction=goal.show!==false && aim && state==='active' && phase!=='deliver'?aim:undefined
  const preparing=phase==='draft'?authoringHint(p?.phase):undefined
  const review=handoffHint(p)
  const nextChoice=preparing?undefined:objectiveAdvice(direction,phase,p?.reviewed,goal.trial)
  // Preserve the origin instead of classifying the generated Chinese text.
  // A caller may decline a repeated suggestion without losing stage guidance.
  const optional=fallback=>{
    if(nextChoice && advice && !p?.draftHandoff)
      Object.assign(advice,{phase,suggestion:nextChoice,fallback})
    return nextChoice??fallback
  }
  const objective=direction && (direction.metric!=='default' || target || direction.margin.length || phase==='intake') &&
    [direction.label,...direction.margin].join('，')
  const alternative=valid && goal.comparison && phase==='review' && !review && trialReminder(r)
  const overview=[target,valid && r.progress?.overview,objective,alternative,
    goal.trial && phase!=='deliver' && '仅试算，暂不送审'].filter(Boolean).join('，')
  const mismatch=valid && target && finite(r.progress?.end) && Math.abs(r.progress.end-goal.window)>0.001
  const action=state==='read_only'?'当前仅做计划，拉表操作只读。':
    phase==='deliver' && !uncertain && review?review:
    state==='paused'?'本轮已停止，按真实委托继续。':
    state==='waiting_user'?'等待用户决定。':state==='selected_idle'?'已选择编排，等待执行委托。':
    uncertain?'当前稿与运行尚未核实。先用 gs_candidate summary 重新读取主稿，再决定是否复算。':
    phase==='intake'?optional('对照原题和最新修改，分清固定条件、可调项与交付范围，再建立或接手主稿。'):phase==='deliver'?'按审核回执核对保存状态。':
    review?review:
    busy?'按同一运行编号查看计算状态。':pending?'正在核查本稿，稍后查任务状态。':
    failed?'按首个失败位置修正。缺能时先核对来源、条件和到账时间。':
    !valid?draftPriority(r?.pre)??preparing??optional('按委托补齐主稿。需要全队结果时，把队友触发、收益和资源也落实到输入，改稿后复算。'):
    r.summaryOnly?'仅核对同稿，需另查实际执行。':
    missing.some(x=>x.startsWith('输入预检'))?'可单独重试 preflight，其他证据继续复用。仍不可用时说明范围，保留可修改主稿。':
    missing.some(x=>x.startsWith('适用机制'))?'本稿未取得机制记录。可按可用能力单独查证或保留候选，重复读取进度不会补齐。':
    essentialMissing(missing).length?'按未核实项核对原始输入与实算。可继续编辑，确有授权时才按受限结果送审。':
    mismatch?'对照题面确认统计区间和分母，区分模板周期、计伤截止与最后命中。':
    p.reviewed?optional(goal.trial?'按要求报告试算范围和已知限制，保留候选。':
      '按原题核对交付范围。查实偏差再改稿复算，否则说明依据和限制，按委托收尾。'):
    finite(r.changes?.coincident)?'查发生变化的反应是否影响原回能。':
    r.progress?.core?'按原题复核统计范围和交付内容。':
    !r.progress?.checkedIncome && finite(r.resource?.amount)?'按当前配装核实直接回能来源，再决定是否改稿。':
    '从主要伤害取一击核对触发、受益者与公式。按原题复核统计范围和交付内容。'
  return {phase,calculation,checks,next:p?.draftHandoff?'本次仅审核输入草稿。'+action:action,
    handoff:p?.draftHandoff??p?.handoff??(p?.submitted?'submitted':'not_requested'),
    ...(available(p?.revision)?{draftRevision:p.revision}:{}),
    ...(available(p?.previousRevision)&&!valid?{previousRevision:p.previousRevision}:{}),
    ...(r?.pre && !uncertain?{timing:r.pre.timing,energy:r.pre.energy}:{}),
    ...(valid && available(r.progress?.hitCount)?{hitCount:r.progress.hitCount}:{}),
    ...(valid && finite(r.progress?.end)?{reportEnd:r.progress.end}:{}),
    ...(overview?{overview}:{}),
    ...(facts.length?{facts:facts.slice(0,3)}:{}),
    ...(missing.length?{missing:missing.slice(0,6)}:{}),
    ...(!uncertain && r?.steps?.length?{observations:r.steps.slice(0,6)}:{})}
}

export function reviewNotes(view,partial) {
  return [(partial?'带限制交付。':'')+'编排复核范围为本稿记录，仍须判断游戏规则。',
    ...(view.overview?[view.overview]:[]),
    ...(view.facts??[]),...(view.missing?.length?['尚未核实的项目包括 '+view.missing.join('、')+'。']:[])]
}
