/** Mounted in the DSH that real-dsh.mjs starts: a scripted model, and a person who talks to it. */
import { randomUUID } from 'node:crypto'
import { renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'

export const name = 'self-curation-real-dsh'
export const inject = ['agents', 'agentPresets', 'commands', 'llm', 'loader', 'sessions']

const ROUTE = { provider: 'scripted', model: 'scripted' }
const textOf = message => (message?.content ?? []).map(block => block.text ?? '').join('\n')

/** What the model does, going by what has come in since its last message. */
function reply(messages) {
  const news = messages.slice(messages.findLastIndex(message => message.role === 'assistant') + 1)
  const text = news.map(textOf).join('\n')
  if (text.includes('The curation is over')) return 'Nothing was in the way.'
  if (news.some(message => message.role === 'tool')) return 'Found it.'
  if (/^\[CURATION \|/m.test(text)) {
    const actions = ['S1', 'S2', 'S3'].map((segment, i) => ({ action: 'summarize', segment, text: `List ${i + 1} was read.` }))
    return { name: 'curate_context', input: { notes: 'Notes: the limit is 63.', commands: [{ op: 'mark', actions }, { op: 'done' }] } }
  }
  return text.includes('Look it up') ? { name: 'recall_context', input: { find: 'line 2-7' } } : 'Read.'
}

class Scripted extends LlmAdapter {
  async resolveModel(provider, id) { return { provider, id, name: id, context: { contextWindow: 200_000 }, defaultMaxTokens: 32_000 } }

  async* stream({ messages }) {
    const answer = reply(messages)
    const block = typeof answer === 'string' ? { type: 'text', text: answer } : { type: 'tool-call', id: `call-${randomUUID()}`, name: answer.name, arguments: JSON.stringify(answer.input) }
    yield { type: 'block-start', index: 0, blockType: block.type }
    yield { type: 'block-end', index: 0, block }
    yield { type: 'usage', usage: { inputTokens: Math.ceil(JSON.stringify(messages).length / 4), cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50 } }
    yield { type: 'finish', reason: { kind: block.type === 'text' ? 'stop' : 'tool-calls' } }
  }
}

async function talk(ctx) {
  await ctx.get('loader').await()
  ctx.llm.registerAdapter([ROUTE.provider], new Scripted())
  const { agent } = await ctx.agents.create({
    sessionId: `session-${randomUUID()}`, agentOptions: ROUTE, meta: { cwd: process.cwd(), agentPreset: 'standard' },
    setup: async agentCtx => {
      installModelSelection(agentCtx)
      await ctx.agentPresets.mount(agentCtx, 'standard')
    },
  })
  const { session } = agent
  const last = (type, test = () => true) => {
    for (let seq = Number(session.seq) - 1; seq >= 0; seq--) {
      const event = session.eventAt(seq)
      if (event?.type === type && test(event.data)) return { seq, data: event.data }
    }
  }
  /** Wait for the next event of a kind. */
  const next = async (type, act, test) => {
    const before = Number(session.seq)
    await act()
    for (const until = Date.now() + 60_000; ; await delay(50)) {
      const event = last(type, test)
      if (event?.seq >= before) return event.data
      if (Date.now() > until) throw new Error(`no ${type}`)
    }
  }
  const say = async text => {
    await next('turn/end', () => agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })))
    await agent.whenIdle()
  }
  const context = () => session.surface.nodes.map(seq => textOf(session.deriveEventMessage(session.eventAt(seq)))).join('\n')

  for (const [i, which] of ['first', 'second', 'third'].entries()) {
    await say(Array.from({ length: 400 }, (_, n) => `line ${i + 1}-${n + 1} of the ${which} list: ${(n * 7919) % 104729}`).join('\n'))
  }
  await say('That is all for now.')
  const done = await next('command/done', () => ctx.commands.execute(agent, '/curate', [], new AbortController().signal), data => data.commandId?.startsWith('curate-'))
  const after = context()
  await say('Look it up.')
  return { said: done.text, context: after, found: textOf(last('tool/result').data.message) }
}

export function apply(ctx) {
  const file = join(process.env.SELF_CURATION_OUT, 'results.json')
  void talk(ctx).catch(error => ({ error: String(error?.stack ?? error) })).then(results => {
    writeFileSync(`${file}.tmp`, JSON.stringify(results))
    renameSync(`${file}.tmp`, file)
  })
}
