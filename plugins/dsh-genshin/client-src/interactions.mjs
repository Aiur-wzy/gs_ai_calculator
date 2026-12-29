const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
const uncertain='连接中断。请先查看审核记录、组件状态或目标文件，再决定是否重试。'
// The user can act on a known dialog outcome. Losing a response instead
// requires a read-back of the original ticket before offering a retry.
const dialogNotice=message=>Object.assign(Error(message),{dialogNotice:true})
function needsWindow(method,args){
  if(method==='editor')return args[1]?.includes('"op":"pick"')&&JSON.parse(args[1]).op==='pick'
  if(method==='handleAction')return ['publish','abandon'].includes(args[1])
  if(method==='selectLocalFeed')return args[0]==='pick'
  return ['saveCopy','maintainComponents','createShortcut','answerDecision','approve','abandon','cancelComponentUpdate','requestComponentUpdate'].includes(method)
}
export function withInteractions(api,enabled,notify,pause=sleep){
  let active=false
  async function run(method,args){
    if(active)throw dialogNotice('请先处理已打开的原神拉表窗口。')
    const id=crypto.randomUUID()
    let cancel=false,step='start',errors=0
    const stop=()=>{cancel=true}
    active=true
    try{
      notify({state:'starting'})
      for(;;){
        let result
        try{
          const reply=await api.interaction(id,step,step==='start'?JSON.stringify({method,args}):'')
          if(!reply?.ok)throw Error()
          result=reply.value
          errors=0
        }catch{
          // A lost start reply may already have opened the picker. Only read.
          if(++errors>=5)throw Error(uncertain)
          notify({state:'reconnecting'})
          await pause(500*errors)
          step='read'
          continue
        }
        if(result.state==='busy')throw dialogNotice('另一个窗口仍在处理选择。请先完成或取消它。')
        if(result.state==='denied')throw dialogNotice('请在本机 DSH 窗口完成这项操作。')
        if(result.state==='done'){
          const reason=result.value?.reason
          if(reason==='dialog_cancelled'||reason==='dialog_failed'){
            if(reason==='dialog_cancelled'&&method==='editor')return {ok:true,value:{code:0,data:{cancelled:true,path:null}}}
            throw dialogNotice(reason==='dialog_failed'?'Windows 窗口未能完成操作。请重新打开工作台再试。':'已取消窗口，未确认操作。')
          }
          if(reason==='operation_unconfirmed')throw Error(uncertain)
          return {ok:true,value:result.value}
        }
        if(!['starting','waiting','committing'].includes(result.state))throw Error(uncertain)
        notify({state:result.state,stop:result.state==='waiting'?stop:undefined})
        await pause(360)
        step=cancel?'cancel':'read'
      }
    }finally{active=false;notify(null)}
  }
  // Keep the facade stable when a status refresh changes the advertised methods.
  return new Proxy({}, {get(_target,key){
    const fn=api[key]
    if(typeof fn!=='function')return fn
    return (...args)=>enabled()&&needsWindow(key,args)?run(key,args):fn.apply(api,args)
  }})
}
