// Narrow views over authorized receipts. These never read the live session,
// re-run diagnostics or infer trigger eligibility from a declaration.
import {available as count,validHash} from './controller.mjs'
import {coreReview} from './core-review.mjs'
import {supportsEvidence} from './evidence-query.mjs'

const id=x=>typeof x==='string' && x.length>0 && x.length<=128 && !/[\p{C}]/u.test(x)
const doc=t=>t.document===null?{}:{document:t.document}
const candidate=args=>({tool:'gs_candidate',args})
function review(hello,t,run_id,request) {
  if(!Array.isArray(hello?.methods) || !hello.methods.includes('artifact.review'))return
  const raw=Array.isArray(hello.features) && hello.features.includes('artifact.review.observations.v1')
  return {tool:'gs_review_result',args:{...doc(t),run_id,...(request && (raw || !request.resource)?{request}:{})}}
}
const item=(basis,kind,state,facts,read)=>({basis,items:[{kind,state,facts,...(read?{read}:{})}]})
const validHead=t=>['snapshot','receipt'].includes(t?.basis) && count(t.revision) && t.revision>0 && validHash(t.input_sha256)
const matches=(t,r)=>validHead(t) && t.revision===r.revision && t.input_sha256===r.input_sha256

function route(t,r,hello) {
  const e=r.damage_entry
  const g=Array.isArray(e?.groups)?e.groups[0]:null
  if(e?.scope!=='new_formula_routes' || e.acceptance_effect!=='none' || !g ||
     !['classic','transformative','lunar','stellar'].includes(g.system) ||
     !['ordinary','additive','amplify','default_layers','explicit_factor','fixed_layers','dynamic','constant','unresolved'].includes(g.mode) ||
     !count(g.declarations) || !g.declarations || !id(g.first) ||
     !/^\/(?:manual_template\/hits|mechanics_model\/special_reaction_events)\/(?:0|[1-9]\d{0,8})$/.test(g.first))return
  const facts={system:g.system,mode:g.mode,declarations:g.declarations,first:g.first}
  if(['level','scaling','profile'].includes(g.base))facts.base=g.base
  if(Number.isFinite(g.factor))facts.factor=g.factor
  if(count(g.layers))facts.layers=g.layers
  if(typeof e.elemental_model==='boolean')facts.elemental_model=e.elemental_model
  if(typeof e.special_model==='boolean')facts.special_model=e.special_model
  const read=hello?.methods?.includes('candidate.read')?
    candidate({...doc(t),action:'read',expected_revision:t.revision,request:{pointer:g.first}}):undefined
  return item('current_input','damage_route',g.mode==='unresolved'?'unknown':'declared',facts,read)
}

function savedExample(t,run,r,hello) {
  const {damage,energy}=coreReview(r.execution,r.input)??{}
  const a=energy?.actors[0]
  // A single-omission result is a sensitivity, not proof that the source
  // is invalid, nor a sum of deficits across actors.
  if(a && id(a.character)){
    const {character,credit_t,cast_t,at_start,threshold,without,deficit,source,log_index}=a
    return item('saved_calculation','resource_credit','observed',
      {character,credit_t,cast_t,at_start,threshold,without,deficit,source,log_index,
        test:'passed_action_start_single_omission'},
      review(hello,t,run.run_id,{resource:'calculated',pointer:'/result/rotation_check/event_log/'+log_index}))
  }
  if(!damage)return
  const {system,rows,amount,sample,ranges}=damage
  const h=r.execution.damage_examples.examples[0].sample
  const facts={system,rows,amount,one_hit_index:h.hit_index,t:sample.t,expected:sample.expected,zones:sample.zones,ranges}
  if(id(sample.character))facts.character=sample.character
  const read=supportsEvidence(hello,'damage')?
    candidate({action:'diagnostics',...doc(t),expected_revision:t.revision,
      request:{view:'evidence',topic:'damage',run_id:run.run_id,hit_index:h.hit_index}}):
    review(hello,t,run.run_id,damage.read)
  return item('saved_calculation','damage_sample','observed',facts,read)
}

function sources(r) {
  const p=r.publication_review,s=r.panel_review
  if(p?.basis!=='current_database_loadout' || p.acceptance_effect!=='none' ||
     !count(p.notice_count) || !count(p.unresolved) || !(p.unresolved || p.notice_count))return
  const facts={unresolved:p.unresolved,requires_usage_confirmation:p.notice_count,permission:'not_evaluated'}
  if(['changed','matched','unavailable','no_selection'].includes(s?.status))facts.panel_source=s.status
  const h=r.task_review?.host_turns
  if(h && count(h.total) && validHash(h.latest_text_fingerprint)){
    facts.turn_count=h.total
    facts.latest_text_fingerprint=h.latest_text_fingerprint
    facts.latest_verified=h.latest_status==='verified'
  }
  return item('current_input','equipment_source',p.unresolved?'unknown':'declared',facts,candidate({action:'task'}))
}

function sampleLink(t,run,r,hello) {
  if(!id(run?.run_id) || r.run_id!==run.run_id || r.state!=='settled' ||
      r.calculation_status!=='complete' || r.qualification?.can_accept!==true ||
      !validHash(r.receipt?.result_fingerprint) || run.result_fingerprint!==r.receipt.result_fingerprint ||
      !validHash(r.input_sha256) || r.input_sha256!==run.input_sha256 ||
      run.input_revision!==r.input_revision || !count(run.input_revision) || !run.input_revision ||
      ['detached','other_run'].includes(run.relation))return
  const read=review(hello,t,run.run_id)
  if(!read)return
  // This remains useful for a named or historical run without assuming it
  // belongs to the current main draft. Request the immutable report by ID.
  return item('saved_calculation','damage_sample','unknown',
    {scope:'run_only',sample:'open_saved_report',
      ...(count(r.summary?.reported_hits)?{reported_hits:r.summary.reported_hits}:{})},read)
}

export function projectEvidence({name,args={},result:r,scope,operation,hello,flags,out={}}) {
  const t=scope?.target,run=scope?.run
  if(flags?.evidence===false || !t || t.document!==(args.document??null) || !r || r.operation?.code ||
     args.preview || args.request?.arguments?.preview || r.edit_status==='preview')return
  if(name==='gs_run' && args.action==='get' && args.run_id===r.run_id || name==='gs_calculate' && !args.plan){
    if(!out.core_review)return sampleLink(t,run,r,hello)
    return
  }
  if(name==='gs_review_result'){
    const e=r.effect_evidence
    if(!out.effect_evidence && validHash(r.artifact_sha256) && e?.scope==='one_saved_example' &&
       e.origin==='engine_formula' && e.run_id===args.run_id && e.run_id===run?.run_id &&
       id(e.event_id) && count(e.hit_index) && id(e.character) && Number.isFinite(e.t) && count(e.modifier_count)){
      const {hit_index,character,t:time,event_id,modifier_count}=e
      return item('saved_calculation','effect_use','observed',
        {hit_index,character,t:time,event_id,modifier_count,scope:'one_saved_example'},
        review(hello,t,e.run_id,{view:'damage_explanations',filters:{event_id},limit:1}))
    }
    return
  }
  if(name!=='gs_candidate' || !matches(t,r))return
  if(operation?.outcome==='committed' && !out.damage_entry)return route(t,r,hello)
  if(args.action!=='progress' || r.fallback || args.expected_revision!=null && args.expected_revision!==t.revision)return
  const publication=sources(r)
  const basis=r.task_review?.report_basis
  if(run?.relation==='current' && run.state==='settled' && run.calculation_status==='complete' &&
      run.calculation_currency==='current' && r.run?.can_accept===true && run.run_id===r.run.run_id &&
      !r.run.evidence_error && !basis?.evidence_error &&
      (basis?.calculation_status==null || basis.calculation_status==='complete') &&
      (basis?.calculation_currency==null || basis.calculation_currency==='current') &&
      validHash(run.result_fingerprint) && run.result_fingerprint===r.task_review?.report_basis?.result_fingerprint &&
      r.task_review?.report_basis?.binding==='bound' && r.execution){
    return savedExample(t,run,r,hello)??publication
  }
  return publication
}
