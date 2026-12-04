import {fileURLToPath} from 'node:url'
const dialog=fileURLToPath(new URL('../native/GenshinWorkbenchDialog.exe',import.meta.url))

function failure(code){
  return Object.assign(new Error(code),{code})
}

export async function windowsDialog(ctx,payload,signal=ctx.invocation.signal){
  const dialog=ctx.dialogControl
  if(!dialog)return run(ctx,payload,AbortSignal.any([signal,AbortSignal.timeout(240_000)]))
  const choice=dialog.open()
  try{return await run(ctx,payload,AbortSignal.any([signal,choice]))}
  finally{dialog.close()}
}

async function run(ctx,payload,signal){
  if(process.platform!=='win32')throw failure('dialog_unavailable')
  signal.throwIfAborted()
  const child=ctx.subprocess.spawn({
    argv:[dialog],
    cwd:ctx.profileContext.dir,stdio:{stdin:'pipe',stdout:'pipe',stderr:{maxBytes:2048}},
    graceMs:1000,signal,
  })
  child.stdin.on('error',()=>{})
  child.stdin.end(Buffer.from(JSON.stringify(payload)+'\n'))
  const chunks=[]
  let size=0
  try{
    for await(const bytes of child.stdout){
      size+=bytes.length
      if(size>256*1024)throw failure('dialog_failed')
      chunks.push(Buffer.from(bytes))
    }
    const result=await child.done
    signal.throwIfAborted()
    if(result.exitCode!==0)throw failure('dialog_failed')
    const reply=JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if(reply?.state==='cancelled')return null
    if(payload.action==='confirm'&&reply?.state==='confirmed')return true
    if(payload.action!=='confirm'&&reply?.state==='selected'&&typeof reply.path==='string'&&reply.path)return reply.path
    throw failure('dialog_failed')
  }catch{
    child.terminate?.()
    await child.done.catch(()=>{})
    signal.throwIfAborted()
    throw failure('dialog_failed')
  }
}
