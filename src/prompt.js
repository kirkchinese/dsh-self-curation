/**
 * Model-facing text of a curation session: the opening instruction, the
 * `context_curate` tool schema, and the short nudges.
 * @module prompt
 */

import { renderIndex } from './snapshot.js'
import { fmtTokens } from './text.js'

/** Name of the only tool usable inside a curation session. */
export const CURATE_TOOL_NAME = 'context_curate'

/** JSON-schema tool declaration sent with every curation request. */
export const CURATE_TOOL = {
  name: CURATE_TOOL_NAME,
  description: 'Curate your own context during a context-curation session. op=view shows node-level detail (seq, kind, tokens, opening text) of segments or a seq range; op=mark marks ranges to summarize, drop, or keep (keep removes earlier marks); op=preview shows the scratch paper of the resulting context; op=commit finishes the session. Unmarked content is kept verbatim.',
  parameters: {
    type: 'object',
    properties: {
      op: {
        type: 'string',
        enum: ['view', 'mark', 'preview', 'commit'],
        description: 'view | mark | preview | commit',
      },
      segments: {
        type: 'array',
        items: { type: 'string' },
        description: 'view: segment ids from the index, e.g. ["S3", "S4"].',
      },
      from_seq: { type: 'integer', description: 'view: first seq of a node range.' },
      to_seq: { type: 'integer', description: 'view: last seq of a node range.' },
      actions: {
        type: 'array',
        description: 'mark: actions applied in order. Address a range with segment (optionally through to_segment) or with from_seq/to_seq.',
        items: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['summarize', 'drop', 'keep'] },
            segment: { type: 'string', description: 'Segment id such as "S3".' },
            to_segment: { type: 'string', description: 'Last segment id of a multi-segment range.' },
            from_seq: { type: 'integer' },
            to_seq: { type: 'integer' },
            text: {
              type: 'string',
              description: 'summarize: the text that replaces the range in your context. drop: one line on what was omitted and why.',
            },
          },
          required: ['action'],
        },
      },
    },
    required: ['op'],
  },
}

/**
 * The opening instruction of a curation session.
 * @param {import('./snapshot.js').Snapshot} snapshot - the session snapshot.
 * @param {{ threshold: number, target: number }} policy - resolved thresholds.
 * @returns {string} the instruction text.
 */
export function buildInstruction(snapshot, policy) {
  const { nodes, protectedFromIdx } = snapshot
  const protectedRange = protectedFromIdx < nodes.length
    ? `seq ${nodes[protectedFromIdx].seq}–${nodes[nodes.length - 1].seq}（约 ${fmtTokens(snapshot.tailTokens)}）`
    : '（无）'
  return [
    '【上下文整理】',
    `你的上下文已用约 ${fmtTokens(snapshot.totalTokens)} tokens，到了整理阈值（${fmtTokens(policy.threshold)}）。原来的任务暂停，现在由你自己整理上下文。`,
    '提交后，整理结果会替换当前上下文，你在新的上下文里接着原来的工作继续；这段整理对话本身不会留在之后的上下文里。',
    '',
    '怎么取舍由你决定。原则只有一条：按与当前关注焦点的相关性取舍——离焦点越远、越无关的内容压得越狠；超远期或明显无关的内容优先概括或省略。',
    '',
    '规则：',
    '1. 没有标记的内容一律原样保留，原文和角色都不变。',
    '2. 概括或省略的原文不会删除，之后可以用 context_recall 工具按 seq 取回；概括里可以写“细节见 seq a–b”。',
    `3. 系统提示和最近的部分 ${protectedRange} 受保护，不能改动。`,
    `4. 提交时，整理后的总量必须 ≤ ${fmtTokens(policy.target)} tokens。`,
    '5. 概括用对话本身的语言；需要原话的地方直接引用：用户原话、报错、路径、命令、数字，以及标识符的完整写法（函数名、事件名、文件名，不要省略前缀）。',
    '',
    '工具 context_curate：',
    '- op=view：查看分段细目（每个节点的 seq、类型、tokens、开头内容），参数 segments 或 from_seq/to_seq。',
    '- op=mark：标记，actions 数组；每项用 segment（可加 to_segment）或 from_seq/to_seq 指定范围，action 为 summarize（text 是替代原文的概括）、drop（text 是一句说明）或 keep（撤销该范围内的标记）。',
    '- op=preview：草稿纸，按顺序显示整理后上下文的样子和总量。',
    '- op=commit：提交，整理结束。',
    '整理过程中只能调用 context_curate。',
    '',
    `分段索引（共 ${snapshot.segments.length} 段；tokens 为估算）：`,
    renderIndex(snapshot),
    `受保护：系统提示；${protectedRange}。`,
  ].join('\n')
}

/** Sent when a curation reply contains no tool call. */
export const NUDGE_NO_CALL = '整理还没结束：请用 context_curate 继续（view / mark / preview），完成后调用 op=commit。直接回复文字不会生效。'

/** Sent when a curation reply was cut at the output cap. */
export const NUDGE_TRUNCATED = '上一条输出到了长度上限被截断，其中的工具调用没有执行。请把概括写短一些，或者分几次 mark。'

/** Returned for any tool other than context_curate during a session. */
export const OTHER_TOOL_ERROR = '整理过程中只能调用 context_curate。'
