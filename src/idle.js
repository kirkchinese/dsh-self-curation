/** A single opportunity after a live turn. Restored sessions never start timers. */
import { activity, busyReason, retryAt, MIN_GAIN } from './model-request.js'
import { buildSnapshot } from './snapshot.js'

export class IdleCurations {
  constructor(engine) {
    this.engine = engine
    this.timers = new Map()
    const { ctx } = engine
    ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/start' || event.type === 'compaction/end') this.cancel(String(session.id))
      if (event.type !== 'turn/end' || event.data.reason?.kind !== 'completed' || !engine.curation.idleCuration) return
      const agent = engine.liveAgent(String(session.id))
      if (agent?.session !== session) return
      const at = activity(session).lastRequest
      if (at !== undefined) this.arm(agent, at)
    }, { global: true })
    ctx.on('agent/disposed', ({ agent }) => this.cancel(String(agent.session.id)))
    ctx.on('loader/volatile-update', () => {
      for (const { agent, at } of [...this.timers.values()]) this.arm(agent, at)
    })
    ctx.effect(() => () => {
      for (const id of this.timers.keys()) this.cancel(id)
    }, 'self-curation: idle timers')
  }

  cancel(id) {
    clearTimeout(this.timers.get(id)?.timer)
    this.timers.delete(id)
  }

  arm(agent, at) {
    const id = String(agent.session.id)
    const { engine } = this
    this.cancel(id)
    if (!engine.enabled || !engine.curation.idleCuration || engine.lifetime.signal.aborted || engine.records.choices.get(id) === false) return
    const entry = { agent, at }
    entry.timer = setTimeout(() => {
      if (this.timers.get(id) !== entry) return
      this.cancel(id)
      void this.run(agent, at).catch(error => engine.ctx.logger.warn(`self-curation: idle check skipped in ${id}: ${error}`))
    }, Math.max(0, at + engine.curation.idleMinutes * 60000 - Date.now())).unref()
    this.timers.set(id, entry)
  }

  async run(agent, at) {
    const { engine } = this
    const { session } = agent
    const id = String(session.id)
    if (agent.status !== 'idle' || engine.liveAgent(id) !== agent || engine.rooms.has(id) || engine.preparing.has(id)) return
    try {
      return engine.maintain(agent, signal => engine.prepare(agent, { signal }, ({ automatic, state, policy, pressure, size }) => {
        const config = engine.curation
        if (!automatic || !config.idleCuration || state.requested || state.running || engine.liveAgent(id) !== agent) return
        const log = activity(session)
        if (log.openStart !== undefined || log.ended?.reason?.kind !== 'completed' || log.lastRequest !== at) return
        if (Date.now() - at < config.idleMinutes * 60000 || busyReason(engine.ctx, agent)) return
        if (pressure < policy.threshold * config.idleRatio || pressure < retryAt(state, config.retryGrowthTokens)) return
        if (buildSnapshot(session, size, config, policy).curatableTokens < pressure * MIN_GAIN) return
        return { manual: false, idle: true }
      }))
    } catch { /* A new turn or another maintenance task won the race. */ }
  }
}
