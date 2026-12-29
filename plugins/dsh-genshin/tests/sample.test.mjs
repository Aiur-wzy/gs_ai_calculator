import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {gunzipSync} from 'node:zlib'
import {createHash} from 'node:crypto'
import {selectSample, checkSample, original, sampleForDatabase} from '../client-src/sample/identity.mjs'

const read = name => readFile(new URL('../client-src/sample/'+name,import.meta.url))
// Independent release pins. A catalog edit alone cannot approve a new sample.
const approved = [
  ['db-7.2.54-r1','two-noblesse','2a05613ca485c765cc49d580e12475ddccb18e836e1bc829d025d15a7a66d7fe'],
  ['db-7.3.50-r1','two-noblesse-7.3.50','989a85d420d454cdf706207a04f763cfc89729627754c3905ea14e4b66ebb1c3'],
  ['db-7.3.52-r1','two-noblesse-7.3.52','66be162fdfc26fd6a7f089acf11ff29db74c55af17615e9f0c0f62f173fadb08'],
]

test('the running database selects the sample and an unverified database is view-only',()=>{
  for (const [database,file] of approved) {
    const pair=sampleForDatabase(database)
    assert.equal(pair.stem,file)
    const live = {state:'ready',database_version:database}
    assert.deepEqual(selectSample(live),{pair,canCalculate:true})
    for (const runtime of [null,undefined,{}, {...live,historyOnly:true},
      {...live,database:{status:'history_only'}}, {...live,state:'unavailable'},
      {...live,database_version:'db-7.3.52-r2'}, {...live,database_version:'constructor'},
      {state:'ready',worker_version:pair.producer}]) {
      assert.deepEqual(selectSample(runtime),{pair:original,canCalculate:false})
    }
  }
})

test('sealed reports match approved inputs, equipment sources and effect bindings',async()=>{
  assert.deepEqual(Object.keys(JSON.parse(await read('catalog.json'))).sort(),approved.map(([database])=>database))
  for (const [database,file,hash] of approved) {
    const pair=sampleForDatabase(database)
    const input = JSON.parse(await read(file+'.plan.json'))
    if (pair!==original) {
      const reference = await readFile(new URL('../../../tests/fixtures/dsh_plugin/'+file+'.plan.json',import.meta.url))
      assert.deepEqual(input,JSON.parse(reference))
    }
    const bytes = gunzipSync(await read(file+'.calculated.json.gz'))
    assert.equal(createHash('sha256').update(bytes).digest('hex'),hash)
    const snapshot = JSON.parse(bytes)
    checkSample(pair,input,snapshot)
    for (const [other] of approved) if (other!==database) {
      assert.throws(()=>checkSample(sampleForDatabase(other),input,snapshot))
    }
    const {plan,result} = snapshot.calculated
    assert.deepEqual({...plan,resolution:{state:'pending'},resolved_template:null},input)
    assert.equal(result.hits.length,6)
    assert.equal(result.summary.total_damage,6156)
    assert.equal(result.summary.dps,384.75)
    input.effect_bindings[0].source_refs[0].upstream_commit = 'wrong'
    assert.throws(()=>checkSample(pair,input,snapshot))
    input.effect_bindings[0].source_refs[0].upstream_commit = pair.upstream
    plan.equipment_inputs.b.data_version.upstream_commit = 'wrong'
    assert.throws(()=>checkSample(pair,input,snapshot))
  }
})
