import React,{useEffect,useState} from 'react'

type Item={ticket:string,state:'pending'|'applying'|'applied',draftOnly:boolean,revision:number}
export type ResumeDraft={revision:number,reason:'draft'|'expired'|'returned',token:string,canViewResult:boolean}
type Summary={available:boolean,sessionId:string,pendingCount:number,applyingCount:number,savedCount:number,items:Item[],resume?:ResumeDraft}
type Api={sessionReviews:(id:string)=>Promise<{ok:boolean,value?:Summary}>}
type OpenReviews=(sessionId:string,ticket?:string,resume?:ResumeDraft)=>void|boolean|Promise<void|boolean>
type Target={state:Item['state'],ticket?:string,label:string,revision?:number} |
  {state:'resume',resume:ResumeDraft,label:string}
export type ReviewListeners=Set<(session:string)=>void>
type Session={sessionId:string,blank:boolean,removed:boolean,subagent:unknown,openState:string,running:boolean}
type HeaderProps={sessionId:string,useSession:<T>(select:(session:Session)=>T)=>T}

// sessionReviews returns authoritative counts and a short sample. Never infer a
// single ticket from a truncated sample or use the latest global inbox entry.
function target(value:Summary):Target|null{
  if(!Array.isArray(value.items))return null
  const {pendingCount,applyingCount,savedCount,resume}=value
  if(![pendingCount,applyingCount,savedCount].every(n=>Number.isSafeInteger(n)&&n>=0))return null
  // A preview belongs to the current draft, independently of older saved
  // proposals. Never reuse the token as a ticket or infer a missing field.
  if(!pendingCount&&!applyingCount&&resume){
    const {revision,reason,token,canViewResult}=resume
    if(!Number.isSafeInteger(revision)||revision<1||typeof token!=='string'||!token.trim()||
       typeof canViewResult!=='boolean'||!['draft','expired','returned'].includes(reason))return null
    const prefix=reason==='expired'?'审核已过期 · ':reason==='returned'?'已退回 · ':''
    return {state:'resume',resume:{revision,reason,token,canViewResult},label:prefix+'查看第 '+revision+' 稿'}
  }
  const count=pendingCount+applyingCount||savedCount
  if(!count)return null
  const state=pendingCount?'pending':applyingCount?'applying':'applied'
  const items=value.items.filter(item=>item?.state===state)
  const card=count===1 && items.length===1 && typeof items[0].ticket==='string' && items[0].ticket.trim()
    ?items[0]:undefined
  const label=pendingCount&&applyingCount?'方案待处理':state==='pending'?(card?.draftOnly===true?'草稿待审':'方案待审'):
    state==='applying'?'核对写入':(card?.draftOnly===true?'已保存草稿':'已保存方案')
  const revision=card && Number.isSafeInteger(card.revision)?card.revision:undefined
  return {state,ticket:card?.ticket,label:count>1?label+' · '+count:label,revision}
}

function ReviewButton({api,sessionId,running,onOpen,changes}:{
  api:Api,sessionId:string,running:boolean,onOpen:OpenReviews,changes?:ReviewListeners
}){
  const [review,setReview]=useState<ReturnType<typeof target>>(null)
  const [failedTarget,setFailedTarget]=useState('')
  const [opening,setOpening]=useState(false)
  useEffect(()=>{
    // A new turn invalidates the idle preview even if the next two Host
    // reads are still in flight when that turn ends.
    if(running)setReview(old=>old?.state==='resume'?null:old)
    let disposed=false,reading=false,changed=false,timer:number|undefined
    const refresh=async()=>{
      window.clearTimeout(timer)
      if(disposed||reading||document.hidden)return
      reading=true
      try {
        const reply=await api.sessionReviews(sessionId)
        if(disposed||changed)return
        const value=reply?.value
        if(reply?.ok!==true || value?.available!==true || value.sessionId!==sessionId){
          setReview(null)
          return
        }
        const next=target(value)
        setReview(running && next?.state==='resume'?null:next)
        // No timer in idle conversations with no outstanding work. Turn
        // transitions, visibility and focus refresh the selected chat directly.
        if(!document.hidden && (running || next?.state==='pending' || next?.state==='applying'))
          timer=window.setTimeout(refresh,20000)
      } catch {
        if(!disposed)setReview(null)
      } finally {
        reading=false
        if(changed&&!disposed){changed=false;void refresh()}
      }
    }
    // A local decision invalidates only its source chat. Re-read the Host
    // summary even when an earlier request is still in flight.
    const invalidate=(session:string)=>{
      if(session!==sessionId)return
      if(reading)changed=true
      else void refresh()
    }
    changes?.add(invalidate)
    void refresh()
    window.addEventListener('focus',refresh)
    document.addEventListener('visibilitychange',refresh)
    return ()=>{
      disposed=true
      changes?.delete(invalidate)
      window.clearTimeout(timer)
      window.removeEventListener('focus',refresh)
      document.removeEventListener('visibilitychange',refresh)
    }
  },[api,sessionId,running,changes])

  if(!review || running && review.state==='resume')return null
  const key=review.state==='resume'?review.label+'/'+review.resume.token:review.state+'/'+(review.ticket??'')
  const failed=failedTarget===key
  async function open(selected:Target){
    if(opening)return
    setOpening(true)
    try {
      const opened=selected.state==='resume'?await onOpen(sessionId,undefined,selected.resume):await onOpen(sessionId,selected.ticket)
      setFailedTarget(opened===false?key:'')
    }
    catch { setFailedTarget(key) }
    finally { setOpening(false) }
  }
  const retry=review.state==='resume'?'重试查看主稿':'重试打开审核'
  const title=review.state==='resume'
    ?failed?'重试查看主稿，或从侧栏「原神拉表」打开原对话后刷新。':
      '原神拉表 · 当前对话主稿 · '+review.label+' · 可预览输入'+(review.resume.canViewResult?'和计算结果':'')+
      (review.resume.reason==='returned'?'，可准备修改请求':review.resume.reason==='expired'?'，可准备重新送审请求':'')
    :failed?'重试打开审核，或从侧栏「原神拉表」进入「方案审核」':
      '原神拉表 · 打开当前对话的方案审核 · '+review.label+(review.revision==null?'':' · 修订 '+review.revision)
  const brand='var(--dsw-alias-brand-primary,#4875bd)'
  return <button type="button" title={title} aria-label={title} disabled={opening}
    onClick={()=>void open(review)}
    style={{display:'inline-flex',alignItems:'center',gap:5,whiteSpace:'nowrap',height:26,
      borderRadius:7,padding:'0 8px',fontSize:12,fontWeight:550,cursor:'pointer',
      color:'var(--dsw-alias-label-primary,CanvasText)',
      border:'1px solid color-mix(in srgb,'+brand+' 32%,transparent)',
      background:review.state==='applied'?'transparent':'color-mix(in srgb,'+brand+' 12%,transparent)'}}>
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeLinecap="round" strokeWidth="1.4">
      <rect x="2.5" y="2" width="11" height="12" rx="2"/><path d="M5.5 6h5m-5 4h3"/>
    </svg>
    {failed?retry:review.label}
  </button>
}

// DSH owns this strict-session slot in its native conversation header. Its
// embedded conversation factory and blank sessions have no header utilities.
export function registerReviewBridge(slots:any,api:Api,onOpen:OpenReviews,changes?:ReviewListeners){
  const name='conversation.session.header.utilities'
  return slots.inject(name,()=>slots.register({name,id:'genshin-review',order:30},
    function ReviewBridge({sessionId,useSession}:HeaderProps){
      const state=useSession(s=>s && s.sessionId===sessionId && !s.removed && !s.subagent &&
        !s.blank && s.openState==='open' ? (s.running?'running':'idle') : null)
      return typeof sessionId==='string'&&sessionId.trim()&&state?<ReviewButton key={sessionId} sessionId={sessionId} running={state==='running'}
        api={api} onOpen={onOpen} changes={changes}/>:null
    }))
}
