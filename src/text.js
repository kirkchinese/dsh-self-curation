/**
 * Small text helpers shared by the snapshot, the room protocol, the archive,
 * and the records.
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

/** Escape only delimiters that would break the enclosing message or become commands of a curation. */
export const safeBody = text => text.replace(/<(?=\/?(?:curate|compacted-summary|recent-messages)\b)/gi, '&lt;')

/** The first `limit` characters of a text, none of them split. @param {string} text @param {number} limit */
export const firstChars = (text, limit) => Array.from(text.slice(0, limit * 2)).slice(0, limit).join('')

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
 * Format a token count the way the `[METER | ctx=…]` runtime line does:
 * 1.2M, 12M, 712k, 12.3k, 950.
 * @param {number} tokens - non-negative token count.
 * @returns {string} the formatted count.
 */
export function fmtCompact(tokens) {
  if (!Number.isFinite(tokens) || tokens < 0) return '0'
  const rounded = Math.round(tokens)
  if (rounded >= 1e6) {
    const millions = rounded / 1e6
    return `${millions >= 10 ? Math.round(millions) : Number(millions.toFixed(1))}M`
  }
  if (rounded >= 1e3) {
    const thousands = rounded / 1e3
    return `${thousands >= 100 ? Math.round(thousands) : Number(thousands.toFixed(1))}k`
  }
  return String(rounded)
}

/** Characters of other than Latin scripts. */
export function wideIn(text) {
  let count = 0
  for (let index = 0; index < text.length; index += 1) if (text.charCodeAt(index) >= 0x370) count += 1
  return count
}

/**
 * A cautious estimate for text the plugin itself adds: two Latin characters per token, and one of any other
 * script. No model measured counts more than 0.45 for English and code (see price.js).
 * @param {string} text - any text.
 * @returns {number} estimated tokens.
 */
export function textTokens(text) {
  return Math.ceil((text.length + wideIn(text)) / 2)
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
  const open = text.search(/^<compacted-summary>/m)
  if (open === -1) return text
  const body = text.slice(open + '<compacted-summary>'.length)
  const close = body.search(/^<\/compacted-summary>|^<recent-messages>/m)
  return body.slice(0, close === -1 ? undefined : close).trim()
}

/**
 * Whether a text is mostly CJK, used to pick the room language automatically.
 * @param {string} text - any text.
 * @returns {boolean} true when CJK characters dominate the letters.
 */
export function looksCjk(text) {
  // Paths, URLs, identifiers and code say nothing about the language a person writes in.
  const sample = text.slice(-4000)
    .replace(/```[\s\S]*?```|`[^`]*`/g, ' ')
    .replace(/\S*[/\\.:_]\S*/g, ' ')
  const cjk = (sample.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g) ?? []).length
  const latin = (sample.match(/[A-Za-z]/g) ?? []).length
  return cjk >= 8 || (cjk > 0 && cjk * 3 >= latin)
}

/** Line numbers for reading: `3-5, 9`. @param {number[]} lines - in ascending order. @param {string} comma */
export const spans = (lines, comma) => lines.reduce((out, n) => {
  const last = out.at(-1)
  if (last?.[1] === n - 1) last[1] = n
  else out.push([n, n])
  return out
}, []).map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`)).join(comma)

/** Message numbers for reading: one number, or the first and the last. @param {number} low @param {number} high */
export const seqRange = (low, high) => (low === high ? `${low}` : `${low}–${high}`)
