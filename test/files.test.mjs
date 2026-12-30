/** Files are written whole or not at all, also where something else has them open. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { writePrivate } from '../src/files.js'
import { assertPrivate } from './helpers.mjs'

test('a file is replaced as a whole and leaves nothing behind when that fails', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'self-curation-files-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'state.json')
  await writePrivate(path, 'old')
  await writePrivate(path, 'new')
  assert.equal(await readFile(path, 'utf8'), 'new')
  await assertPrivate(path, 0o600)
  await assert.rejects(writePrivate(join(dir, 'missing', 'state.json'), 'x'), { code: 'ENOENT' })
  await assert.rejects(writePrivate(dir, 'x'))
  assert.deepEqual(await readdir(dir), ['state.json'])
})

test('a file that another program holds for a moment is still replaced', { skip: process.platform !== 'win32' && 'only Windows refuses' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'self-curation-files-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'state.json')
  await writePrivate(path, 'old')
  // Like a virus scanner: others may read the file, but neither write nor remove it. Without cmdlets: loading the module of Start-Sleep can take longer than the file is waited for.
  const holder = spawn('powershell', ['-NoProfile', '-Command', `$file = [IO.File]::Open('${path}', 'Open', 'Read', 'Read'); [Console]::WriteLine('open'); [Threading.Thread]::Sleep(400); $file.Close()`])
  await once(holder.stdout, 'data')
  await writePrivate(path, 'new')
  assert.equal(await readFile(path, 'utf8'), 'new')
  assert.deepEqual(await readdir(dir), ['state.json'])
})
