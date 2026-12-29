import test from 'node:test'
import assert from 'node:assert/strict'
import {toolAdvice} from '../host/workflow.mjs'
import {replyPages} from '../host/reply-pages.mjs'
import {candidateGuide} from '../host/guide.mjs'

const notes={scope:'saved_run_examples',acceptance_effect:'none',
  assumed_no_icd:{allowed:14}, weapon_other_frontline:{observed:2},
  mixed_crit_groups:3, weapon_before_action:{buff_index:0},
  nearest_credit:{seconds_to_cast:0}, source:'do not print'}
const entry={primary:{run:'last',document:null},planning:()=>false}
const reply={view:'summary',offset:0,run_observations:notes,artifact_sha256:'hash'}
const check=(e={},a={},r={})=>toolAdvice({...entry,...e},'gs_review_result',{run_id:'last',...a},{...reply,...r})

test('low or zero formula counts stay available without implying a defect or requesting an edit',()=>{
  const active={...entry,current:{text:'核查增益覆盖'},primary:{...entry.primary,revision:4}}
  for(const matched_rows of [0,1,4]){
    const coverage={selected_hit_rows:4,matched_union_rows:matched_rows,unmatched_groups:matched_rows?0:1,
      items:[{matched_rows,scope:'team',windows:2,benefit_type_id:'benefit.stat_pct.atk'}]}
    const progress={revision:4,execution:{buff_coverage:coverage}}
    assert.equal(toolAdvice(active,'gs_candidate',{action:'progress'},progress),undefined)
    assert.equal(toolAdvice(active,'gs_candidate',{action:'diagnostics',request:{view:'buff_coverage'}},coverage),undefined)
    const page=replyPages().offer('session',null,'gs_candidate',coverage)
    assert.equal(page.items[0].matched_rows,matched_rows)
    assert.equal(page.selected_hit_rows,4)
  }
})

test('the board and energy check return targeted advice only for the working revision',()=>{
  const active={row:{task:{}},current:{},planning:()=>false,methods:['candidate.arrange','candidate.fill'],
    primary:{document:null,revision:4,phase:'rotation'}}
  const advice=(action,report,revision=4)=>toolAdvice(active,'gs_candidate',{action},{revision,...report})?.suggestion??''
  const edges={action_edges:{samples:[{character:'untrusted'}]}}
  assert.match(advice('arrange',edges),/action_edges/)
  assert.doesNotMatch(advice('arrange',edges,3),/action_edges/)
  assert.doesNotMatch(advice('arrange',edges),/untrusted/)
  const energy={energy_review:{without_group:{status:'shortfall',particle_removal:{digest:'untrusted'}}}}
  assert.match(advice('preflight',energy),/particle_removal/)
  assert.doesNotMatch(advice('preflight',energy),/untrusted/)
  assert.doesNotMatch(advice('preflight',energy,3),/particle_removal/)
  assert.equal(candidateGuide({methods:active.methods}).particle_removal,undefined)
  const guide=candidateGuide({methods:active.methods,features:['candidate.fill.particle_removal.v1']})
  assert.match(guide.particle_removal,/preview/)
  const procs={basis:'reviewed_hit_resource',acceptance_effect:'none',items:[
    {kind:'particles',critical_outcome:'critical',positive_damage:true,owner_presence:'frontline',actor:'untrusted'},
    {kind:'cooldown_restore',damage_type_id:'damage.elemental_skill',positive_damage:true,owner_presence:'frontline'}]}
  for(const stage of ['arrange','preflight']){
    const text=advice(stage,{weapon_trigger_review:procs})
    assert.match(text,/后台命中不触发/)
    assert.match(text,/元素战技/)
    assert.doesNotMatch(text,/untrusted/)
    assert.doesNotMatch(advice(stage,{weapon_trigger_review:procs},3),/weapon_trigger_review/)
    assert.doesNotMatch(advice(stage,{weapon_trigger_review:{...procs,basis:'unverified'}}),/weapon_trigger_review/)
  }
  assert.equal(guide.frontline_hits,undefined)
  const updated=candidateGuide({methods:active.methods,features:['candidate.preflight.weapon_triggers.v1',
    'candidate.inspect.frontline_hits.v1']})
  assert.match(updated.frontline_hits,/frontline_cooldown/)
  assert.match(updated.weapon_trigger_review,/暴击/)
})

test('first summary exposes observed samples before large collections, only for this task and run',()=>{
  const overflow=check({},{},{run_observations:{...notes,sequence_exhausted:{blocked:43}}})
  assert.match(overflow.suggestion,/43 次超出有限附着序列/)
  const report={items:Array.from({length:1000},()=>({text:'x'.repeat(128)})),...reply}
  const first=replyPages().offer('session',null,'gs_review_result',report)
  assert.deepEqual(first.run_observations,notes)
  const advice=check()
  assert.equal(advice.authority,'advisory_only')
  for(const word of ['14','attack_origins','icd_groups','buff_coverage','预叠','后台','nearest_credit'])
    assert.ok(advice.suggestion.includes(word))
  assert.ok(!advice.suggestion.includes('do not print'))
  assert.equal(check({waiting:true}),undefined)
  assert.equal(check({planning:()=>true}),undefined)
  assert.equal(check({primary:{...entry.primary,submitted:true}}),undefined)
  assert.equal(check({}, {run_id:'earlier'}),undefined)
  assert.equal(check({}, {document:'trial'}),undefined)
  for(const alt of [{view:'hits'},{offset:1},{artifact_sha256:null},{run_observations:null},
    {run_observations:{...notes,acceptance_effect:'unknown'}},
    {run_observations:{...notes,scope:'other'}}])assert.equal(check({},{},alt),undefined)
})
