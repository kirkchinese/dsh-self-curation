/**
 * The curation plan the model edits during a session: non-overlapping marked
 * ranges (summarize or drop), validated against the snapshot, priced, and
 * rendered as the scratch-paper preview. Unmarked nodes are kept verbatim.
 * @module plan
 */

import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { originalSpan, rangeBySeq } from './snapshot.js'
import { fmtTokens, oneLine } from './text.js'

/**
 * The framing compaction-basic wraps around every replacement. Used only to
 * estimate the replacement price the shrink check will see.
 */
const FRAME_ESTIMATE = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.\n\n<compacted-summary>\n</compacted-summary>'

/** Prefix every curated replacement starts with; also marks a curated session. */
export const CURATED_MARK = '【自整理·'

/** Upper bound on marks in one plan. */
const MAX_MARKS = 400

/**
 * Replacement text for a summarized range.
 * @param {number} startSeq - first shadowed seq.
 * @param {number} endSeq - last shadowed seq.
 * @param {number} tokens - original price of the range.
 * @param {string} text - the model's summary.
 * @returns {string} the replacement body.
 */
export function summaryReplacement(startSeq, endSeq, tokens, text) {
  return `【自整理·概括】seq ${startSeq}–${endSeq}（原文约 ${fmtTokens(tokens)} tokens，可用 context_recall 取回）\n${text}`
}

/**
 * Replacement text for an omitted range.
 * @param {number} startSeq - first shadowed seq.
 * @param {number} endSeq - last shadowed seq.
 * @param {number} tokens - original price of the range.
 * @param {string} note - why it was omitted.
 * @returns {string} the replacement body.
 */
export function dropReplacement(startSeq, endSeq, tokens, note) {
  const reason = note.length > 0 ? note : '与当前焦点无关'
  return `【自整理·省略】seq ${startSeq}–${endSeq}（原文约 ${fmtTokens(tokens)} tokens）：${reason}。原文可用 context_recall 取回。`
}

/** A curation plan over one snapshot. */
export class CurationPlan {
  /**
   * @param {{ session: any, snapshot: import('./snapshot.js').Snapshot, meter: any, policy: { threshold: number, target: number } }} options - plan inputs.
   */
  constructor({ session, snapshot, meter, policy }) {
    this.session = session
    this.snapshot = snapshot
    this.meter = meter
    this.policy = policy
    /** @type {Mark[]} */
    this.marks = []
    this.committed = false
  }

  /**
   * Estimated price of a framed replacement, consistent with the shrink check.
   * @param {string} body - replacement body text.
   * @returns {number} estimated tokens.
   */
  estimate(body) {
    return this.meter.estimateMessage({
      id: 'self-curation-estimate',
      role: 'user',
      content: [{ type: 'text', text: `${FRAME_ESTIMATE}\n${body}` }],
      source: { kind: 'user' },
    })
  }

  /**
   * Price of a node index range.
   * @param {number} startIdx - first node index.
   * @param {number} endIdx - last node index.
   * @returns {number} summed node tokens.
   */
  rangeTokens(startIdx, endIdx) {
    let total = 0
    for (let index = startIdx; index <= endIdx; index += 1) total += this.snapshot.nodes[index].tokens
    return total
  }

  /** @returns {number} the projected request pressure after applying every mark, including this step's incoming messages. */
  projectedTotal() {
    let total = this.snapshot.totalTokens + (this.policy.incomingTokens ?? 0)
    for (const mark of this.marks) total += mark.replacementTokens - mark.rangeTokens
    return total
  }

  /**
   * Resolve the node index range an action addresses.
   * @param {any} action - one mark action from the model.
   * @returns {{ startIdx: number, endIdx: number }} inclusive indices.
   */
  resolveRange(action) {
    const { snapshot } = this
    if (typeof action.segment === 'string' && action.segment.trim().length > 0) {
      const first = snapshot.segmentById.get(action.segment.trim().toUpperCase())
      if (first === undefined) throw new Error(`没有分段 ${action.segment}`)
      const lastId = typeof action.to_segment === 'string' && action.to_segment.trim().length > 0
        ? action.to_segment.trim().toUpperCase()
        : first.id
      const last = snapshot.segmentById.get(lastId)
      if (last === undefined) throw new Error(`没有分段 ${action.to_segment}`)
      return { startIdx: Math.min(first.startIdx, last.startIdx), endIdx: Math.max(first.endIdx, last.endIdx) }
    }
    if (!Number.isInteger(action.from_seq)) throw new Error('需要 segment 或 from_seq')
    const toSeq = Number.isInteger(action.to_seq) ? action.to_seq : action.from_seq
    const range = rangeBySeq(snapshot, action.from_seq, toSeq)
    if (range === null) throw new Error(`seq ${action.from_seq}–${toSeq} 里没有当前上下文的节点`)
    return range
  }

  /**
   * Check bounds and tool-pairing balance of a range; explain how to fix it.
   * @param {number} startIdx - first node index.
   * @param {number} endIdx - last node index.
   */
  validateRange(startIdx, endIdx) {
    const { snapshot, session } = this
    const { nodes, firstIdx, protectedFromIdx } = snapshot
    if (startIdx < firstIdx) throw new Error('系统提示不能改动')
    if (endIdx >= protectedFromIdx) {
      throw new Error(`最近的部分（seq ${nodes[protectedFromIdx]?.seq} 及以后）受保护，不能改动`)
    }
    const startOk = toolPairingBalancedBefore(session, nodes[startIdx].seq)
    const endOk = toolPairingBalancedAfter(session, nodes[endIdx].seq)
    if (startOk && endOk) return
    let suggestStart = startIdx
    while (suggestStart > firstIdx && !toolPairingBalancedBefore(session, nodes[suggestStart].seq)) suggestStart -= 1
    let suggestEnd = endIdx
    while (suggestEnd < protectedFromIdx - 1 && !toolPairingBalancedAfter(session, nodes[suggestEnd].seq)) suggestEnd += 1
    throw new Error(
      `范围 seq ${nodes[startIdx].seq}–${nodes[endIdx].seq} 会把一次工具调用和它的结果拆开。`
      + `可改用 seq ${nodes[suggestStart].seq}–${nodes[suggestEnd].seq}。`,
    )
  }

  /**
   * Apply mark actions in order; each succeeds or fails on its own.
   * @param {any[]} actions - the model's actions.
   * @returns {string} a per-action report plus the new projected total.
   */
  mark(actions) {
    if (!Array.isArray(actions) || actions.length === 0) throw new Error('mark 需要非空的 actions 数组')
    const lines = []
    for (const [position, action] of actions.entries()) {
      try {
        lines.push(`${position + 1}. ${this.applyAction(action)}`)
      } catch (error) {
        lines.push(`${position + 1}. 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    lines.push(this.statusLine())
    return lines.join('\n')
  }

  /**
   * Apply one action.
   * @param {any} action - { action, segment?, to_segment?, from_seq?, to_seq?, text? }.
   * @returns {string} what happened.
   */
  applyAction(action) {
    if (action === null || typeof action !== 'object') throw new Error('action 必须是对象')
    const kind = action.action
    if (kind !== 'summarize' && kind !== 'drop' && kind !== 'keep') throw new Error('action 只能是 summarize、drop 或 keep')
    const { startIdx, endIdx } = this.resolveRange(action)
    const { nodes } = this.snapshot
    const startSeq = Number(nodes[startIdx].seq)
    const endSeq = Number(nodes[endIdx].seq)
    const span = originalSpan(nodes.slice(startIdx, endIdx + 1))
    const overlapping = this.marks.filter(mark => mark.startIdx <= endIdx && mark.endIdx >= startIdx)

    if (kind === 'keep') {
      this.marks = this.marks.filter(mark => !overlapping.includes(mark))
      return overlapping.length === 0
        ? `seq ${startSeq}–${endSeq} 本来就是原样保留`
        : `撤销了 ${overlapping.length} 个标记，seq ${startSeq}–${endSeq} 恢复原样保留`
    }

    this.validateRange(startIdx, endIdx)
    const text = typeof action.text === 'string' ? action.text.trim() : ''
    if (kind === 'summarize' && text.length === 0) throw new Error('summarize 需要 text（替代原文的概括）')
    const rangeTokens = this.rangeTokens(startIdx, endIdx)
    const replacement = kind === 'summarize'
      ? summaryReplacement(span.low, span.high, rangeTokens, text)
      : dropReplacement(span.low, span.high, rangeTokens, text)
    const replacementTokens = this.estimate(replacement)
    if (replacementTokens >= rangeTokens) {
      throw new Error(
        `替代文字约 ${fmtTokens(replacementTokens)} tokens（含固定框架约 90），不比原文 ${fmtTokens(rangeTokens)} 小。`
        + '写短一些，或者把范围扩大。',
      )
    }
    const remaining = this.marks.filter(mark => !overlapping.includes(mark))
    if (remaining.length >= MAX_MARKS) throw new Error(`标记太多（上限 ${MAX_MARKS}），请合并相邻范围`)
    this.marks = [...remaining, { startIdx, endIdx, startSeq, endSeq, spanLow: span.low, spanHigh: span.high, action: kind, text, replacement, rangeTokens, replacementTokens }]
      .sort((a, b) => a.startIdx - b.startIdx)
    const verb = kind === 'summarize' ? '概括' : '省略'
    const replaced = overlapping.length > 0 ? `（替换了 ${overlapping.length} 个重叠的旧标记）` : ''
    return `${verb} seq ${span.low}–${span.high}：${fmtTokens(rangeTokens)} → 约 ${fmtTokens(replacementTokens)}${replaced}`
  }

  /** @returns {string} projected total versus target. */
  statusLine() {
    const projected = this.projectedTotal()
    const gap = projected - this.policy.target
    const verdict = gap > 0 ? `还需减少约 ${fmtTokens(gap)}` : '已达到目标，可以提交'
    return `当前预计整理后约 ${fmtTokens(projected)} tokens（目标 ≤ ${fmtTokens(this.policy.target)}；整理前 ${fmtTokens(this.snapshot.totalTokens)}）——${verdict}。`
  }

  /**
   * The scratch paper: the would-be context, in order, one line per run.
   * @returns {string} the preview.
   */
  preview() {
    const { snapshot } = this
    const { nodes, segments, firstIdx, protectedFromIdx } = snapshot
    const lines = [`草稿纸：整理后的上下文（按顺序）。${this.statusLine()}`]
    if (firstIdx > 0) lines.push(`[系统提示] 原样保留 ${fmtTokens(snapshot.headTokens)}`)
    const segmentOf = new Map()
    for (const segment of segments) {
      for (let index = segment.startIdx; index <= segment.endIdx; index += 1) segmentOf.set(index, segment.id)
    }
    const markAt = new Map(this.marks.map(mark => [mark.startIdx, mark]))
    let index = firstIdx
    while (index < protectedFromIdx) {
      const mark = markAt.get(index)
      if (mark !== undefined) {
        const verb = mark.action === 'summarize' ? '概括' : '省略'
        const body = mark.action === 'summarize' ? mark.text : (mark.text || '与当前焦点无关')
        lines.push(`[${verb}] seq ${mark.spanLow}–${mark.spanHigh} ${fmtTokens(mark.rangeTokens)} → ${fmtTokens(mark.replacementTokens)}：「${oneLine(body, 160)}」`)
        index = mark.endIdx + 1
        continue
      }
      const segmentId = segmentOf.get(index)
      let end = index
      while (end + 1 < protectedFromIdx && !markAt.has(end + 1) && segmentOf.get(end + 1) === segmentId) end += 1
      const segment = snapshot.segmentById.get(segmentId)
      const whole = segment !== undefined && segment.startIdx === index && segment.endIdx === end
      const label = segment === undefined ? '' : whole ? ` ${segment.id} ${segment.label}` : ` ${segment.id} 的一部分`
      lines.push(`[原样] seq ${nodes[index].seq}–${nodes[end].seq} ${fmtTokens(this.rangeTokens(index, end))}${label}`)
      index = end + 1
    }
    if (protectedFromIdx < nodes.length) {
      lines.push(`[受保护·原样] seq ${nodes[protectedFromIdx].seq}–${nodes[nodes.length - 1].seq} ${fmtTokens(snapshot.tailTokens)}`)
    }
    return lines.join('\n')
  }

  /**
   * Finish the session when the projected total fits the target.
   * @returns {string} confirmation.
   */
  commit() {
    const projected = this.projectedTotal()
    if (projected > this.policy.target) {
      throw new Error(`整理后约 ${fmtTokens(projected)}，仍高于目标 ${fmtTokens(this.policy.target)}，还需减少约 ${fmtTokens(projected - this.policy.target)}。`)
    }
    this.committed = true
    const summarized = this.marks.filter(mark => mark.action === 'summarize').length
    const dropped = this.marks.length - summarized
    return `已提交：概括 ${summarized} 处、省略 ${dropped} 处，约 ${fmtTokens(this.snapshot.totalTokens)} → ${fmtTokens(projected)} tokens。整理结束。`
  }
}

/**
 * @typedef {object} Mark
 * @property {number} startIdx - first node index.
 * @property {number} endIdx - last node index.
 * @property {number} startSeq - first shadowed seq.
 * @property {number} endSeq - last shadowed seq.
 * @property {'summarize'|'drop'} action - what replaces the range.
 * @property {string} text - the model's summary or note.
 * @property {string} replacement - the replacement body.
 * @property {number} rangeTokens - original price.
 * @property {number} replacementTokens - estimated framed replacement price.
 */
