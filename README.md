# Self-curated context

English | [中文](README.zh.md)

A plugin for DeepSeek Harness (DSH). **The model you are talking to chooses when to curate its context.** What matters stays word for word; the rest is summarized or left out. Then the model continues your work.

![One row in the chat, and the panel on the right](docs/panel-en.png)

## How it differs from ordinary compaction

| | DSH's own compaction | Self-curation |
| --- | --- | --- |
| What stays, what goes | By age: old messages become one summary, only the last stretch is kept | The model reads the whole conversation and decides by what your current work needs |
| What was not touched | Apart from the last stretch, everything is now a summary | Not a word changes, and it is still clear who said what |
| When details are needed | Missing details need a separate lookup | The model can look up the originals by checkpoint, text or message number |
| When you don't like it | No way back | Undo the whole curation, or restore a single passage |

## Does it work

These results are from an earlier version, before model requests and direct recall. We ran the same conversations three ways (DeepSeek V4.1 Flash, 15 conversations, 160 checks, compacted 2 to 4 times each):

| | Correct | Cost |
| --- | --- | --- |
| Never compacted | 160/160 | ¥2.13 |
| DSH's own compaction | 148/160 | ¥4.41 |
| Self-curation | 160/160 | ¥3.06 |

We also asked whether it is still the same companion. A conversation first settles on names, code words and habits, then goes through five compactions. Three models from other vendors judged the answers blind, out of 5: never compacted 4.4, self-curation 4.6, DSH's own compaction 3.8.

The sample is small and covers one model. The threshold was lowered to 60K tokens so that a conversation is compacted several times, which puts DSH's own compaction at a disadvantage: the system prompt and the tools take about 10K and do not shrink with it, and the recent part it keeps is larger than the setting says, because it counts tokens in its own way. So it compacts more often and costs more, and part of the difference in cost comes from that.

With default settings, where compaction comes at about 700K tokens, two conversations each gave 24/24 for self-curation (¥1.33 and ¥1.49) and 21/24 for DSH's own compaction (¥1.47 and ¥1.91).

## Install

Needs DSH 0.3 (from 0.3.0-rc.4) or 0.4 (from 0.4.0-rc.1).

```sh
dsh plugin --profile web add ./kirkchinese-dsh-self-curation-1.0.0-rc.3.tgz
```

Run this from the directory containing the package. Refresh the page after first installation. To upgrade, install the new package, restart DSH, then refresh. Existing switches and records still work. The tool declarations changed, so the first request after upgrading may reread the entire conversation, particularly on Claude.

DSH's own compaction stays where it is. It takes over when a curation did not work out and the context gets close to the limit, and `/compact` still works.

## Using it

**You don't have to do anything.** Select Curate next to the message box to see two lines. With a 1,000,000-token window, the model gets one reminder at 390K. It can ask to curate when a piece of work is done or the topic changes. If it doesn't ask, curation starts automatically before the next step at 650K. Both lines follow your configured window.

- **To save progress**, select Save checkpoint, enter a title and optional notes, or type `/curate save API review`. Later, just ask the model to “look at checkpoint #2.” The model can save checkpoints too. Saving alone does not start curation.
- **When the model requests curation**, it normally finishes answering first. Review or edit its notes in the panel, or select Cancel curation. You can also type `/curate stop`. Curation starts sooner if usage reaches the automatic threshold. The checkpoint survives cancellation or a skipped request.

- **To curate now**, select Curate next to the message box, then Curate now. Or type `/curate`, with a request if you like: `/curate keep the API details`.
- **To see what changed**, open the timeline in the panel. Expand a checkpoint or curation to read notes, changed files, test summaries and original text. Each curation takes one row in the chat.
- **To go back**, Undo curation opens a new conversation with the original roles and everything said since; the old one stays as it is. Restore this passage puts one original back into this conversation, as a user message. Both tell you first how many tokens it will take.
- **While it curates** you can keep typing; your message waits its turn. You can stop at any time and keep what is already done.
- **To curate only some conversations**, select Curate and use the switch at the top of the panel, or type `/curate on` and `/curate off`. A conversation that is off is left to DSH's own compaction when it fills up, and you can still curate it yourself. Forks start out the way the original was, and then go their own way.

To have it the other way round, with only the conversations you pick, set Curate automatically to Only the ones I turn on.

## Questions

**Can it lose something important?**
It can judge wrong. With `recall_context` the model can list checkpoints, search text, read original lines and put details back during the next curation. Search tries the whole phrase first. If that fails, `freezer|starting current|63A` matches any of the three terms. You can also read and restore originals in the panel.

**What does it cost?**
The model reads the context while curating. It can reuse a live cache when the model and prefix stay the same. After a change to earlier messages, the next request rereads what remains.

**Why can't the model ask right after I enable it?**
New conversations with automatic curation and requests enabled get `curate_context` and `recall_context` from the start. Adding a tool later can force a full reread. Existing conversations wait until an idle curation or compaction changes the context, or a new turn starts after more than 70 minutes of inactivity. Background jobs and subagents may extend this wait. Automatic curation still works. Turning it off leaves existing tools available for saving and recall but disables requests.

**Does my conversation go anywhere else?**
By default, the model that curates is the one the conversation already uses. If you choose another model, it will receive the context too. Archives and records stay on your computer and are deleted with the conversation. You can clear archives from the panel.

**Why does DSH's usage ring hardly move after a curation?**
It is updated by the next request. The sizes in the panel and in the chat row are corrected with the usage your provider reports.

**What if I switch to a model with a smaller window?**
The previous model curates first, because it holds the whole conversation, and then the new one takes over.

**Can I use it with the ChatGPT subscription plugin?**
With automatic curation on, `checkpoint` requests from the subscription plugin are handled as curation requests under the same rules. Cancelling a checkpoint also withdraws a pending request it forwarded. To keep the subscription plugin from compacting first, set its compaction decision mode to Conservative and turn off Compact before cache expires. Conversations with automatic curation off are not affected.

## Settings

Select Change settings at the bottom of the panel, then Self-curation under Components. Changes apply to all conversations as soon as you save.

| Setting | Default | |
| --- | --- | --- |
| Curate automatically | all conversations | Or only the ones you turn on, or off for the whole plugin. A conversation's own switch comes first |
| When to curate automatically | 65% | Share of the window, capped by usable space and DSH's compaction threshold |
| Let the model request curation | on | Only in conversations with automatic curation enabled. Subagents do not get this tool |
| When the model can ask | 60% | Share of the automatic threshold. Choose 40%, 50%, 60%, 70%, 80%, or Unlimited. Unlimited still reminds at 60% |
| Curate while idle | off | Once after a completed turn with no subagents running. The delay from the last request defaults to 50 minutes; change it in Advanced. The extra call is wasted if you never return |
| Minimum context size | 80% | Share of the automatic threshold for idle curation, e.g. 520K at a 650K threshold. Background jobs do not block it. A restart does not catch up on missed runs |
| When curation space runs out | Continue curating | Clear working exchanges and continue, or return to chat immediately. Both keep changes |
| Archive limit | 1024 MB | For all conversations. When full, old archives nothing refers to go first; after that no new ones are saved, and curation goes on |
| Curation model | the conversation's own | Another model cannot use the conversation's cache |

At turn end, a request needs to reach the request line, grow by at least 32K tokens since curation (configurable), and have at least 10% available to curate. Interrupting a turn requires 20%, at least 16 steps since curation and no running subagents or background jobs launched this turn. Otherwise the request is reconsidered at turn end. None of these limits apply to manual curation.

## How it works

1. The task pauses. The model considers what the last curation kept and what has happened since as one whole. The system prompt, latest question and unread tool exchange are protected, except for unusually large messages. The additional protected tail defaults to zero.
2. The model uses curation tools or text commands to read originals, supplement a summary, quote exact lines, keep dialogue, summarize, omit and preview. Other tools do not run. Final notes go into the first replacement, with your edits first. Unmarked messages stay verbatim. The memory plugin restores its index as needed.
3. Notes alone free no space. An empty plan, a failed command in the same reply or an increase in context size needs confirmation. Increases that would immediately trigger DSH compaction or exceed the window are blocked. Rewriting notes replaces the earlier version in the same curation and does not count as progress.
4. A round that ends early applies existing marks and continues, except for unconfirmed increases. Two rounds without progress return to chat, sooner if the model only rewrites notes. DSH compaction remains a fallback.
5. The marks are written in one go. Whatever happens in between, a lost connection, an exit or a stop, each passage is either replaced as a whole or untouched.

## Limits

- Recall searches only text from this conversation, not images. Older conversations without the tool still get archive paths where available.
- Incoming messages count toward usage but cannot be curated until the step after they arrive.
- A restored passage comes back as one user message that says who said what. Undo the whole curation to get the original roles back.
- A conversation forked from another cannot undo curations from before the fork. Do that in the original one.
- With Claude and GPT, only the mechanics have been tested, against a simulated service. How well they curate has not been measured.
- All sizes are estimates, and rougher before the first request. On Claude the size after a curation is estimated too high, so a little more may be cut than necessary.

## Where data is kept

`<DSH home>/data/self-curation/`: copies under `archive/`, one record per curation under `records/`. Clearing archives does not delete originals or checkpoints in the session log. Recalled text goes into future model requests like any other tool result.

## Development

```sh
sh scripts/link-dsh.sh           # link the DSH installed on this machine
node --test test/*.test.mjs      # DSH's real session store, a scripted model, no network
sh scripts/test-on.sh <DSH dir>  # the same on another DSH version
```

## License

MIT
