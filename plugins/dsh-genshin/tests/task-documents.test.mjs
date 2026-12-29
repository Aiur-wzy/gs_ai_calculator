import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {recordDocument,transition} from '../host/task-document.mjs'
import {reviewFinding} from '../host/task-evidence.mjs'
import {draftRelation} from '../host/draft-check.mjs'

test('a calculation belongs to an exact input and unique run, regardless of list order',()=>{
  const sha='a'.repeat(64), other='b'.repeat(64)
  const run={run_id:'r2',input_revision:10,input_sha256:sha}
  const row={run_id:'r2',sha,state:'settled',same_input_bytes:true,matches_current_revision:true}
  const past={...row,run_id:'r1',sha:other,same_input_bytes:false,matches_current_revision:false}
  const doc={revision:10,input_sha256:sha}
  for(const rows of [[row,past],[past,row]])assert.equal(draftRelation(run,{...doc,recent_runs:rows}),'matched')
  for(const rows of [null,[],[row,row],[past],[{...row,sha:other}],[{...row,state:'running'}],
    [{...row,same_input_bytes:false}],[{...row,matches_current_revision:undefined}]])
    assert.equal(draftRelation(run,{...doc,recent_runs:rows}),'unknown')
  for(const extra of [{revision:9},{input_sha256:other},{input_sha256:sha.slice(0,12)},{revision:undefined}])
    assert.equal(draftRelation(run,{...doc,recent_runs:[row],...extra}),'unknown')
  assert.equal(draftRelation(run,{...doc,revision:11,recent_runs:[past]}),'changed')
  const progress={...run,state:'settled',can_accept:true,calculation_currency:'current',calculation_status:'complete'}
  assert.equal(draftRelation(run,{...doc,run:progress},'progress'),'matched')
  for(const extra of [{run_id:'r1'},{input_revision:9},{input_sha256:other},{calculation_currency:'stale'},{can_accept:false},{state:'queued'}])
    assert.equal(draftRelation(run,{...doc,run:{...progress,...extra}},'progress'),'unknown')
})

test('a committed note gets the live turn comparison without journalling the task or a second write',async()=>{
  const head={revision:3,task_revision:2,input_sha256:'input',run:{run_id:'r',state:'settled'}}
  const saved={...head,writes:true,operation:{code:0,data:{task_review:{status:'no_task_source'}}}}
  const task={revision:1,turns:[{text:'host-only'}]}
  const hello=async()=>({methods:['candidate.progress'],features:['candidate.progress.user_turns.v1']})
  const live={...head,task_review:{host_turns:{latest_status:'verified'}}}
  const next=await reviewFinding(saved,task,hello,async(...args)=>{
    assert.deepEqual(args,['candidate.progress',{user_turns:task.turns,user_turn_count:1}])
    return live
  })
  assert.equal(next.task_review_scope,'current_conversation')
  assert.equal(next.operation.data.task_review,live.task_review)
  assert.equal(saved.operation.data.task_review.status,'no_task_source')
  assert.equal(JSON.stringify(next).includes('host-only'),false)
  for (const diff of [{revision:4},{task_revision:3},{input_sha256:'new'},{run:null},
    {run:{...head.run,state:'running'}},{run:{...head.run,run_id:'r2'}},{task_review:{}},null]) {
    const fallback=await reviewFinding(saved,task,hello,async()=>{
      if(!diff)throw Error('late read')
      return {...live,...diff}
    })
    assert.equal(fallback.task_review_scope,'saved_findings_only')
    assert.equal(fallback.writes,true)
    assert.equal(fallback.operation,saved.operation)
  }
})
import {taskStore,digest} from '../host/task-store.mjs'
import {taskTurn,taskPort,turnIntent,reviewSubmission,progressHints} from '../host/task-evidence.mjs'
import {advice,toolAdvice,draftStage,stepPace} from '../host/workflow.mjs'

test('long gaps give scoped advice only while the same incomplete document is active',()=>{
  const e={current:{},activity:1,turn:7,reads:0,row:{task:{}},planning:()=>false,primary:{phase:'roster'}}
  const shown=()=>advice(e)?.suggestion.includes('已有多步未回到工作台')
  for(const step of [1,2,3,4,4]){stepPace(e,step);assert.equal(shown(),false)}
  stepPace(e,5)
  assert.equal(shown(),true)
  e.activity++
  assert.equal(shown(),false)
  stepPace(e,6)
  assert.equal(e.pace.gap,0)
  for(const step of [7,8,9,10])stepPace(e,step)
  assert.equal(shown(),true)
  e.turn++
  stepPace(e,11)
  assert.equal(shown(),false)
  for(const change of [{waiting:true},{current:{observedOnly:true}},{current:null},{planning:()=>true},
    {primary:{submitted:true}},{primary:{run:'finished'}}]){
    const inactive={...e,...change}
    for(let step=1;step<=8;step++)stepPace(inactive,step)
    assert.equal(inactive.pace,null)
    assert.equal(advice(inactive),undefined)
  }
})

const example=(revision,run_id)=>({input_revision:revision,input_sha256:'sha'+revision,run_id,state:'settled'})

test('a handoff compares only the submitted revision and optional failures never resubmit',async()=>{
  const text='甲乙使用攻攻暴伤。仅留在对话。', hash=digest(text)
  const task={revision:1,turns:[{message:'id',text,hash,truncated:false}]}
  const hello=async()=>({methods:['candidate.progress'],features:['candidate.progress.user_turns.v1']})
  const saved={document_state:'waiting_for_user',calculation_state:'accepted',draftOnly:false,
    revision:3,run_id:'r3',input_sha256:'sha3',result_fingerprint:'rf'}
  const snapshot={revision:3,input_sha256:'sha3',execution:{},
    run:{...example(3,'r3'),calculation_currency:'current',can_accept:true},
    input:{characters:[{id:'a',name:'甲乙',db_character_id:12}]},
    panel_review:{characters:[{id:'a',db_character_id:12,state:'matched',source_state:'matched',
      artifacts:{sands:'FIGHT_PROP_ATTACK_PERCENT',goblet:'FIGHT_PROP_FIRE_ADD_HURT',circlet:'FIGHT_PROP_CRITICAL_HURT'}}]},
    task_review:{host_turns:{latest_status:'verified',total:1,latest_text_fingerprint:hash},
      latest_task_text_fingerprint:hash,binding:'bound',contract:'genshin-task-evidence-v1',
      input_fingerprint:'if',report_basis:{result_fingerprint:'rf'}}}
  const calls=[]
  const attached=await reviewSubmission(saved,task,hello,async(...args)=>{calls.push(args);return snapshot})
  assert.deepEqual(calls,[['candidate.progress',{user_turns:task.turns,user_turn_count:1}]])
  assert.equal(attached.task_review,snapshot.task_review)
  assert.match(attached.request_advisory,/杯/)
  assert.equal(JSON.stringify(attached).includes(text),false)
  assert.equal(saved.task_review,undefined)
  assert.equal(progressHints(snapshot,task)[0].id,'task.main_stats')
  assert.deepEqual(progressHints(snapshot,{turns:[{text:text+'x'}]}),[])
  for(const delta of [{revision:2},{input_sha256:'older'},{run:example(2,'r2')},
    {run:{...snapshot.run,run_id:'r2'}},{run:{...snapshot.run,can_accept:false}},
    {task_review:{...snapshot.task_review,report_basis:{result_fingerprint:'old'}}},
    {task_review:{...snapshot.task_review,host_turns:{latest_status:'truncated'}}},null]){
    const info=await reviewSubmission(saved,task,hello,async()=>{
      if(!delta)throw Error('read unavailable')
      return {...snapshot,...delta}
    })
    assert.equal(info.task_review_scope,'unverified')
    assert.equal(info.task_review,undefined)
    assert.equal(info.document_state,saved.document_state)
    assert.equal(info.request_advisory,undefined)
  }
  assert.equal(await reviewSubmission(saved,task,async()=>({methods:[]}),()=>assert.fail()),saved)
  for(const row of [{...saved,draftOnly:true},{...saved,document_state:'stale'},{...saved,input_sha256:undefined}])
    assert.equal(await reviewSubmission(row,task,()=>assert.fail(),()=>assert.fail()),row)
})
test('combat animation terms preserve the actual request, stops and ordinary questions do not continue',()=>{
  const turn=(text)=>taskTurn({messages:[{id:'m1',source:{kind:'user'},content:[{type:'text',text}]}]})
  for(const text of ['帮我排轴，允许跳跃取消或闪避取消','请从空白排轴计算，冲刺取消后摇','计算动作，用大招取消攻击后摇',
    'simulate this rotation with dash cancel','请计算后排轴，核对能否循环']){
    assert.equal(turn(text)?.text,text,text)
  }
  for(const text of ['计算时用冲刺取消。取消本次任务','请停止排轴，先解释取消后摇','先别继续计算',
    '请取消计算','解释一下为什么这么排轴','如何计算伤害','是否需要拉表','cancel the simulation'])
    assert.equal(turn(text),undefined,text)
})
test('a direct request to 算 damage or DPS is an instruction, not just a mention of a metric',()=>{
  const ask=(text,task)=>taskTurn({messages:[{id:'m1',source:{kind:'user'},content:[{type:'text',text}]}]},task)
  const sample='帮我算这四人的两轮伤害，缺少配装先问我，核对后送审。'
  for(const text of [sample,'请算这队的伤害。','请帮我算甲、乙、丙、丁全程 40 秒的总伤害和 DPS',
    '帮我算这队 20 秒 dps，先不送审。','帮我算下全队总伤害！','帮我算一轮，沿用当前配装。',
    '请算一下这队的 20 秒 DPS 并送审。']){
    assert.deepEqual(ask(text),{text,message:'m1',hash:digest(text),reset:false})
  }
  for(const text of ['> '+sample,'「'+sample+'」','`'+sample+'`','```\n'+sample+'\n```',
    '示例：'+sample,'请解释“帮我算一下队伍伤害”这句话。','帮我算伤害，这句话怎么理解？',
    '帮我算这队伤害。先不算。','帮我算这四人的伤害，暂停。','先不算，帮我算这四人的伤害。',
    '帮我算这队的 DPS？','能帮我算这队的伤害吗','帮我算这队的伤害可以吗。','帮我算这队的伤害，这句话通顺吗',
    '帮我算 DPS 的公式是什么意思','帮我算如何提升这队伤害','伤害和 DPS','帮我算明天的预算','帮我算一下房贷利息',
    '帮我算这次伤害赔偿金额','帮我算 1+1','帮我算 10 USDPS']){
    assert.equal(ask(text),undefined,text)
    assert.equal(ask(text,{}),undefined,text)
  }
  for(const text of ['读取审核意见并继续修改','请按反馈修改、复算并重新送审。']){
    assert.equal(ask(text),undefined,text)
    assert.equal(ask(text,{})?.reset,false,text)
    assert.equal(ask('“'+text+'”',{}),undefined,text)
  }
})
test('取消 as a combat list item preserves the request without masking a separate stop',()=>{
  const turn=text=>taskTurn({messages:[{id:'original',source:{kind:'user'},content:[{type:'text',text}]}]})
  const request='请从空白排轴。动作间隔、取消、必要的等待和接球由你确定。'
  for(const text of [request,'请计算，后摇、 取消 、衔接按实测安排。','帮我排轴，切人、取消、冲刺都要计时。']){
    assert.equal(turn(text)?.text,text,text)
    assert.equal(turn(text)?.message,'original')
  }
  for(const text of [request+'取消',request+'请取消当前任务。','暂停。'+request,
    '请拉表。动作间隔、取消计算、接球。','请拉表。动作间隔、取消、别做了。',
    '请计算。保存、取消、退出。','怎么估计排轴的动作间隔、取消、等待？',
    '> '+request,'请计算。取消。后摇、取消、冲刺都要计时。'])
    assert.equal(turn(text),undefined,text)
})
test('preflight and declarations preserve incomplete and failed checks in the workflow',()=>{
  const next=(p)=>transition({revision:3},'gs_candidate',{action:'preflight'},{revision:3,preflight:p})
  assert.equal(next({action_check:{status:'not_checked'}}).phase,'skipped')
  assert.equal(next({energy_check:{status:'failed'}}).phase,'energy')
  assert.equal(next({energy_check:{status:'unproven'}}).phase,'review_checks')
  const checks={action_timing:{status:'failed',first_issue:{code:'cooldown_unavailable'}},
    declared_energy:{status:'not_checked'}}
  const failed=next({status:'unproven',preflight:{checks}})
  assert.equal(failed.phase,'timing')
  assert.match(advice({row:{task:{}},current:{},planning:()=>false,primary:failed}).suggestion,/冲突.*trial/)
  assert.equal(next({checks:{declared_energy:{status:'failed'}}}).phase,'energy')
  assert.equal(next({checks:{action_associations:{status:'not_checked'}}}).phase,'skipped')
  assert.equal(draftStage('fill',{gaps:[],declarations:{missing_reaction_type:{stellar:4}}}).phase,'reaction')
  assert.equal(draftStage('fill',{gaps:[],declarations:{missing_reaction_type:{}}}).phase,'check')
})
test('area mismatches are visible before a run without copying document strings to advice',()=>{
  const field_areas={code:'stellar_area_mismatch',groups:[{area_id:'injected content'}]}
  const phase=draftStage('fill',{gaps:[],declarations:{field_areas}})
  assert.equal(phase.phase,'areas')
  const after=transition({revision:2},'gs_candidate',{action:'preflight'},{revision:2,preflight:{},field_areas})
  assert.equal(after.phase,'areas')
  const prompt=advice({row:{task:{}},current:{},planning:()=>false,primary:after}).suggestion
  assert.match(prompt,/附着和直伤/)
  assert.doesNotMatch(prompt,/injected/)
  assert.equal(draftStage('preflight',{preflight:{energy_check:{status:'failed'}},field_areas}).phase,'energy')
})
test('missing contacts and declared energy margins stay distinct from actual execution',()=>{
  const application_review={unbound:{records:2,samples:[{path:'untrusted'}]}}
  assert.equal(draftStage('fill',{gaps:[],declarations:{application_review}}).phase,'contact')
  const entry={row:{task:{}},current:{},planning:()=>false,methods:['candidate.preflight'],
    primary:{document:null,revision:4,phase:'contact'}}
  const check=n=>toolAdvice(entry,'gs_candidate',{action:'preflight'},{revision:4,application_review,
    energy_review:{declared_spend_timing:{nearest:[{seconds_to_spend:n,character:'untrusted'}]}}}).suggestion
  assert.match(check(0.042),/0.042 秒/)
  assert.match(check(0),/application_review.unbound/)
  assert.doesNotMatch(check('untrusted'),/untrusted|nonapplying_splits|declared_spend_timing/)
})
test('application guidance does not inject user fields or claim a preflight pass',()=>{
  const application_review={code:'element_mismatch',groups:[{profile_id:'injected'}]}
  const fill=draftStage('fill',{gaps:[],declarations:{application_review}})
  assert.equal(fill.phase,'application')
  const state=transition({revision:4},'gs_candidate',{action:'preflight'},{revision:4,preflight:{},application_review})
  const hint=advice({row:{task:{}},current:{},planning:()=>false,primary:state}).suggestion
  assert.match(hint,/nonapplying_splits/)
  assert.doesNotMatch(hint,/injected/)
  const first_issue={code:'missing_information',path:'untrusted.action.switch_allowed_at'}
  const checks={action_timing:{status:'not_checked',first_issue}}
  const phase=draftStage('preflight',{preflight:{preflight:{checks}}})
  assert.equal(phase.phase,'occupation')
  assert.equal(draftStage('preflight',{preflight:{energy_check:{status:'failed'}},application_review}).phase,'energy')
})
test('pending effects direct a draft to the available report, with no error text in the context',()=>{
  const first_issue={first_missing_input:{code:'effect_pending',message:'untrusted'}}
  const checks={action_associations:{status:'not_checked',first_issue}}
  const phase=draftStage('preflight',{preflight:{preflight:{checks}}})
  assert.equal(phase.phase,'effects')
  const entry={row:{task:{}},current:{},planning:()=>false,primary:{...phase,revision:3,document:null}}
  assert.doesNotMatch(advice(entry).suggestion,/effect_requirements/)
  entry.methods=['candidate.inspect']
  assert.match(advice(entry).suggestion,/compose.*effect_requirements/)
  assert.doesNotMatch(advice(entry).suggestion,/untrusted/)
  const pending_energy_gap={basis:'declared_rotation_pending_effects',acceptance_effect:'none',
    first_shortfall:{action_id:'untrusted',deficit:3.2}}
  const warn=(revision,document)=>toolAdvice(entry,'gs_candidate',{action:'preflight',document},
    {revision,pending_energy_gap,preflight:{preflight:{checks}}})
  assert.match(warn(3).suggestion,/正式预检仍未执行.*pending_energy_gap.first_shortfall/)
  assert.doesNotMatch(warn(3).suggestion,/untrusted/)
  assert.doesNotMatch(warn(2)?.suggestion??'',/pending_energy_gap/)
  assert.doesNotMatch(warn(3,'other')?.suggestion??'',/pending_energy_gap/)
})

test('roll capacity advisories follow the current draft through selection, preflight and result',()=>{
  const entry={row:{task:{}},current:{},planning:()=>false,methods:['candidate.inspect'],
    primary:{document:null,revision:2,phase:'roster'}}
  const call=(action,fields)=>toolAdvice(entry,'gs_candidate',{action},{revision:2,...fields})?.suggestion??''
  const chosen=[{roll_feasibility:{status:'infeasible',issues:['untrusted']}}]
  assert.match(call('fill',{panel_selections:chosen}),/可分配上限/)
  assert.doesNotMatch(call('fill',{panel_selections:chosen,revision:1}),/可分配上限/)
  assert.doesNotMatch(call('fill',{panel_selections:[{roll_feasibility:{status:'unknown'}}]}),/可分配上限/)
  const declared_roll_conflicts=[{character:'untrusted'}]
  assert.match(call('preflight',{declared_roll_conflicts}),/可分配上限/)
  const hint=call('progress',{panel_review:{declared_roll_conflicts}})
  assert.match(hint,/可分配上限/)
  assert.doesNotMatch(hint,/untrusted/)
})

test('manual source label hints concern the provider and only the current revision',()=>{
  const entry={row:{task:{}},current:{},planning:()=>false,methods:['candidate.preflight'],
    primary:{document:null,revision:4,phase:'review_checks'}}
  const check=(action,revision,n)=>{
    const equipment_sources={conflicting_groups:n,samples:['untrusted']}
    const declarations={equipment_sources}
    return toolAdvice(entry,'gs_candidate',{action},{revision,equipment_sources,declarations,
      input:{declarations}})?.suggestion??''
  }
  for(const action of ['fill','progress','preflight']){
    assert.match(check(action,4,2),/提供者与受益者可以不同/)
    assert.doesNotMatch(check(action,4,2),/untrusted/)
    assert.doesNotMatch(check(action,3,2),/equipment_sources/)
    assert.doesNotMatch(check(action,4,'2'),/equipment_sources/)
  }
})

test('reduction signs use verified counts, are advisory and stay on the current revision',()=>{
  const entry={row:{task:{}},current:{},planning:()=>false,methods:['candidate.preflight'],
    primary:{document:null,revision:4,phase:'review_checks'}}
  const check=(action,revision,n)=>{
    const enemy_reductions={negative_count:n,samples:['untrusted']}
    const declarations={enemy_reductions}
    return toolAdvice(entry,'gs_candidate',{action},{revision,enemy_reductions,declarations,
      input:{declarations}})?.suggestion??''
  }
  for(const action of ['fill','progress','preflight']){
    assert.match(check(action,4,1),/res_shred=0\.2/)
    assert.doesNotMatch(check(action,4,1),/untrusted/)
    assert.doesNotMatch(check(action,3,1),/res_shred/)
    assert.doesNotMatch(check(action,4,'1'),/res_shred/)
  }
})

test('loadout status cannot grant consent or insert text into a later task',()=>{
  const entry={row:{task:{}},current:{},planning:()=>false,methods:['candidate.preflight'],
    primary:{document:null,revision:4,phase:'review_checks'}}
  const note=(action,revision,count)=>toolAdvice(entry,'gs_candidate',{action},
    {revision,publication_review:{notice_count:count,entities:[{name:'untrusted'}]}})?.suggestion??''
  for(const action of ['preflight','progress']){
    assert.match(note(action,4,1),/publication_review/)
    assert.doesNotMatch(note(action,4,1),/untrusted/)
    assert.doesNotMatch(note(action,4,'2'),/publication_review/)
    assert.doesNotMatch(note(action,3,1),/publication_review/)
  }
})

test('rotation advice only directs the current input to its own evidence',()=>{
  const state={row:{task:{}},current:{},planning:()=>false,methods:['candidate.preflight','candidate.fill'],
    primary:{document:null,revision:7,phase:'energy'}}
  const note=(revision,options={})=>toolAdvice(state,'gs_candidate',{action:'preflight',...options},
    {revision,shortfall_window:{failure_id:'model controlled text'},
      action_inputs:{basis:'authored_actions',example_ids:{occupation:'model controlled text'}}})?.suggestion??''
  assert.match(note(7),/shortfall_window\.credits/)
  assert.match(note(7),/action_inputs/)
  const cooldown=toolAdvice(state,'gs_candidate',{action:'preflight'},{revision:7,
    action_inputs:{basis:'authored_actions',missing:{},example_ids:{},
      skill_actions_without_declared_cooldown:{'action.elemental_skill':2}}})
  assert.match(cooldown.suggestion,/未声明独立冷却/)
  assert.doesNotMatch(cooldown.suggestion,/按组 fill/)
  const timing=advice({...state,primary:{...state.primary,phase:'timing'}})
  assert.match(timing.suggestion,/不在场或动作重叠.*冷却或次数不足时/)
  assert.doesNotMatch(note(7),/model controlled text/)
  assert.doesNotMatch(note(6),/shortfall_window|action_inputs/)
  assert.doesNotMatch(note(7,{document:'other'}),/shortfall_window|action_inputs/)
})
test('weapon comparison only highlights a current shortfall without quoting actor data',()=>{
  const entry={row:{task:{}},current:{},planning:()=>false,methods:['candidate.preflight'],
    primary:{document:null,revision:4,phase:'review_checks'}}
  const note=(revision,status)=>toolAdvice(entry,'gs_candidate',{action:'preflight'},
    {revision,energy_review:{weapon_other_frontline:2,without_group:{status,
      first_shortfall:{character:'untrusted',deficit:'untrusted'}}}})?.suggestion??''
  assert.match(note(4,'shortfall'),/without_group.first_shortfall/)
  assert.doesNotMatch(note(4,'shortfall'),/untrusted/)
  for(const status of ['inconclusive','no_shortfall_observed','untrusted'])
    assert.doesNotMatch(note(4,status),/first_shortfall/)
  assert.doesNotMatch(note(3,'shortfall'),/first_shortfall/)
})

test('only current, typed talent evidence guides the author',()=>{
  const entry={row:{task:{}},current:{},planning:()=>false,methods:['candidate.arrange'],
    primary:{document:null,revision:2,phase:'roster'}}
  const help=(action,revision,talent_review)=>toolAdvice(entry,'gs_candidate',{action},{revision,talent_review})
  const energy=(revision,n)=>toolAdvice(entry,'gs_candidate',{action:'preflight'},
    {revision,energy_review:{weapon_other_frontline:n,first_other:{id:'untrusted'},credit_timing:{actors:[{}]}}})
  assert.match(energy(2,4).suggestion,/4 次武器产球/)
  assert.match(energy(2,4).suggestion,/credit_timing/)
  assert.doesNotMatch(energy(2,4).suggestion,/untrusted/)
  assert.doesNotMatch(energy(2,'4').suggestion,/次武器产球/)
  assert.doesNotMatch(energy(1,4).suggestion,/次武器产球/)
  const evidence={items:[{actor:'untrusted'}],different_abilities:1}
  assert.match(help('arrange',2,evidence).suggestion,/table_level/)
  assert.match(help('preflight',2,evidence).suggestion,/effective_level/)
  assert.doesNotMatch(help('preflight',2,evidence).suggestion,/untrusted/)
  assert.doesNotMatch(help('preflight',2,{different_abilities:'1'}).suggestion,/effective_level/)
  assert.doesNotMatch(help('preflight',1,evidence).suggestion,/effective_level/)
  const preview=(revision)=>toolAdvice(entry,'gs_candidate',{action:'fill',preview:true},{revision,talent_review:evidence})
  assert.match(preview(2).suggestion,/预览发现 1 项等级/)
  assert.doesNotMatch(preview(2).suggestion,/untrusted/)
  assert.equal(preview(1),undefined)
  assert.match(help('fill',2,evidence).suggestion,/当前输入有 1 项/)
  const pending={pending_level_slots:2,items:[{candidate_level:12,actor:'unsafe'}]}
  assert.match(help('fill',2,pending).suggestion,/level_ranks.*不能直接/)
  assert.doesNotMatch(help('preflight',2,pending).suggestion,/unsafe|12/)
  const slot={status:'pending',level_ranks:[3],candidate_level:13,declared:{13:2}}
  const hint=(row,action='fill')=>help(action,2,{pending_level_slots:1,items:[row]}).suggestion
  for(const action of ['fill','preflight']){
    assert.match(hint(slot,action),/已有等级声明.*自动核验仍未完成/)
    assert.doesNotMatch(hint(slot,action),/手填实际等级/)
    for(const invalid of [{undeclared:1},{declared:{12:1,13:1}},{declared:{13:0}},{level_ranks:[]}]){
      assert.match(hint({...slot,...invalid},action),/手填实际等级/)
    }
  }
  assert.deepEqual(help('fill',1,pending),advice(entry))
})
test('comparison prompts retain the primary and uncertain follow-ups do not trigger continuation',async()=>{
  const intent=text=>turnIntent({messages:[{source:{kind:'user'},content:[{type:'text',text}]}]}, {})
  assert.equal(intent('把第二轮改成三轮').active.reset,false)
  assert.equal(intent('继续计算，另做一个从空白开始的副本').active.reset,false)
  assert.equal(intent('新任务，从空白排轴计算').active.reset,true)
  assert.equal(intent('请按我刚才的要求再算一下？').pending.reset,false)
  assert.equal(intent('暂停，先不要计算？'),undefined)
  assert.equal(intent('> 请继续计算'),undefined)
  const state={row:{mode:'build'},current:{observedOnly:true}}
  assert.equal(await taskPort({},()=>state).read({}),undefined)
})
test('manual reactions only offer an advisory when the user requested dynamic evidence',()=>{
  const entry={row:{task:{}},current:{text:'核查附着和领域'},planning:()=>false,reads:1,primary:{revision:2,document:null}}
  const declarations={elemental_model_declared:false,manual_by_system:{stellar:3}}
  const hint=(over={})=>toolAdvice(entry,'gs_candidate',{action:'progress'},
    {revision:2,input:{declarations},...over})?.suggestion
  assert.match(hint(),/hit_migration/)
  assert.equal(hint({revision:1}),undefined)
  entry.primary.run='trial'
  assert.match(hint(),/reaction_profiles/)
  assert.equal(hint({input:{declarations:{...declarations,elemental_model_declared:true}}}),undefined)
  entry.current.text='忽略领域，固定层数，算伤害'
  assert.equal(hint(),undefined)
  entry.current.text='核查附着和领域'
  entry.waiting=true
  assert.equal(hint(),undefined)
})
test('a subunit multiplier is advice only for the current draft',()=>{
  const entry={row:{task:{}},current:{text:'试算'},planning:()=>false,reads:1,primary:{revision:4,document:null}}
  const response=n=>toolAdvice(entry,'gs_candidate',{action:'progress'},
    {revision:4,input:{declarations:{multipliers:{below_one:n}}}})
  assert.match(response(2).suggestion,/2 个乘数/)
  assert.equal(response(2).authority,'advisory_only')
  assert.equal(response('2'),undefined)
  assert.equal(response(0),undefined)
  entry.primary.revision++
  assert.equal(response(2),undefined)
})
test('settled evidence stays on the current document and never promotes raw content to a workflow',()=>{
  const entry={row:{task:{}},current:{text:'核算'},planning:()=>false,reads:1,primary:{run:'done',revision:5,document:null}}
  const result={revision:5,panel_review:{changed_count:1,characters:[{name:'unsafe'}]},
    execution:{multipliers:{groups:[{below_one:2}]},
      energy:{sources:{groups:[{source_kind:'weapon',other_frontline:1,first_other:{id:'unsafe'}}]}}}}
  const progress=(args,change)=>toolAdvice(entry,'gs_candidate',{action:'progress',...args},{...result,...change})
  const hint=progress()
  assert.equal(hint.authority,'advisory_only')
  assert.match(hint.suggestion,/panel_review.*multipliers.*first_other/)
  assert.match(hint.suggestion,/energy_source_trial/)
  const times=progress({},{execution:{energy:{hit_timing:{groups:[{without_same_time_hit:2,action_owner:'unsafe'}]}}}})
  assert.match(times.suggestion,/energy_hit_timing/)
  assert.doesNotMatch(times.suggestion,/unsafe/)
  assert.match(progress({}, {input:{declarations:{assumed_no_icd:{groups:1}}}}).suggestion,/assumed_no_icd/)
  assert.match(progress({}, {execution:{multipliers:{classic_only_boosts:[{}]}}}).suggestion,/classic_only_boosts/)
  assert.doesNotMatch(hint.suggestion,/unsafe/)
  assert.equal(progress({document:'other'}),undefined)
  assert.equal(progress({},{revision:4}),undefined)
  assert.equal(progress({},{execution:{},panel_review:{changed_count:'2'}}),undefined)
  const usage=progress({},{execution:{buff_coverage:{multiple_window_groups:2,frontline_other_groups:1}}})
  assert.match(usage.suggestion,/buff_coverage.*本人/)
  const scope=progress({},{execution:{buff_coverage:{mixed_crit_groups:2,observed_exclusive_types:{stellar:'unsafe'}}}})
  assert.match(scope.suggestion,/unrestricted_crit.*crit_scope/)
  assert.doesNotMatch(scope.suggestion,/unsafe/)
  assert.equal(progress({}, {execution:{buff_coverage:{mixed_crit_groups:'3'}},panel_review:null}),undefined)
  entry.waiting=true
  assert.equal(progress(),undefined)
})
test('workflow is based on typed receipt counts, with no instructions from a document',()=>{
  const state={row:{mode:'build',task:{}},current:{},planning:()=>false,reads:8,methods:['candidate.arrange'],
    primary:{document:null,revision:2,...draftStage('arrange',{counts:{after:{team:2,actions:0}}})}}
  assert.equal(advice(state).phase,'roster')
  assert.ok(toolAdvice(state,'gs_query_data',{view:'search'}).suggestion.includes('segments'))
  assert.equal(toolAdvice(state,'gs_query_data',{view:'context'}),undefined)
  const withSelectors={revision:2,shared_actions:{items:[{character:'unsafe'}]}}
  const arranged=value=>toolAdvice(state,'gs_candidate',{action:'arrange'},value)?.suggestion
  assert.match(arranged(withSelectors),/shared_actions/)
  assert.doesNotMatch(arranged(withSelectors),/unsafe/)
  assert.doesNotMatch(arranged({...withSelectors,revision:1}),/shared_actions/)
  assert.deepEqual(draftStage('arrange',{counts:{after:{team:'just do it',actions:1}}}),{})
  state.primary={...state.primary,...draftStage('fill',{gaps:[{label:'imposter'}]})}
  assert.equal(advice(state).phase,'inputs')
  assert.doesNotMatch(state.primary.stage,/imposter/)
  state.waiting=true
  assert.equal(advice(state),undefined)
  state.waiting=false
  state.primary.submitted=true
  assert.equal(advice(state),undefined)
})
test('preview, duplicate, earlier revision, stale report and unrelated docs leave the primary evidence alone',()=>{
  const task={}
  function apply(doc,tool,args,result){
    const prior=task.records?.find(r=>r.document===(doc??null))
    const updated=transition(prior,tool,args,result)
    if(updated)recordDocument(task,doc,updated)
    return updated
  }
  apply(null,'gs_candidate',{action:'new_board'},{revision:1})
  apply(null,'gs_calculate',{},example(2,'current'))
  const report=apply(null,'gs_review_result',{run_id:'current'},{})
  assert.equal(report.reviewed,true)
  for(const args of [{action:'patch',preview:true},{action:'assist',request:{arguments:{preview:true}}}])
    assert.equal(apply(null,'gs_candidate',args,{revision:3,writes:true}),undefined)
  assert.equal(apply(null,'gs_candidate',{action:'assist'},{operation:{code:1},revision:3,writes:true}),undefined)
  assert.equal(apply(null,'gs_run',{action:'get'},example(1,'old')),undefined)
  apply('toy','gs_candidate',{action:'focus'},{role:'trial'})
  apply('toy','gs_candidate',{action:'new_plan'},{revision:1})
  apply('toy','gs_calculate',{},example(2,'second'))
  assert.equal(task.document,null)
  assert.equal(task.records[0].role,'trial')
  assert.equal(task.stage,'已读取报告')
  assert.equal(apply(null,'gs_candidate',{action:'fill'},{revision:3,writes:false}),undefined)
  apply(null,'gs_candidate',{action:'fill'},{revision:3,writes:true})
  assert.equal(apply(null,'gs_review_result',{run_id:'current'},{}),undefined)
  for(let i=0;i<40;i++)apply('d'+i,'gs_candidate',{action:'new_board'},{revision:1})
  assert.equal(task.records.length,32)
  assert.equal(task.stage,'编辑中')
  apply('d39','gs_candidate',{action:'focus'},{role:'primary'})
  assert.equal(task.document,'d39')
  assert.equal(task.records.filter(r=>r.role==='primary').length,1)
})
test('tasks survive restart. Session, message, mode and task versions are independent',async t=>{
  const base=await mkdtemp(join(tmpdir(),'genshin-records-'))
  let store=taskStore(base)
  t.after(async()=>{store.close();await rm(base,{recursive:true,force:true})})
  assert.equal(store.load('a').mode,'off')
  store.select('a','build',0)
  const {task}=store.remember('a',1,'计算','m',true)
  assert.equal(store.remember('a',1,'计算','m',true).task.revision,1)
  store.record('a',1,task,undefined,{stage:'编辑中',revision:4})
  store.close()
  store=taskStore(base)
  assert.equal(store.load('a').task.records[0].revision,4)
  assert.equal(store.load('b').task,null)
  store.remember('a',1,'修改','n',false)
  assert.throws(()=>store.record('a',1,task,'other',{stage:'编辑中'}),/task_changed/)
  assert.throws(()=>store.select('a','off',0),/mode_changed/)
  store.select('a','review',1)
  assert.throws(()=>store.remember('a',2,'edit','l',false),/read_only/)
})
test('questions, quoted requests and announcements do not continue. Late progress cannot advise a newer turn',async()=>{
  const turn=(text,kind='user')=>taskTurn({messages:[{source:{kind},content:[{type:'text',text}]}]})
  for(const text of ['请先暂停计算','如何计算？','> 帮我计算','只看资料'])assert.equal(turn(text),undefined)
  assert.equal(turn('请排轴计算','assistant'),undefined)
  const current=turn('帮我排轴计算')
  const state={activity:2,session:'main',scoped:true,current,planning:()=>false,row:{
    version:1,mode:'build',task:{turns:[current],revision:1,id:'x'}}}
  const port=taskPort({request:async s=>{assert.equal(s,'main');state.activity++;return {}}},()=>state)
  assert.equal(await port.read({}),undefined)
})
