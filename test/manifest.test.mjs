/** The versions the package declares, judged by the check DSH itself runs before it loads a plugin. */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { evaluatePluginCompatibility } from '@deepseek-ai/dsh-app-boot'

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const { engines: _engines, ...peersOnly } = manifest

for (const version of ['0.3.0-rc.4', '0.3.0-rc.5', '0.3.1', '0.4.0-rc.1', '0.4.0', '0.4.2']) {
  test(`DSH ${version} loads the plugin`, () => {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined)
    assert.equal(evaluatePluginCompatibility(peersOnly, {}, version), undefined, 'peerDependencies agree with engines.dsh')
  })
}

for (const version of ['0.3.0-rc.3', '0.4.0-alpha.3', '0.5.0-alpha.1', '0.5.0']) {
  test(`DSH ${version} is refused`, () => {
    assert.notEqual(evaluatePluginCompatibility(manifest, {}, version), undefined)
  })
}

test('both halves of the plugin know which version they are', async () => {
  const client = await readFile(new URL('../client/client.js', import.meta.url), 'utf8')
  assert.equal(/const VERSION = '([^']+)'/.exec(client)[1], manifest.version)
})
