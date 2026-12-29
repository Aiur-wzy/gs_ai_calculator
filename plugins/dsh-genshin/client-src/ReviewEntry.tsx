import React,{useState} from 'react'
import {sourceSession,type ReviewCard,type ReviewRef} from './review-list'
import {changeSummary,reviewGroups} from './review-guidance'

export type Target={kind:string;id:string;key:string;label:string;apply:(bytes:Uint8Array,review:ReviewRef)=>void}
export type OpenSource='input'|'result'|'document'
export type OpenIntent='open'|'save'|'axis'
export type ReviewAction='approve'|'return'|'dismiss'|'abandon'
type Props={
  onSource?:(session:string)=>boolean
  returnNotes:string; onNotes:(text:string)=>void
  card:ReviewCard; disabled:boolean; canViewResult:boolean|undefined; canOpenReport:boolean; targets:Target[]
  open:(source:OpenSource,intent:OpenIntent)=>void
  decide:(method:ReviewAction,choice?:string)=>void
}
const changes:Record<string,string>={create:'新建文档',replace:'更新已有文档',same:'内容相同'}
const numbers=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2})
const date=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})
function time(value?:number|string) {
  if(value==null)return ''
  const instant=new Date(value)
  return Number.isFinite(instant.getTime())?date.format(instant):''
}
export function shortSession(session:string) {
  if(!session)return '来源未记录'
  if(session.startsWith('document:'))return '文档 '+session.slice(9,17)
  return session.startsWith('session-')?'对话 '+session.slice(8,16):session
}

function Checks({card}:{card:ReviewCard}){
  const groups=reviewGroups(card)
  const labels={action:'要处理',check:'需核实',note:'普通说明'}
  return <>{(['action','check','note'] as const).map(priority=>{
    const items=groups[priority]
    if(!items.length)return null
    return <section key={priority} className="gs-review-checks" data-priority={priority} aria-label={labels[priority]}>
      <strong>{labels[priority]}</strong>
      <ul>{items.map((text,i)=><li key={i}>{text}</li>)}</ul>
    </section>
  })}</>
}

function Changes({card}:{card:ReviewCard}){
  const {changes,currentRevision,state}=card
  if(!changes)return null
  const saved=state==='applied'
  if(changes.kind==='same')return <p className="gs-review-sub">送审时已有相同内容。{saved?'已记录本次审核。':'确认后只记录本次审核。'}</p>
  if(changes.kind!=='replace')return null
  const {areas,rows,more}=changeSummary(changes)
  return <section className="gs-review-changes" aria-label="本稿变更">
    <strong>{saved?'保存时更新了已有文档':'这份提交会更新已有文档'}</strong>
    <p>{typeof currentRevision==='number'&&'送审前的文档版本为 '+currentRevision+'。'}
      {areas.length?'涉及'+areas.join('、')+'。':'请对照原文档核对完整方案。'}</p>
    {!!rows.length&&<>
      <p className="gs-review-sub">按文件中的顺序列出，左侧是原文档，右侧是本稿。</p>
      <ul>{rows.map((row,i)=><li key={i}>{row.label}　{row.before} → {row.after}</li>)}</ul>
    </>}
    {more&&<p className="gs-review-sub">变更未全部列出，请查看完整方案。原始位置见下方高级详情。</p>}
  </section>
}

function Details({card}:{card:ReviewCard}){
  const examples=card.changes?.examples
  return <details className="gs-review-detail"><summary>高级详情 · 原始字段与文档版本</summary>
    <dl>
      <dt>来源对话</dt><dd>{sourceSession(card)}</dd>
      {card.document&&<><dt>方案名称</dt><dd>{card.document}</dd></>}
      <dt>写入目标</dt><dd>{card.targetId}</dd>
      <dt>送审前版本标识</dt><dd>{card.currentVersion??(card.changes?.kind==='create'?'尚未创建':'未记录')}</dd>
      <dt>审核编号</dt><dd>{card.ticket}</dd>
      {!!card.changes?.fields?.length&&<><dt>变更字段</dt><dd>{card.changes.fields.join('、')}</dd></>}
    </dl>
    {!!examples?.length&&<>
      <p>以下按文件位置比较，列表从第 0 项开始。长文本会省略，对象显示项数。{card.changes?.more?'只列出前 32 处。':''}请打开完整方案核对。</p>
      <table><thead><tr><th>位置</th><th>原文档</th><th>本次提交</th></tr></thead><tbody>
        {examples.map((r,i)=><tr key={i}><td>{r.path}</td><td>{r.before}</td><td>{r.after}</td></tr>)}
      </tbody></table>
    </>}
  </details>
}

function Approval({card,targets,disabled,decide,canOpenReport,canViewResult,returnNotes:notes,onNotes}:Props){
  const [destination,setDestination]=useState('')
  const [editing,setEditing]=useState<'return'|'dismiss'|null>(notes?'return':null)
  function cancel(){
    if(editing==='return')onNotes('')
    setEditing(null)
  }
  const recovery=card.state==='applying'
  const missing=!!destination && !targets.some(t=>t.key===destination)
  const report=card.accepted&&canViewResult&&canOpenReport
  const verified=card.accepted||card.draftOnly
  if(!recovery&&card.state!=='pending')return <p role="status">审核状态有变化，请刷新后核对。</p>
  return <div className="gs-review-decision">
    {verified&&!recovery&&<>
      <p><strong>{card.draftOnly?'仅保存输入草稿':'保存正式方案'}</strong> · 确认后可在本机工作台的「已保存」中找回，不会改动你打开的原文件。</p>
    </>}
    {verified&&((!!targets.length||!!destination)?<div className="gs-review-destination">
      <label>保存后
        <select disabled={disabled} value={destination} onChange={e=>setDestination(e.target.value)}>
          <option value="">{report?'在新工作区打开计算报告':'打开输入副本'}</option>
          {missing&&<option disabled value={destination}>原工作区已变化，请重新选择</option>}
          {targets.map(t=><option key={t.key} value={t.key}>带回已分享的工作区 · {t.label}</option>)}
        </select>
      </label>
      {destination&&!missing&&<p>只替换仍与分享时一致的输入，保留上一份恢复点。原文件不变。</p>}
    </div>:<p className="gs-review-sub">{recovery?'核实已保存后，':'在系统确认窗口点「是」后，'}{report?'工作台会尝试打开计算报告。':'工作台会尝试打开已保存的输入副本。'}</p>)}
    {recovery&&<p className="gs-review-sub">放弃恢复会停止核对，无法撤销已经完成的写入。</p>}
    {editing&&!recovery?<form onSubmit={e=>{
      e.preventDefault()
      if(!disabled && (editing==='dismiss'||notes.trim()))decide(editing,notes.trim())
    }} onKeyDown={e=>{if(e.key==='Escape'&&!e.nativeEvent.isComposing&&!disabled)cancel()}}>
      {editing==='return'?<>
        <label>希望助手修改什么？
          <textarea autoFocus={!notes} disabled={disabled} value={notes} maxLength={2000} rows={3} required
            onChange={e=>onNotes(e.target.value)} placeholder="例如，请核对第二轮的能量是否够用，再重新计算。"/>
        </label>
        <p className="gs-review-sub">切换方案时，意见只暂存在本工作台，点「取消」会清除。退回后，请回到来源对话让助手读取意见并修改。{notes.length} / 2000</p>
      </>:<p>移除后，这份方案不会保存，助手也不会收到修改意见。</p>}
      <div className="gs-review-buttons">
        <button type="submit" className="gs-review-primary" disabled={disabled||(editing==='return'&&!notes.trim())}>{editing==='return'?'确认退回':'确认移除'}</button>
        <button type="button" disabled={disabled} onClick={cancel}>取消</button>
      </div>
    </form>:<div className="gs-review-buttons">
      <button className="gs-review-primary" disabled={disabled||missing||!verified} onClick={()=>decide('approve',destination)}>
        {recovery?'核对写入结果':card.draftOnly?'保存输入草稿…':'确认保存方案…'}
      </button>
      {recovery?<button disabled={disabled} onClick={()=>decide('abandon')}>放弃恢复</button>:<>
        <button disabled={disabled} onClick={()=>setEditing('return')}>退回并写修改意见</button>
        <button className="gs-review-quiet" disabled={disabled} onClick={()=>setEditing('dismiss')}>移除审核卡</button>
      </>}
    </div>}
  </div>
}

export function SourceLink({session,onSource}:{session:string,onSource?:Props['onSource']}){
  const [missing,setMissing]=useState(false)
  if(!onSource||!session||session.startsWith('document:'))return null
  return <span>
    <button type="button" title={session} onClick={()=>setMissing(!onSource(session))}>回到原对话</button>
    {missing&&<span role="status"> 没能定位来源。请在 DSH 会话列表核对原对话和工作区，已归档的对话需先恢复。</span>}
  </span>
}

export function ReviewEntry(props:Props){
  const {card,disabled,open,canViewResult,canOpenReport}=props
  const saved=card.state==='applied'
  const source=saved?'document':'input'
  const created=time(card.createdAt),expires=time(card.expiresAt)
  const title=card.title||card.document||(card.kind==='whiteboard'?'未命名白板':'未命名方案')
  const session=sourceSession(card)
  const total=card.summary?.total_damage,dps=card.summary?.dps
  return <article className="gs-review-card" aria-label={title+' · 第 '+card.revision+' 稿'} data-ticket={card.ticket}>
    <header>
      <div>
        <p className="gs-review-meta"><span title={session}>{shortSession(session)}</span>
          {created&&<span>{created} 送审</span>}
          <span>第 {card.revision} 稿</span>
          {!saved&&card.changes&&<span>{changes[card.changes.kind]}</span>}
        </p>
        <h4>{title}</h4>
        {card.document&&card.document!==title&&<p className="gs-review-sub">{card.document}</p>}
      </div>
      <div className="gs-review-tags">
        <span data-status={card.state}>{saved?'已保存':card.state==='applying'?'待核对写入':'待审核'}</span>
        <span>{card.draftOnly?'草稿 · 仅输入':card.accepted?'含计算结果':'计算待核实'}</span>
      </div>
    </header>
    {card.accepted&&<div className="gs-review-numbers">
      {typeof dps==='number'&&<span>队伍 DPS <strong>{numbers.format(dps)}</strong></span>}
      {typeof total==='number'&&<span>总伤害 <strong>{numbers.format(total)}</strong></span>}
    </div>}
    {card.accepted&&canViewResult===undefined?
      <p role="status" data-loading="true">正在连接计算组件，您可以先查看方案输入。</p>:
      card.accepted?<p>{!saved&&'请先核对计算假设和命中时点。'}{canViewResult?
        '「查看结果排轴」可切换动作、效果和伤害三轴。':'当前连接无法打开计算结果，仍可查看方案输入。'}</p>:
      card.draftOnly&&<p>这份草稿只有输入，没有计算报告或结果排轴。</p>}
    <div className="gs-review-buttons">
      {card.accepted&&canOpenReport&&<button disabled={disabled||!canViewResult} onClick={()=>open('result','open')}>打开计算报告</button>}
      {card.accepted&&<button disabled={disabled||!canViewResult} onClick={()=>open('result','axis')}>查看结果排轴</button>}
      <button disabled={disabled} onClick={()=>open(source,'open')}>{saved?'打开正式文档':'查看完整方案'}</button>
      <SourceLink session={session} onSource={props.onSource}/>
    </div>
    <Checks card={card}/>
    <Changes card={card}/>
    <Details card={card}/>
    <details className="gs-review-detail"><summary>另存到电脑</summary>
      <p>自行选择文件位置，保存独立副本。{!saved&&'另存不会通过审核。'}</p>
      <div className="gs-review-buttons">
        <button disabled={disabled} onClick={()=>open(source,'save')}>{saved?'另存当时的文档':'另存原生输入'}</button>
        {card.accepted&&<button disabled={disabled||!canViewResult} onClick={()=>open('result','save')}>保存完整计算包</button>}
      </div>
    </details>
    {card.state==='pending'&&expires&&<p className="gs-review-sub">请在 {expires} 前处理，过期后需请助手重新提交。</p>}
    {!saved&&<Approval {...props}/>}
  </article>
}
