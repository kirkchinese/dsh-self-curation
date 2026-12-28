/** What the plugin remembers, on disk. */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RecordStore } from '../src/records.js'

const withStore = body => async () => {
  const dir = await mkdtemp(join(tmpdir(), 'self-curation-records-'))
  try {
    await body(new RecordStore(dir), dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
const record = (id, startedAt, more = {}) => ({ version: 3, id, sessionId: 's1', startedAt, outcome: 'done', rounds: [], usage: {}, ...more })

test('nothing is written once the plugin is gone', withStore(async (store, dir) => {
  await store.update('s1', { automatic: true })
  store.storage = { gone: new Set(), track: async () => { store.closed = true } }
  await store.update('s1', { automatic: false })
  assert.equal((await new RecordStore(dir).state('s1')).automatic, true)
}))

test('state survives a restart; defaults take no space', withStore(async (store, dir) => {
  await Promise.all([store.update('s1', { automatic: false }), store.update('s1', { requested: true, note: '留住数字' }), store.update('s2', { holdUntil: 700_000 })])
  const again = new RecordStore(dir)
  assert.deepEqual(await again.state('s1'), { automatic: false, requested: true, note: '留住数字', modelRequest: null, lastSize: null, holdUntil: null, holdFor: null, running: null })
  assert.equal((await again.state('s2')).holdUntil, 700_000)
  await again.update('s2', { holdUntil: null })
  assert.deepEqual(await readdir(again.sessionDir('s2')), [])
}))

test('records are listed newest first, cached, and replaced when saved again', withStore(async (store, dir) => {
  await store.save(record('a', '2026-12-27T01:00:00.000Z', { outcome: 'interrupted' }))
  await store.save(record('b', '2026-12-27T02:00:00.000Z'))
  await store.save(record('a', '2026-12-27T01:00:00.000Z', { outcome: 'stopped' }))
  await store.update('s1', { automatic: false })
  for (const reader of [store, new RecordStore(dir)]) {
    assert.deepEqual((await reader.history('s1')).map(entry => [entry.id, entry.outcome]), [['b', 'done'], ['a', 'stopped']])
    assert.deepEqual((await reader.recent()).map(entry => entry.id), ['b', 'a'])
    assert.equal((await reader.get('s1', 'a')).outcome, 'stopped')
    assert.equal(await reader.get('s1', 'nope'), undefined)
  }
}))

test('a damaged file is skipped, and files are private', withStore(async (store) => {
  await store.save(record('a', '2026-12-27T01:00:00.000Z'))
  const dir = store.sessionDir('s1')
  await writeFile(join(dir, '2026-12-27T03-00-00-000Z-broken.json'), '{')
  assert.deepEqual((await store.history('s1')).map(entry => entry.id), ['a'])
  assert.equal((await stat(dir)).mode & 0o777, 0o700)
  assert.equal((await stat(join(dir, '2026-12-27T01-00-00-000Z-a.json'))).mode & 0o777, 0o600)
}))

test('forgetting a session removes everything about it and nothing else', withStore(async (store) => {
  await store.save(record('a', '2026-12-27T01:00:00.000Z'))
  await store.save({ ...record('c', '2026-12-27T01:00:00.000Z'), sessionId: 's2' })
  await store.update('s1', { automatic: false })
  await store.forget('s1')
  assert.deepEqual(await store.history('s1'), [])
  assert.equal((await store.state('s1')).automatic, null)
  assert.equal((await store.history('s2')).length, 1)
}))
