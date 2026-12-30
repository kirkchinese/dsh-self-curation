/**
 * What the plugin remembers about a session, in one private directory per
 * session: `state.json` (what was chosen for it, a queued request, a hold) and one JSON
 * record per curation (rounds, marks, the room dialogue, usage). Plain files,
 * written atomically, readable only by their owner.
 * @module records
 */

import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rm, rmdir } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { writePrivate } from './archive.js'

const STATE_FILE = 'state.json'
export const RECORD_NAME = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.json$/

/**
 * Directory-safe name for a session id.
 * @param {string} sessionId - session id.
 * @returns {string} a safe directory name.
 */
export function sessionDirName(sessionId) {
  const safe = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)
  return `${safe}-${createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 8)}`
}

/** @param {string} name - a file name. @returns {boolean} whether it is a curation record. */
const isRecordFile = name => name.endsWith('.json') && name !== STATE_FILE

/** File name of a record; names sort by start time. */
const recordFile = record => `${String(record.startedAt).replace(/[:.]/g, '-')}-${record.id}.json`

/** Keep seqs, outcomes and restoration data, but no prose from the conversation or model. */
export function redact(record, cleared = record.cleared ?? Date.now()) {
  delete record.note
  delete record.notes
  delete record.error
  delete record.interview
  if (record.since) delete record.since.again
  for (const round of record.rounds ?? []) {
    delete round.transcript
    delete round.error
    for (const mark of [...round.applied ?? [], ...round.failed ?? []]) {
      delete mark.text
      delete mark.facts
      delete mark.error
      if (mark.origin) delete mark.origin.opening
    }
  }
  // At the head of the file, where the storage scan sees it.
  return { cleared, ...record, cleared }
}

/**
 * The summary of a record shown in lists.
 * @param {any} record - a full record.
 * @returns {any} the summary.
 */
export function summarizeRecord(record) {
  const rounds = record.rounds ?? []
  const marks = rounds.flatMap(round => round.applied ?? [])
  return {
    id: record.id,
    sessionId: record.sessionId,
    commandId: record.commandId,
    startedAt: record.startedAt,
    durationMs: record.durationMs,
    trigger: record.trigger,
    note: record.note,
    notes: record.notes,
    outcome: record.outcome,
    asked: record.interview?.length ?? 0,
    before: record.before,
    after: record.after,
    rounds: rounds.length,
    steps: rounds.reduce((total, round) => total + (round.steps ?? 0), 0),
    summarized: marks.filter(mark => mark.action !== 'drop').length,
    dropped: marks.filter(mark => mark.action === 'drop').length,
    notesChanged: rounds.some(round => round.notesMoved !== undefined),
    failed: rounds.reduce((total, round) => total + (round.failed ?? []).length, 0),
    folded: rounds.some(round => (round.folded ?? []).length > 0),
    spaceUsed: Math.max(0, ...rounds.map(round => round.spaceUsed ?? 0)),
    space: Math.max(0, ...rounds.map(round => (round.initialRoom ?? 0) + (round.instructionTokens ?? 0))),
    usage: record.usage,
    route: record.route,
    error: record.error,
    restored: marks.filter(mark => mark.restored !== undefined).length,
    cleared: record.cleared,
  }
}

/**
 * @typedef {object} SessionState
 * @property {boolean | null} automatic - whether a person wants it curated without being asked; null leaves that to the plugin setting.
 * @property {boolean} requested - a person or the model asked for a curation that has not run yet.
 * @property {{ when: 'next_step' | 'turn_end', turn: number | null, notes: string, checkpoint?: boolean, point?: number, edited?: boolean } | null} modelRequest - only for a queued model request.
 * @property {number | null} lastSize - after curation, for the model request cooldown even below the automatic threshold.
 * @property {number} [heldAt] - event count when the hold began, to notice a later external compaction.
 * @property {string} note - what they asked for, in their words; empty without a request.
 * @property {number | null} holdUntil - no automatic curation until the context reaches this size.
 * @property {number | null} holdFor - the threshold at that time; a lower one ends the wait.
 * @property {{ commandId: string, startedAt: string } | null} running - a curation that had started and not ended.
 */

/** @type {Readonly<SessionState>} */
const DEFAULT_STATE = Object.freeze({ automatic: null, requested: false, note: '', modelRequest: null, lastSize: null, holdUntil: null, holdFor: null, running: null })

/** Records and per-session state under one directory. */
export class RecordStore {
  /**
   * @param {string} dir - data directory.
   * @param {import('./storage.js').StorageKeeper} [storage] - keeps the directory within its limit.
   */
  constructor(dir, storage) {
    this.dir = dir
    this.storage = storage
    /** @type {Map<string, Promise<SessionState>>} */
    this.states = new Map()
    /** turn/start is synchronous, before the first tool capture; only a loaded choice can be used there. */
    this.choices = new Map()
    /** Writes of one session run one after another. @type {Map<string, Promise<void>>} */
    this.writing = new Map()
    /** Whether the plugin is gone, so that nothing is written any more. */
    this.closed = false
    /** Summaries by file path; a record file changes only through {@link save}. @type {Map<string, any>} */
    this.summaries = new Map()
  }

  /** @returns {string} the records root. */
  get recordsDir() {
    return join(this.dir, 'records')
  }

  /**
   * @param {string} sessionId - session id.
   * @returns {string} the directory that holds everything about one session.
   */
  sessionDir(sessionId) {
    return join(this.recordsDir, sessionDirName(sessionId))
  }

  /**
   * Save one curation record; saving it again replaces it. When space is
   * short, its room dialogue is left out.
   * @param {any} record - the record; `id`, `sessionId` and `startedAt` are required.
   * @param {{entry: object, signal: AbortSignal}} [append] - append to the latest disk copy inside the same write queue as a restore.
   */
  async save(record, append) {
    const write = async () => {
      if (this.storage?.gone.has(record.sessionId) || append?.signal.aborted) return
      const dir = this.sessionDir(record.sessionId)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const path = join(dir, recordFile(record))
      // A different host may have cleared the copy a restore is working on.
      const previous = await readFile(path, 'utf8').then(text => JSON.parse(text), error => {
        if (error.code !== 'ENOENT') throw error
      })
      const cleared = previous?.cleared
      if (append) {
        if (!previous || cleared != null) return
        record = previous
        ;(record.interview ??= []).push(append.entry)
      } else if (previous?.interview) {
        // A restore may have started before the last answer arrived.
        record = { ...record, interview: previous.interview }
      }
      // An answer is small. Making it fit would cost the account of the curation it is about.
      const stored = cleared != null ? redact(structuredClone(record), cleared) : append ? record : await this.storage?.fitRecord(record, path) ?? record
      if (append?.signal.aborted) return
      await writePrivate(path, `${JSON.stringify(stored, null, 2)}\n`)
      this.storage?.invalidate()
      this.summaries.set(path, summarizeRecord(stored))
    }
    return this.storage ? this.storage.enqueue(write) : write()
  }

  /**
   * Summary of one record file.
   * @param {string} path - the file.
   * @returns {Promise<any | undefined>} the summary, or undefined for a damaged file.
   */
  async summaryOf(path) {
    const known = this.summaries.get(path)
    if (known !== undefined) return known
    try {
      const summary = summarizeRecord(JSON.parse(await readFile(path, 'utf8')))
      this.summaries.set(path, summary)
      return summary
    } catch {
      return undefined
    }
  }

  /**
   * Record summaries of one session, newest first.
   * @param {string} sessionId - session id.
   * @param {number} [limit] - maximum count.
   * @returns {Promise<any[]>} summaries.
   */
  async history(sessionId, limit = 50) {
    const dir = this.sessionDir(sessionId)
    const names = (await readdir(dir).catch(() => [])).filter(isRecordFile).sort().reverse().slice(0, limit)
    const out = await Promise.all(names.map(name => this.summaryOf(join(dir, name))))
    return out.filter(summary => summary !== undefined)
  }

  /**
   * Summaries across all sessions, newest first.
   * @param {number} [limit] - maximum count.
   * @returns {Promise<any[]>} summaries.
   */
  async recent(limit = 50) {
    const files = []
    for (const dir of await readdir(this.recordsDir).catch(() => [])) {
      for (const name of await readdir(join(this.recordsDir, dir)).catch(() => [])) {
        if (isRecordFile(name)) files.push({ name, path: join(this.recordsDir, dir, name) })
      }
    }
    files.sort((a, b) => (a.name < b.name ? 1 : -1))
    const out = await Promise.all(files.slice(0, limit).map(file => this.summaryOf(file.path)))
    return out.filter(summary => summary !== undefined)
  }

  /**
   * One full record.
   * @param {string} sessionId - session id.
   * @param {string} id - record id.
   * @returns {Promise<any | undefined>} the record.
   */
  async get(sessionId, id) {
    const dir = this.sessionDir(sessionId)
    const name = (await readdir(dir).catch(() => [])).find(entry => entry.endsWith(`-${id}.json`))
    return name === undefined ? undefined : JSON.parse(await readFile(join(dir, name), 'utf8'))
  }

  /**
   * What the plugin remembers about a session.
   * @param {string} sessionId - session id.
   * @returns {Promise<SessionState>} the state; defaults when nothing is stored.
   */
  state(sessionId) {
    const known = this.states.get(sessionId)
    if (known !== undefined) return known
    const loading = readFile(join(this.sessionDir(sessionId), STATE_FILE), 'utf8')
      .then(text => ({ ...DEFAULT_STATE, ...JSON.parse(text) }))
      .then(state => {
        // rc.4 stored `now`. A save-only timing must never become a queued curation.
        if (state.modelRequest?.when === 'now') state.modelRequest.when = 'next_step'
        if (['later', 'none'].includes(state.modelRequest?.when)) {
          state.modelRequest = null
          state.requested = false
        }
        return state
      })
      .then(state => (typeof state.automatic === 'boolean' ? state : { ...state, automatic: null }))
      .catch(() => DEFAULT_STATE)
    loading.then(state => this.choices.set(sessionId, state.automatic))
    this.states.set(sessionId, loading)
    return loading
  }

  /**
   * Change what the plugin remembers about a session and store it.
   * @param {string} sessionId - session id.
   * @param {Partial<SessionState> | ((state: SessionState) => Partial<SessionState>)} patch - fields to change, or what gives them for the present state.
   * @returns {Promise<SessionState>} the new state.
   */
  async update(sessionId, patch) {
    if (this.storage?.gone.has(sessionId)) return DEFAULT_STATE
    const change = this.state(sessionId).then(state => ({ ...state, ...(typeof patch === 'function' ? patch(state) : patch) }))
    this.states.set(sessionId, change)
    const next = await change
    this.choices.set(sessionId, next.automatic)
    const kept = Object.fromEntries(Object.entries(next).filter(([key, value]) => value !== DEFAULT_STATE[key]))
    const dir = this.sessionDir(sessionId)
    const path = join(dir, STATE_FILE)
    const writing = (this.writing.get(sessionId) ?? Promise.resolve()).then(async () => {
      if (this.closed || this.storage?.gone.has(sessionId)) return
      if (Object.keys(kept).length === 0) return rm(path, { force: true })
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await this.storage?.track(sessionId)
      if (this.closed) return
      return writePrivate(path, `${JSON.stringify(kept, null, 2)}\n`)
    })
    this.writing.set(sessionId, writing.catch(() => undefined))
    await writing
    return next
  }

  /**
   * Remove everything about a session.
   * @param {string} sessionId - session id.
   */
  async forget(sessionId) {
    const dir = this.sessionDir(sessionId)
    await this.writing.get(sessionId)
    this.states.delete(sessionId)
    this.choices.delete(sessionId)
    this.writing.delete(sessionId)
    for (const path of this.summaries.keys()) if (path.startsWith(dir + sep)) this.summaries.delete(path)
    for (const name of await readdir(dir).catch(() => [])) {
      if (name === STATE_FILE || name === '.session' || (this.storage ? RECORD_NAME.test(name) : isRecordFile(name))) {
        await rm(join(dir, name), { force: true })
      }
    }
    await rmdir(dir).catch(() => {}) // A directory containing unrelated files stays.
  }
}
