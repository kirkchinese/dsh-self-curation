/** Read-only projections of the session log. Checkpoints are positions, not copies. @module history */
import { randomUUID } from 'node:crypto'
import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { originalMessages, ROLE } from './archive.js'
import { nodeText } from './snapshot.js'
import { blocksText, oneLine } from './text.js'
import { appendOutline, argumentsOf, checkOf, checkResult, environment, factLine, shortPaths, speaker, toolSummary } from './outline.js'

/** @typedef {{summary: string, seq: number}} Check */
/** @typedef {{files: string[], check?: Check}} Fact */
/** @typedef {{number: number, seq: number, time: number, kind: 'curation'|'compaction'|'model'|'user', commandId: string, title?: string, opening?: string, notes?: string, first: number, end: number, files: string[], fileCount: number, check?: Check, bytes: number, total: number, outline: import('./outline.js').OutlineRow[]}} Checkpoint */
/** @typedef {{checkpoint?: number, find?: string, seq?: number, lines?: string}} RecallInput */
/**
 * @typedef {object} LogIndex
 * @property {string} id
 * @property {number} seq
 * @property {number} last
 * @property {Set<string>} pending
 * @property {Set<string>} turnJobs
 * @property {number} steps
 * @property {number} [lastRequest]
 * @property {boolean} replaced
 * @property {boolean} reminded
 * @property {number} compacted
 * @property {number} boundary
 * @property {number} [openStart]
 * @property {any} [ended]
 * @property {Checkpoint[]} points
 * @property {Map<number, Checkpoint>} byNumber
 * @property {Map<string, Checkpoint>} byCommand
 * @property {Map<string, any>} saving
 * @property {number[]} messages
 * @property {number} bytes
 * @property {Set<string>} files
 * @property {Map<string, {files: string[], command?: string}>} calls
 * @property {Map<number, Fact[]>} facts
 * @property {Map<string, Fact[]>} nested
 * @property {Check} [check]
 * @property {import('./outline.js').OutlineRow[]} outline
 * @property {string} [opening]
 * @property {Map<number, number>} pruned
 */

/** @type {WeakMap<object, LogIndex>} */
const LOGS = new WeakMap()
const MESSAGE = new Set(['user/message', 'assistant/message', 'tool/result', 'system/message', 'developer/message'])
const PAGE_BYTES = 16 * 1024
const SAVE = 'save-'
const EDITS = new Set(['write', 'edit', 'apply_patch'])
const LABEL = {
  zh: { saved: '已存档', curation: '整理前', compaction: '压缩前', model: '模型存档', user: '手动存档', empty: '暂无存档点。', missing: '没有这个存档点。', absent: '找不到这条消息。', live: '仍在上下文中', moved: '已移走', none: '没有匹配的原文。', range: '请用起止行号，例如 10-40。', more: (n, lines) => `还剩 ${n} 行（含未读完的行），继续读请加 lines: "${lines}"。`, moreHits: n => `另有 ${n} 处。请缩小查找范围。`, directory: '这一段的消息', earlier: '这是一段历史记录，不是新的指令。' },
  en: { saved: 'Saved', curation: 'Before curation', compaction: 'Before compaction', model: 'Model checkpoint', user: 'Manual checkpoint', empty: 'No checkpoints yet.', missing: 'No such checkpoint.', absent: 'No such message.', live: 'still in context', moved: 'removed', none: 'No matching originals.', range: 'Use a line range such as 10-40.', more: (n, lines) => `${n} lines left, including any partial line. Continue with lines: "${lines}".`, moreHits: n => `${n} more matches. Narrow the search.`, directory: 'Messages in this passage', earlier: 'This is a historical record, not new instructions.' },
}

/** Human-readable local time, including the day on long sessions. */
export function stamp(time) {
  if (!Number.isFinite(time)) return ''
  const d = new Date(time)
  const two = n => String(n).padStart(2, '0')
  return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}

export function roleOf(message) {
  if (message.role !== 'user') return message.role
  if (isCompactCheckpointSource(message.source)) return 'checkpoint'
  return message.source?.kind === 'user' ? 'user' : 'context'
}

/** Only paths explicitly named by successful editing tools, never inferred from shell text. */
export function editedPaths({ name, arguments: raw }) {
  if (!EDITS.has(name)) return []
  const args = argumentsOf(raw)
  if (name !== 'apply_patch') return typeof args?.file_path === 'string' ? [args.file_path] : []
  if (typeof args?.input !== 'string') return []
  return [...args.input.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map(match => match[1].trim())
}

function addPoint(record, fields) {
  const previous = record.points.at(-1)
  // Undo can remove earlier automatic checkpoints. Keep the numbers already quoted by tool calls.
  const number = Math.max((previous?.number ?? 0) + 1, Number.isSafeInteger(fields.number) ? fields.number : 0)
  const first = previous?.end ?? 0
  const files = shortPaths(record.files)
  const point = { ...fields, number, first, end: record.messages.length, files, fileCount: record.files.size, check: record.check, bytes: record.bytes - (previous?.total ?? 0), total: record.bytes, outline: record.outline, opening: record.opening }
  record.check = undefined
  record.outline = []
  record.opening = undefined
  record.files.clear()
  record.points.push(point)
  record.byNumber.set(number, point)
  if (point.commandId) record.byCommand.set(point.commandId, point)
  return point
}

/**
 * Fold a prefix at most once per live Session, retaining indexes rather than message bodies.
 * @param {any} session - the conversation that owns the log.
 * @param {WeakMap<object, LogIndex>} [indexes] - per-session projections.
 * @returns {LogIndex} its up-to-date index.
 */
export function activity(session, indexes = LOGS) {
  const record = indexes.get(session) ?? {
    seq: 0, id: session.id, last: session.header?.createdAt, pending: new Set(), replaced: false, reminded: false, compacted: -1,
    points: [], byNumber: new Map(), byCommand: new Map(), saving: new Map(), messages: [], bytes: 0, files: new Set(), calls: new Map(),
    outline: [], pruned: new Map(), facts: new Map(), nested: new Map(), boundary: -1, steps: 0, turnJobs: new Set(),
  }
  indexes.set(session, record)
  for (; record.seq < session.seq; record.seq++) {
    const seq = record.seq
    const event = session.eventAt(seq)
    if (!event) continue
    const { type, data, time } = event
    if (type === 'tool/call') record.calls.set(data.callId, { files: editedPaths(data), command: checkOf(data) })
    if (type === 'tool/result') {
      // Normal results can refer to a call. Only a result replacing another result is a pruned copy.
      if (event.surfaceOp?.op === 'replace' || event.surfaceOp === 'replace') {
        const source = event.sourceEventSeqs?.find(n => n < seq && session.eventAt(n)?.type === 'tool/result')
        if (source !== undefined) {
          record.pruned.set(seq, record.pruned.get(source) ?? source)
          continue
        }
      }
      const key = data.message.toolCallId
      const call = record.calls.get(key)
      const files = data.message.isError ? [] : call?.files ?? []
      const check = checkResult(call?.command, data.message, seq)
      const nested = record.nested.get(key) ?? []
      if (files.length || check || nested.length) {
        const changes = [...nested, { files, check }]
        record.facts.set(seq, changes)
        for (const fact of changes) {
          for (const path of fact.files) record.files.add(path)
          if (fact.check) record.check = fact.check
        }
      }
      record.nested.delete(key)
      record.calls.delete(key)
    }
    if (type === 'tool/ptc-dispatch') {
      const files = data.isError ? [] : editedPaths(data)
      const check = checkResult(checkOf(data), data, seq)
      if (data.rootCallId) {
        const list = record.nested.get(data.rootCallId) ?? []
        list.push({ files, check })
        record.nested.set(data.rootCallId, list)
      }
      for (const path of files) record.files.add(path)
      if (check) record.check = check
    }
    if (MESSAGE.has(type)) {
      const message = session.deriveEventMessage?.(event)
      if (message && roleOf(message) !== 'checkpoint') {
        record.messages.push(seq)
        record.bytes += Buffer.byteLength(nodeText({ message }))
        appendOutline(record.outline, seq, message)
        if (roleOf(message) === 'user') record.opening = oneLine(blocksText(message.content), 40)
      }
    }
    if (type === 'assistant/message' || type === 'assistant/attempt') {
      record.last = Math.max(record.last, time)
      record.replaced = false
    } else if (type === 'command/run' && data.source?.kind === 'self-curation' && data.name === 'curate') {
      if (data.commandId.startsWith(SAVE)) record.saving.set(data.commandId, event)
      if (data.commandId.startsWith('curate-')) addPoint(record, { seq, time, kind: 'curation', commandId: data.commandId })
    } else if (type === 'command/done') {
      const saved = record.saving.get(data.commandId)
      if (saved) {
        record.saving.delete(data.commandId)
        if (data.kind !== 'success') continue
        try {
          const { number, title, notes, kind, at, curationId } = JSON.parse(saved.data.args.trim().replace(/^save\s+/, ''))
          if (typeof title === 'string' && typeof notes === 'string' && ['user', 'model'].includes(kind) && at === saved.seq) {
            const auto = record.byCommand.get(curationId)
            if (auto?.kind === 'curation') Object.assign(auto, { title, notes })
            else addPoint(record, { seq: saved.seq, time: saved.time, number, title, notes, kind, commandId: data.commandId })
          }
        } catch { /* A damaged command cannot obscure later history. */ }
      } else if (data.commandId.startsWith('curate-') && data.kind === 'success') {
        record.reminded = false
        record.boundary = seq
        record.steps = 0
      }
    } else if (type === 'compaction/end' && !data.error) {
      record.replaced = data.turn === null
      record.reminded = false
      record.compacted = seq
      if (!data.sourceCommandId?.startsWith('restore-')) { record.boundary = seq; record.steps = 0 }
      if (!data.sourceCommandId?.startsWith('restore-') && record.byCommand.get(data.sourceCommandId)?.kind !== 'curation') {
        addPoint(record, { seq, time, kind: 'compaction', commandId: data.compactionId })
      }
    } else if (type === 'user/message' && data.source?.kind === 'self-curation') record.reminded = true
    else if (type === 'turn/start') { record.openStart = seq; record.turnJobs.clear() }
    else if (type === 'step/start') { record.steps++; record.lastRequest = time }
    else if (type === 'turn/end') { record.ended = data; record.openStart = undefined }
    else if (type === 'job/registered') {
      record.pending.add(data.jobId)
      if (record.openStart !== undefined) record.turnJobs.add(data.jobId)
    }
    else if (type === 'job/settled') {
      record.pending.delete(data.jobId)
      record.turnJobs.delete(data.jobId)
      record.last = Math.max(record.last, data.finishedAt)
    }
  }
  return record
}

/**
 * Write the same command pair the switch uses, with structured arguments invisible to the model.
 * @param {any} session - the calling agent's session.
 * @param {{kind?: 'user'|'model', title?: string, notes?: string, lang?: 'zh'|'en', curationId?: string}} [input] - who saved what.
 * @returns {Checkpoint} the new position.
 */
export function saveCheckpoint(session, { kind = 'user', title = '', notes = '', lang = 'zh', curationId } = {}) {
  const record = activity(session)
  const number = record.byCommand.get(curationId)?.number ?? (record.points.at(-1)?.number ?? 0) + 1
  const commandId = `${SAVE}${randomUUID()}`
  const label = oneLine(title || notes || LABEL[lang][kind], 80)
  const args = ` save ${JSON.stringify({ number, title: label, notes, kind, curationId, at: Number(session.seq) })}`
  session.append('command/run', { commandId, name: 'curate', args, source: { kind: 'self-curation' } })
  session.append('command/done', { commandId, kind: 'success', text: `${LABEL[lang].saved} #${number} · ${label}` })
  return activity(session).byNumber.get(number)
}

/** Read the earliest messages even when a range has been compacted repeatedly. */
export function originals(session, seq) {
  if (!Number.isSafeInteger(seq) || seq < 0 || seq >= session.seq || !MESSAGE.has(session.eventAt(seq)?.type)) return []
  return originalRange(session, [{ seq }])
}

/** Recall follows pruned results, unlike restoring a passage as it looked at the time of curation. */
export function originalRange(session, nodes) {
  const { pruned } = activity(session)
  const out = new Map()
  for (const entry of originalMessages(session, nodes)) {
    const seq = pruned.get(entry.seq)
    if (seq === undefined) out.set(entry.seq, entry)
    else out.set(seq, { seq, message: session.deriveEventMessage(session.eventAt(seq)) })
  }
  return [...out.values()]
}

/** Facts always follow the original messages, including a pruned or re-summarized result. */
export function factsFor(session, entries) {
  const { facts } = activity(session)
  const paths = new Set()
  let check
  for (const { seq } of entries) {
    for (const fact of facts.get(seq) ?? []) {
      for (const path of fact.files) paths.add(path)
      if (fact.check) check = fact.check
    }
  }
  return { files: shortPaths(paths), fileCount: paths.size, check }
}

/** A recent model checkpoint may have been edited while queued; never re-inject its superseded wording. */
export function recentPoints(session) {
  const { points, boundary } = activity(session)
  return points.filter(p => p.seq > boundary && p.kind !== 'curation')
}

/** One-based inclusive range. A continuation can also address part of an unusually long line. */
export function lineRange(lines, length) {
  const m = /^(\d+)(?::(\d+))?(?:-(\d*))?$/.exec(String(lines ?? '1-').trim())
  if (!m) return
  const from = Number(m[1])
  const to = m[3] === undefined ? from : Math.min(length, Number(m[3] || length))
  const offset = Number(m[2] || 0)
  if (from < 1 || from > length || from > to || !Number.isSafeInteger(offset)) return
  return { from, to, offset }
}

/** @param {{length: number, at: (index: number) => string}} rows - indexed lazily for long checkpoint directories. */
export function page(header, rows, lines, lang, numbered = false, limit = PAGE_BYTES, failed) {
  const t = LABEL[lang]
  const range = lineRange(lines, rows.length)
  if (!range) {
    failed?.()
    return lang === 'zh' ? `只有 ${rows.length} 行。${t.range}` : `Only ${rows.length} lines. ${t.range}`
  }
  let out = header
  let left = Math.min(limit, PAGE_BYTES) - Buffer.byteLength(header) - 200
  for (let i = range.from; i <= range.to; ++i) {
    const offset = i === range.from ? range.offset : 0
    const prefix = numbered ? `\n${i} | ` : '\n'
    const original = rows.at(i - 1)
    if (offset > original.length || (offset > 0 && /[\uDC00-\uDFFF]/.test(original[offset]))) { failed?.(); return t.range }
    const row = original.slice(offset)
    const bytes = Buffer.byteLength(prefix) + Buffer.byteLength(row)
    if (bytes <= left) { out += prefix + row; left -= bytes; continue }
    let end = offset
    if (i === range.from) {
      out += prefix
      left -= Buffer.byteLength(prefix)
      for (const char of row) {
        left -= Buffer.byteLength(char)
        if (left < 0) break
        end += char.length
      }
      out += row.slice(0, end - offset)
    }
    return `${out}\n${t.more(range.to - i + 1, `${i}${end ? `:${end}` : ''}-${range.to}`)}`
  }
  return out
}

/** Select only the visible textual part of a message, not reasoning, media or replay metadata. */
export const originalText = message => nodeText({ message: { content: message.content.filter(b => b.type === 'text' || b.type === 'tool-call') } })

/** List original hits. Literal search is never interpreted as a model-supplied regular expression. */
export function findText(session, query, lang, includeLive = false, scope = {}, alternatives = false) {
  const t = LABEL[lang]
  if (typeof query !== 'string' || !query.trim()) return t.none
  const live = new Set(session.surface.nodes)
  if (query.length > 4096) return lang === 'zh' ? '查找文字过长，请选取较短的一段。' : 'Search text is too long. Choose a shorter excerpt.'
  const words = alternatives ? query.split('|').map(x => x.trim()).filter(Boolean) : [query]
  if (!words.length) return t.none
  const pattern = new RegExp(words.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'giu')
  const hits = []
  let remaining = PAGE_BYTES - Buffer.byteLength(t.earlier) - 150
  let count = 0
  const record = activity(session)
  const point = record.byNumber.get(scope.checkpoint)
  if (scope.checkpoint !== undefined && !point) return t.missing
  const selected = scope.seq === undefined ? undefined : originals(session, scope.seq).map(entry => entry.seq)
  if (selected && !selected.length) return t.absent
  let seqs = selected ?? (point ? record.messages.slice(point.first, point.end) : record.messages)
  if (selected && point) seqs = selected.filter(seq => seq >= record.messages[point.first] && seq <= record.messages[point.end - 1])
  if (!selected && !point) seqs = new Set([...seqs, ...live].filter(seq => !record.pruned.has(seq)))
  let inContext = 0
  for (const seq of seqs) {
    const event = session.eventAt(seq)
    const message = session.deriveEventMessage(event)
    if (!message || environment(message)) continue
    const text = originalText(message)
    let at = 0
    let line = 1
    for (const hit of text.matchAll(pattern)) {
      if (!includeLive && live.has(seq)) { inContext++; continue }
      if (++count > 20) continue
      for (; at < hit.index; at++) if (text[at] === '\n') line++
      const context = text.slice(Math.max(0, hit.index - 96), hit.index + Math.min(hit[0].length, 80) + 96)
      const item = `seq ${seq}:${line} ${speaker(message, lang)} ${stamp(event.time)} · ${live.has(seq) ? t.live : t.moved} · ${oneLine(context, 220)}`
      remaining -= Buffer.byteLength(item) + 1
      if (remaining >= 0) hits.push(item)
    }
  }
  if (!hits.length) {
    if (!alternatives && query.includes('|')) return findText(session, query, lang, includeLive, scope, true)
    if (includeLive) return t.none
    return lang === 'zh'
      ? `被移走的原文里没有这段文字（按字面查）。${inContext ? `当前上下文中有 ${inContext} 处。` : ''}`
      : `No literal match in removed originals.${inContext ? ` ${inContext} matches in the current context.` : ''}`
  }
  if (count > hits.length) hits.unshift(t.moreHits(count - hits.length))
  return page(t.earlier, hits, undefined, lang)
}

/** A point's directory lists only its interval. Hidden commands and intermediate summaries never count as originals. */
export function pointEntry(session, row, lang = 'zh') {
  const { seq, end, role } = row
  const event = session.eventAt(seq)
  const message = session.deriveEventMessage(event)
  const preview = role === 'tool' ? toolSummary(row) : oneLine(blocksText(message.content), 100)
  const label = role === 'tool' ? (lang === 'en' ? 'tools' : '工具') : speaker(message, lang)
  return { seq, end, time: event.time, role, label, preview }
}

export const sizeLabel = bytes => bytes >= 1024 ** 2 ? `${+(bytes / 1024 ** 2).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`

/** Only small display fields travel on each overview update. Load notes and original text on demand. */
export function pointList(session, offset = 0) {
  if (!session) return { points: [], more: false }
  const { points } = activity(session)
  const end = Math.max(0, points.length - offset)
  return {
    points: points.slice(Math.max(0, end - 30), end).reverse().map(p => ({
      number: p.number, time: p.time, commandId: p.commandId, kind: p.kind, title: p.title, opening: p.opening,
      bytes: p.bytes, count: p.end - p.first, facts: { zh: factLine(p, 'zh'), en: factLine(p, 'en') },
    })),
    more: end > 30,
  }
}

/** Read the original interval of a point, or the messages behind a single replacement. */
export function originalPage(session, { number, seq, lang, start, offset }) {
  const record = activity(session)
  const point = record.byNumber.get(number)
  if (!point && seq === undefined) throw new Error(LABEL[lang].missing)
  const entries = point ? undefined : originals(session, seq)
  const count = point ? point.end - point.first : entries.length
  const messages = []
  let left = PAGE_BYTES
  while (start < count && messages.length < 80 && left > 4) {
    const id = point ? record.messages[point.first + start] : entries[start].seq
    const event = session.eventAt(id)
    const message = entries?.[start].message ?? session.deriveEventMessage(event)
    if (environment(message)) { start++; offset = 0; continue }
    const body = originalText(message)
    let end = offset
    for (const char of body.slice(offset)) {
      const bytes = Buffer.byteLength(char)
      if (bytes > left) break
      left -= bytes
      end += char.length
    }
    messages.push({ seq: id, time: event.time, label: speaker(message, lang), text: body.slice(offset, end) })
    if (end < body.length) { offset = end; break }
    start++; offset = 0
  }
  return { messages, next: start < count ? { start, offset } : undefined }
}

/**
 * @param {any} session - the calling agent's session, never a model-supplied id.
 * @param {RecallInput} [args] - recall_context arguments.
 * @param {'zh'|'en'} [lang] - language of the labels.
 * @param {boolean} [includeLive] - also search messages still in context.
 * @returns {string} a bounded page of text, with a continuation when needed.
 */
export function recall(session, args = {}, lang = 'zh', includeLive = false, failed) {
  const t = LABEL[lang]
  const { checkpoint, find, seq, lines } = args
  const show = (header, rows, numbered = false) => page(header, rows, lines, lang, numbered, PAGE_BYTES, failed)
  if (find !== undefined) {
    const result = findText(session, find, lang, includeLive, args)
    if (result === t.missing || result === t.absent || !find?.trim?.() || find.length > 4096) failed?.()
    return result
  }
  if (seq !== undefined) {
    const entries = originals(session, seq)
    if (!entries.length) { failed?.(); return t.absent }
    const live = new Set(session.surface.nodes)
    const head = ({ seq, message }, n) => `seq ${seq} · ${ROLE[lang][roleOf(message)]} · ${stamp(session.eventAt(seq).time)} · ${lang === 'zh' ? `共 ${n} 行` : `${n} lines`} · ${live.has(seq) ? t.live : t.moved}`
    if (entries.length === 1) {
      const rows = originalText(entries[0].message).split('\n')
      return show(`${t.earlier}\n${head(entries[0], rows.length)}`, rows, true)
    }
    return show(t.earlier, entries.flatMap(item => {
      const rows = originalText(item.message).split('\n')
      return [head(item, rows.length), ...rows.map((text, i) => `${i + 1} | ${text}`)]
    }))
  }
  const record = activity(session)
  const label = p => {
    return [`#${p.number}`, stamp(p.time), p.title ?? t[p.kind], !p.title && p.opening, sizeLabel(p.bytes), factLine(p, lang)].filter(Boolean).join(' · ')
  }
  if (checkpoint !== undefined) {
    const point = record.byNumber.get(checkpoint)
    if (!point) { failed?.(); return t.missing }
    const intro = [...(point.notes ?? '').split('\n'), t.directory]
    const rows = {
      length: intro.length + point.outline.length,
      at(index) {
        if (index < intro.length) return intro[index]
        const entry = pointEntry(session, point.outline[index - intro.length], lang)
        const range = entry.seq === entry.end ? entry.seq : `${entry.seq}–${entry.end}`
        return `seq ${range} · ${entry.label} · ${entry.preview}`
      },
    }
    return show(`${t.earlier}\n${label(point)}`, rows)
  }
  return record.points.length ? show(t.earlier, { length: record.points.length, at: i => label(record.points.at(-1 - i)) }) : t.empty
}
