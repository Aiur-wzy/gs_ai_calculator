import { digest, editable } from './task-store.mjs'
import { checkSelectedPanels } from './request-stats.mjs'
import { statedWindow } from './flow/overview.mjs'
import { asksForCard, directText, reviewChoice, withoutReviewHold } from './review-intent.mjs'

// In an enumeration, require action terms on both sides of a standalone
// noun. Leave other occurrences (including a separate stop) for the veto.
const timingTerm='(?:动作间隔|动作时长|前摇|后摇|硬直|衔接|切人|接球|冲刺|闪避|跳跃)'
const listedCancel=new RegExp(
  String.raw`(${timingTerm}[ \t]*、[ \t]*)取消(?=[ \t]*、[ \t]*(?:必要的|可选的)?(?:${timingTerm}|等待))`,'gu')

// The introductory example uses 算. Require a direct request and a combat
// metric in the same clause. Bare 算 and mentions of DPS are ambiguous.
const shortRequest=/^(?:(?:请|麻烦)(?:你)?(?:帮我)?|帮我)[ \t]*(?:直接)?算/u
const damageTarget=/^[^，,。！？!?；;：:\n]{0,80}(?:伤害|(?<![a-z])DPS)(?:吧)?[ \t]*(?=$|[，,。！!；;\n]|并(?:核对|送审))/iu

// A request can leave useful evidence without asking DSH to continue a turn.
// Keep ambiguous instructions in memory until a successful write is observed.
export function turnIntent(payload, task) {
  const user = payload.messages?.findLast(m=>m.source?.kind==='user')
  const text = user?.content?.filter(b=>b.type==='text').map(b=>b.text).join('\n')
    .replaceAll('\r\n','\n').replace(/^[ \t\n]+|[ \t\n]+$/gu,'')
  if (!text) return
  const direct = directText(text)
  const turn={text,message:user.id ?? digest(text),hash:digest(text)}
  if(asksForCard(direct) && task?.records?.some(row=>row.role==='primary'))
    return {review:{...turn,reviewOnly:true}}
  // A combat cancel describes an input. Only mask unambiguous action
  // terminology for intent detection. Keep the complete user turn as proof.
  const intent=withoutReviewHold(direct)
    .replace(listedCancel,'$1')
    .replace(/(?:冲刺|闪避|跳跃|跳|切人|切换角色|普攻|技能|重击|闪|后摇)\s*取消(?!\s*(?:任务|执行|本次|拉表|计算|请求|操作|方案))/gu,' ')
    .replace(/取消(?:攻击|技能|普攻|重击|动作)?(?:前摇|后摇|硬直|动画)/gu,' ')
    .replace(/\b(?:dash|jump|swap|animation)[ -]cancel(?:s|led|ling)?\b/giu,' ')
  const hold=task && reviewChoice(text)==='hold'?{hold:turn}:undefined
  if (/暂停|不要继续|停止|取消|先别|(?:先不|暂不|不(?:要|用|需|必))(?:再|继续|开始|立即|实际)?(?:拉表|重算|算|计算|做|修改|执行)|仅(?:需)?(?:讨论|规划|分析|查看)|只(?:问|看|讨论|分析)|\b(stop|pause|cancel|don't|do not)\b/iu.test(intent)) return hold
  const action=/请(?:直接|你|继续|帮我)?(?:做|算|改|排|计算|拉表|复算|生成)|帮我(?:做|算|改|排|计算|复算)|现在开始|从(?:空白|零)(?:做|排|开始|独立)|(?:开始|继续)(?:计算|拉表|排轴)/u
  const follow = task && /继续|沿用|重算|改为|改成|换成|加上|调整|修复|接着|复算|允许部分交付|\b(continue|retry)\b/iu.test(intent)
  const short=shortRequest.exec(intent)
  const damage=short && damageTarget.test(intent.slice(short[0].length))
  // Keep existing rotation requests such as 帮我算一轮. 算一下 on its own
  // must not turn an unrelated arithmetic question into an execution task.
  const rotation=/算一|算出|算完/u.test(intent) && (!short || /配装|角色|队伍|阵容|技能|[一二两三四五六七八九十\d]轮/u.test(intent))
  if (!follow && !damage && !rotation && !/拉表|计算|排轴|重算|只算草稿|做一|生成.{0,24}(方案|循环)|\b(calculate|simulate|build|optimize)\b/iu.test(intent)) return hold
  const question=/[?？]\s*$/.test(intent) ||
    (short && /[?？]|[吗呢][。！!\s]*$|怎么|如何|为什么|这句话|这句指令|提示词|示例|措辞|改写|润色|翻译/u.test(intent)) || (!action.test(intent) &&
    /怎么|如何|是否|为什么|能否|可以吗|解释|介绍|先说|仅问|只想了解|请问|先(?:规划|讨论|分析)/u.test(intent))
  const separate=/继续|沿用|对照|对比|比较|试验|副本|保留原|另(?:开|做|存)|\b(compare|comparison|trial|continue)\b/iu.test(intent)
  const reset = /新(?:的)?(?:任务|题目)|重新开始|新开一题/iu.test(intent) ||
    (!separate && /从(?:空白|零)|from scratch/iu.test(intent))
  turn.reset=reset
  return question ? {pending:turn} : {active:turn}
}

export function taskTurn(payload,task) {
  return turnIntent(payload,task)?.active
}

export function progressHints(snapshot, task, mode) {
  const {input,run,execution,task_review:review}=snapshot ?? {}
  const differences=[]
  const note=(id,summary,tool)=>differences.push({id,summary,actionable:true,recovery:{tool}})
  if (!input) note('task.empty','没有已绑定的主方案。','用 gs_candidate task 检查已有文档，focus 选主稿。从空白开始则用 new_board、arrange 和 prepare。')
  else if (input.kind==='genshin-whiteboard') note('task.board','当前仍是白板。','用 validate_board 检查，再按最新修订 prepare。')
  else if (!input.characters?.length) note('task.team','计算输入还没有角色。','在当前修订查看 assist 的可用操作，先加入角色并核对配装。')
  else if (!input.action_count && !execution) note('task.actions','当前输入未见动作。','如需排轴，先建立动作与命中绑定，再做预检。')
  else if (!run) note('task.run','此版输入尚无对应的计算记录。','用 preflight 检查后，以当前修订和输入摘要调用 gs_calculate。')
  else if (['queued','running','cancelling'].includes(run.state)) note('task.running','计算仍在处理中。','等待后用 gs_run get 读取一次结果。')
  else if (run.state!=='settled' || !execution || run.can_accept===false) {
    note('task.result','此版输入还没有可核实的有效计算结果。','用 diagnostics 查当前运行状态和错误，检查版本和输入后决定是否重算。')
  } else {
    const energy=execution.energy
    if (energy?.bursts?.some(b=>b.deficit>0)) note('task.energy','回放中有爆发能量缺口。','核对缺口前的产球、前后台和冷却，调整后复算。')
    const text=task.turns.at(-1).text
    if(snapshot.task_review?.host_turns?.latest_status==='verified' &&
       snapshot.task_review.latest_task_text_fingerprint===digest(text)){
      const choice=checkSelectedPanels(text,snapshot)
      if(choice)note('task.main_stats','选用的圣遗物主词条可能偏离原题。',choice)
    }
    const match=[...text.matchAll(/(?:共|总时长|截止|截至|总计|时限|全程)\s*(\d+(?:\.\d+)?)\s*(?:s|秒)/gi)]
    const requested=mode==='flow'?statedWindow(task):match.length===1?Number(match[0][1]):undefined
    if (Number.isFinite(requested) && Number.isFinite(execution.report_end) && Math.abs(requested-execution.report_end)>0.001) {
      note('task.cutoff','报告时间与本轮要求可能有差异。','核对统计截止和最后命中，区分模板周期和 DPS 分母。')
    }
  }
  // A worker finding can contain quotes or user text. Never put it into a
  // privileged prompt. The full detail is available as a normal tool result.
  if (review?.differences?.some(d=>d.actionable && d.id!=='system.task_review_not_declared')) {
    note('task.recheck','引擎的任务对照里仍有待复查的差异。','用 gs_candidate progress 读 task_review，按原题判断是否适用。')
  }
  return differences
}

export function hostTurns(hello,task) {
  return hello?.features?.includes('candidate.progress.user_turns.v1') && task?.turns?.length
    ? {user_turns:task.turns,user_turn_count:task.revision} : {}
}

// The model may have read an earlier progress snapshot and then edited,
// recalculated and submitted. Compare only the submitted run. This read
// cannot apply the document, invalidate the ticket or ask for a resubmit.
export async function reviewSubmission(saved,task,hello,invoke,evidence) {
  const latest=task?.turns?.at(-1)
  if(!latest||latest.truncated||saved.document_state!=='waiting_for_user'||saved.draftOnly||
     saved.calculation_state!=='accepted'||!saved.run_id||!saved.input_sha256||
     !saved.result_fingerprint||!Number.isSafeInteger(saved.revision))return saved
  const fallback={...saved,task_review_scope:'unverified',
    review_hint:'审核卡已提交。未取得对应运行的原题核对。请读 progress 核实修订和结果，无需重复提交。'}
  try{
    const info=await hello()
    const params=hostTurns(info,task)
    if(!params.user_turns||!info.methods?.includes('candidate.progress'))return saved
    const snapshot=evidence??await invoke('candidate.progress',params)
    const {run,task_review:review}=snapshot
    if(snapshot.revision!==saved.revision||snapshot.input_sha256!==saved.input_sha256||
       run?.run_id!==saved.run_id||run.input_revision!==saved.revision||run.input_sha256!==saved.input_sha256||
       run.state!=='settled'||run.calculation_currency!=='current'||run.can_accept!==true||
       review?.contract!=='genshin-task-evidence-v1'||review.binding!=='bound'||
       !review.input_fingerprint||review.report_basis?.result_fingerprint!==saved.result_fingerprint||
       review.host_turns?.latest_status!=='verified'||review.host_turns.total!==task.revision||
       review.host_turns.latest_text_fingerprint!==review.latest_task_text_fingerprint||
       review.latest_task_text_fingerprint!==digest(latest.text))return fallback
    const panel=checkSelectedPanels(latest.text,snapshot)
    return {...saved,task_review_scope:'current_conversation',task_review:review,
      ...(panel?{request_advisory:panel}:{})}
  }catch{return fallback}
}

// A committed finding is saved without conversation text. Its worker-only
// review consequently cannot see the original task. Re-read the *same* head
// with the host turns, outside the write transaction and its replay journal.
// A failed read must never turn a successful note into a retryable write.
export async function reviewFinding(result, task, hello, invoke) {
  const saved=result.operation?.data?.task_review
  if (!result.writes || result.operation?.code || !saved) return result
  const local={
    ...result,task_review_scope:'saved_findings_only',
    review_hint:'记录已保存。本回执只比较已保存的记录，原题对照请读 progress，无需重写。'
  }
  if (!task?.turns?.length || !Number.isSafeInteger(result.task_revision)) return local
  try {
    const info=await hello()
    const params=hostTurns(info,task)
    if (!params.user_turns || !info.methods?.includes('candidate.progress')) return local
    const now=await invoke('candidate.progress',params)
    if (!now.task_review?.host_turns || now.revision!==result.revision ||
        now.input_sha256!==result.input_sha256 || now.task_revision!==result.task_revision ||
        now.run?.run_id!==result.run?.run_id || now.run?.state!==result.run?.state) return local
    return {...result,task_review_scope:'current_conversation',
      operation:{...result.operation,data:{...result.operation.data,task_review:now.task_review}}}
  } catch {
    return local
  }
}

export function taskPort(domain, stateFor) {
  return {async read(agent,signal) {
    const entry=stateFor(agent)
    if (!entry || !editable(entry.row.mode) || !entry.current || entry.current.observedOnly || entry.planning() || !entry.row.task) return
    const {row:{task,version},current,activity,session,primary}=entry
    if (task.turns.at(-1).hash!==current.hash || entry.waiting) return
    let snapshot, differences=[]
    if (activity && session && entry.scoped) {
      const deadline=AbortSignal.timeout(8000)
      const bound=signal ? AbortSignal.any([deadline,signal]) : deadline
      const hello=await domain.hello?.()
      if (hello && !hello.methods?.includes('candidate.progress')) return
      if (stateFor(agent)!==entry || version!==entry.row.version || current!==entry.current) return
      snapshot=entry.flow?.evidence()??await domain.request(session,'candidate.progress',hostTurns(hello,task),undefined,bound)
      if (stateFor(agent)!==entry || version!==entry.row.version || current!==entry.current ||
          activity!==entry.activity || entry.waiting || entry.planning()) return
      differences=progressHints(snapshot,task,entry.row.mode)
      const verified=primary?.run===snapshot.run?.run_id && primary?.revision===snapshot.revision &&
        primary?.sha===snapshot.input_sha256 && (primary?.reviewed||primary?.submitted)
      if (snapshot.execution && !differences.length && !verified) {
        differences.push({id:'task.report',summary:'尚未读取当前运行的报告。',actionable:true,
          recovery:{tool:'用 gs_review_result 核对统计口径、逐击和增益，再交付。'}})
      }
    }
    if (activity && !entry.scoped) differences=progressHints(null,task)
    return {binding:'bound',activity,review:{contract:'genshin-task-evidence-v1',authority:'advisory_only',
      acceptance_effect:'none',task_id:task.id,source_version:task.revision,execution_intent:'execute',
      latest_task_text_fingerprint:current.hash,input_fingerprint:snapshot?.input_sha256,differences}}
  }}
}
