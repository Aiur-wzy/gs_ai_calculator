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
      const row={sessionId,mode,version:version+1,available:true,
        task:{revision:3,stage:'正在核对',document:'甲',turns:['private']}}
      states.set(sessionId,row)
      return row
    },
  }
  const ctx = {profileContext:{dir:process.cwd()},on(name,cb){if(name==='dispose')t.after(cb)}}
  const service=registerPluginView(ctx,class{},null,null,null,null,null,assistant)
  const client=(peer=owner(),signal=new AbortController().signal)=>Object.assign(Object.create(service),
    {ctx:{invocation:{peer,signal}}})
  return {client,states,calls}
}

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
