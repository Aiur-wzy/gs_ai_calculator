import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {harness,head,run,saved} from './draft-harness.mjs'
import {createInbox} from '../host/inbox.mjs'
import {candidateGuide} from '../host/guide.mjs'
import {readSkill,registerSkill} from '../host/skill.mjs'
import {pilotConfig,pilotKeys,pilotGuide,validPilotRead,finishPilotPage} from '../host/flow/pilot-protocol.mjs'
import {pilotParams,splitPilots,newCapture} from '../host/flow/pilot-capture.mjs'
import {withPilotHint} from '../host/flow/pilot-hints.mjs'
import {digest} from '../host/task-digest.mjs'

const previous=['scope','comparison','evidence','reminders']
const topics=Object.keys(pilotKeys), keys=Object.values(pilotKeys)
const switches=(names,bits)=>Object.fromEntries(names.map((k,i)=>[k,!!(bits&(1<<i))]))
const all=switches(keys,7)
const hello={methods:['candidate.change','candidate.summary','candidate.progress','candidate.inspect','data.query','run.get'],
  features:['candidate.inspect.revision_review.v1','candidate.inspect.evidence.v1',
    ...[...topics,'actions','damage','energy'].map(t=>'candidate.inspect.evidence.'+t+'.v1'),
    'candidate.progress.pilot_facts.v1','candidate.inspect.pilot_facts.v1','data.counter_origins.v1','data.counter_origins.examples.v1']}
const facts={character:'support',hit_id:'follow',pointer:'/manual_template/hits/1',
  system:'stellar',reaction:'stellar_superconduct',factor:1,layers:0,explicit_pointer:'/manual_template/hits/3'}
const fact={...head,state:'check',reason:'beneficiary_sample',facts}
const bytes=value=>Buffer.byteLength(JSON.stringify(value))
const request=topic=>({action:'diagnostics',expected_revision:7,request:{
  view:'evidence',topic,...(topic==='sources'?{actor:'support'}:{})}})
async function open(t,flags,mode='flow',support=switches(previous,0),runtime=hello,study){
  const h=await harness(t,mode,'从空白做一套拉表计算，保留指定动作顺序。',undefined,support,flags,study)
  h.domain.runtimeIdentity=()=>runtime
  h.domain.hello=async()=>runtime
  h.domain.diagnosticCapabilities=()=>runtime
  h.handlers['candidate.change']={...head,writes:true}
  h.handlers['candidate.progress']=(_s,_m,p)=>({...head,task_revision:0,
    ...(p.pilot_topics?.includes('sources')?{pilot_facts:{sources:fact}}:{})})
  h.agent.status='running'
  return h
}
async function delivery(h,folder){
  const receipt={...head,run_id:'r',result_fingerprint:run('r').receipt.result_fingerprint}
  const inbox=createInbox(folder,async()=>({can_apply:true,review:receipt}),h.assistant.syncReview)
  try{
    h.domain.submitForReview=(s,r,sig,gate)=>inbox.submit(s,r,sig,undefined,gate)
    h.handlers['candidate.preflight']={...head,preflight:{checks:{
      action_timing:{status:'passed'},declared_energy:{status:'passed'}}}}
    h.handlers['candidate.progress']={...head,task_revision:0,
      run:{...run('r'),can_accept:true,calculation_currency:'current'},
      execution:{hit_count:2,total_damage:4000,report_end:40,energy:{sources:{groups:[]}}},
      input:{resonance:{check:{}}}}
    h.handlers['candidate.inspect']=(_s,_m,{request:{view,run_id}})=>({
      ...head,run_id,matches_current_revision:true,source:'saved_calculation',writes:false,
      result:{code:0,data:view==='mechanic_review'?{view,authority:'recorded_leads_only'}:
        {view,status:'compared',counts:{},previous:{revision:5},items:[]}}})
    const queued=await h.call('calculate',saved)
    const result=await h.get()
    assert.equal(result.flow.calculation,'current')
    const card=await h.call('review_handoff',{run_id:'r'})
    assert.equal(card.document_state,'waiting_for_user')
    assert.equal(card.applied,false)
    assert.equal((await inbox.list()).items.length,1)
    return [queued.state,result.state,result.flow.phase,result.flow.checks,card.calculation_state,card.document_state]
  }finally{await inbox.close()}
}
test('omitted, both off, each study alone and both on keep the same calls and unapproved review',async t=>{
  const root=await mkdtemp(join(tmpdir(),'gs-study-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const runtime={methods:[...hello.methods,'candidate.preflight'],
    features:[...hello.features,'candidate.inspect.mechanic_review.v1','candidate.inspect.income_locator.v1',
      'candidate.progress.recheck.v1','candidate.inspect.evidence.recheck.v1','candidate.preflight.selected_rules.v1',
      'candidate.preflight.source_effects.v1','candidate.inspect.evidence.sources.effects.v1',
      'candidate.progress.source_effects.v1']}
  let baseline
  for(const bits of ['absent','00','10','01','11']){
    const study=bits==='absent'?undefined:{mechanics:bits[0]==='1',followup:bits[1]==='1'}
    const h=await open(t,all,'flow',switches(previous,15),runtime,study)
    assert.deepEqual(h.assistant.modeReceipt(h.agent).flowStudyCapabilities,study)
    const edit=await h.call('candidate',{action:'new_plan',expected_revision:0})
    const reads=[]
    for(let n=0;n<2;n++){
      const response=await h.call('candidate',{action:'progress'})
      assert.doesNotMatch(JSON.stringify(response),/"(?:source_effects|recheck|pilot_facts|pilot_topics)":/)
      reads.push(response)
    }
    const review=await delivery(h,join(root,bits))
    const calls=h.calls.map(([s,m,{source_effects,recheck,...args},op])=>{
      if(m==='candidate.progress'){
        assert.equal(!!source_effects,!!study?.mechanics)
        assert.equal(!!recheck?.observation,!!study?.followup)
      }
      return [s,m,args,op]
    })
    const signature=[calls,edit,reads,review]
    baseline??=signature
    assert.deepEqual(signature,baseline,bits)
  }
})
test('all 128 configurations preserve operations, flow decisions and default data on the same registered tools',async t=>{
  const root=await mkdtemp(join(tmpdir(),'gs-matrix-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const runtime={methods:[...hello.methods,'candidate.preflight'],
    features:[...hello.features,'candidate.inspect.mechanic_review.v1']}
  for(let old=0;old<16;old++){
    let reference
    for(let n=0;n<8;n++){
      const flags=switches(keys,n),support=switches(previous,old)
      const h=await open(t,flags,'flow',support,runtime)
      const receipt=h.assistant.modeReceipt(h.agent)
      assert.deepEqual(receipt.flowSupport,support)
      assert.deepEqual(receipt.flowPilots,flags)
      assert.ok(Object.values(receipt.flowPilotCapabilities).every(Boolean))
      const edit=await h.call('candidate',{action:'new_plan',expected_revision:0})
      const guide=await h.call('candidate',{action:'guide',request:{topic:'review'}})
      for(const topic of topics){
        const enabled=flags[pilotKeys[topic]]
        assert.equal(!!guide.pilots?.[topic],enabled)
        assert.equal(h.assistant.allows(h.agent,'gs_candidate',request(topic)),enabled)
        if(enabled)assert.ok(validPilotRead(guide.pilots[topic].example))
      }
      const task=await h.call('candidate',{action:'task'})
      assert.equal(!!task.action_sources,flags.actions)
      const p=await h.call('candidate',{action:'progress'})
      assert.equal(p.assistance?.hint?.kind,flags.sources?'sources':undefined,String(old)+'/'+String(n))
      if(flags.sources){
        assert.equal(p.assistance.hint.read.args.request.actor,'support')
        assert.ok(validPilotRead(p.assistance.hint.read.args))
      }
      assert.doesNotMatch(JSON.stringify([edit,guide,p]),/"pilot_(?:facts|topics)":/)
      const review=await delivery(h,join(root,old+'-'+n))
      const raw=({assistance,...body})=>body
      const calls=h.calls.map(([s,m,{pilot_topics,...args},op])=>{
        if(m==='candidate.progress')assert.deepEqual(pilot_topics??[],topics.slice(0,2).filter(k=>flags[pilotKeys[k]]))
        else if(m==='candidate.inspect' && args.request?.view==='revision_review')
          assert.deepEqual(pilot_topics??[],flags.impact?['impact']:[])
        else assert.equal(pilot_topics,undefined)
        return [s,m,args,op]
      })
      const signature=[calls,raw(edit),raw(p),review]
      reference??=signature
      assert.deepEqual(signature,reference)
      if(n>0)assert.equal(!!pilotGuide(hello,flags,'data')?.counter_examples,flags.sources)
    }
  }
})
test('long tasks have a bounded read for verified source keys without modifying the original text',async t=>{
  const h=await open(t,all)
  await h.turn(2,'继续改进这套拉表计算。'+'动作'.repeat(5100))
  const answer=await h.call('candidate',{action:'task',request:{view:'action_sources'}})
  assert.equal(answer.action_sources.length,2)
  assert.ok(answer.action_sources.every(s=>s.key && s.status==='verified'))
  assert.equal(answer.task,undefined)
  assert.ok(bytes(answer)<3072)
  assert.equal(h.calls.length,0)
})
test('a seven-switch experiment cannot certify an omitted or mistyped old switch as false',async t=>{
  const off=switches(previous,0)
  for(const support of [{},{scope:true},{...off,scope:0},{...off,evidence:'false'},{...off,extra:false}]){
    const h=await open(t,all,'flow',support)
    const receipt=h.assistant.modeReceipt(h.agent)
    assert.equal(receipt.flowSupport,undefined)
    assert.deepEqual(receipt.flowPilots,all)
    assert.ok(h.assistant.allows(h.agent,'gs_candidate',request('sources')))
  }
  const old=await open(t,undefined,'flow',{scope:true})
  assert.deepEqual(old.assistant.modeReceipt(old.agent).flowSupport,{...off,scope:true})
})
test('a stale or incomplete runtime never gains a new read. Requests cannot inject transport data',async t=>{
  for(const flags of [undefined,{},false,{...all,impact:1},{...all,extra:false},{actions:true}])
    assert.equal(pilotConfig(flags),undefined)
  const old={...hello,features:['candidate.inspect.evidence.v1']}
  assert.equal(pilotGuide(hello,all,'start').requirements.record,undefined)
  assert.ok(pilotGuide({...hello,methods:[...hello.methods,'candidate.assist']},all,'start').requirements.record)
  const bad=await open(t,{actions:true})
  assert.equal(bad.assistant.modeReceipt(bad.agent).flowPilotsStatus,'invalid')
  for(const env of [old,{...hello,methods:[]}]){
    const h=await open(t,all,'flow',{},env)
    for(const topic of topics)await assert.rejects(h.call('candidate',request(topic)),/组件/)
    assert.equal(h.calls.length,0)
    assert.equal(pilotGuide(env,all,'review'),undefined)
  }
  const h=await open(t,all)
  for(const key of ['pilot_facts','pilot_topics'])
    await assert.rejects(h.call('candidate',{action:'progress',[key]:['impact']}),/tool_arguments_invalid|内部/)
  for(const mode of ['build','optimize','look','review']){
    const u=await open(t,all,mode)
    for(const topic of topics)assert.equal(u.assistant.allows(u.agent,'gs_candidate',request(topic)),false)
    assert.equal(candidateGuide(hello,{topic:'review'},mode,{},all).pilots,undefined)
  }
  h.plan.active=true
  assert.equal(h.assistant.activePilots(h.agent),undefined)
  assert.equal(h.assistant.skillPilots(h.agent),undefined)
  for(const topic of topics)assert.equal(h.assistant.allows(h.agent,'gs_candidate',request(topic)),false)
})
test('startup and focus notes are conditional and leave reference files and offsets intact',async()=>{
  let flags=all
  const provider=registerSkill({skills:{registerProvider:f=>f()}},()=> 'flow',{},()=>flags)
  const focus='references/workflow/focus/events.md'
  const base=await readSkill({resource:focus},'flow',{})
  for(let n=0;n<8;n++){
    flags=switches(keys,n)
    const startup=await provider.get()
    const entry=await readSkill({},'flow',{},flags)
    assert.ok(startup.content.startsWith(entry.host))
    for(const [i,s] of ['有指定连段时','同一条规则可含','换装或改轴先核'].entries())
      assert.equal(entry.host.includes(s),flags[keys[i]])
    const {host,...body}=await readSkill({resource:focus},'flow',{},flags)
    assert.deepEqual(body,base)
    assert.equal(!!host,flags.sources)
    assert.equal((await readSkill({resource:focus,offset:1},'flow',{},flags)).host,undefined)
  }
  assert.deepEqual(await readSkill({},'build',{},all),await readSkill({},'build',{}))
})
test('continuations are tied to document, session, mode, anchor offset, filter, task, artifact and data identity',()=>{
  const task={id:'one',revision:1,turns:[]}
  for(const topic of topics){
    const a={...request(topic),document:'比较'}
    const d={items:[],next_offset:2,previous:{revision:6},source_stamp:'4'.repeat(64)}
    const r={...head,task_revision:2,result:{data:d},artifact_sha256:'c'.repeat(64)}
    const page=(args,reply=r,t=task,s='a',mode=1)=>finishPilotPage(args,reply,t,s,mode)
    const q=page(a).result.data.next
    assert.ok(validPilotRead(q))
    assert.doesNotThrow(()=>page(q))
    const stale={...d,previous:{revision:5},source_stamp:'5'.repeat(64)}
    for(const change of [[q,r,task,'b'],[q,r,task,'a',2],[{...q,document:'主'}],[q,{...r,revision:8}],
      [q,{...r,artifact_sha256:'d'.repeat(64)}],[{...q,request:{...q.request,offset:3}}],
      [{...q,request:{...q.request,limit:2}}],topic==='requirements'?[q,r,{...task,id:'changed'}]:[q,{...r,result:{data:stale}}]])
      assert.throws(()=>page(...change),/第一页/)
    assert.equal(validPilotRead({...q,request:{...q.request,offset:0}}),false)
    assert.equal(validPilotRead({...q,request:{...q.request,anchor:undefined}}),false)
    assert.equal(validPilotRead({...a,request:{...a.request,actor:3}}),false)
    assert.equal(validPilotRead({...a,expected_revision:0}),false)
  }
})
test('private projection is opt-in per method, discards spoofed, damaged and oversized facts, and strips raw data',()=>{
  const capture={pilots:all}
  const p=pilotParams(hello,capture,'candidate.progress',{})
  assert.deepEqual(p.pilot_topics,['requirements','sources'])
  const q={action:'diagnostics',request:{view:'revision_review'}}
  assert.deepEqual(pilotParams(hello,capture,'candidate.inspect',q).pilot_topics,['impact'])
  assert.deepEqual(pilotParams(hello,capture,'candidate.inspect',request('impact')),request('impact'))
  assert.equal(pilotParams({...hello,features:hello.features.filter(f=>!f.includes('pilot_facts'))},capture,'candidate.inspect',q),q)
  function accept(row){
    const c={pilots:all}
    const layer=splitPilots({...head,pilot_topics:['sources'],pilot_facts:{sources:row,impact:row}},p,c)
    assert.deepEqual(layer.body,head)
    layer.accept()
    assert.equal(c.rows?.impact,undefined)
    return !!c.rows?.sources
  }
  for(const row of [null,{},[],{...fact,state:'observed'},{...fact,revision:6},{...fact,run_id:'old'},
    {...fact,input_sha256:'b'.repeat(64)}])assert.equal(accept(row),false)
  for(const n of [1023,1024,1025]){
    const row={...fact,pad:'中文"'}
    row.pad+='x'.repeat(n-bytes(row))
    assert.equal(accept(row),n<=1024)
  }
})
function projection(){
  const target={document:null,...head,role:'primary'}
  return {args:{action:'progress'},out:{},ticket:{flow:{},turn:1},entry:{row:{task:{records:[{document:null,revision:7,sha:head.input_sha256}]}}},
    scope:{target},runtime:hello,hello,operation:{kind:'read',outcome:'read'},result:head,
    assistant:{activePilots:()=>all,task:()=>({}),allows:()=>true,readOnly:()=>true},capture:{pilots:all,rows:{sources:fact}}}
}
test('an action conflict wins one slot. Unshown facts survive, stale notes cannot hide a live source',()=>{
  const text='末击后再冲刺',turn={message:'request',text,truncated:false,hash:digest(text)}
  const task={id:'new',revision:1,turns:[turn]}
  const key=digest([task.id,turn.message,turn.hash])
  const row={...head,state:'conflict',reason:'order_conflict',task_revision:0,
    facts:{requirement_id:'tail',through:1,sources:[{key,lines:[1,1]}],item:1,op:'action.dash',
      actor:'carry',action_index:4,previous_index:3,prior_us:3000000,current_us:3000000,
      prior_order:5,current_order:2,pointer:'/mechanics_model/special_reaction_events/2',
      member_count:1,target_id:'primary'}}
  const propose=valid=>{
    const ctx=projection()
    ctx.capture=newCapture(all,ctx.ticket,undefined,hello)
    const raw={...head,task_revision:0,pilot_facts:{requirements:row,sources:fact}}
    const p=splitPilots(raw,{pilot_topics:['requirements','sources']},ctx.capture)
    p.accept()
    assert.deepEqual(p.body,{...head,task_revision:0})
    ctx.assistant.task=()=>({task})
    if(!valid)ctx.capture.notes({task_revision:1})
    return ()=>withPilotHint(ctx,p.body).assistance?.hint
  }
  const next=propose(true), action=next()
  assert.equal(action.kind,'actions')
  assert.equal(action.state,'conflict')
  assert.equal(next().kind,'sources')
  assert.equal(next(),undefined)
  const stale=propose(false)
  assert.equal(stale().kind,'sources')
  assert.equal(stale(),undefined)
})
test('empty space is measured on the real UTF-8 output. No evidence lost to deduplication after a rejected projection',()=>{
  const base=projection(),s=bytes(withPilotHint(base,{pad:''}))-bytes({pad:''})
  assert.ok(s>0)
  for(const n of [32767,32768,32769]){
    const ctx=projection(),out=ctx.out={pad:'中文"'}
    out.pad+='x'.repeat(n-s-bytes(out))
    const got=withPilotHint(ctx,out)
    assert.equal(!!got.assistance,n<=32768)
    if(got.assistance)assert.equal(bytes(got),n)
    const retry=withPilotHint({...ctx,out:{}},{})
    assert.equal(!!retry.assistance,n>32768)
  }
  for(const n of [3071,3072,3073]){
    const ctx=projection(),out={assistance:{version:1,scope:ctx.scope,pad:'行\\'}}
    const extra=bytes(withPilotHint(projection(),out))-bytes(ctx.out)
    out.assistance.pad+='x'.repeat(n-extra)
    assert.equal(!!withPilotHint(ctx,out).assistance.hint,n<=3072)
  }
  for(const operation of ['preview','rejected','not_sent','unknown','unchanged']){
    const ctx=projection()
    assert.deepEqual(withPilotHint({...ctx,operation:{outcome:operation}},{}),{})
  }
  assert.equal(withPilotHint(projection(),{reply_page:{id:'p'}}).assistance,undefined)
  const ctx=projection()
  ctx.entry.row.task.records[0].revision=8
  assert.deepEqual(withPilotHint(ctx,{}),{})
})
test('a delayed progress call cannot re-open an older task note. Separate documents have independent revisions',()=>{
  const ticket={turn:1,flow:{}}
  const pending=newCapture(all,ticket,'A',hello)
  const note=task_revision=>({...head,task_revision})
  assert.equal(pending.notes(note(1)),true)
  assert.equal(newCapture(all,ticket,'A',hello).notes(note(2)),true)
  assert.equal(pending.notes(note(1)),false)
  assert.equal(newCapture(all,ticket,'B',hello).notes(note(0)),true)
  assert.equal(newCapture(all,ticket,'A',hello).notes(note(1)),false)
  assert.equal(newCapture(all,{...ticket,turn:2},'A',hello).notes(note(1)),true)
  assert.equal(pending.notes(note(20)),false)
})
test('an unconfirmed write suppresses all further automatic advice in that document even when old scope display is off',async t=>{
  for(const scope of [true,false]){
    const h=await open(t,all,'flow',{scope})
    await h.call('candidate',{action:'new_plan',expected_revision:0})
    h.handlers['candidate.change']=()=>{throw Error('connection_lost')}
    await assert.rejects(h.call('candidate',{action:'patch',expected_revision:7,request:{}}),/connection_lost/)
    const packet=await h.call('candidate',{action:'progress'})
    assert.equal(packet.assistance?.hint,undefined)
    assert.equal(!!packet.assistance?.operation?.unconfirmed,scope)
    assert.ok(h.assistant.allows(h.agent,'gs_candidate',request('sources')))
  }
})
test('a later run and a queued run never gain the previous execution sample',()=>{
  const ctx=projection()
  ctx.entry.row.task.records[0].run='new'
  ctx.scope.run={relation:'current',run_id:'old',state:'settled',sequence:1}
  assert.deepEqual(withPilotHint(ctx,{}),{})
  ctx.entry.row.task.records[0].run='old'
  ctx.entry.row.task.records[0].sequence=2
  assert.deepEqual(withPilotHint(ctx,{}),{})
})
