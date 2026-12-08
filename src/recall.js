/**
 * `context_recall`: the main agent reads original history back from the
 * session log by seq, including spans a curation or compaction shadowed.
 * @module recall
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { blocksText, toolCallsOf } from './text.js'

/** Characters returned per call before paging. */
const PAGE_CHARS = 24_000
/** Events read per call. */
const MAX_EVENTS = 600

/**
 * Render original events [fromSeq, toSeq] as text.
 * @param {any} session - the agent-owned Session.
 * @param {number} fromSeq - first seq (inclusive).
 * @param {number} toSeq - last seq (inclusive).
 * @returns {string} the rendered history.
 */
function renderHistory(session, fromSeq, toSeq) {
  const onSurface = new Set(session.surface.nodes.map(Number))
  const toolNames = new Map()
  const lines = []
  const last = Math.min(toSeq, fromSeq + MAX_EVENTS - 1, session.seq - 1)
  for (let seq = fromSeq; seq <= last; seq += 1) {
    const event = session.eventAt(seq)
    if (event === undefined) continue
    const message = session.deriveEventMessage(event)
    if (message === null) continue
    const where = onSurface.has(seq) ? '' : '（已不在当前上下文）'
    switch (message.role) {
      case 'assistant': {
        const calls = toolCallsOf(message.content)
        for (const call of calls) toolNames.set(call.id, call.name)
        const text = blocksText(message.content)
        const callText = calls.map(call => `→ ${call.name}(${call.arguments ?? ''})`).join('\n')
        lines.push(`#${seq} 助手${where}：${[text, callText].filter(part => part.length > 0).join('\n')}`)
        break
      }
      case 'tool':
        lines.push(`#${seq} 工具结果 ${toolNames.get(message.toolCallId) ?? ''}${where}：${blocksText(message.content)}`)
        break
      case 'user':
        lines.push(`#${seq} 用户/注入${where}：${blocksText(message.content)}`)
        break
      case 'system':
        lines.push(`#${seq} 系统提示${where}：（略）`)
        break
      default:
        lines.push(`#${seq} ${message.role}${where}`)
    }
  }
  if (last < toSeq) lines.push(`（只读到 seq ${last}；继续请从 from_seq=${last + 1} 开始）`)
  return lines.join('\n\n')
}

/**
 * Register `context_recall` on the tools registry of `ctx`.
 * @param {any} ctx - a context with the `tools` service injected.
 */
export function registerRecallTool(ctx) {
  ctx.tools.register(defineTool({
    name: 'context_recall',
    description: 'Read original conversation history back by seq number, including spans that were summarized or omitted when your context was curated or compacted. Curated notes cite their spans as "seq a–b".',
    parameters: {
      from_seq: { type: 'integer', required: true, description: 'First seq to read (inclusive).' },
      to_seq: { type: 'integer', description: 'Last seq to read (inclusive); defaults to from_seq.' },
      offset: { type: 'integer', description: 'Character offset for paging; pass nextOffset from the previous call.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          nextOffset: { type: 'integer' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.nextOffset === undefined
          ? value.text
          : `${value.text}\n\n[未完：继续请用 offset=${value.nextOffset}]`,
      }],
    },
    execute(args, exec) {
      const session = exec.agent?.session
      if (session === undefined) throw new Error('context_recall requires an owning agent session')
      const fromSeq = Math.max(0, Math.min(args.from_seq, args.to_seq ?? args.from_seq))
      const toSeq = Math.max(args.from_seq, args.to_seq ?? args.from_seq)
      const full = renderHistory(session, fromSeq, toSeq)
      const offset = Math.max(0, args.offset ?? 0)
      const text = full.slice(offset, offset + PAGE_CHARS)
      const next = offset + PAGE_CHARS < full.length ? offset + PAGE_CHARS : undefined
      return Promise.resolve(next === undefined ? { text } : { text, nextOffset: next })
    },
    presentCall: args => ({
      card: 'generic',
      title: `Recall seq ${args.from_seq}–${args.to_seq ?? args.from_seq}`,
      kind: 'other',
      rawInput: args,
    }),
  }))
}
