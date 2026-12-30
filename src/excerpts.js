/** Assemble quotations from original messages, never from a model's transcription. */
import { activity, factsFor, lineRange, originalRange, originals, originalText, spokenText } from './history.js'
import { environment, factLine, speaker } from './outline.js'
import { search } from './search.js'
import { withoutNotes } from './notes.js'
import { blocksText, checkpointBody, oneLine, safeBody, spans } from './text.js'
import { INDEX, LABELS, PLAN, RECALL, RESULT } from './prompts.js'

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
/** Messages named when a text stands on more lines than that. */
const QUOTE_PLACES = 10

const rowsOf = message => originalText(message).split('\n')

/**
 * The lines with a text, in the messages where it was said or returned. What stands nowhere there is looked for in the
 * rest as well: calls, results of looking things up, and what DSH injects.
 * @param {{ seq: number, message: any }[]} entries - originals, in order.
 * @returns {{ found: Map<number, Set<number>>, absent: string[] }} line numbers by message, and the alternatives that match nothing.
 */
function matching(session, entries, query) {
  const { copies } = activity(session)
  const found = new Map()
  const look = (texts, wanted) => {
    const { lines, absent } = search(texts, wanted)
    for (const [{ seq, before }, rows] of lines) for (const n of rows.keys()) found.set(seq, (found.get(seq) ?? new Set()).add(before + n))
    return absent
  }
  const said = entries.filter(({ seq, message }) => !environment(message) && !copies.has(seq))
  const absent = look(said.flatMap(({ seq, message }) => spokenText(message).map(({ text, before }) => [{ seq, before }, text])), query)
  if (found.size && !absent.length) return { found, absent }
  return { found, absent: look(entries.map(({ seq, message }) => [{ seq, before: 0 }, originalText(message)]), found.size ? absent : query) }
}

/** Lines of one message by their numbers; the whole message without them. */
function byNumber(session, seq, lines, t) {
  const entries = originals(session, seq)
  if (entries.length !== 1) throw new Error(t.quoteOne(seq))
  const [{ message }] = entries
  const rows = rowsOf(message)
  const range = lineRange(lines, rows.length)
  if (!range || range.offset) throw new Error(t.quoteRange(seq, rows.length))
  return [{ ...entries[0], rows, lines: Array.from({ length: range.to - range.from + 1 }, (_, i) => range.from + i) }]
}

/** Lines with a text, wherever it stands in the given originals. A line that several messages share, such as an error in every run, is taken where it stands first. */
function byText(session, entries, find, seq, warnings) {
  const t = PLAN
  const text = oneLine(find, 60)
  const { found, absent } = matching(session, entries, find)
  if (!found.size) throw new Error(t.quoteMissing(text, seq))
  if (absent.length) warnings.push(RECALL.absentWords(oneLine(absent.join(INDEX.separator), 200)))
  const seen = new Set()
  const blocks = []
  for (const entry of entries.filter(entry => found.has(entry.seq))) {
    const rows = rowsOf(entry.message)
    const lines = [...found.get(entry.seq)].filter(n => !seen.has(rows[n - 1].trim()))
    for (const n of lines) seen.add(rows[n - 1].trim())
    if (lines.length) blocks.push({ ...entry, rows, lines })
  }
  const total = blocks.reduce((sum, { lines }) => sum + lines.length, 0)
  if (total > QUOTE_LINES) {
    const places = blocks.slice(0, QUOTE_PLACES).map(block => t.quotePlace(block.seq, block.lines.length)).join(INDEX.separator)
    throw new Error(t.quoteMany(text, total, QUOTE_LINES, places, blocks.length > QUOTE_PLACES ? blocks.length : 0))
  }
  return blocks
}

/** What one quote asks for, by message. */
function linesOf(session, request, range, warnings) {
  const t = PLAN
  // A model that fills in every field leaves null where it has nothing to say.
  const { seq, find, lines } = Object.fromEntries(Object.entries(typeof request === 'string' ? { find: request } : request ?? {}).filter(([, value]) => value !== null))
  if (lines !== undefined || find === undefined) {
    if (seq === undefined) throw new Error(t.quoteForm)
    return byNumber(session, seq, lines, t)
  }
  if (typeof find !== 'string' || !find.trim()) throw new Error(t.quoteForm)
  const entries = seq === undefined ? range : originals(session, seq)
  if (!entries.length) throw new Error(t.quoteOne(seq))
  return byText(session, entries, find, seq, warnings)
}

/**
 * Quotes in the order they were asked for. Those of one message become one block, so that no line is there twice.
 * @returns {{ label: string, lines: number, text: string, block: string }[]} ready to be placed, and to be shown in a preview.
 */
function quotesOf(session, requests, range, members, warnings) {
  const bySeq = new Map()
  for (const request of requests) {
    for (const { seq, message, rows, lines } of linesOf(session, request, range, warnings)) {
      const live = session.surface.nodes.includes(seq) && !members.some(n => n.seq === seq) && PLAN.quoteLive(seq)
      if (live && !warnings.includes(live)) warnings.push(live)
      const known = bySeq.get(seq) ?? { message, rows, lines: new Set() }
      for (const line of lines) known.lines.add(line)
      bySeq.set(seq, known)
    }
  }
  return [...bySeq].map(([seq, { message, rows, lines }]) => {
    const sorted = [...lines].sort((a, b) => a - b)
    const label = RESULT.quote(speaker(message), seq, spans(sorted, INDEX.separator))
    const text = sorted.flatMap((n, i) => [...(i > 0 && sorted[i - 1] !== n - 1 ? ['…'] : []), rows[n - 1]]).join('\n')
    return { label, lines: sorted.length, text, block: quoted(label, text) }
  })
}

/** Build one prospective replacement, preserving source attribution and its real size ceiling. */
export function compose(session, snapshot, members, action) {
  const entries = originalRange(session, members)
  const prior = members.filter(n => n.kind === 'checkpoint')
  const parts = []
  const asked = [action.quotes ?? []].flat()
  const warnings = []
  const kind = action.action
  if (kind === 'add') {
    if (members.length !== 1 || prior.length !== 1) throw new Error(PLAN.addOne)
    parts.push(summaryText(prior[0]), RESULT.supplement)
    if (/^<recent-messages>/m.test(blocksText(prior[0].message.content))) warnings.push(PLAN.recentOmitted)
  }
  if (typeof action.text === 'string' && action.text.trim()) parts.push(action.text.trim())
  if (asked.length && kind !== 'summarize' && kind !== 'add') throw new Error(PLAN.quoteOps)
  const quotes = quotesOf(session, asked, entries, members, warnings)
  parts.push(...quotes.map(quote => quote.block))
  const originalTokens = entries.reduce((sum, item) => sum + snapshot.estimate(item.message), 0)
  const facts = factLine(factsFor(session, entries))
  const time = session.eventAt(entries[0]?.seq ?? members[0].seq)?.time
  return { text: safeBody(parts.join('\n')), quotes, facts, rewritten: prior.length > 0, originalTokens, warnings, time }
}

/** What a note refers to. Each alternative begins where a word does, so that a long word is gone through only once. */
const REFERENCES = /`([^`\n]{1,160})`|(?<![\w.~@-])(?:(?:[\w.~@-]*\/)+[\w.@-]+|(?:[A-Za-z]:|[\w.~@-]+)(?:\\[\w.@-]+)+)|(?:#|(?<![A-Za-z])[A-Za-z]+[-_])\d+\b|\b\d{3,}\b/g
/** The arguments of a tool call are JSON, where a path of Windows has every backslash twice. */
const plain = text => text.replaceAll('\\\\', '\\')

/** Paths, issue ids, numbers and quoted identifiers are hints, never a condition on done. */
export function checkNotes(plan) {
  const { session, snapshot, marks } = plan
  const keys = new Set()
  // The notes themselves are part of the result. What can get lost is what they were to carry over.
  for (const note of [plan.newNotes && plan.priorNotes?.text, ...(plan.checkpoints ?? []).map(p => p.notes)]) {
    if (!note) continue
    for (const match of note.matchAll(REFERENCES)) {
      keys.add(match[1] ?? match[0])
      if (keys.size >= 200) break
    }
  }
  if (!keys.size || !marks.length && !plan.newNotes) return ''
  const removed = new Set()
  for (const mark of marks) for (let i = mark.startIdx; i <= mark.endIdx; i++) removed.add(i)
  // The message that carries the earlier notes loses them to the new ones.
  const left = ({ seq, message }) => (plan.newNotes && plan.carried.has(seq) ? withoutNotes(originalText(message)) : originalText(message))
  const kept = [plan.notes, ...marks.map(m => `${m.text}\n${m.facts}`), ...snapshot.nodes.filter(n => !removed.has(n.index) && n.message).map(left)].map(text => plain(text ?? '')).join('\n')
  const missing = [...keys].filter(key => !kept.includes(plain(key))).slice(0, 20)
  if (!missing.length) return PLAN.complete
  const found = new Map()
  for (const seq of activity(session).messages) {
    const message = session.deriveEventMessage(session.eventAt(seq))
    const text = plain(originalText(message))
    for (const key of missing) if (!found.has(key) && text.includes(plain(key))) found.set(key, seq)
    if (found.size === missing.length) break
  }
  const prefix = PLAN.missing
  return [prefix, ...missing.map(key => found.has(key) ? `${key} · seq ${found.get(key)}` : key)].join('\n')
}
