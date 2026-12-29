import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInbox} from '../host/inbox.mjs'
import {harness,run} from './draft-harness.mjs'

// Exercise the session guard, task store, review gate and inbox together. Only
// the worker replies are fixtures. No DSH session, model or desktop is used.
test('the onboarding request starts a flow and the return prompt revises the same task',async t=>{
  const example='帮我算这四人的两轮伤害，缺少配装先问我，核对后送审。'
  const resume='读取审核意见并继续修改'
  const h=await harness(t,'flow',resume)
  h.agent.status='running'
  assert.equal(h.status().executionState,'selected_idle')
  await assert.rejects(h.submit(),/执行委托/)
  assert.equal(h.calls.length,0)
  await h.turn(2,example)
  assert.equal(h.status().executionState,'active')
  const task=()=>h.assistant.task(h.agent).task
  const original=task().id
  assert.equal(task().turns[0].text,example)

  const dir=await mkdtemp(join(tmpdir(),'gs-intake-'))
  let review
  const inbox=createInbox(dir,async(session,method,params)=>{
    assert.equal(session,h.agent.id)
    if(method==='whiteboard.apply'){
      assert.deepEqual(params.review,review)
      return {status:'applied'}
    }
    assert.equal(method,'whiteboard.review')
    assert.equal(params.run_id,review.run_id)
    return {can_apply:true,review}
  },h.assistant.syncReview)
  t.after(async()=>{await inbox.close();await rm(dir,{recursive:true,force:true})})
  h.domain.hello=async()=>({methods:['run.get','candidate.preflight','candidate.progress']})
  h.domain.reviewStatus=inbox.status
  h.domain.submitForReview=(s,id,signal,gate)=>inbox.submit(s,id,signal,undefined,gate)
  async function calculateAndSubmit(revision){
    const input_sha256=String(revision).repeat(64),run_id='run-'+revision
    const head={revision,input_sha256}
    const receipt={...run(run_id),input_revision:revision,input_sha256,
      receipt:{result_fingerprint:revision===1?'a'.repeat(64):'b'.repeat(64)}}
    review={...head,run_id,...receipt.receipt}
    const passed={status:'passed'}
    Object.assign(h.handlers,{
      'candidate.change':head,
      'candidate.preflight':{...head,preflight:{checks:{action_timing:passed,declared_energy:passed}}},
      'run.submit':{...run(run_id,'queued'),input_revision:revision,input_sha256},
      'run.get':receipt,
      'candidate.progress':{...head,run:{...receipt,can_accept:true,calculation_currency:'current'},
        input:{resonance:{check:{cryo:false,electro:false}}},execution:{hit_count:12,report_end:40}},
    })
    await h.call('candidate',revision===1?{action:'new_plan',expected_revision:0}:
      {action:'patch',expected_revision:revision-1,request:{operations:[{op:'replace',path:'/effect_bindings',value:[]}]}})
    assert.equal(h.status().flow.draftRevision,revision)
    assert.equal(h.status().flow.handoff,'not_requested')
    await h.call('calculate',{expected_revision:revision,input_sha256})
    assert.equal(h.status().flow.calculation,'running')
    await h.get(run_id)
    assert.equal(h.status().flow.calculation,'current')
    assert.equal((await h.call('review_handoff',{run_id})).document_state,'waiting_for_user')
    assert.equal(h.status().executionState,'waiting_user')
    const {items}=await inbox.list()
    assert.equal(items.length,1)
    assert.equal(items[0].revision,revision)
    return items[0].ticket
  }
  const first=await calculateAndSubmit(1)
  const feedback='请复核第二轮回能。'
  assert.equal((await inbox.returnForChanges(first,feedback)).returned,true)
  assert.equal(h.status().flow.handoff,'returned')
  await h.turn(3,'先不算，读取审核意见并继续修改。')
  await assert.rejects(h.call('candidate',{action:'patch',expected_revision:1}),/执行委托/)
  assert.equal(task().revision,1)
  await h.turn(4,resume)
  assert.equal(task().id,original)
  assert.deepEqual(task().turns.map(row=>row.text),[example,resume])
  const returned=await h.call('review_handoff',{action:'status',run_id:'run-1'})
  assert.equal(returned.feedback,feedback)
  const revised=await calculateAndSubmit(2)
  assert.notEqual(revised,first)
  assert.equal((await inbox.approve(revised,async()=>true)).applied,true)
  assert.equal(h.status().flow.handoff,'applied')
  assert.equal((await inbox.status(h.agent.id,'run-1')).document_state,'returned')
})
