import type {ReviewCard} from './review-list'

// These are reading priorities only. The Host decides whether a ticket can
// be saved. Never infer a failed check from prose, an assumption or a sample.
const prompts:Record<string,(n:number)=>string>={
  declared_roll_conflicts:n=>n+' 份配装的副词条超过可分配上限。请确认是否允许理论配装，否则退回调整。',
  equipment_source_conflicts:n=>n+' 组手填效果标注的来源与角色配装不一致。请对照武器和圣遗物，确认效果由谁提供。',
  negative_enemy_reductions:n=>n+' 项减抗、减防或无视防御填了负值。请确认是否有意加强敌人。',
  level_differences:n=>n+' 项动作的等级与当前命座下的同类天赋不同。请核对用的是哪个技能、是否算了命座加级。',
  undeclared_levels:n=>n+' 项有命中记录的技能没写等级。请核对倍率来源，固定值可单独说明。',
  missed_contacts:n=>n+' 次攻击记为落空。若只是不附着元素，请确认伤害是否仍应计入。',
  weapon_other_frontline:n=>n+' 次武器产球时，关联动作的角色在后台。请核对武器持有者和触发时机。',
  unsampled_bursts:n=>n+' 次元素爆发缺少起手能量记录，暂时无法核实当时能否施放。',
  mixed_crit_groups:n=>n+' 组暴击率或暴击伤害加成影响多种伤害。请确认每种伤害都能获得加成。',
  pending_slots:n=>n+' 个用到的技能还需对照技能说明核实等级。'
}
const coverage:Record<string,string>={
  historical:'这份报告使用了另一版资料或计算规则，尚未按当前版本复核。',
  partial:'部分检查只覆盖了部分记录，或缺少核对依据。请结合原报告判断。',
  unavailable:'本稿没有可用的自动核对提示，请查看原报告。'
}

export function reviewGroups(card:ReviewCard) {
  const groups={action:[] as string[],check:[] as string[],note:[] as string[]}
  if(card.state==='applying')groups.action.push('已确认保存，写入结果还没核实。请先点「核对写入结果」，无需再次送审。')
  if(!card.accepted){
    if(!card.draftOnly)groups.action.push('尚未核实这份计算。请让助手在来源对话核对后再提交。')
    return groups
  }
  const seen=new Set<string>(),plain:string[]=[]
  for(const {code,count,text} of card.reviewChecks??[]){
    if(!text)continue
    seen.add(text)
    if(Object.hasOwn(coverage,code))groups.note.push(coverage[code])
    else if(Object.hasOwn(prompts,code)&&typeof count==='number'&&Number.isSafeInteger(count)&&count>0){
      const list=code==='declared_roll_conflicts'||code==='equipment_source_conflicts'?groups.action:groups.check
      list.push(prompts[code](count))
    }else plain.push(text)
  }
  // Flow notes and old Hosts provide text only. Preserve every line, even
  // when several ordinary observations precede the most important one.
  groups.check.push(...plain,...(card.reviewFocus??[]).filter(text=>text&&!seen.has(text)))
  return groups
}

const topics:Record<string,string>={
  title:'方案名称',team:'队伍和配装',actions:'动作排轴',duration:'排轴时长',damage_report:'伤害统计区间',
  notes:'备注',calculation_options:'计算选项',capacity_intents:'技能次数',action_admission_intents:'动作条件',
  equipment_inputs:'角色配装',effect_bindings:'装备效果',manual_effect_dependencies:'手填效果',
  rotation_model:'动作和循环',rotation_tuning:'排轴调整',mechanics_model:'命中与反应',
  manual_template:'手填方案',resolved_template:'计算用输入',resolution:'计算设置',
  provisional_entities:'待核实的资料',direct_energy_policy:'直接回能规则',
  board_id:'文档信息',plan_id:'文档信息',kind:'文档信息',revision:'文档信息',
  schema_version:'文档信息',plan_version:'文档信息',version_line:'资料版本'
}
const lists:Record<string,string>={
  team:'位队员',actions:'个动作','rotation_model/actions':'个动作','rotation_model/abilities':'项技能',
  'manual_template/hits':'条命中','manual_template/buffs':'项增益','manual_template/characters':'位角色',
  'mechanics_model/hit_patterns':'组命中','mechanics_model/special_reaction_events':'次特殊反应'
}
const fields:Record<string,string>={
  name:'名称',label:'名称',duration:'时长（秒）',t:'时点（秒）',start:'开始（秒）',end:'结束（秒）',
  occupation_end:'动作结束（秒）',multiplier:'倍率',skill:'技能',hit_name:'命中名称',
  level:'等级',effective_level:'实际等级',constellation:'命座',count:'次数',
  'weapon/name':'武器','weapon/level':'武器等级','weapon/refinement':'武器精炼等级'
}

// Examples are JSON Pointers into the file, not a chronological event log.
// Only declared lists have a one-based position. Never use an arbitrary ID
// or a nested object key as a translated character name or array index.
function location(path:string) {
  if(path==='/title'||path==='/manual_template/meta/name')return '方案名称'
  if(path==='/duration'||path==='/manual_template/duration')return '排轴时长（秒）'
  if(path==='/damage_report/end'||path==='/rotation_model/damage_report/end')return '计伤截止（秒）'
  const match=/^\/([^/]+(?:\/[^/]+)?)\/(\d{1,6})(?:\/(.+))?$/.exec(path)
  if(!match||!Object.hasOwn(lists,match[1]))return
  const [,list,index,field]=match
  if(field&&!Object.hasOwn(fields,field))return
  return '第 '+(Number(index)+1)+' '+lists[list]+(field?' · '+fields[field]:'')
}

export function changeSummary(changes:NonNullable<ReviewCard['changes']>) {
  const fields=changes.fields??[]
  const areas=[...new Set(fields.map(key=>Object.hasOwn(topics,key)?topics[key]:'其他内容'))]
  const examples=changes.examples??[]
  const rows=examples.flatMap(({path,before,after})=>{
    const label=location(path)
    return label?[{label,before,after}]:[]
  }).slice(0,4)
  return {areas,rows,more:!!changes.more||rows.length<examples.length}
}
