import assert from 'node:assert/strict'
import test from 'node:test'
import {digest} from '../host/task-digest.mjs'
import {newCapture,pilotParams,splitPilots} from '../host/flow/pilot-capture.mjs'
import {finishPilotPage,pilotGuide,supportsProbe,validPilotRead} from '../host/flow/pilot-protocol.mjs'
import {requirementHint,resolveProbe} from '../host/flow/requirements.mjs'
import {verifiedEvidencePage} from '../host/flow/scope.mjs'
import {harness} from './draft-harness.mjs'

const pilots={actions:true,sources:false,impact:true},study={mechanics:false,followup:true}
const hello={methods:['candidate.progress','candidate.inspect','candidate.summary','candidate.edit','run.get'],
  features:['candidate.progress.pilot_facts.v1','candidate.progress.recheck.v1',
    ...['objective_draft','revision_review','pilot_facts','evidence','evidence.requirements','evidence.recheck',
      'evidence.impact','evidence.actions','income_locator'].map(k=>'candidate.inspect.'+k+'.v1')]}
const ask='从空白做一套拉表，全程40秒，普通60帧，争取全队期望伤害最高。\n指定动作顺序，按实际条件排轴和接球。'
const turn=(text=ask,message=1)=>({text,message,hash:digest(text)})
const task={id:'id',revision:1,turns:[turn()]}
const head=revision=>({revision,input_sha256:String(revision).repeat(64)})
const probe={turn:1,lines:[1,2],between:{space:'native',left:'start',right:'end'},
  items:[{actor:'actor',op:'action.normal_attack'},{actor:'actor',op:'action.dash',after:'last_hit'}]}
const q={view:'evidence',topic:'requirements',probe}
const args={action:'diagnostics',expected_revision:1,request:q}
const result=(selection=resolveProbe(probe,task))=>({...head(1),writes:false,source:'current_input',task_revision:0,
  result:{code:0,data:{view:'evidence',topic:'requirements',basis:'current_input',checked:2,acceptance_effect:'none',
    probe:selection,items:[{kind:'probe',state:'declared',facts:{evidence_type:'tested',through:1,sources:selection.sources,
      reason:'order_conflict',item:1,op:'action.dash',actor:'actor',action_index:3,previous_index:2,prior_us:100,
      current_us:100,prior_order:9,current_order:7,pointer:'/mechanics_model/hit_events/0',member_count:1}}]}}})

test('one bounded comparison, verified host source, no alternative selectors or page cursor',()=>{
  assert.ok(supportsProbe(hello,pilots,study))
  assert.ok(validPilotRead(pilotGuide(hello,pilots,'review',study).requirements.probe))
  assert.ok(validPilotRead(args))
  for(const patch of [{offset:0},{anchor:'a'.repeat(64)},{limit:1},{requirement_id:'a'},{probe:null},
    ...[{through:1},{sources:[]},{v:1},{text:ask},{lines:[2,1]},{turn:true},{between:{space:'board',left:'start'}},
      {items:[]},{items:[probe.items[0]]},{items:[...probe.items,probe.items[1]]},
      {items:[...Array(8).fill(probe.items[0]),probe.items[1]]}].map(extra=>({probe:{...probe,...extra}}))])
    assert.equal(validPilotRead({...args,request:{...q,...patch}}),false)
  assert.throws(()=>resolveProbe({...probe,lines:[1,3]},task),/行号/)
  assert.throws(()=>resolveProbe(probe,{...task,turns:[{...turn(),hash:'bad'}]}),/摘要/)
  assert.throws(()=>resolveProbe(probe,{...task,turns:[{...turn(),truncated:true}]}),/截断/)
  assert.throws(()=>resolveProbe(probe,{...task,revision:2,turns:[turn(),turn('继续')]}),/重复/)
  assert.ok(verifiedEvidencePage(args,result()))
  for(const mutate of [
    d=>d.next_offset=1,d=>d.probe.between.left='other',d=>d.items[0].facts.actor='someone',
    d=>d.items[0].facts.reason='after_checked',d=>d.items[0].facts.requirement_id='no',
    d=>d.items[0].facts.evidence_type='observed',d=>d.items[0].facts.current_order=9,
    d=>d.items[0].facts.through=2,d=>d.items[0].facts.sources=[],d=>d.next={},
    d=>d.items[0].facts.pointer='/rotation_model/events/0']){
    const copy=structuredClone(result())
    mutate(copy.result.data)
    assert.equal(verifiedEvidencePage(args,copy),false,mutate.toString())
  }
  for(const [text,status] of [['继续','verified'],['现在允许提前冲刺。','updated']]){
    const page=finishPilotPage(args,result(),{...task,revision:2,turns:[turn(),turn(text,2)]}).result.data
    assert.equal(page.source_status,status)
    assert.equal(page.items[0].facts.prior_order,9)
    assert.equal(page.items[0].facts.reason,status==='updated'?'instruction_updated':'order_conflict')
    assert.equal(page.next,undefined)
  }
})

test('probe explains only the selected declaration or observed relation and drops conclusions after corrections',()=>{
  function read(items,state,reason,facts,source=task){
    const p={...probe,items},request={...q,probe:p}
    const response=result(resolveProbe(p,task))
    if(state==='observed'){
      Object.assign(response,{source:'saved_calculation',run_id:'run',state:'settled',matches_current_revision:true,
        calculation_status:'complete',calculation_currency:'current',artifact_sha256:'a'.repeat(64),result_fingerprint:'b'.repeat(64)})
      request.run_id=response.run_id
    }
    const d=response.result.data
    d.basis=response.source
    d.checked=items.length
    if(state==='unknown')Object.assign(d,{first_unknown_offset:0,unknown_items:1})
    d.items=[{kind:'probe',state,facts:{through:1,sources:d.probe.sources,item:items.length-1,
      op:items.at(-1).op,actor:'actor',evidence_type:state==='unknown'?'insufficient':'tested',reason,...facts}}]
    const query={...args,request}
    assert.ok(verifiedEvidencePage(query,response),reason)
    return finishPilotPage(query,response,source).result.data.scope
  }
  const starts={previous_index:2,action_index:3,prior_us:17260000,current_us:17260000,prior_order:40,current_order:24}
  const hit={...starts,pointer:'/mechanics_model/hit_events/1',member_count:1}
  const {items}=probe
  assert.match(read(items,'declared','order_conflict',hit),/按本稿声明.*17\.26 秒.*末击序号 40.*起手序号 24.*下一招先起手/)
  assert.match(read(items,'observed','after_checked',{...hit,current_us:17333333,hit_index:0}),
    /本次实算.*17\.26 秒.*17\.333333 秒.*末击在先/)
  const amended={...task,revision:2,turns:[turn(),turn('改成允许提前取消。',2)]}
  assert.doesNotMatch(read(items,'declared','order_conflict',hit,amended),/末击|起手|17\.26/)
  const skill={actor:'actor',op:'action.elemental_skill'}
  const interval=[skill,{...skill,gap_us:20_000_000}]
  assert.match(read(interval,'declared','gap_checked',{...starts,current_us:37260000,gap_us:20_000_000}),
    /间隔 20 秒.*相符/)
  assert.match(read(interval,'declared','gap_conflict',{...starts,current_us:37259999,gap_us:20_000_000}),
    /19\.999999 秒.*20 秒.*不符/)
  const many=[{...items[0],minimum:4}],counts={minimum:4,lower:3,upper:3,left_index:1,right_index:5}
  assert.match(read(many,'declared','missing_declaration',counts),/声明有 3 次.*下限为 4 次.*合并/)
  assert.match(read(many,'unknown','possible_match',{...counts,upper:4,right_index:6}),/3 至 4 次/)
  assert.match(read(items,'declared','missing_declaration',{evidence_type:'insufficient',left_index:1,right_index:2}),
    /两端不参与匹配.*外侧动作.*合并/)
  assert.match(read(items,'unknown','no_members',{action_index:3,previous_index:2}),/白板.*原生稿/)
  assert.match(read(items,'unknown','prior_unknown',{action_index:3}),/前一招.*逐项/)
})

async function open(t,runtime=hello,flags=pilots,features=study){
  const h=await harness(t,'flow',ask,undefined,{scope:true,evidence:true,comparison:false,reminders:false},flags,features)
  h.domain.hello=async()=>runtime
  h.domain.runtimeIdentity=()=>runtime
  h.domain.diagnosticCapabilities=()=>runtime
  h.agent.status='running'
  h.handlers['candidate.edit']=(_s,_m,p)=>({...head(p.expected_revision+1),writes:true})
  h.handlers['candidate.inspect']=(_s,_m,p)=>{
    if(p.request.view==='evidence')return result(p.request.probe)
    const {revision}=p.request
    return {...head(revision),source:'current_input_trial',writes:false,result:{code:0,data:{view:'objective_draft',
      scope:'declared_only',facts:[],acceptance_effect:'none'}}}
  }
  h.edit=(n,document)=>h.call('candidate',{action:'edit',expected_revision:n,plan:{},...(document?{document}:{})})
  return h
}

test('registered short read resolves the task at dispatch, no write or retry on denied and old runtimes',async t=>{
  const h=await open(t)
  await h.edit(0)
  const before=structuredClone(h.assistant.task(h.agent).task)
  const start=h.calls.length
  const page=await h.call('candidate',args)
  assert.equal(h.calls.length,start+1)
  assert.equal(h.calls.at(-1)[1],'candidate.inspect')
  assert.deepEqual(h.calls.at(-1)[2].request.probe,resolveProbe(probe,before))
  assert.equal(page.result.data.source_status,'verified')
  assert.deepEqual(before,h.assistant.task(h.agent).task)
  assert.equal(page.assistance,undefined)
  await assert.rejects(h.call('candidate',{...args,document:'other'}),/授权文档/)
  assert.equal(h.calls.length,start+1)
  for(const [runtime,flags,features] of [[{...hello,features:hello.features.filter(f=>!f.includes('recheck'))},pilots,study],
    [hello,{...pilots,actions:false},study],[hello,pilots,{...study,followup:false}]]){
    const older=await open(t,runtime,flags,features)
    await assert.rejects(older.call('candidate',args))
    assert.equal(older.calls.length,0)
    assert.equal(pilotGuide(runtime,flags,'review',features)?.requirements?.probe,undefined)
  }
  for(const field of ['income','recheck','pilot_topics'])
    await assert.rejects(h.call('candidate',{action:'progress',[field]:{}}))
})

const income={v:1,actor:'x',weapon_id:14,basis_revision:2,basis_sha256:head(2).input_sha256,
  dependency_sha256:'a'.repeat(64),members_sha256:'b'.repeat(64),sample_event:'drop'}
const amounts={character:'x',weapon_id:14,mode:'average',event_id:'drop',action_id:'cast',credit_id:'take',
  quantity:2.3,count:2,credit_count:2,after:.68}
const initial={...head(2),state:'check',reason:'income_dependency',
  facts:{...amounts,before:.76,previous:head(1),income}}
const run={run_id:'r',input_revision:3,input_sha256:head(3).input_sha256,state:'settled',sequence:2,
  calculation_status:'complete',calculation_currency:'current',can_accept:true,artifact_sha256:'c'.repeat(64)}
const receipt={...head(3),task_revision:0,run_id:'r',artifact_sha256:run.artifact_sha256,result_fingerprint:'d'.repeat(64)}
const projected={...receipt,reason:'income_recheck',state:'check',facts:{...amounts,income}}
const observed={...receipt,reason:'action_observation',state:'check',facts:{evidence_type:'observed',
  actor:'slot',previous_op:'action.normal_attack',op:'action.dash',action:'dash',previous_action:'cast',
  prior_us:100,current_us:100,prior_order:9,current_order:7,hit_index:2,target_id:'target'}}
const current={...head(3),task_revision:0,run,task_review:{report_basis:{binding:'bound',result_fingerprint:receipt.result_fingerprint}},
  execution:{hit_count:3}}

test('degrade per capability, accept only verified current progress, separate observation from conflict',()=>{
  const context={pilots,study,primary:true,income}
  const params=(method,flags=pilots,missing='',research=study)=>pilotParams(
    {...hello,features:hello.features.filter(f=>f!==missing)},{...context,pilots:flags,study:research},method,
    method==='candidate.progress'?{}:{action:'diagnostics',request:{view:'objective_draft'}})
  assert.deepEqual(params('candidate.progress').recheck,{observation:true,income})
  assert.deepEqual(params('candidate.progress',{...pilots,actions:false}).recheck,{income})
  assert.deepEqual(params('candidate.progress',{...pilots,impact:false}).recheck,{observation:true})
  for(const missing of ['candidate.inspect.income_locator.v1','candidate.progress.recheck.v1',
    'candidate.inspect.pilot_facts.v1','candidate.progress.pilot_facts.v1','candidate.inspect.evidence.impact.v1']){
    assert.equal(params('candidate.progress',pilots,missing).recheck?.income,undefined)
    assert.equal(params('candidate.inspect',pilots,missing).recheck,undefined)
  }
  assert.equal(params('candidate.progress',pilots,'',{...study,followup:false}).recheck,undefined)
  const read=pilotParams(hello,context,'candidate.progress',{})
  const accept=(requirements=observed,impact=projected,scope=current)=>{
    const capture={...context}
    const p=splitPilots({...scope,pilot_facts:{requirements,impact}},read,capture)
    p.accept()
    assert.deepEqual(p.body,scope)
    return capture.rows
  }
  const ready=accept()
  assert.equal(ready.impact.facts.income,undefined)
  assert.equal(requirementHint(ready.requirements).state,'check')
  assert.doesNotMatch(requirementHint(ready.requirements).summary,/失败|漏打|不合规/)
  assert.equal(requirementHint(ready.requirements,task,undefined,{features:[]}).read,undefined)
  assert.equal(requirementHint(ready.requirements,task,undefined,hello).read.args.request.topic,'actions')
  assert.equal(accept({...observed,facts:{...observed.facts,hit_index:3}}).requirements,undefined)
  for(const bad of [{task_revision:1},{artifact_sha256:'d'.repeat(64)},{run_id:'other'},{result_fingerprint:'a'.repeat(64)},
    {state:'conflict'},{revision:4},{input_sha256:'f'.repeat(64)},{other:true}]){
    assert.equal(accept({...observed,...bad},{...projected,...bad}),undefined)
  }
  for(const bad of [{can_accept:false},{state:'running'},{calculation_currency:'stale'},{input_revision:1}])
    assert.equal(accept(observed,projected,{...current,run:{...run,...bad}}),undefined)
  for(const bad of [{actor:'x2'},{v:false},{members_sha256:'f'.repeat(64)},{extra:'spoof'}]){
    const changed={...projected,facts:{...amounts,income:{...income,...bad}}}
    assert.equal(accept(undefined,changed).impact,undefined)
  }
})

test('compact saved comparison is bound to the preceding sealed artifact and degrades locally',()=>{
  const previous={...head(1),run_id:'earlier',artifact_sha256:'e'.repeat(64)}
  const review={view:'revision_review',status:'compared',previous}
  const body={...head(2),run_id:'second',artifact_sha256:'f'.repeat(64),state:'settled',result:{data:review}}
  const row={...initial,run_id:body.run_id,artifact_sha256:body.artifact_sha256,result_fingerprint:'9'.repeat(64),
    facts:{income,action_id:'cast',mode:'average',credit_id:'take',count:2,credit_count:2,quantity:2.3,
      before:.76,after:.68,prior_sha256:digest([1,previous.input_sha256,previous.run_id,previous.artifact_sha256])}}
  function read(change={},candidate=row){
    const capture={study,pilots,primary:true}
    const params=pilotParams(hello,capture,'candidate.inspect',{action:'diagnostics',request:{view:'revision_review'}})
    const result={data:{...review,previous:{...previous,...change}}}
    const part=splitPilots({...body,result,pilot_facts:{impact:candidate}},params,capture)
    part.accept()
    assert.ok(!part.body.pilot_facts)
    return capture
  }
  const checked=read()
  assert.deepEqual(checked.locator,income)
  assert.deepEqual(checked.rows.impact.facts,{...amounts,before:.76,previous})
  for(const change of [{revision:2},{run_id:'altered'},{artifact_sha256:'a'.repeat(64)},{input_sha256:'b'.repeat(64)}])
    assert.equal(read(change).locator,undefined)
  assert.equal(read({},{...row,task_revision:1}).locator,undefined)
  assert.equal(read({},{...row,facts:{...row.facts,credit_id:'很'.repeat(300)}}).locator,undefined)
})

async function lead(t,hideFirst=false){
  const h=await open(t)
  const plain=h.handlers['candidate.inspect']
  h.handlers['candidate.inspect']=(s,m,p)=>{
    const result=plain(s,m,p)
    if(p.request.revision===2 && p.recheck?.locate_income)result.pilot_facts={impact:initial}
    return result
  }
  await h.edit(0)
  if(hideFirst)h.handlers['candidate.edit']={...head(2),writes:true,note:'字'.repeat(11000)}
  const changed=await h.edit(1)
  h.handlers['candidate.edit']={...head(3),writes:true}
  await h.edit(2)
  h.handlers['candidate.progress']=(s,m,p)=>({...current,...(p.recheck?.income?{pilot_facts:{impact:projected}}:{})})
  h.progress=()=>h.call('candidate',{action:'progress'})
  return {...h,changed}
}

test('actual adopted edits seed one locator. Revisit only a newer verified run and strip all private fields',async t=>{
  const h=await lead(t)
  assert.equal(h.changed.assistance?.hint?.facts.reason,'income_dependency')
  const count=h.calls.length
  const first=await h.progress()
  assert.equal(h.calls.length,count+1)
  assert.deepEqual(h.calls.at(-1)[2].recheck,{observation:true,income})
  assert.equal(first.assistance?.hint?.facts.reason,'income_recheck')
  assert.equal(first.assistance.hint.facts.after,.68)
  assert.equal(first.assistance.hint.facts.before,undefined)
  assert.equal(first.assistance.hint.read.args.request.pointer,'/rotation_model/events')
  assert.doesNotMatch(JSON.stringify([first,h.changed]),/members_sha256|dependency_sha256|pilot_facts|basis_sha256/)
  const second=await h.progress()
  assert.notEqual(second.assistance?.hint?.facts.reason,'income_recheck')
  const hidden=await lead(t,true)
  assert.equal(hidden.changed.assistance?.hint,undefined)
  assert.equal((await hidden.progress()).assistance?.hint?.facts.reason,'income_recheck')
})

test('one verified reminder can accompany a fresh progress preview and never enters stored pages',async t=>{
  const h=await lead(t)
  const original=h.handlers['candidate.progress']
  h.handlers['candidate.progress']=(s,m,p)=>({...original(s,m,p),extra:'试'.repeat(12800)})
  const count=h.calls.length
  const first=await h.progress()
  assert.equal(first.assistance?.hint?.facts.reason,'income_recheck')
  assert.ok(first.reply_page?.next)
  assert.ok(Buffer.byteLength(JSON.stringify(first))<=32768)
  const page=await h.call('candidate',first.reply_page.next)
  assert.equal(h.calls.length,count+1)
  assert.equal(page.assistance,undefined)
  const second=await h.progress()
  assert.ok(second.reply_page)
  assert.equal(second.assistance?.hint,undefined)
  assert.doesNotMatch(JSON.stringify([page,first,second]),/members_sha256|dependency_sha256|pilot_facts|basis_sha256/)
})

test('new task, runtime, role, interrupted revision chain, current mismatch and rejected calls cannot reuse a locator',async t=>{
  const continued=await lead(t)
  await continued.turn(2,'继续计算。')
  assert.equal((await continued.progress()).assistance?.hint?.facts.reason,'income_recheck')
  for(const change of ['correction','generation','role','stale','repaired']){
    const h=await lead(t)
    if(change==='correction')await h.turn(2,'继续计算，这两笔固定触发。')
    if(change==='generation'){
      const next={...hello}
      h.domain.runtimeIdentity=()=>next
      h.domain.diagnosticCapabilities=()=>next
      h.domain.hello=async()=>next
    }
    if(change==='role'){
      h.handlers['candidate.summary']=head(3)
      await h.call('candidate',{action:'focus',document:'trial',request:{role:'primary'}})
      await h.call('candidate',{action:'focus',request:{role:'primary'}})
    }
    if(change==='stale')h.handlers['candidate.progress']={...head(4),task_revision:0}
    if(change==='repaired')h.handlers['candidate.progress']={...head(3),task_revision:0}
    const reply=await h.progress()
    assert.notEqual(reply.assistance?.hint?.facts.reason,'income_recheck',change)
    await h.progress()
    assert.equal(h.calls.at(-1)[2].recheck?.income,undefined,change)
  }
  const c=newCapture(pilots,{flow:{},turn:1},undefined,hello,study)
  assert.equal(pilotParams(hello,c,'candidate.progress',{}).recheck?.income,undefined)
})
