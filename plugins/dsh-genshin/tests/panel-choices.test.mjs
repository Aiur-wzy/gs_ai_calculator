import assert from 'node:assert/strict'
import test from 'node:test'
import {panelChoices} from '../host/panel-choices.mjs'
import {replyPages} from '../host/reply-pages.mjs'
import {registerTools} from '../host/tools.mjs'

const agent={id:'alice'}, info={worker_build_id:'first',methods:['candidate.fill'],
  features:['data.panel_options.v1','candidate.fill.panel_reference.v1']}
const request={db_character_id:7,level:100}
const result={code:0,panel_selection_fingerprint:'b'.repeat(64),data:{request_fingerprint:'a'.repeat(64),
  reference_panel:{atk:785.94123}}}
const fill=(id,other={})=>({expected_revision:3,request:{source:'test',
  characters:[{id:'test',panel_reference_id:id,...other}]}})

test('panel selection is bounded, scoped to the same agent instance and pinned to a worker',()=>{
  let stamp=100
  const cache=panelChoices({capacity:1,ttl:30,now:()=>stamp})
  const req={...request}
  const first=cache.offer(agent,req,result,info)
  req.level=1
  const args=fill(first.panel_reference_id)
  assert.equal(cache.expand(agent,args,info).request.characters[0].panel_reference.request.level,100)
  assert.equal(args.request.characters[0].panel_reference,undefined)
  assert.throws(()=>cache.expand({...agent},args,info),/unavailable/)
  assert.throws(()=>cache.expand(agent,args,{...info,worker_build_id:'new'}),/unavailable/)
  for(const key of ['stats','panel_reference'])
    assert.throws(()=>cache.expand(agent,fill(first.panel_reference_id,{[key]:{}}),info),/只能/)
  const second=cache.offer(agent,request,result,info)
  assert.throws(()=>cache.expand(agent,args,info),/unavailable/)
  stamp+=31
  assert.throws(()=>cache.expand(agent,fill(second.panel_reference_id),info),/unavailable/)
  assert.equal(cache.offer(agent,request,{code:1},info).panel_reference_id,undefined)
})
test('reselection binds the old panel and is available only on supporting components',()=>{
  const cache=panelChoices(), expected_panel='c'.repeat(64)
  const newer={...info,features:[...info.features,'candidate.fill.panel_reselect.v1']}
  const offer=cache.offer(agent,request,result,newer)
  assert.match(offer.selection,/expected_panel/)
  const args=fill(offer.panel_reference_id,{expected_panel})
  assert.deepEqual(cache.expand(agent,args,newer).request.characters[0].expected_panel,expected_panel)
  assert.throws(()=>cache.expand(agent,args,info),/不支持/)
  assert.throws(()=>cache.expand(agent,fill(offer.panel_reference_id,{expected_panel:true}),newer),/expected_panel/)
})
test('only a current capable component offers a selectable panel. Sending a selection does not send calculated stats',async()=>{
  const defs=new Map(), calls=[]
  let hello=info
  registerTools({tools:{register:tool=>defs.set(tool.name,tool)},inject(){}},{
    hello:async()=>hello,request:async(owner,method,args,op)=>{
      calls.push({owner,method,args,op})
      return method==='data.query'?result:{revision:4}
    }})
  const invoke=(name,args)=>defs.get(name).execute(args,{agent,callId:'write'})
  const query=()=>invoke('gs_query_data',{view:'panel',request})
  await invoke('gs_query_data',{view:'panel_options',request:{rarity:5,level:20}})
  const {panel_reference_id:id}=await query()
  assert.ok(id)
  const args={action:'fill',...fill(id)}
  await invoke('gs_candidate',args)
  const sent=calls.at(-1)
  assert.equal(sent.method,'candidate.fill')
  assert.equal(sent.op,'write')
  assert.deepEqual(sent.args.request.characters,[{id:'test',panel_reference:{
    request,request_fingerprint:result.data.request_fingerprint,panel_selection_fingerprint:result.panel_selection_fingerprint}}])
  assert.equal(args.request.characters[0].panel_reference_id,id)
  hello={...info,worker_build_id:'old',features:[]}
  assert.equal((await query()).panel_reference_id,undefined)
  await assert.rejects(invoke('gs_query_data',{view:'panel_options',request:{rarity:5,level:20}}),/未提供/)
  await assert.rejects(invoke('gs_candidate',args),/unavailable/)
})

test('native assist and whiteboard previews offer the same reusable input without re-querying or editing',async()=>{
  const definitions=new Map(), calls=[]
  let hello=info
  const {panel_selection_fingerprint:selection,...operation}=result
  const binding={candidate_revision:0,stale_after_input_or_database_change:true}
  const response={revision:2,writes:false,panel_selection_fingerprint:selection,operation:{
    ...operation,data:{...operation.data,database_source:{version_line:'release'},comparison_binding:binding}}}
  registerTools({inject(){},tools:{register:tool=>definitions.set(tool.name,tool)}},{
    hello:async()=>hello,
    request:async(owner,method,params)=>{
      calls.push({owner,method,params})
      if(method==='candidate.assist')return response
      assert.equal(method,'candidate.fill')
      return {revision:4}
    }})
  const candidate=(args,who=agent)=>definitions.get('gs_candidate').execute(args,{agent:who,callId:'test'})
  const raw={...request}
  const args={action:'assist',expected_revision:2,preview:true,
    request:{name:'gs_reference_panel',arguments:{request:raw}}}
  const offered=await candidate(args)
  assert.ok(offered.panel_reference_id)
  assert.equal(offered.writes,false)
  assert.deepEqual(offered.operation,response.operation)
  assert.equal(response.panel_reference_id,undefined)
  assert.deepEqual(calls.map(row=>row.method),['candidate.assist'])
  const adopt={action:'fill',...fill(offered.panel_reference_id)}
  raw.level=1
  await assert.rejects(candidate(adopt,{...agent}),/unavailable/)
  await candidate(adopt)
  assert.deepEqual(calls.map(row=>row.method),['candidate.assist','candidate.fill'])
  assert.deepEqual(calls.at(-1).params.request.characters,[{id:'test',panel_reference:{
    request,request_fingerprint:result.data.request_fingerprint,panel_selection_fingerprint:selection}}])
  hello={...info,worker_build_id:'different'}
  await assert.rejects(candidate(adopt),/unavailable/)
})

test('older assist keeps its read-only comparison. Unsupported or unverifiable results never offer a choice',()=>{
  const panels=panelChoices()
  const {panel_selection_fingerprint:selection,...operation}=result
  const prior={revision:2,writes:false,operation:{
    ...operation,data:{...operation.data,database_source:{version_line:'release'}}}}
  const signed={...prior,panel_selection_fingerprint:selection}
  assert.equal(panels.assist(agent,request,prior,{features:[]}),prior)
  const hint=panels.assist(agent,request,prior,info)
  assert.match(hint.selection,/gs_query_data/)
  assert.equal(hint.panel_reference_id,undefined)
  assert.equal(hint.operation,prior.operation)
  const beta={...signed,operation:{...operation,data:{...operation.data,database_source:{version_line:'beta'}}}}
  for(const input of [beta,{...signed,writes:true},{...signed,operation:{code:1}},
    {writes:false,definition:{}},{...signed,panel_selection_fingerprint:'invalid'}]){
    assert.equal(panels.assist(agent,request,input,info),input)
  }
})

test('both paths summarize the submitted choices and native checks without treating a bound as an exact target',()=>{
  const panels=panelChoices()
  const input={...request,artifacts:{rarity:5,level:20,sands:'FIGHT_PROP_ATTACK_PERCENT',
    goblet:'FIGHT_PROP_ELEC_ADD_HURT',circlet:'FIGHT_PROP_CRITICAL_HURT'},
    substats:[{prop_type:'FIGHT_PROP_CRITICAL',count:2.5,value_per_roll:0.033,source:'free-form source'},
      {prop_type:'FIGHT_PROP_ATTACK',count:4,value_per_roll:15,source:'free-form source'}],
    static_contributions:[{contribution_id:'example',stat:'em',operation:'flat',value:30,source:'free-form source'}]}
  const data={...result.data,database_source:{version_line:'release'},budget:{comparisons:{
    total:{used:6.5,limit:10,status:'within_limit'},crit_total:{used:2.5,limit:null,status:'not_compared'}}},
    roll_feasibility:{status:'bounds_passed'},warnings:[{code:'passives_explicit_only'},
      {code:'roll_budget_not_fully_compared'},{code:'non_static_set_effect_excluded'}]}
  const receipt={...result,data}
  const direct=panels.offer(agent,input,receipt,info)
  const assist=panels.assist(agent,input,{writes:false,panel_selection_fingerprint:result.panel_selection_fingerprint,
    operation:{code:0,data}},info)
  assert.equal(assist.selection,direct.selection)
  for(const part of ['先对照原题','要求用满时请另核','5星+20','沙选攻击力百分比','杯选雷伤加成','冠选暴击伤害',
    '暴击率×2.5','固定攻击力×4','有效词条合计 6.5 条，上限 10（上限内）','双暴合计 2.5 条（未比较上限）',
    '逐件可行性未证实','套装效果未自动计入','1 项常驻贡献','条件增益另按触发处理','panel_reference_id']){
    assert.ok(direct.selection.includes(part),part)
  }
  assert.doesNotMatch(direct.selection,/free-form source|超限|上限 null/)
  assert.equal(direct.data,data)
  assert.deepEqual(panels.expand(agent,fill(assist.panel_reference_id),info).request.characters[0].panel_reference.request,input)
})

test('warning summaries and selection survive a large paged reply and advisory failures do not gate the choice',()=>{
  const panels=panelChoices()
  const input={...request,substats:Array.from({length:64},()=>({prop_type:'FIGHT_PROP_CHARGE_EFFICIENCY',
    count:1.125,value_per_roll:0.05,source:'explicit'}))}
  const data={...result.data,contributions:[{source_refs:['x'.repeat(40_000)]}],
    completeness:'partial',missing_inputs:[{code:'weapon_selection_missing'}],differences:[{stat:'atk'}],
    budget:{exceeded:true,comparisons:{total:{used:72,limit:32,status:'exceeded'},
      crit_total:{used:0,limit:0,status:'within_limit'}}},
    roll_feasibility:{status:'infeasible',issues:[{prop_type:'FIGHT_PROP_CHARGE_EFFICIENCY',requested:72,maximum:30}]},
    warnings:[{code:'aggregate_roll_infeasible'},{code:'roll_budget_exceeded'},{code:'weapon_property_unmapped'}]}
  const receipt=panels.offer(agent,input,{...result,data},info)
  const first=replyPages().offer('alice',undefined,'gs_query_data',receipt)
  assert.ok(first.reply_page)
  assert.ok(first.panel_reference_id)
  assert.equal(first.selection,receipt.selection)
  assert.ok(Buffer.byteLength(JSON.stringify(first.selection))<=1700)
  for(const part of ['超限','双暴合计 0 条，上限 0','资料或输入不完整','词条容量不足','元素充能效率申请 72，上界 30',
    '未映射的装备属性','1 项差异','仅列部分']){
    assert.ok(first.selection.includes(part),part)
  }
  assert.deepEqual(panels.expand(agent,fill(first.panel_reference_id),info).request.characters[0].panel_reference.request,input)
})

test('unavailable or unknown facts do not become zero usage, a guessed main stat, or a successful check',()=>{
  const panels=panelChoices()
  const input={...request,artifacts:{goblet:'FIGHT_PROP_NEW'},substats:[null,{prop_type:'FIGHT_PROP_CRITICAL'}]}
  const data={...result.data,roll_feasibility:{status:'unknown'},warnings:[null,{code:'future',message:'free-form text'}]}
  const receipt=panels.offer(agent,input,{...result,data},info)
  assert.ok(receipt.panel_reference_id)
  assert.match(receipt.selection,/容量未核实/)
  assert.doesNotMatch(receipt.selection,/合计|申请主词条|申请副词条|上限内|通过|free-form text/)
})
