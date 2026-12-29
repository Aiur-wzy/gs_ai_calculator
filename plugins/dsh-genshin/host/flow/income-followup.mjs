// Only verified group locators survive this call. The weak key is one live
// flow. Never cache a plan, text, a receipt, old quantities or a conclusion.
import {digest} from '../task-digest.mjs'
import {actionSources} from './requirements.mjs'
import {taskInstruction} from './overview.mjs'
import {validHash} from './controller.mjs'

const histories=new WeakMap()
const same=(a,b)=>a && b && a.revision===b.revision && (a.sha??a.input_sha256)===(b.sha??b.input_sha256)
const key=ref=>digest([ref.actor,ref.weapon_id,ref.sample_event])

function instruction(task){
  const sources=actionSources(task)
  if(!sources.length || sources.length!==task.revision || sources.some(x=>x.status!=='verified'))return
  const last=task.turns.indexOf(taskInstruction(task))
  if(last<0)return
  return digest([task.id,...sources.slice(0,last+1).map(s=>s.key)])
}

function primary(entry){
  const main=entry?.primary
  if(!main || main.role!=='primary' || !Number.isSafeInteger(main.revision) || main.revision<1 ||
     !validHash(main.sha) || main.submitted)return
  const originals=entry.row.task.records.filter(r=>r.document===main.document || r.role==='primary')
  if(originals.length!==1 || !same(originals[0],main) || originals[0].role!=='primary')return
  return {document:main.document,revision:main.revision,sha:main.sha}
}

function checkedRun(ctx,row){
  const run=ctx.scope.run
  if(!row?.run_id)return !run && !ctx.entry.primary.run
  const saved=ctx.args.action==='progress'?ctx.result.run:ctx.snapshot?.run
  return run?.relation==='current' && run.run_id===row.run_id && run.state==='settled' &&
    (!ctx.entry.primary.run || ctx.entry.primary.run===run.run_id) &&
    !(ctx.entry.primary.sequence>run.sequence) && row.artifact_sha256===saved?.artifact_sha256 &&
    row.result_fingerprint===run.result_fingerprint
}

export function trackIncome(capture,ticket,document,runtime,entry,task){
  const flow=ticket.flow
  const head=primary(entry)
  const identity=capture.study?.followup && capture.pilots.impact && runtime && head && instruction(task)
  if(!identity){histories.delete(flow);return}
  let history=histories.get(flow)
  if(!history || history.runtime!==runtime || history.identity!==identity ||
     history.head.document!==head.document || !same(history.head,head)){
    history={runtime,identity,head,members:new Map()}
    histories.set(flow,history)
  }
  const selected=(document??null)===head.document
  if(selected){
    capture.primary=true
    // Newest direct comparison first. A result on the basis itself is not
    // evidence of having revisited a later edit.
    capture.income=[...history.members.values()].reverse().find(x=>x.basis_revision<head.revision)
  }
  capture.follow=ctx=>{
    if(histories.get(flow)!==history || !same(head,history.head))return
    const current=primary(ctx.entry),{operation,scope,capture:active}=ctx
    if(!current || current.document!==head.document || !ctx.study?.followup || runtime!==ctx.runtime ||
       operation?.unconfirmed?.length || operation?.older_in_task_unverified ||
       instruction(ctx.assistant.task(ctx.agent)?.task)!==identity){
      histories.delete(flow)
      return
    }
    if(!selected || !operation || !same(scope.target,current) || scope.target.role!=='primary' ||
       ['preview','not_sent','rejected','unknown','unchanged'].includes(operation.outcome))return
    const changed=operation.kind==='edit' && operation.outcome==='committed' && ctx.recorded===true &&
      same(head,ctx.previous) && current.revision===head.revision+1 && same(ctx.result,current)
    if(!same(current,head) && !changed){
      histories.delete(flow)
      return
    }
    if(changed)history.head=current
    const members=history.members
    const row=active.rows?.impact
    if(active.rechecking && !changed && members.get(key(active.rechecking))===active.rechecking){
      const position=key(active.rechecking)
      if(row?.reason==='income_recheck' && same(row,current) && checkedRun(ctx,row) &&
         active.notes?.(row)!==false){
        active.confirmedIncome=true
        members.delete(position)
        members.set(position,active.rechecking)
      }else if(!active.rechecked && active.checkedHead && same(active.checkedHead,current) &&
        (!scope.run || scope.run.relation==='current' && scope.run.state==='settled' &&
        scope.run.calculation_status==='complete' && ctx.entry.primary.run===scope.run.run_id)){
        // A fresh read could not reproduce the basis. Removal never asserts a fix.
        members.delete(position)
      }
    }
    const ref=active.locator
    if(!ref || row?.reason!=='income_dependency' || !same(row,current))return
    if(row.run_id){
      const data=ctx.diagnostic?.result?.data
      const prior=row.facts.previous
      if(!checkedRun(ctx,row) || ctx.diagnostic.run_id!==row.run_id || data?.status!=='compared' ||
         !prior || !Object.keys(prior).every(k=>data.previous?.[k]===prior[k]))return
    }else if(!changed || !same(row.facts.previous,head))return
    const position=key(ref)
    const old=members.get(position)
    if(old && old.dependency_sha256===ref.dependency_sha256 && old.members_sha256===ref.members_sha256)return
    members.delete(position)
    if(members.size>=4)members.delete(members.keys().next().value)
    members.set(position,ref)
  }
}
