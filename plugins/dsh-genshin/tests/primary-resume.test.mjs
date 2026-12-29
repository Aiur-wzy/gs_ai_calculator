import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtemp,realpath,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {createInbox} from '../host/inbox.mjs'
import {documentId} from '../host/task-store.mjs'
import {registerPluginView} from '../host/view.mjs'
import {harness,run} from './draft-harness.mjs'

const windows={skip:process.platform!=='win32'}
const hash=data=>createHash('sha256').update(data).digest('hex')
const input=Buffer.from('{"kind":"genshin-plan","title":"private-title"}')
const result=Buffer.from('{"kind":"historical_calculation_snapshot"}')
const head={revision:7,input_sha256:hash(input)}
const chunk=data=>({bytes:data.length,sha256:hash(data),offset:0,next_offset:null,content_base64:data.toString('base64')})
const owner=()=>({principal:{kind:'owner'},interactions:'answer',signal:new AbortController().signal})
const ttl=30*60*1000

// Real tools, task store and SQLite inbox. Only the Worker and local peer are
// simulated. The confirmation callback is used solely to set up saved rows.
async function setup(t,{mode='build',named=false,calculate=true,sync=true}={}) {
  const h=await harness(t,mode,'请做一份拉表计算。')
  const id=h.agent.id, doc=named?{document:'方案甲'}:{}
  const session=documentId(id,doc.document)
  const temp=await realpath(tmpdir())
  const dir=await mkdtemp(join(temp,'gs-primary-resume-'))
  const calls=[]
  const receipt={...run('private-run'),input_sha256:head.input_sha256}
  const handlers={
    'whiteboard.review':()=>({can_apply:true,title:'private-title',review:{
      ...head,run_id:receipt.run_id,target_kind:'native',result_fingerprint:receipt.receipt.result_fingerprint}}),
    'whiteboard.draft':()=>({can_apply:true,draft_only:true,review:{...head,run_id:'draft-7',
      result_fingerprint:null,target_kind:'native'}}),
    'whiteboard.apply':()=>({status:'applied',target_kind:'native'}),
    'candidate.summary':()=>head,
    'candidate.progress':()=>({...head,run:{...receipt,can_accept:true,calculation_currency:'current',
      artifact_sha256:hash(result)}}),
    'whiteboard.bytes':()=>chunk(input),
    'artifact.read':()=>({...chunk(result),role:'calculated'}),
  }
  const invoke=async(scope,method,args,op)=>{
    calls.push({scope,method,args,op})
    assert.equal(scope,session)
    assert.ok(Object.hasOwn(handlers,method),method)
    return handlers[method]()
  }
  const inbox=createInbox(dir,invoke,sync?h.assistant.syncReview:undefined)
  t.after(async()=>{
    await inbox.close()
    assert.equal(await realpath(dir),dir)
    assert.equal(dirname(dir),temp)
    await rm(dir,{recursive:true,maxRetries:3})
  })
  Object.assign(h.domain,{remember:inbox.remember,reviewStatus:inbox.status,
    submitForReview:(s,r,signal,gate)=>inbox.submit(s,r,signal,undefined,gate),
    submitDraft:(s,revision,signal,gate)=>inbox.submit(s,null,signal,revision,gate)})
  Object.assign(h.handlers,{'candidate.change':head,'candidate.summary':head,
    'run.submit':{...receipt,state:'queued',sequence:1},'run.get':receipt})
  const ctx={profileContext:{dir},on(name,dispose){if(name==='dispose')t.after(dispose)}}
  const service=registerPluginView(ctx,class{},null,null,inbox,null,invoke,h.assistant)
  const client=(peer=owner())=>Object.assign(Object.create(service),{
    ctx:{invocation:{peer,signal:new AbortController().signal}}})
  const view=client()
  h.agent.status='running'
  await h.call('candidate',{...doc,action:'new_plan',expected_revision:0})
  if(calculate) {
    await h.call('calculate',{...doc,expected_revision:head.revision,input_sha256:head.input_sha256})
    await h.call('run',{...doc,action:'get',run_id:receipt.run_id,wait_ms:0})
  }
  h.agent.status='idle'
  async function submit(inputOnly=false) {
    h.agent.status='running'
    const response=await h.call('review_handoff',{...doc,...(inputOnly?
      {action:'draft',revision:head.revision}:{run_id:receipt.run_id})})
    h.agent.status='idle'
    assert.equal(response.document_state,'waiting_for_user')
    const {items}=await inbox.list()
    assert.equal(items.length,1)
    assert.equal(items[0].session,session)
    assert.equal(items[0].sourceSession,id)
    return items[0]
  }
  function snapshot() {
    const db=new DatabaseSync(join(dir,'inbox.sqlite'),{readOnly:true})
    try {
      return {reviews:db.prepare('SELECT * FROM reviews ORDER BY rowid').all(),
        task:structuredClone(h.assistant.task(h.agent).task),tools:h.calls.length,
        actions:calls.filter(c=>!['candidate.summary','candidate.progress','whiteboard.bytes','artifact.read'].includes(c.method))}
    } finally {db.close()}
  }
  const read=(preview,source='input')=>view.primaryChunk(id,preview.token,source,0)
  return {h,id,session,handlers,calls,inbox,client,view,submit,snapshot,read,
    header:()=>view.sessionReviews(id),status:()=>view.assistantStatus(id)}
}

function clock(t,card) {
  const expires=Date.parse(card.expiresAt)
  assert.equal(expires-Date.parse(card.createdAt),ttl)
  const time={now:expires}
  t.mock.method(Date,'now',()=>time.now)
  return time
}

async function previews(f,reason,canViewResult=true) {
  const header=await f.header()
  assert.equal(header.sessionId,f.id)
  assert.equal(header.pendingCount+header.applyingCount,0)
  const {resume}=header
  assert.ok(resume)
  assert.match(resume.token,/^[0-9a-f-]{36}$/)
  assert.deepEqual(resume,{reason,revision:7,canViewResult,token:resume.token})
  const state=await f.status()
  const {preview}=state.task
  assert.ok(preview)
  assert.match(preview.token,/^[0-9a-f-]{36}$/)
  assert.deepEqual(preview,{token:preview.token,canViewResult})
  assert.doesNotMatch(JSON.stringify([header,state]),/private-run|private-title|private-feedback|input_sha256|document:/)
  for(const item of [resume,preview]){
    assert.deepEqual(await f.read(item),chunk(input))
    assert.deepEqual(await f.read(item,'result'),canViewResult?
      {...chunk(result),role:'calculated'}:{reason:'primary_changed'})
  }
  assert.deepEqual((await f.header()).resume,resume)
  assert.deepEqual((await f.status()).task.preview,preview)
  return {resume,preview,state}
}

test('a named unsent primary can be read from either surface without creating a ticket',windows,async t=>{
  const f=await setup(t,{named:true})
  const before=f.snapshot()
  assert.deepEqual(before.reviews,[])
  const {resume,preview}=await previews(f,'draft')
  for(const call of f.calls){
    assert.equal(call.scope,f.session)
    assert.equal(call.op,undefined)
    if(call.method==='whiteboard.bytes')assert.deepEqual(call.args,{revision:7,offset:0})
    if(call.method==='artifact.read')assert.deepEqual(call.args,{run_id:'private-run',role:'calculated',offset:0})
  }
  assert.deepEqual(f.snapshot(),before)
  assert.equal((await f.view.primaryChunk('another',resume.token,'input',0)).reason,'primary_changed')
  assert.equal((await f.client().primaryChunk(f.id,resume.token,'input',0)).reason,'primary_changed')
  assert.equal((await f.client({...owner(),interactions:'observe'}).sessionReviews(f.id)).available,false)
  assert.equal((await f.view.sessionReviews('another')).resume,undefined)
  assert.equal((await f.read(resume)).reason,'primary_changed')
  assert.deepEqual(await f.read(preview),chunk(input))
  assert.notEqual((await f.header()).resume.token,resume.token)
  assert.equal((await f.view.sessionReviews(f.session)).available,false)
  f.h.agent.status='running'
  assert.equal((await f.header()).resume,undefined)
  assert.equal((await f.read(preview)).reason,'primary_changed')
})

test('the exact 30 minute boundary releases a named primary, without renewing the expired card',windows,async t=>{
  const f=await setup(t,{named:true})
  const card=await f.submit()
  const time=clock(t,card)
  time.now--
  const waiting=await f.header()
  assert.equal(waiting.pendingCount,1)
  assert.equal(waiting.resume,undefined)
  assert.equal((await f.status()).task.preview,undefined)
  const before=f.snapshot()
  time.now++
  const {state}=await previews(f,'expired')
  assert.equal(state.task.stage,'审核卡已过期')
  assert.equal((await f.inbox.inboxTicket(card.ticket)).available,false)
  assert.equal((await f.inbox.status(f.session,'private-run')).document_state,'expired')
  assert.deepEqual(f.snapshot(),before)
})

test('returned results stay readable after a local return or a decision from another Host',windows,async t=>{
  for (const sync of [true,false]) {
    const f=await setup(t,{sync})
    const {ticket}=await f.submit()
    assert.equal((await f.inbox.returnForChanges(ticket,'private-feedback')).returned,true)
    const before=f.snapshot()
    const {state}=await previews(f,'returned')
    assert.equal(state.task.stage,'已退回')
    assert.deepEqual(f.snapshot(),before)
    assert.equal((await f.inbox.status(f.session,'private-run')).feedback,'private-feedback')
  }
})

test('an input-only card never exposes a calculation, even if this primary had already settled',windows,async t=>{
  const f=await setup(t)
  const card=await f.submit(true)
  assert.equal(card.draftOnly,true)
  assert.equal((await f.status()).task.preview,undefined)
  clock(t,card)
  const before=f.snapshot()
  await previews(f,'expired',false)
  assert.equal(f.calls.some(c=>c.method==='artifact.read'),false)
  assert.deepEqual(f.snapshot(),before)
})

test('flow can resume a returned draft with no calculation, and keeps its input-only status',windows,async t=>{
  const f=await setup(t,{mode:'flow',calculate:false})
  const card=await f.submit(true)
  assert.equal((await f.inbox.returnForChanges(card.ticket,'private-feedback')).returned,true)
  const before=f.snapshot()
  const {state}=await previews(f,'returned',false)
  assert.equal(state.flow.handoff,'returned')
  assert.equal(state.flow.inputOnly,true)
  assert.equal(state.flow.calculation,'none')
  assert.deepEqual(f.snapshot(),before)
})

test('a submitted, applying or saved primary cannot use a preview, even with its old draft token',windows,async t=>{
  const f=await setup(t)
  const previous=(await f.header()).resume
  const {ticket}=await f.submit()
  async function blocked(count) {
    const state=await f.header()
    assert.equal(state[count],1)
    assert.equal(state.resume,undefined)
    assert.equal((await f.status()).task.preview,undefined)
    assert.equal((await f.read(previous)).reason,'primary_changed')
  }
  await blocked('pendingCount')
  const started=Promise.withResolvers(),saved=Promise.withResolvers()
  f.handlers['whiteboard.apply']=()=>{started.resolve();return saved.promise}
  const applying=f.inbox.approve(ticket,async()=>true,new AbortController().signal)
  await started.promise
  try {await blocked('applyingCount')}
  finally {saved.resolve({status:'applied',target_kind:'native'})}
  assert.equal((await applying).applied,true)
  await blocked('savedCount')
  assert.deepEqual(f.calls.map(c=>c.method),['whiteboard.review','whiteboard.apply'])
})

test('a prior saved result stays in history without being offered as the newly edited draft',windows,async t=>{
  const f=await setup(t)
  const {ticket}=await f.submit()
  assert.equal((await f.inbox.approve(ticket,async()=>true,new AbortController().signal)).applied,true)
  const revised=Buffer.from('{"kind":"genshin-plan","revision":8}')
  f.h.handlers['candidate.change']={revision:8,input_sha256:hash(revised)}
  f.h.agent.status='running'
  await f.h.call('candidate',{action:'patch',expected_revision:7,request:{operations:[]}})
  f.h.agent.status='idle'
  f.handlers['candidate.summary']=()=>f.h.handlers['candidate.change']
  f.handlers['whiteboard.bytes']=()=>chunk(revised)
  const before=f.snapshot()
  const {savedCount,items,resume}=await f.header()
  assert.equal(savedCount,1)
  assert.equal(items[0].ticket,ticket)
  assert.equal(items[0].revision,7)
  assert.deepEqual(resume,{revision:8,reason:'draft',canViewResult:false,token:resume.token})
  assert.deepEqual(await f.read(resume),chunk(revised))
  assert.deepEqual(await f.read(resume,'result'),{reason:'primary_changed'})
  assert.deepEqual(f.snapshot(),before)
})

test('a failed or mismatched status read invalidates an earlier preview and never guesses a decision',windows,async t=>{
  const f=await setup(t)
  clock(t,await f.submit())
  const expired=await f.inbox.status(f.session,'private-run')
  const before=f.snapshot()
  for (const patch of [null,{revision:99},{run_id:'other'},{input_sha256:hash('other')}]) {
    f.h.domain.reviewStatus=f.inbox.status
    const {resume,preview}=await previews(f,'expired')
    f.h.domain.reviewStatus=async()=>{if(!patch)throw Error('private');return {...expired,...patch}}
    assert.equal((await f.status()).task.preview,undefined)
    assert.equal((await f.read(resume)).reason,'primary_changed')
    assert.equal((await f.header()).resume,undefined)
    assert.equal((await f.read(preview)).reason,'primary_changed')
  }
  assert.deepEqual(f.snapshot(),before)
})

test('a late decision cannot publish a preview after the user changes chats',windows,async t=>{
  const f=await setup(t)
  clock(t,await f.submit())
  const decision=await f.inbox.status(f.session,'private-run')
  const started=Promise.withResolvers(),pending=Promise.withResolvers()
  f.h.domain.reviewStatus=()=>{started.resolve();return pending.promise}
  const stale=f.header()
  await started.promise
  assert.equal((await f.view.sessionReviews('another')).resume,undefined)
  pending.resolve(decision)
  assert.equal((await stale).resume,undefined)
  assert.deepEqual(f.calls.map(c=>c.method),['whiteboard.review'])
})

test('a failed header lookup does not keep a previously issued header token alive',windows,async t=>{
  const f=await setup(t)
  clock(t,await f.submit())
  const {resume}=await f.header()
  f.inbox.sessionReviews=async()=>{throw Error('unavailable')}
  const response=await f.header()
  assert.equal(response.available,false)
  assert.equal(response.resume,undefined)
  assert.equal((await f.read(resume)).reason,'primary_changed')
})

test('a refresh in the same header does not interrupt an in-flight transfer of the same expired draft',windows,async t=>{
  const f=await setup(t)
  clock(t,await f.submit())
  const {resume}=await f.header()
  const started=Promise.withResolvers(),blocked=Promise.withResolvers()
  const bytes=f.handlers['whiteboard.bytes']
  f.handlers['whiteboard.bytes']=async()=>{started.resolve();await blocked.promise;return bytes()}
  const transfer=f.read(resume)
  await started.promise
  const requested=Promise.withResolvers(),status=Promise.withResolvers()
  f.h.domain.reviewStatus=()=>{requested.resolve();return status.promise}
  const refreshing=f.header()
  await requested.promise
  blocked.resolve()
  const read=await transfer
  status.resolve(await f.inbox.status(f.session,'private-run'))
  assert.deepEqual((await refreshing).resume,resume)
  assert.deepEqual(read,chunk(input))
})

test('a pre-expiry status arriving late cannot revoke the newer confirmed expiry',windows,async t=>{
  const f=await setup(t)
  const time=clock(t,await f.submit())
  time.now--
  const waiting=await f.inbox.status(f.session,'private-run')
  const pending=Promise.withResolvers()
  f.h.domain.reviewStatus=()=>pending.promise
  const stale=f.status()
  time.now++
  f.h.domain.reviewStatus=f.inbox.status
  const {preview}=(await f.status()).task
  pending.resolve(waiting)
  assert.equal((await stale).reason,'assistant_mode_changed')
  assert.deepEqual(await f.read(preview),chunk(input))
})

test('neither a late expiry nor a fresh confirmation after disconnection can restore an old token',windows,async t=>{
  const f=await setup(t)
  clock(t,await f.submit())
  const {resume,preview}=await previews(f,'expired')
  const expired=await f.inbox.status(f.session,'private-run')
  const pending=Promise.withResolvers()
  f.h.domain.reviewStatus=()=>pending.promise
  const stale=f.status()
  f.h.domain.reviewStatus=async()=>{throw Error('disconnected')}
  assert.equal((await f.status()).task.preview,undefined)
  assert.equal((await f.read(resume)).reason,'primary_changed')
  pending.resolve(expired)
  assert.equal((await stale).reason,'assistant_mode_changed')
  assert.equal((await f.read(resume)).reason,'primary_changed')
  // Reconnect through the embedded assistant first. The native header still
  // has its original selection, so this also checks the decision epoch.
  f.h.domain.reviewStatus=f.inbox.status
  const next=(await f.status()).task.preview
  assert.notEqual(next.token,preview.token)
  assert.deepEqual(await f.read(next),chunk(input))
  assert.equal((await f.read(resume)).reason,'primary_changed')
  const current=(await f.header()).resume
  assert.equal(current.reason,'expired')
  assert.notEqual(current.token,resume.token)
  assert.deepEqual(await f.read(current,'result'),{...chunk(result),role:'calculated'})
  for (const old of [resume,preview])assert.equal((await f.read(old)).reason,'primary_changed')
})
