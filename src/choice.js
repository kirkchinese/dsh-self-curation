/**
 * What a person chose for one conversation: curate it without being asked, or
 * leave it alone. A conversation nobody chose for goes by the plugin setting.
 *
 * The plugin's own state decides. The log says it too, because a fork copies
 * the log and nothing else, and most forks do not say which conversation they
 * came from. In the log a choice is a run of `/curate on` or `/curate off`, as
 * if it had been typed: the model never sees one. It has to be an event DSH
 * knows. A log with any other opens no more, and the records that would be
 * skipped (`appendPluginRecord`) are for DSH's own packages.
 * @module choice
 */

/** The command the choice is made with. */
export const COMMAND = 'curate'
/** Prefix of the command ids of choices made in the panel, which need no row in the chat. */
export const SWITCH_ID = 'switch-'

const WORDS = new Map([['on', true], ['resume', true], ['off', false], ['pause', false]])

/**
 * @param {string | undefined} args - what follows `/curate`.
 * @returns {boolean | undefined} what it chooses; undefined when it is about something else.
 */
export const choiceOf = args => WORDS.get((args ?? '').trim().toLowerCase())

/**
 * The latest choice in a log, made here or in the conversation it was forked from.
 * @param {any} session - the Session.
 * @returns {boolean | null} the choice; null when there is none.
 */
export function loggedChoice(session) {
  /** What the commands chose, the last to finish first; unknown until their start is reached. @type {Map<string, boolean | undefined>} */
  const done = new Map()
  for (let seq = Number(session.seq) - 1; seq >= 0; seq -= 1) {
    const { type, data } = session.eventAt(seq)
    // One that was refused, as with the plugin turned off, chose nothing.
    if (type === 'command/done' && data.kind === 'success') done.set(data.commandId, undefined)
    if (type !== 'command/run' || !done.has(data.commandId)) continue
    // The plugin logs a curation with the request for it, which can be any word.
    const choosing = data.name === COMMAND && (data.source.kind === 'user' || data.commandId.startsWith(SWITCH_ID))
    const choice = choosing ? choiceOf(data.args) : undefined
    if (choice === undefined) done.delete(data.commandId)
    else done.set(data.commandId, choice)
    const [last] = done.values()
    if (last !== undefined) return last
  }
  return null
}

/**
 * What was chosen for the conversation a fork was just made from, when that is
 * known better than its copied log says: DSH's button below an answer cuts
 * right behind that turn, so a choice made since then is not in the copy. A
 * side conversation names its source. For the others it is the conversation
 * on somebody's screen that has the same history.
 * @param {any} session - the fork.
 * @param {Iterable<string>} viewed - ids of the conversations on a screen.
 * @param {{ query: any, choice: (sessionId: string) => Promise<boolean | null>, signal: AbortSignal }} access - DSH's session query service, the choice of a conversation, and a limit on the time this takes.
 * @returns {Promise<boolean | null | undefined>} the choice, null when nobody made one; undefined when no such conversation is found, or several disagree.
 */
export async function choiceAtSource(session, viewed, { query, choice, signal }) {
  const cut = Number(session.inheritedEventCount) - 1
  if (!(cut >= 0)) return undefined
  if (session.header.parentSession !== undefined) return choice(String(session.header.parentSession))
  if (query === undefined) return undefined
  const { type, time } = session.eventAt(cut)
  const found = new Set()
  for (const id of viewed) {
    if (id === String(session.id)) continue
    let source
    try {
      source = await query.observeSession(id, { signal, projectionMode: 'none' })
      const [event] = await source.data.readEvents(cut, cut + 1)
      if (event?.type === type && event.time === time) found.add(await choice(id))
    } catch {
      // What cannot be read cannot be compared.
    } finally {
      source?.[Symbol.dispose]()
    }
  }
  return found.size === 1 ? [...found][0] : undefined
}
