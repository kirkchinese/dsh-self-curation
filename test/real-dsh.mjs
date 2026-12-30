#!/usr/bin/env node
/**
 * Install the package in a real DSH the way a person does, and have a scripted model use it: a few messages, a
 * curation, a look-up of what was taken out, and a question from scripts/debug.mjs. It needs no key and no account.
 * The unit tests stand in for the agent loop, the settings and the installation; here they are DSH's own, on
 * whatever system this runs on.
 *
 *   node test/real-dsh.mjs        on the DSH that scripts/link-dsh.mjs has linked
 */
import assert from 'node:assert/strict'
import { execFileSync, execSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const plugin = resolve(import.meta.dirname, '..')
const dsh = resolve(realpathSync(join(plugin, 'node_modules', '@deepseek-ai')), '..', '..')
const root = mkdtempSync(join(tmpdir(), 'self-curation-dsh-'))
const [home, work, out] = ['home', 'work', 'out'].map(name => join(root, name))
for (const dir of [home, work, out]) mkdirSync(dir)
const env = { ...process.env, HOME: home, USERPROFILE: home, DSH_HOME: join(root, 'dsh'), DEEPSEEK_API_KEY: 'none', SELF_CURATION_OUT: out }
const run = (args, options) => [process.execPath, args, { cwd: work, env, ...options }]
const command = (...args) => execFileSync(...run([join(dsh, 'lib', 'bin.js'), ...args], { encoding: 'utf8', timeout: 300_000 }))
const step = text => console.log(`· ${text}`)

let log = ''
let host, ended
const running = () => host.exitCode === null && host.signalCode === null
try {
  const { version } = JSON.parse(readFileSync(join(dsh, 'package.json'), 'utf8'))
  step(`DSH ${version}, Node ${process.version}, ${process.platform}`)
  execSync(`npm pack --pack-destination "${root}"`, { cwd: plugin, stdio: 'ignore' })
  const pack = join(root, readdirSync(root).find(name => name.endsWith('.tgz')))
  command('plugin', '--profile', 'web', 'add', pack)
  step('installed')

  const profile = join(env.DSH_HOME, 'profiles', 'web')
  writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify([
    { id: 'self-curation-engine', config: { curation: { debug: true } } },
    { insert: [{ id: 'self-curation-driver', name: pathToFileURL(join(import.meta.dirname, 'real-dsh-driver.mjs')).href }] },
  ]))
  const port = await new Promise(done => { const server = createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => done(port)) }) })
  host = spawn(...run([join(dsh, 'lib', 'bin.js'), 'web', '--port', String(port), '--no-open']))
  ended = new Promise(done => host.once('exit', done))
  for (const stream of [host.stdout, host.stderr]) stream.on('data', data => { log += data })
  const results = join(out, 'results.json')
  for (const until = Date.now() + 180_000; !existsSync(results); await delay(200)) {
    assert.ok(running(), 'DSH ended')
    assert.ok(Date.now() < until, 'no results in time')
  }
  const { error, said, context, found } = JSON.parse(readFileSync(results, 'utf8'))
  assert.equal(error, undefined)
  assert.match(said, /^Curated: .*3 summarized/)
  assert.match(context, /Notes: the limit is 63/)
  assert.doesNotMatch(context, /line 2-7 /)
  step(said)
  assert.match(found, /line 2-7 of the second list/)
  step('the original is still found')

  const debug = (...args) => execFileSync(...run([join(profile, 'node_modules', '@kirkchinese', 'dsh-self-curation', 'scripts', 'debug.mjs'), ...args], { encoding: 'utf8', timeout: 60_000 })).trim()
  assert.match(debug('list'), /^[\da-f]{8} .* scripted .* done {2}steps=1 asked=0 open$/)
  assert.equal(debug('ask', 'latest', 'Was anything in the way?'), 'Nothing was in the way.')
  assert.match(debug('show', 'latest'), /Q \(script\): Was anything in the way\?\nA: Nothing was in the way\.$/)
  step('a script asked about the curation')
  assert.doesNotMatch(log, /self-curation:/)
  console.log('ok')
} catch (error) {
  console.error(log.slice(-4000))
  throw error
} finally {
  if (host && running()) host.kill()
  await ended
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
