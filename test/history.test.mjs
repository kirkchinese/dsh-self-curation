/** Checkpoints, direct original access, and paging without an archive file. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { spawnSync } from 'node:child_process'
import { activity, editedPaths, originals, recall, saveCheckpoint } from '../src/history.js'
import { originalMessages } from '../src/archive.js'
import { shortPaths } from '../src/outline.js'
import { requestSchema } from '../src/remote.js'
import { search } from '../src/search.js'
import { replaceRanges } from '../src/transaction.js'
import { makeHost, personSays } from './host.mjs'
import { FACTS, RECALL, REPLY } from '../src/prompts.js'
import { ANY, cmd, like, makeSession } from './helpers.mjs'

const keep = '先验收 /api/v3，再检查订单 #123。'
const script = [`${cmd({ op: 'mark', actions: ['S1', 'S2'].map(segment => ({ action: 'drop', segment, text: '旧话题' })) })}\n${cmd({ op: 'done' })}`]
const on = (body, options = {}) => async t => {
  const h = await makeHost({ idle: true, script, curation: { archive: false }, ...options })
  t.after(() => h.ctx.get('sessions') && h.dispose())
  await body(h)
}
const call = (h, args, name = 'tool') => h.engine.requests[name].execute(args, { agent: h.agent, signal: new AbortController().signal })

test('tool declarations are static, carry no model or thresholds, and commands are for the room only', on(async h => {
  const { tool, recall: reader } = h.engine.requests
  assert.deepEqual(Object.keys(tool.parameters.properties), ['title', 'notes', 'when', 'commands'])
  assert.deepEqual(Object.keys(reader.parameters.properties), ['checkpoint', 'find', 'seq', 'lines'])
  assert.deepEqual(tool.parameters.properties.when.enum, ['turn_end', 'next_step', 'none'])
  assert.equal(tool.parameters.properties.commands.items.type, 'object')
  for (const definition of [tool, reader]) assert.doesNotMatch(definition.description + JSON.stringify(definition.parameters), /\d|Claude|GPT|DeepSeek/)
  assert.match((await call(h, { commands: [{ op: 'done' }] })).text, like(REPLY.outside))
  await assert.rejects(call(h, {}), /notes/)
  await assert.rejects(call(h, { commands: null }), /commands/)
  assert.equal(activity(h.session).points.length, 0)
}))

test('panel and typed saves share the timeline, with notes and original pages fetched on demand', on(async h => {
  const { engine, session, agent } = h
  const request = (action, fields = {}) => engine.handleRequest(requestSchema.parse({ sessionId: session.id, action, ...fields }))
  const data = await request('save', { title: '用户验收', notes: keep })
  assert.equal(data.timeline.points[0].title, '用户验收')
  assert.ok(!JSON.stringify(data.timeline).includes(keep))
  assert.equal((await request('checkpoint', { number: 1 })).notes, keep)
  const line = ' 甲🌍 '.repeat(10000)
  session.append('user/message', personSays(line), { surfaceOp: 'append' })
  assert.match((await engine.runCommand({ agent, rawInput: 'save 长消息' })).text, /存档点 #2.*长消息/)
  let cursor = { start: 0, offset: 0 }
  let body = ''
  while (cursor) {
    const { messages, next } = await request('originals', { number: 2, ...cursor, lang: 'zh' })
    assert.ok(Buffer.byteLength(messages[0].text) <= 16384)
    body += messages[0].text
    cursor = next
  }
  assert.equal(body, line)
  for (let i = 0; i < 30; i++) saveCheckpoint(session)
  assert.equal((await request('overview')).timeline.more, true)
  assert.deepEqual((await request('timeline', { offset: 30 })).points.map(p => p.number), [2, 1])
  assert.equal(h.model.calls.length, 0)
}))

test('none saves even with curation off; checkpoint data is log-only, forked and durable', on(async h => {
  const { engine, session, root } = h
  const before = h.messages()
  await engine.choose(String(session.id), false)
  const saved = await call(h, { title: '验收阶段', notes: keep, when: 'none' })
  assert.equal(saved.text, `${REPLY.saved(1)} ${REPLY.off}`)
  assert.deepEqual(h.messages(), before)
  assert.equal((await engine.records.state(String(session.id))).requested, false)
  assert.match((await call(h, {}, 'recall')).text, /#1 · .*验收阶段 · \d+ KB/)
  assert.ok((await call(h, { checkpoint: 1 }, 'recall')).text.includes(keep))
  const [event] = h.events('command/run').filter(e => e.data.commandId.startsWith('save-'))
  assert.equal(event.data.name, 'curate')
  assert.equal(JSON.parse(event.data.args.trim().slice(5)).at, event.seq)
  h.addTurn(9)
  const child = await h.fork()
  assert.equal(recall(child.session, { checkpoint: 1 }), recall(session, { checkpoint: 1 }))
  saveCheckpoint(child.session, { title: '分支独有' })
  assert.doesNotMatch(recall(session), /分支独有/)
  await h.dispose({ keep: true })
  const again = await makeHost({ root, resume: 'session-real', idle: true })
  try {
    assert.match(recall(again.session), /验收阶段/)
    assert.equal(saveCheckpoint(again.session, { title: '新问题' }).number, 2)
    const index = recall(again.session, { checkpoint: 2 })
    assert.match(index, /ORIGINAL-9/)
    assert.doesNotMatch(index, /ORIGINAL-8/)
  } finally { await again.dispose() }
}))

test('declined, repeated and subsequently cancelled requests do not lose their checkpoints', on(async h => {
  const a = await call(h, { notes: 'a', when: 'next_step' })
  const b = await call(h, { notes: 'b' })
  await h.engine.stopCuration('session-real')
  assert.match(a.text, like(REPLY.saved(1)))
  assert.match(b.text, like(REPLY.saved(2)))
  assert.equal((await h.engine.records.state('session-real')).requested, false)
  assert.deepEqual(activity(h.session).points.map(p => p.notes), ['a', 'b'])
}, { idle: false, curation: { thresholdTokens: 90000 } }))

test('one automatic point for a multi-mark curation; repeated compactions resolve the first originals', on(async h => {
  const { session } = h
  const seq = h.events('user/message')[0].seq
  assert.match(recall(session, { seq }), like(RECALL.live))
  assert.doesNotMatch(recall(session, { find: 'ORIGINAL-1' }), /ORIGINAL-1/)
  await h.curate()
  assert.equal(h.events('compaction/end').length, 2)
  assert.equal(activity(session).points.length, 1)
  assert.match(recall(session, { seq }), like(`${RECALL.moved}\n1 | 问题 1：ORIGINAL-1`))
  assert.match(recall(session, { find: 'original-1' }), new RegExp(`^${like(`${RECALL.earlier} ${RECALL.allFound(2)}`).source}\nseq ${seq} · user · \\d\\d-\\d\\d \\d\\d:\\d\\d · 1 line · 1 matching · ${like(RECALL.moved).source}\n1 \\| .*ORIGINAL-1`))
  assert.doesNotMatch(recall(session, { find: 'ORIGINAL-8' }), /ORIGINAL-8/)
  const content = [{ type: 'text', text: 'intermediate summary' }]
  for (let i = 0; i < 20; i++) {
    const [outcome] = replaceRanges({ session, meter: h.ctx.get('tokenMeter'), items: [{ seqs: session.surface.nodes.slice(1, 2), content, summary: content, provider: 'fake', model: 'fake' }] })
    assert.ok(outcome.ok)
  }
  assert.equal(activity(session).points.length, 21)
  const expanded = recall(session, { seq: session.surface.nodes[1] })
  assert.match(expanded, /ORIGINAL-1/)
  assert.doesNotMatch(expanded, /intermediate summary|旧话题/)
  assert.doesNotMatch(recall(session, { find: 'intermediate summary' }), /intermediate summary/)
  assert.match(recall(session), like(`#21 · ${ANY}${RECALL.compaction}`))
}))

test('a storage clear leaves the checkpoint and exact numbered text available', on(async h => {
  await call(h, { notes: keep, when: 'none' })
  const seq = h.events('user/message')[0].seq
  await h.curate()
  await h.engine.storage.clear()
  assert.ok(recall(h.session, { checkpoint: 1 }).includes(keep))
  assert.match(recall(h.session, { seq, lines: '1-1' }), /1 \| 问题 1：ORIGINAL-1/)
}, { curation: { archive: true } }))

test('a search lists whole lines with their numbers and says whether these are all; media is ignored', () => {
  const session = makeSession()
  const { message } = session.eventAt(1).data
  message.content = [{ type: 'text', text: 'first\n' + 'A[B]C\n'.repeat(46) }, { type: 'image' }, { type: 'reasoning', text: 'private' }]
  session.replace(1, 2, 'summary')
  const found = recall(session, { find: 'a[b]c' })
  assert.ok(found.startsWith(`${RECALL.earlier} ${RECALL.someFound(46, 40)}\nseq 1 · user · ${RECALL.lines(48)} · ${RECALL.media(1)} · ${RECALL.found(46)} · ${RECALL.moved}\n2 | A[B]C\n3 | `))
  assert.equal(found.match(/\n\d+ \| /g).length, 40)
  for (const find of ['image', 'private', 'a.*c']) assert.equal(recall(session, { find }), RECALL.noRemoved(0))
  assert.match(recall(session, { seq: 1, lines: '2-3' }), /\n2 \| A\[B\]C\n3 \| A\[B\]C$/)
  // A table row is one line, whatever it was found by; a very long one is cut around the match.
  message.content = [{ type: 'text', text: `9:48 | 车顶天窗 | 外框尺寸 | 763 × 529 mm\n${'😀'.repeat(200)}甲目标${'😀'.repeat(200)}` }]
  assert.ok(recall(session, { find: '天窗 外框|外框尺寸|763|不存在' }).endsWith(`${RECALL.allFound(1)} ${RECALL.absentWords('不存在')}\nseq 1 · user · ${RECALL.lines(2)} · ${RECALL.found(1)} · ${RECALL.moved}\n1 | 9:48 | 车顶天窗 | 外框尺寸 | 763 × 529 mm`))
  assert.match(recall(session, { find: '目标' }), /\n2 \| …😀{49}甲目标😀{99}…$/u, 'without half a character at the cut')
})

test('during a curation, matches in what the model has in front of it are only pointed at', on(async h => {
  const { session } = h
  await h.curate()
  const visible = new Set(session.surface.nodes)
  const found = recall(session, { find: 'ORIGINAL-' }, visible)
  const [head] = found.split('\n')
  const places = [...head.matchAll(/seq (\d+) line 1\b/g)].map(([, seq]) => Number(seq))
  assert.ok(places.length, head)
  assert.ok(head.endsWith(RECALL.inSight(places.length, places.map(seq => RECALL.place(seq, '1')).join('; '))), head)
  for (const seq of places) assert.ok(visible.has(seq))
  for (const [, seq] of found.matchAll(/^seq (\d+) /gm)) assert.ok(!visible.has(Number(seq)), 'removed originals are listed')
  const [last] = session.surface.nodes.slice(-1)
  assert.equal(recall(session, { find: 'ORIGINAL-8' }, visible), RECALL.noRemoved(2, [last - 1, last].map(seq => RECALL.place(seq, '1')).join('; ')))
  assert.match(recall(session, { find: 'ORIGINAL', seq: last }, new Set()), new RegExp(`^seq ${last} `, 'm'), 'a folded message is listed like a removed one')
  assert.equal(recall(session, { find: 'nowhere' }, visible), RECALL.none)
}))

test('what an earlier search returned is not found again', on(async h => {
  const { session } = h
  const call = { name: 'recall_context', arguments: '{"find":"ORIGINAL-1"}' }
  session.append('assistant/message', { message: createAssistantMessage({ content: [{ type: 'tool-call', id: 'look', ...call }], source: { provider: 'fake', model: 'fake' } }) }, { surfaceOp: 'append' })
  session.append('tool/call', { callId: 'look', ...call })
  const { seq } = session.append('tool/result', { message: createToolResultMessage({ callId: 'look', content: [{ type: 'text', text: '1 | 问题 1：ORIGINAL-1' }], isError: false }) }, { surfaceOp: 'append' })
  const found = recall(session, { find: '问题 1：ORIGINAL-1' }, new Set())
  assert.doesNotMatch(found, new RegExp(`^seq ${seq} `, 'm'))
  assert.match(found, like(RECALL.allFound(1)))
  assert.match(recall(session, { find: 'ORIGINAL-1', seq }, new Set()), new RegExp(`^seq ${seq} `, 'm'), 'unless it is asked for')
}))

test('one message with many matches leaves room for the others; the latest come first when not all fit', () => {
  const session = makeSession({ pairs: 8 })
  for (let seq = 1; seq <= 15; seq += 2) session.eventAt(seq).data.message.content = [{ type: 'text', text: Array.from({ length: seq === 13 ? 500 : 7 }, (_, i) => `error ${seq}.${i + 1}`).join('\n') }]
  session.replace(1, 16, 'summary')
  const found = recall(session, { find: 'error' })
  assert.match(found, like(RECALL.someFound(549, 40)))
  assert.deepEqual([...found.matchAll(/^seq (\d+) .* · (\d+) matching/gm)].map(([, seq, n]) => [seq, n]), [['5', '7'], ['7', '7'], ['9', '7'], ['11', '7'], ['13', '500'], ['15', '7']])
  assert.equal(found.match(/^\d+ \| error 13\./gm).length, 10)
  assert.equal(recall(session, { find: 'error', seq: 13 }).match(/^\d+ \| error 13\./gm).length, 40, 'a search in one message has them all to itself')
})

test('a line is found once, however often it matches, and a match over several lines is found from each of them', () => {
  const linesOf = (text, query) => [...search([['a', text]], query).lines.get('a')?.entries() ?? []]
  assert.deepEqual(linesOf('a\na\na', 'a\na'), [[1, 0], [2, 0], [3, 0]])
  assert.deepEqual(linesOf('b a\nb\nxx a a\n', 'a'), [[1, 2], [3, 3]])
  assert.deepEqual(linesOf('one\n\n  two\nthree', 'TWO\nthr|one'), [[1, 0], [3, 2], [4, 0]])
  assert.deepEqual(search([['a', 'x']], 'y|y| y |x').absent, ['y'])
  // What a common letter matches in a large log does not have to fit into memory.
  const code = `import { search } from ${JSON.stringify(new URL('../src/search.js', import.meta.url).href)}
    const text = ('ab'.repeat(1000) + '\\n').repeat(2000)
    const { lines } = search([1, 2, 3, 4].map(key => [key, text]), 'a|b|ab|ba|a b|a  b')
    console.log([...lines.values()].map(rows => rows.size).join())`
  assert.equal(spawnSync(process.execPath, ['--max-old-space-size=48', '--input-type=module', '-e', code], { encoding: 'utf8' }).stdout.trim(), '2000,2000,2000,2000')
})

test('a search that has less space says how many of its lines it lists', () => {
  const session = makeSession()
  session.eventAt(1).data.message.content = [{ type: 'text', text: Array.from({ length: 12 }, (_, i) => `MATCH ${i} ${'长'.repeat(80)}`).join('\n') }]
  session.replace(1, 2, 'summary')
  for (const [limit, listed] of [[300, 0], [500, 1], [1200, 3], [3000, 10], [3300, 12], [16384, 12]]) {
    const found = recall(session, { find: 'MATCH' }, new Set(), undefined, limit)
    assert.equal(found.match(/^\d+ \| MATCH/gm)?.length ?? 0, listed, `${limit} bytes`)
    assert.match(found, like(listed === 12 ? RECALL.allFound(12) : RECALL.someFound(12, listed)))
    assert.ok(Buffer.byteLength(found) <= limit)
  }
})

test('where else a text stands does not take the space of the lines that were found', () => {
  const session = makeSession({ pairs: 24 })
  const say = (seq, text) => { session.eventAt(seq).data.message.content = [{ type: 'text', text }] }
  say(1, 'one HIT\nother\nHIT two')
  for (let seq = 3; seq < 49; seq += 2) say(seq, `${'\n'.repeat(1000)}\nHIT\nzz`.repeat(20))
  session.replace(1, 2, 'summary')
  const visible = new Set(session.surface.nodes)
  for (const limit of [1200, 1600, 4000, 16384]) {
    const found = recall(session, { find: 'HIT' }, visible, undefined, limit)
    const [head, ...rows] = found.split('\n')
    const places = head.match(/seq \d+ lines [\d, ]+(?:; seq \d+ lines [\d, ]+)*/)?.[0]
    assert.ok(places, head)
    assert.equal(head, `${RECALL.earlier} ${RECALL.allFound(2)} ${RECALL.inSight(460, places)}`)
    assert.match(rows.join('\n'), /^seq 1 [^\n]*\n1 \| one HIT\n3 \| HIT two$/)
    assert.ok(Buffer.byteLength(found) <= limit, `${Buffer.byteLength(found)} of ${limit}`)
  }
})

test('a list of lines that is cut off says so, and how many there are', () => {
  const session = makeSession({ pairs: 2 })
  const say = (seq, n) => { session.eventAt(seq).data.message.content = [{ type: 'text', text: Array.from({ length: n * 2 }, (_, i) => (i % 2 ? 'other' : 'HIT')).join('\n') }] }
  say(1, 20)
  say(3, 21)
  const odd = n => Array.from({ length: n }, (_, i) => i * 2 + 1).join(', ')
  assert.equal(recall(session, { find: 'HIT' }, new Set(session.surface.nodes)), RECALL.noRemoved(41, `seq 1 lines ${odd(20)}; seq 3 lines ${odd(20)}, … (21 in all)`))
})

test('a long line paginates on Unicode boundaries with no loss, including a blank line', on(async h => {
  const text = '中文X😀'.repeat(8000)
  const { seq } = h.session.append('user/message', personSays(`first\n${text}\n\nlast`), { surfaceOp: 'append' })
  let lines = '2-4'
  let read = ''
  for (let i = 0; i < 20 && lines; ++i) {
    const result = recall(h.session, { seq, lines })
    assert.ok(Buffer.byteLength(result) <= 16384)
    assert.doesNotMatch(result, /�/)
    read += /\n2 \| ([^\n]*)/.exec(result)?.[1] ?? ''
    lines = /lines: "([^"]+)"/.exec(result)?.[1]
    if (!lines) assert.match(result, /\n3 \| \n4 \| last$/)
  }
  assert.equal(read, text)
  for (const bad of ['0', '1:-1', '9-3', '12', '2:999999999-']) assert.match(recall(h.session, { seq, lines: bad }), like(bad === '2:999999999-' ? RECALL.range : RECALL.badRange(4)))
  for (const bad of [-1, 1.5, 1000000]) assert.match(recall(h.session, { seq: bad }), like(RECALL.absent))
}))

test('overlong titles and notes are saved, with the beginning of the unsaved part', on(async h => {
  const notes = '甲'.repeat(15999) + '🌲未存的第二句，后面还有。'
  const { text } = await call(h, { notes, title: '乙'.repeat(81), when: 'none' })
  assert.equal(text, `${REPLY.saved(1)} ${REPLY.longTitle} ${REPLY.cut(16000, '未存的第二句，后面还有。')}`)
  const [point] = activity(h.session).points
  assert.equal(point.title, '乙'.repeat(80))
  assert.equal(point.notes, '甲'.repeat(15999) + '🌲')
  assert.equal((await call(h, { notes: keep, commands: [{ op: 'done' }] })).text, `${REPLY.saved(2)} ${REPLY.outside}`)
  assert.equal((await h.engine.records.state('session-real')).requested, false)
  assert.equal((await call(h, { notes: keep, commands: [] })).accepted, true)
  assert.equal(activity(h.session).points.length, 3)
}, { idle: false, curation: { thresholdTokens: 7000 } }))

test('scoped literal search only examines that checkpoint or message, and explains live hits', on(async h => {
  const { session } = h
  const seq = h.events('user/message')[0].seq
  assert.equal(recall(session, { find: 'ORIGINAL-1' }), RECALL.noRemoved(2))
  saveCheckpoint(session, { title: 'initial' })
  h.addTurn(9)
  await h.curate()
  assert.match(recall(session, { find: 'ORIGINAL-1', checkpoint: 1 }), /ORIGINAL-1/)
  assert.doesNotMatch(recall(session, { find: 'ORIGINAL-1', checkpoint: 2 }), /ORIGINAL-1/)
  assert.equal(recall(session, { find: 'ORIGINAL-1', seq }).match(/^seq \d+ · /gm).length, 1)
  assert.match(recall(session, { find: 'ORIGINAL-1', seq: seq + 100000 }), like(RECALL.absent))
  assert.match(recall(session, {}), like(`${RECALL.curation} · 问题 9：ORIGINAL-9`))
  assert.match(recall(session, { seq }), like(RECALL.lines(1)))
  assert.match(recall(session, { seq, lines: '5-7' }), like(RECALL.badRange(1)))
}))

test('tool pruning resolves only result-to-result links; archives still use the displayed result', () => {
  const log = []
  const session = {
    header: {}, get seq() { return log.length }, eventAt(i) { return log[i] }, surface: { nodes: [0, 1, 3, 5, 6, 7, 8] },
    append(type, data) { log.push({ type, data, seq: log.length, time: Date.now() }) }, deriveEventMessage(event) { return event.data.message },
  }
  const text = text => ({ type: 'text', text })
  const call = description => ({ type: 'tool-call', name: 'bash', arguments: JSON.stringify({ description }) })
  const result = (value, source, op) => {
    session.append('tool/result', { message: { role: 'tool', toolCallId: 'a', content: [text(value)] } })
    Object.assign(log.at(-1), { sourceEventSeqs: [source], surfaceOp: op })
  }
  session.append('user/message', { message: personSays('请检查') })
  session.append('assistant/message', { message: { role: 'assistant', content: [text('开始检查。'), call('Run tests')] } })
  session.append('tool/call', { name: 'bash', callId: 'a' })
  result('MARKER first original\nsecond line', 2, 'append')
  result('MARKER shortened', 3, { op: 'replace' })
  result('MARKER tiny', 4, { op: 'replace' })
  session.surface.nodes = [0, 1, 5, 6, 7, 8]
  session.append('user/message', { message: { role: 'user', source: { kind: 'runtime-context' }, content: [text('injection')] } })
  session.append('assistant/message', { message: { role: 'assistant', content: [call('Build project')] } })
  result('Progress update displayed.', 7, 'append')
  saveCheckpoint(session, { title: 'done' })
  assert.deepEqual(originals(session, 5).map(m => m.seq), [3])
  assert.deepEqual(originalMessages(session, [{ seq: 5 }]).map(m => m.seq), [5])
  assert.match(recall(session, { seq: 5 }), /first original\n2 \| second line/)
  assert.equal(recall(session, { find: 'MARKER' }, new Set()).match(/^seq \d+ · /gm).length, 1)
  assert.match(recall(session, { find: 'MARKER', seq: 4 }), /\nseq 3 · tool result · [^\n]*\n1 \| MARKER first original$/)
  const list = recall(session, { checkpoint: 1 })
  assert.match(list, /seq 0 · user · 请检查\nseq 1 · assistant · 开始检查。\nseq 1–8 · tools · Run tests · Build project · bash×2/)
  assert.doesNotMatch(list, /Progress update|tiny|shortened|injection/)
  assert.deepEqual(shortPaths(['a/README.md', 'b/README.md', 'a/README.md', 'c/tool.js']), ['a/README.md', 'b/README.md', 'tool.js'])
})

test('incremental checkpoint projections count only successful file changes and list the latest first', () => {
  const log = []
  let reads = 0
  const session = { header: {}, get seq() { return log.length }, eventAt(i) { reads++; return log[i] }, append(type, data) { log.push({ type, data, seq: log.length, time: Date.now() }) } }
  for (const isError of [false, true]) {
    session.append('tool/call', { name: 'write', arguments: JSON.stringify({ file_path: `/dir/${isError ? 'failed' : 'kept'}.txt` }), callId: 'a' })
    session.append('tool/result', { message: { toolCallId: 'a', isError } })
  }
  session.append('tool/ptc-dispatch', { name: 'edit', arguments: { file_path: 'nested.js' }, isError: false })
  const paths = editedPaths({ name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: a.js\n*** Move to: b.js\n*** Delete File: data/old.txt\n*** Add File: data/example.ts\n*** End Patch' } })
  assert.deepEqual(paths, ['a.js', 'b.js', 'data/old.txt', 'data/example.ts'])
  const saved = saveCheckpoint(session, { title: 'a' })
  assert.deepEqual(saved.files, ['kept.txt', 'nested.js'])
  assert.equal(saveCheckpoint(session, { title: 'b' }).fileCount, 0)
  const page = recall(session)
  assert.ok(page.indexOf('#2') < page.indexOf('#1'))
  assert.match(page, like(FACTS.changed('kept.txt, nested.js')))
  assert.doesNotMatch(page, /failed/)
  assert.equal(reads, log.length)
})

test('each directory page derives just its own entries, even with a long history', () => {
  const log = []
  let reads = 0
  const session = {
    header: {}, get seq() { return log.length }, eventAt(i) { reads++; return log[i] },
    append(type, data) { log.push({ type, data, seq: log.length, time: Date.now() }) },
    deriveEventMessage(event) { return event.data.message },
  }
  const message = personSays('资料'.repeat(80))
  for (let i = 0; i < 35000; i++) session.append('user/message', { message })
  saveCheckpoint(session, { title: '长对话', notes: '核对编号' })
  assert.equal(reads, 35002)
  const first = recall(session, { checkpoint: 1 })
  const lines = /lines: "([^"]+)"/.exec(first)[1]
  const second = recall(session, { checkpoint: 1, lines })
  assert.ok(Buffer.byteLength(first) <= 16384 && Buffer.byteLength(second) <= 16384)
  assert.ok(reads < 35200)
  assert.equal(Number(/seq (\d+)/.exec(second)[1]), Number([...first.matchAll(/seq (\d+)/g)].at(-1)[1]) + 1)
  assert.equal(recall(session, { checkpoint: 9 }), RECALL.missing)
})
