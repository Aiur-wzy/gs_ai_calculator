import React from 'react'
import type {ReviewRef} from './review-list'
import type {ResumeDraft} from './ReviewBridge'

export type FocusReview={session?:string,ticket?:string,request:number,resume?:ResumeDraft}
export type Feedback={kind:'saved'|'info'|'error',text:string,ticket?:string,title?:string,accepted?:boolean,session?:string,revision?:number,opened?:SavedCopy}
export type ReviewSource=ReviewRef & {sha?:string}
export type SavedCopy='report'|'input'
export const savedLabel=(card:ReviewRef)=>card.accepted?'正式文档已保存。':'输入草稿已保存。'

const guideKey='genshin.workbench.start.v1'
export function firstVisit(){
  try{return !localStorage.getItem(guideKey) && !localStorage.getItem('genshin.editor.selected.v1')}
  catch{return true}
}
export function rememberGuide(){
  try{localStorage.setItem(guideKey,'seen')}catch{/* The guide is also dismissible without storage. */}
}

export function StartHere({onChat,onSample,onReview,onClose,onUpdate,historyOnly}:{
  onChat:()=>void,onSample:()=>void,onReview:()=>void,onClose:()=>void,onUpdate?:()=>void,historyOnly:boolean
}){
  return <section className="gs-intro" aria-label="使用指引" id="gs-start-here">
    <div className="gs-guide-title"><strong>第一次拉表，从哪里开始？</strong>
      <button type="button" onClick={onClose}>收起指引</button></div>
    {onUpdate&&<div className="gs-intro-action">
      {historyOnly?'当前可看历史结果。需要新计算时，请先连接可用的数据库。':'计算组件还没准备好。可以先看示例，或检查组件状态。'}
      <button type="button" onClick={onUpdate}>检查计算组件</button></div>}
    <ol>
      <li><strong>说说想算什么</strong>
        <p>打开主对话，选「编排拉表」。写上队员名字，再说「帮我算这四人的两轮伤害，缺少配装先问我，核对后送审。」</p>
        <button type="button" className="gs-begin" onClick={onChat}>打开对话选模式</button>
      </li>
      <li><strong>核对助手交来的方案</strong>
        <p>点对话顶部的待审提示，核对队伍和结果。只有输入的草稿不含报告。退回后，在原对话发送修改请求，助手才会继续。</p>
        <button type="button" onClick={onReview}>查找已送审的方案</button>
      </li>
      <li><strong>看结果、改方案</strong>
        <p>从「方案审核」的「已保存」找回方案。完整稿可以查看报告和排轴。要自己改时，先复制输入再重新计算。</p>
        <button type="button" onClick={onSample}>先看一份示例</button>
      </li>
    </ol>
  </section>
}

// A receipt describes one completed action. The separate breadcrumb can
// survive edits to a working copy without claiming the edits were saved.
export function Receipt({message,source,onReview,onDismiss,editor}:{
  message?:Feedback,source?:ReviewSource,onReview:(ticket:string,session?:string)=>void,onDismiss:()=>void,editor:boolean
}){
  if(!message&&!source)return null
  const match=source && (!message || message.ticket===source.ticket)?source:undefined
  const ticket=message?.ticket??match?.ticket
  const name=message?.title||match?.title
  const revision=match?.revision??message?.revision
  return <div className={'gs-receipt gs-receipt-'+(message?.kind??'origin')}>
    <div role={message?.kind==='error'?'alert':'status'}>
      {name&&<strong>{message?'':'来源 · '}{name}{revision!=null?' · 修订 '+revision:''}</strong>}
      {message?<span>{message.text}</span>:match&&<span>{match.state==='applied'
        ?(editor?'从已保存记录打开的副本。':'已保存记录的排轴。')
        :'从送审记录打开的副本。'}</span>}
      {message?.kind==='saved'&&ticket&&<span className="gs-saved-location">在本机「方案审核 → 已保存」可找回这份记录。{message.opened==='report'?'点「查看报告三轴」可核对每次命中。':message.opened==='input'?'可在副本里继续编辑并计算。':''}</span>}
    </div>
    {ticket&&<button type="button" onClick={()=>onReview(ticket,match?.session??message?.session)}>{match?'返回这份审核':'查看对应审核'}</button>}
    {message&&<button type="button" aria-label="关闭本次操作提示" onClick={onDismiss}>知道了</button>}
  </div>
}
