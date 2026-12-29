import React,{useEffect,useLayoutEffect,useRef,useState} from 'react'
import {FILE_LIMIT_BYTES} from './plan'
import {reviewFile,saveReviewFile} from './review-file'
import {workbenchMethod} from './host-compat.mjs'
import {readPlanFile} from '../host/plan-file.mjs'
import {ReviewEntry,shortSession,SourceLink,type Target,type OpenSource,type OpenIntent,type ReviewAction} from './ReviewEntry'
import {AssistantResume} from './AssistantResume'
import {isSourceSessionId} from './source-session.mjs'
import {matchesReview,readReviewPage,reviewIndex,reviewRef,sourceSession,
  type ReviewRef,type ReviewCard,type ReviewFilter,type ReviewPage} from './review-list'
import {savedLabel,type Feedback,type FocusReview,type SavedCopy} from './Journey'
import styles from './review-inbox.css?raw'

type Props={
  remote:any;nativeCopy?:boolean;targets?:Target[];canViewResult:boolean|undefined;canOpenReport:boolean
  focusReview?:FocusReview
  onSource?:(session:string)=>boolean
  onPending?:(count:number)=>void;onFeedback?:(receipt:Feedback)=>void;onIndex?:(rows:ReviewRef[])=>void
  onRequest?:(item:any,bytes?:Uint8Array)=>void
  onViewAxis:(doc:any,bytes:Uint8Array<ArrayBuffer>,card:ReviewRef)=>void
  onOpen:(doc:any,bytes:Uint8Array<ArrayBuffer>,card:ReviewRef,savedCopy?:SavedCopy)=>void
}
const reasons:Record<string,string>={
  confirmation_unavailable:'请从本机有审核权限的 DSH 窗口打开工作台。',
  confirmation_declined:'已取消确认，本次未提交。',
  stale_revision:'这份草稿已更新，请让助手重新提交最新一稿。',
  stale_review:'审核内容已变化，请让助手核对后重新提交。',
  calculation_not_accepted:'这次计算未通过，请让助手修正后重新计算。',
  ticket_expired:'审核卡已过期，请让助手重新提交。',
  ticket_unavailable:'这张审核卡已失效，请回到来源对话核对。',
  unknown_ticket:'未找到这张审核卡。请回到原对话核对最新的送审记录。',
  stale:'这张审核卡的内容已变化。请回到原对话核对最新稿。',
  returned:'这张审核卡已退回。请在原对话核对修改意见。',
  dismissed:'这张审核卡已经移除。需要保存时，请回到原对话重新送审。',
  abandoned:'已停止恢复，写入结果仍未核实。请先核对已有文档。',
  receipt_unknown:'还不能确认是否写入。请刷新后核对，避免重复保存。',
  pending_recovery:'上次已确认保存，请点「核对写入结果」继续核对。',
  target_changed:'正式文档已经变化，请让助手按当前版本重新提交。',
  ticket_changed:'审核状态已经变化，请查看刷新后的列表。',
  confirmation_in_progress:'这张卡已经打开了确认窗口。请先处理该窗口，无需再次点击保存。',
  feedback_required:'请填写 1 到 2000 字的修改意见。',
  decision_stale:'资料请求已失效，请核对最新请求。',
  request_changed:'文件请求已变化，请核对最新请求。'
}
function explanation(reason:unknown,fallback:string){
  return typeof reason==='string'&&Object.hasOwn(reasons,reason)?reasons[reason]:fallback
}
function errorText(error:unknown,fallback:string){
  return error instanceof Error && /[\u4e00-\u9fa5]/.test(error.message)?error.message:fallback
}
type Requests={items:any[],issue:string}
type Closed='returned'|'dismissed'|'abandoned'|'expired'
const cardKey=(card:ReviewCard)=>JSON.stringify([card.ticket,card.revision,card.session,sourceSession(card),
  card.kind,card.targetId,card.state])
async function otherRequests(load:()=>Promise<any>,name:string){
  try{
    const reply=await load()
    if(reply?.ok&&Array.isArray(reply.value?.items))return {items:reply.value.items,issue:''}
    return {items:[],issue:'当前连接无法列出'+name+'。'}
  }catch{return {items:[],issue:'暂时无法读取'+name+'。'}}
}

export function ReviewInbox({remote,nativeCopy=false,canViewResult,onOpen,onViewAxis,canOpenReport,onRequest,
    targets=[],onPending,focusReview,onFeedback,onIndex,onSource}:Props) {
  const api=remote.genshinPluginView
  const [actions,setActions]=useState<Requests>()
  const [questions,setQuestions]=useState<Requests>()
  const [page,setPage]=useState<ReviewPage>()
  // Undefined lets the current chat choose a tab. A user's explicit choice
  // takes priority over background refreshes and late request lists.
  const [saved,setSaved]=useState<boolean>()
  const [filter,setFilter]=useState<ReviewFilter>({})
  const [index,setIndex]=useState<ReviewRef[]>([])
  // Navigation remounts individual cards. Keep only unsent text here, never
  // a confirmation, workspace selection, or anything in persistent storage.
  const [drafts,setDrafts]=useState(()=>new Map<string,string>())
  function editNotes(key:string,text:string){
    setDrafts(old=>{
      if((old.get(key)??'')===text)return old
      const next=new Map(old)
      if(text)next.set(key,text)
      else next.delete(key)
      return next
    })
  }
  const [issue,setIssue]=useState('')
  const [message,setMessage]=useState<Feedback & {closed?:Closed}>()
  const [progress,setProgress]=useState('')
  const busy=!!progress
  const [loading,setLoading]=useState(true)
  const heading=useRef<HTMLHeadingElement>(null)
  const feedback=useRef<HTMLParagraphElement>(null)
  const operation=useRef(false)
  const unresolved=useRef<{card:ReviewCard,reported?:string}|null>(null)
  const seq=useRef(0)
  const refresh=useRef<()=>Promise<void>>(async()=>{})
  const activeFilter=useRef(filter)
  const currentTargets=useRef(targets)
  currentTargets.current=targets
  const count=(actions?.items.length??0)+(questions?.items.length??0)+(page?.pending.length??0)
  const emitted=useRef({count:-1,index:''})
  useEffect(()=>{
    if(page&&onPending&&emitted.current.count!==count){
      emitted.current.count=count
      onPending(count)
    }
  },[onPending,count,page])
  useEffect(()=>{
    const key=JSON.stringify(index)
    if(onIndex&&key!==emitted.current.index){
      emitted.current.index=key
      onIndex(index)
    }
  },[index,onIndex])

  function navigate(next:ReviewFilter,showSaved?:boolean,keepMessage=false) {
    seq.current++
    unresolved.current=null
    activeFilter.current=next
    setFilter(next)
    setSaved(showSaved)
    setPage(undefined)
    setActions(undefined)
    setQuestions(undefined)
    setLoading(true)
    setIssue('')
    if(!keepMessage)setMessage(undefined)
  }
  // The parent can re-render while a confirmation window is active. React
  // only to a new navigation request, never to an equivalent object identity.
  useLayoutEffect(()=>{
    if(!focusReview)return
    navigate({ticket:focusReview.ticket,session:focusReview.session})
    heading.current?.focus({preventScroll:true})
    heading.current?.scrollIntoView?.({block:'nearest'})
  },[focusReview?.request,focusReview?.ticket,focusReview?.session])

  useEffect(()=>{
    if(activeFilter.current!==filter)return
    let reading=false,previous:ReviewPage|undefined
    const read=async(automatic=false)=>{
      if(automatic&&(reading||operation.current))return
      reading=true
      const id=++seq.current
      const current=()=>id===seq.current
      if(!automatic)setLoading(true)
      void otherRequests(()=>api.decisions(),'资料确认请求').then(v=>{if(current())setQuestions(v)})
      void otherRequests(()=>api.actions(),'文件请求').then(v=>{if(current())setActions(v)})
      try{
        const next=await readReviewPage(api,filter,current,previous)
        if(!current()||!next)return
        previous=next
        // The Host returns all pending cards even on an exact-ticket lookup.
        // Do not drop drafts on navigation, loading, or a transient read error.
        setDrafts(old=>{
          if(!old.size)return old
          const live=new Set(next.pending.filter(c=>c.state==='pending'&&
            !(next.missing&&c.ticket===filter.ticket)).map(cardKey))
          return new Map([...old].filter(([key])=>live.has(key)))
        })
        setPage(next)
        setIssue('')
        setIndex(old=>reviewIndex(old,next))
        const waiting=unresolved.current
        if(waiting && !next.missing && filter.ticket===waiting.card.ticket){
          const original=waiting.card
          // A dropped response is not permission to retry a write. Use the same
          // exact-ticket read for initial recovery, refresh, and later settlement.
          const found=[...next.saved,...next.pending].find(c=>matchesReview(c,filter)&&
            c.session===original.session && c.revision===original.revision &&
            c.targetId===original.targetId && c.kind===original.kind)
          if(found?.state==='applied'){
            unresolved.current=null
            notify('saved',found.draftOnly?'已核实这份输入草稿已保存。点「打开正式文档」继续编辑。':
              '已核实这份方案已保存。可以在下方查看结果，无需再次提交。',found)
          }else if(found?.state==='applying'&&waiting.reported!==found.state){
            waiting.reported=found.state
            notify('info',reasons.pending_recovery,found)
          }else if(found?.state==='pending'&&waiting.reported!==found.state){
            waiting.reported=found.state
            notify('error','没有收到保存结果。原审核卡仍显示待审核，请先处理已打开的确认窗口，再刷新核对，避免重复保存。',found)
          }
        }
      }catch(error) {
        if(!current())return
        const reason=error instanceof Error?error.message:''
        if(reason==='confirmation_unavailable'){
          previous=undefined
          setPage({pending:[],saved:[],start:0,total:0,size:0})
          setDrafts(new Map())
          setIndex([])
        }
        setIssue(explanation(reason,'无法刷新审核列表，请检查插件连接后重试。'))
      }finally{if(current()){reading=false;setLoading(false)}}
    }
    refresh.current=read
    void read()
    const visible=()=>{if(document.visibilityState==='visible')void read(true)}
    const timer=window.setInterval(visible,10000)
    window.addEventListener('focus',visible)
    return ()=>{seq.current++;window.clearInterval(timer);window.removeEventListener('focus',visible)}
  },[api,filter])

  function notify(kind:Feedback['kind'],text:string,card?:ReviewCard,closed?:Closed) {
    if(closed&&card)editNotes(cardKey(card),'')
    const value:Feedback={kind,text,...(card?{ticket:card.ticket,title:card.title,accepted:card.accepted,
      session:sourceSession(card),revision:card.revision}:{})}
    if(activeFilter.current===filter){
      // Removing the last pending item must not appear to save it by
      // switching to an older version from this conversation.
      if(closed)setSaved(false)
      setMessage({...value,closed})
    }
    onFeedback?.(value)
  }
  useEffect(()=>{
    if(message&&!feedback.current?.closest('[hidden]'))feedback.current?.scrollIntoView?.({block:'nearest'})
  },[message])
  function notDone(reason:unknown,card?:ReviewCard){
    const info=reason==='confirmation_declined'||reason==='confirmation_in_progress'||reason==='pending_recovery'
    notify(info?'info':'error',explanation(reason,'没有确认操作结果，请刷新列表核对。'),card)
  }
  // A synchronous lock also covers double clicks before React commits the
  // disabled state. Do not replay any writes after a lost reply.
  async function run(work:()=>Promise<void>,reload:boolean,card?:ReviewCard){
    if(operation.current||activeFilter.current!==filter)return
    operation.current=true
    setProgress(reload?'正在处理本次选择…':'正在读取并核对文件…')
    setMessage(undefined)
    try {await work()}
    catch(error) {
      const text=errorText(error,reload?'未收到操作结果，请刷新核对。':'未能打开或导出，请检查原记录和所选文件。')
      notify(text.startsWith('已取消')?'info':'error',text,card)
    }finally{
      if(reload&&activeFilter.current===filter)await refresh.current()
      operation.current=false
      setProgress('')
    }
  }
  function fetchFile(card:ReviewCard,source:OpenSource){
    return reviewFile(offset=>source==='result'?workbenchMethod(api,'reviewResultChunk',card.ticket,offset):
      source==='document'?api.readDocument(card.ticket,offset):api.nativeChunk(card.ticket,offset),FILE_LIMIT_BYTES)
  }
  async function openFile(card:ReviewCard,source:OpenSource,intent:OpenIntent) {
    if(intent==='save'){
      const extension=source==='result'?'.calculated.json':card.kind==='whiteboard'?'.whiteboard.json':'.plan.json'
      const name=(card.title||'原神方案').replace(/[<>:"/\\|?*]/g,'_').slice(0,70)+extension
      const text=await saveReviewFile(name,()=>fetchFile(card,source),
        nativeCopy?{api,source,ticket:card.ticket}:undefined)
      notify(/^(无法|未能|未取得|原记录)/.test(text)?'error':'info',text,card)
      return
    }
    const bytes=await fetchFile(card,source)
    if(activeFilter.current!==filter)return
    const parsed=readPlanFile(bytes)
    if(intent==='axis')onViewAxis(parsed,bytes,reviewRef(card))
    else onOpen(parsed,bytes,reviewRef(card))
  }
  const matches=(card:ReviewCard)=>currentTargets.current.filter(t=>t.id===card.targetId&&t.kind===card.kind)
  async function afterSave(original:ReviewCard,destination?:string){
    const card={...original,state:'applied'}
    const report=!destination&&card.accepted&&canViewResult&&canOpenReport
    const text=savedLabel(card)
    let note='可在「已保存」中重新打开。'
    if(activeFilter.current===filter)try{
      setProgress(text+(report?'正在打开计算报告…':'正在读取已保存的输入…'))
      const bytes=await fetchFile(card,report?'result':'document')
      if(activeFilter.current===filter){
        if(destination){
          const target=matches(card).find(t=>t.key===destination)
          if(!target)throw Error('target_changed')
          target.apply(bytes,reviewRef(card))
          note='已请求带回输入。请在所选工作区核对结果。'
        }else{
          onOpen(readPlanFile(bytes),bytes,reviewRef(card),report?'report':'input')
          note=report?'已将计算报告交给工作台。':'已将输入副本交给工作台。'
        }
      }
    }catch{
      note=(destination?'未能带回原工作区。':report?'未能打开计算报告。':'未能打开输入副本。')+
        '请从「已保存」重新打开，无需再次提交。'
    }
    notify('saved',text+note,card)
    if(activeFilter.current===filter)navigate({ticket:card.ticket,session:sourceSession(card)},true,true)
  }
  async function decide(card:ReviewCard,method:ReviewAction,choice?:string){
    unresolved.current=null
    let reply
    try{
      reply=method==='return'?await api.returnForChanges(card.ticket,choice):await api[method](card.ticket)
    }catch(error){
      if(error instanceof Error && ('dialogNotice' in error || error.message.startsWith('已取消')))throw error
    }
    const r=reply?.ok&&reply.value
    const missing=!r||r.reason==='receipt_unknown'||r.reason==='operation_unconfirmed'
    if(method==='approve'&&(missing||r.reason==='pending_recovery'||(r.applied!==true&&!r.reason))){
      if(activeFilter.current!==filter)return
      const recovery=r?.reason==='pending_recovery'
      if(recovery)notify('info',reasons.pending_recovery,card)
      else notify('error','没有收到保存结果。请核对这份方案的状态，先别重复提交。',card)
      navigate({ticket:card.ticket,session:sourceSession(card)},false,true)
      unresolved.current={card,reported:recovery?'applying':undefined}
      return
    }
    if(missing){
      notify('error',method==='return'?'还不能确认是否已退回。请先刷新审核列表，并在原对话核对修改意见。':
        method==='dismiss'?'还不能确认是否已移除，请刷新审核列表核对。':
        '还不能确认是否已停止恢复，请先核对已有文档。',card)
    }else if((method==='approve'&&r.applied===true)||(method==='abandon'&&r.state==='applied')){
      await afterSave(card,choice)
    }else if(method==='return'&&r?.returned===true)
      notify('info','已退回并记录修改意见。'+(isSourceSessionId(sourceSession(card))?'':'请在原对话发送「读取审核意见并继续修改」。'),card,'returned')
    else if(method==='dismiss'&&r?.dismissed===true)notify('info','审核卡已移除，本次没有保存文档。',card,'dismissed')
    else if(method==='abandon'&&r?.state==='abandoned')notify('error',reasons.abandoned,card,'abandoned')
    else if(r?.reason==='ticket_expired')notify('error',reasons.ticket_expired,card,'expired')
    else if(r?.reason==='confirmation_declined'&&(method==='approve'||method==='abandon'))notify('info',method==='abandon'?
      '已取消放弃恢复。写入结果还未核实，可点「核对写入结果」继续。':
      '已取消确认。本次没有保存，仍可核对这份方案或退回修改。',card)
    else notDone(r?.reason,card)
  }
  async function handle(item:any,step:string){
    const call=(action:string,offset=0)=>api.handleAction(item.ticket,action,offset)
    if(step==='open'){
      if(!onRequest)throw Error('请先连接支持编辑的工作进程。')
      const bytes=item.action==='open_document'?undefined:await reviewFile(offset=>call('read',offset),192*1024*1024)
      if(activeFilter.current!==filter)return
      onRequest(item,bytes)
      notify('info','已交给独立工作区。打开成功后才会通知助手。')
    }else{
      const reply=await call(step)
      const result=reply?.ok&&reply.value
      const labels:Record<string,string>={saved:'文件已写入并核对。',cancelled:'已取消选择。',declined:'已拒绝。',stale:'候选版本已变化，请重新提交。',unknown:'尚未核实，请检查原位置。',abandoned_unknown:'已停止核对，写入结果仍未知。'}
      if(Object.hasOwn(labels,result?.state))
        notify(['saved','cancelled','declined'].includes(result.state)?'info':'error',labels[result.state])
      else notDone(result?.reason)
    }
  }
  async function answer(ticket:string,value:string){
    const reply=await api.answerDecision(ticket,value)
    if(reply?.ok&&reply.value?.answer===value)notify('info','已记录。请回到来源对话，让助手重新读取资料决定和当前修订后继续。')
    else notDone(reply?.value?.reason)
  }

  const exact=filter.ticket!==undefined
  const match=(card:ReviewCard)=>!page?.missing&&matchesReview(card,filter)
  const pending=(page?.pending??[]).filter(match)
  const history=(page?.saved??[]).filter(match)
  const auxiliary=(item:any)=>!exact&&(filter.session===undefined||sourceSession(item)===filter.session)
  const files=actions?.items.filter(auxiliary)??[], decisions=questions?.items.filter(auxiliary)??[]
  const pendingCount=pending.length+files.length+decisions.length
  const savedCount=filter.session!==undefined?history.length:page?.total??0
  const waitingForRequests=!actions||!questions
  const requestsUnknown=waitingForRequests||!!actions.issue||!!questions.issue
  const showSaved=exact?!!history.length:saved??(filter.session!==undefined&&!requestsUnknown&&
    !pendingCount&&savedCount>0)
  const sessions=new Map<string,string>()
  for(const row of [...index,...(actions?.items??[]),...(questions?.items??[])]){
    const id=sourceSession(row)
    if(id&&!sessions.has(id))sessions.set(id,row.title||row.label||'')
  }
  if(filter.session&&!sessions.has(filter.session))sessions.set(filter.session,'')
  const disabled=busy||loading
  const noMatch=exact&&!pending.length&&!history.length
  const cards=showSaved?history:pending
  return <section className="gs-review" aria-label="方案审核">
    <style>{styles}</style>
    <div className="gs-review-top">
      <h3 ref={heading} tabIndex={-1}>{exact?'本次送审的方案':'方案审核'}</h3>
      <button disabled={disabled} onClick={()=>void refresh.current()}>刷新审核列表</button>
    </div>
    {exact?<div className="gs-review-buttons">
      <button disabled={busy} onClick={()=>navigate({},showSaved)}>查看全部方案</button>
      {filter.session&&<button disabled={busy} onClick={()=>navigate({session:filter.session})}>查看此对话的方案</button>}
    </div>:<div className="gs-review-controls">
      <div role="group" aria-label="审核状态">
        <button aria-pressed={!showSaved} disabled={busy} onClick={()=>setSaved(false)}>待处理 <span>{pendingCount}</span></button>
        <button aria-pressed={showSaved} disabled={busy} onClick={()=>setSaved(true)}>已保存 <span>{savedCount}</span></button>
      </div>
      <label>来源对话
        <select value={filter.session??''} disabled={busy} onChange={e=>navigate({session:e.target.value||undefined},saved)}>
          <option value="">全部对话</option>
          {[...sessions].map(([id,title])=><option key={id} value={id} title={id}>
            {shortSession(id)}{title?' · '+title:''}
          </option>)}
        </select>
      </label>
    </div>}
    {loading?<p role="status">正在读取审核列表…</p>:progress&&!message&&<p role="status">{progress}</p>}
    {issue&&<p role="alert">{issue}</p>}
    {message&&<p className="gs-review-notice" ref={feedback} role={message.kind==='error'?'alert':'status'} data-outcome={message.kind}>
      {message.session&&<span title={message.session}>{shortSession(message.session)} · 第 {message.revision} 稿　</span>}
      {message.title&&<strong>{message.title}　</strong>}{message.text}
      {message.closed&&message.session&&(message.closed==='returned'||message.closed==='expired'?
        <AssistantResume key={message.ticket} session={message.session} onSource={onSource}
          reason={message.closed} revision={message.revision}/>:
        <SourceLink key={message.ticket} session={message.session} onSource={onSource}/>)}
    </p>}
    {page&&!issue&&<>
      {page.incomplete&&<p role="alert">未能读完已保存的历史记录。请刷新列表再查。</p>}
      {noMatch&&!message?.closed?<p className="gs-review-empty" role="status">没有找到指定方案。请在来源对话核对这张审核卡是否已过期、退回或移除。
        {filter.session&&<SourceLink key={filter.session} session={filter.session} onSource={onSource}/>}</p>:
        !exact&&!showSaved&&!pendingCount&&requestsUnknown?
          (waitingForRequests?<p role="status">正在核对文件和资料请求…</p>:null):
        !exact&&message?.closed&&!showSaved&&!pendingCount?null:
        !exact&&filter.session!==undefined&&!pendingCount&&!savedCount?
          <p className="gs-review-empty" role="status">没有找到这个对话的方案。请回到原对话核对送审状态。</p>:
        !exact&&showSaved?<p className="gs-review-sub">
          {savedCount?'这里保留你确认时的版本。打开正式文档可继续编辑输入，计算结果可单独查看。':'还没有已保存的方案。请在「待处理」核对方案并确认保存。'}
        </p>:!exact&&!pendingCount?<p className="gs-review-empty">暂无待处理的请求。助手提交的方案会显示在这里。</p>:null}
    </>}
    {page&&!showSaved&&!exact&&<>
      {actions?.issue&&<p>{actions.issue}</p>}
      {!!files.length&&<section aria-label="文件和页面操作"><h4>文件和页面操作</h4>
        <p>保存时请选新文件名。这里导出副本，正式写入请在方案卡中审核。打开本机文件不会把内容发给助手。</p>
        {files.map(item=><article className="gs-review-card" key={item.ticket}><h4>{item.label}</h4>
          <p title={sourceSession(item)}>{shortSession(sourceSession(item))}　{item.document}　{item.run_id||item.revision&&('修订 '+item.revision)}
            <SourceLink session={sourceSession(item)} onSource={onSource}/></p>
          {item.state==='waiting_for_user'?<div className="gs-review-buttons">
            <button disabled={disabled||(!item.save&&!onRequest)} onClick={()=>void run(()=>handle(item,item.save?'publish':'open'),true)}>{item.save?'选择保存位置':'在新工作区打开'}</button>
            <button disabled={disabled} onClick={()=>void run(()=>handle(item,'declined'),true)}>拒绝</button></div>:<>
            <p>还没有确定的保存结果。请先核对，避免重复写入。</p>
            <button disabled={disabled} onClick={()=>void run(()=>handle(item,'recover'),true)}>核对原位置</button>
            {item.state==='unknown'&&<button disabled={disabled} onClick={()=>void run(()=>handle(item,'abandon'),true)}>停止核对</button>}</>}
        </article>)}
      </section>}
      {questions?.issue&&<p>{questions.issue}</p>}
      {!!decisions.length&&<section aria-label="先确认资料"><h4>先确认资料</h4><p>只影响本次任务如何使用资料。正式写入方案、保存到文件和更新组件仍需分别操作。</p>
        {decisions.map(q=><article className="gs-review-card" key={q.ticket}>
          <h4>{q.kind==='publication'?'使用尚待核实的资料':'仅对当前方案修正数值'}</h4>
          <p title={sourceSession(q)}>{shortSession(sourceSession(q))}　{q.document} · {q.scope||('修订 '+q.revision)}
            <SourceLink session={sourceSession(q)} onSource={onSource}/></p>
          <p style={{whiteSpace:'pre-wrap'}}>{q.text}</p>
          <div className="gs-review-buttons">
            <button disabled={disabled} onClick={()=>void run(()=>answer(q.ticket,'approved'),true)}>同意这项资料使用</button>
            <button disabled={disabled} onClick={()=>void run(()=>answer(q.ticket,'declined'),true)}>不同意</button>
          </div>
        </article>)}
      </section>}
    </>}
    {showSaved&&page&&filter.session===undefined&&!exact&&page.size>0&&page.total>page.size&&
      <nav aria-label="已保存文档翻页">
        <button disabled={disabled||!page.start} onClick={()=>navigate({offset:Math.max(0,page.start-page.size)},true)}>上一页</button>
        <span>第 {page.start+1} 至 {page.start+history.length} 份</span>
        <button disabled={disabled||page.start+history.length>=page.total} onClick={()=>navigate({offset:page.start+page.size},true)}>下一页</button>
      </nav>}
    {cards.map(card=>{
      const key=cardKey(card)
      return <ReviewEntry key={key} card={card} targets={matches(card)} onSource={onSource}
        returnNotes={drafts.get(key)??''} onNotes={text=>editNotes(key,text)}
        disabled={disabled||!!issue} canViewResult={canViewResult} canOpenReport={canOpenReport}
        open={(source,intent)=>void run(()=>openFile(card,source,intent),false,card)}
        decide={(method,choice)=>void run(()=>decide(card,method,choice),true,card)}/>
    })}
  </section>
}
