/**
 * Replace ranges of a session's current surface, each with one message, in the
 * shape DSH's own compaction writes: `compaction/start`, a `compaction/summary`
 * that prices the range, the `user/message` that takes its place, and
 * `compaction/end`. DSH's token meter, chat, statistics and log migrations read
 * exactly this shape, with one contiguous range and one summary per bracket, so
 * several ranges make several brackets.
 *
 * Everything is written in one synchronous block: no other code runs between
 * the first event and the last, and no signal can stop it half way. A range
 * that is not what the caller saw is refused before anything is written for it.
 * @module transaction
 */

import { randomUUID } from 'node:crypto'
import {
  compactCheckpointSource,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
} from '@deepseek-ai/dsh-compaction'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

/** Another compaction holds this session. */
export class SessionBusyError extends Error {}

/**
 * The turn and the compaction that are open at the end of the log. A
 * `compaction/start` left open by an earlier process does not count: DSH marks
 * the boundary with `session/end-seed` when it loads a session.
 * @param {any} session - the Session.
 * @returns {{ turn: number | null, compacting: boolean }} the open brackets.
 */
export function openBrackets(session) {
  let turn
  let compacting
  for (let seq = Number(session.seq) - 1; seq >= 0 && (turn === undefined || compacting === undefined); seq -= 1) {
    const event = session.eventAt(seq)
    switch (event?.type) {
      case 'turn/start':
        turn ??= { open: event.data.turn }
        break
      case 'turn/end':
        turn ??= { open: null }
        break
      case 'compaction/start':
        compacting ??= true
        break
      case 'compaction/end':
      case 'session/end-seed':
        compacting ??= false
        break
      default:
        break
    }
  }
  return { turn: turn?.open ?? null, compacting: compacting ?? false }
}

/**
 * Check one range against the live surface.
 * @param {any} session - the Session.
 * @param {readonly number[]} seqs - the surface nodes the caller saw, in order.
 * @returns {any[]} the live node seqs of the range.
 */
function liveRange(session, seqs) {
  const nodes = session.surface.nodes
  const from = seqs.length === 0 ? -1 : nodes.findIndex(seq => Number(seq) === seqs[0])
  const range = from === -1 ? [] : nodes.slice(from, from + seqs.length)
  if (range.length !== seqs.length || range.length === 0 || range.some((seq, index) => Number(seq) !== seqs[index])) {
    throw new Error('this part of the context has changed since it was marked')
  }
  if (from === 0 && session.eventAt(range[0])?.type === 'system/message') {
    throw new Error('the system prompt cannot be replaced')
  }
  if (!toolPairingBalancedBefore(session, range[0]) || !toolPairingBalancedAfter(session, range[range.length - 1])) {
    throw new Error('the range would split a tool call from its result')
  }
  return range
}

/**
 * Replace ranges of the surface. The ranges must not overlap; each succeeds or
 * fails on its own.
 * @param {object} input - inputs.
 * @param {any} input.session - the live Session.
 * @param {any} input.meter - `ctx.tokenMeter`.
 * @param {readonly Replacement[]} input.items - what to replace, in log order.
 * @param {string} [input.commandId] - the `/curate` run these belong to; the chat shows them as part of that row.
 * @param {Record<string, number>} [input.usage] - usage of the calls that wrote the replacements, recorded once.
 * @returns {Outcome[]} one outcome per item, in the given order.
 * @throws {SessionBusyError} when another compaction holds the session; nothing was written.
 */
export function replaceRanges({ session, meter, items, commandId, usage }) {
  const { turn, compacting } = openBrackets(session)
  if (compacting) throw new SessionBusyError('another compaction of this session is in progress')
  const prices = new Map(meter.measure(session).nodes.map(node => [Number(node.seq), node]))
  const command = commandId === undefined ? {} : { sourceCommandId: commandId }
  let unreported = usage

  const replace = (item) => {
    const range = liveRange(session, item.seqs)
    const priced = range.map(seq => prices.get(Number(seq)))
    if (priced.includes(undefined)) throw new Error('the token meter does not know this part of the context')
    const compactionId = randomUUID()
    const message = createUserMessage({ content: item.content, source: compactCheckpointSource(compactionId, commandId) })

    const bracket = { compactionId, ...command, turn }
    const start = session.append('compaction/start', bracket)
    let summary
    let replacement
    try {
      summary = session.append('compaction/summary', {
        compactionId,
        ...command,
        summary: item.summary,
        shadowedRange: { start: range[0], end: range[range.length - 1] },
        shadowedSeqs: [...range],
        // The projections that keep a running total price every node with the fixed estimator.
        shadowedTokenCount: priced.reduce((total, node) => total + node.heuristicTokens, 0),
        provider: item.provider,
        model: item.model,
        ...(unreported === undefined ? {} : { usage: unreported }),
      })
      replacement = session.append('user/message', message, {
        surfaceOp: { op: 'replace', startSeq: range[0], endSeq: range[range.length - 1] },
        sourceEventSeqs: [start.seq, summary.seq, ...range],
      })
    } catch (error) {
      session.append('compaction/end', { ...bracket, error: error instanceof Error ? error.message : String(error) })
      throw error
    }
    session.append('compaction/end', bracket)
    unreported = undefined
    return { ok: true, compactionId, summarySeq: Number(summary.seq), replacementSeq: Number(replacement.seq) }
  }

  return items.map((item) => {
    try {
      return replace(item)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
}

/**
 * @typedef {object} Replacement
 * @property {number[]} seqs - the surface nodes to replace, in order, as the caller saw them.
 * @property {any[]} content - content blocks of the message that takes their place.
 * @property {any[]} summary - what the log and the chat's preview show for it.
 * @property {string} provider - route that wrote the replacement.
 * @property {string} model - model that wrote the replacement.
 */

/**
 * @typedef {{ ok: true, compactionId: string, summarySeq: number, replacementSeq: number } | { ok: false, error: string }} Outcome
 */
