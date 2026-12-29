// Run the source component and its real chunk verifier in memory. No desktop,
// profile, model, server or distributable client is needed.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import test from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {compileFunction} from 'node:vm'

const require=createRequire(new URL('../../../frontend/package.json',import.meta.url))
const {transformWithEsbuild}=require('vite')
const {JSDOM}=require('jsdom')
const {act,createElement:h}=require('react')
const {createRoot}=require('react-dom/client')
const modules={
  './host-compat.mjs':await import('../client-src/host-compat.mjs'),
  '../host/plan-file.mjs':await import('../host/plan-file.mjs'),
  './plan':{FILE_LIMIT_BYTES:96*1024*1024},
}
for(const name of ['review-file.ts','PrimaryPreview.tsx']){
  const file=new URL('../client-src/'+name,import.meta.url)
  const {code}=await transformWithEsbuild(readFileSync(file,'utf8'),file.pathname,
    {format:'cjs',target:'es2022',loader:name.endsWith('tsx')?'tsx':'ts',jsx:'automatic',tsconfigRaw:'{}'})
  const entry={}
  compileFunction(code,['require','module'],{filename:file.pathname})(id=>modules[id]??require(id),entry)
  modules['./'+name.split('.')[0]]=entry.exports
}
const {PrimaryPreview}=modules['./PrimaryPreview']
const input='查看本稿输入',result='查看本稿结果'
const plan={kind:'genshin-plan',manual_template:{name:'同名方案'}}
const board={kind:'genshin-whiteboard',team:[],actions:[]}
const snapshot={kind:'historical_calculation_snapshot',calculated:{plan,result:{hits:[]}}}
const encode=doc=>Buffer.from('\uFEFF'+JSON.stringify(doc,null,2)+'\r\n')
const ok=value=>({ok:true,value})
function chunk(bytes,offset=0,length=bytes.length){
  const end=Math.min(offset+length,bytes.length)
  return ok({offset,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),
    content_base64:bytes.subarray(offset,end).toString('base64'),next_offset:end===bytes.length?null:end})
}
function fixture(t,read){
  const {window}=new JSDOM('<main></main>',{pretendToBeVisual:true})
  const {document}=window
  Object.assign(globalThis,{window,document,IS_REACT_ACT_ENVIRONMENT:true})
  const root=createRoot(document.querySelector('main'))
  const calls=[],opened=[]
  const api={primaryChunk(...args){calls.push(args);return read(...args)}}
  const render=(extra={})=>act(async()=>root.render(h(PrimaryPreview,{
    api,sessionId:'chat-A',token:'private-token',revision:4,canViewResult:true,
    onOpen:(...args)=>opened.push(args),...extra})))
  const button=label=>[...document.querySelectorAll('button')].find(b=>b.textContent===label)
  const click=label=>act(async()=>{assert.ok(button(label)&&!button(label).disabled,label);button(label).click()})
  const text=()=>document.body.textContent
  async function done(){
    for(let i=0;i<50&&button(input)?.disabled;i++)await act(async()=>{await delay(5)})
    assert.equal(button(input)?.disabled,false)
    assert.doesNotMatch(text(),/private-token/)
  }
  const hide=()=>act(async()=>root.render(null))
  t.after(async()=>{
    await act(async()=>root.unmount())
    window.close()
    delete globalThis.window
    delete globalThis.document
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  })
  return {calls,opened,render,button,click,text,done,hide}
}

test('preview only reads on click and delivers the exact verified input or result bytes',async t=>{
  const f=fixture(t,(_,token,source,offset)=>chunk(encode(source==='result'?snapshot:token==='board'?board:plan),offset,33))
  await f.render({canViewResult:false})
  assert.equal(f.button(result),undefined)
  assert.match(f.text(),/第 4 稿.*副本.*不会送审.*写入文件.*计算/)
  assert.deepEqual(f.calls,[])
  for(const [doc,source,token] of [[plan,'input','private-token'],[snapshot,'result','private-token'],[board,'input','board']]){
    const start=f.calls.length
    await f.render({token})
    assert.equal(f.calls.length,start)
    await f.click(source==='result'?result:input)
    await f.done()
    const bytes=encode(doc)
    assert.deepEqual(f.calls.slice(start),Array.from({length:Math.ceil(bytes.length/33)},(_,i)=>['chat-A',token,source,i*33]))
    assert.deepEqual(f.opened.at(-1),[doc,new Uint8Array(bytes),source])
  }
  assert.equal(f.opened.length,3)
})

test('a synchronous lock covers both preview buttons, and navigation invalidates even a returning session',async t=>{
  let pending
  const f=fixture(t,()=>pending.promise)
  for(const next of [{sessionId:'chat-B'},{token:'replacement'},{revision:5},{canViewResult:false},null]){
    pending=Promise.withResolvers()
    const before=f.calls.length
    await f.render()
    await act(async()=>{f.button(result).click();f.button(result).click();f.button(input).click()})
    assert.equal(f.calls.length,before+1)
    assert.ok(f.button(input).disabled&&f.button(result).disabled)
    if(next)await f.render(next)
    else await f.hide()
    await f.render()
    await act(async()=>pending.resolve(chunk(encode(snapshot),0,8)))
    await f.done()
    assert.equal(f.calls.length,before+1)
    assert.equal(f.opened.length,0)
    assert.doesNotMatch(f.text(),/未能|过期/)
  }
  const old=Promise.withResolvers()
  pending=old
  await f.click(input)
  await f.render({token:'current'})
  pending=Promise.withResolvers()
  await f.click(result)
  await act(async()=>old.resolve(ok({reason:'primary_changed'})))
  assert.ok(f.button(result).disabled)
  await act(async()=>pending.resolve(chunk(encode(snapshot))))
  await f.done()
  assert.deepEqual(f.opened,[[snapshot,new Uint8Array(encode(snapshot)),'result']])
})

test('an expired or unavailable preview never retries or opens an older result',async t=>{
  let reply=chunk(encode(snapshot))
  const f=fixture(t,()=>reply)
  await f.render()
  await f.click(result)
  await f.done()
  assert.equal(f.opened.length,1)
  for(const [reason,label] of [
    ['primary_changed',/过期.*原对话.*「刷新」/],['artifact_changed',/主稿已变化/],
    ['primary_unavailable',/找不到.*主稿/],['result_unavailable',/与本稿一致的计算结果/],
    ['worker_incompatible',/组件更新/],['confirmation_unavailable',/本机 DSH/],
    ['private-token',/未能核对/],
  ]){
    const count=f.calls.length
    reply=ok({reason})
    await f.click(result)
    await f.done()
    assert.match(f.text(),label)
    assert.equal(f.calls.length,count+1)
    assert.equal(f.opened.length,1)
  }
  for(const api of [{},{primaryChunk:()=>({ok:false,error:{status:404}})}]){
    await f.render({api})
    await f.click(input)
    await f.done()
    assert.match(f.text(),/旧版.*重载/)
  }
  for(const invalid of [{token:''},{sessionId:''},{revision:0}]){
    await f.render(invalid)
    assert.equal(f.button(input),undefined)
  }
  assert.equal(f.opened.length,1)
})

test('failed replies, incorrect roles, bad digests, changed chunks and imprecise JSON stay closed',async t=>{
  const bytes=encode(plan),good=chunk(bytes)
  let read
  const f=fixture(t,(...args)=>read(...args))
  await f.render()
  for(read of [
    ()=>undefined,()=>({ok:false,value:good.value}),()=>{throw Error('private-token')},
    ()=>chunk(encode(snapshot)),()=>ok({...good.value,role:'calculated'}),()=>ok({...good.value,sha256:'0'.repeat(64)}),
    ()=>ok({...good.value,bytes:97*1024*1024}),
    (_,token,source,offset)=>offset?ok({reason:'primary_changed'}):chunk(bytes,0,8),
    (_,token,source,offset)=>chunk(offset?encode(board):bytes,offset,8),
    ()=>chunk(Buffer.from('{"kind":"genshin-plan","id":9007199254740993}')),
  ]){
    await f.click(input)
    await f.done()
    assert.match(f.text(),/「刷新」/)
    assert.equal(f.opened.length,0)
  }
  read=()=>good
  await f.click(result)
  await f.done()
  assert.equal(f.opened.length,0)
})
