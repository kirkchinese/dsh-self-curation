/**
 * A minimal real host: DSH's own session store, persistence, projections and
 * token meter, in process, on a temporary directory. Only the model and the
 * agent loop are doubles. The DSH that `node_modules` links to is the one under
 * test, so the same tests cover every supported version (scripts/test-on.sh).
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import * as imageOffload from '@deepseek-ai/dsh-compaction-image-offload'
import { createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, buildSessionHeader } from '@deepseek-ai/dsh-session'
import * as sessionData from '@deepseek-ai/dsh-session-data-persisted'
import * as persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as projection from '@deepseek-ai/dsh-session-projection'
import * as query from '@deepseek-ai/dsh-session-query'
import * as store from '@deepseek-ai/dsh-session-store'
import * as meter from '@deepseek-ai/dsh-token-meter'
import { SelfCurationEngine } from '../index.js'
import { fakeModel } from './helpers.mjs'

const text = value => [{ type: 'text', text: value }]
const appended = { surfaceOp: 'append' }
const ROUTE = { provider: 'fake', model: 'fake' }
const TOOLS = [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }]

/** A user message as a person sends it. */
export const personSays = value => createUserMessage({ content: text(value), source: { kind: 'user' } })

/**
 * Mount the plugin on a real host with one session. Every question and answer
 * carries `ORIGINAL-<turn>`, so a test can tell whether original text survived
 * where it should not.
 * @param {object} [input] - inputs.
 * @param {any[]} [input.script] - the scripted model's answers, as `fakeModel` takes them.
 * @param {boolean} [input.repeat] - repeat the last answer.
 * @param {object} [input.curation] - curation settings.
 * @param {number} [input.turns] - finished turns.
 * @param {string} [input.filler] - what fills every question and answer up.
 * @param {string} [input.system] - the system prompt.
 * @param {(text: string) => number} [input.count] - how many tokens the model counts for a text; its requests then report usage.
 * @param {boolean} [input.idle] - leave the agent idle; otherwise a turn is open and about to take a step.
 * @param {object} [input.meta] - session header fields, such as `origin`.
 * @param {Record<string, number>} [input.windows] - context windows of models other than the usual one.
 * @param {string} [input.root] - reuse the directory of an earlier host.
 * @param {string} [input.resume] - open this stored session instead of making one.
 */
export async function makeHost({ script = [], repeat = false, curation = {}, turns = 8, idle = false, meta = {}, filler = 'x'.repeat(2000), system = 'You are a test agent.', count, windows = {}, root, resume } = {}) {
  root ??= await mkdtemp(join(tmpdir(), 'self-curation-host-'))
  const ctx = new Context()
  const mounted = []
  const mount = async (plugin, config) => {
    const fiber = ctx.plugin(plugin.default ?? plugin, config)
    mounted.push(fiber)
    await fiber
    return fiber
  }
  const model = fakeModel(script, { repeat })
  const agents = new Map()
  const warnings = []
  class ScriptedLlm extends Service {
    constructor(serviceCtx) { super(serviceCtx, 'llm') }

    stream(options) { return model.llm.stream(options) }

    async resolveModelInfo(provider, modelId) { return { context: { contextWindow: windows[modelId] ?? 1_000_000 }, defaultMaxTokens: 0 } }

    imageRequestPricing() { return undefined }

    fileRequestText() { return '[file]' }
  }
  class Agents extends Service {
    constructor(serviceCtx) { super(serviceCtx, 'agents') }

    get(id) { return agents.get(String(id)) }

    list() { return [...agents.values()] }

    /** Undo starts a new agent with a seed; run the real persistence and session services. */
    async createFromData(data, { setup, agentOptions }) {
      const session = await enter(data, 'create')
      const agent = { session, options: agentOptions, status: 'idle' }
      await setup(ctx, agent)
      agents.set(session.id, agent)
      return { agent }
    }
  }
  let engine
  class ObservedEngine extends SelfCurationEngine {
    constructor(engineCtx, config) {
      super(engineCtx, config)
      engine = this
    }
  }
  await mount(persistence, { root: join(root, 'sessions') })
  await mount(sessionData, {})
  await mount(store)
  await mount(projection)
  await mount(query)
  await mount(meter)
  await mount(ScriptedLlm)
  await mount(Agents)
  await mount({ name: imageOffload.name, inject: imageOffload.inject, apply: imageOffload.apply })
  const plugin = await mount(ObservedEngine, {
    curation: { protectTailTokens: 500, segmentTokens: 1000, thresholdTokens: 7000, language: 'zh', dataDir: join(root, 'curation'), ...curation },
  })
  engine.ctx.logger.warn = message => warnings.push(String(message))

  const enter = async (data, mode) => {
    const session = ctx.get('sessions').prepare(data, { mode })
    // As DSH does it: what was added before the session is announced is stored here, live events by the backend.
    await data.flush()
    ctx.get('sessions').enter(session)
    ctx.get('sessions').announce(session)
    return session
  }
  const session = resume === undefined
    ? await enter(await ctx.get('sessionData').create(buildSessionHeader(SessionId('session-real'), { cwd: root, ...meta }), {}), 'create')
    : await enter(await ctx.get('sessionData').open(SessionId(resume), { mode: 'write' }), 'restore')

  const messages = () => session.surface.nodes.map(seq => session.deriveEventMessage(session.eventAt(seq))).filter(message => message !== null)
  const counted = message => message.content.reduce((total, block) => total + count(block.text ?? block.arguments ?? ''), 0)
  /** What the model counts for the next request. */
  const realTokens = () => messages().reduce((total, message) => total + counted(message), count(JSON.stringify(TOOLS)))
  const answer = (at, content) => {
    const message = createAssistantMessage({ content, source: ROUTE })
    const usage = count === undefined ? {} : { usage: { inputTokens: 10, cacheReadTokens: realTokens() - 10, cacheWriteTokens: 0, outputTokens: counted(message) } }
    session.append('assistant/message', { ...at, message, ...usage, stream: [] }, appended)
  }

  /** One finished turn, or an open one ending in a big tool result. */
  const addTurn = (turn, { result, finish = true } = {}) => {
    const at = { turn, step: 1 }
    session.append('turn/start', { turn })
    session.append('step/start', at)
    if (turn === 1) session.append('system/message', { ...at, message: createSystemMessage(system) }, appended)
    session.append('user/message', personSays(`问题 ${turn}：ORIGINAL-${turn} ${filler}`), appended)
    if (turn === 1) {
      session.append('request/header', { header: { config: ROUTE, tools: TOOLS }, reason: 'initial' })
      session.append('request/context', { ...ROUTE, contextWindow: 1_000_000 })
    }
    if (result === undefined) {
      answer(at, text(`回答 ${turn}：ORIGINAL-${turn} ${filler}`))
    } else {
      const callId = `call-${turn}`
      answer(at, [{ type: 'tool-call', id: callId, name: 'read', arguments: '{"path":"big.txt"}' }])
      session.append('tool/call', { ...at, callId, name: 'read', arguments: '{"path":"big.txt"}' })
      session.append('tool/result', { ...at, message: createToolResultMessage({ callId, content: text(result), isError: false }) }, appended)
    }
    session.append('step/end', at)
    if (finish) session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  if (resume === undefined) {
    for (let turn = 1; turn <= turns; turn += 1) addTurn(turn)
    if (!idle) session.append('turn/start', { turn: turns + 1 })
  }

  const makeAgent = (session, phase) => ({
    session,
    options: {},
    phase,
    /** As in DSH, a maintenance task leaves the public status idle. */
    get status() { return this.phase === 'running' ? 'running' : 'idle' },
    runMaintenance(task) {
      if (this.phase !== 'idle') throw new Error('agent already has active work')
      this.phase = 'maintenance'
      this.abort = new AbortController()
      return (async () => {
        try {
          return await task(this.abort.signal)
        } finally {
          this.phase = 'idle'
        }
      })()
    },
  })
  /** As DSH announces an agent: whoever made it waits for the listeners. */
  const announce = async (session, source, phase = 'idle') => {
    const agent = makeAgent(session, phase)
    agents.set(String(session.id), agent)
    await ctx.serial('agent/created', { agent, source })
    return agent
  }
  const agent = await announce(session, resume === undefined ? 'startup' : 'resume', idle ? 'idle' : 'running')

  return {
    ctx, root, engine, session, agent, agents, model, plugin, warnings, addTurn, realTokens,
    /** Fork a conversation the way DSH does, through event `at`; by default through the end of its last turn, like the button below an answer. */
    async fork(source = session, at = this.events('turn/end').at(-1).seq, meta = {}) {
      await ctx.get('sessions').flush(source)
      const observed = await ctx.get('sessionQuery').observeSession(source.id)
      try {
        const data = await observed.data.fork(SessionId(`session-${agents.size}`), { at, signal: new AbortController().signal, meta })
        return await announce(await enter(data, 'create'), 'startup')
      } finally {
        observed[Symbol.dispose]()
      }
    },
    /** Open another conversation, such as a subagent's: `{ origin: 'subagent', parentSession }`. */
    async open(id, meta = {}) {
      return announce(await enter(await ctx.get('sessionData').create(buildSessionHeader(SessionId(id), { cwd: root, ...meta }), {}), 'create'), 'startup')
    },
    /** Have a conversation on the screen. */
    show: id => ctx.get('selfCuration').api.subscribe(id, () => {}),
    /** What the conversation's next request would carry. */
    messages,
    /** Every event of the log, or those of some types. */
    events: (...types) => {
      const out = []
      for (let seq = 0; seq < Number(session.seq); seq += 1) {
        const event = session.eventAt(seq)
        if (types.length === 0 || types.includes(event.type)) out.push(event)
      }
      return out
    },
    tokens: () => ctx.get('tokenMeter').measure(session).totalTokens,
    /** Let the agent propose its next step, the way the agent loop does. */
    step(messages = [], signal = new AbortController().signal, modelSelection = ROUTE) {
      return ctx.waterfall('agent/pre-step', { agent, messages, turn: turns + 1, step: 1, signal, modelSelection }, async () => ({ kind: 'enter', messages }))
    },
    /** Type `/curate …` on the idle agent and wait for the curation: what its row says in the end. */
    async curate(rawInput = '') {
      const reply = await engine.runCommand({ agent, rawInput })
      while (agent.phase === 'maintenance') await new Promise(resolve => setTimeout(resolve, 5))
      return this.events('command/done').at(-1)?.data ?? reply
    },
    /** End the open turn and come to rest. */
    async rest() {
      session.append('turn/end', { turn: turns + 1, reason: { kind: 'completed' } })
      agent.phase = 'idle'
      ctx.emit('agent/status', { agent, status: 'idle' })
      while (engine.active.size > 0 || (await engine.records.state('session-real')).requested) await new Promise(resolve => setTimeout(resolve, 5))
    },
    async history() { return engine.records.history('session-real') },
    async lastRecord() { return engine.recordOf('session-real', (await engine.records.history('session-real'))[0].id) },
    async dispose({ keep = false } = {}) {
      await ctx.get('sessions').flush(session)
      for (const fiber of mounted.reverse()) await fiber.dispose()
      if (!keep) await rm(root, { recursive: true, force: true })
    },
  }
}
