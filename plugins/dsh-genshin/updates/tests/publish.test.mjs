import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { exists, publishStagedDirectory } from '../storage.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'genshin-move-'))
  t.after(() => rm(root, {recursive:true, force:true, maxRetries:3}))
  const temp = join(root, '暂存'), target = join(root, '组件')
  await mkdir(temp)
  await writeFile(join(temp,'contents'), 'verified')
  return {temp, target, controller:new AbortController()}
}
const fail = code => { throw Object.assign(new Error('private path'), {code}) }

test('transient Windows denial retries just the move of the same tree', async t => {
  const {temp, target, controller} = await fixture(t)
  const delays = []
  let attempts = 0
  await publishStagedDirectory(temp, target, controller.signal, async (from,to) => {
    if (++attempts < 4) fail(['','EPERM','EACCES','EBUSY'][attempts])
    await rename(from,to)
  }, async ms => delays.push(ms))
  assert.deepEqual(delays,[50,100,200])
  assert.equal(await readFile(join(target,'contents'),'utf8'),'verified')
  assert.equal(await exists(temp),false)
})
test('permanent denial stops within a bounded wait and other errors do not retry', async t => {
  const {temp,target,controller} = await fixture(t)
  let waited = 0
  await assert.rejects(publishStagedDirectory(temp,target,controller.signal,
    () => fail('EPERM'), async ms => { waited += ms }), {code:'component_move_denied'})
  assert.ok(waited > 0 && waited < 10000)
  await assert.rejects(publishStagedDirectory(temp,target,controller.signal,
    () => fail('ENOSPC'), () => assert.fail('unexpected retry')), {code:'ENOSPC'})
  assert.equal(await exists(target),false)
})
test('abort interrupts a denied rename without publishing', async t => {
  const {temp,target,controller} = await fixture(t)
  await assert.rejects(publishStagedDirectory(temp,target,controller.signal,
    () => { controller.abort(); fail('EBUSY') }), {name:'AbortError'})
  assert.equal(await exists(target),false)
})
test('a destination appearing during the delay is never replaced', async t => {
  const {temp,target,controller} = await fixture(t)
  let attempts=0
  await assert.rejects(publishStagedDirectory(temp,target,controller.signal,
    () => { attempts++; fail('EPERM') }, async () => mkdir(target)), {code:'component_destination_changed'})
  assert.equal(attempts,1)
  assert.equal(await exists(join(temp,'contents')),true)
})
