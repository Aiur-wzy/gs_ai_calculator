// Exercise the approved journal with a real worker. Consent is an explicit test
// driver here; this does not claim that a person clicked the Windows dialog.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createInbox } from '../host/inbox.mjs'
import { WorkerChannel } from '../host/worker.mjs'

const [exe,db,input,output]=process.argv.slice(2,6).map(v=>resolve(v))
if (!output) throw new Error('Provide the frozen worker EXE, database, a whiteboard plan and a scratch output directory.')
await mkdir(output,{recursive:true})
const scratch=await mkdtemp(join(output,'handoff-'))
const windowsProvider={spawn(spec) {
  const child=spawn(spec.argv[0],spec.argv.slice(1),{cwd:spec.cwd,windowsHide:true,stdio:['pipe','pipe','ignore']})
  const done=new Promise((yes,no)=>{child.once('error',no);child.once('close',exitCode=>yes({exitCode}))})
  return {stdin:child.stdin,stdout:child.stdout,done,terminate:()=>child.kill()}
}}
const channel=new WorkerChannel(windowsProvider,{command:exe,cwd:dirname(exe),database:db,stateDir:join(scratch,'worker'),
  args:process.argv.includes('--immutable-database')?['--immutable-database']:[]})
async function invoke(session,method,params,op) {
  const {scope_id}=await channel.request('domain.bind',{session_id:session})
  return channel.request(method,params,scope_id,op)
}
const inbox=createInbox(join(scratch,'inbox'),invoke)
try {
  const session='test-whiteboard-owner', plan=JSON.parse(await readFile(input,'utf8'))
  assert.ok(plan.extensions?.whiteboard_handoff)
  await channel.request('runtime.hello',{required_methods:['whiteboard.current','whiteboard.apply']})
  const draft=await invoke(session,'candidate.edit',{expected_revision:0,plan},'edit')
  let run=await invoke(session,'run.submit',{expected_revision:draft.revision,input_sha256:draft.input_sha256},'submit')
  const end=Date.now()+90_000
  while (['queued','running'].includes(run.state)&&Date.now()<end) {
    await delay(100); run=await invoke(session,'run.get',{run_id:run.run_id})
  }
  assert.equal(run.calculation_status,'complete')
  await assert.rejects(inbox.submit('unrelated-session',run.run_id))
  const submission=await inbox.submit(session,run.run_id)
  assert.equal(submission.state,'waiting_for_user')
  const [entry]=(await inbox.list()).items
  assert.equal(entry.kind,'whiteboard')
  assert.ok(entry.changes.fields.includes('actions'))
  const resultPage=await inbox.read(entry.ticket,0,'calculated')
  assert.ok(resultPage.bytes>0 && /^[a-f0-9]{64}$/.test(resultPage.sha256))
  const resultChunks=[]
  let page=resultPage
  for (;;) {
    assert.equal(page.sha256,resultPage.sha256)
    resultChunks.push(Buffer.from(page.content_base64,'base64'))
    if(page.next_offset===null) break
    page=await inbox.read(entry.ticket,page.next_offset,'calculated')
  }
  const resultBytes=Buffer.concat(resultChunks)
  assert.equal(createHash('sha256').update(resultBytes).digest('hex'),resultPage.sha256)
  const snapshot=JSON.parse(resultBytes)
  assert.equal(snapshot.kind,'historical_calculation_snapshot')
  assert.ok(snapshot.calculated.result.hits.length)
  assert.equal((await inbox.approve(entry.ticket,async()=>false)).applied,false)
  assert.equal((await inbox.read(entry.ticket,0,true)).reason,'document_not_applied')
  assert.equal((await inbox.approve(entry.ticket,async shown=>shown.targetId===entry.targetId)).applied,true)
  assert.equal((await inbox.approve(entry.ticket,async()=>assert.fail())).applied,true)
  const raw=await inbox.read(entry.ticket,0,true)
  const bytes=Buffer.from(raw.content_base64,'base64')
  assert.equal(raw.bytes,bytes.length)
  assert.equal(raw.sha256,createHash('sha256').update(bytes).digest('hex'))
  assert.equal(JSON.parse(bytes).board_id,plan.extensions.whiteboard_handoff.board.board_id)
  const facts={passed:true,worker:'frozen',scope:'isolated',consent:'test_driver',
    crossSession:'denied',decline:'no_document',confirmed:'applied',repeated:'idempotent',
    documentKind:raw.kind,documentBytes:raw.bytes,documentDigest:raw.sha256,reviewedHits:snapshot.calculated.result.hits.length,changes:entry.changes}
  await writeFile(join(scratch,'report.json'),JSON.stringify(facts))
  console.log(JSON.stringify({...facts,report:join(scratch,'report.json')}))
} finally { await inbox.close(); await channel.close() }
