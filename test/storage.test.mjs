import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { assertPrivate, cmd, like } from './helpers.mjs'
import { RESULT } from '../src/prompts.js'
import { makeHost } from './host.mjs'
import { RecordStore } from '../src/records.js'

const id = 'session-real'
const mark = cmd({ op: 'mark', actions: [{ action: 'summarize', segment: 'S1', to_segment: 'S5', text: 'sensitive text' }] })
const hostFor = async (t, options = {}) => {
  const host = await makeHost({ script: [mark, cmd({ op: 'done' })], ...options })
  assert.ok(host.root.startsWith(join(tmpdir(), 'self-curation-host-')))
  t.after(() => host.dispose())
  return host
}
const archiveOf = async host => (await host.lastRecord()).rounds[0].applied[0].archive
const save = (engine, session, admit) => engine.archive.save({ session, nodes: [{ seq: 3 }], span: { low: 3, high: 3 }, admit })
const sample = sessionId => ({ sessionId, id: randomUUID(), startedAt: new Date().toISOString(), rounds: [] })

test('summary caches totals and tracks both the archive and the full record after a write', async t => {
  const host = await hostFor(t)
  const { engine } = host
  const storage = engine.storage
  assert.deepEqual(await storage.summary(), { bytes: 0, files: 0, originals: false, limitBytes: 1024 ** 3, full: false })
  await host.step()
  const archive = await archiveOf(host)
  const record = [...engine.records.summaries.keys()][0]
  const bytes = (await stat(archive)).size + (await stat(record)).size
  assert.deepEqual((await storage.usage()).sessions, [{ sessionId: id, title: host.root, bytes, files: 2 }])
  assert.equal((await storage.summary()).bytes, bytes)
  assert.equal((await storage.summary()).originals, true)
  const changed = '# Archive · session-real · seq 1–2\nexternal change'
  await writeFile(archive, changed)
  assert.equal((await storage.summary()).bytes, bytes)
  storage.invalidate()
  assert.equal((await storage.summary()).bytes, (await stat(record)).size + Buffer.byteLength(changed))
  await host.ctx.parallel('workspace/session-deleted', { sessionIds: [id] })
  await assert.rejects(stat(archive), { code: 'ENOENT' })
  assert.equal((await storage.summary()).files, 0)
})

test('the cold session list supplies projected titles without opening a conversation', async t => {
  const { engine, ctx } = await hostFor(t)
  const storage = engine.storage
  await engine.records.save(sample('cold'))
  storage.ctx = { get: key => key === 'sessionController'
    ? { list: async () => ({ items: [{ sessionId: 'cold', projections: { values: { title: 'Old topic' } } }] }) }
    : ctx.get(key) }
  assert.equal((await storage.usage()).sessions[0].title, 'Old topic')
  assert.equal(ctx.get('sessions').get('cold'), undefined)
})

test('a counting failure does not mean the disk is full or prevent a save', async t => {
  const host = await hostFor(t)
  const storage = host.engine.storage
  storage.scan = async () => { throw new Error('EACCES') }
  assert.equal((await storage.summary()).full, false)
  await host.step()
  assert.ok(await archiveOf(host))
  assert.equal((await host.lastRecord()).outcome, 'done')
})

test('one inaccessible file does not hide the other files from accounting', async t => {
  const host = await hostFor(t)
  await host.step()
  const blocked = await archiveOf(host)
  const original = fs.stat
  fs.stat = (path, ...args) => {
    if (path === blocked) throw Object.assign(new Error('unreadable'), { code: 'EACCES' })
    return original(path, ...args)
  }
  try {
    syncBuiltinESMExports()
    const result = await host.engine.storage.usage()
    assert.equal(result.files, 1)
    assert.equal(result.bytes, (await original([...host.engine.records.summaries.keys()][0])).size)
    await assert.rejects(host.engine.storage.clear(), { code: 'EACCES' })
  } finally {
    fs.stat = original
    syncBuiltinESMExports()
  }
})

test('a deletion during a curation prevents its final record and state writes', async t => {
  const host = await hostFor(t, { script: [mark, 'hang'] })
  const step = host.step()
  for (let i = 0; host.model.calls.length < 2 && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(host.engine.rooms.get(id)?.work)
  const deletion = host.ctx.parallel('workspace/session-deleted', { sessionIds: [id] })
  await new Promise(resolve => setTimeout(resolve, 25))
  await host.engine.stopCuration(id)
  await Promise.all([step, deletion])
  await assert.rejects(stat(host.engine.records.sessionDir(id)), { code: 'ENOENT' })
  await assert.rejects(stat(host.engine.archive.sessionDir(id)), { code: 'ENOENT' })
})

test('an oversized archive falls back to the session log, without failing the curation', async t => {
  const host = await hostFor(t, { curation: { archiveLimitMB: 1 } })
  const { engine } = host
  const record = { ...sample('offline'), rounds: [{ transcript: ['a'.repeat(1040000)] }] }
  await engine.records.save(record)
  await host.step()
  const last = await host.lastRecord()
  assert.equal(last.outcome, 'done')
  assert.equal(await archiveOf(host), undefined)
  assert.match(JSON.stringify(host.messages()), like(RESULT.noArchive))
  assert.equal((await engine.storage.summary()).full, true)
  await engine.records.save({ ...record, rounds: [{ transcript: ['x'.repeat(1100000)] }] })
  assert.equal((await engine.records.get('offline', record.id)).rounds[0].transcript, undefined)
  const storage = engine.storage
  storage.limitBytes = 0
  assert.equal(await storage.admit(1024 ** 4), true)
  assert.equal((await storage.summary()).full, false)
})

test('pressure reclaims unreferenced originals only; a live checkpoint or an unloaded session is protected', async t => {
  const host = await hostFor(t)
  const { engine, session } = host
  await host.step()
  const original = await archiveOf(host)
  const orphan = await save(engine, session)
  const offline = await save(engine, { id: 'offline', eventAt: () => undefined })
  const storage = engine.storage
  const { bytes } = await storage.summary()
  storage.limitBytes = bytes
  assert.equal(await storage.admit(1), true)
  await assert.rejects(stat(orphan), { code: 'ENOENT' })
  assert.equal(await storage.admit(bytes), false)
  assert.ok((await stat(original)).size)
  assert.ok((await stat(offline)).size)
})

test('two concurrent originals cannot spend the same space twice', async t => {
  const { engine, session } = await hostFor(t)
  const storage = engine.storage
  const sample = await save(engine, session)
  storage.limitBytes = (await stat(sample)).size
  await engine.archive.discard(sample)
  engine.rooms.set(id, {})
  const saved = await Promise.all([1, 2].map(() => save(engine, session, n => storage.admit(n))))
  engine.rooms.delete(id)
  assert.equal(saved.filter(Boolean).length, 1)
})

test('if a fork is not loaded, even a locally unreferenced archive might still be in use', async t => {
  const { engine, session, ctx } = await hostFor(t)
  const storage = engine.storage
  const path = await save(engine, session)
  await ctx.get('sessions').flush(session)
  const listing = await ctx.get('sessionPersistence').list()
  storage.ctx = { get: key => key === 'sessionPersistence'
    ? { list: async () => [...listing, { header: { id: 'branch', isSeeded: true } }] }
    : ctx.get(key) }
  storage.limitBytes = (await stat(path)).size
  assert.equal(await storage.admit(1), false)
  assert.ok((await stat(path)).size)
})

test('a failed partial ENOSPC write leaves neither a visible archive nor a temporary file', async t => {
  const host = await hostFor(t)
  const original = fs.writeFile
  let attempts = 0
  fs.writeFile = async (path, text, options) => {
    if (typeof path === 'string' && path.startsWith(host.engine.archive.dir + sep) && path.endsWith('.tmp')) {
      attempts++
      await original(path, text.slice(0, 10), options)
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    }
    return original(path, text, options)
  }
  try {
    syncBuiltinESMExports()
    await host.step()
  } finally {
    fs.writeFile = original
    syncBuiltinESMExports()
  }
  assert.equal(attempts, 1)
  assert.equal((await host.lastRecord()).outcome, 'done')
  assert.equal(await archiveOf(host), undefined)
  assert.deepEqual(await readdir(host.engine.archive.sessionDir(id)), [])
})

test('a crash leaves only dead-writer temporaries eligible for cleanup', async t => {
  const { engine, session, ctx } = await hostFor(t)
  await ctx.get('sessions').flush(session)
  const path = await save(engine, session)
  const dead = `${path}.2147483647.01234567.tmp`
  const live = `${path}.${process.pid}.01234567.tmp`
  await writeFile(dead, 'partial')
  await writeFile(live, 'writing')
  await engine.storage.reconcile()
  await assert.rejects(stat(dead), { code: 'ENOENT' })
  assert.equal(await readFile(live, 'utf8'), 'writing')
})

test('clear removes text, preserves restore metadata and replaces paths with private notices', async t => {
  const host = await hostFor(t)
  const { engine } = host
  await host.step()
  const path = await archiveOf(host)
  const other = await save(engine, { id: 'other', eventAt: () => undefined })
  const record = await host.lastRecord()
  record.note = 'sensitive note'
  record.error = 'sensitive error'
  await engine.records.save(record)
  engine.rooms.set(id, {})
  await assert.rejects(engine.storage.clear(), /running/)
  await assert.rejects(engine.storage.clear(id), /running/)
  engine.rooms.delete(id)
  assert.match(await readFile(path, 'utf8'), /ORIGINAL/)
  await engine.handleRequest({ action: 'storage-clear', sessionId: id })
  const redacted = await host.lastRecord()
  assert.equal(typeof redacted.cleared, 'number')
  assert.equal(redacted.rounds[0].applied[0].replacementSeq, record.rounds[0].applied[0].replacementSeq)
  assert.doesNotMatch(JSON.stringify(redacted), /ORIGINAL|sensitive|transcript/)
  assert.doesNotMatch(JSON.stringify(await host.history()), /sensitive/)
  assert.match(await readFile(path, 'utf8'), /清空.*会话记录/)
  await assertPrivate(path, 0o600)
  assert.doesNotMatch(await readFile(other, 'utf8'), /清空/)
  record.rounds[0].applied[0].restored = { at: Date.now(), seq: 88 }
  await engine.records.save(record) // restoration may have read the record before the clear
  assert.equal((await host.lastRecord()).rounds[0].applied[0].restored.seq, 88)
  assert.doesNotMatch(JSON.stringify(await host.lastRecord()), /sensitive|transcript/)
  await engine.storage.clear()
  assert.match(await readFile(other, 'utf8'), /清空/)
})

test('reconciliation needs prior proof, a readable nonempty list, the same physical root and an absent session', async t => {
  const host = await hostFor(t)
  const { engine, session, ctx, root } = host
  await host.step()
  await ctx.get('sessions').flush(session)
  const storage = engine.storage
  const persistence = ctx.get('sessionPersistence')
  const [snapshot] = await persistence.list()
  const oldDir = dirname(snapshot.location.path)
  assert.ok(oldDir.startsWith(join(root, 'sessions') + sep))
  const path = await archiveOf(host)
  await storage.reconcile()
  const keep = async () => { await storage.reconcile(); assert.ok((await stat(path)).size) }
  const other = { header: { id: 'other' }, location: { kind: 'jsonl', path: join(dirname(oldDir), 'other', 'events') } }
  const fake = { list: async () => [other], stat: async () => undefined }
  storage.ctx = { get: key => key === 'sessionPersistence' ? fake : { list: () => [], get: () => undefined } }
  await keep() // a partial listing cannot override the physical directory
  const moved = join(root, 'original-sessions')
  await rename(join(root, 'sessions'), moved)
  try {
    await keep()
    await mkdir(join(root, 'sessions'))
    await keep() // different directory at the old path
    await rm(join(root, 'sessions'), { recursive: true })
  } finally {
    await rename(moved, join(root, 'sessions'))
  }
  const project = dirname(oldDir)
  await rename(project, join(root, 'moved-project'))
  try {
    await mkdir(project)
    await keep() // same root but a replacement project directory
  } finally {
    await fs.rmdir(project)
    await rename(join(root, 'moved-project'), project)
  }
  await rename(oldDir, join(root, 'removed'))
  try {
    fake.list = async () => { throw new Error('unreadable') }
    await keep()
    fake.list = async () => []
    await keep()
    fake.list = async () => [{ ...other, location: { kind: 'jsonl', path: join(moved, 'other', 'id', 'events') } }]
    await keep()
    fake.list = async () => [other]
    fake.stat = async () => snapshot
    await keep()
    fake.stat = async () => undefined
    await storage.reconcile()
    await assert.rejects(stat(path), { code: 'ENOENT' })
    assert.deepEqual(await host.history(), [])
  } finally {
    await rename(join(root, 'removed'), oldDir)
  }
})

test('a failed archive write is nonfatal and does not strand any temporaries', async t => {
  const host = await hostFor(t)
  const { engine } = host
  const dir = engine.archive.sessionDir(id)
  await mkdir(dirname(dir), { recursive: true })
  await writeFile(dir, 'not a directory')
  await host.step()
  assert.equal((await host.lastRecord()).outcome, 'done')
  assert.equal(await archiveOf(host), undefined)
  assert.ok(host.warnings.some(line => line.includes('could not archive')))
  assert.equal((await readdir(engine.dataDir, { recursive: true })).some(file => file.endsWith('.tmp')), false)
})

test('recover regenerates only missing archives, not cleared notices, disabled archives or oversized ones', async t => {
  const host = await hostFor(t)
  const { engine, agent } = host
  await host.step()
  const path = await archiveOf(host)
  await engine.archive.discard(path)
  engine.curationRef = { ...engine.curation, archive: false }
  await engine.recover(agent)
  await assert.rejects(stat(path), { code: 'ENOENT' })
  engine.curationRef = { ...engine.curation, archive: true, archiveLimitMB: 1 }
  await engine.records.save({ ...sample('other'), rounds: [{ transcript: ['x'.repeat(1030000)] }] })
  await engine.recover(agent)
  await assert.rejects(stat(path), { code: 'ENOENT' })
  assert.equal((await engine.storage.summary()).full, true)
  engine.curationRef = { ...engine.curation, archiveLimitMB: 0 }
  await engine.recover(agent)
  assert.match(await readFile(path, 'utf8'), /ORIGINAL-1 .*\n[\s\S]*ORIGINAL-5 /)
  await engine.storage.clear(id)
  await engine.recover(agent)
  assert.match(await readFile(path, 'utf8'), /清空/)
})

test('deleting a parent rebuilds the inherited checkpoint from a loaded child and transfers ownership', async t => {
  const host = await hostFor(t)
  const { engine, session } = host
  await host.step()
  const path = await archiveOf(host)
  const branch = { id: 'branch', surface: session.surface, eventAt: seq => session.eventAt(seq), deriveEventMessage: event => session.deriveEventMessage(event) }
  const storage = engine.storage
  storage.ctx = { get: key => key === 'sessions' ? { list: () => [session, branch], get: () => undefined } : host.ctx.get(key) }
  await storage.forget([id])
  const text = await readFile(path, 'utf8')
  assert.match(text, / · branch · seq /)
  assert.match(text, /ORIGINAL-5 /)
  assert.deepEqual((await storage.usage()).sessions.map(row => row.sessionId), ['branch'])
  await storage.forget(['branch'])
  await assert.rejects(stat(dirname(path)), { code: 'ENOENT' })
})

test('unrelated files survive clear and deletion; malformed curation records do not', async t => {
  const host = await hostFor(t)
  const { engine } = host
  await host.step()
  const dir = engine.records.sessionDir(id)
  const other = [join(dir, 'custom.json'), join(dir, 'draft.json.2147483647.01234567.tmp'), join(engine.archive.sessionDir(id), 'seq-1-2-abc.md')]
  const broken = join(dir, `2026-12-27T00-00-00-000Z-${randomUUID()}.json`)
  for (const name of [...other, broken]) await writeFile(name, '{')
  await engine.storage.clear()
  await assert.rejects(stat(broken), { code: 'ENOENT' })
  for (const name of other) assert.equal(await readFile(name, 'utf8'), '{')
  await engine.storage.forget([id])
  for (const name of other) assert.equal(await readFile(name, 'utf8'), '{')
})

test('a stuck room cannot delay deletion or recreate data later', { timeout: 1500 }, async t => {
  const { engine, session } = await hostFor(t)
  engine.rooms.set(id, { stop: new AbortController(), work: new Promise(() => {}) })
  await engine.storage.forget([id])
  await engine.records.update(id, { automatic: false })
  await engine.records.save(sample(id))
  assert.equal(await save(engine, session), undefined)
  await assert.rejects(stat(engine.records.sessionDir(id)), { code: 'ENOENT' })
  await assert.rejects(stat(engine.archive.sessionDir(id)), { code: 'ENOENT' })
})

test('a clear from another store beats a stale cached record when restore saves', async t => {
  const host = await hostFor(t)
  await host.step()
  const stale = await host.lastRecord()
  const external = new RecordStore(host.engine.dataDir)
  await external.save({ ...stale, cleared: 123, rounds: [] })
  await host.engine.records.save(stale)
  const written = await host.lastRecord()
  assert.equal(written.cleared, 123)
  assert.doesNotMatch(JSON.stringify(written), /sensitive|transcript/)
  await external.save(stale)
  assert.equal((await host.lastRecord()).cleared, 123)
})

test('state alone has deletion provenance and participates in reconciliation', async t => {
  const { engine, ctx, root, session } = await hostFor(t)
  await ctx.get('sessions').flush(session)
  await engine.records.update(id, { requested: true, note: 'remember' })
  const dir = engine.records.sessionDir(id)
  const [snapshot] = await ctx.get('sessionPersistence').list()
  const old = dirname(snapshot.location.path)
  assert.ok(old.startsWith(join(root, 'sessions') + sep))
  const fake = { list: async () => [{ ...snapshot, header: { id: 'another' } }], stat: async () => undefined }
  engine.storage.ctx = { get: key => key === 'sessionPersistence' ? fake : { get: () => undefined, list: () => [] } }
  await rename(old, join(root, 'gone'))
  try {
    await engine.storage.reconcile()
    await assert.rejects(stat(dir), { code: 'ENOENT' })
  } finally {
    await rename(join(root, 'gone'), old)
  }
})

test('only archive decisions set and reset the denied warning', async t => {
  const { engine } = await hostFor(t)
  const storage = engine.storage
  storage.limitBytes = 5000
  await storage.fitRecord({ ...sample(id), rounds: [{ transcript: ['x'.repeat(10000)] }] }, join(engine.dataDir, 'test'))
  assert.equal((await storage.summary()).full, false)
  assert.equal(await storage.admit(10000), false)
  assert.equal((await storage.summary()).full, true)
  assert.equal(await storage.admit(500), true)
  assert.equal((await storage.summary()).full, false)
})

test('state, archive and record writes use the same private temporary format', async t => {
  const host = await hostFor(t)
  const original = fs.writeFile
  const names = []
  fs.writeFile = async (path, data, options) => {
    if (typeof path === 'string' && path.startsWith(host.engine.dataDir + sep)) names.push([path, options.mode])
    return original(path, data, options)
  }
  try {
    syncBuiltinESMExports()
    await host.step()
  } finally {
    fs.writeFile = original
    syncBuiltinESMExports()
  }
  assert.ok(names.length >= 3)
  for (const [path, mode] of names) {
    assert.match(path, /\.\d+\.[a-f0-9]{16}\.tmp$/)
    assert.equal(mode, 0o600)
  }
})

test('after clearing, the totals say that no text of a conversation is left', async t => {
  const host = await hostFor(t)
  await host.step()
  await host.rest()
  await host.engine.handleRequest({ action: 'storage-clear' })
  const { bytes, originals } = await host.engine.storage.summary()
  assert.ok(bytes > 0)
  assert.equal(originals, false)
})
