import {test} from 'node:test'
import assert from 'node:assert/strict'
import {beforeResume,checkpointDrain} from '../client-src/editor-drain.mjs'

const ack=revision=>JSON.stringify({code:0,data:{revision}})
test('immediate remount waits for the exact earlier write, preserves numbers and saves the final edit once',async()=>{
  const writes=[]
  let resolve,closed=false
  const delayed=new Promise(r=>{resolve=r})
  const d=checkpointDrain('one',text=>{
    writes.push(text)
    return writes.length===1?delayed:ack(5)
  })
  const pending=d.track(17,'[3,{}]')
  d.detach(()=>{closed=true})
  const reopening=beforeResume('one')
  d.depart({base:3,inFlight:17,text:'{"x":9007199254740993}'})
  d.depart({base:3,text:'{}'})
  assert.equal(closed,false)
  resolve(ack(4))
  await pending
  assert.equal(await reopening,undefined)
  assert.equal(closed,true)
  assert.deepEqual(writes,['[3,{}]','[4,{"x":9007199254740993}]'])
})

test('a competing draft or missing acknowledgment never retries against a newer revision',async()=>{
  const calls=[]
  for (const inFlight of [null,9]){
    const d=checkpointDrain('two',text=>{calls.push(text);return '{"code":1}'})
    d.depart({base:2,inFlight,text:'{}'})
    d.detach(()=>{})
    assert.equal(await beforeResume('other'),undefined)
    assert.match(await beforeResume('two'),/未能确认保存/)
    assert.equal(await beforeResume('two'),undefined)
  }
  assert.deepEqual(calls,['[2,{}]'])
})

test('clean teardown never creates a recovery point',async()=>{
  let writes=0
  const d=checkpointDrain('three',()=>{writes++;return ack(1)})
  d.depart({base:0,text:null})
  d.detach(()=>{})
  await beforeResume('three')
  assert.equal(writes,0)
})
