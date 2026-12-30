/**
 * One round in the curation room: the conversation's own model sees its whole
 * context (or the folded view of it) followed by the room instruction, and
 * edits a curation plan with `<curate>` commands until it returns done or the
 * round ends. The request keeps the conversation's exact prefix: same system
 * prompt, same tool declarations, same tool history; nothing is added to the
 * tool list. Nothing here writes to the session; the caller applies the plan.
 *
 * The round keeps its own room account. Its base is the context plus the
 * instruction; everything after that is scratch work whose outcome lives in
 * the plan. When the next call would not fit, or the provider reports a
 * context overflow, the scratch is cleared and the round resumes from the
 * base plus the current plan: no mark is lost and the base stays identical,
 * so the prompt cache still applies.
 * @module room
 */

import {
  BlockAssembler,
  CONTEXT_WINDOW_EXCEEDED_CODE,
  LlmError,
  createAssistantMessage,
  createToolResultMessage,
} from '@deepseek-ai/dsh-llm'
import { CurationPlan } from './plan.js'
import { NOTES_LIMIT } from './model-request.js'
import { bareNotes, isRemark, notesIn } from './notes.js'
import { extractCommands } from './protocol.js'
import { INDEX, INSTRUCTION, PLAN, REPLY, ROOM, curationLine, instruction } from './prompts.js'
import { nodeBySeq, nodeText, rangeBySeq, renderIndex, renderNodes } from './snapshot.js'
import { PAGE_BYTES, activity, page, recall } from './history.js'
import { blocksText, firstChars, fmtCompact, oneLine, seqRange, textTokens, toolCallsOf } from './text.js'

/** The beginning and the end of a long message, without cut table rows: what is asked for stands in one of them. */
function excerpt(text) {
  if (text.length <= 2000) return text
  const head = text.slice(0, 700).replace(/\n[^\n]{0,200}$/, '')
  const tail = text.slice(-300).replace(/^[^\n]{0,200}\n/, '')
  return [head, INSTRUCTION.cut(text.length - head.length - tail.length), tail].join('\n')
}

const WRITING = new Set(['add', 'capture', 'create', 'record', 'remember', 'save', 'store', 'update', 'write'])

/**
 * Whether the conversation has a long-term memory that the model writes itself: a tool for it, going by the words of
 * its name (`memory`, `memory_save`, `add_memories`), or the rules for a directory with a MEMORY.md. Subagents leave
 * the writing to the conversation that started them.
 */
function hasMemory({ nodes, session }, tools = []) {
  if (session.header?.origin === 'subagent') return false
  return tools.some(({ name }) => {
    const words = name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/)
    return words.some(word => word === 'memory' || word === 'memories') && (words.length === 1 || words.some(word => WRITING.has(word)))
  }) || nodes.some(({ kind, message }) => (kind === 'system' || kind === 'developer' || kind === 'context') && /\bMEMORY\.md\b/.test(blocksText(message.content)))
}

/** Collect the snapshot data without changing the cached conversation prefix. */
function buildInstruction({ plan, view, successor, led, automatic, round, continuation, trigger, note, ahead, returnOnFull, archived, useTool, memory, status }) {
  const { snapshot, policy, newNotes, priorNotes, carrier, fixedNotes, checkpoints } = plan
  const { segments, boundary } = snapshot
  const goesOnIn = successor?.window ?? policy.window
  const points = checkpoints.filter(p => p.notes || p.title).map(p => `#${p.number} ${p.title}\n${p.notes || ''}`).join('\n')
  return instruction({
    status, total: plan.totalBefore, constant: plan.fixedTokens, window: policy.window, incoming: policy.incomingTokens > 0, ahead: excerpt(ahead),
    auto: automatic ? policy.threshold : undefined, fit: plan.totalBefore >= goesOnIn ? goesOnIn : undefined, dsh: policy.compactsAt ?? null, successor, led, trigger, wish: note || undefined,
    notes: newNotes, earlier: priorNotes?.earlier && carrier ? notesIn(blocksText(carrier.message.content))?.block.split('\n')[0] : undefined, asOf: newNotes && plan.writtenAt ? plan.notesTime : undefined, fixed: !!fixedNotes, points: points.slice(-16000) || undefined,
    again: continuation ? { ...continuation, round } : null, removed: boundary >= 0, memory,
    images: snapshot.nodes.some(({ locked, message }) => !locked && message?.content.some(({ type }) => type === 'image')),
    originals: plan.canRecall ? 'recall' : archived ? 'archive' : 'log', useTool, returnOnFull,
    segments: segments.length, index: renderIndex(snapshot, view.folded),
    folded: view.foldedInfo.map(info => INDEX.foldItem(info.seq, fmtCompact(info.tokens))).join(INDEX.separator) || undefined,
  })
}

/** Smallest output allowance a room call is made with. */
export const MIN_OUTPUT_TOKENS = 8192
/** Tokens kept free against estimation error. */
export const SAFETY_TOKENS = 4096
/** Remaining-room fraction below which the model is told how much room is left. */
const WARN_FRACTION = 0.25
/** Tool results are never clipped below this many characters. */
const MIN_RESULT_CHARS = 1500
/** What one `read` shows of a message, in characters. */
const READ_CHARS = 12_000
/** Steps in a row that change no mark and show nothing new before the round ends. */
export const MAX_IDLE_STEPS = 3
/**
 * Purpose every room request names. The room is the conversation's own model
 * reading its own context, not a compaction call: under `compaction`, provider
 * plugins may compact the context on the server before the model sees it, or
 * send the request to another model. With no purpose at all, plugins would
 * treat the request as a turn of the conversation and could resume or stop it.
 */
export const ROOM_PURPOSE = 'self-curation'

/**
 * Prompt size of one call from provider usage, whose counts are disjoint.
 * @param {any} usage - provider usage of one call.
 * @returns {number | undefined} prompt tokens, or undefined without usage.
 */
function promptTokensOf(usage) {
  if (usage === undefined || usage === null) return undefined
  const prompt = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  return prompt > 0 ? prompt : undefined
}

/**
 * A request-only user input (no durable identity), as compaction-basic uses.
 * @param {string} text - message text.
 * @returns {{ role: 'user', content: { type: 'text', text: string }[] }} the input.
 */
export function userInput(text) {
  return Object.freeze({ role: 'user', content: Object.freeze([Object.freeze({ type: 'text', text })]) })
}

/**
 * Add one call's usage into a running total.
 * @param {Record<string, number>} total - running totals, mutated.
 * @param {Record<string, unknown> | undefined} usage - provider usage of one call.
 */
export function addUsage(total, usage) {
  if (usage === undefined || usage === null) return
  for (const [key, value] of Object.entries(usage)) {
    if (typeof value === 'number') total[key] = (total[key] ?? 0) + value
  }
}

/**
 * Cut a result to at most `max` characters at a line boundary, with a note.
 * @param {string} text - the full result.
 * @param {number} max - character budget, note included.
 * @param {string} note - appended when cut.
 * @returns {string} the result, clipped when it was longer than the budget.
 */
function clipResult(text, max, note) {
  if (text.length <= max) return text
  const room = Math.max(0, max - note.length - 1)
  const cut = text.lastIndexOf('\n', room)
  return `${text.slice(0, cut > room / 2 ? cut : room)}\n${note}`
}

/**
 * Execute one command against the plan.
 * @param {CurationPlan} plan - the plan being edited.
 * @param {{ folded: Set<number> }} view - the room's view.
 * @param {any} command - one parsed command.
 * @param {number} max - characters a result may have.
 * @param {(what: string) => void} learn - told what part of the context is shown.
 * @returns {string} the result text.
 * @throws {Error} with a message for the model when the command cannot run.
 */
function execute(plan, view, command, max, learn, failed, step, number) {
  const { snapshot } = plan
  const m = ROOM
  // Three times as much while there is plenty of space: another step costs a pass over the whole context.
  const size = usual => Math.floor(Math.min(usual * 3, Math.max(usual, max / 4), max - 300))
  const lookup = args => {
    const visible = new Set(snapshot.nodes.filter(node => !view.folded.has(node.index)).map(node => node.seq))
    const result = recall(plan.session, args, visible, failed, size(PAGE_BYTES))
    learn(`recall ${result.slice(0, 200)} ${result.length} ${args.lines ?? ''}`)
    return result
  }
  switch (command.op) {
    case 'index': return renderIndex(snapshot, view.folded)
    case 'find': return lookup({ ...command, find: command.find ?? command.query ?? command.text ?? '' })
    case 'recall': return lookup(command)
    case 'notes': {
      const given = typeof command.text === 'string' ? bareNotes(command.text) : ''
      if (!given.trim()) throw new Error(m.badNotes)
      const text = firstChars(given, NOTES_LIMIT)
      const before = plan.ownNotes.length
      if (isRemark(text, plan.ownNotes) && command.replace !== true) return m.shorter(before, text.length)
      if (!plan.newNotes) learn('notes')
      plan.writeNotes(text)
      const rest = given.slice(text.length)
      return [before && plan.ownNotes.length !== before ? m.renoted(before, plan.ownNotes.length) : m.noted, rest.trim() && REPLY.cut(NOTES_LIMIT, oneLine(rest, 60))].filter(Boolean).join(' ')
    }
    case 'view': {
      const show = (startIdx, endIdx) => {
        learn(`view ${startIdx}-${endIdx} ${command.lines ?? ''}`)
        return renderNodes(snapshot, startIdx, endIdx, view.folded)
      }
      const parts = (Array.isArray(command.segments) ? command.segments : []).map((id) => {
        const segment = snapshot.segmentById.get(String(id).trim().toUpperCase())
        if (segment === undefined) failed()
        return segment === undefined ? PLAN.noSegment(id) : `${segment.id} (seq ${seqRange(segment.span.low, segment.span.high)})${INDEX.colon}\n${show(segment.startIdx, segment.endIdx)}`
      })
      if (Number.isInteger(command.from_seq)) {
        const toSeq = Number.isInteger(command.to_seq) ? command.to_seq : command.from_seq
        const range = rangeBySeq(snapshot, command.from_seq, toSeq)
        if (!range) failed()
        parts.push(range === null ? m.notInContext(seqRange(command.from_seq, toSeq)) : show(range.startIdx, range.endIdx))
      }
      if (parts.length === 0) throw new Error(m.viewRange)
      return page('', parts.join('\n\n').split('\n'), command.lines, false, Math.min(PAGE_BYTES, max - 50), failed).replace(/^\n/, '')
    }
    case 'read': {
      if (!Number.isInteger(command.seq)) throw new Error(m.readSeq)
      const node = nodeBySeq(snapshot, command.seq)
      // An earlier summary stands for its originals, unless it is shown folded: then its own text is what is missing.
      const folded = node?.kind === 'checkpoint' && view.folded.has(node.index)
      if (node?.seq !== command.seq || !folded && (command.lines != null || node.kind === 'checkpoint') || activity(plan.session).pruned.has(node.seq)) return lookup(command)
      const text = nodeText(node)
      if (command.lines != null) {
        learn(`read ${node.index} lines ${command.lines}`)
        return page(`seq ${command.seq}`, text.split('\n'), command.lines, true, size(PAGE_BYTES), failed)
      }
      const from = Number.isInteger(command.from) && command.from > 0 ? command.from : 0
      if (from > 0 && from >= text.length) throw new Error(m.readEnd(command.seq, text.length))
      const to = Math.min(text.length, from + size(READ_CHARS))
      learn(`read ${node.index} to ${to}`)
      const head = from === 0 && to === text.length ? m.readAll(command.seq) : m.readPart(command.seq, from, to, text.length)
      return [head, text.slice(from, to), ...(to < text.length ? [m.readOn(command.seq, to)] : [])].join('\n')
    }
    case 'mark':
      return `\n${plan.mark(command.actions, failed, `${number}.`)}`
    case 'preview':
      return plan.preview()
    case 'done':
    case 'commit':
      return plan.done(step)
    default:
      throw new Error(m.badOp)
  }
}

/**
 * Run one round.
 * @param {object} input - round inputs.
 * @param {any} input.ctx - plugin context providing `llm`.
 * @param {any} input.session - the agent-owned Session (read only).
 * @param {any} input.header - latest durable request header.
 * @param {import('./snapshot.js').Snapshot} input.snapshot - round snapshot.
 * @param {{ folded: Set<number>, foldedInfo: any[], replayMessages: any[], tokens: number }} input.view - the room's view.
 * @param {{ window: number, threshold: number, compactsAt: number | null, incomingTokens?: number }} input.policy - thresholds for this round.
 * @param {{ maxSteps: number, maxOutputTokens: number, maxRestarts: number, testRoomTokens: number, roomFull: string }} input.config - curation config.
 * @param {{ provider: string, model: string }} input.route - model that curates.
 * @param {{ model: string, window: number, switched: boolean }} [input.successor] - the model that goes on with the conversation, when that is another one; `switched` when `route` has led it until now.
 * @param {boolean} [input.automatic] - curations of this conversation start by themselves.
 * @param {AbortSignal} input.signal - cancellation of the turn or task the room runs in; the round throws.
 * @param {AbortSignal} [input.stop] - a person ends the curation early; the round returns with its marks.
 * @param {number} input.round - round number.
 * @param {{ reason: string, applied: number, before: number } | null} input.continuation - set from round 2 on.
 * @param {'model' | 'manual' | 'pressure' | 'idle'} input.trigger - what started the curation.
 * @param {string} [input.notes] - notes from the model, distinct from the person's request.
 * @param {number} [input.writtenAt] - when these were written, if that was before the curation.
 * @param {import('./history.js').Checkpoint[]} [input.checkpoints] - checkpoints since the last curation.
 * @param {(notes: string) => void} [input.onNotes] - retain new notes even if this call is interrupted.
 * @param {string} [input.note] - what the person asked for, in their words.
 * @param {string} [input.ahead] - the message that the conversation goes on with.
 * @param {string | null} [input.archiveSample] - a path as long as this session's archive paths, for pricing; null when nothing is archived.
 * @param {(progress: object) => void} [input.onProgress] - live progress callback.
 * @returns {Promise<RoundResult>} the outcome; the plan holds every mark made, committed or not.
 */
export async function runRound({ ctx, session, header, snapshot, view, policy, config, route, successor, automatic = true, signal, stop, round, continuation, trigger, notes, fixedNotes, writtenAt, priorNotes, note, ahead = '', checkpoints = [], onNotes, archiveSample, onProgress }) {
  const m = ROOM
  const sameRoute = header.config.provider === route.provider && header.config.model === route.model
  const plan = new CurationPlan({ session, snapshot, policy, self: successor === undefined, notes, fixedNotes, writtenAt, priorNotes, checkpoints, archiveSample })
  const returnOnFull = config.roomFull === 'return'
  const requestSignal = stop === undefined ? signal : AbortSignal.any([signal, stop])
  const tools = header.tools === undefined ? undefined : [...header.tools]
  const useTool = tools?.some(tool => tool.name === 'curate_context')
  const memory = hasMemory(snapshot, tools)
  const minOutput = Math.min(MIN_OUTPUT_TOKENS, config.maxOutputTokens)

  const makeInstruction = (left, step) => buildInstruction({
    plan, view, successor, led: sameRoute, automatic, round, continuation, trigger, note, ahead, returnOnFull, archived: archiveSample !== null, useTool, memory,
    status: curationLine({ round, step, left, after: plan.projectedTotal(), before: plan.totalBefore }),
  })
  // Two passes: the instruction quotes the room, and the room depends on the instruction's size.
  let windowSize = policy.window
  const draft = makeInstruction(policy.window - view.tokens - SAFETY_TOKENS, 1)
  let coreBase = view.tokens + textTokens(draft)
  if (config.testRoomTokens > 0) windowSize = Math.min(policy.window, coreBase + config.testRoomTokens)
  const initialRoom = windowSize - coreBase - SAFETY_TOKENS
  const opening = makeInstruction(initialRoom, 1)
  coreBase = view.tokens + textTokens(opening)

  const conversation = [userInput(opening)]
  // What it comes to for this model. The room is planned with `textTokens`, which never counts too little.
  const instructionTokens = snapshot.estimate(conversation[0])
  const transcript = [{ role: 'instruction', round, text: opening, window: windowSize, initialRoom, folded: view.foldedInfo }]
  const usage = {}
  let steps = 0
  let restarts = 0
  let promptEstimate = coreBase
  let atBase = true
  let baseMeasured = false
  let warned = false
  let idleSteps = 0
  /** The most this round needed beyond the conversation, instruction included, by the usage the provider reported. */
  let spaceUsed = 0
  let emptyAskedAt = continuation?.allowEmpty ? 0 : undefined
  /** What `view` and `read` have shown since the scratch was last cleared. */
  const seen = new Set()
  /** @type {number | undefined} */
  let forcedCap

  const options = {
    provider: route.provider,
    model: route.model,
    ...(sameRoute && header.config.reasoningEffort !== undefined ? { reasoningEffort: header.config.reasoningEffort } : {}),
    ...(tools === undefined ? {} : { tools }),
    toolHistory: session.toolHistory(),
    sessionId: session.id,
    purpose: ROOM_PURPOSE,
    maxTokens: config.maxOutputTokens,
  }
  const messages = () => [...view.replayMessages, ...conversation]
  /** The next request, as far as it goes: the space that is left also limits what can still be said. */
  const scene = () => ({ ...options, messages: messages(), maxTokens: Math.max(1024, Math.min(config.maxOutputTokens, windowSize - promptEstimate - SAFETY_TOKENS)) })
  const finish = (end, error) => ({ scene: scene(), plan, notes: plan.newNotes, committed: plan.committed, end, steps, restarts, transcript, usage, window: windowSize, initialRoom, instructionTokens, spaceUsed, ...(error === undefined ? {} : { error }) })

  /** Clear the scratch exchanges and resume from the base plus the current plan. */
  const restart = (reason) => {
    if (restarts >= config.maxRestarts) return false
    restarts += 1
    const note = `${m.resumed(restarts, plan.marks.length)}\n${plan.preview()}`
    const resumed = makeInstruction(initialRoom - textTokens(note) - 2, steps + 1)
    conversation.length = 0
    conversation.push(userInput(`${resumed}\n\n${note}`))
    promptEstimate = coreBase + textTokens(resumed) - textTokens(opening) + textTokens(note) + 2
    atBase = true
    warned = false
    seen.clear()
    transcript.push({ role: 'restart', reason, afterStep: steps, marks: plan.marks.length, text: note })
    return true
  }

  try {
  while (!plan.committed && steps < config.maxSteps) {
    signal.throwIfAborted()
    if (stop?.aborted) return finish('stopped')
    const room = windowSize - promptEstimate - SAFETY_TOKENS
    if (forcedCap === undefined && room < minOutput) {
      if (atBase) return finish('no-room')
      if (returnOnFull) return finish('return')
      if (!restart('room')) return finish('restarts')
      continue
    }
    const maxTokens = forcedCap ?? Math.min(config.maxOutputTokens, room)
    forcedCap = undefined
    steps += 1
    onProgress?.({ round, step: steps, used: promptEstimate, window: windowSize, marks: plan.marks.length, projected: plan.projectedTotal() })

    const assembler = new BlockAssembler()
    const started = Date.now()
    for await (const chunk of ctx.llm.stream({ ...options, messages: messages(), maxTokens, signal: requestSignal })) assembler.push(chunk)
    const end = assembler.finish

    if (end.kind === 'error' && end.failure?.code === CONTEXT_WINDOW_EXCEEDED_CODE) {
      transcript.push({ role: 'overflow', step: steps, promptEstimate, maxTokens })
      if (!atBase) {
        if (returnOnFull) return finish('return')
        if (!restart('overflow')) return finish('restarts')
        continue
      }
      if (maxTokens > minOutput) {
        forcedCap = minOutput
        continue
      }
      return finish('no-room')
    }
    if (end.kind === 'error' || end.kind === 'aborted') throw LlmError.fromFailure(end.failure)
    addUsage(usage, assembler.usage)

    const actualPrompt = promptTokensOf(assembler.usage)
    if (atBase && restarts === 0 && !baseMeasured && actualPrompt !== undefined) {
      coreBase = actualPrompt
      baseMeasured = true
    }
    if (baseMeasured && actualPrompt !== undefined) spaceUsed = Math.max(spaceUsed, instructionTokens + actualPrompt + (assembler.usage.outputTokens ?? 0) - coreBase)

    const blocks = assembler.blocks()
    const text = blocksText(blocks)
    const calls = toolCallsOf(blocks)
    const { groups, skipped } = extractCommands(blocks)
    const commands = groups.flatMap(group => group.commands)
    transcript.push({
      role: 'assistant',
      durationMs: Date.now() - started,
      step: steps,
      finish: end.kind,
      maxTokens,
      reasoning: blocksText(blocks.filter(block => block.type === 'reasoning'), { reasoning: true }),
      text,
      calls: calls.map(call => ({ name: call.name, arguments: call.arguments })),
      usage: assembler.usage,
    })
    if (blocks.length > 0) {
      const replayState = assembler.replayState
      conversation.push(createAssistantMessage({
        content: blocks,
        source: { provider: route.provider, model: route.model, ...(replayState === undefined ? {} : { replayState }) },
      }))
    }
    let nextEstimate = (actualPrompt ?? promptEstimate) + (assembler.usage?.outputTokens ?? textTokens(JSON.stringify(blocks)))
    atBase = false

    // Results must leave the next call its minimum output allowance; estimates are in characters.
    let budget = windowSize - nextEstimate - SAFETY_TOKENS - minOutput - 16 * (commands.length + calls.length) - 512
    const lines = []
    const notices = []
    const revision = plan.revision
    let learned = false
    const learn = (what) => {
      learned ||= !seen.has(what)
      seen.add(what)
    }
    const results = new Map()
    const failures = new Set()
    const unsupported = new Map()
    let offset = 0
    for (const group of groups) {
      if (!group.commands.length && group.call) unsupported.set(offset, group.call.name)
      offset += group.commands.length
    }
    for (const [position, parsed] of commands.entries()) {
      if (unsupported.has(position)) failures.add(unsupported.get(position))
      const max = Math.max(MIN_RESULT_CHARS, budget)
      const failed = action => failures.add(`${position + 1}${action ? `.${action}` : ''}`)
      const done = parsed.ok && ['done', 'commit'].includes(parsed.command.op)
      let result
      if (plan.committed) result = m.afterDone
      else if (!parsed.ok) {
        failed()
        result = parsed.reason === 'badCommand' ? m.badCommand : parsed.reason === 'missingClose' ? m.missingClose(parsed.tag) : m.badJson(parsed.error)
      } else if (done && (failures.size || !plan.marks.length && (emptyAskedAt === undefined || emptyAskedAt === steps))) {
        // A second done must come in a later reply, after the model has seen the results.
        const problems = [...failures].join(INDEX.separator)
        const total = fmtCompact(plan.totalBefore)
        if (!plan.marks.length) { emptyAskedAt = steps; plan.confirmedEmpty = true }
        result = problems ? m.doneFailed(problems) : m.doneEmpty(total, plan.notesUpdates().length > 0)
        learn(`confirm ${problems}`)
      } else {
        try {
          result = execute(plan, view, parsed.command, max, learn, failed, steps, position + 1)
          if (done && !plan.committed) learn('confirm growth')
          if (parsed.command.op === 'notes' && plan.newNotes) onNotes?.(plan.newNotes)
        } catch (error) {
          failed()
          result = m.failed(error instanceof Error ? error.message : String(error))
        }
      }
      result = clipResult(`${position + 1}. ${parsed.ok ? parsed.command.op : '?'} →${result.startsWith('\n') ? '' : ' '}${result}`, max, m.clipped)
      budget -= textTokens(result) + 16
      results.set(parsed, result)
    }
    for (const { call, commands: batch } of groups) {
      if (!call) {
        lines.push(...batch.map(parsed => results.get(parsed)))
        continue
      }
      const hint = useTool ? m.otherTool : m.anyTool
      const response = batch.length ? batch.map(parsed => results.get(parsed)).join('\n\n') : hint
      const isError = !batch.length || batch.every(parsed => !parsed.ok)
      conversation.push(createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: response }], isError }))
      transcript.push({ role: 'tool', step: steps, callId: call.id, text: response, isError })
      nextEstimate += textTokens(response) + 16
    }
    promptEstimate = nextEstimate
    if (plan.committed) {
      if (lines.length) conversation.push(userInput(lines.join('\n\n')))
      transcript.push({ role: 'results', step: steps, text: lines.join('\n\n') })
      break
    }

    if (skipped > 0) notices.push(m.skipped(skipped))
    if (round === 1 && steps === 1 && !plan.newNotes) notices.push(plan.notesKept ? m.oldNotes(plan.notesTime) : useTool ? m.noNotesTool : m.noNotesText)
    if (end.kind === 'max-tokens') notices.push(m.truncated)
    else if (commands.length === 0) notices.push(useTool ? m.noCommandTool : m.noCommandText)
    // A model that keeps answering without getting anywhere would otherwise
    // spend every step and round on a context this large.
    idleSteps = learned || plan.revision !== revision ? 0 : idleSteps + 1
    if (idleSteps >= MAX_IDLE_STEPS) {
      const text = [...lines, ...notices].join('\n\n')
      conversation.push(userInput(text))
      transcript.push({ role: 'results', step: steps, text })
      return finish('stalled')
    }
    if (idleSteps === MAX_IDLE_STEPS - 1) notices.push(m.idle)
    // The results of tool calls have been returned to the calls; only commands in the text are answered here.
    let body = [...(lines.length ? [`${m.results}\n${lines.join('\n\n')}`] : []), ...notices].join('\n\n')
    nextEstimate += textTokens(body) + 16
    const remaining = windowSize - nextEstimate - SAFETY_TOKENS
    if (!warned && remaining < initialRoom * WARN_FRACTION) {
      warned = true
      body += `${body && '\n\n'}${m.low(fmtCompact(Math.max(0, remaining)), returnOnFull)}`
    }
    const status = curationLine({ round, step: steps + 1, left: remaining, after: plan.projectedTotal(), before: plan.totalBefore })
    body += `${body && '\n\n'}${status}`
    nextEstimate += textTokens(status) + 2
    conversation.push(userInput(body))
    transcript.push({ role: 'results', step: steps, text: body })
    promptEstimate = nextEstimate
  }
  } catch (error) {
    // A cancelled turn ends the room; a stop, or any other failure (network,
    // provider), ends only this round, and the caller applies the marks made so far.
    if (signal.aborted) throw error
    if (stop?.aborted) return finish('stopped')
    const message = error instanceof Error ? error.message : String(error)
    transcript.push({ role: 'error', step: steps, error: message })
    return finish('error', message)
  }

  return finish(plan.committed ? 'done' : 'steps')
}

/**
 * @typedef {object} RoundResult
 * @property {object} scene - the next request, without a cancellation signal.
 * @property {CurationPlan} plan - every mark made in the round.
 * @property {boolean} committed - the model returned done.
 * @property {'done'|'steps'|'stalled'|'stopped'|'restarts'|'return'|'no-room'|'error'} end - why the round ended.
 * @property {string} [notes] - notes for the next round and the record.
 * @property {string} [error] - the failure, when `end` is 'error'.
 * @property {number} steps - model calls made.
 * @property {number} restarts - times the scratch was cleared.
 * @property {any[]} transcript - the round's dialogue, for the record.
 * @property {Record<string, number>} usage - summed provider usage.
 * @property {number} window - the window the round worked in.
 * @property {number} initialRoom - room beyond the base at the start.
 * @property {number} instructionTokens - size of the instruction, which the base includes.
 * @property {number} spaceUsed - the most that was in use beyond the conversation, instruction included.
 */
