import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInbox } from '../host/inbox.mjs'
import { documentId } from '../host/task-store.mjs'
import { reviewFocus, reviewHints } from '../host/review-checks.mjs'

const content = { can_apply:true, title:'试验',summary:{total_damage:123},
  changes:{kind:'create',fields:['team']},current_revision:null,
  review:{run_id:'run',revision:7,input_sha256:'a',target_kind:'whiteboard',document_id:'doc',
    result_fingerprint:'b',expected_target_sha256:null,target_fingerprint:'c'} }
async function fixture(t, apply, custom) {
  const root = await mkdtemp(join(tmpdir(),'genshin-inbox-test-'))
  const stores = []
  t.after(async () => {
    await Promise.all(stores.map(store => store.close()))
    await rm(root,{force:true,recursive:true})
  })
  const ops = []
  const open = () => {
    const box = createInbox(root,async (session, method, params, op) => {
      if (custom) return custom(session,method,params,op)
      assert.equal(session,'source-session')
      if (method === 'whiteboard.review') return content
      assert.equal(method,'whiteboard.apply')
      assert.deepEqual(params,{review:content.review})
      ops.push(op)
      return apply ? apply(op,ops.length) : { status:'applied',target_kind:'whiteboard' }
    })
    stores.push(box)
    return box
  }
  return {box:open(),open,ops,root}
}
test('draft-only approval never claims calculation acceptance or a file export',async t=>{
  const {box}=await fixture(t,null,async (_session,method)=>method==='whiteboard.draft'
    ? {...content,draft_only:true,summary:null}
    : {status:'applied',target_kind:'whiteboard'})
  const submitted=await box.submit('test',undefined,undefined,7)
  assert.equal(submitted.calculation_state,'input_only')
  assert.equal(submitted.file_state,'not_checked')
  assert.match(submitted.message,/只审核输入/)
  await box.approve((await box.list()).items[0].ticket,async()=>true)
  const saved=await box.status('test','run')
  assert.equal(saved.calculation_state,'input_only')
  assert.equal(saved.document_state,'applied')
  assert.equal(saved.awaiting,null)
})

test('calculated review carries only known hints, never changes the approval or user decision',async t=>{
  const checks={version:1,scope:'current',acceptance_effect:'none',
    counts:{missed_contacts:8,level_differences:5,weapon_other_frontline:3,unknown:7,
            mixed_crit_groups:0,unsampled_bursts:-1,pending_slots:'untrusted'}}
  const {box,open}=await fixture(t,null,async (owner,method,args)=>{
    if(method==='whiteboard.review')return {...content,review_checks:checks}
    assert.equal(method,'whiteboard.apply')
    assert.deepEqual(args,{review:content.review})
    return {status:'applied',target_kind:'whiteboard'}
  })
  const sent=await box.submit('source-session','run')
  assert.equal(sent.document_state,'waiting_for_user')
  assert.equal(sent.applied,false)
  assert.equal(sent.review_focus.length,3)
  assert.match(sent.review_focus[0],/5 项动作/)
  assert.match(sent.review_focus[1],/8 次攻击落空/)
  assert.match(sent.review_focus[2],/3 次武器产球/)
  assert.doesNotMatch(JSON.stringify(sent),/untrusted|unknown/)
  const restored=open()
  const [item]=(await restored.list()).items
  assert.deepEqual(item.reviewFocus,sent.review_focus)
  assert.deepEqual(item.reviewChecks,[
    {code:'level_differences',count:5,text:sent.review_focus[0]},
    {code:'missed_contacts',count:8,text:sent.review_focus[1]},
    {code:'weapon_other_frontline',count:3,text:sent.review_focus[2]}
  ])
  assert.doesNotMatch(JSON.stringify(item),/untrusted|unknown|pending_slots|unsampled_bursts/)
  assert.equal((await restored.approve(item.ticket,async()=>false)).applied,false)
  assert.equal((await restored.approve(item.ticket,async()=>true)).applied,true)
  assert.deepEqual((await restored.status('source-session','run')).review_focus,sent.review_focus)
  assert.equal(reviewFocus(undefined),undefined)
  assert.equal(reviewFocus({...checks,version:2}),undefined)
  assert.equal(reviewFocus({...checks,scope:'other'}),undefined)
  assert.equal(reviewFocus({...checks,scope:'historical'}).length,1)
  assert.deepEqual(reviewFocus({...checks,counts:{}}),[])
  assert.match(reviewFocus({...checks,counts:{equipment_source_conflicts:2}})[0],/2 组手工效果/)
  assert.deepEqual(reviewFocus({...checks,counts:{equipment_source_conflicts:'untrusted'}}),[])
  assert.match(reviewFocus({...checks,counts:{declared_roll_conflicts:2}})[0],/2 份配装声明/)
  assert.deepEqual(reviewFocus({...checks,counts:{declared_roll_conflicts:'untrusted'}}),[])
  assert.match(reviewFocus({...checks,counts:{negative_enemy_reductions:2}})[0],/2 项手工减抗/)
  assert.deepEqual(reviewFocus({...checks,counts:{negative_enemy_reductions:'untrusted'}}),[])
})

test('only local cards get structured hints, preserving flow text, scope and the original receipt',async t=>{
  const checks={version:1,scope:'partial',acceptance_effect:'none',counts:{
    declared_roll_conflicts:2,unsampled_bursts:1,private_name:12,level_differences:'invalid'}}
  const flow=['编排复核范围为本稿记录，仍须判断游戏规则。','报告截止 40 秒','某次回能为手填假设']
  const {box,open}=await fixture(t,null,async (_,method)=>method==='whiteboard.review'?
    {...content,review_checks:checks}:{...content,review_checks:checks,draft_only:true,flow_notes:flow})
  const receipt=await box.submit('source-session','run',undefined,undefined,{verify:()=>flow})
  assert.deepEqual(receipt.review_focus,[...flow,...reviewFocus(checks)])
  assert.doesNotMatch(JSON.stringify(receipt),/reviewChecks|declared_roll_conflicts|private_name|invalid/)
  const row=(await open().list()).items[0]
  assert.deepEqual(row.reviewChecks.map(x=>x.code),[
    'flow','flow','flow','declared_roll_conflicts','unsampled_bursts','partial'])
  assert.deepEqual(row.reviewChecks.map(x=>x.text),receipt.review_focus)
  assert.deepEqual(row.reviewFocus,receipt.review_focus)
  assert.doesNotMatch(JSON.stringify(await box.sessionReviews('source-session')),/reviewChecks|reviewFocus|手填假设/)
  for(const scope of ['historical','unavailable']){
    const hints=reviewHints({...checks,scope})
    assert.deepEqual(hints,[{code:scope,text:reviewFocus({...checks,scope})[0]}])
  }
  assert.equal(reviewHints({...checks,acceptance_effect:'changed'}),undefined)
  assert.equal(reviewHints({...checks,version:2}),undefined)
  assert.equal(reviewHints({...checks,counts:[]}),undefined)
  const draft=await box.submit('other',undefined,undefined,7)
  assert.equal(draft.review_focus,undefined)
  const input=(await box.list()).items.find(r=>r.session==='other')
  assert.equal(input.reviewChecks,undefined)
  assert.equal(input.reviewFocus,undefined)
})

test('an open prompt rejects repeat confirmation and cancelling leaves a pending card without a write',async t=>{
  const {box,ops}=await fixture(t)
  await box.submit('source-session','run')
  const {ticket}=(await box.list()).items[0]
  const prompt=Promise.withResolvers(),answer=Promise.withResolvers()
  const first=box.approve(ticket,()=>{prompt.resolve();return answer.promise})
  await prompt.promise
  assert.deepEqual(await box.approve(ticket,()=>assert.fail('second prompt')),{
    applied:false,reason:'confirmation_in_progress'})
  answer.resolve(false)
  assert.deepEqual(await first,{applied:false,reason:'confirmation_declined'})
  assert.equal((await box.inboxTicket(ticket)).items[0].state,'pending')
  assert.deepEqual(ops,[])
})

test('saved history beyond the first 20 is reachable without hiding pending cards',async t=>{
  t.mock.method(Date,'now',()=>1_800_000_000_000)
  const {box,open}=await fixture(t,null,async (_session,method,args)=>method==='whiteboard.review'
    ? {...content,review:{...content.review,run_id:args.run_id,revision:Number(args.run_id)}}
    : {status:'applied',target_kind:'whiteboard'})
  for(let i=0;i<22;i++){
    await box.submit('test',String(i))
    if(i<21)await box.approve((await box.list()).items[0].ticket,async()=>true)
  }
  const first=await box.list(),next=await open().list(20)
  assert.equal(first.savedCount,21)
  assert.equal(first.saved.length,20)
  assert.equal(next.saved.length,1)
  assert.equal(next.savedOffset,20)
  assert.equal(new Set([...first.saved,...next.saved].map(c=>c.revision)).size,21)
  assert.deepEqual(first.items,next.items)
  assert.equal(next.items.length,1)
  // Same-millisecond submissions must use exactly the history's ticket tie-break.
  assert.deepEqual(await box.inboxTicket(next.saved[0].ticket),next)
  assert.deepEqual(await box.inboxTicket(first.saved[19].ticket),first)
  assert.deepEqual(await box.inboxTicket(next.items[0].ticket),first)
  const current=await box.sessionReviews('test')
  assert.equal(current.savedCount,21)
  assert.equal(current.items.length,6)
  assert.deepEqual(current.items.map(c=>c.revision),[21,20,19,18,17,16])
  assert.equal(current.items[0].ticket,first.items[0].ticket)
  assert.equal(current.items[0].createdAt,new Date(Date.now()).toISOString())
  await assert.rejects(box.list(-1),/invalid_saved_offset/)
  await assert.rejects(box.list(0.5),/invalid_saved_offset/)
})

test('user consent binds the stored session and revision; repeated approval writes once',async t => {
  const {box,ops} = await fixture(t)
  const model = await box.submit('source-session','run')
  assert.equal(model.state,'waiting_for_user')
  assert.equal(model.calculation_state,'accepted')
  assert.equal(model.document_state,'waiting_for_user')
  assert.equal(model.awaiting,'save_document_decision')
  assert.match(model.message,/按输入完成计算.*核对机制和假设.*保存正式文档/)
  assert.deepEqual(await box.status('source-session','run'),model)
  assert.deepEqual(JSON.parse(JSON.stringify(model)),model,'DSH requires lossless JSON')
  assert.equal('ticket' in model,false)
  await box.submit('source-session','run')
  const {items} = await box.list()
  assert.equal(items.length,1)
  const [preview] = items
  assert.equal(preview.targetId,'doc')
  const no=await box.approve(preview.ticket,async () => false)
  assert.equal(no.applied,false)
  assert.equal(ops.length,0)
  assert.equal((await box.approve(preview.ticket,async shown => {
    assert.equal(shown.revision,7); assert.equal(shown.session,'source-session'); return true
  })).applied,true)
  assert.equal((await box.approve(preview.ticket,async () => assert.fail())).applied,true)
  assert.deepEqual(ops,[preview.ticket])
  assert.equal((await box.list()).savedCount,1)
  const saved=await box.status('source-session','run')
  assert.equal(saved.calculation_state,'accepted')
  assert.equal(saved.document_state,'applied')
  assert.equal(saved.file_state,'not_checked')
  assert.equal(saved.awaiting,null)
  assert.deepEqual(await box.submit('source-session','run'),saved)
})
test('restart after a lost acknowledgement reuses the approved operation; stale or dismissed tickets cannot write', async t => {
  const {box,open,ops} = await fixture(t,(_,i) => {
    if (i===1) throw new Error('ack_lost')
    return {status:'already_current',target_kind:'whiteboard'}
  })
  await box.submit('source-session','run')
  const {ticket}=(await box.list()).items[0]
  assert.deepEqual(await box.approve(ticket,async()=>true),{applied:false,state:'applying',reason:'pending_recovery'})
  const restored=open()
  assert.equal((await restored.list()).items[0].state,'applying')
  const visible=await restored.sessionReviews('source-session')
  assert.equal(visible.applyingCount,1)
  assert.equal(visible.pendingCount,0)
  assert.equal(visible.savedCount,0)
  assert.equal(visible.items[0].ticket,ticket)
  assert.equal((await restored.inboxTicket(ticket)).items[0].state,'applying')
  assert.equal((await restored.approve(ticket,async()=>assert.fail())).applied,true)
  assert.equal((await restored.inboxTicket(ticket)).saved[0].state,'applied')
  assert.deepEqual(ops,[ticket,ticket])
})
test('dismissal during an open system prompt invalidates the pending consent', async t=>{
  const {box,ops}=await fixture(t)
  await box.submit('source-session','run')
  const {ticket}=(await box.list()).items[0]
  const result=await box.approve(ticket,async()=>{ await box.dismiss(ticket);return true })
  assert.equal(result.applied,false)
  assert.deepEqual(ops,[])
  assert.equal((await box.submit('source-session','run')).state,'dismissed')
})

test('return feedback is scoped, persistent and prevents late application',async t=>{
  const {box,open,ops}=await fixture(t)
  await box.submit('source-session','run')
  const {ticket}=(await box.list()).items[0]
  assert.equal((await box.returnForChanges(ticket,'重查第二轮能量')).returned,true)
  assert.equal((await open().status('source-session','run')).feedback,'重查第二轮能量')
  assert.equal((await box.status('source-session','run')).calculation_state,'accepted')
  assert.equal((await box.status('other','run')).state,'not_submitted')
  assert.equal((await box.status('other','run')).calculation_state,'unknown')
  assert.equal((await box.approve(ticket,async()=>true)).applied,false)
  assert.deepEqual(ops,[])
})

test('named documents survive restart and paginate within this conversation only',async t=>{
  const root=await mkdtemp(join(tmpdir(),'genshin-names-'))
  let inbox=createInbox(root,()=>assert.fail())
  t.after(async()=>{await inbox.close();await rm(root,{recursive:true,force:true})})
  for(let i=0;i<51;i++)await inbox.remember('one','草稿 '+i)
  await inbox.remember('one','草稿 0')
  await inbox.remember('two','另一份')
  await inbox.close()
  inbox=createInbox(root,()=>assert.fail())
  const first=await inbox.documents('one')
  assert.equal(first.documents.length,50)
  assert.equal(first.documents[0],'草稿 0')
  assert.deepEqual((await inbox.documents('one',first.next_before)).documents,['草稿 1'])
  assert.deepEqual((await inbox.documents('two')).documents,['另一份'])
  await assert.rejects(inbox.documents('one',-1),/cursor/)
})

test('conversation links include only that chat and all its remembered aliases, without exposing the review',async t=>{
  const name='同名方案'
  const {box,open,root}=await fixture(t,null,async (session,method,params)=>{
    if(method==='whiteboard.apply')return {status:'applied',target_kind:'whiteboard'}
    return {...content,title:'private-title',summary:{secret:'private-result'},draft_only:method==='whiteboard.draft',
      review:{...content.review,run_id:params.run_id??'draft-7',input_sha256:'private-hash'}}
  })
  assert.deepEqual(await box.sessionReviews('a'),
    {available:true,sessionId:'a',pendingCount:0,applyingCount:0,savedCount:0,items:[]})
  assert.deepEqual(await readdir(root),[])
  await box.remember('a',name)
  await box.remember('b',name)
  // Recovery must not stop at the first page of document_names.
  for(let i=0;i<51;i++)await box.remember('a','other-'+i)
  const a=documentId('a',name), b=documentId('b',name)
  const items=[a,b,documentId('a','unremembered'),'raw'].map((session,i)=>({ticket:'q'+i,session}))
  const linked=await box.requestSources({items})
  assert.deepEqual(linked.items,[{...items[0],sourceSession:'a',document:name},
    {...items[1],sourceSession:'b',document:name},items[2],items[3]])
  assert.equal(items[0].sourceSession,undefined)
  await box.submit(a,'private-run')
  const named=(await box.list()).items[0]
  assert.equal(named.session,a)
  assert.equal(named.sourceSession,'a')
  assert.equal(named.document,name)
  await box.approve(named.ticket,async card=>{
    assert.deepEqual(card,named)
    return true
  })
  await box.submit('a',null,undefined,7)
  await box.submit(b,'private-run')
  await box.submit(documentId('a','unremembered'),'private-legacy')
  const restored=open(),all=await restored.list()
  assert.equal(all.items.find(row=>row.session==='a').sourceSession,'a')
  const legacy=all.items.find(row=>row.session===documentId('a','unremembered'))
  assert.equal(legacy.sourceSession,undefined)
  assert.equal(legacy.document,undefined)
  const local=await restored.sessionReviews('a')
  assert.deepEqual(local,{
    available:true,sessionId:'a',pendingCount:1,applyingCount:0,savedCount:1,
    items:[
      {ticket:all.items.find(row=>row.session==='a').ticket,state:'pending',revision:7,draftOnly:true,
        createdAt:all.items.find(row=>row.session==='a').createdAt},
      {ticket:named.ticket,state:'applied',revision:7,draftOnly:false,document:name,createdAt:named.createdAt}
    ]
  })
  assert.doesNotMatch(JSON.stringify(local),/private|secret|document:|sha256|summary|run_id/)
  const other=await restored.sessionReviews('b')
  assert.deepEqual(other.items.map(row=>row.ticket),[all.items.find(row=>row.session===b).ticket])
  for(const id of [a,b,'desktop-editor:x','genshin-desktop-calculation:y','\u0000','',null]){
    assert.deepEqual(await restored.sessionReviews(id),{available:false,items:[],reason:'assistant_session_required'})
  }
})

test('expired, reissued, returned and dismissed cards cannot redirect to another proposal',async t=>{
  let now=1_800_000_000_000
  t.mock.method(Date,'now',()=>now)
  const {box}=await fixture(t)
  const absent={available:false,items:[],reason:'ticket_unavailable'}
  await box.submit('source-session','run')
  const old=(await box.list()).items[0].ticket
  now+=30*60*1000
  assert.deepEqual((await box.sessionReviews('source-session')).items,[])
  assert.deepEqual(await box.inboxTicket(old),absent)
  await box.submit('source-session','run')
  const current=(await box.list()).items[0].ticket
  assert.notEqual(old,current)
  for(const missing of [old,randomUUID(),'invalid',undefined])assert.deepEqual(await box.inboxTicket(missing),absent)
  await box.returnForChanges(current,'修改')
  assert.deepEqual(await box.inboxTicket(current),absent)
  assert.equal((await box.sessionReviews('source-session')).pendingCount,0)
  const target=await fixture(t)
  await target.box.submit('source-session','run')
  const removed=(await target.box.list()).items[0].ticket
  await target.box.dismiss(removed)
  assert.deepEqual(await target.box.inboxTicket(removed),absent)
})
