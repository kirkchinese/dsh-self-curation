/**
 * The Typert Remote service the browser half talks to: one unary `request`
 * endpoint (see `requestSchema` for its actions) and one `watch` stream that sends a fresh overview whenever the session's curation
 * state changes. The descriptors here are shared with the handwritten
 * `./typert` Host contribution; the browser carries a structural copy.
 *
 * The decorator plumbing below is what TypeScript emits for `@Remote(...)`
 * methods; it is written out so the package needs no build step.
 * @module remote
 */

import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import { NOTES_LIMIT } from './model-request.js'

export const PACKAGE = '@kirkchinese/dsh-self-curation'
export const REMOTE_NAMESPACE = 'selfCuration'

const sessionId = z.string().min(1).max(300)
const recordId = z.string().min(1).max(100)
/** Position of a mark in its curation, counting the applied marks of all rounds. */
const markIndex = z.number().int().min(0)

export const requestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('overview'), sessionId: sessionId.optional() }),
  z.object({ action: z.literal('history'), sessionId: sessionId.optional(), limit: z.number().int().min(1).max(500).optional() }),
  z.object({ action: z.literal('record'), sessionId, id: recordId }),
  z.object({ action: z.literal('ask'), sessionId, id: recordId, question: z.string().trim().min(1).max(4000).optional() }),
  z.object({ action: z.literal('save'), sessionId, title: z.string().trim().min(1).max(80), notes: z.string().max(NOTES_LIMIT).optional() }),
  z.object({ action: z.literal('timeline'), sessionId, offset: z.number().int().nonnegative() }),
  z.object({ action: z.literal('checkpoint'), sessionId, number: z.number().int().positive() }),
  z.object({ action: z.literal('originals'), sessionId, number: z.number().int().positive().optional(), seq: z.number().int().nonnegative().optional(), start: z.number().int().nonnegative(), offset: z.number().int().nonnegative(), lang: z.enum(['zh', 'en']) }),
  z.object({ action: z.literal('session'), sessionId, automatic: z.boolean() }),
  z.object({ action: z.literal('curate'), sessionId, note: z.string().max(4000).optional() }),
  z.object({ action: z.literal('notes'), sessionId, turn: z.number().int(), notes: z.string().trim().min(1).max(NOTES_LIMIT) }),
  z.object({ action: z.literal('stop'), sessionId }),
  z.object({ action: z.literal('restore-preview'), sessionId, id: recordId, mark: markIndex }),
  z.object({ action: z.literal('restore'), sessionId, id: recordId, mark: markIndex }),
  z.object({ action: z.literal('storage') }),
  z.object({ action: z.literal('storage-clear'), sessionId: sessionId.optional() }),
  z.object({ action: z.literal('archive'), path: z.string().min(1).max(4096) }),
])

export const watchSchema = sessionId

/** Results are produced by the Host itself and passed through unchanged. */
const passThrough = z.any()

/** Typert codec whose schema is created lazily, as the official registry expects. */
function strictCodec(typeSymbol, schema) {
  return { mode: 'strict', typeSymbol, create: () => schema }
}

export const requestDescriptor = {
  id: `${PACKAGE}#${REMOTE_NAMESPACE}/request`,
  service: REMOTE_NAMESPACE,
  namespace: REMOTE_NAMESPACE,
  method: 'request',
  invocation: { kind: 'direct' },
  parameters: [{
    name: 'rawRequest',
    wire: 'rawRequest',
    source: 'json',
    codec: strictCodec(`${PACKAGE}#CurationRequest`, requestSchema),
  }],
  cancellation: { parameter: 'signal' },
  result: strictCodec(`${PACKAGE}#CurationResult`, passThrough),
  sourceLocation: { file: 'src/remote.js', line: 1, column: 1 },
}

export const watchDescriptor = {
  id: `${PACKAGE}#${REMOTE_NAMESPACE}/watch`,
  service: REMOTE_NAMESPACE,
  namespace: REMOTE_NAMESPACE,
  method: 'watch',
  mode: 'stream',
  invocation: { kind: 'direct' },
  parameters: [{
    name: 'sessionId',
    wire: 'sessionId',
    source: 'json',
    codec: strictCodec(`${PACKAGE}#SessionId`, watchSchema),
  }],
  cancellation: { parameter: 'signal' },
  result: strictCodec(`${PACKAGE}#CurationFrame`, passThrough),
  sourceLocation: { file: 'src/remote.js', line: 1, column: 1 },
}

/* eslint-disable */
// Emitted by TypeScript for standard decorators; kept verbatim in spirit.
function runInitializers(thisArg, initializers, value) {
  const useValue = arguments.length > 2
  for (let i = 0; i < initializers.length; i++) value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg)
  return useValue ? value : undefined
}
function esDecorate(ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
  function accept(f) { if (f !== undefined && typeof f !== 'function') throw new TypeError('Function expected'); return f }
  const kind = contextIn.kind
  const key = kind === 'getter' ? 'get' : kind === 'setter' ? 'set' : 'value'
  const target = !descriptorIn && ctor ? (contextIn.static ? ctor : ctor.prototype) : null
  const descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {})
  let done = false
  for (let i = decorators.length - 1; i >= 0; i--) {
    const context = {}
    for (const p in contextIn) context[p] = p === 'access' ? {} : contextIn[p]
    for (const p in contextIn.access) context.access[p] = contextIn.access[p]
    context.addInitializer = function (f) { if (done) throw new TypeError('Cannot add initializers after decoration has completed'); extraInitializers.push(accept(f || null)) }
    const result = (0, decorators[i])(kind === 'accessor' ? { get: descriptor.get, set: descriptor.set } : descriptor[key], context)
    if (kind === 'accessor') {
      if (result === undefined) continue
      if (result === null || typeof result !== 'object') throw new TypeError('Object expected')
      let f
      if ((f = accept(result.get))) descriptor.get = f
      if ((f = accept(result.set))) descriptor.set = f
      if ((f = accept(result.init))) initializers.unshift(f)
    } else {
      const f = accept(result)
      if (f) { if (kind === 'field') initializers.unshift(f); else descriptor[key] = f }
    }
  }
  if (target) Object.defineProperty(target, contextIn.name, descriptor)
  done = true
}
/* eslint-enable */

const extraInitializers = []

/**
 * Remote service. `api` supplies `request(request, signal)` and
 * `subscribe(sessionId, listener)` plus `overview(sessionId, signal)`; its
 * `engine` lets other plugins and tests reach the engine through this service.
 */
export class CurationRemote extends TypertRemoteService {
  static {
    const metadata = typeof Symbol === 'function' && Symbol.metadata ? Object.create(TypertRemoteService[Symbol.metadata] ?? null) : undefined
    esDecorate(this, null, [Remote('request')], { kind: 'method', name: 'request', static: false, private: false, access: { has: obj => 'request' in obj, get: obj => obj.request }, metadata }, null, extraInitializers)
    esDecorate(this, null, [Remote('watch')], { kind: 'method', name: 'watch', static: false, private: false, access: { has: obj => 'watch' in obj, get: obj => obj.watch }, metadata }, null, extraInitializers)
    if (metadata) Object.defineProperty(this, Symbol.metadata, { enumerable: true, configurable: true, writable: true, value: metadata })
  }

  api = runInitializers(this, extraInitializers)

  /**
   * @param {any} ctx - plugin context.
   * @param {any} api - engine-side handlers.
   */
  constructor(ctx, api) {
    super(ctx, REMOTE_NAMESPACE)
    this.api = api
  }

  /** Validate and execute one request. */
  async request(rawRequest, signal) {
    return this.api.request(requestSchema.parse(rawRequest), signal)
  }

  /**
   * Stream of overviews for one session: one at once, then one after every change.
   * @param {string} rawSessionId - the session id.
   * @param {AbortSignal} signal - closes the stream.
   */
  async *watch(rawSessionId, signal) {
    const id = watchSchema.parse(rawSessionId)
    let dirty = true
    let wake
    let pause = 15_000
    const off = this.api.subscribe(id, () => {
      dirty = true
      wake?.()
    })
    const onAbort = () => wake?.()
    signal?.addEventListener('abort', onAbort)
    try {
      while (signal?.aborted !== true) {
        if (!dirty) {
          await new Promise((resolve) => {
            wake = resolve
            setTimeout(resolve, pause)
          })
          wake = undefined
          if (signal?.aborted === true) break
        }
        dirty = false
        // Coalesce bursts of progress events into one frame.
        await new Promise(resolve => setTimeout(resolve, 120))
        const overview = await this.api.overview(id, signal)
        // A new conversation has no size until its first request goes out, and no event tells of that.
        pause = overview.status === 'running' && overview.tokens === null ? 1000 : 15_000
        yield { type: 'overview', overview }
      }
    } finally {
      off()
      signal?.removeEventListener('abort', onAbort)
    }
  }
}
