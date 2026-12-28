/** Assemble quotations and dialogue from original messages, never from a model's transcription. */
import { activity, factsFor, lineRange, originalRange, originals, originalText } from './history.js'
import { appendOutline, factLine, speaker, toolSummary } from './outline.js'
import { blocksText, checkpointBody, fmtTokens } from './text.js'

/** Escape only delimiters that would break the enclosing message or become room commands. */
export const safeBody = text => text.replace(/<(?=\/?(?:curate|compacted-summary|recent-messages)\b)/gi, '&lt;')

function quoted(label, text) {
  // Contents may themselves contain code fences. The outside fence must be longer.
  let width = 3
  for (const match of text.matchAll(/`{3,}/g)) width = Math.max(width, match[0].length + 1)
  const fence = '`'.repeat(width)
  return `${label}\n${fence}\n${safeBody(text)}\n${fence}`
}

/** Preserve the earlier summary itself, not its retrieval instructions. */
function summaryText(node, skipNotes) {
  const body = checkpointBody(blocksText(node.message.content)).slice(skipNotes ? skipNotes + 1 : 0)
  if (!/^(?:【自整理·|\[Curated ·)/.test(body)) return body
  return body.replace(/^(?:【自整理·概括】|\[Curated · summary\])[^\n]*\n/, '')
    .replace(/\n(?:原文存档：|Original archived at: |原文仍在会话记录里|The original is still in the session log)[^]*$/, '')
}

const QUOTE_LINES = 20

/** Numbers of the lines holding a text. The model sees the text, not the numbers. As in find, literal first, then `|` as "or". */
function linesWith(text, query) {
  const search = words => {
    const lines = new Set()
    let at = 0
    let line = 1
    for (const hit of text.matchAll(new RegExp(words.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'giu'))) {
      for (; at < hit.index; at++) if (text[at] === '\n') line++
      for (let i = hit[0].split('\n').length - 1; i >= 0; i--) lines.add(line + i)
    }
    return [...lines].sort((a, b) => a - b)
  }
  const exact = search([query.trim()])
  if (exact.length || !query.includes('|')) return exact
  const words = query.split('|').map(word => word.trim()).filter(Boolean)
  return words.length ? search(words) : []
}

/** `3-5, 9` */
const spans = (lines, comma) => lines.reduce((out, n) => {
  const last = out.at(-1)
  if (last?.[1] === n - 1) last[1] = n
  else out.push([n, n])
  return out
}, []).map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`)).join(comma)

function quoteLines(session, request, members, lang, warnings) {
  const entries = originals(session, request?.seq)
  const en = lang === 'en'
  if (entries.length !== 1) throw new Error(en ? 'Quote a single original message by seq.' : '请按 seq 引用一条原文。')
  const [{ seq, message }] = entries
  if (session.surface.nodes.includes(seq) && !members.some(n => n.seq === seq)) {
    warnings.push(en ? `seq ${seq} is still in context outside this mark; the quote may appear twice.` : `seq ${seq} 仍在上下文中，且不在这处标记里，引用可能重复。`)
  }
  const text = originalText(message)
  const rows = text.split('\n')
  if (request.lines === undefined && typeof request.find === 'string' && request.find.trim()) {
    const lines = linesWith(text, request.find)
    const wanted = `「${request.find.trim().slice(0, 60)}」`
    if (!lines.length) throw new Error(en ? `seq ${seq} does not contain ${wanted}` : `seq ${seq} 里没有${wanted}`)
    if (lines.length > QUOTE_LINES) throw new Error(en ? `${lines.length} lines of seq ${seq} contain ${wanted}; quote at most ${QUOTE_LINES}. Use a longer text or lines.` : `seq ${seq} 里有 ${lines.length} 行含${wanted}，一次最多引用 ${QUOTE_LINES} 行。请写长一些，或改用 lines。`)
    const label = en ? `Original · ${speaker(message, lang)} · seq ${seq}, ${lines.length === 1 ? 'line' : 'lines'} ${spans(lines, ', ')}` : `原文 · ${speaker(message, lang)} · seq ${seq}，第 ${spans(lines, '、')} 行`
    return quoted(label, lines.flatMap((n, i) => [...(i > 0 && lines[i - 1] !== n - 1 ? ['…'] : []), rows[n - 1]]).join('\n'))
  }
  const range = lineRange(request.lines, rows.length)
  if (!range || range.offset) throw new Error(en ? `seq ${seq} has ${rows.length} lines; quote whole lines` : `seq ${seq} 只有 ${rows.length} 行，请引用完整的行`)
  const { from, to } = range
  const span = from === to ? `${from}` : `${from}-${to}`
  const label = en ? `Original · ${speaker(message, lang)} · seq ${seq}, ${from === to ? 'line' : 'lines'} ${span}` : `原文 · ${speaker(message, lang)} · seq ${seq}，第 ${span} 行`
  return quoted(label, rows.slice(from - 1, to).join('\n'))
}

function dialogue(session, entries, snapshot, warnings) {
  const { lang, estimate } = snapshot
  const rows = []
  const bySeq = new Map()
  for (const { seq, message } of entries) {
    bySeq.set(seq, message)
    appendOutline(rows, seq, message)
  }
  if (!rows.some(r => r.role !== 'tool')) throw new Error(lang === 'en' ? 'No dialogue here; summarize instead.' : '这里没有对话，请改用概括。')
  let index = 0
  return rows.map(row => {
    if (row.role === 'tool') {
      while (index < entries.length && entries[index].seq < row.seq) index++
      const start = index
      while (index < entries.length && entries[index].seq <= row.end) index++
      const facts = factLine(factsFor(session, entries.slice(start, index)), lang)
      return [`seq ${row.seq}–${row.end}`, toolSummary(row), facts].filter(Boolean).join(' · ')
    }
    const message = bySeq.get(row.seq)
    const text = blocksText(message.content)
    const cost = estimate(message)
    if (row.role === 'user' && cost >= 2000) warnings.push(`seq ${row.seq}: ${fmtTokens(cost)} tokens${lang === 'en' ? '; consider summarizing separately' : '，可另作概括'}`)
    return quoted(`${speaker(message, lang)} · seq ${row.seq}`, text)
  }).join('\n')
}

/** Build one prospective replacement, preserving source attribution and its real size ceiling. */
export function compose(session, snapshot, members, action, carrier) {
  const { lang } = snapshot
  const entries = originalRange(session, members)
  const prior = members.filter(n => n.kind === 'checkpoint')
  const parts = []
  const warnings = []
  const kind = action.action
  if (kind === 'add') {
    if (members.length !== 1 || prior.length !== 1) throw new Error(lang === 'en' ? 'add needs one earlier summary' : 'add 只能补充一条旧概括')
    // This curation's notes are reattached separately, even when adding to their carrier.
    const skip = prior[0].seq === carrier?.replacementSeq ? carrier.notesChars : 0
    parts.push(summaryText(prior[0], skip), lang === 'en' ? 'Supplement:' : '补充：')
    if (/^<recent-messages>/m.test(blocksText(prior[0].message.content))) warnings.push(lang === 'en' ? 'The recent-messages excerpt was omitted. Originals are still available.' : '没保留附带的近期消息摘抄，仍可查原文。')
  }
  if (kind === 'dialogue') parts.push(dialogue(session, entries, snapshot, warnings))
  if (typeof action.text === 'string' && action.text.trim()) parts.push(action.text.trim())
  if (action.quotes !== undefined) {
    if (!Array.isArray(action.quotes) || !['summarize', 'add'].includes(kind)) throw new Error('quotes: summarize / add')
    for (const q of action.quotes) parts.push(quoteLines(session, q, members, lang, warnings))
  }
  const expanded = prior.length > 0 && (kind === 'add' || kind === 'dialogue' || action.quotes?.length > 0)
  const originalTokens = entries.reduce((sum, item) => sum + snapshot.estimate(item.message), 0)
  const facts = factLine(factsFor(session, entries), lang)
  const time = session.eventAt(entries[0]?.seq ?? members[0].seq)?.time
  return { text: safeBody(parts.join('\n')), facts, expanded, originalTokens, warnings, time }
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
  if (!missing.length) return ''
  const found = new Map()
  for (const seq of activity(session).messages) {
    const message = session.deriveEventMessage(session.eventAt(seq))
    const text = originalText(message)
    for (const key of missing) if (!found.has(key) && text.includes(key)) found.set(key, seq)
    if (found.size === missing.length) break
  }
  const prefix = snapshot.lang === 'en' ? 'Not in the proposed context (check if needed):' : '整理后没有以下内容，请按需核对：'
  return [prefix, ...missing.map(key => found.has(key) ? `${key} · seq ${found.get(key)}` : key)].join('\n')
}
