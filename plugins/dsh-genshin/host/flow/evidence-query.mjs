// The negotiated reader is independent of the optional flow controller.
// Never route an unknown topic through the generic diagnostics fallback.
const topics=['actions','damage','energy']
const fields=['view','topic','run_id','actor','offset','limit']
const identifier=value=>typeof value==='string' && value.length>0 && value.length<=512 &&
  Array.from(value).length<=256 && !/[\p{C}\p{Zl}\p{Zp}\t\r\n]|(?! )\p{Zs}/u.test(value)
const count=value=>Number.isSafeInteger(value) && value>=0

export function supportsEvidence(hello,topic) {
  return topics.includes(topic) && Array.isArray(hello?.methods) && hello.methods.includes('candidate.inspect') &&
    Array.isArray(hello.features) && hello.features.includes('candidate.inspect.evidence.v1') &&
    hello.features.includes('candidate.inspect.evidence.'+topic+'.v1')
}

export function validEvidenceQuery(q,revision) {
  if(!q || typeof q!=='object' || Array.isArray(q) || q.view!=='evidence' ||
      !topics.includes(q.topic) || (revision!==undefined && !count(revision)))return false
  for(const [k,v] of Object.entries(q)){
    if(!fields.includes(k) && !(k==='action_id' && q.topic==='actions') &&
        !(k==='hit_index' && q.topic==='damage' && identifier(q.run_id)))return false
    if(['run_id','actor','action_id'].includes(k) && !identifier(v))return false
    if(['offset','hit_index','limit'].includes(k) && !count(v))return false
    if(k==='limit' && (v<1 || v>8))return false
  }
  return !q.offset || count(revision)
}

export function evidenceGuide(hello,topic) {
  const visible=topics.filter(key=>supportsEvidence(hello,key))
  if(!visible.length)return
  const preferred=topic==='energy'?'energy':topic==='reactions'?'damage':'actions'
  const selected=visible.includes(preferred)?preferred:visible[0]
  const usage={actions:'按动作反查伤害绑定，可用 action_id 筛选。无直接绑定的动作也可能只负责位移或后台效果。',
    damage:'查伤害路线。指定本版运行后可用 hit_index 定位一行，按实际条件判断能否推广。',
    energy:'核对声明和实际到账。缺少来源不能证明能量可靠。'}
  return {topics:Object.fromEntries(visible.map(k=>[k,usage[k]])),
    example:{action:'diagnostics',request:{view:'evidence',topic:selected,limit:4}},
    scope:'沿用当前 document，默认稿省略。省略 run_id 只读本版输入，实算用本版已核实的运行编号。可按 actor 筛选。继续按 next_offset 翻页时同时给顶层 expected_revision 和原筛选条件。未核实的范围保留未知。'}
}
