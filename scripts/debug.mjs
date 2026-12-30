#!/usr/bin/env node
/** Read ordinary records offline. Only ask needs a running host and writes to its mailbox. */
import { randomUUID } from 'node:crypto'
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

const help = `node debug.mjs list                         Last 20 curations; open means you can ask.
node debug.mjs show <id|latest>             Steps, marks and interviews.
node debug.mjs show <id|latest> --step 3    Full step, counted across rounds.
node debug.mjs show <id|latest> --instruction
node debug.mjs ask <id|latest> ["question"] [--wait 600]   The usual questions, or yours. Here latest is the latest one that is open.
Use an id prefix. --json returns data. --dir overrides $DSH_HOME/data/self-curation (default ~/.dsh/data/self-curation).
Only ask needs DSH and debug mode, and only ask sends a request: the model rereads its whole context for it.
Questions and answers are saved in the curation record. Check what it says against show: a model can misremember.`
const load = async path => JSON.parse(await readFile(path, 'utf8'))
const optional = path => load(path).catch(error => {
  if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error
})
const list = dir => readdir(dir).catch(error => {
  if (error.code !== 'ENOENT') throw error
  return []
})
const one = value => String(value).trim().replace(/\s+/g, ' ')
const preview = (text, limit = 200) => one(text).length > limit ? one(text).slice(0, limit) + '…' : one(text)
const running = pid => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

/** Sort names first so list never has to parse the entire archive. */
async function files(root) {
  const out = []
  for (const session of await list(root)) {
    for (const name of await list(join(root, session))) {
      const match = name.match(/^\d{4}-.+Z-([a-f0-9-]{36})\.json$/)
      if (match) out.push({ id: match[1], name, path: join(root, session, name) })
    }
  }
  return out.sort((a, b) => b.name.localeCompare(a.name))
}

/** What a list needs to know. A whole record can take hundreds of kilobytes. */
function facts({ id, sessionId, startedAt, route, before, after, outcome, rounds, interview }, open) {
  return { id, sessionId, startedAt, model: route?.model ?? '-', before, after, outcome, steps: rounds.reduce((n, round) => n + round.steps, 0), asked: interview?.length ?? 0, open }
}

function summary(record, open) {
  const { id, startedAt, model, before, after, outcome, steps, asked } = facts(record, open)
  return `${id.slice(0, 8)} ${startedAt.slice(0, 19)}Z ${model} ${before}→${after} ${outcome}  steps=${steps} asked=${asked} ${open ? 'open' : 'closed'}`
}

/** A single native call can contain the notes and dozens of commands. Keep each one findable. */
function callLines(call) {
  if (call.name === 'curate_context') {
    try {
      const { notes, commands } = JSON.parse(call.arguments)
      if (Array.isArray(commands)) return [
        ...(notes ? [`  notes: ${preview(notes)}`] : []),
        ...commands.map(command => `  ${call.name}: ${preview(JSON.stringify(command), 240)}`),
      ]
    } catch { /* Show malformed arguments as sent. */ }
  }
  return [`  ${call.name}: ${preview(call.arguments, 240)}`]
}

function stepText(entries, n, full) {
  const reply = entries.find(e => e.role === 'assistant')
  const usage = reply?.usage
  const tokens = usage ? `  cached=${usage.cacheReadTokens ?? 0} new=${(usage.inputTokens ?? 0) + (usage.cacheWriteTokens ?? 0)} out=${usage.outputTokens ?? 0}` : ''
  const time = reply?.durationMs == null ? '' : `  ${(reply.durationMs / 1000).toFixed(2)}s`
  const lines = [`Step ${n}${tokens}${time}`]
  for (const item of entries) {
    if (item.reasoning) lines.push(`  thought: ${full ? item.reasoning : preview(item.reasoning)}`)
    if (item.text && !full && item.role === 'assistant') {
      for (const part of item.text.split(/(?=<curate>)/)) if (part.trim()) lines.push(`  assistant: ${preview(part, 240)}`)
    } else if (item.text) lines.push(`  ${item.role}: ${full ? item.text : preview(item.text)}`)
    for (const call of item.calls ?? []) lines.push(...(full ? [`  ${call.name}: ${call.arguments}`] : callLines(call)))
    if (item.role === 'overflow') lines.push('  context overflow')
    if (item.error) lines.push(`  error: ${item.error}`)
  }
  return lines.join('\n')
}

function show(record, open, options) {
  const { step, instruction, json } = options
  if (instruction) {
    const instructions = record.rounds.flatMap(r => r.transcript ?? []).filter(e => e.role === 'instruction')
    if (!instructions.length) throw new Error('No instruction saved. Choose a record with a transcript.')
    return json ? instructions : instructions.map(e => e.text).join('\n\n')
  }
  if (json && !step) return record
  const lines = [summary(record, open)]
  let n = 0
  for (const round of record.rounds) {
    lines.push(`\nRound ${round.round} · ${round.end}`)
    if (!round.transcript) lines.push('  No transcript saved.')
    for (let i = 1; i <= round.steps; i++) {
      n++
      const entries = round.transcript?.filter(e => (e.step ?? e.afterStep) === i)
      if (!entries?.length) continue
      if (step && n === Number(step)) return json ? entries : stepText(entries, n, true)
      lines.push(stepText(entries, n, false))
    }
    for (const mark of round.applied ?? []) {
      lines.push(`  ${mark.action} seq ${mark.spanLow}–${mark.spanHigh}${mark.restored ? ' (restored)' : ''}: ${preview(mark.text ?? '')}`)
    }
    for (const mark of round.failed ?? []) lines.push(`  failed seq ${mark.startSeq}–${mark.endSeq}: ${mark.error ?? '-'}`)
    if (round.notesMoved?.length) lines.push('  Notes updated.')
  }
  if (step) throw new Error('No such saved step. Run show without --step to see available steps.')
  if (record.error) lines.push(`Error: ${record.error}`)
  for (const q of record.interview ?? []) lines.push(`\nQ (${q.by}): ${q.question}`, q.error ? `Error: ${q.error}` : `A: ${q.answer}`)
  return lines.join('\n')
}

/** Every DSH process that has debug mode on has a mailbox of its own. One that was killed leaves its behind. */
async function mailboxes(root) {
  const found = (await list(root)).map(name => join(root, name))
  return (await Promise.all(found.map(async box => ({ box, ready: await optional(join(box, 'ready.json')) })))).filter(({ ready }) => ready)
}

async function ask(dir, id, question, wait) {
  if (question !== undefined && (!question || question.length > 4000)) throw new Error('Enter a question of 1 to 4000 characters, or none for the usual ones.')
  if (!Number.isFinite(wait) || wait <= 0) throw new Error('Use --wait with a positive number of seconds.')
  const uuid = randomUUID()
  const input = join(dir, `ask-${uuid}.json`)
  const output = join(dir, `answer-${uuid}.json`)
  const temp = `${input}.tmp`
  try {
    await writeFile(temp, JSON.stringify({ id, question }), { mode: 0o600, flag: 'wx' })
    await rename(temp, input)
    const until = Date.now() + wait * 1000
    while (Date.now() < until) {
      const result = await optional(output)
      if (result) {
        await rm(output, { force: true })
        return result
      }
      if (!running((await optional(join(dir, 'ready.json')))?.pid)) throw new Error('DSH or its debug mode was turned off before the answer came.')
      await delay(Math.min(200, until - Date.now()))
    }
    throw new Error('Timed out. Check show for a late answer before asking again with --wait.')
  } finally {
    await Promise.all([temp, input].map(path => rm(path, { force: true })))
  }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    dir: { type: 'string' }, wait: { type: 'string', default: '600' }, step: { type: 'string' },
    json: { type: 'boolean' }, instruction: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  const [action, prefix, question] = positionals
  if (!action || values.help) return console.log(help)
  if (!['list', 'show', 'ask'].includes(action) || !({ list: [1], show: [2], ask: [2, 3] })[action].includes(positionals.length)) throw new Error(help)
  const dir = values.dir ?? join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'data', 'self-curation')
  const boxes = await mailboxes(join(dir, 'debug'))
  const live = boxes.filter(({ ready }) => running(ready.pid))
  const open = id => live.find(({ ready }) => ready.open.some(item => item.id === id))?.box
  const print = value => console.log(values.json ? JSON.stringify(value) : value)
  if (action === 'ask') {
    if (!boxes.length) throw new Error('Debug mode is off or not initialized. Enable debug mode in DSH and check --dir.')
    if (!live.length) throw new Error('DSH is not running. Start it and curate again.')
  }
  const all = await files(join(dir, 'records'))
  if (action === 'list') {
    const rows = []
    for (const file of all.slice(0, 20)) {
      const record = await load(file.path)
      rows.push((values.json ? facts : summary)(record, !!open(record.id)))
    }
    return print(values.json ? rows : rows.join('\n') || 'No curations. Check --dir or run /curate.')
  }
  const latest = action === 'ask' && all.find(file => open(file.id)) || all[0]
  const matches = prefix !== 'latest' ? all.filter(file => file.id.startsWith(prefix)) : latest ? [latest] : []
  if (matches.length > 1) throw new Error('Ambiguous id. Use a longer prefix from list --json.')
  const file = matches[0]
  if (!file) throw new Error('No matching curation. Run list and check --dir.')
  if (action === 'show') return print(show(await load(file.path), open(file.id), values))
  const box = open(file.id)
  if (!box) throw new Error('This curation is no longer open. Run list to choose an open id or curate again.')
  const result = await ask(box, file.id, question?.trim(), Number(values.wait))
  if (result.error) process.exitCode = 1
  print(values.json ? result : result.error ? `Error: ${result.error} Check show before retrying.` : result.answer)
}

main().catch(error => {
  console.error(process.argv.includes('--json') ? JSON.stringify({ error: error.message }) : error.message)
  process.exitCode = 1
})
