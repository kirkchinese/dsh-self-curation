/** What a replacement writes into DSH's real session log, and when it refuses to. */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionBusyError, openBrackets, replaceRanges } from '../src/transaction.js'
import { makeHost } from './host.mjs'

const text = value => [{ type: 'text', text: value }]
const by = { provider: 'fake', model: 'fake' }
const item = (seqs, value) => ({ seqs, content: text(value), summary: text(value), ...by })
const seqsOf = host => host.session.surface.nodes.map(Number)
const replace = (host, items, more = {}) => replaceRanges({ session: host.session, meter: host.ctx.get('tokenMeter'), items, ...more })
const on = (options, body) => async () => {
  const host = await makeHost(options)
  try {
    await body(host)
  } finally {
    await host.dispose()
  }
}

test('unmarked messages keep their text, role and order; each range becomes one message', on({}, async (host) => {
  const before = host.messages()
  const nodes = seqsOf(host)
  const outcomes = replace(host, [item(nodes.slice(1, 5), '甲'), item(nodes.slice(7, 9), '乙')], { usage: { inputTokens: 10, outputTokens: 5 } })
  assert.ok(outcomes.every(outcome => outcome.ok))
  const after = host.messages()
  assert.deepEqual([after[0], ...after.slice(2, 4), ...after.slice(5)], [before[0], ...before.slice(5, 7), ...before.slice(9)])
  assert.deepEqual([after[1].content[0].text, after[4].content[0].text], ['甲', '乙'])
  assert.deepEqual(host.events('compaction/summary').map(event => event.data.usage), [{ inputTokens: 10, outputTokens: 5 }, undefined], 'usage is counted once')
}))

test('each bracket prices exactly the range it replaces, so DSH\'s running total agrees with a full count', on({}, async (host) => {
  const nodes = seqsOf(host)
  replace(host, [item(nodes.slice(1, 5), '甲'), item(nodes.slice(7, 9), '乙')])
  const [first] = host.events('compaction/summary')
  assert.deepEqual(first.data.shadowedSeqs, nodes.slice(1, 5))
  assert.deepEqual(host.events().filter(event => event.type.startsWith('compaction/') || event.surfaceOp?.op === 'replace').map(event => event.type), [
    'compaction/start', 'compaction/summary', 'user/message', 'compaction/end',
    'compaction/start', 'compaction/summary', 'user/message', 'compaction/end',
  ])
  const { nodes: priced } = host.ctx.get('tokenMeter').measure(host.session)
  assert.equal(priced.length, seqsOf(host).length)
}))

test('a range that changed or holds the system prompt is refused, and the others still go through', on({}, async (host) => {
  const nodes = seqsOf(host)
  const events = Number(host.session.seq)
  const outcomes = replace(host, [
    item([nodes[1], nodes[3]], '跳过了一个'),
    item(nodes.slice(0, 2), '系统提示'),
    item([99999], '不存在'),
    item([], '空'),
    item(nodes.slice(9, 11), '可以'),
  ])
  assert.deepEqual(outcomes.map(outcome => outcome.ok), [false, false, false, false, true])
  assert.match(outcomes[0].error, /has changed/)
  assert.match(outcomes[1].error, /system prompt/)
  assert.equal(Number(host.session.seq), events + 4, 'a refused range leaves nothing in the log')
  assert.ok(replace(host, [item(seqsOf(host).slice(5, 7), 'z'.repeat(9000))])[0].ok, 'an original may be put back')
}))

test('a tool call is never separated from its result', on({ turns: 2 }, async (host) => {
  host.session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
  host.addTurn(4, { result: 'r'.repeat(4000) })
  const nodes = seqsOf(host)
  assert.match(replace(host, [item(nodes.slice(-1), '只有结果')])[0].error, /split a tool call/)
  assert.ok(replace(host, [item(nodes.slice(-2), '一起')])[0].ok)
}))

test('nothing is written while another compaction holds the session; one left by a dead process does not count', async () => {
  const first = await makeHost({ idle: true })
  first.session.append('compaction/start', { compactionId: 'other', turn: null })
  assert.throws(() => replace(first, [item(seqsOf(first).slice(1, 3), '甲')]), SessionBusyError)
  await first.dispose({ keep: true })
  const second = await makeHost({ root: first.root, resume: 'session-real', idle: true })
  try {
    assert.deepEqual(openBrackets(second.session), { turn: null, compacting: false })
    assert.ok(replace(second, [item(seqsOf(second).slice(1, 3), '甲')])[0].ok)
  } finally {
    await second.dispose()
  }
})

test('the session opens again from disk exactly as it was', async () => {
  const first = await makeHost({})
  const nodes = seqsOf(first)
  replace(first, [item(nodes.slice(1, 5), '甲'), item(nodes.slice(7, 9), '乙')], { commandId: 'curate-1' })
  const messages = first.messages()
  first.session.append('turn/end', { turn: 9, reason: { kind: 'completed' } })
  await first.dispose({ keep: true })
  const second = await makeHost({ root: first.root, resume: 'session-real', idle: true })
  try {
    assert.deepEqual(second.messages(), messages)
  } finally {
    await second.dispose()
  }
})

test('a log cut off anywhere inside the replacements still opens, with every range whole or untouched', async () => {
  const first = await makeHost({ idle: true })
  const nodes = seqsOf(first)
  const start = Number(first.session.seq)
  replace(first, [item(nodes.slice(1, 5), '甲'), item(nodes.slice(7, 9), '乙')])
  const events = first.events()
  const all = first.messages().length
  const data = first.ctx.get('sessionData')
  const store = first.ctx.get('sessions')
  const sizes = []
  for (let cut = start; cut <= events.length; cut += 1) {
    const copy = store.prepare(await data.create(SessionId(`cut-${cut}`), {}, { seed: events.slice(0, cut) }), { mode: 'restore' })
    sizes.push(copy.surface.nodes.length)
  }
  await first.dispose()
  assert.deepEqual([...new Set(sizes)], [17, 14, 13])
  assert.equal(all, 13)
})
