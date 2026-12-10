/**
 * Self-curated context compaction for DeepSeek Harness.
 *
 * A host-level plugin: it changes no agent preset. A prepended `agent/pre-step`
 * listener runs before any preset's own compaction check; when a session
 * crosses the curation threshold, the conversation's own model is shown its
 * whole current context in a private side dialogue (the only place the
 * curation instruction and the `context_curate` tool ever appear) and edits a
 * curation plan: ranges to summarize or omit, chosen by relevance to its
 * current focus. Everything unmarked stays verbatim with its original roles.
 * Each marked range is replaced through the shipped basic backend's region
 * transaction (lock, log-only compaction events, shrink check, replacement
 * message), so the shadowed originals stay in the session log.
 * `context_recall`, which reads them back, is declared only in sessions that
 * have been curated at least once.
 *
 * The plugin owns no overflow recovery, model-switch pressure, or `/compact`:
 * whatever compaction the composition already mounts keeps doing those, and
 * stays the fallback when a curation session fails.
 *
 * Mount it inside a group that isolates `compaction`, so its engine instance
 * never collides with a compaction service the host or a preset provides.
 * @module @kirkchinese/dsh-self-curation
 */

import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { CurationRoomError, runCurationDialogue } from './src/dialogue.js'
import { registerRecallTool } from './src/recall.js'
import { buildSnapshot, renderIndex } from './src/snapshot.js'
import { CURATED_MARK } from './src/plan.js'
import { blocksText, fmtTokens } from './src/text.js'

const natural = () => z.number().step(1).min(0)

/** Curation settings, nested under `curation` beside the basic backend's own settings. */
const CurationConfig = z.object({
  enabled: z.boolean().default(true).description('Run self-curation at the curation threshold; false leaves compaction entirely to the composition.'),
  thresholdTokens: natural().default(0).description('Absolute curation threshold in tokens; 0 derives it from the window.'),
  thresholdRatio: z.number().min(0).max(1).default(0).description('Threshold as a fraction of the context window when thresholdTokens is 0; 0 uses the basic backend formula min(0.8W, W - maxTokens - 65536), which also caps any setting.'),
  safetyMarginTokens: natural().default(32768).description('Threshold is capped at (window - reserved output - this margin).'),
  targetRatio: z.number().min(0.05).max(0.95).default(0.6).description('A commit must bring the context to at most targetRatio × threshold.'),
  protectTailTokens: natural().default(16000).description('Most recent tokens that are always kept verbatim.'),
  segmentTokens: natural().default(24000).description('Long turns are split into index segments of about this size.'),
  maxSteps: z.number().step(1).min(1).default(16).description('Model calls allowed per curation session.'),
  maxOutputTokens: z.number().step(1).min(1024).default(32000).description('Output cap of each curation call.'),
  retryGrowthTokens: natural().default(32000).description('After a failed session, wait for this much growth before trying again.'),
  maxRestarts: z.number().step(1).min(0).default(3).description('Times a curation dialogue may clear its scratch exchanges when it runs out of room; marks are kept.'),
  testRoomTokens: natural().default(0).description('Testing only: pretend the curation dialogue has only this much room beyond its base (0 = the real window).'),
  provider: z.string().default('').description('Curation route provider; empty uses the conversation route.'),
  model: z.string().default('').description('Curation route model; empty uses the conversation route.'),
  logDir: z.string().default('').description('Directory for one JSON record per curation session; empty disables logging.'),
})

/** Error text without throwing on odd values. */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Compaction backend whose pressure path lets the model curate its own context.
 */
export class SelfCurationEngine extends BasicCompactionEngine {
  static inject = ['llm', 'tokenMeter', 'sessions']

  static Config = z.object({
    ...BasicCompactionEngine.Config.dict,
    curation: CurationConfig,
  })

  /**
   * @param {any} ctx - plugin context.
   * @param {any} [config] - basic backend settings plus `curation`.
   */
  constructor(ctx, config = {}) {
    const { curation, ...basic } = config ?? {}
    // The basic backend's own automatic listeners stay off: overflow recovery,
    // model switches and plain pressure belong to the composition's compaction.
    super(ctx, { ...basic, auto: false })
    this.curation = CurationConfig(curation ?? {})
    /** Pre-written summaries handed to the inherited region transaction, per agent. */
    this.pendingSummaries = new WeakMap()
    /** Sessions with a curation in flight. */
    this.busySessions = new WeakSet()
    /** Pressure at the last failed session, per Session. */
    this.failedAt = new WeakMap()
    /** Per-session scan state for "has this session been curated". */
    this.curatedScan = new WeakMap()
    this.debug('engine constructed')
    ctx.on('agent/pre-step', async (payload, next) => {
      const { agent, signal, messages } = payload
      if (this.curation.enabled && !signal.aborted) {
        try {
          await this.curateIfNeeded(agent, signal, messages)
        } catch (error) {
          if (!signal.aborted) this.ctx.logger.warn(`self-curation skipped: ${errorText(error)}`)
        }
      }
      return next()
    }, { prepend: true })
    ctx.inject(['tools'], (toolsCtx) => {
      try {
        registerRecallTool(toolsCtx, ({ agent }) => agent !== undefined && this.isCurated(agent.session))
        this.debug('recall tool registered')
      } catch (error) {
        this.debug(`recall tool registration failed: ${error instanceof Error ? error.stack : String(error)}`)
        throw error
      }
    })
  }

  /**
   * Run one curation when the session is past the curation threshold. Never
   * falls back by itself: the composition's own compaction runs after this
   * listener and acts at its own threshold.
   * @param {any} agent - the agent about to take a step.
   * @param {AbortSignal} signal - turn cancellation.
   * @param {readonly any[]} [incoming] - messages this step is about to admit;
   *   they are not on the surface yet but will be in the next request.
   * @returns {Promise<any>} the last applied compaction result, or null.
   */
  async curateIfNeeded(agent, signal, incoming = []) {
    const session = agent.session
    const header = session.requestHeader()
    if (header === undefined || header.config.provider === '' || header.config.model === '') return null
    if (this.busySessions.has(session)) return null

    const policy = await this.curationPolicy(header, signal)
    const measurement = this.ctx.tokenMeter.measure(session, header)
    let incomingTokens = 0
    for (const message of incoming) incomingTokens += this.ctx.tokenMeter.estimateMessage(message)
    const pressure = measurement.totalTokens + incomingTokens
    if (pressure < policy.threshold) return null
    const failedAt = this.failedAt.get(session)
    if (failedAt !== undefined && pressure < failedAt + this.curation.retryGrowthTokens) return null

    this.busySessions.add(session)
    try {
      const result = await this.curate(agent, header, measurement, { ...policy, incomingTokens }, signal)
      this.failedAt.delete(session)
      return result
    } catch (error) {
      if (signal.aborted) throw error
      this.failedAt.set(session, pressure)
      this.ctx.logger.warn(`self-curation failed: ${errorText(error)}; the composition's own compaction remains the fallback`)
      return null
    } finally {
      this.busySessions.delete(session)
    }
  }

  /**
   * Whether the session holds at least one self-curated replacement; scans
   * only events appended since the previous call.
   * @param {any} session - the agent-owned Session.
   * @returns {boolean} true once a curated replacement exists.
   */
  isCurated(session) {
    let state = this.curatedScan.get(session)
    if (state === undefined) {
      state = { scanned: 0, found: false }
      this.curatedScan.set(session, state)
    }
    if (state.found) return true
    for (let seq = state.scanned; seq < session.seq; seq += 1) {
      const event = session.eventAt(seq)
      if (event?.type === 'user/message' && blocksText(event.data?.content).includes(CURATED_MARK)) {
        state.found = true
        break
      }
    }
    state.scanned = session.seq
    return state.found
  }

  /**
   * Hand a pre-written curated summary to the inherited region transaction;
   * fall back to the basic summarizer otherwise.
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
   * Resolve the curation threshold and commit target for the routed model.
   * @param {any} header - latest durable request header.
   * @param {AbortSignal} signal - cancellation.
   * @returns {Promise<{ window: number, reserve: number, threshold: number, target: number }>} policy.
   */
  async curationPolicy(header, signal) {
    const { provider, model } = header.config
    const info = await this.ctx.llm.resolveModelInfo(provider, model, signal)
    const window = info.context?.contextWindow
    if (window === undefined) throw new Error(`self-curation: no context window for ${provider}/${model}`)
    const reserve = header.config.maxTokens ?? info.defaultMaxTokens ?? 0
    const cfg = this.curation
    // The composition's compaction checks after this listener; with default
    // settings it fires at the basic formula, so a higher curation threshold
    // would never be reached.
    const basicDefault = Math.floor(Math.min(window * 0.8, window - reserve - 65_536))
    let threshold = cfg.thresholdTokens > 0
      ? cfg.thresholdTokens
      : cfg.thresholdRatio > 0
        ? Math.floor(window * cfg.thresholdRatio)
        : basicDefault
    threshold = Math.min(threshold, basicDefault, window - reserve - cfg.safetyMarginTokens)
    if (threshold <= 0) throw new Error(`self-curation: no usable threshold for ${provider}/${model}`)
    return { window, reserve, threshold, target: Math.floor(threshold * cfg.targetRatio) }
  }

  /**
   * Run one curation session and apply its committed plan.
   * @param {any} agent - the agent.
   * @param {any} header - latest durable request header.
   * @param {any} measurement - pressure measurement at session start.
   * @param {{ threshold: number, target: number }} policy - resolved policy.
   * @param {AbortSignal} signal - cancellation.
   * @returns {Promise<any>} the last applied compaction result.
   */
  async curate(agent, header, measurement, policy, signal) {
    const session = agent.session
    const startedAt = Date.now()
    const route = this.curation.provider !== '' && this.curation.model !== ''
      ? { provider: this.curation.provider, model: this.curation.model }
      : { provider: header.config.provider, model: header.config.model }
    const snapshot = buildSnapshot(session, measurement, this.curation)
    if (snapshot.segments.length === 0) throw new Error('nothing curatable outside the protected head and tail')
    this.ctx.logger.info(
      `self-curation: session ${session.id} at ~${fmtTokens(measurement.totalTokens)} tokens `
      + `(threshold ${fmtTokens(policy.threshold)}, target ${fmtTokens(policy.target)}), ${snapshot.segments.length} segments`,
    )

    const record = {
      version: 1,
      startedAt: new Date(startedAt).toISOString(),
      sessionId: session.id,
      route,
      policy,
      before: measurement.totalTokens,
      index: renderIndex(snapshot),
      protected: { headTokens: snapshot.headTokens, tailTokens: snapshot.tailTokens },
    }
    let dialogue
    try {
      dialogue = await runCurationDialogue({
        ctx: this.ctx, session, header, snapshot, policy, config: this.curation, route, signal,
      })
    } catch (error) {
      await this.writeLog({ ...record, outcome: error instanceof CurationRoomError ? 'no-room' : 'dialogue-failed', error: errorText(error), durationMs: Date.now() - startedAt })
      throw error
    }

    const applied = []
    const failed = []
    let last = null
    // Apply from the tail backwards; each mark is one independent transaction.
    for (const mark of [...dialogue.plan.marks].reverse()) {
      signal.throwIfAborted()
      this.pendingSummaries.set(agent, {
        summary: [{ type: 'text', text: mark.replacement }],
        provider: route.provider,
        model: route.model,
      })
      try {
        last = await this.compactRegion(mark.startSeq, mark.endSeq, agent, signal)
        applied.push(mark)
      } catch (error) {
        failed.push({ mark, error: errorText(error) })
        this.ctx.logger.warn(`self-curation: could not apply seq ${mark.startSeq}-${mark.endSeq}: ${errorText(error)}`)
      } finally {
        this.pendingSummaries.delete(agent)
      }
    }
    const after = this.ctx.tokenMeter.measure(session, header).totalTokens
    await this.writeLog({
      ...record,
      outcome: applied.length > 0 ? 'applied' : 'nothing-applied',
      after,
      steps: dialogue.steps,
      restarts: dialogue.restarts,
      usage: dialogue.usage,
      marks: dialogue.plan.marks.map(({ startSeq, endSeq, spanLow, spanHigh, action, text, rangeTokens, replacementTokens }) => ({
        startSeq, endSeq, spanLow, spanHigh, action, text, rangeTokens, replacementTokens,
      })),
      failed: failed.map(({ mark, error }) => ({ startSeq: mark.startSeq, endSeq: mark.endSeq, error })),
      transcript: dialogue.transcript,
      durationMs: Date.now() - startedAt,
    })
    this.ctx.logger.info(
      `self-curation: applied ${applied.length}/${dialogue.plan.marks.length} marks in ${dialogue.steps} steps (${dialogue.restarts} restarts), `
      + `~${fmtTokens(measurement.totalTokens)} -> ~${fmtTokens(after)} tokens`,
    )
    if (last === null) throw new Error('no curated range could be applied')
    const scan = this.curatedScan.get(session)
    if (scan === undefined) this.curatedScan.set(session, { scanned: 0, found: true })
    else scan.found = true
    if (after >= policy.threshold) this.failedAt.set(session, after)
    return last
  }

  /**
   * Append one diagnostic line to `<logDir>/debug.log` when logging is configured.
   * @param {string} line - the message.
   */
  debug(line) {
    if (this.curation?.logDir === undefined || this.curation.logDir === '') return
    mkdir(this.curation.logDir, { recursive: true })
      .then(() => appendFile(join(this.curation.logDir, 'debug.log'), `${new Date().toISOString()} ${line}\n`))
      .catch(() => {})
  }

  /**
   * Write one curation record when logging is configured; never throws.
   * @param {object} record - the record.
   */
  async writeLog(record) {
    if (this.curation.logDir === '') return
    try {
      await mkdir(this.curation.logDir, { recursive: true })
      const stamp = record.startedAt.replace(/[:.]/g, '-')
      await writeFile(join(this.curation.logDir, `${stamp}-${record.sessionId}.json`), `${JSON.stringify(record, null, 2)}\n`)
    } catch (error) {
      this.ctx.logger.warn(`self-curation: log write failed: ${errorText(error)}`)
    }
  }
}

export default SelfCurationEngine
