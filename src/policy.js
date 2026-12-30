/**
 * Thresholds of the curation room for one model route.
 *
 * The room is the space the curation dialogue can use beyond the current
 * context. The plugin keeps `roomRatio` of the window free for it, 35% by
 * default, but at most `roomLimitTokens`. Most real curations needed 10K to
 * 40K, whatever the window, and the largest 100K, so with that as the default
 * only windows below about 286K go by the ratio.
 * @module policy
 */

import compaction from '@deepseek-ai/dsh-compaction/package.json' with { type: 'json' }

// This peer is version-locked to the running DSH. Since 0.4 the request's
// output cap shrinks to fit; it is no longer deducted from the pressure limit.
const legacy = compaction.version.startsWith('0.3.')

/** Read the effective fields without keeping a proxy that might later be revoked. */
function pressurePolicy(agent, { provider, model }) {
  try {
    // Standard web presets bind a separate realm: get() alone sees no engine.
    const service = agent?.ctx?.get('compaction')
      ?? agent?.ctx?.get('agentPresets')?.serviceFor(agent, 'compaction')
    const config = (service?.engine ?? service)?.config
    if (!config) return {}
    // Use the engine's own find: subscription routes can supply virtual overrides.
    const local = config.modelPolicies?.find(row => row.provider === provider && row.model === model)
    const field = key => local?.[key] ?? config[key]
    const ratio = field('thresholdRatio')
    const headroom = field('headroomTokens')
    if (ratio !== undefined && !(Number.isFinite(ratio) && ratio > 0 && ratio <= 1)) return {}
    if (headroom !== undefined && !(Number.isSafeInteger(headroom) && headroom >= 0)) return {}
    // A local ratio replaces an inherited fixed count, and vice versa.
    const retention = local?.retainTokens !== undefined || local?.retainRatio !== undefined ? local : config
    const policy = {
      ratio, headroom, auto: config.auto, retainTail: field('retainTail'),
      retainTokens: retention.retainTokens, retainRatio: retention.retainRatio,
      summarizationProvider: field('summarizationProvider'), maxTokens: field('maxTokens'),
      minSummaryTokens: field('minSummaryTokens'),
    }
    const numbers = [policy.retainTokens, policy.retainRatio, policy.maxTokens, policy.minSummaryTokens]
    return numbers.some(value => value !== undefined && !Number.isFinite(value)) ? {} : policy
  } catch {
    return {}
  }
}

/** The size at which DSH compacts by these settings, or null when what it would keep does not fit. */
function pressureBudget(policy, window, reserve, deductOutput) {
  const ratio = policy.ratio ?? (deductOutput ? 0.8 : 0.9)
  const headroom = policy.headroom ?? (deductOutput ? 65_536 : 32_768)
  const threshold = Math.floor(Math.min(window * ratio, window - headroom - (deductOutput ? reserve : 0)))
  if (threshold <= 0) return null
  if (deductOutput || policy.retainTail) {
    const retained = policy.retainTokens ?? Math.floor((window - reserve) * (policy.retainRatio ?? 0.16))
    if (retained >= threshold || (policy.retainTokens === undefined && window <= reserve)) return null
  }
  return threshold
}

/**
 * Where DSH's own compaction starts for a route; curation must start no later.
 * @param {object} input - inputs.
 * @param {any} input.agent - the agent whose composition compacts.
 * @param {string} input.provider - route provider.
 * @param {string} input.model - route model.
 * @param {number} input.window - context window.
 * @param {number} input.reserve - output tokens a main-conversation request reserves.
 * @returns {number | null} the trigger in tokens, or null when automatic compaction is off or cannot fit.
 */
export function compactionThreshold({ agent, provider, model, window, reserve }) {
  const policy = pressurePolicy(agent, { provider, model })
  if (policy.auto === false) return null
  const threshold = pressureBudget(policy, window, reserve, legacy)
  // DSH 0.4 rejects same-route summaries without room for the minimum
  // completion after its estimate-error margin (compaction-basic/output-cap).
  if (threshold !== null && !legacy && !policy.summarizationProvider) {
    const room = window - threshold
    const max = policy.maxTokens ?? 65_536
    const cap = Math.min(max, Math.floor(room - Math.min(32_768, room / 4)))
    if (cap < (policy.minSummaryTokens ?? Math.min(16_384, max))) return null
  }
  return threshold
}

/** Code of the error that says a window is too small to curate in. */
export const TOO_SMALL = 'WINDOW_TOO_SMALL'

/**
 * Resolve the two starting lines and the nominal room.
 * @param {object} input - inputs.
 * @param {number} input.window - context window of the route.
 * @param {number} input.reserve - output tokens a main-conversation request reserves.
 * @param {number | null} input.compactsAt - where DSH's own compaction starts, if enabled.
 * @param {{ thresholdTokens: number, roomRatio: number, roomLimitTokens?: number, requestRatio: string, safetyMarginTokens: number }} input.config - curation config.
 * @returns {{ window: number, reserve: number, threshold: number, requestAt: number, room: number, compactsAt: number | null }} the policy.
 * @throws {Error} when no positive threshold fits the window.
 */
export function resolvePolicy({ window, reserve, compactsAt, config }) {
  const byRoom = Math.floor(Math.max(window * (1 - config.roomRatio), config.roomLimitTokens > 0 ? window - config.roomLimitTokens : 0))
  let threshold = config.thresholdTokens > 0 ? config.thresholdTokens : byRoom
  threshold = Math.min(threshold, compactsAt ?? Infinity, window - reserve - config.safetyMarginTokens)
  if (!(threshold > 0)) throw Object.assign(new Error(`a ${window}-token window leaves no room for a curation (${reserve} reserved for output)`), { code: TOO_SMALL })
  return {
    window,
    reserve,
    threshold,
    requestAt: Math.floor(threshold * Number(config.requestRatio ?? '60') / 100),
    room: window - threshold,
    compactsAt,
  }
}
