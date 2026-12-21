import React,{useEffect,useRef,useState} from 'react'
import {remoteInfo} from './remote.mjs'
import {withInteractions} from './interactions.mjs'
import {readPlanDocument as projectDocument, FILE_LIMIT_BYTES, type PlanView} from './plan'
import {Axis} from './Axis'
import {Editor} from './Editor'
import {editorCall} from './editor-wire.mjs'
import {Conversation,Split} from './Conversation'
import {ReviewInbox} from './ReviewInbox'
import {Calculation} from './Calculation'
import {TeamPanel} from './TeamPanel'
import {version as clientVersion} from '../package.json'
import {exactFilesSupported,hostCapabilities,mismatchNotice} from './host-compat.mjs'
import {readPlanFile} from '../host/plan-file.mjs'
import {sampleInput, readSampleSnapshot} from './sample/example'
import {selectSample} from './sample/identity.mjs'
import presentation from 'virtual:genshin-readonly-presentation'
import styles from './workbench.css?raw'
import timelineStyles from '../../../src/genshin_app/gui/web/timeline-workspace.css?raw'
import type {ViewName} from '../../../frontend/src/business/timeline/context'

const readPlanDocument = (doc: any) => projectDocument(doc, presentation.effects.describe)
const components:Record<string,string> = {host:'DSH',plugin:'工作台插件',worker:'计算引擎',database:'游戏数据库'}
const updateLabels:Record<string,string> = {unconfigured:'尚未配置更新源', checking:'正在检查', available:'有可用更新',
  current:'已是最新版本',up_to_date:'已是最新版本',unavailable:'暂时无法检查',error:'检查失败',idle:'尚未检查',
  root_required:'请选择插件数据目录',unchecked:'尚未检查',check_failed:'检查失败',incompatible:'当前版本不兼容'}
const transactionLabels:Record<string,string>={staging:'正在准备组件',verifying:'正在验证新版本',
  committed:'已切换到新版本',complete:'更新完成',cancelled:'已取消',failed:'更新失败',interrupted:'上次更新已中断'}
const seconds = new Intl.NumberFormat('zh-CN',{maximumFractionDigits:3})
function message(error:unknown) { return error instanceof Error ? error.message : '操作未完成，请重试。' }

function UpdatePanel({remote,onStatus,recheck}:{remote:any;onStatus:(status:any)=>void;recheck:number}) {
  const [status,setStatus]=useState<any>(null)
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  const [preview,setPreview]=useState<any>(null)
  const [pending,setPending]=useState(false)
  const [notice,setNotice]=useState('')
  const generation=useRef(0)
  async function refresh(method:'status'|'check') {
    const id=++generation.current
    setBusy(true);setError('')
    if(method==='check'){setNotice('');setPreview(null)}
    try {
      const reply=await remote.genshinPluginView[method]()
      if(!reply?.ok) throw new Error(reply?.error?.message || '无法连接插件服务，请检查 DSH 中的插件状态。')
      if(generation.current===id){setStatus(reply.value);onStatus(reply.value)}
    } catch(e){if(generation.current===id){setError(message(e));onStatus(null)}}
    finally {if(generation.current===id) setBusy(false)}
  }
  useEffect(()=>{void refresh('status');return ()=>{generation.current++}},[remote,recheck])
  const updates=status?.updates
  async function choose(install:boolean,scope='auto') {
    if(pending) return
    setPending(true);setError('');setNotice('')
    try {
      const reply=install ? await remote.genshinPluginView.requestComponentUpdate(preview.planId,preview.planDigest)
        : scope==='auto' ? await remote.genshinPluginView.preview() : await remote.genshinPluginView.previewComponent(scope)
      if(!reply?.ok) throw new Error(reply?.error?.message || '无法取得更新操作，请重新检查。')
      if(install){
        setPreview(null)
        setNotice(reply.value.started?'已提交更新。':reply.value.reason || '用户尚未确认更新。')
        await refresh('status')
      }else if(reply.value.available) setPreview(reply.value)
      else setNotice(reply.value.reason || '当前没有可安装的更新。')
    }catch(e){setError(message(e))}finally{setPending(false)}
  }
  const tx=updates?.transaction
  const activeUpdate=!!tx&&['staging','verifying'].includes(tx.state)
  useEffect(()=>{
    if(busy||pending||(!activeUpdate&&!updates?.refreshing))return
    const timer=setTimeout(()=>void refresh('status'),1500)
    return ()=>clearTimeout(timer)
  },[status,remote,busy,pending])
  async function source(mode:string) {
    setPending(true);setPreview(null);setNotice('');setError('')
    try{
      const reply=await remote.genshinPluginView.selectLocalFeed(mode)
      const reason=reply?.value?.reason
      if(!reply?.value?.selected){
        if(reason!=='cancelled')setError(reason==='update_busy'?'请等当前检查或更新完成后再切换。':
          '没有切换来源。请核对离线包中的 index.json、签名、版本和有效期。'+(reason||''))
        return
      }
      await refresh('status')
      setNotice(mode==='default'?'已恢复默认来源。请点检查更新。':'已核对离线索引。请查看可用版本。')
    }catch{setError('未收到来源切换的结果，请刷新组件状态。')}finally{setPending(false)}
  }
  async function manage(mode:string) {
    setPending(true); setPreview(null); setNotice(''); setError('')
    try {
      const response=await remote.genshinPluginView.maintainComponents(mode)
      const value=response?.value
      if(value?.selected){setNotice(mode==='copy'?'该数据库与目标一致。请查看更新内容，确认后才会复制。':'本次优先使用发行包。')}
      else if(value?.changed){
        await refresh('status')
        setNotice((mode==='move'?'已切换组件位置。':'已停用自管组件。')+'请重新打开工作台。原文件保留在 '+value.retained)
      }else if(!['cancelled','confirmation_required'].includes(value?.reason))
        setError('未能确认切换结果，请重新查看组件位置。'+operationMessage(value?.reason??''))
    }catch{setError('请重新打开工作台核对当前组件位置。')}finally{setPending(false)}
  }
  return <section aria-label="组件更新"><h3>组件更新</h3>
    {updates?.location&&<details><summary>存放位置和停用</summary>
      <p style={{overflowWrap:'anywhere'}}>引擎和数据库　{updates.location}</p>
      <p>更换位置会复制并检查组件，工作资料留在原处。停用后可重新安装，原文件会保留。</p>
      <button disabled={busy||pending||activeUpdate} onClick={()=>void manage('move')}>选择组件位置</button>
      {updates.managed&&<button disabled={busy||pending||activeUpdate} onClick={()=>void manage('detach')}>停用自管组件</button>}
    </details>}
    <button disabled={busy||pending} onClick={()=>void refresh('check')}>{busy?'正在读取…':'检查更新'}</button>
    {updates?.source?.canSelect&&<>
      <button disabled={busy||pending} onClick={()=>void source('pick')}>选择离线更新包的 index.json</button>
      {updates.source.local&&<button disabled={busy||pending} onClick={()=>void source('default')}>恢复默认更新来源</button>}
      {updates.source.local&&<p>本次使用本机离线包。重新打开 DSH 后恢复默认来源，已经安装的组件会保留。</p>}
    </>}
    {updates?.state==='unconfigured'&&<p>尚不能判断是否有新版本。首次安装需要插件专用的已签名更新包。
      {updates.source?.canSelect?'可选择离线包中的索引。':'当前配置没有插件发行公钥和更新地址。请使用项目提供的配置，独立 App 的更新包不能在这里安装。'}</p>}
    {status?.runtime && <p>{status.runtime.database?.status==='history_only'?'数据库不可用。仍可打开历史计算包。':status.runtime.state==='ready'
      ? '计算引擎已连接 · '+status.runtime.worker_version
      : updates?.state==='available'?'计算组件尚未就绪。':'计算引擎未连接，请先检查组件来源和本地配置。'}</p>}
    <p role="status">{error || (updates?.refreshing?'正在检查更新…':updateLabels[updates?.state]) || updates?.state || ''}</p>
    {updates?.lastChecked&&<small>上次成功检查　{new Date(updates.lastChecked).toLocaleString()}</small>}
    {updates?.state==='available'&&status?.runtime?.external&&<p>你正在使用外部配置。这里可以另装一份由插件管理的引擎和数据库，即使版本号相同也会单独核对。只有安装并验证成功后才会切换，原安装不受影响。</p>}
    {updates?.state==='available'&&status?.runtime?.state!=='ready'&&<p>可以直接在这里安装计算组件。先查看内容和所需空间，再决定是否安装。</p>}
    {updates?.error && <p>{operationMessage(typeof updates.error==='string'?updates.error:updates.error.message || updates.error.code)}</p>}
    {tx && <p role="status">{transactionLabels[tx.state] || tx.state} {tx.error && operationMessage(tx.error)}</p>}
    {tx&&['staging','verifying'].includes(tx.state)&&<>
      <progress max={Math.max(1,tx.total)} value={tx.downloaded} aria-label="组件下载"/>
      <span> {seconds.format(tx.downloaded/1048576)} / {seconds.format(tx.total/1048576)} MiB </span>
      {status?.runtime?.workbench?.features?.includes('cancel-component-update-v1')&&<button disabled={pending} onClick={async()=>{
        setPending(true)
        try{
          const result=await remote.genshinPluginView.cancelComponentUpdate(tx.id)
          setNotice(result.value?.reason||(!result.ok?'未能停止，请重新查看更新状态。':''))
          await refresh('status')
        }catch{setError('未收到停止结果，请重新查看状态。')}finally{setPending(false)}
      }}>停止更新</button>}
    </>}
    <p>DSH 与插件本身由 DSH 管理。请在 DSH 的插件管理页检查插件版本。此处只安装配套的计算引擎和数据库，外部安装保持原样。</p>
    {updates?.state==='current'&&!preview&&<button disabled={pending||busy} onClick={()=>void choose(false)}>检查并修复已安装组件</button>}
    {!!updates?.components?.length && <table><thead><tr><th>组件</th><th>正在使用</th><th>已安装或配置</th><th>可用版本</th><th>由谁更新</th></tr></thead>
      <tbody>{updates.components.map((row:any)=><tr key={row.kind}><td>{components[row.kind] || row.kind}</td>
        <td style={{overflowWrap:'anywhere'}}>{row.kind==='worker'&&status.runtime?.worker_build_id
          ? <>{status.runtime.worker_version}<details><summary>构建编号</summary>{status.runtime.worker_build_id}</details></>
          : row.running ?? (status.runtime?.state==='ready' ? (row.kind==='database' ? status.runtime.database_version : row.kind==='worker' ? status.runtime.worker_version : null) : null) ?? '未取得'}</td><td style={{overflowWrap:'anywhere'}}>{row.current ?? '未检测到'}</td><td style={{overflowWrap:'anywhere'}}>{row.latest ?? '未取得'}</td>
        <td>{({dsh:'DSH',external:'外部配置',plugin:'本插件',shared_app:'独立 App'} as Record<string,string>)[row.owner] ?? '未取得'}</td></tr>)}</tbody></table>}
    {updates?.notice?.page&&<p>插件公告列出的版本为 {updates.notice.version}，{updates.notice.state==='same'?'与运行版本一致。':'与运行版本不同，请核对是否需要更换。'}
      <a target="_blank" rel="noopener noreferrer" href={updates.notice.page}>查看插件发布页</a>
      <details><summary>插件包校验值和检查时间</summary><code style={{overflowWrap:'anywhere'}}>{updates.notice.sha256}</code>　{new Date(updates.notice.checkedAt).toLocaleString()}</details></p>}
    {updates?.notice?.state==='unavailable'&&<p>未能核对插件公告。引擎和数据库的检查结果仍可单独查看。</p>}
    {updates?.lastChecked&&<p>上次成功检查计算组件　{new Date(updates.lastChecked).toLocaleString()}</p>}
    {updates?.buildEvidence==='files'&&<p>旧引擎仅能从已核验的文件确定构建编号，运行进程只报告业务版本。</p>}
    <p>这里的安装和检查结果只涉及引擎和数据库。请在 DSH 中管理插件。若用本地压缩包安装，请对照项目发布页的插件版本，安装后重开 DSH。</p>
    {updates?.state==='available' && updates.location && !preview && <details><summary>复用已有数据库</summary>
      <p>可选择独立安装或便携版中的 genshin.db。匹配时复制到插件目录，原件仍由原程序维护。</p>
      <button disabled={pending||busy} onClick={()=>void manage('copy')}>选择已有数据库</button>
      <button disabled={pending||busy} onClick={()=>void manage('download')}>从发行包读取</button></details>}
    {updates?.state==='available' && !preview && <button disabled={pending||busy} onClick={()=>void choose(false)}>查看更新内容</button>}
    {updates?.state==='available'&&!preview&&status?.runtime?.workbench?.features?.includes('component-scope-v1')&&
      updates.components?.some((r:any)=>r.owner==='plugin'&&r.current)&&<>
      <button disabled={pending||busy} onClick={()=>void choose(false,'worker')}>只查看引擎更新</button>
      <button disabled={pending||busy} onClick={()=>void choose(false,'database')}>只查看数据库更新</button></>}
    {preview && <div>
      {preview.steps?.length>2&&<p>本次只安装第一步。完成后请重新检查，确认下一步。顺序为 {preview.steps.filter(Boolean).join(' → ')}。</p>}
      <button disabled={pending} onClick={()=>setPreview(null)}>返回选择</button><p>{updates?.source?.offline?'将从本地读取':'将下载'} {seconds.format(preview.downloadBytes/(1024*1024))} MiB。
        {preview.maxDownloadBytes>preview.downloadBytes&&'复用失败时最多读取 '+seconds.format(preview.maxDownloadBytes/1048576)+' MiB。'}</p>
      {preview.components?.filter((row:any)=>row.copyFrom).map((row:any)=><p key={'copy-'+row.kind} style={{overflowWrap:'anywhere'}}>尝试复制 {row.copyFrom}。核验不符时改从发行包读取。原件保留。</p>)}
      {preview.root&&<p>插件专用目录　{preview.root}</p>}
      {Number.isFinite(preview.requiredBytes)&&<p>预计至少需要 {seconds.format(preview.requiredBytes/1048576)} MiB 空闲空间。{preview.enoughSpace===false&&'当前空间不足，请腾出空间后重新检查。'}</p>}
      {preview.components?.map((row:any)=><p key={row.kind}>{components[row.kind]||row.kind}　{row.current||'尚未由插件安装'} → {row.target} {row.bytes===0?'（预计复用本地文件）':Number.isFinite(row.bytes)?'（预计读取 '+seconds.format(row.bytes/1048576)+' MiB）':''}</p>)}
      <button disabled={pending||!preview.planId||!preview.planDigest||preview.enoughSpace===false}
        onClick={()=>void choose(true)}>确认组件并打开系统确认窗口</button></div>}
    {notice && <p role="status">{operationMessage(notice)}</p>}
  </section>
}
function operationMessage(value:string) {
  const installation:Record<string,string>={
    component_move_denied:'新组件已写入临时目录，但 Windows 多次拒绝移至安装位置。原版本未切换。请关闭占用文件的程序，确认目录可写，再检查更新并重试。',
    component_destination_changed:'安装位置已出现另一份文件。未覆盖它，请重新检查更新。',
    component_access_denied:'无法读写组件。请确认目录可读写，关闭占用文件的程序后重试。',
    not_enough_space:'磁盘空间不足，请清理空间或更换组件位置后重试。',
    runtime_probe_failed:'新组件试启动或数据库核对失败，原版本未切换。请核对所选更新包。',
    source_missing:'找不到所需文件，请确认离线包完整或重新选择更新来源。',
    update_io_failed:'读写更新文件失败，请检查组件位置、磁盘空间和更新来源后重试。',
    download_stalled:'下载长时间没有进度，请检查网络或改用完整离线包。',
  }
  if (Object.hasOwn(installation,value)) return installation[value]
  const labels:Record<string,string>={confirmation_unavailable:'此连接没有本机安装权限。请在本机 DSH 工作台重试。',
    database_copy_mismatch:'所选数据库与更新目标不一致。请另选文件或使用发行包。',
    no_single_component_path:'当前没有能单独更新这一项的配套版本。未提交任何更改，可返回查看整套更新。',
    confirmation_stale:'更新内容已变化，请重新检查。',confirmation_declined:'已取消安装。',root_required:'请先设置组件目录。',
    already_current:'当前受管组件完整，无需修复。',confirmation_required:'已取消确认。',insufficient_space:'磁盘空间不足。',preview_failed:'无法准备更新，请重新检查。',install_failed:'安装未完成，请查看组件状态。'}
  return labels[value] || value
}

type DocumentState = {document: any; plan: PlanView; source: object | null; sourceBytes?:Uint8Array<ArrayBuffer>; id: number; revision: number;
  sampleDatabase?: string; sampleBytes?: Uint8Array<ArrayBuffer>;
  origin: 'sample' | 'file' | 'review'; initialMode: ViewName}
type Cache = {current: DocumentState | null;page?:string
  take?:(ticket:string)=>boolean;wake?:()=>void}
const defaultSpace='00000000-0000-4000-8000-000000000001'
function loadSpaces(){
  try{
    const spaces=JSON.parse(localStorage.getItem('genshin.editor.spaces.v1')||'null')
    if(Array.isArray(spaces)&&spaces.length&&spaces.every(id=>typeof id==='string'&&/^[a-f0-9-]{36}$/.test(id)))return spaces
  }catch{}
  return [defaultSpace]
}
const count = new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 2})

function Workbench({remote:connection,cache,slots}:{remote:any;cache:Cache;slots:any}) {
  const [pendingCount,setPendingCount]=useState(0)
  const [dialog,setDialog]=useState<{state:string,stop?:()=>void}|null>(null)
  const supportsDialog=useRef(false)
  const remote:any=React.useMemo(()=>({genshinPluginView:withInteractions(connection.genshinPluginView,
    ()=>supportsDialog.current,setDialog)}),[connection])
  const [chat,setChat]=useState(false)
  const [visited,setVisited]=useState(()=>new Set<string>())
  const [current, setCurrent] = useState<DocumentState>(() => cache.current ??
    {document: sampleInput, plan: readPlanDocument(sampleInput), source: sampleInput, origin: 'sample', id: 0, revision: 0, initialMode: 'actions'})
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [page,setPage]=useState(cache.page||'editor')
  const [spaces,setSpaces]=useState<string[]>(loadSpaces)
  const [links,setLinks]=useState<Record<string,{kind:string,id:string,key:string,apply:(bytes:Uint8Array)=>void}>>({})
  const [space,setSpace]=useState(()=>{
    try {
      const selected=localStorage.getItem('genshin.editor.selected.v1')
      if(selected && spaces.includes(selected))return selected
    } catch { /* Storage may be unavailable in a restricted desktop session. */ }
    return spaces[0]
  })
  useEffect(()=>{
    try {localStorage.setItem('genshin.editor.selected.v1',space)} catch { /* In-memory selection still works. */ }
  },[space])
  useEffect(()=>{setVisited(old=>new Set([...old,space]))},[space])
  const [requests,setRequests]=useState<Record<string,any>>({})
  function showRequest(item:any,bytes?:Uint8Array){
    const id=addSpace()
    label(id,item.label)
    setRequests(old=>({...old,[id]:item}))
    if(bytes)setIncoming(old=>({...old,[id]:bytes}))
    go('editor')
  }
  const [incoming,setIncoming]=useState<Record<string,Uint8Array>>({})
  const [names,setNames]=useState<Record<string,string>>(()=>{
    try{return JSON.parse(localStorage.getItem('genshin.editor.labels.v1')||'{}')||{}}catch{return {}}
  })
  const [available,setAvailable]=useState<any[]|null>(null)
  async function workspaceCall(id:string,name:string,args:unknown[]){
    const reply=JSON.parse(await editorCall(remote.genshinPluginView,id,name,JSON.stringify(args),hostStatus?.runtime?.limits?.editor_inline_bytes))
    if(reply.code)throw Error(reply.message)
    return reply.data
  }
  function label(id:string,value:string){
    const next={...names,[id]:value.trim().slice(0,80)}
    setNames(next)
    void workspaceCall(id,'editor_label',[next[id]]).catch(()=>setError('名称暂时只在此窗口保存。'))
    try{localStorage.setItem('genshin.editor.labels.v1',JSON.stringify(next))}catch{setError('此窗口无法记住新的工作区名称。')}
  }
  function finish(id:string){setRequests(old=>{const next={...old};delete next[id];return next});setIncoming(old=>{const next={...old};delete next[id];return next})}
  function openCopy(bytes:Uint8Array,title:string){
    const id=addSpace()
    label(id,title)
    setIncoming(old=>({...old,[id]:bytes}))
    go('editor')
  }
  const [wide,setWide]=useState(false)
  function go(next:string){cache.page=next;setPage(next)}
  function addSpace(){return selectSpace(crypto.randomUUID())}
  function selectSpace(id:string){
    const next=spaces.includes(id)?spaces:[...spaces,id]
    try{localStorage.setItem('genshin.editor.spaces.v1',JSON.stringify(next))}catch{setError('此窗口无法记住工作区，请及时另存文件。')}
    setSpaces(next);setSpace(id)
    return id
  }
  const [hostStatus,setHostStatus]=useState<any>(undefined)
  supportsDialog.current=hostStatus?.runtime?.workbench?.features?.includes('native-interaction-v1')===true
  const [recheck,setRecheck]=useState(0)
  const capabilities=hostCapabilities(hostStatus,clientVersion)
  const fileNeedsReload=!!current.sourceBytes && hostStatus!==undefined && !exactFilesSupported(hostStatus)
  const editor=hostStatus?.runtime?.methods?.includes('editor.exchange')&&hostStatus?.runtime?.methods?.includes('editor.grant')
  const active=page==='editor'&&!editor?'reader':page
  const hostNotice=mismatchNotice(capabilities,clientVersion,fileNeedsReload)
  const seq = useRef(cache.current?.id || 0)
  const root = useRef<HTMLElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)

  function show(data: DocumentState) {
    cache.current = data
    setCurrent(data)
  }
  function reveal(selector: string) {
    const panel = root.current?.querySelector<HTMLElement>(selector)
    panel?.scrollIntoView({block: 'nearest'})
    panel?.focus({preventScroll: true})
  }
  const {pair:samplePair,canCalculate:canRunSample} = selectSample(hostStatus?.runtime)
  const sampleChanged = current.origin==='sample' && current.id!==0 && current.sampleDatabase!==samplePair.database
  async function openSample() {
    const ticket = ++seq.current
    setBusy(true); setError('')
    try {
      const {snapshot,source,bytes} = await readSampleSnapshot(samplePair)
      if (ticket === seq.current) show({document: snapshot, plan: readPlanDocument(snapshot), source,
        sampleDatabase:samplePair.database, sampleBytes:bytes,
        origin: 'sample', id: ticket, revision: 0, initialMode: 'actions'})
    } catch (reason) {
      if (ticket === seq.current) setError('内置结果未能读取。可重新打开示例或选择本地文件。' + message(reason))
    } finally {if (ticket === seq.current) setBusy(false)}
  }
  useEffect(() => {
    // Only revisit an already opened example. A file the user has just picked
    // owns a newer ticket and must win over an arriving component status.
    if(sampleChanged && hostStatus!==undefined && current.id===seq.current) void openSample()
  },[sampleChanged,samplePair,current.id,hostStatus===undefined])
  useEffect(() => {
    // The example is loaded only on an explicit request.
    return () => {seq.current++}
  }, [])
  function openDocument(doc: any, origin: 'file' | 'review', ticket: number, bytes?:Uint8Array<ArrayBuffer>) {
    const plan = readPlanDocument(doc)
    const source=doc.kind==='genshin-plan' ? doc : null
    show({document:doc,plan,source,sourceBytes:bytes,origin,id:ticket,revision:0,initialMode:'actions'})
    setBusy(false); setError('')
    if (root.current) root.current.scrollTop = 0
  }
  async function open(file?: File) {
    if (!file) return
    const ticket = ++seq.current
    setBusy(true); setError('')
    try {
      if (file.size > FILE_LIMIT_BYTES) throw new Error('文件超过当前计算包的 96 MiB 上限。')
      const bytes=new Uint8Array(await file.arrayBuffer())
      if(ticket===seq.current) openDocument(readPlanFile(bytes),'file',ticket,bytes)
    } catch (reason) {if (ticket === seq.current) setError(message(reason))}
    finally {if (ticket === seq.current) setBusy(false)}
  }
  function switchProjection(doc: any, initialMode: ViewName) {
    const plan = readPlanDocument(doc)
    show({...current, document: doc, plan, initialMode, revision: current.revision + 1})
  }
  const [shortcutNotice,setShortcutNotice]=useState('')
  async function createShortcut(){
    try{
      const reply=(await remote.genshinPluginView.createShortcut('pick'))?.value
      setShortcutNotice(reply?.state==='created'?'已建立入口。双击会在新的工作区打开所选文件。'+reply.path:
        reply?.state==='cancelled'?'已取消。':'未能确认快捷方式。请检查目标目录，选择本机 JSON 文件。')
      cache.wake?.()
    }catch(e){setShortcutNotice(e instanceof Error?e.message:'请检查快捷方式目录。')}
  }
  useEffect(()=>{
    if(!editor||dialog)return
    const take=(ticket:string)=>{
      const id=addSpace()
      setRequests(old=>({...old,[id]:{action:'shortcut',ticket}}))
      go('editor')
      return true
    }
    cache.take=take
    return ()=>{if(cache.take===take)delete cache.take}
  })
  const {plan} = current
  const sample = current.origin === 'sample'
  const nativeCopy=hostStatus?.runtime?.workbench?.features?.includes('verified-copy-v1')===true
    &&hostStatus?.runtime?.methods?.includes('artifact.save_copy')===true
  return <main ref={root} className={'genshin-dsh-workbench gs-shell'+(wide?' gs-wide':'')} aria-label="原神拉表">
    <style>{'@scope (.genshin-dsh-workbench) {' + timelineStyles + '}' + styles}</style>
    <header className="gs-workbench-header">
      <h2>原神拉表</h2>
      {dialog&&<div className="gs-window-notice" role="status">
        {dialog.state==='waiting'?'请在 Windows 窗口中选择。找不到时可从任务栏切到「原神拉表」。':
          dialog.state==='committing'?'正在核对操作结果，请勿重复提交。':
          dialog.state==='reconnecting'?'正在找回这次操作的结果…':'正在打开系统窗口…'}
        {dialog.stop&&<button type="button" onClick={dialog.stop}>取消窗口</button>}
      </div>}
      {active!=='updates'&&hostStatus?.updates?.state==='available'&&<button className="gs-window-notice" onClick={()=>go('updates')}>
        {hostStatus.runtime?.external?'可安装插件自管组件':hostStatus.runtime?.state==='ready'?'有组件可更新':'安装计算组件'}
      </button>}
      {pendingCount>0&&active!=='review'&&<button className="gs-window-notice" onClick={()=>go('review')}>打开方案审核 · {pendingCount} 项待处理</button>}
      <nav aria-label="工作台操作">
        {([['editor','编辑与报告'],['reader','快速看轴'],['review','方案审核'],['updates','组件更新']]).map(([key,label])=>
          <button key={key} type="button" disabled={key==='editor'&&!editor} aria-pressed={active===key} onClick={()=>go(key)}>{label}</button>)}
        <button type="button" aria-pressed={chat} onClick={()=>setChat(!chat)}>{chat?'收起对话':'打开对话'}</button>
        <button type="button" onClick={()=>setWide(!wide)}>{wide?'退出全屏':'展开工作台'}</button>
        <input ref={fileInput} type="file" accept=".json,application/json" hidden aria-label="打开白板、原生方案或计算包"
          onChange={e => {const file = e.target.files?.[0]; e.target.value = ''; void open(file)}}/>
      </nav>
    </header>
    {hostNotice && <section aria-label="插件版本提示"><p role="alert">{hostNotice}</p>
      <button type="button" onClick={()=>setRecheck(n=>n+1)}>重新检查连接</button></section>}
    <div className="gs-file-state" role="status">{error || (busy ? '正在读取方案…' : '')}</div>
    <Split slots={slots} open={chat} onToggle={()=>setChat(!chat)} assistant={remote.genshinPluginView}>
    {editor&&<div className="gs-editor-host" hidden={active!=='editor'}>
      <div className="gs-space-picker"><label>工作区 <select value={space} onChange={e=>setSpace(e.target.value)}>
        {spaces.map((id,i)=><option key={id} value={id}>{names[id]||'方案 '+(i+1)}</option>)}</select></label>
        <button onClick={addSpace}>新工作区</button>
        {hostStatus.runtime.workbench?.features?.includes('file-shortcut-v1')&&
          <button disabled={!!dialog} onClick={()=>void createShortcut()} title="选择一个已保存的本机 JSON 文件，再选择快捷方式放置目录">创建方案快捷方式</button>}
        <button onClick={()=>{const name=prompt('工作区名称',names[space]||'');if(name!==null)label(space,name)}}>重命名</button>
        {hostStatus.runtime.database?.status!=='history_only'&&<>
          <button onClick={()=>available?setAvailable(null):void workspaceCall(space,'editor_spaces',[]).then(setAvailable).catch(e=>setError(e.message))}>找回工作区</button>
          <button disabled={spaces.length===1} onClick={()=>{
            if(!confirm('关闭这个工作区？请先保存所需文件、结果和恢复点。尚未保存的修改会丢失，已存的输入可通过“找回工作区”重开。'))return
            const next=spaces.filter(id=>id!==space)
            localStorage.setItem('genshin.editor.spaces.v1',JSON.stringify(next))
            setVisited(old=>{const keep=new Set(old);keep.delete(space);return keep})
            finish(space);setSpace(next[0]);setSpaces(next)
          }}>关闭工作区</button></>}</div>
        {available&&<div className="gs-history"><p>本机已保存输入的工作区。重开后如需结果，请重新计算或打开原计算包。</p>
          {!available.length&&'暂无已保存的输入'}
          {available.map(item=><button key={item.id} onClick={()=>{selectSpace(item.id);if(item.label)setNames(old=>({...old,[item.id]:item.label}));setAvailable(null)}}>
            {item.label||names[item.id]||item.id.slice(0,8)} · {new Date(item.created*1000).toLocaleString()} · 修订 {item.revision}</button>)}</div>}
      {shortcutNotice&&<div role="status">{shortcutNotice} <button onClick={()=>setShortcutNotice('')}>关闭提示</button></div>}
      {spaces.filter(id=>visited.has(id)||id===space).map(id=><div key={id} className="gs-space" hidden={space!==id}>
        <Editor remote={remote} generation={hostStatus.runtime.generation??null} requestItem={requests[id]} onCopy={openCopy} workspace={id} archive={hostStatus.runtime.database?.status==='history_only'} inline={hostStatus.runtime.limits?.editor_inline_bytes} incoming={incoming[id]} onImported={()=>finish(id)}
          onLink={(link:any)=>setLinks(old=>{const next={...old};if(link)next[id]=link;else delete next[id];return next})}
          onAxis={(bytes:Uint8Array<ArrayBuffer>)=>{openDocument(readPlanFile(bytes),'file',++seq.current,bytes);go('reader')}} onAssistant={()=>setChat(true)}/>
      </div>)}
    </div>}
    <div hidden={active!=='reader'}>
    {!editor&&<p role="status">{hostStatus===undefined?'正在读取组件能力…':'完整编辑器需要支持工作台接口的引擎。可在组件更新中检查，或先查看本地方案。'}</p>}
    <button type="button" className="gs-open" onClick={()=>fileInput.current?.click()}>打开文件</button>
    <button type="button" onClick={()=>void openSample()}>查看内置计算示例</button>
    {editor&&current.sourceBytes&&<button onClick={()=>{openCopy(current.sourceBytes!,plan.title||'本地副本')}}>{plan.calculated?'打开计算报告':'送入编辑器'}</button>}
    {sampleChanged?<p>资料版本已切换，请查看对应的内置示例。</p>:
      current.id===0&&sample?<p>请选择白板、原生方案或完整计算包。也可以用内置示例了解三条时间轴。</p>:<>
    <section aria-label="当前方案" className="gs-plan-heading">
      <div>
        <p className="gs-context">{sample ? '内置示例 · 双宗室效果核对' : current.origin === 'review' ? '审核列表' : '本地文件'}　·　{plan.kind}</p>
        {!sample&&plan.calculated&&<p className="gs-context">这里展示保存时的排轴。{editor?'点「打开计算报告」核对结果和资料来源。':'连接支持编辑器的组件后可核对完整报告。'}</p>}
        <h3>{sample ? '神里绫华与凯亚 · 宗室增益' : plan.title}</h3>
        <div className="gs-summary">
          <span>轴长 <b>{seconds.format(plan.duration)} 秒</b></span>
          {Number.isFinite(plan.summary?.total_damage) && <span>总伤害 <b>{count.format(plan.summary!.total_damage!)}</b></span>}
          {Number.isFinite(plan.summary?.dps) && <span>DPS <b>{count.format(plan.summary!.dps!)}</b></span>}
        </div>
        {sample && <p className="gs-sample-note">示例资料 {current.sampleDatabase}。固定面板和单次命中，可点轴查看增益刷新与逐击伤害。
          {!canRunSample && '当前没有匹配的数据库，仅供查看。'}</p>}
      </div>
      <div className="gs-document-actions">
        {(!sample || !plan.calculated) && <button type="button" onClick={() => void openSample()}>查看内置示例</button>}
        {sample && plan.calculated && <button type="button" onClick={() => switchProjection(current.source, 'actions')}>查看示例输入</button>}
        {current.source && (!sample || canRunSample) && <Calculation nativeCopy={nativeCopy} key={current.id} remote={remote} source={current.source}
          sourceBytes={current.sourceBytes ?? (exactFilesSupported(hostStatus) ? current.sampleBytes : undefined)} displayed={current.document}
          connecting={hostStatus===undefined} enabled={hostStatus!==undefined && hostStatus?.runtime?.database?.status!=='history_only' && capabilities.calculation!==false && !fileNeedsReload}
          onCalculated={snapshot => switchProjection(snapshot, 'damage')} onInput={() => switchProjection(current.source, 'actions')}/>}
      </div>
    </section>
    <Axis key={current.id + '-' + current.revision} plan={plan} initialMode={current.initialMode} services={presentation}/>
    <TeamPanel document={current.document}/>
    </>}
    </div>
    <div className="gs-services" hidden={active!=='review'&&active!=='updates'}>
      <div hidden={active!=='review'} data-region="review" tabIndex={-1}><ReviewInbox
        canOpenReport={!!editor}
        onViewAxis={(doc,bytes)=>{openDocument(doc,'review',++seq.current,bytes);go('reader')}}
        nativeCopy={nativeCopy} onPending={setPendingCount} remote={remote} onRequest={editor?showRequest:undefined} canViewResult={hostStatus!==undefined && capabilities.review!==false}
        targets={editor?spaces.flatMap((id,i)=>links[id]?[{...links[id],label:names[id]||'方案 '+(i+1),apply:(bytes:Uint8Array)=>{
          links[id].apply(bytes);setSpace(id);go('editor')
        }}]:[]):[]}
        onOpen={(doc,bytes)=>{if(editor&&bytes){openCopy(bytes,doc.title||doc.plan?.title||'审核副本')}else{openDocument(doc,'review',++seq.current,bytes);go('reader')}}}/></div>
      <div hidden={active!=='updates'} data-region="updates" tabIndex={-1}><UpdatePanel remote={remote} recheck={recheck}
        onStatus={next=>setHostStatus((old:any)=>next ?? old ?? null)}/></div>
    </div>
    </Split>
  </main>
}

export const inject = ['slots', 'remote']
export async function apply(ctx:any) {
  const cache:Cache={current:null}
  const unmount=await ctx.remote.$mount(remoteInfo)
  try {
    // $mount creates the namespace. Acquire it in its own Cordis scope, as
    // the parent only depends on the gateway and cannot invoke its methods.
    const scope=await ctx.inject(['remote.genshinPluginView','slots'],(child:any)=>{
      const remote={genshinPluginView:child.remote.genshinPluginView}
      // Only the official layout service navigates. Without it, opening
      // the workbench manually still receives a pending local request.
      let select:(()=>void)|undefined
      child.inject(['layout'],(layoutCtx:any)=>{
        select=()=>layoutCtx.layout.selectPanel('genshin-workbench')
        return ()=>{select=undefined}
      })
      let timer:number|undefined,disposed=false,running=false,woken=false,last='',navigated=''
      const poll=async()=>{
        if(disposed)return
        if(running){woken=true;return}
        running=true
        let delay=60000
        try{
          const next=(await remote.genshinPluginView.peekShortcut())?.value
          if(disposed)return
          if(next?.enabled)delay=2400
          if(!next?.ticket){last='';return}
          if(next.ticket===last)return
          if(navigated!==next.ticket&&select){select();navigated=next.ticket}
          if(cache.take?.(next.ticket))last=next.ticket
          else delay=500
        }catch{ /* Unavailable on older hosts. Regular editing stays independent. */ }
        finally{
          running=false
          if(!disposed)timer=window.setTimeout(poll,woken?0:delay)
          woken=false
        }
      }
      cache.wake=()=>{window.clearTimeout(timer);void poll()}
      const wake=cache.wake
      window.addEventListener('focus',wake)
      child.on('dispose',()=>{disposed=true;window.clearTimeout(timer);window.removeEventListener('focus',wake);delete cache.wake})
      wake()
      child.slots.registerFactory({name:'genshin.official.workbench',scope:'root',children:{
        'genshin.official.assistant':{kind:'single',scope:'session-maybe'}
      }},(slots:any)=><Workbench remote={remote} cache={cache} slots={slots}/>)
      child.slots.inject('genshin.official.assistant',()=>child.slots.register({name:'genshin.official.assistant'},Conversation))
      child.slots.inject('main',()=>child.slots.register({name:'main',key:'genshin-workbench'},(props:any)=>props.renderFactorySlot('genshin.official.workbench',{})))
      child.slots.inject('sidebar.panellist',()=>child.slots.register({name:'sidebar.panellist',id:'genshin-workbench',order:110,label:'原神拉表'},()=> <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M3 3v14h14M6 6h6m-3 4h7m-10 4h4" strokeLinecap="round"/></svg>))
    })
    return async ()=>{cache.current=null;try { await scope.dispose() } finally { await unmount() }}
  } catch(error) { await unmount();throw error }
}
