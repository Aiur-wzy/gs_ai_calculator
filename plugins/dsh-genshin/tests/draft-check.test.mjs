import test from 'node:test'
import assert from 'node:assert/strict'
import {attachDraftCheck} from '../host/reply-pages.mjs'
import {harness, sha, head, saved, run, summary} from './draft-harness.mjs'

test('coverage reporting stays factual through handoff without issuing new requests',async t=>{
  const h=await harness(t)
  const checkPolicy=()=>{
    const before=h.calls.length
    const text=h.policy()
    assert.match(text,/触发.*采样.*实算.*具体命中.*漏算/)
    assert.match(text,/手填.*独立.*输入一致.*无误/)
    assert.match(text,/低覆盖.*不列.*疑点.*不.*改稿/)
    assert.match(text,/用户.*覆盖.*寻优.*省略增益/)
    assert.match(text,/只问数值.*统计口径.*不复述/)
    assert.equal(h.calls.length,before)
  }
  assert.doesNotMatch(h.policy(),/低覆盖/)
  await h.submit()
  assert.doesNotMatch(h.policy(),/低覆盖/)
  await h.get()
  checkPolicy()
  const reply={view:'summary',offset:0,artifact_sha256:sha,run_observations:{
    scope:'saved_run_examples',acceptance_effect:'none'}}
  h.handlers['artifact.review']=reply
  assert.deepEqual(await h.call('review_result',{run_id:'r'}),reply)
  checkPolicy()
  h.domain.submitForReview=async()=>({run_id:'r',calculation_state:'accepted',document_state:'waiting_for_user'})
  await h.call('review_handoff',{action:'submit',run_id:'r'})
  assert.equal(h.status().task.stage,'已送审')
  checkPolicy()
  assert.doesNotMatch(h.policy(),/每次重算后/)
  assert.equal(h.reads().length,1)
  await h.turn(2,'只想了解，可以计算吗？')
  assert.doesNotMatch(h.policy(),/低覆盖/)
  h.switchTo('review')
  checkPolicy()
  assert.match(h.policy(),/只在用户要求改稿时.*自主拉表或编排拉表/)
  h.switchTo('look')
  assert.doesNotMatch(h.policy(),/低覆盖/)
  h.switchTo('off')
  assert.equal(h.policy(),'')
})

test('coverage guidance follows the primary report and clears on a real edit',async t=>{
  for(const mode of ['build','optimize']){
    const h=await harness(t,mode)
    await h.submit()
    await h.get()
    assert.match(h.policy(),/低覆盖/)
    assert.match(h.policy(),/手填.*独立.*输入一致.*无误/)
    h.handlers['candidate.change']={revision:8,input_sha256:'d'.repeat(64)}
    await h.call('candidate',{action:'patch',request:{operations:[]},expected_revision:7})
    assert.doesNotMatch(h.policy(),/低覆盖/)
    h.handlers['artifact.review']={view:'summary'}
    await h.call('review_result',{run_id:'r'})
    assert.doesNotMatch(h.policy(),/低覆盖/)
    assert.equal(h.reads().length,0)
  }
})

test('a list of action timings binds the first guided turn and checks its primary draft',async t=>{
  const request='请独立拉表。冲刺取消后重新起手。动作间隔、取消、必要的等待和接球由你确定。'
  const h=await harness(t,'guided',request)
  const state=await h.call('candidate',{action:'task'})
  assert.equal(state.task.revision,1)
  assert.ok(JSON.stringify(state.task).includes(request))
  await h.submit()
  assert.equal((await h.get()).draft_check.relation,'matched')
  assert.equal(h.status().task.stage,'已计算')
  assert.equal(h.reads().length,1)
  await h.turn(2,'取消本次拉表。')
  assert.equal((await h.get()).draft_check,undefined)
  assert.equal(h.reads().length,1)
})

test('bound primary terminal checks once, no implied review, no read on preview or trial',async t=>{
  const h=await harness(t)
  await h.submit('first')
  const get=()=>h.call('run',{action:'get',run_id:'r',document:'first',wait_ms:0})
  h.handlers['run.get']=run('r','running')
  assert.equal((await get()).draft_check,undefined)
  assert.equal(h.reads().length,0)
  h.handlers['run.get']=run('r')
  const terminal=await get()
  assert.equal(terminal.draft_check.relation,'matched')
  assert.equal(terminal.draft_check.reported_hits,0)
  assert.deepEqual(terminal.draft_check.next.args,{document:'first',run_id:'r'})
  assert.equal(h.status().task.stage,'已计算')
  assert.equal(h.status().task.check.relation,'matched')
  assert.equal(h.status().task.revision,1)
  assert.equal(h.status().task.draftRevision,7)
  assert.equal((await get()).draft_check,undefined)
  h.handlers['candidate.change']={revision:8,input_sha256:'b'.repeat(64)}
  await h.call('candidate',{action:'patch',document:'first',expected_revision:7,request:{operations:[]},preview:true})
  assert.equal(h.status().task.check.relation,'matched')
  h.handlers['candidate.change']=head
  await h.submit('comparison')
  await h.call('run',{action:'get',document:'comparison',run_id:'r',wait_ms:0})
  assert.equal(h.reads().length,1)
  assert.match(h.reads()[0][0],/^document:/)
  assert.deepEqual(h.reads()[0].slice(2,4),[{},undefined])
  h.handlers['candidate.change']={revision:8,input_sha256:'b'.repeat(64)}
  const edit=await h.call('candidate',{action:'patch',document:'first',expected_revision:7,request:{operations:[]}})
  assert.equal(edit.draft_check.relation,'changed')
  assert.equal(h.status().task.check.result_revision,7)
  await get()
  assert.equal(h.status().task.check.draft_revision,8)
  assert.equal(h.reads().length,1)
})

test('same input re-run starts at sequence one, older get cannot win',async t=>{
  const h=await harness(t)
  await h.submit()
  await h.get()
  h.handlers['run.submit']=run('new','queued')
  await h.call('calculate',saved)
  assert.equal(h.status().task.stage,'已提交计算')
  assert.equal((await h.get()).draft_check,undefined)
  h.handlers['run.get']=run('new')
  h.handlers['candidate.summary']=summary('new')
  assert.equal((await h.get('new')).draft_check.next.args.run_id,'new')
  assert.equal(h.reads().length,2)
  await h.turn(2,'继续计算')
  assert.equal((await h.get('new')).draft_check,undefined)
  assert.equal(h.status().task.check,undefined)
})

test('ordinary, ambiguous, ad hoc input, old workers and rejected jobs never auto-read',async t=>{
  const h=await harness(t,'build')
  await h.submit()
  assert.deepEqual(await h.get(),run('r'))
  h.agent.status='running'
  assert.equal(h.switchTo('guided').kind,'error')
  h.agent.status='idle'
  assert.equal(h.switchTo('guided').kind,'success')
  assert.equal(h.status().mode,'build')
  assert.equal(h.status().guided,true)
  await h.turn(2,'继续计算')
  await h.get()
  h.handlers['run.submit']=run('inline')
  await h.call('calculate',{plan:{}})
  h.handlers['run.submit']={...run('bad'),qualification:{can_accept:false}}
  await h.call('calculate',saved)
  h.handlers['run.submit']=run('old')
  h.domain.hello=async()=>({methods:[]})
  assert.equal((await h.call('calculate',saved)).draft_check.relation,'unknown')
  await h.turn(3,'只想了解，可以计算吗？')
  h.handlers['run.submit']=run('question')
  await h.call('calculate',saved)
  assert.equal(h.reads().length,0)
  h.switchTo('build')
  assert.equal(h.status().guided,false)
  assert.equal(h.status().version,2)
})

test('the receipt is not blocked by a stuck reader; later explicit evidence wins',async t=>{
  const h=await harness(t)
  const slow=Promise.withResolvers()
  h.handlers['candidate.summary']=()=>slow.promise
  await h.submit()
  const first=await h.get()
  assert.equal(first.draft_check.relation,'unknown')
  assert.equal(first.draft_check.next.args.action,'summary')
  await h.get()
  assert.equal(h.reads().length,1)
  h.handlers['candidate.summary']=summary('r')
  const result=await h.call('candidate',{action:'summary'})
  assert.equal(result.draft_check.relation,'matched')
  slow.reject(Error('late'))
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(h.status().task.check.relation,'matched')
})

test('stale summary, cancelled receipt, or a replacement connection cannot resurrect a result', async t=>{
  for(const change of ['edit','cancel','runtime','mode','turn','report']){
    const h=await harness(t)
    let identity={}
    h.domain.runtimeIdentity=()=>identity
    const start=Promise.withResolvers(),slow=Promise.withResolvers()
    h.handlers['candidate.summary']=()=>{start.resolve();return slow.promise}
    await h.submit()
    const abort=new AbortController()
    const pending=h.get('r',abort.signal)
    await start.promise
    if(change==='edit'){
      h.handlers['candidate.change']={revision:8,input_sha256:'d'.repeat(64)}
      await h.call('candidate',{action:'patch',request:{operations:[]},expected_revision:7})
    }
    if(change==='turn')await h.turn(2,'继续计算')
    if(change==='runtime')identity={}
    if(change==='cancel')abort.abort()
    if(change==='mode')h.switchTo('review')
    if(change==='report'){
      h.handlers['artifact.review']={view:'summary'}
      await h.call('review_result',{run_id:'r'})
    }
    slow.resolve(summary('r'))
    if(['cancel','mode','turn'].includes(change))await assert.rejects(pending)
    else assert.equal((await pending).draft_check?.next,undefined)
    if(change!=='report')assert.notEqual(h.status().task?.check?.relation,'matched',change)
  }
})

test('a summary cannot overrule explicit evidence that the database changed', async t=>{
  const h=await harness(t)
  await h.submit()
  await h.get()
  const progress={...head,run:{...run('r'),calculation_currency:'calculation_database_changed',can_accept:null}}
  h.handlers['candidate.progress']=progress
  const read=action=>h.call('candidate',{action})
  assert.equal((await read('progress')).draft_check.relation,'unknown')
  assert.equal((await read('summary')).draft_check.relation,'unknown')
  Object.assign(progress.run,{calculation_currency:'current',can_accept:true})
  assert.equal((await read('progress')).draft_check.relation,'matched')
  assert.equal(h.reads().length,2)
})

test('explicit rejection preserves evidence, uncertain edits withdraw it until checked',async t=>{
  const h=await harness(t)
  await h.submit()
  await h.get()
  const edit=()=>h.call('candidate',{action:'patch',request:{operations:[]},expected_revision:7})
  h.handlers['candidate.change']=()=>{throw Object.assign(Error('rejected'),{details:{writes:false}})}
  await assert.rejects(edit,/rejected/)
  assert.equal(h.status().task.check.relation,'matched')
  h.handlers['candidate.change']=()=>{throw Error('disconnected')}
  await assert.rejects(edit,/disconnected/)
  assert.equal(h.status().task.check.relation,'unknown')
  assert.equal(h.reads().length,1)
  assert.equal((await h.call('candidate',{action:'summary'})).draft_check.relation,'matched')
})

test('out-of-order submission replies do not replace a more recent accepted run',async t=>{
  const h=await harness(t)
  await h.submit()
  const older=Promise.withResolvers(),started=Promise.withResolvers()
  h.handlers['run.submit']=()=>{started.resolve();return older.promise}
  const a=h.call('calculate',saved)
  await started.promise
  h.handlers['run.submit']=run('b')
  h.handlers['candidate.summary']=summary('b')
  assert.equal((await h.call('calculate',saved)).draft_check.next.args.run_id,'b')
  older.resolve(run('a'))
  assert.equal((await a).draft_check,undefined)
  assert.equal(h.status().task.check.relation,'matched')
  assert.equal(h.reads().length,1)
})

test('adding advice respects the UTF-8 size limit and preserves the exact original payload',()=>{
  const reply={text:'试'.repeat(10920)},big={relation:'matched',next:{title:'试'.repeat(420)}}
  let skipped=false
  assert.equal(attachDraftCheck(reply,big,()=>{skipped=true}),reply)
  assert.equal(skipped,true)
  assert.deepEqual(attachDraftCheck({},big),{draft_check:{relation:'matched'}})
})
