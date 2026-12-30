# Changelog

## 1.0.0 (2027-01-01)

The first public version. A curation works as in 1.0.0-rc.12.

- It is on npm: add `@kirkchinese/dsh-self-curation` on the plugin page. New versions show up there with a button that updates in place, without a restart, and the settings stay.
- Tried in the DSH desktop app, 0.4.0-rc.2 for Linux: installing by name, curating, comparing, restoring, and starting the app again.
- The panel recognizes 14 more plugins that compact conversations by themselves, among them Billion Context, Magic Context and Live Compact X, and says so when one of them is on.
- The guide says more about the evaluation: the first run with self-curation gave 158/160 and was discarded, and the example in the readme went wrong in two of five conversations with DSH's own compaction. It also said that no curation had used more than 42K of its space; the largest has now used 100K.
- The picture that explains a curation still promised that you could undo all of it. That went away in 1.0.0-rc.9; you restore passages one by one.

## 1.0.0-rc.12 (2026-12-30)

- In a new conversation, the panel shows the size of the context about a second after the first message is sent. It used to say “after your next message” until the answer was complete, or for up to 15 seconds.

## 1.0.0-rc.11 (2026-12-30)

- Windows and macOS are tested now, with every change, on the latest DSH: the unit tests, and a curation in a real DSH that the package was installed into. macOS needed nothing. On Windows, four things did:
  - When another program, such as a virus scanner, had a file of the plugin open at that moment, a record, a setting or an original wasn't saved. It is tried again now, for about a second.
  - PowerShell commands count like Bash ones, so the list of what is in the context shows what they were for and how the last test went.
  - A preview also names paths with backslashes that would no longer be in the context, and doesn't miss them where a tool call holds them.
  - A passage of several lines is found and can be quoted when a program ended them the way Windows does.
- The model's last answer is protected now, like your latest message, because your reply may be just “yes, the second one”. The instruction already said to keep it, but the list didn't say where it was: it could share a segment with long tool results, and marking that segment would have cut it.
- During a curation, `view` shows up to three times as much at once, depending on the space left, as `read` already did. In a real curation of 841K tokens, two of the six steps went into fetching the rest of a list, and every step reads the whole context again.
- Restoring a passage while the conversation is running: the dialog waits for it to finish, so you don't have to close it and come back. Turning the plugin off or upgrading it waits for a restore that is still being saved.
- The development scripts are written for Node, so they run on Windows too. `node test/real-dsh.mjs` installs the package into a temporary DSH and curates once.
- During a curation, `find` points at the lines of a message that is still in the context. It lists 20 of them, and now says so when there are more, with their number.

## 1.0.0-rc.10 (2026-12-30)

- Debug mode asks nothing by itself any more. It keeps what the model had in front of it during the latest five curations, and a request is only sent when somebody asks, in the panel or with `scripts/debug.mjs ask`. Without a question of your own, that puts the usual ones.
- The instruction for a curation settles what five models were unsure about when we asked them after a test: where the earlier notes stand, whether to add to an old summary or to write it anew, how much to say about a mistake in something that is over, and that the next message needn't go into the notes. It also says that `view` takes a range of messages.

## 1.0.0-rc.9 (2026-12-30)

- The instruction for a curation now says that it goes both ways. Work you have come back to, after an earlier curation shortened or dropped it, gets its details back from the log, and the model is told to open the old summary before it writes anything, because a summary can't tell what it left out. GPT, Claude Opus and DeepSeek Flash did this before; in a test with eight wishes that the old summary didn't mention, Kimi now found all of them in 3 of 3 runs instead of 1 of 3, and Claude Haiku in 3 of 4 instead of 1 of 6.
- A conversation with a panel of its own, such as a Citer topic, now has its own curation page. Its Curate button used to open the page of the main conversation, so there was no way to see its usage or to turn curation on or off. The page opens in a small window beside it.
- Debug mode, under Advanced and off by default. After each curation the model that did it is asked, in the background, how it went, and you can go on asking it in the panel. This works for the latest five curations, until DSH restarts or debug mode is turned off. `scripts/debug.mjs` lists curations, shows them step by step and asks from the command line, so that another AI can do it too.
- The guide and the settings page say what it costs to curate later. Every step rereads the whole context, so by our estimate a larger one takes more tokens, not fewer: worked out from 13 of the author's long conversations, starting at about 840K instead of 650K means a quarter fewer curations and a quarter more tokens read.
- Removed Undo curation. The originals are still in the session log: the model can retrieve them with `recall_context`, and you can restore a passage in place. To start again from an earlier message, use DSH’s fork instead.

## 1.0.0-rc.8 (2026-12-29)

- What the model reads has been written anew. The instruction for a curation used to be a list of rules. Now it explains: why the conversation has stopped, what will be left afterwards, how to judge what to keep and why, what to write down, and only then the commands, with one complete example. Five models from five makers compared both versions without knowing which was new, and all five preferred this one. In trials on real conversations, the notes GPT-6.3 writes grew from about 300 characters to 770–980 and held what the next step needed.
- Everything for the model is in English now, whatever language you talk in. It still writes notes and summaries in the language of the conversation, and what you read in the chat and the panel is Chinese or English as before. The setting “Instruction language” is gone. What earlier versions wrote into a conversation, in either language, can still be read, restored and undone.
- By default, at most 100K tokens are kept free for a curation. Until now it was 35% of the window, which in large windows is ten times what a curation takes. With a window of 1M, curation now starts by itself at 760K to 900K instead of about 650K (730K to 800K on DSH 0.3). Windows below about 280K are not affected. The setting offers 80K to 200K, or Unlimited for the old behaviour.
- Notes that come with a request take the place of the earlier ones. The model is now told so when it writes them, and again when the curation starts, together with where the earlier ones are, so that agreements that still hold are carried over. A preview names the paths, ids and longer numbers from the earlier notes that would no longer be in the context.
- Notes now say what they are newer than. Before, a correction in the notes could lose against an older message that was kept below them. They also carry the time they were written: notes that came with a request used to get the time of the curation, although the work had gone on in between.
- Pictures can't be read back from the log. When there are any among what may be cut, the model is asked to write down what it needs from them first, and a message that is read back says how many pictures it had.
- A curation is told what is really the case: no automatic line in conversations that are only curated by hand, a size to get below when the context doesn't fit into the window it goes on in, and the right model when the curation model is the one just switched to.
- The middle of a very long earlier summary can be read during a curation. Replies in the chat follow the language of the message they come with.

## 1.0.0-rc.7 (2026-12-29)

- Quotes need no message number any more. `quotes` with `find` alone copies the matching lines of the marked range, including the originals behind an earlier summary: at most 20, a line shared by several messages only in the earliest one, and calls and injected messages only for what stands nowhere else. A curation that needs exact wording can now be done in one reply. A number alone quotes the whole message.
- The instructions say more precisely what stays unmarked: what the step in progress needs, and the answer at the end of the conversation. Errors and contradictions the model notices while curating go into the notes.
- The option “keep the dialogue” is gone. No model used it in 371 curations, and in the long conversations measured, spoken text makes up less than 2%. Curations that used it can still be read and undone.
- The guide explains how to upgrade from the web page: uninstall first, then add again. Settings and records stay.

## 1.0.0-rc.6 (2026-12-29)

- A new setting, “Most space to keep for curation”. In a very large window the percentage keeps far more than a curation takes; with a limit in tokens, curation starts later. Unlimited by default. The settings page shows how much the latest curations used at most; that number, and the one in the details of a curation, now include the instruction.
- With a long-term memory plugin, the notes list what belongs in long-term memory and has not been written there yet, for the model to write after the curation, by the rules of that plugin. Nothing changes without such a plugin, and subagents are left out.
- When little space is kept for curation on purpose, long messages are no longer shortened right away, only once less than a third of it is left.

## 1.0.0-rc.5 (2026-12-29)

- More accurate sizes. An answer counts as the output tokens its request reported, including reasoning the log does not hold. The system prompt and the tools have a price of their own. Right after a compaction, prices come from the requests before it. Replayed on 1,507 real conversations, the median error of the first size after a compaction fell from 7.9% to 2.4%, and from 32% to 2.7% when the plugin had just been installed.
- After a compaction, a curation or a change of model, the panel marks the size as an estimate until the next message and explains why DSH shows a different one.
- The reminder for the model is now one line of data, `[CONTEXT | used | request_from | auto_at]`, without instructions. When to ask for a curation is part of the tool description. The line appears when requests become possible, and again after every further 10% of the window.
- One set of notes per conversation. They stay from curation to curation until the model writes them again, and then the new ones take their place. Notes of earlier versions that stand side by side become one at the next curation. A remark such as “unchanged” no longer replaces them, whether it comes with a request or during the curation. Notes can be renewed alone, and undoing the curation brings the old ones back. A restored passage keeps the notes it carried, and undoing an earlier curation keeps the latest ones.
- A curation shows the message the conversation goes on with, so that what it needs can be kept or looked up. Protected messages are listed where they stand.
- Searching originals lists whole lines with their numbers, says how many match and whether these are all, and names the words that match nothing. What is not found as written is looked for without regard to punctuation and spaces, then as separate words on one line. Results of earlier look-ups are left out. During a curation, one look-up can return up to three times as much, and matches in plain sight are only pointed at.
- An earlier summary can be corrected with a longer one, up to the length of its originals. A mark that would save nothing leaves its range as it is, and the curation can still finish in the same reply.
- Made for many curations in a row. Short passages stay as they are at first. Once many have piled up, finished ones are merged, with names, identifiers, numbers and decisions written out one by one, and agreements that still hold go into the notes.
- The details of a curation show how much space it took and how much it had.
- Every text for the model has been rewritten: neutral, each rule stated once, the same in Chinese and English, all in `src/prompts.js`. The guide lists what the plugin puts in a conversation.
- `when` of `curate_context` takes `turn_end`, `next_step` or `none`. Until now these were `turn_end`, `now` and `later`.

## 1.0.0-rc.4 (2026-12-28)

The first public version.

- Notes you edited in the panel are kept as a checkpoint of their own, marked “(edited)”, when a queued curation is cancelled or its conditions are not met. Until now only the model's version stayed.
- A new README with a real example, results and illustrations, in Chinese and English. The full guide, with the settings, the limits and how the results were measured, is in `docs/guide.zh.md` and `docs/guide.en.md`, and on the plugin's page in DSH.
- The setting that turns curation off for all conversations now says that this includes curating by hand.

## 1.0.0-rc.3 (2026-12-28)

- Save progress without curating, from the panel, `/curate save title`, or `curate_context` with `when: "later"`. Checkpoints and curations share one timeline. Open an entry to see notes, file changes, reported test counts and original text.
- `recall_context` reads the conversation log directly. List checkpoints, search removed text by literal or alternatives, and read numbered lines, including the original behind a pruned tool result. Clearing archive copies leaves checkpoints and recall intact.
- Each curation considers the previous context and what has arrived since together. Protect the latest user question and unread tool batch, with an additional protected tail of zero by default. Summaries can quote originals, recover earlier details or keep just the dialogue and brief tool facts.
- The instructions now put lookup first when there is earlier material, followed by notes, then marking and finishing. Existing notes need not be repeated. To quote exact lines, give `quotes` a message number and either line numbers or a piece of text to find. Text matches can span lines; gaps are indicated and more than 20 matching lines require a narrower search.
- Keep a single copy of the latest notes across rounds, escaping reserved tags. Rewriting notes alone no longer extends the round. Review missing details, tiny savings, failed commands and empty plans before finishing. The room accepts native curation and recall calls as well as text commands; no unrelated tool is executed.
- Confirm a larger context before committing it. Block an increase if the result would immediately trigger DSH compaction or run out of context space. Reductions remain allowed even above the threshold.
- Save notes even when the model’s request is deferred or cancelled. Check eligibility again at turn end. Optional idle curation defaults to off; when enabled it waits 50 minutes and requires 80% of the automatic threshold.
- Existing records, settings and undo remain usable. Restart DSH and refresh after upgrading. Changed tool declarations can cause a one-time cache reread.

## 1.0.0-rc.2 (2026-12-28)

- The model can request curation after it finishes answering or before its next step. The panel shows both starting lines; review, edit or cancel a pending request and see the initiator and notes in the record.
- The request tool is local to the conversation. To avoid a full reread, existing conversations wait for an idle replacement or cache expiry. No tool or reminder is added to subagents.
- In conversations with automatic curation on, subscription `checkpoint` requests use the same rules. Page reads, releases and cancellations still reach the subscription plugin.
- The model may write notes alongside its first commands. Notes survive scratch resets and later rounds. A person's instructions take priority.
- The model can finish at any size. If curation space runs out, keep the marks and either continue with fresh scratch space or return to chat.
- Settings, records and undo from rc.1 remain usable. Restart DSH and refresh the page after upgrading.

## 1.0.0-rc.1 (2026-12-28)

**New**

- Every conversation has its own switch, at the top of the panel or with `/curate on` and `/curate off`. A setting says what goes for the others: all conversations, only the ones you turn on, or none. Forks and undone copies start out like the original, and subagents follow the conversation that started them.
- Undo a whole curation in a new conversation with the original roles, or restore a single passage in place. Both show the cost first.
- A new panel: how much is used, when the next curation comes, and what the last one changed, passage by passage, next to the originals.
- `/curate` takes a request in your own words, for example `/curate keep the API details`. `/curate stop` ends a running curation and keeps what is done.
- You can keep typing while the context is curated.
- One curation is one row in the chat, automatic or asked for. An idle conversation is curated outside any turn, so no empty turn is left behind.
- Switching to a model with a smaller window: the previous model curates first.
- Archives are deleted with their conversation, have a size limit, and can be cleared. A lost archive is rebuilt from the conversation log.
- The panel says so when another plugin may compact first, and where to change that.

**Better**

- Sizes follow what the provider reports. DSH's estimate is far too low for Chinese text and for Claude, which made the model cut much more than it had to.
- Context that DSH puts back by itself, such as the list of skills, no longer counts as saved.
- The model's marks are applied in one go: whatever happens in between, every passage is either replaced as a whole or untouched.
- A curation with next to nothing to cut does not start by itself, and one that makes no progress ends after at most six calls instead of 32.
- After a curation that did not finish, the wait before the next one survives a restart.
- Requests name their own purpose, so subscription plugins neither compact the context first nor hand the request to another model.
- A `<curate>` that is only mentioned or shown as an example does not run.

**Changed**

- Works on DSH 0.3 (from 0.3.0-rc.4) and 0.4 (from 0.4.0-rc.1).
- The plugin no longer builds on DSH's compaction backend; it writes the same log entries itself.
- Subagent conversations are no longer curated automatically by default.

## 0.4.1 (2026-12-20)

- Curate now: an idle conversation starts at once.
- The replacement text says that the archived original is authoritative for details.

## 0.4.0 (2026-12-20)

- The model curates with text commands, so the request keeps the conversation's exact prefix and prompt cache.
- One host-level plugin instead of an agent preset; side panel, settings page and `/curate`.
