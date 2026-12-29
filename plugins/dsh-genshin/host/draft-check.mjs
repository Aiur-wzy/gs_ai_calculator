// A single optional read for a saved primary submission. This never invokes
// the tool layer, changes a document record or counts as reading a report.
const hash=value=>typeof value==='string' && /^[0-9a-f]{64}$/.test(value)
const revision=n=>Number.isSafeInteger(n)&&n>=0
const sameInput=(run,head)=>run.input_revision===head?.revision && run.input_sha256===head?.sha

export function draftRelation(run,snapshot,view='summary') {
  if(!run?.run_id || !revision(run.input_revision) || !hash(run.input_sha256) ||
      !revision(snapshot?.revision) || !hash(snapshot.input_sha256)) return 'unknown'
  if(snapshot.revision>run.input_revision) return 'changed'
  if(snapshot.revision!==run.input_revision || snapshot.input_sha256!==run.input_sha256) return 'unknown'
  if(view==='progress') {
    const r=snapshot.run
    return r?.run_id===run.run_id && r.input_revision===run.input_revision &&
      r.input_sha256===run.input_sha256 && r.state==='settled' && r.can_accept===true &&
      r.calculation_status==='complete' && r.calculation_currency==='current' ? 'matched':'unknown'
  }
  if(view!=='summary'||!Array.isArray(snapshot.recent_runs))return 'unknown'
  const rows=snapshot.recent_runs.filter(r=>r?.run_id===run.run_id)
  const r=rows[0]
  return rows.length===1 && r.state==='settled' && r.sha===run.input_sha256 &&
    r.same_input_bytes===true && r.matches_current_revision===true ? 'matched':'unknown'
}

export function draftCheck(entry,domain,isBound) {
  let current, last, reading, latestSubmit=0
  const runtime=()=>domain.runtimeIdentity?.() ?? (domain.runtimeIdentity ? null : domain)
  const active=()=>entry.guided && entry.current && !entry.current.observedOnly &&
    !entry.waiting && !entry.planning() && isBound()
  function reset() {
    current=last=undefined
    reading?.controller.abort()
  }
  function invalidate() {
    if(current) {
      current.uncertain=true
      current.relation='unknown'
      current.readVersion++
    }
  }
  function show() {
    const p=entry.primary
    if(!p || !revision(p.revision) || p.submitted || !active())return
    if(!current) {
      if(last!=null && last<p.revision) return {relation:'changed',draft_revision:p.revision,result_revision:last}
      return
    }
    const r=current
    if(!r.terminal || r.run_id!==p.run || !sameInput(r,p))return
    if(runtime()!==r.runtime || !r.runtime)invalidate()
    const matched=r.relation==='matched'
    return {relation:r.relation,draft_revision:r.newer??p.revision,result_revision:r.input_revision,
      ...(matched && revision(r.hits)?{reported_hits:r.hits}:{})}
  }
  function applySnapshot(r,result,view) {
    r.readVersion++
    r.relation=draftRelation(r,result,view)
    // A summary establishes input identity only. It cannot supersede a
    // stronger observation that the calculation belongs to another scope.
    if(view==='progress' && result?.run?.run_id===r.run_id) {
      if(r.relation==='matched')r.outdated=false
      else if(result.run.calculation_currency!==undefined || result.run.can_accept===false)r.outdated=true
    }
    if(r.outdated && r.relation==='matched')r.relation='unknown'
    if(r.relation==='changed') r.newer=result.revision
    if(r.newer)r.relation='changed'
    if(r.relation==='matched')r.uncertain=false
  }
  function observe(ticket,name,args,result,recorded) {
    const p=entry.primary
    if(!active() || !p || p.submitted) {reset();return}
    if(name==='gs_candidate' && args.action==='focus' && recorded) {
      if(current?.document!==p.document)reset()
      return
    }
    if(p.document!==(args.document??null))return
    if(current && p.revision>current.input_revision) {
      if(current.terminal)last=current.input_revision
      current=undefined
      reading?.controller.abort()
    }
    if(name==='gs_candidate') {
      if(!current && last!=null && recorded && p.revision>last) ticket.checked={last}
      if(current?.terminal && ['progress','summary'].includes(args.action) && ticket.run===current &&
          result?.revision===p.revision && runtime()===current.runtime && ticket.order>=current.observed) {
        current.observed=ticket.order
        applySnapshot(current,result,args.action)
        ticket.checked={run:current}
      }
      return
    }
    if(!recorded || p.run!==result.run_id || !sameInput(result,p))return
    if(name==='gs_calculate' && current?.run_id!==result.run_id) {
      if(current?.terminal)last=current.input_revision
      current=undefined
      reading?.controller.abort()
      if(args.plan || args.expected_revision!==p.revision || !hash(p.sha) || args.input_sha256!==p.sha ||
         !result.run_id || typeof result.run_id!=='string')return
      current={run_id:p.run,input_revision:p.revision,input_sha256:p.sha,document:p.document,
        runtime:runtime(),readVersion:0,observed:ticket.order,relation:'unknown'}
    }
    if(!current || current.run_id!==result.run_id || current.terminal ||
       !(name==='gs_calculate'||(name==='gs_run' && args.action==='get' && args.run_id===p.run)) ||
       result.state!=='settled' || result.calculation_status!=='complete' ||
       result.qualification?.can_accept!==true ||
       (result.calculation_currency!==undefined && result.calculation_currency!=='current') ||
       !hash(result.receipt?.result_fingerprint))return
    current.terminal=true
    current.hits=result.summary?.reported_hits
    ticket.checked={run:current,automatic:true}
  }

  async function checkOnce(r,signal) {
    if(reading || !r.runtime || r.runtime!==runtime() || r.uncertain || r.readVersion!==0)return
    const session=entry.session,controller=new AbortController()
    const stop=signal?AbortSignal.any([controller.signal,signal]):controller.signal
    let timer,abort
    const timeout=new Promise(resolve=>{
      abort=()=>resolve(null)
      stop.addEventListener('abort',abort,{once:true})
      timer=setTimeout(()=>controller.abort(),200)
    })
    // A dispatched worker request may outlive cancellation. Keep the slot
    // occupied until it actually terminates and ignore any late result.
    const read=Promise.resolve().then(async()=>{
      stop.throwIfAborted()
      const hello=await domain.hello?.()
      if(!hello?.methods?.includes('candidate.summary') || current!==r || !active() ||
          r.runtime!==runtime() || r.readVersion!==0 || entry.session!==session)return
      stop.throwIfAborted()
      return domain.request(session,'candidate.summary',{},undefined,stop)
    }).catch(()=>null).finally(()=>{reading=undefined})
    reading={controller}
    try {
      const snapshot=await Promise.race([read,timeout])
      if(snapshot && !stop.aborted && current===r && active() && entry.session===session &&
          r.runtime===runtime() && r.readVersion===0)applySnapshot(r,snapshot,'summary')
    } finally {
      clearTimeout(timer)
      stop.removeEventListener('abort',abort)
    }
  }

  async function supplement(ticket,signal,suggest) {
    const {run,automatic}=ticket.checked
    if(automatic && current===run && active())await checkOnce(run,signal)
    if(signal?.aborted || ticket.turn!==entry.turn || ticket.version!==entry.row.version ||
        run!==current || (run && run.runtime!==runtime()) || (!run && ticket.checked.last!==last))return
    const status=show()
    if(!status)return
    const out={version:1,...status,acceptance_effect:'none'}
    if(automatic && suggest && !entry.primary.reviewed && status.relation!=='changed') {
      const fields=run.document===null?{}:{document:run.document}
      out.next=status.relation==='matched'
        ?{tool:'gs_review_result',args:{...fields,run_id:run.run_id}}
        :{tool:'gs_candidate',args:{...fields,action:'summary'}}
    }
    return out
  }
  return {observe,show,reset,invalidate,supplement,
    capture(ticket){ticket.run=current},
    acceptSubmit(ticket) {
      if(ticket.order<latestSubmit)return false
      latestSubmit=ticket.order
      return true
    },
  }
}
