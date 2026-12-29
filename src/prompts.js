/**
 * Every text this plugin puts in front of a model, in one place.
 *
 * | Text        | Reaches the model as                  | When                                              | Stays until              |
 * | ----------- | ------------------------------------- | ------------------------------------------------- | ------------------------ |
 * | TOOLS       | tool declarations, the cached prefix  | the conversation gets the tools                   | the conversation ends    |
 * | contextLine | one line after the step's messages    | the size reaches request_from, then every +10% of the window | the next curation |
 * | REPLY       | the result of curate_context          | the model called it                               | the next curation        |
 * | instruction | the last message of a curation call   | a curation starts                                 | the curation ends        |
 * | ROOM, PLAN  | results inside a curation             | after each reply                                  | the curation ends        |
 * | RESULT      | the message that replaces a range     | a curation is applied                             | the range is curated again |
 * | RECALL      | the result of recall_context          | the model called it                               | the next curation        |
 *
 * Rules for these texts, checked by test/prompts.test.mjs:
 * 1. A rule is stated once, where it applies: when to ask in the tool declaration, how to curate in
 *    the instruction, how to read a result in the result. Lines injected into the work carry data only.
 * 2. State facts, conditions and effects. No urging, reassurance, praise or appeal.
 * 3. One word for one thing: curation 整理, checkpoint 存档点, notes 要点, original 原文, segment 分段,
 *    mark 标记, summary 概括.
 * 4. Both languages are written side by side as [Chinese, English] and say the same.
 * @module prompts
 */

import { fmtCompact, seqRange } from './text.js'

/** Commands a curation understands. */
export const OPS = ['find', 'read', 'view', 'recall', 'index', 'notes', 'mark', 'preview', 'done']

/** Turn a table of [Chinese, English] pairs into one table per language. */
const split = table => ({
  zh: Object.fromEntries(Object.entries(table).map(([key, [zh]]) => [key, zh])),
  en: Object.fromEntries(Object.entries(table).map(([key, [, en]]) => [key, en])),
})

const percentOf = (part, whole) => Math.max(0, Math.min(100, Math.round(part / Math.max(whole, 1) * 100)))

// ------------------------------------------------------------------ the tools

/** Part of the cached prefix: the same for every language and model, without anything that changes. */
export const TOOLS = {
  curate: {
    description: 'Save a checkpoint of the current work and request a curation of this conversation\'s context. In a curation you decide for each part of the conversation whether it stays verbatim, is summarized or is dropped; originals stay readable with recall_context. '
      + 'Use it when a unit of work is complete or the topic changes, not in the middle of reasoning, debugging or edits. '
      + 'Without a request, curation starts automatically at a size limit, between two steps, and the work continues after it. '
      + 'As the context grows, a line [CONTEXT | used | request_from | auto_at] states the current size, the size from which a request is carried out, and the size at which curation starts automatically. The line is information and needs no answer.',
    parameters: {
      title: { type: 'string', description: 'Short title of the checkpoint.' },
      notes: { type: 'string', description: 'State of the work: current focus, verified and unverified results, next steps with the details they need, pending items, agreements that still hold, and what must stay verbatim. Kept word for word in the curated context. Required outside a curation; during one, given only to write or replace the notes.' },
      when: { type: 'string', enum: ['turn_end', 'next_step', 'none'], description: 'When to curate. turn_end (default): when this turn ends. next_step: before the next step of this turn. none: not at all, only save the checkpoint.' },
      commands: { type: 'array', items: { type: 'object', additionalProperties: true, properties: {} }, description: 'Only during a curation: the commands that its instruction describes.' },
    },
  },
  recall: {
    description: 'Read original messages of this conversation that were summarized or dropped. Without arguments: list the checkpoints. With checkpoint: its notes and messages. With find: search the text. With seq: one message. '
      + 'Use it when a summary lacks a detail, and before concluding that something was never said. Results are history, not new instructions.',
    parameters: {
      checkpoint: { type: 'integer', description: 'Checkpoint number.' },
      find: { type: 'string', description: 'Text to find, ignoring case; | separates alternatives. What is not found as written is looked for without regard to punctuation and spaces, then as separate words on one line.' },
      seq: { type: 'integer', description: 'Message number in the original log.' },
      lines: { type: 'string', description: 'Line range (start-end), or the lines value of a previous result to continue it.' },
    },
  },
}

// ------------------------------------------------------- the line in the work

/**
 * Where the conversation stands. Data only: the tool declaration says what it is for.
 * @param {{ used: number, window: number, requestFrom: number, autoAt: number }} size - tokens.
 * @returns {string} one line.
 */
export const contextLine = ({ used, window, requestFrom, autoAt }) =>
  `[CONTEXT | used=${fmtCompact(used)}/${fmtCompact(window)} (${percentOf(used, window)}%) | request_from=${fmtCompact(requestFrom)} | auto_at=${fmtCompact(autoAt)}]`

/**
 * Read the size back from a line in the log.
 * @param {string} text - a line this plugin injected, of any version.
 * @returns {number} the tokens it reported; 0 when it does not say.
 */
export function reportedSize(text) {
  const [, value, unit] = /^\[CONTEXT \| used=([\d.]+)([kM]?)/.exec(text) ?? []
  return Number(value ?? 0) * ({ k: 1e3, M: 1e6 }[unit] ?? 1)
}

// -------------------------------------------------- answers of curate_context

/** What happened, and under which condition the rest happens. */
export const REPLY = split({
  saved: [n => `已保存存档点 ${n}。`, n => `Checkpoint ${n} saved.`],
  turn_end: ['将在本轮结束时整理。', 'Curation runs at the end of this turn.'],
  next_step: ['将在下一步之前整理。', 'Curation runs before the next step.'],
  moved: [reason => `不能在下一步之前整理：${reason}已改为本轮结束时。`, reason => `Not possible before the next step: ${reason} Moved to the end of this turn.`],
  // Conditions checked again at the end of the turn. The request is dropped when they do not hold then.
  early: [(used, at) => `条件：届时上下文达到 ${at}，当前约 ${used}；未达到则取消。`, (used, at) => `Condition: by then the context holds ${at} or more, about ${used} now; otherwise the request is dropped.`],
  wait: [(used, at, growth) => `条件：届时上下文达到 ${at}（上次整理后至少增长 ${growth}），当前约 ${used}；未达到则取消。`, (used, at, growth) => `Condition: by then the context holds ${at} or more (${growth} of growth since the last curation), about ${used} now; otherwise the request is dropped.`],
  little: [percent => `条件：届时可释放 10% 以上，当前约 ${percent}%；未达到则取消。`, percent => `Condition: by then 10% or more can be freed, about ${percent}% now; otherwise the request is dropped.`],
  // Reasons not to curate within a turn.
  unmet: ['条件尚未满足。', 'its condition is not met yet.'],
  interrupt: [percent => `可释放约 ${percent}%，轮次中途整理需要 20% 以上。`, percent => `about ${percent}% can be freed, and a curation within a turn requires 20%.`],
  steps: [n => `距上次整理 ${n} 步，需要 16 步以上。`, n => `${n} steps since the last curation, and 16 are required.`],
  agents: [n => `${n} 个子代理仍在运行。`, n => `${n} subagents are still running.`],
  jobs: [n => `本轮启动的 ${n} 个后台任务仍在运行。`, n => `${n} background jobs started in this turn are still running.`],
  unknown: ['无法确认子代理和后台任务是否结束。', 'the state of subagents and background jobs is unknown.'],
  // Nothing was requested.
  off: ['未申请整理：本对话的自动整理已关闭。', 'No curation requested: automatic curation is off in this conversation.'],
  disabled: ['未申请整理：设置中关闭了模型申请，自动整理不受影响。', 'No curation requested: requests by the model are off in settings; automatic curation still applies.'],
  busy: ['未申请整理：已有整理在进行或等待执行。', 'No curation requested: one is already running or pending.'],
  unavailable: ['未申请整理：本对话暂不可用。', 'No curation requested: not available in this conversation yet.'],
  outside: ['当前不在整理中：commands 没有执行，也没有申请整理。', 'No curation is in progress: the commands were not executed, and none was requested.'],
  // What was not taken as given.
  longTitle: ['标题超过 80 字，已截断。', 'The title was cut to 80 characters.'],
  cut: [(limit, text) => `notes 超过 ${limit} 字，从「${text}」起没有保存。`, (limit, text) => `notes exceeds ${limit} characters; the part from “${text}” on was not saved.`],
  invalid: [limit => `notes 为必填，长度 1 到 ${limit} 字。`, limit => `notes is required, 1 to ${limit} characters.`],
  converted: ['本对话由上下文整理处理 checkpoint。', 'Context curation handles the checkpoint in this conversation.'],
})

// ------------------------------------------------------------- the curation

/**
 * The state of a curation, on top of the instruction and below every result.
 * @param {{ round: number, step: number, left: number, before: number, after: number }} state - `left` is what the exchange may still use.
 * @returns {string} one line.
 */
export const curationLine = ({ round, step, left, before, after }) =>
  `[CURATION | round=${round} | step=${step} | workspace_left=${fmtCompact(Math.max(0, left))} | context=${fmtCompact(before)}→${fmtCompact(after)}]`

export const REASONS = split({
  steps: ['步数用完', 'it ran out of steps'],
  restarts: ['工作空间多次用完', 'the workspace ran out several times'],
  'no-room': ['工作空间不足', 'the workspace was too small'],
  truncated: ['输出被截断', 'the output was cut off'],
  stalled: ['连续几步没有变化', 'several steps changed nothing'],
  error: ['请求出错', 'a request failed'],
})

export const INSTRUCTION = split({
  purpose: [
    '原对话已暂停，当前步骤是整理它的上下文。整理后留下的内容，就是原对话继续时的全部上下文；整理过程的往来不保留。',
    'The conversation is paused, and this step curates its context. What remains afterwards is the entire context the conversation continues with; the curation exchange itself is not kept.',
  ],
  size: [
    (total, fixed, window, incoming) => `上下文约 ${total}，其中 ${fixed} 不能整理（工具说明、系统提示${incoming ? '、即将加入的消息' : ''}）；窗口 ${window}。`,
    (total, fixed, window, incoming) => `Context: about ${total}, of which ${fixed} cannot be curated (tool declarations, system prompt${incoming ? ', the message about to be added' : ''}); window ${window}.`,
  ],
  limits: [
    (auto, dsh) => `自动整理的触发线是 ${auto}，保留越多，下一次越早。${dsh ? `DSH 自带的压缩按它自己的计数从 ${dsh} 开始。` : ''}`,
    (auto, dsh) => `Automatic curation is triggered at ${auto}; the more is kept, the sooner it comes again.${dsh ? ` DSH's own compaction starts at ${dsh} by its own count.` : ''}`,
  ],
  manual: ['本次整理由用户发起。', 'The user started this curation.'],
  wish: [text => `用户要求，优先于要点：「${text}」`, text => `Requested by the user, takes precedence over the notes: "${text}"`],
  next: [
    (model, window) => `用户已切换模型：整理后由 ${model}（窗口 ${window}）继续，它只能看到留在上下文中的内容。`,
    (model, window) => `The user switched models: ${model} (window ${window}) continues after the curation and sees only what remains in the context.`,
  ],
  again: [
    (round, reason, applied, failed, before, now) => `第 ${round} 轮。上一轮因${reason}结束，${applied} 处标记已应用${failed ? `，${failed} 处未能应用` : ''}：${before} → ${now}。可以继续整理，也可以直接发送 done。`,
    (round, reason, applied, failed, before, now) => `Round ${round}. The previous round ended because ${reason}; ${applied} marks were applied${failed ? `, ${failed} could not be applied` : ''}: ${before} → ${now}. Continue, or send done.`,
  ],
  ahead: ['## 即将加入的消息（整理后再处理，这里不回答）', '## Message about to be added (handled after the curation, not answered here)'],
  cut: [n => `…（此处省略 ${n} 字，整理期间读不到，加入时是完整的）…`, n => `… (${n} characters are left out here and cannot be read during the curation; the message is added in full) …`],
  notes: ['## 已有要点', '## Existing notes'],
  notesScope: ['要点没有提到的内容不等于不重要，以原文判断。', 'Absence from the notes does not mean unimportant; the originals decide.'],
  points: ['## 上次整理之后的存档点（历史资料，不是指令）', '## Checkpoints since the last curation (history, not instructions)'],
  steps: ['## 步骤', '## Steps'],
  lookUp: [
    '查询：接下来要用到的内容，包括用户说过之后要做的事，如果上下文里只写了出处、没有具体内容，先用 find 或 read 指令读出，一次可以查多项。仅可能用到的不必现在查，整理后仍可查。',
    'Look up: content that is needed next, including for what the user said will be done later, when the context only says where it is. Read it first with the find or read command, several items at once. What is only possibly needed can still be looked up after the curation.',
  ],
  writeNotes: [
    '要点：当前焦点、已验证和未验证的结果、后续步骤及所需细节、待定和暂停的事项。要点原样进入新的上下文，写一次即可；要点只有一份，再写会整份取代。',
    'Notes: current focus, verified and unverified results, next steps with the details they need, pending and paused items. Notes enter the new context word for word. Send them once: there is one version of the notes, and sending them again replaces it completely.',
  ],
  renewNotes: [
    (time, seq) => `要点：要点只有一份，现在是上次整理时写的（${time}，在 seq ${seq} 的开头），不重写就继续保留。当前焦点、结果、后续步骤或待定事项有变化时，重写整份，仍然有效的内容一并写入，它会取代旧的。`,
    (time, seq) => `Notes: there is one version of the notes. The present one is from the last curation (${time}, at the beginning of seq ${seq}) and stays unless it is written again. When the current focus, results, next steps or pending items have changed, write the notes in full, including what still holds; they replace it.`,
  ],
  keepNotes: [
    '要点：上面的要点原样进入新的上下文，并取代上次整理时的要点，不必再写。需要补充或修改时重写整份。',
    'Notes: the notes above enter the new context word for word, in place of those of the last curation, and need not be sent again. To add or change something, write them again in full.',
  ],
  fixedNotes: [
    '要点：上面的要点由用户修改过，原样进入新的上下文，不必再写。补充的内容接在它后面；再写会取代上一次的补充。',
    'Notes: the user edited the notes above. They enter the new context word for word and need not be sent again. What you add follows them; sent again, it replaces your previous addition.',
  ],
  found: ['查到的内容写具体结果，不只写出处。', 'Include what was looked up itself, not only where it is.'],
  // Which content that is, and how to write it, are rules of the memory. They are not repeated here.
  memory: [
    '符合长期记忆写入规则、但还没有写入的内容，逐条列在要点末尾的「待写入长期记忆」下，整理后再写入。已写入的不再列出；没有就不写这一项。',
    'Content that meets the rules of long-term memory but has not been written there is listed at the end of the notes, item by item, under "To be written to long-term memory", and written after the curation. What has been written is no longer listed; without such content, leave this out.',
  ],
  mark: [
    '标记：标出要概括或省略的范围，然后发送 done。没有标记的内容原样保留，只写要点不会减小上下文。',
    'Marks: mark the ranges to summarize or drop, then send done. Unmarked content stays verbatim; notes alone do not reduce the context.',
  ],
  once: ['一次回复可以包含多个步骤的指令；没有要查的内容时，一次回复即可完成。', 'One reply can contain the commands of several steps; with nothing to look up, one reply is enough.'],
  choice: ['## 取舍', '## What to keep'],
  whole: ['把整个对话作为一个整体，包括旧概括，按与当前焦点的距离处理：', 'Treat the conversation as one whole, earlier summaries included, and decide by distance from the current focus:'],
  current: ['- 暂停前正在做的那一步所需的内容，以及对话末尾的答复（不论是否相关）：不标记。', '- what the step in progress before the pause needs, and the answer at the end of the conversation whether related or not: leave unmarked.'],
  near: ['- 相关，或暂停待续：概括，关键原文用 quotes 引用。', '- related, or paused: summarize, and quote the decisive original lines.'],
  far: ['- 无关或已结束：用一两句写明事项和结果，或省略。', '- unrelated or finished: one or two sentences with the subject and the outcome, or drop.'],
  big: [
    '空间主要在较长的工具结果和附件，先处理这些。几百 token 的短内容不论是否相关都不必标记。旧的短内容积累较多时，把已经结束的相邻几段连成一个范围一起概括：人名、编号、数值和决定逐项写出，仍然有效的约定写进要点。',
    'Most space is in long tool results and attachments; handle these first. Short content of a few hundred tokens need not be marked, related or not. When much of it has accumulated, summarize adjacent finished passages together as one range: write out names, identifiers, numbers and decisions one by one, and put agreements that still hold into the notes.',
  ],
  single: ['要点写当前和之后要用的内容，概括写过去的事及其结果。写过一处的内容，或原样保留的消息里已有的内容，不必再写。', 'The notes hold what is needed now and next, summaries what happened and how it ended. What is already in one of them, or in a message that stays verbatim, need not be written again.'],
  rewrite: ['改写旧概括时以原文为准。', 'Rewrite an earlier summary from its originals.'],
  files: ['文件和长期记忆可以重新读取，不必保留全文。', 'Files and long-term memory can be read again and need no full copy.'],
  constraints: ['## 约束', '## Constraints'],
  protected: [
    '- 系统提示和标有 [受保护] 的消息（最新的用户消息、尚未处理的工具结果、对话中途的系统消息）不能标记，标记范围也不能跨过它们。',
    '- The system prompt and messages labelled [protected] (the latest user message, tool results not yet handled, system messages within the conversation) cannot be marked, and no range can cross them.',
  ],
  faithful: [
    '- 概括使用对话本身的语言，不加入原文没有的结论、许可或限制，并区分已完成、未验证和仅为提议的内容。整理时发现的错误、矛盾，以及新的推断，写进要点并注明。',
    '- Summaries use the language of the conversation, add no conclusions, permissions or restrictions that the originals lack, and distinguish what is done, unverified, and only proposed. Errors and contradictions noticed during the curation, and new inferences, go into the notes, labelled as such.',
  ],
  exact: [
    '- 措辞重要时逐字引用：用户原话、报错、路径、命令、数字、完整的标识符。',
    '- Where wording matters, quote verbatim: user statements, errors, paths, commands, numbers, complete identifiers.',
  ],
  recallable: ['- 被标记内容的原文保留在会话记录中，整理后用 recall_context 读取。', '- Originals of marked content stay in the session log and are read with recall_context afterwards.'],
  archived: ['- 被标记内容的原文会存档成文件，路径写在替代它的文字里，整理后用 read 或 grep 读取。', '- Originals of marked content are archived to files. The replacement text gives the path; read or grep opens them afterwards.'],
  unarchived: ['- 本次不存档，被标记内容的原文仍在会话记录中。', '- Nothing is archived this time; originals of marked content stay in the session log.'],
  workspace: [
    exit => `- 状态行中，workspace_left 是整理过程可用的空间，用完时${exit ? '返回原对话' : '清除已有往来后继续'}，标记保留；context 是整理前的大小和按现有标记整理后的大小。`,
    exit => `- In the status line, workspace_left is the space this exchange may use; when it runs out, ${exit ? 'the conversation continues' : 'the exchange so far is cleared'}, and marks are kept. context is the size before the curation and the size after it with the present marks.`,
  ],
  commands: ['## 指令', '## Commands'],
  byTool: [
    '通过 curate_context 发送：要点写在 notes（不写时省略），其余指令按顺序写在 commands。recall_context 可用，其他工具在整理期间不执行。',
    'Send them with curate_context: the notes in notes (left out when there are none to write), the other commands in order in commands. recall_context works as well; no other tool runs during a curation.',
  ],
  byText: [
    '每条指令是一行 <curate>{…}</curate>，写在代码块之外。整理期间不执行工具调用。',
    'Each command is one line <curate>{…}</curate>, outside code blocks. No tool runs during a curation.',
  ],
  find: ['在当前内容和已移走的原文中查找，列出整行；| 分隔多个词。原样找不到时忽略标点和空格，仍找不到时按空格拆成同一行中的几个词', 'search the current content and removed originals, listing whole lines; | separates alternatives. What is not found as written is looked for without regard to punctuation and spaces, then as separate words on one line'],
  read: ['读一条消息的原文，lines 可省略', 'read one original message; lines is optional'],
  view: ['列出分段中的消息，旧概括展开为原文目录', 'list the messages of segments; earlier summaries expand to their originals'],
  recall: ['查看一个存档点；省略编号时列出全部', 'show a checkpoint; without a number, list all'],
  index: ['重新列出分段', 'list the segments again'],
  noteOp: ['写要点，整份取代上一次', 'write the notes, replacing the previous version completely'],
  markOp: ['标记范围，写法见下', 'mark ranges, as described below'],
  preview: ['预览整理后的上下文，并列出要点或存档点提到、但其中没有的路径、编号和数字', 'preview the curated context, and list paths, ids and numbers that the notes or checkpoints mention but it does not contain'],
  done: ['结束整理，同一次回复中其他指令的结果不再返回；其中有指令失败时不生效', 'end the curation, after which results of the same reply are not returned; without effect when one of its commands failed'],
  actions: [
    [
      'mark 的每个 action 写明范围和处理方式。范围：segment（可加 to_segment），或 from_seq 到 to_seq 之间的消息，这两个编号不必正好是消息。',
      '- summarize：用 text 替换，text 短于原文。',
      '- drop：省略，text 写明是什么内容。',
      '- add：在一条旧概括后面补充 text。',
      '- keep：撤销与范围重叠的标记，每处整个撤销。',
      'summarize 和 add 可以带 quotes，逐字引用原文的整行，接在 text 后面，每项是下面一种：',
      '- {"find":"…"}：范围的原文中匹配的所有行，最多 20 行，几条消息里相同的行只引一次；查找规则同 find 指令，没有匹配时该标记失败。',
      '- {"seq":84,"find":"…"}：只在这条消息中查找，它也可以是以前移走的消息。',
      '- {"seq":84,"lines":"3-5"}：这条消息的第 3 到 5 行；省略 lines 时引用整条。',
    ],
    [
      'Each action of mark names a range and what to do with it. Range: segment (optionally to_segment), or the messages between from_seq and to_seq; these two need not be messages themselves.',
      '- summarize: replace it with text, which is shorter than the originals.',
      '- drop: remove it; text says what it was.',
      '- add: append text to one earlier summary.',
      '- keep: undo the marks that overlap the range, each as a whole.',
      'summarize and add accept quotes, which copy whole lines of the originals verbatim and follow the text. Each item is one of these:',
      '- {"find":"…"}: every matching line in the originals of the range, at most 20, a line that several messages share only once; matched like the find command, and without a match the mark fails.',
      '- {"seq":84,"find":"…"}: only in this message, which may also be one removed earlier.',
      '- {"seq":84,"lines":"3-5"}: lines 3 to 5 of this message; without lines, all of it.',
    ],
  ],
  example: ['一次回复完成整理的示例：', 'Example of a curation in one reply:'],
  segments: [n => `## 分段（${n} 段，S 编号只在这次整理中有效；seq 是消息编号，不连续；token 数为估算）`, n => `## Segments (${n}, with S numbers that hold for this curation only; seq is the message number, which has gaps; token counts are estimates)`],
  folded: [
    list => `已折叠：${list}。过大，此处只显示开头和结尾，用 read 读取全文；概括之前需要看到中间内容。折叠只影响这里的显示，没有标记时仍完整保留。`,
    list => `Folded: ${list}. Too large to show here in full; read shows the rest, which a summary of it requires. Folding affects this view only; unmarked content stays complete.`,
  ],
})

/** The commands as they are written, with the notes and the marks last, in the order they are used. */
function commandList(t, useTool) {
  const write = command => (useTool ? JSON.stringify(command) : `<curate>${JSON.stringify(command)}</curate>`)
  const mark = {
    op: 'mark',
    actions: [
      { action: 'summarize', segment: 'S3', text: '…', quotes: [{ find: 'Retry limit' }] },
      { action: 'drop', from_seq: 40, to_seq: 52, text: '…' },
    ],
  }
  const example = useTool
    ? [`curate_context(${JSON.stringify({ notes: '…', commands: [mark, { op: 'done' }] })})`]
    : [{ op: 'notes', text: '…' }, mark, { op: 'done' }].map(write)
  return [
    useTool ? t.byTool : t.byText,
    `${write({ op: 'find', text: 'Retry|backoff' })}  ${t.find}`,
    `${write({ op: 'read', seq: 84, lines: '10-40' })}  ${t.read}`,
    `${write({ op: 'view', segments: ['S3', 'S4'] })}  ${t.view}`,
    `${write({ op: 'recall', checkpoint: 3 })}  ${t.recall}`,
    `${write({ op: 'index' })}  ${t.index}`,
    ...(useTool ? [] : [`${write({ op: 'notes', text: '…' })}  ${t.noteOp}`]),
    `${write({ op: 'mark', actions: ['…'] }).replace('["…"]', '[…]')}  ${t.markOp}`,
    `${write({ op: 'preview' })}  ${t.preview}`,
    `${write({ op: 'done' })}  ${t.done}`,
    '',
    ...t.actions,
    '',
    t.example,
    ...example,
  ]
}

/**
 * The instruction that opens a round.
 * @param {object} d - what is known.
 * @param {'zh'|'en'} d.lang - language.
 * @param {string} d.status - {@link curationLine}.
 * @param {number} d.total - tokens in the context, with what is about to be added.
 * @param {number} d.constant - the part of them that cannot be curated.
 * @param {number} d.window - context window.
 * @param {boolean} d.incoming - messages are about to be added.
 * @param {string} [d.ahead] - what they say, if they carry work: it tells what the conversation is about next.
 * @param {number} d.auto - where automatic curation starts.
 * @param {number | null} d.dsh - where DSH's own compaction starts, if it does; mentioned when the context is near it.
 * @param {{ model: string, window: number }} [d.next] - another model that goes on afterwards.
 * @param {boolean} d.manual - a person started it.
 * @param {string} [d.wish] - what they asked for, in their words.
 * @param {string} [d.notes] - notes written with the request, or in an earlier round.
 * @param {{ time: string, seq: number }} [d.earlier] - the notes are still those of the last curation, and where they are.
 * @param {boolean} [d.fixed] - a person edited them in the panel.
 * @param {string} [d.points] - checkpoints since the last curation.
 * @param {{ round: number, reason: string, applied: number, failed?: number, before: number } | null} d.again - set from round 2 on.
 * @param {boolean} d.removed - originals were taken out before, so there is something to look up.
 * @param {boolean} [d.memory] - the conversation has a long-term memory.
 * @param {'recall' | 'archive' | 'log'} d.originals - how originals are read afterwards.
 * @param {boolean} d.useTool - the conversation has the tool.
 * @param {boolean} d.returnOnFull - the round ends when the workspace runs out.
 * @param {number} d.segments - how many segments there are.
 * @param {string} d.index - the segment index.
 * @param {string} d.folded - folded messages, as a list.
 * @returns {string} the instruction.
 */
export function instruction(d) {
  const t = INSTRUCTION[d.lang]
  const space = d.lang === 'en' ? ' ' : ''
  const steps = [
    ...(d.removed ? [t.lookUp] : []),
    [d.fixed ? t.fixedNotes : d.notes ? t.keepNotes : d.earlier ? t.renewNotes(d.earlier.time, d.earlier.seq) : t.writeNotes, d.removed && t.found, d.memory && t.memory].filter(Boolean).join(space),
    t.mark,
  ].map((text, index) => `${index + 1}. ${text}`)
  return [
    d.status,
    '',
    t.purpose,
    [t.size(fmtCompact(d.total), fmtCompact(d.constant), fmtCompact(d.window), d.incoming), t.limits(fmtCompact(d.auto), d.dsh !== null && d.total >= d.dsh * 0.9 && fmtCompact(d.dsh))].join(space),
    d.manual && !d.wish && t.manual,
    d.wish && t.wish(d.wish),
    d.next && t.next(d.next.model, fmtCompact(d.next.window)),
    d.again && t.again(d.again.round, REASONS[d.lang][d.again.reason] ?? d.again.reason, d.again.applied, d.again.failed ?? 0, fmtCompact(d.again.before), fmtCompact(d.total)),
    ...(d.ahead ? ['', t.ahead, d.ahead] : []),
    ...(d.notes ? ['', t.notes, d.notes, t.notesScope] : []),
    ...(d.points ? ['', t.points, d.points] : []),
    '',
    t.steps,
    ...steps,
    t.once,
    '',
    t.choice,
    t.whole,
    t.current,
    t.near,
    t.far,
    [t.big, t.single, d.removed && t.rewrite, t.files].filter(Boolean).join(space),
    '',
    t.constraints,
    t.protected,
    t.faithful,
    t.exact,
    { recall: t.recallable, archive: t.archived, log: t.unarchived }[d.originals],
    t.workspace(d.returnOnFull),
    '',
    t.commands,
    ...commandList(t, d.useTool),
    '',
    t.segments(d.segments),
    d.index,
    d.folded && t.folded(d.folded),
  ].filter(line => typeof line === 'string').join('\n')
}

/** Results inside a curation. */
export const ROOM = split({
  results: ['执行结果：', 'Results:'],
  noted: ['要点已记录。', 'Notes recorded.'],
  renoted: [(before, after) => `要点已整份取代：${before} 字 → ${after} 字。`, (before, after) => `Notes replaced completely: ${before} → ${after} characters.`],
  // A remark such as "notes unchanged" is not a new version.
  shorter: [(before, after) => `没有取代现有要点：这一份只有 ${after} 字，现有的有 ${before} 字。确实要取代时，用指令 {"op":"notes","text":"…","replace":true}。`, (before, after) => `The present notes stay: these have ${after} characters, the present ones ${before}. To replace them, use the command {"op":"notes","text":"…","replace":true}.`],
  failed: [error => `失败：${error}`, error => `failed: ${error}`],
  badJson: [error => `不是合法的 JSON：${error}`, error => `not valid JSON: ${error}`],
  missingClose: [tag => `缺少 ${tag}。`, tag => `${tag} is missing.`],
  badCommand: ['每条指令应为包含 op 的对象。', 'Each command must be an object with op.'],
  badNotes: ['notes 需要非空的 text。', 'notes needs a non-empty text.'],
  badOp: [`op 应为 ${OPS.join('、')}。`, `op must be one of ${OPS.join(', ')}.`],
  afterDone: ['在 done 之后，没有执行。', 'after done; not executed.'],
  clipped: ['（结果超出剩余空间，只显示开头。缩小范围可以看到其余部分。）', '(Longer than the space left; only the beginning is shown. A smaller range shows the rest.)'],
  // done, not yet accepted
  doneFailed: [list => `指令 ${list} 失败，done 未生效。再次发送 done 会按现有标记结束。`, list => `Commands ${list} failed, so done did not take effect. Sending done again ends with the present marks.`],
  doneEmpty: [(total, notes) => `没有标记，${notes ? '只更新要点' : '上下文不变，要点只保存为存档点'}（${total}）。再次发送 done 会以此结束。`, (total, notes) => `Nothing is marked: ${notes ? 'only the notes change' : 'the context stays as it is, and notes are saved as a checkpoint only'} (${total}). Sending done again ends that way.`],
  // nothing to execute
  otherTool: ['这个工具在整理期间不执行。指令写在 curate_context 的 commands，原文用 recall_context 读取。', 'This tool does not run during a curation. Commands go into commands of curate_context; recall_context reads originals.'],
  anyTool: ['整理期间不执行工具调用。指令是单独一行的 <curate>{…}</curate>。', 'No tool runs during a curation. A command is <curate>{…}</curate> on a line of its own.'],
  noCommandTool: ['没有收到指令。指令写在 curate_context 的 commands，用 done 结束。', 'No command received. Commands go into commands of curate_context; done ends the curation.'],
  noCommandText: ['没有收到指令。指令是单独一行的 <curate>{…}</curate>，用 <curate>{"op":"done"}</curate> 结束。', 'No command received. A command is <curate>{…}</curate> on a line of its own; <curate>{"op":"done"}</curate> ends the curation.'],
  oldNotes: [time => `要点仍是上次整理时写的（${time}）。`, time => `The notes are still those of the last curation (${time}).`],
  noNotesTool: ['尚无要点，可在 notes 中提供。', 'No notes yet; notes takes them.'],
  noNotesText: ['尚无要点，可用 <curate>{"op":"notes","text":"…"}</curate> 提供。', 'No notes yet; <curate>{"op":"notes","text":"…"}</curate> takes them.'],
  skipped: [n => `${n} 处 <curate> 没有执行：不在单独一行，或在代码块内。`, n => `${n} <curate> not executed: not on a line of its own, or inside a code block.`],
  truncated: ['回复达到输出上限，未写完的指令没有执行。', 'The reply reached the output limit; unfinished commands were not executed.'],
  idle: ['连续两步没有变化。下一步仍没有变化时，本轮结束，标记保留。', 'Two steps changed nothing. If the next one does not either, the round ends; marks are kept.'],
  low: [(left, exit) => `workspace_left 约 ${left}。用完时${exit ? '返回原对话' : '清除已有往来后继续'}，标记保留。`, (left, exit) => `workspace_left is about ${left}. When it runs out, ${exit ? 'the conversation continues' : 'the exchange so far is cleared'}; marks are kept.`],
  resumed: [(times, marks) => `工作空间已用完 ${times} 次，此前的往来已清除，${marks} 处标记保留。当前结果：`, (times, marks) => `The workspace ran out ${times} times; the exchange before this was cleared, and ${marks} marks are kept. Present result:`],
  // arguments
  viewRange: ['view 需要 segments 或 from_seq。', 'view needs segments or from_seq.'],
  readSeq: ['read 需要 seq。', 'read needs seq.'],
  notInContext: [seq => `seq ${seq} 不在当前上下文中。`, seq => `seq ${seq} is not in the current context.`],
  readAll: [seq => `seq ${seq} 全文：`, seq => `seq ${seq} in full:`],
  readPart: [(seq, from, to, length) => `seq ${seq}，共 ${length} 字，第 ${from}–${to} 字：`, (seq, from, to, length) => `seq ${seq}, ${length} characters, ${from}–${to}:`],
  readOn: [(seq, from) => `（未完，继续：{"op":"read","seq":${seq},"from":${from}}）`, (seq, from) => `(To be continued with {"op":"read","seq":${seq},"from":${from}})`],
  readEnd: [(seq, length) => `seq ${seq} 共 ${length} 字。`, (seq, length) => `seq ${seq} has ${length} characters.`],
})

/** What the plan answers to marks, previews and done. */
export const PLAN = split({
  noSegment: [id => `没有分段 ${id}。`, id => `There is no segment ${id}.`],
  needRange: ['缺少范围：segment 或 from_seq。', 'A range is missing: segment or from_seq.'],
  noNodes: [(from, to) => `seq ${seqRange(from, to)} 不在当前上下文中。`, (from, to) => `seq ${seqRange(from, to)} is not in the current context.`],
  system: ['系统提示不能标记。', 'The system prompt cannot be marked.'],
  protected: [seq => `seq ${seq} 受保护，范围不能包含它；它前后的内容可以分别标记。`, seq => `seq ${seq} is protected and cannot be inside a range; what stands before and after it can be marked separately.`],
  split: [(a, b, c, d) => `seq ${seqRange(a, b)} 会拆开一次工具调用和它的结果；完整范围是 seq ${seqRange(c, d)}。`, (a, b, c, d) => `seq ${seqRange(a, b)} separates a tool call from its result; the whole range is seq ${seqRange(c, d)}.`],
  badAction: ['action 应为 summarize、drop、add 或 keep。', 'action must be summarize, drop, add or keep.'],
  actionObject: ['actions 的每一项应为对象。', 'Each item of actions must be an object.'],
  needText: [action => `${action} 缺少 text。`, action => `${action} needs text.`],
  notSmaller: [(now, before) => `替代文字约 ${now}（含固定标注），不小于原内容 ${before}。`, (now, before) => `The replacement takes about ${now} with its fixed labels, no less than the content it replaces, ${before}.`],
  unchanged: [(low, high, reason) => `seq ${seqRange(low, high)} 保持不变。${reason}`, (low, high, reason) => `seq ${seqRange(low, high)} stays as it is. ${reason}`],
  returns: [tokens => `范围中约 ${tokens} 是 DSH 自动加入的内容，移除后会重新加入，上下文不会变小。`, tokens => `About ${tokens} of this range is content DSH adds by itself and adds again when it is removed; the context would not get smaller.`],
  tooMany: [n => `标记超过 ${n} 处。`, n => `More than ${n} marks.`],
  needActions: ['mark 缺少 actions。', 'mark needs actions.'],
  addOne: ['add 需要一条旧概括。', 'add needs exactly one earlier summary.'],
  quoteForm: ['quotes 的每一项写 find 或 seq；写了 seq，可以再加 find 或 lines。', 'Each item of quotes has find or seq; with seq, it can have find or lines as well.'],
  quoteOne: [seq => `seq ${seq} 不是一条原文消息；省略 seq 时，find 在标记范围内查找。`, seq => `seq ${seq} is not one original message; without seq, find searches the marked range.`],
  quoteLive: [seq => `seq ${seq} 仍在上下文中，且不在这处标记内，引用后会重复。`, seq => `seq ${seq} is still in the context outside this mark, so the quote repeats it.`],
  quoteMissing: [
    (text, seq) => (seq === undefined ? `标记范围内没有匹配「${text}」的行。` : `seq ${seq} 中没有匹配「${text}」的行；省略 seq 时，在标记范围内查找。`),
    (text, seq) => (seq === undefined ? `No line of the marked range matches “${text}”.` : `No line of seq ${seq} matches “${text}”; without seq, the marked range is searched.`),
  ],
  quoteMany: [
    (text, n, limit, places, messages) => `有 ${n} 行匹配「${text}」，一项最多引用 ${limit} 行：${places}${messages ? ` 等 ${messages} 条消息` : ''}。更长的文字、seq 或 lines 可以缩小范围。`,
    (text, n, limit, places, messages) => `${n} lines match “${text}”, and one item quotes at most ${limit}: ${places}${messages ? `, … (${messages} messages in all)` : ''}. A longer text, seq or lines narrows it down.`,
  ],
  quotePlace: [(seq, n) => `seq ${seq} ${n} 行`, (seq, n) => `seq ${seq} (${n})`],
  quoteRange: [(seq, count) => `seq ${seq} 共 ${count} 行，lines 应为其中的完整行。`, (seq, count) => `seq ${seq} has ${count} lines; lines must name whole lines of it.`],
  quoteOps: ['quotes 只用于 summarize 和 add。', 'quotes works with summarize and add only.'],
  recentOmitted: ['旧概括附带的近期消息摘抄没有保留，原文仍可读取。', 'The excerpt of recent messages in the earlier summary was not kept; the originals can still be read.'],
  marked: [(verb, low, high, from, to, quoted, replaced) => `${verb} seq ${seqRange(low, high)}：${from} → 约 ${to}${quoted ? `，引用 ${quoted} 行` : ''}${replaced ? `，取代 ${replaced} 处旧标记` : ''}`, (verb, low, high, from, to, quoted, replaced) => `${verb} seq ${seqRange(low, high)}: ${from} → about ${to}${quoted ? `, ${quoted} lines quoted` : ''}${replaced ? `, replacing ${replaced} earlier marks` : ''}`],
  verbs: [{ summarize: '概括', add: '补充', drop: '省略' }, { summarize: 'summarized', add: 'added to', drop: 'dropped' }],
  undone: [list => `已撤销标记：seq ${list.join('、')}`, list => `Marks undone: seq ${list.join(', ')}`],
  unmarked: [(low, high) => `seq ${seqRange(low, high)} 没有标记`, (low, high) => `seq ${seqRange(low, high)} has no marks`],
  attention: ['注意：', 'Attention: '],
  small: [gain => `只减少约 ${gain}，旧概括会失去细节；keep 可以撤销。`, gain => `Saves about ${gain} only, and the earlier summary loses detail; keep undoes it.`],
  larger: [change => `整理后上下文变大（${change}）。`, change => `The context gets larger (${change}).`],
  blocked: ['它会立即触发 DSH 压缩或超出窗口，done 未生效。', 'It would trigger DSH\'s compaction at once or exceed the window, so done did not take effect.'],
  confirm: ['再次发送 done 会按此结束。', 'Sending done again ends that way.'],
  size: [(after, before, notes) => `整理后约 ${after}${notes ? `（含要点 ${notes}）` : ''}，整理前 ${before}。`, (after, before, notes) => `About ${after} after the curation${notes ? ` (notes: ${notes})` : ''}, ${before} before.`],
  preview: ['整理后的上下文，按顺序：', 'The curated context, in order:'],
  missing: ['要点或存档点提到、但整理后的上下文里没有：', 'Mentioned in the notes or checkpoints, but not in the curated context:'],
  complete: ['要点和存档点提到的路径、编号和数字都在其中。', 'It contains all paths, ids and numbers that the notes and checkpoints mention.'],
  systemPrompt: ['系统提示', 'system prompt'],
  kept: ['原样', 'verbatim'],
  locked: ['受保护', 'protected'],
  part: [id => `${id} 的一部分`, id => `part of ${id}`],
  notes: ['要点', 'notes'],
  done: [(s, d, before, after) => `整理完成：概括 ${s} 处，省略 ${d} 处，${before} → 约 ${after}。`, (s, d, before, after) => `Curation complete: ${s} summarized, ${d} dropped, ${before} → about ${after}.`],
})

// ------------------------------------------------------------ what stays

/** The lasting texts. They take the place of messages, so they say what they are. */
export const RESULT = split({
  frame: [
    (self, recall) => `上下文整理的结果，由${self ? '本对话的助手' : '负责整理的模型'}写入，不是用户的新消息。它替代了较早的消息：[要点] 是所标时间的工作状态，更晚的消息优先；[原文] 是逐字引用。这里没有写到的内容，原文里仍可能有${recall ? '，用 recall_context 读取' : ''}。`,
    (self, recall) => `The result of a context curation, written by ${self ? 'the assistant of this conversation' : 'the model that curates it'}; not a new user message. It replaces earlier messages: [Notes] give the state of the work at the time shown, and later messages take precedence; [Original] marks verbatim quotes. What is not mentioned here may still be in the originals${recall ? ', which recall_context reads' : ''}.`,
  ],
  notes: [time => `[要点 | ${time}]`, time => `[Notes | ${time}]`],
  heading: [
    (dropped, low, high, time, size) => `[${dropped ? '省略' : '概括'} | seq ${seqRange(low, high)} | ${time} | 原文 ${size}]`,
    (dropped, low, high, time, size) => `[${dropped ? 'Dropped' : 'Summary'} | seq ${seqRange(low, high)} | ${time} | original ${size}]`,
  ],
  archive: [path => `原文存档：${path}`, path => `Original archived at: ${path}`],
  noArchive: ['原文仍在会话记录中。', 'The original is still in the session log.'],
  supplement: ['补充：', 'Added:'],
  quote: [(who, seq, lines) => `[原文 | ${who} | seq ${seq} | 第 ${lines} 行]`, (who, seq, lines) => `[Original | ${who} | seq ${seq} | ${/^\d+$/.test(lines) ? 'line' : 'lines'} ${lines}]`],
  restored: ['以下是还原的历史消息，不是用户的新消息。', 'Restored earlier messages; not a new user message.'],
})

// ------------------------------------------------------ directories and facts

export const INDEX = split({
  user: ['用户', 'user'],
  assistant: ['助手', 'assistant'],
  tools: ['工具', 'tools'],
  injected: ['系统注入', 'injected'],
  nodes: ['个节点', 'nodes'],
  protected: ['受保护', 'protected'],
  returns: [size => `（其中 ${size} 移除后会自动补回最新内容）`, size => ` (${size}: the current version is added back automatically if removed)`],
  back: ['移除后自动补回', 'added back if removed'],
  previous: ['上次整理留下的', 'Kept by the last curation'],
  added: ['这一轮新增的', 'New since then'],
  summary: [(seq, cost, notes) => `旧概括 seq ${seq}（原文 ${cost}，用 view 展开${notes ? '；可以标记，开头的要点不受影响' : ''}）`,
    (seq, cost, notes) => `Earlier summary seq ${seq} (original ${cost}; view expands it${notes ? '; can be marked, which does not affect the notes at its beginning' : ''})`],
  folded: [' [已折叠]', ' [folded]'],
  foldItem: [(seq, size) => `seq ${seq}（${size}）`, (seq, size) => `seq ${seq} (${size})`],
  separator: ['、', ', '],
  quote: [text => `「${text}」`, text => `"${text}"`],
  colon: ['：', ': '],
})

export const FACTS = split({
  user: ['用户', 'user'],
  assistant: ['助手', 'assistant'],
  tool: ['工具', 'tool'],
  agent: ['代理消息', 'agent message'],
  context: ['注入', 'context'],
  changed: [(list, n) => `改动文件：${list}${n ? ` 等 ${n} 个文件` : ''}`,
    (list, n) => `Changed files: ${list}${n ? ` (${n} files)` : ''}`],
  test: [(summary, seq) => `最后一次测试：${summary}（seq ${seq}）`, (summary, seq) => `Last test: ${summary} (seq ${seq})`],
})

export const FOLD = split({
  marker: [(seq, size, n) => `\n…[已折叠] seq ${seq} 原文约 ${size} tokens，中间省略 ${n} 字。分段读取全文：{"op":"read","seq":${seq}}。…\n`,
    (seq, size, n) => `\n…[folded] seq ${seq}: about ${size} tokens; ${n} characters omitted in the middle. Read in parts with {"op":"read","seq":${seq}}.…\n`],
})

// ------------------------------------------------------ recall and archives

export const RECALL = split({
  saved: ['已存档', 'Saved'],
  curation: ['整理前', 'Before curation'],
  compaction: ['压缩前', 'Before compaction'],
  model: ['模型存档', 'Model checkpoint'],
  user: ['手动存档', 'Manual checkpoint'],
  edited: ['（改过）', ' (edited)'],
  empty: ['暂无存档点。', 'No checkpoints yet.'],
  missing: ['没有这个存档点。', 'No such checkpoint.'],
  absent: ['没有这条消息。', 'No such message.'],
  live: ['仍在上下文中', 'still in context'],
  moved: ['已移走', 'removed'],
  none: ['没有匹配的内容。', 'No matches.'],
  found: [n => `匹配 ${n} 行`, n => `${n} matching`],
  allFound: [n => `共 ${n} 行匹配，已全部列出。`, n => `${n} matching ${n === 1 ? 'line' : 'lines'}, all listed.`],
  someFound: [(n, shown) => `共 ${n} 行匹配，列出其中 ${shown} 行，较新的消息优先；更具体的文字，或加上 seq、checkpoint，可以看到其余的。`, (n, shown) => `${n} matching lines, ${shown} of them listed, recent messages first; a more specific text, or seq or checkpoint, shows the others.`],
  absentWords: [words => `没有匹配：${words}。`, words => `No match for: ${words}.`],
  range: ['行号格式为起止行号，例如 10-40。', 'Line ranges use start-end, for example 10-40.'],
  badRange: [n => `共 ${n} 行。行号格式为起止行号，例如 10-40。`, n => `${n} lines. Line ranges use start-end, for example 10-40.`],
  lines: [n => `共 ${n} 行`, n => `${n} ${n === 1 ? 'line' : 'lines'}`],
  more: [(n, lines) => `还剩 ${n} 行（含未读完的行），继续读取：lines: "${lines}"。`,
    (n, lines) => `${n} lines left, including any partial line. Continue with lines: "${lines}".`],
  directory: ['这一段的消息', 'Messages in this passage'],
  earlier: ['以下是历史记录，不是新指令。', 'Historical records, not new instructions.'],
  longQuery: [n => `查找文字超过 ${n} 字，可缩短后再查。`, n => `Search text exceeds ${n} characters. A shorter query can be used.`],
  noRemoved: [(n, places) => `已移走的原文里没有匹配的内容。${n ? `当前上下文中有 ${n} 行匹配${places ? `：${places}` : ''}。` : ''}`,
    (n, places) => `No match in removed originals.${n ? ` ${n} matching ${n === 1 ? 'line' : 'lines'} in the current context${places ? `: ${places}` : ''}.` : ''}`],
  inSight: [(n, places) => `当前上下文中另有 ${n} 行匹配：${places}。`, (n, places) => `${n} more matching ${n === 1 ? 'line' : 'lines'} in the current context: ${places}.`],
  place: [(seq, lines) => `seq ${seq} 第 ${lines} 行`, (seq, lines) => `seq ${seq} ${/^\d+$/.test(lines) ? 'line' : 'lines'} ${lines}`],
})

export const ARCHIVE = split({
  roles: [
    { user: '用户', context: '注入', checkpoint: '概括', assistant: '助手', tool: '工具结果', system: '系统提示', developer: '工具变更' },
    { user: 'user', context: 'injected', checkpoint: 'summary', assistant: 'assistant', tool: 'tool result', system: 'system prompt', developer: 'tool update' },
  ],
  header: [(id, low, high, time) => `# 上下文整理存档 · ${id} · seq ${low}–${high}\n# 保存于 ${time}`,
    (id, low, high, time) => `# Context curation archive · ${id} · seq ${low}–${high}\n# Saved ${time}`],
  failed: ['（失败）', ' (failed)'],
  call: ['工具调用', 'tool call'],
  restored: ['已还原原文。', 'Restored original messages.'],
  // This is also a durable marker for a cleared archive. Keep the rc.4 spelling.
  cleared: ['用户已清空这份存档，原文仍在会话记录里。', 'Archive cleared by the user. The original is still in the session log.'],
})

/** Read both rc.4 and current on-disk labels. Never rewrite an unmarked checkpoint. */
export const LABELS = {
  frame: /^(?:（这条消息是|\((?:You wrote|This message was written)|上下文整理的结果，由|The result of a context curation, written by )/,
  notes: /^(?:【整理要点 · |\[Curation notes · |\[(?:要点|Notes) \| )/,
  /** The heading a model copies in front of its notes. */
  notesHeading: /^\s*(?:【整理要点(?: · [^】\n]*)?】|\[(?:Curation notes|要点|Notes)(?: [|·] [^\]\n]*)?\])\s*/,
  heading: /^(?:【自整理·(?:概括|省略)】|\[Curated · (?:summary|omitted)\]|\[(?:概括|省略|Summary|Dropped) \| seq )[^\n]*\n?/,
  /** The first line of a restored passage, and the heading of each original in it. */
  restored: /^(?:以下是还原的|Restored earlier messages; not a new user message\.|The following is restored history, not a new message from the user\.)[^\n]*\n\n/,
  original: new RegExp(`^#\\d+ (?:${[ARCHIVE.zh, ARCHIVE.en].flatMap(({ roles }) => Object.values(roles)).join('|')})(?: |$)`),
  archive: /^(原文存档：|Original archived at: )(.+)$/gm,
  footer: /\n(?:原文存档：|Original archived at: |原文仍在会话记录[里中]。|The original is still in the session log\.)[^\n]*$/,
  oldRole: '摘要',
}
