import React,{useContext,useLayoutEffect,useRef,useState} from 'react'
import {canOpenSourceSession,isSourceSessionId} from './source-session.mjs'

type Reason='returned'|'expired'
type Props={session:string;revision?:number;reason:Reason;onSource?:(session:string)=>boolean}
type DraftInput={
  requestDraftInitialization:(binding:unknown,options:{prompt:string;whenDraftExists:'keep'})=>'applied'|'preserved'|'blocked'
}
export type ResumeServices={sourceServices?:any;draftInput?:DraftInput}
export const AssistantResumeContext=React.createContext<ResumeServices>({})

const missing='没能定位原对话。请在 DSH 会话列表核对工作区，已归档的对话需先恢复。'
function goBack(session:string,onSource:Props['onSource']){
  try{return onSource?.(session)===true}catch{return false}
}

// Use DSH's atomic keep policy. Never read the user's draft, replace its text,
// append to its attachments, or infer the destination from the active chat.
function prepare({sourceServices,draftInput}:ResumeServices,{session,onSource}:Props,prompt:string){
  if(!canOpenSourceSession(sourceServices,session))return missing
  const {sessions}=sourceServices
  let reference
  try{
    // Hold a non-visible source until the main view takes it over. The input
    // service imports any persisted draft synchronously for this binding.
    if(!sessions.binding(session)&&onSource){
      reference=sessions.retain(session,{source:'workspaceOperation'})
      void reference.ready.catch(()=>{})
    }
    const binding=sessions.binding(session)
    if(binding?.sessionId!==session || reference&&reference.binding!==binding ||
      !canOpenSourceSession(sourceServices,session))return missing
    const result=draftInput?.requestDraftInitialization(binding,{prompt,whenDraftExists:'keep'})
    if(result==='preserved')return '原对话有未发送的内容，已保留。可复制请求，回到输入框自行合并。'
    if(result!=='applied')return '暂时无法填入。请等当前操作结束再试，或复制请求。'
    if(onSource&&!goBack(session,onSource))return '已准备请求，但没能切回原对话。请手动打开并核对输入框。'
    return '请求已填入，尚未发送。请核对后自行发送。'
  }catch{return '暂时无法填入。请核对原对话，或复制请求。'}
  finally{reference?.release()}
}

export function AssistantResume(props:Props){
  const {session,reason,revision,onSource}=props
  if(!isSourceSessionId(session) || !['returned','expired'].includes(reason))return null
  return <Request key={JSON.stringify([session,revision,reason,!!onSource])} {...props}/>
}

function Request(props:Props){
  const {session,reason,revision,onSource}=props
  const services=useContext(AssistantResumeContext)
  const canFill=typeof services.draftInput?.requestDraftInitialization==='function' &&
    typeof services.sourceServices?.sessions?.binding==='function'
  const [notice,setNotice]=useState('')
  const [copying,setCopying]=useState(false)
  const alive=useRef(false)
  useLayoutEffect(()=>{alive.current=true;return ()=>{alive.current=false}},[])
  const version=revision!=null&&Number.isSafeInteger(revision)&&revision>0?'第 '+revision+' 稿':'这份方案'
  const prompt=reason==='returned'?version+'已退回，请读取审核意见并继续修改。':
    version+'的审核已过期，请继续核对最新稿并重新送审。'
  async function copy(button:HTMLButtonElement){
    setCopying(true)
    try{
      const clipboard=button.ownerDocument.defaultView?.navigator.clipboard
      if(!clipboard)throw Error()
      await clipboard.writeText(prompt)
      if(alive.current)setNotice('已复制。请在原对话粘贴，核对后自行发送。')
    }catch{
      if(alive.current)setNotice('无法自动复制。请选中上面的请求文字，手动复制到原对话。')
    }finally{if(alive.current)setCopying(false)}
  }
  return <span className="gs-assistant-resume" role="group" aria-label={version+(reason==='returned'?'修改请求':'重新送审请求')}>
    <span style={{userSelect:'all'}}>{prompt}</span>
    <span className="gs-review-buttons">
      {canFill&&<button type="button" className="gs-review-primary" disabled={copying} title={session}
        onClick={()=>setNotice(prepare(services,props,prompt))}>{onSource?'回原对话并填入':'填入'}{reason==='returned'?'修改请求':'送审请求'}</button>}
      <button type="button" disabled={copying} onClick={e=>void copy(e.currentTarget)}>{copying?'复制中…':'复制请求'}</button>
      {onSource&&<button type="button" title={session} disabled={copying}
        onClick={()=>{if(!goBack(session,onSource))setNotice(missing)}}>回到原对话</button>}
    </span>
    <span role="status">{notice||(canFill?'只填入原对话的空白输入框，核对后由你发送。':'复制后在原对话粘贴，核对后由你发送。')}</span>
  </span>
}
