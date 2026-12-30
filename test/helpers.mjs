/**
 * Test doubles: a fake Session that supports replacements, a fake token meter,
 * and a scripted model speaking the room's text protocol. No provider calls.
 */

import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import { compactCheckpointSource } from '@deepseek-ai/dsh-compaction'

export const FILLER = 2000

/** Price of a message under a four-characters-per-token heuristic. */
export function estimate(message) {
  let chars = 0
  for (const block of message.content ?? []) chars += (block.text ?? block.arguments ?? '').length
  return Math.ceil(chars / 4)
}

/**
 * A Session of a system prompt and `pairs` user/assistant exchanges, optionally
 * ending with one tool call whose result is `bigResultChars` long.
 */
export function makeSession({ pairs = 6, bigResultChars = 0 } = {}) {
  const events = new Map()
  const nodes = []
  let seq = 0
  let generation = 0
  const add = (type, message, extra = {}) => {
    const event = { seq, type, data: { message }, ...extra }
    events.set(seq, event)
    seq += 1
    return event
  }
  const append = (type, message) => nodes.push(add(type, message).seq)
  append('system/message', { id: 'm-sys', role: 'system', content: [{ type: 'text', text: 'You are a test agent.' }], source: { kind: 'system-prompt' } })
  for (let index = 1; index <= pairs; index += 1) {
    append('user/message', { id: `m-u${index}`, role: 'user', content: [{ type: 'text', text: `问题 ${index}：${'x'.repeat(FILLER)}` }], source: { kind: 'user' } })
    append('assistant/message', { id: `m-a${index}`, role: 'assistant', content: [{ type: 'text', text: `回答 ${index}：${'y'.repeat(FILLER)}` }], source: { kind: 'model', provider: 'fake', model: 'fake' } })
  }
  if (bigResultChars > 0) {
    append('assistant/message', { id: 'm-call', role: 'assistant', content: [{ type: 'text', text: '读一下大文件' }, { type: 'tool-call', id: 'call-big', name: 'read', arguments: '{"path":"big.txt"}' }], source: { kind: 'model', provider: 'fake', model: 'fake' } })
    append('tool/result', { id: 'm-big', role: 'tool', toolCallId: 'call-big', content: [{ type: 'text', text: `BEGIN ${'z'.repeat(bigResultChars)} 校验码 Q7-1234 END` }], source: { kind: 'tool', callId: 'call-big' } })
  }
  const session = {
    id: 'session-test',
    get seq() { return seq },
    surface: {
      get nodes() { return nodes },
      get replaceGeneration() { return generation },
    },
    eventAt: value => events.get(Number(value)),
    deriveEventMessage: event => event.data?.message ?? null,
    toolHistory: () => ({ tools: [], updates: [] }),
    requestHeader: () => ({ config: { provider: 'fake', model: 'fake' }, tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }] }),
    /** Replace surface nodes start..end (inclusive, by seq) with one checkpoint message. */
    replace(start, end, text) {
      const from = nodes.indexOf(start)
      const to = nodes.indexOf(end)
      if (from === -1 || to === -1 || from > to) throw new Error(`bad range ${start}-${end}`)
      const shadowed = nodes.slice(from, to + 1)
      const event = add('user/message', { id: `m-r${seq}`, role: 'user', content: [{ type: 'text', text }], source: compactCheckpointSource(`c-${seq}`) }, { sourceEventSeqs: shadowed })
      nodes.splice(from, to - from + 1, event.seq)
      generation += 1
      return event
    },
  }
  return session
}

/** A token meter over the fake session. */
export function makeMeter() {
  return {
    estimateMessage: estimate,
    measure(session) {
      const priced = session.surface.nodes.map((seq) => {
        const tokens = estimate(session.deriveEventMessage(session.eventAt(seq)))
        return { seq, tokens, heuristicTokens: tokens }
      })
      const surfaceTokens = priced.reduce((total, node) => total + node.tokens, 0)
      return { totalTokens: surfaceTokens + 300, surfaceTokens, nodes: priced }
    },
  }
}

/**
 * A scripted model. Each script entry is one answer: a reply string (it may
 * contain <curate> commands), `{ tool: name, input }` for a native tool call,
 * 'overflow', an Error to fail the request with, 'hang' to wait until the
 * request is aborted, or a function that receives the request options and
 * returns one of these. The last entry repeats when `repeat` is set.
 */
export function fakeModel(script, { repeat = false } = {}) {
  const calls = []
  const llm = {
    async* stream(options) {
      const index = calls.length
      calls.push(options)
      let action = script[index] ?? (repeat ? script.at(-1) : undefined)
      if (typeof action === 'function') action = await action(options)
      if (action === undefined) throw new Error(`no scripted answer for call ${index + 1}`)
      if (action instanceof Error) throw action
      if (action === 'hang') {
        await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }))
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'aborted', code: 'ABORTED' } } }
        return
      }
      if (action === 'overflow') {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'context window exceeded', code: 'CONTEXT_WINDOW_EXCEEDED' } } }
        return
      }
      const prompt = options.messages.reduce((total, message) => total + estimate(message), 0) + 300
      if (typeof action === 'object' && action.tool !== undefined) {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: `call-${index + 1}`, name: action.tool, arguments: JSON.stringify(action.input ?? {}) } }
      } else {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: action }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: action } }
      }
      yield { type: 'usage', usage: { inputTokens: 0, cacheReadTokens: prompt, cacheWriteTokens: 0, outputTokens: 500 } }
      yield { type: 'finish', reason: { kind: typeof action === 'object' ? 'tool-calls' : 'stop' } }
    },
  }
  return { llm, calls }
}

/** The text of the last message of a recorded model request. */
export const lastText = call => call.messages.at(-1).content.map(block => block.text ?? '').join('\n')

/** Wrap one JSON command in the room's tag. */
export const cmd = command => `<curate>${JSON.stringify(command)}</curate>`

export const DEFAULT_CONFIG = {
  protectTailTokens: 1000,
  segmentTokens: 1000,
  maxSteps: 16,
  maxOutputTokens: 32000,
  maxRestarts: 3,
  testRoomTokens: 0,
}

/** Only the owner can read it. Windows has no such bits; there it is the user's own folder that keeps others out. */
export async function assertPrivate(path, mode) {
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, mode)
}

/** Stands for a part that varies in a text given to {@link like}: a time, a size, a name. */
export const ANY = '\u0001'
/**
 * A pattern for one of the texts in prompts.js, so that tests check which text was sent and not how it is worded.
 * @param {string} text - the text, made with ANY where a part varies: `like(ROOM.renoted(ANY, 12))`.
 * @param {string} [flags] - of the pattern.
 * @returns {RegExp} it.
 */
export const like = (text, flags) => new RegExp(text.split(ANY).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^\\n]*?'), flags)
