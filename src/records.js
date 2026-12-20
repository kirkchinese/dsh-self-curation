/**
 * Plugin-owned persistent state under one data directory: one JSON record per
 * room (rounds, marks, the room dialogue, usage), and per-session settings
 * (curation paused, curation requested). Everything is plain files written
 * atomically with owner-only permissions.
 * @module records
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Directory-safe name for a session id.
 * @param {string} sessionId - session id.
 * @returns {string} a safe directory name.
 */
function sessionDir(sessionId) {
  const safe = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)
  return `${safe}-${createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 8)}`
}

/**
 * Write a file atomically with owner-only permissions.
 * @param {string} path - target file.
 * @param {string} text - contents.
 */
async function writeAtomic(path, text) {
  const temp = `${path}.${randomUUID().slice(0, 8)}.tmp`
  await writeFile(temp, text, { mode: 0o600 })
  await rename(temp, path)
}

/**
 * The summary of a record shown in history lists.
 * @param {any} record - a full record.
 * @returns {any} the summary.
 */
export function summarizeRecord(record) {
  const marks = (record.rounds ?? []).flatMap(round => round.applied ?? [])
  return {
    id: record.id,
    sessionId: record.sessionId,
    startedAt: record.startedAt,
    durationMs: record.durationMs,
    trigger: record.trigger,
    outcome: record.outcome,
    before: record.before,
    after: record.after,
    rounds: (record.rounds ?? []).length,
    steps: (record.rounds ?? []).reduce((total, round) => total + (round.steps ?? 0), 0),
    summarized: marks.filter(mark => mark.action === 'summarize').length,
    dropped: marks.filter(mark => mark.action === 'drop').length,
    folded: (record.rounds ?? []).some(round => (round.folded ?? []).length > 0),
    usage: record.usage,
    route: record.route,
    error: record.error,
  }
}

/** Records and per-session settings under one directory. */
export class RecordStore {
  /** @param {string} dir - data directory. */
  constructor(dir) {
    this.dir = dir
    /** @type {Map<string, { paused?: boolean, requested?: boolean }> | undefined} */
    this.sessions = undefined
    this.writing = Promise.resolve()
  }

  /** @returns {string} the records root. */
  get recordsDir() {
    return join(this.dir, 'records')
  }

  /**
   * Save one room record.
   * @param {any} record - the record; `id`, `sessionId` and `startedAt` are required.
   * @returns {Promise<void>}
   */
  async save(record) {
    const dir = join(this.recordsDir, sessionDir(record.sessionId))
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const stamp = String(record.startedAt).replace(/[:.]/g, '-')
    await writeAtomic(join(dir, `${stamp}-${record.id}.json`), `${JSON.stringify(record, null, 2)}\n`)
  }

  /**
   * Record summaries of one session, newest first.
   * @param {string} sessionId - session id.
   * @param {number} [limit] - maximum count.
   * @returns {Promise<any[]>} summaries.
   */
  async history(sessionId, limit = 50) {
    const dir = join(this.recordsDir, sessionDir(sessionId))
    let names
    try {
      names = (await readdir(dir)).filter(name => name.endsWith('.json')).sort().reverse().slice(0, limit)
    } catch {
      return []
    }
    const out = []
    for (const name of names) {
      try {
        out.push(summarizeRecord(JSON.parse(await readFile(join(dir, name), 'utf8'))))
      } catch {
        // a damaged record is skipped
      }
    }
    return out
  }

  /**
   * Summaries across all sessions, newest first.
   * @param {number} [limit] - maximum count.
   * @returns {Promise<any[]>} summaries.
   */
  async recent(limit = 50) {
    let dirs
    try {
      dirs = await readdir(this.recordsDir)
    } catch {
      return []
    }
    const entries = []
    for (const dir of dirs) {
      let names
      try {
        names = await readdir(join(this.recordsDir, dir))
      } catch {
        continue
      }
      for (const name of names) if (name.endsWith('.json')) entries.push({ dir, name })
    }
    entries.sort((a, b) => (a.name < b.name ? 1 : -1))
    const out = []
    for (const entry of entries.slice(0, limit)) {
      try {
        out.push(summarizeRecord(JSON.parse(await readFile(join(this.recordsDir, entry.dir, entry.name), 'utf8'))))
      } catch {
        // skipped
      }
    }
    return out
  }

  /**
   * One full record.
   * @param {string} sessionId - session id.
   * @param {string} id - record id.
   * @returns {Promise<any | undefined>} the record.
   */
  async get(sessionId, id) {
    const dir = join(this.recordsDir, sessionDir(sessionId))
    let names
    try {
      names = await readdir(dir)
    } catch {
      return undefined
    }
    const name = names.find(entry => entry.endsWith(`-${id}.json`))
    if (name === undefined) return undefined
    return JSON.parse(await readFile(join(dir, name), 'utf8'))
  }

  /** @returns {Promise<Map<string, { paused?: boolean, requested?: boolean }>>} per-session settings. */
  async loadSessions() {
    if (this.sessions !== undefined) return this.sessions
    try {
      this.sessions = new Map(Object.entries(JSON.parse(await readFile(join(this.dir, 'sessions.json'), 'utf8'))))
    } catch {
      this.sessions = new Map()
    }
    return this.sessions
  }

  /**
   * Settings of one session.
   * @param {string} sessionId - session id.
   * @returns {Promise<{ paused: boolean, requested: boolean }>} the settings.
   */
  async session(sessionId) {
    const entry = (await this.loadSessions()).get(sessionId) ?? {}
    return { paused: entry.paused === true, requested: entry.requested === true }
  }

  /**
   * Change settings of one session and persist them.
   * @param {string} sessionId - session id.
   * @param {{ paused?: boolean, requested?: boolean }} patch - fields to change.
   * @returns {Promise<{ paused: boolean, requested: boolean }>} the new settings.
   */
  async updateSession(sessionId, patch) {
    const sessions = await this.loadSessions()
    const next = { ...sessions.get(sessionId), ...patch }
    if (!next.paused && !next.requested) sessions.delete(sessionId)
    else sessions.set(sessionId, next)
    const text = `${JSON.stringify(Object.fromEntries(sessions), null, 2)}\n`
    this.writing = this.writing.then(async () => {
      await mkdir(this.dir, { recursive: true, mode: 0o700 })
      await writeAtomic(join(this.dir, 'sessions.json'), text)
    }).catch(() => {})
    await this.writing
    return { paused: next.paused === true, requested: next.requested === true }
  }
}
