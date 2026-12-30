import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { archivedMessages, ArchiveStore, renderOriginal } from '../src/archive.js'
import { assertPrivate } from './helpers.mjs'

const setup = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wpe-archive-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ctx = new Context()
  const plugin = ctx.plugin(LocalAttachmentStore, { dshHome: dir })
  await plugin
  t.after(() => plugin.dispose())
  const store = new ArchiveStore(join(dir, 'archive'), ctx)
  const session = { id: 's', eventAt: seq => ({ seq, type: 'user/message' }), deriveEventMessage: () => ({ role: 'user', source: { kind: 'user' }, content: [] }) }
  return { dir, store, attachments: ctx.get('attachments'), input: { session, nodes: [{ seq: 1 }], span: { low: 1, high: 1 } } }
}

test('originals point to real immutable image and file objects, including extensionless images', async t => {
  const { attachments, input, store, dir } = await setup(t)
  const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  const image = await attachments.saveImage({ data, mediaType: 'image/png' })
  const file = await attachments.saveFile({ data: Buffer.from('test'), name: 'ordinary file.txt', mediaType: 'text/plain' })
  const content = [{ type: 'image', attachment: image }, { type: 'text', text: 'between' }, { type: 'file', attachment: file }]
  input.session.deriveEventMessage = () => ({ role: 'tool', content })
  let bytes
  const path = await store.save({ ...input, admit: async size => { bytes = size; return true } })
  const text = await readFile(path, 'utf8')
  const imagePath = attachments.imageHostPath(image)
  const filePath = attachments.fileHostPath(file)
  assert.ok(imagePath.startsWith(dir + sep))
  assert.match(imagePath, /objects[\\/]\w{2}[\\/][a-f0-9]{64}$/)
  assert.ok(text.includes(`read_image: ${imagePath}`))
  assert.ok(text.indexOf(imagePath) < text.indexOf('between') && text.indexOf(filePath) > text.indexOf('between'))
  assert.deepEqual(await readFile(imagePath), Buffer.from((await attachments.readImage(image)).data))
  assert.equal(await readFile(filePath, 'utf8'), 'test')
  assert.equal(bytes, Buffer.byteLength(text))
  await assertPrivate(path, 0o600)
  await assertPrivate(store.sessionDir('s'), 0o700)
  await store.discard(path)
  assert.deepEqual(await readdir(store.sessionDir('s')), [])
  assert.equal(await readFile(filePath, 'utf8'), 'test')
})

test('deeply nested replacements expand only once, including cyclic or duplicate references', () => {
  const session = {
    eventAt: seq => ({ seq, type: 'user/message', sourceEventSeqs: seq ? [seq, seq - 1] : [] }),
    deriveEventMessage: ({ seq }) => ({ role: 'user', source: { kind: seq ? 'compact-checkpoint' : 'user' }, content: [{ type: 'text', text: seq ? 'summary' : 'original' }] }),
  }
  assert.equal(renderOriginal(session, [{ seq: 10000 }, { seq: 0 }]), '#0 user\noriginal')
})

test('what DSH added on the way, a changed system prompt or set of tools, is archived in full too', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: '改用新的回答规则' }] },
    { role: 'developer', content: [{ type: 'tool-addition', toolName: 'web_search' }, { type: 'tool-removal', toolName: 'read' }] },
  ]
  const session = { eventAt: seq => ({ seq, type: `${messages[seq].role}/message` }), deriveEventMessage: ({ seq }) => messages[seq] }
  const text = renderOriginal(session, [{ seq: 0 }, { seq: 1 }])
  assert.equal(text, '#0 system prompt\n改用新的回答规则\n\n#1 tool update\ntool-addition: web_search\ntool-removal: read')
  assert.deepEqual(archivedMessages(text, 'seq-0-1-0123abcd.md').map(message => message.role), ['system', 'developer'])
})

test('save, discard and read do not follow a symlink out of a session directory', async t => {
  const { dir, store, input } = await setup(t)
  await store.save({ ...input, admit: async () => false })
  const outside = join(dir, 'outside.md')
  await writeFile(outside, 'safe')
  await symlink(dir, store.sessionDir('other'), 'junction')
  const path = join(store.sessionDir('other'), 'outside.md')
  await assert.rejects(store.read(path), /not an archive/)
  await store.discard(path)
  assert.equal(await readFile(outside, 'utf8'), 'safe')
  input.session.id = 'other'
  await assert.rejects(store.save(input))
})

test('healing ignores ordinary messages, paths outside the root and invalid archive names', async t => {
  const { dir, store, input } = await setup(t)
  const outside = join(dir, 'session-aabbccddaabbccdd', 'seq-1-9-01234567.md')
  const wrong = join(store.sessionDir('s'), 'seq-1-9-cafe.md')
  const normal = join(store.sessionDir('s'), 'seq-1-9-01234567.md')
  const valid = join(store.sessionDir('s'), 'seq-1-9-deadbeef.md')
  const paths = [outside, wrong, normal, valid]
  const session = {
    ...input.session, surface: { nodes: [0, 1, 2, 3] },
    eventAt: seq => ({ seq, type: 'user/message', sourceEventSeqs: [4] }),
    deriveEventMessage: ({ seq }) => ({ role: 'user', source: { kind: seq === 2 || seq === 4 ? 'user' : 'compact-checkpoint' }, content: [{ type: 'text', text: seq === 4 ? 'actual source' : `Original archived at: ${paths[seq]}` }] }),
  }
  await store.heal(session)
  assert.match(await readFile(valid, 'utf8'), /actual source/)
  for (const path of [outside, wrong, normal]) await assert.rejects(stat(path), { code: 'ENOENT' })
})

test('an archive comes apart into its messages, and lines that only look like headings stay text', () => {
  const text = [
    '# 自整理存档 · session-real · seq 15–19', '# 2026-12-27', '',
    '#15 用户', '请核对以下工单编号。', '#123 用户登录功能', '#124 用户注册页面', '#126 user account status', '', '#16 用户', '（这一行是正文里抄的标题）', '',
    '#17 助手', '好的。', '→ read({"path":"a"})', '', '#19 工具结果', '第一行', '', '', '#7 用户', '序号倒退，是正文',
  ].join('\n')
  assert.deepEqual(archivedMessages(text, 'seq-15-19-0123abcd.md'), [
    { role: 'user', text: '请核对以下工单编号。\n#123 用户登录功能\n#124 用户注册页面\n#126 user account status' },
    { role: 'user', text: '（这一行是正文里抄的标题）' },
    { role: 'assistant', text: '好的。\n→ read({"path":"a"})' },
    { role: 'tool', text: '第一行\n\n\n#7 用户\n序号倒退，是正文' },
  ])
  assert.deepEqual(archivedMessages('# Archive · x · cleared\n用户已清空这份存档', 'seq-15-19-0123abcd.md'), [])
})
