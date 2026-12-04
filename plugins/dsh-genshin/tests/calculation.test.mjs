import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash, randomUUID} from 'node:crypto'
import {createCalculations, uiSessionPrefix} from '../host/calculation.mjs'
import {NativePlanFile, readPlanFile} from '../host/plan-file.mjs'

const bytes = Buffer.from(JSON.stringify({kind:'genshin-plan', name:'白板'.repeat(45_000)}))
const sha = createHash('sha256').update(bytes).digest('hex')
const send = (service, ticket, start, end, digest=sha) => service.upload(
  ticket, digest, bytes.length, start, bytes.subarray(start,end).toString('base64'))

test('large input is assembled once and a retried or concurrent submit preserves the job', async t=>{
  const ticket=randomUUID(), received=[], barrier=Promise.withResolvers()
  const service=createCalculations(async (...args)=>{received.push(args);await barrier.promise;return {run_id:'r'}})
  t.after(service.close)
  assert.deepEqual(send(service,ticket,0,100_000),{received:100_000})
  assert.deepEqual(send(service,ticket,0,100_000),{received:100_000})
  await assert.rejects(service.start(ticket),/upload_incomplete/)
  assert.throws(()=>send(service,ticket,100_001,102_000),/invalid_plan_chunk/)
  assert.throws(()=>send(service,ticket,0,100_000,'f'.repeat(64)),/operation_conflict/)
  assert.deepEqual(send(service,ticket,100_000,bytes.length),{received:bytes.length})
  const first=service.start(ticket), retry=service.start(ticket)
  barrier.resolve()
  assert.deepEqual(await first,await retry)
  assert.deepEqual(await service.start(ticket),await first)
  assert.equal(received.length,1)
  assert.deepEqual(received[0],[uiSessionPrefix+ticket,'run.submit',{plan:new NativePlanFile(bytes)},ticket])
})

test('file SHA covers original BOM, layout and numeric tokens even when the Worker canonicalizes its own SHA',async t=>{
  const raw=Buffer.from('\ufeff{\r\n "kind":"genshin-plan", "power":1.0, "progress":1e-2\r\n}\r\n')
  const original=createHash('sha256').update(raw).digest('hex'), ticket=randomUUID()
  const service=createCalculations(async(_owner,_op,params)=>{
    assert.deepEqual(params.plan.content,raw.subarray(3))
    return {run_id:'r',input_sha256:'canonical'}
  })
  t.after(service.close)
  service.upload(ticket,original,raw.length,0,raw.toString('base64'))
  const result=await service.start(ticket)
  assert.equal(result.source_sha256,original)
  assert.equal(result.input_sha256,'canonical')
  assert.equal(readPlanFile(raw).progress,.01)
})

test('browser and Host reject numeric loss and malformed UTF-8; exactly displayed integers survive',async t=>{
  const service=createCalculations(async()=>assert.fail('unexpected Worker call'))
  t.after(service.close)
  for(const literal of ['9007199254740993','-9007199254740993','1000000000000000100','1e999']){
    const raw=Buffer.from('{"kind":"genshin-plan","external_id":'+literal+'}')
    assert.throws(()=>readPlanFile(raw),e=>e.code==='unsupported_plan_number'&&e.message.includes('external_id'))
    const ticket=randomUUID(),sha=createHash('sha256').update(raw).digest('hex')
    service.upload(ticket,sha,raw.length,0,raw.toString('base64'))
    await assert.rejects(service.start(ticket),e=>e.code==='unsupported_plan_number')
  }
  assert.equal(readPlanFile(Buffer.from('{"id":9007199254740992}')).id,9007199254740992)
  assert.throws(()=>readPlanFile(Buffer.from([0xc3,0x28])),e=>e.code==='invalid_plan_encoding')
})

test('input limits, checksums and invalid plan types stop at upload; scope and artifact role are fixed', async t=>{
  const ticket=randomUUID(), other=randomUUID(), calls=[]
  const service=createCalculations(async (...args)=>{calls.push(args);return {}})
  t.after(service.close)
  assert.throws(()=>service.upload(ticket,sha,10_000_000,0,'eA=='),/input_too_large/)
  assert.throws(()=>service.upload(ticket,sha,2,0,'bad!'),/invalid_plan_chunk/)
  assert.throws(()=>send(service,ticket,0,210_000),/invalid_plan_chunk/)
  send(service,ticket,0,100_000,'0'.repeat(64))
  send(service,ticket,100_000,bytes.length,'0'.repeat(64))
  await assert.rejects(service.start(ticket),/input_digest_changed/)
  const raw=Buffer.from('{"kind":"historical_calculation_snapshot"}')
  service.upload(ticket,createHash('sha256').update(raw).digest('hex'),raw.length,0,raw.toString('base64'))
  await assert.rejects(service.start(ticket),/invalid_plan/)
  assert.equal(calls.length,0)
  await service.get(ticket,'r');await service.read(other,'r',1);await service.cancel(ticket,'r')
  assert.deepEqual(calls,[[uiSessionPrefix+ticket,'run.get',{run_id:'r'}],
    [uiSessionPrefix+other,'artifact.read',{run_id:'r',role:'calculated',offset:1}],
    [uiSessionPrefix+ticket,'run.cancel',{run_id:'r'},'cancel-'+ticket]])
  assert.throws(()=>service.read('a-chat-session','r',0),/invalid_calculation_ticket/)
})
