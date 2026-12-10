/**
 * Room handling of the curation dialogue, with a scripted fake model: no
 * provider calls, no cost. Run: node --test plugin/test
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CurationRoomError, MIN_OUTPUT_TOKENS, runCurationDialogue } from '../src/dialogue.js'
import { buildSnapshot } from '../src/snapshot.js'

const FILLER = 2000

/** Price of a message under the fixed four-characters-per-token heuristic. */
function estimate(message) {
  let chars = 0
  for (const block of message.content ?? []) chars += (block.text ?? block.arguments ?? '').length
  return Math.ceil(chars / 4)
}

/** A session of a system prompt and `pairs` user/assistant exchanges, all balanced. */
function makeSession(pairs = 6) {
  const events = new Map()
  const nodes = []
  let seq = 0
  const add = (type, message) => {
    events.set(seq, { seq, type, data: { message } })
    nodes.push(seq)
    seq += 1
  }
  add('system/message', { id: 'm-sys', role: 'system', content: [{ type: 'text', text: 'You are a test agent.' }], source: { kind: 'system-prompt' } })
  for (let index = 1; index <= pairs; index += 1) {
    add('user/message', { id: `m-u${index}`, role: 'user', content: [{ type: 'text', text: `问题 ${index}：${'x'.repeat(FILLER)}` }], source: { kind: 'user' } })
    add('assistant/message', { id: `m-a${index}`, role: 'assistant', content: [{ type: 'text', text: `回答 ${index}：${'y'.repeat(FILLER)}` }], source: { kind: 'model', provider: 'fake', model: 'fake' } })
  }
  return {
    id: 'session-test',
    seq,
    surface: { nodes, replaceGeneration: 0 },
    eventAt: value => events.get(Number(value)),
    deriveEventMessage: event => event.data.message,
  }
}

function measure(session) {
  const nodes = session.surface.nodes.map((seq) => {
    const tokens = estimate(session.deriveEventMessage(session.eventAt(seq)))
    return { seq, tokens, heuristicTokens: tokens }
  })
  const surfaceTokens = nodes.reduce((total, node) => total + node.tokens, 0)
  return { totalTokens: surfaceTokens + 300, surfaceTokens, nodes }
}

/** A fake model that answers each call from a script: a context_curate argument object, or 'overflow'. */
function fakeModel(script) {
  const calls = []
  const llm = {
    async* stream(options) {
      const index = calls.length
      calls.push({ maxTokens: options.maxTokens, messages: options.messages })
      const action = script[index]
      if (action === undefined) throw new Error(`no scripted answer for call ${index + 1}`)
      if (action === 'overflow') {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'context window exceeded', code: 'CONTEXT_WINDOW_EXCEEDED' } } }
        return
      }
      const prompt = Math.ceil(options.messages.reduce((total, message) => total + estimate(message) * 4, 0) / 4) + 300
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: `call-${index + 1}`, name: 'context_curate', arguments: JSON.stringify(action) } }
      yield { type: 'usage', usage: { inputTokens: 0, cacheReadTokens: prompt, cacheWriteTokens: 0, outputTokens: 500 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    },
  }
  return { llm, calls }
}

function setup({ script, testRoomTokens = 0, window = 1_000_000, pairs = 6, target = 4000 }) {
  const session = makeSession(pairs)
  const snapshot = buildSnapshot(session, measure(session), { protectTailTokens: 1000, segmentTokens: 1000 })
  const model = fakeModel(script)
  const input = {
    ctx: { llm: model.llm, tokenMeter: { estimateMessage: estimate } },
    session,
    header: { tools: [] },
    snapshot,
    policy: { window, threshold: Math.max(6000, target + 2000), target, incomingTokens: 0 },
    config: { maxSteps: 16, maxOutputTokens: 32000, maxRestarts: 3, testRoomTokens },
    route: { provider: 'fake', model: 'fake' },
    signal: new AbortController().signal,
  }
  return { input, model, snapshot }
}

const DROP_OLD = { op: 'mark', actions: [{ action: 'drop', segment: 'S1', to_segment: 'S3', text: '旧话题，与当前焦点无关' }] }
const VIEW_ALL = { op: 'view', segments: ['S1', 'S2', 'S3', 'S4', 'S5'] }

test('a provider overflow mid-dialogue clears the scratch exchanges and keeps the marks', async () => {
  const { input, model, snapshot } = setup({ script: [DROP_OLD, 'overflow', { op: 'commit' }] })
  const result = await runCurationDialogue(input)
  assert.equal(result.plan.committed, true)
  assert.equal(result.restarts, 1)
  assert.equal(result.plan.marks.length, 1, 'the mark made before the overflow survives')
  assert.ok(result.transcript.some(entry => entry.role === 'overflow'))
  assert.ok(result.transcript.some(entry => entry.role === 'restart' && entry.reason === 'overflow'))
  const resumed = model.calls[2].messages
  assert.equal(resumed.length, snapshot.replayMessages.length + 1, 'the resumed call carries only the base')
  const base = resumed[resumed.length - 1].content[0].text
  assert.match(base, /【续】/)
  assert.match(base, /\[省略\]/, 'the resume note shows the kept mark')
  assert.deepEqual(resumed.slice(0, snapshot.replayMessages.length), snapshot.replayMessages, 'the replayed context is unchanged, so the prompt cache still applies')
})

test('the dialogue clears itself before a call that would not fit, without a provider error', async () => {
  const { input } = setup({ script: [VIEW_ALL, VIEW_ALL, VIEW_ALL, VIEW_ALL, VIEW_ALL, VIEW_ALL, DROP_OLD, { op: 'commit' }], testRoomTokens: 13000 })
  const result = await runCurationDialogue(input)
  assert.equal(result.plan.committed, true)
  assert.ok(result.restarts >= 1)
  assert.ok(result.transcript.some(entry => entry.role === 'restart' && entry.reason === 'room'))
  assert.ok(!result.transcript.some(entry => entry.role === 'overflow'))
  for (const entry of result.transcript.filter(item => item.role === 'assistant')) {
    assert.ok(entry.maxTokens >= MIN_OUTPUT_TOKENS, 'every call keeps at least the minimum output allowance')
  }
})

test('a base that cannot fit fails before any call', async () => {
  const { input, model } = setup({ script: [DROP_OLD], testRoomTokens: 10000 })
  await assert.rejects(runCurationDialogue(input), CurationRoomError)
  assert.equal(model.calls.length, 0)
})

test('an overflow at the base retries once with the smallest output allowance, then gives up', async () => {
  const { input, model } = setup({ script: ['overflow', 'overflow'] })
  await assert.rejects(runCurationDialogue(input), CurationRoomError)
  assert.equal(model.calls.length, 2)
  assert.equal(model.calls[0].maxTokens, 32000)
  assert.equal(model.calls[1].maxTokens, MIN_OUTPUT_TOKENS)
})

test('restarts are bounded', async () => {
  const { input } = setup({ script: [DROP_OLD, 'overflow', VIEW_ALL, 'overflow', VIEW_ALL, 'overflow', VIEW_ALL, 'overflow'] })
  await assert.rejects(runCurationDialogue(input), /ran out of room 4 times/)
})

test('a tool result that would not leave room for the next call is clipped with a note', async () => {
  const everything = { op: 'view', segments: Array.from({ length: 29 }, (_, index) => `S${index + 1}`) }
  const { input } = setup({ script: [everything, { op: 'commit' }], testRoomTokens: 12500, pairs: 30, target: 40000 })
  const result = await runCurationDialogue(input)
  assert.equal(result.plan.committed, true)
  const view = result.transcript.find(entry => entry.role === 'tool')
  assert.match(view.text, /只显示了前一部分/)
  assert.equal(result.restarts, 0, 'clipping kept the dialogue inside its room')
})
