// Desktop Host qualification only. No model, send key, or real user session.
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {dirname,join} from 'node:path'
import {writeFile,readFile} from 'node:fs/promises'

export async function exerciseRecovery(ctx){
  const {profile,hostProfile,session,initial,run,plan,invoke,inbox,root,reportFile,report,
    reviewButton,clickVisible,until,evaluate,command,clickText,selectNavigation}=ctx
  const base=dirname(profile)
  assert.equal(hostProfile,join(base,'dsh','profiles','browser-qa'))
  assert.equal(dirname(dirname(root)),join(base,'domain'))
  assert.equal(report.freshSessionCount,1)
  assert.match(session,/^session-[a-f0-9-]{36}$/)
  const shot=async name=>writeFile(join(dirname(reportFile),name+'.png'),Buffer.from((await command('Page.captureScreenshot',{format:'png'})).data,'base64'))
  const press=(expr,name)=>until(async()=>{
    await evaluate('('+expr+')?.scrollIntoView({block:"center"})')
    return clickVisible(expr)
  },name,12)
  const card=label=>press(reviewButton(label),label)
  const ticket=()=>evaluate("document.querySelector('[data-region=review] [data-ticket]')?.dataset.ticket")
  const composer='.gs-conversation textarea,.gs-conversation [contenteditable=true]'
  const withDraft=()=>evaluate(`[...document.querySelectorAll('${composer}')].some(x=>(x.value||x.textContent).includes('未发送的工作台草稿'))`)
  const open=async()=>{
    if(!await evaluate("document.querySelector('.gs-conversation')?.offsetWidth>0"))await clickText('打开对话')
    await until(()=>evaluate("!!document.querySelector('.gs-assistant-control')?.offsetWidth"),'source conversation opened',10)
    await press("document.querySelector('button[aria-label=刷新助手模式]')",'refresh source')
  }
  await open()
  await press("[...document.querySelectorAll('.gs-assistant-control button')].find(b=>b.innerText.includes('查看待审方案'))",'open submitted proposal from source')
  await until(()=>evaluate("document.querySelector('.gs-review')?.innerText.includes('本次送审的方案')"),'focused proposal')
  assert.equal(await until(ticket,'focused review loaded',10),initial)
  report.chatToTicket=true
  await clickText('收起对话')
  await card('退回并写修改意见')
  await until(()=>evaluate("!!document.querySelector('.gs-review textarea')?.offsetWidth"),'return editor')
  await evaluate("document.querySelector('.gs-review textarea').focus()")
  const feedback='仅限本次隔离验收，请补充名称后重新计算。'
  await command('Input.insertText',{text:feedback})
  await card('确认退回')
  await until(async()=>(await inbox.status(session,run.run_id)).feedback===feedback,'return recorded with original feedback')
  await card('回原对话并填入修改请求')
  await until(()=>evaluate("document.querySelector('.gs-review')?.innerText.includes('已保留')"),'pending user draft preserved',8)
  await shot('returned')
  await open()
  await until(withDraft,'retained chat draft matches',6)
  report.returnedDraftPreserved=true
  // Clear only our own seeded text, never a real draft or attachment.
  const field=`document.querySelector('${composer}')`
  assert.equal(await evaluate(`(()=>{const e=${field};e.focus();return (e.value||e.textContent).trim()})()`),'未发送的工作台草稿')
  for(const type of ['keyDown','keyUp'])await command('Input.dispatchKeyEvent',{type,key:'a',code:'KeyA',windowsVirtualKeyCode:65,modifiers:2})
  for(const type of ['keyDown','keyUp'])await command('Input.dispatchKeyEvent',{type,key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8})
  await until(async()=>!await withDraft(),'cleared only isolated draft',6)
  await clickText('收起对话')
  await card('回原对话并填入修改请求')
  await until(()=>evaluate("!document.querySelector('.genshin-dsh-workbench')?.offsetWidth&&document.body.innerText.includes('继续修改')||[...document.querySelectorAll('textarea')].some(x=>x.offsetWidth&&x.value.includes('继续修改'))"),'draft filled in original DSH conversation',10)
  report.originalChatDraftPrepared=true
  await until(()=>clickVisible(selectNavigation),'return to plugin')
  await until(()=>evaluate("!!document.querySelector('main.genshin-dsh-workbench')"),'reopened plugin')
  // An independent edit through the same production worker, equivalent to the
  // next assistant turn. It must create a new ticket even for the same team.
  const changed=structuredClone(plan)
  changed.manual_template.meta.name='双宗室 · 隔离验收修改稿'
  const edit=await invoke(session,'candidate.edit',{plan:changed,expected_revision:1},'edit2')
  assert.equal(edit.revision,2)
  const rerun=await invoke(session,'run.submit',{expected_revision:edit.revision,input_sha256:edit.input_sha256},'run2')
  await until(async()=>(await invoke(session,'run.get',{run_id:rerun.run_id})).state==='settled','recalculated revision two',80)
  const sendFixture=async prior=>{
    const request=await inbox.submit(session,rerun.run_id)
    assert.equal(request.state,'waiting_for_user')
    await clickText('方案审核')
    await card('刷新审核列表')
    const id=await until(async()=>{const id=await ticket();return id&&id!==prior&&id},'new ticket after resubmission',15)
    assert.equal(await evaluate("document.querySelector('.gs-review')?.innerText.includes('隔离验收修改稿')"),true)
    return id
  }
  const next=await sendFixture(initial)
  report.revisedAfterReturn=true
  // Age only this fresh, pending fixture. Real time, the game DB and Host
  // code are unchanged. The Host must reject before requesting OS approval.
  const store=new DatabaseSync(join(root,'inbox.sqlite'))
  try{
    const result=store.prepare("UPDATE reviews SET expires=? WHERE ticket=? AND state='pending' AND session=?").run(Date.now()-1000,next,session)
    assert.equal(result.changes,1)
  }finally{store.close()}
  assert.equal((await inbox.status(session,rerun.run_id)).state,'expired')
  await card('确认保存方案…')
  await until(()=>evaluate("document.querySelector('.gs-review')?.innerText.includes('填入送审请求')"),'expired ticket offers safe continuation',10)
  await shot('expired')
  assert.equal((await inbox.status(session,rerun.run_id)).state,'expired')
  const latest=await sendFixture(next)
  assert.notEqual(latest,initial)
  report.expiredThenResubmitted=true
  report.resubmittedTicket=latest
  if(process.env.GENSHIN_QA_SEED_HISTORY==='1'){
    // Prepopulate the disposable test container with a known saved example to
    // exercise restart. Only the fixture's inbox instance receives this stub.
    // No UI save, OS interaction, or replacement of the Host's confirm handler.
    assert.equal(process.env.GENSHIN_QA_USER_SAVE,undefined)
    const seeded=await inbox.approve(latest,async item=>
      item.session===session&&item.ticket===latest&&item.state==='pending'&&item.revision===2&&
      item.title===changed.manual_template.meta.name&&item.changes?.kind==='create')
    assert.equal(seeded.applied,true)
    const history=await inbox.list()
    assert.equal(history.savedCount,1)
    assert.equal(history.saved[0].ticket,latest)
    report.seededTestHistory=true
    report.approvedByTester=false
    return
  }
  if(process.env.GENSHIN_QA_USER_SAVE!=='1')return
  // Explicit opt-in. The OS decision is exclusively the human tester's.
  await card('确认保存方案…')
  console.log('Waiting for human confirmation of the isolated, revised test document')
  await until(async()=>{
    if(await evaluate("document.querySelector('.gs-review-notice')?.innerText.includes('已取消确认')"))
      throw new Error('review_confirmation_cancelled_by_tester')
    return (await inbox.status(session,rerun.run_id)).state==='applied'
  },'human-approved document saved',150)
  report.approvedByTester=true
  const receipt=await until(()=>evaluate("[...document.querySelectorAll('.gs-receipt')].find(e=>e.offsetWidth&&e.innerText.includes('隔离验收修改稿')&&e.innerText.includes('已保存'))?.innerText"),'visible save receipt',30)
  report.savedText=receipt
  await until(()=>evaluate("[...document.querySelectorAll('.gs-space:not([hidden]) button')].some(b=>b.offsetWidth&&b.innerText==='查看报告三轴')"),'saved report opened automatically',40)
  await shot('saved')
  await press("[...document.querySelectorAll('.gs-receipt button')].find(b=>b.offsetWidth&&b.innerText==='返回这份审核')",'return to saved document')
  assert.equal(await until(ticket,'saved document located',10),latest)
  await until(()=>evaluate('!!('+reviewButton('打开正式文档')+')'),'saved record has a document')
  report.receiptLinksBack=true
}

export async function verifyReopened({report,reportFile,evaluate,clickText,until,clickVisible,command}){
  const previous=JSON.parse(await readFile(join(dirname(reportFile),'browser.json'),'utf8'))
  assert.ok(previous.seededTestHistory||previous.approvedByTester&&previous.receiptLinksBack)
  report.historyOrigin=previous.seededTestHistory?'isolated_test_fixture':'tester'
  await clickText('收起指引')
  await clickText('方案审核')
  await until(async()=>{
    if(await clickVisible("document.body.innerText.includes('预览版说明')&&[...document.querySelectorAll('button')].find(x=>x.innerText==='继续')"))return false
    if(await clickVisible("document.body.innerText.includes('添加 API Key') && document.querySelector('button[aria-label=关闭]')"))return false
    return clickVisible("[...document.querySelectorAll('.gs-review-controls button')].find(b=>b.innerText.includes('已保存')&&!b.disabled)")
  },'reopen saved list after Host restart',20)
  const saved=await until(()=>evaluate("[...document.querySelectorAll('.gs-review [data-ticket]')].find(e=>e.offsetWidth&&e.innerText.includes('隔离验收修改稿'))?.dataset.ticket"),'reopen revised proposal')
  assert.equal(saved,previous.resubmittedTicket)
  const first=await evaluate("document.querySelector('.gs-review').innerText")
  assert.ok(!first.includes('当前连接无法打开计算结果'))
  report.initialResultState=first.includes('正在连接计算组件')?'connecting':'ready'
  await until(()=>evaluate("[...document.querySelectorAll('.gs-review button')].some(b=>b.offsetWidth&&b.innerText==='打开计算报告'&&!b.disabled)"),'connection resolved to a usable saved report')
  // The account-less Host can show an optional introduction after the
  // calculation worker is ready. Do not capture it over the saved document.
  await until(async()=>{
    if(await clickVisible("document.body.innerText.includes('添加 API Key') && document.querySelector('button[aria-label=关闭]')"))return false
    await evaluate("Promise.all(document.getAnimations().filter(a=>a.effect?.getTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>{})))")
    return evaluate(`(()=>{
      const el=document.querySelector('.gs-review [data-ticket]'),b=el.getBoundingClientRect()
      return !document.body.innerText.includes('添加 API Key')&&el.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2))
    })()`)
  },'unobstructed saved document after restart',15)
  await writeFile(join(dirname(reportFile),'restart.png'),Buffer.from((await command('Page.captureScreenshot',{format:'png'})).data,'base64'))
  await until(async()=>{
    if(await clickVisible("document.body.innerText.includes('添加 API Key') && document.querySelector('button[aria-label=关闭]')"))return false
    return clickVisible("[...document.querySelectorAll('.gs-review button')].find(b=>b.innerText==='打开计算报告'&&!b.disabled)")
  },'open saved report after restart')
  await until(()=>evaluate("[...document.querySelectorAll('.gs-space:not([hidden]) button')].some(b=>b.offsetWidth&&b.innerText==='查看报告三轴')"),'reloaded report verified',60)
  await writeFile(join(dirname(reportFile),'reopened-report.png'),Buffer.from((await command('Page.captureScreenshot',{format:'png'})).data,'base64'))
  report.sameSavedReviewAndReport=true
}
