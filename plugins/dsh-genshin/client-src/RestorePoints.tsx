import React,{useEffect,useState} from 'react'

type Point={revision:number,created:number,sha:string,label?:string,history_version?:number,bytes?:number}
type Info={revision:number,parts:string[],details:string[],bytes:number,from?:Info,changes?:{examples:{path:string,before:string,after:string}[],more:boolean}}
const ref=(p:Point)=>({revision:p.revision,sha:p.sha,label:p.label||''})
const title=(p:Point)=>'修订 '+p.revision+(p.label?' · '+p.label:'')
const part:Record<string,string>={board:'白板',plan:'计算方案',template:'手工模板',equipment:'配装',page:'打开的页面',initial:'原配装'}
const pageSize=6

export function RestorePoints({rows,send,preview,close}:{rows:Point[],send:(action:string,value?:unknown)=>void,preview:Info|null,close:()=>void}){
  const [page,setPage]=useState(0),[compare,setCompare]=useState<number|null>(null)
  const [edit,setEdit]=useState<number|null>(null),[label,setLabel]=useState('')
  const previewRef=React.useRef<HTMLElement>(null)
  useEffect(()=>{if(preview)previewRef.current?.scrollIntoView({block:'nearest'})},[preview])
  const first=rows.find(p=>p.revision===compare)
  const advanced=rows[0]?.history_version===1
  const pages=Math.ceil(rows.length/pageSize)
  useEffect(()=>{setPage(p=>Math.min(p,Math.max(0,pages-1)));setEdit(null)},[rows,pages])
  return <section className="gs-history gs-points" aria-label="恢复输入">
    <div><strong>本工作区的恢复点</strong> <button onClick={close}>收起</button></div>
    <p>{advanced?'最近十份输入自动保留。给恢复点命名后会一直保留，直到手动删除。':'此引擎可恢复最近十份输入。更新引擎后可以命名、比较和删除恢复点。'} 恢复后请另存并重新计算。</p>
    {!rows.length&&'暂无恢复点'}
    {advanced&&<label>比较起点 <select value={first?.revision??''} onChange={e=>setCompare(Number(e.target.value)||null)}>
      <option value="">只看一份</option>
      {rows.map(r=><option key={r.revision} value={r.revision}>{title(r)}</option>)}
    </select></label>}
    {rows.slice(page*pageSize,(page+1)*pageSize).map(item=><div key={item.revision} className="gs-point">
      <span>{title(item)} · {new Date(item.created*1000).toLocaleString()}{item===rows[0]?' · 最近保存':''}</span>
      {advanced&&<>
        <button onClick={()=>send('point-preview',[ref(item),first?ref(first):null])}>{first?'与起点比较':'预览'}</button>
        <button onClick={()=>{setEdit(item.revision);setLabel(item.label||'')}}>{item.label?'改名':'命名保留'}</button>
        {edit===item.revision&&<form onSubmit={e=>{e.preventDefault();send('point-label',[ref(item),label.trim()])}}>
          <input aria-label="恢复点名称" maxLength={60} value={label} onChange={e=>setLabel(e.target.value)} />
          <button disabled={!label.trim()} type="submit">保存名称</button><button type="button" onClick={()=>setEdit(null)}>取消</button>
        </form>}
        {item!==rows[0]&&<button onClick={()=>{if(confirm('永久删除本工作区的'+title(item)+'？这份输入约 '+Math.ceil((item.bytes||0)/1024)+' KiB。已另存的文件、分享副本、审核记录和其他恢复点都会保留。磁盘空间可能稍后释放。'))send('point-remove',[ref(item)])}}>删除</button>}
      </>}
      <button onClick={()=>{if(confirm('用'+title(item)+'替换编辑区的输入？会先保存当前输入。请先另存需要保留的计算结果。磁盘上的原文件不会更改。'))send('restore',advanced?ref(item):item.revision)}}>恢复修订 {item.revision}</button>
    </div>)}
    {pages>1&&<div><button disabled={!page} onClick={()=>setPage(page-1)}>上一页</button> 第 {page+1} / {pages} 页 <button disabled={page+1>=pages} onClick={()=>setPage(page+1)}>下一页</button></div>}
    {preview&&<section ref={previewRef} aria-live="polite" className="gs-point-preview">
      <strong>{preview.from?'从修订 '+preview.from.revision+' 到 ':''}修订 {preview.revision}</strong>
      <p>{preview.parts.map(x=>part[x]||x).join('、')||'未填写内容'} · {Math.ceil(preview.bytes/1024)} KiB。这里只预览输入，未替换当前内容。</p>
      {preview.details.map((s,i)=><p key={i}>{s}</p>)}
      {preview.changes&&(!preview.changes.examples.length?'两份输入相同。':<>
        <table><thead><tr><th>位置</th><th>起点</th><th>这份输入</th></tr></thead>
          <tbody>{preview.changes.examples.map((v,i)=><tr key={i}><td>{v.path.replace(/^\/([^/]+)/,(_,key:string)=>part[key]||key)}</td><td>{v.before}</td><td>{v.after}</td></tr>)}</tbody></table>
        {preview.changes.more&&<p>这里只列前 32 处差异。长内容会省略。</p>}
      </>)}
    </section>}
  </section>
}
