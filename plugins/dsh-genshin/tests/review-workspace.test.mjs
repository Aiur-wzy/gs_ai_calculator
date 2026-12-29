// Exercise the actual editor event handler with a local message port. No
// browser, DSH session, downloaded component or client build is involved.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import test from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {compileFunction} from 'node:vm'
import {gzipSync} from 'node:zlib'

const require=createRequire(new URL('../../../frontend/package.json',import.meta.url))
const {transformWithEsbuild}=require('vite')
const {JSDOM}=require('jsdom')
const {act,createElement:h}=require('react')
const {createRoot}=require('react-dom/client')
const modules={
  'virtual:genshin-editor':gzipSync('<body></body>').toString('base64'),
  './RestorePoints':{},
  './editor-drain.mjs':{checkpointDrain:()=>({detach:close=>close()})},
  './editor-wire.mjs':await import('../client-src/editor-wire.mjs'),
}
for(const name of ['Journey','Editor']){
  const file=new URL('../client-src/'+name+'.tsx',import.meta.url)
  const {code}=await transformWithEsbuild(readFileSync(file,'utf8'),file.pathname,
    {format:'cjs',target:'es2022',loader:'tsx',jsx:'automatic',tsconfigRaw:'{}'})
  const entry={}
  compileFunction(code,['require','module'],{filename:file.pathname})(id=>modules[id]??require(id),entry)
  modules['./'+name]=entry.exports
}

const bytes=Uint8Array.of(1,2,3)
const A={ticket:'A',title:'同名方案',state:'applied',revision:7,accepted:true,session:'chat-A'}
const B={...A,ticket:'B',session:'chat-B'}
function fixture(t,initial){
  const {window}=new JSDOM('<main></main>',{pretendToBeVisual:true})
  const {document}=window,root=createRoot(document.querySelector('main'))
  class Channel {
    port1={sent:[],postMessage(msg){this.sent.push(msg)},close(){}}
    port2=this.port1
  }
  const globals={window,document,MutationObserver:window.MutationObserver,getComputedStyle:window.getComputedStyle,
    confirm:()=>true,IS_REACT_ACT_ENVIRONMENT:true,MessageChannel:Channel}
  const prior=Object.fromEntries(Object.keys(globals).map(k=>[k,globalThis[k]]))
  Object.assign(globalThis,globals)
  t.after(async()=>{
    await act(async()=>root.unmount())
    window.close()
    Object.assign(globalThis,prior)
  })
  const spaces=[{id:'first',incoming:initial}],remote={},returns=[],copies=[],axes=[]
  let active=spaces[0]
  function render(){
    root.render(spaces.map(space=>h('div',{key:space.id,id:space.id,hidden:active!==space},
      h(modules['./Editor'].Editor,{workspace:space.id,active:active===space,generation:space.generation,
        remote,incoming:space.incoming,onFinished:()=>{space.incoming=undefined;render()},
        onLink:link=>{space.link=link},onReview:(...args)=>returns.push(args),
        onCopy:(_,title,card)=>copies.push(card),onAxis:(_,card)=>axes.push(card)}))))
  }
  const box=()=>document.getElementById(active.id)
  const button=text=>[...box().querySelectorAll('button')].find(b=>b.textContent===text)
  const click=label=>act(async()=>{const b=button(label);assert.ok(b&&!b.disabled,label);b.click()})
  const select=space=>act(async()=>{active=space;render()})
  async function connect(){
    await select(active)
    const frame=box().querySelector('iframe')
    for(let i=0;!frame.srcdoc&&i<50;i++)await act(async()=>{await delay(10)})
    assert.ok(frame.srcdoc)
    frame.contentWindow.postMessage=(_,origin,[channel])=>{active.port=channel}
    await act(async()=>frame.onload())
    await emit('ready',0)
    return active.port
  }
  const emit=(event,data,port=active.port)=>act(async()=>port.onmessage({data:{event,data}}))
  const back=async()=>{await click('返回这份审核');return returns.at(-1)}
  async function apply(key){
    await emit('link',{key,kind:'native',id:'same-plan'})
    await act(async()=>active.link.apply(bytes,B))
    assert.equal(active.port.sent.at(-1).action,'adopt')
  }
  return {box,button,click,select,connect,emit,back,apply,spaces,returns,copies,axes}
}

test('only a matching frame acknowledgment can change the original review',async t=>{
  const f=fixture(t,{bytes,review:A})
  await f.connect()
  await f.emit('imported','sha-a')
  await f.emit('recent',[{kind:'report',title:A.title,ref:'a',sha:'sha-a'}])
  assert.deepEqual(await f.back(),['A','chat-A'])
  assert.ok(f.button('查看报告三轴'))
  for(const mode of ['axis','copy'])await f.emit('recent-file',{mode,ref:'a',bytes:'AQID'})
  assert.equal(f.axes[0].ticket,'A')
  assert.equal(f.copies[0].ticket,'A')
  await f.apply('older')
  await f.emit('adopted','unrelated')
  assert.deepEqual(await f.back(),['A','chat-A'])
  await f.emit('adopt-refused','older')
  assert.match(f.box().textContent,/正式文档已保存。未能带回/)
  assert.deepEqual(await f.back(),['A','chat-A'])
  await f.click('查看这次保存的记录')
  assert.deepEqual(f.returns.at(-1),['B','chat-B'])
  await f.apply('current')
  await f.emit('adopted','older')
  assert.deepEqual(await f.back(),['A','chat-A'])
  await f.emit('link',null)
  await f.emit('adopted','current')
  assert.deepEqual(await f.back(),['B','chat-B'])
  assert.match(f.box().querySelector('.gs-receipt-saved').textContent,/输入已带回/)
  assert.equal(f.button('查看报告三轴'),undefined)
  await f.emit('recent-file',{mode:'axis',ref:'a',bytes:'AQID'})
  assert.equal(f.axes.at(-1),undefined)
  await f.emit('error','已带回审核输入，但未能保存恢复点。')
  assert.deepEqual(await f.back(),['B','chat-B'])
  await f.emit('replaced')
  await f.emit('restored',2)
  assert.equal(f.box().querySelector('.gs-receipt'),null)
})

test('a failed import is retryable, a blank space and a second copy never inherit the save notice',async t=>{
  const f=fixture(t,{bytes,review:A,savedCopy:'report'})
  const port=await f.connect()
  await f.emit('error','报告读取失败。')
  assert.match(f.box().textContent,/正式文档已保存。副本还没有打开/)
  assert.equal(f.button('返回这份审核'),undefined)
  await f.click('查看对应审核')
  assert.deepEqual(f.returns.at(-1),['A','chat-A'])
  await f.click('重新打开副本')
  assert.equal(port.sent.filter(x=>x.action==='import').length,2)
  await f.emit('imported','sha-a')
  assert.match(f.box().querySelector('.gs-receipt-saved').textContent,/已打开计算报告/)
  assert.match(f.box().querySelector('.gs-receipt-saved').textContent,/本机「方案审核 → 已保存」.*查看报告三轴/)
  for(const space of [{id:'blank'},{id:'again',incoming:{bytes,review:A}}]){
    f.spaces.push(space)
    await f.select(space)
    await f.connect()
    if(space.incoming){
      await f.emit('imported','sha-a')
      assert.deepEqual(await f.back(),['A','chat-A'])
    }else assert.equal(f.button('返回这份审核'),undefined)
    assert.equal(document.querySelector('.gs-receipt-saved'),null)
  }
  await f.emit('replaced','different')
  assert.equal(f.button('返回这份审核'),undefined)
  const first=f.spaces[0]
  first.generation='new'
  await f.select(first)
  await f.apply('old-generation')
  await f.click('重新载入此工作区')
  await f.connect()
  await f.emit('adopted','old-generation',port)
  assert.equal(f.box().querySelector('.gs-receipt'),null)
})
