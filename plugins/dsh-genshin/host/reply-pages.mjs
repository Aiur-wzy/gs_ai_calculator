// The official executor can splice a file notice into a single JSON string.
// Keep the answer parseable and let the caller retrieve the exact snapshot,
// including write receipts, without executing a command a second time.
import { createHash, randomUUID } from 'node:crypto'
import { summarizeContext } from './data-summary.mjs'

const LIMIT = 32 * 1024
export function attachDraftCheck(reply,check,skipped) {
  if(!check || Object.hasOwn(reply,'draft_check'))return reply
  const compact={...check}
  for(let i=0;i<2;i++) {
    const withCheck={...reply,draft_check:compact}
    if(size(compact)<=1024 && size(withCheck)<=LIMIT)return withCheck
    if(!compact.next) break
    delete compact.next
  }
  skipped?.()
  return reply
}
const MAX_ITEMS = 100
const size = value => Buffer.byteLength(JSON.stringify(value))
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const valid = ok => { if (!ok) throw Error('reply_page_invalid：使用回执里的 request。pointer 为 JSON 指针，offset 从 0 开始，limit 为 1 至 100。') }
const child = (ptr, key) => ptr + '/' + String(key).replaceAll('~','~0').replaceAll('/','~1')
const priority = ('status code reason message error revision input_sha256 run_id state calculation_status topics run_observations panel_reference_id selection retry '+
  'calculation_state document_state file_state awaiting artifact_sha256 operation effect_inventory cast_comparison spacing preflight checks shortfall_window action_inputs declarations multipliers validation_scope energy_sources '+
  'closure_verified scope declared_status mechanics_executed issues first_issue action_check energy_check action_timing declared_energy pending_energy_gap '+
  'review_checks enemy_reductions negative_count equipment_sources conflicting_groups declared_roll_conflicts publication_review notice_count unresolved application_review energy_review without_group first_shortfall credit_timing panel_review talent_inputs talent_review mixed_crit_groups execution request_guide review_summary shared_actions '+
  'action_edges particle_removal icd_sources icd_source icd_ref switch_review unbound declared_spend_timing nearest seconds_to_spend assumed_no_icd '+
  'weapon_trigger_review frontline hit_review source_candidates matched_by reference_count next_request trigger_evidence '+
  'association_check unchecked_constraints next_offset view resource items summary').split(' ')

function ordered(value) {
  return [...priority.filter(k=>Object.hasOwn(value,k)), ...Object.keys(value).filter(k=>!priority.includes(k))]
}

// A short first response must preserve the difference between an input check,
// an incomplete check and an accepted calculation. Never fabricate empty lists.
function preview(value, ptr, omitted, depth=0) {
  if (size(value) <= 1700) return value
  omitted.push(ptr)
  if (!object(value) || depth >= 4) return undefined
  const result = Object.create(null)
  for (const key of ordered(value).slice(0,60)) {
    if (key.length > 128) continue
    const part = preview(value[key],child(ptr,key),omitted,depth+1)
    if (part === undefined || size([key,part])+size(result) > (depth===0 ? 14400 : 6500)) continue
    result[key] = part
  }
  return Object.keys(result).length ? result : undefined
}

export function at(root, pointer) {
  valid(typeof pointer==='string' && pointer.length<=4096 &&
    (pointer==='' || pointer.startsWith('/') && !/~(?![01])/.test(pointer)))
  let value=root
  let current=''
  for(const part of pointer.split('/').slice(1)) {
    const key=part.replaceAll('~1','/').replaceAll('~0','~')
    const exists=Array.isArray(value) ? /^(0|[1-9]\d*)$/.test(key) && Number(key)<value.length
      : object(value) && Object.hasOwn(value,key)
    if(!exists){
      const choices=Array.isArray(value)?'数组长度为 '+value.length+'，用数字下标，或在当前数组上用 offset 和 limit 翻页。':object(value)
        ? '可选子键 '+JSON.stringify(Object.keys(value).slice(0,12)).slice(0,300):'已到末级字段'
      throw Error('reply_page_invalid：该分支不存在。可读取上级 pointer='+JSON.stringify(current.slice(0,256))+'。'+choices)
    }
    value=value[key]
    current+='/'+part
  }
  return value
}

function textPage(value, offset) {
  valid(offset<=value.length)
  let end=Math.min(offset+8192,value.length)
  // Keep pairs together even on heavily escaped input. Offsets count UTF-16
  // code units, as in the existing Skill reader. Use the returned next call.
  const split=i=>i>0 && i<value.length && /[\uD800-\uDBFF]/.test(value[i-1]) && /[\uDC00-\uDFFF]/.test(value[i])
  valid(!split(offset))
  while(size(value.slice(offset,end))>18000) end=offset+Math.ceil((end-offset)/2)
  if(split(end)) --end
  return {kind:'text',text:value.slice(offset,end),total:value.length,end}
}

function fields(value, ptr, offset, limit) {
  if (typeof value==='string') return textPage(value,offset)
  if (!Array.isArray(value) && !object(value)) {
    valid(offset===0)
    return {kind:'value',value,total:1,end:1}
  }
  const array=Array.isArray(value), keys=array ? null : Object.keys(value)
  const total=array ? value.length : keys.length
  valid(offset<=total)
  const items=[]
  let used=0
  while(offset+items.length<total && items.length<limit) {
    const i=offset+items.length, key=array ? i : keys[i], part=value[key], pointer=child(ptr,key)
    if(pointer.length>4096 || size(pointer)>6500) throw Error('reply_pointer_long：请清空 pointer 并用 raw=true 从头分段读取完整 JSON。')
    let item={pointer,value:part}
    if(size(item)>14000) item={pointer,expand:true,kind:Array.isArray(part)?'array':typeof part,
      count:object(part)?Object.keys(part).length:part.length}
    used+=size(item)+1
    if(used>18000) break
    items.push(item)
  }
  return {kind:array?'array':'object',items,total,end:offset+items.length}
}

// Candidate reads use the current plan, not the historical reply cache.
// Bind each follow-up to the same document and exact revision.
export function candidatePage({revision,input_sha256,plan},request,document) {
  const {pointer,offset=0,limit=12}=request
  const header={revision,input_sha256,pointer}
  const value=at(plan,pointer)
  if(!Object.hasOwn(request,'limit') && !Object.hasOwn(request,'offset')) {
    // Large arrays used to be wrapped in a second, unrelated pagination
    // protocol. Keep navigating the original document and revision instead.
    const whole={...header,value}
    if(!Array.isArray(value)||size(whole)<=LIMIT)return whole
  }
  if(!Number.isSafeInteger(limit)||limit<1||limit>MAX_ITEMS||!Number.isSafeInteger(offset)||offset<0)
    throw Error('read 读取数组或对象，offset 从 0 开始，limit 为 1 至 100 的整数。')
  if(!Array.isArray(value)&&!object(value)) throw Error('read 分页只用于数组和对象，单个值请只传 pointer。')
  const {end,...page}=fields(value,pointer,offset,limit)
  return {...header,offset,...page,next:end<page.total?{action:'read',expected_revision:revision,
    ...(document===undefined?{}:{document}),request:{pointer,offset:end,limit}}:null}
}

export function replyPages({maxBytes=128*1024*1024,maxEntries=128,ttl=30*60*1000,now=Date.now}={}) {
  const entries=new Map()
  let bytes=0
  function remove(id) {
    const old=entries.get(id)
    if (!old) return
    clearTimeout(old.expiry)
    bytes-=old.bytes
    entries.delete(id)
  }
  const next=(document,request)=>({action:'reply_page',...(document===undefined?{}:{document}),request})
  function offer(session,document,tool,value,view,reserve=0) {
    const raw=JSON.stringify(value)
    if (raw===undefined) return value
    const length=Buffer.byteLength(raw)
    if(length<=LIMIT-reserve) return value
    const omitted=[]
    const summary=preview(value,'',omitted) ?? {}
    const digest=createHash('sha256').update(raw).digest('hex')
    const info={tool,bytes:length,sha256:digest,partial:true}
    if(!session || length>maxBytes) {
      info.message='仅显示摘要，未缓存全文。按修订或计算编号查原记录。先核实写入状态，勿重复提交。'
    } else {
      while(entries.size>=maxEntries || bytes+length>maxBytes) remove(entries.keys().next().value)
      const id=randomUUID(), expiry=setTimeout(()=>remove(id),ttl)
      expiry.unref?.()
      const context=tool==='gs_query_data' && view==='context' && Array.isArray(value.items) && value.items.length>0
      entries.set(id,{session,document,raw,digest,bytes:length,until:now()+ttl,expiry,context})
      bytes+=length
      info.next=next(document,{id,pointer:'',offset:0})
      info.message='仅显示部分字段。用 gs_candidate 和 next 读取原回执。可指定 pointer 展开分支，或用 raw=true 从根分段读取原 JSON。只读历史，不代表当前修订。'
      if(context) {
        info.context_summary=next(document,{id,context_summary:{item:0,page:1}})
        info.message='看等级参数、原文、命座优先用 gs_candidate 携带 context_summary 对象。资料问答模式请直接查询 gs_query_data 的 context_summary。'+info.message
      }
      info.large_sections=omitted.filter(p=>p && p.length<=140).slice(0,12)
    }
    const result={...summary,reply_page:info}
    if(size(result)>LIMIT) delete info.large_sections
    return result
  }
  function read(session,document,request) {
    valid(object(request) && Object.keys(request).every(k=>['id','pointer','offset','limit','raw','context_summary'].includes(k)))
    const {id,pointer='',offset=0,limit=32,raw=false}=request
    valid(typeof id==='string' && Number.isSafeInteger(offset) && offset>=0 && Number.isSafeInteger(limit) &&
      limit>=1 && limit<=MAX_ITEMS && typeof raw==='boolean' && (!raw || pointer===''))
    const e=entries.get(id)
    if(e && e.until<=now()) remove(id)
    if(!e || !entries.has(id) || e.session!==session || e.document!==document) {
      throw Error('reply_unavailable：请核对原会话和 document。重开、超时或容量回收后，按修订或计算编号重查原记录，不要重复写入。')
    }
    if (Object.hasOwn(request,'context_summary')) {
      const options=request.context_summary
      valid(e.context && Object.keys(request).length===2 && object(options) &&
        Object.keys(options).every(k=>['item','page'].includes(k)))
      const result=summarizeContext(JSON.parse(e.raw),options)
      return {...result,sha256:e.digest,next:result.next?next(document,{id,context_summary:result.next}):null}
    }
    const {end,...page}=raw?textPage(e.raw,offset):fields(at(JSON.parse(e.raw),pointer),pointer,offset,limit)
    const result={sha256:e.digest,offset,...page,next:end<page.total?next(document,{id,pointer,offset:end,limit,raw}):null}
    if(size(result)>LIMIT) throw Error('reply_pointer_long：请用 raw=true 从根分段读取。')
    return result
  }
  return {offer,read}
}
