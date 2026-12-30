/** What a model reads: the texts and when each is sent, the context reports, and what earlier versions left behind. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile, readdir } from 'node:fs/promises'
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import * as prompts from '../src/prompts.js'
import { LOCAL } from '../src/local.js'
import { activity } from '../src/history.js'
import { archivedMessages } from '../src/archive.js'
import { earlierNotes } from '../src/notes.js'
import { CurationPlan } from '../src/plan.js'
import { parseCommands } from '../src/protocol.js'
import { buildSnapshot, renderIndex } from '../src/snapshot.js'
import { replaceRanges } from '../src/transaction.js'
import { ANY, cmd, like } from './helpers.mjs'
import { makeHost, personSays } from './host.mjs'

const { contextLine, reportedSize, curationLine, instruction, INDEX, INSTRUCTION, OPS, REASONS, REPLY, RESULT, TOOLS } = prompts
const files = new URL('../src/', import.meta.url)
const done = cmd({ op: 'done' })
const on = (body, options = {}) => async t => {
  const h = await makeHost({ script: [done, done], ...options, curation: { thresholdTokens: 12000, protectTailTokens: 0, ...options.curation } })
  t.after(() => h.ctx.get('sessions') && h.dispose())
  h.agent.ctx = { get: key => key === 'tools' ? { register: () => () => {} } : undefined }
  h.engine.requests.attach(h.agent, 'idle')
  await body(h)
}

test('what a model reads is in English and stands in prompts.js; other languages are for people', async () => {
  const han = /\p{Script=Han}/u
  const texts = await readFile(new URL('prompts.js', files), 'utf8')
  assert.doesNotMatch(texts.slice(0, texts.indexOf('export const LABELS')), han, 'only the labels of earlier versions are in Chinese')
  for (const name of await readdir(files)) {
    if (!name.endsWith('.js') || name === 'prompts.js' || name === 'local.js') continue
    assert.doesNotMatch(await readFile(new URL(name, files), 'utf8'), han, name)
  }
  const engine = (await readFile(new URL('../index.js', files), 'utf8'))
    .replace(/function duration\(ms, lang\) \{[^]*?\n\}/, '')
    .replace(/const (?:RESULT_TEXT|COMMAND_TEXT) = \{[^]*?\n\}/g, '')
    .replace(/^.*return \{ kind: 'success', text: lang === 'en' \? `Saved checkpoint #.*$/m, '')
  assert.doesNotMatch(engine, han)
})

test('the words for people exist in both languages', () => {
  const check = (a, b, path) => {
    assert.equal(typeof a, typeof b, path)
    if (typeof a === 'function') assert.equal(a.length, b.length, path)
    if (typeof a !== 'object') return
    assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort(), path)
    for (const key of Object.keys(a)) check(a[key], b[key], `${path}.${key}`)
  }
  check(LOCAL.zh, LOCAL.en, 'LOCAL')
})

test('no provider cuts off what a tool says about itself', () => {
  for (const [name, { description }] of Object.entries(TOOLS)) assert.ok(description.length <= 1024, `${name}: ${description.length} characters`)
})

const base = {
  status: curationLine({ round: 1, step: 1, left: 95000, before: 546000, after: 546000 }),
  total: 546000, constant: 36000, window: 1000000, incoming: false, auto: 840000, dsh: null, trigger: 'model', again: null,
  removed: false, originals: 'recall', useTool: true, returnOnFull: false, segments: 3, index: 'INDEX-ROWS',
}
const open = change => instruction({ ...base, ...change })
const t = INSTRUCTION
const earlier = '[Notes | 12-28 21:15]'

test('the instruction says what is the case, and nothing that is not', () => {
  const again = { round: 2, reason: 'steps', applied: 3, failed: 1, before: 700000 }
  /** What each situation adds to the usual one, and what it takes the place of. */
  const cases = {
    'the model asked': [{}, [t.why.model, t.limits('840k')], [t.why.manual, t.why.pressure, t.why.idle]],
    'full': [{ trigger: 'pressure', total: 846000 }, [t.why.pressure, t.limits('840k', false, true)], [t.why.model, t.limits('840k')]],
    'at rest': [{ trigger: 'idle' }, [t.why.idle, t.limits('840k', false, true)], [t.why.model]],
    'only by hand': [{ trigger: 'manual', auto: undefined }, [t.limits()], ['starts by itself']],
    'only by hand, with DSH behind it': [{ trigger: 'manual', auto: undefined, dsh: 900000 }, [t.limits(undefined, '900k')], ['starts by itself']],
    'too large for the next window': [{ fit: 200000 }, [t.fit('200k', '840k')], ['no size you have to reach']],
    'too large for it, and only by hand': [{ fit: 200000, auto: undefined }, [t.fit('200k')], ['starts by itself']],
    'another model asked': [{ led: false }, [t.why.other], [t.why.model]],
    'another model leads, but nobody asked': [{ trigger: 'pressure', led: false }, [t.why.pressure], [t.why.other]],
    'images among it': [{ images: true }, [t.keep(false, true)], [t.keep(false)]],
    'a person': [{ trigger: 'manual' }, [t.why.manual], [t.why.model]],
    'a person with a wish': [{ trigger: 'manual', wish: 'KEEP-THE-NUMBERS' }, [t.wish('KEEP-THE-NUMBERS')], [t.why.manual]],
    'close to the compaction of DSH': [{ total: 850000, dsh: 900000 }, [t.limits('840k', '900k')], []],
    'far from it': [{ dsh: 900000 }, [t.limits('840k')], ['DSH\'s own compaction']],
    'the model was switched': [{ successor: { model: 'NEXT-MODEL', window: 200000, switched: true } }, [t.switched('NEXT-MODEL', '200k')], ['standing in']],
    'another model curates': [{ successor: { model: 'NEXT-MODEL', window: 200000, switched: false } }, [t.standIn('NEXT-MODEL', '200k')], ['has switched models']],
    'a further round': [{ again }, [t.again(2, REASONS.steps, 3, 1, '700k', '546k')], []],
    'a message comes next': [{ incoming: true, ahead: 'NEXT-QUESTION' }, [t.ahead('NEXT-QUESTION'), t.size('546k', '36k', '1M', true)], []],
    'no notes': [{}, [t.writeNotes, `1. ${t.noteStep.write}`], ['<notes>']],
    'the notes of the last curation': [{ earlier }, [t.renewNotes(earlier), t.noteStep.renew], [t.writeNotes, '<notes>']],
    'notes with the request': [{ notes: 'NEW-NOTES' }, [t.notes('NEW-NOTES'), t.keepNotes(), t.noteStep.check], [t.writeNotes, 'stand in the context under']],
    'notes from before the last steps': [{ notes: 'NEW-NOTES', asOf: '12-28 22:50' }, [t.keepNotes(undefined, '12-28 22:50')], [t.keepNotes()]],
    'both': [{ notes: 'NEW-NOTES', earlier }, [t.notes('NEW-NOTES'), t.keepNotes(earlier), t.noteStep.check], [t.renewNotes(earlier)]],
    'notes edited by the user': [{ notes: 'NEW-NOTES', fixed: true }, [t.fixedNotes(), t.noteStep.add], [t.keepNotes(), 'stand in the context under']],
    'edited, with older ones': [{ notes: 'NEW-NOTES', earlier, fixed: true }, [t.fixedNotes(earlier), t.noteStep.add], [t.keepNotes(earlier)]],
    'checkpoints': [{ points: '#1 POINT' }, [t.points('#1 POINT')], []],
    'a long-term memory': [{ memory: true }, [t.memory], []],
    'nothing was taken out before': [{}, [`2. ${t.mark}`], ['Look for gaps', t.drift, 'earlier curations']],
    'something was': [{ removed: true }, [`1. ${t.lookUp(true)}`, `3. ${t.mark}`, t.drift, t.keep(true)], [t.keep(false)]],
    'something was, and nothing can be read afterwards': [{ removed: true, originals: 'log' }, [`1. ${t.lookUp(false)}`, t.unarchived], ['looked up then']],
    'originals as files': [{ originals: 'archive' }, [t.archived], [t.recallable]],
    'originals out of reach': [{ originals: 'log' }, [t.unarchived], [t.recallable]],
    'the round ends when it is full': [{ returnOnFull: true }, [t.workspace(true)], [t.workspace(false)]],
    'folded messages': [{ folded: 'seq 7 (90k)' }, [t.folded('seq 7 (90k)')], []],
    'without the tool': [{ useTool: false }, [t.byText, t.noteOp], [t.byTool]],
  }
  const usual = open({})
  for (const text of [t.points('#1 POINT'), t.memory, t.folded('x'), t.standIn('x', 'y')]) assert.ok(!usual.includes(text.slice(0, 60)), text.slice(0, 60))
  for (const [name, [change, included, absent]] of Object.entries(cases)) {
    const text = open(change)
    for (const part of included) assert.ok(text.includes(part), `${name} has: ${part.slice(0, 80)}`)
    for (const part of absent) assert.ok(!text.includes(part), `${name} has not: ${part.slice(0, 80)}`)
    // The reader gets whole sentences in a fixed order, whatever is left out.
    assert.doesNotMatch(text, /undefined|null|NaN|\[object|\$\{|\n{3}|[a-z.,;:] {2}\w|[ \t]$/m, name)
    assert.deepEqual(text.match(/^## .+$/gm), [
      ...(change.ahead ? ['## The message that comes next'] : []), ...(change.notes ? ['## The notes'] : []), ...(change.points ? ['## Checkpoints since the last curation'] : []),
      '## What to keep', '## Writing it down', '## How to go about it', '## Good to know', '## Commands', '## What is in the context',
    ], name)
    assert.equal(text.split('\n')[0], base.status, name)
    assert.ok(text.includes('INDEX-ROWS'), name)
  }
})

test('a text with a choice in it says what the choice is about', () => {
  // The other tests compare with the texts themselves, so what sets the variants apart is checked here.
  const says = (text, wanted, other) => { assert.match(text, wanted); assert.doesNotMatch(other, wanted) }
  says(t.keepNotes(earlier), /in the context under \[Notes \| 12-28 21:15\]\..*would be gone/, t.keepNotes())
  says(t.keepNotes(undefined, '12-28 22:50'), /at 12-28 22:50, so they don't know what has happened since/, t.keepNotes())
  says(t.fixedNotes(earlier), /in the context under \[Notes \| 12-28 21:15\]\..*would be gone/, t.fixedNotes())
  says(t.keep(true), /summaries from earlier curations/, t.keep(false))
  says(t.keep(true), /^- \*\*What you've come back to\*\*.* originals are still in the log/m, t.keep(false))
  says(t.keep(false, true), /image/, t.keep(false))
  says(t.size('5k', '1k', '1M', true), /the one that comes next/, t.size('5k', '1k', '1M', false))
  says(t.limits('840k'), /once the context reaches about 840k/, t.limits())
  says(t.limits('840k', false, true), /the next one/, t.limits('840k'))
  says(t.limits('840k', '900k'), /DSH's own compaction starts at 900k/, t.limits('840k'))
  says(t.fit('200k', '130k'), /at 130k/, t.fit('200k'))
  says(t.lookUp(true), /can wait, since it can still be looked up then\.$/, t.lookUp(false))
  says(t.workspace(true), /the conversation goes on with the marks/, t.workspace(false))
  says(RESULT.frame(true, false), /^You wrote this/, RESULT.frame(false, false))
  says(RESULT.frame(false, false), /^The model that curated/, RESULT.frame(true, false))
  says(RESULT.frame(true, true), /recall_context/, RESULT.frame(true, false))
  says(RESULT.heading(true, 3, 6, 'T', '1k'), /^\[Dropped \| seq 3–6 /, RESULT.heading(false, 3, 6, 'T', '1k'))
  says(REPLY.moved(REPLY.agents(1)), /because a subagent is still running/, REPLY.moved(REPLY.agents(2)))
})

test('the example is a curation that would go through, and every command is explained', () => {
  const withTool = open({})
  const example = JSON.parse(/^curate_context\((\{\n[^]*?\n\})\)$/m.exec(withTool)[1])
  const { commands } = parseCommands(open({ useTool: false }).split(t.example)[1].split('\n## ')[0])
  assert.ok(commands.every(({ ok }) => ok))
  const asText = commands.map(({ command }) => command)
  assert.deepEqual(asText, [{ op: 'notes', text: example.notes }, ...example.commands], 'the same either way')
  assert.deepEqual(asText.map(({ op }) => op), ['notes', 'mark', 'done'])
  const { actions } = example.commands[0]
  for (const action of actions) {
    assert.ok(action.text && (action.segment ? /^S\d+$/.test(action.segment) && /^S\d+$/.test(action.to_segment) : action.from_seq < action.to_seq), JSON.stringify(action))
    for (const quote of action.quotes ?? []) assert.ok(quote.find)
  }
  assert.ok(actions.some(action => action.segment) && actions.some(action => action.from_seq), 'both ways to name a range')
  for (const useTool of [true, false]) {
    const text = open({ useTool })
    const explained = [...text.matchAll(/^- (?:<curate>)?\{"op":"(\w+)"/gm)].map(([, op]) => op)
    assert.deepEqual(explained.sort(), OPS.filter(op => !useTool || op !== 'notes').sort())
  }
})

test('context and curation lines contain only data, in compact units', () => {
  for (const used of [0, 1, 999, 1000, 7200, 12000, 399000, 1000000, 1200000]) {
    const line = contextLine({ used, window: 1000000, requestFrom: 390000, autoAt: 650000 })
    assert.equal(reportedSize(line), used)
    assert.match(line, /^\[CONTEXT \| used=[\d.]+[kM]?\/1M \(\d+%\) \| request_from=390k \| auto_at=650k\]$/)
  }
  assert.equal(reportedSize('【自整理提醒】到这里约 291.0K tokens。'), 0)
  assert.equal(reportedSize('[Self-curation reminder] About 291.0K tokens.'), 0)
  assert.equal(curationLine({ round: 2, step: 3, left: -500, before: 420000, after: 99000 }), '[CURATION | round=2 | step=3 | workspace_left=0 | context=420k→99k]')
})

test('workspace_left describes the curation budget rather than the full model window', on(async h => {
  await h.curate()
  const round = (await h.lastRecord()).rounds[0]
  assert.equal(round.initialRoom, 20000 - 4096)
  assert.match(round.transcript[0].text, /^\[CURATION \| round=1 \| step=1 \| workspace_left=15\.9k \| context=/)
  assert.doesNotMatch(round.transcript[0].text, /\[ROOM \||已折叠：/)
}, { idle: true, curation: { testRoomTokens: 20000 } }))

test('the message the conversation goes on with is shown, without notices about the environment', async () => {
  const long = `BEGIN ${'x'.repeat(9000)} END`
  const table = `ASK\n${Array.from({ length: 200 }, (_, n) => `row ${n} | 0123456789 | 0123456789`).join('\n')}`
  const block = inner => new RegExp(`\\n\\n${like(t.ahead(ANY)).source.replace('[^\\n]*?', inner)}\\n\\n`)
  for (const [text, shown] of [
    ['NEXT-QUESTION', block('NEXT-QUESTION')],
    [long, block(`BEGIN x{694}\\n${like(t.cut(8010)).source}\\nx{296} END`)],
    [table, block(`ASK\\nrow 0 [^…]*\\| 0123456789\\n${like(t.cut(ANY)).source}\\nrow \\d+ \\|[^…]*row 199 \\| 0123456789 \\| 0123456789`)],
  ]) {
    const h = await makeHost({ script: [done, done] })
    try {
      const meter = createUserMessage({ content: [{ type: 'text', text: '[METER | ctx=1k]' }], source: { kind: 'runtime-meter', form: 'notice', summary: 'x' } })
      await h.step([personSays(text), meter])
      const [{ text: first }] = (await h.lastRecord()).rounds[0].transcript
      assert.match(first, shown)
      const [, total, constant] = /holds about ([\d.]+k?) tokens of a window of 1M\. About ([\d.]+k?) of that/.exec(first) ?? []
      const amount = size => parseFloat(size) * (size?.endsWith('k') ? 1000 : 1)
      assert.ok(amount(constant) > 0 && amount(constant) < amount(total), first.slice(0, 1400))
      assert.ok(first.includes(t.size(total, constant, '1M', true)))
      assert.doesNotMatch(first, /METER/)
    } finally { await h.dispose() }
  }
  const h = await makeHost({ script: [done, done], idle: true })
  try {
    await h.curate()
    const [{ text: first }] = (await h.lastRecord()).rounds[0].transcript
    assert.doesNotMatch(first, /comes next/)
    assert.match(first, like(t.size(ANY, ANY, '1M', false)))
  } finally { await h.dispose() }
})

test('protected messages are listed where they are, including a system message in between', on(async h => {
  h.session.append('system/message', { turn: 9, step: 1, message: createSystemMessage('The permissions changed.') }, { surfaceOp: 'append' })
  const { seq } = h.events('system/message').at(-1)
  h.addTurn(10)
  h.addTurn(11)
  const [question, answer] = h.session.surface.nodes.slice(-2)
  await h.curate()
  const [{ text }] = (await h.lastRecord()).rounds[0].transcript
  const rows = text.slice(text.indexOf('## What is in the context')).split('\n').filter(row => /^(?:S\d|—)/.test(row))
  assert.deepEqual(rows.map(row => row.split(' ')[0]), ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', '—', 'S9', '—'])
  assert.match(rows[8], new RegExp(`^—    seq ${seq} .* · system prompt \\[protected\\]$`))
  assert.match(rows[10], new RegExp(`^—    seq ${question}–${answer} .* · user: "问题 11.* · assistant: "回答 11.* \\[protected\\]$`))
}, { idle: true, curation: { segmentTokens: 24000 } }))

test('tool dispatch advertises only current timings; rc.4 inputs do not schedule an unintended action', on(async h => {
  const { tool } = h.engine.requests
  assert.deepEqual(tool.parameters.properties.when.enum, ['turn_end', 'next_step', 'none'])
  const exec = { agent: h.agent, signal: new AbortController().signal }
  for (const when of ['now', 'later']) await assert.rejects(tool.execute({ notes: 'legacy', when }, exec), /when/)
  const result = await tool.execute({ notes: 'save', when: 'none' }, exec)
  assert.deepEqual(result, { text: REPLY.saved(1), accepted: false })
  assert.equal((await h.engine.records.state(h.session.id)).requested, false)
}))

const lineAt = (h, pressure, state = {}, change = {}) => h.engine.requests.reminder(h.agent, {
  pressure, state, policy: { requestAt: 390000, threshold: 650000, window: 1000000, ...change },
})
const append = (h, m) => h.session.append('user/message', m, { surfaceOp: 'append' })

test('one report at the request line and each further tenth, resetting after curation or compaction', on(async h => {
  const old = createUserMessage({ content: [{ type: 'text', text: '【自整理提醒】到这里约 389.0K tokens。' }], source: { kind: 'self-curation', form: 'notice', summary: 'curate_context' } })
  append(h, old)
  assert.equal(activity(h.session).reported, 0)
  const sent = []
  for (const n of [389999, 390000, 390000, 401000, 489999, 490000, 589999, 602000, 650000]) {
    const m = lineAt(h, n)
    if (!m) continue
    assert.equal(m.source.summary, m.content[0].text)
    assert.equal(m.source.kind, 'self-curation')
    append(h, m)
    sent.push(activity(h.session).reported)
  }
  assert.deepEqual(sent, [390000, 490000, 602000])
  assert.equal(lineAt(h, 701999), undefined)
  assert.equal(lineAt(h, 702000, { requested: true }), undefined)
  assert.ok(lineAt(h, 702000))
  h.session.append('command/run', { commandId: 'curate-test', source: { kind: 'self-curation' }, name: 'curate', args: '' })
  h.session.append('command/done', { commandId: 'curate-test', kind: 'success', text: 'done' })
  assert.equal(activity(h.session).reported, 0)
  append(h, lineAt(h, 390000))
  const content = [{ type: 'text', text: 'external compact' }]
  replaceRanges({ session: h.session, meter: h.ctx.get('tokenMeter'), items: [{ seqs: h.session.surface.nodes.slice(1, 3), content, summary: content, model: 'fake', provider: 'fake' }] })
  assert.equal(activity(h.session).reported, 0)
  assert.ok(lineAt(h, 390000))
}))

test('both reported thresholds use their effective cooldown; unlimited affects only the first report', on(async h => {
  const state = { lastSize: 630000, holdUntil: 662000, holdFor: 650000 }
  assert.equal(lineAt(h, 661999, state), undefined)
  assert.equal(lineAt(h, 662000, state).source.summary, '[CONTEXT | used=662k/1M (66%) | request_from=662k | auto_at=662k]')
  assert.equal(lineAt(h, 520000, { lastSize: 488000 }).source.summary, '[CONTEXT | used=520k/1M (52%) | request_from=520k | auto_at=650k]')
  assert.equal(lineAt(h, 389999, {}, { requestAt: 0 }), undefined)
  assert.equal(lineAt(h, 390000, {}, { requestAt: 0 }).source.summary, '[CONTEXT | used=390k/1M (39%) | request_from=0 | auto_at=650k]')
  assert.equal(lineAt(h, 390000, { lastSize: 200000 }, { requestAt: 0 }).source.summary, '[CONTEXT | used=390k/1M (39%) | request_from=232k | auto_at=650k]')
  assert.equal(lineAt(h, 662000, state, { threshold: 600000 }).source.summary, '[CONTEXT | used=662k/1M (66%) | request_from=662k | auto_at=600k]')
}))

test('a rejected or empty pre-step cannot consume a reporting opportunity', on(async h => {
  const message = personSays('next')
  const run = decision => h.engine.handlePreStep({ agent: h.agent, step: 1, turn: 9, messages: [message], signal: new AbortController().signal }, async () => decision)
  assert.deepEqual(await run({ kind: 'reject' }), { kind: 'reject' })
  assert.deepEqual(await run({ kind: 'enter', messages: [] }), { kind: 'enter', messages: [] })
  assert.equal(activity(h.session).reported, 0)
  const actual = await run({ kind: 'enter', messages: [message] })
  assert.match(actual.messages[1].content[0].text, /^\[CONTEXT \|/)
}))

test('the most recent context report is recovered from a reopened log', on(async h => {
  const { id } = h.session
  append(h, lineAt(h, 419000))
  await h.dispose({ keep: true })
  const again = await makeHost({ root: h.root, resume: id, idle: true })
  try {
    again.engine.requests.registered.set(again.agent, () => {})
    assert.equal(activity(again.session).reported, 419000)
    assert.equal(lineAt(again, 518999), undefined)
    assert.equal(reportedSize(lineAt(again, 519000).source.summary), 519000)
  } finally { await again.dispose() }
}, { idle: true }))

for (const when of ['now', 'later']) test(`rc.4 queued timing ${when} is normalized at load`, on(async h => {
  const { id } = h.session
  await h.engine.records.update(id, { requested: true, modelRequest: { when, turn: 9, notes: 'legacy' } })
  h.session.append('turn/end', { turn: 9, reason: { kind: 'completed' } })
  await h.dispose({ keep: true })
  const again = await makeHost({ root: h.root, resume: id, turns: 9, script: [done, done], curation: { thresholdTokens: 12000 } })
  try {
    again.session.append('turn/start', { turn: 10 })
    const state = await again.engine.records.state(id)
    assert.equal(state.requested, when === 'now')
    assert.equal(state.modelRequest?.when, when === 'now' ? 'next_step' : undefined)
    await again.step()
    assert.equal(again.model.calls.length, when === 'now' ? 2 : 0)
    if (when === 'now') assert.equal((await again.lastRecord()).notes, 'legacy')
  } finally { await again.dispose() }
}))

/** What stands around a summary in the log, by the version that wrote it: rc.4, then rc.5 to rc.7, then now. */
const WRITTEN = {
  'rc.4 zh': ['（这条消息是你在整理上下文时写的，不是用户刚说的话。）', '【整理要点 · 12-28 21:15】', '【自整理·概括】seq 3–6 · 12-28 21:15 · 1.2K', '原文存档：'],
  'rc.4 en': ['(You wrote this message during curation. It is not new user input.)', '[Curation notes · 12-28 21:15]', '[Curated · summary] seq 3–6 · 12-28 21:15 · 1.2K', 'Original archived at: '],
  'rc.7 zh': ['上下文整理的结果，由本对话的助手写入，不是用户的新消息。它替代了较早的消息：[要点] 是所标时间的工作状态，更晚的消息优先；[原文] 是逐字引用。这里没有写到的内容，原文里仍可能有。', '[要点 | 12-28 21:15]', '[概括 | seq 3–6 | 12-28 21:15 | 原文 1.2k]', '原文存档：'],
  'rc.7 en': ['The result of a context curation, written by the assistant of this conversation; not a new user message. It replaces earlier messages: [Notes] give the state of the work at the time shown, and later messages take precedence; [Original] marks verbatim quotes. What is not mentioned here may still be in the originals.', '[Notes | 12-28 21:15]', '[Summary | seq 3–6 | 12-28 21:15 | original 1.2k]', 'Original archived at: '],
  'now': [RESULT.frame(true, false), RESULT.notes('12-28 21:15'), RESULT.heading(false, 3, 6, '12-28 21:15', '1.2k'), RESULT.archive('')],
}
for (const [version, [prior, title, heading, archived]] of Object.entries(WRITTEN)) {
  test(`a summary written by ${version} survives add, archive lookup and in-place restore`, on(async h => {
    const { session, engine } = h
    const id = 'review-labels', commandId = `curate-${id}`
    const notes = `${title}\nNOTE-LEGACY`
    const path = `${engine.archive.sessionDir(session.id)}/seq-3-6-1234abcd.md`
    const body = [notes, heading, 'EARLIER-BODY', `${archived}${path}`].join('\n')
    const content = [{ type: 'text', text: `${prior}\n<compacted-summary>\n${body}\n</compacted-summary>` }]
    const seqs = session.surface.nodes.slice(1, 3)
    const [change] = replaceRanges({ session, meter: h.ctx.get('tokenMeter'), commandId, items: [{ seqs, content, summary: [{ type: 'text', text: body }], model: 'fake', provider: 'fake' }] })
    assert.equal(change.ok, true)
    assert.equal([...engine.archive.references(session)][0].path, path)
    const snapshot = buildSnapshot(session, engine.sizeUp(session, session.requestHeader()), engine.curation, { window: 1000000 })
    assert.match(renderIndex(snapshot), new RegExp(`${like(INDEX.summary(session.surface.nodes[1], ANY, true)).source}: "EARLIER-BODY`))
    const plan = new CurationPlan({ session, snapshot, policy: {}, priorNotes: earlierNotes(session) })
    plan.mark([{ action: 'drop', segment: 'S2', text: 'old' }])
    assert.equal(plan.marks[0].full, false)
    plan.mark([{ action: 'add', segment: 'S1', text: 'EXTRA' }])
    assert.equal(plan.marks[0].full, true)
    assert.equal(plan.marks[0].text, `EARLIER-BODY\n${RESULT.supplement}\nEXTRA`)
    assert.equal(plan.marks[0].notesBlock, `${RESULT.notes('12-28 21:15')}\nNOTE-LEGACY`, 'the notes go their own way')
    await engine.records.save({ id, sessionId: session.id, commandId, lang: 'zh', startedAt: new Date().toISOString(), rounds: [{ applied: [{ ...change, notesChars: notes.length }] }] })
    await engine.handleRequest({ action: 'restore', sessionId: session.id, id, mark: 0 })
    const restored = h.messages()[1].content[0].text
    assert.ok(restored.startsWith(RESULT.restored))
    assert.ok(restored.includes(notes))
    assert.match(restored, /ORIGINAL-1/)
    assert.doesNotMatch(restored, /EARLIER-BODY/)
  }, { idle: true, curation: { segmentTokens: 24000 } }))
}

test('archives of every version identify a summary', () => {
  for (const label of ['摘要', '概括', 'summary']) assert.deepEqual(archivedMessages(`#5 ${label}\nold`, 'seq-1-8-abcd1234.md'), [{ role: 'checkpoint', text: 'old' }])
})
