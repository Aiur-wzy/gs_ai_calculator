import test from 'node:test'
import assert from 'node:assert/strict'
import {describeOperation, resolveScope} from '../host/flow/scope.mjs'
import {recordDocument} from '../host/task-document.mjs'

const sha=n=>n.toString(16).padStart(64,'0')
const head=(revision,hash=sha(revision))=>({revision,input_sha256:hash})
const run=(revision,run_id='current',hash=sha(revision))=>({
  input_revision:revision,input_sha256:hash,run_id,sequence:3,state:'settled',calculation_status:'complete'
})
const row=(document,revision,role,extra={})=>({document,revision,role,sha:sha(revision),...extra})
const entry=(...records)=>({row:{mode:'flow',task:{records}},primary:records.find(r=>r.role==='primary')})
const candidate=(action,result,options={})=>({name:'gs_candidate',args:{action},result,...options})
const inspect=(view,result,options={})=>candidate('diagnostics',result,{args:{action:'diagnostics',request:{view}},...options})
const get=(result,options={})=>({name:'gs_run',args:{action:'get',run_id:result.run_id},result,...options})
const handoff=(args,result,extra={})=>({name:'gs_review_handoff',args,result,...extra})
const outcome=ctx=>describeOperation(ctx)?.outcome

test('two absent digests cannot establish identical historical input',()=>{
  const primary={document:null,revision:8,role:'primary'}
  const old=handoff({action:'status',run_id:'saved'},
    {calculation_state:'accepted',revision:7,run_id:'saved'},{entry:entry(primary)})
  assert.equal(resolveScope(old).run.relation,'history')
})

test('task identities are not a directory of drafts and an absent primary is not the default slot',()=>{
  const p=row(null,12,'primary')
  const other=row('optimized',12,'comparison')
  for(const action of ['task','documents']){
    const task=candidate(action,{documents:['unwritten']},{entry:entry(p,other)})
    assert.deepEqual(resolveScope(task),{primary:{document:null,role:'primary',basis:'record',...head(12)}})
    assert.equal(resolveScope({...task,entry:entry(other)}),undefined)
    assert.equal(resolveScope({...task,entry:entry(p,{...other,role:'primary'})}),undefined)
  }
  for(const action of ['reply_page','guide'])assert.equal(resolveScope(candidate(action,head(13))),undefined)
  for(const args of [{action:'research',request:{operation:'describe'}},{action:'assist',request:{}},
    {action:'assist',request:{name:'gs_add_character',describe:true}},{action:'author',request:{kind:'catalog'}}])
    assert.equal(resolveScope({name:'gs_candidate',args,result:head(12),entry:entry(p)}),undefined)
  assert.equal(resolveScope({name:'gs_query_data',args:{view:'panel'},result:head(13)}),undefined)
  const ctx=candidate('history',{items:[head(47)]},{entry:entry(p),document:'unwritten'})
  assert.deepEqual(resolveScope(ctx).target,{document:'unwritten',basis:'request'})
  assert.equal(resolveScope({...ctx,args:{action:'history',document:'different'}}),undefined)
})

test('B: reading old bytes, calculating, then selecting have independent meanings',()=>{
  const e=entry(row(null,12,'primary'),row('optimized',33,'comparison',{sha:sha(29)}))
  const old=get(run(29,'prior'),{entry:e,document:'optimized',flow:{draftRevision:12,calculation:'none'}})
  const scope=resolveScope(old)
  assert.equal(scope.primary.revision,12)
  assert.deepEqual(scope.target,{document:'optimized',basis:'record',role:'comparison',...head(33,sha(29))})
  assert.equal(scope.run.relation,'same_input_history')
  assert.equal(scope.run.input_revision,29)
  assert.equal(resolveScope(get(run(28),oldContext())).run.relation,'history')
  const result=run(33,'new',sha(29))
  const now=get(result,oldContext())
  assert.equal(resolveScope(now).run.relation,'unknown')
  assert.equal(resolveScope({...now,snapshot:{...head(33,sha(29)),run:result}}).run.relation,'unknown')
  assert.equal(resolveScope(now).run.calculation_status,'complete')
  recordDocument(e.row.task,'optimized',{revision:33,sha:sha(29),role:'primary',run:'new',state:'settled'})
  e.primary=e.row.task.records[0]
  const focus=candidate('focus',{role:'primary',writes_input:false,...head(33,sha(29))},
    {...oldContext(),args:{action:'focus',request:{role:'primary'}},recorded:true})
  assert.equal(outcome(focus),'selected')
  assert.equal(outcome({...focus,recorded:false}),'unknown')
  assert.equal(resolveScope(focus).primary.document,'optimized')
  assert.equal(resolveScope(focus).run,undefined)
  const after=resolveScope({...focus,snapshot:{...head(33,sha(29)),run:result}})
  assert.equal(after.run.relation,'current')
  assert.equal(after.run.run_id,'new')
  function oldContext(){return {document:'optimized',entry:e}}
})

test('C: the imported document and primary stay separate even at the same revision or hash',()=>{
  const e=entry(row(null,4,'primary'),row('trial',6,'comparison'))
  const ctx=candidate('import',{...head(6),notice:'secret file'},{
    entry:e,document:'trial',args:{action:'import',expected_revision:5},attemptedEdit:true,dispatched:true})
  const before=structuredClone(ctx)
  const scope=resolveScope(ctx)
  assert.deepEqual(scope.target,{document:'trial',role:'comparison',basis:'receipt',...head(6)})
  assert.deepEqual(scope.primary,{document:null,role:'primary',basis:'record',...head(4)})
  assert.deepEqual(describeOperation(ctx),{kind:'edit',outcome:'committed',revision:6})
  assert.deepEqual(ctx,before)
  assert.ok(!JSON.stringify(scope).includes('secret'))
  const copied=resolveScope({...ctx,document:undefined,args:{action:'import',expected_revision:4},
    result:head(5,sha(6)),snapshot:{document:'trial',...head(6),run:run(6)}})
  assert.equal(copied.target.revision,5)
  assert.equal(copied.run,undefined)
  assert.equal(copied.primary.document,null)
  for(const [state,status] of [['failed',undefined],['settled','diagnostic'],['settled','complete']]){
    const check=resolveScope(get({...run(6),state,calculation_status:status},{document:'trial',entry:e}))
    assert.equal(check.run.state,state)
    assert.equal(check.run.calculation_status,status)
    assert.equal(check.primary.revision,4)
  }
})

test('progress links its own latest attempt including failures; summary and historical lists never pick one',()=>{
  const failure={...run(14),state:'failed',calculation_status:undefined}
  const current=resolveScope(candidate('progress',{...head(14),run:failure}))
  assert.equal(current.run.relation,'current')
  assert.equal(current.run.state,'failed')
  const summary={...head(14),recent_runs:[failure]}
  for(const ctx of [candidate('summary',summary),candidate('progress',{fallback:'old',summary}),
    candidate('progress',{...head(14),run:null})]){
    assert.deepEqual(resolveScope(ctx).target,{document:null,basis:'snapshot',...head(14)})
    assert.equal(resolveScope(ctx).run,undefined)
  }
  assert.deepEqual(resolveScope(candidate('summary',{revision:0,input_sha256:null})).target,
    {document:null,basis:'snapshot',revision:0})
  assert.equal(resolveScope({name:'gs_run',args:{action:'list'},result:{runs:[failure]}}).run,undefined)
})

test('A: automatic comparison messages and trial diagnostics do not replace a settled calculation',()=>{
  const completed={...run(27),receipt:{result_fingerprint:sha(901)},objective_check:{scope:'unranked'}}
  const snapshot={...head(27),run:{...run(27),calculation_currency:'current'},
    task_review:{report_basis:{result_fingerprint:sha(901)}}}
  const current=resolveScope(get(completed,{snapshot}))
  assert.equal(current.run.relation,'current')
  assert.equal(current.run.result_fingerprint,sha(901))
  assert.equal(current.run.calculation_currency,'current')
  assert.equal(current.target.basis,'snapshot')
  const trial=inspect('objective_trials',{...head(29),source:'current_input_trial',writes:false,
    result:{code:0,data:{view:'objective_trials',status:'cancelled',reason:'timeout'}}},{snapshot})
  assert.equal(resolveScope(trial).run,undefined)
  assert.equal(resolveScope(trial).target.revision,29)
  assert.equal(outcome(trial),'observed')
  const wrong=get({...completed,receipt:{result_fingerprint:sha(902)}},{snapshot})
  assert.equal(resolveScope(wrong).run.relation,'unknown')
})

test('a reviewed diagnostic verifies the latest run only when its contract checks that fact',()=>{
  for(const view of ['mechanic_review','revision_review','hit_matches']){
    const r={...head(9),state:'settled',run_id:'r9',artifact_sha256:sha(30),matches_current_revision:true,
      source:'saved_calculation',writes:false,result:{code:0,data:{view}}}
    const scope=resolveScope(inspect(view,r,{entry:entry(row(null,9,'primary'))}))
    assert.equal(scope.run.relation,view==='hit_matches'?'unknown':'current')
    assert.equal(scope.run.result_fingerprint,undefined)
    const old=resolveScope(inspect(view,{...r,matches_current_revision:false},{entry:entry(row(null,10,'primary'))}))
    assert.equal(old.run.relation,'history')
    assert.equal(old.target.revision,10)
    const mismatch=inspect(view,r,{args:{action:'diagnostics',request:{view,run_id:'different'}}})
    assert.equal(resolveScope(mismatch).run,undefined)
  }
})

test('evidence accepts a verified empty page but cannot promote an unchecked or misrouted result',()=>{
  for(const topic of ['actions','damage','energy']){
    const data={view:'evidence',topic,basis:'saved_calculation',acceptance_effect:'none',checked:0,items:[]}
    const result={...head(12),run_id:'saved',matches_current_revision:true,writes:false,state:'settled',
      calculation_status:'complete',calculation_currency:'current',source:'saved_calculation',
      artifact_sha256:sha(21),result_fingerprint:sha(34),result:{code:0,data}}
    const args={action:'diagnostics',request:{view:'evidence',topic,run_id:'saved'}}
    const ctx={...candidate('diagnostics',result),args,entry:entry(row(null,12,'primary'))}
    const verified=resolveScope(ctx)
    assert.equal(verified.run.relation,'current')
    assert.equal(verified.run.result_fingerprint,sha(34))
    assert.equal(verified.target.basis,'snapshot')
    const stale=resolveScope({...ctx,args:{...args,expected_revision:11}})
    assert.equal(stale.run.relation,'unknown')
    assert.equal(stale.target.basis,'record')
    for(const patch of [{result_fingerprint:''},{calculation_currency:'calculation_database_changed'},
      {calculation_status:'diagnostic'},{writes:true},{artifact_sha256:'bad'},
      {result:{code:0,data:{...data,checked:true}}},{result:{code:0,data:{...data,topic:'other'}}},
      {result:{code:0,data:{...data,basis:'current_input'}}}]){
      const uncertain=resolveScope({...ctx,result:{...result,...patch},snapshot:{...head(12),run:run(12,'saved')}})
      assert.equal(uncertain.run.relation,'unknown')
      assert.equal(uncertain.target.basis,'record')
    }
    const input=resolveScope({...ctx,args:{action:'diagnostics',request:{view:'evidence',topic}},
      result:{...head(12),source:'current_input',writes:false,result:{code:0,data:{...data,basis:'current_input'}}}})
    assert.equal(input.target.basis,'snapshot')
    assert.equal(input.run,undefined)
  }
})

test('a same-version retry, detached input, partial artifact page, stale sequence and conflicting heads',()=>{
  const e=entry(row(null,9,'primary'))
  const earlier=run(9,'earlier')
  const snapshot={...head(9),run:run(9,'newest')}
  assert.equal(resolveScope(get(earlier,{entry:e,snapshot})).run.relation,'other_run')
  const direct={name:'gs_calculate',args:{plan:{kind:'genshin-plan'}},entry:e,result:run(11),snapshot}
  assert.equal(resolveScope(direct).run.relation,'detached')
  assert.equal(resolveScope(direct).target.revision,9)
  assert.equal(resolveScope(direct).run.input_revision,undefined)
  assert.equal(outcome(direct),'acknowledged')
  const page={name:'gs_review_result',entry:e,args:{run_id:'newest'},result:{run_id:'newest',artifact_sha256:sha(3)}}
  assert.deepEqual(resolveScope(page).run,{run_id:'newest',relation:'unknown'})
  assert.equal(resolveScope({...page,args:{run_id:'wrong'}}).run,undefined)
  const previous=row(null,9,'primary',{run:'newest',sequence:5})
  assert.equal(resolveScope(get(snapshot.run,{snapshot,previous})).run.relation,'unknown')
  const conflict=resolveScope(candidate('summary',head(9,sha(111)),{entry:e}))
  assert.deepEqual(conflict.target,{document:null,basis:'request',role:'primary'})
  const late=candidate('patch',head(8),{entry:e,args:{action:'patch',expected_revision:7},dispatched:true})
  assert.equal(describeOperation(late).revision,8)
  assert.equal(resolveScope(late).target.revision,9)
})

test('a view-based saved example identifies a run without claiming a live result',()=>{
  const page={name:'gs_review_result',args:{run_id:'saved'},entry:entry(row(null,8,'primary')),
    snapshot:{...head(8),run:run(8,'saved')}}
  const getPage=result=>resolveScope({...page,result}).run
  const raw={artifact_sha256:sha(21),effect_evidence:{run_id:'saved'}}
  assert.deepEqual(getPage(raw),{run_id:'saved',relation:'unknown'})
  assert.deepEqual(getPage({...raw,effect_evidence:{run_id:'saved',scope:'one_saved_example'}}),getPage(raw))
  assert.equal(getPage({effect_evidence:{run_id:'saved'}}),undefined)
  assert.equal(getPage({...raw,run_id:'other'}),undefined)
  assert.equal(getPage({...raw,effect_evidence:{run_id:'other'}}),undefined)
  assert.equal(getPage({artifact_sha256:sha(21)}),undefined)
})

test('restore receipts, previews, no-ops and notes never conflate an edit with another version clock',()=>{
  const edit=(action,result,options={})=>candidate(action,result,{dispatched:true,attemptedEdit:true,
    args:{action,expected_revision:32},...options})
  for(const action of ['restore','patch','prepare','edit','receive','import']){
    assert.equal(outcome(edit(action,head(33))),'committed')
    assert.equal(outcome(edit(action,head(35))),'observed')
    assert.equal(outcome(edit(action,{...head(33),writes:false})),'observed')
    assert.equal(resolveScope(edit(action,{...head(33),writes:false},{previous:row(null,32,'primary')})).target.revision,32)
    assert.equal(outcome(edit(action,{...head(33),operation:{code:1}})),'rejected')
  }
  assert.equal(outcome(candidate('new_board',head(1),{dispatched:true})),'committed')
  assert.equal(outcome(edit('fill',head(33))),'observed')
  assert.equal(outcome(edit('fill',{...head(33),writes:true})),'committed')
  const preview=edit('fill',{...head(33),edit_status:'preview',writes:false},{previous:row(null,32,'primary')})
  assert.equal(outcome(preview),'preview')
  assert.equal(resolveScope(preview).target.revision,32)
  const unchanged=edit('patch',{...head(32),edit_status:'no_op',writes:false})
  assert.equal(outcome(unchanged),'unchanged')
  const finding=edit('assist',{...head(32),task_revision:100,writes:true},
    {args:{action:'assist',expected_revision:32,request:{name:'gs_record_finding'}}})
  assert.equal(describeOperation(finding).kind,'action')
  assert.equal(resolveScope(finding).target.revision,undefined)
  assert.equal(outcome(edit('patch',undefined,{error:{},dispatched:true})),'unknown')
  assert.equal(outcome(edit('patch',undefined,{error:{details:{writes:false}}})),'rejected')
  assert.equal(outcome(edit('import',undefined,{error:{},dispatched:false})),'not_sent')
})

test('handoff refusal, uncertainty, status, input-only review and cancellation are separate outcomes',()=>{
  const args={action:'submit',run_id:'calculation'}
  assert.equal(outcome(handoff(args,null,{error:{},dispatched:false})),'not_sent')
  assert.equal(outcome(handoff(args,null,{error:{},dispatched:true})),'unknown')
  const denied=handoff(args,{state:'review_limited',submitted:false,reason:'partial_not_authorized'})
  assert.deepEqual(describeOperation(denied),{kind:'handoff',outcome:'rejected',reason:'partial_not_authorized'})
  assert.equal(outcome(handoff(args,{state:'run_pending',submitted:false})),'not_sent')
  const receipt={...head(33),run_id:args.run_id,document_state:'waiting_for_user',calculation_state:'accepted'}
  assert.equal(outcome(handoff(args,receipt,{dispatched:true})),'acknowledged')
  assert.equal(outcome(handoff(args,receipt,{dispatched:false})),'observed')
  assert.equal(outcome(handoff({...args,action:'status'},receipt)),'observed')
  const draft=handoff({action:'draft',revision:33},{...receipt,run_id:'draft-33',draftOnly:true})
  assert.equal(resolveScope(draft).run,undefined)
  assert.equal(outcome(draft),'acknowledged')
  const cancel={name:'gs_run',args:{action:'cancel',run_id:'r'},result:{...run(11,'r'),state:'cancelling'}}
  assert.equal(outcome(cancel),'acknowledged')
  assert.equal(resolveScope(cancel).run.state,'cancelling')
})
