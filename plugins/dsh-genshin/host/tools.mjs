import { setTimeout as delay } from 'node:timers/promises'
import { documentId, editable } from './task-store.mjs'
import { readSkill } from './skill.mjs'
import { attachDraftCheck, candidatePage, replyPages } from './reply-pages.mjs'
import { reviewPages } from './review-pages.mjs'
import { observedPlans } from './observed-plans.mjs'
import { readPlanFile } from './plan-file.mjs'
import { candidateGuide } from './guide.mjs'
import { summarizeContext } from './data-summary.mjs'
import { publicationArgs, selectReaction, selectRegistry } from './data-selection.mjs'
import { panelChoices } from './panel-choices.mjs'
import { fillRetry } from './fill-retry.mjs'
import { hostTurns, reviewFinding, reviewSubmission } from './task-evidence.mjs'
import { operationFailure, recoveryHint, splitEvidence, withEvidence } from './knowledge.mjs'
import { addAdvice } from './flow/core-review.mjs'
import {attachChoice} from './flow/choices.mjs'
import {beginAssistance,finishAssistance} from './flow/assistance.mjs'
import {supportsEvidence,validEvidenceQuery} from './flow/evidence-query.mjs'
import {counterEnabled,finishPilotPage,pilotTopic,supportsPilot,supportsProbe,taskSources,validPilotRead} from './flow/pilot-protocol.mjs'
import {resolveProbe,requirementsIdentity} from './flow/requirements.mjs'
import {validHash} from './flow/controller.mjs'
import {pilotParams,splitPilots} from './flow/pilot-capture.mjs'
import {supportsMechanics} from './flow/study.mjs'
import {lostReply,operationIntent,trackDelivery} from './flow/operations.mjs'
import {verifiedEvidencePage} from './flow/scope.mjs'

const string = { type: 'string' }
const integer = { type: 'integer' }
const object = { type: 'object', additionalProperties: true }
const choice = values => ({ type: 'string', enum: values })
const reviewGuide = 'references/app-mechanics/review/tool-contract.json'

// Read the composer's frozen projection, not an editable copy of the plan.
// The same revision check guards the entire projection. Long lists use the
// existing immutable reply_page cache rather than recomposing each page.
async function effectRequirements(params, invoke) {
  const {expected_revision:expected,request}=params
  if(Object.keys(params).some(k=>!['expected_revision','request'].includes(k)) ||
      Object.keys(request).some(k=>!['view','binding_id'].includes(k)) ||
      (Object.hasOwn(request,'binding_id') && (typeof request.binding_id!=='string'||!request.binding_id.trim())) ||
      (expected!==undefined&&(!Number.isSafeInteger(expected)||expected<0))) {
    throw Error('effect_requirements 仅查当前草稿。可传 expected_revision 和 request.binding_id。历史运行请单独按 run_id 查。')
  }
  const snapshot=await invoke('candidate.inspect',{action:'compose'})
  if(expected!==undefined && snapshot.revision!==expected)
    throw Error('stale_revision：当前修订为 '+snapshot.revision+'。请用 summary 核对最新输入。')
  const {revision,input_sha256,result}=snapshot
  const report=result?.data
  if(result?.code!==0 || snapshot.writes!==false || !Array.isArray(report?.effect_requirements))
    throw Error('当前草稿未取得效果清单。请用 gs_candidate 的 compose 查看完整组合报告及错误。')
  const all=report.effect_requirements
  const rows=request.binding_id===undefined ? all : all.filter(row=>row.binding_id===request.binding_id)
  if(request.binding_id!==undefined && rows.length!==1)
    throw Error('当前修订没有唯一匹配的 binding_id。省略该字段核对清单。')
  return {revision,input_sha256,writes:false,view:'effect_requirements',state:report.state,
    total:all.length,returned:rows.length,
    scope:'当前组合报告的来源要求，含已处理项。proposed_binding 是待核模板。对照现有绑定、真实收益、条件与范围后分项处理，再做预检。',
    effect_requirements:rows}
}

function databaseId(value,path) {
  const number=typeof value==='string'&&/^[1-9][0-9]*$/.test(value)?Number(value):value
  if(!Number.isSafeInteger(number)||number<1)throw Error(path+' 需要数据库整数编号。请用 search 或 catalog 定位。')
  return number
}
function readableContext(request) {
  if(!request || Array.isArray(request) || typeof request!=='object')throw Error('context 的 request 对象请提供 characters、weapons 或 artifact_sets 数组。')
  if(Object.hasOwn(request,'skills'))
    throw Error('skills 属于角色的 sections。请用 view="context_summary"，request.characters 传角色对象数组，每项含角色整数 id、levels 和 sections=["skills"]。技能编号不能代替角色编号。')
  const copy={...request}
  for(const collection of ['characters','weapons','artifact_sets']){
    if(!Array.isArray(copy[collection])) continue
    copy[collection]=copy[collection].map((item,i)=>{
      if(collection==='artifact_sets'&&item&&(Object.hasOwn(item,'count')||Object.hasOwn(item,'set_id')))
        throw Error('查询用 artifact_sets['+i+']={id,sections:["artifact_set","effects"]}。省略 set_thresholds 查各档，指定档位可传 set_thresholds:[2,4]。set_id 和 count 用于配装。')
      if(collection==='characters' && Array.isArray(item?.sections) &&
          item.sections.some(s=>s==='constellations'||s==='passives')){
        // These are the raw collection names in the context contract. Keep
        // extra_info intact, including subskills and the original pointers.
        const sections=item.sections.map(s=>s==='constellations'?'talents':s==='passives'?'extra_info':s)
        item={...item,sections:[...new Set(sections)]}
      }
      if(typeof item?.id!=='string')return item
      return {...item,id:databaseId(item.id,collection+'['+i+'].id')}
    })
  }
  return copy
}
const output = {
  schema: object,
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}
export function registerTools(ctx, domain, assistant) {
  const readingSupport=agent=>assistant?.readingSupport?.(agent)??assistant?.support
  const facts = new WeakMap(), latest = new WeakMap(), recent = new WeakMap()
  const inputs = observedPlans(ctx)
  const replies = replyPages()
  const panels = panelChoices()
  const runFill = fillRetry()
  ctx.inject(['systemPrompt'], child => child.systemPrompt.context({
    name: 'genshin:official-work', order: 310, required: false, interpolate: false,
    text: ({ scope }) => {
      const fact=facts.get(scope)
      if(fact?.bound && (!assistant.sameTurn(scope,fact.turn) || fact.runtime!==domain.runtimeIdentity?.()))return ''
      return fact && (!assistant || assistant.status(scope.id).version===fact.version) ? fact.text : ''
    },
  }))
  function add(name, description, properties, required, run) {
    const scoped=['gs_candidate','gs_calculate','gs_run','gs_review_result','gs_review_handoff'].includes(name)
    if(scoped)properties.document={type:'string',description:'同一聊天并行做多份方案时指定稳定名称。省略时使用原会话默认候选。后续操作沿用同一名称。'}
    const register=assistant ? assistant.add : definition=>ctx.tools.register(definition)
    register({
      // Official desktop profiles can send deferred schemas without a tool
      // search facility. These eight first-party entry points must be callable
      // on the very first model step, including the Skill's own reader.
      name, description:name==='gs_candidate' ? '按需查格式用 action:"guide",request:{topic:"start"}，另有 data、fill、effects、energy、reactions、review。new_board 建白板，arrange 批量加角色和动作，prepare 转原生，fill 按模板一次补完多轮面板、冷却、能耗、命中和附着。author 批量增加配方。task 找回本轮用户原话，progress 对照输入、命中、回能与计算资格。' + description : description,
      parameters: { type: 'object', properties, required, additionalProperties: false }, output,
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(k => !Object.hasOwn(properties, k))) {
          throw new Error('tool_arguments_invalid')
        }
        if(typeof args.request==='string') {
          let request
          try {request=readPlanFile(Buffer.from(args.request))}
          catch(err) {
            const position=err.message.match(/position (\d+)/)?.[1] ?? args.request.length
            const next=name==='gs_candidate'&&args.action==='fill'
              ?'沿用修订号和文档，用 preview:true 先验证一个动作。request 只保留这一项的 source、actions 和必要的模型声明。'
              :'请按原操作的格式单条验证。'
            throw Error('request 应为对象，实际收到字符串，在字符偏移 '+position+' 无法解析。检查括号和缺失字段，移除外层引号。'+next+'本次未提交。')
          }
          if(!request||Array.isArray(request)||typeof request!=='object') throw Error('request 需要 JSON 对象。')
          args={...args,request}
        }
        const ticket=assistant?.assert(exec.agent,name,args)
        const version=ticket?.version
        const recheck=()=>assistant?.assert(exec.agent,name,args,ticket)
        const {document,...input}=args
        if(['pilot_topics','pilot_facts','source_effects','recheck'].some(k=>Object.hasOwn(input,k)))
          throw Error('这些参数仅供组件内部使用。请按 guide 的 review 示例读取核对信息。')
        let session=exec.agent?.id
        const evidenceRead=name==='gs_candidate' && input.action==='diagnostics' && input.request?.view==='evidence'
        const pilotRead=evidenceRead && pilotTopic(input.request)
        let attemptedEdit=false, effect, preview=false, dispatched=false, intent, status
        const support=beginAssistance(assistant,exec.agent,ticket,document,domain)
        const details=()=>({name,args,document,session,domain,assistant,agent:exec.agent,ticket,attemptedEdit,preview,
          callId:exec.callId,dispatched:support?.delivery?.entered??dispatched,intent,status})
        const dispatch=(method,params)=>{
          dispatched=true
          if(support?.flags.scope || support?.capture?.pilots)intent=operationIntent(method,params)
          return support?.delivery
        }
        const finish=(out,result)=>support?finishAssistance(support,{...details(),out,result}):out
        if(name==='gs_candidate'&&input.action==='reply_page'){
          if(Object.keys(input).some(k=>!['action','request'].includes(k))) throw Error('reply_page_invalid：用长回执返回的 next 原样读取历史页，不带 expected_revision。读取当前修订请用 read。')
          const result=replies.read(session,document,input.request)
          assistant?.update(exec.agent,ticket,name,args,result)
          return result
        }
        if(name==='gs_candidate'&&input.action==='documents'){
          if(document!==undefined||Object.keys(input).some(k=>!['action','before'].includes(k)))throw new Error('documents_accepts_only_before')
          const list=await domain.documents(session,input.before)
          recheck()
          return finish(replies.offer(session,document,name,list),list)
        }
        if(document!==undefined && (!scoped||typeof session!=='string'||!session||typeof document!=='string'||!document.trim()||document.length>100))
          throw Error('invalid_document')
        const token = {}
        const track = exec.agent && scoped && !pilotRead
        // Remembering a named document may yield to another tool invocation.
        // Reserve the slot in request order, not in completion order.
        const scopeEnabled=ticket?.flow && assistant?.support?.scope
        if(track && scopeEnabled)latest.set(exec.agent,token)
        if(document!==undefined){
          if(!evidenceRead && (!assistant || editable(assistant.status(session).mode))) await domain.remember?.(session,document)
          session=documentId(session,document)
        }
        const invoke = (method, params, write = false) => {
          recheck()
          if(!write && support?.capture?.pilots && (method==='candidate.progress' && input.action==='progress' ||
              method==='candidate.preflight' && input.action==='preflight'))
            params=pilotParams(domain.runtimeIdentity?.(),support.capture,method,params)
          if(write && name==='gs_candidate' && !assistant?.readOnly?.(name,input) &&
              !(method==='candidate.author' && params.request?.kind==='catalog')){
            preview=(params.preview===true && ['candidate.assist','candidate.change','candidate.arrange','candidate.fill','candidate.author'].includes(method))
              || method==='candidate.assist' && params.request?.arguments?.preview===true
            if(!preview){attemptedEdit=true;effect='edit'}
          }
          if(write && method.startsWith('run.'))effect='run'
          if(method==='action.request')effect='handoff'
          if(write && !preview)dispatch(method,params)
          const pending=write && !preview && support?.delivery?
            domain.request(session,method,params,exec.callId,exec.signal,support.delivery):
            domain.request(session,method,params,write ? exec.callId : undefined,exec.signal)
          if(support?.capture?.notes && method==='candidate.assist' && write && !preview &&
             params.request?.name==='gs_record_finding')
            return Promise.resolve(pending).then(raw=>{support.capture.notes(raw);return raw})
          if(!write && (method==='candidate.progress' || method==='candidate.inspect' || method==='candidate.preflight'))
            return Promise.resolve(pending).then(raw=>{
              const layer=splitPilots(raw,params,support?.capture)
              if(pilotRead && params.request?.topic==='requirements' && support?.capture?.notes?.(raw)===false)
                throw Error('任务记录已变更，请从第一页重新读取。')
              if(method==='candidate.progress' && input.action==='progress' ||
                 method==='candidate.preflight' && input.action==='preflight')layer.accept?.()
              return layer.body
            })
          return pending
        }
        // A late answer must not displace the last document the agent chose.
        // Never elevate editable titles, chat text or document names into
        // system instructions. Recover names via a scoped, paginated tool.
        let history
        const bound=scopeEnabled?{bound:true,turn:ticket.turn,runtime:support?.runtime}:undefined
        const remember=text=>{
          if(bound && !bound.runtime)bound.runtime=domain.runtimeIdentity?.()
          if(latest.get(exec.agent)===token)facts.set(exec.agent,{text,version,...bound})
        }
        const recovery = '用 gs_candidate 的 documents 找本对话的方案名，省略 document 是默认方案。用 summary 核对最新输入和运行。计算成功、提交审核、用户同意和实际写入分别核对。'
        if(track){
          history=recent.get(exec.agent)
          if(!history || history.version!==version || history.bound!==bound?.bound ||
             history.turn!==bound?.turn || history.runtime!==bound?.runtime){
            history={version,documents:new Map(),...bound}
            if(!bound || latest.get(exec.agent)===token)recent.set(exec.agent,history)
          }
          if(!bound)latest.set(exec.agent,token)
          remember('原神拉表。刚才的请求尚无已核对的回执。'+recovery)
        }
        let result
        try {
          recheck()
          if(name==='gs_review_handoff' && (input.action==='draft' && Number.isSafeInteger(input.revision) && input.revision>0 && !input.run_id ||
            (input.action??'submit')==='submit' && input.run_id))effect='handoff'
          let gate
          if(ticket?.flow && name==='gs_calculate')await ticket.flow.beforeCalculate(args,exec.signal,support?.capture)
          if(ticket?.flow && name==='gs_review_handoff' && (input.action??'submit')==='submit' && input.run_id)
            gate=await ticket.flow.prepare(args,exec.signal)
          if(ticket?.flow && name==='gs_review_handoff' && input.action==='draft')
            gate=ticket.flow.prepareDraft(args,exec.signal)
          exec.signal?.throwIfAborted()
          recheck()
          result = gate?.reply ?? (name==='gs_candidate' && input.action==='fill'
            ? await runFill(exec.agent,ticket,document,input,payload=>run(payload,invoke,exec,session),recheck)
            : await run(input,invoke,exec,session,document,gate,()=>dispatch(name,input)))
        } catch(error) {
          status=trackDelivery(support,{...details(),error})
          if(attemptedEdit && !status.stale && status.candidateEffect!=='none')
            assistant?.unconfirmed?.(exec.agent,ticket,document)
          if(track && !status.stale){
            const prev=history.documents.get(session)
            if(effect==='edit' && (status.recorded || status.candidateEffect==='unknown'))
              history.documents.set(session,{...prev,pending:status.pending??true})
            if(latest.get(exec.agent)===token){
              const head=support?.previous?.revision
              const prior=Number.isSafeInteger(head)?'此前观察到第 '+head+' 稿，当前状态另查。':
                !support?.flags.scope && Number.isSafeInteger(prev?.revision)?'本稿上次确认写入的修订为 '+prev.revision+'，当前状态另查。':''
              const pending=prev?.pending?'本稿此前另有修改未取得回执，请核对实际内容。':''
              const failure=lostReply(status)??operationFailure(effect,error,preview,status.operation)
              remember('原神拉表。'+failure+prior+pending+recovery)
            }
          }
          if(name==='gs_query_data'||name==='gs_review_result'||name==='gs_candidate' && input.action==='diagnostics'){
            const run=input.run_id??input.request?.run_id
            const hello=name==='gs_query_data'?undefined:domain.diagnosticCapabilities?.(session,run)
            const hint=recoveryHint(error,name,args,hello,request=>assistant?.allows?.(exec.agent,'gs_candidate',request)??true)
            if(hint)throw Object.assign(new Error(error.message+'。'+hint,{cause:error}),{code:error.code,details:error.details})
          }
          throw error
        }
        if(pilotRead){
          // A reader cannot mark a previous review as seen or mutate a document.
          recheck()
          return replies.offer(exec.agent.id,document,name,result,input.view)
        }
        if(name==='gs_query_data' && input.view==='counter_origins' && result?.examples &&
           Buffer.byteLength(JSON.stringify(result))>32768-(ticket?.flow?4096:0)){
          const {examples,...base}=result
          result=base
        }
        if(dispatched)status=trackDelivery(support,{...details(),result})
        if(status?.stale){
          recheck()
          return replies.offer(exec.agent?.id,document,name,result,input.view)
        }
        if(track && effect==='edit'){
          const prev=history.documents.get(session)
          // Legacy, non-flow callers only expose an explicit writes flag and revision.
          const revision=status?.receiptHead?.revision??(!ticket?.flow && result.writes===true &&
            !result.operation?.code && Number.isSafeInteger(result.revision)?result.revision:undefined)
          history.documents.set(session,{...prev,...(status?.recorded?{pending:status.pending}:{}),
            ...(revision>(prev?.revision??-1)?{revision}:{})})
        }
        if(track && latest.get(exec.agent)===token){
          const id = value => typeof value==='string' && /^[a-z0-9_.:-]{1,100}$/i.test(value)
          const note = [document===undefined?'默认方案':'具名方案',
            Number.isSafeInteger(result.revision) && '回执修订 '+result.revision,
            (preview || result.edit_status==='preview') && '仅预览，未提交本次改动',
            result.document_state==='waiting_for_user' && '已送审，等待用户决定是否保存',
            id(result.run_id) && '记录 '+result.run_id,
            id(result.state) && '状态 '+result.state,
            id(result.calculation_status) && '计算结论 '+result.calculation_status,
            result.operation?.code && '业务操作未成功，按本次错误继续处理'].filter(Boolean)
          remember('原神拉表上次回执，可能已经变化。'+note.join('，')+'。'+recovery)
        }
        recheck()
        // The worker sees the bound session, not the document name needed
        // to follow its diagnostics through a second host tool call.
        if(name==='gs_candidate' && input.action==='progress' && document!==undefined){
          const focus=result.review_focus
          if(focus?.requests && typeof focus.requests==='object' && !Array.isArray(focus.requests)){
            const requests={...focus.requests}
            for(const [view,link] of Object.entries(requests)){
              if(link?.action==='diagnostics')requests[view]={...link,document}
            }
            result={...result,review_focus:{...focus,requests}}
          }
        }
        if(name==='gs_candidate' && input.action==='diagnostics' && input.request?.view==='reaction_window' &&
            result.result?.data?.next && assistant?.readingMode?.(exec.agent)==='review'){
          result={...result,result:{...result.result,data:{...result.result.data,next:'只读复核请按原运行查看记录。候选时点不代表能量到账。'}}}
        }
        // Only flow keeps an evidence-bound revision ledger. Legacy guided
        // workflows can acknowledge a roster edit with just revision + counts.
        const uncertain=ticket?.flow && attemptedEdit && status?.candidateEffect==='unknown'
        const workflow=uncertain?undefined:assistant?.update(exec.agent,ticket,name,args,result)
        if(uncertain)assistant?.unconfirmed?.(exec.agent,ticket,document)
        const info=splitEvidence(name,args,result)
        if(ticket?.flow) {
          if(!uncertain)await ticket.flow.observe(name,args,result,ticket.recorded,exec.signal,support?.capture)
          exec.signal?.throwIfAborted()
          recheck()
          const flow=ticket.flow.packet(support?.advice)
          const reply=replies.offer(exec.agent.id,document,name,info.base,input.view,4096)
          // A fresh full progress result can be paged for transport. A page
          // reread (or a worker-supplied preview) has no such authority.
          if(name==='gs_candidate' && args.action==='progress' && support?.study?.followup &&
             reply!==info.base && reply?.reply_page?.partial===true && !info.base?.reply_page)
            support.pagedProgress=true
          const review=ticket.flow.firstReview(name,args,result,flow)
          const live=info.key==='damage_entry'?addAdvice({...reply,flow},info.key,info.extra):
            addAdvice({...reply,flow},'core_review',review)
          if(workflow && Buffer.byteLength(JSON.stringify({...live,workflow}))<=32768)live.workflow=workflow
          const out=info.key==='damage_entry'?live:withEvidence(live,info)
          const showZones=supportsMechanics(support?.runtime,support?.capture?.pilots,support?.study,
            name==='gs_query_data'?'candidate.inspect':'candidate.progress')
          let reading
          try { reading=ticket.flow.reading(name,args,out,showZones) }
          catch { /* A missing optional reading cannot invalidate an accepted result. */ }
          if(reading){
            const hinted={...out,flow:{...flow,next:reading}}
            const n=Buffer.byteLength(JSON.stringify(hinted))
            if(showZones){
              support.byteLimit=Math.min(32768,Buffer.byteLength(JSON.stringify(out))+3072)
              support.plainNext=flow.next
            }
            if(n<=(support?.byteLimit??32768))out.flow=hinted.flow
          }
          attachChoice(out,ticket.flow.choice(name,args,result))
          ticket.flow.delivered(flow,!!review && !!out.core_review)
          return finish(out,result)
        }
        const reply=replies.offer(exec.agent?.id,document,name,info.base,input.view)
        if(name==='gs_query_data' && reply.reply_page && assistant?.readingMode?.(exec.agent)==='look'){
          delete reply.reply_page.next
          delete reply.reply_page.context_summary
          reply.reply_page.message='资料问答仅显示部分字段，请缩小原查询范围。技能和装备可用 context_summary，按 next 的 item、page 续读。'
        }
        // Keep historical pages byte-faithful. Advice is scoped to the live
        // task only and is not a part of the saved engine response.
        const output=workflow && !Object.hasOwn(reply,'workflow') ? {...reply,workflow} : reply
        const optional=info.key==='damage_entry'?{}:info
        if(!ticket?.checked)return withEvidence(output,optional)
        const check=await assistant.supplement(exec.agent,ticket,exec.signal,!output.workflow)
        exec.signal?.throwIfAborted()
        recheck()
        return withEvidence(attachDraftCheck(output,check,()=>ctx.logger?.debug?.('assistant_draft_check_reply_full')),optional)
      },
    })
  }
  add('gs_read_skill', '按相对路径阅读原神排轴 Skill 与机制、操作参考。省略路径读取入口。resource="references" 配合 find 跨资料查找，不传 find 列文件。单篇可用 outline=true 看标题，用 find 按原词定位，按 offset 读原文。', {
    resource: string, offset: integer, limit: integer, outline:{type:'boolean'},find:string,
  }, [], (args,_invoke,exec) => readSkill(args,assistant?.readingMode?.(exec.agent),readingSupport(exec.agent),
    assistant?.skillPilots?.(exec.agent),assistant?.skillStudy?.(exec.agent)))
  add('gs_query_data', '查当前数据库、角色、装备与附录。技能倍率和装备首选 context_summary，request 用 context 格式，顶层 item 从 0 起，page 从 1 起。保持 request 不变按 next 读后续。需要全部原始字段用 context。角色全部附录首选 character_appendices，request={character_id:整数,version_line:"release"}。查产球用 energy_origins，查附着用 attack_origins，查叠层、进度与延迟用 counter_origins 并按 detail_request 看细节。三者传整数 character_id 和实际 constellation。runtime_guide 可按 action 查运行资料参数。星月资格用 qualification，反应模型与哈希看 reaction_profiles。capabilities 查格式。characters 可分页，search 只传 q。publication 的 request 填 purpose（answer 或 calculation）、entities（type、id、version_line），返回本次需确认的资料。需要用户知情时可用 publication_request 送到「方案审核」，额外传本任务唯一的 request.scope。答复后用相同 scope 查询 publication，核对逐项 answer。不同意时不要采用。', {
    view: choice(['meta', 'characters', 'search', 'catalog', 'context', 'context_summary', 'appendix', 'character_appendices', 'reaction_profiles', 'qualification', 'capabilities','publication','publication_request','runtime','runtime_guide','energy_origins','attack_origins','counter_origins','panel','panel_options','registry','character_input','mechanics','edit_contract']),
    request: object, q: string, item:integer, page: integer, page_size: integer,
  }, ['view'], async (args,invoke,exec)=>{
    const lookupOnly=assistant?.readingMode?.(exec.agent)==='look'
    if(['runtime_guide','energy_origins','attack_origins','counter_origins'].includes(args.view)){
      const capabilities=await domain.hello()
      const {features}=capabilities
      if(args.view==='counter_origins' && Object.hasOwn(args.request??{},'examples') &&
         (args.request.examples!==true || !counterEnabled(capabilities,assistant?.activePilots?.(exec.agent))))
        throw Error('本次委托或组件不支持计数样例。去掉 examples 可继续读原目录。')
      if(!features?.includes('data.'+args.view+'.v1'))
        throw Error(lookupOnly?'当前组件未提供该运行资料导航。可用 capabilities 核对可查询的资料。':
          '当前组件未提供该运行资料导航。请在 assist 中查 gs_read_context 的 runtime_contracts，按 runtime 的 roots 和 closure 核对引用。')
      if(args.view==='energy_origins' && args.request?.scope!==undefined && !features.includes('data.energy_origins.source_candidates.v1'))
        throw Error('当前组件只能查角色入口可达的产球操作。去掉 scope 和 offset 从第一页查，缺少引用仍需核对其他来源。')
    }
    if(args.view==='runtime_guide' && args.request && Object.keys(args.request).some(k=>k!=='action'))
      throw Error('runtime_guide 只查写法，request 只填 action。要查数据，请改用 view="runtime"，把 action 与所需字段并列放入 request，去掉 arguments 或 params 外层。尚未查询数据。')
    if(args.view==='registry' && !(await domain.hello()).features?.includes('data.registry.v1'))
      throw Error(lookupOnly?'当前组件未提供独立注册表查询。请在 capabilities 中核对此版本的可查范围。':
        '当前组件未提供独立注册表查询。请通过 assist 的 gs_read_context 查 capabilities 中的注册表。')
    if(args.view==='registry')return selectRegistry(args,invoke)
    if(args.view==='panel_options' && !(await domain.hello()).features?.includes('data.panel_options.v1'))
      throw Error('当前组件未提供按部位主词条查询。请先通过 capabilities 查看 panel 的属性枚举。')
    if(args.view==='panel' && args.request && domain.hello){
      const info=await domain.hello()
      const result=await invoke('data.query',args)
      return info.features?.includes('candidate.fill.panel_reference.v1')
        ? panels.offer(exec.agent,args.request,result,info) : result
    }
    if(args.view==='qualification' && args.request!==undefined){
      const ids=args.request?.character_ids
      if(!Array.isArray(ids)||Object.keys(args.request).length!==1||ids.length<1||ids.length>16)
        throw Error('qualification 可直接省略 request 查资格目录。新组件也可传 request.character_ids，使用 1 至 16 个数据库角色整数 ID，不填队内别名。')
      const character_ids=ids.map((id,i)=>databaseId(id,'character_ids['+i+']'))
      if(!(await domain.hello()).features?.includes('data.qualification.members.v1'))
        throw Error('当前组件只支持不含 request 的资格摘要。')
      return invoke('data.query',{...args,request:{character_ids}})
    }
    if(['catalog','character_appendices','reaction_profiles'].includes(args.view)) {
      const hello=await domain.hello()
      if(lookupOnly && !hello.features?.includes('data.'+args.view+'.v1'))
        throw Error(args.view==='character_appendices'?'当前组件未提供角色附录汇总。请按 appendix 读取可用正文。':
          '当前组件未提供该资料入口。请在 capabilities 中核对此版本可查询的资料。')
      if(args.view==='catalog' && !hello.features?.includes('data.catalog.v1'))
        throw Error('旧组件查询武器和套装需在候选上用 assist 的 gs_search_catalog。')
      if(!hello.features?.includes('data.'+args.view+'.v1'))throw Error(args.view==='character_appendices'?
        '旧组件请按 appendix 查询，已有候选时可用 assist 的 gs_get_character_appendix_index 先读索引。':
        '旧组件请通过 assist 的 gs_read_context 查 special_reaction_capabilities。')
      if(args.view==='reaction_profiles')return selectReaction(args,invoke)
    }
    if(args.view==='capabilities'){
      if(Object.hasOwn(args,'request'))
        throw Error('能力目录只传 {"view":"capabilities"}，省略 request。请从返回的 views 选择查询入口。')
      const data=await invoke('data.query',args)
      return {...data,views:[...new Set([...(data.views??[]),'context_summary'])],
        context_summary:'用 context 请求。顶层可选 item 从 0 起、page 从 1 起。next 为同次查询的后续位置。'}
    }
    if(args.view==='context_summary'){
      if(!args.request || Object.keys(args).some(k=>!['view','request','item','page'].includes(k))) throw Error('context_summary 使用 context 的 request，加可选的顶层 item 和 page。')
      const raw=await invoke('data.query',{view:'context',request:readableContext(args.request)})
      const mechanics=supportsMechanics(domain.runtimeIdentity?.(),assistant?.activePilots?.(exec.agent),
        assistant?.activeStudy?.(exec.agent))
      return summarizeContext(raw,{item:args.item,page:args.page,mechanics})
    }
    if(args.item!==undefined)throw Error('item 只用于 context_summary。')
    if(args.view==='search' && (args.page_size!==undefined||args.page!==undefined)) {
      if(args.page!==undefined && args.page!==1 || !Number.isSafeInteger(args.page_size??1) || (args.page_size??1)<1) {
        throw Error('search 仅用 q 搜索，没有翻页。请用更完整的名称缩小范围。')
      }
      const {page,page_size,...search}=args
      return {...await invoke('data.query',search),pagination:'search 返回默认搜索结果，不按 page_size 截取。'}
    }
    if(['publication','publication_request'].includes(args.view))return invoke('data.query',publicationArgs(args))
    return invoke('data.query',args.view==='context'?{...args,request:readableContext(args.request)}:args)
  })
  add('gs_candidate', 'reply_page 用上次长回执的 next 参数读取完整内容，可沿 pointer 展开。documents 只列本对话用过的方案名称，省略 document 调用，可用 before 翻页。summary 用于恢复工作，查当前修订和近期运行与输入的关系。read 查完整输入，根指针为空字符串。research 以 request.operation=describe/list/append/bind/report 记录或核对外部资料，写入另传 expected_revision 和 request.body。assist 复用 App 的角色加入、属性采用、资料刷新、拓扑和绑定等操作。传 expected_revision 与 request={} 列可用操作；request={name,describe:true} 查用法，{name,arguments} 执行，修改前可加顶层 preview。查询返回的资料编号可在同一文档当前修订用 assist 的 gs_read_context 继续翻页，替换输入后重新查询。计算记录用 gs_run，报告用 gs_review_result。receive 用 request.share 接收用户分享的副本；白板用 prepare 转成方案。patch 用 request.operations 修改，可 preview。以上均需 expected_revision。history 和 restore（request.revision）可恢复输入。diagnostics 查当前修订最近一次计算的结果或失败字段。查历史传 request.run_id。试算传 request.view=input_trials 或 energy_trials，只用当前输入副本，省略 run_id。旧组件可用 gs_run 和 gs_review_result 查记录。compose 检查配装，validate_board 检查白板。已有原生文件时，用 DSH read(file_path, limit=1) 后以 import、source_path 和 expected_revision 导入。空文档从 new_board 新建白板，或从 new_plan 新建计算模型，不必手写空文件。内联修改用 edit、plan 和 expected_revision，首次为 0。preflight 可只传 action，也可带 expected_revision 核对所检查的版本。', {
    action: choice(['guide','task','focus','progress','arrange','fill','author','read','summary','documents','reply_page','research','assist','edit','import','preflight','new_board','new_plan','receive','prepare','patch','restore','history','compose','validate_board','diagnostics','assemble_attack','assemble_periodic']),
    expected_task_revision:integer,
    expected_revision:integer,plan:object,source_path:string,request:object,preview:{type:'boolean'},before:integer,
  }, ['action'], async ({ action, source_path, ...params }, invoke, exec, _session, document) => {
    if(action==='guide')return candidateGuide(await domain.hello(),params.request,assistant?.readingMode?.(exec.agent),
      readingSupport(exec.agent),assistant?.activePilots?.(exec.agent),assistant?.activeStudy?.(exec.agent))
    if(action==='diagnostics' && params.request?.view==='evidence'){
      const {request,expected_revision}=params
      const pilot=pilotTopic(request)
      const fullArgs={action,...(document===undefined?{}:{document}),...params}
      if(source_path!==undefined || (pilot?!validPilotRead(fullArgs):
        (!readingSupport(exec.agent)?.evidence ||
         Object.keys(params).some(k=>!['request','expected_revision'].includes(k)) ||
         !validEvidenceQuery(request,expected_revision))))
        throw Error('请用 guide 的 review 核对当前证据查询入口和参数。')
      const hello=await domain.hello()
      const live=()=>!domain.diagnosticCapabilities || domain.diagnosticCapabilities(_session,request.run_id)===hello
      if(!live() || !(pilot?supportsPilot(hello,assistant?.activePilots?.(exec.agent),request.topic):supportsEvidence(hello,request.topic)))
        throw Error('当前组件或指定的旧运行不支持该证据查询。请查同一文档的 progress 或原有报告。')
      const {anchor,...query}=request
      let effectsHead
      const effectTarget=()=>assistant.task(exec.agent).task?.records?.filter(r=>r.document===(document??null))
      if(request.topic==='sources' && request.effects){
        if(!supportsMechanics(hello,assistant?.activePilots?.(exec.agent),assistant?.activeStudy?.(exec.agent)))
          throw Error('当前组件不支持规则分项。可省略 effects 查原有来源目录或使用 link。')
        const records=effectTarget()
        if(records?.length!==1 || records[0].revision!==expected_revision || !records[0].sha ||
           request.run_id && records[0].run && records[0].run!==request.run_id)
          throw Error('请先核对当前授权文档、修订和本稿最新运行。')
        effectsHead=records[0].sha
      }
      let source
      if(request.topic==='requirements' && request.probe){
        if(!supportsProbe(hello,assistant?.activePilots?.(exec.agent),assistant?.activeStudy?.(exec.agent)))
          throw Error('当前组件不支持一次性动作短查。可去掉 probe 读已登记的要求。')
        const task=assistant.task(exec.agent).task
        const targets=task?.records?.filter(r=>r.document===(document??null))
        if(targets?.length!==1 || targets[0].revision!==expected_revision || !validHash(targets[0].sha) ||
           request.run_id && targets[0].run && targets[0].run!==request.run_id)
          throw Error('请用 summary 核对当前授权文档与修订，再从本稿动作明细选取边界。')
        source={turns:requirementsIdentity(task),hash:targets[0].sha}
        query.probe=resolveProbe(request.probe,task)
      }
      const got=await invoke('candidate.inspect',{action,request:pilot?query:request})
      if(!live())throw Error('查询期间组件发生变化。请重新核对当前文档。')
      if(effectsHead){
        const records=effectTarget()
        if(records?.length!==1 || records[0].revision!==expected_revision || records[0].sha!==effectsHead ||
           got?.input_sha256!==effectsHead || request.run_id && records[0].run && records[0].run!==request.run_id)
          throw Error('当前稿或运行已变化，请核对文档和修订，再从第一页读取。')
      }
      if(source){
        const task=assistant.task(exec.agent).task
        const targets=task?.records?.filter(r=>r.document===(document??null))
        if(source.turns!==requirementsIdentity(task) || targets?.length!==1 ||
           targets[0].revision!==expected_revision || targets[0].sha!==source.hash || got?.input_sha256!==source.hash ||
           request.run_id && targets[0].run && targets[0].run!==request.run_id)
          throw Error('原文、当前稿或运行已变化，请重新核对本稿与 task。')
      }
      if(expected_revision!==undefined && got?.revision!==expected_revision)
        throw Error('stale_revision：当前稿件已变化。请用 summary 核对版本后从第一页读取。')
      if(pilot && params.expected_task_revision!==undefined && params.expected_task_revision!==got?.task_revision)
        throw Error('任务备注已变更，请用 progress 复核，再从第一页读取。')
      if(!verifiedEvidencePage(params,got))
        throw Error('未取得与本次查询匹配的只读证据。可用原输入和同稿报告核对。')
      if(pilot)return finishPilotPage(fullArgs,got,assistant.task(exec.agent).task,_session,assistant.modeReceipt(exec.agent)?.version)
      return got
    }
    if(action==='diagnostics' && params.request?.view==='mechanic_review' && assistant?.readingMode?.(exec.agent)==='review')
      params.request={...params.request,recorded_only:true}
    if(['progress','summary'].includes(action)&&params.request&&typeof params.request==='object'&&
       !Array.isArray(params.request)&&!Object.keys(params.request).length)delete params.request
    if(action==='read' && Object.hasOwn(params,'request')){
      const {request,expected_revision}=params
      if(source_path!==undefined || Object.keys(params).some(k=>!['expected_revision','request'].includes(k)) ||
          typeof request?.pointer!=='string' || Object.keys(request).some(k=>!['pointer','offset','limit'].includes(k)) ||
          (expected_revision!==undefined&&(!Number.isSafeInteger(expected_revision)||expected_revision<0)))
        throw Error('read 可用 request.pointer 指向原生输入内的字段，例如 /manual_template/enemy。数组或对象可在 request 内加 offset、limit。回执翻页用 reply_page。')
      if(Object.hasOwn(request,'offset') && request.offset!==0 && expected_revision===undefined)
        throw Error('read 继续翻页时请带 expected_revision，放在与 action、request 同级的位置，直接使用上页的 next。修订不明时先用 summary 查当前 revision，或从 offset=0 重读。')
      const {revision,input_sha256,plan}=await invoke('candidate.read',{})
      if(expected_revision!==undefined && revision!==expected_revision) throw Error('stale_revision：当前修订为 '+revision+'。请用 summary 核对最新输入。')
      if(plan==null) throw Error('当前候选还没有可读取的输入。请核对 document 和 summary。')
      return candidatePage({revision,input_sha256,plan},request,document)
    }
    let progressSupported
    if(action==='progress') {
      if(source_path!==undefined||Object.keys(params).some(k=>k!=='expected_revision'))
        throw Error('progress 只传可选的 document 和 expected_revision，原题由宿主从当前会话读取。')
      const hello=await domain.hello()
      progressSupported=hello.methods.includes('candidate.progress')
      if(progressSupported)Object.assign(params,hostTurns(hello,assistant?.task(exec.agent)?.task))
    }
    if(action==='focus'){
      if(!assistant || source_path!==undefined || Object.keys(params).some(k=>!['request','expected_revision'].includes(k)) ||
        !params.request || Object.keys(params.request).length!==1) throw Error('focus 接收 request.role，可选 document 和 expected_revision。')
      const taking=assistant.readingMode?.(exec.agent)==='flow' && params.request.role==='primary'
      if (params.expected_revision!==undefined || taking) {
        if (params.expected_revision!==undefined && (!Number.isSafeInteger(params.expected_revision) || params.expected_revision<0)) throw Error('expected_revision 须为非负整数。')
        const head=await invoke('candidate.summary',{})
        if (params.expected_revision!==undefined && head.revision!==params.expected_revision) throw Error('stale_revision：当前修订为 '+head.revision+'，未更改主方案。')
        if(taking && head.revision>0 && head.input_sha256)return {...assistant.focus(exec.agent,params.request.role),
          revision:head.revision,input_sha256:head.input_sha256}
      }
      return assistant.focus(exec.agent,params.request.role)
    }
    if (action==='task') {
      if(params.request?.view==='action_sources' && Object.keys(params.request).length===1 &&
        Object.keys(params).length===1 && document===undefined && source_path===undefined && assistant){
        const reply=taskSources(assistant.task(exec.agent),domain.runtimeIdentity?.(),assistant.activePilots?.(exec.agent),true)
        if(!reply?.action_sources)throw Error('当前无法确认任务定位键。请用 task 查原文。')
        return reply
      }
      if (!assistant || source_path!==undefined || Object.keys(params).length) throw Error('task 接受 action，返回当前会话已记录的用户任务。')
      return taskSources(assistant.task(exec.agent),domain.runtimeIdentity?.(),assistant.activePilots?.(exec.agent))
    }
    if(['new_board','new_plan'].includes(action)){
      if(params.request!==undefined&&(!params.request||typeof params.request!=='object'||
        Array.isArray(params.request)||Object.keys(params.request).length))
        throw Error(action+' 新建空稿时省略 request。首次只传 action，默认 expected_revision=0。名称和配装另行填写，未创建或修改方案。')
      if(params.expected_revision===undefined) params.expected_revision=0
    }
    // Whole-file imports rebuild the payload. Never strip a request to
    // preview and then dispatch an irreversible edit in its place.
    if(action==='import'||action==='edit'){
      if(params.preview!==undefined && params.preview!==false ||
         Object.hasOwn(params.request??{},'preview')){
        throw Object.assign(Error('整稿 import 和 edit 不支持 preview，本次未写入。可先只读核对文件，或用 patch 加 preview:true 预览局部改动。'),
          {code:'invalid_request',details:{writes:false}})
      }
      if(params.preview===false)delete params.preview
    }
    // Preserve the legacy whole-document receipt unless both peers requested
    // the additional evidence. A failed optional lookup must not gate a write.
    const editPlan=async fields=>{
      if(assistant?.readingMode?.(exec.agent)==='flow' && domain.hello){
        let hello
        try {hello=await domain.hello()}catch(error){if(error.name==='AbortError')throw error}
        if(hello?.features?.includes('candidate.edit.damage_entry.v1'))
          fields={...fields,include_damage_entry:true}
      }
      return invoke('candidate.edit',fields,true)
    }
    if (action === 'import') {
      if (!Number.isSafeInteger(params.expected_revision) || params.expected_revision < 0 || Object.hasOwn(params, 'plan')) {
        throw new Error('candidate_import_invalid：请给出当前 expected_revision 和 read 返回的 source_path。')
      }
      const plan = await inputs.read(source_path, exec)
      return editPlan({expected_revision:params.expected_revision,plan})
    }
    if (source_path !== undefined) throw new Error('candidate_source_path_requires_import')
    if((action==='compose'||action==='diagnostics')&&params.request?.view==='effect_requirements')
      return effectRequirements(params,invoke)
    const reads=['progress','summary','read','validate_board','compose','diagnostics','assemble_attack','assemble_periodic']
    if(reads.includes(action) && Object.hasOwn(params,'expected_revision')){
      const {expected_revision,...rest}=params
      if(!Number.isSafeInteger(expected_revision)||expected_revision<0)throw Error('expected_revision 须为非负整数。')
      const inspect=!['progress','summary','read'].includes(action)
      const fallback=action==='progress' && !progressSupported
      const got=inspect?await invoke('candidate.inspect',{action,...rest}):await invoke('candidate.'+(fallback?'summary':action),rest)
      if(got.revision!==expected_revision)throw Error('stale_revision：要求修订 '+expected_revision+'，实际读取修订 '+got.revision+'。请用 summary 刷新。')
      return fallback?{fallback:'旧组件只提供摘要。',summary:got}:got
    }
    if(['progress','arrange','fill','author'].includes(action)) {
      const method='candidate.'+action
      const info=action==='progress'?null:await domain.hello()
      const supported=progressSupported??info.methods.includes(method)
      if(!supported) {
        if(action==='progress')return {fallback:'引擎仅支持 summary。请用 gs_run 和 gs_review_result 核对执行事实。',summary:await invoke('candidate.summary',{})}
        throw Error('当前组件不支持 '+method+'。白板用 assist 加入角色与 patch 修改动作。计算模型可用 assist 查询 gs_validate_agent_materialization。')
      }
      if(action==='fill')params=panels.expand(exec.agent,params,info)
      return invoke(method,params,action!=='progress')
    }
    if(action==='assist' && params.expected_revision===0){
      const scope=document===undefined?{}:{document}
      const next={action:'new_board',...scope,expected_revision:0}
      if(assistant?.allows?.(exec.agent,'gs_candidate',next)===false){
        const message='当前只读。请用 summary 核对本稿修订，或用 documents 查找已有方案。'
        if(params.request && Object.keys(params.request).length)throw Error(message)
        return {writes:false,next:{action:'summary',...scope},message}
      }
      // The caller's zero is not an observation. In particular it can come
      // from copying an example after the selected draft has been populated.
      const known=assistant?.task?.(exec.agent)?.task?.records?.some(r=>
        r.document===(document??null) && r.revision>0)
      const message=known?'该文档已有过修订。先用 summary 核对当前 revision，再用这个稿号调用 assist。':
        '先用 summary 核对本稿。已确认空稿才用 new_board 建白板，用已有稿或新白板返回的 revision 调用 assist。'
      if(!params.request || !Object.keys(params.request).length)
        return {writes:false,next:known?{action:'summary',...scope}:next,message}
      throw Object.assign(Error(message),{code:'invalid_request',details:{writes:false}})
    }
    if (action === 'preflight') {
      if (Object.hasOwn(params, 'plan') || (params.expected_revision !== undefined &&
          (!Number.isSafeInteger(params.expected_revision) || params.expected_revision < 0))) {
        throw new Error('candidate_preflight_invalid：预检接受 action 和可选的非负整数 expected_revision。')
      }
      // The worker preflights one captured draft and returns its actual revision.
      // Compare with that result so a concurrent edit cannot validate the wrong revision.
      const result = await invoke('candidate.preflight', {})
      if (params.expected_revision !== undefined && params.expected_revision !== result.revision) {
        throw new Error('stale_revision：要求检查修订 ' + params.expected_revision + '，实际预检读取修订 ' +
          result.revision + '。请用 gs_candidate 的 read 核对当前草稿后重新预检。')
      }
      return result
    }
    if(action==='summary')return invoke('candidate.summary',params)
    if(action==='research')return invoke('candidate.research',params,!['describe','list'].includes(params.request?.operation))
    if(action==='assist'){
      const panel=params.request?.name==='gs_reference_panel' && !params.request.describe && params.request.arguments?.request
      const info=panel && domain.hello ? await domain.hello() : null
      const result=await invoke('candidate.assist',params,true)
      if(panel)return panels.assist(exec.agent,panel,result,info)
      if(params.request?.name!=='gs_record_finding' || !assistant || params.preview) return result
      return reviewFinding(result,assistant.task(exec.agent)?.task,()=>domain.hello(),invoke)
    }
    if(['new_board','new_plan','receive','prepare','patch','restore'].includes(action))return invoke('candidate.change',{action,...params},true)
    if(action==='history')return invoke('candidate.history',params)
    if(['compose','validate_board','diagnostics','assemble_attack','assemble_periodic'].includes(action))return invoke('candidate.inspect',{action,...params})
    if (!['read', 'edit'].includes(action)) throw new Error('candidate_action_invalid')
    if(action==='edit')return editPlan(params)
    return invoke('candidate.read',params)
  })
  add('gs_calculate', '按已保存草稿提交时同时传 expected_revision 和 input_sha256，另可直接传完整 plan。用返回的 run_id 查询进度。', {
    plan: object, expected_revision: integer, input_sha256: string,
  }, [], (args, invoke) => {
    if(!args.plan && (args.expected_revision===undefined||!args.input_sha256))throw Error('请从 preflight 或 summary 回执同时复制 expected_revision（取 revision）和 input_sha256。具名方案须传 document。')
    return invoke('run.submit',args,true)
  })
  add('gs_run', 'list 找回最近计算编号。get 或 cancel 另传 run_id，分别查看进度或取消运行。get 默认等待最多 8 秒，wait_ms 可指定 0 到 15000，0 立即查。仍运行时继续查同一 run_id。失败时核对 input_sha256、input_revision 和 error.details.issues。', {
    action: choice(['get','cancel','list']), run_id: string, wait_ms:{type:'integer',minimum:0,maximum:15000},
  }, ['action'], async ({ action, run_id, wait_ms }, invoke, exec) => {
    if(wait_ms!==undefined && (action!=='get'||!Number.isSafeInteger(wait_ms)||wait_ms<0||wait_ms>15000))
      throw Error('仅 get 可传 wait_ms，取 0 至 15000 的整数。')
    if(action==='list')return invoke('run.list',{})
    if (!['get', 'cancel'].includes(action)) throw new Error('run_action_invalid')
    if(action==='cancel')return invoke('run.cancel',{run_id},true)
    const end=performance.now()+(wait_ms??8000)
    let result=await invoke('run.get',{run_id})
    for(let i=0;i<12 && result?.run_id===run_id && ['queued','running','cancelling'].includes(result.state);i++){
      const left=end-performance.now()
      if(left<=0)break
      await delay(Math.min(left,250*2**Math.min(i,3)),undefined,{signal:exec.signal})
      result=await invoke('run.get',{run_id})
    }
    return result
  })
  add('gs_review_result', '按 run_id 读取已保存的结果。省略 request 查汇总。批量用 request={requests:[{view:"hits"},{view:"actions"}]}，每批 1～16 项。大页按返回的 read 在同一文档单查。逐击用 request={"view":"hits"}，动作用 actions，增益用 buff_states。新版工作进程也接受 request={resource:"report"} 分页读原记录，另可选 calculated、default_assistance。按原始时点查回能用 request={resource:"calculated",pointer:"/result/rotation_check/event_log",limit:12}。下钻传 pointer、offset、limit（1～100）。旧版只支持 view，遇到不支持的字段请改用对应视图。用 gs_read_skill 读 ' + reviewGuide + ' 可查全部视图、过滤条件及分页格式。', {
    run_id: string, request: object,
  }, ['run_id'], async (args, invoke, _exec, _session, document) => {
      const query=args.request
      if(query?.view==='hits'&&!Object.hasOwn(query,'requests')&&
         (Object.hasOwn(query,'character')||Object.hasOwn(query,'skill'))){
        if(Object.hasOwn(query,'filters'))throw Error('逐击查询只在 request.filters 内提供 character 和 skill。')
        const {character,skill,...page}=query
        const filters={...(character!==undefined?{character}:{}),...(skill!==undefined?{skill}:{})}
        args={...args,request:{...page,filters}}
      }
      try {
        return await reviewPages({...args,document}, invoke)
    } catch (error) {
      if (error.code !== 'invalid_review_input') throw error
      if(['reaction_window','hit_matches','elemental','icd_groups','buff_groups','hit_groups','application_review',
          'buff_coverage','energy_hit_timing','mechanic_review','revision_review','hits'].includes(query?.view))
        throw error
      if(error.code==='invalid_review_input' && ['by_character','by_system'].includes(args.request?.view))
        throw new Error(error.message+'。按角色用 view:"summary" 的 calculation_totals.by_character。当前报告按体系用 gs_candidate 的 progress，核对 run_id 后看 execution.by_system。旧报告查 hits，按 damage_system 汇总 expected。',{cause:error})
      if(args.request?.view==='damage_report_window')throw Error('统计窗口请查 gs_candidate 的 progress 中 execution.report_end 及 gs_review_result 的 summary。原始记录用 resource:"calculated"。')
      if (args.request?.resource) {
        throw new Error(error.message + '。原记录使用 resource 和可选的 pointer、offset、limit。若后端只支持视图，省略 request 读取汇总，或传 view 读取对应部分。', {cause:error})
      }
      throw new Error(error.message + '。逐击明细请传 request={"view":"hits"}。其他视图、筛选及分页格式可用 gs_read_skill 读取 ' + reviewGuide + '。', {cause:error})
    }
  })
  add('gs_review_handoff', 'request 用 request.action 发起用户操作。save_current、save_as、export_candidate_input_draft、navigate_whiteboard、navigate_rotation 传 request.revision。export_result 和 navigate_result 传 request.run_id。open_document 让用户选文件。action_status 用 ticket 查询。保存仅导出副本，不能代替正式文档审核。submit 用 run_id 提交已接纳结果。分别报告 calculation_state、document_state。waiting_for_user 只等用户决定是否写入正式文档，计算状态不随审核改变。本回执不核实另存文件。用户希望先保留可保存的输入时，draft 用 revision 仅送审输入，不代表计算通过。status 用提交返回的 run_id 查审核状态。请说明在「原神拉表 → 方案审核」中如何继续。', {
    run_id:string, revision:{type:'integer',minimum:1},
    action:choice(['submit','draft','status','request','action_status']),request:object,ticket:string,
    delivery:{type:'string',enum:['partial'],description:'仅编排提交，用户允许部分交付时披露本稿未核实项目。'},
  }, [], async (args, _invoke, exec,session,_document,gate,dispatch) => {
    if(args.delivery!==undefined && (!gate || (args.action??'submit')!=='submit' || args.delivery!=='partial'))throw Error('受限交付仅用于编排模式下的计算结果送审。')
    if(args.action==='request')return _invoke('action.request',args.request,true)
    if(args.action==='action_status')return _invoke('action.status',{ticket:args.ticket})
    if(args.action==='draft'){
      if(!Number.isSafeInteger(args.revision)||args.revision<1||args.run_id)throw Error('仅送审输入时请填写当前 revision。')
      return domain.submitDraft(session,args.revision,exec.signal,gate,dispatch())
    }
    if(!args.run_id)throw Error('请填写计算编号或审核返回的 run_id。')
    if(args.action==='status')return domain.reviewStatus(session,args.run_id)
    const task=assistant?.task(exec.agent)?.task
    const saved=await domain.submitForReview(session,args.run_id,exec.signal,gate,dispatch())
    return reviewSubmission(saved,task,()=>domain.hello(),_invoke,gate?.evidence)
  })
  add('gs_component_status', '查看 DSH、插件、计算引擎和数据库的版本与可用更新。', {
    refresh: { type: 'boolean' },
  }, [], args => domain.componentStatus(args.refresh === true))
}
