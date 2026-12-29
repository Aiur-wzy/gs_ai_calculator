import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { NativePlanFile } from './plan-file.mjs'

const maxFrame = 12 * 1024 * 1024
export class WorkerChannel {
  #handle
  #pending = new Map()
  #closed = false
  constructor(provider, { command, args = [], cwd, database, stateDir, pythonPath, historyOnly=false }) {
    if (![command, cwd, ...(historyOnly?[]:[database]), stateDir].every(value => typeof value === 'string' && isAbsolute(value))) {
      throw new Error('worker_unconfigured')
    }
    if (!Array.isArray(args) || !args.every(arg => typeof arg === 'string')) throw new Error('worker_configuration_invalid')
    this.#handle = provider.spawn({ argv: [command, ...args, ...(historyOnly?['--history-only']:['--database', database]), '--state-dir', stateDir],
      cwd, stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 16384 } }, graceMs: 2000,
      env: { PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1', ...(pythonPath ? { PYTHONPATH: pythonPath } : {}) } })
    this.#handle.done.catch(() => this.#end())
    if (!this.#handle.stdin || !this.#handle.stdout) {
      this.#handle.terminate()
      throw new Error('worker_start_failed')
    }
    this.#handle.stdin.on('error', () => this.#end())
    this.#consume().catch(() => this.#end('worker_protocol_error'))
  }
  get closed() { return this.#closed }
  async #consume() {
    let header = Buffer.alloc(4), position = 0, payload
    for await (const chunk of this.#handle.stdout) {
      let offset = 0
      while (offset < chunk.length) {
        const target = payload ?? header
        const count = chunk.copy(target, position, offset, offset + target.length - position)
        position += count
        offset += count
        if (position < target.length) continue
        position = 0
        if (!payload) {
          const length = header.readUInt32BE()
          if (length === 0 || length > maxFrame) throw new Error('worker_invalid_frame')
          payload = Buffer.allocUnsafe(length)
          continue
        }
        const response = JSON.parse(payload.toString('utf8'))
        payload = undefined
        const pending = this.#pending.get(response.request_id)
        if (!pending || response.protocol !== 1 || typeof response.ok !== 'boolean') throw new Error('worker_response_invalid')
        if (response.ok ? !Object.hasOwn(response,'data') || Object.hasOwn(response,'error') ||
          pending.delivery && (!response.data || typeof response.data!=='object' || Array.isArray(response.data)) :
          Object.hasOwn(response,'data') || typeof response.error?.code!=='string' ||
          !response.error.code || typeof response.error?.message!=='string') throw new Error('worker_response_invalid')
        this.#pending.delete(response.request_id)
        if (!response.ok && pending.delivery) pending.delivery.rejection=response.error
        if (response.ok) pending.resolve(response.data)
        else pending.reject(Object.assign(new Error(JSON.stringify({ code: response.error?.code ?? 'worker_request_failed',
          message: response.error?.message, details: response.error?.details, recovery: response.error?.retry })),
          { code: response.error?.code, details: response.error?.details }))
      }
    }
    this.#end()
  }
  #end(reason = 'worker_disconnected') {
    if (this.#closed) return
    this.#closed = true
    for (const pending of this.#pending.values()) pending.reject(new Error(reason))
    this.#pending.clear()
    this.#handle.terminate()
  }
  async close() {
    this.#end()
    await this.#handle.done.catch(() => {})
  }
  async request(method, params = {}, scope, operation, signal, delivery) {
    signal?.throwIfAborted()
    if (this.#closed) throw new Error('worker_disconnected')
    const request_id = randomUUID()
    const header = {protocol:1,request_id,method,...(scope ? {scope_id:scope} : {}),...(operation ? {operation_id:operation} : {})}
    let segments
    if((method==='run.submit' || method==='candidate.edit') && params.plan instanceof NativePlanFile) {
      const {plan,...fields}=params
      const prefix=JSON.stringify({...header,params:fields}).slice(0,-2)+(Object.keys(fields).length ? ',' : '')+'"plan":'
      segments=[Buffer.from(prefix),params.plan.content,Buffer.from('}}')]
    } else segments=[Buffer.from(JSON.stringify({...header,params}))]
    const length=segments.reduce((sum,b)=>sum+b.length,0)
    if (length > maxFrame) throw new Error('worker_frame_too_large')
    const frame = Buffer.allocUnsafe(4 + length)
    frame.writeUInt32BE(length)
    let position=4
    for(const segment of segments){frame.set(segment,position);position+=segment.length}
    // One write per frame prevents concurrent requests from interleaving.
    // Once admitted, wait for the durable receipt even if this caller cancels.
    const result = await new Promise((resolve, reject) => {
      this.#pending.set(request_id, { resolve, reject, delivery })
      // Local observation only. No operation id, callback or state is put in
      // the request frame. A transport write is not a business receipt.
      if(delivery)delivery.entered=true
      try { this.#handle.stdin.write(frame, err => { if (err) this.#end() }) }
      catch { this.#end() }
    })
    if(delivery)delivery.receipt=result
    signal?.throwIfAborted()
    return result
  }
}
