import { createHash } from 'node:crypto'
import { NativePlanFile } from './plan-file.mjs'

// Worker input contract is 8 MiB. Keep individual browser RPCs smaller than
// socket message limits, including base64 and the Typert envelope.
const inputLimit = 8 * 1024 * 1024
const chunkLimit = 192 * 1024
const stagingLimit = 8 * inputLimit
const lifetime = 10 * 60 * 1000
const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/
export const uiSessionPrefix = 'genshin-desktop-calculation:'

function fail(code) { throw Object.assign(new Error(code), {code}) }
function session(ticket) {
  if (typeof ticket !== 'string' || !uuid.test(ticket)) fail('invalid_calculation_ticket')
  return uiSessionPrefix + ticket
}

function receipt(run, source_sha256) {
  // Full execution evidence stays in the checksum-verified result artifact.
  // Polling should transfer only what the working view can display or verify.
  const {run_id, state, input_sha256, calculation_status, summary, error} = run
  return {run_id, state, input_sha256, source_sha256, calculation_status, summary, error,
    artifacts:run.artifacts?.filter(item=>item.role==='calculated'),
    qualification:run.qualification && {can_accept:run.qualification.can_accept,
      issues:run.qualification.issues?.slice(0,3).map(({code,message})=>({code,message}))}}
}

export function createCalculations(invoke) {
  const uploads = new Map()
  let reserved = 0

  function release(row) {
    if (row.buffer) {
      reserved -= row.total
      row.buffer = null
    }
  }
  function forget(ticket, row) {
    clearTimeout(row.timer)
    release(row)
    uploads.delete(ticket)
  }
  function keep(ticket, row) {
    clearTimeout(row.timer)
    row.timer = setTimeout(() => forget(ticket, row), lifetime).unref()
  }
  function upload(ticket, sha256, total, offset, data) {
    session(ticket)
    if (!Number.isSafeInteger(total) || total <= 0 || total > inputLimit) fail('input_too_large')
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) ||
        !Number.isSafeInteger(offset) || offset < 0 || offset >= total ||
        typeof data !== 'string' || !data.length || data.length > 4 * Math.ceil(chunkLimit / 3)) fail('invalid_plan_chunk')
    const bytes = Buffer.from(data, 'base64')
    if (!bytes.length || bytes.length > chunkLimit || bytes.length + offset > total ||
        bytes.toString('base64') !== data) fail('invalid_plan_chunk')
    let row = uploads.get(ticket)
    if (!row) {
      if (offset !== 0) fail('upload_expired')
      if (reserved + total > stagingLimit) fail('upload_busy')
      row = {sha256, total, received:0, buffer:Buffer.allocUnsafe(total)}
      reserved += total
      uploads.set(ticket, row)
    }
    if (sha256 !== row.sha256 || total !== row.total) fail('operation_conflict')
    keep(ticket, row)
    if (row.submitted) return {received:total}
    if (offset === row.received) {
      bytes.copy(row.buffer, offset)
      row.received += bytes.length
    } else if (offset + bytes.length > row.received ||
               !row.buffer.subarray(offset, offset + bytes.length).equals(bytes)) fail('invalid_plan_chunk')
    return {received:row.received}
  }
  async function start(ticket) {
    const owner = session(ticket), row = uploads.get(ticket)
    if (!row || row.received !== row.total) fail('upload_incomplete')
    keep(ticket, row)
    if (row.submitted) return row.submitted
    let plan
    try {
      if (createHash('sha256').update(row.buffer).digest('hex') !== row.sha256) fail('input_digest_changed')
      plan = new NativePlanFile(row.buffer)
    } catch (error) {
      forget(ticket, row)
      fail(['input_digest_changed','invalid_plan_encoding','unsupported_plan_number'].includes(error.code) ? error.code : 'invalid_plan')
    }
    // The Worker journals both the operation and the input. Retrying after a
    // lost reply or a Host restart resolves the same job for this ticket.
    row.submitted = invoke(owner, 'run.submit', {plan}, ticket).then(run => {
      release(row)
      return receipt(run,row.sha256)
    }, error => {row.submitted = undefined; throw error})
    return row.submitted
  }
  async function get(ticket, runId) { return receipt(await invoke(session(ticket), 'run.get', {run_id:runId}),uploads.get(ticket)?.sha256) }
  async function cancel(ticket, runId) { return receipt(await invoke(session(ticket), 'run.cancel', {run_id:runId}, 'cancel-' + ticket)) }
  function read(ticket, runId, offset, copy) {
    if(copy)return invoke(session(ticket),'artifact.save_copy',{...copy,source:{run_id:runId,role:'calculated'}})
    if (!Number.isSafeInteger(offset) || offset < 0) fail('invalid_chunk_request')
    return invoke(session(ticket), 'artifact.read', {run_id:runId, role:'calculated', offset})
  }
  function close() { for (const [ticket, row] of uploads) forget(ticket, row) }
  return {upload, start, get, cancel, read, close}
}
