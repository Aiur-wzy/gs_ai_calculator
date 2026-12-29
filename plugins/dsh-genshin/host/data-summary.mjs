// Read one entity from a query_context snapshot. Keep exact table values and
// text together. This view neither computes effective levels nor grants usage.
const size = value => Buffer.byteLength(JSON.stringify(value))
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
// DSH validates the live JS value before rendering it. JSON.stringify alone
// hides absent optional properties which would make the whole tool fail.
const defined = row => Object.fromEntries(Object.entries(row).filter(([,v])=>v!==undefined))
const child = (pointer,key) => pointer+'/'+String(key).replaceAll('~','~0').replaceAll('/','~1')
const valid = ok => { if(!ok) throw Error('context_summary_invalid：需要原始 context 回执。item 从 0 开始，page 从 1 开始。') }
const sourceKeys = ['name_source','desc_source','name_text_map_hash','source_refs','catalog_refs','icon','awaken_icon']

function snapshotOf(snapshot,line) {
  // Keep the line-specific identifiers even when the database also has a
  // different default line. Never relabel the default as the selected line.
  const keys = ['version_line','game_version','upstream_commit','upstream_track','upstream_version_status',
    'database_version','built_at','fingerprint','manual_content_fingerprint','entity_publication_fingerprint']
  return Object.fromEntries(Object.entries(snapshot).filter(([key])=>
    keys.includes(key) || keys.some(k=>key===k+':'+line)))
}

function referenceIssues(refs,values,level) {
  if(!Array.isArray(refs.items) || !Array.isArray(values.param_desc)) return refs
  const issues = []
  refs.items.forEach((r,i)=>{
    const row = defined({param_desc_index:i,status:r.status})
    if(r.text!==values.param_desc[i]) row.text = r.text
    if(r.level && (r.level.effective_level_status!=='not_requested' || r.level.table_level!==Number(level)))
      row.level = r.level
    if(r.unresolved_tokens?.length) row.unresolved_tokens = r.unresolved_tokens
    const exceptions = []
    for(const reference of r.references ?? []) {
      const {token,index,status,raw_value} = reference
      if(raw_value!==values.param_list?.[index]) exceptions.push(defined({token,index,status,raw_value}))
      else if(status!=='ready') exceptions.push(defined({token,index,status}))
    }
    if(exceptions.length) row.references = exceptions
    if(!['ready','no_parameter_references'].includes(r.status) || Object.keys(row).length>2) issues.push(row)
  })
  if(refs.status!=='ready' || issues.length)
    return defined({status:refs.status,reason:refs.reason,execution_authority:refs.execution_authority,items:issues})
}

// Conditional arithmetic only. Keep inferred counts out of source sections and
// never use a label, rendered percentage or inferred relationship to bind hits.
function replacementReview(sections){
  const matches=[]
  for(const row of sections){
    if(!/\/skills\/\d+$/.test(row.pointer)||row.desc_status!=='present'||typeof row.desc_template!=='string'||
        !/每段[^。！？\n]{0,40}最后(?:一次伤害|一击)[，,、\s]*(?:将|会)?(?:改为|替换为|转化为)/u.test(row.desc_template))continue
    const counts=[]
    for(const line of Array.isArray(row.param_desc)?row.param_desc:[]){
      if(typeof line!=='string')continue
      const m=/^第?[一二三四五六七八九十0-9]{1,3}段[^|/]{0,12}伤害\|\{param([1-9]\d{0,2}):F\dP\}(?:[*×]([1-9]\d?))?$/u.exec(line)
      if(m)counts.push({param:Number(m[1]),listed:Number(m[2]??1),remaining_if_last_replaced:Number(m[2]??1)-1})
    }
    matches.push({skill_pointer:row.pointer,examples:counts.slice(0,8),more:counts.length>8})
  }
  if(matches.length)return {basis:'conditional_last_hit',acceptance_effect:'none',
    check:'本页技能有逐段末击替换措辞。先查生效条件及原段数。若某行列出替换前的全部命中，普通部分留 N−1 次，转化部分 1 次，合计 N 次。已拆分的表项、额外命中另计。核对附着和触发时点。',
    samples:matches.slice(0,3),more:matches.length>3}
}

function project(raw,entry,index) {
  const pointer = '/items/'+index
  const {data,error,...item} = entry
  const sections = []
  const omitted = new Set(['/snapshot 的构建细节','/limits'])
  const add = (path,value) => sections.push(object(value) && !Object.hasOwn(value,'pointer')
    ? {pointer:path,...value} : {pointer:path,value})
  if(error!==undefined) add(pointer+'/error',error)
  if(!data) return {item,pointer,sections,omitted:[...omitted]}
  const base = pointer+'/data'
  const identity = data[item.entity_type]
  const commit = raw.snapshot['upstream_commit:'+raw.version_line] ?? raw.snapshot.upstream_commit
  const differentSource = source => source && (
    source.upstream_commit && source.upstream_commit!==commit ||
    source.version_line && source.version_line!==raw.version_line)
  if(identity?.name!==undefined) item.name = identity.name
  if(identity?.publication) {
    const {evidence,...publication} = identity.publication
    item.publication = publication
    if(evidence!==undefined) omitted.add('publication.evidence')
  }

  function compact(row) {
    const out = {...row}
    for(const key of sourceKeys) {
      if(!Object.hasOwn(out,key)) continue
      // A legacy text may come from another revision. It is not redundant
      // with the selected snapshot and must remain available in the summary.
      if(Array.isArray(out[key]) ? out[key].some(differentSource) : differentSource(out[key])) continue
      delete out[key]
      omitted.add(key)
    }
    if(out.version_line===raw.version_line) delete out.version_line
    if(out.character_id===item.id && item.entity_type==='character') delete out.character_id
    if(out.target_id===item.id && out.target_type===item.entity_type) {
      delete out.target_type
      delete out.target_id
    }
    return out
  }

  function parameters(row,out) {
    const levels = Object.entries(row.params)
    out.params = Object.fromEntries(levels.map(([level,values])=>{
      const {parameter_references:refs,...valuesAtLevel} = values
      if(refs) {
        // The normal references repeat the exact param_desc text, plus a
        // rounded display that must never replace the coefficient. Preserve
        // unresolved references, missing fields and exceptional level state.
        const issues = referenceIssues(refs,values,level)
        if(issues) valuesAtLevel.parameter_references = issues
        omitted.add('parameter_references 的重复描述与格式化显示')
      }
      return [level,valuesAtLevel]
    }))
    const entries = Object.values(out.params)
    for(const key of ['param_desc','parameter_references']) {
      const first = entries[0]?.[key]
      if(key==='parameter_references' && !Array.isArray(out.param_desc)) continue
      if(first===undefined || !entries.every(v=>JSON.stringify(v[key])===JSON.stringify(first))) continue
      out[key] = first
      for(const values of entries) delete values[key]
    }
  }

  function skill(row) {
    const out = compact(row)
    if(object(row.params)) parameters(row,out)
    if(Array.isArray(row.description_variants)) {
      out.description_variants = row.description_variants.map(v=>{
        const variant = compact(v)
        if(v.desc_template===row.desc_template && v.desc_status===row.desc_status) {
          delete variant.desc_template
          variant.same_description = true
        }
        return variant
      })
    }
    if(typeof row.content==='string' && ['inherent_skill','sub_skill'].includes(row.info_type)) {
      // The database also emits a presentation block with rounded Lv rows.
      // Strip only the generated form. Keep unlock conditions, distinct
      // text and unverified legacy content. Never parse its rounded numbers.
      const kind = row.info_type==='inherent_skill' ? '固有天赋' : '附属技能'
      const group = row.proud_skill_group_id==null ? '' : '（参数组 '+row.proud_skill_group_id+'）'
      const header = '['+identity?.name+'] '+kind+'「'+row.name+'」'+group
      const lines = row.content.split('\n')
      if(lines[0]===header && ['present','source_empty'].includes(row.desc_status)) {
        const rest = lines.slice(1).filter(line=>line!=='描述：'+row.desc_template &&
          !/^  Lv[0-9]+: [-+0-9., eE]+$/u.test(line) &&
          !(line.startsWith('参数含义（按 paramN 引用参数序号）：') && out.param_desc?.length &&
            line==='参数含义（按 paramN 引用参数序号）：'+out.param_desc.filter(Boolean).join('；')))
        delete out.content
        if(rest.length) out.content_extra = rest.join('\n')
        omitted.add('extra_info.content 的标题、重复正文和舍入等级表')
      }
    }
    return out
  }

  if(data.selection) {
    // The exact original selector lives in item.request on every page.
    const {requested,...selection} = data.selection
    add(base+'/selection',selection)
  }
  for(const [key,value] of Object.entries(data)) {
    if(key==='selection') continue
    const path = child(base,key)
    if(key===item.entity_type) {
      const entity = compact(value)
      if(item.publication) delete entity.publication
      if(Array.isArray(entity.properties)) entity.properties = entity.properties.map(compact)
      add(path,entity)
    } else if(['skills','talents','extra_info'].includes(key) && value.length) {
      value.forEach((row,i)=>add(child(path,i),skill(row)))
    } else if(key==='effects' && value.length) {
      value.forEach((row,i)=>{
        const effect = {...row}
        if(row.effect) effect.effect = compact(row.effect)
        if(row.refinements) effect.refinements = row.refinements.map(compact)
        add(child(path,i),effect)
      })
    } else if(key==='depot_navigation' && Array.isArray(value?.depots)) {
      const {depots,...navigation} = value
      add(path,{...navigation,depot_count:depots.length})
      depots.forEach((depot,i)=>{
        const group = {...depot}
        if(Array.isArray(depot.references)) group.references = depot.references.map(ref=>{
          if(!Array.isArray(ref.raw_sources) || ref.raw_sources.some(differentSource)) return ref
          const {raw_sources,...other} = ref
          omitted.add('depot_navigation.depots[].references[].raw_sources')
          return {...other,raw_source_count:raw_sources.length}
        })
        add(child(path+'/depots',i),group)
      })
    } else if(key==='piece_refs' && value.length) {
      const columns = ['artifact_id','equip_type','rarity','codex_id']
      const regular = value.every(ref=>object(ref) && Object.keys(ref).length===columns.length &&
        columns.every(k=>Object.hasOwn(ref,k)))
      add(path,regular ? {columns,rows:value.map(ref=>columns.map(k=>ref[k]))} : value)
    } else add(path,value)
  }
  return {item,pointer,sections,omitted:[...omitted]}
}

// Normal pages stop at a skill or effect boundary. For unusually large
// entries first separate the levels. Only a remaining oversized single
// section is serialized into lossless, Unicode-safe fragments.
function* split(row,budget) {
  if(size(row)<=budget) { yield row; return }
  if(object(row.params) && Object.keys(row.params).length) {
    const {params,...head} = row
    yield* split({...head,levels_on_separate_rows:Object.keys(params)},budget)
    for(const [level,values] of Object.entries(params))
      yield* split({pointer:child(row.pointer+'/params',level),table_level:level,...values},budget)
    return
  }
  let part = 1, text = '', used = 0
  const limit = budget-size({pointer:row.pointer,part:999999999,json_fragment:'',last_part:false})
  valid(limit>8)
  for(const ch of JSON.stringify(row)) {
    const n = size(ch)-2
    if(used+n>limit) {
      yield {pointer:row.pointer,part:part++,json_fragment:text,last_part:false}
      text = ''
      used = 0
    }
    text+=ch
    used+=n
  }
  yield {pointer:row.pointer,part,json_fragment:text,last_part:true}
}

// Point into complete rows already on this page. Param slots and paragraphs
// are not evidence of how many effects a rule has, or when it applies.
function ruleSources(page, maxBytes) {
  const rows=[]
  function include(pointer,kind,row,selection={}) {
    if(!object(row)||typeof row.desc_template!=='string'||!row.desc_template.trim()||
       row.desc_status && row.desc_status!=='present' || row.version_line && row.version_line!==page.version_line)return
    const record=row.affix_id ?? row.id
    rows.push(defined({pointer,kind,record,...selection,
      parameters:object(row.params)?Object.keys(row.params):undefined,
      fields:['param_list','param_desc','add_props','buff_zone','effect_type'].filter(k=>
        Array.isArray(row[k]) ? row[k].length : !!row[k])}))
  }
  for(const row of page.sections){
    if(row.json_fragment!==undefined||row.levels_on_separate_rows)continue
    const path=row.pointer
    const section=/\/data\/(skills|talents|extra_info|effects)\/\d+$/.exec(path)?.[1]
    if(section==='skills')include(path,'skill',row,{slot:row.slot})
    if(section==='talents')include(path,'constellation',row,{rank:row.level})
    if(section==='extra_info' && ['inherent_skill','sub_skill'].includes(row.info_type))
      include(path,row.info_type,row,{source_id:row.source_id})
    if(section==='effects' && Array.isArray(row.refinements))
      row.refinements.forEach((r,i)=>include(child(path+'/refinements',i),'weapon',r,
        {slot:row.source_index,group:row.affix_group_id,rank:r?.refinement}))
    if(section==='effects' && row.effect)
      include(path+'/effect','artifact_set',row.effect,{pieces:row.required_count})
  }
  if(!rows.length)return
  const out={scope:'page_only',total:rows.length,items:[],
    reading:'按 pointer 对读原文与参数。一个来源可同时改变资格、属性、状态、额外伤害或回能。逐项核实触发条件、受益者、取值与时段，保留共用前提。已含在面板或倍率的部分只计一次。这里只是资料。'}
  const left=Math.min(4096,maxBytes-size(page)-size('rule_sources')-2)
  let remaining=left-size(out)
  for(const row of rows){
    if(!row.fields.length)delete row.fields
    remaining-=size(row)+(out.items.length?1:0)
    if(remaining<0)break
    out.items.push(row)
  }
  if(out.items.length && size({...page,rule_sources:out})<=maxBytes)page.rule_sources=out
}

// Only the visible, unsplit rows of this exact page can receive a local
// pointer. The compact summary normally omits desc_source, so check it
// against the raw snapshot here, before discarding the private association.
const pageReadings=new WeakMap()
const tables={skills:'AvatarSkillExcelConfigData',talents:'AvatarTalentExcelConfigData',extra_info:'ProudSkillExcelConfigData'}
const addition=/还会|此外|额外|改为|另[外有]|进一步/u
function clauseCue(line,start=0) {
  // A bare count such as the length of a normal attack string is common.
  // Look for a percentage on the same line before promoting a cap alone.
  const tail=line.slice(start)
  return addition.test(tail) || tail.includes('至多') && /[%％]|\{param\d+:(?:F[0-6])?P\}/u.test(line)
}
function prepareReading(raw,result,index,maxBytes) {
  const {item,sections,version_line:line}=result
  const data=raw.items[index].data
  const commit=raw.snapshot['upstream_commit:'+line]??raw.snapshot.upstream_commit
  if(!['beta','release'].includes(line) || !commit || item.status!=='ok' || item.entity_type!=='character' ||
     data.character?.id!==item.id || data.character.version_line!==line ||
     (data.data_version?.upstream_commit??commit)!==commit || (data.data_version?.version_line??line)!==line)return
  let best
  for(const [i,visible] of sections.entries()){
    const origin=/^\/items\/(\d+)\/data\/(skills|talents|extra_info)\/(\d+)$/u.exec(visible.pointer)
    const text=visible.desc_template
    if(!origin || Number(origin[1])!==index || typeof text!=='string' || !text.trim() || text.length>4096 ||
       visible.desc_status!=='present' || visible.levels_on_separate_rows || visible.json_fragment!==undefined)continue
    const section=origin[2],row=data[section]?.[Number(origin[3])],src=row?.desc_source
    const passive=section==='extra_info'
    if(!row || row.desc_template!==text || row.version_line!==line || src?.upstream_commit!==commit ||
       src.table!==tables[section] || (src.version_line??line)!==line || !Number.isSafeInteger(src.record_id) || src.record_id<1 ||
       (passive?row.info_type!=='inherent_skill' || row.target_id!==item.id || (row.target_type??'character')!=='character':
         row.character_id!==item.id || src.record_id!==row.id) ||
       data[section].filter(r=>r?.desc_source?.record_id===src.record_id).length!==1)continue
    const lines=text.split(/\r\n?|\n|\\n/u)
    const next=lines.findIndex((s,k)=>k>0 && !!lines[k-1].trim() && clauseCue(s))
    const sameLine=lines.findIndex(s=>{
      const split=s.search(/[。；，]/u)
      return split>=0 && clauseCue(s,split+1)
    })
    if(next<1 && sameLine<0)continue
    const score=(next>=1?0:2)+(passive?0:1)
    if(best && score>=best.score)continue
    const at=next>=1?'第'+next+'、'+(next+1)+'行':'第'+(sameLine+1)+'行'
    const base='本页 sections['+i+'] 原文'+at
    const cap=!addition.test(lines[next>=1?next:sameLine])
    const long=base+(cap?'提到「至多」。对读前提和受益者，核实上限适用于哪一项、按什么单位计算。这里只是资料。':
      '有并列或追加条款。对读前提、受益者和生效时段，核实哪些条件或层数共用。这里只是资料。')
    const short='对读 sections['+i+'] '+at+(cap?'的前提和上限。':'的前提和追加条件。')
    const remaining=Math.min(512,maxBytes-size(result))
    const prompt=[long,short].find(s=>size({next:s})<=remaining)
    if(prompt)best={score,prompt,i,text}
  }
  if(best)pageReadings.set(sections,best)
}
export function contextReading(page) {
  const entry=pageReadings.get(page?.sections)
  if(entry && page.sections[entry.i]?.desc_template===entry.text && !page.reply_page)return entry.prompt
}

/** One zero-based item per answer. Continue with next on the same snapshot. */
export function summarizeContext(raw,options={}) {
  valid(object(raw) && object(raw.snapshot) && Array.isArray(raw.items) && object(options))
  const {item=0,page=1,maxBytes=23*1024} = options
  valid(Number.isSafeInteger(item) && item>=0 && item<raw.items.length &&
    Number.isSafeInteger(page) && page>=1 && Number.isSafeInteger(maxBytes) && maxBytes>=4096)
  const entities = raw.items.map((entry,i)=>{
    valid(object(entry) && ['character','weapon','artifact_set'].includes(entry.entity_type) &&
      (entry.status==='ok' && object(entry.data) || entry.status==='error' && object(entry.error)))
    return defined({item:i,entity_type:entry.entity_type,id:entry.id,name:entry.data?.[entry.entity_type]?.name,status:entry.status})
  })
  const {sections,...projection} = project(raw,raw.items[item],item)
  const header = {
    ...(raw.version_line===undefined?{}:{version_line:raw.version_line}),snapshot:snapshotOf(raw.snapshot,raw.version_line),entities,...projection,
    reading:'pointer 指向同次 context 原始回执。selection.not_requested 是未选，missing 是请求后缺失。请读完本实体各页并核对 publication。'
      +(projection.item.entity_type==='character' ?
        'params 的键是表等级，未推算有效等级。共用 param_desc 和引用异常列在上层。paramN 取 param_list[N-1] 原值，格式与乘数按原句，勿按描述行号取值或自行换算。' : ''),
  }
  // Attach contextual hints after pagination: no change to existing page
  // boundaries and no truncation of raw skill data for the sake of advice.
  const reserve = size({...header,sections:[],page:999999999,pages:999999999,next:{item:999,page:999999999}})
  const budget = Math.min(maxBytes,24*1024)-reserve
  valid(budget>512)
  const pages = [[]]
  let used = 0
  for(const section of sections) {
    for(const row of split(section,budget)) {
      const bytes = size(row)
      if(used && used+1+bytes>budget) { pages.push([]); used=0 }
      pages.at(-1).push(row)
      used+=bytes+(used?1:0)
    }
  }
  valid(page<=pages.length)
  const next = page<pages.length ? {item,page:page+1} : item+1<entities.length ? {item:item+1,page:1} : null
  const result = {...header,page,pages:pages.length,sections:pages[page-1],next}
  valid(size(result)<=maxBytes)
  if(projection.item.entity_type==='character'){
    const hint=replacementReview(result.sections)
    if(hint && size({...result,hit_review:hint})<=Math.min(maxBytes,24*1024))result.hit_review=hint
  }
  ruleSources(result,Math.min(maxBytes,24*1024))
  if(options.mechanics===true)try {
    prepareReading(raw,result,item,Math.min(maxBytes,24*1024))
  } catch { /* An unverified row still belongs to the original page. */ }
  return result
}
