import { mountTaskReview } from '../generated/skill/dsh-task-review.mjs'
import { registerSkill } from './skill.mjs'
import { modes, editable, taskStore, documentId, validMode } from './task-store.mjs'
import { taskPort, turnIntent } from './task-evidence.mjs'
import { transition } from './task-document.mjs'
import { advice, stepPace, toolAdvice } from './workflow.mjs'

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
  if (editable(mode)) return true
  if (name==='gs_query_data') return args.view!=='publication_request'
  if (name==='gs_run') return ['get','list'].includes(args.action)
  if (name!=='gs_candidate') return true
  if (args.action==='diagnostics' && ['energy_trials','input_trials','energy_source_trial','counter_window'].includes(args.request?.view))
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
const hint={
  look:'资料问答。只查资料、指南和组件，涉及用户决策时问清再用。请勿代为修改或运行方案。',
  review:'只读复核。用 summary、progress 和 gs_review_result 核对证据，列明可疑处和缺口。如需修改请用户切到自主拉表。',
  build:'自主拉表。'+taskHint,
  optimize:'寻优。明确固定项与可调项。每个试验用独立 document，固定共同比较窗口，复核最优样本及限制。'+taskHint,
}
function policyText(entry) {
  const {mode}=entry.row
  if(mode==='off') return ''
  if(entry.planning()) return '当前仅做计划。原神拉表工具只读，待用户确认执行。'
  const parts=[hint[mode]]
  if(editable(mode)&&entry.current&&!entry.current.observedOnly) {
    parts.push('用插件完成用户要求。技能说明中独立 App 的命令不能当作插件工具。无需寻找本机 CLI、环境变量或工程文件。做多角色方案，先保存已确认的队伍再逐人查细节。查不到的时点按题意标明假设或缺口，继续完成可确定部分。')
    parts.push('单次拉表在当前会话完成。用户未要求持续任务时不另建宿主目标，送审后等待用户决定。')
    if (entry.waiting) parts.push('有操作尚待用户决定。只继续不依赖该决定的工作。')
    if (!entry.row.task?.documents.length || entry.reads>=10) parts.push(
      '按需用 gs_candidate 的 action:"guide",request:{topic:"start"} 查建队步骤。填动作查 fill，配装查 data，装备效果查 effects，回能查 energy，附着查 reactions，复核查 review。技能和配装用 gs_query_data context_summary。用 new_board、arrange 放入角色和动作后 prepare。沿用同一 document，按当前步骤查资料。')
    const flow=advice(entry)
    if(flow) parts.push(flow.suggestion)
    if (entry.stage==='已计算'||entry.stage==='已读取报告') parts.push('每次重算后用 gs_candidate progress 核对当前修订和原题。按角色对照主词条、命座加级、实际产球与回能。查错后优先修正再送审。若排除未核实来源会缺能，明确标成条件结果，说明缺口。用 gs_review_result 核实普通与特殊命中、乘区和时段。')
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
  const store=taskStore(root,config.defaultMode)
  const agents=new Map(), definitions=new Map()
  const byAgent=agent=>{const e=agents.get(agent?.id); return e?.agent===agent ? e : undefined}
  const inactive=(id,reason)=>({available:false,sessionId:id,mode:'off',version:0,reason})
  function status(id) {
    const e=agents.get(id)
    if(!e||e.child) return inactive(id,'session_unavailable')
    const {mode,version,task}=e.row
    return {available:true,sessionId:id,mode,version,...(task && ['review','build','optimize'].includes(mode) ?
      {task:{revision:task.revision,document:task.document??null,stage:task.stage}}:{})}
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
        e.disposers.push(scope.tools.register({...def,execute:(args,exec)=>{
          if(byAgent(exec.agent)!==e || version!==e.row.version) throw Error('拉表模式已变化，请按本会话当前模式重新查询可用操作。')
          return def.execute(args,exec)
        }}))
      }
      if(e.skillScope) e.dropSkill=registerSkill(e.skillScope)
    } catch(err) { unmount(e);throw err }
  }
  function switchMode(id,mode,version) {
    const e=agents.get(id)
    if (!e||e.child) throw Error('assistant_session_missing')
    if (!validMode(mode) || e.row.version!==version) throw Error('assistant_mode_changed')
    if (mode===e.row.mode) return status(id)
    e.row=store.select(id,mode,version)
    e.current=null
    e.pending=null
    e.waiting=false
    e.pace=null
    e.activity=0
    e.reads=0
    e.scoped=false
    try { apply(e) } catch(err) {
      e.row=store.select(id,'off',e.row.version)
      throw err
    }
    return status(id)
  }
  function guard(agent,name,args) {
    const e=byAgent(agent)
    if (!e || !permitted(e.row.mode,name,args) || (e.planning() && !permitted('review',name,args))) {
      return '当前会话不允许这项拉表操作。若需要修改请用户退出计划模式并选择自主拉表。'
    }
  }
  function bind(agent) {
    if(byAgent(agent)) return
    const child=agent.session?.header?.origin==='subagent'
    const e={agent,child,disposers:[],row:child ? {mode:'off',version:0} : store.load(agent.id),
      reads:0,activity:0,planning:()=>{ const plan=ctx.get?.('planMode')?.get(agent);return !!(plan?.active||plan?.pending) }}
    agents.set(agent.id,e)
    const scope=agent.ctx
    scope.effect(()=>()=>{
      if (byAgent(agent)===e) agents.delete(agent.id)
      unmount(e)
    },'Genshin per-session assistant')
    if (child) return
    const subscription=scope.inject(['skills'],child=>{
      e.skillScope=child
      if (e.row.mode!=='off' && !e.dropSkill) e.dropSkill=registerSkill(child)
      child.effect(()=>()=>{e.skillScope=null;e.dropSkill=null},'Assistant skill scope')
    })
    e.stopSkills=()=>typeof subscription==='function'?subscription():subscription.dispose()
    apply(e)
    e.listen=scope.on('agent/pre-step',async (payload,next)=>{
      if(payload.turn!==e.turn) {
        e.turn=payload.turn
        e.current=e.pending=null
        e.waiting=false
        e.activity=e.reads=0
        e.scoped=false
        e.stage=null
        if(editable(e.row.mode) && !e.planning()) {
          const intent=turnIntent(payload,e.row.task)
          const turn=intent?.active
          e.pending=intent?.pending
          if (turn) {
            e.row=store.remember(agent.id,e.row.version,turn.text,turn.message,turn.reset)
            e.current=turn
            restorePrimary(e)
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
      text:({scope})=>{const e=byAgent(scope);return e ? policyText(e) : ''},
    }))
    ctx.inject(['commands'],s=>s.commands.register({name:'gs',description:'切换本会话的原神拉表模式',
      input:{hint:'off / look / review / build / optimize'},
      handler:({agent,rawInput})=>{
        const mode=rawInput.trim()
        const old=status(agent.id)
        if(!old.available || !byAgent(agent))return {kind:'error',text:'无法切换该会话。'}
        if(mode && !validMode(mode))return {kind:'error',text:'可用 /gs off、look、review、build、optimize。'}
        const state=mode?switchMode(agent.id,mode,old.version):old
        return {kind:'success',text:'当前会话为'+modes[state.mode]+'。/gs off 关闭，look 问答，review 复核，build 自主拉表，optimize 寻优。'}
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
      for (const e of agents.values()) {e.listen?.();unmount(e);e.stopSkills?.()}
      agents.clear()
      store.close()
    },'Genshin session records')
  }
  return {status,switchMode,mount,
    add:def=>definitions.set(def.name,def),
    assert(agent,name,args,ticket) {
      const e=byAgent(agent)
      const reason=guard(agent,name,args)
      if(reason || ticket && ticket.version!==e.row.version) throw Error(reason || 'assistant_mode_changed')
      if(ticket && ticket.turn!==e.turn) throw Error('assistant_turn_changed')
      return ticket ?? {version:e.row.version,turn:e.turn}
    },
    task(agent) {
      const e=byAgent(agent)
      return {mode:e?.row.mode??'off',task:e?.row.task??null,workflow:advice(e)??null,authority:'user_text_only',acceptance_effect:'none'}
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
      if(name==='gs_candidate' && args.action==='guide' && Array.isArray(result.supported)) e.methods=result.supported
      const old=e.row.task?.records?.find(r=>r.document===(args.document??null))
      const receipt=transition(old,name,args,result)
      if(result?.state==='awaiting_user'||result?.status==='queued_for_user') e.waiting=true
      if(receipt && e.row.task) {
        e.reads=0
        try {
          e.row=store.record(agent.id,ticket.version,e.row.task,args.document,receipt)
          restorePrimary(e)
        } catch(err) {
          ctx.logger?.warn?.('assistant_task_progress_unavailable')
          if(args.action==='focus') throw err
        }
      } else e.reads++
      if(result?.document_state==='waiting_for_user' && (args.document??null)===e.primary?.document &&
        (e.primary?.run===result.run_id || result.draftOnly)) e.waiting=true
      e.activity++
      if(!e.current.observedOnly)return toolAdvice(e,name,args,result)
    },
  }
}
