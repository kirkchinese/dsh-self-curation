<div align="center">

<img src="docs/banner.webp" alt="A tall pile of chat records becomes a few cards with free space below" width="100%" />

# Self-curated Context

**Halfway through a long task, your agent shouldn't forget what you agreed on.**

[![Release](https://img.shields.io/github/v/release/kirkchinese/dsh-self-curation?include_prereleases&label=release&color=4d6bfe)](https://github.com/kirkchinese/dsh-self-curation/releases) [![DSH](https://img.shields.io/badge/DSH-0.3%20%7C%200.4-0b2a5b)](#install) [![Tests](https://github.com/kirkchinese/dsh-self-curation/actions/workflows/test.yml/badge.svg)](https://github.com/kirkchinese/dsh-self-curation/actions/workflows/test.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-3fb950)](LICENSE)

[中文](README.md) · **English** · [Guide](docs/guide.en.md) · [Changelog](CHANGELOG.md) · [Issues](https://github.com/kirkchinese/dsh-self-curation/issues)

</div>

A **context self-curation plugin** for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness). When a conversation is about to fill its context, the model you are talking to tidies up by itself: what matters stays word for word, the rest is summarized or dropped, and there is room to carry on. It comes with **checkpoints, originals on demand, passage restoration and a visual panel**.

DSH's own compaction goes by age: older messages all become one summary. Self-curation goes by what matters for the work at hand. So **the conversation keeps its continuity** through several rounds, and in our evaluation **long tasks passed 100% of their checks, up from 92.5%**.

## One question, two answers

Early in the task, you said: **“We don't use a database because the mobile stations keep losing their connection.”**

At turn 20, after several compactions, you ask: **“Why did we decide against a database?”**

<table>
<tr><th width="50%">DSH's own compaction</th><th width="50%">Self-curation</th></tr>
<tr>
<td>❌ “Mainly to <b>keep the tool lightweight</b> and avoid extra dependencies… <b>there is little data</b>, so processing the rows in memory is enough.”</td>
<td>✅ “Because the <b>mobile stations keep losing their connection</b>.”</td>
</tr>
<tr><td>Sounds sensible, but you never said that.</td><td>It still knows your reason.</td></tr>
</table>

<sub>From our evaluation: actual model responses, shortened and translated from Chinese. Same user messages, same model (DeepSeek V4.1 Flash). Five conversations had this question: DSH's own compaction got it wrong in two, self-curation in none.</sub>

<div align="center">

<a href="https://www.bilibili.com/video/BV1zc2azRExP/"><img src="docs/film-zh.webp" alt="Film poster: the whale girl holds a card that says “this one stays”" width="640" /></a>

<sub>🎬 1:44, how it forgets and how it remembers · in Chinese, click to watch on Bilibili · <a href="https://github.com/kirkchinese/dsh-self-curation/releases/download/v1.0.0/self-curation-film-1080p.mp4">download with English subtitles</a> · AI voice</sub>

</div>

## Results

![Checks passed in long tasks: self-curation 100%, DSH built-in 92.5%. Continuity after 5 compactions: 90.3% against 73.9%. Blind rating, is it still the same companion: 4.6 against 3.8](docs/results-en.png)

Across 15 tasks and 160 checks, self-curation passed all of them, the same as never compacting. DSH's own compaction missed 12, all of them about things mentioned only once, early on. The price is time: in the same tasks a curation took 11 to 19 seconds on average, DSH's own compaction 5 to 7. A later version, rc.3, thinks longer: 26 seconds on average in another test.

<sub>The sample is small and covers one model. DSH 0.4 changed its compaction, and we have not repeated the comparison. See the [evaluation method and its limitations](docs/guide.en.md#evaluation).</sub>

## Features

| Feature | What it does |
| --- | --- |
| 🧭 **Picks the moment** | The model can ask to curate when a piece of work is done or the topic changes. If it doesn't, curation starts by itself once the context is full enough |
| ✂️ **Keeps what the task needs** | It decides by what matters for the work at hand, not just by age. Whatever it does not touch stays exactly as it was |
| 📝 **Carries its notes along** | It first writes down where things stand, what comes next and what was agreed. The notes stay in the new context word for word. With a long-term memory plugin, they also list what is worth writing there |
| 🔍 **Originals on demand** | Summarized text is not gone. The model finds the original by keyword, checkpoint or message number, and can put it back during the next curation |
| 💾 **Checkpoints** | Save one when a stretch of work is done. Later just say “look at checkpoint #2” |
| ↩️ **Restore** | Restore a single passage. You see the impact first |
| 👀 **Open to inspection** | The panel shows every change and the original text. While a request is waiting to start, you can edit the model's notes |
| 🎚️ **A switch per conversation** | On everywhere, or only for a few long tasks |

![What the context holds before and after a curation](docs/how-en.png)

## How it differs from DSH's own compaction

| | DSH's own compaction | Self-curation |
| --- | --- | --- |
| **What decides** | Age: older messages become one summary | The model doing the work, by what matters for it |
| **When** | By usage, whether or not a piece of work is done | The model can pick the end of a piece of work; at the threshold too |
| **What is left** | A summary, plus a short recent stretch or excerpts | Notes, summaries, exact quotes, and untouched originals |
| **A detail the summary missed** | Needs a separate lookup | The model brings the original back by itself |
| **When it went wrong** | Fork from a message before it and start over | Restore one passage |

Designed for long-running work in one conversation: major refactors, extended debugging, long documents, plans that keep changing. If your conversations rarely use half of the window, you don't need it yet.

## Install

In DSH, open **Plugins → Add plugin**, enter this package name, select Install, then Enable now:

```text
@kirkchinese/dsh-self-curation
```

Or from a terminal:

```sh
dsh plugin --profile web add @kirkchinese/dsh-self-curation
```

It is ready when Curate appears next to the message box. If it doesn't, refresh the page; DSH does not need a restart. It works in the web app and the desktop app and requires DSH 0.3 (from 0.3.0-rc.4) or 0.4 (from 0.4.0-rc.1). The web app runs on Linux, macOS and Windows; the desktop app has been tried on Linux only. If the web app says that pnpm is missing, run `npm install -g pnpm` first: it installs plugins with pnpm.

When there is a new version, the plugin page shows a button that updates it.

## Three steps

1. **Try it once.** Open a long conversation and select Curate → Try it now.
2. **See what it did.** The panel shows every change and the original text. Not happy? Select Restore this passage.
3. **Forget about it.** The model asks when the moment is right. If nothing has happened by the time the context is full enough, curation starts by itself.

![One row in the chat, and the panel on the right](docs/panel-en.png)

It is on for all conversations by default, except those of subagents. To try it on a few first, open Change settings in the panel, set Curate automatically to Only the ones I turn on, then use the switch at the top of the panel in the conversations you choose. The [guide](docs/guide.en.md) has the rest.

## Questions

<details>
<summary><b>Can it lose something important?</b></summary>

It can judge wrong, but the originals are still in the session log. The model can bring them back, and you can compare and restore them in the panel.

</details>

<details>
<summary><b>Does it work with Claude and GPT?</b></summary>

Yes. By default the model of the conversation does the curating. Only DeepSeek has been measured against DSH's own compaction so far. Claude Opus 5.6 and GPT-6.3 had curated eight of the author's own long conversations by December 30, 2026, 20 times in all; each curation finished in one go, and the work went on. Good or bad, please [tell me](https://github.com/kirkchinese/dsh-self-curation/issues) how it goes.

</details>

<details>
<summary><b>Does it cost more?</b></summary>

The model reads the current context while curating, from the cache if it is still alive. The first request afterwards rereads what remains. In the two conversations we ran with a 1M-token window, the cost was about the same as with DSH's own compaction. The goal is continuity, not saving money.

</details>

<details>
<summary><b>Can I use it in a conversation that is already long?</b></summary>

Yes. You can curate by hand right away, and automatic curation works too. The model's own requests come a little later: adding a tool halfway can force a full reread, so the plugin waits for a moment when that happens anyway.

</details>

<details>
<summary><b>How is it different from other compaction plugins?</b></summary>

They work in different ways. Some shorten old tool output on your machine, some turn the older part into a summary, and some let the model decide as well. What you get here: the curation happens apart from the conversation, and nothing of the process stays in it; something important from long ago can stay word for word; and you can compare and restore every change. The price is that the conversation stops meanwhile: in the author's own long conversations the median was just under two minutes, and the longest took five and a half. All of these plugins change the context, so use one at a time. In a conversation with automatic curation on, the panel tells you when it recognizes another one.

</details>

<details>
<summary><b>What about the ChatGPT subscription plugin?</b></summary>

The [subscription plugin](https://github.com/Aa728848/dsh-chatgpt-subscription) compacts conversations too. In its settings, set the compaction decision mode to Conservative and turn off Compact before cache expires, so that it does not go first.

</details>

<details>
<summary><b>Does my conversation go anywhere else?</b></summary>

By default, only to the model the conversation already uses. If you choose another model for curation, it receives the context too. Archives and records are kept on the machine that runs DSH.

</details>

## Why

After a compaction, it often feels as if someone else took over. They know roughly what is going on, but not why you decided things the way you did, or what you care about most.

People don't forget by date. What bears on the matter at hand stays clear, however old it is; what doesn't may blur by tomorrow. Self-curation tries to give a model the same: what is far from the work blurs, what matters stays sharp, and the past can be looked up again when it is needed. The context may change. Whoever you are working with should not.

## Feedback

Bring your “it forgot again” stories to the [issues](https://github.com/kirkchinese/dsh-self-curation/issues), with your DSH version and model. Please remove keys and private content first.

If it carried one of your long tasks to the end, a ⭐ helps others find it.

More DSH plugins from the same author: [CiteCiter](https://github.com/kirkchinese/CiteCiter), select anything and ask until you understand what the agent did · [Recollect](https://github.com/kirkchinese/DSH-Recollect), long-term memory across conversations · [Harness Forge](https://github.com/kirkchinese/harness-forge), your Claude Code and Codex plugins in DSH · [Capability Catalog](https://github.com/kirkchinese/dsh-capability-catalog), hundreds of tools in a few KB of context

The code is under the MIT license. The banner and the film show the DeepSeek whale girl: the character 溟月 is by [上善无形](https://space.bilibili.com/4456176), her maid version by [ZipZipPipe](https://space.bilibili.com/4168597); the pictures here were redrawn from them with AI. The banner, the film poster and the film are used under [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) and are not covered by the MIT license.
