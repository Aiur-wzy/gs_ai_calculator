// Use verified local receipts only. No user-provided strings enter the
// system context. Workflow hints never schedule a run or assert acceptance.
import {checkPanelRequest, checkSelectedPanels} from './request-stats.mjs'

const number=value=>Number.isSafeInteger(value)&&value>=0 ? value : null
function reductionHint(review) {
  if(number(review?.negative_count)>0)
    return '请看 enemy_reductions.samples。减抗、减防和无视防御填正的减幅。减抗 20% 用 res_shred=0.2，填负值会提高抗性。若有意加强敌方，可保留并注明。'
}
function equipmentHint(review) {
  if(number(review?.conflicting_groups)>0)
    return '手工增益的来源编号与提供者穿戴的装备不一致。按 equipment_sources.samples 的路径核对 owner 和 source_id。团队增益提供者与受益者可以不同。'
}
function publicationHint(review) {
  if (number(review?.notice_count)>0||number(review?.unresolved)>0)
    return '请看 publication_review。逐项核对本题已同意的资料和未核实的身份。相同范围已有同意时保留标注，未决定时先询问。'
}
const rollAdvice='声明的副词条超出可分配上限。检查 roll_feasibility 或 declared_roll_conflicts。保留题目预算，调整争用同一部位的词条后重查面板。用户指定理论值时可保留并说明。'
export function draftStage(action,result) {
  const counts=result.counts?.after
  if (action==='new_board') return {phase:'board',stage:'已建白板，待加入队伍'}
  if (action==='arrange' && number(counts?.team)!==null && number(counts?.actions)!==null) {
    const {team,actions}=counts
    return {phase:actions?'rotation':'roster',stage:'白板已有 '+team+' 人，'+actions+' 个动作'}
  }
  if (action==='prepare') return {phase:'prepared',stage:'已转计算输入，待补机制'}
  if (action==='preflight') {
    const check=result.preflight
    const checks=check?.preflight?.checks??check?.checks
    const actionCheck=checks?.action_timing??check?.action_check
    const energyCheck=checks?.declared_energy??check?.energy_check
    if (actionCheck?.status==='failed')return {phase:'timing',stage:'预检发现动作冲突'}
    if (energyCheck?.status==='failed')return {phase:'energy',stage:'预检发现能量缺口'}
    if (number(result.application_review?.unbound?.records)>0)
      return {phase:'contact',stage:'有命中缺少附着、档案或目标'}
    if (result.application_review?.code==='element_mismatch')return {phase:'application',stage:'命中与附着档案的元素不一致'}
    const missing=actionCheck?.first_issue
    if (missing?.code==='missing_information' && typeof missing.path==='string' &&
        /\.(?:switch_allowed_at|occupation_end)$/.test(missing.path))return {phase:'occupation',stage:'缺动作占用或可切人时间'}
    if (result.field_areas?.code==='stellar_area_mismatch')return {phase:'areas',stage:'星超导直伤与附着区域待核对'}
    if (result.effect_inventory?.basis==='current_input_and_composition' &&
        result.effect_inventory.acceptance_effect==='none' && number(result.effect_inventory.pending_bindings)>0)
      return {phase:'effects',stage:'组合报告有待核效果'}
    if ([checks?.action_associations,actionCheck,energyCheck].some(item=>
        item?.first_issue?.first_missing_input?.code==='effect_pending'||item?.first_issue?.code==='effect_pending'))
      return {phase:'effects',stage:'组合报告有待核效果，检查未完成'}
    if ([actionCheck?.status,energyCheck?.status,checks?.action_associations?.status].includes('not_checked'))
      return {phase:'skipped',stage:'预检有未执行项'}
    return {phase:'review_checks',stage:'已读取预检，待核对各项'}
  }
  if (action==='fill' && Array.isArray(result.gaps)) {
    if (number(result.declarations?.application_review?.unbound?.records)>0)
      return {phase:'contact',stage:'有命中缺少附着、档案或目标'}
    if (result.declarations?.application_review?.code==='element_mismatch')
      return {phase:'application',stage:'核对伤害元素与附着档案'}
    if (result.declarations?.field_areas?.code==='stellar_area_mismatch')
      return {phase:'areas',stage:'星超导直伤与附着区域待核对'}
    const missing=result.declarations?.missing_reaction_type
    if (['stellar','lunar','transformative'].some(k=>number(missing?.[k])>0))
      return {phase:'reaction',stage:'有非普通伤害尚缺反应类型'}
    const count=result.gaps.length+(number(result.gaps_omitted)??0)
    if(count) return {phase:'inputs',stage:'计算输入有 '+count+' 项待补'}
    if(result.execution_validation?.status==='issues')return {phase:'inputs',stage:'计算输入有待检查项'}
    return {phase:'check',stage:'已填写，待核实与预检'}
  }
  return {}
}

// No access to other tools, URLs or messages is needed to notice that a
// draft has gone several steps without a new domain receipt. Keep the
// marker in memory for this agent, turn and step sequence only.
export function stepPace(entry, step) {
  const last=entry.pace
  if(!entry.current || entry.current.observedOnly || entry.waiting || entry.planning() ||
    !entry.primary || entry.primary.run || entry.primary.submitted || !Number.isSafeInteger(step)){
    entry.pace=null
    return
  }
  if(last?.turn===entry.turn && last.step===step)return
  const same=last && last.turn===entry.turn && last.step+1===step && last.activity===entry.activity
  entry.pace={turn:entry.turn,step,activity:entry.activity,gap:same?Math.min(4,last.gap+1):0}
}

export function advice(entry) {
  if(!entry?.current||entry.current.observedOnly||entry.waiting||entry.planning())return
  const p=entry.primary
  if(p?.submitted||p?.run)return
  if(!p && entry.row.task?.records?.length)return
  const supported=entry.methods
  const has=op=>supported?.includes('candidate.'+op)
  const phase=p?.phase??(p?'edited':'start')
  const count=entry.reads
  const stage={
    start:'先用 summary 找当前输入。从空白做新题可用 new_board。',
    board:has('arrange')?'已建白板。下一步可用 arrange，只提交 request.team 与 duration，把已确认的角色、命座和装备先保存。暂不确定的动作稍后再排。':'先用 guide 查看本组件支持的队伍编辑方法。',
    roster:has('arrange')?'已加队伍。按用户顺序用 arrange 追加 segments，分开首轮、重复段和尾段。每段指定 starts 和动作，登记跨段换人。相同动作尽量沿用相同的段内 ID，段名和轮次会自动区分。':'核对白板队伍，继续添加动作。',
    rotation:'先核对动作数量与时点。补齐所有动作后用 prepare 转原生输入，面板、收益、能量和命中在转换后声明。',
    prepared:has('fill')?'按组 fill。先登记前台、敌人与统计窗口，再补面板与动作。需要动态反应时先决定元素模型、附着组和资格。先验证一组普通及特殊分量，再按段复用。':'核对每个动作的能力、面板和事件。',
    reaction:'检查 declarations。手填非普通命中需要 reaction.type。动态附着和领域应走元素模型、普通命中附着与独立特殊事件，避免把同一分量手填两次。按 guide 选择合适路径再展开多轮。',
    effects:has('inspect')?'用 gs_candidate 的 action="compose"，request={"view":"effect_requirements"} 读取当前组合报告。可按 binding_id 筛选。核对来源、触发条件、实际覆盖和未计依据后再预检。草稿中 effect_bindings 为空也可能有待核项。':'按当前配装逐项核实效果，再重新预检。',
    skipped:'部分检查未运行。查 preflight.preflight.checks 或旧版 preflight.checks 的 first_issue 和 first_missing_input，先修前置项。效果待核实时查 compose 的 effect_requirements，按来源逐项确认。',
    timing:'查 action_timing.first_issue。角色不在场或动作重叠时，核对切人顺序、动作占用与可切出时点。冷却或次数不足时，再跨轮核对施放间隔、基础冷却和题目允许的减冷却条件。固定条件冲突时请用户决定改哪项。额外假设单独放在 trial 试算，不能代替原题结果。',
    energy:'查首个能量缺口前的产球、切人、收球和直接回能记录。先核实武器持有者是否在场、触发概率和粒子飞行时间。按题面调整动作或预算，不能无依据提前到账、提高产球或更改消耗。',
    occupation:has('fill')?'查 first_issue 的具体缺项。用 fill 的 actions.select 选择同类动作，按资料补相对起手的秒数。switch_allowed_at 对应 switch_after，occupation_end 对应 occupation。只改 status 不能补数值。':'核实动作占用和可切人时点，再编辑缺少的数值。',
    contact:'查 application_review.unbound 的位置并补齐 application、profile_id 和 target_id。只造成伤害时绑定同元素 application:none 档案，省略 gauge_units 和 icd。已有档案时按 guide 的 hit_migration.applications 补齐普通模式。动作通过仍可能缺命中声明。',
    application:'查 application_review。即使不附着也要按伤害元素分别提供 application=none 的档案。核实后预览 nonapplying_splits。不要用无冷却附着或落空代替不附着。',
    areas:'看 preflight 或 progress.declarations 的 field_areas。核对普通附着和直伤的区域，确认首笔直伤前已触发建域。只有确认同一战场且附着区域正确时才预览建议的修订。',
    review_checks:'核实本次动作和能量是否已实际检查。有限循环和稳态分开说明。确认可计算后带修订及输入摘要发起计算。',
    inputs:has('fill')?'按 fill 的 gaps 继续补对应模板。已声明的行先核对，需要改值用 patch。':'查已有输入和待补项。',
    check:'核实选定玩法所需的机制是否已实际填入，再做 preflight。通过输入检查无法证明所有机制已实现。',
    edited:'用 progress 或 summary 核对已写入内容，优先完成已有草稿。',
  }[phase]
  if(!stage)return
  const suggestion=[stage]
  if(['roster','rotation'].includes(phase) && entry.features?.includes('candidate.arrange.steps.v1'))
    suggestion.push('连续动作可按起手间隔一次填写，见 guide 的 start 主题中 spacing。先补齐各段和切人，prepare 后不能再 arrange。')
  if(entry.pace?.gap===4 && entry.pace.activity===entry.activity && entry.pace.turn===entry.turn)
    suggestion.push('已有多步未回到工作台。先把有依据的部分按当前修订保存，列出影响计算的待核实项。若已查到的资料重复，先做可以验证的部分，再定向补查。用户要求先查证的内容按其要求处理。')
  else if(count>=8) suggestion.push('连续 '+count+' 次查询尚未产生主方案修改。资料不足时区分缺字段、待审核、空索引和已知事实。保存已明确部分，按缺口定向查证。单个来源不可用时避免重复访问。')
  return {phase,read_count:count,revision:p?.revision??null,suggestion:suggestion.join(''),authority:'advisory_only'}
}

// A declared manual hit does not say whether the user *wanted* dynamic
// simulation. Offer a check at authoring time, never block or retry a run.
export function declarationHint(text,decl) {
  if(typeof text!=='string' || !decl || decl.elemental_model_declared!==false) return
  if(!/附着|领域|反应覆盖|反应次数|\b(?:aura|icd|field uptime)\b/iu.test(text) ||
     /(?:固定|手填|静态|预设|忽略|不(?:用|必|需|算|计|考虑|模拟|核查)|跳过)[^，。；\n]{0,12}(?:附着|领域|反应|层数)|(?:领域|附着|层数).{0,6}(?:固定|手填|忽略|跳过)|\b(?:static|skip|ignore)\b/iu.test(text)) return
  if(!['lunar','stellar','transformative'].some(k=>number(decl.manual_by_system?.[k])>0))return
  return '当前有手填反应，未声明动态附着。要核查实际反应或领域，先查 gs_query_data 的 reaction_profiles，按 guide 预览普通命中的附着、独立直伤与模型。已有模板可查 hit_migration。固定层数不能验证实际覆盖，保留近似须说明。'
}

function resourceHint(review){
  if(review?.basis!=='reviewed_hit_resource'||review.acceptance_effect!=='none'||!Array.isArray(review.items))return
  const rows=review.items.filter(row=>row?.owner_presence==='frontline'&&row.positive_damage===true)
  const notes=[]
  if(rows.some(row=>row.kind==='particles'&&row.critical_outcome==='critical'))
    notes.push('产球须由持有者在前台造成正伤害并暴击。后台命中不触发，离场后才接球可以。')
  if(rows.some(row=>row.kind==='cooldown_restore'&&row.damage_type_id==='damage.elemental_skill'))
    notes.push('恢复次数须由持有者在前台以元素战技造成正伤害。')
  if(notes.length)return 'weapon_trigger_review 列出了当前配装中已核对的触发条件。'+notes.join('')+
    '按每项 success_cooldown 和合格命中核对。手填的额外来源须单独说明。'
}

function observationAdvice(obs) {
  if(obs?.scope!=='saved_run_examples' || obs.acceptance_effect!=='none')return
  const notes=[]
  if(number(obs.assumed_no_icd?.allowed)>0)
    notes.push('有 '+obs.assumed_no_icd.allowed+' 次附着按假定无冷却放行。查 /result/elemental/trace 的 trace_index，对照 attack_origins 与 icd_groups 的序列和共享标签。')
  if(number(obs.sequence_exhausted?.blocked)>0)
    notes.push('有 '+obs.sequence_exhausted.blocked+' 次超出有限附着序列而被拦下。序列用尽后等计时重置，不会自动循环。按 trace_index 查 attack_origins 原序列和 icd_groups 共用者，确认是否有意限制。')
  if(number(obs.mixed_crit_groups)>0 || number(obs.crit_above_cap?.rows)>0)
    notes.push('核对 buff_coverage 中双暴增益适用的伤害体系及条件。hit_index 指向 /result/hits，峰值 peak 用 1 表示 100%。')
  if(number(obs.weapon_before_action?.buff_index)!==null)
    notes.push('武器增益早于持有者首次动作，核对常驻、预叠或命中后叠层。')
  if(number(obs.weapon_other_frontline?.observed)>0)
    notes.push('按 first_t 检查后台武器产球。查预检的 weapon_trigger_review 和 energy_hit_timing，按条件排除错误来源后复算。')
  if(Number.isFinite(obs.nearest_credit?.seconds_to_cast) && obs.nearest_credit.seconds_to_cast>=0)
    notes.push('核实最接近爆发的补足时点 nearest_credit，检查实际飞行时间和同刻顺序。')
  if(notes.length)return {phase:'review',authority:'advisory_only',
    suggestion:'按本次 run_observations 复核。'+notes.join('')+
      '用相同 run_id 查原始记录，resource 为 calculated，buff_index 是 /plan/manual_template/buffs 下标。只按有依据的条件修订，用户约定的近似保留并说明。'}
}

function levelAdvice(review) {
  const rows=Array.isArray(review?.items)?review.items.filter(x=>x?.status==='pending' &&
    Array.isArray(x.level_ranks) && x.level_ranks.length && (x.declared || x.undeclared)):[]
  // An explicit declaration addresses a missing value, not the source of
  // the level. Never promote an author's choice to engine verification.
  if(rows.length && rows.length===review.pending_level_slots && rows.every(x=>!x.undeclared &&
     Number.isSafeInteger(x.candidate_level) && Object.keys(x.declared??{}).length===1 &&
     number(x.declared[x.candidate_level])>0))
    return '待核加级已有等级声明，与候选值相符。按 level_ranks 对照命座原文和所用倍率。已有依据可沿用，自动核验仍未完成。'
  return '有已用技能存在待核加级。查 talent_review.items 的 level_ranks 对应的命座原文，核实后手填实际等级和倍率。不能直接套用基础等级或 candidate_level。'
}

export function toolAdvice(entry,name,args,result) {
  if(name==='gs_review_result' && !entry.waiting && !entry.planning() && !entry.primary?.submitted &&
     entry.primary?.document===(args.document??null) && args.run_id && entry.primary?.run===args.run_id &&
     result?.view==='summary' && result.offset===0 && result.artifact_sha256)
    return observationAdvice(result.run_observations)
  if(name==='gs_query_data' && !entry.waiting && !entry.planning()){
    const suggestion=checkPanelRequest(entry.current,args,result)
    if(suggestion)return {phase:'panel_request',authority:'advisory_only',suggestion}
  }
  const mismatch=number(result?.talent_review?.different_abilities)
  const unresolved=number(result?.talent_review?.pending_level_slots)
  const impossible=Array.isArray(result?.panel_selections)&&
    result.panel_selections.some(row=>row?.roll_feasibility?.status==='infeasible')
  const rankCheck=unresolved>0?levelAdvice(result.talent_review):''
  if(name==='gs_candidate'&&args.action==='fill'&&(mismatch>0||unresolved>0||impossible)&&!entry.waiting&&!entry.planning()&&
     entry.primary?.document===(args.document??null)&&result.revision===entry.primary.revision){
    const different=mismatch>0?(args.preview?'预览发现 ':'当前输入有 ')+mismatch+' 项等级与同槽天赋不同。先查 talent_review 中的 declared、table_level 与实际取值表。' +
      (args.preview?'如发现取错，改完倍率和等级再提交。':'如发现取错，先恢复或修订再扩展。')+
      '跨技能取值或外部加级请按实际依据判断。':''
    return {phase:mismatch>0||unresolved>0?'talent_review':'panel_review',revision:result.revision,authority:'advisory_only',
      suggestion:(impossible?rollAdvice:'')+different+(unresolved>0?rankCheck:'')}
  }
  if(name==='gs_candidate' && ['fill','progress'].includes(args.action) &&
      !args.preview && entry.primary?.document===(args.document??null) &&
      result?.revision===entry.primary?.revision && !entry.waiting && !entry.planning()) {
    const declarations=args.action==='fill'?result?.declarations:result?.input?.declarations
    const factors=declarations?.multipliers
    const executed=result.execution
    const focus=args.action==='progress' && !entry.primary?.submitted && result.run?.run_id &&
      result.run.run_id===entry.primary?.run && result.run.calculation_currency==='current' &&
      result.review_focus?.run_id===result.run.run_id && result.review_focus
    const hint=[reductionHint(declarations?.enemy_reductions),equipmentHint(declarations?.equipment_sources),
      focus?.level_slots?.length>0 && '看 review_focus.level_slots 的角色、槽位和能力 ID。缺等级声明不能单独认定倍率有错。',
      focus?.available_views?.includes('mechanic_review') && result.input?.resonance &&
        '看 input.resonance。用 diagnostics 的 mechanic_review 核对本次反应和目标取样，传 actor 可定位进度事件。缺记录先查合并来源或面板。',
      focus?.available_views?.includes('revision_review') &&
        '若改过轴，查 diagnostics 的 revision_review 对照上一份可比实算。结合 review_focus.samples 复查截止点。独立计时或合理空窗可保留。',
      args.action==='progress' && !entry.primary?.submitted && executed?.cast_comparison?.basis==='reported_formula_references' &&
        executed.cast_comparison.acceptance_effect==='none' && result.run?.run_id &&
        result.run.run_id===entry.primary?.run && result.run.calculation_currency==='current' &&
        'cast_comparison 提供两击的来源对照。only_here 仅表示引用不同，有明确触发依据时再判断，正常差异无需修改。',
      declarationHint(entry.current?.text,declarations),
      args.action==='progress' && publicationHint(result.publication_review),
      args.action==='progress' && (number(result.review_checks?.counts?.declared_roll_conflicts)>0 ||
        (Array.isArray(result.panel_review?.declared_roll_conflicts)&&result.panel_review.declared_roll_conflicts.length>0)) && rollAdvice,
      args.action==='progress' && checkSelectedPanels(entry.current?.text,result),
      number(result.review_checks?.counts?.level_differences)>0 && '送审前核对 preflight 的 talent_review，实际使用的倍率可能取错等级。',
      number(result.review_checks?.counts?.undeclared_levels)>0 && '部分命中未声明等级。查看预检的 undeclared，核对实际采用的参数或固定值来源。',
      number(result.review_checks?.counts?.unsampled_bursts)>0 && '有爆发缺少起手能量样本。对照原执行记录，勿声称所有爆发均已验证。',
      number(declarations?.event_order?.collisions)>0 && 'event_order 列出在同一时刻使用相同 order 的事件路径。按真实生效顺序修订，保留动作时刻。',
      number(declarations?.unlanded?.declared_attempts)>0 && 'unlanded 中有未命中的无附着声明。若应造成伤害而不挂元素，保留 none 档案并改为 landed=true。',
      number(executed?.hit_outcomes?.missed)>0 && '执行记录有落空的伤害。核对 hit_outcomes 和原题，勿把这些行计入已命中。',
      number(declarations?.assumed_no_icd?.groups)>0 && '多次命中共用假设的无冷却附着。查 assumed_no_icd 与对应攻击的附着组、序列和重置时间。若 guide 提供 icd_groups，可按招式核对并预览修订。用户指定简化时保留并标注。缺依据时说明影响。',
      number(factors?.below_one)>0 && '有 '+factors.below_one+' 个乘数小于 1，实际会压低对应部分。查 declarations.multipliers 与原文，区分加算、乘算及其适用体系。若是预期的减益，可保留。',
      number(result.panel_review?.changed_count)>0 && '当前输入和曾选用的面板不同。查 panel_review 的 differences，核对词条、初始属性及回能，说明有意调整。',
      executed?.multipliers?.groups?.some(g=>number(g?.below_one)>0) && '报告中有实算乘数低于 1。查 execution.multipliers，按 guide 检查增益分组及实际生效的逐击。',
      executed?.multipliers?.classic_only_boosts?.length>0 && '同一角色有普通伤害享受 base_mult，但对应星月专属乘数全为 1。查 classic_only_boosts 和 buff_coverage，核对原文范围。若已折入倍率请勿重复添加。',
      number(executed?.buff_coverage?.mixed_crit_groups)>0 && '全选的双暴增益跨多种伤害体系生效。按 buff_coverage 的 unrestricted_crit 对照来源原文，检查仅限某类伤害的效果。查 guide 的 crit_scope 后决定是否调整。',
      number(executed?.buff_coverage?.multiple_window_groups)>0 && '有同源增益的多个窗口同时进入同一伤害行，请查 buff_coverage，分别确认叠层和刷新。',
      number(executed?.buff_coverage?.frontline_other_groups)>0 && '有前台效果进入了提供者以外角色的伤害公式，核对是跟随前台还是只作用于本人。',
      executed?.energy?.hit_timing?.groups?.some(g=>number(g?.without_same_time_hit)>0)
        && '有产球或直接回能与关联角色的伤害不同刻。若需命中触发，用 energy_hit_timing 指定触发者，检查冷却后首次合格命中。定时、反应和延迟触发另查依据。',
      executed?.energy?.sources?.groups?.some(g=>g?.source_kind==='weapon'&&number(g.other_frontline)>0)
        && '部分武器供能时关联角色在后台。用 first_other 和 nearest 对照触发命中、前台要求和跨轮冷却。若有疑点且 guide 提供 energy_source_trial，先在副本排除该组后台产球再复验。'
    ].filter(Boolean).join('')
    if(hint) {
      const base=advice(entry)
      if(base)return {...base,suggestion:hint+base.suggestion}
      if(args.action==='progress' && !entry.primary?.submitted)
        return {phase:'review',revision:result.revision,suggestion:hint,authority:'advisory_only'}
    }
  }
  if(name==='gs_candidate' && ['new_board','arrange','prepare','fill','preflight'].includes(args.action) &&
      !args.preview && entry.primary?.document===(args.document??null)){
    const base=advice(entry)
    if(base && result?.revision===base.revision){
      const levels=result?.talent_review
      const margin=result?.energy_review?.declared_spend_timing?.nearest?.[0]?.seconds_to_spend
      const levelNotes=[
        args.action==='prepare' && entry.methods?.includes('candidate.inspect') &&
          '及早用 compose 查 effect_requirements，按报告将装备收益与来源配对。',
        args.action==='prepare' && entry.methods?.includes('candidate.fill') &&
          '用 guide 的 request:{topic:"fill"} 查填写格式。若有 select_parts，可用 select.parts 逐段列出不同动作编号，命中表只写一次。',
        ['arrange','preflight'].includes(args.action) && resourceHint(result?.weapon_trigger_review),
        args.action==='preflight' && result.shortfall_window?.failure_id &&
          '查 shortfall_window.credits 中已计入的到账，分清上一笔扣能前的溢出和扣能后的实际收入。另核对技能、武器和反应共鸣。下一笔待核粒子不保证能补足。',
        args.action==='preflight' && result.action_inputs?.basis==='authored_actions' &&
          (Object.values(result.action_inputs.missing??{}).some(n=>number(n)>0) ||
           Object.keys(result.action_inputs.example_ids??{}).length>0) &&
          '查 action_inputs 的缺项和动作编号，按组 fill 补实际时点与消耗。仅改状态无法补齐时点。',
        args.action==='preflight' && result.action_inputs?.basis==='authored_actions' &&
          !Object.values(result.action_inputs.missing??{}).some(n=>number(n)>0) &&
          Object.values(result.action_inputs.skill_actions_without_declared_cooldown??{}).some(n=>number(n)>0) &&
          'action_inputs 中有技能动作未声明独立冷却。按技能规则区分共享冷却、派生动作和独立施放。',
        args.action==='preflight' && result.pending_energy_gap?.basis==='declared_rotation_pending_effects' &&
          result.pending_energy_gap.acceptance_effect==='none' && result.pending_energy_gap.first_shortfall &&
          '正式预检仍未执行。声明的能量流水已出现缺口，先看 pending_energy_gap.first_shortfall 的动作、时间与余额。核对产球、到账与效果后重新预检。不要按这个差额直接加充能。',
        args.action==='preflight' && Number.isFinite(margin) && margin>=0 && margin<=3600 &&
          '补足能量至声明扣能的最短间隔为 '+margin+' 秒。查 declared_spend_timing 和实际起手余额。保持有依据的飞行时间，缺能时调整接球、排轴或配装。说明循环依赖的近似。',
        args.action==='arrange' && result?.action_edges?.samples?.length>0 &&
          '先对照 task 原文和 action_edges 的首尾非切换、非等待动作。起始在场、满能或假定已有状态都不能代替题面要求实际施放的技能。漏招时在 prepare 前补齐。',
        args.action==='arrange' && result?.switch_review?.samples?.length>0 &&
          '白板相邻动作有疑似漏切人或重复切入。查 switch_review 中的动作编号和时间，先核对跨轮切换再 prepare。',
        args.action==='preflight' && reductionHint(result?.enemy_reductions),
        args.action==='preflight' && equipmentHint(result?.equipment_sources),
        args.action==='preflight' && publicationHint(result?.publication_review),
        args.action==='preflight' && Array.isArray(result?.declared_roll_conflicts)&&result.declared_roll_conflicts.length>0 && rollAdvice,
        args.action==='arrange' && Array.isArray(levels?.items) && '请按 talent_review 中已核实的 table_level 查对应技能表。未决等级对照命座原文。',
        args.action==='preflight' && number(levels?.different_abilities)>0 &&
          '有动作的 effective_level 与同槽命座加级结果不同。按 talent_review 回查技能来源、实际倍率和直伤分项。跨技能取值或外部加级需注明依据。',
        args.action==='preflight' && unresolved>0 && rankCheck,
        args.action==='preflight' && number(result?.energy_review?.weapon_other_frontline)>0 &&
          '预检有 '+result.energy_review.weapon_other_frontline+' 次武器产球时关联角色在后台。查 energy_review.first_other。请核实实际持有者、前台条件和触发命中。冷却结束不能直接算一次触发。按平均值时考虑暴击和触发概率。',
        args.action==='preflight' && result?.energy_review?.without_group?.status==='shortfall' &&
          '移除这组产球与到账后，声明的动作出现缺能。查 energy_review.without_group.first_shortfall 的角色、时间和缺口。先核对触发依据，再调整供能或说明依赖的假设。对照未修改原稿。',
        args.action==='preflight' && result?.energy_review?.without_group?.particle_removal &&
          '若依据不支持这组产球，按 guide 的 particle_removal 与有依据的替代事件一起预览，修订后重查。仍缺能时保留诊断并说明待解决项，不能把断能循环当成可打结果。',
        args.action==='preflight' && result?.energy_review?.credit_timing?.actors?.length>0 &&
          '用 energy_review.credit_timing 核对关键到账与开大的时间差。不要为通过检查擅自提前粒子到账。',
        args.action==='preflight' && number(result?.event_order?.collisions)>0 &&
          '同刻事件顺序冲突。event_order.samples 给出双方的 order 路径，请按先后核对。',
        args.action==='arrange' && result?.shared_actions?.items?.length>0 &&
          '查看 shared_actions。后续填入相同动作时可用一条跨段 select，时序不同的动作单独填。'
      ].filter(Boolean)
      const inventory=result.effect_inventory
      if(args.action==='preflight' && inventory?.basis==='current_input_and_composition' &&
          inventory.acceptance_effect==='none' && number(inventory.pending_bindings)>0) {
        const next=['effects','skipped','review_checks'].includes(base.phase) && entry.methods?.includes('candidate.inspect')?
          {tool:'gs_candidate',args:{action:'compose',...(args.document===undefined?{}:{document:args.document}),
            expected_revision:result.revision,request:{view:'effect_requirements'}}}:undefined
        const note='本稿组合报告有 '+inventory.pending_bindings+' 项不同的效果绑定待核，见 effect_inventory。'
        return {...base,...(next?{next}:{}),suggestion:(next?note+base.suggestion:base.suggestion+note)+levelNotes.join('')}
      }
      if(levelNotes.length)return {...base,suggestion:base.suggestion+levelNotes.join('')}
    }
    return base
  }
  if(entry.reads<8||entry.reads%8!==0)return
  if(name==='gs_read_skill'||name==='gs_query_data' && !['context','publication','publication_request'].includes(args.view)
     ||name==='gs_candidate' && args.action==='assist')return advice(entry)
}
