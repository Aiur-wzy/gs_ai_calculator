// A/B probe for a missing optional history view. No model, game, worker,
// or desktop. Run against a local package root or the source checkout.
import {pathToFileURL} from 'node:url'
import {resolve,sep} from 'node:path'
import {head,run,harness} from './draft-harness.mjs'

const root=process.argv[2]?pathToFileURL(resolve(process.argv[2])+sep):new URL('../',import.meta.url)
const after=[]
try {
  const h=await harness({after:fn=>after.push(fn)},'flow','请从空白拉表，按前 35 秒汇报结果。',root)
  h.agent.status='running'
  const hello={methods:['run.get','candidate.progress','candidate.preflight','candidate.inspect'],
    features:['candidate.inspect.mechanic_review.v1']}
  h.domain.hello=async()=>hello
  h.domain.runtimeIdentity=()=>hello
  h.handlers['candidate.preflight']={...head,preflight:{checks:{
    action_timing:{status:'passed'},declared_energy:{status:'passed'}}}}
  h.handlers['candidate.progress']={...head,run:{...run('r'),can_accept:true,calculation_currency:'current'},
    execution:{hit_count:90,report_end:35,energy:{}},input:{resonance:{check:{cryo:true}}}}
  h.handlers['candidate.inspect']={...head,run_id:'r',matches_current_revision:true,writes:false,
    source:'saved_calculation',result:{code:0,data:{view:'mechanic_review',authority:'recorded_leads_only'}}}
  await h.submit()
  const view=(await h.get()).flow
  const begin=h.calls.length
  let result
  for(let i=0;i<3;i++)result=await h.call('candidate',{action:'progress'})
  const calls=h.calls.slice(begin).map(x=>x[1])
  console.log(JSON.stringify({first:view.missing,after:result.flow.missing,checks:result.flow.checks,
    progressRequests:3,workerReads:calls.length,extraReads:calls.length-3,calls}))
} finally {
  for(const fn of after.reverse())await fn()
}
