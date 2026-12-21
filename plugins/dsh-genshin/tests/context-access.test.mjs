import test from 'node:test'
import assert from 'node:assert/strict'
import { registerTools } from '../host/tools.mjs'
import { candidateGuide } from '../host/guide.mjs'
import { replyPages } from '../host/reply-pages.mjs'

test('topic pages retain supported examples, stay readable and do not call a candidate operation',async()=>{
  const defs=new Map()
  const hello={worker_version:'demo',methods:['candidate.arrange','candidate.fill','candidate.inspect','candidate.preflight'],
    features:['candidate.fill.groups.v1','candidate.fill.select_parts.v1','candidate.preflight.pending_energy_gap.v1',
      'candidate.fill.switch_at_end.v1','candidate.preflight.shortfall_window.v1',
      'candidate.inspect.reaction_window.v1','data.energy_origins.source_candidates.v1']}
  registerTools({tools:{register:d=>defs.set(d.name,d)},inject(){}},{
    hello:async()=>hello,request:async()=>assert.fail('guide must not read or mutate the active draft')})
  const read=request=>defs.get('gs_candidate').execute({action:'guide',request},{agent:{id:'reader'},callId:'t'})
  const full=candidateGuide(hello)
  const seen=new Set(['topics'])
  for(const topic of Object.keys(full.topics.sections)){
    const part=await read({topic})
    assert.equal(part.topic,topic)
    assert.equal(part.reply_page,undefined)
    assert.ok(Buffer.byteLength(JSON.stringify(part))<=16*1024)
    for(const [k,v] of Object.entries(part)){
      if(k==='topic')continue
      assert.deepEqual(v,full[k])
      seen.add(k)
    }
  }
  assert.deepEqual(Object.keys(full).filter(k=>!seen.has(k)),[])
  const fromStart=await read({topic:'start'})
  assert.ok(fromStart.arrange && !fromStart.select_parts)
  assert.ok((await read(fromStart.topics.example.request)).select_parts)
  assert.ok((await read({topic:'energy'})).pending_energy_gap)
  assert.match((await read({topic:'energy'})).shortfall_window,/到账/)
  assert.match((await read({topic:'fill'})).action_inputs,/switch_after:"occupation_end"/)
  for(const old of [{methods:hello.methods},{methods:[],features:hello.features}]){
    assert.equal(candidateGuide(old,{topic:'fill'}).action_inputs,undefined)
    assert.equal(candidateGuide(old,{topic:'energy'}).shortfall_window,undefined)
  }
  assert.equal(candidateGuide({methods:[]},{topic:'fill'}).select_parts,undefined)
  assert.equal(candidateGuide({methods:[]},{topic:'energy'}).pending_energy_gap,undefined)
  for(const request of [{topic:'constructor'},{topic:'__proto__'},{topic:'fill',args:{}},{topic:1},[]])
    await assert.rejects(read(request),/guide_topic_invalid|request/)
})

test('a read-only common publication line preserves all identities and never queues a decision',async()=>{
  const defs=new Map(), calls=[]
  registerTools({tools:{register:d=>defs.set(d.name,d)},inject(){}},{
    request:async(id,method,args,write)=>{calls.push({method,args,write}); return {checked:true}}})
  const ask=(view,request)=>defs.get('gs_query_data').execute({view,request},{agent:{id:'ro'},callId:'p'})
  const request={scope:'current',purpose:'calculation',version_line:'beta',
    entities:[{type:'character',id:31},{type:'weapon',id:21,version_line:'beta'}]}
  const original=structuredClone(request)
  await ask('publication',request)
  const expected={scope:'current',purpose:'calculation',
    entities:[{type:'character',id:31,version_line:'beta'},{type:'weapon',id:21,version_line:'beta'}]}
  assert.deepEqual(calls,[{method:'data.query',args:{view:'publication',request:expected},write:undefined}])
  assert.deepEqual(request,original)
  await assert.rejects(ask('publication_request',request),/version_line/)
  await assert.rejects(ask('publication',{...request,version_line:'release'}),/version_line/)
  await assert.rejects(ask('publication',{...request,entities:[]}),/entities/)
  assert.equal(calls.length,1)
  await ask('publication_request',expected)
  assert.deepEqual(calls[1].args,{view:'publication_request',request:expected})
})

function source(){
  return {snapshot:{database_version:'test'},items:[11,12].map(id=>({
    entity_type:'character',id,status:'ok',
    data:{character:{name:'trial'+id,name_source:'verbose'.repeat(6000)},skills:[
      {name:'hit',params:{10:{param_list:[1.2177],param_desc:['param1']}}}
    ]}
  }))}
}
test('waiting for a run only re-reads the same document, supports immediate reads and stops on cancellation',async()=>{
  const defs=new Map(),calls=[]
  registerTools({tools:{register:d=>defs.set(d.name,d)},inject(){}},
    {request:async(id,method,args,write)=>{
      calls.push({id,method,args,write})
      return {run_id:'run',state:calls.length===3?'settled':'running'}
    }})
  const get=(args={},signal)=>defs.get('gs_run').execute(
    {action:'get',run_id:'run',document:'work',...args}, {agent:{id:'qa'},callId:'call',signal})
  assert.equal((await get({wait_ms:0})).state,'running')
  assert.equal(calls.length,1)
  assert.equal((await get()).state,'settled')
  assert.equal(calls.length,3)
  assert.deepEqual(calls[0],calls[2])
  assert.equal(calls[0].write,undefined)
  assert.deepEqual(calls[0].args,{run_id:'run'})
  for(const args of [{wait_ms:15001},{action:'cancel',wait_ms:1},{wait_ms:'1'}])
    await assert.rejects(get(args),/wait_ms/)
  const cancel=new AbortController()
  const task=get({},cancel.signal)
  setTimeout(()=>cancel.abort(),20)
  await assert.rejects(task,{name:'AbortError'})
  assert.equal(calls.length,4)
  assert.ok(calls.every(c=>c.method==='run.get'))
})
test('malformed fill example keeps the same operation and never forwards raw text',async()=>{
  const defs=new Map()
  registerTools({tools:{register:d=>defs.set(d.name,d)},inject(){}},
    {request:()=>assert.fail('unexpected worker call')})
  await assert.rejects(defs.get('gs_candidate').execute(
    {action:'fill',expected_revision:1,request:'{"private":"untrusted"}}'}, {agent:{id:'qa'},callId:'fill'}),
    e=>e.message.includes('preview:true')&&!/assist|private|untrusted/.test(e.message))
})
test('read pointer stays under the selected plan and verifies the actual revision',async()=>{
  const defs=new Map(),calls=[]
  registerTools({tools:{register:d=>defs.set(d.name,d)},inject(){}},
    {request:async(...args)=>{calls.push(args);return {
      revision:5,input_sha256:'sha',plan:{manual_template:{enemy:{level:96}},'a/b':[null]},other:'private'
    }}})
  const get=(pointer,expected_revision=5)=>defs.get('gs_candidate').execute(
    {action:'read',document:'trial',expected_revision,request:{pointer}}, {agent:{id:'user'},callId:'read'})
  const result=await get('/manual_template/enemy')
  assert.deepEqual(result,{revision:5,input_sha256:'sha',pointer:'/manual_template/enemy',value:{level:96}})
  assert.match(calls[0][0],/^document:/)
  assert.deepEqual(calls[0].slice(1,4),['candidate.read',{},undefined])
  assert.equal((await get('/a~1b/0')).value,null)
  await assert.rejects(get('/manual_template',4),/stale_revision/)
  for(const invalid of ['/other','/a~1b/01','/__proto__','/toString','/a~'])await assert.rejects(get(invalid),/reply_page_invalid/)
})
test('bounded candidate reads preserve document and revision on the next page',async()=>{
  const defs=new Map(),sessions=[]
  let revision=7
  const plan={actions:[{id:11},{id:12},{id:13}],extra:{'a/b':'x'.repeat(17000)}}
  registerTools({tools:{register:d=>defs.set(d.name,d)},inject(){}},
    {request:async(session,method,params,callId)=>{
      sessions.push(session)
      assert.deepEqual([method,params,callId],['candidate.read',{},undefined])
      return {revision,plan,input_sha256:'fingerprint'}
    }})
  const ask=args=>defs.get('gs_candidate').execute(args,{agent:{id:'qa'},callId:'read'})
  const args={action:'read',document:'second',request:{pointer:'/actions',limit:2}}
  const first=await ask(args)
  assert.equal(first.total,3)
  assert.deepEqual(first.items,[{pointer:'/actions/0',value:{id:11}},{pointer:'/actions/1',value:{id:12}}])
  assert.equal(first.next.document,'second')
  assert.equal(first.next.expected_revision,7)
  const last=await ask(first.next)
  assert.equal(last.next,null)
  assert.equal(last.items[0].value.id,13)
  assert.equal(new Set(sessions).size,1)
  await assert.rejects(ask({...args,request:first.next.request}),/expected_revision/)
  revision++
  await assert.rejects(ask(first.next),/stale_revision/)
  const keyed=await ask({...args,request:{pointer:'/extra',offset:0}})
  assert.equal(keyed.items[0].pointer,'/extra/a~1b')
  assert.equal(keyed.items[0].expand,true)
  assert.equal(keyed.next,null)
  for(const invalid of [{limit:0},{limit:101},{offset:4},{limit:null},{offset:-1},{limit:0.5},{raw:true}])
    await assert.rejects(ask({...args,expected_revision:8,request:{...args.request,...invalid}}))
  await assert.rejects(ask({...args,request:{pointer:'/actions/0/id',limit:1}}),/单个值/)
})
test('direct summary stays read-only and delivers only one entity per page',async()=>{
  const defs=new Map(), calls=[]
  registerTools({tools:{register:d=>defs.set(d.name,d)},inject(){}},
    {request:async(...args)=>{ calls.push(args);return source() }})
  const data=defs.get('gs_query_data')
  const invoke=args=>data.execute(args,{agent:{id:'user-one'},callId:'x'})
  const request={characters:[{id:11},{id:12}]}
  const first=await invoke({view:'context_summary',request})
  assert.deepEqual(calls[0].slice(0,4),['user-one','data.query',{view:'context',request},undefined])
  assert.deepEqual(first.next,{item:1,page:1})
  assert.deepEqual(first.sections.find(s=>s.params).params[10].param_list,[1.2177])
  assert.equal((await invoke({view:'context_summary',...first.next,request})).item.id,12)
  const textIds={weapons:[{id:'101',refinement:1}],characters:[{id:'11'}]}
  await invoke({view:'context_summary',request:textIds})
  assert.deepEqual(calls.at(-1)[2].request,{weapons:[{id:101,refinement:1}],characters:[{id:11}]})
  assert.equal(textIds.characters[0].id,'11')
  const names=Object.freeze(['skills','talents','constellations','passives','extra_info','annotations'])
  await invoke({view:'context_summary',request:{characters:[{id:'11',sections:names}]}})
  assert.deepEqual(calls.at(-1)[2].request.characters,[{id:11,sections:['skills','talents','extra_info','annotations']}])
  for(const id of ['012','1e3','9007199254740993','a'])
    await assert.rejects(invoke({view:'context',request:{artifact_sets:[{id}]}}),/整数编号/)
  await assert.rejects(invoke({view:'context_summary',page:0,request}),/context_summary_invalid/)
  await assert.rejects(invoke({view:'context_summary',page_size:1,request}),/context_summary/)
  await assert.rejects(invoke({view:'characters',item:0}),/context_summary/)
})
test('guide and data requests use separate views without guessing entity IDs or running failed lookups',async()=>{
  const defs=new Map(),calls=[]
  const features=['data.runtime_guide.v1']
  registerTools({tools:{register:d=>defs.set(d.name,d)},inject(){}},
    {hello:async()=>({features}),request:async(...args)=>{calls.push(args[2]);return {}}})
  const ask=args=>defs.get('gs_query_data').execute(args,{agent:{id:'qa'},callId:'data'})
  const {runtime_help:help,runtime_query:query}=candidateGuide({methods:[],features}).data
  const request={...query.request,character_id:11}
  await assert.rejects(ask({...help,request}),/view="runtime"/)
  await assert.rejects(ask({...help,request:{...help.request,arguments:{slot:'normal'}}}),/arguments/)
  await assert.rejects(ask({view:'capabilities',request:{section:'query'}}),/省略 request/)
  for(const view of ['context','context_summary'])
    await assert.rejects(ask({view,request:{skills:[{id:93,levels:[10]}]}}),/request.characters/)
  assert.equal(calls.length,0)
  await ask(help)
  await ask({...query,request})
  await ask({view:'capabilities'})
  assert.deepEqual(calls,[{view:'runtime_guide',request:{action:'attack_metadata_profile'}},
    {view:'runtime',request:{action:'attack_metadata_profile',character_id:11,slot:'skill'}},{view:'capabilities'}])
  assert.equal(candidateGuide({methods:[]}).data.runtime_query,undefined)
  assert.equal(candidateGuide({methods:[],features}).data.attack_sources,undefined)
  const queryAttacks={view:'attack_origins',request:{character_id:13,constellation:2}}
  await assert.rejects(ask(queryAttacks),/当前组件未提供/)
  features.push('data.attack_origins.v1')
  assert.equal(candidateGuide({methods:[],features}).data.attack_sources.view,queryAttacks.view)
  await ask(queryAttacks)
  assert.deepEqual(calls.at(-1),queryAttacks)
  const particles={view:'energy_origins',request:{character_id:14,constellation:1,scope:'source_candidates'}}
  features.push('data.energy_origins.v1')
  assert.equal(candidateGuide({methods:[],features}).data.particle_conditions,undefined)
  await assert.rejects(ask(particles),/去掉 scope/)
  assert.deepEqual(calls.at(-1),queryAttacks)
  features.push('data.energy_origins.source_candidates.v1')
  assert.match(candidateGuide({methods:[],features}).data.particle_conditions,/source_candidates/)
  await ask(particles)
  assert.deepEqual(calls.at(-1),particles)
  const counter={view:'counter_origins',request:{character_id:55,constellation:0,key:'value'}}
  assert.equal(candidateGuide({methods:[],features}).data.counter_sources,undefined)
  await assert.rejects(ask(counter),/当前组件未提供/)
  features.push('data.counter_origins.v1')
  assert.equal(candidateGuide({methods:[],features}).data.counter_sources.view,counter.view)
  await ask(counter)
  assert.deepEqual(calls.at(-1),counter)
})
test('counter window hypotheses are only offered on capable workers',()=>{
  const features=[]
  const guide=()=>candidateGuide({methods:['candidate.inspect'],features})
  assert.equal(guide().counter_window,undefined)
  features.push('candidate.inspect.counter_window.v1')
  assert.equal(guide().counter_window.request.view,'counter_window')
  assert.match(guide().counter_hits,/hit_id/)
  assert.equal(guide().reaction_window,undefined)
  features.push('candidate.inspect.reaction_window.v1')
  assert.equal(guide().reaction_window.request.view,'reaction_window')
  assert.match(guide().reaction_check,/reaction_types/)
})
test('cross-segment selector union is opt-in and independent of cartesian selectors',()=>{
  const features=['candidate.fill.groups.v1']
  const guide=()=>candidateGuide({methods:['candidate.fill'],features})
  assert.equal(guide().select_parts,undefined)
  features.push('candidate.fill.select_parts.v1')
  assert.equal(guide().select_parts.select.parts.length,3)
})
test('ICD repair guidance depends on both group inspection and explicit split support',()=>{
  const features=['candidate.fill.icd_splits.v1']
  const guide=()=>candidateGuide({methods:['candidate.fill','candidate.inspect'],features})
  assert.equal(guide().icd_splits,undefined)
  features.push('candidate.inspect.icd_groups.v1')
  assert.equal(guide().icd_groups.request.view,'icd_groups')
  assert.equal(guide().icd_splits.preview,true)
  assert.ok(guide().icd_splits.request.icd_splits[0].icd.counter_tag)
  features.push('data.attack_origins.v1')
  assert.equal(guide().icd_source,undefined)
  assert.equal(guide().icd_sources,undefined)
  features.push('candidate.fill.icd_sources.v1')
  assert.equal(guide().icd_source.kind,'from_attack')
  assert.ok(guide().icd_sources.request.icd_sources[0].profile_digest)
  assert.equal(guide().icd_sources.preview,true)
  features.shift()
  assert.equal(guide().icd_splits,undefined)
  features.shift()
  assert.equal(guide().icd_sources,undefined)
})
test('read-only catalog IDs are canonical, and set queries never silently change thresholds',async()=>{
  const defs=new Map(),calls=[],features=['data.qualification.members.v1']
  registerTools({tools:{register:d=>defs.set(d.name,d)},inject(){}},{
    hello:async()=>({features}),request:async(_owner,method,params)=>{calls.push({method,params});return {ok:true}}
  })
  const run=(tool,args)=>defs.get(tool).execute(args,{agent:{id:'qa'},callId:'case'})
  const select=character_ids=>run('gs_query_data',{view:'qualification',request:{character_ids}})
  const ids=Object.freeze(['10',43])
  await select(ids)
  assert.deepEqual(calls,[{method:'data.query',params:{view:'qualification',request:{character_ids:[10,43]}}}])
  for(const id of ['012','1e2',' 5',0,1.5,null,true,'9007199254740993'])
    await assert.rejects(select([id]),/整数编号/)
  for(const list of [[],Array(17).fill(2)])await assert.rejects(select(list),/1 至 16/)
  features.pop()
  await assert.rejects(select(['2']),/当前组件/)
  for(const view of ['context','context_summary'])
    for(const row of [{id:4,count:4},{set_id:4}])
      await assert.rejects(run('gs_query_data',{view,request:{artifact_sets:[row]}}),/set_thresholds/)
  for(const action of ['new_board','new_plan'])
    await assert.rejects(run('gs_candidate',{action,request:{name:'test'}}),/省略 request/)
  assert.equal(calls.length,1)
  await run('gs_query_data',{view:'context',request:{artifact_sets:[{id:'4',set_thresholds:[2,4]}]}})
  assert.deepEqual(calls.at(-1).params.request.artifact_sets,[{id:4,set_thresholds:[2,4]}])
})
test('read-only projections retain raw benefit IDs, reaction contracts and single-query scope',async()=>{
  const defs=new Map(),calls=[],features=['data.registry.v1','data.reaction_profiles.v1']
  const registry={zones:['a','b','c'],damage_types:['x'],benefit_types:[
    {zone:'a',label:'攻击',id:'original-a'},{zone:'b',label:'攻击乘数',id:'original-b'},
    {zone:'c',label:'防御',id:'original-c'}]}
  const profiles={model_schema:{oneOf:[]},qualification_conditions:{required:true},execution_authority:'none'}
  const fields=['profiles','model_templates','required_capability_tags','types']
  for(const key of fields)profiles[key]={lunar_a:{v:'x'},stellar_b:{v:'y'}}
  registerTools({tools:{register:d=>defs.set(d.name,d)},inject(){}},{
    hello:async()=>({features}),request:async(id,method,args,write)=>{
      calls.push([id,method,args,write])
      return args.view==='registry'?registry:profiles
    }})
  const ask=(view,request)=>defs.get('gs_query_data').execute({view,request},{agent:{id:'ro'},callId:'x'})
  const selected=await ask('registry',{zones:['b','c'],label:'攻击'})
  assert.deepEqual(calls,[['ro','data.query',{view:'registry'},undefined]])
  assert.deepEqual(selected.benefit_types,[registry.benefit_types[1]])
  assert.deepEqual(selected.damage_types,['x'])
  assert.equal(selected.selection.total,3)
  assert.equal((await ask('registry',{label:'没有命中'})).selection.matches,0)
  assert.equal(registry.benefit_types.length,3)
  for(const options of [{zones:[]},{zones:['c','c']},{zones:['a','unknown']},{zones:['b'],zone:'c'},{label:''}])
    await assert.rejects(ask('registry',options),/registry|乘区/)
  await ask('registry',{zone:'b'})
  assert.deepEqual(calls.at(-1)[2],{view:'registry',request:{zone:'b'}})
  const one=await ask('reaction_profiles',{reaction_type:'lunar_a'})
  assert.deepEqual(calls.at(-1)[2],{view:'reaction_profiles'})
  assert.equal(one.execution_authority,'none')
  assert.deepEqual(one.qualification_conditions,profiles.qualification_conditions)
  assert.deepEqual(one.model_schema,profiles.model_schema)
  assert.deepEqual(one.available_families,['lunar_a','stellar_b'])
  for(const key of fields)assert.deepEqual(one[key],{lunar_a:profiles[key].lunar_a})
  assert.deepEqual((await ask('reaction_profiles',{})).types,profiles.types)
  for(const reaction_type of ['constructor','other','',null])
    await assert.rejects(ask('reaction_profiles',{reaction_type}),/reaction_profiles|profiles/)
  await assert.rejects(ask('reaction_profiles',{reaction_type:'lunar_a',extra:true}),/reaction_profiles/)
  delete profiles.model_templates.lunar_a
  await assert.rejects(ask('reaction_profiles',{reaction_type:'lunar_a'}),/完整配置/)
  features.splice(0)
  const before=calls.length
  await assert.rejects(ask('registry',{zones:['a']}),/当前组件/)
  await assert.rejects(ask('reaction_profiles',{reaction_type:'lunar_a'}),/旧组件/)
  assert.equal(calls.length,before)
})
test('empty read bodies keep revision checks, and direct hit filters retain both constraints',async()=>{
  const defs=new Map(),calls=[]
  registerTools({tools:{register:d=>defs.set(d.name,d)},inject(){}},{
    hello:async()=>({methods:['candidate.progress']}),request:async(_owner,method,params)=>{
      calls.push({method,params});return {revision:5}
    }
  })
  const run=(name,args)=>defs.get(name).execute(args,{agent:{id:'qa'},callId:'x'})
  for(const action of ['progress','summary']){
    await run('gs_candidate',{action,request:{},expected_revision:5})
    assert.deepEqual(calls.at(-1),{method:'candidate.'+action,params:{}})
    await assert.rejects(run('gs_candidate',{action,request:{},expected_revision:4}),/stale_revision/)
  }
  await assert.rejects(run('gs_candidate',{action:'progress',request:{fake:true}}),/progress/)
  const q={view:'hits',limit:3,character:'actor',skill:'normal'}
  await run('gs_review_result',{run_id:'r',request:q})
  assert.deepEqual(calls.at(-1).params.request,{view:'hits',limit:3,filters:{character:'actor',skill:'normal'}})
  assert.equal(q.filters,undefined)
  await assert.rejects(run('gs_review_result',{run_id:'r',request:{...q,filters:{skill:'other'}}}),/filters/)
})
test('cached summary reads immutable raw pages under the same owner and document only',()=>{
  const pages=replyPages(), raw=source()
  const {reply_page:r}=pages.offer('qa',undefined,'gs_query_data',raw,'context')
  const first=r.context_summary.request
  raw.items.shift()
  const get=(args,session='qa',doc)=>pages.read(session,doc,args)
  const res=get(first)
  assert.throws(()=>get({id:first.id,pointer:'/items/0/missing'}),/可读取上级.*items.*entity_type/)
  assert.equal(res.item.id,11)
  assert.equal(get(res.next.request).item.id,12)
  assert.equal(get(res.next.request).next,null)
  assert.equal(res.sha256,r.sha256)
  assert.equal(get({id:first.id,pointer:'/items/0/id'}).value,11)
  assert.throws(()=>get(first,'other'),/reply_unavailable/)
  assert.throws(()=>get(first,'qa','other'),/reply_unavailable/)
  for(const args of [{...first,raw:true},{...first,context_summary:{maxBytes:1e9}}])
    assert.throws(()=>get(args),/reply_page_invalid/)
  const other=pages.offer('qa',undefined,'gs_candidate',source()).reply_page
  assert.equal(other.context_summary,undefined)
  assert.throws(()=>get({...first,id:other.next.request.id}),/reply_page_invalid/)
})
