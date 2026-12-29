// Hints are scoped to an operation. They may not launch a worker, change a
// query's target, or promote untrusted arguments into the system prompt.
const current=new Set(['icd_groups','buff_groups','application_review','hit_groups'])
const latest=new Set(['mechanic_review','revision_review'])
const reportViews=new Set(['summary','hits','actions','buff_states','damage_explanations'])
const readHint='只查看同一运行已保存的记录。增益或附着声明只说明输入，不能证明当时触发。'
const inputCodes=new Set(['invalid_review_input','invalid_diagnostic_query','invalid_request','invalid_reaction_window'])

function dataHint({view,request,q},details) {
  if(view==='search' && (request!==undefined||!q))return 'search 只传 view 和顶层 q，检索词不用 request 包裹。'
  if(['energy_origins','attack_origins','counter_origins'].includes(view) &&
     (details?.required || details?.maximum || !Number.isInteger(request?.constellation)))
    return 'request 内并列传数据库整数 character_id 和实际命座 constellation（0 至 6）。按 next_request 续读，分页用 offset 和 limit（1 至 8）。'
  if(view==='character_input' && !Number.isInteger(request?.db_character_id))
    return 'character_input 用 request.db_character_id 指定角色的数据库整数编号。'
  if(view==='character_appendices' && (!Number.isInteger(request?.character_id)||!request?.version_line))
    return '角色附录在 request 内传整数 character_id 和 version_line。按返回的 next_request 续读。'
  if(view==='reaction_profiles' && request && Object.keys(request).some(k=>k!=='reaction_type'))
    return 'reaction_profiles 省略 request 查全部，筛选时只传 request.reaction_type。'
}

export function recoveryHint(error,name,args,hello,allows) {
  if(name==='gs_query_data')return error?.code==='invalid_request'?dataHint(args,error.details):undefined
  const review=name==='gs_review_result'
  if(!review && !(name==='gs_candidate' && args.action==='diagnostics'))return
  const q=args.request
  if(!q || Object.hasOwn(q,'requests'))return
  const view=q.view
  const missingRun=!review && error?.code==='matching_run_required'
  const wrongRoot=review && error?.code==='agent_tool_input' && q.resource==='report' &&
    typeof q.pointer==='string' && /^\/(result|plan)(\/|$)/.test(q.pointer)
  if(!missingRun && !wrongRoot && !inputCodes.has(error?.code))return
  const run=review?args.run_id:q.run_id
  if(Object.hasOwn(q,'document') && q.document!==args.document ||
      review && Object.hasOwn(q,'run_id') && run!==q.run_id)
    return '请先核对原文档和运行，不能从不同位置的编号推断目标。document 放在顶层，报告用顶层 run_id，诊断用 request.run_id。'
  if(Object.hasOwn(q,'expected_revision'))
    return '请先核对目标修订。诊断的 expected_revision 放在顶层，报告按原文档和运行编号查阅。'
  // Match the worker's printable identifiers. Only an ASCII space is a
  // printable separator. Count code points, not UTF-16 code units.
  if(review && run===undefined || run!==undefined && (typeof run!=='string'||!run.length||
      run.length>512||[...run].length>256||/[\p{C}\p{Z}]/u.test(run.replaceAll(' ',''))))
    return '请先核对这份文档原有的运行编号。尚未读取指定运行。'
  if(!review && error.code==='invalid_request' &&
      Object.keys(args).some(k=>!['action','document','expected_revision','request'].includes(k)))
    return 'diagnostics 顶层只传 action、request 和可选的 document、expected_revision。运行编号放在 request.run_id。'
  const supported=key=>hello?.methods?.includes('candidate.inspect') &&
    hello?.features?.includes('candidate.inspect.'+key+'.v1')
  const canRead=hello?.methods?.includes('artifact.review') && allows({action:'summary'})
  const raw=canRead && hello?.features?.includes('artifact.review.observations.v1')
  if(wrongRoot)return raw?'pointer 相对所选资源。保留原文档和运行，/result 和 /plan 位于 resource="calculated" 下。':undefined
  if(Object.hasOwn(q,'resource')){
    if(raw && (!review || view))return '视图和原始资源分开查询。同一文档用 gs_review_result，原 run_id 放顶层。request 选 view，或用 resource 配合 pointer、offset、limit。'
    return
  }
  if(canRead && (review?view==='hits':reportViews.has(view)))
    return '报告视图用 gs_review_result，保留同一文档，run_id 放在顶层。request 内指定 view，可加 offset 和 limit（1 至 200）。'+
      '筛选放入 request.filters，时间含 start、不含 end。action_id 是动作编号，event_id 是事件编号。'
  if(missingRun && !latest.has(view))return
  if(current.has(view) && run)
    return '该诊断只看当前稿，不能指定历史运行。'+readHint+
      (raw?' 保留原 document 和 run_id，用 gs_review_result 的 request={"resource":"calculated","pointer":"/plan"} 核对原输入。':'')
  if(current.has(view) && supported(view) && allows(args)){
    if(view==='application_review' && Object.keys(q).length>1)return '当前稿的附着声明只传 request.view，不分页。'
    if(Object.hasOwn(q,'limit') && (!Number.isInteger(q.limit)||q.limit<1||q.limit>64))
      return '当前稿分组的 request.limit 为 1 至 64 的整数，按 next_offset 续读。'
  }
  if(latest.has(view) && (review || missingRun))
    return '这项诊断要求当前稿的最新实算，不能用其他稿的结果替代。'+
      (review && supported(view) && allows({action:'diagnostics',request:{view,run_id:run}})?
        '确认匹配后才用 gs_candidate 的 diagnostics，在 request 内传原 view 和 run_id。':'')+
      (canRead && run?'复查原记录时，保留原文档和顶层 run_id，用 gs_review_result 省略 request 查看汇总。':'')
  if(view==='elemental')
    return '没有 elemental 视图。查反应时点与查附着流水是两种操作。'+
      (supported('reaction_window')&&allows({action:'diagnostics',request:{view:'reaction_window'}})?
        '反应时点用 gs_candidate 的 diagnostics，在 request 内传 view="reaction_window" 和原 run_id。':'')+
      (raw?'同一运行用 gs_review_result 读 calculated。附着样本的 trace_index 对应 /result/elemental/trace，反应窗口的下标对应 /result/mechanics_trace，不能混用。':'')
  if(!['reaction_window','hit_matches','buff_coverage','energy_hit_timing'].includes(view))return
  const request={view,...(run?{run_id:run}:{})}
  const input={action:'diagnostics',request,...(args.document===undefined?{}:{document:args.document})}
  if(!review && args.expected_revision!==undefined)input.expected_revision=args.expected_revision
  if(!supported(view)||!allows(input))
    return '尚未确认当前组件和权限支持该诊断。'+readHint
  if(view==='energy_hit_timing')
    return '用 gs_candidate 的 diagnostics，保留原文档和运行。在 request 内并列传 view="energy_hit_timing"、run_id、关联动作角色 action_owner、触发角色 trigger_character 和 event_type（energy_direct 或 energy_spawn）。limit 最多 32。'
  if(!review && Object.keys(q).every(k=>k==='view'||k==='run_id'))
    return '本次已使用最小查询。请核对该运行的失败位置和执行范围，缺少流水时保留未核实状态。'
  const base='保留同一文档。以下只读请求用于定位，未沿用原筛选，不代表筛选结果。gs_candidate '+JSON.stringify(input)+'。'
  if(view==='hit_matches'||view==='buff_coverage')return base+'筛选直接放在 request，limit 最多 64，时间含两端。报告 hits 过滤不含终点。'+
    (view==='buff_coverage'?'只统计手工增益，owner 是提供者，character 是伤害归属。':'未匹配时仍需核对面板、内含倍率和其他来源。')
  return base+'先查实际反应时点。机会不代表回能到账。'+
    (allows({...input,request:{...request,reaction_types:['example'],cooldown:1}})?
      '需要筛选时按 observed 提供 reaction_types 数组和有依据的正 cooldown 秒数。limit 最多 40，不传 start、end。':'本模式只查实录。')
}

export function operationFailure(effect,error,preview,operation) {
  if(preview)return '预览未完成，未提交本次改动。'
  if(effect==='edit' && (operation?operation.outcome==='rejected':error?.details?.writes===false))
    return '本次修改未写入，保留原稿。'
  if(effect==='edit')return '本次修改已发出，写入结果待查。先读取同一文档的修订和改动位置，避免重复写入。'
  if(effect==='run')return '本次运行操作未取得确认。先用 gs_run 核对该文档的运行状态。'
  if(effect==='handoff')return '用户操作尚无完整回执。先核对已有审核、操作票据或保存记录，避免重复提交。'
  return '本次未取得请求的记录。此前保存、提交和未决操作的状态不变。'
}

const spareKeys={gs_candidate:'selected_rules',gs_review_result:'effect_evidence',gs_query_data:'rule_sources'}

// Optional evidence comes last, after the historical reply, task hint and
// draft check. A new field must never cause a once complete page to fold.
export function splitEvidence(name,args,value) {
  if(name==='gs_candidate' && value?.damage_entry && ['fill','author','edit','import','assist','patch'].includes(args.action)){
    const {damage_entry:extra,...base}=value
    return {base,key:'damage_entry',extra}
  }
  const key=spareKeys[name]
  if(!key || !value || !Object.hasOwn(value,key))return {base:value}
  if(name==='gs_candidate' && !['arrange','preflight'].includes(args.action) ||
     name==='gs_query_data' && !['context_summary','qualification'].includes(args.view))return {base:value}
  const {[key]:extra,...base}=value
  return {base,key,extra}
}

export function withEvidence(reply,info) {
  if(!info.key)return reply
  const full={...reply,[info.key]:info.extra}
  return Buffer.byteLength(JSON.stringify(full))<=32768?full:reply
}
