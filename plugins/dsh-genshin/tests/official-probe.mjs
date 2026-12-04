// Test-only Cordis contribution. The qualification runner installs this into a
// disposable, model-free DSH profile. It is never included in the plugin tarball.
import assert from 'node:assert/strict'
import { access, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { createHash, randomUUID } from 'node:crypto'

export const inject = ['subprocess','skills', 'tools', 'agents', 'systemPrompt', 'genshinPlugin', 'genshinPluginView', 'connection', 'typertGateway', 'typert', 'clientModules']
export async function apply(ctx, { report, plan, frozen, stateDir, agentOnly }) {
  try {
    if(process.env.GENSHIN_QA_DIALOG==='1'){
      // Optional, attended smoke test in the *installed* host. Exercise the
      // same hidden child transport without granting paths or writing files.
      const {pathToFileURL}=await import('node:url')
      const file=join(import.meta.dirname,'..','@genshin-calc','dsh-genshin','host','windows-dialog.mjs')
      const {windowsDialog}=await import(pathToFileURL(file).href)
      const local={subprocess:ctx.subprocess,profileContext:{dir:dirname(report)}}
      const timeout=AbortSignal.timeout(230_000)
      const result=await windowsDialog(local,{action:'save',name:'仅用于验收，请点取消.json',ext:'json'},timeout)
      assert.equal(result,null)
      const confirm=await windowsDialog(local,{action:'confirm',title:'原神拉表 · 仅验证窗口',
        text:'这是窗口测试，不写入文件。请选择否。'},timeout)
      assert.equal(confirm,null)
      console.log('native-dialog-cancellation-ok')
    }
    const discovered = await ctx.skills.list()
    assert.ok(discovered.some(s => s.name === 'genshin-calculator'))
    const skill = await ctx.skills.get('genshin-calculator')
    assert.ok(skill.content.includes('原神拉表计算'))
    const signal = new AbortController().signal
    // Follow the official AgentLoop's selection, prompt assembly and native
    // execution paths without sending a model request or supplying an API key.
    const presets = ctx.get('agentPresets')
    const preset = presets && await presets.resolve()
    const modelSelection = {provider:'deepseek',model:'deepseek-v4.1-flash'}
    const handle = await ctx.agents.create({sessionId:'qualification-only',agentOptions:modelSelection,
      meta:{cwd:dirname(plan), ...(preset && {agentPreset:preset.id})},
      ...(preset && {setup: async child => { await presets.mount(child,preset.id) }})})
    const agent = handle.agent
    const toolSet = await ctx.tools.resolve({agent,modelSelection,signal})
    const assembly = await ctx.systemPrompt.assemble({agent,scope:agent,signal,modelSelection,toolSet})
    const definitions = assembly.tools.filter(tool => tool.name.startsWith('gs_'))
    assert.deepEqual(definitions.map(tool=>tool.name).sort(), ['gs_calculate','gs_candidate','gs_component_status',
      'gs_query_data','gs_read_skill','gs_review_handoff','gs_review_result','gs_run'])
    assert.ok(definitions.every(tool=>!tool.deferLoading), 'All domain tools must be visible without provider-side search.')
    let call = 0
    const perform = async (name, args) => {
      const batch = await ctx.tools.execute({agent,toolSet,signal,calls:[{type:'tool-call',id:'qualification-'+ ++call,
        name,arguments:JSON.stringify(args)}]})
      const {result} = batch.results[0]
      assert.ok(!result.isError, name + ': ' + JSON.stringify(result.content).slice(0,500))
      if (name === 'read') return result.meta
      const text=result.content[0].text
      try { return JSON.parse(text) } catch (cause) {
        throw new Error(name+' did not return JSON ('+text.length+' characters, '+result.content.length+' parts, tail '+JSON.stringify(text.slice(-180))+')',{cause})
      }
    }
    const exec = {agent,callId:'qualification-read',signal}
    const read = await perform('gs_read_skill', {resource:'references/data/character-appendices.md'})
    assert.ok(read.content.length > 100)
    await assert.rejects(ctx.tools.get('gs_query_data').execute({view:'meta'},{signal}),/dsh_session_required/)
    await assert.rejects(access(join(stateDir,'work')),error=>error.code==='ENOENT')
    const current = await perform('gs_query_data', {view:'meta'})
    assert.ok(current.game_version)
    const result = await perform('gs_query_data', {view:'characters',page_size:1})
    assert.ok(JSON.stringify(result).length > 50)
    await perform('read', {file_path:plan,limit:1})
    if(process.env.GENSHIN_QA_FAILURE_DETAILS==='1'){
      const bad=JSON.parse(await readFile(plan,'utf8'))
      bad.equipment_inputs.a.character_ref.db_character_id=10009999
      let failure=await perform('gs_calculate',{plan:bad})
      const stop=Date.now()+60000
      while(Date.now()<stop && ['queued','running'].includes(failure.state)){
        await delay(100)
        failure=await perform('gs_run',{action:'get',run_id:failure.run_id})
      }
      assert.equal(failure.state,'failed')
      assert.equal(failure.error.details.issues[0].path,'equipment_inputs.a')
      assert.match(failure.error.message,/10009999/)
      assert.equal(failure.error.details.omitted,0)
      assert.equal(failure.artifacts,undefined)
      await writeFile(join(dirname(report),'failed-input.json'),JSON.stringify(failure))
    }
    const draft = await perform('gs_candidate', {action:'import',expected_revision:0,source_path:plan})
    const assist = request => perform('gs_candidate',{action:'assist',expected_revision:draft.revision,request})
    if(process.env.GENSHIN_QA_FAILURE_DETAILS==='1'){
      const name='gs_validate_agent_materialization'
      const description=await assist({name,describe:true})
      assert.match(description.desktop_hint,/expected_revision/)
      const query=revision=>assist({name,arguments:{request:{
        kind:'catalog',version:1,request_id:'qa.current',expected_revision:revision
      }}})
      await assert.rejects(query(draft.revision-1),/stale_revision/)
      const catalog=await query(draft.revision)
      assert.equal(catalog.operation.code,0)
      assert.equal(catalog.operation.data.candidate_revision,draft.revision)
      assert.equal(catalog.operation.data.plan_modified,false)
      await writeFile(join(dirname(report),'authoring.json'),JSON.stringify({
        current:draft.revision,file:catalog.operation.data.input_identity.revision,
        staleRejected:true,changed:false
      }))
    }
    const offered = await assist({})
    assert.ok(offered.actions.some(x=>x.name==='gs_query_context'))
    const lookup = await assist({name:'gs_query_context',arguments:{request:{characters:[{id:10000003}]}}})
    assert.equal(lookup.operation.code,0)
    const ref = lookup.operation.data.resource
    assert.match(ref,/^query-\d+$/)
    const page = await assist({name:'gs_read_context',arguments:{resource:ref,limit:1}})
    assert.equal(page.operation.code,0)
    assert.equal(page.operation.data.resource,ref)
    assert.equal(page.revision,draft.revision)
    await perform('gs_candidate',{action:'summary',document:'隔离对照'})
    const names=await perform('gs_candidate',{action:'documents'})
    assert.ok(names.documents.includes('隔离对照'))
    const check = await perform('gs_candidate', {action:'preflight',expected_revision:draft.revision})
    assert.equal(check.revision,draft.revision)
    assert.ok(check.preflight)
    if (check.reply_page) {
      assert.equal(check.reply_page.partial,true)
      const next=check.reply_page.next
      assert.equal(next.action,'reply_page')
      const events=await perform('gs_candidate',{...next,request:{...next.request,pointer:'/preflight/event_log',limit:1}})
      assert.equal(events.sha256,check.reply_page.sha256)
      assert.equal(events.items.length,1)
      assert.ok(check.preflight.preflight.checks.declared_energy)
      await writeFile(join(dirname(report),'preflight-pages.json'),JSON.stringify({bytes:check.reply_page.bytes,
        events:events.total,revision:check.revision,hash:events.sha256,scope:check.preflight.preflight.scope}))
    }
    await assert.rejects(perform('gs_candidate', {action:'preflight',expected_revision:0}), /stale_revision/)
    let run = await perform('gs_calculate', {expected_revision:draft.revision, input_sha256:draft.input_sha256})
    const deadline = Date.now() + 240_000
    while (Date.now() < deadline && ['queued', 'running'].includes(run.state)) {
      await delay(100)
      run = await perform('gs_run', { action:'get', run_id:run.run_id })
    }
    assert.equal(run.state, 'settled')
    assert.equal(run.calculation_status, 'complete')
    if(process.env.GENSHIN_QA_FAILURE_DETAILS==='1'){
      const failed=JSON.parse(await readFile(join(dirname(report),'failed-input.json'),'utf8'))
      const inspect=request=>perform('gs_candidate',{action:'diagnostics',request})
      const latest=await inspect({view:'issues'})
      const selected=await inspect({view:'issues',run_id:run.run_id})
      const old=await inspect({run_id:failed.run_id})
      assert.equal(latest.matches_current_revision,true)
      assert.equal(selected.input_sha256,draft.input_sha256)
      assert.equal(latest.run_id,run.run_id)
      assert.equal(selected.artifact_sha256,latest.artifact_sha256)
      assert.equal(latest.result.code,0)
      assert.equal(old.matches_current_revision,false)
      assert.equal(old.result.data.error.details.issues[0].path,'equipment_inputs.a')
      await writeFile(join(dirname(report),'diagnostics.json'),JSON.stringify({
        current:latest.source,historical:old.source,matched:latest.matches_current_revision,
        historicalMatched:old.matches_current_revision,path:old.result.data.error.details.issues[0].path,
        input:selected.input_sha256,artifact:latest.artifact_sha256
      }))
    }
    const review = await perform('gs_review_result', {run_id:run.run_id})
    const batch = await perform('gs_review_result',{run_id:run.run_id,request:{requests:[{}, {view:'hits',limit:1}, {}]}})
    assert.equal(batch.artifact_sha256,review.artifact_sha256)
    assert.equal(batch.pages[2].same_as,0)
    assert.deepEqual(batch.pages[0].review,review)
    const saved = await perform('gs_review_result',{run_id:run.run_id,request:{resource:'calculated',pointer:'/report',limit:1}})
    assert.equal(saved.run_id,run.run_id)
    assert.equal(saved.artifact_sha256,review.artifact_sha256)
    assert.equal(saved.items.length,1)
    await assert.rejects(perform('gs_review_result', {run_id:run.run_id,request:{view:'events'}}), /hits.*tool-contract\.json/)
    const detailed = await perform('gs_review_result', {run_id:run.run_id,request:{view:'hits',limit:1}})
    assert.equal(detailed.view,'hits')
    assert.equal(detailed.items.length,1)
    const handoff = await perform('gs_review_handoff', {run_id:run.run_id})
    assert.ok(review.artifact_sha256)
    assert.equal(handoff.kind, 'native')
    assert.equal(handoff.state, 'waiting_for_user')
    assert.equal(handoff.calculation_state,'accepted')
    assert.equal(handoff.document_state,'waiting_for_user')
    assert.equal(handoff.file_state,'not_checked')
    assert.equal(handoff.awaiting,'save_document_decision')
    assert.ok(!Object.hasOwn(handoff,'ticket'))
    const evidence = {
      accepted: true, preset:preset?.id, modelSelection, providerRequests:0,
      toolVisibility:definitions.map(({name,deferLoading}) => ({name,deferred:deferLoading === true})),
      runtime:'official agent admission, prompt assembly and native tool executor',
      source:'DSH read one line followed by observed-file import', revision:draft.revision,
      checkedRevision:check.revision, stalePreflight:'rejected', invalidReview:'guided_to_hits', reviewedHits:detailed.total_rows,
      input_sha256:draft.input_sha256, calculated_sha256:review.artifact_sha256,
      calculation:run.calculation_status, handoff:handoff.state,
    }
    await writeFile(join(dirname(report), 'agent-tools.json'), JSON.stringify(evidence, null, 2))
    if (agentOnly) {
      toolSet.dispose()
      await handle.dispose()
      await writeFile(report, JSON.stringify({ok:true,...evidence}))
      return
    }
    const name = '@genshin-calc/dsh-genshin'
    const graph = ctx.clientModules.graph()
    const web = graph.entries.find(e => e.id === name)
    assert.ok(web)
    for (const dep of web.inject) assert.ok(graph.entries.find(row => row.id === dep), dep)
    const res = await ctx.clientModules.fetchBundle(new Request(new URL(web.url, 'http://localhost/')))
    assert.equal(res.status, 200)
    const modules = []
    runInNewContext(await res.text(), {window:{__ModuleLoader__:{load: row => modules.push(row)}}})
    assert.ok(modules.some(m => m.id === name && typeof m.factory === 'function'))
    await assert.rejects(ctx.tools.get('gs_review_handoff').execute({run_id:run.run_id},
      {...exec,agent:{id:'other-qualification-session'}}))
    const status = await ctx.genshinPluginView.status()
    assert.equal(status.updates.components.find(c=>c.kind==='worker')?.current,status.runtime.worker_version)
    const database=status.updates.components.find(c=>c.kind==='database')
    assert.equal(database?.owner,'external')
    assert.equal(database?.current,'db-7.2.54-r1')
    const toolStatus=await perform('gs_component_status',{})
    assert.deepEqual(toolStatus.components,status.updates.components)
    assert.equal(toolStatus.state,status.updates.state)
    assert.equal(status.runtime.state, 'ready')
    assert.ok(status.runtime.workbench.features.includes('calculate-native-v1'))
    assert.ok(status.runtime.workbench.features.includes('calculate-native-bytes-v1'))
    assert.ok(status.runtime.workbench.features.includes('read-reviewed-result-v1'))
    assert.equal(status.runtime.workbench.version,status.updates.components.find(row=>row.kind==='plugin').current)
    assert.equal((await ctx.genshinPluginView.preview()).available, false)
    assert.equal((await ctx.genshinPluginView.requestComponentUpdate('any', '0'.repeat(64))).started, false)
    const peer = ctx.connection.createPeer({ principal: {kind: 'owner'}, interactions: 'none' })
    try {
      const invoke = (method, args) => ctx.typertGateway.invoke({ namespace: 'genshinPluginView', method, args, peer })
      const remote = await invoke('status', {})
      assert.equal(remote.runtime.worker_version, status.runtime.worker_version)
      const denied = await invoke('requestComponentUpdate', { planId: 'any', planDigest: '0'.repeat(64) })
      assert.equal(denied.reason, 'confirmation_unavailable')
      assert.equal((await invoke('inbox',{})).available,false)
      assert.equal((await invoke('approve',{ticket:'invalid'})).applied,false)
      assert.equal((await invoke('nativeChunk',{ticket:'invalid',offset:0})).reason,'confirmation_unavailable')
      assert.equal((await invoke('submitCalculation',{ticket:randomUUID()})).reason,'confirmation_unavailable')
    } finally { await peer.dispose() }
    const interactive = ctx.connection.createPeer({ principal: {kind: 'owner'}, interactions: 'answer' })
    try {
      const call=(method,args)=>ctx.typertGateway.invoke({namespace:'genshinPluginView',method,args,peer:interactive})
      const ticket=randomUUID(), input=await readFile(plan), sha256=createHash('sha256').update(input).digest('hex')
      for(let offset=0;offset<input.length;offset+=4096) {
        const part=input.subarray(offset,offset+4096)
        const ack=await call('uploadCalculation',{ticket,sha256,total:input.length,offset,data:part.toString('base64')})
        assert.equal(ack.received,offset+part.length)
      }
      let calc=await call('submitCalculation',{ticket})
      assert.ok(calc.run_id)
      assert.equal(calc.source_sha256,sha256)
      assert.equal((await call('submitCalculation',{ticket})).run_id,calc.run_id)
      assert.equal((await call('calculationStatus',{ticket:randomUUID(),runId:calc.run_id})).reason,'run_not_found')
      const until=Date.now()+240_000
      while (['queued','running'].includes(calc.state) && Date.now()<until) {
        await delay(150)
        calc=await call('calculationStatus',{ticket,runId:calc.run_id})
      }
      assert.equal(calc.state,'settled')
      assert.equal(calc.qualification.can_accept,true)
      assert.deepEqual(calc.summary,run.summary)
      const entry=calc.artifacts.find(row=>row.role==='calculated')
      const parts=[]
      let offset=0
      do {
        const row=await call('calculationChunk',{ticket,runId:calc.run_id,offset})
        assert.equal(row.sha256,entry.sha256)
        assert.equal(row.offset,offset)
        parts.push(Buffer.from(row.content_base64,'base64'))
        offset=row.next_offset
      } while(offset!==null)
      const packageBytes=Buffer.concat(parts)
      assert.equal(packageBytes.length,entry.bytes)
      assert.equal(createHash('sha256').update(packageBytes).digest('hex'),entry.sha256)
      assert.equal(JSON.parse(packageBytes).calculated.result.hits.length,calc.summary.reported_hits)
      await writeFile(join(dirname(report),'gateway-calculated.json'),packageBytes,{flag:'wx'})
      const preview = await ctx.typertGateway.invoke({ namespace:'genshinPluginView', method:'preview', args:{}, peer:interactive })
      assert.equal(preview.available, false)
      assert.notEqual(preview.reason, 'confirmation_unavailable')
      const inbox = await ctx.typertGateway.invoke({ namespace:'genshinPluginView', method:'inbox', args:{}, peer:interactive })
      assert.equal(inbox.items.length,1)
      const [item]=inbox.items
      assert.equal(item.kind, 'native')
      assert.equal(item.accepted, true)
      assert.equal(item.session, 'qualification-only')
      assert.equal(item.changes.kind, 'create')
      assert.ok(item.changes.fields.length)
      // The ordinary short example fits in one read. The long example must
      // traverse the same continuation contract as the actual review panel.
      let chunk,position=0,first
      const pieces=[]
      do {
        chunk=await call('nativeChunk',{ticket:item.ticket,offset:position})
        first??=chunk
        assert.equal(chunk.sha256,first.sha256)
        assert.equal(chunk.bytes,first.bytes)
        assert.equal(chunk.offset,position)
        const part=Buffer.from(chunk.content_base64,'base64')
        assert.ok(part.length>0)
        pieces.push(part)
        position+=part.length
        assert.ok(position<=first.bytes)
        assert.equal(chunk.next_offset,position<first.bytes ? position : null)
      } while (chunk.next_offset!==null)
      const raw=Buffer.concat(pieces)
      assert.equal(chunk.bytes,raw.length)
      assert.equal(chunk.sha256,createHash('sha256').update(raw).digest('hex'))
      assert.ok(JSON.parse(raw).plan_id)
      const unpublished=await ctx.typertGateway.invoke({namespace:'genshinPluginView',method:'readDocument',args:{ticket:item.ticket,offset:0},peer:interactive})
      assert.equal(unpublished.reason,'document_not_applied')
      const dismissed = await ctx.typertGateway.invoke({namespace:'genshinPluginView',method:'dismiss',args:{ticket:item.ticket},peer:interactive})
      assert.equal(dismissed.dismissed,true)
      const stale = await ctx.typertGateway.invoke({namespace:'genshinPluginView',method:'approve',args:{ticket:item.ticket},peer:interactive})
      assert.equal(stale.reason,'dismissed')
    } finally { await interactive.dispose() }
    const guest = ctx.connection.createPeer({ principal: {kind:'genshin-qa-guest'}, interactions:'none' })
    try {
      await assert.rejects(ctx.typertGateway.invoke({ namespace:'genshinPluginView', method:'status', args:{}, peer:guest }),
        error => String(error).includes('access denied'))
    } finally { await guest.dispose() }
    await writeFile(report, JSON.stringify({ ok: true, toolNames: definitions.map(s => s.name),
      skill: skill.name, referenceBytes: Buffer.byteLength(read.content), worker: status.runtime.worker_version,
      gameVersion: current.game_version_exact ?? current.game_version, gateway: 'official_strict',
      frozen, draftRevision:draft.revision, calculation:run.calculation_status, review:true, handoff:'native_review',
      ownerInbox:'list_diff_and_dismiss',crossSessionHandoff:'denied',ownerCalculation:'native_file_to_verified_calculated_package',
      ownerStatus: 'ready', externalDatabase:database.current, noninteractiveInstall: 'unavailable', guest: 'denied',
      officialClientGraph: 'resolved', browserFactory: 'loaded', clientRevision: web.rev,
      noScope:'rejected_before_worker', discoveryAndSkillRead:'did_not_start_worker',
      host: status.updates.components.find(c => c.kind === 'host')?.current }))
  } catch (error) {
    await writeFile(report, JSON.stringify({ ok: false, reason: error.stack }))
    throw error
  }
}
