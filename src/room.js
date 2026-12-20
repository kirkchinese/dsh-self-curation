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
import { MESSAGES, OPS, buildInstruction, parseCommands, resumeNote, statusLine } from './protocol.js'
import { nodeText, rangeBySeq, renderNodes } from './snapshot.js'
import { blocksText, textTokens, toolCallsOf } from './text.js'

/** Smallest output allowance a room call is made with. */
export const MIN_OUTPUT_TOKENS = 8192
/** Tokens kept free against estimation error. */
export const SAFETY_TOKENS = 4096
/** Remaining-room fraction below which the model is told how much room is left. */
const WARN_FRACTION = 0.25
/** Tool results are never clipped below this many characters. */
const MIN_RESULT_CHARS = 1500
/** Characters per `read` page. */
const READ_PAGE_CHARS = 12_000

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
function addUsage(total, usage) {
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
 * @returns {string} the result text.
 */
function execute(plan, view, command) {
  const { snapshot } = plan
  const m = MESSAGES[snapshot.lang]
  switch (command?.op) {
    case 'view': {
      const parts = []
      const ids = Array.isArray(command.segments) ? command.segments : []
      for (const id of ids) {
        const segment = snapshot.segmentById.get(String(id).trim().toUpperCase())
        if (segment === undefined) {
          parts.push(m.noSegment(id))
          continue
        }
        parts.push(`${segment.id}（seq ${segment.span.low}–${segment.span.high}）：\n${renderNodes(snapshot, segment.startIdx, segment.endIdx, view.folded)}`)
      }
      if (Number.isInteger(command.from_seq)) {
        const toSeq = Number.isInteger(command.to_seq) ? command.to_seq : command.from_seq
        const range = rangeBySeq(snapshot, command.from_seq, toSeq)
        parts.push(range === null
          ? m.readMissing(`${command.from_seq}–${toSeq}`)
          : renderNodes(snapshot, range.startIdx, Math.min(range.endIdx, range.startIdx + 400), view.folded))
      }
      if (parts.length === 0) throw new Error(m.view)
      return parts.join('\n\n')
    }
    case 'read': {
      if (!Number.isInteger(command.seq)) throw new Error(m.readNeedSeq)
      const index = snapshot.indexOfSeq.get(command.seq)
      if (index === undefined) throw new Error(m.readMissing(command.seq))
      const text = nodeText(snapshot.nodes[index])
      const pages = Math.max(1, Math.ceil(text.length / READ_PAGE_CHARS))
      const page = Math.min(pages, Math.max(1, Number.isInteger(command.page) ? command.page : 1))
      return `${m.readPage(command.seq, page, pages)}\n${text.slice((page - 1) * READ_PAGE_CHARS, page * READ_PAGE_CHARS)}`
    }
    case 'mark':
      return plan.mark(command.actions)
    case 'preview':
      return plan.preview()
    case 'done':
    case 'commit':
      return plan.done()
    default:
      throw new Error(m.badOp)
  }
}

/**
 * Run one round.
 * @param {object} input - round inputs.
 * @param {any} input.ctx - plugin context providing `llm` and `tokenMeter`.
 * @param {any} input.session - the agent-owned Session (read only).
 * @param {any} input.header - latest durable request header.
 * @param {import('./snapshot.js').Snapshot} input.snapshot - round snapshot.
 * @param {{ folded: Set<number>, foldedInfo: any[], replayMessages: any[], savedTokens: number }} input.view - the room's view.
 * @param {{ window: number, threshold: number, target: number, incomingTokens?: number }} input.policy - thresholds for this round.
 * @param {{ maxSteps: number, maxOutputTokens: number, maxRestarts: number, testRoomTokens: number }} input.config - curation config.
 * @param {{ provider: string, model: string }} input.route - model that curates.
 * @param {AbortSignal} input.signal - cancellation.
 * @param {number} input.round - round number.
 * @param {{ reason: string, applied: number, before: number } | null} input.continuation - set from round 2 on.
 * @param {boolean} input.manual - a manual request.
 * @param {(progress: object) => void} [input.onProgress] - live progress callback.
 * @returns {Promise<RoundResult>} the outcome; the plan holds every mark made, committed or not.
 */
export async function runRound({ ctx, session, header, snapshot, view, policy, config, route, signal, round, continuation, manual, onProgress }) {
  const lang = snapshot.lang
  const m = MESSAGES[lang]
  const plan = new CurationPlan({ session, snapshot, meter: ctx.tokenMeter, policy })
  const sameRoute = header.config.provider === route.provider && header.config.model === route.model
  const tools = header.tools === undefined ? undefined : [...header.tools]
  const baseContext = snapshot.totalTokens - view.savedTokens

  const makeInstruction = (room, used, step) => buildInstruction({
    snapshot, view, policy, room, round, continuation, manual,
    status: statusLine({ lang, round, step, used, window: windowSize, projected: plan.projectedTotal(), before: snapshot.totalTokens, target: policy.target }),
  })
  // Two passes: the instruction quotes the room, and the room depends on the instruction's size.
  let windowSize = policy.window
  const draft = makeInstruction(policy.window - baseContext, baseContext, 1)
  let coreBase = baseContext + textTokens(draft)
  if (config.testRoomTokens > 0) windowSize = Math.min(policy.window, coreBase + config.testRoomTokens)
  const initialRoom = windowSize - coreBase - SAFETY_TOKENS
  const instruction = makeInstruction(initialRoom, coreBase, 1)
  coreBase = baseContext + textTokens(instruction)

  const conversation = [userInput(instruction)]
  const transcript = [{ role: 'instruction', round, text: instruction, window: windowSize, initialRoom, folded: view.foldedInfo }]
  const usage = {}
  let steps = 0
  let restarts = 0
  let promptEstimate = coreBase
  let atBase = true
  let baseMeasured = false
  let warned = false
  /** @type {number | undefined} */
  let forcedCap

  const finish = (end, error) => ({ plan, committed: plan.committed, end, steps, restarts, transcript, usage, window: windowSize, initialRoom, ...(error === undefined ? {} : { error }) })

  /** Clear the scratch exchanges and resume from the base plus the current plan. */
  const restart = (reason) => {
    restarts += 1
    if (restarts > config.maxRestarts) return false
    const note = resumeNote(lang, plan.preview(), plan.marks.length, restarts)
    conversation.length = 0
    conversation.push(userInput(`${instruction}\n\n${note}`))
    promptEstimate = coreBase + textTokens(note) + 2
    atBase = true
    warned = false
    transcript.push({ role: 'restart', reason, afterStep: steps, marks: plan.marks.length, text: note })
    return true
  }

  try {
  while (!plan.committed && steps < config.maxSteps) {
    signal.throwIfAborted()
    const room = windowSize - promptEstimate - SAFETY_TOKENS
    if (forcedCap === undefined && room < MIN_OUTPUT_TOKENS) {
      if (atBase) return finish('no-room')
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
      purpose: 'compaction',
      signal,
    }
    for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
    const end = assembler.finish

    if (end.kind === 'error' && end.failure?.code === CONTEXT_WINDOW_EXCEEDED_CODE) {
      transcript.push({ role: 'overflow', step: steps, promptEstimate, maxTokens })
      if (!atBase) {
        if (!restart('overflow')) return finish('restarts')
        continue
      }
      if (maxTokens > MIN_OUTPUT_TOKENS) {
        forcedCap = MIN_OUTPUT_TOKENS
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
    const commands = parseCommands(text)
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
    let budget = windowSize - nextEstimate - SAFETY_TOKENS - MIN_OUTPUT_TOKENS - 16 * (commands.length + calls.length) - 512
    const lines = []
    for (const [position, parsed] of commands.entries()) {
      let result
      if (plan.committed) result = m.afterDone
      else if (!parsed.ok) result = m.badJson(parsed.error)
      else if (!OPS.includes(parsed.command?.op) && parsed.command?.op !== 'commit') result = m.badOp
      else {
        try {
          result = execute(plan, view, parsed.command)
        } catch (error) {
          result = `${lang === 'en' ? 'failed' : '失败'}：${error instanceof Error ? error.message : String(error)}`
        }
      }
      result = clipResult(`${position + 1}. ${parsed.ok ? parsed.command.op : '?'} → ${result}`, Math.max(MIN_RESULT_CHARS, budget), m.clipped)
      budget -= textTokens(result) + 16
      lines.push(result)
    }
    if (plan.committed) {
      transcript.push({ role: 'results', step: steps, text: lines.join('\n\n') })
      break
    }

    for (const call of calls) {
      conversation.push(createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: m.toolCall }], isError: true }))
      nextEstimate += textTokens(m.toolCall) + 16
    }
    if (commands.length === 0) lines.push(end.kind === 'max-tokens' ? m.truncated : m.noCommand)
    else if (end.kind === 'max-tokens') lines.push(m.truncated)
    let body = `${m.results}\n${lines.join('\n\n')}`
    nextEstimate += textTokens(body) + 16
    const remaining = windowSize - nextEstimate - SAFETY_TOKENS
    if (!warned && remaining < initialRoom * WARN_FRACTION) {
      warned = true
      body += `\n\n${m.lowRoom(remaining)}`
    }
    const status = statusLine({ lang, round, step: steps + 1, used: nextEstimate, window: windowSize, projected: plan.projectedTotal(), before: snapshot.totalTokens, target: policy.target })
    body += `\n\n${status}`
    nextEstimate += textTokens(status) + 2
    conversation.push(userInput(body))
    transcript.push({ role: 'results', step: steps, text: body })
    promptEstimate = nextEstimate
  }
  } catch (error) {
    // A cancelled turn ends the room; any other failure (network, provider)
    // ends only this round, and the caller still applies the marks made so far.
    if (signal.aborted) throw error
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
 * @property {'done'|'steps'|'restarts'|'no-room'|'error'} end - why the round ended.
 * @property {string} [error] - the failure, when `end` is 'error'.
 * @property {number} steps - model calls made.
 * @property {number} restarts - times the scratch was cleared.
 * @property {any[]} transcript - the round's dialogue, for the record.
 * @property {Record<string, number>} usage - summed provider usage.
 * @property {number} window - the window the round worked in.
 * @property {number} initialRoom - room beyond the base at the start.
 */
