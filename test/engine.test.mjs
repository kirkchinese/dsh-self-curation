/**
 * When a curation runs, how it ends, and what it leaves behind, on DSH's real
 * session store. Only the model and the agent loop are scripted.
 */

import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { startFrom } from '../src/price.js'
import { replaceRanges } from '../src/transaction.js'
import { createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { ANY, cmd, lastText, like } from './helpers.mjs'
import { FOLD, INSTRUCTION, REASONS, RESULT, ROOM } from '../src/prompts.js'
import { makeHost, personSays } from './host.mjs'

const mark = (...actions) => cmd({ op: 'mark', actions })
const summarize = (segment, to, text) => ({ action: 'summarize', segment, to_segment: to, text })
const drop = (segment, to, text) => ({ action: 'drop', segment, to_segment: to, text })
const DONE = cmd({ op: 'done' })
const ENOUGH = mark(summarize('S1', 'S5', '前几轮已处理完'))

/** Run a test against a host and always clean up. */
const on = (options, body) => async () => {
  const host = await makeHost(options)
  try {
    await body(host)
  } finally {
    await host.dispose()
  }
}
const checkpoints = host => host.messages().filter(message => message.source?.kind === 'compact-checkpoint')
const until = async (condition) => {
  for (let tries = 0; tries < 400; tries += 1) {
    if (await condition()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('the condition never held')
}

// ---------------------------------------------------------------- automatic

test('a step waits for a due curation and then goes on with its messages', on({ script: [ENOUGH, DONE] }, async (host) => {
  const incoming = [personSays('接着做')]
  assert.deepEqual(await host.step(incoming), { kind: 'enter', messages: incoming })
  assert.equal(host.model.calls.length, 2)
  assert.ok(host.tokens() <= 4900, String(host.tokens()))
  const [record] = await host.history()
  assert.equal(record.outcome, 'done')
  assert.equal(record.trigger, 'pressure')
  // The next step is under the threshold and asks nothing of the model.
  await host.step([])
  assert.equal(host.model.calls.length, 2)
}))

test('a round that ends early applies its marks, and the next one is told to go on or return done', on({
  script: [mark(drop('S1', 'S2', '早期话题')), cmd({ op: 'view', segments: ['S3'] }), mark(summarize('S1', 'S4', '前面几轮：已经处理完')), DONE],
  curation: { maxSteps: 2 },
}, async (host) => {
  await host.step()
  const record = await host.lastRecord()
  assert.equal(record.outcome, 'done')
  assert.deepEqual(record.rounds.map(round => [round.end, round.applied.length]), [['steps', 1], ['done', 1]])
  const second = lastText(host.model.calls[2])
  assert.match(second, like(INSTRUCTION.again(2, REASONS.steps, 1, 0, ANY, ANY)))
}))

test('a range curated twice archives the original messages, not the earlier summary', on({
  script: [mark(summarize('S1', 'S2', '第一轮的概括')), cmd({ op: 'view', segments: ['S1'] }), mark(summarize('S1', 'S4', '更短的概括')), DONE],
  curation: { maxSteps: 2 },
}, async (host) => {
  await host.step()
  const [checkpoint] = checkpoints(host)
  const path = /Original archived at: (\S+)/.exec(checkpoint.content[0].text)?.[1]
  const archived = await readFile(path, 'utf8')
  assert.match(archived, /ORIGINAL-1 /)
  assert.match(archived, /ORIGINAL-4 /)
  assert.doesNotMatch(archived, /第一轮的概括/)
}))

test('an earlier summary opens with nearly all that was said behind it, unless that is a lot', async () => {
  for (const [turns, length] of [[8, 400], [24, 100]]) {
    const host = await makeHost({ turns, script: [mark(summarize('S1', `S${turns - 2}`, '前面的概括')), DONE, cmd({ op: 'view', segments: ['S1'] }), DONE, DONE], curation: { segmentTokens: 1000 }, idle: true })
    try {
      await host.curate()
      await host.curate()
      const { text } = (await host.lastRecord()).rounds[0].transcript.find(({ role, text }) => role === 'results' && text.includes('view →'))
      const said = text.split('\n').filter(line => /^ {2}seq \d+ .* user: /.test(line)).map(line => line.replace(/^.*? user: /, ''))
      assert.ok(said.length >= 5, text.slice(0, 400))
      for (const line of said) assert.ok(line.length > length * 0.9 && line.length <= length + 1, `${turns} turns: ${line.length}`)
    } finally { await host.dispose() }
  }
})

test('a model can confirm finishing above the automatic threshold without cutting anything', on({ script: [DONE, DONE] }, async (host) => {
  await host.step()
  const record = await host.lastRecord()
  assert.equal(record.outcome, 'done')
  assert.deepEqual(record.rounds.map(round => round.end), ['done'])
  assert.equal(host.model.calls.length, 2)
  assert.equal(record.after, record.before)
  assert.ok(record.after > record.policy.threshold)
  assert.equal(checkpoints(host).length, 0)
}))

test('looking at the same thing again and again does not count as progress', on({ script: [cmd({ op: 'view', segments: ['S1'] })], repeat: true }, async (host) => {
  await host.step()
  assert.equal((await host.lastRecord()).outcome, 'gave-up')
  assert.equal(host.model.calls.length, 8)
}))

test('after a curation that did not finish, the next waits for growth, also after a restart', async () => {
  const first = await makeHost({ script: ['...'], repeat: true, curation: { retryGrowthTokens: 1500 } })
  await first.step()
  assert.equal(first.model.calls.length, 6)
  await first.step()
  assert.equal(first.model.calls.length, 6, 'no second attempt at the same size')
  first.session.append('turn/end', { turn: 9, reason: { kind: 'completed' } })
  await first.dispose({ keep: true })

  const second = await makeHost({ script: [DONE, DONE], repeat: true, root: first.root, resume: 'session-real' })
  try {
    second.session.append('turn/start', { turn: 10 })
    await second.step()
    assert.equal(second.model.calls.length, 0, 'the cooldown survived the restart')
    second.session.append('turn/end', { turn: 10, reason: { kind: 'completed' } })
    for (const turn of [11, 12]) second.addTurn(turn)
    second.session.append('turn/start', { turn: 13 })
    await second.step()
    assert.ok(second.model.calls.length > 0, 'it tries again once the context has grown')
  } finally {
    await second.dispose()
  }
})

test('a curation above the automatic threshold holds the next one back from the size it reached', on({
  script: [mark(drop('S1', 'S1', '早期')), DONE],
}, async (host) => {
  await host.step()
  const record = await host.lastRecord()
  assert.equal(record.outcome, 'done')
  assert.ok(record.after >= record.policy.threshold)
  assert.equal((await host.engine.records.state('session-real')).holdUntil, record.after + 32_000)
  assert.ok(record.after < record.before)
}))

test('a subagent session is not curated by itself unless the setting says so', async () => {
  const quiet = await makeHost({ script: [ENOUGH, DONE], meta: { origin: 'subagent' } })
  await quiet.step()
  assert.equal(quiet.model.calls.length, 0)
  await quiet.dispose()
  const allowed = await makeHost({ script: [ENOUGH, DONE], meta: { origin: 'subagent' }, curation: { subagents: true } })
  await allowed.step()
  assert.equal(allowed.model.calls.length, 2)
  await allowed.dispose()
})

test('a conversation turned off is not curated by itself', on({ script: [ENOUGH, DONE] }, async (host) => {
  await host.engine.handleRequest({ action: 'session', sessionId: 'session-real', automatic: false })
  await host.step()
  assert.equal(host.model.calls.length, 0)
}))

test('with a curation of its own failing, the step still goes on', on({ script: [new Error('socket hang up')], repeat: true }, async (host) => {
  assert.equal((await host.step()).kind, 'enter')
  const record = await host.lastRecord()
  assert.equal(record.outcome, 'error')
  assert.equal(record.error, 'socket hang up')
  assert.equal(host.model.calls.length, 2, 'two failed rounds in a row are enough')
  const [done] = host.events('command/done')
  assert.equal(done.data.kind, 'error')
  assert.match(done.data.text, /socket hang up/)
}))

test('a request that fails half way keeps the marks made before it, and the next round goes on', on({
  script: [mark(drop('S1', 'S2', '早期话题')), new Error('socket hang up'), mark(drop('S1', 'S4', '前面几轮')), DONE],
}, async (host) => {
  await host.step()
  const record = await host.lastRecord()
  assert.deepEqual(record.rounds.map(round => [round.end, round.applied.length]), [['error', 1], ['done', 1]])
  assert.equal(record.outcome, 'done')
}))

// ---------------------------------------------------------------- another model, and DSH's own compaction

const range = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => `S${from + index}`)

test('what is too long for the next model is not protected before the switch', on({
  turns: 1, filler: 'x'.repeat(135_000), windows: { smaller: 65_536 }, curation: { thresholdTokens: 0, protectTailTokens: 0 }, script: [mark(drop('S1', 'S1', 'the list')), DONE],
}, async (host) => {
  await host.step([], undefined, { provider: 'fake', model: 'smaller' })
  assert.equal((await host.lastRecord()).rounds[0]?.applied.length, 1)
}))

test('before a switch to a model with a smaller window, the model that holds the context curates it for the new one', on({
  turns: 12, filler: 'x'.repeat(20_000), windows: { smaller: 180_000 }, curation: { thresholdTokens: 0 },
  script: [mark(...range(1, 12).map(id => drop(id, id, '早期'))), DONE],
}, async (host) => {
  await host.step()
  assert.equal(host.model.calls.length, 0, 'far below the threshold of the present model')
  await host.step([], undefined, { provider: 'fake', model: 'smaller' })
  assert.equal(host.model.calls.length, 2)
  assert.deepEqual([host.model.calls[0].provider, host.model.calls[0].model], ['fake', 'fake'])
  const instruction = lastText(host.model.calls[0])
  assert.match(instruction, like(INSTRUCTION.size(ANY, ANY, '1M', false)))
  assert.match(instruction, like(INSTRUCTION.switched('smaller', '180k')))
  const record = await host.lastRecord()
  assert.equal(record.outcome, 'done')
  assert.equal(record.policy.window, 180_000)
  assert.ok(record.after < record.policy.threshold)
  assert.match(checkpoints(host)[0].content[0].text, /^The model that curated the context of this conversation wrote this; /, 'it does not tell the new model that it wrote this')
}))

test('it runs before DSH would compact by its own count, without forcing a cut', on({
  turns: 10, filler: 'x'.repeat(40_000), count: text => Math.ceil(text.length / 2), curation: { thresholdTokens: 0 },
  script: [DONE, DONE],
}, async (host) => {
  const header = host.session.requestHeader()
  host.engine.sizeUp(host.session, header)
  const text = [{ type: 'text', text: 'summary' }]
  const seqs = host.session.surface.nodes.slice(1, 11).map(Number)
  replaceRanges({ session: host.session, meter: host.ctx.get('tokenMeter'), items: [{ seqs, content: text, summary: text, provider: 'fake', model: 'fake' }] })
  // Until the next request DSH goes by the last one and takes off a quarter token per character that was cut.
  host.agent.ctx = { get: name => (name === 'compaction' ? { config: { thresholdRatio: 0.28, headroomTokens: 0 } } : undefined) }
  assert.ok(host.tokens() > 280_000 && host.engine.sizeUp(host.session, header).totalTokens < 210_000)
  await host.step()
  assert.equal((await host.history())[0].outcome, 'done')
  assert.ok(host.tokens() > 280_000, String(host.tokens()))
  assert.equal(host.model.calls.length, 2)
}))

test('DSH compaction is explained but never blocks done', async () => {
  const count = text => Math.ceil([...text].reduce((total, char) => total + (char >= '\u2e80' ? 1 : 0.5), 0))
  const host = await makeHost({
    idle: true, turns: 7, count, filler: '中'.repeat(6000), curation: { thresholdTokens: 0, protectTailTokens: 100 }, repeat: true,
    script: [`${mark(drop('S1', 'S12', '早期'))}\n${DONE}`, `${mark(drop('S15', 'S15', '长日志'))}\n${DONE}`],
  })
  try {
    host.agent.ctx = { get: name => (name === 'compaction' ? { config: { thresholdRatio: 0.117, retainTokens: 2000 } } : undefined) }
    host.session.append('user/message', personSays('x'.repeat(80_000)), { surfaceOp: 'append' })
    host.addTurn(8)
    await host.step()
    assert.match(lastText(host.model.calls[0]), /DSH.*117k/)
    assert.equal(host.model.calls.length, 1)
    const record = await host.lastRecord()
    assert.equal(record.outcome, 'done')
    assert.ok(host.tokens() >= record.policy.compactsAt, `${record.outcome}: ${host.tokens()} of ${record.policy.compactsAt}`)
  } finally {
    await host.dispose()
  }
})

test('a curation model nobody knows ends in one error record, and the next try waits', on({
  filler: 'x'.repeat(12_000), curation: { thresholdTokens: 45_000, provider: 'fake', model: 'bad' },
}, async (host) => {
  host.engine.ctx.llm.resolveModelInfo = async (_, model) => (model === 'bad' ? {} : { context: { contextWindow: 1e6 } })
  await host.step()
  await host.step()
  assert.equal(host.events('command/run').length, 1)
  const record = await host.lastRecord()
  assert.deepEqual([record.outcome, record.before === record.after, record.rounds.length], ['error', true, 0])
  assert.match(record.error, /no context window is known for fake\/bad/)
}))

test('a model chosen for curating works in its own window', on({
  turns: 5, idle: true, windows: { smaller: 180_000 }, curation: { provider: 'fake', model: 'smaller' }, script: [DONE, DONE],
}, async (host) => {
  await host.curate()
  assert.equal(host.model.calls[0].model, 'smaller')
  assert.match(lastText(host.model.calls[0]), like(INSTRUCTION.size(ANY, ANY, '180k', false)))
  assert.match(lastText(host.model.calls[0]), like(INSTRUCTION.standIn('fake', '1M')))
}))

test('a model chosen for curating that the user has just switched to curates for itself', on({
  turns: 12, filler: 'x'.repeat(20_000), windows: { smaller: 180_000 }, curation: { thresholdTokens: 0, provider: 'fake', model: 'smaller' },
  script: [mark(...range(1, 12).map(id => drop(id, id, '早期'))), DONE],
}, async (host) => {
  await host.step([], undefined, { provider: 'fake', model: 'smaller' })
  assert.equal(host.model.calls[0].model, 'smaller')
  const instruction = lastText(host.model.calls[0])
  for (const other of [INSTRUCTION.switched, INSTRUCTION.standIn]) assert.doesNotMatch(instruction, like(other(ANY, ANY)))
  assert.match(checkpoints(host)[0].content[0].text, /^You wrote this while curating /)
}))

test('what comes next is said as it is: by hand only, a window that is too small, the wish of the leading model', async () => {
  const opening = async (options, act) => {
    const host = await makeHost({ script: [DONE, DONE], ...options })
    try { await act(host); return lastText(host.model.calls[0]) } finally { await host.dispose() }
  }
  const byHand = await opening({ idle: true, curation: { conversations: 'chosen', thresholdTokens: 0 } }, host => host.curate())
  assert.ok(byHand.includes(INSTRUCTION.why.manual))
  assert.match(byHand, like(INSTRUCTION.limits(undefined, ANY)))
  assert.doesNotMatch(byHand, /by itself (?:at|once)/)
  const smaller = await opening({ turns: 12, filler: 'x'.repeat(20_000), windows: { smaller: 50_000 }, curation: { thresholdTokens: 0 } }, host => host.step([], undefined, { provider: 'fake', model: 'smaller' }))
  assert.match(smaller, like(INSTRUCTION.fit('50k', ANY)))
  assert.doesNotMatch(smaller, /no size you have to reach/)
  const itself = await opening({ turns: 24, filler: 'x'.repeat(20_000), windows: { smaller: 180_000 }, curation: { thresholdTokens: 0, provider: 'fake', model: 'smaller' } }, host => host.step([], undefined, { provider: 'fake', model: 'smaller' }))
  assert.match(itself, like(INSTRUCTION.fit('180k', ANY)))
})

for (const [window, turns, length] of [[131_072, 140, 388], [65_536, 80, 260]]) {
  test(`a full window of ${window} tokens leaves room for the instruction`, on({ windows: { fake: window }, turns, filler: '中'.repeat(length), curation: { thresholdTokens: 0, segmentTokens: 24_000 }, script: [DONE, DONE] }, async (host) => {
    await host.step()
    const { rounds: [{ end, initialRoom }] } = await host.lastRecord()
    assert.deepEqual([end, host.model.calls.length], ['done', 2])
    assert.ok(initialRoom >= 8192, `${initialRoom}`)
  }))
}

// ---------------------------------------------------------------- called off, held back, or refused

/** Hold up the first question about a model's window until `go`. */
function slowModelInfo(host) {
  const asked = Promise.withResolvers()
  const go = Promise.withResolvers()
  const { llm } = host.engine.ctx
  const resolve = llm.resolveModelInfo.bind(llm)
  llm.resolveModelInfo = async (...args) => {
    asked.resolve()
    await go.promise
    return resolve(...args)
  }
  return { asked: asked.promise, go: go.resolve }
}
const CUT = `${mark(drop('S1', 'S5', '早期'))}\n${DONE}`

test('a queued curation that is withdrawn while it is being prepared does not run', on({ turns: 2, script: [CUT] }, async (host) => {
  await host.engine.requestCuration('session-real', { note: 'keep this' })
  const { asked, go } = slowModelInfo(host)
  const work = host.step()
  await asked
  assert.equal(await host.engine.stopCuration('session-real'), 'unqueued')
  go()
  await work
  assert.equal(host.model.calls.length, 0)
}))

test('a curation asked for on an idle agent can be stopped before it starts, and a second request is refused', on({ idle: true, script: [CUT] }, async (host) => {
  const { asked, go } = slowModelInfo(host)
  const { run } = await host.engine.requestCuration('session-real')
  await asked
  await assert.rejects(host.engine.requestCuration('session-real', { note: 'B' }), /already running/)
  assert.equal(await host.engine.stopCuration('session-real'), 'unqueued')
  assert.equal(await run, undefined, 'without waiting for the answer')
  assert.equal(host.agent.phase, 'idle')
  go()
  assert.equal(host.model.calls.length, 0)
  assert.deepEqual(host.events('command/run'), [])
}))

test('a queued curation that is withdrawn just as the agent comes to rest does not run', on({ turns: 2, script: [CUT] }, async (host) => {
  const say = rawInput => host.engine.runCommand({ agent: host.agent, rawInput })
  await say('A')
  const [, stopped] = await Promise.all([host.rest(), say('stop')])
  await Promise.allSettled(host.engine.active)
  assert.equal(stopped.text, '已取消安排好的整理。')
  assert.equal(host.model.calls.length, 0)
  assert.deepEqual(host.events('command/run'), [])
}))

test('what is asked for in the moment a curation ends runs after it', on({ idle: true, script: [CUT, DONE] }, async (host) => {
  const append = host.session.append.bind(host.session)
  let second
  host.session.append = (type, ...rest) => {
    const event = append(type, ...rest)
    if (type === 'command/done') second ??= host.engine.requestCuration('session-real', { note: 'B' })
    return event
  }
  await host.curate()
  await second
  await until(() => host.events('command/done').length === 2)
  assert.deepEqual((await host.history()).map(record => record.note ?? ''), ['B', ''])
}))

for (const how of ['unloading the plugin', 'ending the maintenance']) {
  test(`${how} while a queued curation is being prepared does not start it over`, on({ turns: 2, script: [CUT] }, async (host) => {
    await host.engine.requestCuration('session-real', { note: 'A' })
    const { asked } = slowModelInfo(host)
    let started = 0
    const run = host.agent.runMaintenance.bind(host.agent)
    host.agent.runMaintenance = (task) => { started += 1; return run(task) }
    host.session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
    host.agent.phase = 'idle'
    host.ctx.emit('agent/status', { agent: host.agent, status: 'idle' })
    await asked
    if (how === 'ending the maintenance') host.agent.abort.abort()
    else await host.plugin.dispose()
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(started, 1)
    assert.equal(host.model.calls.length, 0)
    assert.equal(host.agent.phase, 'idle')
    // Unloaded, it waits for the plugin to come back; ended by the person, it is over.
    if (how === 'ending the maintenance') assert.equal((await host.engine.records.state('session-real')).requested, false)
  }))
}

test('unloading the plugin while a curation is being prepared leaves nothing behind', on({ idle: true, script: [CUT] }, async (host) => {
  const { asked, go } = slowModelInfo(host)
  const { run } = await host.engine.requestCuration('session-real')
  await asked
  await host.plugin.dispose()
  assert.equal(await run, undefined)
  go()
  assert.deepEqual(host.events('command/run'), [])
}))

test('a stop is heard while the model that curates is looked up', on({ idle: true, curation: { provider: 'fake', model: 'other' }, script: [CUT] }, async (host) => {
  const { llm } = host.engine.ctx
  const known = llm.resolveModelInfo.bind(llm)
  const asked = Promise.withResolvers()
  llm.resolveModelInfo = (provider, model) => (model === 'other' ? (asked.resolve(), new Promise(() => {})) : known(provider, model))
  const { run } = await host.engine.requestCuration('session-real')
  await asked.promise
  assert.equal(await host.engine.stopCuration('session-real'), 'stopping')
  assert.equal((await run).outcome, 'stopped')
}))

test('turning the plugin off also calls off what is being prepared', on({ idle: true, script: [CUT] }, async (host) => {
  const { asked, go } = slowModelInfo(host)
  const { run } = await host.engine.requestCuration('session-real')
  await asked
  Object.defineProperty(host.engine, 'curation', { value: { ...host.engine.curation, conversations: 'none' } })
  go()
  assert.equal(await run, undefined)
  assert.equal(host.model.calls.length, 0)
}))

test('turning a conversation off calls off an automatic curation that is about to start', on({ script: [CUT] }, async (host) => {
  const { asked, go } = slowModelInfo(host)
  const work = host.step()
  await asked
  await host.engine.runCommand({ agent: host.agent, rawInput: 'off' })
  go()
  await work
  assert.equal(host.model.calls.length, 0)
}))

test('a request that comes in just before an automatic curation is what runs', on({ script: [CUT] }, async (host) => {
  const { asked, go } = slowModelInfo(host)
  const work = host.step()
  await asked
  assert.equal((await host.engine.requestCuration('session-real', { note: 'keep the numbers' })).when, 'next-step')
  go()
  await work
  const [record, ...more] = await host.history()
  assert.deepEqual([record.trigger, record.note, more.length], ['manual', 'keep the numbers', 0])
  assert.equal((await host.engine.records.state('session-real')).requested, false)
}))

test('the wait after a curation ends when the threshold comes down', on({
  idle: true, turns: 16, filler: 'x'.repeat(20_000), windows: { small: 100_000 }, curation: { thresholdTokens: 150_000, segmentTokens: 24_000 },
  script: [`${mark(drop('S1', 'S3', '早期'))}\n${DONE}`],
}, async (host) => {
  await host.curate()
  const due = async selection => (await host.engine.conditions(host.agent, [], undefined, selection)).due
  assert.equal(await due({ provider: 'fake', model: 'fake' }), false)
  assert.equal(await due({ provider: 'fake', model: 'other' }), false, 'another model with the same window changes nothing')
  assert.equal(await due({ provider: 'fake', model: 'small' }), true)
}))

test('messages of a cancelled turn never got into the context, so the wait does not count them', on({
  turns: 10, filler: 'x'.repeat(20_000), curation: { thresholdTokens: 90_000 }, script: ['hang'],
}, async (host) => {
  const turn = new AbortController()
  const work = host.step([personSays('x'.repeat(600_000))], turn.signal)
  await until(() => host.model.calls.length === 1)
  turn.abort()
  await work
  const { size } = await host.engine.conditions(host.agent, [])
  assert.equal((await host.engine.records.state('session-real')).holdUntil, size.totalTokens + 32_000)
}))

test('whether the room fits depends on how the model that curates counts, not the next one', on({
  turns: 32, filler: 'x'.repeat(6000), count: text => Math.ceil(text.length / 4), windows: { fake: 155_000, small: 110_000 }, curation: { thresholdTokens: 0 },
  script: [`${mark(drop('S1', 'S50', '早期'))}\n${DONE}`],
}, async (host) => {
  host.engine.prices.models.set('fake/small', startFrom({ latin: 2, wide: 0.75 }))
  await host.step([], undefined, { provider: 'fake', model: 'small' })
  assert.equal(host.model.calls[0]?.model, 'fake')
  assert.equal((await host.lastRecord()).outcome, 'done')
}))

test('a summary counts at DSH\'s price in DSH\'s count', async () => {
  const count = text => Math.ceil([...text].reduce((total, char) => total + (char >= '\u2e80' ? 1 : 0.5), 0))
  const host = await makeHost({
    idle: true, turns: 7, count, filler: '中'.repeat(6000), curation: { thresholdTokens: 0, protectTailTokens: 100, maxSteps: 1, maxRounds: 1 },
    script: [`${mark({ action: 'summarize', segment: 'S1', to_segment: 'S12', text: '摘要'.repeat(4000) })}\n${DONE}`],
  })
  try {
    host.agent.ctx = { get: name => (name === 'compaction' ? { config: { thresholdRatio: 0.125, retainTokens: 2000 } } : undefined) }
    host.session.append('user/message', personSays('x'.repeat(80_000)), { surfaceOp: 'append' })
    host.addTurn(8)
    await host.step()
    const { outcome, after, policy } = await host.lastRecord()
    assert.ok(after < policy.threshold && host.tokens() < policy.compactsAt)
    assert.equal(outcome, 'done')
  } finally {
    await host.dispose()
  }
})

for (const idle of [true, false]) {
  test(`a window too small for any curation is said in a row of its own (${idle ? 'idle' : 'queued'})`, on({ idle, turns: 2, windows: { fake: 32_768 } }, async (host) => {
    if (idle) await host.curate()
    else {
      await host.engine.runCommand({ agent: host.agent, rawInput: '' })
      await host.step()
      await host.step()
    }
    assert.equal((await host.engine.records.state('session-real')).requested, false)
    const done = host.events('command/done')
    assert.equal(done.length, 1)
    assert.equal(done[0].data.text, '没能开始整理：这个模型的窗口太小，留不出整理的空间。')
    assert.equal(host.warnings.length, 1)
  }))
}

// ---------------------------------------------------------------- one row in the chat

test('every replacement belongs to the one command row of its curation', on({
  script: [mark(summarize('S1', 'S2', '甲'), drop('S3', 'S3', '乙'), summarize('S4', 'S5', '丙')), DONE],
}, async (host) => {
  await host.step()
  const [run, ...otherRuns] = host.events('command/run')
  const [done, ...otherDones] = host.events('command/done')
  assert.equal(otherRuns.length + otherDones.length, 0)
  assert.equal(run.data.name, 'curate')
  assert.equal(done.data.commandId, run.data.commandId)
  assert.match(done.data.text, /^整理完成：.*概括 2 处，省略 1 处，用时/)
  const brackets = host.events('compaction/start', 'compaction/summary', 'compaction/end')
  assert.equal(brackets.length, 9)
  for (const event of brackets) assert.equal(event.data.sourceCommandId, run.data.commandId)
  for (const message of checkpoints(host)) assert.equal(message.source.sourceCommandId, run.data.commandId)
  assert.equal((await host.lastRecord()).commandId, run.data.commandId)
}))

test('a mark names the turns, the time, the size and the first words of what it replaced', on({ script: [mark(summarize('S2', 'S4', '中间几轮')), DONE], idle: true }, async (host) => {
  await host.curate()
  const [{ origin, replacementSeq }] = (await host.lastRecord()).rounds[0].applied
  assert.deepEqual([origin.firstTurn, origin.lastTurn, origin.messages], [2, 4, 6])
  assert.match(origin.opening, /^问题 2：ORIGINAL-2/)
  assert.ok(origin.from <= origin.to && origin.to <= Date.now())
  assert.equal(host.session.eventAt(replacementSeq).data.source.kind, 'compact-checkpoint')
}))

// ---------------------------------------------------------------- asked for

test('/curate on an idle agent answers at once; the curation has a row of its own and opens no turn', on({ script: [mark(drop('S1', 'S2', '早期话题')), DONE], idle: true, turns: 5 }, async (host) => {
  const turns = host.events('turn/start').length
  const reply = await host.engine.runCommand({ agent: host.agent, rawInput: ' ' })
  assert.deepEqual(reply, { kind: 'success', text: '开始整理。' })
  assert.equal(host.model.calls.length, 0, 'the message box is free while the model works')
  await until(() => host.agent.phase === 'idle')
  const [run] = host.events('command/run')
  const [done] = host.events('command/done')
  assert.equal(run.data.name, 'curate')
  assert.equal(done.data.commandId, run.data.commandId)
  assert.match(done.data.text, /^整理完成：5\.\dK → 3\.\dK，省略 1 处，用时/)
  assert.equal(host.events('turn/start').length, turns, 'no empty turn is left behind')
  assert.equal(host.events('compaction/start')[0].data.turn, null)
  assert.equal(host.events('compaction/start')[0].data.sourceCommandId, run.data.commandId)
  assert.equal((await host.history())[0].trigger, 'manual')
}))

test('what follows /curate is the person\'s request, quoted to the model in every round', on({
  script: [mark(drop('S1', 'S1', '早期')), cmd({ op: 'preview' }), DONE],
  idle: true,
  curation: { maxSteps: 2 },
}, async (host) => {
  await host.curate(' 保留接口细节')
  const wish = INSTRUCTION.wish('保留接口细节')
  assert.match(lastText(host.model.calls[0]), like(wish))
  assert.match(lastText(host.model.calls[2]), like(`${wish}\n\n${INSTRUCTION.again(2, REASONS.steps, 1, 0, ANY, ANY)}`))
  assert.equal((await host.history())[0].note, '保留接口细节')
}))

test('the first reply writes notes for later rounds and the record', on({
  idle: true, curation: { maxSteps: 1 },
  script: [`${cmd({ op: 'notes', text: '路径 /abc' })}\n${ENOUGH}`, DONE],
}, async host => {
  await host.curate('不要忘记编号')
  assert.equal(host.model.calls.length, 2)
  assert.match(lastText(host.model.calls[1]), /不要忘记编号[\s\S]*路径 \/abc/)
  assert.equal((await host.lastRecord()).notes, '路径 /abc')
}))

test('manual curation can finish unchanged below or above the threshold', async () => {
  const below = await makeHost({ script: [DONE, DONE], idle: true, turns: 5 })
  assert.match((await below.curate()).text, /没有需要整理的内容/)
  assert.match(lastText(below.model.calls[0]), like(INSTRUCTION.done))
  await below.dispose()
  const above = await makeHost({ script: [DONE, DONE], idle: true })
  assert.match((await above.curate()).text, /没有需要整理的内容/)
  assert.match(lastText(above.model.calls[0]), like(INSTRUCTION.why.manual))
  assert.equal(above.model.calls.length, 2)
  await above.dispose()
})

test('asked for while the agent works, it runs before the next step, in a row of its own', on({ script: [ENOUGH, DONE], turns: 6 }, async (host) => {
  const reply = await host.engine.runCommand({ agent: host.agent, rawInput: '留住数字' })
  assert.match(reply.text, /已安排/)
  assert.equal((await host.engine.overview('session-real')).requested, true)
  await host.step()
  assert.equal(host.model.calls.length, 2)
  assert.equal(host.events('command/run')[0].data.args, ' 留住数字')
  const state = await host.engine.records.state('session-real')
  assert.deepEqual([state.requested, state.note, state.running], [false, '', null])
}))

test('asked for during the last step, it runs as soon as the agent rests', on({ script: [ENOUGH, DONE], turns: 6 }, async (host) => {
  await host.engine.runCommand({ agent: host.agent, rawInput: '' })
  await host.rest()
  assert.equal(host.model.calls.length, 2)
  assert.equal(host.events('compaction/start')[0].data.turn, null)
}))

test('/curate stop withdraws a queued request; on, off and status answer in words', on({ turns: 5 }, async (host) => {
  const say = async rawInput => (await host.engine.runCommand({ agent: host.agent, rawInput })).text
  await say('')
  assert.match(await say('stop'), /已取消/)
  assert.match(await say(' STOP '), /没有在整理/)
  assert.match(await say('off'), /不再自动整理/)
  assert.match(await say('status'), /这个对话不自动整理。已用 .*，最晚到约 \d+\.\dK 时由 DSH 自带的压缩处理/)
  assert.match(await say(' ON '), /会自动整理/)
  assert.match(await say('status'), /这个对话会自动整理。已用 .*，到 7\.0K 时整理/)
  assert.equal(host.model.calls.length, 0)
}))

test('a conversation without a request has nothing to curate', on({ idle: true, turns: 0 }, async (host) => {
  assert.match((await host.engine.runCommand({ agent: host.agent, rawInput: '' })).text, /还没有可以整理的内容/)
}))

// ---------------------------------------------------------------- stopping

for (const byUser of [true, false]) {
  test(`a ${byUser ? 'panel stop' : 'turn cancellation'} during the final flush preserves applied marks and the reason`, on({ script: [CUT] }, async host => {
    const turn = new AbortController()
    const apply = host.engine.applyMarks.bind(host.engine)
    host.engine.applyMarks = async (...args) => {
      const result = await apply(...args)
      if (byUser) await host.engine.stopCuration('session-real')
      else turn.abort()
      return result
    }
    await host.step([], turn.signal)
    const record = await host.lastRecord()
    assert.equal(record.outcome, byUser ? 'stopped' : 'cancelled')
    assert.equal(record.rounds[0].applied.length, 1)
    assert.equal(checkpoints(host).length, 1)
  }))
}

test('a stop from the panel ends the request in flight, keeps the marks, and the step goes on', on({ script: [mark(drop('S1', 'S2', '早期话题')), 'hang'] }, async (host) => {
  const step = host.step([personSays('接着做')])
  await until(() => host.model.calls.length === 2)
  const overview = await host.engine.handleRequest({ action: 'stop', sessionId: 'session-real' })
  assert.equal(overview.progress.stopping, true)
  assert.equal((await step).kind, 'enter')
  const record = await host.lastRecord()
  assert.equal(record.outcome, 'stopped')
  assert.equal(record.rounds[0].applied.length, 1)
  assert.equal(checkpoints(host).length, 1)
  assert.match(host.events('command/done')[0].data.text, /已停止，已经整理好的部分保留/)
  await host.step()
  assert.equal(host.model.calls.length, 2, 'it does not start again at once')
}))

test('cancelling the turn changes nothing', on({ script: [mark(drop('S1', 'S2', '早期话题')), 'hang'] }, async (host) => {
  const before = host.messages()
  const turn = new AbortController()
  const step = host.step([], turn.signal)
  await until(() => host.model.calls.length === 2)
  turn.abort()
  await step
  assert.deepEqual(host.messages(), before)
  assert.equal((await host.lastRecord()).outcome, 'cancelled')
  assert.match(host.events('command/done')[0].data.text, /没有改动/)
}))

test('cancelled while the originals are being archived, it changes nothing and leaves no archive behind', on({ script: [ENOUGH, DONE] }, async (host) => {
  const before = host.messages()
  const turn = new AbortController()
  const save = host.engine.archive.save.bind(host.engine.archive)
  let saved
  host.engine.archive.save = async (input) => {
    saved = await save(input)
    turn.abort()
    return saved
  }
  await host.step([], turn.signal)
  assert.deepEqual(host.messages(), before)
  assert.equal((await host.lastRecord()).outcome, 'cancelled')
  await assert.rejects(readFile(saved), { code: 'ENOENT' })
}))

for (const [what, commands] of Object.entries({
  'the same part': index => ({ op: 'read', seq: 3, page: index }),
  'parts beyond the end': index => ({ op: 'read', seq: 3, from: 100_000 + index }),
  'segments that do not exist': index => ({ op: 'view', segments: [`S${1000 + index}`] }),
})) {
  test(`asking for ${what} again and again is not progress`, on({ script: Array.from({ length: 32 }, (_, index) => cmd(commands(index))) }, async (host) => {
    await host.step()
    assert.ok(host.model.calls.length <= 8, String(host.model.calls.length))
  }))
}

test('in a later round, the seqs of the index still name what was replaced', on({
  idle: true, turns: 4, curation: { maxSteps: 1 },
  script: [mark({ action: 'summarize', segment: 'S1', text: '记得'.repeat(100) }), `${mark({ action: 'drop', from_seq: 3, to_seq: 12, text: '早期' })}\n${DONE}`],
}, async (host) => {
  await host.curate()
  assert.equal((await host.lastRecord()).rounds[1].applied[0].spanLow, 3)
}))

test('a folded message can be read to the end without a gap, although no part has the full length', on({
  idle: true, turns: 1, windows: { fake: 40_000 }, curation: { safetyMarginTokens: 0, maxSteps: 40 }, repeat: true,
  script: [options => {
    const next = /"op":"read","seq":14,"from":(\d+)/.exec(lastText(options))?.[1]
    return next === undefined && like(ROOM.readPart(14, ANY, ANY, ANY)).test(lastText(options)) ? `${mark({ action: 'drop', from_seq: 12, to_seq: 14, text: '日志' })}\n${DONE}` : cmd({ op: 'read', seq: 14, from: Number(next ?? 0) })
  }],
}, async (host) => {
  host.addTurn(2, { result: `${'x'.repeat(8000)}FIRSTKEY${'x'.repeat(12_000)}SECONDKEY${'x'.repeat(12_000)}THE END`, finish: false })
  await host.step()
  const seen = host.model.calls.slice(1).map(lastText).join('')
  for (const key of ['FIRSTKEY', 'SECONDKEY', 'THE END']) assert.ok(seen.includes(key), key)
  assert.equal((await host.lastRecord()).outcome, 'done')
}))

test('the middle of a folded summary, with the notes at its beginning, can be read where the fold says', on({
  turns: 36, filler: 'q'.repeat(14_000), windows: { fake: 300_000 }, curation: { thresholdTokens: 200_000, minRoomRatio: 0.5, protectTailTokens: 0, segmentTokens: 24_000 },
  script: [
    `${cmd({ op: 'notes', text: Array.from({ length: 260 }, (_, i) => `note line ${i}: agreement number ${i} still holds`).join('\n') })}\n${mark({ action: 'summarize', segment: 'S1', text: 'first detail '.repeat(600) })}\n${DONE}`,
    ({ messages }) => {
      const shown = messages.map(message => message.content.map(block => block.text ?? '').join('\n')).find(text => text.includes('note line 0:'))
      const seq = Number(/"op":"read","seq":(\d+)/.exec(shown)?.[1])
      return `${cmd({ op: 'read', seq })}\n${cmd({ op: 'read', seq, lines: '150-160' })}`
    },
    DONE, DONE,
  ],
}, async (host) => {
  await host.step()
  host.addTurn(40)
  await host.engine.records.update(String(host.session.id), () => ({ holdUntil: null, lastSize: null, holdFor: null }))
  await host.step()
  const inside = 'note line 150:'
  assert.ok(!host.model.calls[1].messages.some(message => message.content.some(block => block.text?.includes(inside))), 'it is folded away')
  const [whole, part] = lastText(host.model.calls[2]).split('\n2. read →')
  assert.ok(whole.includes(inside))
  assert.ok(part.includes(inside) && !part.includes('note line 100:'), part.slice(0, 200))
}))

test('a reply follows the language of the message it comes with', on({}, async (host) => {
  const said = () => host.events('command/done').at(-1).data.text
  await host.step([personSays('接着做，请用中文回答我。')])
  assert.match(said(), /\p{Script=Han}/u)
  await host.engine.records.update(String(host.session.id), () => ({ holdUntil: null, lastSize: null, holdFor: null }))
  await host.step([personSays('Please use English from now on.')])
  assert.doesNotMatch(said(), /\p{Script=Han}/u)
}))

test('long tool-call arguments can be folded too', on({ idle: true, turns: 2, windows: { fake: 64_000 }, script: [DONE, DONE], repeat: true }, async (host) => {
  const at = { turn: 3, step: 1 }
  const args = JSON.stringify({ file_path: 'a.txt', text: 'x'.repeat(210_000) })
  host.session.append('turn/start', { turn: 3 })
  host.session.append('step/start', at)
  host.session.append('user/message', personSays('写文件'), { surfaceOp: 'append' })
  const { seq } = host.session.append('assistant/message', { ...at, message: createAssistantMessage({ source: { provider: 'fake', model: 'fake' }, content: [{ type: 'tool-call', id: 'write-1', name: 'write', arguments: args }] }), stream: [] }, { surfaceOp: 'append' })
  host.session.append('tool/call', { ...at, callId: 'write-1', name: 'write', arguments: args })
  host.session.append('tool/result', { ...at, message: createToolResultMessage({ callId: 'write-1', content: [{ type: 'text', text: 'ok' }], isError: false }) }, { surfaceOp: 'append' })
  host.session.append('step/end', at)
  await host.step()
  const call = host.model.calls[0].messages.flatMap(message => message.content).find(block => block.type === 'tool-call')
  const { file_path: path, text } = JSON.parse(call.arguments)
  assert.deepEqual([call.id, call.name, path], ['write-1', 'write', 'a.txt'])
  assert.ok(text.length < 10_000)
  assert.match(text, like(FOLD.marker(seq, ANY, 202000)))
}))

test('with archives off, the price and the rules say so', on({
  idle: true, turns: 2, filler: 'x'.repeat(400), curation: { archive: false, protectTailTokens: 100 }, script: [mark(drop('S1', 'S1', '')), DONE],
}, async (host) => {
  await host.curate()
  assert.match(lastText(host.model.calls[0]), like(INSTRUCTION.unarchived))
  const { rounds, before, after } = await host.lastRecord()
  assert.equal(rounds[0].applied.length, 1)
  assert.ok(after < before)
}))

test('a small output limit is enough for the room', on({ idle: true, turns: 2, windows: { fake: 18_000 }, curation: { maxOutputTokens: 4096, safetyMarginTokens: 0 }, script: [DONE, DONE] }, async (host) => {
  await host.curate()
  const { initialRoom, end } = (await host.lastRecord()).rounds[0]
  assert.ok(initialRoom >= 4096 && initialRoom < 8192, String(initialRoom))
  assert.equal(end, 'done')
  assert.equal(host.model.calls.length, 2)
}))

test('a command that is no object does not swallow the ones after it', on({ idle: true, turns: 2, script: [`<curate>null</curate>\n${mark(drop('S1', 'S1', '早期'))}\n${DONE}`, DONE] }, async (host) => {
  await host.curate()
  assert.equal((await host.lastRecord()).rounds[0].applied.length, 1)
}))

test('without extra tail the latest question and its answer stay', on({ idle: true, turns: 2, curation: { protectTailTokens: 0 }, script: [mark(drop('S1', 'S1', 'over')), DONE] }, async (host) => {
  await host.curate()
  assert.match(lastText(host.model.calls[0]), new RegExp(`${like(INSTRUCTION.protected).source}[^]*\n— +seq \\d+–\\d+ .* \\[protected\\]`))
  assert.match(JSON.stringify(host.messages()), /问题 2：ORIGINAL-2.*回答 2：ORIGINAL-2/)
  assert.doesNotMatch(JSON.stringify(host.messages()), /ORIGINAL-1/)
}))

test('nothing keeps listening to a combined signal, which Node would keep for good with all that hangs on it', on({
  idle: true, curation: { thresholdTokens: 900_000, provider: 'fake', model: 'other' }, script: [cmd({ op: 'view', segments: ['S1'] }), DONE, DONE],
}, async (host) => {
  const made = []
  const { any } = AbortSignal
  const spy = mock.method(AbortSignal, 'any', (signals) => {
    made.push(any(signals))
    return made.at(-1)
  })
  try {
    for (let step = 0; step < 5; step += 1) await host.step()
    assert.ok(made.length >= 5)
    await host.curate()
    assert.equal((await host.lastRecord()).outcome, 'done')
    assert.deepEqual(made.filter(signal => getEventListeners(signal, 'abort').length > 0), [])
  } finally {
    spy.mock.restore()
  }
}))

test('unloading the plugin ends an open curation without changing the conversation', on({ script: ['hang'], idle: true }, async (host) => {
  const before = host.messages()
  await host.engine.runCommand({ agent: host.agent, rawInput: '' })
  await until(() => host.model.calls.length === 1)
  await host.plugin.dispose()
  assert.match(host.events('command/done')[0].data.text, /整理中断了/)
  assert.deepEqual(host.messages(), before)
}))

test('a curation the process never finished gets its row closed when the session is loaded again', async () => {
  const first = await makeHost({ script: ['hang'] })
  const step = first.step()
  await until(() => first.model.calls.length === 1)
  // The process dies here: the log and the state on disk are all that is left.
  await first.ctx.get('sessions').flush(first.session)
  const running = (await first.engine.records.state('session-real')).running
  assert.equal(running.commandId, first.events('command/run')[0].data.commandId)
  first.engine.closeRow = () => {}
  await first.dispose({ keep: true })
  await step

  const second = await makeHost({ root: first.root, resume: 'session-real', idle: true, script: [ENOUGH, DONE] })
  try {
    await until(() => second.events('command/done').length === 1)
    const [done] = second.events('command/done')
    assert.equal(done.data.commandId, running.commandId)
    assert.match(done.data.text, /整理中断了/)
    await second.step()
    assert.ok(second.model.calls.length > 0, 'an interrupted curation is due again at once')
    await until(async () => (await second.engine.records.state('session-real')).running === null)
  } finally {
    await second.dispose()
  }
})

// ---------------------------------------------------------------- panel

test('the overview answers what the panel asks', on({ script: [ENOUGH, DONE] }, async (host) => {
  await host.step()
  const overview = await host.engine.handleRequest({ action: 'overview', sessionId: 'session-real' })
  assert.deepEqual([overview.live, overview.busy, overview.subagent, overview.progress], [true, false, false, null])
  assert.equal(overview.policy.threshold, 7000)
  assert.ok(overview.tokens >= host.tokens() && overview.tokens <= 4900, String(overview.tokens))
  assert.deepEqual(overview.coexist, { warnings: [] })
  assert.equal(overview.history[0].summarized, 1)
  const record = await host.engine.handleRequest({ action: 'record', sessionId: 'session-real', id: overview.history[0].id })
  const read = await host.engine.handleRequest({ action: 'archive', path: record.rounds[0].applied[0].archive })
  assert.match(read.text, /ORIGINAL-1 /)
  await assert.rejects(host.engine.handleRequest({ action: 'archive', path: '/etc/passwd' }), /not an archive file/)
  await assert.rejects(host.engine.handleRequest({ action: 'archive', path: join(host.root, 'curation', 'archive', '..', 'records') }), /not an archive file/)
}))

test('progress counts the marks of earlier rounds too', on({
  script: [mark(drop('S1', 'S1', '甲'), drop('S2', 'S2', '乙')), cmd({ op: 'preview' }), mark(drop('S3', 'S3', '丙')), 'hang'],
  curation: { maxSteps: 2 },
}, async (host) => {
  const step = host.step()
  await until(() => host.model.calls.length === 4)
  assert.equal((await host.engine.overview('session-real')).progress.marks, 3)
  await host.engine.stopCuration('session-real')
  await step
}))

test('the stream sends progress while a curation runs', on({ script: ['hang'], idle: true }, async (host) => {
  const seen = []
  const api = host.ctx.get('selfCuration').api
  const off = api.subscribe('session-real', () => { seen.push(host.engine.rooms.get('session-real')?.progress.phase) })
  await host.engine.handleRequest({ action: 'curate', sessionId: 'session-real', note: '留住接口' })
  await until(() => host.model.calls.length === 1)
  const { progress, busy } = await host.engine.overview('session-real')
  assert.equal(busy, true)
  assert.deepEqual([progress.phase, progress.trigger, progress.note, progress.step], ['curating', 'manual', '留住接口', 1])
  await host.engine.stopCuration('session-real')
  await until(() => host.engine.rooms.size === 0)
  off()
  assert.ok(seen.includes('opening') && seen.includes('curating'))
}))

test('everything kept about a session goes when DSH says it was deleted', on({ script: [ENOUGH, DONE] }, async (host) => {
  await host.step()
  assert.equal((await host.history()).length, 1)
  await host.ctx.parallel('workspace/session-deleted', { sessionIds: ['session-real'] })
  await until(async () => (await host.history()).length === 0)
}))

test('turned off, the plugin leaves everything to DSH', on({ script: [], curation: { conversations: 'none' } }, async (host) => {
  await host.step()
  assert.match((await host.engine.runCommand({ agent: host.agent, rawInput: '' })).text, /已在插件设置里关闭/)
  await assert.rejects(host.engine.handleRequest({ action: 'curate', sessionId: 'session-real' }), /turned off/)
}))

test('with a limit for the curation space, a large context is curated late and still shown in full', on({
  turns: 1, idle: true, filler: 'x'.repeat(12_000), count: text => text.length * 2, script: [`${mark(drop('S1', 'S9', '早期话题'))}\n${DONE}`],
  curation: { thresholdTokens: 0, roomLimitTokens: 100_000 },
}, async (host) => {
  // DSH 0.3 compacts at 80% of the window, 0.4 at 90%. A turn is 48K.
  const { threshold } = (await host.engine.handleRequest({ action: 'overview', sessionId: host.session.id })).policy
  assert.ok(threshold >= 800_000, `at ${threshold}`)
  for (let turn = 2; (turn - 1) * 48_000 < threshold; turn += 1) host.addTurn(turn)
  host.session.append('turn/start', { turn: 99 })
  host.agent.phase = 'running'
  await host.step([personSays('接着做')])
  const record = await host.lastRecord()
  assert.equal(record.outcome, 'done')
  assert.equal(record.trigger, 'pressure')
  assert.deepEqual(record.rounds[0].folded, [])
}))

test('a new conversation shows its size as soon as the first request is out, not only after the answer', on({ idle: true, turns: 0 }, async (host) => {
  const closing = new AbortController()
  const frames = host.ctx.get('selfCuration').watch('session-real', closing.signal)
  const next = async () => (await frames.next()).value.overview
  assert.deepEqual([(await next()).tokens, host.agent.status], [null, 'idle'])
  const started = Date.now()
  host.agent.phase = 'running'
  host.ctx.emit('agent/status', { agent: host.agent, status: 'running' })
  assert.deepEqual([(await next()).tokens, host.agent.status], [null, 'running'])
  host.addTurn(1, { result: 'x', finish: false })
  assert.ok((await next()).tokens > 0)
  assert.ok(Date.now() - started < 5000)
  closing.abort()
  await frames.return()
}))
