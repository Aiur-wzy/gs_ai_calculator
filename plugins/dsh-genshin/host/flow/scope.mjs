// Read-only projections of one already authorized call. The caller owns the task,
// transport, mode and runtime checks. Nothing in this file grants review authority.
import {available,validHash} from './controller.mjs'
import {pilotTopic,validPilotPage} from './pilot-protocol.mjs'

const roles=new Set(['primary','comparison','trial'])
const edits=new Set(['edit','import','new_board','new_plan','prepare','receive','restore','patch'])
const authoring=new Set(['arrange','fill','author'])
const inspections=new Set(['summary','progress','read','preflight','compose','validate_board',
  'assemble_attack','assemble_periodic','diagnostics'])
const states=new Set(['queued','running','cancelling','failed','cancelled','settled'])
const currencies=new Set(['current','no_current_calculation','calculation_scope_unverified',
  'calculation_database_changed','calculation_policy_changed','calculation_input_unverified','calculation_result_mismatch'])
const decisions=new Set(['not_submitted','waiting_for_user','applied','applying','returned','stale','expired',
  'abandoned','dismissed','unverified'])
const reasons=new Set(['partial_not_authorized','checks_missing','diagnostic_only','run_pending','review_ready',
  'flow_head_changed','stale_revision','operation_conflict','candidate_file_not_observed','candidate_file_changed'])
const id=x=>typeof x==='string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(x)
const slot=x=>x===null || typeof x==='string' && x.length<=100 && !!x.trim()
const validInput=x=>available(x?.revision) && x.revision>0 && validHash(x.input_sha256)
const failed=x=>!!(x?.operation?.code || x?.result?.code || x?.code)
const preview=(a,r)=>a.preview===true || a.request?.arguments?.preview===true || r?.edit_status==='preview'
const unchanged=r=>r?.no_op===true || r?.edit_status==='no_op' || r?.operation?.data?.edit_status==='no_op'

function kind({name,args:a={},result:r,attemptedEdit}) {
  switch(name){
    case 'gs_calculate':return 'submit_run'
    case 'gs_run':return a.action==='cancel'?'cancel_run':'read'
    case 'gs_review_result':return 'read'
    case 'gs_review_handoff':return ['request','action_status'].includes(a.action)?'action':'handoff'
    case 'gs_candidate':
      if(a.action==='focus')return 'focus'
      if(a.action==='research')return ['describe','list'].includes(a.request?.operation)?'read':'action'
      if(a.action==='assist'){
        if(a.request?.describe || !a.request?.name)return 'read'
        if(a.request.name==='gs_record_finding')return 'action'
        return attemptedEdit || r?.writes===true || preview(a,r) || unchanged(r)?'edit':'read'
      }
      if(a.action==='author' && a.request?.kind==='catalog')return 'read'
      if(edits.has(a.action)||authoring.has(a.action))return 'edit'
      if(inspections.has(a.action)||['task','documents','history'].includes(a.action))return 'read'
  }
}

function registration({entry,document,args={}}) {
  const key=document??args.document??null
  const rows=entry?.row?.task?.records
  const records=Array.isArray(rows)?rows:[]
  const targets=records.filter(x=>x?.document===key)
  const chosen=records.filter(x=>x?.role==='primary' && slot(x.document))
  const primary=chosen.length===1?chosen[0]:undefined
  return {key,primary,target:targets.length===1?targets[0]:undefined}
}

function editOutcome(a,r,dispatched) {
  if(preview(a,r))return 'preview'
  if(unchanged(r))return 'unchanged'
  // candidate.change and candidate.edit return the new hash but may omit
  // writes. Only these methods have a known +1 receipt without a commit flag.
  const initial=['new_board','new_plan'].includes(a.action)
  const expected=a.expected_revision??(initial?0:undefined)
  const advanced=available(expected) && r.revision===expected+1
  const explicit=r.writes===true || r.edit_status==='committed'
  if(dispatched!==false && validInput(r) && r.writes!==false &&
     (expected===undefined || advanced) && (explicit || edits.has(a.action) && advanced))return 'committed'
  return validInput(r) || r.writes===false?'observed':'unknown'
}

function outcome(ctx,k) {
  const {args:a={},result:r,error,dispatched,recorded}=ctx
  if(error){
    if(error.details?.writes===false)return 'rejected'
    return k!=='read' && dispatched===false?'not_sent':'unknown'
  }
  if(!r)return 'unknown'
  if(failed(r))return 'rejected'
  if(k==='read' || a.action==='status' || a.action==='action_status')return 'observed'
  if(k==='edit')return editOutcome(a,r,dispatched)
  if(k==='focus'){
    const {primary,target}=registration(ctx)
    return recorded===true && roles.has(r.role) && a.request?.role===r.role && target?.role===r.role &&
      (r.role!=='primary' || primary===target)?'selected':'unknown'
  }
  if(k==='action'){
    if(preview(a,r))return 'preview'
    return r.writes===true || r.ticket || r.state==='awaiting_user' || r.status==='queued_for_user'?
      'acknowledged':'observed'
  }
  if(k==='handoff'){
    if(r.submitted===false)return r.state==='review_limited'?'rejected':'not_sent'
    if(!decisions.has(r.document_state) || !id(r.run_id))return 'unknown'
    if(a.action==='draft'?r.run_id!=='draft-'+a.revision || !r.draftOnly:r.run_id!==a.run_id)return 'unknown'
    return dispatched===false?'observed':'acknowledged'
  }
  return id(r.run_id) && states.has(r.state) && (k!=='cancel_run' || r.run_id===a.run_id)?'acknowledged':'unknown'
}

export function describeOperation(ctx) {
  const type=kind(ctx)
  if(!type)return
  const {result:r,error,args:a={}}=ctx
  const status=outcome(ctx,type)
  const op={kind:type,outcome:status}
  const receipt=a.action==='progress' && r?.fallback?r.summary:r
  const revision=receipt?.input_revision??receipt?.revision
  if(!error && available(revision) && !['rejected','preview','unknown'].includes(status))op.revision=revision
  const reason=error?.code??r?.reason??r?.state
  if(reasons.has(reason))op.reason=reason
  if(!error && type==='handoff' && decisions.has(r?.document_state))op.document_state=r.document_state
  return op
}

// A slot's last recorded version, the input inspected now and an older run
// need not have the same revision. Never use a historical run to move the head.
function reference(document,record,previous,seen,basis) {
  const out={document,basis:'request'}
  if(roles.has(record?.role))out.role=record.role
  const copies=[record,previous?.document===document?previous:null].filter(x=>available(x?.revision) && x.revision>0)
  if(validInput(seen) || seen?.revision===0 && seen.input_sha256===null)copies.push(seen)
  if(!copies.length)return out
  const revision=Math.max(...copies.map(x=>x.revision))
  const hashes=new Set(copies.filter(x=>x.revision===revision).map(x=>x.input_sha256??x.sha).filter(validHash))
  if(hashes.size>1)return out
  out.revision=revision
  if(hashes.size)out.input_sha256=hashes.values().next().value
  out.basis=copies.includes(seen) && seen.revision===revision?basis:'record'
  return out
}

function evidenceItem(item,q,stored) {
  const facts=item?.facts
  if(!facts || typeof facts!=='object' || Array.isArray(facts))return false
  if(q.actor!==undefined && facts.character!==q.actor &&
    !(q.topic==='energy' && !stored && facts.recipient===q.actor))return false
  switch(q.topic){
    case 'actions':
      return item.kind==='action_binding' && (q.action_id===undefined || q.action_id===facts.action_id) &&
        (['unknown','declared'].includes(item.state) || stored && item.state==='observed')
    case 'damage':
      return stored ? item.kind==='damage_sample' && item.state==='observed' && available(facts.hit_index) &&
        (q.hit_index===undefined || facts.hit_index===q.hit_index) :
        item.kind==='damage_route' && ['declared','unknown'].includes(item.state)
    case 'energy':
      return item.kind==='resource_credit' && (stored?item.state==='observed':['declared','assumed'].includes(item.state))
    default:return false
  }
}

function evidencePage(a,r) {
  const data=r.result?.data
  const pilot=pilotTopic(a.request)
  return (a.expected_revision===undefined || a.expected_revision===r.revision) &&
    data?.view==='evidence' && data.topic===a.request.topic && (pilot || ['actions','damage','energy'].includes(data.topic)) &&
    data.basis===r.source && data.acceptance_effect==='none' && available(data.checked) && Array.isArray(data.items) &&
    data.items.length<=(a.request.limit??4) && (!data.items.length || data.checked>0) &&
    (pilot?validPilotPage(a,r):data.items.every(item=>evidenceItem(item,a.request,r.source==='saved_calculation'))) &&
    (data.next_offset===undefined || available(data.next_offset) && data.next_offset===(a.request.offset??0)+data.items.length &&
      data.items.length>0)
}

// Use the same provenance contract for the explicit reader and its optional
// presentation. A missing worker receipt must never look like an empty page.
export function verifiedEvidencePage(a,r) {
  if(!validInput(r) || a.request?.view!=='evidence' || r.writes!==false ||
     r.result?.code!==0 || r.run_id!==a.request.run_id)return false
  return a.request.run_id!==undefined ? checkedDiagnostic(a,r) :
    r.source==='current_input' && evidencePage(a,r)
}

export function checkedDiagnostic(a,r) {
  // These views check matching_run before and after reading the saved result.
  // Evidence also requires an explicit run and a verified, complete calculation.
  const q=a.request
  if(!q || q.view!==r.result?.data?.view || r.result?.code!==0 || !validInput(r) ||
     r.source!=='saved_calculation' || r.matches_current_revision!==true || r.writes!==false ||
     r.state!=='settled' || !validHash(r.artifact_sha256) || !id(r.run_id) ||
     q.run_id!==undefined && q.run_id!==r.run_id)return false
  if(q.view==='evidence')return q.run_id===r.run_id && evidencePage(a,r) &&
    r.calculation_status==='complete' && r.calculation_currency==='current' && validHash(r.result_fingerprint)
  return q.view==='mechanic_review' || q.view==='revision_review'
}

function currentInput(ctx,snapshot) {
  const {name,args:a={},result:r}=ctx
  if(name!=='gs_candidate')return snapshot
  if(a.action==='progress')return r.fallback?r.summary:r
  if(a.action==='diagnostics'){
    if(checkedDiagnostic(a,r))return r
    if(a.request?.view==='evidence' && (a.request.run_id!==undefined || !evidencePage(a,r) ||
       r.result?.code!==0 || r.source!=='current_input'))return
    if(['current_input','current_input_trial'].includes(r.source) && r.writes===false && !r.run_id)return r
    return snapshot
  }
  if(a.action==='focus')return r
  if(inspections.has(a.action))return r
  if(kind(ctx)==='edit' && !preview(a,r) && !unchanged(r) && r.writes!==false)return r
}

function requestedRun(ctx,snapshot) {
  const {name,args:a={},result:r}=ctx
  if(name==='gs_calculate')return r
  if(name==='gs_candidate'){
    if(a.action==='progress')return r.run
    if(a.action==='focus' && outcome(ctx,'focus')==='selected' && r.role==='primary')return snapshot?.run
    if(a.action!=='diagnostics' || !['saved_calculation','run_failure'].includes(r.source) ||
      (a.request?.run_id!==undefined && r.run_id!==a.request.run_id))return
    return r
  }
  if(name==='gs_review_result'){
    // The view-based artifact projection may identify the run only through
    // its saved example. Its file digest is not a current-result fingerprint.
    const sample=r.effect_evidence
    if(sample?.run_id!==undefined && sample.run_id!==a.run_id)return
    if(r.run_id===undefined && id(sample?.run_id) && validHash(r.artifact_sha256) &&
       (sample.scope===undefined || sample.scope==='one_saved_example'))return {run_id:sample.run_id}
  }
  if(name==='gs_run' && a.action==='list' || r.run_id!==a.run_id)return
  if(name==='gs_review_handoff'){
    if(r.draftOnly || a.action==='draft' || r.document_state==='not_submitted' || r.calculation_state!=='accepted')return
  }
  return r
}

function runReference(ctx,target,snapshot) {
  const {name,args:a={},result:r,previous}=ctx
  const direct=name==='gs_calculate' && !!a.plan
  const row=requestedRun(ctx,snapshot)
  if(!id(row?.run_id))return
  const run={run_id:row.run_id,relation:direct?'detached':'unknown'}
  const revision=name==='gs_review_handoff' || a.action==='diagnostics'?row.revision:row.input_revision
  if(available(revision) && revision>0 && !direct)run.input_revision=revision
  if(validHash(row.input_sha256))run.input_sha256=row.input_sha256
  if(available(row.sequence))run.sequence=row.sequence
  if(states.has(row.state))run.state=row.state
  if(['complete','diagnostic'].includes(row.calculation_status))run.calculation_status=row.calculation_status
  if(currencies.has(row.calculation_currency))run.calculation_currency=row.calculation_currency
  const fromProgress=name==='gs_candidate' && a.action==='progress'
  const checked=fromProgress?r:snapshot
  const latest=checked?.run
  const fp=row.receipt?.result_fingerprint??row.result_fingerprint
  if(validHash(fp))run.result_fingerprint=fp
  if(direct || !available(run.input_revision) || !available(target.revision))return run
  if(run.input_revision<target.revision){
    run.relation=validHash(run.input_sha256) && run.input_sha256===target.input_sha256?'same_input_history':'history'
    return run
  }
  if(!validInput(target) || run.input_revision!==target.revision || run.input_sha256!==target.input_sha256 ||
     r.matches_current_revision===false ||
     previous?.document===target.document && previous.run===run.run_id && previous.sequence>run.sequence)return run
  if(a.action==='diagnostics' && checkedDiagnostic(a,r))run.relation='current'
  else if(a.action==='diagnostics' && a.request?.view==='evidence')return run
  if(!latest || !id(latest.run_id) || checked.revision!==target.revision || checked.input_sha256!==target.input_sha256 ||
     latest.input_revision!==target.revision || latest.input_sha256!==target.input_sha256)return run
  if(latest.run_id!==run.run_id)return {...run,relation:run.relation==='current'?'unknown':'other_run'}
  const basis=checked.task_review?.report_basis?.result_fingerprint
  if((basis && fp && basis!==fp) || latest.sequence>run.sequence ||
     ['artifact_sha256','state','calculation_status','calculation_currency'].some(key=>
       latest[key]!=null && row[key]!=null && latest[key]!==row[key]))return {...run,relation:'unknown'}
  if(validHash(basis))run.result_fingerprint=basis
  if(currencies.has(latest.calculation_currency))run.calculation_currency=latest.calculation_currency
  run.relation='current'
  return run
}

export function resolveScope(ctx) {
  const {args:a={},name,result:r,error,previous}=ctx
  const type=kind(ctx)
  if(!type || !r || error || type==='action' && name==='gs_review_handoff')return
  if(name==='gs_candidate' && (
    a.action==='research' && a.request?.operation==='describe' ||
    a.action==='assist' && (a.request?.describe || !a.request?.name) ||
    a.action==='author' && a.request?.kind==='catalog'))return
  const {key,primary,target}=registration(ctx)
  const scope={}
  if(primary)scope.primary=reference(primary.document,primary)
  if(name==='gs_candidate' && ['task','documents'].includes(a.action))return scope.primary?scope:undefined
  if(!slot(key) || (a.document!==undefined && a.document!==key))return
  const bound=ctx.snapshot
  // flow.evidence() has no document field and is scoped to the primary.
  const snapshot=bound && (bound.document===undefined?(!primary || primary.document===key):bound.document===key) &&
    !(name==='gs_calculate' && a.plan)?bound:undefined
  const edit=type==='edit' && (ctx.status?.operation?.outcome??editOutcome(a,r,ctx.dispatched))
  const seen=failed(r) || edit==='unknown'?undefined:currentInput(ctx,snapshot)
  const basis=edit==='committed'?'receipt':'snapshot'
  scope.target=reference(key,target,previous,seen,basis)
  if(primary && primary.document===key)scope.primary=scope.target
  if(!failed(r)){
    const run=runReference(ctx,scope.target,snapshot)
    if(run)scope.run=run
  }
  return scope
}
