import assert from 'node:assert/strict'
import test from 'node:test'
import compaction from '@deepseek-ai/dsh-compaction/package.json' with { type: 'json' }
import { compactionThreshold, resolvePolicy } from '../src/policy.js'

const legacy = compaction.version.startsWith('0.3.')
const route = { provider: 'p', model: 'm', window: 1_048_576, reserve: 256_000 }
const agentFor = service => ({ ctx: { get: name => name === 'compaction' ? service : undefined } })
const threshold = service => compactionThreshold({ ...route, agent: agentFor(service) })

test('the installation determines both defaults and whether the output reservation counts', () => {
  assert.equal(compactionThreshold(route), legacy ? 727_040 : 943_718)
  assert.equal(compactionThreshold({ ...route, window: 160_000, reserve: 30_000 }), legacy ? 64_464 : 127_232)
  assert.equal(compactionThreshold({ ...route, reserve: 0 }), legacy ? 838_860 : 943_718)
})

test('the agent engine may be wrapped; the first exact match inherits missing fields', () => {
  const config = { thresholdRatio: 0.41, headroomTokens: 240_000, modelPolicies: [
    { provider: 'p', model: 'other', thresholdRatio: 0.2 },
    { provider: 'other', model: 'm', thresholdRatio: 0.3 },
    { provider: 'p', model: 'm', thresholdRatio: 0.99 },
    { provider: 'p', model: 'm', thresholdRatio: 0.5 },
  ] }
  assert.equal(threshold({ engine: { config } }), legacy ? 552_576 : 808_576)
  config.modelPolicies = [{ provider: 'p', model: 'm', headroomTokens: 0 }]
  assert.equal(threshold({ config }), 429_916)
  config.modelPolicies.find = fn => fn(route) ? { thresholdRatio: 0.35 } : undefined
  assert.equal(threshold({ config }), 367_001)
})

test('a throwing service, getter, patched find or invalid policy falls back to the full default', () => {
  const fail = () => { throw new Error('recomposing') }
  const expected = legacy ? 727_040 : 943_718
  assert.equal(compactionThreshold({ ...route, agent: { ctx: { get: fail } } }), expected)
  assert.equal(threshold(new Proxy({}, { get: fail })), expected)
  assert.equal(threshold({ config: { thresholdRatio: 0.1, modelPolicies: Object.assign([], { find: fail }) } }), expected)
  assert.equal(threshold({ config: { headroomTokens: -1, thresholdRatio: 0.1 } }), expected)
  assert.equal(threshold({ config: { thresholdRatio: NaN } }), expected)
  assert.equal(threshold({ config: { thresholdRatio: 0.4, retainTail: true, retainTokens: Symbol('unreadable') } }), expected)
})

test('an isolated preset can supply the actual agent engine even without a direct service', () => {
  const presets = { serviceFor: (target, name) => target === agent && name === 'compaction' ? { config: { thresholdRatio: 0.42 } } : undefined }
  const agent = { ctx: { get: name => name === 'agentPresets' ? presets : undefined } }
  assert.equal(compactionThreshold({ ...route, agent }), 440_401)
})

test('a pressure line that leaves no space for retention or the summary is not a real trigger', () => {
  const small = config => compactionThreshold({ ...route, window: 100_000, reserve: 32_000, agent: agentFor({ config }) })
  assert.equal(small({}), legacy ? null : 67_232)
  assert.equal(small({ retainTail: true, retainTokens: 67_232 }), null)
  assert.equal(small({ retainTokens: 2_463 }), legacy ? 2_464 : 67_232)
  const narrow = { thresholdRatio: 0.84, headroomTokens: 0, maxTokens: 60_000 }
  assert.equal(small(narrow), legacy ? 68_000 : null)
  assert.equal(small({ ...narrow, minSummaryTokens: 12_000 }), legacy ? 68_000 : 84_000)
  assert.equal(small({ ...narrow, summarizationProvider: 'other', summarizationModel: 'other' }), legacy ? 68_000 : 84_000)
  assert.equal(small({ headroomTokens: 100_000 }), null)
})

test('no automatic pressure limit is not a zero-token ceiling; input safety still applies', () => {
  const compactsAt = threshold({ engine: { config: { auto: false } } })
  assert.equal(compactsAt, null)
  const config = { thresholdTokens: 0, roomRatio: 0.35, safetyMarginTokens: 32_768, requestRatio: '60' }
  const policy = () => resolvePolicy({ ...route, compactsAt, config })
  assert.equal(policy().threshold, 681_574)
  assert.equal(policy().requestAt, 408_944)
  assert.equal(policy().compactsAt, null)
  config.thresholdTokens = 999_999
  assert.equal(policy().threshold, 759_808)
  assert.equal(resolvePolicy({ ...route, compactsAt: 300_000, config }).threshold, 300_000)
  assert.throws(() => resolvePolicy({ ...route, compactsAt: 0, config }), /leaves no room for a curation/)
})

test('a limit for the curation space lets a large window fill up further and changes nothing in a small one', () => {
  const config = { thresholdTokens: 0, roomRatio: 0.35, roomLimitTokens: 100_000, safetyMarginTokens: 32_768, requestRatio: '60' }
  const at = (window, reserve, changes = {}) => resolvePolicy({ window, reserve, compactsAt: null, config: { ...config, ...changes } }).threshold
  assert.equal(at(1_000_000, 32_000), 900_000)
  assert.equal(at(1_000_000, 128_000), 839_232, 'what the model may answer still counts')
  assert.equal(at(1_000_000, 32_000, { roomLimitTokens: 0 }), 650_000)
  assert.equal(at(1_000_000, 32_000, { roomLimitTokens: 400_000 }), 650_000, 'more than the percentage keeps anyway')
  assert.equal(at(128_000, 16_000), 79_232)
  assert.equal(at(128_000, 16_000), at(128_000, 16_000, { roomLimitTokens: 0 }))
  assert.equal(at(1_000_000, 32_000, { thresholdTokens: 300_000 }), 300_000, 'a fixed line comes first')
})
