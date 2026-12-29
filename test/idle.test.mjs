import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CurationConfig } from '../index.js'
import { INSTRUCTION } from '../src/prompts.js'
import { cmd, lastText } from './helpers.mjs'
import { makeHost } from './host.mjs'

const id = 'session-real'
const on = body => async t => {
  const h = await makeHost({ script: [cmd({ op: 'done' }), cmd({ op: 'done' })], curation: { idleCuration: true, thresholdTokens: 10000 } })
  const { engine, agent, session } = h
  const now = Date.now
  t.after(async () => { Date.now = now; if (h.ctx.get('sessions')) await h.dispose() })
  const age = minutes => { Date.now = () => now() + minutes * 60000 }
  const get = engine.ctx.get.bind(engine.ctx)
  const services = {}
  engine.ctx.get = name => services[name] ?? get(name)
  const configure = patch => {
    Object.defineProperty(engine, 'curation', { value: { ...engine.curation, ...patch }, configurable: true })
    h.ctx.emit('loader/volatile-update')
  }
  assert.equal(engine.idle.timers.size, 0)
  session.append('step/start', { turn: 9, step: 1 })
  session.append('step/end', { turn: 9, step: 1 })
  await body({ ...h, age, services, configure, timers: engine.idle.timers, check: () => engine.idle.run(agent, engine.idle.timers.get(id)?.at) })
}

test('idle timer is opt-in, volatile, once after 50 minutes and never backfilled', on(async h => {
  const { idleCuration, idleRatio, idleMinutes } = CurationConfig({})
  assert.deepEqual([idleCuration, idleRatio, idleMinutes], [false, 0.8, 50])
  await h.rest()
  const initial = h.timers.get(id)
  assert.ok(initial)
  h.age(49)
  await h.check()
  assert.equal(h.model.calls.length, 0)
  h.configure({ idleMinutes: 60 })
  assert.notEqual(h.timers.get(id), initial)
  h.age(51)
  await h.check()
  assert.equal(h.model.calls.length, 0)
  h.age(61)
  await h.check()
  assert.equal(h.model.calls.length, 2)
  assert.equal((await h.history()).length, 1)
  assert.equal((await h.lastRecord()).trigger, 'idle')
  assert.ok(lastText(h.model.calls[0]).includes(INSTRUCTION.why.idle))
  assert.equal(h.timers.size, 0)
  await h.engine.onIdle(h.agent)
  assert.equal(h.timers.size, 0)
  await h.dispose({ keep: true })
  const again = await makeHost({ root: h.root, resume: id, idle: true, curation: { idleCuration: true, idleMinutes: 1 } })
  try { assert.equal(again.engine.idle.timers.size, 0) } finally { await again.dispose() }
}))

test('idle checks ratio, cooldown and descendants, but not long-running background jobs', on(async h => {
  await h.rest()
  const { at } = h.timers.get(id)
  h.engine.idle.cancel(id)
  const check = () => h.engine.idle.run(h.agent, at)
  h.age(55)
  h.configure({ idleRatio: 1 })
  await check()
  h.configure({ idleRatio: 0.8 })
  h.services.jobs = { list: () => [{ owner: id, id: 'watch', status: 'running' }] }
  h.services.subagents = { capacityOf: () => ({ running: 1 }) }
  await check()
  h.services.subagents = { capacityOf: () => ({ running: 0 }) }
  await h.engine.hold(id, 5000, 10000)
  await check()
  assert.equal(h.model.calls.length, 0)
  h.configure({ retryGrowthTokens: 0 })
  await check()
  assert.equal(h.model.calls.length, 2)
  assert.equal((await h.history()).length, 1)
}))

for (const reason of ['cancelled', 'new turn', 'disabled', 'session off', 'disposed', 'unloaded']) {
  test(`idle timer is absent or cancelled: ${reason}`, on(async h => {
    if (reason === 'cancelled') h.session.append('turn/end', { turn: 9, reason: { kind: 'cancelled' } })
    else {
      await h.rest()
      assert.ok(h.timers.has(id))
      if (reason === 'new turn') h.session.append('turn/start', { turn: 10 })
      if (reason === 'disabled') h.configure({ idleCuration: false })
      if (reason === 'session off') await h.engine.choose(id, false)
      if (reason === 'disposed') h.ctx.emit('agent/disposed', { agent: h.agent })
      if (reason === 'unloaded') await h.plugin.dispose()
    }
    assert.equal(h.timers.size, 0)
    assert.equal(h.model.calls.length, 0)
  }))
}
