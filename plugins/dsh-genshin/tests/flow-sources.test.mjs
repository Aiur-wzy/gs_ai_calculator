import assert from 'node:assert/strict'
import test from 'node:test'
import {
  projectSourceReceipt, sourceHint, validSourcePilot, validSourcesPage, validSourcesQuery,
} from '../host/flow/sources.mjs'

const source={kind:'skill',slot:'normal',skill_id:10,level:8,param:7}
const link={mode:'direct',basis:'atk',site:{kind:'hit',id:'first'},source}
const q={view:'evidence',topic:'sources',actor:'a',link}
const stamp='a'.repeat(64)
const facts={character:'a',check:'different',condition_verified:false,rank:1,version_line:'release',
  depot:22,character_id:10,link,pointer:'/manual_template/hits/7',action_owner:'a',hit_owner:'a',
  input_basis:'atk',level:8,slot:'normal',value:1.75,component:'测试|{param7:F2P}',entered:.9,computed:1.75}
const page=(f,state='declared')=>({source_stamp:stamp,checked:1,items:[{kind:'source_link',state,facts:f}]})

test('one direct parameter or one explicit product, no implicit program or alternative source',()=>{
  assert.ok(validSourcesQuery({actor:'a'}))
  assert.ok(validSourcesQuery(q))
  assert.ok(validSourcesQuery({...q,link:{...link,mode:'product',times:{kind:'talent',record:75,rank:1,param:2}}}))
  for(const alt of [undefined,null,{}, {...link,basis:'dmg'}, {...link,mode:'product'}, {...link,script:'x'},
    {...link,site:{kind:'path',id:'../other'}}, {...link,source:{...source,level:true}},
    {...link,source:{...source,checked_ranks:[3,3]}}, {...link,source:{...source,param:0}},
    {...link,source:{...source,slot:'normal',skill_id:'10'}}, {...link,source:{kind:'toString'}}])
    assert.equal(validSourcesQuery({...q,link:alt}),false)
  assert.equal(validSourcesQuery({actor:'a',run_id:'saved'}),false)
  assert.equal(validSourcesQuery({actor:'a\u0000'}),false)
})

test('provider, parameter, measured value and condition stay bound to the original question',()=>{
  assert.ok(validSourcesPage(q,page(facts)))
  for(const bad of [{character:'b'},{input_basis:'hp_max'},{action_owner:'b'},{level:10},{entered:1.75},
    {computed:1.7},{computed:Infinity},{pointer:'file:///unsafe'},{check:'locked'},{condition_verified:true},
    {link:{...link,source:{...source,param:6}}},{link:{...link,site:{kind:'hit',id:'second'}}},{extra:'oops'}])
    assert.equal(validSourcesPage(q,page({...facts,...bad})),false)
  const execution={event_id:'hit:1',hit_index:0,action_id:'action',t:4,expected:100,beneficiary:'a',cycle:0}
  assert.equal(validSourcesPage(q,page({...facts,execution},'observed')),false)
  assert.ok(validSourcesPage({...q,run_id:'current'},page({...facts,execution},'observed')))
  assert.equal(validSourcesPage({...q,run_id:'current'},page({...facts,execution:{...execution,cycle:2}},'observed')),false)
})

test('C1 lock differs from an unresolved slot and cannot be inferred from the current rank alone',()=>{
  const body={character:'a',character_id:2,version_line:'release',rank:0,depot:1,upstream_commit:'sample',
    context_request:{version_line:'release',characters:[{id:2,sections:['talents']}]},check:'selection',
    unlocked:[],locked:[{rank:1,record:21}],unresolved:[2,3,4,5,6]}
  const first=f=>({checked:1,items:[{kind:'source_selection',state:'declared',facts:{...body,...f}}]})
  assert.ok(validSourcesPage({actor:'a'},first({})))
  for(const bad of [{unresolved:[1,2,3,4,5,6]},{locked:[]},{rank:1},{context_request:{}},
    {counter_request:{character_id:2,version_line:'release',constellation:0,examples:true}}])
    assert.equal(validSourcesPage({actor:'a'},first(bad)),false)
})

test('automatic sample has a closed vocabulary and requires an execution identity for observations',()=>{
  const row={reason:'beneficiary_sample',state:'check',facts:{character:'a',hit_id:'id',
    pointer:'/manual_template/hits/0',system:'stellar',reaction:'stellar_superconduct',layers:0,factor:1}}
  assert.ok(validSourcePilot(row))
  assert.equal(sourceHint(row).kind,'sources')
  const execution={hit_index:1,event_id:'test',t:2,system_factor:1}
  const saved={...row,facts:{...row.facts,execution}}
  assert.equal(validSourcePilot(saved),false)
  assert.ok(validSourcePilot({...saved,run_id:'current'}))
  for(const alt of [{state:'conflict'},{reason:'source_locked'},{facts:{...row.facts,read:{tool:'gs_calculate'}}},
    {facts:{...row.facts,layers:1}},{facts:{...row.facts,explicit_pointer:row.facts.pointer}}])
    assert.equal(sourceHint({...row,...alt}),undefined)
})

test('unchanged, stale and preview selections never become current facts',()=>{
  const target={revision:2,input_sha256:stamp}
  const selected_rules={scope:'added',acceptance_effect:'none',snapshots:{release:'x'},
    actors:[{actor:'a',rank:2,character_id:4,depot:1,unlocked:[],version_line:'release'}]}
  const ctx={name:'gs_candidate',args:{action:'arrange'},scope:{target},result:{...target,selected_rules}}
  assert.equal(projectSourceReceipt(ctx).facts.character,'a')
  assert.equal(projectSourceReceipt({...ctx,name:'gs_query_data'}),undefined)
  for(const alt of [{preview:true},{unchanged:true},{revision:1},{input_sha256:'b'.repeat(64)},
    {selected_rules:{...selected_rules,scope:'preview'}},{selected_rules:{...selected_rules,actors:[...selected_rules.actors,...selected_rules.actors]}}])
    assert.equal(projectSourceReceipt({...ctx,result:{...ctx.result,...alt}}),undefined)
})

test('manual sample with no nearby parameter is an invitation to check, not a claim of error',()=>{
  const target={revision:1,input_sha256:stamp}
  const sample={path:'/actions/0/attacks/0/prototype_hit/multiplier',value:1,nearby_params:[],more:false}
  const item={actor:'a',skill_id:20,table_level:6,slot:'skill',manual:{assigned_by_table:false,samples:[sample]}}
  const ctx={name:'gs_candidate',args:{action:'fill'},scope:{target},result:{...target,talent_inputs:{items:[item]}}}
  assert.equal(projectSourceReceipt(ctx).state,'check')
  sample.nearby_params.push(3)
  assert.equal(projectSourceReceipt(ctx),undefined)
})
