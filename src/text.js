/**
 * Small text helpers shared by the index, the scratch-paper preview, the
 * curation transcript log, and the recall tool.
 * @module text
 */

/**
 * Cut a string to at most `max` code points without splitting a surrogate pair.
 * @param {string} text - any string.
 * @param {number} max - maximum code points to keep, including the ellipsis.
 * @returns {string} the clipped string, ending in "…" when it was cut.
 */
export function clip(text, max) {
  if (text.length <= max) return text
  const head = Array.from(text.slice(0, max * 2 + 2))
  if (head.length <= max) return head.join('')
  return `${head.slice(0, Math.max(0, max - 1)).join('')}…`
}

/**
 * Collapse whitespace and clip to one display line.
 * @param {string} text - any string.
 * @param {number} max - maximum code points to keep.
 * @returns {string} a single-line preview.
 */
export function oneLine(text, max) {
  return clip(text.replace(/\s+/g, ' ').trim(), max)
}

/**
 * Format a token count compactly, e.g. 12345 -> "12.3K".
 * @param {number} tokens - non-negative token count.
 * @returns {string} the formatted count.
 */
export function fmtTokens(tokens) {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}K`
  return String(Math.round(tokens))
}

/**
 * Model-visible text of a content-block list. Reasoning is excluded unless
 * asked for; images and files become short placeholders; tool calls are
 * rendered separately by {@link toolCallsOf}.
 * @param {readonly any[] | undefined} content - message content blocks.
 * @param {{ reasoning?: boolean }} [options] - include reasoning blocks.
 * @returns {string} the joined text.
 */
export function blocksText(content, options = {}) {
  const parts = []
  for (const block of content ?? []) {
    switch (block?.type) {
      case 'text':
        parts.push(block.text)
        break
      case 'reasoning':
        if (options.reasoning === true) parts.push(`[reasoning] ${block.text}`)
        break
      case 'image':
        parts.push('[image]')
        break
      case 'file':
        parts.push(`[file ${block.attachment?.name ?? ''}]`.trim())
        break
      default:
        break
    }
  }
  return parts.join('\n')
}

/**
 * The tool-call blocks of an assistant message.
 * @param {readonly any[] | undefined} content - message content blocks.
 * @returns {any[]} tool-call blocks in order.
 */
export function toolCallsOf(content) {
  return (content ?? []).filter(block => block?.type === 'tool-call')
}

/**
 * Text inside a compaction checkpoint, without the fixed preamble and tags.
 * @param {string} text - the checkpoint message text.
 * @returns {string} the summary body.
 */
export function checkpointBody(text) {
  const open = text.indexOf('<compacted-summary>')
  if (open === -1) return text
  const close = text.lastIndexOf('</compacted-summary>')
  return text.slice(open + '<compacted-summary>'.length, close === -1 ? undefined : close).trim()
}
