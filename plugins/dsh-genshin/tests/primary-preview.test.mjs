import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {primaryChunk} from '../host/primary-preview.mjs'

const sha = data=>createHash('sha256').update(data).digest('hex')
const input = Buffer.from('{"title":"主稿"}')
const result = Buffer.from('{"result":"本稿计算包"}')
const other = sha('different')

function fixture(size=512*1024) {
  const session='document:'+sha('chat and named draft')
  const ref={session,primary:{revision:3,sha:sha(input),run:'main'},current:()=>true}
  const head={revision:3,input_sha256:sha(input)}
  const summary={...head,recent_runs:[{run_id:'main',sha:sha(input),state:'settled',
    matches_current_revision:true,same_input_bytes:true}]}
  const run={run_id:'main',input_revision:3,input_sha256:sha(input),state:'settled',
    calculation_currency:'current',calculation_status:'complete',can_accept:true,artifact_sha256:sha(result)}
  const progress={...head,run}
  const projection={draft_only:true,review:{...head,target_kind:'native',run_id:'draft-3',target_fingerprint:sha(input)}}
  const controller=new AbortController(), calls=[]
  const handlers={
    'candidate.summary':()=>summary,
    'candidate.progress':()=>progress,
    'whiteboard.draft':()=>projection,
    'whiteboard.bytes':({offset})=>part(input,offset),
    'artifact.read':({offset})=>({...part(result,offset),role:'calculated'}),
  }
  function part(data,offset) {
    const end=Math.min(data.length,offset+size)
    return {offset,bytes:data.length,sha256:sha(data),next_offset:end<data.length?end:null,
      content_base64:data.subarray(offset,end).toString('base64')}
  }
  function invoke(...args) {
    calls.push(args)
    return handlers[args[1]](args[2])
  }
  const methods=()=>calls.map(call=>call[1])
  const read=(source,offset=0)=>primaryChunk(ref,source,offset,invoke,controller.signal)
  return {ref,summary,run,progress,projection,controller,calls,handlers,part,methods,read}
}

test('a failed calculation cannot prevent reading its current input, and no private fields cross the boundary',async()=>{
  const h=fixture()
  Object.assign(h.ref.primary,{state:'failed'})
  h.summary.recent_runs[0].state='failed'
  h.handlers['whiteboard.bytes']=()=>({...h.part(input,0),path:'private',review:{},owner:'other'})
  assert.deepEqual(await h.read('input'),h.part(input,0))
  assert.deepEqual(h.methods(),['candidate.summary','whiteboard.bytes','candidate.summary'])
  assert.deepEqual(h.calls[1][2],{revision:3,offset:0})
  assert.deepEqual(await h.read('result'),{reason:'result_unavailable'})
  delete h.ref.primary.run
  assert.deepEqual(await h.read('input'),h.part(input,0))
  assert.deepEqual(await h.read('result'),{reason:'result_unavailable'})
})

test('a normalized native input needs the exact Worker projection of the bound revision',async()=>{
  const h=fixture()
  h.ref.primary.sha=h.progress.input_sha256=h.summary.input_sha256=h.projection.review.input_sha256=other
  assert.deepEqual(await h.read('input'),h.part(input,0))
  assert.deepEqual(h.methods(),['candidate.summary','whiteboard.bytes','whiteboard.draft','candidate.progress','candidate.summary'])
  assert.deepEqual(h.calls[2][2],{revision:3})
  for (const patch of [{revision:4},{input_sha256:sha(input)},{run_id:'main'},
    {target_kind:'whiteboard'},{target_fingerprint:other}]) {
    const previous=h.projection.review
    h.projection.review={...previous,...patch}
    assert.deepEqual(await h.read('input'),{reason:'artifact_changed'})
    h.projection.review=previous
  }
  h.projection.draft_only=false
  assert.deepEqual(await h.read('input'),{reason:'artifact_changed'})
  h.projection.draft_only=true
  h.handlers['candidate.progress']=()=>{throw Object.assign(Error(),{code:'checkpoint_changed'})}
  assert.deepEqual(await h.read('input'),{reason:'artifact_changed'})
})

test('only a verified result streams, with two full checks and inexpensive intermediate reads',async()=>{
  const h=fixture(4)
  h.summary.recent_runs.unshift({...h.summary.recent_runs[0],run_id:'file',matches_current_revision:false})
  const offsets=[]
  for (let offset=0;offset!==null;) {
    offsets.push(offset)
    const chunk=await h.read('result',offset)
    assert.deepEqual(chunk,{...h.part(result,offset),role:'calculated'})
    offset=chunk.next_offset
  }
  assert.deepEqual(h.methods(),['candidate.progress',...offsets.flatMap((_,i)=>
    ['artifact.read',i+1===offsets.length?'candidate.progress':'candidate.summary'])])
  for(const [id,method,args,operation,signal] of h.calls) {
    assert.equal(id,h.ref.session)
    assert.equal(operation,undefined)
    assert.equal(signal,h.controller.signal)
    assert.deepEqual(args,method==='artifact.read'?{run_id:'main',role:'calculated',offset:offsets.shift()}:{})
  }
  assert.deepEqual(await h.read('result',4),{reason:'invalid_chunk_request'})
})

test('stale, failed, unqualified and diagnostic runs never reach artifact.read',async()=>{
  for(const patch of [{run_id:'another'},{input_sha256:other},{input_revision:4},{state:'failed'},
    {state:'running'},{calculation_currency:'stale'},{calculation_status:'diagnostic'},
    {can_accept:false},{artifact_sha256:null},{evidence_error:'missing'}]) {
    const h=fixture()
    Object.assign(h.run,patch)
    assert.ok((await h.read('result')).reason)
    assert.deepEqual(h.methods(),['candidate.progress'])
  }
  const h=fixture()
  h.progress.revision++
  assert.deepEqual(await h.read('result'),{reason:'primary_changed'})
  h.summary.input_sha256=other
  assert.deepEqual(await h.read('input'),{reason:'primary_changed'})
  assert.deepEqual(h.methods(),['candidate.progress','candidate.summary'])
})

test('a newer failed retry on the very same revision interrupts a download',async()=>{
  const h=fixture(4)
  assert.equal((await h.read('result')).next_offset,4)
  h.summary.recent_runs.unshift({...h.summary.recent_runs[0],run_id:'retry',state:'failed'})
  assert.deepEqual(await h.read('result',4),{reason:'primary_changed'})
  assert.deepEqual(await h.read('result',8),{reason:'invalid_chunk_request'})
})

test('a missing, ambiguous or legacy run relationship never authorizes the next block',async()=>{
  for(const mutate of [rows=>rows.splice(0),rows=>rows.push(rows[0]),
    rows=>delete rows[0].matches_current_revision, rows=>rows[0].same_input_bytes=false]) {
    const h=fixture(4)
    mutate(h.summary.recent_runs)
    assert.ok((await h.read('result')).reason)
    assert.deepEqual(await h.read('result',4),{reason:'invalid_chunk_request'})
  }
})

test('the last chunk cannot finish after a concurrent edit, retry, database change or artifact change',async()=>{
  const h=fixture()
  h.handlers['whiteboard.bytes']=()=>{h.summary.revision++;return h.part(input,0)}
  assert.deepEqual(await h.read('input'),{reason:'primary_changed'})
  for (const [patch,reason] of [[{run_id:'new'},'primary_changed'],[{calculation_currency:'stale'},'result_unavailable'],
    [{artifact_sha256:other},'artifact_changed']]) {
    const f=fixture()
    f.handlers['artifact.read']=()=>{Object.assign(f.run,patch);return {...f.part(result,0),role:'calculated'}}
    assert.deepEqual(await f.read('result'),{reason})
  }
})

test('ignores stale responses after cancellation or a switch of owner, document or primary',async()=>{
  for(const change of [h=>h.controller.abort(),h=>h.ref.current=()=>false,
    h=>h.ref.session='another',h=>h.ref.primary.run='later',h=>h.ref.primary.sha=other]) {
    const h=fixture(), ready=Promise.withResolvers(), pending=Promise.withResolvers()
    h.handlers['artifact.read']=()=>{ready.resolve();return pending.promise}
    const reading=h.read('result')
    await ready.promise
    change(h)
    pending.resolve({...h.part(result,0),role:'calculated'})
    assert.deepEqual(await reading,{reason:'primary_changed'})
    assert.deepEqual(h.methods(),['candidate.progress','artifact.read'])
  }
})

test('cancelling between chunks invalidates the cursor before another Worker read',async()=>{
  const h=fixture(4)
  assert.equal((await h.read('input')).next_offset,4)
  const count=h.calls.length
  h.controller.abort()
  assert.deepEqual(await h.read('input',4),{reason:'primary_changed'})
  assert.deepEqual(await h.read('input',4),{reason:'invalid_chunk_request'})
  assert.equal(h.calls.length,count)
})

test('restarting a stream suppresses its late reply and does not disturb another source or window',async()=>{
  const h=fixture(4), otherWindow=fixture(4)
  const ready=Promise.withResolvers(), pending=Promise.withResolvers()
  const fresh=h.handlers['whiteboard.bytes']
  h.handlers['whiteboard.bytes']=()=>{ready.resolve();return pending.promise}
  const old=h.read('input')
  await ready.promise
  h.handlers['whiteboard.bytes']=fresh
  assert.equal((await h.read('input')).next_offset,4)
  pending.resolve(h.part(input,0))
  assert.deepEqual(await old,{reason:'primary_changed'})
  assert.deepEqual(await otherWindow.read('input',4),{reason:'invalid_chunk_request'})
  assert.deepEqual(await h.read('result',4),{reason:'invalid_chunk_request'})
  assert.equal((await h.read('result')).next_offset,4)
  assert.equal((await h.read('input',4)).next_offset,8)
  assert.equal((await h.read('result',4)).next_offset,8)
})

test('malformed metadata, discontinuities and a false digest are rejected',async()=>{
  for(const patch of [{role:'native_plan'},{sha256:other},{offset:1},{bytes:1},{next_offset:0},
    {content_base64:'!'}, {content_base64:Buffer.alloc(result.length).toString('base64')}]) {
    const h=fixture()
    h.handlers['artifact.read']=()=>({...h.part(result,0),role:'calculated',...patch})
    assert.deepEqual(await h.read('result'),{reason:'artifact_changed'})
  }
  const h=fixture(4)
  assert.equal((await h.read('input')).next_offset,4)
  h.handlers['whiteboard.bytes']=()=>({...h.part(input,4),sha256:other})
  assert.deepEqual(await h.read('input',4),{reason:'artifact_changed'})
})

test('byte integrity covers earlier chunks as well as the final block',async()=>{
  const h=fixture(10)
  h.handlers['whiteboard.bytes']=()=>({...h.part(input,0),content_base64:Buffer.alloc(10).toString('base64')})
  assert.equal((await h.read('input')).next_offset,10)
  h.handlers['whiteboard.bytes']=()=>h.part(input,10)
  assert.deepEqual(await h.read('input',10),{reason:'artifact_changed'})
})

test('invalid requests, missing capabilities and Worker errors fail closed without leaking detail',async()=>{
  const h=fixture()
  for (const [source,offset] of [['document',0],['__proto__',0],['input',-1],['result',0.1],['input',4]])
    assert.deepEqual(await h.read(source,offset),{reason:'invalid_chunk_request'})
  delete h.ref.primary.sha
  assert.deepEqual(await h.read('input'),{reason:'primary_unavailable'})
  h.ref.primary.sha=sha(input)
  h.ref.current=()=>false
  assert.deepEqual(await h.read('input'),{reason:'primary_changed'})
  assert.deepEqual(h.calls,[])
  h.ref.current=()=>true
  h.handlers['candidate.progress']=()=>{throw Object.assign(Error('private'),{code:'worker_incompatible'})}
  assert.deepEqual(await h.read('result'),{reason:'worker_incompatible'})
  h.handlers['whiteboard.bytes']=()=>{throw Object.assign(Error('private'),{code:'internal_path'})}
  assert.deepEqual(await h.read('input'),{reason:'primary_unavailable'})
})

test('a Worker with the old draft tuple reader needs an update, with no plan reserialization fallback',async()=>{
  const h=fixture()
  h.handlers['whiteboard.bytes']=()=>{
    throw Object.assign(Error('private'),{code:'invalid_request',details:{type:'ValueError'}})
  }
  assert.deepEqual(await h.read('input'),{reason:'worker_incompatible'})
  assert.deepEqual(h.methods(),['candidate.summary','whiteboard.bytes'])
  assert.equal((await h.read('result')).sha256,sha(result))
})
