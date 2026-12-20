/**
 * The room's text protocol. Nothing here touches the tool declarations: the
 * instruction arrives as one message after the unchanged conversation, and
 * the model answers with `<curate>{json}</curate>` commands in its reply, so
 * the room request keeps the conversation's exact prefix and prompt cache.
 * @module protocol
 */

import { renderIndex } from './snapshot.js'
import { fmtCompact, fmtTokens } from './text.js'

/** Commands the room understands. */
export const OPS = ['view', 'read', 'mark', 'preview', 'done']

const COMMAND = /<curate>([\s\S]*?)<\/curate>|```curate[^\S\n]*\n([\s\S]*?)```/g

/**
 * Escape raw control characters inside JSON string literals and drop trailing
 * commas: the two mistakes models make most when writing JSON by hand.
 * @param {string} raw - candidate JSON text.
 * @returns {string} repaired text.
 */
function repairJson(raw) {
  let out = ''
  let inString = false
  let escaped = false
  for (const char of raw) {
    if (inString) {
      if (escaped) {
        escaped = false
        out += char
        continue
      }
      if (char === '\\') {
        escaped = true
        out += char
        continue
      }
      if (char === '"') inString = false
      if (char === '\n') out += '\\n'
      else if (char === '\r') out += '\\r'
      else if (char === '\t') out += '\\t'
      else out += char
      continue
    }
    if (char === '"') inString = true
    out += char
  }
  return out.replace(/,\s*([}\]])/g, '$1')
}

/**
 * Parse every complete command in a model reply.
 * @param {string} text - the reply's visible text.
 * @returns {({ ok: true, command: any } | { ok: false, error: string, raw: string })[]} commands in order.
 */
export function parseCommands(text) {
  const out = []
  for (const match of text.matchAll(COMMAND)) {
    let raw = (match[1] ?? match[2] ?? '').trim()
    raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim()
    try {
      out.push({ ok: true, command: JSON.parse(raw) })
      continue
    } catch {
      // try the common repairs below
    }
    try {
      out.push({ ok: true, command: JSON.parse(repairJson(raw)) })
    } catch (error) {
      out.push({ ok: false, error: error instanceof Error ? error.message : String(error), raw: raw.slice(0, 200) })
    }
  }
  return out
}

/**
 * One METER-style status line for the room, after the `[METER | ctx=…]` runtime line.
 * @param {object} input - status values.
 * @param {'zh'|'en'} input.lang - language.
 * @param {number} input.round - round number.
 * @param {number} input.step - step number within the round.
 * @param {number} input.used - prompt tokens the next room call carries.
 * @param {number} input.window - context window.
 * @param {number} input.projected - projected total after the current plan.
 * @param {number} input.before - total when the round started.
 * @param {number} input.target - target to return done.
 * @returns {string} the line.
 */
export function statusLine({ lang, round, step, used, window, projected, before, target }) {
  const pct = Math.max(0, Math.min(100, Math.round(used / window * 100)))
  const left = Math.max(0, window - used)
  return lang === 'en'
    ? `[ROOM | round ${round} · step ${step} | ctx=${fmtCompact(used)}/${fmtCompact(window)} (${pct}%) · left ${fmtCompact(left)} | plan ${fmtCompact(before)}→${fmtCompact(projected)} · target ≤ ${fmtCompact(target)}]`
    : `[ROOM | 第 ${round} 轮 · 第 ${step} 步 | ctx=${fmtCompact(used)}/${fmtCompact(window)} (${pct}%) · 余 ${fmtCompact(left)} | 计划 ${fmtCompact(before)}→${fmtCompact(projected)} · 目标 ≤ ${fmtCompact(target)}]`
}

const REASONS = {
  zh: { steps: '整理步数用完了', restarts: '整理对话的空间多次用完', 'no-room': '整理对话放不下', truncated: '输出被截断', apply: '应用之后的实际大小仍高于目标', error: '整理请求出错' },
  en: { steps: 'the round ran out of steps', restarts: 'the room ran out of space too many times', 'no-room': 'the room did not fit', truncated: 'the output was cut off', apply: 'the applied result is still above the target', error: 'a room request failed' },
}

/**
 * The opening instruction of one round.
 * @param {object} input - inputs.
 * @param {import('./snapshot.js').Snapshot} input.snapshot - round snapshot.
 * @param {{ folded: Set<number>, foldedInfo: { seq: number, tokens: number }[] }} input.view - the room's view.
 * @param {{ window: number, threshold: number, target: number }} input.policy - thresholds.
 * @param {number} input.room - tokens the room can use beyond its base.
 * @param {number} input.round - round number.
 * @param {{ reason: string, applied: number, before: number } | null} input.continuation - set from round 2 on.
 * @param {boolean} input.manual - a manual request (no size requirement).
 * @param {string} input.status - the current status line.
 * @returns {string} the instruction.
 */
export function buildInstruction({ snapshot, view, policy, room, round, continuation, manual, status }) {
  const lang = snapshot.lang
  const { nodes, protectedFromIdx } = snapshot
  const protectedRange = protectedFromIdx < nodes.length
    ? `seq ${nodes[protectedFromIdx].seq}–${nodes[nodes.length - 1].seq}（${fmtTokens(snapshot.tailTokens)}）`
    : (lang === 'en' ? '(none)' : '（无）')
  const index = renderIndex(snapshot, view.folded)
  const folded = view.foldedInfo.map(info => `seq ${info.seq}（${fmtTokens(info.tokens)}）`).join('、')
  if (lang === 'en') {
    return [
      continuation === null ? null : `[Continued · round ${round}] The curation is not finished yet (${REASONS.en[continuation.reason] ?? continuation.reason}). The ${continuation.applied} marks you had made were applied${continuation.failed > 0 ? ` (${continuation.failed} could not be applied and were left as they were)` : ''}: the context went from ${fmtTokens(continuation.before)} to ${fmtTokens(snapshot.totalTokens)}. You can keep curating, or return done right away if the target is met.`,
      '[Context curation · the room]',
      manual
        ? `The user asked for a curation now. Your context holds about ${fmtTokens(snapshot.totalTokens)} tokens (window ${fmtTokens(policy.window)}). There is no size requirement: curate as you see fit.`
        : `Your context holds about ${fmtTokens(snapshot.totalTokens)} tokens (window ${fmtTokens(policy.window)}) and reached the curation threshold (${fmtTokens(policy.threshold)}).`,
      'The original task is paused: you will not return to it until you return done. When you are done, the result replaces the current context and you continue the original work in it; this curation dialogue itself will not stay in the later context.',
      '',
      'How to curate is your call. One principle: relevance to your current focus. The further and less related something is, the harder you compress it; very old or clearly unrelated material goes first.',
      '',
      'Rules:',
      '1. Anything you do not mark stays verbatim, with its text and roles unchanged.',
      '2. The original of every summarized or omitted range is saved to a file; the replacement text gives the path and says the archive is authoritative for details, so you (or a later you) can read or grep it.',
      `3. The system prompt and the most recent part ${protectedRange} are protected.`,
      manual ? '4. You may return done at any time.' : `4. To return done, the curated context must be ≤ ${fmtTokens(policy.target)}. That is a ceiling, not a goal: there is no need to go far below it, and whatever you leave unmarked stays verbatim.`,
      '5. Write summaries in the conversation\'s own language. Quote where exact words matter: the user\'s words, errors, paths, commands, numbers, and full identifiers (function, event and file names, with their prefixes).',
      `6. This dialogue takes space too: beyond the current context it has room for about ${fmtTokens(room)} of exchanges. If it runs out, its exchanges are cleared; your marks are kept.`,
      '',
      'How to give commands: write one or more <curate>…</curate> in your reply, each holding one JSON command. Do not call tools: tool calls are not executed here.',
      '- segment details: <curate>{"op":"view","segments":["S3","S4"]}</curate> (or "from_seq"/"to_seq")',
      '- full text of one node, paged: <curate>{"op":"read","seq":120,"page":1}</curate>',
      '- mark: <curate>{"op":"mark","actions":[{"action":"summarize","segment":"S3","text":"summary replacing the original"},{"action":"drop","from_seq":40,"to_seq":52,"text":"one-line note"}]}</curate>',
      '  action is summarize (text replaces the range), drop (text is a one-line note) or keep (removes marks in the range); address a range with segment (optionally to_segment) or from_seq/to_seq.',
      '- scratch paper (the curated context and its size): <curate>{"op":"preview"}</curate>',
      '- return done: <curate>{"op":"done"}</curate>',
      'You may write several in one reply; they run in order and the results come back in the next message.',
      '',
      `Segment index (${snapshot.segments.length} segments; token counts are estimates):`,
      index,
      `Protected: the system prompt; ${protectedRange}.`,
      folded.length === 0 ? null : `Folded (too large to show whole here; read them with "read"): ${folded}. You only see their beginning and end: before summarizing one, read the middle if it may matter. Folding only affects this view; a folded node you leave unmarked stays whole in your context.`,
      status,
    ].filter(line => line !== null).join('\n')
  }
  return [
    continuation === null ? null : `【续 · 第 ${round} 轮】整理还没有完成（${REASONS.zh[continuation.reason] ?? continuation.reason}）。你之前做的 ${continuation.applied} 处标记已经应用${continuation.failed > 0 ? `（另有 ${continuation.failed} 处没能应用，保持原样）` : ''}，上下文从 ${fmtTokens(continuation.before)} 降到 ${fmtTokens(snapshot.totalTokens)}。现在可以继续整理；如果已经达到目标，也可以直接返回完成。`,
    '【上下文整理 · 黑屋子】',
    manual
      ? `用户请求现在整理上下文。你的上下文约 ${fmtTokens(snapshot.totalTokens)} tokens（窗口 ${fmtTokens(policy.window)}）。这次没有大小要求，按你的判断整理。`
      : `你的上下文已用约 ${fmtTokens(snapshot.totalTokens)} tokens（窗口 ${fmtTokens(policy.window)}），到了整理阈值（${fmtTokens(policy.threshold)}）。`,
    '原来的任务暂停：在你返回完成之前，不会回到原来的任务。完成后，整理结果会替换当前上下文，你在新的上下文里接着原来的工作；这段整理对话本身不会留在之后的上下文里。',
    '',
    '怎么取舍由你决定。原则只有一条：按与当前关注焦点的相关性取舍——离焦点越远、越无关的内容压得越狠；超远期或明显无关的内容优先概括或省略。',
    '',
    '规则：',
    '1. 没有标记的内容一律原样保留，原文和角色都不变。',
    '2. 被概括或省略的原文会存档成文件，替代文字里会写上路径，并注明“细节以存档原文为准”；之后需要时可以用 read 或 grep 查看。',
    `3. 系统提示和最近的部分 ${protectedRange} 受保护，不能改动。`,
    manual ? '4. 随时可以返回完成。' : `4. 返回完成时，整理后的总量必须 ≤ ${fmtTokens(policy.target)}。这是上限，不是越低越好：不必压到远低于它，没标记的内容都会原样留着。`,
    '5. 概括用对话本身的语言；需要原话的地方直接引用：用户原话、报错、路径、命令、数字，以及标识符的完整写法（函数名、事件名、文件名，不要省略前缀）。',
    `6. 这段整理对话本身也占上下文：除了现有内容，还能容纳约 ${fmtTokens(room)} 的往来。空间不够时，程序会清掉整理对话里的往来记录，你已做的标记都会保留。`,
    '',
    '怎么下指令：在回复里写一个或多个 <curate>…</curate>，里面是一条 JSON 指令。不要调用工具：这里的工具调用都不会执行。',
    '- 查看分段细目：<curate>{"op":"view","segments":["S3","S4"]}</curate>（也可用 "from_seq"/"to_seq"）',
    '- 读某个节点的全文（分页）：<curate>{"op":"read","seq":120,"page":1}</curate>',
    '- 标记：<curate>{"op":"mark","actions":[{"action":"summarize","segment":"S3","text":"替代原文的概括"},{"action":"drop","from_seq":40,"to_seq":52,"text":"一句说明"}]}</curate>',
    '  action 为 summarize（text 是替代原文的概括）、drop（text 是一句说明）或 keep（撤销该范围内的标记）；范围用 segment（可加 to_segment）或 from_seq/to_seq。',
    '- 草稿纸（整理后的样子和总量）：<curate>{"op":"preview"}</curate>',
    '- 返回完成：<curate>{"op":"done"}</curate>',
    '一次回复里可以写多条，按顺序执行，结果会在下一条消息里给你。',
    '',
    `分段索引（共 ${snapshot.segments.length} 段；tokens 为估算）：`,
    index,
    `受保护：系统提示；${protectedRange}。`,
    folded.length === 0 ? null : `已折叠（太大，这里只显示开头和结尾；用 read 读全文）：${folded}。你只看到了它们的开头和结尾：要概括其中某个，先读一下中间有没有要紧的内容。折叠只影响这里的显示，没标记的折叠节点在你的上下文里仍是完整的。`,
    status,
  ].filter(line => line !== null).join('\n')
}

/**
 * Note that resumes a round after its scratch exchanges were cleared.
 * @param {'zh'|'en'} lang - language.
 * @param {string} preview - the plan's scratch paper.
 * @param {number} marks - marks made so far.
 * @param {number} restarts - how many times the round has been cleared.
 * @returns {string} the note, appended to the instruction.
 */
export function resumeNote(lang, preview, marks, restarts) {
  return lang === 'en'
    ? [`[Resumed] This dialogue ran out of space (time ${restarts}); its exchanges were cleared.`, marks > 0 ? `Your ${marks} marks are kept. The current plan:` : 'No marks yet. The current plan:', preview, 'Continue: view again if needed, keep marking, and return done when ready.'].join('\n')
    : [`【续】整理对话的空间用完了（第 ${restarts} 次），之前的往来记录已经清掉。`, marks > 0 ? `你已做的 ${marks} 个标记都保留着，当前计划如下：` : '目前还没有标记。当前计划如下：', preview, '请接着整理：需要时可以重新 view，继续 mark，好了以后返回完成。'].join('\n')
}

/** Messages the room sends back. */
export const MESSAGES = {
  zh: {
    noCommand: '没有读到 <curate> 指令。请用 <curate>{…}</curate> 继续；整理好以后写 <curate>{"op":"done"}</curate>。直接回复文字不会生效。',
    truncated: '上一条输出到了长度上限被截断，没写完的指令没有执行。请把概括写短一些，或者分几次 mark。',
    toolCall: '整理房间里不能调用工具，这个调用没有执行。请用 <curate>{…}</curate> 写整理指令。',
    afterDone: '已经返回完成，这条指令没有执行。',
    badJson: error => `指令不是合法的 JSON（${error}）。`,
    badOp: `op 只能是 ${OPS.join('、')}。`,
    lowRoom: left => `（提示：整理对话还能容纳约 ${fmtTokens(Math.max(0, left))} 的往来。用完时往来记录会被清掉，你已做的标记会保留。）`,
    clipped: '（结果太长，剩余空间放不下，只显示了前一部分。请缩小范围再看，例如一次一两个分段，或者用 read 分页。）',
    results: '指令结果：',
    view: 'view 需要 segments 或 from_seq',
    noSegment: id => `没有分段 ${id}`,
    readPage: (seq, page, pages) => `seq ${seq} 全文，第 ${page}/${pages} 页：`,
    readMissing: seq => `seq ${seq} 不在当前上下文里`,
    readNeedSeq: 'read 需要 seq',
  },
  en: {
    noCommand: 'No <curate> command found. Continue with <curate>{…}</curate>, and write <curate>{"op":"done"}</curate> when ready. Plain replies have no effect.',
    truncated: 'Your last output was cut off at the length limit; unfinished commands did not run. Write shorter summaries or mark in several steps.',
    toolCall: 'Tools cannot be called in the curation room; this call did not run. Write curation commands as <curate>{…}</curate>.',
    afterDone: 'You already returned done; this command did not run.',
    badJson: error => `the command is not valid JSON (${error}).`,
    badOp: `op must be one of ${OPS.join(', ')}.`,
    lowRoom: left => `(Note: this dialogue has room for about ${fmtTokens(Math.max(0, left))} more. When it runs out, its exchanges are cleared; your marks are kept.)`,
    clipped: '(The result was too long for the remaining space; only the first part is shown. Narrow it down, e.g. one or two segments at a time, or page with read.)',
    results: 'Results:',
    view: 'view needs segments or from_seq',
    noSegment: id => `no segment ${id}`,
    readPage: (seq, page, pages) => `seq ${seq} full text, page ${page}/${pages}:`,
    readMissing: seq => `seq ${seq} is not in the current context`,
    readNeedSeq: 'read needs seq',
  },
}
