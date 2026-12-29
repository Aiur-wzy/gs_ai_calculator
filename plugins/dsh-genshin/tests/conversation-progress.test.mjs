import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {compileFunction} from 'node:vm'
import {projectFlow} from '../host/flow/controller.mjs'
import {taskTurn} from '../host/task-evidence.mjs'
import {draftDecision} from '../host/task-document.mjs'
import {reviewIndex} from '../client-src/review-list.ts'

const require=createRequire(new URL('../../../frontend/package.json',import.meta.url))
const {transformWithEsbuild}=require('vite')
const {JSDOM}=require('jsdom')
const {act,createElement:h}=require('react')
const {createRoot}=require('react-dom/client')
const source=new URL('../client-src/Conversation.tsx',import.meta.url)
const {code}=await transformWithEsbuild(readFileSync(source,'utf8'),source.pathname,
  {format:'cjs',target:'es2022',loader:'tsx',jsx:'automatic',tsconfigRaw:'{}'})
const entry={}
compileFunction(code,['require','module'],{filename:source.pathname})(require,entry)
const {Conversation,Split}=entry.exports

// Use the real v1 projection. In particular a stopped turn can have a current
// result, and a new draft only carries the revision of the previous run.
const draft={revision:4,sha:'a'.repeat(64)}
const settled={...draft,run:'run',state:'settled'}
const verified={head:{revision:4,input_sha256:draft.sha},run:'run',verified:true,progress:{hitCount:37}}
const pending={session:'A',ticket:'card',revision:4,state:'pending',accepted:true}
function fixture(t,chat={}){
  const {window}=new JSDOM('<div id="root"></div>',{pretendToBeVisual:true})
  const {document}=window
  Object.assign(globalThis,{window,document,IS_REACT_ACT_ENVIRONMENT:true})
  const root=createRoot(document.getElementById('root')),opened=[]
  const slots={SessionProvider:({children})=>children,renderSlot:()=>h(Conversation,{
    sessionId:'A',useSession:select=>select({sessionId:'A',openState:'open'}),
    useSessions:select=>select({byId:{}}),useConversation:select=>select({activeTargets:new Set()}),
    renderFactorySlot:()=>null,...chat,
  })}
  async function render(status,reviews=[],extra={}){
    const assistant={assistantStatus:sessionId=>({ok:true,value:{available:true,sessionId,version:1,...status}})}
    await act(async()=>root.render(h(Split,{slots,open:true,assistant,reviews,onReview:(...args)=>opened.push(args),...extra})))
    return document.querySelector('section[aria-label="本聊天的拉表助手"]')
  }
  async function show(state,primary,record,reviews=[]){
    const flow=projectFlow(primary,record,state)
    const panel=await render({mode:'flow',flowVersion:1,supportedModes:['flow'],executionState:state,flow,
      ...(primary?{task:{revision:1,draftRevision:primary.revision,stage:'当前任务'}}:{})},reviews)
    return {advice:panel.querySelector('[role="status"] > div').textContent,
      summary:panel.querySelector('summary').textContent,text:panel.textContent,
      button:panel.querySelector('button:not([aria-label])')}
  }
  t.after(async()=>{
    await act(async()=>root.unmount())
    window.close()
    delete globalThis.window
    delete globalThis.document
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  })
  return {show,render,opened}
}

test('the embedded workspace picker delegates the selected id and draft adopter to the live DSH service',async t=>{
  let content,navigation
  const {render,opened}=fixture(t,{
    sessionId:undefined,useSession:()=>undefined,useConversation:()=>undefined,
    renderFactorySlot:(name,props)=>{assert.equal(name,'conversation.content');content=props;return null},
  })
  const moves=[],adopt=id=>moves.push(id)
  await render({},[],{workspace:()=>navigation})
  assert.equal(content.variant,'embedded')
  assert.equal(content.hero,true)
  assert.equal(content.phase,'hero')
  // An older host owns its own picker and never calls this hook.
  assert.equal(document.querySelector('[role="alert"]'),null)
  await act(async()=>assert.rejects(content.onWorkspaceSelected('picked',adopt),/workspace_navigation_unavailable/))
  assert.match(document.querySelector('[role="alert"]').textContent,/主对话中选择工作区/)
  assert.deepEqual(moves,[])
  const calls=[]
  navigation={async openWorkspace(id,move){
    assert.equal(this,navigation)
    assert.equal(move,adopt)
    calls.push(id)
    if(id==='failed')throw Error('host_rejected')
    if(id==='picked')move('host-selected-chat')
  }}
  await act(async()=>{await content.onWorkspaceSelected('superseded',adopt)})
  assert.deepEqual(moves,[])
  await act(async()=>assert.rejects(content.onWorkspaceSelected('failed',adopt),/host_rejected/))
  assert.deepEqual(moves,[])
  await act(async()=>{await content.onWorkspaceSelected('picked',adopt)})
  assert.deepEqual(calls,['superseded','failed','picked'])
  assert.deepEqual(moves,['host-selected-chat'])
  assert.deepEqual(opened,[])
  assert.equal(document.querySelector('[role="alert"]'),null)
})

test('embedded phases match the DSH shell when opening a session and submitting its first prompt',async t=>{
  let content,session,blank
  const {render}=fixture(t,{
    useSession:select=>select(session),useSessions:select=>select({byId:{A:{blank}}}),
    renderFactorySlot:(_,props)=>{content=props;return null},
  })
  for(const [openState,summary,promptAttempted,phase] of [
    ['cold',true,false,'hero'],['loading',undefined,false,'settling'],['loading',true,false,'hero'],
    ['open',true,false,'hero'],['open',true,true,'active'],['error',false,false,'active'],
  ]){
    session={sessionId:'A',openState,blank:true,promptAttempted}
    blank=summary
    await render({mode:'off'})
    assert.equal(content.phase,phase)
    assert.equal(content.hero,phase==='hero')
  }
})

test('an input-only decision in autonomous mode keeps the correct follow-up in chat and preview',async t=>{
  const {render}=fixture(t)
  const extra={
    renderResume:(session,revision,reason)=>h('span',{'data-request':[session,revision,reason].join('/')}),
    renderPrimary:(_,__,preview,reason)=>h('span',{'data-preview':reason??'draft'}),
  }
  for(const decision of ['returned','expired','applied','applying','dismissed']){
    const {stage}=draftDecision(draft,{revision:4,run_id:'draft-4',draftOnly:true,
      calculation_state:'input_only',document_state:decision})
    const resume=['returned','expired'].includes(decision)
    const task={revision:1,draftRevision:4,stage,...(resume?{preview:{token:'input',canViewResult:false}}:{})}
    for(const mode of ['build','optimize','review']){
      const panel=await render({task,mode,executionState:'selected_idle'},[],extra)
      const expected=resume&&mode!=='review'
      assert.equal(panel.querySelector('[data-request]')?.dataset.request,expected?'A/4/'+decision:undefined,stage)
      if(resume)assert.equal(panel.querySelector('[data-preview]').dataset.preview,expected?decision:'draft')
    }
  }
})

test('a different document or delivery with the same chat and revision never gets the primary shortcut',async t=>{
  const {render,opened}=fixture(t)
  const task={revision:1,draftRevision:4,document:'主稿',stage:'已送审'}
  const flow={...projectFlow({...settled,submitted:true,handoff:'waiting_for_user'},verified,'waiting_user'),inputOnly:false}
  const status={task,mode:'flow',flowVersion:1,supportedModes:['flow'],executionState:'waiting_user',flow}
  const card={...pending,title:'同名',sourceSession:'A',session:'document:primary',document:'主稿',draftOnly:false}
  for(const [patch,exact] of [
    [{document:'对照稿',session:'document:other'},false],
    [{document:undefined,session:'A'},false],
    [{draftOnly:true,accepted:false},false],
    [{state:'applying'},false],
    [{document:undefined},false], // old host cannot prove the named document
    [{},true],
  ]){
    const rows=reviewIndex([],{pending:[{...card,...patch}],saved:[],total:0})
    const panel=await render(status,rows)
    const button=panel.querySelector('button:not([aria-label])')
    assert.equal(button.textContent,exact?'查看待审方案 · 修订 4':'查看本对话的审核记录')
    await act(async()=>button.click())
    assert.deepEqual(opened.at(-1),[exact?'card':undefined,'A'])
  }
  const returned={mode:'build',executionState:'selected_idle',task:{...task,stage:'已退回'}}
  for(const document of ['主稿','对照稿']){
    const rows=reviewIndex([],{pending:[{...card,document}],saved:[],total:0})
    const panel=await render(returned,rows,{renderResume:()=>h('span',{'data-request':'returned'})})
    assert.equal(!!panel.querySelector('[data-request]'),document==='对照稿')
    assert.equal(panel.querySelector('button:not([aria-label])').textContent,'查看本对话的审核记录')
  }
})

test('a finished calculation without a proposal gives a usable next step, not an empty inbox',async t=>{
  const {show}=fixture(t)
  const first=await show('selected_idle')
  assert.match(first.summary,/^主稿进度 · /)
  assert.match(first.summary,/等待委托 · 接题/)
  assert.equal(first.button?.textContent,undefined)
  const result=await show('paused',settled,verified)
  assert.match(result.advice,/算完.*尚未送审/)
  assert.equal(result.button?.textContent,undefined)
  assert.match(result.text,/37 条计伤/)
  assert.doesNotMatch(result.text,/等待审核|按真实委托/)
  for(const [view,task] of [[first,null],[result,{}]]){
    const text=view.advice.match(/「([^」]+)」/u)?.[1]
    assert.ok(text)
    assert.equal(taskTurn({messages:[{source:{kind:'user'},content:[{type:'text',text}]}]},task)?.text,text)
  }
  const failed=await show('paused',{...settled,state:'failed'})
  assert.match(failed.advice,/没有完成.*重算/)
  assert.doesNotMatch(failed.text,/已算完|等待审核|复核后送审/)
})

test('draft-only decisions are visible even if that draft separately has an engine result',async t=>{
  const {show,opened}=fixture(t)
  const waiting=await show('waiting_user',{...settled,draftHandoff:'waiting_for_user'},verified,[{...pending,accepted:false}])
  assert.match(waiting.advice,/输入草稿.*不含计算/)
  assert.match(waiting.summary,/等待审核/)
  assert.equal(waiting.button.textContent,'查看待审方案 · 修订 4')
  const saved=await show('paused',{...draft,draftHandoff:'applied'})
  assert.match(saved.advice,/输入草稿已保存/)
  assert.match(saved.advice,/正式文档.*不含计算报告/)
  assert.doesNotMatch(saved.text,/已暂停|等待审核/)
  const returned=await show('paused',{...draft,draftHandoff:'returned'})
  assert.match(returned.advice,/草稿已退回.*原对话.*「读取审核意见并继续修改」/)
  assert.doesNotMatch(returned.advice,/复算/)
  const formal=await show('waiting_user',{...settled,submitted:true,handoff:'waiting_for_user'},verified,[pending])
  assert.match(formal.advice,/核对送审内容/)
  assert.match(formal.advice,/已送审.*目标文档.*确认后.*保存/)
  assert.doesNotMatch(formal.advice,/已保存/)
  assert.doesNotMatch(formal.text,/输入草稿/)
  await act(async()=>formal.button.click())
  assert.deepEqual(opened,[['card','A']])
})

test('the progress panel distinguishes the selected draft from comparisons and pending writes',async t=>{
  const {show,opened}=fixture(t)
  const primary=await show('paused',draft)
  assert.match(primary.summary,/主稿进度.*主稿第 4 稿/)
  assert.match(primary.advice,/主稿还没有计算结果/)
  assert.match(primary.text,/对照稿.*对话中核对/)
  assert.doesNotMatch(primary.text,/对照稿已算|试验稿已算|已保存/)
  const applying=await show('waiting_user',{...settled,handoff:'applying'},verified,[{...pending,state:'applying'}])
  assert.match(applying.advice,/核对保存结果.*不要重复/)
  assert.doesNotMatch(applying.text,/已保存/)
  assert.equal(applying.button.textContent,'核对保存结果 · 修订 4')
  const applied=await show('paused',{...settled,submitted:true,handoff:'applied'},verified)
  assert.match(applied.advice,/已保存到正式文档.*独立文件.*另存副本/)
  assert.doesNotMatch(applied.text,/已另存|等待审核|核对保存结果/)
  assert.deepEqual(opened,[])
})

test('revisions, pending questions and uncertain results cannot stand in for a current review',async t=>{
  const {show,opened}=fixture(t)
  const edit={...draft,revision:5,previousRevision:4}
  const revised=await show('paused',edit,verified,[pending])
  assert.match(revised.advice,/第 4 稿.*第 5 稿.*未复算/)
  assert.doesNotMatch(revised.text,/37 条计伤|查看待审方案|本稿已有实算/)
  assert.equal(revised.button.textContent,'查看本对话的审核记录')
  const waiting=await show('waiting_user',edit)
  assert.match(waiting.advice,/答复/)
  assert.doesNotMatch(waiting.advice,/重算|送审/)
  await act(async()=>waiting.button.click())
  assert.deepEqual(opened,[[undefined,'A']])
  const history=await show('waiting_user',edit,undefined,[{...pending,state:'applied'}])
  assert.doesNotMatch(history.button.textContent,/已保存/)
  const running=await show('active',{...edit,state:'running',run:'second'})
  assert.doesNotMatch(running.advice,/未复算|重算/)
  const old=await show('selected_idle',settled)
  assert.match(old.advice,/核对/)
  assert.doesNotMatch(old.advice,/还在准备输入|已算完/)
  const uncertain=await show('unverified',settled,verified)
  assert.doesNotMatch(uncertain.text,/gs_candidate|37 条计伤|还在准备输入/)
})

test('an active turn, a paused draft and a read-only session do not suggest the same next step',async t=>{
  const {show}=fixture(t)
  const active=await show('active',settled,verified,[pending])
  assert.match(active.advice,/本稿已算完.*还在处理/)
  assert.equal(active.button.textContent,'查看本对话的审核记录')
  const paused=await show('paused',draft)
  assert.match(paused.advice,/还没有计算结果.*「继续」/)
  assert.equal(paused.button?.textContent,undefined)
  const planning=await show('read_only',settled,verified)
  assert.match(planning.advice,/只做计划/)
  assert.doesNotMatch(planning.advice,/「继续」|送审/)
  const pendingHost=await show('waiting_user',{...settled,submitted:true,handoff:'waiting_for_user'},verified)
  assert.equal(pendingHost.button.textContent,'查看本对话的审核记录')
})
