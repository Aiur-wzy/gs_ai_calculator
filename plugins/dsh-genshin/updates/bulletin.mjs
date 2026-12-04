// The desktop host owns the plugin. A separate, signed notice can identify a
// newer package without changing the runtime feed or installing an npm package.
import { assetStream } from './storage.mjs'
import { canonical, requireCondition, sha256, verifySigned } from './release.mjs'

export function readBulletin(bytes, config) {
  const raw=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
  const doc=JSON.parse(raw)
  requireCondition(raw.trimEnd()===canonical(doc)&&Object.keys(doc).sort().join(',')===
    'channel,contract,expires_at,issued_at,package_sha256,page,sequence,signature,version','invalid_notice')
  verifySigned(doc,config.publicKeys)
  const page=new URL(doc.page)
  requireCondition(doc.contract==='genshin-dsh-plugin-notice-v1' && doc.channel===config.channel &&
    Number.isSafeInteger(doc.sequence)&&doc.sequence>0 && Date.parse(doc.issued_at)<=Date.now() &&
    Date.parse(doc.expires_at)>Date.now() && /^[0-9a-f]{64}$/.test(doc.package_sha256) &&
    typeof doc.version==='string' && /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$/.test(doc.version) &&
    page.origin==='https://github.com'&&!page.username&&!page.password&&!page.search&&!page.hash&&
    /^\/Aiur-wzy\/gs_ai_calculator\/releases\/tag\/[a-zA-Z0-9._-]+$/i.test(page.pathname),'invalid_notice')
  return doc
}

export function noticeStatus(s,config) {
  if(!s||!config.noticeUrl)return {state:'unconfigured'}
  if(s.read('noticeError'))return {state:'unavailable',error:s.read('noticeError')}
  const prior=s.read('notice')
  if(!prior)return {state:'unchecked'}
  try {
    const doc=readBulletin(Buffer.from(prior.raw),config)
    return {state:doc.version===config.pluginVersion?'same':'different',version:doc.version,
      page:doc.page,sha256:doc.package_sha256,checkedAt:prior.checkedAt}
  } catch {return {state:'unavailable'}}
}

export async function refreshNotice(s,config,force) {
  if(!s||!config.noticeUrl||config.networkDisabled||config.indexUrl?.startsWith('file:'))return
  const prior=noticeStatus(s,config)
  if(!force&&prior.checkedAt&&Date.now()-Date.parse(prior.checkedAt)<86400000)return
  try {
    const url=new URL(config.noticeUrl)
    requireCondition(url.protocol==='https:','disallowed_source')
    const stream=await assetStream(url,{...config,indexUrl:url.href},AbortSignal.timeout(10000))
    let size=0
    const parts=[]
    for await(const part of stream){
      size+=part.length
      requireCondition(size<=16384,'invalid_notice')
      parts.push(part)
    }
    const bytes=Buffer.concat(parts),doc=readBulletin(bytes,config),digest=sha256(canonical(doc))
    s.transaction(()=>{
      const last=s.read('notice')
      requireCondition(!last||last.sequence<doc.sequence||(last.sequence===doc.sequence&&last.digest===digest),'sequence_conflict')
      s.put('notice',{sequence:doc.sequence,digest,raw:bytes.toString('utf8'),checkedAt:new Date().toISOString()})
      s.put('noticeError',false)
    })
  } catch (error) {s.put('noticeError',error.code??'notice_unavailable')}
}
