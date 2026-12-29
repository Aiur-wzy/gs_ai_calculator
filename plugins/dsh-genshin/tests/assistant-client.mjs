// Headless smoke test for the freshly packaged Client. No DSH, model or GUI.
// Run with Node 24 and a path to the built client/index.mjs.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {createRequire} from 'node:module'
import {setTimeout as delay} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'

const require = createRequire(new URL('../../../frontend/package.json',import.meta.url))
const {JSDOM,VirtualConsole} = require('jsdom')
const errors = [], log = new VirtualConsole()
log.on('jsdomError',e=>{
  // jsdom 26 lacks Chromium's @scope parser.
  if(!String(e.message).includes('Could not parse CSS stylesheet'))errors.push(e.message)
})
const dom = new JSDOM('<div id="root"></div>',{url:'https://workbench.invalid',pretendToBeVisual:true,virtualConsole:log})
const {window} = dom
const {document} = window
let inflations=0
globalThis.DecompressionStream = class extends DecompressionStream {
  constructor(format){super(format);inflations++}
}
globalThis.fetch=()=>{errors.push('unexpected network request');throw Error('offline only')}
Object.assign(globalThis,{window,document,localStorage:window.localStorage,IS_REACT_ACT_ENVIRONMENT:true})
for(const key of ['Element','HTMLElement','SVGElement','Node','MutationObserver','getComputedStyle','AbortController','AbortSignal',
  'requestAnimationFrame','cancelAnimationFrame'])globalThis[key] = window[key]
const React = require('react'), {act,createElement:h} = React
const root = require('react-dom/client').createRoot(document.getElementById('root'))
const ok = value=>({ok:true,value})
let plugin,workbench,Conversation,session,dispose
let Header
const navigation=[]
const readStore=value=>({getSnapshot:()=>value})
const drafts={A:'',B:'我的未发草稿'}
const sourceOpens=[],prefills=[]
const sourceServices={
  sessions:{list:readStore({phase:'ready',ids:['A','B'],byId:{A:{id:'A'},B:{id:'B'}}}),
    binding:sessionId=>({sessionId}),
    retainInfo:id=>readStore({retainedBy:{mainView:sourceOpens.at(-1)===id?1:0}})},
  workspaces:{list:readStore({phase:'ready',archivedSessionIds:[]})},
  layout:{panelInfo:readStore({activePanelId:null})},
  uiWorkspace:{openSession:id=>sourceOpens.push(id)},
}
const input={requestDraftInitialization({sessionId},options){
  prefills.push([sessionId,options.whenDraftExists])
  if(drafts[sessionId])return 'preserved'
  drafts[sessionId]=options.prompt
  return 'applied'
}}
let database='db-7.3.52-r1', reads=0
const states=new Map(), changes=[], late=Promise.withResolvers()
const status=()=>ok({runtime:{state:'ready',database_version:database,
  workbench:{features:['calculate-native-v1','calculate-native-bytes-v1','read-reviewed-result-v1']}},
  updates:{state:'unconfigured',components:[]}})
const api={
  status,check:status,peekShortcut:()=>ok({enabled:false}),
  inbox:()=>ok({available:true,items:[]}),decisions:()=>ok({items:[]}),actions:()=>ok({items:[]}),
  assistantStatus(id){
    reads++
    if(id==='slow')return late.promise
    return ok(states.get(id)??{sessionId:id,available:true,mode:'off',version:0})
  },
  switchAssistantMode(id,mode,version){
    changes.push([id,mode,version])
    if(version!==(states.get(id)?.version??0))return ok({reason:'assistant_mode_changed'})
    const row={sessionId:id,mode:mode==='guided'?'build':mode,guided:mode==='guided',
      version:version+1,available:true,task:{revision:2,document:'甲',stage:'已预检'}}
    if(id==='F')Object.assign(row,{flowVersion:1,supportedModes:['flow','build'],executionState:'selected_idle',
      ...(mode==='flow'?{flow:{phase:'intake',next:'按原题开始',checks:'not_run',calculation:'none',handoff:'not_requested'}}:{})})
    states.set(id,row)
    return ok(row)
  },
}
const slots={
  inject:(_,cb)=>cb(),registerFactory:(_,render)=>{workbench=render},
  register:({name},render)=>{
    if(name==='genshin.official.assistant')Conversation=render
    if(name==='conversation.session.header.utilities')Header=render
  },
  SessionProvider:({children})=>children,
  renderSlot:()=>h(Conversation,{sessionId:session?.sessionId,useSession:f=>f(session),
    useSessions:f=>f({byId:{}}),useConversation:f=>f({activeTargets:new Set()}),
    renderFactorySlot:()=>h('div',{'data-composer':true},'DSH')}),
}
const render=async (id,running=false)=>act(async()=>{
  session=id?{sessionId:id,openState:'open',blank:true,running}:undefined
  root.render(workbench(slots))
})
const button = text=>Array.from(document.querySelectorAll('button')).find(b=>b.textContent===text)
const click = async text=>act(async()=>{assert.ok(button(text),text);button(text).click()})
const selection=()=>document.querySelector('select[aria-label="本聊天的助手模式"]')
const choose = async mode=>act(async()=>{
  const el=selection()
  assert.ok(el && !el.disabled)
  el.value=mode
  el.dispatchEvent(new window.Event('change',{bubbles:true}))
})
async function until(check) {
  for(let i=0;i<75;i++) {
    if(check())return
    await act(async()=>{await delay(20)})
  }
  assert.fail('Client did not reach: '+check)
}
try {
  window.__ModuleLoader__={load({factory}){plugin=factory(name=>{
    assert.ok(['react','react/jsx-runtime','react-dom','react-dom/client','zod'].includes(name))
    return require(name)
  })}}
  const entry=process.argv[2]?pathToFileURL(process.argv[2]):new URL('../client/index.mjs',import.meta.url)
  const {remoteInfo}=await import(new URL('typert.mjs',entry))
  const method=remoteInfo.descriptors.find(d=>d.method==='switchAssistantMode')
  assert.deepEqual(method.parameters.map(p=>p.name),['sessionId','mode','expectedVersion'])
  const [,mode,version]=method.parameters.map(p=>p.codec.create())
  for(const value of ['off','look','review','build','flow','guided','optimize'])assert.equal(mode.parse(value),value)
  assert.throws(()=>mode.parse('unknown'))
  assert.throws(()=>version.parse('1'))
  assert.throws(()=>version.parse(-1))
  assert.equal(method.result.create().parse({sessionId:'S',mode:'off',version:1,available:true}).version,1)
  new Function('window',await readFile(entry,'utf8'))(window)
  let release
  dispose=await plugin.apply({remote:{$mount:async()=>()=>{}},slots,inject:async(_,fn)=>{
    fn({remote:{genshinPluginView:api},slots,inject:(keys,apply)=>{
      if(keys.length===1&&keys[0]==='layout')apply({layout:{selectPanel:id=>navigation.push(id)}})
      if(keys.includes('uiWorkspace'))apply(sourceServices)
      if(keys.includes('conversation'))apply({conversation:{input}})
    },on:(_,cb)=>{release=cb}})
    return {dispose:()=>release?.()}
  }})
  await render()
  assert.equal(document.querySelectorAll('#gs-start-here li').length,3)
  await click('收起指引')
  assert.equal(document.querySelector('#gs-start-here'),null)
  await click('使用指引')
  assert.equal(reads,0)
  assert.equal(document.querySelector('.gs-summary'),null)
  await click('打开对话选模式')
  assert.equal(document.querySelector('#gs-start-here'),null)
  assert.match(document.body.textContent,/\/gs build/)
  assert.equal(reads,0)
  await render('slow')
  await render('B')
  assert.equal(selection()?.value,'off')
  assert.equal(selection().querySelector('option[value=guided]'),null)
  assert.equal(selection().querySelector('option[value=flow]'),null)
  await act(async()=>late.resolve(ok({sessionId:'slow',mode:'look',version:1,available:true})))
  assert.equal(selection().value,'off')
  await choose('build')
  assert.equal(selection().value,'build')
  assert.match(document.body.textContent,/甲 · 需求第 2 版 · 已预检/)
  states.set('B',{sessionId:'B',mode:'look',version:2,available:true})
  await choose('optimize')
  assert.ok(selection().disabled)
  assert.match(document.body.textContent,/模式已在别处更改/)
  await click('刷新')
  assert.equal(selection().value,'look')
  assert.deepEqual(changes,[['B','build',0],['B','optimize',1]])
  states.set('G',{sessionId:'G',available:true,mode:'build',guided:false,version:0})
  await render('G')
  await choose('guided')
  assert.equal(selection().value,'guided')
  const fresh={sessionId:'G',mode:'build',version:1,guided:true,available:true,task:{
    revision:1,draftRevision:10,stage:'已计算',check:{relation:'matched',draft_revision:10,result_revision:10,reported_hits:555}}}
  await render('G',true)
  states.set('G',method.result.create().parse(fresh))
  const callsBefore=reads
  await act(async()=>{await delay(2100)})
  assert.equal(reads,callsBefore+1)
  assert.match(document.body.textContent,/需求第 1 版 · 主稿第 10 稿 · 结果与本稿一致 · 555 条计伤 · 待复核/)
  states.set('G',{...fresh,task:{revision:1,stage:'编辑中',draftRevision:11,
    check:{relation:'changed',draft_revision:11,result_revision:10}}})
  await render('G',false)
  assert.match(document.body.textContent,/第 11 稿 · 未复算，上次为第 10 稿/)
  assert.doesNotMatch(document.body.textContent,/555 条计伤/)
  await choose('build')
  assert.equal(selection().value,'build')
  states.set('F',{sessionId:'F',available:true,mode:'build',flowVersion:1,version:0,supportedModes:['flow','build']})
  await render('F')
  await choose('flow')
  assert.equal(selection().value,'flow')
  assert.match(document.body.textContent,/等待委托 · 接题/)
  await render('F',true)
  assert.ok(selection().querySelector('option[value=build]').disabled)
  assert.ok(!selection().querySelector('option[value=review]').disabled)
  const f=states.get('F')
  states.set('F',method.result.create().parse({...f,executionState:'waiting_user',flow:{
    ...f.flow,draftRevision:34,phase:'deliver',checks:'partial',calculation:'current',
    overview:'报告截止 36 秒，最后计入 35.9 秒',
    handoff:'waiting_for_user',facts:['21 秒的反应已消失'],missing:['角色回能记录'],timing:'passed',energy:'not_checked'}}))
  await render('F',false)
  assert.match(document.body.textContent,/主稿第 34 稿 · 本稿已有实算 · 部分完成 · 等待审核/)
  assert.match(document.body.textContent,/报告截止 36 秒，最后计入 35.9 秒/)
  assert.match(document.body.textContent,/能量预检未执行.*21 秒的反应已消失.*角色回能记录/)
  await choose('build')
  assert.doesNotMatch(document.body.textContent,/反应已消失|最后计入/)
  await render('A')
  assert.equal(selection().value,'off')
  assert.ok(document.querySelector('[data-composer]'))
  await click('收起')
  assert.equal(inflations,0)
  await click('查看内置计算示例')
  const sample=()=>document.querySelector('.gs-sample-note')?.textContent
  await until(()=>sample()?.includes('db-7.3.52-r1'))
  assert.equal(inflations,1)
  assert.match(document.querySelector('.gs-summary').textContent,/384\.75/)
  await click('查看示例输入')
  assert.match(document.querySelector('.gs-context').textContent,/原生方案输入/)
  assert.ok(!button('计算当前方案').disabled)
  api.check=()=>({ok:false,error:{message:'offline'}})
  await click('检查更新')
  assert.ok(button('计算当前方案').disabled)
  assert.match(document.body.textContent,/未能确认计算组件状态/)
  assert.match(document.querySelector('.gs-context').textContent,/原生方案输入/)
  await click('重新检查连接')
  await until(()=>button('计算当前方案')&&!button('计算当前方案').disabled)
  api.check=status
  for (const release of ['db-7.3.50-r1','db-7.2.54-r1']) {
    database=release
    await click('检查更新')
    await until(()=>sample()?.includes(release))
    assert.doesNotMatch(sample(),/仅供查看/)
    assert.match(document.querySelector('.gs-summary').textContent,/384\.75/)
  }
  assert.equal(inflations,3)
  for(const change of [{historyOnly:true},{database:{status:'history_only'}},{state:'unavailable'}]){
    api.check=()=>{const s=status();Object.assign(s.value.runtime,change);return s}
    await click('检查更新')
    assert.match(sample(),/仅供查看/)
    assert.ok(button('检查计算组件'))
    assert.equal(button('计算当前方案'),undefined)
  }
  api.check=status
  for (const unknown of ['db-7.3.52-r2',null]) {
    database=unknown
    await click('检查更新')
    assert.match(sample(),/仅供查看/)
    assert.equal(button('计算当前方案'),undefined)
  }
  // Use the shipped bundle including its registration and Typert declarations.
  // Two chats have identical titles. Opening one must never select the other.
  for(const [name,parameter] of [['sessionReviews','sessionId'],['inboxTicket','ticket']]){
    const remote=remoteInfo.descriptors.find(d=>d.method===name)
    assert.deepEqual(remote.parameters.map(p=>p.name),[parameter])
  }
  const sampleBytes=await readFile(new URL('../client-src/sample/two-noblesse-7.3.52.plan.json',import.meta.url))
  // An idle draft without a ticket is not a saved file or a submitted review.
  const primaryMethod=remoteInfo.descriptors.find(d=>d.method==='primaryChunk')
  assert.deepEqual(primaryMethod.parameters.map(p=>p.name),['sessionId','token','source','offset'])
  const previewCalls=[]
  api.primaryChunk=(...args)=>{
    previewCalls.push(args)
    return ok(primaryMethod.result.create().parse({offset:0,bytes:sampleBytes.length,next_offset:null,
      content_base64:sampleBytes.toString('base64'),sha256:createHash('sha256').update(sampleBytes).digest('hex')}))
  }
  states.set('D',method.result.create().parse({...f,sessionId:'D',executionState:'paused',
    task:{revision:1,stage:'编辑中',draftRevision:5,preview:{token:'scope-D',canViewResult:false}},
    flow:{...f.flow,phase:'draft',draftRevision:5,calculation:'none',handoff:'not_requested'}}))
  await render('D')
  await click('打开对话')
  assert.equal(button('查看本稿结果'),undefined)
  assert.deepEqual(previewCalls,[])
  await click('展开对话')
  await click('查看本稿输入')
  await until(()=>document.querySelector('.gs-context')?.textContent.includes('第 5 稿 · 输入预览副本'))
  assert.equal(button('计算当前方案'),undefined)
  assert.ok(button('回到原对话'))
  assert.deepEqual(previewCalls,[['D','scope-D','input',0]])
  assert.ok(button('展开对话'))
  await click('收起对话')
  assert.ok(button('打开对话'))
  await render('A')
  // Direct navigation requires the same named document as the selected draft.
  const A={ticket:'ticket-a',session:'document:foo',sourceSession:'A',document:f.task.document,kind:'native',draftOnly:true,
    accepted:false,state:'pending',revision:6,targetId:'p',title:'同名方案'}
  const B={...A,ticket:'ticket-b',sourceSession:'B',revision:7}
  const decisions=[]
  const cards=()=>ok({available:true,items:[B,A].filter(c=>c.state==='pending'),saved:[A].filter(c=>c.state==='applied')})
  api.inbox=cards
  api.inboxTicket=cards
  const headerReads=[]
  api.sessionReviews=id=>{
    headerReads.push(id)
    const items=[A,B].filter(c=>c.sourceSession===id&&['pending','applied'].includes(c.state))
    const count=state=>items.filter(c=>c.state===state).length
    return ok({available:true,sessionId:id,items,pendingCount:count('pending'),applyingCount:0,savedCount:count('applied')})
  }
  api.returnForChanges=(ticket,text)=>{
    assert.equal(ticket,B.ticket)
    assert.equal(text,'核对第二轮能量')
    B.state='returned'
    const before=states.get('B')
    states.set('B',{...before,flow:{...before.flow,handoff:'returned'}})
    return ok({returned:true})
  }
  api.approve=ticket=>{
    decisions.push(ticket)
    if(ticket===A.ticket){
      A.state='applied'
      const before=states.get('A')
      states.set('A',{...before,executionState:'paused',flow:{...before.flow,handoff:'applied'}})
    }
    return ok({applied:ticket===A.ticket})
  }
  api.readDocument=()=>ok({bytes:sampleBytes.length,offset:0,next_offset:null,content_base64:sampleBytes.toString('base64'),
    sha256:createHash('sha256').update(sampleBytes).digest('hex')})
  const header=document.createElement('div')
  document.body.appendChild(header)
  const titleBar=require('react-dom/client').createRoot(header)
  try{
    await act(async()=>titleBar.render(h(Header,{sessionId:'A',useSession:f=>f({sessionId:'A',openState:'open'})})))
    await click('草稿待审')
    assert.deepEqual(navigation,['genshin-workbench'])
    const tickets=()=>[...document.querySelectorAll('[data-ticket]')].map(c=>c.dataset.ticket)
    assert.deepEqual(tickets(),[A.ticket])
    states.set('A',{...f,sessionId:'A',executionState:'waiting_user',flow:{...f.flow,
      draftRevision:6,phase:'deliver',handoff:'waiting_for_user',next:'本次仅审核输入草稿。按审核回执核对保存状态。'}})
    await click('打开对话')
    const assistantPanel=()=>document.querySelector('[aria-label="本聊天的拉表助手"]').textContent
    assert.match(assistantPanel(),/等待审核/)
    await click('展开对话')
    await click('查看待审方案 · 修订 6')
    assert.equal(document.querySelector('.gs-chat-full'),null)
    assert.deepEqual(tickets(),[A.ticket])
    assert.deepEqual(decisions,[])
    await click('保存输入草稿…')
    await until(()=>document.querySelector('.gs-receipt-saved')?.textContent.includes('草稿已保存'))
    assert.doesNotMatch(assistantPanel(),/等待审核|请核对送审内容|已暂停/)
    assert.match(assistantPanel(),/已保存/)
    assert.equal(header.textContent,'已保存草稿')
    assert.deepEqual(decisions,[A.ticket])
    await click('知道了')
    assert.ok(document.querySelector('.gs-receipt-origin'))
    await click('返回这份审核')
    assert.deepEqual(tickets(),[A.ticket])
    assert.ok(button('打开正式文档'))
    assert.equal(button('保存输入草稿…'),undefined)
    const beforeUpdate=reads
    await click('刷新审核列表')
    assert.equal(reads,beforeUpdate,'unchanged inbox should not refetch assistant state')
    const readsA=headerReads.length
    states.set('B',{...f,sessionId:'B',executionState:'active',flow:{...f.flow,
      draftRevision:8,phase:'review',calculation:'current',handoff:'not_requested'}})
    await render('B')
    assert.ok(button('查看本对话的审核记录'))
    assert.equal(button('查看待审方案 · 修订 7'),undefined)
    assert.match(assistantPanel(),/本稿已算完.*还在处理/)
    await render('A')
    states.set('B',{...f,sessionId:'B',executionState:'waiting_user',flow:{...f.flow,
      draftRevision:7,phase:'deliver',handoff:'waiting_for_user'}})
    await render('B')
    assert.ok(button('查看待审方案 · 修订 7'))
    await click('查看待审方案 · 修订 7')
    assert.deepEqual(tickets(),[B.ticket])
    assert.deepEqual(decisions,[A.ticket])
    await click('退回并写修改意见')
    const area=document.querySelector('textarea')
    await act(async()=>{
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value').set.call(area,'核对第二轮能量')
      area.dispatchEvent(new window.Event('input',{bubbles:true}))
    })
    await click('确认退回')
    assert.match(assistantPanel(),/已退回.*原对话/)
    assert.doesNotMatch(assistantPanel(),/等待审核|已保存|查看待审/)
    assert.equal(headerReads.length,readsA,'returning B must not refresh header A')
    assert.equal(header.textContent,'已保存草稿')
    assert.deepEqual(decisions,[A.ticket])
    assert.deepEqual([prefills,sourceOpens],[[],[]])
    const receipt=document.querySelector('.gs-review-notice .gs-assistant-resume')
    assert.match(receipt.textContent,/第 7 稿已退回/)
    await act(async()=>receipt.querySelector('.gs-review-primary').click())
    assert.match(receipt.textContent,/未发送的内容，已保留/)
    assert.equal(drafts.B,'我的未发草稿')
    assert.deepEqual(sourceOpens,[])
    drafts.B=''
    await click('填入修改请求')
    assert.match(drafts.B,/第 7 稿已退回.*读取审核意见并继续修改/)
    assert.deepEqual(sourceOpens,[],'inline preparation stays with the embedded composer')
    // The native header can refer to a different session from the embedded
    // composer. A newer expired review must not reopen an older saved card.
    const headerSchema=remoteInfo.descriptors.find(d=>d.method==='sessionReviews').result.create()
    const showNative=id=>act(async()=>titleBar.render(h(Header,{sessionId:id,useSession:f=>f({sessionId:id,openState:'open'})})))
    api.sessionReviews=id=>ok(headerSchema.parse({available:true,sessionId:id,items:id==='A'?[A]:[],
      pendingCount:0,applyingCount:0,savedCount:id==='A'?1:0,
      resume:{reason:id==='A'?'expired':'returned',revision:8,canViewResult:id==='A',token:'header-'+id}}))
    await showNative('B')
    await click('已退回 · 查看第 8 稿')
    const panel=()=>document.querySelector('[data-region="primary-preview"]')
    assert.match(panel().textContent,/读取审核意见并继续修改/)
    assert.doesNotMatch(panel().textContent,/查看本稿结果/)
    await showNative('A')
    assert.match(panel().textContent,/已退回/)
    await click('审核已过期 · 查看第 8 稿')
    assert.equal(document.activeElement,panel().querySelector('h3'))
    assert.match(panel().textContent,/重新送审/)
    assert.ok(document.querySelector('[data-region="review"]').hidden)
    assert.match(panel().textContent,/查看本稿结果/)
    assert.equal(drafts.A,'')
    await act(async()=>panel().querySelector('.gs-assistant-resume .gs-review-primary').click())
    assert.match(drafts.A,/第 8 稿.*继续核对最新稿并重新送审/)
    assert.match(drafts.B,/第 7 稿已退回/)
    assert.deepEqual(prefills,[['B','keep'],['B','keep'],['A','keep']])
    assert.deepEqual(sourceOpens,['A'])
    assert.equal(previewCalls.length,1,'no automatic download')
    await act(async()=>panel().querySelector('button').click())
    await until(()=>document.querySelector('.gs-context')?.textContent.includes('第 8 稿 · 输入预览副本'))
    assert.deepEqual(previewCalls.at(-1),['A','header-A','input',0])
    assert.equal(panel(),null)
    assert.match(document.querySelector('.gs-plan-heading').textContent,/重新送审/)
    await click('审核已过期 · 查看第 8 稿')
    await click('查看本对话的审核记录')
    assert.equal(panel(),null)
    assert.ok(!document.querySelector('[data-region="review"]').hidden)
    assert.deepEqual(tickets(),[A.ticket])
    assert.deepEqual(decisions,[A.ticket])
  }finally{await act(async()=>titleBar.unmount())}
  assert.deepEqual(errors,[])
} finally {
  await act(async()=>root.unmount())
  await dispose?.()
  window.close()
}
