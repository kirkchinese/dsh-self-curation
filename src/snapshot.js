/**
 * A read-only snapshot of the agent's current surface, taken when a curation
 * session starts: every surface node with its price and derived message, the
 * protected head and tail, the segment index shown to the model, and the
 * replayed message prefix the curation dialogue runs on.
 * @module snapshot
 */

import {
  isCompactCheckpointSource,
  toolPairingBalancedBefore,
} from '@deepseek-ai/dsh-compaction'
import { blocksText, checkpointBody, fmtTokens, oneLine, toolCallsOf } from './text.js'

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
 * Build the snapshot for one curation session.
 * @param {any} session - the agent-owned Session.
 * @param {any} measurement - `ctx.tokenMeter.measure(session, header)` at session start.
 * @param {{ protectTailTokens: number, segmentTokens: number }} config - resolved curation config.
 * @returns {Snapshot} the snapshot.
 */
export function buildSnapshot(session, measurement, config) {
  const surface = session.surface.nodes
  const priced = measurement.nodes
  if (surface.length !== priced.length || surface.some((seq, index) => seq !== priced[index]?.seq)) {
    throw new Error('self-curation: token-meter surface does not match the session surface')
  }

  const toolNames = new Map()
  const nodes = priced.map((node, index) => {
    // Existing Session history read, as compaction-basic does.
    const event = session.eventAt(node.seq)
    const message = event === undefined ? null : session.deriveEventMessage(event)
    const kind = classify(event, message)
    if (kind === 'assistant') {
      for (const call of toolCallsOf(message.content)) toolNames.set(call.id, call.name)
    }
    return { index, seq: node.seq, tokens: node.tokens, kind, message, toolName: undefined }
  })
  for (const node of nodes) {
    if (node.kind === 'tool') node.toolName = toolNames.get(node.message.toolCallId) ?? 'tool'
  }

  const firstIdx = nodes[0]?.kind === 'system' ? 1 : 0

  // Protected recent tail: at least protectTailTokens, snapped back to a
  // boundary that splits no tool-call/result pair.
  let protectedFromIdx = nodes.length
  let tailTokens = 0
  for (let index = nodes.length - 1; index >= firstIdx; index -= 1) {
    tailTokens += nodes[index].tokens
    protectedFromIdx = index
    if (tailTokens >= config.protectTailTokens) break
  }
  while (protectedFromIdx > firstIdx && protectedFromIdx < nodes.length
    && !toolPairingBalancedBefore(session, nodes[protectedFromIdx].seq)) {
    protectedFromIdx -= 1
  }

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
    segment.span = originalSpan(members)
    segment.label = describeNodes(members)
  }

  const indexOfSeq = new Map(nodes.map(node => [Number(node.seq), node.index]))
  const segmentById = new Map(segments.map(segment => [segment.id, segment]))
  const sum = (from, to) => nodes.slice(from, to).reduce((total, node) => total + node.tokens, 0)

  return {
    nodes,
    segments,
    segmentById,
    indexOfSeq,
    firstIdx,
    protectedFromIdx,
    totalTokens: measurement.totalTokens,
    surfaceTokens: measurement.surfaceTokens,
    headTokens: sum(0, firstIdx),
    curatableTokens: sum(firstIdx, protectedFromIdx),
    tailTokens: sum(protectedFromIdx, nodes.length),
    replayMessages: nodes.map(node => node.message).filter(message => message !== null),
  }
}

/**
 * One-line description of a run of nodes: who spoke, what tools ran.
 * @param {any[]} nodes - consecutive snapshot nodes.
 * @returns {string} the description.
 */
function describeNodes(nodes) {
  const parts = []
  const user = nodes.find(node => node.kind === 'user')
  if (user !== undefined) parts.push(`用户：「${oneLine(blocksText(user.message.content), 90)}」`)
  const checkpoint = nodes.find(node => node.kind === 'checkpoint')
  if (checkpoint !== undefined) {
    parts.push(`既有摘要：「${oneLine(checkpointBody(blocksText(checkpoint.message.content)), 70)}」`)
  }
  const assistantText = nodes
    .filter(node => node.kind === 'assistant')
    .map(node => blocksText(node.message.content))
    .find(text => text.trim().length > 0)
  if (assistantText !== undefined) parts.push(`助手：「${oneLine(assistantText, 60)}」`)
  const counts = new Map()
  for (const node of nodes) {
    if (node.kind !== 'assistant') continue
    for (const call of toolCallsOf(node.message.content)) counts.set(call.name, (counts.get(call.name) ?? 0) + 1)
  }
  if (counts.size > 0) {
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
    parts.push(`工具 ${top.map(([name, count]) => `${name}×${count}`).join(' ')}`)
  }
  const injected = nodes.filter(node => node.kind === 'context').length
  if (injected > 0) parts.push(`系统注入×${injected}`)
  return parts.length > 0 ? parts.join(' · ') : `${nodes.length} 个节点`
}

/** A "seq a–b" citation inside an earlier replacement. */
const SEQ_SPAN = /seq (\d+)[–-](\d+)/g

/**
 * The original-log span a run of nodes stands for. Replacement nodes carry a
 * late seq of their own but cite the span they replaced; using the cited span
 * keeps "seq a–b" in new replacements readable and recallable in log order.
 * @param {any[]} nodes - consecutive snapshot nodes.
 * @returns {{ low: number, high: number }} inclusive original seq span.
 */
export function originalSpan(nodes) {
  let low = Number.POSITIVE_INFINITY
  let high = Number.NEGATIVE_INFINITY
  for (const node of nodes) {
    if (node.kind === 'checkpoint') {
      let cited = false
      for (const match of blocksText(node.message.content).matchAll(SEQ_SPAN)) {
        cited = true
        low = Math.min(low, Number(match[1]), Number(match[2]))
        high = Math.max(high, Number(match[1]), Number(match[2]))
      }
      if (cited) continue
    }
    low = Math.min(low, Number(node.seq))
    high = Math.max(high, Number(node.seq))
  }
  return { low, high }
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
 * The segment index shown in the curation instruction.
 * @param {Snapshot} snapshot - the snapshot.
 * @returns {string} one line per segment.
 */
export function renderIndex(snapshot) {
  return snapshot.segments
    .map(segment => `${segment.id.padEnd(4)} seq ${segment.span.low}–${segment.span.high}  ${fmtTokens(segment.tokens).padStart(6)}  ${segment.label}`)
    .join('\n')
}

/**
 * Node-level detail for one index range, for the `view` operation.
 * @param {Snapshot} snapshot - the snapshot.
 * @param {number} startIdx - first node index (inclusive).
 * @param {number} endIdx - last node index (inclusive).
 * @returns {string} one line per node.
 */
export function renderNodes(snapshot, startIdx, endIdx) {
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
    const protectedMark = index < snapshot.firstIdx || index >= snapshot.protectedFromIdx ? ' [受保护]' : ''
    lines.push(`seq ${node.seq} [${tag}] ${fmtTokens(node.tokens)}${protectedMark} ${preview}`.trimEnd())
  }
  return lines.join('\n')
}

/**
 * @typedef {object} Snapshot
 * @property {any[]} nodes - surface nodes in order: { index, seq, tokens, kind, message, toolName }.
 * @property {any[]} segments - index segments: { id, startIdx, endIdx, startSeq, endSeq, tokens, label }.
 * @property {Map<string, any>} segmentById - segment lookup by id ("S3").
 * @property {Map<number, number>} indexOfSeq - node index by seq.
 * @property {number} firstIdx - first curatable node index (after a system head).
 * @property {number} protectedFromIdx - first index of the protected recent tail.
 * @property {number} totalTokens - measured request pressure at session start.
 * @property {number} surfaceTokens - route-priced surface tokens.
 * @property {number} headTokens - tokens in the protected system head.
 * @property {number} curatableTokens - tokens in the curatable span.
 * @property {number} tailTokens - tokens in the protected tail.
 * @property {any[]} replayMessages - derived messages of every surface node, in order.
 */
