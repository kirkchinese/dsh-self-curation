/**
 * Thresholds of the curation room for one model route.
 *
 * The room is the space the curation dialogue can use beyond the current
 * context. By default the plugin keeps `roomRatio` of the window free for it:
 * 35% of a 1M window is about 367K, so curation starts near 682K.
 * @module policy
 */

/**
 * The compaction threshold the shipped basic backend uses by default; the
 * composition's own compaction acts there, so curation must start no later.
 * @param {number} window - context window.
 * @param {number} reserve - output tokens a main-conversation request reserves.
 * @returns {number} the basic backend's default trigger.
 */
export function basicDefaultThreshold(window, reserve) {
  return Math.floor(Math.min(window * 0.8, window - reserve - 65_536))
}

/**
 * Resolve the curation threshold, commit target and nominal room.
 * @param {object} input - inputs.
 * @param {number} input.window - context window of the route.
 * @param {number} input.reserve - output tokens a main-conversation request reserves.
 * @param {{ thresholdTokens: number, roomRatio: number, targetRatio: number, safetyMarginTokens: number }} input.config - curation config.
 * @returns {{ window: number, reserve: number, threshold: number, target: number, room: number, basicThreshold: number }} the policy.
 * @throws {Error} when no positive threshold fits the window.
 */
export function resolvePolicy({ window, reserve, config }) {
  const basicThreshold = basicDefaultThreshold(window, reserve)
  const byRoom = Math.floor(window * (1 - config.roomRatio))
  let threshold = config.thresholdTokens > 0 ? config.thresholdTokens : byRoom
  threshold = Math.min(threshold, basicThreshold, window - reserve - config.safetyMarginTokens)
  if (!(threshold > 0)) throw new Error(`self-curation: no usable threshold for a ${window}-token window with ${reserve} reserved for output`)
  return {
    window,
    reserve,
    threshold,
    target: Math.floor(threshold * config.targetRatio),
    room: window - threshold,
    basicThreshold,
  }
}
