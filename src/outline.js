/** Shared, compact descriptions of the dialogue and tool runs. @module outline */
import { blocksText, oneLine, toolCallsOf } from './text.js'

const ENVIRONMENT = new Set(['runtime-meter', 'progress-updates-nudge', 'cc-prompt', 'repeat-tool-reminder', 'working-directory', 'model-selection', 'runtime-context', 'skill-catalog', 'agent-instructions', 'self-curation'])

/** Unknown notifications can carry work. Only hide kinds known to describe the environment. */
export function environment(message) {
  if (message.role === 'system' || message.role === 'developer') return true
  const { kind, form } = message.source ?? {}
  return message.role === 'user' && (['snapshot', 'instructions', 'catalog'].includes(form) || ENVIRONMENT.has(kind))
}

export function speaker(message, lang) {
  if (message.role === 'assistant') return lang === 'en' ? 'assistant' : '助手'
  if (message.role === 'tool') return lang === 'en' ? 'tool' : '工具'
  const { kind, form } = message.source ?? {}
  if (kind === 'user') return lang === 'en' ? 'user' : '用户'
  if (form === 'relay' || kind === 'subagent-settled') return lang === 'en' ? 'agent message' : '来信'
  return kind ?? (lang === 'en' ? 'context' : '注入')
}

/** @typedef {{seq: number, end: number, role: string, counts?: Map<string, number>, descriptions?: string[]}} OutlineRow */

export function argumentsOf(raw) {
  try { return typeof raw === 'string' ? JSON.parse(raw) : raw } catch { return undefined }
}

/** Disambiguate common names like README.md without listing entire absolute paths. */
export function shortPaths(paths, limit = 6) {
  const parts = [...new Set(paths)].map(path => path.split(/[\\/]/).filter(Boolean))
  const counts = new Map()
  for (const path of parts) counts.set(path.at(-1), (counts.get(path.at(-1)) ?? 0) + 1)
  const names = parts.map(path => oneLine(path.slice(counts.get(path.at(-1)) > 1 ? -2 : -1).join('/'), 80))
  return [...new Set(names)].slice(0, limit)
}

/** Only the first few descriptions cost space; every call still contributes to the counts. */
export function addCall(row, call) {
  row.counts.set(call.name, (row.counts.get(call.name) ?? 0) + 1)
  if (row.descriptions.length >= 3 || !['bash', 'terminal_send', 'run_code', 'code_run'].includes(call.name)) return
  const text = argumentsOf(call.arguments)?.description
  if (typeof text === 'string' && text.trim()) row.descriptions.push(oneLine(text, 100))
}

/** @param {OutlineRow[]} rows - an interval's running directory. */
export function appendOutline(rows, seq, message) {
  if (environment(message)) return
  const kind = message.source?.kind
  const notice = kind === 'tool-jobs' || (kind === 'subagent-settled' && blocksText(message.content).length <= 300)
  if (message.role === 'user' && !notice) {
    rows.push({ seq, end: seq, role: kind === 'user' ? 'user' : 'context' })
    return
  }
  if (message.role !== 'assistant' && message.role !== 'tool' && !notice) return
  if (message.role === 'assistant' && blocksText(message.content).trim()) rows.push({ seq, end: seq, role: 'assistant' })
  const calls = toolCallsOf(message.content)
  if (!calls.length && message.role !== 'tool' && !notice) return
  let row = rows.at(-1)
  if (row?.role !== 'tool') {
    row = { seq, end: seq, role: 'tool', counts: new Map(), descriptions: [] }
    rows.push(row)
  }
  row.end = seq
  if (notice) addCall(row, { name: kind })
  for (const call of calls) addCall(row, call)
}

/** Require an actual test invocation, even if the shell also ran other commands. */
export function checkOf(call) {
  if (call.name !== 'bash') return
  const args = argumentsOf(call.arguments)
  const command = args?.command?.trim?.()
  if (!command || args.run_in_background) return
  for (const part of command.split(/[|;&\n()]/)) {
    const run = part.trim().replace(/^(?:(?:env|\w+=\S+)\s+)+/, '')
    if (/^(?:\S*\/)?(?:node\s+(?:\S+\s+)*?--test|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test|(?:go|cargo|make)\s+test|(?:python3?\s+-m\s+)?pytest|(?:npx\s+)?(?:vitest|jest))(?=\s|:|$)/.test(run)) return oneLine(run, 90)
  }
}

/** Quote a recognizable test report. Neither an exit code nor the absence of one proves success. */
export function checkResult(command, result, seq) {
  if (!command || !result?.content) return
  const lines = blocksText(result.content).replace(/\x1b\[[0-9;]*m/g, '').split('\n')
  for (let i = lines.length - 1; i >= 0; --i) {
    const line = lines[i].trim()
    if (line.length > 240) continue
    if (/^# fail \d+$/.test(line) && /^# pass \d+$/.test(lines[i - 1]?.trim())) return { summary: `${lines[i - 1].trim()} · ${line}`, seq }
    if (/^(?:=+ )?\d+ (?:passed|failed)(?:, \d+ (?:passed|failed|skipped|xfailed|xpassed|deselected|errors?|warnings?))* in \d+(?:\.\d+)? ?s(?: =+)?$/.test(line)
        || /^Tests:?\s+(?:\d+ (?:failed|skipped|todo)[, |]+)*\d+ passed(?:[, |]+\d+ (?:failed|skipped|todo|total))*(?: \(\d+\))?$/.test(line)
        || /^test result: (?:ok|FAILED)\. \d+ passed; \d+ failed(?:; \d+ (?:ignored|measured|filtered out))*(?:; finished in \d+(?:\.\d+)?s)?$/.test(line)) return { summary: line, seq }
  }
}

export function factLine({ files, fileCount, check }, lang) {
  const en = lang === 'en'
  const list = files.join(en ? ', ' : '、')
  const more = fileCount > files.length ? (en ? ` (${fileCount} files)` : ` 等 ${fileCount} 个文件`) : ''
  const report = check && (en ? `Last test: ${check.summary} (seq ${check.seq})` : `最后一次测试：${check.summary}（seq ${check.seq}）`)
  return [list && `${en ? 'Changed ' : '改了 '}${list}${more}`, report].filter(Boolean).join(' · ')
}

/** @param {{counts: Map<string, number>, descriptions: string[]}} row - a run or a whole segment. */
export function toolSummary(row) {
  const names = [...row.counts].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([name, count]) => `${name}×${count}`)
  return [...row.descriptions, names.join(' ')].filter(Boolean).join(' · ')
}
