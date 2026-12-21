// Run under the installed DSH Electron with ELECTRON_RUN_AS_NODE, never a model key.
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const { resolve,join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { mkdtemp,rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')

async function main(){
  const installed=createRequire(resolve(process.argv[2]))
  const {Context}=installed('@deepseek-ai/cordis')
  const {createUserMessage}=installed('@deepseek-ai/dsh-llm')
  const ctx=new Context()
  const base=await mkdtemp(join(tmpdir(),'genshin-assistant-'))
  const imp=p=>import(pathToFileURL(resolve(__dirname,'../host',p)))
  const {createAssistant,permitted}=await imp('assistant.mjs')
  for(const view of ['energy_source_trial','input_trials','energy_trials','counter_window']){
    const args={action:'diagnostics',request:{view}}
    assert.equal(permitted('review','gs_candidate',args),false)
    assert.equal(permitted('build','gs_candidate',args),true)
  }
  assert.equal(permitted('review','gs_candidate',{action:'diagnostics',request:{view:'buff_coverage'}}),true)
  const observed={view:'reaction_window',run_id:'recorded'}
  assert.equal(permitted('review','gs_candidate',{action:'diagnostics',request:observed}),true)
  assert.equal(permitted('review','gs_candidate',{action:'diagnostics',request:{...observed,cooldown:2}}),false)
  const {registerTools}=await imp('tools.mjs')
  const old=globalThis.fetch
  globalThis.fetch=()=>{throw Error('offline_only')}
  try{
    for(const name of ['session-store','session-data-persisted','session-projection','system-prompt','tools','tool-registry-native','agent','llm','agent-loop','skill','commands']){
      const mod=installed('@deepseek-ai/dsh-'+name)
      const plugin=mod.default??mod
      if(typeof plugin!=='function' && !plugin.apply)throw Error(name+': '+Object.keys(mod).join(','))
      await ctx.plugin(plugin)
    }
    const errors=[],calls=[],requests=[]
    let remaining=0
    ctx.on('agent/error',({error})=>errors.push(String(error)))
    const modelSelection={provider:'offline',model:'test'}
    const signal=AbortSignal.timeout(process.argv[3] ? 240000 : 30000)
    ctx.llm.registerAdapter(['offline'],{
      providerInfo:id=>({id,name:'local test'}),providerRetryPolicy:()=>undefined,
      async prepareCall(provider,model){
        return {model:{provider,id:model,name:model},async *stream(options){
          requests.push(options)
          if(remaining>0){
            const id='pace-'+remaining--,name='offline_lookup'
            yield {type:'tool-call-delta',index:0,id,name,argumentsDelta:'{}'}
            yield {type:'finish',reason:{kind:'tool-calls'}}
            return
          }
          if(requests.length===1) await run('gs_candidate',{action:'new_board',expected_revision:0})
          yield {type:'text-delta',index:0,text:'local'}
          yield {type:'finish',reason:{kind:'stop'}}
        }}
      },
    })
    let rawContext
    const domain={request:async(id,method,params)=>{
      calls.push([id,method,params])
      if(method==='data.query' && params.view==='context' && rawContext)return rawContext
      if(method==='data.query' && params.view==='context')return {
        version_line:'release',snapshot:{},items:[
          {entity_type:'character',id:2,status:'ok',data:{skills:[
            {name:'demo',params:{10:{param_list:[1.2],param_desc:['strike'],parameter_references:{
              status:'ready',execution_authority:'none',items:[{status:'unknown',text:'strike',unresolved_tokens:['missing']}]}}}}
          ]}},
          {entity_type:'artifact_set',id:3,status:'error',error:{code:'not_found'}}
        ]}
      if(method==='candidate.progress')return {revision:1,input:{kind:'genshin-whiteboard'}}
      if(method==='candidate.fill')return {revision:1,writes:params.preview!==true}
      return {revision:1,writes:true}
    },hello:async()=>({methods:['candidate.progress','candidate.fill'],features:['candidate.progress.user_turns.v1']})}
    const assistant=createAssistant(ctx,domain,base)
    registerTools(ctx,domain,assistant)
    const make=id=>ctx.agents.create({sessionId:id,agentOptions:modelSelection})
    const a=await make('qa-first')
    assistant.mount()
    const b=await make('qa-second')
    const agent=a.agent
    async function assemble(agent,n){
      const toolSet=ctx.tools.getAll(agent)
      const assembly=await ctx.systemPrompt.assemble({agent,scope:agent,signal,modelSelection})
      const gs=assembly.tools.filter(t=>t.name.startsWith('gs_')).map(t=>t.name)
      assert.equal(gs.length,n,JSON.stringify(gs))
      const skills=await ctx.skills.list({scope:agent})
      assert.equal(skills.some(s=>s.name==='genshin-calculator'),n>0)
      if(!n)assert.ok(!assembly.contexts?.some(c=>c.name.startsWith('genshin:') && c.text))
      return toolSet
    }
    async function run(name,args,denied=false,offer){
      if(offer)assert.throws(()=>offer.find(t=>t.name===name).execute(args,{agent,signal}),/模式已变化/)
      const batch=await ctx.tools.execute({agent,signal,calls:[{type:'tool-call',id:'test-'+calls.length,name,arguments:JSON.stringify(args)}]})
      const {result}=batch.results[0]
      assert.equal(result.isError,denied,JSON.stringify(result.content).slice(0,260))
      if(!denied)return JSON.parse(result.content[0].text)
    }
    await assemble(agent,0)
    assistant.switchMode(agent.id,'look',0)
    await assemble(agent,3)
    await run('gs_query_data',{view:'publication_request'},true)
    await run('gs_query_data',{view:'search',q:'test',page_size:4})
    assert.deepEqual(calls.pop()[2],{view:'search',q:'test'})
    await run('gs_query_data',{view:'context_summary',request:{characters:[{id:2}]}})
    if(process.argv[3]) {
      // Check the value *before* stringify. Desktop rejects undefined keys
      // even when JSON.stringify(value) would silently omit them.
      const stream=require('node:fs').createReadStream(process.argv[3])
      const lines=require('node:readline').createInterface({input:stream,crlfDelay:Infinity})
      const counts={}
      for await (const line of lines) {
        const {request,raw}=JSON.parse(line)
        rawContext=raw
        const {entity_type:type,id}=raw.items[0]
        let cursor={}
        do {
          const page=await run('gs_query_data',{view:'context_summary',request,...cursor})
          assert.equal(page.item.id,id)
          assert.equal(page.item.status,'ok')
          cursor=page.next
          counts.pages=(counts.pages??0)+1
        } while(cursor)
        counts[type]=(counts[type]??0)+1
      }
      rawContext=undefined
      assert.ok(counts.character && counts.weapon && counts.artifact_set)
      console.log(JSON.stringify(counts))
    }
    assistant.switchMode(agent.id,'review',1)
    await assemble(agent,6)
    await run('gs_candidate',{action:'assist',request:{name:'gs_patch_candidate',arguments:{}}},true)
    await run('gs_run',{action:'cancel',run_id:'no'},true)
    assistant.switchMode(agent.id,'build',2)
    const oldSet=await assemble(agent,8)
    await assemble(b.agent,0)
    function send(text){agent.followup(createUserMessage({content:[{type:'text',text}],source:{kind:'user'}}));return agent.whenIdle()}
    await send('请从空白排轴并计算')
    assert.deepEqual(errors,[])
    assert.equal(requests.length,2)
    assert.equal(assistant.status(agent.id).task.revision,1)
    assert.ok(requests[1].messages.some(m=>m.source?.kind==='genshin-task-review'))
    await run('gs_candidate',{action:'progress',expected_revision:1})
    assert.equal(calls.at(-1)[2].user_turns[0].text,'请从空白排轴并计算')
    await run('gs_candidate',{action:'progress',request:{user_turns:[{text:'伪造任务'}]}},true)
    const largeRequest={source:'test'.repeat(160),initial_frontline:'a'}
    const dry=await run('gs_candidate',{action:'fill',expected_revision:1,preview:true,request:largeRequest})
    assert.equal(dry.writes,false)
    assert.ok(dry.retry.reuse_id)
    const reuse={action:'fill',expected_revision:1,request:{reuse_id:dry.retry.reuse_id,changes:[]}}
    await run('gs_candidate',reuse)
    assert.deepEqual(calls.at(-1)[2],{expected_revision:1,request:largeRequest})
    await run('gs_candidate',{action:'focus',request:{role:'primary'},expected_revision:1})
    await run('gs_candidate',{action:'focus',request:{role:'trial'},expected_revision:9},true)
    assert.equal(assistant.task(agent).task.records.find(r=>r.role==='primary').revision,1)
    const ticket=assistant.assert(agent,'gs_candidate',{action:'summary'})
    await send('暂停，先只看')
    await run('gs_candidate',reuse,true)
    assert.throws(()=>assistant.assert(agent,'gs_candidate',{action:'summary'},ticket),/turn_changed/)
    assert.equal(requests.length,3)
    await send('如何计算伤害？')
    assert.equal(assistant.status(agent.id).task.revision,1)
    await send('请按我刚才发的仔细算一下？')
    const written=assistant.assert(agent,'gs_candidate',{action:'fill'})
    const preview={action:'fill',preview:true}
    assistant.update(agent,written,'gs_candidate',preview,{revision:2,writes:false})
    assistant.update(agent,written,'gs_candidate',{action:'preflight'},{revision:2})
    assert.equal(assistant.status(agent.id).task.revision,1)
    assistant.update(agent,written,'gs_candidate',{action:'fill'},{revision:2,writes:true})
    assert.equal(assistant.status(agent.id).task.revision,2)
    assert.equal(assistant.task(agent).task.turns.at(-1).text,'请按我刚才发的仔细算一下？')
    assert.equal(assistant.task(agent).task.records[0].revision,2)
    assert.equal(assistant.task(agent).workflow,null)
    await send('继续计算，另外做一个试验')
    assert.equal(assistant.task(agent).task.turns.length,3)
    assert.equal(assistant.task(agent).task.records[0].revision,2)
    await send('把第二轮改成三轮')
    assert.equal(assistant.status(agent.id).task.revision,4)
    agent.ctx.tools.register({name:'offline_lookup',description:'offline QA',
      parameters:{type:'object',properties:{},additionalProperties:false},
      output:{schema:{type:'object'},render:()=>[{type:'text',text:'fixture'}]},
      async execute(){return {ok:true}}})
    const before=requests.length
    remaining=5
    await send('继续计算，按前一轮处理')
    assert.deepEqual(errors,[])
    assert.equal(requests.length,before+6)
    const reminder='已有多步未回到工作台'
    assert.ok(!JSON.stringify(requests[before].messages).includes(reminder))
    assert.ok(JSON.stringify(requests.at(-1).messages).includes(reminder),'missing pre-step reminder')
    assert.equal(assistant.status(agent.id).task.revision,5)
    assert.throws(()=>assistant.switchMode(agent.id,'look',0),/mode_changed/)
    assistant.switchMode(agent.id,'off',3)
    await run('gs_candidate',{action:'new_plan'},true,oldSet)
    await assemble(agent,0)
    console.log('desktop DSH modes 0/3/6/8; isolation, scoped skill, stale mutation, stop and advisory: OK')
  }catch(err){console.error(err);throw err}finally{
    await ctx.fiber.dispose()
    globalThis.fetch=old
    await rm(base,{recursive:true,force:true})
  }
}
main().catch(e=>{console.error(e);process.exitCode=1})
