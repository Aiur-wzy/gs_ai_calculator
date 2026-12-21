// Display the request as submitted. Only the native receipt can say how many
// rolls were used, which limits were checked, or whether a bound was exceeded.
const labels={
  HP:'固定生命值',ATTACK:'固定攻击力',DEFENSE:'固定防御力',
  HP_PERCENT:'生命值百分比',ATTACK_PERCENT:'攻击力百分比',DEFENSE_PERCENT:'防御力百分比',
  ELEMENT_MASTERY:'元素精通',CHARGE_EFFICIENCY:'元素充能效率',CRITICAL:'暴击率',
  CRITICAL_HURT:'暴击伤害',HEAL_ADD:'治疗加成',HEALED_ADD:'受治疗加成',ADD_HURT:'伤害加成',
  PHYSICAL_ADD_HURT:'物理伤害加成',FIRE_ADD_HURT:'火伤加成',WATER_ADD_HURT:'水伤加成',
  ELEC_ADD_HURT:'雷伤加成',ICE_ADD_HURT:'冰伤加成',WIND_ADD_HURT:'风伤加成',
  ROCK_ADD_HURT:'岩伤加成',GRASS_ADD_HURT:'草伤加成',
}
export function label(code){
  if(typeof code!=='string'||!code.startsWith('FIGHT_PROP_'))return
  const key=code.slice('FIGHT_PROP_'.length)
  if(Object.hasOwn(labels,key))return labels[key]
}
const rows=value=>Array.isArray(value)?value:[]
function mainStats(artifacts){
  if(!artifacts)return ''
  const stats=[['sands','沙'],['goblet','杯'],['circlet','冠']].flatMap(([slot,name])=>{
    const stat=label(artifacts[slot])
    return stat?[name+'选'+stat]:[]
  })
  const level=Number.isInteger(artifacts.rarity)&&Number.isInteger(artifacts.level)
    ?artifacts.rarity+'星+'+artifacts.level+' ':''
  return stats.length?'申请主词条为'+level+stats.join('、')+'。':''
}
function rolls(request){
  const items=rows(request.substats)
  const parts=items.flatMap(row=>{
    const stat=label(row?.prop_type)
    return stat&&Number.isFinite(row.count)?[stat+'×'+row.count]:[]
  })
  if(!parts.length)return ''
  const shown=parts.slice(0,8)
  return '申请副词条为'+shown.join('、')+(shown.length<items.length?'（仅列部分）':'')+'。'
}
function budgetSummary(budget){
  const usage=(title,key,fallback)=>{
    const row=budget?.comparisons?.[key]
    const used=row?.used??fallback
    if(!Number.isFinite(used))return ''
    if(row?.status==='not_compared')return title+used+' 条（未比较上限）'
    if(Number.isFinite(row?.limit)&&['within_limit','exceeded'].includes(row.status))
      return title+used+' 条，上限 '+row.limit+'（'+(row.status==='exceeded'?'超限':'上限内')+'）'
    return title+used+' 条'
  }
  const parts=[usage('有效词条合计 ','total',budget?.used),usage('双暴合计 ','crit_total',budget?.crit_used)].filter(Boolean)
  return parts.length?parts.join('，')+'。':''
}
function checks(data){
  const notes=[]
  const feasibility=data.roll_feasibility
  const warnings=new Set(rows(data.warnings).map(row=>row?.code))
  if(data.completeness==='partial'||rows(data.missing_inputs).length)notes.push('资料或输入不完整，请查 missing_inputs')
  if(data.budget?.exceeded||warnings.has('roll_budget_exceeded'))notes.push('超出申报预算')
  if(warnings.has('roll_budget_not_fully_compared'))notes.push('预算未全部比较')
  if(feasibility?.status==='infeasible'||warnings.has('aggregate_roll_infeasible')){
    const issue=rows(feasibility?.issues)[0]
    const max=issue?.maximum??issue?.maximum_allocatable_upper_bound
    const detail=Number.isFinite(max)&&Number.isFinite(issue.requested)
      ?'（'+(label(issue.prop_type)??'')+'申请 '+issue.requested+'，上界 '+max+'）':''
    notes.push('词条容量不足'+detail+'，请查 roll_feasibility.issues')
  }else if(feasibility?.status==='unknown')notes.push('词条容量未核实')
  else if(feasibility?.status==='bounds_passed')notes.push('仅通过词条容量上界检查，逐件可行性未证实')
  if(warnings.has('non_static_set_effect_excluded'))notes.push('有套装效果未自动计入')
  if(warnings.has('weapon_property_unmapped')||warnings.has('set_property_unmapped'))notes.push('有未映射的装备属性')
  if(rows(data.differences).length)notes.push('与输入面板有 '+data.differences.length+' 项差异')
  return notes.length?notes.join('。')+'。':''
}

export function panelHint(request,data,reselect=false){
  const count=rows(request.static_contributions).length
  const start='选用前先对照原题核对属性、词条和 warnings。预算只查上限，要求用满时请另核。'
  const end=(count?'本次另报 '+count+' 项常驻贡献。':'')+
    '静态面板只纳入有依据的常驻效果。武器被动不自动计入，条件增益另按触发处理，避免重复。'+
    '在自主拉表或寻优模式用 fill.request.characters[] 显式传 id 与 panel_reference_id，省略 stats。白板先 prepare。默认只补同配装空位。'+
    (reselect?'换配时加 progress.panel_review 中的 expected_panel 预览整套替换，包含来源和排轴充能。':'手填则用 stats。')
  const summary=start+mainStats(request.artifacts)+budgetSummary(data.budget)+checks(data)
  const full=summary+rolls(request)+end
  // reply-pages preserves a scalar up to 1700 JSON bytes on its first page.
  return Buffer.byteLength(JSON.stringify(full))<=1700?full:summary+'副词条明细见原申请。'+end
}
