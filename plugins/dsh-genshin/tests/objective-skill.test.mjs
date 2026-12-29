import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {candidateGuide} from '../host/guide.mjs'
import {readSkill,registerSkill} from '../host/skill.mjs'
import {harness,head} from './draft-harness.mjs'

const views=['input_trials','objective_draft','objective_trials']
const hello={methods:['candidate.inspect','candidate.summary','candidate.progress','candidate.fill','candidate.arrange'],
  features:views.map(view=>'candidate.inspect.'+view+'.v1')}
const topic=name=>({action:'guide',request:{topic:name}})
const page='references/workflow/objective.md'

test('packaged entry and decision cards point to the same in-scope trade-offs before calculating',async()=>{
  const resources=JSON.parse(await readFile(new URL('../generated/skill/resources.json',import.meta.url),'utf8'))
  assert.equal(resources.filter(x=>x===page).length,1)
  const {content,next_offset}=await readSkill({resource:page})
  assert.equal(next_offset,null)
  assert.equal(content,await readFile(new URL('../../../skill/'+page,import.meta.url),'utf8'))
  const headings=(await readSkill({resource:page,outline:true})).matches.map(x=>x.heading)
  for(const title of ['两头排轴','配装与回能','比较与收尾'])assert.ok(headings.includes('## '+title))
  for(const resource of ['SKILL.md','references/index.md','references/workflow/index.md',
    ...['actions','loadout','closure'].map(k=>'references/workflow/focus/'+k+'.md')]){
    const doc=await readSkill({resource})
    assert.match(doc.content,/\]\([^)]*objective\.md[#)]/,resource)
  }
  assert.match(content,/末击截止.*延迟/)
  assert.match(content,/总数上界.*五件/)
  assert.match(content,/同刻.*复算/)
  assert.match(content,/修正漏算后重新建立基线/)
  assert.match(content,/失败保留原稿/)
  assert.doesNotMatch(content,/desk40|round-07|安娜丝塔夏|银昼|\.plan\.json|[A-Z]:\\/)
})

test('skill provider leads with a playable objective and leaves trial execution out of read-only instructions',async()=>{
  let mode,get
  registerSkill({skills:{registerProvider:make=>{get=make().get}}},()=>mode)
  for(mode of ['build','flow','optimize','look','review']){
    const {content}=await get()
    const direct=await readSkill({},mode)
    assert.equal(content,direct.host+'\n\n'+direct.content)
    assert.ok(content.length<=8192 && Buffer.byteLength(content)<=16*1024,mode)
    if(mode==='review'||mode==='look'){
      assert.doesNotMatch(content,/objective_trials|input_trials|new_board/)
      if(mode==='look')assert.doesNotMatch(content,/gs_candidate/)
      else assert.match(direct.host,/只读.*gs_candidate/)
      continue
    }
    const opening=direct.host.slice(0,430)
    assert.match(opening,/全队期望 DPS/)
    assert.match(opening,/只复算/)
    assert.match(opening,/末击.*等球/)
    assert.ok(opening.includes(page))
    if(mode==='flow')assert.match(opening,/flow\.overview/)
    if(mode==='optimize')assert.match(opening,/独立 document/)
  }
})

test('guide pages surface only advertised comparison requests and keep the legacy energy example',()=>{
  const full=candidateGuide(hello,{},'flow')
  const seen=new Set()
  for(const key of Object.keys(full.topics.sections)){
    const part=candidateGuide(hello,{topic:key},'flow')
    assert.ok(Buffer.byteLength(JSON.stringify(part))<=16*1024,key)
    for(const [k,v] of Object.entries(part)){
      if(k==='topic')continue
      assert.deepEqual(v,full[k])
      seen.add(k)
    }
  }
  assert.deepEqual(Object.keys(full).filter(k=>!seen.has(k)),[])
  for(const legacy of [{methods:[]},{methods:[],features:hello.features},{methods:hello.methods}]){
    const g=candidateGuide(legacy)
    for(const key of ['input_trial','input_use','objective_trials','objective_use','objective_draft','draft_use'])
      assert.equal(g[key],undefined,key)
    if(legacy.methods.length)assert.equal(g.energy_trial.request.view,'energy_trials')
  }
  const single=candidateGuide({...hello,features:[hello.features[1]]},{topic:'start'})
  assert.deepEqual(single.objective_draft,{action:'diagnostics',request:{view:'objective_draft'}})
  assert.equal(single.objective_trials,undefined)
  assert.equal(single.input_trial,undefined)
})

test('a guide read does no trial work and every suggested comparison reaches the current-input inspect route unchanged',async t=>{
  const h=await harness(t,'flow','从空白做一份拉表，按预算调副词条，前 30 秒争取全队期望伤害最高。')
  h.domain.hello=async()=>hello
  const read=name=>h.call('candidate',topic(name))
  const start=await read('start'),data=await read('data'),energy=await read('energy'),review=await read('review')
  assert.match(start.objective,/最早合法衔接/)
  assert.match(data.panel_choice,/上限不要求用满/)
  assert.match(data.objective_use,/允许调副词条.*全队固定窗口/)
  assert.match(energy.input_use,/改后绝对值/)
  assert.match(review.compare_results,/补漏后重立基线/)
  assert.deepEqual(data.input_trial,energy.input_trial)
  assert.deepEqual(data.objective_trials,review.objective_trials)
  assert.deepEqual(data.objective_trials.request,{view:'objective_trials',actor:'a',limit:3})
  assert.equal(energy.input_trial.request.include_baseline,true)
  assert.equal(h.calls.length,0)
  h.handlers['candidate.inspect']={...head,writes:false,result:{code:0,data:{}}}
  for(const args of [start.objective_draft,data.objective_trials,energy.input_trial,energy.energy_trial]){
    assert.deepEqual(Object.keys(args).sort(),['action','request'])
    assert.equal(args.request.run_id,undefined)
    await h.call('candidate',args)
    const [,method,params]=h.calls.at(-1)
    assert.equal(method,'candidate.inspect')
    assert.deepEqual(params,args)
  }
  assert.equal(h.calls.length,4)
})

test('review and plan mode neither recommend nor authorize a current-input trial',async t=>{
  for(const mode of ['review','flow']){
    const h=await harness(t,mode)
    h.domain.hello=async()=>hello
    h.plan.active=mode==='flow'
    for(const name of ['start','data','energy','review']){
      const g=await h.call('candidate',topic(name))
      for(const key of ['objective','objective_draft','panel_choice','input_trial','objective_trials','trial_scope','energy_trial'])
        assert.equal(g[key],undefined,mode+'/'+key)
    }
    for(const view of views)
      assert.equal(h.assistant.allows(h.agent,'gs_candidate',{action:'diagnostics',request:{view}}),false)
    assert.equal(h.calls.length,0)
  }
})
