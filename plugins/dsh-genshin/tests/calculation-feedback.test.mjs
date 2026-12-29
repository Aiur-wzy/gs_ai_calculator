// Keep the production React component and its state transitions. Only the
// asynchronous local worker replies are fixtures. These cases never start DSH.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import test from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {compileFunction} from 'node:vm'
import * as compat from '../client-src/host-compat.mjs'

const require=createRequire(new URL('../../../frontend/package.json',import.meta.url))
const {transformWithEsbuild}=require('vite')
const {JSDOM}=require('jsdom')
const {act,createElement}=require('react')
const {createRoot}=require('react-dom/client')
const file=new URL('../client-src/Calculation.tsx',import.meta.url)
const {code}=await transformWithEsbuild(readFileSync(file,'utf8'),file.pathname,
  {format:'cjs',target:'es2022',loader:'tsx',jsx:'automatic',tsconfigRaw:'{}'})
const modules={'./plan':{},'./review-file':{},'../host/plan-file.mjs':{},'./host-compat.mjs':compat}
const entry={}
compileFunction(code,['require','module'],{filename:file.pathname})(id=>modules[id]??require(id),entry)
const ok=value=>({ok:true,value})

function fixture(t){
  const {window}=new JSDOM('<main></main>')
  const {document}=window
  const previous={window:globalThis.window,document:globalThis.document,IS_REACT_ACT_ENVIRONMENT:globalThis.IS_REACT_ACT_ENVIRONMENT}
  Object.assign(globalThis,{window,document,IS_REACT_ACT_ENVIRONMENT:true})
  const root=createRoot(document.querySelector('main'))
  t.after(async()=>{
    await act(async()=>root.unmount())
    window.close()
    Object.assign(globalThis,previous)
  })
  const calls=[],source={sample:true}
  const api={
    uploadCalculation:(ticket,sha,n)=>ok({received:n}),
    submitCalculation:ticket=>{calls.push(ticket);return ok({state:'queued',run_id:'only-run'})},
    calculationStatus:(ticket,run)=>{
      assert.equal(ticket,calls[0])
      assert.equal(run,'only-run')
      return ok({state:'cancelled'})
    }
  }
  const remote={genshinPluginView:api}
  const render=(enabled=true,connecting=false)=>act(async()=>{
    root.render(createElement(entry.exports.Calculation,{source,remote,enabled,connecting}))
  })
  const button=title=>[...document.querySelectorAll('button')].find(el=>el.textContent===title)
  const click=title=>act(async()=>{const el=button(title);assert.ok(el&&!el.disabled,title);el.click()})
  async function expect(pattern){
    for(let i=0;i<100&&!pattern.test(document.body.textContent);i++)await act(async()=>delay(25))
    assert.match(document.body.textContent,pattern)
  }
  return {api,document,calls,render,button,click,expect}
}

test('connecting, queued and cancelled states explain what can be done next, with no repeat submission',async t=>{
  const f=fixture(t)
  await f.render(false,true)
  assert.ok(f.button('计算当前方案').disabled)
  await f.expect(/正在连接本机插件/)
  await f.render()
  await f.click('计算当前方案')
  await f.expect(/已排队/)
  assert.ok(f.button('计算中…').disabled)
  assert.equal(f.document.querySelector('[role=status]').getAttribute('data-loading'),'true')
  let cancelled=0
  f.api.cancelCalculation=(ticket,id)=>{
    assert.equal(ticket,f.calls[0])
    assert.equal(id,'only-run')
    cancelled++
    return ok({state:'cancelling'})
  }
  await f.click('取消计算')
  assert.ok(f.button('取消计算').disabled)
  await f.expect(/计算已取消。输入已保留/)
  assert.equal(cancelled,1)
  assert.equal(f.calls.length,1)
  assert.equal(f.button('计算当前方案').disabled,false)
  assert.equal(f.button('保存完整计算包'),undefined)
})

test('after a transport interruption resume the same job, then explain when a new calculation is necessary',async t=>{
  const f=fixture(t)
  let polls=0
  f.api.calculationStatus=(ticket,id)=>{
    assert.equal(ticket,f.calls[0])
    assert.equal(id,'only-run')
    if(++polls===1)throw Error('临时断开')
    return ok({reason:'run_not_found'})
  }
  await f.render()
  await f.click('计算当前方案')
  await f.expect(/临时断开/)
  await f.click('继续查看本次计算')
  await f.expect(/无法恢复，请重新计算/)
  assert.equal(f.calls.length,1)
  assert.equal(polls,2)
  assert.equal(f.button('计算当前方案').disabled,false)
  assert.equal(f.button('保存完整计算包'),undefined)
})
