# Self-curated context: guide

[Project page](https://github.com/kirkchinese/dsh-self-curation) | [中文](guide.zh.md)

The model you are talking to tidies its own context: what matters stays word for word, the rest is summarized or left out. The originals can be brought back at any time, and the model goes on with your work.

![What the context holds before and after a curation](how-en.png)

## Install and upgrade

It needs DSH 0.3 (from 0.3.0-rc.4) or 0.4 (from 0.4.0-rc.1). The web app works on Linux, macOS and Windows; the desktop app has been tried on Linux only. In Plugins → Add plugin, enter `@kirkchinese/dsh-self-curation`, select Install, then Enable now. Or run:

```sh
dsh plugin --profile web add @kirkchinese/dsh-self-curation
```

It is ready when Curate appears next to the message box. If it doesn't, refresh the page; DSH needs no restart. If the web app says that pnpm is missing, run `npm install -g pnpm` first: it installs plugins with pnpm.

**To upgrade**: when there is a new version, the plugin page shows a button that updates it, without a restart. Or run the command above with `@latest` after the package name, then restart DSH and refresh the page. Settings and curation records stay. After an upgrade, the first request of an existing conversation may reread all of it, particularly on Claude.

DSH doesn't install a version that is less than 24 hours old by default; you get the one before it, if there is one. To have it right away, name the version, for example `@kirkchinese/dsh-self-curation@1.0.0`. The update button has no such limit.

**Installed from GitHub** (you entered `github:` or `https://github.com/…`), there is no update button. Uninstall it on the plugin page (in the ⋯ menu on DSH 0.4), install it by the package name above, then restart DSH and refresh the page. Adding the address again without uninstalling reports an error, and installing another plugin later may bring the old version back.

DSH's own compaction stays available. It takes over when a curation did not work out and the context gets close to the limit, and `/compact` still works.

## Everyday use

**You don't have to do anything.** Select Curate next to the message box to see two lines. With Claude and its window of 1,000,000 tokens, a line with the current usage is added to the conversation at about 500K, and from then on the model can ask to curate when a piece of work is done or the topic changes. If it doesn't ask, curation starts by itself before the next step at about 840K. Both lines depend on your model and its window, and come a little earlier on DSH 0.3.

![One row in the chat, and the panel on the right](panel-en.png)

- **To curate now**, select Curate, then Try it now (Curate now once you have used it). Or type `/curate`, with a request if you like: `/curate keep the API details`.
- **To save progress**, select Save checkpoint, enter a title and optional notes, or type `/curate save API review`. Later, just ask the model to “look at checkpoint #2.” The model can save checkpoints too. Saving alone does not start a curation.
- **When the model asks to curate**, it normally finishes answering first. You can read and edit its notes in the panel, or select Cancel curation, or type `/curate stop`. If you cancel, or the conditions are not met, the notes stay in the checkpoint. Notes you edited are saved as another checkpoint, marked “(edited)”.
- **To see what changed**, open the timeline in the panel. Expand a checkpoint or curation to read notes, changed files, test summaries, original text, and how much space the curation itself took. Each curation takes one row in the chat.
- **Restore this passage** shows the estimated token cost before putting the original back into this conversation as a single user message.
- **While it curates** you can keep typing; your message waits and is answered afterwards. You can stop at any time and keep what is already done.
- **To curate only some conversations**, use the switch at the top of the panel, or type `/curate on` and `/curate off`. A conversation that is off is left to DSH's own compaction when it fills up, and you can still curate it yourself. Forks start out the way the original was, and then go their own way.
- **Conversations outside the main area**, such as the topics of [Citer](https://github.com/kirkchinese/CiteCiter), have their own Curate button next to their message box. It opens a small window with the switch, the usage and the records of that topic, separate from the main conversation.

To opt in conversation by conversation instead, set Curate automatically to Only the ones I turn on.

## Questions

**Can it lose something important?**
It can judge wrong, but the originals are still in the session log. With `recall_context` the model can list checkpoints, search text and read original lines, and it can put details back during the next curation. You can also read and restore originals in the panel.

**What does it cost, and how long does it take?**
The model reads the context while curating. It can use the cache when the model and the start of the request are unchanged and the cache is still alive. Because a curation changes earlier messages, the next request rereads what remains. In our tests a curation took 10 to 30 seconds on average, depending on the test; the one that looked up originals took 74. Real conversations take longer: the author's own 20 curations, at 440K to 840K tokens each, took between 45 seconds and five and a half minutes, with a median just under two minutes (Claude Opus 5.6 and GPT-6.3).

**Does it save tokens to curate later?**
By our estimate it takes more. Every step rereads the whole context, so the larger it is, the more each step reads. We worked it out from 13 of the author's long conversations (33,000 steps), assuming that a curation writes 10K tokens and leaves 80K: when it starts at about 840K instead of 650K, there are a quarter fewer curations, but a quarter more tokens are read. With cached input at a tenth of the input price, cache writes at 1.25 times and output at five times, that comes to about 20% more in all. What you get for it is that details stay longer, the work is interrupted less often, and the model has more chances to pick the moment itself. To spend less with a large window, set “Most space to keep for curation” to Unlimited, and lower the percentage above it if that isn't enough.

**Why can't the model ask right after I enable it?**
Adding a tool to an existing conversation can force a full reread, so the plugin waits for a moment when that happens anyway: after a curation or compaction while idle, or when a new turn starts after more than 70 minutes of inactivity. Background jobs and subagents may extend the wait. Automatic curation works in the meantime. With automatic curation and model requests on, new conversations have both tools, `curate_context` and `recall_context`, from the start.

**Does my conversation go anywhere else?**
By default, only to the model the conversation already uses. If you choose another model for curation, it receives the context too. Archives and records are kept on the machine that runs DSH. They are removed once the plugin can verify that the conversation was deleted; otherwise they stay.

**Why does the panel show another usage than DSH?**
Usually because the conversation was just compacted or curated and no message has been sent since. Until then DSH takes what was removed off the usage before it. It counts four characters as one token, which is far too little for Chinese and for Claude, so it takes off too little and what remains looks too large. The panel estimates from the usage your provider has reported and says that it is an estimate. After the next message both show the real usage.

In 184 compactions of the author's own conversations, the median of what DSH showed was 30% (DeepSeek) to 231% (Claude Opus 5.6) too high. The median error of the panel was 2.4%.

**What if I switch to a model with a smaller window?**
If the context has reached the curation line of the new window, the previous model curates first, because it holds the whole conversation, and then the new one takes over. If you chose a model for curation, that one is used.

**Can I use it with the ChatGPT subscription plugin?**
The [subscription plugin](https://github.com/Aa728848/dsh-chatgpt-subscription) compacts conversations too. In conversations with automatic curation on, compaction requests the model sends to it are handled as curation requests under the same rules. To keep it from compacting first, set its compaction decision mode to Conservative and turn off Compact before cache expires. Conversations with automatic curation off are not affected.

## Settings

Select Change settings at the bottom of the panel, then Self-curation under Components. Changes apply to all conversations as soon as you save.

| Setting | Default | |
| --- | --- | --- |
| Curate automatically | all conversations | Or only the ones you turn on. A conversation's own switch comes first. Off means no conversation is curated, not even by hand; checkpoints and existing recall tools still work. Subagent conversations are not curated automatically unless you turn that on in Advanced |
| When to curate automatically | 65% | Share of the window, capped by usable space and DSH's compaction threshold. In windows above about 280K the next setting decides |
| Most space to keep for curation | 100K | What looking up originals and writing summaries may take. Most real curations used less than 40K, instruction included, and the two that looked up the most originals took 63K and 100K, so a large window need not keep as much as the percentage says: with 1M, curation starts at 760K to 900K, depending on how much the model may answer at once and never above DSH's own threshold, which on DSH 0.3 is lower, about 730K to 800K. Choose from 80K to 200K, or Unlimited to go by the percentage alone; curation then starts earlier, and every step reads less |
| Let the model request curation | on | Only in conversations with automatic curation on. Subagents do not get this tool |
| When the model can ask | 60% | Share of the automatic threshold. Choose 40%, 50%, 60%, 70%, 80%, or Unlimited. With Unlimited, usage is reported from 60% on |
| Curate while idle | off | At most once after a completed turn with no subagents running, 50 minutes after the last request; change the delay in Advanced. The call is wasted if you never return |
| Minimum context size | 80% | Share of the automatic threshold for idle curation, e.g. about 670K at an 840K threshold. Background jobs do not block it. A restart does not catch up on missed runs |
| When curation space runs out | Continue curating | Clear the working exchanges and continue, or return to the chat at once. Both keep the changes made so far |
| Archive limit | 1024 MB | For all conversations. When full, the oldest archives no longer in use are removed first; after that no new ones are saved, and curation goes on. The small records needed for restoring are always kept |
| Curation model | the conversation's own | Another model cannot use the conversation's cache |

When the model has asked, the plugin checks again at the end of the turn. Curation starts if the context has reached the request line, has grown by at least 32K tokens since the last curation (configurable), and at least 10% of it can be curated. To interrupt a turn, 20% must be available, at least 16 steps must have passed since the last curation or compaction, and no subagent or background job started in this turn may be running; otherwise the request waits for the end of the turn. Automatic curation also needs at least 10%. None of these limits apply when you curate by hand.

## Debug mode

If you want to know what the model thinks of a curation, ask it. Turn on “Debug mode” under Advanced in the settings, and the plugin keeps what the model had in front of it during the latest five curations. **Nothing is sent unless somebody asks.** Open the curation and write a question of your own, or select Ask the usual questions: what was hard to follow, what it looked up and whether it found it, what it was least sure about, what it wanted to do and couldn't, and, if the conversation had been curated before, whether that curation had left enough. The conversation isn't affected.

- It answers with everything it had in front of it during the curation, so each question rereads all of that. It costs much less right afterwards, while the cache is alive.
- The five are of all conversations together, and can be asked until DSH restarts or debug mode is turned off. What was asked and answered stays in the records.
- Check what it says against the record. In our tests, one model described a failure that had never happened.
- Another AI can ask as well, and gets the answer from one command:

```sh
cd "$HOME/.dsh/profiles/web/node_modules/@kirkchinese/dsh-self-curation"    # with a DSH_HOME of your own, that directory instead of $HOME/.dsh
node scripts/debug.mjs list                    # recent curations; those marked open can be asked
node scripts/debug.mjs show latest             # what it thought, sent and got in each step, in short, and what that cost
node scripts/debug.mjs show latest --step 3    # step 3 in full
node scripts/debug.mjs ask latest              # the usual questions about the latest one; returns once there is an answer
node scripts/debug.mjs ask latest "question"   # your own question
```

`list` and `show` only read the records. They send nothing and work without debug mode.

## How it works

1. The task pauses. The model sees its current context, an index of it and the message about to be added, and rearranges what the last curation kept together with what has come since, based on what your work needs now. If space is tight, very long messages show only their beginning and end, and the model can read the rest. The system prompt, your latest question, its last answer and tool results it has not read yet are left alone, except for single huge messages.
2. If it will need something the context no longer spells out, it can look up the original first. Then it writes notes and marks what to summarize and what to omit; summaries can quote exact words. A conversation has one set of notes: they stay until the model writes them again, and then the new ones replace them. Unmarked messages stay as they are. No other tools run during a curation. With a long-term memory plugin, the notes end with what belongs there and has not been written yet, for the model to write after the curation, by the rules of that plugin.
3. A plan with no marks, a failed command in the same reply, or a larger context than before needs a second confirmation. An increase that would trigger DSH's compaction at once, or exceed the window, is refused.
4. If a round ends early, the marks made so far are applied and it goes on, except for an increase that was not confirmed. After two rounds without progress it returns to the chat, with DSH's own compaction as a fallback.
5. The marks are written in one go. Whatever happens in between, a lost connection, an exit or a stop, each passage is either replaced as a whole or untouched.

### What the plugin puts in a conversation

| Text | When | Until |
| --- | --- | --- |
| The descriptions of two tools | when the conversation gets the tools | always |
| One line with the usage | when requests become possible, then after every further 10% of the window | the next curation |
| Results of the tools, and originals they looked up | after the model calls them | the next curation |
| The curation instruction and the results of its commands | during a curation | the curation ends |
| Notes | when a curation is done | the model writes them again |
| Summaries and quotes in place of originals | when a curation is done | they are curated again |

The line holds numbers only, no instructions:

```text
[CONTEXT | used=512k/1M (51%) | request_from=504k | auto_at=840k]
```

These are the usage and the window, the size from which the model can ask, and the size at which curation starts by itself. Every text for the model is in [src/prompts.js](https://github.com/kirkchinese/dsh-self-curation/blob/main/src/prompts.js), in English; the model writes notes and summaries in the language of the conversation.

## Evaluation

All runs used DeepSeek V4.1 Flash (high). The samples are small and cover one model, so read them as a trend.

**Against DSH's own compaction** (December 27, 2026; DSH 0.3.0-rc.5, an early 1.0.0 build). The same conversations were run three times: never compacted, with DSH's own compaction, and with self-curation. The threshold was lowered to 60K tokens so that a conversation is compacted several times.

| Long tasks | Coding | Documents | Decisions | Total | Cost | Avg. compactions per task | Avg. time each |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Never compacted | 80/80 | 40/40 | 40/40 | **160/160** | ¥2.13 | — | — |
| DSH's own compaction | 70/80 | 40/40 | 38/40 | **148/160** | ¥4.41 | 3.0–3.6 | 5–7 s |
| Self-curation | 80/80 | 40/40 | 40/40 | **160/160** | ¥3.06 | 1.8–2.0 | 11–19 s |

Five tasks of each kind, about 20 turns each. The checks cover hidden tests, facts mentioned once early on, and decisions that changed and why. All 12 checks that DSH's own compaction missed were about details mentioned only once, early in the conversation.

| Continuity | After 1 compaction | After 5 compactions | Blind rating (after 5, out of 5) |
| --- | --- | --- | --- |
| Never compacted | 93.1% | 90.6% | 4.4 |
| DSH's own compaction | 83.1% | 73.9% | 3.8 |
| Self-curation | 92.4% | 90.3% | 4.6 |

In five long chats, the user and the model first establish names, code words, promises and opinions, then turn to other work. After several compactions we asked the same questions. A program checked the percentages; models from GPT, Claude and Kimi gave the ratings without knowing which group they saw.

**With a 1M-token window** (compacted once, at about 700K tokens) we ran only two conversations per group: self-curation 24/24 for ¥1.33 and ¥1.49, 23–32 seconds each; DSH's own compaction 21/24 for ¥1.47 and ¥1.91, 8–14 seconds each.

**Leaving a topic and coming back** (December 28, 2026; 1.0.0-rc.3). The user and the model finish one task, move on to others, and after several curations return to ask about details of the first. In two conversations with five curations each, all 40 checks passed, 16 of them with look-ups forbidden. A curation took 26 seconds on average; the one that looked up originals took 74.

**Ten curations in a row** (December 29, 2026; 1.0.0-rc.5; a simulated conversation). Every day adds four things to remember (a rule, a decision, a personal remark, a finished matter) and two long attachments, and ends with a curation. DeepSeek Flash, GPT-6.3 and Claude Opus 5.6 did it once each, and all 40 things were still there after ten curations. The same models, without having seen the conversation, then answered 15 questions from what was left. All answers were right; only a detail from a removed attachment had to be looked up. The curation engine was the real one, but the conversation was made up and did not run in DSH.

Take these numbers with care:

- The lower threshold puts DSH's own compaction at a disadvantage. The system prompt and the tools take about 10K and do not shrink with it, and it kept more of the recent messages than its setting says, so about 51K were left after each compaction and the threshold was soon reached again. It therefore compacts more often and costs more.
- The first run of the long tasks with self-curation gave 158/160 and was discarded, because the test environment had wrongly blocked it from searching its archive. With that fixed and one sentence added to the replacement text, the rerun gave 160/160, and so did another run later that day, after changes to how costs are estimated and when a curation starts. Both are older than rc.1. The instructions for a curation have been rewritten since, and we have not repeated these tasks on 1.0.0.
- A program grades the answers by rules, and at first the rules failed some answers that said the right thing in other words. With the rules corrected, all answers were graded again, the same way for every group: DSH's own compaction went from 144 to 148, the discarded first run of self-curation from 152 to 158, and that later run from 159 to 160. The numbers here are the corrected ones.
- DSH 0.4 changed its compaction. We have not repeated the comparison.
- Claude and GPT have not been compared with anything. Real use so far is 20 curations in eight long conversations of the author (up to December 30, 2026; 15 with Claude Opus 5.6, five with GPT-6.3): each finished in one go, and the work went on.
- Self-curation rated 0.2 higher than never compacting. That is within the noise: the raters could not tell them apart.

## Limits

- The model writes the summaries and notes, and it can get a code or a number wrong: while we were recording a demo, one curation by DeepSeek Flash wrote down two wrong batch numbers. When a number matters, have it look up the original before using it.
- Recall searches only text from this conversation, not images. In older conversations without the recall tool, the replacement text gives the archive path if a copy was saved.
- When a curation starts right after an answer, a message you send at that moment is answered once it is done. You can stop the curation.
- Incoming messages count toward usage but cannot be curated until the step after they arrive.
- The restored message says who said what. If a passage has been curated again, you cannot restore it from the earlier record.
- To pick up where you left off before a curation, use DSH to fork from an earlier message.
- The sizes before and after a curation are estimates until the next request. They are rougher for a model that has not answered before.

## Where data is kept

`<DSH home>/data/self-curation/`: copies of originals under `archive/`, one record per curation under `records/`. Clear archives in the panel removes the copies and the curation transcripts of all conversations. The originals and checkpoints in the session logs stay, and so do the records needed for restoring. Recalled text goes into later model requests like any other tool result.

## Development

```sh
node scripts/link-dsh.mjs           # link the DSH installed on this machine
node --test test/*.test.mjs         # DSH's real session store, a scripted model, no network
node test/real-dsh.mjs              # install into a temporary DSH and curate once with a scripted model
node scripts/test-on.mjs <DSH dir>  # the second one on another DSH version
```
