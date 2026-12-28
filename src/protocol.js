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
export const OPS = ['notes', 'index', 'view', 'read', 'find', 'recall', 'mark', 'preview', 'done']

const OPEN = '<curate>'
const CLOSE = '</curate>'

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
    if (char === '}' || char === ']') out = out.replace(/,\s*$/, '')
    out += char
  }
  return out
}

/**
 * Parse one command body, repairing it when needed.
 * @param {string} raw - the text between the tags.
 * @returns {ParsedCommand} the command, or why it is not one.
 */
function parseBody(raw) {
  const body = raw.trim()
  let error
  for (const read of [() => body, () => repairJson(body)]) {
    try {
      const command = JSON.parse(read())
      return typeof command?.op === 'string' ? { ok: true, command } : { ok: false, error: 'expected {"op": …}' }
    } catch (failure) {
      error = failure
    }
  }
  return { ok: false, error: error.message }
}

/**
 * The end of the JSON value that opens at `from`, reading over string literals.
 * @param {string} text - the reply.
 * @param {number} from - index of its opening brace.
 * @returns {number} index just past the closing brace, or -1 when it does not close.
 */
function endOfJson(text, from) {
  let depth = 0
  let inString = false
  for (let index = from; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (char === '\\') index += 1
      else if (char === '"') inString = false
    } else if (char === '"') inString = true
    else if (char === '{' || char === '[') depth += 1
    else if (char === '}' || char === ']') {
      depth -= 1
      if (depth === 0) return index + 1
    }
  }
  return -1
}

/**
 * Read the command whose opening tag is at `from`. The body ends where its JSON
 * ends, so a summary may itself contain the tags; only when that JSON does not
 * close does the next closing tag at the end of a line end it.
 * @param {string} text - the reply.
 * @param {number} from - index of the opening tag.
 * @returns {{ end: number, parsed: ParsedCommand }} the command and the index just past it.
 */
function readCommand(text, from) {
  const inner = from + OPEN.length
  const brace = /^\s*(?:```(?:json)?\s*)?(?=\{)/.exec(text.slice(inner))
  if (brace !== null) {
    const start = inner + brace[0].length
    const jsonEnd = endOfJson(text, start)
    if (jsonEnd !== -1) {
      const close = /^\s*(?:```\s*)?<\/curate>/.exec(text.slice(jsonEnd))
      return { end: jsonEnd + (close === null ? 0 : close[0].length), parsed: parseBody(text.slice(start, jsonEnd)) }
    }
  }
  const close = new RegExp(`${CLOSE}(?=[^\\S\\n]*(?:\\n|$|${OPEN}))`).exec(text.slice(inner))
  if (close === null) return { end: text.length, parsed: { ok: false, error: `missing ${CLOSE}` } }
  return { end: inner + close.index + CLOSE.length, parsed: parseBody(text.slice(inner, inner + close.index)) }
}

/** How many times a text mentions the opening tag. */
const mentions = text => text.split(OPEN).length - 1

/**
 * Read the commands of a model reply. Only a `<curate>…</curate>` that stands on
 * its own line, outside a code block (fenced, or indented by four), is a command. Anywhere else the model is
 * writing about the tag, as it will when the conversation is about this plugin.
 * @param {string} text - the reply's visible text.
 * @returns {{ commands: ParsedCommand[], skipped: number }} the commands in order, and how many mentions were left alone.
 */
export function parseCommands(text) {
  const commands = []
  let skipped = 0
  let fence = null
  let at = 0
  while (at < text.length) {
    const newline = text.indexOf('\n', at)
    const lineEnd = newline === -1 ? text.length : newline
    const line = text.slice(at, lineEnd)
    const content = line.trimStart()
    const marker = /^(?:`{3,}|~{3,})/.exec(content)?.[0]
    if (fence !== null) {
      if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length && content.slice(marker.length).trim() === '') fence = null
      else skipped += mentions(line)
      at = lineEnd + 1
      continue
    }
    if (marker !== undefined || !content.startsWith(OPEN) || /^(?: {4}| {0,3}\t)/.test(line)) {
      if (marker !== undefined) fence = marker
      skipped += mentions(line)
      at = lineEnd + 1
      continue
    }
    // One or more commands and nothing else; their strings may span lines.
    const found = []
    let end = at + line.length - content.length
    for (;;) {
      const command = readCommand(text, end)
      found.push(command.parsed)
      const gap = /^[^\S\n]*/.exec(text.slice(command.end))[0].length
      end = command.end + gap
      if (!text.startsWith(OPEN, end)) break
    }
    if (end >= text.length || text[end] === '\n') commands.push(...found)
    else {
      skipped += found.length
      const rest = text.indexOf('\n', end)
      skipped += mentions(text.slice(end, rest === -1 ? undefined : rest))
      end = rest === -1 ? text.length : rest
    }
    at = end + 1
  }
  return { commands, skipped }
}

/** @typedef {{ ok: true, command: any } | { ok: false, error: string }} ParsedCommand */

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
 * @returns {string} the line.
 */
export function statusLine({ lang, round, step, used, window, projected, before }) {
  const pct = Math.max(0, Math.min(100, Math.round(used / window * 100)))
  const left = Math.max(0, window - used)
  return lang === 'en'
    ? `[ROOM | round ${round} · step ${step} | ctx=${fmtCompact(used)}/${fmtCompact(window)} (${pct}%) · left ${fmtCompact(left)} | plan ${fmtCompact(before)}→${fmtCompact(projected)}]`
    : `[ROOM | 第 ${round} 轮 · 第 ${step} 步 | ctx=${fmtCompact(used)}/${fmtCompact(window)} (${pct}%) · 余 ${fmtCompact(left)} | 计划 ${fmtCompact(before)}→${fmtCompact(projected)}]`
}

/** Parse in block order. Execution consumes the same commands regardless of their transport. */
export function extractCommands(blocks) {
  const groups = []
  let skipped = 0
  let text = []
  const flush = () => {
    if (!text.length) return
    const parsed = parseCommands(text.join('\n'))
    if (parsed.commands.length) groups.push({ commands: parsed.commands })
    skipped += parsed.skipped
    text = []
  }
  for (const block of blocks) {
    if (block.type === 'text') text.push(block.text)
    if (block.type !== 'tool-call') continue
    flush()
    const group = { call: block, commands: [] }
    groups.push(group)
    if (!['curate', 'curate_context', 'recall_context'].includes(block.name)) continue
    try {
      const decode = value => typeof value === 'string' ? JSON.parse(value) : value
      const args = decode(block.arguments)
      const value = block.name === 'recall_context' ? { ...args, op: 'recall' } : decode(args?.commands ?? (args?.op || Array.isArray(args) ? args : []))
      group.commands = (Array.isArray(value) ? value : [value]).map(command => typeof command?.op === 'string' ? { ok: true, command } : { ok: false, error: 'expected {"op": …}' })
      if (block.name !== 'recall_context' && typeof args?.notes === 'string') group.commands.unshift({ ok: true, command: { op: 'notes', text: args.notes } })
    } catch (error) {
      group.commands = [{ ok: false, error: error.message }]
    }
  }
  flush()
  return { groups, skipped }
}

function commandHelp(lang, useTool) {
  const en = lang === 'en'
  const look = [{ op: 'find', text: 'Retry|backoff' }, { op: 'read', seq: 84, lines: '10-40' }]
  const mark = { op: 'mark', actions: [{ action: 'summarize', segment: 'S3', text: '…', quotes: [{ seq: 84, find: 'Retry limit' }] }, { action: 'drop', from_seq: 40, to_seq: 52, text: '…' }] }
  const others = [{ op: 'index' }, { op: 'view', segments: ['S3', 'S4'] }, { op: 'recall', checkpoint: 3 }, { op: 'preview' }]
  const examples = useTool
    ? [{ commands: look }, { notes: '…', commands: [mark, { op: 'done' }] }, ...others.map(item => ({ commands: [item] }))].map(item => JSON.stringify(item))
    : [...look, { op: 'notes', text: '…' }, mark, { op: 'done' }, ...others].map(item => `<curate>${JSON.stringify(item)}</curate>`)
  const how = useTool
    ? en ? 'Call curate_context: your notes go in notes, the other commands in order in commands. recall_context works here too. No other tools run.' : '调用 curate_context：要点写在 notes，其他指令按顺序放进 commands。整理时 recall_context 也能用。除此以外的工具不会执行。'
    : en ? 'Write each JSON command on its own line inside <curate>…</curate>, outside code blocks. Do not call tools.' : '在回复中写指令，每条 JSON 用 <curate>…</curate> 包住，单独占一行，不要放进代码块里。不要调用工具。'
  return [how, en ? 'Examples (choose what you need):' : '指令示例（按需选用）：',
    ...examples,
    en ? 'view expands earlier summaries. find searches current and removed text. read uses original seq and optional lines. recall lists checkpoints or shows one.' : 'view 展开旧概括的原文目录。find 同时查当前内容和移走的原文。read 按原文 seq 读，可指定行号。recall 列出存档点或查看指定的一个。',
    en ? 'Address a range by segment (optionally to_segment) or from_seq/to_seq. summarize replaces it; add appends to an earlier summary. Both accept quotes from this range or removed originals: seq with find (the lines containing that text) or with lines. dialogue retains verbatim conversation with brief tool facts; text is optional. drop omits; keep removes marks. preview flags possible omissions from notes.' : '范围用 segment（可加 to_segment）或 from_seq/to_seq。summarize 概括，add 补进一条旧概括；都可用 quotes 引用这段里或之前被移走的原文：写 seq，再写 find（引用含这几个字的行）或 lines（行号）。dialogue 只留对话原文和工具事实，可用 text 补充。drop 省略，keep 撤销标记。preview 预览并核对要点。',
  ].join('\n')
}

const REASONS = {
  zh: { steps: '整理步数用完了', restarts: '整理对话的空间多次用完', 'no-room': '整理对话放不下', truncated: '输出被截断', stalled: '连续几步没有新的改动', error: '整理请求出错' },
  en: { steps: 'the round ran out of steps', restarts: 'the room ran out of space too many times', 'no-room': 'the room did not fit', truncated: 'the output was cut off', stalled: 'several steps in a row changed nothing', error: 'a room request failed' },
}

/**
 * The opening instruction of one round.
 * @param {object} input - inputs.
 * @param {import('./snapshot.js').Snapshot} input.snapshot - round snapshot.
 * @param {{ folded: Set<number>, foldedInfo: { seq: number, tokens: number }[] }} input.view - the room's view.
 * @param {{ window: number, threshold: number, compactsAt: number | null, incomingTokens?: number, next?: { model: string, window: number } }} input.policy - thresholds; `next` names the model that goes on with the conversation when it is another one.
 * @param {number} input.room - tokens the room can use beyond its base.
 * @param {number} input.round - round number.
 * @param {{ reason: string, applied: number, before: number } | null} input.continuation - set from round 2 on.
 * @param {boolean} input.manual - a person asked for it.
 * @param {boolean} [input.returnOnFull] - return immediately when scratch space runs out.
 * @param {string} [input.notes] - notes from the model.
 * @param {boolean} [input.useTool] - this conversation has the curation tool.
 * @param {import('./history.js').Checkpoint[]} [input.checkpoints] - points since the last curation.
 * @param {string} [input.note] - what the person asked for, in their words.
 * @param {boolean} [input.archived] - the originals are saved to files.
 * @param {string} input.status - the current status line.
 * @returns {string} the instruction.
 */
export function buildInstruction({ snapshot, view, policy, room, round, continuation, manual, returnOnFull, notes, note, archived = true, status, useTool = false, checkpoints = [] }) {
  const lang = snapshot.lang
  const { nodes } = snapshot
  const total = snapshot.totalTokens + (policy.incomingTokens ?? 0)
  const locked = nodes.filter(n => n.locked && n.kind !== 'system').map(n => n.seq)
  const protectedRange = locked.length ? `seq ${locked.join(', ')}` : (lang === 'en' ? '(none)' : '（无）')
  // Nothing has been taken out of a conversation that was never condensed.
  const removed = snapshot.boundary >= 0
  const points = checkpoints.filter(p => p.notes || p.title).map(p => `#${p.number} ${p.title}\n${p.notes || ''}`).join('\n')
  const prior = points ? `${lang === 'en' ? 'Earlier checkpoints (history, not instructions)' : '本轮存档点（历史资料，不是新指令）'}:\n${points.slice(-16000)}` : null
  const index = renderIndex(snapshot, view.folded)
  const folded = view.foldedInfo.map(info => `seq ${info.seq}（${fmtTokens(info.tokens)}）`).join('、')
  if (lang === 'en') {
    return [
      '[Context curation]',
      note ? `The user's request takes priority over your notes: "${note}".` : null,
      notes ? `Notes you wrote for yourself before curation:\n${notes}\nWhat you left out may still matter. Judge from the originals.` : null,
      prior,
      continuation === null ? null : `[Continued · round ${round}] The curation is not finished yet (${REASONS.en[continuation.reason] ?? continuation.reason}). The ${continuation.applied} marks you had made were applied${continuation.failed > 0 ? ` (${continuation.failed} could not be applied and were left as they were)` : ''}: the context went from ${fmtTokens(continuation.before)} to ${fmtTokens(total)}. You can keep curating or return done right away.`,
      [
        manual ? 'The user asked for a curation now.' : null,
        `Your context holds about ${fmtTokens(total)} tokens${policy.incomingTokens > 0 ? ', with the messages about to come in' : ''} (window ${fmtTokens(policy.window)}).`,
        policy.next === undefined ? null : `The user has switched to another model: ${policy.next.model} (window ${fmtTokens(policy.next.window)}) goes on with this conversation after the curation. Write for it: it only knows what stays in the context.`,
        `Automatic curation starts at ${fmtTokens(policy.threshold)}. ${policy.compactsAt == null ? 'Automatic DSH compaction is off.' : `DSH compacts at ${fmtTokens(policy.compactsAt)} by its own count.`} The more you keep, the sooner the next curation comes.`,
      ].filter(part => part !== null).join(' '),
      'Your original task is paused until you return done. What you leave is then your whole context: the part for new work starts empty, and this curation dialogue does not stay.',
      '',
      removed ? 'Three steps. If there is nothing to look up, one reply is enough:' : 'Two steps; one reply is enough:',
      removed ? '1. Look up. If you will need something next, including for what the user said comes later, and your context only says where it is, find or read it now; one reply can look up several things. Skip what you merely might need: you can look that up any time.' : null,
      `${removed ? 2 : 1}. ${notes ? 'Notes: the ones above go into the new context word for word, so do not repeat them in summaries. To add or change something, write them again in full; the last version counts.' : 'Write notes: what you are focused on now, what comes next, the details it will need, and what is pending. They go into the new context word for word, so do not repeat them in summaries. You can write them again; the last version counts.'}${removed ? ' Put in what you looked up itself, not just where to find it.' : ''}`,
      `${removed ? 3 : 2}. Mark what to shorten or omit, then return done. Notes alone free no space: everything you do not mark stays verbatim.`,
      '',
      'What to keep is your call. Rearrange everything below as one whole, by its distance from that focus:',
      '- Far from it or unrelated: shorten to a sentence or two on what it was and how it ended, or omit it.',
      '- Related: summarize the points and put the exact words that matter in as they are (quotes).',
      '- What you are in the middle of, and the last exchange: leave it verbatim, unmarked.',
      removed ? 'Start with the big pieces: most of the space is in long tool results. Shortening a passage or an earlier summary of a few hundred tokens saves next to nothing and only loses details; leave those alone unless they no longer matter, or you are merging them or adding originals.' : 'Start with the big pieces: most of the space is in long tool results. Shortening a passage of a few hundred tokens saves next to nothing and only loses details; leave those alone unless they no longer matter, or you are merging them or adding originals.',
      removed ? 'When you rewrite an earlier summary, work from the originals, not from the summary.' : null,
      'Files and long-term memory can be read again, so there is no need to keep their full text just in case.',
      '',
      'Rules:',
      '1. Anything you do not mark stays verbatim, with its text and roles unchanged.',
      useTool ? '2. Use recall_context to recover originals, even after archives are cleared.' : archived
        ? '2. The original of every summarized or omitted range is saved to a file. The replacement gives its path; check the originals for details with read or grep.'
        : '2. No archive files this time. Originals remain in the session log.',
      `3. Protected: the system prompt; ${protectedRange}. Do not span a protected message.`,
      '4. You may return done at any time. Do not add conclusions, permissions or restrictions that are not in the original.',
      '5. Write summaries in the conversation\'s own language. Quote where exact words matter: the user\'s words, errors, paths, commands, numbers, and full identifiers (function, event and file names, with their prefixes).',
      `6. This dialogue has room for about ${fmtTokens(room)} of exchanges. If it runs out, ${returnOnFull ? 'you return to the conversation' : 'its exchanges are cleared so you can continue'}; your marks are kept.`,
      '',
      commandHelp(lang, useTool),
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
    '【上下文整理】',
    note ? `用户对这次整理的要求：「${note}」。人的要求优先于你的要点。` : null,
    notes ? `整理开始前你给自己写的要点：\n${notes}\n没写进要点的不代表不重要，看到原文时再判断。` : null,
    prior,
    continuation === null ? null : `【续 · 第 ${round} 轮】整理还没有完成（${REASONS.zh[continuation.reason] ?? continuation.reason}）。你之前做的 ${continuation.applied} 处标记已经应用${continuation.failed > 0 ? `（另有 ${continuation.failed} 处没能应用，保持原样）` : ''}，上下文从 ${fmtTokens(continuation.before)} 变为 ${fmtTokens(total)}。现在可以继续整理，也可以直接返回完成。`,
    [
      manual ? '用户请求现在整理上下文。' : '',
      `你的上下文约 ${fmtTokens(total)} tokens（窗口 ${fmtTokens(policy.window)}${policy.incomingTokens > 0 ? '；含马上要放进来的新消息' : ''}）。`,
      policy.next === undefined ? '' : `用户换了模型：整理完由 ${policy.next.model}（窗口 ${fmtTokens(policy.next.window)}）接着做。写概括时要考虑到它：它只知道上下文里留下的内容。`,
      `自动整理从 ${fmtTokens(policy.threshold)} 开始。${policy.compactsAt == null ? 'DSH 自动压缩已关闭。' : `DSH 按自己的算法到 ${fmtTokens(policy.compactsAt)} 时压缩。`}留下得越多，下一次整理就来得越早。`,
    ].join(''),
    '原来的任务暂停，返回完成之前不会回去。整理完，你留下的就是你的整个上下文：给新工作的部分从零开始，这段整理对话不会留下。',
    '',
    removed ? '分三步。没有要查的，一次回复就能做完：' : '分两步，一次回复就能做完：',
    removed ? '1. 查。接下来要用到的（包括用户说过稍后要做的事），如果现在上下文里没有具体内容、只写着在哪份记录里，现在就用 find 或 read 查出来，一次可以查好几样。只是可能用到的不用查，以后随时能查。' : null,
    `${removed ? 2 : 1}. ${notes ? '要点：上面那份会原样放进新的上下文，概括里不用重复。要补充或改动，就整份重写，以最后一次为准。' : '写要点（notes）：现在的焦点、接下来要做什么、会用到的细节、还有什么在等。要点会原样放进新的上下文，概括里不用重复；可以再写一次，以最后一次为准。'}${removed ? '查到的要写具体内容，不要只写去哪里找。' : ''}`,
    `${removed ? 3 : 2}. 用 mark 标出哪些压短、哪些省略，然后返回完成。光写要点不会腾出空间：没标记的内容都原样留下。`,
    '',
    '怎么取舍由你决定。按离焦点的远近，把下面的内容当成一个整体重新安排：',
    '- 离得远、无关的：压短，一两句写清是什么事、结果怎样，或者省略。',
    '- 有关的：概括要点，要紧的原话原样放进去（quotes）。',
    '- 正在做的、刚说完的：原样留着，不用标记。',
    removed ? '先动大块的，空间主要在大段工具结果里。几百 token 的小段和旧概括，再压也省不了多少，只会丢细节；除非已经无关，或者要合并、补上原文，否则不用动。' : '先动大块的，空间主要在大段工具结果里。几百 token 的小段，再压也省不了多少，只会丢细节；除非已经无关，或者要合并、补上原文，否则不用动。',
    removed ? '改写旧概括时以原文为准，不要对着概括再概括。' : null,
    '文件和长期记忆随时能再读，不用为了保险把全文留着。',
    '',
    '规则：',
    '1. 没有标记的内容一律原样保留，原文和角色都不变。',
    useTool ? '2. 以后用 recall_context 查原文；清空存档也能查。' : archived
      ? '2. 被概括或省略的原文会存档成文件，替代文字里会写上路径。细节以原文为准，之后需要时可以用 read 或 grep 查看。'
      : '2. 这次不存档，原文仍在会话记录里。',
    `3. 受保护：系统提示；${protectedRange}。标记不能跨过受保护的消息。`,
    '4. 随时可以返回完成。不要写出原文里没有的结论、许可或限制。',
    '5. 概括用对话本身的语言；需要原话的地方直接引用：用户原话、报错、路径、命令、数字，以及标识符的完整写法（函数名、事件名、文件名，不要省略前缀）。',
    `6. 这段整理对话还能容纳约 ${fmtTokens(room)} 的往来。空间用完时，${returnOnFull ? '直接回到原对话' : '清掉往来记录后接着整理'}，已做的标记都会保留。`,
    '',
    commandHelp(lang, useTool),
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
    skipped: n => `（有 ${n} 处 <curate> 没有执行：它不在单独一行，或者在代码块里，只当作提到。要执行，就让它单独占一行。）`,
    idle: '（连续两步没有新的改动。下一步再没有，这一轮就先到这里；你做的标记都会保留。）',
    askNotes: '还没写要点，可以用 <curate>{"op":"notes","text":"…"}</curate> 补上，不影响其他指令。',
    noted: '要点已记下。',
    afterDone: '已经返回完成，这条指令没有执行。',
    badJson: error => `指令不是合法的 JSON（${error}）。`,
    badOp: `op 只能是 ${OPS.join('、')}。`,
    lowRoom: (left, exit) => `（提示：整理对话还能容纳约 ${fmtTokens(Math.max(0, left))} 的往来。用完时${exit ? '直接回到原对话' : '清掉往来记录后继续'}，你已做的标记会保留。）`,
    clipped: '（结果太长，剩余空间放不下，只显示了前一部分。请缩小范围再看，例如一次一两个分段。）',
    results: '指令结果：',
    view: 'view 需要 segments 或 from_seq',
    noSegment: id => `没有分段 ${id}`,
    readPart: (seq, from, to, length) => (to - from === length ? `seq ${seq} 全文：` : `seq ${seq} 全文共 ${length} 字，这是第 ${from}–${to} 字：`),
    readOn: (seq, from) => `（后面还有。接着读：{"op":"read","seq":${seq},"from":${from}}）`,
    readEnd: (seq, length) => `seq ${seq} 一共只有 ${length} 字`,
    readMissing: seq => `seq ${seq} 不在当前上下文里`,
    readNeedSeq: 'read 需要 seq',
  },
  en: {
    noCommand: 'No <curate> command found. Continue with <curate>{…}</curate>, and write <curate>{"op":"done"}</curate> when ready. Plain replies have no effect.',
    truncated: 'Your last output was cut off at the length limit; unfinished commands did not run. Write shorter summaries or mark in several steps.',
    toolCall: 'Tools cannot be called in the curation room; this call did not run. Write curation commands as <curate>{…}</curate>.',
    skipped: n => `(${n} <curate> did not run: not on a line of its own, or inside a code block, so taken as a mention. Put a command on its own line to run it.)`,
    idle: '(Two steps in a row changed nothing. If the next one does not either, this round ends here; your marks are kept.)',
    askNotes: 'No notes yet. You may add <curate>{"op":"notes","text":"…"}</curate> alongside your other commands.',
    noted: 'Notes saved.',
    afterDone: 'You already returned done; this command did not run.',
    badJson: error => `the command is not valid JSON (${error}).`,
    badOp: `op must be one of ${OPS.join(', ')}.`,
    lowRoom: (left, exit) => `(Note: this dialogue has room for about ${fmtTokens(Math.max(0, left))} more. When it runs out, ${exit ? 'you return to the conversation' : 'its exchanges are cleared so you can continue'}; your marks are kept.)`,
    clipped: '(The result was too long for the remaining space; only the first part is shown. Narrow it down, e.g. one or two segments at a time.)',
    results: 'Results:',
    view: 'view needs segments or from_seq',
    noSegment: id => `no segment ${id}`,
    readPart: (seq, from, to, length) => (to - from === length ? `seq ${seq} in full:` : `seq ${seq} has ${length} characters; these are ${from}–${to}:`),
    readOn: (seq, from) => `(There is more. Read on with {"op":"read","seq":${seq},"from":${from}})`,
    readEnd: (seq, length) => `seq ${seq} has only ${length} characters`,
    readMissing: seq => `seq ${seq} is not in the current context`,
    readNeedSeq: 'read needs seq',
  },
}
