// Headless smoke test for the freshly packaged Client. No DSH, model or GUI.
// Run with Node 24 and a path to the built client/index.mjs.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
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
let database='db-7.3.50-r1', reads=0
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
    const row={sessionId:id,mode,version:version+1,available:true,task:{revision:2,document:'甲',stage:'已预检'}}
    states.set(id,row)
    return ok(row)
  },
}
const slots={
  inject:(_,cb)=>cb(),registerFactory:(_,render)=>{workbench=render},
  register:({name},render)=>{if(name==='genshin.official.assistant')Conversation=render},
  SessionProvider:({children})=>children,
  renderSlot:()=>h(Conversation,{sessionId:session?.sessionId,useSession:f=>f(session),
    useSessions:f=>f({byId:{}}),useConversation:f=>f({activeTargets:new Set()}),
    renderFactorySlot:()=>h('div',{'data-composer':true},'DSH')}),
}
const render=async id=>act(async()=>{
  session=id?{sessionId:id,openState:'open',blank:true}:undefined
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
  for(const value of ['off','look','review','build','optimize'])assert.equal(mode.parse(value),value)
  assert.throws(()=>mode.parse('unknown'))
  assert.throws(()=>version.parse('1'))
  assert.throws(()=>version.parse(-1))
  assert.equal(method.result.create().parse({sessionId:'S',mode:'off',version:1,available:true}).version,1)
  new Function('window',await readFile(entry,'utf8'))(window)
  let release
  dispose=await plugin.apply({remote:{$mount:async()=>()=>{}},slots,inject:async(_,fn)=>{
    fn({remote:{genshinPluginView:api},slots,inject:()=>{},on:(_,cb)=>{release=cb}})
    return {dispose:()=>release?.()}
  }})
  await render()
  assert.equal(reads,0)
  assert.equal(document.querySelector('.gs-summary'),null)
  await click('打开对话')
  assert.match(document.body.textContent,/\/gs build/)
  assert.equal(reads,0)
  await render('slow')
  await render('B')
  assert.equal(selection()?.value,'off')
  await act(async()=>late.resolve(ok({sessionId:'slow',mode:'look',version:1,available:true})))
  assert.equal(selection().value,'off')
  await choose('build')
  assert.equal(selection().value,'build')
  assert.match(document.body.textContent,/甲 · 修订 2 · 已预检/)
  states.set('B',{sessionId:'B',mode:'look',version:2,available:true})
  await choose('optimize')
  assert.ok(selection().disabled)
  assert.match(document.body.textContent,/模式已在别处更改/)
  await click('刷新')
  assert.equal(selection().value,'look')
  assert.deepEqual(changes,[['B','build',0],['B','optimize',1]])
  await render('A')
  assert.equal(selection().value,'off')
  assert.ok(document.querySelector('[data-composer]'))
  await click('收起')
  assert.equal(inflations,0)
  await click('查看内置计算示例')
  const sample=()=>document.querySelector('.gs-sample-note')?.textContent
  await until(()=>sample()?.includes('db-7.3.50-r1'))
  assert.equal(inflations,1)
  assert.match(document.querySelector('.gs-summary').textContent,/384\.75/)
  await click('查看示例输入')
  assert.match(document.querySelector('.gs-context').textContent,/原生方案输入/)
  assert.ok(!button('计算当前方案').disabled)
  database='db-7.2.54-r1'
  await click('检查更新')
  await until(()=>sample()?.includes('db-7.2.54-r1'))
  assert.equal(inflations,2)
  database=null
  await click('检查更新')
  assert.match(sample(),/仅供查看/)
  assert.equal(button('计算当前方案'),undefined)
  assert.deepEqual(errors,[])
} finally {
  await act(async()=>root.unmount())
  await dispose?.()
  window.close()
}
