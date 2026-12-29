import {createHash} from 'node:crypto'
import {NativePlanFile} from '../plan-file.mjs'
import {digest} from '../task-digest.mjs'
import {available,validHash} from './controller.mjs'
import {describeOperation} from './scope.mjs'

// A lost reply and a later successful operation may coexist. Keep only
// opaque, turn-local references. No persistent replay queue and no retries.
const pending=new WeakMap()
const capacity=16
const sameTask=(state,ticket,runtime)=>state && state.turn===ticket.turn &&
  state.version===ticket.version && state.runtime===runtime
function journal(ticket,runtime) {
  const prior=pending.get(ticket.flow)
  if(sameTask(prior,ticket,runtime))return prior
  const state={turn:ticket.turn,version:ticket.version,runtime,open:new Map(),order:0,older:new Set(),heads:new Map()}
  pending.set(ticket.flow,state)
  return state
}

export function notedHead(ticket,runtime,document) {
  const state=pending.get(ticket.flow)
  const head=sameTask(state,ticket,runtime) && state.heads.get(document??null)
  if(head && !head.conflict)return head
}

function observeHead(state,document,head) {
  if(!head || head.document!==document || !['snapshot','receipt'].includes(head.basis) ||
     !available(head.revision) || !head.revision || !validHash(head.input_sha256))return
  const before=state.heads.get(document)
  if(before?.revision>head.revision)return
  if(before?.revision===head.revision && before.sha!==head.input_sha256 &&
     !(before.conflict && head.basis==='snapshot')){
    state.heads.set(document,{revision:head.revision,conflict:true})
    return
  }
  state.heads.delete(document)
  if(state.heads.size>=capacity)state.heads.delete(state.heads.keys().next().value)
  state.heads.set(document,{document,revision:head.revision,sha:head.input_sha256})
}

// Retain the document names in task records (at most 32), and 16 other
// slots. Beyond that, a bounded bit set can give a conservative false hit
// but cannot forget a document whose detailed record was evicted.
const bucket=document=>parseInt(digest(document).slice(0,3),16)
function truncate(state,document,ctx) {
  state.older.add(document)
  if(state.older.size<=capacity)return
  let records
  try { records=ctx.assistant?.task?.(ctx.agent)?.task?.records } catch { /* retain the eviction regardless */ }
  const registered=new Set(Array.isArray(records)?records.slice(0,32).map(r=>r?.document):[])
  const other=[...state.older].filter(d=>!registered.has(d))
  if(other.length<=capacity)return
  state.overflow??=new Uint8Array(4096)
  for(const d of other.slice(0,-capacity)){
    state.overflow[bucket(d)]=1
    state.older.delete(d)
  }
}

// Bind the actual worker parameters after host expansion, without retaining
// any source text, plan bytes or handles in the journal.
export function operationIntent(method,params) {
  try {
    if(params?.plan instanceof NativePlanFile){
      const {plan,...rest}=params
      return digest([method,rest,createHash('sha256').update(plan.content).digest('hex')])
    }
    return digest([method,params])
  } catch {return Symbol()}
}

const previewed=(ctx,args)=>ctx.preview===true || args.preview===true ||
  args.action==='assist' && args.request?.arguments?.preview===true

export function recordOutcome(ctx,operation,head) {
  const {ticket,runtime,callId,args={}}=ctx
  const document=ctx.document??null
  const state=journal(ticket,runtime)
  observeHead(state,document,head)
  if(operation && !ctx.status?.recorded && !['read','focus'].includes(operation.kind)){
    // Without an id a subsequent response cannot be identified as a retry.
    const intent=ctx.intent??operationIntent(ctx.name,args)
    const key=callId==null || callId==='' || typeof intent!=='string'?Symbol():
      JSON.stringify([document,operation.kind,callId,intent])
    const prior=state.open.get(key)
    if(operation.outcome==='unknown' && ctx.dispatched && !previewed(ctx,args) && !prior){
      if(state.open.size>=capacity){
        const [id,oldest]=state.open.entries().next().value
        truncate(state,oldest.document,ctx)
        state.open.delete(id)
      }
      state.open.set(key,{document,kind:operation.kind,ref:++state.order,
        ...(available(args.expected_revision)?{expected_revision:args.expected_revision}:{})})
    }else if(prior?.document===document && prior.kind===operation.kind &&
      ['committed','acknowledged','unchanged'].includes(operation.outcome))state.open.delete(key)
  }
  if(!operation || head && head.document!==document)return operation
  const open=Array.from(state.open.values()).filter(x=>x.document===document)
  const older=state.older.has(document) || state.overflow?.[bucket(document)]
  if(!open.length && !older)return operation
  const unconfirmed=open.slice(-3).map(({document:ignored,...row})=>row)
  return {...operation,...(open.length?{unconfirmed}:{}),
    ...(open.length>3?{omitted:open.length-3}:{}),...(older?{older_in_task_unverified:true}:{})}
}

// Business acknowledgements survive cancellation. With an observing channel,
// only its matched response can establish that a dispatched call was rejected.
export function classifyDelivery(ctx) {
  const {delivery,error,args={}}=ctx
  const dispatched=delivery?.entered??ctx.dispatched
  const receipt=delivery?.receipt
  const result=receipt??ctx.result
  const rejection=delivery?.rejection
  const failure=receipt?undefined:rejection??(delivery && error?{code:error.code}:error)
  let operation=describeOperation({...ctx,result,error:failure,dispatched})
  const edit=operation?.kind==='edit'
  const preview=previewed(ctx,args)
  const conflict=(receipt || rejection) && !dispatched ||
    rejection && (result || error?.details?.writes===true) ||
    receipt && error?.details?.writes===false && operation?.outcome==='committed' ||
    edit && receipt && ctx.result && ['revision','input_sha256','writes','edit_status'].some(
      k=>ctx.result[k]!==undefined && ctx.result[k]!==receipt[k]) ||
    edit && delivery && !preview && !error && (!receipt || operation.outcome==='observed' && result.writes!==false) ||
    edit && result && (result.writes===false && result.edit_status==='committed' ||
      result.writes===true && ['preview','rejected','unchanged'].includes(operation.outcome) ||
      result.writes!==undefined && typeof result.writes!=='boolean')
  if(edit && preview && error)operation={kind:'edit',outcome:'preview'}
  else if(operation && conflict)operation={kind:operation.kind,outcome:'unknown'}
  const outcome=operation?.outcome
  const candidateEffect=!edit || preview?'none':outcome==='committed'?'changed':outcome==='unknown'?'unknown':'none'
  const receiptHead=outcome==='committed'?{document:ctx.document??null,basis:'receipt',
    revision:result.revision,input_sha256:result.input_sha256}:undefined
  return {operation,candidateEffect,receiptHead}
}

// Record a write before optional projections, even if the reply cannot fit.
// Never alter a business response or replace the caller's original exception.
export function trackDelivery(start,ctx) {
  let status
  try {
    status=classifyDelivery({...ctx,delivery:start?.delivery})
    if(!(start?.flags.scope || start?.capture?.pilots))return status
    const current=ctx.domain.runtimeIdentity?.()
    const runtime=start.delivery?.runtime??start.runtime??current
    if(!ctx.assistant.supportState(ctx.agent,ctx.ticket,ctx.document) ||
       runtime && current && runtime!==current)return {...status,stale:true}
    const view=recordOutcome({...ctx,runtime},status.operation,status.receiptHead)
    return {...status,recorded:true,pending:!!(view?.unconfirmed?.length || view?.older_in_task_unverified)}
  } catch {return status??{candidateEffect:ctx.attemptedEdit?'unknown':'none'}}
}

export function lostReply({operation,receiptHead}) {
  if(receiptHead)return '本次修改已收到第 '+receiptHead.revision+' 稿的写入回执，后续调用中止。先核对当前稿。'
  if(operation?.outcome==='unchanged')return '已收到本次修改没有变化的回执。保留原稿，后续步骤中止。'
  if(operation?.kind==='submit_run' && operation.outcome==='rejected')
    return '本次请求未新建计算。先核对同一文档的 revision 和 input_sha256。此前提交的记录另查。'
  if(operation?.outcome==='not_sent')return '这次请求在发出变更前结束。此前提交与审核状态另查。'
  if(operation?.outcome==='acknowledged')return '操作已收到回执，后续步骤中止。请读取对应状态，不要重复提交。'
}
