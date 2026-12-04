// Trusted native picker. The renderer may suggest a basename, never grant a path.
import {basename} from 'node:path'
import {windowsDialog} from './windows-dialog.mjs'

export async function pick(ctx, request) {
  const {action,document_kind:kind,suggested_name:suggested}=request
  if (!['open','save','export','directory'].includes(action)) throw Error('invalid_action')
  const ext=kind==='report_xlsx'?'xlsx':kind==='report_csv'?'csv':'json'
  const name=basename(String(suggested||(kind==='native'?'排轴方案.plan.json':'排轴方案'))).replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu,'_').slice(0,150)
  const path=await windowsDialog(ctx,{action,name,ext})
  return path?{action,path}:null
}

export async function editorRequest(ctx,invoke,workspace,packet) {
  if(!/^[a-f0-9-]{36}$/.test(workspace)||typeof packet!=='string'||packet.length>600000)throw Error('invalid_request')
  const {generation,...data}=JSON.parse(packet),session='desktop-editor:'+workspace
  if(generation!==undefined&&generation!==null&&(typeof generation!=='string'||generation.length>300))throw Error('invalid_generation')
  if(data.op==='pick'){
    const selected=await pick(ctx,data.request)
    if(!selected)return {code:0,data:{cancelled:true,path:null}}
    return invoke(session,'editor.grant',selected,null,ctx.invocation.signal,generation)
  }
  return invoke(session,'editor.exchange',data,null,ctx.invocation.signal,generation)
}
