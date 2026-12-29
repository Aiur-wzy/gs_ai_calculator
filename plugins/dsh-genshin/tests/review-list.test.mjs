import test from 'node:test'
import assert from 'node:assert/strict'
import {matchesReview,readReviewPage,reviewIndex} from '../client-src/review-list.ts'
import {reviewGroups,changeSummary} from '../client-src/review-guidance.ts'

const row=(ticket,session,state='applied')=>({ticket,title:'同名方案',session,state,accepted:true,revision:12})
const current=()=>true
const items=[row('new','B','pending')]
const history=[row('A1','A'),row('B1','B'),{...row('A2','document:opaque'),sourceSession:'A'}]
const page=(start=0)=>({ok:true,value:{available:true,items,saved:history.slice(start,start+2),
  savedOffset:start,savedPageSize:2,savedCount:3}})

test('review priority follows typed observations, leaving prose and unsupported cards unclassified',()=>{
  const card={...row('A','chat','pending'),reviewChecks:[
    {code:'flow',text:'手填假设，尚未核实'},
    {code:'partial',text:'覆盖情况'},
    {code:'unknown',text:'这条没有已知类型'},
    {code:'missed_contacts',count:7,text:'已知提示'},
    {code:'declared_roll_conflicts',count:2,text:'旧文案'},
    {code:'equipment_source_conflicts',count:'3',text:'计数不可用'}
  ],reviewFocus:['旧文案','仅旧版有的提示']}
  const grouped=reviewGroups(card)
  assert.equal(grouped.action.length,1)
  assert.match(grouped.action[0],/2 份配装.*理论配装/)
  assert.match(grouped.check[0],/7 次攻击记为落空/)
  assert.deepEqual(grouped.check.slice(1),['手填假设，尚未核实','这条没有已知类型','计数不可用','仅旧版有的提示'])
  assert.match(grouped.note[0],/部分检查/)
  assert.doesNotMatch(JSON.stringify(grouped),/错误|未通过/)
  assert.deepEqual(reviewGroups({...card,reviewChecks:undefined}),{action:[],check:card.reviewFocus,note:[]})
  assert.deepEqual(reviewGroups({...card,draftOnly:true,accepted:false}),{action:[],check:[],note:[]})
  assert.match(reviewGroups({...card,reviewChecks:[],state:'applying'}).action[0],/核对写入结果/)
})

test('human change examples count only recognized arrays from one and keep opaque file paths out of labels',()=>{
  const examples=['/actions/0/start','/team/1/weapon/level','/rotation_model/actions/8/occupation_end',
    '/manual_template/hits/10/multiplier','/equipment_inputs/17/private_field','/nested~1path/x','/team/mystery/level']
    .map(path=>({path,before:'1',after:'2'}))
  const summary=changeSummary({kind:'replace',fields:['actions','team','equipment_inputs','__proto__'],examples})
  assert.deepEqual(summary.areas,['动作排轴','队伍和配装','角色配装','其他内容'])
  assert.deepEqual(summary.rows.map(r=>r.label),['第 1 个动作 · 开始（秒）','第 2 位队员 · 武器等级',
    '第 9 个动作 · 动作结束（秒）','第 11 条命中 · 倍率'])
  assert.equal(summary.more,true)
  assert.doesNotMatch(JSON.stringify(summary),/actions|private_field|nested|__proto__/)
  assert.deepEqual(changeSummary({kind:'replace',fields:['team'],examples:examples.slice(4)}),{
    areas:['队伍和配装'],rows:[],more:true})
})

test('ticket navigation prefers the host-selected page and still verifies the source',async()=>{
  const api={inboxTicket:ticket=>{assert.equal(ticket,'A2');return page(2)}}
  const result=await readReviewPage(api,{ticket:'A2'},current)
  assert.equal(result.start,2)
  assert.ok(matchesReview(result.saved[0],{ticket:'A2',session:'A'}))
  assert.ok(!matchesReview(result.saved[0],{ticket:'A2',session:'B'}))
  assert.ok(!matchesReview(result.saved[0],{ticket:'A2',session:'document:opaque'}))
  assert.ok(!matchesReview(result.saved[0],{ticket:'A1'}))
  assert.ok(!matchesReview(result.saved[0],{ticket:''}))
})

test('invalidated tickets stay missing and denied requests never fall back to a different route',async()=>{
  const unavailable=reason=>({ok:true,value:{available:false,items:[],reason}})
  const filter={ticket:'new'}
  const result=await readReviewPage({inboxTicket:()=>unavailable('ticket_unavailable'),inbox:page},filter,current)
  assert.equal(result.missing,true)
  assert.equal(result.pending.length,1) // count for the workbench badge only
  await assert.rejects(readReviewPage({inboxTicket:()=>unavailable('confirmation_unavailable'),inbox:page},
    filter,current),/confirmation_unavailable/)
})

test('legacy ticket lookup searches older pages, cancels obsolete reads and rejects a repeated cursor',async()=>{
  const api={inbox:page,inboxPage:page}
  const filter={ticket:'A2',session:'A'}
  for(const old of [api,{...api,inboxTicket:()=>({ok:false,error:{statusCode:404}})},
    {...api,inboxTicket:()=>{throw Error('method_not_found')}}]){
    const result=await readReviewPage(old,filter,current)
    assert.deepEqual(result.saved.map(r=>r.ticket),['A2'])
  }
  assert.equal(await readReviewPage({inbox:page,inboxPage:()=>assert.fail('obsolete read')},filter,()=>false),undefined)
  const stuck=await readReviewPage({...api,inboxPage:()=>page(0)},filter,current)
  assert.equal(stuck.incomplete,true)
  assert.ok(!stuck.saved.some(r=>matchesReview(r,filter)))
})

test('session lookup finds all saved versions and reuses the history on unchanged polls',async()=>{
  const api={inbox:page,inboxPage:page}
  const filter={session:'A'}
  const first=await readReviewPage(api,filter,current)
  const next=await readReviewPage({inbox:page,inboxPage:()=>assert.fail('unexpected second history scan')},filter,current,first)
  assert.deepEqual(next.saved.filter(c=>matchesReview(c,filter)).map(r=>r.ticket),['A1','A2'])
  const refs=reviewIndex([],next)
  assert.equal(refs.find(c=>c.ticket==='A2').session,'A')
  assert.equal('sourceSession' in refs[0],false)
  const later=await readReviewPage(api,{offset:2},current)
  const index=reviewIndex(refs,{...later,pending:[]})
  assert.deepEqual(index.map(c=>c.ticket).sort(),['A1','A2','B1'])
})
