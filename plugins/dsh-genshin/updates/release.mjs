import { constants, createHash, createPublicKey, verify } from 'node:crypto'
import { basename, win32 } from 'node:path'

export class UpdateError extends Error {
  constructor(code) { super(code); this.code = code }
}
export function requireCondition(condition, code) {
  if (!condition) throw new UpdateError(code)
}
const hashPattern = /^[a-f0-9]{64}$/
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
  }
  requireCondition(typeof value !== 'number' || Number.isSafeInteger(value), 'invalid_number')
  return JSON.stringify(value)
}
function fields(value, keys) {
  requireCondition(value && typeof value === 'object' && !Array.isArray(value)
    && keys.length === Object.keys(value).length && keys.every(key => Object.hasOwn(value, key)), 'invalid_fields')
}
export function verifySigned(value, keys) {
  const { signature, ...payload } = value
  fields(signature, ['algorithm', 'key_id', 'value'])
  requireCondition(signature.algorithm === 'rsa-pss-sha256' && typeof signature.key_id === 'string'
    && Array.isArray(keys) && keys.filter(key => key.key_id === signature.key_id).length === 1, 'untrusted_key')
  const anchor = keys.find(key => key.key_id === signature.key_id)
  requireCondition(anchor.algorithm === signature.algorithm && typeof anchor.modulus_hex === 'string'
    && /^[0-9a-f]{512,4096}$/.test(anchor.modulus_hex) && /[13579bdf]$/.test(anchor.modulus_hex)
    && Number.isSafeInteger(anchor.exponent) && anchor.exponent >= 65537 && anchor.exponent % 2 === 1, 'untrusted_key')
  const modulus = anchor.modulus_hex.padStart(Math.ceil(anchor.modulus_hex.length/2)*2, '0')
  const n = Buffer.from(modulus, 'hex').toString('base64url')
  const e = Buffer.from(anchor.exponent.toString(16).padStart(Math.ceil(anchor.exponent.toString(16).length / 2) * 2, '0'), 'hex').toString('base64url')
  const key = createPublicKey({ key: { kty: 'RSA', n, e }, format: 'jwk' })
  requireCondition(key.asymmetricKeyDetails.modulusLength >= 2048 && typeof signature.value === 'string', 'bad_signature')
  const sig = Buffer.from(signature.value, 'base64url')
  requireCondition(sig.toString('base64url') === signature.value && verify('sha256', Buffer.from(canonical(payload)), {
    key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32,
  }, sig), 'bad_signature')
  return payload
}
export function safeMember(name) {
  requireCondition(typeof name === 'string' && name.length > 0 && name.length <= 1024 && !win32.isAbsolute(name), 'invalid_member')
  for (const segment of name.split('/')) {
    requireCondition(segment.length && !/[<>:"\\|?*\u0000-\u001f]/.test(segment)
      && !/[. ]$/.test(segment) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)
      && segment.isWellFormed(), 'invalid_member')
  }
  return name
}
export function assetUrl(source, indexUrl) {
  if (source.startsWith('https://')) {
    const url = new URL(source)
    requireCondition(!url.username && !url.password && !url.hash && !url.search, 'disallowed_source')
    return url
  }
  safeMember(source)
  return new URL(source.split('/').map(encodeURIComponent).join('/'), indexUrl)
}
// Offline media contains the original signed index. Locate remote members
// by their signed digest on the medium, even when the network is available.
export function memberUrl(file, indexUrl) {
  const url = assetUrl(file.source, indexUrl)
  if (new URL(indexUrl).protocol !== 'file:' || url.protocol !== 'https:') return url
  requireCondition(/^[0-9a-f]{64}$/.test(file.download_sha256), 'invalid_member')
  return assetUrl('assets/' + file.download_sha256 + '.gz', indexUrl)
}

// The aggregate is an optional transport. The signature still covers every
// member and its order, length and digest. Old servers may serve members only.
export function bundleUrl(files, indexUrl) {
  if (files.length < 2) return null
  const base = new URL('.', memberUrl(files[0],indexUrl))
  if (base.protocol !== 'https:' || !files.every(file => file.encoding === 'gzip' &&
    memberUrl(file,indexUrl).href === new URL(file.download_sha256+'.gz',base).href)) return null
  const digest = sha256(canonical(files.map(f => [f.download_sha256, f.download_bytes])))
  return new URL('batch-'+digest+'.bin', base)
}

function component(value) {
  fields(value, ['id', 'entry', 'files'])
  requireCondition(typeof value.id === 'string' && idPattern.test(value.id)
    && Array.isArray(value.files) && value.files.length > 0, 'invalid_component')
  const seen = new Set()
  for (const file of value.files) {
    fields(file, ['path', 'source', 'encoding', 'bytes', 'sha256', 'download_bytes', 'download_sha256'])
    const normalized = safeMember(file.path).toLowerCase()
    requireCondition(typeof file.source === 'string', 'invalid_asset')
    assetUrl(file.source, 'https://localhost/')
    requireCondition(!seen.has(normalized) && ['identity', 'gzip'].includes(file.encoding)
      && Number.isSafeInteger(file.bytes) && file.bytes >= 0
      && Number.isSafeInteger(file.download_bytes) && file.download_bytes >= 0
      && hashPattern.test(file.sha256) && hashPattern.test(file.download_sha256), 'invalid_asset')
    if (file.encoding === 'identity') requireCondition(file.sha256 === file.download_sha256 && file.bytes === file.download_bytes, 'invalid_asset')
    seen.add(normalized)
  }
  for (const name of seen) {
    const parts = name.split('/'); parts.pop()
    while (parts.length) { requireCondition(!seen.has(parts.join('/')), 'invalid_member'); parts.pop() }
  }
  requireCondition(value.files.some(file => file.path === value.entry), 'missing_entry')
}
export function readIndex(bytes, config, { allowExpired = false, current = null, installed = null, scope = 'auto', active = null, revoked = () => false } = {}) {
  const data = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const index = JSON.parse(data)
  // Wire format is canonical to reject ambiguities such as duplicate object names.
  requireCondition(data.trimEnd() === canonical(index), 'noncanonical_index')
  const v2=index.contract==='genshin-dsh-runtime-index-v2'
  fields(index, ['contract','channel','sequence','issued_at','expires_at','signature',
    ...(v2?['targets','combinations','steps','revoked']:['combination'])])
  verifySigned(index, config.publicKeys)
  requireCondition((v2 || index.contract === 'genshin-dsh-runtime-index-v1') && index.channel === config.channel
    && Number.isSafeInteger(index.sequence) && index.sequence > 0, 'wrong_index')
  const issued = Date.parse(index.issued_at), expires = Date.parse(index.expires_at)
  requireCondition(Number.isFinite(issued) && issued <= Date.now() && expires > issued, 'invalid_validity')
  requireCondition(allowExpired || expires > Date.now(), 'index_expired')
  requireCondition(['auto','worker','database'].includes(scope), 'invalid_update_scope')
  if(v2)return resolveV2(index,config,current,installed,scope,active,revoked)
  const combo = index.combination
  fields(combo, ['contract', 'id', 'platform', 'arch', 'channel', 'protocol', 'plugins', 'hosts', 'worker', 'database', 'signature'])
  verifySigned(combo, config.publicKeys)
  requireCondition(combo.contract === 'genshin-dsh-runtime-combination-v1' && typeof combo.id === 'string' && idPattern.test(combo.id)
    && combo.channel === config.channel && typeof combo.platform === 'string' && typeof combo.arch === 'string'
    && Number.isSafeInteger(combo.protocol) && [combo.plugins, combo.hosts].every(list => Array.isArray(list)
      && list.length && list.every(item => typeof item === 'string' && idPattern.test(item))), 'wrong_combination')
  component(combo.worker); component(combo.database)
  return index
}
export function compatible(combo, config) {
  if(!combo||combo.platform!==process.platform||combo.arch!==process.arch)return false
  if(combo.contract==='genshin-dsh-runtime-combination-v2'){
    return combo.maintenance.min<=2 && combo.maintenance.max>=2 && combo.protocols.includes(1)
      && combo.storage.read.includes(1) && combo.storage.write===1
  }
  return combo.protocol===1 && combo.plugins.includes(config.pluginVersion) && combo.hosts.includes(config.hostVersion)
}
// A v2 index carries its signed combinations inline. A local reference plus
// the canonical digest avoids a second download and makes offline checks identical.
function resolveV2(index,config,current,installed,scope,active,wasRevoked){
  const validId=id=>typeof id==='string'&&idPattern.test(id)
  const positive=n=>Number.isSafeInteger(n)&&n>0
  const list=(a,valid)=>Array.isArray(a)&&a.length>0&&a.every(valid)&&new Set(a).size===a.length
  const requireGraph=value=>requireCondition(value,'invalid_upgrade_graph')
  requireGraph(Array.isArray(index.combinations)&&index.combinations.length>0&&index.combinations.length<=256
    &&Array.isArray(index.targets)&&index.targets.length&&Array.isArray(index.steps)&&index.steps.length<=4096
    &&Array.isArray(index.revoked)&&index.revoked.every(validId)&&new Set(index.revoked).size===index.revoked.length)
  const all=new Map(),edges=new Map(),revoked=new Set(index.revoked)
  for(const entry of index.combinations){
    fields(entry,['sha256','payload'])
    const c=entry.payload
    fields(c,['contract','id','channel','platform','arch','maintenance','protocols','storage','worker','database','signature'])
    verifySigned(c,config.publicKeys)
    fields(c.maintenance,['min','max']);fields(c.storage,['read','write'])
    requireGraph(c.contract==='genshin-dsh-runtime-combination-v2'&&c.channel===index.channel
      &&validId(c.id)&&validId(c.platform)&&validId(c.arch)&&!all.has(c.id)
      &&positive(c.maintenance.min)&&positive(c.maintenance.max)&&c.maintenance.min<=c.maintenance.max
      &&list(c.protocols,positive)&&list(c.storage.read,positive)&&positive(c.storage.write)
      &&entry.sha256===sha256(canonical(c)))
    component(c.worker);component(c.database)
    all.set(c.id,c)
  }
  const targets=new Map()
  for(const t of index.targets){
    fields(t,['platform','arch','id'])
    const c=all.get(t.id),key=t.platform+'/'+t.arch
    requireGraph(c&&c.platform===t.platform&&c.arch===t.arch&&!targets.has(key)&&!revoked.has(t.id))
    targets.set(key,t.id)
  }
  for(const step of index.steps){
    fields(step,['from','to'])
    const {from,to}=step,src=all.get(from),dest=all.get(to)
    requireGraph((from===null||validId(from))&&dest&&!revoked.has(to)&&from!==to
      &&(!src||(src.platform===dest.platform&&src.arch===dest.arch)))
    const next=edges.get(from)||[]
    requireGraph(!next.includes(to))
    edges.set(from,[...next,to])
  }
  const visiting=new Set(),done=new Set()
  function visit(id){
    if(done.has(id))return
    requireGraph(!visiting.has(id));visiting.add(id)
    for(const next of edges.get(id)||[])visit(next)
    visiting.delete(id);done.add(id)
  }
  for(const id of edges.keys())visit(id)
  if(installed){
    requireGraph(all.has(installed))
    return {...index,combination:all.get(installed)}
  }
  const goal=targets.get(process.platform+'/'+process.arch)
  // Only the first hop is authorized by a preview. Future hops require a
  // fresh check and consent. Estimate transfers from the preceding generation.
  const costs = new Map()
  function edgeBytes(before, after) {
    const key = (before?.id ?? '') + '/' + after.id
    if (!costs.has(key)) {
      let bytes = 0
      for (const kind of ['worker','database']) {
        const old = new Map(before?.[kind].files.map(f=>[f.path,f.sha256]))
        for (const file of after[kind].files) {
          if (old.get(file.path)!==file.sha256) bytes += file.download_bytes
        }
      }
      costs.set(key,bytes)
    }
    return costs.get(key)
  }
  const rank=(a,b)=>a.bytes-b.bytes || a.path.length-b.path.length ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  const first={path:[current],bytes:0,key:''}
  const best=new Map([[current,first]]),queue=[first]
  let route=null
  while(queue.length){
    queue.sort(rank)
    const item=queue.shift(), here=item.path.at(-1)
    if(best.get(here)!==item)continue
    if(here===goal){route=item.path;break}
    const before=all.get(here)??(here===current?active:null)
    for(const next of edges.get(here)||[]){
      const dest=all.get(next)
      if(wasRevoked(next)||!compatible(dest,config))continue
      if(here===current&&scope!=='auto'){
        const fixed=scope==='worker'?'database':'worker'
        if(!before||componentDigest(before[fixed])!==componentDigest(dest[fixed])||
          componentDigest(before[scope])===componentDigest(dest[scope]))continue
      }
      const candidate={path:[...item.path,next],bytes:item.bytes+edgeBytes(before,dest),key:item.key+'/'+next}
      if(best.has(next)&&rank(best.get(next),candidate)<=0)continue
      best.set(next,candidate);queue.push(candidate)
    }
  }
  return {...index,route,combination:route?all.get(route[1]??current):null}
}

export function componentDigest(spec) {
  return sha256(canonical({ id: spec.id, entry: spec.entry,
    files: spec.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })).sort((a, b) => a.path < b.path ? -1 : 1) }))
}
export function safeTransactionId(id) {
  requireCondition(typeof id === 'string' && basename(id) === id && /^[a-f0-9-]{36}$/.test(id), 'invalid_transaction')
  return id
}
