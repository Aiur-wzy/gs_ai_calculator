// Offline, no imported answer, no model and no user inbox. A deliberately
// incomplete fixture exercises recovery, not game balance or damage accuracy.
import assert from 'node:assert/strict'
import {team,panels,setup,segments,first,rest,source,weaponEvents,effects,hypotheticalParticles} from './flow-blank-input.mjs'

const filter={view:'reaction_window',reaction_types:['stellar_superconduct'],cooldown:5}

async function readRows(h,revision,field) {
  const rows=[]
  let next={action:'read',expected_revision:revision,request:{pointer:'/rotation_model/'+field,limit:12}}
  do {
    const page=await h.call('candidate',next)
    assert.equal(page.revision,revision)
    rows.push(...page.items)
    next=page.next
    if(next)assert.equal(next.request.offset,rows.length)
    else assert.equal(rows.length,page.total)
  } while(next)
  return rows
}

async function earlierPickup(h,revision) {
  // Move only the second switch and skill. Hit patterns already use relative
  // offsets. The four absolute spawn/credit times must follow the skill.
  const operations=[]
  for(const field of ['actions','events']){
    const rows=await readRows(h,revision,field)
    for(const {pointer,value} of rows){
      if(!['last.1.sa','last.1.ae'].includes(field==='actions'?value.id:value.action_id))continue
      for(const key of ['start','occupation_end','switch_allowed_at','t','credit_at'])
        if(Number.isFinite(value[key]))operations.push({
          op:'replace',path:pointer+'/'+key,value:+(value[key]-.35).toFixed(6)
        })
    }
  }
  assert.equal(operations.length,10)
  return operations
}

export async function fromBlank(h){
  let draft=await h.call('candidate',{action:'summary'})
  assert.equal(draft.revision,0)
  const query=(view,request)=>h.call('query_data',{view,request})
  const read=(action,request)=>h.call('candidate',{action,request,expected_revision:draft.revision})
  async function change(action,request,preview=false){
    const input={action,expected_revision:draft.revision,...(request?{request}:{})}
    if(preview){
      const check=await h.call('candidate',{...input,preview:true})
      assert.equal(check.writes,false)
      assert.equal(check.revision,draft.revision)
      if(action==='fill')input.request={reuse_id:check.retry.reuse_id,changes:[]}
    }
    const edited=await h.call('candidate',input)
    assert.equal(edited.revision,draft.revision+1)
    assert.equal(edited.flow.executionState,'active')
    assert.equal(edited.flow.calculation,'none')
    assert.equal(edited.flow.preflightGap,undefined)
    draft=edited
    return edited
  }
  async function calculate(){
    let result=await h.call('calculate',{expected_revision:draft.revision,input_sha256:draft.input_sha256})
    for(let n=0;n<24 && ['queued','running'].includes(result.state);n++)
      result=await h.call('run',{action:'get',run_id:result.run_id,wait_ms:15000})
    assert.equal(result.state,'settled')
    assert.equal(result.input_revision,draft.revision)
    assert.equal(result.input_sha256,draft.input_sha256)
    return result
  }
  async function window(run,options=filter){
    const out=await h.call('candidate',{action:'diagnostics',request:{run_id:run.run_id,...options}})
    assert.equal(out.matches_current_revision,true)
    return out.result.data
  }
  const gaps=[]
  async function interrupted(actor,at){
    const pre=await read('preflight')
    const gap=pre.flow.preflightGap
    assert.equal(gap.actor,actor)
    assert.equal(gap.t,at)
    assert.equal(gap.action,'last.1.'+actor[0]+'q')
    assert.equal(gap.provisional,false)
    assert.match(pre.flow.next,/shortfall_window/)
    const run=await calculate()
    assert.equal(run.flow.calculation,'incomplete')
    assert.equal(run.qualification.can_accept,false)
    assert.equal(run.core_review,undefined)
    assert.equal(run.flow.read.request.run_id,run.run_id)
    const page=await h.call('candidate',run.flow.read)
    assert.equal(page.flow.read,undefined)
    const summary=page.result.data
    assert.equal(summary.partial,true)
    assert.equal(summary.before_seconds,at)
    assert.equal(summary.through_seconds,undefined)
    const points=await window(run)
    assert.ok(points.items.every(x=>x.t<at))
    assert.equal(points.opportunities,4)
    assert.equal(points.acceptance_effect,'none')
    gaps.push({actor,at,deficit:gap.deficit,opportunities:points.opportunities})
    return points.items
  }

  const guide=await h.call('candidate',{action:'guide',request:{topic:'start'}})
  assert.equal(guide.flow.mode,'flow')
  assert.ok(guide.worked_examples)
  await change('new_board')
  await assert.rejects(h.call('candidate',{action:'arrange',request:{describe:true}}),
    e=>e.code==='invalid_request' && e.details?.writes===false)
  const recovered=await h.call('candidate',{action:'guide',request:{topic:'energy'}})
  assert.equal(recovered.flow.executionState,'active')
  assert.match(recovered.reaction_check,/before_seconds/)
  const board=await change('arrange',{team,duration:40},true)
  assert.match(board.flow.next,/selected_rules/)
  await h.call('read_skill',{resource:'references/workflow/examples/sandrone.md'})
  const refs=[]
  for(const request of panels){
    await query('context_summary',{characters:[{id:request.db_character_id,levels:[10,13],
      sections:['skills','talents','extra_info']}]})
    const panel=await query('panel',request)
    assert.ok(panel.panel_reference_id)
    refs.push(panel)
  }
  const qual=await query('qualification',{character_ids:team.map(x=>x.db_character_id)})
  const reaction=await query('reaction_profiles',{reaction_type:'stellar_superconduct'})
  await change('arrange',{segments:segments()},true)
  await change('prepare')
  // Keep the default last-active anchor through the first failed action.
  // It cannot have a report end yet. Later drafts use the requested end.
  const {damage_report,...opening}=setup(refs,qual,reaction.model_templates)
  await change('fill',opening)
  const intro=await change('fill',{source,actions:first},true)
  assert.equal(intro.damage_entry.scope,'new_formula_routes')
  assert.match(intro.flow.next,/damage_entry/)
  const body=await change('fill',{source,actions:rest,initial_cooldowns:'all_declared_ready'},true)
  assert.equal(body.gap_counts.check_hit_binding,undefined)
  assert.match(body.workflow.suggestion,/已有等级声明/)
  const incomplete=await read('preflight')
  assert.equal(incomplete.flow.preflightGap.provisional,true)
  assert.match(incomplete.flow.next,/effect_inventory/)
  await change('fill',{source,actions:weaponEvents})
  const required=await read('compose',{view:'effect_requirements'})
  assert.equal(required.total,required.returned)
  const bindings=effects(required.effect_requirements)
  await change('patch',{operations:[{op:'replace',path:'/effect_bindings',value:bindings}]},true)

  const original=await interrupted('alo',21.483333)
  await change('fill',{source,damage_report})
  await change('patch',{operations:await earlierPickup(h,draft.revision)},true)
  const observed=await interrupted('dan',25.2)
  assert.notEqual(observed.at(-1).t,original.at(-1).t)
  const actions=await readRows(h,draft.revision,'actions')
  assert.equal(actions.length,57)
  const starts=new Map(actions.map(({value})=>[value.id,value.start]))
  async function addIncome(items){
    await change('fill',{source:'双雷共享冷却机会，假定范围满足，每次一颗，飞行0.4秒。复算后重查。',
      actions:hypotheticalParticles(items,starts)},true)
    const pre=await read('preflight')
    assert.equal(pre.flow.preflightGap,undefined)
    assert.equal(pre.flow.energy,'passed')
    const run=await calculate()
    assert.equal(run.flow.calculation,'current')
    assert.equal(run.flow.reportEnd,40)
    assert.equal(run.flow.checks,'executed')
    assert.equal(run.qualification.can_accept,true)
    assert.equal(run.core_review.run_id,run.run_id)
    assert.equal(run.core_review.energy.checked,6)
    assert.ok(run.core_review.energy.actors.some(x=>x.deficit>0 && x.source==='手填假设'))
    assert.equal(run.core_review.damage.system,'stellar')
    return run
  }
  const repaired=await addIncome(observed)
  const full=await window(repaired)
  assert.equal(full.through_seconds,40)
  assert.equal(full.opportunities,7)
  const identity=xs=>xs.map(({t,action_id,event_id})=>[t,action_id,event_id])
  assert.deepEqual(identity(full.items.slice(0,observed.length)),identity(observed))
  const result=await addIncome(full.items.slice(observed.length))
  await assert.rejects(h.call('review_handoff',{run_id:repaired.run_id}),/flow_head_changed/)
  assert.deepEqual(identity((await window(result)).items),identity(full.items))
  assert.equal(result.summary.total_damage,repaired.summary.total_damage)
  assert.equal(result.core_review.energy.credits,18)
  const {run_id,core_review:core}=result
  const report=request=>h.call('review_result',{run_id,request})
  const hit=await report(core.damage.read)
  assert.equal(hit.items[0].event_id,core.damage.read.filters.event_id)
  const credit=await report(core.read_credit)
  assert.equal(credit.pointer,core.read_credit.pointer)
  const card=await h.call('review_handoff',{run_id})
  assert.equal(card.document_state,'waiting_for_user')
  assert.equal(card.applied,false)
  assert.equal(card.flow.phase,'deliver')
  assert.match(card.review_focus.join(' '),/手填假设/)
  const trial=result.objective_check
  if(h.assistant.modeReceipt(h.agent)?.flowSupport?.comparison && trial?.delta_dps>0){
    assert.ok(card.review_focus.some(note=>note.includes('本稿 '+trial.baseline_dps+' DPS') &&
      note.includes('试算 '+trial.best_dps+' DPS') && note.includes('未写入')))
  }
  return {gaps,actions:actions.length,hits:result.summary.reported_hits,opportunities:full.opportunities,
    credits:core.energy.credits,spends:core.energy.checked,handoff:card.document_state,applied:card.applied}
}

// Keep the confirmation callback in this test harness. No OS dialog, account
// or real user document is involved. Check the saved version in the Worker.
export async function checkSave(h,inbox){
  const cards=(await inbox.list()).items
  assert.equal(cards.length,1)
  const {ticket}=cards[0]
  const primary=h.assistant.task(h.agent).task.records.find(row=>row.role==='primary')
  const run_id=primary.run
  const status=()=>h.call('review_handoff',{action:'status',run_id})
  const current=()=>h.domain.request('demo','whiteboard.current',{})
  const pending=await status()
  assert.equal(pending.document_state,'waiting_for_user')
  assert.match(pending.flow.next,/待处理.*尚未保存/)
  assert.equal((await current()).document,null)
  assert.equal((await inbox.approve(ticket,async()=>false)).reason,'confirmation_declined')
  assert.equal((await status()).document_state,'waiting_for_user')
  assert.equal((await current()).document,null)
  assert.equal((await inbox.approve(ticket,async()=>true)).applied,true)
  assert.equal(h.status().flow.handoff,'applied')
  const saved=await status()
  assert.equal(saved.applied,true)
  assert.match(saved.flow.next,/已保存.*文档/)
  const {receipt,document}=await current()
  assert.ok(document)
  assert.equal(receipt.operation_id,ticket)
  assert.equal(receipt.run_id,run_id)
  assert.ok(pending.result_fingerprint)
  assert.equal(receipt.result_fingerprint,pending.result_fingerprint)
  assert.equal((await inbox.approve(ticket,async()=>assert.fail('already applied'))).applied,true)
  assert.equal((await current()).receipt.file_sha256,receipt.file_sha256)
  return {declineKeptPending:true,confirmed:saved.applied,reopenedSameRun:true,idempotent:true,
    conditionalScoreShown:pending.review_focus?.some(note=>note.includes('换词条试算'))??false}
}
