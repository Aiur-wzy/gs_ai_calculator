import React,{useEffect,useRef,useState} from 'react'
import {beforeResume,checkpointDrain} from './editor-drain.mjs'
import {RestorePoints} from './RestorePoints'
import packed from 'virtual:genshin-editor'
import {editorCall,encodeBytes} from './editor-wire.mjs'
import {Receipt,savedLabel,type Feedback,type ReviewSource,type SavedCopy} from './Journey'
import type {ReviewRef} from './review-list'
import type {Target} from './ReviewEntry'

export type EditorCopy={bytes:Uint8Array,review?:ReviewRef,savedCopy?:SavedCopy}
export type EditorLink=Omit<Target,'label'>

async function unpack(){
  const bytes=Uint8Array.from(atob(packed),c=>c.charCodeAt(0))
  const stream=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
  return (await new Response(stream).text()).replaceAll('__EDITOR_NONCE__',crypto.randomUUID().replaceAll('-',''))
}

export function Editor(props:any){
  const [binding,setBinding]=useState(()=>({generation:props.generation,archive:props.archive}))
  const changed=binding.generation!==props.generation||binding.archive!==props.archive
  return <>
    {changed&&<div role="status">已切换组件。此工作区仍使用打开时的版本。请保存输入和结果，再重新载入。新工作区直接使用新组件。
      <button onClick={()=>{if(confirm('已保存需要的输入和结果？重新载入只会恢复最近的输入。'))setBinding({generation:props.generation,archive:props.archive})}}>重新载入此工作区</button>
    </div>}
    <BoundEditor key={JSON.stringify(binding)} {...props} {...binding}/>
  </>
}

function BoundEditor({remote,workspace,incoming,onFinished,onAssistant,onCopy,requestItem,onAxis,onLink,inline=0,archive=false,generation,active,onReview}:{
  active:boolean,onReview:(ticket:string,session?:string)=>void
  onLink?:(link:EditorLink|null)=>void
  onAxis:(bytes:Uint8Array<ArrayBuffer>,source?:ReviewSource)=>void,remote:any,workspace:string,generation?:string|null,requestItem?:any,inline?:number,archive?:boolean,incoming?:EditorCopy,onFinished:()=>void,onAssistant:()=>void,onCopy:(bytes:Uint8Array,title:string,review?:ReviewRef)=>void
}){
  const frame=useRef<HTMLIFrameElement>(null),port=useRef<MessagePort|null>(null)
  const [ready,setReady]=useState(false),[error,setError]=useState(''),[version,setVersion]=useState(0)
  // Only this live frame knows which review actually opened. Rebinding the
  // component or reopening a workspace restores local input without this link.
  const [source,setSource]=useState<ReviewSource>()
  const [receipt,setReceipt]=useState<Feedback>()
  const [failedReturn,setFailedReturn]=useState<ReviewRef>()
  const latest=useRef({onFinished,onAssistant,onCopy,requestItem,onAxis,onLink,incoming,source})
  latest.current={onFinished,onAssistant,onCopy,requestItem,onAxis,onLink,incoming,source}
  const shortcutStarted=useRef('')
  async function finishShortcut(step:string){
    const item=latest.current.requestItem
    if(item?.action!=='shortcut')return
    const visible=!!frame.current?.getClientRects().length
    const outcome=step==='opened'&&visible?'opened':'failed'
    const reply=await remote.genshinPluginView.finishShortcut(item.ticket,workspace,outcome)
    if(reply?.value?.state!==outcome)throw Error('请核对当前工作区，未收到快捷方式打开回执。')
    if(outcome==='opened')setNotice('已从快捷方式打开。文件没有发送给助手。')
    else if(!visible)setError('工作区已切换，请核对文件是否打开。')
    latest.current.onFinished()
  }
  async function completeRequest(step:string){
    const item=latest.current.requestItem
    if(!item||item.action==='shortcut')return
    if(step==='opened'&&!frame.current?.getClientRects().length){setError('当前工作区已切走，请重新打开这项请求以核对页面。');return}
    const reply=await remote.genshinPluginView.handleAction(item.ticket,step,0)
    if(reply?.value?.state!==step)throw Error('页面操作回执未确认，请返回审核页核对。')
    setNotice(step==='opened'?'已打开并告知助手。文件内容仍需你主动分享。':'已记录取消。')
    latest.current.onFinished()
  }
  const [preview,setPreview]=useState<any>(null),[part,setPart]=useState<any>(null)
  const [notice,setNotice]=useState(''),[pending,setPending]=useState('')
  const [retry,setRetry]=useState(0)
  const [activity,setActivity]=useState<Record<number,{label:string,done:number,total:number}>>({})
  const working=Object.values(activity).at(-1)
  const [recent,setRecent]=useState<Array<{ref:string,sha:string,title:string,kind:string}>>([])
  const [showRecent,setShowRecent]=useState(false)
  const saved=!incoming&&recent.find(row=>row.kind==='report'&&(!source||source.sha===row.sha))
  const knownFiles=useRef(recent)
  knownFiles.current=recent
  const [copied,setCopied]=useState('')
  const [showSaves,setShowSaves]=useState(false)
  const [share,setShare]=useState('')
  const [pointInfo,setPointInfo]=useState<React.ComponentProps<typeof RestorePoints>['preview']>(null)
  const [history,setHistory]=useState<any[]|null>(null)
  const send=(action:string,value?:unknown)=>port.current?.postMessage({action,value})
  useEffect(()=>{
    let live=true
    const node=frame.current!
    const theme=()=>{
      const color=getComputedStyle(node).color
      const [r,g,b]=(color.match(/\d+/g)??[]).map(Number)
      send('theme',r*.299+g*.587+b*.114>145?'dark':'light')
    }
    const timeout=window.setTimeout(()=>setError('编辑器尚未就绪。请在组件更新中检查引擎和数据库，或先使用快速看轴。'),60000)
    const observer=new MutationObserver(theme)
    observer.observe(document.documentElement,{attributes:true})
    let detach:(()=>void)|undefined
    node.onload=()=>{
      if(!live||!node.srcdoc)return
      if(detach){
        detach()
        latest.current.onLink?.(null)
        setReady(false);setSource(undefined);setReceipt(undefined);setFailedReturn(undefined)
        setNotice('');setShare('');setCopied('');setRecent([])
      }
      const {port1,port2}=new MessageChannel()
      port.current=port1
      let returning:{key:string,review:ReviewRef}|undefined
      const drain=checkpointDrain(workspace,(text:string)=>editorCall(remote.genshinPluginView,workspace,'editor_checkpoint',text,inline,generation))
      let attached=true
      detach=()=>{attached=false;drain.detach(()=>port1.close())}
      port1.onmessage=async({data})=>{
        if(data.event==='depart'){drain.depart(data.data);return}
        if((!live||!attached)&&data.method!=='editor_checkpoint')return
        switch(data.event){
          case 'link':latest.current.onLink?.(data.data?{...data.data,apply:(bytes:Uint8Array,review:ReviewRef)=>{
            if(!live||!attached||port.current!==port1||returning)throw Error('原工作区暂时不可用，请从「方案审核」的已保存记录另开副本。')
            const key=data.data.key
            port1.postMessage({action:'adopt',value:{key,bytes}})
            returning={key,review}
            setShare('');setError('');setReceipt(undefined);setFailedReturn(undefined)
            setNotice(savedLabel(review)+'正在核对工作区的输入。')
          }}:null);return
          case 'adopted':
          case 'adopt-refused':{
            if(!returning || returning.key!==data.data)return
            const {review}=returning
            returning=undefined
            setNotice('')
            if(data.event==='adopt-refused'){
              setFailedReturn(review)
              return
            }
            setSource(review)
            setReceipt({...review,kind:'saved',text:savedLabel(review)+'输入已带回。可以继续修改或重新计算。'})
            return
          }
          case 'recent':setRecent(data.data);return
          case 'recent-file':
            try{
              const bytes=Uint8Array.from(atob(data.data.bytes),c=>c.charCodeAt(0))
              const sha=knownFiles.current.find(r=>r.ref===data.data.ref)?.sha
              const review=sha&&latest.current.source?.sha===sha?latest.current.source:undefined
              if(data.data.mode==='axis')latest.current.onAxis(bytes,review)
              else if(data.data.mode==='copy')latest.current.onCopy(bytes,'从已存报告复制的输入',review)
              setShowRecent(false)
            }catch(e){setError(e instanceof Error?e.message:'未能读取这份计算包。')}
            return
          case 'preview':setPreview(data.data);setPart(null);return
          case 'draft-page':setPart(data.data);return
          case 'draft-copy':latest.current.onCopy(data.data.bytes,'草稿副本 · '+data.data.source.artifact_id);setPreview(null);return
          case 'notice':setNotice(data.data);setPending('');return
          case 'shortcut-finished':void finishShortcut(data.data).catch(e=>setError(e.message));return
          case 'request-finished':void completeRequest(data.data).catch(e=>setError(e.message));return
          case 'imported':{
            const copy=latest.current.incoming
            if(!copy)return
            const review=copy.review
            setSource(review?{...review,sha:data.data}:undefined)
            setReceipt(review&&copy.savedCopy?{...review,kind:'saved',opened:copy.savedCopy,text:savedLabel(review)+
              (copy.savedCopy==='report'?'已打开计算报告。':'已打开输入副本。')}:undefined)
            latest.current.onFinished()
            return
          }
          case 'replaced':
            setSource(old=>data.data&&old?.sha===data.data?old:undefined)
            setReceipt(undefined);setFailedReturn(undefined);setShare('');setCopied('');setNotice('')
            if(latest.current.incoming&&!latest.current.requestItem)latest.current.onFinished()
            return
          case 'ready':clearTimeout(timeout);setReady(true);setVersion(data.data);theme();return
          case 'error':setError(data.data);setPending('');return
          case 'share':setShare('请用原神拉表插件的 gs_candidate 接收我分享的输入副本。action=receive，request.share='+data.data+'。请先读取当前修订，再传 expected_revision。');return
          case 'saved':setVersion(data.data);return
          case 'history':setPointInfo(null);setHistory(data.data);return
          case 'point-preview':setPointInfo(data.data);return
          case 'restored':setHistory(null);setNotice('已恢复输入并保存到工作区。请另存需要保留的文件，再重新计算。');return
          case 'assistant':latest.current.onAssistant();return
        }
        const labels:Record<string,string>={
          editor_import:'正在接收输入副本',inspect_plan_file:'正在识别文件',
          open_saved_calculation:'正在核对历史计算、数据库来源和报告内容',
          editor_reopen:'正在核对已选文件',run_plan_calc:'引擎正在计算',
          run_calc:'引擎正在计算',editor_deliver:'正在计算和写入交付文件',
          export_viewed_report:'正在生成报告文件',export_formula_workbook:'正在生成活公式工作簿'
        }
        const label=labels[data.method]
        function progress(phase:string,done:number,total:number){
          const current=phase==='work'?label:phase==='send'?'正在传送输入':'正在接收结果'
          if(live&&label)setActivity(old=>({...old,[data.id]:{label:current,done,total}}))
        }
        try{
          progress('work',0,0)
          if(data.method==='editor_resume'){
            const warning=await beforeResume(workspace)
            if(warning&&live&&attached)setNotice(warning)
          }
          const text=data.method==='editor_checkpoint'?await drain.track(data.id,data.text):
            await editorCall(remote.genshinPluginView,workspace,data.method,data.text,inline,generation,progress)
          port1.postMessage({id:data.id,text})
        }catch(e){
          const error=e instanceof Error?e.message:'工作台请求未完成'
          setError(error);port1.postMessage({id:data.id,error})
        }finally{
          if(live&&label)setActivity(old=>{const next={...old};delete next[data.id];return next})
        }
      }
      node.contentWindow!.postMessage('genshin-editor','*',[port2])
    }
    unpack().then(html=>{if(live)node.srcdoc=html}).catch(e=>setError(e.message))
    return ()=>{live=false;latest.current.onLink?.(null);clearTimeout(timeout);observer.disconnect();node.onload=null;detach?.();port.current=null}
  },[remote,workspace])
  useEffect(()=>{
    if(!ready)return
    if(requestItem?.action==='shortcut'){
      if(shortcutStarted.current===requestItem.ticket)return
      shortcutStarted.current=requestItem.ticket
      const target=port.current
      void remote.genshinPluginView.takeShortcut(requestItem.ticket,workspace,generation||'').then((reply:any)=>{
        if(!target||target!==port.current)return
        if(reply?.value?.state!=='claimed'||!reply.value.path){
          setError(reply?.value?.state==='gone'?'打开请求已过期或由其他窗口领取。':'未找到可打开的文件。请重新选择，必要时重新创建快捷方式。')
          latest.current.onFinished()
          return
        }
        target.postMessage({action:'shortcut',value:reply.value.path})
      }).catch(()=>setError('无法确认是否打开。请先检查此工作区，再决定是否从文件菜单打开。'))
    }else if(requestItem){
      port.current?.postMessage({action:'requested',kind:requestItem.action,value:incoming?encodeBytes(incoming.bytes):null})
    }else if(incoming){send('import',encodeBytes(incoming.bytes))}
  },[ready,incoming,requestItem,retry])
  return <section className="gs-editor" aria-label="方案编辑器">
    {active&&<Receipt message={receipt} source={source} onReview={onReview} editor onDismiss={()=>setReceipt(undefined)}/>}
    {incoming?.review&&<div className="gs-editor-bar" role="status">
      {incoming.savedCopy&&savedLabel(incoming.review)}
      {error?'副本还没有打开，可重试或返回审核。':incoming.savedCopy==='report'?'正在打开计算报告…':'正在打开副本…'}
      <button type="button" onClick={()=>onReview(incoming.review!.ticket,incoming.review!.session)}>查看对应审核</button>
    </div>}
    {failedReturn&&<div className="gs-editor-bar" role="status">
      {savedLabel(failedReturn)}未能带回第 {failedReturn.revision} 稿。当前输入已保留。
      <button type="button" onClick={()=>onReview(failedReturn.ticket,failedReturn.session)}>查看这次保存的记录</button>
      <button type="button" onClick={()=>setFailedReturn(undefined)}>关闭提示</button>
    </div>}
    <div className="gs-editor-bar">
      <button disabled={!ready} onClick={()=>send('open')}>打开方案或计算包</button>
      {!!recent.length&&<button aria-expanded={showRecent} onClick={()=>setShowRecent(v=>!v)}>最近文件</button>}
      {!archive&&<><button disabled={!ready||!!incoming} onClick={()=>send('share')}>交给助手</button>
      <button type="button" aria-expanded={showSaves} onClick={()=>setShowSaves(v=>!v)}>保存与导出</button>
      <button disabled={!ready} onClick={()=>history?setHistory(null):send('history')}>恢复输入</button></>}
      {archive&&<strong>历史查看模式。请打开完整计算包。连接数据库后可编辑和重算。</strong>}
      <small hidden={archive||!!incoming?.review} role="status">{!ready?'正在连接编辑器…':error&&incoming?'副本还没有打开。可重试或回到来源记录。':incoming?'正在打开副本，原件会保留。':version?'本地输入草稿 · 修订 '+version:'可在白板组队，或打开本地文件。'}</small>
    </div>
    {!archive&&showSaves&&<div className="gs-editor-bar gs-save-options" role="group" aria-label="保存与导出">
      <button disabled={!ready} onClick={()=>send('save')}>保存恢复点</button>
      <button disabled={!ready||!!pending} onClick={()=>{setPending('正在保存当前输入。草稿不包含聊天记录和审核结论。');send('draft')}}>另存输入草稿</button>
      <button disabled={!ready||!!pending} onClick={()=>{if(confirm('用当前计算模型重新计算，向新目录写入原生方案、计算包、报告及活公式两份 Excel？交付期间请保持窗口打开。')){setNotice('');setPending('正在准备交付。长排轴需要一些时间，请勿重复提交。');send('deliver')}}}>重新计算并整套导出</button>
      <small>恢复点用于找回本地输入。草稿只保存输入文件。整套导出会按当前输入重算。要保留审核时的伤害，请从「方案审核」另存完整计算包。</small>
    </div>}
    {working&&<div className="gs-editor-bar" role="status">
      <progress aria-label={working.label} value={working.total?working.done:undefined} max={working.total||1}/>
      <span>{working.label}{working.total?' · '+Math.floor(100*working.done/working.total)+'%':'…'}　可以切换页面，请保留此工作区。</span>
    </div>}
    {saved&&<div className="gs-editor-bar gs-saved">
      <strong title={saved.title}>已存报告 · {saved.title}</strong>
      <button onClick={()=>send('recent',{ref:saved.ref,mode:'open'})}>查看已存报告</button>
      <button onClick={()=>send('recent',{ref:saved.ref,mode:'axis'})}>查看报告三轴</button>
      {!archive&&<button onClick={()=>send('recent',{ref:saved.ref,mode:'copy'})}>复制输入到新工作区</button>}
      <small>「查看报告三轴」可看动作、增益和伤害。{!archive&&'要修改这份报告，请复制输入后重新计算。'}</small>
    </div>}
    {showRecent&&<div className="gs-history">
      <p>本工作区最多记住 12 个文件。重新打开会核对文件内容。移除记录不会删除文件。</p>
      {recent.map(item=><div key={item.ref}>
        <button onClick={()=>{send('recent',{ref:item.ref,mode:'open'});setShowRecent(false)}}>
          {({report:'计算包',plan:'方案',board:'白板',template:'模板'} as Record<string,string>)[item.kind]} · {item.title} · {item.sha.slice(0,8)}
        </button>
        <button aria-label={'移除记录 '+item.title} onClick={()=>send('recent',{ref:item.ref,mode:'forget'})}>移除记录</button>
      </div>)}
      <button onClick={()=>setShowRecent(false)}>收起最近文件</button>
    </div>}
    {error&&<div role="alert">{error} {ready&&incoming&&<button onClick={()=>{setError('');setRetry(n=>n+1)}}>重新打开副本</button>}
      {incoming&&!requestItem?<button onClick={()=>{setError('');onFinished()}}>停止打开副本</button>:<button onClick={()=>setError('')}>关闭提示</button>}</div>}
    {pending&&<p role="status">{pending}</p>}
    {notice&&<div className="gs-history" role="status">{notice} <button onClick={()=>setNotice('')}>收起</button></div>}
    {preview&&<div className="gs-history" aria-label="输入草稿预览">
      <p>{preview.message} 只带入排轴输入。原文件、当前工作区和对话保持原样。导入后需要重新计算、审核。</p>
      {preview.metadata_only?<pre>{JSON.stringify(preview.metadata,null,2)}</pre>:<>
        <p>来源 {preview.producer.app_version} · {preview.database} · 修订 {preview.source_revision} · {preview.characters} 人 · {preview.actions} 个动作</p>
        {preview.compatible&&!archive?<button onClick={()=>send('draft-copy')}>在新工作区编辑副本</button>:
          <p>如要复用，请保留原件，将输入交给助手，要求按当前数据库重新核对并建立新方案。</p>}
        <button onClick={()=>send('draft-page',0)}>查看只读输入</button>
        {part&&<><button disabled={!part.page} onClick={()=>send('draft-page',part.page-1)}>上一页</button>
          {part.page+1} / {part.pages}
          <button disabled={part.page+1>=part.pages} onClick={()=>send('draft-page',part.page+1)}>下一页</button>
          <pre style={{maxHeight:'32vh',overflow:'auto',whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{part.text}</pre></>}
      </>}<button onClick={()=>setPreview(null)}>关闭预览</button></div>}
    {share&&<div className="gs-history"><p>把下面这句话发到目标对话。助手会收到此刻的输入副本。交接码限用一次，30 分钟内有效。</p>
      <small>需要审核后带回此处，请保留这个编辑器。重载或修改输入后仍可从审核页打开独立副本。</small>
      <textarea readOnly aria-label="发给助手的交接说明" value={share} onFocus={e=>e.target.select()}/>
      <button onClick={async()=>{
        try{await navigator.clipboard.writeText(share);setCopied(share)}
        catch{setError('未能复制，请选中交接说明手动复制。')}
      }}>复制</button>
      <button type="button" onClick={onAssistant}>打开对话粘贴</button>
      {copied===share&&<span role="status">已复制。请核对目标对话，粘贴后加上修改要求，再发送。</span>}
      <button onClick={()=>setShare('')}>收起</button></div>}
    {history&&<RestorePoints rows={history} send={send} preview={pointInfo} close={()=>setHistory(null)}/>}
    <iframe ref={frame} title="原神拉表编辑器" sandbox="allow-scripts allow-modals"/>
  </section>
}
