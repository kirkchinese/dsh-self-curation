/** Files for their owner's eyes only, written whole or not at all. Free of DSH packages: scripts/debug.mjs uses it too. @module files */
import { randomBytes } from 'node:crypto'
import { rename, rm, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

/** Windows refuses for a moment to touch a file that a virus scanner or another reader has open. */
const HELD = ['EACCES', 'EBUSY', 'EPERM']

/** Publish a complete file or leave the previous version alone, even on ENOSPC. */
export async function writePrivate(path, text) {
  const temp = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await writeFile(temp, text, { flag: 'wx', mode: 0o600 })
    for (let wait = 20; ; wait *= 2) {
      try {
        return await rename(temp, path)
      } catch (error) {
        if (process.platform !== 'win32' || !HELD.includes(error.code) || wait > 1000) throw error
      }
      await delay(wait)
    }
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}
