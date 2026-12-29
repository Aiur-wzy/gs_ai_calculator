import assert from 'node:assert/strict'
import test from 'node:test'
import {harness,head,run} from './draft-harness.mjs'
import {projectEvidence} from '../host/flow/evidence.mjs'
import {validEvidenceQuery} from '../host/flow/evidence-query.mjs'
import {resolveScope,verifiedEvidencePage} from '../host/flow/scope.mjs'

const flags={scope:true,evidence:true,comparison:true,reminders:true}
const topics=['actions','damage','energy']
const hello={methods:['candidate.progress','candidate.summary','candidate.read','artifact.review','candidate.inspect','run.get'],
  features:['candidate.inspect.revision_review.v1','candidate.inspect.evidence.v1',...topics.map(t=>'candidate.inspect.evidence.'+t+'.v1'),
    'artifact.review.observations.v1']}
const live={run_id:'matched',calculation_status:'complete',state:'settled',calculation_currency:'current',
  matches_current_revision:true,result_fingerprint:'c'.repeat(64),artifact_sha256:'d'.repeat(64)}
const query=(topic,stored=false)=>({action:'diagnostics',expected_revision:7,request:{
  view:'evidence',topic,...(stored?{run_id:'matched'}:{}),limit:1}})
function result(topic,stored=false){
  const basis=stored?'saved_calculation':'current_input'
  return {...head,...(stored?live:{}),source:basis,writes:false,result:{code:0,data:{
    view:'evidence',topic,basis,acceptance_effect:'none',checked:0,items:[]}}}
}
function progress(){
  return {...head,run:{...run('matched'),...live,can_accept:true},
    task_review:{report_basis:{binding:'bound',result_fingerprint:live.result_fingerprint}},
    input:{resonance:{check:{}}},execution:{hit_count:2,total_damage:4000,report_end:40,energy:{sources:{groups:[]}},
      by_system:{stellar:4000},damage_examples:{basis:'saved_hit_zones',examples:[
        {system:'stellar',rows:2,amount:4000,ranges:{system_factor:{min:1,max:1,rows:2}},
          sample:{t:1.2,hit_index:1,character:'甲',event_id:'evt',explained:true,expected:2200,zones:{system_factor:1}}}]}}}
}
async function open(t,config=flags,mode='flow'){
  const h=await harness(t,mode,'从空白创建拉表方案，比较换武器的收益。',undefined,config)
  h.domain.runtimeIdentity=()=>hello
  h.domain.hello=async()=>hello
  h.domain.diagnosticCapabilities=()=>hello
  h.handlers['candidate.progress']=progress()
  h.agent.status='running'
  return h
}
const projection=(r,extra={})=>{
  const ctx={name:'gs_candidate',result:r,args:{action:'progress'},hello,...extra}
  return projectEvidence({...ctx,scope:resolveScope(ctx)})
}
test('first-route observation is a declaration even with elemental model, never a missing bonus',()=>{
  for(const elemental_model of [true,false]){
    const r={...head,writes:true,damage_entry:{scope:'new_formula_routes',acceptance_effect:'none',elemental_model,
      groups:[{system:'stellar',mode:'explicit_factor',factor:1,declarations:2,first:'/manual_template/hits/9'}]}}
    const ctx={args:{action:'patch',expected_revision:6},operation:{kind:'edit',outcome:'committed'}}
    const row=projection(r,ctx).items[0]
    assert.equal(row.state,'declared')
    assert.equal(row.facts.factor,1)
    assert.equal(row.read.args.expected_revision,7)
    assert.equal(row.facts.elemental_model,elemental_model)
    assert.equal(projection(r,{...ctx,out:{damage_entry:{}}}),undefined)
    r.damage_entry.groups[0].mode='unresolved'
    assert.equal(projection(r,ctx).items[0].state,'unknown')
    for(const mode of ['ordinary','amplify','additive']){
      Object.assign(r.damage_entry.groups[0],{system:'classic',base:'scaling',mode})
      const facts=projection(r,ctx).items[0].facts
      assert.equal(facts.mode,mode)
      assert.equal(facts.base,'scaling')
    }
    r.damage_entry.groups[0].first='/chat/unsafe'
    assert.equal(projection(r,ctx),undefined)
  }
})
test('a page must match its topic, actor and exact hit, without assuming one credit per cast',()=>{
  const args=query('damage',true),page=result('damage',true)
  Object.assign(args.request,{actor:'甲',hit_index:2})
  const item={kind:'damage_sample',state:'observed',facts:{character:'甲',hit_index:2}}
  const data=page.result.data
  data.items=[item]
  assert.equal(verifiedEvidencePage(args,page),false)
  data.checked=3
  assert.equal(verifiedEvidencePage(args,page),true)
  for(const bad of [null,{...item,kind:'resource_credit'},{...item,facts:{character:'乙',hit_index:2}},
      {...item,state:'assumed'},{...item,facts:{character:'甲',hit_index:1}}]){
    data.items=[bad]
    assert.equal(verifiedEvidencePage(args,page),false)
  }
  const e=query('energy',true),p=result('energy',true)
  Object.assign(e.request,{actor:'甲',limit:2})
  Object.assign(p.result.data,{checked:1,items:[0,1].map(log_index=>({
    kind:'resource_credit',state:'observed',facts:{character:'甲',log_index}}))})
  assert.equal(verifiedEvidencePage(e,p),true)
})
test('saved highlights require current binding and refuse stale identifiers or incomplete calculations',()=>{
  const r=progress()
  const row=projection(r).items[0]
  assert.equal(row.kind,'damage_sample')
  assert.equal(row.facts.one_hit_index,1)
  assert.equal(row.facts.zones.system_factor,1)
  assert.equal(row.read.args.request.hit_index,1)
  assert.equal(row.read.args.request.run_id,'matched')
  assert.equal(projection(r,{hello:{methods:['artifact.review']}}).items[0].read.tool,'gs_review_result')
  for(const patch of [{can_accept:false},{input_revision:6},{calculation_currency:'calculation_database_changed'},
      {state:'failed'},{input_sha256:'b'.repeat(64)},{calculation_status:'diagnostic'}]){
    assert.equal(projection({...r,run:{...r.run,...patch}}),undefined)
  }
  r.task_review.report_basis.binding='unverified'
  assert.equal(projection(r),undefined)
})
test('a single-credit omission reports a sensitivity, even for a legal hand-entered assumption',()=>{
  const r=progress()
  const credit={character:'甲',type:'energy_direct',credit_t:1,cast_t:2,at_start:50,threshold:50,without:42,deficit:8,
    gain:8,raw:8,assumption:true,basis:'declared',log_index:4}
  r.execution.energy.decisive_income={basis:'passed_action_start_single_omission',checked_actions:1,energy_direct:1,
    energy_spawn:0,energy_credit:0,linked_credits:0,unverified:0,decisive_pairs:1,actors:[credit]}
  const row=projection(r).items[0]
  assert.equal(row.kind,'resource_credit')
  assert.equal(row.facts.source,'手填假设')
  assert.equal(row.facts.deficit,8)
  assert.equal(row.read.args.request.pointer,'/result/rotation_check/event_log/4')
  assert.deepEqual(projection(r,{hello:{methods:['artifact.review']}}).items[0].read.args,{run_id:'matched'})
  for(const patch of [{calculation_currency:'calculation_database_changed'},{calculation_status:'diagnostic'}]){
    const changed=structuredClone(r)
    Object.assign(changed.task_review.report_basis,patch)
    assert.equal(projection(changed),undefined)
  }
  assert.equal(projection({...r,run:{...r.run,evidence_error:'artifact_changed'}}),undefined)
  credit.credit_t=3
  assert.equal(projection(r).items[0].kind,'damage_sample')
})
test('equipment notices do not grant permission and cannot leak host text',()=>{
  const r={...head,publication_review:{basis:'current_database_loadout',acceptance_effect:'none',notice_count:1,unresolved:0},
    task_review:{host_turns:{total:1,latest_text:'sensitive',latest_text_fingerprint:'a'.repeat(64),latest_status:'verified'}}}
  const view=projection(r)
  assert.equal(view.items[0].facts.permission,'not_evaluated')
  assert.ok(!JSON.stringify(view).includes('sensitive'))
})
test('registered tools accept both types of pages with no automatic actions and keep the document unregistered',async t=>{
  for(const mode of ['flow','review','build']){
    const h=await open(t,flags,mode)
    let writes=0
    h.domain.remember=()=>{writes++}
    const info=await h.call('candidate',{action:'guide',request:{topic:'energy'}})
    assert.deepEqual(Object.keys(info.evidence.topics),topics)
    for(const stored of [false,true])for(const topic of topics){
      const page=result(topic,stored)
      h.handlers['candidate.inspect']=page
      const args={...query(topic,stored),document:'临时稿'}
      const out=await h.call('candidate',args)
      assert.deepEqual(out.result,page.result)
      if(mode==='flow' && stored)assert.equal(out.assistance.scope.run.relation,'current')
      if(mode!=='flow')assert.equal(out.assistance,undefined)
      assert.deepEqual(h.calls.at(-1)[2],{action:'diagnostics',request:args.request})
      assert.equal(h.calls.at(-1)[3],undefined)
    }
    assert.equal(writes,0)
    assert.deepEqual(h.calls.map(x=>x[1]),Array(6).fill('candidate.inspect'))
  }
})
test('filters and old pages fail locally, without invoking an unknown view',async t=>{
  const h=await open(t)
  const q={view:'evidence',topic:'damage'}
  for(const patch of [{topic:'other'},{offset:1},{hit_index:0},{action_id:'x'},{limit:0},{limit:9},
      {actor:'甲\n'},{run_id:''},{run_id:'x',hit_index:-1},{recorded_only:false},{plan:{}}]){
    const request={...q,...patch}
    assert.equal(validEvidenceQuery(request),false)
    await assert.rejects(h.call('candidate',{action:'diagnostics',request}))
  }
  for(const patch of [{source_path:'x'},{plan:{}},{preview:true},{before:1}]){
    await assert.rejects(h.call('candidate',{...query('actions'),...patch}))
  }
  h.domain.diagnosticCapabilities=()=>undefined
  await assert.rejects(h.call('candidate',query('energy',true)))
  assert.equal(h.calls.length,0)
})
test('wrong run, fingerprint, page count or revision cannot masquerade as a successful read',async t=>{
  const h=await open(t)
  const page=result('damage',true),args=query('damage',true)
  const badData=[{topic:'energy'},{checked:-1},{items:[{},{}]},{next_offset:1},{basis:'current_input'}]
  for(const patch of [{run_id:'other'},{revision:8},{result_fingerprint:null},{artifact_sha256:'not-a-hash'},
      {matches_current_revision:false},{calculation_currency:'no_current_calculation'},{writes:true},
      ...badData.map(x=>({result:{code:0,data:{...page.result.data,...x}}}))]){
    h.handlers['candidate.inspect']={...page,...patch}
    assert.ok(!verifiedEvidencePage(args,h.handlers['candidate.inspect']))
    await assert.rejects(h.call('candidate',args))
  }
  h.handlers['candidate.inspect']=()=>{h.domain.diagnosticCapabilities=()=>undefined;return page}
  await assert.rejects(h.call('candidate',args),/组件发生变化/)
})
test('actual registered progress link can be followed without changing the main draft',async t=>{
  const h=await open(t,{evidence:true})
  const packet=await h.call('candidate',{action:'progress'})
  const row=packet.assistance.evidence.items[0]
  assert.equal(row.kind,'damage_sample')
  h.handlers['candidate.inspect']=result('damage',true)
  const page=await h.call('candidate',row.read.args)
  assert.equal(page.result.data.checked,0)
  assert.equal(page.result.data.basis,'saved_calculation')
  assert.deepEqual(h.calls.map(x=>x[1]),['candidate.progress','candidate.inspect'])
})
test('comparison can run independently of both mechanism evidence and automatic scope annotations',async t=>{
  const h=await open(t,{comparison:true})
  const data={view:'revision_review',acceptance_effect:'none',status:'compared',
    previous:{revision:6,input_sha256:'7'.repeat(64),run_id:'older',artifact_sha256:'e'.repeat(64)},
    counts:{resource_sample_changed:2,unpaired_execution:4},hit_amount_and_refs_changed:0,
    items:[{kind:'resource_sample_changed'}],next_offset:1}
  h.handlers['candidate.inspect']={...head,...live,source:'saved_calculation',writes:false,result:{code:0,data}}
  const out=await h.call('candidate',{action:'diagnostics',expected_revision:7,request:{view:'revision_review',run_id:'matched'}})
  assert.equal(out.assistance.comparison.kind,'revision')
  assert.equal(out.assistance.evidence,undefined)
  assert.equal(out.assistance.operation,undefined)
  assert.deepEqual(h.calls.map(x=>x[1]),['candidate.inspect'])
})

test('seven switches profiles on identical inputs keep authority, side effects and main data unchanged',async t=>{
  const groups=['0000','1000','1100','1010','1110','1111','0111']
  let reference
  for(const key of groups){
    const config=Object.fromEntries(Object.keys(flags).map((name,i)=>[name,key[i]==='1']))
    for(const count of [0,1,3]){
      const h=await open(t,config)
      assert.deepEqual(h.assistant.modeReceipt(h.agent).flowSupport,key==='0000'?undefined:config)
      const env={...hello,features:hello.features.slice(0,2+count)}
      h.domain.runtimeIdentity=()=>env
      h.domain.hello=async()=>env
      h.domain.diagnosticCapabilities=()=>env
      h.handlers['candidate.change']={...head,writes:true,revision:1}
      const a=await h.call('candidate',{action:'new_plan',expected_revision:0})
      const lookup=()=>h.call('candidate',{action:'guide',request:{topic:'review'}})
      const g1=await lookup(),g2=await lookup()
      assert.equal(!!g1.assistance_help?.operation,config.scope)
      assert.equal(!!g1.assistance_help?.evidence,config.evidence)
      assert.equal(!!g1.assistance_help?.comparison,config.comparison)
      const p=await h.call('candidate',{action:'progress'})
      const d={view:'revision_review',acceptance_effect:'none',status:'compared',
        previous:{revision:6,input_sha256:'7'.repeat(64),run_id:'old',artifact_sha256:'e'.repeat(64)},
        counts:{resource_sample_changed:1},hit_amount_and_refs_changed:0,items:[{kind:'resource_sample_changed'}]}
      h.handlers['candidate.inspect']={...head,...live,source:'saved_calculation',writes:false,result:{code:0,data:d}}
      const c=await h.call('candidate',{action:'diagnostics',request:{view:'revision_review',run_id:'matched'}})
      const raw=({assistance,flow,...rest})=>({...rest,flow:{...flow,next:null}})
      const signature={calls:h.calls.map(x=>x.slice(0,4)),results:[a,p,c].map(raw)}
      reference??=signature
      assert.deepEqual(signature,reference,key)
      assert.equal(!!a.assistance,config.scope)
      assert.equal(!!p.assistance?.evidence,config.evidence)
      assert.equal(!!c.assistance?.comparison,config.comparison)
      assert.equal(!!g1.evidence,config.evidence && count>0)
      if(g1.evidence)assert.deepEqual(Object.keys(g1.evidence.topics),topics.slice(0,count))
      if(!config.reminders)assert.equal(g1.flow.next,g2.flow.next)
      if(config.evidence){
        const link=p.assistance.evidence.items[0].read
        assert.equal(link.tool,count===3?'gs_candidate':'gs_review_result')
        assert.equal(link.args.request?.run_id??link.args.run_id,'matched')
      }
    }
  }
})
