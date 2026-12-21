import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {candidatePage,replyPages} from '../host/reply-pages.mjs'
import {registerTools} from '../host/tools.mjs'

const big={revision:17,input_sha256:'b'.repeat(64),preflight:{
  status:'unproven',preflight:{checks:{declared_energy:{status:'failed',first_issue:'缺 5 点能量'}},closure_verified:false},
  issues:[{message:'请先补上回能'}],event_log:Array.from({length:1000},(_,i)=>({i,who:'奥黛塔',n:i%13}))}}
const fits=x=>assert.ok(Buffer.byteLength(JSON.stringify(x))<=32768)
test('large array reads stay on the exact native path, document and revision without nesting reply_page',()=>{
  const pointer='/refs'
  const refs=Array.from({length:245},(_,i)=>({i,note:'引用'.repeat(80)}))
  const doc={revision:8,input_sha256:'b'.repeat(64),plan:{refs,other:[1,2,3]}}
  assert.deepEqual(candidatePage(doc,{pointer:'/other'}).value,[1,2,3])
  const collected=[]
  let page=candidatePage(doc,{pointer},'稿件')
  do{
    fits(page)
    assert.equal(page.kind,'array')
    for(const item of page.items){
      assert.equal(item.pointer,'/refs/'+collected.length)
      collected.push(item.value)
    }
    if(!page.next)break
    assert.equal(page.next.action,'read')
    assert.equal(page.next.document,'稿件')
    assert.equal(page.next.expected_revision,8)
    page=candidatePage(doc,page.next.request,page.next.document)
  }while(true)
  assert.deepEqual(collected,refs)
})
test('large preflight keeps actual scope and first failure, each page is complete JSON',()=>{
  const book=replyPages()
  const first=book.offer('a','方案','gs_candidate',big)
  fits(first)
  assert.equal(first.revision,17)
  assert.deepEqual(first.preflight.preflight,big.preflight.preflight)
  assert.deepEqual(first.preflight.issues,big.preflight.issues)
  assert.equal(first.preflight.event_log,undefined)
  const next=first.reply_page.next
  assert.equal(next.document,'方案')
  const top=book.read('a','方案',next.request)
  assert.equal(top.items.find(x=>x.pointer==='/preflight').expand,true)
  let call={...next,request:{...next.request,pointer:'/preflight/event_log',limit:91}}
  const all=[]
  while(call){
    const page=book.read('a',call.document,call.request)
    fits(page)
    assert.equal(page.sha256,first.reply_page.sha256)
    all.push(...page.items.map(x=>x.value))
    call=page.next
  }
  assert.deepEqual(all,big.preflight.event_log)
})
test('a provisional resource gap stays separate from skipped formal checks even after paging',()=>{
  const pending_energy_gap={basis:'declared_rotation_pending_effects',mechanics_executed:false,
    first_shortfall:{character:'a',t:12.2,deficit:0.5},acceptance_effect:'none'}
  const preflight={...big.preflight,preflight:{checks:{declared_energy:{status:'not_checked'}},closure_verified:false}}
  const first=replyPages().offer('a','草稿','gs_candidate',{...big,preflight,pending_energy_gap})
  fits(first)
  assert.equal(first.preflight.preflight.checks.declared_energy.status,'not_checked')
  assert.deepEqual(first.pending_energy_gap,pending_energy_gap)
})
test('a current shortfall and missing action fields survive a long log without committing an arrival',()=>{
  const shortfall_window={character:'a',failure_id:'s',t:9,before:7,deficit:3,
    credits:[{id:'paid',t:8.9,gain:1.5,after:7}],next_unverified_credit:{t:9,delay:0,status:'not_verified'}}
  const action_inputs={basis:'authored_actions',missing:{switch_after:1},example_ids:{switch_after:'s'}}
  const first=replyPages().offer('a','document','gs_candidate',{...big,shortfall_window,action_inputs})
  fits(first)
  assert.deepEqual(first.shortfall_window,shortfall_window)
  assert.deepEqual(first.action_inputs,action_inputs)
  assert.equal(first.preflight.preflight.checks.declared_energy.status,'failed')
  assert.equal(first.pending_energy_gap,undefined)
})
test('original JSON survives arbitrary Unicode and escapes, later edits and scoped key navigation',()=>{
  const book=replyPages(), value={'/~':('冰'.repeat(17)+'🌟\n\t"\\').repeat(1700)}
  const raw=JSON.stringify(value), r=book.offer('s',undefined,'gs_read_skill',value).reply_page
  value['/~']='changed'
  const start=r.next.request
  assert.equal(book.read('s',undefined,{...start,pointer:'/~1~0'}).text.startsWith('冰'),true)
  let request={...start,raw:true},all=''
  while(request){
    const page=book.read('s',undefined,request)
    fits(page)
    assert.ok(!/[\uD800-\uDBFF]$/.test(page.text))
    all+=page.text
    request=page.next?.request
  }
  assert.equal(all,raw)
  assert.equal(createHash('sha256').update(all).digest('hex'),r.sha256)
})
test('no cross-session or cross-document reading, no changing an expired result into a current one',()=>{
  let now=0
  const book=replyPages({maxEntries:1,ttl:5000,now:()=>now})
  const put=()=>book.offer('a',undefined,'gs_candidate',big).reply_page.next.request
  const q=put()
  for(const [owner,doc] of [['b',undefined],['a','work']])assert.throws(()=>book.read(owner,doc,q),/unavailable/)
  for(const bad of [{pointer:'/nonexistent'},{offset:-1},{limit:101},{pointer:'/preflight/event_log/01'},{raw:true,pointer:'/revision'},{extra:1}])
    assert.throws(()=>book.read('a',undefined,{...q,...bad}),/invalid/)
  const r=put()
  assert.throws(()=>book.read('a',undefined,q),/unavailable/)
  now=5000
  assert.throws(()=>book.read('a',undefined,r),/unavailable/)
  const huge=replyPages({maxBytes:500}).offer('a',undefined,'gs_candidate',big)
  assert.equal(huge.revision,17)
  assert.equal(huge.reply_page.next,undefined)
  assert.match(huge.reply_page.message,/未缓存/)
})
test('reading a previous large write does not invoke the worker, mutate document hints or repeat the write',async()=>{
  const tools=new Map(),agent={id:'A'}
  let writes=0,remember=0
  registerTools({inject(){},tools:{register(t){tools.set(t.name,t)}}},{
    remember:()=>{remember++},request:async()=>{writes++;return big}
  })
  const tool=tools.get('gs_candidate')
  const r=await tool.execute({action:'edit',document:'甲',plan:{},expected_revision:16},{agent,callId:'one'})
  const more=r.reply_page.next
  const page=await tool.execute(more,{agent})
  assert.equal(page.sha256,r.reply_page.sha256)
  await assert.rejects(tool.execute({...more,document:'乙'},{agent}),/unavailable/)
  await assert.rejects(tool.execute({...more,plan:{}},{agent}),/invalid/)
  await assert.rejects(tool.execute({...more,expected_revision:17},{agent}),/不带 expected_revision/)
  assert.deepEqual([writes,remember],[1,1])
})
