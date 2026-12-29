import test from 'node:test'
import assert from 'node:assert/strict'
import {projectImpact,validImpactPage,validImpactQuery} from '../host/flow/impact.mjs'
import {harness,head,run,saved} from './draft-harness.mjs'
import {finishPilotPage} from '../host/flow/pilot-protocol.mjs'

const sha='f'.repeat(64), hash='d'.repeat(64), req={view:'evidence',topic:'impact',limit:4}
const previous={revision:8,input_sha256:hash}
const prior={...previous,run_id:'old',artifact_sha256:hash}
const target={revision:9,input_sha256:sha,document:'trial'}
const income={character:'x',weapon_id:1,mode:'average',event_id:'drop',action_id:'act',
  credit_id:'credit',credit_count:2,count:2,quantity:2.4,before:.8,after:.9}
const hit={source_type:'rule',source_id:'rule',character:'y',event_id:'event',hit_index:0,count:2,
  expected:34,amount:56,t:1.5,previous_count:2,paired:1,changed:1,previous_expected:12,previous_amount:18,previous_hit_index:3}
const row=(state,reason,facts)=>({kind:'impact',state,facts:{reason,...facts}})
const pilot=(state,reason,facts,saved=false)=>({revision:9,input_sha256:sha,state,reason,facts,
  ...(saved?{run_id:'new',artifact_sha256:hash,result_fingerprint:sha}:{})})
const ctx={name:'gs_candidate',args:{action:'patch'},scope:{target}}
function valid(items,saved=false,old=saved?prior:previous) {
  const run=saved?{run_id:'new'}:{}
  const basis=saved?'saved_calculation':'current_input'
  return validImpactPage({expected_revision:9,request:{...req,...run}},
    {revision:9,...run,result:{data:{view:'evidence',topic:'impact',basis,
      acceptance_effect:'none',previous:old,checked:items.length,items}}})
}

test('only the exact impact filter and anchored next page',()=>{
  assert(validImpactQuery(req,9))
  assert(validImpactQuery({...req,offset:4,anchor:hash,run_id:'r'},9))
  for(const extra of [{offset:1},{offset:2,anchor:'x'},{anchor:hash},{pair:hash},{limit:9},{run_id:''},
    {offset:true},{actor:'x'},{trials:[]},{previous},{topic:'sources'},{operations:[]}])
    assert.equal(validImpactQuery({...req,...extra},9),false)
  assert.equal(validImpactQuery(req,0),false)
})

test('verified input facts and saved hit identities remain separate',()=>{
  const observed=row('observed','effect_sample',hit)
  const declared=row('declared','income_dependency',income)
  assert(valid([declared]))
  assert(valid([declared,observed],true))
  assert(!valid([declared],false,{...previous,revision:6}))
  assert(!valid([observed]))
  assert(!valid([observed],true,{...prior,run_id:'new'}))
  assert(!valid([observed],true,{...prior,revision:9}))
  for(const bad of [{hit_index:1.2},{event_id:'\n'},{changed:2},{paired:3},{previous_amount:-1},
    {amount:2},{read:{tool:'write'}},{source_type:'unknown'}])
    assert(!valid([row('observed','effect_sample',{...hit,...bad})],true))
  assert(valid([row('unknown','effect_sample',{source_type:'rule',source_id:'r',event_id:'gone',
    character:'x',previous_count:1,previous_hit_index:0,previous_expected:8})],true))
  assert(valid([row('declared','source_changed',{source_type:'panel',source_id:'x',character:'x',
    field:'crit_rate',before:.1,after:.9}),row('declared','source_changed',{source_type:'energy_spawn',
    source_id:'s',count:2})]))
  const receipt={event_id:'take',character:'x',log_index:1,t:.5,gain:1,overflow:2,
    after_same_tick_start:true,spawn_id:'s',spawn_t:0,next_action_id:'b',next_action_t:1}
  assert(valid([row('observed','credit_timing',receipt)],true))
  assert(!valid([row('observed','credit_timing',{...receipt,next_action_t:0})],true))
})

test('hint has one bounded, read-only continuation and no implicit numeric recalculation',()=>{
  const info=pilot('check','income_dependency',{...income,previous})
  const hint=projectImpact(ctx,info)
  assert.deepEqual(hint.read,{tool:'gs_candidate',args:{document:'trial',action:'diagnostics',expected_revision:9,
    request:req}})
  assert.equal(hint.facts.quantity,2.4)
  for(const invalid of [{mode:'fixed'},{before:1.2,after:1},{before:.9},{actor:'fake'},{previous:null},
    {credit_count:0},{credit_count:1},{read:{tool:'write'}},{quantity:Infinity}])
    assert.equal(projectImpact(ctx,{...info,facts:{...info.facts,...invalid}}),undefined)
  for(const bad of [{revision:8},{state:'conflict'},{input_sha256:hash},{reason:'fake'}])
    assert.equal(projectImpact(ctx,{...info,...bad}),undefined)
  const evidence=pilot('changed','effect_sample',{...hit,previous:prior},true)
  const sample=projectImpact(ctx,evidence)
  assert.equal(sample.read.args.request.run_id,'new')
  assert.equal(sample.state,'changed')
  assert(!projectImpact(ctx,{...evidence,facts:hit}))
  const fallback=pilot('check','effect_sample',{source_type:'default_layers',source_id:'x',character:'x',
    count:1,expected:10,amount:10,event_id:'h',hit_index:1,t:23},true)
  assert.equal(projectImpact(ctx,fallback).state,'check')
  assert(!projectImpact(ctx,{...fallback,state:'conflict'}))
})

test('composition recovery is conditional, no automatic adoption on stale proofs',()=>{
  const context={...ctx,args:{action:'compose'},result:{...target,writes:false,result:{code:0,data:{
    context_fingerprint:hash,missing_inputs:[{code:'attribute_scope_unreviewed'},{code:'attribute_source_stale'},
      {code:'dependency_stale',binding_id:'known',part_id:'effect'}]}}}}
  const result=projectImpact(context)
  assert(result && result.read===undefined)
  assert.equal(result.facts.binding_id,'known')
  assert.equal(result.facts.dependencies,1)
  assert.equal(result.facts.attribute_sources,1)
  assert(result.facts.attribute_scope)
  assert(!projectImpact({...context,args:{action:'compose',preview:true}}))
  assert(!projectImpact({...context,result:{...context.result,revision:8}}))
  context.result.result.data.missing_inputs=[]
  assert(!projectImpact(context))
})

test('a preflight may identify the first expired source but cannot approve it',()=>{
  const issue={code:'missing_input',missing_inputs_total:11,
    first_missing_input:{code:'dependency_stale',path:'effect_bindings.x.parts.effect.dependencies'}}
  const context={...ctx,args:{action:'preflight',expected_revision:9},result:{...target,
    preflight:{preflight:{checks:{declared_energy:{status:'not_checked',first_issue:issue}}}}}}
  const hint=projectImpact(context)
  assert.equal(hint.facts.total,11)
  assert.deepEqual(hint.read,{tool:'gs_candidate',args:{action:'compose',document:'trial',expected_revision:9}})
  issue.first_missing_input.code='other'
  assert(!projectImpact(context))
  issue.first_missing_input.code='attribute_scope_unreviewed'
  context.args.expected_revision=8
  assert(!projectImpact(context))
})

// Exercise the registered tools, including the existing objective / revision
// reviews, without attaching any additional worker reads to normal calls.
const ask='从空白做一份拉表。全程40秒，普通60帧。指定动作顺序，按实际条件排轴和接球。争取全队期望伤害最高。'
const old={...previous,revision:head.revision-1}
const baseline={...prior,...old}
const support={scope:false,evidence:false,comparison:false,reminders:false}
async function registered(t,{flags=support,modify=()=>{},enabled=true}={}){
  const h=await harness(t,'flow',ask,undefined,flags,{actions:false,sources:false,impact:enabled})
  h.agent.status='running'
  const hello={methods:['candidate.preflight','candidate.progress','candidate.inspect','candidate.summary','run.get'],
    features:['objective_draft','mechanic_review','revision_review','evidence','evidence.impact','pilot_facts']
      .map(key=>'candidate.inspect.'+key+'.v1')}
  h.domain.hello=async()=>hello
  h.domain.runtimeIdentity=()=>hello
  const result_fingerprint=run('r').receipt.result_fingerprint
  const receipt={...head,run_id:'r',artifact_sha256:hash,result_fingerprint}
  const current={...head,run_id:'r',artifact_sha256:hash,writes:false,state:'settled',source:'saved_calculation',
    matches_current_revision:true}
  h.handlers['candidate.edit']=head
  h.handlers['candidate.preflight']={...head,preflight:{checks:{action_timing:{status:'passed'},declared_energy:{status:'passed'}}}}
  h.handlers['candidate.progress']={...head,run:{...run('r'),artifact_sha256:hash,can_accept:true,calculation_currency:'current'},
    task_review:{report_basis:{result_fingerprint}},
    execution:{hit_count:2,total_damage:4000,report_end:40,energy:{sources:{groups:[]}}},input:{resonance:{check:{}}}}
  h.handlers['candidate.inspect']=(_s,_m,{request:{view,run_id}})=>{
    const pack=(out,data,payload)=>{
      const reply={...out,result:{code:0,data:{view,...data}},...(payload?{pilot_facts:{impact:payload}}:{})}
      modify(reply,view)
      return reply
    }
    if(view==='objective_draft')return pack({...head,source:'current_input_trial',writes:false},{
      scope:'declared_only',facts:['已记录两次扣能。'],guidance:'对照实际接球。',acceptance_effect:'none'},
      {...head,state:'check',reason:'income_dependency',facts:{...income,previous:old}})
    if(view==='mechanic_review')return pack(current,{authority:'recorded_leads_only'})
    if(view==='revision_review')return pack(current,{status:'compared',previous:baseline,
      items:[],counts:{hit_amount_changed:1}},{...receipt,state:'changed',reason:'effect_sample',facts:{...hit,previous:baseline}})
    assert.equal(view,'evidence')
    const basis=run_id?'saved_calculation':'current_input'
    return pack(run_id?{...current,result_fingerprint,calculation_status:'complete',calculation_currency:'current'}:
      {...head,source:basis,writes:false},{basis,topic:'impact',checked:1,acceptance_effect:'none',
      previous:run_id?baseline:old,items:[run_id?row('observed','effect_sample',hit):row('declared','income_dependency',income)]})
  }
  const edit=()=>h.call('candidate',{action:'edit',plan:{},expected_revision:0})
  const probes=()=>h.calls.filter(c=>c[2]?.pilot_topics).map(c=>[c[2].request.view,c[2].pilot_topics])
  return {...h,hello,edit,probes}
}

for(const flags of [support,undefined])
test('registered tools return short impact facts during existing reads '+(flags?'alone':'with support'),async t=>{
  const h=await registered(t,{flags:flags??{scope:true,evidence:true,comparison:true,reminders:true}})
  const first=await h.edit()
  assert.equal(first.assistance?.hint?.facts.reason,'income_dependency')
  assert.equal(first.assistance.hint.read.args.expected_revision,head.revision)
  assert.equal(first.flow.calculation,'none')
  const submitted=await h.call('calculate',saved)
  assert.equal(submitted.assistance?.hint,undefined)
  const reviewed=await h.get()
  assert.equal(reviewed.flow.calculation,'current')
  assert.equal(reviewed.assistance?.hint?.facts.reason,'effect_sample')
  assert.equal(reviewed.assistance.hint.read.args.request.run_id,'r')
  assert.deepEqual(h.probes(),[['objective_draft',['impact']],['revision_review',['impact']]])
  assert.equal(h.calls.some(c=>c[2]?.request?.view==='evidence'),false)
  for(const out of [first,submitted,reviewed])assert(!JSON.stringify(out).includes('pilot_facts'))
  assert.equal((await h.get()).assistance?.hint,undefined)
  const inspected=await h.call('candidate',reviewed.assistance.hint.read.args)
  assert.equal(inspected.result.data.items[0].facts.changed,1)
  assert.equal(inspected.assistance?.hint,undefined)
})

test('a settled immediate submission uses that run only',async t=>{
  const h=await registered(t)
  h.handlers['run.submit']=run('r')
  const first=await h.edit()
  const before=await h.call('candidate',first.assistance.hint.read.args)
  assert.equal(before.result.data.items[0].facts.quantity,2.4)
  const out=await h.call('calculate',saved)
  assert.equal(out.flow.calculation,'current')
  assert.equal(out.assistance?.hint?.read?.args.request.run_id,'r')
  assert.equal((await h.get()).assistance?.hint,undefined)
})

test('no result hint before a completed review, later explicit reading remains available',async t=>{
  const h=await registered(t,{modify(_r,view){
    if(view==='revision_review')throw Object.assign(new Error('deadline'),{name:'TimeoutError'})
  }})
  await h.edit()
  await h.call('calculate',saved)
  const out=await h.get()
  assert.equal(out.assistance?.hint,undefined)
  const read={action:'diagnostics',expected_revision:head.revision,request:{...req,run_id:'r'}}
  const data=await h.call('candidate',read)
  assert.equal(data.result.data.items[0].state,'observed')
  assert.equal(data.assistance?.hint,undefined)
  assert.equal((await h.get()).assistance?.hint,undefined)
  assert.equal(h.probes().filter(([view])=>view==='revision_review').length,1)
})

test('the historical endpoint is part of the page anchor even when the current run is unchanged',()=>{
  const args={action:'diagnostics',expected_revision:9,request:{...req,run_id:'new',limit:1}}
  const reply=(left,next)=>({...target,run_id:'new',result_fingerprint:sha,artifact_sha256:hash,
    result:{data:{previous:left,items:[row('observed','effect_sample',hit)],...(next?{next_offset:1}:{})}}})
  const page=(a,r)=>finishPilotPage(a,r,null,'session',2).result.data
  const next=page(args,reply(prior,true)).next
  assert.equal(page(next,reply(prior)).next,undefined)
  for(const change of [{revision:4},{artifact_sha256:sha},{run_id:'another'},{input_sha256:sha}])
    assert.throws(()=>page(next,reply({...prior,...change})),/第一页/)
})

test('neither a mismatched endpoint nor failed negotiation can add a hint',async t=>{
  for(const invalid of [{run_id:'other'},{artifact_sha256:sha},{result_fingerprint:hash},
      {facts:{...hit,previous:{...baseline,input_sha256:sha}}},{revision:6}]){
    const h=await registered(t,{modify(reply,view){
      if(view==='revision_review')Object.assign(reply.pilot_facts.impact,invalid)
      if(view==='objective_draft')reply.pilot_facts.impact.input_sha256=hash
    }})
    assert.equal((await h.edit()).assistance?.hint,undefined)
    await h.call('calculate',saved)
    const reviewed=await h.get()
    assert.equal(reviewed.flow.calculation,'current')
    assert.equal(reviewed.assistance?.hint,undefined)
  }
  for(const missing of ['pilot_facts','evidence.impact',null]){
    const h=await registered(t,{enabled:!!missing})
    h.hello.features=h.hello.features.filter(key=>key!=='candidate.inspect.'+missing+'.v1')
    assert.equal((await h.edit()).assistance?.hint,undefined)
    await h.call('calculate',saved)
    assert.equal((await h.get()).assistance?.hint,undefined)
    assert.deepEqual(h.probes(),[])
  }
})

test('preflight recovery offers a guarded compose read, never an edit',async t=>{
  const h=await registered(t)
  await h.edit()
  const issue={code:'missing_input',missing_inputs_total:11,
    first_missing_input:{code:'dependency_stale',path:'effect_bindings.manual.x.parts.effect.dependencies'}}
  h.handlers['candidate.preflight']={...head,
    preflight:{preflight:{checks:{declared_energy:{status:'not_checked',first_issue:issue}}}}}
  const out=await h.call('candidate',{action:'preflight',expected_revision:head.revision})
  const read=out.assistance?.hint?.read
  assert.deepEqual(read,{tool:'gs_candidate',args:{action:'compose',expected_revision:head.revision}})
  h.handlers['candidate.inspect']={...head,writes:false,result:{code:0,data:{context_fingerprint:hash,
    missing_inputs:[{code:'dependency_stale',binding_id:'x',part_id:'effect'}]}}}
  const compose=await h.call('candidate',read.args)
  assert.deepEqual(h.calls.at(-1)[2],{action:'compose'})
  assert.equal(compose.assistance?.hint?.facts.binding_id,'x')
  assert.equal(compose.assistance.hint.read,undefined)
  h.handlers['candidate.inspect'].revision++
  await assert.rejects(()=>h.call('candidate',read.args),/stale_revision/)
  assert.equal(h.calls.filter(c=>c[3]!==undefined).length,1)
})
