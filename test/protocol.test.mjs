/** Which parts of a model reply are commands. */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCommands } from '../src/protocol.js'

const DONE = '<curate>{"op":"done"}</curate>'
const ops = text => parseCommands(text).commands.map(entry => (entry.ok ? entry.command.op : 'broken'))

test('a command on its own line runs; several may share a line', () => {
  assert.deepEqual(parseCommands(`先看看。\n${DONE}\n`), { commands: [{ ok: true, command: { op: 'done' } }], skipped: 0 })
  assert.deepEqual(ops(`  <curate>{"op":"preview"}</curate> ${DONE}`), ['preview', 'done'])
})

test('a mention does not run', () => {
  for (const text of [
    `写 ${DONE} 就算完成。`,
    `${DONE} 是返回完成的写法。`,
    `- ${DONE}`,
    `> ${DONE}`,
    `\`${DONE}\``,
    `\`\`\`\n${DONE}\n\`\`\``,
    `~~~text\n${DONE}\n~~~`,
    `\`\`\`\`\n\`\`\`\n${DONE}\n\`\`\`\`\n`,
  ]) assert.deepEqual(parseCommands(text), { commands: [], skipped: 1 }, text)
})

test('a code block that never closes keeps everything after it from running', () => {
  assert.deepEqual(parseCommands(`\`\`\`\n${DONE}\n${DONE}`), { commands: [], skipped: 2 })
})

test('a summary may contain the tags, line breaks, braces and code fences', () => {
  const text = `讨论 ${DONE}\n<curate>{x}</curate>\n\`\`\`js\nif (a) { b("}") }\n\`\`\`\n结束`
  const written = JSON.stringify({ op: 'mark', actions: [{ action: 'summarize', segment: 'S1', text }] })
  for (const body of [written, written.replaceAll('\\n', '\n')]) {
    const { commands, skipped } = parseCommands(`<curate>${body}</curate>\n${DONE}`)
    assert.equal(skipped, 0)
    assert.equal(commands[0].command.actions[0].text, text)
    assert.equal(commands[1].command.op, 'done')
  }
})

test('small mistakes are repaired without touching the text', () => {
  const { commands } = parseCommands('<curate>{"op":"mark","actions":[{"action":"drop","segment":"S1","text":"[1, 2, ] 原样\n第二行",},]}</curate>')
  assert.equal(commands[0].command.actions[0].text, '[1, 2, ] 原样\n第二行')
  assert.deepEqual(ops('<curate>```json\n{"op":"done"}\n```</curate>'), ['done'])
  assert.deepEqual(ops('<curate>{"op":"done"}\n接下来的话'), ['done'], 'a forgotten closing tag')
})

test('a broken or cut-off command is reported and does not take the next one with it', () => {
  assert.deepEqual(ops(`<curate>{"op":"mark" "x"}</curate>\n${DONE}`), ['broken', 'done'])
  assert.deepEqual(ops(`<curate>{"op":"mark","actions":[{"text":"没有收尾}]}</curate>\n${DONE}`), ['broken', 'done'])
  assert.deepEqual(ops('<curate>{"op":"mark","actions":[{"action":"summ'), ['broken'])
})

test('an indented code block only shows a command; a small indent does not matter', () => {
  const command = '<curate>{"op":"done"}</curate>'
  assert.deepEqual(parseCommands(`For example:\n\n    ${command}\n\n\t${command}`), { commands: [], skipped: 2 })
  assert.equal(parseCommands(`  ${command}\n   ${command}`).commands.length, 2)
})
