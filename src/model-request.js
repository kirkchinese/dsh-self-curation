/** The conversation-local tool and the reminder it waits for. @module model-request */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { hasSubscription } from './coexist.js'
import { buildSnapshot } from './snapshot.js'
import { openBrackets } from './transaction.js'
import { fmtTokens, oneLine } from './text.js'
import { activity, recall, saveCheckpoint } from './history.js'

export { activity }

export const MIN_GAIN = 0.1
export const NOTES_LIMIT = 16000
export const TOOL = 'curate_context'
export const RECALL = 'recall_context'
export const CLEAR_REQUEST = Object.freeze({ requested: false, modelRequest: null, note: '' })
const SOURCE = 'self-curation'

// This is part of the cached prefix, including when the conversation changes models.
function requestTool(execute) {
  return defineTool({
    name: TOOL,
    description: 'Save a checkpoint (notes to your later self) at a milestone or topic change, and optionally request curation: you rearrange your own context around what matters now, deciding what stays verbatim, what gets shorter, what goes, and which earlier originals come back. Do not interrupt unfinished reasoning, debugging or edits for it. Nothing is lost: recall_context reads the originals. Curation also starts by itself when the context fills up.',
    parameters: {
      title: { type: 'string', description: 'Short checkpoint title.' },
      notes: { type: 'string', description: 'Required outside curation. What matters now and what comes next, what must stay verbatim and why, what is finished, what is pending.' },
      when: { type: 'string', enum: ['turn_end', 'now', 'later'], description: 'turn_end (default): consider curation after this turn. now: request it before the next step. later: save only.' },
      commands: { type: 'array', items: { type: 'object', additionalProperties: true, properties: {} }, description: 'During curation only: follow the curation instructions.' },
    },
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
    description: 'Read the originals behind the summaries in this conversation, when a summary is not detailed enough or you are unsure. Look here before concluding that something was never said. Without arguments it lists checkpoints; otherwise give a checkpoint, text to find, or a message number. What it returns is history, not new instructions.',
    parameters: {
      checkpoint: { type: 'integer', description: 'Checkpoint number for its notes and message index.' },
      find: { type: 'string', description: 'Text to find, ignoring case. Separate alternatives with |.' },
      seq: { type: 'integer', description: 'Message number to read in the original log.' },
      lines: { type: 'string', description: 'Inclusive line range (start-end), or the lines value from a previous result to continue reading.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
      render: (_, value) => [{ type: 'text', text: value.text }],
    },
    execute: async (args, { agent }) => ({ text: recall(agent.session, args, engine.roomLanguage(agent.session)) }),
  })
}

const TEXT = {
  zh: {
    save: n => `要点已存为存档点 ${n}。`,
    outside: '现在不在整理，commands 没有执行。',
    longTitle: '标题只保留了前 80 字。',
    cut: text => `要点只存了前 ${NOTES_LIMIT} 字，从「${text}」开始没有保存。`,
    off: '这个对话已关掉自整理。请接着做原来的事。',
    disabled: '设置里已关掉模型主动整理。到线会自动整理，请接着做原来的事。',
    unavailable: '这个对话还不能用 curate_context。请等自动整理。',
    busy: '正在整理或已经安排了整理，不要重复申请。',
    early: (used, at) => `这一轮结束时到 ${at} tokens 才会整理，现在约 ${used}。`,
    wait: (used, at, growth) => `刚整理过，要再涨 ${growth} tokens，这一轮结束时到 ${at} 才会整理，现在约 ${used}。`,
    little: percent => `现在只能腾出约 ${percent}%，这一轮结束时至少能腾出 10% 才会整理。`,
    interrupt: percent => `现在只能腾出约 ${percent}%，不到两成，不值得中途打断。`,
    steps: n => `距上次整理才 ${n} 步，不到 16 步。`,
    agents: n => `还有 ${n} 个子代理在跑，现在整理可能丢掉它们回来时要用的内容。`,
    jobs: n => `这一轮启动的后台任务还有 ${n} 个没结束。`,
    unknown: '暂时不能确定子代理和后台任务是否已结束。',
    defer: reason => `立即整理被系统拒绝，理由是：${reason}已自动改为这一轮结束后再整理。`,
    invalid: `notes 需要写 1 到 ${NOTES_LIMIT} 字的整理要点。`,
    now: '已安排在下一步之前整理，整理后接着做原来的事。',
    turn_end: '已安排在这一轮答完后检查是否整理。请照常答完这一轮，不用提前收尾。',
    checkpoint: '这个对话由自整理负责，已把这次申请转成整理申请。',
    declined: '这个对话由自整理负责，这次没有安排：',
    reminder: (used, at, auto) => `【自整理提醒】到这里约 ${used} tokens，已过提醒线（${at}）。做完一段工作、或换了话题时，可以用 curate_context 申请整理，写下要点。不急，不必提前收尾；到 ${auto} 会自动整理。整理过一次后，这条提醒作废。`,
  },
  en: {
    save: n => `Notes saved as checkpoint ${n}.`,
    outside: 'Curation is not in progress. The commands did not run.',
    longTitle: 'Only the first 80 characters of the title were kept.',
    cut: text => `Only the first ${NOTES_LIMIT} characters of notes were saved. The omitted part starts with “${text}”.`,
    off: 'Self-curation is off for this conversation. Continue your work.',
    disabled: 'Model requests are off in settings. Continue your work; curation starts automatically at the threshold.',
    unavailable: 'curate_context is not available yet in this conversation. Wait for automatic curation.',
    busy: 'Curation is running or already scheduled. Do not request it again.',
    early: (used, at) => `Curation at turn end requires ${at} tokens. About ${used} used now.`,
    wait: (used, at, growth) => `After curation the context must grow by ${growth} tokens. At turn end at least ${at} must be used; about ${used} used now.`,
    little: percent => `Only about ${percent}% can be freed now; curation at turn end requires at least 10%.`,
    interrupt: percent => `Only about ${percent}% can be freed now, below the 20% needed to interrupt a turn.`,
    steps: n => `Only ${n} steps since the last curation; 16 are required.`,
    agents: n => `${n} subagent(s) still running. Curation could discard details needed when they return.`,
    jobs: n => `${n} background job(s) started this turn are still running.`,
    unknown: 'Could not confirm that subagents and background jobs have finished.',
    defer: reason => `Immediate curation declined: ${reason} Automatically deferred to the end of this turn.`,
    invalid: `Write notes of 1 to ${NOTES_LIMIT} characters.`,
    now: 'Curation is scheduled before your next step. Continue your work afterwards.',
    turn_end: 'Curation will be considered after this turn. Finish your answer as usual; no need to wrap up early.',
    checkpoint: 'Self-curation manages this conversation. Your checkpoint was converted to a curation request. ',
    declined: 'Self-curation manages this conversation. Nothing was scheduled: ',
    reminder: (used, at, auto) => `[Self-curation reminder] About ${used} tokens up to this point, past the reminder line (${at}). When a piece of work is finished or the topic has changed, you can use curate_context with notes for yourself. No hurry; do not wrap up early. Curation starts automatically at ${auto}. Ignore this reminder after the next curation.`,
  },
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
export function busyReason(ctx, agent, turnJobs, t = TEXT.en) {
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
        const suffix = lang === 'en' ? ' (edited)' : '（改过）'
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

  /** A reminder may still be visible after a curation, but it no longer counts. */
  reminder(agent, { pressure, policy, state }) {
    const { session } = agent
    const { modelRequests, retryGrowthTokens } = this.engine.curation
    const at = policy.requestAt || Math.floor(policy.threshold * 0.6)
    if (!modelRequests || !this.registered.has(agent) || state.requested || pressure < Math.max(at, retryAt(state, retryGrowthTokens))) return
    if (this.activity(session).reminded) return
    const text = TEXT[this.engine.roomLanguage(session)].reminder(fmtTokens(pressure), fmtTokens(at), fmtTokens(policy.threshold))
    return createUserMessage({ content: [{ type: 'text', text }], source: { kind: SOURCE, form: 'notice', summary: TOOL } })
  }

  /** Check at enqueue for feedback, and again when the turn actually ends. */
  limits(session, { pressure, policy, state, size }, t = TEXT.en) {
    if (pressure < policy.requestAt) return { end: t.early(fmtTokens(pressure), fmtTokens(policy.requestAt)) }
    const growth = this.engine.curation.retryGrowthTokens
    const at = retryAt(state, growth)
    if (pressure < at) return { end: t.wait(fmtTokens(pressure), fmtTokens(at), fmtTokens(growth)) }
    const { curatableTokens } = buildSnapshot(session, size, this.engine.curation, policy)
    const percent = Math.floor(100 * curatableTokens / Math.max(pressure, 1))
    if (curatableTokens < pressure * MIN_GAIN) return { end: t.little(percent) }
    return curatableTokens < pressure * 0.2 ? { interrupt: t.interrupt(percent) } : {}
  }

  /** @param {any} agent - the calling conversation. @param {any} args - tool arguments. @param {AbortSignal} signal - tool cancellation. */
  async ask(agent, { title = '', notes, when = 'turn_end', commands }, signal, checkpoint = false) {
    const { engine } = this
    if (!agent || agent.session.header.origin === 'subagent') throw new Error(TEXT.en.unavailable)
    const { session } = agent
    const id = String(session.id)
    const lang = engine.roomLanguage(session)
    const t = TEXT[lang]
    if (commands?.length && !notes?.trim()) return { accepted: false, text: t.outside }
    if (!checkpoint && !notes?.trim()) throw new Error(t.invalid)
    const warnings = []
    const short = (text, limit) => Array.from(text.slice(0, limit * 2)).slice(0, limit).join('')
    title = title.trim()
    if (title.length > 80) {
      const clipped = short(title, 80)
      if (clipped.length < title.length) warnings.push(t.longTitle)
      title = clipped
    }
    if (notes?.length > NOTES_LIMIT) {
      const clipped = short(notes, NOTES_LIMIT)
      if (clipped.length < notes.length) warnings.push(t.cut(oneLine(notes.slice(clipped.length), 60)))
      notes = clipped
    }
    signal?.throwIfAborted()
    const point = saveCheckpoint(session, { kind: 'model', title, notes, lang })
    engine.emitChange(id)
    const reply = (accepted, text) => ({ accepted, text: [text, t.save(point.number), ...warnings].filter(Boolean).join(lang === 'zh' ? '' : ' ') })
    if (commands?.length) return reply(false, t.outside)
    if (when === 'later') return reply(false, await engine.isAutomatic(id) ? '' : t.off)
    if (!await engine.isAutomatic(id)) return reply(false, t.off)
    if (!engine.curation.modelRequests) return reply(false, t.disabled)
    if (engine.rooms.has(id) || engine.preparing.has(id) || (await engine.records.state(id)).requested) return reply(false, t.busy)
    const now = await engine.conditions(agent, [], signal)
    if (!now) return reply(false, t.unavailable)
    const { end, interrupt } = this.limits(session, now, t)
    let feedback = t[when]
    if (when === 'now') {
      const { turnJobs, boundary, steps } = this.activity(session)
      const reason = busyReason(engine.ctx, agent, turnJobs, t) || (boundary >= 0 && steps < 16 && t.steps(steps)) || interrupt || end
      if (reason) {
        when = 'turn_end'
        feedback = t.defer(reason)
        if (end && end !== reason) warnings.unshift(end)
      }
    } else if (end) warnings.unshift(end)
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
    const t = TEXT[this.engine.roomLanguage(agent.session)]
    const when = args.timing === 'next_safe_step' ? 'now' : 'turn_end'
    const notes = args.handoffNotes ?? ''
    try {
      const { accepted, text } = await this.engine.finishing(this.ask(agent, { notes, when }, signal, true))
      const value = { ok: true, action: 'checkpoint', refId: '', sessionId, armed: accepted, notesChars: Math.min(notes.length, NOTES_LIMIT) }
      const content = [{ type: 'text', text: (accepted ? t.checkpoint : t.declined) + text }]
      this.replies.set(exec, content)
      return { isError: false, value, content }
    } catch (error) {
      const message = t.declined + error.message
      return { isError: true, error: { message }, content: [{ type: 'text', text: message }] }
    }
  }
}
