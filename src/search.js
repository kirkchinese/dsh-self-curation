/**
 * Finding lines by what they say. `find` and quotes share these rules, so a line that one shows the other can quote.
 * Nothing in a query is ever taken as a regular expression.
 * @module search
 */

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** @typedef {(text: string, found: (line: number, column: number) => void) => void} Matcher */

/** Lines with a match; one that runs over several lines takes each of them. @returns {Matcher} */
function matches(expression) {
  return (text, found) => {
    let line = 1
    let start = 0
    expression.lastIndex = 0
    for (let hit; (hit = expression.exec(text)) !== null;) {
      for (let end; (end = text.indexOf('\n', start)) >= 0 && end < hit.index;) { line++; start = end + 1 }
      found(line, hit.index - start)
      for (let i = hit[0].split('\n').length - 1; i > 0; i--) found(line + i, 0)
      // One match tells of a line. The next can begin on the following one, also within a match over several lines.
      const end = text.indexOf('\n', hit.index)
      if (end < 0) return
      expression.lastIndex = end + 1
    }
  }
}

const literal = query => matches(new RegExp(escape(query), 'giu'))

/** The same letters and numbers with other punctuation or spaces between them: `Retry | limit` and `retry_limit` for `retry limit`. */
function loose(query) {
  const parts = query.match(/\p{N}+|\p{L}/gu) ?? []
  return parts.length > 1 ? [matches(new RegExp(parts.join('[^\\p{L}\\p{N}\\n]*'), 'giu'))] : []
}

/** Lines with every one of several words, wherever they stand. @returns {Matcher} */
function together(words) {
  const expressions = words.map(word => new RegExp(escape(word), 'iu'))
  return (text, found) => {
    if (!expressions.every(expression => expression.test(text))) return
    for (const [index, row] of text.split('\n').entries()) {
      const at = expressions.map(expression => row.search(expression))
      if (!at.includes(-1)) found(index + 1, Math.min(...at))
    }
  }
}

/**
 * The text as it is written comes first. If it stands nowhere, `|` separates alternatives. An alternative that stands
 * nowhere either is looked for without regard to punctuation and spaces, and then as separate words on one line.
 * @template K
 * @param {Iterable<[K, string]>} texts - what to look through.
 * @param {string | string[]} query - what to look for; alternatives given as a list are not looked for as one text.
 * @returns {{ lines: Map<K, Map<number, number>>, absent: string[] }} the lines of each text in ascending order, with the column of the first match, and the alternatives that match nothing.
 */
export function search(texts, query) {
  const words = [...new Set((Array.isArray(query) ? query : query.split('|')).map(word => word.trim()).filter(Boolean))]
  const attempt = matcher => ({ matcher, lines: new Map() })
  const whole = !Array.isArray(query) && query.includes('|') ? [attempt(literal(query.trim()))] : []
  const attempts = words.map(word => [literal(word), ...loose(word), ...(/\s/.test(word) ? [together(word.split(/\s+/))] : [])].map(attempt))
  const add = (lines, key, line, column) => {
    const rows = lines.get(key) ?? new Map()
    rows.set(line, Math.min(column, rows.get(line) ?? column))
    lines.set(key, rows)
  }
  const first = list => list.find(({ lines }) => lines.size)
  for (const [key, text] of texts) {
    for (const list of [whole, ...attempts]) {
      for (const { matcher, lines } of list) {
        matcher(text, (line, column) => add(lines, key, line, column))
        // What comes after it in the list is not needed any more.
        if (lines.size) { list.length = list.findIndex(item => item.lines === lines) + 1; break }
      }
    }
  }
  const exact = first(whole)
  const used = exact ? [exact] : attempts.map(first)
  const all = new Map()
  for (const { lines } of used.filter(Boolean)) for (const [key, rows] of lines) for (const [line, column] of rows) add(all, key, line, column)
  for (const [key, rows] of all) all.set(key, new Map([...rows].sort(([a], [b]) => a - b)))
  return { lines: all, absent: exact ? [] : words.filter((_, index) => !used[index]) }
}
