import test from 'node:test'
import assert from 'node:assert/strict'
import {resolveScope} from '../host/flow/scope.mjs'
import {projectComparison} from '../host/flow/comparison.mjs'
import {replyPages} from '../host/reply-pages.mjs'

const head={revision:9,input_sha256:'9'.repeat(64)}
const previous={revision:7,input_sha256:'7'.repeat(64),run_id:'run7',artifact_sha256:'d'.repeat(64)}
const run={run_id:'run9',state:'settled',input_revision:9,input_sha256:head.input_sha256,
  calculation_status:'complete',qualification:{can_accept:true},receipt:{result_fingerprint:'c'.repeat(64)}}
const history={view:'revision_review',acceptance_effect:'none',status:'compared',previous,
  counts:{resource_sample_changed:2,unpaired_execution:4},hit_amount_and_refs_changed:0,
  items:[{kind:'resource_sample_changed'}],next_offset:1}
const saved=data=>({...head,source:'saved_calculation',writes:false,run_id:'run9',state:'settled',
  artifact_sha256:'e'.repeat(64),matches_current_revision:true,result:{code:0,data}})
const trial=data=>({...head,source:'current_input_trial',writes:false,result:{code:0,
  data:{acceptance_effect:'none',candidate_effect:'none',authority:'advisory_only',...data}}})
const context=(args,result,out={},extra={})=>{
  const ctx={name:'gs_candidate',args,result,out,...extra}
  return {...ctx,scope:resolveScope(ctx)}
}
const review=(data=history)=>context({action:'diagnostics',document:'trial',expected_revision:9,
  request:{view:'revision_review',run_id:'run9'}},saved(data))
const settle=(diagnostic,choice)=>context({action:'get',run_id:'run9'},run,{objective_check:choice},
  {name:'gs_run',diagnostic,snapshot:{...head,run}})
const page={reply_page:{tool:'gs_candidate',sha256:'a'.repeat(64),
  next:{action:'reply_page',request:{id:'page1',pointer:'',offset:0}}}}

test('same damage can coexist with an edited ledger, across nonadjacent runs and pages',()=>{
  const ctx=review(),before=structuredClone(ctx)
  const item=projectComparison(ctx)
  assert.equal(item.kind,'revision')
  assert.equal(item.baseline.revision,7)
  assert.equal(item.change.resource_sample_changed,2)
  assert.equal(item.change.unpaired_execution,4)
  assert.equal(item.change.hit_amount_changed,0)
  assert.equal(item.change.delta_dps,undefined)
  assert.equal(item.read.tool,'gs_candidate')
  assert.deepEqual(item.read.args,{action:'diagnostics',document:'trial',expected_revision:9,
    request:{view:'revision_review',run_id:'run9',limit:8}})
  assert.deepEqual(ctx,before)
  const auto=settle(saved({...history,items:undefined}))
  assert.deepEqual(projectComparison(auto).change,item.change)
  assert.equal(Object.hasOwn(projectComparison(auto).read.args,'document'),false)
  const sync=context({expected_revision:9,input_sha256:head.input_sha256},run,{},
    {name:'gs_calculate',diagnostic:auto.diagnostic,snapshot:auto.snapshot})
  assert.deepEqual(projectComparison(sync),projectComparison(auto))
})

test('same bytes preserve both revisions, older counts cannot establish changed-hit totals',()=>{
  const item=projectComparison(review({...history,previous:{...previous,input_sha256:head.input_sha256},
    counts:{formula_refs_changed:4,hit_amount_changed:2},hit_amount_and_refs_changed:undefined}))
  assert.equal(item.baseline.same_input_bytes,true)
  assert.equal(item.baseline.run_id,'run7')
  assert.equal(item.read.args.request.run_id,'run9')
  assert.equal(item.change.hit_amount_changed,undefined)
  assert.equal(item.change.hit_amount_total_unknown,true)
  const modern=projectComparison(review({...history,counts:{formula_refs_changed:4,hit_amount_changed:3},
    hit_amount_and_refs_changed:2}))
  assert.equal(modern.change.hit_amount_changed,3)
  assert.equal(modern.change.hit_amount_and_refs_changed,2)
})

test('invalid identity, unavailable scopes and mixed receipts do not create a comparison',()=>{
  const current=review()
  for(const mutate of [
    c=>{c.flags={comparison:false}},c=>{c.args.document='elsewhere'},c=>{c.args.expected_revision=8},
    c=>{c.scope.target.basis='record'},c=>{c.scope.run.relation='same_input_history'},
    c=>{c.scope.run.run_id='another'},c=>{c.scope.run.calculation_currency='calculation_database_changed'},
    c=>{c.result.matches_current_revision=false},
    c=>{c.result.state='running'},c=>{c.result.input_sha256='8'.repeat(64)},c=>{c.result.writes=true},
    c=>{c.result.result.code=1},c=>{c.result.result.data.acceptance_effect='apply'},
    c=>{c.args.request.run_id='another'},c=>{c.result.artifact_sha256='truncated'}
  ]){
    const c=structuredClone(current)
    mutate(c)
    assert.equal(projectComparison(c),undefined)
  }
  for(const patch of [{previous:{...previous,revision:9}},{previous:{...previous,run_id:'run9'}},
    {counts:{resource_sample_changed:-1}},{counts:{hit_amount_changed:'3'}},{hit_amount_and_refs_changed:4}]){
    assert.equal(projectComparison(review({...history,...patch})),undefined)
  }
  const auto=settle(saved(history))
  assert.equal(projectComparison({...auto,diagnostic:{...auto.diagnostic,run_id:'other'}}),undefined)
  assert.equal(projectComparison({...auto,result:{...run,qualification:{can_accept:false}}}),undefined)
  assert.equal(projectComparison({...auto,args:{action:'cancel',run_id:'run9'}}),undefined)
})

test('incomplete and unavailable comparisons do not count unused suffixes as missing hits',()=>{
  for(const status of ['no_earlier_complete_in_last_32','previous_unverified','different_plan']){
    const item=projectComparison(review({...history,status}))
    assert.deepEqual(item.issue,{reason:status})
    assert.equal(item.change,undefined)
  }
  const failed=projectComparison(review({...history,status:'current_incomplete',
    failure:{t:17.5,deficit:0.2},issue:{code:'insufficient_energy'}}))
  assert.deepEqual(failed.issue,{reason:'current_incomplete',code:'insufficient_energy',t:17.5,deficit:0.2})
  assert.equal(failed.baseline,undefined)
})

test('draft probes only assert changed declarations and do not create a previous run',()=>{
  const data={view:'objective_draft',scope:'declared_only',energy:{income_changed:true,opening_status:'passed'}}
  const c=context({action:'diagnostics',request:{view:data.view}},trial(data))
  const d=projectComparison(c)
  assert.deepEqual(d,{kind:'draft',source:data.view,change:{scope:data.scope,income_changed:true,opening_status:'passed'}})
  const write=context({action:'fill',expected_revision:8},{...head,writes:true},
    {objective_check:{scope:'declared_only',income_changed:true,revision:9}})
  assert.equal(projectComparison(write).kind,'draft')
  assert.equal(projectComparison({...write,args:{...write.args,preview:true}}),undefined)
  assert.equal(projectComparison({...write,out:{objective_check:{scope:data.scope,income_changed:true,revision:8}}}),undefined)
  assert.equal(projectComparison({...c,result:trial({...data,energy:{}})}),undefined)
})

const progress=panel_review=>projectComparison(context({action:'progress'},{...head,panel_review},page))
test('a selection is a per-character baseline and may lose its source without changing a stat',()=>{
  const row={id:'a',state:'changed',selection_revision:3,selection_input_sha256:'3'.repeat(64),
    source_state:'missing',equipment_state:'matched',budget:{used:25},differences:[]}
  const item=progress({characters:[row]})
  assert.deepEqual(item.change,{source_state:'missing'})
  assert.deepEqual(item.baseline,{actor:'a',selection_revision:3,selection_input_sha256:row.selection_input_sha256,
    selection_rolls_used:25})
  assert.equal(item.read.args.request.pointer,'/panel_review/characters/0')
  const diff={stat:'rotation_model.energy_recharge',selected:1.8,current:1.6}
  assert.deepEqual(progress({characters:[{...row,differences:[diff]}]}).change.example,diff)
  const removed={...diff,current:null}
  assert.deepEqual(progress({characters:[{...row,differences:[removed]}]}).change.example,removed)
  assert.equal(progress({characters:[{...row,selection_revision:10}]}),undefined)
  assert.equal(progress({characters:[{...row,state:'matched'}]}),undefined)
})

test('absent selections, truncated history and impossible declared costs are distinct',()=>{
  const empty={status:'no_selection',selected_count:0,characters:[{id:'a',state:'no_selection'}]}
  assert.equal(progress(empty).issue.reason,'no_selection')
  assert.equal(progress({characters:[{id:'a',state:'unavailable',reason:'history_limit'}]}).issue.reason,'history_limit')
  const item=progress({...empty,declared_roll_conflicts:[{character:'a',basis:'declared_reference_request',
    issues:[{code:'shared_slot_capacity_exceeded'}],acceptance_effect:'none'}]})
  assert.deepEqual(item.issue,{reason:'shared_slot_capacity_exceeded',basis:'declared_reference_request',actor:'a'})
  assert.equal(progress({}),undefined)
})

const objective={contract:'dsh-objective-trials-v1',view:'objective_trials',status:'compared',reason:'improved',
  actor:'a',window:40,source_input_fingerprint:'b'.repeat(64),baseline:{id:'baseline',status:'comparable'},
  trials:[{id:'one',status:'comparable'},{id:'two',status:'excluded'}]}
const explicit=(data,query={})=>projectComparison(context({action:'diagnostics',
  request:{view:'objective_trials',...query}},trial(data)))
test('local exchanges retain cost, range and exclusions without producing another ranking',()=>{
  const item=explicit(objective)
  assert.deepEqual(item.change,{scope:'conditional_team_comparison',window:40,actor:'a',
    comparable:1,proposed:2,cost:'same_total_rolls'})
  assert.equal(item.best,undefined)
  const auto=settle(undefined,{scope:'conditional_team_comparison',revision:9,actor:'a',
    window:40,proposed:2,comparable:1,best_dps:99,baseline_dps:95})
  assert.deepEqual(projectComparison(auto).change,item.change)
  assert.equal(projectComparison({...auto,out:{objective_check:{...auto.out.objective_check,partial:true}}}),undefined)
  for(const query of [{actor:'b'},{window:35},{run_id:'r'},{input_sha256:'f'.repeat(64)}])
    assert.equal(explicit(objective,query),undefined)
  assert.equal(explicit({...objective,trials:[{id:'two',status:'excluded'}]}),undefined)
})

test('an unranked response does not mean the alternatives were worse',()=>{
  for(const [status,reason] of [['skipped','no_candidate'],['cancelled','timeout'],
    ['cancelled','cancelled'],['inconclusive','baseline_unverified'],['inconclusive','no_comparable_trial']]){
    const item=explicit({...objective,status,reason,baseline:null,best:null,trials:[]})
    assert.deepEqual(item.issue,{reason})
    assert.equal(item.baseline,undefined)
    assert.equal(item.change,undefined)
  }
  assert.equal(explicit({...objective,status:'cancelled',reason:'untrusted text'}),undefined)
  assert.equal(projectComparison(settle(undefined,{scope:'unranked',revision:9,message:'timeout'})),undefined)
})

const batch={contract:'genshin-energy-trials-v1',status:'completed',source_input_fingerprint:'a'.repeat(64),
  requested:3,completed:3,not_tested_ids:[],trials:[
    {id:'baseline',status:'tested',tested_damage_summary:{total_damage:100}},
    {id:'alt1',status:'tested',roll_costs:{declared:8},energy:{bursts:[{status:'failed',character:'b',t:20,deficit:2.125}]}},
    {id:'alt2',status:'tested',tested_damage_summary:{total_damage:0}}
  ]}
const request={view:'input_trials',trials:[{id:'alt1'},{id:'alt2'}]}
const copies=(data=batch,query=request,out=page)=>projectComparison(context(
  {action:'diagnostics',request:query},trial(data),out))

test('a failed burst in a tested copy has a page, not a fabricated zero or a ranking',()=>{
  const data=structuredClone(batch),item=copies(data)
  assert.deepEqual(item.change,{scope:'tested_copies_only',requested_variants:2,reported_scores:1,cost:'declared_only'})
  assert.deepEqual(item.issue,{index:1,trial:'alt1',status:'tested',score_reported:false,reason:'insufficient_energy',
    actor:'b',t:20,deficit:2.125})
  assert.deepEqual(item.read,{tool:'gs_candidate',args:{action:'reply_page',request:{id:'page1',pointer:'/result/data/trials/1'}}})
  assert.deepEqual(data,batch)
  assert.equal(copies(batch,request,{}).read,undefined)
  assert.equal(copies(batch,{...request,view:'energy_trials'}).source,'energy_trials')
  const noBase=copies({...batch,trials:batch.trials.slice(1),requested:2,completed:2},
    {...request,include_baseline:false})
  assert.equal(noBase.baseline,undefined)
  assert.equal(noBase.issue.index,0)
})

test('only the actual submitted batch can supply counts, page identities and reasons',()=>{
  const stopped={...batch,status:'cancelled',completed:1,not_tested_ids:['alt1','alt2'],
    trials:[batch.trials[0],{id:'alt1',status:'cancelled'}]}
  const item=copies(stopped)
  assert.equal(item.change.not_tested_variants,2)
  assert.equal(item.issue.status,'cancelled')
  assert.equal(item.change.cost,undefined)
  const remote=structuredClone(page)
  remote.reply_page.next.document='other'
  assert.equal(copies(stopped,request,remote).read,undefined)
  for(const patch of [{completed:1},{trials:batch.trials.slice(1)},{authority:'adopt'},
    {not_tested_ids:['alt1']},{source_input_fingerprint:null},{requested:99}])
    assert.equal(copies({...batch,...patch}),undefined)
  assert.equal(copies(batch,{...request,include_baseline:false}),undefined)
  assert.equal(copies(batch,{...request,trials:request.trials.slice().reverse()}),undefined)
})

test('named draft trial issue reads its cached immutable reply without repeating a trial',()=>{
  const pages=replyPages()
  const result=trial({...batch,details:'x'.repeat(40000)})
  const out=pages.offer('s','comparison','gs_candidate',result)
  const args={action:'diagnostics',document:'comparison',request}
  const {read}=projectComparison(context(args,result,out))
  assert.equal(read.tool,'gs_candidate')
  assert.equal(read.args.action,'reply_page')
  assert.equal(read.args.document,args.document)
  const page=pages.read('s',read.args.document,read.args.request)
  assert.equal(page.sha256,out.reply_page.sha256)
  assert.equal(page.items.find(x=>x.pointer.endsWith('/id')).value,'alt1')
  assert.throws(()=>pages.read('s',undefined,read.args.request),/reply_unavailable/)
})

test('an energy source exclusion names the reference run without inventing a scored baseline',()=>{
  const result={...trial({...batch,requested:1,completed:1,trials:[{...batch.trials[1],id:'exclude_other_frontline'}]}),
    reference_run_id:'run9',reference_artifact_sha256:'d'.repeat(64)}
  const args={action:'diagnostics',request:{view:'energy_source_trial',run_id:'run9'}}
  const item=projectComparison(context(args,result))
  assert.equal(item.reference_run_id,'run9')
  assert.equal(item.baseline,undefined)
  assert.equal(item.issue.reason,'insufficient_energy')
  assert.equal(item.change.reported_scores,0)
  for(const patch of [{reference_run_id:'older'},{reference_artifact_sha256:undefined}])
    assert.equal(projectComparison(context(args,{...result,...patch})),undefined)
})
