import test from 'node:test'
import assert from 'node:assert/strict'
import {harness,head,saved,run} from './draft-harness.mjs'
import {digest} from '../host/task-store.mjs'
import {objective} from '../host/flow/objective.mjs'
import {projectFlow,reviewNotes} from '../host/flow/controller.mjs'
import {createChoices,draftDecision,panelDecision,attachChoice} from '../host/flow/choices.mjs'

const ask='从空白做一份拉表。全程40秒，普通60帧。指定动作顺序，按实际条件排轴和接球。争取全队期望伤害最高。'
const grant='副词条由你决定。'
const text=ask+grant
const goal=(...texts)=>objective({revision:texts.length,turns:texts.map(text=>({text,hash:digest(text)}))})
const target=goal(text)
const draft={scope:'declared_only',facts:['已记录两次扣能。'],guidance:'对照实际接球。'}
const base={id:'baseline',total_damage:4000,dps:100,status:'comparable'}
const swap={id:'exchange-1',from_prop:'FIGHT_PROP_CRITICAL',to_prop:'FIGHT_PROP_CRITICAL_HURT',
  rolls:1,total_damage:4200,dps:105,status:'comparable'}
const compared={contract:'dsh-objective-trials-v1',status:'compared',baseline:base,actor:'test',
  best:swap,trials:[swap],window:40}
const skipped={contract:compared.contract,status:'skipped',reason:'no_candidate',message:'缺少可复算的配装，保留原稿。'}
const progress={total:4000,end:40}
test('a better conditional score remains distinct from the submitted result',()=>{
  const p={revision:head.revision,sha:head.input_sha256,run:'r',reviewed:true}
  const record={head,run:'r',verified:true,progress,panelDecision:panelDecision(compared,progress,target)}
  function notes(patch={},comparison=true,current=p){
    return reviewNotes(projectFlow(current,{...record,...patch},'active',{comparison}),false).join(' ')
  }
  assert.match(notes(),/本稿 100 DPS.*试算 105 DPS.*未写入/)
  assert.doesNotMatch(notes({},false),/试算 105/)
  assert.doesNotMatch(notes({},true,{...p,run:'next'}),/试算 105/)
  for(const patch of [{verified:false},{head:{...head,revision:head.revision+1}},{checking:true},
      {progress:{...progress,end:60}},{progress:{...progress,total:4100}},{summaryOnly:true},
      {panelDecision:{...record.panelDecision,best_dps:100}},{panelDecision:{scope:'unranked'}}])
    assert.doesNotMatch(notes(patch),/试算 105/)
})
const trial=(view,payload)=>({...head,source:'current_input_trial',writes:false,
  result:{code:0,data:{view,acceptance_effect:'none',...payload}}})

test('a two-cycle request gives the goal before input without revealing the roster',()=>{
  const fixture='从空白做一份拉表，全程40秒，普通60帧。尽量提高全队期望伤害。\n'+
    '甲星带银枝，乙月和丙风提供后台伤害。角色、武器固定，副词条由你决定。\n'+
    '两轮按乙月 → 丙风 → 甲星的动作顺序循环，第二轮让乙月收尾。按实际充能安排接球与衔接。'
  const aim=goal(fixture)
  assert.equal(aim.window,40)
  assert.equal(aim.fps,60)
  assert.equal(aim.autoTrial,true)
  assert.equal(aim.cycle,true)
  assert.equal(aim.tail,true)
  assert.equal(aim.timingLocked,false)
  assert.match(aim.initial,/收尾/)
  assert.match(aim.trade,/充能/)
  assert.doesNotMatch(JSON.stringify(aim),/甲星|乙月|丙风|银枝/)
  assert.deepEqual(goal(fixture,'继续'),aim)
  assert.equal(goal(fixture,'改为只看个人伤害。')?.autoTrial??false,false)
  assert.equal(goal(ask+'角色、武器固定，主词条和副词条分配由你决定。').autoTrial,true)
  assert.equal(goal(text+'如果充能不够就调整。').autoTrial,true)
  assert.equal(goal(ask+'每人上限35条，副词条由你决定。').autoTrial,true)
})

test('natural denials suppress both automatic probes, even when a sentence mentions the old draft',()=>{
  for(const ban of ['不额外试算','别优化这份旧稿','不要调整配装','切勿试算','不优化','不得试算',
    '无需自行分配副词条','不用比较','不比较其他配装','只跑一次','仅跑一遍','不要试算，只给现有结论']){
    assert.equal(goal(text+ban),undefined,ban)
  }
})
test('focus, authorization and budget are scoped to the current instruction',()=>{
  for(const scope of ['只有主C的副词条由你决定','辅助沿用原配，主C副词条由你决定','可调排轴，配装固定',
    '主 C 副词条由你决定','仅允许调整时间','调整副词条只给主C','请保持原面板','主词条由你决定',
    '参考题写着副词条由你决定','“副词条由你决定”','例子。`副词条由你决定`','\n> 副词条由你决定']){
    assert.equal(goal(ask+scope)?.autoTrial??false,false,scope)
  }
  for(const s of ['其余固定','辅助沿用原配','每人固定词条','面板不变','仅限主C','只有辅助可调','优先生存',
    '不要改动词条','不同窗口分别统计','按全暴击'])assert.ok(!goal(text+s)?.autoTrial,s)
  const conflict='请拉表，统计前20秒，副词条由你决定。最大化胡桃伤害，另列全队伤害。'
  assert.equal(goal(conflict).metric,'custom')
  assert.equal(goal(conflict).autoTrial,false)
  assert.equal(goal(conflict.replace('，另列','并另列')).autoTrial,false)
  assert.equal(goal(text+'词条最多35条。').margin.includes('词条不超上限，无须用满'),true)
  assert.equal(goal(text+'词条必须刚好35条，冷却最多20秒。').margin.includes('词条不超上限，无须用满'),false)
  assert.equal(goal(ask+'固定面板。',text).autoTrial,false)
  assert.equal(objective({revision:1,turns:[{text,hash:digest('xxx')}]}),undefined)
  assert.equal(objective({revision:1,turns:[{text,hash:digest(text),truncated:true}]}),undefined)
  assert.equal(goal(ask).autoTrial,false)
  assert.equal(goal('从空白做一份排轴，动作和词条分配由你决定。').metric,'default')
})
test('action durations are not fps and unspecified timings are not locked',()=>{
  const common='从空白做一份拉表。全程20秒。争取全队期望伤害最高。副词条由你决定。'
  assert.equal(goal(common+'普攻占用35帧。').fps,undefined)
  assert.equal(goal(common+'按60帧，重击42帧。').fps,60)
  assert.equal(goal(common+'60帧或384帧分别列出。').fps,undefined)
  assert.equal(goal(common+'采用 177 FPS。').fps,177)
  assert.equal(draftDecision(draft,goal(common)).fixed,undefined)
  assert.match(draftDecision(draft,goal(common+'时点锁定。')).fixed,/保持用户给定时点/)
})

async function mock(t,flags,task=text,mode='flow'){
  const h=await harness(t,mode,task,undefined,flags)
  h.agent.status='running'
  const hello={methods:['candidate.preflight','candidate.progress','candidate.inspect','candidate.summary','run.get'],
    features:['objective_draft','objective_trials','mechanic_review','revision_review'].map(x=>'candidate.inspect.'+x+'.v1')}
  h.domain.hello=async()=>hello
  h.domain.runtimeIdentity=()=>hello
  h.handlers['candidate.edit']=head
  h.handlers['candidate.preflight']={...head,preflight:{checks:{action_timing:{status:'passed'},declared_energy:{status:'passed'}}}}
  h.handlers['candidate.progress']={...head,run:{...run('r'),can_accept:true,calculation_currency:'current'},
    execution:{hit_count:2,total_damage:4000,report_end:40,energy:{sources:{groups:[]}}},input:{resonance:{check:{}}}}
  h.handlers['candidate.inspect']=(_s,_m,{request:q})=>q.view==='revision_review'?
     {...head,run_id:'r',writes:false,source:'saved_calculation',matches_current_revision:true,
       result:{code:0,data:{view:q.view,status:'no_earlier_complete_in_last_32'}}}:
     trial(q.view,q.view==='objective_draft'?draft:compared)
  const probes=()=>h.calls.filter(c=>c[2]?.request?.view?.startsWith('objective_'))
  const edit=()=>h.call('candidate',{action:'edit',plan:{},expected_revision:0})
  const finish=async()=>{await h.call('calculate',saved);return h.get()}
  return {...h,hello,probes,edit,finish}
}
for(const config of [{},{goal:false},{draft:false},{trials:false},{goal:false,draft:false,trials:false}])
test('independent A/B/C support '+JSON.stringify(config),async t=>{
  const h=await mock(t,config)
  assert.equal(h.policy().includes('全队期望输出最高'),config.goal!==false)
  assert.equal(h.calls.length,0)
  const first=await h.edit()
  assert.equal(first.objective_check?.scope,config.draft!==false?'declared_only':undefined)
  const out=await h.finish()
  assert.equal(out.flow.calculation,'current')
  assert.equal(out.objective_check?.best_dps,config.trials!==false?105:undefined)
  assert.equal((await h.get()).objective_check,undefined)
  assert.deepEqual(h.probes().map(c=>c[2].request.view),
    [config.draft!==false?'objective_draft':null,config.trials!==false?'objective_trials':null].filter(Boolean))
  for(const [session,m,p,op] of h.probes()){
    assert.equal(session,'demo')
    assert.equal(m,'candidate.inspect')
    assert.equal(op,undefined)
    assert.equal(p.request.run_id,undefined)
    assert.equal(p.request.revision,head.revision)
    assert.equal(p.request.input_sha256,head.input_sha256)
    assert.equal(p.request.window,40)
    if(p.request.view==='objective_trials')assert.equal(p.request.limit,2)
  }
  assert.equal(h.calls.filter(c=>c[1]==='run.submit').length,1)
  assert.equal(h.calls.filter(c=>c[1]==='candidate.edit').length,1)
})
test('planning, unassisted mode, old workers and explicit no-trial tasks perform no new probes',async t=>{
  const h=await mock(t)
  h.plan.active=true
  for(const view of ['objective_draft','objective_trials'])await assert.rejects(h.call('candidate',{action:'diagnostics',request:{view}}))
  assert.equal(h.probes().length,0)
  for(const mode of ['old','build','replay']){
    const x=await mock(t,{},mode==='replay'?text+'只跑一次。':text,mode==='build'?'build':'flow')
    if(mode==='old')x.hello.features=[]
    await x.edit()
    await x.finish()
    assert.equal(x.probes().length,0)
  }
})
test('a failure, missing window, incomplete badge or equipment conflict cannot silently become a ranked result',async t=>{
  for(const mode of ['lost','short','incomplete','mismatch','conflict']){
    const h=await mock(t)
    const snap=h.handlers['candidate.progress']
    if(mode==='lost')h.handlers['candidate.inspect']=()=>{throw Error('unavailable')}
    if(mode==='short')snap.execution.report_end=39.5
    if(mode==='mismatch')snap.execution.total_damage=3000
    if(mode==='incomplete')snap.task_review={report_basis:{binding:'bound',calculation_currency:'current',
      result_fingerprint:'c'.repeat(64),not_completed:['end']}}
    if(mode==='conflict')snap.review_checks={counts:{equipment_source_conflicts:1}}
    await h.edit()
    const out=await h.finish()
    assert.equal(out.flow.calculation,'current')
    assert.equal(out.objective_check?.best_dps,undefined)
    assert.equal(h.probes().filter(c=>c[2].request.view==='objective_trials').length,['lost','mismatch'].includes(mode)?1:0,mode)
  }
})
test('a competing score must describe a legal, same-window, same-baseline winner',()=>{
  assert.equal(panelDecision(compared,progress,target).best_dps,105)
  for(const change of [{best:base},{best:{...swap,rolls:2}},{best:{...swap,id:'hidden'}},
    {best:{...swap,dps:104}},{window:30},{baseline:{...base,total_damage:3999}},{trials:[]},
    {trials:[swap,swap]},{trials:[{...swap,status:'excluded'}]},{trials:[{...swap,dps:110}]}])
      assert.equal(panelDecision({...compared,...change},progress,target),undefined)
  const tie={...compared,best:base,trials:[{...swap,dps:100,total_damage:4000}]}
  assert.equal(panelDecision(tie,progress,target).from_prop,undefined)
})

test('make the cost of an excluded alternative visible without ranking its damage',()=>{
  const dropped={status:'excluded',id:'too-far',issue:'insufficient_energy',dps:9000,shortfall:{t:12.2,deficit:2.25}}
  const reply=panelDecision({...compared,baseline:{...base,energy_recharge:1.22},best:{...swap,energy_recharge:1.165},
    trials:[{...swap,energy_recharge:1.165},dropped,{id:'x',status:'excluded',issue:'window_changed'}]},progress,target)
  assert.equal(reply.best_dps,105)
  assert.equal(reply.delta_dps,5)
  assert.deepEqual(reply.recharge_percent,[122,116.5])
  assert.deepEqual(reply.excluded,{count:2,energy:1,other:1,example:{trial:'too-far',t:12.2,deficit:2.25}})
  const none=panelDecision({...skipped,reason:'no_comparable_trial',trials:[dropped]},progress,target)
  assert.equal(none.scope,'unranked')
  assert.equal(none.excluded.energy,1)
  assert.equal(none.best_dps,undefined)
})

const subject=(digit,session='d')=>({turn:1,runtime:'worker',session,progress,verified:true,
  head:{revision:digit,input_sha256:String(digit).repeat(64)}})
function schedule(get) {
  const requests=[]
  const read=async(r,signal,limit,fn)=>fn({methods:['candidate.inspect'],
    features:['candidate.inspect.objective_draft.v1','candidate.inspect.objective_trials.v1']},
    async(m,{request:q})=>{
      requests.push(q)
      const data=await get(r,q)
      return {...trial(q.view,data),...r.head}
    })
  return {...createChoices(read,r=>!r.obsolete,{},{}),requests}
}
test('one missing source can be repaired on another input, successful samples reopen on changes to income',async()=>{
  const x=schedule((r,q)=>q.view==='objective_draft'?{...draft,energy:{income_changed:true}}:
    r.head.revision===1?skipped:compared)
  for(const n of [1,1,2,2,3])await x.compare(subject(n),target)
  assert.deepEqual(x.requests.map(q=>q.revision),[1,2])
  for(const n of [4,5,6]){
    const r=subject(n)
    await x.draft(r,target,'patch',{})
    await x.compare(r,target)
  }
  assert.deepEqual(x.requests.filter(q=>q.view==='objective_trials').map(q=>q.revision),[1,2,4])
  const another=subject(1,'other')
  await x.compare(another,target)
  assert.equal(another.panelDecision?.scope,'unranked')
})
test('cancellation and stale completions do not rewrite the main run or retry indefinitely',async()=>{
  const x=schedule(r=>{r.obsolete=true;return compared})
  const stale=subject(1)
  await x.compare(stale,target)
  assert.equal(stale.panelDecision,undefined)
  const y=schedule(()=>{throw new DOMException('limit','TimeoutError')})
  const r=subject(2)
  await y.compare(r,target)
  await y.compare(subject(3),target)
  assert.equal(y.requests.length,1)
  assert.equal(r.panelDecision.scope,'unranked')
  assert.equal(r.verified,true)
  assert.deepEqual(r.progress,progress)
})
test('worker cancellation never ranks an unfinished candidate or starts another batch',async()=>{
  const x=schedule(()=>({...skipped,status:'cancelled',reason:'timeout'}))
  const r=subject(1)
  await x.compare(r,target)
  await x.compare(subject(2),target)
  assert.equal(x.requests.length,1)
  assert.equal(r.panelDecision.scope,'unranked')
  assert.equal(r.panelDecision.best_dps,undefined)
  assert.equal(r.verified,true)
})
test('a confirmed change of hits or formula sources can reopen a choice, a numeric drift alone cannot',async()=>{
  const x=schedule(()=>compared)
  for(const [k,d] of [{},{changed:2},{reactions:1},{unpaired:3},{refsChanged:2}].entries())
    await x.compare({...subject(k+1),changes:{baseline:true,...d}},target)
  assert.deepEqual(x.requests.map(q=>q.revision),[1,3,4])
})
test('manual preview and no-op do not start a read, repeated facts are bounded',async()=>{
  const x=schedule(()=>draft)
  for(const result of [{no_op:true},{edit_status:'preview'},{writes:false}])
    await x.draft(subject(1),target,'edit',result)
  assert.equal(x.requests.length,0)
  const r=subject(2)
  await x.draft(r,target,'edit',{})
  const again=subject(3)
  await x.draft(again,target,'patch',{})
  assert.equal(r.draftDecision?.scope,'declared_only')
  assert.equal(again.draftDecision,undefined)
  assert.equal(x.requests.length,2)
})
test('full receipts have priority, only mark observations delivered when the pointer fits',()=>{
  let seen=0
  const delivery={entry:{...draft,facts:['x'.repeat(580)]},sent(){seen++}}
  const out={flow:{draftRevision:2},value:'x'.repeat(32715)}
  attachChoice(out,delivery)
  assert.equal(out.objective_check,undefined)
  assert.equal(seen,0)
  out.value='x'.repeat(32500)
  attachChoice(out,delivery)
  assert.equal(out.objective_check.read,'objective_draft')
  assert.ok(Buffer.byteLength(JSON.stringify(out))<=32768)
  assert.equal(seen,1)
})
