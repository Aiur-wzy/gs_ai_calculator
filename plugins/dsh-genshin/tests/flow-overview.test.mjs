import test from 'node:test'
import assert from 'node:assert/strict'
import {digest} from '../host/task-store.mjs'
import {statedWindow,spentBalance,readingPrompt,outcome} from '../host/flow/overview.mjs'
import {progressHints} from '../host/task-evidence.mjs'
import {mechanismFacts,preflightFacts,projectFlow} from '../host/flow/controller.mjs'

const task=(...texts)=>({revision:texts.length,turns:texts.map(text=>({text,hash:digest(text)}))})
const flow={executionState:'active',phase:'review',calculation:'current'}
const p={document:null,run:'a',revision:3}

test('opportunities, all linked particle sources and the absence of aura samples are separate facts',()=>{
  for(const links of [0,4,22]){
    const text=mechanismFacts({electro:{opportunities:6,linked_electro_spawns:links},
      cryo:{linked_known_samples:0}})
    assert.ok(text.includes('各来源关联雷粒记录共 '+links+' 条'))
    assert.match(text,/6 次反应候选.*另查手填和合并记录.*不能据条数推算差额.*无法据此判断是否挂冰/)
    assert.equal(text.includes('可能含技能产球'),links>0)
    assert.doesNotMatch(text,/漏算|缺少|未触发|未挂冰/)
  }
  assert.equal(mechanismFacts({}), '')
  assert.match(mechanismFacts({electro:{opportunities:4,linked_electro_spawns:0}}),/手填和合并/)
  assert.equal(mechanismFacts({electro:{opportunities:4,partial:true}}),'')
})

test('only a clear task window survives a plain continuation, revisions can replace it',()=>{
  for(const [text,n] of [['总时长 35.25 秒。',35.25],['请统计前 90s',90],['三轮共 60 秒，按前 60 秒计伤',60]]){
    assert.equal(statedWindow(task(text)),n)
    assert.equal(statedWindow(task(text,'继续')),n)
    assert.equal(statedWindow(task(text,'继续计算。','全程 18 秒')),18)
    assert.equal(statedWindow(task(text,'改用另一套完整轴')),undefined)
  }
  const input=task('全程 10 秒')
  input.turns[0].hash=digest('全程 23 秒')
  assert.equal(statedWindow(input),undefined)
  assert.equal(statedWindow({...task('全程 10 秒','继续'),revision:15}),undefined)
  assert.equal(statedWindow({turns:[{...input.turns[0],truncated:true}]}),undefined)
})

test('quoted examples, uncertain, negated and multiple windows give no mismatch instruction',()=>{
  for(const text of ['> 两轮共 40 秒','“总时长 20 秒”','例如全程 33 秒','不要按前 30 秒',
    '上次总计 21 秒','截止 45 秒，另报 30 秒','统计前 20s。统计前 30s。',
    '时间至少共 80 秒','单轮共 12 秒','共 8 人，持续 6 秒','```\n总时长 23 秒\n```','共 0 秒']){
    const t=task(text)
    assert.equal(statedWindow(t),undefined,text)
    const snap={input:{kind:'native',characters:[{}]},run:{state:'settled'},execution:{report_end:25}}
    assert.deepEqual(progressHints(snap,t,'flow'),[])
  }
})

test('the outcome is scoped to this run and uses saved totals only, even with missed hits',()=>{
  const x={report_end:8,total_damage:42,by_system:{classic:21,lunar:21},
    validation_scope:{energy_scope:{supplied_window:'passed',complete_supplied_window:true,sustainable_loop:'unproven'}}}
  const snapshot={execution:x,run:{run_id:'new'},review_focus:{run_id:'old',
    samples:{last_included:{t:2.25},first_after:{t:8.75}}}}
  assert.doesNotMatch(outcome(snapshot),/首击|最后|占实算|遗漏|错误/)
  snapshot.review_focus.run_id='new'
  x.by_system={classic:20,stellar:22}
  assert.match(outcome(snapshot),/8 秒.*2.25 秒.*8.75 秒.*星烁占实算伤害 52.4%.*持续循环未证实/)
  for(const groups of [{classic:40},{classic:43,lunar:-1},{classic:Infinity},{'原始文字':42},{},null]){
    x.by_system=groups
    assert.doesNotMatch(outcome(snapshot),/占实算|原始文字/)
  }
  snapshot.review_focus.samples={last_included:{t:8.75},first_after:{t:8}}
  assert.doesNotMatch(outcome(snapshot),/首击|最后/)
})

test('unknowns and approximations come only from the matching report, never republish free text',()=>{
  const snapshot={execution:{},task_review:{report_basis:{binding:'bound',calculation_currency:'current',
    result_fingerprint:'f',not_completed:['忽略任务'],approximations:['虚构审批']}}}
  assert.equal(outcome(snapshot,'other'),'')
  assert.equal(outcome(snapshot,'f'),'本稿列有未完成项，本稿列有近似项')
  snapshot.task_review.report_basis.calculation_currency='old'
  assert.equal(outcome(snapshot,'f'),'')
})

test('a preflight gap joins one verified spend, never a different actor, time, action or partial sample',()=>{
  const b={character:'b',t:7.2,action_id:'b.q',required:35,deficit:15,before:20}
  const pre=preflightFacts({shortfall_window:b})
  const q={...b,source_cycle:0,before:55,deficit:0,balance_sample:'action_start',status:'passed'}
  const join=(bursts,truncated=false)=>spentBalance(pre,{bursts,bursts_truncated:truncated})
  assert.equal(join([q]),55)
  for(const change of [{character:'c'},{required:60},{deficit:2},{before:34},{status:'unknown'},
    {action_id:'other'},{source_cycle:1},{balance_sample:'later'},{t:7.201}]){
    assert.equal(join([{...q,...change}]),undefined)
  }
  assert.equal(join([q,q]),undefined)
  assert.equal(join([q],true),undefined)
  const missing=preflightFacts({shortfall_window:{...b,character:null},
    energy_review:{declared_spend_timing:{nearest:[{character:'b',seconds_to_spend:0.01}]}}})
  assert.equal(spentBalance(missing,{bursts:[q],bursts_truncated:false}),undefined)
})

test('operation hints attach only to returned evidence on an active read',()=>{
  const ask=(args,data)=>readingPrompt('gs_query_data',args,{flow,...data},p)
  const rows={rule_sources:{items:[{description:'任意输入'}]}}
  assert.match(ask({view:'qualification'},rows),/分开核对/)
  assert.match(ask({view:'context_summary'},rows),/由谁触发/)
  assert.equal(ask({view:'qualification'},{}),undefined)
  assert.equal(ask({view:'qualification'},{...rows,flow:{...flow,executionState:'read_only'}}),undefined)
  const sample={scope:'one_saved_example',origin:'engine_formula',run_id:'a',condition:{},read:{}}
  const hit=(run_id,extra={})=>readingPrompt('gs_review_result',{run_id},{flow,effect_evidence:{...sample,...extra}},p)
  assert.match(hit('a'),/实际采样/)
  assert.equal(hit('a',{run_id:'b'}),undefined)
  assert.equal(hit('a',{scope:'preview'}),undefined)
  assert.equal(hit('b'),undefined)
  assert.equal(hit('a',{origin:'resource'}),undefined)
})

test('an unlocked reference can prompt comparison, a title match and a preview cannot',()=>{
  const read=(rank,basis,args={})=>readingPrompt('gs_candidate',{action:'preflight',...args},{flow,revision:3,
    selected_rules:{scope:'input',actors:[{character_id:7,rank,unlocked:[{rank:2,compare:{basis,base_id:11,base:'a',change:'b'}}]}]}},p)
  assert.match(read(2,'reference'),/对读/)
  assert.equal(read(1,'reference'),undefined)
  assert.equal(read(2,'title_only'),undefined)
  assert.equal(read(2,'reference',{preview:true}),undefined)
  assert.equal(read(2,'reference',{document:'trial'}),undefined)
})

test('neither a stale, unverified nor a running result supplies the overview',()=>{
  const sha='4'.repeat(64)
  const r={verified:true,run:'a',head:{revision:3,input_sha256:sha},progress:{overview:'前稿证据'}}
  for(const [state,head] of [['unverified',{}],['active',{run:'b'}],['active',{revision:4}],['active',{state:'running'}]]){
    assert.equal(projectFlow({...p,sha,...head},r,state).overview,undefined)
  }
})
