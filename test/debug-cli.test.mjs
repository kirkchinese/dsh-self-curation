import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { writePrivate } from '../src/archive.js'
import { cmd } from './helpers.mjs'
import { makeHost } from './host.mjs'

const script = fileURLToPath(new URL('../scripts/debug.mjs', import.meta.url))
const run = async (dir, ...args) => (await promisify(execFile)(process.execPath, [script, '--dir', dir, ...args], { timeout: 15000 })).stdout.trimEnd()
const done = cmd({ op: 'done' })

test('debug CLI lists, shows full steps and instructions and asks a live model', async t => {
  const h = await makeHost({ script: [done, done, 'automatic answer', 'script answer', 'another answer'], curation: { debug: true } })
  t.after(() => h.dispose())
  h.engine.interviews.headStart = 0
  await h.step()
  const { dataDir, interviews } = h.engine
  const { id } = await h.lastRecord()
  await interviews.scenes.get(id).queue
  await interviews.pending
  const prefix = id.slice(0, 8)
  const record = await h.lastRecord()
  assert.match(await run(dataDir, 'list'), new RegExp(`^${prefix} .*fake .*→.* done .*steps=2 asked=1 open`))
  const show = await run(dataDir, 'show', 'latest')
  assert.match(show, /Step 1 +cached=\d+ new=0 out=500 +\d+\.\d+s/)
  assert.match(show, /Step 2/)
  assert.match(show, /automatic answer/)
  assert.deepEqual(JSON.parse(await run(dataDir, 'show', prefix, '--json')), record)
  assert.equal(await run(dataDir, 'show', prefix, '--instruction'), record.rounds[0].transcript[0].text.trimEnd())
  assert.ok((await run(dataDir, 'show', prefix, '--step', '1')).includes(record.rounds[0].transcript[2].text))
  assert.equal(await run(dataDir, 'ask', prefix, 'first?', '--wait', '10'), 'script answer')
  const result = JSON.parse(await run(dataDir, 'ask', 'latest', 'second?', '--json'))
  assert.equal(result.answer, 'another answer')
  assert.equal(result.id, id)
  assert.equal(result.usage.outputTokens, 500)
  assert.ok(result.durationMs >= 0)
  assert.equal((await h.lastRecord()).interview.at(-1).question, 'second?')
})

test('debug CLI distinguishes disabled, dead and expired and still reads old records offline', async t => {
  const h = await makeHost({ script: [done, done] })
  t.after(() => h.dispose())
  await h.step()
  const { dataDir, records } = h.engine
  const record = await h.lastRecord()
  for (const item of record.rounds[0].transcript) delete item.durationMs
  await records.save(record)
  await h.plugin.dispose()
  assert.doesNotMatch(await run(dataDir, 'show', 'latest'), /out=500 +\d+\.\d+s/)
  assert.match(await run(dataDir, 'list'), /closed/)
  const ask = () => run(dataDir, 'ask', 'latest', 'hello?')
  await assert.rejects(ask(), /Debug mode is off/)
  const box = name => join(dataDir, 'debug', name)
  await mkdir(box('dead'), { recursive: true })
  const ready = (pid, name = 'dead') => writePrivate(join(box(name), 'ready.json'), JSON.stringify({ pid, open: [] }))
  await ready(2147483647)
  await assert.rejects(ask(), /DSH is not running/)
  await mkdir(box('alive'))
  await ready(process.pid, 'alive')
  await assert.rejects(ask(), /no longer open/)
})

test('debug CLI asks the latest curation that is open, and does not wait for a DSH that has left', async t => {
  const h = await makeHost({ script: [done, done, 'auto', () => new Promise(() => {})], curation: { debug: true }, idle: true })
  t.after(() => h.dispose())
  const { engine } = h
  engine.interviews.headStart = 0
  await h.curate()
  const record = await h.lastRecord()
  await engine.interviews.scenes.get(record.id).queue
  await engine.interviews.pending
  const newer = { ...record, id: randomUUID(), startedAt: new Date(Date.parse(record.startedAt) + 1000).toISOString() }
  await engine.records.save(newer)
  assert.match(await run(engine.dataDir, 'list'), new RegExp(`^${newer.id.slice(0, 8)} .* closed\n${record.id.slice(0, 8)} .* open$`))
  const started = Date.now()
  const waiting = assert.rejects(run(engine.dataDir, 'ask', 'latest', 'Anybody there?', '--wait', '12'), /turned off before the answer came/)
  while (h.model.calls.length < 4) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h.model.calls[3].messages.at(-1).content[0].text, 'Anybody there?')
  Object.defineProperty(engine, 'curation', { value: { ...engine.curation, debug: false }, configurable: true })
  h.ctx.emit('loader/volatile-update')
  await waiting
  assert.ok(Date.now() - started < 10_000)
})
