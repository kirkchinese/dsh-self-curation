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
import { MESSAGES, buildInstruction, extractCommands, resumeNote, statusLine } from './protocol.js'
import { nodeBySeq, nodeText, rangeBySeq, renderIndex, renderNodes } from './snapshot.js'
import { activity, page, recall } from './history.js'
import { blocksText, fmtTokens, textTokens, toolCallsOf } from './text.js'

/** Smallest output allowance a room call is made with. */
export const MIN_OUTPUT_TOKENS = 8192
/** Tokens kept free against estimation error. */
export const SAFETY_TOKENS = 4096
/** Remaining-room fraction below which the model is told how much room is left. */
const WARN_FRACTION = 0.25
/** Tool results are never clipped below this many characters. */
const MIN_RESULT_CHARS = 1500
/** Most characters of a message that one `read` shows. */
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
function userInput(text) {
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
function execute(plan, view, command, max, learn, failed, step) {
  const { snapshot } = plan
  const m = MESSAGES[snapshot.lang]
  const lookup = args => {
    const result = recall(plan.session, args, snapshot.lang, true, failed)
    learn(`recall ${result.slice(0, 200)} ${result.length} ${args.lines ?? ''}`)
    return result
  }
  switch (command.op) {
    case 'index': return renderIndex(snapshot, view.folded)
    case 'find': return lookup({ ...command, find: command.find ?? command.query ?? command.text ?? '' })
    case 'recall': return lookup(command)
    case 'notes': {
      if (typeof command.text !== 'string' || !command.text.trim()) throw new Error('notes: text')
      if (!plan.notes) learn('notes')
      plan.writeNotes(Array.from(command.text.slice(0, NOTES_LIMIT * 2)).slice(0, NOTES_LIMIT).join(''))
      return m.noted
    }
    case 'view': {
      const show = (startIdx, endIdx) => {
        learn(`view ${startIdx}-${endIdx} ${command.lines ?? ''}`)
        return renderNodes(snapshot, startIdx, endIdx, view.folded)
      }
      const parts = (Array.isArray(command.segments) ? command.segments : []).map((id) => {
        const segment = snapshot.segmentById.get(String(id).trim().toUpperCase())
        if (segment === undefined) failed()
        return segment === undefined ? m.noSegment(id) : `${segment.id}（seq ${segment.span.low}–${segment.span.high}）：\n${show(segment.startIdx, segment.endIdx)}`
      })
      if (Number.isInteger(command.from_seq)) {
        const toSeq = Number.isInteger(command.to_seq) ? command.to_seq : command.from_seq
        const range = rangeBySeq(snapshot, command.from_seq, toSeq)
        if (!range) failed()
        parts.push(range === null ? m.readMissing(`${command.from_seq}–${toSeq}`) : show(range.startIdx, range.endIdx))
      }
      if (parts.length === 0) throw new Error(m.view)
      return page('', parts.join('\n\n').split('\n'), command.lines, snapshot.lang, false, max - 50, failed).replace(/^\n/, '')
    }
    case 'read': {
      if (!Number.isInteger(command.seq)) throw new Error(m.readNeedSeq)
      const node = nodeBySeq(snapshot, command.seq)
      if (command.lines != null || node?.seq !== command.seq || node.kind === 'checkpoint' || activity(plan.session).pruned.has(node.seq)) return lookup(command)
      const text = nodeText(node)
      const from = Number.isInteger(command.from) && command.from > 0 ? command.from : 0
      if (from > 0 && from >= text.length) throw new Error(m.readEnd(command.seq, text.length))
      const to = Math.min(text.length, from + Math.min(READ_CHARS, max - 300))
      learn(`read ${node.index} to ${to}`)
      return [m.readPart(command.seq, from, to, text.length), text.slice(from, to), ...(to < text.length ? [m.readOn(command.seq, to)] : [])].join('\n')
    }
    case 'mark':
      return plan.mark(command.actions, failed)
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
 * @param {boolean} [input.self] - it is also the model that goes on with the conversation.
 * @param {AbortSignal} input.signal - cancellation of the turn or task the room runs in; the round throws.
 * @param {AbortSignal} [input.stop] - a person ends the curation early; the round returns with its marks.
 * @param {number} input.round - round number.
 * @param {{ reason: string, applied: number, before: number } | null} input.continuation - set from round 2 on.
 * @param {boolean} input.manual - a person asked for it.
 * @param {string} [input.notes] - notes from the model, distinct from the person's request.
 * @param {import('./history.js').Checkpoint[]} [input.checkpoints] - checkpoints since the last curation.
 * @param {(notes: string) => void} [input.onNotes] - retain new notes even if this call is interrupted.
 * @param {string} [input.note] - what the person asked for, in their words.
 * @param {string | null} [input.archiveSample] - a path as long as this session's archive paths, for pricing; null when nothing is archived.
 * @param {(progress: object) => void} [input.onProgress] - live progress callback.
 * @returns {Promise<RoundResult>} the outcome; the plan holds every mark made, committed or not.
 */
export async function runRound({ ctx, session, header, snapshot, view, policy, config, route, self = true, signal, stop, round, continuation, manual, notes, fixedNotes, priorNotes, note, checkpoints = [], onNotes, archiveSample, onProgress }) {
  const lang = snapshot.lang
  const m = MESSAGES[lang]
  const sameRoute = header.config.provider === route.provider && header.config.model === route.model
  const plan = new CurationPlan({ session, snapshot, policy, self, notes, fixedNotes, priorNotes, checkpoints, archiveSample })
  const returnOnFull = config.roomFull === 'return'
  const requestSignal = stop === undefined ? signal : AbortSignal.any([signal, stop])
  const tools = header.tools === undefined ? undefined : [...header.tools]
  const useTool = tools?.some(tool => tool.name === 'curate_context')
  const minOutput = Math.min(MIN_OUTPUT_TOKENS, config.maxOutputTokens)

  const makeInstruction = (room, used, step) => buildInstruction({
    snapshot, view, policy, room, round, continuation, manual, note, returnOnFull, archived: archiveSample !== null,
    useTool, checkpoints, notes: plan.notes,
    status: statusLine({ lang, round, step, used, window: windowSize, projected: plan.projectedTotal(), before: plan.totalBefore }),
  })
  // Two passes: the instruction quotes the room, and the room depends on the instruction's size.
  let windowSize = policy.window
  const draft = makeInstruction(policy.window - view.tokens, view.tokens, 1)
  let coreBase = view.tokens + textTokens(draft)
  if (config.testRoomTokens > 0) windowSize = Math.min(policy.window, coreBase + config.testRoomTokens)
  const initialRoom = windowSize - coreBase - SAFETY_TOKENS
  const instruction = makeInstruction(initialRoom, coreBase, 1)
  coreBase = view.tokens + textTokens(instruction)

  const conversation = [userInput(instruction)]
  const transcript = [{ role: 'instruction', round, text: instruction, window: windowSize, initialRoom, folded: view.foldedInfo }]
  const usage = {}
  let steps = 0
  let restarts = 0
  let promptEstimate = coreBase
  let atBase = true
  let baseMeasured = false
  let warned = false
  let idleSteps = 0
  let emptyAskedAt = continuation?.allowEmpty ? 0 : undefined
  /** What `view` and `read` have shown since the scratch was last cleared. */
  const seen = new Set()
  /** @type {number | undefined} */
  let forcedCap

  const finish = (end, error) => ({ plan, notes: plan.notes, committed: plan.committed, end, steps, restarts, transcript, usage, window: windowSize, initialRoom, ...(error === undefined ? {} : { error }) })

  /** Clear the scratch exchanges and resume from the base plus the current plan. */
  const restart = (reason) => {
    if (restarts >= config.maxRestarts) return false
    restarts += 1
    const note = resumeNote(lang, plan.preview(), plan.marks.length, restarts)
    const resumed = makeInstruction(initialRoom, coreBase, steps + 1)
    conversation.length = 0
    conversation.push(userInput(`${resumed}\n\n${note}`))
    promptEstimate = coreBase + textTokens(resumed) - textTokens(instruction) + textTokens(note) + 2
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
    const options = {
      provider: route.provider,
      model: route.model,
      ...(sameRoute && header.config.reasoningEffort !== undefined ? { reasoningEffort: header.config.reasoningEffort } : {}),
      messages: [...view.replayMessages, ...conversation],
      ...(tools === undefined ? {} : { tools }),
      toolHistory: session.toolHistory(),
      maxTokens,
      sessionId: session.id,
      purpose: ROOM_PURPOSE,
      signal: requestSignal,
    }
    for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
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

    const blocks = assembler.blocks()
    const text = blocksText(blocks)
    const calls = toolCallsOf(blocks)
    const { groups, skipped } = extractCommands(blocks)
    const commands = groups.flatMap(group => group.commands)
    transcript.push({
      role: 'assistant',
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
      else if (!parsed.ok) { failed(); result = m.badJson(parsed.error) }
      else if (done && (failures.size || !plan.marks.length && (emptyAskedAt === undefined || emptyAskedAt === steps))) {
        // A second done must come in a later reply, after the model has seen the results.
        const problems = [...failures].join(', ')
        const total = fmtTokens(plan.totalBefore)
        if (!plan.marks.length) { emptyAskedAt = steps; plan.confirmedEmpty = true }
        result = problems ? (lang === 'en' ? `Commands ${problems} failed. Check the results and send done again.` : `指令 ${problems} 没有成功，暂不完成。请看过结果后再发 done。`)
          : lang === 'en' ? `There are no marks. The context will not shrink (${total} → ${total}). Use mark to free space, or send done again to leave it unchanged.`
            : `还没有任何标记，上下文不会变小（${total} → ${total}）。要腾空间就用 mark；确定不用整理，再发一次 done。`
        learn(`confirm ${problems}`)
      } else {
        try {
          result = execute(plan, view, parsed.command, max, learn, failed, steps)
          if (done && !plan.committed) learn('confirm growth')
          if (parsed.command.op === 'notes' && plan.notes) onNotes?.(plan.notes)
        } catch (error) {
          failed()
          result = `${lang === 'en' ? 'failed' : '失败'}：${error instanceof Error ? error.message : String(error)}`
        }
      }
      result = clipResult(`${position + 1}. ${parsed.ok ? parsed.command.op : '?'} → ${result}`, max, m.clipped)
      budget -= textTokens(result) + 16
      results.set(parsed, result)
    }
    for (const { call, commands: batch } of groups) {
      if (!call) {
        lines.push(...batch.map(parsed => results.get(parsed)))
        continue
      }
      const hint = useTool ? (lang === 'zh' ? '这个调用没有执行。整理时请用 curate_context 的 commands 下指令，或用 recall_context 查原文。' : 'This call did not run. Use curate_context with commands, or recall_context for originals.') : m.toolCall
      const response = batch.length ? batch.map(parsed => results.get(parsed)).join('\n\n') : hint
      const isError = !batch.length || batch.every(parsed => !parsed.ok)
      conversation.push(createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: response }], isError }))
      transcript.push({ role: 'tool', step: steps, callId: call.id, text: response, isError })
      nextEstimate += textTokens(response) + 16
    }
    if (plan.committed) {
      transcript.push({ role: 'results', step: steps, text: lines.join('\n\n') })
      break
    }

    if (skipped > 0) lines.push(m.skipped(skipped))
    if (round === 1 && steps === 1 && !plan.notes) lines.push(useTool ? (lang === 'zh' ? '还没写要点，记得写在 notes 里。' : 'No notes yet. Put them in notes.') : m.askNotes)
    if (end.kind === 'max-tokens') lines.push(m.truncated)
    else if (commands.length === 0) lines.push(useTool ? (lang === 'zh' ? '请用 curate_context 的 commands 给出指令。' : 'Send commands with curate_context.') : m.noCommand)
    // A model that keeps answering without getting anywhere would otherwise
    // spend every step and round on a context this large.
    idleSteps = learned || plan.revision !== revision ? 0 : idleSteps + 1
    if (idleSteps >= MAX_IDLE_STEPS) {
      transcript.push({ role: 'results', step: steps, text: lines.join('\n\n') })
      return finish('stalled')
    }
    if (idleSteps === MAX_IDLE_STEPS - 1) lines.push(m.idle)
    let body = `${m.results}\n${lines.join('\n\n')}`
    nextEstimate += textTokens(body) + 16
    const remaining = windowSize - nextEstimate - SAFETY_TOKENS
    if (!warned && remaining < initialRoom * WARN_FRACTION) {
      warned = true
      body += `\n\n${m.lowRoom(remaining, returnOnFull)}`
    }
    const status = statusLine({ lang, round, step: steps + 1, used: nextEstimate, window: windowSize, projected: plan.projectedTotal(), before: plan.totalBefore })
    body += `\n\n${status}`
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
 */
