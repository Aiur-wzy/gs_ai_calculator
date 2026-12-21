import React,{useEffect,useRef,useState} from 'react'
import {FILE_LIMIT_BYTES} from './plan'
import {reviewFile,saveReviewFile} from './review-file'
import {workbenchMethod} from './host-compat.mjs'
import {readPlanFile} from '../host/plan-file.mjs'

type Card = {ticket:string;session:string;title:string;kind:string;revision:number;state:string;
  expiresAt:string|number;summary?:{total_damage?:number;dps?:number};targetId:string;reviewFocus?:string[];
  currentVersion:string|null;accepted:boolean;draftOnly?:boolean;changes:{kind:string;fields:string[];examples?:{path:string;before:string;after:string}[];more?:boolean}}
const changes:Record<string,string>={create:'新建文档',replace:'更新已有文档',same:'内容相同'}
const numbers=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2})
const reasons:Record<string,string> = {
  confirmation_unavailable:'请在本机有审核权限的 DSH 连接中打开此工作台。',
  confirmation_declined:'已取消本次确认。',
  stale_revision:'草稿或目标文档已经变化，请让 Agent 提交新版审核卡。',
  ticket_expired:'审核卡已过期，请让 Agent 重新提交。',
  receipt_unknown:'写入结果有待核对，请刷新后查看。',
  pending_recovery:'上次已确认保存，请点击「核对写入结果」继续核对这次写入。',
  target_changed:'正式文档已经变化，请让 Agent 按当前版本重新提交。',
  ticket_changed:'这张审核卡的状态已经变化，请查看刷新后的列表。',
  confirmation_in_progress:'这张卡已经打开了确认窗口。',
}
const receiptText=(reason:unknown,fallback:string)=>typeof reason==='string'?(reasons[reason]||fallback+'（'+reason+'）'):fallback

type Target={kind:string,id:string,key:string,label:string,apply:(bytes:Uint8Array)=>void}
export function ReviewInbox({remote,nativeCopy=false,canViewResult,onOpen,onViewAxis,canOpenReport,onRequest,targets=[],onPending}:{onPending?:(count:number)=>void;remote:any;nativeCopy?:boolean;targets?:Target[];onRequest?:(item:any,bytes?:Uint8Array)=>void;canViewResult:boolean;canOpenReport:boolean;onViewAxis:(doc:any,bytes:Uint8Array<ArrayBuffer>)=>void;onOpen:(doc:any,bytes?:Uint8Array<ArrayBuffer>)=>void}) {
  const [destinations,setDestinations]=useState<Record<string,string>>({})
  const matches=(card:Card)=>targets.filter(t=>t.id===card.targetId&&t.kind===card.kind)
  const [actions,setActions]=useState<any[]>([])
  const [actionError,setActionError]=useState('')
  const [questions,setQuestions]=useState<any[]>([])
  const [questionError,setQuestionError]=useState('')
  const [cards,setCards]=useState<Card[]>([])
  const [saved,setSaved]=useState<Card[]>([])
  const offset=useRef(0)
  const [page,setPage]=useState({start:0,total:0,size:0})
  const [message,setMessage]=useState('')
  const [busy,setBusy]=useState(false)
  const [loaded,setLoaded]=useState(false)
  const [listIssue,setListIssue]=useState('')
  useEffect(()=>{onPending?.(actions.length+questions.length+cards.length)},[onPending,actions,questions,cards])
  const request=useRef(0)
  async function read() {
    const seq=++request.current
    try {
      void Promise.resolve().then(()=>remote.genshinPluginView.decisions()).then(reply=>{
        if(request.current!==seq)return
        setQuestions(reply?.value?.items||[])
        setQuestionError(reply?.value?.items?'':'当前组件未提供资料确认列表，仍可审核方案。')
      }).catch(()=>{if(request.current===seq){setQuestions([]);setQuestionError('暂时无法读取资料确认列表。')}})
      void Promise.resolve().then(()=>remote.genshinPluginView.actions()).then(reply=>{
        if(request.current!==seq)return
        setActions(reply?.value?.items||[])
        setActionError(reply?.value?.items?'':'当前组件未提供文件请求列表。')
      }).catch(()=>{if(request.current===seq){setActions([]);setActionError('暂时无法读取文件请求。')}})
      const api=remote.genshinPluginView
      const reply=await (offset.current ? api.inboxPage(offset.current) : api.inbox())
      if(request.current!==seq)return
      if(!reply?.ok || !reply.value.available) {
        setCards([]);setSaved([]);setListIssue(receiptText(reply?.value?.reason,'无法读取本机审核列表。'));return
      }
      setCards(reply.value.items ?? [])
      const {savedOffset=0,savedCount=0,savedPageSize=0}=reply.value
      setPage({start:savedOffset,total:savedCount,size:savedPageSize})
      setSaved(reply.value.saved ?? [])
      setListIssue('')
    } catch {if(request.current===seq){setListIssue('无法刷新审核列表，请检查插件连接。')}}
    finally {if(request.current===seq)setLoaded(true)}
  }
  useEffect(()=>{
    void read()
    const refreshVisible=()=>{if(document.visibilityState==='visible')void read()}
    const timer=window.setInterval(refreshVisible,10000)
    window.addEventListener('focus',refreshVisible)
    return ()=>{request.current++;window.clearInterval(timer);window.removeEventListener('focus',refreshVisible)}
  },[remote])
  async function resolve(card:Card,abandon:boolean){
    const text=abandon?'':prompt('请写下希望修改的内容。退回后，在原对话中让助手读取审核状态并继续。')
    if(!abandon&&!text?.trim())return
    setBusy(true)
    try{
      const api=remote.genshinPluginView
      const reply=abandon?await api.abandon(card.ticket):await api.returnForChanges(card.ticket,text)
      const r=reply.value
      setMessage(r?.returned?'已退回。请回到原对话发送“读取审核意见并继续修改”。':
        r?.state==='abandoned'?'已停止重试，原写入结果仍未知。请检查文档。':
        r?.state==='applied'?'已核实文档写入成功。可从下方列表打开。':receiptText(r?.reason,'未完成，请刷新核对。'))
      await read()
    }catch{setMessage('没有收到处理结果，请刷新核对。')}finally{setBusy(false)}
  }
  async function decide(card:Card,method:'approve'|'dismiss') {
    if(busy)return
    setBusy(true)
    try {
      const reply=await remote.genshinPluginView[method](card.ticket)
      const result=reply?.value
      if(method==='approve' && result?.applied) {
        setMessage('已写入正式文档，正在核对可打开的输入。')
        await openFile(card,'document','apply')
      }
      else if(method==='dismiss' && result?.dismissed) setMessage('审核卡已移除。')
      else setMessage(receiptText(result?.reason,'本次操作未完成。'))
      if (result?.applied) offset.current=0
      await read()
    } catch(e){setMessage(e instanceof Error?e.message:'未取得操作结果，请刷新核对。')}
    finally{setBusy(false)}
  }
  function resultButtons(card:Card) {
    const disabled=busy||!card.accepted||!canViewResult
    return <>
      <button disabled={disabled} onClick={()=>void openFile(card,'result','axis')}>查看结果排轴</button>
      {canOpenReport&&<button disabled={disabled} onClick={()=>void openFile(card,'result','open')}>打开计算报告</button>}
    </>
  }

  async function openFile(card:Card,source:'input'|'result'|'document',intent:'open'|'save'|'axis'|'apply') {
    const afterApproval=intent==='apply'
    if(busy&&!afterApproval)return
    setBusy(true)
    const method={input:'nativeChunk',result:'reviewResultChunk',document:'readDocument'}[source]
    const fetch=()=>reviewFile(offset=>source==='result' ? workbenchMethod(remote.genshinPluginView,method,card.ticket,offset)
      :remote.genshinPluginView[method](card.ticket,offset),FILE_LIMIT_BYTES)
    try{
      if(intent==='save'){
        const extension=source==='result'?'.calculated.json':card.kind==='whiteboard'?'.whiteboard.json':'.plan.json'
        const suggested=(card.title || '原神方案').replace(/[<>:"/\\|?*]/g,'_').slice(0,70)+extension
        setMessage(await saveReviewFile(suggested,fetch,nativeCopy?{api:remote.genshinPluginView,source,ticket:card.ticket}:undefined))
      }else{
        const bytes=await fetch()
        const parsed=readPlanFile(bytes)
        if(intent==='axis'){
          onViewAxis(parsed,bytes)
          setMessage('已打开这次计算的排轴。要查看完整报告，请点「打开计算报告」。')
          return
        }
        const target=afterApproval&&matches(card).find(t=>t.key===destinations[card.ticket])
        if(target){
          target.apply(bytes)
          setMessage('正式文档已写入。请在所选工作区查看带回结果。若原输入已改变，可在下方另开副本。')
          return
        }
        onOpen(parsed,bytes)
        setMessage(afterApproval?'已写入正式文档。打开副本后请在编辑器查看，仍可从下方已应用列表重开。':'已将文件交给工作台。请在对应页面查看。')
      }
    }catch(e){if(afterApproval)setMessage('正式文档已写入，但打开副本失败。请从下方已应用列表重新打开。')
      else setMessage(e instanceof Error?e.message:'操作未完成，请检查原记录和所选文件。')}
    finally{setBusy(false)}
  }
  async function handle(item:any,step:string){
    if(busy)return
    setBusy(true)
    const call=(action:string,offset=0)=>remote.genshinPluginView.handleAction(item.ticket,action,offset)
    try{
      if(step==='open'){
        if(!onRequest)throw Error('请先连接支持编辑的工作进程。')
        const bytes=item.action==='open_document'?undefined:await reviewFile(offset=>call('read',offset),192*1024*1024)
        onRequest(item,bytes)
        setMessage('已交给独立工作区。打开成功后才会通知助手。')
      }else{
        const reply=await call(step)
        const labels:Record<string,string>={saved:'文件已写入并核对。',cancelled:'已取消选择。',declined:'已拒绝。',stale:'候选版本已变化，请重新提交。',unknown:'尚未核实，请检查原位置。',abandoned_unknown:'已停止核对，写入结果仍未知。'}
        setMessage(labels[reply?.value?.state]||receiptText(reply?.value?.reason,'请另选新文件名，或刷新核对实际状态。'))
      }
      await read()
    }catch(e){setMessage(e instanceof Error?e.message:'未收到结果，请刷新核对。')}finally{setBusy(false)}
  }
  async function answer(ticket:string,value:string){
    if(busy)return
    setBusy(true)
    try{
      const reply=await remote.genshinPluginView.answerDecision(ticket,value)
      setMessage(reply?.value?.answer===value?'已记录。请回到原对话，让助手重新读取资料决定和当前修订后继续。':
        receiptText(reply?.value?.reason,'暂未确认，请刷新核对。'))
      await read()
    }catch{setMessage('未收到答复记录，请刷新后让助手核对。')}finally{setBusy(false)}
  }
  return <section aria-label="方案审核">
    {actionError&&<p>{actionError}</p>}
    {!!actions.length&&<><h3>文件和页面操作</h3>
      <p>保存时请选新文件名。这里导出副本，正式写入请在方案卡中审核。打开本机文件不会把内容发给助手。</p>
      {actions.map(item=><article key={item.ticket}><h4>{item.label}</h4>
        <p>来源对话　{item.session}　{item.run_id||item.revision&&('修订 '+item.revision)}</p>
        {item.state==='waiting_for_user'?<>
          <button disabled={busy||(!item.save&&!onRequest)} onClick={()=>void handle(item,item.save?'publish':'open')}>{item.save?'选择保存位置':'在新工作区打开'}</button>
          <button disabled={busy} onClick={()=>void handle(item,'declined')}>拒绝</button></>:<>
          <p>还没有确定的保存结果。请先核对，避免重复写入。</p>
          <button disabled={busy} onClick={()=>void handle(item,'recover')}>核对原位置</button>
          {item.state==='unknown'&&<button disabled={busy} onClick={()=>void handle(item,'abandon')}>停止核对</button>}</>}
      </article>)}</>}
    {questionError&&<p>{questionError}</p>}
    {!!questions.length&&<><h3>先确认资料</h3><p>只影响本次任务如何使用资料。正式写入方案、保存到文件和更新组件仍需分别操作。</p>
      {questions.map(q=><article key={q.ticket}>
        <h4>{q.kind==='publication'?'使用尚待核实的资料':'仅对当前方案修正数值'}</h4>
        <p>来源对话　{q.session} · {q.scope||('修订 '+q.revision)}</p>
        <p style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{q.text}</p>
        <button disabled={busy} onClick={()=>void answer(q.ticket,'approved')}>同意这项资料使用</button>
        <button disabled={busy} onClick={()=>void answer(q.ticket,'declined')}>不同意</button>
      </article>)}</>}
    <h3>待审核方案</h3>
    <button disabled={busy} onClick={()=>{setMessage('');void read()}}>刷新审核列表</button>
    {!loaded&&<p role="status">正在读取审核列表…</p>}
    {listIssue&&<p role="alert">{listIssue}</p>}
    {loaded&&!cards.length&&!listIssue&&<p>暂无待审核方案。</p>}
    <p role="status">{message}</p>
    {cards.map(card=><article key={card.ticket}><h4>{card.title || '待审核文档'}</h4>
      <p>修订 {card.revision} · {card.accepted?'计算已接纳':card.draftOnly?'仅保存输入，无已接纳结果':'计算待核实'} · {card.changes && changes[card.changes.kind]}</p>
      {typeof card.summary?.total_damage==='number'&&<p>总伤害　{numbers.format(card.summary.total_damage)}
        {typeof card.summary.dps==='number'?'　DPS　'+numbers.format(card.summary.dps):''}</p>}
      {card.accepted && !!card.reviewFocus?.length && <section aria-label="建议核对">
        <strong>建议核对</strong>
        <ul>{card.reviewFocus.map(note=><li key={note}>{note}</li>)}</ul>
      </section>}
      {card.state==='pending'&&<p>{card.accepted?'引擎已按输入完成计算。请核对机制和假设，再决定是否保存正式文档。':'这次仅提交输入。确认后只保存正式文档。'} 如需磁盘文件，请另选保存或导出。</p>}
      <details><summary>核对变更与文档版本</summary>
        <p>来源对话　{card.session}</p>
        <p>写入目标　{card.targetId}</p><p>目标当前版本　{card.currentVersion || '尚未创建'}</p>
        {!!card.changes?.examples?.length&&<>
          <p>以下按文件位置比较，列表从第 0 项开始。长文本会省略，对象显示项数。{card.changes.more?'只列出前 32 处。':''}请打开完整方案核对。</p>
          <table><thead><tr><th>位置</th><th>原文档</th><th>本次提交</th></tr></thead><tbody>
            {card.changes.examples.map((r,i)=><tr key={i}><td>{r.path}</td><td>{r.before}</td><td>{r.after}</td></tr>)}
          </tbody></table></>}
        {card.changes?.fields?.length>0 && <p>变更字段　{card.changes.fields.join('、')}</p>}
      </details>
      <nav>{resultButtons(card)}
        <button disabled={busy} onClick={()=>void openFile(card,'input','open')}>查看完整方案</button>
        <button disabled={busy} onClick={()=>void openFile(card,'input','save')}>另存原生输入</button>
        <button disabled={busy||!card.accepted||!canViewResult} onClick={()=>void openFile(card,'result','save')}>保存完整计算包</button>
        {matches(card).length>0&&<label>审核通过后
          <select disabled={busy} value={matches(card).some(t=>t.key===destinations[card.ticket])?destinations[card.ticket]:''}
            onChange={e=>setDestinations({...destinations,[card.ticket]:e.target.value})}>
            <option value="">在新工作区打开副本</option>
            {matches(card).map(t=><option key={t.key} value={t.key}>带回已分享的工作区 · {t.label}</option>)}
          </select>
          只替换仍与分享时一致的输入，保留上一份恢复点。磁盘原件不变。
        </label>}
        <button disabled={busy||(!card.accepted&&!card.draftOnly)||!!listIssue} onClick={()=>void decide(card,'approve')}>{card.state==='applying'?'核对写入结果':'核对并打开系统确认窗口'}</button>
        {card.state==='pending'&&<button disabled={busy||!!listIssue} onClick={()=>void resolve(card,false)}>退回并写修改意见</button>}
        {card.state==='applying'&&<button disabled={busy||!!listIssue} onClick={()=>void resolve(card,true)}>放弃恢复</button>}
        <button disabled={busy||card.state!=='pending'||!!listIssue} onClick={()=>void decide(card,'dismiss')}>移除审核卡</button></nav>
    </article>)}
    {(saved.length>0||page.start>0) && <details><summary>最近已应用的文档{page.total>0?'（共 '+page.total+' 份）':''}</summary>
      {page.size>0&&page.total>page.size&&<nav aria-label="已应用文档翻页">
        <button disabled={busy||!page.start} onClick={()=>{offset.current=Math.max(0,page.start-page.size);void read()}}>上一页</button>
        <span>第 {page.start+1} 至 {page.start+saved.length} 份</span>
        <button disabled={busy||page.start+saved.length>=page.total} onClick={()=>{offset.current=page.start+page.size;void read()}}>下一页</button>
      </nav>}<p>每张卡保留当时同意的版本。后续编辑请在新工作区继续。较早版本若没有保留副本，文件变化后需重新选择。</p>{saved.map(card=><article key={card.ticket}>
      <h4>{card.title} · 修订 {card.revision} {card.draftOnly?'· 仅保存输入':''}</h4><button disabled={busy} onClick={()=>void openFile(card,'document','open')}>打开正式文档</button>
      {resultButtons(card)}
      <button disabled={busy} onClick={()=>void openFile(card,'document','save')}>另存当时的文档</button>
      <button disabled={busy||!card.accepted||!canViewResult} onClick={()=>void openFile(card,'result','save')}>保存完整计算包</button></article>)}</details>}
  </section>
}
