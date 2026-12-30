/**
 * Restore one passage in place from the originals in the session log.
 * @module restore
 */
import { randomUUID } from 'node:crypto'
import { compactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { ROLE, originalMessages } from './archive.js'
import { carriers } from './notes.js'
import { TOO_SMALL } from './policy.js'
import { headerAfterSwitch } from './route.js'
import { replaceRanges } from './transaction.js'
import { LOCAL } from './local.js'
import { ARCHIVE, RESULT } from './prompts.js'

/** Render history as quoted material. Never promote reasoning or replay a tool call as an action. */
function originalContent(session, replacementSeq) {
  const content = []
  const text = (value) => {
    if (content.at(-1)?.type === 'text') content.at(-1).text += value
    else content.push({ type: 'text', text: value })
  }
  text(RESULT.restored)
  // The notes stay in front of the passage, unless they are outdated: before rc.5 every curation left its own.
  const notes = carriers(session).at(-1)
  if (notes?.seq === replacementSeq) text(`\n\n${notes.block}`)
  for (const { seq, message } of originalMessages(session, [{ seq: replacementSeq }])) {
    const role = message.role === 'user' && message.source.kind !== 'user' ? 'context' : message.role
    const failed = message.isError ? ARCHIVE.failed : ''
    text(`\n\n#${seq} ${ROLE[role]}${role === 'tool' ? ` ${message.toolCallId}${failed}` : ''}\n`)
    for (const block of message.content) {
      switch (block.type) {
        case 'text':
          text(block === message.content[0] ? block.text : `\n${block.text}`)
          break
        case 'image':
        case 'file':
          content.push(block)
          break
        case 'tool-call':
          text(`\n${ARCHIVE.call} ${block.id}: ${block.name}(${block.arguments})`)
          break
        case 'tool-addition':
        case 'tool-removal':
          text(`${block.type}: ${block.toolName}\n`)
          break
        default:
          break
      }
    }
  }
  return content
}

/** A record may outlive its session or refer to a different log with the same seqs. */
function matches(session, mark, commandId) {
  if (!Number.isSafeInteger(mark?.replacementSeq) || mark.summarySeq !== mark.replacementSeq - 1) return false
  const event = session.eventAt(mark.replacementSeq)
  const summary = session.eventAt(mark.summarySeq)
  return event?.type === 'user/message' && event.surfaceOp?.op === 'replace'
    && event.data.source.kind === 'compact-checkpoint' && event.data.source.sourceCommandId === commandId
    && summary?.type === 'compaction/summary' && summary.data.sourceCommandId === commandId
    && summary.data.compactionId === event.data.source.compactionId
}

/** Price the real replay, including provider usage anchors, attachments and tools. Never register or persist a preview. */
function replay(ctx, seed) {
  const id = `session-${randomUUID()}`
  const header = buildSessionHeader(id, { isSeeded: true })
  const log = checkSessionLog(id, header, seed, seed.length, 'snapshot')
  const data = new ArraySessionData(log, ctx.get('sessionData'))
  return ctx.sessions.prepare(data, { mode: 'create' })
}

/** A detached Session rejects live appends. Stage the message-bearing event
 * only: bracket and command metadata have no price. */
function markSeed(events, item) {
  const [seq] = item.seqs
  return [...events, {
    type: 'user/message', seq: events.length, time: Date.now(),
    data: createUserMessage({ content: item.content, source: compactCheckpointSource(randomUUID()) }),
    surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
  }]
}

/** Only the restored message and the suffix after it need reading again. */
function reread(size, seq) {
  const start = size.nodes.findIndex(node => node.seq === seq)
  return start < 0 ? 0 : size.nodes.slice(start).reduce((sum, node) => sum + node.tokens, 0)
}

/** Serialize against both turns and other maintenance, including another restore of the same record. */
function run(input, preview) {
  if (!Number.isSafeInteger(input.mark) || input.mark < 0) return { possible: false, reason: 'missing' }
  const { engine, sessionId } = input
  const agent = engine.liveAgent(sessionId)
  if (!agent) return { possible: false, reason: 'unloaded' }
  const busy = { possible: false, reason: 'busy' }
  if (agent.status !== 'idle') return busy
  // Maintenance still reports public status 'idle'. Only admission throws synchronously.
  try {
    return engine.maintain(agent, signal => perform(input, agent, signal, preview))
  } catch {
    return busy
  }
}

async function perform({ ctx, engine, sessionId, record, mark }, agent, signal, preview) {
  const { session } = agent
  const missing = { possible: false, reason: 'missing' }
  if (!record || record.sessionId !== sessionId) return missing
  // The panel may have read this record before a concurrent request finished.
  record = await engine.records.get(sessionId, record.id)
  if (!record?.commandId || record.sessionId !== sessionId) return missing
  const target = record.rounds.flatMap(round => round.applied ?? [])[mark]
  if (target?.restored) return { possible: false, reason: 'done' }
  if (!matches(session, target, record.commandId)) return missing
  if (!session.surface.nodes.includes(target.replacementSeq)) return { possible: false, reason: 'superseded' }
  const header = session.requestHeader()
  if (!header) return missing
  const { provider, model } = header.config
  const item = {
    provider, model, seqs: [target.replacementSeq],
    content: originalContent(session, target.replacementSeq),
    summary: [{ type: 'text', text: LOCAL[engine.replyLanguage(session)].restored }],
  }
  const next = headerAfterSwitch(header, agent.model?.current())
  const policy = await engine.policyFor(agent, next, signal).catch(error => {
    // Going back is possible whatever the model can hold; it only gets too large at once.
    if (error?.code !== TOO_SMALL) throw error
    return { threshold: 0, compactsAt: null }
  })
  const events = await session.readEvents()
  signal.throwIfAborted()
  const copy = replay(ctx, markSeed(events, item))
  if (next !== header) engine.sizeUp(session, header)
  const now = engine.sizeUp(session, next)
  const after = engine.sizeUp(copy, next, { draft: true, like: session })
  const overThreshold = after.totalTokens >= policy.threshold
  if (preview) {
    return {
      possible: true, tokensNow: now.totalTokens, tokensAfter: after.totalTokens,
      rereadTokens: reread(after, events.length),
      // DSH goes by its own count.
      overThreshold, overCompaction: policy.compactsAt !== null && after.dshTokens >= policy.compactsAt,
    }
  }
  const commandId = `restore-${randomUUID()}`
  session.append('command/run', { name: 'curate-restore', commandId, args: '', source: { kind: 'self-curation' } })
  try {
    const [result] = replaceRanges({ session, meter: ctx.tokenMeter, items: [item], commandId })
    if (!result.ok) throw new Error(result.error)
    target.restored = { seq: result.replacementSeq, at: Date.now() }
  } catch (error) {
    session.append('command/done', { commandId, kind: 'error', text: String(error) })
    throw error
  }
  session.append('command/done', { commandId, kind: 'success', text: item.summary[0].text })
  await ctx.sessions.flush(session)
  if (overThreshold) await engine.hold(sessionId, after.totalTokens, policy.threshold)
  // It is done, whether or not the record can say so.
  await engine.records.save(record).catch(error => ctx.logger.warn(`self-curation: could not save the record: ${error.message}`))
  engine.emitChange(sessionId)
  return { sessionId }
}

/** Measure the cost and check availability of a zero-based mark. */
export async function previewRestore(input) {
  return run(input, true)
}

/** Put one original range back into its conversation, outside any turn. */
export async function restoreMark(input) {
  return run(input, false)
}
