// Run with agent-runtime/node.exe plugins/dsh-genshin/tests/primary-worker.mjs
// --worker <frozen exe> or --python <interpreter>. No arguments checks the
// desk40j compatibility response using the local signed db-7.3.50-r1. Only
// fixture setup writes candidate/run records, all in a private temporary root.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdtemp,readFile,realpath,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {basename,dirname,join,resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {parseArgs} from 'node:util'
import {checkSample,sampleForDatabase} from '../client-src/sample/identity.mjs'
import {NativePlanFile,readPlanFile} from '../host/plan-file.mjs'
import {primaryChunk} from '../host/primary-preview.mjs'
import {documentId} from '../host/task-store.mjs'
import {WorkerChannel} from '../host/worker.mjs'

const {values}=parseArgs({options:{worker:{type:'string'},python:{type:'string'},database:{type:'string'}}})
assert.ok(!values.worker || !values.python,'Choose either a frozen Worker or Python')
const repo=resolve(import.meta.dirname,'../../..')
const base=join(repo,'build/dsh-local-sync')
const command=resolve(values.worker??values.python??join(base,'workers/desk40j/dist/GenshinDSHWorker/GenshinDSHWorker.exe'))
const database=resolve(values.database??join(base,'databases','db-7.3.50-r1','genshin.db'))
const build=values.python?null:(await readFile(join(dirname(command),'_internal/dsh-worker-build.txt'),'utf8')).trim()
if(build!==null)assert.match(build,/^worker-[a-f0-9]{32}$/)
const legacy=build==='worker-a11134713a364e439ccba95016200bcb'
if(!values.worker&&!values.python)assert.ok(legacy,'unexpected desk40j Worker')
const allowed=['candidate.summary','candidate.progress','whiteboard.bytes','whiteboard.draft','artifact.read']
const session=documentId('offline-primary','双宗室')
const digest=bytes=>createHash('sha256').update(bytes).digest('hex')

async function exercise(channel) {
  const required=['domain.bind','data.query','candidate.edit','candidate.change','run.submit','run.get',...allowed]
  const hello=await channel.request('runtime.hello',{required_methods:required})
  assert.equal(hello.protocol,1)
  assert.equal(hello.worker_build_id,build)
  for(const method of required)assert.ok(hello.methods.includes(method),method)
  const {scope_id}=await channel.request('domain.bind',{session_id:session})
  const call=(method,params={},operation,signal)=>channel.request(method,params,scope_id,operation,signal)
  const info=await call('data.query',{view:'qualification'})
  assert.equal(info.qualified,true)
  assert.equal(info.authority,'signed_pair')
  const pair=sampleForDatabase(info.database_release_id)
  assert.ok(pair,'No reviewed preview fixture for '+info.database_release_id)
  assert.equal(hello.worker_version,pair.producer)
  assert.equal(info.catalog.source_upstream_commit,pair.upstream)
  const sample=await readFile(new URL('../client-src/sample/'+pair.stem+'.plan.json',import.meta.url))
  const source=readPlanFile(sample)
  assert.equal((await call('candidate.summary')).revision,0)

  const board=await call('candidate.change',{action:'new_board',expected_revision:0},'blank')
  assert.equal(board.revision,1)
  async function calculate(operation) {
    const {run_id}=await call('run.submit',{expected_revision:draft.revision,input_sha256:draft.input_sha256},operation)
    const end=Date.now()+60_000
    for (;;) {
      const receipt=await call('run.get',{run_id})
      if (!['running','queued','cancelling'].includes(receipt.state)) {
        assert.equal(receipt.state,'settled')
        assert.equal(receipt.calculation_status,'complete')
        assert.equal(receipt.qualification?.can_accept,true)
        assert.equal(receipt.input_revision,draft.revision)
        assert.equal(receipt.input_sha256,draft.input_sha256)
        return receipt
      }
      assert.ok(Date.now()<end,'fixture run timed out')
      await delay(100)
    }
  }
  // Retain a stale ref intentionally. Worker receipts must independently
  // reject new submissions and edits even if no Host notification arrived.
  const reference=(head,run)=>({session,current:()=>true,primary:{revision:head.revision,
    sha:head.input_sha256,run:run?.run_id,state:run?.state}})
  const seen=[]
  function invoke(id,method,params,op,signal) {
    assert.equal(id,session)
    assert.ok(allowed.includes(method),method)
    assert.equal(op,undefined)
    seen.push(method)
    return call(method,params,op,signal)
  }
  const signal=AbortSignal.timeout(120_000)
  const read=(ref,kind,offset=0)=>primaryChunk(ref,kind,offset,invoke,signal)
  async function file(ref,kind,reader=invoke) {
    const pieces=[]
    let offset=0,sha256,bytes
    do {
      const part=await primaryChunk(ref,kind,offset,reader,signal)
      assert.equal(part.reason,undefined,kind+' preview failed with '+part.reason)
      sha256??=part.sha256
      bytes??=part.bytes
      assert.equal(part.sha256,sha256)
      assert.equal(part.bytes,bytes)
      assert.equal(part.offset,offset)
      pieces.push(Buffer.from(part.content_base64,'base64'))
      offset=part.next_offset
    } while (offset!==null)
    const raw=Buffer.concat(pieces)
    assert.equal(raw.length,bytes)
    assert.equal(digest(raw),sha256)
    return {doc:readPlanFile(raw),sha256,bytes,chunks:pieces.length}
  }

  const blank=reference(board)
  if (legacy) assert.deepEqual(await read(blank,'input'),{reason:'worker_incompatible'})
  else {
    const {doc,sha256}=await file(blank,'input')
    assert.equal(doc.kind,'genshin-whiteboard')
    assert.equal(sha256,board.input_sha256)
  }
  assert.deepEqual(await read(blank,'result'),{reason:'result_unavailable'})
  const draft=await call('candidate.edit',{expected_revision:board.revision,plan:new NativePlanFile(sample)},'import')
  assert.equal(draft.revision,board.revision+1)
  const run=await calculate('run')
  const ref=reference(draft,run)
  const before=await call('candidate.summary')
  const input=legacy?null:await file(ref,'input')
  if(legacy)assert.deepEqual(await read(ref,'input'),{reason:'worker_incompatible'})
  else assert.deepEqual(input.doc,source)
  const result=await file(ref,'result')
  assert.equal(result.sha256,run.artifacts.find(a=>a.role==='calculated').sha256)
  checkSample(pair,source,result.doc)
  const {hits,summary}=result.doc.calculated.result
  assert.equal(hits.length,6)
  assert.equal(summary.total_damage,6156)
  assert.equal(summary.dps,384.75)
  assert.deepEqual(await call('candidate.summary'),before)

  // Exercise a real page boundary even when a smaller fixture fits one frame.
  const smallPages=(id,method,params,...rest)=>invoke(id,method,
    method==='artifact.read'?{...params,limit:32*1024}:params,...rest)
  const first=await primaryChunk(ref,'result',0,smallPages,signal)
  assert.equal(first.next_offset,32*1024)
  const retry=await calculate('retry')
  assert.notEqual(retry.run_id,run.run_id)
  assert.deepEqual(await primaryChunk(ref,'result',first.next_offset,smallPages,signal),{reason:'primary_changed'})
  assert.deepEqual(await read(ref,'result'),{reason:'primary_changed'})
  const last=reference(draft,retry)
  const paged=await file(last,'result',smallPages)
  assert.ok(paged.chunks>1)
  assert.equal(paged.sha256,retry.artifacts.find(a=>a.role==='calculated').sha256)

  // Empty external supplements are valid but stripped by native_input. This
  // forces the read-only normalized projection check on the actual Worker.
  const plan=structuredClone(source)
  plan.manual_template.meta.name+=' · 修改稿'
  plan.external_damage_supplements=[]
  const edit=await call('candidate.edit',{expected_revision:draft.revision,plan},'edit')
  assert.equal(edit.revision,draft.revision+1)
  assert.notEqual(edit.input_sha256,draft.input_sha256)
  const after=await call('candidate.summary')
  assert.deepEqual(await read(last,'input'),{reason:'primary_changed'})
  assert.deepEqual(await read(last,'result'),{reason:'primary_changed'})
  const next=reference(edit)
  if(legacy)assert.deepEqual(await read(next,'input'),{reason:'worker_incompatible'})
  else {
    const normalized=await file(next,'input')
    assert.notEqual(normalized.sha256,edit.input_sha256)
    assert.ok(seen.includes('whiteboard.draft'))
    delete plan.external_damage_supplements
    assert.deepEqual(normalized.doc,plan)
  }
  assert.deepEqual(await read(next,'result'),{reason:'result_unavailable'})
  assert.deepEqual(await call('candidate.summary'),after)

  return {worker:hello.worker_version,build,database:info.database_release_id,authority:info.authority,
    ...(legacy?{input:'worker_incompatible'}:{inputBytes:input.bytes,normalizedInput:true,blankBoard:true}),
    resultBytes:result.bytes,resultChunks:result.chunks,pagedChunks:paged.chunks,hits:hits.length,
    damage:summary.total_damage,dps:summary.dps,retryBlocked:true,staleBlocked:true}
}

const parent=await realpath(tmpdir())
const root=await mkdtemp(join(parent,'gs-primary-'))
let channel,child,report
try {
  const provider={spawn({argv,cwd,env}) {
    child=spawn(argv[0],argv.slice(1),{cwd,windowsHide:true,timeout:180_000,
      env:{...process.env,...env},stdio:['pipe','pipe','inherit']})
    const done=new Promise((ok,fail)=>child.once('error',fail).once('close',ok))
    return {stdin:child.stdin,stdout:child.stdout,done,terminate:()=>child.stdin.end()}
  }}
  const options=values.python?{cwd:repo,pythonPath:join(repo,'src'),args:['-B','-m','genshin_app.dsh_plugin_worker']}:
    {cwd:dirname(command),args:[]}
  channel=new WorkerChannel(provider,{command,database,stateDir:join(root,'state'),...options,
    args:[...options.args,'--immutable-database']})
  report=await exercise(channel)
} finally {
  await channel?.close()
  const target=await realpath(root)
  assert.equal(dirname(target),parent)
  assert.equal(target,root)
  assert.ok(basename(target).startsWith('gs-primary-'))
  await rm(target,{recursive:true,maxRetries:5})
}
assert.equal(child.exitCode,0)
console.log(JSON.stringify({...report,isolatedStateRemoved:true}))
