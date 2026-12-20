/**
 * Original text of curated ranges, saved as private files the agent can read
 * back with its ordinary `read` and `grep` tools. Nothing is added to the
 * agent's tool list: the replacement text carries the path. Replacements met
 * inside a range are expanded through their `sourceEventSeqs`, so an archive
 * holds the original messages, not summaries of summaries.
 * @module archive
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { nodeText } from './snapshot.js'

const MESSAGE_EVENTS = new Set(['user/message', 'assistant/message', 'tool/result', 'system/message', 'developer/message'])

const ROLE = {
  zh: { user: '用户', context: '注入', checkpoint: '摘要', assistant: '助手', tool: '工具结果', system: '系统提示', developer: '工具变更' },
  en: { user: 'user', context: 'injected', checkpoint: 'summary', assistant: 'assistant', tool: 'tool result', system: 'system prompt', developer: 'tool update' },
}

/**
 * Render the original messages behind a run of surface nodes.
 * @param {any} session - the Session.
 * @param {readonly { seq: number }[]} nodes - surface nodes, in order.
 * @param {'zh'|'en'} lang - label language.
 * @returns {string} the rendered history, one block per original message.
 */
export function renderOriginal(session, nodes, lang = 'zh') {
  const roles = ROLE[lang] ?? ROLE.zh
  const out = []
  const seen = new Set()
  const render = (seq, depth) => {
    if (seen.has(seq)) return
    seen.add(seq)
    const event = session.eventAt(seq)
    if (event === undefined || !MESSAGE_EVENTS.has(event.type)) return
    const message = session.deriveEventMessage(event)
    if (message === null) return
    const checkpoint = message.role === 'user' && isCompactCheckpointSource(message.source)
    if (checkpoint && Array.isArray(event.sourceEventSeqs) && depth < 16) {
      const inner = event.sourceEventSeqs.map(Number).filter((value) => {
        const source = session.eventAt(value)
        return source !== undefined && MESSAGE_EVENTS.has(source.type)
      })
      if (inner.length > 0) {
        for (const value of inner) render(value, depth + 1)
        return
      }
    }
    const role = message.role === 'user'
      ? (checkpoint ? roles.checkpoint : message.source?.kind === 'user' ? roles.user : roles.context)
      : roles[message.role] ?? message.role
    if (message.role === 'system') {
      out.push(`#${seq} ${role}`)
      return
    }
    out.push(`#${seq} ${role}\n${nodeText({ message })}`)
  }
  for (const node of nodes) render(Number(node.seq), 0)
  return out.join('\n\n')
}

/** Writes archive files under one private directory. */
export class ArchiveStore {
  /** @param {string} dir - archive root. */
  constructor(dir) {
    this.dir = dir
  }

  /**
   * Save the original text of a range.
   * @param {object} input - what to save.
   * @param {any} input.session - the Session.
   * @param {readonly any[]} input.nodes - the range's surface nodes.
   * @param {{ low: number, high: number }} input.span - original seq span, for the file name.
   * @param {'zh'|'en'} input.lang - label language.
   * @returns {Promise<string>} the file path.
   */
  async save({ session, nodes, span, lang }) {
    const sessionDir = join(this.dir, `session-${createHash('sha256').update(String(session.id)).digest('hex').slice(0, 16)}`)
    await mkdir(sessionDir, { recursive: true, mode: 0o700 })
    const path = join(sessionDir, `seq-${span.low}-${span.high}-${randomBytes(4).toString('hex')}.md`)
    const header = lang === 'en'
      ? `# Self-curation archive · ${session.id} · seq ${span.low}–${span.high}\n# saved ${new Date().toISOString()}\n\n`
      : `# 自整理存档 · ${session.id} · seq ${span.low}–${span.high}\n# 保存于 ${new Date().toISOString()}\n\n`
    await writeFile(path, `${header}${renderOriginal(session, nodes, lang)}\n`, { flag: 'wx', mode: 0o600 })
    return path
  }
}
