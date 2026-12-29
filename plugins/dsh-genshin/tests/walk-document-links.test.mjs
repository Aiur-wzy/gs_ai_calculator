import assert from 'node:assert/strict'
import test from 'node:test'
import {documentId} from '../host/task-store.mjs'
import {harness,head,sha} from './draft-harness.mjs'

const document='试算 / 第二稿'
const assist={action:'assist',expected_revision:0,request:{}}

test('empty assist links create a board in the requested document only',async t=>{
  for(const scope of [{document},{}]){
    const h=await harness(t,'build')
    const {next}=await h.call('candidate',{...assist,...scope})
    assert.deepEqual(next,{...scope,action:'new_board',expected_revision:0})
    await h.call('candidate',next)
    assert.deepEqual(h.calls.map(c=>c.slice(0,3)),[
      [documentId(h.agent.id,scope.document),'candidate.change',{action:'new_board',expected_revision:0}],
    ])
  }
})

test('read-only empty assist points to an allowed read, including planning and idle flow',async t=>{
  for(const mode of ['review','build','flow']){
    const h=await harness(t,mode,'请问如何计算？')
    h.plan.active=mode==='build'
    const {next,message}=await h.call('candidate',{...assist,document})
    assert.deepEqual(next,{document,action:'summary'})
    assert.doesNotMatch(message,/new_board|创建白板/)
    await h.call('candidate',next)
    await assert.rejects(h.call('candidate',{...assist,document,request:{name:'gs_reference_panel',describe:true}}),
      error=>error.message.includes('summary') && !error.message.includes('new_board'))
    assert.deepEqual(h.calls.map(c=>c.slice(0,3)),[[documentId(h.agent.id,document),'candidate.summary',{}]])
  }
})

test('stale zero on assist is never returned as a verified revision or a second board',async t=>{
  for(const mode of ['flow','build']){
    const h=await harness(t,mode)
    h.agent.status='running'
    for(const scope of [{document},{}]){
      await h.call('candidate',{...scope,action:'new_board',expected_revision:0})
      const count=h.calls.length
      const reply=await h.call('candidate',{...assist,...scope})
      assert.equal(reply.revision,undefined)
      assert.equal(reply.writes,false)
      assert.deepEqual(reply.next,{...scope,action:'summary'})
      await assert.rejects(h.call('candidate',{...scope,...assist,request:{name:'gs_patch_candidate'}}),
        e=>e.details?.writes===false && /summary/.test(e.message) && !/new_board/.test(e.message))
      assert.equal(h.calls.length,count)
      assert.equal((await h.call('candidate',reply.next)).revision,head.revision)
    }
  }
})

test('progress diagnostic links follow the requested document without changing worker data',async t=>{
  const h=await harness(t,'review')
  const views=['mechanic_review','revision_review']
  const requests=Object.fromEntries(views.map(view=>[view,{action:'diagnostics',request:{view,run_id:'r'}}]))
  h.handlers['candidate.progress']={...head,review_focus:{run_id:'r',requests}}
  h.handlers['candidate.inspect']={...head,writes:false}
  for(const scope of [{document},{document,expected_revision:head.revision},{}]){
    const out=await h.call('candidate',{action:'progress',...scope})
    for(const view of views){
      const link=out.review_focus.requests[view]
      assert.equal(link.document,scope.document)
      assert.equal(Object.hasOwn(requests[view],'document'),false)
      await h.call('candidate',link)
      const [owner,method,params]=h.calls.at(-1)
      assert.equal(owner,documentId(h.agent.id,scope.document))
      assert.equal(method,'candidate.inspect')
      assert.deepEqual(params,{action:'diagnostics',request:{view,run_id:'r',
        ...(view==='mechanic_review'?{recorded_only:true}:{})}})
    }
  }
})

test('a large batch page can be read directly from the same named report',async t=>{
  const h=await harness(t,'review')
  h.handlers['artifact.review']={run_id:'r',artifact_sha256:sha,content:'冰'.repeat(35000)}
  const query={view:'hits'}
  for(const scope of [{document},{}]){
    const batch=await h.call('review_result',{...scope,run_id:'r',request:{requests:[query]}})
    const {read}=batch.pages[0]
    assert.deepEqual(read,{...scope,run_id:'r',request:query})
    const page=await h.call('review_result',read)
    assert.equal(page.reply_page.next.document,scope.document)
    const call=[documentId(h.agent.id,scope.document),'artifact.review',{run_id:'r',request:query}]
    assert.deepEqual(h.calls.slice(-2).map(c=>c.slice(0,3)),[call,call])
  }
})
