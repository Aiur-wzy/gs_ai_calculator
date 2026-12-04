// Native choices can take longer than an HTTP request. Retain one operation
// per random ID. Polls never re-run it. Only an outstanding dialog can be
// cancelled: after a yes/save response, the domain owns the write receipt.
const ttl=120_000
const allowed=new Set(['saveCopy','maintainComponents','createShortcut','selectLocalFeed','editor','handleAction','answerDecision','approve','abandon','cancelComponentUpdate','requestComponentUpdate'])
function valid(method,args){
  if(!allowed.has(method)||!Array.isArray(args))return false
  if(method==='saveCopy')return args.length===4&&args.every(x=>typeof x==='string')&&['input','result','document','calculation'].includes(args[0])
  if(method==='editor'){
    try{return args.length===2&&typeof args[0]==='string'&&JSON.parse(args[1]).op==='pick'}catch{return false}
  }
  if(method==='handleAction')return args.length===3&&typeof args[0]==='string'&&['publish','abandon'].includes(args[1])&&args[2]===0
  return args.length===(['answerDecision','requestComponentUpdate'].includes(method)?2:1)&&args.every(x=>typeof x==='string')
}
export function interactions({now=Date.now}={}){
  const jobs=new Map()
  function expire(){
    for(const [id,job] of jobs){
      if(now()-job.seen<ttl)continue
      if(job.state==='done')jobs.delete(id)
      else if(job.state!=='committing')job.cancel.abort()
    }
  }
  const timer=setInterval(expire,10_000)
  timer.unref?.()
  const snapshot=j=>j.state==='done'?{state:'done',value:j.value}:{state:j.state}
  function submit(id,step,packet,execute){
    expire()
    if(!/^[0-9a-f-]{36}$/.test(id))return {state:'invalid'}
    const old=jobs.get(id)
    if(old){
      if(step==='start'&&old.packet!==packet)return {state:'conflict'}
      old.seen=now()
      if(step==='cancel'&&old.state==='waiting')old.cancel.abort()
      return snapshot(old)
    }
    if(step!=='start')return {state:'missing'}
    if(packet.length>16384)return {state:'invalid'}
    let params
    try{params=JSON.parse(packet)}catch{return {state:'invalid'}}
    if(!valid(params?.method,params?.args))return {state:'invalid'}
    if(jobs.size>=128||[...jobs.values()].some(j=>j.state!=='done'))return {state:'busy'}
    const job={state:'starting',seen:now(),cancel:new AbortController(),packet}
    jobs.set(id,job)
    const control={
      open(){job.cancel.signal.throwIfAborted();job.state='waiting';return job.cancel.signal},
      close(){job.state='committing';job.cancel.signal.throwIfAborted()},
    }
    Promise.resolve().then(()=>execute(params.method,params.args,control))
      .catch(()=>({reason:'operation_unconfirmed'}))
      .then(value=>{
        job.value=job.cancel.signal.aborted?{reason:'dialog_cancelled'}:value
        job.seen=now()
        job.state='done'
      })
    return snapshot(job)
  }
  function dispose(){
    clearInterval(timer)
    for(const job of jobs.values())if(job.state!=='committing')job.cancel.abort()
    jobs.clear()
  }
  return {submit,dispose,expire}
}
