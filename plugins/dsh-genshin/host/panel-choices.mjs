import {randomUUID} from 'node:crypto'
import {panelHint} from './panel-hints.mjs'

// Keep an explicit reference to the input request only. Never trust a panel
// supplied from the model as the result of a catalog lookup. The worker
// recomputes the selected reference in its own active database on use.
export function panelChoices({capacity=32, ttl=30*60_000, now=Date.now}={}) {
  const cache=new WeakMap()
  function offer(agent,request,result,hello,operation=result) {
    const fingerprint=operation?.data?.request_fingerprint
    const selection=result?.panel_selection_fingerprint
    if(!agent || !request || operation?.code!==0 || !operation.data?.reference_panel ||
        !/^[0-9a-f]{64}$/.test(fingerprint??'') || !/^[0-9a-f]{64}$/.test(selection??'')) return result
    const raw=JSON.stringify(request)
    if(Buffer.byteLength(raw)>96*1024)return result
    const rows=cache.get(agent)??new Map()
    while(rows.size>=capacity)rows.delete(rows.keys().next().value)
    const id=randomUUID()
    rows.set(id,{raw,fingerprint,selection,build:hello.worker_build_id,expires:now()+ttl})
    cache.set(agent,rows)
    const replace=hello.features?.includes('candidate.fill.panel_reselect.v1')
    return {...result,panel_reference_id:id,selection:panelHint(request,operation.data,replace)}
  }
  function assist(agent,request,result,hello) {
    const operation=result?.operation
    if(!hello?.features?.includes('candidate.fill.panel_reference.v1') || result?.writes!==false ||
       operation?.code!==0 || !operation.data?.reference_panel ||
       operation.data.database_source?.version_line!=='release')return result
    if(!result.panel_selection_fingerprint)return {...result,
      selection:'本回执仅供比较。如需选用，请将 request.arguments.request 原样传入 gs_query_data 的 request，指定 view="panel"，核对新回执中的 panel_reference_id。'}
    return offer(agent,request,result,hello,operation)
  }
  function expand(agent,params,hello) {
    const items=params.request?.characters
    if(!Array.isArray(items))return params
    const characters=items.map(item=>{
      if(item&&Object.hasOwn(item,'expected_panel')){
        if(!hello.features?.includes('candidate.fill.panel_reselect.v1'))
          throw Error('当前组件不支持整套换配。可用 patch 一次核对和修改面板、来源和排轴充能。')
        if(typeof item.expected_panel!=='string'||!/^[0-9a-f]{64}$/.test(item.expected_panel))
          throw Error('请用 progress.panel_review.characters 中该角色的 expected_panel 原值核对旧面板。')
      }
      if(!item || !Object.hasOwn(item,'panel_reference_id'))return item
      if (Object.hasOwn(item,'stats') || Object.hasOwn(item,'panel_reference')) throw Error('panel_reference_id 与 stats、panel_reference 只能选一种。')
      const {panel_reference_id:id,...rest}=item
      const row=cache.get(agent)?.get(id)
      if(!row || row.build!==hello.worker_build_id || row.expires<=now())throw Error('panel_reference_unavailable：请用本会话重新查询 panel，核对角色和配装后选择新回执。没有写入。')
      return {...rest,panel_reference:{request:JSON.parse(row.raw),request_fingerprint:row.fingerprint,panel_selection_fingerprint:row.selection}}
    })
    return {...params,request:{...params.request,characters}}
  }
  return {offer,assist,expand}
}
