// A reminder about an explicit main-stat triplet in the current user's text.
// Never infer a build from a character, a skill, an element or another turn.
// All emitted words are fixed labels. Neither a name nor user text is echoed.
import {label} from './panel-hints.mjs'

const references = new WeakMap()
const shared = {攻:'ATTACK_PERCENT',攻击:'ATTACK_PERCENT',攻击力:'ATTACK_PERCENT',
  生:'HP_PERCENT',生命:'HP_PERCENT',生命值:'HP_PERCENT',防:'DEFENSE_PERCENT',防御:'DEFENSE_PERCENT',
  防御力:'DEFENSE_PERCENT',精:'ELEMENT_MASTERY',精通:'ELEMENT_MASTERY',元素精通:'ELEMENT_MASTERY'}
const hour = {...shared,充:'CHARGE_EFFICIENCY',充能:'CHARGE_EFFICIENCY',元素充能效率:'CHARGE_EFFICIENCY'}
const cup = {...shared}
for(const [name,key] of Object.entries({火:'FIRE',水:'WATER',冰:'ICE',雷:'ELEC',风:'WIND',草:'GRASS',岩:'ROCK',物理:'PHYSICAL'})){
  for(const suffix of ['','伤','伤害','伤害加成'])cup[name+suffix]=key+'_ADD_HURT'
}
const crown = {...shared,暴击:'CRITICAL',暴击率:'CRITICAL',爆率:'CRITICAL',暴率:'CRITICAL',
  暴伤:'CRITICAL_HURT',爆伤:'CRITICAL_HURT',暴击伤害:'CRITICAL_HURT',
  治疗:'HEAL_ADD',治疗加成:'HEAL_ADD'}
const slots=['sands','goblet','circlet']
const parts=['沙','杯','冠']
const tables=[hour,cup,crown]
const options=table=>'('+Object.keys(table).sort((a,b)=>b.length-a.length).join('|')+')'
const triplet=new RegExp(tables.map(options).join('[ /／、·+]{0,4}')+'(?![攻生防精充暴爆])','gu')
const validName=s=>typeof s==='string' && s.length>=2 && s.length<=40
const validId=id=>Number.isSafeInteger(id)&&id>0

function compare(text,name,artifacts,names,declared=false) {
  if(!validName(name)||!artifacts||typeof text!=='string'||text.length>32000)return
  const actual=slots.map(slot=>artifacts[slot])
  if(actual.some(v=>!label(v)))return
  const direct=text.replace(/^\s*>.*$/gm,'').replace(/[\x60]{3}[\s\S]*?[\x60]{3}/gu,'')
  const found=[]
  for(const clause of direct.split(/[；;。！？\n]/u)){
    if(!clause.includes(name) || clause.length>400)continue
    const items=Array.from(clause.matchAll(triplet))
    if(!items.length)continue
    if(items.length!==1 || /不[用要按选带是]|无须|放弃|改成|换成|改为|对比|比较|或者|自选|任选|原先|此前|假设|试试|排除/.test(clause))return
    const match=items[0]
    if(match.index<clause.indexOf(name)+name.length || /或|任选|可替|可换/.test(clause.slice(match.index)))return
    const other=names.some(n=>validName(n)&&n!==name&&clause.includes(n))
    if(other&&!/各用|均用|均为|都是|都用|同用|两人都/.test(clause.slice(0,match.index)))return
    found.push(tables.map((table,i)=>'FIGHT_PROP_'+table[match[i+1]]))
  }
  if(!found.length||new Set(found.map(x=>x.join('/'))).size!==1)return
  const reported=declared?'，文件声明为':'，选用为'
  const diffs=found[0].flatMap((v,i)=>v===actual[i]?[]:[parts[i]+'原文附近为'+label(v)+reported+label(actual[i])])
  return diffs.length?diffs.join('、'):undefined
}

export function checkPanelRequest(turn,args,result) {
  if(!turn||typeof turn.text!=='string'||turn.observedOnly)return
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
  if(!db||!validId(id))return
  const index=references.get(turn)
  if(!index)return
  const name=index.get([db.version_line,db.upstream_commit,id].join('/'))
  const diff=compare(turn.text,name,args.request.artifacts,[...index.values()])
  return diff && '主词条请对照 gs_candidate task 的用户原文。'+diff+
    '。先核对是否属于同一人的要求，有出入请重新查询 panel 再选用。'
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
    const diff=compare(text,candidates[0].name,source.artifacts,team.map(c=>c?.name),declared)
    if(diff)notes.push('角色编号 '+source.db_character_id+' '+diff+
      (declared?'。缺少原选用记录，请复查实际面板':''))
  }
  return notes.length?'核对 task 的主词条要求。'+notes.join('。')+'。确认不符时查 panel_reselect，修改后重新计算。':undefined
}
