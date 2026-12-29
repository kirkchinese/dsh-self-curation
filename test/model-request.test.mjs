/** The model's queue, timing and reminders on a real DSH session. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import compaction from '@deepseek-ai/dsh-compaction/package.json' with { type: 'json' }
import { ANY, cmd, lastText, like } from './helpers.mjs'
import { INSTRUCTION, REPLY } from '../src/prompts.js'
import { makeHost, personSays } from './host.mjs'
import { fmtCompact } from '../src/text.js'
import { buildSnapshot } from '../src/snapshot.js'
import { redact } from '../src/records.js'
import { requestSchema } from '../src/remote.js'
import { replaceRanges } from '../src/transaction.js'
import { activity, lastCacheUse } from '../src/model-request.js'
import { stamp } from '../src/history.js'

const id = 'session-real'
const done = cmd({ op: 'done' })
const notes = 'Keep /root/example and the reason for 42'
const signal = new AbortController().signal
const on = (curation, body, options = {}) => async t => {
  const h = await makeHost({ script: [done], repeat: true, ...options, curation: { thresholdTokens: 12000, ...curation } })
  t.after(() => h.ctx.get('sessions') && h.dispose())
  const tools = new Map()
  const register = definition => {
    assert.ok(!tools.has(definition.name))
    tools.set(definition.name, definition)
    return () => tools.delete(definition.name)
  }
  h.agent.ctx = { get: name => name === 'tools' ? { register } : undefined }
  const { engine, agent } = h
  if (options.midChat || !agent.session.requestHeader()) await engine.adoptChoice(agent, 'resume')
  else engine.requests.attach(agent, 'idle')
  const ask = args => tools.get('curate_context').execute({ notes, ...args }, { agent, signal })
  const state = () => engine.records.state(id)
  const request = (action, fields) => engine.handleRequest(requestSchema.parse({ action, sessionId: id, ...fields }))
  const configure = patch => Object.defineProperty(engine, 'curation', { value: { ...engine.curation, ...patch }, configurable: true })
  await body({ ...h, ask, tools, state, request, configure })
}

test('request lines follow the effective window and old settings are ignored', on({ targetRatio: 0.5, language: 'en', thresholdTokens: 0 }, async ({ engine, agent, configure }) => {
  for (const old of ['targetRatio', 'language']) assert.ok(!(old in engine.curation))
  const current = async () => (await engine.conditions(agent, [], signal, { provider: 'fake', model: 'astra' })).policy
  // 100K below the window, unless DSH's own compaction starts before that, as it does in 0.3.
  assert.equal((await current()).threshold, compaction.version.startsWith('0.3.') ? 697600 : 772000)
  for (const ratio of ['60', '40', '50', '70', '80', '0']) {
    configure({ requestRatio: ratio, roomLimitTokens: 0 })
    const policy = await current()
    assert.equal(policy.threshold, 566800)
    assert.equal(policy.requestAt, 566800 * Number(ratio) / 100)
  }
}, { windows: { astra: 872000 } }))

test('only one conversation gets a tool; its declaration is stable and stays after off', on({ conversations: 'chosen' }, async ({ agent, tools, ask, request, configure, plugin }) => {
  assert.equal(tools.size, 0)
  await request('session', { automatic: true })
  const tool = tools.get('curate_context')
  assert.ok(tool)
  assert.doesNotMatch(tool.description, /\d|Claude|GPT|DeepSeek/)
  await request('session', { automatic: false })
  assert.equal(tool, tools.get('curate_context'))
  assert.match((await ask()).text, like(REPLY.off))
  await request('session', { automatic: true })
  configure({ modelRequests: false })
  assert.match((await ask()).text, like(REPLY.disabled))
  assert.equal(agent.status, 'running')
  await plugin.dispose()
  assert.equal(tools.size, 0)
}, { turns: 0 }))

for (const [what, curation, options] of [['subagent', { subagents: true }, { meta: { origin: 'subagent' } }], ['model requests off', { modelRequests: false }], ['mid-chat', {}, { midChat: true }]]) {
  test(`no new tool or reminder: ${what}`, on(curation, async ({ tools, step }) => {
    const message = personSays('next')
    assert.deepEqual((await step([message])).messages, [message])
    assert.equal(tools.size, 0)
  }, options))
}

test('a fresh conversation gets both tools immediately', on({}, async ({ tools }) => assert.deepEqual([...tools.keys()], ['curate_context', 'recall_context']), { turns: 0 }))
test('mid-chat: wait for idle curation, not one at pre-step', on({}, async h => {
  const { tools, request, step, rest } = h
  assert.equal(tools.size, 0)
  await request('curate')
  await step()
  assert.equal(tools.size, 0)
  await rest()
  await h.curate()
  assert.equal(tools.size, 2)
}, { midChat: true, script: ['S1', 'S2'].map(segment => `${cmd({ op: 'mark', actions: [{ action: 'drop', segment }] })}\n${done}`) }))

test('mid-chat: only a successful idle external compaction admits the tool', on({}, async ({ ctx, session, tools, engine }) => {
  session.append('compaction/start', { compactionId: 'failed', turn: null })
  session.append('compaction/end', { compactionId: 'failed', turn: null, error: 'failed' })
  assert.equal(tools.size, 0)
  const content = [{ type: 'text', text: 'summary' }]
  replaceRanges({ session, meter: ctx.get('tokenMeter'), items: [{ seqs: session.surface.nodes.slice(1, 3), content, summary: content, provider: 'fake', model: 'fake' }] })
  await Promise.all(engine.active)
  assert.equal(tools.size, 2)
}, { midChat: true, idle: true }))

test('idle done without a mark leaves the tool list untouched', on({}, async h => {
  await h.curate()
  assert.equal((await h.lastRecord()).outcome, 'done')
  assert.equal(h.tools.size, 0)
}, { midChat: true, idle: true }))

test('turn/start synchronously checks the latest assistant time before DSH captures tools', on({}, async ({ session, tools, events }) => {
  const time = events('assistant/message').at(-1).time
  const now = Date.now
  try {
    Date.now = () => time + 70 * 60_000
    session.append('turn/start', { turn: 9 })
    assert.equal(tools.size, 0)
    session.append('turn/end', { turn: 9, reason: { kind: 'completed' } })
    Date.now = () => time + 70 * 60_000 + 1
    session.append('turn/start', { turn: 10 })
    assert.equal(tools.size, 2)
  } finally { Date.now = now }
}, { midChat: true, idle: true }))

test('cache age includes attempts, fork time, settled, running and orphaned jobs and descendants', () => {
  const indexes = new WeakMap()
  const now = 10_000_000
  const started = now - 500_000
  const entries = [{ type: 'assistant/message', time: 100 }]
  let reads = 0
  const session = { id, header: { createdAt: 1 }, get seq() { return entries.length }, eventAt(i) { reads++; return entries[i] } }
  const since = (jobs = [], running = 0) => lastCacheUse(activity(session, indexes), now, started, jobs, running)
  assert.ok(now - since() > 70 * 60_000)
  assert.equal(lastCacheUse(activity({ ...session, header: { createdAt: now - 1 } }, indexes), now, started, [], 0), now - 1)
  entries.push({ type: 'assistant/attempt', time: now - 100_000 })
  assert.equal(since(), now - 100_000)
  entries.push({ type: 'job/registered', data: { jobId: 'watch' } })
  for (const status of ['running', 'stopping']) assert.equal(since([{ id: 'watch', owner: id, status }]), now)
  assert.equal(since([{ id: 'another', status: 'running' }]), now - 100_000)
  assert.equal(lastCacheUse(activity(session, indexes), now, now - 100, [], 0), now - 100)
  entries.push({ type: 'job/settled', data: { jobId: 'watch', finishedAt: now - 50 } })
  assert.equal(since(), now - 50)
  assert.equal(since([], 1), now)
  assert.equal(since([], null), now)
  assert.equal(reads, entries.length + 1, 'each new entry once, plus the fork')
})

test('only a live reminder counts; it is not a person or a segment boundary', on({}, async h => {
  const message = personSays('next')
  const [first, reminder] = (await h.step([message])).messages
  assert.equal(first, message)
  assert.equal(reminder.source.kind, 'self-curation')
  assert.match(reminder.content[0].text, /^\[CONTEXT \| used=\d+\.\d+k\/1M \(1%\) \| request_from=7\.2k \| auto_at=12k\]$/)
  h.session.append('user/message', reminder, { surfaceOp: 'append' })
  const { size } = await h.engine.conditions(h.agent, [])
  const snapshot = buildSnapshot(h.session, size, { protectTailTokens: 0, segmentTokens: 1e6 }, { window: 1e6 })
  assert.equal(snapshot.nodes.at(-1).kind, 'context')
  assert.equal(snapshot.segments.length, 8)
  assert.deepEqual((await h.step([message])).messages, [message])
  await h.ask()
  assert.deepEqual((await h.step([message])).messages, [message])
}))

test('a successful curation renews the reminder even when its original survived', on({ retryGrowthTokens: 0 }, async h => {
  const ask = () => h.step([personSays('hi')])
  const reminder = (await ask()).messages[1]
  h.session.append('user/message', reminder, { surfaceOp: 'append' })
  assert.equal((await ask()).messages.length, 1)
  await h.request('curate')
  await ask()
  assert.ok(h.messages().some(m => m.id === reminder.id))
  assert.equal((await ask()).messages.length, 2)
}))

test('a failing reminder scan never blocks a real step', on({}, async h => {
  h.engine.requests.activity = () => { throw new Error('broken log') }
  const messages = [personSays('keep working')]
  assert.deepEqual(await h.step(messages), { kind: 'enter', messages })
  assert.ok(h.warnings.some(text => /reminder skipped.*broken log/.test(text)))
}))

test('unrestricted requests still wait until 60% to remind', on({ requestRatio: '0', thresholdTokens: 20000 }, async h => {
  assert.equal((await h.step([personSays('hi')])).messages.length, 1)
  assert.match((await h.step([personSays('x'.repeat(20000))])).messages.at(-1).content[0].text, /^\[CONTEXT \| used=.* \| request_from=0 \| auto_at=20k\]$/)
  assert.equal((await h.ask()).accepted, true)
}))

for (const when of ['turn_end', 'next_step']) {
  test(`below threshold ${when} is queued but skipped on a normal end`, on({ thresholdTokens: 20000 }, async h => {
    const { pressure } = await h.engine.conditions(h.agent, [])
    const reply = await h.ask({ when })
    assert.ok(reply.accepted)
    const timing = when === 'next_step' ? REPLY.moved(REPLY.unmet) : REPLY.turn_end
    assert.equal(reply.text, `${REPLY.saved(1)} ${timing} ${REPLY.early(fmtCompact(pressure), '12k')}`)
    assert.equal((await h.state()).modelRequest.when, 'turn_end')
    await h.rest()
    assert.equal(h.model.calls.length, 0)
    assert.equal((await h.state()).requested, false)
    assert.equal(activity(h.session).points.at(-1).notes, notes)
  }))
}

test('a request can become eligible after enqueue, or ineligible before the next turn wins the race', on({ thresholdTokens: 20000 }, async h => {
  await h.ask({ when: 'next_step' })
  h.configure({ thresholdTokens: 12000 })
  await h.rest()
  assert.equal(h.model.calls.length, 2)
  h.session.append('turn/start', { turn: 10 })
  h.agent.phase = 'running'
  h.configure({ retryGrowthTokens: 0 })
  await h.ask()
  h.session.append('turn/end', { turn: 10, reason: { kind: 'completed' } })
  h.session.append('turn/start', { turn: 11 })
  h.configure({ retryGrowthTokens: 32000 })
  await h.step([personSays('continue')])
  assert.equal(h.model.calls.length, 2)
  assert.equal((await h.state()).requested, false)
}))

test('next_step waits for 16 steps after successful curation, not before the first one', on({ retryGrowthTokens: 0 }, async h => {
  assert.equal((await h.ask({ when: 'next_step' })).text, `${REPLY.saved(1)} ${REPLY.next_step}`)
  await h.step()
  for (let step = 1; step <= 16; step++) {
    h.session.append('step/start', { turn: 9, step })
    h.session.append('step/end', { turn: 9, step })
    if (step === 15) {
      assert.match((await h.ask({ when: 'next_step' })).text, like(REPLY.moved(REPLY.steps(15))))
      await h.request('stop')
    }
  }
  assert.equal((await h.ask({ when: 'next_step' })).text, `${REPLY.saved(4)} ${REPLY.next_step}`)
}))

test('only running jobs launched this turn delay next_step; descendants and unknown capacity delay it too', on({}, async h => {
  const get = h.engine.ctx.get.bind(h.engine.ctx)
  let running = 0
  const jobs = [{ id: 'watch', owner: id, status: 'running' }, { id: 'current', owner: id, status: 'stopping' }, { id: 'other', status: 'running' }]
  h.engine.ctx.get = name => name === 'jobs' ? { list: () => jobs } : name === 'subagents' ? { capacityOf: () => ({ running }) } : get(name)
  const request = async (point, reason) => {
    const reply = await h.ask({ when: 'next_step' })
    assert.equal(reply.text, `${REPLY.saved(point)} ${reason ? REPLY.moved(reason) : REPLY.next_step}`)
    await h.request('stop')
  }
  h.session.append('job/registered', { jobId: 'current' })
  h.session.append('job/registered', { jobId: 'other' })
  await request(1, REPLY.jobs(1))
  jobs[1].status = 'completed'
  await request(2)
  running = null
  await request(3, REPLY.unknown)
  running = 2
  await request(4, REPLY.agents(2))
}))

test('the 20 percent and 10 percent limits differ, including at turn end', on({ requestRatio: '0' }, async h => {
  const { engine, session, agent } = h
  const now = await engine.conditions(agent, [])
  const available = buildSnapshot(session, now.size, engine.curation, now.policy).curatableTokens
  const limits = pressure => engine.requests.limits(session, { ...now, pressure })
  assert.deepEqual(limits(available * 5), {})
  // Of two sizes that have to be reached, it names the larger one.
  const until = (requestAt, lastSize) => engine.requests.limits(session, { ...now, pressure: 9000, policy: { ...now.policy, requestAt }, state: { ...now.state, lastSize } }).end
  assert.equal(until(390000, 100000), REPLY.early('9k', '390k'))
  assert.equal(until(390000, 380000), REPLY.wait('9k', '412k', '32k'))
  assert.match(limits(available * 5 + 1).interrupt, /20%/)
  assert.ok(!limits(available * 10).end)
  assert.match(limits(available * 10 + 1).end, /10%/)
  h.configure({ protectTailTokens: 50000 })
  assert.match((await h.ask({ when: 'next_step' })).text, like(`${REPLY.moved(REPLY.unmet)} ${REPLY.little(0)}`))
  await h.rest()
  assert.equal(h.model.calls.length, 0)
}))

test('early, too little and cooldown queue for later; invalid and duplicate requests do not', on({ thresholdTokens: 20000 }, async h => {
  assert.match((await h.ask()).text, like(REPLY.early(ANY, '12k')))
  assert.equal((await h.step([personSays('hi')])).messages.length, 1)
  assert.equal((await h.state()).modelRequest.when, 'turn_end')
  await h.request('stop')
  h.configure({ requestRatio: '0', protectTailTokens: 50000 })
  assert.match((await h.ask()).text, like(REPLY.little(0)))
  await h.request('stop')
  h.configure({ protectTailTokens: 500 })
  await assert.rejects(h.ask({ notes: ' ' }), /16000/)
  assert.equal((await h.ask({ when: 'next_step', notes: 'a'.repeat(16001) })).accepted, true)
  assert.match((await h.ask()).text, like(REPLY.busy))
  await h.step()
  assert.equal((await h.lastRecord()).notes.length, 16000)
  assert.equal((await h.state()).holdUntil, (await h.lastRecord()).after + 32000)
  assert.match((await h.ask()).text, like(REPLY.wait(ANY, ANY, '32k')))
  await h.request('stop')
  h.configure({ retryGrowthTokens: 0 })
  await h.ask()
}))

test('cooldown survives even below the automatic hold line and suppresses the reminder', on({ thresholdTokens: 100000, requestRatio: '0' }, async h => {
  await h.ask({ when: 'next_step' })
  await h.step()
  assert.equal((await h.state()).holdUntil, null)
  assert.match((await h.ask()).text, like(REPLY.wait(ANY, ANY, '32k')))
  assert.equal((await h.step([personSays('next')])).messages.length, 1)
  await h.request('curate', { note: 'override' })
  await h.step()
  assert.equal((await h.lastRecord()).trigger, 'manual')
}))

for (const how of ['stop', 'command', 'off']) {
  test(`turn_end cancelled via ${how}`, on({}, async h => {
    await h.ask()
    if (how === 'command') await h.engine.runCommand({ agent: h.agent, rawInput: 'stop' })
    else if (how === 'off') await h.request('session', { automatic: false })
    else await h.request('stop')
    assert.equal((await h.state()).modelRequest, null)
    await h.rest()
    assert.equal(h.model.calls.length, 0)
    assert.deepEqual(activity(h.session).points.map(p => p.notes), [notes])
  }))
}

const revised = '使用用户修正的数字 812。\n  保留缩进。'
const editPending = async (h, title = '订单验收') => {
  await h.ask({ title })
  await h.request('notes', { turn: 9, notes: '未定稿' })
  await h.request('notes', { turn: 9, notes: revised })
}

for (const how of ['panel', 'command', 'threshold', 'cancelled turn', 'off', 'requests disabled', 'model switch', 'manual replacement']) {
  test(`withdrawn edits survive once: ${how}`, on({}, async h => {
    await editPending(h)
    const before = h.messages()
    if (how === 'panel') await Promise.all([h.request('stop'), h.request('stop')])
    if (how === 'command') assert.equal((await h.engine.runCommand({ agent: h.agent, rawInput: 'stop' })).kind, 'success')
    if (how === 'off') await h.request('session', { automatic: false })
    if (how === 'manual replacement') await h.request('curate', { note: '现在整理' })
    if (how === 'model switch') {
      h.configure({ safetyMarginTokens: 1000000 })
      await h.step([], signal, { provider: 'fake', model: 'smaller' })
    }
    if (how === 'cancelled turn') {
      h.session.append('turn/end', { turn: 9, reason: { kind: 'cancelled' } })
      h.agent.phase = 'idle'
      await h.engine.onIdle(h.agent)
    }
    if (how === 'threshold' || how === 'requests disabled') {
      h.configure(how === 'threshold' ? { thresholdTokens: 90000 } : { modelRequests: false })
      await h.rest()
    }
    assert.equal((await h.state()).modelRequest, null)
    assert.equal((await h.state()).requested, how === 'manual replacement')
    assert.equal(h.model.calls.length, 0)
    assert.deepEqual(h.messages(), before)
    const points = activity(h.session).points.filter(p => p.kind !== 'curation')
    assert.deepEqual(points.map(p => [p.kind, p.title, p.notes]), [['model', '订单验收', notes], ['user', '订单验收（改过）', revised]])
    const [point] = (await h.request('overview')).timeline.points.filter(p => p.kind === 'user')
    assert.equal(point.title, '订单验收（改过）')
    const result = await h.engine.requests.recall.execute({ checkpoint: point.number }, { agent: h.agent, signal })
    assert.ok(result.text.includes(revised))
    assert.doesNotMatch(result.text, /未定稿/)
  }, { windows: { smaller: 64000 } }))
}

test('manual curation can consume an edit before idle without inheriting the model threshold', on({ thresholdTokens: 90000 }, async h => {
  await editPending(h)
  h.session.append('turn/end', { turn: 9, reason: { kind: 'completed' } })
  h.agent.phase = 'idle'
  const { run } = await h.engine.requestCuration(id, { note: '现在整理' })
  const result = await run
  assert.equal(result.trigger, 'manual')
  assert.equal(result.notes, revised)
  assert.deepEqual(activity(h.session).points.map(p => p.kind), ['model', 'curation'])
  assert.equal((await h.state()).modelRequest, null)
}))

test('edited checkpoint keeps its English suffix, code points and text after restart', on({}, async h => {
  h.session.append('user/message', personSays('Please check the order.'), { surfaceOp: 'append' })
  await editPending(h, '🌲'.repeat(80))
  await h.request('stop')
  const title = activity(h.session).points.at(-1).title
  assert.equal(Array.from(title).length, 80)
  assert.match(title, /^🌲+… \(edited\)$/u)
  await h.dispose({ keep: true })
  const again = await makeHost({ root: h.root, resume: id, idle: true })
  try {
    assert.equal((await again.engine.records.state(id)).requested, false)
    const timeline = (await again.engine.overview(id)).timeline
    assert.equal(timeline.points.length, 2)
    assert.equal(timeline.points[0].title, title)
    const read = await again.engine.requests.recall.execute({ checkpoint: 2 }, { agent: again.agent, signal })
    assert.ok(read.text.includes(revised))
  } finally { await again.dispose() }
}))

for (const issue of ['session not loaded', 'unloading', 'checkpoint write failure']) {
  test(`withdrawal succeeds despite ${issue}`, on({}, async h => {
    await editPending(h)
    if (issue === 'session not loaded') h.agents.delete(id)
    if (issue === 'unloading') h.engine.lifetime.abort()
    if (issue === 'checkpoint write failure') {
      const append = h.session.append.bind(h.session)
      h.session.append = (type, data, ...args) => {
        if (type === 'command/run' && data.commandId.startsWith('save-')) throw new Error('simulated save failure')
        return append(type, data, ...args)
      }
    }
    assert.equal(await h.engine.stopCuration(id), 'unqueued')
    assert.equal((await h.state()).requested, false)
    assert.equal(activity(h.session).points.length, 1)
    if (issue === 'checkpoint write failure') assert.match(h.warnings.join('\n'), /simulated save failure/)
  }))
}

test('turn_end waits below pressure in this turn; idle consumes the edited notes exactly once', on({}, async h => {
  await h.ask()
  for (let i = 0; i < 3; i++) assert.equal((await h.step([personSays('x')])).messages.length, 1)
  assert.equal(h.model.calls.length, 0)
  const { modelRequest } = await h.request('overview')
  assert.deepEqual(modelRequest, { point: 1, turn: 9, notes, when: 'turn_end' })
  const edit = { notes: 'updated', turn: 9 }
  await h.request('notes', edit)
  await h.rest()
  assert.equal((await h.state()).modelRequest, null)
  await assert.rejects(h.request('notes', edit), /no longer/)
  assert.equal((await h.history()).length, 1)
  const record = await h.lastRecord()
  assert.equal(record.trigger, 'model')
  assert.equal(record.notes, 'updated')
  assert.equal(record.note, undefined)
  assert.equal(redact(record).notes, undefined)
}))

test('a curation that another model asked for does not say that the reader did', on({ provider: 'fake', model: 'smaller' }, async h => {
  await h.ask({ notes: 'Goal: the export. Next: check /srv/export.csv.' })
  await h.rest()
  assert.equal(h.model.calls[0].model, 'smaller')
  const instruction = lastText(h.model.calls[0])
  assert.ok(instruction.includes(INSTRUCTION.why.other))
  assert.ok(!instruction.includes(INSTRUCTION.why.model))
}, { windows: { smaller: 500_000 }, script: [done, done] }))

for (const [name, script, edit] of [['kept'], ['edited in the panel', undefined, true], ['written again', cmd({ op: 'notes', text: 'Tests: 3 of 40 failed. Next: look at the first one.' })]]) {
  test(`notes carry the time they were written, not that of the curation: ${name}`, on({}, async h => {
    const { now } = Date
    const later = async (minutes, act) => { Date.now = () => now() + minutes * 60_000; try { return await act() } finally { Date.now = now } }
    await h.ask({ notes: 'Tests: not run yet. Next: run them.' })
    const asked = stamp(activity(h.session).points.at(-1).time)
    if (edit) await later(20, () => h.request('notes', { turn: 9, notes: 'Tests: run them on Windows too.' }))
    await later(40, () => h.rest())
    const [, written] = /\[Notes \| ([^\]]+)\]/.exec(JSON.stringify(h.messages()))
    const at = minutes => stamp(now() + minutes * 60_000)
    const near = minutes => [at(minutes), stamp(now() + minutes * 60_000 - 60_000)]
    assert.ok(name === 'kept' ? written === asked : near(edit ? 20 : 40).includes(written), `${written}, asked ${asked}`)
    const instruction = lastText(h.model.calls[0])
    if (!edit) assert.ok(instruction.includes(INSTRUCTION.keepNotes(undefined, asked)))
  }, { script: [[script, cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S1', text: 'done' }] }), done].filter(Boolean).join('\n')] }))
}

test('once the notes are written anew, a further round takes them for its own', on({ maxSteps: 1 }, async h => {
  await h.ask({ notes: 'Tests: not run yet. Next: run them.' })
  await h.rest()
  const [first, second] = h.model.calls.map(lastText)
  assert.match(first, like(INSTRUCTION.keepNotes(undefined, ANY)))
  assert.ok(second.includes(INSTRUCTION.keepNotes()))
}, { script: [`${cmd({ op: 'notes', text: 'Tests: 3 of 40 failed. Next: look at the first one.' })}\n${cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S1', text: 'done' }] })}`, done, done] }))

for (const edited of [false, true]) {
  test(`requested notes need no rewrite and stay verbatim: panel edit=${edited}`, on({}, async h => {
    const original = 'Model notes: keep A-104.\n  /src/path  \n原话：低于 -6.4℃ 充不进电。'
    const expected = edited ? '面板改动：改用 B-205。\n\n  明天复核  \nHold the release.' : original
    await h.ask({ notes: original })
    if (edited) await h.request('notes', { turn: 9, notes: expected })
    await h.rest()
    assert.equal(h.model.calls.length, 1)
    const instruction = lastText(h.model.calls[0])
    assert.match(instruction, like(INSTRUCTION.why.model))
    assert.match(instruction, like(edited ? INSTRUCTION.fixedNotes() : INSTRUCTION.keepNotes(undefined, ANY)))
    assert.match(instruction, like(`1. ${edited ? INSTRUCTION.noteStep.add : INSTRUCTION.noteStep.check}`))
    assert.doesNotMatch(instruction, like(`1. ${INSTRUCTION.noteStep.write}`))
    assert.equal(instruction.split(expected).length, 2)
    const after = h.messages().flatMap(m => m.content.map(b => b.text)).join('\n')
    assert.equal(after.split(expected).length, 2)
    if (edited) for (const body of [instruction, after]) assert.ok(!body.includes(original))
    assert.equal((await h.lastRecord()).notes, expected)
    assert.deepEqual(activity(h.session).points.map(p => p.kind), ['model', 'curation'])
  }, { script: [[cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S1', text: 'done' }] }), done].join('\n')] }))
}

test('a panel edit stays before rewritten model notes and is saved with the automatic point', on({}, async h => {
  await h.ask()
  await h.request('notes', { notes: '用户保留这一行', turn: 9 })
  await h.rest()
  const expected = '用户保留这一行\n模型定稿'
  assert.equal((await h.lastRecord()).notes, expected)
  assert.equal(activity(h.session).points.at(-1).notes, expected)
  assert.ok(h.messages()[1].content[0].text.includes(expected))
  assert.doesNotMatch(JSON.stringify(h.messages()), /模型初稿/)
}, { script: [[cmd({ op: 'notes', text: '模型初稿' }), cmd({ op: 'notes', text: '模型定稿' }), cmd({ op: 'mark', actions: [{ segment: 'S1', action: 'drop', text: '已处理' }] }), done].join('\n')] }))

test('turn_end yields to automatic pressure without losing notes or repeating', on({}, async h => {
  await h.ask()
  await h.step([personSays('x'.repeat(20000))])
  assert.equal((await h.history()).length, 1)
  assert.equal((await h.lastRecord()).notes, notes)
  assert.equal((await h.state()).requested, false)
  await h.rest()
  assert.equal((await h.history()).length, 1)
}))

for (const manual of [false, true]) {
  test(`a stopped turn cancels only the model request (manual: ${manual})`, on({}, async h => {
    if (manual) await h.request('curate')
    else await h.ask()
    h.session.append('turn/end', { turn: 9, reason: { kind: 'cancelled' } })
    h.agent.phase = 'idle'
    await h.engine.onIdle(h.agent)
    assert.equal(h.model.calls.length, manual ? 2 : 0)
    assert.equal((await h.state()).requested, false)
  }))
}

test('a model request refused during preparation is dequeued', on({}, async h => {
  await h.ask({ when: 'next_step' })
  h.configure({ safetyMarginTokens: 1000000 })
  await h.step()
  assert.equal((await h.state()).requested, false)
  assert.equal((await h.state()).modelRequest, null)
}))

test('a later compaction retires an obsolete cooldown', on({ requestRatio: '0' }, async h => {
  await h.engine.hold(id, 600000, 650000)
  assert.match((await h.ask()).text, like(REPLY.wait(ANY, '632k', '32k')))
  await h.request('stop')
  const content = [{ type: 'text', text: 'summary' }]
  replaceRanges({ session: h.session, meter: h.ctx.get('tokenMeter'), items: [{ seqs: h.session.surface.nodes.slice(1, 3), content, summary: content, provider: 'fake', model: 'fake' }] })
  const reply = await h.ask()
  for (const text of [REPLY.wait(ANY, ANY, ANY), REPLY.busy]) assert.doesNotMatch(reply.text, like(text))
}))

test('the next turn wins the idle race, including after a restart', on({}, async h => {
  await h.ask()
  h.session.append('turn/end', { turn: 9, reason: { kind: 'completed' } })
  await h.dispose({ keep: true })
  const reopened = await makeHost({ resume: id, root: h.root, turns: 9, script: [done, done] })
  try {
    reopened.session.append('turn/start', { turn: 10 })
    assert.equal((await reopened.engine.records.state(id)).modelRequest.turn, 9)
    await reopened.step([personSays('next')])
    assert.equal((await reopened.lastRecord()).trigger, 'model')
    assert.equal((await reopened.lastRecord()).notes, notes)
    assert.equal(reopened.model.calls.length, 2)
  } finally { await reopened.dispose() }
}))

test('page, release, cancellation and a checkpoint without the subscription pass through', on({}, async h => {
  const invoke = args => h.engine.requests.checkpoint({ agent: h.agent, name: 'cache_warmup_result', arguments: args }, () => 'passed')
  for (const args of [{ action: 'page' }, { action: 'release' }, { action: 'checkpoint', armCompaction: false }, { action: 'checkpoint' }]) assert.equal(await invoke(args), 'passed')
}))

test('the subscription can ask before the tool is attached; only its own queue is withdrawn', on({}, async h => {
  const { engine, agent, state, tools } = h
  assert.equal(tools.size, 0)
  const get = engine.ctx.get.bind(engine.ctx)
  const services = {
    loader: { entries: () => [{ options: { name: '@eddyskywalker/dsh-chatgpt-subscription' }, fiber: { state: 2 }, parent: { tree: { ctx: {} } } }] },
    pluginPackages: { packageOf: () => ({ version: '2.12.0' }) },
  }
  engine.ctx.get = name => services[name] ?? get(name)
  const call = args => engine.requests.checkpoint({ agent, name: 'cache_warmup_result', arguments: { action: 'checkpoint', ...args }, signal }, () => 'passed')
  for (const action of ['page', 'release']) assert.equal(await call({ action }), 'passed')
  assert.equal((await call()).isError, false)
  assert.deepEqual((await state()).modelRequest, { point: 1, checkpoint: true, turn: 9, notes: '', when: 'turn_end' })
  await h.request('notes', { turn: 9, notes: revised })
  assert.equal(await call({ armCompaction: false }), 'passed')
  assert.equal((await state()).requested, false)
  assert.deepEqual(activity(agent.session).points.map(p => p.notes), ['', revised])
  await h.request('curate', { note: 'manual' })
  await call({ armCompaction: false })
  assert.equal((await state()).note, 'manual')
  await h.request('stop')
  await call({ timing: 'next_safe_step', handoffNotes: 'numbers' })
  assert.equal((await state()).modelRequest.when, 'next_step')
  await h.step()
  assert.equal((await h.lastRecord()).notes, 'numbers')
  const deferred = await call({ timing: 'next_safe_step' })
  assert.equal(deferred.value.armed, true)
  assert.match(deferred.content[0].text, like(`${REPLY.converted} ${REPLY.saved(5)} ${REPLY.moved(REPLY.steps(0))} ${REPLY.wait(ANY, ANY, '32k')}`))
  assert.equal((await state()).modelRequest.when, 'turn_end')
  assert.equal(await call({ armCompaction: false }), 'passed')
  assert.equal((await state()).requested, false)
  await h.request('session', { automatic: false })
  assert.equal(await call(), 'passed')
}, { midChat: true }))
