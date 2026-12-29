import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import test from 'node:test'
import {registerPluginView} from '../host/view.mjs'
import {documentId} from '../host/task-store.mjs'
import {harness,head,run,summary} from './draft-harness.mjs'

const windows={skip:process.platform!=='win32'}
const owner=()=>({principal:{kind:'owner'},interactions:'answer',signal:new AbortController().signal})
function service(t,h,invoke) {
  const ctx={profileContext:{dir:process.cwd()},on(name,cb){if(name==='dispose')t.after(cb)}}
  const view=registerPluginView(ctx,class{},null,null,null,null,invoke,h.assistant)
  return (peer=owner())=>Object.assign(Object.create(view),{ctx:{invocation:{peer,signal:new AbortController().signal}}})
}
const input=Buffer.from('{"kind":"genshin-plan"}')
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
const chunk=bytes=>({bytes:bytes.length,offset:0,sha256:hash(bytes),content_base64:bytes.toString('base64'),next_offset:null})

test('only the owner looking at the current idle conversation can request the primary, without saving',windows,async t=>{
  const h=await harness(t,'build')
  const id=h.agent.id, name='甲'
  const draft={revision:7,input_sha256:hash(input)}
  h.handlers['candidate.change']=draft
  await h.call('candidate',{action:'new_plan',document:name,expected_revision:0})
  const reads=[]
  const client=service(t,h,async (session,method,args,operation)=>{
    reads.push(method)
    assert.equal(session,documentId(id,name))
    assert.equal(operation,undefined)
    if(method==='candidate.summary')return draft
    assert.equal(method,'whiteboard.bytes')
    assert.deepEqual(args,{revision:7,offset:0})
    return chunk(input)
  })
  const view=client()
  const state=view.assistantStatus(id)
  const {token,canViewResult}=state.task.preview
  assert.equal(canViewResult,false)
  assert.equal(view.assistantStatus(id).task.preview.token,token)
  assert.doesNotMatch(JSON.stringify(state),/document:|input_sha256|genshin-plan/)
  const read=(who=view,src='input')=>who.primaryChunk(id,token,src,0)
  assert.equal((await read(client())).reason,'primary_changed')
  assert.equal((await read(client({...owner(),interactions:'observe'}))).reason,'confirmation_unavailable')
  assert.equal((await read(view,'result')).reason,'primary_changed')
  assert.equal((await view.primaryChunk('other',token,'input',0)).reason,'primary_changed')
  assert.deepEqual(reads,[])
  assert.deepEqual(await read(),chunk(input))
  assert.deepEqual(reads,['candidate.summary','whiteboard.bytes','candidate.summary'])
  view.assistantStatus('another')
  assert.notEqual(view.assistantStatus(id).task.preview.token,token)
  assert.equal((await read()).reason,'primary_changed')
  const active=view.assistantStatus(id).task.preview
  h.agent.status='running'
  assert.equal((await view.primaryChunk(id,active.token,'input',0)).reason,'primary_changed')
  assert.equal(view.assistantStatus(id).task.preview,undefined)
  assert.equal(reads.length,3)
})

test('a delayed result cannot resume after switching chats or overwrite a revision after an edit',windows,async t=>{
  const h=await harness(t,'build')
  const id=h.agent.id
  await h.submit()
  await h.get()
  const result=Buffer.from('{"kind":"historical_calculation_snapshot"}')
  const progress={...head,run:{...run('r'),can_accept:true,calculation_currency:'current',artifact_sha256:hash(result)}}
  const late=Promise.withResolvers(),reads=[]
  const view=service(t,h,async (session,method,args,op)=>{
    assert.equal(session,id)
    assert.equal(op,undefined)
    reads.push(method)
    if(method==='candidate.progress')return reads.length===1?late.promise:progress
    if(method==='candidate.summary')return summary('r')
    assert.equal(method,'artifact.read')
    assert.deepEqual(args,{run_id:'r',role:'calculated',offset:0})
    return {...chunk(result),role:'calculated'}
  })()
  const preview=()=>view.assistantStatus(id).task.preview
  const first=preview()
  assert.equal(first.canViewResult,true)
  const pending=view.primaryChunk(id,first.token,'result',0)
  view.assistantStatus('another')
  const current=preview()
  late.resolve(progress)
  assert.equal((await pending).reason,'primary_changed')
  assert.deepEqual(reads,['candidate.progress'])
  assert.deepEqual(await view.primaryChunk(id,current.token,'result',0),{...chunk(result),role:'calculated'})
  h.handlers['candidate.change']={revision:8,input_sha256:'b'.repeat(64)}
  await h.call('candidate',{action:'patch',expected_revision:7,request:{operations:[]}})
  assert.equal((await view.primaryChunk(id,current.token,'result',0)).reason,'primary_changed')
  assert.equal(preview().canViewResult,false)
})
