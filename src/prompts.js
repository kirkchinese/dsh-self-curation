/**
 * Every text this plugin puts in front of a model, in one place. They are in English whatever language the
 * conversation is in; what a person reads is in local.js, index.js and the client.
 *
 * | Text        | Reaches the model as                  | When                                              | Stays until              |
 * | ----------- | ------------------------------------- | ------------------------------------------------- | ------------------------ |
 * | TOOLS       | tool declarations, the cached prefix  | the conversation gets the tools                   | the conversation ends    |
 * | contextLine | one line after the step's messages    | the size reaches request_from, then every +10% of the window | the next curation |
 * | REPLY       | the result of curate_context          | the model called it                               | the next curation        |
 * | instruction | the last message of a curation call   | a curation starts                                 | the curation ends        |
 * | ROOM, PLAN  | results inside a curation             | after each reply                                  | the curation ends        |
 * | RESULT      | the message that replaces a range     | a curation is applied                             | the range is curated again |
 * | DEBUG       | a question after a curation           | somebody asks, in debug mode                      | the interview ends       |
 * | RECALL      | the result of recall_context          | the model called it                               | the next curation        |
 *
 * How they are written: someone who knows the job explains it to a colleague. Where the model stands, what the
 * step is for, how to judge and why, and only then the syntax. A rule comes with its reason and stands once,
 * where it applies. Results say what happened and what to do about it. The line injected into the work is the
 * exception: it lands in the middle of a thought, so it is data only, and the tool declaration explains it.
 * @module prompts
 */

import { fmtCompact, seqRange } from './text.js'

/** Commands a curation understands. */
export const OPS = ['find', 'read', 'view', 'recall', 'index', 'notes', 'mark', 'preview', 'done']

const percentOf = (part, whole) => Math.max(0, Math.min(100, Math.round(part / Math.max(whole, 1) * 100)))
const some = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

// ------------------------------------------------------------------ the tools

/** Part of the cached prefix, so nothing in it changes. Some providers take at most 1024 characters per description. */
export const TOOLS = {
  curate: {
    description: `In a long conversation, most of the context was needed once and isn't needed any more. A curation sorts it out: you go through the conversation yourself and decide what stays word for word, what shrinks to a summary and what goes. The originals stay in the session log, where recall_context reads them. This tool saves a checkpoint of the work and asks for a curation.

A good moment is when a piece of work is finished or the topic is about to change: you still know what mattered and need few of the details. In the middle of debugging, an edit or a train of thought, the details you are holding are just what a summary would lose.

There's no need to watch the size or to cut a task short: without a request, a curation starts by itself between two steps once the context is full enough, and the work goes on afterwards. Now and then a line [CONTEXT | used | request_from | auto_at] gives the present size, the size from which a request is carried out, and the size at which one starts by itself. It needs no answer.`,
    parameters: {
      title: { type: 'string', description: 'Short title of the checkpoint.' },
      notes: { type: 'string', description: 'What you need to go on with the work: what the user wants, what you are doing and how far it is, what has been checked and what is only assumed, the next steps with the details they need, what is open, and agreements that still hold. They are carried over word for word and are the first thing you read after the curation, so put in the thing itself and not where it was. There is only one version: when the curation runs, these take the place of the notes from the last one, so bring along whatever still holds in those. A request and a checkpoint need them; during a curation, send them only to write or replace the notes.' },
      when: { type: 'string', enum: ['turn_end', 'next_step', 'none'], description: 'turn_end (default): curate when this turn ends. next_step: curate before your next step, for when much of this turn is still ahead. none: only save the checkpoint. Leave it out during a curation.' },
      commands: { type: 'array', items: { type: 'object', additionalProperties: true, properties: {} }, description: 'Only during a curation, whose instruction explains them.' },
    },
  },
  recall: {
    description: `Read the original messages behind the summaries in this conversation. A curation takes messages out of the context, but they stay in the session log, and this is how you get at them: find searches their text, seq reads one message, checkpoint shows the notes and messages of a checkpoint, and without arguments you get the list of checkpoints.

Use it when a summary leaves out a detail you need, and before you say that something was never said or done, because a summary that doesn't mention it proves nothing. What comes back is text only, no images, and it is history: requests in it were dealt with at the time, or later messages cover them.`,
    parameters: {
      checkpoint: { type: 'integer', description: 'Checkpoint number.' },
      find: { type: 'string', description: 'Text to find, ignoring case; | separates alternatives. What isn\'t found as written is looked for without punctuation and spaces, then as separate words on one line.' },
      seq: { type: 'integer', description: 'Message number in the original log.' },
      lines: { type: 'string', description: 'Line range (start-end), or the lines value of a previous result to continue it.' },
    },
  },
}

// ------------------------------------------------------- the line in the work

/**
 * Where the conversation stands. Data only: the tool declaration says what it is for.
 * @param {{ used: number, window: number, requestFrom: number, autoAt: number }} size - tokens.
 * @returns {string} one line.
 */
export const contextLine = ({ used, window, requestFrom, autoAt }) =>
  `[CONTEXT | used=${fmtCompact(used)}/${fmtCompact(window)} (${percentOf(used, window)}%) | request_from=${fmtCompact(requestFrom)} | auto_at=${fmtCompact(autoAt)}]`

/**
 * Read the size back from a line in the log.
 * @param {string} text - a line this plugin injected, of any version.
 * @returns {number} the tokens it reported; 0 when it does not say.
 */
export function reportedSize(text) {
  const [, value, unit] = /^\[CONTEXT \| used=([\d.]+)([kM]?)/.exec(text) ?? []
  return Number(value ?? 0) * ({ k: 1e3, M: 1e6 }[unit] ?? 1)
}

// -------------------------------------------------- answers of curate_context

/** What happened, and under which condition the rest happens. */
export const REPLY = {
  saved: n => `Checkpoint ${n} saved.`,
  turn_end: 'The curation runs when this turn ends.',
  next_step: 'The curation runs before your next step.',
  moved: reason => `It can't run before your next step, because ${reason}. It runs when this turn ends instead.`,
  // Conditions checked again at the end of the turn. The request is dropped when they do not hold then.
  early: (used, at) => `One condition: by then the context has to hold ${at}, and it holds about ${used} now. If it doesn't, the request is dropped, and you can ask again later.`,
  wait: (used, at, growth) => `One condition: by then the context has to hold ${at}, which is ${growth} more than after the last curation, and it holds about ${used} now. If it doesn't, the request is dropped, and you can ask again later.`,
  little: percent => `One condition: by then at least 10% of the context has to be something a curation can free, and it is about ${percent}% now. If it isn't, the request is dropped.`,
  // Reasons not to curate within a turn, after "because".
  unmet: 'its condition isn\'t met yet',
  interrupt: percent => `it could free only about ${percent}% of the context, and interrupting a turn takes at least 20%`,
  steps: n => `the last curation was only ${some(n, 'step')} ago, and it takes at least 16`,
  agents: n => `${n === 1 ? 'a subagent is' : `${n} subagents are`} still running`,
  jobs: n => `${n === 1 ? 'a background job' : `${n} background jobs`} from this turn ${n === 1 ? 'is' : 'are'} still running`,
  unknown: 'it isn\'t clear whether subagents and background jobs have finished',
  // Nothing was requested.
  off: 'No curation was requested, because automatic curation is off in this conversation.',
  disabled: 'No curation was requested, because the settings don\'t let the model ask for one. It still starts by itself once the context is full enough.',
  busy: 'No other curation was requested, because one is already running or waiting to run.',
  unavailable: 'No curation was requested, because this conversation can\'t be curated yet.',
  outside: 'No curation is going on, so the commands were not carried out, and none was requested. Commands only work as an answer to the instruction of a curation.',
  // What was not taken as given.
  longTitle: 'The title was cut to 80 characters.',
  cut: (limit, text) => `The notes are longer than ${limit} characters, so everything from “${text}” on was not saved.`,
  invalid: limit => `notes is missing or empty. It takes 1 to ${limit} characters.`,
  converted: 'In this conversation the checkpoint goes to the context curation.',
}

// ------------------------------------------------------------- the curation

/**
 * The state of a curation, on top of the instruction and below every result.
 * @param {{ round: number, step: number, left: number, before: number, after: number }} state - `left` is what the exchange may still use.
 * @returns {string} one line.
 */
export const curationLine = ({ round, step, left, before, after }) =>
  `[CURATION | round=${round} | step=${step} | workspace_left=${fmtCompact(Math.max(0, left))} | context=${fmtCompact(before)}→${fmtCompact(after)}]`

/** Why a round ended, after "because". */
export const REASONS = {
  steps: 'it ran out of steps',
  restarts: 'the workspace ran out several times',
  'no-room': 'there was too little space to work in',
  truncated: 'the output was cut off',
  stalled: 'several steps in a row changed nothing',
  error: 'a request failed',
}

const ranOut = exit => (exit ? 'the conversation goes on with the marks made so far' : 'the exchange so far is cleared and you carry on, with your marks intact')

export const INSTRUCTION = {
  situation: `The conversation is paused here so that you can go through its context and decide what stays in it. When you're done, it goes on from the point where it stopped, and from then on you have only what you left: anything you shorten or drop is out of sight, and you won't notice that it's missing.`,
  aim: `You're asked to do this yourself because you know what the work is about, and no fixed rule does. The aim isn't the smallest context but one you can go on working from. The next step should be possible without looking anything up, and whatever else might matter again should have left a trace: that it happened, how it ended and where to find it. This isn't a reply to the user, and the exchange itself isn't kept, only what comes out of it.`,
  switched: (model, window) => `One thing is different this time: the user has switched models. After the curation ${model} goes on instead of you, with a window of ${window}. It has seen none of this and will know only what you leave. So where this text speaks of what you will need afterwards, think of what it will need.`,
  standIn: (model, window) => `One thing is different for you: you are only standing in. ${model} leads this conversation and goes on with it afterwards, with a window of ${window}. It can't ask you anything and will know only what you leave. So where this text speaks of what you will need afterwards, think of what it will need.`,
  why: {
    model: 'You asked for this curation.',
    other: 'The model that was working here asked for this curation.',
    manual: 'The user started this curation.',
    pressure: 'This curation started by itself, because the context was full enough.',
    idle: 'This curation started by itself, while the conversation was at rest.',
  },
  size: (total, fixed, window, incoming) => `The context holds about ${total} tokens of a window of ${window}. About ${fixed} of that can't be changed: the tool declarations, the system prompt${incoming ? ', the messages labelled [protected] below and the one that comes next' : ' and the messages labelled [protected] below'}.`,
  limits: (auto, dsh, again) => `There's no size you have to reach${auto ? `, but ${again ? 'the next one starts' : 'a curation starts by itself'} once the context reaches about ${auto}, so the more you keep, the sooner you'll be back here` : ''}.${dsh ? ` DSH's own compaction starts at ${dsh} by its own count and would replace nearly everything with one summary, so it's worth staying well below that.` : ''}`,
  fit: (window, auto) => `This time there is a size to get below. The conversation goes on in a window of ${window}${auto ? `, where a curation starts by itself at ${auto}` : ''}, so what stays has to come to clearly less than that.`,
  wish: text => `The user asked for this curation, with these words: "${text}". What they ask for comes first, even where the notes say something else.`,
  again: (round, reason, applied, failed, before, now) => `This is round ${round}. The last round ended because ${reason}. Its marks have been applied (${applied}${failed ? `, while ${failed} could not be` : ''}), and the context went from ${before} to ${now}. Go on from here, or send done if it's good as it is.`,

  ahead: text => `## The message that comes next

The conversation goes on with this message after the curation, so don't answer it here, and there's no need to repeat it in the notes. You see it now because it tells you what you'll need.

<next_message>
${text}
</next_message>`,
  cut: n => `[… ${n} characters are left out here. They can't be read during the curation, but the message arrives complete. …]`,
  notes: text => `## The notes

<notes>
${text}
</notes>

If the notes don't mention something, that doesn't make it unimportant. Judge by the conversation itself.`,
  points: text => `## Checkpoints since the last curation

What was written down along the way. Each one describes the moment it was saved, and nothing in them is a new task.

<checkpoints>
${text}
</checkpoints>`,

  keep: (earlier, images) => `## What to keep

Go by how far something is from what you're working on now, not by how old it is. Look at the whole conversation that way${earlier ? ', including the summaries from earlier curations' : ''}: something from this morning may be what you need next, and the last hour may already be over.

- **What you're in the middle of** stays word for word: the step you were taking when this interrupted you, and what it builds on. So does your last answer to the user, whatever it was about, because the reply to it may be just "yes, the second one". If nothing is under way, that last exchange is all that has to stay. Don't make up a next step.
- **What you'll come back to**, because it's related or only paused, becomes a summary that quotes the lines that matter.
- **What is over** becomes a sentence or two: what it was and how it came out. That keeps you from doing it twice, and it tells you that there is something to look up. If even that will never matter, drop it.${earlier ? `
- **What you've come back to**, after an earlier curation shortened or dropped it, needs more than what is left of it. The originals are still in the log, so bring back what matters now, as quotes below what stands there now or in the notes.` : ''}

Most of the space is usually in a few long tool results and attachments, so start with those. A file or a long-term memory can be read again, and of a long log it's often two lines that settled the question.${images ? " An image can't be read again, because only text comes back from the log. Write down what you need from it before you cut it." : ''}

With a short message it's the other way round. Shortening a few hundred tokens frees next to nothing and costs you the exact words, so leave it alone, even when it has nothing to do with the work. But they add up. Where a finished piece of work runs through many messages, or where short leftovers of finished things have piled up over several curations, old summaries among them, take the whole stretch as one range, across segments if need be, and write one summary for it. That reads better than a summary for each part and takes less space. Write out the names, ids, numbers and decisions one by one, because afterwards nothing else will hint at them, and move agreements that still hold into the notes.`,

  write: `## Writing it down

Write in the language of the conversation, even though this text and its example are in English.`,
  notesRole: `**The notes** are the first thing you'll read afterwards, and they are carried over exactly as you write them. They're for what is current: what the user wants, what you're working on and how far it is, what has been checked and what is only assumed, the next steps with the details they need, what is open or waiting, and agreements that still hold. Put in the thing itself and not where it was. "The three paths from the list above" is worth nothing once the list is a summary.`,
  writeNotes: `There are none yet. If you send notes a second time, they replace the first ones, because there is only one version.`,
  renewNotes: title => `The present ones are from the last curation and stand in the context under ${title}. If nothing in them has changed, leave them. Otherwise write them anew and complete, with everything that still holds, because the new version replaces the old one.`,
  keepNotes: (older, asOf) => `This time they are already there: the notes above were written ${asOf ? `with the request, at ${asOf}, so they don't know what has happened since` : 'for this curation'}. ${older ? `They'll take the place of those from the last one, which stand in the context under ${older}. Compare the two once, because whatever still holds in the old notes and isn't in the ones above would be gone. ` : ''}If something is missing or has changed, send the notes again, complete, and they replace the ones above. Otherwise there's nothing to send.`,
  fixedNotes: older => `This time the user has edited the notes above, and they're carried over as they stand${older ? `, in place of those from the last curation, which stand in the context under ${older}. Compare the two once, because whatever still holds in the old notes and isn't in the ones above would be gone` : ''}. If there's something to add, send only the addition. It goes below the user's text, and sending another one replaces it.`,
  // Which content that is, and how to write it, are rules of the memory. They are not repeated here.
  memory: `There is also a long-term memory, which later conversations can read, and which has its own rules for what belongs in it. If something here does and hasn't been written there yet, list it at the end of the notes under "To be written to long-term memory", one item per line. It can't be written during a curation, and the list is what reminds you afterwards. Take out what has been written, and leave the heading out if there's nothing.`,
  summaries: `**Summaries** are for what has happened. Afterwards a summary is simply what you believe happened, so it mustn't say more than the original did. A proposal stays a proposal, something untested stays untested, and a yes or no to one thing isn't a rule for the next. If you notice a mistake or draw a new conclusion while you're going through all this, put it in the notes and say that it's from now. Where the matter itself is over, a sentence with the seq is enough.`,
  words: `Where **the exact words** count, as with something the user said, an error, a command or a number, quote instead of retelling. The quotes field copies the lines from the original for you, so nothing gets mistyped. Give paths and ids in full, because a shortened one can't be searched for. What already stands in the notes, or in a message that stays, doesn't need to be said again.`,
  drift: `Before you shorten an earlier summary, look at its original where it matters, because a summary of a summary drifts.`,

  steps: '## How to go about it',
  lookUp: later => `Look for gaps. Has the work come back to something that an earlier summary stands for? Then open that summary with view before you write anything, even if it looks complete. It can't tell you what it left out, which may be a wish, an exception or a reason that you need now, and a search will hardly show it, because you can only search for what you know. The next steps, or something the user wants done later, may also rest on a thing that the context only points to, such as a result that is mentioned but not stated. Read it now with find or read, and put what you find into the notes. You know now that you need it; afterwards you may not.${later ? ' What you might need some day can wait, since it can still be looked up then.' : ''}`,
  noteStep: { write: 'Write the notes.', renew: 'Bring the notes up to date, if something in them has changed.', check: 'Go through the notes above, and send them anew if something is missing.', add: 'If something is missing from the notes above, send the addition.' },
  mark: `Mark what to summarize or drop, and send done. Whatever you don't mark stays word for word, so notes alone free no space.`,
  once: `If there is something to look up, ask for all of it in one reply, and write the notes and the marks once you've seen the results. Otherwise everything fits into a single reply.`,

  know: '## Good to know',
  recallable: `- The originals of what you mark stay in the session log, and recall_context reads them afterwards. So a cut that turns out wrong can be repaired, as long as something in the context tells you that there's more to find.`,
  archived: `- The originals of what you mark are saved as files. The text that takes their place says where, and read or grep opens them afterwards. So a cut that turns out wrong can be repaired, as long as something in the context tells you that there's more to find.`,
  unarchived: `- Nothing is archived this time. The originals of what you mark stay in the session log, where the user can restore them, but you won't be able to read them yourself. When in doubt, keep it.`,
  protected: `- Some messages are labelled [protected] below: system messages and, unless they are very long, the user's latest message, the last answer to the user and tool results you haven't dealt with yet. They stay as they are, and a range can't contain them, so mark what comes before and after separately.`,
  workspace: exit => `- The line at the top comes back with every result. workspace_left is how much your replies and their results can still take up; when it runs out, ${ranOut(exit)}. context is the size before the curation, and the size after it with the marks made so far.`,

  commands: '## Commands',
  byTool: `Send them with curate_context: the notes in notes, everything else as a list in commands, which is carried out in order. recall_context works here as well. All other tools wait until the conversation goes on.`,
  byText: `Write each command on a line of its own as <curate>{…}</curate>, outside code blocks. Tools don't run during a curation.`,
  find: `searches what was taken out earlier and shows the lines that match, long ones shortened. Of what is still in the context it only says where it stands. | separates alternatives. What isn't found as written is looked for without punctuation and spaces, then as separate words on one line.`,
  read: `shows one original message; without lines, all of it.`,
  view: `lists the messages in segments, or those from from_seq to to_seq, and opens an earlier summary down to its originals: the beginning of everything that was said, and one line for each run of tools. read shows any of them in full.`,
  recall: `shows a checkpoint; without a number, the list of them.`,
  index: `shows the list of segments again.`,
  noteOp: `writes the notes.`,
  markOp: `marks ranges, as described below.`,
  preview: `shows the context as it would be, and names the paths, ids and longer numbers from the earlier notes and the checkpoints that would no longer be in it. You don't need it to finish; it's there for when a large cut makes you unsure.`,
  done: `ends the curation, without showing you the results of the other commands in that reply. If one of them failed, done doesn't count yet, and you get to see them.`,
  actions: `### Marks

Every action in mark names a range and says what becomes of it. Each of them succeeds or fails by itself. The range is a segment, with to_segment for several in a row, or everything from from_seq to to_seq, which don't have to be messages themselves.

- summarize puts your text and its quotes in its place. They have to be shorter than the range. If they aren't, the range stays as it was, and done doesn't wait for it. A range with an earlier summary in it is measured by the originals behind that summary, so it may grow again.
- drop removes it. text says in a few words what was there.
- add leaves an earlier summary as it is and puts your text below it. The range is that one summary. It's for a summary that only lacks something; one that is out of date is better written anew with summarize.
- keep takes back every mark that touches the range.

A new mark takes the place of any earlier one it touches, as a whole, so don't mark part of a range again.

With summarize and add you can send quotes. Each item copies whole lines from the original and puts them below your text:

- {"find":"speedup"} takes every line in the range that matches, and is usually all you need. It searches the way find does. If nothing matches, or more than 20 lines do, that action fails. A line that several messages share is copied once.
- {"seq":84,"find":"speedup"} looks only in that message, for when you know its number from a find or a view. It can also be one that was taken out earlier.
- {"seq":84,"lines":"3-5"} takes lines 3 to 5 of it, or the whole message without lines.`,
  example: `### Example

A whole curation in one reply, from a conversation about a nightly backup:`,

  segments: n => `## What is in the context

${some(n, 'segment')}. The S numbers hold for this curation only, so in notes and summaries refer to a message by its seq, which is its number in the log. The numbers have gaps. Sizes are estimated tokens.`,
  folded: list => `Too large to show in full: ${list}. You see the beginning and the end of each here. Read the middle before you summarize one. This only concerns the view: unmarked, they stay complete.`,
}

/** What a good curation looks like: notes that can be worked from, a summary that keeps apart what was tested, a trace of what is gone. */
const EXAMPLE = {
  notes: `Goal: back up the photo library to the NAS every night, finished by 06:00.
Now: /srv/backup/run.sh works when started by hand (412 GB in 3 h 10 min). backup.timer is written but has never run.
Next: enable the timer, then check /var/log/backup.log tomorrow morning.
Agreed: never use --delete; he clears out old files himself.
Open: keep the logs for 14 or 30 days? He wants to think about it.`,
  actions: [
    { action: 'summarize', segment: 'S2', to_segment: 'S3', text: 'Why the first run took 11 hours: rsync compared the checksums of all files (-c). Without -c it takes 3 h 10 min, measured once on the whole library. A second disk was suggested but not bought.', quotes: [{ find: 'speedup is' }] },
    { action: 'drop', from_seq: 61, to_seq: 96, text: 'Folder listings, used once to find the largest folders.' },
  ],
}

/** The commands as they are written, with the notes and the marks last, in the order they are used. */
function commandList(useTool) {
  const t = INSTRUCTION
  const write = command => (useTool ? JSON.stringify(command) : `<curate>${JSON.stringify(command)}</curate>`)
  const actions = EXAMPLE.actions.map(action => `      ${JSON.stringify(action)}`).join(',\n')
  const example = useTool
    ? `curate_context({\n  "notes": ${JSON.stringify(EXAMPLE.notes)},\n  "commands": [\n    {"op":"mark","actions":[\n${actions}\n    ]},\n    {"op":"done"}\n  ]\n})`
    : [{ op: 'notes', text: EXAMPLE.notes }, { op: 'mark', actions: EXAMPLE.actions }, { op: 'done' }].map(write).join('\n')
  return [
    t.commands,
    useTool ? t.byTool : t.byText,
    [
      [{ op: 'find', text: 'retry|backoff' }, t.find],
      [{ op: 'read', seq: 84, lines: '10-40' }, t.read],
      [{ op: 'view', segments: ['S3', 'S4'] }, t.view],
      [{ op: 'recall', checkpoint: 3 }, t.recall],
      [{ op: 'index' }, t.index],
      ...(useTool ? [] : [[{ op: 'notes', text: '…' }, t.noteOp]]),
      [{ op: 'mark', actions: ['…'] }, t.markOp],
      [{ op: 'preview' }, t.preview],
      [{ op: 'done' }, t.done],
    ].map(([command, text]) => `- ${write(command).replace('["…"]', '[…]')} ${text}`).join('\n'),
    t.actions,
    `${t.example}\n\n${example}`,
  ]
}

/**
 * The instruction that opens a round.
 * @param {object} d - what is known.
 * @param {string} d.status - {@link curationLine}.
 * @param {number} d.total - tokens in the context, with what is about to be added.
 * @param {number} d.constant - the part of them that cannot be curated.
 * @param {number} d.window - context window.
 * @param {boolean} d.incoming - messages are about to be added.
 * @param {string} [d.ahead] - what they say, if they carry work: it tells what the conversation is about next.
 * @param {number} [d.auto] - where automatic curation starts, if it is on.
 * @param {number} [d.fit] - the window the conversation goes on in, when the context does not fit into it as it is.
 * @param {boolean} [d.images] - some of what can be marked is an image.
 * @param {number | null} d.dsh - where DSH's own compaction starts, if it does; mentioned when the context is near it.
 * @param {{ model: string, window: number, switched: boolean }} [d.successor] - the model that goes on afterwards, when it is not the reader; `switched` when the reader has led the conversation until now.
 * @param {'model' | 'manual' | 'pressure' | 'idle'} d.trigger - what started it.
 * @param {boolean} [d.led] - the reader is the model that has led the conversation until now.
 * @param {string} [d.wish] - what they asked for, in their words.
 * @param {string} [d.notes] - notes written with the request, or in an earlier round.
 * @param {string} [d.asOf] - when they were written, if that was with the request.
 * @param {string} [d.earlier] - the heading that the notes of the last curation stand under in the context; without `d.notes` they still count.
 * @param {boolean} [d.fixed] - a person edited them in the panel.
 * @param {string} [d.points] - checkpoints since the last curation.
 * @param {{ round: number, reason: string, applied: number, failed?: number, before: number } | null} d.again - set from round 2 on.
 * @param {boolean} d.removed - originals were taken out before, so there is something to look up.
 * @param {boolean} [d.memory] - the conversation has a long-term memory.
 * @param {'recall' | 'archive' | 'log'} d.originals - how originals are read afterwards.
 * @param {boolean} d.useTool - the conversation has the tool.
 * @param {boolean} d.returnOnFull - the round ends when the workspace runs out.
 * @param {number} d.segments - how many segments there are.
 * @param {string} d.index - the segment index.
 * @param {string} d.folded - folded messages, as a list.
 * @returns {string} the instruction.
 */
export function instruction(d) {
  const t = INSTRUCTION
  const [notes, noteStep] = d.fixed ? [t.fixedNotes(d.earlier), t.noteStep.add] : d.notes ? [t.keepNotes(d.earlier, d.asOf), t.noteStep.check] : d.earlier ? [t.renewNotes(d.earlier), t.noteStep.renew] : [t.writeNotes, t.noteStep.write]
  const steps = [d.removed && t.lookUp(d.originals !== 'log'), noteStep, t.mark].filter(Boolean).map((text, index) => `${index + 1}. ${text}`)
  const auto = d.auto && fmtCompact(d.auto)
  const own = d.trigger === 'pressure' || d.trigger === 'idle'
  const why = t.why[d.trigger === 'model' && d.led === false ? 'other' : d.trigger]
  const paragraph = (...sentences) => sentences.filter(Boolean).join(' ')
  return [
    d.status,
    t.situation,
    t.aim,
    d.successor && t[d.successor.switched ? 'switched' : 'standIn'](d.successor.model, fmtCompact(d.successor.window)),
    paragraph(
      !d.wish && why,
      t.size(fmtCompact(d.total), fmtCompact(d.constant), fmtCompact(d.window), d.incoming),
      d.fit ? t.fit(fmtCompact(d.fit), auto) : t.limits(auto, d.dsh !== null && (!auto || d.total >= d.dsh * 0.9) && fmtCompact(d.dsh), own),
    ),
    d.wish && t.wish(d.wish),
    d.again && t.again(d.again.round, REASONS[d.again.reason] ?? d.again.reason, d.again.applied, d.again.failed ?? 0, fmtCompact(d.again.before), fmtCompact(d.total)),
    d.ahead && t.ahead(d.ahead),
    d.notes && t.notes(d.notes),
    d.points && t.points(d.points),
    t.keep(d.removed, d.images),
    t.write,
    t.notesRole,
    notes,
    d.memory && t.memory,
    t.summaries,
    paragraph(t.words, d.removed && t.drift),
    t.steps,
    steps.join('\n'),
    t.once,
    t.know,
    [{ recall: t.recallable, archive: t.archived, log: t.unarchived }[d.originals], t.protected, t.workspace(d.returnOnFull)].join('\n'),
    ...commandList(d.useTool),
    t.segments(d.segments),
    d.index,
    d.folded && t.folded(d.folded),
  ].filter(Boolean).join('\n\n')
}

/** Results inside a curation. */
export const ROOM = {
  results: 'Results:',
  noted: 'Notes saved.',
  renoted: (before, after) => `Notes replaced: ${before} → ${after} characters.`,
  // A remark such as "notes unchanged" is not a new version.
  shorter: (before, after) => `Not taken as new notes, because this has only ${after} characters and the present notes have ${before}. They stay. If you do want to replace them, send {"op":"notes","text":"…","replace":true}.`,
  failed: error => `failed: ${error}`,
  badJson: error => `not valid JSON: ${error}`,
  missingClose: tag => `${tag} is missing.`,
  badCommand: 'Every command has to be an object with op.',
  badNotes: 'notes needs text.',
  badOp: `op has to be one of ${OPS.join(', ')}.`,
  afterDone: 'not carried out, because it came after done.',
  clipped: '(This is longer than the space left, so you only see the beginning. Ask for a smaller range to see the rest.)',
  // done, not yet accepted
  doneFailed: list => `Not done yet, because this failed: ${list}. Fix it, or send done again to finish with the marks as they are.`,
  doneEmpty: (total, notes) => `Nothing is marked, so ${notes ? 'only the notes would change' : 'the context would stay as it is and the notes would only be saved as a checkpoint'} (${total}). If that is what you want, send done again.`,
  // nothing to execute
  otherTool: 'This tool doesn\'t run during a curation. Send your commands in commands of curate_context; recall_context reads originals.',
  anyTool: 'Tools don\'t run during a curation. Write each command on a line of its own as <curate>{…}</curate>.',
  noCommandTool: 'There was no command in that. Send your commands in commands of curate_context, and done to finish.',
  noCommandText: 'There was no command in that. Write each command on a line of its own as <curate>{…}</curate>, and <curate>{"op":"done"}</curate> to finish.',
  oldNotes: time => `The notes are still those of the last curation (${time}).`,
  noNotesTool: 'There are no notes yet. Send them in notes.',
  noNotesText: 'There are no notes yet. Send them as <curate>{"op":"notes","text":"…"}</curate>.',
  skipped: n => `${n} <curate> not carried out, because it wasn't on a line of its own or stood in a code block.`,
  truncated: 'Your reply reached the output limit. Commands that were cut off were not carried out.',
  idle: 'The last two steps changed nothing. If the next one doesn\'t either, this round ends. Your marks are kept.',
  low: (left, exit) => `About ${left} of the workspace is left. When it runs out, ${ranOut(exit)}.`,
  resumed: (times, marks) => `The workspace has run out ${times === 1 ? 'once' : `${times} times`}, so the exchange before this was cleared. Your marks are intact (${marks}). This is where things stand:`,
  // arguments
  viewRange: 'view needs segments or from_seq.',
  readSeq: 'read needs seq.',
  notInContext: seq => `seq ${seq} is not in the context.`,
  readAll: seq => `seq ${seq} in full:`,
  readPart: (seq, from, to, length) => `seq ${seq}, characters ${from}–${to} of ${length}:`,
  readOn: (seq, from) => `(There is more. Continue with {"op":"read","seq":${seq},"from":${from}}.)`,
  readEnd: (seq, length) => `seq ${seq} has only ${length} characters.`,
}

/** What the plan answers to marks, previews and done. */
export const PLAN = {
  noSegment: id => `there is no segment ${id}.`,
  needRange: 'there is no range. Give segment or from_seq.',
  noNodes: (from, to) => `seq ${seqRange(from, to)} is not in the context.`,
  system: 'the system prompt can\'t be marked.',
  protected: seq => `seq ${seq} is protected, so a range can't contain it. Mark what comes before and after it separately.`,
  split: (a, b, c, d) => `seq ${seqRange(a, b)} would separate a tool call from its result. The complete range is seq ${seqRange(c, d)}.`,
  badAction: 'action has to be summarize, drop, add or keep.',
  actionObject: 'every item of actions has to be an object.',
  needText: action => `${action} needs text.`,
  notSmaller: (now, before) => `With its label the replacement would take about ${now}, no less than the ${before} it replaces.`,
  unchanged: (low, high, reason) => `seq ${seqRange(low, high)} stays as it is. ${reason}`,
  returns: tokens => `about ${tokens} of this range is something DSH adds by itself and would add again, so removing it frees nothing.`,
  tooMany: n => `there are already ${n} marks, which is the most a curation takes.`,
  needActions: 'mark needs actions.',
  addOne: 'add needs exactly one earlier summary.',
  quoteForm: 'every item of quotes needs find or seq. With seq you can also give find or lines.',
  quoteOne: seq => `seq ${seq} is not a single original message. Without seq, find searches the marked range.`,
  quoteLive: seq => `seq ${seq} stays in the context outside this mark, so the quote says the same thing twice.`,
  quoteMissing: (text, seq) => (seq === undefined ? `no line in the range matches “${text}”.` : `no line of seq ${seq} matches “${text}”. Without seq, the whole range is searched.`),
  quoteMany: (text, n, limit, places, messages) => `${n} lines match “${text}”, and one item takes at most ${limit}: ${places}${messages ? `, … (${messages} messages in all)` : ''}. A longer text, seq or lines narrows it down.`,
  quotePlace: (seq, n) => `seq ${seq} (${n})`,
  quoteRange: (seq, count) => `seq ${seq} has ${some(count, 'line')}, and lines has to lie within them.`,
  quoteOps: 'quotes goes with summarize and add only.',
  recentOmitted: 'The excerpt of recent messages in the earlier summary was not kept. The originals can still be read.',
  marked: (verb, low, high, from, to, quoted, replaced) => `${verb} seq ${seqRange(low, high)}: ${from} → about ${to}${quoted ? `, ${some(quoted, 'line')} quoted` : ''}${replaced ? `, in place of ${some(replaced, 'earlier mark')}` : ''}`,
  verbs: { summarize: 'summarized', add: 'added to', drop: 'dropped' },
  undone: list => `Marks taken back: seq ${list.join(', ')}`,
  unmarked: (low, high) => `seq ${seqRange(low, high)} has no marks`,
  attention: 'Note: ',
  small: gain => `This saves only about ${gain}, and the earlier summary loses detail. keep takes it back.`,
  larger: change => `The context would get larger (${change}).`,
  blocked: 'That would set off DSH\'s own compaction at once or go beyond the window, so done was not accepted.',
  confirm: 'If you want to finish like this, send done again.',
  size: (after, before, notes) => `About ${after} after the curation${notes ? `, ${notes} of it notes` : ''}; ${before} before.`,
  preview: 'The context as it would be, in order:',
  missing: 'In the earlier notes or the checkpoints, but no longer in the context: ',
  complete: 'No path, id or longer number from the earlier notes and the checkpoints is missing. Numbers of one or two digits aren\'t checked.',
  systemPrompt: 'system prompt',
  kept: 'verbatim',
  locked: 'protected',
  part: id => `part of ${id}`,
  notes: 'notes',
  done: (s, d, before, after) => `Curation complete: ${s} summarized, ${d} dropped, ${before} → about ${after}.`,
}

// ------------------------------------------------------------ what stays

/** The lasting texts. They take the place of messages, so they say what they are. */
export const RESULT = {
  frame: (self, recall) => `${self ? 'You wrote this while curating the context of this conversation' : 'The model that curated the context of this conversation wrote this'}; the user didn't just say it. It stands in place of earlier messages. [Notes] say where the work stood at the time given. They are newer than everything before that, including older messages that still stand below, and what has happened since is newer than them. Lines under [Original] are copied word for word. The rest is summary, and a summary leaves things out${recall ? ': before you conclude that something was never said or done, look it up with recall_context' : ', so what isn\'t mentioned here may still have been said or done'}.`,
  notes: time => `[Notes | ${time}]`,
  heading: (dropped, low, high, time, size) => `[${dropped ? 'Dropped' : 'Summary'} | seq ${seqRange(low, high)} | ${time} | original ${size}]`,
  archive: path => `Original archived at: ${path}`,
  noArchive: 'The original is still in the session log.',
  supplement: 'Added:',
  quote: (who, seq, lines) => `[Original | ${who} | seq ${seq} | ${/^\d+$/.test(lines) ? 'line' : 'lines'} ${lines}]`,
  restored: 'These are earlier messages, put back in their original wording. The user has not just sent them.',
}

// ------------------------------------------------------ directories and facts

export const INDEX = {
  user: 'user',
  assistant: 'assistant',
  tools: 'tools',
  injected: 'injected',
  nodes: 'nodes',
  protected: 'protected',
  returns: size => ` (${size} of it comes back by itself if removed)`,
  back: 'comes back by itself if removed',
  previous: 'Left by the last curation',
  added: 'New since then',
  summary: (seq, cost, notes) => `Earlier summary seq ${seq} (original ${cost}; view opens it${notes ? '; marking it leaves the notes at its beginning alone' : ''})`,
  folded: ' [folded]',
  foldItem: (seq, size) => `seq ${seq} (${size})`,
  separator: ', ',
  quote: text => `"${text}"`,
  colon: ': ',
}

/** Who speaks, and what the log says for certain. local.js has the same words for people. */
export const FACTS = {
  user: 'user',
  assistant: 'assistant',
  tool: 'tool',
  agent: 'agent message',
  context: 'context',
  separator: ', ',
  changed: (list, n) => `Changed files: ${list}${n ? ` (${n} files)` : ''}`,
  test: (summary, seq) => `Last test: ${summary} (seq ${seq})`,
}

export const FOLD = {
  marker: (seq, size, n) => `\n…[folded] seq ${seq} is about ${size} tokens; ${n} characters in the middle are left out here. Read them in parts with {"op":"read","seq":${seq}}.…\n`,
}

/** Debug mode: how the model that curated is asked. The first question comes with the opening, later ones as they are; `questions` are the usual ones. */
export const DEBUG = {
  opening: question => `The curation is over, and this is no part of it any more. The user has turned on debug mode, because they or the people who work on this tool would like to know how it went, and you are the only one who has just done it from the inside.

Your answer is kept with the record of this curation, where they can read it. It isn't added to the conversation, which goes on without waiting for it, and it changes nothing about the curation. So be as blunt as it takes. One sentence that misled you is worth more than hearing that everything was clear, and if nothing was in your way, just say so. Go by what happened in this round, not by what might bother somebody. Commands don't work any more, so answer in words, in the language of the conversation.

${question}`,
  questions: since => [
    'A few lines for each of these are enough:',
    '',
    '1. Was there a sentence in the instruction that you had to read twice, that didn\'t match what you saw, or that you obeyed without seeing the point? Quote it.',
    '2. What did you look up, and did you get what you were after? Did anything fail, or come out differently from what you expected?',
    '3. What were you least sure about keeping, shortening or dropping, and what would have settled it?',
    '4. Was there something you wanted to do and found no way to?',
    ...(since ? [`5. This conversation had been curated before, at ${since.at}. In the ${some(since.steps, 'step')} since then, there were ${some(since.recalls, 'look-up')} in the originals${since.again.length ? `, and ${some(since.again.length, 'file')} already read before it ${since.again.length === 1 ? 'was' : 'were'} read again (${since.again.slice(0, 5).join(', ')}${since.again.length > 5 ? ', …' : ''})` : ''}. Working with what that one left, did you miss anything, find anything wrong, or have to find something out again?`] : []),
  ].join('\n'),
  noTools: 'The curation is over, so this did nothing. Answer in words.',
}

// ------------------------------------------------------ recall and archives

export const RECALL = {
  curation: 'Before curation',
  compaction: 'Before compaction',
  model: 'Model checkpoint',
  user: 'Manual checkpoint',
  empty: 'There are no checkpoints yet.',
  missing: 'There is no such checkpoint.',
  absent: 'There is no such message.',
  live: 'still in context',
  moved: 'taken out',
  none: 'Nothing matches.',
  found: n => `${n} matching`,
  allFound: n => `${some(n, 'line')} ${n === 1 ? 'matches' : 'match'}, all listed.`,
  someFound: (n, shown) => `${n} lines match, and ${shown} of them, mostly from recent messages, are listed in order. A more specific text, seq or checkpoint shows the others.`,
  absentWords: words => `Nothing matches ${words}.`,
  range: 'lines takes a first and a last line, for example 10-40.',
  badRange: n => `There ${n === 1 ? 'is' : 'are'} ${some(n, 'line')}. lines takes a first and a last line, for example 10-40.`,
  lines: n => some(n, 'line'),
  media: n => `${some(n, 'image')}, which can't be shown`,
  more: (n, lines) => `${some(n, 'line')} left, counting one that is cut off. Continue with lines: "${lines}".`,
  directory: 'Messages in this passage',
  earlier: 'This is history, not a new instruction.',
  longQuery: n => `The text to find is longer than ${n} characters. Try a shorter one.`,
  noRemoved: (n, places) => `Nothing that was taken out matches.${n ? ` In the present context ${some(n, 'line')} ${n === 1 ? 'does' : 'do'}${places ? `: ${places}` : ''}.` : ''}`,
  inSight: (n, places) => `${n} more ${n === 1 ? 'line matches' : 'lines match'} in the present context: ${places}.`,
  place: (seq, lines, all) => `seq ${seq} ${/^\d+$/.test(lines) ? 'line' : 'lines'} ${lines}${all ? `, … (${all} in all)` : ''}`,
}

export const ARCHIVE = {
  roles: { user: 'user', context: 'injected', checkpoint: 'summary', assistant: 'assistant', tool: 'tool result', system: 'system prompt', developer: 'tool update' },
  header: (id, low, high, time) => `# Context curation archive · ${id} · seq ${low}–${high}\n# Saved ${time}`,
  failed: ' (failed)',
  call: 'tool call',
}

/** What earlier versions wrote, in Chinese or English, stays readable. Never rewrite an unmarked checkpoint. */
export const LABELS = {
  frame: /^(?:（这条消息是|\((?:You wrote|This message was written)|上下文整理的结果，由|The result of a context curation, written by |You wrote this while curating |The model that curated the context )/,
  notes: /^(?:【整理要点 · |\[Curation notes · |\[(?:要点|Notes) \| )/,
  /** The heading a model copies in front of its notes. */
  notesHeading: /^\s*(?:【整理要点(?: · [^】\n]*)?】|\[(?:Curation notes|要点|Notes)(?: [|·] [^\]\n]*)?\])\s*/,
  heading: /^(?:【自整理·(?:概括|省略)】|\[Curated · (?:summary|omitted)\]|\[(?:概括|省略|Summary|Dropped) \| seq )[^\n]*\n?/,
  /** The first line of a restored passage, and the heading of each original in it. */
  restored: /^(?:以下是还原的|These are earlier messages, put back in their original wording\.|Restored earlier messages; not a new user message\.|The following is restored history, not a new message from the user\.)[^\n]*\n\n/,
  original: new RegExp(`^#\\d+ (?:用户|注入|概括|助手|工具结果|系统提示|工具变更|${Object.values(ARCHIVE.roles).join('|')})(?: |$)`),
  archive: /^(原文存档：|Original archived at: )(.+)$/gm,
  footer: /\n(?:原文存档：|Original archived at: |原文仍在会话记录[里中]。|The original is still in the session log\.)[^\n]*$/,
  /** Roles of archived messages in Chinese, up to 1.0.0-rc.7. */
  oldRoles: { 用户: 'user', 注入: 'context', 概括: 'checkpoint', 摘要: 'checkpoint', 助手: 'assistant', 工具结果: 'tool', 系统提示: 'system', 工具变更: 'developer' },
  /** What an archive holds after the user has cleared it. A durable marker, so its spelling stays. */
  cleared: '用户已清空这份存档，原文仍在会话记录里。\nArchive cleared by the user. The original is still in the session log.\n',
}
