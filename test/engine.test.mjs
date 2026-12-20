/**
 * The room across rounds: marks applied at the end of every round, the
 * continuation note, the fuse, and the archive. Uses the engine's own methods
 * on a fake context; no DSH runtime, no provider calls.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CurationConfig, SelfCurationEngine, WAKE_KIND } from '../index.js'
import { RecordStore } from '../src/records.js'
import { cmd, fakeModel, makeMeter, makeSession } from './helpers.mjs'

async function makeEngine(script, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'self-curation-test-'))
  const session = makeSession({ pairs: 8 })
  const model = fakeModel(script)
  const engine = Object.create(SelfCurationEngine.prototype)
  engine.ctx = {
    llm: model.llm,
    tokenMeter: makeMeter(),
    logger: { info() {}, warn() {} },
  }
  engine.curationRef = CurationConfig({ protectTailTokens: 1000, segmentTokens: 1000, language: 'zh', dataDir: dir, ...overrides })
  engine.pendingSummaries = new WeakMap()
  engine.busySessions = new Set()
  engine.failedAt = new Map()
  engine.progress = new Map()
  engine.listeners = new Set()
  // The inherited region transaction, reduced to the surface replacement it performs.
  engine.compactRegion = async (start, end, agent) => {
    const pending = engine.pendingSummaries.get(agent)
    engine.pendingSummaries.delete(agent)
    agent.session.replace(start, end, pending.summary[0].text)
  }
  const agent = { session }
  const header = session.requestHeader()
  const policy = { window: 1_000_000, reserve: 0, threshold: 7000, target: 5000, room: 993_000, basicThreshold: 800_000 }
  return { engine, agent, header, policy, model, dir, session }
}

test('an unfinished round applies its marks and the next round is told to continue or return done', async () => {
  const script = [
    cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S1', to_segment: 'S2', text: '早期话题' }] }),
    cmd({ op: 'view', segments: ['S3'] }),
    cmd({ op: 'mark', actions: [{ action: 'summarize', segment: 'S1', to_segment: 'S3', text: '前面几轮问答：已经处理完' }] }),
    cmd({ op: 'done' }),
  ]
  const { engine, agent, header, policy, model, dir, session } = await makeEngine(script, { maxSteps: 2 })
  const before = makeMeter().measure(session).totalTokens
  const record = await engine.runRoom(agent, header, policy, { manual: false, incomingTokens: 0, signal: new AbortController().signal })
  assert.equal(record.outcome, 'done')
  assert.equal(record.rounds.length, 2)
  assert.equal(record.rounds[0].end, 'steps')
  assert.equal(record.rounds[0].applied.length, 1, 'round 1 marks are applied although the round did not finish')
  const round2 = model.calls[2].messages.at(-1).content[0].text
  assert.match(round2, /【续 · 第 2 轮】/)
  assert.match(round2, /【续 · 第 2 轮】整理还没有完成/)
  assert.match(round2, /已经应用/)
  assert.ok(record.after < before)
  assert.ok(record.after <= policy.target)
  // the archive of round 1 holds the original text and the replacement points at it
  const replacement = session.deriveEventMessage(session.eventAt(session.surface.nodes[1])).content[0].text
  const path = /原文存档：(\S+)/.exec(replacement)?.[1]
  assert.ok(path !== undefined, replacement)
  assert.match(replacement, /以存档原文为准|先用 read 或 grep 查看存档原文/)
  const archived = await readFile(path, 'utf8')
  assert.match(archived, /问题 1：x/)
  // the record is saved and listed
  const history = await engine.records.history(session.id)
  assert.equal(history.length, 1)
  assert.equal(history[0].outcome, 'done')
  await rm(dir, { recursive: true, force: true })
})

test('a re-curated range archives the original messages, not the earlier summary', async () => {
  const script = [
    cmd({ op: 'mark', actions: [{ action: 'summarize', segment: 'S1', to_segment: 'S2', text: '第一轮的概括' }] }),
    cmd({ op: 'view', segments: ['S1'] }),
    cmd({ op: 'mark', actions: [{ action: 'summarize', segment: 'S1', to_segment: 'S3', text: '更短的概括' }] }),
    cmd({ op: 'done' }),
  ]
  const { engine, agent, header, policy, dir, session } = await makeEngine(script, { maxSteps: 2 })
  await engine.runRoom(agent, header, policy, { manual: false, incomingTokens: 0, signal: new AbortController().signal })
  const replacement = session.deriveEventMessage(session.eventAt(session.surface.nodes[1])).content[0].text
  assert.match(replacement, /seq 1–\d+/, 'the span cites original log seqs')
  assert.match(replacement, /以存档原文为准/)
  const path = /原文存档：(\S+)/.exec(replacement)?.[1]
  const archived = await readFile(path, 'utf8')
  assert.match(archived, /问题 1：x/, 'expanded through the earlier replacement')
  assert.doesNotMatch(archived, /第一轮的概括/)
  await rm(dir, { recursive: true, force: true })
})

test('two rounds without progress trip the fuse', async () => {
  const view = cmd({ op: 'view', segments: ['S1'] })
  const { engine, agent, header, policy, dir } = await makeEngine([view, view, view, view], { maxSteps: 2 })
  const record = await engine.runRoom(agent, header, policy, { manual: false, incomingTokens: 0, signal: new AbortController().signal })
  assert.equal(record.outcome, 'gave-up')
  assert.equal(record.rounds.length, 2)
  await rm(dir, { recursive: true, force: true })
})

test('a manual request has no size requirement', async () => {
  const { engine, agent, header, policy, dir } = await makeEngine([cmd({ op: 'done' })])
  const record = await engine.runRoom(agent, header, policy, { manual: true, incomingTokens: 0, signal: new AbortController().signal })
  assert.equal(record.outcome, 'done')
  assert.equal(record.trigger, 'manual')
  await rm(dir, { recursive: true, force: true })
})

test('per-session settings persist', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'self-curation-test-'))
  const store = new RecordStore(dir)
  await store.updateSession('s1', { paused: true })
  await store.updateSession('s2', { requested: true })
  const reloaded = new RecordStore(dir)
  assert.deepEqual(await reloaded.session('s1'), { paused: true, requested: false })
  assert.deepEqual(await reloaded.session('s2'), { paused: false, requested: true })
  await reloaded.updateSession('s2', { requested: false })
  assert.deepEqual(await new RecordStore(dir).session('s2'), { paused: false, requested: false })
  await rm(dir, { recursive: true, force: true })
})

test('the /curate command queues, pauses and resumes, and the overview reflects it', async () => {
  const { engine, agent, dir, session } = await makeEngine([])
  engine.ctx.get = () => undefined
  const idle = { ...agent, status: 'idle', sent: [], followup(message) { this.sent.push(message) } }
  assert.match((await engine.runCommand({ agent: idle, rawInput: '' })).text, /开始整理/)
  assert.equal(idle.sent.length, 1, 'an idle agent is woken at once')
  assert.deepEqual(await engine.records.session(session.id), { paused: false, requested: true })
  assert.match((await engine.runCommand({ agent: idle, rawInput: ' pause ' })).text, /已暂停/)
  assert.match((await engine.runCommand({ agent: idle, rawInput: 'resume' })).text, /已恢复/)
  assert.equal((await engine.runCommand({ agent: idle, rawInput: 'bogus' })).kind, 'error')
  const overview = await engine.handleRequest({ action: 'overview', sessionId: session.id })
  assert.equal(overview.requested, true)
  assert.equal(overview.paused, false)
  assert.equal(overview.live, false)
  await rm(dir, { recursive: true, force: true })
})

test('archive reads are confined to the archive directory', async () => {
  const script = [cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S1', to_segment: 'S5', text: '旧' }] }), cmd({ op: 'done' })]
  const { engine, agent, header, policy, dir } = await makeEngine(script)
  const record = await engine.runRoom(agent, header, policy, { manual: false, incomingTokens: 0, signal: new AbortController().signal })
  const path = record.rounds[0].applied[0].archive
  const read = await engine.handleRequest({ action: 'archive', path })
  assert.match(read.text, /问题 1：x/)
  await assert.rejects(engine.handleRequest({ action: 'archive', path: '/etc/passwd' }), /not an archive file/)
  await assert.rejects(engine.handleRequest({ action: 'archive', path: join(dir, 'archive', '..', 'sessions.json') }), /not an archive file/)
  await rm(dir, { recursive: true, force: true })
})

test('a failed room request still applies the marks made before it, and the next round continues', async () => {
  const script = [
    cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S1', to_segment: 'S2', text: '早期话题' }] }),
    'network-error',
    cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S1', to_segment: 'S4', text: '前面几轮' }] }),
    cmd({ op: 'done' }),
  ]
  const { engine, agent, header, policy, model, dir } = await makeEngine([])
  let calls = 0
  const inner = fakeModel(script.map(entry => (entry === 'network-error' ? 'unused' : entry)))
  engine.ctx.llm = {
    async* stream(options) {
      calls += 1
      if (script[calls - 1] === 'network-error') throw new Error('socket hang up')
      inner.calls.length = calls - 1
      yield* inner.llm.stream(options)
    },
  }
  const record = await engine.runRoom(agent, header, policy, { manual: false, incomingTokens: 0, signal: new AbortController().signal })
  assert.equal(record.rounds[0].end, 'error')
  assert.equal(record.rounds[0].error, 'socket hang up')
  assert.equal(record.rounds[0].applied.length, 1, 'the mark made before the failure is applied')
  assert.equal(record.outcome, 'done')
  assert.equal(record.rounds.length, 2)
  void model
  await rm(dir, { recursive: true, force: true })
})

/** A live agent double: records follow-ups and reports a status. */
function liveAgent(session, status) {
  return { session, status, sent: [], followup(message) { this.sent.push(message) } }
}

function withLiveAgent(engine, agent) {
  engine.ctx.get = name => (name === 'agents' ? { get: id => (id === agent.session.id ? agent : undefined) } : undefined)
  engine.ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 1_000_000 }, defaultMaxTokens: 0 })
}

test('an idle request wakes the agent; that step runs the room and is rejected, so no message or reply is added', async () => {
  const script = [cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S1', to_segment: 'S2', text: '早期话题' }] }), cmd({ op: 'done' })]
  const { engine, dir, session, model } = await makeEngine(script)
  const agent = liveAgent(session, 'idle')
  withLiveAgent(engine, agent)
  assert.equal(await engine.requestCuration(session.id), 'now')
  assert.equal(agent.sent.length, 1)
  assert.equal(agent.sent[0].source.kind, WAKE_KIND)
  assert.equal(agent.sent[0].role, 'user')
  let nextCalled = false
  const decision = await engine.handlePreStep({ agent, signal: new AbortController().signal, messages: agent.sent }, async () => { nextCalled = true; return { kind: 'enter', messages: agent.sent } })
  assert.deepEqual(decision, { kind: 'reject' })
  assert.equal(nextCalled, false)
  assert.equal(model.calls.length, 2, 'the room ran')
  const history = await engine.records.history(session.id)
  assert.equal(history[0].trigger, 'manual')
  assert.equal(history[0].outcome, 'done')
  assert.deepEqual(await engine.records.session(session.id), { paused: false, requested: false })
  await rm(dir, { recursive: true, force: true })
})

test('a step that also carries a person\'s message is never rejected', async () => {
  const { engine, dir, session } = await makeEngine([cmd({ op: 'done' })])
  const agent = liveAgent(session, 'idle')
  withLiveAgent(engine, agent)
  await engine.requestCuration(session.id)
  const person = { id: 'm-new', role: 'user', content: [{ type: 'text', text: '新问题' }], source: { kind: 'user' } }
  let nextCalled = false
  const decision = await engine.handlePreStep({ agent, signal: new AbortController().signal, messages: [...agent.sent, person] }, async () => { nextCalled = true; return { kind: 'enter', messages: [person] } })
  assert.equal(nextCalled, true)
  assert.equal(decision.kind, 'enter')
  await rm(dir, { recursive: true, force: true })
})

test('a running agent curates at its next step without being woken', async () => {
  const { engine, dir, session } = await makeEngine([])
  const agent = liveAgent(session, 'running')
  withLiveAgent(engine, agent)
  assert.equal(await engine.requestCuration(session.id), 'next-step')
  assert.equal(agent.sent.length, 0)
  assert.equal((await engine.records.session(session.id)).requested, true)
  await rm(dir, { recursive: true, force: true })
})
