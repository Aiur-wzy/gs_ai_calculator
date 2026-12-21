import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInbox } from '../host/inbox.mjs'
import { reviewFocus } from '../host/review-checks.mjs'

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
  return {box:open(),open,ops}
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

test('saved history beyond the first 20 is reachable without hiding pending cards',async t=>{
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
  assert.equal((await box.approve(ticket,async()=>true)).applied,false)
  const restored=open()
  assert.equal((await restored.list()).items[0].state,'applying')
  assert.equal((await restored.approve(ticket,async()=>assert.fail())).applied,true)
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
