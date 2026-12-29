import test from 'node:test'
import assert from 'node:assert/strict'
import {summarizeContext} from '../host/data-summary.mjs'
import {candidateGuide} from '../host/guide.mjs'
import {readSkill,registerSkill} from '../host/skill.mjs'
import {permitted} from '../host/assistant.mjs'
import {registerTools} from '../host/tools.mjs'
import {operationFailure,recoveryHint,splitEvidence,withEvidence} from '../host/knowledge.mjs'
import {reviewPages} from '../host/review-pages.mjs'
import {harness as makeSession} from './draft-harness.mjs'

const bytes=value=>Buffer.byteLength(JSON.stringify(value))
const hello={methods:['candidate.inspect','candidate.arrange','candidate.preflight','artifact.review'],
  features:['candidate.inspect.hit_matches.v1','candidate.inspect.reaction_window.v1',
    'candidate.preflight.selected_rules.v1','artifact.review.effect_evidence.v1',
    'artifact.review.observations.v1','data.qualification.rule_sources.v1']}
const context=(kind,rows)=>({snapshot:{version_line:'release',upstream_commit:'x'},version_line:'release',
  items:[{entity_type:kind,id:33,status:'ok',request:{id:33},data:{[kind]:{name:'改名'},...rows}}]})
const source={desc_status:'present',desc_template:'命中后提高全队两项属性，若能量不足则额外回复。'}

test('A1 keeps a whole source with multiple uses and levels, without expanding missing pages',()=>{
  const raw=context('character',{skills:[{...source,id:5,slot:'burst',params:{6:{param_list:[1,2]},9:{param_list:[3,4]}}}],
    extra_info:[{...source,source_id:78,info_type:'inherent_skill'}],
    talents:[{...source,id:3,level:2},{...source,id:4,level:3,desc_status:'missing'}]})
  const before=structuredClone(raw), page=summarizeContext(raw)
  const items=page.rule_sources.items
  assert.equal(items.length,3)
  assert.deepEqual(items.find(i=>i.kind==='skill').parameters,['6','9'])
  assert.equal(items.find(i=>i.kind==='constellation').rank,2)
  for(const row of items)assert.equal(page.sections.find(s=>s.pointer===row.pointer).desc_template,source.desc_template)
  assert.deepEqual(raw,before)
  const large=context('character',{skills:[{...source,id:6,desc_template:'冰"'.repeat(6000)}]})
  const first=summarizeContext(large,{maxBytes:4096})
  assert.ok(first.next)
  assert.equal(first.rule_sources,undefined)
  let pagePart=first,parts=0
  while(pagePart){
    assert.equal(pagePart.rule_sources,undefined)
    parts+=pagePart.sections.filter(s=>s.json_fragment).length
    pagePart=pagePart.next && summarizeContext(large,{...pagePart.next,maxBytes:4096})
  }
  assert.ok(parts>1)
})

test('A1 preserves affix slots and set thresholds, never infers what was equipped',()=>{
  const w=summarizeContext(context('weapon',{effects:[{source_index:3,affix_group_id:73,
    refinements:[1,5].map(r=>({...source,refinement:r,affix_id:70+r}))}]}))
  assert.deepEqual(w.rule_sources.items.map(r=>[r.slot,r.group,r.rank,r.record]),[[3,73,1,71],[3,73,5,75]])
  assert.equal(w.rule_sources.items[1].pointer,'/items/0/data/effects/0/refinements/1')
  const a=summarizeContext(context('artifact_set',{effects:[{required_count:4,effect:{...source,affix_id:45}}]}))
  assert.equal(a.rule_sources.items[0].pieces,4)
  assert.equal(a.selected_rules,undefined)
})

test('all eight independent projections preserve receipts and UTF-8 limits',()=>{
  const cases=[['gs_query_data',{view:'qualification'},'rule_sources'],
    ['gs_candidate',{action:'preflight'},'selected_rules'],['gs_review_result',{},'effect_evidence']]
  const base={revision:12,input_sha256:'orig',next:{offset:7},workflow:{n:3},draft_check:{n:4}}
  for(let mask=0;mask<8;mask++)cases.forEach(([tool,args,k],i)=>{
    const original={...base,...(mask&(1<<i)?{[k]:{text:'冰\\"'}}:{})}
    const info=splitEvidence(tool,args,original)
    assert.deepEqual(info.base,base)
    assert.deepEqual(withEvidence(info.base,info),original)
  })
  const info=splitEvidence('gs_candidate',{action:'arrange'},{selected_rules:{text:'原文'.repeat(50)}})
  for(const n of [32642,32768,32800]){
    const full={...base,text:'汉字"\n'}
    full.text+='.'.repeat(n-bytes(full))
    assert.equal(bytes(full),n)
    assert.equal(withEvidence(full,info),full)
  }
  assert.deepEqual(splitEvidence('gs_candidate',{action:'read'},{selected_rules:7}),{base:{selected_rules:7}})
})

test('skill provider, direct reader and guide only give permitted instructions',async()=>{
  let mode='look',get
  registerSkill({skills:{registerProvider:make=>{get=make().get}}},()=>mode)
  assert.doesNotMatch((await get()).content,/gs_candidate|new_board|publication_request/)
  assert.doesNotMatch((await readSkill({},mode)).host,/gs_candidate|new_board|publication_request/)
  mode='review'
  assert.doesNotMatch((await get()).content,/new_board|publication_request/)
  assert.match((await readSkill({},mode)).host,/只读/)
  const guide=candidateGuide(hello,{},mode)
  assert.ok(permitted('review','gs_candidate',guide.reaction_window))
  assert.equal(guide.energy_trial,undefined)
  assert.equal(guide.start,undefined)
  assert.match(guide.reaction_check,/只看/)
  assert.ok(guide.effect_evidence && guide.selected_rules)
  assert.match(candidateGuide(hello,{topic:'energy'}).reaction_check,/40/)
  assert.equal(candidateGuide({methods:[]},{topic:'review'}).effect_evidence,undefined)
  mode='build'
  assert.match((await get()).content,/new_board/)
})

test('wrong routes preserve scope and never submit relaxed filters without user action',()=>{
  const code={code:'invalid_review_input'}
  const hint=(view,mode='review',cap=hello)=>recoveryHint(code,'gs_review_result',
    {document:'分支',run_id:'old',request:{view,limit:80,start:1}},cap,q=>permitted(mode,'gs_candidate',q))
  const read=hint('reaction_window')
  assert.match(read,/只查实录/)
  assert.doesNotMatch(read,/reaction_types/)
  const example=JSON.parse(read.split('gs_candidate ')[1].split('。')[0])
  assert.deepEqual(example,{action:'diagnostics',document:'分支',request:{view:'reaction_window',run_id:'old'}})
  assert.ok(permitted('review','gs_candidate',example))
  assert.match(hint('reaction_window','build'),/正 cooldown.*40/)
  assert.match(hint('hit_matches'),/64.*含两端.*不含终点/)
  assert.match(hint('icd_groups'),/当前稿.*原输入/)
  assert.doesNotMatch(hint('hit_matches','review',{methods:[]}),/gs_candidate/)
  assert.doesNotMatch(hint('reaction_window','look'),/gs_candidate/)
  const recovery=request=>recoveryHint({code:'invalid_reaction_window'},'gs_candidate',
    {action:'diagnostics',request},hello,()=>true)
  for(const input of [{view:'reaction_window'},{view:'reaction_window',run_id:'r'}]){
    assert.match(recovery(input),/已使用最小查询/)
    assert.doesNotMatch(recovery(input),/gs_candidate/)
    assert.match(recovery({...input,limit:80}),/gs_candidate/)
  }
  assert.equal(recoveryHint({code:'timeout'},'gs_review_result',{request:{view:'hits'}},hello,()=>true),undefined)
})

function harness(){
  const calls=[],tools=new Map(),agent={id:'unit'}
  let read,fail
  const ctx={tools:{register:d=>tools.set(d.name,d)},inject(names,callback){
    if(names.includes('systemPrompt'))callback({systemPrompt:{context:spec=>{read=spec.text}}})
  }}
  registerTools(ctx,{hello:async()=>hello,diagnosticCapabilities:()=>hello,
    async request(...args){calls.push(args);if(fail)throw fail;return {revision:2,writes:true}}})
  return {calls,note:()=>read({scope:agent}),fail:error=>{fail=error},
    send:(name,args)=>tools.get(name).execute(args,{agent,callId:'t'})}
}

test('read and preview failures do not claim a write or erase unresolved operations',async()=>{
  const h=harness()
  await h.send('gs_candidate',{action:'edit',expected_revision:1,plan:{}})
  assert.match(h.note(),/回执修订 2/)
  h.fail(Object.assign(new Error('原错误'),{code:'invalid_review_input',details:{writes:false}}))
  await assert.rejects(h.send('gs_review_result',{request:{view:'hit_matches'},run_id:'old'}),
    err=>err.code==='invalid_review_input'&&/原错误.*hit_matches/.test(err.message))
  assert.equal(h.calls.length,2)
  assert.doesNotMatch(h.note(),/写入结果待查|未提交本次改动/)
  assert.match(h.note(),/此前保存、提交和未决操作的状态不变/)
  assert.match(h.note(),/确认写入的修订为 2/)
  h.fail(new Error('断线'))
  for(const preview of [true,false]){
    await assert.rejects(h.send('gs_candidate',{action:'arrange',expected_revision:2,request:{},preview}))
    assert.match(h.note(),preview?/预览未完成/:/写入结果待查/)
  }
  await assert.rejects(h.send('gs_candidate',{action:'read',document:'other'}))
  assert.doesNotMatch(h.note(),/另有修改|确认写入的修订/)
  await assert.rejects(h.send('gs_candidate',{action:'read'}))
  assert.match(h.note(),/另有修改未取得回执/)
  assert.match(h.note(),/确认写入的修订为 2/)
  assert.doesNotMatch(operationFailure('edit',{details:{writes:false}}),/待查/)
  assert.match(operationFailure('run',{}),/gs_run/)
  assert.match(operationFailure('handoff',{}),/提交/)
})

test('batch page budgets retain the same complete pages as before',async()=>{
  const result={artifact_sha256:'a'.repeat(64),content:'x'.repeat(49000),effect_evidence:{scope:'y'.repeat(512)}}
  const page=await reviewPages({run_id:'r',request:{requests:[{view:'hits'},{}]}},async()=>result)
  assert.ok(page.pages.every(p=>p.review && !p.review.effect_evidence))
  assert.ok(result.effect_evidence)
})

test('look mode on a legacy backend does not route a long query to a hidden tool',async t=>{
  const h=await makeSession(t,'look','查技能')
  h.domain.hello=async()=>({methods:['data.query'],features:[]})
  h.handlers['data.query']={items:[{data:{very:'冰'.repeat(30000)}}]}
  const reply=await h.call('query_data',{view:'context',request:{characters:[{id:1}]}})
  assert.equal(reply.reply_page.next,undefined)
  assert.equal(reply.reply_page.context_summary,undefined)
  assert.match(reply.reply_page.message,/缩小原查询范围/)
  assert.doesNotMatch(reply.reply_page.message,/gs_candidate/)
  assert.equal(h.calls.length,1)
})

test('review tools neither offer panel edits nor tell the model to run a forbidden filter',async t=>{
  const h=await makeSession(t,'review','复查历史记录')
  h.domain.hello=async()=>({...hello,features:[...hello.features,'candidate.fill.panel_reference.v1']})
  const guide=await h.call('candidate',{action:'guide'})
  assert.equal(guide.data.panel_selection,undefined)
  assert.equal(guide.data.select,undefined)
  h.handlers['candidate.inspect']={writes:false,result:{code:0,data:{observed:{},next:'reaction_types and cooldown'}}}
  const request={view:'reaction_window',run_id:'r'}
  const reply=await h.call('candidate',{action:'diagnostics',request})
  assert.doesNotMatch(reply.result.data.next,/reaction_types/)
  assert.match(reply.result.data.next,/只读/)
  await assert.rejects(h.call('candidate',{action:'diagnostics',request:{...request,limit:1}}),/当前仅可观察/)
  assert.equal(h.calls.length,1)
})
