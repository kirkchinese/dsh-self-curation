/** Read-only projections of the session log. Checkpoints are positions, not copies. @module history */
import { randomUUID } from 'node:crypto'
import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { originalMessages, ROLE } from './archive.js'
import { LOCAL } from './local.js'
import { INDEX, RECALL, reportedSize } from './prompts.js'
import { nodeText } from './snapshot.js'
import { blocksText, oneLine, seqRange, spans } from './text.js'
import { search } from './search.js'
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
 * @property {number} reported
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
 * @property {Set<number>} copies - results of recall_context: what they say stands in the originals.
 */

/** @type {WeakMap<object, LogIndex>} */
const LOGS = new WeakMap()
const MESSAGE = new Set(['user/message', 'assistant/message', 'tool/result', 'system/message', 'developer/message'])
export const PAGE_BYTES = 16 * 1024
/** Lines one search lists, and the characters of each: a table row or a log line is shown whole. */
const FOUND_LINES = 40
const FOUND_CHARS = 300
const SAVE = 'save-'
const EDITS = new Set(['write', 'edit', 'apply_patch'])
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
    seq: 0, id: session.id, last: session.header?.createdAt, pending: new Set(), replaced: false, reported: 0, compacted: -1,
    points: [], byNumber: new Map(), byCommand: new Map(), saving: new Map(), messages: [], bytes: 0, files: new Set(), calls: new Map(),
    outline: [], pruned: new Map(), copies: new Set(), facts: new Map(), nested: new Map(), boundary: -1, steps: 0, turnJobs: new Set(),
  }
  indexes.set(session, record)
  for (; record.seq < session.seq; record.seq++) {
    const seq = record.seq
    const event = session.eventAt(seq)
    if (!event) continue
    const { type, data, time } = event
    if (type === 'tool/call') record.calls.set(data.callId, { files: editedPaths(data), command: checkOf(data), copy: data.name === 'recall_context' })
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
      if (call?.copy) record.copies.add(seq)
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
        record.reported = 0
        record.boundary = seq
        record.steps = 0
      }
    } else if (type === 'compaction/end' && !data.error) {
      record.replaced = data.turn === null
      record.reported = 0
      record.compacted = seq
      if (!data.sourceCommandId?.startsWith('restore-')) { record.boundary = seq; record.steps = 0 }
      if (!data.sourceCommandId?.startsWith('restore-') && record.byCommand.get(data.sourceCommandId)?.kind !== 'curation') {
        addPoint(record, { seq, time, kind: 'compaction', commandId: data.compactionId })
      }
    } else if (type === 'user/message' && data.source?.kind === 'self-curation') record.reported = reportedSize(blocksText(data.content) || data.source.summary)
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
  const label = oneLine(title || notes || LOCAL[lang].points[kind], 80)
  const args = ` save ${JSON.stringify({ number, title: label, notes, kind, curationId, at: Number(session.seq) })}`
  session.append('command/run', { commandId, name: 'curate', args, source: { kind: 'self-curation' } })
  session.append('command/done', { commandId, kind: 'success', text: `${LOCAL[lang].saved} #${number} · ${label}` })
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
export function page(header, rows, lines, numbered = false, limit = PAGE_BYTES, failed) {
  const t = RECALL
  const range = lineRange(lines, rows.length)
  if (!range) {
    failed?.()
    return t.badRange(rows.length)
  }
  let out = header
  let left = limit - Buffer.byteLength(header) - 200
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

const visible = block => block.type === 'text' || block.type === 'tool-call'

/** Select only the visible textual part of a message, not reasoning, media or replay metadata. */
export const originalText = message => nodeText({ message: { content: message.content.filter(visible) } })

/**
 * What a message says, without its calls.
 * @returns {{ text: string, before: number }[]} each passage between calls, and how many lines of {@link originalText} come before it.
 */
export function spokenText(message) {
  const out = []
  let before = 0
  let open = false
  for (const block of message.content.filter(visible)) {
    const text = nodeText({ message: { content: [block] } })
    if (!text) continue
    if (block.type === 'tool-call') open = false
    else if (open) out.at(-1).text += `\n${text}`
    else { out.push({ text, before }); open = true }
    before += text.split('\n').length
  }
  return out
}

/** Messages in the present context that are pointed at, and lines of each. */
const PLACES = 20

/** A long line, cut around the match. */
function around(row, column) {
  if (row.length <= FOUND_CHARS) return row
  const from = Math.max(0, Math.min(column - 100, row.length - FOUND_CHARS))
  const to = from + FOUND_CHARS
  return `${from > 0 ? '…' : ''}${row.slice(from, to).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '')}${to < row.length ? '…' : ''}`
}

/** What a message is, in front of its lines. */
function heading(session, { seq, message }, lines, found) {
  const t = RECALL
  const place = session.surface.nodes.includes(seq) ? t.live : t.moved
  const images = message.content.filter(block => block.type === 'image').length
  return [`seq ${seq}`, ROLE[roleOf(message)], stamp(session.eventAt(seq).time), t.lines(lines), images > 0 && t.media(images), found && t.found(found), place].filter(Boolean).join(' · ')
}

/**
 * Whole lines of the originals, under their messages and with the numbers that `read` gives them.
 * What was found and what was not is said first, so that nobody reads on to be sure.
 * @param {Set<number>} [visible] - during a curation, the messages the model has in front of it: they are searched too, but only pointed at.
 */
export function findText(session, query, visible, scope = {}, limit = PAGE_BYTES) {
  const t = RECALL
  if (typeof query !== 'string' || !query.replaceAll('|', '').trim()) return t.none
  if (query.length > 4096) return t.longQuery(4096)
  const live = new Set(session.surface.nodes)
  const record = activity(session)
  const point = record.byNumber.get(scope.checkpoint)
  if (scope.checkpoint !== undefined && !point) return t.missing
  const selected = scope.seq === undefined ? undefined : originals(session, scope.seq).map(entry => entry.seq)
  if (selected && !selected.length) return t.absent
  let seqs = selected ?? (point ? record.messages.slice(point.first, point.end) : record.messages)
  if (selected && point) seqs = selected.filter(seq => seq >= record.messages[point.first] && seq <= record.messages[point.end - 1])
  if (!selected && !point) seqs = [...new Set([...seqs, ...live])].filter(seq => !record.pruned.has(seq))
  // Earlier results of looking things up would only repeat what is found where it was said.
  if (!selected) seqs = seqs.filter(seq => !record.copies.has(seq))
  const textOf = (seq) => {
    const message = session.deriveEventMessage(session.eventAt(seq))
    return message && !environment(message) ? originalText(message) : ''
  }
  const look = wanted => search((function* () { for (const seq of seqs) if (wanted(seq)) yield [seq, textOf(seq)] })(), query)
  const sum = lines => [...lines.values()].reduce((total, { size }) => total + size, 0)
  const { lines: all, absent } = look(seq => visible || !live.has(seq))
  if (!all.size) return visible ? t.none : t.noRemoved(sum(look(seq => live.has(seq)).lines))
  const { separator } = INDEX
  const inSight = new Map([...all].filter(([seq]) => visible?.has(seq)))
  const lines = new Map([...all].filter(([seq]) => !inSight.has(seq)))
  const bytes = Buffer.byteLength
  const space = Math.min(limit, PAGE_BYTES)
  // Where else it stands must not take the space of the lines themselves.
  const places = []
  let forPlaces = space / 4
  for (const [seq, found] of [...inSight].sort(([a], [b]) => b - a).slice(0, PLACES)) {
    const place = t.place(seq, spans([...found.keys()].slice(0, PLACES), separator), found.size > PLACES && found.size)
    if ((forPlaces -= bytes(place) + 3) < 0 && places.length) break
    places.unshift(place)
  }
  const elsewhere = places.join('; ')
  if (!lines.size) return t.noRemoved(sum(inSight), elsewhere)
  const total = sum(lines)
  const head = shown => [
    t.earlier, shown === total ? t.allFound(total) : t.someFound(total, shown), absent.length > 0 && t.absentWords(oneLine(absent.join(separator), 200)),
    inSight.size > 0 && t.inSight(sum(inSight), elsewhere),
  ].filter(Boolean).join(' ')

  // The latest messages first in case not all of them fit, and no message takes the place of all others.
  const each = lines.size > 1 ? 10 : FOUND_LINES
  const blocks = []
  let shown = 0
  let left = space - bytes(head(-1))
  for (const [seq, found] of [...lines].sort(([a], [b]) => b - a)) {
    if (shown >= FOUND_LINES || left <= 0) break
    const rows = textOf(seq).split('\n')
    const block = [heading(session, { seq, message: session.deriveEventMessage(session.eventAt(seq)) }, rows.length, found.size)]
    left -= bytes(block[0]) + 1
    for (const [number, column] of [...found].slice(0, Math.min(each, FOUND_LINES - shown))) {
      const row = `${number} | ${around(rows[number - 1], column)}`
      if ((left -= bytes(row) + 1) < 0) break
      block.push(row)
    }
    if (block.length === 1) break
    shown += block.length - 1
    blocks.unshift(block.join('\n'))
  }
  return [head(shown), ...blocks].join('\n')
}

/** A point's directory lists only its interval. Hidden commands and intermediate summaries never count as originals. */
export function pointEntry(session, row) {
  const { seq, end, role } = row
  const event = session.eventAt(seq)
  const message = session.deriveEventMessage(event)
  const preview = role === 'tool' ? toolSummary(row) : oneLine(blocksText(message.content), 100)
  const label = role === 'tool' ? INDEX.tools : speaker(message)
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
      bytes: p.bytes, count: p.end - p.first, facts: { zh: factLine(p, LOCAL.zh), en: factLine(p, LOCAL.en) },
    })),
    more: end > 30,
  }
}

/** Read the original interval of a point, or the messages behind a single replacement. */
export function originalPage(session, { number, seq, lang, start, offset }) {
  const record = activity(session)
  const point = record.byNumber.get(number)
  if (!point && seq === undefined) throw new Error(LOCAL[lang].missing)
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
    messages.push({ seq: id, time: event.time, label: speaker(message, LOCAL[lang]), text: body.slice(offset, end) })
    if (end < body.length) { offset = end; break }
    start++; offset = 0
  }
  return { messages, next: start < count ? { start, offset } : undefined }
}

/**
 * @param {any} session - the calling agent's session, never a model-supplied id.
 * @param {RecallInput} [args] - recall_context arguments.
 * @param {Set<number>} [visible] - during a curation, the messages the model has in front of it.
 * @param {() => void} [failed] - told that the arguments name nothing.
 * @param {number} [limit] - bytes of a page.
 * @returns {string} a bounded page of text, with a continuation when needed.
 */
export function recall(session, args = {}, visible, failed, limit = PAGE_BYTES) {
  const t = RECALL
  const { checkpoint, find, seq, lines } = args
  const show = (header, rows, numbered = false) => page(header, rows, lines, numbered, limit, failed)
  if (find !== undefined) {
    const result = findText(session, find, visible, args, limit)
    if (result === t.missing || result === t.absent || !find?.trim?.() || find.length > 4096) failed?.()
    return result
  }
  if (seq !== undefined) {
    const entries = originals(session, seq)
    if (!entries.length) { failed?.(); return t.absent }
    const head = (entry, n) => heading(session, entry, n)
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
    return [`#${p.number}`, stamp(p.time), p.title ?? t[p.kind], !p.title && p.opening, sizeLabel(p.bytes), factLine(p)].filter(Boolean).join(' · ')
  }
  if (checkpoint !== undefined) {
    const point = record.byNumber.get(checkpoint)
    if (!point) { failed?.(); return t.missing }
    const intro = [...(point.notes ?? '').split('\n'), t.directory]
    const rows = {
      length: intro.length + point.outline.length,
      at(index) {
        if (index < intro.length) return intro[index]
        const entry = pointEntry(session, point.outline[index - intro.length])
        const range = seqRange(entry.seq, entry.end)
        return `seq ${range} · ${entry.label} · ${entry.preview}`
      },
    }
    return show(`${t.earlier}\n${label(point)}`, rows)
  }
  return record.points.length ? show(t.earlier, { length: record.points.length, at: i => label(record.points.at(-1 - i)) }) : t.empty
}
