/**
 * Self-curated context compaction for DeepSeek Harness.
 *
 * A host-level plugin that changes no agent preset. A prepended
 * `agent/pre-step` listener runs before any preset's own compaction check;
 * when a session crosses the curation threshold, the agent's step is held in
 * the curation room until the model returns done:
 *
 * - each round shows the conversation's own model its whole context (folded
 *   only when the room would not fit otherwise), followed by one instruction
 *   message; the model curates with `<curate>` commands written in its reply,
 *   so the request keeps the conversation's exact prefix: system prompt, tool
 *   declarations and tool history are untouched and the prompt cache applies;
 * - marks are applied at the end of every round, through the shipped basic
 *   backend's region transaction; a round that ends without done hands its
 *   applied marks to the next round, which tells the model the curation is
 *   not finished and lets it continue or return done;
 * - the original of every curated range is archived as a private file whose
 *   path the replacement text carries, readable with the agent's ordinary
 *   `read` and `grep` tools.
 *
 * Overflow recovery, model switches and `/compact` stay with the composition's
 * own compaction, which is also the fallback when the room gives up.
 * A Typert Remote service and a `/curate` command serve the browser panel and
 * the chat; all `curation` settings are volatile and apply without a restart.
 * @module @kirkchinese/dsh-self-curation
 */

import { randomUUID } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { ArchiveStore } from './src/archive.js'
import { buildView } from './src/fold.js'
import { resolvePolicy } from './src/policy.js'
import { RecordStore, summarizeRecord } from './src/records.js'
import { CurationRemote } from './src/remote.js'
import { SAFETY_TOKENS, runRound } from './src/room.js'
import { buildSnapshot } from './src/snapshot.js'
import { blocksText, fmtTokens, looksCjk } from './src/text.js'

const natural = () => z.number().step(1).min(0)

/** Tokens the room instruction is assumed to take when deciding whether to fold. */
const INSTRUCTION_TOKENS = 12_000
/** Largest archive text the panel may read in one request. */
const ARCHIVE_READ_LIMIT = 400_000
/** Source kind of the notice that wakes an idle agent for a requested curation. */
export const WAKE_KIND = 'self-curation'

/**
 * Whether a message is this plugin's wake notice.
 * @param {any} message - an incoming user message.
 * @returns {boolean} true for the wake notice.
 */
export function isWake(message) {
  return message?.source?.kind === WAKE_KIND
}

/** Text of the wake notice; it is rejected with its step and never reaches the model. */
const WAKE_TEXT = {
  zh: { text: '<system-reminder>用户请求整理上下文。这条提醒本应在整理后随这一步一起撤下；如果你看到了它，说明整理没有运行。请只用一句话告诉用户“整理没有运行”。</system-reminder>', summary: '请求整理上下文' },
  en: { text: '<system-reminder>The user asked to curate the context. This notice should have been withdrawn with its step after the curation; if you can see it, the curation did not run. Reply with one sentence telling the user the curation did not run.</system-reminder>', summary: 'Context curation requested' },
}

/** Curation settings, nested under `curation` beside the basic backend's own settings. */
export const CurationConfig = z.object({
  enabled: z.boolean().default(true).description('Run self-curation. False leaves compaction entirely to the composition.'),
  roomRatio: z.number().min(0.1).max(0.6).default(0.35).description('Share of the context window kept free for the curation room. 0.35 of a 1M window is about 367K, so curation starts near 682K.'),
  thresholdTokens: natural().default(0).description('Absolute curation threshold in tokens; 0 derives it from roomRatio. Always capped at the composition compaction trigger.'),
  targetRatio: z.number().min(0.05).max(0.95).default(0.6).description('Returning done requires the context to be at most targetRatio × threshold.'),
  minRoomRatio: z.number().min(0.02).max(0.5).default(0.08).description('When less than this share of the window would be left for the room, the largest nodes are shown folded.'),
  protectTailTokens: natural().default(16000).description('Most recent tokens that are always kept verbatim.'),
  segmentTokens: natural().default(24000).description('Long turns are split into index segments of about this size.'),
  maxRounds: z.number().step(1).min(1).default(6).description('Rounds the room may take before it gives up (also after two rounds without progress).'),
  maxSteps: z.number().step(1).min(1).default(16).description('Model calls per round.'),
  maxRestarts: z.number().step(1).min(0).default(3).description('Times a round may clear its scratch exchanges when it runs out of room; marks are kept.'),
  maxOutputTokens: z.number().step(1).min(4096).default(32000).description('Output cap of each room call.'),
  retryGrowthTokens: natural().default(32000).description('After the room gives up, wait for this much growth before trying again.'),
  safetyMarginTokens: natural().default(32768).description('The threshold stays this far below the main conversation input limit.'),
  language: z.union(['auto', 'zh', 'en']).default('auto').description('Language of the room instruction; auto follows the latest user message.'),
  archive: z.boolean().default(true).description('Save the original of every curated range as a private file the agent can read back.'),
  provider: z.string().default('').description('Room route provider; empty uses the conversation route.'),
  model: z.string().default('').description('Room route model; empty uses the conversation route.'),
  dataDir: z.string().default('').description('Directory for records and archives; empty uses <DSH home>/data/self-curation.'),
  testRoomTokens: natural().default(0).description('Testing only: pretend the room has only this much space beyond its base (0 = the real window).'),
  testWindowTokens: natural().default(0).description('Testing only: pretend the window is this size when sizing the room and folding (thresholds still use the real window).'),
})

/** Error text without throwing on odd values. */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Add one usage record into a running total.
 * @param {Record<string, number>} total - running totals, mutated.
 * @param {Record<string, unknown> | undefined} usage - usage to add.
 */
function addUsage(total, usage) {
  if (usage === undefined || usage === null) return
  for (const [key, value] of Object.entries(usage)) {
    if (typeof value === 'number') total[key] = (total[key] ?? 0) + value
  }
}

/**
 * Default data directory: `<DSH home>/data/self-curation`.
 * @param {string} configured - the configured directory, possibly empty.
 * @returns {string} the directory.
 */
export function resolveDataDir(configured) {
  if (configured.length > 0) return configured
  const home = process.env.DSH_HOME !== undefined && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'data', 'self-curation')
}

/** Replies of the `/curate` command. */
const COMMAND_TEXT = {
  zh: {
    started: '开始整理：马上开启一个回合来整理上下文，整理完这个回合直接结束，不会追加消息或回复。这次没有大小要求，按模型的判断整理。',
    queuedRunning: '已安排：当前任务的下一步开始时整理上下文。',
    busy: '正在整理中。',
    paused: '本会话的自动整理已暂停（手动 /curate 仍然可用）。',
    resumed: '本会话的自动整理已恢复。',
    cancelled: '已取消安排的整理。',
    disabled: '自整理已在插件设置里关闭（curation.enabled = false）。',
    usage: '用法：/curate [now|pause|resume|cancel|status]',
    status: s => `自整理：${s.enabled ? '开启' : '关闭'}${s.paused ? '，本会话已暂停' : ''}${s.requested ? '，已安排一次整理' : ''}。上下文约 ${s.tokens} / 整理阈值 ${s.threshold}（窗口 ${s.window}）。${s.last}`,
    last: r => (r === undefined ? '本会话还没有整理过。' : `上次整理：${({ done: '完成', 'gave-up': '放弃', 'no-room': '空间不足', error: '出错', cancelled: '已取消', 'nothing-curatable': '无可整理' })[r.outcome] ?? r.outcome}，${fmtTokens(r.before ?? 0)} → ${fmtTokens(r.after ?? 0)}，${r.rounds} 轮 ${r.steps} 步。`),
  },
  en: {
    started: 'Curating now: a turn opens for the curation and closes right after it, adding no message or reply. There is no size requirement; the model curates as it sees fit.',
    queuedRunning: 'Queued: the context will be curated at the next step of the current task.',
    busy: 'Curation is already running.',
    paused: 'Automatic curation is paused for this session (a manual /curate still works).',
    resumed: 'Automatic curation is resumed for this session.',
    cancelled: 'The queued curation was cancelled.',
    disabled: 'Self-curation is turned off in the plugin settings (curation.enabled = false).',
    usage: 'Usage: /curate [now|pause|resume|cancel|status]',
    status: s => `Self-curation: ${s.enabled ? 'on' : 'off'}${s.paused ? ', paused for this session' : ''}${s.requested ? ', one curation queued' : ''}. Context about ${s.tokens} / curation threshold ${s.threshold} (window ${s.window}). ${s.last}`,
    last: r => (r === undefined ? 'This session has not been curated yet.' : `Last curation: ${({ done: 'done', 'gave-up': 'gave up', 'no-room': 'no room', error: 'error', cancelled: 'cancelled', 'nothing-curatable': 'nothing to curate' })[r.outcome] ?? r.outcome}, ${fmtTokens(r.before ?? 0)} → ${fmtTokens(r.after ?? 0)}, ${r.rounds} rounds ${r.steps} steps.`),
  },
}

/**
 * Compaction backend whose step-pressure path is the curation room.
 */
export class SelfCurationEngine extends BasicCompactionEngine {
  static inject = [...BasicCompactionEngine.inject]

  static Config = z.object({
    ...BasicCompactionEngine.Config.dict,
    curation: CurationConfig.volatile(),
  })

  /**
   * @param {any} ctx - plugin context.
   * @param {any} [config] - basic backend settings plus the volatile `curation` reference.
   */
  constructor(ctx, config = {}) {
    const { curation, ...basic } = config ?? {}
    // The basic backend's own automatic listeners stay off: overflow recovery,
    // model switches and plain pressure belong to the composition's compaction.
    super(ctx, { ...basic, auto: false })
    /** Volatile reference (or plain object) holding the `curation` settings. */
    this.curationRef = curation
    /** Pre-written replacements handed to the inherited region transaction, per agent. */
    this.pendingSummaries = new WeakMap()
    /** Session ids with a room open. */
    this.busySessions = new Set()
    /** Pressure at the last room that gave up, per session id. */
    this.failedAt = new Map()
    /** Live progress of open rooms, per session id. */
    this.progress = new Map()
    /** Change listeners (session id) for status displays. */
    this.listeners = new Set()

    ctx.on('agent/pre-step', (payload, next) => this.handlePreStep(payload, next), { prepend: true })

    ctx.plugin(CurationRemote, {
      request: (request, signal) => this.handleRequest(request, signal),
      overview: (sessionId, signal) => this.overview(sessionId, signal),
      subscribe: (sessionId, listener) => {
        const fn = (changed) => {
          if (changed === sessionId || changed === '*') listener()
        }
        this.listeners.add(fn)
        return () => this.listeners.delete(fn)
      },
    })

    ctx.inject(['commands'], (commandsCtx) => {
      commandsCtx.effect(() => commandsCtx.commands.register({
        definitionId: '@kirkchinese/dsh-self-curation',
        name: 'curate',
        description: 'Self-curation: curate at the next step, or pause, resume or inspect it for this session',
        input: { hint: '[now|pause|resume|cancel|status]' },
        handler: invocation => this.runCommand(invocation),
      }), 'self-curation: /curate')
    })

    ctx.on('loader/volatile-update', () => this.emitChange('*'))
  }

  /** @returns {ReturnType<typeof CurationConfig>} the current curation settings. */
  get curation() {
    const raw = this.curationRef !== null && typeof this.curationRef?.get === 'function' ? this.curationRef.get() : this.curationRef
    if (this.parsedFrom !== raw || this.parsedCuration === undefined) {
      this.parsedFrom = raw
      this.parsedCuration = CurationConfig(raw ?? {})
    }
    return this.parsedCuration
  }

  /** @returns {string} the data directory for records and archives. */
  get dataDir() {
    return resolveDataDir(this.curation.dataDir)
  }

  /** @returns {RecordStore} records and per-session settings under the data directory. */
  get records() {
    const dir = this.dataDir
    if (this.recordStore?.dir !== dir) this.recordStore = new RecordStore(dir)
    return this.recordStore
  }

  /** @returns {ArchiveStore | undefined} the archive, when enabled. */
  get archive() {
    if (!this.curation.archive) return undefined
    const dir = join(this.dataDir, 'archive')
    if (this.archiveStore?.dir !== dir) this.archiveStore = new ArchiveStore(dir)
    return this.archiveStore
  }

  /**
   * Notify status listeners that a session's curation state changed.
   * @param {string} sessionId - the session id, or '*' for every session.
   */
  emitChange(sessionId) {
    for (const listener of this.listeners) {
      try {
        listener(sessionId)
      } catch {
        // a failing listener never affects the agent
      }
    }
  }

  /**
   * Record live progress of an open room.
   * @param {string} sessionId - the session id.
   * @param {object | undefined} progress - progress, or undefined when closed.
   */
  setProgress(sessionId, progress) {
    if (progress === undefined) this.progress.delete(sessionId)
    else this.progress.set(sessionId, { ...this.progress.get(sessionId), ...progress, at: Date.now() })
    this.emitChange(sessionId)
  }

  /**
   * The `agent/pre-step` listener.
   * @param {{ agent: any, signal: AbortSignal, messages?: any[] }} payload - the proposed step.
   * @param {() => Promise<any>} next - the rest of the waterfall.
   * @returns {Promise<any>} the step decision.
   */
  async handlePreStep(payload, next) {
    const { agent, signal } = payload
    const messages = payload.messages ?? []
    // A step proposed only for this plugin's wake notice (no message from a
    // person) exists to run the curation: it is rejected afterwards, so the
    // turn closes without a model call and the notice never enters history.
    const ownWake = messages.some(isWake) && !messages.some(message => message?.source?.kind === 'user')
    if (!signal.aborted) {
      try {
        await this.onPreStep(agent, signal, messages, ownWake)
      } catch (error) {
        if (!signal.aborted) this.ctx.logger.warn(`self-curation skipped: ${errorText(error)}`)
      }
    }
    if (ownWake) return { kind: 'reject' }
    return next()
  }

  /**
   * Decide whether this step enters the room, and run it.
   * @param {any} agent - the agent about to take a step.
   * @param {AbortSignal} signal - turn cancellation.
   * @param {readonly any[]} incoming - messages this step is about to admit.
   */
  async onPreStep(agent, signal, incoming, ownWake = false) {
    const session = agent.session
    const sessionId = String(session.id)
    const curation = this.curation
    if (!curation.enabled || this.busySessions.has(sessionId)) return
    const settings = await this.records.session(sessionId)
    const manual = settings.requested || ownWake
    if (settings.paused && !manual) return
    const header = session.requestHeader()
    if (header === undefined || header.config.provider === '' || header.config.model === '') {
      if (manual) {
        await this.records.updateSession(sessionId, { requested: false })
        this.emitChange(sessionId)
      }
      return
    }

    const policy = await this.policyFor(header, signal)
    const measurement = this.ctx.tokenMeter.measure(session, header)
    let incomingTokens = 0
    for (const message of incoming) if (!isWake(message)) incomingTokens += this.ctx.tokenMeter.estimateMessage(message)
    const pressure = measurement.totalTokens + incomingTokens
    if (!manual && pressure < policy.threshold) return
    const failedAt = this.failedAt.get(sessionId)
    if (!manual && failedAt !== undefined && pressure < failedAt + curation.retryGrowthTokens) return
    if (manual) await this.records.updateSession(sessionId, { requested: false })

    this.busySessions.add(sessionId)
    try {
      const record = await this.runRoom(agent, header, policy, { manual, incomingTokens, signal })
      if (record.outcome === 'done') this.failedAt.delete(sessionId)
      else if (record.outcome !== 'cancelled' && !manual) this.failedAt.set(sessionId, pressure)
    } finally {
      this.busySessions.delete(sessionId)
      this.setProgress(sessionId, undefined)
    }
  }

  /**
   * Thresholds for the conversation route of a request header.
   * @param {any} header - request header.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<ReturnType<typeof resolvePolicy>>} the policy.
   */
  async policyFor(header, signal) {
    const { provider, model } = header.config
    const info = await this.ctx.llm.resolveModelInfo(provider, model, signal)
    const window = info.context?.contextWindow
    if (window === undefined) throw new Error(`self-curation: no context window for ${provider}/${model}`)
    const reserve = header.config.maxTokens ?? info.defaultMaxTokens ?? 0
    return resolvePolicy({ window, reserve, config: this.curation })
  }

  /**
   * The route that curates: the configured one, or the conversation's.
   * @param {any} header - request header.
   * @returns {{ provider: string, model: string }} the route.
   */
  curationRoute(header) {
    const curation = this.curation
    return curation.provider !== '' && curation.model !== ''
      ? { provider: curation.provider, model: curation.model }
      : { provider: header.config.provider, model: header.config.model }
  }

  /**
   * Language of the room instruction and of command replies.
   * @param {any} session - the Session.
   * @returns {'zh'|'en'} the language.
   */
  roomLanguage(session) {
    const language = this.curation.language
    if (language === 'zh' || language === 'en') return language
    const nodes = session.surface.nodes
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      const event = session.eventAt(nodes[index])
      if (event?.type !== 'user/message') continue
      const message = session.deriveEventMessage(event)
      if (message?.source?.kind !== 'user') continue
      return looksCjk(blocksText(message.content)) ? 'zh' : 'en'
    }
    return 'zh'
  }

  /**
   * Hand a pre-written replacement to the inherited region transaction; fall
   * back to the basic summarizer otherwise.
   * @param {any} input - replayed region.
   * @param {any} agent - owning agent.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<any>} summary result.
   */
  async summarize(input, agent, signal) {
    const pending = this.pendingSummaries.get(agent)
    if (pending !== undefined) {
      this.pendingSummaries.delete(agent)
      return pending
    }
    return super.summarize(input, agent, signal)
  }

  /**
   * Run the room until the model returns done, or until it gives up.
   * @param {any} agent - the agent.
   * @param {any} header - latest durable request header.
   * @param {ReturnType<typeof resolvePolicy>} policy - thresholds.
   * @param {{ manual: boolean, incomingTokens: number, signal: AbortSignal }} options - room options.
   * @returns {Promise<any>} the room record.
   */
  async runRoom(agent, header, policy, { manual, incomingTokens, signal }) {
    const curation = this.curation
    const session = agent.session
    const sessionId = String(session.id)
    const startedAt = Date.now()
    const lang = this.roomLanguage(session)
    const route = this.curationRoute(header)
    const roomWindow = curation.testWindowTokens > 0 ? Math.min(policy.window, curation.testWindowTokens) : policy.window
    const record = {
      version: 2,
      id: randomUUID(),
      sessionId,
      startedAt: new Date(startedAt).toISOString(),
      trigger: manual ? 'manual' : 'pressure',
      route,
      lang,
      policy: { ...policy, incomingTokens, ...(roomWindow === policy.window ? {} : { roomWindow }) },
      rounds: [],
      usage: {},
    }
    this.setProgress(sessionId, { round: 0, step: 0, phase: 'opening', startedAt, trigger: record.trigger })
    let continuation = null
    let noProgress = 0
    let errorsInRow = 0
    let outcome = 'gave-up'
    try {
      for (let round = 1; round <= curation.maxRounds; round += 1) {
        signal.throwIfAborted()
        const measurement = this.ctx.tokenMeter.measure(session, header)
        const current = measurement.totalTokens + incomingTokens
        if (round === 1) record.before = current
        const roundPolicy = {
          ...policy,
          window: roomWindow,
          incomingTokens,
          target: manual ? Math.max(policy.target, current) : policy.target,
        }
        const snapshot = buildSnapshot(session, measurement, curation, { window: roomWindow, lang })
        if (snapshot.segments.length === 0) {
          // Everything is protected (system prompt and recent tail) or nothing is left.
          outcome = round > 1 && current <= roundPolicy.target ? 'done' : 'nothing-curatable'
          break
        }
        const view = buildView({
          snapshot,
          window: roomWindow,
          extraTokens: INSTRUCTION_TOKENS + curation.maxOutputTokens + SAFETY_TOKENS,
          minRoomTokens: Math.round(roomWindow * curation.minRoomRatio),
          wantRoomTokens: Math.max(0, roomWindow - policy.threshold),
          estimate: message => this.ctx.tokenMeter.estimateMessage(message),
        })
        this.setProgress(sessionId, { round, step: 0, phase: 'curating', folded: view.foldedInfo.length })
        const result = await runRound({
          ctx: this.ctx, session, header, snapshot, view, policy: roundPolicy, config: curation,
          route, signal, round, continuation, manual,
          onProgress: progress => this.setProgress(sessionId, { ...progress, phase: 'curating' }),
        })
        this.setProgress(sessionId, { round, phase: 'applying', marks: result.plan.marks.length })
        const applied = await this.applyMarks(agent, snapshot, result.plan, route, signal)
        addUsage(record.usage, result.usage)
        const after = this.ctx.tokenMeter.measure(session, header).totalTokens + incomingTokens
        record.rounds.push({
          round,
          before: current,
          after,
          window: result.window,
          initialRoom: result.initialRoom,
          folded: view.foldedInfo,
          end: result.end,
          ...(result.error === undefined ? {} : { error: result.error }),
          committed: result.committed,
          steps: result.steps,
          restarts: result.restarts,
          usage: result.usage,
          applied: applied.applied,
          failed: applied.failed,
          transcript: result.transcript,
        })
        if (result.committed && after <= roundPolicy.target) {
          outcome = 'done'
          break
        }
        noProgress = applied.applied.length === 0 ? noProgress + 1 : 0
        errorsInRow = result.end === 'error' ? errorsInRow + 1 : 0
        if (result.end === 'no-room' && applied.applied.length === 0) {
          outcome = 'no-room'
          break
        }
        if (errorsInRow >= 2) {
          outcome = 'error'
          record.error = result.error
          break
        }
        if (noProgress >= 2) break
        continuation = {
          reason: result.committed ? 'apply' : result.end,
          applied: applied.applied.length,
          failed: applied.failed.length,
          before: current,
        }
      }
    } catch (error) {
      outcome = signal.aborted ? 'cancelled' : 'error'
      record.error = errorText(error)
    }
    try {
      record.after = this.ctx.tokenMeter.measure(session, header).totalTokens + incomingTokens
    } catch {
      record.after = undefined
    }
    record.outcome = outcome
    record.durationMs = Date.now() - startedAt
    try {
      await this.records.save(record)
    } catch (error) {
      this.ctx.logger.warn(`self-curation: could not save the record: ${errorText(error)}`)
    }
    const summary = summarizeRecord(record)
    this.ctx.logger.info(
      `self-curation: ${outcome} in ${summary.rounds} rounds / ${summary.steps} steps, `
      + `~${fmtTokens(record.before ?? 0)} -> ~${fmtTokens(record.after ?? 0)} tokens (session ${sessionId})`,
    )
    this.emitChange(sessionId)
    return record
  }

  /**
   * Apply a round's marks, archiving each original first.
   * @param {any} agent - the agent.
   * @param {import('./src/snapshot.js').Snapshot} snapshot - the round snapshot.
   * @param {import('./src/plan.js').CurationPlan} plan - the round plan.
   * @param {{ provider: string, model: string }} route - the room route.
   * @param {AbortSignal} signal - cancellation.
   * @returns {Promise<{ applied: any[], failed: any[] }>} what was applied and what failed.
   */
  async applyMarks(agent, snapshot, plan, route, signal) {
    const applied = []
    const failed = []
    const archive = this.archive
    // From the tail backwards; each mark is one independent transaction.
    for (const mark of [...plan.marks].reverse()) {
      if (signal.aborted) break
      const nodes = snapshot.nodes.slice(mark.startIdx, mark.endIdx + 1)
      let archivePath
      if (archive !== undefined) {
        try {
          archivePath = await archive.save({ session: agent.session, nodes, span: { low: mark.spanLow, high: mark.spanHigh }, lang: snapshot.lang })
        } catch (error) {
          this.ctx.logger.warn(`self-curation: could not archive seq ${mark.spanLow}-${mark.spanHigh}: ${errorText(error)}`)
        }
      }
      const text = plan.replacementOf(mark, archivePath)
      this.pendingSummaries.set(agent, { summary: [{ type: 'text', text }], provider: route.provider, model: route.model })
      const entry = {
        action: mark.action,
        spanLow: mark.spanLow,
        spanHigh: mark.spanHigh,
        startSeq: mark.startSeq,
        endSeq: mark.endSeq,
        rangeTokens: mark.rangeTokens,
        replacementTokens: mark.replacementTokens,
        text: mark.text,
        archive: archivePath,
      }
      try {
        await this.compactRegion(mark.startSeq, mark.endSeq, agent, signal)
        applied.push(entry)
      } catch (error) {
        failed.push({ ...entry, error: errorText(error) })
        this.ctx.logger.warn(`self-curation: could not apply seq ${mark.spanLow}-${mark.spanHigh}: ${errorText(error)}`)
      } finally {
        this.pendingSummaries.delete(agent)
      }
    }
    return { applied: applied.reverse(), failed }
  }

  /**
   * Request one manual curation. An idle agent is woken at once with a notice
   * whose step is rejected after the curation; a running agent curates when
   * its next step starts; an unloaded session curates when it is next used.
   * @param {string} sessionId - the session id.
   * @param {any} [agent] - the live agent, when the caller has it.
   * @returns {Promise<'now' | 'next-step' | 'next-use'>} when the curation will run.
   */
  async requestCuration(sessionId, agent) {
    if (this.busySessions.has(sessionId)) throw new Error('curation is already running in this session')
    await this.records.updateSession(sessionId, { requested: true })
    const live = agent ?? this.liveAgent(sessionId)
    let when = 'next-use'
    if (live !== undefined) {
      when = 'next-step'
      if (live.status === 'idle') {
        const wake = WAKE_TEXT[this.roomLanguage(live.session)]
        live.followup(createUserMessage({
          content: [{ type: 'text', text: wake.text }],
          source: { kind: WAKE_KIND, form: 'notice', summary: wake.summary },
        }))
        when = 'now'
      }
    }
    this.emitChange(sessionId)
    return when
  }

  /**
   * The live agent of a session, when it is loaded.
   * @param {string} sessionId - the session id.
   * @returns {any | undefined} the agent.
   */
  liveAgent(sessionId) {
    try {
      return this.ctx.get('agents')?.get(sessionId)
    } catch {
      return undefined
    }
  }

  /**
   * What the panel shows for one session, or globally without a session.
   * @param {string | undefined} sessionId - the session id.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<any>} the overview.
   */
  async overview(sessionId, signal) {
    const curation = this.curation
    const base = { enabled: curation.enabled, config: { ...curation }, dataDir: this.dataDir }
    if (sessionId === undefined) return { ...base, sessionId: null, recent: await this.records.recent(30) }
    const settings = await this.records.session(sessionId)
    const agent = this.liveAgent(sessionId)
    const out = {
      ...base,
      sessionId,
      paused: settings.paused,
      requested: settings.requested,
      live: agent !== undefined,
      status: agent?.status ?? null,
      busy: this.busySessions.has(sessionId),
      progress: this.progress.get(sessionId) ?? null,
      failedAt: this.failedAt.get(sessionId) ?? null,
      route: null,
      policy: null,
      tokens: null,
      history: await this.records.history(sessionId, 30),
    }
    const header = agent?.session?.requestHeader?.()
    if (header !== undefined && header.config.provider !== '' && header.config.model !== '') {
      out.route = { provider: header.config.provider, model: header.config.model }
      try {
        // A service can be briefly unavailable while the host recomposes; ask twice.
        const policy = await this.policyFor(header, signal).catch(async () => {
          await new Promise(resolve => setTimeout(resolve, 400))
          return this.policyFor(header, signal)
        })
        const roomWindow = curation.testWindowTokens > 0 ? Math.min(policy.window, curation.testWindowTokens) : policy.window
        out.policy = { ...policy, roomWindow }
        out.tokens = this.ctx.tokenMeter.measure(agent.session, header).totalTokens
      } catch (error) {
        out.policyError = errorText(error)
      }
    }
    return out
  }

  /**
   * Execute one Remote request from the panel.
   * @param {any} request - a validated request.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<any>} the result.
   */
  async handleRequest(request, signal) {
    switch (request.action) {
      case 'overview':
        return this.overview(request.sessionId, signal)
      case 'history':
        return {
          records: request.sessionId === undefined
            ? await this.records.recent(request.limit ?? 50)
            : await this.records.history(request.sessionId, request.limit ?? 50),
        }
      case 'record': {
        const record = await this.records.get(request.sessionId, request.id)
        if (record === undefined) throw new Error(`no record ${request.id}`)
        return record
      }
      case 'session':
        await this.records.updateSession(request.sessionId, { paused: request.paused })
        this.emitChange(request.sessionId)
        return this.overview(request.sessionId, signal)
      case 'curate': {
        if (request.cancel === true) {
          await this.records.updateSession(request.sessionId, { requested: false })
          this.emitChange(request.sessionId)
          return this.overview(request.sessionId, signal)
        }
        if (!this.curation.enabled) throw new Error('self-curation is turned off (curation.enabled = false)')
        const when = await this.requestCuration(request.sessionId)
        return { ...(await this.overview(request.sessionId, signal)), when }
      }
      case 'archive':
        return this.readArchive(request.path)
      default:
        throw new Error('unknown request')
    }
  }

  /**
   * Read one archive file for the panel; only files under the archive directory.
   * @param {string} path - the archive path from a record.
   * @returns {Promise<{ path: string, text: string, bytes: number, truncated: boolean }>} the text.
   */
  async readArchive(path) {
    const root = await realpath(join(this.dataDir, 'archive')).catch(() => undefined)
    const real = await realpath(path).catch(() => undefined)
    if (root === undefined || real === undefined || !real.startsWith(root + sep) || !real.endsWith('.md')) {
      throw new Error('not an archive file of this plugin')
    }
    const info = await stat(real)
    const text = await readFile(real, 'utf8')
    return { path: real, bytes: info.size, truncated: text.length > ARCHIVE_READ_LIMIT, text: text.slice(0, ARCHIVE_READ_LIMIT) }
  }

  /**
   * The `/curate` command.
   * @param {{ agent: any, rawInput: string }} invocation - the command invocation.
   * @returns {Promise<{ kind: 'success' | 'error', text: string }>} the reply.
   */
  async runCommand({ agent, rawInput }) {
    const session = agent.session
    const sessionId = String(session.id)
    const t = COMMAND_TEXT[this.roomLanguage(session)]
    const verb = rawInput.trim().toLowerCase() || 'now'
    try {
      switch (verb) {
        case 'now': {
          if (!this.curation.enabled) return { kind: 'error', text: t.disabled }
          if (this.busySessions.has(sessionId)) return { kind: 'error', text: t.busy }
          const when = await this.requestCuration(sessionId, agent)
          return { kind: 'success', text: when === 'now' ? t.started : t.queuedRunning }
        }
        case 'pause':
          await this.records.updateSession(sessionId, { paused: true })
          this.emitChange(sessionId)
          return { kind: 'success', text: t.paused }
        case 'resume':
          await this.records.updateSession(sessionId, { paused: false })
          this.emitChange(sessionId)
          return { kind: 'success', text: t.resumed }
        case 'cancel':
          await this.records.updateSession(sessionId, { requested: false })
          this.emitChange(sessionId)
          return { kind: 'success', text: t.cancelled }
        case 'status': {
          const overview = await this.overview(sessionId)
          return {
            kind: 'success',
            text: t.status({
              enabled: overview.enabled,
              paused: overview.paused,
              requested: overview.requested,
              tokens: overview.tokens === null ? '?' : fmtTokens(overview.tokens),
              threshold: overview.policy === null ? '?' : fmtTokens(overview.policy.threshold),
              window: overview.policy === null ? '?' : fmtTokens(overview.policy.window),
              last: t.last(overview.history[0]),
            }),
          }
        }
        default:
          return { kind: 'error', text: t.usage }
      }
    } catch (error) {
      return { kind: 'error', text: errorText(error) }
    }
  }
}

export default SelfCurationEngine
