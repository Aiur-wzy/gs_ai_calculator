// Read-only projections of a single acknowledged worker response. Do not
// synthesize benefit IDs, modify a reaction template or grant qualifications.
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const literal = x => typeof x === 'string' && x.length > 0 && x.length <= 96 && x.trim() === x
const projection = (args, keys) => object(args.request) &&
  Object.keys(args).every(k => k === 'view' || k === 'request') &&
  Object.keys(args.request).every(k => keys.includes(k))

export async function selectRegistry(args, invoke) {
  const r = args.request
  if (object(r) && Object.keys(r).some(k=>!['zone','zones','label'].includes(k)))
    throw Error('registry 查登记的乘区，省略 request 查完整表，或传 zone、zones、label。反应资料请用 reaction_profiles 的 request.reaction_type。')
  if (!r || (!Object.hasOwn(r,'zones') && !Object.hasOwn(r,'label')))
    return invoke('data.query', args)
  if (!projection(args,['zones','label']) || (Object.hasOwn(r,'label') && !literal(r.label)) ||
      (Object.hasOwn(r,'zones') && (!Array.isArray(r.zones) || !r.zones.length || r.zones.length > 64 ||
        !r.zones.every(literal) || new Set(r.zones).size !== r.zones.length)))
    throw Error('registry 省略 request 查完整表。可选 zones 为不重复的乘区名称数组，label 为中文标签片段。不要同时传 zone 和 zones。')
  const source = await invoke('data.query', {view:'registry'})
  if (!Array.isArray(source?.zones) || !Array.isArray(source.benefit_types) ||
      !source.benefit_types.every(row => typeof row?.label === 'string' && source.zones.includes(row.zone)))
    throw Error('返回的收益表不完整，请用 registry 原始查询核实。')
  if (r.zones?.some(zone => !source.zones.includes(zone)))
    throw Error('请按完整名称选取乘区。可选值有 '+source.zones.join('、')+'。')
  const rows = source.benefit_types.filter(row => (!r.zones || r.zones.includes(row.zone)) &&
    (!r.label || row.label.includes(r.label)))
  return {...source, benefit_types:rows, selection:{...r, matches:rows.length, total:source.benefit_types.length}}
}

// A common line in a read query is unambiguous only when every subject agrees.
// Never rewrite a user decision request, a scope or any entity identity.
export function publicationArgs(args) {
  const request=args.request
  if (!object(request)||!Array.isArray(request.entities)||!request.entities.length||
      !['answer','calculation'].includes(request.purpose))
    throw Error('请传 request={scope:"本次任务唯一名称",purpose:"calculation",entities:[{type:"character",id:角色编号,version_line:"release"}]}。答复后用完全相同的 request 查询 publication。')
  if (!Object.hasOwn(request,'version_line')) return args
  const {version_line,entities,...rest}=request
  if (args.view!=='publication'||!['release','beta'].includes(version_line)||
      entities.some(e=>!object(e)||(Object.hasOwn(e,'version_line')&&e.version_line!==version_line)))
    throw Error('请将 version_line 放到每个 entities 条目内，删除 request 下共用的 version_line。此次没有提交确认请求。')
  return {...args,request:{...rest,entities:entities.map(e=>({...e,version_line}))}}
}

export async function selectReaction(args, invoke) {
  const r = args.request
  if (!r || !Object.hasOwn(r,'reaction_type')) return invoke('data.query', args)
  if (!projection(args,['reaction_type']) || !literal(r.reaction_type))
    throw Error('reaction_profiles 省略 request 查全部，或仅填 request.reaction_type 指定反应。')
  const source = await invoke('data.query', {view:'reaction_profiles'})
  const family = r.reaction_type
  const fields = ['types','profiles','required_capability_tags','model_templates']
  if (!object(source?.profiles) || !Object.hasOwn(source.profiles, family))
    throw Error('当前引擎未返回该反应。请省略 request 核对 profiles。')
  const result = {...source, selected_family:family, available_families:Object.keys(source.profiles)}
  for (const key of fields) {
    if (!object(source[key]) || !Object.hasOwn(source[key], family))
      throw Error('当前组件缺少对应反应的完整配置，请省略 request 查原表。')
    result[key] = {[family]:source[key][family]}
  }
  return result
}
