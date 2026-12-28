/**
 * Original text of curated ranges, saved as private files the agent can read
 * back with its ordinary `read` and `grep` tools. Nothing is added to the
 * agent's tool list: the replacement text carries the path. Replacements met
 * inside a range are expanded through their `sourceEventSeqs`, so an archive
 * holds the original messages, not summaries of summaries.
 * @module archive
 */

import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'
import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { nodeText } from './snapshot.js'

/** Longest text of one archive the panel reads in a request. */
const READ_LIMIT = 400_000
export const ARCHIVE_NAME = /^seq-(\d+)-(\d+)-[a-f0-9]{8}\.md$/
export const ARCHIVE_DIR = /^session-[a-f0-9]{16}$/

const MESSAGE_EVENTS = new Set(['user/message', 'assistant/message', 'tool/result', 'system/message', 'developer/message'])

/** How messages are headed in archives and restored passages. */
export const ROLE = {
  zh: { user: '用户', context: '注入', checkpoint: '摘要', assistant: '助手', tool: '工具结果', system: '系统提示', developer: '工具变更' },
  en: { user: 'user', context: 'injected', checkpoint: 'summary', assistant: 'assistant', tool: 'tool result', system: 'system prompt', developer: 'tool update' },
}

/**
 * Expand checkpoints without a depth cutoff: even a very old thread can be restored.
 * @param {any} session - the Session.
 * @param {readonly { seq: number }[]} nodes - surface nodes, in order.
 * @returns {{ seq: number, message: any }[]} original messages in surface order.
 */
export function originalMessages(session, nodes) {
  const pending = nodes.map(node => Number(node.seq)).reverse()
  const out = []
  const seen = new Set()
  while (pending.length) {
    const seq = pending.pop()
    if (seen.has(seq)) continue
    seen.add(seq)
    const event = session.eventAt(seq)
    if (event === undefined || !MESSAGE_EVENTS.has(event.type)) continue
    const message = session.deriveEventMessage(event)
    if (message === null) continue
    const checkpoint = message.role === 'user' && isCompactCheckpointSource(message.source)
    if (checkpoint && Array.isArray(event.sourceEventSeqs)) {
      const inner = event.sourceEventSeqs.map(Number).filter((value) => {
        const source = session.eventAt(value)
        return source !== undefined && MESSAGE_EVENTS.has(source.type)
      })
      if (inner.length > 0) {
        for (const value of inner.reverse()) pending.push(value)
        continue
      }
    }
    out.push({ seq, message })
  }
  return out
}

// DSH's local objects are immutable. Both supported read_image versions sniff
// extensionless files, so there is no need to duplicate a user's attachments.
function locate(block, attachments) {
  if (block.type !== 'image' && block.type !== 'file') return block
  try {
    const image = block.type === 'image'
    const path = image ? attachments?.imageHostPath(block.attachment) : attachments?.fileHostPath(block.attachment)
    if (path) return { type: 'text', text: `[${image ? 'read_image' : 'file'}: ${path}]` }
  } catch {
    // A broken reference must not lose the rest of this message.
  }
  return block
}

/** Render the original messages behind a run of surface nodes. */
export function renderOriginal(session, nodes, lang = 'zh', attachments = undefined) {
  const roles = ROLE[lang] ?? ROLE.zh
  const out = []
  for (const { seq, message } of originalMessages(session, nodes)) {
    const checkpoint = message.role === 'user' && isCompactCheckpointSource(message.source)
    const role = message.role === 'user'
      ? (checkpoint ? roles.checkpoint : message.source?.kind === 'user' ? roles.user : roles.context)
      : roles[message.role] ?? message.role
    const content = message.content?.map(block => locate(block, attachments))
    out.push(`#${seq} ${role}\n${nodeText({ message: { ...message, content } })}`)
  }
  return out.join('\n\n')
}

/**
 * Take an archive apart again. Only a line that is exactly what {@link renderOriginal}
 * writes starts a message; `#123 user login` in someone's text stays text.
 * @param {string} text - the file.
 * @param {string} name - its name, which says which events it holds.
 * @returns {{ role: string, text: string }[]} the messages; none when the archive was cleared.
 */
export function archivedMessages(text, name) {
  const roles = new Map(Object.values(ROLE).flatMap(labels => Object.entries(labels).map(([role, label]) => [label, role])))
  const [first, last] = /seq-(\d+)-(\d+)-/.exec(name).slice(1).map(Number)
  const messages = []
  let seq = first - 1
  let end = 0
  for (const match of text.matchAll(/(?<=^|\n\n)#(\d+) ([^\n]+)(?:\n|$)/g)) {
    const [line, number, label] = match
    if (!roles.has(label) || Number(number) <= seq || Number(number) > last) continue
    if (messages.length > 0) messages.at(-1).text = text.slice(end, match.index).trimEnd()
    seq = Number(number)
    end = match.index + line.length
    messages.push({ role: roles.get(label), text: '' })
  }
  if (messages.length > 0) messages.at(-1).text = text.slice(end).trimEnd()
  return messages
}

/** Publish a complete file or leave the previous version alone, even on ENOSPC. */
export async function writePrivate(path, text) {
  const temp = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await writeFile(temp, text, { flag: 'wx', mode: 0o600 })
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

/** Writes archive files under one private directory. */
export class ArchiveStore {
  /**
   * @param {string} dir - archive root.
   * @param {any} [ctx] - plugin context, for the attachment store.
   */
  constructor(dir, ctx) {
    this.dir = dir
    this.ctx = ctx
  }

  /**
   * @param {string} sessionId - session id.
   * @returns {string} the directory with this session's archives.
   */
  sessionDir(sessionId) {
    return join(this.dir, `session-${createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 16)}`)
  }

  /**
   * A path as long as the ones {@link save} returns, for pricing a replacement before it is written.
   * @param {any} session - the Session.
   * @returns {string} the sample path.
   */
  samplePath(session) {
    return join(this.sessionDir(session.id), 'seq-123456-123456-abcdef01.md')
  }

  /** Only trust the generated footer on a checkpoint, not paths quoted in ordinary chat. */
  *references(session) {
    for (const seq of session.surface.nodes) {
      const event = session.eventAt(seq)
      if (event?.type !== 'user/message') continue
      const message = session.deriveEventMessage(event)
      if (!message?.source || !isCompactCheckpointSource(message.source)) continue
      // With recall_context the path is only in the local summary, not in the model's context.
      const prior = seq > 0 && session.eventAt(seq - 1)
      const body = prior?.type === 'compaction/summary' && prior.data.compactionId === message.source.compactionId
        ? nodeText({ message: { content: prior.data.summary } }) : nodeText({ message })
      const footer = [...body.matchAll(/^(原文存档：|Original archived at: )(.+)$/gm)].at(-1)
      if (!footer) continue
      const path = footer[2]
      const dir = dirname(path)
      const span = ARCHIVE_NAME.exec(basename(path))
      if (span && dirname(dir) === this.dir && ARCHIVE_DIR.test(basename(dir))) {
        yield { path, nodes: [{ seq }], span: { low: Number(span[1]), high: Number(span[2]) }, lang: footer[1] === '原文存档：' ? 'zh' : 'en' }
      }
    }
  }

  /** A fork may be the last surviving owner of a checkpoint copied from a deleted session. */
  async heal(session) {
    const storage = this.storage
    if (storage?.gone.has(String(session.id)) || storage?.engine.curation.archive === false) return
    for (const ref of this.references(session)) {
      await this.save({ ...ref, session, admit: storage && (bytes => storage.admit(bytes)) }, ref.path)
    }
  }

  /**
   * Save the original text of a range.
   * @param {object} input - what to save.
   * @param {any} input.session - the Session.
   * @param {readonly any[]} input.nodes - the range's surface nodes.
   * @param {{ low: number, high: number }} input.span - original seq span, for the file name.
   * @param {'zh'|'en'} input.lang - label language.
   * @param {(bytes: number) => Promise<boolean>} [input.admit] - whether there is space for this many bytes.
   * @param {string} [missing] - an inherited path validated by references().
   * @returns {Promise<string | undefined>} the file path, or undefined when there is no space.
   */
  async save({ session, nodes, span, lang, admit }, missing) {
    // Concurrent rooms must not spend the same remaining space twice.
    const write = async () => {
      const id = String(session.id)
      if (this.storage?.gone.has(id)) return undefined
      // In particular, a user-cleared notice must never be replaced with the original.
      if (missing && await lstat(missing).catch(error => error.code !== 'ENOENT')) return undefined
      const path = missing ?? join(this.sessionDir(id), `seq-${span.low}-${span.high}-${randomBytes(4).toString('hex')}.md`)
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      if (!(await lstat(this.dir)).isDirectory() || !(await lstat(dirname(path))).isDirectory()) throw new Error('invalid archive directory')
      const header = lang === 'en' ? 'Self-curation archive' : '自整理存档'
      const body = renderOriginal(session, nodes, lang, this.ctx?.get?.('attachments'))
      const text = `# ${header} · ${id} · seq ${span.low}–${span.high}\n# ${lang === 'en' ? 'saved' : '保存于'} ${new Date().toISOString()}\n\n${body}\n`
      const size = Buffer.byteLength(text)
      if (admit !== undefined && !await admit(size)) return undefined
      await this.storage?.track(id)
      await writePrivate(path, text)
      await this.storage?.published(id, path, size)
      return path
    }
    return this.storage ? this.storage.enqueue(write) : write()
  }

  /** Do not follow a redirected root or an escape via a nested symlink. */
  async resolveFile(path) {
    try {
      if (!(await lstat(this.dir)).isDirectory()) return undefined
      const root = await realpath(this.dir)
      const real = await realpath(path)
      if (real.startsWith(root + sep) && real.endsWith('.md')) return real
    } catch {
      return undefined
    }
  }

  /**
   * Remove an archive whose range was not replaced after all.
   * @param {string} path - a path {@link save} returned.
   */
  async discard(path) {
    if (await this.resolveFile(path)) {
      await rm(path, { force: true })
      this.storage?.invalidate()
    }
  }

  /**
   * Read one archive for the panel; only files under the archive directory.
   * @param {string} path - the archive path from a record.
   * @returns {Promise<{ path: string, text: string, bytes: number, truncated: boolean }>} the text.
   */
  async read(path) {
    const real = await this.resolveFile(path)
    if (real === undefined) throw new Error('not an archive file of this plugin')
    const { size } = await stat(real)
    const full = await readFile(real, 'utf8')
    const text = full.slice(0, READ_LIMIT)
    return { path: real, bytes: size, truncated: full.length > READ_LIMIT, text, messages: archivedMessages(text, basename(real)) }
  }
}
