/**
 * What the parts of a context really cost.
 *
 * DSH prices text at four characters per token, whatever the language and the
 * model, and an image at the length of its reference. Real requests cost more:
 * a Chinese character takes most of a token, and Claude counts about 1.7 times
 * as much for the same English and code. A context sized with those prices is
 * wrong by a factor as soon as a part of it is replaced, and a curation cuts
 * far more than it has to, because what it removes counts for too little.
 *
 * The log knows better:
 * - An answer costs the output tokens its request reported. That includes the
 *   reasoning, of which the log may hold only a summary.
 * - What a request cost more than the one before is the cost of the messages
 *   added in between.
 * - Only what no request has carried yet is estimated, with prices learned the
 *   same way: for Latin text and code, for other scripts, because a model that
 *   counts more for English does not count more for Chinese, and for the system
 *   prompt with the tools, which models count lower than the code of the same length.
 *
 * Measured on 113,000 pairs of requests of 15 models, answers cost 0.99 to 1.02
 * of their output tokens, and the prices of a model hardly differ between conversations.
 * @module price
 */

import { routeName } from './route.js'

/** Before anything was learned: DSH's price for Latin text, and tokens per character of other scripts (Chinese on DeepSeek: 0.64 to 0.8). */
const DEFAULT = Object.freeze({ latin: 1, wide: 0.75 })
/** Prices stay within these, however odd the requests were. */
const LIMITS = { latin: [0.4, 5], wide: [0.3, 4] }
/**
 * What the system prompt and the tools cost of the price for Latin text: 0.7 to 1.04 on ten models. The first
 * request of a conversation is nearly all system prompt and tools, so with this it says something about the rest too.
 */
const FIXED = 0.85
/** An image without a price of its own: tokens per megapixel, up to a size, and for one of unknown size. */
const IMAGE = { perMegapixel: 1300, megapixels: 2.5, unknown: 1500 }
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

const within = ([low, high], value) => Math.min(high, Math.max(low, value))

/** Characters of other than Latin scripts, which DSH counts as a quarter of a token like any other. */
function wideIn(text) {
  let count = 0
  for (let index = 0; index < text.length; index += 1) if (text.charCodeAt(index) >= 0x370) count += 1
  return count
}

/** @param {any} block - an image block. @returns {number} about what a model counts for it. */
function imageTokens({ attachment, offloaded }) {
  if (offloaded) return 0
  const megapixels = attachment?.width * attachment?.height / 1e6
  return megapixels > 0 ? Math.round(Math.min(megapixels, IMAGE.megapixels) * IMAGE.perMegapixel) : IMAGE.unknown
}

/** What a message holds that DSH's price does not tell: characters of other scripts, and images. */
function inside(message) {
  let wide = 0
  let images = 0
  for (const block of message?.content ?? []) {
    wide += wideIn(block.text ?? '') + wideIn(block.arguments ?? '')
    if (block.type === 'image') images += imageTokens(block)
  }
  return { wide, images }
}

/** What there is to price: tokens of Latin text as DSH counts them, and characters of other scripts. */
const weightOf = (tokens, wide) => ({ latin: Math.max(0, tokens - wide / 4), wide })

const priceOf = (rates, { latin, wide }) => rates.latin * latin + rates.wide * wide

/** What prices are learned from: the sums of a least-squares fit, begun with the prices to start from, and what the fixed part cost. */
export const startFrom = ({ latin, wide, fixed }) => ({ ll: TRUST, lw: 0, ww: TRUST, lc: TRUST * latin, wc: TRUST * wide, prior: { latin, wide }, fixed: (fixed ?? 0) * 0.1, seen: fixed === undefined ? 0 : 0.1, gone: 0, kept: 0 })

/** Take in what an addition to the context cost. */
function learn(sums, { latin, wide }, cost) {
  const size = latin + wide
  sums.ll += latin * latin / size
  sums.lw += latin * wide / size
  sums.ww += wide * wide / size
  sums.lc += latin * cost / size
  sums.wc += wide * cost / size
}

/** @returns {{ latin: number, wide: number, fixed: number }} tokens per token of Latin text as DSH counts it, per character of other scripts, and per such token of the system prompt and the tools. */
function ratesFrom({ ll, lw, ww, lc, wc, fixed, seen }) {
  const scale = ll * ww - lw * lw
  const latin = within(LIMITS.latin, (lc * ww - wc * lw) / scale)
  const untold = ll > 2 * TRUST ? FIXED * latin : latin
  return { latin, wide: within(LIMITS.wide, (wc * ll - lc * lw) / scale), fixed: (fixed + 0.05 * untold) / (seen + 0.05) }
}

/** Prices contexts, and learns from the requests in their logs. */
export class Prices {
  constructor() {
    /** The sums by model. @type {Map<string, ReturnType<typeof startFrom>>} */
    this.models = new Map()
    /** By session: what its events hold, by model what is known of its messages, and what its log changed when. */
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
    if (!this.sessions.has(session)) this.sessions.set(session, { contents: new Map(), models: new Map(), declared: undefined, tools: [], breaks: [], scanned: 0 })
    const seen = this.sessions.get(session)
    const { models } = seen
    const told = this.sessions.get(like)?.models.get(route)
    const first = !models.has(route)
    /** What the requests of this model said its messages cost, up to which answer, and how much of the reasoning is gone. */
    const known = models.get(route) ?? { costs: new Map(told?.costs), lost: new Map(told?.lost), upTo: told?.upTo ?? TOOLS }
    models.set(route, known)

    const declared = JSON.stringify(header.tools ?? [])
    for (; seen.scanned < session.seq; seen.scanned += 1) {
      const event = session.eventAt(seen.scanned)
      const tools = event?.type === 'request/header' ? JSON.stringify(event.data.header.tools ?? []) : seen.declared
      const changed = tools !== seen.declared
      if (changed) {
        seen.declared = tools
        seen.tools.push({ since: seen.scanned, weight: weightOfTools(tools) })
      }
      // From here on requests carry something else before the messages they add.
      if (changed || event?.surfaceOp?.op === 'replace' || event?.type === 'image/offload') seen.breaks.push(seen.scanned)
      if (event?.type === 'image/offload') {
        for (const [seq, { images }] of seen.contents) {
          if (!images) continue
          seen.contents.delete(seq)
          for (const { costs } of models.values()) costs.delete(seq)
        }
      }
    }
    if (known.declared !== declared) known.costs.delete(TOOLS)
    known.declared = declared

    const input = { session, header, route, meter, seen, known, draft }
    // Right after a compaction nothing on the surface tells what this model counts. The requests before it do.
    if (first && !draft && told === undefined) {
      const before = surfaceBefore(session)
      const tools = before && seen.tools.findLast(({ since }) => since <= before.at)
      if (tools) {
        this.settle({ ...input, tools, nodes: before.nodes.map(seq => ({ seq })) })
        if (tools.since !== seen.tools.at(-1).since || seen.declared !== declared) known.costs.delete(TOOLS)
      }
    }
    const tools = { since: seen.tools.at(-1)?.since ?? 0, weight: weightOfTools(declared) }
    const { costs, rates, replaced, others } = this.settle({ ...input, tools, nodes: measurement.nodes })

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
      estimated: known.upTo > Math.max(replaced, others) ? undefined : others > replaced ? 'model' : replaced > TOOLS ? 'replaced' : undefined,
      nodes: measurement.nodes.map((node, index) => ({ seq: node.seq, tokens: tokens[index + 1] })),
      estimate: (message) => {
        const { wide, images } = inside(message)
        return Math.ceil(priceOf(rates, weightOf(meter.estimateMessage(message), wide)) + images)
      },
      again: () => this.size({ session, header, meter, draft, like }),
    }
  }

  /**
   * Price a surface: by what the requests on it said, and by the prices learned from them.
   * @param {object} input - what {@link size} knows; `nodes` in order, priced by DSH where that is known, and the `tools` declared then, with since when.
   * @returns {{ costs: number[], rates: ReturnType<typeof ratesFrom>, replaced: number, others: number }} what the tool declarations and each node cost, the latest compaction or curation on the surface, and the latest answer of another model.
   */
  settle({ session, header, route, meter, seen, known, draft, tools, nodes: priced }) {
    /** @type {Node[]} */
    const nodes = [{ seq: TOOLS, fixed: true, images: 0, weight: tools.weight }]
    for (const { seq, tokens, heuristicTokens } of priced) {
      const { wide, images, ...content } = this.contentOf(session, seq, seen, meter)
      // A route that prices images has counted them already.
      const own = heuristicTokens === undefined || tokens === heuristicTokens
      nodes.push({ ...content, seq, images: own ? images : 0, weight: weightOf(tokens ?? content.heuristic, wide) })
    }
    let others = TOOLS
    for (const node of nodes) {
      if (node.route === undefined || node.route === route) continue
      others = Math.max(others, node.seq)
      node.answer = undefined
    }

    const present = session.requestHeader()?.config
    const sums = this.models.get(route) ?? startFrom(present && this.models.has(routeName(present)) ? ratesFrom(this.models.get(routeName(present))) : DEFAULT)
    // Each request is taken into account once, so that looking again changes nothing.
    const requests = requestsIn(session, nodes, header.config, { since: tools.since, breaks: seen.breaks }).filter(({ index }) => nodes[index].seq > known.upTo)
    // What a conversation brought along from another one was learned from there.
    const inherited = this.models.has(route) ? Number(session.inheritedEventCount ?? 0) : 0
    for (const { index, from, added } of requests) {
      if (from === undefined || draft || nodes[index].seq < inherited) continue
      const run = nodes.slice(from, index)
      if (run.some(node => node.images || node.fixed)) continue
      const weight = run.reduce((sum, node) => (node.answer ? sum : { latin: sum.latin + node.weight.latin, wide: sum.wide + node.weight.wide }), { latin: 0, wide: 0 })
      const cost = added - run.reduce((sum, node) => sum + (node.answer?.output ?? 0), 0)
      const expected = priceOf(DEFAULT, weight)
      if (expected > 0 && cost >= PLAUSIBLE.low * expected && cost <= PLAUSIBLE.high * expected) learn(sums, weight, cost)
      this.models.set(route, sums)
    }
    let rates = ratesFrom(sums)
    const guess = ({ fixed, answer, images, weight }) => answer?.output ?? priceOf(fixed ? { latin: rates.fixed, wide: rates.wide } : rates, weight) + images
    const costs = nodes.map(node => known.costs.get(node.seq) ?? guess(node))
    /** Costs that a request told: an answer's own, and what an addition was made of. */
    const told = nodes.map(node => known.costs.has(node.seq) || node.answer !== undefined)
    /** Make a run of nodes cost this much together. What was told stays, unless the rest cannot make up for the difference. */
    const share = (from, to, cost) => {
      let firm = 0
      let open = 0
      for (let index = from; index < to; index += 1) if (told[index]) firm += costs[index]; else open += costs[index]
      const spread = open > 0 && cost - firm >= PLAUSIBLE.low * open && cost - firm <= PLAUSIBLE.high * open
      const factor = spread ? (cost - firm) / open : cost / (firm + open || 1)
      for (let index = from; index < to; index += 1) {
        if (!spread || !told[index]) costs[index] *= factor
        known.costs.set(nodes[index].seq, costs[index])
        told[index] = true
      }
    }
    for (const { index, cost, whole, from, added } of requests) {
      const news = whole && !draft && nodes.some((node, at) => node.fixed && at < index && !told[at])
      if (from !== undefined) share(from, index, added)
      if (whole) {
        drop(sums, nodes, costs, known, index, cost)
        share(0, index, cost)
        if (news && learnFixed(sums, nodes, costs, index, cost)) this.models.set(route, sums)
      }
      known.upTo = nodes[index].seq
    }
    // Asked again, this gives the same: what is not told yet follows the prices the last request left.
    rates = ratesFrom(sums)
    for (const [index, node] of nodes.entries()) if (!told[index]) costs[index] = guess(node)
    // Until a request shows it, expect what became of old reasoning after earlier replacements.
    const replaced = lastReplacement(nodes)
    if (known.upTo < replaced && sums.kept) {
      for (const [index, node] of nodes.entries()) if (node.answer && node.seq < replaced) costs[index] = Math.max(0, costs[index] - reasoningLeft(node, known) * sums.gone / sums.kept)
    }
    return { costs, rates, replaced, others }
  }

  /** What an event says never changes. */
  contentOf(session, seq, { contents }, meter) {
    if (!contents.has(seq)) {
      const event = session.eventAt(seq)
      const message = session.deriveEventMessage(event)
      const { usage, message: said } = event?.type === 'assistant/message' ? event.data : {}
      contents.set(seq, {
        ...inside(message),
        heuristic: message === null ? 0 : meter.estimateMessage(message),
        fixed: event?.type === 'system/message',
        replacement: event?.type === 'user/message' && event.surfaceOp?.op === 'replace',
        ...(said?.source ? { route: routeName(said.source) } : {}),
        ...(usage?.outputTokens > 0 && said?.source ? { answer: { output: usage.outputTokens, reasoning: Math.min(usage.reasoningTokens ?? 0, usage.outputTokens) } } : {}),
      })
    }
    return { ...contents.get(seq) }
  }
}

const weightOfTools = declared => weightOf(Math.ceil(declared.length / 4), wideIn(declared))

/** @returns {number} the latest compaction or curation among the nodes; {@link TOOLS} without one. */
const lastReplacement = nodes => nodes.reduce((last, { seq, replacement }) => (replacement ? Math.max(last, seq) : last), TOOLS)

/** Tokens of an answer's reasoning that requests still carry. */
const reasoningLeft = ({ seq, answer }, { lost }) => (answer?.reasoning ?? 0) * (1 - (lost.get(seq) ?? 0))

/**
 * A request that cost less than its parts left out old reasoning. Anthropic does that after a change to the
 * messages before it, so the first request after a replacement also tells what to expect of the next one.
 */
function drop(sums, nodes, costs, known, index, cost) {
  const before = nodes.slice(0, index)
  const replaced = lastReplacement(before)
  let excess = -cost
  let pool = 0
  let kept = 0
  for (const [at, node] of before.entries()) {
    const left = reasoningLeft(node, known)
    excess += costs[at]
    pool += left
    if (node.seq < replaced) kept += left
  }
  if (known.upTo < replaced && kept > 0.05 * cost) {
    sums.kept += kept
    sums.gone += Math.min(kept, Math.max(0, excess))
  }
  // Less than that is within what estimates are off by.
  if (pool === 0 || excess < 0.02 * cost) return
  const gone = Math.min(1, excess / pool)
  for (const [at, node] of before.entries()) {
    const left = reasoningLeft(node, known)
    if (left === 0) continue
    costs[at] = Math.max(0, costs[at] - left * gone)
    known.costs.set(node.seq, costs[at])
    known.lost.set(node.seq, 1 - (1 - (known.lost.get(node.seq) ?? 0)) * (1 - gone))
  }
}

/**
 * Take in what the system prompt and the tools cost, by how much of the request they were.
 * @returns {boolean} whether the request told.
 */
function learnFixed(sums, nodes, costs, index, cost) {
  let weight = 0
  let paid = 0
  for (let at = 0; at < index; at += 1) {
    if (!nodes[at].fixed) continue
    weight += nodes[at].weight.latin
    paid += costs[at]
  }
  if (weight < 500 || !(paid > 0)) return false
  const part = paid / cost
  const price = within(LIMITS.latin, paid / weight)
  sums.fixed += part * price
  sums.seen += part
  const paidFor = sums.fixed / sums.seen
  // Other scripts follow the model less closely: 0.77 to 1.23 of that price.
  const prior = { latin: paidFor / FIXED, wide: Math.sqrt(DEFAULT.wide * paidFor) }
  sums.lc += TRUST * (prior.latin - sums.prior.latin)
  sums.wc += TRUST * (prior.wide - sums.prior.wide)
  sums.prior = prior
  return true
}

/**
 * The surface that the last answer was given on, when passages were replaced since: a curation replaces several.
 * @param {any} session - the Session.
 * @returns {{ at: number, nodes: number[] } | undefined} that answer and the nodes up to it; undefined when nothing was compacted or curated since, so that the present surface tells the prices itself.
 */
function surfaceBefore(session) {
  let at = Number(session.seq) - 1
  while (at >= 0 && session.eventAt(at)?.type !== 'assistant/message') at -= 1
  if (!session.surface.nodes.some(seq => seq > at && session.eventAt(seq)?.type === 'user/message' && session.eventAt(seq).surfaceOp?.op === 'replace')) return undefined
  const nodes = []
  const add = (seq) => {
    if (seq <= at) { nodes.push(seq); return }
    const event = session.eventAt(seq)
    // Its sources are what it replaced, after the events that recorded the replacement.
    if (event?.surfaceOp?.op === 'replace') for (const source of event.sourceEventSeqs ?? []) if (session.eventAt(source)?.surfaceOp !== undefined) add(Number(source))
  }
  for (const seq of session.surface.nodes) add(Number(seq))
  return at < 0 ? undefined : { at, nodes }
}

/**
 * The requests of a model, and what the nodes before their answers still tell about them.
 * Two requests with nothing changed in between differ by what was added, whatever
 * happened since to the nodes before both.
 * @param {any} session - the Session.
 * @param {Node[]} nodes - the tool declarations and the surface nodes, in order.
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
 * @typedef {object} Node
 * @property {number} seq - its event, or {@link TOOLS}.
 * @property {{ latin: number, wide: number }} weight - its text.
 * @property {number} images - tokens of its images, when DSH has not priced them.
 * @property {boolean} [fixed] - the tool declarations or the system prompt.
 * @property {boolean} [replacement] - it stands for messages that were compacted or curated.
 * @property {string} [route] - the model that answered, for an answer.
 * @property {{ output: number, reasoning: number }} [answer] - what the model said it cost.
 */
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
 * @property {'model' | 'replaced' | undefined} estimated - why it does not rest on a request: this model has not answered since another one did, or since the last compaction or curation.
 * @property {{ seq: number, tokens: number }[]} nodes - the surface nodes in order.
 * @property {(message: any) => number} estimate - price of one message.
 * @property {() => Size} again - the size after a change to the context.
 */
