/**
 * Who else may compact a session: the subscription plugin and other compactors.
 * @module coexist
 */
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const SUBSCRIPTION = '@eddyskywalker/dsh-chatgpt-subscription'
const CODEX = 'codex-chatgpt'
const ACTIVE = 2 // Cordis FiberState.ACTIVE (a const enum)

// The modules that a package puts into the profile, chosen by what its documentation says and not by
// its name: threshold controls, audits, manual commands, summary routers and tool/image pruners are
// not competitors, and neither is a package that has to be told to take over first.
const COMPACTORS = new Set([
  // Replacement pressure engines (auto / compactIfNeeded).
  'dsh-live-compact', 'dsh-compaction-weave', 'dsh-auto-compaction-engine', 'dsh-compact-manager',
  'dsh-compaction-vcc', 'dsh-compaction-instant', 'dsh-compaction-adaptive', 'dsh-compaction-cacheaware',
  'dsh-smart-compact', 'dsh-context-zip', 'dsh-compaction-sticky-window', 'dsh-live-compact-x', '@aiwayds/dsh-dcp',
  '@elvisw/dsh-magic-context', 'dsh-argp', 'dsh-compaction-tower', 'dsh-compaction-ggrc', 'dsh-ctxopt-compaction/engine',
  // The model does it, and is reminded to.
  'billion-context', 'billion-context-dsh', 'dsh-ebbing-context', '@gurp-s/dsh-wsc/engine',
  '@gooftoken/dsh-proactive-compact', 'dsh-tool-compact', 'penro-loop',
  // Independent pre-step, fallback or end-of-task triggers.
  'dsh-auto-compact', 'dsh-background-compaction', 'dsh-compact-arsenal', 'dsh-context-selfedit',
  '@xiaobanli/dsh-compact-after-task',
])

/** People know a module by the package it is in. */
const packageName = module => module.split('/', module.startsWith('@') ? 2 : 1).join('/')

/** A loader row may be revoked independently of its neighbours. */
function visitRows(rows, visit) {
  for (const row of rows) {
    try { visit(row) } catch { /* Ignore just this row. */ }
  }
}

/** Only live host rows and the preset bound to this agent can compete. */
function hostPlugins(ctx) {
  const plugins = new Map()
  try {
    visitRows(ctx.get('loader').entries(), entry => {
      const { name, group } = entry.options
      if (group || (name !== SUBSCRIPTION && !COMPACTORS.has(name)) || entry.disabled || entry.fiber?.state !== ACTIVE) return
      const config = entry.options.config ?? {}
      if (name === SUBSCRIPTION) {
        const version = ctx.get('pluginPackages')?.packageOf(name, entry.parent.tree.ctx.baseUrl)?.version
        if (version) plugins.set(name, { config, version })
      } else if (config.auto !== false && config.enabled !== false) plugins.set(packageName(name), {})
    })
  } catch {
    // A host may not expose Loader or its package inventory.
  }
  return plugins
}

export const hasSubscription = ctx => hostPlugins(ctx).has(SUBSCRIPTION)

async function activePlugins(ctx, agent) {
  const plugins = hostPlugins(ctx)
  try {
    const presets = ctx.get('agentPresets')
    const id = presets?.composedPreset(agent.ctx)
    if (id !== undefined) {
      const preset = (await presets.compositionInventory()).find(item => item.id === id)
      visitRows(preset?.rows ?? [], row => {
        if (row.enabled && row.fiberState === ACTIVE && COMPACTORS.has(row.moduleName)) plugins.set(packageName(row.moduleName), {})
      })
    }
  } catch {
    // Preset changes must not suppress unrelated host warnings.
  }
  return plugins
}

/**
 * The subscription plugin lets the model ask for a compaction long before the
 * context is full, and compacts an idle conversation whose cache is about to
 * expire. How early depends on tables of models and providers that change with
 * every release, so all that counts here is whether it may.
 */
function subscriptionWarnings({ config, version }, { compactsAt }) {
  // Both settings exist since 2.9. Another major version may do without them.
  const [major, minor] = version.split('.', 2).map(Number)
  if (major !== 2 || !(minor >= 9)) return []
  const warnings = []
  const common = { plugin: SUBSCRIPTION, version }
  // It goes through DSH's automatic compaction, so there is none without that.
  if (compactsAt > 0 && config.compactDecisionMode !== 'conservative') warnings.push({ code: 'subscription-mode', ...common })
  if (config.compactBeforeCacheExpiry !== false) warnings.push({ code: 'subscription-idle', ...common })
  return warnings
}

// Keep only the numeric setting, never the rest of this shared preferences file.
let preference
async function imageLimit() {
  const override = Number(process.env.DSH_CODEX_MAX_IMAGE_BYTES)
  if (override > 0 && Number.isSafeInteger(Math.floor(override))) return Math.floor(override)
  const file = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'storages', 'dsh-chatgpt-subscription-preferences.json')
  const fallback = 2 * 1024 * 1024
  try {
    const { mtimeMs, size, ino } = await stat(file)
    if (preference?.file === file && preference.mtimeMs === mtimeMs && preference.size === size && preference.ino === ino) return preference.bytes
    const { maxImageBytes } = JSON.parse(await readFile(file, 'utf8'))
    const bytes = Number.isSafeInteger(maxImageBytes) && maxImageBytes > 0 ? maxImageBytes : fallback
    preference = { file, mtimeMs, size, ino, bytes }
    return bytes
  } catch (error) {
    return error.code === 'ENOENT' ? fallback : undefined
  }
}

const base64Length = bytes => 4 * Math.ceil(bytes / 3)
const dataUrlLength = (mediaType, data) => `data:${mediaType};base64,`.length + base64Length(data.byteLength)

/** Match Codex's 2048px / 2500-patch request version, not the uploaded original. */
async function wireBytes(ctx, ref, limit) {
  const store = ctx.get('attachments')
  let { width, height } = ref
  const fits = (w, h) => Math.max(w, h) <= 2048 && Math.ceil(w / 32) * Math.ceil(h / 32) <= 2500
  const resize = !fits(width, height)
  const project = (resize || base64Length(ref.bytes) > limit) && store.readImageRequest !== undefined
  if (project) {
    if (resize) {
      // Patch counts round up on both axes; an area ratio alone can be too large.
      let low = 0
      let high = 1
      for (let i = 0; i < 48; i += 1) {
        const mid = (low + high) / 2
        if (fits(Math.round(width * mid), Math.round(height * mid))) low = mid
        else high = mid
      }
      width = Math.max(1, Math.round(width * low))
      height = Math.max(1, Math.round(height * low))
    }
    const maxImageBytes = resize ? 256 * 1024 : Math.max(1, Math.floor(limit * 3 / 8))
    try {
      const version = await store.readImageRequest(ref, { width, height, maxImageBytes, imageTargetBytes: maxImageBytes })
      if (Math.max(version.width, version.height) <= Math.max(width, height)) {
        return { bytes: dataUrlLength(version.mediaType, version.data) }
      }
    } catch {
      // Only a byte-only transform is optional in resolveRequestImages.
    }
    if (resize) return { bytes: 0, retry: true }
  }
  // An unreadable attachment becomes text, not a budget omission. Never
  // memoize an original that was used only because a projection failed.
  const stored = await store.readImage(ref)
  return { bytes: dataUrlLength(stored.ref.mediaType, stored.data), retry: project }
}

/** Estimate a full resend. Sticky omissions, local links, folded history and WS deltas can change what actually travels. */
async function countImages(ctx, messages, cache, previous) {
  const { limit, sizes } = cache
  const prior = await previous
  let { bytes, images, end } = prior && !prior.retry ? prior : { bytes: 0, images: 0, end: 0 }
  // Even an unavailable id should only be attempted once per inspection.
  const failed = new Map()
  for (let i = end; i < messages.length; i += 1) {
    const message = messages[i]
    if (message.role !== 'user' && message.role !== 'tool') continue
    for (const block of message.content) {
      if (block.type !== 'image' || !block.attachment) continue
      const id = block.attachment.attachmentId
      let length = sizes.get(id) ?? failed.get(id)
      if (length === undefined) {
        const result = await wireBytes(ctx, block.attachment, limit).catch(() => ({ bytes: 0, retry: true }))
        length = result.bytes
        const target = result.retry ? failed : sizes
        target.set(id, length)
      }
      if (length > 0) {
        bytes += length
        images += 1
      }
    }
  }
  return { bytes, images, end: messages.length, retry: failed.size > 0 }
}

const imageTotals = new WeakMap()
async function imageWarning(ctx, session) {
  const limitBytes = await imageLimit()
  if (limitBytes === undefined) return
  // contentGeneration changes on replacement/projection, not simple appends.
  const { contentGeneration, nodes } = session.surface
  let cache = imageTotals.get(session)
  if (!cache || cache.limit !== limitBytes) {
    cache = { limit: limitBytes, sizes: new Map() }
    imageTotals.set(session, cache)
  }
  if (!cache.totals || cache.generation !== contentGeneration || cache.length !== nodes.length) {
    const previous = cache.generation === contentGeneration ? cache.totals : undefined
    cache.generation = contentGeneration
    cache.length = nodes.length
    cache.totals = countImages(ctx, session.deriveMessages(), cache, previous)
  }
  const pending = cache.totals
  const { bytes, images, retry } = await pending
  if (retry && cache.totals === pending) cache.totals = undefined
  if (bytes > limitBytes) return { code: 'image-limit', bytes, limitBytes, images }
}

/**
 * Look for other compaction in a session. What cannot be read counts as absent.
 * @param {{ ctx: any, agent: any, route: { provider: string, model: string }, policy: { compactsAt: number | null }, automatic: boolean }} input - the agent, its route, where DSH compacts it, and whether it is curated without being asked: otherwise the others are welcome.
 * @returns {Promise<{ warnings: any[] }>} what the person should know.
 */
export async function inspectCoexistence(input) {
  const warnings = []
  try {
    const { ctx, agent, route, policy, automatic } = input
    const plugins = await activePlugins(ctx, agent)
    for (const plugin of plugins.keys()) {
      if (automatic && plugin !== SUBSCRIPTION) warnings.push({ code: 'other-compactor', plugin })
    }
    const subscription = plugins.get(SUBSCRIPTION)
    if (subscription) {
      if (automatic) warnings.push(...subscriptionWarnings(subscription, policy))
      if (route.provider === CODEX) {
        const image = await imageWarning(ctx, agent.session)
        if (image) warnings.push(image)
      }
    }
  } catch {
    // An overview must still work during plugin or session disposal.
  }
  return { warnings }
}
