import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {registerPluginView} from '../host/view.mjs'

const owner = () => ({principal:{kind:'owner'},interactions:'answer',signal:new AbortController().signal})
function fixture(t) {
  const calls = []
  const states = new Map()
  const assistant = {
    status(sessionId) {
      calls.push(['status',sessionId])
      return states.get(sessionId) ?? {sessionId,mode:'off',version:0,available:true}
    },
    switchMode(sessionId,mode,version) {
      calls.push(['change',sessionId,mode,version])
      if((states.get(sessionId)?.version??0)!==version)throw Error('assistant_mode_changed')
      const row={sessionId,mode:mode==='guided'?'build':mode,...(mode==='guided'?{guided:true}:{}),version:version+1,available:true,
        task:{revision:3,stage:'正在核对',document:'甲',turns:['private']}}
      states.set(sessionId,row)
      return row
    },
  }
  const ctx = {profileContext:{dir:process.cwd()},on(name,cb){if(name==='dispose')t.after(cb)}}
  const service=registerPluginView(ctx,class{},null,null,null,null,null,assistant)
  const client=(peer=owner(),signal=new AbortController().signal)=>Object.assign(Object.create(service),
    {ctx:{invocation:{peer,signal}}})
  return {client,states,calls,assistant}
}

test('pending review refresh is scoped to the owner, session and still-visible request',{skip:process.platform!=='win32'},async t=>{
  const {client,states,assistant}=fixture(t)
  const a=client()
  states.set('A',{sessionId:'A',mode:'flow',version:1,available:true,executionState:'waiting_user',
    flowVersion:1,supportedModes:['build','flow'],task:{stage:'已送审',revision:1},
    flow:{phase:'deliver',calculation:'current',checks:'partial',next:'等待审核',handoff:'waiting_for_user'}})
  const reads=[]
  let pending=Promise.resolve('expired')
  assistant.pendingDecision=id=>{reads.push(id);return pending}
  assert.equal(client({...owner(),interactions:'observe'}).assistantStatus('A').reason,'confirmation_unavailable')
  assert.deepEqual(reads,[])
  const expired=await a.assistantStatus('A')
  assert.equal(expired.flow.handoff,'expired')
  assert.equal(expired.flow.calculation,'current')
  assert.equal(expired.flow.checks,'partial')
  assert.notEqual(expired.executionState,'waiting_user')
  assert.match(expired.task.stage,/过期/)
  const held=Promise.withResolvers()
  pending=held.promise
  const previous=a.assistantStatus('A')
  assert.equal(a.assistantStatus('B').sessionId,'B')
  held.resolve('applied')
  assert.equal((await previous).reason,'assistant_mode_changed')
  assert.equal(a.switchAssistantMode('B','build',0).version,1)
  assert.deepEqual(reads,['A','A'])
  const signal=new AbortController()
  const reading=client(owner(),signal.signal).assistantStatus('A')
  signal.abort()
  assert.equal((await reading).reason,'assistant_disconnected')
})

test('flow selection requires capability on that window and projects only bounded public evidence',{skip:process.platform!=='win32'},t=>{
  const {client,states}=fixture(t),a=client(),b=client()
  a.assistantStatus('q')
  assert.equal(a.switchAssistantMode('q','flow',0).reason,'assistant_mode_invalid')
  states.set('q',{sessionId:'q',mode:'flow',version:3,available:true,guided:false,executionState:'active',
    supportedModes:['build','flow','malformed'],flowVersion:1,
    task:{revision:2,stage:'已计算',turns:['private']},
    flow:{phase:'review',checks:'executed',calculation:'current',handoff:'not_requested',draftRevision:8,
      overview:'报告截止 22 秒',next:'对照变化',facts:['a','b','c','private'],run_id:'private',read:{input_sha256:'private'}}})
  const view=a.assistantStatus('q')
  assert.deepEqual(view.supportedModes,['build','flow'])
  assert.equal(view.flow.draftRevision,8)
  assert.equal(view.flow.overview,'报告截止 22 秒')
  assert.doesNotMatch(JSON.stringify(view),/private|sha256|run_id/)
  b.assistantStatus('q')
  assert.equal(a.switchAssistantMode('q','build',3).version,4)
  assert.equal(b.switchAssistantMode('q','build',3).reason,'assistant_mode_changed')
})

test('guided mode projects only safe counts, never the task or next tool arguments',{skip:process.platform!=='win32'},t=>{
  const {client,states}=fixture(t),a=client()
  a.assistantStatus('q')
  const guided=a.switchAssistantMode('q','guided',0)
  assert.equal(guided.mode,'build')
  assert.equal(guided.guided,true)
  const task=states.get('q').task
  task.draftRevision=7
  task.check={relation:'matched',draft_revision:7,result_revision:7,reported_hits:0,
    input_sha256:'private',next:{args:{run_id:'private'}}}
  const visible=a.assistantStatus('q')
  assert.equal(visible.task.draftRevision,7)
  assert.equal(visible.task.check.reported_hits,0)
  assert.doesNotMatch(JSON.stringify(visible),/private|run_id|turns/)
  task.check.relation='unknown'
  assert.equal(a.assistantStatus('q').task.check.reported_hits,undefined)
  task.check.relation='injected'
  assert.equal(a.assistantStatus('q').task.check,undefined)
})

test('mode endpoints reject non-owners, non-interactive calls and closed peers before looking up a session',t=>{
  const {client,calls} = fixture(t)
  for (const peer of [{...owner(),principal:{kind:'guest'}},{...owner(),interactions:'none'},
    {...owner(),signal:AbortSignal.abort()}]) {
    const remote = client(peer)
    assert.ok(remote.assistantStatus('a').reason)
    assert.ok(remote.switchAssistantMode('a','build',0).reason)
  }
  assert.ok(client(owner(),AbortSignal.abort()).assistantStatus('a').reason)
  assert.deepEqual(calls,[])
})

test('a displayed session and version belong to one owner peer and one activation', {skip:process.platform!=='win32'}, t=>{
  const {client,calls} = fixture(t)
  const a=client(), b=client()
  for(const id of ['',' ',null,'document:x','desktop-editor:fake','genshin-desktop-calculation:fake']) {
    assert.equal(a.assistantStatus(id).reason,'assistant_session_required')
  }
  assert.equal(a.switchAssistantMode('s','build',0).reason,'assistant_mode_changed')
  assert.deepEqual(calls,[])
  assert.equal(a.assistantStatus('s').mode,'off')
  assert.equal(b.switchAssistantMode('s','build',0).reason,'assistant_mode_changed')
  assert.equal(a.switchAssistantMode('s','build','0').reason,'assistant_mode_invalid')
  assert.equal(a.switchAssistantMode('s','unknown',0).reason,'assistant_mode_invalid')
  assert.equal(a.assistantStatus('other').sessionId,'other')
  assert.equal(a.switchAssistantMode('s','build',0).reason,'assistant_mode_changed')
  a.assistantStatus('s')
  b.assistantStatus('s')
  assert.deepEqual(a.switchAssistantMode('s','build',0),
    {sessionId:'s',mode:'build',version:1,available:true,task:{revision:3,document:'甲',stage:'正在核对'}})
  assert.equal(b.switchAssistantMode('s','off',0).reason,'assistant_mode_changed')
  assert.equal(b.assistantStatus('s').version,1)
  assert.deepEqual(b.switchAssistantMode('s','look',1),{sessionId:'s',mode:'look',version:2,available:true})
  assert.equal(a.assistantStatus('other').mode,'off')
})

test('an unavailable or mismatched status never grants a switch', {skip:process.platform!=='win32'}, t=>{
  const {client,states,calls}=fixture(t)
  const a=client()
  states.set('s',{sessionId:'wrong',mode:'build',version:0,available:true,task:{turns:['private']}})
  assert.deepEqual(a.assistantStatus('s'),{reason:'assistant_unavailable'})
  states.set('s',{sessionId:'s',mode:'off',version:0,available:false,reason:'session_unavailable'})
  assert.equal(a.assistantStatus('s').available,false)
  assert.equal(a.switchAssistantMode('s','build',0).reason,'assistant_mode_changed')
  assert.deepEqual(calls,[['status','s'],['status','s']])
})

test('Cordis preserves peer identity across separate gateway receivers', {skip:process.platform!=='win32'}, async t=>{
  const installed=createRequire(new URL('../../../agent-runtime/package.json',import.meta.url))
  const {Context}=installed('@deepseek-ai/cordis')
  const {TypertRemoteService}=installed('@deepseek-ai/dsh-typert-protocol')
  const ctx=new Context()
  t.after(()=>ctx.fiber.dispose())
  ctx.provide('profileContext',{dir:process.cwd()})
  registerPluginView(ctx,TypertRemoteService,null,null,null,null,null,{
    status:sessionId=>({sessionId,mode:'off',version:0,available:true}),
    switchMode:(sessionId,mode,version)=>({sessionId,mode,version:version+1,available:true}),
  })
  const peer=owner()
  const fresh=()=>ctx.extend({invocation:{peer,signal:new AbortController().signal}}).get('genshinPluginView')
  assert.equal(fresh().assistantStatus('S').mode,'off')
  assert.equal(fresh().switchAssistantMode('S','build',0).mode,'build')
})
