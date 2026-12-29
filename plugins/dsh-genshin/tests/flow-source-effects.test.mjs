import assert from 'node:assert/strict'
import test from 'node:test'
import {harness,head,run} from './draft-harness.mjs'
import {contextReading,summarizeContext} from '../host/data-summary.mjs'
import {coreReview,showReview} from '../host/flow/core-review.mjs'
import {readingPrompt} from '../host/flow/overview.mjs'
import {pilotParams,splitPilots} from '../host/flow/pilot-capture.mjs'
import {finishPilotPage,validPilotRead} from '../host/flow/pilot-protocol.mjs'
import {validSourcesPage,validatedSourceLine} from '../host/flow/sources.mjs'

const support={scope:false,evidence:false,comparison:false,reminders:false}
const pilots={sources:true,actions:false,impact:false},study={mechanics:true,followup:false}
const hello={methods:['candidate.preflight','candidate.progress','candidate.inspect','data.query','artifact.review'],
  features:['candidate.inspect.evidence.v1','candidate.inspect.evidence.sources.v1',
    'candidate.inspect.evidence.sources.effects.v1','candidate.preflight.selected_rules.v1',
    'candidate.preflight.source_effects.v1','candidate.progress.pilot_facts.v1',
    'candidate.progress.source_effects.v1','artifact.review.observations.v1']}
const old=key=>({...hello,features:hello.features.filter(k=>!k.includes(key))})
const source={kind:'passive',record:981},component='v1_'+'b'.repeat(64)
const locator={section:'extra_info',record:981,ordinal:2,total:2}
const identity={version_line:'release',upstream_commit:'checked',rank:1,depot:201,character_id:78}
const line={...head,reason:'source_clause',source,actor:'giver',component,locator:{...locator,...identity},
  context:'获得印记时，增加攻击力。',text:'此外，满足条件后提高场上角色伤害。'}
const pre={...head,preflight:{checks:{action_timing:{status:'passed'},declared_energy:{status:'passed'}}},
  selected_rules:{scope:'input',acceptance_effect:'none',snapshots:{release:'checked'},
    actors:[{actor:'giver',...identity,unlocked:[]}]}}
const request={view:'evidence',topic:'sources',actor:'giver',effects:{mode:'match',source,component}}
const match={...identity,character:'giver',source,component,locator,availability:'selected',condition_verified:false,
  check:'unbound',scope:'current_input',reference_count:0,reference_scope:'source'}
const data={view:'evidence',topic:'sources',checked:1,source_stamp:'e'.repeat(64),basis:'current_input',
  acceptance_effect:'none',unknown_items:1,first_unknown_offset:0,items:[{kind:'source_match',state:'unknown',facts:match}]}
const reply={...head,writes:false,source:'current_input',result:{code:0,data}}
const input={action:'diagnostics',expected_revision:head.revision,request}
const size=v=>Buffer.byteLength(JSON.stringify(v))

async function open(t,features=hello,config=study){
  const h=await harness(t,'flow','从空白做一套拉表计算',undefined,support,pilots,config)
  h.domain.runtimeIdentity=()=>features
  h.domain.hello=async()=>features
  h.domain.diagnosticCapabilities=()=>features
  h.handlers['candidate.change']={...head,writes:true}
  h.handlers['candidate.preflight']={...pre,source_effects:line}
  h.handlers['candidate.inspect']=reply
  h.agent.status='running'
  await h.call('candidate',{action:'new_plan',expected_revision:0})
  return h
}

test('independent capabilities protect both private fields without disabling the old reader',()=>{
  const params=(runtime=hello,capture={study,pilots})=>['candidate.preflight','candidate.progress']
    .map(k=>pilotParams(runtime,capture,k,{}))
  const a={source_effects:true},b={pilot_topics:['sources'],source_effects:true},normal={pilot_topics:['sources']}
  assert.deepEqual(params(),[a,b])
  for(const key of ['preflight.selected_rules','preflight.source_effects'])assert.deepEqual(params(old(key)),[{},b])
  assert.deepEqual(params(old('progress.source_effects')),[a,normal])
  assert.deepEqual(params(old('progress.pilot_facts')),[a,{}])
  assert.deepEqual(params(old('sources.effects')),[{},normal])
  assert.deepEqual(params(hello,{pilots}),[{},normal])
  assert.deepEqual(params(hello,{study,pilots:{...pilots,sources:false}}),[{},{}])
  assert.deepEqual(params(old('evidence.sources')),[{},{}])
  assert.deepEqual(pilotParams(hello,{study,pilots},'candidate.change',{action:'fill'}),{action:'fill'})
})

test('registered preflight exposes a working, bounded read for this authorized input only',async t=>{
  const h=await open(t)
  const out=await h.call('candidate',{action:'preflight',expected_revision:7})
  assert.equal(h.calls.at(-1)[2].source_effects,true)
  assert.deepEqual(out.selected_rules,pre.selected_rules)
  assert.doesNotMatch(JSON.stringify(out),/source_effects|pilot_topics|pilot_facts/u)
  assert.equal(out.assistance?.hint?.facts?.reason,'source_clause')
  assert.ok(size(out.assistance.hint)<=1024)
  assert.deepEqual(out.assistance.hint.read,{tool:'gs_candidate',args:input})
  const read=await h.call('candidate',out.assistance.hint.read.args)
  assert.deepEqual(read.result.data,data)
  assert.equal(read.writes,false)
  assert.deepEqual(h.calls.at(-1)[2],{action:'diagnostics',request})
  const again=await h.call('candidate',{action:'preflight'})
  assert.equal(again.assistance?.hint,undefined)
  const prior=h.calls.length
  for(const bad of [{document:'other'},{expected_revision:8},{source_effects:true}])
    await assert.rejects(h.call('candidate',{...input,...bad}))
  assert.equal(h.calls.length,prior)
  h.handlers['candidate.inspect']={...reply,input_sha256:'c'.repeat(64)}
  await assert.rejects(h.call('candidate',input),/变化/u)
})

test('unsupported and switched-off calls never send private or explicit effects requests',async t=>{
  for(const h of [await open(t,old('sources.effects')),await open(t,hello,{...study,mechanics:false})]){
    const out=await h.call('candidate',{action:'preflight'})
    assert.doesNotMatch(JSON.stringify(out),/source_effects|source_clause|v1_bbbb/u)
    assert.equal(h.calls.at(-1)[2].source_effects,undefined)
    const before=h.calls.length
    await assert.rejects(h.call('candidate',input))
    assert.equal(h.calls.length,before)
  }
})

test('private line requires the same actor, raw record, rank, version and preflight',()=>{
  assert.deepEqual(validatedSourceLine(line,pre),line)
  for(const bad of [{revision:8},{actor:'other'},{input_sha256:'d'.repeat(64)},{command:'file:///x'},
    {component:'abc'},{source:{kind:'talent',rank:2,record:981}},{text:'中'.repeat(900)},
    ...[{rank:0},{ordinal:4},{depot:202},{upstream_commit:'stale'},{record:22}].map(x=>({locator:{...line.locator,...x}}))])
    assert.equal(validatedSourceLine({...line,...bad},pre),undefined)
  for(const params of [{},{source_effects:true,pilot_topics:['sources']}]){
    const capture={study,pilots}
    const {body,accept}=splitPilots({...pre,source_effects:line},params,capture)
    assert.deepEqual(body,pre)
    accept()
    assert.equal(capture.sourceLine,undefined)
  }
  const pad=1024-size(line)
  for(const delta of [-1,0,1]){
    const packet={...line,text:line.text+'x'.repeat(pad+delta)}
    assert.equal(size(packet),1024+delta)
    assert.equal(!!validatedSourceLine(packet,pre),delta<=0)
  }
})

test('effects are typed, narrow, bound to full filters and fresh pages',()=>{
  assert.ok(validPilotRead(input))
  assert.ok(validSourcesPage(request,data))
  for(const bad of [{effects:null},{link:{}},{run_id:'r'},{offset:1},{anchor:head.input_sha256},
      ...[{site:{kind:'path',id:'/result'}},{site:{kind:'buff',buff_id:'a'}},{expression:'eval()'},
        {mode:'parts'},{component:'x'},{source:{...source,skill_id:1}}].map(x=>({effects:{...request.effects,...x}}))])
    assert.ok(!validPilotRead({...input,request:{...request,...bad}}))
  for(const bad of [{check:'references_only'},{reference_count:1},{character:'wrong'},{condition_verified:true},
      {component:'v1_'+'c'.repeat(64)},{locator:{...locator,record:22}},{scope:'saved_calculation'},{read:{}}])
    assert.ok(!validSourcesPage(request,{...data,items:[{...data.items[0],facts:{...match,...bad}}]}))
  const page={...reply,result:{code:0,data:{...data,next_offset:1,checked:2,omitted:1}}}
  const finish=(a,r=page)=>finishPilotPage(a,r,{},'session',1)
  const next=finish({...input,request:{...request,limit:1}}).result.data.next
  assert.ok(validPilotRead(next))
  assert.ok(finish(next))
  for(const change of [{limit:2},{offset:2},{actor:'other'},{effects:{...request.effects,trigger:'another'}}])
    assert.throws(()=>finish({...next,request:{...next.request,...change}}),/变化/u)
  assert.throws(()=>finish({...next,document:'foreign'}),/变化/u)
  assert.throws(()=>finish(next,{...page,result:{code:0,data:{...data,source_stamp:head.input_sha256}}}),/变化/u)
})

test('cross-table and known factor stay arithmetic, never verification of the condition',()=>{
  const effects={mode:'parameter',basis:'atk',site:{kind:'hit',id:'H'},
    source:{kind:'skill',slot:'burst',skill_id:654,level:8,param:2},times:{kind:'talent',rank:1,record:781,param:2}}
  const q={...request,effects}
  const facts={...identity,character:'giver',scope:'current_input',condition_verified:false,check:'arithmetic_only',
    source:effects.source,times:effects.times,site:effects.site,pointer:'/manual_template/hits/4',basis:'atk',
    action_owner:'giver',hit_owner:'giver',ability_id:'S',action_id:'A',cast_slot:'skill',level:13,
    input_basis:'atk',parameter_slot:'burst',parameter_label:'特殊段|{param2:F1P}*5',table_level:8,
    level_basis:'static_selection',value:.5,times_value:1.3,duplicate_application:'unverified',computed:.65,entered:.65}
  const accept=(extra={})=>validSourcesPage(q,{source_stamp:data.source_stamp,checked:1,
    items:[{kind:'source_parameter',state:'declared',facts:{...facts,...extra}}]})
  assert.ok(accept())
  assert.ok(accept({entered:1.3,check:'different'}))
  for(const bad of [{condition_verified:true},{rank:0},{table_level:13},{times_value:1},{computed:.64},
    {label_basis:'def'},{action_owner:'other'},{cast_slot:'other'},{pointer:'/plan/0'},{check:'different'}])
    assert.ok(!accept(bad))
})

function context(text=line.context+'\\n'+line.text) {
  const desc_source={table:'ProudSkillExcelConfigData',upstream_commit:'checked',record_id:981}
  const row={id:22,target_id:78,info_type:'inherent_skill',version_line:'release',desc_source,
    desc_status:'present',desc_template:text}
  return {version_line:'release',snapshot:{upstream_commit:'checked'},items:[{entity_type:'character',status:'ok',id:78,
    data:{character:{id:78,name:'gs_run',version_line:'release'},extra_info:[row]}}]}
}
test('registered bare context uses only this one existing query, even without preflight or progress',async t=>{
  const h=await open(t,{...hello,methods:['data.query','candidate.inspect']})
  h.handlers['data.query']=context()
  const start=h.calls.length
  const query={characters:[{id:78,sections:['extra_info']}]}
  const page=await h.call('query_data',{view:'context_summary',request:query})
  assert.match(page.flow.next,/sections\[1\].*1、2行/u)
  assert.equal(h.calls.length,start+1)
  assert.deepEqual(h.calls.at(-1).slice(1,3),['data.query',{view:'context',request:query}])
  const raw=await h.call('query_data',{view:'context',request:query})
  assert.deepEqual(raw.items,h.handlers['data.query'].items)
  assert.doesNotMatch(raw.flow.next,/sections\[/u)
})
test('page-local reading preserves raw pagination, literal and physical newlines and carries no execution keys',()=>{
  const flow={executionState:'active',phase:'intake'}
  for(const text of [line.context+'\n'+line.text,line.context+'\\n'+line.text]){
    const raw=context(text),before=summarizeContext(raw)
    const page=summarizeContext(raw,{mechanics:true})
    assert.deepEqual(page,before)
    assert.equal(contextReading(before),undefined)
    const prompt=readingPrompt('gs_query_data',{view:'context_summary'},{...page,flow},null,true)
    assert.match(prompt,/sections\[1\].*1、2行/u)
    assert.doesNotMatch(prompt,/gs_run|981|v1_|本稿/u)
    assert.ok(size({next:prompt})<=512)
    assert.equal(contextReading({...page,reply_page:{}}),undefined)
    assert.equal(readingPrompt('gs_query_data',{view:'context'},{...page,flow},null,true),undefined)
  }
  for(const update of [{desc_source:null},{desc_status:'missing'},{version_line:'beta'},
      {desc_source:{table:'ProudSkillExcelConfigData',upstream_commit:'other',record_id:981}},
      {desc_template:'原文。\\n此外，'+'字'.repeat(6000)}]){
    const raw=context()
    Object.assign(raw.items[0].data.extra_info[0],update)
    const page=summarizeContext(raw,{mechanics:true,maxBytes:4096})
    assert.equal(contextReading(page),undefined)
    assert.ok(size(page)<=4096)
  }
})

test('a two-line cap stays visible before an unrelated additional clause on the same page',()=>{
  const raw=context('进入状态后，获得以下效果。\\n每层提高攻击力2%，至多提高10%。')
  const rows=raw.items[0].data.extra_info
  rows.push({...rows[0],id:23,desc_source:{...rows[0].desc_source,record_id:982},
    desc_template:'平时会显示附近的位置。\\n此外，偶尔还会触发其他效果。'})
  const page=summarizeContext(raw,{mechanics:true})
  assert.deepEqual(page,summarizeContext(raw))
  assert.match(contextReading(page),/sections\[1\].*1、2行.*上限/u)
  rows[0].desc_source.upstream_commit='other'
  assert.match(contextReading(summarizeContext(raw,{mechanics:true})),/sections\[2\]/u)
  rows[0].desc_source.upstream_commit='checked'
  rows[0].desc_template='普通攻击\\n进行至多四段攻击。'
  rows[1].desc_template='元素转化\\n接触时，会额外造成对应的伤害。'
  assert.match(contextReading(summarizeContext(raw,{mechanics:true})),/sections\[2\]/u)
})

const sample={explained:true,hit_index:12,event_id:'event',character:'user',t:1,expected:20,zones:{base_bonus:1,elevate:1}}
const range={rows:57,min:1,max:1}
function execution(group={}) {
  return {by_system:{stellar:100},damage_examples:{basis:'saved_hit_zones',acceptance_effect:'none',examples:[{
    system:'stellar',rows:57,amount:100,ranges:{base_bonus:range,elevate:range},sample,...group}]}}
}
test('first result reports only covered ranges, and falls back to a single explained sample',()=>{
  const flow={phase:'review',calculation:'current',executionState:'active',next:'原步骤。'}
  const prompt=(group,change={},on=true)=>readingPrompt('gs_run',{action:'get'},
    {flow,core_review:{...showReview(coreReview(execution(group),{}),'r',null),...change}},{document:null,run:'r'},on)
  assert.match(prompt(),/^本次实算.*57 行.*基础加成均为 1，擢升均为 1.*原步骤/u)
  assert.match(prompt({ranges:{base_bonus:{...range,max:1.42}}}),/1 至 1.42/u)
  assert.match(prompt({ranges:{base_bonus:{...range,rows:56}}}),/^本次实算的这笔.*未核实/u)
  for(const s of [prompt({}, {},false),prompt({}, {document:'other'}),prompt({sample:{...sample,explained:false}}),
    prompt({}, {partial:true}),prompt({}, {run_id:'old'})])assert.doesNotMatch(s??'',/本次实算/u)
})
test('progress requires a current, bound result. A malformed advisory does not alter progress',()=>{
  const r={...run('r'),can_accept:true,calculation_currency:'current',artifact_sha256:'d'.repeat(64)}
  const pilot={...head,reason:'observed_zone_range',state:'check',run_id:'r',artifact_sha256:r.artifact_sha256,
    result_fingerprint:r.receipt.result_fingerprint,facts:{system:'stellar',rows:57,sample_index:12,ranges:{base_bonus:[1,1]}}}
  const body={...head,run:r,execution:execution(),task_review:{report_basis:{
    binding:'bound',result_fingerprint:pilot.result_fingerprint}}}
  function capture(extra={},params={source_effects:true},change={}) {
    const state={study,pilots},out={...body,...change}
    const packet=splitPilots({...out,pilot_facts:{sources:{...pilot,...extra}}},{pilot_topics:['sources'],...params},state)
    assert.deepEqual(packet.body,out)
    packet.accept()
    return state.rows?.sources
  }
  assert.deepEqual(capture(),pilot)
  assert.equal(capture({},{source_effects:false}),undefined)
  for(const bad of [{artifact_sha256:'b'.repeat(64)},{result_fingerprint:'c'},{state:'changed'},
    ...[{sample_index:99},{ranges:{elevate:[1,1.5]}},{ranges:{other:[0,5]}},{rows:58},{character:'owner'}]
      .map(x=>({facts:{...pilot.facts,...x}}))])assert.equal(capture(bad),undefined)
  for(const bad of [{run:{...r,input_revision:6}},{run:{...r,can_accept:false}},{task_review:{}},
    {execution:execution({amount:90})}])assert.equal(capture({},undefined,bad),undefined)
})
