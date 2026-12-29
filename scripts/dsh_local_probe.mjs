// Offline acceptance for scripts/dsh_local_sync.py. No DSH profile, model,
// approval simulator, signing key or managed activation record is involved.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {dirname, join, resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'
import {WorkerChannel} from '../plugins/dsh-genshin/host/worker.mjs'
import {NativePlanFile} from '../plugins/dsh-genshin/host/plan-file.mjs'
import {sampleForDatabase} from '../plugins/dsh-genshin/client-src/sample/identity.mjs'
import {readIndex, compatible} from '../plugins/dsh-genshin/updates/release.mjs'
import {exists, stageObject, verifyObject, publishStagedDirectory} from '../plugins/dsh-genshin/updates/storage.mjs'

const repo = resolve(import.meta.dirname, '..')
const root = join(repo, 'build', 'dsh-local-sync')
function samplePath(database) {
  const pair = sampleForDatabase(database)
  assert.ok(pair,'No reviewed offline fixture for '+database)
  return join(repo, 'plugins/dsh-genshin/client-src/sample',pair.stem+'.plan.json')
}
const digest = data => createHash('sha256').update(data).digest('hex')
const json = async file => JSON.parse(await readFile(file))
const methods = ['domain.bind','data.query','candidate.edit','candidate.summary','candidate.preflight',
  'run.submit','run.get','artifact.read','artifact.review']

// Rehydrate the *published* first pair with the shipping offline verifier.
// Only the old feed has a DSH combination signature. Never synthesize one for
// the development build or feed an App index to the DSH installer.
async function baseline(options) {
  const config = {indexUrl:pathToFileURL(options.index).href, channel:'stable',
    publicKeys:options.keys, networkDisabled:true}
  const index = readIndex(await readFile(options.index),config)
  const combo = index.combination
  assert.ok(compatible(combo,config))
  assert.equal(combo.worker.id,'worker-82bcda6334e44a12aaae3c95148e4be3')
  assert.equal(combo.database.id,'db-7.2.54-r1')
  const target = join(root,'first-release')
  const staging = !await exists(target)
  const base = staging ? join(options.scratch,'baseline') : target
  const signal = AbortSignal.timeout(240000)
  for (const kind of ['worker','database']) {
    const dir = join(base,kind)
    if (staging) await stageObject({dir:base},config,kind,combo[kind],signal,()=>{},dir)
    await verifyObject(dir,combo[kind])
  }
  if (staging) await publishStagedDirectory(base,target,signal)
  return {version:'1.0.4',build:combo.worker.id,database:combo.database.id,
    command:join(target,'worker',combo.worker.entry),db:join(target,'database',combo.database.entry),
    sample:samplePath(combo.database.id),required:[],indexSequence:index.sequence}
}

function openWorker(pair,stateDir) {
  let child
  const channel = new WorkerChannel({spawn({argv,cwd,env}) {
    child = spawn(argv[0],argv.slice(1),{cwd,env:{...process.env,...env},
      windowsHide:true,stdio:['pipe','pipe','inherit'],timeout:150000})
    return {stdin:child.stdin,stdout:child.stdout,
      terminate:()=>child.stdin.end(), // clean EOF lets the worker close its journal
      done:new Promise((ok,fail)=>{
        child.once('error',fail)
        child.once('close',code=>code===0?ok():fail(Error('worker exit '+code)))
      })}
  }},{command:pair.command,cwd:dirname(pair.command),args:['--immutable-database'],database:pair.db,stateDir})
  return {channel,child}
}

async function readResult(call,result) {
  assert.equal(result.state,'settled',JSON.stringify(result.error))
  assert.equal(result.calculation_status,'complete')
  assert.equal(result.qualification.can_accept,true)
  const entry = result.artifacts.find(row=>row.role==='calculated')
  assert.ok(entry && entry.bytes>0 && entry.bytes<=8*1024*1024)
  const parts = []
  for (let offset=0; offset<entry.bytes;) {
    const part = await call('artifact.read',{run_id:result.run_id,role:entry.role,offset})
    const bytes = Buffer.from(part.content_base64,'base64')
    assert.equal(part.sha256,entry.sha256)
    assert.ok(bytes.length>0 && offset+bytes.length<=entry.bytes)
    parts.push(bytes)
    offset += bytes.length
  }
  const bytes = Buffer.concat(parts)
  assert.equal(digest(bytes),entry.sha256)
  const {producer,calculated} = JSON.parse(bytes)
  assert.equal(producer.app_version,result.producer.app_version)
  assert.equal(calculated.completion.task_admission,'accepted')
  for (const summary of [result.summary,calculated.result.summary]) {
    assert.equal(summary.total_damage,6156)
    assert.equal(summary.dps,384.75)
  }
  assert.equal(calculated.result.hits.length,6)
  return {run:result.run_id,revision:result.input_revision,input:result.input_sha256,
    producer:producer.app_version,sha256:entry.sha256,bytes:entry.bytes,
    hits:calculated.result.hits.length,totalDamage:result.summary.total_damage,dps:result.summary.dps}
}

async function check(pair,state,history,calculate) {
  const {channel,child} = openWorker(pair,state)
  try {
    const required = [...new Set([...methods,...pair.required])]
    const hello = await channel.request('runtime.hello',{required_methods:required})
    assert.equal(hello.protocol,1)
    assert.equal(hello.worker_version,pair.version)
    assert.equal(hello.worker_build_id,pair.build)
    for (const method of required) assert.ok(hello.methods.includes(method),method)
    const {scope_id} = await channel.request('domain.bind',{session_id:'offline-sync'})
    const call = (method,params,op)=>channel.request(method,params,scope_id,op)
    const q = await call('data.query',{view:'qualification'})
    const meta = await call('data.query',{view:'meta'})
    const {database:info} = await json(join(dirname(pair.db),'database-live-manifest.json'))
    assert.equal(q.qualified,true)
    assert.equal(q.authority,'signed_pair')
    assert.equal(q.database_release_id,pair.database)
    assert.match(q.fingerprint,/^[0-9a-f]{64}$/)
    assert.equal(q.fingerprint,q.catalog.content_hash)
    assert.equal(info.upstream_commit,meta.upstream_commit)
    assert.equal(q.catalog.source_upstream_commit,meta.upstream_commit)
    assert.equal(q.catalog.source_target_version,meta.game_version)
    assert.equal((await call('data.query',{view:'characters',page_size:1})).items.length,1)
    const head = await call('candidate.summary')
    assert.equal(head.revision,history.length)
    assert.equal(head.input_sha256,history.at(-1)?.input??null)
    const record = {version:hello.worker_version,build:hello.worker_build_id,database:q.database_release_id,
      upstream:meta.upstream_commit,authority:q.authority,fingerprint:q.fingerprint,
      protocol:hello.protocol,methods:hello.methods,priorRuns:history.map(item=>item.run)}
    // Read the original bytes of *every* previously committed run, including
    // a new version's result when the old worker is opened after rollback.
    for (const old of history) {
      const result = await call('run.get',{run_id:old.run})
      assert.deepEqual(await readResult(call,result),old)
    }
    if (!calculate) return record
    const source = await readFile(pair.sample)
    const equipment = Object.values(JSON.parse(source).equipment_inputs)
    assert.ok(equipment.length && equipment.every(row=>row.data_version.upstream_commit===meta.upstream_commit),
      'Use a separately reviewed fixture for this database')
    const draft = await call('candidate.edit',{expected_revision:head.revision,plan:new NativePlanFile(source)},
      'import-'+head.revision)
    assert.equal(draft.revision,head.revision+1)
    assert.ok((await call('candidate.preflight')).preflight)
    const submit = {expected_revision:draft.revision,input_sha256:draft.input_sha256}
    const {run_id} = await call('run.submit',submit,'run-'+head.revision)
    let result
    do {
      result = await call('run.get',{run_id})
      if (!['running','queued','cancelling'].includes(result.state)) break
      await delay(100)
    } while (true)
    record.calculation = await readResult(call,result)
    assert.equal(record.calculation.run,run_id)
    assert.equal(record.calculation.input,draft.input_sha256)
    assert.equal(record.calculation.revision,draft.revision)
    assert.equal(record.calculation.producer,pair.version)
    const hits = await call('artifact.review',{run_id,request:{view:'hits',limit:6}})
    assert.equal(hits.items.length,6)
    record.fixtureSha256 = digest(source)
    history.push(record.calculation)
    return record
  } finally {
    await channel.close()
    assert.equal(child.exitCode,0,'Expected a clean worker shutdown before switching components')
  }
}

const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const options = JSON.parse(Buffer.concat(chunks))
assert.equal(dirname(options.scratch),join(root,'tmp'))
assert.match(options.name,/^[A-Za-z0-9_-]{1,48}$/)
const dir = join(root,'workers',options.name,'dist','GenshinDSHWorker')
await verifyObject(dir,{files:options.inventory})
const local = {version:options.version,build:options.build,database:options.database,required:options.required,
  command:join(dir,'GenshinDSHWorker.exe'),db:join(root,'databases',options.database,'genshin.db'),sample:samplePath(options.database)}
const prior = options.rehearse ? await baseline(options) : null
const steps = prior ? [prior,local,prior,local] : [local,local]
const state = join(options.scratch,'worker-state')
const history = [], checks = []
for (const [index,pair] of steps.entries()) {
  const record = await check(pair,state,history,index<steps.length-1)
  checks.push(record)
}
console.log(JSON.stringify({checks,firstReleaseIndexSequence:prior?.indexSequence}))
