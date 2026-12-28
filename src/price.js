/**
 * What the parts of a context really cost.
 *
 * DSH prices text at four characters per token, whatever the language and the
 * model. Real requests cost more: a Chinese character takes most of a token,
 * and Claude counts about 1.8 times as much for the same English and code. A
 * curation sized with those prices cuts far more than it has to, because what
 * it removes counts for too little, especially in a mostly Chinese context.
 *
 * The log knows better. Each answer carries what its request cost, so what a
 * request cost more than the one before is the cost of the messages added in
 * between. Only what no request has carried yet is estimated, with two prices
 * learned the same way: one for Latin text and code, one for everything else,
 * because a model that counts more for English does not count more for Chinese.
 * @module price
 */

import { routeName } from './route.js'

/** Before anything was learned: DSH's price for Latin text, and tokens per character of other scripts (Chinese on DeepSeek: 0.64 to 0.8). */
const DEFAULT = Object.freeze({ latin: 1, wide: 0.75 })
/** Prices stay within these, however odd the requests were. */
const LIMITS = { latin: [0.4, 5], wide: [0.3, 4] }
/**
 * What messages may cost compared with the default prices. A request below it
 * was probably compacted by the provider and says nothing about the context;
 * an addition outside of it, such as pages of blanks, says nothing about others.
 */
const PLAUSIBLE = { low: 0.5, high: 8 }
/** The prices to start from count as much as this many tokens of each kind of text. */
const TRUST = 1000
/** The tool declarations come before every message. */
const TOOLS = -1

/** Characters of other than Latin scripts, which DSH counts as a quarter of a token like any other. */
function wideIn(text) {
  let count = 0
  for (let index = 0; index < text.length; index += 1) if (text.charCodeAt(index) >= 0x370) count += 1
  return count
}

/** Characters of other scripts in a message. */
const wideOf = message => (message?.content ?? []).reduce((total, block) => total + wideIn(block.text ?? '') + wideIn(block.arguments ?? ''), 0)

/** What there is to price: tokens of Latin text as DSH counts them, and characters of other scripts. */
const weightOf = (tokens, wide) => ({ latin: Math.max(0, tokens - wide / 4), wide })

const priceOf = (rates, { latin, wide }) => rates.latin * latin + rates.wide * wide

/** What two prices are learned from: the sums of a least-squares fit, begun with the prices to start from. */
export const startFrom = ({ latin, wide }) => ({ ll: TRUST, lw: 0, ww: TRUST, lc: TRUST * latin, wc: TRUST * wide })

/** Take in what an addition to the context cost. */
function learn(sums, { latin, wide }, cost) {
  const size = latin + wide
  sums.ll += latin * latin / size
  sums.lw += latin * wide / size
  sums.ww += wide * wide / size
  sums.lc += latin * cost / size
  sums.wc += wide * cost / size
}

/** @returns {{ latin: number, wide: number }} tokens per token of Latin text as DSH counts it, and per character of other scripts. */
function ratesFrom({ ll, lw, ww, lc, wc }) {
  const within = ([low, high], value) => Math.min(high, Math.max(low, value))
  const scale = ll * ww - lw * lw
  return { latin: within(LIMITS.latin, (lc * ww - wc * lw) / scale), wide: within(LIMITS.wide, (wc * ll - lc * lw) / scale) }
}

/** Prices contexts, and learns from the requests in their logs. */
export class Prices {
  constructor() {
    /** The sums by model. @type {Map<string, ReturnType<typeof startFrom>>} */
    this.models = new Map()
    /** By session: characters of other scripts by seq, by model what is known of its messages, and what its log changed when. */
    this.sessions = new WeakMap()
  }

  /**
   * The size of a session's context and of each of its nodes, in the tokens a model counts.
   * @param {object} input - inputs.
   * @param {any} input.session - the Session.
   * @param {any} input.header - header of the request that model got, or would get.
   * @param {any} input.meter - `ctx.tokenMeter`.
   * @param {boolean} [input.draft] - the session is only a preview; no price is learned from it.
   * @param {any} [input.like] - the session a preview is a longer copy of: its messages cost the same there.
   * @returns {Size} the size.
   */
  size({ session, header, meter, draft = false, like }) {
    const measurement = meter.measure(session, header)
    const route = routeName(header.config)
    if (!this.sessions.has(session)) this.sessions.set(session, { wide: new Map(), models: new Map(), declared: undefined, since: 0, breaks: [], scanned: 0 })
    const seen = this.sessions.get(session)
    const { wide, models } = seen
    /** What the requests of this model said its messages cost, up to which answer. */
    const { costs: told, upTo = TOOLS } = this.sessions.get(like)?.models.get(route) ?? {}
    const known = models.get(route) ?? { costs: new Map(told), upTo }
    models.set(route, known)

    const declared = JSON.stringify(header.tools ?? [])
    for (; seen.scanned < session.seq; seen.scanned += 1) {
      const event = session.eventAt(seen.scanned)
      const tools = event?.type === 'request/header' ? JSON.stringify(event.data.header.tools ?? []) : seen.declared
      if (tools !== seen.declared) Object.assign(seen, { declared: tools, since: seen.scanned })
      // From here on requests carry something else before the messages they add.
      if (seen.since === seen.scanned || event?.surfaceOp?.op === 'replace' || event?.type === 'image/offload') seen.breaks.push(seen.scanned)
    }
    if (known.declared !== declared) known.costs.delete(TOOLS)
    known.declared = declared
    const nodes = [{ seq: TOOLS, weight: weightOf(Math.ceil(declared.length / 4), wideIn(declared)) }]
    for (const { seq, tokens } of measurement.nodes) {
      // What an event says never changes.
      if (!wide.has(seq)) wide.set(seq, wideOf(session.deriveEventMessage(session.eventAt(seq))))
      nodes.push({ seq, weight: weightOf(tokens, wide.get(seq)) })
    }

    const present = session.requestHeader()?.config
    const sums = this.models.get(route) ?? startFrom(present && this.models.has(routeName(present)) ? ratesFrom(this.models.get(routeName(present))) : DEFAULT)
    // Each request is taken into account once, so that looking again changes nothing.
    const requests = requestsIn(session, nodes, header.config, seen).filter(({ index }) => nodes[index].seq > known.upTo)
    // What a conversation brought along from another one was learned from there.
    const inherited = this.models.has(route) ? Number(session.inheritedEventCount ?? 0) : 0
    for (const { index, from, added } of requests) {
      if (from === undefined || draft || nodes[index].seq < inherited) continue
      const weight = nodes.slice(from, index).reduce((sum, node) => ({ latin: sum.latin + node.weight.latin, wide: sum.wide + node.weight.wide }), { latin: 0, wide: 0 })
      const expected = priceOf(DEFAULT, weight)
      if (expected > 0 && added >= PLAUSIBLE.low * expected && added <= PLAUSIBLE.high * expected) learn(sums, weight, added)
      this.models.set(route, sums)
    }
    const rates = ratesFrom(sums)
    const costs = nodes.map(({ seq, weight }) => known.costs.get(seq) ?? priceOf(rates, weight))
    /** Make a run of nodes cost this much together, in the proportions known so far. */
    const settle = (from, to, cost) => {
      let sum = 0
      for (let index = from; index < to; index += 1) sum += costs[index]
      for (let index = from; index < to; index += 1) {
        costs[index] *= cost / (sum || 1)
        known.costs.set(nodes[index].seq, costs[index])
      }
    }
    for (const { index, cost, whole, from, added } of requests) {
      if (from !== undefined) settle(from, index, added)
      if (whole) settle(0, index, cost)
      known.upTo = nodes[index].seq
    }

    // Rounded as running totals, so that the parts add up to the whole.
    let sum = 0
    const tokens = costs.map((cost) => {
      const before = Math.round(sum)
      sum += cost
      return Math.round(sum) - before
    })
    return {
      rates,
      totalTokens: Math.round(sum),
      dshTokens: measurement.totalTokens,
      nodes: measurement.nodes.map((node, index) => ({ seq: node.seq, tokens: tokens[index + 1] })),
      estimate: message => Math.ceil(priceOf(rates, weightOf(meter.estimateMessage(message), wideOf(message)))),
      again: () => this.size({ session, header, meter, draft, like }),
    }
  }
}

/**
 * The requests of a model, and what the nodes before their answers still tell about them.
 * Two requests with nothing changed in between differ by what was added, whatever
 * happened since to the nodes before both.
 * @param {any} session - the Session.
 * @param {{ seq: number, weight: any }[]} nodes - the tool declarations and the surface nodes, in order.
 * @param {{ provider: string, model: string }} route - the model.
 * @param {{ since: number, breaks: number[] }} seen - since when the present tools are declared, and where requests began to carry something else.
 * @returns {Request[]} the requests in order.
 */
function requestsIn(session, nodes, route, { since, breaks }) {
  const requests = []
  const carried = { latin: 0, wide: 0 }
  let newest = TOOLS
  let newestSince = TOOLS
  let epoch = 0
  let last
  for (const [index, { seq, weight }] of nodes.entries()) {
    const event = index > 0 ? session.eventAt(seq) : undefined
    const { usage, message } = event?.type === 'assistant/message' ? event.data : {}
    const cost = (usage?.inputTokens ?? 0) + (usage?.cacheReadTokens ?? 0) + (usage?.cacheWriteTokens ?? 0)
    if (cost > 0 && message.source?.provider === route.provider && message.source.model === route.model) {
      while (breaks[epoch] < seq) epoch += 1
      const whole = seq > newest && seq > since && cost >= PLAUSIBLE.low * priceOf(DEFAULT, carried)
      const request = { index, cost, whole }
      // It can cost less than the one before, as when old reasoning is dropped, and then says nothing of its own.
      if (last === undefined ? whole : seq > newestSince && last.epoch === epoch && cost > last.cost) {
        Object.assign(request, { from: last?.index ?? 0, added: cost - (last?.cost ?? 0) })
      }
      requests.push(request)
      last = { index, cost, epoch }
      newestSince = TOOLS
    }
    newest = Math.max(newest, seq)
    newestSince = Math.max(newestSince, seq)
    carried.latin += weight.latin
    carried.wide += weight.wide
  }
  return requests
}

/**
 * @typedef {object} Request
 * @property {number} index - index of its answer.
 * @property {number} cost - its tokens.
 * @property {boolean} whole - it carried exactly what stands before its answer now.
 * @property {number} [from] - index from which on it added to the request before it, when that is known.
 * @property {number} [added] - what these cost.
 */
/**
 * @typedef {object} Size
 * @property {{ latin: number, wide: number }} rates - the prices for what no request has carried yet.
 * @property {number} totalTokens - what the next request would carry, without new messages.
 * @property {number} dshTokens - the same as DSH counts it, which decides when DSH compacts.
 * @property {{ seq: number, tokens: number }[]} nodes - the surface nodes in order.
 * @property {(message: any) => number} estimate - price of one message.
 * @property {() => Size} again - the size after a change to the context.
 */
