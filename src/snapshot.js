/**
 * A read-only snapshot of the agent's current surface, taken at the start of
 * each round in the curation room: every surface node with its price, event and
 * derived message, the protected head and tail, the segment index shown to the
 * model, and the replayed message prefix the room runs on.
 * @module snapshot
 */

import {
  isCompactCheckpointSource,
  toolPairingBalancedBefore,
} from '@deepseek-ai/dsh-compaction'
import { blocksText, checkpointBody, fmtCompact, oneLine, seqRange, toolCallsOf } from './text.js'
import { activity, factsFor, originalRange, pointEntry, stamp } from './history.js'
import { appendOutline, factLine, toolSummary } from './outline.js'
import { withoutNotes } from './notes.js'
import { INDEX, LABELS, PLAN } from './prompts.js'

/**
 * Classify one surface node for the index.
 * @param {any} event - the session event behind the node.
 * @param {any} message - its derived model message, or null.
 * @returns {'system'|'developer'|'user'|'checkpoint'|'context'|'assistant'|'tool'|'other'} the node kind.
 */
function classify(event, message) {
  if (event === undefined || message === null) return 'other'
  switch (message.role) {
    case 'system':
      return 'system'
    case 'developer':
      return 'developer'
    case 'assistant':
      return 'assistant'
    case 'tool':
      return 'tool'
    case 'user': {
      if (isCompactCheckpointSource(message.source)) return 'checkpoint'
      if (message.source?.kind === 'user') return 'user'
      return 'context'
    }
    default:
      return 'other'
  }
}

/**
 * What DSH shows the model on its own account and shows again as soon as the
 * context no longer holds it: the project instructions, the list of skills and
 * the facts about the environment. Only the latest of each counts.
 * @param {any} message - a derived model message, or null.
 * @returns {string | undefined} which of these it is.
 */
function standingContext(message) {
  const { kind, baseline } = message?.source ?? {}
  if (kind === 'cc-memory' && message.source.role === 'baseline') return kind
  return kind === 'skill-catalog' || kind === 'runtime-context' || (kind === 'agent-instructions' && baseline === true) ? kind : undefined
}

/**
 * Build the snapshot for one round.
 * @param {any} session - the agent-owned Session.
 * @param {import('./price.js').Size} size - the size of its context at round start.
 * @param {{ protectTailTokens: number, segmentTokens: number }} config - resolved curation config.
 * @param {{ window: number }} options - the context window, or the smaller one when another model goes on with the conversation.
 * @returns {Snapshot} the snapshot.
 */
export function buildSnapshot(session, size, config, options) {
  const surface = session.surface.nodes
  const priced = size.nodes
  if (surface.length !== priced.length || surface.some((seq, index) => seq !== priced[index]?.seq)) {
    throw new Error('self-curation: token-meter surface does not match the session surface')
  }

  const toolNames = new Map()
  const { boundary, openStart, pruned } = activity(session)
  const nodes = priced.map((node, index) => {
    const event = session.eventAt(node.seq)
    const message = event === undefined ? null : session.deriveEventMessage(event)
    const kind = classify(event, message)
    if (kind === 'assistant') {
      for (const call of toolCallsOf(message.content)) toolNames.set(call.id, call.name)
    }
    const source = kind === 'checkpoint' || pruned.has(node.seq) ? originalRange(session, [node]) : []
    const span = source.length ? { low: source[0].seq, high: source.at(-1).seq } : originalSpan(session, { seq: node.seq, kind, event, message })
    const originalTokens = source.reduce((sum, item) => sum + size.estimate(item.message), 0)
    return { index, seq: node.seq, span, tokens: node.tokens, originalTokens, returns: false, kind, event, message, toolName: undefined, locked: false, earlier: node.seq <= boundary }
  })
  const standing = new Set()
  for (const node of nodes.toReversed()) {
    const kind = standingContext(node.message)
    node.returns = kind !== undefined && !standing.has(kind)
    standing.add(kind)
  }
  for (const node of nodes) {
    if (node.kind === 'tool') node.toolName = toolNames.get(node.message.toolCallId) ?? 'tool'
  }

  const firstIdx = nodes[0]?.kind === 'system' ? 1 : 0
  // A node this large is never protected: the model must be able to curate a
  // huge tool result even when it is the newest thing in the context.
  const bigNodeTokens = Math.max(config.protectTailTokens, Math.round(options.window * 0.05))
  const protectedFromIdx = protectedTailStart(session, nodes, firstIdx, config.protectTailTokens, bigNodeTokens)
  // The latest exchange: what the person said, and the last answer, because the next message may be just "yes". An answer
  // the person stopped halfway doesn't stand in for the one before it.
  const answer = whole => nodes.findLast(({ kind, event, message }) => kind === 'assistant' && !(whole && event.data.interrupted) &&
    !toolCallsOf(message.content).length && blocksText(message.content).trim())
  const exchange = [nodes.findLast(node => node.kind === 'user'), answer(false), answer(true)].filter(node => node?.tokens < bigNodeTokens)
  const latest = nodes.findLast(node => node.kind === 'assistant')
  const unread = openStart !== undefined && latest?.seq > openStart && toolCallsOf(latest.message.content).length
    ? nodes.slice(latest.index).filter(node => node === latest || node.kind === 'tool') : []
  const protectCalls = !unread.some(node => node.tokens >= bigNodeTokens)
  for (const node of nodes) {
    node.locked = node.kind === 'system' || node.index >= protectedFromIdx || exchange.includes(node) || (protectCalls && unread.includes(node))
  }

  // Segments over the curatable span: a new segment starts at a balanced edge
  // before a real user message or an earlier checkpoint, or once the running
  // segment has grown past segmentTokens.
  const segments = []
  // Runs of protected messages are listed between the segments, so that the index has no gaps.
  const locked = []
  let current = null
  const close = () => {
    if (!current) return
    const last = segments.at(-1)
    const { kind } = nodes[current.startIdx]
    // The short rest of an exchange, such as the answer to a long message, belongs to what it follows.
    if (last?.endIdx === current.startIdx - 1 && last.earlier === current.earlier && kind !== 'user' && kind !== 'checkpoint' &&
      nodes[last.endIdx].kind !== 'checkpoint' && current.tokens < config.segmentTokens / 8) {
      last.endIdx = current.endIdx
      last.tokens += current.tokens
    } else segments.push(current)
    current = null
  }
  for (let index = firstIdx; index < nodes.length; index += 1) {
    const node = nodes[index]
    if (node.locked) {
      close()
      const run = locked.at(-1)
      if (run?.endIdx === index - 1 && run.earlier === node.earlier) {
        run.endIdx = index
        run.tokens += node.tokens
      } else locked.push({ startIdx: index, endIdx: index, tokens: node.tokens, earlier: node.earlier })
      continue
    }
    const balanced = current === null || toolPairingBalancedBefore(session, node.seq)
    const opensTurn = node.kind === 'user' || node.kind === 'checkpoint'
    if (current === null || (balanced && (opensTurn || current.tokens >= config.segmentTokens || nodes[index - 1].kind === 'checkpoint' || node.earlier !== current.earlier))) {
      close()
      current = { startIdx: index, endIdx: index, tokens: 0, earlier: node.earlier }
    }
    current.endIdx = index
    current.tokens += node.tokens
  }
  close()
  segments.forEach((segment, index) => { segment.id = `S${index + 1}` })
  for (const segment of [...segments, ...locked]) {
    const members = nodes.slice(segment.startIdx, segment.endIdx + 1)
    segment.startSeq = nodes[segment.startIdx].seq
    segment.endSeq = nodes[segment.endIdx].seq
    segment.span = spanOver(members)
    segment.label = describeNodes(session, members)
  }

  const segmentById = new Map(segments.map(segment => [segment.id, segment]))
  const sum = (from, to) => nodes.slice(from, to).reduce((total, node) => total + node.tokens, 0)
  const curatable = nodes.filter(node => !node.locked && !node.returns)

  return {
    session,
    boundary,
    nodes,
    segments,
    locked,
    segmentById,
    firstIdx,
    protectedFromIdx,
    bigNodeTokens,
    totalTokens: size.totalTokens,
    estimate: size.estimate,
    headTokens: sum(0, firstIdx),
    curatableTokens: curatable.reduce((total, node) => total + node.tokens, 0),
    tailTokens: sum(protectedFromIdx, nodes.length),
    replayMessages: nodes.map(node => node.message).filter(message => message !== null),
  }
}

/**
 * First index of the protected recent tail: at least `protectTokens` of the
 * newest nodes, never a node of `bigNodeTokens` or more, on a boundary that
 * splits no tool-call/result pair.
 * @param {any} session - the Session (for tool-pairing balance).
 * @param {any[]} nodes - snapshot nodes.
 * @param {number} firstIdx - first curatable index.
 * @param {number} protectTokens - wanted tail size.
 * @param {number} bigNodeTokens - nodes this large stay curatable.
 * @returns {number} the first protected index (nodes.length when nothing is protected).
 */
function protectedTailStart(session, nodes, firstIdx, protectTokens, bigNodeTokens) {
  if (protectTokens <= 0) return nodes.length
  let start = nodes.length
  let tokens = 0
  for (let index = nodes.length - 1; index >= firstIdx; index -= 1) {
    if (nodes[index].tokens >= bigNodeTokens) break
    tokens += nodes[index].tokens
    start = index
    if (tokens >= protectTokens) break
  }
  if (start >= nodes.length) return nodes.length
  const balanced = index => index >= nodes.length || toolPairingBalancedBefore(session, nodes[index].seq)
  // Prefer protecting a little more (snap back) unless that would pull in a big node.
  let back = start
  while (back > firstIdx && !balanced(back)) back -= 1
  const pullsBig = nodes.slice(back, start).some(node => node.tokens >= bigNodeTokens)
  if (balanced(back) && !pullsBig) return back
  let forward = start
  while (forward < nodes.length && !balanced(forward)) forward += 1
  return forward
}

/**
 * One-line description of a run of nodes: who spoke, what tools ran.
 * @param {any} session - source of the original messages.
 * @param {any[]} nodes - consecutive snapshot nodes.
 * @returns {string} the description.
 */
function describeNodes(session, nodes) {
  const label = INDEX
  const { quote, colon } = label
  const original = originalRange(session, nodes)
  const from = stamp(session.eventAt(original[0]?.seq ?? nodes[0].seq)?.time)
  const to = stamp(session.eventAt(original.at(-1)?.seq ?? nodes.at(-1).seq)?.time)
  const time = from === to ? from : `${from}–${from.slice(0, 5) === to.slice(0, 5) ? to.slice(6) : to}`
  const parts = [time, factLine(factsFor(session, original))].filter(Boolean)
  if (nodes.some(node => node.kind === 'system')) parts.push(PLAN.systemPrompt)
  const user = nodes.find(node => node.kind === 'user')
  if (user !== undefined) parts.push(`${label.user}${colon}${quote(oneLine(blocksText(user.message.content), 90))}`)
  const checkpoint = nodes.find(node => node.kind === 'checkpoint')
  if (checkpoint !== undefined) {
    const cost = fmtCompact(checkpoint.originalTokens)
    const text = blocksText(checkpoint.message.content)
    const own = withoutNotes(text)
    parts.push(`${label.summary(checkpoint.seq, cost, own !== text)}${colon}${quote(oneLine(checkpointBody(own).replace(LABELS.heading, ''), 70))}`)
  }
  const assistantText = nodes
    .filter(node => node.kind === 'assistant')
    .map(node => blocksText(node.message.content))
    .find(text => text.trim().length > 0)
  if (assistantText !== undefined) parts.push(`${label.assistant}${colon}${quote(oneLine(assistantText, 60))}`)
  const row = { counts: new Map(), descriptions: [] }
  const outline = []
  for (const { seq, message } of original) appendOutline(outline, seq, message)
  for (const item of outline) {
    if (item.role !== 'tool') continue
    for (const [name, n] of item.counts) row.counts.set(name, (row.counts.get(name) ?? 0) + n)
    row.descriptions.push(...item.descriptions.slice(0, 3 - row.descriptions.length))
  }
  for (const entry of outline.filter(item => item.role === 'context').slice(0, 2)) {
    const item = pointEntry(session, entry)
    parts.push(`${item.label}${colon}${quote(item.preview)}`)
  }
  if (row.counts.size > 0) parts.push(`${label.tools} ${toolSummary(row)}`)
  const injected = nodes.filter(node => node.kind === 'context').length
  const returning = nodes.reduce((total, node) => total + (node.returns ? node.tokens : 0), 0)
  if (injected > 0) parts.push(`${label.injected}×${injected}${returning > 0 ? label.returns(fmtCompact(returning)) : ''}`)
  return parts.length > 0 ? parts.join(' · ') : `${nodes.length} ${label.nodes}`
}

/** A "seq a–b" citation inside an earlier replacement, or the heading of one that replaced a single message. */
const SEQ_SPAN = /seq (\d+)[–-](\d+)|^\[[^|\]\n]+ \| seq (\d+) \|/gm

/** Event types whose payload is a model message. */
const MESSAGE_EVENTS = new Set(['user/message', 'assistant/message', 'tool/result', 'system/message', 'developer/message'])

/**
 * The original seqs a node stands for. A replacement has a late seq of its
 * own; the messages it shadows give its span or, failing that, the "seq a–b" it cites.
 * @param {any} session - the Session.
 * @param {any} node - its seq, kind, event and message.
 * @returns {{ low: number, high: number }} inclusive original seq span.
 */
function originalSpan(session, node) {
  const seqs = node.kind === 'checkpoint' ? shadowedMessageSeqs(session, node.event) : []
  if (node.kind === 'checkpoint' && seqs.length === 0) {
    for (const [, low, high, only] of blocksText(node.message.content).matchAll(SEQ_SPAN)) seqs.push(Number(low ?? only), Number(high ?? only))
  }
  return seqs.length === 0 ? { low: node.seq, high: node.seq } : { low: Math.min(...seqs), high: Math.max(...seqs) }
}

/**
 * @param {any[]} nodes - snapshot nodes.
 * @returns {{ low: number, high: number }} the original seqs they stand for together.
 */
export const spanOver = nodes => ({ low: Math.min(...nodes.map(node => node.span.low)), high: Math.max(...nodes.map(node => node.span.high)) })

/**
 * Message-event seqs a replacement event shadows, read from its `sourceEventSeqs`
 * and expanded through nested replacements.
 * @param {any} session - the Session.
 * @param {any} event - a replacement `user/message` event.
 * @param {number} [depth] - recursion guard.
 * @returns {number[]} shadowed message-event seqs in log order.
 */
export function shadowedMessageSeqs(session, event, depth = 0) {
  const sources = event?.sourceEventSeqs
  if (!Array.isArray(sources) || depth > 16) return []
  const out = []
  for (const value of sources) {
    const seq = Number(value)
    const source = session.eventAt(seq)
    if (source === undefined || !MESSAGE_EVENTS.has(source.type)) continue
    const nested = Array.isArray(source.sourceEventSeqs) ? shadowedMessageSeqs(session, source, depth + 1) : []
    if (nested.length > 0) out.push(...nested)
    else out.push(seq)
  }
  return out.sort((a, b) => a - b)
}

/**
 * Where each turn of the log starts, for {@link describeOrigin}.
 * @param {any} session - the Session.
 * @returns {{ seq: number, turn: number }[]} turn starts in log order.
 */
export function turnStarts(session) {
  const out = []
  const end = Number(session.seq)
  for (let seq = 0; seq < end; seq += 1) {
    const event = session.eventAt(seq)
    if (event?.type === 'turn/start') out.push({ seq, turn: event.data.turn })
  }
  return out
}

/**
 * What a run of nodes stands for, in terms a person recognizes: which turns,
 * when, how many messages, and how it opened. Earlier replacements count as
 * the messages they replaced.
 * @param {any} session - the Session.
 * @param {any[]} nodes - consecutive snapshot nodes.
 * @param {{ seq: number, turn: number }[]} turns - from {@link turnStarts}.
 * @returns {{ firstTurn: number | null, lastTurn: number | null, from: number | null, to: number | null, messages: number, opening: string }} the description; times are epoch milliseconds.
 */
export function describeOrigin(session, nodes, turns) {
  const seqs = nodes.flatMap((node) => {
    const shadowed = node.kind === 'checkpoint' ? shadowedMessageSeqs(session, node.event) : []
    return shadowed.length > 0 ? shadowed : [Number(node.seq)]
  }).sort((a, b) => a - b)
  const events = seqs.map(seq => session.eventAt(seq)).filter(event => event !== undefined)
  const turnOf = seq => turns.findLast(start => start.seq <= seq)?.turn ?? null
  const textOf = event => oneLine(blocksText(session.deriveEventMessage(event)?.content), 80)
  const opening = events.find(event => event.type === 'user/message' && event.data.source?.kind === 'user' && textOf(event) !== '')
    ?? events.find(event => event.type === 'assistant/message' && textOf(event) !== '')
    ?? events.find(event => textOf(event) !== '')
  return {
    firstTurn: events.length === 0 ? null : turnOf(seqs[0]),
    lastTurn: events.length === 0 ? null : turnOf(seqs[seqs.length - 1]),
    from: events[0]?.time ?? null,
    to: events.at(-1)?.time ?? null,
    messages: events.length,
    opening: opening === undefined ? '' : textOf(opening),
  }
}

/** Whether a node is the one a seq names: by its own, or by one of the originals it stands for, which is what the index shows. */
const names = (node, seq) => node.seq === seq || (node.span.low <= seq && seq <= node.span.high)

/**
 * @param {Snapshot} snapshot - the snapshot.
 * @param {number} seq - seq of a node, or of an original it stands for.
 * @returns {any | undefined} the node.
 */
export const nodeBySeq = (snapshot, seq) => snapshot.nodes.find(node => names(node, seq))

/**
 * Resolve a seq range to node indices. An end that belongs to no message snaps
 * inward to the next one. A node that stands for several originals is taken whole.
 * @param {Snapshot} snapshot - the snapshot.
 * @param {number} fromSeq - requested first seq.
 * @param {number} toSeq - requested last seq.
 * @returns {{ startIdx: number, endIdx: number } | null} indices, or null when no node falls inside.
 */
export function rangeBySeq({ nodes }, fromSeq, toSeq) {
  const ends = [Math.min(fromSeq, toSeq), Math.max(fromSeq, toSeq)]
  const [first, last] = ends.map(seq => nodes.findIndex(node => names(node, seq)))
  // By their own seqs, a replacement at the beginning is newer than what follows it.
  if (first !== -1 && last !== -1) return { startIdx: Math.min(first, last), endIdx: Math.max(first, last) }
  const startIdx = first !== -1 ? first : nodes.findIndex(node => node.span.low >= ends[0])
  const endIdx = last !== -1 ? last : nodes.findLastIndex(node => node.span.high <= ends[1])
  return startIdx === -1 || endIdx < startIdx ? null : { startIdx, endIdx }
}

/**
 * The segment index shown in the room instruction.
 * @param {Snapshot} snapshot - the snapshot.
 * @param {Set<number>} [folded] - indices of folded nodes, marked in the index.
 * @returns {string} one line per segment.
 */
export function renderIndex(snapshot, folded = new Set()) {
  const label = INDEX
  const lines = []
  for (const earlier of snapshot.boundary >= 0 ? [true, false] : [false]) {
    if (snapshot.boundary >= 0) {
      const total = snapshot.nodes.filter(n => n.earlier === earlier && n.kind !== 'system').reduce((n, item) => n + item.tokens, 0)
      const name = earlier ? label.previous : label.added
      const percent = Math.round(total / Math.max(snapshot.totalTokens, 1) * 100)
      lines.push(`${name} · ${fmtCompact(total)}${earlier ? ` · ${percent}%` : ''}`)
    }
    const rows = [...snapshot.segments, ...snapshot.locked].filter(s => s.earlier === earlier).sort((a, b) => a.startIdx - b.startIdx)
    for (const segment of rows) {
      let hasFolded = false
      for (let index = segment.startIdx; index <= segment.endIdx; index += 1) if (folded.has(index)) hasFolded = true
      lines.push(`${(segment.id ?? '—').padEnd(4)} seq ${seqRange(segment.span.low, segment.span.high)}  ${fmtCompact(segment.tokens).padStart(6)}  ${segment.label}${segment.id ? '' : ` [${label.protected}]`}${hasFolded ? label.folded : ''}`)
    }
  }
  return lines.join('\n')
}

/**
 * An earlier summary that stands for a few messages opens with nearly all that was said in each of them. Reading the
 * rest takes one more step, and every step reads the whole context again.
 */
const FEW_ROWS = 30
const SAID_CHARS = 400

/**
 * Node-level detail for one index range, for the `view` operation.
 * @param {Snapshot} snapshot - the snapshot.
 * @param {number} startIdx - first node index (inclusive).
 * @param {number} endIdx - last node index (inclusive).
 * @param {Set<number>} [folded] - indices of folded nodes.
 * @returns {string} one line per node.
 */
export function renderNodes(snapshot, startIdx, endIdx, folded = new Set()) {
  const label = INDEX
  const lines = []
  for (let index = startIdx; index <= endIdx; index += 1) {
    const node = snapshot.nodes[index]
    const tag = node.kind === 'tool' ? `tool:${node.toolName}` : node.kind
    let preview = ''
    switch (node.kind) {
      case 'assistant': {
        const text = oneLine(blocksText(node.message.content), 100)
        const calls = toolCallsOf(node.message.content).map(call => `${call.name}(${oneLine(call.arguments ?? '', 70)})`)
        preview = [text && label.quote(text), calls.length > 0 && `→ ${calls.join('; ')}`].filter(Boolean).join(' ')
        break
      }
      case 'checkpoint':
        preview = label.quote(oneLine(checkpointBody(withoutNotes(blocksText(node.message.content))), 140))
        break
      case 'other':
        preview = ''
        break
      default:
        preview = label.quote(oneLine(blocksText(node.message?.content), 140))
    }
    const marks = [
      node.locked ? ` [${label.protected}]` : '',
      node.returns ? ` [${label.back}]` : '',
      folded.has(index) ? label.folded : '',
    ].join('')
    lines.push(`seq ${node.seq} [${tag}] ${fmtCompact(node.tokens)}${marks} ${preview}`.trimEnd())
    if (node.kind === 'checkpoint') {
      const original = originalRange(snapshot.session, [node])
      const outline = []
      for (const { seq, message } of original) appendOutline(outline, seq, message)
      const length = outline.length <= FEW_ROWS ? SAID_CHARS : 0
      let next = 0
      for (const row of outline) {
        const item = pointEntry(snapshot.session, row)
        const range = seqRange(row.seq, row.end)
        while (next < original.length && original[next].seq < row.seq) next++
        const from = next
        while (next < original.length && original[next].seq <= row.end) next++
        const facts = row.role === 'tool' ? factLine(factsFor(snapshot.session, original.slice(from, next))) : ''
        const said = length && ['user', 'assistant'].includes(row.role) && original[from]?.seq === row.seq ? oneLine(blocksText(original[from].message.content), length) : item.preview
        lines.push(`  seq ${range} ${stamp(item.time)} ${item.label}: ${said} ${facts}`.trimEnd())
      }
    }
  }
  return lines.join('\n')
}

/**
 * Full model-visible text of one node, for the `read` operation and the archive.
 * @param {any} node - a snapshot node, or any `{ seq, kind, message, toolName }`.
 * @returns {string} the text, with tool calls and their arguments in place, and which tools came or went. Line ends of Windows programs are \n here, so that a passage of several lines is found.
 */
export function nodeText(node) {
  return (node.message?.content ?? [])
    .map((block) => {
      switch (block.type) {
        case 'tool-call':
          return `→ ${block.name}(${block.arguments ?? ''})`
        case 'tool-addition':
        case 'tool-removal':
          return `${block.type}: ${block.toolName}`
        default:
          return blocksText([block])
      }
    })
    .filter(part => part.length > 0)
    .join('\n')
    .replaceAll('\r\n', '\n')
}

/**
 * @typedef {object} Snapshot
 * @property {any} session - original log behind this snapshot.
 * @property {number} boundary - last successful curation or compaction, or -1.
 * @property {any[]} nodes - surface nodes in order: { index, seq, span, tokens, returns, kind, event, message, toolName }; `span` are the original seqs it stands for, `returns` when DSH puts it back after it is cut.
 * @property {any[]} segments - index segments: { id, startIdx, endIdx, startSeq, endSeq, span, tokens, label }.
 * @property {Map<string, any>} segmentById - segment lookup by id ("S3").
 * @property {number} firstIdx - first curatable node index (after a system head).
 * @property {number} protectedFromIdx - first index of the protected recent tail.
 * @property {number} bigNodeTokens - nodes this large are never protected.
 * @property {number} totalTokens - size of the context at round start.
 * @property {(message: any) => number} estimate - price of one message.
 * @property {number} headTokens - tokens in the protected system head.
 * @property {number} curatableTokens - tokens in the curatable span, without what would come back.
 * @property {number} tailTokens - tokens in the protected tail.
 * @property {any[]} replayMessages - derived messages of every surface node, in order.
 */
