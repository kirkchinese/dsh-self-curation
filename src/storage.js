/** Accounting and cleanup of what the plugin stores about conversations. @module storage */
import { lstat, mkdir, open, readFile, readdir, realpath, rm, rmdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { ARCHIVE_DIR, ARCHIVE_NAME } from './archive.js'
import { writePrivate } from './files.js'
import { RECORD_NAME, redact, sessionDirName } from './records.js'
import { LABELS } from './prompts.js'

const NOTICE = LABELS.cleared
const OWNER = '.session'

/** A process killed between write and rename cannot run its own cleanup. */
function abandoned(name, archive) {
  const match = /^(.+)\.(\d+)\.[a-f0-9]{8,16}\.tmp$/.exec(name)
  if (!match) return false
  const [, base, pid] = match
  if (archive ? !ARCHIVE_NAME.test(base) : !RECORD_NAME.test(base) && base !== 'state.json' && base !== OWNER) return false
  try {
    process.kill(Number(pid), 0)
    return false
  } catch (error) {
    return error.code === 'ESRCH'
  }
}

/** Absence is normal on a fresh install; permission and I/O errors are not absence. */
async function entries(dir) {
  try {
    if (!(await lstat(dir)).isDirectory()) throw new Error(`not a directory: ${dir}`)
    return await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

/**
 * Whose file it is, and whether it still holds text of the conversation. A child can own
 * a file in its parent's directory. Read the header, not the whole transcript.
 */
async function identify(path, archive) {
  const file = await open(path, 'r')
  try {
    const { buffer, bytesRead } = await file.read({ length: 4096 })
    const head = buffer.toString('utf8', 0, bytesRead)
    if (archive) return { id: /^# .*? · (.*?) · (?:seq |cleared)/.exec(head)?.[1], cleared: head.endsWith(NOTICE) }
    const value = /"sessionId"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(head)?.[1]
    return { id: value && JSON.parse(value), cleared: /^\{\s*"cleared"/.test(head) }
  } finally {
    await file.close()
  }
}

async function identity(dir) {
  const info = await stat(dir, { bigint: true })
  if (!info.isDirectory()) throw new Error('missing session directory')
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`
}

// SessionPersistence.list()/stat() expose all workspaces, including archived and
// child sessions, without opening them. Only JSONL has a per-session location:
// <root>/<project>/<session>/<generation>. Never guess the root from DSH_HOME.
async function source(location) {
  if (location?.kind !== 'jsonl') return undefined
  const dir = dirname(location.path)
  const root = await realpath(dirname(dirname(dir)))
  return { dir, root, identity: await identity(root), project: await identity(dirname(dir)) }
}

/** Keeps the archives within their limit and drops them with their conversation. */
export class StorageKeeper {
  /** @param {{ ctx: any, engine: any, dataDir: string }} options - the plugin context, the engine and its data directory. */
  constructor({ ctx, engine, dataDir }) {
    this.ctx = ctx
    this.engine = engine
    this.dataDir = dataDir
    this.archive = engine.archive
    this.archive.storage = this
    this.recordsDir = join(dataDir, 'records')
    this.limitBytes = 1024 ** 3
    this.pending = new WeakMap()
    this.tracked = new Set()
    this.gone = new Set()
    this.writing = Promise.resolve()
  }

  /** Keep the size check and publication of one file together across concurrent rooms. */
  enqueue(task) {
    const write = this.writing.then(task)
    this.writing = write.then(() => {}, () => {})
    return write
  }

  /** @returns {() => void} stops the periodic check for sessions that no longer exist. */
  start() {
    const check = () => this.engine.storage.reconcile()
    const first = setTimeout(check, 30_000).unref()
    const periodic = setInterval(check, 6 * 60 * 60 * 1000).unref()
    return () => { clearTimeout(first); clearInterval(periodic) }
  }

  /** Remember which physical session store actually held this session, even across restarts. */
  async track(sessionId, snapshot) {
    if (this.tracked.has(sessionId) || this.gone.has(sessionId)) return
    try {
      const dir = join(this.recordsDir, sessionDirName(sessionId))
      const path = join(dir, OWNER)
      const found = snapshot ?? await this.ctx.get('sessionPersistence')?.stat(sessionId)
      const origin = await source(found?.location)
      if (!origin || found.header.id !== sessionId) return
      await mkdir(dir, { recursive: true, mode: 0o700 })
      // Never rebind an existing id to another profile's storage.
      if (!(await entries(dir)).some(entry => entry.name === OWNER)) {
        await writePrivate(path, JSON.stringify({ sessionId, ...origin }))
      }
      this.tracked.add(sessionId)
    } catch {
      // Lack of provenance only disables automatic deletion.
    }
  }

  /** Count archive and record payloads, not preferences, ownership markers or temporary files. */
  async scan({ cleanup = false, clearing = false } = {}) {
    const files = []
    const owners = new Map()
    for (const root of [this.recordsDir, this.archive.dir]) {
      const archive = root === this.archive.dir
      for (const group of await entries(root)) {
        if (!group.isDirectory() || !(archive ? ARCHIVE_DIR : /-[a-f0-9]{8}$/).test(group.name)) continue
        const dir = join(root, group.name)
        const children = (await entries(dir)).filter(entry => entry.isFile())
        let sessionId
        if (!archive && children.some(entry => entry.name === OWNER)) {
          const owner = await readFile(join(dir, OWNER), 'utf8').then(JSON.parse).catch(() => undefined)
          if (owner?.sessionId && sessionDirName(owner.sessionId) === group.name) {
            sessionId = owner.sessionId
            owners.set(sessionId, owner)
          }
        }
        for (const { name } of children) {
          const path = join(dir, name)
          if (cleanup && abandoned(name, archive)) await rm(path, { force: true })
          if (!(archive ? ARCHIVE_NAME : RECORD_NAME).test(name)) continue
          try {
            const { size, mtimeMs } = await stat(path)
            const { id = sessionId, cleared } = await identify(path, archive)
            files.push({ path, archive, size, mtimeMs, cleared, sessionId: archive || sessionDirName(id) === group.name ? id : undefined })
          } catch (error) {
            // A file left unreadable by an older installation must not disable every save.
            // Let clear report a failure rather than claiming to have erased unreadable text.
            if (clearing && error.code !== 'ENOENT') throw error
          }
        }
      }
    }
    return { files, owners, bytes: files.reduce((sum, file) => sum + file.size, 0) }
  }

  /** Share a single scan across simultaneous overview requests. */
  inventory() {
    this.cached ??= this.scan().catch(error => { this.invalidate(); throw error })
    return this.cached
  }

  /** Something was written or removed: count again before the next answer. */
  invalidate() { this.cached = undefined }

  /** A round writes every archive before publishing any reference. Protect this gap. */
  async published(sessionId, path, size) {
    const room = this.engine.rooms.get(sessionId)
    if (room) {
      if (!this.pending.has(room)) this.pending.set(room, new Set())
      this.pending.get(room).add(path)
    }
    if (!this.cached) return
    const inventory = await this.cached.catch(() => undefined)
    if (!inventory) return
    if (!inventory.files.some(file => file.path === path)) {
      inventory.files.push({ sessionId, path, archive: true, size, mtimeMs: Date.now() })
      inventory.bytes += size
    }
  }

  /** Charge only the growth when saving the same record after each round. */
  async fitRecord(record, path) {
    await this.track(record.sessionId)
    if (!this.limitBytes) return record
    const inventory = await this.inventory().catch(() => undefined)
    if (!inventory) return record
    const previous = inventory.files.find(file => file.path === path)?.size ?? 0
    const growth = Buffer.byteLength(JSON.stringify(record, null, 2)) + 1 - previous
    if (growth <= 0 || await this.fits(growth)) return record
    // Keep small restoration metadata even if an existing archive already fills the budget.
    return { ...record, rounds: (record.rounds ?? []).map(({ transcript, ...round }) => round) }
  }

  /** @returns {Promise<{ bytes: number, files: number, originals: boolean, limitBytes: number, full: boolean }>} totals for the overview, and whether any text of a conversation is left. */
  async summary() {
    const { limitBytes } = this
    const inventory = await this.inventory().catch(() => undefined)
    const bytes = inventory?.bytes ?? 0
    const full = limitBytes > 0 && (bytes >= limitBytes || this.denied === limitBytes)
    return { bytes, files: inventory?.files.length ?? 0, originals: inventory?.files.some(file => !file.cleared) ?? false, limitBytes, full }
  }

  /** @returns {Promise<any>} totals plus one entry per session. */
  async usage() {
    this.invalidate()
    const { files } = await this.inventory()
    const rows = new Map()
    const titles = new Map()
    try {
      // The sidebar's cold projection cache supplies titles without reading session logs.
      // Its visibility filters make it unsuitable as a source of deletion evidence.
      const listing = await this.ctx.get('sessionController')?.list({}, AbortSignal.timeout(5000))
      for (const item of listing?.items ?? []) titles.set(item.sessionId, item.projections?.values?.title || item.cwd)
    } catch {
      // A headless or recomposing host may not expose the sidebar at all.
    }
    for (const { sessionId, size, mtimeMs } of files) {
      if (!sessionId) continue
      if (!rows.has(sessionId)) {
        const session = this.ctx.get('sessions')?.get(sessionId)
        const title = (session && this.ctx.get('sessionTitle')?.get(session)?.title) || titles.get(sessionId) || session?.header?.cwd
        rows.set(sessionId, { sessionId, title, bytes: 0, files: 0, updated: 0 })
      }
      const row = rows.get(sessionId)
      row.bytes += size
      row.files += 1
      row.updated = Math.max(row.updated, mtimeMs)
    }
    const sessions = [...rows.values()].map(({ updated, title, ...row }) => ({ ...row, title: title || new Date(updated).toISOString() }))
    return { ...await this.summary(), sessions: sessions.sort((a, b) => b.bytes - a.bytes) }
  }

  /** @param {number} bytes - size of the archive about to be written. */
  async admit(bytes) {
    const allowed = await this.fits(bytes)
    this.denied = allowed ? undefined : this.limitBytes
    return allowed
  }

  /** Only refusal of an archive, not trimming a record, should set the warning. */
  async fits(bytes) {
    if (!this.limitBytes) return true
    const excess = () => this.inventory().then(({ bytes: used }) => used + bytes - this.limitBytes, () => 0)
    if (await excess() <= 0) return true
    const snapshots = await this.reconcile(true)
    const need = await excess()
    if (snapshots && bytes <= this.limitBytes && need > 0) await this.reclaim(snapshots, need)
    return await excess() <= 0
  }

  /** Unloaded ordinary forks can inherit a checkpoint without naming their parent. */
  async reclaim(snapshots, need) {
    const sessions = this.ctx.get('sessions').list()
    const loaded = new Set(sessions.map(session => String(session.id)))
    if (snapshots.some(({ header }) => header.isSeeded && !loaded.has(header.id))) return
    const referenced = new Set(sessions.flatMap(session => Array.from(this.archive.references(session), ref => ref.path)))
    const candidates = (await this.inventory()).files.filter(file => file.archive && loaded.has(file.sessionId))
    for (const { sessionId, path, size } of candidates.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
      if (need <= 0) break
      if (referenced.has(path) || this.pending.get(this.engine.rooms.get(sessionId))?.has(path)) continue
      await this.archive.discard(path)
      need -= size
    }
  }

  /** @param {string} [sessionId] - the session to clear; all without one. */
  async clear(sessionId) {
    const checkIdle = () => {
      const rooms = this.engine.rooms
      if (sessionId === undefined ? rooms.size : rooms.has(sessionId)) throw new Error('curation is already running in this session')
    }
    checkIdle()
    this.engine.interviews?.forget(sessionId)
    return this.enqueue(async () => {
      const { files } = await this.scan({ cleanup: true, clearing: true })
      for (const file of files) {
        if (sessionId !== undefined && file.sessionId !== sessionId) continue
        checkIdle()
        if (file.archive) {
          const header = file.sessionId ? `# Archive · ${file.sessionId} · cleared\n` : ''
          await writePrivate(file.path, header + NOTICE)
        } else {
          const text = await readFile(file.path, 'utf8')
          try {
            const record = redact(JSON.parse(text))
            await writePrivate(file.path, `${JSON.stringify(record, null, 2)}\n`)
          } catch (error) {
            // A corrupt transcript cannot be redacted safely. Do not keep it on clear.
            if (!(error instanceof SyntaxError)) throw error
            await rm(file.path, { force: true })
          }
          this.engine.records.summaries.delete(file.path)
        }
      }
    }).finally(() => {
      this.denied = undefined
      this.invalidate()
    })
  }

  /** Ignore late writes from the agent, even if its model never acknowledges the stop. */
  async forget(sessionIds, inWrite = false) {
    if (!sessionIds.length || this.engine.dataDir !== this.dataDir) return
    const records = this.engine.records
    for (const id of sessionIds) {
      this.gone.add(id)
      this.engine.interviews?.forget(id)
      this.engine.rooms.get(id)?.stop.abort(new Error('session deleted'))
    }
    const remove = async () => {
      const { files } = await this.scan({ cleanup: true })
      const dirs = new Set(sessionIds.map(id => this.archive.sessionDir(id)))
      for (const { path, archive, sessionId } of files) {
        if (!archive || !this.gone.has(sessionId)) continue
        await rm(path, { force: true })
        dirs.add(dirname(path))
      }
      for (const dir of dirs) await rmdir(dir).catch(() => {}) // shared with surviving forks
      for (const id of sessionIds) await records.forget(id)
      this.invalidate()
    }
    await (inWrite ? remove() : this.enqueue(remove))
    // A quota check already holds the write queue. Never wait on our own tail.
    const heal = Promise.all(this.ctx.get('sessions').list().map(session => this.archive.heal(session)))
    if (!inWrite) await heal
    else heal.catch(error => this.ctx.logger.warn(`self-curation: ${error.message}`))
  }

  /** Recheck missing ids with stat: a partial list or a moved store is not a deletion. */
  async reconcile(inWrite = false) {
    try {
      const persistence = this.ctx.get('sessionPersistence')
      const snapshots = await persistence.list()
      if (!snapshots.length) return
      const current = await source(snapshots.find(item => item.location)?.location)
      if (!current) return
      const byId = new Map(snapshots.map(item => [item.header.id, item]))
      this.cached = this.scan({ cleanup: true })
      const { owners, files } = await this.cached
      const ids = new Set([...owners.keys(), ...files.map(file => file.sessionId).filter(Boolean)])
      const missing = []
      for (const id of ids) {
        if (byId.has(id)) {
          await this.track(id, byId.get(id))
          continue
        }
        if (this.engine.rooms.has(id) || this.ctx.get('sessions').get(id)) continue
        const owner = owners.get(id)
        if (owner?.root !== current.root || owner.identity !== current.identity) continue
        // A whole project directory may be offline or moved, not deleted.
        if (owner.project !== await identity(dirname(owner.dir))) continue
        if (await persistence.stat(id) !== undefined) continue
        try {
          await lstat(owner.dir)
        } catch (error) {
          if (error.code === 'ENOENT') missing.push(id)
        }
      }
      const check = await source(snapshots.find(item => item.location)?.location)
      if (check?.identity !== current.identity || this.engine.dataDir !== this.dataDir) return
      await this.forget(missing, inWrite)
      return snapshots
    } catch {
      // An unavailable service, unreadable list or changing root cannot prove deletion.
      this.invalidate()
      return undefined
    }
  }
}
