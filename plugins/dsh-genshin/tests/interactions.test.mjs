import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {setImmediate as tick} from 'node:timers/promises'
import {interactions} from '../host/interactions.mjs'
import {withInteractions} from '../client-src/interactions.mjs'

const pick=JSON.stringify({method:'editor',args:[randomUUID(),JSON.stringify({op:'pick'})]})
test('only window operations; no arbitrary dispatch, extra parameters or changed requests',async t=>{
  const jobs=interactions()
  t.after(jobs.dispose)
  const id=randomUUID()
  let calls=0
  const call=packet=>jobs.submit(id,'start',packet,()=>{calls++;return {applied:true}})
  for(const [method,args] of [['constructor',[]],['editor',['x','{"op":"call"}']],['approve',['x','y']],['handleAction',['x','read',0]]])
    assert.equal(call(JSON.stringify({method,args})).state,'invalid')
  call(pick)
  call(pick)
  assert.equal(call(JSON.stringify({method:'approve',args:['x']})).state,'conflict')
  await tick()
  assert.equal(calls,1)
  assert.equal(call(pick).value.applied,true)
})
test('cancel and abandoned window stop only the outstanding choice',async t=>{
  let time=0
  const jobs=interactions({now:()=>time})
  t.after(jobs.dispose)
  for(const expire of [false,true]){
    const id=randomUUID()
    jobs.submit(id,'start',pick,async(_,args,c)=>{
      const signal=c.open()
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
      c.close()
      assert.fail('a cancelled selection cannot authorize anything')
    })
    await tick()
    assert.equal(jobs.submit(id,'read','').state,'waiting')
    assert.equal(jobs.submit(randomUUID(),'start',pick).state,'busy')
    if(expire){time+=130000;jobs.expire()}else jobs.submit(id,'cancel','')
    await tick()
    assert.equal(jobs.submit(id,'read','').value.reason,'dialog_cancelled')
    time+=130000;jobs.expire()
    assert.equal(jobs.submit(id,'read','').state,'missing')
  }
})
test('cancel racing an already confirmed write still receives the real outcome',async t=>{
  const jobs=interactions()
  t.after(jobs.dispose)
  const id=randomUUID()
  let finish
  jobs.submit(id,'start',pick,(_,args,c)=>{c.open();c.close();return new Promise(r=>finish=r)})
  await tick()
  assert.equal(jobs.submit(id,'cancel','').state,'committing')
  finish({applied:true})
  await tick()
  assert.equal(jobs.submit(id,'read','').value.applied,true)
})
test('lost start response is polled without reissuing, including across capability refresh',async()=>{
  const steps=[]
  let enabled=false
  const remote=withInteractions({
    approve:async()=>({ok:true,value:'legacy'}),
    interaction:async(id,step)=>{
      steps.push(step)
      if(step==='start')throw Error('connection lost')
      return {ok:true,value:{state:'done',value:{applied:true}}}
    }
  },()=>enabled,()=>{},async()=>{})
  assert.equal((await remote.approve('t')).value,'legacy')
  enabled=true
  assert.equal((await remote.approve('t')).value.applied,true)
  assert.deepEqual(steps,['start','read'])
})
test('known dialog outcomes have specific guidance while lost receipts require recovery',async()=>{
  for(const [state,reason] of [['busy'],['denied'],['done','dialog_cancelled'],['done','dialog_failed'],['done','operation_unconfirmed']]){
    const proxy=withInteractions({approve(){},interaction:async()=>({ok:true,value:{state,value:{reason}}})},()=>true,()=>{})
    await assert.rejects(proxy.approve('review'),e=>!!e.dialogNotice===(reason!=='operation_unconfirmed'))
  }
})
test('editor cancellation is a normal non-write; normal traffic does not take the interactive path',async()=>{
  const steps=[]
  const remote=withInteractions({
    editor:async()=>({ok:true,value:'normal'}),
    interaction:async(id,step)=>{
      steps.push(step)
      return {ok:true,value:step==='start'?{state:'waiting'}:{state:'done',value:{reason:'dialog_cancelled'}}}
    }
  },()=>true,v=>v?.stop?.(),async()=>{})
  assert.equal((await remote.editor('id','{"op":"write"}')).value,'normal')
  assert.equal((await remote.editor('id','{"op":"pick"}')).value.data.cancelled,true)
  assert.deepEqual(steps,['start','cancel'])
})
