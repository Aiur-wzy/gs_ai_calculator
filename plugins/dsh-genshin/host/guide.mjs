import {evidenceGuide} from './flow/evidence-query.mjs'
import {pilotGuide} from './flow/pilot-protocol.mjs'

// Examples show protocol shapes, never a database identity or a runnable answer.
// Never invent a new command for an older worker that hasn't advertised it.
// Route to fields in the existing capability-filtered reference. Sections never
// supply examples the selected component did not advertise.
const sections={
  start:['目标、建队与排轴','objective objective_draft draft_use order start discover describe arrange spacing multi switch_review prepare steps publication_review talent_review'],
  data:['查资料、配平与比较面板','panel_choice data publication_review talent_review checked_ranks panel_check panel_reselect'],
  fill:['填动作、跨段复用、倍率与命中','fill action_inputs extra ready retry select_parts select_parts_usage multi talent_review checked_ranks manual_multipliers talent_source inspect_input inspect_actions prototype_defaults groups_note grouping groups_usage migrate migration_note author'],
  effects:['装备效果、增益覆盖与修订','effect_requirements effect_review effect_inventory bind_current_handlers equipment_sources buff_check coverage buff_coverage recipients crit_scope buff_fix runtime_layers matches review author'],
  energy:['接球、回能与输入试算','events action_inputs shortfall_window pending_energy_gap ready event_check energy_provider credit_timing weapon_trigger_review frontline_hits reaction_window reaction_check energy_hit_timing trigger_check particle_removal energy_source_trial source_check energy_trial verify'],
  reactions:['元素附着、派生事件、区域和计数','elemental events application_review no_application icd_groups icd_review icd_source icd_use icd_sources icd_replace icd_splits icd_fix nonapplying_splits field_areas counter_window counter_use counter_hits reaction_window reaction_check'],
  review:['核实结果、比较与送审','compare_results steps event_check pending_energy_gap effect_inventory cast_comparison review_checks run_observations verify matches review publication_review equipment_sources credit_timing'],
}
const guideTopics=Object.fromEntries(Object.entries(sections).map(([name,[label]])=>[name,label]))
export function candidateGuide(hello,request={},mode='build',support={},pilots,study) {
  if(!request||typeof request!=='object'||Array.isArray(request)||
     Object.keys(request).some(k=>k!=='topic')||
     (Object.hasOwn(request,'topic')&&(typeof request.topic!=='string'||!Object.hasOwn(sections,request.topic))))
    throw Error('guide_topic_invalid：request 只填 topic，可选 '+Object.keys(sections).join('、')+'。省略 request 查完整目录。')
  const guide=fullGuide(hello)
  // Do not advertise unavailable diagnostics via the low-level feature list.
  const extra=mode==='flow' && pilotGuide(hello,pilots,request.topic,study)
  if(extra)guide.pilots=extra
  guide.features=guide.features.filter(f=>!/^candidate\.(inspect|progress)\.pilot_facts\./.test(f) &&
    !/^candidate\.(?:preflight|progress|inspect)\.(?:source_effects|recheck|income_locator)\./.test(f) &&
    !/^candidate\.inspect\.evidence\.recheck\./.test(f) &&
    !/^candidate\.inspect\.evidence\.(requirements|sources|impact)\./.test(f) && f!=='data.counter_origins.examples.v1')
  if(!support.evidence || !['flow','build','review','optimize'].includes(mode))
    guide.features=guide.features.filter(feature=>!String(feature).startsWith('candidate.inspect.evidence.'))
  if(['flow','build','optimize'].includes(mode)){
    guide.objective='先按 task 分清目标、必须打完的动作与可调项。自主输出默认争取能接续的全队期望 DPS 最高。为末击和下轮起手倒推留时，从最早合法衔接起排。比较早切多打的伤害与等球、等附着的收益。只复算时照原案。取舍示例见 references/workflow/objective.md。'
    guide.panel_choice='先看每次 Q 前谁接到球，充能按原题占用预算。上限不要求用满。总量检查通过仍要核五件分配。补入新收入后可否换回输出词条？核转伤、队友损失和末击，固定面板照用。'
    guide.compare_results='算通后回看最初取舍。固定目标、敌人、初态、版本、窗口和机制依据，补漏后重立基线。只比较能完成要求的同口径结果。保留可复算的较好稿，采用改动后正式复算。无可调项、没有新依据或试算不可用时按原委托收尾。'
    const has=view=>hello.methods.includes('candidate.inspect') && hello.features?.includes('candidate.inspect.'+view+'.v1')
    if(has('objective_draft')){
      guide.objective_draft={action:'diagnostics',request:{view:'objective_draft'}}
      guide.draft_use='有动作稿后查时序，原生稿还可看已声明资源。request 可按题面带 window（正秒数）、fps，未指定时省略。不传 run_id。核 result.data 的实际提示，缺记录不能证明能打完。'
    }
    if(has('objective_trials')){
      guide.objective_trials={action:'diagnostics',request:{view:'objective_trials',actor:'a',limit:3}}
      guide.objective_use='仅在允许调副词条、原生稿采用有来源的自配面板、按全队固定窗口比较时使用。只许改某人就指定 request.actor 角色键，省略自动选一人。limit 为 1 至 4，window 用当前稿已定的正秒数，可省略。仅 result.data.status=compared 时核 baseline、trials 和 best。按 reason 区分 improved 与 keep_baseline。编排回执 objective_check 可直接看相同窗口下的分差，excluded 只解释未入选原因。换配前先核题面，改稿后重算。'
    }
    if(has('input_trials')){
      guide.input_trial={action:'diagnostics',request:{view:'input_trials',include_baseline:true,
        trials:[{id:'swap',stats:{a:{energy_recharge:1.5,crit_rate:0.65}}}]}}
      guide.input_use='可计算的原生稿按需试算。示例仅示格式。stats 用明确面板改后绝对值，1.5 表示 150% 充能。先按预算配平再替换示例。也可用普通输入 operations，临时公共实体只试可核验的面板。各项独立从原稿起算。核 result.data.trials 的执行、能量和伤害，tested 本身不说明已通过。'
    }
    if(guide.input_trial||guide.objective_trials||guide.energy_trial)
      guide.trial_scope='输入与回能试算只用当前稿副本，不传 run_id 或 expected_revision。用同一 document，核对试算前后 revision 和 input_sha256，过时即弃。失败保留原稿，不重复失败请求。试算不改稿、不送审。'
  }
  if(mode==='flow'){
    guide.scope='当前是编排拉表。主稿按回执自动预检、复核和对照修订。查看 flow 的事实和待核范围，按题面独立判断。对照稿、试验稿及临时 plan 不会替换主稿。'
    if(support.scope || support.evidence || support.comparison){
      guide.assistance_help={
        scope:'flow 只讲主稿。assistance.scope.target 是本次文档，primary 是主稿。run.relation 说明运行与本稿的关系。history 和 same_input_history 都是旧稿，unknown 仅能按原编号核对。文档名与稿号一起看。',
        ...(support.scope?{operation:'unconfirmed 是未核实操作。先看同稿 summary、read 或原审核状态。acknowledged 只表示收到回执，是否已保存看审核结果。'}:{}),
        ...(support.evidence?{evidence:'declared 是输入口径，observed 是保存的记录。遇到 unknown，可用 read 的 tool 和 args 追查。单击受益不证明整轮覆盖，单笔缺口不能相加。'}:{}),
        ...(support.comparison?{comparison:'先看对照来源和变化项。同分也可能改变开大条件。一起换了多项就只比较整组，试算采纳后要在目标稿上复算。'}:{})}
    }
    const supports=feature=>hello.features?.includes('candidate.'+feature+'.v1')
    if(supports('fill.damage_entry'))
      guide.damage_entry='首次出现一种计算方式时查看 damage_entry。手填层数和系数不随战斗更新。动态直伤示例见 guide 的 reactions 页 events.direct_action_add。约定静态时可保留。'
    if(supports('progress.damage_examples'))
      guide.damage_examples='首份完整回执看 core_review.damage。sample 只代表一行，ranges 给出同体系取值范围。其他体系查 progress 的 execution.damage_examples。'
    if(supports('progress.decisive_income'))
      guide.decisive_income='首份回执的 core_review.energy 给出去掉单笔收入后首次受影响的动作，deficit 为假设缺口。查 progress 的 execution.energy.decisive_income，逐笔查 diagnostics 的 mechanic_review，传 actor 查看 resource_review.decisive_credits。'
  }
  if(mode==='review'){
    const keep=new Set(['worker_version','features','data','run_observations','effect_evidence','selected_rules','worked_examples'])
    if(hello.methods.includes('candidate.inspect'))
      for(const k of ['application_review','icd_groups','icd_review','buff_check','matches','buff_coverage','reaction_window','energy_hit_timing','trigger_check','mechanic_review','revision_review','review_focus'])keep.add(k)
    for(const k of Object.keys(guide))if(!keep.has(k))delete guide[k]
    if(guide.data.panel_selection){
      delete guide.data.panel_selection
      delete guide.data.select
    }
    guide.data.note='查询面板只代表这次查询的配装。请与所查原稿和运行逐项核对。'
    if(guide.reaction_window)guide.reaction_check='只看原运行反应记录。request 只填 view 和 run_id。反应机会不能证明能量到账。'
    if(guide.mechanic_review)guide.review_focus='只读模式只列原稿与实算证据。mechanic_review 可按 actor、start_action 和 check_action 查两动作间的命中时点。'
    guide.scope='当前只读。附着和增益声明查当前稿。复查历史结算须指定原文档和运行，查 gs_review_result。'
  }
  if(support.evidence && ['flow','build','review','optimize'].includes(mode)){
    const reader=evidenceGuide(hello,request.topic)
    if(reader)guide.evidence=reader
  }
  if(support.reminders && mode==='flow')
    guide.scope+=' 同号稿件先核对 document、revision 与输入摘要。恢复或导入后即使内容相同，历史运行仍属于原稿。用 task 找主稿、summary 查本稿，progress 核对本次执行。'
  const topics={example:{action:'guide',request:{topic:mode==='review'?'review':'fill'}},sections:{...guideTopics}}
  if(!Object.hasOwn(request,'topic'))return {topics,...guide}
  const keys=['worker_version','supported','features','scope',...sections[request.topic][1].split(' ')]
  if(extra)keys.push('pilots')
  if(['start','review'].includes(request.topic))keys.push('assistance_help')
  if(['review','effects','fill','energy','reactions','start'].includes(request.topic))keys.push('evidence')
  if(['data','energy','review'].includes(request.topic))
    keys.push('objective_trials','objective_use','input_trial','input_use','trial_scope')
  if(['fill','reactions','review'].includes(request.topic))keys.push('damage_entry','damage_examples')
  if(['energy','review'].includes(request.topic))keys.push('decisive_income')
  if(['start','data','review'].includes(request.topic))keys.push('selected_rules')
  if(['effects','review'].includes(request.topic))keys.push('effect_evidence')
  if(['start','energy','reactions','review'].includes(request.topic))keys.push('mechanic_review','review_focus')
  if(['start','review','fill'].includes(request.topic))keys.push('revision_review')
  if(['start','review'].includes(request.topic))keys.push('worked_examples')
  const fields=Object.fromEntries(keys.filter(k=>Object.hasOwn(guide,k)).map(k=>[k,guide[k]]))
  return {topics,topic:request.topic,...fields}
}

function fullGuide({methods,worker_version,features=[]}) {
  const supports=action=>methods.includes('candidate.'+action)
  const skill='action.elemental_skill'
  return {...(worker_version==null?{}:{worker_version}),supported:methods.filter(m=>m.startsWith('candidate.')),features,
    worked_examples:{tool:'gs_read_skill',resource:'references/workflow/examples/index.md',
      when:'不确定成品深度或如何验证关键条件时，选一个异队短例。用当前资料和本次运行独立判断。'},
    ...(supports('inspect') && features.includes('candidate.inspect.mechanic_review.v1')?{
      mechanic_review:{action:'diagnostics',request:{view:'mechanic_review'}},
      review_focus:'用 progress.review_focus.requests 查同稿实算。mechanic_review 加 actor 查本人动作、命中与计数来源，再选 start_action 和 check_action 看每击到门槛的时间。共鸣机会和实际入账分查。缺等级声明、词条上界、计伤边界分别见 review_focus。'}:{}),
    ...(supports('inspect') && features.includes('candidate.inspect.revision_review.v1')?{
      revision_review:{action:'diagnostics',request:{view:'revision_review'}}}:{}),
    ...(features.includes('candidate.preflight.selected_rules.v1')?{
      selected_rules:'建队或预检可返回当前输入的命座与配装索引。compare 对读基础和变化条款，title_only 仅是同名线索。保留未修改的条件。'}:{}),
    ...(features.includes('artifact.review.effect_evidence.v1')?{
      effect_evidence:'汇总或 hits 页可给一个实算样本。沿原 run_id 用 read 展开，condition 看条件取样和采用值，context 只有同刻附着。按 manual_columns 和下标查 calculated 的 /plan/manual_template/buffs，区分公式直接引用与属性传递，同一收益只计一次。没有单列仍要查面板、倍率和独立事件。'}:{}),
    ...(features.includes('candidate.publication_review.v1')?{
      publication_review:'progress 和 preflight 对照当前队伍的角色、武器和套装。看 notice_count 与 unresolved，查明实际涉及的实体。使用前核实原题授权，缺少时用 publication_request，资料线填在每个 entities 条目内。此处只查状态，不代替用户答复。'}:{}),
    ...(supports('inspect')?{
      effect_requirements:{action:'compose',request:{view:'effect_requirements'}},
      effect_review:'预检查到 effect_pending 时先读当前组合要求，可传 expected_revision 和 request.binding_id。报告里的 gs_compose 对应此处的 compose。无需运行编号。用原文判断哪些收益应生效，核对所用来源和已有绑定，不能把未处理项直接标为已覆盖。'}:{}),
    ...(features.includes('candidate.fill.bind_current_handlers.v1')?{
      bind_current_handlers:'新建星月反应模型可用 fill 的 request.bind_current_handlers=true。按 reaction_profiles 查实际类型，另传 request.special_reaction_model，含 schema_version:1 与 replacements。保留资格、来源与机制参数，省略 handler_bindings。预览核对 selected_handlers，再提交。已有指定版本和标识请按原协议核实，不覆盖。'}:{}),
    order:supports('arrange')?'从空白排轴时先核对实体，再用 {action:"new_board"}，省略 request。arrange 先只加 team，随后单独追加 segments。准备动作阶段无需先查完所有天赋。已有稿件先读 progress。整稿导入或替换会直接写入，import 和 edit 不支持预览。':'请按可用操作编辑。',
    ...(supports('arrange')&&features.includes('candidate.arrange.steps.v1')?{spacing:{
      example:{action:'arrange',expected_revision:2,preview:true,request:{segments:[{id:'loop',starts:[0,12],fps:60,
        steps:[['cast','a',skill,36],['swap','b','action.switch',8],['q','b','action.elemental_burst',96]]}]}},
      usage:'连续动作可用 steps 代替同段 actions。每行 [编号,角色,动作类型,至下一起手间隔,可选变体]。starts 始终为秒。填 fps 时用整数帧，省略时用秒。末项间隔计入 spacing 余量。可混用不同段，按实际间隔显式换人，先完成白板再 prepare。另用 fill 声明占用、命中、冷却和取消。'}}:{}),
    ...(features.includes('candidate.preflight.effect_inventory.v1')?{
      effect_inventory:'首次送算前看 preflight 的 effect_inventory。按待核来源查 compose 的 effect_requirements，另核对手工来源、条件和分段。待核数与手工窗口数都不代表生效数。'}:{}),
    ...(features.includes('candidate.progress.cast_comparison.v1')?{
      cast_comparison:'送审前看 progress.execution.cast_comparison。only_here 只表示两击间引用不同。按需要用同一 run_id 查 diagnostics 的 hit_matches 或 buff_coverage，核实触发和期限，正常差异无需改动。'}:{}),
    ...(supports('fill')&&features.includes('candidate.fill.switch_at_end.v1')?{
      action_inputs:'查看 fill 或 preflight 返回的 action_inputs.missing 和 example_ids。actions[] 里 occupation、switch_after 都是相对起手的秒数。若确认所选动作分别在占用结束时才允许切人，可一次写 switch_after:"occupation_end"，逐个使用同项或已填的结束时点。需提前取消的动作另填秒数。能力的 cooldown 和 energy 要明确声明，不适用才写 null。勿用批量改状态代替。'}:{}),
    ...(supports('preflight')&&features.includes('candidate.preflight.shortfall_window.v1')?{
      shortfall_window:'preflight 出现缺能时，shortfall_window 列出上次扣能后已到账的最后六笔与下一笔未核实的粒子。若在 pending_energy_gap 内则正式检查未执行。按 omitted 补读流水，先查漏掉的技能、反应共鸣和持有者在场条件，再判断换人接球或调整时点是否可行。未核实的粒子不能直接算入。'}:{}),
    ...(features.includes('candidate.preflight.pending_energy_gap.v1')?{
      pending_energy_gap:'仅剩效果待核且草稿充能与动作声明一致时，preflight 可以提前列出声明扣能的首个缺口。未含机制派生或接管的回能，不能据此确定最终充能。没有这项提示也不能推断循环通过。'}:{}),
    ...(features.includes('candidate.preflight.talent_review.v1')?{
      talent_review:'白板声明命座和 talent_base_levels 后看 arrange 回执，preflight 对照当前动作。只用 ready 的 table_level 索引倍率表，未决项查原文。特殊分支按实际来源，检查 talent_review 中的 different 及关联伤害。'}:{}),
    ...(features.includes('candidate.fill.talent_source.checked_ranks.v1')?{
      checked_ranks:'等级 pending 且有 candidate_level 和 level_ranks 时，先逐条读对应命座和技能原文。确认适用后，可在动作填 effective_level，talent_source 附 checked_ranks 数组，按当前技能编号和参数取该级倍率。等级仍为作者声明，预览须核对。未确认请保留缺口，其他口径可显式给数。'}:{}),
    ...(features.includes('candidate.fill.talent_source.manual.v1')?{
      manual_multipliers:'同一项有 talent_source 和手填倍率时保留 effective_level。talent_inputs 里 parameters 是按编号取的值，manual 为保留的手填值。nearby_params 仅供对照，先查原文再判断是否选对伤害段。'}:{}),
    ...(features.includes('candidate.fill.talent_source.v1')?{
      talent_source:'优先直接查表。fill 的每项 actions[] 选择同一角色，给 talent_source={slot:"skill",skill_id:实际技能整数编号}。slot 用 normal、skill、burst，按倍率实际来源选。effective_level 写在动作上，和 talent_source 同级。只有 talent_review 为 ready 时可省略。把 attacks[].prototype_hit.multiplier 或 special_reaction_events[].ability_profile.parameters.multiplier 填 JSON 对象 {"param":1}，代表原文 param1 的单次数值，不要写成字符串。预览后核对 talent_inputs。复合系数、自定义等级及查不到的值仍可显式填数，并说明依据。'}:{}),
    ...(features.includes('whiteboard.review.checks.v1')?{
      review_checks:'计算结束先读 progress.review_checks。逐项核实或说明例外后再送审。不自动改稿。审核卡与提交回执会保留当次核对提示。'}:{}),
    data:{tool:'gs_query_data',character:{view:'context_summary',request:{characters:[{id:'角色整数 ID',levels:[10,13],
      sections:['character','skills','talents','extra_info','annotations']}]}},
      character_sections:'命座看 talents。被动看 extra_info 里的 inherent_skill，此处也收录子技能。',
      rule_sources:'本页原文索引。资格、额外收益与触发条件分别核对。只有资格不能推定收益已经进公式。',
      ...(features.includes('data.reaction_profiles.v1')?{reaction_filter:'reaction_profiles 可选 request.reaction_type 指定一种反应。模板与资格按该族筛选，共用规则保留。'}:{}),
    ...(features.includes('data.runtime_guide.v1')?{runtime_help:{view:'runtime_guide',request:{action:'attack_metadata_profile'}},
        runtime_query:{view:'runtime',request:{action:'attack_metadata_profile',character_id:'角色整数 ID',slot:'skill'}},
        character_input:{view:'character_input',request:{db_character_id:'角色整数 ID'}},
        lookup:'runtime_guide 省略 request 列可查的 action。character_input 是独立 view。查命中与附着用 runtime 的 attack_metadata_profile 或 periodic_attack_profile，给 character_id 和 slot 或 skill_id 二选一。已知附着组时用 attenuation_profile，group 为原始组名，channel 为 application。pending 或未收录需另找证据，不能推定每击都附着。'}:{}),
    ...(features.includes('data.counter_origins.v1')?{counter_sources:{view:'counter_origins',request:{character_id:'角色整数 ID',constellation:'实际命座整数'}},
        counter_evidence:'动作要先攒进度或层数时查 counter_origins。用 detail_request 和 next_request 按页核对每个来源，再用 runtime 读 fragment_request、timer_request、defaults_request。按实际到账时间决定何时可消费。计数变化可能来自延迟事件，不能默认命中当下到账。'}:{}),
    ...(features.includes('data.attack_origins.v1')?{attack_sources:{view:'attack_origins',request:{character_id:'角色整数 ID',constellation:'实际命座整数'}},
        application_evidence:'攻击映射为空时查 attack_origins。用 example 对照动作分支，fragment_request 和 rule_request 可交给 runtime。按 next_request 翻页。sequence 和 reset_seconds 属于附着规则，分支执行和共享计数需单独核实。不要用节点数量决定命中数。'}:{}),
      ...(features.includes('data.energy_origins.v1')?{particle_sources:{view:'energy_origins',request:{character_id:'角色整数 ID',constellation:0}},
        particles:'按 next_request 翻页。单条 runtime_request 交给 runtime 查条件。引用未解析不等于零，查到操作数量还要核实触发和实际命中。',
        ...(features.includes('data.energy_origins.source_candidates.v1')?{particle_conditions:'items 为空也看 source_candidates.items。后者只证明同文件，按各自 next_request 翻页。核对 trigger_evidence 的攻击标签、分支和原文，区分单次产量和每轮触发次数。'}:{})}:{}),
      ...(features.includes('data.catalog.v1')?{equipment:{view:'context_summary',request:{
        weapons:[{id:'武器整数 ID',refinement:1,sections:['weapon','effects']}],
        artifact_sets:[{id:'套装整数 ID',sections:['artifact_set','effects']}]}},
        find:'search 用 q 查角色和图鉴装备名称，重名用 catalog 查具体 kind 与 ID。非图鉴条目已知 ID 时用 context_summary 核实。'}:{}),
      ...(features.includes('data.qualification.members.v1')?{providers:{
        view:'qualification',request:{character_ids:['角色整数 ID']}},
        eligibility:'分别核对角色形态、标签、运行支持和附加条件。只登记条件直伤的角色不能作反应替换的提供者。'}:{}),
      ...(features.includes('data.character_appendices.v1')?{
        all_appendices:{view:'character_appendices',request:{character_id:'角色整数 ID',version_line:'release'}},
        follow:'一次包含对应角色与关联条目的 approved 和 pending。按 next_request 接续，reading.confirmed_empty=true 表示该角色所查范围为空。'
      }:{}),
      ...(features.includes('data.registry.v1')?{registry:{view:'registry'},
        select:'多种增益优先一次读全表，省略 request。也可传 request.zones 数组或 label 中文片段，筛选仅作用于 benefit_types。',
        benefit:'先查 registry，按 label、unit 与 value_semantics 填 zone、stat 和数值，request.zone 可缩小范围。multiplier 是完整倍数，填 0.5 会压低该区。ratio 的提高 50% 填 0.5。base_mult 只用于 classic，星月直伤分别核对 stellar、lunar 的基础、反应加成、独立乘算与擢升。按来源选择，不要把所有增伤都填乘算。'}:{}),
      ...(features.includes('data.panel_options.v1')?{panel_options:{view:'panel_options',request:{rarity:5,level:20}},
        main_stats:'按部位从 main_stats 取主词条。伤害杯按 damage_bonus_props 用元素名查原始编号。'}:{}),
      ...(features.includes('data.panel_options.substat_rolls.v1')?{
        substat_rolls:'平均档在 panel_options 的 substat_rolls.mean。按属性代码取单条值，tiers 是各档原值。仅在 ready 时采用。用户指定其他档位或取整口径时以原题为准。'}:{}),
      panel:{view:'panel',request:{db_character_id:'角色整数 ID',level:90,weapon:{weapon_id:'武器整数 ID',level:90,ascension:6,refinement:1},
        artifacts:{rarity:5,level:20,sands:'FIGHT_PROP_ATTACK_PERCENT',goblet:'FIGHT_PROP_WATER_ADD_HURT',circlet:'FIGHT_PROP_CRITICAL'},
        artifact_sets:[{set_id:'套装整数 ID',count:4}],
        substats:[{prop_type:'FIGHT_PROP_CRITICAL',count:5,value_per_roll:0.033,source:'示例平均档'}],budget:{total:30,crit_total:20}}},
      ...(features.includes('candidate.fill.panel_reference.v1')?{
        panel_selection:{action:'fill',expected_revision:4,preview:true,request:{
          source:'选用已核对的静态参考面板，武器精炼和套装与白板一致',
          characters:[{id:'a',panel_reference_id:'当前会话 panel 回执给出的编号'}]}},
        select:'配装和精炼确定后优先用 panel_reference_id 选中整套面板，含增伤杯和充能，不用抄数。选择前核对 warnings、预算、常驻与未采用项。确认预览后去掉 preview 写入。'}:{}),
      note:'按预算配装用 panel 核对，武器等级、突破、精炼和套装与白板一致。手填 stats 只补缺值，已有 base_* 留原值。核对 dmg_bonus 与条件效果，避免重复。'},
    start:{action:'new_board',expected_revision:0},
    discover:{action:'assist',expected_revision:1,request:{}},
    describe:{action:'assist',expected_revision:1,request:{name:'gs_add_character',describe:true}},
    ...(supports('arrange')?{arrange:{action:'arrange',expected_revision:1,request:{
      duration:24,team:[{actor_id:'a',db_character_id:'替换为实际整数',level:90,constellation:0,talent_base_levels:{skill:10}}],
      segments:[{id:'section',starts:[0,12],actions:[{id:'cast',offset:0,character:'a',action_type_id:skill}]}]}}}:{}),
    ...(supports('arrange')?{multi:{
      team_item_add:{weapon:{weapon_id:'整数',level:90,ascension:6,refinement:1},artifact_sets:[{set_id:'整数',count:4}],
        talent_base_levels:{normal:10,skill:10,burst:10}},
      switch:{id:'to_b',offset:1,character:'b',action_type_id:'action.switch'},
      ...(features.includes('candidate.fill.groups.v1')?{
        shared_template:{select:{segments:['start','loop'],actions:['to_b','to_a']},
          occupation:0.2,switch_after:0.2,energy:null,cooldown:{group:'swap',duration:1,start:'action_start',charges:1,recovery:'sequential'}},
        groups:'只复用全部声明相同的动作。若 arrange 返回 shared_actions，可逐项核对后复用其 select，先预览。上例严格选中所有段×动作，缺一则失败。不同结构可按 select.ids 列完整编号。切换动作的 character 填切入目标，initial_frontline 填首次在场者。fill 回执 switches 核对切出与切入。初始冷却组按切出者登记，同名组按人独立，另核对全队切换间隔。'
      }:{}),
      rotations:'一段可有多个明确起点。把每次切人作为动作，character 是切入者。普通攻击、冲刺、爆发分别用 action.normal_attack、action.dash、action.elemental_burst。不同阶段可分次追加 segments，并在 prepare 前排好。'
    }}:{}),
    ...(features.includes('candidate.arrange.switch_review.v1')?{
      switch_review:'arrange 会按整张白板检查相邻动作。首轮、普通轮和收尾之间也要有切人。发现缺失，先用新段只追加缺少的切换并重查。没有间隔时调整前后动作，勿靠更改已有技能的归属来消除提示。'}:{}),
    ...(features.includes('candidate.fill.select_parts.v1')?{
      select_parts:{select:{parts:[{segment:'first',action:'open_e'},{segment:'loop',action:'repeat_e'},
        {ids:['tail.1.end_e']}]}},
      select_parts_usage:'在同一个 fill 动作下只写一次相同的倍率、命中、相对时点或增益。段内编号不同可用 select.parts 逐段指定，不做跨段配对。每项沿用单个选择器，禁止嵌套或重复。各段不同的声明分开填，预览核对动作数量。'}:{}),
    prepare:{action:'prepare',expected_revision:2},
    inspect_input:{action:'read',request:{pointer:'/manual_template/enemy'}},
    inspect_actions:{action:'read',request:{pointer:'/rotation_model/actions',limit:4}},
    ...(features.includes('candidate.fill.prototype_defaults.v1')?{
      prototype_defaults:{action:'fill',preview:true,expected_revision:5,request:{source:'手工静态反应示例',
        prototype_defaults:[{where:{damage_system:'transformative',character:'a',skill:'示例'},
          expected_count:2,values:{reaction:{type:'overload'}}}]}},
      groups_note:'补空值时按 where 全等匹配。expected_count 统计原型，非展开的命中数。须明确 damage_system，可再限定 character、element、skill、hit_name。values 只补 reaction、multiplier、scaling_stat、reaction_base、damage_type_ids。动态反应不可用预填反应代替。'}:{}),
    ...(features.includes('candidate.inspect.hit_groups.v1')?{
      grouping:{action:'diagnostics',expected_revision:5,request:{view:'hit_groups',group_by:'skill',
        where:{damage_system:'stellar'},limit:16}},
      groups_usage:'按 skill、character、element、hit_name 或 pattern 查原型，省略 run_id。'+
        (features.includes('candidate.inspect.hit_groups.by_system.v1')?'可用 group_by:"damage_system" 先看各体系总数。':'')+
        '可复用 result.data.items 的 where、expected_count 和 expected_events。若有 mixed_fields 或同刻冲突请细分。'}:{}),
    ...(features.includes('candidate.fill.runtime_layers.v1')?{
      runtime_layers:'若旧星超导模板预填层数，先核对 hit_groups 的原 reaction。仅当决定改用逐次结算时，给对应 direct 组同时填 expected_reaction 原对象及 use_runtime_layers:true，先预览。'}:{}),
    ...(features.includes('candidate.inspect.hit_matches.v1')?{
      matches:{action:'diagnostics',request:{view:'hit_matches',run_id:'实际已完成的运行编号',character:'a',
        start:0,end:12,limit:12}},
      review:'先查 progress.execution.validation_scope，再按 hit_matches 检查实际进公式的效果。可按 parent_id、source_id、effect_id、character、skill、damage_system 过滤，offset 翻页。对照 by_character、by_system 与首末命中。matched_union_rows 是跨页去重并集，不能当成边际收益。'}:{}),
    ...(features.includes('candidate.fill.hit_migration.v1')?{
      migrate:{action:'fill',preview:true,expected_revision:6,request:{
        source:'示例，按实际资料说明依据，在同一请求附上所需的 elemental_model 和 special_reaction_model',
        hit_migration:{
          applications:[{where:{damage_system:'classic',element:'cryo'},expected_count:3,
            application:{profile_id:'apply',target_id:'target',area_id:'arena',landed:true},source:'已核对普通冰接触及附着组'}],
          direct:[{where:{damage_system:'stellar',character:'a',hit_name:'独立分量'},expected_count:2,
            reaction_type:'stellar_superconduct',scaling_stat:'atk',component:'beam',target_id:'target',
            area_id:'arena',variant:'tap',effective_level:9,source:'已核对独立能力直伤和资格'}]}}},
      migration_note:'开启动态附着时，在同一次 fill 预览内补齐所有普通命中的 applications，并将全部手填 stellar、lunar 能力直伤分组放入 direct。v4 即使无风也要显式给 swirl_damage。按原型数 expected_count 和可选展开数 expected_events 校验。where 可加 pattern_ids。更新已有附着须给原值 expected_application。保留命中时点和顺序，迁出直伤后不保留同笔手填伤害。先让普通接触实际参与同一目标和区域的元素计算，仅限领域的直伤还要等领域激活。同动作同目标同区域同时刻的不同分量须用不同 component，改 order 无效。'}:{}),
    ...(supports('fill')?{fill:{action:'fill',expected_revision:3,request:{
      source:'虚构结构示意，填写委托面板、实际资料与假设来源',
      initial_frontline:'a',damage_report:{mode:'explicit',end:24},
      expected_enemy:{level:90,resistance:{default:0.1}},enemy:{level:95,resistance:{default:0.1}},
      initial_cooldowns:[{character:'a',group:'skill',ready_in:[]}],
      characters:[{id:'a',stats:{atk:1000,hp:18000,def:1000,em:0,crit_rate:0.3,crit_dmg:0.5,energy_recharge:1},
        element:'hydro',energy_capacity:80,initial_energy:80}],
      actions:[{select:{segment:'section',action:'cast'},occupation:0.4,switch_after:0.4,
        cooldown:{group:'skill',duration:8,start:'action_start',charges:1,recovery:'sequential'},
        energy:null,attacks:[{id:'impact',offsets:[0.25],orders:[10],
          prototype_hit:{skill:'虚构战技',hit_name:'单次命中',damage_type_ids:['damage.elemental_skill'],
            damage_system:'classic',element:'hydro',multiplier:1}}]}]}},
      extra:'角色属性为实际采用的最终面板，小数比例。只在有能耗时加 energy:{required:消耗前需要,amount:消耗量} 及 spend:{offset:0,order:1}。无消耗或无冷却请明确给 null。切换也需占用、可切人时间和能力。技能组共用冷却，初始就绪填 ready_in:[]。fill 的时间、order 和 orders 均相对该动作。仅补空位，已有值冲突用 patch。按 select:{id:"section.1.cast"} 或 {segment:"section",action:"cast",turns:[1]} 限定轮次。伤害之外的增益、附着、资源与星月机制需另行声明。',
      retry:'大请求错误若有 details.retry.reuse_id，沿用该文档与 expected_revision，用 preview:true，request:{reuse_id,changes:[{path:"/actions/0/variant",value:"tap"}]} 修正指定字段。路径从原 request 起，删除字段用 remove:true。若有 misplaced，先把相关依据合并到 /source，再按所列路径移除多余字段。预览通过后可用新的 retry.reuse_id 和 changes:[] 原样提交，不带 preview。没有编号先查现稿。仅本轮有效。',
      ...(features.includes('candidate.fill.declared_ready.v1')?{ready:'先填动作 cooldown，最后再填 initial_cooldowns。仅在明确所有已声明的冷却都初始就绪时，可填字符串 all_declared_ready。按本次及已有声明合并，未来新增组仍需补齐。其他情况逐组填写。variant 放在 select 同级。'}:{}),
      elemental:{request_add:{elemental_model:{schema_version:1,ruleset:'gauge-basic-v1',
        target:{id:'target',kind:'ordinary',knowledge:'known',initial_aura:null}}},
        attack_add:{application:{target_id:'target',landed:true},application_profile:{element:'hydro',application:'apply',gauge_units:1,icd:{kind:'none'}}}}}:{}),
    ...(features.includes('candidate.fill.events.v1')?{events:{
      usage:'填在 fill.request.actions[] 内，见 action_add。增益用 buffs，与 select 和 rotation_events 同级。start/end 相对所选动作，依据只给 request.source。全程仅一次请选唯一动作。产球、到账等事件每个 offsets 各配一个相对顺序 orders。spend 只用于主动耗能。检查实际前台和跨轮余额。',
      energy_action:{energy:{required:10,amount:10},spend:{offset:0,order:1}},
      action_add:{rotation_events:[
        {id:'drop',type:'energy_spawn',particle_type:'particle',source_kind:'skill',element:'hydro',count:1,offsets:[0.3],orders:[20]},
        {id:'take',type:'energy_credit',spawn_id:'drop',count:1,offsets:[0.6],orders:[21]}],
        buffs:[{id:'boost',start:0,end:1,scope:'team',dependency:'source_only',extensions:{owner:'a',source_id:'skill.boost'},
          effects:[{id:'atk',benefit_type_id:'benefit.stat_add.atk',zone:'stat_add',stat:'atk',value:100,applies_to:{mode:'all'}}]}]},
      condition:'source_only 仅用于与配装、上下文无关的常量。对照每次触发的命中、来源和受益人。若有 declarations.energy_sources 查跨轮最短间隔，运行后看 progress.execution.energy.sources 核对前后台资格。不要用冷却间隔排满整轴。',
      recipients:'人物增益只给一个角色时填 scope:"team" 和 target:"队内角色id"。全队省略 target。只给前台用 scope:"frontline"。extensions.owner 表示提供者。区分全伤害和特定分量增益，续期先查触发流水。自动生效和手填窗口不能重复。',
      reactions:'动态星月须先确认资格和领域，在同一份 fill.request 提供 elemental_model 和 special_reaction_model。普通分量用 attacks，能力直伤用下方 special_reaction_events，勿重复或只改 damage_system。动作须有 variant 和 effective_level。'+
        (features.includes('candidate.fill.talent_source.v1')?'按表取倍率时用 talent_source 自动填等级。':'')+
        '直伤的来源、倍率和适用条件自行查证。详见 references/app-mechanics/elements/special-reactions.md。',
      model_selection:'gs_query_data 传 {view:"reaction_profiles"}，按反应从 model_templates 选完整模型，按当前资料填写资格、来源和机制。多附着时以下例替换基础 elemental_model。启用自动附着后，普通原型一律 classic 且无 reaction，每个命中均填 application，含明确不附着的命中。按模型给出 target_id、profile_id、area_id 和 landed。',
      multi_aura:{schema_version:1,ruleset:'gauge-multi-aura-v4',
        target:{id:'target',kind:'ordinary',knowledge:'known',initial_auras:[],freeze:{freezable:false,resistance:0,status:'assumed',source:'虚构目标'}},
        profiles:[{id:'apply',element:'hydro',application:'apply',gauge_units:1,
          icd:{kind:'sequence',counter_tag:'example.attack',rule_group:'example.rule',reset_seconds:2,sequence:[1,0,0,1]},
          status:'assumed',source:'虚构序列，按实际攻击分支和共享组替换'}],
        swirl_damage:{icd:{kind:'sequence',reset_seconds:0.5,sequence:[1,1,0]},status:'assumed',source:'示意序列'}},
      direct_action_add:{variant:'tap',effective_level:10,special_reaction_events:[{
        id:'extra',kind:'direct_lunar_damage',target_id:'target',area_id:'arena',offsets:[0.8],orders:[30],
        ability_profile:{profile_id:'example',profile_revision:1,authority:'explicit_assumption',
          source_refs:[{kind:'manual',note:'虚构示意，须换实际依据'}],
          parameters:{reaction_type:'lunar_bloom',element:'dendro',scaling_stat:'em',multiplier:1,count:1,component:'tick'}}}]},
      other:'星烁直伤 kind 为 direct_stellar_damage。独立挂元素另用 application_events 数组，每项提供 id、offsets、orders 及 application，profile_id 指向 elemental_model.profiles。'
    }}:{}),
    ...(supports('author')?{author:{action:'author',expected_revision:4,preview:true,request:{kind:'batch',version:1,
      request_id:'timing1',payload:{steps:[{id:'shift',kind:'action_move',payload:{action_id:'section.1.cast',start:0.05}}]}}}}:{}),
    ...(features.includes('candidate.progress.panel_review.v1')?{panel_check:'progress.panel_review 核对已选面板和现稿。按 differences 回看是否应改，未选过或无法回溯不代表通过。'}:{}),
    ...(features.includes('candidate.fill.panel_reselect.v1')?{
      panel_reselect:'同一配装调整词条时重查 panel。fill 的 characters 项传 id、panel_reference_id 和 progress.panel_review.characters 对应角色的 expected_panel。预览 panel_selections[].replacement.differences 后提交，同步整份静态属性、来源和排轴充能，会移除新面板没有的旧属性。无需先删除来源。'}:{}),
    ...(features.includes('candidate.equipment_sources.v1')?{
      equipment_sources:'手工配装效果用 extensions.owner 写提供者，受益者另填 target。source_id 可按 weapon.武器编号.分项 或 artifact.套装编号.分项 标注。preflight.equipment_sources 仅提示与已选装备的编号差异，件数和触发条件另核。'}:{}),
    ...(features.includes('candidate.inspect.buff_groups.v1')?{buff_check:{action:'diagnostics',request:{view:'buff_groups',limit:24}},
      coverage:'先核对每组 scope、target、effects 与原文。frontline 随换人改变。计算后查 hit_matches 的实际生效行。'}:{}),
    ...(features.includes('candidate.inspect.buff_coverage.v1')?{
      buff_coverage:{action:'diagnostics',request:{view:'buff_coverage',limit:24}},
      recipients:'按来源看实算行和受益角色，检查同一击是否叠加多窗。可按 owner、source_id、benefit_type_id、character、damage_system、skill、start、end 筛选。owner 是提供者，character 是伤害归属。按 next_offset 翻页。仅合并手工增益，其他来源用 hit_matches。'}:{}),
    ...(features.includes('candidate.inspect.buff_scope.v1')?{
      crit_scope:'buff_coverage 的 unrestricted_crit 按伤害体系列出 applies_to 全选的双暴实算行数及首击。对照增益原文，全局加成可保留。若仅限某体系，observed_exclusive_types 给出整份本次报告中恰好选中该体系全部行的单个标签。核对后可用 buff_groups 和 buff_corrections 把对应效果的 applies_to 改成 {mode:"types",damage_type_ids:[该标签]} 再复算。缺标签时逐击核对。新增反应或换轴后需复核，反应标签可能共用。'}:{}),
    ...(features.includes('candidate.inspect.application_review.v1')?{
      application_review:{action:'diagnostics',request:{view:'application_review'}},
      no_application:'不附着例 {id:"silent",element:"hydro",application:"none",status:"assumed",source:"依据"}，省略 gauge_units 和 icd。'+
        (features.includes('candidate.fill.hit_migration.v1')?'若需改为不附着，先备好同元素档案，再用 hit_migration.applications 携带完整 expected_application 核对原值。':'')}:{}),
    ...(features.includes('candidate.inspect.icd_groups.v1')?{
      icd_groups:{action:'diagnostics',request:{view:'icd_groups',limit:16}},
      icd_review:'按角色、动作、招式、分量和原档案核对实际拟附着的攻击。可加 character、offset 或 individual:true。记录数指模板内声明。无冷却只用于确有依据的攻击，不可把同元素多种攻击一律记为每击附着。用运行明细查实际触发。'}:{}),
    ...(features.includes('candidate.fill.icd_sources.v1')&&features.includes('data.attack_origins.v1')?{
      icd_source:{kind:'from_attack',character:'角色键',icd_ref:'复制 attack_origins 对应行的 icd_ref',counter_tag:'核实共用关系后给定的计数标签'},
      icd_use:'新建 elemental_model.profiles 或攻击的 application_profile 时把 icd_source 示例放在 icd。写入完整序列、重置和来源规则组。仅适用于同元素的附着，仍需自行确认命中和共享标签。没有匹配依据就说明假设并手填。'}:{}),
    ...(features.includes('candidate.inspect.icd_groups.v1')&&features.includes('candidate.fill.icd_sources.v1')&&features.includes('data.attack_origins.v1')?{
      icd_sources:{action:'fill',preview:true,request:{source:'选择实际分支及共享计数的依据',icd_sources:[
        {profile_id:'档案 ID',profile_digest:'icd_groups 原档案摘要',character:'角色键',icd_ref:'来自 attack_origins',counter_tag:'核实后的计数标签'}]}},
      icd_replace:'整份档案修订影响其全部引用，单独预览再写入，重算核对。只改部分命中时另行拆分。'}:{}),
    ...(features.includes('candidate.inspect.icd_groups.v1')&&features.includes('candidate.fill.icd_splits.v1')?{
      icd_splits:{action:'fill',preview:true,request:{source:'核实附着组、序列及重置时间的依据',icd_splits:[
        {groups:['所选分组digest'],icd:{kind:'sequence',counter_tag:'example.attack',rule_group:'example.rule',sequence:[1,0,0,1],reset_seconds:2}}]}},
      icd_fix:'单独预览再写入。每项 groups 只选确实共享计数的组，原档案除 ID 外不同的请分项。按资料改写示意值。逐条选时也传 individual:true。保持命中、伤害、元素量和其他分组，重新计算并核对附着。'}:{}),
    ...(features.includes('candidate.fill.nonapplying_splits.v1')?{
      nonapplying_splits:'不附着的冰伤用 element:cryo、application:none，其他元素同理。不要将 physical 当作通用占位。核对 preflight.application_review 或 declarations.application_review。若命中元素与不附着选择正确，单独 fill 并预览，request 仅传 source 与 nonapplying_splits 数组，逐项复制选中组的 split。保留原档案、命中与附着状态。要改变实际附着规则时请另核附着组、元素量与 ICD。'}:{}),
    ...(features.includes('candidate.fill.field_area_correction.v1')?{
      field_areas:'星超导附着省略 area_id 时默认 battlefield.primary。能力直伤必须引用实际建域的同一区域。核对 preflight.field_areas 和首笔直伤前的反应。若已确认同场且区域填错，单独 fill，带当前 expected_revision、preview:true，request 仅传 source 和回执里的 field_area_correction。核对变更条数再写入。多区域或涉及资源联动请按原有机制逐项处理。'}:{}),
    ...(features.includes('candidate.fill.buff_corrections.v1')?{
      buff_fix:'将 buff_groups 每组的 where、expected_count、expected 原样带上，保留 expected.effects 全数组。另加 replace，仅列要改的字段。replace.effects 按 id 列变动项，切换 benefit_type_id 时必填新 value，省略 zone 和 stat。fill 请求仅传 source 与 buff_corrections 数组，先用 preview:true 再确认写入并重查绑定。'}:{}),
    ...(features.includes('candidate.preflight.event_order.v1')?{
      event_check:'preflight 的 event_order.samples 对照同刻多类显式事件。无元素附着但有伤害用 none 档案与 landed=true。landed=false 表示整击落空，查 progress 的 hit_outcomes。'}:{}),
    ...(features.includes('candidate.inspect.energy_provider.v1')?{
      energy_provider:'先核对关联动作与实际供能者。两者不同时保留分组 action_owner，另传 provider 为经核对的角色 ID。仅在来源相同时用 events 减去 frontline_counts[provider] 和 unknown_frontline 作为 expected_count。'}:{}),
    ...(features.includes('candidate.progress.credit_timing.v1')?{
      credit_timing:'能量按实际记录核对。用 progress.execution.energy.sources 按角色核查产球与直接回能，文字说明不产生事件。credit_timing.actors 中 nearest 给出各人最接近爆发的一笔补足记录。对照产球、到账、起手的时差，核对飞行依据和同刻顺序。'}:{}),
    ...(features.includes('candidate.preflight.weapon_triggers.v1')?{
      weapon_trigger_review:'arrange 配装和 preflight 返回本库已核对的命中回能或次数恢复条件。chance_on_eligible_hit 是合格后概率，暴击条件另计。没有条目不能推定后台可触发。'}:{}),
    ...(features.includes('candidate.inspect.frontline_hits.v1')?{
      frontline_hits:'在 energy_hit_timing 的 request 增加 frontline_cooldown，秒数取实际成功触发冷却。frontline.earliest 是已匹配前台命中按间隔选出的最早一组，按 next_frontline_offset 续传 frontline_offset。查 unmatched_rows 和命中条件，不直接当成成功次数。'}:{}),
    ...(features.includes('candidate.inspect.reaction_window.v1')?{
      reaction_window:{action:'diagnostics',request:{view:'reaction_window',run_id:'已计算编号'}},
      reaction_check:'先只查 view 和 run_id，看 observed。单传 limit 也会进入筛选。筛选需 reaction_types 数组和正 cooldown 秒数，可选 ready_at、trigger_owner、target_id、offset、limit（最多 40）。不传 start、end。候选反应时点不代表资源到账。'+
        (features.includes('candidate.inspect.reaction_window.prefix.v1')?
          '缺能中断时可查已核实的执行段。partial 为真时只含 before_seconds 之前的反应，改稿后重查全段。':'')}:{}),
    ...(features.includes('candidate.inspect.energy_hit_timing.v1')?{
      energy_hit_timing:{action:'diagnostics',request:{view:'energy_hit_timing',action_owner:'a',
        event_type:'energy_direct',trigger_character:'a',limit:12}},
      trigger_check:'查历史实算时指定原 request.run_id。event_type 选 energy_direct 或 energy_spawn。关联动作角色 action_owner 与触发角色 trigger_character 都要传，可不同。可按 source_kind、element 筛选产球，按 damage_system、damage_type_id 筛选伤害。逐项核对前后命中、前后台与触发条件，按 next_offset 翻页。冷却结束时仍须等到有效触发。定时、反应和延期回能另查依据。'}:{}),
    ...(features.includes('candidate.fill.particle_removal.v1')?{
      particle_removal:'先核对实际武器、前台与触发。只在确认填错时，fill 传当前 expected_revision 和 preview:true，request 内写 source，并原样复制 preflight.energy_review.without_group 或 energy_source_trial 回执 excluded 下的 particle_removal。它将移除选中的产球及关联到账。可同时用 actions[].rotation_events 补有依据的替代事件。核对数量、命中、概率、飞行和冷却后再提交，重新预检和计算。'}:{}),
    ...(features.includes('candidate.inspect.counter_window.v1')?{
      counter_window:{action:'diagnostics',request:{view:'counter_window',run_id:'已计算编号',
        start_action:'起算动作 ID',start_offset:0,duration:8,capacity:10,initial:0,target_id:'单个目标 ID',
        periodic:{first_after:1,interval:1,amount:1},
        contacts:[{character:'角色键',profile_id:'附着档案 ID',on:'direct_hit',amount:1,delay:0.2}],
        checks:[{action_id:'需进度的动作 ID',required:5,spend:5}]}},
      counter_use:'计算后按实际数值核首尾窗口。仅自主模式试算，周期和命中可只填其一。contacts 按同一角色和档案的已执行附着尝试，on 可为 direct_hit、application、reaction，可加每组 cooldown 秒、once_per_action。严格早于检查动作才计入。缺口后只看早先命中延迟到账和周期，同刻核顺序，改轴后复算。'}:{}),
    ...(features.includes('candidate.inspect.counter_window.v1')?{
      counter_hits:'各段进度不同时，删去 contacts 和 target_id，改用 hits:[{character:"角色键",hit_id:"本次 /result/hits 的 id",amount:1,delay:0}]。按真实触发点逐段选一笔，不重复选择同段多个伤害分量。'}:{}),
    ...(features.includes('candidate.inspect.energy_source_trial.v1')?{
      energy_source_trial:{action:'diagnostics',request:{view:'energy_source_trial',action_owner:'a',
        source_kind:'weapon',element:'clear',expected_count:2}},
      source_check:'用 progress.execution.energy.sources 中实际的产球分组字段和 other_frontline 数量试算。只在副本去掉关联角色当时在后台的产球及到账。查 trials[0].energy.bursts 首次缺口，核实原始触发与到账延迟。当前稿不会改动。'}:{}),
    ...(supports('inspect')?{energy_trial:{action:'diagnostics',request:{view:'energy_trials',trials:[{id:'er',stats:{a:{energy_recharge:1.5}}}]}},
      verify:'预检分别看 action_timing、declared_energy。成功后用 gs_review_result，request={resource:"calculated",pointer:"/result/rotation_check/event_log",limit:12} 查实际时点。'}:{}),
    ...(features.includes('artifact.review.observations.v1')?{run_observations:'gs_review_result 省略 request，核对本次汇总提供的执行样本。用相同 run_id 查原始证据，索引从 0 开始。复核附着、双暴条件与武器生效时点，回能时差按实际执行顺序。未列出的检查不能当作通过。'}:{}),
    steps:['只借用格式，替换示例中所有角色、数字和身份。按用户实际要求声明。文档写入串行，每步使用返回的新修订。preview=true 不写入。',
      '优先 new_board → arrange 加队及重复动作 → prepare → fill 补角色、每个动作和命中。可多次增量编辑。不需要重写整份原生 JSON。方法不存在时可用 assist、patch 或 import。',
      'expected_enemy 是当前旧值，enemy 才是新值。技能冷却起算、占用、命中和后续衔接独立核对。仅需明确声明的固定时点有争议时，保留条件计算并标明可执行性。',
      '检查 progress.execution.energy 中的 bursts_truncated。若截断，查可用的 burst_samples 核对各人记录数与起手余额采样数，再用 gs_review_result 读完整事件。缺记录不能算满能。',
      '按需用 author 批量写规则，使用绝对 order。保存规则后再单独执行 binding_refresh，核对来源及 coverage。详见 references/app-mechanics/authoring-assistance.md。不要用 max_cycles 指代实战轮数。',
      'gs_candidate preflight。gs_calculate 必须同时传 expected_revision 和 input_sha256。gs_run get 到终态再复核。',
      '查 progress 和 gs_review_result。核对指定角色、时间范围和来源后，按用户要求 gs_review_handoff submit。']}
}
