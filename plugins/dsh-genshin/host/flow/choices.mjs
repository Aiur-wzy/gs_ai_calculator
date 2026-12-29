// Optional, read-only observations. No state here participates in the
// review gate, the authoritative task record, or an application document.
import {digest} from '../task-digest.mjs'
import {pilotParams,splitPilots} from './pilot-capture.mjs'

const fits=n=>Number.isFinite(n) && n>=0
const near=(a,b)=>fits(a) && fits(b) && Math.abs(a-b)<=1e-7*Math.max(1,a,b)
const fixed=text=>typeof text==='string' && text.length<=300
const feature=view=>'candidate.inspect.'+view+'.v1'
const draftUpdates=new Set(['arrange','prepare','restore','edit','import','receive','patch','fill','author','assist','preflight'])
const brief=n=>Number(n.toFixed(5))
function exclusions(trials) {
  if(!Array.isArray(trials) || trials.length>4)return {}
  const dropped=trials.filter(x=>x?.status==='excluded')
  if(!dropped.length)return {}
  const costs=dropped.filter(x=>x.issue==='insufficient_energy' && fits(x.shortfall?.t) &&
    fits(x.shortfall?.deficit) && x.shortfall.deficit>0)
  const first=costs[0]
  return {excluded:{count:dropped.length,energy:costs.length,other:dropped.length-costs.length,
    ...(first?{example:{trial:first.id,t:first.shortfall.t,deficit:first.shortfall.deficit}}:{})}}
}

export function draftDecision(data,aim) {
  if(data?.scope!=='declared_only' || !Array.isArray(data.facts))return
  const facts=data.facts.filter(fixed).slice(-4)
  const advice=fixed(data.guidance)?data.guidance:undefined
  if(!facts.length && !advice)return
  return {scope:'declared_only',facts,...(advice?{guidance:advice}:{}),
    ...(data.energy?.income_changed?{income_changed:true}:{}),
    ...(aim.timingLocked?{fixed:'保持用户给定时点。等待与接球对照仅解释代价。'}:{})}
}

// Never rank across runs or using only the trial's own notion of success.
// Refuse a different denominator, changed baseline or inconsistent winner.
export function panelDecision(data,progress,aim) {
  if(data?.contract!=='dsh-objective-trials-v1')return
  if(data.status!=='compared')return {scope:'unranked',message:fixed(data.message)?data.message:'此次比较未取得可比结果，保留当前稿。',
    ...(data.reason==='no_comparable_trial'?exclusions(data.trials):{})}
  const {baseline,best,window,trials,actor}=data
  if(!best || !baseline || !Array.isArray(trials) || trials.length>4 || !trials.length ||
     !near(window,aim.window) || !near(window,progress.end) || window<=0 ||
     !near(baseline.total_damage,progress.total) || !fixed(actor) || !actor ||
     baseline.id!=='baseline' || baseline.status!=='comparable' || best.status!=='comparable')return
  const eligible=trials.filter(x=>x?.status==='comparable')
  if(!eligible.length || [baseline,...eligible].some(x=>!fixed(x.id) || !fits(x.dps) ||
     !near(x.total_damage,window*x.dps)))return
  const rows=[baseline,...eligible]
  const winner=rows.find(x=>x.id===best.id)
  if(!winner || !near(winner.total_damage,best.total_damage) || !near(winner.dps,best.dps) ||
     rows.some(x=>x.total_damage>winner.total_damage && !near(x.total_damage,winner.total_damage)) ||
     new Set(rows.map(x=>x.id)).size!==rows.length)return
  const improved=winner!==baseline
  const {from_prop,to_prop,rolls}=best
  if(improved && (!(winner.total_damage>baseline.total_damage) || !Number.isSafeInteger(rolls) || rolls<1 ||
       from_prop!==winner.from_prop || to_prop!==winner.to_prop || rolls!==winner.rolls ||
       from_prop===to_prop || ![from_prop,to_prop].every(x=>/^FIGHT_PROP_[A-Z_]{1,60}$/u.test(x))))return
  return {scope:'conditional_team_comparison',actor,window,comparable:eligible.length,proposed:trials.length,
    baseline_dps:brief(baseline.dps),best_dps:brief(best.dps),
    ...exclusions(trials),
    ...(improved?{from_prop,to_prop,rolls,counts:best.counts,delta_dps:brief(best.dps-baseline.dps),
      ...(fixed(winner.reason)?{rationale:winner.reason}:{}),
      ...(fits(baseline.energy_recharge) && fits(best.energy_recharge) && baseline.energy_recharge!==best.energy_recharge?
        {recharge_percent:[brief(100*baseline.energy_recharge),brief(100*best.energy_recharge)]}:{})}:{}),
    guidance:improved?'只在本稿假设下更高。核对限定项、触发、逐件分配和队友联动，若适用则按建议重查面板、采用后完整复算。若仍有提升可再试相邻分配。':
      '通过核验的换法没有提高同窗全队输出。保留原分配，仍可比较有不同触发条件的方案。'}
}

// The one-shot objective_check is easy to lose while reading report pages.
// Preserve the distinction between the saved score and a possible alternative.
export function trialReminder(record) {
  const trial=record?.panelDecision,progress=record?.progress
  if(record?.summaryOnly || trial?.scope!=='conditional_team_comparison' ||
     !fits(trial.window) || !trial.window || !near(trial.window,progress?.end) ||
     !fits(progress?.total) || !fits(trial.baseline_dps) || !fits(trial.best_dps) ||
     !near(brief(progress.total/trial.window),trial.baseline_dps) || !(trial.best_dps>trial.baseline_dps) ||
     !(trial.delta_dps>0) || progress.conflict || progress.incomplete || progress.shortfall>0)return
  return '同一时段本稿 '+trial.baseline_dps+' DPS，换词条试算 '+trial.best_dps+
    ' DPS。试算沿用本稿假设，未写入。采用前需核对配装并复算。'
}

function relevant(action,result) {
  if(!draftUpdates.has(action) || result?.no_op || result?.edit_status==='preview')return false
  if(action==='arrange' && result.counts?.after?.actions===0)return false
  return action==='preflight' || result?.writes!==false
}

export function createChoices(read,stillCurrent,limits,options) {
  let history
  // Only within one live selection. Do not carry over indications of a
  // successful comparison on a restored/edited document, even with equal bytes.
  function state(r) {
    if(history?.turn!==r.turn || history?.session!==r.session || history?.runtime!==r.runtime) {
      history={turn:r.turn,session:r.session,runtime:r.runtime,samples:new Set(),recent:new Set(),silent:new Set()}
    }
    return history
  }
  async function probe(r,view,params,signal,limit,capture) {
    return read(r,signal,limit,async(hello,query)=>{
      if(!hello.methods?.includes('candidate.inspect') || !hello.features?.includes(feature(view)))return
      const request={view,...r.head,...params}
      const input=pilotParams(hello,capture,'candidate.inspect',{action:'diagnostics',request})
      const layer=splitPilots(await query('candidate.inspect',input),input,capture)
      const out=layer.body
      const data=out?.result?.data
      if(!stillCurrent(r) || out?.source!=='current_input_trial' || out.writes!==false || out.run_id!=null ||
         out.revision!==r.head.revision || out.input_sha256!==r.head.input_sha256 || out.result?.code!==0 ||
         data?.view!==view || data.acceptance_effect!=='none')return
      layer.accept?.()
      return data
    })
  }
  async function draft(r,aim,action,result,signal,capture) {
    if(!aim || options.draft===false || !relevant(action,result) || r.draftAttempted ||
       (!aim.cycle && !aim.timing && !aim.panels) || !stillCurrent(r))return
    const h=state(r)
    if(h.silent.has('draft'))return
    r.draftAttempted=true
    try{
      const data=await probe(r,'objective_draft',{window:aim.window,fps:aim.fps},signal,limits.draft??1600,capture)
      if(!data || !stillCurrent(r))return
      const item=draftDecision(data,aim)
      if(!item)return
      if(item.income_changed)h.revisit=true
      const hash=digest(item)
      if(!item.income_changed && h.recent.has(hash))return
      h.recent.add(hash)
      if(h.recent.size>6)h.recent.delete(h.recent.values().next().value)
      r.draftDecision=item
    } catch(err) {
      if(err?.name==='TimeoutError')h.silent.add('draft')
    }
  }
  async function compare(r,aim,signal) {
    if(!aim?.autoTrial || options.trials===false || r.trialAttempted || !r.verified ||
       r.checking || r.progress?.conflict || r.progress?.shortfall>0 || r.progress?.incomplete ||
       !near(r.progress?.end,aim.window) || !fits(r.progress?.total) || !stillCurrent(r))return
    const h=state(r)
    // Re-evaluate a different set of hits or effects. Merely displaying
    // another numeric total, reading a page, or resaving prose is not a trigger.
    const delta=r.changes
    const different=delta?.baseline && (delta.reactions>0 || delta.unpaired>0 || delta.refsChanged>0)
    if(h.silent.has('trial') || h.samples.has(r.head.input_sha256) ||
       h.samples.size>=3 || (h.compared && !h.revisit && !different))return
    h.samples.add(r.head.input_sha256)
    r.trialAttempted=true
    try {
      // Keep a small automatic budget including on slow machines. The shared
      // worker also runs the original input to verify the denominator.
      const data=await probe(r,'objective_trials',{window:aim.window,limit:2},signal,limits.trials??28000)
      if(!data || !stillCurrent(r))return
      const item=panelDecision(data,r.progress,aim)
      if(item?.scope==='conditional_team_comparison'){
        h.compared=true
        h.revisit=false
      }
      if(item)r.panelDecision=item
      else r.panelDecision={scope:'unranked',message:'未能将对照分数与当前实算对应，原稿保留。'}
      if(data.status==='cancelled')h.silent.add('trial')
    }catch(err){
      if(err?.name==='TimeoutError')h.silent.add('trial')
      if(stillCurrent(r))r.panelDecision={scope:'unranked',message:'可选对照未完成，原稿仍可继续核对。'}
    }
  }
  return {draft,compare,clear:()=>{history=undefined}}
}

// Normal tool data only, not interpolated into system instructions. Preserve
// pagination and higher-priority evidence when just below the tool limit.
export function attachChoice(out,delivery) {
  if(!delivery)return
  const {entry,sent}=delivery
  const item={revision:out.flow.draftRevision,...entry}
  const fits=value=>Buffer.byteLength(JSON.stringify({...out,objective_check:value}))<=32768
  if(fits(item))out.objective_check=item
  else {
    const pointer={scope:item.scope,revision:item.revision,partial:true,
      read:item.scope==='declared_only'?'objective_draft':'objective_trials'}
    if(!fits(pointer))return
    out.objective_check=pointer
  }
  sent()
}
