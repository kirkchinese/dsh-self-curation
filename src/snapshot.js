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
import { blocksText, checkpointBody, fmtTokens, oneLine, toolCallsOf } from './text.js'

const LABELS = {
  zh: { user: '用户', summary: '既有摘要', assistant: '助手', tools: '工具', injected: '系统注入', nodes: '个节点', protected: '受保护' },
  en: { user: 'user', summary: 'summary', assistant: 'assistant', tools: 'tools', injected: 'injected', nodes: 'nodes', protected: 'protected' },
}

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
 * Build the snapshot for one round.
 * @param {any} session - the agent-owned Session.
 * @param {any} measurement - `ctx.tokenMeter.measure(session, header)` at round start.
 * @param {{ protectTailTokens: number, segmentTokens: number }} config - resolved curation config.
 * @param {{ window: number, lang?: 'zh'|'en' }} options - context window and label language.
 * @returns {Snapshot} the snapshot.
 */
export function buildSnapshot(session, measurement, config, options) {
  const lang = options.lang === 'en' ? 'en' : 'zh'
  const surface = session.surface.nodes
  const priced = measurement.nodes
  if (surface.length !== priced.length || surface.some((seq, index) => seq !== priced[index]?.seq)) {
    throw new Error('self-curation: token-meter surface does not match the session surface')
  }

  const toolNames = new Map()
  const nodes = priced.map((node, index) => {
    const event = session.eventAt(node.seq)
    const message = event === undefined ? null : session.deriveEventMessage(event)
    const kind = classify(event, message)
    if (kind === 'assistant') {
      for (const call of toolCallsOf(message.content)) toolNames.set(call.id, call.name)
    }
    return { index, seq: node.seq, tokens: node.tokens, kind, event, message, toolName: undefined }
  })
  for (const node of nodes) {
    if (node.kind === 'tool') node.toolName = toolNames.get(node.message.toolCallId) ?? 'tool'
  }

  const firstIdx = nodes[0]?.kind === 'system' ? 1 : 0
  // A node this large is never protected: the model must be able to curate a
  // huge tool result even when it is the newest thing in the context.
  const bigNodeTokens = Math.max(config.protectTailTokens, Math.round(options.window * 0.05))
  const protectedFromIdx = protectedTailStart(session, nodes, firstIdx, config.protectTailTokens, bigNodeTokens)

  // Segments over the curatable span: a new segment starts at a balanced edge
  // before a real user message or an earlier checkpoint, or once the running
  // segment has grown past segmentTokens.
  const segments = []
  let current = null
  for (let index = firstIdx; index < protectedFromIdx; index += 1) {
    const node = nodes[index]
    const balanced = current === null || toolPairingBalancedBefore(session, node.seq)
    const opensTurn = node.kind === 'user' || node.kind === 'checkpoint'
    if (current === null || (balanced && (opensTurn || current.tokens >= config.segmentTokens))) {
      if (current !== null) segments.push(current)
      current = { id: `S${segments.length + 1}`, startIdx: index, endIdx: index, tokens: 0 }
    }
    current.endIdx = index
    current.tokens += node.tokens
  }
  if (current !== null) segments.push(current)
  for (const segment of segments) {
    const members = nodes.slice(segment.startIdx, segment.endIdx + 1)
    segment.startSeq = nodes[segment.startIdx].seq
    segment.endSeq = nodes[segment.endIdx].seq
    segment.span = originalSpan(session, members)
    segment.label = describeNodes(members, lang)
  }

  const indexOfSeq = new Map(nodes.map(node => [Number(node.seq), node.index]))
  const segmentById = new Map(segments.map(segment => [segment.id, segment]))
  const sum = (from, to) => nodes.slice(from, to).reduce((total, node) => total + node.tokens, 0)

  return {
    lang,
    nodes,
    segments,
    segmentById,
    indexOfSeq,
    firstIdx,
    protectedFromIdx,
    bigNodeTokens,
    totalTokens: measurement.totalTokens,
    surfaceTokens: measurement.surfaceTokens,
    headTokens: sum(0, firstIdx),
    curatableTokens: sum(firstIdx, protectedFromIdx),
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
 * @param {any[]} nodes - consecutive snapshot nodes.
 * @param {'zh'|'en'} lang - label language.
 * @returns {string} the description.
 */
function describeNodes(nodes, lang) {
  const label = LABELS[lang]
  const quote = (text) => (lang === 'zh' ? `「${text}」` : `"${text}"`)
  const parts = []
  const user = nodes.find(node => node.kind === 'user')
  if (user !== undefined) parts.push(`${label.user}：${quote(oneLine(blocksText(user.message.content), 90))}`)
  const checkpoint = nodes.find(node => node.kind === 'checkpoint')
  if (checkpoint !== undefined) {
    parts.push(`${label.summary}：${quote(oneLine(checkpointBody(blocksText(checkpoint.message.content)), 70))}`)
  }
  const assistantText = nodes
    .filter(node => node.kind === 'assistant')
    .map(node => blocksText(node.message.content))
    .find(text => text.trim().length > 0)
  if (assistantText !== undefined) parts.push(`${label.assistant}：${quote(oneLine(assistantText, 60))}`)
  const counts = new Map()
  for (const node of nodes) {
    if (node.kind !== 'assistant') continue
    for (const call of toolCallsOf(node.message.content)) counts.set(call.name, (counts.get(call.name) ?? 0) + 1)
  }
  if (counts.size > 0) {
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
    parts.push(`${label.tools} ${top.map(([name, count]) => `${name}×${count}`).join(' ')}`)
  }
  const injected = nodes.filter(node => node.kind === 'context').length
  if (injected > 0) parts.push(`${label.injected}×${injected}`)
  return parts.length > 0 ? parts.join(' · ') : `${nodes.length} ${label.nodes}`
}

/** A "seq a–b" citation inside an earlier replacement. */
const SEQ_SPAN = /seq (\d+)[–-](\d+)/g

/** Event types whose payload is a model message. */
const MESSAGE_EVENTS = new Set(['user/message', 'assistant/message', 'tool/result', 'system/message', 'developer/message'])

/**
 * The original-log span a run of nodes stands for. A replacement node has a
 * late seq of its own; its shadowed seqs (from `sourceEventSeqs`) or, failing
 * that, the "seq a–b" it cites give the span it stands for.
 * @param {any} session - the Session.
 * @param {any[]} nodes - consecutive snapshot nodes.
 * @returns {{ low: number, high: number }} inclusive original seq span.
 */
export function originalSpan(session, nodes) {
  let low = Number.POSITIVE_INFINITY
  let high = Number.NEGATIVE_INFINITY
  const take = (seq) => {
    low = Math.min(low, seq)
    high = Math.max(high, seq)
  }
  for (const node of nodes) {
    if (node.kind === 'checkpoint') {
      const shadowed = shadowedMessageSeqs(session, node.event)
      if (shadowed.length > 0) {
        for (const seq of shadowed) take(seq)
        continue
      }
      let cited = false
      for (const match of blocksText(node.message.content).matchAll(SEQ_SPAN)) {
        cited = true
        take(Number(match[1]))
        take(Number(match[2]))
      }
      if (cited) continue
    }
    take(Number(node.seq))
  }
  return { low, high }
}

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
 * Resolve a seq range to node indices. Exact seqs are used as given; an end
 * that is not a current node snaps inward to the first node at or after
 * `fromSeq` and the last node at or before `toSeq`, scanning in surface order.
 * @param {Snapshot} snapshot - the snapshot.
 * @param {number} fromSeq - requested first seq.
 * @param {number} toSeq - requested last seq.
 * @returns {{ startIdx: number, endIdx: number } | null} indices, or null when no node falls inside.
 */
export function rangeBySeq(snapshot, fromSeq, toSeq) {
  const low = Math.min(fromSeq, toSeq)
  const high = Math.max(fromSeq, toSeq)
  const { nodes, indexOfSeq } = snapshot
  let startIdx = indexOfSeq.get(low)
  if (startIdx === undefined) {
    startIdx = nodes.findIndex(node => Number(node.seq) >= low && Number(node.seq) <= high)
    if (startIdx === -1) return null
  }
  let endIdx = indexOfSeq.get(high)
  if (endIdx === undefined) {
    endIdx = -1
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      const seq = Number(nodes[index].seq)
      if (seq <= high && seq >= low) {
        endIdx = index
        break
      }
    }
    if (endIdx === -1) return null
  }
  return startIdx <= endIdx ? { startIdx, endIdx } : { startIdx: endIdx, endIdx: startIdx }
}

/**
 * The segment index shown in the room instruction.
 * @param {Snapshot} snapshot - the snapshot.
 * @param {Set<number>} [folded] - indices of folded nodes, marked in the index.
 * @returns {string} one line per segment.
 */
export function renderIndex(snapshot, folded = new Set()) {
  const mark = snapshot.lang === 'en' ? ' [folded]' : ' [已折叠]'
  return snapshot.segments
    .map((segment) => {
      let hasFolded = false
      for (let index = segment.startIdx; index <= segment.endIdx; index += 1) if (folded.has(index)) hasFolded = true
      return `${segment.id.padEnd(4)} seq ${segment.span.low}–${segment.span.high}  ${fmtTokens(segment.tokens).padStart(6)}  ${segment.label}${hasFolded ? mark : ''}`
    })
    .join('\n')
}

/**
 * Node-level detail for one index range, for the `view` operation.
 * @param {Snapshot} snapshot - the snapshot.
 * @param {number} startIdx - first node index (inclusive).
 * @param {number} endIdx - last node index (inclusive).
 * @param {Set<number>} [folded] - indices of folded nodes.
 * @returns {string} one line per node.
 */
export function renderNodes(snapshot, startIdx, endIdx, folded = new Set()) {
  const label = LABELS[snapshot.lang]
  const lines = []
  for (let index = startIdx; index <= endIdx; index += 1) {
    const node = snapshot.nodes[index]
    const tag = node.kind === 'tool' ? `tool:${node.toolName}` : node.kind
    let preview = ''
    switch (node.kind) {
      case 'assistant': {
        const text = oneLine(blocksText(node.message.content), 100)
        const calls = toolCallsOf(node.message.content).map(call => `${call.name}(${oneLine(call.arguments ?? '', 70)})`)
        preview = [text && `「${text}」`, calls.length > 0 && `→ ${calls.join('; ')}`].filter(Boolean).join(' ')
        break
      }
      case 'checkpoint':
        preview = `「${oneLine(checkpointBody(blocksText(node.message.content)), 140)}」`
        break
      case 'other':
        preview = ''
        break
      default:
        preview = `「${oneLine(blocksText(node.message?.content), 140)}」`
    }
    const marks = [
      index < snapshot.firstIdx || index >= snapshot.protectedFromIdx ? ` [${label.protected}]` : '',
      folded.has(index) ? (snapshot.lang === 'en' ? ' [folded]' : ' [已折叠]') : '',
    ].join('')
    lines.push(`seq ${node.seq} [${tag}] ${fmtTokens(node.tokens)}${marks} ${preview}`.trimEnd())
  }
  return lines.join('\n')
}

/**
 * Full model-visible text of one node, for the `read` operation and the archive.
 * @param {any} node - a snapshot node, or any `{ seq, kind, message, toolName }`.
 * @returns {string} the text: message text, then tool calls with their arguments.
 */
export function nodeText(node) {
  const message = node.message
  if (message === null || message === undefined) return ''
  const text = blocksText(message.content)
  if (message.role !== 'assistant') return text
  const calls = toolCallsOf(message.content).map(call => `→ ${call.name}(${call.arguments ?? ''})`)
  return [text, ...calls].filter(part => part.length > 0).join('\n')
}

/**
 * @typedef {object} Snapshot
 * @property {'zh'|'en'} lang - label language.
 * @property {any[]} nodes - surface nodes in order: { index, seq, tokens, kind, event, message, toolName }.
 * @property {any[]} segments - index segments: { id, startIdx, endIdx, startSeq, endSeq, span, tokens, label }.
 * @property {Map<string, any>} segmentById - segment lookup by id ("S3").
 * @property {Map<number, number>} indexOfSeq - node index by seq.
 * @property {number} firstIdx - first curatable node index (after a system head).
 * @property {number} protectedFromIdx - first index of the protected recent tail.
 * @property {number} bigNodeTokens - nodes this large are never protected.
 * @property {number} totalTokens - measured request pressure at round start.
 * @property {number} surfaceTokens - route-priced surface tokens.
 * @property {number} headTokens - tokens in the protected system head.
 * @property {number} curatableTokens - tokens in the curatable span.
 * @property {number} tailTokens - tokens in the protected tail.
 * @property {any[]} replayMessages - derived messages of every surface node, in order.
 */
