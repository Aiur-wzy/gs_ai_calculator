import React, {useEffect, useRef, useState} from 'react'
import {FILE_LIMIT_BYTES} from './plan'
import {reviewFile,saveReviewFile} from './review-file'
import {workbenchMethod} from './host-compat.mjs'
import {readPlanFile} from '../host/plan-file.mjs'

type Job = {
  ticket:string; started:boolean; runId?:string; receipt?:any
  snapshot?:any; bytes?:Uint8Array<ArrayBuffer>; showing?:boolean; terminal?:boolean
}
const jobs = new WeakMap<object, Job>()
const numbers = new Intl.NumberFormat('zh-CN', {maximumFractionDigits:2})
const reasons:Record<string,string> = {
  confirmation_unavailable:'请从本机 DSH 打开原神拉表工作台。',
  input_too_large:'这份原生输入超过当前引擎的 8 MiB 上限。',
  invalid_plan:'请选择有效的原生方案文件。',
  input_digest_changed:'传输的方案未通过完整性校验，请重试。',
  operation_conflict:'这次提交的内容已改变，请重新打开原生方案。',
  upload_incomplete:'原生方案尚未传完，请重试。',
  invalid_plan_encoding:'方案文件不是有效的 UTF-8 文本。',
  unsupported_plan_number:'方案包含工作台无法准确表示的数值，请使用 App CLI 处理原文件。',
  upload_expired:'传输已中断，请重新提交当前方案。',
  upload_busy:'其他方案正在传输，请稍后重试。',
  run_not_found:'当前计算记录已无法恢复，请重新计算。',
  artifact_changed:'结果文件在读取期间发生变化，请重新计算。',
  artifact_unavailable:'本次计算还没有可读取的结果。',
  worker_unconfigured:'计算引擎尚未连接，请查看组件状态。',
  storage_busy:'本地存储暂时忙，请稍后重试。'
}
function explain(code:unknown, fallback:string) {
  return typeof code==='string' ? (reasons[code] || fallback+'（'+code+'）') : fallback
}
function RunProblems({receipt}:{receipt:any}) {
  const problem=receipt?.error
  if(receipt?.state!=='failed' || !problem) return null
  const rows=Array.isArray(problem.details?.issues)?problem.details.issues:[]
  const omitted=problem.details?.omitted
  return <details>
    <summary>查看本次计算失败的原因{rows.length>0?'（'+rows.length+' 项）':''}</summary>
    <p>{problem.message || explain(problem.details?.cause_reason || problem.code,'计算未完成。')}</p>
    {rows.length>0 && <ol>{rows.map((row:any,i:number)=><li key={i}>
      {row.message || row.code || '请检查输入'}
      {(row.path || row.field) && <> · 位置 <code>{String(row.path || row.field)}</code></>}
      {row.expected!=null && <> · 需要 {String(row.expected)}</>}
      {row.actual!=null && <> · 当前 {String(row.actual)}</>}
    </li>)}</ol>}
    {Number.isInteger(omitted) && omitted>0 && <p>还有 {omitted} 项未列出。请先处理上面的问题，再计算检查。</p>}
    {problem.next && <p>{problem.next}</p>}
    <small>计算编号 {receipt.run_id}</small>
  </details>
}
function value(reply:any) {
  if (!reply?.ok || !reply.value) throw new Error(reply?.error?.message || '未取得本机引擎回执，请重试。')
  if (reply.value.reason) throw Object.assign(new Error(explain(reply.value.reason,'本机引擎未能完成操作')), {code:reply.value.reason})
  return reply.value
}
function base64(data:Uint8Array) {
  const parts:string[] = []
  for(let i=0;i<data.length;i+=8192) parts.push(String.fromCharCode(...data.subarray(i,i+8192)))
  return btoa(parts.join(''))
}
async function upload(api:any, job:Job, bytes:Uint8Array<ArrayBuffer>, check:()=>void, progress:(s:string)=>void) {
  if(bytes.length>8*1024*1024) throw new Error(reasons.input_too_large)
  const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('')
  let offset=0
  while(offset<bytes.length) {
    check()
    progress('正在传入方案… '+Math.floor(offset*100/bytes.length)+'%')
    const data=base64(bytes.subarray(offset,offset+192*1024))
    const {received}=value(await workbenchMethod(api,'uploadCalculation',job.ticket,digest,bytes.length,offset,data))
    check()
    if(!Number.isSafeInteger(received) || received<=offset || received>bytes.length) throw new Error('方案没有完整传入，请重试。')
    offset=received
  }
  return digest
}

function newJob(source:object):Job {
  const job={ticket:crypto.randomUUID(),started:false}
  jobs.set(source,job)
  return job
}
export function Calculation({remote,nativeCopy=false,source,sourceBytes,displayed,enabled,connecting,onCalculated,onInput}:{
  remote:any;nativeCopy?:boolean;source:object;sourceBytes?:Uint8Array<ArrayBuffer>;displayed?:object;enabled:boolean;connecting:boolean;onCalculated:(snapshot:any,bytes?:Uint8Array<ArrayBuffer>)=>void;onInput:()=>void
}) {
  const [busy,setBusy]=useState(false)
  const [cancelling,setCancelling]=useState(false)
  const [saving,setSaving]=useState(false)
  const [saveMessage,setSaveMessage]=useState('')
  const [notice,setNotice]=useState('')
  const [error,setError]=useState('')
  const [,refresh]=React.useReducer(n=>n+1,0)
  const generation=useRef(0)
  const active=useRef(false)
  const handlers=useRef({onCalculated,onInput})
  handlers.current={onCalculated,onInput}
  const api=remote.genshinPluginView
  const current=jobs.get(source)
  const showingResult=displayed===undefined ? current?.showing : !!current?.snapshot && displayed===current.snapshot

  async function follow(job:Job) {
    if(active.current) return
    active.current=true
    const key=++generation.current
    function check() {if(key!==generation.current) throw new Error('stale_workbench')}
    setBusy(true);setCancelling(false);setError('');setSaveMessage('')
    setNotice('正在核对输入…')
    try {
      let receipt
      if(job.runId) {
        setNotice('正在读取计算进度…')
        receipt=value(await workbenchMethod(api,'calculationStatus',job.ticket,job.runId))
      } else {
        job.started=true
        const digest=await upload(api,job,sourceBytes ?? new TextEncoder().encode(JSON.stringify(source)),check,setNotice)
        check()
        setNotice('正在提交到本机引擎…')
        receipt=value(await workbenchMethod(api,'submitCalculation',job.ticket))
        if((sourceBytes || receipt.source_sha256) && receipt.source_sha256!==digest) throw new Error(reasons.input_digest_changed)
        job.runId=receipt.run_id
      }
      check()
      while(['queued','running','cancelling'].includes(receipt.state)) {
        setNotice(({queued:'已排队，正在等待本机引擎…',running:'本机引擎正在计算…',cancelling:'正在取消计算…'} as Record<string,string>)[receipt.state])
        if(receipt.state==='cancelling')setCancelling(true)
        await new Promise(r=>setTimeout(r,750))
        check()
        receipt=value(await workbenchMethod(api,'calculationStatus',job.ticket,job.runId))
        check()
      }
      job.receipt=receipt
      if(receipt.state!=='settled') {
        job.terminal=true
        if(receipt.state==='cancelled'){setNotice('计算已取消。输入已保留，可以再次计算。');return}
        throw new Error(receipt.error?.message || explain(receipt.error?.details?.cause_reason || receipt.error?.code, '计算未完成，请检查原生输入。'))
      }
      if(receipt.calculation_status!=='complete' || receipt.qualification?.can_accept!==true) {
        job.terminal=true
        const issues=(receipt.qualification?.issues || []).slice(0,3)
          .map((i:any)=>i.message || i.code).filter(Boolean)
        throw new Error('本次未得到完整结果。请检查输入后重新计算。'+issues.join('；'))
      }
      const artifact=receipt.artifacts?.find((a:any)=>a.role==='calculated')
      if(!artifact) throw new Error(reasons.artifact_unavailable)
      setNotice('正在读取计算结果…')
      const bytes=await reviewFile(async offset=>{
        check()
        const reply=await workbenchMethod(api,'calculationChunk',job.ticket,job.runId,offset)
        check()
        const part=value(reply)
        if(part.sha256!==artifact.sha256 || part.bytes!==artifact.bytes) throw new Error(reasons.artifact_changed)
        setNotice('正在读取计算结果… '+Math.floor(offset*100/artifact.bytes)+'%')
        return reply
      },FILE_LIMIT_BYTES)
      check()
      const snapshot=readPlanFile(bytes)
      handlers.current.onCalculated(snapshot,bytes)
      job.snapshot=snapshot
      job.bytes=bytes
      job.showing=true
      setNotice('计算完成。')
    } catch(e:any) {
      if(key===generation.current) {
        if(e?.code==='run_not_found') job.terminal=true
        setError(e?.message || '计算未完成，请重试。');setNotice('')
      }
    } finally {
      if(key===generation.current){active.current=false;setBusy(false);setCancelling(false);refresh()}
    }
  }
  useEffect(()=>{
    const job=jobs.get(source)
    if(enabled && job?.started && !job.terminal && !job.snapshot) void follow(job)
    return ()=>{generation.current++;active.current=false}
  },[source,api,enabled])
  async function cancel(job:Job) {
    const key=generation.current
    setCancelling(true)
    try{value(await workbenchMethod(api,'cancelCalculation',job.ticket,job.runId))}
    catch(e:any){if(key===generation.current&&!job.receipt){setError(e.message || '取消未成功。');setCancelling(false)}}
  }
  async function save(job:Job){
    if(!job.bytes||saving)return
    const bytes=job.bytes
    setSaving(true);setSaveMessage('请选择保存位置。')
    try{
      const done=await saveReviewFile('排轴.calculated.json',async()=>bytes,nativeCopy?{api,source:'calculation',ticket:job.ticket,runId:job.runId}:undefined)
      setSaveMessage(done)
    }catch(e){
      setSaveMessage(e instanceof Error?e.message:'未能保存计算包，请检查文件位置。')
    }finally{setSaving(false)}
  }
  function switchView(job:Job) {
    try{
      if(showingResult) handlers.current.onInput()
      else handlers.current.onCalculated(job.snapshot,job.bytes)
      job.showing=!showingResult;refresh();setError('')
    }catch(e:any){setError(e.message || '视图打开失败。')}
  }
  function start() {
    if(active.current) return
    if(showingResult) handlers.current.onInput()
    void follow(!current || current.terminal || current.snapshot ? newJob(source) : current)
  }
  const summary=current?.snapshot && current.receipt?.summary
  const resume=!!current?.runId&&!current.terminal&&!current.snapshot
  return <section className="gs-calculation" aria-label="本机引擎计算">
    <button className="gs-calculate" disabled={busy||saving||!enabled} onClick={start}>
      {busy?'计算中…':current?.snapshot?'重新计算':resume?'继续查看本次计算':'计算当前方案'}</button>
    {busy && current?.runId && !current.receipt && <button disabled={cancelling} onClick={()=>void cancel(current)}>取消计算</button>}
    {current?.bytes&&<button disabled={busy||saving} onClick={()=>void save(current)}>保存完整计算包</button>}
    {current?.snapshot && <button disabled={busy} onClick={()=>switchView(current)}>{showingResult?'返回原始输入':'查看本次结果'}</button>}
    <p role="status" data-loading={busy||connecting}>{notice || (current?.snapshot?'计算完成。':connecting?'正在连接本机插件…':'')}{summary && typeof summary.total_damage==='number' &&
      <> 总伤 {numbers.format(summary.total_damage)}{typeof summary.dps==='number' && <> · DPS {numbers.format(summary.dps)}</>}</>}</p>
    {saveMessage&&<p role="status" data-loading={saving}>{saveMessage}</p>}
    {error && <p role="alert">{error}</p>}
    <RunProblems receipt={current?.receipt}/>
  </section>
}
