/** The conversation-local tool and the reminder it waits for. @module model-request */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { hasSubscription } from './coexist.js'
import { buildSnapshot } from './snapshot.js'
import { openBrackets } from './transaction.js'
import { firstChars, fmtCompact, oneLine } from './text.js'
import { activity, recall, saveCheckpoint } from './history.js'
import { bareNotes } from './notes.js'
import { TOOLS, REPLY, RECALL as CHECKPOINT, contextLine } from './prompts.js'

export { activity }

export const MIN_GAIN = 0.1
export const NOTES_LIMIT = 16000
export const TOOL = 'curate_context'
export const RECALL = 'recall_context'
export const CLEAR_REQUEST = Object.freeze({ requested: false, modelRequest: null, note: '' })
const SOURCE = 'self-curation'

/** A model switch to a lower threshold lifts the old automatic hold. */
export const heldUntil = ({ holdUntil, holdFor }, { threshold }) => (holdFor === null || threshold >= holdFor ? holdUntil : null)

// This is part of the cached prefix, including when the conversation changes models.
function requestTool(execute) {
  return defineTool({
    name: TOOL,
    ...TOOLS.curate,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true }, accepted: { type: 'boolean', required: true } } },
      render: (_, value) => [{ type: 'text', text: value.text }],
      presentationMeta: (_, value) => ({ accepted: value.accepted }),
    },
    execute,
  })
}

function recallTool(engine) {
  return defineTool({
    name: RECALL,
    ...TOOLS.recall,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
      render: (_, value) => [{ type: 'text', text: value.text }],
    },
    execute: async (args, { agent }) => ({ text: recall(agent.session, args, engine.roomLanguage(agent.session)) }),
  })
}

const CACHE_AGE = 70 * 60 * 1000

/**
 * The provider may refresh a cache without adding any message to the log.
 * @param {{id: string, last: number, pending: Set<string>}} record - latest fork, answer, attempt or job settlement, and unpaired registrations.
 * @param {number} now - epoch milliseconds.
 * @param {number} started - plugin startup; an orphan may have run until the host stopped.
 * @param {any[]} jobs - live job views.
 * @param {number} descendants - occupied subagent slots, unknown counts as busy.
 */
export function lastCacheUse(record, now, started, jobs, descendants) {
  if (descendants !== 0 || jobs.some(job => job.owner === record.id && (job.status === 'running' || job.status === 'stopping'))) return now
  return record.pending.size ? Math.max(record.last, started) : record.last
}

/** @param {any} state - durable queue and cooldown. @param {number} growth - current setting. */
export const retryAt = (state, growth) => state.lastSize == null ? state.holdUntil ?? 0 : state.lastSize + growth

/** Immediate requests check this turn's jobs. Idle waits for descendants but not long-lived watchers. */
export function busyReason(ctx, agent, turnJobs, t = REPLY.en) {
  try {
    const service = ctx.get('subagents')
    const n = service ? service.capacityOf(agent).running : 0
    if (!Number.isInteger(n) || n < 0) return t.unknown
    if (n) return t.agents(n)
    if (!turnJobs) return
    const id = agent.session.id
    const jobs = ctx.get('jobs')?.list(id) ?? []
    const live = jobs.filter(job => job.owner === id && turnJobs.has(job.id) && ['running', 'stopping'].includes(job.status))
    if (live.length) return t.jobs(live.length)
  } catch { return t.unknown }
}

/** @param {any} header - most recent declarations, including tools usable through a program. */
const declared = header => header?.tools?.some(tool => tool.name === TOOL || tool.name === RECALL || (tool.name === 'run_code' && /\b(?:curate|recall)_context\b/.test(tool.description)))

export class ModelRequests {
  /** @param {import('../index.js').SelfCurationEngine} engine - the host plugin. */
  constructor(engine) {
    this.engine = engine
    this.started = Date.now()
    this.activity = activity
    this.registered = new WeakMap()
    this.tool = requestTool((args, exec) => engine.finishing(this.ask(exec.agent, args, exec.signal)))
    this.recall = recallTool(engine)
    // DSH renders a successful tools/execute value again with the subscription's renderer.
    this.replies = new WeakMap()
    engine.ctx.on('tools/execute', (exec, next) => this.checkpoint(exec, next), { prepend: true })
    engine.ctx.on('tools/post-execute', async (exec, result, next) => {
      const content = this.replies.get(exec)
      if (!content || result.isError) return next()
      const decision = await next()
      return decision.kind === 'accept' && !('value' in decision) ? { ...decision, content } : decision
    }, { prepend: true })
    engine.ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/start' && event.type !== 'compaction/end') return
      const agent = engine.liveAgent(String(session.id))
      if (event.type === 'turn/start') this.attach(agent, 'start')
      else if (event.data.turn === null && !event.data.error && agent?.status === 'idle' && !engine.rooms.has(String(session.id))) this.attach(agent, 'idle')
    }, { global: true })
    // Registrations belong to agent scopes and may outlive this plugin.
    engine.ctx.effect(() => () => {
      for (const agent of engine.ctx.get('agents')?.list() ?? []) this.registered.get(agent)?.()
    }, 'self-curation: conversation tools')
  }

  /** Give it once. A logged declaration wins over today's settings, even on a fork. */
  attach(agent, reason = 'open') {
    if (!agent || this.registered.has(agent) || agent.session.header.origin === 'subagent') return
    const { session } = agent
    try {
      const tools = agent.ctx?.get('tools')
      if (!tools) return
      const header = session.requestHeader()
      if (!declared(header)) {
        const choice = this.engine.records.choices.get(String(session.id))
        if (choice === undefined || !this.engine.enabled || !this.engine.curation.modelRequests || !(choice ?? this.engine.curation.conversations === 'all')) return
        if (header && reason !== 'idle') {
          const record = this.activity(session)
          if (!record.replaced) {
            const now = Date.now()
            if (reason !== 'start' || now - record.last <= CACHE_AGE) return
            const jobs = this.engine.ctx.get('jobs')?.list(session.id) ?? []
            const service = this.engine.ctx.get('subagents')
            const descendants = service ? service.capacityOf(agent).running : 0
            if (!(now - lastCacheUse(record, now, this.started, jobs, descendants) > CACHE_AGE)) return
          }
        }
      }
      if (this.engine.lifetime.signal.aborted) return
      const forgetRequest = tools.register(this.tool)
      try {
        const forgetRecall = tools.register(this.recall)
        this.registered.set(agent, () => { forgetRecall(); forgetRequest() })
      } catch (error) {
        forgetRequest()
        throw error
      }
    } catch (error) {
      this.engine.ctx.logger.warn(`self-curation: could not offer ${TOOL} in ${session.id}: ${error}`)
    }
  }

  /** A compaction outside the plugin invalidates a cooldown based on the old size. */
  currentState(session, state) {
    if (state.heldAt == null || this.activity(session).compacted < state.heldAt) return state
    return { ...state, lastSize: null, holdUntil: null, holdFor: null }
  }

  /** Do not start work the user just stopped, including when the next turn beat idle. */
  cancelled(session, request) {
    if (!request) return false
    const { ended } = this.activity(session)
    return ended?.turn === request.turn && ended.reason?.kind !== 'completed'
  }

  /** Run inside the store's serialized update: only the caller removing the request saves the edit. */
  withdraw(sessionId, request) {
    const { engine } = this
    if (!request?.edited || engine.lifetime.signal.aborted) return CLEAR_REQUEST
    try {
      const session = engine.liveAgent(sessionId)?.session
      if (session && !engine.records.closed) {
        const lang = engine.roomLanguage(session)
        const suffix = CHECKPOINT[lang].edited
        const original = this.activity(session).byNumber.get(request.point)
        const title = oneLine(original?.title || request.notes, 80 - suffix.length) + suffix
        saveCheckpoint(session, { kind: 'user', title, notes: request.notes, lang })
      }
    } catch (error) {
      engine.ctx.logger.warn(`self-curation: could not save edited notes in ${sessionId}: ${error}`)
    }
    return CLEAR_REQUEST
  }

  /** Cancellation must still work with an unloaded conversation or a read-only data directory. */
  async cancel(sessionId, matches = () => true) {
    await this.engine.remember(sessionId, ({ modelRequest }) => matches(modelRequest) ? this.withdraw(sessionId, modelRequest) : {})
    this.engine.emitChange(sessionId)
  }

  /** Report the effective thresholds once, then after each further tenth of the window. */
  reminder(agent, { pressure, policy, state }) {
    const { session } = agent
    const { modelRequests, retryGrowthTokens } = this.engine.curation
    if (!modelRequests || !this.registered.has(agent) || state.requested) return
    const cooldown = retryAt(state, retryGrowthTokens)
    const first = Math.max(policy.requestAt || Math.floor(policy.threshold * 0.6), cooldown)
    if (pressure < first) return
    const { reported } = this.activity(session)
    if (reported > 0 && pressure < reported + policy.window / 10) return
    const text = contextLine({ used: pressure, window: policy.window, requestFrom: Math.max(policy.requestAt, cooldown), autoAt: Math.max(policy.threshold, heldUntil(state, policy) ?? 0) })
    return createUserMessage({ content: [{ type: 'text', text }], source: { kind: SOURCE, form: 'notice', summary: text } })
  }

  /** Check at enqueue for feedback, and again when the turn actually ends. */
  limits(session, { pressure, policy, state, size }, t = REPLY.en) {
    if (pressure < policy.requestAt) return { end: t.early(fmtCompact(pressure), fmtCompact(policy.requestAt)) }
    const growth = this.engine.curation.retryGrowthTokens
    const at = retryAt(state, growth)
    if (pressure < at) return { end: t.wait(fmtCompact(pressure), fmtCompact(at), fmtCompact(growth)) }
    const { curatableTokens } = buildSnapshot(session, size, this.engine.curation, policy)
    const percent = Math.floor(100 * curatableTokens / Math.max(pressure, 1))
    if (curatableTokens < pressure * MIN_GAIN) return { end: t.little(percent) }
    return curatableTokens < pressure * 0.2 ? { interrupt: t.interrupt(percent) } : {}
  }

  /** @param {any} agent - the calling conversation. @param {any} args - tool arguments. @param {AbortSignal} signal - tool cancellation. */
  async ask(agent, { title = '', notes, when = 'turn_end', commands }, signal, checkpoint = false) {
    const { engine } = this
    if (!agent || agent.session.header.origin === 'subagent') throw new Error(REPLY.en.unavailable)
    const { session } = agent
    const id = String(session.id)
    const lang = engine.roomLanguage(session)
    const t = REPLY[lang]
    notes &&= bareNotes(notes)
    if (commands?.length && !notes?.trim()) return { accepted: false, text: t.outside }
    if (!checkpoint && !notes?.trim()) throw new Error(t.invalid(NOTES_LIMIT))
    const warnings = []
    title = title.trim()
    if (title.length > 80) {
      const clipped = firstChars(title, 80)
      if (clipped.length < title.length) warnings.push(t.longTitle)
      title = clipped
    }
    if (notes?.length > NOTES_LIMIT) {
      const clipped = firstChars(notes, NOTES_LIMIT)
      if (clipped.length < notes.length) warnings.push(t.cut(NOTES_LIMIT, oneLine(notes.slice(clipped.length), 60)))
      notes = clipped
    }
    signal?.throwIfAborted()
    const point = saveCheckpoint(session, { kind: 'model', title, notes, lang })
    engine.emitChange(id)
    const reply = (accepted, text) => ({ accepted, text: [t.saved(point.number), text, ...warnings].filter(Boolean).join(lang === 'zh' ? '' : ' ') })
    if (commands?.length) return reply(false, t.outside)
    if (when === 'none') return reply(false, await engine.isAutomatic(id) ? '' : t.off)
    if (!await engine.isAutomatic(id)) return reply(false, t.off)
    if (!engine.curation.modelRequests) return reply(false, t.disabled)
    if (engine.rooms.has(id) || engine.preparing.has(id) || (await engine.records.state(id)).requested) return reply(false, t.busy)
    const now = await engine.conditions(agent, [], signal)
    if (!now) return reply(false, t.unavailable)
    const { end, interrupt } = this.limits(session, now, t)
    let feedback = t[when]
    if (when === 'next_step') {
      const { turnJobs, boundary, steps } = this.activity(session)
      const reason = busyReason(engine.ctx, agent, turnJobs, t) || (boundary >= 0 && steps < 16 && t.steps(steps)) || interrupt || (end && t.unmet)
      if (reason) {
        when = 'turn_end'
        feedback = t.moved(reason)
      }
    }
    if (end) warnings.unshift(end)
    const modelRequest = { point: point.number, notes: notes ?? '', when, turn: openBrackets(session).turn, ...(checkpoint ? { checkpoint } : {}) }
    signal?.throwIfAborted()
    const stored = await engine.records.update(id, state => state.requested || state.automatic === false || !engine.enabled || !engine.curation.modelRequests || engine.rooms.has(id)
      ? {} : { requested: true, modelRequest })
    if (stored.modelRequest !== modelRequest) return reply(false, stored.requested ? t.busy : t.off)
    engine.emitChange(id)
    return reply(true, feedback)
  }

  /** A checkpoint can arrive before the first opportunity to add our own tool. */
  async checkpoint(exec, next) {
    const { agent, name, arguments: args, signal } = exec
    if (name !== 'cache_warmup_result' || args?.action !== 'checkpoint' || !agent || agent.session.header.origin === 'subagent') return next()
    const sessionId = String(agent.session.id)
    if (!this.engine.enabled || !hasSubscription(this.engine.ctx) || !await this.engine.isAutomatic(sessionId)) return next()
    if (args.armCompaction === false) {
      if ((await this.engine.records.state(sessionId)).modelRequest?.checkpoint) {
        await this.cancel(sessionId, request => request?.checkpoint)
      }
      return next()
    }
    const lang = this.engine.roomLanguage(agent.session)
    const t = REPLY[lang]
    const prefix = t.converted + (lang === 'en' ? ' ' : '')
    const when = args.timing === 'next_safe_step' ? 'next_step' : 'turn_end'
    const notes = args.handoffNotes ?? ''
    try {
      const { accepted, text } = await this.engine.finishing(this.ask(agent, { notes, when }, signal, true))
      const value = { ok: true, action: 'checkpoint', refId: '', sessionId, armed: accepted, notesChars: Math.min(notes.length, NOTES_LIMIT) }
      const content = [{ type: 'text', text: prefix + text }]
      this.replies.set(exec, content)
      return { isError: false, value, content }
    } catch (error) {
      const message = prefix + error.message
      return { isError: true, error: { message }, content: [{ type: 'text', text: message }] }
    }
  }
}
