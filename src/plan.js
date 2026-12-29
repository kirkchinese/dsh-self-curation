/**
 * The curation plan the model edits in the room: non-overlapping marked ranges
 * (summarize or drop), validated against the round snapshot, priced, and
 * rendered as the scratch-paper preview. Unmarked nodes are kept verbatim.
 * @module plan
 */

import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { rangeBySeq, spanOver } from './snapshot.js'
import { blocksText, fmtCompact, oneLine, seqRange } from './text.js'
import { stamp } from './history.js'
import { checkNotes, compose } from './excerpts.js'
import { notesBlock, withNotes } from './notes.js'
import { INDEX, LABELS, PLAN, RESULT, ROOM } from './prompts.js'

/**
 * The message content that takes the place of a curated range.
 * @param {string} body - the replacement body.
 * @param {boolean} [self] - the conversation's own model wrote it.
 * @param {boolean} [full] - this replacement carries the explanatory frame.
 * @param {boolean} [recall] - recall_context is available in the conversation.
 * @returns {{ type: 'text', text: string }[]} content blocks.
 */
export function frameReplacement(body, self = true, full = true, recall = false) {
  const intro = full ? `${RESULT.frame(self, recall)}\n` : ''
  return [{ type: 'text', text: `${intro}<compacted-summary>\n${body}\n</compacted-summary>` }]
}

/** Stand-in for the archive path when the caller does not know one; real paths are about this long. */
const ARCHIVE_PLACEHOLDER = '/home/user/.dsh/data/self-curation/archive/session-0123456789abcdef/seq-12345-67890-abcdef01.md'

/** Upper bound on marks in one plan. */
const MAX_MARKS = 400

/** A curation plan over one round snapshot. */
export class CurationPlan {
  /**
   * @param {object} options - plan inputs.
   * @param {any} options.session - the Session (read only).
   * @param {import('./snapshot.js').Snapshot} options.snapshot - the round snapshot.
   * @param {{ incomingTokens?: number }} options.policy - additional context of this round.
   * @param {boolean} [options.self] - the conversation's own model curates.
   * @param {string} [options.notes] - notes of this curation, written with the request or in an earlier round.
   * @param {number} [options.writtenAt] - when the notes were written, if that was before the curation.
   * @param {any} [options.priorNotes] - the notes in the context, from `earlierNotes` or an earlier round.
   * @param {import('./history.js').Checkpoint[]} [options.checkpoints] - points to check on preview.
   * @param {string | null} [options.archiveSample] - a path as long as this session's archive paths; null when nothing is archived.
   */
  constructor({ session, snapshot, policy, self = true, notes, fixedNotes, writtenAt, priorNotes, checkpoints = [], archiveSample = ARCHIVE_PLACEHOLDER }) {
    this.session = session
    this.snapshot = snapshot
    this.policy = policy
    this.self = self
    this.notes = notes ?? (priorNotes?.earlier ? priorNotes.text : undefined)
    /** Whether they are still those of the last curation. */
    this.notesKept = notes === undefined && this.notes !== undefined
    this.notesTime = this.notesKept ? priorNotes.time : stamp(writtenAt ?? Date.now())
    /** Set while the notes are those that came with the request: the conversation has gone on since. */
    this.writtenAt = writtenAt
    this.fixedNotes = fixedNotes
    this.priorNotes = priorNotes
    const nodeOf = entry => snapshot.nodes.find(n => n.seq === entry.replacementSeq)
    this.carrier = priorNotes && nodeOf(priorNotes.entry)
    /** Notes of curations before the last one, still in the context. */
    this.outdated = (priorNotes?.outdated ?? []).map(entry => ({ entry, node: nodeOf(entry) })).filter(({ entry, node }) => entry.notesChars && node)
    /** How much of a summary is notes, which go their own way when it is marked. */
    this.carried = new Map([priorNotes?.entry, ...this.outdated.map(({ entry }) => entry)].filter(entry => entry?.notesChars).map(entry => [entry.replacementSeq, entry]))
    this.notesWrites = 0
    this.checkpoints = checkpoints
    this.canRecall = session.requestHeader()?.tools?.some(t => t.name === 'recall_context' || (t.name === 'run_code' && /\brecall_context\b/.test(t.description)))
    this.framed = snapshot.nodes.filter(n => n.kind === 'checkpoint' && LABELS.frame.test(blocksText(n.message.content)))
    this.archiveSample = archiveSample
    this.text = PLAN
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
    const t = RESULT
    const head = t.heading(mark.action === 'drop', mark.spanLow, mark.spanHigh, stamp(mark.time), fmtCompact(mark.originalTokens))
    const archive = local || !this.canRecall ? archivePath ? t.archive(archivePath) : t.noArchive : ''
    return [mark.notesBlock, head, mark.text, mark.facts, archive].filter(Boolean).join('\n')
  }

  /**
   * Content of the message that replaces a mark's range.
   * @param {Mark} mark - the mark.
   * @param {string | undefined} archivePath - where its original was saved.
   * @returns {{ type: 'text', text: string }[]} content blocks.
   */
  contentOf(mark, archivePath) {
    return frameReplacement(this.replacementOf(mark, archivePath), this.self, mark.full, this.canRecall)
  }

  /** The notes, unless they are still those of the last curation. */
  get newNotes() { return this.notesKept ? undefined : this.notes }

  /** What the model wrote itself, after what a person edited. */
  get ownNotes() {
    const { fixedNotes, notes = '' } = this
    return fixedNotes && notes.startsWith(fixedNotes) ? notes.slice(fixedNotes.length + 1) : notes
  }

  /** A panel edit stays first; rewriting replaces only the model's contribution. */
  writeNotes(text) {
    this.notesWrites++
    const updated = this.fixedNotes && text !== this.fixedNotes ? `${this.fixedNotes}\n${text}` : text
    if (updated === this.notes) return
    if (!this.notes || this.notesKept) this.revision++
    this.notes = updated
    this.notesKept = false
    this.writtenAt = undefined
    this.notesTime = stamp(Date.now())
    this.marks = this.price(this.marks)
  }

  get notesBlock() {
    return this.notes ? notesBlock(RESULT.notes(this.notesTime), this.notes) : undefined
  }

  /** Whether a message stays as it is, outside every mark. */
  stays(node, marks = this.marks) { return !marks.some(m => m.startIdx <= node.index && node.index <= m.endIdx) }

  /** An earlier replacement with other notes, or with none. */
  withNotes({ seq, message, tokens }, entry, block) {
    const { content, local } = withNotes(message.content, this.session.eventAt(entry.summarySeq).data.summary[0].text, block)
    // Only the notes differ. What a request said about the rest still holds.
    const delta = this.snapshot.estimate({ role: 'user', content }) - this.snapshot.estimate({ role: 'user', content: message.content })
    return { entry, seqs: [seq], content, summary: [{ type: 'text', text: local }], replacementTokens: tokens + delta, notesChars: block?.length, delta }
  }

  /** Changes to messages outside the marks: the present notes in their place, outdated ones out of theirs. */
  notesUpdates() {
    const { carrier, notes, priorNotes } = this
    const updates = []
    if (carrier && notes && notes !== priorNotes.text && this.stays(carrier)) updates.push(this.withNotes(carrier, priorNotes.entry, this.notesBlock))
    if (updates.length || this.marks.length) {
      for (const { node, entry } of this.outdated) if (this.stays(node)) updates.push(this.withNotes(node, entry))
    }
    return updates
  }

  /** An unmarked earlier full notice must stay verbatim, even if a new mark precedes it. */
  price(marks) {
    const needsNotice = !this.framed.some(node => this.stays(node, marks))
    const already = this.carrier && this.stays(this.carrier, marks)
    return marks.map((mark, i) => {
      const full = i === 0 && needsNotice
      const notesBlock = i === 0 && !already ? this.notesBlock : undefined
      if (mark.full === full && mark.notesBlock === notesBlock) return mark
      const priced = { ...mark, full, notesBlock }
      const measure = parts => this.snapshot.estimate({ role: 'user', content: this.contentOf({ ...mark, ...parts }, this.archiveSample ?? undefined) })
      // What the mark itself comes to. The notice and the notes stand in front of the first one, whichever that is.
      priced.ownTokens = measure({ full: false, notesBlock: undefined })
      if (priced.ownTokens >= priced.limit) throw Object.assign(new Error(this.text.notSmaller(fmtCompact(priced.ownTokens), fmtCompact(priced.limit))), { mark })
      if (priced.ownTokens >= priced.limit - priced.returningTokens) throw new Error(this.text.returns(fmtCompact(priced.returningTokens)))
      const gain = mark.ownRange - priced.ownTokens
      priced.warning = mark.singleSummary && gain >= 0 && gain < Math.max(500, this.totalBefore * 0.005)
        ? this.text.small(fmtCompact(gain)) : ''
      priced.replacementTokens = full || notesBlock ? measure({ full, notesBlock }) : priced.ownTokens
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

  /** @returns {number} the part of it that no mark can change: the tools, the system prompt, protected messages and the incoming ones. */
  get fixedTokens() {
    const { nodes, firstIdx } = this.snapshot
    return this.totalBefore - nodes.slice(firstIdx).reduce((sum, node) => sum + (node.locked ? 0 : node.tokens), 0)
  }

  /** @returns {number} its size after every mark. */
  projectedTotal() {
    let total = this.notesUpdates().reduce((sum, { delta }) => sum + delta, this.totalBefore)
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
   * @param {(position: number) => void} [failed] - told which of them failed.
   * @param {string} [prefix] - in front of their numbers: the number of the command they belong to.
   * @returns {string} a per-action report plus the new projected total.
   */
  mark(actions, failed, prefix = '') {
    const t = this.text
    if (!Array.isArray(actions) || actions.length === 0) throw new Error(t.needActions)
    const lines = []
    for (const [position, action] of actions.entries()) {
      try {
        lines.push(`${prefix}${position + 1} ${this.applyAction(action)}`)
      } catch (error) {
        failed?.(position + 1)
        lines.push(`${prefix}${position + 1} ${ROOM.failed(error instanceof Error ? error.message : String(error))}`)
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
    if (!['summarize', 'drop', 'add', 'keep'].includes(kind)) throw new Error(t.badAction)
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
      return overlapping.length ? t.undone(overlapping.map(mark => seqRange(mark.spanLow, mark.spanHigh))) : t.unmarked(span.low, span.high)
    }

    this.validateRange(startIdx, endIdx)
    const members = nodes.slice(startIdx, endIdx + 1)
    const { text, facts, quotes, originalTokens, rewritten, warnings, time } = compose(this.session, snapshot, members, action)
    // Notes in the range are neither summarized nor gone: they are placed again.
    const notesTokens = members.filter(({ seq }) => this.carried.has(seq)).reduce((sum, node) => sum - this.withNotes(node, this.carried.get(node.seq)).delta, 0)
    if ((kind === 'summarize' || kind === 'add') && !quotes.length && !(typeof action.text === 'string' && action.text.trim())) throw new Error(t.needText(kind))
    const rangeTokens = this.rangeTokens(startIdx, endIdx)
    const ownRange = rangeTokens - notesTokens
    const returningTokens = nodes.slice(startIdx, endIdx + 1).reduce((total, node) => total + (node.returns ? node.tokens : 0), 0)
    const draft = { startIdx, endIdx, startSeq, endSeq, spanLow: span.low, spanHigh: span.high, action: kind, text, written: action.text?.trim() ?? '', facts, quotes, originalTokens, time, limit: rewritten ? Math.max(originalTokens, ownRange) : ownRange, rangeTokens, ownRange, returningTokens, replacementTokens: 0 }
    draft.singleSummary = kind === 'summarize' && !quotes.length && members.length === 1 && rewritten
    const same = overlapping.length === 1 && overlapping[0].startIdx === startIdx && overlapping[0].endIdx === endIdx
      && overlapping[0].action === kind && overlapping[0].text === text
    const remaining = this.marks.filter(mark => !overlapping.includes(mark))
    if (remaining.length >= MAX_MARKS) throw new Error(t.tooMany(MAX_MARKS))
    try {
      this.marks = this.price([...remaining, draft].sort((a, b) => a.startIdx - b.startIdx))
    } catch (error) {
      // It would save nothing, so the range stays as it is. That is no reason for done to wait.
      if (error.mark === draft) return t.unchanged(span.low, span.high, error.message)
      throw error
    }
    const { ownTokens, warning } = this.marks.find(m => m.startIdx === startIdx)
    if (warning) warnings.push(warning)
    if (!same) this.revision += 1
    return t.marked(t.verbs[kind], span.low, span.high, fmtCompact(ownRange), fmtCompact(ownTokens), quotes.reduce((n, quote) => n + quote.lines, 0), overlapping.length) + (warnings.length ? `\n${t.attention}${warnings.join(' ')}` : '')
  }

  /** A smaller context is always acceptable, even if DSH will still compact it. */
  growth(projected = this.projectedTotal()) {
    const before = this.policy.curationBefore ?? this.totalBefore
    if (projected <= before) return
    const limit = this.policy.next?.window ?? this.policy.window
    const blocked = projected >= (this.policy.compactsAt ?? Infinity) || projected >= (limit ?? Infinity)
    const change = `${fmtCompact(before)} → ${fmtCompact(projected)}`
    const warning = this.text.larger(change)
    return { warning, blocked }
  }

  /** Whether the notes have a place in the context: a message that carries them, or a mark that can. */
  get notesPlaced() { return !!this.notes && (this.marks.length > 0 || !!this.carrier) }

  get notesTokens() { return this.notesPlaced ? this.snapshot.estimate({ role: 'user', content: [{ type: 'text', text: this.notesBlock }] }) : 0 }

  /** @returns {string} projected total versus the original. */
  statusLine() {
    const projected = this.projectedTotal()
    const notes = this.notesTokens
    return [this.text.size(fmtCompact(projected), fmtCompact(this.totalBefore), notes && fmtCompact(notes)), this.growth(projected)?.warning].filter(Boolean).join('\n')
  }

  /**
   * The scratch paper: the would-be context, in order, one line per run.
   * @returns {string} the preview.
   */
  preview() {
    const t = this.text
    const { snapshot } = this
    const { nodes, segments, firstIdx, protectedFromIdx } = snapshot
    const { quote, colon } = INDEX
    const lines = [this.statusLine(), checkNotes(this), t.preview].filter(Boolean)
    if (this.notesPlaced) lines.push(`[${t.notes}] ${fmtCompact(this.notesTokens)}${colon}${quote(oneLine(this.notes, 160))}`)
    if (firstIdx > 0) lines.push(`[${t.systemPrompt}] ${t.kept} ${fmtCompact(snapshot.headTokens)}`)
    const segmentOf = new Map()
    for (const segment of segments) {
      for (let index = segment.startIdx; index <= segment.endIdx; index += 1) segmentOf.set(index, segment.id)
    }
    const markAt = new Map(this.marks.map(mark => [mark.startIdx, mark]))
    let index = firstIdx
    while (index < protectedFromIdx) {
      const mark = markAt.get(index)
      if (mark !== undefined) {
        const verb = t.verbs[mark.action]
        lines.push(`[${verb}] seq ${seqRange(mark.spanLow, mark.spanHigh)} ${fmtCompact(mark.ownRange)} → ${fmtCompact(mark.ownTokens)}${colon}${quote(oneLine(mark.written || mark.text, 160))}`)
        for (const { label: from, text } of mark.quotes) lines.push(`  ${from} ${oneLine(text, 400)}`)
        if (mark.warning) lines.push(mark.warning)
        index = mark.endIdx + 1
        continue
      }
      // What stays is one line up to the next mark or protected message.
      const { locked } = nodes[index]
      let end = index
      while (end + 1 < protectedFromIdx && !markAt.has(end + 1) && nodes[end + 1].locked === locked) end += 1
      const [first, last] = [index, end].map(at => snapshot.segmentById.get(segmentOf.get(at)))
      const name = (segment, whole) => segment && (whole ? segment.id : t.part(segment.id))
      const label = first === last
        ? name(first, first?.startIdx === index && first?.endIdx === end)
        : [name(first, first?.startIdx === index), name(last, last?.endIdx === end)].filter(Boolean).join('–')
      lines.push([`[${locked ? t.locked : t.kept}] seq ${seqRange(nodes[index].seq, nodes[end].seq)} ${fmtCompact(this.rangeTokens(index, end))}`, label].filter(Boolean).join(' '))
      index = end + 1
    }
    if (protectedFromIdx < nodes.length) {
      lines.push(`[${t.locked}] seq ${seqRange(nodes[protectedFromIdx].seq, nodes.at(-1).seq)} ${fmtCompact(snapshot.tailTokens)}`)
    }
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
      if (growth.blocked) return `${growth.warning} ${this.text.blocked}`
      if (this.growthAsked?.projected !== projected || this.growthAsked.reply === reply) {
        this.growthAsked = { projected, reply }
        return `${growth.warning} ${this.text.confirm}`
      }
    }
    this.committed = true
    const summarized = this.marks.filter(mark => mark.action !== 'drop').length
    return this.text.done(summarized, this.marks.length - summarized, fmtCompact(this.totalBefore), fmtCompact(projected))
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
 * @property {'summarize'|'add'|'drop'} action - what replaces the range.
 * @property {string} text - what replaces the range: the model's text with its quotes.
 * @property {string} written - the model's text alone.
 * @property {{ label: string, lines: number, text: string }[]} quotes - the originals it quotes.
 * @property {number} rangeTokens - original price.
 * @property {number} ownRange - the same without notes in the range.
 * @property {number} returningTokens - the part of it that DSH puts back by itself.
 * @property {number} replacementTokens - estimated framed replacement price, with the notes if it carries them.
 * @property {number} ownTokens - the same without the notes and the notice.
 * @property {number} originalTokens - original price before any previous curation.
 * @property {number} limit - what this replacement must be shorter than.
 * @property {string} facts - changes and the latest unambiguous check.
 * @property {number} time - start of the original passage.
 * @property {boolean} full - this passage carries the full notice.
 */
