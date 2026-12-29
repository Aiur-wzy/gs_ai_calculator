// Sources are explicit hypotheses on this read. Never reconstruct a binding from a label.
import {isDeepStrictEqual as equal} from 'node:util'
import {supportsMechanics} from './study.mjs'

const obj=x=>x!==null && typeof x==='object' && !Array.isArray(x)
const keys=(x,required,optional=[])=>obj(x) && required.every(k=>Object.hasOwn(x,k)) &&
  Object.keys(x).every(k=>required.includes(k) || optional.includes(k))
const integer=(x,lo=0,hi=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(x) && x>=lo && x<=hi
const record=x=>integer(x,1,2147483647)
const id=x=>typeof x==='string' && x.length>0 && x.length<=512 && Array.from(x).length<=256 &&
  !/[\p{C}\p{Zl}\p{Zp}\t\r\n]|(?! )\p{Zs}/u.test(x)
const opt=(x,k,fn)=>!Object.hasOwn(x,k) || fn(x[k])
const basis=['atk','hp_max','def','em']
const slots=['normal','skill','burst']
const sites={hit:['id'],direct_event:['id'],resource:['id'],panel:['actor','stat'],
  buff:['buff_id','effect_id'],rule:['rule_id','effect_id']}
const sourceKinds={skill:['slot','skill_id'],talent:['record','rank'],passive:['record'],binding:['binding_id','part_id']}

function validSource(s,param=false) {
  if(!obj(s) || !id(s.kind) || !Object.hasOwn(sourceKinds,s.kind))return false
  const skill=s.kind==='skill'
  if(!keys(s,['kind',...sourceKinds[s.kind],...(param?['param']:[]),...(param && skill?['level']:[])],
    param && skill?['checked_ranks']:[]) || param && !record(s.param))return false
  if(skill)return slots.includes(s.slot) && record(s.skill_id) && (!param ||
    integer(s.level,1,20) && opt(s,'checked_ranks',r=>Array.isArray(r) && integer(r.length,1,6) &&
      r.every((x,i)=>integer(x,1,6) && (!i || x>r[i-1]))))
  if(s.kind==='binding')return id(s.binding_id) && id(s.part_id)
  return record(s.record) && (s.kind!=='talent' || integer(s.rank,1,6))
}

const component=x=>typeof x==='string' && /^v1_[0-9a-f]{64}$/u.test(x)
const characterSource=s=>validSource(s) && s.kind!=='binding'
const validSite=s=>obj(s) && id(s.kind) && Object.hasOwn(sites,s.kind) &&
  keys(s,['kind',...sites[s.kind]]) && sites[s.kind].every(k=>id(s[k]))
function effectsQuery(e,run) {
  if(e?.mode==='parts')return !run && keys(e,['mode'],['source']) && opt(e,'source',characterSource)
  if(e?.mode==='match')return keys(e,['mode','source','component'],['site','beneficiary','trigger']) &&
    characterSource(e.source) && component(e.component) && (!run || !!e.site) && opt(e,'site',validSite) &&
    opt(e,'beneficiary',id) && opt(e,'trigger',id)
  return e?.mode==='parameter' && keys(e,['mode','source','site','basis'],['times']) &&
    e.source?.kind==='skill' && validSource(e.source,true) && basis.includes(e.basis) &&
    validSite(e.site) && ['hit','direct_event'].includes(e.site.kind) &&
    opt(e,'times',t=>t?.kind==='talent' && validSource(t,true))
}

export function validSourcesQuery(q) {
  if(!obj(q) || !id(q.actor) || !opt(q,'run_id',id))return false
  if(Object.hasOwn(q,'effects'))return !Object.hasOwn(q,'link') && effectsQuery(q.effects,q.run_id)
  if(!Object.hasOwn(q,'link'))return !Object.hasOwn(q,'run_id')
  const l=q.link
  if(!obj(l) || !['effect','direct','product'].includes(l.mode))return false
  if(!opt(l,'site',validSite))return false
  if(l.mode==='effect')return keys(l,['mode','source'],['site','beneficiary','trigger']) &&
    validSource(l.source) && opt(l,'trigger',id) && opt(l,'beneficiary',id)
  return keys(l,['mode','source','site','basis',...(l.mode==='product'?['times']:[])]) &&
    basis.includes(l.basis) && ['hit','direct_event'].includes(l.site.kind) && l.source?.kind==='skill' &&
    validSource(l.source,true) && (l.mode==='direct' || l.times?.kind==='talent' && validSource(l.times,true))
}

const version=x=>['release','beta'].includes(x)
const selection=['character','check','rank','depot','version_line','character_id']
const identity=f=>record(f.character_id) && record(f.depot) && integer(f.rank,0,6) && version(f.version_line)
function catalog(f) {
  if(f.check==='missing_source')return keys(f,['character','check'])
  const req=f.context_request
  if(!version(req?.version_line))return false
  const context=(type,n,section)=>equal(req,{version_line:req.version_line,[type]:[{id:n,sections:[section],
    ...(section==='skills'?{levels:[1]}:{})}]})
  if(f.check==='selection'){
    if(!keys(f,[...selection,'unlocked','locked','unresolved','upstream_commit','context_request'],['counter_request']) ||
       !identity(f) || !id(f.upstream_commit) || f.version_line!==req.version_line ||
       !context('characters',f.character_id,'talents') ||
       !opt(f,'counter_request',v=>equal(v,{character_id:f.character_id,constellation:f.rank,version_line:f.version_line})) ||
       ![f.unlocked,f.locked,f.unresolved].every(v=>Array.isArray(v) && v.length<=6))return false
    const ranks=new Set(),ids=new Set()
    for(const section of ['unlocked','locked'])for(const row of f[section]){
      if(!keys(row,['rank','record']) || !integer(row.rank,1,6) || (row.rank<=f.rank)!==(section==='unlocked') ||
        !record(row.record) || ids.has(row.record) || ranks.has(row.rank))return false
      ranks.add(row.rank);ids.add(row.record)
    }
    for(const r of f.unresolved){
      if(!integer(r,1,6) || ranks.has(r))return false
      ranks.add(r)
    }
    return ranks.size===6
  }
  if(f.check==='equipped'){
    const e=f.equipment
    return keys(f,['character','check','equipment','context_request']) && obj(e) && record(e.id) && record(e.affix) &&
      (e.kind==='weapon'?keys(e,['kind','id','slot','affix','refinement','affix_group_id']) && integer(e.slot) && record(e.affix_group_id) &&
        integer(e.refinement,1,5) && context('weapons',e.id,'effects'):
        e.kind==='artifact_set' && keys(e,['kind','id','threshold','affix']) &&
        integer(e.threshold,1,5) && context('artifact_sets',e.id,'effects'))
  }
  const section={skill:'skills',talent:'talents',passive:'extra_info'}[f.source?.kind]
  const cid=req.characters?.[0]?.id
  return keys(f,['character','check','source','context_request'],['group']) && validSource(f.source) &&
    !!section && record(cid) && context('characters',cid,section) && opt(f,'group',record) &&
    (f.check==='selected' || f.check==='locked' && f.source.kind==='talent')
}

const resources=['energy_spawn','energy_credit','energy_direct','energy_spend']
const routes=['default_layers','fixed_layers','explicit_factor','dynamic','constant','ordinary','additive','amplify','unresolved']
const strings=['hit_owner','action_id','action_owner','ability_id','variant','beneficiary','reaction','spawn_id',
  'scope','target','owner','zone','stat','benefit_type_id','application','rule_id','part_state']
const numbers=['value','times_value','computed','entered','input_factor','t','amount','count','start','end']
const indexes=['binding_index','part_index','layers','order','recipients','spawn_index']
const fields=['system','slot','input_basis','group','route','resource','level','duplicate_application',
  'binding_matches','pointer','execution','component','label_basis','trigger','reference_count','references',
  'times_reference',...strings,...numbers,...indexes]
const observations=['event_id','beneficiary','target_id','action_id','receipt_id','phase','effect_id','stat','frontline','spawn_id','frame_id']
const measures=['t','snapshot_at','expected','system_factor','evaluated_value','gain','raw','overflow','before',
  'after','base_amount','energy_recharge','count','amount']
const positions=['cycle','source_cycle','order','hit_index','receipt_index','contribution_index','log_index','t_us','origin']
function validExecution(e,f) {
  if(!keys(e,[],[...observations,...measures,...positions,'resource','attribute','direct']) ||
    !observations.every(k=>opt(e,k,id)) || !measures.every(k=>opt(e,k,Number.isFinite)) ||
    !positions.every(k=>opt(e,k,integer)) || !['attribute','direct'].every(k=>opt(e,k,x=>typeof x==='boolean')))return false
  const {site:s,beneficiary}=f.link
  if(beneficiary!==undefined && e.resource!=='energy_spawn' && e.beneficiary!==beneficiary)return false
  if(s?.kind==='resource'){
    if(!integer(e.log_index) || !integer(e.cycle) || !integer(e.source_cycle) || !Number.isFinite(e.t) || !id(e.event_id) ||
      (e.resource===f.resource?e.event_id!==s.id:
        !(e.resource==='energy_credit' && f.resource==='energy_spawn' && e.spawn_id===s.id)))return false
    if(f.resource==='energy_credit' && e.spawn_id!==f.spawn_id)return false
    return ['energy_spend','energy_spawn'].includes(e.resource) || id(e.beneficiary) && Number.isFinite(e.gain)
  }
  if(s?.kind==='panel')return integer(e.receipt_index) && integer(e.contribution_index) &&
    id(e.receipt_id) && id(e.frame_id) && id(e.phase) && e.beneficiary===s.actor
  if(!id(e.event_id) || !integer(e.hit_index) || !id(e.beneficiary) || !Number.isFinite(e.t))return false
  if(['hit','direct_event'].includes(s?.kind))return id(e.action_id) && e.beneficiary===f.hit_owner &&
    e.cycle===0 && (!f.action_id || e.action_id===f.action_id) && Number.isFinite(e.expected)
  return id(e.effect_id) && (e.direct || e.attribute) && (!s || s.effect_id===e.effect_id)
}

const binding=r=>keys(r,['binding_index']) && integer(r.binding_index)
const reference=r=>binding(r) || keys(r,['parameter_index','hit_id','param']) &&
  integer(r.parameter_index) && id(r.hit_id) && integer(r.param,1,64)
function validLink(q,f,state) {
  if(!keys(f,['character','check','link','condition_verified'],[...selection.slice(2),...fields]) ||
    !equal(f.link,q.link) || f.condition_verified!==false ||
    f.trigger!==q.link.trigger ||
    !opt(f,'references',v=>!q.link.site && Array.isArray(v) && v.every(reference) && integer(f.reference_count) &&
      v.length===Math.min(f.reference_count,4)) || ('references' in f)!==('reference_count' in f) ||
    !opt(f,'times_reference',binding) ||
    selection.slice(2).some(k=>k in f) && !identity(f) ||
    !strings.every(k=>opt(f,k,id)) || !numbers.every(k=>opt(f,k,Number.isFinite)) || !indexes.every(k=>opt(f,k,integer)) ||
    !opt(f,'system',x=>['classic','stellar','lunar','transformative'].includes(x)) ||
    !opt(f,'slot',x=>slots.includes(x)) || !opt(f,'input_basis',x=>basis.includes(x)) ||
    !opt(f,'component',x=>typeof x==='string' && x.length>0 && x.length<=256) ||
    !opt(f,'label_basis',x=>basis.includes(x)) ||
    !opt(f,'group',record) || !opt(f,'route',x=>routes.includes(x)) ||
    !opt(f,'resource',x=>resources.includes(x)) || !opt(f,'level',x=>integer(x,1,20)) ||
    !opt(f,'duplicate_application',x=>q.link.mode==='product' && x===(f.times_reference?'check_reference':'unverified')) ||
    !opt(f,'binding_matches',x=>typeof x==='boolean') ||
    !opt(f,'pointer',x=>typeof x==='string' && /^\/(?:manual_template\/(?:hits\/\d+|characters\/\d+\/stats|buffs\/\d+\/effects\/\d+)|rotation_model\/events\/\d+|mechanics_model\/(?:special_reaction_events\/\d+|rules\/\d+(?:\/effects\/\d+)?))$/u.test(x)))return false
  if(state==='observed'?!q.run_id || !f.pointer || !validExecution(f.execution,f):
    'execution' in f || !!q.run_id && state!=='unknown')return false
  const l=f.link
  if(f.check==='locked'){
    const claim=l.mode==='product'?l.times:l.source
    return claim.kind==='talent' && claim.rank>f.rank
  }
  if(f.check==='different' || f.check==='arithmetic_only'){
    const product=l.mode==='product'
    if(l.mode==='effect' || !f.pointer || f.input_basis!==l.basis || f.hit_owner!==q.actor ||
      !f.component || f.label_basis && f.label_basis!==l.basis ||
      f.action_owner!==q.actor || f.slot!==l.source.slot || f.level!==l.source.level ||
      !(f.value>0) || !Number.isFinite(f.entered) || product && (!(f.times_value>0) || l.times.rank>f.rank) ||
      f.computed!==f.value*(product?f.times_value:1))return false
    return (f.check==='different')===(Math.abs(f.computed-f.entered)>5e-7)
  }
  if(f.check==='condition_unverified')return l.mode==='effect' && !!f.pointer
  if(f.check==='references_only')return l.mode==='effect' && !l.site && f.reference_count>0 && !f.execution
  return ['missing_source','unbound','incompatible','unresolved_parameter'].includes(f.check) && state!=='declared'
}

const common=['character','check','condition_verified','scope']
const selected=[...selection.slice(2),'upstream_commit']
const partFields=['section','record','ordinal','total']
const section={skill:'skills',passive:'extra_info',talent:'talents'}
const identityOf=f=>identity(f) && id(f.upstream_commit)
const location=(s,l,extended=false)=>keys(l,partFields,extended?selected:[]) &&
  section[s.kind]===l.section && l.record===(s.record??s.skill_id) && integer(l.total,1) && integer(l.ordinal,1,l.total)
const available=(s,rank)=>s.kind==='talent' && s.rank>rank?'locked':'selected'
const readable=x=>typeof x==='string' && x.length>0 && x.length<=680 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(x)
const ranks=v=>Array.isArray(v) && integer(v.length,1,6) && v.every((n,i)=>integer(n,1,6) && (!i || v[i-1]<n))
const referenceScope=f=>integer(f.reference_count) && f.reference_scope==='source'
function validPart(e,f,state) {
  if(e.source && !equal(e.source,f.source))return false
  if(f.check==='unresolved')return state==='unknown' && keys(f,common,[...selected,'source','unresolved_ranks']) &&
    (!selected.some(k=>k in f) || identityOf(f)) && opt(f,'unresolved_ranks',ranks) &&
    (!f.source || characterSource(f.source))
  return state==='declared' && keys(f,[...common,...selected,'source','locator','component','reference_count',
    'reference_scope'],['text','context','related','more_related']) && identityOf(f) &&
    characterSource(f.source) && available(f.source,f.rank)===f.check && location(f.source,f.locator) &&
    component(f.component) && referenceScope(f) && opt(f,'text',readable) && opt(f,'context',v=>!!f.text && readable(v)) &&
    ('related' in f)===('more_related' in f) && opt(f,'related',list=>integer(f.more_related) && Array.isArray(list) &&
      integer(list.length,1,2) && list.every(v=>keys(v,['source','basis','check']) && characterSource(v.source) &&
      !equal(v.source,f.source) && ['reference','term_only','title_only'].includes(v.basis) &&
      v.check===available(v.source,f.rank)))
}

const zoneKeys=['base','base_mult','aggravate_flat','dmg_bonus','resistance','defense','amplify','crit_expected',
  'reaction_base','em_zone','reaction_flat','base_in','system_factor','base_bonus','big_mult','elevate']
const inputKeys=['multiplier','scaling','reaction_bonus','em','crit_rate_raw','crit_rate_effective','crit_dmg']
const numberMap=(v,allowed)=>keys(v,[],allowed) && Object.keys(v).length>0 && Object.values(v).every(Number.isFinite)
const pathOf={hit:'site_observed',direct_event:'site_observed',resource:'resource_observed',
  panel:'receipt_included',buff:'effect_consumed',rule:'effect_consumed'}
const sampleIds=['component_id','variant_id','ability_id','element','reaction_type','actor_sample_policy']
const systems=['classic','lunar','stellar','transformative']
function effectSample(e,f){
  if(!f.pointer || !obj(f.sample) || !e.site || pathOf[e.site.kind]!==f.evidence_path)return false
  const {zones,inputs,result_weight,damage_system,layers,binding_id,part_id,damage_type_ids,...sample}=f.sample
  if(e.site.kind==='panel'?!id(binding_id) || !id(part_id):binding_id!==undefined || part_id!==undefined)return false
  if(['panel','resource'].includes(e.site.kind) && ['zones','inputs','result_weight','damage_system','layers','damage_type_ids',
     ...sampleIds].some(k=>k in f.sample))return false
  if(!opt(f.sample,'zones',v=>numberMap(v,zoneKeys)) || !opt(f.sample,'inputs',v=>numberMap(v,inputKeys)) ||
     !opt(f.sample,'result_weight',Number.isFinite) || !opt(f.sample,'damage_system',v=>systems.includes(v)) ||
     !opt(f.sample,'layers',integer) || !opt(f.sample,'damage_type_ids',v=>Array.isArray(v) &&
       integer(v.length,1,8) && v.every(id)) ||
     sample.system_factor!==undefined && sample.system_factor!==zones?.system_factor)return false
  for(const k of sampleIds){
    if(!opt(sample,k,id))return false
    delete sample[k]
  }
  return validExecution(sample,{...f,link:e})
}
const triggerGroups=['actions','events','hit_events','special_reaction_events','elemental_events']
const triggerIds=['action_id','character','type','kind']
const triggerNumbers=['t','order','start','credit_at']
const validTrigger=(trigger,value)=>value===undefined?trigger===undefined:
  keys(trigger,['id','group','index'],[...triggerIds,...triggerNumbers]) && trigger.id===value &&
  integer(trigger.index) && triggerGroups.includes(trigger.group) &&
  triggerIds.every(k=>opt(trigger,k,id)) && triggerNumbers.every(k=>opt(trigger,k,Number.isFinite))
const siteFields=['pointer','system','slot','input_basis','route','resource','level','candidate_actions','filters',
  'source_id','effect_scope','evidence_path','sample',...strings,...numbers,...indexes]
const sitePointer={
  hit:/^\/manual_template\/hits\/\d+$/u,direct_event:/^\/mechanics_model\/special_reaction_events\/\d+$/u,
  resource:/^\/rotation_model\/events\/\d+$/u,panel:/^\/manual_template\/characters\/\d+\/stats$/u,
  buff:/^\/manual_template\/buffs\/\d+\/effects\/\d+$/u,rule:/^\/mechanics_model\/rules\/\d+\/effects\/\d+$/u}
function validPosition(e,f){
  return equal(e.site,f.site) && (!f.site || opt(f,'pointer',p=>id(p) && sitePointer[f.site.kind].test(p))) &&
    [...strings,'source_id','effect_scope'].every(k=>opt(f,k,id)) && numbers.every(k=>opt(f,k,Number.isFinite)) &&
    indexes.every(k=>opt(f,k,integer)) && opt(f,'slot',x=>slots.includes(x)) &&
    opt(f,'input_basis',x=>basis.includes(x)) && opt(f,'system',x=>systems.includes(x)) &&
    opt(f,'route',x=>routes.includes(x)) && opt(f,'resource',x=>resources.includes(x)) &&
    opt(f,'level',x=>integer(x,1,20)) &&
    opt(f,'candidate_actions',v=>Array.isArray(v) && integer(v.length,2,4) && v.every(id) && !f.action_id) &&
    opt(f,'filters',v=>keys(v,[],['damage_type_ids','elements','reaction_types','hit_ids']) &&
      Object.values(v).every(a=>Array.isArray(a) && integer(a.length,1,8) && a.every(id)))
}
function validMatch(e,f) {
  const optional=e.site?['site','trigger',...siteFields]:['reference','reference_sites','trigger','beneficiary']
  if(!keys(f,[...common,...selected,'source','locator','component','availability','reference_count','reference_scope'],
      optional) || !identityOf(f) || f.component!==e.component ||
     !location(e.source,f.locator) || !referenceScope(f) || f.availability!==available(e.source,f.rank) ||
     !validTrigger(f.trigger,e.trigger) || e.beneficiary && f.beneficiary!==e.beneficiary)return false
  if(!e.site)return f.beneficiary===e.beneficiary && (f.reference_count?
    f.check==='references_only' && reference(f.reference) && opt(f,'reference_sites',v=>Array.isArray(v) &&
      integer(v.length,1,3) && v.every(s=>validSite(s) && ('hit_id' in f.reference?
        s.kind==='hit' && s.id===f.reference.hit_id:s.kind==='rule'))):
    f.check==='unbound' && !f.reference && !f.reference_sites)
  return !('times_value' in f || 'computed' in f) &&
    f.check===(f.availability==='locked'?'locked':f.pointer?'condition_unverified':'unbound')
}
function validParameter(q,f){
  const e=q.effects
  if(!keys(f,[...common,'site','source','parameter_slot','basis'],[...selected,...siteFields,
      'cast_slot','times','times_reference','duplicate_application','parameter_label','label_basis','table_level',
      'level_basis','candidate_level','level_ranks']) || f.basis!==e.basis || f.parameter_slot!==e.source.slot ||
      !equal(f.times,e.times) || !opt(f,'cast_slot',v=>slots.includes(v)) ||
      !opt(f,'parameter_label',id) || !opt(f,'label_basis',v=>basis.includes(v)) ||
      !opt(f,'level_basis',v=>['author_declared','static_selection'].includes(v)) ||
      !opt(f,'table_level',v=>integer(v,1,20)) || !opt(f,'candidate_level',v=>integer(v,1,20)) ||
      !opt(f,'level_ranks',ranks) || !opt(f,'times_reference',binding) ||
      selected.some(k=>k in f) && !identityOf(f))return false
  if('times_value' in f || 'duplicate_application' in f || 'times_reference' in f){
    if(!e.times || !(f.times_value>0) || e.times.rank>f.rank ||
        f.duplicate_application!==(f.times_reference?'check_reference':'unverified'))return false
  }
  if(f.check==='locked')return !!e.times && e.times.rank>f.rank && !('computed' in f)
  if(['unresolved_parameter','incompatible'].includes(f.check))return !('computed' in f)
  return ['different','arithmetic_only'].includes(f.check) && identityOf(f) && !!f.pointer &&
    f.hit_owner===q.actor && f.action_owner===q.actor && id(f.action_id) && id(f.ability_id) &&
    slots.includes(f.cast_slot) && f.table_level===e.source.level &&
    f.level_basis===(e.source.checked_ranks?'author_declared':'static_selection') &&
    !e.source.checked_ranks?.some(rank=>rank>f.rank) && id(f.parameter_label) &&
    f.input_basis===e.basis && (!f.label_basis || f.label_basis===e.basis) && f.value>0 &&
    Number.isFinite(f.entered) && f.computed===f.value*(e.times?f.times_value:1) &&
    (f.check==='different')===(Math.abs(f.computed-f.entered)>5e-7)
}
function validEffect(q,{kind,state,facts:f}){
  const e=q.effects
  if(f.condition_verified!==false || f.scope!==(q.run_id?'saved_calculation':'current_input'))return false
  if(e.mode==='parts')return kind==='source_part' && validPart(e,f,state)
  if(!equal(e.source,f.source) || !validPosition(e,f))return false
  if(state==='observed'?!q.run_id || !effectSample(e,f):'sample' in f || 'evidence_path' in f ||
    state!==(!q.run_id && (['locked','arithmetic_only','different','condition_unverified','references_only'].includes(f.check)
      || f.availability==='locked')?'declared':'unknown'))return false
  return e.mode==='match'?kind==='source_match' && validMatch(e,f):kind==='source_parameter' && validParameter(q,f)
}

export function validSourcesPage(q,data) {
  if(!validSourcesQuery(q) || !Array.isArray(data?.items) || !integer(data.checked,1))return false
  if(q.effects){
    const offset=q.offset??0,n=data.items.length,remaining=Math.max(0,data.checked-offset-n)
    if(!keys(data,['checked','source_stamp','items'],['view','topic','acceptance_effect','basis','first_unknown_offset',
       'unknown_items','reason','omitted','next_offset']) || n!==Math.max(0,Math.min(q.limit??4,data.checked-offset)) ||
       !/^[a-f0-9]{64}$/u.test(data.source_stamp) ||
       !opt(data,'basis',v=>v===(q.run_id?'saved_calculation':'current_input')) ||
       !opt(data,'acceptance_effect',v=>v==='none') || !opt(data,'view',v=>v==='evidence') ||
       !opt(data,'topic',v=>v==='sources') ||
       data.next_offset!==(remaining?offset+n:undefined) || data.omitted!==(remaining||undefined) ||
       !opt(data,'unknown_items',x=>integer(x,1,data.checked)) || !opt(data,'first_unknown_offset',x=>integer(x,0,data.checked-1)) ||
       !opt(data,'reason',x=>!n && x==='page_end'))return false
  }
  return data.items.every((item,i)=>{
    if(!keys(item,['kind','state','facts']) || !['unknown','declared','observed'].includes(item.state) ||
      !obj(item.facts) || item.facts.character!==q.actor)return false
    if(q.effects)return validEffect(q,item)
    if(q.link)return item.kind==='source_link' && validLink(q,item.facts,item.state)
    const first=(q.offset??0)+i===0
    return item.kind==='source_selection' && first===['selection','missing_source'].includes(item.facts.check) &&
      item.state===(item.facts.check==='missing_source'?'unknown':'declared') && catalog(item.facts)
  })
}

const hitPointer=x=>typeof x==='string' && /^\/manual_template\/hits\/(?:0|[1-9]\d*)$/u.test(x)
export function validSourcePilot(row) {
  const f=row?.facts
  return row?.reason==='beneficiary_sample' && row.state==='check' &&
    keys(f,['character','hit_id','pointer','system','reaction','factor','layers'],['explicit_pointer','execution']) &&
    id(f.character) && id(f.hit_id) && hitPointer(f.pointer) && f.system==='stellar' &&
    f.reaction==='stellar_superconduct' && f.layers===0 && f.factor===1 &&
    opt(f,'explicit_pointer',p=>hitPointer(p) && p!==f.pointer) &&
    opt(f,'execution',e=>id(row.run_id) && keys(e,['hit_index','event_id','t','system_factor']) &&
      id(e.event_id) && integer(e.hit_index) && Number.isFinite(e.t) && Number.isFinite(e.system_factor))
}

export function sourceHint(row) {
  if(!validSourcePilot(row))return
  const facts=row.facts
  return {kind:'sources',state:'check',facts,
    summary:'这条手填命中未给层数或系数，输入按 0 层、系数 1 处理。'+
      (facts.execution?'已定位一次实算，见 execution。':'')+
      (facts.explicit_pointer?'同一角色另有显式取值，请对照两处适用条件。':'请核对这条命中的取值依据。')}
}

// A private pointer is useful only alongside the public selection made by
// this preflight. Never decode titles or quoted data as request parameters.
export function validatedSourceLine(line,body) {
  const rules=body?.selected_rules
  if(!keys(line,['revision','input_sha256','reason','actor','source','locator'],['component','text','context']) ||
     Buffer.byteLength(JSON.stringify(line))>1024 || !integer(line.revision,1) || line.revision!==body.revision ||
     !/^[a-f0-9]{64}$/u.test(line.input_sha256) || line.input_sha256!==body.input_sha256 ||
     line.reason!=='source_clause' || !id(line.actor) || !characterSource(line.source) ||
     !location(line.source,line.locator,true) || !identityOf(line.locator) ||
     !opt(line,'component',component) || !opt(line,'text',readable) || !opt(line,'context',v=>!!line.text && readable(v)) ||
     available(line.source,line.locator.rank)!=='selected' || rules?.scope!=='input' ||
     rules.acceptance_effect!=='none' || !Array.isArray(rules.actors) || !body.preflight ||
     rules.snapshots?.[line.locator.version_line]!==line.locator.upstream_commit)return
  const actors=rules.actors.filter(a=>a?.actor===line.actor)
  if(actors.length!==1 || selection.slice(2).some(k=>actors[0][k]!==line.locator[k]) ||
     line.source.kind==='talent' && actors[0].unlocked?.filter(c=>c?.rank===line.source.rank &&
       c.id===line.source.record && !c.text_unavailable).length!==1)return
  return line
}

const zoneFields=['base_bonus','elevate','base_mult','big_mult','system_factor','resistance']
export function validZonePilot(row,body) {
  const facts=row?.facts,run=body?.run
  if(!keys(row,['revision','input_sha256','reason','state','facts','run_id','artifact_sha256','result_fingerprint']) ||
     row.state!=='check' || row.reason!=='observed_zone_range' || !id(row.run_id) || run?.input_revision!==row.revision ||
     run.input_sha256!==row.input_sha256 || body.task_review?.report_basis?.binding!=='bound' ||
     !keys(facts,['system','rows','sample_index','ranges']) || !systems.includes(facts.system) ||
     !integer(facts.rows,1) || !integer(facts.sample_index) || !keys(facts.ranges,[],zoneFields) ||
     !integer(Object.keys(facts.ranges).length,1,2))return false
  const detail=body.execution?.damage_examples
  if(!body.execution || body.execution.by_system && !(body.execution.by_system[facts.system]>0))return false
  const g=detail?.examples?.[0],sample=g?.sample
  if(detail!==undefined && (detail?.basis!=='saved_hit_zones' || detail.acceptance_effect!=='none' ||
      g?.system!==facts.system || g.rows!==facts.rows || g.amount!==body.execution.by_system?.[g.system] ||
      sample?.hit_index!==facts.sample_index || sample.explained!==true || !id(sample.event_id)))return false
  return Object.entries(facts.ranges).every(([k,pair])=>{
    if(!Array.isArray(pair) || pair.length!==2 || !pair.every(Number.isFinite) || pair[0]>pair[1])return false
    if(!detail)return true
    const r=g.ranges?.[k],v=sample.zones?.[k]
    return r?.rows===facts.rows && r.min===pair[0] && r.max===pair[1] && Number.isFinite(v) && v>=r.min && v<=r.max
  })
}

function sourceRead(ctx,actor,effects) {
  const target=ctx.scope.target
  return {tool:'gs_candidate',args:{action:'diagnostics',expected_revision:target.revision,
    ...(target.document==null?{}:{document:target.document}),request:{view:'evidence',topic:'sources',actor,effects}}}
}
export function projectEffectHint(ctx,row) {
  const {capture,scope,study,hello,name,args,result,out}=ctx
  if(!supportsMechanics(hello,capture?.pilots,study) || !scope?.target ||
     args.preview || result?.preview || result?.unchanged || result?.replayed ||
     scope.target.document!==(ctx.document??null))return
  const saved=name==='gs_calculate' || name==='gs_run' && args.action==='get'
  if(saved && (scope.run?.relation!=='current' || scope.run?.state!=='settled' ||
      out?.flow?.calculation!=='current' || out?.flow?.next?.startsWith('本次实算')))return
  const progress=name==='gs_candidate' && args.action==='progress'
  if(row?.reason==='observed_zone_range' && (progress || saved) && supportsMechanics(hello,capture.pilots,study,'candidate.progress') &&
      row.run_id===scope.run?.run_id && scope.run?.relation==='current' && hello.methods.includes('artifact.review') &&
      hello.features.includes('artifact.review.observations.v1') && !out?.core_review?.partial){
    const {system,rows,ranges,sample_index}=row.facts
    const damage=out?.core_review?.damage
    if(damage && (damage.system!==system || damage.rows!==rows ||
       Object.entries(ranges).some(([k,pair])=>!equal(pair,damage.ranges?.[k]))))return
    const request=damage?.read?.view==='damage_explanations' && id(damage.read.filters?.event_id)?
      {view:'damage_explanations',filters:{event_id:damage.read.filters.event_id},limit:1}:
      {resource:'calculated',pointer:'/result/hits/'+sample_index}
    return {kind:'sources',state:'check',facts:{system,rows,ranges,sample_index,reason:row.reason},
      summary:'按本次实算的体系区间对读一击。分别核实受益人、条件与已折入的数值，不能仅从区值判断来源。',
      read:{tool:'gs_review_result',args:{...(scope.target.document==null?{}:{document:scope.target.document}),
        run_id:row.run_id,request}}}
  }
  if(!saved && name!=='gs_candidate')return
  if(!saved && args.action==='arrange' && ctx.operation?.outcome==='committed'){
    const selected=projectSourceReceipt(ctx)
    if(selected)return {...selected,read:sourceRead(ctx,selected.facts.character,{mode:'parts'})}
  }
  const line=capture.sourceLine
  if(!line || !supportsMechanics(hello,capture.pilots,study,'candidate.preflight') ||
     !saved && args.action!=='preflight' || line.revision!==scope.target.revision ||
     line.input_sha256!==scope.target.input_sha256)return
  const {actor,source,locator,component:key,context,text,reason}=line
  const deep=!!key && !!text && !!context && !saved
  const read=sourceRead(ctx,actor,deep?{mode:'match',source,component:key}:{mode:'parts',source})
  const facts={character:actor,reason,source,locator,...(key?{component:key}:{})}
  const hint={kind:'sources',state:'check',read,facts,
    summary:'所选记录含可对读的条款。分别核实触发条件、受益人和作用范围。已折入面板或倍率的部分只计一次。'}
  if(deep || text && !saved){
    const full={...hint,facts:{...facts,text,...(context?{context}:{})}}
    if(Buffer.byteLength(JSON.stringify(full))<=1024)return full
    hint.read=sourceRead(ctx,actor,{mode:'parts',source})
  }
  if(Buffer.byteLength(JSON.stringify(hint))<=1024)return hint
}

export function projectSourceReceipt({name,args,result,scope}) {
  const target=scope?.target
  if(name!=='gs_candidate' || !obj(args) || !obj(result) || args.preview || !target || result.revision!==target.revision ||
    !result.input_sha256 || result.input_sha256!==target.input_sha256 || result.preview || result.unchanged)return
  if(args.action==='fill' && result.writes!==false && Array.isArray(result.talent_inputs?.items)){
    for(const entry of result.talent_inputs.items){
      const manual=entry?.manual
      if(!id(entry?.actor) || !record(entry.skill_id) || !slots.includes(entry.slot) ||
        !integer(entry.table_level,1,20) || manual?.assigned_by_table!==false || !Array.isArray(manual.samples))continue
      const sample=manual.samples.find(s=>id(s?.path) && s.path.startsWith('/') && Number.isFinite(s.value) &&
        Array.isArray(s.nearby_params) && !s.nearby_params.length && s.more===false)
      if(sample)return {kind:'sources',state:'check',
        summary:'本次手填值与所选技能等级的百分比参数没有近似项。请核对分量或折算依据。',
        facts:{character:entry.actor,slot:entry.slot,level:entry.table_level,skill_id:entry.skill_id,
          input:sample.path,entered:sample.value,assigned_by_table:false}}
    }
  }
  const rules=result?.selected_rules
  if(!['arrange','preflight'].includes(args.action) || rules?.scope!==(args.action==='arrange'?'added':'input') ||
    rules.acceptance_effect!=='none' || !Array.isArray(rules.actors))return
  const row=rules.actors.find(r=>id(r?.actor) && record(r.character_id) && record(r.depot) &&
    integer(r.rank,0,6) && version(r.version_line) && id(rules.snapshots?.[r.version_line]) &&
    Array.isArray(r.unlocked) && rules.actors.filter(a=>a.actor===r.actor).length===1)
  if(row)return {kind:'sources',state:'partial',
    summary:'命座选择只能确认可用范围。可按提供者核对原文，再查具体命中或到账。',
    facts:{character:row.actor,character_id:row.character_id,rank:row.rank,depot:row.depot,version_line:row.version_line}}
}
