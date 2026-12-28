/**
 * Which conversations are curated without being asked: the setting, what was
 * chosen for one of them, and what its forks, subagents and undone copies make of it.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { loggedChoice } from '../src/choice.js'
import { cmd } from './helpers.mjs'
import { makeHost } from './host.mjs'

const CUT = `${cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S1', to_segment: 'S5', text: '早期话题' }] })}\n${cmd({ op: 'done' })}`
const on = (options, body) => async () => {
  const host = await makeHost(options)
  try {
    await body(host)
  } finally {
    await host.dispose()
  }
}
const configure = (host, patch) => { host.engine.curationRef = { ...host.engine.curation, ...patch } }
const flip = (host, automatic, sessionId = 'session-real') => host.engine.handleRequest({ action: 'session', sessionId, automatic })
/** Type a command on an idle agent: DSH logs its run and its outcome around the plugin's answer. */
const type = async (host, rawInput, { session } = host) => {
  const commandId = `typed-${session.seq}`
  session.append('command/run', { commandId, name: 'curate', args: ` ${rawInput}`, source: { kind: 'user' } })
  const result = await host.engine.runCommand({ agent: host.agents.get(String(session.id)), rawInput })
  session.append('command/done', { commandId, ...result })
  return result
}
const automatic = (host, session = host.session) => host.engine.isAutomatic(String(session.id))
const runs = session => {
  const out = []
  for (let seq = 0; seq < Number(session.seq); seq += 1) {
    const { type, data } = session.eventAt(seq)
    if (type === 'command/run') out.push(data.args.trim())
  }
  return out
}

for (const [conversations, byDefault] of [['all', true], ['chosen', false], ['none', false]]) {
  for (const choice of [undefined, true, false]) {
    const expected = conversations !== 'none' && (choice ?? byDefault)
    test(`setting "${conversations}", conversation ${choice === undefined ? 'never touched' : choice ? 'on' : 'off'}: ${expected ? 'curated by itself' : 'left alone'}`, on({ script: [CUT] }, async (host) => {
      if (choice !== undefined) await flip(host, choice)
      configure(host, { conversations })
      const before = host.messages()
      await host.step()
      assert.equal(host.model.calls.length, expected ? 1 : 0)
      assert.equal((await host.engine.overview('session-real')).automatic, expected)
      if (expected) return
      assert.deepEqual(host.messages(), before)
      // Off means not by itself; the plugin turned off means not at all.
      const reply = await host.engine.runCommand({ agent: host.agent, rawInput: '' })
      assert.equal(reply.kind, conversations === 'none' ? 'error' : 'success')
      await host.step()
      assert.equal(host.model.calls.length, conversations === 'none' ? 0 : 1)
    }))
  }
}

test('changing the setting only changes conversations nobody chose for', on({ idle: true }, async (host) => {
  const [untouched, yes, no] = [await host.open('session-a'), await host.open('session-b'), await host.open('session-c')]
  await flip(host, true, 'session-b')
  await flip(host, false, 'session-c')
  const all = async () => [await automatic(host, untouched.session), await automatic(host, yes.session), await automatic(host, no.session)]
  assert.deepEqual(await all(), [true, true, false])
  configure(host, { conversations: 'chosen' })
  assert.deepEqual(await all(), [false, true, false])
  configure(host, { conversations: 'none' })
  assert.deepEqual(await all(), [false, false, false])
  await assert.rejects(flip(host, true, 'session-a'), /turned off/)
  assert.equal((await type(host, 'on')).kind, 'error')
  configure(host, { conversations: 'all' })
  assert.deepEqual(await all(), [true, true, false])
}))

test('a choice survives a restart, and the log it is in opens again', async () => {
  const first = await makeHost({ idle: true, curation: { conversations: 'chosen' } })
  await flip(first, true)
  await first.dispose({ keep: true })
  const second = await makeHost({ root: first.root, resume: 'session-real', idle: true, curation: { conversations: 'chosen' } })
  try {
    assert.equal(await automatic(second), true)
    assert.deepEqual(runs(second.session), ['on'], 'it is not logged again')
  } finally {
    await second.dispose()
  }
})

test('the model sees nothing of a choice, and it takes no room', on({ idle: true }, async (host) => {
  const [messages, tokens] = [host.messages(), host.tokens()]
  await flip(host, false)
  await flip(host, true)
  assert.deepEqual(host.messages(), messages)
  assert.equal(host.tokens(), tokens)
}))

test('a fork goes on with the choice in its history, and from then on each has its own', on({ idle: true, curation: { conversations: 'chosen' } }, async (host) => {
  await type(host, 'on')
  host.addTurn(9)
  const fork = await host.fork()
  assert.equal(await automatic(host, fork.session), true)
  await flip(host, false, String(fork.session.id))
  assert.deepEqual([await automatic(host), await automatic(host, fork.session)], [true, false])
  // Nor does it matter whether it was typed or switched in the panel.
  const second = await host.fork(fork.session, fork.session.seq - 1)
  assert.equal(await automatic(host, second.session), false)
  await flip(host, false)
  await flip(host, true, String(fork.session.id))
  assert.deepEqual([await automatic(host), await automatic(host, fork.session), await automatic(host, second.session)], [false, true, false])
}))

test('forked right behind an answer, before the choice made since: what is on the screen counts', on({ idle: true, curation: { conversations: 'chosen' } }, async (host) => {
  host.show('session-real')
  await flip(host, true)
  const last = await host.fork()
  assert.equal(loggedChoice(last.session), true, 'its own log says it now, for forks of the fork')
  const early = await host.fork(host.session, host.events('turn/end')[2].seq)
  assert.deepEqual([await automatic(host, last.session), await automatic(host, early.session)], [true, true])
  await flip(host, false)
  assert.equal(await automatic(host, (await host.fork()).session), false)
}))

test('a side conversation names its source, so nothing has to be on a screen; later choices are its own', on({ idle: true, curation: { conversations: 'chosen' } }, async (host) => {
  await flip(host, true)
  const side = await host.fork(host.session, host.events('turn/end')[1].seq, { origin: 'side', parentSession: 'session-real' })
  assert.equal(await automatic(host, side.session), true)
  await flip(host, false)
  assert.equal(await automatic(host, side.session), true)
}))

test('another conversation on the screen has no say in a fork', on({ idle: true }, async (host) => {
  const other = await host.open('session-other')
  host.show('session-other')
  await flip(host, false, 'session-other')
  assert.equal(await automatic(host, (await host.fork()).session), true)
  // Nor has an earlier fork that went its own way, whether or not anybody chose for the source.
  const sibling = await host.fork()
  host.show(String(sibling.session.id))
  host.show('session-real')
  await flip(host, false, String(sibling.session.id))
  assert.equal(await automatic(host, (await host.fork()).session), true)
  await flip(host, true)
  assert.equal(await automatic(host, (await host.fork()).session), true, 'they disagree, so the log decides, and it says nothing')
  assert.equal(await automatic(host, other.session), false)
}))

test('chosen while the conversation was not loaded: it is in the log once it is, and a fork finds it', async () => {
  const first = await makeHost({ idle: true })
  await first.dispose({ keep: true })
  const second = await makeHost({ root: first.root, resume: 'session-real', idle: true })
  second.agents.clear()
  await flip(second, false)
  assert.deepEqual(runs(second.session), [])
  await second.dispose({ keep: true })
  const third = await makeHost({ root: first.root, resume: 'session-real', idle: true })
  try {
    assert.deepEqual(runs(third.session), ['off'])
    assert.equal(await automatic(third, (await third.fork(third.session, third.session.seq - 1)).session), false)
  } finally {
    await third.dispose()
  }
})

test('a conversation without a state of its own takes the choice from its log; one that was refused is none', on({ idle: true, curation: { conversations: 'none' } }, async (host) => {
  assert.equal((await type(host, 'on')).kind, 'error')
  assert.equal(loggedChoice(host.session), null)
  configure(host, { conversations: 'all' })
  await type(host, 'pause')
  await type(host, 'keep the numbers')
  assert.equal(loggedChoice(host.session), false)
  await type(host, 'resume')
  assert.equal(loggedChoice(host.session), true)
  await host.engine.records.forget('session-real')
  await host.engine.adoptChoice(host.agent, 'resume')
  assert.equal((await host.engine.records.state('session-real')).automatic, true)
}))

test('a request for a curation is no choice, whatever its words', on({ idle: true, script: [CUT] }, async (host) => {
  await host.engine.handleRequest({ action: 'curate', sessionId: 'session-real', note: 'off' })
  while (host.agent.phase === 'maintenance') await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(host.events('command/run').at(-1).data.args, ' off')
  assert.equal(loggedChoice(host.session), null)
}))

test('a choice that cannot be stored is reported and does not count; a damaged one is none', on({ idle: true }, async (host) => {
  const { records } = host.engine
  await flip(host, true)
  await rm(records.sessionDir('session-real'), { recursive: true })
  await writeFile(records.sessionDir('session-real'), 'in the way')
  await assert.rejects(flip(host, false))
  assert.equal(await automatic(host), true)
  assert.deepEqual(runs(host.session), ['on'])
  await rm(records.sessionDir('session-real'))
  await mkdir(records.sessionDir('session-real'))
  await writeFile(join(records.sessionDir('session-real'), 'state.json'), '{ "automatic": "false" }')
  records.states.clear()
  assert.equal((await records.state('session-real')).automatic, null)
}))

test('a choice made while the log is being read is not overwritten', on({ idle: true }, async (host) => {
  await type(host, 'off')
  await host.engine.records.forget('session-real')
  const { state } = host.engine.records
  host.engine.records.state = async function (id) {
    const before = await state.call(this, id)
    delete host.engine.records.state
    await flip(host, true)
    return before
  }
  await host.engine.adoptChoice(host.agent, 'resume')
  assert.equal(await automatic(host), true)
  assert.equal(loggedChoice(host.session), true)
}))

test('a subagent goes along with the conversation that started it, through any number of others', on({ idle: true, curation: { subagents: true } }, async (host) => {
  const child = await host.open('session-child', { origin: 'subagent', parentSession: 'session-real' })
  const grandchild = await host.open('session-grandchild', { origin: 'subagent', parentSession: 'session-child' })
  const both = async () => [await automatic(host, child.session), await automatic(host, grandchild.session)]
  assert.deepEqual(await both(), [true, true])
  await flip(host, false)
  assert.deepEqual(await both(), [false, false])
  configure(host, { conversations: 'chosen' })
  await flip(host, true)
  assert.deepEqual(await both(), [true, true])
  configure(host, { subagents: false })
  assert.deepEqual(await both(), [false, false])
  assert.match((await type(host, 'off', child)).text, /跟随父对话/)
  await assert.rejects(flip(host, false, 'session-child'), /goes along/)
  assert.deepEqual(runs(child.session), ['off'], 'only what was typed')
}))

test('with the subagent in between not loaded, the conversation on top still decides', on({ idle: true, curation: { subagents: true } }, async (host) => {
  await flip(host, false)
  const child = await host.open('session-child', { origin: 'subagent', parentSession: 'session-real' })
  const grandchild = await host.open('session-grandchild', { origin: 'subagent', parentSession: 'session-child' })
  const { sessions } = host.engine.ctx
  const stat = host.ctx.get('sessionPersistence').stat
  let asked = 0
  host.ctx.get('sessionPersistence').stat = async function (id, ...rest) { asked += 1; return id === 'session-child' ? { header: child.session.header } : stat.call(this, id, ...rest) }
  host.engine.ctx = Object.create(host.engine.ctx, { sessions: { value: { get: id => (id === 'session-child' ? undefined : sessions.get(id)) } } })
  assert.deepEqual([await automatic(host, grandchild.session), await automatic(host, grandchild.session), asked], [false, false, 1])
  // Nor is it taken for a conversation of its own.
  const overview = await host.engine.overview('session-child')
  assert.deepEqual([overview.subagent, overview.automatic], [true, false])
  await assert.rejects(flip(host, true, 'session-child'), /goes along/)
}))

test('a turn cancelled while the disk does not answer ends', on({}, async (host) => {
  host.engine.records.state = () => new Promise(() => {})
  const turn = new AbortController()
  const step = host.step([], turn.signal)
  turn.abort()
  assert.equal((await step).kind, 'enter')
}))

test('typed and switched at the same time: the log ends up with what counts', on({ idle: true }, async (host) => {
  const append = (event, data) => host.session.append(event, data)
  const switched = flip(host, false)
  append('command/run', { commandId: 'typed', name: 'curate', args: ' on', source: { kind: 'user' } })
  const typed = host.engine.runCommand({ agent: host.agent, rawInput: 'on' })
  await switched
  append('command/done', { commandId: 'typed', ...await typed })
  assert.equal(await automatic(host), true)
  assert.equal(loggedChoice(host.session), true)
}))

test('a choice that fails does not take back the next one', on({ idle: true }, async (host) => {
  const { records } = host.engine
  const { update } = records
  records.update = async (id, patch) => {
    records.update = update
    await update.call(records, id, patch)
    throw new Error('disk full')
  }
  const results = await Promise.allSettled([flip(host, true), flip(host, false)])
  assert.deepEqual(results.map(result => result.status), ['rejected', 'fulfilled'])
  assert.deepEqual([(await records.state('session-real')).automatic, loggedChoice(host.session)], [false, false])
}))

test('an unload waits until a choice is stored', on({ idle: true }, async (host) => {
  const { records } = host.engine
  let stored = false
  const update = records.update.bind(records)
  records.update = async (...args) => { await new Promise(resolve => setTimeout(resolve, 50)); const state = await update(...args); stored = true; return state }
  const switched = flip(host, false)
  await host.plugin.dispose()
  assert.equal(stored, true)
  await switched.catch(() => undefined) // The panel it was for is gone.
}))

test('unloaded while it looks a conversation up, the plugin lets the step go on', async () => {
  const host = await makeHost({ script: [CUT] })
  host.engine.records.states.clear()
  const step = host.step()
  await host.plugin.dispose()
  assert.equal((await step).kind, 'enter')
  assert.equal(host.model.calls.length, 0)
  await host.dispose()
})

test('a disk that does not answer keeps DSH from neither opening a conversation nor unloading the plugin', async () => {
  const host = await makeHost({ idle: true })
  const { state } = host.engine.records
  host.engine.records.state = id => (id === 'session-stuck' ? new Promise(() => {}) : state.call(host.engine.records, id))
  const limit = AbortSignal.timeout
  AbortSignal.timeout = () => limit.call(AbortSignal, 50)
  const alive = setInterval(() => {}, 10) // those timers do not keep the process
  try {
    assert.equal(String((await host.open('session-stuck')).session.id), 'session-stuck')
    await host.dispose()
  } finally {
    AbortSignal.timeout = limit
    clearInterval(alive)
  }
})

test('an undone copy goes on with the choice', on({ idle: true, script: [CUT], curation: { conversations: 'chosen' } }, async (host) => {
  await flip(host, true)
  await host.curate()
  const { id } = await host.lastRecord()
  await flip(host, false)
  host.ctx.get('agents').createFromData = async () => {}
  const { sessionId } = await host.engine.handleRequest({ action: 'restore', sessionId: 'session-real', id })
  assert.notEqual(sessionId, 'session-real')
  assert.equal((await host.engine.records.state(sessionId)).automatic, false)
}))

test('conversations left alone get no warnings about others that compact', on({ idle: true }, async (host) => {
  const seen = []
  const { ctx } = host.engine
  const get = ctx.get.bind(ctx)
  host.engine.ctx = Object.assign(Object.create(ctx), {
    get: key => (key === 'loader' ? { entries: () => [{ options: { name: 'dsh-auto-compact' }, fiber: { state: 2 } }] } : get(key)),
  })
  for (const choice of [true, false]) {
    await flip(host, choice)
    seen.push((await host.engine.overview('session-real')).coexist.warnings.map(warning => warning.code))
  }
  assert.deepEqual(seen, [['other-compactor'], []])
}))
