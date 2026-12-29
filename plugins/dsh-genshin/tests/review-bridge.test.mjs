import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {compileFunction} from 'node:vm'

// Exercise the actual TSX entry without rebuilding the distributable or
// starting a DSH client. Reuse the workbench's existing frontend dependencies.
const require=createRequire(new URL('../../../frontend/package.json',import.meta.url))
const {transformWithEsbuild}=require('vite')
const {JSDOM}=require('jsdom')
const React=require('react')
const {act,createElement:h}=React
const {createRoot}=require('react-dom/client')
const source=new URL('../client-src/ReviewBridge.tsx',import.meta.url)
const {code}=await transformWithEsbuild(readFileSync(source,'utf8'),source.pathname,
  {format:'cjs',target:'es2022',loader:'tsx',jsx:'automatic',tsconfigRaw:'{}'})
const entry={}
compileFunction(code,['require','module'],{filename:source.pathname})(require,entry)

const card=(ticket,state='pending',draftOnly=false)=>({ticket,state,draftOnly,revision:42})
function reply(sessionId,...items){
  const count=state=>items.filter(item=>item.state===state).length
  return {ok:true,value:{available:true,sessionId,items,pendingCount:count('pending'),
    applyingCount:count('applying'),savedCount:count('applied')}}
}
const draft={revision:9,reason:'draft',token:'opaque-preview-token',canViewResult:false}
function withDraft(resume,...items){
  const data=reply('A',...items)
  data.value.resume=resume
  return data
}
function fixture(t,read,open){
  const dom=new JSDOM('<div id="root"></div>',{pretendToBeVisual:true})
  const {window}=dom,{document}=window
  Object.assign(globalThis,{window,document,IS_REACT_ACT_ENVIRONMENT:true})
  const timers=new Map()
  let nextTimer=0
  window.setTimeout=(fn,delay)=>{timers.set(++nextTimer,{fn,delay});return nextTimer}
  window.clearTimeout=id=>timers.delete(id)
  const root=createRoot(document.getElementById('root'))
  const reads=[],opened=[],changes=new Set()
  let Header
  const slots={
    inject(name,install){assert.equal(name,'conversation.session.header.utilities');return install()},
    register({name,id},render){
      assert.equal(name,'conversation.session.header.utilities')
      assert.ok(id)
      Header=render
    },
  }
  entry.exports.registerReviewBridge(slots,{sessionReviews(id){reads.push(id);return read(id)}},
    (...args)=>{opened.push(args);return open?.(...args)},changes)
  const render=(sessionId,snapshot={})=>act(async()=>{
    root.render(h(Header,{sessionId,useSession:select=>select({sessionId,openState:'open',
      removed:false,blank:false,subagent:null,running:false,...snapshot})}))
  })
  const button=()=>document.querySelector('button')
  const click=()=>act(async()=>button().click())
  const focus=()=>act(async()=>window.dispatchEvent(new window.Event('focus')))
  const hidden=value=>act(async()=>{
    Object.defineProperty(document,'hidden',{value,configurable:true})
    document.dispatchEvent(new window.Event('visibilitychange'))
  })
  t.after(async()=>{
    await act(async()=>root.unmount())
    assert.equal(timers.size,0)
    assert.equal(changes.size,0)
    const before=reads.length
    await focus()
    assert.equal(reads.length,before)
    window.close()
    delete globalThis.window
    delete globalThis.document
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  })
  return {render,button,click,focus,hidden,timers,reads,opened,
    changed:id=>act(async()=>{for(const refresh of changes)refresh(id)})}
}

test('only the selected, open main chat can offer a review, never auto-navigate',async t=>{
  const f=fixture(t,id=>reply(id,card('saved','applied'),card('active','pending',true)))
  for(const snapshot of [{subagent:{}},{blank:true},{removed:true},{openState:'loading'},{sessionId:'elsewhere'}])
    await f.render('A',snapshot)
  assert.deepEqual(f.reads,[])
  await f.render('A')
  assert.deepEqual(f.reads,['A'])
  assert.deepEqual(f.opened,[])
  assert.equal(f.button().textContent,'草稿待审')
  assert.match(f.button().getAttribute('aria-label'),/原神拉表.*修订 42/)
  await f.click()
  assert.deepEqual(f.opened,[['A','active']])
  await f.render('A',{removed:true})
  assert.equal(f.button(),null)
})

test('a late reply and a mismatched session cannot leak a ticket across chats',async t=>{
  const late=Promise.withResolvers()
  const f=fixture(t,id=>id==='A'?late.promise:id==='B'?reply('A',card('wrong')):reply(id,card('C-only')))
  await f.render('A')
  await f.render('B')
  assert.equal(f.button(),null)
  await f.render('C')
  await act(async()=>late.resolve(reply('A',card('old'))))
  await f.click()
  assert.deepEqual(f.opened,[['C','C-only']])
})

test('a local decision supersedes an in-flight read only for its source chat',async t=>{
  const late=Promise.withResolvers()
  let current=late.promise
  const f=fixture(t,()=>current)
  await f.render('A')
  await f.changed('B')
  await f.changed('A')
  await f.changed('A')
  current=reply('A',card('same','applied'))
  await act(async()=>late.resolve(reply('A',card('same'))))
  assert.equal(f.button().textContent,'已保存方案')
  assert.deepEqual(f.reads,['A','A'])
  assert.equal(f.timers.size,0)
  await f.changed('B')
  assert.equal(f.reads.length,2)
})

test('counts outrank the short sample, and applying or saved do not read as pending',async t=>{
  let data=reply('A',card('sample'))
  data.value.pendingCount=8
  const f=fixture(t,()=>data)
  await f.render('A')
  assert.equal(f.button().textContent,'方案待审 · 8')
  await f.click()
  data=reply('A',card('done','applied'),card('recover','applying'))
  await f.focus()
  assert.equal(f.button().textContent,'核对写入')
  await f.click()
  data=reply('A',card('done','applied'))
  await f.focus()
  assert.equal(f.button().textContent,'已保存方案')
  assert.equal(f.timers.size,0)
  await f.click()
  assert.deepEqual(f.opened,[['A',undefined],['A','recover'],['A','done']])
})

test('one pending and one unresolved write open the session instead of hiding the latter',async t=>{
  const f=fixture(t,()=>reply('A',card('fresh'),card('unknown','applying')))
  await f.render('A')
  assert.equal(f.button().textContent,'方案待处理 · 2')
  await f.click()
  assert.deepEqual(f.opened,[['A',undefined]])
})

test('a current draft outranks saved history and only an explicit click opens that exact revision',async t=>{
  let data=withDraft(draft)
  const f=fixture(t,()=>data)
  await f.render('A')
  assert.equal(f.button()?.textContent,'查看第 9 稿')
  assert.match(f.button().getAttribute('aria-label'),/主稿.*输入/)
  assert.doesNotMatch(f.button().outerHTML,/opaque-preview-token|计算结果|已保存|待审/)
  assert.deepEqual(f.opened,[])
  assert.equal(f.timers.size,0)
  await f.click()
  const expected=[['A',undefined,draft]]
  for(const [reason,label] of [['expired','审核已过期'],['returned','已退回']]){
    const next={...draft,reason,token:reason+'-token',canViewResult:true}
    data=withDraft(next,card('old','applied'))
    await f.changed('A')
    assert.equal(f.button().textContent,label+' · 查看第 9 稿')
    assert.match(f.button().title,/计算结果/)
    assert.equal(f.timers.size,0)
    assert.deepEqual(f.opened,expected)
    await f.click()
    expected.push(['A',undefined,next])
  }
  assert.deepEqual(f.opened,expected)
})

test('outstanding action counts keep their two-argument route even with a resumable draft',async t=>{
  let data=withDraft(draft,card('pending'))
  const f=fixture(t,()=>data)
  await f.render('A')
  assert.equal(f.button().textContent,'方案待审')
  await f.click()
  data=withDraft(draft,card('recover','applying'))
  await f.focus()
  assert.equal(f.button().textContent,'核对写入')
  await f.click()
  data=withDraft(draft,card('saved','applied'))
  data.value.pendingCount=2
  await f.focus()
  assert.equal(f.button().textContent,'方案待审 · 2')
  assert.equal(f.timers.size,1)
  await f.click()
  assert.deepEqual(f.opened,[['A','pending'],['A','recover'],['A',undefined]])
})

test('blank, child, mismatched and invalid summaries cannot offer a draft',async t=>{
  let data=withDraft(draft)
  const f=fixture(t,()=>data)
  for(const snapshot of [{blank:true},{subagent:{}},{removed:true},{openState:'loading'},{sessionId:'B'}])
    await f.render('A',snapshot)
  await f.render(' ')
  assert.deepEqual(f.reads,[])
  await f.render('B')
  assert.equal(f.button()?.textContent,undefined)
  await f.render('A')
  for(const bad of [{revision:0},{revision:-1},{revision:1.5},{revision:Number.MAX_SAFE_INTEGER+1},
    {token:' '},{token:3},{reason:'pending'},{reason:'__proto__'},{canViewResult:undefined},{canViewResult:'true'}]){
    data=withDraft({...draft,...bad})
    await f.focus()
    assert.equal(f.button()?.textContent,undefined)
  }
  data=withDraft(draft)
  data.value.pendingCount=-1
  await f.focus()
  assert.equal(f.button()?.textContent,undefined)
  assert.deepEqual(f.opened,[])
})

test('a failed draft navigation cannot label a new token, and starting a turn retires the old preview',async t=>{
  let data=withDraft(draft)
  const f=fixture(t,()=>data,()=>false)
  await f.render('A')
  await f.click()
  assert.equal(f.button().textContent,'重试查看主稿')
  assert.doesNotMatch(f.button().title,/方案审核/)
  data=withDraft({...draft,token:'replacement'})
  await f.changed('A')
  assert.equal(f.button().textContent,'查看第 9 稿')
  const late=Promise.withResolvers()
  data=late.promise
  await f.render('A',{running:true})
  assert.equal(f.button()?.textContent,undefined)
  const fresh=Promise.withResolvers()
  data=fresh.promise
  await f.render('A',{running:false})
  await act(async()=>late.resolve(withDraft(draft)))
  assert.equal(f.button()?.textContent,undefined)
  await act(async()=>fresh.resolve(withDraft({...draft,token:'new',revision:10})))
  assert.equal(f.button().textContent,'查看第 10 稿')
  assert.equal(f.timers.size,0)
  assert.deepEqual(f.opened,[['A',undefined,draft]])
})

test('turn end refreshes immediately, hidden and idle chats need no timer',async t=>{
  let data=reply('A')
  const f=fixture(t,()=>data)
  await f.render('A')
  assert.equal(f.button(),null)
  assert.equal(f.timers.size,0)
  await f.render('A',{running:true})
  assert.equal(f.timers.size,1)
  assert.ok([...f.timers.values()][0].delay>=10000)
  await f.hidden(true)
  await f.focus()
  assert.equal(f.timers.size,0)
  assert.equal(f.reads.length,2)
  await f.hidden(false)
  data=reply('A',card('posted'))
  await f.render('A',{running:false})
  assert.equal(f.button().textContent,'方案待审')
  data=reply('A')
  await act(async()=>[...f.timers.values()][0].fn())
  assert.equal(f.button(),null)
  assert.equal(f.timers.size,0)
  assert.deepEqual(f.opened,[])
})

test('failed navigation is recoverable and a denied read clears stale state',async t=>{
  let data=reply('A',card('item')),allowed=false
  const f=fixture(t,()=>data,()=>allowed)
  await f.render('A')
  await f.click()
  assert.match(f.button().title,/侧栏.*方案审核/)
  allowed=true
  await f.click()
  assert.equal(f.button().textContent,'方案待审')
  data={ok:true,value:{available:false}}
  await f.focus()
  assert.equal(f.button(),null)
  assert.deepEqual(f.opened,[['A','item'],['A','item']])
})

test('old hosts, unauthorized reads and malformed counts never advertise a review',async t=>{
  const f=fixture(t,id=>{
    if(id==='old') throw Error('method unavailable')
    if(id==='denied')return {ok:true,value:{available:false}}
    const bad=reply(id,card('invalid'))
    bad.value.pendingCount=-1
    return bad
  })
  for(const sessionId of ['old','denied']){
    await f.render(sessionId,{running:true})
    assert.equal(f.button(),null)
    assert.equal(f.timers.size,0)
  }
  await f.render('bad')
  assert.equal(f.button(),null)
  assert.deepEqual(f.opened,[])
})

test('a replacement proposal has its own navigation state in the same session',async t=>{
  let data=reply('A',card('first'))
  const result=Promise.withResolvers()
  const f=fixture(t,()=>data,()=>result.promise)
  await f.render('A')
  await f.click()
  assert.equal(f.button().disabled,true)
  data=reply('A',card('replacement'))
  await f.focus()
  await act(async()=>result.resolve(false))
  assert.equal(f.button().textContent,'方案待审')
  assert.equal(f.button().disabled,false)
  assert.deepEqual(f.opened,[['A','first']])
})
