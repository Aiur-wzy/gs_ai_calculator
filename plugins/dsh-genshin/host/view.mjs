import { createHash,randomUUID } from 'node:crypto'
import { primaryChunk as readPrimary } from './primary-preview.mjs'
import { shortcutQueue } from './shortcuts.mjs'
import { interactions } from './interactions.mjs'
import { chatSession } from './inbox.mjs'
import { decisionLabels } from './task-document.mjs'
import { pathToFileURL } from 'node:url'
import { editorRequest, pick } from './editor.mjs'

import {saveSelectedCopy} from './save-copy.mjs'
import {windowsDialog} from './windows-dialog.mjs'
import {executionStates,flowVersion,phases} from './flow/controller.mjs'

function interactiveOwner(ctx) {
  const peer = ctx.invocation?.peer
  return process.platform === 'win32' && peer?.principal?.kind === 'owner' && peer.interactions === 'answer'
}
function label(value) {
  return String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 240)
}
function approvalText(entry) {
  const kind = entry.kind==='whiteboard' ? '白板' : '原生方案'
  const action = entry.changes?.kind==='same' ? '本机正式文档内容相同，确认后将记录本次审核。'
    : entry.currentVersion===null || entry.changes?.kind==='create'
      ? '将在本机 DSH 中新建一份正式文档。'
      : '将用本次提交的内容更新本机 DSH 中已有的正式文档。'
  return [
    '要保存「'+label(entry.title || '未命名')+'」的修订 '+entry.revision+' 吗？',
    action,
    '目标'+kind+'　'+label(entry.targetId),
    ...(entry.document ? ['对话中的方案名　'+label(entry.document)] : []),
    '来源对话　'+label(entry.sourceSession ?? entry.session),
    '',
    entry.draftOnly ? '本次仅保存输入，没有随附的计算结果。'
      : '本次已有计算结果，可在「方案审核」中单独查看。保存不会重新计算。',
    '不会覆盖你打开的原文件，也不会另存到指定位置。如需独立文件，请另存副本。'
  ].join('\n')
}
function visibleFlow(flow) {
  if(!flow || !Object.hasOwn(phases,flow.phase) || typeof flow.next!=='string')return
  const view={phase:flow.phase,next:label(flow.next)}
  if(typeof flow.inputOnly==='boolean')view.inputOnly=flow.inputOnly
  if(typeof flow.overview==='string')view.overview=label(flow.overview)
  for(const k of ['calculation','handoff','checks','timing','energy'])
    if(typeof flow[k]==='string' && /^[a-z_]{1,32}$/.test(flow[k]))view[k]=flow[k]
  for(const k of ['draftRevision','previousRevision','hitCount','reportEnd'])
    if(Number.isFinite(flow[k]) && flow[k]>=0)view[k]=flow[k]
  for(const k of ['facts','observations','missing'])
    if(Array.isArray(flow[k]))view[k]=flow[k].filter(x=>typeof x==='string').slice(0,k==='facts'?3:6).map(label)
  return view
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

async function reviewRead(ctx, read) {
  const denied = reason => ({available:false,items:[],reason})
  if (!interactiveOwner(ctx)) return denied('confirmation_unavailable')
  const {signal,peer} = ctx.invocation
  const closed = () => signal?.aborted || peer.signal?.aborted
  if (closed()) return denied('assistant_disconnected')
  try {
    const reply = await read()
    return closed() ? denied('assistant_disconnected') : reply
  } catch { return denied('review_unavailable') }
}

// Only public labels cross the gateway. A stale card changes the delivery
// status, never the calculation or the user's choice of assistant mode.
function showDecision(state,decision){
  const handoff=Object.hasOwn(decisionLabels,decision)?decision:'unverified'
  const stage=decisionLabels[handoff]
  const current=state.flow
  if(current?handoff===current.handoff:handoff==='waiting_for_user')return state
  const output={...state,task:{...state.task,stage}}
  if(current){
    const next=handoff==='expired'?'这次保存请求已过期。需要保存时，请让助手核对本稿并重新送审。'
      :handoff==='returned'?'请在原对话发送「读取审核意见并继续修改」。'
      :stage+'。请到「方案审核」核对这份记录。'
    output.flow={...current,handoff,next}
    if(handoff!=='waiting_for_user'&&output.executionState==='waiting_user')output.executionState='selected_idle'
  }
  return output
}

export function registerPluginView(ctx, Service, view, updates, inbox, calculations, invoke, assistant) {
  const native=interactions()
  const shortcuts=shortcutQueue(ctx.profileContext.dir)
  ctx.on('dispose',native.dispose)
  // A Peer can change the selection it just displayed. Never reuse another
  // window's selection, or an old tab's version, even for a local owner.
  const shown = new WeakMap()
  // Native DSH chat and the embedded assistant need not show the same chat.
  // A background header read must never change the selected assistant mode.
  const headers = new WeakMap()
  function offerPreview(selection,last,revision,flow,decision){
    if(!assistant?.primaryReference||!invoke||!Number.isSafeInteger(revision)||revision<1)return
    const {sessionId,version}=selection
    const latest=assistant.primaryReference(sessionId,decision)
    if(!latest || latest.primary.revision!==revision || !latest.current())return
    const prior=last?.sessionId===sessionId && last.version===version?last.preview:null
    const keep=prior?.ref.primary===latest.primary && prior.ref.reason===latest.reason && prior.ref.current()
    const ref=keep?prior.ref:latest
    const token=keep?prior.token:randomUUID()
    const canViewResult=!ref.primary.draftHandoff && ref.primary.state==='settled' && !!ref.primary.run &&
      !['incomplete','failed','checking'].includes(flow?.calculation)
    selection.preview={token,canViewResult,ref}
    return {token,canViewResult}
  }
  async function requests(method,signal){
    const list=await invoke('desktop-editor:decisions',method,{},null,signal)
    return inbox?.requestSources?inbox.requestSources(list):list
  }
  const modes = new Set(['off','look','review','build','flow','optimize'])
  function assistantView(context,sessionId,change) {
    if(!interactiveOwner(context))return {reason:'confirmation_unavailable'}
    const {peer,signal} = context.invocation
    if(signal?.aborted || peer.signal?.aborted)return {reason:'assistant_disconnected'}
    if(!assistant)return {reason:'assistant_unavailable'}
    const window = peer.signal ?? peer
    const last = shown.get(window)
    if(!change)shown.delete(window)
    if(!chatSession(sessionId))return {reason:'assistant_session_required'}
    if(change){
      if((change.mode!=='guided' && !modes.has(change.mode)) || !Number.isSafeInteger(change.version) || change.version<0)
        return {reason:'assistant_mode_invalid'}
      if(last?.sessionId!==sessionId || last.version!==change.version)return {reason:'assistant_mode_changed'}
      if(change.mode==='flow' && !last.flow)return {reason:'assistant_mode_invalid'}
      shown.delete(window)
    }
    try {
      const state = change ? assistant.switchMode(sessionId,change.mode,change.version) : assistant.status(sessionId)
      if(state?.sessionId!==sessionId || !modes.has(state.mode) || !Number.isSafeInteger(state.version) ||
        state.version<0 || typeof state.available!=='boolean')return {reason:'assistant_unavailable'}
      const {mode,version,available,task} = state
      const supportedModes=state.flowVersion===flowVersion && Array.isArray(state.supportedModes)
        ?state.supportedModes.filter(v=>modes.has(v)||v==='guided'):undefined
      const flow=mode==='flow'?visibleFlow(state.flow):undefined
      if(mode==='flow' && (!supportedModes?.includes(mode) || !flow))return {reason:'assistant_unavailable'}
      const selection={sessionId,version,flow:supportedModes?.includes('flow')}
      if(available)shown.set(window,selection)
      // Never pass user turns, findings or a full saved task through this route.
      const summary = available && ['review','build','flow','optimize'].includes(mode) &&
        Number.isSafeInteger(task?.revision) && typeof task?.stage==='string'
        ? {revision:task.revision,stage:label(task.stage),...(task.document?{document:label(task.document)}:{})} : null
      const count=n=>Number.isSafeInteger(n)&&n>=0
      if(summary && count(task.draftRevision))summary.draftRevision=task.draftRevision
      const preview=offerPreview(selection,last,summary?.draftRevision,flow)
      if(preview)summary.preview=preview
      const check=task?.check
      if(summary && mode==='build' && state.guided===true && count(check?.draft_revision) &&
          count(check.result_revision) && ['matched','changed','unknown'].includes(check.relation)) {
        summary.check={relation:check.relation,draft_revision:check.draft_revision,result_revision:check.result_revision,
          ...(check.relation==='matched' && count(check.reported_hits)?{reported_hits:check.reported_hits}:{})}
      }
      return {sessionId,mode,version,available,...(summary?{task:summary}:{}),
        ...(available && supportedModes?{supportedModes,flowVersion,
          executionState:executionStates.includes(state.executionState)?state.executionState:'unverified'}:{}),
        ...(available && flow?{flow}:{}),
        ...(available && typeof state.guided==='boolean'?{guided:mode==='build' && state.guided}:{}),
        ...(!available?{reason:state.reason || 'assistant_unavailable'}:{})}
    } catch (error) {
      const reason = error?.code ?? error?.message
      return {reason:['assistant_busy','assistant_mode_changed','assistant_mode_invalid','assistant_session_required'].includes(reason)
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
    assistantStatus(sessionId) {
      const ctx=this.ctx
      const priorPeer=ctx.invocation?.peer
      const last=shown.get(priorPeer?.signal??priorPeer)
      const state=assistantView(ctx,sessionId)
      if(!state.available||!state.task)return state
      const pending=assistant.pendingDecision?.(sessionId)
      if(!pending)return state
      const {peer,signal}=ctx.invocation
      const window=peer.signal??peer,read=shown.get(window)
      if(last?.sessionId===sessionId && last.version===read.version && last.preview?.ref.current())
        read.preview=last.preview
      return pending.then(decision=>{
        if(signal?.aborted||peer.signal?.aborted||!interactiveOwner(ctx))return {reason:'assistant_disconnected'}
        if(read!==shown.get(window))return {reason:'assistant_mode_changed'}
        delete read.preview
        if(decision==='superseded')return assistantView(ctx,sessionId)
        const output=showDecision(state,decision)
        if(decision==='expired'||decision==='returned'){
          const preview=offerPreview(read,last,output.task?.draftRevision,output.flow,decision)
          if(preview)output.task.preview=preview
        }
        return output
      })
    }
    switchAssistantMode(sessionId,mode,expectedVersion) {
      return assistantView(this.ctx,sessionId,{mode,version:expectedVersion})
    }
    async primaryChunk(sessionId,token,source,offset) {
      const ctx=this.ctx
      if(!interactiveOwner(ctx))return {reason:'confirmation_unavailable'}
      const {peer,signal}=ctx.invocation
      const window=peer.signal??peer
      const registry=shown.get(window)?.preview?.token===token?shown:headers
      const previous=registry.get(window)?.preview
      const valid=()=>{
        const state=registry.get(window)
        return interactiveOwner(ctx) && !signal?.aborted && !peer.signal?.aborted &&
          !!token && !!previous && state?.sessionId===sessionId && state.preview?.token===token &&
          state.preview.ref===previous.ref && previous.ref.current() &&
          (source!=='result' || state.preview.canViewResult)
      }
      if(!valid())return {reason:'primary_changed'}
      const data=await readPrimary(previous.ref,source,offset,(...args)=>{
        if(!valid())throw Object.assign(new Error('primary_changed'),{code:'primary_changed'})
        return invoke(...args)
      },signal)
      return valid()?data:{reason:'primary_changed'}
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
        const changed=await updates.maintain(mode,parent,plan=>confirm(this.ctx,'原神拉表 · 组件管理',
          (mode==='move' ? '将引擎和数据库复制到以下目录，验证后切换。需要约 '+Math.ceil(plan.bytes/1048576)+' MiB。\\n'+plan.target
            :'停用本配置的自管组件？如已配置外部引擎，后续将使用外部引擎。')+
          '\\n\\n工作资料、历史记录及原文件都会保留。使用同一组件配置的窗口会一起切换。请在完成后重新打开工作台。\\n原位置　'+plan.before,signal))
        assistant?.resetChecks?.()
        return changed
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
    inbox() { return reviewRead(this.ctx,()=>inbox.list()) }
    inboxPage(offset) { return reviewRead(this.ctx,()=>inbox.list(offset)) }
    sessionReviews(sessionId) {
      const ctx=this.ctx
      return reviewRead(ctx,async()=>{
        const {signal,peer}=ctx.invocation
        const window=peer.signal??peer
        const last=headers.get(window)
        const selection={sessionId}
        // Re-rendering the same header must not interrupt a long result read.
        if(last?.sessionId===sessionId)Object.assign(selection,last)
        headers.set(window,selection)
        const current=()=>headers.get(window)===selection && !signal?.aborted && !peer.signal?.aborted
        let result
        try {
          result=await inbox.sessionReviews(sessionId)
          if(!current())return {available:false,items:[],reason:'assistant_mode_changed'}
          if(!result?.available || result.sessionId!==sessionId || !chatSession(sessionId) ||
              result.pendingCount!==0 || result.applyingCount!==0 || !assistant?.primaryReference)return result
          const decision=await assistant.pendingDecision?.(sessionId)
          if(!current()||decision==='superseded')return result
          const state=assistant.status(sessionId)
          if(!state?.available || state.sessionId!==sessionId)return result
          selection.version=state.version
          const revision=state.task?.draftRevision
          const preview=offerPreview(selection,last,revision,state.flow,decision)
          if(preview)result={...result,resume:{revision,reason:selection.preview.ref.reason,...preview}}
        }catch(error){
          // A failed optional read must not hide existing saved records.
          if(!result)throw error
        }finally{
          if(!result?.resume)delete selection.preview
        }
        return result
      })
    }
    inboxTicket(ticket) { return reviewRead(this.ctx,()=>inbox.inboxTicket(ticket)) }
    actions(){
      return ownerCalculation(this.ctx,()=>requests('action.list',this.ctx.invocation.signal))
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
      return ownerCalculation(this.ctx,()=>requests('decision.list',this.ctx.invocation.signal))
    }
    answerDecision(ticket,answer) {
      return ownerCalculation(this.ctx,async()=>{
        if(!['approved','declined'].includes(answer))return {reason:'invalid_decision'}
        const signal=this.ctx.invocation.signal
        const list=await requests('decision.list',signal)
        const item=list.items.find(row=>row.ticket===ticket)
        if(!item)return {reason:'decision_stale'}
        const title=item.kind==='publication'?'本次资料使用':'本次方案的临时修正'
        const text=[item.text,'对话　'+label(item.sourceSession??item.session),...(item.document?['文档　'+label(item.document)]:[]),'范围　'+label(item.scope||('修订 '+item.revision)),
          '你的选择为「'+(answer==='approved'?'同意':'不同意')+'」。仅记录本次决定。确认提交？'].join('\n')
        if(!await confirm(this.ctx,title,text,signal))return {reason:'confirmation_declined'}
        return invoke('desktop-editor:decisions','decision.answer',{ticket,answer},null,signal)
      })
    }
    async approve(ticket) {
      if (!interactiveOwner(this.ctx)) return {applied:false,reason:'confirmation_unavailable'}
      const signal = this.ctx.invocation.signal
      return inbox.approve(ticket, entry => confirm(this.ctx,'原神拉表 · 保存正式文档',approvalText(entry),signal),signal)
    }
    returnForChanges(ticket,feedback) {
      return ownerCalculation(this.ctx,()=>inbox.returnForChanges(ticket,feedback))
    }
    abandon(ticket) {
      return ownerCalculation(this.ctx,()=>inbox.abandon(ticket,entry=>confirm(this.ctx,'原神拉表 · 放弃恢复',
        '将核对「'+label(entry.title)+'」是否已保存为本机正式文档。无法确认时将保留结果未知记录，并停止重试此卡。已保存的文档不会撤销。是否继续？',this.ctx.invocation.signal)))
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
        assistant?.resetChecks?.()
        return { started: true, transaction }
      } catch (error) { return { started: false, reason: error.code ?? 'install_failed' } }
    }
  }
  return new PluginView(ctx)
}
