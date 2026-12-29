/** The model's queue, timing and reminders on a real DSH session. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cmd, lastText } from './helpers.mjs'
import { makeHost, personSays } from './host.mjs'
import { buildSnapshot } from '../src/snapshot.js'
import { redact } from '../src/records.js'
import { requestSchema } from '../src/remote.js'
import { replaceRanges } from '../src/transaction.js'
import { activity, lastCacheUse } from '../src/model-request.js'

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

test('request lines follow the effective window and old settings are ignored', on({ targetRatio: 0.5, thresholdTokens: 0 }, async ({ engine, agent, configure }) => {
  assert.ok(!('targetRatio' in engine.curation))
  for (const ratio of ['60', '40', '50', '70', '80', '0']) {
    configure({ requestRatio: ratio })
    const { policy } = await engine.conditions(agent, [], signal, { provider: 'fake', model: 'astra' })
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
  assert.match((await ask()).text, /本对话的自动整理已关闭/)
  await request('session', { automatic: true })
  configure({ modelRequests: false })
  assert.match((await ask()).text, /设置中关闭了模型申请/)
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
    const reply = await h.ask({ when })
    assert.ok(reply.accepted)
    assert.match(reply.text, /条件：届时上下文达到 12k，当前约 [\d.]+k；未达到则取消。/)
    assert.equal(reply.text.includes('不能在下一步之前整理：条件尚未满足。已改为本轮结束时。条件：'), when === 'next_step')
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
  assert.match((await h.ask({ when: 'next_step' })).text, /^已保存存档点 1。将在下一步之前整理。$/)
  await h.step()
  for (let step = 1; step <= 16; step++) {
    h.session.append('step/start', { turn: 9, step })
    h.session.append('step/end', { turn: 9, step })
    if (step === 15) {
      assert.match((await h.ask({ when: 'next_step' })).text, /距上次整理 15 步，需要 16 步以上。已改为本轮结束时。/)
      await h.request('stop')
    }
  }
  assert.match((await h.ask({ when: 'next_step' })).text, /^已保存存档点 4。将在下一步之前整理。$/)
}))

test('only running jobs launched this turn delay next_step; descendants and unknown capacity delay it too', on({}, async h => {
  const get = h.engine.ctx.get.bind(h.engine.ctx)
  let running = 0
  const jobs = [{ id: 'watch', owner: id, status: 'running' }, { id: 'current', owner: id, status: 'stopping' }, { id: 'other', status: 'running' }]
  h.engine.ctx.get = name => name === 'jobs' ? { list: () => jobs } : name === 'subagents' ? { capacityOf: () => ({ running }) } : get(name)
  const request = async pattern => {
    const reply = await h.ask({ when: 'next_step' })
    assert.match(reply.text, pattern)
    await h.request('stop')
  }
  h.session.append('job/registered', { jobId: 'current' })
  h.session.append('job/registered', { jobId: 'other' })
  await request(/本轮启动的 1 个后台任务仍在运行/)
  jobs[1].status = 'completed'
  await request(/^已保存存档点 2。将在下一步之前整理。$/)
  running = null
  await request(/无法确认子代理和后台任务是否结束/)
  running = 2
  await request(/2 个子代理仍在运行/)
}))

test('the 20 percent and 10 percent limits differ, including at turn end', on({ requestRatio: '0' }, async h => {
  const { engine, session, agent } = h
  const now = await engine.conditions(agent, [])
  const available = buildSnapshot(session, now.size, engine.curation, now.policy).curatableTokens
  const limits = pressure => engine.requests.limits(session, { ...now, pressure })
  assert.deepEqual(limits(available * 5), {})
  assert.match(limits(available * 5 + 1).interrupt, /20%/)
  assert.ok(!limits(available * 10).end)
  assert.match(limits(available * 10 + 1).end, /10%/)
  h.configure({ protectTailTokens: 50000 })
  assert.match((await h.ask({ when: 'next_step' })).text, /不能在下一步之前整理：.*10%/)
  await h.rest()
  assert.equal(h.model.calls.length, 0)
}))

test('early, too little and cooldown queue for later; invalid and duplicate requests do not', on({ thresholdTokens: 20000 }, async h => {
  assert.match((await h.ask()).text, /到 12k/)
  assert.equal((await h.step([personSays('hi')])).messages.length, 1)
  assert.equal((await h.state()).modelRequest.when, 'turn_end')
  await h.request('stop')
  h.configure({ requestRatio: '0', protectTailTokens: 50000 })
  assert.match((await h.ask()).text, /条件：届时可释放 10% 以上，当前约 0%；未达到则取消。/)
  await h.request('stop')
  h.configure({ protectTailTokens: 500 })
  await assert.rejects(h.ask({ notes: ' ' }), /16000/)
  assert.equal((await h.ask({ when: 'next_step', notes: 'a'.repeat(16001) })).accepted, true)
  assert.match((await h.ask()).text, /已有整理在进行或等待执行/)
  await h.step()
  assert.equal((await h.lastRecord()).notes.length, 16000)
  assert.equal((await h.state()).holdUntil, (await h.lastRecord()).after + 32000)
  assert.match((await h.ask()).text, /上次整理后至少增长 32k/)
  await h.request('stop')
  h.configure({ retryGrowthTokens: 0 })
  await h.ask()
}))

test('cooldown survives even below the automatic hold line and suppresses the reminder', on({ thresholdTokens: 100000, requestRatio: '0', language: 'en' }, async h => {
  await h.ask({ when: 'next_step' })
  await h.step()
  assert.equal((await h.state()).holdUntil, null)
  assert.match((await h.ask()).text, /32k of growth since the last curation/)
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

test('edited checkpoint keeps its English suffix, code points and text after restart', on({ language: 'en' }, async h => {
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

for (const language of ['zh', 'en']) for (const edited of [false, true]) {
  test(`requested notes need no rewrite and stay verbatim: ${language}, panel edit=${edited}`, on({ language }, async h => {
    const original = 'Model notes: keep A-104.\n  /src/path  \n原话：低于 -6.4℃ 充不进电。'
    const expected = edited ? '面板改动：改用 B-205。\n\n  明天复核  \nHold the release.' : original
    await h.ask({ notes: original })
    if (edited) await h.request('notes', { turn: 9, notes: expected })
    await h.rest()
    assert.equal(h.model.calls.length, 1)
    const instruction = lastText(h.model.calls[0])
    const wording = language === 'zh'
      ? edited ? /1\. 要点：上面的要点由用户修改过，原样进入新的上下文.*补充的内容接在它后面/ : /1\. 要点：上面的要点原样进入新的上下文/
      : edited ? /1\. Notes: the user edited the notes above\. They enter the new context word for word/ : /1\. Notes: the notes above enter the new context word for word/
    assert.match(instruction, wording)
    assert.doesNotMatch(instruction, /1\. 要点：当前焦点|1\. Notes: current focus/)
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
  assert.match((await h.ask()).text, /上次整理后至少增长/)
  await h.request('stop')
  const content = [{ type: 'text', text: 'summary' }]
  replaceRanges({ session: h.session, meter: h.ctx.get('tokenMeter'), items: [{ seqs: h.session.surface.nodes.slice(1, 3), content, summary: content, provider: 'fake', model: 'fake' }] })
  assert.doesNotMatch((await h.ask()).text, /上次整理后至少增长|已有整理在进行或等待执行/)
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
  assert.match(deferred.content[0].text, /本对话由上下文整理处理 checkpoint。.*不能在下一步之前整理：.*32k/)
  assert.equal((await state()).modelRequest.when, 'turn_end')
  assert.equal(await call({ armCompaction: false }), 'passed')
  assert.equal((await state()).requested, false)
  await h.request('session', { automatic: false })
  assert.equal(await call(), 'passed')
}, { midChat: true }))
