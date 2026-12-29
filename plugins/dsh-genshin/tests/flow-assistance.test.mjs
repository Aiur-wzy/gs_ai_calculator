import assert from 'node:assert/strict'
import test from 'node:test'
import {harness,head,run} from './draft-harness.mjs'
import {fitAssistance,finishAssistance} from '../host/flow/assistance.mjs'
import {recordOutcome,notedHead} from '../host/flow/operations.mjs'

const flags={scope:true,evidence:true,comparison:true,reminders:true}
const task='从空白做一套拉表计算。比较换武器前后的循环和全队伤害，尽力优化。'
const fresh={action:'new_plan',expected_revision:0}
const written={...head,revision:1,writes:true}
const summary={action:'summary'}
const guide={action:'guide',request:{topic:'review'}}
const bytes=x=>Buffer.byteLength(JSON.stringify(x))
async function open(t,options=flags,mode='flow'){
  const h=await harness(t,mode,task,undefined,options)
  const hello={methods:['candidate.summary','candidate.progress','candidate.preflight','candidate.inspect','candidate.read','artifact.review','run.get'],
    features:['candidate.inspect.evidence.v1','candidate.inspect.evidence.actions.v1','candidate.inspect.evidence.damage.v1']}
  h.domain.hello=async()=>hello
  h.domain.runtimeIdentity=()=>hello
  h.domain.diagnosticCapabilities=()=>hello
  h.handlers['candidate.change']=written
  h.agent.status='running'
  return h
}
const scope={target:{document:null,basis:'request'}}
test('fit uses bytes of the final reply inclusive of punctuation and never cuts a slice',()=>{
  const base={version:1,scope}, original={raw:'冰\\猫"🧊\n'}
  const fill={evidence:{note:''}}
  fill.evidence.note='a'.repeat(3072-(bytes({...original,assistance:{...base,...fill}})-bytes(original)))
  assert.equal(bytes(fitAssistance(original,base,fill))-bytes(original),3072)
  fill.evidence.note+='b'
  assert.deepEqual(fitAssistance(original,base,fill).assistance,base)
  const read={tool:'gs_candidate',args:summary}
  const large={comparison:{read,details:'甲'.repeat(1100)}}
  assert.deepEqual(fitAssistance(original,base,large).assistance,{...base,read})
  original.padding=''
  original.padding='d'.repeat(32768-bytes({...original,assistance:base}))
  assert.equal(bytes(fitAssistance(original,base)),32768)
  original.padding+='0'
  assert.equal(fitAssistance(original,base),original)
  const owned={assistance:null}
  assert.equal(fitAssistance(owned,base,fill),owned)
  assert.equal(fitAssistance(original,{version:1}),original)
})
test('a failed optional projection or a changed runtime returns the untouched result',()=>{
  const out=Object.freeze({writes:true}), start={runtime:{},flags}
  const ctx={out,args:fresh,assistant:{supportState:()=>({})},domain:{runtimeIdentity:()=>({})}}
  assert.equal(finishAssistance(start,ctx),out)
  ctx.domain.runtimeIdentity=()=>start.runtime
  ctx.domain.diagnosticCapabilities=()=>{throw Error('optional capability unavailable')}
  assert.equal(finishAssistance(start,{...ctx,name:'gs_candidate'}),out)
})
test('off and legacy modes keep original calls, responses and system context',async t=>{
  for(const mode of ['flow','build','review']){
    const script=async options=>{
      const h=await open(t,options,mode)
      if(mode!=='review')await h.call('candidate',fresh)
      const out=await h.call('candidate',summary)
      return {out,methods:h.calls.map(x=>x.slice(0,3)),work:h.work()}
    }
    assert.deepEqual(await script({}),await script(mode==='flow'?{scope:1,evidence:'true'}:flags))
  }
})
test('scope-only exposes two distinct documents, no extra probes and no automatic focus',async t=>{
  const once=async options=>{
    const h=await open(t,options)
    const a=await h.call('candidate',fresh)
    const b=await h.call('candidate',{...fresh,document:'支线'})
    const c=await h.call('candidate',summary)
    return {a,b,c,methods:h.calls.map(x=>x.slice(0,3))}
  }
  const off=await once({}),on=await once({scope:true})
  assert.deepEqual(on.methods,off.methods)
  for(const k of ['a','b','c']){
    const {assistance,...original}=on[k]
    assert.deepEqual(original,off[k])
    assert.equal(assistance.scope.target.document,k==='b'?'支线':null)
    assert.equal(assistance.scope.primary.document,null)
    assert.equal(assistance.comparison,undefined)
    assert.equal(assistance.evidence,undefined)
  }
  assert.equal(on.a.assistance.operation.outcome,'committed')
})
test('a mismatched revision jump is not a confirmed write',async t=>{
  const h=await open(t)
  h.handlers['candidate.change']={...head,writes:true}
  const a=await h.call('candidate',fresh)
  assert.equal(a.assistance.operation.outcome,'observed')
})
test('lost write followed by a successful unrelated operation does not resolve the lost write',async t=>{
  const h=await open(t)
  h.handlers['candidate.change']=()=>{throw Error('connection gone')}
  await assert.rejects(h.call('candidate',fresh),/connection gone/)
  h.handlers['candidate.change']=written
  const b=await h.call('candidate',{...fresh,document:'支线'})
  assert.equal(b.assistance.operation.unconfirmed,undefined)
  const a=await h.call('candidate',summary)
  assert.deepEqual(a.assistance.operation.unconfirmed,[{kind:'edit',ref:1,expected_revision:0}])
  assert.ok(h.work())
  await h.turn(2,task)
  assert.equal(h.work(),'')
  assert.equal((await h.call('candidate',summary)).assistance?.operation?.unconfirmed,undefined)
  assert.equal(h.calls.filter(c=>c[1]==='candidate.change').length,2)
})
test('transport distinguishes cancellation before dispatch, lost reply and reply followed by cancellation',async t=>{
  for(const when of ['before','during','unchanged','after','cold']){
    const h=await open(t)
    h.domain.observesDelivery=true
    let count=0
    const saved=h.assistant.unconfirmed
    h.assistant.unconfirmed=(...args)=>{count++;saved(...args)}
    const runtime=h.domain.runtimeIdentity()
    if(when==='cold')h.domain.runtimeIdentity=()=>null
    h.handlers['candidate.change']=(_s,_m,_p,_c,_signal,delivery)=>{
      assert.equal(delivery.entered,false)
      delivery.entered=when!=='before'
      if(when==='cold')h.domain.runtimeIdentity=()=>runtime
      if(when==='after'||when==='cold')delivery.receipt=written
      if(when==='unchanged')delivery.receipt={...head,writes:false,no_op:true}
      throw Error('user cancelled')
    }
    await assert.rejects(h.call('candidate',fresh),/user cancelled/)
    if(when==='after'||when==='cold')assert.match(h.work(),/已收到第 1 稿/)
    if(when==='unchanged')assert.match(h.work(),/没有变化/)
    assert.equal(count,when==='before'||when==='unchanged'?0:1)
    if(when==='before')assert.match(h.work(),/在发出变更前/)
    const result=await h.call('candidate',summary)
    assert.equal(!!result.assistance.operation?.unconfirmed,when==='during')
    assert.equal(h.calls.filter(c=>c[1]==='candidate.change').length,1)
  }
})
test('a slow named-document registration cannot overwrite a later interruption on the main draft',async t=>{
  const h=await open(t)
  let resume
  const ready=new Promise(resolve=>h.domain.remember=()=>new Promise(done=>{resume=done;resolve()}))
  const first=h.call('candidate',{...summary,document:'late'})
  await ready
  h.handlers['candidate.change']=()=>{throw Error('connection lost')}
  await assert.rejects(h.call('candidate',fresh))
  const recovery=h.work()
  assert.match(recovery,/写入结果待查/)
  resume()
  await first
  assert.equal(h.work(),recovery)
})
test('read-only turns never inject a previous run into a new request',async t=>{
  const h=await open(t)
  h.plan.active=true
  h.handlers['run.get']=run('old_record')
  const out=await h.get('old_record')
  assert.equal(out.assistance,undefined)
  h.plan.active=false
  await h.turn(2,task)
  assert.equal(h.work(),'')
})
test('unknown operations are bounded, clear only on the matching receipt and cannot regress a revision',()=>{
  const ticket={flow:{},turn:1},runtime={},ctx={ticket,runtime,dispatched:true,args:{}}
  const head={document:null,revision:7,input_sha256:'d'.repeat(64),basis:'receipt'}
  const one=(callId,outcome,rev=7)=>recordOutcome({...ctx,callId},{kind:'edit',outcome},{...head,revision:rev})
  for(let i=1;i<=18;i++)one(i,'unknown')
  const view=one(99,'committed',10)
  assert.equal(view.older_in_task_unverified,true)
  assert.equal(view.omitted,13)
  assert.deepEqual(view.unconfirmed.map(x=>x.ref),[16,17,18])
  assert.deepEqual(one(17,'committed').unconfirmed.map(x=>x.ref),[15,16,18])
  assert.equal(notedHead(ticket,runtime,null).revision,10)
  assert.equal(notedHead(ticket,{},null),undefined)
})
test('a late result for a named run has its own working review link, never the main run link',async t=>{
  const h=await open(t)
  await h.call('candidate',fresh)
  await h.call('candidate',{...fresh,document:'trial'})
  h.handlers['run.get']=run('trial7')
  const output=await h.call('run',{document:'trial',action:'get',run_id:'trial7',wait_ms:0})
  const {scope,evidence}=output.assistance
  assert.equal(scope.target.document,'trial')
  assert.equal(scope.primary.document,null)
  const link=evidence.items[0].read
  assert.deepEqual(link,{tool:'gs_review_result',args:{document:'trial',run_id:'trial7'}})
  h.handlers['artifact.review']={run_id:'trial7'}
  await h.call('review_result',link.args)
  assert.equal(h.calls.at(-1)[1],'artifact.review')
  assert.equal(h.calls.at(-1)[0],h.calls.find(c=>c[1]==='run.get')[0])
})
test('capability disabled in config or absent at the worker does not advertise or send evidence',async t=>{
  for(const off of ['plugin','worker']){
    const h=await open(t,off==='worker'?flags:{})
    if(off==='worker')h.domain.runtimeIdentity().features=[]
    const info=await h.call('candidate',guide)
    assert.equal(info.evidence,undefined)
    assert.ok(!info.features.some(k=>k.startsWith('candidate.inspect.evidence.')))
    await assert.rejects(h.call('candidate',{action:'diagnostics',request:{view:'evidence',topic:'actions'}}))
    assert.equal(h.calls.length,0)
  }
})
test('reminders do not consume a choice or change a calculation state',async t=>{
  const h=await open(t,{reminders:true})
  await h.call('candidate',fresh)
  const a=await h.call('candidate',guide)
  const b=await h.call('candidate',guide)
  assert.equal(b.assistance,undefined)
  assert.deepEqual({...a.flow,next:null},{...b.flow,next:null})
  const explicit=await h.call('candidate',summary)
  assert.equal(explicit.flow.phase,b.flow.phase)
  assert.deepEqual(h.calls.map(c=>c[1]),['candidate.change','candidate.summary'])
})
test('routine lookups use short stage guidance, while the current goal remains explicitly retrievable',async t=>{
  const h=await open(t,{reminders:true})
  const guide0=await h.call('candidate',guide)
  const guide1=await h.call('candidate',guide)
  assert.notEqual(guide1.flow.next,guide0.flow.next)
  const lookup=await h.call('candidate',{action:'task'})
  assert.equal(lookup.flow.next,guide0.flow.next)
  await h.turn(2,'从空白做一套拉表计算，固定配装，改成40秒。')
  const guide2=await h.call('candidate',guide)
  assert.notEqual(guide2.flow.next,guide1.flow.next)
})

test('ordinary edits rehydrate the same task without resending generic guidance',async t=>{
  const h=await open(t,{reminders:true})
  const put=async revision=>{
    h.handlers['candidate.edit']={...written,revision,input_sha256:String(revision).repeat(64)}
    return h.call('candidate',{action:'edit',plan:{},expected_revision:revision-1})
  }
  const a=await put(1),b=await put(2)
  assert.equal(b.flow.phase,'draft')
  assert.notEqual(a.flow.next,b.flow.next)
  assert.equal(b.flow.draftRevision,2)
  assert.equal((await h.call('candidate',{action:'task'})).flow.next,a.flow.next)
  assert.equal((await put(3)).flow.next,b.flow.next)
  await h.turn(2,'继续拉表计算，改成两轮40秒，尽量优化全队伤害。')
  const next=await put(4)
  assert.notEqual(next.flow.next,b.flow.next)
  assert.equal(next.flow.draftRevision,4)
})
