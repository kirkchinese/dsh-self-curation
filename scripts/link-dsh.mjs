#!/usr/bin/env node
/**
 * Link the packages of an installed DeepSeek Harness into node_modules, so that the unit tests and a local checkout
 * use the same copies as the running dsh.
 *
 *   node scripts/link-dsh.mjs [directory of @deepseek-ai/dsh; without it, the one behind the dsh command]
 */
import { existsSync, lstatSync, mkdirSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'

const isDsh = dir => existsSync(join(dir, 'node_modules', '@deepseek-ai'))

/** npm makes the command a link to lib/bin.js. On Windows it is a script next to node_modules. */
function installed() {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const command = join(dir, 'dsh')
    if (!existsSync(command)) continue
    const found = [dirname(dirname(realpathSync(command))), join(dir, 'node_modules', '@deepseek-ai', 'dsh')].find(isDsh)
    if (found) return found
  }
  throw new Error('no dsh on the PATH; give its directory')
}

const dsh = process.argv[2] ? resolve(process.argv[2]) : installed()
if (!isDsh(dsh)) throw new Error(`not a DSH installation: ${dsh}`)
const modules = resolve(import.meta.dirname, '..', 'node_modules')
if (lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${modules} is a link, and what is behind it would be changed. Remove it first.`)
mkdirSync(modules, { recursive: true })
for (const name of ['@deepseek-ai', 'zod']) {
  const link = join(modules, name)
  // Only ever take away a link. Removing a directory could go through one into the installation.
  if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(link)
  // A junction needs no special rights on Windows. Elsewhere the type is ignored.
  symlinkSync(join(dsh, 'node_modules', name), link, 'junction')
}
console.log(`linked to ${dsh}`)
