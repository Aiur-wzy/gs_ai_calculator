// No extra requests. Keep short facts local to the tool invocation that
// produced them, outside the original receipt, review state and page store.
import {supportsPilot} from './pilot-protocol.mjs'
import {supportsMechanics} from './study.mjs'
import {validatedSourceLine,validZonePilot} from './sources.mjs'
import {validHash} from './controller.mjs'
import {trackIncome} from './income-followup.mjs'
import {unpackIncome,validLocator} from './impact.mjs'
import {requirementHint} from './requirements.mjs'

// A note can be edited without advancing the plan revision. An older
// progress response must not reinstate its advice after the note was updated.
// No note contents or persistent decisions are retained.
const revisions=new WeakMap()
export function newCapture(pilots,ticket,document,runtime,study,entry,task){
  const capture={pilots,study}
  try { trackIncome(capture,ticket,document,runtime,entry,task) } catch { /* Optional, scoped lead only. */ }
  if(!pilots.actions && !capture.follow)return capture
  let group=revisions.get(ticket.flow)
  if(!group || group.turn!==ticket.turn || group.runtime!==runtime){
    group={turn:ticket.turn,runtime,slots:new Map()}
    revisions.set(ticket.flow,group)
  }
  const key=document??null,slots=group.slots
  if(!slots.has(key)){
    if(slots.size>=16)slots.delete(slots.keys().next().value)
    slots.set(key,{note:-1})
  }
  const field=slots.get(key)
  capture.notes=row=>{
    const n=row?.task_revision
    if(!Number.isSafeInteger(n) || n<0 || slots.get(key)!==field || revisions.get(ticket.flow)!==group)return false
    if(n<field.note)return false
    field.note=n
    return true
  }
  return capture
}

export function pilotParams(hello,capture,method,params) {
  if(method==='candidate.preflight')
    return supportsMechanics(hello,capture?.pilots,capture?.study,method)?{...params,source_effects:true}:params
  if(!capture?.pilots || !hello?.methods?.includes(method) || !hello.features?.includes(method+'.pilot_facts.v1'))return params
  const topics=(method==='candidate.progress'?['requirements','sources']:
    method==='candidate.inspect' && params.action==='diagnostics' &&
    ['objective_draft','revision_review'].includes(params.request?.view)?['impact']:[])
    .filter(t=>supportsPilot(hello,capture.pilots,t))
  if(capture.study?.followup && hello.features.includes('candidate.progress.recheck.v1') &&
     hello.methods.includes('candidate.progress') && hello.features.includes('candidate.progress.pilot_facts.v1')){
    const income=capture.primary && supportsPilot(hello,capture.pilots,'impact') &&
      hello.features.includes('candidate.inspect.pilot_facts.v1') &&
      hello.features.includes('candidate.inspect.income_locator.v1')
    if(method==='candidate.progress'){
      const recheck={}
      if(topics.includes('requirements'))recheck.observation=true
      if(income && validLocator(capture.income)){
        capture.rechecking=capture.income
        recheck.income=capture.income
        topics.push('impact')
      }
      if(Object.keys(recheck).length)params={...params,recheck}
    }else if(income && topics.includes('impact'))params={...params,recheck:{locate_income:true}}
  }
  if(method==='candidate.progress' && topics.includes('sources') && supportsMechanics(hello,capture.pilots,capture.study,method))
    params={...params,source_effects:true}
  return topics.length?{...params,pilot_topics:topics}:params
}

export function splitPilots(reply,params,capture) {
  if(params?.recheck?.income && capture && reply?.revision>0 && validHash(reply.input_sha256))
    capture.checkedHead={revision:reply.revision,input_sha256:reply.input_sha256}
  if((params?.pilot_topics?.includes('requirements') || params?.recheck?.income) &&
     reply?.revision>0 && validHash(reply.input_sha256))
    capture?.notes?.(reply)
  if(!reply || !['pilot_facts','pilot_topics','source_effects','recheck'].some(k=>Object.hasOwn(reply,k)))return {body:reply}
  const {pilot_facts:rows,pilot_topics:ignored,source_effects:line,recheck:privateCheck,...body}=reply
  return {body,accept(){
    if(line && capture?.study?.mechanics && capture.pilots?.sources && params?.source_effects===true && !params.pilot_topics){
      try { capture.sourceLine=validatedSourceLine(line,body) } catch { /* Private line only. */ }
    }
    if(!capture?.pilots || !rows || typeof rows!=='object' || Array.isArray(rows))return
    for(const topic of params.pilot_topics??[]){
      try {
        let row=rows[topic]
        if(!row || row.revision!==body.revision || !validHash(row.input_sha256) ||
          row.input_sha256!==body.input_sha256 || topic==='requirements' && row.task_revision!==body.task_revision ||
          !['conflict','check','partial','unknown','changed'].includes(row.state) ||
          !row.facts || typeof row.facts!=='object' || Array.isArray(row.facts) ||
          Buffer.byteLength(JSON.stringify(row))>1024)continue
        if(row.run_id!==undefined){
          const run=body.run??body
          if(row.run_id!==run.run_id || run.state!=='settled' || row.artifact_sha256!==run.artifact_sha256 ||
             !validHash(row.artifact_sha256) || !validHash(row.result_fingerprint))continue
          if(body.run && (run.calculation_currency!=='current' || run.can_accept!==true ||
             run.calculation_status!=='complete' || row.result_fingerprint!==body.task_review?.report_basis?.result_fingerprint))continue
        }else if(body.run_id!==undefined)continue
        if(row.reason==='observed_zone_range' && (topic!=='sources' || params.source_effects!==true ||
            !capture.study?.mechanics || !capture.pilots.sources || !validZonePilot(row,body)))continue
        if(row.reason==='action_observation' || row.reason==='income_recheck' || 'income' in row.facts){
          if(!capture.study?.followup || !params.recheck || !Number.isSafeInteger(row.revision) || row.revision<1 ||
            ('artifact_sha256' in row)!==!!row.run_id || ('result_fingerprint' in row)!==!!row.run_id ||
            ('task_revision' in row)!==(row.reason!=='income_dependency') ||
            Object.keys(row).some(k=>!['revision','input_sha256','reason','state','facts','task_revision',
              'run_id','artifact_sha256','result_fingerprint'].includes(k)))continue
          const observed=row.reason==='action_observation'
          if(observed || row.reason==='income_recheck'){
            if(row.task_revision!==body.task_revision || !Number.isSafeInteger(row.task_revision) ||
              row.task_revision<0 || capture.notes?.(row)===false ||
              (body.run ? body.task_review?.report_basis?.binding!=='bound' ||
                 row.run_id!==body.run.run_id || body.run.input_revision!==row.revision ||
                 body.run.input_sha256!==row.input_sha256 || !body.execution : row.run_id!==undefined || observed))continue
          }
          if(observed){
            if(topic!=='requirements' || params.recheck.observation!==true || !requirementHint(row) ||
               !Number.isSafeInteger(body.execution.hit_count) || row.facts.hit_index>=body.execution.hit_count)continue
          }else{
            if(topic!=='impact')continue
            const decoded=unpackIncome(row,params.recheck,body.result?.data)
            if(!decoded)continue
            row=decoded.row
            if(row.reason==='income_recheck'){
              if(!capture.rechecking)continue
              capture.rechecked=true
            }else capture.locator=decoded.ref
          }
        }else if(topic==='impact' && (params.recheck?.income || capture.rechecked && row.reason!=='income_dependency'))continue
        capture.rows??={}
        capture.rows[topic]=row
      }catch{/* An optional candidate is not a domain failure. */}
    }
  }}
}
