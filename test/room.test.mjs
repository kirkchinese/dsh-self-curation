/**
 * One round in the curation room, with a scripted model. Run: node --test plugin/test/*.test.mjs
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildView } from '../src/fold.js'
import { MIN_OUTPUT_TOKENS, runRound } from '../src/room.js'
import { buildSnapshot } from '../src/snapshot.js'
import { DEFAULT_CONFIG, cmd, estimate, fakeModel, makeMeter, makeSession } from './helpers.mjs'

const DROP_OLD = cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S1', to_segment: 'S3', text: '旧话题，与当前焦点无关' }] })
const VIEW_ALL = cmd({ op: 'view', segments: ['S1', 'S2', 'S3', 'S4', 'S5'] })
const DONE = cmd({ op: 'done' })

function setup({ script, testRoomTokens = 0, window = 1_000_000, pairs = 6, target = 4000, bigResultChars = 0, fold = false }) {
  const session = makeSession({ pairs, bigResultChars })
  const meter = makeMeter()
  const snapshot = buildSnapshot(session, meter.measure(session), DEFAULT_CONFIG, { window, lang: 'zh' })
  const view = fold
    ? buildView({ snapshot, window, extraTokens: 2000, minRoomTokens: Math.round(window * 0.5), wantRoomTokens: Math.round(window * 0.6), estimate })
    : { folded: new Set(), foldedInfo: [], replayMessages: snapshot.replayMessages, savedTokens: 0 }
  const model = fakeModel(script)
  const input = {
    ctx: { llm: model.llm, tokenMeter: meter },
    session,
    header: session.requestHeader(),
    snapshot,
    view,
    policy: { window, threshold: Math.max(6000, target + 2000), target, incomingTokens: 0 },
    config: { ...DEFAULT_CONFIG, testRoomTokens },
    route: { provider: 'fake', model: 'fake' },
    signal: new AbortController().signal,
    round: 1,
    continuation: null,
    manual: false,
  }
  return { input, model, snapshot, session }
}

test('the room request keeps the conversation prefix: same messages first, same tools, tool history passed', async () => {
  const { input, model, snapshot, session } = setup({ script: [`先删旧的。${DROP_OLD}`, DONE] })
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
  assert.match(instruction, /\[ROOM \| 第 1 轮 · 第 1 步 \| ctx=/)
})

test('commands in one reply run in order and the results come back with a status line', async () => {
  const { input, model } = setup({ script: [`${VIEW_ALL}\n${DROP_OLD}\n${cmd({ op: 'preview' })}`, DONE] })
  const result = await runRound(input)
  assert.equal(result.committed, true)
  const results = model.calls[1].messages.at(-1).content[0].text
  assert.match(results, /1\. view →/)
  assert.match(results, /2\. mark →/)
  assert.match(results, /3\. preview → 草稿纸/)
  assert.match(results, /\[ROOM \| 第 1 轮 · 第 2 步/)
})

test('a native tool call gets an error result and the round continues', async () => {
  const { input, model } = setup({ script: [{ tool: 'read' }, DROP_OLD, DONE] })
  const result = await runRound(input)
  assert.equal(result.committed, true)
  const second = model.calls[1].messages
  const toolResult = second.find(message => message.role === 'tool')
  assert.ok(toolResult !== undefined && toolResult.isError === true)
  assert.match(toolResult.content[0].text, /不能调用工具/)
})

test('a reply without commands gets a nudge', async () => {
  const { input, model } = setup({ script: ['我想想。', DROP_OLD, DONE] })
  await runRound(input)
  assert.match(model.calls[1].messages.at(-1).content[0].text, /没有读到 <curate> 指令/)
})

test('malformed JSON with raw newlines is repaired', async () => {
  const raw = '<curate>{"op":"mark","actions":[{"action":"summarize","segment":"S1","text":"第一行\n第二行"},]}</curate>'
  const { input } = setup({ script: [raw, cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S2', to_segment: 'S3', text: '旧' }] }), DONE] })
  const result = await runRound(input)
  assert.equal(result.plan.marks[0].text, '第一行\n第二行')
})

test('done is refused above the target and accepted once the plan fits', async () => {
  const { input, model } = setup({ script: [DONE, DROP_OLD, DONE] })
  const result = await runRound(input)
  assert.equal(result.committed, true)
  assert.match(model.calls[1].messages.at(-1).content[0].text, /暂时不能返回完成/)
})

test('a provider overflow mid-round clears the scratch, keeps the marks, and keeps the base', async () => {
  const { input, model, snapshot } = setup({ script: [DROP_OLD, 'overflow', DONE] })
  const result = await runRound(input)
  assert.equal(result.committed, true)
  assert.equal(result.restarts, 1)
  assert.equal(result.plan.marks.length, 1)
  const resumed = model.calls[2].messages
  assert.equal(resumed.length, snapshot.replayMessages.length + 1, 'the resumed call carries only the base')
  assert.match(resumed.at(-1).content[0].text, /【续】/)
  assert.deepEqual(resumed.slice(0, snapshot.replayMessages.length), snapshot.replayMessages)
})

test('the round clears itself before a call that would not fit', async () => {
  const script = [VIEW_ALL, VIEW_ALL, VIEW_ALL, VIEW_ALL, VIEW_ALL, VIEW_ALL, DROP_OLD, DONE]
  const { input } = setup({ script, testRoomTokens: 13000 })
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
      cmd({ op: 'read', seq: 14, page: 2 }),
      cmd({ op: 'mark', actions: [{ action: 'summarize', from_seq: 13, to_seq: 14, text: '读了大文件 big.txt；关键是校验码 Q7-1234' }] }),
      DONE,
    ],
    bigResultChars: 400_000,
    window: 200_000,
    target: 20_000,
    fold: true,
  })
  assert.equal(snapshot.protectedFromIdx, snapshot.nodes.length, 'the huge newest node stays curatable')
  assert.ok(input.view.folded.size >= 1)
  const folded = model.calls.length === 0 ? input.view.replayMessages.find(message => message.role === 'tool') : null
  assert.match(folded.content[0].text, /【已折叠】seq 14/)
  assert.equal(folded.toolCallId, 'call-big', 'tool pairing is kept')
  const result = await runRound(input)
  assert.equal(result.committed, true)
  assert.match(model.calls[1].messages.at(-1).content[0].text, /seq 14 全文，第 2\/\d+ 页/)
})

test('the language guess ignores paths and code', async () => {
  const { looksCjk } = await import('../src/text.js')
  assert.equal(looksCjk('请完整读一遍 /home/misaka/调研/self-curated-context/lab/workspace/ref/dsh-core.md 和 /home/misaka/调研/self-curated-context/lab/workspace/ref/dsh-session.md 的前 600 行，然后各用一句话说它们讲什么。'), true)
  assert.equal(looksCjk('Please read src/index.ts and tell me what `runRound()` does.'), false)
  assert.equal(looksCjk('Fix the bug in 调研/notes.md please, the parser crashes on empty lines.'), false)
})
