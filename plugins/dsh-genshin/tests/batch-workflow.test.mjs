// Eight independent capability combinations, one common prompt, no provider.
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {resolve,sep} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import {harness, head, saved, run} from './draft-harness.mjs'

const plugin = process.env.GS_REPLAY_PACKAGE ? pathToFileURL(resolve(process.env.GS_REPLAY_PACKAGE)+sep) : undefined
const task = process.env.GS_REPLAY_TASK
  ? (await readFile(process.env.GS_REPLAY_TASK,'utf8')).replaceAll('\r\n','\n').trim()
  : '请从空白拉表，两轮共40秒。动作间隔、取消、必要的等待由你确定，完成后送审。'
assert.ok(task)
const hash = createHash('sha256').update(JSON.stringify(task)).digest('hex')
const flags=['candidate.arrange.steps.v1','candidate.preflight.effect_inventory.v1','candidate.progress.cast_comparison.v1']
const inventory={basis:'current_input_and_composition',acceptance_effect:'none',pending_bindings:9,
  samples:[{binding_id:'first',provider:'alpha',kind:'weapon'}]}
const pair={basis:'reported_formula_references',acceptance_effect:'none',earlier:{only_here:[{owner:'a'}]},later:{only_here:[]}}
const filler='x'.repeat(40000)
const progress={...head,run:{...run('r'),calculation_currency:'current',can_accept:true},
  task_review:{contract:'genshin-task-evidence-v1',binding:'bound',input_fingerprint:'x',
    report_basis:{result_fingerprint:'c'.repeat(64)},latest_task_text_fingerprint:hash,
    host_turns:{total:1,latest_status:'verified',latest_text_fingerprint:hash}}}

for(let mask=0;mask<8;mask++)test('independent A/B/C receipts '+mask.toString(2).padStart(3,'0'),async t=>{
  const [steps,effects,casts]=flags.map((_,i)=>!!(mask&(1<<i)))
  const h=await harness(t,'guided',task,plugin)
  const doc={document:'Batch'}
  const candidate=(action,args={})=>h.call('candidate',{...doc,action,...args})
  h.domain.hello=async()=>({methods:['candidate.arrange','candidate.fill','candidate.inspect','candidate.preflight','candidate.progress',
    'candidate.summary'],features:['candidate.progress.user_turns.v1',...flags.filter((_,i)=>mask&(1<<i))]})
  const state=await h.call('candidate',{action:'task'})
  assert.equal(state.task.turns.length,1)
  assert.equal(state.task.turns[0].text,task)
  assert.equal(state.task.turns[0].hash,hash)
  const start=await candidate('guide',{request:{topic:'start'}})
  const review=await candidate('guide',{request:{topic:'review'}})
  assert.equal(!!start.spacing,steps)
  assert.equal(!!review.effect_inventory,effects)
  assert.equal(!!review.cast_comparison,casts)

  h.handlers['candidate.change']={revision:1}
  await candidate('new_board',{expected_revision:0})
  h.handlers['candidate.arrange']={revision:2,counts:{after:{team:2,actions:0}}}
  const roster=await candidate('arrange',{expected_revision:1,request:{team:[{actor_id:'a'},{actor_id:'b'}]}})
  assert.equal(roster.workflow.phase,'roster')
  assert.equal(roster.workflow.suggestion.includes('spacing'),steps)
  const request=steps?start.spacing.example.request:{segments:[
    {id:'loop',starts:[0],actions:[{id:'e',character:'a',action_type_id:'action.elemental_skill',offset:0}]}]}
  h.handlers['candidate.arrange']={revision:3,counts:{after:{team:2,actions:steps?6:1}},filler,
    ...(steps?{spacing:{basis:'declared_spacings_only',acceptance_effect:'none'}}:{})}
  const actions=await candidate('arrange',{expected_revision:2,request})
  assert.equal(!!actions.spacing,steps)
  assert.deepEqual(h.calls.at(-1)[2].request,request)
  assert.equal(actions.workflow.phase,'rotation')
  h.handlers['candidate.change']={revision:4}
  await candidate('prepare',{expected_revision:3})

  const check={revision:4,preflight:{checks:{action_timing:{status:'not_checked'}}},
    ...(effects?{effect_inventory:inventory}:{}),filler}
  h.handlers['candidate.preflight']=check
  const pre=await candidate('preflight',{expected_revision:4})
  assert.equal(pre.workflow.phase,effects?'effects':'skipped')
  assert.equal(!!pre.effect_inventory,effects)
  assert.equal(!!pre.workflow.next,effects)
  if(effects) {
    const {tool,args}=pre.workflow.next
    assert.equal(tool,'gs_candidate')
    assert.deepEqual(args,{...doc,action:'compose',expected_revision:4,request:{view:'effect_requirements'}})
    h.handlers['candidate.inspect']={revision:4,writes:false,result:{code:0,data:{effect_requirements:[{binding_id:'first'}]}}}
    assert.equal((await h.call('candidate',args)).returned,1)
    assert.equal(h.calls.at(-1)[1],'candidate.inspect')
    assert.equal(h.calls.at(-1)[0],h.calls[0][0])
    h.handlers['candidate.preflight']={...check,preflight:{checks:{declared_energy:{status:'failed'}}}}
    const conflict=await candidate('preflight',{expected_revision:4})
    assert.equal(conflict.workflow.phase,'energy')
    assert.equal(conflict.workflow.next,undefined)
  }
  h.handlers['candidate.fill']={revision:6,gaps:[]}
  await candidate('fill',{expected_revision:4,request:{}})
  h.handlers['candidate.change']=head
  await candidate('patch',{expected_revision:6,request:{operations:[]}})
  h.handlers['candidate.preflight']={...head,preflight:{checks:{}},
    ...(effects?{effect_inventory:{...inventory,pending_bindings:0,samples:[],manual_windows:0}}:{})}
  const done=await candidate('preflight',{expected_revision:7})
  assert.equal(done.workflow.phase,'review_checks')
  assert.equal(done.workflow.next,undefined)
  await h.call('calculate',{...doc,...saved})
  const terminal=await h.call('run',{...doc,action:'get',run_id:'r',wait_ms:0})
  assert.equal(terminal.draft_check?.relation,'matched')
  const receipt={...progress,execution:{...(casts?{cast_comparison:pair}:{}),filler}}
  h.handlers['candidate.progress']=receipt
  const observed=await candidate('progress',{expected_revision:7})
  assert.equal(h.calls.at(-1)[2].user_turns[0].text,task)
  assert.equal(!!observed.execution?.cast_comparison,casts)
  assert.equal(!!observed.workflow?.suggestion.includes('only_here'),casts)
  for (const change of [{run_id:'elsewhere'},{calculation_currency:'calculation_database_changed'}]) {
    h.handlers['candidate.progress']={...receipt,run:{...receipt.run,...change}}
    assert.doesNotMatch((await candidate('progress')).workflow?.suggestion??'',/only_here/)
  }
  h.handlers['candidate.progress']=receipt
  h.domain.submitForReview=async()=>({...head,run_id:'r',calculation_state:'accepted',document_state:'waiting_for_user',
    result_fingerprint:'c'.repeat(64)})
  const deliver=await h.call('review_handoff',{...doc,action:'submit',run_id:'r'})
  assert.equal(deliver.task_review_scope,'current_conversation')
  assert.equal(h.status().task.stage,'已送审')
  assert.equal(h.calls.filter(c=>c[1]==='run.submit').length,1)
  assert.equal(h.reads().length,1)
  await h.turn(2,'取消本次拉表，停止计算。')
  assert.doesNotMatch(h.policy(),/only_here|按起手间隔/)
})
