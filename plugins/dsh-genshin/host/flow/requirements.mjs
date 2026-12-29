// A task turn is an address, never approval. Only the host can verify retained
// text. Neither a model annotation nor a worker response supplies a turn.
import {digest} from '../task-digest.mjs'
import {taskInstruction} from './overview.mjs'

const obj=x=>!!x && typeof x==='object' && !Array.isArray(x)
const shape=(x,keys)=>obj(x) && Object.keys(x).every(k=>keys.includes(k))
const count=x=>Number.isSafeInteger(x) && x>=0
const id=x=>typeof x==='string' && x.length>0 && x.length<=512 && [...x].length<=256 && !/[\p{C}\p{Z}]/u.test(x.replaceAll(' ',''))
const hash=x=>typeof x==='string' && /^[a-f0-9]{64}$/.test(x)
const lines=text=>text.split(/\r\n?|\n/u)
const turnKeys=['message','text','hash','truncated']

export function actionSources(task) {
  const {turns,revision}=task??{}
  if(!id(task?.id) || !count(revision) || !Array.isArray(turns) ||
     turns.length!==Math.min(12,revision))return []
  const ids=new Map()
  for(const t of turns)ids.set(t?.message,(ids.get(t?.message)??0)+1)
  return turns.map((entry,index)=>{
    const {text,message,truncated}=entry??{}
    const ref={index,turn:index===0?1:revision-turns.length+1+index,status:'unknown',
      lines:typeof text==='string' && text.length<=32768?lines(text).length:0}
    if(truncated===true || typeof text==='string' && text.length>32768)return {...ref,status:'truncated'}
    if(!shape(entry,turnKeys) || (truncated!==false && truncated!==undefined) ||
       !(id(message)||count(message)) || typeof text!=='string' || !text.trim() || /\p{Cs}/u.test(text))return ref
    if(ids.get(message)>1)return {...ref,status:'duplicate'}
    if(entry.hash!==digest(text))return {...ref,status:'hash_mismatch'}
    return {...ref,status:'verified',key:digest([task.id,message,entry.hash])}
  })
}

export function requirementsIdentity(task) {
  return digest([task?.id,task?.revision,actionSources(task)])
}

const pair=v=>Array.isArray(v) && v.length===2 && v.every(n=>count(n) && n<=32769)
const interval=v=>pair(v) && v[0]>=1 && v[0]<=v[1]
function sourceRef(x) {
  return shape(x,['key','lines','columns']) && hash(x.key) && interval(x.lines) && (!Object.hasOwn(x,'columns') ||
      (x.lines[0]===x.lines[1] && pair(x.columns) && x.columns[0]<x.columns[1]))
}

const references=f=>count(f.through) && f.through>0 && Array.isArray(f.sources) &&
  f.sources.length>0 && f.sources.length<=4 && f.sources.every(sourceRef)
function origin(task,sources,f) {
  if(!references(f) || !sources.length || f.through>task.revision)return 'unknown'
  for(const ref of f.sources){
    const source=sources.find(s=>s.key===ref.key)
    if(!source || source.turn>f.through || source.lines<ref.lines[1])return 'unknown'
    if(ref.columns){
      const line=lines(task.turns[source.index].text)[ref.lines[0]-1]
      if(ref.columns[1]>[...line].length)return 'unknown'
    }
  }
  const later=sources.filter(s=>s.turn>f.through)
  if(later.length!==task.revision-f.through || later.some(s=>s.status!=='verified'))return 'unknown'
  const turns=later.map(s=>task.turns[s.index])
  return taskInstruction({turns,revision:turns.length})?'updated':'verified'
}

export function validRequirementQuery(q,revision,taskRevision) {
  if(obj(q) && Object.hasOwn(q,'probe'))return shape(q,['view','topic','run_id','probe']) &&
    q.view==='evidence' && q.topic==='requirements' && count(revision) && revision>0 &&
    (taskRevision===undefined || count(taskRevision)) && (!Object.hasOwn(q,'run_id') || id(q.run_id)) &&
    validProbe(q.probe)
  return shape(q,['view','topic','offset','anchor','limit','run_id','requirement_id']) &&
    q.view==='evidence' && q.topic==='requirements' && count(revision) && revision>0 &&
    (taskRevision===undefined || count(taskRevision)) &&
    (!Object.hasOwn(q,'offset') || count(q.offset)) &&
    (!Object.hasOwn(q,'limit') || (count(q.limit) && q.limit>=1 && q.limit<=8)) &&
    ['requirement_id','run_id'].every(k=>!Object.hasOwn(q,k)||id(q[k])) &&
    (q.offset>0?count(taskRevision) && hash(q.anchor):!Object.hasOwn(q,'anchor'))
}

const pointer=s=>typeof s==='string' &&
  /^\/(?:mechanics_model\/(?:hit_events|hit_patterns|special_reaction_events)|rotation_model\/action_hit_links)\/(?:0|[1-9]\d*)$/.test(s) &&
  count(Number(s.split('/').at(-1)))
const base=['requirement_id','reason','through','sources','other_items']
const fields=['actor','op','item','stages','action_index','end_index','first_pointer','selected_count']
const bounds=['left_index','right_index']
const minimum=['minimum','lower','upper']
const start=['previous_index','prior_us','prior_order','current_us','current_order']
const hit=['pointer','occurrence','target_id','member_count','hit_index']
const ambiguity=['candidate_indices','alternatives']
const operations=new Set(['elemental_skill','elemental_burst','normal_attack','charged_attack','plunging_attack',
  'dash','jump','switch','wait'].map(x=>'action.'+x))
const timing=new Set(['order_conflict','gap_conflict','gap_checked','after_checked'])
const globalUnknown=new Set(['binding_changed','range_too_large','unresolved_actor','unresolved_action',
  'unresolved_repeat','scope_unknown','unsupported_scope'])
const itemUnknown=new Set(['unresolved_group','unresolved_member','target_unknown','start_unverified',
  'hit_unverified','declared_miss','order_unknown','no_members','prior_unknown'])
const labels=new Set([...base,'actor','op','first_pointer','pointer','target_id','candidate_indices'])

function validProbe(p) {
  if(!shape(p,['turn','lines','between','items']) || !count(p.turn) || p.turn<1 ||
     !interval(p.lines) || !shape(p.between,['space','left','right']) ||
     !['board','native'].includes(p.between.space) || !id(p.between.left) || !id(p.between.right) ||
     p.between.left===p.between.right || !Array.isArray(p.items) || p.items.length>8)return false
  let relations=0
  for(const [i,it] of p.items.entries()){
    if(!shape(it,['actor','op','variant','stages','minimum','optional','gap_us','after']) ||
       !id(it.actor) || !operations.has(it.op) || 'variant' in it && !id(it.variant) ||
       'optional' in it && typeof it.optional!=='boolean' ||
       'stages' in it && (it.op!=='action.normal_attack' || !count(it.stages) || it.stages<1 || it.stages>32))return false
    if('minimum' in it){
      if(p.items.length!==1 || !count(it.minimum) || it.minimum<1 || it.minimum>128 || it.optional)return false
      relations++
    }
    if('after' in it || 'gap_us' in it){
      if(!i || it.optional || p.items[i-1].optional ||
         ('after' in it ? it.after!=='last_hit' || 'gap_us' in it : !count(it.gap_us)))return false
      relations++
    }
  }
  return relations===1
}

export function resolveProbe(p,task) {
  if(!validProbe(p))throw Error('短查只选一段原文和两个不同的动作边界，最多 8 项且只比较一个关系。')
  const source=actionSources(task).find(s=>s.turn===p.turn)
  if(source?.status!=='verified'){
    const why={duplicate:'消息编号重复',hash_mismatch:'摘要不符',truncated:'原文已截断'}
    throw Error((why[source?.status]??'当前未保留完整原文')+'，请先用 task 核实可用的原话轮次。')
  }
  if(source.lines<p.lines[1])throw Error('原文行号超出该轮范围，请用 task 核实后重选。')
  return {v:1,through:p.turn,sources:[{key:source.key,lines:p.lines}],between:p.between,items:p.items}
}

export function validProbePage(p,d,saved) {
  if(!validProbe(p) || !shape(d,['view','topic','basis','acceptance_effect','checked','items','probe',
    'unknown_items','first_unknown_offset']) || d.items?.length!==1 ||
    !shape(d.probe,['v','through','sources','items','between']) || d.probe.v!==1 ||
    d.probe.through!==p.turn || !references(d.probe) || d.probe.sources.length!==1 ||
    'columns' in d.probe.sources[0] || d.probe.sources[0].lines.join()!==p.lines.join() ||
    !validProbe({turn:p.turn,lines:p.lines,items:d.probe.items,between:d.probe.between}))return false
  const same=(x,y)=>Object.keys(x).length===Object.keys(y).length && Object.keys(x).every(k=>x[k]===y[k])
  if(!same(p.between,d.probe.between) || p.items.length!==d.probe.items.length ||
     !p.items.every((it,i)=>same(it,d.probe.items[i])))return false
  const row=d.items[0]
  if(!shape(row,['kind','state','facts']) || row.kind!=='probe' || !obj(row.facts) ||
    (row.state==='unknown'?d.first_unknown_offset!==0 || d.unknown_items!==1:
      'first_unknown_offset' in d || 'unknown_items' in d))return false
  const {evidence_type:type,...f}=row.facts
  if('requirement_id' in f || 'other_items' in f || !references(f) || f.through!==p.turn ||
     f.sources.length!==1 || !same(f.sources[0].lines,p.lines) || 'columns' in f.sources[0] ||
     f.sources[0].key!==d.probe.sources[0].key ||
     !validData({...f,requirement_id:'probe'},row.state,saved))return false
  const i=p.items.findIndex(it=>'after' in it || 'gap_us' in it || 'minimum' in it)
  const it=p.items[i]
  if(f.item===undefined)return type==='insufficient' && row.state==='unknown' && d.checked===1
  if(d.checked!==p.items.length || i!==f.item || f.actor!==it.actor || f.op!==it.op ||
     f.stages!==it.stages || f.minimum!==it.minimum || 'gap_us' in f && it.gap_us!==f.gap_us ||
     ['matched','optional','extra_declaration','concession_unverified','limited_scope'].includes(f.reason))return false
  if(timing.has(f.reason))return type==='tested' &&
    (f.reason.startsWith('gap_')?'gap_us' in it:it.after==='last_hit')
  return type===('minimum' in it && ['minimum_met','missing_declaration'].includes(f.reason)?'tested':'insufficient')
}

function probeScope({state,facts:f}) {
  const basis=state==='observed'?'本次实算':'按本稿声明'
  const seconds=us=>(us/1e6)+' 秒'
  if(timing.has(f.reason)){
    let result
    if('gap_us' in f){
      const gap=f.current_us-f.prior_us
      result='两次起手间隔 '+seconds(gap)+(gap===f.gap_us?'，与所选间隔相符':'，与所选的 '+seconds(f.gap_us)+'不符')
    }else{
      const order=f.reason==='after_checked'?'末击在先':'下一招先起手'
      result=(f.current_us===f.prior_us?
        '末击和下一招起手同在 '+seconds(f.current_us)+'，末击序号 '+f.prior_order+'，起手序号 '+f.current_order:
        '末击在 '+seconds(f.prior_us)+'，下一招起手在 '+seconds(f.current_us))+'，'+order
    }
    return basis+'，'+result+'。只核对所选区间和关系，请对照原题判断。'
  }
  if('minimum' in f){
    const range=f.lower===f.upper?f.lower:f.lower+' 至 '+f.upper
    const detail='区间内匹配的独立动作声明有 '+range+' 次，所选下限为 '+f.minimum+' 次。'
    return detail+(f.reason==='minimum_met'?'仅核对声明次数。':'请核对动作是否分段或合并记录。')
  }
  const tips={
    binding_changed:'边界已变化或不在本稿，请从本稿动作明细重选左右边界。',
    ambiguous_binding:'区间内有多种匹配，请收紧动作边界。',
    missing_declaration:'区间内未匹配到独立动作声明。两端不参与匹配，请用外侧动作 ID 作边界，并核对是否合并记录。',
    prior_unknown:'未能唯一定位前一招。可收紧区间，若连续动作分开记录，可在 items 中逐项列出。',
    sequence_conflict:'两次起手与所选顺序相反，请核对区间和动作顺序。',
    order_unknown:'同刻先后不明确，请核对执行序号。',
    hit_unverified:'命中归属不足，请查看该动作的实际命中记录。',
    no_members:'没有可关联的末击。白板可查起手间隔和声明次数，末击需在原生稿核对命中绑定。'
  }
  return tips[f.reason]??'证据不足，请从本稿动作明细重选区间。'
}

export function bindProbePage(response,p,task) {
  const d=response.result.data
  const spec=resolveProbe(p,task)
  if(spec.sources[0].key!==d.probe.sources[0].key)throw Error('原文定位已变化，请按当前 task 重选。')
  const source_status=origin(task,actionSources(task),spec)
  const row=d.items[0]
  const outdated=source_status!=='verified'
  const scope=outdated?'后续指令可能已更正这段要求。仅保留本稿观察，请按最新原文重选。':probeScope(row)
  const {reason,...facts}=row.facts
  const items=outdated?[{...row,state:'unknown',facts:{...facts,evidence_type:'insufficient',
    reason:source_status==='updated'?'instruction_updated':'source_unknown'}}]:[row]
  return {...response,result:{...response.result,data:{...d,source_status,scope,items,
    ...(outdated?{first_unknown_offset:0,unknown_items:1}:{})}}}
}

function validData(f,state,saved) {
  if(!obj(f) || !id(f.requirement_id) || !['observed','declared','unknown'].includes(state) ||
     (state==='observed' && (!saved || !timing.has(f.reason))))return false
  const {reason:r}=f
  if(!references(f) && !(r==='unsupported_scope' && !('sources' in f) && !('through' in f)))return false
  if('other_items' in f && !(count(f.other_items) && f.other_items<=32))return false
  if(globalUnknown.has(r) || (itemUnknown.has(r) && !('item' in f)))
    return state==='unknown' && shape(f,base)
  const has=(...names)=>names.every(k=>Object.hasOwn(f,k))
  const only=(...keys)=>shape(f,[...base,...fields,...keys.flat()])
  if(!operations.has(f.op) || !id(f.actor) ||
     !Object.keys(f).every(k=>labels.has(k)||count(f[k])) ||
     ('stages' in f && !(f.op==='action.normal_attack' && f.stages>=1 && f.stages<=32)) ||
     ('target_id' in f && !id(f.target_id)) || ('pointer' in f && !pointer(f.pointer)) ||
     ('hit_index' in f && (!saved || !has('pointer'))) ||
     ('first_pointer' in f)!==('selected_count' in f) ||
     ('first_pointer' in f && !(pointer(f.first_pointer) && f.selected_count>0 && f.selected_count<=256)) ||
     ('member_count' in f && !(f.member_count>=1 && f.member_count<=256)) ||
     ('occurrence' in f && !(f.pointer?.startsWith('/mechanics_model/hit_patterns/') && f.occurrence<=255)))return false
  if(r==='extra_declaration')return state==='declared' && has('action_index',...bounds) &&
    shape(f,[...base,'op','actor','action_index',...bounds]) && f.left_index!==f.right_index &&
    f.action_index!==f.left_index && f.action_index!==f.right_index && !['action.switch','action.wait'].includes(f.op)
  if(!has('item') || f.item>=32)return false
  if(r==='sequence_conflict')return state==='declared' && only(start) && f.item>0 &&
    has('action_index','previous_index','prior_us','current_us') && f.action_index!==f.previous_index &&
    (f.prior_us>f.current_us || f.prior_us===f.current_us && f.prior_order>f.current_order)
  if(timing.has(r)){
    if(state!==(saved?'observed':'declared') || !f.item ||
       !has('previous_index','action_index','prior_us','current_us') || f.previous_index===f.action_index)return false
    if(r.startsWith('gap_'))return only(start,'gap_us') && has('gap_us') &&
      ((f.current_us-f.prior_us===f.gap_us)===(r==='gap_checked'))
    if(!only(start,hit) || !has('pointer','member_count') || has('hit_index')!==saved ||
       has('occurrence')!==f.pointer.startsWith('/mechanics_model/hit_patterns/'))return false
    if(f.prior_us===f.current_us && (!has('prior_order','current_order') || f.prior_order===f.current_order))return false
    const early=f.prior_us!==f.current_us ? f.prior_us<f.current_us : f.prior_order<f.current_order
    return early===(r==='after_checked')
  }
  if(itemUnknown.has(r))return state==='unknown' && has('action_index') && only(start,hit,'gap_us')
  if(r==='matched')return state==='declared' && has('action_index') && only()
  if(!shape(f,[...base,'item','op','actor','stages',...bounds,...minimum,...ambiguity]))return false
  if(minimum.some(k=>k in f) && (!has(...minimum)||f.item!==0 || f.minimum<1 || f.minimum>128 ||
     f.upper>128 || f.lower>f.upper))return false
  if(r==='ambiguous_binding')return state==='unknown' && !has('minimum') &&
    Array.isArray(f.candidate_indices) && f.candidate_indices.length===2 && f.candidate_indices.every(count) &&
    f.candidate_indices[0]!==f.candidate_indices[1] && f.alternatives>=2 && f.alternatives<=128
  if(ambiguity.some(k=>k in f))return false
  if(r==='minimum_met')return state==='declared' && f.lower>=f.minimum
  if(r==='optional')return state==='declared' && !has('minimum')
  if(['pending','possible_match'].includes(r))return state==='unknown' && (r!=='pending' || !has(...bounds))
  return ['missing_declaration','limited_scope','concession_unverified'].includes(r) &&
    state===(r==='concession_unverified'?'unknown':'declared') &&
    has(...bounds) && f.left_index!==f.right_index && (!has('minimum') || f.upper<f.minimum)
}

export function validRequirementItem(item,query,stored) {
  return shape(item,['kind','state','facts']) && item.kind==='requirement' &&
    validData(item.facts,item.state,stored) &&
    (!query.requirement_id || query.requirement_id===item.facts.requirement_id)
}

export function bindRequirementPage(response,task) {
  const page=response.result.data
  const sources=actionSources(task)
  const items=page.items.map(row=>{
    const source_status=origin(task,sources,row.facts)
    if(source_status==='verified')return {...row,facts:{...row.facts,source_status}}
    const {reason,...facts}=row.facts
    return {...row,state:'unknown',facts:{...facts,source_status,annotation_reason:reason,
      reason:source_status==='updated'?'instruction_updated':'source_unknown'}}
  })
  return {...response,result:{...response.result,data:{...page,items}}}
}

const hints={
  order_conflict:['conflict','所选末击晚于下一招起手。请核对命中来源、时点和同刻顺序。'],
  gap_conflict:['conflict','两次起手的间隔和登记值不同。请核对这一段。'],
  missing_declaration:['check','所选区间缺少独立动作声明。请核对是否分段或合并记录。'],
  extra_declaration:['check','所选区间多出一项主动动作。请核对原话是否限定了招数。'],
  binding_changed:['changed','原来选择的输入或依据已经变化。请重新核对这一段。'],
  limited_scope:['partial','所选区间仍缺动作声明。请核对让步条件、已试方案和影响。'],
  ambiguous_binding:['unknown','这项要求有多个可能对应的动作。请核对所指区间。']
}

export function requirementHint(candidate,task,document,hello) {
  if(candidate?.reason==='action_observation'){
    const {facts:f,revision,run_id}=candidate
    if(candidate.state!=='check' || !count(candidate.task_revision) || !id(run_id) || !count(revision) || !revision ||
       !shape(f,['evidence_type','actor','previous_action','action','previous_op','op','prior_us','current_us',
         'prior_order','current_order','hit_index','target_id']) || f.evidence_type!=='observed' ||
       ![f.actor,f.action,f.previous_action,f.target_id].every(k=>id(k) && /^[\p{L}\p{N}_.:-]{1,128}$/u.test(k)) ||
       !operations.has(f.previous_op) || ['action.switch','action.wait'].includes(f.previous_op) ||
       !['action.dash','action.jump'].includes(f.op) || f.action===f.previous_action ||
       ![f.prior_us,f.prior_order,f.current_order,f.hit_index].every(count) ||
       f.prior_us!==f.current_us || f.prior_order<=f.current_order)return
    const summary=f.actor+' 在 '+(f.current_us/1e6)+' 秒先执行'+(f.op==='action.dash'?'冲刺':'跳跃')+
      '（序号 '+f.current_order+'），前一招末击随后结算（序号 '+f.prior_order+'）。是否允许同刻先起手，请按原题核对。'
    const args={action:'diagnostics',expected_revision:revision,...(document?{document}:{}),
      request:{view:'evidence',topic:'actions',run_id,actor:f.actor,action_id:f.previous_action}}
    const read=hello?.features?.includes('candidate.inspect.evidence.actions.v1')?{tool:'gs_candidate',args}:undefined
    return {kind:'actions',state:'check',summary,facts:{reason:candidate.reason,...f},read}
  }
  if(!obj(candidate) || typeof candidate.reason!=='string' || !Object.hasOwn(hints,candidate.reason) ||
     !obj(candidate.facts))return
  const {reason,state,facts,revision,task_revision,run_id}=candidate
  const saved=run_id!==undefined
  const [expected,summary]=hints[reason]
  const evidenceState=['binding_changed','ambiguous_binding'].includes(reason)?'unknown':
    saved && timing.has(reason)?'observed':'declared'
  if(state!==expected || 'reason' in facts || 'other_items' in facts ||
     !validData({...facts,reason},evidenceState,saved) ||
     origin(task,actionSources(task),facts)!=='verified')return
  // Plaintext identifiers are useful in explicit pages. More complex values
  // stay there and never become part of the short assistance channel.
  for(const k of ['requirement_id','actor','op','target_id']){
    if(k in facts && !/^[\p{L}\p{N}_.-]{1,128}$/u.test(facts[k]))return
  }
  const request={view:'evidence',topic:'requirements',requirement_id:facts.requirement_id,
    ...(saved?{run_id}:{})}
  if(!count(task_revision) || !validRequirementQuery(request,revision,task_revision))return
  const args={action:'diagnostics',expected_revision:revision,expected_task_revision:task_revision,
    ...(document?{document}:{}),request}
  return {kind:'actions',state,summary:(saved && timing.has(reason)?'本次计算中，':'按当前输入，')+summary,
    facts:{reason,...facts},read:{tool:'gs_candidate',args}}
}
