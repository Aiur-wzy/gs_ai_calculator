// Two independent edits of the same long plan in one real frozen service.
// Compare with a read-back across a worker restart. No actual DSH profile is used.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { WorkerChannel } from '../host/worker.mjs'

const [exe, database, native, work] = process.argv.slice(2).map(x => resolve(x))
if (!work) throw Error('Pass worker, immutable DB copy, long plan and new output directory')
await mkdir(work)
const bytes = await readFile(native)
const fixture = createHash('sha256').update(bytes).digest('hex')
const launch = () => new WorkerChannel({spawn(spec) {
  const child = spawn(spec.argv[0], spec.argv.slice(1), {cwd:spec.cwd, windowsHide:true, stdio:['pipe','pipe','ignore']})
  const done = new Promise((ok, fail) => {
    child.once('error', fail)
    child.once('close', exitCode => ok({exitCode}))
  })
  return {stdin:child.stdin, stdout:child.stdout, done, terminate:()=>child.kill()}
}}, {command:exe, cwd:dirname(exe), database, stateDir:join(work, 'state'), args:['--immutable-database']})
let ch = launch()
async function bind(session_id) {
  const {scope_id} = await ch.request('domain.bind', {session_id})
  return (method, params, op) => ch.request(method, params, scope_id, op)
}
async function submit(call) {
  const {revision, input_sha256} = await call('candidate.edit', {plan:JSON.parse(bytes), expected_revision:0}, 'import')
  const {run_id} = await call('run.submit', {expected_revision:revision, input_sha256}, 'calculate')
  return {run_id}
}
async function until(call, id, allowed, goal) {
  const deadline = Date.now()+240000
  while (Date.now()<deadline) {
    const value = await call('run.get', id)
    if (value.state===goal) return value
    assert.ok(allowed.includes(value.state), 'Expected '+goal+', got '+value.state+' '+JSON.stringify(value.error))
    await sleep(150)
  }
  throw Error('Timed out waiting for '+goal)
}
const sample = async (call, id) => (await call('artifact.review', {...id, request:{view:'hits',limit:1}})).items
const report = {fixture}
try {
  report.worker = (await ch.request('runtime.hello')).worker_build_id
  const a = await bind('long-a'), b = await bind('long-b')
  const first = await submit(a)
  await until(a, first, ['queued'], 'running')
  const second = await submit(b)
  assert.notEqual(first.run_id, second.run_id)
  await assert.rejects(b('run.cancel', first, 'other'))
  assert.equal((await a('run.get',first)).state, 'running')
  report.secondBeforeCancel = (await b('run.get',second)).state
  const begin = performance.now()
  await a('run.cancel',first,'stop')
  await until(a,first,['cancelling','running'],'cancelled')
  report.cancelMs = Math.round(performance.now()-begin)
  const result = await until(b,second,['queued','running'],'settled')
  assert.ok(result.summary.total_damage>0)
  const hits = await sample(b,second)
  assert.equal(hits.length,1)
  await ch.close()
  ch = launch()
  await ch.request('runtime.hello')
  assert.equal((await (await bind('long-a'))('run.get',first)).state,'cancelled')
  const reopened = await bind('long-b')
  assert.deepEqual((await reopened('run.get',second)).summary,result.summary)
  assert.deepEqual(await sample(reopened,second),hits)
  report.summary = result.summary
  report.checked = ['running cancellation','other session denied','second settled','restart and read back']
  report.passed = true
} finally {
  await ch.close()
  await writeFile(join(work,'report.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'})
}
