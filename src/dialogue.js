/**
 * The private curation dialogue: the same model, shown its whole current
 * context, edits a curation plan through `context_curate` until it commits.
 * Nothing here touches the session; the caller applies the committed plan.
 * @module dialogue
 */

import {
  BlockAssembler,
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
} from './prompt.js'
import { rangeBySeq, renderNodes } from './snapshot.js'
import { blocksText, toolCallsOf } from './text.js'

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
 * @param {{ threshold: number, target: number }} input.policy - resolved thresholds.
 * @param {{ maxSteps: number, maxOutputTokens: number }} input.config - resolved curation config.
 * @param {{ provider: string, model: string }} input.route - model that curates.
 * @param {AbortSignal} input.signal - cancellation.
 * @returns {Promise<{ plan: CurationPlan, transcript: any[], usage: Record<string, number>, steps: number }>} the outcome.
 */
export async function runCurationDialogue({ ctx, session, header, snapshot, policy, config, route, signal }) {
  const plan = new CurationPlan({ session, snapshot, meter: ctx.tokenMeter, policy })
  const tools = [...(header.tools ?? []).filter(tool => tool.name !== CURATE_TOOL_NAME), CURATE_TOOL]
  const instruction = buildInstruction(snapshot, policy)
  const conversation = [userInput(instruction)]
  const transcript = [{ role: 'instruction', text: instruction }]
  const usage = {}
  let steps = 0

  while (!plan.committed && steps < config.maxSteps) {
    signal.throwIfAborted()
    steps += 1
    const assembler = new BlockAssembler()
    const options = {
      provider: route.provider,
      model: route.model,
      messages: [...snapshot.replayMessages, ...conversation],
      tools,
      maxTokens: config.maxOutputTokens,
      sessionId: session.id,
      purpose: 'compaction',
      signal,
    }
    for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') throw LlmError.fromFailure(finish.failure)
    addUsage(usage, assembler.usage)

    const blocks = assembler.blocks()
    const calls = toolCallsOf(blocks)
    transcript.push({
      role: 'assistant',
      step: steps,
      finish: finish.kind,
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
    if (calls.length === 0) {
      const nudge = finish.kind === 'max-tokens' ? NUDGE_TRUNCATED : NUDGE_NO_CALL
      conversation.push(userInput(nudge))
      transcript.push({ role: 'nudge', text: nudge })
      continue
    }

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
      conversation.push(createToolResultMessage({ callId: call.id, content: [{ type: 'text', text }], isError }))
      transcript.push({ role: 'tool', name: call.name, isError, text })
    }
  }

  if (!plan.committed) throw new Error(`curation dialogue ended without a commit after ${steps} steps`)
  return { plan, transcript, usage, steps }
}
