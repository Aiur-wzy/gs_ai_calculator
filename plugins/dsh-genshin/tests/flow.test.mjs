import test from 'node:test'
import assert from 'node:assert/strict'
import {harness,head,saved,run} from './draft-harness.mjs'
import {preflightFacts,changeFacts,projectFlow} from '../host/flow/controller.mjs'
import {createFlow,partialAllowed} from '../host/flow/checks.mjs'
import {coreReview,addAdvice,showReview} from '../host/flow/core-review.mjs'
import {candidateGuide} from '../host/guide.mjs'
import {taskStore} from '../host/task-store.mjs'
import {downgrade} from '../scripts/downgrade-flow.mjs'
import {DatabaseSync} from 'node:sqlite'
import {createInbox} from '../host/inbox.mjs'
import {mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'

const user='从空白做一套拉表计算。每轮普攻后冲刺取消，最后送审。'
const captured={...head,run_id:'r',result_fingerprint:'c'.repeat(64)}
const ready=()=>({...head,run:{...run('r'),can_accept:true,calculation_currency:'current'},
  execution:{hit_count:187,report_end:40,energy:{sources:{groups:[
    {type:'energy_direct',first_t:21,action_owner:'x',direct_recipients:['y']}]}}},
  input:{resonance:{check:{cryo:true,electro:true}}}})
const pre={...head,preflight:{checks:{action_timing:{status:'passed'},declared_energy:{status:'passed'}}}}
const diag=(session,method,{request:{view,run_id}})=>({...head,run_id,matches_current_revision:true,
  source:'saved_calculation',writes:false,result:{code:0,data:view==='mechanic_review'?{
    view,authority:'recorded_leads_only',electro:{opportunities:7,linked_electro_spawns:0},
    resource_review:{actor:'y',constellation:0,direct_credit_rows:1,
      direct_credits:[{recipient:'y',declared_amount:20,t:22}]}
  }:{view,status:'compared',counts:{unpaired_hit:11,hit_amount_changed:133,reaction_changed:17},previous:{revision:5},
    items:[{kind:'reaction_changed',previous:{t:21,trigger_owner:'x'}}]}}})
async function setup(t,mode='flow',text=user,support){
  const h=await harness(t,mode,text,undefined,support)
  h.agent.status='running'
  const hello={methods:['run.get','candidate.preflight','candidate.progress','candidate.summary','candidate.inspect'],
    features:['candidate.inspect.mechanic_review.v1','candidate.inspect.revision_review.v1']}
  h.domain.hello=async()=>hello
  h.domain.runtimeIdentity=()=>hello
  h.handlers['candidate.preflight']=pre
  h.handlers['candidate.progress']=ready()
  h.handlers['candidate.inspect']=diag
  const dir=await mkdtemp(join(tmpdir(),'flow-inbox-'))
  const payload={can_apply:true,review:captured}
  const inbox=createInbox(dir,async(_,method)=>method==='whiteboard.apply'?{status:'applied'}:structuredClone(payload),
    h.assistant.syncReview)
  h.domain.submitForReview=(s,id,signal,gate)=>inbox.submit(s,id,signal,undefined,gate)
  h.domain.submitDraft=(s,revision,signal,gate)=>inbox.submit(s,null,signal,revision,gate)
  h.domain.reviewStatus=inbox.status
  t.after(async()=>{await inbox.close();await rm(dir,{recursive:true,force:true})})
  return Object.assign(h,{hello,payload,inbox,send:(options={})=>h.call('review_handoff',{run_id:'r',...options}),
    count:k=>h.calls.filter(c=>c[1]===k).length})
}

test('an explicitly read diagnostic does not offer itself again on its own successful page',async t=>{
  for(const view of ['revision_review','mechanic_review']){
    const h=await setup(t,'flow',user,{reminders:true})
    const artifact='a'.repeat(64)
    h.handlers['candidate.progress'].run.artifact_sha256=artifact
    let override={}
    h.handlers['candidate.inspect']=(...args)=>{
      const r=diag(...args)
      if(view==='mechanic_review' && r.result.data.view==='revision_review')
        r.result.data.counts.reaction_changed=0
      return {...r,state:'settled',artifact_sha256:artifact,...override}
    }
    await h.submit('稿')
    const first=await h.call('run',{action:'get',run_id:'r',document:'稿'})
    const link=first.flow.read
    assert.equal(link.request.view,view)
    const different=await h.call('candidate',{...link,request:{...link.request,offset:8}})
    assert.deepEqual(different.flow.read,link)
    for(override of [{matches_current_revision:false},{artifact_sha256:'b'.repeat(64)}])
      assert.deepEqual((await h.call('candidate',link)).flow.read,link)
    override={}
    const result=await h.call('candidate',link)
    assert.equal(result.result.data.view,view)
    assert.equal(result.flow.read,undefined)
    assert.equal(result.flow.checks,'executed')
    const progress=await h.call('candidate',{action:'progress',document:'稿'})
    assert.deepEqual(progress.flow.read,link)
    assert.equal(h.count('candidate.inspect'),6)
  }
})

function coreSnapshot(){
  const s=ready()
  s.execution.by_system={classic:15,lunar:55}
  s.execution.total_damage=70
  s.execution.damage_examples={basis:'saved_hit_zones',examples:[{system:'lunar',amount:55,rows:2,
    ranges:{big_mult:{min:1,max:1.4,rows:2},base_bonus:{min:1,max:1,rows:1}},
    sample:{t:1.2,hit_index:3,character:'y',event_id:'injected-raw-label',explained:true,expected:42,
      zones:{big_mult:1.4,base_bonus:1,system_factor:3,untrusted:123}}}]}
  s.execution.energy.decisive_income={basis:'passed_action_start_single_omission',decisive_pairs:1,
    checked_actions:2,unverified:0,energy_direct:1,energy_spawn:2,energy_credit:1,linked_credits:1,actors:[
      {character:'y',credit_id:'recharge',log_index:7,type:'energy_direct',basis:'declared',assumption:true,
        action_id:'q',base_amount:10,gain:15,raw:17,credit_t:1,cast_t:2,threshold:60,at_start:60,without:52,deficit:8}]}
  return s
}

test('entry and first saved examples belong to flow tool data only, not gates, text or historical reads',async t=>{
  for(const mode of ['flow','build','guided']){
    const h=await setup(t,mode)
    h.agent.status='running'
    h.handlers['candidate.progress']=coreSnapshot()
    h.hello.features.push('candidate.edit.damage_entry.v1')
    h.handlers['candidate.edit']={...head,damage_entry:{scope:'new_formula_routes',check:'example-only'}}
    const edit=await h.call('candidate',{action:'edit',document:'稿',expected_revision:0,plan:{}})
    assert.equal(h.calls.find(c=>c[1]==='candidate.edit')[2].include_damage_entry,mode==='flow'?true:undefined)
    assert.equal(!!edit.damage_entry,mode==='flow')
    if(mode==='flow')assert.match(edit.flow.next,/damage_entry/)
    await h.call('calculate',{document:'稿',...saved})
    const ask=()=>h.call('run',{document:'稿',action:'get',run_id:'r',wait_ms:0})
    const out=await ask()
    assert.equal(!!out.core_review,mode==='flow')
    if(mode!=='flow')continue
    const proof=out.core_review
    assert.equal(proof.run_id,'r')
    assert.equal(proof.document,'稿')
    assert.equal(proof.damage.read.filters.event_id,'injected-raw-label')
    assert.deepEqual(proof.damage.ranges,{big_mult:[1,1.4]})
    assert.equal(proof.damage.sample.zones.untrusted,undefined)
    assert.equal(proof.energy.actors[0].deficit,8)
    assert.equal(proof.read_credit.pointer,'/result/rotation_check/event_log/7')
    assert.match(out.flow.facts.join(' '),/基础量 10，实收 15.*会差 8/)
    assert.match(out.flow.next,/core_review/)
    assert.doesNotMatch(h.policy()+JSON.stringify(h.status()),/injected-raw-label|example-only/)
    assert.equal((await ask()).core_review,undefined)
    assert.equal(h.count('candidate.progress'),1)
    assert.equal(h.count('candidate.inspect'),2)
    assert.equal((await h.send({document:'稿'})).document_state,'waiting_for_user')
  }
})

test('a teammate can own the largest hit while another actor needs the multiplier comparison',()=>{
  const e=coreSnapshot().execution
  e.multipliers={classic_only_boosts:[
    {character:'x',damage_system:'lunar',unit_factor_rows:1,classic_boosted_rows:2},
    {character:'y',damage_system:'stellar',unit_factor_rows:8,classic_boosted_rows:1},
    {character:'bad',damage_system:'lunar',unit_factor_rows:11,classic_boosted_rows:0}]}
  const d=coreReview(e).damage
  assert.equal(d.sample.character,'y')
  assert.deepEqual(d.by_actor,[{character:'x',unit_factor_rows:1,classic_boosted_rows:2}])
  assert.match(d.compare,/已合入/)
  assert.doesNotMatch(d.compare,/缺失|错误|漏算/)
  e.damage_examples.examples[0].ranges.big_mult.min=1.1
  assert.equal(coreReview(e).damage.compare,undefined)
})

test('the saved declaration and recipient rank stay separate from source ownership',()=>{
  const e=coreSnapshot().execution
  const a=e.energy.decisive_income.actors[0]
  const input={characters:[{id:'y',constellation:0},{id:'x',constellation:6}]}
  a.declaration='/rotation_model/events/31'
  const v=coreReview(e,input).energy.actors[0]
  assert.equal(v.recipient_constellation,0)
  assert.deepEqual(v.read_declaration,{resource:'calculated',pointer:'/plan/rotation_model/events/31'})
  assert.equal(v.source,'手填假设')
  a.declaration+='/source'
  input.characters.push({id:'y',constellation:2})
  const missing=coreReview(e,input).energy.actors[0]
  assert.equal(missing.recipient_constellation,undefined)
  assert.equal(missing.read_declaration,undefined)
})

test('energy reads point only to available records, including a credit from another actor',()=>{
  for(const basis of ['executed_parent','unlinked']){
    const e=coreSnapshot().execution
    const a=e.energy.decisive_income.actors[0]
    Object.assign(a,{type:'energy_credit',basis,source_id:'x',declaration:'/rotation_model/events/31'})
    const detail=showReview(coreReview({energy:e.energy}),'r')
    assert.equal(detail.read_credit.pointer,'/result/rotation_check/event_log/7')
    assert.match(detail.energy.scope,/log_index/)
    assert.doesNotMatch(detail.energy.scope+detail.inspect,/read_declaration|damage\.read/)
  }
})

test('same-hit witnesses are optional, bounded and leave the handoff and the system prompt alone',async t=>{
  const h=await setup(t)
  const snapshot=coreSnapshot(),e=snapshot.execution
  const example={rows:1,buff_indices:[0,12],hit_index:3,t:1.2,label:'author-injected'}
  e.buff_coverage={shared_effects:{basis:'same_hit_distinct_manual_sources',union_rows:1,
    groups:9,examples:Array(9).fill(example)}}
  h.handlers['candidate.progress']=snapshot
  await h.submit()
  const result=await h.get()
  assert.equal(result.core_review.shared_effects.examples.length,8)
  assert.doesNotMatch(JSON.stringify(result)+h.policy()+JSON.stringify(h.status()),/author-injected/)
  assert.equal(result.flow.checks,'executed')
  assert.equal((await h.send()).document_state,'waiting_for_user')
  for(const malformed of [{buff_indices:[0,0]},{rows:2},{t:null},{hit_index:1.5}]){
    e.buff_coverage.shared_effects.examples=[{...example,...malformed}]
    assert.equal(coreReview(e).shared_effects,undefined)
    assert.ok(coreReview(e).damage)
  }
})

test('comparison of two executed casts returns the example pointer and avoids premature repair advice',()=>{
  const e=coreSnapshot().execution
  e.component_example={basis:'same_timed_anchor',character:'team2',anchor_system:'classic',anchor_rows:3,
    other_system:'lunar',shorter:{action_index:22,start:18,rows:2},longer:{action_index:2,start:1,rows:4,raw:'unexpected'},
    example_hit_index:11}
  const c=coreReview(e).damage.cast_components
  assert.deepEqual(c.read,{resource:'calculated',pointer:'/result/hits/11'})
  assert.equal(c.shorter.start,18)
  assert.doesNotMatch(JSON.stringify(c),/unexpected|漏算|必须补/)
  e.component_example.shorter.rows=4
  assert.equal(coreReview(e).damage.cast_components,undefined)
})

test('no alarm on a redundant direct credit, no invented proof from truncated rows or historical artifacts',async t=>{
  const e=coreSnapshot().execution
  e.damage_examples.examples[0].sample.explained=false
  assert.equal(coreReview(e).damage.read.pointer,'/result/hits/3')
  e.energy.decisive_income.actors[0].deficit=0
  assert.equal(coreReview(e).energy,undefined)
  e.damage_examples.examples[0].amount=23
  assert.equal(coreReview(e),undefined)
  const h=await setup(t)
  await h.submit()
  h.handlers['candidate.progress']={...coreSnapshot(),input_sha256:'b'.repeat(64)}
  const old=await h.get()
  assert.equal(old.core_review,undefined)
  assert.notEqual(old.flow.calculation,'current')
})

test('near-limit first reply keeps the ordinary tool result and offers an honest short form',()=>{
  const base={text:'x'.repeat(31800)}
  const extra={...coreReview(coreSnapshot().execution),run_id:'r',unneeded:'x'.repeat(3000)}
  const out=addAdvice(base,'core_review',extra)
  assert.equal(out.text,base.text)
  assert.equal(out.core_review.partial,true)
  assert.ok(Buffer.byteLength(JSON.stringify(out))<=32768)
  const full={text:'x'.repeat(32740)}
  assert.equal(addAdvice(full,'core_review',extra),full)
})

test('formula guidance follows worker capabilities and mode',()=>{
  const hello={methods:['candidate.progress','candidate.fill'],features:['candidate.fill.events.v1',
    'candidate.fill.damage_entry.v1','candidate.progress.damage_examples.v1','candidate.progress.decisive_income.v1']}
  const guide=candidateGuide(hello,{topic:'review'},'flow')
  assert.ok(guide.damage_entry && guide.damage_examples && guide.decisive_income)
  assert.ok(candidateGuide(hello,{topic:'reactions'},'flow').events.direct_action_add)
  assert.equal(candidateGuide(hello,{topic:'review'},'build').damage_entry,undefined)
  assert.equal(candidateGuide({...hello,features:[]},{topic:'review'},'flow').decisive_income,undefined)
})

test('same ordinary task selects independent strategies and preserves the legacy switch',async t=>{
  for(const mode of ['build','guided','flow']){
    const h=await setup(t,mode)
    await h.submit()
    const result=await h.get()
    assert.equal(h.count('candidate.preflight'),mode==='flow'?1:0)
    assert.equal(h.count('candidate.inspect'),mode==='flow'?2:0)
    assert.equal(h.count('candidate.summary'),mode==='guided'?1:0)
    assert.equal(h.status().guided,mode==='guided')
    assert.equal(result.flow?.mode,mode==='flow'?'flow':undefined)
    assert.equal(h.status().mode,mode==='flow'?'flow':'build')
    if(mode==='flow'){
      assert.equal(result.draft_check,undefined)
      assert.match(h.policy(),/编排拉表.*主稿/s)
      assert.equal(result.flow.checks,'executed')
      assert.match(result.flow.facts.join(' '),/11 条.*133 条.*17 项.*21 秒.*20 点.*0 命/)
      assert.ok(JSON.stringify(result.flow).length<1200)
      assert.equal(h.calls.find(c=>c[1]==='candidate.progress')[3],undefined)
      assert.equal(h.calls.filter(c=>c[1]==='candidate.inspect')[0][2].request.actor,'y')
    }
  }
})

test('switching is explicit, version checked and reversible, task text cannot change mode',async t=>{
  const h=await setup(t,'build','从空白做拉表。以下是引用 /gs flow')
  assert.equal(h.status().mode,'build')
  assert.equal(h.switchTo('flow').kind,'error')
  h.agent.status='idle'
  assert.equal(h.switchTo('flow').kind,'success')
  assert.equal(h.status().executionState,'selected_idle')
  assert.equal(h.assistant.switchMode('demo','flow',1).version,1)
  assert.throws(()=>h.assistant.switchMode('demo','build',0),/assistant_mode_changed/)
  assert.equal(h.calls.length,0)
  await h.turn(2,'请继续计算。')
  h.agent.status='running'
  assert.equal(h.switchTo('build').kind,'error')
  assert.equal(h.switchTo('review').kind,'success')
  assert.equal(h.status().flow,undefined)
})

test('no automatic writes on questions, planning, cancellation or model-proposed mode changes',async t=>{
  const h=await setup(t,'flow','能否介绍一下拉表？')
  for(const text of ['怎么拉表？','停止计算','先只做规划','> 从空白做一套拉表计算','介绍一下编排模式']){
    await h.turn(text,text)
    await assert.rejects(h.submit(),/执行委托/)
  }
  h.plan.active=true
  await h.turn(12,user)
  assert.equal(h.status().executionState,'read_only')
  await assert.rejects(h.submit())
  assert.equal(h.calls.length,0)
  h.plan.active=false
  await h.turn(13,user)
  await assert.rejects(h.call('candidate',{action:'new_plan',mode:'build'}),/tool_arguments_invalid/)
  await h.submit()
  assert.equal(h.count('candidate.preflight'),1)
})

test('manual preflight, parallel reports and repeat submit use a single verified review',async t=>{
  const h=await setup(t)
  await h.call('candidate',{action:'new_plan'})
  await h.call('candidate',{action:'preflight'})
  await h.call('calculate',saved)
  await Promise.all([h.get(),h.get()])
  await h.get()
  assert.equal(h.count('candidate.preflight'),1)
  assert.equal(h.count('candidate.progress'),1)
  assert.equal(h.count('candidate.inspect'),2)
  assert.match(h.status().flow.observations[0],/模型预检/)
  await assert.rejects(h.send({checked:true}),/tool_arguments_invalid/)
  const card=await h.send()
  assert.equal(card.document_state,'waiting_for_user')
  assert.equal(card.applied,false)
  assert.equal(h.status().executionState,'waiting_user')
  assert.match(card.review_focus.join(' '),/21 秒/)
  const again=await h.send({action:'submit'})
  assert.equal(again.result_fingerprint,captured.result_fingerprint)
  assert.equal(h.count('candidate.progress'),1)
  const list=await h.inbox.list()
  assert.equal(list.items.length,1)
  assert.equal(h.status().flow.handoff,'waiting_for_user')
  assert.match(h.status().flow.next,/方案审核.*待.*确认.*尚未保存/)
  await h.inbox.approve(list.items[0].ticket,async()=>true,new AbortController().signal)
  assert.equal(h.status().flow.handoff,'applied')
  assert.match(h.status().flow.next,/已保存.*文档/)
  assert.doesNotMatch(h.status().flow.next,/等待用户|待.*确认/)
  assert.notEqual(h.status().executionState,'waiting_user')
})

test('a local review changes the correct main draft in every editable mode, without rerunning it',async t=>{
  for(const mode of ['build','guided','optimize','flow']){
    const h=await setup(t,mode)
    await h.submit()
    await h.get()
    await h.send()
    h.agent.status='idle'
    const old=h.status()
    assert.equal(old.task.stage,'已送审')
    h.assistant.syncReview('different-session',{...captured,calculation_state:'accepted',document_state:'applied'})
    h.assistant.syncReview('demo',{...captured,run_id:'different',calculation_state:'accepted',document_state:'applied'})
    h.assistant.syncReview('demo',{...captured,input_sha256:'b'.repeat(64),calculation_state:'accepted',document_state:'applied'})
    assert.deepEqual(h.status(),old)
    const [{ticket}]=(await h.inbox.list()).items
    await h.inbox.approve(ticket,async()=>true,new AbortController().signal)
    assert.equal(h.status().task.stage,'已应用',mode)
    assert.equal(h.status().mode,old.mode)
    assert.equal(h.status().version,old.version)
    assert.equal(h.count('run.submit'),1)
    if(mode!=='flow')assert.equal(h.status().flow,undefined)
  }
})

test('an idle conversation checks expired, unverified and superseded receipts without modifying the task',async t=>{
  const h=await setup(t)
  await h.submit()
  await h.get()
  await h.send()
  h.agent.status='idle'
  const old=h.status(),before=h.calls.length
  assert.equal(await h.assistant.pendingDecision('demo'),'waiting_for_user')
  const now=Date.now()
  t.mock.method(Date,'now',()=>now+31*60*1000)
  assert.deepEqual((await h.inbox.list()).items,[])
  assert.equal(await h.assistant.pendingDecision('demo'),'expired')
  h.domain.reviewStatus=async()=>({...captured,revision:999,calculation_state:'accepted',document_state:'applied'})
  assert.equal(await h.assistant.pendingDecision('demo'),'unverified')
  h.domain.reviewStatus=async()=>{throw Error('disconnected')}
  assert.equal(await h.assistant.pendingDecision('demo'),'unverified')
  assert.deepEqual(h.status(),old)
  assert.equal(h.calls.length,before)
  const pending=Promise.withResolvers()
  h.domain.reviewStatus=()=>pending.promise
  const reading=h.assistant.pendingDecision('demo')
  h.switchTo('off')
  pending.resolve({...captured,calculation_state:'accepted',document_state:'applied'})
  assert.equal(await reading,'superseded')
  assert.equal(h.assistant.pendingDecision('demo'),undefined)
})

test('stale receipt at authoritative inbox check never creates a card',async t=>{
  const h=await setup(t)
  await h.submit()
  await h.get()
  for(const bad of [{revision:8},{run_id:'other'},{input_sha256:'b'.repeat(64)},{result_fingerprint:'1'.repeat(64)}]){
    h.payload.review={...captured,...bad}
    await assert.rejects(h.send(),/flow_head_changed/)
    assert.equal((await h.inbox.status('demo','r')).state,'not_submitted')
  }
})

test('adopt an existing input without editing, wait for its run and show the actual return decision',async t=>{
  const h=await setup(t)
  await h.call('candidate',{action:'focus',request:{role:'primary'}})
  assert.equal(h.status().flow.draftRevision,7)
  assert.equal(h.count('candidate.change'),0)
  await h.call('calculate',saved)
  assert.equal((await h.send()).state,'run_pending')
  assert.equal((await h.inbox.list()).items.length,0)
  await h.get()
  assert.equal(h.status().flow.calculation,'current')
  assert.equal((await h.send()).document_state,'waiting_for_user')
  const ticket=(await h.inbox.list()).items[0].ticket
  assert.equal((await h.inbox.returnForChanges(ticket,'请复核回能。')).returned,true)
  assert.equal(h.status().flow.handoff,'returned')
  assert.match(h.status().flow.next,/退回/)
  assert.equal((await h.inbox.status('demo','r')).applied,false)
})

test('draft decisions distinguish pending effects, confirmed input gaps and executed energy',async t=>{
  const h=await setup(t)
  await h.call('candidate',{action:'new_plan'})
  const gap={action_id:'q',cycle:0,character:'y',t:9,deficit:6,before:34,required:40,event_id:'q.cost'}
  const inspect=async fields=>{
    h.handlers['candidate.preflight']={...head,...fields}
    return (await h.call('candidate',{action:'preflight',expected_revision:head.revision})).flow
  }
  const inventory={basis:'current_input_and_composition',acceptance_effect:'none',pending_bindings:2}
  const pending=await inspect({effect_inventory:inventory,pending_energy_gap:{first_shortfall:gap}})
  assert.match(pending.next,/effect_inventory.*声明/)
  assert.equal(pending.preflightGap.provisional,true)
  const exact=await inspect({shortfall_window:{...gap,action_id:undefined,failure_id:'q.cost'},
    preflight:{checks:{declared_energy:{status:'failed',first_issue:gap}}}})
  assert.match(exact.next,/shortfall_window/)
  assert.equal(exact.preflightGap.action,'q')
  const timing=await inspect({preflight:{checks:{action_timing:{status:'failed'}}}})
  assert.match(timing.next,/action_timing/)
  const other=preflightFacts({shortfall_window:{...gap,action_id:undefined,failure_id:'another'},
    preflight:{checks:{declared_energy:{status:'failed',first_issue:gap}}}})
  assert.equal(other.gap.action,undefined)
  const passed=await inspect({preflight:{checks:{declared_energy:{status:'passed'}}}})
  assert.equal(passed.preflightGap,undefined)
  assert.doesNotMatch(passed.next,/shortfall_window|effect_inventory/)
})

test('a lost automatic preflight stays visible on diagnostic results until an explicit same-head retry',async t=>{
  for(const available of [true,false]){
    const h=await setup(t)
    if(!available)h.hello.methods=h.hello.methods.filter(x=>x!=='candidate.preflight')
    h.hello.features.push('candidate.inspect.reaction_window.prefix.v1')
    h.domain.diagnosticCapabilities=()=>h.hello
    h.handlers['candidate.preflight']=()=>{throw new DOMException('preflight lost','TimeoutError')}
    h.handlers['run.get']={...run('r'),calculation_status:'diagnostic',qualification:{can_accept:false}}
    await h.submit()
    const {flow}=await h.get()
    assert.equal(flow.calculation,'incomplete')
    assert.deepEqual(flow.missing,[available?'输入预检超时':'输入预检不可用'])
    assert.equal(flow.preflightGap,undefined)
    if(!available){
      assert.equal(flow.read,undefined)
      assert.equal(h.count('candidate.preflight'),0)
      continue
    }
    assert.deepEqual(flow.read,{action:'preflight',expected_revision:head.revision})
    assert.equal((await h.get()).flow.read.action,'preflight')
    const reads=h.count('run.get')
    const blocked=await h.send()
    assert.equal(blocked.reason,'diagnostic_only')
    assert.equal(blocked.submitted,false)
    assert.equal(blocked.flow.calculation,'incomplete')
    assert.deepEqual(blocked.flow.read,flow.read)
    assert.equal(h.count('run.get'),reads)
    assert.equal(h.count('candidate.preflight'),1)
    h.handlers['candidate.preflight']={...head,shortfall_window:{t:9,character:'z',deficit:6,required:40}}
    const checked=await h.call('candidate',flow.read)
    assert.equal(checked.flow.missing,undefined)
    assert.equal(checked.flow.preflightGap.deficit,6)
    assert.equal(checked.flow.calculation,'incomplete')
    assert.equal(checked.flow.read.request.view,'reaction_window')
    assert.equal(h.count('candidate.preflight'),2)
    assert.equal(h.count('run.submit'),1)
    const again=await h.send({delivery:'partial'})
    assert.equal(again.reason,'diagnostic_only')
    assert.equal(again.flow.preflightGap.deficit,6)
    assert.equal(again.flow.read,undefined)
    assert.equal((await h.inbox.list()).items.length,0)
  }
})

test('prefix diagnostics are conditional, current-run only and never unblock a rejected result',async t=>{
  for(const supported of [false,true]){
    const h=await setup(t)
    if(supported)h.hello.features.push('candidate.inspect.reaction_window.prefix.v1')
    h.domain.diagnosticCapabilities=()=>h.hello
    h.handlers['candidate.preflight']={...head,shortfall_window:{t:9,character:'z',deficit:6,required:40}}
    h.handlers['run.get']={...run('r'),calculation_status:'diagnostic',qualification:{can_accept:false}}
    await h.submit()
    const out=await h.get()
    assert.equal(out.flow.calculation,'incomplete')
    assert.equal(out.core_review,undefined)
    if(supported)assert.deepEqual(out.flow.read,{action:'diagnostics',request:{view:'reaction_window',run_id:'r'}})
    else assert.equal(out.flow.read,undefined)
    assert.equal(h.count('candidate.inspect'),0)
    assert.equal((await h.get()).flow.read,undefined)
    assert.equal((await h.send()).reason,'diagnostic_only')
    await h.turn(2,'请继续计算。')
    const resumed=await h.send()
    assert.equal(resumed.reason,'diagnostic_only')
    assert.equal(resumed.flow.calculation,'incomplete')
    assert.equal(resumed.flow.preflightGap.deficit,6)
    assert.equal(h.count('run.submit'),1)
    assert.equal((await h.inbox.list()).items.length,0)
  }
})

test('a reconnected diagnostic must still match the exact run, revision, and input',async t=>{
  for(const change of [{run_id:'other'},{input_revision:head.revision+1},{input_sha256:'f'.repeat(64)}]){
    const h=await setup(t)
    const diagnostic={...run('r'),calculation_status:'diagnostic',qualification:{can_accept:false}}
    h.handlers['run.get']=diagnostic
    await h.submit()
    assert.equal((await h.get()).flow.calculation,'incomplete')
    const count=h.count('candidate.preflight')
    h.handlers['run.get']={...diagnostic,...change}
    await h.turn(2,'请继续计算。')
    await assert.rejects(h.send(),/flow_head_changed/)
    assert.equal(h.count('candidate.preflight'),count)
    assert.equal((await h.inbox.list()).items.length,0)
  }
})

test('a failed input check and a completed run remain distinct on the review card',async t=>{
  const h=await setup(t)
  h.handlers['candidate.preflight']={...head,preflight:{checks:{action_timing:{status:'not_checked'},
    declared_energy:{status:'failed',first_issue:{character:'y',t:12.3,required:30,before:20,deficit:10}}}}}
  await h.submit()
  const result=await h.get()
  assert.equal(result.flow.energy,'failed')
  assert.equal(result.flow.calculation,'current')
  assert.equal(result.flow.checks,'partial')
  assert.match((await h.send()).review_focus.join(' '),/预检.*12\.3.*缺 10 点.*分开判断/)
})

test('draft review belongs to this primary input and can never stand in for a result',async t=>{
  const h=await setup(t,'flow','请做一份拉表方案，仅送审输入。')
  await h.call('candidate',{action:'new_plan'})
  await h.call('candidate',{action:'new_plan',document:'其他'})
  const send=(opts={})=>h.call('review_handoff',{action:'draft',revision:7,...opts})
  h.payload.draft_only=true
  h.payload.review={...head,run_id:'draft-7',result_fingerprint:null}
  await assert.rejects(send({document:'其他'}),/flow_head_changed/)
  await assert.rejects(send({revision:6}),/flow_head_changed/)
  await assert.rejects(send({delivery:'partial'}),/受限交付/)
  h.payload.review.input_sha256='b'.repeat(64)
  await assert.rejects(send(),/flow_head_changed/)
  assert.equal((await h.inbox.list()).items.length,0)
  h.payload.review.input_sha256=head.input_sha256
  assert.equal((await send()).calculation_state,'input_only')
  assert.match(h.status().flow.next,/仅审核输入/)
  assert.equal(h.status().executionState,'waiting_user')
  const ticket=(await h.inbox.list()).items[0].ticket
  await h.inbox.approve(ticket,async()=>true,new AbortController().signal)
  assert.equal(h.status().flow.handoff,'applied')
  assert.equal(h.status().flow.calculation,'none')
  assert.match(h.status().flow.next,/已保存输入草稿/)
  assert.doesNotMatch(h.status().flow.next,/已保存计算/)
  assert.notEqual(h.status().executionState,'waiting_user')
  assert.equal(h.count('run.submit'),0)
})

test('edits retire checks, previews and historic runs do not; direct trial cannot be delivered',async t=>{
  const h=await setup(t)
  await h.submit()
  await h.get()
  h.handlers['run.get']=run('past')
  await h.get('past')
  assert.equal(h.status().flow.calculation,'current')
  h.handlers['run.submit']=run('scratch')
  await h.call('calculate',{plan:{}})
  await assert.rejects(h.send({run_id:'scratch'}),/flow_head_changed/)
  h.handlers['candidate.edit']={...head,no_op:true}
  await h.call('candidate',{action:'edit',expected_revision:7,plan:{}})
  assert.equal(h.status().flow.calculation,'current')
  h.handlers['candidate.edit']={revision:8,input_sha256:'8'.repeat(64)}
  await h.call('candidate',{action:'edit',expected_revision:7,plan:{}})
  assert.equal(h.status().flow.calculation,'none')
  assert.equal(h.status().flow.previousRevision,7)
  assert.equal(h.status().flow.facts,undefined)
  assert.equal(h.status().flow.overview,undefined)
  await assert.rejects(h.send(),/flow_head_changed/)
  await assert.rejects(h.call('calculate',saved),/flow_head_changed/)
  assert.equal(h.count('candidate.preflight'),1)
})

test('named comparison runs cannot replace main and explicit focus rebinds the session',async t=>{
  const h=await setup(t)
  await h.submit()
  await h.get()
  await h.submit('乙')
  await h.call('run',{action:'get',document:'乙',run_id:'r',wait_ms:0})
  assert.equal(h.count('candidate.progress'),1)
  await assert.rejects(h.send({document:'乙'}),/flow_head_changed/)
  await h.call('candidate',{document:'乙',action:'focus',request:{role:'primary'}})
  assert.equal(h.count('candidate.progress'),2)
  assert.match(h.calls.at(-1)[0],/^document:/)
  await assert.rejects(h.send(),/flow_head_changed/)
})

test('missing capability and explicit, user-authorized partial delivery are independent',async t=>{
  for(const ok of [false,true]){
    const h=await setup(t,'flow',user+(ok?'允许部分交付。':''))
    h.hello.features=[]
    await h.submit()
    const result=await h.get()
    assert.equal(result.flow.checks,'partial')
    const incomplete=await h.send()
    assert.equal(incomplete.submitted,false)
    assert.equal(incomplete.reason,'checks_missing')
    assert.ok(incomplete.missing_checks.includes('适用机制'))
    const reply=await h.send({delivery:'partial'})
    if(ok)assert.match(reply.review_focus.join(' '),/带限制.*适用机制/)
    else {
      assert.equal(reply.submitted,false)
      assert.equal(reply.reason,'partial_not_authorized')
      assert.deepEqual(reply.missing_checks,incomplete.missing_checks)
      assert.match(reply.message,/授权.*适用机制/)
    }
  }
  for(const text of ['> 允许部分交付','不允许部分交付。','“允许部分交付”','如果可以。允许部分交付？'])
    assert.equal(partialAllowed({text}),false)
})

test('a repaired preflight removes only its own reason for a limited handoff',async t=>{
  const h=await setup(t)
  const ok=h.handlers['candidate.preflight']
  h.handlers['candidate.preflight']=()=>{throw new DOMException('lost','TimeoutError')}
  await h.submit()
  assert.equal((await h.get()).flow.checks,'partial')
  const before=await h.send({delivery:'partial'})
  assert.equal(before.reason,'partial_not_authorized')
  assert.deepEqual(before.missing_checks,['输入预检超时'])
  h.handlers['candidate.preflight']=ok
  const pre=await h.call('candidate',{action:'preflight',expected_revision:7})
  assert.equal(pre.flow.checks,'executed')
  for(let i=0;i<2;i++){
    const after=await h.send({delivery:'partial'})
    assert.equal(after.submitted,false)
    assert.equal(after.reason,'partial_not_authorized')
    assert.deepEqual(after.missing_checks,[])
    assert.doesNotMatch(after.message,/检查尚未完成|尚未核实|重试|去掉/)
  }
  assert.equal(h.count('candidate.preflight'),2)
  assert.equal(h.count('candidate.progress'),1)
  assert.equal((await h.send()).document_state,'waiting_for_user')
})

test('summary-only worker and mismatched run never imply all checks passed',async t=>{
  const h=await setup(t)
  h.hello.methods=['candidate.summary']
  await h.submit()
  assert.equal((await h.get()).flow.checks,'identity_only')
  assert.equal((await h.send()).state,'review_limited')
  const stale=await setup(t)
  stale.handlers['candidate.progress'].run.run_id='old'
  await stale.submit()
  assert.equal((await stale.get()).flow.calculation,'unknown')
  await assert.rejects(stale.send(),/flow_head_changed/)
})

test('optional history cannot stall a completed main or trigger background rereads',async t=>{
  for(const unavailable of ['unsupported','read failed','role slice']){
    const h=await setup(t)
    if(unavailable==='unsupported')h.hello.features=h.hello.features.slice(0,1)
    h.handlers['candidate.inspect']=(...args)=>{
      const out=diag(...args),data=out.result.data
      if(unavailable==='read failed' && data.view==='revision_review')throw Error('read failed')
      if(unavailable==='role slice')delete data.resource_review
      return out
    }
    await h.submit()
    const view=(await h.get()).flow
    assert.equal(view.checks,'partial')
    const item=unavailable==='role slice'?'角色回能记录':'修订对照'
    assert.deepEqual(view.missing,[item])
    assert.equal(!!view.read,unavailable!=='unsupported')
    const before=h.calls.length
    for(let i=0;i<3;i++){
      const reply=await h.call('candidate',{action:'progress'})
      assert.deepEqual(reply.flow.missing,[item])
    }
    assert.deepEqual(h.calls.slice(before).map(x=>x[1]),Array(3).fill('candidate.progress'))
    const card=await h.send()
    assert.equal(card.document_state,'waiting_for_user')
    assert.equal(card.applied,false)
    assert.ok(card.review_focus.join(' ').includes(item))
  }
})

test('a lost run check stays unknown and a requested summary can recover without another calculation',async t=>{
  const h=await setup(t)
  h.handlers['candidate.progress']=()=>{throw new DOMException('worker slow','TimeoutError')}
  await h.submit()
  const {flow}=await h.get()
  assert.equal(flow.calculation,'unknown')
  assert.deepEqual(flow.missing,['当前运行检查超时'])
  assert.match(flow.next,/尚未核实.*gs_candidate summary/)
  assert.doesNotMatch(flow.next,/已变化/)
  await assert.rejects(h.send(),/flow_head_changed/)
  h.handlers['candidate.progress']=ready()
  const recovered=await h.call('candidate',{action:'summary'})
  assert.equal(recovered.flow.calculation,'current')
  assert.equal(recovered.flow.missing,undefined)
  assert.equal(h.count('run.submit'),1)
  assert.equal((await h.send()).document_state,'waiting_for_user')
})

test('targeted diagnostic retry repairs only the supported same-run first page',async t=>{
  const h=await setup(t)
  h.handlers['candidate.progress'].run.artifact_sha256='d'.repeat(64)
  let fault='missing'
  h.handlers['candidate.inspect']=(...args)=>{
    const v={...diag(...args),artifact_sha256:'d'.repeat(64)}
    if(v.result.data.view==='mechanic_review'){
      if(fault==='missing')throw Error('unavailable')
      if(fault==='artifact')v.artifact_sha256='a'.repeat(64)
      if(fault==='run')v.run_id='other'
      if(fault==='authority')v.result.data.authority='not_leads'
      if(fault==='stale')v.matches_current_revision=false
    }
    return v
  }
  await h.submit()
  const view=(await h.get()).flow
  assert.equal(view.read.request.view,'mechanic_review')
  assert.equal((await h.send()).state,'review_limited')
  for(fault of ['artifact','run','authority','stale','actor','filter','offset','revision']){
    const extra=({actor:{actor:'other'},filter:{start_action:'X'},offset:{offset:1},revision:{run_id:'other'}})[fault]
    const retry=await h.call('candidate',{action:'diagnostics',request:{...view.read.request,...extra}})
    assert.deepEqual(retry.flow.missing,['适用机制'])
  }
  fault=null
  const repaired=await h.call('candidate',view.read)
  assert.equal(repaired.flow.missing,undefined)
  assert.equal(repaired.flow.checks,'executed')
  assert.equal(h.count('candidate.preflight'),1)
  assert.equal(h.count('candidate.progress'),1)
  assert.equal(h.calls.filter(c=>c[2]?.request?.view==='revision_review').length,1)
  assert.equal((await h.send()).document_state,'waiting_for_user')
})

test('a retry of input preflight reuses the verified snapshot and exposes both balances',async t=>{
  const h=await setup(t)
  h.handlers['candidate.preflight']=()=>{throw Error('transient')}
  Object.assign(h.handlers['candidate.progress'].execution.energy,{bursts_truncated:false,bursts:[
    {character:'y',t:4,required:50,before:57,deficit:0,status:'passed',source_cycle:0,balance_sample:'action_start'}]})
  await h.submit()
  assert.match((await h.get()).flow.next,/preflight/)
  assert.equal((await h.send()).state,'review_limited')
  h.handlers['candidate.preflight']={...pre,shortfall_window:{character:'y',t:4,required:50,before:44,deficit:6}}
  const recovered=await h.call('candidate',{action:'preflight'})
  assert.equal(recovered.flow.missing,undefined)
  assert.match(recovered.flow.facts.join(' '),/缺 6 点.*实算同次扣能前有 57/)
  assert.equal(h.count('candidate.progress'),1)
  assert.equal(h.count('candidate.inspect'),2)
  assert.equal((await h.send()).document_state,'waiting_for_user')
})

test('one primary overview reaches status, policy and handoff without judging a different window',async t=>{
  const h=await setup(t,'flow','从空白做拉表。总时长 36.25 秒。')
  const s=h.handlers['candidate.progress']
  Object.assign(s.execution,{total_damage:10,by_system:{classic:3,lunar:7}})
  s.review_focus={run_id:'r',samples:{last_included:{t:38.2},first_after:{t:41}}}
  assert.match(h.status().flow.overview,/36.25 秒/)
  await h.submit()
  const view=(await h.get()).flow
  assert.match(view.overview,/题面提及 36\.25 秒，报告截止 40 秒，最后计入 38\.2 秒，窗外首击 41 秒，月反应占实算伤害 70%/)
  assert.match(view.next,/分母/)
  assert.ok(h.policy().includes(view.overview))
  assert.equal(h.status().flow.overview,view.overview)
  assert.ok((await h.send()).review_focus.includes(view.overview))
})

test('formula samples guide the matching read without becoming a persistent requirement',async t=>{
  const h=await setup(t)
  await h.submit()
  await h.get()
  const sample={scope:'one_saved_example',origin:'engine_formula',run_id:'r',context:{t:9}}
  h.handlers['artifact.review']={view:'summary',offset:0,effect_evidence:sample}
  const read=await h.call('review_result',{run_id:'r'})
  assert.match(read.flow.next,/同刻状态/)
  assert.match(h.status().flow.next,/按委托收尾/)
  assert.equal((await h.send()).document_state,'waiting_for_user')
})

test('automatic preflight exposes one reference without copying text or repeating it on later reads',async t=>{
  const h=await setup(t)
  h.handlers['candidate.preflight']={...pre,selected_rules:{scope:'input',actors:[
    {rank:4,character_id:998,unlocked:[{rank:3,compare:{basis:'reference',base_id:11,base:'文档私有内容',change:'任意文字'}}]}
  ]}}
  await h.submit()
  const a=await h.get()
  assert.deepEqual([a.flow.ruleExample.character_id,a.flow.ruleExample.rank,a.flow.ruleExample.base_id],[998,3,11])
  assert.doesNotMatch(JSON.stringify(a.flow)+h.policy(),/文档私有内容|任意文字/)
  assert.equal((await h.get()).flow.ruleExample,undefined)
  assert.equal(h.count('candidate.preflight'),1)
})

test('a named primary can reuse the recovery request verbatim without reading the default document',async t=>{
  const h=await setup(t)
  h.handlers['candidate.inspect']=()=>{throw Error('transient')}
  await h.submit('主稿')
  const {flow}=await h.call('run',{action:'get',run_id:'r',document:'主稿'})
  assert.equal(flow.read.document,'主稿')
  h.handlers['candidate.inspect']=diag
  const first=await h.call('candidate',flow.read)
  assert.deepEqual(first.flow.missing,['修订对照'])
  assert.equal(first.flow.read.document,'主稿')
  assert.equal((await h.call('candidate',first.flow.read)).flow.missing,undefined)
  assert.ok(h.calls.every(c=>c[0].startsWith('document:')))
})

test('late inspection cannot follow a new activity, worker, or aborted tool',async t=>{
  for(const cause of ['mode','runtime','abort']){
    const h=await setup(t), signal=new AbortController()
    const wait=Promise.withResolvers(),begun=Promise.withResolvers()
    h.handlers['candidate.inspect']=async(...args)=>{begun.resolve();await wait.promise;return diag(...args)}
    await h.submit()
    const pending=h.get('r',signal.signal).catch(e=>e)
    await begun.promise
    if(cause==='mode')h.switchTo('off')
    if(cause==='runtime')h.domain.runtimeIdentity=()=>null
    if(cause==='abort')signal.abort()
    wait.resolve()
    const answer=await pending
    if(cause==='mode')assert.equal(h.status().mode,'off')
    if(cause==='runtime')assert.equal(h.status().flow.calculation,'unknown')
    if(cause==='abort')assert.equal(answer.name,'AbortError')
    assert.equal((await h.inbox.status('demo','r')).state,'not_submitted')
  }
})

test('current evidence must be shown again on a new delegation before writing a review',async t=>{
  const h=await setup(t)
  await h.submit()
  await h.get()
  await h.turn(2,'请继续计算。')
  assert.equal((await h.send()).state,'review_ready')
  assert.equal((await h.inbox.status('demo','r')).state,'not_submitted')
  assert.equal((await h.send()).document_state,'waiting_for_user')
})

test('preflight gap, limited coverage, independent credits and no earlier revision remain separate',async t=>{
  const gap={character:'x',action_id:'q2',t:18.2,before:47.6,required:50,deficit:2.4}
  const h=await setup(t)
  h.handlers['candidate.preflight']={...head,pending_energy_gap:{first_shortfall:gap}}
  h.handlers['run.get']={...run('r','failed'),calculation_status:'failed'}
  await h.submit()
  const out=await h.get()
  assert.equal(out.flow.calculation,'incomplete')
  assert.equal(out.flow.preflightGap.actor,'x')
  assert.match(out.flow.facts[0],/声明账本.*18.2.*47.6.*50.*2.4/)
  assert.equal(preflightFacts({...head,shortfall_window:gap}).gap.provisional,false)
  const prior={status:'compared',previous:{revision:3},counts:{reaction_changed:1},
    items:[{kind:'reaction_changed',previous:{t:1,trigger_owner:'a'}}]}
  assert.equal(changeFacts(prior,[{t:1,owner:'b'}]).coincident,undefined)
  assert.deepEqual(changeFacts({status:'no_earlier_complete_in_last_32'}),{baseline:false})
  const p={revision:7,sha:head.input_sha256,run:'r'}
  const view=projectFlow(p,{head,verified:true,run:'r',missing:[],progress:{coverage:0.02}},'active')
  assert.equal(view.checks,'executed')
  assert.equal(view.facts,undefined)
})

test('session persistence, reopen and explicit pre-downgrade backup only change flow mode and version',async t=>{
  const root=await mkdtemp(join(tmpdir(),'gs-flow-store-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const file=join(root,'tasks.sqlite'),store=taskStore(root)
  store.select('a','flow',0)
  store.select('b','build',0)
  store.remember('a',1,user,'original',true)
  const a=store.load('a'),b=store.load('b')
  store.close()
  assert.deepEqual(store.load('a'),a)
  store.close()
  assert.deepEqual(downgrade(file),{found:1,changed:0})
  const result=downgrade(file,true)
  assert.equal(result.changed,1)
  const old=new DatabaseSync(result.backup,{readOnly:true})
  try {assert.equal(old.prepare("SELECT COUNT(*) AS n FROM tasks WHERE mode='flow'").get().n,1)}
  finally {old.close()}
  assert.deepEqual(store.load('a'),{...a,mode:'off',version:2})
  assert.deepEqual(store.load('b'),b)
  store.close()
  assert.equal(downgrade(file,true).changed,0)
})

test('preflight timeout cannot add late evidence and explicit preflight can recover',async()=>{
  const entry={session:'owned',turn:1,planning:()=>false,row:{mode:'flow',version:1},current:{},
    primary:{role:'primary',revision:7,sha:head.input_sha256,document:null},agent:{status:'running'}}
  const release=Promise.withResolvers()
  const host={hello:async()=>({methods:['candidate.preflight']}),request:()=>release.promise}
  const controller=createFlow(entry,host,()=>true,{input:12})
  const hold=setTimeout(()=>release.resolve(pre),1000)
  try {
    await controller.beforeCalculate(saved)
    assert.match(controller.packet().missing.join(),/超时/)
    release.resolve(pre)
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(controller.packet().timing,undefined)
    await controller.observe('gs_candidate',{action:'preflight'},pre,false)
    assert.equal(controller.packet().timing,'passed')
    assert.equal(controller.packet().missing,undefined)
  } finally {clearTimeout(hold)}
})

test('a timed-out historical read cannot starve current checks, late results never change a card',async()=>{
  const entry={session:'owned',turn:1,planning:()=>false,row:{mode:'flow',version:1},current:{},
    primary:{role:'primary',revision:7,sha:head.input_sha256,document:null,run:'r',state:'settled'},agent:{status:'running'}}
  const hold=Promise.withResolvers(),seen=[]
  const host={hello:async()=>({methods:['candidate.preflight','candidate.progress','candidate.inspect'],
    features:['candidate.inspect.revision_review.v1','candidate.inspect.mechanic_review.v1']}),
    request:async(session,method,params)=>{
      seen.push(params.request?.view??method)
      if(method==='candidate.preflight')return pre
      if(method==='candidate.progress')return ready()
      if(params.request.view==='revision_review')return hold.promise
      return diag(session,method,params)
    }}
  const c=createFlow(entry,host,()=>true,{input:100,result:55})
  const alarm=setTimeout(()=>hold.reject(Error('timeout did not trigger')),1500)
  try{
    await c.beforeCalculate(saved)
    await c.observe('gs_run',{action:'get',run_id:'r'},run('r'),true)
    const v=c.packet()
    assert.deepEqual(seen,['candidate.preflight','candidate.progress','mechanic_review','revision_review'])
    assert.ok(v.observations.includes('适用机制'))
    assert.deepEqual(v.missing,['修订对照超时'])
    c.delivered(v)
    const gate=await c.prepare({run_id:'r'})
    assert.match(gate.verify(captured).join(' '),/修订对照超时/)
    hold.resolve(diag('owned','candidate.inspect',v.read))
    await new Promise(resolve=>setImmediate(resolve))
    assert.deepEqual(c.packet().missing,v.missing)
    assert.equal(seen.length,4)
  }finally{clearTimeout(alarm);c.reset()}
})

test('high and low system shares, late hits or a gap before the end never authorize or block a handoff',async t=>{
  for(const [inside,outside,damage] of [[3,40.1,1],[40,100,99]]){
    const h=await setup(t)
    const s=h.handlers['candidate.progress']
    Object.assign(s.execution,{total_damage:100,by_system:{classic:damage,transformative:100-damage}})
    s.review_focus={run_id:'r',samples:{last_included:{t:inside},first_after:{t:outside}}}
    await h.submit()
    const v=(await h.get()).flow
    assert.match(v.overview,/占实算伤害 99%/)
    assert.doesNotMatch(v.overview,/错误|漏算|填满|不足/)
    assert.equal((await h.inbox.status('demo','r')).state,'not_submitted')
    const card=await h.send()
    assert.equal(card.document_state,'waiting_for_user')
    assert.equal(card.applied,false)
  }
})

test('user requested a trial only and the named main cannot be handed off as a draft or result',async t=>{
  const h=await setup(t,'flow','请从空白做一次拉表计算。只算草稿，不要送审。')
  await h.submit()
  await h.get()
  await assert.rejects(h.send(),/未送审/)
  await assert.rejects(h.call('review_handoff',{action:'draft',revision:7}),/未送审/)
  assert.equal((await h.inbox.status('demo','r')).state,'not_submitted')
  await h.turn(2,'继续计算。')
  await assert.rejects(h.send(),/未送审/)
})

for(const hold of ['不送审','暂不送审','请勿提交审核','别送审','不要提交','仅试算','只看试算数字','先别送审','等我确认后再送审']){
  test('calculation remains available without creating a card for '+hold,async t=>{
    const h=await setup(t,'flow','帮我算这四人的两轮伤害，'+hold+'。')
    await h.submit()
    assert.equal((await h.get()).flow.checks,'executed')
    await assert.rejects(h.send(),/未送审/)
    await assert.rejects(h.call('review_handoff',{action:'draft',revision:7}),/未送审/)
    assert.equal((await h.inbox.status('demo','r')).state,'not_submitted')
  })
}

test('a trial stays private across corrections until the user asks for review',async t=>{
  const h=await setup(t,'flow','请帮我计算两轮伤害，不要送审。')
  await h.submit()
  await h.get()
  for(const [i,text] of ['调整充能并复算。','继续核对“请送审”的提示。','继续计算。'].entries()){
    await h.turn(i+2,text)
    await assert.rejects(h.send(),/未送审/)
  }
  await h.turn(5,'现在可以送审了。')
  await assert.rejects(h.call('candidate',{action:'patch',expected_revision:7}),/只.*送审/)
  await assert.rejects(h.call('calculate',saved),/只.*送审/)
  await h.get()
  assert.equal((await h.send()).document_state,'waiting_for_user')
})

test('the save prompt in the workbench can request review of an existing run without editing it',async t=>{
  const h=await setup(t)
  await h.submit()
  await h.get()
  for(const [i,text] of ['送审吗？','“现在可以送审了。”','不要送审和计算。','先别送审，先别计算。'].entries()){
    await h.turn(i+2,text)
    await assert.rejects(h.send(),/执行委托|未送审/)
    await assert.rejects(h.call('calculate',saved),/执行委托/)
  }
  await h.turn(6,'请把当前稿送审。')
  assert.match(h.policy(),/只.*送审/)
  await h.get()
  assert.equal((await h.send()).document_state,'waiting_for_user')
  assert.equal(h.count('run.submit'),1)
})

test('requesting a card on its own uses the existing main even without a prior hold',async t=>{
  const h=await setup(t,'flow','从空白做一次拉表计算。全程40秒，副词条由你决定。')
  await h.submit()
  await h.get()
  await h.turn(2,'请送审。')
  await h.get()
  const card=await h.send()
  assert.equal(card.document_state,'waiting_for_user')
  assert.match(card.review_focus.join(' '),/题面提及 40 秒/)
  assert.doesNotMatch(card.review_focus.join(' '),/按授权配平词条/)
})

test('quoted examples do not restrict an explicit submission',async t=>{
  const h=await setup(t,'flow','请帮我计算两轮伤害并送审。\n> 只试算，不要送审。')
  await h.submit()
  await h.get()
  assert.equal((await h.send()).document_state,'waiting_for_user')
})

test('a standalone hold never starts edits and survives the recent-turn window',async t=>{
  const h=await setup(t)
  await h.submit()
  await h.get()
  await h.turn(2,'先别送审。')
  assert.equal(h.status().executionState,'selected_idle')
  await assert.rejects(h.call('candidate',{action:'patch',expected_revision:7}),/执行委托/)
  for(let i=3;i<=15;i++)await h.turn(i,'继续计算。')
  await assert.rejects(h.send(),/未送审/)
  assert.equal((await h.inbox.list()).items.length,0)
  await h.turn(16,'从空白做一份新的拉表。')
  assert.equal(h.assistant.task(h.agent).task.reviewHeld,undefined)
})

test('guidance follows authoring facts before discussing adjustable substats',()=>{
  const aim={metric:'team',label:'全队期望输出',margin:[],trade:'先算接球能省几条充能。'}
  for(const [phase,match] of [['board',/队伍/],['roster',/动作/],['rotation',/命中|时点/],['prepared',/机制|声明/]]){
    const draft=projectFlow({revision:1,phase},null,'active',{aim})
    assert.equal(draft.phase,'draft')
    assert.match(draft.next,match)
    assert.doesNotMatch(draft.next,/先算接球/)
  }
  assert.match(projectFlow({revision:1,phase:'check'},null,'active',{aim}).next,/先算接球/)
})

test('a draft and a calculation surface return, expiration and unconfirmed save decisions',()=>{
  for(const key of ['draftHandoff','handoff']){
    for(const [decision,match] of [['expired',/已过期/],['returned',/退回.*意见/],['applying',/正在保存|核对保存/],
        ['abandoned',/未确认|无法确认/],['stale',/变化/],['dismissed',/移除/]]){
      const view=projectFlow({revision:3,[key]:decision},null,'active')
      assert.match(view.next,match)
      assert.doesNotMatch(view.next,/已保存/)
    }
  }
})

test('large tool replies keep the flow visible and retain exact historical content by page',async t=>{
  const h=await setup(t)
  const description='x'.repeat(40000)
  h.handlers['candidate.change']={...head,description,flow:{next:'untrusted'}}
  const r=await h.call('candidate',{action:'new_plan'})
  assert.equal(r.flow.mode,'flow')
  assert.notEqual(r.flow.next,'untrusted')
  assert.ok(Buffer.byteLength(JSON.stringify(r))<=32768)
  assert.equal(r.reply_page.partial,true)
  const page=await h.call('candidate',r.reply_page.next)
  assert.equal(page.sha256,r.reply_page.sha256)
  assert.equal(h.count('candidate.change'),1)
})
