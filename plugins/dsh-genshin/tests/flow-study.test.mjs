import test from 'node:test'
import assert from 'node:assert/strict'
import {harness,head} from './draft-harness.mjs'
import {studyConfig,studyCapabilities,supportsMechanics} from '../host/flow/study.mjs'
import {pilotParams,splitPilots} from '../host/flow/pilot-capture.mjs'
import {withPilotHint} from '../host/flow/pilot-hints.mjs'
import {candidateGuide} from '../host/guide.mjs'
import {readSkill,registerSkill} from '../host/skill.mjs'
import {pilotCapabilities} from '../host/flow/pilot-protocol.mjs'
import {digest} from '../host/task-digest.mjs'

const yes={mechanics:true,followup:true}
const all={actions:true,sources:true,impact:true}
const support={scope:true,comparison:true,reminders:true,evidence:true}
const hello={methods:['candidate.inspect','candidate.progress','candidate.preflight','data.query','artifact.review'],
  features:['candidate.inspect.evidence.v1','candidate.inspect.pilot_facts.v1','candidate.progress.pilot_facts.v1',
    'candidate.preflight.selected_rules.v1','artifact.review.observations.v1','data.counter_origins.v1',
    'data.counter_origins.examples.v1',...['requirements','sources','impact','actions','damage','energy','recheck','sources.effects']
      .map(k=>'candidate.inspect.evidence.'+k+'.v1'),'candidate.inspect.income_locator.v1',
    'candidate.progress.recheck.v1','candidate.preflight.source_effects.v1','candidate.progress.source_effects.v1']}
const omit=feature=>({...hello,features:hello.features.filter(k=>k!==feature)})
const flags=(map,n)=>Object.fromEntries(Object.keys(map).map((k,i)=>[k,!!(n&(1<<i))]))
const size=x=>Buffer.byteLength(JSON.stringify(x))

const defaults={flowSupport:support,flowPilots:all,flowStudy:yes}
const updates={channel:'stable'}
const query={action:'diagnostics',request:{view:'evidence',topic:'actions'}}

async function standard(t,config,worker=hello){
  const h=await harness(t,config)
  h.domain.hello=async()=>worker
  h.domain.runtimeIdentity=()=>worker
  h.handlers['candidate.progress']=head
  return h
}

test('a bare host, a 0.2.0 stable profile and a fresh stable bundle opt in only through flow',async t=>{
  for(const config of [{},{updates},{updates,flowDefaults:defaults}]){
    const h=await standard(t,config)
    assert.equal(h.status().mode,'off')
    assert.equal(h.policy(),'')
    assert.equal(h.calls.length,0)
    assert.equal(h.switchTo('flow').kind,'success')
    assert.equal(h.status().executionState,'selected_idle')
    assert.equal(h.calls.length,0)
    await h.turn(2,'从空白做一套拉表计算。')
    for(const [group,expected] of Object.entries(defaults))assert.deepEqual(h.status()[group],expected)
    assert.deepEqual(h.status().flowStudyCapabilities,yes)
    const guide=await h.call('candidate',{action:'guide',request:{topic:'review'}})
    assert.ok(guide.evidence && guide.pilots.requirements.probe && guide.pilots.sources.effects)
    await h.call('candidate',{action:'progress'})
    const request=h.calls.at(-1)[2]
    assert.deepEqual(request.pilot_topics,['requirements','sources'])
    assert.equal(request.source_effects,true)
    assert.equal(request.recheck.observation,true)
    for(const mode of ['build','optimize','review','look','off']){
      assert.equal(h.switchTo(mode).kind,'success')
      for(const group of Object.keys(defaults))assert.equal(h.status()[group],undefined)
      assert.equal(h.assistant.allows(h.agent,'gs_candidate',query),false)
      if(['look','off'].includes(mode))continue
      const other=await h.call('candidate',{action:'guide',request:{topic:'review'}})
      assert.equal(other.evidence,undefined)
      assert.equal(other.pilots,undefined)
      assert.ok(!other.features.some(k=>k.startsWith('candidate.inspect.evidence.')))
      await h.call('candidate',{action:'progress'})
      for(const k of ['pilot_topics','source_effects','recheck'])assert.equal(h.calls.at(-1)[2][k],undefined)
    }
  }
})

test('stable overrides win without mutating the profile or silently enabling old workers',async t=>{
  const assistant={defaultMode:'flow',flowSupport:{evidence:false},flowPilots:{sources:false},flowStudy:{followup:false}}
  for(const config of [{updates,assistant},{updates,assistant,flowDefaults:defaults}]){
    const before=structuredClone(config)
    const h=await standard(t,config)
    for(const [group,values] of Object.entries(defaults))assert.deepEqual(h.status()[group],{...values,...assistant[group]})
    assert.equal(h.assistant.allows(h.agent,'gs_candidate',query),false)
    assert.deepEqual(h.status().flowStudyCapabilities,{mechanics:false,followup:false})
    await h.call('candidate',{action:'progress'})
    assert.deepEqual(h.calls.at(-1)[2].pilot_topics,['requirements'])
    assert.equal(h.calls.at(-1)[2].source_effects,undefined)
    assert.equal(h.calls.at(-1)[2].recheck,undefined)
    assert.deepEqual(config,before)
  }
  const old=await standard(t,{updates,assistant:{defaultMode:'flow'}},{methods:['candidate.progress','candidate.inspect'],features:[]})
  assert.deepEqual(old.status().flowStudyCapabilities,{mechanics:false,followup:false})
  await old.call('candidate',{action:'progress'})
  for(const k of ['pilot_topics','source_effects','recheck'])assert.equal(old.calls.at(-1)[2][k],undefined)
  await assert.rejects(old.call('candidate',query))
  assert.equal(old.calls.length,1)
  const disabled=await standard(t,{updates,assistant:{allowFlow:false}})
  assert.equal(disabled.switchTo('flow').kind,'error')
})

test('private worker and QA overlays keep their pinned subsets independent of release defaults',async t=>{
  const assistant={defaultMode:'flow',flowSupport:support}
  for(const config of [{updates:{channel:'qa'},assistant},{worker:{},assistant},
      {updates,worker:{},assistant,flowDefaults:defaults}]){
    const h=await standard(t,config)
    assert.deepEqual(h.status().flowSupport,support)
    assert.equal(h.status().flowPilots,undefined)
    assert.equal(h.status().flowStudy,undefined)
  }
})

test('512 independent policies negotiate only the enabled subsets of the original seven flags',()=>{
  const old=pilotCapabilities(hello)
  assert.equal(Object.keys(old).length,6)
  for(let n=0;n<512;n++){
    const [s,p,study]=[flags(support,n),flags(all,n>>4),flags(yes,n>>7)]
    const m=study.mechanics && p.sources, f=study.followup
    assert.deepEqual(studyCapabilities(hello,p,study),{mechanics:m,followup:f && p.actions && p.impact})
    const guide=candidateGuide(hello,{topic:'review'},'flow',s,p,study)
    assert.equal(!!guide.pilots?.sources?.effects,m)
    assert.equal(!!guide.pilots?.requirements?.probe,f && p.actions)
    const c={study,pilots:p,primary:true}
    const check=pilotParams(hello,c,'candidate.preflight',{})
    const progress=pilotParams(hello,c,'candidate.progress',{})
    const compare=pilotParams(hello,c,'candidate.inspect',{action:'diagnostics',request:{view:'revision_review'}})
    assert.equal(!!check.source_effects,m)
    assert.equal(!!progress.source_effects,m)
    assert.equal(!!progress.recheck?.observation,f && p.actions)
    assert.equal(!!compare.recheck?.locate_income,f && p.impact)
    assert.ok(!progress.recheck?.income)
    assert.deepEqual(pilotCapabilities(hello),old)
  }
})
test('partial workers, untrusted study fields and unchanged old capability reports',async t=>{
  const c={study:yes,pilots:all,primary:true}
  for(const k of ['candidate.preflight.source_effects.v1','candidate.progress.source_effects.v1',
    'candidate.inspect.evidence.sources.effects.v1','candidate.inspect.evidence.recheck.v1',
    'candidate.inspect.income_locator.v1','candidate.progress.recheck.v1']){
    const old=omit(k)
    const m=k.includes('effects')
    assert.deepEqual(studyCapabilities(old,all,yes),{mechanics:!m,followup:m})
    assert.equal(supportsMechanics(old,all,yes),!k.endsWith('.sources.effects.v1'))
    if(k.includes('income_locator') || k.includes('progress.recheck'))
      assert.equal(pilotParams(old,c,'candidate.inspect',{action:'diagnostics',request:{view:'revision_review'}}).recheck,undefined)
  }
  const clean=splitPilots({...head,pilot_facts:{},source_effects:{},recheck:{}},{},{}).body
  assert.deepEqual(clean,head)
  for(const v of [null,{},[],{mechanics:1,followup:true},{...yes,typo:false},{mechanics:true}]){
    assert.equal(studyConfig(v),undefined)
  }
  for(const mode of ['build','review','look','optimize','flow']){
    const h=await harness(t,mode,'从空白做一套拉表计算。',undefined,support,all,yes)
    h.domain.runtimeIdentity=()=>hello
    h.agent.status='running'
    const receipt=h.assistant.modeReceipt(h.agent)
    assert.deepEqual(receipt.flowStudyCapabilities,mode==='flow'?yes:undefined)
    assert.deepEqual(h.assistant.activeStudy(h.agent),mode==='flow'?yes:undefined)
    const guide=candidateGuide(hello,{topic:'review'},mode,support,all,yes)
    if(mode!=='flow')assert.equal(guide.pilots,undefined)
    assert.doesNotMatch(JSON.stringify(guide),/income_locator|source_effects\.v1|recheck\.v1/)
    if(mode==='flow'){
      for(const key of ['recheck','source_effects'])
        await assert.rejects(h.call('candidate',{action:'progress',[key]:true}),/tool_arguments_invalid|内部/)
      assert.equal(h.calls.length,0)
      h.plan.active=true
      assert.equal(h.assistant.activeStudy(h.agent),undefined)
      assert.equal(h.assistant.skillStudy(h.agent),undefined)
    }
  }
})

test('a bad study setting cannot enable new reads or break previously valid tools',async t=>{
  const h=await harness(t,'flow','从空白做一套拉表计算。',undefined,support,all,{...yes,other:true})
  h.domain.runtimeIdentity=()=>hello
  h.agent.status='running'
  const receipt=h.assistant.modeReceipt(h.agent)
  assert.equal(receipt.flowStudyStatus,'invalid')
  assert.equal(receipt.flowStudy,undefined)
  assert.deepEqual(receipt.flowPilots,all)
  const guides=candidateGuide(hello,{topic:'review'},'flow',support,all,yes).pilots
  for(const args of [guides.requirements.probe,guides.sources.effects.parts])
    assert.equal(h.assistant.allows(h.agent,'gs_candidate',args),false)
  assert.equal(h.assistant.allows(h.agent,'gs_candidate',guides.requirements.example),true)
  assert.equal(h.assistant.allows(h.agent,'gs_candidate',{action:'progress'}),true)
})

test('optional guidance survives repeated provider reads. Ordinary timing search avoids team scripts',async()=>{
  const get=registerSkill({skills:{registerProvider:f=>f()}},()=> 'flow',support,()=>all,()=>yes)
  const first=await get.get(), entry=await readSkill({},'flow',support,all,yes)
  assert.equal((await get.get()).content,first.content)
  assert.ok(first.content.startsWith(entry.host))
  assert.match(entry.host,/首算后/)
  assert.doesNotMatch((await readSkill({},'flow',support,all)).host,/首算后/)
  assert.deepEqual(await readSkill({},'build',support,all,yes),await readSkill({},'build',support,all))
  for(const page of ['action-timing','combat-references']){
    const args={resource:'references/data/'+page+'.md'}
    const {host,...focused}=await readSkill(args,'flow',support,all,yes)
    assert.match(host,/单招/)
    assert.doesNotMatch(focused.content,/cs\.gensri\.wiki|useAxis/)
    assert.equal((await readSkill({...args,offset:1},'flow',support,all,yes)).host,undefined)
  }
  const find='anastasya.js'
  const general=await readSkill({resource:'references/data',find},'flow',support,all,yes)
  assert.doesNotMatch(JSON.stringify(general),/full-rotations\/timing/)
  const example=await readSkill({resource:'references/data/full-rotations/timing.md'},'flow',support,all,yes)
  assert.match(example.content,/anastasya\.js/)
})

// Test the shared delivery policy independently from each worker decoder.
function joint() {
  const prior={...head},rev={revision:8,input_sha256:'8'.repeat(64)}
  const run={run_id:'run-8',artifact_sha256:'a'.repeat(64),result_fingerprint:'b'.repeat(64)}
  const body={...rev,run:{...run,input_revision:8,input_sha256:rev.input_sha256},task_revision:0}
  const target={document:null,...prior,role:'primary'},record={document:null,revision:7,sha:prior.input_sha256}
  const facts={character:'hero',weapon_id:411,mode:'average',action_id:'cast',event_id:'spawn',
    credit_id:'pickup',credit_count:2,count:2,quantity:2.2728,after:.72455}
  const rows={impact:{...prior,state:'check',reason:'income_dependency',facts:{...facts,before:.7576,
    previous:{revision:6,input_sha256:'f'.repeat(64)}}}}
  const locator={dependency_sha256:'4'.repeat(64),members_sha256:'5'.repeat(64)}
  const ctx={name:'gs_candidate',args:{action:'progress'},out:{},ticket:{flow:{},turn:1},
    entry:{row:{task:{records:[record]}}},scope:{target},runtime:hello,hello,study:yes,
    operation:{kind:'read',outcome:'read'},result:prior,
    assistant:{activePilots:()=>all,task:()=>({}),allows:()=>true,readOnly:()=>true},
    capture:{pilots:all,study:yes,locator,rows}}
  const zone={...rev,...run,state:'check',reason:'observed_zone_range',
    facts:{system:'stellar',rows:3,sample_index:1,ranges:{base_bonus:[1,1],elevate:[1,1]}}}
  const req={...rev,...run,task_revision:0,reason:'action_observation',state:'check',facts:{
    evidence_type:'observed',actor:'hero',previous_op:'action.normal_attack',op:'action.dash',action:'dash',
    previous_action:'first',prior_us:100,current_us:100,prior_order:9,current_order:7,hit_index:2,target_id:'obj'}}
  function advanced(){
    Object.assign(record,{revision:8,sha:rev.input_sha256,run:run.run_id,sequence:1})
    Object.assign(target,rev)
    ctx.scope.run={...run,relation:'current',state:'settled',sequence:1}
    Object.assign(ctx.capture,{rechecking:locator,confirmedIncome:true})
    Object.assign(ctx,{result:body,snapshot:body})
    rows.impact={...rev,...run,state:'check',reason:'income_recheck',facts,task_revision:0}
    return ctx
  }
  return {ctx,advanced,rows,zone,req}
}
const hint=(ctx,reply={})=>withPilotHint(ctx,reply).assistance?.hint
test('one slot for simultaneous evidence, bounded second look and group-sensitive deduplication',()=>{
  const {ctx,advanced,rows,zone,req}=joint()
  assert.equal(hint(ctx).facts.reason,'income_dependency')
  advanced()
  ctx.name='gs_run'
  ctx.args={action:'get'}
  assert.equal(hint(ctx),undefined)
  ctx.name='gs_candidate'
  ctx.args={action:'progress'}
  Object.assign(rows,{sources:zone,requirements:req})
  assert.equal(hint(ctx).facts.reason,'income_recheck')
  const second=hint(ctx)
  assert.equal(second.facts.reason,'observed_zone_range')
  assert.equal(second.read.tool,'gs_review_result')
  assert.equal(hint(ctx).facts.reason,'action_observation')
  assert.equal(hint(ctx),undefined)
  ctx.capture.rechecking={...ctx.capture.rechecking,members_sha256:'c'.repeat(64)}
  assert.equal(hint(ctx).facts.reason,'income_recheck')
  assert.equal(hint(ctx),undefined)
})
test('paging never manufactures a current result, a missed hint remains available',()=>{
  const ctx=joint().advanced()
  const page={reply_page:{partial:true,tool:'gs_candidate'}}
  const fresh={...ctx,pagedProgress:true}
  for(const changed of [ctx,{...fresh,result:page},{...fresh,args:{action:'reply_page'}},
    {...fresh,operation:{outcome:'unknown'}},{...fresh,capture:{...ctx.capture,confirmedIncome:false}},
    {...fresh,scope:{...ctx.scope,run:{...ctx.scope.run,relation:'previous'}}},
    {...fresh,result:{...ctx.result,run:{...ctx.result.run,artifact_sha256:'0'.repeat(64)}}},
    {...fresh,entry:{row:{task:{records:[]}}}},{...fresh,byteLimit:128}]){
    assert.equal(withPilotHint(changed,page),page)
  }
  const shown=withPilotHint(fresh,page)
  assert.equal(shown.reply_page,page.reply_page)
  assert.equal(shown.assistance.hint.facts.reason,'income_recheck')
  assert.doesNotMatch(JSON.stringify(shown),/members_sha256|dependency_sha256/)
  assert.equal(withPilotHint(fresh,page),page)
})
test('an explicit requirement conflict takes precedence even with a paged income reminder',()=>{
  const {ctx,advanced,rows}=joint()
  assert.equal(hint(ctx).facts.reason,'income_dependency')
  advanced()
  const text='末击后再冲刺',turn={message:'message',text,truncated:false,hash:digest(text)}
  const task={id:'task',revision:1,turns:[turn]}
  const key=digest([task.id,turn.message,turn.hash])
  ctx.assistant.task=()=>({task})
  rows.requirements={...rows.impact,state:'conflict',reason:'order_conflict',
    facts:{requirement_id:'tail',through:1,sources:[{key,lines:[1,1]}],item:1,op:'action.dash',
      actor:'hero',action_index:2,previous_index:1,prior_us:100,current_us:100,prior_order:5,
      current_order:2,pointer:'/mechanics_model/special_reaction_events/1',member_count:1,hit_index:0,target_id:'obj'}}
  assert.equal(hint({...ctx,pagedProgress:true},{reply_page:{partial:true}}),undefined)
  assert.equal(hint(ctx).state,'conflict')
  assert.equal(hint(ctx).facts.reason,'income_recheck')
})
test('combined study respects remaining UTF-8 budget within one byte, including an earlier guidance attachment',()=>{
  for(const [limit,upper] of [[3072,false],[32768,true]]){
    for(const offset of [-1,0,1]){
      const ctx=joint().advanced()
      const result={flow:{next:'核对"已合并"的命中。'},pad:''}
      if(upper)ctx.out=result
      const base=size(withPilotHint(joint().advanced(),result))-(upper?0:size(ctx.out))
      result.pad+='x'.repeat(limit+offset-base)
      assert.equal(!!hint(ctx,result),offset<=0)
      assert.equal(!!hint(ctx),offset>0)
    }
  }
})
