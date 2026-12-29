/** Restoring is a log operation: test replay and the next request, not just the record. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { KNOWN_SESSION_EVENT_TYPES } from '@deepseek-ai/dsh-session'
import { assertReleasedV4Relationships, restoreReleasedV4Artifact } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { replaceRanges } from '../src/transaction.js'
import { makeHost } from './host.mjs'
import { ANY, cmd, like } from './helpers.mjs'
import { ARCHIVE, PLAN, RESULT } from '../src/prompts.js'
import { activity, recall } from '../src/history.js'

const route = { provider: 'fake', model: 'fake' }
const image = { type: 'image', attachment: { id: 'test-image', mediaType: 'image/png', name: 'test.png', bytes: 777, width: 16, height: 16 } }
const original = '  第一行\r\n\n末尾有空格。  '
const messages = session => session.surface.nodes.map(seq => session.deriveEventMessage(session.eventAt(seq)))
const size = (h, session = h.session) => h.engine.sizeUp(session, session.requestHeader())
const applied = record => record.rounds.flatMap(round => round.applied)
const request = (h, id, mark, action = 'restore') => h.engine.handleRequest({ action, sessionId: h.session.id, id, mark })
const preview = (h, id, mark) => request(h, id, mark, 'restore-preview')

function validate(session) {
  const events = session.snapshotEvents()
  const artifact = { header: session.header, inheritedEventCount: session.inheritedEventCount, events }
  if (session.header.isSeeded) restoreReleasedV4Artifact(artifact, KNOWN_SESSION_EVENT_TYPES)
  else assertReleasedV4Relationships(artifact, KNOWN_SESSION_EVENT_TYPES)
  for (const event of events) {
    if (event.type === 'compaction/summary') assert.equal(events[event.seq + 1].surfaceOp.op, 'replace')
  }
}

/** Use the real persistence and session services underneath the test host. */
async function host(t, options = {}) {
  const h = await makeHost({ idle: true, turns: 2, meta: { agentPreset: 'standard' }, ...options })
  t.after(async () => { if (!h.closed) await h.dispose() })
  return h
}

/** Make arbitrarily overlapping rounds with the same transaction as a real curation. */
async function curate(h, id, rounds) {
  const { session, engine, ctx } = h
  const record = { version: 3, id, commandId: `curate-${id}`, route, lang: 'zh', startedAt: new Date().toISOString(), sessionId: session.id, rounds: [] }
  engine.openRow(session, record.commandId, '')
  for (const ranges of rounds) {
    const items = ranges.map((seqs, i) => {
      const content = [{ type: 'text', text: `summary-${id}-${i}` }]
      return { ...route, content, summary: content, seqs }
    })
    const results = replaceRanges({ session, meter: ctx.tokenMeter, commandId: record.commandId, items })
    for (const result of results) assert.ok(result.ok, result.error)
    record.rounds.push({ applied: results })
  }
  engine.closeRow(session, record.commandId, { kind: 'success', text: 'done' })
  await engine.records.save(record)
  return applied(record).map(m => m.replacementSeq)
}

function addOriginals(h) {
  const first = h.session.seq
  h.addTurn(3, { result: '  工具原文\n + \t\n' })
  h.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [
    { type: 'text', text: original }, image, { type: 'text', text: '图后还有字。' },
  ] }), { surfaceOp: 'append' })
  return h.session.surface.nodes.filter(seq => seq >= first)
}

for (const action of ['add', 'summarize']) {
  test(`a second curation can ${action} from originals, undo as a whole and restore one passage`, async t => {
    const mark = (...actions) => [cmd({ op: 'mark', actions }), cmd({ op: 'done' })].join('\n')
    const first = mark({ action: 'summarize', segment: 'S1', text: '上次的判断' }, { action: 'drop', segment: 'S2', text: '已完成' })
    const second = {
      action, segment: 'S1', ...(action === 'summarize' ? { to_segment: 'S2' } : {}),
      text: '取回原话：' + '保留接口验收及异常处理约定。'.repeat(12), quotes: [{ find: '早期约定' }],
    }
    const script = [first, cmd({ op: 'view', segments: ['S1'] }), cmd({ op: 'read', seq: 3, lines: '2' }), `${cmd({ op: 'notes', text: '本轮进展' })}\n${mark(second)}`, cmd({ op: 'done' })]
    const h = await host(t, { turns: 0, script, filler: '\n  早期约定 #A-204  \n' + 'x'.repeat(2000), curation: { segmentTokens: 50000, protectTailTokens: 0 } })
    h.addTurn(1, { result: '旧日志'.repeat(4000) })
    for (let i = 2; i <= 4; i++) h.addTurn(i)
    await h.curate()
    assert.equal(applied(await h.lastRecord()).length, 2)
    const before = h.messages()
    assert.doesNotMatch(JSON.stringify(before[1]), /早期约定/)
    await h.curate()
    const record = await h.lastRecord()
    assert.match(record.rounds[0].transcript.filter(r => r.role === 'results').map(r => r.text).join('\n'), like(`${PLAN.larger(`${ANY} → ${ANY}`)} ${PLAN.confirm}`))
    assert.equal(applied(record).length, 1, JSON.stringify(record.rounds[0].transcript.at(-1)))
    const [change] = applied(record)
    assert.equal(change.action, action)
    assert.ok(change.replacementTokens > change.rangeTokens)
    assert.ok(change.text.includes('  早期约定 #A-204  '))
    assert.equal(change.text.includes('上次的判断'), action === 'add')
    assert.match(recall(h.session, { seq: change.replacementSeq }), /早期约定/)
    assert.match(recall(h.session, { seq: 3, lines: '2' }), /早期约定/)
    assert.equal(activity(h.session).points.length, 2)
    assert.equal(activity(h.session).points[1].notes, '本轮进展')
    const { sessionId } = await request(h, record.id)
    const child = h.agents.get(sessionId).session
    assert.deepEqual(messages(child), before)
    assert.equal(activity(child).points.at(-1).notes, '本轮进展', 'the attached checkpoint stands alone after undo')
    validate(child)
    await request(h, record.id, 0)
    const restored = h.messages()[1].content.map(b => b.text).join('')
    assert.match(restored, /\[Notes \| .*\]\n本轮进展/)
    assert.match(restored, /早期约定/)
    assert.match(restored, /旧日志/)
    assert.equal(restored.includes('ORIGINAL-2'), action === 'summarize')
    assert.doesNotMatch(restored, /上次的判断|取回原话/)
    validate(h.session)
  })
}

test('undo every round, preserving the tool pair, image, title, route, later turns and original log across a restart', async t => {
  const h = await host(t, { curation: { thresholdTokens: 3000, retryGrowthTokens: 4321 } })
  const range = addOriginals(h)
  h.session.append('session/title', { title: '一段对话', source: { kind: 'user' }, messageSeqs: [] })
  h.session.append('model/selection', { ...route, reasoningEffort: 'high' })
  const before = h.messages()
  await curate(h, 'a', [[[...h.session.surface.nodes.slice(1, 3)]], [range]])
  const cut = h.session.seq
  h.addTurn(4)
  const expected = before.concat(h.events().slice(cut).filter(e => e.surfaceOp === 'append').map(e => h.session.deriveEventMessage(e)))
  const log = h.events()
  const p = await preview(h, 'a')
  assert.equal(p.possible, true)
  assert.equal(p.tokensNow, size(h).totalTokens)
  assert.equal(p.overThreshold, true)
  assert.equal(p.overCompaction, false)
  assert.equal(p.laterCurations, 0)
  assert.equal(h.agents.size, 1)
  const { sessionId } = await request(h, 'a')
  const child = h.agents.get(sessionId).session
  assert.deepEqual(h.events(), log)
  assert.deepEqual(messages(child), expected)
  assert.equal(child.header.cwd, h.root)
  assert.equal(child.header.agentPreset, 'standard')
  assert.equal(child.header.parentSession, undefined)
  assert.equal(child.header.isSeeded, true)
  assert.equal(child.inheritedEventCount, log.length)
  assert.equal(child.eventAt(log.length).data.inherited, true)
  assert.ok(child.snapshotEvents().every(e => !e.type.startsWith('command/') && !e.type.startsWith('compaction/')))
  assert.equal(child.snapshotEvents().findLast(e => e.type === 'session/title').data.title, '一段对话')
  assert.equal(child.snapshotEvents().findLast(e => e.type === 'model/selection').data.reasoningEffort, 'high')
  const measured = size(h, child)
  assert.equal(p.tokensAfter, measured.totalTokens)
  assert.equal(p.rereadTokens, measured.nodes.filter(n => n.seq >= cut).reduce((sum, n) => sum + n.tokens, 0))
  validate(child)
  assert.equal((await request(h, 'a')).reason, 'done')
  assert.equal(h.agents.size, 2)
  await h.dispose({ keep: true })
  h.closed = true
  const reopened = await host(t, { root: h.root, resume: sessionId })
  assert.deepEqual(reopened.messages(), expected)
  assert.equal(size(reopened).totalTokens, p.tokensAfter)
  const state = await reopened.engine.records.state(sessionId)
  assert.equal(state.automatic, null)
  assert.equal(state.holdUntil, p.tokensAfter + 4321)
  assert.equal((await reopened.engine.records.get(h.session.id, 'a')).undone.sessionId, sessionId)
  reopened.addTurn(5)
  validate(reopened.session)
})

test('undo follows transitive dependencies, including an interior node; independent marks of later commands stay', async t => {
  const h = await host(t, { turns: 8 })
  const seqs = [...h.session.surface.nodes]
  const [a] = await curate(h, 'a', [[seqs.slice(3, 5)]])
  const [b, kept] = await curate(h, 'b', [[[seqs[2], a, seqs[5]], seqs.slice(9, 11)]])
  await curate(h, 'c', [[[b]]])
  const [last] = await curate(h, 'd', [[seqs.slice(11, 13)]])
  assert.equal((await preview(h, 'a', 0)).reason, 'superseded')
  assert.equal((await request(h, 'a', 0)).reason, 'superseded')
  const p = await preview(h, 'a')
  assert.equal(p.laterCurations, 2)
  const { sessionId } = await request(h, 'a')
  const child = h.agents.get(sessionId).session
  assert.deepEqual(child.surface.nodes, [...seqs.slice(0, 9), kept, last, ...seqs.slice(13)])
  assert.deepEqual(child.snapshotEvents().filter(e => e.type === 'command/run').map(e => e.data.commandId), ['curate-b', 'curate-d'])
  assert.equal(p.tokensAfter, size(h, child).totalTokens)
  validate(child)
})

test('one mark restores the oldest words and inline images in order, with labels, in maintenance and outside a turn', async t => {
  const h = await host(t)
  const range = addOriginals(h)
  const [old] = await curate(h, 'old', [[range]])
  await curate(h, 'new', [[[h.session.surface.nodes[1]]], [[old]]])
  h.addTurn(4)
  const start = h.session.seq
  const p = await preview(h, 'new', 1)
  assert.equal(p.tokensNow, size(h).totalTokens)
  assert.equal(h.session.seq, start)
  assert.ok(p.tokensAfter > p.tokensNow)
  const phases = []
  h.ctx.on('session/event', () => phases.push(h.agent.phase))
  assert.deepEqual(await request(h, 'new', 1), { sessionId: h.session.id })
  assert.deepEqual(phases, Array(6).fill('maintenance'))
  const events = h.events().slice(start)
  assert.deepEqual(events.map(e => e.type), ['command/run', 'compaction/start', 'compaction/summary', 'user/message', 'compaction/end', 'command/done'])
  assert.equal(events[0].data.commandId, events[5].data.commandId)
  assert.equal(events[1].data.sourceCommandId, events[0].data.commandId)
  const message = events[3].data
  assert.equal(message.role, 'user')
  const body = message.content.map(b => b.text ?? '[image]').join('')
  assert.ok(body.startsWith(RESULT.restored))
  for (const role of ['user', 'assistant', 'tool']) assert.match(body, new RegExp(`^#\\d+ ${ARCHIVE.roles[role]}(?: |$)`, 'm'))
  for (const s of [ARCHIVE.call, 'ORIGINAL-3', 'read', '{"path":"big.txt"}', '  工具原文\n + \t\n', original]) assert.ok(body.includes(s), s)
  assert.ok(body.indexOf(original) < body.indexOf('[image]') && body.indexOf('[image]') < body.indexOf('图后还有字。'))
  assert.doesNotMatch(body, /summary-|ORIGINAL-1/)
  assert.deepEqual(message.content.filter(b => b.type === 'image'), [image])
  assert.equal(p.tokensAfter, size(h).totalTokens)
  const nodes = size(h).nodes
  assert.equal(p.rereadTokens, nodes.slice(nodes.findIndex(n => n.seq === events[3].seq)).reduce((s, n) => s + n.tokens, 0))
  assert.equal(applied(await h.engine.recordOf(h.session.id, 'new'))[1].restored.seq, events[3].seq)
  assert.equal((await preview(h, 'new', 1)).reason, 'done')
  assert.equal((await request(h, 'new', 1)).reason, 'done')
  validate(h.session)
  // Undoing the first curation removes both its replacement and the in-place restoration depending on it.
  const { sessionId } = await request(h, 'old')
  const child = h.agents.get(sessionId).session
  assert.ok(range.every(seq => child.surface.nodes.includes(seq)))
  validate(child)
})

test('unloaded, busy, missing and mismatched marks are refused before appending or creating anything', async t => {
  const h = await host(t)
  await curate(h, 'a', [[h.session.surface.nodes.slice(1, 3)]])
  const log = h.events()
  const state = () => preview(h, 'a', 0).then(p => p.reason)
  h.agents.clear()
  assert.equal(await state(), 'unloaded')
  h.agents.set(h.session.id, h.agent)
  h.agent.phase = 'running'
  assert.equal(await state(), 'busy')
  assert.equal((await request(h, 'a')).reason, 'busy')
  h.agent.phase = 'idle'
  await h.agent.runMaintenance(async () => assert.equal((await request(h, 'a', 0)).reason, 'busy'))
  assert.equal((await preview(h, 'a', 8)).reason, 'missing')
  const record = await h.engine.recordOf(h.session.id, 'a')
  record.commandId = 'not-this-command'
  await h.engine.records.save(record)
  assert.equal(await state(), 'missing')
  assert.equal((await request(h, 'a')).reason, 'missing')
  assert.deepEqual(h.events(), log)
  assert.equal(h.agents.size, 1)
})

test('GPT pays for the whole new session; warn at DSH’s own threshold, inherit an explicit choice', async t => {
  const h = await host(t)
  h.session.append('turn/start', { turn: 3 })
  h.session.append('request/header', { header: { config: { provider: 'codex-chatgpt', model: 'gpt-6.3-astra' } }, reason: 'change' })
  h.session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
  await h.engine.records.update(h.session.id, { automatic: false })
  const { totalTokens: threshold, dshTokens } = size(h)
  h.engine.policyFor = async () => ({ threshold: threshold - 1, compactsAt: dshTokens })
  await curate(h, 'a', [[h.session.surface.nodes.slice(1, 3)]])
  const p = await preview(h, 'a')
  assert.equal(p.overCompaction, true)
  assert.equal(p.rereadTokens, threshold)
  h.engine.policyFor = async () => ({ threshold, compactsAt: null })
  assert.equal((await preview(h, 'a')).overCompaction, false)
  const { sessionId } = await request(h, 'a')
  assert.equal((await h.engine.records.state(sessionId)).automatic, false)
})

test('count a dependent automatic DSH compaction even without a command row', async t => {
  const h = await host(t)
  const before = h.messages()
  const [a] = await curate(h, 'a', [[h.session.surface.nodes.slice(1, 3)]])
  const content = [{ type: 'text', text: 'DSH' }]
  const [result] = replaceRanges({ session: h.session, meter: h.ctx.tokenMeter, items: [{ ...route, content, summary: content, seqs: [a] }] })
  assert.ok(result.ok, result.error)
  const p = await preview(h, 'a')
  assert.equal(p.laterCurations, 1)
  assert.equal(p.rereadTokens, 0)
  const child = h.agents.get((await request(h, 'a')).sessionId).session
  assert.deepEqual(messages(child), before)
  validate(child)
})

test('no orphan state or success flag if starting the new conversation fails', async t => {
  const h = await host(t)
  await curate(h, 'a', [[h.session.surface.nodes.slice(1, 3)]])
  const log = h.events()
  let id
  h.ctx.sessionData.create = async newId => { id = newId; throw new Error('disk full') }
  await assert.rejects(request(h, 'a'), /disk full/)
  assert.ok(id)
  assert.equal((await h.engine.records.state(id)).holdUntil, null)
  assert.equal((await h.engine.recordOf(h.session.id, 'a')).undone, undefined)
  assert.deepEqual(h.events(), log)
})

test('restored sizes, suffix and cooldown are priced like the context itself, including an in-place restore', async t => {
  const h = await host(t, { curation: { thresholdTokens: 1000, retryGrowthTokens: 123 } })
  const before = h.tokens()
  await curate(h, 'a', [[h.session.surface.nodes.slice(1, 3)]])
  const now = h.tokens()
  h.engine.sizeUp = (session, header) => {
    const { totalTokens, nodes } = h.ctx.tokenMeter.measure(session, header)
    return { totalTokens: totalTokens * 3, dshTokens: totalTokens, nodes: nodes.map(n => ({ seq: n.seq, tokens: n.tokens * 3 })) }
  }
  const p = await preview(h, 'a')
  assert.equal(p.tokensNow, now * 3)
  assert.equal(p.tokensAfter, before * 3)
  const { sessionId } = await request(h, 'a')
  assert.equal((await h.engine.records.state(sessionId)).holdUntil, before * 3 + 123)
  const one = await preview(h, 'a', 0)
  await request(h, 'a', 0)
  assert.equal(one.tokensAfter, h.tokens() * 3)
  const suffix = h.ctx.tokenMeter.measure(h.session).nodes.slice(1).reduce((s, n) => s + n.tokens, 0)
  assert.equal(one.rereadTokens, suffix * 3)
  const state = await h.engine.records.state(h.session.id)
  assert.equal(state.holdUntil, one.tokensAfter + 123)
  assert.equal(state.automatic, null)
})

test('Chinese history is priced within 10% of the actual input even after a much shorter request', async t => {
  const count = text => Array.from(text).reduce((sum, ch) => sum + (ch >= '\u2e80' ? 1 : 0.5), 0)
  const h = await host(t, { turns: 8, count, filler: '这段中文在真实请求里会比四个字符一个词元的估算长得多。'.repeat(80) })
  await curate(h, 'a', [[h.session.surface.nodes.slice(1, 11)]])
  h.addTurn(9)
  const p = await preview(h, 'a')
  const { sessionId } = await request(h, 'a')
  await h.dispose({ keep: true })
  h.closed = true
  const reopened = await host(t, { root: h.root, resume: sessionId, count })
  const real = reopened.realTokens()
  assert.ok(reopened.tokens() < 0.6 * real, 'the uncorrected meter must actually undercount this fixture')
  assert.ok(Math.abs(p.tokensAfter / real - 1) < 0.1, `estimated ${p.tokensAfter}, really ${real}`)
  assert.equal((await reopened.engine.records.state(sessionId)).holdUntil, p.tokensAfter + h.engine.curation.retryGrowthTokens)
})

test('after going on and undoing, both conversations are as large as the preview said, for DSH too', async t => {
  const count = text => Array.from(text).reduce((sum, ch) => sum + (ch >= '\u2e80' ? 0.7 : 0.45), 0)
  const h = await host(t, { turns: 8, count, filler: 'some english words here '.repeat(90) })
  const whole = h.realTokens()
  await curate(h, 'a', [[h.session.surface.nodes.slice(1, 11)]])
  h.addTurn(9)
  const p = await preview(h, 'a')
  assert.ok(p.tokensAfter > whole)
  const { sessionId } = await request(h, 'a')
  const shown = async id => (await h.engine.handleRequest({ action: 'overview', sessionId: id })).tokens
  assert.equal(await shown(sessionId), p.tokensAfter)
  const child = h.agents.get(sessionId).session
  assert.ok(h.ctx.tokenMeter.measure(child).totalTokens > 0.5 * p.tokensAfter, 'DSH does not go by what a much smaller request cost')
  assert.ok(child.snapshotEvents().some(event => event.type === 'assistant/message' && event.data.usage), 'answers from before the curation keep theirs')
  const one = await preview(h, 'a', 0)
  await request(h, 'a', 0)
  assert.ok(Math.abs(await shown(h.session.id) / one.tokensAfter - 1) < 0.01)
})

test('after a switch to a smaller window the preview goes by the new model', async t => {
  const h = await host(t, { turns: 8, filler: 'x'.repeat(8000), windows: { small: 60_000 }, curation: { thresholdTokens: 0 } })
  await curate(h, 'a', [[h.session.surface.nodes.slice(1, 13)]])
  assert.equal((await preview(h, 'a')).overThreshold, false)
  h.agent.model = { current: () => ({ provider: 'fake', model: 'small' }) }
  assert.equal((await preview(h, 'a')).overThreshold, true)
})

test('a model too small to curate for can still undo and restore, with a warning', async t => {
  const h = await host(t, { turns: 8, filler: 'x'.repeat(8000), windows: { tiny: 30_000 }, curation: { thresholdTokens: 0 } })
  await curate(h, 'a', [[h.session.surface.nodes.slice(1, 13)]])
  h.agent.model = { current: () => ({ provider: 'fake', model: 'tiny' }) }
  assert.deepEqual((({ possible, overThreshold }) => [possible, overThreshold])(await preview(h, 'a')), [true, true])
  assert.ok((await request(h, 'a')).sessionId)
})

test('a record that cannot be saved does not make a finished undo or restore fail', async t => {
  const h = await host(t)
  await curate(h, 'a', [[h.session.surface.nodes.slice(1, 3)]])
  h.engine.records.save = async () => { throw new Error('ENOSPC') }
  assert.ok((await request(h, 'a')).sessionId)
  assert.equal((await request(h, 'a', 0)).sessionId, h.session.id)
  assert.equal(h.events('command/done').at(-1).data.kind, 'success')
  assert.equal(h.warnings.filter(text => text.includes('ENOSPC')).length, 2)
})

test('images DSH left out after the curation break the cached prefix from there on', async t => {
  const h = await host(t)
  const [, , picture] = addOriginals(h).slice(-3)
  h.addTurn(4)
  h.addTurn(5)
  const nodes = h.session.surface.nodes
  await curate(h, 'a', [[nodes.slice(-2)]])
  const before = (await preview(h, 'a')).rereadTokens
  h.session.append('image/offload', { targets: [{ seq: picture, imageIndexes: [0] }] })
  const after = (await preview(h, 'a')).rereadTokens
  assert.ok(after > before + 1000, `${before} → ${after}`)
})

test('a failed tool call is still a failed one when its passage comes back', async t => {
  const h = await host(t)
  const first = h.session.seq
  const at = { turn: 3, step: 1 }
  h.session.append('turn/start', { turn: 3 })
  h.session.append('step/start', at)
  h.session.append('assistant/message', { ...at, message: createAssistantMessage({ source: route, content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] }), stream: [] }, { surfaceOp: 'append' })
  h.session.append('tool/call', { ...at, callId: 'c1', name: 'read', arguments: '{}' })
  h.session.append('tool/result', { ...at, message: createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: 'ENOENT' }], isError: true }) }, { surfaceOp: 'append' })
  h.session.append('step/end', at)
  h.session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
  const [seq] = await curate(h, 'a', [[h.session.surface.nodes.filter(node => node >= first)]])
  await request(h, 'a', 0)
  assert.ok(!h.session.surface.nodes.includes(seq))
  const { content } = h.messages().at(-1)
  assert.equal(content.length, 1, 'text that belongs together is one block')
  assert.match(content[0].text, like(`${ARCHIVE.roles.tool} c1${ARCHIVE.failed}\nENOENT`))
})

/** Numbers from a seed, so that a failure can be repeated. */
function random(seed) {
  let state = seed
  return (below) => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) % below
  }
}

/** The surface a log gives when the replacements of one command, and all that build on them, never happened. */
function without(events, commandId) {
  const surface = []
  const gone = new Set()
  for (const event of events) {
    if (event.surfaceOp === 'append') surface.push(event.seq)
    if (event.surfaceOp?.op !== 'replace') continue
    const from = surface.indexOf(event.surfaceOp.startSeq)
    const to = surface.indexOf(event.surfaceOp.endSeq)
    const replaced = event.sourceEventSeqs.filter(seq => events[seq].surfaceOp !== undefined)
    if (event.data.source?.sourceCommandId === commandId || replaced.some(seq => gone.has(seq))) gone.add(event.seq)
    else surface.splice(from, to - from + 1, event.seq)
  }
  return surface
}

test('whatever happened to a conversation, undoing any curation gives the one that never had it', async t => {
  for (let seed = 1; seed <= (Number(process.env.SEEDS) || 40); seed += 1) {
    const pick = random(seed)
    const h = await host(t, { turns: 1, filler: 'x'.repeat(300) })
    const { session } = h
    const say = (content, source = { kind: 'user' }) => session.append('user/message', createUserMessage({ content, source }), { surfaceOp: 'append' })
    const text = value => [{ type: 'text', text: value }]
    /** A run of nodes that may be replaced: not the system prompt, no tool call without its result. */
    const range = (from = 1 + pick(session.surface.nodes.length - 1)) => {
      const nodes = [...session.surface.nodes]
      let to = Math.min(nodes.length, from + 1 + pick(5))
      while (from > 1 && !toolPairingBalancedBefore(session, nodes[from])) from -= 1
      while (to < nodes.length && !toolPairingBalancedAfter(session, nodes[to - 1])) to += 1
      return nodes.slice(from, to)
    }
    const curations = []
    const offloaded = new Set()
    let turn = 1
    const steps = [
      () => h.addTurn(turn += 1),
      () => h.addTurn(turn += 1, { result: `结果 ${turn} ${'r'.repeat(900)}` }),
      () => say([{ type: 'text', text: `看图 ${turn}` }, { ...image, attachment: { ...image.attachment, id: `image-${session.seq}` } }]),
      () => say(text(`注入 ${turn}`), { kind: 'time-context', form: 'snapshot' }),
      () => { // a turn that was stopped before the model answered
        session.append('turn/start', { turn: turn += 1 })
        say(text(`没说完 ${turn}`))
        session.append('turn/end', { turn, reason: { kind: 'aborted' } })
      },
      async () => { // DSH's own compaction
        const content = text(`DSH ${session.seq}`)
        const [result] = replaceRanges({ session, meter: h.ctx.tokenMeter, items: [{ ...route, content, summary: content, seqs: range(1) }] })
        assert.ok(result.ok, result.error)
      },
      () => { // DSH's tool result pruner
        const seq = session.surface.nodes.findLast(node => session.eventAt(node).type === 'tool/result')
        if (seq === undefined) return
        const { data } = session.eventAt(seq)
        session.append('turn/start', { turn: turn += 1 })
        session.append('compaction/prune', { shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq], shadowedTokenCount: h.ctx.tokenMeter.estimateMessage(data.message) })
        session.append('tool/result', { ...data, message: { ...data.message, content: text('（裁剪过）') } }, { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] })
        session.append('turn/end', { turn, reason: { kind: 'completed' } })
      },
      () => { // DSH stops sending an image
        const seq = session.surface.nodes.find(node => !offloaded.has(node) && session.deriveEventMessage(session.eventAt(node))?.content.some(block => block.type === 'image'))
        if (seq === undefined) return
        session.append('image/offload', { targets: [{ seq, imageIndexes: [0] }] })
        offloaded.add(seq)
      },
      async () => {
        const id = `c${curations.length}`
        const rounds = []
        for (let round = 0; round <= pick(3); round += 1) {
          // Later rounds build on what the earlier ones left, as in a real curation.
          rounds.push(null)
        }
        const record = { version: 3, id, commandId: `curate-${id}`, route, lang: 'zh', startedAt: new Date(seed * 1000 + curations.length).toISOString(), sessionId: session.id, rounds: [] }
        h.engine.openRow(session, record.commandId, '')
        for (const _ of rounds) {
          const content = text(`概括 ${id} ${session.seq}`)
          const results = replaceRanges({ session, meter: h.ctx.tokenMeter, commandId: record.commandId, items: [{ ...route, content, summary: content, seqs: range() }] })
          assert.ok(results[0].ok, results[0].error)
          record.rounds.push({ applied: results })
        }
        h.engine.closeRow(session, record.commandId, { outcome: 'done' })
        await h.engine.records.save(record)
        curations.push(id)
      },
      async () => { // put one part back in place
        if (curations.length > 0) await request(h, curations[pick(curations.length)], 0)
      },
    ]
    for (let count = 0; count < 14; count += 1) await steps[count < 3 ? count : pick(steps.length)]()
    if (curations.length === 0) await steps[8]()
    const id = curations[pick(curations.length)]
    const log = h.events()
    const expected = without(log, `curate-${id}`)
    const answer = await request(h, id)
    assert.ok(answer.sessionId, `seed ${seed}: ${answer.reason}`)
    const child = h.agents.get(answer.sessionId).session
    assert.deepEqual([...child.surface.nodes], expected, `seed ${seed}`)
    assert.deepEqual(messages(child), expected.map(seq => session.deriveEventMessage(session.eventAt(seq))), `seed ${seed}`)
    assert.deepEqual(h.events(), log, `seed ${seed}: the original changed`)
    validate(child)
    const said = messages(child)
    await h.dispose({ keep: true })
    h.closed = true
    const reopened = await host(t, { root: h.root, resume: answer.sessionId })
    assert.deepEqual(reopened.messages(), said, `seed ${seed}: reopened`)
    reopened.addTurn(turn + 1)
    validate(reopened.session)
    await reopened.dispose()
    reopened.closed = true
  }
})
