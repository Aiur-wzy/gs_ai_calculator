import test from 'node:test'
import assert from 'node:assert/strict'
import { constants, generateKeyPairSync, sign } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { setTimeout as delay } from 'node:timers/promises'
import { createUpdateService } from '../index.mjs'
import { canonical, sha256 } from '../release.mjs'

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = keys.publicKey.export({ format: 'jwk' })
const algorithm = 'rsa-pss-sha256', key_id = 'isolated-qa'
const anchor = { algorithm, key_id, exponent: 65537, modulus_hex: Buffer.from(jwk.n, 'base64url').toString('hex') }
function signed(payload) {
  const value = sign('sha256', Buffer.from(canonical(payload)), {
    key: keys.privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32,
  }).toString('base64url')
  return { ...payload, signature: { key_id, algorithm, value } }
}
async function fixture(t, overrides = {}) {
  const base = await mkdtemp(join(tmpdir(), 'genshin-plugin-qa-'))
  const feed = join(base, 'feed'), root = join(base, 'root'), index = join(feed, 'index.json')
  await mkdir(feed)
  const services = []
  const config = { indexUrl: pathToFileURL(index).href, root, publicKeys: [anchor], pluginVersion: '1', hostVersion: '2',
    probe: async loc => {
      assert.equal(await readFile(loc.worker, 'utf8'), loc.workerId)
      assert.equal(await readFile(loc.database, 'utf8'), loc.databaseId)
      return { workerId: loc.workerId, databaseId: loc.databaseId, qualified: true }
    }, ...overrides }
  function service(opts) {
    const instance = createUpdateService({ ...config, ...opts }); services.push(instance); return instance
  }
  t.after(async () => {
    for (const instance of services) await instance.close()
    await rm(base, { recursive: true, force: true, maxRetries: 3 })
  })
  async function component(kind, id) {
    const entry = kind === 'worker' ? 'GenshinDSHWorker.exe' : 'genshin.db'
    const names = kind === 'worker' ? [entry, '_internal/example.dat'] : [entry]
    const files = []
    for (const [i, path] of names.entries()) {
      const contents = Buffer.from(i === 0 ? id : id + '-library')
      const compressed = gzipSync(contents), source = id + i + '.gz'
      await writeFile(join(feed, source), compressed)
      files.push({ path, source, encoding: 'gzip', bytes: contents.length, sha256: sha256(contents),
        download_bytes: compressed.length, download_sha256: sha256(compressed) })
    }
    return { id, entry, files }
  }
  async function publish(sequence, worker, database, edits = {}) {
    const combination = signed({ contract: 'genshin-dsh-runtime-combination-v1', id: worker.id + '-' + database.id,
      platform: process.platform, arch: process.arch, channel: 'stable', protocol: 1, hosts: ['2'], plugins: ['1'],
      worker, database, ...edits })
    const content = signed({ contract: 'genshin-dsh-runtime-index-v1', sequence, channel: 'stable',
      issued_at: new Date(Date.now() - 86400000).toISOString(), expires_at: new Date(Date.now() + 86400000).toISOString(), combination })
    await writeFile(index, canonical(content)); return content
  }
  return { base, root, feed, index, component, publish, service }
}
async function prepared(s, key = 'first') {
  assert.equal((await s.check({ force: true })).state, 'available')
  const p = await s.preview()
  return { planId: p.planId, planDigest: p.planDigest, idempotencyKey: key }
}
async function finished(s, tx) {
  for (let i = 0; i < 500; i++) {
    const record = await s.get(tx.id)
    if (['failed', 'committed', 'cancelled', 'interrupted'].includes(record.state)) return record
    await delay(10)
  }
  assert.fail('operation did not finish')
}
test('status works without worker, managed root or source', async () => {
  const s = createUpdateService()
  const state = await s.status()
  assert.equal(state.state, 'unconfigured')
  assert.equal(state.components.length, 4)
  await s.close()
})
test('fresh install and independent database/worker upgrades, inactive files survive, offline restart', async t => {
  const f = await fixture(t), s = f.service()
  const w1 = await f.component('worker','w1'), d1 = await f.component('database','d1')
  await f.publish(1, w1, d1)
  const args = await prepared(s)
  await assert.rejects(s.start(args, () => false), {code:'confirmation_required'})
  const installed = await finished(s, await s.start(args, () => true))
  assert.equal(installed.state, 'committed', installed.error)
  assert.equal((await s.start(args, () => assert.fail('must not ask twice'))).id, installed.id)
  const q1 = await s.runtimeLocation()
  assert.equal((await s.status()).state, 'current')
  const d2 = await f.component('database','d2')
  await f.publish(2, w1, d2)
  for (const a of w1.files) await rm(join(f.feed,a.source))
  const upgradeDb = await prepared(s,'db')
  assert.equal((await s.preview()).components.find(item => item.kind === 'worker').bytes, 0)
  assert.equal((await finished(s, await s.start(upgradeDb, () => true))).state, 'committed')
  const w2 = await f.component('worker','w2')
  await f.publish(3, w2, d2)
  await rm(join(f.feed,d2.files[0].source))
  const upgradeWorker = await prepared(s,'worker')
  assert.equal((await s.preview()).components.find(item => item.kind === 'database').bytes, 0)
  assert.equal((await finished(s, await s.start(upgradeWorker, () => true))).state, 'committed')
  assert.equal(await readFile(q1.worker,'utf8'),'w1')
  await rm(f.index)
  const reopened = f.service()
  assert.equal((await reopened.check({force:true})).state,'check_failed')
  assert.equal((await reopened.runtimeLocation()).databaseId,'d2')
})
test('shared database is copied after hash check and failed probe leaves original active',async t => {
  const f = await fixture(t)
  const sharedRoot = join(f.base,'shared'), dbPath = join(sharedRoot,'genshin.db')
  await mkdir(sharedRoot); await writeFile(dbPath, 'shared1')
  const s = f.service({shared:{root:sharedRoot,database:{id:'shared1',entryPath:dbPath}}})
  const w = await f.component('worker','w'), db = await f.component('database','shared1')
  await f.publish(1,w,db); await rm(join(f.feed,db.files[0].source))
  const args = await prepared(s)
  assert.equal((await s.preview()).route,'adopt_managed_copy')
  assert.equal((await finished(s,await s.start(args,()=>true))).state,'committed')
  assert.notEqual((await s.runtimeLocation()).database,dbPath)
  const broken = f.service({probe: async () => ({qualified:false})})
  await f.publish(2,w,await f.component('database','broken'))
  const failed = await finished(broken,await broken.start(await prepared(broken,'upgrade'),()=>true))
  assert.equal(failed.error,'runtime_probe_failed')
  assert.equal((await broken.runtimeLocation()).databaseId,'shared1')
  assert.equal(await readFile(dbPath,'utf8'),'shared1')
})
test('bad signatures, signed path errors, incompatible versions and sequence rollback remain visible',async t=>{
  const f=await fixture(t), s=f.service(), w=await f.component('worker','w'), d=await f.component('database','d')
  const first=await f.publish(1,w,d)
  assert.equal((await s.check({force:true})).state,'available')
  const changed=await f.publish(2,w,d,{hosts:['3']})
  assert.equal((await s.check({force:true})).error,'release_identity_conflict')
  await f.publish(2,w,d,{hosts:['3'],id:'next'})
  assert.equal((await s.check({force:true})).state,'incompatible')
  await writeFile(f.index,canonical(first))
  assert.equal((await s.check({force:true})).error,'sequence_conflict')
  changed.sequence=3; await writeFile(f.index,canonical(changed))
  assert.equal((await s.check({force:true})).error,'bad_signature')
  await f.publish(3,w,{...d,files:[{...d.files[0],path:'../bad'}]})
  assert.equal((await s.check({force:true})).error,'invalid_member')
})
test('one writer across services, stale confirmation and user cancellation', async t=>{
  const f=await fixture(t), w=await f.component('worker','w'), d=await f.component('database','d')
  const s=f.service({probe:async (_loc,{signal})=>new Promise((ok,fail)=>signal.aborted?fail(signal.reason):signal.addEventListener('abort',()=>fail(signal.reason),{once:true}))})
  const other=f.service(); await f.publish(1,w,d)
  const old=await prepared(s); await f.publish(2,w,await f.component('database','d2'))
  await other.check({force:true})
  await assert.rejects(s.start(old,()=>true),{code:'confirmation_stale'})
  const args=await prepared(s)
  const tx=await s.start(args,()=>true)
  const args2=await other.preview()
  await assert.rejects(other.start({...args2,idempotencyKey:'other'},()=>true),{code:'root_busy'})
  assert.notEqual((await other.status()).transaction.state,'interrupted')
  assert.equal((await s.cancel(tx.id,()=>true)).state,'cancelled')
  assert.equal(await s.runtimeLocation(),null)
})
test('cross-profile transactions private, unsigned extra files rejected and changed shared copy falls back',async t=>{
  const f=await fixture(t), shared=join(f.base,'shared'), copy=join(shared,'genshin.db')
  await mkdir(shared); await writeFile(copy,'bad')
  const s=f.service({profileId:'profile1',shared:{root:shared,database:{id:'d',entryPath:copy}}})
  await f.publish(1,await f.component('worker','w'),await f.component('database','d'))
  const args=await prepared(s)
  const tx=await finished(s,await s.start(args,()=>true))
  assert.equal(tx.state,'committed',tx.error)
  const other=f.service({profileId:'elsewhere'})
  assert.equal((await other.status()).transaction,null)
  await assert.rejects(other.get(tx.id),{code:'unknown_transaction'})
  const loc=await s.runtimeLocation()
  assert.equal(await readFile(copy,'utf8'),'bad')
  assert.equal(await s.generation(),loc.generation)
  await writeFile(join(loc.worker,'..','extra.dll'),'unlisted')
  await assert.rejects(s.runtimeLocation(),{code:'invalid_object_file'})
})
test('actual process exit before activation recovers an interrupted update and permits retry',async t=>{
  const f=await fixture(t), s=f.service(), w=await f.component('worker','w'), d=await f.component('database','d')
  await f.publish(1,w,d)
  const config={root:f.root,indexUrl:pathToFileURL(f.index).href,publicKeys:[anchor],pluginVersion:'1',hostVersion:'2'}
  const moduleUrl=new URL('../index.mjs',import.meta.url)
  const child=[
    "import {createUpdateService} from " + JSON.stringify(moduleUrl.href),
    "const s=createUpdateService({...JSON.parse(process.argv[1]),probe:()=>process.exit(0)})",
    "await s.check({force:true}); const p=await s.preview()",
    "await s.start({...p,idempotencyKey:'crash'},()=>true)",
  ].join('\n')
  execFileSync(process.execPath,['--input-type=module','-e',child,JSON.stringify(config)],{windowsHide:true,timeout:30000})
  assert.equal((await s.status()).transaction.state,'interrupted')
  assert.equal(await s.runtimeLocation(),null)
  assert.equal((await finished(s,await s.start(await prepared(s,'retry'),()=>true))).state,'committed')
})
test('conditional HTTPS fetch reuses a checked index; network disable and redirected source policy are explicit',async t=>{
  const f=await fixture(t), w=await f.component('worker','w'), d=await f.component('database','d')
  await f.publish(1,w,d)
  const origin='https://qa.invalid', url=origin+'/index.json', calls=[]
  const s=f.service({indexUrl:url})
  t.mock.method(globalThis,'fetch',async (input,options)=>{
    const path=input.pathname
    calls.push({path,validator:options.headers?.['If-None-Match']})
    if (path==='/index.json') {
      if (options.headers?.['If-None-Match']==='"qa"') return new Response(null,{status:304})
      return new Response(await readFile(f.index),{headers:{etag:'"qa"'}})
    }
    return new Response(null,{status:302,headers:{location:'https://unknown.invalid/asset'}})
  })
  assert.equal((await s.check({force:true})).state,'available')
  await s.check(); assert.equal(calls.length,1)
  await s.check({force:true}); assert.equal(calls.at(-1).validator,'"qa"')
  const p=await s.preview()
  assert.equal((await finished(s,await s.start({...p,idempotencyKey:'bad-source'},()=>true))).error,'disallowed_source')
  assert.equal(calls.filter(x=>x.path==='/asset').length,0)
  const disabled=f.service({indexUrl:url,networkDisabled:true})
  assert.equal((await disabled.check({force:true})).error,'network_disabled')
})
test('expired metadata cannot start an install; corruption preserves the previous active combination',async t=>{
  const f=await fixture(t), s=f.service(), w=await f.component('worker','w'), d=await f.component('database','d')
  const content=await f.publish(1,w,d), {signature:old,...expired}=content
  await writeFile(f.index,canonical(signed({...expired,expires_at:new Date(Date.now()-1000).toISOString()})))
  assert.equal((await s.check({force:true})).error,'index_expired')
  await assert.rejects(s.preview(),{code:'check_update_first'})
  await writeFile(f.index,canonical(content))
  assert.equal((await finished(s,await s.start(await prepared(s),()=>true))).state,'committed')
  const d2=await f.component('database','d2'); await f.publish(2,w,d2)
  const update=await prepared(s,'corrupted')
  await writeFile(join(f.feed,d2.files[0].source),'invalid')
  assert.ok(['asset_digest_mismatch','asset_archive_invalid'].includes((await finished(s,await s.start(update,()=>true))).error))
  assert.equal((await s.runtimeLocation()).databaseId,'d')
})
test('large interrupted transfer resumes with exact ETag, range and signed full-file checksum',async t=>{
  const f=await fixture(t), w=await f.component('worker','w'), data=Buffer.alloc(2*1024*1024,0x75)
  const file={path:'genshin.db',source:'large-db',encoding:'identity',bytes:data.length,sha256:sha256(data),
    download_bytes:data.length,download_sha256:sha256(data)}
  const db={id:'large',entry:file.path,files:[file]}, ranges=[]
  await f.publish(1,w,db)
  const s=f.service({indexUrl:'https://qa.invalid/index.json',probe:async loc=>({
    workerId:'w',databaseId:'large',qualified:sha256(await readFile(loc.database))===file.sha256})})
  const cut=512*1024
  t.mock.method(globalThis,'fetch',async (url, options)=>{
    const name=url.pathname.slice(1)
    if (name==='index.json') return new Response(await readFile(f.index))
    if (name!=='large-db') return new Response(await readFile(join(f.feed,name)))
    ranges.push(options.headers.Range)
    if (ranges.length===1) return new Response(new ReadableStream({start(controller){
      controller.enqueue(data.subarray(0,cut))
      setTimeout(()=>controller.error(new Error('test interruption')),70)
    }}),{headers:{etag:'"f1"'}})
    assert.equal(options.headers['If-Range'],'"f1"')
    return new Response(data.subarray(cut),{status:206,headers:{etag:'"f1"',
      'content-range':'bytes '+cut+'-'+(data.length-1)+'/'+data.length}})
  })
  const failed=await finished(s,await s.start(await prepared(s,'first'),()=>true))
  assert.equal(failed.state,'failed')
  const success=await finished(s,await s.start(await prepared(s,'retry'),()=>true))
  assert.equal(success.state,'committed',success.error)
  assert.deepEqual(ranges,[undefined,'bytes='+cut+'-'])
  assert.equal(success.downloaded,data.length-cut)
})
test('the release builder uses existing Python product trust for offline signing and Node accepts its output',async t=>{
  const f=await fixture(t)
  const workerDir=join(f.base,'frozen'), db=join(f.base,'data.sqlite'), out=join(f.base,'signed')
  await mkdir(workerDir); await writeFile(join(workerDir,'GenshinDSHWorker.exe'),'w'); await writeFile(db,'d')
  const trust=join(f.base,'qa-public.json'), signature=join(f.base,'sig.bin')
  await writeFile(trust,JSON.stringify([anchor]))
  const script=fileURLToPath(new URL('../prepare_feed.py',import.meta.url))
  const build=(...args)=>execFileSync(process.env.GENSHIN_QA_PYTHON??'python',[script,...args,'--output',out],{windowsHide:true,timeout:60000})
  await writeFile(join(workerDir,'library.dll'),'library')
  build('prepare','--worker-base','https://assets.example/app/v1','--database-base','https://assets.example/db/d1','--worker-directory',workerDir,'--database',db,'--worker-id','w','--database-id','d',
    '--generation','qa','--host','2','--plugin','1','--platform',process.platform,'--arch',process.arch)
  const common=['--signature',signature,'--trust-keys',trust,'--key-id',key_id]
  async function signFile(name) {
    await writeFile(signature,sign('sha256',await readFile(join(out,name)),{key:keys.privateKey,padding:constants.RSA_PKCS1_PSS_PADDING,saltLength:32}))
  }
  await signFile('combination.signing.json'); build('index',...common,'--sequence','1','--expires-at',new Date(Date.now()+86400000).toISOString())
  await signFile('index.signing.json'); build('finalize',...common)
  const s=f.service({indexUrl:pathToFileURL(join(out,'index.json')).href,networkDisabled:true})
  const installed=await finished(s,await s.start(await prepared(s),()=>true))
  assert.equal(installed.state,'committed',installed.error)
  const previous=await readFile(join(out,'combination.signed.json'))
  const renewed=join(f.base,'renewed')
  execFileSync(process.env.GENSHIN_QA_PYTHON??'python',[script,'index','--output',renewed,
    '--reuse-combination',join(out,'combination.signed.json'),'--trust-keys',trust,
    '--sequence','2','--expires-at',new Date(Date.now()+86400000).toISOString()],{windowsHide:true})
  assert.deepEqual(await readFile(join(renewed,'combination.signed.json')),previous)
  const requests=[]
  let mode=''
  t.mock.method(globalThis,'fetch',async url=>{
    const path=new URL(url).pathname
    requests.push(path)
    if(path==='/index.json')return new Response(await readFile(join(out,'index.json')))
    const batch=path.includes('/batch-')
    if(batch&&mode==='fallback')return new Response(null,{status:404})
    let bytes=await readFile(join(out,'assets',path.split('/').pop()))
    if(batch&&mode==='short')bytes=bytes.subarray(0,-1)
    if(batch&&mode==='long')bytes=Buffer.concat([bytes,Buffer.from('!')])
    if(batch&&mode==='corrupt')bytes[0]^=1
    return new Response(new ReadableStream({start(c){
      for(let i=0;i<bytes.length;i+=11)c.enqueue(bytes.subarray(i,i+11))
      c.close()
    }}))
  })
  for(mode of ['online','fallback','short','long','corrupt']){
    requests.length=0
    const service=f.service({root:join(f.base,mode),indexUrl:'https://feed.example/index.json',
      trustedAssetOrigins:['https://assets.example']})
    const tx=await finished(service,await service.start(await prepared(service),()=>true))
    const ok=['online','fallback'].includes(mode)
    assert.equal(tx.state,ok?'committed':'failed',mode+': '+tx.error)
    assert.equal(requests.filter(r=>r.includes('/batch-')).length,1)
    assert.equal(requests.filter(r=>r.startsWith('/app/')).length,mode==='fallback'?3:1)
    if(ok)assert.ok(requests.some(r=>r.startsWith('/db/d1/')))
  }
})

function modern(id,worker,database) {
  const payload=signed({contract:'genshin-dsh-runtime-combination-v2',id,platform:process.platform,
    arch:process.arch,channel:'stable',maintenance:{min:2,max:2},protocols:[1],storage:{read:[1],write:1},worker,database})
  return {payload,sha256:sha256(canonical(payload))}
}
async function feedV2(f,sequence,combinations,steps,revoked=[]){
  const targets=[{platform:process.platform,arch:process.arch,id:combinations.at(-1).payload.id}]
  const index=signed({contract:'genshin-dsh-runtime-index-v2',channel:'stable',sequence,targets,combinations,steps,revoked,
    issued_at:new Date(Date.now()-60000).toISOString(),expires_at:new Date(Date.now()+86400000).toISOString()})
  await writeFile(f.index,canonical(index))
}
test('signed v2 bridges legacy then updates just the database, independent of plugin and host patches',async t=>{
  const f=await fixture(t),s=f.service()
  const w=await f.component('worker','w1'),d=await f.component('database','d1')
  await f.publish(1,w,d)
  assert.equal((await finished(s,await s.start(await prepared(s),()=>true))).state,'committed')
  const bridge=modern('bridge',w,d),latest=modern('recommended',w,await f.component('database','d2'))
  await feedV2(f,2,[bridge,latest],[{from:'w1-d1',to:'bridge'},{from:'bridge',to:'recommended'},{from:null,to:'recommended'}])
  const newer=f.service({pluginVersion:'4',hostVersion:'9'})
  await assert.rejects(newer.runtimeLocation(),{code:'incompatible_runtime'})
  const first=await prepared(newer,'bridge')
  assert.equal(first.planId,'bridge')
  assert.equal((await newer.preview()).downloadBytes,0)
  assert.equal((await finished(newer,await newer.start(first,()=>true))).state,'committed')
  const next=await prepared(newer,'next')
  assert.equal(next.planId,'recommended')
  assert.equal((await finished(newer,await newer.start(next,()=>true))).state,'committed')
  const restarted=f.service({pluginVersion:'10',hostVersion:'11'})
  assert.equal((await restarted.runtimeLocation()).databaseId,'d2')
  assert.equal((await restarted.status()).state,'current')
  await f.publish(3,w,d)
  assert.equal((await restarted.check({force:true})).error,'index_format_rollback')
})
test('v2 rejects ambiguous routes, wrong nested digest and revoked active generations',async t=>{
  const f=await fixture(t),s=f.service(),w=await f.component('worker','w'),d=await f.component('database','d')
  const a=modern('a',w,d),b=modern('b',w,d)
  await feedV2(f,1,[a,b],[{from:'a',to:'b'},{from:'b',to:'a'}])
  assert.equal((await s.check({force:true})).error,'invalid_upgrade_graph')
  await feedV2(f,2,[{...a,sha256:'0'.repeat(64)}],[{from:null,to:'a'}])
  assert.equal((await s.check({force:true})).error,'invalid_upgrade_graph')
  await feedV2(f,3,[a],[{from:null,to:'a'}])
  assert.equal((await finished(s,await s.start(await prepared(s),()=>true))).state,'committed')
  await feedV2(f,4,[b],[{from:'a',to:'b'}],['a'])
  assert.equal((await s.check({force:true})).state,'available')
  await assert.rejects(s.runtimeLocation(),{code:'runtime_revoked'})
  assert.equal((await finished(s,await s.start(await prepared(s,'recover'),()=>true))).state,'committed')
})

test('repair replaces only the damaged object after consent and probe, without overwriting the old path',async t=>{
  const f=await fixture(t),s=f.service()
  await f.publish(1,await f.component('worker','w'),await f.component('database','d'))
  await finished(s,await s.start(await prepared(s),()=>true))
  const old=await s.runtimeLocation()
  await writeFile(old.database,'bad')
  await assert.rejects(s.runtimeLocation())
  const plan=await s.preview()
  assert.deepEqual(plan.repair,['database'])
  const args={planId:plan.planId,planDigest:plan.planDigest,idempotencyKey:'repair'}
  await assert.rejects(s.start(args,()=>false),{code:'confirmation_required'})
  const failed=f.service({probe:async()=>({qualified:false})})
  assert.equal((await finished(failed,await failed.start(args,()=>true))).state,'failed')
  assert.equal(await s.generation(),old.generation)
  const next=await finished(s,await s.start({...args,idempotencyKey:'retry'},()=>true))
  assert.equal(next.state,'committed',next.error)
  const fixed=await f.service().runtimeLocation()
  assert.notEqual(old.generation,fixed.generation)
  assert.notEqual(old.database,fixed.database)
  assert.equal(old.worker,fixed.worker)
  assert.equal(await readFile(old.database,'utf8'),'bad')
  assert.equal(await readFile(fixed.database,'utf8'),'d')
  await assert.rejects(s.preview(),{code:'already_current'})
})

test('local selection uses the configured trust, survives restart as an installation only, and can be reset', async t=>{
  const f=await fixture(t), s=f.service({indexUrl:undefined,networkDisabled:true})
  const url=pathToFileURL(f.index).href
  await f.publish(1,await f.component('worker','w1'),await f.component('database','d1'))
  assert.equal((await s.status()).state,'unconfigured')
  await assert.rejects(s.selectLocal('https://example.invalid/index.json'),{code:'disallowed_source'})
  await assert.rejects(f.service({publicKeys:[]}).selectLocal(url),{code:'untrusted_key'})
  assert.equal((await s.selectLocal(url)).local,true)
  assert.equal((await s.status()).state,'available')
  const tx=await s.start(await prepared(s),async()=>{
    await assert.rejects(s.selectLocal(null),{code:'update_busy'})
    return true
  })
  assert.equal((await finished(s,tx)).state,'committed')
  assert.equal((await s.selectLocal(null)).local,false)
  assert.equal((await s.status()).state,'unconfigured')
  const reopened=f.service({indexUrl:undefined})
  assert.equal((await reopened.status()).source.local,false)
  assert.equal((await reopened.runtimeLocation()).workerId,'w1')
  await writeFile(f.index,'{}')
  await assert.rejects(s.selectLocal(url))
  assert.equal((await s.status()).source.local,false)
  assert.equal((await s.runtimeLocation()).workerId,'w1')
})

test('changing volume is verified before activation, persists across restart and never removes work',async t=>{
  const f=await fixture(t),s=f.service(),parent=join(f.base,'中文 空格')
  await mkdir(parent)
  await f.publish(1,await f.component('worker','w'),await f.component('database','d'))
  assert.equal((await finished(s,await s.start(await prepared(s),()=>true))).state,'committed')
  const before=await s.runtimeLocation()
  await assert.rejects(s.maintain('move',parent,()=>false),{code:'confirmation_required'})
  const bad=f.service({probe:async()=>({qualified:false})})
  await assert.rejects(bad.maintain('move',parent,()=>true),{code:'runtime_probe_failed'})
  assert.deepEqual(await s.runtimeLocation(),before)
  await s.maintain('move',parent,()=>true)
  const restarted=f.service(), after=await restarted.runtimeLocation()
  assert.ok(after.worker.startsWith(parent))
  assert.notEqual(after.generation,before.generation)
  assert.equal(await readFile(before.worker,'utf8'),'w')
  await assert.rejects(restarted.maintain('detach',null,()=>false),{code:'confirmation_required'})
  await restarted.maintain('detach',null,()=>true)
  assert.equal(await s.runtimeLocation(),null)
  assert.equal(await readFile(after.database,'utf8'),'d')
})
test('single-component intent is bound to the approved step, unchanged members are reused',async t=>{
  const f=await fixture(t),s=f.service(),w=await f.component('worker','w'),d=await f.component('database','d')
  const w2=await f.component('worker','w2'),d2=await f.component('database','d2')
  w2.files[1]=w.files[1]
  await f.publish(1,w,d)
  await finished(s,await s.start(await prepared(s),()=>true))
  await feedV2(f,2,[modern('bridge',w2,d),modern('latest',w2,d2)],
    [{from:'w-d',to:'latest'},{from:'w-d',to:'bridge'},{from:'bridge',to:'latest'}])
  await s.check({force:true})
  await assert.rejects(s.preview('database'),{code:'no_single_component_path'})
  const plan=await s.preview('worker')
  assert.deepEqual(plan.steps,['w-d','bridge','latest'])
  assert.equal(plan.downloadBytes,w2.files[0].download_bytes)
  const request={planId:plan.planId,planDigest:plan.planDigest,idempotencyKey:'only'}
  await assert.rejects(s.start(request,()=>true),{code:'confirmation_stale'})
  await rm(join(f.feed,w.files[1].source))
  const tx=await finished(s,await s.start({...request,scope:'worker'},()=>true))
  assert.equal(tx.state,'committed',tx.error)
  assert.equal(tx.downloaded,plan.downloadBytes)
  assert.equal((await s.runtimeLocation()).databaseId,'d')
  assert.equal((await s.preview('database')).target,'latest')
})
test('a smaller multi-step transfer beats the shorter route through a large intermediate build',async t=>{
  const f=await fixture(t),s=f.service(),w=await f.component('worker','w'),d=await f.component('database','d')
  const w2=await f.component('worker','w2'),d2=await f.component('database','d2')
  const big=await f.component('worker','big')
  big.files[1].download_bytes=9000000
  const all=[modern('big',big,d),modern('start',w,d),modern('small',w2,d),modern('end',w2,d2)]
  await feedV2(f,1,all,[{from:null,to:'big'},{from:'big',to:'end'},{from:null,to:'start'},
    {from:'start',to:'small'},{from:'small',to:'end'}])
  await s.check({force:true})
  assert.equal((await s.preview()).target,'start')
})

test('plugin notice has independent signature, sequence and failure status',async t=>{
  const f=await fixture(t), s=f.service({indexUrl:'https://test.example/index',noticeUrl:'https://test.example/plugin'})
  await f.publish(1,await f.component('worker','w'),await f.component('database','d'))
  const notice=seq=>signed({contract:'genshin-dsh-plugin-notice-v1',channel:'stable',sequence:seq,version:'2.1.0',
    issued_at:new Date(Date.now()-1000).toISOString(),expires_at:new Date(Date.now()+60000).toISOString(),
    page:'https://github.com/Aiur-wzy/gs_ai_calculator/releases/tag/plugin-2.1.0',package_sha256:'a'.repeat(64)})
  let response=notice(2),offline=false
  t.mock.method(globalThis,'fetch',async u=>new URL(u).pathname==='/plugin'?new Response(canonical(response)):
    offline?new Response(null,{status:503}):new Response(await readFile(f.index)))
  let state=await s.check({force:true})
  assert.equal(state.notice.state,'different',JSON.stringify(state.notice))
  assert.equal(state.components.find(row=>row.kind==='plugin').latest,'2.1.0')
  for(response of [notice(1),{...notice(3),version:'3.0.0'}]){
    state=await s.check({force:true})
    assert.equal(state.notice.state,'unavailable')
    assert.equal(state.state,'available')
  }
  offline=true;response=notice(4)
  state=await s.check({force:true})
  assert.equal(state.state,'check_failed')
  assert.equal(state.notice.state,'different')
})

test('offline removal requires exclusive ownership, closed host, detachment and matching preview',async t=>{
  const f=await fixture(t),s=f.service(),keysPath=join(f.base,'public.json')
  await writeFile(keysPath,JSON.stringify([anchor]))
  const args=[fileURLToPath(new URL('../../scripts/remove-components.mjs',import.meta.url)),
    '--root',f.root,'--keys',keysPath,'--channel','stable']
  const run=(...extra)=>execFileSync(process.execPath,[...args,...extra],{windowsHide:true,stdio:'pipe'})
  await f.publish(1,await f.component('worker','w'),await f.component('database','d'))
  await finished(s,await s.start(await prepared(s),()=>true))
  const loc=await s.runtimeLocation()
  await s.maintain('detach',null,()=>true)
  assert.throws(()=>run(),/root_busy/)
  await s.close()
  const plan=JSON.parse(run())
  assert.equal(plan.objects.length,2)
  assert.throws(()=>run('--confirm','wrong'),/confirmation_stale/)
  assert.equal(await readFile(loc.database,'utf8'),'d')
  run('--confirm',plan.confirm)
  await assert.rejects(readFile(loc.database),{code:'ENOENT'})
  assert.equal(JSON.parse(run()).objects.length,0)
  await f.service({profileId:'another'}).status()
  const other=f.service({profileId:'third'})
  await other.status();await other.close()
  // A different profile retains the root. No files outside the signed objects
  // were touched, even in the original single-owner case.
  assert.ok((await readFile(keysPath)).length)
})

test('an explicitly chosen installed database must match and becomes an independent copy',async t=>{
  const f=await fixture(t),s=f.service(),path=join(f.base,'portable.db')
  const d=await f.component('database','db')
  await f.publish(1,await f.component('worker','w'),d)
  await s.check({force:true})
  await writeFile(path,'wrong')
  await assert.rejects(s.selectDatabase(path),{code:'database_copy_mismatch'})
  await writeFile(path,'db')
  await s.selectDatabase(path)
  const plan=await s.preview()
  assert.equal(plan.components.find(c=>c.kind==='database').copyFrom,path)
  await s.selectDatabase(null)
  await assert.rejects(s.start({...plan,idempotencyKey:'lost'},()=>true),{code:'confirmation_stale'})
  await s.selectDatabase(path)
  await rm(join(f.feed,d.files[0].source))
  assert.equal((await finished(s,await s.start({...plan,idempotencyKey:'copy'},()=>true))).state,'committed')
  await rm(path)
  assert.equal(await readFile((await s.runtimeLocation()).database,'utf8'),'db')
})
test('a stamped process must report its own precise build even if the product version is unchanged',async()=>{
  const {verifyWorkerBuild}=await import('../../host.mjs')
  const location={workerId:'one',stamped:true}
  const hello={worker_version:'1.0.4',worker_build_id:'one'}
  assert.equal(verifyWorkerBuild(location,hello),'one')
  assert.throws(()=>verifyWorkerBuild({...location,workerId:'two'},hello),/worker_incompatible/)
  assert.throws(()=>verifyWorkerBuild(location,{worker_version:'1.0.4'}),/worker_incompatible/)
  assert.equal(verifyWorkerBuild({...location,stamped:false},{worker_version:'1.0.4'}),'one')
})
