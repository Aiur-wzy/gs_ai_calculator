import { readFile, mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createUpdateService } from './updates/index.mjs'
import { WorkerChannel } from './host/worker.mjs'
import { registerTools } from './host/tools.mjs'
import { createAssistant } from './host/assistant.mjs'
import { registerPluginView } from './host/view.mjs'
import { createInbox } from './host/inbox.mjs'
import { createCalculations, uiSessionPrefix } from './host/calculation.mjs'

export const name = 'genshin-calculator'
export const inject = ['skills', 'tools', 'subprocess', 'profileContext']
const manifest = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
const standardFlow = JSON.parse(await readFile(new URL('./host/flow/defaults.json', import.meta.url), 'utf8'))

// Older managed profiles can retain the 0.2.0 updates-only patch. Keep the
// same defaults there and in a fresh stable install, without editing the
// user's profile, changing their mode or filling in a pinned lab experiment.
export function assistantOptions({updates, assistant = {}, flowDefaults = standardFlow, worker} = {}) {
  if (assistant?.allowFlow === false || assistant === false) return assistant
  const stable = updates?.channel === 'stable'
  const pinned = worker && (!stable || Object.keys(standardFlow).some(k => Object.hasOwn(assistant ?? {}, k)))
  if (pinned || (updates?.channel && !stable)) return assistant ?? {}
  assistant ??= {}
  const options = {...assistant, scopedFlowSupport: true}
  for (const group of Object.keys(standardFlow)) {
    const overrides = assistant[group]
    const defaults = flowDefaults?.[group]
    if (overrides === undefined) options[group] = defaults
    else if (overrides && typeof overrides === 'object' && !Array.isArray(overrides))
      options[group] = {...defaults, ...overrides}
  }
  return options
}
const methods = ['action.request','action.status','candidate.assist','candidate.summary','candidate.research','data.query','candidate.change','candidate.history','candidate.inspect','run.list', 'candidate.edit', 'candidate.read', 'candidate.preflight', 'run.submit',
  'run.get', 'run.cancel', 'artifact.read', 'artifact.review', 'whiteboard.review',
  'candidate.progress','candidate.author','candidate.arrange','candidate.fill']
function hostVersion(profile) {
  try { return createRequire(profile.installAnchor)('@deepseek-ai/dsh-agent/package.json').version }
  catch { return null }
}

export function verifyWorkerBuild(location, hello) {
  if (location?.stamped || (location && hello.worker_build_id != null)) {
    if (hello.worker_build_id !== location.workerId) throw new Error('worker_incompatible')
    return hello.worker_build_id
  }
  // Older verified bundles have a signed file identity but no process stamp.
  return location?.workerId ?? null
}

export async function apply(ctx, config = {}) {
  const profile = ctx.profileContext
  if (!isAbsolute(profile.dir)) throw new Error('profile_directory_required')
  const root = config.stateDir ?? join(profile.dir, 'genshin')
  if (!isAbsolute(root)) throw new Error('state_directory_must_be_absolute')
  const profileId = createHash('sha256').update(profile.dir).digest('hex')
  const workerState = join(root, 'work', profileId)
  const channels = new Set()
  const bindings = new Map(), jobs = new Map()
  let activeDomain
  let stopped = false

  function spawn(location, stateDir) {
    return new WorkerChannel(ctx.subprocess, { ...location, stateDir })
  }
  function fromManaged(location) {
    return { command: location.worker, args:['--immutable-database'],
      cwd: dirname(location.worker), database: location.database }
  }
  async function probe(location, { signal }) {
    const probeBase = join(root, 'probes')
    await mkdir(probeBase, { recursive: true })
    const scratch = await mkdtemp(join(probeBase, 'runtime-'))
    let channel
    try {
      signal.throwIfAborted()
      channel = spawn(fromManaged(location), scratch)
      const abort = () => { void channel.close() }
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
      deadline.addEventListener('abort', abort, { once: true })
      try {
        const hello = await channel.request('runtime.hello', { required_methods: ['domain.bind','data.query'] }, null, null, deadline)
        const { scope_id } = await channel.request('domain.bind', { session_id: 'component-qualification' }, null, null, deadline)
        const evidence = await channel.request('data.query', { view: 'qualification' }, scope_id, null, deadline)
        // Both entry files already matched this signed combination byte-for-byte.
        // Check the real launched protocol and real DB schema before activation.
        return { workerId: verifyWorkerBuild(location,hello), databaseId: evidence.database_release_id,
          qualified: hello.protocol === 1 && typeof hello.worker_version === 'string' && evidence.qualified === true
            && ['signed_pair', 'verified_bundled_catalog'].includes(evidence.authority)
            && evidence.database_release_id === location.databaseId && !!evidence.fingerprint }
      } finally { deadline.removeEventListener('abort', abort) }
    } finally {
      if (channel) await channel.close()
      await rm(scratch, { recursive: true, force: true })
    }
  }
  const candidate=config.worker?.database ?? (process.platform==='win32'&&process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA,'GenshinCalcStable','data','genshin.db') : null)
  const updates = createUpdateService({ ...config.updates, root, suggestedDatabase:candidate,
    profileId,
    pluginVersion: manifest.version, hostVersion: hostVersion(profile), probe })

  async function connect(role="domain") {
    if (stopped) throw new Error('plugin_stopped')
    const generation = await updates.generation()
    const key = role + ":" + generation
    let binding = bindings.get(key)
    if (!binding) {
      const promise = (async () => {
        const active = await updates.runtimeLocation({allowHistory:true})
        if (stopped) throw new Error('plugin_stopped')
        if((active?.generation??null)!==generation)return connect(role)
        let location = active ? {...fromManaged(active),historyOnly:active.historyOnly} : config.worker
        if (!location) throw new Error('worker_unconfigured')
        if(!active&&!location.historyOnly){
          const exists=location.database&&await stat(location.database).catch(e=>{if(e.code!=='ENOENT')throw e})
          if(!exists)location={...location,historyOnly:true}
        }
        const channel = spawn(location, workerState)
        channels.add(channel)
        try {
          const hello = await channel.request('runtime.hello', { required_methods: ['domain.bind'] })
          if (hello?.protocol !== 1 || !Array.isArray(hello.methods) || !hello.methods.includes('domain.bind')) throw new Error('worker_incompatible')
          verifyWorkerBuild(active,hello)
          return { channel, hello, generation, database:active&&!active.historyOnly?active.databaseId:null, historyOnly:!!location.historyOnly, pair:active?generation.split('@')[0]:null }
        } catch (error) {
          await channel.close()
          channels.delete(channel)
          throw error
        }
      })()
      binding = promise
      bindings.set(key, promise)
      promise.catch(() => { if (bindings.get(key) === promise) bindings.delete(key) })
    }
    const connected = await binding
    if (connected.channel.closed) {
      channels.delete(connected.channel)
      if (bindings.get(key) === binding) bindings.delete(key)
      return connect(role)
    }
    if(role==='domain')activeDomain=connected
    return connected
  }
  // Only the Host confirmation flow is allowed to call private write methods.
  async function invoke(sessionId, method, params, operationId, signal, selectedGeneration, delivery) {
      signal?.throwIfAborted()
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('dsh_session_required')
      const owner = jobs.get(params?.run_id ?? params?.review?.run_id)
      const editor=method.startsWith('editor.')
      const retained=editor&&selectedGeneration!==undefined?await bindings.get('editor:'+selectedGeneration):null
      const connected = retained&&!retained.channel.closed?retained:
        owner?.sessionId === sessionId && !owner.connected.channel.closed ? owner.connected : await connect(editor?'editor':'domain')
      if(editor&&selectedGeneration!==undefined&&(connected.generation??null)!==selectedGeneration)
        throw Object.assign(Error('editor_generation_changed'),{code:'editor_generation_changed'})
      if(connected.pair)await updates.allowed(connected.pair)
      if(!connected.hello.methods.includes(method)) throw Object.assign(new Error("worker_incompatible"),{code:"worker_incompatible"})
      const { channel } = connected
      const { scope_id } = await channel.request('domain.bind', { session_id: sessionId }, null, null, signal)
      if(delivery)delivery.runtime=connected.hello
      const result = await channel.request(method, params, scope_id, operationId, signal,delivery)
      if (method === 'run.submit' && result.run_id) jobs.set(result.run_id, { sessionId, connected })
      if (method === 'run.get' && !['queued','running','cancelling'].includes(result.state)) jobs.delete(params.run_id)
      return result
  }
  const inbox = createInbox(join(root,'review-inbox',profileId),invoke,
    (id,result)=>assistant.syncReview(id,result))
  const calculations = createCalculations(invoke)
  function agentSession(id) {
    if (typeof id !== 'string' || !id || id.startsWith(uiSessionPrefix) || id.startsWith('desktop-editor:')) throw new Error('dsh_session_required')
    return id
  }
  const domain = {
    remember:(id,name)=>inbox.remember(agentSession(id),name),
    documents:(id,before)=>inbox.documents(agentSession(id),before),
    observesDelivery:true,
    updates, submitForReview:(id,run,signal,gate,delivery)=>inbox.submit(agentSession(id),run,signal,undefined,gate,delivery),
    submitDraft:(id,revision,signal,gate,delivery)=>inbox.submit(agentSession(id),null,signal,revision,gate,delivery),
    reviewStatus:(id,run)=>inbox.status(agentSession(id),run),
    componentStatus:async force=>(await view(force)).updates,
    hello: async () => (await connect()).hello,
    // Opaque to the model. The handshake belongs to a single worker channel.
    runtimeIdentity:()=>!stopped && activeDomain && !activeDomain.historyOnly && !activeDomain.channel.closed
      ? activeDomain.hello : null,
    // Recovery must work against the same worker as the failed request.
    // A retained old run cannot advertise methods for the current draft.
    diagnosticCapabilities(session,run) {
      const pinned=jobs.get(run)
      if(stopped || !activeDomain || activeDomain.historyOnly || activeDomain.channel.closed ||
        (pinned && pinned.sessionId===session && !pinned.connected.channel.closed && pinned.connected!==activeDomain))
        return null
      return activeDomain.hello
    },
    async request(sessionId, method, params, operationId, signal,delivery) {
      if (!methods.includes(method)) throw new Error('unsupported_domain_method')
      return invoke(agentSession(sessionId),method,params,operationId,signal,undefined,delivery)
    },
  }
  const unavailable = (error, fallback) => ({ state: 'unavailable', error: ['worker_unconfigured', 'worker_incompatible',
    'worker_disconnected', 'incompatible_runtime'].includes(error?.message) ? error.message : fallback })
  async function runtimeSummary() {
    const connected=await connect()
    const summary={state:'ready',generation:connected.generation,historyOnly:connected.historyOnly,database_version:connected.database,...connected.hello}
    if (connected.generation||!connected.hello.methods.includes('data.query')) return summary
    // An external worker uses the configured database, independent of the
    // managed catalog. Identify that database through its actual qualification.
    if (!connected.identity) {
      const {channel}=connected
      connected.identity=(async()=>{
        const {scope_id}=await channel.request('domain.bind',{session_id:'plugin-component-identity'})
        const evidence=await channel.request('data.query',{view:'qualification'},scope_id)
        return evidence.qualified ? evidence.database_release_id : null
      })()
      connected.identity.catch(()=>{delete connected.identity})
    }
    const version=await connected.identity.catch(()=>null)
    return {...summary,external:true,database_version:version}
  }
  async function view(force,showLocation=false) {
    // Sample before reading. A check that finishes while status is being
    // read still needs one final refresh to replace the older cached answer.
    const refreshing=updates.checking()
    const [runtime, info] = await Promise.all([
      runtimeSummary().catch(error => unavailable(error, 'worker_unavailable')),
      (force ? updates.check({ force: true }) : updates.status()).catch(error => unavailable(error, 'update_status_unavailable')),
    ])
    if(!showLocation)delete info.location
    info.refreshing=refreshing&&!force
    if (runtime.external && info.components) {
      const versions={worker:runtime.worker_version,database:runtime.database_version}
      info.components=info.components.map(row=>Object.hasOwn(versions,row.kind)
        ? {...row,current:versions[row.kind],owner:'external'} : row)
    }
    if(info.components) info.components=info.components.map(row=>({...row,
      running:row.kind==='worker' ? (runtime.worker_build_id ?? runtime.worker_version ?? null)
        : row.kind==='database' ? (runtime.database_version ?? null)
        : row.current}))
    info.buildEvidence=runtime.worker_build_id?'process':runtime.state!=='ready'?'unavailable':runtime.external?'version':'files'
    return {runtime:{...runtime,workbench:{version:manifest.version,
      features:['component-scope-v1','calculate-native-v1','calculate-native-bytes-v1','read-reviewed-result-v1','cancel-component-update-v1','native-interaction-v1','file-shortcut-v1','verified-copy-v1']}}, updates:info}
  }
  // Local cached status remains usable offline. The service throttles repeat discovery.
  if(config.updates?.indexUrl||config.updates?.noticeUrl)void updates.check().catch(()=>{})
  const assistant = createAssistant(ctx,domain,join(root,'assistant',profileId),assistantOptions(config))
  domain.assistantModeStatus=agent=>assistant.modeReceipt(agent)
  ctx.provide('genshinPlugin', domain)
  const installed = createRequire(profile.installAnchor)
  const protocol = await import(pathToFileURL(installed.resolve('@deepseek-ai/dsh-typert-protocol')).href)
  registerPluginView(ctx, protocol.TypertRemoteService, view, updates, inbox, calculations, invoke,assistant)
  registerTools(ctx,domain,assistant)
  assistant.mount()
  ctx.on('dispose', async () => {
    stopped = true
    calculations.close()
    await Promise.allSettled([...channels].map(channel => channel.close()))
    await updates.close()
    await inbox.close()
  })
}
