// Isolated genuine Chromium renderer over a loopback DevTools endpoint. UI reads use DOM
// and accessible labels. No commerce/profile credentials or external sites.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {WorkerChannel} from '../host/worker.mjs'
import {sampleForDatabase} from '../client-src/sample/identity.mjs'
import {readFile,writeFile,readdir} from 'node:fs/promises'
import {dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
const [browser,profile,native,calculated,reportFile,feed,expectedWorker,expectedDatabase,versionMode,exe,db,hostProfile]=process.argv.slice(2)
let input=''
for await (const data of process.stdin) input+=data
const url=new URL(input.trim())
assert.equal(url.hostname,'127.0.0.1')
const child=spawn(browser,['--headless=new','--disable-gpu','--disable-background-networking','--disable-component-update',
  '--no-first-run','--no-default-browser-check','--disable-breakpad','--remote-debugging-address=127.0.0.1',
  '--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{windowsHide:true,stdio:['ignore','ignore','pipe']})
let browserError=''
child.stderr.on('data',chunk=>{browserError=(browserError+chunk.toString()).slice(-1800)})
const ready=new Promise(resolve=>child.on('exit',resolve))
let seq=0,session,socket
const waiting=new Map(),errors=[]
function receive({data}){
    const response=JSON.parse(data)
    const operation=waiting.get(response.id)
    if (operation) {
      waiting.delete(response.id);clearTimeout(operation.t)
      if (response.error) operation.no(new Error(response.error.message));else operation.yes(response.result)
    }
    if (response.method==='Runtime.exceptionThrown'){
      const e=response.params.exceptionDetails
      errors.push(e.exception?.description?.split('\n')[0] || e.text)
    }
    if (response.method==='Runtime.consoleAPICalled' && ['error','warning'].includes(response.params.type)) {
      const labels=response.params.args.map(arg=>arg.value??arg.description).filter(value=>typeof value==='string')
      if(labels.some(value=>/genshin|did not activate|failed to boot/i.test(value))) errors.push(labels.join(' ').slice(0,650))
    }
}
child.on('exit',()=>{for(const op of waiting.values()){clearTimeout(op.t);op.no(new Error('headless_browser_exited'))};waiting.clear()})
const command=(method,params={},sid=session)=>new Promise((yes,no)=>{
  const id=++seq
  const t=setTimeout(()=>{waiting.delete(id);no(new Error('browser timeout '+method))},20000)
  waiting.set(id,{yes,no,t})
  if (!socket || socket.readyState!==1) {clearTimeout(t);waiting.delete(id);return no(new Error('headless_browser_exited'))}
  socket.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}))
})
const evaluate=async expression=>{
  const reply=await command('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true})
  if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description||reply.exceptionDetails.text)
  return reply.result.value
}
async function until(check,description,seconds=30){
  const deadline=Date.now()+seconds*1000
  while(Date.now()<deadline){const value=await check();if(value){console.log('Checked '+description);return value}await delay(180)}
  throw new Error('timeout waiting for '+description)
}
const clickText=label=>evaluate("Array.from(document.querySelectorAll('button,[role=button]')).find(x=>x.textContent.trim()==="+JSON.stringify(label)+")?.click()")
async function clickVisible(expression) {
  const point=await evaluate(`(()=>{const el=(${expression});if(!el)return null;const b=el.getBoundingClientRect(),x=b.left+b.width/2,y=b.top+b.height/2;
    if(!b.width||!b.height||!el.contains(document.elementFromPoint(x,y)))return null;return {x,y}})()`)
  if(!point)return false
  for(const type of ['mousePressed','mouseReleased']) await command('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,...point})
  return true
}
async function openFile(file,label){
  const {root}=await command('DOM.getDocument')
  const {nodeId}=await command('DOM.querySelector',{nodeId:root.nodeId,selector:'.genshin-dsh-workbench input[type=file]'})
  assert.ok(nodeId)
  await command('DOM.setFileInputFiles',{nodeId,files:[file]})
  await until(()=>evaluate("document.querySelector('.genshin-dsh-workbench').innerText.includes("+JSON.stringify(label)+")"),label)
}
async function selectAxis(label) {
  await clickText(label)
  await until(()=>evaluate("[...document.querySelectorAll('nav[aria-label=排轴视图] button')].some(b=>b.innerText==="+
    JSON.stringify(label)+"&&b.getAttribute('aria-pressed')==='true')"),label)
}
const axis=()=>evaluate(`(()=>{const el=document.querySelector('.genshin-axis');if(!el)return null;const b=el.querySelector('#timeline')?.getBoundingClientRect();
  return {rows:el.querySelectorAll('.tl-lane-label').length,marks:el.querySelectorAll('[data-event-id]').length,pixelWidth:b?.width,pixelHeight:b?.height}})()`)
const report={schema:'dsh-plugin-browser-acceptance-v1',passed:false,rendering:'real headless Chromium',model_calls:0}
// Exercise actual CSS layout at narrow and scaled logical sizes. Device
// scale affects rasterization only, so reduce the CSS viewport as well.
const journey=process.env.GENSHIN_QA_JOURNEY==='1'&&versionMode==='current'&&feed==='available'
async function guideUnobstructed(){
  if(!journey)return
  await until(async()=>{
    if(await clickVisible("document.body.innerText.includes('预览版说明')&&[...document.querySelectorAll('button')].find(x=>x.innerText==='继续')"))return false
    if(await clickVisible("document.body.innerText.includes('添加 API Key')&&document.querySelector('button[aria-label=关闭]')"))return false
    return evaluate(`(()=>{const el=document.querySelector('#gs-start-here button')
      if(!el)return false
      const b=el.getBoundingClientRect()
      return el.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2))&&!document.body.innerText.includes('预览版说明')})()`)
  },'guide reachable without a Host overlay',10)
}
async function testWidths(stage,original){
  if(!journey)return
  const results=[]
  async function resize(width,height,deviceScaleFactor){
    await command('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor,mobile:false})
    await evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))")
    await delay(240)
  }
  for(const size of [[960,640,1.25],[640,540,1.5],[440,648,1]]){
    await resize(...size)
    if(stage==='guide')await guideUnobstructed()
    const measurement=await evaluate(`(()=>{
      const root=document.querySelector('.genshin-dsh-workbench')
      const read=el=>({width:el.clientWidth,overflow:Math.max(0,el.scrollWidth-el.clientWidth)})
      const active=[root,...root.querySelectorAll('.gs-workbench-header,.gs-intro,.gs-primary,.gs-reader-tools,.gs-review-card,.gs-review,.gs-editor-bar,.gs-space-picker,.gs-assistant-control')].filter(x=>x.offsetWidth>0)
      const controls=[...root.querySelectorAll('.gs-workbench-header button,.gs-intro button,.gs-review button,.gs-review select,.gs-reader-tools button')].filter(x=>x.offsetWidth>0)
      const clipped=controls.filter(x=>{const box=x.getBoundingClientRect(),outer=root.getBoundingClientRect()
        return box.left<outer.left-1||box.right>outer.right+1||x.tagName==='BUTTON'&&x.scrollWidth>x.clientWidth+2})
      return {panel:root.clientWidth,controls:controls.length,clipped:clipped.map(b=>b.innerText.slice(0,20)),
        overflow:active.filter(x=>read(x).overflow>2).map(x=>[x.className,read(x).overflow])}
    })()`)
    results.push({size,...measurement})
    await writeFile(join(dirname(reportFile),stage+'-'+size[0]+'.png'),Buffer.from((await command('Page.captureScreenshot',{format:'png'})).data,'base64'))
    assert.ok(measurement.controls>0 && measurement.panel>0,'workbench visible')
  }
  ;(report.sizes??={})[stage]=results
  await resize(...original,1)
}
try{
  const endpoint=await until(async()=>{
    if(child.exitCode!==null)throw new Error('headless_browser_exited')
    try {const [port,path]=(await readFile(join(profile,'DevToolsActivePort'),'utf8')).trim().split(/\r?\n/)
      return port && path && 'ws://127.0.0.1:'+Number(port)+path
    }catch{return false}
  },'headless Chromium')
  socket=new WebSocket(endpoint)
  await new Promise((ok,no)=>{socket.addEventListener('open',ok,{once:true});socket.addEventListener('error',()=>no(new Error('devtools_unavailable')),{once:true})})
  socket.addEventListener('message',receive)
  report.browser=(await command('Browser.getVersion')).product
  const page=await command('Target.createTarget',{url:'about:blank'})
  session=(await command('Target.attachToTarget',{targetId:page.targetId,flatten:true})).sessionId
  await command('Runtime.enable')
  await command('Page.enable')
  await command('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false})
  await command('Page.navigate',{url:url.href})
  const selectNavigation=`(()=>{const all=[...document.querySelectorAll('button,a,[role=menuitem],[role=button],[role=tab]')];return all.find(x=>[x.textContent.trim(),x.title,x.getAttribute('aria-label')].some(s=>s&&s.includes('原神拉表')));})()`
  let more=false,lastMore=0
  await until(async()=>{
    const moduleError=errors.find(line=>line.includes('@genshin-calc/dsh-genshin') && line.includes('failed'))
    if(moduleError)throw new Error(moduleError)
    if(await clickVisible(`document.body?.innerText.includes('预览版说明') && [...document.querySelectorAll('button')].find(x=>x.innerText==='继续')`))return false
    if(await clickVisible(`document.body?.innerText.includes('添加 API Key') && [...document.querySelectorAll('button')].find(x=>x.getAttribute('aria-label')==='关闭')`))return false
    if(await clickVisible(selectNavigation))return true
    if(Date.now()-lastMore>2000 && await clickVisible(`document.querySelector('button[aria-label="更多"],button[aria-label="More"]')`)){more=true;lastMore=Date.now()}
    return false
  },'workbench navigation',45)
  report.opened_more_menu=more
  await until(()=>evaluate("!!document.querySelector('main.genshin-dsh-workbench')"),'workbench')
  report.navigation=true
  if(journey&&process.env.GENSHIN_QA_REOPEN_REVIEW==='1'){
    const {verifyReopened}=await import('./review-journey.mjs')
    await verifyReopened({report,reportFile,evaluate,clickText,until,clickVisible,command})
    assert.deepEqual(errors,[])
  }else{
  if(feed!=='kit'&&feed!=='cold'&&versionMode!=='mixed'){
    await until(()=>evaluate("!!document.querySelector('#gs-start-here')?.offsetWidth"),'first-run guide')
    report.firstVisitGuide=await evaluate("document.querySelectorAll('#gs-start-here li').length")
    assert.equal(report.firstVisitGuide,3)
    await guideUnobstructed()
    await writeFile(join(dirname(reportFile),'first-run.png'),Buffer.from((await command('Page.captureScreenshot',{format:'png'})).data,'base64'))
    await testWidths('guide',[1440,900])
    await clickText('收起指引')
    await until(()=>evaluate("!document.querySelector('#gs-start-here')"),'collapsible guide')
  }
  const coldInstall=feed==='cold'||feed==='kit'
  if(coldInstall){
    if(feed==='kit'){
      await clickText('组件更新')
      const pick='选择离线更新包的 index.json'
      await until(()=>evaluate("[...document.querySelectorAll('button')].some(b=>b.textContent==="+JSON.stringify(pick)+")"),'portable source chooser',45)
      await clickText(pick)
      await until(()=>evaluate("document.body.innerText.includes('已核对离线索引')"),'user-selected signed kit',7200)
      report.portable_source_selected=true
    }else await until(()=>evaluate("[...document.querySelectorAll('button')].some(b=>b.textContent==='安装计算组件')"),'empty profile discovers signed source automatically',45)
    if(feed!=='kit')await clickText('安装计算组件')
    await until(()=>evaluate("document.querySelector('section[aria-label=组件更新]')?.innerText.includes('查看更新内容')"),'cold preview ready')
    await clickText('查看更新内容')
    const approve='确认组件并打开系统确认窗口'
    await until(()=>evaluate("document.querySelector('section[aria-label=组件更新]')?.innerText.includes('空闲空间')"),'install size and destination')
    await clickText(approve)
    console.log('Waiting for operator on the isolated Windows component confirmation')
    await until(async()=>{
      const status=await evaluate("document.querySelector('section[aria-label=组件更新]')?.innerText||''")
      if(status.includes('已取消确认'))throw Error('Isolated installation declined')
      return status.includes('计算引擎已连接')
    },'verified managed worker after confirmation',feed==='kit'?7200:235)
    report.managed_install_completed=true
    await clickText('编辑与报告')
  }
  if(versionMode!=='mixed'){
    report.editor_ready=await until(()=>evaluate("!!document.querySelector('iframe[title=原神拉表编辑器]')&&[...document.querySelectorAll('button')].some(b=>b.innerText==='打开方案或计算包'&&!b.disabled)"),'shared editor boot',45)
    await clickText('继续')
    // Account-less profiles can mount the host welcome dialog after the editor.
    // Require a visible exit control even when the dialog arrives during the check.
    const closeWelcome = async () => {
      const welcome = `(()=>{const s=document.body?.innerText||''
        if(!s.includes('开始使用')||!s.includes('添加 API Key'))return null
        const buttons=[...document.querySelectorAll('button[aria-label="关闭"]')]
        return buttons.length===1?buttons[0]:null})()`
      if(!await clickVisible(welcome))return false
      report.dismissedWelcomeBeforeExit=true
      return true
    }
    await closeWelcome()
    // Simulate the desktop title bar overlay in the web host at two heights.
    // A DOM click alone would pass even when the exit control is covered.
    await evaluate(`(()=>{const html=document.documentElement
      html.setAttribute('data-windows-titlebar','')
      const overlay=document.createElement('div')
      overlay.id='qa-caption'
      overlay.style.cssText='position:fixed;inset:0 0 auto;height:var(--dsh-windows-titlebar-height);z-index:99999'
      document.body.append(overlay)
    })()`)
    for(const height of [40,56]){
      await evaluate("document.documentElement.style.setProperty('--dsh-windows-titlebar-height','"+height+"px')")
      await clickText('展开工作台')
      await until(()=>evaluate("document.querySelector('.gs-wide')?.getBoundingClientRect().top>="+height),"desktop caption clearance "+height)
      await until(async()=>!await closeWelcome() && clickVisible("[...document.querySelectorAll('.gs-wide button')].find(b=>b.innerText==='退出全屏')"),
        'clickable exit fullscreen control',12)
      await until(()=>evaluate("!document.querySelector('.gs-wide')"),'visible exit control')
    }
    await evaluate("document.querySelector('#qa-caption').remove();document.documentElement.removeAttribute('data-windows-titlebar');document.documentElement.style.removeProperty('--dsh-windows-titlebar-height')")
    report.caption_clearance=true
    await clickText('打开对话')
    await until(()=>evaluate("!!document.querySelector('.gs-conversation textarea,.gs-conversation [contenteditable=true]')"),'official conversation composer',15)
    await writeFile(join(dirname(reportFile),'chat.png'),Buffer.from((await command('Page.captureScreenshot',{format:'png'})).data,'base64'))
    await evaluate("document.querySelector('.gs-conversation textarea,.gs-conversation [contenteditable=true]').focus()")
    await command('Input.insertText',{text:'未发送的工作台草稿'})
    const split=await evaluate("document.querySelector('.gs-grip').focus();Number(document.querySelector('.gs-grip').getAttribute('aria-valuenow'))")
    await command('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowLeft',code:'ArrowLeft',windowsVirtualKeyCode:37})
    await command('Input.dispatchKeyEvent',{type:'keyUp',key:'ArrowLeft',code:'ArrowLeft',windowsVirtualKeyCode:37})
    report.resized=await until(()=>evaluate("Number(document.querySelector('.gs-grip').getAttribute('aria-valuenow'))==="+(split+20)),'keyboard resize')
    await clickText('展开对话')
    await until(()=>evaluate("!!document.querySelector('.gs-chat-full')"),'full conversation')
    await clickText('恢复分栏')
    await clickText('独立窗口')
    await until(()=>evaluate("document.querySelector('.gs-dock')?.textContent||document.querySelector('.gs-conversation [role=status]')?.textContent"),'window result')
    report.detached=await evaluate("!!document.querySelector('.gs-dock')")
    if(report.detached)await clickText('收回对话')
    await clickText('收起对话')
    await clickText('打开对话')
    report.draftPreserved=await evaluate("!!Array.from(document.querySelectorAll('.gs-conversation textarea,.gs-conversation [contenteditable=true]')).some(x=>(x.value||x.textContent).includes('未发送的工作台草稿'))")
    assert.equal(report.draftPreserved,true)
    await clickText('收起对话')
    await writeFile(join(dirname(reportFile),'editor.png'),Buffer.from((await command('Page.captureScreenshot',{format:'png'})).data,'base64'))
  }
  await clickText('方案审核')
  await until(()=>evaluate("document.querySelector('[data-region=review]')?.offsetHeight>0"),'review page')
  if(versionMode!=='mixed'&&exe&&db){
    const dir=coldInstall?join(hostProfile,'genshin','work'):join(dirname(profile),'domain','work')
    const dirs=await readdir(dir)
    assert.equal(dirs.length,1)
    const provider={spawn({argv,cwd,env}){
      const p=spawn(argv[0],argv.slice(1),{cwd,env:{...process.env,...env},stdio:'pipe',windowsHide:true})
      return {stdin:p.stdin,stdout:p.stdout,done:new Promise(resolve=>p.on('exit',exitCode=>resolve({exitCode}))),terminate:()=>p.kill()}
    }}
    const worker=new WorkerChannel(provider,{command:exe,args:['--immutable-database'],cwd:dirname(exe),database:db,stateDir:join(dir,dirs[0])})
    try{
      await worker.request('runtime.hello',{})
      const scope=(await worker.request('domain.bind',{session_id:'editor-action-qa'})).scope_id
      await worker.request('candidate.change',{action:'new_board',expected_revision:0},scope,'new')
      const {ticket}=await worker.request('action.request',{action:'navigate_whiteboard',revision:1},scope,'show')
      await until(()=>evaluate("document.querySelector('[data-region=review]')?.innerText.includes('打开白板副本')"),'owner action visible',25)
      await clickText('在新工作区打开')
      await until(async()=>(await worker.request('action.status',{ticket},scope)).navigation_verified,'visible page receipt',40)
      report.navigation_receipt=true
      await clickText('找回工作区')
      await until(()=>evaluate("[...document.querySelectorAll('.gs-history button')].some(b=>b.innerText.includes('修订'))"),'workspace rediscovery')
      await clickText('找回工作区')
    }finally{await worker.close()}
  }
  await clickText('快速看轴')
  await clickText('查看内置计算示例')
  report.first_open=await until(async()=>{const a=await axis();return a?.rows&&a?.marks&&a},'action timeline before opening any file')
  report.first_open_visible=await evaluate(`(()=>{const r=document.querySelector('.tl-axis-shell').getBoundingClientRect();return r.width>250 && r.top>=0 && r.top<innerHeight-40 && r.height>40})()`)
  assert.ok(report.first_open_visible,'timeline is visible without scrolling')
  const sampleLink="[...document.querySelectorAll('.gs-primary button')].find(b=>b.offsetWidth&&b.innerText==='查看示例报告')"
  if(versionMode!=='mixed'){
    assert.ok(await evaluate("!!("+sampleLink+")"))
    report.sampleDatabase=await until(async()=>{
      const note=await evaluate("document.querySelector('.gs-sample-note')?.textContent")
      return note?.includes(expectedDatabase)&&!note.includes('仅供查看')&&expectedDatabase
    },'matched sample for the running database')
  }
  assert.ok(await evaluate("document.querySelector('main.genshin-dsh-workbench').innerText.includes('示例')"))
  await evaluate("Promise.all(document.getAnimations().filter(a=>a.effect?.getTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>{})))")
  const screenshot=await command('Page.captureScreenshot',{format:'png',captureBeyondViewport:false})
  await writeFile(join(dirname(reportFile),'workbench.png'),Buffer.from(screenshot.data,'base64'))
  const pair=sampleForDatabase(expectedDatabase)
  assert.ok(pair,'No reviewed browser fixture for '+expectedDatabase)
  const smallInput=fileURLToPath(new URL('../client-src/sample/'+pair.stem+'.plan.json',import.meta.url))
  const nativeCase=JSON.parse(await readFile(smallInput,'utf8'))
  const formatted=join(dirname(profile),'qa-bom-crlf.plan.json')
  await writeFile(formatted,'\ufeff'+JSON.stringify(nativeCase,null,3).replaceAll('\n','\r\n')+'\r\n',{flag:'wx'})
  await openFile(formatted,'原生方案输入')
  if(versionMode==='mixed'){
    report.hot_reload_notice=await until(()=>evaluate("document.querySelector('[aria-label=插件版本提示]')?.innerText"),'old Host detected from actual status')
    assert.match(report.hot_reload_notice,/重启 DeepSeek Harness/)
    assert.ok(await evaluate("[...document.querySelectorAll('button')].find(e=>e.textContent.trim()==='计算当前方案')?.disabled"))
    await clickText('重新检查连接')
  }else{
  await until(()=>evaluate("[...document.querySelectorAll('button')].some(e=>e.textContent.trim()==='计算当前方案'&&!e.disabled)"),'native calculation enabled after Host handshake')
  await clickText('送入编辑器')
  report.editor_import=await until(()=>evaluate("document.querySelector('.gs-space:not([hidden]) .gs-editor-bar small')?.innerText.includes('修订 2')||document.querySelector('.gs-space:not([hidden]) .gs-editor-bar small')?.innerText.includes('修订 1')"),'copy to independent editor',45)
  await evaluate("[...document.querySelectorAll('.gs-space:not([hidden]) button')].find(b=>b.textContent==='交给助手')?.click()")
  report.share=await until(()=>evaluate("!!document.querySelector('.gs-space:not([hidden]) textarea[aria-label=发给助手的交接说明]')?.value.includes('request.share=')"),'share current native input')
  // A new workbench with an older engine must keep the old restore path.
  // Only exercise named points when the connected editor advertises them.
  const points='.gs-space:not([hidden]) .gs-points'
  await evaluate("Array.from(document.querySelectorAll('.gs-space:not([hidden]) button')).find(x=>x.textContent==='恢复输入')?.click()")
  await until(()=>evaluate("!!document.querySelector("+JSON.stringify(points)+")"),'restore list in active document')
  if(await evaluate("!!document.querySelector("+JSON.stringify(points+' select')+")")){
    const pointClick=label=>evaluate("Array.from(document.querySelector("+JSON.stringify(points)+").querySelectorAll('button')).find(x=>x.textContent==="+JSON.stringify(label)+")?.click()")
    await pointClick('命名保留')
    await evaluate(`(()=>{const i=document.querySelector('[aria-label="恢复点名称"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,'短例对照');i.dispatchEvent(new Event('input',{bubbles:true}))})()`)
    await pointClick('保存名称')
    await until(()=>evaluate("document.querySelector("+JSON.stringify(points)+")?.innerText.includes('短例对照')"),'named restore survives read back')
    await pointClick('预览')
    await until(()=>evaluate("document.querySelector('.gs-point-preview')?.innerText.includes('未替换')"),'read-only point preview')
    await evaluate(`(()=>{const s=document.querySelector('.gs-points select');s.selectedIndex=1;s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
    await pointClick('与起点比较')
    report.saved_point=await until(()=>evaluate("document.querySelector('.gs-point-preview')?.innerText.includes('两份输入相同')"),'comparison of identical inputs')
  }
  await evaluate("document.querySelector("+JSON.stringify(points+' button')+")?.click()")
  await clickText('快速看轴')
  await clickText('计算当前方案')
  report.manual_calculation=await until(()=>evaluate(`(()=>{const s=document.querySelector('[aria-label="本机引擎计算"]')?.innerText||'';return s.includes('计算完成')&&s})()`),'small case calculated by frozen engine',65)
  assert.match(report.manual_calculation,/6[,]?156/)
  assert.match(report.manual_calculation,/384\.75/)
  await clickText('返回原始输入')
  await clickText('查看本次结果')
  await selectAxis('伤害轴')
  report.manual_damage=await until(async()=>{const a=await axis();return a?.marks&&a},'calculated example damage timeline')
  await clickText('打开计算报告')
  report.calculatedReport=await until(()=>evaluate("[...document.querySelectorAll('.gs-space:not([hidden]) button')].some(b=>b.offsetWidth&&b.innerText==='查看报告三轴')"),'calculation opens the result rather than the source plan',60)
  await clickText('快速看轴')
  report.native_input_format='UTF-8 BOM, CRLF, three-space indentation'
  if(process.env.GENSHIN_QA_FAILURE_DETAILS==='1'){
    const bad=structuredClone(nativeCase)
    bad.equipment_inputs.a.character_ref.db_character_id=10009999
    const file=join(dirname(profile),'qa-missing-character.plan.json')
    await writeFile(file,JSON.stringify(bad),{flag:'wx'})
    await openFile(file,'原生方案输入')
    await clickText('计算当前方案')
    const failure="document.querySelector('[aria-label=本机引擎计算]')"
    await until(()=>evaluate(failure+"?.querySelector('[role=alert]')?.textContent.includes('10009999')"),'missing character shown',60)
    await until(()=>evaluate(failure+"?.querySelector('details summary')?.textContent"),'failure details')
    await evaluate(failure+"?.querySelector('details summary').click()")
    report.failed_input=await evaluate(failure+"?.querySelector('details[open] li')?.innerText")
    assert.match(report.failed_input,/equipment_inputs\.a/)
    await openFile(formatted,'原生方案输入')
    await clickText('计算当前方案')
    await until(()=>evaluate(failure+"?.innerText.includes('计算完成')"),'fixed input recomputed',60)
    assert.doesNotMatch(await evaluate(failure+"?.innerText"),/10009999/)
    report.repaired_input=true
  }
  const unsafe=join(dirname(profile),'qa-unsafe-number.plan.json')
  await writeFile(unsafe,'{"external_id":9007199254740993,'+JSON.stringify(nativeCase).slice(1),{flag:'wx'})
  await openFile(unsafe,'字段「external_id」超出工作台可以准确显示的数值范围')
  report.unsafe_number_rejected=await evaluate("document.querySelector('.gs-file-state')?.innerText")
  }
  await clickText('组件更新')
  const initialStatus=await until(()=>evaluate(`(()=>{const text=document.querySelector('section[aria-label=组件更新]')?.innerText||'';
    return ['计算引擎已连接','计算引擎未连接','without inject','无法连接'].find(s=>text.includes(s))})()`),'worker status or displayed failure',45)
  report.workerStatus=initialStatus
  await clickText('检查更新')
  if(initialStatus==='计算引擎已连接'){
    const state=coldInstall?'已是最新版本':feed==='available'?'有可用更新':'尚未配置更新源'
    await until(()=>evaluate("document.querySelector('section[aria-label=组件更新]')?.innerText.includes("+JSON.stringify(state)+")"),'update state '+state)
    report.feed_state=state
    if(feed==='available'){
      await until(()=>evaluate("[...document.querySelectorAll('button')].some(b=>b.textContent==='查看更新内容'&&!b.disabled)"),'update preview enabled')
      await clickText('查看更新内容')
      report.update_preview=await until(()=>evaluate("document.querySelector('section[aria-label=组件更新]')?.innerText.match(/(?:将下载|将从本地读取) [\\d,.]+ MiB/)?.[0]"),'signed component preview')
    }
  }
  report.update_component_rows=await evaluate("Array.from(document.querySelectorAll('section[aria-label=组件更新] tbody tr')).map(r=>r.innerText.split('\\t'))")
  report.runningBuild=await evaluate("Array.from(document.querySelectorAll('section[aria-label=组件更新] tbody tr')).find(r=>r.cells[0].innerText==='计算引擎')?.cells[1].querySelector('details')?.textContent??null")
  if(report.runningBuild!==null)assert.match(report.runningBuild,/worker-[0-9a-f]{32}/)
  await clickText('快速看轴')
  await openFile(native,'原生方案输入')
  await selectAxis('动作轴')
  report.native_actions=await until(async()=>{const a=await axis();return a?.marks&&a},'native action svg')
  assert.ok(report.native_actions.pixelWidth>10)
  await selectAxis('效果轴')
  report.native_effects=await axis()
  await openFile(calculated,'历史计算结果')
  await selectAxis('伤害轴')
  report.damage=await until(async()=>{const a=await axis();return a?.marks&&a},'damage svg')
  await evaluate("document.querySelector('.gs-team-panel').open=true")
  const expectedTeam=JSON.parse(await readFile(calculated,'utf8')).calculated.equipment_summary?.characters||[]
  const weaponName=expectedTeam.find(row=>row.weapon?.display_name)?.weapon.display_name
  report.team=await until(()=>evaluate("document.querySelectorAll('.gs-team-grid article').length"),'team equipment')
  if(expectedTeam.length)assert.equal(report.team,expectedTeam.length)
  if(weaponName)assert.ok((await evaluate("document.querySelector('.gs-team-panel').innerText")).includes(weaponName))
  await evaluate("document.querySelector('.gs-team-panel').open=false")
  await evaluate("document.querySelector('.genshin-axis [data-event-id]').dispatchEvent(new MouseEvent('click',{bubbles:true}))")
  report.mark_opened=await until(()=>evaluate("!!document.querySelector('section[aria-label=所选时间轴事件]:not([hidden]) #timeline-detail')?.textContent.trim()"),'event details')
  await writeFile(join(dirname(reportFile),'damage.png'),Buffer.from((await command('Page.captureScreenshot',{format:'png',captureBeyondViewport:false})).data,'base64'))
  await evaluate("document.querySelector('#axis-close-detail').click();document.querySelector('#timeline-zoom-in').click()")
  report.zoom=await until(()=>evaluate("document.querySelector('#timeline-scale').textContent.trim()!=='100%'&&document.querySelector('#timeline-scale').textContent"),'zoom')
  await evaluate("document.querySelector('#timeline-fit').click();document.querySelector('.gs-records').open=true")
  await until(()=>evaluate("document.querySelector('#timeline-scale').textContent.trim()==='100%'"),'fit full rotation')
  report.filtered_rows=await until(()=>evaluate(`(()=>{
    const total=parseInt(document.querySelector('#timeline-stats').textContent)
    const title=document.querySelector('.gs-records summary')?.textContent
    return total>0&&title?.includes('（'+total+'）')&&total
  })()`),'filtered table matches damage chart')
  const next=await evaluate("[...document.querySelectorAll('button')].some(x=>x.innerText==='下一页'&&!x.disabled)")
  if(next){await clickText('下一页');report.damage_pagination=await until(()=>evaluate("document.querySelector('nav[aria-label=记录分页]')?.innerText.match(/2\\s*\\/\\s*\\d+/)?.[0]"),'damage page two')}
  await selectAxis('效果轴')
  report.calculated_effects=await until(async()=>{const a=await axis();return a?.marks&&a},'effect svg')
  const effectToggle=await evaluate(`(()=>{const button=document.querySelector('.genshin-axis [data-axis-row-key][aria-expanded=false]');
    if(!button)return false;button.dispatchEvent(new MouseEvent('click',{bubbles:true}));return true})()`)
  if(effectToggle) report.effect_group_opened=await until(()=>evaluate("!!document.querySelector('.genshin-axis [data-axis-row-key][aria-expanded=true]')"),'effect group expansion')
  report.effects_viewport=await evaluate(`(()=>{const p=document.querySelector('.genshin-axis #timeline-wrap');return {height:p.clientHeight,extent:p.scrollHeight}})()`)
  if(report.effects_viewport.extent>report.effects_viewport.height*2){
    const startLabels=await evaluate("document.querySelector('.tl-label-pane').textContent")
    await evaluate("const p=document.querySelector('#timeline-wrap');p.scrollTop=p.scrollHeight")
    report.effects_scrolled=await until(()=>evaluate("document.querySelector('#timeline-wrap').scrollTop>0 && document.querySelector('.tl-label-pane').textContent!=="+JSON.stringify(startLabels)),'later effect lanes scroll into view')
  }
  await selectAxis('动作轴')
  report.calculated_actions=await until(async()=>{const a=await axis();return a?.marks&&a},'calculated actions svg')
  await command('Emulation.setDeviceMetricsOverride',{width:1000,height:760,deviceScaleFactor:1,mobile:false})
  report.narrow_view=await until(async()=>{const width=await evaluate("document.querySelector('#timeline-wrap')?.clientWidth");return width>120&&width<1000&&width},'narrow workbench')
  if(versionMode!=='mixed'){
    // Exercise the actual packaged transport with the long calculation, then
    // return to its verified axes instead of treating it as fresh input.
    await clickText('打开计算报告')
    const visibleButton=label=>"Array.from(document.querySelectorAll('.gs-space:not([hidden]) button')).find(x=>x.textContent.trim()==="+JSON.stringify(label)+")"
    await until(()=>evaluate("!!("+visibleButton('查看报告三轴')+")"),'verified long report',120)
    await evaluate(visibleButton('查看报告三轴')+"?.click()")
    await until(()=>evaluate("document.querySelector('.genshin-axis')?.getBoundingClientRect().width>0"),'return to historical timeline',90)
    await selectAxis('伤害轴')
    report.reopened_damage=await until(async()=>{const a=await axis();return a?.marks&&a},'reopened damage svg')
  }
  if(versionMode!=='mixed'&&hostProfile){
    // Emulate the one-use signal from the Windows launcher. The real
    // packaged host must grant the file only to a new, visible workspace.
    const base=join(hostProfile,'genshin-shortcuts-v1')
    const ref='b'.repeat(32),ticket='c'.repeat(32)
    const prior=await evaluate("document.querySelector('.gs-space-picker select').value")
    await writeFile(join(base,'references',ref+'.txt'),'S-1-5-21-1\n'+native)
    await writeFile(join(base,'requests',ticket+'.pending'),ref)
    await until(async()=>(await readdir(join(base,'requests'))).includes(ticket+'.opened'),'shortcut opened in new editor',100)
    const selected=await evaluate("document.querySelector('.gs-space-picker select').value")
    assert.notEqual(selected,prior)
    const beforeReload=await evaluate('performance.timeOrigin')
    await command('Page.reload',{})
    await until(async()=>{
      try{
        if(await evaluate('performance.timeOrigin')===beforeReload)return false
        if(!await evaluate("!!document.querySelector('.gs-space-picker select')")){
          // A fresh account-less DSH profile can show the host welcome
          // dialog again on reload. Use its visible close button, just as
          // on first open. Do not click through overlays or set selection.
          const welcome=`(()=>{const text=document.body?.innerText||''
            if(!text.includes('开始使用')||!text.includes('添加 API Key'))return null
            const close=[...document.querySelectorAll('button[aria-label="关闭"]')]
            return close.length===1?close[0]:null})()`
          if(await clickVisible(welcome))report.dismissedWelcomeOnReload=true
          const clicked=await clickVisible(selectNavigation)
          if(clicked)report.navigationAfterReload=true
        }
        report.selectionRestored=await evaluate("localStorage.getItem('genshin.editor.selected.v1')==="+JSON.stringify(selected))
        return await evaluate("document.querySelector('.gs-space-picker select')?.value==="+JSON.stringify(selected))
      }catch{return false}
    },'selected workspace after reload',90)
    report.shortcut_open_and_restore=true
    // No manual navigation after this point. Exercise the public layout
    // handoff from a fresh client with an already waiting request.
    await command('Page.navigate',{url:'about:blank'})
    await until(()=>evaluate("location.href==='about:blank'"),'previous renderer closed')
    const cold='d'.repeat(32)
    await writeFile(join(base,'requests',cold+'.pending'),ref)
    await command('Page.navigate',{url:url.href})
    await until(async()=>(await readdir(join(base,'requests'))).includes(cold+'.opened'),'startup shortcut reached visible editor',100)
    report.shortcut_at_startup=true
  }
  if(process.env.GENSHIN_QA_REVIEW_PLAN && versionMode!=='mixed' && exe && db){
    // Submit an isolated, genuinely calculated review. Both read paths
    // must leave the pending decision alone. Never approve on the user's behalf.
    const {createInbox}=await import('../host/inbox.mjs')
    const dir=coldInstall?join(hostProfile,'genshin','work'):join(dirname(profile),'domain','work')
    const ids=await readdir(dir)
    assert.equal(ids.length,1)
    const provider={spawn({argv,cwd,env}){
      const p=spawn(argv[0],argv.slice(1),{cwd,env:{...process.env,...env},stdio:'pipe',windowsHide:true})
      return {stdin:p.stdin,stdout:p.stdout,done:new Promise(resolve=>p.on('exit',exitCode=>resolve({exitCode}))),terminate:()=>p.kill()}
    }}
    const worker=new WorkerChannel(provider,{command:exe,args:['--immutable-database'],cwd:dirname(exe),database:db,stateDir:join(dir,ids[0])})
    const home=join(dirname(profile),'dsh','sessions')
    const conversations=journey?(await readdir(home,{recursive:true}).catch(()=>[])).filter(name=>/(^|[\\/])session-[a-f0-9-]{36}$/.test(name)):[]
    const session=conversations.length===1?conversations[0].split(/[\\/]/).at(-1):'review-navigation-qa'
    if(journey)report.freshSessionCount=conversations.length
    let inbox
    try{
      await worker.request('runtime.hello',{})
      const scope=(await worker.request('domain.bind',{session_id:session})).scope_id
      const invoke=(name,method,args,op,signal)=>{
        assert.equal(name,session)
        return worker.request(method,args,scope,op,signal)
      }
      const plan=JSON.parse(await readFile(process.env.GENSHIN_QA_REVIEW_PLAN,'utf8'))
      const draft=await invoke(session,'candidate.edit',{plan,expected_revision:0},'edit')
      const run=await invoke(session,'run.submit',{expected_revision:draft.revision,input_sha256:draft.input_sha256},'run')
      await until(async()=>(await invoke(session,'run.get',{run_id:run.run_id})).state==='settled','review fixture calculated',90)
      inbox=createInbox(join(dirname(dir),'review-inbox',ids[0]),invoke)
      const submitted=await inbox.submit(session,run.run_id)
      assert.equal(submitted.state,'waiting_for_user')
      const reviewButton=label=>`[...document.querySelectorAll('[data-region=review] button')].find(b=>b.offsetWidth>0&&!b.disabled&&b.innerText===${JSON.stringify(label)})`
      await clickText('方案审核')
      await until(()=>evaluate('!!('+reviewButton('查看结果排轴')+')'),'review axes available',40)
      if(await evaluate("document.body.innerText.includes('添加 API Key') && document.body.innerText.includes('开始使用')"))
        await clickVisible("document.querySelector('button[aria-label=关闭]')")
      await until(()=>evaluate("!document.body.innerText.includes('添加 API Key')"),'review unobstructed')
      const selectedReview=await evaluate("document.querySelector('[data-region=review] [data-ticket]').getAttribute('data-ticket')")
      await writeFile(join(dirname(reportFile),'review.png'),Buffer.from((await command('Page.captureScreenshot',{format:'png'})).data,'base64'))
      await testWidths('review',[1000,760])
      await until(()=>clickVisible(reviewButton('查看结果排轴')),'clickable review axes')
      await until(()=>evaluate("document.querySelector('.genshin-axis')?.getBoundingClientRect().width>0"),'review opens visible reader')
      report.reviewAxes={}
      for(const mode of ['动作轴','效果轴','伤害轴']){
        await selectAxis(mode)
        const value=await until(async()=>{const a=await axis();return a?.marks&&a.pixelWidth>0&&a},'nonempty '+mode)
        report.reviewAxes[mode]=value.marks
      }
      await clickText('返回这份审核')
      await until(()=>evaluate('!!('+reviewButton('打开计算报告')+')'),'review report available')
      assert.deepEqual(await evaluate("[...document.querySelectorAll('[data-region=review] [data-ticket]')].map(el=>el.dataset.ticket)"),[selectedReview])
      await until(()=>clickVisible(reviewButton('打开计算报告')),'clickable review report')
      await until(()=>evaluate("[...document.querySelectorAll('.gs-space:not([hidden]) button')].some(b=>b.offsetWidth&&b.innerText==='查看报告三轴')"),'review opens verified report',90)
      await until(()=>evaluate("!!document.querySelector('.gs-receipt button')?.offsetWidth"),'editor return to review')
      await evaluate("[...document.querySelectorAll('.gs-space:not([hidden]) button')].find(b=>b.offsetWidth&&b.innerText==='查看报告三轴').click()")
      await until(()=>evaluate("document.querySelector('.genshin-axis')?.getBoundingClientRect().width>0"),'three axes from opened report')
      await clickText('返回这份审核')
      await until(()=>evaluate('!!('+reviewButton('打开计算报告')+')'),'review from report axes')
      assert.deepEqual(await evaluate("[...document.querySelectorAll('[data-region=review] [data-ticket]')].map(el=>el.dataset.ticket)"),[selectedReview])
      report.reviewReturnByTicket=true
      const current=await inbox.status(session,run.run_id)
      assert.equal(current.state,'waiting_for_user')
      report.reviewStillPending=true
      if(journey){
        const {exerciseRecovery}=await import('./review-journey.mjs')
        await exerciseRecovery({profile,hostProfile,session,initial:selectedReview,run,plan,invoke,inbox,
          root:join(dirname(dir),'review-inbox',ids[0]),reportFile,report,
          reviewButton,clickVisible,until,evaluate,command,clickText,selectNavigation})
      }
    }finally{await inbox?.close();await worker.close()}
  }
  if(versionMode!=='mixed'){
    await clickText('快速看轴')
    await clickText('查看内置计算示例')
    await until(()=>clickVisible(sampleLink),'sample report link')
    await until(()=>evaluate("[...document.querySelectorAll('.gs-space:not([hidden]) button')].some(b=>b.offsetWidth&&b.innerText==='查看报告三轴')"),'sample report verified',90)
    report.sampleReportOpened=true
  }
  assert.deepEqual(errors,[])
  if(journey)for(const page of Object.values(report.sizes??{}))for(const test of page){
    assert.deepEqual(test.overflow,[], 'unexpected horizontal scroll at '+test.size+' '+JSON.stringify(test.overflow))
    assert.deepEqual(test.clipped,[], 'unreachable controls at '+test.size+' '+test.clipped.join(','))
  }
  assert.equal(initialStatus,'计算引擎已连接')
  assert.equal(report.update_component_rows.length,4)
  assert.ok(report.update_component_rows.some(row=>row[0]==='计算引擎' && row[1].includes(expectedWorker)))
  assert.ok(report.update_component_rows.some(row=>row[0]==='游戏数据库' && row[1].includes(expectedDatabase)))
  }
  report.passed=true
}catch(error){
  report.problem=error.message
  if(!session) report.browserLaunch={exit:child.exitCode,details:browserError.replace(/https?:\/\/\S+/g,'[url]')}
  // Isolated fresh profile. Only record rendered labels and errors, never the launch URL.
  if(session)try{
    report.diagnostic=await evaluate("({title:document.title,body:document.body?.innerText.slice(0,1200),labels:[...document.querySelectorAll('button,[role=button],[role=tab]')].map(x=>[x.title,x.getAttribute('aria-label'),x.textContent.trim().slice(0,25)]).slice(0,35)})")
    report.exceptions=errors.slice(0,8)
  }catch{}
  process.exitCode=1
}finally{
  await writeFile(reportFile,JSON.stringify(report,null,2)+'\n',{flag:'wx'})
  try{await command('Browser.close',{},null)}catch{}
  socket?.close()
  if(child.exitCode===null){child.kill();await ready}
}
