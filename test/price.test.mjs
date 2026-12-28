/** Sizes follow what the model counts, before and after replacement. */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { replaceRanges } from '../src/transaction.js'
import { cmd, lastText } from './helpers.mjs'
import { makeHost } from './host.mjs'

/** About what Claude counts: a token per Chinese character, one for every two others. */
const claude = text => Array.from(text).reduce((total, char) => total + (char >= '\u2e80' ? 1 : 0.5), 0)
const chinese = '这一段讲的是怎样安排房间里的家具，以及为什么窗户要朝南。'.repeat(70)
const mark = (...segments) => cmd({ op: 'mark', actions: segments.map(segment => ({ action: 'drop', segment, text: '早期话题' })) })
const DONE = cmd({ op: 'done' })
const near = (value, expected, share, what) => assert.ok(Math.abs(value / expected - 1) <= share, `${what}: ${value}, really ${expected}`)

/** Run a test against a host and always clean up. */
const on = (options, body) => async () => {
  const host = await makeHost(options)
  try {
    await body(host)
  } finally {
    await host.dispose()
  }
}
const header = host => host.session.requestHeader()

test('a mostly Chinese context is sized as its model counts it, where DSH sees a third of it', on({ count: claude, filler: chinese, curation: { thresholdTokens: 100_000 } }, async (host) => {
  const size = host.engine.sizeUp(host.session, header(host))
  near(size.totalTokens, host.realTokens(), 0.05, 'the context')
  near(size.nodes.reduce((total, node) => total + node.tokens, 0), host.realTokens(), 0.05, 'its parts')
  assert.ok(host.ctx.get('tokenMeter').measure(host.session).nodes.reduce((total, node) => total + node.tokens, 0) < host.realTokens() * 0.4)
}))

test('a curation of it prices a small cut accurately', on({
  count: claude, filler: chinese, turns: 16,
  script: [`${mark('S1', 'S2')}\n${DONE}`],
  curation: { thresholdTokens: 60_000 },
}, async (host) => {
  const before = host.realTokens()
  assert.ok(before > 60_000, String(before))
  await host.step()
  const record = await host.lastRecord()
  assert.equal(record.outcome, 'done')
  near(record.before, before, 0.05, 'before')
  near(record.after, host.realTokens(), 0.05, 'after')
  assert.ok(record.after < record.before && record.after > 50_000)
}))

test('between a replacement and the next request the last ratio still holds, also for another session of the route', on({
  count: claude, filler: chinese, script: [mark('S1', 'S2'), DONE], idle: true, turns: 6,
}, async (host) => {
  await host.curate()
  near(host.engine.sizeUp(host.session, header(host)).totalTokens, host.realTokens(), 0.08, 'after a curation')
}))

test('a request that was sent with other messages is not believed', on({ count: text => claude(text) / 8, filler: chinese }, async (host) => {
  // As when the provider compacts the context itself: the log holds everything, and the request carried a fraction of it.
  assert.deepEqual(host.engine.sizeUp(host.session, header(host)).rates, { latin: 1, wide: 0.75 })
}))

test('a large system prompt stays in the count and does not prevent done', on({
  system: '规则。'.repeat(4000), count: claude, turns: 6,
  script: [`${mark('S1', 'S2', 'S3', 'S4')}\n${DONE}`, `${mark('S5', 'S6', 'S7', 'S8', 'S9', 'S10')}\n${DONE}`],
  curation: { thresholdTokens: 16_000 },
}, async (host) => {
  await host.step()
  const record = await host.lastRecord()
  assert.equal(record.outcome, 'done')
  assert.ok(record.after > record.policy.threshold)
  assert.equal(host.model.calls.length, 1)
  // So close to the threshold, the next one waits for the context to grow.
  assert.equal((await host.engine.records.state('session-real')).holdUntil, record.after + 32_000)
}))

test('with next to nothing to cut, a curation does not start by itself; asked for, it runs without a size requirement', async () => {
  const options = { system: '规则。'.repeat(11000), count: claude, turns: 2, curation: { thresholdTokens: 21_000 }, script: [DONE, DONE] }
  const host = await makeHost(options)
  await host.step()
  assert.equal(host.model.calls.length, 0)
  const [record] = await host.history()
  assert.equal(record.outcome, 'nothing-curatable')
  await host.step()
  assert.equal((await host.history()).length, 1, 'it waits for growth before looking again')
  await host.dispose()
  const asked = await makeHost({ ...options, idle: true })
  assert.match((await asked.curate()).text, /没有需要整理的内容/)
  assert.match(lastText(asked.model.calls[0]), /随时可以返回完成/)
  await asked.dispose()
})

test('cutting what DSH puts back by itself counts as no saving, and the model is told', on({
  idle: true, turns: 2,
  script: [mark('S3', 'S5'), `${cmd({ op: 'mark', actions: [{ action: 'summarize', segment: 'S1', to_segment: 'S6', text: '前几轮' }] })}\n${DONE}`],
}, async (host) => {
  const catalog = version => createUserMessage({ content: [{ type: 'text', text: `技能目录 ${version}：${'s'.repeat(4000)}` }], source: { kind: 'skill-catalog', form: 'catalog', entries: [] } })
  host.session.append('user/message', catalog(1), { surfaceOp: 'append' })
  host.addTurn(3)
  host.session.append('user/message', catalog(2), { surfaceOp: 'append' })
  for (const turn of [4, 5]) host.addTurn(turn)
  await host.curate()
  const [index, tried] = host.model.calls.map(lastText)
  assert.match(index, /S5 .*系统注入×1（其中 1\.0K 清掉后会自动补回，不省空间）/)
  assert.match(index, /S3 .*系统注入×1\n/, 'an outdated one is gone for good')
  assert.match(tried, /1\. 省略 seq 15–15/)
  assert.match(tried, /2\. 失败：这一段有约 1\.0K 是 DSH 自动放进来的内容/)
  const record = await host.lastRecord()
  const [cut] = record.rounds[0].applied
  assert.ok(cut.returningTokens > 1000)
  // The size it ends at counts the catalog that DSH is about to add again.
  const { totalTokens } = host.engine.sizeUp(host.session, header(host))
  assert.equal(record.after, totalTokens + cut.returningTokens)
}))

test('English and Chinese have their own prices, so a change of language does not mislead', async () => {
  const english = 'The furniture in this room stands where the light comes in. '
  for (const [filler, result] of [[english.repeat(40), chinese.repeat(20)], [chinese, english.repeat(2000)]]) {
    // DSH's own prompt and tools are English, and long.
    const host = await makeHost({ count: claude, filler, system: english.repeat(1000), turns: 4 })
    host.addTurn(5, { result, finish: false })
    near(host.engine.sizeUp(host.session, header(host)).totalTokens, host.realTokens(), 0.2, `after ${filler.slice(0, 11)}`)
    await host.dispose()
  }
})

test('a model that counts six times as much as DSH is still believed', on({
  filler: '🧬'.repeat(2000), count: text => Math.ceil(Array.from(text).reduce((total, char) => total + (char.length === 2 ? 3 : 0.5), 0)), curation: { thresholdTokens: 70_000 },
}, async (host) => {
  const { size, due } = await host.engine.conditions(host.agent, [])
  near(size.totalTokens, host.realTokens(), 0.05, 'the context')
  assert.equal(due, true)
}))

test('text that costs less than DSH thinks is not curated again and again', async () => {
  for (const [thresholdTokens, curations] of [[170_000, 0], [100_000, 1]]) {
    const host = await makeHost({ turns: 8, filler: 'abcdefgh'.repeat(6000), count: text => Math.ceil(text.length / 6), curation: { thresholdTokens }, script: [DONE], repeat: true })
    near(host.engine.sizeUp(host.session, header(host)).totalTokens, host.realTokens(), 0.05, 'the context')
    for (let step = 0; step < 3; step += 1) await host.step()
    assert.equal((await host.history()).length, curations)
    await host.dispose()
  }
})

test('after a curation of the middle, the next step does not see the old size again', on({
  idle: true, turns: 10, filler: '中'.repeat(6000), count: claude, curation: { thresholdTokens: 90_000, segmentTokens: 24_000 },
  script: [`${cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S2', to_segment: 'S8', text: '早期' }] })}\n${DONE}`, DONE], repeat: true,
}, async (host) => {
  await host.curate()
  const { outcome, after } = await host.lastRecord()
  assert.equal(outcome, 'done')
  near(after, host.realTokens(), 0.05, 'after')
  const calls = host.model.calls.length
  await host.step([createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } })])
  assert.equal(host.model.calls.length, calls)
}))

test('a message costs what its request said, however far that is from its length', on({
  turns: 8, filler: 'x'.repeat(10_000), count: text => Math.ceil(text.length / (text.startsWith(' '.repeat(1000)) ? 100 : 2)), curation: { thresholdTokens: 90_000, segmentTokens: 24_000 },
}, async (host) => {
  host.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: `${' '.repeat(240_000)}done` }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  host.addTurn(9)
  const size = host.engine.sizeUp(host.session, header(host))
  near(size.totalTokens, host.realTokens(), 0.05, 'the context')
  // It cannot cost more than what was added with it.
  assert.ok(Math.max(...size.nodes.map(node => node.tokens)) < 13_000)
  // The next request after a curation spans everything, but does not spread the cost anew.
  const blanks = size.nodes.reduce((most, node) => (node.tokens > most.tokens ? node : most))
  const [first] = replaceRanges({ session: host.session, meter: host.ctx.get('tokenMeter'), items: [{ seqs: [host.session.surface.nodes[1]], content: [{ type: 'text', text: 'summary' }], summary: [{ type: 'text', text: 'summary' }], provider: 'fake', model: 'fake' }] })
  assert.ok(first.ok)
  host.addTurn(10)
  const later = host.engine.sizeUp(host.session, header(host))
  near(later.totalTokens, host.realTokens(), 0.05, 'the context later')
  near(later.nodes.find(node => node.seq === blanks.seq).tokens, blanks.tokens, 0.1, 'the blanks')
}))

test('what requests with other tools cost does not count for the tools declared now', on({ turns: 2, filler: 'x'.repeat(20_000), count: text => Math.ceil(text.length / 4), idle: true }, async (host) => {
  const { session } = host
  const small = header(host)
  const large = { ...small, tools: [{ name: 'read', description: 'read a file'.repeat(25_000), parameters: { type: 'object' } }] }
  const at = { turn: 3, step: 1 }
  session.append('turn/start', { turn: 3 })
  session.append('step/start', at)
  session.append('request/header', { header: large, reason: 'change' })
  const inputTokens = host.realTokens() + Math.ceil((JSON.stringify(large.tools).length - JSON.stringify(small.tools).length) / 4)
  session.append('assistant/message', { ...at, message: createAssistantMessage({ source: small.config, content: [{ type: 'text', text: 'result' }] }), usage: { inputTokens, outputTokens: 2 }, stream: [] }, { surfaceOp: 'append' })
  near(host.engine.sizeUp(session, header(host)).totalTokens, inputTokens, 0.05, 'with the large set')
  session.append('request/header', { header: small, reason: 'change' })
  near(host.engine.sizeUp(session, header(host)).totalTokens, host.realTokens(), 0.05, 'with the small set again')
}))

test('many short messages add up to the whole', on({ turns: 400, idle: true, filler: '', count: text => (text.startsWith('问题') ? 8 : 9) }, async (host) => {
  const { totalTokens, nodes } = host.engine.sizeUp(host.session, header(host))
  const sum = nodes.reduce((total, node) => total + node.tokens, 0)
  assert.ok(sum <= totalTokens && sum > totalTokens - 100, `${sum} of ${totalTokens}`)
}))

test('a restart right after a curation does not forget what things cost', async () => {
  const options = { filler: 'x'.repeat(5000), count: text => Math.ceil(text.length / 2), curation: { thresholdTokens: 40_000, segmentTokens: 20_000 } }
  const host = await makeHost({ ...options, turns: 10, idle: true, script: [`${mark('S1', 'S2')}\n${DONE}`] })
  await host.curate()
  near(host.engine.sizeUp(host.session, header(host)).totalTokens, host.realTokens(), 0.05, 'before the restart')
  await host.dispose({ keep: true })
  const again = await makeHost({ ...options, root: host.root, resume: 'session-real' })
  near(again.engine.sizeUp(again.session, header(again)).totalTokens, again.realTokens(), 0.05, 'after it')
  await again.dispose()
})

test('looking at the size does not change it', on({ turns: 8, filler: 'x'.repeat(10_000), idle: true, script: [`${mark('S1')}\n${DONE}`], count: text => Math.ceil(text.replace(/ {100}/g, 'xx').length / 2) }, async (host) => {
  await host.curate()
  host.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: `${' '.repeat(240_000)}done` }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  host.addTurn(10)
  const first = host.engine.sizeUp(host.session, header(host))
  near(first.totalTokens, host.realTokens(), 0.05, 'the context')
  for (let look = 0; look < 5; look += 1) assert.deepEqual(host.engine.sizeUp(host.session, header(host)).nodes, first.nodes)
  assert.deepEqual(first.again().nodes, first.nodes)
}))
