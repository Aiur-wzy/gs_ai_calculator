import test from 'node:test'
import assert from 'node:assert/strict'
import {PassThrough,Writable} from 'node:stream'
import {resolve} from 'node:path'
import {WorkerChannel} from '../host/worker.mjs'
import {classifyDelivery,lostReply,notedHead,operationIntent,recordOutcome,trackDelivery} from '../host/flow/operations.mjs'
import {harness,head} from './draft-harness.mjs'

const args={action:'patch',expected_revision:6,request:{operations:[]}}
const rejection={code:'invalid_request',message:'bad field',details:{writes:false},retry:'correct_request'}
const error=Error('cancelled')
const edit={name:'gs_candidate',args,attemptedEdit:true,dispatched:true}
const fact={...head,state:'check',reason:'beneficiary_sample',facts:{character:'support',hit_id:'follow',
  pointer:'/manual_template/hits/1',system:'stellar',reaction:'stellar_superconduct',factor:1,layers:0,
  explicit_pointer:'/manual_template/hits/3'}}

test('only matched protocol failures can establish a rejection on the observed channel',async()=>{
  for(const variant of ['matched','other','incompatible','ambiguous','broken','corrupt-success']){
    const stdout=new PassThrough(),done=Promise.withResolvers(),delivery={entered:false}
    const stdin=new Writable({write(bytes,_encoding,callback){
      const frame=JSON.parse(bytes.subarray(4))
      const body=Buffer.from(JSON.stringify({protocol:variant==='incompatible'?2:1,
        request_id:variant==='other'?'other':frame.request_id,ok:variant==='corrupt-success',
        ...(variant==='corrupt-success'?{data:null}:{...(variant==='ambiguous'?{data:head}:{}),
          error:variant==='broken'?{details:rejection.details}:rejection})}))
      const header=Buffer.alloc(4)
      header.writeUInt32BE(body.length)
      stdout.write(Buffer.concat([header,body]))
      callback()
    }})
    const channel=new WorkerChannel({spawn:()=>({stdin,stdout,done:done.promise,terminate(){
      done.resolve();stdout.end()
    }})},{command:process.execPath,cwd:resolve('.'),database:resolve('db'),stateDir:resolve('state')})
    await assert.rejects(channel.request('candidate.change',args,'scope','op',undefined,delivery),err=>{
      const status=classifyDelivery({...edit,error:err,delivery})
      assert.equal(status.operation.outcome,variant==='matched'?'rejected':'unknown')
      assert.equal(status.candidateEffect,variant==='matched'?'none':'unknown')
      return true
    })
    await channel.close()
  }
})

test('lost, pre-send, malformed, contradictory, acknowledged and legacy receipts stay distinct',()=>{
  const when=(delivery,extra={})=>classifyDelivery({...edit,error,delivery,...extra})
  assert.equal(when({entered:false}).operation.outcome,'not_sent')
  assert.equal(when({entered:true,rejection}).operation.outcome,'rejected')
  assert.equal(when({entered:true,receipt:head}).receiptHead.revision,7)
  assert.equal(when({entered:true,receipt:{...head,writes:false,no_op:true}}).candidateEffect,'none')
  for(const delivery of [{entered:true},{entered:true,receipt:{writes:true}},
    {entered:true,receipt:head,rejection},{entered:false,receipt:head},
    {entered:true,receipt:{...head,writes:false,edit_status:'committed'}},
    {entered:true,rejection:{...rejection,details:{writes:'false'}}}])
    assert.equal(when(delivery).candidateEffect,'unknown')
  assert.equal(when({entered:true},{error:rejection}).candidateEffect,'unknown')
  assert.equal(when({entered:true,receipt:head},{error:rejection}).candidateEffect,'unknown')
  assert.equal(when({entered:true,receipt:head},{error:undefined,result:{...head,revision:8}}).candidateEffect,'unknown')
  assert.equal(when(undefined,{error:{code:'invalid_request'}}).candidateEffect,'unknown')
  assert.equal(when(undefined,{error:rejection}).candidateEffect,'none')
  const submitted=when({entered:true,receipt:{run_id:'r',document_state:'waiting_for_user'}},
    {name:'gs_review_handoff',args:{action:'submit',run_id:'r'}})
  assert.deepEqual(submitted.operation,{kind:'handoff',outcome:'acknowledged',document_state:'waiting_for_user'})
})

test('a refused calculation is distinct from a lost submission and cannot settle an older attempt',()=>{
  const stale={...rejection,code:'stale_revision'}
  const ticket={flow:{},turn:1,version:1},runtime={}
  const ctx={ticket,runtime,name:'gs_calculate',args:{expected_revision:7,input_sha256:head.input_sha256},
    callId:'submit',dispatched:true}
  const lost=classifyDelivery({...ctx,delivery:{entered:true},error:stale})
  assert.equal(lost.operation.outcome,'unknown')
  assert.equal(lostReply(lost),undefined)
  recordOutcome(ctx,lost.operation)
  const denied=classifyDelivery({...ctx,delivery:{entered:true,rejection:stale},error:stale})
  assert.equal(denied.operation.outcome,'rejected')
  assert.match(lostReply(denied),/未新建计算/)
  assert.equal(recordOutcome(ctx,denied.operation).unconfirmed.length,1)
  const reply={run_id:'saved',input_revision:7,input_sha256:head.input_sha256,state:'queued'}
  const conflict=classifyDelivery({...ctx,delivery:{entered:true,receipt:reply,rejection:stale},error:stale})
  assert.equal(conflict.operation.outcome,'unknown')
  const accepted=classifyDelivery({...ctx,delivery:{entered:true,receipt:reply},error})
  assert.equal(accepted.operation.outcome,'acknowledged')
  assert.equal(recordOutcome(ctx,accepted.operation).unconfirmed,undefined)
})

test('same call ID can denote different intentions, methods and documents, including after overflow',()=>{
  const ticket={flow:{},turn:1,version:1},runtime={}
  const op=(outcome='unknown',callId='same',document=null,params=args,method='candidate.change')=>
    recordOutcome({...edit,ticket,runtime,document,callId,args:params,intent:operationIntent(method,params)},
      {kind:'edit',outcome},{document})
  const read=document=>recordOutcome({ticket,runtime,document},{kind:'read',outcome:'observed'},{document})
  op()
  op('unknown','same','default')
  op('unknown','same',null,{...args,expected_revision:5})
  op('unknown','same',null,args,'candidate.edit')
  op('unknown',null)
  assert.equal(read(null).omitted,1)
  assert.equal(read('default').unconfirmed.length,1)
  op('rejected')
  op('committed','other')
  op('committed',null)
  assert.equal(read(null).omitted,1)
  op('committed')
  assert.deepEqual(read(null).unconfirmed.map(x=>x.ref),[3,4,5])
  assert.deepEqual(read('default').unconfirmed.map(x=>x.ref),[2])
  for(let i=0;i<18;i++)op('unknown',i,'noisy')
  const other=read('clean')
  assert.equal(other.unconfirmed,undefined)
  assert.equal(other.older_in_task_unverified,undefined)
  assert.equal(read('default').older_in_task_unverified,true)
  assert.equal(read('default').unconfirmed,undefined)
  for(let i=0;i<18;i++)op('committed',i,'noisy')
  assert.equal(read('noisy').older_in_task_unverified,true)
  assert.equal(read('noisy').unconfirmed,undefined)
  assert.doesNotMatch(JSON.stringify(read('default')),/same|operations|candidate.change/)
})

test('late receipts cannot rewind a conflicting head or settle a different turn or runtime',()=>{
  const runtime={},ticket={flow:{},turn:1},ctx={...edit,ticket,runtime,callId:'id'}
  const commit=(revision,sha=head.input_sha256,basis='receipt')=>
    recordOutcome(ctx,{kind:'edit',outcome:'committed'},{document:null,basis,revision,input_sha256:sha})
  commit(10)
  commit(10,'b'.repeat(64))
  commit(7)
  assert.equal(notedHead(ticket,runtime,null),undefined)
  commit(10,head.input_sha256,'snapshot')
  assert.equal(notedHead(ticket,runtime,null).revision,10)
  const current={...ticket,turn:2}
  const newer={}
  const watch={...edit,ticket:current,runtime:newer,callId:'id'}
  recordOutcome(watch,{kind:'edit',outcome:'unknown'})
  const assistant={supportState:(_agent,t)=>t===current}
  for(const t of [ticket,current])trackDelivery({flags:{scope:true},runtime,delivery:{entered:true,receipt:head}},
    {...ctx,ticket:t,assistant,error,domain:{runtimeIdentity:()=>newer}})
  const cold=trackDelivery({flags:{scope:true},runtime:null,delivery:{entered:true,receipt:head,runtime}},
    {...watch,assistant,error,domain:{runtimeIdentity:()=>newer}})
  assert.equal(cold.stale,true)
  assert.equal(recordOutcome(watch,{kind:'read',outcome:'observed'},{document:null}).unconfirmed.length,1)
})

test('transparent delivery observation with scope off still preserves hints and checks after rejection',async t=>{
  for(const scope of [false,true])for(const when of ['rejected','lost','preview','not_sent']){
    const h=await harness(t,'flow','从空白做一套拉表计算。',undefined,{scope},{actions:false,sources:true,impact:false})
    const runtime={methods:['candidate.change','candidate.summary','candidate.progress','candidate.inspect'],
      features:['candidate.progress.pilot_facts.v1','candidate.inspect.evidence.v1','candidate.inspect.evidence.sources.v1']}
    h.domain.hello=async()=>runtime
    h.domain.runtimeIdentity=()=>runtime
    h.domain.diagnosticCapabilities=()=>runtime
    h.agent.status='running'
    h.handlers['candidate.change']={...head,writes:true}
    await h.call('candidate',{action:'new_plan',expected_revision:0})
    h.domain.observesDelivery=true
    let invalidated=0
    h.assistant.unconfirmed=()=>invalidated++
    h.handlers['candidate.change']=(_s,_m,_p,_id,_signal,delivery)=>{
      if(when==='preview')assert.equal(delivery,undefined)
      else {
        delivery.entered=when!=='not_sent'
        if(when==='rejected')delivery.rejection=rejection
      }
      throw when==='rejected'?Object.assign(Error('original field error'),rejection):error
    }
    const before=h.calls.length
    await assert.rejects(h.call('candidate',{...args,expected_revision:7,preview:when==='preview'}),
      when==='rejected'?/bad field/:/cancelled/)
    assert.equal(h.calls.length,before+1)
    assert.equal(invalidated,when==='lost'?1:0)
    h.handlers['candidate.progress']={...head,task_revision:0,pilot_facts:{sources:fact}}
    const progress=await h.call('candidate',{action:'progress'})
    assert.equal(!!progress.assistance?.hint,when!=='lost')
    assert.equal(!!progress.assistance?.operation?.unconfirmed,scope && when==='lost')
  }
})
