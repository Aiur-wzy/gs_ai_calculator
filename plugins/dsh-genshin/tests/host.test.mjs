import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough, Writable } from 'node:stream'
import { resolve } from 'node:path'
import { WorkerChannel } from '../host/worker.mjs'
import { NativePlanFile } from '../host/plan-file.mjs'
import { readSkill } from '../host/skill.mjs'
import { registerTools } from '../host/tools.mjs'

function wire() {
  const requests = [], payloads=[], stdout = new PassThrough(), done = Promise.withResolvers()
  const stdin = new Writable({ write(bytes, _encoding, callback) {
    assert.equal(bytes.length, bytes.readUInt32BE() + 4)
    payloads.push(bytes.subarray(4))
    requests.push(JSON.parse(bytes.subarray(4)))
    callback()
  } })
  const channel = new WorkerChannel({ spawn() { return { stdin, stdout, done: done.promise,
    terminate() { stdout.end(); done.resolve({ exitCode: 0 }) } } } }, {
    command: process.execPath, cwd: resolve('.'), database: resolve('db'), stateDir: resolve('state'),
  })
  function send(request, data) {
    const body = Buffer.from(JSON.stringify({ protocol: 1, request_id: request.request_id, ok:true, data }))
    const header = Buffer.alloc(4)
    header.writeUInt32BE(body.length)
    for (const piece of [header.subarray(0, 1), header.subarray(1), body.subarray(0, 3), body.subarray(3)]) stdout.write(piece)
  }
  return { channel, requests, send, stdout, payloads }
}
test('private file submission preserves integer versus float tokens in the real Worker frame',async()=>{
  const {channel,requests,send,payloads}=wire()
  const source=' { "kind": "genshin-plan", "a": 1.0, "b": 1e0, "c": 9007199254740992 }\n'
  const waiting=channel.request('run.submit',{plan:new NativePlanFile(Buffer.from('\ufeff'+source))},'owner','ticket')
  assert.ok(payloads[0].includes(Buffer.from('"plan":'+source+'}}')))
  send(requests[0],{run_id:'r'})
  assert.deepEqual(await waiting,{run_id:'r'})
  await channel.close()
})
test('framed requests retain identity when replies are fragmented and reordered', async () => {
  const { channel, requests, send } = wire()
  const a = channel.request('run.get', { run_id:'a' }, 'scope-a')
  const b = channel.request('run.get', { run_id:'b' }, 'scope-b')
  assert.deepEqual(requests.map(req => req.scope_id), ['scope-a', 'scope-b'])
  send(requests[1], {value:'乙'}); send(requests[0], {value:'甲'})
  assert.deepEqual(await Promise.all([a,b]), [{value:'甲'}, {value:'乙'}])
  await channel.close()
})
test('invalid frame terminates channel and settles every pending request', async () => {
  const { channel, stdout } = wire()
  const one = channel.request('run.get'), two = channel.request('runtime.hello')
  const failed = Promise.allSettled([one, two])
  stdout.write(Buffer.from([255, 255, 255, 255]))
  assert.deepEqual((await failed).map(r => r.reason.message), ['worker_protocol_error', 'worker_protocol_error'])
  assert.equal(channel.closed, true)
  await channel.close()
})
test('skill pages preserve source text and keep paths inside the packaged manifest', async () => {
  const full = await readSkill({ limit:65536 })
  const first = await readSkill({ limit:99 })
  const second = await readSkill({ offset:first.next_offset, limit:99 })
  assert.equal(first.content + second.content, full.content.slice(0,198))
  await assert.rejects(readSkill({resource:'../host.mjs'}), /skill_resource_not_found/)
})
test('skill reference search returns only packaged pages, with usable offsets',async()=>{
  const listing=await readSkill({resource:'references'})
  assert.equal(listing.matches.length,16)
  const more=await readSkill({resource:'references/',offset:listing.next_offset})
  assert.ok(more.matches.length && !more.matches.some(m=>listing.matches.some(row=>row.resource===m.resource)))
  const result=await readSkill({resource:'references',find:'energy_spawn'})
  assert.ok(result.matches.length)
  for(const row of result.matches) {
    assert.ok(row.resource.startsWith('references/'))
    assert.equal((await readSkill({resource:row.resource,offset:row.match_offset,limit:12})).content,'energy_spawn')
    assert.ok((await readSkill({resource:row.resource,offset:row.offset})).content.startsWith(row.excerpt))
  }
  assert.deepEqual((await readSkill({resource:'references',find:'(a+)+$'})).matches,[])
  for(const resource of ['references/../','references/../host','references/../../host.mjs','references/does-not-exist'])
    await assert.rejects(readSkill({resource,find:'host'}),/skill_resource_not_found/)
})
test('skill outline and exact search resolve offsets into approved text only',async()=>{
  const resource='references/app-mechanics/elements/special-reactions.md'
  const {matches}=await readSkill({resource,outline:true})
  const next=matches.find(row=>row.heading.includes('直接能力伤害'))
  assert.ok((await readSkill({resource,offset:next.offset})).content.startsWith(next.heading))
  const hits=await readSkill({resource,find:'_'})
  assert.equal(hits.matches.length,24)
  assert.ok(hits.next_offset>0)
  const tail=await readSkill({resource,find:'_',offset:hits.next_offset})
  assert.ok(tail.matches[0].match_offset>hits.matches.at(-1).match_offset)
  assert.equal((await readSkill({resource,offset:tail.matches[0].match_offset,limit:1})).content,'_')
  assert.deepEqual((await readSkill({resource,find:'(a+)+$'})).matches,[])
  await assert.rejects(readSkill({resource,outline:true,find:'冰'}),/skill_query_invalid/)
  await assert.rejects(readSkill({resource:'../host.mjs',find:'version'}),/skill_resource_not_found/)
})
test('tool scope is minted by Host and domain context stays in the invoking Agent', async () => {
  const tools = new Map(), notes = [], calls = []
  const ctx = { tools:{ register(tool) { tools.set(tool.name, tool) } },
    inject(names, callback) { if (names.includes('systemPrompt')) callback({ systemPrompt:{ context(entry) { notes.push(entry) } } }) } }
  registerTools(ctx, { async request(...args) { calls.push(args); return {state:'settled',run_id:'test'} } })
  const a = {id:'actual-session'}, b = {id:'another-session'}
  const fn = tools.get('gs_run')
  await fn.execute({ action:'get',run_id:'test' }, {agent:a,callId:'call'})
  assert.equal(calls[0][0], a.id)
  assert.match(notes[0].text({scope:a}), /settled/)
  assert.equal(notes[0].text({scope:b}), '')
  await assert.rejects(fn.execute({ action:'get',run_id:'test',scope_id:'fake' },{agent:b}), /tool_arguments_invalid/)
  assert.equal([...tools].some(([k])=>/install|apply|approve/.test(k)), false)
  assert.equal([...tools.values()].every(tool=>!tool.deferLoading), true)
})

test('existing native file imports only the version observed by this Agent', async () => {
  let observe, version = 'first'
  const tools = new Map(), calls = []
  let content='{"kind":"genshin-plan","plan_version":3,"scale":1.0}'
  const fs = {processPath: () => '/library/native.json', stat: async () => ({type:'file',size:Buffer.byteLength(content),version}),
    readBytes: async () => Buffer.from(content)}
  registerTools({
    tools:{register(definition) { tools.set(definition.name,definition) }},
    inject([name], callback) {
      if (name === 'fs') callback({fs, on(_event, handler) { observe = handler }, effect() {}})
    },
  }, {request:async (...args) => { calls.push(args); return {revision:1} }})
  const run = tools.get('gs_candidate').execute
  const a = {agent:{id:'alice'},callId:'import'}, b = {agent:{id:'bob'}}
  const input = {action:'import',expected_revision:0,source_path:'/library/native.json'}
  await assert.rejects(run(input,a), /not_observed/)
  observe({}, {kind:'present',version}, a)
  await assert.rejects(run(input,b), /not_observed/)
  for(const attempt of [
    {...input,preview:true},{...input,request:{preview:true}},
    {action:'edit',expected_revision:0,plan:{},preview:true}
  ]){
    await assert.rejects(run(attempt,a),e=>e.code==='invalid_request' && e.details?.writes===false &&
      /preview/.test(e.message))
    assert.equal(calls.length,0)
  }
  await run(input,a)
  assert.deepEqual(calls[0].slice(0,4), ['alice','candidate.edit',
    {expected_revision:0,plan:new NativePlanFile(Buffer.from(content))},'import'])
  content='{"kind":"genshin-plan","external_id":9007199254740993}'
  await assert.rejects(run(input,a), /candidate_numeric_precision/)
  version='second'
  await assert.rejects(run(input,a), /file_changed/)
  assert.equal(calls.length,1)
})

test('effect lookup uses a single read-only composition and never substitutes a current draft for a past run',async()=>{
  const tools=new Map()
  const rows=[{binding_id:'first',source_fingerprint:'checked',proposed_binding:{parts:[]}},
    {binding_id:'second',effect:{desc:'ref'}}]
  const snapshot={revision:5,input_sha256:'checked',writes:false,
    result:{code:0,data:{state:'pending',plan:{note:'not shared'},effect_requirements:rows}}}
  let calls=0
  registerTools({inject(){},tools:{register(tool){tools.set(tool.name,tool)}}},{
    async request(_owner,method,params,operation){
      assert.equal(method,'candidate.inspect')
      assert.deepEqual(params,{action:'compose'})
      assert.equal(operation,undefined)
      calls++
      return snapshot
    }
  })
  const run=(action,request,expected_revision=5)=>tools.get('gs_candidate').execute(
    {action,request,expected_revision},{agent:{id:'qa'}})
  const view='effect_requirements'
  const all=await run('compose',{view})
  assert.equal(all.total,2)
  assert.equal(all.writes,false)
  assert.deepEqual(all.effect_requirements,rows)
  assert.doesNotMatch(JSON.stringify(all),/not shared/)
  const one=await run('diagnostics',{view,binding_id:'first'})
  assert.deepEqual(one.effect_requirements,[rows[0]])
  await assert.rejects(run('diagnostics',{view,run_id:'old'}),/历史运行/)
  await assert.rejects(run('compose',{view,offset:3}),/当前草稿/)
  assert.equal(calls,2)
  await assert.rejects(run('compose',{view},4),/stale_revision/)
  await assert.rejects(run('compose',{view,binding_id:'unknown'}),/唯一匹配/)
  rows.push(rows[0])
  await assert.rejects(run('compose',{view,binding_id:'first'}),/唯一匹配/)
  snapshot.result.data={}
  await assert.rejects(run('compose',{view}),/未取得效果清单/)
  snapshot.result.data.effect_requirements=[]
  assert.equal((await run('compose',{view})).returned,0)
})

test('official tools bind preflight to the checked revision and guide an invalid result view to hits', async () => {
  const tools = new Map()
  const preflight = {revision:2, preflight:{checked:true}}
  registerTools({inject() {},tools:{register(tool) { tools.set(tool.name,tool) }}}, {
    async request(_owner, method, params) {
      if (method === 'candidate.preflight') {
        assert.deepEqual(params,{})
        return preflight
      }
      assert.equal(method,'artifact.review')
      if (['events','by_character','by_system'].includes(params.request.view))
        throw Object.assign(new Error('不支持的审查视图'), {code:'invalid_review_input'})
      return {view:'hits',items:[]}
    },
  })
  const exec = {agent:{id:'qa'}}
  const check = tools.get('gs_candidate').execute
  assert.deepEqual(await check({action:'preflight',expected_revision:2},exec),preflight)
  assert.deepEqual(await check({action:'preflight'},exec),preflight)
  await assert.rejects(check({action:'preflight',expected_revision:1},exec), /stale_revision.*实际预检读取修订 2/)
  const review = tools.get('gs_review_result').execute
  await assert.rejects(review({run_id:'a',request:{view:'events'}},exec), /hits.*tool-contract\.json/)
  for (const view of ['by_character','by_system'])
    await assert.rejects(review({run_id:'a',request:{view}},exec), /summary.*by_character.*run_id.*by_system/)
  const guide = JSON.parse((await readSkill({resource:'references/app-mechanics/review/tool-contract.json',limit:65536})).content)
  assert.ok(guide.request.view.includes('hits'))
  assert.ok(!guide.request.view.includes('events'))
  assert.deepEqual(await review({run_id:'a',request:{view:'hits'}},exec),{view:'hits',items:[]})
})

test('late completions cannot move the hint to an older document or turn labels into instructions',async()=>{
  const tools=new Map(), saved=[]
  let note, release
  const slow=new Promise(resolve=>{release=resolve})
  registerTools({tools:{register(t){tools.set(t.name,t)}},
    inject(names,cb){if(names.includes("systemPrompt"))cb({systemPrompt:{context(x){note=x}}})}},{
    remember:(id,label)=>saved.push([id,label]),
    documents:id=>saved.filter(row=>row[0]===id),
    request:async(id,method,args)=>args.run_id==='first'?slow:{state:'settled',run_id:'second'}
  })
  const agent={id:'only-this-agent'}
  const run=(id,document)=>tools.get('gs_run').execute({action:'get',run_id:id,document},{agent})
  const earlier=run('first','old')
  await new Promise(resolve=>setImmediate(resolve))
  await run('second','display only')
  release({state:'waiting',run_id:'first'})
  await earlier
  assert.match(note.text({scope:agent}),/second/)
  assert.doesNotMatch(note.text({scope:agent}),/first|display only/)
  assert.deepEqual(await tools.get('gs_candidate').execute({action:'documents'},{agent}),saved)
  assert.deepEqual(await tools.get('gs_candidate').execute({action:'documents'},{agent:{id:'another'}}),[])
})
