import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat, chmod } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { createGunzip } from 'node:zlib'
import { memberUrl, bundleUrl, componentDigest, requireCondition, UpdateError } from './release.mjs'

export async function exists(path) {
  try { await lstat(path); return true } catch (e) { if (e.code === 'ENOENT') return false; throw e }
}
function inside(base, candidate) {
  const part = relative(base, candidate)
  return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part)
}
export async function checkedDirectory(path) {
  const actual = await realpath(path)
  requireCondition(relative(resolve(path), actual) === '', 'unexpected_reparse_point')
}
export async function openStore(root, channel) {
  requireCondition(typeof root === 'string' && isAbsolute(root), 'root_required')
  const dir = join(root, 'dsh-genshin-runtime-v1')
  await mkdir(dir, { recursive: true })
  await checkedDirectory(dir)
  const databasePath = join(dir, 'state.sqlite')
  if (await exists(databasePath)) requireCondition((await lstat(databasePath)).isFile(), 'invalid_state_file')
  const db = new DatabaseSync(databasePath)
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS state(k TEXT PRIMARY KEY,v TEXT NOT NULL)')
    const read = db.prepare('SELECT v FROM state WHERE k=?'), put = db.prepare('INSERT OR REPLACE INTO state(k,v) VALUES(?,?)')
    const readJson = name => { const row = read.get(name); return row ? JSON.parse(row.v) : null }
    const writeJson = (name, value) => put.run(name, JSON.stringify(value))
    const transaction = execute => {
      db.exec('BEGIN IMMEDIATE')
      try { const value = execute(); db.exec('COMMIT'); return value }
      catch (error) { db.exec('ROLLBACK'); throw error }
    }
    transaction(() => {
      const owner = readJson('owner')
      if (owner) requireCondition(owner.channel === channel, 'root_channel_conflict')
      else writeJson('owner', { channel })
      if (!readJson('storeId')) writeJson('storeId',randomUUID())
    })
    return { dir, db, read: readJson, put: writeJson, transaction,
      get assets(){ return readJson('assetDirectory') ?? dir } }
  } catch (e) { db.close(); throw e }
}
// OS-released lock. Keep the write lock in a separate SQLite file so reading
// progress in another Host or after a crash never requires a live writer.
// Lifetime readers share a separate lease so maintenance cannot delete a
// generation still used by a worker, including after an in-place update.
export function claimUsage(dir,exclusive=false) {
  const db=new DatabaseSync(join(dir,'usage.sqlite'))
  try {
    db.exec(exclusive?'BEGIN EXCLUSIVE':'BEGIN; SELECT count(*) FROM sqlite_master')
    return ()=>db.close()
  } catch(error) {
    db.close()
    if([5,6].includes(error.errcode))throw new UpdateError('root_busy')
    throw error
  }
}
export function claimWriter(dir) {
  const db = new DatabaseSync(join(dir, 'writer.sqlite'))
  try { db.exec('BEGIN IMMEDIATE'); return () => db.close() }
  catch (error) { db.close(); if (error.errcode === 5 || error.errcode === 6) throw new UpdateError('root_busy'); throw error }
}
export const componentDir = (root, kind, spec) => join(root, 'objects', kind, componentDigest(spec))
export async function assetStream(url, config, signal, options = {}) {
  if (url.protocol === 'file:') {
    const base = new URL(config.indexUrl)
    requireCondition(base.protocol === 'file:' && !url.host, 'disallowed_source')
    const parent = await realpath(dirname(fileURLToPath(base)))
    const source = await realpath(fileURLToPath(url))
    requireCondition(inside(parent, source) && (await stat(source)).isFile(), 'disallowed_source')
    return createReadStream(source, { signal })
  }
  const origin = new URL(config.indexUrl)
  requireCondition(origin.protocol === 'https:', 'disallowed_source')
  requireCondition(config.networkDisabled !== true, 'network_disabled')
  const trusted = new Set([origin.origin, ...(options.asset ? config.trustedAssetOrigins ?? [] : [])])
  for (let hop = 0; hop <= 5; hop++) {
    requireCondition(url.protocol === 'https:' && trusted.has(url.origin)
      && !url.username && !url.password, 'disallowed_source')
    const headers = options.etag ? { 'If-None-Match':options.etag } : {}
    if (options.asset) headers['Accept-Encoding'] = 'identity'
    if (options.range) {
      headers.Range = 'bytes=' + options.range.offset + '-'
      headers['If-Range'] = options.range.etag
    }
    const response = await fetch(url, { redirect: 'manual', signal, headers })
    if ([301,302,303,307,308].includes(response.status)) {
      const location = response.headers.get('location'); await response.body?.cancel()
      requireCondition(location && options.asset, 'disallowed_source')
      url = new URL(location,url); continue
    }
    if (options.optional && [404,410].includes(response.status)) { await response.body?.cancel(); return null }
    if (response.status === 304 && options.etag) { await response.body?.cancel(); return null }
    if (!response.ok || !response.body) { await response.body?.cancel(); throw new UpdateError('download_failed') }
    if (response.status === 206) {
      const range = options.range
      if (!range || response.headers.get('etag') !== range.etag ||
          response.headers.get('content-range') !== 'bytes ' + range.offset + '-' + (range.total-1) + '/' + range.total) {
        await response.body.cancel(); throw new UpdateError('download_range_invalid')
      }
    }
    options.onHeaders?.(response.headers,response.status)
    return response.body
  }
  throw new UpdateError('too_many_redirects')
}
// Only a large HTTPS transfer needs a durable partial. Small assets and local
// media stay on the direct decode path. A resumed object is always verified
// from byte zero, including the compressed prefix retained after interruption.
export const partialThreshold = 1024 * 1024
async function retainedTransfer(store, config, url, file, signal, progress) {
  const parent = join(store.assets,'partial')
  await mkdir(parent,{recursive:true}); await checkedDirectory(parent)
  const path = join(parent,file.download_sha256), key = 'partial:' + file.download_sha256
  const recorded = store.read(key)
  let offset = 0
  if (await exists(path)) {
    const info = await lstat(path)
    requireCondition(info.isFile(), 'invalid_object_file')
    if (info.size === file.download_bytes) return path
    if (info.size < file.download_bytes && recorded?.url === url.href && recorded.etag) offset = info.size
  }
  let etag, append = false
  try {
    const stream = await assetStream(url, config, signal, {
      asset:true, range:offset ? {offset,total:file.download_bytes,etag:recorded.etag} : undefined,
      onHeaders(headers,status) {
        const token = headers.get('etag')
        etag = token && /^"[^"]+"$/.test(token) ? token : null
        append = status === 206
      },
    })
    const handle = await open(path,append?'a':'w',0o600)
    try {
      store.put(key, {url:url.href,etag})
      let received = append ? offset : 0
      const count = new Transform({
        transform(chunk, _encoding, done) {
          received += chunk.length
          if (received > file.download_bytes) return done(new UpdateError('asset_size_mismatch'))
          progress(chunk.length); done(null,chunk)
        },
        flush(done) { done(received === file.download_bytes ? null : new UpdateError('download_incomplete')) },
      })
      await pipeline(stream,count,handle.createWriteStream(),{signal})
    } finally { await handle.close() }
    return path
  } catch (error) {
    if (['download_range_invalid','asset_size_mismatch'].includes(error.code)) {
      await rm(path,{force:true}); store.put(key,null)
    }
    throw error
  }
}
function verifiedStream(size, digest, onProgress) {
  const hash = createHash('sha256')
  let seen = 0
  return new Transform({
    transform(chunk, _encoding, done) {
      seen += chunk.length
      if (seen > size) { done(new UpdateError('asset_size_mismatch')); return }
      hash.update(chunk); onProgress?.(chunk.length); done(null, chunk)
    },
    flush(done) { done(seen === size && hash.digest('hex') === digest ? null : new UpdateError('asset_digest_mismatch')) },
  })
}
// An onedir worker may load a sibling DLL. Check the tree as well as the
// signed entry point, and reuse hashes only for unchanged local file identities.
export async function verifyObject(dir, spec, verified = new Map()) {
  await checkedDirectory(dir)
  const members = new Map(spec.files.map(file => [file.path, file]))
  const prefixes = new Set()
  for (const name of members.keys()) {
    const parts = name.split('/'); parts.pop()
    while (parts.length) { prefixes.add(parts.join('/')); parts.pop() }
  }
  async function visit(prefix) {
    const entries = await readdir(join(dir,prefix), { withFileTypes: true })
    for (const entry of entries) {
      const name = prefix ? prefix + '/' + entry.name : entry.name
      if (entry.isDirectory() && prefixes.has(name)) await visit(name)
      else {
        requireCondition(entry.isFile() && members.has(name), 'invalid_object_file')
        const file = members.get(name); members.delete(name)
        await verifyMember(join(dir,name), file)
      }
    }
  }
  async function verifyMember(path, member) {
    const actual = await realpath(path), before = await lstat(actual, { bigint: true })
    requireCondition(relative(path, actual) === '' && before.isFile(), 'invalid_object_file')
    const stamp = s => [s.dev,s.ino,s.ctimeNs,s.mtimeNs,s.size,member.sha256].join(':')
    if (verified.get(actual) === stamp(before)) return
    const hash = createHash('sha256')
    let size = 0
    for await (const chunk of createReadStream(actual)) { hash.update(chunk); size += chunk.length }
    requireCondition(size === member.bytes && hash.digest('hex') === member.sha256, 'asset_digest_mismatch')
    const after = await lstat(actual, { bigint: true })
    requireCondition(stamp(before) === stamp(after), 'changed_during_verification')
    verified.set(actual, stamp(after))
  }
  await visit('')
  requireCondition(!members.size, 'missing_object_file')
}
async function decodeMember(stream, target, file, progress, signal) {
  const steps = [stream, verifiedStream(file.download_bytes, file.download_sha256, progress)]
  if (file.encoding === 'gzip') steps.push(createGunzip(), verifiedStream(file.bytes, file.sha256))
  await pipeline(...steps, createWriteStream(target, {flags:'wx',mode:0o600}), {signal})
}

async function sealMember(target, executable) {
  if (executable) await chmod(target, 0o700)
  const handle = await open(target, 'r+')
  try { await handle.sync() } finally { await handle.close() }
}

async function unpackBatch(url, config, spec, directory, signal, progress) {
  const idle = new AbortController()
  const transfer = AbortSignal.any([signal, idle.signal])
  const timer = setTimeout(() => idle.abort(), 300000).unref()
  let reader
  try {
    const stream = await assetStream(url, config, transfer, {asset:true, optional:true})
    if (!stream) return false
    reader = stream[Symbol.asyncIterator]()
    let rest = new Uint8Array()
    async function* section(remaining) {
      while (remaining) {
        if (!rest.length) {
          const next = await reader.next()
          requireCondition(!next.done, 'asset_size_mismatch')
          rest = next.value
          timer.refresh()
          if (!rest.length) continue
        }
        const take = Math.min(remaining, rest.length)
        yield rest.subarray(0,take)
        rest = rest.subarray(take)
        remaining -= take
      }
    }
    for (const file of spec.files) {
      transfer.throwIfAborted()
      const target = join(directory, file.path)
      await mkdir(dirname(target), {recursive:true})
      await decodeMember(section(file.download_bytes), target, file, progress, transfer)
      await sealMember(target, file.path === spec.entry)
    }
    requireCondition(!rest.length && (await reader.next()).done, 'asset_size_mismatch')
    return true
  } catch (error) {
    if (idle.signal.aborted && !signal.aborted) throw new UpdateError('download_stalled')
    if (['Z_DATA_ERROR','Z_BUF_ERROR'].includes(error.code)) throw new UpdateError('asset_archive_invalid')
    throw error
  } finally {
    clearTimeout(timer)
    idle.abort()
    await reader?.return?.().catch(() => {})
  }
}

// Windows can briefly deny a directory rename immediately after writing an EXE.
// Keep the exclusive writer lease and the same verified bytes. Never download
// again, replace an existing object or activate anything on a failed move.
export async function publishStagedDirectory(temporary, destination, signal, move = rename, wait = delay) {
  const delays = [50, 100, 200, 400, 800, 1000, 1500, 2000]
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    requireCondition(!await exists(destination), 'component_destination_changed')
    signal.throwIfAborted()
    try {
      await move(temporary, destination)
      return
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error
      if (attempt === delays.length) throw new UpdateError('component_move_denied')
      await wait(delays[attempt], undefined, {signal})
    }
  }
}

async function discardStage(path) {
  await rm(path, {recursive:true, force:true, maxRetries:3, retryDelay:100})
}

export async function stageObject(store, config, kind, spec, signal, progress, destination = componentDir(store.dir, kind, spec), members = new Map()) {
  const parent = dirname(destination)
  await mkdir(parent, { recursive: true }); await checkedDirectory(parent)
  // The caller owns the exclusive root lease. An interrupted process might
  // leave an unpublished temporary directory next to immutable components.
  for (const child of await readdir(parent, { withFileTypes:true })) {
    if (child.isDirectory() && /^\.stage-[0-9a-f-]{36}$/.test(child.name)) {
      const abandoned = join(parent,child.name)
      await checkedDirectory(abandoned); await discardStage(abandoned)
    }
  }
  if (await exists(destination)) { await verifyObject(destination, spec); return }
  const temporary = join(parent, '.stage-' + randomUUID())
  await mkdir(temporary)
  try {
    const batch = kind === 'worker' && !members.size && bundleUrl(spec.files, config.indexUrl)
    if (batch && await unpackBatch(batch, config, spec, temporary, signal, progress)) {
      signal.throwIfAborted()
      await publishStagedDirectory(temporary, destination, signal)
      return
    }
    for (const file of spec.files) {
      signal.throwIfAborted()
      const target = join(temporary, file.path)
      await mkdir(dirname(target), { recursive: true })
      const url = memberUrl(file, config.indexUrl)
      const entryPath = members.get(file.path)
      const reuse = entryPath && await exists(entryPath)
      let copied = false
      if (reuse) {
        try {
          await pipeline(createReadStream(entryPath, { signal }), verifiedStream(file.bytes, file.sha256),
            createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal })
          copied = true
        } catch (error) {
          if (signal.aborted || !['ENOENT','EACCES','EPERM','EISDIR','asset_size_mismatch','asset_digest_mismatch'].includes(error.code)) throw error
          await rm(target, { force: true })
        }
      }
      if (!copied) {
        requireCondition(!config.localCopyOnly, 'source_missing')
        const idle = new AbortController()
        const transfer = AbortSignal.any([signal, idle.signal])
        const timer = setTimeout(() => idle.abort(), 300000).unref()
        let partial
        const bytesReceived = bytes => { timer.refresh(); progress(bytes) }
        try {
          if (url.protocol === 'https:' && file.download_bytes >= partialThreshold) {
            partial = await retainedTransfer(store,config,url,file,transfer,bytesReceived)
          }
          const stream = partial ? createReadStream(partial) : await assetStream(url, config, transfer, {asset:true})
          await decodeMember(stream, target, file, partial ? () => timer.refresh() : bytesReceived, transfer)
          if (partial) { await rm(partial); store.put('partial:' + file.download_sha256,null) }
        } catch (error) {
          if (partial && !transfer.aborted) { await rm(partial,{force:true}); store.put('partial:' + file.download_sha256,null) }
          if (idle.signal.aborted && !signal.aborted) throw new UpdateError('download_stalled')
          if (['Z_DATA_ERROR','Z_BUF_ERROR'].includes(error.code)) throw new UpdateError('asset_archive_invalid')
          throw error
        } finally { clearTimeout(timer) }
      }
      await sealMember(target, kind === 'worker' && file.path === spec.entry)
    }
    await publishStagedDirectory(temporary, destination, signal)
  } catch (error) {
    // A locked temporary file must not hide the original failure. A later
    // writer removes any remaining unpublished staging directory under lease.
    try { await discardStage(temporary) } catch { /* retry on the next install */ }
    throw error
  }
}
