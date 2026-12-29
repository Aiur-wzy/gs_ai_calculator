// End-to-end test of the sandboxed shared document, including the actual
// worker wire. Supply Playwright in the test environment, not in the plugin.
import {menuAudit} from './editor-menu.mjs'
import {createRequire} from 'node:module'
import {spawn} from 'node:child_process'
import {mkdtemp,readFile,writeFile} from 'node:fs/promises'
import {resolve,join} from 'node:path'
import assert from 'node:assert/strict'
import {editorHTML} from '../../../frontend/scripts/official-editor-assets.mjs'
import {beforeResume,checkpointDrain} from '../client-src/editor-drain.mjs'
import {WorkerChannel} from '../host/worker.mjs'
import {editorCall,encodeBytes} from '../client-src/editor-wire.mjs'
const {chromium}=createRequire(import.meta.url)('playwright')
const [python,db,native,report,output,browserPath]=process.argv.slice(2)
const dir=await mkdtemp(join(resolve(output),'editor-'))
const provider={spawn({argv,cwd,env}){
  const child=spawn(argv[0],argv.slice(1),{cwd,env:{...process.env,...env},windowsHide:true})
  child.stderr.pipe(process.stderr)
  return {...child,done:new Promise(resolve=>child.once('exit',resolve)),terminate:()=>child.kill()}
}}
const archive=process.argv.includes('--history-only')
const worker=new WorkerChannel(provider,{command:process.env.GS_TEST_FROZEN||python,args:process.env.GS_TEST_FROZEN?['--immutable-database']:['-m','genshin_app.dsh_plugin_worker','--immutable-database'],
  cwd:process.cwd(),database:resolve(db),historyOnly:archive,stateDir:dir,pythonPath:process.env.GS_TEST_FROZEN?undefined:resolve('src')})
let browser
async function exercise(){
try{
  const hello=await worker.request('runtime.hello',{})
  let scope=(await worker.request('domain.bind',{session_id:'isolated-editor'})).scope_id
  const selected=(kind,action)=>!kind?dir:join(dir,
    process.argv.includes('--exercise-closeout')&&kind==='native'&&action==='open'?'input-rotation.json':
    kind==='candidate_input_draft'?'input.gencdraft.json':kind+'.'+(kind.split('_')[1]==='xlsx'?'xlsx':kind==='report_csv'?'csv':'json'))
  const remote={editor:async(owner,packet)=>{
    const data=JSON.parse(packet)
    if(data.op==='pick'){
      const {action,document_kind:kind}=data.request
      return {ok:true,value:await worker.request('editor.grant',{action,path:selected(kind,action)},owner)}
    }
    return {ok:true,value:await worker.request('editor.exchange',data,owner)}
  }}
  const html=(await editorHTML()).replaceAll('__EDITOR_NONCE__','editorFixtureNonce')
  browser=await chromium.launch({executablePath:browserPath,headless:true})
  const page=await browser.newPage({viewport:{width:1280,height:800}})
  // Give the outer document a normal site, as the real host does. Some Chrome
  // builds terminate the renderer when sandboxed srcdoc replaces about:blank
  // under another initial about:blank. Serve an empty page entirely in memory.
  const origin='https://editor-test.invalid/'
  await page.route(origin,route=>route.fulfill({contentType:'text/html',body:'<!doctype html><body></body>'}))
  await page.goto(origin)
  const errors=[],calls=[]
  page.on('pageerror',e=>{errors.push(e.message);console.log('pageerror',e.message.slice(0,220))})
  page.on('console',m=>{if(m.type()==='error')console.log(m.text().slice(0,200))})
  // Match the mounted editor. Late writes belong to the previous frame even
  // if a different document has already been selected for the next frame.
  const drains=new Map()
  function finalWrite(owner){
    if(!drains.has(owner))drains.set(owner,checkpointDrain(owner,text=>
      editorCall(remote,owner,'editor_checkpoint',text,hello.limits.editor_inline_bytes)))
    return drains.get(owner)
  }
  let testDetach=false
  await page.exposeFunction('depart',(owner,packet)=>{if(testDetach)finalWrite(owner).depart(packet)})
  let outstanding=0
  const failedCalls=[]
  await page.exposeFunction('send',async(owner,method,text,id)=>{
    outstanding++
    try{
      console.log('call',method)
      const result=method==='editor_checkpoint'?await finalWrite(owner).track(id,text):
        await editorCall(remote,owner,method,text,hello.limits.editor_inline_bytes)
      if(result.includes('"code":1,')&&result.length<4000)console.log(method,result.slice(0,180))
      if(process.argv.includes('--exercise-menus')||process.argv.includes('--details-only'))calls.push({method,code:JSON.parse(result)?.code})
      return result
    }catch(e){failedCalls.push(method);console.log(method,e.message);throw e}
    finally{outstanding--}
  })
  let menu
  async function mount(){
    await page.setContent('<style>body{margin:0}iframe{width:100%;height:100%;border:0}</style><iframe sandbox="allow-scripts allow-modals"></iframe>')
    await page.evaluate(({html,owner})=>{
      window.events=[]
      const iframe=document.querySelector('iframe')
      iframe.onload=()=>{
        const {port1,port2}=new MessageChannel()
        window.editor=port1
        port1.onmessage=async({data})=>{
          if(data.event==='depart'){await window.depart(owner,data.data);return}
          if(data.event){events.push(data);return}
          try{port1.postMessage({id:data.id,text:await window.send(owner,data.method,data.text,data.id)})}
          catch(e){port1.postMessage({id:data.id,error:e.message})}
        }
        iframe.contentWindow.postMessage('genshin-editor','*',[port2])
      }
      iframe.srcdoc=html
    },{html,owner:scope})
    await page.waitForFunction(()=>events.some(e=>['ready','error'].includes(e.event)),null,{timeout:12000}).catch(async e=>{
      for(const f of page.frames())console.log(await f.evaluate(()=>[location.href.slice(0,40),document.querySelector('#workspace-notice-list')?.textContent.slice(-500),document.body?.innerText.slice(-210),typeof window.pywebview,typeof window.GenshinEditorBridge]))
      throw e
    })
    const events=await page.evaluate(()=>window.events)
    console.log(events.slice(-2))
    assert.equal(events.at(-1).event,'ready')
    const frame=page.frames().find(f=>f.parentFrame())
    assert.ok(frame)
    menu?.mounted(frame)
    return frame
  }
  const send=(action,value)=>page.evaluate(([action,value])=>editor.postMessage({action,value}),[action,value])
  const check=async()=>assert.deepEqual(await page.evaluate(()=>events.filter(e=>e.event==='error')),[])
  if(process.argv.includes('--exercise-closeout')){
    const {exerciseCloseout}=await import('./editor-closeout.mjs')
    await exerciseCloseout({page,mount,send,selected,native,dir,readFile,check})
    assert.deepEqual(errors,[])
    console.log('passed',dir)
    return
  }
  if(process.argv.includes('--details-only')){
    const {exerciseDetails}=await import('./editor-details.mjs')
    await exerciseDetails(await mount(),send,encodeBytes(await readFile(native)),dir,calls)
    // The selected gear refreshes several independent detail cards. Keep the
    // worker alive until their replies arrive, including follow-up lookups.
    let quietSince=Date.now()
    for(let i=0;i<300&&Date.now()-quietSince<550;i++){
      const count=calls.length
      await new Promise(resolve=>setTimeout(resolve,50))
      if(outstanding||count!==calls.length)quietSince=Date.now()
    }
    assert.ok(Date.now()-quietSince>=550)
    assert.deepEqual(failedCalls,[])
    assert.ok(calls.every(x=>x.code===0))
    await check()
    assert.deepEqual(errors,[])
    await writeFile(join(dir,'methods.json'),JSON.stringify(calls))
    await writeFile(join(dir,'passed.json'),JSON.stringify({details:true}))
    console.log('passed',dir)
    return
  }
  let frame=await mount()
  menu=!archive&&process.argv.includes('--exercise-menus') ? menuAudit(frame,page,dir,calls) : null
  if(!archive){
  if(menu)await menu.snapshot('initial')
  await page.screenshot({path:join(dir,'start.png')})
  console.log(await frame.evaluate(()=>{let e=document.querySelector('.workspace-nav'),a=[];while(e){a.push([e.id,e.className,getComputedStyle(e).display,e.clientWidth,e.clientHeight]);e=e.parentElement}return a}))
  for(const name of ['whiteboard','rotation','result','data']){
    await frame.locator('[data-tab="'+name+'"].tab').click({timeout:3000})
    await frame.locator('#tab-'+name+'.active').waitFor({state:'visible',timeout:2500})
  }
  await page.screenshot({path:join(dir,'data.png')})
  await frame.locator('[data-tab="whiteboard"].tab').click()
  if(menu)await menu.invoke('new-board')
  else await frame.getByRole('button',{name:'新建创作白板',exact:true}).first().click({timeout:3000})
  await frame.waitForFunction(()=>!!window.WB.state.board,null,{timeout:4000})
  if(menu){
    // This is an unrelated report. The board must reject it without edits.
    await writeFile(selected('calculated'),await readFile(report))
    await menu.board()
  }
  await frame.locator('#workspace-menubar').getByText('文件',{exact:true}).click({timeout:3500})
  await frame.locator('.workspace-menu-popup [data-command="save-as"]').click({timeout:3500})
  await frame.waitForFunction(()=>!!window.WB.state.path,null,{timeout:5000})
  assert.equal(JSON.parse(await readFile(selected('whiteboard'),'utf8')).kind,'genshin-whiteboard')
  if(menu)await menu.completed('save','whiteboard_save')
  await send('import',encodeBytes(await readFile(native)))
  await frame.locator('#tab-rotation.active').waitFor({timeout:12000})
  if(menu)await menu.model()
  await page.screenshot({path:join(dir,'model.png')})
  console.log(await frame.locator('#workspace-quick').innerText())
  if(menu)await menu.invoke('calculate')
  else await frame.locator('#workspace-quick').getByRole('button',{name:/计算/}).first().click({timeout:3000})
  await frame.waitForFunction(()=>window.RS?.isCurrent?.(),null,{timeout:30000})
  await frame.locator('[data-tab="result"].tab').click()
  if(menu)await menu.report()
  if(process.argv.includes('--exercise-views')){
    // Exercise the production editor with a warm report. Measure input dispatch to
    // two animation frames, excluding the test driver's wait for a clickable node.
    const timings=[], cycles=[], counts={}
    const audit=method=>{counts[method]=(counts[method]||0)+1}
    page.on('console',m=>{if(m.text().startsWith('call '))audit(m.text().slice(5))})
    for(let i=0;i<33;i++){
      const elapsed=await frame.evaluate(async()=>{
        const render=()=>new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok)))
        const select=async name=>{
          const t=performance.now()
          document.querySelector('[data-tab="'+name+'"].tab').click()
          await render()
          if(!document.querySelector('#tab-'+name+'.active'))throw Error('tab did not activate '+name)
          return performance.now()-t
        }
        return [await select('rotation'),await select('result')]
      })
      if(i>=3)timings.push(elapsed)
    }
    assert.deepEqual(Object.keys(counts).filter(x=>/calculate|verify_result/.test(x)),[])
    const sizes=[]
    for(const [width,height,scale] of [[1920,1080,1],[1536,864,1.25],[1280,720,1.5],[960,540,2],[720,600,1]]){
      // Equivalent CSS viewports. Windows physical DPI and native dialogs are tested separately.
      await page.setViewportSize({width,height})
      await page.emulateMedia({colorScheme:scale===1.5?'dark':'light'})
      for(const name of ['whiteboard','rotation','data','result']){
        const button=frame.locator('[data-tab="'+name+'"].tab')
        await button.focus()
        await button.press('Enter')
        await frame.locator('#tab-'+name+'.active').waitFor({timeout:3500})
        assert.ok(await button.evaluate(el=>!!(el.getAttribute('aria-label')||el.innerText.trim())))
      }
      sizes.push({width,height,scale,overflow:await frame.evaluate(()=>document.documentElement.scrollWidth-innerWidth)})
      await page.screenshot({path:join(dir,'viewport-'+width+'.png')})
    }
    await page.setViewportSize({width:1280,height:800})
    // The autosaved checkpoint contains inputs only. Reopen a published
    // report via its file reference and check that it is clearly historical.
    await send('import',encodeBytes(await readFile(report)))
    await page.waitForFunction(()=>events.some(e=>e.event==='recent'&&e.data[0]?.kind==='report'))
    const reopenRef=await page.evaluate(()=>events.filter(e=>e.event==='recent').at(-1).data[0].ref)
    // A separate renderer may serve a sandboxed child frame. Report aggregate
    // CDP DOM counters only as a trend, not a process-wide leak guarantee.
    const cdp=await page.context().newCDPSession(page)
    for(let i=0;i<20;i++){
      frame=await mount()
      assert.equal(page.frames().length,2)
      await send('recent',{ref:reopenRef,mode:'open'})
      await frame.waitForFunction(()=>RS.view().kind==='saved'&&document.querySelector('#tab-result')?.innerText?.match(/6,?156/),null,{timeout:12000})
      if(i%5===4){
        await cdp.send('HeapProfiler.collectGarbage')
        cycles.push({reopens:i+1,dom:await cdp.send('Memory.getDOMCounters'),heap:await cdp.send('Runtime.getHeapUsage')})
      }
    }
    await cdp.detach()
    const stats=[0,1].map(i=>{
      const xs=timings.map(t=>t[i]).sort((a,b)=>a-b)
      return {p50:(xs[14]+xs[15])/2,p95:xs[28]}
    })
    await writeFile(join(dir,'view-metrics.json'),JSON.stringify({stats,timings,sizes,cycles,counts},null,2))
    console.log('View metrics',stats,sizes)
    // Leave the recovered document intact. Continue the export checks in a
    // new scope, as a user would when opening an unrelated input.
    scope=(await worker.request('domain.bind',{session_id:'after-reopen-check'})).scope_id
    frame=await mount()
    await send('import',encodeBytes(await readFile(native)))
    await frame.locator('#tab-rotation.active').waitFor({timeout:12000})
    await frame.locator('#workspace-quick').getByRole('button',{name:/计算/}).first().click({timeout:3500})
    await frame.waitForFunction(()=>window.RS?.isCurrent?.(),null,{timeout:30000})
    await frame.locator('[data-tab="result"].tab').click()
    await page.evaluate(()=>events.splice(0))
  }
  await page.screenshot({path:join(dir,'report.png')})
  const text=await frame.locator('#tab-result').innerText()
  console.log(text.slice(0,200))
  assert.match(text,/6,?156/)
  for(const fmt of ['json','xlsx','csv']){
    if(menu)await menu.completed('export-'+fmt,'export_viewed_report')
    else assert.equal(await frame.evaluate(f=>window.RS.exportResult(f),fmt),true,fmt)
    const data=await readFile(selected('report_'+fmt))
    if(fmt==='xlsx')assert.equal(data.toString('ascii',0,2),'PK')
    else if(fmt==='csv')assert.ok(data.length>20)
    else assert.ok(JSON.parse(data).calculated)
  }
  if(menu){
    await menu.completed('export-resolved','export_resolved_plan')
    const resolved=JSON.parse(await readFile(selected('native'),'utf8'))
    assert.ok(resolved.meta)
    await menu.completed('export-formula','export_formula_workbook')
  }
  const formula=await frame.evaluate(()=>window.pywebview.api.export_formula_workbook(window.PL.state.plan,'测试',null))
  assert.equal(formula.code,0,formula.message)
  assert.equal((await readFile(formula.data.path)).toString('ascii',0,2),'PK')
  await send('page','rotation')
  await send('draft')
  const waitEvent=async name=>{
    await page.waitForFunction(n=>events.some(e=>[n,'error'].includes(e.event)),name,{timeout:60000})
    await check()
    return page.evaluate(n=>events.find(e=>e.event===n).data,name)
  }
  assert.match(await waitEvent('notice'),/已保存/)
  const draft=await readFile(selected('candidate_input_draft'))
  await send('import',draft.toString('base64'))
  assert.equal((await waitEvent('preview')).compatible,true)
  await send('draft-page',0)
  assert.ok((await waitEvent('draft-page')).text)
  await send('draft-copy')
  assert.equal(JSON.parse(new TextDecoder().decode(Uint8Array.from(Object.values((await waitEvent('draft-copy')).bytes)))).resolution.state,'pending')
  await page.evaluate(()=>events.splice(0))
  await send('deliver')
  assert.match(await waitEvent('notice'),/写出 4 份/)
  console.log('Draft preview, copy and four-output delivery passed')
  await send('share')
  await page.waitForFunction(()=>events.some(e=>e.event==='share'),null,{timeout:5000})
  const share=await page.evaluate(()=>events.find(e=>e.event==='share').data)
  const target=(await worker.request('domain.bind',{session_id:'test-conversation'})).scope_id
  await worker.request('candidate.change',{action:'receive',expected_revision:0,request:{share}},target,'receive')
  const {plan}=await worker.request('candidate.read',{},target)
  assert.equal(plan.resolution.state,'pending')
  assert.equal(plan.resolved_template,null)
  await send('save')
  await page.waitForFunction(()=>events.some(e=>e.event==='saved'&&e.data>0))
  await check()
  frame=await mount()
  assert.ok(await frame.evaluate(()=>!!window.PL.state.plan))
  }
  await send('import',encodeBytes(await readFile(report)))
  await frame.waitForFunction(()=>window.RS?.isCurrent?.()||document.querySelector('#tab-result')?.innerText?.match(/6,?156/),null,{timeout:15000})
  await page.waitForFunction(()=>events.some(e=>e.event==='imported'),null,{timeout:8000})
  assert.match(await frame.locator('#tab-result').innerText(),/6,?156/)
  await page.waitForFunction(()=>events.some(e=>e.event==='recent'&&e.data[0]?.kind==='report'))
  const ref=await page.evaluate(()=>events.filter(e=>e.event==='recent').at(-1).data[0].ref)
  if(archive){
    await send('page','rotation')
    await frame.waitForFunction(()=>WS.tab()==='rotation')
    await send('page','result')
    await frame.waitForFunction(()=>WS.tab()==='result'&&RS.view().kind==='saved')
  }
  await send('recent',{ref,mode:'axis'})
  await page.waitForFunction(()=>events.some(e=>e.event==='recent-file'&&e.data.mode==='axis'))
  const readRecent=()=>page.evaluate(()=>events.filter(e=>e.event==='recent-file').at(-1).data.bytes)
  assert.deepEqual(Buffer.from(await readRecent(),'base64'),await readFile(report))
  await check()
  frame=await mount()
  await send('recent',{ref,mode:'open'})
  await frame.waitForFunction(()=>RS.view().kind==='saved'&&document.querySelector('#tab-result')?.innerText?.match(/6,?156/))
  if(!archive){
    await send('recent',{ref,mode:'copy'})
    await page.waitForFunction(()=>events.some(e=>e.event==='recent-file'&&e.data.mode==='copy'))
    const bytes=await readRecent(),plan=JSON.parse(Buffer.from(bytes,'base64'))
    assert.equal(plan.resolution.state,'pending')
    assert.equal(plan.resolved_template,null)
    // The real copy command opens an independent, empty workspace. Replacing
    // the modified input in the first one would correctly require confirmation.
    scope=(await worker.request('domain.bind',{session_id:'independent-copy'})).scope_id
    frame=await mount()
    await send('import',bytes)
    await frame.waitForFunction(()=>WS.tab()==='rotation'&&PL.state.plan?.kind==='genshin-plan',null,{timeout:10000})
    await frame.locator('#workspace-quick').getByRole('button',{name:/计算/}).first().click({timeout:3500})
    await frame.waitForFunction(()=>RS.isCurrent(),null,{timeout:30000})
    await send('page','result')
    await frame.waitForFunction(()=>document.querySelector('#tab-result')?.innerText?.match(/6,?156/))
    // A copied report must support the same File → Save As command as a board.
    await frame.locator('#workspace-menubar').getByText('文件',{exact:true}).click({timeout:3500})
    await frame.locator('.workspace-menu-popup [data-command="save-as"]').click({timeout:3500})
    await frame.waitForFunction(()=>RT.state.path?.endsWith('native.json'),null,{timeout:6000}).catch(async error=>{
      console.log(await frame.evaluate(()=>[WB.state.userFilePickerPending,RT.state.path,document.querySelector('#workspace-notice-list')?.textContent.slice(-320)]))
      throw error
    })
    assert.equal(JSON.parse(await readFile(selected('native'),'utf8')).kind,'genshin-plan')
    const before=await readFile(selected('native'))
    const original=JSON.parse(before)
    async function shareLink(){
      await page.evaluate(()=>events.splice(0))
      await send('share')
      await page.waitForFunction(()=>events.some(e=>e.event==='link'&&e.data?.key),null,{timeout:6000})
      return page.evaluate(()=>events.find(e=>e.event==='link').data)
    }
    async function adopt(link,doc){
      await page.evaluate(({key,text})=>editor.postMessage({action:'adopt',value:{key,bytes:new TextEncoder().encode(text)}}),
        {key:link.key,text:JSON.stringify(doc)})
    }
    const old=await shareLink(),fresh=await shareLink()
    const refused=async link=>{
      await page.waitForFunction(()=>events.some(e=>e.event==='error'),null,{timeout:4000})
      assert.match(await page.evaluate(()=>events.splice(events.findIndex(e=>e.event==='error'),1)[0].data),/原工作区/)
      assert.equal(await page.evaluate(()=>events.filter(e=>e.event==='adopt-refused').at(-1)?.data),link.key)
    }
    await adopt(old,original);await refused(old)
    await adopt(fresh,{...original,plan_id:'different'});await refused(fresh)
    await frame.evaluate(()=>{PL.state.plan.title='保留用户刚改的内容'})
    await adopt(fresh,original);await refused(fresh)
    assert.equal(await page.evaluate(()=>events.some(e=>e.event==='adopted')),false)
    assert.equal(await frame.evaluate(()=>PL.state.plan.title),'保留用户刚改的内容')
    const latest=await shareLink()
    await adopt(latest,{...original,title:'已核对的副本'})
    await page.waitForFunction(()=>events.some(e=>e.event==='notice'&&String(e.data).includes('已带回')),null,{timeout:5000})
    assert.deepEqual(await page.evaluate(()=>events.filter(e=>e.event==='adopted').map(e=>e.data)),[latest.key])
    assert.equal(await frame.evaluate(()=>PL.state.plan.title),'已核对的副本')
    assert.equal(await frame.evaluate(()=>!!RT.state.path||RS.isCurrent()),false)
    assert.deepEqual(await readFile(selected('native')),before)
    await adopt(latest,original);await refused(latest)
    frame=await mount()
    assert.equal(await frame.evaluate(()=>PL.state.plan.title),'已核对的副本')
    console.log('Menu save, guarded return, restart and original-file preservation passed')
    testDetach=true
    await frame.evaluate(()=>{PL.state.plan.title='切页前最后一次修改';document.dispatchEvent(new Event('input'))})
    await page.evaluate(()=>document.querySelector('iframe').remove())
    finalWrite(scope).detach(()=>{})
    assert.equal(await beforeResume(scope),undefined)
    frame=await mount()
    assert.equal(await frame.evaluate(()=>PL.state.plan.title),'切页前最后一次修改')
    console.log('Last edit survived iframe removal inside debounce window')
    if(menu){
      testDetach=false
      const originalBytes=await readFile(selected('native'))
      await menu.extra(async label=>{
        scope=(await worker.request('domain.bind',{session_id:'menu-'+label})).scope_id
        return mount()
      })
      assert.deepEqual(await readFile(selected('native')),originalBytes)
    }
  }
  await check()
  assert.deepEqual(errors,[])
  if(process.argv.includes('--exercise-menus'))await writeFile(join(dir,'methods.json'),JSON.stringify(calls))
  await writeFile(join(dir,'passed.json'),JSON.stringify({archive,pages:archive?1:4,calculation:!archive,restore:!archive,historyReport:true}))
  console.log('passed',dir)
}finally{await browser?.close();await worker.close()}
}
await exercise()
