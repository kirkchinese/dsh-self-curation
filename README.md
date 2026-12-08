# @kirkchinese/dsh-self-curation

Self-curated context compaction for DeepSeek Harness 0.2.2.

At the curation threshold, the conversation's own model is shown its whole current context in a private side dialogue and decides, by relevance to its current focus, which ranges to summarize or omit. Everything it leaves unmarked stays verbatim with its original roles. Marked ranges are replaced through the shipped `dsh-compaction-basic` region transaction, so the shadowed originals stay in the session log; the `context_recall` tool reads them back by seq.

The curation instruction and the `context_curate` tool exist only inside that side dialogue, which never enters the conversation.

## Mount

Install the package as a bundle: its `cordis.patch.yml` inserts one host-level group that isolates the `compaction` service and mounts the engine inside it. No agent preset changes. The engine registers a prepended `agent/pre-step` listener, so it runs before every preset's own compaction check; those modules keep handling overflow recovery, model switches and `/compact`, and stay the fallback when a curation fails.

```yaml
- insert:
    - id: self-curation
      name: cordis:group
      group: true
      isolate:
        compaction: true
      config:
        - id: self-curation-engine
          name: '@kirkchinese/dsh-self-curation'
          config:
            curation:
              thresholdTokens: 0      # 0 = the basic formula min(0.8W, W - maxTokens - 65536), also the cap
              targetRatio: 0.6        # a commit must reach <= targetRatio x threshold
              protectTailTokens: 16000
              logDir: ''              # one JSON record per curation session when set
```

See [../docs/DESIGN.md](../docs/DESIGN.md) for every setting, the tool contract, and test results.

## Tools

- `context_curate` (curation dialogue only): `view`, `mark` (summarize / drop / keep by segment id or seq range), `preview` (the scratch paper), `commit`.
- `context_recall` (main agent, declared only after the session has been curated once): read original history by seq, including shadowed spans.
