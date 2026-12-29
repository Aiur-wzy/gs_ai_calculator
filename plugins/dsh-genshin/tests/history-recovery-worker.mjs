// From the repository root: node plugins/dsh-genshin/tests/history-recovery-worker.mjs <python.exe> <database>
// This uses an empty session and no archived result. The real worker validates
// malformed report requests before loading an artifact. No model or desktop.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve,sep} from 'node:path'
import {pathToFileURL} from 'node:url'
import {harness} from './draft-harness.mjs'

const [command,db]=process.argv.slice(2)
if(!command||!db)throw Error('Pass python.exe and the database')
const plugin=process.env.GS_OFFLINE_PACKAGE?pathToFileURL(resolve(process.env.GS_OFFLINE_PACKAGE)+sep):new URL('../',import.meta.url)
const {WorkerChannel}=await import(new URL('host/worker.mjs',plugin))
const provider={spawn({argv,cwd,env}){
  const child=spawn(argv[0],argv.slice(1),{cwd,env:{...process.env,...env},windowsHide:true})
  child.stderr.pipe(process.stderr)
  return {...child,done:new Promise((res,rej)=>child.once('error',rej).once('exit',res)),terminate:()=>child.kill()}
}}
const root=await mkdtemp(join(tmpdir(),'gs-recovery-'))
const cleanup=[],counts={cases:0,workerReads:0,localRejections:0,workerRejections:0,lookups:0,structuredErrors:0}
let worker
try {
  worker=new WorkerChannel(provider,{command:resolve(command),
    args:['-B','-m','genshin_app.dsh_plugin_worker','--immutable-database'],
    cwd:process.cwd(),database:resolve(db),stateDir:join(root,'db'),pythonPath:resolve('src')})
  const hello=await worker.request('runtime.hello',{})
  const {scope_id}=await worker.request('domain.bind',{session_id:'demo'})
  const h=await harness({after:f=>cleanup.push(f)},'review','只读复查历史稿',plugin)
  h.domain.hello=async()=>hello
  h.domain.diagnosticCapabilities=()=>hello
  h.domain.request=async(session,method,params,operation,signal)=>{
    assert.equal(session,'demo')
    assert.equal(operation,undefined)
    assert.ok(['data.query','artifact.review','candidate.inspect'].includes(method))
    counts.workerReads++
    return worker.request(method,params,scope_id,operation,signal)
  }
  async function check(name,args,code,match){
    const before=counts.workerReads
    const call=h.call(name,args)
    if(code==='ok'||code==='structured'){
      const result=await call
      if(code==='structured'){
        assert.equal(result.code,1)
        assert.equal(result.request_guide.action,args.request.action)
        counts.structuredErrors++
      }else{
        if(args.view==='search')assert.equal(result.q,args.q)
        else assert.equal(result.action,args.request.action)
        counts.lookups++
      }
    }else{
      await assert.rejects(call,error=>{
        assert.equal(error.code,code==='local'?undefined:code)
        assert.match(error.message,match)
        return true
      })
      if(code==='local')counts.localRejections++
      else counts.workerRejections++
    }
    assert.equal(counts.workerReads-before,code==='local'?0:1)
    counts.cases++
  }
  const query=(view,request,match,code='invalid_request')=>check('query_data',{view,request},code,match)
  await query('search',{q:'示意'},/顶层 q/)
  await check('query_data',{view:'search',q:'示意'},'ok')
  await query('energy_origins',{character_id:1},/character_id.*constellation/)
  await query('attack_origins',{character_id:1,constellation:8},/0 至 6/)
  await query('counter_origins',{character_id:1,constellation:1,page:2},/next_request.*offset/)
  await query('character_input',{character_id:1},/request.db_character_id/)
  await query('character_appendices',{id:1},/character_id.*version_line.*next_request/)
  const action='attack_metadata_profile'
  await query('runtime_guide',{action,character_id:1},/只查写法.*runtime/,'local')
  await check('query_data',{view:'runtime_guide',request:{action}},'ok')
  await check('query_data',{view:'runtime',request:{action,params:{character_id:1}}},'structured')
  await query('context_summary',{skills:[1]},/sections/,'local')
  await query('registry',{zone:'invalid'},/registry.zones/)
  await query('reaction_profiles',{action:'test'},/request.reaction_type/)
  for(const [request,pattern] of [
    [{view:'hit_matches',filters:{character:'a'}},/diagnostics.*hit_matches.*64/],
    [{view:'buff_coverage',filters:{owner:'a'}},/diagnostics.*buff_coverage.*owner/],
    [{view:'reaction_window',limit:50},/diagnostics.*reaction_window.*只查实录/],
    [{view:'elemental'},/elemental\/trace.*mechanics_trace/],
    [{view:'energy_hit_timing'},/action_owner.*trigger_character.*event_type/],
    [{view:'mechanic_review'},/最新实算.*diagnostics/],
    [{view:'revision_review'},/最新实算.*diagnostics/],
    [{view:'icd_groups',limit:120},/当前稿.*\/plan/],
    [{view:'reaction_window',run_id:'different'},/核对原文档.*顶层 run_id/],
    [{view:'hits',limit:201},/limit.*200.*request.filters/],
    [{view:'hits',start:2,end:5},/request.filters.*不含 end/],
  ])await check('review_result',{run_id:'example',request},'invalid_review_input',pattern)
  for(const [request,pattern,code='invalid_request'] of [
    [{view:'icd_groups',run_id:'example'},/当前稿.*原输入/,'invalid_diagnostic_query'],
    [{view:'application_review',limit:1},/不分页/],
    [{view:'buff_groups',limit:120},/limit.*64.*next_offset/],
    [{view:'hit_groups',limit:120},/limit.*64.*next_offset/],
    [{view:'reaction_window',limit:80},/仅可观察/,'local'],
    [{view:'hit_matches',run_id:'bad\u00a0name'},/核对.*运行编号/],
  ])await check('candidate',{action:'diagnostics',request},code,pattern)
  console.log(JSON.stringify(counts))
}finally{
  await worker?.close()
  for(const fn of cleanup.reverse())await fn()
  await rm(root,{recursive:true,force:true})
}
