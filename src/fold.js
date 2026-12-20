/**
 * The room's view of the context. Normally it is the context itself, so the
 * room request shares the conversation's exact prefix and its prompt cache.
 * When the context leaves the room less than `minRoomTokens`, the largest
 * nodes are folded: only their beginning and end are shown, with a marker
 * telling the model how to read the rest. Folding changes the prefix from the
 * first folded node, so it is used only when the room would not fit otherwise.
 * @module fold
 */

import { fmtTokens } from './text.js'

const HEAD_CHARS = 6000
const TAIL_CHARS = 2000
/** Nodes smaller than this are not worth folding. */
const MIN_FOLD_TOKENS = 4096
const FOLDABLE = new Set(['user', 'context', 'checkpoint', 'assistant', 'tool'])

/**
 * The fold marker placed between the shown beginning and end.
 * @param {'zh'|'en'} lang - marker language.
 * @param {number} seq - node seq.
 * @param {number} tokens - original node price.
 * @param {number} omitted - omitted characters.
 * @returns {string} the marker line.
 */
function marker(lang, seq, tokens, omitted) {
  return lang === 'en'
    ? `\n…[folded] seq ${seq}: about ${fmtTokens(tokens)} tokens; only the beginning and the end are shown, ${omitted} characters in between are omitted. Read the full text with {"op":"read","seq":${seq}} (paged).…\n`
    : `\n…【已折叠】seq ${seq} 原文约 ${fmtTokens(tokens)} tokens，这里只显示开头和结尾，中间省略约 ${omitted} 字。全文用 {"op":"read","seq":${seq}} 分页读取。…\n`
}

/**
 * Head and tail of a text with the fold marker between them.
 * @param {string} text - full text.
 * @param {string} line - the marker for this node.
 * @returns {string} the folded text, or the text itself when short enough.
 */
function foldText(text, makeLine) {
  if (text.length <= HEAD_CHARS + TAIL_CHARS + 200) return text
  const omitted = text.length - HEAD_CHARS - TAIL_CHARS
  return `${text.slice(0, HEAD_CHARS)}${makeLine(omitted)}${text.slice(-TAIL_CHARS)}`
}

/**
 * A folded copy of one node's message; roles, ids and tool pairing are kept.
 * @param {any} node - snapshot node.
 * @param {'zh'|'en'} lang - marker language.
 * @returns {any} the folded message.
 */
export function foldMessage(node, lang) {
  const message = node.message
  const makeLine = omitted => marker(lang, Number(node.seq), node.tokens, omitted)
  const joinText = blocks => blocks
    .map(block => (block.type === 'text' ? block.text : block.type === 'image' ? '[image]' : block.type === 'file' ? `[file ${block.attachment?.name ?? ''}]` : ''))
    .filter(part => part.length > 0)
    .join('\n')
  if (message.role === 'assistant') {
    const calls = message.content.filter(block => block.type === 'tool-call')
    const text = foldText(joinText(message.content.filter(block => block.type === 'text')), makeLine)
    const { replayState: _replay, ...source } = message.source ?? {}
    return Object.freeze({
      ...message,
      source,
      content: [...(text.length > 0 ? [{ type: 'text', text }] : []), ...calls],
    })
  }
  return Object.freeze({ ...message, content: [{ type: 'text', text: foldText(joinText(message.content), makeLine) }] })
}

/**
 * Build the room's view of the context.
 * @param {object} input - inputs.
 * @param {import('./snapshot.js').Snapshot} input.snapshot - the round snapshot.
 * @param {number} input.window - context window.
 * @param {number} input.extraTokens - room overhead beyond the context (instruction, output cap, safety).
 * @param {number} input.minRoomTokens - fold when less than this would remain.
 * @param {number} input.wantRoomTokens - room to restore by folding.
 * @param {(message: any) => number} input.estimate - token price of one message.
 * @returns {{ folded: Set<number>, foldedInfo: { seq: number, tokens: number, foldedTokens: number }[], replayMessages: any[], savedTokens: number }} the view.
 */
export function buildView({ snapshot, window, extraTokens, minRoomTokens, wantRoomTokens, estimate }) {
  const room = window - snapshot.totalTokens - extraTokens
  const plain = { folded: new Set(), foldedInfo: [], replayMessages: snapshot.replayMessages, savedTokens: 0 }
  if (room >= minRoomTokens) return plain
  let need = Math.max(minRoomTokens, wantRoomTokens) - room
  const candidates = snapshot.nodes
    .filter(node => node.index >= snapshot.firstIdx && node.message !== null && FOLDABLE.has(node.kind) && node.tokens >= MIN_FOLD_TOKENS)
    .sort((a, b) => b.tokens - a.tokens)
  const folded = new Set()
  const foldedInfo = []
  const replacements = new Map()
  let savedTokens = 0
  for (const node of candidates) {
    if (need <= 0) break
    const message = foldMessage(node, snapshot.lang)
    const foldedTokens = estimate(message)
    const saved = node.tokens - foldedTokens
    if (saved <= 0) continue
    folded.add(node.index)
    replacements.set(node.index, message)
    foldedInfo.push({ seq: Number(node.seq), tokens: node.tokens, foldedTokens })
    savedTokens += saved
    need -= saved
  }
  if (folded.size === 0) return plain
  return {
    folded,
    foldedInfo,
    replayMessages: snapshot.nodes
      .map(node => replacements.get(node.index) ?? node.message)
      .filter(message => message !== null),
    savedTokens,
  }
}
