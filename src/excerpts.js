/** Assemble quotations and dialogue from original messages, never from a model's transcription. */
import { activity, factsFor, lineRange, originalRange, originals, originalText } from './history.js'
import { appendOutline, factLine, speaker, toolSummary } from './outline.js'
import { search } from './search.js'
import { withoutNotes } from './notes.js'
import { blocksText, checkpointBody, fmtCompact, safeBody, seqRange, spans } from './text.js'
import { INDEX, LABELS, PLAN, RESULT } from './prompts.js'

function quoted(label, text) {
  // Contents may themselves contain code fences. The outside fence must be longer.
  let width = 3
  for (const match of text.matchAll(/`{3,}/g)) width = Math.max(width, match[0].length + 1)
  const fence = '`'.repeat(width)
  return `${label}\n${fence}\n${safeBody(text)}\n${fence}`
}

/** Preserve the earlier summary itself, not its retrieval instructions, and not the notes: they are placed again. */
function summaryText(node) {
  const body = checkpointBody(withoutNotes(blocksText(node.message.content)))
  return LABELS.heading.test(body) ? body.replace(LABELS.heading, '').replace(LABELS.footer, '') : body
}

const QUOTE_LINES = 20

/** Which lines of which original a quote asks for. */
function linesOf(session, request, members, lang, warnings) {
  const entries = originals(session, request?.seq)
  const t = PLAN[lang]
  if (entries.length !== 1) throw new Error(t.quoteOne)
  const [{ seq, message }] = entries
  const live = session.surface.nodes.includes(seq) && !members.some(n => n.seq === seq) && t.quoteLive(seq)
  if (live && !warnings.includes(live)) warnings.push(live)
  const text = originalText(message)
  const rows = text.split('\n')
  if (request.lines === undefined && typeof request.find === 'string' && request.find.trim()) {
    const lines = [...(search([[seq, text]], request.find).lines.get(seq)?.keys() ?? [])]
    const wanted = request.find.trim().slice(0, 60)
    if (!lines.length) throw new Error(t.quoteMissing(seq, wanted))
    if (lines.length > QUOTE_LINES) throw new Error(t.quoteMany(seq, wanted, lines.length, QUOTE_LINES))
    return { seq, message, rows, lines }
  }
  const range = lineRange(request.lines, rows.length)
  if (!range || range.offset) throw new Error(t.quoteRange(seq, rows.length))
  return { seq, message, rows, lines: Array.from({ length: range.to - range.from + 1 }, (_, i) => range.from + i) }
}

/**
 * Quotes in the order they were asked for. Those of one message become one block, so that no line is there twice.
 * @returns {{ label: string, lines: number, text: string, block: string }[]} ready to be placed, and to be shown in a preview.
 */
function quotesOf(session, requests, members, lang, warnings) {
  const bySeq = new Map()
  for (const request of requests) {
    const { seq, message, rows, lines } = linesOf(session, request, members, lang, warnings)
    const known = bySeq.get(seq) ?? { message, rows, lines: new Set() }
    for (const line of lines) known.lines.add(line)
    bySeq.set(seq, known)
  }
  return [...bySeq].map(([seq, { message, rows, lines }]) => {
    const sorted = [...lines].sort((a, b) => a - b)
    const label = RESULT[lang].quote(speaker(message, lang), seq, spans(sorted, INDEX[lang].separator))
    const text = sorted.flatMap((n, i) => [...(i > 0 && sorted[i - 1] !== n - 1 ? ['…'] : []), rows[n - 1]]).join('\n')
    return { label, lines: sorted.length, text, block: quoted(label, text) }
  })
}

function dialogue(session, entries, snapshot, warnings) {
  const { lang, estimate } = snapshot
  const rows = []
  const bySeq = new Map()
  for (const { seq, message } of entries) {
    bySeq.set(seq, message)
    appendOutline(rows, seq, message)
  }
  if (!rows.some(r => r.role !== 'tool')) throw new Error(PLAN[lang].noDialogue)
  let index = 0
  return rows.map(row => {
    if (row.role === 'tool') {
      while (index < entries.length && entries[index].seq < row.seq) index++
      const start = index
      while (index < entries.length && entries[index].seq <= row.end) index++
      const facts = factLine(factsFor(session, entries.slice(start, index)), lang)
      return [`seq ${seqRange(row.seq, row.end)}`, toolSummary(row), facts].filter(Boolean).join(' · ')
    }
    const message = bySeq.get(row.seq)
    const text = blocksText(message.content)
    const cost = estimate(message)
    if (row.role === 'user' && cost >= 2000) warnings.push(PLAN[lang].longMessage(row.seq, fmtCompact(cost)))
    return quoted(`${speaker(message, lang)} · seq ${row.seq}`, text)
  }).join('\n')
}

/** Build one prospective replacement, preserving source attribution and its real size ceiling. */
export function compose(session, snapshot, members, action) {
  const { lang } = snapshot
  const entries = originalRange(session, members)
  const prior = members.filter(n => n.kind === 'checkpoint')
  const parts = []
  const quotes = []
  const warnings = []
  const kind = action.action
  if (kind === 'add') {
    if (members.length !== 1 || prior.length !== 1) throw new Error(PLAN[lang].addOne)
    parts.push(summaryText(prior[0]), RESULT[lang].supplement)
    if (/^<recent-messages>/m.test(blocksText(prior[0].message.content))) warnings.push(PLAN[lang].recentOmitted)
  }
  if (kind === 'dialogue') parts.push(dialogue(session, entries, snapshot, warnings))
  if (typeof action.text === 'string' && action.text.trim()) parts.push(action.text.trim())
  if (action.quotes !== undefined) {
    if (!Array.isArray(action.quotes) || !['summarize', 'add'].includes(kind)) throw new Error(PLAN[lang].quoteOps)
    quotes.push(...quotesOf(session, action.quotes, members, lang, warnings))
    parts.push(...quotes.map(quote => quote.block))
  }
  const originalTokens = entries.reduce((sum, item) => sum + snapshot.estimate(item.message), 0)
  const facts = factLine(factsFor(session, entries), lang)
  const time = session.eventAt(entries[0]?.seq ?? members[0].seq)?.time
  return { text: safeBody(parts.join('\n')), quotes, facts, rewritten: prior.length > 0, originalTokens, warnings, time }
}

/** Paths, issue ids, numbers and quoted identifiers are hints, never a condition on done. */
export function checkNotes(plan) {
  const { session, snapshot, marks } = plan
  const keys = new Set()
  for (const note of [plan.notes, ...(plan.checkpoints ?? []).map(p => p.notes)]) {
    if (!note) continue
    for (const match of note.matchAll(/`([^`\n]{1,160})`|(?:[\w.~@-]*\/)+[\w.@-]+|(?:#|[A-Za-z]+[-_])\d+\b|\b\d{3,}\b/g)) {
      keys.add(match[1] ?? match[0])
      if (keys.size >= 200) break
    }
  }
  if (!keys.size || !marks.length) return ''
  const removed = new Set()
  for (const mark of marks) for (let i = mark.startIdx; i <= mark.endIdx; i++) removed.add(i)
  const kept = [plan.notes, ...marks.map(m => `${m.text}\n${m.facts}`), ...snapshot.nodes.filter(n => !removed.has(n.index) && n.message).map(n => originalText(n.message))].join('\n')
  const missing = [...keys].filter(key => !kept.includes(key)).slice(0, 20)
  if (!missing.length) return PLAN[snapshot.lang].complete
  const found = new Map()
  for (const seq of activity(session).messages) {
    const message = session.deriveEventMessage(session.eventAt(seq))
    const text = originalText(message)
    for (const key of missing) if (!found.has(key) && text.includes(key)) found.set(key, seq)
    if (found.size === missing.length) break
  }
  const prefix = PLAN[snapshot.lang].missing
  return [prefix, ...missing.map(key => found.has(key) ? `${key} · seq ${found.get(key)}` : key)].join('\n')
}
