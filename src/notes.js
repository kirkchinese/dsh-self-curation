/**
 * The notes: one text in one place, from one curation to the next. They stand in front of a
 * summary, or in front of the originals when that passage was restored.
 * @module notes
 */
import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { LABELS } from './prompts.js'
import { safeBody } from './text.js'

/** The beginning of a summary that a curation wrote. DSH's own compaction frames its summary differently and may quote messages in front of it. */
const OPEN = new RegExp(`^(?:${LABELS.frame.source.slice(1)}[^\\n]*\\n)?<compacted-summary>\\n`)
const bodyAt = text => OPEN.exec(text)?.[0].length ?? -1

/** The heading a model copies in front of its notes. It is added again with them. */
export const bareNotes = text => text.replace(LABELS.notesHeading, '')

/** A remark, such as "unchanged" or "looking things up", is not a new version, however often it comes. */
export const isRemark = (text, notes = '') => text.length < 120 && text.length * 2 < notes.length

/** The notes as a message carries them. None of their lines may pass for the beginning of what follows them. */
export function notesBlock(title, notes) {
  const lines = safeBody(notes).split('\n').map(line => (LABELS.heading.test(line) || LABELS.original.test(line) ? `- ${line}` : line))
  return [title, ...lines].join('\n')
}

/**
 * Find the notes in a message.
 * @param {string} text - its first text.
 * @returns {{ at: number, block: string, gap: string, text: string, time: string } | undefined} where they begin, the notes with their heading, what separates them from the rest, what they say, and when they were written.
 */
export function notesIn(text) {
  const restored = LABELS.restored.exec(text)?.[0]
  const at = restored?.length ?? bodyAt(text)
  const lines = text.slice(at).split('\n')
  if (at < 0 || !LABELS.notes.test(lines[0])) return undefined
  const end = restored === undefined
    ? lines.findIndex(line => LABELS.heading.test(line))
    : lines.findIndex((line, index) => line === '' && LABELS.original.test(lines[index + 1] ?? ''))
  if (end < 1) return undefined
  return {
    at,
    block: lines.slice(0, end).join('\n'),
    gap: restored === undefined ? '\n' : '\n\n',
    text: lines.slice(1, end).join('\n'),
    time: /(?: · | \| )([^\]】]*)[\]】]/.exec(lines[0])?.[1] ?? '',
  }
}

/** What a message says besides its notes. @param {string} text @returns {string} */
export function withoutNotes(text) {
  const notes = notesIn(text)
  return notes ? text.slice(0, notes.at) + text.slice(notes.at + notes.block.length + notes.gap.length) : text
}

/**
 * A replacement with other notes, or with none.
 * @param {any[]} content - its message.
 * @param {string} local - what the log shows for it.
 * @param {string} [block] - the notes with their heading.
 * @returns {{ content: any[], local: string }} both with these notes.
 */
export function withNotes([{ text }, ...others], local, block) {
  const { at, block: old = '', gap = '\n' } = notesIn(text) ?? { at: bodyAt(text) }
  const put = (whole, from) => whole.slice(0, from) + (block ? block + gap : '') + whole.slice(from + (old ? old.length + gap.length : 0))
  return {
    content: [{ type: 'text', text: put(text, at) }, ...others],
    // For a restored passage the log shows only that it was restored.
    local: gap === '\n' && local.startsWith(old) ? put(local, 0) : local,
  }
}

/** What stands for messages that were compacted or curated, among some events. */
const replacements = events => events.filter(({ type, data }) => type === 'user/message' && isCompactCheckpointSource(data.source))
const inContext = session => replacements(session.surface.nodes.map(seq => session.eventAt(seq)))
const firstText = ({ data }) => data.content[0]?.text ?? ''

/**
 * The messages in the context that carry notes, the latest last. Before rc.5 every curation left its own.
 * @param {any} session - the Session.
 * @returns {{ seq: number, at: number, block: string, gap: string, text: string, time: string }[]} the notes and where they are.
 */
export const carriers = session => inContext(session)
  .flatMap((event) => { const notes = notesIn(firstText(event)); return notes ? [{ seq: Number(event.seq), ...notes }] : [] })
  .sort((a, b) => a.seq - b.seq)

/**
 * The notes the last curation left; those of earlier ones are outdated.
 * @param {any} session - the Session before the curation.
 * @returns {{ entry: { replacementSeq: number, summarySeq: number, notesChars: number }, text: string, time: string, earlier: true, outdated: any[] } | undefined} where they are and what they say.
 */
export function earlierNotes(session) {
  const found = carriers(session).map(({ seq, block, text, time }) => ({ text, time, entry: { replacementSeq: seq, summarySeq: seq - 1, notesChars: block.length } }))
  const latest = found.pop()
  return latest && { ...latest, earlier: true, outdated: found.map(({ entry }) => entry) }
}
