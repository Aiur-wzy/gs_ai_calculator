import {digest} from '../task-digest.mjs'
import {asksForCard} from '../review-intent.mjs'
import {contextReading} from '../data-summary.mjs'

// A time mentioned by the user is context for comparison, never a parsed
// contract, permission or gate. Requesting a card keeps the report window
// without restoring any authorization to optimize or edit the plan.
const finite=Number.isFinite
const seconds=value=>Number(value.toFixed(6))+' 秒'
const systems=new Map([['classic','常规'],['stellar','星烁'],['lunar','月反应'],['transformative','剧变']])

export function taskInstruction(task,windowOnly=false) {
  const turns=task?.turns??[]
  for(let i=turns.length-1;i>=0;i--){
    const turn=turns[i]
    if(i===0 && turns.length!==task.revision && turns.length>1)return
    if(windowOnly && !turn?.truncated && typeof turn?.text==='string' &&
       asksForCard(turn.text.trim()) && turn.hash===digest(turn.text))continue
    if(!/^\s*(?:请)?(?:继续(?:计算|排轴|拉表)?|接着|continue)\s*[。！.!]*\s*$/iu.test(turn?.text) || turn.truncated)return turn
  }
}

export function statedWindow(task) {
  const latest=taskInstruction(task,true)
  if(!latest || latest.truncated || typeof latest.text!=='string' ||
     latest.text.length>32768 || digest(latest.text)!==latest.hash)return
  const values=new Set()
  for(const line of latest.text.replace(/```[\s\S]*?(?:```|$)/gu,'\n').split(/\r?\n/)) {
    if(/^\s*>/.test(line))continue
    for(const s of line.split(/[。！？!?；;]/u)){
      if(!/(?:共|总时长|全程|截至|截止|总计|时限|按前|统计前|计算前)\s*\d+(?:\.\d+)?\s*(?:秒|s(?![a-z]))/iu.test(s))continue
      if(/[“”「」『』"`]|示例|参考|例如|假如|如果|不要|不再|不按|取消|原先|原来|上次|旧轴|每轮共|每轮总|单轮|不超过|至少|最多|[~～]/u.test(s))return
      const durations=[...s.matchAll(/(?<![\d.])(\d+(?:\.\d+)?)\s*(?:秒|s(?![a-z]))/giu)]
      if(!durations.length)return
      for(const [,n] of durations){
        if(!finite(Number(n)) || Number(n)<=0 || Number(n)>86400 || n.includes('.') && n.split('.')[1].length>6)return
        values.add(Number(n))
      }
    }
  }
  if(values.size===1)return [...values][0]
}

// A real source reference points at something worth reading. Never infer
// equivalence from title matching, or copy arbitrary source text to flow.
export function firstReference(rules) {
  if(!['added','input'].includes(rules?.scope) || !Array.isArray(rules.actors))return
  for(const actor of rules.actors){
    if(!Array.isArray(actor?.unlocked) || !Number.isSafeInteger(actor.rank) ||
       !Number.isSafeInteger(actor.character_id) || actor.character_id<1)continue
    for(const c of actor.unlocked){
      const pair=c?.compare
      if(pair?.basis==='reference' && typeof pair.base==='string' && pair.base &&
         typeof pair.change==='string' && pair.change && Number.isSafeInteger(pair.base_id) && pair.base_id>0 &&
         Number.isInteger(c.rank) && c.rank>0 && c.rank<=actor.rank)
        return {character_id:actor.character_id,rank:c.rank,base_id:pair.base_id}
    }
  }
}

// Use one prompt on the tool reply where the relevant source is actually
// visible. No new queries, assertions about game mechanics or persisted steps.
export function readingPrompt(name,args,result,primary,showZones=false) {
  const flow=result.flow
  if(flow?.executionState!=='active' || !['intake','draft','review'].includes(flow.phase) ||
     args.preview || primary?.submitted || primary?.draftHandoff || primary?.handoff==='returned')return
  if(showZones && name==='gs_query_data' && args.view==='context_summary'){
    const reading=contextReading(result)
    if(reading)return reading
  }
  if(name==='gs_query_data' && Array.isArray(result.rule_sources?.items) && result.rule_sources.items.length){
    if(args.view==='qualification')return '按 rule_sources 原文分开核对谁能触发、谁获得哪些额外收益，分别在输入或计算中找依据。'
    if(args.view==='context_summary')return '从本页原文选影响主伤的效果，确认由谁触发、给谁、何时生效，以及面板或倍率是否已包含。'
  }
  if(!primary || primary.document!==(args.document??null))return
  if(name==='gs_candidate' && ['fill','edit','import','patch','author','assist'].includes(args.action) &&
     primary.revision===result.revision && primary.sha===result.input_sha256 &&
     result.damage_entry?.scope==='new_formula_routes')
    return '先看 damage_entry。确认公式和默认值是否符合约定。动态直伤示例见 guide 的 reactions 页，避免同笔手填和自动生成。'
  if(['gs_calculate','gs_run'].includes(name) && flow.calculation==='current' && primary.run &&
     primary.run===result.core_review?.run_id && !flow.missing?.length) {
    const {damage,energy}=result.core_review
    if(showZones && !result.core_review.partial && (result.core_review.document??null)===primary.document &&
       damage?.read?.view==='damage_explanations' && damage.read.limit===1 &&
       typeof damage.read.filters?.event_id==='string' && damage.read.filters.event_id.length){
      const observation=zoneReading(damage)
      if(observation)return observation+'用 core_review.damage.read 对读一击，分清适用条件和已折入的数值。'+
        (energy?'另核实决定起手的能量到账。':'')+flow.next
    }
    const checks=[]
    if(damage)checks.push('对照主伤实际乘区和输入，核实默认值及已折入的增益')
    if(energy)checks.push('区分手填回能与产球到账，核实决定起手的收入依据')
    if(checks.length)return '先看 core_review。'+checks.join('。')+'。允许约定假设。'+flow.next
  }
  if(name==='gs_candidate' && ['arrange','preflight'].includes(args.action) &&
     primary.revision===result.revision && firstReference(result.selected_rules))
    return '本次配装有已解锁命座引用基础条款。对读 selected_rules 中的 compare，分清新增、替换和仍保留的条件。'
  const hit=result.effect_evidence
  if(name!=='gs_review_result' || flow.calculation!=='current' || hit?.scope!=='one_saved_example' ||
     hit.origin!=='engine_formula' || !primary.run || primary.run!==args.run_id || hit.run_id!==primary.run)return
  if(hit.condition)return '用该击 condition 核对实际采样与采用值。相同效果若经属性传递，避免在公式中再加一次。'
  if(hit.context)return '该击 context 是同刻状态。核对效果的实际取样时点，区分快照与命中，勿据此推断全程。'
  if(hit.read)return '用 effect_evidence.read 查看该击如何计入效果。单击只说明本次取值，结论按实际证据范围写。'
}

// mainDamage has already discarded partial ranges. Still check the retained
// pairs against this exact explained sample before describing a whole group.
function zoneReading(d) {
  if(!systems.has(d.system) || !Number.isSafeInteger(d.rows) || d.rows<1 ||
     !finite(d.sample?.expected) || d.sample.expected<=0 || !finite(d.sample.t))return
  const values=[],samples=[]
  for(const [key,label] of [['base_bonus','基础加成'],['elevate','擢升'],['base_mult','基础倍率'],
    ['big_mult','独立倍率'],['system_factor','体系系数'],['resistance','抗性区']]){
    const value=d.sample.zones?.[key],r=d.ranges?.[key]
    if(!finite(value))continue
    samples.push(label+'为 '+value)
    if(!Array.isArray(r) || r.length!==2 || !r.every(finite) || value<r[0] || value>r[1])continue
    values.push(label+(r[0]===r[1]?'均为 '+r[0]:'为 '+r[0]+' 至 '+r[1]))
    if(values.length===2)break
  }
  if(values.length)return '本次实算中，'+systems.get(d.system)+'伤害共 '+d.rows+' 行，'+values.join('，')+'。'
  if(samples.length)return '本次实算的这笔'+systems.get(d.system)+'伤害，'+samples[0]+'。其余记录未核实。'
}

function leadingSystem(x) {
  if(!finite(x.total_damage) || x.total_damage<=0 || !x.by_system || typeof x.by_system!=='object')return
  const rows=Object.entries(x.by_system)
  if(!rows.length || rows.some(([k,v])=>!systems.has(k)||!finite(v)||v<0))return
  const sum=rows.reduce((a,[,v])=>a+v,0)
  if(!finite(sum)||Math.abs(sum-x.total_damage)>1e-8*x.total_damage)return
  const [top,second]=rows.sort((a,b)=>b[1]-a[1])
  if(second && top[1]===second[1])return
  return systems.get(top[0])+'占实算伤害 '+Number((100*(top[1]/sum)).toFixed(1))+'%'
}

// Worker hit amounts already include counts and weights. An endpoint and
// samples describe the reporting scope, never whether the rotation is optimal.
export function outcome(snapshot,fingerprint) {
  const x=snapshot.execution,focus=snapshot.review_focus
  const rows=[]
  if(finite(x.report_end) && x.report_end>=0) {
    const end=x.report_end
    const samples=focus?.run_id && focus.run_id===snapshot.run?.run_id?focus.samples:null
    const last=samples?.last_included?.t,after=samples?.first_after?.t
    rows.push('报告截止 '+seconds(end))
    if(finite(last) && last>=0 && last<=end)rows.push('最后计入 '+seconds(last))
    if(finite(after) && after>end)rows.push('窗外首击 '+seconds(after))
  }
  const system=leadingSystem(x)
  if(system)rows.push(system)
  const scope=x.validation_scope?.energy_scope
  if(scope?.complete_supplied_window===true && scope.supplied_window==='passed'){
    rows.push(scope.sustainable_loop==='unproven'?'所填时段能量通过，持续循环未证实':'所填时段能量通过')
  }
  const basis=snapshot.task_review?.report_basis
  if(fingerprint && basis?.result_fingerprint===fingerprint && basis.binding==='bound' &&
     basis.calculation_currency==='current'){
    if(Array.isArray(basis.not_completed) && basis.not_completed.length)rows.push('本稿列有未完成项')
    if(Array.isArray(basis.approximations) && basis.approximations.length)rows.push('本稿列有近似项')
  }
  return rows.join('，')
}

// A declared shortfall is not an executed shortfall. Do not join on a nearby
// hit, a different spend or a single visible sample of a truncated history.
export function spentBalance(pre,energy) {
  const gap=pre?.gap
  if(!gap || !pre.actor || gap.cycle>0 || !finite(gap.t) || !finite(gap.required) || gap.required<=0 ||
     !Array.isArray(energy?.bursts) || energy.bursts_truncated!==false)return
  const matches=energy.bursts.filter(q=>q?.character===pre.actor && finite(q.t) &&
    Number(q.t.toFixed(6))===gap.t && q.source_cycle===0 && q.required===gap.required &&
    (!gap.action || q.action_id===gap.action))
  if(matches.length!==1)return
  const q=matches[0]
  if(q.status==='passed' && q.balance_sample==='action_start' && finite(q.before) &&
     q.before>=q.required && q.deficit===0)return Number(q.before.toFixed(6))
}
