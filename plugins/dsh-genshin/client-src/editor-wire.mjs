const chunk=384*1024
export function encodeBytes(bytes){
  let result=''
  for(let offset=0;offset<bytes.length;offset+=chunk){
    let part=''
    const end=Math.min(offset+chunk,bytes.length)
    for(let i=offset;i<end;i+=16384)part+=String.fromCharCode(...bytes.subarray(i,Math.min(end,i+16384)))
    result+=btoa(part)
  }
  return result
}
const decode=data=>Uint8Array.from(atob(data),c=>c.charCodeAt(0))
const sha=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('')
/** @param {string|null|undefined} [generation] Runtime selected when this workspace was opened.
 * @param {(phase:string,done:number,total:number)=>void} [progress] */
export async function editorCall(remote,workspace,method,text,inline=0,generation=undefined,progress=undefined){
  const send=async data=>{
    const reply=await remote.editor(workspace,JSON.stringify({...data,generation}))
    if(!reply?.ok)throw Error(reply?.error?.message||'工作台连接失败。请核对当前文件状态。')
    const r=reply.value
    if(r?.reason==='dialog_failed')throw Error('Windows 文件窗口没有完成选择，请重新打开。')
    if(r?.reason&&r.code===undefined)throw Error(r.reason==='confirmation_unavailable'?'请在本机 DSH 窗口打开工作台。':'工作台连接中断，请先核对文件是否已保存。'+r.reason)
    return r
  }
  if(method==='dsh_client_file_dialog')return JSON.stringify(await send({op:'pick',request:JSON.parse(text)[0]}))
  if(['export_formula_workbook','editor_save_draft','editor_deliver'].includes(method)){
    const request=method==='editor_deliver'?{action:'directory'}:method==='editor_save_draft'?
      {action:'export',document_kind:'candidate_input_draft',suggested_name:'输入草稿.gencdraft.json'}:
      {action:'export',document_kind:'report_xlsx',suggested_name:'排轴活公式.xlsx'}
    const pick=await send({op:'pick',request})
    if(!pick.data?.path)return JSON.stringify({code:1,message:'已取消选择保存位置。'})
    text='['+JSON.stringify(pick.data.path)+','+text.slice(1)
  }
  if(method==='whiteboard_handoff'){
    const pick=await send({op:'pick',request:{action:'directory'}})
    if(!pick.data?.path)return JSON.stringify({code:1,message:'已取消选择交接目录。'})
    // Preserve the board's numeric tokens. The final parameter is a JSON string.
    text=text.replace(/,"(?:[^"\\]|\\.)*"\]$/,()=>','+JSON.stringify(pick.data.path)+']')
  }
  const input=new TextEncoder().encode(text),ticket=crypto.randomUUID()
  const call=(op,args={})=>send({op,ticket,...args})
  const fast=input.length<=Math.min(inline,chunk)
  let release=!fast
  if(!fast)await call('begin',{method,total:input.length,sha:await sha(input)})
  try{
    for(let i=0;!fast&&i<input.length;i+=chunk){
      const data=input.subarray(i,i+chunk)
      const reply=await call('write',{offset:i,data:encodeBytes(data)})
      progress?.('send',reply.received,input.length)
      if(reply.received!==i+data.length)throw Error('文件传输位置不一致，已停止。')
    }
    progress?.('work',0,0)
    const info=fast?await call('call',{method,sha:await sha(input),data:encodeBytes(input)}):await call('execute')
    release=info.data===undefined
    if(!Number.isInteger(info.total)||info.total<=0||info.total>192*1024*1024)throw Error('无法核对返回内容的大小。')
    const bytes=new Uint8Array(info.total)
    for(let offset=0;offset<info.total;){
      const r=!release?info:await call('read',{offset})
      if(r.offset!==offset||r.total!==info.total||r.sha!==info.sha)throw Error('连接已变化，请重新打开。')
      const part=decode(r.data)
      if(!part.length)throw Error('读取中断。')
      bytes.set(part,offset);offset+=part.length
      progress?.('read',offset,info.total)
    }
    if(await sha(bytes)!==info.sha)throw Error('工作台返回内容未通过完整性检查。')
    return new TextDecoder('utf-8',{fatal:true}).decode(bytes)
  }finally{if(release)void call('drop').catch(()=>{})}
}
