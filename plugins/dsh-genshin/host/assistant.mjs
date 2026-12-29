import { mountTaskReview } from '../generated/skill/dsh-task-review.mjs'
import { registerSkill } from './skill.mjs'
import { modes, editable, taskStore, documentId, validMode } from './task-store.mjs'
import { taskPort, turnIntent } from './task-evidence.mjs'
import { draftDecision, transition } from './task-document.mjs'
import {createFlow} from './flow/checks.mjs'
import {reviewHeld} from './review-intent.mjs'
import {flowVersion,validHash} from './flow/controller.mjs'
import {draftCheck} from './draft-check.mjs'
import { advice, stepPace, toolAdvice } from './workflow.mjs'
import {validEvidenceQuery} from './flow/evidence-query.mjs'
import {pilotConfig,pilotKeys,pilotTopic,validPilotRead,pilotCapabilities} from './flow/pilot-protocol.mjs'
import {studyConfig,studyCapabilities} from './flow/study.mjs'

const lookup = ['gs_component_status','gs_read_skill','gs_query_data']
const inspect = [...lookup,'gs_candidate','gs_review_result','gs_run']
const safeAssist = new Set(('gs_hash_input gs_search_catalog gs_query_context gs_query_runtime gs_get_character_appendix_index '+
  'gs_list_appendix_categories gs_query_appendix gs_character_panel_basis gs_weapon_stats gs_reference_panel '+
  'gs_preview_attribute_recovery gs_validate_topology gs_validate_execution_bindings gs_validate_agent_materialization gs_read_context').split(' '))

export function visible(mode,name) {
  return editable(mode) || (mode==='look' ? lookup : mode==='review' ? inspect : []).includes(name)
}
export function permitted(mode,name,args={}) {
  if (!visible(mode,name)) return false
  if(name==='gs_candidate' && args.action==='diagnostics' && args.request?.view==='evidence' && pilotTopic(args.request))
    return mode==='flow' && validPilotRead(args)
  if(name==='gs_candidate' && args.action==='diagnostics' && args.request?.view==='evidence')
    return validEvidenceQuery(args.request,args.expected_revision) &&
      Object.keys(args).every(k=>['action','document','request','expected_revision'].includes(k))
  if (editable(mode)) return true
  if (name==='gs_query_data') return args.view!=='publication_request'
  if (name==='gs_run') return ['get','list'].includes(args.action)
  if (name!=='gs_candidate') return true
  if (args.action==='diagnostics' && ['energy_trials','input_trials','energy_source_trial','counter_window',
    'objective_trials','objective_draft'].includes(args.request?.view))
    return false
  if (args.action==='diagnostics' && args.request?.view==='reaction_window')
    return Object.keys(args.request).every(k=>k==='view'||k==='run_id')
  if (args.action==='research') return ['describe','list'].includes(args.request?.operation)
  if (args.action==='assist') {
    const request=args.request
    return !!request && (request.describe===true || request.name===undefined || safeAssist.has(request.name))
  }
  return ['guide','summary','progress','read','reply_page','documents','history','diagnostics','validate_board','compose','preflight','task'].includes(args.action)
}

const taskHint='gs_candidate 的 task 找回原题和各稿记录，progress 查输入、实际命中、能量与计算资格。首次写入作为主方案。另建试验副本时用 focus 标记 trial。只按真实回执报告状态。'
const coveragePolicy='复核增益以题面约定或技能规则为依据，手填窗口是待核输入。缺少独立依据时最多确认实算与输入一致，不能断言机制无误。'+
  '核对触发条件、采样时点和实算记录，能指出应生效却未计入的具体命中才报告漏算。低覆盖本身不列为疑点，不据此改稿。'+
  '用户未问覆盖或寻优且未查实差错时，省略增益复核过程和评价。只问数值时答到结果和统计口径为止，不复述逐击细节。'
const hint={
  look:'资料问答。只查资料、指南和组件，涉及用户决策时问清再用。请勿代为修改或运行方案。',
  review:'只读复核。按需用 summary、progress 和 gs_review_result 核对证据。只在用户要求改稿时提示可选自主拉表或编排拉表。'+coveragePolicy,
  build:'自主拉表。'+taskHint,
  flow:'已选编排拉表。看 flow 对照委托和主稿实算范围。试算、完整结果与审核保存分别以实际进度为准。查主要伤害时区分机制资格和额外收益，同一收益只计一次。看到 objective_check 时核实比较条件，只在题面允许时采纳并复算，原稿未经自动修改。'+taskHint,
  optimize:'寻优。明确固定项与可调项。每个试验用独立 document，固定共同比较窗口，复核最优样本及限制。'+taskHint,
}
function policyText(entry,support) {
  const {mode}=entry.row
  if(mode==='off') return ''
  if(entry.planning()) return (entry.flow?'已选编排拉表。':'')+'当前仅做计划。原神拉表工具只读，待用户确认执行。'
  if(entry.flow && entry.current?.reviewOnly){
    const view=entry.flow.instruction()
    return '已选编排拉表。本次只核对并送审已有主稿。'+(view.phase==='deliver'?view.next:
      '用 gs_candidate task 和 progress 核对修订和运行，按审核回执说明保存状态。若需改稿或重算，先告知用户。')
  }
  const parts=[mode==='flow' && support.reminders ?
    '已选编排拉表。按题面分清固定项和可调项，在允许范围内争取更优。flow 只描述主稿，assistance 如有则说明本次读取对象。'+
    '用 task 核对原题、summary 查版本、progress 查本稿实算。按实际命中与扣能核实关键收益，同一效果只计一次。'+
    '换配先核对比较条件，采用改动须复算。试算、审核、保存各看对应回执。':hint[mode]]
  if(editable(mode)&&entry.current&&!entry.current.observedOnly) {
    parts.push('用插件完成用户要求。技能说明中独立 App 的命令不能当作插件工具。无需寻找本机 CLI、环境变量或工程文件。做多角色方案，先保存已确认的队伍再逐人查细节。查不到的时点按题意标明假设或缺口，继续完成可确定部分。')
    parts.push('单次拉表在当前会话完成。用户未要求持续任务时不另建宿主目标，送审后等待用户决定。')
    if (entry.waiting) parts.push('有操作尚待用户决定。只继续不依赖该决定的工作。')
    if (!entry.row.task?.documents.length || entry.reads>=10) parts.push(
      '按需用 gs_candidate 的 action:"guide",request:{topic:"start"} 查建队步骤。填动作查 fill，配装查 data，装备效果查 effects，回能查 energy，附着查 reactions，复核查 review。技能和配装用 gs_query_data context_summary。用 new_board、arrange 放入角色和动作后 prepare。沿用同一 document，按当前步骤查资料。')
    const flow=advice(entry)
    const view=entry.flow?.instruction()
    if(view)parts.push(...[view.overview,view.next,...(view.facts??[])].filter(Boolean))
    if(flow && (!view || view.phase==='draft')) parts.push(flow.suggestion)
    if (!view && (entry.stage==='已计算'||entry.stage==='已读取报告')) parts.push('送审前用 gs_candidate progress 核对当前修订和原题。如有同类命中对照，按来源核实适用条件。对照主词条、命座加级、产球与回能。确认差错后修订复算。若排除未核实来源会缺能，明确标成条件结果，说明缺口。用 gs_review_result 核实普通与特殊命中、乘区和时段。')
    // Handoff ends the work instructions but the final answer still describes this run.
    if(entry.primary?.state==='settled') parts.push(coveragePolicy)
  }
  return parts.join('\n')
}

function restorePrimary(entry) {
  const task=entry.row.task
  const primary=task?.records?.find(r=>r.role==='primary')
  entry.scoped=!!primary
  entry.session=primary?documentId(entry.agent.id,primary.document??undefined):undefined
  entry.stage=primary?.stage
  entry.primary=primary
}
export function createAssistant(ctx,domain,root,config={}) {
  const pilots=pilotConfig(config.flowPilots)
  const study=studyConfig(config.flowStudy)
  if(config.flowStudy!==undefined && !study)ctx.logger?.warn?.('assistant_invalid_flow_study')
  const enabled=pilots && Object.values(pilots).some(Boolean)?pilots:undefined
  if(config.flowPilots!==undefined && !pilots)ctx.logger?.warn?.('assistant_invalid_flow_pilots')
  const support=Object.freeze(Object.fromEntries(['scope','comparison','evidence','reminders']
    .map(key=>[key,config.flowSupport?.[key]===true])))
  // A pinned experiment must distinguish an explicit false from a missing key.
  // Keep the legacy runtime defaults for ordinary sessions.
  const reportSupport=pilots
    ? config.flowSupport && typeof config.flowSupport==='object' && !Array.isArray(config.flowSupport) &&
      Object.keys(config.flowSupport).length===Object.keys(support).length &&
      Object.keys(support).every(k=>Object.hasOwn(config.flowSupport,k) && typeof config.flowSupport[k]==='boolean')
    : Object.values(support).some(Boolean)
  const initialGuided=config.defaultMode==='guided'
  const store=taskStore(root,initialGuided?'build':config.allowFlow===false && config.defaultMode==='flow'?'off':config.defaultMode)
  const agents=new Map(), definitions=new Map()
  const byAgent=agent=>{const e=agents.get(agent?.id); return e?.agent===agent ? e : undefined}
  function activePilots(agent) {
    const e=byAgent(agent)
    return enabled && e?.flow && !e.child && e.current && !e.current.observedOnly &&
      !e.current.reviewOnly && !e.planning() && !e.waiting?enabled:undefined
  }
  const supportedModes=Object.freeze([...Object.keys(modes),'guided'].filter(k=>k!=='flow'||config.allowFlow!==false))
  function activeStudy(agent) {
    if(study && (study.mechanics || study.followup) && activePilots(agent))return study
  }
  function skillStudy(agent) {
    const e=byAgent(agent)
    if(study && e?.flow && !e.child && !e.waiting && !e.planning() &&
        !e.current?.observedOnly && !e.current?.reviewOnly)return study
  }
  function skillPilots(agent) {
    const e=byAgent(agent)
    if(!enabled || !e?.flow || e.child || e.waiting || e.planning() || e.current?.observedOnly || e.current?.reviewOnly)return
    const found=pilotCapabilities(domain.runtimeIdentity?.())
    if(found)return Object.fromEntries(Object.keys(enabled).map(k=>[k,enabled[k] && found[k]]))
  }
  function selectStrategy(e) {
    e.flow?.reset()
    const strategy=e.row.mode==='flow'?createFlow(e,domain,()=>byAgent(e.agent)===e && e.flow===strategy,
      undefined,config.flowSupport):null
    e.flow=strategy
  }
  function modeReceipt(agent) {
    const e=byAgent(agent)
    if(!e || e.child)return
    return {sessionId:e.agent.id,mode:e.row.mode,version:e.row.version,flowVersion,guided:e.guided,
      ...(e.flow && reportSupport?{flowSupport:support}:{}),
      ...(e.flow && pilots?{flowPilots:pilots,flowPilotCapabilities:pilotCapabilities(domain.runtimeIdentity?.())}:{}),
      ...(e.flow && !pilots && config.flowPilots!==undefined?{flowPilotsStatus:'invalid'}:{}),
      ...(e.flow && study?{flowStudy:study,flowStudyCapabilities:studyCapabilities(domain.runtimeIdentity?.(),pilots,study)}:{}),
      ...(e.flow && !study && config.flowStudy!==undefined?{flowStudyStatus:'invalid'}:{}),
      executionState:e.flow?.execution()??(e.planning()?'read_only':e.current?'active':'selected_idle')}
  }
  const inactive=(id,reason)=>({available:false,sessionId:id,mode:'off',version:0,reason})
  function status(id) {
    const e=agents.get(id)
    if(!e||e.child) return inactive(id,'session_unavailable')
    const {mode,task}=e.row
    const primary=task?.records?.find(r=>r.role==='primary')
    const check=e.guided && e.check.show()
    return {available:true,...modeReceipt(e.agent),supportedModes:e.flow && !supportedModes.includes('flow')?[...supportedModes,'flow']:supportedModes,
      ...(e.flow?{flow:{...e.flow.status(),inputOnly:!!primary?.draftHandoff}}:{}),
      ...(task && (mode==='review'||editable(mode)) ?
      {task:{revision:task.revision,document:task.document??null,stage:task.stage,
        ...(Number.isSafeInteger(primary?.revision)?{draftRevision:primary.revision}:{}),
        ...(check?{check}:{})}}:{})}
  }
  // A terminal decision can be newer than the stored agent task. Remember
  // only a verified projection of that exact record, never the review payload.
  const observedDecisions=new WeakMap()
  let decisionRead=0
  // Private to the owner view. Neither a chat message nor a browser supplies
  // a document, run or decision. A preview cannot renew a review ticket.
  function primaryReference(id,decision) {
    const e=agents.get(id)
    if(!e || e.child || e.agent.status!=='idle' || (!editable(e.row.mode)&&e.row.mode!=='review'))return
    const {primary,session,row}=e
    if(!session || !primary || primary.role!=='primary' || !validHash(primary.sha) ||
       !Number.isSafeInteger(primary.revision) || primary.revision<1 ||
       session!==documentId(id,primary.document??undefined) ||
       !row.task?.records?.includes(primary))return
    const stored=primary.draftHandoff??primary.handoff
    const pending=stored==='waiting_for_user'
    const reason=pending?decision:stored??'draft'
    if(reason==='draft'){
      if(primary.submitted||stored)return
    }else if(reason!=='expired' && reason!=='returned')return
    const observation=observedDecisions.get(primary)
    const verified=()=>!pending || (observation?.decision===reason &&
      observedDecisions.get(primary)?.epoch===observation.epoch)
    if(!verified())return
    return {session,primary,reason,current:()=>agents.get(id)===e && e.agent.status==='idle' &&
      e.row===row && e.primary===primary && e.session===session && verified()}
  }
  function unmount(e) {
    e.dropSkill?.()
    e.dropSkill=null
    for(const dispose of e.disposers.splice(0).reverse()) dispose()
  }
  function apply(e) {
    unmount(e)
    const {mode}=e.row
    if(mode==='off')return
    const scope=e.agent.ctx
    try {
      for (const def of definitions.values()) if (visible(mode,def.name)) {
        const version=e.row.version
        const description=editable(mode)?def.description:({
          gs_candidate:'只读查看同一份方案。用 guide 查诊断写法，summary、progress 查修订与结果，diagnostics 查来源。reaction_window 仅可指定 view 和 run_id。',
          gs_run:'list 找到已有运行，get 传 run_id 读取状态。',
          gs_query_data:'查当前数据库、角色、装备和附录。技能与装备按 context_summary 的 next 在顶层传 item 和 page。角色附录按 character_appendices 的 next_request 续读。星月资格用 qualification。未上线或未知资料须先询问用户。'
        }[def.name]??def.description)
        e.disposers.push(scope.tools.register({...def,description,execute:(args,exec)=>{
          if(byAgent(exec.agent)!==e || version!==e.row.version) throw Error('拉表模式已变化，请按本会话当前模式重新查询可用操作。')
          return def.execute(args,exec)
        }}))
      }
      if(e.skillScope) e.dropSkill=registerSkill(e.skillScope,()=>readingMode(e),support,()=>skillPilots(e.agent),()=>skillStudy(e.agent))
    } catch(err) { unmount(e);throw err }
  }
  function switchMode(id,mode,version) {
    const e=agents.get(id)
    if (!e||e.child) throw Error('assistant_session_missing')
    const guided=mode==='guided'
    if(guided)mode='build'
    if (!validMode(mode) || e.row.version!==version) throw Error('assistant_mode_changed')
    if (mode===e.row.mode && guided===e.guided) return status(id)
    if(mode==='flow' && !supportedModes.includes(mode))throw Error('assistant_mode_invalid')
    if(e.agent.status==='running' && (guided || mode==='flow' || e.flow && editable(mode)))throw Error('assistant_busy')
    const previous=e.row.mode,wasGuided=e.guided
    e.row=store.select(id,mode,version)
    e.check.reset()
    e.guided=guided
    e.current=null
    e.pending=null
    e.waiting=false
    e.pace=null
    e.activity=0
    e.reads=0
    e.scoped=false
    selectStrategy(e)
    restorePrimary(e)
    try { apply(e) } catch(err) {
      e.guided=wasGuided
      e.row=store.select(id,previous,e.row.version)
      selectStrategy(e)
      try { apply(e) } catch {
        e.guided=false
        e.row=store.select(id,'off',e.row.version)
        selectStrategy(e)
      }
      throw err
    }
    return status(id)
  }
  function readingMode(e) {
    return e.row.mode==='look' ? 'look' : e.planning() ? 'review' : e.row.mode
  }
  // Explicit experiment flags historically also enabled manual evidence
  // reads in build/review. Public flow defaults must not widen those modes.
  const noSupport=Object.freeze({})
  function readingSupport(agent) {
    return config.scopedFlowSupport && !byAgent(agent)?.flow ? noSupport : support
  }
  function guard(agent,name,args) {
    const e=byAgent(agent)
    if(name==='gs_candidate' && args?.action==='task' && args?.request?.view==='action_sources' &&
       !activePilots(agent)?.actions)return '当前无法单查动作定位键。可用 task 读取原文。'
    if(name==='gs_query_data' && args?.view==='counter_origins' && Object.hasOwn(args.request??{},'examples') &&
       (!activePilots(agent)?.sources || args.request.examples!==true))
      return '计数样例仅在已开启来源核对的编排委托中可用。去掉 examples 可读原目录。'
    if(name==='gs_candidate' && args?.action==='diagnostics' && args.request?.view==='evidence' &&
       visible(e?.row.mode,name)) {
      if(pilotTopic(args.request)){
        if((Object.hasOwn(args.request,'effects') && !activeStudy(agent)?.mechanics) ||
           (Object.hasOwn(args.request,'probe') && !activeStudy(agent)?.followup))
          return '当前委托未启用这项扩展核对。去掉扩展字段，用原有证据页或 progress 查当前稿。'
        if(!activePilots(agent)?.[pilotKeys[args.request.topic]])
          return '该核对仅供已启用对应能力的编排委托使用。可继续查 progress、summary 或原报告。'
        if(!validPilotRead(args))return '请用 guide 的 review 查核对格式。expected_revision 放在顶层，续页原样使用 next。'
      }else if(!readingSupport(agent).evidence)return '当前插件未启用证据查询。可用 progress、summary 或已有运行报告核对。'
      if(!permitted(e.row.mode,name,args))return 'evidence 只查当前稿声明或已记录的实算。用 guide 的 review 查本版可用字段，续页带 expected_revision，limit 取 1 到 8。'
    }
    const statusOnly=name==='gs_review_handoff' && ['status','action_status'].includes(args.action)
    if(e?.flow && e.current?.reviewOnly && !statusOnly && !permitted('review',name,args) &&
       !(name==='gs_review_handoff' && ['submit','draft'].includes(args.action??'submit')))
      return '本次只核对并送审已有主稿，尚未收到改稿或重算的委托。'
    if(e?.flow && name==='gs_review_handoff' && !statusOnly && reviewHeld(e.row.task) &&
      ['submit','draft'].includes(args.action??'submit'))return '用户要求只保留候选，未送审。'
    if(e?.flow && (!e.current || e.current.observedOnly) && !statusOnly && !permitted('review',name,args))
      return '编排拉表尚无本轮执行委托。可继续查资料和报告，收到用户执行要求后再处理。'
    if (!e || !permitted(e.row.mode,name,args) || (e.planning() && !permitted('review',name,args))) {
      if(e && visible(e.row.mode,'gs_candidate') && name==='gs_candidate' && args.action==='diagnostics' &&
          args.request?.view==='reaction_window')
        return '当前仅可观察反应窗口。沿用原文档和运行，request 只传 view 和已有的 run_id。筛选条件尚未执行。'
      return '当前会话不允许这项拉表操作。若需要修改请用户退出计划模式并选择自主或编排拉表。'
    }
  }
  function bind(agent) {
    if(byAgent(agent)) return
    const child=agent.session?.header?.origin==='subagent'
    const e={agent,child,disposers:[],row:child ? {mode:'off',version:0} : store.load(agent.id),
      reads:0,activity:0,planning:()=>{ const plan=ctx.get?.('planMode')?.get(agent);return !!(plan?.active||plan?.pending) }}
    e.guided=!child && initialGuided && e.row.version===0 && !e.row.task
    e.order=0
    e.check=draftCheck(e,domain,()=>byAgent(agent)===e)
    agents.set(agent.id,e)
    selectStrategy(e)
    restorePrimary(e)
    const scope=agent.ctx
    scope.effect(()=>()=>{
      e.check.reset()
      e.flow?.reset()
      if (byAgent(agent)===e) agents.delete(agent.id)
      unmount(e)
    },'Genshin per-session assistant')
    if (child) return
    const subscription=scope.inject(['skills'],child=>{
      e.skillScope=child
      if (e.row.mode!=='off' && !e.dropSkill) e.dropSkill=registerSkill(child,()=>readingMode(e),support,()=>skillPilots(e.agent),()=>skillStudy(e.agent))
      child.effect(()=>()=>{e.skillScope=null;e.dropSkill=null},'Assistant skill scope')
    })
    e.stopSkills=()=>typeof subscription==='function'?subscription():subscription.dispose()
    apply(e)
    e.listen=scope.on('agent/pre-step',async (payload,next)=>{
      if(payload.turn!==e.turn) {
        e.check.reset()
        e.flow?.reset()
        e.turn=payload.turn
        e.current=e.pending=null
        e.waiting=false
        e.activity=e.reads=0
        e.methods=undefined
        e.features=undefined
        e.scoped=false
        e.stage=null
        if(editable(e.row.mode) && !e.planning()) {
          const intent=turnIntent(payload,e.row.task)
          const turn=intent?.active??(e.flow?intent?.review:undefined)
          e.pending=intent?.pending
          if(e.flow && intent?.hold){
            // A standalone refusal changes the handoff only. No write mandate.
            e.row=store.remember(agent.id,e.row.version,intent.hold.text,intent.hold.message,false)
          }
          if (turn) {
            e.row=store.remember(agent.id,e.row.version,turn.text,turn.message,turn.reset)
            e.current=turn
            restorePrimary(e)
            if(e.flow && e.primary && !e.primary.submitted)await e.flow.resume(payload.signal)
          }
        }
      }
      stepPace(e,payload.step)
      return next()
    },{prepend:true})
  }
  function mount() {
    ctx.tools.guard(exec=>definitions.has(exec.name)?guard(exec.agent,exec.name,exec.arguments):undefined)
    ctx.inject(['systemPrompt'],s=>s.systemPrompt.context({
      name:'genshin:assistant-mode',order:305,required:false,interpolate:false,
      text:({scope})=>{const e=byAgent(scope);return e ? policyText(e,support) : ''},
    }))
    ctx.inject(['commands'],s=>s.commands.register({name:'gs',description:'切换本会话的原神拉表模式',
      input:{hint:'off / look / review / build / flow / guided / optimize'},
      handler:({agent,rawInput})=>{
        const mode=rawInput.trim()
        const old=status(agent.id)
        if(!old.available || !byAgent(agent))return {kind:'error',text:'无法切换该会话。'}
        if(mode && mode!=='guided' && !validMode(mode))return {kind:'error',text:'可用 /gs off、look、review、build、flow、guided、optimize。'}
        if(mode==='flow' && !old.supportedModes.includes('flow'))return {kind:'error',text:'当前插件已暂停新建编排。'}
        if(mode && mode!==old.mode && agent.status==='running' && (mode==='flow'||old.mode==='flow' && editable(mode)))
          return {kind:'error',text:'请先停止或结束当前任务，再切换拉表方式。'}
        if(mode==='guided' && !old.guided && agent.status==='running')return {kind:'error',text:'请在本轮结束后再开启自动核稿。'}
        const state=mode?switchMode(agent.id,mode,old.version):old
        return {kind:'success',text:'当前会话为'+modes[state.mode]+(state.guided?'（自动核稿）':'')+'。/gs off 关闭，look 问答，review 复核，build 自主拉表，flow 编排拉表，guided 自主拉表并自动核稿，optimize 寻优。'}
      }}))
    ctx.on('agent/created',async({agent})=>{ bind(agent) })
    // DSH can enable a plugin after loading a session. Replay the documented
    // creation hook for that case, not the contents of an earlier turn.
    const bound=new WeakSet()
    const events={
      get:key=>ctx.get?.(key),
      on(name,register){
        for(const e of agents.values()) void register({agent:e.agent}).catch(()=>ctx.logger?.warn?.('assistant_review_load_failed'))
        return ctx.on(name,register)
      },
    }
    for (const agent of ctx.get?.('agents')?.list() ?? []) bind(agent)
    mountTaskReview(events,{port:taskPort(domain,byAgent),eligible:agent=>{
        if (bound.has(agent) || agent.session?.header?.origin==='subagent') return false
        bound.add(agent)
        return true
      },
      onDiagnostic:({code})=>ctx.logger?.debug?.('Genshin assistant review %s',code)})
    ctx.effect(()=>()=>{
      for (const e of agents.values()) {e.check.reset();e.flow?.reset();e.listen?.();unmount(e);e.stopSkills?.()}
      agents.clear()
      store.close()
    },'Genshin session records')
  }
  // The authoritative inbox can change while a chat is idle or closed. Only
  // project the exact reviewed input. A matching title or revision is not enough.
  function decisionFor(p,result){
    if(!p || !result?.run_id || p.revision!==result.revision)return
    if(p.draftHandoff || result.draftOnly)return p.draftHandoff?draftDecision(p,result):undefined
    if(!p.handoff || !result.input_sha256 || p.run!==result.run_id || p.sha!==result.input_sha256)return
    return transition(p,'gs_review_handoff',{action:'status',run_id:p.run},result)
  }
  function pendingDecision(id){
    const e=agents.get(id),p=e?.primary
    if(!p || e.child || !e.session || !domain.reviewStatus ||
        !(editable(e.row.mode)||e.row.mode==='review') ||
        !['waiting_for_user','applying'].includes(p.draftHandoff??p.handoff))return
    const {session,row}=e
    const sequence=++decisionRead
    // Keep this read independent of the worker, agent and task store. In
    // particular, expiry must not advance the task or re-submit the review.
    return (async()=>{
      let result
      try {result=await domain.reviewStatus(session,p.draftHandoff?'draft-'+p.revision:p.run)}
      catch { /* No authority to infer success or failure from a read error. */ }
      if(agents.get(id)!==e || e.row!==row || e.primary!==p || e.session!==session)return 'superseded'
      // The native and embedded views can read the same card concurrently.
      // Never let an older reply revoke or revive a more recent observation.
      const prior=observedDecisions.get(p)
      if(prior && prior.sequence>sequence)return prior.decision
      const receipt=decisionFor(p,result)
      const decision=receipt?.draftHandoff??receipt?.handoff??'unverified'
      const epoch=prior?.decision===decision?prior.epoch:sequence
      observedDecisions.set(p,{sequence,decision,epoch})
      return decision
    })()
  }
  function syncReview(session,result) {
    if(!result?.run_id)return
    for(const e of agents.values()){
      const p=e.primary
      if(e.child || e.session!==session || !p || (p.draftHandoff??p.handoff)===result.document_state)continue
      const receipt=decisionFor(p,result)
      if(!receipt)continue
      e.row=store.record(e.agent.id,e.row.version,e.row.task,p.document,receipt)
      e.waiting=(receipt.draftHandoff??receipt.handoff)==='waiting_for_user'
      restorePrimary(e)
    }
  }
  return {status,switchMode,mount,modeReceipt,syncReview,pendingDecision,primaryReference,
    support,readingSupport,
    sameTurn(agent,turn) {
      const e=byAgent(agent)
      return !!e && e.turn===turn && !!e.current && !e.planning()
    },
    // A short-lived view for the tool currently being assembled. No raw task
    // text, ticket, plan body or other session can reach the tool response.
    supportState(agent,ticket,document) {
      const e=byAgent(agent)
      if(!e || !e.flow || ticket?.flow!==e.flow || e.row.version!==ticket.version ||
          ticket.turn!==e.turn || !e.current || e.current.observedOnly || e.planning())return
      const key=document??null
      const records=(e.row.task?.records??[]).filter(r=>r.document===key || r.role==='primary')
      return {row:{task:{records}},primary:e.primary}
    },
    resetChecks(){for(const e of agents.values())if(e.current){e.check.invalidate();e.flow?.invalidate()}},
    readingMode:agent=>readingMode(byAgent(agent)),
    allows:(agent,name,args)=>!guard(agent,name,args),
    activePilots,
    activeStudy,
    skillStudy,
    skillPilots,
    readOnly:(name,args)=>name==='gs_candidate' && validPilotRead(args) || permitted('review',name,args),
    add:def=>definitions.set(def.name,def),
    assert(agent,name,args,ticket) {
      const e=byAgent(agent)
      const reason=guard(agent,name,args)
      if(reason || ticket && ticket.version!==e.row.version) throw Error(reason || 'assistant_mode_changed')
      if(ticket && ticket.flow && ticket.flow!==e.flow) throw Error('assistant_mode_changed')
      if(ticket && ticket.turn!==e.turn) throw Error('assistant_turn_changed')
      if(ticket)return ticket
      const issued={version:e.row.version,turn:e.turn}
      if(e.flow){issued.flow=e.flow;issued.order=++e.order}
      if(e.guided) {
        issued.order=++e.order
        e.check.capture(issued)
      }
      return issued
    },
    unconfirmed(agent,ticket,document) {
      const e=byAgent(agent)
      if(e && ticket.version===e.row.version && ticket.turn===e.turn &&
          e.primary?.document===(document??null)){e.check.invalidate();e.flow?.invalidate()}
    },
    supplement(agent,ticket,signal,suggest) {
      return byAgent(agent)?.check.supplement(ticket,signal,suggest)
    },
    task(agent) {
      const e=byAgent(agent)
      return {mode:e?.row.mode??'off',task:e?.row.task??null,workflow:e?.flow?null:advice(e)??null,authority:'user_text_only',acceptance_effect:'none'}
    },
    focus(agent,role) {
      const e=byAgent(agent)
      if(!e?.current || !editable(e.row.mode) || !['primary','trial','comparison'].includes(role))
        throw Error('focus 仅在用户当前执行任务内可用。填 request.role 为 primary、comparison 或 trial。')
      return {role,acceptance_effect:'none',writes_input:false}
    },
    update(agent,ticket,name,args,result) {
      const e=byAgent(agent)
      if(!e||e.row.version!==ticket.version||ticket.turn!==e.turn) return
      // A question can lead to an explicitly requested edit. Bind the turn
      // to an acknowledged mutation only. This grants no execution intent.
      if(!e.current && e.pending && editable(e.row.mode) && !e.planning() && name==='gs_candidate' &&
          !['preflight','focus','read','progress','summary'].includes(args.action)) {
        const head=transition(undefined,name,args,result)
        if(head && Number.isSafeInteger(head.revision) && head.revision>0) {
          const turn=e.pending
          try {
            e.row=store.remember(agent.id,e.row.version,turn.text,turn.message,turn.reset)
            e.current={...turn,observedOnly:true}
            e.pending=null
            restorePrimary(e)
          } catch { ctx.logger?.warn?.('assistant_task_progress_unavailable') }
        }
      }
      if(!e.current)return
      if(name==='gs_candidate' && args.action==='guide' && Array.isArray(result.supported)) {
        e.methods=result.supported
        e.features=Array.isArray(result.features)?result.features:undefined
      }
      const old=e.row.task?.records?.find(r=>r.document===(args.document??null))
      if(e.flow && name==='gs_calculate' && args.plan)return
      if(e.flow && name==='gs_run' && (!old?.run || old.run!==result.run_id))return
      const submitting=(e.guided || e.flow) && name==='gs_calculate' && old?.role==='primary' && !!result?.run_id
      if(submitting && !e.check.acceptSubmit(ticket))return
      const normalized=e.flow && name==='gs_run' && args.action==='cancel'?{...args,action:'get'}:args
      const receipt=name==='gs_review_handoff' && result.draftOnly
        ?(args.action==='draft'||old?.draftHandoff?draftDecision(old,result):undefined)
        :transition(old,name,normalized,result,submitting)
      let recorded=false
      if(result?.state==='awaiting_user'||result?.status==='queued_for_user') e.waiting=true
      if(receipt && e.row.task) {
        e.reads=0
        try {
          e.row=store.record(agent.id,ticket.version,e.row.task,args.document,receipt)
          restorePrimary(e)
          recorded=true
        } catch(err) {
          e.check.invalidate()
          e.flow?.invalidate()
          ctx.logger?.warn?.('assistant_task_progress_unavailable')
          if(args.action==='focus') throw err
        }
      } else e.reads++
      if(result?.document_state==='waiting_for_user' && (args.document??null)===e.primary?.document &&
        (e.primary?.run===result.run_id || result.draftOnly)) e.waiting=true
      if(e.flow && name==='gs_review_handoff' && args.action==='status' &&
         (result.run_id===e.primary?.run || result.draftOnly && recorded && (args.document??null)===e.primary?.document) &&
         result.document_state && result.document_state!=='waiting_for_user')e.waiting=false
      e.activity++
      if(e.guided)e.check.observe(ticket,name,args,result,recorded)
      if(e.flow)ticket.recorded=recorded
      if(!e.current.observedOnly && (!e.flow || !e.primary?.run))return toolAdvice(e,name,args,result)
    },
  }
}
