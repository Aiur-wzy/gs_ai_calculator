// Use the shipping readers, member decoder and signed layout for the offline
// mirror. Never rewrite signed sources. Supply anchors independently of media.
import { parseArgs } from 'node:util'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, relative, isAbsolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { bundleUrl, canonical, compatible, componentDigest, memberUrl, readIndex, requireCondition, sha256 } from '../updates/release.mjs'
import { readBulletin } from '../updates/bulletin.mjs'
import { assetStream, exists, stageObject, verifyObject } from '../updates/storage.mjs'

const {values:v}=parseArgs({options:Object.fromEntries(
  ['index','keys','channel','mirror','notice','package','plugin','host','scratch'].map(k=>[k,{type:'string'}]))})
if(!v.index||!v.keys||!v.channel)throw Error('Required: --index index.json --keys trusted.json --channel qa|stable')
const indexUrl=pathToFileURL(resolve(v.index)).href
const config={indexUrl,channel:v.channel,publicKeys:JSON.parse(await readFile(v.keys)),networkDisabled:true,
  pluginVersion:v.plugin,hostVersion:v.host}
const raw=await readFile(v.index),index=readIndex(raw,config)
requireCondition(compatible(index.combination,config),'no_clean_install_path')
const combinations=index.combinations?.map(c=>c.payload)??[index.combination]
const manifest={channel:v.channel,sequence:index.sequence,index_sha256:sha256(raw),assets:{},batches:{},combinations:[]}
if(v.notice||v.package){
  const doc=readBulletin(await readFile(v.notice),config)
  requireCondition(sha256(await readFile(v.package))===doc.package_sha256,'notice_package_mismatch')
  manifest.plugin={version:doc.version,sha256:doc.package_sha256,page:doc.page}
}
const dest=v.mirror&&resolve(v.mirror)
if(dest&&await exists(dest))throw Error('Use a new directory for the mirror')
const tmp=await mkdtemp(join(v.scratch??tmpdir(),'verified-feed-'))
const output=dest&&dest+'.staging-'+randomUUID(),ids=new Map(),signal=new AbortController().signal
try{
  if(output)await mkdir(output,{recursive:true})
  for(const combo of combinations){
    if(index.revoked?.includes(combo.id))continue
    manifest.combinations.push(combo.id)
    for(const kind of ['worker','database']){
      const spec=combo[kind],key=kind+':'+spec.id,digest=componentDigest(spec)
      requireCondition(!ids.has(key)||ids.get(key)===digest,'release_identity_conflict')
      ids.set(key,digest)
      const location=join(tmp,kind,digest)
      await stageObject({dir:tmp},config,kind,spec,signal,()=>{},location)
      await verifyObject(location,spec)
      const batch=kind==='worker'&&bundleUrl(spec.files,'https://mirror.invalid/index.json')
      const expectedBatch=createHash('sha256')
      for(const file of spec.files){
        const url=memberUrl(file,indexUrl),source=fileURLToPath(url)
        const name=relative(dirname(resolve(v.index)),source)
        requireCondition(name&&!name.startsWith('..')&&!isAbsolute(name),'invalid_offline_path')
        const old=manifest.assets[name]
        requireCondition(!old||old.sha256===file.download_sha256,'asset_identity_conflict')
        const hash=createHash('sha256')
        for await(const block of await assetStream(url,config,signal)){hash.update(block);expectedBatch.update(block)}
        requireCondition(hash.digest('hex')===file.download_sha256,'asset_digest_mismatch')
        if(!old){
          manifest.assets[name]={kind,source:file.source,sha256:file.download_sha256,bytes:file.download_bytes}
          if(output){
            const target=join(output,name)
            await mkdir(dirname(target),{recursive:true});await copyFile(source,target)
            const copied=createHash('sha256')
            for await(const block of createReadStream(target))copied.update(block)
            requireCondition(copied.digest('hex')===file.download_sha256,'copy_mismatch')
          }
        }
      }
      if(batch){
        const name=batch.pathname.split('/').pop(),path=join(dirname(resolve(v.index)),'assets',name)
        if(await exists(path)){
          const actual=createHash('sha256')
          for await(const block of createReadStream(path))actual.update(block)
          const digest=actual.digest('hex')
          requireCondition(digest===expectedBatch.digest('hex'),'batch_mismatch')
          manifest.batches[name]={source:batch.href,sha256:digest,bytes:(await stat(path)).size}
        }
      }
    }
  }
  if(output){
    await writeFile(join(output,'index.json'),raw,{flag:'wx'})
    await writeFile(join(output,'inventory.json'),canonical(manifest),{flag:'wx'})
    await rename(output,dest)
  }
  console.log(canonical(manifest))
} finally {
  await rm(tmp,{recursive:true,force:true,maxRetries:3})
  if(output)await rm(output,{recursive:true,force:true,maxRetries:3})
}
