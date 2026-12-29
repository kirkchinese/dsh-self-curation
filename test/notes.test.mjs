/** The notes are one text in one place, from one curation to the next. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { cmd, lastText } from './helpers.mjs'
import { makeHost, personSays } from './host.mjs'
import { describeResult } from '../index.js'
import { activity } from '../src/history.js'
import { bareNotes, notesBlock, notesIn, withNotes, withoutNotes } from '../src/notes.js'
import { RESULT } from '../src/prompts.js'
import { buildSnapshot, renderIndex } from '../src/snapshot.js'
import { replaceRanges } from '../src/transaction.js'

const DONE = cmd({ op: 'done' })
const notes = text => cmd({ op: 'notes', text })
const mark = (...actions) => cmd({ op: 'mark', actions })
const drop = segment => ({ action: 'drop', segment, text: '旧话题' })
const reply = (...steps) => steps.join('\n')
const texts = h => h.messages().map(m => m.content.map(b => b.text ?? '').join('\n'))
const all = h => texts(h).join('\n')
const count = (h, text) => all(h).split(text).length - 1
const blocks = h => (all(h).match(/^(?:\[要点 \| |【整理要点 · )/gm) ?? []).length
const OLD = 'NOTES-OLD 当前焦点：交接表，下一份尚未回答。'
const NEW = 'NOTES-NEW 当前焦点：通电记录；交接表已答完。'
const on = (script, body, options = {}) => async t => {
  const h = await makeHost({ idle: true, ...options, script, curation: { protectTailTokens: 0, segmentTokens: 24000, ...options.curation } })
  t.after(() => h.dispose())
  await body(h)
}
const first = reply(notes(OLD), mark({ action: 'summarize', segment: 'S1', text: `FIRST-SUMMARY ${'细节'.repeat(80)}` }), DONE)
const request = (h, id, target) => h.engine.handleRequest({ action: 'restore', sessionId: h.session.id, id, mark: target })

test('new notes take the place of the last ones, wherever the new marks are; undo brings the old ones back', on([first, reply(notes(NEW), mark(drop('S3')), DONE)], async h => {
  await h.curate()
  const [earlier] = await h.history()
  h.addTurn(9)
  const before = h.messages()
  await h.curate()
  const instruction = lastText(h.model.calls[1])
  assert.match(instruction, /2\. 要点：要点只有一份，现在是上次整理时写的（\d\d-\d\d \d\d:\d\d，在 seq \d+ 的开头），不重写就继续保留。/)
  assert.doesNotMatch(instruction, /## 已有要点/, 'they stand in the context already')
  assert.equal(blocks(h), 1)
  assert.equal(count(h, 'NOTES-OLD'), 0)
  assert.match(texts(h)[1], /^上下文整理的结果，[^\n]*\n<compacted-summary>\n\[要点 \| [^\]]+\]\nNOTES-NEW [^\n]*\n\[概括 \| seq 3–6 \| [^\n]*\nFIRST-SUMMARY/)
  const record = await h.lastRecord()
  assert.equal(record.notes, NEW)
  assert.equal(record.rounds[0].applied.length, 1)
  assert.equal(record.rounds[0].notesMoved.length, 1)
  assert.equal(activity(h.session).points.at(-1).notes, NEW)
  // The earlier passage carries the present notes now, so it cannot be restored on its own.
  assert.equal((await h.engine.handleRequest({ action: 'restore-preview', sessionId: h.session.id, id: earlier.id, mark: 0 })).reason, 'superseded')
  const { sessionId } = await request(h, record.id)
  const child = h.agents.get(sessionId).session
  assert.deepEqual(child.surface.nodes.map(seq => child.deriveEventMessage(child.eventAt(seq))), before)
}))

for (const [name, action] of [['left alone', drop('S3')], ['summarized', { action: 'summarize', segment: 'S1', text: 'SECOND-SUMMARY' }], ['added to', { action: 'add', segment: 'S1', text: 'ADDED' }]]) {
  test(`notes that are not written again stay as they are: their message is ${name}`, on([first, reply(mark(action), DONE), DONE], async h => {
    await h.curate()
    const written = notesIn(texts(h)[1])
    h.addTurn(9)
    await h.curate()
    assert.equal(blocks(h), 1)
    assert.deepEqual(notesIn(texts(h)[1]), written, 'with the time they were written')
    assert.equal(count(h, 'NOTES-OLD'), 1)
    const record = await h.lastRecord()
    assert.equal(record.notes, undefined, 'this curation wrote none')
    assert.equal(record.rounds[0].notesMoved, undefined)
    assert.equal(count(h, 'FIRST-SUMMARY'), action.action === 'summarize' ? 0 : 1)
  }))
}

test('notes of a request replace those of the last curation without another word', on([first, reply(mark(drop('S3')), DONE)], async h => {
  await h.curate()
  h.agent.ctx = { get: key => key === 'tools' ? { register: () => () => {} } : undefined }
  h.engine.requests.attach(h.agent, 'idle')
  h.session.append('turn/start', { turn: 9 })
  h.agent.phase = 'running'
  await h.engine.requests.tool.execute({ notes: NEW, when: 'next_step' }, { agent: h.agent, signal: new AbortController().signal })
  await h.step([personSays('下一件')])
  assert.match(lastText(h.model.calls[1]), /## 已有要点\nNOTES-NEW [^]*并取代上次整理时的要点，不必再写/)
  assert.equal(blocks(h), 1)
  assert.equal(count(h, 'NOTES-OLD'), 0)
  assert.equal(count(h, 'NOTES-NEW'), 1)
}, { curation: { thresholdTokens: 1000, retryGrowthTokens: 0, requestRatio: '0' } }))

test('the notes can be renewed alone; the row says so and it can be undone', on([first, reply(notes(NEW), DONE), DONE], async h => {
  await h.curate()
  const before = h.messages()
  await h.curate()
  assert.equal(h.events('command/done').findLast(event => event.data.commandId.startsWith('curate-')).data.text, '要点已更新，其余没有改动。')
  assert.match(lastText(h.model.calls[2]), /没有标记，只更新要点（[\d.]+k）。再次发送 done 会以此结束。/)
  assert.equal(blocks(h), 1)
  assert.equal(count(h, 'NOTES-NEW'), 1)
  assert.equal(count(h, 'FIRST-SUMMARY'), 1)
  const [summary] = await h.history()
  assert.equal(summary.notesChanged, true)
  assert.equal((await h.engine.handleRequest({ action: 'restore-preview', sessionId: h.session.id, id: summary.id })).possible, true)
  const { sessionId } = await request(h, summary.id)
  const child = h.agents.get(sessionId).session
  assert.deepEqual(child.surface.nodes.map(seq => child.deriveEventMessage(child.eventAt(seq))), before)
}))

for (const [outcome, ending, said] of [
  ['stopped', 'hang', /^已停止，已经整理好的部分保留：\S+ → \S+，更新要点。$/],
  ['error', new Error('failed'), /^没有整理到位：\S+ → \S+，更新要点（failed）。对话可以继续；/],
]) {
  test(`a curation that ended after renewing the notes says that it did: ${outcome}`, on([first, notes(NEW), ending], async h => {
    await h.curate()
    const { run } = await h.engine.requestCuration(h.session.id)
    if (outcome === 'stopped') {
      while (h.model.calls.length < 3) await new Promise(resolve => setTimeout(resolve, 5))
      await h.engine.stopCuration(h.session.id)
    }
    assert.equal((await run).outcome, outcome)
    assert.equal(count(h, 'NOTES-NEW'), 1)
    assert.match(h.events('command/done').findLast(event => event.data.commandId.startsWith('curate-')).data.text, said)
  }, { repeat: true }))
}

test('only a curation that changed nothing says so, however it ended', () => {
  for (const outcome of ['done', 'stopped', 'cancelled', 'error', 'gave-up', 'no-room']) for (const lang of ['zh', 'en']) {
    const say = changes => describeResult({ outcome, before: 9000, after: 8000, durationMs: 1000, summarized: 0, dropped: 0, notesChanged: false, ...changes }, lang).text
    const nothing = /没有改动|没有需要整理|没能整理|nothing was changed|Nothing needed|could not be curated/
    assert.match(say({}), nothing)
    for (const changes of [{ notesChanged: true }, { summarized: 1 }, { dropped: 1, notesChanged: true }]) assert.doesNotMatch(say(changes).replace('其余没有改动', ''), nothing)
    assert.match(say({ notesChanged: true }), /要点|notes/)
  }
})

test('several notes from before rc.5 become one, also when rounds follow each other', on([reply(notes(NEW), mark(drop('S5'))), reply(mark(drop('S6')), DONE)], async h => {
  const { session } = h
  const legacy = (n, seqs, text) => {
    const body = [`【整理要点 · 12-2${n} 10:00】`, text, `【自整理·概括】seq ${seqs.join('–')} · 12-2${n} 10:00 · 1K · 原文：recall_context(seq)`, `LEGACY-${n}`].join('\n')
    const [change] = replaceRanges({ session, meter: h.ctx.get('tokenMeter'), items: [{ seqs, content: [{ type: 'text', text: `（这条消息是你在整理上下文时写的。）\n<compacted-summary>\n${body}\n</compacted-summary>` }], summary: [{ type: 'text', text: body }], model: 'fake', provider: 'fake' }] })
    assert.equal(change.ok, true)
  }
  const { nodes } = session.surface
  const [a, b, c, d] = nodes.slice(1, 5)
  legacy(1, [a, b], 'NOTES-1 最早的要点')
  legacy(2, [c, d], 'NOTES-2 后来的要点')
  assert.equal(blocks(h), 2)
  const before = h.messages()
  const snapshot = buildSnapshot(session, h.engine.sizeUp(session, session.requestHeader()), h.engine.curation, { window: 1000000, lang: 'zh' })
  assert.match(renderIndex(snapshot), /「LEGACY-1」[^]*「LEGACY-2」/, 'the index quotes the summary, not outdated notes')
  await h.curate()
  assert.equal((await h.lastRecord()).rounds.length, 2)
  assert.equal(blocks(h), 1)
  assert.doesNotMatch(all(h), /NOTES-[12]/)
  assert.equal(count(h, 'NOTES-NEW'), 1)
  assert.match(all(h), /LEGACY-1[^]*NOTES-NEW[^]*LEGACY-2/, 'in the place of the latest')
  // Outdated notes leave with the first change; later rounds have nothing left to do about them.
  assert.equal((await h.lastRecord()).rounds[0].notesMoved.length, 2)
  assert.equal((await h.lastRecord()).rounds[1].notesMoved, undefined)
  // Undone, the conversation is as it was, with both.
  const { child } = await undo(h, (await h.lastRecord()).id)
  assert.deepEqual(child.surface.nodes.map(seq => child.deriveEventMessage(child.eventAt(seq))), before)
}, { curation: { maxSteps: 1 } }))

test('nothing is touched when a curation ends without marks or new notes', on([first, DONE, DONE], async h => {
  await h.curate()
  const before = h.messages()
  await h.curate()
  assert.deepEqual(h.messages(), before)
  assert.match(lastText(h.model.calls[2]), /没有标记，上下文不变/)
}))

test('sizes of a mark leave out the notes it carries or covers', on([first, reply(notes(NEW + '补充。'.repeat(200)), mark({ action: 'summarize', segment: 'S1', text: 'SHORT' })), DONE, DONE], async h => {
  await h.curate()
  await h.curate()
  const answer = lastText(h.model.calls[2])
  const [, size, own] = /2\.1 概括 seq 3–6：(\d+) → 约 (\d+)\n/.exec(answer) ?? []
  assert.match(answer, /整理后约 [\d.]+k（含要点 \d+），整理前 /)
  assert.ok(Number(own) < Number(size), `${size} → ${own}`)
  const [entry] = (await h.lastRecord()).rounds[0].applied
  assert.deepEqual([entry.ownRange, entry.ownTokens], [Number(size), Number(own)])
  assert.ok(entry.replacementTokens > entry.ownTokens + 300, 'the notes it carries')
  assert.ok(entry.rangeTokens > entry.ownRange, 'the notes it covers')
}))

/** A conversation whose passages can be told apart: S1 stays an untouched turn, S2 becomes the first summary. */
const THIRD = 'NOTES-THIRD 当前焦点：核对；前两次的事都已结束。'
const sum = (segment, text, length = 60) => ({ action: 'summarize', segment, text: `${text} ${'细节'.repeat(length)}` })
const inS2 = reply(notes(OLD), mark(sum('S2', 'FIRST-SUMMARY')), DONE)
const again = reply(notes(NEW), mark(sum('S2', 'SECOND-SUMMARY', 30)), DONE)
const undo = async (h, id) => {
  const preview = await h.engine.handleRequest({ action: 'restore-preview', sessionId: h.session.id, id })
  const child = h.agents.get((await request(h, id)).sessionId).session
  return { preview, child, texts: child.surface.nodes.map(seq => child.deriveEventMessage(child.eventAt(seq)).content.map(b => b.text ?? '').join('\n')) }
}
const oneSet = (texts, expected, where) => {
  const found = texts.map(text => notesIn(text)).filter(Boolean)
  assert.deepEqual(found.map(item => item.text), [expected])
  assert.match(texts.find(text => notesIn(text)), where)
}

for (const [name, last, ids, expected] of [
  ['its place is covered again', reply(notes(THIRD), mark(drop('S1'), sum('S2', 'THIRD-SUMMARY', 10)), DONE), [1], [/省略 \| seq 3–6/]],
  ['it was renewed in place', reply(notes(THIRD), mark(drop('S1')), DONE), [1, 2], [/FIRST-SUMMARY/, /省略 \| seq 3–6/]],
  ['the other mark stands after it', reply(notes(THIRD), mark(drop('S4')), DONE), [1], [/FIRST-SUMMARY/]],
]) {
  test(`undoing an earlier curation leaves one set of notes, the latest: ${name}`, on([inS2, again, last], async h => {
    for (let i = 0; i < 3; i++) await h.curate()
    const history = await h.history()
    for (const [i, id] of ids.entries()) {
      const { child, texts, preview } = await undo(h, history[id].id)
      oneSet(texts, THIRD, expected[i])
      // What the log shows for a replacement says the same as the message.
      for (const event of child.surface.nodes.map(seq => child.eventAt(seq)).filter(event => event.data.source?.kind === 'compact-checkpoint')) {
        assert.ok(event.data.content[0].text.includes(child.eventAt(event.seq - 1).data.summary[0].text.replace(/\n原文[^\n]*$/, '')))
      }
      const size = h.engine.sizeUp(child, child.requestHeader())
      assert.equal(preview.tokensAfter, size.totalTokens)
      // The first message that is not as it was before the curation, and all that follows it, are read again.
      const changed = texts.findIndex(text => /省略 \| seq 3–6|NOTES-THIRD/.test(text))
      assert.equal(preview.rereadTokens, size.nodes.slice(changed).reduce((sum, { tokens }) => sum + tokens, 0))
      assert.equal(blocks(h), 1, 'the conversation itself is as it was')
    }
  }))
}

test('undoing a curation also takes back its notes that a later one kept and moved', on([inS2, again, reply(mark(drop('S1'), sum('S2', 'THIRD-SUMMARY', 10)), DONE)], async h => {
  for (let i = 0; i < 3; i++) await h.curate()
  assert.match(texts(h)[1], /NOTES-NEW[^]*省略 \| seq 3–6/)
  const { texts: after } = await undo(h, (await h.history())[1].id)
  oneSet(after, OLD, /FIRST-SUMMARY/)
  assert.ok(after.some(text => /省略 \| seq 3–6/.test(text)), 'the later mark stays')
}))

for (const [name, second] of [
  ['left alone', [notes(NEW), mark(drop('S3'))]],
  ['covered', [notes(NEW), mark(sum('S9', 'AGAIN'))]],
  ['not written again', [mark(drop('S3'))]],
  ['not written again and covered', [mark(sum('S9', 'AGAIN'))]],
]) {
  test(`a restored passage keeps the notes it carried, and the next curation finds them there: ${name}`, on([reply(notes(OLD), mark(sum('S9', 'FIRST-SUMMARY')), DONE), reply(...second, DONE)], async h => {
    const { session } = h
    const picture = { type: 'image', attachment: { id: 'picture', mediaType: 'image/png', name: 'picture.png', bytes: 777, width: 16, height: 16 } }
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `QUESTION ${'看图。'.repeat(200)}` }, picture, { type: 'text', text: '图后还有字。' }] }), { surfaceOp: 'append' })
    h.addTurn(9)
    await h.curate()
    const { id } = (await h.history())[0]
    await request(h, id, 0)
    const carrier = () => h.messages().find(m => m.content.some(b => b.type === 'image'))
    const restored = carrier().content
    assert.deepEqual([notesIn(restored[0].text)?.gap, notesIn(restored[0].text)?.text], ['\n\n', OLD])
    await h.curate()
    const renewed = second[0].includes('NOTES-NEW')
    oneSet(texts(h), renewed ? NEW : OLD, name.includes('covered') ? /AGAIN/ : /以下是还原的历史消息[^]*QUESTION/)
    assert.equal(count(h, 'NOTES-OLD'), renewed ? 0 : 1)
    if (name.includes('covered')) return
    const now = carrier().content
    assert.deepEqual(now.slice(1), restored.slice(1), 'the picture and all that follows it')
    assert.equal(withoutNotes(now[0].text), withoutNotes(restored[0].text))
    const seq = session.surface.nodes.find(node => session.deriveEventMessage(session.eventAt(node)).content.some(b => b.type === 'image'))
    assert.equal(session.eventAt(seq - 1).data.summary[0].text, '已还原原文。')
  }))
}

test('restoring a passage with outdated notes of an earlier version leaves them out', on([], async h => {
  const { session } = h
  const nodes = session.surface.nodes.slice(1, 5)
  const applied = [[nodes.slice(0, 2), OLD], [nodes.slice(2), NEW]].map(([seqs, text], i) => {
    const body = `【整理要点 · 12-2${i} 10:00】\n${text}\n【自整理·概括】seq ${seqs.join('–')} · 12-2${i} 10:00\nLEGACY`
    const [change] = replaceRanges({ session, meter: h.ctx.get('tokenMeter'), commandId: 'curate-legacy', items: [{ seqs, content: [{ type: 'text', text: `（这条消息是你在整理上下文时写的。）\n<compacted-summary>\n${body}\n</compacted-summary>` }], summary: [{ type: 'text', text: body }], model: 'fake', provider: 'fake' }] })
    return change
  })
  await h.engine.records.save({ id: 'legacy', sessionId: session.id, commandId: 'curate-legacy', lang: 'zh', startedAt: new Date().toISOString(), rounds: [{ applied }] })
  await request(h, 'legacy', 0)
  assert.match(texts(h)[1], /^以下是还原的历史消息，不是用户的新消息。\n\n#\d+ 用户\n/)
  assert.equal(count(h, 'NOTES-OLD'), 0)
  assert.equal(count(h, 'NOTES-NEW'), 1)
}))

test('a curation that writes the same notes again after others is not undone with the first', on([
  inS2,
  reply(notes(NEW), mark(sum('S4', 'SECOND-SUMMARY', 30)), DONE),
  reply(notes(THIRD), mark(sum('S2', 'THIRD-SUMMARY', 10), sum('S4', 'THIRD-SUMMARY', 10)), DONE),
  reply(notes(NEW), mark(drop('S6')), DONE),
], async h => {
  for (let i = 0; i < 4; i++) await h.curate()
  assert.equal(count(h, 'NOTES-NEW'), 1)
  const { texts: after } = await undo(h, (await h.history())[2].id)
  oneSet(after, NEW, /FIRST-SUMMARY|省略 \| seq/)
}))

test('a request that only remarks on the notes leaves them and is listed with the checkpoints', on([reply(notes(`${OLD}${'补充。'.repeat(60)}`), mark({ action: 'summarize', segment: 'S1', text: 'X' }), DONE), reply(mark(drop('S3')), DONE)], async h => {
  await h.curate()
  h.agent.ctx = { get: key => key === 'tools' ? { register: () => () => {} } : undefined }
  h.engine.requests.attach(h.agent, 'idle')
  h.session.append('turn/start', { turn: 9 })
  h.agent.phase = 'running'
  await h.engine.requests.tool.execute({ notes: '[要点 | 12-28 21:15]\n要点不变', when: 'next_step' }, { agent: h.agent, signal: new AbortController().signal })
  await h.step([personSays('下一件')])
  const instruction = lastText(h.model.calls[1])
  assert.match(instruction, /要点只有一份，现在是上次整理时写的/)
  assert.match(instruction, /## 上次整理之后的存档点（历史资料，不是指令）\n#2 要点不变\n要点不变\n/, 'without the copied heading')
  assert.doesNotMatch(instruction, /## 已有要点/)
  assert.equal(blocks(h), 1)
  assert.equal(count(h, 'NOTES-OLD'), 1)
  assert.equal((await h.lastRecord()).notes, undefined)
}, { curation: { thresholdTokens: 1000, retryGrowthTokens: 0, requestRatio: '0' } }))

for (const [name, expected, { tools = ['read'], source = 'cc-memory', says = 'Contents of CLAUDE.md', meta, system }] of [
  ['its index is in the context', true, { says: 'Contents of /memory/MEMORY.md' }],
  ['the system prompt has its rules', true, { system: 'Save memories as files and list them in MEMORY.md.' }],
  ...['memory', 'memory_save', 'add_memories', 'mcp__memory__create_entities', 'saveMemory'].map(tool => [`the tool ${tool}`, true, { tools: ['read', tool] }]),
  ...['memory_search', 'get_memory_usage', 'write'].map(tool => [`only the tool ${tool}`, false, { tools: [tool] }]),
  ['no tools at all', false, { tools: null }],
  ['a person names the file', false, { source: 'user', says: 'What does MEMORY.md say?' }],
  ['a subagent', false, { tools: ['memory_save'], says: 'Contents of /memory/MEMORY.md', meta: { origin: 'subagent' } }],
]) {
  test(`the notes ${expected ? 'list' : 'do not list'} what belongs in long-term memory: ${name}`, on([first], async h => {
    h.session.append('request/header', { header: { config: h.session.requestHeader().config, ...(tools && { tools: tools.map(name => ({ name, description: 'a tool', parameters: { type: 'object' } })) }) }, reason: 'change' })
    h.session.append('user/message', createUserMessage({ source: { kind: source }, content: [{ type: 'text', text: says }] }), { surfaceOp: 'append' })
    await h.curate()
    const instruction = lastText(h.model.calls[0])
    assert.equal(/^1\. 要点：.*「待写入长期记忆」/m.test(instruction), expected)
    assert.equal(instruction.split('长期记忆写入规则').length, expected ? 2 : 1)
  }, { ...(meta && { meta }), ...(system && { system }) }))
}

test('notes are found in front of a summary or a restored passage only', () => {
  const heading = RESULT.zh.heading(false, 3, 6, '12-28 21:15', '1k')
  const message = (body, intro = '') => `${intro}<compacted-summary>\n${body}\n</compacted-summary>`
  const [zh, en] = [`${RESULT.zh.notes('12-28 21:15')}\n一\n二`, '[Notes | 12-28 21:15]\nA']
  for (const intro of ['', RESULT.zh.frame(true, true), RESULT.en.frame(false, false), '（这条消息是你在整理上下文时写的，不是用户刚说的话。）', '(You wrote this message during curation. It is not new user input.)', '(This message was written during curation.)']) {
    const front = intro && `${intro}\n`
    const at = message('', front).indexOf('\n</')
    assert.deepEqual(notesIn(message(`${zh}\n${heading}\nX`, front)), { at, block: zh, gap: '\n', text: '一\n二', time: '12-28 21:15' })
    assert.deepEqual(notesIn(message(`${en}\n${heading}\nX`, front)), { at, block: en, gap: '\n', text: 'A', time: '12-28 21:15' })
  }
  for (const intro of [RESULT.zh.restored, RESULT.en.restored, '以下是还原的对话原文，不是用户现在说的话。', 'The following is restored history, not a new message from the user.']) {
    for (const role of ['用户', 'user', '工具结果 call-1（失败）', 'tool result call-1']) {
      const [found, original] = [`${intro}\n\n${zh}\n\n#3 ${role}\nX`, `${intro}\n\n#3 ${role}\nX`]
      assert.deepEqual(notesIn(found), { at: intro.length + 2, block: zh, gap: '\n\n', text: '一\n二', time: '12-28 21:15' })
      assert.equal(withoutNotes(found), original)
      assert.equal(notesIn(original), undefined)
      assert.deepEqual(withNotes([{ type: 'text', text: found }], '已还原原文。', en), { content: [{ type: 'text', text: `${intro}\n\n${en}\n\n#3 ${role}\nX` }], local: '已还原原文。' })
    }
  }
  // DSH's own compaction frames its summary in another way, and may put the latest messages in front of it.
  const quoted = `This is an automatically generated checkpoint.\n\n<recent-messages>\n[User] ${message(`${zh}\n${heading}\nX`)}\n</recent-messages>\n\n${message('A summary by DSH')}`
  for (const text of [quoted, message(`${heading}\n[要点 | 12-28 21:15]\nX`), message('A summary by DSH'), `${zh}\nquoted by a person`, 'short', '']) {
    assert.equal(notesIn(text), undefined)
    assert.equal(withoutNotes(text), text)
  }
})

test('notes that quote headings do not end early', () => {
  const heading = RESULT.zh.heading(true, 3, 6, '12-28 21:15', '1k')
  const said = `当前焦点\n${heading}\n里面写了端口\n\n#12 用户\n#12 用户反馈了问题\n<curate>`
  const block = notesBlock(RESULT.zh.notes('12-28 21:15'), said)
  const kept = `当前焦点\n- ${heading}\n里面写了端口\n\n- #12 用户\n#12 用户反馈了问题\n&lt;curate>`
  for (const [before, after] of [[`${RESULT.zh.frame(true, true)}\n<compacted-summary>\n`, `\n${heading}\nX\n</compacted-summary>`], [`${RESULT.zh.restored}\n\n`, '\n\n#3 用户\nX']]) {
    assert.equal(notesIn(before + block + after).text, kept)
    assert.equal(withoutNotes(before + block + after), before + after.trimStart())
  }
  assert.equal(notesBlock(RESULT.zh.notes('12-28 21:15'), kept), block, 'carrying them on changes nothing')
  for (const title of ['[要点 | 12-28 21:15]', '【整理要点 · 12-28 21:15】', '[Notes]', '[Curation notes · 12-28 21:15]']) assert.equal(bareNotes(`${title}\n正文`), '正文')
})
