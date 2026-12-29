/** Stable language contracts, context reporting, and records left by rc.4. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile, readdir } from 'node:fs/promises'
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import * as prompts from '../src/prompts.js'
import { activity } from '../src/history.js'
import { archivedMessages } from '../src/archive.js'
import { earlierNotes } from '../src/notes.js'
import { CurationPlan } from '../src/plan.js'
import { buildSnapshot, renderIndex } from '../src/snapshot.js'
import { replaceRanges } from '../src/transaction.js'
import { cmd } from './helpers.mjs'
import { makeHost, personSays } from './host.mjs'

const { contextLine, reportedSize, curationLine, RESULT, INSTRUCTION } = prompts
const files = new URL('../src/', import.meta.url)
const done = cmd({ op: 'done' })
const on = (body, options = {}) => async t => {
  const h = await makeHost({ script: [done, done], ...options, curation: { thresholdTokens: 12000, protectTailTokens: 0, ...options.curation } })
  t.after(() => h.ctx.get('sessions') && h.dispose())
  h.agent.ctx = { get: key => key === 'tools' ? { register: () => () => {} } : undefined }
  h.engine.requests.attach(h.agent, 'idle')
  await body(h)
}

test('every bilingual table has matching keys, shapes and function arities', () => {
  const check = (a, b, path) => {
    assert.equal(typeof a, typeof b, path)
    if (typeof a === 'function') assert.equal(a.length, b.length, path)
    if (typeof a !== 'object') return
    assert.equal(Array.isArray(a), Array.isArray(b), path)
    assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort(), path)
    for (const key of Object.keys(a)) check(a[key], b[key], `${path}.${key}`)
  }
  const names = Object.keys(prompts).filter(name => prompts[name]?.zh || prompts[name]?.en)
  assert.deepEqual(names.sort(), ['ARCHIVE', 'FACTS', 'FOLD', 'INDEX', 'INSTRUCTION', 'PLAN', 'REASONS', 'RECALL', 'REPLY', 'RESULT', 'ROOM'])
  for (const name of names) check(prompts[name].zh, prompts[name].en, name)
})

test('model-facing language stays in prompts and avoids urging or reassurance', async () => {
  const text = await readFile(new URL('prompts.js', files), 'utf8')
  assert.doesNotMatch(text, /不急|别担心|放心|请务必|你给自己|不用担心|务必|别忘了|\bMUST\b|\bCRITICAL\b|Nothing is lost|No hurry|Do not worry|Rest assured/)
  for (const name of await readdir(files)) {
    if (!name.endsWith('.js') || name === 'prompts.js') continue
    assert.doesNotMatch(await readFile(new URL(name, files), 'utf8'), /\p{Script=Han}/u, name)
  }
  const engine = (await readFile(new URL('../index.js', files), 'utf8'))
    .replace(/function duration\(ms, lang\) \{[^]*?\n\}/, '')
    .replace(/const (?:RESULT_TEXT|COMMAND_TEXT) = \{[^]*?\n\}/g, '')
    .replace(/^.*return \{ kind: 'success', text: lang === 'en' \? `Saved checkpoint #.*$/m, '')
  assert.doesNotMatch(engine, /\p{Script=Han}/u)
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
  for (const [text, shown] of [['NEXT-QUESTION', /\n\n## 即将加入的消息（整理后再处理，这里不回答）\nNEXT-QUESTION\n\n## 步骤/], [long, /\nBEGIN x{694}\n…（此处省略 8010 字，整理期间读不到，加入时是完整的）…\nx{296} END\n\n## 步骤/], [table, /\nASK\nrow 0 [^…]*\| 0123456789\n…（此处省略 \d+ 字，整理期间读不到，加入时是完整的）…\nrow \d+ \|[^…]*row 199 \| 0123456789 \| 0123456789\n\n## 步骤/]]) {
    const h = await makeHost({ script: [done, done] })
    try {
      const meter = createUserMessage({ content: [{ type: 'text', text: '[METER | ctx=1k]' }], source: { kind: 'runtime-meter', form: 'notice', summary: 'x' } })
      await h.step([personSays(text), meter])
      const [{ text: first }] = (await h.lastRecord()).rounds[0].transcript
      assert.match(first, shown)
      const [, total, constant] = /上下文约 ([\d.]+k?)，其中 ([\d.]+k?) 不能整理（工具说明、系统提示、即将加入的消息）；窗口 1M。/.exec(first) ?? []
      const amount = size => parseFloat(size) * (size?.endsWith('k') ? 1000 : 1)
      assert.ok(amount(constant) > 0 && amount(constant) < amount(total), first.slice(0, 400))
      assert.doesNotMatch(first, /METER/)
    } finally { await h.dispose() }
  }
  const h = await makeHost({ script: [done, done], idle: true })
  try {
    await h.curate()
    const [{ text: first }] = (await h.lastRecord()).rounds[0].transcript
    assert.doesNotMatch(first, /即将加入/)
    assert.match(first, /不能整理（工具说明、系统提示）；窗口 1M。/)
  } finally { await h.dispose() }
})

test('protected messages are listed where they are, including a system message in between', on(async h => {
  h.session.append('system/message', { turn: 9, step: 1, message: createSystemMessage('The permissions changed.') }, { surfaceOp: 'append' })
  const { seq } = h.events('system/message').at(-1)
  h.addTurn(10)
  h.addTurn(11)
  const [question] = h.session.surface.nodes.slice(-2)
  await h.curate()
  const [{ text }] = (await h.lastRecord()).rounds[0].transcript
  const rows = text.slice(text.indexOf('## 分段')).split('\n').slice(1)
  assert.deepEqual(rows.map(row => row.split(' ')[0]), ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', '—', 'S9', '—', 'S10'])
  assert.match(rows[8], new RegExp(`^—    seq ${seq} .* · 系统提示 \\[受保护\\]$`))
  assert.match(rows[10], new RegExp(`^—    seq ${question} .*用户：「问题 11.* \\[受保护\\]$`))
}, { idle: true, curation: { segmentTokens: 24000 } }))

test('tool dispatch advertises only current timings; rc.4 inputs do not schedule an unintended action', on(async h => {
  const { tool } = h.engine.requests
  assert.deepEqual(tool.parameters.properties.when.enum, ['turn_end', 'next_step', 'none'])
  const exec = { agent: h.agent, signal: new AbortController().signal }
  for (const when of ['now', 'later']) await assert.rejects(tool.execute({ notes: 'legacy', when }, exec), /when/)
  const result = await tool.execute({ notes: 'save', when: 'none' }, exec)
  assert.deepEqual(result, { text: '已保存存档点 1。', accepted: false })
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

for (const lang of ['zh', 'en']) for (const legacy of [true, false]) {
  test(`earlier labels survive add, archive lookup and in-place restore: ${lang}, rc.4=${legacy}`, on(async h => {
    const { session, engine } = h
    const en = lang === 'en'
    const time = '12-28 21:15'
    const id = 'review-labels', commandId = `curate-${id}`
    const prior = legacy ? (en ? '(You wrote this message during curation. It is not new user input.)' : '（这条消息是你在整理上下文时写的，不是用户刚说的话。）') : RESULT[lang].frame(true, false)
    const heading = legacy ? (en ? '[Curated · summary] seq 3–6 · 12-28 21:15 · 1.2K' : '【自整理·概括】seq 3–6 · 12-28 21:15 · 1.2K') : RESULT[lang].heading(false, 3, 6, time, '1.2K')
    const notes = (legacy ? (en ? `[Curation notes · ${time}]` : `【整理要点 · ${time}】`) : RESULT[lang].notes(time)) + '\nNOTE-LEGACY'
    const path = `${engine.archive.sessionDir(session.id)}/seq-3-6-1234abcd.md`
    const archive = en ? `Original archived at: ${path}` : `原文存档：${path}`
    const body = [notes, heading, 'EARLIER-BODY', archive].join('\n')
    const content = [{ type: 'text', text: `${prior}\n<compacted-summary>\n${body}\n</compacted-summary>` }]
    const seqs = session.surface.nodes.slice(1, 3)
    const [change] = replaceRanges({ session, meter: h.ctx.get('tokenMeter'), commandId, items: [{ seqs, content, summary: [{ type: 'text', text: body }], model: 'fake', provider: 'fake' }] })
    assert.equal(change.ok, true)
    assert.equal([...engine.archive.references(session)][0].path, path)
    const snapshot = buildSnapshot(session, engine.sizeUp(session, session.requestHeader()), engine.curation, { window: 1000000, lang })
    assert.match(renderIndex(snapshot), en ? /can be marked, which does not affect the notes at its beginning\): "EARLIER-BODY/ : /可以标记，开头的要点不受影响）：「EARLIER-BODY/)
    const plan = new CurationPlan({ session, snapshot, policy: {}, priorNotes: earlierNotes(session) })
    plan.mark([{ action: 'drop', segment: 'S2', text: 'old' }])
    assert.equal(plan.marks[0].full, false)
    plan.mark([{ action: 'add', segment: 'S1', text: 'EXTRA' }])
    assert.equal(plan.marks[0].full, true)
    assert.equal(plan.marks[0].text, `EARLIER-BODY\n${RESULT[lang].supplement}\nEXTRA`)
    assert.equal(plan.marks[0].notesBlock, `${RESULT[lang].notes(time)}\nNOTE-LEGACY`, 'the notes go their own way')
    await engine.records.save({ id, sessionId: session.id, commandId, lang, startedAt: new Date().toISOString(), rounds: [{ applied: [{ ...change, notesChars: notes.length }] }] })
    await engine.handleRequest({ action: 'restore', sessionId: session.id, id, mark: 0 })
    const restored = h.messages()[1].content[0].text
    assert.ok(restored.startsWith(RESULT[lang].restored))
    assert.ok(restored.includes(notes))
    assert.match(restored, /ORIGINAL-1/)
    assert.doesNotMatch(restored, /EARLIER-BODY/)
  }, { idle: true, curation: { language: lang, segmentTokens: 24000 } }))
}

test('the rc.4 and current archive roles both identify a checkpoint', () => {
  for (const label of ['摘要', '概括', 'summary']) assert.deepEqual(archivedMessages(`#5 ${label}\nold`, 'seq-1-8-abcd1234.md'), [{ role: 'checkpoint', text: 'old' }])
  assert.notEqual(INSTRUCTION.zh.fixedNotes, INSTRUCTION.zh.keepNotes)
})
