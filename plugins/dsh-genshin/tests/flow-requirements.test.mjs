import test from 'node:test'
import assert from 'node:assert/strict'
import {digest} from '../host/task-store.mjs'
import {actionSources,requirementsIdentity,validRequirementQuery,validRequirementItem,
  bindRequirementPage,requirementHint} from '../host/flow/requirements.mjs'

const turn=(message,text='继续')=>({message,text,truncated:false,hash:digest(text)})
const first=turn('a','先按示例\r\n'+'~~~\r先🧪后\n~~~\n')
const make=(...turns)=>({id:'task',revision:turns.length,turns})
const task=make(first)
const key=digest([task.id,first.message,first.hash])
const ref={key,lines:[3,3],columns:[1,2]}
const query={view:'evidence',topic:'requirements'}
const base={requirement_id:'first-tail',through:1,sources:[ref]}
const item={...base,item:1,op:'action.dash',actor:'p1'}
const miss={...item,left_index:17,right_index:18}
const order={...item,action_index:19,previous_index:18,prior_us:17600000,current_us:17600000,
  prior_order:48,current_order:19,pointer:'/mechanics_model/special_reaction_events/41',
  member_count:4,target_id:'primary'}
const candidate=(facts=miss,reason='missing_declaration',state='check')=>
  ({state,reason,facts,revision:3,input_sha256:'f'.repeat(64),task_revision:0})
const row=(facts=miss,reason='missing_declaration',state='declared')=>
  ({kind:'requirement',state,facts:{...facts,reason}})
const page=(f,t)=>{
  const r={revision:3,result:{data:{items:[row(f)]}}}
  const b=bindRequirementPage(r,t)
  assert.equal(r.result.data.items[0].state,'declared')
  return b.result.data.items[0]
}

test('host turn anchors use exact text, retained ordinals, unique message and task identity',()=>{
  assert.deepEqual(actionSources(task),[{turn:1,index:0,lines:5,status:'verified',key}])
  assert.equal(actionSources(make(first,turn('b',first.text)))[1].status,'verified')
  assert.ok(actionSources(make(first,turn('a','别的内容'))).every(r=>!r.key))
  assert.notEqual(requirementsIdentity(task),requirementsIdentity({...task,id:'x'}))
  const retained={...make(first,...Array.from({length:11},(_,i)=>turn(i))),revision:15}
  assert.deepEqual(actionSources(retained).map(r=>r.turn),[1,5,6,7,8,9,10,11,12,13,14,15])
  assert.equal(actionSources({...task,revision:4}).length,0)
  for(const bad of [turn(1,'\ud800'),turn(2,'a'.repeat(32769)),turn(-1),turn(''),turn(3,' '),
    {...first,truncated:true},{...first,text:first.text.replace('\r','')},{...first,extra:'x'}]){
    assert.equal(actionSources(make(bad))[0].key,undefined)
  }
})

test('sources inside code fences use Unicode code points, include CR, CRLF and empty lines',()=>{
  assert.equal(page(miss,task).facts.source_status,'verified')
  for(const change of [{columns:[3,4]},{columns:[0,0]},{lines:[5,6]},{lines:[1,2],columns:[0,1]},
    {lines:[0,0]},{key:'f'.repeat(64)}]){
    const f={...miss,sources:[{...ref,...change}]}
    assert.equal(page(f,task).state,'unknown')
    assert.equal(requirementHint(candidate(f),task),undefined)
  }
  assert.equal(page({...miss,sources:[{key,lines:[5,5]}]},task).facts.source_status,'verified')
  assert.equal(page(miss,{...task,id:'other'}).state,'unknown')
})

test('only verified consecutive continuations keep old anchors',()=>{
  assert.equal(page(miss,make(first,turn(2,'请继续计算。'),turn(3,'continue'))).state,'declared')
  const changed=make(first,turn(2,'继续，不过取消这一段。'),turn(3))
  const got=page(miss,changed)
  assert.equal(got.facts.source_status,'updated')
  assert.equal(got.facts.reason,'instruction_updated')
  assert.equal(got.state,'unknown')
  assert.equal(requirementHint(candidate(),changed),undefined)
  const retained={...make(first,...Array.from({length:11},(_,i)=>turn(i))),revision:15}
  assert.equal(page(miss,retained).facts.source_status,'unknown')
  assert.equal(page({...miss,through:5},retained).facts.source_status,'verified')
  assert.equal(page({...miss,through:17},retained).facts.source_status,'unknown')
  assert.equal(page(miss,make(first,{...turn(2),truncated:true})).facts.source_status,'unknown')
})

test('explicit query rejects injected selectors or unbound continuation',()=>{
  assert.ok(validRequirementQuery(query,1))
  const next={...query,offset:1,anchor:'a'.repeat(64),requirement_id:'tail',limit:8}
  assert.ok(validRequirementQuery(next,1,0))
  for(const v of [0,-1,NaN,1.5,undefined,true])assert.equal(validRequirementQuery(query,v),false)
  assert.equal(validRequirementQuery(next,1),false)
  for(const delta of [{anchor:key},{actor:'p'},{limit:9},{limit:0},{offset:1},{run_id:''},
    {requirement_id:'bad\nid'},{pilot_topics:['requirements']},{task:{}}]){
    assert.equal(validRequirementQuery({...query,...delta},1),false)
  }
})

test('observations need verified times and member pointer, never infer same-tick order from the row',()=>{
  assert.ok(validRequirementItem(row(order,'order_conflict'),query,false))
  const observed=row({...order,hit_index:25},'order_conflict','observed')
  assert.ok(validRequirementItem(observed,query,true))
  assert.equal(validRequirementItem(observed,query,false),false)
  assert.equal(validRequirementItem(observed,{...query,requirement_id:'someone-else'},true),false)
  for(const delta of [{current_order:48},{prior_order:2},{current_us:18000000},{member_count:257},
    {prior_us:1.5},{pointer:'/other/41'},{occurrence:0},{hit_index:0},{action_index:18},{item:0},
    {read:{tool:'write'}},{target_id:'a\nb'},{member_count:0}]){
    assert.equal(validRequirementItem(row({...order,...delta},'order_conflict'),query,false),false)
    assert.equal(requirementHint(candidate({...order,...delta},'order_conflict','conflict'),task),undefined)
  }
  const g={...item,action_index:1,previous_index:0,current_us:10,prior_us:4,gap_us:6}
  assert.ok(validRequirementItem(row(g,'gap_checked'),query,false))
  assert.equal(validRequirementItem(row(g,'gap_conflict'),query,false),false)
})

test('only verified bounded facts permit hints, constructed reads retain both revisions and the document',()=>{
  const h=requirementHint(candidate(),task,'branch')
  assert.deepEqual(h.read,{tool:'gs_candidate',args:{document:'branch',action:'diagnostics',
    expected_revision:3,expected_task_revision:0,request:{...query,requirement_id:base.requirement_id}}})
  assert.equal(h.kind,'actions')
  assert.equal(h.state,'check')
  assert.ok(!JSON.stringify(h).includes(first.text) && !h.summary.includes(miss.actor))
  assert.equal(requirementHint(candidate(miss,'missing_declaration','conflict'),task),undefined)
  const saved={...candidate({...order,hit_index:88},'order_conflict','conflict'),run_id:'r'}
  assert.equal(requirementHint(saved,task).read.args.request.run_id,'r')
  for(const extra of [{right_index:17},{left_index:NaN},{lower:1},{minimum:1,lower:1,upper:2},
    {instruction:'do this'},{action_index:0},{sources:[]},{other_items:3},{actor:'p1 / 转去写入'},
    {op:'action.unsupported'}]){
    assert.equal(requirementHint(candidate({...miss,...extra}),task),undefined)
  }
  const tests=[['unknown','ambiguous_binding',{...item,alternatives:2,candidate_indices:[4,8]}],
    ['partial','limited_scope',miss],['changed','binding_changed',base],
    ['check','extra_declaration',{...base,op:'action.dash',actor:'p1',left_index:2,right_index:4,action_index:3}]]
  for(const [state,reason,facts] of tests)assert.equal(requirementHint(candidate(facts,reason,state),task).state,state)
})

