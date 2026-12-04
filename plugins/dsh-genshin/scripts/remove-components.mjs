// Offline, explicit removal of detached, exclusive managed components only.
// The work directory, profile settings and external installations are retained.
import { parseArgs } from 'node:util'
import { readFile, rename, unlink, rmdir } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { checkedDirectory, claimUsage, claimWriter, componentDir, exists, openStore, verifyObject } from '../updates/storage.mjs'
import { canonical, readIndex, requireCondition as check, safeTransactionId, sha256 } from '../updates/release.mjs'

const {values:v}=parseArgs({options:Object.fromEntries(['root','keys','channel','confirm'].map(k=>[k,{type:'string'}]))})
if(!v.root||!v.keys||!v.channel)throw Error('Supply --root <profile state directory> --keys <trusted public keys> --channel <channel>')
const root=resolve(v.root)
check(await exists(join(root,'dsh-genshin-runtime-v1','state.sqlite')),'unknown_store')
const config={channel:v.channel,publicKeys:JSON.parse(await readFile(v.keys))}
const s=await openStore(root,v.channel)
let end,unlock
try {
  end=claimUsage(s.dir,true);unlock=claimWriter(s.dir)
  check(s.read('profiles')?.length===1,'shared_or_unknown_owner')
  check(!s.read('active')&&!s.read('previous'),'detach_in_workbench_first')
  const tx=s.read('tx:'+s.read('latestTx'))
  check(!tx||['failed','committed','cancelled','interrupted'].includes(tx.state),'unfinished_update')
  const owner=safeTransactionId(s.read('storeId'))
  const records=s.read('ownedObjects')??{},items=[]
  for(const [key,row] of Object.entries(records)){
    const {kind,path,root:base,id,signedIndexHash}=row
    check(['worker','database'].includes(kind)&&key===sha256(path),'unexpected_object')
    const raw=s.read('proof:'+signedIndexHash)
    check(raw&&sha256(raw)===signedIndexHash,'unknown_provenance')
    const combo=readIndex(Buffer.from(raw),config,{installed:id,allowExpired:true}).combination
    check(combo?.id===id,'wrong_release')
    if(base!==s.dir){
      check(base===join(dirname(base),'genshin-components-'+owner),'owner_readonly')
      await checkedDirectory(base)
      check(await readFile(join(base,'owner.json'),'utf8')===canonical({store:owner,channel:v.channel}),'owner_readonly')
    }
    const spec=combo[kind],expected=componentDir(base,kind,spec)
    if(path!==expected)check(path.startsWith(expected+'-')&&safeTransactionId(path.slice(expected.length+1)),'unexpected_object')
    const parked=path+'.removing-'+owner
    if(await exists(parked)){
      check(!await exists(path)&&s.read('removing:'+key)===true,'unfinished_removal')
    }else if(await exists(path))await verifyObject(path,spec)
    else continue
    items.push({key,path,parked,spec})
  }
  const plan={root,owner,objects:items.map(({path,spec})=>({path,bytes:spec.files.reduce((n,f)=>n+f.bytes,0)}))}
  const digest=sha256(canonical(plan))
  console.log(JSON.stringify({...plan,confirm:digest,retained:'Documents, settings, other profiles and unrecognised files'},null,2))
  if(v.confirm){
    check(v.confirm===digest,'confirmation_stale')
    for(const {key,path,parked,spec} of items){
      s.put('removing:'+key,true)
      if(await exists(path)){await verifyObject(path,spec);await rename(path,parked)}
      await checkedDirectory(parked)
      const dirs=new Set()
      for(const f of spec.files){
        const file=join(parked,f.path)
        for(let d=dirname(file);d!==parked;d=dirname(d))dirs.add(d)
        if(await exists(file)){await checkedDirectory(dirname(file));await unlink(file)}
      }
      for(const d of [...dirs].sort((a,b)=>b.length-a.length))if(await exists(d))await rmdir(d)
      await rmdir(parked)
      delete records[key]
      s.transaction(()=>{s.put('ownedObjects',records);s.put('removing:'+key,null)})
    }
    console.log('Removed '+items.length+' managed objects.')
  }
}finally{unlock?.();end?.();s.db.close()}
