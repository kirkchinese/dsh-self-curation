/**
 * Self-curated context for DeepSeek Harness.
 *
 * A host-level plugin that changes no agent preset. When a session's context
 * reaches the curation threshold, the agent's next step waits in the curation
 * room until the conversation's own model has curated it:
 *
 * - each round shows the model its whole context (folded only when it would not
 *   fit otherwise), followed by one instruction message; the model answers with
 *   `<curate>` commands in its reply, so the request keeps the conversation's
 *   exact prefix: system prompt, tool declarations and tool history are
 *   untouched and the prompt cache applies;
 * - at the end of every round the marks are applied together, in the event shape
 *   DSH's own compaction writes; a round that ends without done hands over to
 *   the next one, which tells the model the curation is not finished;
 * - the original of every curated range is archived as a private file whose path
 *   the replacement carries, readable with the agent's ordinary `read` and
 *   `grep` tools.
 *
 * Every curation, automatic or asked for, is one run of the `curate` command in
 * the session log that the engine writes itself, and everything it changes
 * belongs to that run, so the chat shows one row for it. A `/curate` that a
 * person types returns at once: the message box waits for a command, and a
 * curation can take minutes. An idle agent curates in its maintenance phase,
 * outside any turn.
 *
 * Overflow recovery and `/compact` stay with the composition's own compaction,
 * which is also the fallback when the room gives up.
 * @module @kirkchinese/dsh-self-curation
 */

import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import manifest from './package.json' with { type: 'json' }
import { ArchiveStore } from './src/archive.js'
import { COMMAND, SWITCH_ID, choiceAtSource, choiceOf, loggedChoice } from './src/choice.js'
import { inspectCoexistence } from './src/coexist.js'
import { buildView } from './src/fold.js'
import { activity, originalPage, pointList, recentPoints, saveCheckpoint } from './src/history.js'
import { CLEAR_REQUEST, MIN_GAIN, ModelRequests, heldUntil } from './src/model-request.js'
import { Interviews, sinceLast } from './src/interview.js'
import { IdleCurations } from './src/idle.js'
import { environment } from './src/outline.js'
import { TOO_SMALL, compactionThreshold, resolvePolicy } from './src/policy.js'
import { Prices } from './src/price.js'
import { RecordStore, summarizeRecord } from './src/records.js'
import { CurationRemote, PACKAGE } from './src/remote.js'
import { previewRestore, restoreMark } from './src/restore.js'
import { SAFETY_TOKENS, addUsage, runRound } from './src/room.js'
import { headerAfterSwitch, isRouted, routeName } from './src/route.js'
import { earlierNotes, isRemark } from './src/notes.js'
import { buildSnapshot, describeOrigin, turnStarts } from './src/snapshot.js'
import { StorageKeeper } from './src/storage.js'
import { blocksText, fmtTokens, looksCjk } from './src/text.js'
import { openBrackets, replaceRanges } from './src/transaction.js'

const natural = () => z.number().step(1).min(0)

/** Tokens the room instruction is assumed to take when deciding whether to fold. */
const INSTRUCTION_TOKENS = 12_000
/** How long DSH waits at most, in milliseconds: for what the disk says about a conversation it opens, and for work in flight at an unload. */
const PATIENCE = 5000
/** Longest request a person can attach to a curation. */
export const NOTE_LIMIT = 2000

/** Curation settings; all of them apply without a restart. */
export const CurationConfig = z.object({
  conversations: z.union(['all', 'chosen', 'none']).default('all').description('Which conversations are curated without being asked: all of them, only those turned on in their panel or with /curate on, or none, which turns the plugin off. What was chosen for a conversation comes first.'),
  roomRatio: z.number().min(0.1).max(0.6).default(0.35).description('Share of the context window kept free for the curation room, up to roomLimitTokens.'),
  roomLimitTokens: natural().default(100_000).description('Most tokens to keep free for the curation room, however large the window; 0 sets no limit. Most curations used less than 40K of it, the largest 100K.'),
  thresholdTokens: natural().default(0).description('Absolute curation threshold in tokens; 0 derives it from roomRatio. Always capped at the trigger of DSH\'s own compaction.'),
  modelRequests: z.boolean().default(true).description('Let the model request curation in conversations with automatic curation on.'),
  idleCuration: z.boolean().default(false).description('Curate once during a long idle period after a completed turn.'),
  idleRatio: z.number().min(0.1).max(1).default(0.8).description('Minimum share of the automatic threshold for idle curation.'),
  idleMinutes: z.number().step(1).min(1).max(1440).default(50).description('Minutes since the last request before idle curation.'),
  requestRatio: z.union(['40', '50', '60', '70', '80', '0']).default('60').description('When the model can request curation, as a percentage of the automatic threshold; 0 sets no minimum.'),
  roomFull: z.union(['continue', 'return']).default('continue').description('When the room fills up, keep the marks and either clear scratch work to continue or return to the conversation.'),
  archiveLimitMB: natural().default(1024).description('Space the archived originals may take, in MB; 0 sets no limit.'),
  provider: z.string().default('').description('Provider of the model that curates; empty uses the conversation\'s own.'),
  model: z.string().default('').description('Model that curates; empty uses the conversation\'s own.'),
  subagents: z.boolean().default(false).description('Also curate subagent sessions automatically, when the conversation that started them is. They are usually short-lived and need no continuity.'),
  archive: z.boolean().default(true).description('Save the original of every curated range as a private file the agent can read back.'),
  debug: z.boolean().default(false).description('Ask the model about each curation in the background and keep the last five rooms in memory for follow-up questions. Answers are saved in the records.'),
  protectTailTokens: natural().default(0).description('Additional recent tokens to keep verbatim, beyond the latest user message and unread tool results.'),
  segmentTokens: natural().default(24000).description('Long turns are split into index segments of about this size.'),
  minRoomRatio: z.number().min(0.02).max(0.5).default(0.08).description('When less than this share of the window would be left for the room, the largest nodes are shown folded.'),
  maxRounds: z.number().step(1).min(1).default(6).description('Rounds the room may take before it gives up (also after two rounds without progress).'),
  maxSteps: z.number().step(1).min(1).default(16).description('Model calls per round.'),
  maxRestarts: z.number().step(1).min(0).default(3).description('Times a round may clear its scratch exchanges when it runs out of room; marks are kept.'),
  maxOutputTokens: z.number().step(1).min(4096).default(32000).description('Output cap of each room call.'),
  retryGrowthTokens: natural().default(32000).description('After curation, wait for this much growth before another automatic or model-requested curation.'),
  safetyMarginTokens: natural().default(32768).description('The threshold stays this far below the main conversation input limit.'),
  dataDir: z.string().default('').description('Directory for records and archives; empty uses <DSH home>/data/self-curation.'),
  testRoomTokens: natural().default(0).description('Testing only: pretend the room has only this much space beyond its base (0 = the real window).'),
  testWindowTokens: natural().default(0).description('Testing only: pretend the window is this size when sizing the room and folding (thresholds still use the real window).'),
})

/**
 * Wait for something that need not listen to the signal itself. The listener has
 * to be taken off again: Node keeps a combined signal for as long as something
 * listens to it, and with it whatever came out of the wait.
 */
async function abortable(signal, work) {
  let stop
  const aborted = new Promise((_, reject) => {
    stop = () => reject(signal.reason)
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
  })
  try {
    return await Promise.race([work, aborted])
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

/** Wait for something, but not for ever. */
const within = (ms, work) => abortable(AbortSignal.timeout(ms), work).catch(() => undefined)

/** Error text without throwing on odd values. */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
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

/** A time span for people. */
function duration(ms, lang) {
  const seconds = Math.max(1, Math.round((ms ?? 0) / 1000))
  if (seconds < 60) return lang === 'zh' ? `${seconds} 秒` : `${seconds} s`
  const minutes = Math.floor(seconds / 60)
  return lang === 'zh' ? `${minutes} 分 ${seconds % 60} 秒` : `${minutes} min ${seconds % 60} s`
}

/** What the chat row, the command line and the log say about a finished curation. */
const RESULT_TEXT = {
  zh: {
    size: s => `${fmtTokens(s.before ?? 0)} → ${fmtTokens(s.after ?? 0)}`,
    marks: s => [s.summarized > 0 && `概括 ${s.summarized} 处`, s.dropped > 0 && `省略 ${s.dropped} 处`].filter(Boolean).join('，') || (s.notesChanged ? '更新要点' : ''),
    done: (size, marks, time) => `整理完成：${size}，${marks}，用时 ${time}。`,
    nothing: '这次没有需要整理的内容。',
    notes: '要点已更新，其余没有改动。',
    stopped: (size, marks) => (marks === '' ? '已停止，没有改动。' : `已停止，已经整理好的部分保留：${size}，${marks}。`),
    cancelled: marks => (marks === '' ? '整理已取消，没有改动。' : `整理已取消。取消前已经整理好的部分保留：${marks}。`),
    unfinished: (size, marks, error) => `${marks === '' ? '这次没能整理' : `没有整理到位：${size}，${marks}`}${error ? `（${error}）` : ''}。对话可以继续；上下文再变长时会再试一次，接近上限时由 DSH 自带的压缩处理。`,
    interrupted: '整理中断了（程序退出，或插件被关闭）。已经整理好的部分保留，其余没有改动。',
  },
  en: {
    size: s => `${fmtTokens(s.before ?? 0)} → ${fmtTokens(s.after ?? 0)}`,
    marks: s => [s.summarized > 0 && `${s.summarized} summarized`, s.dropped > 0 && `${s.dropped} omitted`].filter(Boolean).join(', ') || (s.notesChanged ? 'notes renewed' : ''),
    done: (size, marks, time) => `Curated: ${size}, ${marks}, in ${time}.`,
    nothing: 'Nothing needed curating this time.',
    notes: 'The notes were renewed; nothing else was changed.',
    stopped: (size, marks) => (marks === '' ? 'Stopped; nothing was changed.' : `Stopped. What was already curated is kept: ${size}, ${marks}.`),
    cancelled: marks => (marks === '' ? 'Curation cancelled; nothing was changed.' : `Curation cancelled. What was already curated is kept: ${marks}.`),
    unfinished: (size, marks, error) => `${marks === '' ? 'The context could not be curated this time' : `Curated only in part: ${size}, ${marks}`}${error ? ` (${error})` : ''}. The conversation can go on: it is tried again when the context has grown, and DSH's own compaction takes over near the limit.`,
    interrupted: 'The curation was interrupted (the program exited, or the plugin was turned off). What was already curated is kept; the rest was not changed.',
  },
}

/**
 * One sentence about how a curation ended.
 * @param {any} summary - a record summary.
 * @param {'zh'|'en'} lang - language.
 * @returns {{ kind: 'success' | 'error', text: string }} the command outcome.
 */
export function describeResult(summary, lang) {
  const t = RESULT_TEXT[lang]
  const size = t.size(summary)
  const marks = t.marks(summary)
  switch (summary.outcome) {
    case 'done':
      return { kind: 'success', text: summary.summarized + summary.dropped > 0 ? t.done(size, marks, duration(summary.durationMs, lang)) : summary.notesChanged ? t.notes : t.nothing }
    case 'nothing-curatable':
      return { kind: 'success', text: t.nothing }
    case 'stopped':
      return { kind: 'success', text: t.stopped(size, marks) }
    case 'cancelled':
      return { kind: 'error', text: t.cancelled(marks) }
    case 'interrupted':
      return { kind: 'error', text: t.interrupted }
    default:
      return { kind: 'error', text: t.unfinished(size, marks, summary.error) }
  }
}

/** Replies of the `/curate` command that are not results. */
const COMMAND_TEXT = {
  zh: {
    started: '开始整理。',
    queued: '已安排：这一步做完就整理。',
    busy: '正在整理中。',
    empty: '这个对话还没有可以整理的内容。',
    on: '这个对话会自动整理。',
    off: '这个对话不再自动整理。需要时仍可以用 /curate 手动整理。',
    follows: '子智能体对话跟随父对话，请到父对话里打开或关闭。',
    stopping: '正在停止，已经整理好的部分会保留。',
    unqueued: '已取消安排好的整理。',
    idle: '现在没有在整理。',
    refused: error => `没能开始整理：${error?.code === TOO_SMALL ? '这个模型的窗口太小，留不出整理的空间' : errorText(error)}。`,
    disabled: '自整理已在插件设置里关闭。',
    status: (s) => {
      const state = !s.enabled ? '自整理已关闭' : s.busy ? '正在整理' : s.requested ? '已安排一次整理' : s.automatic ? '这个对话会自动整理' : '这个对话不自动整理'
      if (s.tokens === null || s.policy === null) return `${state}。`
      const { threshold, compactsAt, window } = s.policy
      const next = s.automatic ? `，到 ${fmtTokens(threshold)} 时整理` : compactsAt === null ? '' : `，最晚到约 ${fmtTokens(compactsAt)} 时由 DSH 自带的压缩处理`
      return `${state}。已用 ${fmtTokens(s.tokens)}${next}（窗口 ${fmtTokens(window)}）。`
    },
    last: text => `上次：${text}`,
  },
  en: {
    started: 'Curating the context.',
    queued: 'Queued: the context is curated as soon as the current step ends.',
    busy: 'The context is being curated.',
    empty: 'This conversation has nothing to curate yet.',
    on: 'This conversation is curated automatically.',
    off: 'This conversation is no longer curated automatically. /curate still works.',
    follows: 'A subagent goes along with the conversation that started it. Turn it on or off there.',
    stopping: 'Stopping; what is already curated is kept.',
    unqueued: 'The queued curation was cancelled.',
    idle: 'No curation is running.',
    refused: error => `The curation could not start: ${error?.code === TOO_SMALL ? 'this model\'s window is too small to leave room for it' : errorText(error)}.`,
    disabled: 'Self-curation is turned off in the plugin settings.',
    status: (s) => {
      const state = !s.enabled ? 'Self-curation is off' : s.busy ? 'Curating now' : s.requested ? 'One curation is queued' : s.automatic ? 'This conversation is curated automatically' : 'This conversation is not curated automatically'
      if (s.tokens === null || s.policy === null) return `${state}.`
      const { threshold, compactsAt, window } = s.policy
      const next = s.automatic ? `; curates at ${fmtTokens(threshold)}` : compactsAt === null ? '' : `; DSH compacts it at about ${fmtTokens(compactsAt)} at the latest`
      return `${state}. Used ${fmtTokens(s.tokens)}${next} (window ${fmtTokens(window)}).`
    },
    last: text => `Last time: ${text}`,
  },
}

/**
 * @typedef {object} Room - an open curation.
 * @property {string} commandId - its run of the `curate` command.
 * @property {AbortController} stop - ends the curation early; its marks are applied.
 * @property {any} progress - what the panel and the chat row show.
 * @property {Promise<any>} work - settles when nothing about it is written any more.
 */

/** The plugin: decides when to curate, runs the room, and applies its marks. */
export class SelfCurationEngine {
  static inject = ['llm', 'tokenMeter', 'sessions']

  static Config = z.object({ curation: CurationConfig.volatile() })

  /**
   * @param {any} ctx - plugin context.
   * @param {{ curation?: any }} [config] - the volatile `curation` settings, or a plain object.
   */
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.curationRef = config?.curation
    /** Open curations by session id. @type {Map<string, Room>} */
    this.rooms = new Map()
    /** Real tokens per estimated one, by route, as last seen; for a context whose log does not tell. @type {Map<string, number>} */
    this.prices = new Prices()
    /** Curations being prepared, by session: they can still be called off. @type {Map<string, { manual: boolean, off: AbortController }>} */
    this.preparing = new Map()
    /** Sessions where a curation was asked for while the idle agent was at work outside a turn. */
    this.waiting = new Set()
    /** Reasons already logged for not curating. */
    this.warned = new Set()
    /** Status displays, and the conversation each one shows. @type {Set<{ sessionId: string, notify: () => void }>} */
    this.displays = new Set()
    /** Aborted when the plugin unloads. */
    this.lifetime = new AbortController()
    /** Work in flight, awaited on unload: curations, and choices being stored. */
    this.active = new Set()
    /** The latest choice of each conversation, until it is stored. @type {Map<string, Promise<void>>} */
    this.choosing = new Map()
    /** What conversations that are not loaded are: subagents, and of which one. @type {Map<string, { origin?: string, parentSession?: string }>} */
    this.headers = new Map()
    this.requests = new ModelRequests(this)
    this.idle = new IdleCurations(this)
    this.interviews = new Interviews(this)

    ctx.effect(() => async () => {
      this.lifetime.abort(new Error('self-curation was unloaded'))
      await this.interviews.configure()
      await within(PATIENCE, Promise.allSettled(this.active))
      // What still waits for the disk must not write over what comes next.
      if (this.recordStore !== undefined) this.recordStore.closed = true
    }, 'self-curation: open curations')
    ctx.effect(() => this.storage.start(), 'self-curation: storage check')

    ctx.on('agent/pre-step', (payload, next) => this.handlePreStep(payload, next), { prepend: true })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') void this.onIdle(agent)
      else this.emitChange(String(agent.session.id))
    })
    ctx.on('agent/created', async ({ agent, source }) => {
      void this.recover(agent)
      await within(PATIENCE, this.finishing(this.adoptChoice(agent, source)))
    })
    // The plugin can be turned on while conversations are open.
    for (const agent of ctx.get('agents')?.list() ?? []) void this.finishing(this.adoptChoice(agent, 'resume'))
    ctx.on('loader/volatile-update', () => {
      this.interviews.configure()
      this.emitChange('*')
      for (const agent of ctx.get('agents')?.list() ?? []) this.requests.attach(agent)
    })
    // DSH 0.4 announces deleted sessions so that plugins drop what they keep about them.
    ctx.on('workspace/session-deleted', ({ sessionIds }) => this.storage.forget(sessionIds.map(String)))

    ctx.plugin(CurationRemote, {
      engine: this,
      request: (request, signal) => this.handleRequest(request, signal),
      overview: (sessionId, signal) => this.overview(sessionId, signal),
      subscribe: (sessionId, notify) => {
        const display = { sessionId, notify }
        this.displays.add(display)
        return () => this.displays.delete(display)
      },
    })

    ctx.inject(['commands'], (commandsCtx) => {
      commandsCtx.effect(() => commandsCtx.commands.register({
        definitionId: PACKAGE,
        name: COMMAND,
        description: 'Curate context or save a checkpoint. Add a request or use save, on, off, stop, status.',
        input: { hint: '[what to keep | save title | on | off | stop | status]' },
        handler: invocation => this.runCommand(invocation),
      }), 'self-curation: /curate')
    })
  }

  /** @returns {ReturnType<typeof CurationConfig>} the current curation settings. */
  get curation() {
    const raw = this.curationRef !== null && typeof this.curationRef?.get === 'function' ? this.curationRef.get() : this.curationRef
    if (this.parsedFrom !== raw || this.parsedCuration === undefined) {
      this.parsedFrom = raw
      this.parsedCuration = CurationConfig(raw ?? {})
      // Schemastery passes unknown keys through, and with them settings that no longer exist.
      for (const gone of ['targetRatio', 'language']) delete this.parsedCuration[gone]
    }
    return this.parsedCuration
  }

  /** @returns {boolean} false when the setting turns the whole plugin off. */
  get enabled() {
    return this.curation.conversations !== 'none'
  }

  /** @returns {string} the data directory for records and archives. */
  get dataDir() {
    return resolveDataDir(this.curation.dataDir)
  }

  /** @returns {RecordStore} records and per-session state under the data directory. */
  get records() {
    const dir = this.dataDir
    if (this.recordStore?.dir !== dir) this.recordStore = new RecordStore(dir, this.storage)
    return this.recordStore
  }

  /** @returns {ArchiveStore} the archived originals under the data directory. */
  get archive() {
    const dir = join(this.dataDir, 'archive')
    if (this.archiveStore?.dir !== dir) this.archiveStore = new ArchiveStore(dir, this.ctx)
    return this.archiveStore
  }

  /** @returns {StorageKeeper} accounting and cleanup of the data directory. */
  get storage() {
    const limitBytes = this.curation.archiveLimitMB * 1024 * 1024
    if (this.storageKeeper?.dataDir !== this.dataDir) {
      this.storageKeeper = new StorageKeeper({ ctx: this.ctx, engine: this, dataDir: this.dataDir })
    }
    this.storageKeeper.limitBytes = limitBytes
    return this.storageKeeper
  }

  /**
   * Notify status listeners that a session's curation state changed.
   * @param {string} sessionId - the session id, or '*' for every session.
   */
  emitChange(sessionId) {
    for (const display of this.displays) {
      if (sessionId !== '*' && sessionId !== display.sessionId) continue
      try {
        display.notify()
      } catch {
        // a failing listener never affects the agent
      }
    }
  }

  /**
   * Store something about a session; a full or read-only disk must not stop a curation.
   * @param {string} sessionId - the session id.
   * @param {Parameters<RecordStore['update']>[1]} patch - fields to change.
   */
  async remember(sessionId, patch) {
    try {
      await this.records.update(sessionId, patch)
    } catch (error) {
      this.ctx.logger.warn(`self-curation: could not store the state of ${sessionId}: ${errorText(error)}`)
    }
  }

  /**
   * After a curation or a restore: let the context grow before it is curated by itself again.
   * @param {string} sessionId - the session id.
   * @param {number} tokens - the size of the context now.
   * @param {number} threshold - where it is curated otherwise.
   */
  async hold(sessionId, tokens, threshold) {
    const holdUntil = tokens + this.curation.retryGrowthTokens
    const heldAt = this.ctx.sessions.get(sessionId)?.seq
    await this.remember(sessionId, { lastSize: tokens, heldAt, ...(holdUntil > threshold ? { holdUntil, holdFor: threshold } : { holdUntil: null, holdFor: null }) })
  }

  /**
   * Update the live progress of an open curation.
   * @param {string} sessionId - the session id.
   * @param {object} progress - fields to change.
   */
  setProgress(sessionId, progress) {
    const room = this.rooms.get(sessionId)
    if (room === undefined) return
    room.progress = { ...room.progress, ...progress }
    this.emitChange(sessionId)
  }

  // -------------------------------------------------------------- which conversations

  /**
   * What was chosen for a conversation. A subagent goes along with the one that started it, directly or through others.
   * @param {string} sessionId - the session id.
   * @returns {Promise<boolean | null>} whether to curate it without being asked; null when the setting decides.
   */
  async choiceFor(sessionId) {
    const seen = new Set()
    let id = String(sessionId)
    for (;;) {
      const { origin, parentSession } = await this.headerOf(id)
      if (origin !== 'subagent' || parentSession === undefined || seen.has(id)) return (await this.records.state(id)).automatic
      seen.add(id)
      id = String(parentSession)
    }
  }

  /**
   * What a conversation is. DSH can go on with a subagent whose parent is not loaded, and is a subagent itself.
   * @param {string} sessionId - the session id.
   * @returns {Promise<{ origin?: string, parentSession?: string }>} its header, which never changes; empty when it is not known.
   */
  async headerOf(sessionId) {
    const known = this.ctx.sessions.get(sessionId)?.header ?? this.headers.get(sessionId)
    if (known !== undefined) return known
    const stored = (await this.ctx.get('sessionPersistence')?.stat(sessionId).catch(() => undefined))?.header
    if (stored === undefined) return {}
    const { origin, parentSession } = stored
    this.headers.set(sessionId, { origin, parentSession })
    return { origin, parentSession }
  }

  /**
   * Let an unload wait for some work.
   * @template T
   * @param {Promise<T>} work - the work.
   * @returns {Promise<T>} the same.
   */
  finishing(work) {
    this.active.add(work)
    const settled = () => { this.active.delete(work) }
    work.then(settled, settled)
    return work
  }

  /**
   * @param {string} sessionId - the session id.
   * @returns {Promise<boolean>} whether it is curated without being asked.
   */
  async isAutomatic(sessionId) {
    const { conversations, subagents } = this.curation
    if (conversations === 'none') return false
    if (!subagents && (await this.headerOf(sessionId)).origin === 'subagent') return false
    return await this.choiceFor(sessionId) ?? conversations === 'all'
  }

  /**
   * Turn automatic curation of one conversation on or off. One that is about to start is called off.
   * @param {string} sessionId - the session id.
   * @param {boolean} automatic - on.
   * @param {{ typed?: boolean }} [options] - it was typed, so DSH has put it in the log.
   */
  choose(sessionId, automatic, options) {
    // One after the other, so that one that fails takes back nothing but itself.
    const work = (this.choosing.get(sessionId) ?? Promise.resolve()).then(() => this.storeChoice(sessionId, automatic, options))
    this.choosing.set(sessionId, work.catch(() => undefined))
    return this.finishing(work)
  }

  /** See {@link choose}. */
  async storeChoice(sessionId, automatic, { typed = false } = {}) {
    if ((await this.headerOf(sessionId)).origin === 'subagent') throw new Error('a subagent goes along with the conversation that started it')
    const agent = this.liveAgent(sessionId)
    const session = agent?.session
    const before = await this.records.state(sessionId)
    try {
      await this.records.update(sessionId, ({ modelRequest }) => ({ automatic, ...(!automatic && modelRequest ? this.requests.withdraw(sessionId, modelRequest) : {}) }))
    } catch (error) {
      // What cannot be stored would be forgotten with a restart, so it does not count until then either.
      await this.remember(sessionId, { automatic: before.automatic })
      throw error
    }
    // A conversation that is not loaded gets it from {@link adoptChoice} when it is.
    if (!typed && session !== undefined && !this.records.closed) this.logChoice(session, automatic)
    if (automatic) this.requests.attach(agent)
    else this.idle.cancel(sessionId)
    this.emitChange('*')
  }

  /**
   * Put a choice in the log, where forks find it.
   * @param {any} session - the Session.
   * @param {boolean} automatic - the choice.
   */
  logChoice(session, automatic) {
    const commandId = `${SWITCH_ID}${randomUUID()}`
    const word = automatic ? 'on' : 'off'
    this.openRow(session, commandId, word)
    this.closeRow(session, commandId, { kind: 'success', text: COMMAND_TEXT[this.replyLanguage(session)][word] })
  }

  /**
   * A conversation was opened or made. What is remembered for it goes into its log, where that says something else;
   * when nothing is, as for a new fork, it goes on with what it was forked from.
   * @param {any} agent - the agent.
   * @param {string} source - `resume`, or how it was made.
   */
  async adoptChoice(agent, source) {
    const { session } = agent
    const sessionId = String(session.id)
    if (session.header.origin === 'subagent') return
    try {
      const logged = loggedChoice(session)
      let { automatic } = await this.records.state(sessionId)
      if (automatic === null) {
        const known = source === 'resume' ? undefined : await choiceAtSource(session, new Set([...this.displays].map(display => display.sessionId)), {
          query: this.ctx.get('sessionQuery'), choice: id => this.choiceFor(id), signal: AbortSignal.timeout(PATIENCE),
        })
        const inherited = known ?? logged
        if (inherited === null) return
        // Somebody may have chosen meanwhile.
        ;({ automatic } = await this.records.update(sessionId, state => (state.automatic === null ? { automatic: inherited } : {})))
        this.emitChange(sessionId)
      }
      if (automatic !== logged) this.logChoice(session, automatic)
    } catch (error) {
      this.ctx.logger.warn(`self-curation: could not take over the choice for ${sessionId}: ${errorText(error)}`)
    } finally {
      this.requests.attach(agent)
    }
  }

  // -------------------------------------------------------------- when to curate

  /**
   * The `agent/pre-step` listener: a due curation runs before the step goes on.
   * @param {{ agent: any, signal: AbortSignal, messages?: any[], modelSelection?: any, turn: number, step: number }} payload - the proposed step.
   * @param {() => Promise<any>} next - the rest of the waterfall.
   * @returns {Promise<any>} the step decision.
   */
  async handlePreStep({ agent, signal, messages = [], modelSelection, turn, step }, next) {
    const sessionId = String(agent.session.id)
    let candidate
    if (!signal.aborted && this.enabled && !this.rooms.has(sessionId) && await this.wanted(sessionId, signal)) {
      await this.prepare(agent, { incoming: messages, selection: modelSelection, signal }, now => {
        const { modelRequest } = now.state
        if (!now.due && modelRequest?.when === 'turn_end' && modelRequest.turn != null && modelRequest.turn === turn && openBrackets(agent.session).turn === turn) return
        if (now.state.requested) return this.queued(now.state)
        if (now.due) return { manual: false, note: '' }
        candidate = now
      })
    }
    const decision = await next()
    if (!candidate || signal.aborted || decision.kind === 'reject' || !decision.messages.length && (step === 1 || messages.length)) return decision
    try {
      if (this.rooms.has(sessionId) || !await this.isAutomatic(sessionId) || (await this.records.state(sessionId)).requested) return decision
      const reminder = this.requests.reminder(agent, candidate)
      return reminder ? { ...decision, messages: [...decision.messages, reminder] } : decision
    } catch (error) {
      this.ctx.logger.warn(`self-curation reminder skipped in ${sessionId}: ${errorText(error)}`)
      return decision
    }
  }

  /** Queued manual requests from earlier versions have no modelRequest. */
  queued({ note, modelRequest }) {
    return modelRequest ? { manual: false, notes: modelRequest.notes, fixedNotes: modelRequest.edited ? modelRequest.notes : undefined, notesAt: modelRequest.editedAt, requestPoint: modelRequest.point, queued: true } : { manual: true, note }
  }

  /**
   * @param {string} sessionId - the session id.
   * @param {AbortSignal} signal - the end of the step.
   * @returns {Promise<boolean>} whether the step has to look closer: a curation was asked for, or can start by itself. A disk that does not say is not waited for.
   */
  async wanted(sessionId, signal) {
    const wait = AbortSignal.any([signal, this.lifetime.signal, AbortSignal.timeout(PATIENCE)])
    try {
      return (await abortable(wait, this.records.state(sessionId))).requested || await abortable(wait, this.isAutomatic(sessionId))
    } catch (error) {
      if (!signal.aborted && !this.lifetime.signal.aborted) this.ctx.logger.warn(`self-curation skipped in ${sessionId}: ${errorText(error)}`)
      return false
    }
  }

  /**
   * What a curation of this session would work with right now. The model that
   * answered last curates, since it holds the context; how much may stay
   * depends on the model that goes on, which is another one after a switch.
   * @param {any} agent - the agent.
   * @param {readonly any[]} incoming - messages the next step is about to admit.
   * @param {AbortSignal} [signal] - cancellation.
   * @param {any} [selection] - the model of the next step.
   * @returns {Promise<{ header: any, next: any, policy: any, here: import('./src/price.js').Size, size: import('./src/price.js').Size, incoming: readonly any[], state: any, pressure: number, due: boolean } | undefined>} undefined before the session's first request; `here` is the size for the model that curates by default, `size` for the one that goes on, and `due` whether that is large enough.
   */
  async conditions(agent, incoming, signal, selection = agent.model?.current()) {
    const { session } = agent
    const header = session.requestHeader()
    if (!isRouted(header)) return undefined
    const next = headerAfterSwitch(header, selection)
    const policy = await this.policyFor(agent, next, signal)
    const state = this.requests.currentState(session, await this.records.state(String(session.id)))
    const here = this.sizeUp(session, header)
    const size = next === header ? here : this.sizeUp(session, next)
    const pressure = incoming.reduce((total, message) => total + size.estimate(message), size.totalTokens)
    // DSH counts in its own way, and would compact right after this.
    const beforeDsh = policy.compactsAt !== null && size.dshTokens >= policy.compactsAt
    const due = (pressure >= policy.threshold || beforeDsh) && pressure >= (heldUntil(state, policy) ?? 0)
    return { header, next, policy, here, size, incoming, state, pressure, due }
  }

  /**
   * Find out what a curation would work with and start it, unless it is called off meanwhile.
   * @param {any} agent - the agent; its step or its maintenance phase waits for this.
   * @param {{ incoming?: readonly any[], selection?: any, manual?: boolean, note?: string, signal: AbortSignal }} step - what is about to happen; `manual` when a person asked for it just now.
   * @param {(now: any) => { manual: boolean, note?: string, notes?: string } | undefined} choose - whether to start, given what {@link conditions} found.
   * @returns {Promise<any>} the record; undefined when nothing was started.
   */
  async prepare(agent, { incoming = [], selection, manual = false, note = '', signal }, choose) {
    const { session } = agent
    const sessionId = String(session.id)
    const off = new AbortController()
    const preparing = { manual, off }
    this.preparing.set(sessionId, preparing)
    const wait = AbortSignal.any([signal, off.signal, this.lifetime.signal])
    try {
      const now = await abortable(wait, this.conditions(agent, incoming, wait, selection))
      if (now === undefined) {
        // Nothing was said yet, so there is nothing to wait for either.
        if ((await this.records.state(sessionId)).requested) await this.requests.cancel(sessionId)
        return undefined
      }
      if (!this.enabled) {
        if (now.state.requested) await this.requests.cancel(sessionId)
        return undefined
      }
      // Asked last: it may have been turned off meanwhile.
      const automatic = await this.isAutomatic(sessionId)
      const state = await this.records.state(sessionId)
      if (state.modelRequest && (!automatic || !this.curation.modelRequests || this.requests.cancelled(session, state.modelRequest))) {
        await this.requests.cancel(sessionId, request => request === state.modelRequest)
        return undefined
      }
      const current = { ...now, state: this.requests.currentState(session, state), due: now.due && automatic, automatic }
      const start = choose(current)
      // An idle callback or the next turn can win this race. Pressure always takes precedence.
      if (start?.queued && !current.due && this.requests.limits(session, current).end) {
        await this.requests.cancel(sessionId, request => request === state.modelRequest)
        return undefined
      }
      return wait.aborted || start === undefined ? undefined : this.curate(agent, { ...now, ...start, signal })
    } catch (error) {
      if (wait.aborted) {
        // Ended by the person, like any other work of the agent.
        if (manual && signal.aborted && !this.lifetime.signal.aborted) await this.requests.cancel(sessionId)
        return undefined
      }
      const state = await this.records.state(sessionId)
      if (manual || state.requested) await this.refuse(session, manual ? note : state.note, error)
      const warning = `self-curation skipped in ${sessionId}: ${errorText(error)}`
      if (!this.warned.has(warning)) this.ctx.logger.warn(warning)
      this.warned.add(warning)
      return undefined
    } finally {
      if (this.preparing.get(sessionId) === preparing) this.preparing.delete(sessionId)
    }
  }

  /**
   * A person asked for a curation that cannot even start. Say why, in the row it would have had.
   * @param {any} session - the Session.
   * @param {string} note - what they asked for.
   * @param {unknown} error - what is in the way.
   */
  async refuse(session, note, error) {
    const commandId = `${COMMAND}-${randomUUID()}`
    await this.requests.cancel(String(session.id))
    this.openRow(session, commandId, note)
    this.closeRow(session, commandId, { kind: 'error', text: COMMAND_TEXT[this.replyLanguage(session)].refused(error) })
    this.emitChange(String(session.id))
  }

  /**
   * Curate an idle agent now, outside any turn.
   * @param {any} agent - the agent.
   * @param {string} [note] - what was asked for.
   * @param {boolean} [queued] - it was asked for earlier, and may have been withdrawn.
   * @returns {Promise<any> | undefined} the record (undefined when there is nothing yet), or undefined at once when the agent is not idle.
   */
  curateIdle(agent, note = '', queued = false) {
    try {
      return this.maintain(agent, signal => this.prepare(agent, { manual: true, note, signal }, ({ state }) => {
        // A manual run can win the race with onIdle. Consume the edit without inheriting model gates.
        if (!queued) return { ...(state.modelRequest?.edited ? this.queued(state) : {}), queued: false, manual: true, note }
        return state.requested ? this.queued(state) : undefined
      }))
    } catch {
      return undefined
    }
  }

  /**
   * Work on an idle agent outside any turn. No event tells when that ends, so what is asked for meanwhile is started here.
   * @param {any} agent - the agent.
   * @param {(signal: AbortSignal) => Promise<any>} task - the work.
   * @returns {Promise<any>} what it returns.
   * @throws {Error} at once when the agent is not idle.
   */
  maintain(agent, task) {
    const work = this.finishing(agent.runMaintenance(task))
    const next = () => {
      if (this.waiting.delete(String(agent.session.id)) && !this.lifetime.signal.aborted) void this.onIdle(agent)
    }
    work.then(next, next)
    return work
  }

  /**
   * An agent came to rest: run the curation a person asked for while it was busy.
   * @param {any} agent - the agent.
   */
  async onIdle(agent) {
    const sessionId = String(agent.session.id)
    this.emitChange(sessionId)
    try {
      const { requested, note, modelRequest } = await this.records.state(sessionId)
      if (this.requests.cancelled(agent.session, modelRequest)) {
        await this.requests.cancel(sessionId, request => request === modelRequest)
        return
      }
      if (requested && this.enabled && !this.rooms.has(sessionId)) await this.curateIdle(agent, note, true)
    } catch (error) {
      this.ctx.logger.warn(`self-curation skipped: ${errorText(error)}`)
    }
  }

  /**
   * Ask for a curation: now when the agent is idle, else when its current step
   * ends, else when the session is next used.
   * @param {string} sessionId - the session id.
   * @param {{ note?: string, agent?: any }} [options] - what was asked for, and the live agent when known.
   * @returns {Promise<{ when: 'now' | 'next-step' | 'next-use', run?: Promise<any> }>} when it runs; `run` settles with the record.
   */
  async requestCuration(sessionId, { note = '', agent = this.liveAgent(sessionId) } = {}) {
    if (this.rooms.has(sessionId) || this.preparing.get(sessionId)?.manual) throw new Error('curation is already running in this session')
    const request = note.trim().slice(0, NOTE_LIMIT)
    const run = agent === undefined ? undefined : this.curateIdle(agent, request)
    if (run !== undefined) {
      run.catch(() => undefined)
      return { when: 'now', run }
    }
    if (agent?.status === 'idle') this.waiting.add(sessionId)
    await this.records.update(sessionId, ({ modelRequest }) => ({ ...this.requests.withdraw(sessionId, modelRequest), requested: true, note: request }))
    this.emitChange(sessionId)
    return { when: agent === undefined ? 'next-use' : 'next-step' }
  }

  /**
   * End an open curation early; the marks made so far are applied. Without one, withdraw a queued request.
   * @param {string} sessionId - the session id.
   * @returns {Promise<'stopping' | 'unqueued' | 'idle'>} what there was to stop.
   */
  async stopCuration(sessionId) {
    const halt = () => {
      const room = this.rooms.get(sessionId)
      const preparing = this.preparing.get(sessionId)
      preparing?.off.abort()
      if (room === undefined) return preparing?.manual ? 'unqueued' : 'idle'
      room.stop.abort(new Error('stopped by the user'))
      this.setProgress(sessionId, { stopping: true })
      return 'stopping'
    }
    const before = halt()
    if (before === 'stopping') return before
    const { requested } = await this.records.state(sessionId)
    if (requested) await this.requests.cancel(sessionId)
    // The agent may have come to rest meanwhile and picked the request up.
    const after = halt()
    if (!requested) this.emitChange(sessionId)
    return after === 'stopping' ? after : requested || before === 'unqueued' || after === 'unqueued' ? 'unqueued' : 'idle'
  }

  // -------------------------------------------------------------- the room

  /**
   * The size of a context as a model counts it.
   * @param {any} session - the Session.
   * @param {any} header - header of the request that model got, or would get.
   * @param {{ draft?: boolean, like?: any }} [preview] - the session is only a draft, perhaps a longer copy of another.
   * @returns {import('./src/price.js').Size} the size; by the present model's prices when nothing is known of this one.
   */
  sizeUp(session, header, preview = {}) {
    return this.prices.size({ session, header, meter: this.ctx.tokenMeter, ...preview })
  }

  /**
   * Thresholds for the conversation route of a request header.
   * @param {any} agent - the agent, whose own compaction decides how late curation may start.
   * @param {any} header - request header.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<ReturnType<typeof resolvePolicy>>} the policy.
   */
  async policyFor(agent, header, signal) {
    const { provider, model } = header.config
    const { window, defaultMaxTokens } = await this.limitsOf(header.config, signal)
    const reserve = header.config.maxTokens ?? defaultMaxTokens ?? 0
    const compactsAt = compactionThreshold({ agent, provider, model, window, reserve })
    return resolvePolicy({ window, reserve, compactsAt, config: this.curation })
  }

  /**
   * @param {{ provider: string, model: string }} route - a model.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<{ window: number, defaultMaxTokens: number | undefined }>} its context window, and the output it reserves by default.
   */
  async limitsOf({ provider, model }, signal) {
    const { context, defaultMaxTokens } = await this.ctx.llm.resolveModelInfo(provider, model, signal)
    if (context?.contextWindow === undefined) throw new Error(`no context window is known for ${provider}/${model}`)
    return { window: context.contextWindow, defaultMaxTokens }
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
   * The language a person gets replies in: that of their latest message. A model always gets English.
   * @param {any} session - the Session.
   * @param {readonly any[]} [incoming] - messages that are about to be added.
   * @returns {'zh'|'en'} the language.
   */
  replyLanguage(session, incoming = []) {
    const said = incoming.findLast(message => message.source?.kind === 'user')
    if (said) return looksCjk(blocksText(said.content)) ? 'zh' : 'en'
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
   * Run one curation from its row in the chat to its record.
   * @param {any} agent - the agent; its step or its maintenance phase waits for this.
   * @param {object} options - what {@link conditions} found, plus:
   * @param {boolean} options.manual - a person asked for it.
   * @param {string} [options.note] - what they asked for, in their words.
   * @param {AbortSignal} options.signal - cancellation of the turn or task it runs in.
   * @returns {Promise<any>} the record.
   */
  curate(agent, { header, next, policy, here, size, incoming, manual, note = '', notes, fixedNotes, notesAt, requestPoint, idle, signal }) {
    const { session } = agent
    const sessionId = String(session.id)
    const commandId = `${COMMAND}-${randomUUID()}`
    const room = {
      commandId,
      stop: new AbortController(),
      progress: { commandId, phase: 'opening', trigger: manual ? 'manual' : notes !== undefined ? 'model' : idle ? 'idle' : 'pressure', note, notes, startedAt: Date.now(), round: 0, step: 0, marks: 0 },
    }
    this.idle.cancel(sessionId)
    this.rooms.set(sessionId, room)
    const work = (async () => {
      let record
      try {
        // Notes of a request that only remark on the present ones, such as "unchanged", do not replace them. They are listed like any checkpoint.
        const remark = !fixedNotes && isRemark(notes ?? '', earlierNotes(session)?.text)
        const points = recentPoints(session)
        const checkpoints = points.filter(p => remark || p.number !== requestPoint)
        const writtenAt = remark ? undefined : notesAt ?? points.find(p => p.number === requestPoint)?.time
        // A request that came in while an automatic curation was starting keeps its place.
        await this.remember(sessionId, { ...(manual || notes !== undefined ? CLEAR_REQUEST : {}), running: { commandId, startedAt: new Date().toISOString() } })
        this.openRow(session, commandId, note)
        this.emitChange(sessionId)
        record = await this.runRoom(agent, {
          header, next, policy, here, size, incoming, manual, note, notes: remark ? undefined : notes, fixedNotes, writtenAt, checkpoints, room, signal: AbortSignal.any([signal, this.lifetime.signal]),
        })
        return record
      } finally {
        this.rooms.delete(sessionId)
        this.closeRow(session, commandId, record && describeResult(summarizeRecord(record), this.replyLanguage(session, incoming)))
        if (record?.notes && (record.notes !== notes || fixedNotes)) {
          try {
            saveCheckpoint(session, { kind: 'model', notes: record.notes, lang: this.replyLanguage(session, incoming), curationId: commandId })
          } catch (error) {
            this.ctx.logger.warn(`self-curation: could not save notes in ${sessionId}: ${errorText(error)}`)
          }
        }
        // An interrupted curation is due again as soon as the session goes on, and {@link recover} looks after its row.
        if (!this.lifetime.signal.aborted) {
          // The messages of a cancelled turn never got into the context.
          const after = (record?.after ?? 0) - (signal.aborted ? record?.policy.incomingTokens ?? 0 : 0)
          await this.remember(sessionId, { running: null })
          await this.hold(sessionId, after, policy.threshold)
          if (agent.status === 'idle' && record?.rounds.some(round => round.applied.length)) this.requests.attach(agent, 'idle')
        }
        this.emitChange(sessionId)
      }
    })()
    room.work = work
    return this.finishing(work)
  }

  /**
   * Log the start of a curation, so the chat has a row for it.
   * @param {any} session - the Session.
   * @param {string} commandId - the run.
   * @param {string} note - what a person asked for, or empty.
   */
  openRow(session, commandId, note) {
    try {
      session.append('command/run', { commandId, name: COMMAND, args: note === '' ? '' : ` ${note}`, source: { kind: 'self-curation' } })
    } catch (error) {
      this.ctx.logger.warn(`self-curation: could not log its start: ${errorText(error)}`)
    }
  }

  /**
   * Log the end of a curation {@link openRow} started.
   * @param {any} session - the Session.
   * @param {string} commandId - the run.
   * @param {{ kind: string, text: string }} [result] - what came of it; without one it was interrupted.
   */
  closeRow(session, commandId, result = describeResult({ outcome: 'interrupted' }, this.replyLanguage(session))) {
    try {
      session.append('command/done', { commandId, ...result })
    } catch (error) {
      this.ctx.logger.warn(`self-curation: could not log its end: ${errorText(error)}`)
    }
  }

  /**
   * Close the row of a curation an earlier process never finished.
   * @param {any} agent - an agent that was just created or restored.
   */
  async recover(agent) {
    const { session } = agent
    const sessionId = String(session.id)
    const { archive } = this.storage
    try {
      const { running } = await this.records.state(sessionId)
      if (running === null || this.rooms.has(sessionId)) return
      for (let seq = Number(session.seq) - 1; seq >= 0; seq -= 1) {
        const event = session.eventAt(seq)
        if (event?.data?.commandId !== running.commandId) continue
        if (event.type === 'command/done') break
        if (event.type !== 'command/run') continue
        this.closeRow(session, running.commandId)
        break
      }
      await this.remember(sessionId, { running: null })
    } catch (error) {
      this.ctx.logger.warn(`self-curation: could not check for an interrupted curation: ${errorText(error)}`)
    } finally {
      await archive.heal(session).catch(error => this.ctx.logger.warn(`self-curation: could not rebuild an archive: ${errorText(error)}`))
    }
  }

  /**
   * Run rounds until the model returns done, a person stops it, or it gives up.
   * @param {any} agent - the agent.
   * @param {object} options - what to work with.
   * @param {any} options.header - header of the latest request.
   * @param {any} options.next - header of the next one.
   * @param {ReturnType<typeof resolvePolicy>} options.policy - thresholds for the next request's model.
   * @param {import('./src/price.js').Size} options.here - the size of the context for the model that has it.
   * @param {import('./src/price.js').Size} options.size - the same for the model that goes on.
   * @param {readonly any[]} options.incoming - messages the waiting step will admit.
   * @param {boolean} options.manual - a person asked for it.
   * @param {string} options.note - what they asked for.
   * @param {string} [options.notes] - what the model wanted to keep.
   * @param {number} [options.writtenAt] - when it wrote that, or a person edited it; the work may have gone on since.
   * @param {Room} options.room - the open room.
   * @param {AbortSignal} options.signal - cancellation.
   * @returns {Promise<any>} the record.
   */
  async runRoom(agent, { header, next, policy, here, size, incoming, manual, note, notes, fixedNotes, writtenAt, checkpoints, room, signal }) {
    const curation = this.curation
    const { session } = agent
    const sessionId = String(session.id)
    const route = this.curationRoute(header)
    const { startedAt } = room.progress
    const incomingTokens = incoming.reduce((total, message) => total + size.estimate(message), 0)
    const ahead = incoming.filter(message => !environment(message)).map(message => blocksText(message.content).trim()).filter(Boolean).join('\n\n')
    /** What DSH will put back into the context by itself, of what was cut. */
    let returning = 0
    /** @type {number} */
    let roomWindow
    const record = {
      version: 3,
      id: randomUUID(),
      sessionId,
      commandId: room.commandId,
      startedAt: new Date(startedAt).toISOString(),
      durationMs: 0,
      trigger: room.progress.trigger,
      ...(note === '' ? {} : { note }),
      ...(notes ? { notes } : {}),
      route,
      policy: { ...policy, incomingTokens },
      before: size.totalTokens + incomingTokens,
      // Replaced at the end; what stands if the process exits first.
      outcome: 'interrupted',
      rounds: [],
      usage: {},
    }
    const indexes = this.interviews.indexes
    let scene
    if (indexes) {
      const since = sinceLast(session, indexes)
      if (since) record.since = since
    }
    const save = async () => {
      record.durationMs = Date.now() - startedAt
      try {
        await this.records.save(record)
        return true
      } catch (error) {
        this.ctx.logger.warn(`self-curation: could not save the record: ${errorText(error)}`)
      }
    }
    let continuation = null
    /** The notes in the context: those of the last curation at first, then where this one put its own. */
    let priorNotes
    let fruitless = 0
    let stalled = 0
    let errorsInRow = 0
    let outcome = 'gave-up'
    try {
      const wait = AbortSignal.any([signal, room.stop.signal])
      const { window } = routeName(route) === routeName(next.config) ? policy : await abortable(wait, this.limitsOf(route, wait))
      roomWindow = Math.min(window, curation.testWindowTokens || Infinity)
      // What fits into the room depends on how the model that curates counts, not the one that goes on.
      let own = routeName(route) === routeName(header.config) ? here : this.sizeUp(session, { ...header, config: { ...header.config, ...route } })
      if (roomWindow !== policy.window) record.policy.roomWindow = roomWindow
      const automatic = await this.isAutomatic(sessionId)
      const successor = routeName(route) === routeName(next.config) ? undefined : { model: next.config.model, window: policy.window, switched: routeName(route) === routeName(header.config) }
      for (let round = 1; round <= curation.maxRounds; round += 1) {
        signal.throwIfAborted()
        const current = size.totalTokens + incomingTokens + returning
        const applied = record.rounds.reduce((total, { applied: marks }) => total + marks.length, 0)
        const snapshot = buildSnapshot(session, size, curation, { window: Math.min(roomWindow, policy.window) })
        if (round === 1 && !manual && snapshot.curatableTokens < current * MIN_GAIN) {
          // Recent messages, the system prompt and the tools are nearly all there is.
          outcome = 'nothing-curatable'
          break
        }
        const roundPolicy = { ...policy, window: roomWindow, curationBefore: record.before, incomingTokens: incomingTokens + returning, ...(next === header ? {} : { next: { model: next.config.model, window: policy.window } }) }
        if (snapshot.segments.length === 0) {
          // Everything is protected (system prompt and recent tail) or nothing is left.
          outcome = round > 1 ? 'done' : 'nothing-curatable'
          break
        }
        if (round === 1) priorNotes = earlierNotes(session)
        const planned = roomWindow - policy.threshold
        const view = buildView({
          snapshot,
          size: own,
          window: roomWindow,
          extraTokens: INSTRUCTION_TOKENS + curation.maxOutputTokens + SAFETY_TOKENS,
          // Less space on purpose is no reason to fold: a folded message has to be looked up again.
          minRoomTokens: Math.round(Math.min(roomWindow * curation.minRoomRatio, planned > 0 ? planned / 3 : Infinity)),
          wantRoomTokens: Math.max(0, planned),
        })
        this.setProgress(sessionId, { round, step: 0, phase: 'curating', before: record.before })
        const result = await runRound({
          ctx: this.ctx, session, header, snapshot, view, policy: roundPolicy, config: curation,
          route, successor, automatic, signal, stop: room.stop.signal, round, continuation, trigger: record.trigger, note, ahead, notes: record.notes, fixedNotes, writtenAt, priorNotes, checkpoints,
          onNotes: text => { record.notes = text; writtenAt = undefined },
          archiveSample: curation.archive ? this.archive.samplePath(session) : null,
          onProgress: progress => this.setProgress(sessionId, { ...progress, marks: applied + progress.marks, phase: 'curating' }),
        })
        // There is something to ask about once the model has done something.
        if (indexes && result.steps) scene = result.scene
        if (result.notes) record.notes = result.notes
        this.setProgress(sessionId, { phase: 'applying', marks: applied + result.plan.marks.length })
        const outcomes = await this.applyMarks(session, snapshot, result, { route, commandId: room.commandId, signal })
        const placed = outcomes.applied.find(m => m.notesChars) ?? (!priorNotes && outcomes.applied[0])
        if (placed) priorNotes = { entry: placed, text: placed.notesChars ? result.plan.notes : undefined, time: result.plan.notesTime, earlier: result.plan.notesKept, outdated: priorNotes?.outdated }
        addUsage(record.usage, result.usage)
        size = size.again()
        own = own.again()
        returning += outcomes.applied.reduce((total, mark) => total + mark.returningTokens, 0)
        const after = size.totalTokens + incomingTokens + returning
        record.after = after
        record.rounds.push({
          round,
          before: current,
          after,
          window: result.window,
          initialRoom: result.initialRoom,
          instructionTokens: result.instructionTokens,
          spaceUsed: result.spaceUsed,
          folded: view.foldedInfo,
          end: result.end,
          ...(result.error === undefined ? {} : { error: result.error }),
          committed: result.committed,
          steps: result.steps,
          restarts: result.restarts,
          usage: result.usage,
          ...outcomes,
          transcript: result.transcript,
        })
        // A stop can land while the originals are being archived or the log is flushing.
        signal.throwIfAborted()
        if (result.end === 'stopped' || room.stop.signal.aborted) {
          outcome = 'stopped'
          break
        }
        if (result.committed || result.end === 'return') {
          outcome = 'done'
          break
        }
        await save()
        const fruit = outcomes.applied.length
        fruitless = fruit === 0 ? fruitless + 1 : 0
        stalled += result.end === 'stalled' ? 1 : 0
        errorsInRow = result.end === 'error' ? errorsInRow + 1 : 0
        if (result.end === 'no-room' && fruit === 0) {
          outcome = 'no-room'
          break
        }
        if (errorsInRow >= 2) {
          outcome = 'error'
          record.error = result.error
          break
        }
        // Repeating notes alone is not a reason to reread a large context in another round.
        if (result.end === 'stalled' && !fruit && result.plan.notesWrites >= 3) break
        if (fruitless >= 2 || stalled >= 2) break
        continuation = {
          reason: result.end,
          allowEmpty: applied + fruit > 0 || result.plan.confirmedEmpty || continuation?.allowEmpty,
          applied: fruit,
          failed: outcomes.failed.length,
          before: current,
        }
      }
    } catch (error) {
      outcome = this.lifetime.signal.aborted ? 'interrupted' : signal.aborted ? 'cancelled' : room.stop.signal.aborted ? 'stopped' : 'error'
      if (outcome === 'error') record.error = errorText(error)
    }
    record.outcome = outcome
    record.after ??= record.before
    const saved = await save()
    if (saved && scene && indexes === this.interviews.indexes && !this.storage.gone.has(sessionId) && !['cancelled', 'interrupted', 'nothing-curatable'].includes(outcome)) {
      this.interviews.keep(record, scene)
    }
    const summary = summarizeRecord(record)
    this.ctx.logger.info(
      `self-curation: ${outcome} in ${summary.rounds} rounds / ${summary.steps} steps, `
      + `~${fmtTokens(record.before ?? 0)} -> ~${fmtTokens(record.after ?? 0)} tokens (session ${sessionId})`,
    )
    return record
  }

  /**
   * Apply a round's marks: archive every original first, then replace all
   * ranges in one go, so that an exit or a cancellation leaves the conversation
   * either as it was or fully updated.
   * @param {any} session - the Session.
   * @param {import('./src/snapshot.js').Snapshot} snapshot - the round snapshot.
   * @param {import('./src/room.js').RoundResult} result - the round.
   * @param {{ route: { provider: string, model: string }, commandId: string, signal: AbortSignal }} options - who wrote it, for which run.
   * @returns {Promise<{ applied: any[], failed: any[] }>} what was applied and what failed, in log order.
   */
  async applyMarks(session, snapshot, { plan, usage }, { route, commandId, signal }) {
    // A timeout, stalled round or room overflow cannot bypass a declined or unconfirmed increase.
    if (!plan.committed && plan.growth()) return { applied: [], failed: [] }
    const updates = plan.notesUpdates()
    if (plan.marks.length === 0 && updates.length === 0) return { applied: [], failed: [] }
    const turns = turnStarts(session)
    const entries = []
    /** Archives nothing refers to in the end. */
    const discard = archives => Promise.all(archives.filter(path => path !== undefined).map(path => this.archive.discard(path)))
    for (const mark of plan.marks) {
      if (signal.aborted) break
      const nodes = snapshot.nodes.slice(mark.startIdx, mark.endIdx + 1)
      const { text, action, spanLow, spanHigh, startSeq, endSeq, rangeTokens, ownRange, returningTokens, replacementTokens, ownTokens } = mark
      entries.push({
        mark,
        nodes,
        entry: { action, text, facts: mark.facts, notesChars: mark.notesBlock?.length, spanLow, spanHigh, startSeq, endSeq, rangeTokens, ownRange, returningTokens, replacementTokens, ownTokens, archive: await this.saveOriginal(session, nodes, mark), origin: describeOrigin(session, nodes, turns) },
      })
    }
    if (signal.aborted) {
      await discard(entries.map(({ entry }) => entry.archive))
      signal.throwIfAborted()
    }
    const items = entries.map(({ mark, nodes, entry }) => ({
      seqs: nodes.map(node => Number(node.seq)),
      content: plan.contentOf(mark, entry.archive),
      summary: [{ type: 'text', text: plan.replacementOf(mark, entry.archive, true) }],
      ...route,
    }))
    items.push(...updates.map(update => ({ ...update, ...route })))
    const outcomes = replaceRanges({ session, meter: this.ctx.tokenMeter, commandId, usage, items })
    const applied = []
    const failed = []
    /** Where the notes were changed in place. */
    const notes = []
    for (const [index, { entry, ...update }] of updates.entries()) {
      const outcome = outcomes[entries.length + index]
      if (outcome.ok) {
        // This is still the same passage, not a new mark. Keep its original archive.
        entry.replacementSeq = outcome.replacementSeq
        entry.summarySeq = outcome.summarySeq
        entry.notesChars = update.notesChars
        entry.replacementTokens = update.replacementTokens
        if (entry === plan.priorNotes.entry) Object.assign(plan.priorNotes, { text: plan.notes, time: plan.notesTime, earlier: plan.notesKept })
        notes.push({ replacementSeq: outcome.replacementSeq, summarySeq: outcome.summarySeq })
      } else {
        failed.push({ startSeq: update.seqs[0], endSeq: update.seqs[0], error: outcome.error })
        this.ctx.logger.warn(`self-curation: could not update notes in ${session.id}: ${outcome.error}`)
      }
    }
    for (const [index, { entry }] of entries.entries()) {
      const outcome = outcomes[index]
      if (outcome.ok) {
        applied.push({ ...entry, replacementSeq: outcome.replacementSeq, summarySeq: outcome.summarySeq })
        continue
      }
      this.ctx.logger.warn(`self-curation: could not apply seq ${entry.spanLow}-${entry.spanHigh}: ${outcome.error}`)
      await discard([entry.archive])
      failed.push({ ...entry, archive: undefined, error: outcome.error })
    }
    try {
      await this.ctx.sessions.flush(session)
    } catch (error) {
      this.ctx.logger.warn(`self-curation: could not flush the session: ${errorText(error)}`)
    }
    return { applied, failed, ...(notes.length ? { notesMoved: notes } : {}) }
  }

  /**
   * Archive the original of one mark.
   * @param {any} session - the Session.
   * @param {readonly any[]} nodes - the surface nodes of the range.
   * @param {{ spanLow: number, spanHigh: number }} mark - the mark.
   * @returns {Promise<string | undefined>} the file path; undefined when archiving is off, full, or failed.
   */
  async saveOriginal(session, nodes, mark) {
    if (!this.curation.archive) return undefined
    try {
      return await this.archive.save({
        session, nodes, span: { low: mark.spanLow, high: mark.spanHigh }, admit: bytes => this.storage.admit(bytes),
      })
    } catch (error) {
      this.ctx.logger.warn(`self-curation: could not archive seq ${mark.spanLow}-${mark.spanHigh}: ${errorText(error)}`)
      return undefined
    }
  }

  // -------------------------------------------------------------- panel and command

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
    const base = { version: manifest.version, enabled: this.enabled, config: { ...curation }, dataDir: this.dataDir, storage: await this.storage.summary() }
    if (sessionId === undefined) return { ...base, sessionId: null, recent: this.interviews.summaries(await this.records.recent(30)) }
    const state = await this.records.state(sessionId)
    const { requested, note } = state
    const automatic = await this.isAutomatic(sessionId)
    const agent = this.liveAgent(sessionId)
    const session = agent?.session
    const out = {
      ...base,
      sessionId,
      automatic,
      requested,
      note,
      modelRequest: state.modelRequest,
      toolPending: agent !== undefined && !this.requests.registered.has(agent),
      holdUntil: state.holdUntil,
      live: agent !== undefined,
      status: agent?.status ?? null,
      busy: this.rooms.has(sessionId),
      progress: this.rooms.get(sessionId)?.progress ?? null,
      subagent: (await this.headerOf(sessionId)).origin === 'subagent',
      route: null,
      policy: null,
      tokens: null,
      coexist: { warnings: [] },
      history: this.interviews.summaries(await this.records.history(sessionId, 30)),
      timeline: pointList(session),
    }
    const header = session?.requestHeader()
    if (!isRouted(header)) return out
    const next = headerAfterSwitch(header, agent.model?.current())
    out.route = { provider: next.config.provider, model: next.config.model }
    try {
      // A service can be briefly unavailable while the host recomposes; ask twice.
      out.policy = await this.policyFor(agent, next, signal).catch(async () => {
        await new Promise(resolve => setTimeout(resolve, 400))
        return this.policyFor(agent, next, signal)
      })
      out.holdUntil = heldUntil(this.requests.currentState(session, state), out.policy)
      if (next !== header) this.sizeUp(session, header)
      const { totalTokens, estimated } = this.sizeUp(session, next)
      out.tokens = totalTokens
      if (estimated) out.estimated = next === header ? estimated : 'model'
      out.coexist = await inspectCoexistence({ ctx: this.ctx, agent, route: out.route, policy: out.policy, automatic })
    } catch (error) {
      out.policyError = errorText(error)
    }
    return out
  }

  /**
   * One stored record.
   * @param {string} sessionId - the session id.
   * @param {string} id - the record id.
   * @returns {Promise<any>} the record.
   */
  async recordOf(sessionId, id) {
    const record = await this.records.get(sessionId, id)
    if (record === undefined) throw new Error(`no record ${id}`)
    return record
  }

  /**
   * Execute one Remote request from the panel.
   * @param {any} request - a validated request.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<any>} the result.
   */
  async handleRequest(request, signal) {
    const { sessionId } = request
    switch (request.action) {
      case 'overview':
        return this.overview(sessionId, signal)
      case 'history':
        return {
          records: this.interviews.summaries(sessionId === undefined
            ? await this.records.recent(request.limit ?? 50)
            : await this.records.history(sessionId, request.limit ?? 50)),
        }
      case 'ask':
        void this.interviews.ask(request.id, request.question, 'person', sessionId)
        return { accepted: true }
      case 'record':
        return this.recordOf(sessionId, request.id)
      case 'timeline': {
        const page = pointList(this.liveAgent(sessionId)?.session, request.offset)
        const ids = new Set(page.points.map(p => p.commandId))
        const history = await this.records.history(sessionId, request.offset + 30)
        return { ...page, history: this.interviews.summaries(history.filter(r => ids.has(r.commandId))) }
      }
      case 'checkpoint':
      case 'originals':
      case 'save': {
        const session = this.liveAgent(sessionId)?.session
        if (!session) throw new Error('Open this conversation first.')
        if (request.action === 'checkpoint') return { notes: activity(session).byNumber.get(request.number)?.notes }
        if (request.action === 'originals') return originalPage(session, request)
        saveCheckpoint(session, { title: request.title, notes: request.notes, lang: this.replyLanguage(session) })
        this.emitChange(sessionId)
        return this.overview(sessionId, signal)
      }
      case 'session':
        if (!this.enabled) throw new Error('self-curation is turned off')
        await this.choose(sessionId, request.automatic)
        return this.overview(sessionId, signal)
      case 'curate': {
        if (!this.enabled) throw new Error('self-curation is turned off')
        const { when } = await this.requestCuration(sessionId, { note: request.note })
        return { ...(await this.overview(sessionId, signal)), when }
      }
      case 'stop':
        await this.stopCuration(sessionId)
        return this.overview(sessionId, signal)
      case 'notes': {
        let edited = false
        await this.records.update(sessionId, ({ modelRequest }) => {
          if (modelRequest?.when !== 'turn_end' || modelRequest.turn !== request.turn || this.rooms.has(sessionId)) return {}
          edited = true
          return { modelRequest: { ...modelRequest, notes: request.notes, edited: true, editedAt: Date.now() } }
        })
        if (!edited) throw new Error('this request is no longer pending')
        this.emitChange(sessionId)
        return this.overview(sessionId, signal)
      }
      case 'archive':
        return this.archive.read(request.path)
      case 'restore-preview':
        return previewRestore({ ctx: this.ctx, engine: this, sessionId, record: await this.recordOf(sessionId, request.id), mark: request.mark })
      case 'restore':
        return restoreMark({ ctx: this.ctx, engine: this, sessionId, record: await this.recordOf(sessionId, request.id), mark: request.mark })
      case 'storage':
        return this.storage.usage()
      case 'storage-clear':
        await this.storage.clear(sessionId)
        this.emitChange('*')
        return this.storage.usage()
      default:
        throw new Error('unknown request')
    }
  }

  /**
   * The `/curate` command. It starts a curation, which has a row of its own, or answers in words.
   * @param {{ agent: any, rawInput: string }} invocation - the command invocation.
   * @returns {Promise<{ kind: 'success' | 'error', text: string }>} the reply.
   */
  async runCommand({ agent, rawInput }) {
    const { session } = agent
    const sessionId = String(session.id)
    const lang = this.replyLanguage(session)
    const t = COMMAND_TEXT[lang]
    const input = rawInput.trim()
    try {
      if (/^save(?:\s|$)/i.test(input)) {
        const title = Array.from(input.slice(4).trim()).slice(0, 80).join('')
        const point = saveCheckpoint(session, { title, lang })
        this.emitChange(sessionId)
        return { kind: 'success', text: lang === 'en' ? `Saved checkpoint #${point.number}: ${point.title}` : `已存为存档点 #${point.number}：${point.title}` }
      }
      const automatic = choiceOf(input)
      if (automatic !== undefined) {
        if (!this.enabled) return { kind: 'error', text: t.disabled }
        if (session.header.origin === 'subagent') return { kind: 'error', text: t.follows }
        await this.choose(sessionId, automatic, { typed: true })
        return { kind: 'success', text: automatic ? t.on : t.off }
      }
      switch (input.toLowerCase()) {
        case 'stop':
        case 'cancel':
          return { kind: 'success', text: t[await this.stopCuration(sessionId)] }
        case 'status': {
          const overview = await this.overview(sessionId)
          const last = overview.history[0]
          return { kind: 'success', text: [t.status(overview), ...(last === undefined ? [] : [t.last(describeResult(last, lang).text)])].join('\n') }
        }
        default: {
          if (!this.enabled) return { kind: 'error', text: t.disabled }
          if (this.rooms.has(sessionId)) return { kind: 'error', text: t.busy }
          if (!isRouted(session.requestHeader())) return { kind: 'success', text: t.empty }
          const { when } = await this.requestCuration(sessionId, { note: input.toLowerCase() === 'now' ? '' : input, agent })
          return { kind: 'success', text: when === 'now' ? t.started : t.queued }
        }
      }
    } catch (error) {
      return { kind: 'error', text: errorText(error) }
    }
  }
}

export default SelfCurationEngine
