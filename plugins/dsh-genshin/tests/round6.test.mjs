import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { candidateGuide } from '../host/guide.mjs'
import { readSkill } from '../host/skill.mjs'
import { panelHint } from '../host/panel-hints.mjs'
import { toolAdvice } from '../host/workflow.mjs'
import { registerTools } from '../host/tools.mjs'
import { workedExamples, exampleDirectory } from '../scripts/worked-examples.mjs'

const source=fileURLToPath(new URL('../../../skill/',import.meta.url))
const path=exampleDirectory+'/'
const features=['candidate.inspect.mechanic_review.v1','candidate.inspect.revision_review.v1']
test('review sessions always request original observations even if the caller asks for cooldown projections',async()=>{
  const defs=new Map()
  let observed
  const assistant={
    add:d=>defs.set(d.name,d),assert:()=>({version:1}),readingMode:()=> 'review',
    update(){},supplement(){},status:()=>({version:1,mode:'review'})
  }
  registerTools({inject(){}},{hello:async()=>({methods:['candidate.inspect'],features}),
    async request(session,method,params,op) {
      assert.equal(method,'candidate.inspect')
      assert.equal(op,undefined)
      observed=params.request
      return {writes:false,result:{code:0,data:{view:'mechanic_review'}}}
    }},assistant)
  const request={view:'mechanic_review',recorded_only:false}
  await defs.get('gs_candidate').execute({action:'diagnostics',request},{agent:{id:'reader'},callId:'t'})
  assert.equal(observed.recorded_only,true)
  assert.equal(request.recorded_only,false)
})
test('mode and capabilities determine diagnostic requests independently',()=>{
  for(const mode of ['build','review']){
    const old=candidateGuide({methods:['candidate.inspect']},{topic:'review'},mode)
    assert.equal(old.mechanic_review,undefined)
    assert.equal(old.revision_review,undefined)
    const guide=candidateGuide({methods:['candidate.inspect'],features},{topic:'review'},mode)
    for(const view of ['mechanic_review','revision_review'])
      assert.deepEqual(guide[view],{action:'diagnostics',request:{view}})
    assert.equal(guide.worked_examples.resource,path+'index.md')
    assert.equal(candidateGuide({methods:[],features},{topic:'review'},mode).revision_review,undefined)
  }
})
test('illustrations are opt-in and unavailable in ordinary rule searches',async()=>{
  const pages=await workedExamples(source)
  assert.deepEqual([...pages.keys()].sort(),['ayaka.md','diluc.md','flins.md','index.md','nefer.md','sandrone.md'])
  for(const [file,text] of pages) {
    const resource=path+file
    assert.equal((await readSkill({resource})).content,text)
    assert.doesNotMatch(text,/安娜|[A-Za-z]:\\|\.plan\.json/)
    assert.ok((await readSkill({resource,outline:true})).matches.length>0)
  }
  for(const resource of ['references','references/workflow']){
    const broad=await readSkill({resource,find:'7.445 秒撕咬'})
    assert.equal(broad.matches.length,0)
  }
  const hits=await readSkill({resource:exampleDirectory,find:'7.445 秒撕咬'})
  assert.equal(hits.matches[0].resource,path+'sandrone.md')
  await assert.rejects(readSkill({resource:path+'plan.json'}),/not_found/)
  assert.match((await readSkill()).host,/workflow\/examples\/index/)
})
test('explicit study exclusions omit both bodies and links, including when preparing another build',async()=>{
  const subset=await workedExamples(source,['sandrone','ayaka'])
  assert.ok(!subset.has('sandrone.md')&&!subset.has('ayaka.md'))
  assert.doesNotMatch(subset.get('index.md'),/ayaka\.md|sandrone\.md|木偶星超导/)
  assert.ok((await workedExamples(source)).has('sandrone.md'))
  await assert.rejects(workedExamples(source,['typo']),/Unknown example/)
})
test('show the roll distribution ceiling and preserve the theoretical case',()=>{
  const issue={code:'initial_line_capacity_exceeded',requested:42,initial_upper_bound:13,upgrade_upper_bound:25,maximum:38}
  const hint=panelHint({},{roll_feasibility:{status:'infeasible',issues:[issue]}})
  assert.match(hint,/42.*38.*13.*25.*理论面板/)
  assert.doesNotMatch(panelHint({},{roll_feasibility:{status:'bounds_passed'}}),/容量不足/)
})
test('attach next checks only to the active revision and run',()=>{
  const entry={primary:{document:null,revision:4,run:'active'},planning:()=>false}
  const progress={revision:4,input:{resonance:{}},run:{run_id:'active',calculation_currency:'current'},
    review_focus:{run_id:'active',available_views:['mechanic_review','revision_review'],level_slots:[{}]}}
  const hint=()=>toolAdvice(entry,'gs_candidate',{action:'progress'},progress)?.suggestion??''
  assert.match(hint(),/level_slots.*mechanic_review.*revision_review/)
  progress.review_focus.run_id='old'
  assert.doesNotMatch(hint(),/mechanic_review|revision_review/)
  progress.review_focus.run_id='active'
  entry.primary.submitted=true
  assert.doesNotMatch(hint(),/mechanic_review|revision_review/)
})
