// A batch reads one immutable output. The same worker caches the checked
// calculation for adjacent pages. Do not duplicate validation or calculate.
// A different run, changed file or lost worker must never produce a mixed set.
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8')
const invalid = () => new Error('review_batch_invalid：批量只传 request.requests，内容为 1 到 16 个单页请求。')
const MAX_QUERY = 32 * 1024
const MAX_REPLY = 96 * 1024

export async function reviewPages({run_id, request, document}, invoke) {
  if (!request || !Object.hasOwn(request, 'requests')) {
    return invoke('artifact.review', {run_id, ...(request === undefined ? {} : {request})})
  }
  const queries = request.requests
  if (Object.keys(request).length !== 1 || !Array.isArray(queries) ||
      queries.length < 1 || queries.length > 16 || bytes(queries) > MAX_QUERY ||
      queries.some(q => !q || typeof q !== 'object' || Array.isArray(q) || Object.hasOwn(q,'requests'))) {
    throw invalid()
  }
  const pages = []
  let digest, remaining = MAX_REPLY
  // Identical requests in one batch may repeat. Keep order, avoid extra IPC.
  const seen = new Map()
  for (const [index, query] of queries.entries()) {
    const key = JSON.stringify(query)
    if (seen.has(key)) {
      pages.push({page_index:index, same_as:seen.get(key)})
      continue
    }
    let result
    try {
      result = await invoke('artifact.review', {run_id, request:query})
    } catch (error) {
      throw Object.assign(new Error('第 ' + (index + 1) + ' 项读取失败。' + error.message,
        {cause:error}), {code:error.code})
    }
    const sha = result?.artifact_sha256
    if (typeof sha !== 'string' || !/^[a-f0-9]{64}$/.test(sha) ||
        (digest && digest !== sha) || (result.run_id !== undefined && result.run_id !== run_id)) {
      throw new Error('review_batch_changed：无法确认这些页面来自同一份计算包。请核对运行编号，或逐项查看。')
    }
    digest = sha
    // Batches keep the original per-page budget and pagination. The optional
    // sample is available when reading a single summary or hits page.
    if(Object.hasOwn(result,'effect_evidence')){
      const {effect_evidence,...original}=result
      result=original
    }
    const size = bytes(result)
    if (size > remaining) {
      // The retained run is already an immutable, owner-checked reference.
      // Repeat only this projection using the same document and verify its SHA.
      pages.push({page_index:index, read:{run_id,...(document===undefined?{}:{document}),request:query}, bytes:size})
    } else {
      remaining -= size
      pages.push({page_index:index, review:result})
    }
    seen.set(key,index)
  }
  return {run_id, artifact_sha256:digest, historical_projection:true, pages,
    usage:'仅对应这次保存的计算。same_as 指向同批的 page_index。遇到 read，在原对话和同名文档中单查该项，核对计算包摘要。'}
}
