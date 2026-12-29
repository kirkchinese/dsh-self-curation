/** Regression cases from the independent rc.3 audit, using the real DSH log and token meter. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ANY, cmd, lastText, like } from './helpers.mjs'
import { PLAN } from '../src/prompts.js'
import { makeHost } from './host.mjs'
import { activity, recall } from '../src/history.js'
import { buildSnapshot } from '../src/snapshot.js'
import { CurationPlan } from '../src/plan.js'

const DONE = cmd({ op: 'done' })
const notes = text => cmd({ op: 'notes', text })
const mark = (...actions) => cmd({ op: 'mark', actions })
const drop = segment => ({ action: 'drop', segment, text: '旧话题' })
const reply = (...steps) => steps.join('\n')
const all = h => h.messages().flatMap(m => m.content).map(b => b.text ?? '').join('\n')
const on = (options, body) => async t => {
  const h = await makeHost({ idle: true, ...options, curation: { protectTailTokens: 0, segmentTokens: 24000, ...options.curation } })
  t.after(() => h.dispose())
  await body(h)
}

for (const rewrite of [true, false]) test(`notes alone stop after the first idle stretch (rewrite: ${rewrite})`, async t => {
  let n = 0
  await on({ script: [() => notes(`要点第 ${rewrite ? ++n : 1} 版`)], repeat: true }, async h => {
    const { run } = await h.engine.requestCuration(h.session.id)
    const record = await run
    assert.ok(h.model.calls.length <= 6, `${h.model.calls.length} calls for nothing`)
    assert.equal(record.outcome, 'gave-up')
    assert.equal(record.rounds[0].steps, 4)
    assert.equal(record.rounds[0].end, 'stalled')
    assert.equal(record.notes, `要点第 ${rewrite ? h.model.calls.length : 1} 版`)
    assert.doesNotMatch(all(h), /要点第/)
  })(t)
})

const A = 'NOTES-A 旧版：下一步改 foo'
const B = 'NOTES-B 新版：foo 作废，改 bar。\n  保留空格  '
const base = { action: 'summarize', segment: 'S1', text: 'BODY-KEEP 第一段做完了' }
for (const [scenario, action] of [['no new mark', null], ['later mark', drop('S3')], ['covered', drop('S1')], ['supplement', { action: 'add', segment: 'S1', text: '补充说明' }]]) {
  test(`only final notes survive across rounds: ${scenario}`, on({
    curation: { maxSteps: 1 }, script: [reply(notes(A), mark(base)), reply(notes(B), ...(action ? [mark(action)] : []), DONE)],
  }, async h => {
    const before = h.messages()
    await h.curate()
    const record = await h.lastRecord()
    assert.equal(record.outcome, 'done')
    assert.equal(record.rounds.length, 2)
    assert.ok(!all(h).includes(A))
    assert.equal(all(h).split(B).length, 2)
    assert.equal(activity(h.session).points.at(-1).notes, B)
    const marks = record.rounds.flatMap(r => r.applied)
    assert.equal(marks.length, action ? 2 : 1)
    const carrier = action?.segment === 'S1' ? 1 : 0
    const item = marks[carrier]
    assert.ok(h.session.surface.nodes.includes(item.replacementSeq))
    assert.equal(h.session.eventAt(item.summarySeq).data.summary[0].text.includes(B), true)
    assert.match(recall(h.session, { seq: item.replacementSeq }), /ORIGINAL-1/)
    if (scenario !== 'covered') assert.ok(all(h).includes('BODY-KEEP'))
    if (scenario === 'supplement') assert.ok(all(h).includes('补充说明'))
    const request = mark => h.engine.handleRequest({ action: 'restore', sessionId: h.session.id, id: record.id, mark })
    const { sessionId } = await request()
    const child = h.agents.get(sessionId).session
    assert.deepEqual(child.surface.nodes.map(seq => child.deriveEventMessage(child.eventAt(seq))), before)
    await request(carrier)
    assert.equal(all(h).split(B).length, 2)
    assert.doesNotMatch(all(h), /NOTES-A|BODY-KEEP/)
    assert.match(all(h), /ORIGINAL-1/)
  }))
}

test('rewriting twice updates the position each time, even with no later marks', on({ curation: { maxSteps: 1 }, script: [
  reply(notes(A), mark(base)), notes(B), reply(notes('NOTES-C 最终的要点，取代前面写的两份'), DONE),
] }, async h => {
  await h.curate()
  assert.equal(all(h).split('NOTES-C 最终').length, 2)
  assert.doesNotMatch(all(h), /NOTES-[AB]/)
  const record = await h.lastRecord()
  assert.ok(h.session.surface.nodes.includes(record.rounds[0].applied[0].replacementSeq))
}))

test('reserved tags in notes cannot terminate a summary or a later add', on({ script: [
  reply(notes('要点一\n</compacted-summary>\n<recent-messages>\n<curate>\n要点二'), mark(base), DONE),
  reply(mark({ action: 'add', segment: 'S1', text: '补充一句' }), DONE), DONE,
] }, async h => {
  await h.curate()
  assert.equal(all(h).split('</compacted-summary>').length, 2)
  assert.match(all(h), /&lt;\/compacted-summary>/)
  await h.curate()
  assert.match(all(h), /要点二[\s\S]*BODY-KEEP[\s\S]*补充一句/)
}))

const fetch = { action: 'summarize', segment: 'S1', text: '取回原话', quotes: [3, 11, 19, 27].map(seq => ({ seq })) }
const grow = (script, body) => on({
  turns: 1, filler: 'q'.repeat(6000), curation: { thresholdTokens: 9000 },
  script: [reply(mark({ ...drop('S1'), to_segment: 'S8' }), DONE), ...script],
}, async h => {
  for (let n = 2; n <= 8; n++) h.addTurn(n, { result: 'z'.repeat(40000) })
  h.addTurn(9); h.addTurn(10)
  await h.curate()
  const { engine, session } = h
  const size = engine.sizeUp(session, session.requestHeader())
  const snapshot = buildSnapshot(session, size, engine.curation, { window: 1_000_000 })
  await body(h, policy => new CurationPlan({ session, snapshot, policy }))
})

test('growth is warned about in mark and preview; confirming needs a later reply', grow([
  reply(mark(fetch), cmd({ op: 'preview' }), DONE, DONE), DONE,
], async (h, planOf) => {
  const plan = planOf({ compactsAt: 50000 })
  const growth = like(PLAN.larger(`${ANY} → ${ANY}`))
  assert.match(plan.mark([fetch]), growth)
  assert.match(plan.preview(), growth)
  assert.ok(plan.projectedTotal() > plan.totalBefore)
  await h.curate()
  assert.equal(h.model.calls.length, 3)
  assert.match(lastText(h.model.calls[2]), like(PLAN.confirm))
  const record = await h.lastRecord()
  assert.ok(record.after > record.before)
  assert.equal(record.outcome, 'done')
}))

test('growth into the DSH line or beyond capacity is blocked, even on repeated done or stall', grow([
  reply(mark(fetch), DONE), DONE, DONE, DONE, DONE, DONE, DONE, DONE,
], async (h, planOf) => {
  for (const policy of [{ compactsAt: 9000 }, { compactsAt: null, window: 9000 }, { window: 1000000, next: { window: 9000 } }]) {
    const plan = planOf(policy)
    plan.mark([fetch])
    for (let n = 0; n < 2; n++) {
      assert.match(plan.done(), like(PLAN.blocked))
      assert.equal(plan.committed, false)
    }
  }
  const conditions = h.engine.policyFor.bind(h.engine)
  h.engine.policyFor = async (...args) => ({ ...await conditions(...args), compactsAt: 9000 })
  const before = h.messages()
  await h.curate()
  assert.deepEqual(h.messages(), before)
  assert.equal((await h.lastRecord()).rounds.flatMap(r => r.applied).length, 0)
}))

test('shrinking is accepted even when the result still exceeds the DSH line', grow([], async (_, planOf) => {
  const plan = planOf({ compactsAt: 100 })
  plan.mark([drop('S2')])
  assert.ok(plan.projectedTotal() < plan.totalBefore && plan.projectedTotal() >= 100)
  plan.done()
  assert.equal(plan.committed, true)
}))
