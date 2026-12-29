import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const sha='a'.repeat(64)
const head={revision:7,input_sha256:sha}
const saved={expected_revision:7,input_sha256:sha}
const run=(run_id,state='settled')=>({run_id,input_revision:7,input_sha256:sha,state,
  sequence:state==='queued'?1:3,calculation_status:'complete',qualification:{can_accept:true},
  receipt:{revision:4,result_fingerprint:'c'.repeat(64)},summary:{reported_hits:0}})
const summary=id=>({...head,recent_runs:[{run_id:id,state:'settled',sha,same_input_bytes:true,matches_current_revision:true}]})

async function harness(t,mode='guided',request,plugin=new URL('../',import.meta.url),flowSupport,flowPilots,flowStudy) {
  const {createAssistant}=await import(new URL('host/assistant.mjs',plugin))
  const {registerTools}=await import(new URL('host/tools.mjs',plugin))
  const root=await mkdtemp(join(tmpdir(),'gs-check-'))
  const defs=new Map(), hooks={},created=[],cleanup=[],calls=[]
  let command,id=0,policy,work
  const plan={active:false}
  const ctx={get:k=>k==='planMode'?{get:()=>plan}:undefined,tools:{guard(){}},inject([key],fn){
    if(key==='commands')fn({commands:{register(cmd){command=cmd}}})
    if(key==='systemPrompt')fn({systemPrompt:{context(item){
      if(item.name==='genshin:assistant-mode')policy=item
      if(item.name==='genshin:official-work')work=item
    }}})
  },
    on(key,f){if(key==='agent/created')created.push(f)},effect:f=>cleanup.push(f())}
  const agent={id:'demo',status:'idle',session:{header:{}},ctx:{
    inject(){return ()=>{}},effect(){},on(key,f,opts){if(opts?.prepend || !hooks[key])hooks[key]=f;return ()=>{}},
    tools:{register(def){defs.set(def.name,def);return ()=>defs.delete(def.name)}}}}
  const handlers={'candidate.change':head,'run.submit':run('r','queued'),'run.get':run('r'),'candidate.summary':summary('r')}
  const domain={hello:async()=>({methods:['candidate.summary','candidate.progress']}),async request(...params){
    calls.push(params)
    const h=handlers[params[1]]
    assert.ok(h,params[1])
    return typeof h==='function'?h(...params):h
  }}
  // Passing a host configuration exercises the same defaults as a real
  // install. String modes keep the individual experimental flags explicit.
  const options=typeof mode==='object'
    ? (await import(new URL('host.mjs',plugin))).assistantOptions(mode)
    : {defaultMode:mode,flowSupport,flowPilots,flowStudy}
  const assistant=createAssistant(ctx,domain,root,options)
  registerTools(ctx,domain,assistant)
  assistant.mount()
  for(const f of created)await f({agent})
  t.after(async()=>{for(const f of cleanup.reverse())f();await rm(root,{recursive:true,force:true})})
  const turn=(turn,text='从空白做一套拉表计算')=>hooks['agent/pre-step']({turn,step:0,
    messages:[{id:String(turn),source:{kind:'user'},content:[{type:'text',text}]}]},async()=>{})
  await turn(1,request)
  const call=(name,args,signal)=>defs.get('gs_'+name).execute(args,{agent,callId:'c'+(++id),signal})
  const submit=async (document)=>{
    const doc=document?{document}:{}
    await call('candidate',{...doc,action:'new_plan',expected_revision:0})
    return call('calculate',{...doc,...saved})
  }
  const get=(id='r',sig)=>call('run',{action:'get',run_id:id,wait_ms:0},sig)
  return {agent,handlers,assistant,call,turn,submit,get,domain,calls,plan,policy:()=>policy.text({scope:agent}),
    work:()=>work.text({scope:agent}),reads:()=>calls.filter(c=>c[1]==='candidate.summary'),
    status:()=>assistant.status(agent.id),switchTo:rawInput=>command.handler({agent,rawInput})}
}

export {harness, sha, head, saved, run, summary}
