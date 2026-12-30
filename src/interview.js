/** A short-lived continuation of a room, never a turn in the conversation. @module interview */
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, readdir, rm, rmdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { BlockAssembler, LlmError, createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { writePrivate } from './archive.js'
import { stamp } from './history.js'
import { LOCAL } from './local.js'
import { argumentsOf } from './outline.js'
import { DEBUG } from './prompts.js'
import { addUsage, userInput } from './room.js'
import { blocksText, toolCallsOf } from './text.js'

const message = error => error instanceof Error ? error.message : String(error)

/**
 * What has happened since the last curation that changed something. Fold only new events, even when a long conversation
 * is curated often. A nested dispatch isn't a tool/call.
 */
export function sinceLast(session, indexes) {
  const log = indexes.get(session) ?? { seq: 0, first: new Map(), boundary: -1, changed: undefined }
  indexes.set(session, log)
  for (; log.seq < session.seq; log.seq++) {
    const event = session.eventAt(log.seq)
    if (!event) continue
    const { type, data, time } = event
    if (type === 'compaction/end' && !data.error && data.sourceCommandId?.startsWith('curate-')) log.changed = data.sourceCommandId
    else if (type === 'command/done' && data.commandId && data.commandId === log.changed && Number.isFinite(time)) {
      log.boundary = log.seq
      log.since = { at: new Date(time).toISOString(), steps: 0, recalls: 0, again: new Set() }
    } else if (type === 'assistant/message' && log.since) log.since.steps++
    else if (type === 'tool/call') {
      if (data.name === 'recall_context' && log.since) log.since.recalls++
      if (!['read', 'Read', 'read_file'].includes(data.name)) continue
      const args = argumentsOf(data.arguments)
      const path = args?.file_path ?? args?.path
      if (typeof path !== 'string' || !path) continue
      if (!log.first.has(path)) log.first.set(path, log.seq)
      if (log.first.get(path) < log.boundary) log.since.again.add(path)
    }
  }
  if (log.since) return { ...log.since, again: [...log.since.again] }
}

/** Work on a copy. Only a complete, successful exchange becomes part of the next request. */
async function answer(llm, scene, question, signal, words) {
  const { provider, model } = scene.options
  const messages = [...scene.messages, userInput(scene.started ? question : DEBUG.opening(question))]
  const usage = {}
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted()
    const assembler = new BlockAssembler()
    for await (const chunk of llm.stream({ ...scene.options, messages: [...messages], signal })) assembler.push(chunk)
    const end = assembler.finish
    if (end.kind === 'error' || end.kind === 'aborted') throw LlmError.fromFailure(end.failure)
    addUsage(usage, assembler.usage)
    const content = assembler.blocks()
    const { replayState } = assembler
    if (content.length) messages.push(createAssistantMessage({ content, source: { provider, model, ...(replayState === undefined ? {} : { replayState }) } }))
    for (const call of toolCallsOf(content)) {
      messages.push(createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: DEBUG.noTools }], isError: true }))
    }
    const text = blocksText(content.filter(block => block.type === 'text'))
    if (text.trim()) return { messages, answer: text, usage }
  }
  throw new Error(words.noAnswer)
}

/** Curations that can still be asked, in all conversations together. Each holds on to the whole request of its last round. */
const KEPT = 5
/** An answer nobody has collected. */
const STALE_MS = 3600_000

const alive = pid => {
  try { return process.kill(pid, 0) } catch (error) { return error.code === 'EPERM' }
}

export class Interviews {
  constructor(engine) {
    this.engine = engine
    this.scenes = new Map()
    this.pending = Promise.resolve()
    /** The conversation goes on right after a curation. Its request goes first, for a provider may take only one at a time. */
    this.headStart = 3000
    this.configure()
  }

  /**
   * Follow the settings. Every start has a mailbox of its own, because several processes can share a data directory, and
   * a change of data directory must not send an old answer to the new store.
   */
  configure() {
    const root = this.engine.curation.debug && !this.engine.lifetime.signal.aborted ? join(this.engine.dataDir, 'debug') : undefined
    if (root === this.root) return this.pending
    clearInterval(this.timer)
    const [oldRoot, old] = [this.root, this.dir]
    this.root = root
    this.dir = root && join(root, `${process.pid}-${randomBytes(4).toString('hex')}`)
    this.indexes = root ? new WeakMap() : undefined
    for (const scene of this.scenes.values()) scene.stop.abort()
    this.scenes.clear()
    if (old) this.enqueue(async () => {
      await rm(old, { recursive: true, force: true })
      await rmdir(oldRoot).catch(() => {}) // Another process may have its mailbox there.
    })
    if (root) {
      this.enqueue(async () => {
        for (const name of await readdir(root).catch(() => [])) {
          const pid = /^(\d+)-[\da-f]{8}$/.exec(name)?.[1]
          if (pid && !alive(Number(pid))) await rm(join(root, name), { recursive: true, force: true })
        }
      })
      this.publish()
      this.timer = setInterval(() => this.enqueue(() => this.poll()), 1000).unref()
    }
    return this.pending
  }

  /** Serialize mailbox changes, not model calls. A slow answer must not hold up another room. */
  enqueue(work) {
    this.pending = this.pending.then(work).then(() => { this.warned = undefined }, error => {
      // The mailbox is looked at every second. What is wrong with it is said once.
      if (this.warned === message(error)) return
      this.warned = message(error)
      this.engine.ctx.logger.warn(`self-curation: ${this.warned}`)
    })
  }

  publish() {
    const { dir } = this
    this.enqueue(async () => {
      if (!dir || dir !== this.dir) return
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const open = [...this.scenes.values()].map(scene => scene.info).reverse()
      await writePrivate(join(dir, 'ready.json'), JSON.stringify({ pid: process.pid, open }))
    })
  }

  /** Answers quote the conversation, so those nobody has collected go as well. */
  forget(sessionId) {
    const { dir } = this
    if (!dir) return
    for (const [id, scene] of this.scenes) {
      if (sessionId !== undefined && scene.info.sessionId !== sessionId) continue
      scene.stop.abort()
      this.scenes.delete(id)
    }
    this.enqueue(async () => {
      for (const name of await readdir(dir).catch(() => [])) if (name.startsWith('answer-')) await rm(join(dir, name), { force: true })
    })
    this.publish()
  }

  /**
   * Hold on to what the model had in front of it at the end.
   * @param {{ id: string, sessionId: string, startedAt: string, since?: object }} record - the curation.
   * @param {object} scene - its last request, with what came of it.
   * @param {boolean} ask - put the usual questions. One that was stopped or failed is only asked by hand.
   */
  keep({ id, sessionId, startedAt, since }, { messages, ...options }, ask) {
    const open = [...this.scenes.values()]
    if (open.length >= KEPT) {
      const { info, stop } = open.find(scene => !scene.asking) ?? open[0]
      stop.abort()
      this.scenes.delete(info.id)
      this.engine.emitChange(info.sessionId)
    }
    const info = { id, sessionId, startedAt, model: options.model }
    this.scenes.set(id, { info, messages, options, stop: new AbortController(), queue: Promise.resolve(), asking: 0 })
    this.publish()
    if (ask) void this.ask(id, DEBUG.questions(since && { ...since, at: stamp(Date.parse(since.at)) }), 'auto')
  }

  summaries(records) {
    return records.map(record => {
      const scene = this.scenes.get(record.id)
      return { ...record, open: !!scene, asking: !!scene?.asking }
    })
  }

  /** Synchronous rejection lets the panel distinguish acceptance from the eventual answer. */
  ask(id, question, by, sessionId) {
    const session = sessionId && this.engine.ctx.sessions.get(sessionId)
    const words = LOCAL[session ? this.engine.replyLanguage(session) : 'en']
    if (!this.dir) throw new Error(words.debugOff)
    const scene = this.scenes.get(id)
    if (!scene || sessionId && sessionId !== scene.info.sessionId) throw new Error(words.expired)
    if (by !== 'auto' && (typeof question !== 'string' || !question.trim() || question.trim().length > 4000)) throw new Error(words.invalidQuestion)
    question = question.trim()
    scene.asking++
    const { signal } = scene.stop
    scene.queue = scene.queue.then(async () => {
      if (by === 'auto') await delay(this.headStart, undefined, { signal })
      const started = Date.now()
      const at = new Date(started).toISOString()
      let entry, result
      try {
        signal.throwIfAborted()
        result = await answer(this.engine.ctx.llm, scene, question, signal, words)
        entry = { by, question, at, answer: result.answer, usage: result.usage, durationMs: Date.now() - started }
      } catch (error) {
        entry = { by, question, at, error: message(error) }
      }
      signal.throwIfAborted()
      await this.engine.finishing(this.engine.records.save(scene.info, { entry, signal }))
      signal.throwIfAborted()
      if (result) {
        scene.messages = result.messages
        scene.started = true
      }
      return entry
    }).catch(error => {
      if (!signal.aborted) this.engine.ctx.logger.warn(`self-curation: could not save an answer: ${message(error)}`)
      return { by, question, at: new Date().toISOString(), error: message(error) }
    }).finally(() => {
      scene.asking--
      this.engine.emitChange(scene.info.sessionId)
    })
    this.engine.emitChange(scene.info.sessionId)
    return scene.queue
  }

  async poll() {
    const { dir } = this
    if (!dir) return
    const names = await readdir(dir).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    // Somebody has tidied up the data directory.
    if (!names) return this.publish()
    for (const name of names) {
      const path = join(dir, name)
      const [, id] = /^ask-([\w-]+)\.json$/.exec(name) ?? []
      if (id) {
        const raw = await readFile(path, 'utf8').catch(() => '')
        await rm(path, { recursive: true, force: true })
        if (dir === this.dir) void this.reply(dir, id, raw)
      } else if (name !== 'ready.json') {
        const file = await stat(path).catch(() => undefined)
        if (file && Date.now() - file.mtimeMs > STALE_MS) await rm(path, { recursive: true, force: true })
      }
    }
  }

  async reply(dir, name, raw) {
    const result = {}
    try {
      const { id, question } = JSON.parse(raw)
      Object.assign(result, { id, sessionId: this.scenes.get(id)?.info.sessionId, question })
      const entry = await this.ask(id, question, 'script')
      Object.assign(result, { question: entry.question, answer: entry.answer, error: entry.error, usage: entry.usage, durationMs: entry.durationMs })
    } catch (error) {
      result.error = message(error)
    }
    this.enqueue(() => {
      if (dir === this.dir) return writePrivate(join(dir, `answer-${name}.json`), JSON.stringify(result))
    })
  }
}
