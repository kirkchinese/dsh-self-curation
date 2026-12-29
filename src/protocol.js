/**
 * The room's text protocol. Nothing here touches the tool declarations: the
 * instruction arrives as one message after the unchanged conversation, and
 * the model answers with `<curate>{json}</curate>` commands in its reply, so
 * the room request keeps the conversation's exact prefix and prompt cache.
 * @module protocol
 */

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
      return typeof command?.op === 'string' ? { ok: true, command } : { ok: false, reason: 'badCommand' }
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
  if (close === null) return { end: text.length, parsed: { ok: false, reason: 'missingClose', tag: CLOSE } }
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

/** @typedef {{ ok: true, command: any } | { ok: false, error?: string, reason?: string, tag?: string }} ParsedCommand */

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
      group.commands = (Array.isArray(value) ? value : [value]).map(command => typeof command?.op === 'string' ? { ok: true, command } : { ok: false, reason: 'badCommand' })
      if (block.name !== 'recall_context' && typeof args?.notes === 'string') group.commands.unshift({ ok: true, command: { op: 'notes', text: args.notes } })
    } catch (error) {
      group.commands = [{ ok: false, error: error.message }]
    }
  }
  flush()
  return { groups, skipped }
}
