# @kirkchinese/dsh-self-curation

Self-curated context compaction for DeepSeek Harness 0.2.2.

At the curation threshold, the conversation's own model is shown its whole current context in a private side dialogue and decides, by relevance to its current focus, which ranges to summarize or omit. Everything it leaves unmarked stays verbatim with its original roles. Marked ranges are replaced through the shipped `dsh-compaction-basic` region transaction, so the shadowed originals stay in the session log; the `context_recall` tool reads them back by seq.

The engine extends `BasicCompactionEngine` and changes only the step-pressure path. Context-overflow recovery, model-switch pressure, and manual `/compact` remain the basic backend's, which is also the fallback when a curation session fails.

## Mount

Replace the `compaction-basic` row of a composition with this package and keep the basic settings beside a `curation` block:

```yaml
- id: self-curation
  name: '@kirkchinese/dsh-self-curation'
  config:
    curation:
      thresholdTokens: 0        # 0 = the basic formula min(0.8W, W - maxTokens - 65536)
      targetRatio: 0.6          # a commit must reach <= targetRatio x threshold
      protectTailTokens: 16000
      logDir: ''                # one JSON record per curation session when set
```

See [../docs/DESIGN.md](../docs/DESIGN.md) for every setting, the tool contract, and test results.

## Tools

- `context_curate` (curation dialogue only): `view`, `mark` (summarize / drop / keep by segment id or seq range), `preview` (the scratch paper), `commit`.
- `context_recall` (main agent): read original history by seq, including shadowed spans.
