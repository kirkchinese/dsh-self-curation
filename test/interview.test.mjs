import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { writePrivate } from '../src/archive.js'
import { stamp } from '../src/history.js'
import { Interviews } from '../src/interview.js'
import { LOCAL } from '../src/local.js'
import { DEBUG } from '../src/prompts.js'
import { requestSchema } from '../src/remote.js'
import { cmd, lastText } from './helpers.mjs'
import { makeHost } from './host.mjs'

const sessionId = 'session-real'
const done = cmd({ op: 'done' })
const finish = cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S1', text: 'obsolete' }] }) + '\n' + done
const ask = (id, question) => ({ action: 'ask', sessionId, id, ...(question === undefined ? {} : { question }) })
const json = async path => JSON.parse(await readFile(path, 'utf8'))
async function until(check) {
  for (let i = 0; i < 500; i++) {
    if (await check()) return
    await delay(10)
  }
  assert.fail('condition never became true')
}
async function host(t, script, options = {}) {
  const h = await makeHost({ script, curation: { debug: true }, ...options })
  t.after(() => h.dispose())
  const box = h.engine.interviews
  const file = name => join(box.dir, name + '.json')
  const wait = () => until(() => ![...box.scenes.values()].some(s => s.asking))
  /** The usual questions about the latest curation, as somebody else would put them. */
  const usual = async () => box.ask((await h.lastRecord()).id, undefined, 'person')
  /** The same, without waiting for the answer. */
  const put = async () => {
    const { length } = h.model.calls
    void usual()
    await until(() => h.model.calls.length > length)
  }
  return { ...h, box, file, wait, usual, put }
}

test('debug is off by default and live changes start and stop the mailbox', async t => {
  const h = await host(t, [finish, done, done], { curation: {}, idle: true })
  const { engine, box, file } = h
  await h.curate()
  assert.equal(h.model.calls.length, 1)
  assert.equal(box.scenes.size, 0)
  assert.equal(existsSync(join(engine.dataDir, 'debug')), false)
  assert.equal((await h.lastRecord()).since, undefined)
  const configure = async debug => {
    Object.defineProperty(engine, 'curation', { value: { ...engine.curation, debug }, configurable: true })
    h.ctx.emit('loader/volatile-update')
    await box.pending
  }
  await configure(true)
  assert.deepEqual(await json(file('ready')), { pid: process.pid, open: [] })
  assert.equal((await stat(box.dir)).mode & 0o777, 0o700)
  await h.curate()
  const { id } = await h.lastRecord()
  assert.equal(box.scenes.size, 1)
  assert.equal(h.model.calls.length, 3, 'nothing is sent before somebody asks')
  await configure(false)
  assert.equal(box.scenes.size, 0)
  assert.equal(existsSync(join(engine.dataDir, 'debug')), false, 'nothing is left of the mailbox')
  await assert.rejects(engine.handleRequest(ask(id, 'why')), { message: LOCAL.zh.debugOff })
})

test('the usual questions continue the exact room, and nothing is asked before somebody does', async t => {
  const gate = Promise.withResolvers()
  const h = await host(t, [finish, () => gate.promise, 'second', 'third'])
  const { engine, model, session } = h
  const header = session.requestHeader()
  session.append('request/header', { header: { ...header, config: { ...header.config, reasoningEffort: 'high' } }, reason: 'initial' })
  const returned = await Promise.race([h.step(), delay(3000, null, { ref: false })])
  assert.equal(returned?.kind, 'enter')
  const { id, rounds, interview } = await h.lastRecord()
  await delay(50)
  assert.equal(model.calls.length, 1)
  assert.equal(interview, undefined)
  assert.deepEqual(await engine.handleRequest(requestSchema.parse(ask(id))), { accepted: true })
  await until(() => model.calls.length === 2)
  const [room, auto] = model.calls
  const { messages, signal, ...options } = room
  assert.equal(options.reasoningEffort, 'high')
  assert.deepEqual(auto, { ...options, messages: auto.messages, signal: auto.signal })
  assert.notEqual(auto.signal, signal)
  assert.deepEqual(auto.messages.slice(0, -3), messages)
  assert.deepEqual(auto.messages.slice(-3).map(m => m.content[0].text), [finish, rounds[0].transcript.at(-1).text, DEBUG.opening(DEBUG.questions())])
  assert.ok(rounds[0].transcript[1].durationMs >= 0)
  for (const item of [(await engine.overview()).recent[0], (await engine.overview(sessionId)).history[0], (await engine.handleRequest({ action: 'history' })).records[0], (await engine.handleRequest({ action: 'timeline', offset: 0, sessionId })).history[0]]) {
    assert.ok(item.open && item.asking && item.asked === 0)
  }
  for (const question of ['  ', 'a'.repeat(4001)]) assert.equal(requestSchema.safeParse(ask(id, question)).success, false)
  for (const question of [' why ', 'what else']) assert.deepEqual(await engine.handleRequest(requestSchema.parse(ask(id, question))), { accepted: true })
  assert.equal(model.calls.length, 2)
  gate.resolve('first')
  await h.wait()
  assert.deepEqual(model.calls[3].messages.slice(-4).map(m => m.content[0].text), ['first', 'why', 'second', 'what else'])
  const record = await h.lastRecord()
  assert.deepEqual(record.interview.map(({ by, usual }) => [by, usual]), [['person', true], ['person', undefined], ['person', undefined]])
  assert.equal(record.interview[2].answer, 'third')
  assert.equal((await h.history())[0].asked, 3)
})

test('tool calls get errors and one retry, unsuccessful exchanges roll back', async t => {
  const tool = { tool: 'read' }
  const h = await host(t, [finish, tool, 'words', tool, tool, new Error('network'), 'again'])
  await h.step()
  await h.usual()
  const { id, interview } = await h.lastRecord()
  const calls = h.model.calls
  assert.equal(calls.length, 3)
  assert.equal(lastText(calls[2]), DEBUG.noTools)
  assert.equal(calls[2].messages.at(-1).isError, true)
  assert.equal(interview[0].usage.outputTokens, 1000)
  assert.equal(interview[0].answer, 'words')
  for (const q of ['failed', 'also failed', 'next']) await h.box.ask(id, q, 'person')
  const entries = (await h.lastRecord()).interview
  assert.equal(entries[1].error, LOCAL.en.noAnswer)
  assert.equal(entries[2].error, 'network')
  assert.equal(entries[3].answer, 'again')
  assert.deepEqual(calls[6].messages.slice(0, -1), calls[3].messages.slice(0, -1))
  assert.equal(lastText(calls[6]), 'next')
})

test('only the final round continues and a failed opening is retried on the next question', async t => {
  const h = await host(t, [done, done, new Error('offline'), 'recovered'], { curation: { debug: true, maxSteps: 1 } })
  await h.step()
  await h.usual()
  const { id, rounds, interview } = await h.lastRecord()
  assert.equal(rounds.length, 2)
  assert.equal(interview[0].error, 'offline')
  await h.box.ask(id, 'try again', 'person')
  const [, last, automatic, retry] = h.model.calls
  assert.deepEqual(automatic.messages.slice(0, -3), last.messages)
  assert.deepEqual(retry.messages.slice(0, -1), automatic.messages.slice(0, -1))
  assert.equal(lastText(retry), DEBUG.opening('try again'))
})

test('a second room can answer while the first one waits', async t => {
  const gate = Promise.withResolvers()
  const h = await host(t, [finish, () => gate.promise, done, done, 'second room'], { idle: true })
  await h.curate()
  await h.put()
  await h.curate()
  await h.usual()
  assert.equal((await h.lastRecord()).interview[0].answer, 'second room')
  assert.equal((await h.history())[1].asked, 0)
  gate.resolve('first room')
  await h.wait()
  assert.equal((await h.history())[1].asked, 1)
})

test('only five rooms remain open and a restart loses all scenes', async t => {
  const h = await makeHost({ idle: true, script: Array.from({ length: 6 }, () => [done, done]).flat(), curation: { debug: true } })
  const ids = []
  try {
    for (let n = 0; n < 6; n++) {
      await h.curate()
      const { id } = await h.lastRecord()
      ids.push(id)
    }
    assert.deepEqual([...h.engine.interviews.scenes.keys()], ids.slice(1))
    await assert.rejects(h.engine.handleRequest(ask(ids[0], 'old')), { message: LOCAL.zh.expired })
  } finally { await h.dispose({ keep: true }) }
  const next = await host(t, [], { root: h.root, resume: sessionId })
  await assert.rejects(next.engine.handleRequest(ask(ids.at(-1), 'recent')), { message: LOCAL.zh.expired })
})

test('since counts direct calls between curations, clear removes interviews and paths', async t => {
  const h = await host(t, [finish, 'fine', () => { h.agent.abort.abort(new Error('changed my mind')); throw new Error('aborted') }, done, done, 'ok'], { idle: true })
  const call = (name, args, type = 'tool/call') => h.session.append(type, { turn: 8, step: 1, name, callId: String(h.session.seq), arguments: JSON.stringify(args) })
  call('read', { path: 'a' })
  call('Read', { file_path: 'b' })
  await h.curate()
  await h.usual()
  const time = h.events('command/done').at(-1).time
  h.addTurn(9)
  assert.equal((await h.curate()).kind, 'error', 'a curation that changed nothing is not the last one')
  h.addTurn(10)
  call('recall_context', {})
  call('recall_context', {}, 'tool/ptc-dispatch')
  for (const path of ['b', 'new', 'a', 'b', 'new']) call('read_file', { path })
  await h.curate()
  await h.usual()
  const { id, since, interview } = await h.lastRecord()
  assert.deepEqual(since, { at: new Date(time).toISOString(), steps: 2, recalls: 1, again: ['b', 'a'] })
  assert.equal(interview[0].question, DEBUG.questions({ ...since, at: stamp(time) }))
  await h.engine.handleRequest({ action: 'storage-clear', sessionId })
  const record = await h.lastRecord()
  assert.equal(record.interview, undefined)
  assert.equal(record.since.again, undefined)
  assert.equal(h.box.scenes.has(id), false)
})

test('a restore during an interview survives the answer', async t => {
  const gate = Promise.withResolvers()
  const h = await host(t, [finish, () => gate.promise], { idle: true })
  await h.curate()
  const { id } = await h.lastRecord()
  await h.put()
  await h.engine.handleRequest({ action: 'restore', sessionId, id, mark: 0 })
  gate.resolve('late')
  await h.wait()
  const record = await h.lastRecord()
  assert.ok(record.rounds[0].applied[0].restored)
  assert.equal(record.interview[0].answer, 'late')
})

test('unloading aborts a pending interview without any late writes', async t => {
  const gate = Promise.withResolvers()
  const h = await host(t, [finish, () => gate.promise])
  await h.step()
  const record = await h.lastRecord()
  const { dir } = h.box
  const work = h.usual()
  await until(() => h.model.calls.length === 2)
  await h.plugin.dispose()
  assert.equal(h.model.calls[1].signal.aborted, true)
  gate.resolve('too late')
  await work
  assert.deepEqual(await h.lastRecord(), record)
  assert.equal(existsSync(dir), false)
})

test('mailbox claims complete questions, reports bad files and removes stale replies', async t => {
  const h = await host(t, [finish, 'usual', 'script'])
  await h.step()
  const { file } = h
  await h.box.pending
  const { id, startedAt } = await h.lastRecord()
  assert.deepEqual((await json(file('ready'))).open, [{ id, sessionId, startedAt, model: 'fake' }])
  await writePrivate(file('answer-old'), '{}')
  await utimes(file('answer-old'), 1, 1)
  await writePrivate(file('ask-usual'), JSON.stringify({ id }))
  await until(() => existsSync(file('answer-usual')))
  assert.equal((await json(file('answer-usual'))).question, DEBUG.questions())
  await writePrivate(file('ask-one'), JSON.stringify({ id, question: 'why?' }))
  await mkdir(file('ask-dir'))
  await writePrivate(file('ask-bad'), '{')
  await writePrivate(file('ask-gone'), JSON.stringify({ id: 'unknown', question: 'why?' }))
  await until(() => ['one', 'bad', 'gone'].every(k => existsSync(file('answer-' + k))))
  assert.equal(existsSync(file('answer-old')), false)
  assert.equal(existsSync(file('ask-one')), false)
  assert.ok((await json(file('answer-bad'))).error)
  assert.equal((await json(file('answer-gone'))).error, LOCAL.en.expired)
  assert.equal((await stat(file('answer-one'))).mode & 0o777, 0o600)
  assert.equal((await json(file('answer-one'))).answer, 'script')
  assert.equal((await h.lastRecord()).interview.at(-1).by, 'script')
  await h.engine.handleRequest({ action: 'storage-clear' })
  await h.box.pending
  assert.deepEqual(await readdir(h.box.dir), ['ready.json'], 'an answer nobody has collected quotes the conversation, too')
})

test('a curation that was stopped can be asked as well', async t => {
  const h = await host(t, [() => { h.engine.stopCuration(sessionId); return delay(20, done) }, 'fine'], { idle: true })
  await h.curate()
  const { outcome } = await h.lastRecord()
  assert.equal(outcome, 'stopped')
  assert.equal((await h.usual()).answer, 'fine')
})

test('a curation that never took a step cannot be asked', async t => {
  const h = await host(t, [], { idle: true, curation: { debug: true, testRoomTokens: 3000 } })
  await h.curate()
  const { outcome, rounds } = await h.lastRecord()
  assert.deepEqual([outcome, rounds.map(({ steps }) => steps)], ['no-room', [0]])
  assert.equal(h.box.scenes.size, 0)
  assert.equal(h.model.calls.length, 0)
})

test('a question keeps to the space that the curation left', async t => {
  const h = await host(t, [finish, 'short'], { idle: true, curation: { debug: true, testRoomTokens: 20000 } })
  await h.curate()
  await h.usual()
  const { maxTokens } = h.model.calls[1]
  assert.ok(maxTokens >= 1024 && maxTokens < 20000 && maxTokens < h.engine.curation.maxOutputTokens, `${maxTokens}`)
})

test('a full archive takes the answer and gives up nothing for it', async t => {
  const h = await host(t, [finish, 'usual', 'person'], { idle: true })
  await h.curate()
  await h.usual()
  const { id, rounds } = await h.lastRecord()
  h.engine.storage.invalidate()
  const { bytes } = await h.engine.storage.summary()
  Object.defineProperty(h.engine, 'curation', { value: { ...h.engine.curation, archiveLimitMB: (bytes + 10) / 1024 ** 2 }, configurable: true })
  assert.equal((await h.engine.overview()).storage.limitBytes < bytes + 100, true)
  await h.box.ask(id, 'why', 'person')
  const record = await h.lastRecord()
  assert.deepEqual(record.rounds, rounds)
  assert.equal(record.interview[1].answer, 'person')
})

test('an answer that cannot be saved is reported, and the one before the oldest gives way to a sixth', async t => {
  const gate = Promise.withResolvers()
  const h = await host(t, [finish, () => gate.promise, ...Array.from({ length: 5 }, () => [done, done]).flat()], { idle: true })
  const ids = []
  for (let n = 0; n < 6; n++) {
    await h.curate()
    ids.push((await h.lastRecord()).id)
    if (n === 0) await h.put()
  }
  assert.deepEqual([...h.box.scenes.keys()], [ids[0], ...ids.slice(2)], 'one that is being asked stays')
  const { save } = h.engine.records
  h.engine.records.save = async () => { throw new Error('disk full') }
  gate.resolve('late')
  await h.wait()
  h.engine.records.save = save
  assert.match(h.warnings.join('\n'), /could not save an answer: disk full/)
})

test('a mailbox that was tidied away comes back, and what is wrong with it is said once', async t => {
  const h = await host(t, [finish], { idle: true })
  await h.curate()
  await h.box.pending
  await rm(h.box.dir, { recursive: true })
  await h.box.poll()
  await h.box.pending
  assert.ok(existsSync(h.file('ready')))
  assert.equal((await json(h.file('ready'))).open.length, 1)
  assert.deepEqual(h.warnings, [])
  for (let n = 0; n < 3; n++) h.box.enqueue(() => { throw new Error('odd') })
  await h.box.pending
  assert.equal(h.warnings.length, 1)
})

test('two processes with one data directory keep out of each other\'s way, and a dead one is cleared away', async t => {
  const h = await host(t, [finish, 'answer'], { idle: true })
  await h.curate()
  const { id } = await h.lastRecord()
  const root = join(h.engine.dataDir, 'debug')
  const dead = join(root, '2147483647-0123abcd')
  await mkdir(dead)
  await writeFile(join(dead, 'answer-x.json'), 'text')
  const lifetime = new AbortController()
  const other = new Interviews({ ctx: h.engine.ctx, curation: { debug: true }, dataDir: h.engine.dataDir, lifetime, emitChange() {} })
  await other.pending
  assert.equal(existsSync(dead), false)
  assert.equal((await readdir(root)).length, 2)
  await writePrivate(h.file('ask-one'), JSON.stringify({ id, question: 'q' }))
  await other.poll()
  await until(() => existsSync(h.file('answer-one')))
  assert.equal((await json(h.file('answer-one'))).answer, 'answer')
  lifetime.abort()
  await other.configure()
  assert.equal((await json(h.file('ready'))).open.length, 1)
  assert.equal((await readdir(root)).length, 1)
})
