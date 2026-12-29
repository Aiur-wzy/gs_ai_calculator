// Strictly local presentation of changes already inspected by the worker.
// A declaration never certifies a trigger or changes comparison eligibility.
import {validHash} from './controller.mjs'
import {digest} from '../task-digest.mjs'

const object=x=>x!==null && typeof x==='object' && !Array.isArray(x)
const only=(x,keys)=>object(x) && Object.keys(x).every(k=>keys.includes(k))
const count=x=>Number.isSafeInteger(x) && x>=0
const positive=x=>count(x) && x>0
const numeric=x=>Number.isFinite(x) && x>=0 && x<2**53
const id=x=>typeof x==='string' && x.length>0 && x.length<=512 && Array.from(x).length<=256 &&
  !/[\p{C}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u.test(x)
const sampleKinds=['action','prototype','buff','rule']
const resourceKinds=['energy_spawn','energy_credit','energy_direct','energy_spend']

export function validImpactQuery(q,revision) {
  return positive(revision) && only(q,['view','topic','offset','limit','run_id','anchor']) &&
    q.view==='evidence' && q.topic==='impact' && (!Object.hasOwn(q,'run_id') || id(q.run_id)) &&
    (!Object.hasOwn(q,'limit') || positive(q.limit) && q.limit<=8) &&
    (!Object.hasOwn(q,'offset') || count(q.offset)) &&
    (q.offset>0?validHash(q.anchor):!Object.hasOwn(q,'anchor'))
}

function previous(p,revision,run) {
  return only(p,run?['revision','input_sha256','run_id','artifact_sha256']:['revision','input_sha256']) &&
    validHash(p.input_sha256) && positive(p.revision) &&
    (run?p.revision<revision && id(p.run_id) && p.run_id!==run && validHash(p.artifact_sha256):
      p.revision===revision-1)
}

function income(f,rechecked=false) {
  return only(f,['character','weapon_id','mode','action_id','event_id','credit_id','count','credit_count',
    'quantity','before','after']) && id(f.character) && positive(f.weapon_id) &&
    ['average','unspecified'].includes(f.mode) && id(f.action_id) && id(f.event_id) && id(f.credit_id) &&
    positive(f.count) && positive(f.credit_count) && f.credit_count>=f.count &&
    numeric(f.quantity) && f.quantity>0 && numeric(f.after) &&
    (rechecked?!('before' in f) && f.mode==='average' && f.count===f.credit_count && f.count<=32:
      numeric(f.before) && Math.min(f.before,f.after)<1 && f.before!==f.after)
}

const locatorKeys=['v','actor','weapon_id','basis_revision','basis_sha256','dependency_sha256','members_sha256','sample_event']
export function validLocator(ref) {
  return only(ref,locatorKeys) && ref.v===1 && id(ref.actor) && id(ref.sample_event) && positive(ref.weapon_id) &&
    positive(ref.basis_revision) && validHash(ref.basis_sha256) && validHash(ref.dependency_sha256) &&
    validHash(ref.members_sha256)
}

// Only the private capture may use these digests. Never put the locator
// into a hint, a page, a model-visible read or a historical comparison.
export function unpackIncome(row,requested,review) {
  const {income:ref,...rest}=row.facts
  let facts=rest
  if(row.run_id && row.reason==='income_dependency'){
    const {prior_sha256,...detail}=rest
    const prior=review?.previous
    if(!only(detail,['action_id','credit_id','mode','quantity','count','credit_count','before','after']) ||
       review?.view!=='revision_review' || review.status!=='compared' || !previous(prior,row.revision,row.run_id) ||
       prior_sha256!==digest([prior.revision,prior.input_sha256,prior.run_id,prior.artifact_sha256]))return
    facts={...detail,character:ref.actor,weapon_id:ref.weapon_id,event_id:ref.sample_event,previous:prior}
  }
  if(row.state!=='check' || !validLocator(ref) || facts.character!==ref.actor ||
      facts.weapon_id!==ref.weapon_id || facts.event_id!==ref.sample_event ||
      facts.mode!=='average' || facts.count!==facts.credit_count || facts.count>32)return
  if(row.reason==='income_recheck'){
    if(!validLocator(requested?.income) || locatorKeys.some(k=>requested.income[k]!==ref[k]) ||
       !count(row.task_revision) || row.revision<=ref.basis_revision || !income(facts,true))return
  }else{
    const {previous:prior,...detail}=facts
    if(row.reason!=='income_dependency' || requested?.locate_income!==true || row.revision!==ref.basis_revision ||
       row.input_sha256!==ref.basis_sha256 || !previous(prior,row.revision,row.run_id) || !income(detail))return
  }
  return {row:{...row,facts},ref:Object.freeze({...ref})}
}

function selection(f,hasPrior,state) {
  if(!object(f) || !id(f.character) || !id(f.source_id) || !id(f.event_id))return false
  const tags=['source_type','source_id','character','event_id','effect_id']
  const detail=['count','hit_index','expected','t','amount']
  const prior=['previous_hit_index','previous_expected']
  if(Object.hasOwn(f,'effect_id') && (!['rule','buff'].includes(f.source_type) || !id(f.effect_id)))return false
  const observed=state==='observed' && positive(f.count) && count(f.hit_index) && numeric(f.expected) &&
    numeric(f.t) && numeric(f.amount) && f.amount>=f.expected
  if(f.source_type==='default_layers')
    return observed && only(f,[...tags,...detail]) && f.source_id===f.character
  if(!hasPrior || !sampleKinds.includes(f.source_type) || !count(f.previous_count))return false
  if(state==='unknown')return only(f,[...tags,...prior,'previous_count']) &&
    positive(f.previous_count) && count(f.previous_hit_index) && numeric(f.previous_expected)
  return observed && only(f,[...tags,...detail,...prior,'previous_count','paired','previous_amount','changed']) &&
    numeric(f.previous_amount) && count(f.paired) && f.paired<=Math.min(f.count,f.previous_count) &&
    count(f.changed) && f.changed<=f.paired &&
    (!Object.hasOwn(f,'previous_hit_index') && !Object.hasOwn(f,'previous_expected') ||
      f.paired>0 && count(f.previous_hit_index) && numeric(f.previous_expected) &&
      f.previous_expected<=f.previous_amount && (f.changed>0 || f.previous_expected===f.expected))
}

function declaration(f) {
  const keys=['source_type','source_id']
  if(!id(f.source_id))return false
  if(['panel','rotation','action'].includes(f.source_type)){
    if(!id(f.character) || !numeric(f.before) || !numeric(f.after) || f.before===f.after)return false
    const panel=[...keys,'field','before','after','character']
    if(f.source_type==='rotation')return only(f,panel) && f.source_id===f.character && f.field==='energy_recharge'
    return f.source_type==='panel'?only(f,panel) && f.source_id===f.character &&
      ['crit_rate','crit_dmg','energy_recharge'].includes(f.field):
      only(f,[...panel,'count']) && f.field==='start' && count(f.count)
  }
  if(f.source_type==='prototype')return only(f,[...keys,'count','character']) && count(f.count) && id(f.character)
  if(['buff','rule'].includes(f.source_type))return only(f,[...keys,'effect_id']) &&
    (!Object.hasOwn(f,'effect_id') || id(f.effect_id))
  return f.source_type==='energy_spawn'?only(f,[...keys,'count']) && count(f.count):
    resourceKinds.includes(f.source_type) && only(f,keys)
}

function receipt(f) {
  return only(f,['event_id','character','log_index','t','gain','overflow','after_same_tick_start',
    'spawn_id','spawn_t','on_field','next_action_id','next_action_t']) &&
    id(f.event_id) && id(f.character) && count(f.log_index) && numeric(f.t) &&
    numeric(f.gain) && numeric(f.overflow) && typeof f.after_same_tick_start==='boolean' &&
    (f.on_field===undefined || typeof f.on_field==='boolean') &&
    (f.spawn_id===undefined && f.spawn_t===undefined || id(f.spawn_id) && numeric(f.spawn_t) && f.spawn_t<=f.t) &&
    (f.next_action_id===undefined && f.next_action_t===undefined ||
      id(f.next_action_id) && numeric(f.next_action_t) && f.next_action_t>=f.t)
}

export function validImpactPage(args,r) {
  const d=r?.result?.data,run=args.request?.run_id
  if(!validImpactQuery(args.request,args.expected_revision) || !object(d) || d.topic!=='impact' ||
      d.view!=='evidence' || r.run_id!==run || r.revision!==args.expected_revision ||
      d.basis!==(run?'saved_calculation':'current_input') || d.acceptance_effect!=='none' ||
      !count(d.checked) || !Array.isArray(d.items) || d.items.length>(args.request.limit??4) ||
      (d.previous!==undefined && !previous(d.previous,r.revision,run)) ||
      (d.unverified_hits!==undefined && (!run || !positive(d.unverified_hits))))return false
  return d.items.every(row=>{
    if(!only(row,['kind','state','facts']) || row.kind!=='impact' || !object(row.facts))return false
    const {reason,...f}=row.facts
    if(reason==='effect_sample')return !!run && selection(f,!!d.previous,row.state)
    if(reason==='credit_timing')return !!run && !!d.previous && row.state==='observed' && receipt(f)
    return row.state==='declared' && !!d.previous &&
      (reason==='income_dependency'?income(f):reason==='source_changed' && declaration(f))
  })
}

function diagnostic(t,run) {
  return {tool:'gs_candidate',args:{action:'diagnostics',expected_revision:t.revision,
    ...(t.document!=null?{document:t.document}:{}),
    request:{view:'evidence',topic:'impact',...(run?{run_id:run}:{}),limit:4}}}
}

const percentage=n=>Number((n*100).toFixed(5))+'%'

function recovery(ctx,target) {
  const r=ctx.result,d=r?.result?.data
  if(ctx.name!=='gs_candidate' || r?.revision!==target.revision || r.input_sha256!==target.input_sha256 ||
    (ctx.args.expected_revision!==undefined && ctx.args.expected_revision!==target.revision))return
  if(ctx.args.action==='preflight'){
    const block=r.preflight?.preflight?.checks?.declared_energy
    const issue=block?.first_issue, sample=issue?.first_missing_input
    if(block?.status!=='not_checked' || issue?.code!=='missing_input' || !positive(issue.missing_inputs_total) ||
       !['dependency_stale','attribute_scope_unreviewed','attribute_source_stale'].includes(sample?.code) ||
       !id(sample.path))return
    const facts={reason:'review_required',first:sample.code,path:sample.path,total:issue.missing_inputs_total}
    const read={tool:'gs_candidate',args:{action:'compose',expected_revision:target.revision,
      ...(target.document!=null?{document:target.document}:{})}}
    return {kind:'impact',state:'check',facts,read,
      summary:'组合依据需要重新核对。先查本稿的缺项和组件来源，处理后重新组合。缺项数不能说明伤害变化。'}
  }
  if(ctx.args.action!=='compose' || r?.result?.code!==0 || r.writes!==false ||
     !validHash(d?.context_fingerprint) || !Array.isArray(d.missing_inputs) ||
     !d.missing_inputs.length || d.missing_inputs.length>512)return
  const rows=d.missing_inputs
  const stale=rows.filter(row=>row?.code==='dependency_stale')
  const changed=rows.filter(row=>row?.code==='attribute_source_stale')
  const scope=rows.some(row=>row?.code==='attribute_scope_unreviewed')
  if(!stale.length && !changed.length && !scope)return
  const facts={reason:'review_required',dependencies:stale.length,attribute_sources:changed.length,
    attribute_scope:scope,context_fingerprint:d.context_fingerprint}
  const sample=stale.find(row=>id(row.binding_id) && id(row.part_id))
  if(sample)Object.assign(facts,{binding_id:sample.binding_id,part_id:sample.part_id})
  const summary=scope || changed.length?
    '属性依据需按本稿复核。先核已含组件、提供者与条件，采用后重新组合，再看尚未生效的人工依赖。':
    '人工依赖对应旧上下文。先核实际来源、受益范围与事件，再逐项确认。不能批量更新指纹。'
  return {kind:'impact',state:'check',summary,facts}
}

export function projectImpact(ctx,candidate) {
  const target=ctx.scope?.target
  if(!positive(target?.revision) || !validHash(target.input_sha256) || ctx.args?.preview)return
  if(!candidate)return recovery(ctx,target)
  const {reason,state,facts,run_id:run}=candidate
  if(candidate.revision!==target.revision || candidate.input_sha256!==target.input_sha256 || !object(facts))return
  const {previous:prior,...detail}=facts
  if(prior!==undefined && !previous(prior,target.revision,run))return
  if(run!==undefined && (!id(run) || !validHash(candidate.artifact_sha256) || !validHash(candidate.result_fingerprint)))return
  if(reason==='income_recheck'){
    if(!ctx.study?.followup || !ctx.capture?.confirmedIncome || target.role!=='primary' ||
       state!=='check' || prior || !income(detail,true) || !/^[\p{L}\p{N}_.:-]{1,128}$/u.test(detail.character))return
    const summary=detail.character+' 本稿暴击率 '+percentage(detail.after)+'，'+detail.count+
      ' 笔武器产球仍各按期望 '+detail.quantity+' 粒。'+(run?'已核到账。':'仅看声明。')+
      '若每次只有一次暴击机会，请核触发、冷却和前台条件。'
    const read={tool:'gs_candidate',args:{action:'read',expected_revision:target.revision,
      ...(target.document!=null?{document:target.document}:{}),request:{pointer:'/rotation_model/events'}}}
    return {kind:'impact',state,summary,facts:{reason,...detail},read}
  }
  // The host already checked the current run. A saved pair must also
  // use the same historical endpoint as the accompanying revision review.
  if(ctx.diagnostic){
    const {run_id,artifact_sha256,result}=ctx.diagnostic
    const data=result?.data
    if(!run || run_id!==run || artifact_sha256!==candidate.artifact_sha256 || data?.view!=='revision_review')return
    if(prior){
      if(data.status!=='compared' || !previous(data.previous,target.revision,run) ||
         Object.keys(prior).some(k=>prior[k]!==data.previous[k]))return
    }else if(data.status!=='no_earlier_complete_in_last_32' || data.previous!==undefined)return
  }
  let summary
  if(reason==='income_dependency' && prior && state==='check' && income(detail)){
    const mode=detail.mode==='average'?'平均':'未指明口径的'
    summary='关联角色面板暴击从 '+percentage(detail.before)+' 变为 '+percentage(detail.after)+
      '，'+detail.count+' 笔'+mode+'武器产球仍各填 '+detail.quantity+'。若按期望，先核持有者、命中时前台、冷却和到账。'
  }else if(reason==='effect_sample' && run && selection(detail,!!prior,'observed') && detail.amount>0){
    if(detail.source_type==='default_layers' && state==='check')
      summary=detail.count+' 击沿用缺省层数。请核对实际层数与适用条件，显式零层和动态结算另看。'
    else if(state==='changed' && detail.changed>0)
      summary='该来源关联的命中中，'+detail.paired+' 击可以对齐，'+detail.changed+
        ' 击期望伤害变化。若还改了其他条件，请分开核对收益。'
  }
  if(summary)return {kind:'impact',state,summary,facts:{reason,...facts},read:diagnostic(target,run)}
}
