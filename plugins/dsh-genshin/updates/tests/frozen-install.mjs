// Maintainer acceptance. The worker, database and sidecars are inputs. Only a
// newly-created scratch directory and the requested evidence file are written.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { constants, generateKeyPairSync, sign } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { WorkerChannel } from '../../host/worker.mjs'
import { createUpdateService } from '../index.mjs'

const {values} = parseArgs({options:Object.fromEntries(
  ['worker','database','plan','scratch','report','worker-version','host-version','previous-worker'].map(key=>[key,{type:'string'}]))})
for (const key of ['worker','database','plan','scratch','report','worker-version','host-version']) assert.ok(values[key], key)
const worker = resolve(values.worker), db = resolve(values.database), source = dirname(db)
await mkdir(resolve(values.scratch),{recursive:true})
const scratch = await mkdtemp(join(resolve(values.scratch),'frozen-update-'))
const report = { contract:'genshin-dsh-frozen-update-acceptance-v1', platform:process.platform, arch:process.arch,
  signedBy:'ephemeral-qa', started:new Date().toISOString(), milliseconds:{} }
const started = performance.now()
async function timed(name, task) {
  const at = performance.now()
  console.log('Starting '+name)
  try { return await task() }
  finally { report.milliseconds[name] = Math.round(performance.now()-at); console.log('Finished '+name+' ('+report.milliseconds[name]+' ms)') }
}
function channel(location, stateDir) {
  return new WorkerChannel({
    spawn: ({argv,cwd,env}) => {
      const child = spawn(argv[0],argv.slice(1),{cwd,env:{...process.env,...env},stdio:['pipe','pipe','pipe'],windowsHide:true})
      child.stderr.resume()
      return {stdin:child.stdin,stdout:child.stdout,
        terminate:()=>{ if (child.exitCode === null) child.kill() },
        done:new Promise((ok,fail)=>{child.once('error',fail);child.once('close',(code)=>ok(code))})}
    },
  },{command:location.worker,args:['--immutable-database'],cwd:dirname(location.worker),database:location.database,stateDir})
}
const packageMeta=JSON.parse(await readFile(new URL('../../package.json',import.meta.url)))
const original=JSON.parse(await readFile(join(source,'release-pair-live-manifest.json')))
const dbId=original.database.database_release_id, wId=await readFile(join(worker,'_internal/dsh-worker-build.txt'),'ascii').then(s=>s.trim(),e=>{if(e.code!=='ENOENT')throw e;return values['worker-version']})
const feed=join(scratch,'feed'), root=join(scratch,'managed'), trust=join(scratch,'qa-public.json'), sig=join(scratch,'signed.bin')
const qaKey=generateKeyPairSync('rsa',{modulusLength:2048}), keyId='frozen-offline-qa'
const readKeys=[{key_id:keyId,algorithm:'rsa-pss-sha256',exponent:65537,
  modulus_hex:Buffer.from(qaKey.publicKey.export({format:'jwk'}).n,'base64url').toString('hex')}]
function buildAt(folder,...args) {
  execFileSync(process.env.GENSHIN_QA_PYTHON??'python',[fileURLToPath(new URL('../prepare_feed.py',import.meta.url)),...args,'--output',folder],
    {windowsHide:true,timeout:600000,stdio:['ignore','inherit','inherit']})
}
const build = (...args) => buildAt(feed,...args)
async function signature(name, folder=feed) {
  await writeFile(sig,sign('sha256',await readFile(join(folder,name)),
    {key:qaKey.privateKey,padding:constants.RSA_PKCS1_PSS_PADDING,saltLength:32}))
}
const openService = (base=root, sourceDir=feed) => createUpdateService({
  root:base, indexUrl:pathToFileURL(join(sourceDir,'index.json')).href, publicKeys:readKeys, networkDisabled:true,
  pluginVersion:packageMeta.version, hostVersion:values['host-version'], channel:'qa',
  async probe(location) {
    const ch=channel(location,join(scratch,'gates'))
    try {
      const hello=await ch.request('runtime.hello')
      const {scope_id}=await ch.request('domain.bind',{session_id:'offline-component-qualification'})
      const meta=await ch.request('data.query',{view:'meta'},scope_id)
      const qualification=await ch.request('data.query',{view:'qualification'},scope_id)
      const rows=await ch.request('data.query',{view:'characters',page_size:1},scope_id)
      report.handshake={worker:hello.worker_version,protocol:hello.protocol,methods:hello.methods.length}
      report.qualification={...qualification,upstreamCommit:meta.upstream_commit,charactersRead:rows.items.length}
      return {workerId:hello.worker_build_id??hello.worker_version,databaseId:qualification.database_release_id,
        qualified:hello.protocol===1 && !!meta.upstream_commit && rows.items.length===1 && qualification.qualified===true}
    } finally {await ch.close()}
  },
})
const runtime = openService()
try {
  await timed('prepareAndSign',async()=>{
    const args=['prepare','--worker-directory',worker,'--database',db,'--worker-id',wId,'--database-id',dbId,
      '--generation','qualified-'+wId+'-'+dbId,'--channel','qa']
    for (const sidecar of ['database-live-manifest.json','release-pair-live-manifest.json','release-pair-live-signed.json']) {
      args.push('--sidecar',join(source,sidecar))
    }
    build(...args)
    await writeFile(trust,JSON.stringify(readKeys))
    const common=['--signature',sig,'--trust-keys',trust,'--key-id',keyId]
    await signature('combination.signing.json'); build('index',...common,'--sequence','1','--expires-at',new Date(Date.now()+86400000).toISOString())
    await signature('index.signing.json'); build('finalize',...common)
  })
  await timed('installAndQualify',async()=>{
    assert.equal((await runtime.check({force:true})).state,'available')
    const p=await runtime.preview()
    report.components=p.components; report.unpackedBytes=p.unpackedBytes
    const tx=await runtime.start({...p,idempotencyKey:'qa-install'},()=>true)
    for (;;) {
      const status=await runtime.get(tx.id)
      if (['committed','failed','interrupted','cancelled'].includes(status.state)) {
        report.transaction={state:status.state,downloaded:status.downloaded,error:status.error}
        assert.equal(status.state,'committed',status.error); break
      }
      await delay(100)
    }
    assert.equal((await runtime.status()).state,'current')
  })
  const active=await timed('reopenManagedGeneration',()=>runtime.runtimeLocation())
  const ch=channel(active,join(scratch,'workspace'))
  try {
    await timed('calculateAndReview',async()=>{
      await ch.request('runtime.hello')
      const {scope_id}=await ch.request('domain.bind',{session_id:'offline-calculation'})
      const plan=JSON.parse(await readFile(resolve(values.plan)))
      const draft=await ch.request('candidate.edit',{expected_revision:0,plan},scope_id,'import')
      await ch.request('candidate.preflight',{},scope_id)
      const {run_id}=await ch.request('run.submit',{expected_revision:draft.revision,input_sha256:draft.input_sha256},scope_id,'calculate')
      const end=Date.now()+180000
      for (;;) {
        const result=await ch.request('run.get',{run_id},scope_id)
        if (result.state==='settled') {
          assert.ok(result.summary.total_damage>0)
          const hits=await ch.request('artifact.review',{run_id,request:{view:'hits',limit:1}},scope_id)
          assert.equal(hits.items.length,1)
          report.calculation={state:result.state,summary:result.summary,hitRowsRead:hits.items.length}
          break
        }
        assert.ok(!['failed','interrupted','cancelled'].includes(result.state),JSON.stringify(result.error))
        assert.ok(end>Date.now(),'timeout waiting for calculation')
        await delay(150)
      }
    })
  } finally {await ch.close()}
  await timed('reopenAfterCalculation',()=>runtime.runtimeLocation())
  if (values['previous-worker']) {
    await timed('upgradeAndWithdraw',()=>exerciseUpgrade(resolve(values['previous-worker'])))
  }
  report.passed=true
} catch (error) {
  report.passed=false; report.error=String(error.code??error.name)
  throw error
} finally {
  await runtime.close()
  report.milliseconds.total=Math.round(performance.now()-started)
  await writeFile(resolve(values.report),JSON.stringify(report,null,2)+'\n',{flag:'wx'})
  await rm(scratch,{recursive:true,force:true,maxRetries:3})
}

// Use both real builds and the very same DB. Issue a higher-sequence withdrawal
// and recover the earlier worker, never restoring an old index or modifying it.
async function exerciseUpgrade(previous) {
  const oldId = (await readFile(join(previous,'_internal/dsh-worker-build.txt'),'ascii')).trim()
  assert.notEqual(oldId,wId)
  const oldCombo = 'prior-'+oldId
  const currentCombo = 'qualified-'+wId+'-'+dbId
  const oldFeed = join(scratch,'old')
  const mirror = join(scratch,'mirror')
  const profile = join(scratch,'upgrade')
  const common = ['--signature',sig,'--trust-keys',trust,'--key-id',keyId]
  const expiry = new Date(Date.now()+86400000).toISOString()
  const sidecars = ['database-live-manifest.json','release-pair-live-manifest.json','release-pair-live-signed.json']
  buildAt(oldFeed,'prepare','--worker-directory',previous,'--worker-id',oldId,
    '--database',db,'--database-id',dbId,'--generation',oldCombo,'--channel','qa',
    ...sidecars.flatMap(name=>['--sidecar',join(source,name)]))
  await signature('combination.signing.json',oldFeed)
  buildAt(oldFeed,'index',...common,'--sequence','1','--expires-at',expiry)
  await signature('index.signing.json',oldFeed)
  buildAt(oldFeed,'finalize',...common)
  await mkdir(mirror)
  report.upgrade=[]
  async function publish(folder,sequence,from,to,revoked) {
    const next=join(scratch,'sequence-'+sequence)
    const graph=join(scratch,'graph-'+sequence+'.json')
    await writeFile(graph,JSON.stringify({
      targets:[{platform:process.platform,arch:process.arch,id:to}],
      steps:[{from:null,to},{from,to}],revoked,additional:[],
    }))
    buildAt(next,'index','--reuse-combination',join(folder,'combination.signed.json'),
      '--trust-keys',trust,'--sequence',String(sequence),'--expires-at',expiry,'--graph',graph)
    await signature('index.signing.json',next)
    buildAt(next,'finalize',...common)
    await cp(join(next,'index.json'),join(mirror,'index.json'))
  }
  async function change(sequence,target,revoking=false) {
    const start=performance.now()
    let service=openService(profile,mirror)
    const observed={sequence,target,revoking}
    report.upgrade.push(observed)
    try {
      const check=await service.check({force:true})
      assert.equal(check.state,'available',check.error)
      if (revoking) await assert.rejects(service.runtimeLocation(),{code:'runtime_revoked'})
      const plan=await service.preview()
      observed.components=plan.components
      const database=plan.components.find(c=>c.kind==='database')
      if (sequence>1) assert.equal(database?.bytes??0,0)
      const tx=await service.start({...plan,idempotencyKey:'transition-'+sequence},()=>true)
      const until=Date.now()+180000
      let status
      do {
        assert.ok(Date.now()<until,'transition did not finish')
        await delay(100)
        status=await service.get(tx.id)
      } while(!['committed','failed','interrupted','cancelled'].includes(status.state))
      assert.equal(status.state,'committed',status.error)
      observed.downloaded=status.downloaded
      await service.close()
      service=openService(profile,mirror)
      assert.equal((await service.check({force:true})).state,'current')
      const current=await service.runtimeLocation()
      const live=channel(current,join(scratch,'upgrade-probe'))
      try {
        const hello=await live.request('runtime.hello')
        assert.equal(hello.worker_build_id,target)
        const {scope_id}=await live.request('domain.bind',{session_id:'reopen-upgrade'})
        const result=await live.request('data.query',{view:'qualification'},scope_id)
        assert.equal(result.database_release_id,dbId)
        assert.ok(result.qualified)
        observed.afterRestart='current'
        observed.ms=Math.round(performance.now()-start)
      } finally {await live.close()}
    } finally {await service.close()}
  }
  await cp(join(oldFeed,'assets'),join(mirror,'assets'),{recursive:true})
  await cp(join(oldFeed,'index.json'),join(mirror,'index.json'))
  await change(1,oldId)
  // Omit all database assets during upgrade. A network read of even one
  // unchanged object would now fail. The earlier worker is still local too.
  const spec=JSON.parse(await readFile(join(feed,'combination.signed.json')))
  const store=join(mirror,'assets')
  assert.equal(await realpath(store),join(await realpath(scratch),'mirror','assets'))
  await rename(store,join(mirror,'first-install-only'))
  await mkdir(store)
  for (const f of spec.worker.files) {
    const name=f.download_sha256+'.gz'
    await cp(join(feed,'assets',name),join(store,name))
  }
  await publish(feed,2,oldCombo,currentCombo,[])
  await change(2,wId)
  await publish(oldFeed,3,currentCombo,oldCombo,[currentCombo])
  await change(3,oldId,true)
}
