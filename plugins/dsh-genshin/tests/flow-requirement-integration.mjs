// Real local WorkerChannel and registered tools. No DSH, installed profile or external model.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {WorkerChannel} from '../host/worker.mjs'
import {harness} from './draft-harness.mjs'
import {team,segments} from './flow-blank-input.mjs'

const [command='python',db=join(process.env.GENSHIN_TEST_ACCEPTED_DATA_DIR??'data','genshin.db')]=process.argv.slice(2)
const root=await mkdtemp(join(tmpdir(),'flow-requirement-'))
const provider={spawn({argv,cwd,env}){
  const child=spawn(argv[0],argv.slice(1),{cwd,env:{...process.env,...env},windowsHide:true})
  child.stderr.pipe(process.stderr)
  return {...child,done:new Promise((res,rej)=>child.once('error',rej).once('exit',res)),terminate:()=>child.kill()}
}}
const worker=new WorkerChannel(provider,{command,args:['-B','-m','genshin_app.dsh_plugin_worker','--immutable-database'],
  cwd:process.cwd(),database:resolve(db),stateDir:join(root,'state'),pythonPath:resolve('src')})
const clean=[], audit=[]
const size=value=>Buffer.byteLength(JSON.stringify(value))
const flags={actions:true,sources:false,impact:false}

try {
  const hello=await worker.request('runtime.hello',{})
  const {scope_id}=await worker.request('domain.bind',{session_id:'demo'})
  const h=await harness({after:fn=>clean.push(fn)},'flow',
    '请从空白做拉表计算。第一招战技后、第一次换人前，必须有三段普通攻击。',undefined,
    {evidence:false},flags)
  h.agent.status='running'
  const domain=h.domain
  domain.runtimeIdentity=()=>hello
  domain.diagnosticCapabilities=()=>hello
  domain.hello=async()=>hello
  domain.observesDelivery=true
  domain.request=async(session,method,params,op,signal,delivery)=>{
    assert.equal(session,'demo')
    assert.ok(!method.startsWith('run.'))
    if(params.pilot_topics){
      assert.equal(method,'candidate.progress')
      assert.deepEqual(params.pilot_topics,['requirements'])
      assert.equal(op,undefined)
      assert.ok(params.user_turns?.length)
    }
    if(method==='candidate.inspect'){
      assert.equal(params.request.anchor,undefined)
      assert.equal(params.expected_revision,undefined)
      assert.equal(params.expected_task_revision,undefined)
    }
    const result=await worker.request(method,params,scope_id,op,signal,delivery)
    const item={method,internal:!!params.pilot_topics,candidate:result.pilot_facts?.requirements?.reason}
    audit.push(item)
    if(process.env.GS_REQUIREMENT_DEBUG)console.error(item)
    return result
  }
  const call=async args=>{
    const reply=await h.call('candidate',structuredClone(args))
    assert.doesNotMatch(JSON.stringify(reply),/"pilot_(?:facts|topics)":/)
    if(process.env.GS_REQUIREMENT_DEBUG)console.error(args.action,Object.keys(reply),reply.assistance?.hint?.kind,
      reply.revision,reply.task_revision,size(reply))
    return reply
  }
  const task=await call({action:'task'})
  const [source]=task.action_sources
  assert.equal(source.status,'verified')
  const guide=await call({action:'guide',request:{topic:'start'}})
  const {record,example}=guide.pilots.requirements
  const created=await call({action:'new_board',expected_revision:0})
  const arranged=await call({action:'arrange',expected_revision:created.revision,request:{team,duration:40}})
  const board=await call({action:'arrange',expected_revision:arranged.revision,request:{segments:segments()}})
  const baseline=await call({action:'progress',expected_revision:board.revision})
  assert.equal(baseline.task_revision,0)
  const page=await call({action:'read',expected_revision:board.revision,request:{pointer:'/actions',limit:2}})
  const [left,right]=page.items.map(x=>x.value)
  assert.equal(right.action_type_id,'action.switch')
  // Replace only the placeholders and current versions in the actual guide object.
  record.expected_revision=board.revision
  record.expected_task_revision=baseline.task_revision
  const scope=record.request.arguments.record.expectation.action_scope
  scope.sources[0].key=source.key
  scope.through=source.turn
  scope.between.left=left.id
  scope.between.right=right.id
  scope.items[0].actor=left.character
  const preview=await call({...record,preview:true})
  assert.equal(preview.writes,false)
  const wrote=await call(record)
  assert.equal(wrote.task_revision,1)
  assert.equal(wrote.revision,board.revision)
  const n=audit.length
  const hinted=await call({action:'progress',expected_revision:board.revision})
  assert.equal(audit.length-n,1)
  assert.equal(audit.at(-1).candidate,'missing_declaration')
  const hint=hinted.assistance?.hint
  assert.equal(hint?.kind,'actions')
  assert.equal(hint?.state,'check')
  assert.equal(hint?.read.tool,'gs_candidate')
  assert.equal(hint.read.args.expected_task_revision,1)
  assert.ok(size(hinted)<=32768)
  const follow=await call(hint.read.args)
  const [line]=follow.result.data.items
  assert.equal(line.facts.reason,'missing_declaration')
  assert.equal(line.facts.source_status,'verified')
  example.expected_revision=board.revision
  const manual=await call(example)
  assert.equal(manual.result.data.items[0].facts.requirement_id,record.request.arguments.record.id)
  const duplicate=await call({action:'progress',expected_revision:board.revision})
  assert.equal(duplicate.assistance?.hint,undefined)
  // An amended requirement has enough entries to exercise item pagination.
  const second=structuredClone(record)
  second.expected_task_revision=1
  const revision=second.request.arguments.record
  revision.supersedes=[revision.id]
  revision.id='next'
  revision.expectation.action_scope.items.push({actor:left.character,op:'action.dash'})
  const secondReceipt=await call(second)
  assert.equal(secondReceipt.task_revision,2)
  await assert.rejects(call(hint.read.args))
  const selection={...example,request:{...example.request,limit:1,requirement_id:'next'}}
  const first=await call(selection)
  const next=first.result.data.next
  assert.equal(next.request.offset,1)
  assert.equal(next.expected_task_revision,2)
  assert.match(next.request.anchor,/^[a-f0-9]{64}$/)
  const last=await call(next)
  assert.equal(last.result.data.items[0].facts.item,1)
  assert.equal(last.result.data.next,undefined)
  await assert.rejects(call({...next,request:{...next.request,anchor:'0'.repeat(64)}}))
  await h.turn(2,'继续，改成第一招后可以直接换人。')
  await assert.rejects(call(next))
  const refreshed=await call(selection)
  assert.equal(refreshed.result.data.items[0].state,'unknown')
  assert.equal(refreshed.result.data.items[0].facts.source_status,'updated')
  assert.equal((await call({action:'progress'})).assistance?.hint,undefined)
  console.log(JSON.stringify({mode:'flow',flags,previous_evidence:false,
    source:source.status,record_from_guide:true,preview_writes:preview.writes,revision:wrote.revision,
    task_revision:wrote.task_revision,active_hint:hint.state,active_bytes:size(hint),
    response_bytes:size(hinted),duplicate_suppressed:true,follow:line.facts.reason,pages:2,
    changed_turn:'unknown',requests:audit.length,topic_calls:audit.filter(r=>r.internal).length,
    short_facts:audit.filter(r=>r.candidate).length}))
} finally {
  await worker.close()
  for(const fn of clean.reverse())await fn()
  await rm(root,{recursive:true,force:true})
}
