import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {gunzipSync} from 'node:zlib'
import {createHash} from 'node:crypto'
import {selectSample, checkSample, original, revised} from '../client-src/sample/identity.mjs'

const read = name => readFile(new URL('../client-src/sample/'+name,import.meta.url))

test('the running database selects the sample and an unverified database is view-only',()=>{
  for (const pair of [original,revised]) {
    const live = {state:'ready',database_version:pair.database}
    assert.deepEqual(selectSample(live),{pair,canCalculate:true})
    for (const runtime of [null,undefined,{}, {...live,historyOnly:true},
      {...live,database:{status:'history_only'}}, {...live,state:'unavailable'},
      {...live,database_version:'db-7.3.50-r2'}, {state:'ready',worker_version:'1.0.7'}]) {
      assert.deepEqual(selectSample(runtime),{pair:original,canCalculate:false})
    }
  }
})

test('the two sealed reports match independently reviewed inputs, including both equipment sources',async()=>{
  const current = await read('two-noblesse-7.3.50.plan.json')
  const reference = await readFile(new URL('../../../tests/fixtures/dsh_plugin/two-noblesse-7.3.50.plan.json',import.meta.url))
  assert.deepEqual(JSON.parse(current),JSON.parse(reference))
  for (const [pair,file,hash] of [
    [original,'two-noblesse','2a05613ca485c765cc49d580e12475ddccb18e836e1bc829d025d15a7a66d7fe'],
    [revised,'two-noblesse-7.3.50','989a85d420d454cdf706207a04f763cfc89729627754c3905ea14e4b66ebb1c3'],
  ]) {
    const input = JSON.parse(await read(file+'.plan.json'))
    const bytes = gunzipSync(await read(file+'.calculated.json.gz'))
    assert.equal(createHash('sha256').update(bytes).digest('hex'),hash)
    const snapshot = JSON.parse(bytes)
    checkSample(pair,input,snapshot)
    assert.throws(()=>checkSample(pair===original?revised:original,input,snapshot))
    const {plan,result} = snapshot.calculated
    assert.deepEqual({...plan,resolution:{state:'pending'},resolved_template:null},input)
    assert.equal(result.hits.length,6)
    assert.equal(result.summary.total_damage,6156)
    assert.equal(result.summary.dps,384.75)
    plan.equipment_inputs.b.data_version.upstream_commit = 'wrong'
    assert.throws(()=>checkSample(pair,input,snapshot))
  }
})
