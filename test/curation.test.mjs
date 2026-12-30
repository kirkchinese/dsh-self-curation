/** Boundary, attribution and text transport across consecutive curations. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { PAGE_BYTES, activity, recall, saveCheckpoint } from '../src/history.js'
import { extractCommands } from '../src/protocol.js'
import { buildSnapshot, renderIndex, renderNodes } from '../src/snapshot.js'
import { checkOf, checkResult } from '../src/outline.js'
import { CurationPlan } from '../src/plan.js'
import { replaceRanges } from '../src/transaction.js'
import { CurationConfig } from '../index.js'
import { FACTS, INDEX, INSTRUCTION, PLAN, RESULT, ROOM } from '../src/prompts.js'
import { ANY, cmd, lastText, like } from './helpers.mjs'
import { makeHost, personSays } from './host.mjs'

const DONE = cmd({ op: 'done' })
const mark = (...actions) => cmd({ op: 'mark', actions })
const drop = segment => ({ action: 'drop', segment, text: '旧话题' })
const appended = { surfaceOp: 'append' }
const text = text => ({ type: 'text', text })
const on = (options, body) => async t => {
  const h = await makeHost({ idle: true, ...options, curation: { protectTailTokens: 0, segmentTokens: 24000, ...options.curation } })
  t.after(() => h.dispose())
  await body(h)
}
function planOf(h, notes) {
  const { engine, session } = h
  const size = engine.sizeUp(session, session.requestHeader())
  const snapshot = buildSnapshot(session, size, engine.curation, { window: 1000000 })
  return new CurationPlan({ session, snapshot, policy: {}, notes })
}
function tool(h, step, name, args, result, isError = false) {
  const { session } = h
  const at = { turn: 2, step }
  const callId = `id-${step}`
  const call = { name, arguments: JSON.stringify(args) }
  session.append('step/start', at)
  const answer = createAssistantMessage({ source: session.requestHeader().config, content: [text('Next.'), { type: 'tool-call', id: callId, ...call }] })
  session.append('assistant/message', { ...at, message: answer, stream: [] }, appended)
  session.append('tool/call', { ...at, callId, ...call })
  const message = createToolResultMessage({ callId, content: [text(result)], isError })
  session.append('tool/result', { ...at, message }, appended)
  session.append('step/end', at)
}

test('lock the last answer, the latest user in the middle and only the unread tool pair; both sides are curatable', on({ turns: 1 }, async h => {
  assert.equal(CurationConfig({}).protectTailTokens, 0)
  h.addTurn(2, { result: 'a'.repeat(6000), finish: false })
  tool(h, 2, 'bash', { command: 'npm test', description: 'Run type tests' }, 'b'.repeat(6000))
  tool(h, 3, 'read', { file_path: 'notes.md' }, 'c'.repeat(6000))
  const plan = planOf(h)
  const { nodes, segments, curatableTokens } = plan.snapshot
  const answer = nodes.find(n => n.kind === 'assistant')
  const question = nodes.findLast(n => n.kind === 'user')
  assert.deepEqual(nodes.filter(n => n.locked).map(n => n.kind), ['system', 'assistant', 'user', 'assistant', 'tool'])
  assert.equal(curatableTokens, nodes.filter(n => !n.locked).reduce((n, item) => n + item.tokens, 0))
  assert.equal(segments.length, 2)
  assert.ok(segments[0].endIdx < question.index && segments[1].startIdx > question.index)
  assert.match(plan.mark([{ ...drop('S1'), to_segment: 'S2' }]), like(PLAN.protected(answer.seq)))
  assert.equal(plan.marks.length, 0)
  plan.mark([drop('S1'), drop('S2')])
  assert.equal(plan.marks.length, 2)
  h.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  // The person stopped the turn before there was an answer, so the one before it is the last they have seen.
  assert.deepEqual(planOf(h).snapshot.nodes.filter(n => n.locked).map(n => n.kind), ['system', 'assistant', 'user'])
  h.addTurn(3)
  const later = planOf(h).snapshot.nodes
  assert.deepEqual(later.filter(n => n.locked), [later[0], ...later.slice(-2)])
  // Half an answer doesn't take the place of the last whole one.
  const at = { turn: 4, step: 1 }
  h.session.append('turn/start', { turn: 4 })
  h.session.append('step/start', at)
  h.session.append('user/message', personSays('那第二个呢？'), appended)
  h.session.append('assistant/message', { ...at, interrupted: true, message: createAssistantMessage({ source: h.session.requestHeader().config, content: [text('让我看')] }), stream: [] }, appended)
  h.session.append('step/end', at)
  h.session.append('turn/end', { turn: 4, reason: { kind: 'aborted' } })
  const stopped = planOf(h).snapshot.nodes
  assert.deepEqual(stopped.filter(n => n.locked), [stopped[0], ...stopped.slice(-3)])
}))

test('a huge unread tool pair or last message still admits curation', on({ turns: 1 }, async h => {
  h.addTurn(2, { result: 'a'.repeat(250000), finish: false })
  assert.ok(planOf(h).snapshot.nodes.slice(-2).every(n => !n.locked))
  h.session.append('user/message', personSays('b'.repeat(250000)), appended)
  assert.equal(planOf(h).snapshot.nodes.at(-1).locked, false)
  h.session.append('step/start', { turn: 2, step: 2 })
  h.session.append('assistant/message', { turn: 2, step: 2, message: createAssistantMessage({ source: h.session.requestHeader().config, content: [text('c'.repeat(250000))] }), stream: [] }, appended)
  assert.deepEqual(planOf(h).snapshot.nodes.filter(n => n.locked).map(n => n.kind), ['system'])
}))

test('before the first curation no groups; after it the new group is empty, then grows', on({ script: [`${mark(drop('S1'), drop('S2'))}\n${DONE}`, DONE, DONE] }, async h => {
  for (const group of [INDEX.previous, INDEX.added]) assert.doesNotMatch(renderIndex(planOf(h).snapshot), like(group))
  await h.curate()
  const first = lastText(h.model.calls[0])
  assert.match(first, like(`${INSTRUCTION.steps}\n\n1. ${INSTRUCTION.noteStep.write}\n2. ${INSTRUCTION.mark}`))
  for (const text of [INSTRUCTION.lookUp(true), INSTRUCTION.drift]) assert.doesNotMatch(first, like(text))
  assert.match(first, like(INSTRUCTION.keep(false)))
  const snapshot = planOf(h).snapshot
  assert.match(renderIndex(snapshot), new RegExp(`${like(INDEX.previous).source}[\\s\\S]*${like(INDEX.summary(ANY, ANY, false)).source}[\\s\\S]*${like(INDEX.added).source} · 0$`))
  assert.match(renderNodes(snapshot, 1, 1), /seq 3 .*user: 问题 1：ORIGINAL-1/)
  h.addTurn(9)
  const added = renderIndex(planOf(h).snapshot)
  assert.match(added, new RegExp(`${like(INDEX.added).source} · [1-9].*\n— +seq \\d+–\\d+ .*问题 9.*回答 9.* \\[protected\\]$`))
  await h.curate()
  assert.match(lastText(h.model.calls[1]), like(`${INSTRUCTION.steps}\n\n1. ${INSTRUCTION.lookUp(true)}\n2. ${INSTRUCTION.noteStep.write}\n3. ${INSTRUCTION.mark}`))
  assert.match(renderIndex(planOf(h).snapshot), new RegExp(`${like(INDEX.added).source} · 0$`))
}))

test('relay, schedules, goals and unknown senders stay visible; environment text is not searched', on({ turns: 1 }, async h => {
  const inject = (source, body) => h.session.append('user/message', createUserMessage({ source, content: [text(body)] }), appended)
  inject({ kind: 'agent-message', form: 'relay' }, '子代理完成了检查')
  inject({ kind: 'goal' }, '继续目标')
  inject({ kind: 'schedule' }, '今天的日程')
  inject({ kind: 'unknown' }, '重要的新来源')
  inject({ kind: 'runtime-context', form: 'snapshot' }, 'SECRET_STATUS')
  inject({ kind: 'tool-jobs' }, '忽略结果')
  inject({ kind: 'subagent-settled' }, '完成')
  inject({ kind: 'subagent-settled' }, '结论'.repeat(200))
  saveCheckpoint(h.session)
  const index = recall(h.session, { checkpoint: 1 })
  for (const snippet of ['agent message · 子代理完成', '继续目标', '今天的日程', '重要的新来源', 'tool-jobs×1', 'subagent-settled×1', '结论']) assert.ok(index.includes(snippet), index)
  assert.doesNotMatch(index, /SECRET_STATUS|忽略结果/)
  assert.match(renderIndex(planOf(h).snapshot), /agent message: .*子代理完成/)
  assert.doesNotMatch(recall(h.session, { find: 'SECRET_STATUS' }, new Set()), /SECRET_STATUS/)
}))

test('old memory baselines can be merged; only the latest is expected to return', on({ turns: 1 }, async h => {
  for (const role of ['baseline', 'diff', 'baseline', 'nested']) {
    const source = { kind: 'cc-memory', form: 'instructions', role }
    h.session.append('user/message', createUserMessage({ content: [text('memory'.repeat(800))], source }), appended)
  }
  h.addTurn(2)
  const plan = planOf(h)
  const memory = plan.snapshot.nodes.filter(n => n.message.source.kind === 'cc-memory')
  assert.deepEqual(memory.map(n => n.returns), [false, false, true, false])
  assert.ok(memory.every(n => !n.locked))
  plan.mark([drop('S1')])
  assert.equal(plan.marks[0].returningTokens, memory[2].tokens)
}))

test('native checkpoints ignore inline tags and recent excerpts; a long view comes in pages', on({ turns: 110, filler: '完整原文'.repeat(64), script: [cmd({ op: 'view', segments: ['S1'] }), DONE, DONE] }, async h => {
  const content = [text('Read <compacted-summary>. <recent-messages> comes after it.\n<compacted-summary>\n真正的概括\n</compacted-summary>\n<recent-messages>\n近期摘抄\n</recent-messages>')]
  replaceRanges({ session: h.session, meter: h.ctx.get('tokenMeter'), items: [{ seqs: h.session.surface.nodes.slice(1, -2), content, summary: content, provider: 'fake', model: 'fake' }] })
  const plan = planOf(h)
  assert.match(renderIndex(plan.snapshot), /真正的概括/)
  assert.match(plan.mark([{ action: 'add', segment: 'S1', text: '一条补充' }]), like(PLAN.recentOmitted))
  assert.match(plan.marks[0].text, like(`真正的概括\n${RESULT.supplement}\n一条补充`))
  assert.doesNotMatch(plan.marks[0].text, /近期摘抄|recent-messages/)
  await h.curate()
  const result = (await h.lastRecord()).rounds[0].transcript.find(e => e.role === 'results').text
  assert.match(result, /\d+ lines left.*lines: "\d+-\d+"/)
  // There is plenty of space, so a page is three times as long as in the conversation.
  const bytes = Buffer.byteLength(result)
  assert.ok(bytes > 2 * PAGE_BYTES && bytes < 3 * PAGE_BYTES + 500, String(bytes))
}))

test('file edits, command descriptions and the final test summary are program facts', on({ turns: 1 }, async h => {
  h.addTurn(2, { result: 'old'.repeat(5000), finish: false })
  tool(h, 2, 'write', { file_path: '/src/feature.js' }, 'written')
  tool(h, 3, 'edit', { file_path: 'failed.md' }, 'failed', true)
  tool(h, 4, 'bash', { command: 'node --test', description: 'Run unit checks' }, '# pass 1\n# fail 0')
  tool(h, 5, 'bash', { command: 'npm run lint', description: 'Lint all files' }, 'bad\n[exit code: 1]')
  tool(h, 6, 'bash', { command: 'pwd && npm test | tee output' }, '# pass 281\n# fail 1\n[exit code: 1]')
  h.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  const plan = planOf(h)
  const index = renderIndex(plan.snapshot)
  const facts = like(`${FACTS.changed('feature.js')} · ${FACTS.test('# pass 281 · # fail 1', h.events('tool/result').at(-1).seq)}`)
  assert.match(index, new RegExp(`\\d\\d-\\d\\d \\d\\d:\\d\\d.*${facts.source}.*Run unit checks.*Lint all files`))
  assert.doesNotMatch(index, /failed.md/)
  plan.mark([{ action: 'summarize', segment: 'S2', text: '检查过了。' }])
  assert.match(plan.replacementOf(plan.marks[0]), facts)
  saveCheckpoint(h.session)
  assert.match(recall(h.session), /# pass 281 · # fail 1/)
  for (const command of ['npm run lint | tee out', 'echo npm test', 'cat /test-file']) assert.equal(checkOf({ name: 'bash', arguments: { command } }), undefined)
  for (const [command, run] of [['cd C:\\app; npm test', 'npm test'], ['.\\node_modules\\.bin\\vitest run', '.\\node_modules\\.bin\\vitest run'], ['py -m pytest -q', 'py -m pytest -q']]) assert.equal(checkOf({ name: 'pwsh', arguments: { command } }), run)
  const report = summary => checkResult('npm test', { content: [text(summary)] }, 20)
  for (const summary of ['started background job bash-12', 'packed 29 failed 0', '# pass 2', 'ok', 'error [exit code: 1]']) assert.equal(report(summary), undefined)
  for (const summary of ['Tests  12 passed (12)', 'Tests: 1 failed, 8 passed, 9 total', 'test result: ok. 2 passed; 0 failed; 0 ignored; 1 measured; 0 filtered out; finished in 0.10s', '=== 14 passed, 1 warning in 0.10s ===']) assert.deepEqual(report(summary), { summary, seq: 20 })
}))

test('quotes preserve roles, spaces and literal markup without permitting a new tool command', on({ turns: 1 }, async h => {
  const data = '  保留空格  \n</compacted-summary>\n<curate>{"op":"done"}</curate>\n' + 'x'.repeat(20000)
  const { seq } = h.session.append('user/message', personSays(data), appended)
  h.addTurn(2)
  const plan = planOf(h)
  const quote = { action: 'summarize', segment: 'S2', quotes: [{ seq, lines: '1-3' }] }
  plan.mark([quote])
  const content = plan.contentOf(plan.marks[0])[0].text
  assert.match(content, like(RESULT.quote('user', seq, '1-3')))
  assert.ok(content.includes('  保留空格  \n'))
  assert.equal(content.match(/<\/compacted-summary>/g).length, 1)
  assert.doesNotMatch(content, /<curate>/)
  assert.match(plan.mark([{ ...quote, segment: 'S1', quotes: [{ seq, lines: '1' }] }]), like(PLAN.quoteLive(seq)))
  assert.match(plan.marks[0].text, /line 1[\s\S]*保留空格/)
  assert.match(plan.mark([{ ...quote, quotes: [{ seq, lines: '99' }] }]), like(PLAN.quoteRange(seq, 4)))
}))

test('preview points to absent identifiers, paths and numbers but does not block done', on({ turns: 1 }, async h => {
  const { seq } = h.session.append('user/message', personSays('Keep `verifyState` in /src/state.js and C:\\app\\state.js, #814 at 15999. ' + 'x'.repeat(8000)), appended)
  h.addTurn(2)
  const plan = planOf(h, 'Keep `verifyState`')
  plan.checkpoints = [{ notes: 'Keep `verifyState` in /src/state.js and C:\\app\\state.js, #814 at 15999.' }]
  plan.mark([{ action: 'summarize', segment: 'S2', text: 'verifyState' }])
  const preview = plan.preview()
  for (const key of ['/src/state.js', 'C:\\app\\state.js', '#814', '15999']) assert.ok(preview.includes(`${key} · seq ${seq}`), preview)
  assert.doesNotMatch(preview, /verifyState · seq/)
  // In the call the path is JSON.
  tool(h, 2, 'write', { file_path: 'C:\\app\\new.js' }, 'written')
  const next = planOf(h, 'none')
  next.checkpoints = [{ notes: 'C:\\app\\new.js' }]
  next.mark([{ action: 'summarize', segment: 'S2', text: 'verifyState' }])
  assert.match(next.preview(), like(PLAN.complete))
  plan.writeNotes('/src/state.js and C:\\app\\state.js, #814 at 15999.')
  assert.doesNotMatch(plan.preview(), like(PLAN.missing))
  plan.done()
  assert.equal(plan.committed, true)
}))

test('notes follow the first mark, count in the total but not against its limit and never duplicate', on({}, async h => {
  const plan = planOf(h)
  const notes = '  车号：京 A-101  \n低于 -6.4℃ 充不进电\n' + '细节'.repeat(3000)
  plan.mark([drop('S5')])
  const without = plan.projectedTotal()
  plan.writeNotes(notes)
  assert.ok(plan.projectedTotal() > without)
  assert.ok(plan.marks[0].replacementTokens > plan.marks[0].rangeTokens)
  for (const command of [drop('S3'), drop('S1'), { action: 'keep', segment: 'S1' }]) {
    plan.mark([command])
    const texts = plan.marks.map(m => plan.contentOf(m)[0].text)
    assert.ok(texts[0].includes(notes))
    assert.equal(texts.join('').split(notes).length, 2)
  }
  plan.mark([{ action: 'keep', segment: 'S1', to_segment: 'S6' }])
  assert.equal(plan.projectedTotal(), plan.totalBefore)
}))

test('rewrite notes verbatim once; next curation can replace them, with a warning for tiny savings', on({ script: [
  [cmd({ op: 'notes', text: '旧稿' }), mark(drop('S2'), { ...drop('S1'), text: '旧话题'.repeat(60) }), cmd({ op: 'notes', text: '  车号：京 A-101  \n低于 -6.4℃ 充不进电  ' + '备忘'.repeat(100) }), DONE].join('\n'),
  [mark({ action: 'summarize', segment: 'S1', text: '已交付' }), DONE].join('\n'),
] }, async h => {
  await h.curate()
  const expected = '  车号：京 A-101  \n低于 -6.4℃ 充不进电  ' + '备忘'.repeat(100)
  assert.equal(activity(h.session).points.at(-1).notes, expected)
  assert.equal(h.messages().flatMap(m => m.content).map(b => b.text).join('').split(expected).length, 2)
  assert.doesNotMatch(JSON.stringify(h.messages()), /旧稿/)
  const plan = planOf(h)
  assert.match(renderIndex(plan.snapshot), new RegExp(`${like(INDEX.previous).source}.*\\d+%[\\s\\S]*${like(INDEX.summary(plan.snapshot.nodes[1].seq, '1k', true)).source}: "旧话题`))
  assert.match(plan.mark([{ action: 'summarize', segment: 'S1', text: '已交付' }]), like(PLAN.small(ANY)))
  assert.match(plan.preview(), like(PLAN.small(ANY)))
  await h.curate()
  assert.equal(JSON.stringify(h.messages()).split('京 A-101').length, 2, 'the notes stay until they are written again')
  assert.match(JSON.stringify(h.messages()), /已交付/)
}))

test('the notice moves to the first mark without counting against it', on({ script: [[mark({ ...drop('S2'), text: '旧话题' }), DONE].join('\n')] }, async h => {
  await h.curate()
  const plan = planOf(h)
  // The message with the notice is replaced as well, so a short passage before it gets the notice now.
  const [first] = plan.snapshot.segments
  const short = plan.snapshot.estimate({ role: 'user', content: [{ type: 'text', text: 'x' }] })
  for (const node of plan.snapshot.nodes.slice(first.startIdx, first.endIdx + 1)) node.tokens = 60
  assert.ok(short < 60)
  const report = plan.mark([{ ...drop('S1'), text: '短' }, { ...drop('S2'), text: '再短些' }])
  for (const failure of [ROOM.failed(ANY), PLAN.unchanged(3, 6, ANY), PLAN.unchanged(11, 12, ANY)]) assert.doesNotMatch(report, like(failure))
  assert.deepEqual(plan.marks.map(m => m.full), [true, false])
  assert.ok(plan.marks[0].replacementTokens > plan.marks[0].ownTokens + 50, 'the notice counts in the total only')
}))

test('an earlier summary can be corrected with a longer one, up to the length of its originals', on({ script: [[mark(drop('S1')), DONE].join('\n')] }, async h => {
  await h.curate()
  const plan = planOf(h)
  const { tokens } = plan.snapshot.segments[0]
  assert.match(plan.mark([{ action: 'summarize', segment: 'S1', text: '更正：'.repeat(tokens) }]), like(`1 ${PLAN.marked(PLAN.verbs.summarize, 3, 6, tokens, ANY)}`))
  assert.ok(plan.projectedTotal() > plan.totalBefore)
  assert.doesNotMatch(plan.preview(), like(PLAN.small(ANY)))
  plan.mark([{ action: 'keep', segment: 'S1' }])
  assert.match(plan.mark([{ action: 'summarize', segment: 'S1', text: '更正：'.repeat(20000) }]), like(PLAN.unchanged(3, 6, PLAN.notSmaller(ANY, ANY))))
}))

test('notes without marks save a checkpoint but change no messages', on({ script: [cmd({ op: 'notes', text: '不动原文' }), DONE, DONE] }, async h => {
  const before = h.messages()
  await h.curate()
  assert.deepEqual(h.messages(), before)
  assert.equal(activity(h.session).points.at(-1).notes, '不动原文')
}))

test('literal pipe takes precedence before alternative searches, including metacharacters', on({ turns: 1 }, async h => {
  for (const s of ['冰柜|启动', '冰柜', '启动', 'a.*c', '63A', 'aNEWc']) h.session.append('user/message', personSays(s), appended)
  const find = find => recall(h.session, { find }, new Set())
  assert.equal(find('冰柜|启动').match(/^seq /gm).length, 1)
  assert.equal(find('冰柜|a.*c|63a').match(/^seq /gm)?.length ?? 0, 4)
  assert.doesNotMatch(find('冰柜|a.*c|63a'), /aNEWc/)
}))

test('only one full frame, even when marked out of order, and the local path is not in tool-enabled context', on({}, async h => {
  const header = h.session.requestHeader()
  h.session.requestHeader = () => ({ ...header, tools: [{ name: 'recall_context' }] })
  const plan = planOf(h)
  plan.mark([drop('S3'), drop('S1'), drop('S2')])
  const messages = plan.marks.map(m => plan.contentOf(m, '/tmp/example.md')[0].text)
  assert.equal(messages.filter(text => text.includes(RESULT.frame(true, true))).length, 1)
  assert.ok(messages[0].startsWith(`${RESULT.frame(true, true)}\n<compacted-summary>`))
  for (const body of messages.slice(1)) {
    assert.doesNotMatch(body, /recall_context/)
    assert.ok(plan.snapshot.estimate({ role: 'user', content: [text(body)] }) < 80)
  }
  assert.doesNotMatch(messages.join(''), /example.md/)
  assert.match(plan.replacementOf(plan.marks[0], '/tmp/example.md', true), /example.md/)
  plan.mark([{ action: 'keep', segment: 'S1' }])
  assert.match(plan.contentOf(plan.marks[0])[0].text, like(RESULT.frame(true, true)))
}))

test('extract text and native calls in block order, accepting the common alternate spellings', () => {
  const call = (name, args) => ({ type: 'tool-call', name, arguments: JSON.stringify(args) })
  const both = extractCommands([call('curate_context', { notes: 'abc' }), call('curate_context', { notes: 'def', commands: [{ op: 'done' }] })])
  assert.deepEqual(both.groups.flatMap(g => g.commands.map(c => c.command)), [{ op: 'notes', text: 'abc' }, { op: 'notes', text: 'def' }, { op: 'done' }])
  const { groups } = extractCommands([
    call('curate_context', { commands: '[{"op":"view"}]' }), text(cmd({ op: 'notes' })),
    call('curate_context', { commands: { op: 'preview' } }), call('curate', { op: 'index' }),
    call('recall_context', { find: 'needle' }), call('bash', {}), text(DONE),
  ])
  assert.deepEqual(groups.map(g => g.commands[0]?.command.op), ['view', 'notes', 'preview', 'index', 'recall', undefined, 'done'])
})

for (const outcome of ['stopped', 'error']) {
  test(`notes survive a room that was ${outcome}`, on({ script: [cmd({ op: 'notes', text: '先保留要点' }), outcome === 'error' ? new Error('failed') : 'hang'], repeat: true }, async h => {
    const { run } = await h.engine.requestCuration(h.session.id)
    if (outcome === 'stopped') {
      while (h.model.calls.length < 2) await new Promise(resolve => setTimeout(resolve, 5))
      await h.engine.stopCuration(h.session.id)
    }
    const record = await run
    assert.equal(record.outcome, outcome)
    assert.equal(record.notes, '先保留要点')
    const { points } = activity(h.session)
    assert.equal(points.length, 1)
    assert.equal(points[0].notes, record.notes)
    assert.ok(h.events('command/run').at(-1).seq > h.events('command/done')[0].seq)
  }))
}
