import test from 'node:test'
import assert from 'node:assert/strict'
import {harness} from './draft-harness.mjs'

const capabilities={
  methods:['artifact.review','candidate.inspect','candidate.summary','data.query'],
  features:['artifact.review.observations.v1','data.runtime_guide.v1','data.character_appendices.v1',
    'data.reaction_profiles.v1','data.energy_origins.v1','data.attack_origins.v1','data.counter_origins.v1',
    ...['hit_matches','buff_coverage','energy_hit_timing','reaction_window','icd_groups','buff_groups',
      'application_review','hit_groups','mechanic_review','revision_review'].map(v=>'candidate.inspect.'+v+'.v1')]}
const report=request=>({document:'旧稿',run_id:'saved',request})
const inspect=request=>({action:'diagnostics',document:'旧稿',request})
const example=message=>JSON.parse(message.match(/gs_candidate (\{.*\})。/u)[1])

async function session(t,mode='review'){
  const h=await harness(t,mode,'只读核查旧稿')
  h.domain.hello=async()=>capabilities
  h.domain.diagnosticCapabilities=()=>capabilities
  h.reject=async(name,args,code,details={writes:false})=>{
    const before=h.calls.length
    const cause=Object.assign(new Error('原始错误'),{code,details})
    const method={query_data:'data.query',review_result:'artifact.review',candidate:'candidate.inspect'}[name]
    h.handlers[method]=()=>{throw cause}
    const error=await h.call(name,args).then(()=>assert.fail('unexpected success'),e=>e)
    assert.equal(h.calls.length,before+1)
    assert.equal(h.calls.at(-1)[1],method)
    assert.equal(h.calls.at(-1)[3],undefined)
    assert.equal(error.code,code)
    assert.equal(error.details,details)
    assert.match(error.message,/^原始错误/)
    return error.message
  }
  return h
}

test('lookup errors retain the original rejection and never inspect a document or replay a query',async t=>{
  const h=await session(t,'look')
  h.domain.diagnosticCapabilities=()=>assert.fail('data lookup probed a run')
  for(const [view,request,match] of [
    ['search',{q:'PRIVATE'},/顶层 q/],['energy_origins',{character_id:42},/constellation/],
    ['attack_origins',{character_id:42,constellation:9},/0 至 6/],
    ['counter_origins',{character_id:42,page:2},/next_request.*offset/],
    ['character_input',{character_id:42},/request.db_character_id/],
    ['character_appendices',{id:42},/character_id.*version_line/],
    ['reaction_profiles',{action:'PRIVATE'},/request.reaction_type/]
  ]){
    const details=view==='attack_origins'?{minimum:0,maximum:6}:undefined
    const message=await h.reject('query_data',{view,request},'invalid_request',details)
    assert.match(message,match)
    assert.doesNotMatch(message,/PRIVATE|gs_candidate|gs_review_result|publication_request/)
  }
  const wrong={view:'search',request:{q:'PRIVATE'}}
  assert.equal(await h.reject('query_data',wrong,'worker_disconnected'),'原始错误')
  assert.equal(await h.reject('query_data',{view:'search',q:'ok'},'invalid_request'),'原始错误')
  const before=h.calls.length
  await assert.rejects(h.call('query_data',{view:'runtime_guide',request:{action:'roots',params:{}}}),/只查写法.*runtime/)
  await assert.rejects(h.call('query_data',{view:'search',request:'{"q":"PRIVATE"}}'}),/字符偏移/)
  await assert.rejects(h.call('query_data',{view:'publication_request'}),/不允许/)
  assert.equal(h.calls.length,before)
})

test('misrouted review reads return manual, same-scope diagnostics only on capable workers',async t=>{
  const h=await session(t)
  for(const view of ['reaction_window','hit_matches','buff_coverage']){
    const args=report({view,filters:{owner:'PRIVATE'},limit:80})
    const msg=await h.reject('review_result',args,'invalid_review_input')
    assert.match(msg,/未沿用原筛选/)
    assert.doesNotMatch(msg,/PRIVATE|reaction_types/)
    const read=example(msg)
    assert.deepEqual(read,inspect({view,run_id:'saved'}))
    const scope=h.calls.at(-1)[0], n=h.calls.length
    h.handlers['candidate.inspect']={writes:false,result:{code:0,data:{view}}}
    await h.call('candidate',read)
    assert.equal(h.calls.length,n+1)
    assert.equal(h.calls.at(-1)[0],scope)
    assert.equal(h.calls.at(-1)[3],undefined)
  }
  const energy=await h.reject('review_result',report({view:'energy_hit_timing'}),'invalid_review_input')
  assert.match(energy,/diagnostics.*action_owner.*trigger_character.*event_type.*32/)
  assert.doesNotMatch(energy,/gs_candidate \{|逐击明细/)
  h.domain.diagnosticCapabilities=()=>null
  const legacy=await h.reject('review_result',report({view:'buff_coverage'}),'invalid_review_input')
  assert.doesNotMatch(legacy,/gs_candidate|逐击明细/)
})

test('conflicting scopes and unprintable identifiers never turn into retry examples',async t=>{
  const h=await session(t)
  for(const extra of [{run_id:'PRIVATE'},{document:'PRIVATE'}]){
    const msg=await h.reject('review_result',report({view:'reaction_window',...extra}),'invalid_review_input')
    assert.match(msg,/顶层 run_id.*request.run_id/)
    assert.doesNotMatch(msg,/PRIVATE|旧稿|saved|gs_candidate/)
  }
  for(const run_id of ['bad\u00a0id','bad\tid',false,'x'.repeat(257)]){
    const msg=await h.reject('candidate',inspect({view:'hit_matches',run_id}),'invalid_request')
    assert.match(msg,/运行编号/)
    assert.doesNotMatch(msg,/gs_candidate|bad/)
  }
  for(const view of ['hit_matches','reaction_window','buff_coverage']){
    const req=inspect({view,run_id:'saved'})
    const failure=await h.reject('candidate',req,'invalid_request')
    assert.match(failure,/已使用最小查询/)
    assert.doesNotMatch(failure,/gs_candidate/)
  }
  const read=inspect({view:'hit_matches',run_id:'saved'})
  const msg=await h.reject('candidate',{...read,preview:true},'invalid_request')
  assert.match(msg,/顶层只传/)
  const nested=await h.reject('candidate',inspect({...read.request,expected_revision:7}),'invalid_request')
  assert.match(nested,/expected_revision 放在顶层/)
  assert.doesNotMatch(nested,/gs_candidate/)
  const retry=await h.reject('candidate',{...read,expected_revision:7,request:{...read.request,limit:88}},'invalid_request')
  assert.deepEqual(example(retry),{...read,expected_revision:7})
})

test('current declarations and latest-run diagnostics never silently switch an old run to the live draft',async t=>{
  const h=await session(t)
  for(const view of ['icd_groups','buff_groups','hit_groups','application_review']){
    const wrong=await h.reject('candidate',inspect({view,run_id:'saved'}),'invalid_diagnostic_query')
    assert.match(wrong,/当前稿.*保留原 document 和 run_id.*\/plan/)
    const page=await h.reject('candidate',inspect({view,limit:120}),'invalid_request')
    assert.match(page,view==='application_review'?/不分页/:/64.*next_offset/)
  }
  for(const view of ['mechanic_review','revision_review']){
    const route=await h.reject('review_result',report({view}),'invalid_review_input')
    assert.match(route,/最新实算.*确认匹配.*diagnostics/)
    const stale=await h.reject('candidate',inspect({view,run_id:'saved'}),'matching_run_required')
    assert.match(stale,/顶层 run_id.*gs_review_result/)
    assert.doesNotMatch(stale,/gs_candidate|diagnostics|复算/)
  }
})

test('report filters and pointers distinguish different scopes even with the same row index',async t=>{
  const h=await session(t)
  const msg=await h.reject('review_result',report({view:'elemental'}),'invalid_review_input')
  assert.match(msg,/附着.*\/result\/elemental\/trace.*反应窗口.*\/result\/mechanics_trace/)
  const root=await h.reject('review_result',report({resource:'report',pointer:'/result/hits'}),'agent_tool_input')
  assert.match(root,/原文档和运行.*calculated/)
  const hits=await h.reject('review_result',report({view:'hits',start:1,end:2}),'invalid_review_input')
  assert.match(hits,/request.filters.*不含 end.*action_id.*event_id/)
  const actions=await h.reject('candidate',inspect({view:'actions',run_id:'saved'}),'invalid_diagnostic_query')
  assert.match(actions,/gs_review_result.*顶层/)
  const misplaced=await h.reject('candidate',inspect({resource:'calculated',pointer:'/plan'}),'matching_run_required')
  assert.match(misplaced,/gs_review_result.*原 run_id.*resource.*pointer/)
  assert.equal(await h.reject('candidate',inspect({view:'reaction_window'}),'matching_run_required'),'原始错误')
})

test('late errors cannot recommend a hidden tool after a mode change',async t=>{
  const h=await session(t)
  const pending=Promise.withResolvers()
  h.handlers['artifact.review']=()=>pending.promise
  const reply=h.call('review_result',report({view:'buff_coverage'}))
  assert.equal(h.calls.length,1)
  assert.equal((await h.switchTo('look')).kind,'success')
  pending.reject(Object.assign(new Error('原始错误'),{code:'invalid_review_input'}))
  await assert.rejects(reply,error=>{
    assert.doesNotMatch(error.message,/gs_candidate|gs_review_result|旧稿|saved/)
    return error.code==='invalid_review_input'
  })
  assert.equal(h.calls.length,1)
})

test('planning and review offer read-only trigger diagnostics and keep reaction filters unavailable',async t=>{
  for(const mode of ['review','build']){
    const h=await session(t,mode)
    h.plan.active=mode==='build'
    const guide=await h.call('candidate',{action:'guide',request:{topic:'energy'}})
    assert.equal(guide.topics.example.request.topic,'review')
    assert.equal(guide.energy_trial,undefined)
    assert.match(guide.trigger_check,/action_owner.*trigger_character.*都要传/)
    assert.equal(h.assistant.allows(h.agent,'gs_candidate',guide.energy_hit_timing),true)
    await assert.rejects(h.call('candidate',inspect({view:'reaction_window',run_id:'saved',limit:1})),/仅可观察/)
    assert.equal(h.calls.length,0)
  }
})

test('valid reads and structured worker responses remain unchanged in build mode',async t=>{
  const h=await session(t,'build')
  h.domain.diagnosticCapabilities=()=>assert.fail('successful read entered failure path')
  for(const [name,method,args,result] of [
    ['query_data','data.query',{view:'search',q:'sample'},{items:[]}],
    ['query_data','data.query',{view:'runtime',request:{action:'roots'}},{code:1,request_guide:{action:'roots'}}],
    ['review_result','artifact.review',report({view:'hits',filters:{start:0,end:2}}),{view:'hits',items:[]}],
    ['candidate','candidate.inspect',inspect({view:'reaction_window',run_id:'saved',reaction_types:['x'],cooldown:2}),
      {writes:false,result:{code:0,data:{observed:{x:1},next:'custom worker instruction'}}}]
  ]){
    const before=h.calls.length
    h.handlers[method]=structuredClone(result)
    assert.deepEqual(await h.call(name,args),result)
    assert.equal(h.calls.length,before+1)
    const {document,...params}=args
    assert.deepEqual(h.calls.at(-1)[2],params)
    assert.equal(h.calls.at(-1)[3],undefined)
  }
})
