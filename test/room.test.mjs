/**
 * One round in the curation room, with a scripted model. Run: node --test plugin/test/*.test.mjs
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildView } from '../src/fold.js'
import { MIN_OUTPUT_TOKENS, ROOM_PURPOSE, runRound } from '../src/room.js'
import { Prices } from '../src/price.js'
import { buildSnapshot } from '../src/snapshot.js'
import { FOLD, INSTRUCTION, PLAN, REPLY, ROOM } from '../src/prompts.js'
import { ANY, DEFAULT_CONFIG, cmd, estimate, fakeModel, lastText, like, makeMeter, makeSession } from './helpers.mjs'

const DROP_OLD = cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S1', to_segment: 'S3', text: '旧话题，与当前焦点无关' }] })
const VIEW_ALL = cmd({ op: 'view', segments: ['S1', 'S2', 'S3', 'S4', 'S5'] })
const DONE = cmd({ op: 'done' })

function setup({ script, testRoomTokens = 0, window = 1_000_000, pairs = 6, bigResultChars = 0, fold = false }) {
  const session = makeSession({ pairs, bigResultChars })
  const header = session.requestHeader()
  const size = new Prices().size({ session, header, meter: makeMeter() })
  const snapshot = buildSnapshot(session, size, DEFAULT_CONFIG, { window })
  const view = fold
    ? buildView({ snapshot, size, window, extraTokens: 2000, minRoomTokens: Math.round(window * 0.5), wantRoomTokens: Math.round(window * 0.6) })
    : { folded: new Set(), foldedInfo: [], replayMessages: snapshot.replayMessages, tokens: size.totalTokens }
  const model = fakeModel(script)
  const input = {
    ctx: { llm: model.llm },
    session,
    header,
    snapshot,
    view,
    policy: { window, threshold: 6000, compactsAt: 800000, incomingTokens: 0 },
    config: { ...DEFAULT_CONFIG, testRoomTokens },
    route: { provider: 'fake', model: 'fake' },
    signal: new AbortController().signal,
    round: 1,
    continuation: null,
    trigger: 'pressure',
  }
  return { input, model, snapshot, session }
}

test('the room request keeps the conversation prefix: same messages first, same tools, tool history passed', async () => {
  const { input, model, snapshot, session } = setup({ script: [`先删旧的。\n${DROP_OLD}`, DONE] })
  const result = await runRound(input)
  assert.equal(result.committed, true)
  assert.equal(result.end, 'done')
  for (const call of model.calls) {
    assert.deepEqual(call.messages.slice(0, snapshot.replayMessages.length), snapshot.replayMessages)
    assert.deepEqual(call.tools, session.requestHeader().tools, 'tool declarations are unchanged')
    assert.ok(!call.tools.some(tool => tool.name === 'context_curate'), 'no curation tool is declared')
    assert.ok(call.toolHistory !== undefined)
  }
  const instruction = model.calls[0].messages[snapshot.replayMessages.length].content[0].text
  assert.match(instruction, /<curate>/)
  assert.match(instruction, /^\[CURATION \| round=1 \| step=1 \| workspace_left=[\d.]+[kM]? \| context=[\d.]+[kM]?→[\d.]+[kM]?\]\n/)
})

test('every room request names its own purpose, so no provider plugin treats it as a compaction or a main turn', async () => {
  const { input, model } = setup({ script: [VIEW_ALL, DROP_OLD, DONE] })
  await runRound(input)
  assert.equal(ROOM_PURPOSE, 'self-curation')
  assert.deepEqual(model.calls.map(call => call.purpose), [ROOM_PURPOSE, ROOM_PURPOSE, ROOM_PURPOSE])
})

test('commands in one reply run in order and the results come back with a status line', async () => {
  const { input, model } = setup({ script: [`${VIEW_ALL}\n${DROP_OLD}\n${cmd({ op: 'preview' })}`, DONE] })
  const result = await runRound(input)
  assert.equal(result.committed, true)
  const results = model.calls[1].messages.at(-1).content[0].text
  assert.match(results, new RegExp(`^${like(`${ROOM.results}\n1. view →`).source}`))
  assert.match(results, like(`2. mark →\n2.1 ${PLAN.marked(PLAN.verbs.drop, 1, 6, '3k', ANY, 0, 0)}`))
  assert.match(results, like(`3. preview → ${PLAN.size(ANY, '6.1k')}\n${PLAN.preview}\n[${PLAN.systemPrompt}]`))
  assert.match(results, /\[CURATION \| round=1 \| step=2 \| workspace_left=/)
})

test('a failed mark is named by its number, and results of the tool are not announced again', async () => {
  const commands = [{ op: 'index' }, { op: 'mark', actions: [{ action: 'drop', segment: 'S1', text: 'old' }, { action: 'drop', segment: 'S99', text: 'none' }] }, { op: 'done' }]
  const { input, model } = setup({ script: [{ tool: 'curate_context', input: { notes: 'NOTES', commands } }, DONE] })
  input.header.tools = [{ name: 'curate_context' }]
  const result = await runRound(input)
  assert.equal(result.committed, true)
  const [answer, next] = model.calls[1].messages.slice(-2).map(message => message.content[0].text)
  assert.match(answer, like(`3. mark →\n3.1 ${PLAN.marked(PLAN.verbs.drop, 1, 2, '1k', ANY, 0, 0)}\n3.2 ${ROOM.failed(PLAN.noSegment('S99'))}\n`))
  assert.match(answer, like(`4. done → ${ROOM.doneFailed('3.2')}`))
  assert.match(next, /^\[CURATION \| round=1 \| step=2 \| /, 'nothing but the state is left to say')
})

test('the space a round needed is measured from the usage of its calls', async () => {
  const { input, model } = setup({ script: [DROP_OLD, DONE] })
  const { spaceUsed, initialRoom, instructionTokens } = await runRound(input)
  const [first, second] = model.calls.map(call => call.messages.reduce((total, message) => total + estimate(message), 300))
  assert.equal(instructionTokens, input.snapshot.estimate(model.calls[0].messages.at(-1)))
  assert.ok(instructionTokens > 0)
  assert.equal(spaceUsed, instructionTokens + second + 500 - first)
  assert.ok(spaceUsed < initialRoom)
})

test('a native tool call gets an error result and the round continues', async () => {
  const { input, model } = setup({ script: [{ tool: 'curate_context' }, DROP_OLD, DONE] })
  const result = await runRound(input)
  assert.equal(result.committed, true)
  const second = model.calls[1].messages
  const toolResult = second.find(message => message.role === 'tool')
  assert.ok(toolResult !== undefined && toolResult.isError === true)
  assert.match(toolResult.content[0].text, like(ROOM.anyTool))
})

test('unsupported calls get native guidance when the room has tools', async () => {
  const { input, model } = setup({ script: [{ tool: 'bash' }, DONE, DONE] })
  input.header.tools = [{ name: 'curate_context' }]
  await runRound(input)
  const result = model.calls[1].messages.find(message => message.role === 'tool')
  assert.ok(result.isError)
  assert.match(result.content[0].text, like(ROOM.otherTool))
  assert.doesNotMatch(result.content[0].text, /<curate>/)
})

test('a reply without commands gets a nudge', async () => {
  const { input, model } = setup({ script: ['我想想。', DROP_OLD, DONE] })
  await runRound(input)
  assert.match(lastText(model.calls[1]), like(ROOM.noCommandText))
})

test('a command written as an example does not run, and the model is told so', async () => {
  const { input, model } = setup({ script: [`写完以后用 ${DONE} 结束。\n\n\`\`\`\n${DONE}\n\`\`\``, DROP_OLD, DONE] })
  const result = await runRound(input)
  assert.equal(result.committed, true)
  assert.equal(result.steps, 3)
  assert.match(lastText(model.calls[1]), like(ROOM.skipped(2)))
})

test('three steps in a row that change nothing end the round, after a warning', async () => {
  const { input, model } = setup({ script: ['...', '我再想想。', cmd({ op: 'preview' }), DONE] })
  const result = await runRound(input)
  assert.equal(result.end, 'stalled')
  assert.equal(model.calls.length, 3)
  assert.match(lastText(model.calls[2]), like(ROOM.idle))
})

test('a new mark or a new look starts the count again', async () => {
  const look = segment => cmd({ op: 'view', segments: [segment] })
  const { input } = setup({ script: ['...', '...', look('S1'), '...', '...', cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S1', text: '旧' }] }), '...', '...', DROP_OLD, DONE] })
  const result = await runRound(input)
  assert.equal(result.end, 'done')
  assert.equal(result.steps, 10)
})

test('a stop aborts the request in flight and returns the marks', async () => {
  const stop = new AbortController()
  const { input, model } = setup({ script: [DROP_OLD, () => { setTimeout(() => stop.abort(), 5); return 'hang' }] })
  const result = await runRound({ ...input, stop: stop.signal })
  assert.equal(result.end, 'stopped')
  assert.equal(result.plan.marks.length, 1)
  assert.equal(model.calls.length, 2)
})

test('a person\'s request is quoted separately and takes priority over notes', async () => {
  const { input, model } = setup({ script: [DONE, DONE] })
  await runRound({ ...input, trigger: 'manual', note: '保留接口细节', notes: '只要数字' })
  const instruction = lastText(model.calls[0])
  const wish = INSTRUCTION.wish('保留接口细节')
  assert.match(instruction, like(wish))
  assert.match(instruction, like(INSTRUCTION.done))
  assert.match(instruction.slice(instruction.indexOf(wish) + wish.length), like(INSTRUCTION.notes('只要数字')))
  assert.match(instruction, like(INSTRUCTION.summaries))
})

test('malformed JSON with raw newlines is repaired', async () => {
  const raw = '<curate>{"op":"mark","actions":[{"action":"summarize","segment":"S1","text":"第一行\n第二行"},]}</curate>'
  const { input } = setup({ script: [raw, cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S2', to_segment: 'S3', text: '旧' }] }), DONE] })
  const result = await runRound(input)
  assert.equal(result.plan.marks[0].text, '第一行\n第二行')
})

test('done is final regardless of size after confirming a plan with no marks', async () => {
  const { input, model } = setup({ script: [`${cmd({ op: 'notes', text: '焦点' })}\n${DONE}\n${DONE}`, DONE, DROP_OLD, DONE] })
  const result = await runRound(input)
  assert.equal(result.committed, true)
  assert.equal(model.calls.length, 2)
  assert.match(lastText(model.calls[0]), like(INSTRUCTION.mark))
  assert.match(lastText(model.calls[1]), like(ROOM.doneEmpty('6.1k', false)))
  assert.match(lastText(model.calls[0]), like(INSTRUCTION.why.pressure))
  assert.match(lastText(model.calls[0]), like(`${INSTRUCTION.limits('6k', false, true)}\n`), 'the line of DSH is far away')
  assert.doesNotMatch(lastText(model.calls[0]), /target|NaN/i)
})

test('done after failed commands waits for the next reply even when some marks succeeded', async () => {
  const bad = cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S999', text: 'missing' }] })
  const { input, model } = setup({ script: [[DROP_OLD, bad, cmd({ op: 'view', segments: ['S999'] }), DONE].join('\n'), DONE] })
  const result = await runRound(input)
  assert.equal(model.calls.length, 2)
  assert.match(lastText(model.calls[1]), like(ROOM.doneFailed('2.1, 3')))
  assert.equal(result.plan.marks.length, 1)
  assert.equal(result.committed, true)
  assert.equal(result.steps, 2)
})

test('notes run alongside other commands and survive clearing scratch', async () => {
  const text = '保留 42 和路径 /src/example' + '细节不能只留预览。'.repeat(24)
  const { input, model } = setup({ script: [`${cmd({ op: 'notes', text })}\n${DROP_OLD}`, 'overflow', DONE] })
  const result = await runRound(input)
  assert.equal(result.notes, text)
  assert.equal(result.plan.marks.length, 1)
  assert.match(lastText(model.calls[0]), like(`1. ${INSTRUCTION.noteStep.write}`))
  assert.match(lastText(model.calls[2]), like(INSTRUCTION.notes(text)))
  assert.match(lastText(model.calls[2]), like(INSTRUCTION.keepNotes()))
  assert.match(lastText(model.calls[2]), like(`1. ${INSTRUCTION.noteStep.check}`))
  assert.doesNotMatch(lastText(model.calls[2]), like(INSTRUCTION.writeNotes))
  assert.doesNotMatch(lastText(model.calls[2]), like(`1. ${INSTRUCTION.noteStep.write}`))
})

for (const previous of [false, true]) {
  test(`ordered room instructions and native examples: previous=${previous}`, async () => {
    const { input, model, snapshot } = setup({ script: [VIEW_ALL, DROP_OLD, DONE] })
    snapshot.boundary = previous ? 12 : -1
    input.header.tools = [{ name: 'curate_context' }, { name: 'recall_context' }]
    const result = await runRound(input)
    assert.equal(result.committed, true)
    const first = lastText(model.calls[0])
    const steps = [previous && INSTRUCTION.lookUp(true), INSTRUCTION.noteStep.write, INSTRUCTION.mark].filter(Boolean)
    const numbered = steps.map((text, i) => `${i + 1}. ${text}`).join('\n')
    assert.match(first, like(`${INSTRUCTION.steps}\n\n${numbered}\n\n`))
    assert.match(first, like(INSTRUCTION.byTool))
    assert.match(lastText(model.calls[1]), like(ROOM.noNotesTool))
    const operations = [...first.matchAll(/^- \{"op":"(\w+)"/gm)].map(m => m[1])
    assert.deepEqual(operations, ['find', 'read', 'view', 'recall', 'index', 'mark', 'preview', 'done'])
    const example = JSON.parse(first.match(/^curate_context\(([^]*?)\)$/m)[1])
    assert.deepEqual(example.notes.split('\n').map(line => line.match(/^(\w+): .+$/)?.[1]), ['Goal', 'Now', 'Next', 'Agreed', 'Open'])
    assert.deepEqual(example.commands.map(c => c.op), ['mark', 'done'])
    assert.deepEqual(example.commands[0].actions[0].quotes, [{ find: 'speedup is' }])
    assert.doesNotMatch(first, /"op":"notes"|<curate>/)
  })
}

test('a remark in place of the notes never replaces them, however often it comes; replace does', async () => {
  const full = `[要点 | 12-28 10:00]\n${'要点的内容。'.repeat(40)}`
  const kept = '要点的内容。'.repeat(40)
  const remark = cmd({ op: 'notes', text: '（沿用上一次的要点）' })
  const once = setup({ script: [`${cmd({ op: 'notes', text: full })}\n${DROP_OLD}`, `${remark}\n${DONE}`] })
  const first = await runRound(once.input)
  assert.equal(first.committed, true, 'nothing failed, so done stands')
  assert.equal(first.notes, kept, 'without the heading the model copied')
  assert.match(first.transcript.at(-1).text, like(`1. notes → ${ROOM.shorter(240, 10)}`))
  const often = setup({ script: [`${cmd({ op: 'notes', text: full })}\n${DROP_OLD}`, remark, `${remark}\n${DONE}`] })
  assert.equal((await runRound(often.input)).notes, kept)
  const meant = setup({ script: [`${cmd({ op: 'notes', text: full })}\n${DROP_OLD}`, `${cmd({ op: 'notes', text: '全部完成。', replace: true })}\n${DONE}`] })
  assert.equal((await runRound(meant.input)).notes, '全部完成。')
  // A copied heading does not make a remark longer.
  const headed = setup({ script: [`${cmd({ op: 'notes', text: full })}\n${DROP_OLD}`, `${cmd({ op: 'notes', text: `[要点 | 12-28 10:00]\n${'沿用上次的要点。'.repeat(13)}` })}\n${DONE}`] })
  assert.equal((await runRound(headed.input)).notes, kept)
  const empty = setup({ script: [`${cmd({ op: 'notes', text: '[要点 | 12-28 10:00]' })}\n${DROP_OLD}\n${DONE}`, DONE] })
  const nothing = await runRound(empty.input)
  assert.equal(nothing.notes, undefined)
  assert.ok(nothing.transcript.some(({ text }) => text.includes(ROOM.badNotes)))
  // The same for notes written with the request, and for what follows notes a person edited.
  const asked = setup({ script: [`${remark}\n${DROP_OLD}\n${DONE}`] })
  assert.equal((await runRound({ ...asked.input, notes: kept })).notes, kept)
  const short = setup({ script: [`${cmd({ op: 'notes', text: '不变' })}\n${DROP_OLD}\n${DONE}`] })
  assert.equal((await runRound({ ...short.input, notes: '必须保留的第一份要点' })).notes, '必须保留的第一份要点', 'also when these are short')
  const fixed = setup({ script: [`${cmd({ op: 'notes', text: '补充。' })}\n${DROP_OLD}\n${DONE}`] })
  assert.equal((await runRound({ ...fixed.input, notes: kept, fixedNotes: kept })).notes, `${kept}\n补充。`)
})

test('a mark that would save nothing leaves its range as it is, and done does not wait for it', async () => {
  const long = '说明'.repeat(4000)
  const { input } = setup({ script: [`${cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S1', text: '旧话题' }, { action: 'summarize', segment: 'S2', text: long }] })}\n${DONE}`] })
  const result = await runRound(input)
  assert.equal(result.committed, true)
  assert.equal(result.steps, 1)
  assert.deepEqual(result.plan.marks.map(mark => mark.text), ['旧话题'])
  assert.match(result.transcript.at(-1).text, like(`1.2 ${PLAN.unchanged(3, 4, PLAN.notSmaller(ANY, '1k'))}`))
})

test('notes beyond the limit are cut, and the reply says from where', async () => {
  const { input, model } = setup({ script: [`${cmd({ op: 'notes', text: `${'要点'.repeat(8000)}从这里起没有保存` })}\n${DROP_OLD}`, DONE] })
  assert.equal((await runRound(input)).notes, '要点'.repeat(8000))
  assert.match(lastText(model.calls[1]), like(`1. notes → ${ROOM.noted} ${REPLY.cut(16000, '从这里起没有保存')}`))
})

test('missing notes earn just one reminder and never an extra call', async () => {
  const { input, model } = setup({ script: [VIEW_ALL, DROP_OLD, DONE] })
  assert.equal((await runRound(input)).committed, true)
  assert.equal(model.calls.length, 3)
  assert.match(lastText(model.calls[1]), like(ROOM.noNotesText))
  assert.doesNotMatch(lastText(model.calls[2]), like(ROOM.noNotesText))
  assert.doesNotMatch(lastText(model.calls[2]), like(ROOM.noNotesTool))
})

test('return on provider overflow does not restart and keeps the marks', async () => {
  const { input } = setup({ script: [DROP_OLD, 'overflow'] })
  input.config.roomFull = 'return'
  const result = await runRound(input)
  assert.equal(result.end, 'return')
  assert.equal(result.plan.marks.length, 1)
  assert.equal(result.restarts, 0)
})

test('a provider overflow mid-round clears the scratch, keeps the marks, and keeps the base', async () => {
  const { input, model, snapshot } = setup({ script: [DROP_OLD, 'overflow', DONE] })
  const result = await runRound(input)
  assert.equal(result.committed, true)
  assert.equal(result.restarts, 1)
  assert.equal(result.plan.marks.length, 1)
  const resumed = model.calls[2].messages
  assert.equal(resumed.length, snapshot.replayMessages.length + 1, 'the resumed call carries only the base')
  assert.match(resumed.at(-1).content[0].text, like(ROOM.resumed(1, 1)))
  assert.deepEqual(resumed.slice(0, snapshot.replayMessages.length), snapshot.replayMessages)
})

test('the round clears itself before a call that would not fit', async () => {
  // Each reply uses nearly the 500 tokens the model reports. Reading new pages keeps the round moving.
  const page = i => cmd({ op: 'view', segments: ['S1', 'S2', 'S3', 'S4', 'S5'], lines: `${i + 2}-` })
  const script = [VIEW_ALL, ...Array.from({ length: 11 }, (_, i) => `${'x'.repeat(1800)}\n${page(i)}`), DROP_OLD, DONE]
  const { input } = setup({ script, testRoomTokens: 13_400 })
  const result = await runRound(input)
  assert.equal(result.committed, true)
  assert.ok(result.restarts >= 1)
  assert.ok(result.transcript.some(entry => entry.role === 'restart' && entry.reason === 'room'))
  for (const entry of result.transcript.filter(item => item.role === 'assistant')) assert.ok(entry.maxTokens >= MIN_OUTPUT_TOKENS)
})

test('a base that cannot fit ends the round before any call', async () => {
  const { input, model } = setup({ script: [DROP_OLD], testRoomTokens: 10000 })
  const result = await runRound(input)
  assert.equal(result.end, 'no-room')
  assert.equal(model.calls.length, 0)
})

test('an overflow at the base retries once with the smallest output allowance', async () => {
  const { input, model } = setup({ script: ['overflow', 'overflow'] })
  const result = await runRound(input)
  assert.equal(result.end, 'no-room')
  assert.equal(model.calls[1].maxTokens, MIN_OUTPUT_TOKENS)
})

test('restarts are bounded and keep the marks for the caller', async () => {
  const { input } = setup({ script: [DROP_OLD, 'overflow', VIEW_ALL, 'overflow', VIEW_ALL, 'overflow', VIEW_ALL, 'overflow'] })
  const result = await runRound(input)
  assert.equal(result.end, 'restarts')
  assert.equal(result.committed, false)
  assert.equal(result.plan.marks.length, 1)
})

test('running out of steps returns the marks made so far', async () => {
  const { input } = setup({ script: [DROP_OLD, VIEW_ALL] })
  input.config.maxSteps = 2
  const result = await runRound(input)
  assert.equal(result.end, 'steps')
  assert.equal(result.plan.marks.length, 1)
})

test('a huge newest tool result is not protected, is folded in the view, and can be read and marked', async () => {
  const { input, model, snapshot } = setup({
    script: [
      cmd({ op: 'read', seq: 14, from: 12_000 }),
      cmd({ op: 'mark', actions: [{ action: 'summarize', from_seq: 13, to_seq: 14, text: '读了大文件 big.txt；关键是校验码 Q7-1234' }] }),
      DONE,
    ],
    bigResultChars: 400_000,
    window: 200_000,
    fold: true,
  })
  assert.equal(snapshot.protectedFromIdx, snapshot.nodes.length, 'the huge newest node stays curatable')
  assert.ok(input.view.folded.size >= 1)
  const folded = model.calls.length === 0 ? input.view.replayMessages.find(message => message.role === 'tool') : null
  assert.match(folded.content[0].text, like(FOLD.marker(14, ANY, ANY)))
  assert.equal(folded.toolCallId, 'call-big', 'tool pairing is kept')
  const result = await runRound(input)
  assert.equal(result.committed, true)
  assert.match(lastText(model.calls[1]), like(ROOM.readPart(14, 12000, 48000, snapshot.replayMessages.at(-1).content[0].text.length)))
})

test('the language guess ignores paths and code', async () => {
  const { looksCjk } = await import('../src/text.js')
  assert.equal(looksCjk('请完整读一遍 /home/user/项目资料/context-notes/lab/workspace/ref/dsh-core.md 和 /home/user/项目资料/context-notes/lab/workspace/ref/dsh-session.md 的前 600 行，然后各用一句话说它们讲什么。'), true)
  assert.equal(looksCjk('Please read src/index.ts and tell me what `runRound()` does.'), false)
  assert.equal(looksCjk('Fix the bug in 调研/notes.md please, the parser crashes on empty lines.'), false)
})
