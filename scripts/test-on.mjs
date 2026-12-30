#!/usr/bin/env node
/**
 * Run the unit tests on another installation of DSH. This checkout stays as it is: a temporary copy is linked to it.
 *
 *   node scripts/test-on.mjs <directory of @deepseek-ai/dsh>
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const source = resolve(import.meta.dirname, '..')
const copy = mkdtempSync(join(tmpdir(), 'self-curation-'))
try {
  for (const entry of ['client', 'index.js', 'typert.host.js', 'package.json', 'src', 'test', 'scripts']) cpSync(join(source, entry), join(copy, entry), { recursive: true })
  execFileSync(process.execPath, [join(copy, 'scripts', 'link-dsh.mjs'), ...process.argv.slice(2, 3)], { stdio: ['ignore', 'ignore', 'inherit'] })
  process.exitCode = spawnSync(process.execPath, ['--test', 'test/*.test.mjs'], { cwd: copy, stdio: 'inherit' }).status ?? 1
} finally {
  // The links first, so that nothing is ever removed through them.
  for (const name of ['@deepseek-ai', 'zod']) {
    try { unlinkSync(join(copy, 'node_modules', name)) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  rmSync(copy, { recursive: true, force: true })
}
