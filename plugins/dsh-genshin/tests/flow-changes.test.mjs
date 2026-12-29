import test from 'node:test'
import assert from 'node:assert/strict'
import {changeFacts,projectFlow,reviewNotes} from '../host/flow/controller.mjs'

const header={status:'compared',previous:{revision:2},
  items:[{kind:'formula_refs_changed',event_id:'x'}],next_offset:1}
const p={run:'r',revision:3,sha:'a'.repeat(64)}
function summary(data) {
  const record={head:{revision:p.revision,input_sha256:p.sha},run:p.run,verified:true,
    changes:changeFacts({...header,...data})}
  const flow=projectFlow(p,record,'active')
  assert.equal(flow.checks,'executed')
  assert.ok(reviewNotes(flow,false).includes(flow.facts[0]))
  return flow.facts[0]
}

test('summary uses independent totals and their intersection even with a single page item',()=>{
  const counts={formula_refs_changed:12,hit_amount_changed:14,reaction_changed:3}
  const text=summary({counts,hit_amount_and_refs_changed:8})
  assert.match(text,/14 条命中数值改变，12 条命中公式引用改变，二者重合 8 条，3 项反应变化，明细有后页/)
  assert.doesNotMatch(text,/26 条|总数未知/)
  assert.match(summary({counts:{formula_refs_changed:5},hit_amount_and_refs_changed:0}),
    /0 条命中数值改变，5 条命中公式引用改变，二者重合 0 条/)
})

test('an older worker cannot establish the total when changed references hide amounts',()=>{
  const refs={formula_refs_changed:31}
  const only=summary({counts:refs})
  assert.match(only,/31 条命中公式引用改变，数值变化总数未知/)
  assert.doesNotMatch(only,/0 条命中数值改变|二者重合/)
  assert.match(summary({counts:{...refs,hit_amount_changed:4}}),
    /31 条命中公式引用改变，另有 4 条引用未变但数值改变，数值变化总数未知/)
  assert.match(summary({counts:{hit_amount_changed:4},items:[],next_offset:null}),/4 条命中数值改变/)
})

test('invalid totals or overlap do not give the current review false evidence',()=>{
  const counts={formula_refs_changed:4,hit_amount_changed:3}
  for(const value of [4,-1,1.5,'2',null]) {
    assert.equal(changeFacts({...header,counts,hit_amount_and_refs_changed:value}),undefined)
  }
  for(const invalid of [[],{formula_refs_changed:-1},{hit_amount_changed:'0'}]) {
    assert.equal(changeFacts({...header,counts:invalid}),undefined)
  }
})
