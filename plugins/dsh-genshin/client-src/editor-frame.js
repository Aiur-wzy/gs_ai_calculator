// Runs inside the isolated business document. All host effects travel over
// a single transferred port. No DSH, Node, network or parent DOM dependency.
(() => {
  'use strict'
  let archive=false,port, sequence=0, revision=0, initialized=false, timer, previous='', saving=Promise.resolve()
  const pending=new Map()
  // The shared lossless JSON codec wraps nested values in proxies. Only send
  // plain display metadata to React. Editable content travels as exact bytes.
  const notify=(event,data)=>port?.postMessage({event,data:
    data&&typeof data==='object'&&!['draft-copy','recent-file'].includes(event)?JSON.parse(JSONTransport.stringify(data)):data})
  const fail=error=>notify('error',String(error?.message||error))
  function request(method,text){
    return new Promise((resolve,reject)=>{
      const id=++sequence
      pending.set(id,{resolve,reject,method})
      port.postMessage({id,method,text})
    })
  }
  const invoke=async(method,...args)=>JSONTransport.parse(await request(method,JSONTransport.stringify(args)))
  const checked=async(method,...args)=>{
    const r=await invoke(method,...args)
    if(r.code)throw Error(r.message||'操作未完成')
    return r.data
  }
  const tabs=['whiteboard','rotation','result','data']
  function navigate(page){
    if(!tabs.includes(page))return
    document.querySelector('.tab[data-tab="'+page+'"]').click()
    document.dispatchEvent(new CustomEvent('genshin-editor-visible',{detail:{page}}))
  }
  function theme(value){
    document.documentElement.dataset.themeResolved=value
    document.documentElement.style.colorScheme=value
    window.GenshinEditorBridge?.setTheme('system',value)
    const overlay=document.getElementById('app-overlay-root')
    overlay.dataset.themeResolved=value
  }
  let recentAvailable=false
  async function refreshRecent(){
    if(recentAvailable)notify('recent',await checked('editor_recent'))
  }
  let selectedDraft
  async function preview(path,sha){
    const data=await checked('editor_read_draft',path,sha)
    selectedDraft={path,sha}
    notify('preview',data)
  }
  function currentInput(){
    if(PL.draftChanged()||WB.unappliedEditor())throw Error('请先应用或取消尚在编辑的配装。')
    const value=WS.isBoard()?WB.state.board:editable(PL.state.plan)
    if(!value)throw Error('请先打开白板或原生方案。')
    return value
  }
  async function open(path,importing=false){
    const intent=AppDocumentOpenIntents.begin()
    const inspected=await checked('inspect_plan_file',path)
    if(inspected.kind==='genshin-candidate-input-draft'){await preview(path,inspected.file_sha);return 'preview'}
    const result=await GenshinBusinessUI.openInspectedDocument(path,inspected,intent,
      {board:WB,editor:RT,report:RS,show:GenshinEditorBridge.show})
    setStatus(result.message,result.details)
    if(!result.opened)throw Error(result.message)
    if(!importing)notify('replaced',inspected.file_sha)
    schedule()
  }
  function editable(plan){
    return plan?{...PL.input(plan),resolution:{state:'pending'},resolved_template:null}:null
  }
  function snapshot(){
    return {board:WB.state.board,plan:editable(PL.state.plan),template:PL.state.plan?null:RT.tpl(),
      equipment:PL.state.draft,initial:PL.state.draftInitialJson,page:WS.tab()}
  }
  // The user may explicitly return an approved copy to the *same* input.
  // Do not infer identity from a title, active tab, or currently selected chat.
  // Keep this link local to the live editor. Reloading loses the link safely.
  let link=null
  const identity=value=>value?.kind==='genshin-whiteboard'
    ?{kind:'whiteboard',id:value.board_id}:{kind:'native',id:value?.plan_id}
  function baseline(){
    const {page,...inputs}=snapshot()
    return JSONTransport.stringify({...inputs,boardPath:WB.state.path,planPath:RT.state.path,
      boardEpoch:WB.state.request,planEpoch:PL.state.sourceEpoch})
  }
  async function replaceSharedInput({key,bytes}){
    const original=link
    const changed='原工作区已有改动、已重新分享或已关闭。已保留当前输入。请从「方案审核」的已保存记录另开副本。'
    const same=()=>original&&link===original&&key===original.key&&
      !PL.draftChanged()&&!WB.unappliedEditor()&&original.base===baseline()
    if(!same())throw Error(changed)
    const doc=JSONTransport.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))
    const {kind,id}=identity(doc)
    if(!id||id!==original.id||kind!==original.kind||!['genshin-plan','genshin-whiteboard'].includes(doc.kind))throw Error(changed)
    await checkpoint()
    const latest=await checked('editor_history')
    if(!same()||latest[0]?.revision!==revision)throw Error(changed)
    // replace() clears paths, derived results and stale save identities. The
    // original disk file is never a destination of this operation.
    if(kind==='whiteboard')WB.replace({board:doc,pending:[]},false)
    else PL.replace(editable(doc))
    return kind
  }
  async function adopt(request){
    let kind
    try{kind=await replaceSharedInput(request)}
    catch(error){notify('adopt-refused',request.key);throw error}
    // The input is now on screen. A later checkpoint failure cannot turn a
    // successful replacement into a refusal or restore the previous origin.
    link=null
    notify('link',null)
    notify('adopted',request.key)
    navigate(kind==='whiteboard'?'whiteboard':'rotation')
    try{await checkpoint()}catch{
      throw Error('已带回审核输入，但未能保存恢复点。请另存当前输入，正式文档仍在「方案审核」的已保存记录中。')
    }
    notify('notice','已带回输入并保存工作区恢复点。原文件未改动。')
  }
  function checkpoint(){
    if(!initialized||archive)return Promise.resolve()
    const draft=snapshot(),text=JSONTransport.stringify(draft)
    saving=saving.catch(()=>{}).then(async()=>{
      if(previous===text)return
      const result=JSONTransport.parse(await request('editor_checkpoint','['+revision+','+text+']'))
      if(result.code)throw Error(result.message)
      revision=result.data.revision
      previous=text
      notify('saved',revision)
    })
    return saving
  }
  function schedule(){
    if(!initialized||archive)return
    clearTimeout(timer)
    timer=setTimeout(()=>checkpoint().catch(fail),650)
  }
  function restore(draft){
    if(!draft)return
    WB.replace({board:draft.board??null,pending:[]},false)
    PL.replace(editable(draft.plan))
    if(!draft.plan&&draft.template)RT.replaceTemplate(draft.template,'')
    if(draft.equipment){
      PL.installDraft(draft.equipment,draft.initial)
      PL.renderStatus()
    }
    navigate(draft.page||'whiteboard')
    setStatus('已恢复输入副本。请另存到需要的位置。要查看上次的结果，请打开计算包或重新计算。')
  }
  async function action(msg){
    if(msg.action==='theme')return theme(msg.value)
    if(!initialized)throw Error('编辑器仍在准备，请稍后重试。')
    switch(msg.action){
      case 'draft': {
        const result=await checked('editor_save_draft',currentInput())
        notify('notice','输入草稿已保存并重新读取，位置为 '+result.path)
        break
      }
      case 'deliver': {
        if(WS.isBoard()||!PL.state.plan)throw Error('请先切换到要交付的计算模型。白板请先转为计算方案。')
        const value=currentInput()
        const result=await checked('editor_deliver',value)
        notify('notice','已按点击时的输入重新计算，写出 '+result.artifacts.length+' 份文件。交付目录为 '+result.generation_path)
        break
      }
      case 'draft-page':case 'draft-copy':{
        if(!selectedDraft)throw Error('请重新选择草稿。')
        const {path,sha}=selectedDraft
        if(msg.action==='draft-page'){
          notify('draft-page',await checked('editor_read_draft',path,sha,'page',msg.value))
        }else{
          const data=await checked('editor_read_draft',path,sha,'copy')
          const bytes=new TextEncoder().encode(JSONTransport.stringify(data.document))
          notify('draft-copy',{bytes,source:{artifact_id:data.source.artifact_id}})
        }
        break
      }
      case 'share': {
        const value=currentInput()
        const base=baseline()
        await checkpoint()
        if(base!==baseline())throw Error('输入已变化，请重新交给助手。')
        const result=await checked('editor_share',value)
        const ref={...identity(value),key:Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')}
        link={...ref,base}
        notify('link',ref)
        notify('share',result.share);break
      }
      case 'adopt':await adopt(msg.value);break
      case 'shortcut': {
        try {
          await open(msg.value)
          await checkpoint()
          notify('shortcut-finished','opened')
        } catch(error){
          notify('shortcut-finished','failed')
          throw error
        }
        break
      }
      case 'requested': {
        await checkpoint()
        if(msg.kind==='open_document'){
          const selected=await checked('dsh_client_file_dialog',{action:'open',document_kind:'native'})
          if(selected.cancelled){notify('request-finished','cancelled');break}
          await open(selected.path)
        }else{
          const page={navigate_whiteboard:'whiteboard',navigate_rotation:'rotation',navigate_result:'result'}[msg.kind]
          if(!page||!msg.value)throw Error('缺少目标页面或对应版本。')
          await open((await checked('editor_import',msg.value)).path)
          navigate(page)
          if(!document.querySelector('#tab-'+page+'.active'))throw Error('页面尚未打开，请重新核对。')
        }
        await checkpoint()
        notify('request-finished','opened')
        break
      }
      case 'open': {
        const selected=await checked('dsh_client_file_dialog',{action:'open',document_kind:'native'})
        if(!selected.cancelled)await open(selected.path)
        break
      }
      case 'import': {
        await checkpoint()
        const copy=await checked('editor_import',msg.value)
        if(await open(copy.path,true)==='preview')break
        notify('imported',copy.file_sha)
        try{await checkpoint()}catch{
          throw Error('已打开副本，但未能保存恢复点。请另存需要保留的输入。')
        }
        setStatus('已打开副本。原件会保留。要保存修改，请使用“另存为”。')
        break
      }
      case 'save': await checkpoint();notify('saved',revision);break
      case 'history': await checkpoint();notify('history',await checked('editor_history'));break
      case 'point-preview':
        notify('point-preview',await checked('editor_manage_history','preview',...msg.value));break
      case 'point-label':
      case 'point-remove':
        notify('history',await checked('editor_manage_history',msg.action==='point-label'?'label':'remove',...msg.value));break
      case 'restore': {
        if(WB.unappliedEditor())throw Error('请先应用或取消白板中正在编辑的内容。')
        const original=baseline()
        await checkpoint()
        const saved=typeof msg.value==='number'?await checked('editor_resume',msg.value):
          await checked('editor_manage_history','restore',msg.value,revision)
        if(!saved.draft)throw Error('此恢复点已不可用。')
        if(original!==baseline()||WB.unappliedEditor())throw Error('读取期间输入已改变，保留了你的编辑。请重新核对。')
        link=null;notify('link',null)
        restore(saved.draft)
        notify('replaced')
        try{await checkpoint()}catch{throw Error('编辑区已显示选中的输入，但工作区没有确认保存。请先另存，再重新打开核对。')}
        notify('restored',revision);break
      }
      case 'recent': {
        const {ref,mode}=msg.value
        if(mode==='forget'){await checked('editor_forget',ref);await refreshRecent();break}
        const item=await checked('editor_reopen',ref,mode)
        if(mode==='open'){await checkpoint();await open(item.path);break}
        notify('recent-file',{mode,ref,bytes:item.bytes})
        break
      }
      case 'page':navigate(msg.value);break
    }
  }
  async function ready(){
    const header=document.querySelector('.desktop-header')
    header.after(document.querySelector('.workspace-nav'))
    theme('light')
    const saved=archive?{revision:0,draft:null}:await checked('editor_resume')
    revision=saved.revision
    restore(saved.draft)
    previous=JSONTransport.stringify(snapshot())
    initialized=true
    for(const event of ['input','change','click','keydown','workspacechange'])document.addEventListener(event,schedule,true)
    const flush=()=>{clearTimeout(timer);void checkpoint().catch(fail)}
    window.addEventListener('blur',flush)
    document.addEventListener('visibilitychange',()=>{if(document.hidden)flush()})
    window.addEventListener('pagehide',event=>{
      if(event.persisted){flush();return}
      clearTimeout(timer)
      const inFlight=Array.from(pending).find(([,p])=>p.method==='editor_checkpoint')?.[0]
      const text=archive?null:JSONTransport.stringify(snapshot())
      port.postMessage({event:'depart',data:{base:revision,inFlight,text:inFlight==null&&previous===text?null:text}})
    })
    await refreshRecent().catch(fail)
    notify('ready',revision)
  }
  function received({data}){
    if(data.action){void action(data).catch(fail);return}
    const p=pending.get(data.id)
    if(!p)return
    pending.delete(data.id)
    if(data.error)p.reject(Error(data.error))
    else p.resolve(data.text)
    if(['open_saved_calculation','whiteboard_load','load_plan','load_template','whiteboard_save','save_plan','save_template'].includes(p.method)){
      if(data.text?.includes('"recent_unavailable":true'))notify('notice','操作已完成，但未能记录到最近文件。')
      refreshRecent().catch(fail)
    }
    if(!p.method.startsWith('editor_'))schedule()
  }
  function connect(event){
    if(event.source!==parent||event.data!=='genshin-editor' || !event.ports[0]||port)return
    window.removeEventListener('message',connect)
    port=event.ports[0];port.onmessage=received
    document.getElementById('genshin-legacy-editor').hidden=false
    document.addEventListener('genshin-open-editor',e=>navigate(e.detail.page))
    document.addEventListener('genshin-open-assistant',()=>notify('assistant'))
    document.addEventListener('genshin-editor-ready',()=>ready().catch(fail),{once:true})
    window.addEventListener('error',e=>fail(e.message))
    window.addEventListener('unhandledrejection',e=>fail(e.reason))
    const api=new Proxy({document_json_call:request},{get:(obj,key)=>key in obj?obj[key]:(...args)=>invoke(key,...args)})
    window.pywebview={api}
    if(window.DV)DV.checkDatabaseUpdate=async()=>{
      const node=document.getElementById('db-update-status')
      if(node)node.textContent='请在工作台顶部的「组件更新」查看版本和安装更新。'
    }
    checked('ping').then(info=>{
      recentAvailable=!!info.recent_files
      archive=!!info.history_only
      if(archive){
        DV.init=async()=>{}
        document.documentElement.classList.add('gs-archive')
      }
      window.dispatchEvent(new Event('pywebviewready'))
    }).catch(fail)
  }
  window.addEventListener('message',connect)
})()
