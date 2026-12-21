import React,{useEffect,useLayoutEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'

const assistantContext = React.createContext<any>(null)
const choices = {
  off:['普通聊天','关闭本聊天的拉表助手，仍可手动编辑和计算。'],
  look:['资料问答','只查资料和指南，不打开你的方案。'],
  review:['复核方案','只读已选方案和已有结果，不重算。'],
  build:['自主拉表','按指定条件修改草稿、试算并复核。'],
  optimize:['寻优','在你允许的范围内比较方案。'],
} as const
type Mode = keyof typeof choices
type Selection = {sessionId:string,mode:Mode,version:number,task?:{revision:number,document?:string,stage:string}}

function assistantNotice(reason:string) {
  if(reason==='assistant_mode_changed')return '模式已在别处更改，请刷新后再选择。'
  if(reason==='confirmation_unavailable')return '请从本机 DSH 切换模式。'
  if(reason==='assistant_session_required'||reason==='session_unavailable')return '请先打开一个主对话，也可以在聊天中输入 /gs build 开始拉表。'
  return '暂时无法核对模式。可刷新重试，或在当前聊天中输入 /gs。'
}

export function AssistantControl({api,sessionId,running}:{api:any;sessionId:string;running:boolean}) {
  const [selected,setSelected] = useState<Selection|null>(null)
  const [notice,setNotice] = useState('')
  const [busy,setBusy] = useState(false)
  const sequence = useRef(0),writing = useRef(false)
  const wasRunning = useRef(running)
  const panel = useRef<HTMLElement>(null)
  async function refresh(mode?:Mode) {
    if(writing.current || (mode && !selected))return
    const ticket = ++sequence.current
    writing.current = !!mode
    setBusy(true);setNotice('')
    try {
      const reply = mode ? await api.switchAssistantMode(sessionId,mode,selected!.version)
        : await api.assistantStatus(sessionId)
      if(ticket!==sequence.current)return
      const value = reply?.value
      if(!reply?.ok || value?.available!==true || value.sessionId!==sessionId ||
        !Object.hasOwn(choices,value.mode) || !Number.isSafeInteger(value.version) || value.version<0 ||
        (mode && (value.mode!==mode || value.version<=selected!.version))) {
        setSelected(null)
        setNotice(assistantNotice(value?.reason))
        return
      }
      setSelected(value)
    } catch {
      if(ticket===sequence.current){setSelected(null);setNotice(assistantNotice(''))}
    } finally {
      if(ticket===sequence.current){writing.current=false;setBusy(false)}
    }
  }
  useEffect(()=>{
    const win=panel.current?.ownerDocument.defaultView
    const read=()=>void refresh()
    read()
    win?.addEventListener('focus',read)
    return ()=>{sequence.current++;writing.current=false;win?.removeEventListener('focus',read)}
  },[api,sessionId])
  useEffect(()=>{
    if(wasRunning.current && !running)void refresh()
    wasRunning.current=running
  },[running])
  const live=selected?.sessionId===sessionId ? selected : null
  return <section ref={panel} aria-label="本聊天的拉表助手" aria-busy={busy}
    style={{flex:'none',padding:'6px 10px',borderBottom:'1px solid var(--border,GrayText)',fontSize:13}}>
    <div style={{display:'flex',alignItems:'center',gap:6,flexWrap:'wrap'}}>
      <label>拉表助手 <select aria-label="本聊天的助手模式" value={live?.mode??''} disabled={busy||!live}
        onChange={e=>void refresh(e.target.value as Mode)}>
        {!live&&<option value="">{busy?'正在读取…':'未连接'}</option>}
        {Object.entries(choices).map(([value,[name]])=><option key={value} value={value}>{name}</option>)}
      </select></label>
      <button type="button" disabled={busy} onClick={()=>void refresh()} aria-label="刷新助手模式">刷新</button>
    </div>
    <div role="status" style={{marginTop:4,overflowWrap:'anywhere',lineHeight:1.45}}>
      {notice || (live && choices[live.mode][1])}
      {live?.task && <div>{live.task.document||'当前任务'} · 修订 {live.task.revision} · {live.task.stage}</div>}
    </div>
  </section>
}

// Use the official session context and composer, including pending questions,
// files and model selection. Do not create another conversation or sender.
export function Conversation(props:any){
  const session=props.useSession((s:any)=>s)
  const conversation=props.useConversation((s:any)=>s)
  const blank=props.useSessions((s:any)=>props.sessionId?s.byId[props.sessionId]?.blank:undefined)
  const active=session&&conversation&&(conversation.activeTargets.size>0||(!session.blank&&!session.awaitingFirstTurn)||session.running)
  const phase=active?'active':session?.promptAttempted?'engaging':
    props.sessionId!==undefined&&['cold','loading'].includes(session?.openState)&&blank!==true?'settling':'hero'
  const api=React.useContext(assistantContext)
  const sessionId=session && !session.removed && !session.subagent && session.openState==='open' && session.sessionId===props.sessionId
    ? props.sessionId : undefined
  return <>
    {api && (sessionId ? <AssistantControl key={sessionId} api={api} sessionId={sessionId} running={!!session.running}/>
      : <p role="status" style={{padding:'6px 10px',fontSize:13}}>请先选中一个主对话。也可以在聊天中输入 /gs build 开始拉表。</p>)}
    {props.renderFactorySlot('conversation.content',{variant:'embedded',phase,hero:phase==='hero'})}
  </>
}

class ConversationBoundary extends React.Component<{children:React.ReactNode},{failed:boolean}> {
  state={failed:false}
  static getDerivedStateFromError(){return {failed:true}}
  render(){return this.state.failed?<p role="alert">此版本无法嵌入对话。请从 DSH 会话列表继续，编辑器仍可使用。</p>:this.props.children}
}

export function Split({children,slots,open,onToggle,assistant}:{children:React.ReactNode,slots:any,open:boolean,onToggle:()=>void,assistant?:any}){
  const [width,setWidth]=useState(410),[notice,setNotice]=useState(''),[detached,setDetached]=useState(false)
  const holder=useRef<HTMLDivElement>(null),popup=useRef<Window|null>(null)
  const [surface]=useState(()=>document.createElement('div'))
  const [full,setFull]=useState(false)
  const [started,setStarted]=useState(open)
  useEffect(()=>{if(open)setStarted(true)},[open])
  useLayoutEffect(()=>{
    surface.style.cssText='display:flex;flex-direction:column;height:100%;min-height:0;overflow:hidden'
    holder.current?.appendChild(surface)
    return ()=>{popup.current?.close();surface.remove()}
  },[surface])
  function dock(){
    holder.current?.appendChild(surface)
    const child=popup.current
    popup.current=null;setDetached(false)
    if(child&&!child.closed)child.close()
  }
  function detach(){
    // Keep one React portal and one live composer. Only our own mount moves.
    // Verify a same-origin writable window before touching the current pane.
    let child:Window|null=null
    try{
      child=window.open('about:blank','_blank','popup,width=540,height=760,resizable=yes')
      if(!child||child.closed||!child.document?.body)throw Error()
      const doc=child.document
      doc.title='原神拉表 · DSH 对话'
      const mirror=()=>{
        for(const target of [document.documentElement,document.body]){
          const dest=target===document.body?doc.body:doc.documentElement
          for(const attr of Array.from(target.attributes))if(attr.name==='class'||attr.name==='style'||attr.name.startsWith('data-'))dest.setAttribute(attr.name,attr.value)
        }
        doc.body.style.cssText+=';margin:0;height:100vh;overflow:hidden'
      }
      mirror()
      for(const style of document.querySelectorAll('style,link[rel=stylesheet]'))doc.head.appendChild(style.cloneNode(true))
      const observer=new MutationObserver(mirror)
      observer.observe(document.documentElement,{attributes:true})
      observer.observe(document.body,{attributes:true})
      const previous=document.activeElement as HTMLElement|null
      const selection=window.getSelection()
      const range=selection?.rangeCount&&surface.contains(selection.anchorNode)?selection.getRangeAt(0).cloneRange():null
      child.addEventListener('pagehide',()=>{observer.disconnect();if(popup.current===child)dock()},{once:true})
      const back=doc.createElement('button')
      back.textContent='返回主窗口';back.onclick=dock
      back.style.cssText='position:fixed;right:8px;top:4px;z-index:9999;background:Canvas;color:CanvasText;padding:5px;border:1px solid GrayText;border-radius:5px'
      doc.body.append(back,surface)
      if(surface.contains(previous))previous?.focus()
      if(range){child.getSelection()?.removeAllRanges();child.getSelection()?.addRange(range)}
      popup.current=child;setDetached(true);setNotice('')
    }catch{
      holder.current?.appendChild(surface);child?.close()
      setNotice('当前宿主无法打开独立对话窗口。可继续在这里聊天，拖动分隔线调整宽度。')
    }
  }
  const resize=(next:number)=>setWidth(Math.min(840,Math.max(290,next)))
  return <div className={'gs-split'+(open&&!detached&&full?' gs-chat-full':'')}>
    <div className="gs-primary">{children}</div>
    {open&&!detached&&<div className="gs-grip" role="separator" tabIndex={0} aria-label="调整对话宽度" aria-orientation="vertical"
      aria-valuenow={width} aria-valuemin={290} aria-valuemax={840}
      onKeyDown={e=>{if(['ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();resize(width+(e.key==='ArrowLeft'?20:-20))}}}
      onPointerDown={e=>e.currentTarget.setPointerCapture(e.pointerId)}
      onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))resize(e.currentTarget.parentElement!.getBoundingClientRect().right-e.clientX)}}/>}
    <aside hidden={!open||detached} className="gs-conversation" style={{width}} aria-label="DSH 对话">
      <div className="gs-chat-head"><strong>对话</strong><button aria-pressed={full} onClick={()=>setFull(!full)}>{full?"恢复分栏":"展开对话"}</button><button onClick={detach}>独立窗口</button><button onClick={onToggle}>收起</button></div>
      {notice&&<p role="status">{notice}</p>}
      <div ref={holder} style={{flex:1,minHeight:0}}/>
    </aside>
    {detached&&<button className="gs-dock" onClick={dock}>收回对话</button>}
    {started&&createPortal(<ConversationBoundary><assistantContext.Provider value={open||detached?assistant:null}>
      <slots.SessionProvider empty={()=>slots.renderSlot('genshin.official.assistant',{})}>
      {slots.renderSlot('genshin.official.assistant',{})}
    </slots.SessionProvider></assistantContext.Provider></ConversationBoundary>,surface)}
  </div>
}
