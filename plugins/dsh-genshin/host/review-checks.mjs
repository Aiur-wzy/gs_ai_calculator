// Render only known observations from this run, never text from the input.
// These notes aren't a score, a rejection or a source of authority for saving.
const wording = {
  equipment_source_conflicts:n=>n+' 组手工效果的来源编号与提供者的配装不同。核对提供者、编号及实际生效范围。',
  negative_enemy_reductions:n=>n+' 项手工减抗、减防或无视防御用了负值。请确认是否有意加强敌方。',
  declared_roll_conflicts:n=>n+' 份配装声明的副词条超出可分配上限。核对实际采用的面板和题目是否允许理论值。',
  level_differences:n=>n+' 项动作等级与当前命座的同类天赋不同。请核对实际取倍率的技能和额外加级。',
  undeclared_levels:n=>n+' 项带命中的能力未声明技能等级。请核对倍率来源，固定值可以单列说明。',
  missed_contacts:n=>'输入周期内有 '+n+' 次攻击落空。确认这些攻击是否应该命中但不挂元素。',
  weapon_other_frontline:n=>'有 '+n+' 次武器产球时关联动作的角色在后台。核对武器持有者、触发时刻和接球顺序。',
  unsampled_bursts:n=>n+' 次爆发缺少可核对的起手能量记录。',
  mixed_crit_groups:n=>n+' 组不限类型的双暴效果同时影响多种伤害体系。请核对适用范围。',
  pending_slots:n=>n+' 个已用技能的等级仍需对照原文确认。'
}

export function reviewHints(value) {
  if(value?.version!==1 || value.acceptance_effect!=='none')return
  if(value.scope==='historical')return [{code:'historical',text:'这份报告来自另一版资料或计算规则，未用当前版本重判。'}]
  if(value.scope==='unavailable')return [{code:'unavailable',text:'未能提取本次复核提示，请查看原始报告。'}]
  if(!['current','partial'].includes(value.scope) || !value.counts ||
      typeof value.counts!=='object'||Array.isArray(value.counts))return
  const lines=[]
  for(const [key,render] of Object.entries(wording)){
    const n=value.counts[key]
    if(Number.isSafeInteger(n)&&n>0)lines.push({code:key,count:n,text:render(n)})
  }
  if(value.scope==='partial')lines.push({code:'partial',text:'部分检查缺少依据或只覆盖了部分分组，请查原始记录。'})
  return lines
}

export function reviewFocus(value) {
  return reviewHints(value)?.map(item=>item.text)
}
