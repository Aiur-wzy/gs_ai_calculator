import test from 'node:test'
import assert from 'node:assert/strict'
import { reviewPages } from '../host/review-pages.mjs'

const sha = 'a'.repeat(64)
const call = (requests,invoke) => reviewPages({run_id:'saved',request:{requests}},invoke)

test('single page is unchanged, batch preserves order, repeated pages and bounded rereads',async()=>{
  const calls=[]
  const invoke=async(method,params)=>{
    assert.equal(method,'artifact.review')
    assert.equal(params.run_id,'saved')
    calls.push(params)
    return {artifact_sha256:sha,content:params.request?.view==='hits'?'冰'.repeat(50000):'short'}
  }
  assert.deepEqual(await reviewPages({run_id:'saved'},invoke),{artifact_sha256:sha,content:'short'})
  const result=await call([{}, {view:'hits'}, {}, {view:'actions'}],invoke)
  assert.equal(calls.length,4)
  assert.equal(result.pages[2].same_as,0)
  assert.equal(result.pages[3].review.content,'short')
  assert.deepEqual(result.pages[1].read,calls[2])
  assert.equal(result.artifact_sha256,sha)
  assert.ok(Buffer.byteLength(JSON.stringify(result))<1500)
})

test('reject altered identity, missing digest, mixed runs and invalid batches at the right item',async()=>{
  for(const next of [{artifact_sha256:'b'.repeat(64)}, {}, {artifact_sha256:sha,run_id:'other'}]){
    let i=0
    await assert.rejects(call([{}, {view:'actions'}],async()=>i++?next:{artifact_sha256:sha}),/review_batch_changed/)
  }
  for(const requests of [[],[{},"bad"],[{requests:[]}],Array(17).fill({}),[{pointer:'x'.repeat(40000)}]]){
    await assert.rejects(call(requests,()=>assert.fail()),/review_batch_invalid/)
  }
  await assert.rejects(call([{}],async()=>{throw new Error('invalid view')}),/第 1 项.*invalid view/)
})
