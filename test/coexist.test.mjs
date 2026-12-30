import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { inspectCoexistence } from '../src/coexist.js'
import { makeHost } from './host.mjs'

const plugin = '@eddyskywalker/dsh-chatgpt-subscription'
const ds = { provider: 'deepseek-official', model: 'deepseek-flash' }
const claude = { provider: 'claude-subscription', model: 'claude-opus-5-6' }
const gpt = { provider: 'codex-chatgpt', model: 'gpt-6.3-astra' }
const entry = (name, config = {}) => ({ options: { name, config }, fiber: { state: 2 }, parent: { tree: { ctx: { baseUrl: 'file:///test/' } } } })

function fixture(version = '2.12.0', config = {}) {
  const entries = [entry(plugin, config)]
  const services = { loader: { entries: () => entries }, pluginPackages: { packageOf: name => name === plugin ? { version } : undefined } }
  const ctx = { get: key => services[key] }
  const agent = { ctx, session: { header: {} } }
  const policy = { window: 1_000_000, reserve: 128_000, compactsAt: 800_000, threshold: 650_000 }
  const warnings = async (route = ds) => (await inspectCoexistence({ ctx, route, agent, policy, automatic: true })).warnings
  return { entries, services, agent, policy, warnings }
}

function env(t, key, value) {
  const previous = process.env[key]
  const set = v => { if (v === undefined) delete process.env[key]; else process.env[key] = v }
  set(value)
  t.after(() => set(previous))
}

test('the subscription plugin may compact first unless its two settings are changed, whatever the model', async () => {
  const mode = { code: 'subscription-mode', plugin }
  const idle = { code: 'subscription-idle', plugin }
  for (const version of ['2.9.1', '2.12.0']) {
    const config = {}
    const { policy, warnings } = fixture(version, config)
    const expect = (...codes) => codes.map(code => ({ ...code, version }))
    for (const route of [ds, claude, gpt]) assert.deepEqual(await warnings(route), expect(mode, idle))
    config.compactBeforeCacheExpiry = false
    assert.deepEqual(await warnings(), expect(mode))
    for (const [chosen, codes] of [['cooperative', [mode]], ['aggressive', [mode]], ['conservative', []]]) {
      config.compactDecisionMode = chosen
      assert.deepEqual(await warnings(), expect(...codes), chosen)
    }
    // It asks through DSH's automatic compaction; the idle one does not need that.
    delete config.compactDecisionMode
    delete config.compactBeforeCacheExpiry
    policy.compactsAt = null
    assert.deepEqual(await warnings(), expect(idle))
  }
})

test('nothing is said about versions of the subscription plugin without those settings', async () => {
  for (const version of ['0.35.0', '2.8.0', '3.0.0', 'next']) assert.deepEqual(await fixture(version).warnings(), [])
})

test('one revoked host or preset entry does not obscure later plugins', async () => {
  const { entries, services, warnings } = fixture()
  const revoked = new Proxy({}, { get() { throw new Error('disposed') } })
  entries.splice(0, 1, revoked, entry('dsh-live-compact'))
  services.agentPresets = { composedPreset: () => 'standard', compositionInventory: async () => [
    { id: 'standard', rows: [revoked, { moduleName: 'dsh-auto-compact', enabled: true, fiberState: 2 }] },
  ] }
  assert.deepEqual((await warnings()).map(w => w.plugin), ['dsh-live-compact', 'dsh-auto-compact'])
})

test('recognizes active host and selected preset engines, not unrelated, disabled, built-in or manual plugins', async () => {
  const { entries, services, warnings } = fixture()
  entries[0].disabled = true
  entries.push(entry('dsh-live-compact'), entry('dsh-auto-compact'), entry('dsh-compaction-vcc', { auto: false }),
    { ...entry('dsh-compact-manager'), fiber: { state: 3 } }, entry('dsh-compaction-selective'),
    ...['basic', 'tool-result-pruner', 'image-offload'].map(id => entry(`@deepseek-ai/dsh-compaction-${id}`)))
  const row = moduleName => ({ moduleName, enabled: true, fiberState: 2 })
  services.agentPresets = { composedPreset: () => 'standard', compositionInventory: async () => [
    { id: 'other', rows: [row('dsh-smart-compact')] },
    { id: 'standard', rows: [row('dsh-live-compact'), row('dsh-compaction-weave')] },
  ] }
  assert.deepEqual(await warnings(), ['dsh-live-compact', 'dsh-auto-compact', 'dsh-compaction-weave'].map(plugin => ({ code: 'other-compactor', plugin })))
  services.loader.entries = () => { throw new Error('disposing') }
  services.agentPresets.compositionInventory = async () => { throw new Error('disposing') }
  assert.deepEqual(await warnings(), [])
  assert.deepEqual(await inspectCoexistence({}), { warnings: [] })
})

test('names the package of a module, once, and leaves its other modules alone', async () => {
  const { entries, services, warnings } = fixture()
  entries[0].disabled = true
  entries.push(entry('@gurp-s/dsh-wsc'), entry('dsh-compaction-weave/tool'), entry('dsh-live-compact-x'), entry('dsh-ctxopt-compaction/engine'))
  const row = moduleName => ({ moduleName, enabled: true, fiberState: 2 })
  const rows = ['dsh-ctxopt-compaction/engine', '@gurp-s/dsh-wsc/tool']
  services.agentPresets = { composedPreset: () => 'standard', compositionInventory: async () => [{ id: 'standard', rows: rows.map(row) }] }
  assert.deepEqual((await warnings()).map(w => w.plugin), ['dsh-live-compact-x', 'dsh-ctxopt-compaction'])
  rows.push('@gurp-s/dsh-wsc/engine')
  assert.deepEqual((await warnings()).map(w => w.plugin), ['dsh-live-compact-x', 'dsh-ctxopt-compaction', '@gurp-s/dsh-wsc'])
})

test('Codex counts each projected surface occurrence, caches resizes, and follows the live byte limit', async (t) => {
  const host = await makeHost({ turns: 1 })
  t.after(() => host.dispose())
  env(t, 'DSH_HOME', host.root)
  env(t, 'DSH_CODEX_MAX_IMAGE_BYTES', undefined)
  const { entries, services, agent, warnings } = fixture('2.12.0', { compactBeforeCacheExpiry: false, compactDecisionMode: 'conservative' })
  const { session } = host
  agent.session = session
  const large = { type: 'image', attachment: { attachmentId: 'large', mediaType: 'image/png', bytes: 5_000_000, width: 3200, height: 3200 } }
  const small = { type: 'image', attachment: { attachmentId: 'small', mediaType: 'image/png', bytes: 4, width: 2, height: 2 } }
  const targets = []
  services.attachments = { readImage: async ref => ({ ref, data: new Uint8Array(ref.bytes) }), readImageRequest: async (ref, target) => {
    targets.push(target)
    return { mediaType: 'image/webp', data: new Uint8Array(6), width: 1600, height: 1600 }
  } }
  const add = content => session.append('user/message', createUserMessage({ content, source: { kind: 'user' } }), { surfaceOp: 'append' })
  add([large, large])
  assert.deepEqual(await warnings(claude), [])
  assert.equal(targets.length, 0)
  assert.deepEqual(await warnings(gpt), [], 'not the original 5 MB twice')
  assert.equal(targets[0].width, 1600)
  assert.equal(targets[0].height, 1600)
  assert.equal(targets[0].maxImageBytes, 262_144)
  await warnings(gpt)
  assert.equal(targets.length, 1)
  const dir = join(host.root, 'storages')
  const file = join(dir, 'dsh-chatgpt-subscription-preferences.json')
  await mkdir(dir, { recursive: true })
  await writeFile(file, '{"maxImageBytes":62}')
  assert.deepEqual(await warnings(gpt), [], 'exactly two WebP data URLs fit')
  session.append('tool/result', { turn: 2, step: 1, message: createToolResultMessage({ callId: 'c', content: [small], isError: false }) }, { surfaceOp: 'append' })
  assert.deepEqual(await warnings(gpt), [{ code: 'image-limit', bytes: 92, limitBytes: 62, images: 3 }])
  await writeFile(file, '{"maxImageBytes":100}')
  assert.deepEqual(await warnings(gpt), [])
  process.env.DSH_CODEX_MAX_IMAGE_BYTES = '90.8'
  assert.equal((await warnings(gpt))[0].limitBytes, 90)
  process.env.DSH_CODEX_MAX_IMAGE_BYTES = 'bad'
  assert.deepEqual(await warnings(gpt), [])
  const { seq } = add(Array(10).fill({ type: 'image', attachment: { attachmentId: 'medium', bytes: 200_000, width: 500, height: 400, mediaType: 'image/jpeg' } }))
  await writeFile(file, '{"maxImageBytes":null}')
  assert.equal((await warnings(gpt))[0].limitBytes, 2 * 1024 * 1024)
  session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'summary' }], source: { kind: 'user' } }), {
    surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
  })
  assert.deepEqual(await warnings(gpt), [], 'one-for-one replacement invalidates the cached count')
  process.env.DSH_CODEX_MAX_IMAGE_BYTES = '90'
  assert.equal((await warnings(gpt))[0].bytes, 92)
  entries.length = 0
  assert.deepEqual(await warnings(gpt), [])
})

function imageFixture(t, limit, count = 1, edge = 1) {
  env(t, 'DSH_CODEX_MAX_IMAGE_BYTES', String(limit))
  const { services, agent, warnings } = fixture('2.12.0', { compactBeforeCacheExpiry: false, compactDecisionMode: 'conservative' })
  const ref = { attachmentId: 'pixel', width: edge, height: edge, bytes: 68, mediaType: 'image/png' }
  const messages = [{ role: 'user', content: Array(count).fill({ type: 'image', attachment: ref }) }]
  agent.session.surface = { contentGeneration: 0, nodes: messages }
  agent.session.deriveMessages = () => messages.slice()
  const store = { readImage: async ref => ({ ref, data: new Uint8Array(ref.bytes) }) }
  services.attachments = store
  return { messages, store, inspect: () => warnings(gpt) }
}

test('Codex falls back to readable originals for failed byte-only transforms', async t => {
  const { store, inspect } = imageFixture(t, 90)
  store.readImageRequest = async () => { throw new Error('failed projection') }
  assert.deepEqual(await inspect(), [{ code: 'image-limit', bytes: 114, images: 1, limitBytes: 90 }])
  store.readImageRequest = async () => ({ data: new Uint8Array(12), width: 1, height: 1, mediaType: 'image/webp' })
  assert.deepEqual(await inspect(), [], 'a transient projection failure must be retried')
})

test('failed dimension reduction makes an image unavailable, not an over-budget original', async t => {
  const large = imageFixture(t, 90, 1, 3200)
  large.store.readImageRequest = async () => { throw new Error('required resize failed') }
  assert.deepEqual(await large.inspect(), [])
})

test('unavailable images do not use the budget and temporary failures are retried', async t => {
  const { store, inspect } = imageFixture(t, 120, 2)
  const read = store.readImage
  store.readImage = async () => { throw new Error('offline') }
  assert.deepEqual(await inspect(), [])
  store.readImage = read
  assert.deepEqual(await inspect(), [{ code: 'image-limit', bytes: 228, images: 2, limitBytes: 120 }])
})

test('appending text and reusing an image do not reread previous attachments', async t => {
  const { store, inspect, messages } = imageFixture(t, 120, 1, 3200)
  let reads = 0
  store.readImageRequest = async () => {
    reads += 1
    return { data: new Uint8Array(68), width: 1600, height: 1600, mediaType: 'image/png' }
  }
  assert.deepEqual(await inspect(), [])
  messages.push({ role: 'user', content: [{ type: 'text', text: 'more' }] })
  assert.deepEqual(await inspect(), [])
  messages.push(messages[0])
  assert.deepEqual(await inspect(), [{ code: 'image-limit', bytes: 228, images: 2, limitBytes: 120 }])
  assert.equal(reads, 1)
  process.env.DSH_CODEX_MAX_IMAGE_BYTES = '240'
  assert.deepEqual(await inspect(), [])
  assert.equal(reads, 2)
})
