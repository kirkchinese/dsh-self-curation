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
    ? `\n…[folded] seq ${seq}: about ${fmtTokens(tokens)} tokens; only the beginning and the end are shown, ${omitted} characters in between are omitted. Read the full text with {"op":"read","seq":${seq}}, part by part.…\n`
    : `\n…【已折叠】seq ${seq} 原文约 ${fmtTokens(tokens)} tokens，这里只显示开头和结尾，中间省略约 ${omitted} 字。全文用 {"op":"read","seq":${seq}} 分段读取。…\n`
}

/**
 * Head and tail of a text with the fold marker between them.
 * @param {string} text - full text.
 * @param {(omitted: number) => string} makeLine - the marker for this node.
 * @returns {string} the folded text, or the text itself when short enough.
 */
function foldText(text, makeLine) {
  if (text.length <= HEAD_CHARS + TAIL_CHARS + 200) return text
  const omitted = text.length - HEAD_CHARS - TAIL_CHARS
  return `${text.slice(0, HEAD_CHARS)}${makeLine(omitted)}${text.slice(-TAIL_CHARS)}`
}

/**
 * Tool-call arguments with their long strings folded; they stay valid JSON.
 * @param {string} text - the arguments.
 * @param {(omitted: number) => string} makeLine - the marker for this node.
 * @returns {string} the folded arguments, or the given ones when short enough.
 */
function foldArguments(text, makeLine) {
  if (text.length <= HEAD_CHARS + TAIL_CHARS + 200) return text
  const fold = value => (typeof value === 'string' ? foldText(value, makeLine)
    : Array.isArray(value) ? value.map(fold)
      : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fold(item)]))
        : value)
  try {
    const folded = JSON.stringify(fold(JSON.parse(text)))
    if (folded.length < text.length / 2) return folded
  } catch {
    // Not JSON, or nested too deep: show it as one text.
  }
  return JSON.stringify({ folded: foldText(text, makeLine) })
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
    const calls = message.content.filter(block => block.type === 'tool-call').map(block => ({ ...block, arguments: foldArguments(block.arguments ?? '', makeLine) }))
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
 * @param {import('./price.js').Size} input.size - the size of the context for the model that curates.
 * @param {number} input.window - context window.
 * @param {number} input.extraTokens - room overhead beyond the context (instruction, output cap, safety).
 * @param {number} input.minRoomTokens - fold when less than this would remain.
 * @param {number} input.wantRoomTokens - room to restore by folding.
 * @returns {{ folded: Set<number>, foldedInfo: { seq: number, tokens: number, foldedTokens: number }[], replayMessages: any[], tokens: number }} the view, and its size.
 */
export function buildView({ snapshot, size, window, extraTokens, minRoomTokens, wantRoomTokens }) {
  const room = window - size.totalTokens - extraTokens
  const plain = { folded: new Set(), foldedInfo: [], replayMessages: snapshot.replayMessages, tokens: size.totalTokens }
  if (room >= minRoomTokens) return plain
  let need = Math.max(minRoomTokens, wantRoomTokens) - room
  const priceOf = node => size.nodes[node.index].tokens
  const candidates = snapshot.nodes
    .filter(node => !node.locked && node.message !== null && FOLDABLE.has(node.kind) && priceOf(node) >= MIN_FOLD_TOKENS)
    .sort((a, b) => priceOf(b) - priceOf(a))
  const folded = new Set()
  const foldedInfo = []
  const replacements = new Map()
  let tokens = size.totalTokens
  for (const node of candidates) {
    if (need <= 0) break
    const message = foldMessage(node, snapshot.lang)
    const foldedTokens = size.estimate(message)
    const saved = priceOf(node) - foldedTokens
    if (saved <= 0) continue
    folded.add(node.index)
    replacements.set(node.index, message)
    foldedInfo.push({ seq: Number(node.seq), tokens: node.tokens, foldedTokens })
    tokens -= saved
    need -= saved
  }
  if (folded.size === 0) return plain
  return {
    folded,
    foldedInfo,
    replayMessages: snapshot.nodes
      .map(node => replacements.get(node.index) ?? node.message)
      .filter(message => message !== null),
    tokens,
  }
}
