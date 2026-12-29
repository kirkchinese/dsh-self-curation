/** Sizes follow what the model counts, before and after replacement. */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { replaceRanges } from '../src/transaction.js'
import { Prices } from '../src/price.js'
import { ANY, cmd, lastText, like } from './helpers.mjs'
import { INDEX, INSTRUCTION, PLAN, ROOM } from '../src/prompts.js'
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
  const { latin, wide } = host.engine.sizeUp(host.session, header(host)).rates
  assert.deepEqual({ latin, wide }, { latin: 1, wide: 0.75 })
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
  assert.match(lastText(asked.model.calls[0]), like(INSTRUCTION.done))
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
  assert.match(index, like(`S5 ${ANY}${INDEX.injected}×1${INDEX.returns('1k')}`))
  assert.match(index, like(`S3 ${ANY}${INDEX.injected}×1\n`), 'an outdated one is gone for good')
  assert.match(tried, like(`1.1 ${PLAN.marked(PLAN.verbs.drop, 15, 15, '1k', ANY, 0, 0)}`))
  assert.match(tried, like(`1.2 ${ROOM.failed(PLAN.returns('1k'))}`))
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

/** Append one answered request to a session, as a provider reports it. */
function answered(host, turn, { prompt, output, reasoning = 0, text = '好的', user = '继续', result, route = header(host).config }) {
  const { session } = host
  const at = { turn, step: 1 }
  session.append('turn/start', { turn })
  session.append('step/start', at)
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: user }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  if (result) session.append('user/message', createUserMessage({ content: result, source: { kind: 'user' } }), { surfaceOp: 'append' })
  const message = createAssistantMessage({ source: route, content: [{ type: 'reasoning', text: '想了一下' }, { type: 'text', text }] })
  session.append('assistant/message', { ...at, message, usage: { inputTokens: prompt, outputTokens: output, reasoningTokens: reasoning }, stream: [] }, { surfaceOp: 'append' })
  session.append('step/end', at)
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}
const total = (host, prices = host.engine) => (prices.sizeUp ? prices.sizeUp(host.session, header(host)) : prices.size({ session: host.session, header: header(host), meter: host.ctx.get('tokenMeter') }))
/** Replace the middle of the surface the way a compaction does. */
const compact = (host, keep = 0) => replace(host, host.session.surface.nodes.slice(1, host.session.surface.nodes.length - keep))
const replace = (host, ...ranges) => {
  const text = [{ type: 'text', text: chinese }]
  const items = ranges.map(range => ({ seqs: range.map(Number), content: text, summary: text, provider: 'fake', model: 'fake' }))
  for (const done of replaceRanges({ session: host.session, meter: host.ctx.get('tokenMeter'), items })) assert.ok(done.ok, done.error)
}

test('an answer costs the output it reported, though the log holds only a summary of its reasoning', on({ turns: 2, idle: true, count: claude, filler: chinese }, async (host) => {
  const before = total(host).totalTokens
  answered(host, 3, { prompt: before + 10, output: 8000, reasoning: 7900 })
  near(total(host).totalTokens, before + 10 + 8000, 0.01, 'with an answer no request has carried yet')
  // The next request carries it, and the price of text has not gone up because of it.
  const { rates } = total(host)
  answered(host, 4, { prompt: before + 10 + 8000 + 20, output: 10 })
  near(total(host).rates.wide, rates.wide, 0.05, 'the price of Chinese')
}))

test('right after a compaction, a plugin that just started prices by the requests before it', on({ turns: 8, idle: true, count: claude, filler: chinese }, async (host) => {
  compact(host)
  const fresh = total(host, new Prices())
  near(fresh.totalTokens, host.realTokens(), 0.05, 'the context')
  assert.equal(fresh.estimated, 'replaced')
  // DSH takes what it counts for the removed part off the last request, and it counts too little.
  assert.ok(fresh.totalTokens * 3 < host.ctx.get('tokenMeter').measure(host.session).totalTokens)
}))

test('a plugin that just started also prices by them when several passages were replaced at once', on({ turns: 8, idle: true, system: 'a'.repeat(160_000), filler: 'x'.repeat(500), count: text => Math.ceil(text.length / 2) }, async (host) => {
  // The system prompt is most of the request, so the prices learned from it decide the size.
  const nodes = [...host.session.surface.nodes]
  replace(host, nodes.slice(1, 3), nodes.slice(5, 7))
  const fresh = total(host, new Prices())
  near(fresh.totalTokens, host.realTokens(), 0.05, 'the context')
  // Whoever has seen the requests knows no more than that.
  near(fresh.totalTokens, total(host).totalTokens, 0.05, 'the plugin that ran all along')
}))

test('reasoning that a model leaves out after a replacement is expected to go the next time', on({ turns: 2, idle: true, count: claude, filler: chinese }, async (host) => {
  let size = total(host).totalTokens
  const work = (turn) => {
    for (let step = 0; step < 4; step += 1) {
      answered(host, turn + step, { prompt: size + 10, output: 5000, reasoning: 4900 })
      size += 5010
    }
  }
  work(3)
  compact(host, 8)
  const expected = total(host).totalTokens
  // The four answers stay, their reasoning does not.
  answered(host, 7, { prompt: expected - 4 * 4900 + 10, output: 100 })
  near(total(host).totalTokens, expected - 4 * 4900 + 110, 0.01, 'after the request told')
  size = total(host).totalTokens
  work(8)
  compact(host, 8)
  const again = total(host)
  near(again.totalTokens, host.realTokens() + 400, 0.1, 'the second time, before a request')
  assert.ok(again.nodes.slice(-8).reduce((sum, node) => sum + node.tokens, 0) < 2000)
}))

test('an image counts by its size until a request tells, and nothing once DSH leaves it out', on({ turns: 3, idle: true, count: claude, filler: chinese }, async (host) => {
  const image = (width, height) => ({ type: 'image', attachment: { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', width, height, bytes: 1000 } })
  const size = total(host)
  const message = content => createUserMessage({ content, source: { kind: 'user' } })
  const text = size.estimate(message([{ type: 'text', text: 'look' }]))
  const of = (...at) => size.estimate(message([{ type: 'text', text: 'look' }, image(...at)])) - text
  assert.ok(of(1000, 1000) > 1200 && of(1000, 1000) < 1600, String(of(1000, 1000)))
  assert.ok(of(300, 300) < 350 && of(8000, 8000) < 3600)
}))

test('the panel says when a size is an estimate, and stops when a request has told', on({ turns: 8, idle: true, count: claude, filler: chinese }, async (host) => {
  const estimated = async () => (await host.engine.overview('session-real')).estimated
  assert.equal(await estimated(), undefined)
  compact(host)
  assert.equal(await estimated(), 'replaced')
  host.addTurn(9)
  assert.equal(await estimated(), undefined)
  const use = model => { host.agent.model = { current: () => ({ provider: 'fake', model }) } }
  use('other')
  assert.equal(await estimated(), 'model')
  // Back again, what the other model added is an estimate until this one has answered.
  const { totalTokens } = total(host)
  answered(host, 10, { prompt: totalTokens, output: 10, route: { provider: 'fake', model: 'other' } })
  assert.equal(await estimated(), undefined)
  use('fake')
  assert.equal(await estimated(), 'model')
  host.addTurn(11)
  assert.equal(await estimated(), undefined)
  compact(host)
  assert.equal(await estimated(), 'replaced')
}))

test('an answer whose usage nobody reported still tells which model it came from', on({ turns: 2, idle: true }, async (host) => {
  const estimated = async () => (await host.engine.overview('session-real')).estimated
  assert.equal(await estimated(), undefined)
  host.agent.model = { current: () => ({ provider: 'fake', model: 'other' }) }
  assert.equal(await estimated(), 'model')
}))

test('during the first request of a conversation there is no earlier one to speak of', on({ turns: 1, idle: true, count: claude }, async (host) => {
  const session = await host.open('session-new')
  session.session.append('request/header', { header: header(host), reason: 'initial' })
  assert.equal((await host.engine.overview('session-new')).estimated, undefined)
}))
