/**
 * The curation plan the model edits in the room: non-overlapping marked ranges
 * (summarize or drop), validated against the round snapshot, priced, and
 * rendered as the scratch-paper preview. Unmarked nodes are kept verbatim.
 * @module plan
 */

import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { rangeBySeq, spanOver } from './snapshot.js'
import { blocksText, fmtTokens, oneLine } from './text.js'
import { stamp } from './history.js'
import { checkNotes, compose, safeBody } from './excerpts.js'

/**
 * What every replacement message opens with. It has the user role, so it must
 * say that nobody is speaking. `<compacted-summary>` is the tag DSH's own
 * compaction uses, which keeps what is inside one when it condenses it again.
 */
const FRAME = {
  zh: self => `（这条消息是${self ? '你' : ''}在整理上下文时写的，不是用户刚说的话。这里只是概括，没写到的不等于没说过。细节以原文为准。）`,
  en: self => `(${self ? 'You wrote this message' : 'This message was written'} during curation. It is not new user input. This is only a summary; what it leaves out may still have been said. Check the originals for details.)`,
}

/**
 * The message content that takes the place of a curated range.
 * @param {string} body - the replacement body.
 * @param {'zh'|'en'} lang - language of the frame.
 * @param {boolean} [self] - the conversation's own model wrote it.
 * @returns {{ type: 'text', text: string }[]} content blocks.
 */
export function frameReplacement(body, lang, self = true, full = true) {
  const intro = full ? `${(FRAME[lang] ?? FRAME.zh)(self)}\n` : ''
  return [{ type: 'text', text: `${intro}<compacted-summary>\n${body}\n</compacted-summary>` }]
}

/** Stand-in for the archive path when the caller does not know one; real paths are about this long. */
const ARCHIVE_PLACEHOLDER = '/home/user/.dsh/data/self-curation/archive/session-0123456789abcdef/seq-12345-67890-abcdef01.md'

/** Upper bound on marks in one plan. */
const MAX_MARKS = 400

const TEXT = {
  zh: {
    heading: dropped => `【自整理·${dropped ? '省略' : '概括'}】`,
    archive: path => `原文存档：${path}`,
    noArchive: '原文仍在会话记录里。',
    large: '提醒：',
    noSegment: id => `没有分段 ${id}`,
    needRange: '需要 segment 或 from_seq',
    noNodes: (from, to) => `seq ${from}–${to} 里没有当前上下文的节点`,
    system: '系统提示不能改动',
    protected: seq => `seq ${seq} 受保护，不能改动。请分开标记它前后的内容`,
    split: (a, b, c, d) => `范围 seq ${a}–${b} 会把一次工具调用和它的结果拆开。可改用 seq ${c}–${d}。`,
    badAction: 'action 只能是 summarize、add、dialogue、drop 或 keep',
    actionObject: 'action 必须是对象',
    needText: 'summarize 需要 text（替代原文的概括）',
    notSmaller: (r, o) => `替代文字约 ${fmtTokens(r)} tokens（含固定框架和存档路径），不比原文 ${fmtTokens(o)} 小。写短一些，或者把范围扩大。`,
    returns: tokens => `这一段有约 ${fmtTokens(tokens)} 是 DSH 自动放进来的内容（技能目录、项目说明、环境信息），清掉后会马上补回来，不省空间。请另选范围。`,
    tooMany: n => `标记太多（上限 ${n}），请合并相邻范围`,
    marked: (verb, low, high, from, to, replaced) => `${verb} seq ${low}–${high}：${fmtTokens(from)} → 约 ${fmtTokens(to)}${replaced ? `（替换了 ${replaced} 个重叠的旧标记）` : ''}`,
    verb: { summarize: '概括', add: '补充', dialogue: '只留对话', drop: '省略' },
    undone: (n, low, high) => (n === 0 ? `seq ${low}–${high} 本来就是原样保留` : `撤销了 ${n} 个标记，seq ${low}–${high} 恢复原样保留`),
    needActions: 'mark 需要非空的 actions 数组',
    failed: message => `失败：${message}`,
    status: (projected, before) => `当前预计整理后约 ${fmtTokens(projected)} tokens（整理前 ${fmtTokens(before)}）。`,
    preview: status => `草稿纸：整理后的上下文（按顺序）。${status}`,
    head: tokens => `[系统提示] 原样保留 ${fmtTokens(tokens)}`,
    kept: '原样',
    part: id => `${id} 的一部分`,
    tail: '受保护·原样',
    done: (s, d, before, after) => `已完成：概括 ${s} 处、省略 ${d} 处，约 ${fmtTokens(before)} → ${fmtTokens(after)} tokens。`,
  },
  en: {
    heading: dropped => `[Curated · ${dropped ? 'omitted' : 'summary'}] `,
    archive: path => `Original archived at: ${path}`,
    noArchive: 'The original is still in the session log.',
    large: 'Note: ',
    noSegment: id => `no segment ${id}`,
    needRange: 'segment or from_seq is required',
    noNodes: (from, to) => `no current context node in seq ${from}–${to}`,
    system: 'the system prompt cannot be changed',
    protected: seq => `seq ${seq} is protected. Mark the passages on each side separately`,
    split: (a, b, c, d) => `range seq ${a}–${b} would split a tool call from its result. Use seq ${c}–${d} instead.`,
    badAction: 'action must be summarize, add, dialogue, drop or keep',
    actionObject: 'each action must be an object',
    needText: 'summarize needs text (the summary that replaces the range)',
    notSmaller: (r, o) => `the replacement is about ${fmtTokens(r)} tokens (with its fixed frame and archive path), not smaller than the original ${fmtTokens(o)}. Write less or widen the range.`,
    returns: tokens => `about ${fmtTokens(tokens)} of this range is context DSH adds by itself (the list of skills, project instructions, environment facts). It comes back as soon as it is cut, so nothing is saved. Choose another range.`,
    tooMany: n => `too many marks (limit ${n}); merge neighbouring ranges`,
    marked: (verb, low, high, from, to, replaced) => `${verb} seq ${low}–${high}: ${fmtTokens(from)} → about ${fmtTokens(to)}${replaced ? ` (replaced ${replaced} overlapping marks)` : ''}`,
    verb: { summarize: 'summarize', add: 'supplement', dialogue: 'keep dialogue', drop: 'omit' },
    undone: (n, low, high) => (n === 0 ? `seq ${low}–${high} was already kept verbatim` : `removed ${n} marks; seq ${low}–${high} is kept verbatim again`),
    needActions: 'mark needs a non-empty actions array',
    failed: message => `failed: ${message}`,
    status: (projected, before) => `Projected after curation: about ${fmtTokens(projected)} tokens (before ${fmtTokens(before)}).`,
    preview: status => `Scratch paper: the curated context, in order. ${status}`,
    head: tokens => `[system prompt] kept ${fmtTokens(tokens)}`,
    kept: 'kept',
    part: id => `part of ${id}`,
    tail: 'protected · kept',
    done: (s, d, before, after) => `Done: ${s} summarized, ${d} omitted, about ${fmtTokens(before)} → ${fmtTokens(after)} tokens.`,
  },
}

/** A curation plan over one round snapshot. */
export class CurationPlan {
  /**
   * @param {object} options - plan inputs.
   * @param {any} options.session - the Session (read only).
   * @param {import('./snapshot.js').Snapshot} options.snapshot - the round snapshot.
   * @param {{ incomingTokens?: number }} options.policy - additional context of this round.
   * @param {boolean} [options.self] - the conversation's own model curates.
   * @param {string} [options.notes] - notes that survive a scratch reset.
   * @param {import('./history.js').Checkpoint[]} [options.checkpoints] - points to check on preview.
   * @param {string | null} [options.archiveSample] - a path as long as this session's archive paths; null when nothing is archived.
   */
  constructor({ session, snapshot, policy, self = true, notes, fixedNotes, priorNotes, checkpoints = [], archiveSample = ARCHIVE_PLACEHOLDER }) {
    this.session = session
    this.snapshot = snapshot
    this.policy = policy
    this.self = self
    this.notes = notes
    this.notesTime = stamp(Date.now())
    this.fixedNotes = fixedNotes
    this.priorNotes = priorNotes
    this.carrier = priorNotes && snapshot.nodes.find(n => n.seq === priorNotes.entry.replacementSeq)
    this.notesWrites = 0
    this.checkpoints = checkpoints
    this.canRecall = session.requestHeader()?.tools?.some(t => t.name === 'recall_context' || (t.name === 'run_code' && /\brecall_context\b/.test(t.description)))
    this.framed = snapshot.nodes.filter(n => n.kind === 'checkpoint' && /^(?:（这条消息是|\((?:You wrote|This message was written))/.test(blocksText(n.message.content)))
    this.archiveSample = archiveSample
    this.text = TEXT[snapshot.lang] ?? TEXT.zh
    /** @type {Mark[]} */
    this.marks = []
    this.committed = false
    /** Grows with every change to the marks. */
    this.revision = 0
  }

  /**
   * Final replacement body of a mark.
   * @param {Mark} mark - the mark.
   * @param {string | undefined} archivePath - where its original was saved.
   * @returns {string} the replacement text.
   */
  replacementOf(mark, archivePath, local = false) {
    const t = this.text
    const head = `${t.heading(mark.action === 'drop')}seq ${mark.spanLow}–${mark.spanHigh} · ${stamp(mark.time)} · ${fmtTokens(mark.originalTokens)}`
    const lookup = this.canRecall ? (this.snapshot.lang === 'en' ? 'Original: recall_context(seq)' : '原文：recall_context(seq)') : ''
    const archive = local || !this.canRecall ? archivePath ? t.archive(archivePath) : t.noArchive : ''
    return [mark.notesBlock, [head, lookup].filter(Boolean).join(' · '), mark.text, mark.facts, archive].filter(Boolean).join('\n')
  }

  /**
   * Content of the message that replaces a mark's range.
   * @param {Mark} mark - the mark.
   * @param {string | undefined} archivePath - where its original was saved.
   * @returns {{ type: 'text', text: string }[]} content blocks.
   */
  contentOf(mark, archivePath) {
    return frameReplacement(this.replacementOf(mark, archivePath), this.snapshot.lang, this.self, mark.full)
  }

  /** A panel edit stays first; rewriting replaces only the model's contribution. */
  writeNotes(text) {
    this.notesWrites++
    const updated = this.fixedNotes && text !== this.fixedNotes ? `${this.fixedNotes}\n${text}` : text
    if (updated === this.notes) return
    if (!this.notes) this.revision++
    this.notes = updated
    this.marks = this.price(this.marks)
  }

  get notesBlock() {
    if (!this.notes) return undefined
    const title = this.snapshot.lang === 'en' ? `[Curation notes · ${this.notesTime}]` : `【整理要点 · ${this.notesTime}】`
    return `${title}\n${safeBody(this.notes)}`
  }

  /** Later rounds edit only the notes prefix of the same curation's first replacement. */
  notesUpdate() {
    if (!this.carrier || this.notes === this.priorNotes.text || !this.notes) return
    const { index, seq, message, tokens } = this.carrier
    if (this.marks.some(m => m.startIdx <= index && index <= m.endIdx)) return
    const { entry } = this.priorNotes
    const prefix = this.notesBlock
    const oldLength = entry.notesChars ? entry.notesChars + 1 : 0
    const old = message.content[0].text
    const start = old.indexOf('<compacted-summary>\n') + '<compacted-summary>\n'.length
    const content = [{ type: 'text', text: old.slice(0, start) + prefix + '\n' + old.slice(start + oldLength) }]
    const local = this.session.eventAt(entry.summarySeq).data.summary[0].text
    const summary = [{ type: 'text', text: prefix + '\n' + local.slice(oldLength) }]
    const replacementTokens = this.snapshot.estimate({ role: 'user', content })
    return { seqs: [seq], content, summary, replacementTokens, notesChars: prefix.length, delta: replacementTokens - tokens }
  }

  /** An unmarked earlier full notice must stay verbatim, even if a new mark precedes it. */
  price(marks) {
    const stays = n => !marks.some(m => m.startIdx <= n.index && n.index <= m.endIdx)
    const needsNotice = !this.framed.some(stays)
    const already = this.carrier && stays(this.carrier)
    return marks.map((mark, i) => {
      const full = i === 0 && needsNotice
      const notesBlock = i === 0 && !already ? this.notesBlock : undefined
      if (mark.full === full && mark.notesBlock === notesBlock) return mark
      const priced = { ...mark, full, notesBlock: undefined }
      const measure = () => this.snapshot.estimate({ role: 'user', content: this.contentOf(priced, this.archiveSample ?? undefined) })
      priced.replacementTokens = measure()
      if (priced.replacementTokens >= priced.limit) throw new Error(this.text.notSmaller(priced.replacementTokens, priced.limit))
      if (priced.replacementTokens >= priced.limit - priced.returningTokens) throw new Error(this.text.returns(priced.returningTokens))
      const gain = mark.rangeTokens - priced.replacementTokens
      priced.warning = mark.singleSummary && gain < Math.max(500, this.totalBefore * 0.005)
        ? this.snapshot.lang === 'en' ? `Only about ${fmtTokens(gain)} saved. The earlier summary will lose details; use keep to undo if not worthwhile.` : `只省约 ${fmtTokens(gain)}，旧概括里的细节会变少；不值得就用 keep 撤销。` : ''
      if (notesBlock) {
        priced.notesBlock = notesBlock
        priced.replacementTokens = measure()
      }
      return priced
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

  /** @returns {number} size of the context as it is, including this step's incoming messages. */
  get totalBefore() {
    return this.snapshot.totalTokens + (this.policy.incomingTokens ?? 0)
  }

  /** @returns {number} its size after every mark. */
  projectedTotal() {
    let total = this.totalBefore + (this.notesUpdate()?.delta ?? 0)
    for (const mark of this.marks) total += mark.replacementTokens + mark.returningTokens - mark.rangeTokens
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
    for (let i = startIdx; i <= endIdx; ++i) if (nodes[i].locked) throw new Error(t.protected(nodes[i].seq))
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
  mark(actions, failed) {
    const t = this.text
    if (!Array.isArray(actions) || actions.length === 0) throw new Error(t.needActions)
    const lines = []
    for (const [position, action] of actions.entries()) {
      try {
        lines.push(`${position + 1}. ${this.applyAction(action)}`)
      } catch (error) {
        failed?.(position + 1)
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
    if (!['summarize', 'add', 'dialogue', 'drop', 'keep'].includes(kind)) throw new Error(t.badAction)
    const { startIdx, endIdx } = this.resolveRange(action)
    const { snapshot } = this
    const { nodes } = snapshot
    const startSeq = Number(nodes[startIdx].seq)
    const endSeq = Number(nodes[endIdx].seq)
    const span = spanOver(nodes.slice(startIdx, endIdx + 1))
    const overlapping = this.marks.filter(mark => mark.startIdx <= endIdx && mark.endIdx >= startIdx)

    if (kind === 'keep') {
      if (overlapping.length > 0) this.revision += 1
      this.marks = this.price(this.marks.filter(mark => !overlapping.includes(mark)))
      return t.undone(overlapping.length, span.low, span.high)
    }

    this.validateRange(startIdx, endIdx)
    const members = nodes.slice(startIdx, endIdx + 1)
    const { text, facts, originalTokens, expanded, warnings, time } = compose(this.session, snapshot, members, action, this.priorNotes?.entry)
    if ((kind === 'summarize' || kind === 'add') && !action.quotes?.length && !(typeof action.text === 'string' && action.text.trim())) throw new Error(t.needText)
    const rangeTokens = this.rangeTokens(startIdx, endIdx)
    const returningTokens = nodes.slice(startIdx, endIdx + 1).reduce((total, node) => total + (node.returns ? node.tokens : 0), 0)
    const draft = { startIdx, endIdx, startSeq, endSeq, spanLow: span.low, spanHigh: span.high, action: kind, text, facts, originalTokens, time, limit: expanded ? originalTokens : rangeTokens, rangeTokens, returningTokens, replacementTokens: 0 }
    draft.singleSummary = !expanded && kind === 'summarize' && members.length === 1 && members[0].kind === 'checkpoint'
    const same = overlapping.length === 1 && overlapping[0].startIdx === startIdx && overlapping[0].endIdx === endIdx
      && overlapping[0].action === kind && overlapping[0].text === text
    const remaining = this.marks.filter(mark => !overlapping.includes(mark))
    if (remaining.length >= MAX_MARKS) throw new Error(t.tooMany(MAX_MARKS))
    this.marks = this.price([...remaining, draft].sort((a, b) => a.startIdx - b.startIdx))
    const { replacementTokens, warning } = this.marks.find(m => m.startIdx === startIdx)
    if (warning) warnings.push(warning)
    if (!same) this.revision += 1
    return t.marked(t.verb[kind], span.low, span.high, rangeTokens, replacementTokens, overlapping.length) + (warnings.length ? `\n${t.large}${warnings.join(', ')}` : '')
  }

  /** A smaller context is always acceptable, even if DSH will still compact it. */
  growth(projected = this.projectedTotal()) {
    const before = this.policy.curationBefore ?? this.totalBefore
    if (projected <= before) return
    const limit = this.policy.next?.window ?? this.policy.window
    const blocked = projected >= (this.policy.compactsAt ?? Infinity) || projected >= (limit ?? Infinity)
    const change = `${fmtTokens(before)} → ${fmtTokens(projected)}`
    const warning = this.snapshot.lang === 'en' ? `Curation will make the context larger (${change}).` : `整理后会比现在还大（${change}）。`
    return { warning, blocked }
  }

  /** @returns {string} projected total versus the original. */
  statusLine() {
    const projected = this.projectedTotal()
    return [this.text.status(projected, this.totalBefore), this.growth(projected)?.warning].filter(Boolean).join('\n')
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
    if (this.notes && (this.marks.length || this.carrier)) lines.push(`${snapshot.lang === 'en' ? 'Curation notes' : '整理要点'}：${oneLine(this.notes, 160)}`)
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
        lines.push(`[${verb}] seq ${mark.spanLow}–${mark.spanHigh} ${fmtTokens(mark.rangeTokens)} → ${fmtTokens(mark.replacementTokens)}：${quote(oneLine(mark.text, 160))}`)
        if (mark.warning) lines.push(mark.warning)
        index = mark.endIdx + 1
        continue
      }
      const segmentId = segmentOf.get(index)
      let end = index
      while (end + 1 < protectedFromIdx && !markAt.has(end + 1) && segmentOf.get(end + 1) === segmentId) end += 1
      const segment = snapshot.segmentById.get(segmentId)
      const whole = segment !== undefined && segment.startIdx === index && segment.endIdx === end
      const label = segment === undefined ? '' : whole ? ` ${segment.id} ${segment.label}` : ` ${t.part(segment.id)}`
      lines.push(`[${nodes[index].locked ? t.tail : t.kept}] seq ${nodes[index].seq}–${nodes[end].seq} ${fmtTokens(this.rangeTokens(index, end))}${label}`)
      index = end + 1
    }
    if (protectedFromIdx < nodes.length) {
      lines.push(`[${t.tail}] seq ${nodes[protectedFromIdx].seq}–${nodes[nodes.length - 1].seq} ${fmtTokens(snapshot.tailTokens)}`)
    }
    const check = checkNotes(this)
    if (check) lines.splice(1, 0, check)
    return lines.join('\n')
  }

  /**
   * Return done at the model's discretion.
   * @returns {string} confirmation.
   */
  done(reply = Symbol()) {
    const projected = this.projectedTotal()
    const growth = this.growth(projected)
    if (growth) {
      const en = this.snapshot.lang === 'en'
      if (growth.blocked) return growth.warning + (en ? ' It would immediately be compacted again or exceed the context window. Reduce it before finishing.' : '会马上又被压一次，或放不下窗口。请先减掉一些，再发 done。')
      if (this.growthAsked?.projected !== projected || this.growthAsked.reply === reply) {
        this.growthAsked = { projected, reply }
        return growth.warning + (en ? ' Send done again to confirm, or reduce it first.' : '确定要这样整理，再发一次 done；也可以先减掉一些。')
      }
    }
    this.committed = true
    const summarized = this.marks.filter(mark => mark.action !== 'drop').length
    return this.text.done(summarized, this.marks.length - summarized, this.totalBefore, projected)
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
 * @property {'summarize'|'add'|'dialogue'|'drop'} action - what replaces the range.
 * @property {string} text - the model's summary or note.
 * @property {number} rangeTokens - original price.
 * @property {number} returningTokens - the part of it that DSH puts back by itself.
 * @property {number} replacementTokens - estimated framed replacement price.
 * @property {number} originalTokens - original price before any previous curation.
 * @property {number} limit - what this replacement must be shorter than.
 * @property {string} facts - changes and the latest unambiguous check.
 * @property {number} time - start of the original passage.
 * @property {boolean} full - this passage carries the full notice.
 */
