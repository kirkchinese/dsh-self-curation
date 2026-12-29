/**
 * Undo one curation on a copy of the log, or restore one checkpoint in place.
 * Neither operation needs an archive: the original messages are still in the log.
 * @module restore
 */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { compactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { ROLE, originalMessages } from './archive.js'
import { carriers, notesWithout, withNotes } from './notes.js'
import { TOO_SMALL } from './policy.js'
import { headerAfterSwitch } from './route.js'
import { replaceRanges } from './transaction.js'
import { ARCHIVE, RESULT } from './prompts.js'

/** Render history as quoted material. Never promote reasoning or replay a tool call as an action. */
function originalContent(session, replacementSeq, lang) {
  const t = ARCHIVE[lang]
  const roles = ROLE[lang] ?? ROLE.zh
  const content = []
  const text = (value) => {
    if (content.at(-1)?.type === 'text') content.at(-1).text += value
    else content.push({ type: 'text', text: value })
  }
  text(RESULT[lang].restored)
  // The notes stay in front of the passage, unless they are outdated: before rc.5 every curation left its own.
  const notes = carriers(session).at(-1)
  if (notes?.seq === replacementSeq) text(`\n\n${notes.block}`)
  for (const { seq, message } of originalMessages(session, [{ seq: replacementSeq }])) {
    const role = message.role === 'user' && message.source.kind !== 'user' ? 'context' : message.role
    const failed = message.isError ? t.failed : ''
    text(`\n\n#${seq} ${roles[role]}${role === 'tool' ? ` ${message.toolCallId}${failed}` : ''}\n`)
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
          text(`\n${t.call} ${block.id}: ${block.name}(${block.arguments})`)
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

/**
 * Keep every coordinate, including ancestor seed markers. DSH requires a
 * replacement to cite *all* the nodes it shadows, including interior ones.
 * Thus a single forward pass also finds transitive dependencies. Remove the
 * corresponding brackets as units: even an unused summary must describe an
 * exact span at that point in replay (the V4 lifecycle check).
 */
function undoSeed(events, commandId) {
  const removed = new Set()
  const brackets = new Set()
  const commands = new Set([commandId])
  const later = new Set()
  const kept = new Set()
  const depends = seq => removed.has(seq)
  for (const event of events) {
    const { type, data, seq } = event
    if (type === 'compaction/summary' && (data.sourceCommandId === commandId || data.shadowedSeqs.some(depends))) {
      brackets.add(data.compactionId)
      if (data.sourceCommandId) commands.add(data.sourceCommandId)
      // DSH's automatic compactions have no command. An in-place restore
      // follows its checkpoint too but isn't another curation.
      if (data.sourceCommandId !== commandId && !data.sourceCommandId?.startsWith('restore-')) {
        later.add(data.sourceCommandId ?? data.compactionId)
      }
    }
    if (type === 'compaction/prune' && data.shadowedSeqs.some(depends)) removed.add(seq)
    if (event.surfaceOp?.op !== 'replace') continue
    const source = type === 'user/message' ? data.source : undefined
    if (event.sourceEventSeqs.some(depends) || brackets.has(source?.compactionId)) {
      removed.add(seq)
      if (source?.kind === 'compact-checkpoint') brackets.add(source.compactionId)
    } else if (source?.sourceCommandId) kept.add(source.sourceCommandId)
  }
  const first = Math.min(...removed)
  const seed = events.map(event => {
    const { type, data, seq, time } = event
    // What an answer cost after the curation says nothing about the context without it.
    if (type === 'assistant/message' && seq > first) {
      const { usage: _usage, ...rest } = data
      return { ...event, data: { ...rest, stream: data.stream.filter(item => (item.chunk ?? item).type !== 'usage') } }
    }
    const placeholder = () => ({ type: 'self-curation/undone', seq, time, data: {}, ignorable: true })
    if (removed.has(seq)) return placeholder()
    if (type.startsWith('compaction/') && (brackets.has(data.compactionId) || data.sourceCommandId === commandId)) return placeholder()
    if ((type === 'command/run' || type === 'command/done') && commands.has(data.commandId)) {
      // A later command may also own independent replacements; leave their row in place.
      if (!kept.has(data.commandId)) return placeholder()
    }
    if (type === 'image/offload' && data.targets.some(target => depends(target.seq))) {
      const targets = data.targets.filter(target => !depends(target.seq))
      return targets.length === 0 ? placeholder() : { ...event, data: { targets } }
    }
    return event
  })
  return { seed, laterCurations: later.size }
}

/** The same log with other notes in some of its replacements. The event before each of them holds its summary. */
function renewNotes(events, changes) {
  const out = [...events]
  for (const [seq, block] of changes) {
    const [{ data }, { data: message }] = events.slice(seq - 1, seq + 1)
    const { content, local } = withNotes(message.content, data.summary[0].text, block)
    out[seq - 1] = { ...events[seq - 1], data: { ...data, summary: [{ type: 'text', text: local }] } }
    out[seq] = { ...events[seq], data: { ...message, content } }
  }
  return out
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

/**
 * Assuming the pre-curation cache is still warm on the same route, only
 * new or changed nodes and their suffix need reading again. GPT subscription
 * keys include the session id, so a new conversation starts cold there.
 */
function reread(session, size, events, from, route, undo, renewed) {
  if (undo && (route.provider === 'codex-chatgpt' || /^gpt-/i.test(route.model))) return size.totalTokens
  // Images DSH has left out since then were still part of the cached prefix.
  const changed = new Set([...renewed.keys(), ...events.slice(from).flatMap(event => (event.type === 'image/offload' ? event.data.targets.map(target => target.seq) : []))])
  const start = size.nodes.findIndex(node => {
    if (changed.has(node.seq)) return true
    if (node.seq < from) return false
    // After compaction DSH often replaces its system head with the same
    // content under a new id. That alone does not break the cached prefix.
    let event = session.eventAt(node.seq)
    while (event.type === 'system/message' && event.seq >= from && event.surfaceOp?.op === 'replace') {
      const prior = session.eventAt(event.surfaceOp.startSeq)
      if (!isDeepStrictEqual(event.data.message.content, prior.data.message?.content)) return true
      event = prior
    }
    return event.seq >= from
  })
  return start < 0 ? 0 : size.nodes.slice(start).reduce((sum, node) => sum + node.tokens, 0)
}

/** Serialize against both turns and other maintenance, including another restore of the same record. */
function run(input, preview) {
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
  const marks = record.rounds.flatMap(round => round.applied ?? [])
  const all = [...marks, ...record.rounds.flatMap(round => round.notesMoved ?? [])]
  const undo = mark === undefined
  const target = marks[mark]
  if (undo ? record.undone : target?.restored) return { possible: false, reason: 'done' }
  const selected = undo ? all : [target]
  if (!selected.length || !selected.every(m => matches(session, m, record.commandId))) return missing
  if (!undo && !session.surface.nodes.includes(target.replacementSeq)) return { possible: false, reason: 'superseded' }
  const header = session.requestHeader()
  if (!header) return missing
  const { provider, model } = header.config
  const lang = record.lang ?? engine.roomLanguage(session)
  const item = undo ? undefined : {
    provider, model, seqs: [target.replacementSeq],
    content: originalContent(session, target.replacementSeq, lang),
    summary: [{ type: 'text', text: ARCHIVE[lang].restored }],
  }
  const next = headerAfterSwitch(header, agent.model?.current())
  const policy = await engine.policyFor(agent, next, signal).catch(error => {
    // Going back is possible whatever the model can hold; it only gets too large at once.
    if (error?.code !== TOO_SMALL) throw error
    return { threshold: 0, compactsAt: null }
  })
  const events = await session.readEvents()
  signal.throwIfAborted()
  let { seed, laterCurations } = undo ? undoSeed(events, record.commandId) : { seed: markSeed(events, item), laterCurations: 0 }
  let copy = replay(ctx, seed)
  const from = undo ? Math.min(...all.map(item => item.initialSeq ?? item.replacementSeq)) : events.length
  const renewed = undo ? notesWithout(session, copy, events, record.commandId, from) : new Map()
  if (renewed.size) {
    seed = renewNotes(seed, renewed)
    copy = replay(ctx, seed)
  }
  if (next !== header) engine.sizeUp(session, header)
  const now = engine.sizeUp(session, next)
  const after = engine.sizeUp(copy, next, { draft: true, like: undo ? undefined : session })
  const overThreshold = after.totalTokens >= policy.threshold
  if (preview) {
    return {
      possible: true, tokensNow: now.totalTokens, tokensAfter: after.totalTokens,
      rereadTokens: reread(copy, after, seed, from, next.config, undo, renewed), laterCurations,
      // DSH goes by its own count.
      overThreshold, overCompaction: policy.compactsAt !== null && after.dshTokens >= policy.compactsAt,
    }
  }
  if (undo) {
    const id = await createConversation(ctx, engine, agent, seed, after.totalTokens, policy.threshold, signal)
    record.undone = { sessionId: id, at: Date.now() }
  } else {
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
  }
  // It is done, whether or not the record can say so.
  await engine.records.save(record).catch(error => ctx.logger.warn(`self-curation: could not save the record: ${error.message}`))
  engine.emitChange(sessionId)
  return { sessionId: undo ? record.undone.sessionId : sessionId }
}

/** Like a DSH fork, but the edited prefix must be stored in full, never shared with the parent. */
async function createConversation(ctx, engine, agent, seed, tokens, threshold, signal) {
  const { session } = agent
  const { cwd } = session.header
  const presets = ctx.get('agentPresets')
  const current = presets?.presetForSession(session) ?? session.header.agentPreset
  const agentPreset = presets ? (await presets.resolve(current)).id : current
  const registry = ctx.get('workspaceRegistry')
  const workspace = registry?.list().find(w => w.sessionIds.includes(session.id)) ?? (cwd && await registry?.resolveByPath(cwd))
  const id = `session-${randomUUID()}`
  const automatic = await engine.choiceFor(session.id)
  // The new conversation goes on with what was chosen for this one. Give the
  // restored context the normal growth allowance before it can fire again.
  try {
    await engine.records.update(id, { automatic })
    await engine.hold(id, tokens, threshold)
    signal.throwIfAborted()
    const data = await ctx.get('sessionData').create(id, { cwd, agentPreset, isSeeded: true, delegationDepth: 0 }, {
      seed, inheritedEventCount: seed.length,
    })
    await ctx.get('agents').createFromData(data, {
      mode: 'create', agentOptions: agent.model?.current() ?? session.requestHeader().config,
      setup: async agentCtx => {
        installModelSelection(agentCtx)
        if (presets) await presets.mount(agentCtx, agentPreset)
      },
    })
  } catch (error) {
    await engine.records.forget(id)
    throw error
  }
  // It exists by now, and can be opened without its place in the sidebar.
  await workspace?.attachSession(id).catch(error => ctx.logger.warn(`self-curation: could not list the new conversation: ${error.message}`))
  return id
}

/** Measure the cost and check availability of a whole undo or a zero-based mark. */
export async function previewRestore(input) {
  return run(input, true)
}

/** Undo every round of a curation in a new conversation. */
export async function undoCuration(input) {
  return run({ ...input, mark: undefined }, false)
}

/** Put one original range back into its conversation, outside any turn. */
export async function restoreMark(input) {
  if (!Number.isSafeInteger(input.mark) || input.mark < 0) return { possible: false, reason: 'missing' }
  return run(input, false)
}
