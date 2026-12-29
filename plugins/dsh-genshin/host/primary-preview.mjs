import {createHash} from 'node:crypto'
import {currentRun, same, validHash} from './flow/controller.mjs'

// The Host owns the ref, including the bound document scope. A client can
// choose only a source and the next offset. Never retain plan or report bytes.
const streams = new WeakMap()
const maxChunk = 512*1024
const changed = 'primary_changed'
const corrupt = 'artifact_changed'
const unsupported = 'worker_incompatible'
function fail(code) { throw Object.assign(new Error(code), {code}) }

async function checkResult(read, primary) {
  const snapshot = await read('candidate.progress')
  if (!same(primary,snapshot) || snapshot.run && snapshot.run.run_id!==primary.run) fail(changed)
  const run = snapshot.run
  if (!currentRun(primary,run) || run.evidence_error) fail('result_unavailable')
  if (!validHash(run.artifact_sha256)) fail(corrupt)
  return run.artifact_sha256
}

async function checkHead(read, primary, result) {
  const summary = await read('candidate.summary')
  if (!same(primary,summary)) fail(changed)
  if (!result) return
  // Summary is newest first. An earlier success cannot mask a retry on the
  // same revision, including a failed retry. Files may share the input SHA.
  const rows = summary.recent_runs
  if (!Array.isArray(rows) || rows.some(r=>typeof r?.matches_current_revision!=='boolean')) fail(unsupported)
  const latest = rows.find(r=>r.matches_current_revision)
  if (!latest || latest.run_id!==primary.run || latest.state!=='settled' ||
      rows.filter(r=>r.run_id===primary.run).length!==1 ||
      latest.sha!==primary.sha || latest.same_input_bytes!==true) fail(changed)
}

async function checkInput(read, primary, sha256) {
  if (sha256===primary.sha) return
  // native_input removes execution caches. Both whiteboard.bytes and this
  // read-only projection use _draft_material; target_fingerprint is SHA-256
  // of json_bytes(document). No inbox submission or application is involved.
  const card = await read('whiteboard.draft',{revision:primary.revision})
  const review = card?.review
  if (card?.draft_only!==true || !same(primary,review) || review.target_kind!=='native' ||
      review.run_id!=='draft-'+primary.revision || review.target_fingerprint!==sha256) fail(corrupt)
  // Only the normalized file can be hashed by this reader. Ask the Worker
  // to check the stored input bytes too; summary alone reads the saved SHA.
  if (!same(primary,await read('candidate.progress'))) fail(changed)
}

function checkedChunk(part, row, offset, result) {
  const {bytes,sha256,content_base64,next_offset} = part ?? {}
  if (!Number.isSafeInteger(bytes) || bytes<=offset || part.offset!==offset ||
      !validHash(sha256) || typeof content_base64!=='string' ||
      content_base64.length>4*Math.ceil(maxChunk/3) ||
      (result && part.role!=='calculated') || (row.sha256 && sha256!==row.sha256) ||
      (row.bytes && bytes!==row.bytes)) fail(corrupt)
  const data = Buffer.from(content_base64,'base64')
  const end = offset+data.length
  if (!data.length || data.length>maxChunk || data.toString('base64')!==content_base64 || end>bytes ||
      next_offset!==(end===bytes?null:end)) fail(corrupt)
  row.hash.update(data)
  if (next_offset===null && row.hash.digest('hex')!==sha256) fail(corrupt)
  return {offset,bytes,sha256,content_base64,next_offset,...(result?{role:'calculated'}:{})}
}

export async function primaryChunk(ref, source, offset, invoke, signal) {
  const result = source==='result'
  if ((!result && source!=='input') || !Number.isSafeInteger(offset) || offset<0)
    return {reason:'invalid_chunk_request'}
  const {session,primary} = ref ?? {}
  if (typeof session!=='string' || !session.trim() || !Number.isSafeInteger(primary?.revision) ||
      primary.revision<1 || !validHash(primary.sha)) return {reason:'primary_unavailable'}
  if (result && (typeof primary.run!=='string' || !primary.run.trim() ||
      primary.state!==undefined && primary.state!=='settled')) return {reason:'result_unavailable'}

  const pair = streams.get(ref) ?? {}
  if (offset===0) {
    const {revision,sha,run} = primary
    pair[source] = {session,revision,sha,run,next:0,hash:createHash('sha256')}
    streams.set(ref,pair)
  }
  const row = pair[source]
  if (row?.next!==offset) return {reason:'invalid_chunk_request'}
  row.next = null
  function live() {
    try {
      return !signal?.aborted && pair[source]===row && ref.current()===true &&
        ref.session===row.session && ref.primary?.revision===row.revision &&
        ref.primary.sha===row.sha && ref.primary.run===row.run
    } catch { return false }
  }
  async function read(method, args={}) {
    if (!live()) fail(changed)
    try {
      const value = await invoke(row.session,method,args,undefined,signal)
      if (!live()) fail(changed)
      return value
    } catch (error) {
      // Some Workers advertise whiteboard.bytes but unpack the older draft
      // format. An unverified reserialization of candidate.read is unsafe.
      if (method==='whiteboard.bytes' && error?.code==='invalid_request' &&
          error.details?.type==='ValueError') fail(unsupported)
      throw error
    }
  }
  try {
    if (!offset) {
      if (result) row.sha256 = await checkResult(read,row)
      else await checkHead(read,row,false)
    }
    const part = result ? await read('artifact.read',{run_id:row.run,role:'calculated',offset})
      : await read('whiteboard.bytes',{revision:row.revision,offset})
    const chunk = checkedChunk(part,row,offset,result)
    if (!result && !offset) await checkInput(read,row,chunk.sha256)
    // Verify the latest run and database at both ends. Between them a
    // lightweight summary catches edits and retries during the transfer.
    if (result && chunk.next_offset===null) {
      if (await checkResult(read,row)!==row.sha256) fail(corrupt)
    } else await checkHead(read,row,result)
    if (!live()) fail(changed)
    row.sha256 = chunk.sha256
    row.bytes = chunk.bytes
    row.next = chunk.next_offset
    return chunk
  } catch (error) {
    const code = error?.code
    if (!live() || [changed,'progress_changed','stale_revision','database_changed'].includes(code))
      return {reason:changed}
    if ([unsupported,'unsupported_method'].includes(code) || error?.message===unsupported) return {reason:unsupported}
    if ([corrupt,'checkpoint_changed'].includes(code)) return {reason:corrupt}
    return {reason:result?'result_unavailable':'primary_unavailable'}
  } finally {
    if (pair[source]===row && row.next===null) delete pair[source]
  }
}
