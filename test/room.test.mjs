/**
 * One round in the curation room, with a scripted model. Run: node --test plugin/test/*.test.mjs
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildView } from '../src/fold.js'
import { MIN_OUTPUT_TOKENS, ROOM_PURPOSE, runRound } from '../src/room.js'
import { Prices } from '../src/price.js'
import { buildSnapshot } from '../src/snapshot.js'
import { DEFAULT_CONFIG, cmd, fakeModel, lastText, makeMeter, makeSession } from './helpers.mjs'

const DROP_OLD = cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S1', to_segment: 'S3', text: '旧话题，与当前焦点无关' }] })
const VIEW_ALL = cmd({ op: 'view', segments: ['S1', 'S2', 'S3', 'S4', 'S5'] })
const DONE = cmd({ op: 'done' })

function setup({ script, testRoomTokens = 0, window = 1_000_000, pairs = 6, bigResultChars = 0, fold = false }) {
  const session = makeSession({ pairs, bigResultChars })
  const header = session.requestHeader()
  const size = new Prices().size({ session, header, meter: makeMeter() })
  const snapshot = buildSnapshot(session, size, DEFAULT_CONFIG, { window, lang: 'zh' })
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
    manual: false,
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
  assert.match(instruction, /\[ROOM \| 第 1 轮 · 第 1 步 \| ctx=/)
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
  assert.match(results, /1\. view →/)
  assert.match(results, /2\. mark →/)
  assert.match(results, /3\. preview → 草稿纸/)
  assert.match(results, /\[ROOM \| 第 1 轮 · 第 2 步/)
})

test('a native tool call gets an error result and the round continues', async () => {
  const { input, model } = setup({ script: [{ tool: 'curate_context' }, DROP_OLD, DONE] })
  const result = await runRound(input)
  assert.equal(result.committed, true)
  const second = model.calls[1].messages
  const toolResult = second.find(message => message.role === 'tool')
  assert.ok(toolResult !== undefined && toolResult.isError === true)
  assert.match(toolResult.content[0].text, /不能调用工具/)
})

test('unsupported calls get native guidance when the room has tools', async () => {
  const { input, model } = setup({ script: [{ tool: 'bash' }, DONE, DONE] })
  input.header.tools = [{ name: 'curate_context' }]
  await runRound(input)
  const result = model.calls[1].messages.find(message => message.role === 'tool')
  assert.ok(result.isError)
  assert.match(result.content[0].text, /curate_context.*recall_context/)
  assert.doesNotMatch(result.content[0].text, /<curate>/)
})

test('a reply without commands gets a nudge', async () => {
  const { input, model } = setup({ script: ['我想想。', DROP_OLD, DONE] })
  await runRound(input)
  assert.match(model.calls[1].messages.at(-1).content[0].text, /没有读到 <curate> 指令/)
})

test('a command written as an example does not run, and the model is told so', async () => {
  const { input, model } = setup({ script: [`写完以后用 ${DONE} 结束。\n\n\`\`\`\n${DONE}\n\`\`\``, DROP_OLD, DONE] })
  const result = await runRound(input)
  assert.equal(result.committed, true)
  assert.equal(result.steps, 3)
  assert.match(lastText(model.calls[1]), /有 2 处 <curate> 没有执行/)
})

test('three steps in a row that change nothing end the round, after a warning', async () => {
  const { input, model } = setup({ script: ['...', '我再想想。', cmd({ op: 'preview' }), DONE] })
  const result = await runRound(input)
  assert.equal(result.end, 'stalled')
  assert.equal(model.calls.length, 3)
  assert.match(lastText(model.calls[2]), /连续两步没有新的改动。下一步/)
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
  await runRound({ ...input, manual: true, note: '保留接口细节', notes: '只要数字' })
  const instruction = lastText(model.calls[0])
  assert.match(instruction, /「保留接口细节」/)
  assert.match(instruction, /4\. 随时可以返回完成/)
  assert.match(instruction, /人的要求优先[\s\S]*只要数字[\s\S]*没写进要点/)
  assert.match(instruction, /不要写出原文里没有的结论、许可或限制/)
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
  assert.match(lastText(model.calls[0]), /光写要点不会腾出空间/)
  assert.match(lastText(model.calls[1]), /还没有任何标记，上下文不会变小（(\S+) → \1）。要腾空间就用 mark；确定不用整理，再发一次 done。/)
  assert.match(lastText(model.calls[0]), /自动整理从 6\.0K 开始。DSH.*800\.0K/)
  assert.doesNotMatch(lastText(model.calls[0]), /目标|NaN/)
})

test('done after failed commands waits for the next reply even when some marks succeeded', async () => {
  const bad = cmd({ op: 'mark', actions: [{ action: 'drop', segment: 'S999', text: 'missing' }] })
  const { input, model } = setup({ script: [[DROP_OLD, bad, cmd({ op: 'view', segments: ['S999'] }), DONE].join('\n'), DONE] })
  const result = await runRound(input)
  assert.equal(model.calls.length, 2)
  assert.match(lastText(model.calls[1]), /指令 2\.1, 3 没有成功/)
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
  assert.match(lastText(model.calls[0]), /1\. 写要点（notes）/)
  assert.ok(lastText(model.calls[2]).includes(text))
  assert.match(lastText(model.calls[2]), /1\. 要点：上面那份会原样放进新的上下文/)
  assert.doesNotMatch(lastText(model.calls[2]), /1\. 写要点（notes）/)
})

for (const lang of ['zh', 'en']) for (const previous of [false, true]) {
  test(`ordered room instructions and native examples: ${lang}, previous=${previous}`, async () => {
    const { input, model, snapshot } = setup({ script: [VIEW_ALL, DROP_OLD, DONE] })
    snapshot.lang = lang
    snapshot.boundary = previous ? 12 : -1
    input.header.tools = [{ name: 'curate_context' }, { name: 'recall_context' }]
    const result = await runRound(input)
    assert.equal(result.committed, true)
    const first = lastText(model.calls[0])
    const steps = first.split('\n\n').find(s => /^(?:分[两三]步|Two steps|Three steps)/.test(s))
    assert.ok(steps)
    assert.equal(steps.split('\n').length, previous ? 4 : 3)
    if (lang === 'en') {
      assert.match(steps, previous ? /^Three steps.*\n1\. Look up\..*\n2\. Write notes:.*\n3\. Mark what/ : /^Two steps.*\n1\. Write notes:.*\n2\. Mark what/)
      assert.match(first, /your notes go in notes, the other commands in order in commands\. recall_context works here too/)
      assert.match(lastText(model.calls[1]), /No notes yet\. Put them in notes\./)
    } else {
      assert.match(steps, previous ? /^分三步.*\n1\. 查。.*\n2\. 写要点.*\n3\. 用 mark/ : /^分两步.*\n1\. 写要点.*\n2\. 用 mark/)
      assert.match(first, /要点写在 notes，其他指令按顺序放进 commands。整理时 recall_context 也能用/)
      assert.match(lastText(model.calls[1]), /还没写要点，记得写在 notes 里。/)
    }
    const examples = first.split('\n').filter(s => s.startsWith('{')).map(s => JSON.parse(s))
    assert.deepEqual(examples[0].commands.map(c => c.op), ['find', 'read'])
    assert.equal(examples[1].notes, '…')
    assert.deepEqual(examples[1].commands.map(c => c.op), ['mark', 'done'])
    assert.deepEqual(examples[1].commands[0].actions[0].quotes, [{ seq: 84, find: 'Retry limit' }])
    assert.doesNotMatch(first, /"op":"notes"|<curate>/)
  })
}

test('missing notes earn just one reminder and never an extra call', async () => {
  const { input, model } = setup({ script: [VIEW_ALL, DROP_OLD, DONE] })
  assert.equal((await runRound(input)).committed, true)
  assert.equal(model.calls.length, 3)
  assert.match(lastText(model.calls[1]), /还没写要点/)
  assert.doesNotMatch(lastText(model.calls[2]), /还没写要点/)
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
  assert.match(resumed.at(-1).content[0].text, /【续】/)
  assert.deepEqual(resumed.slice(0, snapshot.replayMessages.length), snapshot.replayMessages)
})

test('the round clears itself before a call that would not fit', async () => {
  // Paginated view responses shrink to fit. Read different pages to keep making progress.
  const script = [VIEW_ALL, ...Array.from({ length: 6 }, (_, i) => cmd({ op: 'view', segments: ['S1', 'S2', 'S3', 'S4', 'S5'], lines: `${i + 2}-` })), DROP_OLD, DONE]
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
  assert.match(folded.content[0].text, /【已折叠】seq 14/)
  assert.equal(folded.toolCallId, 'call-big', 'tool pairing is kept')
  const result = await runRound(input)
  assert.equal(result.committed, true)
  assert.match(model.calls[1].messages.at(-1).content[0].text, /seq 14 全文共 \d+ 字，这是第 12000–\d+ 字：/)
})

test('the language guess ignores paths and code', async () => {
  const { looksCjk } = await import('../src/text.js')
  assert.equal(looksCjk('请完整读一遍 /home/user/项目资料/context-notes/lab/workspace/ref/dsh-core.md 和 /home/user/项目资料/context-notes/lab/workspace/ref/dsh-session.md 的前 600 行，然后各用一句话说它们讲什么。'), true)
  assert.equal(looksCjk('Please read src/index.ts and tell me what `runRound()` does.'), false)
  assert.equal(looksCjk('Fix the bug in 调研/notes.md please, the parser crashes on empty lines.'), false)
})
