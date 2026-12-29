import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import test from 'node:test'
import {compileFunction} from 'node:vm'
import * as source from '../client-src/source-session.mjs'
import {taskTurn} from '../host/task-evidence.mjs'

const require=createRequire(new URL('../../../frontend/package.json',import.meta.url))
const {transformWithEsbuild}=require('vite')
const {JSDOM}=require('jsdom')
const {act,createElement:h}=require('react')
const {createRoot}=require('react-dom/client')
const file=new URL('../client-src/AssistantResume.tsx',import.meta.url)
const {code}=await transformWithEsbuild(readFileSync(file,'utf8'),file.pathname,
  {format:'cjs',target:'es2022',loader:'tsx',jsx:'automatic',tsconfigRaw:'{}'})
const entry={}
compileFunction(code,['require','module'],{filename:file.pathname})(id=>id==='./source-session.mjs'?source:require(id),entry)
const {AssistantResume,AssistantResumeContext}=entry.exports

function fixture(t){
  const {window}=new JSDOM('<main></main>',{pretendToBeVisual:true})
  const {document}=window
  Object.assign(globalThis,{window,document,IS_REACT_ACT_ENVIRONMENT:true})
  const root=createRoot(document.querySelector('main'))
  const store=value=>({getSnapshot:()=>value})
  const list={phase:'ready',ids:['A','B'],byId:{A:{id:'A',title:'同名'},B:{id:'B',title:'同名'}}}
  const spaces={phase:'ready',archivedSessionIds:[]}
  const drafts={A:{text:'另一条对话',attachments:[]},B:{text:'',attachments:[]}}
  const bindings={A:{sessionId:'A'}}
  const opened=[],calls=[],copies=[],holds=[],releases=[]
  const sourceServices={
    sessions:{list:store(list),binding:id=>bindings[id],
      retain(id,{source}){
        holds.push([id,source])
        const binding=bindings[id]={sessionId:id}
        return {ready:Promise.resolve(binding),binding,release(){releases.push(id)}}
      },
      retainInfo:id=>store({retainedBy:{mainView:opened.at(-1)===id?1:0}})},
    workspaces:{list:store(spaces)},uiWorkspace:{openSession:id=>opened.push(id)},
    layout:{panelInfo:store({activePanelId:null})},
  }
  const services={sourceServices,draftInput:{
    requestDraftInitialization(binding,options){
      const id=binding.sessionId,d=drafts[id]
      calls.push([id,options])
      assert.equal(binding,bindings[id])
      assert.equal(options.whenDraftExists,'keep')
      if(d.blocked)return 'blocked'
      if(d.text!==''||d.attachments.length)return 'preserved'
      d.text=options.prompt
      return 'applied'
    },
  }}
  Object.defineProperty(window.navigator,'clipboard',{value:{writeText:async text=>copies.push(text)}})
  const render=(extra={})=>act(async()=>root.render(h(AssistantResumeContext.Provider,{value:services},
    h(AssistantResume,{session:'B',reason:'returned',revision:7,onSource:id=>source.openSourceSession(sourceServices,id),...extra}))))
  const button=label=>[...document.querySelectorAll('button')].find(b=>b.textContent===label)
  const click=label=>act(async()=>{assert.ok(button(label),label);button(label).click()})
  const text=()=>document.body.textContent
  t.after(async()=>{
    await act(async()=>root.unmount())
    window.close()
    delete globalThis.window
    delete globalThis.document
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  })
  return {render,button,click,text,services,drafts,bindings,opened,calls,copies,holds,releases,list,spaces,window}
}

test('only a click prepares an actionable follow-up on the exact reviewed chat, never a send',async t=>{
  const f=fixture(t)
  await f.render()
  assert.deepEqual([f.calls,f.opened,f.holds,f.copies],[[],[],[],[]])
  await f.click('回原对话并填入修改请求')
  assert.deepEqual(f.opened,['B'])
  assert.deepEqual(f.holds,[['B','workspaceOperation']])
  assert.deepEqual(f.releases,['B'])
  assert.equal(f.drafts.A.text,'另一条对话')
  assert.match(f.drafts.B.text,/第 7 稿已退回.*读取审核意见并继续修改/)
  assert.match(f.text(),/尚未发送/)
  f.drafts.A.text=''
  await f.render({session:'A',reason:'expired',revision:9,onSource:undefined})
  assert.doesNotMatch(f.text(),/已退回|尚未发送/)
  await f.click('填入送审请求')
  assert.match(f.drafts.A.text,/第 9 稿.*继续核对最新稿并重新送审/)
  assert.deepEqual(f.opened,['B'],'a visible composer needs no navigation')
  assert.deepEqual(f.copies,[])
  assert.deepEqual(f.calls.map(([id])=>id),['B','A'])
  for(const {text} of Object.values(f.drafts)){
    const payload={messages:[{source:{kind:'user'},content:[{type:'text',text}]}]}
    assert.equal(taskTurn(payload,{}).text,text)
    assert.equal(taskTurn(payload,{}).reset,false)
    assert.equal(taskTurn(payload,null),undefined)
  }
})

test('keep protects text, whitespace, and attachments; blocked input never navigates or copies implicitly',async t=>{
  const f=fixture(t)
  await f.render()
  for(const previous of [{text:'原稿',attachments:[]},{text:' ',attachments:[]},{text:'',attachments:['file']},
    {text:'',attachments:[],blocked:true}]){
    f.drafts.B=structuredClone(previous)
    await f.click('回原对话并填入修改请求')
    assert.match(f.text(),previous.blocked?/暂时无法填入/:/未发送的内容，已保留/)
    assert.deepEqual(f.drafts.B,previous)
  }
  assert.deepEqual(f.opened,[])
  assert.deepEqual(f.copies,[])
  await f.click('复制请求')
  assert.match(f.copies[0],/读取审核意见并继续修改/)
  assert.deepEqual(f.opened,[])
  await f.click('回到原对话')
  assert.deepEqual(f.opened,['B'])
})

test('missing, archived, child and mismatched sources cannot receive a prompt',async t=>{
  const f=fixture(t)
  for(const session of [' ','document:abc','desktop-editor:abc','genshin-desktop-calculation:abc']){
    await f.render({session})
    assert.equal(f.text(),'')
  }
  await f.render({reason:'draft'})
  assert.equal(f.text(),'')
  await f.render()
  for(const setup of [
    ()=>{f.list.ids=['A']},
    ()=>{f.list.ids.push('B');f.spaces.archivedSessionIds=['B']},
    ()=>{f.spaces.archivedSessionIds=[];f.list.byId.B.origin='subagent'},
    ()=>{f.list.byId.B.origin='side'},
    ()=>{delete f.list.byId.B.origin;f.bindings.B=f.bindings.A},
  ]){
    setup()
    await f.click('回原对话并填入修改请求')
    assert.match(f.text(),/没能定位原对话/)
  }
  assert.deepEqual([f.calls,f.opened,f.holds,f.copies],[[],[],[],[]])
})

test('older DSH offers explicit copy and source navigation; clipboard refusal leaves selectable text',async t=>{
  const f=fixture(t)
  delete f.services.draftInput
  await f.render({reason:'expired'})
  assert.equal(f.button('回原对话并填入送审请求'),undefined)
  await f.click('复制请求')
  assert.match(f.copies[0],/继续核对最新稿并重新送审/)
  f.window.navigator.clipboard.writeText=()=>Promise.reject(Error('private'))
  await f.click('复制请求')
  assert.match(f.text(),/继续核对最新稿并重新送审.*手动复制/)
  assert.doesNotMatch(f.text(),/private/)
  assert.deepEqual([f.calls,f.opened],[[],[]])
  await f.click('回到原对话')
  assert.deepEqual(f.opened,['B'])
})
