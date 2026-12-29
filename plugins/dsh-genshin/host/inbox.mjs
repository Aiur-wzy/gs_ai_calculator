import { createHash, randomUUID } from 'node:crypto'
import { mkdir, lstat, realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { reviewHints } from './review-checks.mjs'
import { documentId } from './task-store.mjs'

const lifetime = 30 * 60 * 1000
const savedPageSize = 20
const outstanding = "(state='pending' AND expires>?) OR state='applying'"
const knownTicket = value => typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value)
const completed = receipt => ['applied', 'already_current'].includes(receipt?.status)
const unavailable = () => ({available:false,items:[],reason:'ticket_unavailable'})

export function chatSession(id) {
  return typeof id==='string' && !!id.trim() && id.length<=512 &&
    !/[\p{Cc}\p{Cf}]|^(?:desktop-editor:|genshin-desktop-calculation:|document:)/u.test(id)
}

// Every query in a lookup must see the same set of tickets, even if another
// Host saves a proposal between counting the page and fetching its contents.
function snapshot(db, read) {
  db.exec('BEGIN')
  try { return read() }
  finally { db.exec('ROLLBACK') }
}

// Rebuild existing one-way scope aliases only from names the Host remembers.
// A missing legacy name must never be guessed from a title or a plan ID.
function documentOrigins(db, session) {
  const names = session===undefined
    ? db.prepare('SELECT session,name FROM document_names').iterate()
    : db.prepare('SELECT session,name FROM document_names WHERE session=?').iterate(session)
  const origins = new Map()
  for (const {session:sourceSession,name} of names) {
    origins.set(documentId(sourceSession,name),{sourceSession,document:name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,' ')})
  }
  return origins
}

// A review authorizes saving one revision. It never grants calculation acceptance.
const documentMessages = {
  waiting_for_user:'请在「原神拉表 → 方案审核」找到本次修订，核对方案后在系统窗口确认是否保存正式文档。',
  applying:'已经确认，文档是否写入还要核对。请在「方案审核」点「核对写入结果」，不要重复提交。',
  applied:'已保存正式文档，可从「方案审核」重新打开当时的版本。',
  returned:'用户已退回，按反馈修改后再提交。',
  dismissed:'审核卡已移除，本次没有保存正式文档。',
  expired:'审核卡已过期。需要保存时先核实当前修订，再重新提交。',
  stale:'内容已变化，请重新核对最新修订后再提交。',
  abandoned:'已放弃恢复，文档是否写入仍未知。请先核对已有文档。'
}
// The local card keeps the observation codes. Text-only receipts and older
// clients still see the original lines, in their original order.
function reviewItems(payload) {
  if(payload.draft_only)return []
  const notes=Array.isArray(payload.flow_notes)?payload.flow_notes.filter(text=>typeof text==='string'):[]
  return [...notes.map(text=>({code:'flow',text})),...(reviewHints(payload.review_checks)??[])]
}
function reviewStatus(row) {
  if (!row) return {state:'not_submitted',calculation_state:'unknown',document_state:'not_submitted',
    file_state:'not_checked',message:'没有查到本次提交。请核对当前会话和计算编号。'}
  const payload=JSON.parse(row.payload)
  const {review,draft_only} = payload
  const focus=reviewItems(payload).map(item=>item.text)
  const state = row.state === 'pending'
    ? (row.expires <= Date.now() ? 'expired' : 'waiting_for_user') : row.state
  const calculation = draft_only ? '本次只审核输入，不能据此报告计算已通过。' :
    '引擎已按输入完成计算。'+(focus?.length?'请说明待核对的项目及其影响。':'仍需按题面核对机制和假设。')
  return {
    state,kind:review.target_kind,revision:review.revision,run_id:review.run_id,draftOnly:!!draft_only,
    ...(!draft_only && review.input_sha256 && review.result_fingerprint ?
       {input_sha256:review.input_sha256,result_fingerprint:review.result_fingerprint}:{}),
    calculation_state:draft_only?'input_only':'accepted',document_state:state,file_state:'not_checked',
    ...(focus?.length?{review_focus:focus}:{}),
    awaiting:state==='waiting_for_user'?'save_document_decision':null,applied:state==='applied',
    ...(state==='returned'?{feedback:JSON.parse(row.receipt).feedback}:{}),
    message:calculation+(documentMessages[state]??'请打开「方案审核」核对文档状态。')+
      '另存到指定文件是单独操作，本回执未核实文件。'
  }
}

export function createInbox(root, invoke, changed) {
  let opening, lastDocument
  const confirming = new Set()
  async function open() {
    if (opening) return opening
    opening = (async () => {
      await mkdir(root, { recursive:true })
      if (relative(root, await realpath(root)) !== '') throw new Error('inbox_root_changed')
      const filename = join(root, 'inbox.sqlite')
      try {
        if (!(await lstat(filename)).isFile()) throw new Error('inbox_file_changed')
      } catch (e) { if (e.code !== 'ENOENT') throw e }
      const db = new DatabaseSync(filename)
      try {
        db.exec(`PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL;
          CREATE TABLE IF NOT EXISTS document_names (
            sequence INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL,
            name TEXT NOT NULL, UNIQUE(session,name));
          CREATE INDEX IF NOT EXISTS documents_by_session ON document_names(session,sequence DESC);
          CREATE TABLE IF NOT EXISTS reviews (
            ticket TEXT PRIMARY KEY, identity TEXT UNIQUE NOT NULL, session TEXT NOT NULL,
            payload TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL,
            state TEXT NOT NULL, receipt TEXT);
          CREATE INDEX IF NOT EXISTS reviews_by_state_created ON reviews(state,created DESC,ticket DESC);
          CREATE INDEX IF NOT EXISTS reviews_by_session_state ON reviews(session,state,created DESC)`)
        return db
      } catch (err) { db.close(); throw err }
    })().catch(err => { opening = undefined; throw err })
    return opening
  }
  function projector(db) {
    let origins
    return row => projection(row, row.session.startsWith('document:')
      ? (origins ??= documentOrigins(db)).get(row.session) : {sourceSession:row.session})
  }
  // Worker file requests and data questions share the document scopes used by
  // review tickets. Keep the raw scope for the operation and link only known
  // names to a conversation. Never infer an origin from a title.
  async function requestSources(response) {
    if(!Array.isArray(response?.items) ||
        !response.items.some(item=>item.session?.startsWith('document:')))return response
    const origins=documentOrigins(await open())
    return {...response,items:response.items.map(item=>{
      const origin=origins.get(item.session)
      return origin?{...item,...origin}:item
    })}
  }
  function projection(row, source) {
    const payload=JSON.parse(row.payload)
    const {review,summary,title,changes,current_revision,draft_only} = payload
    const checks=reviewItems(payload)
    return {ticket:row.ticket,session:row.session,...source,createdAt:new Date(row.created).toISOString(),
      kind:review.target_kind,title,
      ...(checks.length?{reviewFocus:checks.map(item=>item.text),reviewChecks:checks}:{}),
      revision:review.revision,targetId:review.document_id,currentVersion:review.expected_target_sha256,
      currentRevision:current_revision ?? null,changes,summary,state:row.state,accepted:!draft_only,draftOnly:!!draft_only,expiresAt:new Date(row.expires).toISOString()}
  }
  async function submit(session, run, signal, revision, gate, delivery) {
    const content = revision===undefined
      ?await invoke(session,'whiteboard.review',{run_id:run},undefined,signal)
      :await invoke(session,'whiteboard.draft',{revision},undefined,signal)
    if (!content.can_apply) throw new Error('handoff_not_ready')
    const db = await open()
    signal?.throwIfAborted()
    if(gate)content.flow_notes=gate.verify(content.review)
    const identity = createHash('sha256').update(JSON.stringify([session,content.review])).digest('hex')
    const now = Date.now(), ticket = randomUUID()
    // Reissuing an expired proposal invalidates the earlier ticket. Duplicate
    // tool calls preserve an active proposal, an applied receipt or a dismissal.
    const statement=db.prepare(`INSERT INTO reviews VALUES(?,?,?,?,?,?,'pending',NULL)
      ON CONFLICT(identity) DO UPDATE SET ticket=excluded.ticket,created=excluded.created,
        expires=excluded.expires,payload=excluded.payload
      WHERE reviews.state='pending' AND reviews.expires<=excluded.created`)
    const payload=JSON.stringify(content)
    if(delivery)delivery.entered=true
    statement.run(ticket,identity,session,payload,now,now+lifetime)
    const saved=reviewStatus(db.prepare('SELECT * FROM reviews WHERE identity=?').get(identity))
    if(delivery)delivery.receipt=saved
    return saved
  }
  async function status(session,run){
    const db=await open()
    const row=db.prepare("SELECT * FROM reviews WHERE session=? AND json_extract(payload,'$.review.run_id')=? ORDER BY created DESC LIMIT 1").get(session,run)
    return reviewStatus(row)
  }
  async function sessionReviews(sessionId) {
    if (!chatSession(sessionId)) return {available:false,items:[],reason:'assistant_session_required'}
    const result = {available:true,sessionId,pendingCount:0,applyingCount:0,savedCount:0,items:[]}
    // Opening a conversation with no prior reviews should not create a database.
    if (!opening) {
      try { await lstat(join(root,'inbox.sqlite')) }
      catch (error) { if (error.code==='ENOENT') return result; throw error }
    }
    const db = await open()
    return snapshot(db, () => {
      const origins = documentOrigins(db,sessionId)
      const scopes = JSON.stringify([sessionId,...origins.keys()])
      const now = Date.now()
      const filter = `session IN (SELECT value FROM json_each(?)) AND (${outstanding} OR state='applied')`
      const counts = db.prepare(`SELECT state,count(*) AS n FROM reviews WHERE ${filter} GROUP BY state`)
        .all(scopes,now)
      for (const {state,n} of counts) {
        if (state==='pending') result.pendingCount=n
        if (state==='applying') result.applyingCount=n
        if (state==='applied') result.savedCount=n
      }
      // This compact read is independent of the global history page. Do not
      // send titles, review notes, run IDs, input digests or other chats.
      const rows = db.prepare(`SELECT ticket,session,state,created,
        json_extract(payload,'$.review.revision') AS revision,json_extract(payload,'$.draft_only') AS draft
        FROM reviews WHERE ${filter} ORDER BY state='applied',created DESC,rowid DESC LIMIT 6`).all(scopes,now)
      result.items = rows.map(({ticket,session,state,created,revision,draft})=>({
        ticket,state,createdAt:new Date(created).toISOString(),revision,draftOnly:!!draft,
        ...(origins.has(session)?{document:origins.get(session).document}:{})
      }))
      return result
    })
  }
  function page(db,offset,ticket) {
    return snapshot(db, () => {
      const now = Date.now()
      if (ticket!==undefined) {
        const row = db.prepare(`SELECT state,created FROM reviews
          WHERE ticket=? AND (${outstanding} OR state='applied')`).get(ticket,now)
        if (!row) return unavailable()
        if (row.state==='applied') {
          const {n} = db.prepare(`SELECT count(*) AS n FROM reviews
            WHERE state='applied' AND (created,ticket)>(?,?)`).get(row.created,ticket)
          offset = n - n % savedPageSize
        }
      }
      const project = projector(db)
      const rows = db.prepare(`SELECT * FROM reviews WHERE ${outstanding} ORDER BY created DESC,rowid DESC`).all(now)
      const saved = db.prepare(`SELECT * FROM reviews WHERE state='applied'
        ORDER BY created DESC,ticket DESC LIMIT ? OFFSET ?`).all(savedPageSize,offset)
      return {available:true,savedOffset:offset,savedPageSize,items:rows.map(project),saved:saved.map(project),
        savedCount:db.prepare("SELECT count(*) AS n FROM reviews WHERE state='applied'").get().n}
    })
  }
  async function list(offset=0) {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('invalid_saved_offset')
    return page(await open(),offset)
  }
  async function inboxTicket(ticket) {
    if (!knownTicket(ticket)) return unavailable()
    return page(await open(),0,ticket)
  }
  async function approve(ticket, confirm, signal) {
    if (!knownTicket(ticket)) return {applied:false,reason:'unknown_ticket'}
    if (confirming.has(ticket)) return {applied:false,reason:'confirmation_in_progress'}
    confirming.add(ticket)
    let applying = false
    try {
      const db = await open()
      const lookup = db.prepare('SELECT * FROM reviews WHERE ticket=?')
      const row = lookup.get(ticket)
      if (!row) return {applied:false,reason:'unknown_ticket'}
      if (row.state === 'applied') return {applied:true,state:'applied',kind:JSON.parse(row.receipt).target_kind}
      if (!['pending','applying'].includes(row.state)) return {applied:false,reason:row.state}
      if (row.state === 'pending') {
        if (row.expires <= Date.now()) return {applied:false,reason:'ticket_expired'}
        if (!await confirm(projector(db)(row)) || signal?.aborted) return {applied:false,reason:'confirmation_declined'}
        const claimed = db.prepare("UPDATE reviews SET state='applying' WHERE ticket=? AND state='pending' AND expires>?")
          .run(ticket, Date.now())
        if (!claimed.changes) return {applied:false,reason:'ticket_changed'}
      }
      const {review} = JSON.parse(row.payload)
      // "applying" is journalled only after independent user consent. Worker
      // performs CAS, verifies the original run/candidate, and recovers this
      // same operation ID after a disconnected response or competing Host.
      applying = true
      const receipt = await invoke(row.session,'whiteboard.apply',{review},ticket)
      if (!completed(receipt)) return {applied:false,state:'applying',reason:'pending_recovery'}
      db.prepare("UPDATE reviews SET state='applied',receipt=? WHERE ticket=? AND state='applying'")
        .run(JSON.stringify(receipt),ticket)
      return {applied:true,state:'applied',kind:receipt.target_kind}
    } catch (err) {
      if (['stale_review','stale_revision','target_changed','calculation_not_accepted'].includes(err.code)) {
        (await open()).prepare("UPDATE reviews SET state='stale' WHERE ticket=? AND state='applying'").run(ticket)
      } else if (applying) return {applied:false,state:'applying',reason:'pending_recovery'}
      return {applied:false,reason:err.code ?? 'application_unavailable'}
    } finally { confirming.delete(ticket) }
  }
  async function returnForChanges(ticket,feedback) {
    if(!knownTicket(ticket)||typeof feedback!=='string'||!feedback.trim()||feedback.length>2000)return {reason:'feedback_required'}
    const db=await open()
    const r=db.prepare("UPDATE reviews SET state='returned',receipt=? WHERE ticket=? AND state='pending' AND expires>?")
      .run(JSON.stringify({feedback:feedback.trim()}),ticket,Date.now())
    return {returned:!!r.changes,reason:r.changes?undefined:'ticket_changed'}
  }
  async function abandon(ticket,confirm){
    if(!knownTicket(ticket)||confirming.has(ticket))return {reason:'ticket_changed'}
    const db=await open()
    const row=db.prepare("SELECT * FROM reviews WHERE ticket=? AND state='applying'").get(ticket)
    if(!row)return {reason:'ticket_changed'}
    if(!await confirm(projector(db)(row)))return {reason:'confirmation_declined'}
    const {review}=JSON.parse(row.payload)
    const receipt=await invoke(row.session,'whiteboard.abandon',{operation_id:ticket,review})
    const state=completed(receipt)?'applied':receipt?.status==='abandoned'?'abandoned':null
    if(!state)return {reason:'pending_recovery'}
    db.prepare("UPDATE reviews SET state=?,receipt=? WHERE ticket=? AND state='applying'").run(state,JSON.stringify(receipt),ticket)
    return {state}
  }
  async function dismiss(ticket) {
    if (!knownTicket(ticket)) return {dismissed:false,reason:'unknown_ticket'}
    const db = await open()
    const result = db.prepare("UPDATE reviews SET state='dismissed' WHERE ticket=? AND state='pending'").run(ticket)
    return result.changes ? {dismissed:true} : {dismissed:false,reason:'ticket_changed'}
  }
  async function read(ticket, offset, source, copy) {
    if (!knownTicket(ticket) || !Number.isSafeInteger(offset) || offset<0) return {reason:'invalid_chunk_request'}
    const db=await open(), row=db.prepare('SELECT * FROM reviews WHERE ticket=?').get(ticket)
    if (!row || (!['applying','applied'].includes(row.state) && (row.state!=='pending'||row.expires<=Date.now()))) {
      return {reason:'ticket_unavailable'}
    }
    const {review,draft_only} = JSON.parse(row.payload)
    if(draft_only&&source==='calculated')return {reason:'draft_without_result'}
    if(copy){
      // Re-read the ticket after the picker closes. Only the owner-bound
      // artifact (or the exact reviewed revision) may be copied.
      if(source===true&&row.state!=='applied')return {reason:'document_not_applied'}
      if(source===true&&copy.sha256!==JSON.parse(row.receipt).file_sha256)return {reason:'target_changed'}
      const ref=source===true?{operation_id:ticket}:draft_only?{revision:review.revision}
        :{run_id:review.run_id,role:source==='calculated'?'calculated':'native_plan'}
      return invoke(row.session,'artifact.save_copy',{...copy,source:ref})
    }
    if(draft_only&&source===false)return invoke(row.session,'whiteboard.bytes',{revision:review.revision,offset})
    if (source===false || source==='calculated') {
      return invoke(row.session,'artifact.read',{run_id:review.run_id,role:source==='calculated'?'calculated':'native_plan',offset})
    }
    if (source!==true) return {reason:'invalid_chunk_request'}
    if (row.state!=='applied') return {reason:'document_not_applied'}
    // Modern workers stream the exact saved bytes, including decimal tokens.
    // Only an explicit absence of the method permits the old object reader.
    try{
      const part=await invoke(row.session,'whiteboard.bytes',{operation_id:ticket,offset})
      if(part?.sha256!==JSON.parse(row.receipt).file_sha256)return {reason:'target_changed'}
      return part
    }catch(error){if(error.code!=='worker_incompatible')throw error}
    if (!lastDocument || lastDocument.ticket!==ticket || offset===0) {
      const {document,receipt}=await invoke(row.session,'whiteboard.current',{operation_id:ticket})
      const committed=JSON.parse(row.receipt)
      if (!completed(receipt) || receipt.file_sha256!==committed.file_sha256) return {reason:'target_changed'}
      const bytes=Buffer.from(JSON.stringify(document),'utf8')
      lastDocument={ticket,bytes,sha256:createHash('sha256').update(bytes).digest('hex')}
    }
    const {bytes,sha256}=lastDocument
    if (offset>bytes.length) return {reason:'invalid_chunk_request'}
    const end=Math.min(offset+512*1024,bytes.length)
    return {kind:review.target_kind,bytes:bytes.length,sha256,offset,next_offset:end<bytes.length?end:null,
      content_base64:bytes.subarray(offset,end).toString('base64')}
  }
  // Scope aliases are deliberately one-way in the worker. Keep the original
  // names here, separately from the chat text and from immutable review cards.
  async function remember(session,name) {
    if (!session || typeof name!=='string' || !name.trim() || name.length>100) throw new Error('invalid_document')
    const db=await open()
    db.prepare('INSERT OR REPLACE INTO document_names(session,name) VALUES(?,?)').run(session,name)
  }
  async function documents(session,before=Number.MAX_SAFE_INTEGER) {
    if (!session || !Number.isSafeInteger(before) || before<=0) throw new Error('invalid_document_cursor')
    const db=await open()
    const rows=db.prepare('SELECT sequence,name FROM document_names WHERE session=? AND sequence<? ORDER BY sequence DESC LIMIT 51')
      .all(session,before)
    return {documents:rows.slice(0,50).map(row=>row.name),next_before:rows.length>50?rows[49].sequence:null,
      usage:'这里是本对话用过的名称，包括尚未建成的尝试。省略 document 可读默认方案。对选定名称用 summary 查实际状态。早期版本没记名称，按原名称打开一次即可补记。'}
  }
  async function close() { (await opening)?.close() }
  // Reflect a local user decision in a still-open flow. Projection failures
  // cannot undo or reissue a decision already committed by the inbox.
  const observed=fn=>!changed?fn:async(ticket,...rest)=>{
    try {return await fn(ticket,...rest)}
    finally {
      if(knownTicket(ticket) && opening)try {
        const row=(await opening).prepare('SELECT * FROM reviews WHERE ticket=?').get(ticket)
        if(row)changed(row.session,reviewStatus(row))
      } catch { /* The next explicit status read still uses the durable row. */ }
    }
  }
  return {submit,list,sessionReviews,inboxTicket,requestSources,approve:observed(approve),dismiss:observed(dismiss),
    returnForChanges:observed(returnForChanges),abandon:observed(abandon),read,status,remember,documents,close}
}
