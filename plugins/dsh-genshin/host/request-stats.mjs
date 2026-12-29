// Reminders about explicit artifact requirements in the current user's text.
// Never infer a build from a character, a skill, an element or another turn.
// Only fixed labels and numeric evidence. Never echo names or source text.
import {label} from './panel-hints.mjs'

const references = new WeakMap()
const rollOptions = new WeakMap()
const lastAdvice = new WeakMap()
const shared = {攻:'ATTACK_PERCENT',攻击:'ATTACK_PERCENT',攻击力:'ATTACK_PERCENT',
  生:'HP_PERCENT',生命:'HP_PERCENT',生命值:'HP_PERCENT',防:'DEFENSE_PERCENT',防御:'DEFENSE_PERCENT',
  防御力:'DEFENSE_PERCENT',精:'ELEMENT_MASTERY',精通:'ELEMENT_MASTERY',元素精通:'ELEMENT_MASTERY'}
for(const [name,key] of Object.entries(shared)){
  if(key.endsWith('_PERCENT'))for(const suffix of ['百分比','%','％'])shared[name+suffix]=key
}
const hour = {...shared,充:'CHARGE_EFFICIENCY',充能:'CHARGE_EFFICIENCY',充能效率:'CHARGE_EFFICIENCY',元素充能效率:'CHARGE_EFFICIENCY'}
const cup = {...shared}
for(const [name,key] of Object.entries({火:'FIRE',水:'WATER',冰:'ICE',雷:'ELEC',风:'WIND',草:'GRASS',岩:'ROCK',物理:'PHYSICAL'})){
  for(const suffix of ['','伤','伤害','伤加成','伤害加成'])cup[name+suffix]=key+'_ADD_HURT'
  if(name!=='物理')for(const suffix of ['元素伤害','元素伤害加成'])cup[name+suffix]=key+'_ADD_HURT'
}
const crown = {...shared,暴击:'CRITICAL',暴击率:'CRITICAL',爆击率:'CRITICAL',爆率:'CRITICAL',暴率:'CRITICAL',
  暴伤:'CRITICAL_HURT',爆伤:'CRITICAL_HURT',暴击伤害:'CRITICAL_HURT',爆击伤害:'CRITICAL_HURT',
  治疗:'HEAL_ADD',治疗加成:'HEAL_ADD'}
const slots=['sands','goblet','circlet']
const parts=['沙','杯','冠']
const tables=[hour,cup,crown]
const options=table=>'('+Object.keys(table).sort((a,b)=>b.length-a.length).join('|')+')'
const triplet=new RegExp([options(hour)+'(?:时之沙|沙漏?)?',options(cup)+'(?:空之杯|杯)?',
  options(crown)+'(?:理之冠|冠|头)?'].join('[ /／、·+,，]{0,4}')+'(?![攻生防精充暴爆沙杯头冠])','gu')
const validName=s=>typeof s==='string' && s.length>=2 && s.length<=40
const validId=id=>Number.isSafeInteger(id)&&id>0
const directText=text=>text.replace(/^\s*>.*$/gm,'').replace(/[\x60]{3}[\s\S]*?[\x60]{3}/gu,'\n')
  .replace(/“[^”\n]*”|「[^」\n]*」|"[^"\n]*"|[\x60][^\x60\n]+[\x60]/gu,' ')
const changedSlot=/(?:改|换|调整|自选|任选)[^，,]{0,12}(?:主词条|[沙杯冠头])|(?:主词条|杯子|沙漏|[沙杯冠头])(?:可|由你)?(?:换|改|调整|自选|任选)/
const uncertain=/[?？]|不[用要按选带是能许可必需]|无[须需]|别用|放弃|改成|换成|改为|对比|比较|或者|自选|任选|可[选用改]|允许|建议|原先|此前|原方案|上次|参考|示例|举例|例如|假设|试试|排除/

function compare(text,name,artifacts,names,reported) {
  if(!validName(name)||names.filter(n=>n===name).length!==1||!artifacts||typeof text!=='string'||text.length>32000)return
  const actual=slots.map(slot=>artifacts[slot])
  if(actual.some(v=>!label(v)))return
  const found=[]
  for(const clause of directText(text).split(/[；;。！\n]/u)){
    // A later partial change can supersede a full triplet without supplying another.
    const named=clause.includes(name)
    if(!named&&!found.length)continue
    const other=names.some(n=>validName(n)&&n!==name&&clause.includes(n))
    if((named||!other)&&changedSlot.test(clause))return
    if(!named&&!other&&/改|换|调整/.test(clause)&&clause.match(triplet))return
    if(!named||clause.length>400)continue
    const items=Array.from(clause.matchAll(triplet))
    if(!items.length)continue
    const scope=clause.replace(/副词条(?:分配)?(?:可|由你)?(?:自选|任选)/gu,'')
    if(items.length!==1||uncertain.test(scope))return
    const match=items[0]
    const before=clause.slice(0,match.index)
    const after=clause.slice(match.index+match[0].length)
    if(!before.includes(name)||/副词条|小$/.test(before)||/固定(?:攻击|生命|防御)/.test(clause)||
       /或|可替|可换|^\s*[/／]/.test(after))return
    if(/[，,]/.test(match[0])&&!/[沙杯冠头]/.test(match[0])&&!before.includes('主词条'))return
    if(other){
      const group=before.search(/各用|均用|均为|都是|都用|同用|两人都/)
      if(group<0||names.some(n=>validName(n)&&clause.lastIndexOf(n)>group))return
    }
    found.push(tables.map((table,i)=>'FIGHT_PROP_'+table[match[i+1]]))
  }
  if(!found.length||new Set(found.map(x=>x.join('/'))).size!==1)return
  const diffs=found[0].flatMap((v,i)=>v===actual[i]?[]:[parts[i]+'原文附近为'+label(v)+reported+label(actual[i])])
  return diffs.length?diffs.join('、'):undefined
}

// Only compare an explicit general rule with an actual single tier from the
// same options receipt. Do not second-guess rounded or custom roll values.
function averageHint(text,request,db,options) {
  const rolls=options?.substat_rolls
  if(rolls?.state!=='ready'||options.contract_id!=='dsh-panel-options-v1'||
     options.data_version?.version_line!==db.version_line||options.data_version?.upstream_commit!==db.upstream_commit||
     !Number.isInteger(options.rarity)||options.rarity!==request.artifacts?.rarity||!Number.isInteger(options.level)||
     options.level!==request.artifacts?.level||!Array.isArray(request.substats))return
  const direct=directText(text)
  if(!/(?:^|[。；;\n])\s*(?:全队|全员|所有角色)?(?:有效)?副词条(?:均|都)?(?:按|取|使用|采用)?平均档(?:计|计算)?(?:[，,。；;\n]|$)/u.test(direct)||
     /每条|单条|舍入|取整|取近似|自定|指定档|例外|除外|单档|最低档|最高档|改用|改为|\d+\.\d+\s*[%％]|(?:充能|攻击|暴击|暴伤|精通|防御|生命)[^\d，。]{0,6}0\.\d+/u.test(direct))return
  for(const row of request.substats){
    const stat=label(row?.prop_type)
    if(!stat||!Number.isFinite(row.count)||row.count<=0||!Number.isFinite(row.value_per_roll))continue
    const mean=rolls.mean?.[row.prop_type], tiers=rolls.tiers?.[row.prop_type]
    if(Number.isFinite(mean)&&Math.abs(mean-row.value_per_roll)>1e-8&&Array.isArray(tiers)&&
       tiers.some(t=>Number.isFinite(t)&&Math.abs(t-row.value_per_roll)<=1e-8))
      return stat+'的 value_per_roll 为单档 '+row.value_per_roll+'，同星级 panel_options.substat_rolls.mean 为 '+mean+
        '。请核对题面平均档要求，若有指定口径按原题。'
  }
}

export function checkPanelRequest(turn,args,result) {
  if(!turn||typeof turn.text!=='string'||turn.text.length>32000||turn.observedOnly)return
  if(args.view==='panel_options'){
    rollOptions.set(turn,result)
    return
  }
  // Reuse names only from the worker's context summary for this turn and
  // upstream. Display names from a candidate and aliases are not evidence.
  if(args.view==='context_summary' && Array.isArray(result?.entities)){
    const line=result.version_line
    const commit=result.snapshot?.['upstream_commit:'+line]??result.snapshot?.upstream_commit
    if(typeof commit!=='string'||!commit||!['release','beta'].includes(line))return
    const index=references.get(turn)??new Map()
    for(const row of result.entities){
      if(row?.status!=='ok'||row.entity_type!=='character'||!validId(row.id)||!validName(row.name))continue
      const key=[line,commit,row.id].join('/')
      if(index.has(key)&&index.get(key)!==row.name)index.set(key,null)
      else if(index.size<64)index.set(key,row.name)
    }
    references.set(turn,index)
    return
  }
  if(args.view!=='panel'||result?.code!==0||!result.panel_reference_id)return
  const db=result.data?.database_source
  const id=args.request?.db_character_id
  if(!validId(id)||!['release','beta'].includes(db?.version_line)||typeof db.upstream_commit!=='string'||!db.upstream_commit)return
  const index=references.get(turn)??new Map()
  const prefix=db.version_line+'/'+db.upstream_commit+'/'
  const key=prefix+id
  const names=[...index].filter(([k])=>k.startsWith(prefix)).map(([,n])=>n)
  const diff=compare(turn.text,index.get(key),args.request.artifacts,names,'，申请为')
  const average=averageHint(turn.text,args.request,db,rollOptions.get(turn))
  const message=[diff&&'主词条请对照 gs_candidate task 的用户原文。'+diff+
    '。先核对是否属于同一人的要求，有出入请重新查询 panel 再选用。',average].filter(Boolean).join('')
  // Repeated comparison queries can differ in unrelated stats. Remind again
  // only on a new discrepancy or a regression after a corrected request.
  const seen=lastAdvice.get(turn)??new Map()
  if(!message){seen.delete(key);return}
  if(seen.get(key)===message)return
  if(seen.size>=64)seen.delete(seen.keys().next().value)
  seen.set(key,message)
  lastAdvice.set(turn,seen)
  return message
}

export function checkSelectedPanels(text,result) {
  const team=result.input?.characters
  const rows=result.panel_review?.characters
  if(!Array.isArray(team)||!Array.isArray(rows))return
  const notes=[]
  for(const row of rows.slice(0,4)){
    const declared=row?.state==='unavailable'&&row.reason==='receipt_missing'
    const source=declared?row.declaration_only:row
    if(!validId(source?.db_character_id)||(!declared&&(row.state!=='matched'||row.source_state!=='matched')))continue
    const candidates=team.filter(c=>c?.id===row.id&&c.db_character_id===source.db_character_id)
    if(candidates.length!==1)continue
    const diff=compare(text,candidates[0].name,source.artifacts,team.map(c=>c?.name),declared?'，文件声明为':'，选用为')
    if(diff)notes.push('角色编号 '+source.db_character_id+' '+diff+
      (declared?'。缺少原选用记录，请复查实际面板':''))
  }
  return notes.length?'核对 task 的主词条要求。'+notes.join('。')+'。确认不符时查 panel_reselect，修改后重新计算。':undefined
}
