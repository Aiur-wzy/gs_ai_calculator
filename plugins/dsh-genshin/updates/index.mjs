import { statfs, mkdir, writeFile, readFile } from 'node:fs/promises'
import { randomUUID, createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { join, relative, resolve, isAbsolute } from 'node:path'
import { memberUrl, canonical, compatible, componentDigest, readIndex, requireCondition, safeTransactionId, sha256, UpdateError } from './release.mjs'
import { assetStream, checkedDirectory, claimUsage, claimWriter, componentDir, exists, openStore, partialThreshold, stageObject, verifyObject } from './storage.mjs'

import { noticeStatus, refreshNotice } from './bulletin.mjs'

const kinds = ['worker', 'database']
const terminal = new Set(['committed', 'failed', 'cancelled', 'interrupted'])
const day = 86400000
const maxIndexBytes = 32 * 1024 * 1024
function cleanCode(error) {
  if (error instanceof UpdateError) return error.code
  if (error.name === 'AbortError') return 'cancelled'
  if (error.name === 'TimeoutError' || error.cause?.code?.startsWith('UND_ERR_') || error.message === 'fetch failed') return 'network_unavailable'
  if (error.code === 'ENOENT') return 'source_missing'
  if (error.code === 'ENOSPC') return 'not_enough_space'
  if (['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) return 'component_access_denied'
  if (error instanceof SyntaxError) return 'invalid_index'
  return 'update_io_failed'
}
const comboDigest = combo => {
  const { signature, ...content } = combo
  return sha256(canonical(content))
}
const userKey = key => typeof key === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(key)

/** One instance per trusted Host binding. Keys, roots and confirmation callbacks
 * come from the Host composition, never from model-authored tool arguments. */
export function createUpdateService(options = {}) {
  const config = { channel: 'stable', ...options }
  const profile = sha256(String(config.profileId ?? config.root ?? 'default'))
  // A local feed is an explicit, session-only choice. It cannot introduce
  // new trust keys, reset the sequence floor or replace a running source.
  const defaultIndex = config.indexUrl
  let local = false, switching = false, planning = 0
  const verified = new Map()
  let storePromise, checking, operation, releaseUsage, disposed = false
  function store() {
    requireCondition(!disposed, 'service_closed')
    if (config.shared?.root && config.root) {
      const suffix = relative(resolve(config.shared.root), resolve(config.root))
      requireCondition(suffix.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) || suffix === '..' || isAbsolute(suffix), 'owner_readonly')
    }
    return storePromise ??= openStore(config.root, config.channel).then(s=>{
      try {
        releaseUsage=claimUsage(s.dir)
        s.transaction(()=>s.put('profiles',[...new Set([...(s.read('profiles')??[]),profile])]))
        return s
      } catch(e){releaseUsage?.();releaseUsage=null;s.db.close();throw e}
    }).catch(e => { storePromise = undefined; throw e })
  }
  function rememberObjects(s,root,record,combo) {
    const rows=s.read('ownedObjects')??{}
    for(const kind of kinds){
      const spec=combo[kind],path=directory(s,kind,spec,{},root)
      rows[sha256(path)]={root,kind,path,id:record.id,signedIndexHash:sha256(record.signedIndex)}
    }
    s.put('proof:'+sha256(record.signedIndex),record.signedIndex)
    s.put('ownedObjects',rows)
  }
  function cacheKey() { return 'index:' + sha256(String(config.indexUrl)) }
  function trustedIndex(s, historical = false, scope = 'auto') {
    const record = s.read(cacheKey())
    if(record)requireCondition(s.read('highest')?.digest===record.digest,'sequence_conflict')
    return record ? readIndex(Buffer.from(record.bytes), config, { allowExpired: historical, current:s.read('activeId')??null, active:activeCombo(s),scope,revoked:id=>!!s.read('revoked:'+id) }) : null
  }
  function activeCombo(s) {
    const active = s.read('active')
    return active ? readIndex(Buffer.from(active.signedIndex), config, { allowExpired: true, installed:active.id }).combination : null
  }
  function directory(s,kind,spec,replacements={},root=s.assets) {
    const key=kind+':'+componentDigest(spec)
    const suffix=replacements[key]??s.read('copy:'+key)
    if(suffix==null)return componentDir(root,kind,spec)
    safeTransactionId(suffix)
    return componentDir(root,kind,spec)+'-'+suffix
  }
  function paths(s, combo, replacements={},root=s.assets) {
    return {
      generation: s.read('activation')??combo.id, workerId: combo.worker.id, databaseId: combo.database.id,
      stamped: combo.worker.files.some(f => f.path === '_internal/dsh-worker-build.txt'),
      worker: join(directory(s, 'worker', combo.worker,replacements,root), combo.worker.entry),
      database: join(directory(s, 'database', combo.database,replacements,root), combo.database.entry),
    }
  }
  async function runtimeLocation({allowHistory=false}={}) {
    const s = await store(), combo = activeCombo(s)
    if (!combo) return null
    requireCondition(!s.read('revoked:'+combo.id), 'runtime_revoked')
    requireCondition(compatible(combo, config), 'incompatible_runtime')
    await verifyObject(directory(s,'worker',combo.worker),combo.worker,verified)
    try{await verifyObject(directory(s,'database',combo.database),combo.database,verified)}
    catch(error){
      if(!allowHistory)throw error
      return {...paths(s,combo),historyOnly:true}
    }
    return paths(s, combo)
  }
  async function generation() {
    const s=await store(),id=s.read('activeId')
    requireCondition(!id||!s.read('revoked:'+id),'runtime_revoked')
    return s.read('activation')??id
  }
  async function allowed(id){
    const s=await store()
    requireCondition(!id||!s.read('revoked:'+id),'runtime_revoked')
  }
  function currentTx(s) {
    const id = s.read('latestTx')
    return id ? s.read('tx:' + id) : null
  }
  function recover(s) {
    const tx = currentTx(s)
    if (!tx || terminal.has(tx.state) || operation) return
    let release
    try { release = claimWriter(s.dir) } catch (error) { if (error.code === 'root_busy') return; throw error }
    try {
      const latest = s.read('tx:' + tx.id)
      if (!terminal.has(latest.state)) s.put('tx:' + tx.id, { ...latest, state: 'interrupted', error: 'interrupted_before_commit' })
    } finally { release() }
  }
  async function status() {
    const s = config.root ? await store() : null
    if (s) recover(s)
    const record = s?.read(cacheKey()), active = s && activeCombo(s)
    let index, error = s?.read(cacheKey() + ':error')?.code ?? null
    if (record) {
      try { index = trustedIndex(s) } catch (e) { error ??= cleanCode(e) }
    }
    let state = !config.indexUrl ? 'unconfigured' : !config.root ? 'root_required' : 'unchecked'
    if (error) state = 'check_failed'
    else if (index) state = !compatible(index.combination, config) ? 'incompatible'
      : active && comboDigest(active) === comboDigest(index.combination) ? 'current' : 'available'
    const notice=noticeStatus(s,config)
    const components = [
      { kind: 'host', current: config.hostVersion ?? null, latest: null, owner: 'dsh' },
      { kind: 'plugin', current: config.pluginVersion ?? null, latest: notice.version??null, owner: 'dsh' },
      ...kinds.map(kind => ({
        kind, current: active?.[kind].id ?? config.shared?.[kind]?.id ?? null,
        latest: index?.combination?.[kind].id ?? null, owner: !active && config.shared?.[kind] ? 'shared_app' : 'plugin',
      })),
    ]
    const tx = s && currentTx(s)
    const source = {local, offline:config.indexUrl?.startsWith('file:')===true, canSelect:!!config.root && !!config.publicKeys?.length}
    return { state, error, source, notice, location:s?.assets??null, managed:!!active, lastChecked: record?.checkedAt ?? null, components, transaction: tx?.profile === profile ? publicTx(tx) : null }
  }
  function publicTx(tx) { const { profile: owner, ...result } = tx; return result }
  async function refresh({ force = false } = {}) {
    if (!config.indexUrl || !config.root) return status()
    const s = await store()
    try {
      const cached = s.read(cacheKey())
      const previousFailure = s.read(cacheKey() + ':error')
      if (!force && previousFailure && Date.now() < previousFailure.retryAt) return status()
      if (!force && cached && (Date.now() - Date.parse(cached.checkedAt)) < day && !previousFailure) {
        try { trustedIndex(s); return status() }
        catch (error) { if (error.code !== 'index_expired') throw error }
      }
      const chunks = [], signal = AbortSignal.timeout(30000)
      let etag = null, validator = null
      if (cached?.etag && s.read('highest')?.digest === cached.digest) {
        try { trustedIndex(s); validator = cached.etag } catch { /* fetch complete metadata */ }
      }
      let stream = await assetStream(new URL(config.indexUrl), config, signal, {
        etag: validator, onHeaders: headers => { etag = headers.get('etag') },
      })
      if (!stream) {
        if (s.read('highest')?.digest === cached.digest) {
          trustedIndex(s)
          s.transaction(() => {
            s.put(cacheKey(), { ...cached, checkedAt: new Date().toISOString() }); s.put(cacheKey() + ':error', null)
          })
          return status()
        }
        stream = await assetStream(new URL(config.indexUrl), config, signal)
      }
      let size = 0
      for await (const chunk of stream) {
        size += chunk.length; requireCondition(size <= maxIndexBytes, 'index_too_large'); chunks.push(chunk)
      }
      const bytes = Buffer.concat(chunks), index = readIndex(bytes, config, {current:s.read('activeId')??null}), digest = sha256(bytes)
      s.transaction(() => {
        const high = s.read('highest')
        if (high) requireCondition(index.sequence > high.sequence || (index.sequence === high.sequence && high.digest === digest), 'sequence_conflict')
        const v2=index.contract==='genshin-dsh-runtime-index-v2'
        requireCondition(v2||!high?.v2,'index_format_rollback')
        for(const combo of v2?index.combinations.map(entry=>entry.payload):[index.combination]){
          for (const kind of kinds) {
            const spec = combo[kind], key = 'identity:' + kind + ':' + spec.id
            const known = s.read(key), identity = componentDigest(spec)
            requireCondition(!known || known === identity, 'release_identity_conflict'); s.put(key, identity)
          }
          const comboKey = 'combo:' + combo.id, previous = s.read(comboKey), identity = comboDigest(combo)
          requireCondition(!previous || previous === identity, 'release_identity_conflict'); s.put(comboKey, identity)
        }
        for(const id of index.revoked??[])s.put('revoked:'+id,true)
        s.put('highest', { sequence: index.sequence, digest, v2 })
        s.put(cacheKey(), { bytes: bytes.toString('utf8'), digest, checkedAt: new Date().toISOString(), etag })
        s.put(cacheKey() + ':error', null)
      })
    } catch (error) {
      const attempts = (s.read(cacheKey() + ':error')?.attempts ?? 0) + 1
      const minutes = [5, 30, 120][Math.min(attempts - 1, 2)]
      s.put(cacheKey() + ':error', { code: cleanCode(error), attempts, retryAt: Date.now() + minutes * 60000 })
    }
    return status()
  }
  async function selectLocal(url) {
    requireCondition(!switching && !operation && !planning && !checking, 'update_busy')
    requireCondition(config.root && config.publicKeys?.length, 'untrusted_key')
    if(url!==null){
      const u=new URL(url)
      requireCondition(u.protocol==='file:'&&!u.host&&!u.search&&!u.hash,'disallowed_source')
    }
    const previous=config.indexUrl, wasLocal=local
    switching=true
    try{
      config.indexUrl=url??defaultIndex
      local=url!==null
      if(local){
        checking=refresh({force:true})
        const checked=await checking
        requireCondition(['available','current'].includes(checked.state),checked.error||'incompatible_runtime')
      }
      return {selected:true,local}
    }catch(error){
      config.indexUrl=previous;local=wasLocal
      throw error
    }finally{checking=undefined;switching=false}
  }
  const stable=fn=>async(...args)=>{
    requireCondition(!switching,'update_busy')
    planning++
    try{return await fn(...args)}finally{planning--}
  }
  function check(args = {}) {
    requireCondition(!switching,'update_busy')
    return checking ??= Promise.all([refresh(args),config.root&&config.noticeUrl?
      store().then(s=>refreshNotice(s,config,args.force)):null]).then(()=>status()).finally(() => { checking = undefined })
  }
  // A path supplied by the user or discovered in the known installation is
  // only a possible copy source. The signed target remains authoritative.
  let selectedDatabase
  async function selectDatabase(path) {
    if(path===null){selectedDatabase=null;return {selected:true}}
    requireCondition(typeof path==='string'&&isAbsolute(path),'source_missing')
    const s=await store(), spec=trustedIndex(s)?.combination?.database
    requireCondition(spec,'check_update_first')
    const entry=spec.files.find(f=>f.path===spec.entry)
    const hash=createHash('sha256')
    let size=0
    for await(const block of createReadStream(path)){
      size+=block.length
      requireCondition(size<=entry.bytes,'database_copy_mismatch')
      hash.update(block)
    }
    requireCondition(size===entry.bytes&&hash.digest('hex')===entry.sha256,'database_copy_mismatch')
    selectedDatabase={path,identity:componentDigest(spec)}
    return {selected:true}
  }
  function localMembers(s,active,kind,spec) {
    const members = new Map()
    if(active && !s.read('revoked:'+active.id)){
      const prior=active[kind], dir=directory(s,kind,prior)
      const names=new Map(prior.files.map(f=>[f.path,f.sha256]))
      for(const file of spec.files) if(names.get(file.path)===file.sha256)
        members.set(file.path,join(dir,file.path))
    }
    const shared=config.shared?.[kind]
    if(shared?.id===spec.id && shared.entryPath && !members.has(spec.entry))members.set(spec.entry,shared.entryPath)
    if(kind==='database'&&!members.has(spec.entry)){
      if(selectedDatabase?.identity===componentDigest(spec))members.set(spec.entry,selectedDatabase.path)
      else if(selectedDatabase===undefined&&config.suggestedDatabase)members.set(spec.entry,config.suggestedDatabase)
    }
    return members
  }
  async function preview(scope='auto') {
    const s = await store(), index = trustedIndex(s,false,scope)
    requireCondition(index && !s.read(cacheKey() + ':error'), 'check_update_first')
    requireCondition(s.read('highest')?.digest === s.read(cacheKey()).digest, 'sequence_conflict')
    const combo = index.combination, active = activeCombo(s)
    if(scope!=='auto'){
      const fixed=scope==='worker'?'database':'worker'
      requireCondition(combo && active && componentDigest(active[fixed])===componentDigest(combo[fixed])
        && componentDigest(active[scope])!==componentDigest(combo[scope]),'no_single_component_path')
    }
    const repair=[]
    requireCondition(compatible(combo, config), 'incompatible_runtime')
    requireCondition(!s.read('revoked:'+combo.id),'runtime_revoked')

    let downloadBytes = 0, maxDownloadBytes = 0, unpackedBytes = 0, partialBytes = 0
    const components = []
    for (const kind of kinds) {
      const spec = combo[kind], location=directory(s,kind,spec)
      let reuse=await exists(location)
      if(!reuse&&active&&componentDigest(active[kind])===componentDigest(spec))repair.push(kind)
      if(reuse){
        try{await verifyObject(location,spec,verified)}
        catch{reuse=false;repair.push(kind)}
      }
      const members=localMembers(s,active,kind,spec)
      let needed = 0
      if (!reuse) for (const file of spec.files) {
        maxDownloadBytes += file.download_bytes
        if (memberUrl(file,config.indexUrl).protocol === 'https:' && file.download_bytes >= partialThreshold)
          partialBytes = Math.max(partialBytes,file.download_bytes)
        if (!members.has(file.path) || !await exists(members.get(file.path))) needed += file.download_bytes
        unpackedBytes += file.bytes
      }
      const copyFrom=kind==='database'&&!reuse&&members.has(spec.entry)&&await exists(members.get(spec.entry))
        &&!(active&&members.get(spec.entry)===join(directory(s,kind,active[kind]),active[kind].entry))
        ? members.get(spec.entry) : null
      components.push({ kind, ...(copyFrom?{copyFrom}:{}), current: active?.[kind].id ?? config.shared?.[kind]?.id ?? null, target: spec.id, bytes: needed })
      downloadBytes += needed
    }
    const requiredBytes = unpackedBytes + partialBytes
    requireCondition(Number.isSafeInteger(requiredBytes) && Number.isSafeInteger(maxDownloadBytes), 'invalid_asset')
    const volume = await statfs(s.assets, { bigint: true })
    const route = !active && config.shared ? 'adopt_managed_copy' : 'managed'
    requireCondition(!active||comboDigest(combo)!==comboDigest(active)||repair.length,'already_current')
    requireCondition(scope==='auto'||repair.every(k=>k===scope),'no_single_component_path')
    const plan = { scope, steps:index.route??[], source:cacheKey(), repair, activation:s.read('activation')??null, current: active?.id ?? null, target: combo.id, indexDigest: s.read(cacheKey()).digest,
      route, root: s.assets, components, downloadBytes, maxDownloadBytes, unpackedBytes, requiredBytes }
    return { ...plan, planId: combo.id, planDigest: sha256(canonical(plan)),
      enoughSpace: volume.bavail * volume.bsize >= BigInt(requiredBytes) }
  }
  async function start(args, trustedConfirm) {
    const s = await store()
    requireCondition(userKey(args?.idempotencyKey), 'invalid_operation_key')
    const remembered = () => {
      const prior = s.read('request:' + profile + ':' + args.idempotencyKey)
      if (!prior) return null
      requireCondition(prior.digest === args.planDigest && prior.target === args.planId, 'operation_conflict')
      return publicTx(s.read('tx:' + prior.id))
    }
    const previous = remembered()
    if (previous) return previous
    const approved = await preview(args.scope)
    requireCondition(approved.planDigest === args.planDigest && approved.planId === args.planId, 'confirmation_stale')
    requireCondition(typeof trustedConfirm === 'function' && await trustedConfirm(structuredClone(approved)) === true, 'confirmation_required')
    const release = claimWriter(s.dir)
    let launched = false
    try {
      const duplicate = remembered()
      if (duplicate) return duplicate
      const plan = await preview(args.scope)
      requireCondition(plan.planDigest === approved.planDigest, 'confirmation_stale')
      requireCondition(plan.enoughSpace, 'not_enough_space')
      requireCondition(typeof config.probe === 'function', 'runtime_probe_unavailable')
      const signedIndex = s.read(cacheKey()).bytes
      const combo = readIndex(Buffer.from(signedIndex), config,{current:plan.current,active:activeCombo(s),scope:plan.scope,revoked:id=>!!s.read('revoked:'+id)}).combination
      requireCondition(combo?.id===plan.target&&!s.read('revoked:'+combo.id),'confirmation_stale')
      const tx = { id: randomUUID(), profile, state: 'staging', target: combo.id, downloaded: 0, total: plan.downloadBytes, error: null }
      s.transaction(() => {
        const stale = currentTx(s)
        if (stale && !terminal.has(stale.state)) s.put('tx:' + stale.id, { ...stale, state: 'interrupted', error: 'interrupted_before_commit' })
        s.put('tx:' + tx.id, tx); s.put('latestTx', tx.id)
        s.put('request:' + profile + ':' + args.idempotencyKey, { id: tx.id, digest: plan.planDigest, target: combo.id })
      })
      const copies=new Map(kinds.map(kind=>[kind,localMembers(s,activeCombo(s),kind,combo[kind])]))
      const dbCopy=plan.components.find(c=>c.kind==='database')?.copyFrom
      if(dbCopy)copies.get('database').set(combo.database.entry,dbCopy)
      else {
        const current=activeCombo(s)
        if(!current||copies.get('database').get(combo.database.entry)!==join(directory(s,'database',current.database),current.database.entry))
          copies.get('database').delete(combo.database.entry)
      }
      const controller = new AbortController()
      const running = { id: tx.id, controller }; operation = running
      const replacements=Object.fromEntries(plan.repair.map(k=>[k+':'+componentDigest(combo[k]),tx.id]))
      const execute = async () => {
        const write = () => s.put('tx:' + tx.id, tx)
        let checkpoint = 0
        try {
          for (const kind of kinds) await stageObject(s, config, kind, combo[kind], controller.signal, bytes => {
            tx.downloaded += bytes
            tx.total = Math.max(tx.total,tx.downloaded)
            if (Date.now() - checkpoint > 500) { write(); checkpoint = Date.now() }
          },directory(s,kind,combo[kind],replacements),copies.get(kind))
          tx.state = 'verifying'; write()
          const outcome = await config.probe(paths(s, combo,replacements), { signal: controller.signal, combination: structuredClone(combo) })
          requireCondition(outcome?.workerId === combo.worker.id && outcome?.databaseId === combo.database.id && outcome?.qualified === true, 'runtime_probe_failed')
          for (const kind of kinds) await verifyObject(directory(s,kind,combo[kind],replacements), combo[kind], verified)
          controller.signal.throwIfAborted()
          readIndex(Buffer.from(signedIndex), config)
          s.transaction(() => {
            requireCondition(s.read('highest')?.digest === plan.indexDigest && (activeCombo(s)?.id ?? null) === plan.current, 'confirmation_stale')
            requireCondition((s.read('activation')??null)===plan.activation&&!s.read('revoked:'+combo.id),'confirmation_stale')
            s.put('previous',s.read('active')??null)
            for(const [key,value] of Object.entries(replacements))s.put('copy:'+key,value)
            s.put('activation',plan.repair.length?combo.id+'@'+tx.id:combo.id)
            s.put('active', { id:combo.id, signedIndex, from:plan.current }); s.put('activeId',combo.id)
            rememberObjects(s,s.assets,s.read('active'),combo)
            tx.state = 'committed'; write()
          })
        } catch (e) { tx.state = controller.signal.aborted ? 'cancelled' : 'failed'; tx.error = cleanCode(e); write() }
        finally { release(); operation = undefined }
      }
      launched = true
      running.promise = execute()
      return publicTx(tx)
    } finally { if (!launched) release() }
  }
  // Keep the controller, high-water mark and documents in the profile.
  // Only verified runtime objects move. Old workers retain their original
  // paths. No other installation or unrecognised file is ever removed here.
  async function maintain(mode, parent, trustedConfirm) {
    const s=await store()
    requireCondition(['move','detach'].includes(mode),'invalid_operation')
    const active=activeCombo(s), before=s.assets, activation=s.read('activation')
    const previous=s.read('previous')
    const backup=previous && readIndex(Buffer.from(previous.signedIndex),config,
      {allowExpired:true,installed:previous.id}).combination
    const sources=[active,backup].filter(c=>c&&!s.read('revoked:'+c.id))
    const members=new Map()
    for(const c of sources)for(const kind of kinds){
      const spec=c[kind]
      members.set(kind+':'+componentDigest(spec),{kind,spec})
    }
    let target=null
    if(mode==='move'){
      requireCondition(typeof parent==='string'&&isAbsolute(parent),'root_required')
      await checkedDirectory(parent)
      target=join(parent,'genshin-components-'+safeTransactionId(s.read('storeId')))
      requireCondition(target!==before,'already_current')
      if(config.shared?.root){
        const r=relative(resolve(config.shared.root),target)
        requireCondition(isAbsolute(r)||r==='..'||r.startsWith('..'+(process.platform==='win32'?'\\':'/')),'owner_readonly')
      }
    }else requireCondition(active,'already_current')
    const bytes=[...members.values()].flatMap(m=>m.spec.files).reduce((n,f)=>n+f.bytes,0)
    requireCondition(await trustedConfirm({mode,before,target,bytes,active:active?.id})===true,'confirmation_required')
    const unlock=claimWriter(s.dir)
    try {
      const unchanged=()=>requireCondition(s.assets===before&&s.read('activation')===activation&&
        (s.read('activeId')??null)===(active?.id??null),'confirmation_stale')
      unchanged()
      if(target){
        const space=await statfs(parent,{bigint:true})
        requireCondition(space.bavail*space.bsize>=BigInt(bytes),'not_enough_space')
        const marker=join(target,'owner.json'),identity=canonical({store:s.read('storeId'),channel:config.channel})
        if(!await exists(target)){
          await mkdir(target)
          await writeFile(marker,identity,{flag:'wx'})
        }
        await checkedDirectory(target)
        requireCondition(await readFile(marker,'utf8')===identity,'owner_readonly')
        const signal=new AbortController().signal
        for(const {kind,spec} of members.values()){
          const src=directory(s,kind,spec,{},before),dest=directory(s,kind,spec,{},target)
          await verifyObject(src,spec)
          const local=new Map(spec.files.map(f=>[f.path,join(src,f.path)]))
          await stageObject(s,{...config,networkDisabled:true,localCopyOnly:true},kind,spec,signal,()=>{},dest,local)
          await verifyObject(dest,spec)
        }
        if(active){
          requireCondition(!s.read('revoked:'+active.id),'runtime_revoked')
          const probe=await config.probe(paths(s,active,{},target),{signal,combination:structuredClone(active)})
          requireCondition(probe?.qualified===true&&probe.workerId===active.worker.id&&probe.databaseId===active.database.id,'runtime_probe_failed')
        }
      }
      s.transaction(()=>{
        unchanged()
        s.put('retained:'+sha256(before),{path:before,reason:mode,active:s.read('active'),previous})
        if(target){
          if(active)requireCondition(!s.read('revoked:'+active.id),'runtime_revoked')
          if(active&&!s.read('revoked:'+active.id))rememberObjects(s,target,s.read('active'),active)
          if(backup&&!s.read('revoked:'+backup.id))rememberObjects(s,target,previous,backup)
          s.put('assetDirectory',target)
          if(active)s.put('activation',active.id+'@'+randomUUID())
        }else{
          s.put('previous',null);s.put('active',null);s.put('activeId',null);s.put('activation',null)
        }
      })
      return {changed:true,location:s.assets,retained:before}
    } finally { unlock() }
  }
  async function get(id) {
    safeTransactionId(id); const s = await store(); recover(s)
    const tx = s.read('tx:' + id); requireCondition(tx?.profile === profile, 'unknown_transaction'); return publicTx(tx)
  }
  async function cancel(id, trustedConfirm) {
    const tx = await get(id)
    if (terminal.has(tx.state)) return tx
    requireCondition(operation?.id === id, 'owner_required')
    requireCondition(typeof trustedConfirm === 'function' && await trustedConfirm(tx) === true, 'confirmation_required')
    if (operation?.id === id) { operation.controller.abort(); await operation.promise }
    return get(id)
  }
  async function close() {
    await checking; await operation?.promise
    if (!disposed) { disposed = true; (await storePromise)?.db.close();releaseUsage?.() }
  }
  return { status, checking:()=>!!checking, selectLocal, check, selectDatabase:stable(selectDatabase), maintain:stable(maintain), preview:stable(preview), start:stable(start), get, cancel, generation, allowed, runtimeLocation, close }
}
