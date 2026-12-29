// Only for tool data, never the system prompt, progress card or decision to submit.
// Read one saved run. Do not infer skill names, missing buffs or legitimate triggers.
const finite=Number.isFinite
const count=n=>Number.isSafeInteger(n) && n>=0
const id=x=>typeof x==='string' && x.length>0 && x.length<=128
const zones=new Set(['base','base_mult','aggravate_flat','dmg_bonus','resistance','defense','amplify',
  'crit_expected','reaction_base','em_zone','reaction_flat','base_in','system_factor','base_bonus','big_mult','elevate'])

function mainDamage(x) {
  const detail=x.damage_examples
  if(detail?.basis!=='saved_hit_zones' || !Array.isArray(detail.examples))return
  const g=detail.examples[0],h=g?.sample
  if(!['classic','transformative','stellar','lunar'].includes(g?.system) || !count(g.rows) || !g.rows ||
    !finite(g.amount) || g.amount<=0 || g.amount!==x.by_system?.[g.system] ||
    Object.values(x.by_system).some(n=>!finite(n)||n<0||n>g.amount) ||
    !count(h?.hit_index) || !finite(h.t) || !finite(h.expected) || h.expected<=0)return
  const actual=Object.fromEntries(Object.entries(h.zones??{}).filter(([k,v])=>zones.has(k)&&finite(v)))
  if(!Object.keys(actual).length)return
  const ranges={}
  for(const [key,r] of Object.entries(g.ranges??{})){
    if(zones.has(key) && r?.rows===g.rows && finite(r.min) && finite(r.max) &&
       r.min<=actual[key] && actual[key]<=r.max)ranges[key]=[r.min,r.max]
  }
  const sample={character:id(h.character)?h.character:null,t:h.t,expected:h.expected,zones:actual}
  if(finite(h.count))sample.count=h.count
  if(finite(h.result_weight))sample.result_weight=h.result_weight
  if(Array.isArray(h.damage_type_ids))sample.damage_type_ids=h.damage_type_ids.filter(id).slice(0,8)
  const read=h.explained===true && id(h.event_id)?{view:'damage_explanations',filters:{event_id:h.event_id},limit:1}:
    {resource:'calculated',pointer:'/result/hits/'+h.hit_index}
  // The largest hit can belong to a different actor than the one with the
  // mixed multipliers. The rows are observations, never a missing bonus.
  const split=x.multipliers?.classic_only_boosts
  const compare=[]
  for(const v of Array.isArray(split)?split:[]){
    if(!['stellar','lunar'].includes(g.system) || !id(v?.character) || v.damage_system!==g.system ||
      !count(v.classic_boosted_rows) || !v.classic_boosted_rows || !count(v.unit_factor_rows) ||
      !v.unit_factor_rows || v.unit_factor_rows>g.rows ||
      (ranges.big_mult && !(ranges.big_mult[0]<=1 && ranges.big_mult[1]>=1)))continue
    compare.push({character:v.character,classic_boosted_rows:v.classic_boosted_rows,unit_factor_rows:v.unit_factor_rows})
    if(compare.length===4)break
  }
  return {system:g.system,rows:g.rows,amount:g.amount,ranges,sample,read,
    ...(compare.length?{by_actor:compare,compare:'按 by_actor 的角色核对。常规伤害有 base_mult 大于 1 的行，本体系已记录的 big_mult 均为 1。适用范围可能不同，已合入原型倍率的保留一次。'}:{})}
}

function sharedReferences(x) {
  const d=x.buff_coverage?.shared_effects
  if(d?.basis!=='same_hit_distinct_manual_sources'||!count(d.groups)||!d.groups||
     !count(d.union_rows)||!d.union_rows||!Array.isArray(d.examples))return
  const examples=[]
  for(const v of d.examples.slice(0,8)){
    const pair=v?.buff_indices
    if(!Array.isArray(pair)||pair.length!==2||!pair.every(count)||pair[0]>=pair[1]||
       !count(v.hit_index)||!finite(v.t)||!count(v.rows)||!v.rows||v.rows>d.union_rows)return
    examples.push({buff_indices:pair,hit_index:v.hit_index,t:v.t,rows:v.rows})
  }
  if(!examples.length||examples.length>d.groups)return
  return {groups:d.groups,union_rows:d.union_rows,examples,
    scope:'同一提供者、范围、目标及效果定义的不同来源编号被同击引用，含属性依赖。组间行数可重叠。按本次 calculated 的 /plan/manual_template/buffs 和 /result/hits 下标核对独立来源、可叠层或刷新。'}
}

function castComponents(x) {
  const c=x.component_example
  const systems=['classic','transformative','stellar','lunar']
  const side=a=>a && count(a.action_index)&&finite(a.start)&&count(a.rows)&&a.rows>0
  if(c?.basis!=='same_timed_anchor' || !id(c.character) || !count(c.anchor_rows) || c.anchor_rows<2 ||
     !systems.includes(c.anchor_system) || !systems.includes(c.other_system) || c.anchor_system===c.other_system ||
     !side(c.shorter) || !side(c.longer) || c.shorter.start===c.longer.start ||
     c.shorter.action_index===c.longer.action_index || c.shorter.rows>=c.longer.rows || !count(c.example_hit_index))return
  const comparison=({action_index,start,rows})=>({action_index,start,rows})
  return {character:c.character,anchor_system:c.anchor_system,anchor_rows:c.anchor_rows,
    other_system:c.other_system,shorter:comparison(c.shorter),longer:comparison(c.longer),
    read:{resource:'calculated',pointer:'/result/hits/'+c.example_hit_index},
    scope:'两次同类动作中 anchor_system 的相对时点一致。另一个体系的公式行只有前段匹配，read 指向较长序列多出的第一行。按动作下标查取消和触发条件，勿整套重复添加。'}
}

const sourceLabels=new Map([['declared','仅有声明'],['unlinked','未关联来源'],['executed_parent','有执行父事件']])
function income(x,input) {
  const d=x.energy?.decisive_income
  if(d?.basis!=='passed_action_start_single_omission' || !Array.isArray(d.actors) ||
     ![d.checked_actions,d.energy_direct,d.energy_spawn,d.energy_credit,d.linked_credits,d.unverified,d.decisive_pairs].every(count) ||
     d.linked_credits>d.energy_credit || d.checked_actions===0)return
  const actors=[]
  for(const r of d.actors.slice(0,4)){
    if(!id(r?.character) || !count(r.log_index) || !['energy_credit','energy_direct'].includes(r.type) ||
       !sourceLabels.has(r.basis) || ![r.gain,r.raw,r.credit_t,r.cast_t,r.threshold,r.at_start,r.without,r.deficit].every(finite) ||
       r.gain<=0 || r.deficit<=0 || r.credit_t>r.cast_t || r.without<0 || r.without>=r.threshold ||
       Math.abs((r.threshold-r.without)-r.deficit)>1e-8 || r.at_start+1e-8<r.threshold)continue
    const recipients=!input?.characters_truncated && Array.isArray(input?.characters)?
      input.characters.filter(a=>a?.id===r.character):[]
    const rank=recipients.length===1?recipients[0].constellation:null
    const declared=r.basis==='declared' && typeof r.declaration==='string' &&
      /^\/rotation_model\/events\/(?:0|[1-9][0-9]{0,7})$/u.test(r.declaration)
    actors.push({character:r.character,type:r.type,credit_t:r.credit_t,
      ...(count(rank) && rank<=6?{recipient_constellation:rank}:{}),
      ...(declared?{read_declaration:{resource:'calculated',pointer:'/plan'+r.declaration}}:{}),
      ...(id(r.credit_id)?{credit_id:r.credit_id}:{}),...(id(r.action_id)?{action_id:r.action_id}:{}),
      ...(count(r.decisive_credits)?{decisive_credits:r.decisive_credits}:{}),
      ...(finite(r.base_amount)?{base_amount:r.base_amount}:{}),raw:r.raw,gain:r.gain,
      cast_t:r.cast_t,at_start:r.at_start,threshold:r.threshold,without:r.without,deficit:r.deficit,
      source:r.basis==='declared' && r.assumption===true?'手填假设':sourceLabels.get(r.basis),
      ...(r.basis==='executed_parent' && id(r.source_id)?{source_id:r.source_id}:{}),
      ...(r.type==='energy_credit'?{spawn_t:finite(r.spawn_t)?r.spawn_t:null}:{}),
      log_index:r.log_index})
  }
  if(!actors.length)return
  return {direct:d.energy_direct,spawns:d.energy_spawn,credits:d.energy_credit,linked:d.linked_credits,
    checked:d.checked_actions,unverified:d.unverified,decisive_pairs:d.decisive_pairs,actors,
    scope:'每人最多举一例。仅移除该笔到账，其他事件不变，计后续溢出。deficit 是假设缺口，不能相加。产球和到账是方案内记录。命座属于受益人。'+
      (actors.some(a=>a.read_declaration)?'有 read_declaration 时查声明，否则按 log_index 查到账。':'按 log_index 查到账。')+
      '核对实际提供者、解锁和冷却。逐笔查 mechanic_review 的 actor 页 decisive_credits。'}
}

export function coreReview(execution,input) {
  if(!execution)return
  const damage=mainDamage(execution),energy=income(execution,input),shared=sharedReferences(execution)
  const components=castComponents(execution)
  if(damage && components)damage.cast_components=components
  if(damage||energy)return {...(damage?{damage}:{}),...(energy?{energy}:{}),...(shared?{shared_effects:shared}:{})}
}

export function showReview(review,run_id,document) {
  const base={run_id,...(document==null?{}:{document})}
  const example=review.energy?.actors[0]
  return {...review,...base,
    ...(example?{read_credit:{resource:'calculated',pointer:'/result/rotation_check/event_log/'+example.log_index}}:{}),
    inspect:'同一次 gs_review_result 用 run_id 和对应文档，request 取'+
      [review.damage && 'damage.read',example && '首笔 read_credit',review.energy?.actors.some(a=>a.read_declaration) && '已列出的 read_declaration'].filter(Boolean).join(' 或 ')+
      '。'+(review.damage?'ranges 覆盖该体系，sample 为贡献最大的一行，expected 已含次数和权重。':'')}
}

// Preserve the ordinary tool page at the 32 KiB boundary. First shrink optional
// examples, then point to the verified run instead of retrying an edit.
export function addAdvice(reply,key,extra) {
  if(!extra)return reply
  const fits=value=>Buffer.byteLength(JSON.stringify({...reply,[key]:value}))<=32768
  if(fits(extra))return {...reply,[key]:extra}
  const brief=key==='damage_entry'?{scope:extra.scope,check:extra.check,partial:true}:
    {run_id:extra.run_id,partial:true,
      ...(extra.damage?{damage:{system:extra.damage.system,zones:extra.damage.sample.zones}}:{}),
      ...(extra.energy?{energy:{first:extra.energy.actors[0],spawns:extra.energy.spawns,
        credits:extra.energy.credits,scope:extra.energy.scope}}:{}),
      more:'同稿 gs_candidate progress 查看 execution.damage_examples、buff_coverage 和 energy.decisive_income。'}
  return fits(brief)?{...reply,[key]:brief}:reply
}
