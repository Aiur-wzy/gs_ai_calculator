// Optional presentation only. A committed edit, the flow gate and the full
// original reply are unaffected even if a projector rejects its evidence.
import {digest} from '../task-digest.mjs'
import {supportsPilot,supportsProbe} from './pilot-protocol.mjs'
import {supportsMechanics} from './study.mjs'
import {validHash} from './controller.mjs'
import {requirementHint} from './requirements.mjs'
import {sourceHint,validSourcePilot,projectSourceReceipt,projectEffectHint} from './sources.mjs'
import {projectImpact} from './impact.mjs'

const seen=new WeakMap()
const size=x=>Buffer.byteLength(JSON.stringify(x))
const states=['conflict','check','changed','partial','unknown']
const order=['actions','sources','impact']
const same=(x,y)=>x && y && x.revision===y.revision && x.input_sha256===y.input_sha256
function current(row,ctx) {
  if(!same(row,ctx.scope.target))return
  if(row.run_id===undefined)return row
  const run=ctx.scope.run
  if(!run || run.relation!=='current' || run.state!=='settled' || run.run_id!==row.run_id ||
    !validHash(row.result_fingerprint) || run.result_fingerprint!==row.result_fingerprint ||
    row.artifact_sha256!==(ctx.args.action==='progress'?ctx.result.run:ctx.snapshot?.run)?.artifact_sha256)return
  return row
}
function fromSources(ctx,row) {
  let out=row && validSourcePilot(row)?sourceHint(row):undefined
  if(!out && supportsMechanics(ctx.hello,ctx.capture.pilots,ctx.study))
    out=projectEffectHint(ctx,row)
  out??=projectSourceReceipt(ctx)
  if(!out || !out.facts?.character || out.read)return out
  const read={tool:'gs_candidate',args:{action:'diagnostics',
    ...(ctx.document===undefined?{}:{document:ctx.document}),expected_revision:ctx.scope.target.revision,
    request:{view:'evidence',topic:'sources',actor:out.facts.character,limit:4}}}
  return {...out,read}
}
function safeRead(ctx,read) {
  if(!read)return
  const {tool,args}=read
  if(!['gs_candidate','gs_review_result'].includes(tool) || !args ||
     (args.document??null)!==ctx.scope.target.document ||
     !ctx.assistant.readOnly(tool,args) || !ctx.assistant.allows(ctx.agent,tool,args))return
  const run=args.run_id??args.request?.run_id
  if(run!==undefined && (ctx.scope.run?.relation!=='current' || run!==ctx.scope.run.run_id))return
  if(tool==='gs_candidate' && (!['diagnostics','progress','read','summary','compose'].includes(args.action) ||
      args.expected_revision!==ctx.scope.target.revision))return
  return {tool,args}
}
// Scope, freshness and normal delivery guards are checked separately. A
// missing action declaration is not a failed action or a call to write notes.
function shortCheck(ctx,row,task) {
  if(row && ctx.capture.notes?.(row)!==false &&
      (row.reason!=='action_observation' || ctx.study?.followup))
    return requirementHint(row,task,ctx.document,ctx.hello)
  if(row || ctx.capture.rows?.requirements || ctx.name!=='gs_candidate' || ctx.args.action!=='progress' ||
      ctx.scope.run?.relation!=='current' || ctx.scope.run.state!=='settled' ||
      !supportsProbe(ctx.hello,ctx.capture.pilots,ctx.study) || !task?.turns?.length)return
  return {kind:'actions',state:'partial',facts:{reason:'probe_available'},
    summary:'若题面指定连段，可用 guide 的 review 查 probe，选原文行和动作区间对照末击与下一招。合并记录时只核可观察的部分。'}
}

// Priority among competing suggestions only. No entry here can change a
// calculation, a permission, or the user's ability to continue.
function importance({facts:f,state}) {
  if(state==='conflict')return 0
  if(f.reason==='review_required' || f.reason==='beneficiary_sample' || f.reason==='income_dependency' ||
      f.reason==='income_recheck' || f.source_type==='default_layers')return 1
  if(f.reason==='probe_available' || f.depot && state==='partial')return 6
  if(f.reason==='action_observation')return 3
  if(state==='check' || f.reason==='observed_zone_range' || f.reason==='source_clause')return 2
  return state==='changed'?4:5
}
function choose(ctx) {
  const {capture,hello,scope,assistant,agent}=ctx
  const task=assistant.task(agent)?.task
  const picks=[]
  function offer(topic,fn){
    if(!supportsPilot(hello,capture.pilots,topic))return
    try{
      const row=current(capture.rows?.[topic],ctx)
      const hint=fn(row)
      if(!hint || !order.includes(hint.kind) || !states.includes(hint.state) || !hint.facts ||
        typeof hint.summary!=='string' || !hint.summary.trim())return
      const facts={...(row?.reason?{reason:row.reason}:{}),...hint.facts}
      const read=safeRead(ctx,hint.read)
      picks.push({kind:hint.kind,state:hint.state,summary:hint.summary,facts,...(read?{read}:{})})
    }catch{/* Other validated topics remain usable. */}
  }
  if(scope.target.role==='primary')offer('requirements',row=>shortCheck(ctx,row,task))
  offer('sources',row=>fromSources(ctx,row))
  offer('impact',row=>projectImpact(ctx,row))
  const prioritize=ctx.study?.mechanics || ctx.study?.followup
  return picks.sort((a,b)=>(prioritize?importance(a)-importance(b):0) ||
    states.indexOf(a.state)-states.indexOf(b.state) ||
    order.indexOf(a.kind)-order.indexOf(b.kind))
}

function signature(ctx,hint) {
  const {scope:{target,run},capture,study}=ctx
  const f=hint.facts
  const key=[target.document,target.role,hint.kind]
  if(study?.followup && ['income_dependency','income_recheck'].includes(f.reason)){
    const ref=f.reason==='income_recheck'?capture.rechecking:capture.locator
    return digest([...key,'income',f.character,f.weapon_id,f.mode,f.action_id,f.event_id,
      f.credit_id,f.credit_count,f.count,f.quantity,f.after,ref?.dependency_sha256,ref?.members_sha256])
  }
  const stable=hint.kind==='sources' && hint.state==='partial' && f.depot ||
    study?.followup && ['action_observation','probe_available'].includes(f.reason) ||
    study?.mechanics && ['source_clause','observed_zone_range'].includes(f.reason)
  return digest([...key,hint.state,f,stable?null:[target.revision,target.input_sha256,run?.run_id,
    hint.kind==='actions'?capture.rows?.requirements?.task_revision:null]])
}

export function withPilotHint(ctx,original) {
  try {
    const {args,capture,scope,ticket,operation,entry,assistant,agent,runtime,result}=ctx
    if(!capture?.pilots || !scope.target?.role || !validHash(scope.target.input_sha256) ||
       !operation || ['preview','rejected','not_sent','unknown','unchanged'].includes(operation.outcome) ||
       operation.unconfirmed?.length || operation.older_in_task_unverified || args.action==='reply_page' ||
       args.action==='diagnostics' || args.action==='task' || args.preview ||
       ctx.name==='gs_review_handoff' || !assistant.activePilots?.(agent))return original
    const target=scope.target
    const paged=!!original.reply_page
    if(paged && !(ctx.pagedProgress===true && ctx.study?.followup && ctx.name==='gs_candidate' &&
        args.action==='progress' && capture.confirmedIncome===true && capture.rows?.impact?.run_id &&
        capture.rows.impact.reason==='income_recheck' && result.run?.run_id===scope.run?.run_id &&
        same(result,target) && !result.reply_page))return original
    const rows=entry.row.task.records.filter(r=>r.document===target.document)
    if(rows.length!==1 || rows[0].revision!==target.revision || rows[0].sha!==target.input_sha256 ||
       scope.run && (scope.run.relation!=='current' || rows[0].run && rows[0].run!==scope.run.run_id ||
         rows[0].run===scope.run.run_id && rows[0].sequence>scope.run.sequence) ||
       result.revision!==undefined && !same(result,target))return original
    const history=seen.get(ticket.flow)
    const keys=history?.turn===ticket.turn && history.runtime===runtime?history.keys:new Map()
    const budget=Math.min(32768,ctx.byteLimit??Infinity,size(ctx.out)+3072)
    const assistance=original.assistance??{version:1,scope}
    let reminder
    function deliver(hint,key,repeat=false) {
      const projected={...original,assistance:{...assistance,hint}}
      // Only remove duplicate navigation. Never remove a check, a result
      // range, or a request for the user's decision to fit another hint.
      if(hint.facts.reason==='source_clause' && ctx.study?.mechanics && projected.flow){
        const {ruleExample,...flow}=projected.flow
        if(typeof ctx.plainNext==='string' && flow.next?.startsWith('本次配装有已解锁命座引用'))
          flow.next=ctx.plainNext
        if(!ruleExample || ruleExample.actor===hint.facts.character)projected.flow=flow
      }
      // Qualifiers stay with their facts. Only count what fits after encoding.
      if(size(projected)>budget)return
      keys.set(key,{revision:target.revision,repeat})
      if(keys.size>16)keys.delete(keys.keys().next().value)
      seen.set(ticket.flow,{turn:ticket.turn,runtime,keys})
      return projected
    }
    for(const hint of choose(ctx)){
      // Transport limits must not let a reminder outrank a known conflict.
      if(paged && hint.state==='conflict')return original
      if(paged && hint.facts.reason!=='income_recheck')continue
      if(hint.facts.reason==='observed_zone_range' && original.flow?.next?.startsWith('本次实算'))continue
      const key=signature(ctx,hint),prior=keys.get(key)
      if(prior){
        if(!prior.repeat && ctx.study?.followup && hint.facts.reason==='income_recheck' &&
           target.revision>prior.revision && ctx.name==='gs_candidate' && args.action==='progress' &&
           scope.run?.relation==='current' && scope.run.state==='settled' &&
           capture.rows?.impact?.run_id===scope.run.run_id)reminder={hint,key}
        continue
      }
      if(reminder && importance(hint)>importance(reminder.hint)){
        const shown=deliver(reminder.hint,reminder.key,true)
        if(shown)return shown
        reminder=undefined
      }
      const projected=deliver(hint,key)
      if(projected)return projected
    }
    if(reminder)return deliver(reminder.hint,reminder.key,true)??original
  }catch{/* Optional only. */}
  return original
}
