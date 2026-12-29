// Isolated React test for the review pane. Build the component in memory,
// without starting the desktop, invoking a model, or touching a user profile.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'

process.env.NODE_ENV='test'
const require=createRequire(new URL('../../../frontend/package.json',import.meta.url))
const {build}=require('vite')
const {output}=await build({configFile:false,logLevel:'error',build:{write:false,minify:false,rollupOptions:{
  input:fileURLToPath(new URL('../client-src/ReviewInbox.tsx',import.meta.url)),
  external:['react','react/jsx-runtime'],preserveEntrySignatures:'strict',output:{format:'cjs'}
}}})
const {JSDOM,VirtualConsole}=require('jsdom')
const log=new VirtualConsole(),errors=[]
log.on('jsdomError',error=>errors.push(error.message))
const dom=new JSDOM('<main id="test"></main>',{pretendToBeVisual:true,virtualConsole:log})
const {window}=dom
const {document}=window
Object.assign(globalThis,{window,document,IS_REACT_ACT_ENVIRONMENT:true})
const React=require('react'),{createElement:h,act}=React
const exports={}
new Function('require','exports',output[0].code)(require,exports)
const root=require('react-dom/client').createRoot(document.getElementById('test'))
const ok=value=>({ok:true,value})
const a={session:'document:aaa',sourceSession:'session-11111111',ticket:'A',title:'同名',kind:'native',
  accepted:true,state:'pending',revision:3,targetId:'alpha',document:'主稿',summary:{dps:1289}}
const b={...a,session:'session-22222222',sourceSession:undefined,ticket:'B',revision:4,targetId:'beta',accepted:false,draftOnly:true}
const c={...a,ticket:'C',state:'applied'}
let pending=[b,a],saved=[c],response,readError=false
const calls=[],open=[],notes=[],indices=[],axes=[],applied=[]
const page=()=>ok({available:true,items:pending,saved,savedCount:saved.length,savedPageSize:20})
function chunk(ticket,role){
  calls.push([role,ticket])
  if(readError)return ok({reason:'artifact_unavailable'})
  const bytes=Buffer.from(JSON.stringify({ticket,role}))
  return ok({bytes:bytes.length,content_base64:bytes.toString('base64'),offset:0,next_offset:null,
    sha256:createHash('sha256').update(bytes).digest('hex')})
}
const api={
  actions:()=>ok({items:[]}),decisions:()=>ok({items:[]}),
  inbox:page,inboxTicket:id=>[...pending,...saved].some(c=>c.ticket===id)?page():
    ok({available:false,reason:'ticket_unavailable',items:[]}),
  approve:async ticket=>{
    calls.push(['approve',ticket])
    const result=await response
    if(result.applied){
      saved=[{...pending.find(c=>c.ticket===ticket),state:'applied'},...saved]
      pending=pending.filter(c=>c.ticket!==ticket)
    }else if(result.reason==='pending_recovery')pending=pending.map(c=>c.ticket===ticket?{...c,state:'applying'}:c)
    return ok(result)
  },
  returnForChanges(ticket,text){
    calls.push(['return',ticket,text])
    pending=pending.filter(c=>c.ticket!==ticket)
    return ok({returned:true})
  },
  reviewResultChunk:ticket=>chunk(ticket,'report'),readDocument:ticket=>chunk(ticket,'document'),
  nativeChunk:ticket=>chunk(ticket,'input')
}
const props={remote:{genshinPluginView:api},canViewResult:true,canOpenReport:true,
  onOpen:(doc,_,card,savedCopy)=>open.push({doc,card,savedCopy}),onViewAxis:(doc,_,card)=>axes.push({doc,card}),
  onFeedback:value=>notes.push(value),onIndex:value=>indices.push(value)}
let request=0
const show=(params={},extra={})=>act(async()=>{
  root.render(h(exports.ReviewInbox,{...props,...extra,focusReview:{...params,request:++request}}))
})
const text=()=>document.body.textContent
const tickets=()=>Array.from(document.querySelectorAll('[data-ticket]'),el=>el.dataset.ticket)
const button=label=>Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()===label)
const click=label=>act(async()=>{
  assert.ok(button(label)&&!button(label).disabled,'Missing or disabled '+label)
  button(label).click()
})
async function until(predicate){
  for(let i=0;i<50;i++){
    if(predicate())return
    await act(async()=>{await delay(10)})
  }
  assert.fail('Did not settle: '+predicate)
}
const approve='确认保存方案…'
try{
  pending=[a]
  await show({ticket:a.ticket},{canViewResult:undefined,canOpenReport:false})
  assert.match(text(),/正在连接计算组件/)
  assert.doesNotMatch(text(),/无法打开计算结果/)
  assert.ok(button('查看结果排轴').disabled)
  assert.equal(button('查看完整方案').disabled,false)
  await show({ticket:a.ticket},{canViewResult:false,canOpenReport:false})
  assert.match(text(),/无法打开计算结果/)
  assert.doesNotMatch(text(),/正在连接计算组件/)
  const reviewChecks=[{code:'flow',text:'报告截止 40 秒'},{code:'flow',text:'一笔回能为手填假设'},
    {code:'unsampled_bursts',count:3,text:'旧版起手核对文案'},
    {code:'equipment_source_conflicts',count:2,text:'旧版来源文案'},
    {code:'partial',text:'部分核对'}]
  const reviewFocus=reviewChecks.map(x=>x.text)
  pending=[{...a,reviewFocus,reviewChecks,currentRevision:2,currentVersion:'original-digest',
    changes:{kind:'replace',fields:['rotation_model','equipment_inputs'],examples:[
      {path:'/rotation_model/actions/0/start',before:'1.2',after:'1.8'},
      {path:'/equipment_inputs/unknown/detail',before:'未填写',after:'2 项'}
    ]}}]
  await show({ticket:a.ticket})
  const priority=value=>document.querySelector('.gs-review-checks[data-priority="'+value+'"]')
  assert.deepEqual([...document.querySelectorAll('.gs-review-checks')].map(n=>n.dataset.priority),
    ['action','check','note'])
  assert.match(priority('action').textContent,/要处理.*2 组手填效果/)
  assert.match(priority('check').textContent,/需核实.*3 次元素爆发.*报告截止 40 秒.*手填假设/)
  assert.match(priority('note').textContent,/普通说明.*部分检查/)
  assert.equal(document.querySelector('.gs-review-checks details,details .gs-review-checks'),null)
  assert.ok(!button(approve).disabled)
  const changes=document.querySelector('.gs-review-changes')
  assert.match(changes.textContent,/已有文档.*版本为 2.*动作和循环.*角色配装.*第 1 个动作.*1.2 → 1.8.*未全部列出/)
  assert.doesNotMatch(changes.textContent,/rotation_model|equipment_inputs|original-digest/)
  const details=document.querySelector('details.gs-review-detail')
  assert.equal(details.open,false)
  assert.match(details.textContent,/高级详情.*original-digest.*\/rotation_model\/actions\/0\/start.*\/equipment_inputs\/unknown\/detail/)
  pending=[{...a,reviewFocus}]
  await show({ticket:a.ticket})
  assert.equal(priority('check').querySelectorAll('li').length,5)
  assert.match(priority('check').textContent,/旧版来源文案/)
  assert.equal(priority('action'),null)
  pending=[b,a]
  await show({session:a.sourceSession})
  assert.deepEqual(tickets(),['A'])
  assert.equal(indices.at(-1).find(c=>c.ticket==='A').session,a.sourceSession)
  const initial=indices.length
  await click('刷新审核列表')
  assert.equal(indices.length,initial)
  const sources=[]
  await show({session:b.session,ticket:'A'},{onSource:id=>{sources.push(id);return true}})
  assert.deepEqual(tickets(),[])
  assert.match(text(),/没有找到指定方案/)
  await click('回到原对话')
  assert.deepEqual(sources,[b.session])
  await show({ticket:'removed'})
  assert.deepEqual(tickets(),[])
  assert.equal(button(approve),undefined)
  const old=api.inboxTicket,slow=Promise.withResolvers()
  api.inboxTicket=id=>id==='old'?slow.promise:old(id)
  await show({ticket:'old'})
  await show({ticket:'A',session:a.sourceSession})
  await act(async()=>slow.resolve(ok({available:true,items:[b]})))
  assert.deepEqual(tickets(),['A'])
  await click('查看结果排轴')
  await until(()=>axes.length)
  assert.equal(axes[0].card.session,a.sourceSession)
  assert.equal(axes[0].card.ticket,'A')
  assert.equal(axes[0].card.state,'pending')
  assert.equal(calls.some(row=>row[0]==='approve'),false)
  const realApprove=api.approve
  api.approve=async()=>{throw Object.assign(Error('请先处理已打开的原神拉表窗口。'),{dialogNotice:true})}
  await click(approve)
  assert.match(text(),/请先处理已打开/)
  assert.doesNotMatch(text(),/没有收到保存结果/)
  api.approve=realApprove
  response={reason:'confirmation_declined',applied:false}
  await click(approve)
  assert.match(text(),/已取消确认/)
  assert.ok(button(approve))
  assert.equal(notes.at(-1).kind,'info')
  assert.equal(open.length,0)
  response={reason:'pending_recovery',applied:false}
  await click(approve)
  assert.match(text(),/上次已确认保存/)
  assert.equal(button(approve),undefined)
  assert.match(priority('action').textContent,/核对写入结果/)
  assert.doesNotMatch(document.querySelector('.gs-review-decision').textContent,/系统确认窗口/)
  api.abandon=()=>ok({reason:'confirmation_declined'})
  await click('放弃恢复')
  assert.match(text(),/已取消放弃恢复.*写入结果还未核实/)
  assert.ok(button('核对写入结果'))
  assert.equal(open.length,0)
  const held=Promise.withResolvers()
  response=held.promise
  await act(async()=>{
    const retry=button('核对写入结果')
    retry.click()
    retry.click()
  })
  assert.equal(calls.filter(row=>row[0]==='approve').length,3)
  await act(async()=>held.resolve({applied:true}))
  await until(()=>open.length===1)
  assert.deepEqual(open[0].doc,{ticket:'A',role:'report'})
  assert.equal(open[0].card.state,'applied')
  assert.equal(open[0].savedCopy,'report')
  assert.equal(notes.at(-1).kind,'saved')
  assert.equal(notes.at(-1).session,a.sourceSession)
  assert.equal(notes.at(-1).revision,a.revision)
  assert.deepEqual(tickets(),['A'])
  assert.ok(button('打开正式文档'))

  await show({ticket:'B'})
  assert.equal(button('打开计算报告'),undefined)
  assert.equal(button('查看结果排轴'),undefined)
  response={applied:true}
  await click('保存输入草稿…')
  await until(()=>open.length===2)
  assert.deepEqual(open[1].doc,{ticket:'B',role:'document'})
  assert.equal(open[1].card.accepted,false)
  assert.equal(open[1].savedCopy,'input')
  pending=[{...a,ticket:'D'}]
  await show({ticket:'D'})
  readError=true
  await click(approve)
  assert.match(notes.at(-1).text,/已保存.*未能打开计算报告/)
  assert.ok(button('打开计算报告'))
  assert.equal(button(approve),undefined)
  readError=false

  pending=[{...a,ticket:'E'}]
  const targets=[{id:'alpha',kind:'native',key:'linked',label:'已分享的输入',
    apply:(bytes,card)=>applied.push({doc:JSON.parse(Buffer.from(bytes).toString()),card})}]
  await show({ticket:'E'},{targets})
  await act(async()=>{
    const target=document.querySelector('select')
    target.value='linked'
    target.dispatchEvent(new window.Event('change',{bubbles:true}))
  })
  await click(approve)
  await until(()=>applied.length===1)
  assert.deepEqual(applied[0].doc,{ticket:'E',role:'document'})
  assert.equal(applied[0].card.ticket,'E')
  assert.equal(applied[0].card.session,a.sourceSession)
  assert.equal(applied[0].card.state,'applied')
  assert.doesNotMatch(notes.at(-1).text,/已带回|已打开/)

  pending=[{...a,ticket:'F'}]
  await show()
  await click('退回并写修改意见')
  const area=document.querySelector('textarea')
  await act(async()=>{
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value').set.call(area,'重算回能')
    area.dispatchEvent(new window.Event('input',{bubbles:true}))
  })
  pending=[{...a,ticket:'G'},...pending]
  await act(async()=>{window.dispatchEvent(new window.Event('focus'))})
  assert.equal(document.querySelector('textarea'),area)
  assert.equal(area.value,'重算回能')
  await click('确认退回')
  assert.deepEqual(calls.at(-1),['return','F','重算回能'])
  assert.deepEqual(tickets(),['G'])
  assert.match(document.querySelector('.gs-review-notice').textContent,/已退回并记录修改意见.*第 3 稿已退回.*读取审核意见并继续修改/)
  assert.ok(button('复制请求'))
  assert.doesNotMatch(document.querySelector('.gs-review-notice').textContent,/重算回能/)
  assert.deepEqual(sources,[b.session])
  // The Host can commit a save before the client loses the last response.
  // Never choose the other identically titled document or play back a write.
  const lost={...a,ticket:'lost'}
  pending=[lost,{...a,ticket:'unrelated',sourceSession:'another-session'}]
  const beforeOpen=open.length
  const writes=[]
  api.approve=ticket=>{
    writes.push(ticket)
    pending=pending.filter(row=>row.ticket!==ticket)
    saved.push({...lost,state:'applied'})
    throw Error('socket closed')
  }
  await show()
  await click(approve)
  assert.deepEqual(writes,['lost'])
  assert.deepEqual(tickets(),['lost'])
  assert.equal(open.length,beforeOpen)
  assert.match(text(),/已保存/)
  assert.doesNotMatch(text(),/未收到操作结果/)
  assert.ok(button('打开计算报告'))
  const interrupted={...a,ticket:'interrupted'}
  pending=[interrupted,...pending]
  api.approve=ticket=>{
    writes.push(ticket)
    interrupted.state='applying'
    return {ok:false}
  }
  await show()
  await click(approve)
  assert.deepEqual(writes,['lost','interrupted'])
  assert.deepEqual(tickets(),['interrupted'])
  assert.ok(button('核对写入结果'))
  assert.equal(button(approve),undefined)
  const noticeCount=notes.length
  await click('刷新审核列表')
  assert.equal(notes.length,noticeCount)
  assert.deepEqual(writes,['lost','interrupted'])
  saved.push({...interrupted,state:'applied'})
  pending=pending.filter(item=>item!==interrupted)
  await click('刷新审核列表')
  assert.match(text(),/已核实这份方案已保存/)
  assert.equal(button('核对写入结果'),undefined)
  assert.equal(open.length,beforeOpen)
  assert.deepEqual(writes,['lost','interrupted'])

  const waiting={...a,ticket:'waiting'}
  pending=[waiting]
  api.approve=ticket=>{writes.push(ticket);return ok({reason:'receipt_unknown',applied:false})}
  await show({ticket:waiting.ticket})
  await click(approve)
  assert.match(text(),/没有收到保存结果.*仍显示待审核.*避免重复保存/)
  assert.equal(notes.at(-1).kind,'error')
  await click('刷新审核列表')
  assert.deepEqual(writes,['lost','interrupted','waiting'])
  api.approve=()=>ok({applied:false,reason:'confirmation_in_progress'})
  await click(approve)
  assert.equal(notes.at(-1).kind,'info')
  assert.match(text(),/请先处理该窗口/)
  assert.equal(button('复制请求'),undefined)
  api.approve=()=>{pending=[];return ok({applied:false,reason:'ticket_expired'})}
  await show({ticket:waiting.ticket},{onSource:id=>{sources.push(id);return true}})
  await click(approve)
  assert.match(document.querySelector('.gs-review-notice').textContent,/审核卡已过期.*第 3 稿的审核已过期/)
  assert.ok(button('复制请求'))
  assert.equal(open.length,beforeOpen)
  assert.deepEqual(sources,[b.session])
  await click('回到原对话')
  assert.deepEqual(sources,[b.session,a.sourceSession])

  // Returning from either preview sends a new navigation request, which
  // unmounts the card while the same inbox reloads its authoritative list.
  const original={...a,ticket:'review-a'}, same={...a,ticket:'same'},
    other={...a,ticket:'other',session:'document:other',sourceSession:b.session}
  pending=[original,same,other]
  const reopen=row=>show({ticket:row.ticket,session:row.sourceSession})
  const draft=()=>document.querySelector('textarea')
  async function write(value){
    if(!draft())await click('退回并写修改意见')
    await act(async()=>{
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value').set.call(draft(),value)
      draft().dispatchEvent(new window.Event('input',{bubbles:true}))
    })
  }
  const unsent=' 先核对第二轮\n再比较配装 '
  const sentCount=()=>calls.filter(r=>r[0]==='return').length
  const initialSent=sentCount()
  await reopen(original)
  await write(unsent)
  for(const [label,views] of [['查看结果排轴',axes],['打开计算报告',open]]){
    const before=views.length
    await click(label)
    await until(()=>views.length===before+1)
    assert.equal(views.at(-1).card.ticket,original.ticket)
    await reopen(original)
    assert.equal(draft()?.value,unsent,label)
  }
  await reopen(same)
  assert.equal(draft(),null)
  await click('移除审核卡')
  await reopen(other)
  assert.equal(draft(),null)
  await write('另一对话的意见')
  await reopen(same)
  assert.equal(button('确认移除'),undefined)
  await reopen(original)
  assert.equal(draft()?.value,unsent)
  await click('取消')
  await click('退回并写修改意见')
  assert.equal(draft()?.value,'')
  await write('准备放弃')
  await act(async()=>draft().dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',isComposing:true,bubbles:true})))
  assert.equal(draft()?.value,'准备放弃')
  await act(async()=>draft().dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true})))
  await reopen(original)
  assert.equal(draft(),null)
  await reopen(other)
  assert.equal(draft()?.value,'另一对话的意见')
  assert.equal(sentCount(),initialSent)
  const realReturn=api.returnForChanges
  api.returnForChanges=()=>{throw Error('response lost')}
  await click('确认退回')
  assert.match(text(),/还不能确认是否已退回/)
  assert.equal(button('复制请求'),undefined)
  assert.equal(draft()?.value,'另一对话的意见')
  api.returnForChanges=()=>ok({returned:false,reason:'feedback_required'})
  await click('确认退回')
  await reopen(other)
  assert.equal(draft()?.value,'另一对话的意见')
  api.returnForChanges=realReturn
  await click('确认退回')
  assert.deepEqual(calls.at(-1),['return',other.ticket,'另一对话的意见'])
  assert.equal(sentCount(),initialSent+1)
  // Even a stale list reintroducing the same id must not resurrect a sent,
  // cancelled or invalidated comment. A different revision is a new card.
  pending=[original,same,other]
  await reopen(other)
  assert.equal(draft(),null)
  await reopen(original)
  await write(unsent)
  pending=[{...original,revision:original.revision+1},same]
  await click('刷新审核列表')
  assert.equal(draft(),null)
  await write('新修订的意见')
  pending=[same]
  await click('刷新审核列表')
  assert.equal(draft(),null)
  pending=[{...original,revision:original.revision+1},same]
  await reopen(original)
  assert.equal(draft(),null)
  await write('会话专用的意见')
  pending=[{...original,revision:original.revision+1,sourceSession:b.session},same]
  await show({ticket:original.ticket})
  assert.equal(draft(),null)
  pending=[original,same]
  await reopen(original)
  await write('只留在这个工作台')
  assert.equal(JSON.stringify([calls,indices,notes]).includes('只留在这个工作台'),false)
  await act(async()=>root.render(null))
  await reopen(original)
  assert.equal(draft(),null)
  assert.equal(sentCount(),initialSent+1)

  // Session navigation must consider outstanding file/permission requests,
  // even when its only review card is an older saved proposal.
  pending=[]
  saved=[c]
  const chat={session:a.sourceSession}
  const file={session:a.session,sourceSession:a.sourceSession,ticket:'file',label:'导出方案',save:true,state:'waiting_for_user'}
  const question={session:a.sourceSession,ticket:'permission',kind:'publication',text:'核对本次资料'}
  const tab=()=>document.querySelector('[aria-label="审核状态"] [aria-pressed="true"]')?.textContent.trim()
  const items=(...items)=>ok({items})
  pending=[{...a,ticket:'last-review',revision:4}]
  await show(chat)
  await write('请核对命中')
  await click('确认退回')
  assert.equal(tab(),'待处理 0')
  assert.deepEqual(tickets(),[])
  assert.match(document.querySelector('.gs-review-notice').textContent,/第 4 稿已退回/)
  await click('刷新审核列表')
  assert.equal(tab(),'待处理 0')
  await click('已保存 1')
  assert.deepEqual(tickets(),['C'])
  pending=[{...a,ticket:'last-dismiss',revision:5}]
  api.dismiss=()=>{pending=[];return ok({dismissed:true})}
  await show(chat)
  await click('移除审核卡')
  await click('确认移除')
  assert.equal(tab(),'待处理 0')
  assert.deepEqual(tickets(),[])
  assert.match(text(),/审核卡已移除，本次没有保存文档/)
  assert.equal(button('复制请求'),undefined)
  api.actions=()=>items(file)
  await show(chat)
  assert.equal(tab(),'待处理 1')
  assert.ok(button('选择保存位置'))
  assert.deepEqual(tickets(),[])
  const delayed=Promise.withResolvers()
  api.actions=()=>items({...file,sourceSession:b.session})
  api.decisions=()=>delayed.promise
  await show(chat)
  assert.deepEqual(tickets(),[])
  assert.equal(button('选择保存位置'),undefined)
  await act(async()=>delayed.resolve(items(question)))
  assert.equal(tab(),'待处理 1')
  assert.ok(button('同意这项资料使用'))
  await click('已保存 1')
  await click('刷新审核列表')
  assert.deepEqual(tickets(),['C'])
  assert.equal(button('同意这项资料使用'),undefined)
  await show({...chat,ticket:c.ticket})
  assert.deepEqual(tickets(),['C'])
  await click('查看此对话的方案')
  assert.ok(button('同意这项资料使用'))
  api.decisions=()=>items({...question,session:b.session})
  await show(chat)
  assert.equal(tab(),'已保存 1')
  assert.deepEqual(tickets(),['C'])
  api.actions=()=>items(file)
  await act(async()=>window.dispatchEvent(new window.Event('focus')))
  assert.equal(tab(),'待处理 1')
  assert.ok(button('选择保存位置'))
  const loadingChoice=Promise.withResolvers()
  api.actions=()=>loadingChoice.promise
  await show(chat)
  await click('已保存 1')
  await act(async()=>loadingChoice.resolve(items(file)))
  assert.equal(tab(),'已保存 1')
  assert.deepEqual(tickets(),['C'])
  const lateFile=Promise.withResolvers()
  api.actions=()=>lateFile.promise
  await show(chat)
  api.actions=()=>items()
  await show(chat)
  await act(async()=>lateFile.resolve(items(file)))
  assert.equal(tab(),'已保存 1')
  assert.equal(button('选择保存位置'),undefined)
  api.decisions=()=>{throw Error('temporary connection failure')}
  await show(chat)
  assert.match(text(),/暂时无法读取资料确认请求/)
  assert.doesNotMatch(text(),/暂无待处理/)
  await click('已保存 1')
  assert.deepEqual(tickets(),['C'])
  assert.deepEqual(errors,[])
  console.log('Review pane verified: prioritized checks, readable changes, navigation, consent, recovery, drafts and handoff.')
}finally{
  await act(async()=>root.unmount())
  window.close()
}
