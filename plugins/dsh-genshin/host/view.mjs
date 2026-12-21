import { createHash } from 'node:crypto'
import { shortcutQueue } from './shortcuts.mjs'
import { interactions } from './interactions.mjs'
import { pathToFileURL } from 'node:url'
import { editorRequest, pick } from './editor.mjs'

import {saveSelectedCopy} from './save-copy.mjs'
import {windowsDialog} from './windows-dialog.mjs'

function interactiveOwner(ctx) {
  const peer = ctx.invocation?.peer
  return process.platform === 'win32' && peer?.principal?.kind === 'owner' && peer.interactions === 'answer'
}
function label(value) {
  return String(value).replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 240)
}
async function confirm(ctx, title, text, signal) {
  if (!interactiveOwner(ctx) || signal.aborted || !process.env.SystemRoot) return false
  return await windowsDialog(ctx,{action:'confirm',title,text},signal)===true
}

async function ownerCalculation(ctx, action) {
  if (!interactiveOwner(ctx)) return {reason:'confirmation_unavailable'}
  try { return await action() }
  catch (error) { return {reason:error.code ?? (error.message === 'worker_unconfigured' ? error.message : 'calculation_unavailable')} }
}

export function registerPluginView(ctx, Service, view, updates, inbox, calculations, invoke, assistant) {
  const native=interactions()
  const shortcuts=shortcutQueue(ctx.profileContext.dir)
  ctx.on('dispose',native.dispose)
  // A Peer can change the selection it just displayed. Never reuse another
  // window's selection, or an old tab's version, even for a local owner.
  const shown = new WeakMap()
  const modes = new Set(['off','look','review','build','optimize'])
  function assistantView(context,sessionId,change) {
    if(!interactiveOwner(context))return {reason:'confirmation_unavailable'}
    const {peer,signal} = context.invocation
    if(signal?.aborted || peer.signal?.aborted)return {reason:'assistant_disconnected'}
    if(!assistant)return {reason:'assistant_unavailable'}
    const window = peer.signal ?? peer
    const last = shown.get(window)
    if(!change)shown.delete(window)
    if(typeof sessionId!=='string' || !sessionId.trim() || sessionId.length>512 ||
      /[\p{Cc}\p{Cf}]|^(?:desktop-editor:|genshin-desktop-calculation:|document:)/u.test(sessionId))
      return {reason:'assistant_session_required'}
    if(change){
      if(!modes.has(change.mode) || !Number.isSafeInteger(change.version) || change.version<0)
        return {reason:'assistant_mode_invalid'}
      if(last?.sessionId!==sessionId || last.version!==change.version)return {reason:'assistant_mode_changed'}
      shown.delete(window)
    }
    try {
      const state = change ? assistant.switchMode(sessionId,change.mode,change.version) : assistant.status(sessionId)
      if(state?.sessionId!==sessionId || !modes.has(state.mode) || !Number.isSafeInteger(state.version) ||
        state.version<0 || typeof state.available!=='boolean')return {reason:'assistant_unavailable'}
      const {mode,version,available,task} = state
      if(available)shown.set(window,{sessionId,version})
      // Never pass user turns, findings or a full saved task through this route.
      const summary = available && ['review','build','optimize'].includes(mode) &&
        Number.isSafeInteger(task?.revision) && typeof task?.stage==='string'
        ? {revision:task.revision,stage:label(task.stage),...(task.document?{document:label(task.document)}:{})} : null
      return {sessionId,mode,version,available,...(summary?{task:summary}:{}),
        ...(!available?{reason:state.reason || 'assistant_unavailable'}:{})}
    } catch (error) {
      const reason = error?.code ?? error?.message
      return {reason:['assistant_mode_changed','assistant_mode_invalid','assistant_session_required'].includes(reason)
        ? reason : 'assistant_unavailable'}
    }
  }
  // A Cordis Service participates in context tracing. The Gateway's derived
  // receiver therefore sees the authenticated peer and invocation signal.
  class PluginView extends Service {
    constructor(ctx) {
      super(ctx, 'genshinPluginView')
    }
    status() { return view(false,interactiveOwner(this.ctx)) }
    assistantStatus(sessionId) { return assistantView(this.ctx,sessionId) }
    switchAssistantMode(sessionId,mode,expectedVersion) {
      return assistantView(this.ctx,sessionId,{mode,version:expectedVersion})
    }
    interaction(id,step,packet) {
      if(!interactiveOwner(this.ctx))return {state:'denied'}
      const peer=this.ctx.invocation.peer
      // Keep the actual authenticated principal, not the short poll's signal.
      // The domain still checks the exact ticket, revision and destination.
      return native.submit(id,step,packet,(method,args,dialogControl)=>{
        const local={subprocess:ctx.subprocess,profileContext:ctx.profileContext,dialogControl,
          invocation:{peer,signal:new AbortController().signal}}
        return PluginView.prototype[method].apply({ctx:local},args)
      })
    }
    async maintainComponents(mode) {
      if(!interactiveOwner(this.ctx))return {reason:'confirmation_unavailable'}
      const signal=this.ctx.invocation.signal
      try{
        if(mode==='download')return updates.selectDatabase(null)
        if(mode==='copy'){
          const file=await windowsDialog(this.ctx,{action:'open',ext:'db'},signal)
          return file?await updates.selectDatabase(file):{reason:'cancelled'}
        }
        const parent=mode==='move'?await windowsDialog(this.ctx,{action:'directory',title:'选择引擎和数据库的存放位置。将自动建立独立子目录。'},signal):null
        if(mode==='move'&&!parent)return {reason:'cancelled'}
        return await updates.maintain(mode,parent,plan=>confirm(this.ctx,'原神拉表 · 组件管理',
          (mode==='move' ? '将引擎和数据库复制到以下目录，验证后切换。需要约 '+Math.ceil(plan.bytes/1048576)+' MiB。\\n'+plan.target
            :'停用本配置的自管组件？如已配置外部引擎，后续将使用外部引擎。')+
          '\\n\\n工作资料、历史记录及原文件都会保留。使用同一组件配置的窗口会一起切换。请在完成后重新打开工作台。\\n原位置　'+plan.before,signal))
      }catch(e){return {reason:e.code??'maintenance_failed'}}
    }
    async selectLocalFeed(mode) {
      if(!interactiveOwner(this.ctx))return {reason:'confirmation_unavailable'}
      try {
        if(mode==='default')return await updates.selectLocal(null)
        if(mode!=='pick')return {reason:'invalid_action'}
        const file=await pick(this.ctx,{action:'open',document_kind:'native',suggested_name:'index.json'})
        if(!file)return {reason:'cancelled'}
        return await updates.selectLocal(pathToFileURL(file.path).href)
      }catch(e){return {reason:e.code||'source_unavailable'}}
    }
    editor(workspace, packet) {
      return ownerCalculation(this.ctx,()=>editorRequest(this.ctx,invoke,workspace,packet))
    }
    createShortcut(mode) {
      return ownerCalculation(this.ctx,async()=>{
        if(mode!=='pick')return {state:'invalid'}
        const path=await windowsDialog(this.ctx,{action:'shortcut'})
        return path?{state:'created',path}:{state:'cancelled'}
      })
    }
    peekShortcut(){return ownerCalculation(this.ctx,()=>shortcuts.peek())}
    takeShortcut(ticket,workspace,generation){
      return ownerCalculation(this.ctx,()=>shortcuts.take(ticket,workspace,file=>
        invoke('desktop-editor:'+workspace,'editor.grant',{action:'open',path:file},null,
          this.ctx.invocation.signal,generation||undefined)))
    }
    finishShortcut(ticket,workspace,state){
      return ownerCalculation(this.ctx,()=>shortcuts.finish(ticket,workspace,state))
    }
    check() { return view(true,interactiveOwner(this.ctx)) }
    async inbox() {
      if (!interactiveOwner(this.ctx)) return {available:false,items:[],reason:'confirmation_unavailable'}
      return inbox.list()
    }
    async inboxPage(offset) {
      if (!interactiveOwner(this.ctx)) return {available:false,items:[],reason:'confirmation_unavailable'}
      return inbox.list(offset)
    }
    actions(){
      return ownerCalculation(this.ctx,()=>invoke('desktop-editor:decisions','action.list',{},null,this.ctx.invocation.signal))
    }
    handleAction(ticket,step,offset){
      return ownerCalculation(this.ctx,async()=>{
        const call=(method,args)=>invoke('desktop-editor:decisions',method,args,null,this.ctx.invocation.signal)
        const params={ticket,step}
        if(step==='read')params.offset=offset
        if(step==='publish'){
          const {items}=await call('action.list',{})
          const row=items.find(x=>x.ticket===ticket)
          if(!row?.save||row.state!=='waiting_for_user')return {reason:'request_changed'}
          const file=await pick(this.ctx,{action:'export',document_kind:'native',suggested_name:'排轴副本'+row.suffix})
          if(!file)params.step='cancelled'
          else params.path=file.path
        }
        if(step==='abandon'&&!await confirm(this.ctx,'停止核对','文件可能已写入。保留结果未知记录并停止核对？',this.ctx.invocation.signal))return {reason:'confirmation_declined'}
        return call('action.perform',params)
      })
    }
    decisions() {
      return ownerCalculation(this.ctx,()=>invoke('desktop-editor:decisions','decision.list',{},null,this.ctx.invocation.signal))
    }
    answerDecision(ticket,answer) {
      return ownerCalculation(this.ctx,async()=>{
        if(!['approved','declined'].includes(answer))return {reason:'invalid_decision'}
        const signal=this.ctx.invocation.signal
        const list=await invoke('desktop-editor:decisions','decision.list',{},null,signal)
        const item=list.items.find(row=>row.ticket===ticket)
        if(!item)return {reason:'decision_stale'}
        const title=item.kind==='publication'?'本次资料使用':'本次方案的临时修正'
        const text=[item.text,'对话　'+label(item.session),'范围　'+label(item.scope||('修订 '+item.revision)),
          '你的选择为「'+(answer==='approved'?'同意':'不同意')+'」。仅记录本次决定。确认提交？'].join('\n')
        if(!await confirm(this.ctx,title,text,signal))return {reason:'confirmation_declined'}
        return invoke('desktop-editor:decisions','decision.answer',{ticket,answer},null,signal)
      })
    }
    async approve(ticket) {
      if (!interactiveOwner(this.ctx)) return {applied:false,reason:'confirmation_unavailable'}
      const signal = this.ctx.invocation.signal
      return inbox.approve(ticket, entry => confirm(this.ctx,'原神拉表 · 保存审核后的方案',
        [entry.draftOnly?'仅保存输入。没有随附的已接纳计算结果。是否继续？':'引擎已接纳这次计算。现在将方案保存为本机会话的正式文档吗？这一步不会覆盖你打开的原文件。','来源会话　'+label(entry.session),
          '目标　'+(entry.kind === 'whiteboard' ? '白板 ' : '原生方案 ')+label(entry.targetId),
          '方案　'+label(entry.title ?? '未命名')+'（修订 '+entry.revision+'）',
          '原文件　'+(entry.currentVersion ?? '首次创建'),
          '变更字段　'+label(entry.changes?.fields?.join('、') || '无')].join('\n'),signal),signal)
    }
    returnForChanges(ticket,feedback) {
      return ownerCalculation(this.ctx,()=>inbox.returnForChanges(ticket,feedback))
    }
    abandon(ticket) {
      return ownerCalculation(this.ctx,()=>inbox.abandon(ticket,entry=>confirm(this.ctx,'原神拉表 · 放弃恢复',
        '将核对「'+label(entry.title)+'」能否证明已写入。无法证明时，将保留结果未知记录并永久停止重试此卡。已写入的文件不会撤销。是否继续？',this.ctx.invocation.signal)))
    }
    async dismiss(ticket) {
      if (!interactiveOwner(this.ctx)) return {dismissed:false,reason:'confirmation_unavailable'}
      return inbox.dismiss(ticket)
    }
    saveCopy(source,ticket,runId,filename) {
      return ownerCalculation(this.ctx,async()=>{
        if(!['input','document','result','calculation'].includes(source))return {reason:'invalid_request'}
        const read=copy=>source==='calculation'?calculations.read(ticket,runId,0,copy)
          :inbox.read(ticket,0,source==='result'?'calculated':source==='document',copy)
        return saveSelectedCopy(read,()=>pick(this.ctx,{action:'save',suggested_name:filename}))
      })
    }
    async nativeChunk(ticket,offset) {
      if (!interactiveOwner(this.ctx)) return {reason:'confirmation_unavailable'}
      try { return await inbox.read(ticket,offset,false) }
      catch(error) { return {reason:error.code ?? 'artifact_unavailable'} }
    }
    async readDocument(ticket,offset) {
      if (!interactiveOwner(this.ctx)) return {reason:'confirmation_unavailable'}
      try { return await inbox.read(ticket,offset,true) }
      catch(error) { return {reason:error.code ?? 'document_unavailable'} }
    }
    reviewResultChunk(ticket,offset) {
      return ownerCalculation(this.ctx,()=>inbox.read(ticket,offset,'calculated'))
    }
    uploadCalculation(ticket,sha256,total,offset,data) {
      return ownerCalculation(this.ctx,()=>calculations.upload(ticket,sha256,total,offset,data))
    }
    submitCalculation(ticket) { return ownerCalculation(this.ctx,()=>calculations.start(ticket)) }
    calculationStatus(ticket,runId) { return ownerCalculation(this.ctx,()=>calculations.get(ticket,runId)) }
    cancelCalculation(ticket,runId) { return ownerCalculation(this.ctx,()=>calculations.cancel(ticket,runId)) }
    calculationChunk(ticket,runId,offset) {
      return ownerCalculation(this.ctx,()=>calculations.read(ticket,runId,offset))
    }
    async preview() { return PluginView.prototype.previewComponent.call(this,'auto') }
    async previewComponent(scope) {
      if (!interactiveOwner(this.ctx)) return { available: false, reason: 'confirmation_unavailable' }
      try {
        const { planId:id, planDigest, route, steps, root, components, downloadBytes, maxDownloadBytes, requiredBytes, unpackedBytes, enoughSpace } = await updates.preview(scope)
        const planId=scope==='auto'?id:scope+':'+id
        return { available: true, planId, planDigest, route, steps, scope, root, components, downloadBytes, maxDownloadBytes, requiredBytes, unpackedBytes, enoughSpace }
      } catch (error) { return { available: false, reason: error.code ?? 'preview_failed' } }
    }
    async cancelComponentUpdate(id) {
      if (!interactiveOwner(this.ctx)) return {reason:'confirmation_unavailable'}
      try{
        return await updates.cancel(id,tx=>confirm(this.ctx,'原神拉表 · 停止更新',
          '停止准备 '+tx.target+'？已经启用的组件会保留。',this.ctx.invocation.signal))
      }catch(error){return {reason:error.code??'cancel_failed'}}
    }
    async requestComponentUpdate(planId, planDigest) {
      if (!interactiveOwner(this.ctx)) return { started: false, reason: 'confirmation_unavailable' }
      if (typeof planId !== 'string' || !/^[a-f0-9]{64}$/.test(planDigest)) return { started: false, reason: 'confirmation_stale' }
      const last=(await updates.status()).transaction
      const attempt=last&&['cancelled','failed','interrupted'].includes(last.state)?last.id:''
      const key = createHash('sha256').update(planId + '\n' + planDigest+'\n'+attempt).digest('hex')
      const signal = this.ctx.invocation.signal
      try {
        const match=/^(worker|database):(.+)$/.exec(planId)
        const transaction = await updates.start({ planId:match?.[2]??planId, scope:match?.[1]??'auto', planDigest, idempotencyKey: key },
          plan => confirm(this.ctx, '原神拉表 · 更新确认',
            [plan.repair?.length?'将重新下载损坏或缺失的组件，检查成功后再切换。':'是否安装以下更新？', ...plan.components.map(c => c.kind + '　' + (c.current ?? '未安装') + ' → ' + c.target),
              ...plan.components.filter(c=>c.copyFrom).map(c=>'将优先尝试复制 '+c.copyFrom+'。核验不符时从发行包读取。'),
              '只写入插件专用目录，不修改独立 App。','预计读取 ' + (plan.downloadBytes / 1048576).toFixed(1) + ' MiB，最多 ' + (plan.maxDownloadBytes / 1048576).toFixed(1) + ' MiB',
              '预计需要空闲空间 ' + (plan.requiredBytes / 1048576).toFixed(1) + ' MiB', '存放位置　' + plan.root].join('\n'),signal))
        return { started: true, transaction }
      } catch (error) { return { started: false, reason: error.code ?? 'install_failed' } }
    }
  }
  return new PluginView(ctx)
}
