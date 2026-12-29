import {hostTurns} from '../task-evidence.mjs'
import {pilotParams,splitPilots} from './pilot-capture.mjs'
import {draftRelation} from '../draft-check.mjs'
import {firstReference,readingPrompt,spentBalance,statedWindow} from './overview.mjs'
import {reviewHeld} from '../review-intent.mjs'
import {showReview} from './core-review.mjs'
import {objective} from './objective.mjs'
import {createChoices} from './choices.mjs'
import {changeFacts,currentRun,draftPriority,flowVersion,mechanismFacts,preflightFacts,progressFacts,
  essentialMissing,projectFlow,resourceFacts,reviewNotes,same,validHash} from './controller.mjs'

const own=(p,args)=>p && p.document===(args.document??null)
const selection=p=>({revision:p.revision,input_sha256:p.sha})
const failed = () => new Error('flow_head_changed：请重新读取当前主稿和运行。')
// A missing check can be repaired on this run. Retrying it cannot authorize a
// limited delivery. Keep the two observations independent, including on retry.
function limitedDelivery(missing,partial,turn) {
  const required=essentialMissing(missing)
  const unauthorized=partial && !partialAllowed(turn)
  if(!unauthorized && (!required.length || partial))return
  const why=unauthorized?'本次委托未识别到部分交付授权。':''
  const checks=required.length?'仍需核对的项目有「'+required.join('」「')+'」。':''
  const next=unauthorized?'保留候选，补全方案后按委托送审，或请用户确认受限交付范围。重复预检不能改变授权。':
    '请按 flow 中的缺项补查。确实无法补齐时，保留候选，取得明确授权后可按受限结果送审。'
  return {state:'review_limited',submitted:false,
    reason:unauthorized?'partial_not_authorized':'checks_missing',missing_checks:required,
    message:why+checks+'未创建审核卡。'+next}
}
const budgets={input:20000,result:24000,reconnect:8000}
// A tool argument cannot authorize an incomplete handoff. Use only the
// current user's unquoted instruction, never a finding or imported document.
export function partialAllowed(turn) {
  if(!turn || turn.truncated || typeof turn.text!=='string')return false
  const text=turn.text.replace(/^\s*>.*$/gm,'').replace(/[`]{3}[\s\S]*?[`]{3}|[`][^`]*[`]|「[^」]*」|“[^”]*”|"[^"]*"/gu,'')
  if(/不允许|禁止|不接受|仅交完整|只(?:能)?(?:交|提交|送审)完整|不要.{0,12}(?:提交|交付|送审)|do not submit/iu.test(text))return false
  return text.split(/[。！？!?；;\n]/u).some(s=>/^\s*(?:允许|同意|接受|可以|请)(?:先|按)?(?:部分|受限|带限制|不完整)(?:结果|方案)?(?:交付|送审|提交)\s*$/u.test(s))
    && !/[?？]/u.test(text)
}
const timeout = async (fn,signal) => {
  signal.throwIfAborted()
  let reject
  const stop=new Promise((_,r)=>{reject=()=>r(signal.reason)})
  signal.addEventListener('abort',reject,{once:true})
  try { return await Promise.race([fn(),stop]) }
  finally { signal.removeEventListener('abort',reject) }
}

// One coordinator per opted-in main session. Snapshots and pending work never
// survive a turn, mode or document change. Only task/receipt identity persists.
export function createFlow(entry,domain,isBound,limits=budgets,options={}) {
  let record,invalid=false,lastAdvice
  const runtime=()=>domain.runtimeIdentity?domain.runtimeIdentity():domain
  const active=()=>isBound() && entry.row.mode==='flow' && entry.current && !entry.current.observedOnly &&
    !entry.planning() && !entry.waiting
  function reset(clearAdvice=true) {
    record?.stop.abort()
    record=undefined
    if(clearAdvice)lastAdvice=undefined
    invalid=false
  }
  function invalidate() { reset();choices.clear();invalid=true }
  function execution() {
    if(entry.planning())return 'read_only'
    if(invalid || record?.runtime && record.runtime!==runtime())return 'unverified'
    if(entry.waiting)return 'waiting_user'
    if(!entry.current || entry.current.observedOnly)return 'selected_idle'
    return entry.agent.status==='idle' && entry.activity>0?'paused':'active'
  }
  let latest,goal
  function mission() {
    const task=entry.row.task,turn=task?.turns?.at(-1)
    // record() loads a fresh JSON object on *every* document receipt.
    // Only remember() advances the user task. Keep document and runtime
    // guards in repeated(), and never use a draft revision as a new request.
    const key=task?.id && Number.isSafeInteger(task.revision) && validHash(turn?.hash)?
      JSON.stringify([task.id,task.revision,turn.hash,task.reviewHeld]):turn
    if(key!==latest){
      latest=key
      goal={window:statedWindow(task),trial:reviewHeld(task),
        comparison:options.comparison===true,show:options.goal!==false,aim:objective(task)}
    }
    return goal??{}
  }
  function status(advice) {
    return projectFlow(entry.primary,record,execution(),mission(),advice)
  }
  function repeated(advice) {
    return !!advice?.suggestion && lastAdvice?.turn===entry.turn && lastAdvice?.phase===advice.phase &&
      lastAdvice.session===entry.session && lastAdvice.runtime===runtime() && lastAdvice.goal===goal &&
      lastAdvice.document===entry.primary?.document && lastAdvice.suggestion===advice.suggestion
  }
  function instruction() {
    if(options.reminders!==true)return status()
    const advice={},view=status(advice)
    return repeated(advice)?{...view,next:advice.fallback}:view
  }
  // Called only after the complete external packet has fitted the budget.
  // Recording this hint never advances review/approval or a trial counter.
  function advised(advice) {
    if(advice?.suggestion && active())
      lastAdvice={turn:entry.turn,phase:advice.phase,session:entry.session,runtime:runtime(),goal,
        document:entry.primary?.document,suggestion:advice.suggestion}
  }
  const sameScope=r=>r===record && !r.stop.signal.aborted && entry.session===r.session &&
    entry.row.version===r.version && entry.turn===r.turn && same(entry.primary,r.head) &&
    (!r.runtime || r.runtime===runtime())
  function assertScope(r) {
    if(!active() || !sameScope(r))throw failed()
  }
  const eligible=r=>active() && sameScope(r) && !invalid && !entry.primary.submitted &&
    !entry.primary.draftHandoff && !['queued','running','cancelling'].includes(entry.primary.state) &&
    !entry.primary.handoff && (!r.run || entry.primary.run===r.run)
  const choices=createChoices(read,eligible,limits,options)
  function bind(p,fresh=false) {
    const prior=record
    if(!fresh && prior && sameScope(prior))return prior
    const reusable=prior && sameScope(prior)
    const pre=reusable?prior.pre:undefined
    // A new revision needs fresh checks. A generic intake or draft suggestion
    // is compared separately against the current task, document and wording.
    reset(false)
    record={session:entry.session,turn:entry.turn,version:entry.row.version,head:selection(p),
      stop:new AbortController(),runtime:runtime(),missing:[],steps:[],pre,rule:pre?prior.rule:undefined,
      sourceLine:pre && !prior.run?prior.sourceLine:undefined}
    if(pre)record.steps.push(prior.steps.find(s=>s.endsWith('预检'))??'预检已复用')
    else if(reusable && prior.preFailure){
      record.preFailure=prior.preFailure
      add(record,prior.preFailure)
    }
    return record
  }
  function add(r,item) {
    if(!r.missing.includes(item))r.missing.push(item)
  }
  function setPre(r,data,origin,line) {
    if(!same(entry.primary,data))throw failed()
    r.pre=preflightFacts(data)
    r.rule=origin==='自动预检' && data.selected_rules?.scope==='input'?firstReference(data.selected_rules):undefined
    r.sourceLine=origin==='自动预检'?line:undefined
    r.preFailure=undefined
    r.missing=r.missing.filter(name=>!name.startsWith('输入预检'))
    if(!r.steps.includes(origin))r.steps.push(origin)
    if(r.progress)r.progress.balance=spentBalance(r.pre,r.evidence?.execution?.energy)
  }
  // Workers may finish processing after cancellation. Never merge late facts
  // into a different scope and never pass an operation ID for automatic reads.
  async function read(r,external,ms,fn) {
    assertScope(r)
    const deadline=performance.now()+ms
    const signal=AbortSignal.any([r.stop.signal,AbortSignal.timeout(ms),...(external?[external]:[])])
    const hello=await timeout(()=>domain.hello(),signal)
    assertScope(r)
    r.runtime??=runtime()
    if(!r.runtime)throw failed()
    const query=async(method,params)=>{
      assertScope(r)
      if(!hello.methods?.includes(method))throw Error('method_not_available')
      const out=await timeout(()=>domain.request(r.session,method,params,undefined,signal),signal)
      assertScope(r)
      return out
    }
    // Do not spend the last second of a shared check on optional explanation.
    return fn(hello,query,()=>!signal.aborted && deadline-performance.now()>1000)
  }
  async function ensurePre(r,signal,capture) {
    if(!r.pre && !r.preparing) {
      r.preparing=read(r,signal,limits.input,async(hello,query,hasRoom)=>{
        const params=pilotParams(hello,hasRoom()?capture:undefined,'candidate.preflight',{})
        const pre=splitPilots(await query('candidate.preflight',params),params,capture)
        if(same(entry.primary,pre.body))pre.accept?.()
        setPre(r,pre.body,'自动预检',capture?.sourceLine)
      }).catch(err=>{
        if(err.name==='AbortError')return
        r.preFailure=err.name==='TimeoutError'?'输入预检超时':err.message==='method_not_available'?'输入预检不可用':'输入预检未核实'
        add(r,r.preFailure)
      }).finally(()=>{r.preparing=undefined})
    }
    await r.preparing
    signal?.throwIfAborted()
    assertScope(r)
  }
  async function beforeCalculate(args,signal,capture) {
    if(!active() || args.plan || !own(entry.primary,args))return
    const p=entry.primary
    if(!same(p,{revision:args.expected_revision,input_sha256:args.input_sha256}))throw failed()
    await ensurePre(bind(p),signal,capture)
    // run.submit is responsible for the final expected revision check.
  }

  // An explicit first-page read can repair an unavailable check. It has
  // exactly the same receipt requirements as the automatic read. An arbitrary
  // filter, another actor's page or a historical run cannot replace it.
  function acceptDiagnostic(r,request,response) {
    const view=request?.view,actor=r.progress?.actor
    if(!['revision_review','mechanic_review'].includes(view) || request.run_id!==r.run)return false
    const expected=r.requests?.get(view==='revision_review'?'修订对照':'适用机制')
    if(!expected || Object.keys(request).length!==Object.keys(expected).length ||
       Object.entries(expected).some(([key,value])=>request[key]!==value))return false
    const data=response?.result?.data
    if(!same(entry.primary,response) || response.run_id!==r.run || response.matches_current_revision!==true ||
       response.writes!==false || response.source!=='saved_calculation' ||
       (r.artifact && response.artifact_sha256!==r.artifact) ||
       response.result?.code!==0 || data?.view!==view)return false
    const note=label=>{
      r.missing=r.missing.filter(item=>item!==label && item!==label+'超时')
      if(!r.steps.includes(label))r.steps.push(label)
    }
    if(view==='revision_review'){
      const changes=changeFacts(data,r.progress.credits)
      if(!changes)return false
      r.changes=changes
      delete r.progress.credits
      note('修订对照')
    }else{
      if(data.authority!=='recorded_leads_only')return false
      r.mechanics=mechanismFacts(data)
      note('适用机制')
      if(actor){
        const resource=resourceFacts(data,actor)
        if(!resource)add(r,'角色回能记录')
        else {
          r.resource=resource
          r.missing=r.missing.filter(x=>x!=='角色回能记录')
          note('重点角色回能')
        }
      }
    }
    return true
  }
  async function inspect(r,signal,capture) {
    const p=entry.primary
    await read(r,signal,limits.result,async(hello,query,hasRoom)=>{
      const method=name=>hello.methods?.includes(name)
      const supports=view=>method('candidate.inspect') && hello.features?.includes('candidate.inspect.'+view+'.v1')
      if(!method('candidate.progress')) {
        const summary=await query('candidate.summary',{})
        if(draftRelation({run_id:p.run,input_revision:p.revision,input_sha256:p.sha},summary)!=='matched')throw failed()
        r.summaryOnly=true
        r.verified=true
        r.steps.push('核对稿号')
        add(r,'当前运行的执行证据')
        return
      }
      const params=pilotParams(hello,capture,'candidate.progress',hostTurns(hello,entry.row.task))
      if(params.source_effects && !hasRoom())delete params.source_effects
      const progress=splitPilots(await query('candidate.progress',params),params,capture)
      const s=progress.body
      const fingerprint=s.task_review?.report_basis?.result_fingerprint
      if(!same(p,s) || !currentRun(p,s.run) || !s.execution ||
        (fingerprint && fingerprint!==r.fingerprint)) throw failed()
      r.verified=true
      r.steps.push('自动核对主稿')
      progress.accept?.()
      if(capture?.study?.mechanics && r.sourceLine && !r.preFailure && same(p,r.sourceLine) && validHash(fingerprint) &&
         r.runtime===runtime() && fingerprint===r.fingerprint)capture.sourceLine=r.sourceLine
      r.progress=progressFacts(s,r.pre,r.fingerprint)
      r.artifact=s.run.artifact_sha256
      r.requests=new Map()
      // Share the checked run with the end-of-turn and handoff readers.
      // Drop full timelines, event lists and any raw plan content.
      r.evidence={revision:s.revision,input_sha256:s.input_sha256,run:s.run,task_review:s.task_review,
        input:{kind:s.input?.kind,characters:s.input?.characters,action_count:s.input?.action_count},
        panel_review:s.panel_review,snapshot:s.snapshot,execution:{report_end:s.execution.report_end,
          energy:{bursts:s.execution.energy?.bursts,bursts_truncated:s.execution.energy?.bursts_truncated}}}
      if(!r.pre)add(r,r.preFailure??'输入预检')
      if(r.progress.conflict)add(r,'装备声明差异')
      if(r.progress.shortfall>0)add(r,'爆发能量缺口')
      const diagnostic=async(view,params,label)=>{
        if(!supports(view)){add(r,label);return}
        const request={view,run_id:r.run,...params}
        r.requests.set(label,request)
        try {
          const paramsIn=pilotParams(hello,capture,'candidate.inspect',{action:'diagnostics',request})
          const layer=splitPilots(await query('candidate.inspect',paramsIn),paramsIn,capture)
          const response=layer.body
          if(!acceptDiagnostic(r,request,response))add(r,label)
          else if(view==='revision_review' && capture){
            capture.diagnostic=response
            layer.accept?.()
          }
        } catch(err) {
          if(err.name==='AbortError')throw err
          add(r,label+(err.name==='TimeoutError'?'超时':''))
        }
      }
      // Read current mechanics before spending the remaining time on history.
      const actor=r.progress.actor
      if(r.progress.focus || !r.progress.knownTeam || actor) {
        const params=actor?{actor,limit:16}:{}
        // A character slice includes the team evidence in the same read.
        await diagnostic('mechanic_review',params,'适用机制')
      } else r.steps.push('无相关共鸣')
      await diagnostic('revision_review',{limit:24},'修订对照')
    })
  }
  function verify(p,r,signal,capture) {
    if(r.promise)return r.promise
    if(!r.fingerprint || p.state!=='settled' || !p.run || p.run!==r.run)return
    r.checking=true
    r.promise=inspect(r,signal,capture).catch(err=>{
      if(record===r && (!r.verified || signal?.aborted))invalid=true
      add(r,err.name==='TimeoutError'?'当前运行检查超时':'当前运行检查')
    }).finally(()=>{r.checking=false})
    return r.promise
  }
  function matchReceipt(p,run) {
    return run?.run_id===p.run && run.input_revision===p.revision && run.input_sha256===p.sha &&
      run.state==='settled' && run.calculation_status==='complete' && run.qualification?.can_accept===true &&
      validHash(run.receipt?.result_fingerprint)
  }
  function noteIncomplete(p,r,result) {
    r.incomplete=true
    r.diagnostic=result.run_id===p.run && result.input_revision===p.revision && result.input_sha256===p.sha &&
      result.state==='settled' && result.calculation_status==='diagnostic'
    r.failure='此稿未取得可接纳的完整结果。按运行编号查首个失败位置。'
  }
  async function resume(signal,knownHead) {
    const p=entry.primary
    if(!active() || !p || !validHash(p.sha) || p.submitted)return
    const r=bind(p)
    if(!p.run || p.state!=='settled') {
      if(same(p,knownHead))return
      try {
        const current=await read(r,signal,limits.reconnect,(_,query)=>query('candidate.summary',{}))
        if(!same(p,current))throw failed()
      } catch {if(r===record)invalid=true}
      return
    }
    try {
      const saved=await read(r,signal,limits.reconnect,(_,query)=>query('run.get',{run_id:p.run}))
      if(saved?.calculation_status==='diagnostic' && !r.verified && !r.fingerprint) {
        assertScope(r)
        if(entry.primary.run!==p.run)throw failed()
        noteIncomplete(p,r,saved)
        if(!r.diagnostic)throw failed()
        r.run=p.run
        if(!r.preFailure)await ensurePre(r,signal)
        return
      }
      if(!matchReceipt(p,saved))throw failed()
      r.run=p.run
      r.fingerprint=saved.receipt.result_fingerprint
      await ensurePre(r,signal)
      await verify(p,r,signal)
    } catch { if(r===record)invalid=true }
  }
  async function observe(name,args,result,recorded,signal,capture) {
    const p=entry.primary
    if(!p || !own(p,args) || !validHash(p.sha) || !isBound()) {
      if(!p || record?.session!==entry.session)reset(!!record || invalid || !isBound())
      return
    }
    if(name==='gs_review_handoff')return
    if(!active())return
    if(name==='gs_candidate' && ['summary','progress'].includes(args.action) && same(p,result) &&
       (invalid || record?.runtime && runtime()!==record.runtime)){
      reset()
      return resume(signal)
    }
    if(name==='gs_candidate' && args.action==='diagnostics' && !invalid && record?.verified &&
       !record.checking && sameScope(record) && record.run===p.run && !p.submitted) {
      const label=args.request?.view==='revision_review'?'修订对照':'适用机制'
      if(record.requests?.has(label) && record.missing.some(x=>x.startsWith(label) ||
         label==='适用机制' && x==='角色回能记录')){
        if(acceptDiagnostic(record,args.request,result))record.offered=false
      }
      return
    }
    if(!recorded && !(name==='gs_candidate' && args.action==='preflight'))return
    if(name==='gs_candidate' && args.action==='focus')return resume(signal,result)
    if(name==='gs_candidate' && args.action==='preflight' && same(p,result)){
      const r=bind(p)
      setPre(r,result,'模型预检')
      if(!p.run)await choices.draft(r,mission().aim,args.action,result,signal,capture)
      return
    }
    if(!(name==='gs_calculate'||(name==='gs_run' && ['get','cancel'].includes(args.action)))) {
      if(!record || !same(p,record.head) || record.session!==entry.session)bind(p)
      if(name==='gs_candidate' && !p.run && !args.preview && same(p,result))
        await choices.draft(record,mission().aim,args.action,result,signal,capture)
      return
    }
    if(!result?.run_id || p.run!==result.run_id)return
    const r=bind(p,record?.run!==p.run)
    r.run=p.run
    if(['queued','running','cancelling'].includes(result.state))return
    if(!matchReceipt(p,result)) {
      if(r.verified){invalidate();return}
      noteIncomplete(p,r,result)
      return
    }
    if(r.promise && r.fingerprint!==result.receipt.result_fingerprint){invalidate();return}
    r.fingerprint=result.receipt.result_fingerprint
    await verify(p,r,signal,capture)
    if(args.action!=='cancel' && !signal?.aborted && entry.primary && matchReceipt(entry.primary,result))
      await choices.compare(r,mission().aim,signal)
  }
  function choice(name,args,result) {
    const p=entry.primary,r=record
    if(!p || !r || !own(p,args) || !eligible(r) || args.preview)return
    if(name==='gs_candidate' && !p.run && same(p,result) && !r.sentDraft && r.draftDecision &&
       (result.writes!==false || args.action==='preflight')){
      return {entry:r.draftDecision,sent(){r.sentDraft=true}}
    }
    if((name==='gs_calculate' || name==='gs_run' && args.action==='get') && !r.sentPanel &&
        r.panelDecision && matchReceipt(p,result) && result.receipt.result_fingerprint===r.fingerprint){
      return {entry:r.panelDecision,sent(){r.sentPanel=true}}
    }
  }
  function packet(advice) {
    const view=status(advice)
    if(advice)advice.repeated=repeated(advice)
    const details={mode:'flow',version:flowVersion,modeVersion:entry.row.version,executionState:execution(),...view}
    if(record?.pre?.gap && view.calculation!=='unknown'){
      details.preflightGap={...record.pre.gap,actor:record.pre.actor}
    }
    if(view.calculation==='current' && record?.progress?.actor && record.resource)details.inspectActor=record.progress.actor
    // Automatic preflight is not itself visible to the model. Offer one
    // source pointer on the first current result, without adding a new read.
    if(view.calculation==='current' && view.phase==='review' && !record.offered && record.rule &&
       !record.summaryOnly && details.executionState==='active')
      details.ruleExample={...record.rule,scope:'one_reference',
        reading:'预检中的一处命座原文引用。按当前角色形态核对基础条款、变化与保留条件，再看实际受益者。'}
    const document=entry.primary?.document==null?{}:{document:entry.primary.document}
    if(view.phase==='draft' && view.calculation==='incomplete' && details.executionState==='active' &&
       record?.diagnostic && !record.pre && record.preFailure==='输入预检超时' &&
       record.run===entry.primary?.run && sameScope(record)){
      details.read={action:'preflight',...document,expected_revision:entry.primary.revision}
      details.next='本次未取得输入预检。可用 gs_candidate 按 read 单独补查同稿，无需重算。若仍超时，按运行编号查失败位置。'
    }
    if(view.phase==='draft' && view.calculation==='incomplete' && details.executionState==='active' &&
       record?.diagnostic && !record.prefixOffered &&
       record.run===entry.primary?.run && sameScope(record) && record.pre?.gap && !record.pre.gap.provisional){
      const hello=domain.diagnosticCapabilities?.(entry.session,record.run)
      if(hello?.methods?.includes('candidate.inspect') &&
         hello.features?.includes('candidate.inspect.reaction_window.prefix.v1')){
        details.read={action:'diagnostics',...document,request:{view:'reaction_window',run_id:record.run}}
        details.next+='若缺能涉及反应，可用 read 查已核实的失败前时段。反应机会与实际到账分开核对。'
      }
    }
    if(view.calculation==='current' && view.phase==='review' && view.missing?.length){
      const label=['适用机制','修订对照'].find(key=>record.requests?.has(key) &&
        view.missing.some(x=>x.startsWith(key) || key==='适用机制' && x==='角色回能记录'))
      if(label)details.read={action:'diagnostics',...document,request:{...record.requests.get(label)}}
      return details
    }
    if(record?.run && view.phase==='review' && view.calculation==='current' && !record.summaryOnly &&
        (record.changes?.reactions || record.steps.includes('适用机制'))) {
      const changed=record.changes?.reactions>0
      details.read={action:'diagnostics',...document,request:{view:changed?'revision_review':'mechanic_review',run_id:record.run,
        ...(changed?{limit:24}:details.inspectActor?{actor:details.inspectActor}:{})}}
    }
    return details
  }
  function firstReview(name,args,result,view) {
    const r=record,p=entry.primary
    if(!r?.progress?.core || r.shown || !active() || !sameScope(r) || !own(p,args) ||
       view.phase!=='review' || view.calculation!=='current' || r.run!==p.run ||
       !(name==='gs_calculate'||name==='gs_run' && ['get','cancel'].includes(args.action)) ||
       !matchReceipt(p,result) || r.fingerprint!==result.receipt.result_fingerprint)return
    return showReview(r.progress.core,r.run,p.document)
  }
  function delivered(view,shown=false) {
    // One pointer per failed run. A reply to that read must not ask the
    // assistant to repeat it, even if no verified prefix was available.
    if(record?.diagnostic && view?.calculation==='incomplete' && sameScope(record) &&
       view.read?.request?.view==='reaction_window' && view.read.request.run_id===record.run)
      record.prefixOffered=true
    if(record && !record.checking && record.verified && view?.calculation==='current' &&
       view.modeVersion===record.version && view.draftRevision===record.head.revision){
      record.offered=true
      if(shown)record.shown=true
    }
  }
  // Only bind a draft to the selected input. It has no calculation fingerprint.
  function prepareDraft(args,signal) {
    const p=entry.primary
    if(!active() || !own(p,args) || !validHash(p.sha) || args.revision!==p.revision || invalid || p.submitted)throw failed()
    const r=bind(p)
    return {verify(review){
      signal?.throwIfAborted()
      assertScope(r)
      if(invalid || entry.primary.submitted || !same(entry.primary,review) ||
         review.run_id!=='draft-'+p.revision || review.result_fingerprint!==null)throw failed()
      return []
    }}
  }
  // Called before inbox.submit. We check again inside the inbox immediately
  // before the synchronous write, including the authoritative review tuple.
  async function prepare(args,signal) {
    const p=entry.primary
    if(!own(p,args) || !p.run || p.run!==args.run_id)throw failed()
    if(['queued','running','cancelling'].includes(p.state))return {reply:{submitted:false,state:'run_pending',
      message:'尚未取得本稿的最终回执。请用 gs_run get 读取同一计算编号。'}}
    if(p.state!=='settled')throw failed()
    if(p.submitted && domain.reviewStatus)return {reply:await domain.reviewStatus(entry.session,p.run)}
    if(!active())throw failed()
    if(reviewHeld(entry.row.task))throw Error('本次委托仅保留候选，未送审。')
    // A diagnostic result has no acceptable fingerprint. A mistaken submit
    // must not consume or invalidate its same-run recovery instructions.
    const diagnostic=()=>!invalid && record?.diagnostic && sameScope(record) &&
      record.run===p.run && entry.primary.run===p.run && !record.verified
    if(!record?.fingerprint && !diagnostic())await resume(signal)
    if(diagnostic())return {reply:{state:'review_limited',submitted:false,reason:'diagnostic_only',
      message:'本次计算只有诊断结果，未创建审核卡。按本稿缺口或运行编号查失败位置，修订后重新计算。'}}
    const r=record
    if(!r)throw failed()
    await r.promise
    assertScope(r)
    if(invalid || !r.verified || !r.fingerprint || p.run!==r.run || entry.primary.run!==r.run)throw failed()
    const view=status(),partial=args.delivery==='partial'
    if(!r.offered)return {reply:{state:'review_ready',submitted:false,message:'主稿核查已返回，请先读本次变化。尚未送审。'}}
    const limited=limitedDelivery(r.missing,partial,entry.row.task?.turns?.at(-1))
    if(limited)return {reply:limited}
    const notes=reviewNotes(view,partial)
    const verify=review=>{
      signal?.throwIfAborted()
      assertScope(r)
      if(invalid || !same(entry.primary,review) || review.run_id!==r.run || entry.primary.run!==r.run ||
        review.result_fingerprint!==r.fingerprint)throw failed()
      return notes
    }
    return {verify,evidence:r.evidence}
  }
  function evidence() {
    if(record && !invalid && !record.checking && sameScope(record) && entry.primary.run===record.run)return record.evidence
  }
  const reading=(name,args,out,showZones=false)=>{
    if(!active())return
    if(name==='gs_candidate' && args.action==='preflight' &&
       (out.flow?.calculation==='incomplete' || draftPriority(record?.pre)))return
    return readingPrompt(name,args,out,entry.primary,showZones)
  }
  return {reset,invalidate,execution,status,instruction,advised,packet,firstReview,delivered,beforeCalculate,observe,resume,prepare,prepareDraft,evidence,reading,choice}
}
