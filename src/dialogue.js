/**
 * The private curation dialogue: the same model, shown its whole current
 * context, edits a curation plan through `context_curate` until it commits.
 * Nothing here touches the session; the caller applies the committed plan.
 *
 * The dialogue keeps its own room account. Its base is the whole current
 * context plus the instruction; everything after that is scratch work whose
 * outcome lives in the plan, not in the messages. When the next call would
 * not fit, or the provider reports a context overflow, the scratch exchanges
 * are cleared and the dialogue resumes from the base plus the current plan:
 * no mark is lost, and the replayed prefix stays identical, so the provider's
 * prompt cache still applies.
 * @module dialogue
 */

import {
  BlockAssembler,
  CONTEXT_WINDOW_EXCEEDED_CODE,
  LlmError,
  createAssistantMessage,
  createToolResultMessage,
} from '@deepseek-ai/dsh-llm'
import { CurationPlan } from './plan.js'
import {
  CURATE_TOOL,
  CURATE_TOOL_NAME,
  NUDGE_NO_CALL,
  NUDGE_TRUNCATED,
  OTHER_TOOL_ERROR,
  buildInstruction,
  buildResumeNote,
  roomNote,
} from './prompt.js'
import { rangeBySeq, renderNodes } from './snapshot.js'
import { blocksText, toolCallsOf } from './text.js'

/** Smallest output allowance a curation call is made with. */
export const MIN_OUTPUT_TOKENS = 8192
/** Tokens kept free against estimation error. */
export const SAFETY_TOKENS = 4096
/** Remaining-room fraction below which the model is told how much room is left. */
const WARN_FRACTION = 0.25
/** Tool results are never clipped below this many characters. */
const MIN_RESULT_CHARS = 1500
/** Appended to a tool result that was cut to fit the remaining room. */
const CLIP_NOTE = '（结果太长，剩余空间放不下，只显示了前一部分。需要的话请缩小范围再看，例如一次一两个分段，或用 from_seq/to_seq。）'

/**
 * Cut a tool result to at most `max` characters at a line boundary, with a note.
 * @param {string} text - the full result.
 * @param {number} max - character budget, note included.
 * @returns {string} the result, clipped when it was longer than the budget.
 */
function clipResult(text, max) {
  if (text.length <= max) return text
  const room = Math.max(0, max - CLIP_NOTE.length - 1)
  const cut = text.lastIndexOf('\n', room)
  return `${text.slice(0, cut > room / 2 ? cut : room)}\n${CLIP_NOTE}`
}

/** The curation dialogue cannot fit its base: the whole context plus the instruction. */
export class CurationRoomError extends Error {
  /** @param {string} message - what did not fit. */
  constructor(message) {
    super(message)
    this.name = 'CurationRoomError'
  }
}

/**
 * Conservative token estimate for text the dialogue itself adds: one token per
 * UTF-16 code unit, which over-counts English and roughly matches CJK.
 * @param {string} text - any text.
 * @returns {number} estimated tokens.
 */
function textTokens(text) {
  return text.length
}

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
 * Execute one `context_curate` call against the plan.
 * @param {CurationPlan} plan - the plan being edited.
 * @param {any} args - parsed call arguments.
 * @returns {string} the tool result text.
 */
function executeCurate(plan, args) {
  const { snapshot } = plan
  switch (args?.op) {
    case 'view': {
      const parts = []
      const ids = Array.isArray(args.segments) ? args.segments : []
      for (const id of ids) {
        const segment = snapshot.segmentById.get(String(id).trim().toUpperCase())
        if (segment === undefined) {
          parts.push(`没有分段 ${id}`)
          continue
        }
        parts.push(`${segment.id}（seq ${segment.startSeq}–${segment.endSeq}）：\n${renderNodes(snapshot, segment.startIdx, segment.endIdx)}`)
      }
      if (Number.isInteger(args.from_seq)) {
        const toSeq = Number.isInteger(args.to_seq) ? args.to_seq : args.from_seq
        const range = rangeBySeq(snapshot, args.from_seq, toSeq)
        if (range === null) {
          parts.push(`seq ${args.from_seq}–${toSeq} 里没有当前上下文的节点`)
        } else {
          parts.push(renderNodes(snapshot, range.startIdx, Math.min(range.endIdx, range.startIdx + 400)))
        }
      }
      if (parts.length === 0) throw new Error('view 需要 segments 或 from_seq')
      return parts.join('\n\n')
    }
    case 'mark':
      return plan.mark(args.actions)
    case 'preview':
      return plan.preview()
    case 'commit':
      return plan.commit()
    default:
      throw new Error('op 只能是 view、mark、preview 或 commit')
  }
}

/**
 * Run one curation dialogue to a committed plan.
 * @param {object} input - dialogue inputs.
 * @param {any} input.ctx - plugin context providing `llm` and `tokenMeter`.
 * @param {any} input.session - the agent-owned Session (read only).
 * @param {any} input.header - latest durable request header.
 * @param {import('./snapshot.js').Snapshot} input.snapshot - session snapshot.
 * @param {{ window: number, threshold: number, target: number }} input.policy - resolved thresholds.
 * @param {{ maxSteps: number, maxOutputTokens: number, maxRestarts: number, testRoomTokens: number }} input.config - resolved curation config.
 * @param {{ provider: string, model: string }} input.route - model that curates.
 * @param {AbortSignal} input.signal - cancellation.
 * @returns {Promise<{ plan: CurationPlan, transcript: any[], usage: Record<string, number>, steps: number, restarts: number }>} the outcome.
 * @throws {CurationRoomError} when even the base (whole context plus instruction) cannot fit.
 */
export async function runCurationDialogue({ ctx, session, header, snapshot, policy, config, route, signal }) {
  const plan = new CurationPlan({ session, snapshot, meter: ctx.tokenMeter, policy })
  const tools = [...(header.tools ?? []).filter(tool => tool.name !== CURATE_TOOL_NAME), CURATE_TOOL]

  // Room account. The base estimate is refined by the first call's provider usage.
  let coreBase = snapshot.totalTokens
    + textTokens(JSON.stringify(CURATE_TOOL))
    + textTokens(buildInstruction(snapshot, policy, 0))
  const window = config.testRoomTokens > 0
    ? Math.min(policy.window, coreBase + config.testRoomTokens)
    : policy.window
  const initialRoom = window - coreBase - SAFETY_TOKENS
  const instruction = buildInstruction(snapshot, policy, initialRoom)

  const conversation = [userInput(instruction)]
  const transcript = [{ role: 'instruction', text: instruction, window, initialRoom }]
  const usage = {}
  let steps = 0
  let restarts = 0
  let promptEstimate = coreBase
  let atBase = true
  let baseMeasured = false
  let warned = false
  /** @type {number | undefined} */
  let forcedCap

  /** Clear the scratch exchanges and resume from the base plus the current plan. */
  const restart = (reason) => {
    restarts += 1
    if (restarts > config.maxRestarts) {
      throw new Error(`curation dialogue ran out of room ${restarts} times`)
    }
    const resume = buildResumeNote(plan, restarts)
    conversation.length = 0
    conversation.push(userInput(`${instruction}\n\n${resume}`))
    promptEstimate = coreBase + textTokens(resume) + 2
    atBase = true
    warned = false
    transcript.push({ role: 'restart', reason, afterStep: steps, marks: plan.marks.length, text: resume })
  }

  while (!plan.committed && steps < config.maxSteps) {
    signal.throwIfAborted()
    const room = window - promptEstimate - SAFETY_TOKENS
    if (forcedCap === undefined && room < MIN_OUTPUT_TOKENS) {
      if (atBase) {
        throw new CurationRoomError(`the curation dialogue does not fit: about ${promptEstimate} prompt tokens in a ${window}-token window`)
      }
      restart('room')
      continue
    }
    const maxTokens = forcedCap ?? Math.min(config.maxOutputTokens, room)
    forcedCap = undefined
    steps += 1

    const assembler = new BlockAssembler()
    const options = {
      provider: route.provider,
      model: route.model,
      messages: [...snapshot.replayMessages, ...conversation],
      tools,
      maxTokens,
      sessionId: session.id,
      purpose: 'compaction',
      signal,
    }
    for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
    const finish = assembler.finish

    if (finish.kind === 'error' && finish.failure?.code === CONTEXT_WINDOW_EXCEEDED_CODE) {
      transcript.push({ role: 'overflow', step: steps, promptEstimate, maxTokens })
      if (!atBase) {
        restart('overflow')
        continue
      }
      if (maxTokens > MIN_OUTPUT_TOKENS) {
        // The base estimate was low: retry the base once with the smallest output allowance.
        forcedCap = MIN_OUTPUT_TOKENS
        continue
      }
      throw new CurationRoomError(`the provider reports a context overflow for the curation base (output cap ${maxTokens})`)
    }
    if (finish.kind === 'error' || finish.kind === 'aborted') throw LlmError.fromFailure(finish.failure)
    addUsage(usage, assembler.usage)

    const actualPrompt = promptTokensOf(assembler.usage)
    if (atBase && restarts === 0 && !baseMeasured && actualPrompt !== undefined) {
      coreBase = actualPrompt
      baseMeasured = true
    }

    const blocks = assembler.blocks()
    const calls = toolCallsOf(blocks)
    transcript.push({
      role: 'assistant',
      step: steps,
      finish: finish.kind,
      maxTokens,
      reasoning: blocksText(blocks.filter(block => block.type === 'reasoning'), { reasoning: true }),
      text: blocksText(blocks),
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
    let nextEstimate = (actualPrompt ?? promptEstimate)
      + (assembler.usage?.outputTokens ?? textTokens(JSON.stringify(blocks)))
    atBase = false

    if (calls.length === 0) {
      const nudge = finish.kind === 'max-tokens' ? NUDGE_TRUNCATED : NUDGE_NO_CALL
      conversation.push(userInput(nudge))
      transcript.push({ role: 'nudge', text: nudge })
      promptEstimate = nextEstimate + textTokens(nudge)
      continue
    }

    const results = []
    // Results must leave the next call its minimum output allowance; estimates are in characters.
    // Reserve the per-message overhead and a possible room notice up front.
    let budget = window - nextEstimate - SAFETY_TOKENS - MIN_OUTPUT_TOKENS - 16 * calls.length - 256
    for (const call of calls) {
      let text
      let isError = false
      if (plan.committed) {
        text = '整理已经提交，这个调用没有执行。'
        isError = true
      } else if (call.name !== CURATE_TOOL_NAME) {
        text = OTHER_TOOL_ERROR
        isError = true
      } else {
        try {
          const args = call.arguments === undefined || call.arguments === '' ? {} : JSON.parse(call.arguments)
          text = executeCurate(plan, args)
        } catch (error) {
          text = `失败：${error instanceof Error ? error.message : String(error)}`
          isError = true
        }
      }
      text = clipResult(text, Math.max(MIN_RESULT_CHARS, budget))
      budget -= textTokens(text) + 16
      results.push({ call, text, isError })
      nextEstimate += textTokens(text) + 16
    }
    const remaining = window - nextEstimate - SAFETY_TOKENS
    if (!plan.committed && !warned && remaining < initialRoom * WARN_FRACTION) {
      warned = true
      const note = roomNote(remaining)
      results[results.length - 1].text += `\n\n${note}`
      nextEstimate += textTokens(note)
    }
    for (const { call, text, isError } of results) {
      conversation.push(createToolResultMessage({ callId: call.id, content: [{ type: 'text', text }], isError }))
      transcript.push({ role: 'tool', name: call.name, isError, text })
    }
    promptEstimate = nextEstimate
  }

  if (!plan.committed) throw new Error(`curation dialogue ended without a commit after ${steps} steps`)
  return { plan, transcript, usage, steps, restarts }
}
