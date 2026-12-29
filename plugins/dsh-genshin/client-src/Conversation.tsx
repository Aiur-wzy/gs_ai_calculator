import React,{useEffect,useLayoutEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import type {ReviewRef} from './review-list'

const assistantContext = React.createContext<any>(null)
type PreviewRef={token:string,canViewResult:boolean}
type ResumeReason='returned'|'expired'
type WorkspaceNavigation={openWorkspace?:(id:string,adopt:(sessionId:string)=>void)=>Promise<void>}
type ReviewNavigation={reviews?:ReviewRef[],onReview?:(ticket?:string,session?:string)=>void,
  workspace?:()=>WorkspaceNavigation|undefined,
  renderPrimary?:(session:string,revision:number,preview:PreviewRef,reason?:ResumeReason)=>React.ReactNode,
  renderResume?:(session:string,revision:number,reason:ResumeReason)=>React.ReactNode}
const reviewContext=React.createContext<ReviewNavigation>({})
const choices = {
  off:['普通聊天','还没开启拉表。选择上面的助手模式再发消息。'],
  look:['资料问答','只查资料和指南，不打开你的方案。'],
  review:['复核方案','只读已选方案和已有结果，不重算。'],
  build:['自主拉表','由助手自行安排试算和复核。请告诉它队伍、时长和你想比较的内容。'],
  flow:['编排拉表','发出队伍和目标后，可以在这里看主稿进度。'],
  guided:['自主拉表 · 旧版自动核稿','算完核对当前主稿与结果，改稿后提示复算。仅本次会话开启。'],
  optimize:['寻优','在你允许的范围内比较方案。'],
} as const
type Mode = keyof typeof choices
type Task = {revision:number,document?:string,stage:string,draftRevision?:number,preview?:PreviewRef,
  check?:{relation:'matched'|'changed'|'unknown',draft_revision:number,result_revision:number,reported_hits?:number}}
type Flow = {phase:string,calculation:string,checks:string,handoff:string,next:string,inputOnly?:boolean,
  timing?:string,energy?:string,draftRevision?:number,previousRevision?:number,hitCount?:number,reportEnd?:number,
  overview?:string,facts?:string[],missing?:string[],observations?:string[]}
type Selection = {sessionId:string,mode:Exclude<Mode,'guided'>,guided?:boolean,version:number,task?:Task,
  supportedModes?:Mode[],flowVersion?:number,executionState?:string,flow?:Flow}
const selection=(s:Selection):Mode=>s.mode==='build' && s.guided?'guided':s.mode

const labels:Record<string,string>={
  intake:'接题',draft:'起草',run:'实算',review:'复核',deliver:'交付',
  active:'执行中',selected_idle:'等待委托',read_only:'仅做计划',paused:'已暂停',waiting_user:'等待用户',unverified:'未核实',
  current:'本稿已有实算',none:'尚未计算',running:'进行中',checking:'核查中',incomplete:'计算未完成',
  not_run:'尚未复核',identity_only:'仅核对同稿',partial:'部分完成',executed:'已读取检查记录',
  passed:'通过',skipped:'未执行',failed:'未通过',unproven:'证据不足',
  not_checked:'未执行',not_applicable:'不适用',waiting_for_user:'等待审核',returned:'已退回',
  applying:'待核对写入',expired:'已过期',abandoned:'保存结果未知',stale:'已过时',
  submitted:'已送审',pending:'等待审核',applied:'已保存',rejected:'已拒绝',dismissed:'已移除审核卡',
}
const title=(v?:string)=>v && Object.hasOwn(labels,v)?labels[v]:'未核实'
const pendingReview=(f:Flow)=>['submitted','pending','waiting_for_user'].includes(f.handoff)
function flowAdvice(f:Flow,state:string|undefined,inputOnly:boolean){
  if(state==='read_only')return '当前只做计划。想实际计算，请在主对话切回可执行模式。'
  if(f.handoff==='applied')return inputOnly?'输入草稿已保存到正式文档，不含计算报告。可从「方案审核」重新打开。':'方案已保存到正式文档。可从「方案审核」重新打开。如需独立文件，请另存副本。'
  if(f.handoff==='applying')return '正在核对保存结果，请先不要重复操作。可到「方案审核」查看。'
  if(f.handoff==='returned')return (inputOnly?'输入草稿':'这份方案')+'已退回。请在原对话发送「读取审核意见并继续修改」。'
  if(f.handoff==='abandoned')return '已停止恢复，保存结果仍未知。请先核对本机已有文档。'
  if(f.handoff==='unverified')return '还不能确定审核结果。请先刷新审核列表，核对这份方案的状态。'
  if(f.handoff==='expired')return '这张审核卡已过期。请在原对话发送「继续核对最新稿并重新送审」。'
  if(['stale','rejected','dismissed'].includes(f.handoff))return '这次送审已结束。如需继续，请助手核对最新稿再送审。'
  if(pendingReview(f))return inputOnly?'这次只送审输入草稿，不含计算结果。请核对输入和目标文档，再决定是否保存。':'方案已送审。请核对送审内容和目标文档，确认后按审核卡所示方式保存。'
  if(state==='waiting_user')return '助手在等你答复。请先看对话里的问题，资料或文件请求可到「方案审核」处理。'
  if(state==='unverified'||f.calculation==='unverified'||f.calculation==='unknown')
    return '当前稿和计算结果还没核实。请先让助手核对已有记录，再决定是否重算。'
  if(f.calculation==='none'&&f.previousRevision!=null&&f.draftRevision!=null&&f.previousRevision<f.draftRevision)
    return '上次算的是第 '+f.previousRevision+' 稿，第 '+f.draftRevision+' 稿尚未复算。'+(state==='active'?'':'想接着做，可在原对话发「继续」。')
  if(f.calculation==='stale')return '输入改过，旧结果不能说明本稿的伤害。需要按新稿重算。'
  if(f.calculation==='running')return state==='active'?'计算已提交，正在等待结果。':'还没收到最终结果。请让助手先查这次计算的进度，避免重复提交。'
  if(f.calculation==='checking')return '计算已返回，正在核对结果是否对应当前稿。'
  if(f.calculation==='incomplete'||f.calculation==='failed')return '这次计算没有完成。请查看助手的回复，需要时让助手修正后重算。'
  if(f.calculation==='current'&&state==='active')return '本稿已算完，助手还在处理这次委托。当前稿尚未送审。'
  if(f.calculation==='current')return '本稿已算完，尚未送审。想接着复核，可在原对话发「继续」。如需保存，请让助手送审。'
  if(f.phase==='intake'&&state==='selected_idle')return '可以这样问「帮我算这四人的两轮伤害，缺少配装先问我，核对后送审。」'
  if(state==='paused'||state==='selected_idle')return '主稿还没有计算结果。请先看助手的回复，补充必要的信息后发「继续」。'
  if(f.phase==='draft')return '还在准备输入。计算完成后，才能核对伤害和排轴。'
  return '展开进度查看当前稿和检查记录。'
}
export function FlowStatus({flow:f,state,withRequest}:{flow:Flow,state?:string,withRequest?:boolean}){
  // The v1 Host marks an input-only review in its public next-step text.
  // The same revision can have a calculation that is not part of the card.
  const inputOnly=f.inputOnly??f.next.startsWith('本次仅审核输入草稿。')
  const reviewed=!!f.handoff && f.handoff!=='not_requested'
  const execution=state==='paused' && f.calculation==='current'?'本轮已结束':title(state)
  const brief=[reviewed && ['selected_idle','paused','waiting_user'].includes(state??'')?null:execution,
    inputOnly?'输入草稿':title(f.phase),f.draftRevision!=null?'主稿第 '+f.draftRevision+' 稿':null,
    title(f.calculation),title(f.checks),f.handoff!=='not_requested'?title(f.handoff):null]
  return <>{!withRequest&&<div>{flowAdvice(f,state,inputOnly)}</div>}<details className="gs-assistant-progress" style={{maxHeight:166,overflowY:'auto'}}>
    <summary style={{cursor:'pointer'}}>主稿进度 · {brief.filter(Boolean).join(' · ')}</summary>
    <div>这里只显示主稿的进度。对照稿的试算结果可在对话中核对。</div>
    {((!reviewed && state==='active') || state==='read_only')&&<div>{f.next}</div>}
    {f.overview&&<div>{f.overview}</div>}
    {f.previousRevision!=null&&<div>上次算至第 {f.previousRevision} 稿</div>}
    {f.timing&&<div>动作预检{title(f.timing)} · 能量预检{title(f.energy)}</div>}
    {f.hitCount!=null&&<div>{f.hitCount} 条计伤{!f.overview&&f.reportEnd!=null?' · 截至 '+f.reportEnd+' 秒':''}</div>}
    {f.observations?.length?<div>检查记录包括{f.observations.join('、')}</div>:null}
    {f.facts?.map((fact,i)=><div key={i}>{fact}</div>)}
    {f.missing?.length?<div>仍待核实的项目包括{f.missing.join('、')}</div>:null}
  </details></>
}

function taskText(task:Task) {
  const check=task.check
  const stage=task.stage==='已应用'?'已保存':task.stage
  const revision=check?.draft_revision??task.draftRevision
  const parts=[task.document||'当前任务','需求第 '+task.revision+' 版']
  if(revision!=null)parts.push('主稿第 '+revision+' 稿')
  if(check?.relation==='changed')parts.push('未复算，上次为第 '+check.result_revision+' 稿')
  else if(check?.relation==='unknown')parts.push('计算已返回，归属待核对')
  else if(check?.relation==='matched'){
    parts.push('结果与本稿一致')
    if(check.reported_hits!=null)parts.push(check.reported_hits+' 条计伤')
    parts.push(stage==='已计算'?'待复核':stage)
  }else parts.push(stage==='已送审'?'已送审，等待确认':stage)
  return parts.join(' · ')
}

// Outside flow mode the Host only exposes a stage. Local input-only
// decisions carry a prefix that a later inbox read may omit.
function taskResume(stage?:string):ResumeReason|undefined {
  if(stage==='已退回'||stage==='输入草稿 · 已退回')return 'returned'
  if(stage==='审核卡已过期'||stage==='输入草稿 · 审核卡已过期')return 'expired'
}

function assistantNotice(reason:string) {
  if(reason==='assistant_busy')return '请在本轮结束后再切换拉表方式。'
  if(reason==='assistant_mode_changed')return '模式已在别处更改，请刷新后再选择。'
  if(reason==='confirmation_unavailable')return '请从本机 DSH 切换模式。'
  if(reason==='assistant_session_required'||reason==='session_unavailable')return '请先打开一个主对话，也可以在聊天中输入 /gs build 开始拉表。'
  return '暂时无法核对模式。可刷新重试，或在当前聊天中输入 /gs。'
}

export function AssistantControl({api,sessionId,running}:{api:any;sessionId:string;running:boolean}) {
  const {reviews,onReview,renderPrimary,renderResume}=React.useContext(reviewContext)
  const related=reviews?.filter(row=>row.session===sessionId)??[]
  const waiting=related.filter(row=>row.state==='pending'||row.state==='applying')
  // Signing off, returning, or expiring a draft does not start another model
  // turn. Ask the Host for the real state when this conversation's queue
  // changes. A badge alone cannot tell us which draft a decision belongs to.
  const reviewKey=JSON.stringify(waiting.map(row=>[row.ticket,row.state]).sort())
  const lastReview=useRef(reviewKey)
  const [selected,setSelected] = useState<Selection|null>(null)
  const [notice,setNotice] = useState('')
  const [busy,setBusy] = useState(false)
  const sequence = useRef(0),writing = useRef(false)
  const reading=useRef(false),trailing=useRef(false)
  const wasRunning = useRef(running)
  const panel = useRef<HTMLElement>(null)
  async function refresh(mode?:Mode,quiet=false) {
    if(writing.current || (mode && !selected)){
      if(!mode && !quiet)trailing.current=true
      return
    }
    if(!mode && reading.current) {
      if(!quiet)trailing.current=true
      return
    }
    const ticket = ++sequence.current
    writing.current = !!mode
    reading.current=!mode
    if(!quiet){setBusy(true);setNotice('')}
    const unavailable=(reason:string)=>{
      if(quiet)setNotice('上次状态已过期，等待刷新。')
      else {setSelected(null);setNotice(assistantNotice(reason))}
    }
    try {
      const reply = mode ? await api.switchAssistantMode(sessionId,mode,selected!.version)
        : await api.assistantStatus(sessionId)
      if(ticket!==sequence.current)return
      const value = reply?.value
      if(!reply?.ok || value?.available!==true || value.sessionId!==sessionId ||
        !Object.hasOwn(choices,value.mode) || !Number.isSafeInteger(value.version) || value.version<0 ||
        (value.mode==='flow' && (value.flowVersion!==1 || !value.supportedModes?.includes('flow') || !value.flow)) ||
        (mode && (selection(value)!==mode || value.version<selected!.version ||
          value.version===selected!.version && selection(selected!)!==mode))) {
        unavailable(value?.reason)
        return
      }
      setNotice('')
      setSelected(value)
    } catch {
      if(ticket===sequence.current)unavailable('')
    } finally {
      if(ticket===sequence.current){
        reading.current=writing.current=false
        setBusy(false)
        if(trailing.current){trailing.current=false;void refresh()}
      }
    }
  }
  useEffect(()=>{
    const win=panel.current?.ownerDocument.defaultView
    const read=()=>void refresh()
    read()
    win?.addEventListener('focus',read)
    return ()=>{sequence.current++;reading.current=writing.current=trailing.current=false;win?.removeEventListener('focus',read)}
  },[api,sessionId])
  useEffect(()=>{
    if(wasRunning.current && !running || lastReview.current!==reviewKey)void refresh()
    lastReview.current=reviewKey
    wasRunning.current=running
  },[running,reviewKey])
  const live=selected?.sessionId===sessionId ? selected : null
  const mode=live && selection(live)
  const delivery=live?.flow
  // File and data requests live outside the proposal index. Keep the route
  // available when the Host is explicitly waiting for an answer.
  const canReview=related.length>0 || (delivery ? live?.executionState==='waiting_user' ||
    pendingReview(delivery) || ['applying','applied','unverified'].includes(delivery.handoff) : !!live?.task)
  // Two documents in a chat can have the same revision and display title.
  // The inbox and assistant also refresh independently. On disagreement
  // offer the chat's list, never a direct link to a different submission.
  const revision=live?.task?.draftRevision??delivery?.draftRevision
  const reason=delivery?.handoff??taskResume(live?.task?.stage)
  const sameDocument=(row:ReviewRef)=>!live?.task||row.document===undefined||row.document===(live.task.document??null)
  const single=waiting.length===1?waiting[0]:undefined
  const ambiguous=!!single && (!sameDocument(single) ||
    (single.document===undefined && live?.task?.document!=null) ||
    revision!=null && revision!==single.revision ||
    delivery?.inputOnly!=null && single.draftOnly!=null && delivery.inputOnly!==single.draftOnly ||
    (delivery ? (single.state==='applying'?delivery.handoff!=='applying':!pendingReview(delivery)) : !!reason))
  const resume=!running&&!busy&&!notice&&!waiting.some(sameDocument)&&mode!=='review'&&mode!=='off'&&
    !['read_only','active','unverified'].includes(live?.executionState??'')&&
    (delivery?.draftRevision==null||revision===delivery.draftRevision)&&
    (reason==='returned'||reason==='expired')?reason:undefined
  const request=resume&&revision!=null&&renderResume?.(sessionId,revision,resume)
  useEffect(()=>{
    if(!running || mode!=='guided' && mode!=='flow')return
    const doc=panel.current?.ownerDocument
    const tick=()=>{if(doc?.visibilityState==='visible')void refresh(undefined,true)}
    const timer=setInterval(tick,2000)
    return ()=>clearInterval(timer)
  },[api,sessionId,mode,running])
  return <section className="gs-assistant-control" ref={panel} aria-label="本聊天的拉表助手" aria-busy={busy}
    style={{flex:'none',padding:'6px 10px',borderBottom:'1px solid var(--border,GrayText)',fontSize:13}}>
    <div className="gs-assistant-mode" style={{display:'flex',alignItems:'center',gap:6,flexWrap:'wrap'}}>
      <label>拉表助手 <select aria-label="本聊天的助手模式" value={mode??''} disabled={busy||!live}
        onChange={e=>void refresh(e.target.value as Mode)}>
        {!live&&<option value="">{busy?'正在读取…':'未连接'}</option>}
        {Object.entries(choices).map(([value,[name]])=>{
          if(value==='guided' && live?.guided===undefined || value==='flow' &&
            (live?.flowVersion!==1 || !live.supportedModes?.includes('flow')))return null
          const locked=running && mode!==value && (value==='guided'||value==='flow'||
            mode==='flow' && ['build','optimize'].includes(value))
          return <option key={value} value={value} disabled={locked}>{name}</option>
        })}
      </select></label>
      <button type="button" disabled={busy} onClick={()=>void refresh()} aria-label="刷新助手模式">刷新</button>
    </div>
    <div role="status" style={{marginTop:4,overflowWrap:'anywhere',lineHeight:1.45}}>
      {notice || (mode==='off' && live?.flowVersion===1 && live.supportedModes?.includes('flow')
        ?'第一次拉表可选「编排拉表」跟着进度做。选「自主拉表」则由助手安排步骤。'
        :mode && mode!=='flow' && choices[mode][1])}
      {!notice && mode==='flow' && live?.flow && <FlowStatus flow={live.flow} state={live.executionState} withRequest={!!request}/>}
      {!notice && mode!=='flow' && live?.task && <div>{taskText(live.task)}</div>}
    </div>
    {request}
    {!running && !busy && !notice && live?.task?.preview && live.task.draftRevision!=null &&
      renderPrimary?.(sessionId,live.task.draftRevision,live.task.preview,resume)}
    {onReview && canReview&&
      <button type="button" style={{marginTop:5,maxWidth:'100%',whiteSpace:'normal'}}
        onClick={()=>onReview(ambiguous?undefined:single?.ticket,sessionId)}>
        {ambiguous?'查看本对话的审核记录':waiting.length>1?'查看本对话待处理的 '+waiting.length+' 份方案':single?
          (single.state==='applying'?'核对保存结果':'查看待审方案')+' · 修订 '+single.revision:
          '查看本对话的审核记录'}
      </button>}
  </section>
}

// Use the official session context and composer, including pending questions,
// files and model selection. Do not create another conversation or sender.
export function Conversation(props:any){
  const session=props.useSession((s:any)=>s)
  const conversation=props.useConversation((s:any)=>s)
  const blank=props.useSessions((s:any)=>props.sessionId?s.byId[props.sessionId]?.blank:undefined)
  const active=session&&conversation&&(conversation.activeTargets.size>0||(!session.blank&&!session.awaitingFirstTurn)||session.running||session.promptAttempted)
  const hero=props.sessionId===undefined||(!active&&(session?.openState==='open'||blank===true))
  const phase=hero?'hero':!active&&session?.openState==='loading'?'settling':'active'
  const {workspace}=React.useContext(reviewContext)
  const [workspaceUnavailable,setWorkspaceUnavailable]=useState(false)
  // Older hosts handle the picker internally. Newer hosts provide the draft
  // adopter, which must run inside DSH's own navigation while both chats live.
  async function onWorkspaceSelected(id:string,adopt:(sessionId:string)=>void){
    const navigation=workspace?.()
    if(typeof navigation?.openWorkspace!=='function'){
      setWorkspaceUnavailable(true)
      throw Error('workspace_navigation_unavailable')
    }
    setWorkspaceUnavailable(false)
    return navigation.openWorkspace(id,adopt)
  }
  const api=React.useContext(assistantContext)
  const sessionId=session && !session.removed && !session.subagent && session.openState==='open' && session.sessionId===props.sessionId
    ? props.sessionId : undefined
  return <>
    {api && (sessionId ? <AssistantControl key={sessionId} api={api} sessionId={sessionId} running={!!session.running}/>
      : <p role="status" style={{padding:'6px 10px',fontSize:13}}>请在 DSH 打开主对话，或按 Ctrl+N 新建。选好对话后，在这里切换助手模式。也可以在聊天中输入 /gs build 开启自主拉表。</p>)}
    {hero&&workspaceUnavailable&&<p role="alert">暂时无法切换工作区。请在 DSH 主对话中选择工作区。</p>}
    {props.renderFactorySlot('conversation.content',{variant:'embedded',phase,hero,onWorkspaceSelected})}
  </>
}

class ConversationBoundary extends React.Component<{children:React.ReactNode},{failed:boolean}> {
  state={failed:false}
  static getDerivedStateFromError(){return {failed:true}}
  render(){return this.state.failed?<p role="alert">此版本无法嵌入对话。请从 DSH 会话列表继续，编辑器仍可使用。</p>:this.props.children}
}

export function Split({children,slots,open,onToggle,assistant,navigation,reviews,onReview,renderPrimary,renderResume,workspace}:ReviewNavigation & {
  children:React.ReactNode,slots:any,open:boolean,onToggle:()=>void,assistant?:any,navigation?:number}){
  const [width,setWidth]=useState(410),[notice,setNotice]=useState(''),[detached,setDetached]=useState(false)
  const holder=useRef<HTMLDivElement>(null),popup=useRef<Window|null>(null)
  const [surface]=useState(()=>document.createElement('div'))
  const [full,setFull]=useState(false)
  useLayoutEffect(()=>setFull(false),[navigation])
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
      <reviewContext.Provider value={{reviews,renderPrimary,renderResume,workspace,onReview:onReview&&((ticket,session)=>{
        onReview(ticket,session)
        if(detached)window.focus()
      })}}>
      <slots.SessionProvider empty={()=>slots.renderSlot('genshin.official.assistant',{})}>
      {slots.renderSlot('genshin.official.assistant',{})}
    </slots.SessionProvider></reviewContext.Provider></assistantContext.Provider></ConversationBoundary>,surface)}
  </div>
}
