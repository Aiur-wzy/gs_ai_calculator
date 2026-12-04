// Real TLS, redirects, two release paths and an offline copy. No system trust
// is modified. The local certificate and QA keys live for this test only.
import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {constants,generateKeyPairSync,sign} from 'node:crypto'
import {createServer} from 'node:https'
import {getCACertificates,setDefaultCACertificates} from 'node:tls'
import {readFile,writeFile,mkdir,mkdtemp,rm} from 'node:fs/promises'
import {createReadStream,existsSync} from 'node:fs'
import {once} from 'node:events'
import {join,basename} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {createUpdateService} from '../index.mjs'

test('two release origins and redirect mirror install the identical signed generation online and offline',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'genshin-mirror-'))
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:4}))
  const exe=process.env.OPENSSL??(process.platform==='win32'&&existsSync('C:/Program Files/Git/usr/bin/openssl.exe')?'C:/Program Files/Git/usr/bin/openssl.exe':'openssl')
  const run=(cmd,args)=>execFileSync(cmd,args,{windowsHide:true,stdio:['ignore','pipe','pipe']})
  run(exe,['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout',join(dir,'tls.key'),'-out',join(dir,'tls.pem')])
  const cert=await readFile(join(dir,'tls.pem'),'utf8'),key=await readFile(join(dir,'tls.key'))
  const old=getCACertificates('default')
  setDefaultCACertificates([cert]);t.after(()=>setDefaultCACertificates(old))
  const requests=[]
  async function listen(handler){
    const server=createServer({cert,key},(req,res)=>{requests.push(req.url);handler(req,res)})
    server.listen(0,'127.0.0.1');await once(server,'listening')
    t.after(()=>{server.closeAllConnections();server.close()})
    return 'https://127.0.0.1:'+server.address().port
  }
  const feed=join(dir,'feed'),mirror=join(dir,'offline'),worker=join(dir,'worker'),db=join(dir,'genshin.db')
  const serve=(path,res)=>createReadStream(path).on('error',()=>{res.writeHead(404);res.end()}).pipe(res)
  const cdn=await listen((req,res)=>serve(join(feed,'assets',basename(req.url)),res))
  const redirect=(req,res)=>{res.writeHead(302,{location:cdn+'/blobs/'+basename(req.url)});res.end()}
  const app=await listen(redirect),database=await listen(redirect)
  const site=await listen((req,res)=>serve(join(feed,'index.json'),res))
  await mkdir(worker);await writeFile(join(worker,'GenshinDSHWorker.exe'),'worker')
  await writeFile(join(worker,'test.dat'),'dependency');await writeFile(db,'database')
  const trust=join(dir,'qa.json'),sig=join(dir,'signature.bin')
  function anchor(id){
    const pair=generateKeyPairSync('rsa',{modulusLength:2048})
    return {pair,pin:{algorithm:'rsa-pss-sha256',key_id:id,exponent:65537,
      modulus_hex:Buffer.from(pair.publicKey.export({format:'jwk'}).n,'base64url').toString('hex')}}
  }
  const first=anchor('first'),next=anchor('next'),pins=[first.pin,next.pin]
  await writeFile(trust,JSON.stringify(pins))
  const build=(...args)=>run(process.env.GENSHIN_QA_PYTHON??'python',[fileURLToPath(new URL('../prepare_feed.py',import.meta.url)),...args,'--output',feed])
  build('prepare','--format','v2','--platform',process.platform,'--arch',process.arch,'--worker-directory',worker,
    '--database',db,'--worker-id','w','--database-id','d','--generation','test','--channel','qa',
    '--worker-base',app+'/app/releases/v1','--database-base',database+'/db/releases/v1')
  async function attach(name,k,...args){
    await writeFile(sig,sign('sha256',await readFile(join(feed,name+'.signing.json')),
      {key:k.pair.privateKey,padding:constants.RSA_PKCS1_PSS_PADDING,saltLength:32}))
    build(...args,'--signature',sig,'--key-id',k.pin.key_id,'--trust-keys',trust)
  }
  await attach('combination',first,'index','--sequence','1','--expires-at',new Date(Date.now()+86400000).toISOString())
  await attach('index',next,'finalize')
  const verify=fileURLToPath(new URL('../../scripts/verify-feed.mjs',import.meta.url))
  const inventory=JSON.parse(run(process.execPath,[verify,'--index',join(feed,'index.json'),'--keys',trust,'--channel','qa','--mirror',mirror]))
  assert.equal(Object.keys(inventory.batches).length,1)
  assert.deepEqual(await readFile(join(mirror,'index.json')),await readFile(join(feed,'index.json')))
  async function install(root,indexUrl,networkDisabled,keys=pins){
    const svc=createUpdateService({root:join(dir,root),indexUrl,channel:'qa',networkDisabled,publicKeys:keys,
      trustedAssetOrigins:[app,database,cdn],probe:async loc=>({workerId:'w',databaseId:'d',
        qualified:await readFile(loc.database,'utf8')==='database'&&await readFile(loc.worker,'utf8')==='worker'})})
    try{
      const check=await svc.check({force:true})
      if(keys!==pins){assert.equal(check.state,'check_failed');return}
      assert.equal(check.state,'available',check.error)
      const plan=await svc.preview()
      let tx=await svc.start({...plan,idempotencyKey:'install'},()=>true)
      for(let i=0;i<500&&!['committed','failed'].includes(tx.state);i++){await delay(10);tx=await svc.get(tx.id)}
      assert.equal(tx.state,'committed',tx.error)
      assert.equal((await svc.status()).state,'current')
      return (await svc.runtimeLocation()).generation
    }finally{await svc.close()}
  }
  await install('old',site+'/index.json',false,[first.pin])
  const online=await install('online',site+'/index.json',false)
  assert.equal(requests.filter(p=>p.startsWith('/app/releases/v1/batch-')).length,1)
  assert.equal(requests.filter(p=>p.startsWith('/db/')).length,1)
  const count=requests.length
  assert.equal(await install('offline-state',pathToFileURL(join(mirror,'index.json')).href,true),online)
  assert.equal(requests.length,count)
})
