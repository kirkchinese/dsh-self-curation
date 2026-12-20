/**
 * The curation plan the model edits in the room: non-overlapping marked ranges
 * (summarize or drop), validated against the round snapshot, priced, and
 * rendered as the scratch-paper preview. Unmarked nodes are kept verbatim.
 * @module plan
 */

import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { originalSpan, rangeBySeq } from './snapshot.js'
import { fmtTokens, oneLine } from './text.js'

/** Prefix every curated replacement starts with. */
export const CURATED_MARK = '【自整理·'

/**
 * The framing the basic backend wraps around every replacement. Used only to
 * estimate the replacement price the shrink check will see.
 */
const FRAME_ESTIMATE = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.\n\n<compacted-summary>\n</compacted-summary>'

/** Stand-in for the archive path while pricing; real paths are about this long. */
export const ARCHIVE_PLACEHOLDER = '/home/user/.dsh/self-curation/archive/session-0123456789abcdef/seq-12345-67890-abcdef01.md'

/** Upper bound on marks in one plan. */
const MAX_MARKS = 400

const TEXT = {
  zh: {
    summary: (low, high, tokens) => `${CURATED_MARK}概括】seq ${low}–${high}（原文约 ${fmtTokens(tokens)} tokens）`,
    drop: (low, high, tokens, note) => `${CURATED_MARK}省略】seq ${low}–${high}（原文约 ${fmtTokens(tokens)} tokens）：${note || '与当前焦点无关'}。`,
    archive: (path, action) => (action === 'summarize'
      ? `原文存档：${path}\n这里只是概括。需要其中的细节（原话、数字、代码、路径、标识符）时，以存档原文为准：先用 read 或 grep 查看，再回答。`
      : `原文存档：${path}\n需要这部分内容时，先用 read 或 grep 查看存档原文。`),
    noArchive: (low, high) => `原文仍在会话记录里（seq ${low}–${high}），可在“自整理”面板查看。`,
    noSegment: id => `没有分段 ${id}`,
    needRange: '需要 segment 或 from_seq',
    noNodes: (from, to) => `seq ${from}–${to} 里没有当前上下文的节点`,
    system: '系统提示不能改动',
    protected: seq => `最近的部分（seq ${seq} 及以后）受保护，不能改动`,
    split: (a, b, c, d) => `范围 seq ${a}–${b} 会把一次工具调用和它的结果拆开。可改用 seq ${c}–${d}。`,
    badAction: 'action 只能是 summarize、drop 或 keep',
    actionObject: 'action 必须是对象',
    needText: 'summarize 需要 text（替代原文的概括）',
    notSmaller: (r, o) => `替代文字约 ${fmtTokens(r)} tokens（含固定框架和存档路径），不比原文 ${fmtTokens(o)} 小。写短一些，或者把范围扩大。`,
    tooMany: n => `标记太多（上限 ${n}），请合并相邻范围`,
    marked: (verb, low, high, from, to, replaced) => `${verb} seq ${low}–${high}：${fmtTokens(from)} → 约 ${fmtTokens(to)}${replaced ? `（替换了 ${replaced} 个重叠的旧标记）` : ''}`,
    verb: { summarize: '概括', drop: '省略' },
    undone: (n, low, high) => (n === 0 ? `seq ${low}–${high} 本来就是原样保留` : `撤销了 ${n} 个标记，seq ${low}–${high} 恢复原样保留`),
    needActions: 'mark 需要非空的 actions 数组',
    failed: message => `失败：${message}`,
    status: (projected, target, before) => {
      const gap = projected - target
      return `当前预计整理后约 ${fmtTokens(projected)} tokens（目标 ≤ ${fmtTokens(target)}；整理前 ${fmtTokens(before)}）——${gap > 0 ? `还需减少约 ${fmtTokens(gap)}` : '已达到目标，可以返回完成'}。`
    },
    preview: status => `草稿纸：整理后的上下文（按顺序）。${status}`,
    head: tokens => `[系统提示] 原样保留 ${fmtTokens(tokens)}`,
    kept: '原样',
    part: id => `${id} 的一部分`,
    tail: '受保护·原样',
    notDone: (projected, target) => `整理后约 ${fmtTokens(projected)}，仍高于目标 ${fmtTokens(target)}，还需减少约 ${fmtTokens(projected - target)}，暂时不能返回完成。`,
    done: (s, d, before, after) => `已完成：概括 ${s} 处、省略 ${d} 处，约 ${fmtTokens(before)} → ${fmtTokens(after)} tokens。`,
  },
  en: {
    summary: (low, high, tokens) => `${CURATED_MARK}summary】seq ${low}–${high} (about ${fmtTokens(tokens)} tokens originally)`,
    drop: (low, high, tokens, note) => `${CURATED_MARK}omitted】seq ${low}–${high} (about ${fmtTokens(tokens)} tokens): ${note || 'unrelated to the current focus'}.`,
    archive: (path, action) => (action === 'summarize'
      ? `Original archived at: ${path}\nThis is only a summary. When you need its details (exact words, numbers, code, paths, identifiers), the archive is authoritative: read or grep it before answering.`
      : `Original archived at: ${path}\nWhen you need this part, read or grep the archived original first.`),
    noArchive: (low, high) => `The original is still in the session log (seq ${low}–${high}) and can be viewed in the Self-curation panel.`,
    noSegment: id => `no segment ${id}`,
    needRange: 'segment or from_seq is required',
    noNodes: (from, to) => `no current context node in seq ${from}–${to}`,
    system: 'the system prompt cannot be changed',
    protected: seq => `the most recent part (seq ${seq} onwards) is protected`,
    split: (a, b, c, d) => `range seq ${a}–${b} would split a tool call from its result. Use seq ${c}–${d} instead.`,
    badAction: 'action must be summarize, drop or keep',
    actionObject: 'each action must be an object',
    needText: 'summarize needs text (the summary that replaces the range)',
    notSmaller: (r, o) => `the replacement is about ${fmtTokens(r)} tokens (with its fixed frame and archive path), not smaller than the original ${fmtTokens(o)}. Write less or widen the range.`,
    tooMany: n => `too many marks (limit ${n}); merge neighbouring ranges`,
    marked: (verb, low, high, from, to, replaced) => `${verb} seq ${low}–${high}: ${fmtTokens(from)} → about ${fmtTokens(to)}${replaced ? ` (replaced ${replaced} overlapping marks)` : ''}`,
    verb: { summarize: 'summarize', drop: 'omit' },
    undone: (n, low, high) => (n === 0 ? `seq ${low}–${high} was already kept verbatim` : `removed ${n} marks; seq ${low}–${high} is kept verbatim again`),
    needActions: 'mark needs a non-empty actions array',
    failed: message => `failed: ${message}`,
    status: (projected, target, before) => {
      const gap = projected - target
      return `Projected after curation: about ${fmtTokens(projected)} tokens (target ≤ ${fmtTokens(target)}; before ${fmtTokens(before)}) — ${gap > 0 ? `about ${fmtTokens(gap)} more to go` : 'target reached; you may return done'}.`
    },
    preview: status => `Scratch paper: the curated context, in order. ${status}`,
    head: tokens => `[system prompt] kept ${fmtTokens(tokens)}`,
    kept: 'kept',
    part: id => `part of ${id}`,
    tail: 'protected · kept',
    notDone: (projected, target) => `About ${fmtTokens(projected)} after curation, still above the target ${fmtTokens(target)}; about ${fmtTokens(projected - target)} more is needed before you can return done.`,
    done: (s, d, before, after) => `Done: ${s} summarized, ${d} omitted, about ${fmtTokens(before)} → ${fmtTokens(after)} tokens.`,
  },
}

/** A curation plan over one round snapshot. */
export class CurationPlan {
  /**
   * @param {{ session: any, snapshot: import('./snapshot.js').Snapshot, meter: any, policy: { target: number, incomingTokens?: number } }} options - plan inputs.
   */
  constructor({ session, snapshot, meter, policy }) {
    this.session = session
    this.snapshot = snapshot
    this.meter = meter
    this.policy = policy
    this.text = TEXT[snapshot.lang] ?? TEXT.zh
    /** @type {Mark[]} */
    this.marks = []
    this.committed = false
  }

  /**
   * Final replacement body of a mark.
   * @param {Mark} mark - the mark.
   * @param {string | undefined} archivePath - where its original was saved.
   * @returns {string} the replacement text.
   */
  replacementOf(mark, archivePath) {
    const t = this.text
    const head = mark.action === 'summarize'
      ? `${t.summary(mark.spanLow, mark.spanHigh, mark.rangeTokens)}\n${mark.text}`
      : t.drop(mark.spanLow, mark.spanHigh, mark.rangeTokens, mark.text)
    const tail = archivePath === undefined ? t.noArchive(mark.spanLow, mark.spanHigh) : t.archive(archivePath, mark.action)
    return `${head}\n${tail}`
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

  /** @returns {number} projected request pressure after every mark, including this step's incoming messages. */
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
    const t = this.text
    if (typeof action.segment === 'string' && action.segment.trim().length > 0) {
      const first = snapshot.segmentById.get(action.segment.trim().toUpperCase())
      if (first === undefined) throw new Error(t.noSegment(action.segment))
      const lastId = typeof action.to_segment === 'string' && action.to_segment.trim().length > 0
        ? action.to_segment.trim().toUpperCase()
        : first.id
      const last = snapshot.segmentById.get(lastId)
      if (last === undefined) throw new Error(t.noSegment(action.to_segment))
      return { startIdx: Math.min(first.startIdx, last.startIdx), endIdx: Math.max(first.endIdx, last.endIdx) }
    }
    if (!Number.isInteger(action.from_seq)) throw new Error(t.needRange)
    const toSeq = Number.isInteger(action.to_seq) ? action.to_seq : action.from_seq
    const range = rangeBySeq(snapshot, action.from_seq, toSeq)
    if (range === null) throw new Error(t.noNodes(action.from_seq, toSeq))
    return range
  }

  /**
   * Check bounds and tool-pairing balance of a range; explain how to fix it.
   * @param {number} startIdx - first node index.
   * @param {number} endIdx - last node index.
   */
  validateRange(startIdx, endIdx) {
    const { snapshot, session } = this
    const t = this.text
    const { nodes, firstIdx, protectedFromIdx } = snapshot
    if (startIdx < firstIdx) throw new Error(t.system)
    if (endIdx >= protectedFromIdx) throw new Error(t.protected(nodes[protectedFromIdx]?.seq))
    const startOk = toolPairingBalancedBefore(session, nodes[startIdx].seq)
    const endOk = toolPairingBalancedAfter(session, nodes[endIdx].seq)
    if (startOk && endOk) return
    let suggestStart = startIdx
    while (suggestStart > firstIdx && !toolPairingBalancedBefore(session, nodes[suggestStart].seq)) suggestStart -= 1
    let suggestEnd = endIdx
    while (suggestEnd < protectedFromIdx - 1 && !toolPairingBalancedAfter(session, nodes[suggestEnd].seq)) suggestEnd += 1
    throw new Error(t.split(nodes[startIdx].seq, nodes[endIdx].seq, nodes[suggestStart].seq, nodes[suggestEnd].seq))
  }

  /**
   * Apply mark actions in order; each succeeds or fails on its own.
   * @param {any[]} actions - the model's actions.
   * @returns {string} a per-action report plus the new projected total.
   */
  mark(actions) {
    const t = this.text
    if (!Array.isArray(actions) || actions.length === 0) throw new Error(t.needActions)
    const lines = []
    for (const [position, action] of actions.entries()) {
      try {
        lines.push(`${position + 1}. ${this.applyAction(action)}`)
      } catch (error) {
        lines.push(`${position + 1}. ${t.failed(error instanceof Error ? error.message : String(error))}`)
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
    const t = this.text
    if (action === null || typeof action !== 'object') throw new Error(t.actionObject)
    const kind = action.action
    if (kind !== 'summarize' && kind !== 'drop' && kind !== 'keep') throw new Error(t.badAction)
    const { startIdx, endIdx } = this.resolveRange(action)
    const { nodes } = this.snapshot
    const startSeq = Number(nodes[startIdx].seq)
    const endSeq = Number(nodes[endIdx].seq)
    const span = originalSpan(this.session, nodes.slice(startIdx, endIdx + 1))
    const overlapping = this.marks.filter(mark => mark.startIdx <= endIdx && mark.endIdx >= startIdx)

    if (kind === 'keep') {
      this.marks = this.marks.filter(mark => !overlapping.includes(mark))
      return t.undone(overlapping.length, span.low, span.high)
    }

    this.validateRange(startIdx, endIdx)
    const text = typeof action.text === 'string' ? action.text.trim() : ''
    if (kind === 'summarize' && text.length === 0) throw new Error(t.needText)
    const rangeTokens = this.rangeTokens(startIdx, endIdx)
    const draft = { startIdx, endIdx, startSeq, endSeq, spanLow: span.low, spanHigh: span.high, action: kind, text, rangeTokens, replacementTokens: 0 }
    const replacementTokens = this.estimate(this.replacementOf(draft, ARCHIVE_PLACEHOLDER))
    if (replacementTokens >= rangeTokens) throw new Error(t.notSmaller(replacementTokens, rangeTokens))
    const remaining = this.marks.filter(mark => !overlapping.includes(mark))
    if (remaining.length >= MAX_MARKS) throw new Error(t.tooMany(MAX_MARKS))
    this.marks = [...remaining, { ...draft, replacementTokens }].sort((a, b) => a.startIdx - b.startIdx)
    return t.marked(t.verb[kind], span.low, span.high, rangeTokens, replacementTokens, overlapping.length)
  }

  /** @returns {string} projected total versus target. */
  statusLine() {
    return this.text.status(this.projectedTotal(), this.policy.target, this.snapshot.totalTokens)
  }

  /**
   * The scratch paper: the would-be context, in order, one line per run.
   * @returns {string} the preview.
   */
  preview() {
    const t = this.text
    const { snapshot } = this
    const { nodes, segments, firstIdx, protectedFromIdx } = snapshot
    const quote = text => (snapshot.lang === 'en' ? `"${text}"` : `「${text}」`)
    const lines = [t.preview(this.statusLine())]
    if (firstIdx > 0) lines.push(t.head(snapshot.headTokens))
    const segmentOf = new Map()
    for (const segment of segments) {
      for (let index = segment.startIdx; index <= segment.endIdx; index += 1) segmentOf.set(index, segment.id)
    }
    const markAt = new Map(this.marks.map(mark => [mark.startIdx, mark]))
    let index = firstIdx
    while (index < protectedFromIdx) {
      const mark = markAt.get(index)
      if (mark !== undefined) {
        const verb = t.verb[mark.action]
        const body = mark.action === 'summarize' ? mark.text : mark.text
        lines.push(`[${verb}] seq ${mark.spanLow}–${mark.spanHigh} ${fmtTokens(mark.rangeTokens)} → ${fmtTokens(mark.replacementTokens)}：${quote(oneLine(body, 160))}`)
        index = mark.endIdx + 1
        continue
      }
      const segmentId = segmentOf.get(index)
      let end = index
      while (end + 1 < protectedFromIdx && !markAt.has(end + 1) && segmentOf.get(end + 1) === segmentId) end += 1
      const segment = snapshot.segmentById.get(segmentId)
      const whole = segment !== undefined && segment.startIdx === index && segment.endIdx === end
      const label = segment === undefined ? '' : whole ? ` ${segment.id} ${segment.label}` : ` ${t.part(segment.id)}`
      lines.push(`[${t.kept}] seq ${nodes[index].seq}–${nodes[end].seq} ${fmtTokens(this.rangeTokens(index, end))}${label}`)
      index = end + 1
    }
    if (protectedFromIdx < nodes.length) {
      lines.push(`[${t.tail}] seq ${nodes[protectedFromIdx].seq}–${nodes[nodes.length - 1].seq} ${fmtTokens(snapshot.tailTokens)}`)
    }
    return lines.join('\n')
  }

  /**
   * Return done when the projected total fits the target.
   * @returns {string} confirmation.
   */
  done() {
    const projected = this.projectedTotal()
    if (projected > this.policy.target) throw new Error(this.text.notDone(projected, this.policy.target))
    this.committed = true
    const summarized = this.marks.filter(mark => mark.action === 'summarize').length
    return this.text.done(summarized, this.marks.length - summarized, this.snapshot.totalTokens, projected)
  }
}

/**
 * @typedef {object} Mark
 * @property {number} startIdx - first node index.
 * @property {number} endIdx - last node index.
 * @property {number} startSeq - first shadowed surface seq.
 * @property {number} endSeq - last shadowed surface seq.
 * @property {number} spanLow - first original log seq the range stands for.
 * @property {number} spanHigh - last original log seq the range stands for.
 * @property {'summarize'|'drop'} action - what replaces the range.
 * @property {string} text - the model's summary or note.
 * @property {number} rangeTokens - original price.
 * @property {number} replacementTokens - estimated framed replacement price.
 */
