# Self-curation (dsh-self-curation)

English | [中文](README.zh.md)

A DeepSeek Harness (DSH) plugin. When the context fills up, the **conversation's own model** curates its context by relevance in a closed room before the task continues: it keeps what matters verbatim, summarizes or omits the rest, and every original it replaced is archived as a file it can read back.

It replaces or edits no agent preset and applies to every session of the profile it is installed in. The presets' own compaction stays in place as the fallback.

## What it does

Ordinary compaction keeps the newest messages and has another request summarize the older ones by a fixed rule. Self-curation lets the model that knows the work decide what matters.

1. **Trigger**: before each step the plugin measures the context. By default 35% of the window is kept for curation: with a 1M window, curation starts near 682K, always before the preset's own compaction would.
2. **The room**: the original task is paused. The model sees its **whole context**, followed by one instruction message with a segment index, the rules, and live "used / total / left" figures.
3. **Curation**: the model writes `<curate>{…}</curate>` commands in its reply: view segment details, read a node in full by pages, mark ranges to summarize, omit or keep, look at the scratch paper (the curated context and its size), and return done. Anything it does not mark stays verbatim, with its roles and text unchanged.
4. **Applying**: marks go through DSH's own compaction transaction. Each replaced original is archived as a file; the replacement text carries its path and says "this is only a summary; for details the archive is authoritative, read or grep it before answering", which guides weaker models back to the source.
5. **Leaving**: only when the context is at or below the target (60% of the threshold by default) and the model returns done does the task continue. The curation dialogue itself does not stay in the later context.

### What the room guarantees

- **The prompt cache survives**: a room request starts with exactly the conversation's previous request: the same system prompt, the same tool declarations, the same history. The instruction is appended as a new message and the commands are written as text, so no tool is added. Measured: the first room request hit the whole cached conversation prefix; only the content new to that step and the instruction were uncached.
- **No exit before done**: a round that ends without done (out of steps, out of room, or a failed request) applies the marks made so far, and a new round tells the model the curation is not finished and it may continue or return done right away. The room gives up, leaving the work to the preset's compaction, only after two rounds without progress, after the maximum number of rounds, or when the user stops the task.
- **The room keeps its own account**: its base is the whole context plus the instruction; every later exchange is scratch work whose outcome lives in the plan. When the next request would not fit, the scratch is cleared and the round resumes with every mark kept (the base is unchanged, so the cache still applies). An oversized result is cut with a note asking the model to narrow it down.
- **Folding when nothing fits**: when even the context plus the instruction would not fit the window (say, a tool result of several hundred thousand tokens arrived in one step), the largest nodes show only their beginning and end, with a marker telling the model to read the rest. A huge node is never protected, even when it is the newest one.
- **Originals can be read back**: every curated range is archived as a private file (directory 0700, file 0600). A range curated twice archives the first originals, not a summary of a summary.

## Install

Requires DSH `>=0.3.0-rc.4 <0.4.0` and Node 22.19+.

From a local checkout (while the repository is private):

```sh
git clone https://github.com/kirkchinese/dsh-self-curation.git
dsh plugin --profile web add ./dsh-self-curation
```

Replace `web` with the profile to install into, or use **Plugins → Add plugin** in the Web UI. Installation adds the package to the profile's `dsh.profile.bundles`, and its `cordis.patch.yml` inserts one host-level group:

```yaml
- insert:
    - id: self-curation
      name: cordis:group
      group: true
      isolate:
        compaction: true        # never collides with the presets' own compaction
      config:
        - id: self-curation-engine
          name: '@kirkchinese/dsh-self-curation'
          config:
            curation: {}
```

Uninstall with `dsh plugin --profile web remove @kirkchinese/dsh-self-curation`.

## Use

- **Side panel**: pick "Self-curation" from the right sidebar's "+" in a conversation, or click the "Curate xx%" button left of the composer. The panel shows usage against the thresholds, live progress while curating, and every curation: what each round did, the archived original of each mark (viewable in place), and the full room dialogue.
- **Curate now**: the panel's "Curate" button, or `/curate` in the chat. It curates once, threshold or not, with no size requirement. When the agent is idle, the plugin opens a turn at once and the turn closes right after the curation, adding no message and no model reply. During a task, it runs before the next step.
- **Pause per session**: the panel switch, or `/curate pause` and `/curate resume`. A manual curation still works while paused.
- **Status**: `/curate status`; `/curate cancel` cancels a curation that has not run yet (during a task, or for a session that is not loaded).
- **Settings**: this plugin's **Configure** page under Plugins. Every setting is live: saving applies it to all sessions at once without a restart, and the change is written to the current profile's `cordis.patch.yml`.

## Settings (under `curation`)

| Setting | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Off leaves everything to the preset's compaction |
| `roomRatio` | `0.35` | Share of the window kept for the room; threshold = window × (1 − roomRatio) |
| `thresholdTokens` | `0` | Above 0, use this threshold; 0 uses roomRatio. Never above the preset's compaction trigger |
| `targetRatio` | `0.6` | Returning done needs the context ≤ threshold × targetRatio |
| `minRoomRatio` | `0.08` | Fold the largest nodes when the room is below this share of the window |
| `protectTailTokens` | `16000` | The most recent tokens stay verbatim (except a single node of 5% of the window or more) |
| `segmentTokens` | `24000` | Long turns are split into index segments of about this size |
| `maxRounds` | `6` | Rounds before giving up; two rounds without progress also stop |
| `maxSteps` | `16` | Model calls per round |
| `maxRestarts` | `3` | Times a round may clear its exchanges when out of room (marks kept) |
| `maxOutputTokens` | `32000` | Output cap of each room call; it shrinks with the remaining room |
| `retryGrowthTokens` | `32000` | After giving up, wait for this much growth before retrying |
| `safetyMarginTokens` | `32768` | The threshold stays this far below the main input limit |
| `language` | `auto` | Instruction language: `auto` / `zh` / `en` |
| `archive` | `true` | Archive originals |
| `provider` / `model` | empty | Room model; empty uses the conversation's own model (best cache reuse) |
| `dataDir` | empty | Records and archives; empty = `<DSH home>/data/self-curation` |
| `testRoomTokens` / `testWindowTokens` | `0` | Testing only: pretend the room / the window is this small |

Defaults on common windows (output reserve as DSH sets it for DeepSeek):

| Window | Output reserve | Threshold | Done at ≤ | Room |
| --- | --- | --- | --- | --- |
| 1,048,576 | 256,000 | 681,574 | 408,944 | about 367K |
| 200,000 | 32,000 | 102,464 (capped at the preset's trigger) | 61,478 | about 98K |

## Data

- Records: `<dataDir>/records/<session>/<time>-<id>.json`, with every round's marks, usage and the full room dialogue.
- Archives: `<dataDir>/archive/session-<hash>/seq-<from>-<to>-<random>.md`.
- Per-session settings (paused, queued): `<dataDir>/sessions.json`.

All of it stays on the machine.

## Known limitations

- How "curate now" works: the plugin wakes an idle agent with a notice whose source kind is `self-curation`, curates before that step, then rejects the step (`PreStepDecision` `reject`), so the notice never enters history and the model does not reply; the chat shows one empty turn row. A running task is not interrupted; it curates before its next step.
- Reading an archive needs file tools such as `read` / `grep`. A preset without them (plain chat) cannot read archives, though the originals remain in the session log and in the panel.
- When the messages a single step brings in are larger than the target by themselves (a paste of several hundred thousand tokens), they are not in the session yet and cannot be curated, so the target may be out of reach; the room gives up and the preset's compaction and DSH's overflow recovery take over.
- The cooldown after giving up is kept in memory; a restarted process tries again.
- Token counts are estimates: DSH's meter counts about four characters per token, which is low for CJK; text the plugin adds is counted as one token per character, which is conservative.
- Measured so far only with DeepSeek V4.1 Flash (`deepseek-official/deepseek-flash`).

## Development

```sh
sh scripts/link-dsh.sh     # link the installed DSH packages into node_modules
node --test test/*.test.mjs
```

The unit tests use a scripted model and call no API. Layout:

| File | Role |
| --- | --- |
| `index.js` | Engine: trigger, room rounds, applying marks, panel API, `/curate` |
| `src/room.js` | One round: requests, command execution, room account, clearing |
| `src/protocol.js` | Instruction, `<curate>` parsing, the `[ROOM | …]` usage line |
| `src/plan.js` | The plan: mark validation, pricing, scratch paper, the done check |
| `src/snapshot.js` | Context snapshot: nodes, segment index, protected head and tail |
| `src/fold.js` | The folded view used when nothing fits |
| `src/archive.js` | Archives (expanding earlier summaries back to the original messages) |
| `src/records.js` | Records and per-session settings |
| `src/policy.js` | Threshold, target and room |
| `src/remote.js`, `typert.host.js` | The Typert API for the browser |
| `client/client.js` | Web UI: side panel, composer button, Configure page, bundle page |

## License

MIT
