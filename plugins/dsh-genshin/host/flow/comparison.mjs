// Optional tool data only. Project one observed change from the existing receipt.
// No reads, searches, edits, eligibility decisions or score comparisons here.
import {available,changeFacts,validHash} from './controller.mjs'

const object=x=>x!==null && typeof x==='object' && !Array.isArray(x)
const id=x=>typeof x==='string' && x.length<=128 && /^[\p{L}\p{N}_.:-]+$/u.test(x)
const finite=Number.isFinite
const positive=n=>available(n) && n>0
const doc=target=>target.document===null?{}:{document:target.document}
const candidate=args=>({tool:'gs_candidate',args})
const matches=(t,r)=>t.revision===r?.revision && t.input_sha256===r.input_sha256
const sameRun=(t,r)=>r?.relation==='current' && id(r.run_id) && r.input_revision===t.revision &&
  r.input_sha256===t.input_sha256 && r.state==='settled' &&
  (r.calculation_currency==null || r.calculation_currency==='current')

// Link only to this reply's immutable page. Reissuing a trial would run the engine.
function pageAt(out,t,pointer) {
  const page=out?.reply_page,next=page?.next
  if(page?.tool!=='gs_candidate' || !validHash(page.sha256) || next?.action!=='reply_page' ||
     (next.document??null)!==t.document || !id(next.request?.id))return {}
  return {read:candidate({action:'reply_page',...doc(t),request:{id:next.request.id,pointer}})}
}

const revisionIssues=new Set(['different_plan','previous_input_unavailable','previous_not_comparable',
  'previous_unverified','no_earlier_complete_in_last_32'])
const revisionCounts=['resource_sample_changed','unpaired_execution','actor_input_changed','window_changed',
  'cutoff_crossed','declared_cutoff_crossed','declared_time_changed','event_type_changed','action_identity_changed',
  'relative_time_changed','action_moved','hit_moved','hit_offset_changed','hit_binding_changed']

function revision(t,run,response) {
  const data=response?.result?.data
  if(!sameRun(t,run) || !matches(t,response) || response.run_id!==run.run_id ||
     response.source!=='saved_calculation' || response.matches_current_revision!==true ||
     response.state!=='settled' || !validHash(response.artifact_sha256) || response.writes!==false ||
     response.result?.code!==0 || data?.view!=='revision_review' || data.acceptance_effect!=='none')return
  const {status,previous:p,counts}=data
  const base={kind:'revision',source:'revision_review',status}
  if(status==='current_incomplete'){
    const failure=data.failure
    return {...base,issue:{reason:status,...(id(data.issue?.code)?{code:data.issue.code}:{}),
      ...(finite(failure?.t)?{t:failure.t}:{}),...(finite(failure?.deficit) && failure.deficit>0?{deficit:failure.deficit}:{})}}
  }
  if(run.calculation_status!=null && run.calculation_status!=='complete')return
  if(revisionIssues.has(status))return {...base,issue:{reason:status}}
  if(status!=='compared' || !positive(p?.revision) || p.revision>=t.revision ||
     !validHash(p.input_sha256) || !id(p.run_id) || p.run_id===run.run_id ||
     !object(counts) || !Object.values(counts).every(available))return

  // Totals span every page. The compact automatic receipt can omit items.
  const facts=changeFacts({...data,items:[]})
  if(!facts)return
  const change={unpaired_hit:facts.unpaired,reaction_changed:facts.reactions,formula_refs_changed:facts.refsChanged}
  if(available(facts.bothChanged) || !facts.refsChanged)change.hit_amount_changed=facts.changed
  else change.hit_amount_total_unknown=true
  if(available(facts.bothChanged))change.hit_amount_and_refs_changed=facts.bothChanged
  for(const key of revisionCounts)if(counts[key]>0)change[key]=counts[key]
  return {...base,baseline:{revision:p.revision,input_sha256:p.input_sha256,run_id:p.run_id,
    same_input_bytes:p.input_sha256===t.input_sha256},change,
    read:candidate({action:'diagnostics',...doc(t),expected_revision:t.revision,
      request:{view:'revision_review',run_id:run.run_id,limit:8}})}
}

const bounds=new Set(['aggregate_capacity_exceeded','substat_capacity_exceeded',
  'shared_slot_capacity_exceeded','initial_line_capacity_exceeded'])
const panelReasons=new Set(['selection_unverified','revision_unverified','invalid_evidence','history_limit','receipt_missing'])
function panel(t,p,out) {
  if(!Array.isArray(p?.characters) || p.characters.length>4)return
  const base={kind:'panel',source:'panel_review'}
  // An impossible declared request does not prove what was used in a formula.
  if(Array.isArray(p.declared_roll_conflicts)){
    const conflict=p.declared_roll_conflicts.find(x=>x?.basis==='declared_reference_request' &&
      x.acceptance_effect==='none' && id(x.character) && bounds.has(x.issues?.[0]?.code))
    if(conflict)return {...base,issue:{actor:conflict.character,basis:conflict.basis,reason:conflict.issues[0].code}}
  }
  const rows=p.characters
  for(const [index,row] of rows.entries()){
    if(row?.state!=='changed' || !id(row.id) || !positive(row.selection_revision) ||
       row.selection_revision>t.revision || !validHash(row.selection_input_sha256) ||
       (row.selection_revision===t.revision && row.selection_input_sha256!==t.input_sha256))continue
    const change={}
    if(['changed','missing'].includes(row.source_state))change.source_state=row.source_state
    if(['changed','version_changed','identity_changed','identity_missing'].includes(row.equipment_state))
      change.equipment_state=row.equipment_state
    // A panel field that appeared/disappeared is encoded as null by the
    // worker. Keep that distinction from a present field explicitly set to 0.
    const diff=Array.isArray(row.differences) && row.differences.find(d=>id(d?.stat) &&
      (finite(d.selected) || d.selected===null) && (finite(d.current) || d.current===null) &&
      d.selected!==d.current)
    if(diff)change.example={stat:diff.stat,selected:diff.selected,current:diff.current}
    if(!Object.keys(change).length)continue
    const baseline={actor:row.id,selection_revision:row.selection_revision,selection_input_sha256:row.selection_input_sha256}
    // Budget comes from the selection receipt, never the later edited panel.
    if(finite(row.budget?.used) && row.budget.used>=0)baseline.selection_rolls_used=row.budget.used
    return {...base,status:'changed',baseline,change,...pageAt(out,t,'/panel_review/characters/'+index)}
  }
  const missing=rows.find(x=>x?.state==='unavailable' && id(x.id) && panelReasons.has(x.reason))
  if(missing)return {...base,status:'unavailable',issue:{actor:missing.id,reason:missing.reason}}
  if(p.status==='no_selection' && p.selected_count===0 && rows.length && rows.every(x=>x?.state==='no_selection'))
    return {...base,status:'no_selection',issue:{reason:'no_selection',observed_actors:rows.length}}
}

function draft(data) {
  if(data?.scope!=='declared_only' || data.income_changed!==true && data.energy?.income_changed!==true)return
  const opening=data.energy?.opening_status
  return {kind:'draft',source:'objective_draft',change:{scope:'declared_only',income_changed:true,
    ...(['passed','failed','not_verified'].includes(opening)?{opening_status:opening}:{})}}
}

const objectiveReasons=new Set(['input_unavailable','window_unverified','database_unverified','no_candidate',
  'no_trial','comparison_unverified','trial_changed','baseline_unverified','no_comparable_trial',
  'timeout','cancelled','trial_unavailable'])

function trialScope(actor,window,comparable,proposed) {
  if(!id(actor) || !finite(window) || window<=0 || !positive(comparable) ||
     !positive(proposed) || proposed>4 || comparable>proposed)return
  return {actor,window,comparable,proposed,scope:'conditional_team_comparison',cost:'same_total_rolls'}
}

// A conditional comparison has already been scored by the worker. Repeat
// neither its winner nor a rounded score as a claim about the current run.
function objective(data,query) {
  if(data.contract!=='dsh-objective-trials-v1')return
  const {status,reason,actor,window,trials,baseline}=data
  const base={kind:'trial',source:'objective_trials',status}
  if(status!=='compared'){
    if(['inconclusive','skipped','cancelled'].includes(status) && objectiveReasons.has(reason))
      return {...base,issue:{reason}}
    return
  }
  if(!Array.isArray(trials) || !trials.length || trials.length>4 ||
     !validHash(data.source_input_fingerprint) || baseline?.id!=='baseline' || baseline.status!=='comparable' ||
     (query.actor!==undefined && query.actor!==actor) || (query.window!==undefined && query.window!==window) ||
     trials.some(x=>!['comparable','excluded'].includes(x?.status)))return
  const change=trialScope(actor,window,trials.filter(x=>x.status==='comparable').length,trials.length)
  if(change)return {...base,baseline:{id:'baseline',source_input_fingerprint:data.source_input_fingerprint},change}
}

function testedCopies(data,query,t,out) {
  if(data.contract!=='genshin-energy-trials-v1' || !validHash(data.source_input_fingerprint) ||
     !['completed','cancelled'].includes(data.status))return
  const requested=query.trials
  if(!Array.isArray(requested) || !requested.length || requested.length>64 ||
     requested.some(x=>typeof x?.id!=='string' || x.id==='baseline'))return
  const ids=requested.map(x=>x.id)
  if(query.include_baseline!==false)ids.unshift('baseline')
  const {trials,completed,not_tested_ids:pending}=data
  if(data.requested!==ids.length || new Set(ids).size!==ids.length || !Array.isArray(trials) ||
     !available(completed) || !Array.isArray(pending) || completed+pending.length!==ids.length ||
     pending.some((v,i)=>v!==ids[completed+i]) || trials.length!==completed+(data.status==='cancelled'?1:0) ||
     (data.status==='completed')!==!pending.length ||
     trials.some((x,i)=>x?.id!==ids[i] || (i<completed?!['tested','incomplete'].includes(x.status):x.status!=='cancelled')))return
  const base={kind:'trial',source:query.view,status:data.status}
  if(trials[0]?.id==='baseline'){
    if(trials[0].input_fingerprint!=null && trials[0].input_fingerprint!==data.source_input_fingerprint)return
    base.baseline={id:'baseline',source_input_fingerprint:data.source_input_fingerprint}
  }
  // A tested copy may have failed before it could produce a score. Only
  // inspect returned rows. Never turn a missing score into zero or rank it.
  let issue,read
  const change={scope:'tested_copies_only',requested_variants:requested.length,reported_scores:0}
  if(pending.length)change.not_tested_variants=pending.filter(v=>v!=='baseline').length
  for(const [i,row] of trials.entries()){
    const scored=row.status==='tested' && finite(row.tested_damage_summary?.total_damage)
    if(row.id!=='baseline' && scored)change.reported_scores++
    if(object(row.roll_costs) && Object.keys(row.roll_costs).length)change.cost='declared_only'
    if(issue)continue
    const gap=Array.isArray(row.energy?.bursts) && row.energy.bursts.find(
      x=>x?.status==='failed' && finite(x.t) && finite(x.deficit) && x.deficit>0)
    if(!gap && scored)continue
    issue={index:i,...(id(row.id)?{trial:row.id}:{}),status:row.status,score_reported:scored}
    if(gap)Object.assign(issue,{reason:'insufficient_energy',t:gap.t,deficit:gap.deficit,
      ...(id(gap.character)?{actor:gap.character}:{})})
    read=pageAt(out,t,'/result/data/trials/'+i)
  }
  return {...base,change,...(issue?{issue,...read}:{})}
}

function diagnostics(t,run,query,result,out) {
  if(query?.view==='revision_review'){
    if(query.run_id!=null && query.run_id!==result.run_id)return
    return revision(t,run,result)
  }
  const data=result.result?.data
  if(result.source!=='current_input_trial' || result.run_id!=null || result.writes!==false ||
     result.result?.code!==0 || data?.acceptance_effect!=='none' || !query)return
  if(query.revision!=null && query.revision!==t.revision ||
     query.input_sha256!=null && query.input_sha256!==t.input_sha256)return
  if(query.view!=='energy_source_trial' && query.run_id!=null)return
  if(query.view==='objective_draft' && data.view===query.view)return draft(data)
  if(data.candidate_effect!=='none' || data.authority!=='advisory_only')return
  if(query.view==='objective_trials' && data.view===query.view)return objective(data,query)
  if(['energy_trials','input_trials'].includes(query.view))return testedCopies(data,query,t,out)
  if(query.view==='energy_source_trial' && data.trials?.length===1 &&
     id(result.reference_run_id) && validHash(result.reference_artifact_sha256) &&
     (query.run_id==null || query.run_id===result.reference_run_id)){
    const item=testedCopies(data,{view:query.view,include_baseline:false,trials:data.trials},t,out)
    if(item)return {...item,reference_run_id:result.reference_run_id}
  }
}

export function projectComparison({name,args,result,scope,out,flags,diagnostic}) {
  const t=scope?.target,run=scope?.run
  if(flags?.comparison===false || !args || !result || result.operation?.code || result.code ||
     args.preview || args.request?.arguments?.preview || result.edit_status==='preview' ||
     !['snapshot','receipt'].includes(t?.basis) || t.document!==(args.document??null) ||
     !positive(t.revision) || !validHash(t.input_sha256))return
  const choice=out?.objective_check
  const attached=choice?.revision===t.revision && !choice.partial &&
    (!scope.primary || scope.primary.document===t.document && matches(t,scope.primary))
  if(name==='gs_candidate'){
    if(!matches(t,result))return
    if(['progress','diagnostics'].includes(args.action) && args.expected_revision!=null &&
       args.expected_revision!==t.revision)return
    if(args.action==='progress')return panel(t,result.panel_review,out)
    if(args.action==='diagnostics')return diagnostics(t,run,args.request,result,out)
    if(attached && !result.no_op && (result.writes!==false || args.action==='preflight'))return draft(choice)
    return
  }
  if(!(name==='gs_calculate' && !args.plan || name==='gs_run' && args.action==='get' && args.run_id===result.run_id) ||
     !sameRun(t,run) || run.run_id!==result.run_id || result.input_revision!==t.revision ||
     result.input_sha256!==t.input_sha256 || result.state!=='settled' || result.calculation_status!=='complete' ||
     result.qualification?.can_accept!==true || !validHash(result.receipt?.result_fingerprint) ||
     run.result_fingerprint!=null && run.result_fingerprint!==result.receipt.result_fingerprint)return
  const reviewed=revision(t,run,diagnostic)
  if(reviewed?.change)return reviewed
  if(attached && choice.scope==='conditional_team_comparison'){
    const change=trialScope(choice.actor,choice.window,choice.comparable,choice.proposed)
    if(change)return {kind:'trial',source:'objective_trials',baseline:{id:'baseline'},change}
  }
  return reviewed
}
