# Self-curated context

English | [中文](README.zh.md)

![A tall pile of chat records becomes a few cards with free space below; the originals go into a box](docs/banner.webp)

A plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness). When a conversation gets too long, **the model you are talking to tidies its own context**: what matters stays word for word, the rest is summarized or left out. The originals can be brought back at any time, and the model goes on with your work.

> Release candidate for 1.0.0. Needs DSH 0.3 (from 0.3.0-rc.4) or 0.4 (from 0.4.0-rc.1). So far its results have been measured on DeepSeek only; with Claude and GPT, only the mechanics have been tested, against a simulated service.

![What the context holds before and after a curation](docs/how-en.png)

## How it differs from ordinary compaction

| | DSH's own compaction | Self-curation |
| --- | --- | --- |
| What stays, what goes | By age: older messages become one summary. Of the recent ones, 0.3 keeps a short stretch verbatim; 0.4 attaches only excerpts by default | The model decides, based on what your current work needs |
| What was not touched | Apart from that stretch, everything is now a summary | Not a word changes, and it is still clear who said what |
| When details are needed | What the summary left out needs a separate lookup | The model can bring back originals by checkpoint, text or message number |
| When you don't like it | No way back | Undo the whole curation, or restore a single passage |

## Does it work?

**Against DSH's own compaction** (December 27, 2026; DeepSeek V4.1 Flash, DSH 0.3.0-rc.5, an early 1.0.0 build). We ran the same 15 conversations under three conditions, 160 checks in each. DSH compacted each conversation 3.0 to 3.6 times on average, self-curation 1.8 to 2.0 times:

| | Correct | Cost |
| --- | --- | --- |
| Never compacted | 160/160 | ¥2.13 |
| DSH's own compaction | 148/160 | ¥4.41 |
| Self-curation | 160/160 | ¥3.06 |

We also asked whether it is still the same companion. The user and the model first settle on names, code words and habits; five compactions follow. Three models from other vendors judged the answers blind, out of 5: never compacted 4.4, self-curation 4.6, DSH's own compaction 3.8.

**Leaving a topic and coming back** (December 28, 2026; 1.0.0-rc.3). The user and the model finish one task, move on to others, and after several curations return to ask about details of the first. In two conversations with five curations each, all 40 checks passed, 16 of them with look-ups forbidden.

Take these numbers with care:

- The sample is small and covers one model.
- The threshold was lowered to 60K tokens so that a conversation is compacted several times. That puts DSH's own compaction at a disadvantage: the system prompt and the tools take about 10K and do not shrink with it, and it kept more of the recent messages than its setting says, so about 51K were left after each compaction and the threshold was soon reached again. It therefore compacts more often and costs more. We also ran two long conversations per condition with a window of 1M, compacted once at about 700K tokens. Together they came to 24/24 for self-curation and 21/24 for DSH's own compaction, at a similar cost.
- DSH 0.4 changed its compaction. We have not repeated the comparison.

## Install

```sh
dsh plugin --profile web add https://github.com/kirkchinese/dsh-self-curation/releases/download/v1.0.0-rc.4/kirkchinese-dsh-self-curation-1.0.0-rc.4.tgz
```

The first installation needs no restart. Refresh the page, and Curate appears next to the message box. To upgrade later, install the new package, restart DSH, then refresh. After an upgrade, the first request of an existing conversation may reread all of it, particularly on Claude.

DSH's own compaction stays available. It takes over when a curation did not work out and the context gets close to the limit, and `/compact` still works.

## Using it

**You don't have to do anything.** Select Curate next to the message box to see two lines. With a window of 1,000,000 tokens, the model gets one reminder at 390K and can ask to curate when a piece of work is done or the topic changes. If it doesn't ask, curation starts by itself before the next step at 650K. Both lines follow your window.

![One row in the chat, and the panel on the right](docs/panel-en.png)

- **To curate now**, select Curate, then Try it now (Curate now once you have used it). Or type `/curate`, with a request if you like: `/curate keep the API details`.
- **To save progress**, select Save checkpoint, enter a title and optional notes, or type `/curate save API review`. Later, just ask the model to “look at checkpoint #2.” The model can save checkpoints too. Saving alone does not start a curation.
- **When the model asks to curate**, it normally finishes answering first. You can read and edit its notes in the panel, or select Cancel curation, or type `/curate stop`. If you cancel, or the conditions are not met, the notes stay in the checkpoint. Notes you edited are saved as another checkpoint, marked “(edited)”.
- **To see what changed**, open the timeline in the panel. Expand a checkpoint or curation to read notes, changed files, test summaries and original text. Each curation takes one row in the chat.
- **To go back**, Undo curation opens a new conversation with the originals, their roles and everything said since; the old one stays as it is. Later changes that depend on this curation are undone with it. Restore this passage puts one original back into this conversation, as a user message. Both tell you first what will happen and how many tokens it takes.
- **While it curates** you can keep typing; your message waits and is answered afterwards. You can stop at any time and keep what is already done.
- **To curate only some conversations**, use the switch at the top of the panel, or type `/curate on` and `/curate off`. A conversation that is off is left to DSH's own compaction when it fills up, and you can still curate it yourself. Forks start out the way the original was, and then go their own way.

To opt in conversation by conversation instead, set Curate automatically to Only the ones I turn on.

## Questions

**Can it lose something important?**
It can judge wrong, but the originals are still in the session log. With `recall_context` the model can list checkpoints, search text and read original lines, and it can put details back during the next curation. You can also read and restore originals in the panel.

**What does it cost, and how long does it take?**
The model reads the context while curating. It can use the cache when the model and the start of the request are unchanged and the cache is still alive. Because a curation changes earlier messages, the next request rereads what remains. In our tests a curation took 10 to 30 seconds on average, depending on the test; the one that looked up originals took 74.

**Why can't the model ask right after I enable it?**
Adding a tool to an existing conversation can force a full reread, so the plugin waits for a moment when that happens anyway: after a curation or compaction while idle, or when a new turn starts after more than 70 minutes of inactivity. Background jobs and subagents may extend the wait. Automatic curation works in the meantime. With automatic curation and model requests on, new conversations have both tools, `curate_context` and `recall_context`, from the start.

**Does my conversation go anywhere else?**
By default, only to the model the conversation already uses. If you choose another model for curation, it receives the context too. Archives and records are kept on the machine that runs DSH. They are removed once the plugin can verify that the conversation was deleted; otherwise they stay.

**Why does DSH's usage ring hardly move after a curation?**
It is updated by the next request. The sizes in the panel and in the chat row are corrected with the usage your provider reports.

**What if I switch to a model with a smaller window?**
If the context has reached the curation line of the new window, the previous model curates first, because it holds the whole conversation, and then the new one takes over. If you chose a model for curation, that one is used.

**Can I use it with the ChatGPT subscription plugin?**
The [subscription plugin](https://github.com/Aa728848/dsh-chatgpt-subscription) compacts conversations too. In conversations with automatic curation on, compaction requests the model sends to it are handled as curation requests under the same rules. To keep it from compacting first, set its compaction decision mode to Conservative and turn off Compact before cache expires. Conversations with automatic curation off are not affected.

## Settings

Select Change settings at the bottom of the panel, then Self-curation under Components. Changes apply to all conversations as soon as you save.

| Setting | Default | |
| --- | --- | --- |
| Curate automatically | all conversations | Or only the ones you turn on. A conversation's own switch comes first. Off means no conversation is curated, not even by hand; checkpoints and existing recall tools still work. Subagent conversations are not curated automatically unless you turn that on in Advanced |
| When to curate automatically | 65% | Share of the window, capped by usable space and DSH's compaction threshold |
| Let the model request curation | on | Only in conversations with automatic curation on. Subagents do not get this tool |
| When the model can ask | 60% | Share of the automatic threshold. Choose 40%, 50%, 60%, 70%, 80%, or Unlimited. Unlimited still reminds at 60% |
| Curate while idle | off | At most once after a completed turn with no subagents running, 50 minutes after the last request; change the delay in Advanced. The call is wasted if you never return |
| Minimum context size | 80% | Share of the automatic threshold for idle curation, e.g. 520K at a 650K threshold. Background jobs do not block it. A restart does not catch up on missed runs |
| When curation space runs out | Continue curating | Clear the working exchanges and continue, or return to the chat at once. Both keep the changes made so far |
| Archive limit | 1024 MB | For all conversations. When full, the oldest archives no longer in use are removed first; after that no new ones are saved, and curation goes on. The small records needed for restoring are always kept |
| Curation model | the conversation's own | Another model cannot use the conversation's cache |

When the model has asked, the plugin checks again at the end of the turn. Curation starts if the context has reached the request line, has grown by at least 32K tokens since the last curation (configurable), and at least 10% of it can be curated. To interrupt a turn, 20% must be available, at least 16 steps must have passed since the last curation or compaction, and no subagent or background job started in this turn may be running; otherwise the request waits for the end of the turn. Automatic curation also needs at least 10%. None of these limits apply when you curate by hand.

## How it works

1. The task pauses. The model sees its current context and an index of it, and rearranges what the last curation kept together with what has come since, based on what your work needs now. If space is tight, very long messages show only their beginning and end, and the model can read the rest. The system prompt, your latest question and tool results it has not read yet are left alone, except for single huge messages.
2. If it will need something the context no longer spells out, it can look up the original first. Then it writes notes and marks what to summarize and what to omit; summaries can quote exact words. Unmarked messages stay as they are. No other tools run during a curation.
3. A plan with no marks, a failed command in the same reply, or a larger context than before needs a second confirmation. An increase that would trigger DSH's compaction at once, or exceed the window, is refused.
4. If a round ends early, the marks made so far are applied and it goes on, except for an increase that was not confirmed. After two rounds without progress it returns to the chat, with DSH's own compaction as a fallback.
5. The marks are written in one go. Whatever happens in between, a lost connection, an exit or a stop, each passage is either replaced as a whole or untouched.

## Limits

- Recall searches only text from this conversation, not images. In older conversations without the recall tool, the replacement text gives the archive path if a copy was saved.
- When a curation starts right after an answer, a message you send at that moment is answered once it is done. You can stop the curation.
- Incoming messages count toward usage but cannot be curated until the step after they arrive.
- A restored passage comes back as one user message that says who said what. If it has been curated again since, undo the later curation first. Undo the whole curation to get the original roles back.
- A conversation forked from another cannot undo curations from before the fork. Do that in the original one.
- All sizes are estimates, and rougher before the first request. On Claude the size after a curation is estimated too high, so a little more may be cut than necessary.

## Where data is kept

`<DSH home>/data/self-curation/`: copies of originals under `archive/`, one record per curation under `records/`. Clear archives in the panel removes the copies and the curation transcripts of all conversations. The originals and checkpoints in the session logs stay, and so do the records needed for restoring. Recalled text goes into later model requests like any other tool result.

## Development

```sh
sh scripts/link-dsh.sh           # link the DSH installed on this machine
node --test test/*.test.mjs      # DSH's real session store, a scripted model, no network
sh scripts/test-on.sh <DSH dir>  # the same on another DSH version
```

Questions and suggestions are welcome in [Issues](https://github.com/kirkchinese/dsh-self-curation/issues). It helps to name the DSH version and the model and to attach a screenshot of the curation in the panel. Please check screenshots and logs for anything you do not want to make public.

## License

MIT
