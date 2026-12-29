// Optional, last-mile presentation. No domain calls, retries, approval flags
// or flow transitions. Discarding the entire projection is always safe.
import {checkedDiagnostic,resolveScope} from './scope.mjs'
import {same} from './controller.mjs'
import {projectEvidence} from './evidence.mjs'
import {projectComparison} from './comparison.mjs'
import {classifyDelivery,notedHead,recordOutcome} from './operations.mjs'
import {withPilotHint} from './pilot-hints.mjs'
import {newCapture} from './pilot-capture.mjs'

const bytes=value=>Buffer.byteLength(JSON.stringify(value),'utf8')
const explicit=(name,args)=>name==='gs_candidate' && ['task','summary','progress','diagnostics','documents'].includes(args.action)
const previousHints=new WeakMap()

export function beginAssistance(assistant,agent,ticket,document,domain) {
  try {
    const flags=assistant?.support
    const pilots=ticket?.flow && assistant?.activePilots?.(agent)
    if(!ticket?.flow || !flags || !(pilots || flags.scope || flags.evidence || flags.comparison || flags.reminders))return
    const entry=assistant.supportState(agent,ticket,document)
    if(!entry)return
    const record=entry.row.task.records.find(r=>r.document===(document??null))
    const runtime=domain.runtimeIdentity?.()
    const known=(flags.scope || pilots)?notedHead(ticket,runtime,document):undefined
    const previous=known && known.revision>(record?.revision??0)?known:record?{document:record.document,revision:record.revision,sha:record.sha,
      run:record.run,sequence:record.sequence,state:record.state}:undefined
    const study=pilots && assistant.activeStudy?.(agent)
    const capture=pilots?newCapture(pilots,ticket,document,runtime,study,entry,
      study?.followup?assistant.task?.(agent)?.task:undefined):flags.comparison?{}:undefined
    if(capture && study)capture.study=study
    return {flags,previous,runtime,study,delivery:(flags.scope || pilots) && domain.observesDelivery?{entered:false}:undefined,
      advice:flags.reminders?{}:undefined,capture}
  } catch {return undefined}
}

// Keep original page service and acceptance state intact. If the key was
// supplied by an older adapter it belongs to that adapter, even when null.
export function fitAssistance(out,base,slice,byteLimit=32768) {
  if(!base || Object.hasOwn(out,'assistance'))return out
  const size=bytes(out)
  if(size>32768)return out
  const read=slice?.evidence?.items?.[0]?.read??slice?.comparison?.read
  const options=slice?[{...base,...slice}]:[]
  if(read)options.push({...base,read})
  options.push(base)
  for(const add of options){
    if(!add.scope || (!add.scope.target && !add.scope.primary))continue
    const next={...out,assistance:add}
    if(bytes(next)<=Math.min(byteLimit,32768,size+3072))return next
  }
  return out
}

function selection(ctx) {
  const {flags,scope,operation}=ctx
  if(!scope?.target || ['rejected','not_sent','preview'].includes(operation?.outcome))return
  const comparison=flags.comparison && projectComparison(ctx)
  if(comparison && (comparison.kind!=='panel' || comparison.status==='changed' ||
      comparison.issue && comparison.status!=='no_selection'))
    return {comparison}
  const evidence=flags.evidence && projectEvidence(ctx)
  if(evidence)return {evidence}
  if(comparison)return {comparison}
}

function safeSlice(slice,assistant,agent) {
  const value=slice?.evidence?.items?.[0]??slice?.comparison
  if(!value?.read)return slice
  const {tool,args}=value.read
  if(!['gs_candidate','gs_review_result'].includes(tool) || !args ||
    !assistant.readOnly(tool,args) || !assistant.allows(agent,tool,args))delete value.read
  return slice
}

function project(ctx) {
  const {flags,agent,ticket,name,args,out,assistant,runtime}=ctx
  const scope=resolveScope(ctx)
  if(!scope)return out
  const observed=ctx.status?.operation??classifyDelivery(ctx).operation
  const operation=(flags.scope || ctx.capture?.pilots)?recordOutcome(ctx,observed,scope.target):observed
  try { ctx.capture?.follow?.({...ctx,scope,operation}) } catch { /* optional current-draft observations */ }
  const slice=safeSlice(selection({...ctx,scope,operation}),assistant,agent)
  // Only remember one short signature for unsolicited advice. An explicit
  // lookup, another input revision or a different run can always show it.
  let wanted=slice,key
  if(slice && flags.reminders && !explicit(name,args)){
    key=JSON.stringify([scope.target,scope.run,slice])
    const last=previousHints.get(ticket.flow)
    if(last && last.turn===ticket.turn && last.runtime===runtime && last.key===key)wanted=undefined
  }
  if(!flags.scope && !wanted)return ctx.capture?.pilots?withPilotHint({...ctx,scope,operation},out):out
  const base={version:1,scope}
  if(flags.scope && operation && (operation.kind!=='read' || operation.unconfirmed || operation.older_in_task_unverified))
    base.operation=operation
  const next=fitAssistance(out,base,wanted,ctx.byteLimit)
  if(key && wanted && (next.assistance?.evidence || next.assistance?.comparison))
    previousHints.set(ticket.flow,{key,turn:ticket.turn,runtime})
  return ctx.capture?.pilots?withPilotHint({...ctx,scope,operation},next):next
}

// The result of following flow.read must not send the reader back to the
// same page. This only hides the redundant link in the current response.
// Progress, failed checks, other filters and the review gate are untouched.
function hideSelfLink(out,args,primary,ticket) {
  const flow=out.flow,link=flow?.read,q=link?.request
  if(link?.action!=='diagnostics' || args.action!=='diagnostics' || link.document!==args.document ||
     !['mechanic_review','revision_review'].includes(q?.view) || !args.request ||
     Object.keys(args.request).length!==Object.keys(q).length ||
     Object.entries(q).some(([key,value])=>args.request[key]!==value) ||
     flow.missing?.length || flow.calculation!=='current' || out.reply_page?.partial ||
     !same(primary,out) || primary.document!==(args.document??null) || primary.run!==out.run_id ||
     !checkedDiagnostic(args,out) || ticket.flow.evidence()?.run?.artifact_sha256!==out.artifact_sha256)
    return out
  const {read,...rest}=flow
  return {...out,flow:rest}
}

export function finishAssistance(start,ctx) {
  const {assistant,agent,ticket,name,args,document,result,out,domain}=ctx
  if(!start || !out || Object.hasOwn(out,'assistance') || args.action==='reply_page')return out
  try {
    const entry=assistant.supportState(agent,ticket,document)
    if(!entry)return out
    const runtime=domain.runtimeIdentity?.()
    if(domain.runtimeIdentity && (!runtime || start.runtime && start.runtime!==runtime))return out
    const {advice,flags}=start
    const advertised=advice?.suggestion && out.flow?.next===advice.suggestion
    const replace=advertised && advice.repeated && !explicit(name,args)
    let external=out
    if(replace){
      const alternative={...out,flow:{...out.flow,next:advice.fallback}}
      if(bytes(alternative)<=32768)external=alternative
    }
    if((flags.scope || flags.comparison || flags.evidence || start.capture?.pilots) &&
        ['gs_candidate','gs_run','gs_review_result','gs_calculate','gs_review_handoff'].includes(name)){
      const run=args.run_id??args.request?.run_id??result?.run_id??result?.run?.run_id
      const hello=domain.diagnosticCapabilities?domain.diagnosticCapabilities(ctx.session,run):runtime
      if(domain.diagnosticCapabilities && !hello)return out
      const same=entry.primary && entry.primary.document===(document??null)
      const snapshot=same?ticket.flow.evidence():undefined
      external=project({...ctx,entry,hello,out:external,flags,previous:start.previous,runtime,snapshot,capture:start.capture,study:start.study,
        byteLimit:start.byteLimit,plainNext:start.plainNext,pagedProgress:start.pagedProgress,
        recorded:ticket.recorded,diagnostic:start.capture?.diagnostic})
    }
    if(flags.reminders && name==='gs_candidate' && args.action==='diagnostics')
      external=hideSelfLink(external,args,entry.primary,ticket)
    if(advertised && external.flow?.next===advice.suggestion)ticket.flow.advised(advice)
    return external
  } catch {
    // Malformed optional data must never turn a committed edit into a retry.
    return out
  }
}
