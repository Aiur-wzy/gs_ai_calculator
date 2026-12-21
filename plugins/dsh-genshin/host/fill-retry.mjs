// An ephemeral copy of a *request*, never an execution, a worker receipt,
// or an instruction to continue. Each reuse takes the normal validation path.
import { randomUUID } from 'node:crypto'
import { at } from './reply-pages.mjs'

const object = x=>x!==null && typeof x==='object' && !Array.isArray(x)
const limit = 512*1024
const correctable = new Set(['invalid_fill','invalid_request','fill_conflict','agent_tool_input','invalid_hit_migration',
  'invalid_buff_correction','fill_selection_changed','authoring_identity_conflict'])
const bytes = value=>Buffer.byteLength(JSON.stringify(value))
const allowed = (ok,message='请用 changes 数组修改原 request 的对象字段。')=>{
  if(!ok)throw Error('fill_reuse_invalid：'+message)
}

// An explicit preview proposal only. Neither the requested target nor the
// optimistic revision is modified by a failed call.
function enemyProposal(request,error) {
  const old=error.details.current_enemy
  if(error.code!=='fill_conflict'||error.details.path!=='/manual_template/enemy'||
     !object(request?.enemy)||!object(old)||!Number.isSafeInteger(old.level)||old.level<1||
     Object.keys(old).some(k=>!['level','resistance'].includes(k))||!object(old.resistance)||
     !Object.entries(old.resistance).every(([k,v])=>/^(default|anemo|geo|electro|hydro|pyro|cryo|dendro|physical)$/.test(k)&&Number.isFinite(v)))return
  return {changes:[{path:'/expected_enemy',value:structuredClone(old)}],
    note:'确认这是要替换的草稿旧值后，用这里的 changes 预览。保留 enemy 中题目指定的新值。'}
}
function amend(source,changes,verified) {
  allowed(Array.isArray(changes) && changes.length<=64 && (verified||changes.length>0),
    '失败的请求需要提供改动。已预览通过的请求可用空数组原样提交。')
  const result=structuredClone(source)
  const paths=[]
  for(const item of changes){
    allowed(object(item) && typeof item.path==='string' && item.path.startsWith('/') &&
      item.path.length<=1024 && !/~(?![01])/.test(item.path) && Object.keys(item).length===2)
    allowed(paths.every(p=>p!==item.path&&!p.startsWith(item.path+'/')&&!item.path.startsWith(p+'/')),
      '修改路径不能重复或互相包含。')
    paths.push(item.path)
    const split=item.path.lastIndexOf('/')
    const key=item.path.slice(split+1).replaceAll('~1','/').replaceAll('~0','~')
    const parent=at(result,item.path.slice(0,split))
    if(Array.isArray(parent)){
      allowed(/^(0|[1-9]\d*)$/.test(key) && Number(key)<parent.length && Object.hasOwn(parent,key) &&
        object(parent[key]) && Object.hasOwn(item,'value') && object(item.value),
        '数组内只可原位替换一个已有对象。不要插入、删除、移动项目。也可沿路径只改对象内的字段。')
      parent[key]=structuredClone(item.value)
      continue
    }
    allowed(object(parent) && key && !['__proto__','prototype','constructor','reuse_id','changes'].includes(key),
      '只能增删替换明确对象的字段。数组变动请替换整个数组字段。')
    if(item.remove===true && Object.hasOwn(item,'remove')){
      allowed(Object.hasOwn(parent,key),'要移除的字段不存在。')
      delete parent[key]
    }else{
      allowed(Object.hasOwn(item,'value') && item.value!==undefined)
      parent[key]=structuredClone(item.value)
    }
  }
  allowed(bytes(result)<=limit,'调整后的请求过大，请拆分提交。')
  return result
}

export function fillRetry(now=Date.now) {
  const cache=new WeakMap()
  const lifetime=15*60_000
  function remember(agent,ticket,document,params,verified) {
    const request=params.request
    if(!agent || !ticket || !object(request) || !Number.isSafeInteger(params.expected_revision))return
    const length=bytes(request)
    if(length>limit || length<512)return
    const entries=cache.get(agent)??new Map()
    for(const [id,item] of entries)
      if(item.until<=now() || item.version!==ticket.version || item.turn!==ticket.turn)entries.delete(id)
    while(entries.size>=4)entries.delete(entries.keys().next().value)
    const id=randomUUID()
    entries.set(id,{version:ticket.version,turn:ticket.turn,document,revision:params.expected_revision,
      request:structuredClone(request),verified,until:now()+lifetime})
    cache.set(agent,entries)
    return {reuse_id:id,expected_revision:params.expected_revision,
      usage:verified?'沿用 document、action:"fill" 和原修订号。提交预览用 request:{reuse_id,changes:[]}，不带 preview。':
        '只改出错字段即可。沿用 document、action:"fill" 和原修订号。用 preview:true，request:{reuse_id,changes:[{path:"/actions/0/字段",value:新值}]}。删除字段改为 remove:true。路径从原 request 起。'}
  }
  return async function execute(agent,ticket,document,params,invoke,check) {
    if(object(params.request) && Object.hasOwn(params.request,'reuse_id')){
      const {reuse_id,changes}=params.request
      const item=cache.get(agent)?.get(reuse_id)
      allowed(item && item.until>now() && ticket && item.version===ticket.version && item.turn===ticket.turn &&
        item.document===document && item.revision===params.expected_revision,
        '该请求已过期或会话、文档、修订不匹配。先查 summary，再按当前输入提交。')
      allowed(Object.keys(params.request).length===2)
      params={...params,request:amend(item.request,changes,item.verified)}
    }
    let response
    try {response=await invoke(params)}
    catch(error) {
      check()
      if(error?.details?.writes===false && correctable.has(error.code)){
        const retry=remember(agent,ticket,document,params,false)
        if(retry) {
          const proposal=enemyProposal(params.request,error)
          if(proposal)retry.preview_proposal=proposal
          const detail={...error.details,retry}
          let parsed
          try {parsed=JSON.parse(error.message)}catch{}
          const message=JSON.stringify({code:error.code,message:parsed?.message??error.message,
            details:detail,recovery:parsed?.recovery??'correct_request'})
          throw Object.assign(Error(message),{code:error.code,details:detail})
        }
      }
      throw error
    }
    check()
    if(params.preview===true && response?.writes===false && response.revision===params.expected_revision){
      const retry=remember(agent,ticket,document,params,true)
      if(retry)return {...response,retry}
    }
    return response
  }
}
