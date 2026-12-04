type Chunk = {offset:number;bytes:number;sha256:string;content_base64:string;next_offset:number|null}
// Both accepted formats fit the existing delivery limit. The server controls
// the artifact role and bounds each chunk; the Client verifies the final bytes.
export async function reviewFile(read:(offset:number)=>Promise<any>,maximum:number) {
  let buffer:Uint8Array<ArrayBuffer>|undefined
  let sha=''
  let offset=0
  for(;;){
    const reply=await read(offset)
    if(!reply?.ok || reply.value?.reason) throw new Error('读取失败，请刷新审核列表。')
    const data:Chunk=reply.value
    if(!Number.isSafeInteger(data.bytes)||data.bytes<=0||data.bytes>maximum||data.offset!==offset||
      !/^[a-f0-9]{64}$/.test(data.sha256)) throw new Error('文档信息不完整。')
    if(!buffer){buffer=new Uint8Array(data.bytes);sha=data.sha256}
    if(data.bytes!==buffer.byteLength||data.sha256!==sha) throw new Error('读取期间文档发生变化。')
    const part=Uint8Array.from(atob(data.content_base64),c=>c.charCodeAt(0))
    if(!part.length||offset+part.length>buffer.byteLength) throw new Error('文档分段无效。')
    buffer.set(part,offset)
    offset+=part.length
    if(data.next_offset===null) break
    if(data.next_offset!==offset||offset===buffer.length) throw new Error('文档分段不连续。')
  }
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',buffer)),x=>x.toString(16).padStart(2,'0')).join('')
  if(offset!==buffer.byteLength||hash!==sha) throw new Error('文档校验失败，请重新读取。')
  return buffer
}

export type NativeCopy = {api:any,source:'input'|'document'|'result'|'calculation',ticket:string,runId?:string}

export async function saveReviewFile(filename:string,read:()=>Promise<Uint8Array<ArrayBuffer>>,local?:NativeCopy) {
  if(local){
    const reply=await local.api.saveCopy(local.source,local.ticket,local.runId??'',filename)
    const receipt=reply?.ok&&reply.value
    if(receipt?.cancelled)return '本次没有选择保存位置。原件仍保留。'
    const location=receipt?.path?' '+receipt.path:''
    if(receipt?.saved&&receipt.path)return '已保存并读回核对。文件位置'+location
    if(receipt?.reason==='destination_unavailable')return '无法写入所选位置。请换一个文件名或目录再保存。'+location
    if(['target_changed','ticket_unavailable','ticket_changed','artifact_changed'].includes(receipt?.reason))
      return '原记录已变化或不可用。请重新打开要保存的那一版。'
    return '未能确认保存结果。请先检查所选文件，确认没有保存后再重试。'+location
  }
  const picker=(window as any).showSaveFilePicker
  if(typeof picker==='function'){
    // Open in direct response to the click, before waiting on the Host.
    let handle
    try{handle=await picker.call(window,{suggestedName:filename,types:[{description:'JSON 方案',accept:{'application/json':['.json']}}]})}
    catch{return '未取得保存位置。若你已点保存，请检查浏览器权限或换一个目录重试。'}
    const bytes=await read()
    let writer
    try{
      writer=await handle.createWritable()
      await writer.write(bytes)
      await writer.close()
      const file=await handle.getFile()
      if(file.size!==bytes.length)throw Error('length changed')
      for(let start=0;start<file.size;start+=1024*1024){
        const part=new Uint8Array(await file.slice(start,start+1024*1024).arrayBuffer())
        if(part.length!==Math.min(file.size-start,1024*1024)||part.some((v,i)=>v!==bytes[start+i]))throw Error('content changed')
      }
      return '已保存并读回核对。文件名 '+file.name
    }catch{
      if(writer)await writer.abort().catch(()=>{})
      return '未能核实写入结果。请检查所选目录中的 '+(handle.name||filename)+'，核对后再决定是否重试。'
    }
  }
  const bytes=await read()
  const url=URL.createObjectURL(new Blob([bytes],{type:'application/json'}))
  const anchor=document.createElement('a')
  anchor.href=url;anchor.download=filename
  document.body.append(anchor)
  try{anchor.click()}finally{anchor.remove();setTimeout(()=>URL.revokeObjectURL(url),60_000)}
  return '文件已交给浏览器下载，可在下载记录中查看。'
}
