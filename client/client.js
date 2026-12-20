// Browser half of @kirkchinese/dsh-self-curation.
// Plain JavaScript loaded by the Harness client module loader: React comes from the
// module table, styles use only --dsw-alias-* theme tokens, and every Host call goes
// through the authenticated Typert Remote channel (`ctx.remote.selfCuration`).
//
// Seats: a right-sidebar page ("Self-curation") for the open session, a composer
// button that opens it, the plugin row's configuration page (volatile settings
// written through the Host settings form), and the bundle page (recent rooms).
window.__ModuleLoader__.load({
  id: '@kirkchinese/dsh-self-curation',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useState, useSyncExternalStore } = React

    const PACKAGE = '@kirkchinese/dsh-self-curation'
    const ROW_ID = 'self-curation-engine'
    const TAB_ID = PACKAGE
    const TAB_KIND = 'self-curation'
    const NS = 'selfCuration'

    // ---------------------------------------------------------------- remote
    const identity = { parse: (value) => value }
    const codec = (symbol) => ({ mode: 'strict', typeSymbol: `${PACKAGE}#${symbol}`, create: () => identity })
    const TYPERT_REMOTE = {
      package: PACKAGE,
      descriptors: [
        {
          id: `${PACKAGE}#${NS}/request`, service: NS, namespace: NS, method: 'request',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'rawRequest', wire: 'rawRequest', source: 'json', codec: codec('CurationRequest') }],
          cancellation: { parameter: 'signal' },
          result: codec('CurationResult'),
          sourceLocation: { file: 'src/remote.js', line: 1, column: 1 },
        },
        {
          id: `${PACKAGE}#${NS}/watch`, service: NS, namespace: NS, method: 'watch', mode: 'stream',
          invocation: { kind: 'direct' },
          parameters: [{ name: 'sessionId', wire: 'sessionId', source: 'json', codec: codec('SessionId') }],
          cancellation: { parameter: 'signal' },
          result: codec('CurationFrame'),
          sourceLocation: { file: 'src/remote.js', line: 1, column: 1 },
        },
      ],
    }

    // ---------------------------------------------------------------- locale
    const DICT = {
      zh: {
        title: '上下文自整理',
        guide: '让模型在上下文快满时自己整理，查看状态和整理记录',
        button: '整理',
        stateOff: '已关闭',
        statePaused: '已暂停',
        stateBusy: '整理中',
        stateQueued: '已安排',
        stateIdle: '待命',
        stateCold: '会话未加载',
        context: '上下文',
        window: '窗口',
        threshold: '整理阈值',
        target: '返回完成需 ≤',
        basic: '默认压缩',
        room: '整理空间',
        toThreshold: '距离整理阈值还有 {n}',
        overThreshold: '已超过整理阈值 {n}，下一步开始时整理',
        noUsage: '这个会话还没有发出过请求，暂无用量。',
        coldNote: '会话没有加载到内存（例如刚重启），用量要等下一次请求后才有。整理记录照常显示。',
        progress: '第 {round} 轮 · 第 {step} 步 · ctx {used}/{window} · 标记 {marks} 处 · 计划 → {projected}',
        progressOpening: '正在打开整理房间…',
        progressApplying: '第 {round} 轮结束，正在应用 {marks} 处标记…',
        folded: '大节点已折叠 {n} 个',
        queued: '已安排一次整理：会在下一步开始前进行（会话没有加载时，在下次使用时进行）。',
        cancelQueued: '取消',
        curateNext: '立即整理',
        curateNextHint: '空闲时马上开启一个回合来整理，整理完这个回合直接结束，不追加消息；任务进行中时在下一步开始前整理。不论有没有到阈值，这次没有大小要求。',
        pauseLabel: '暂停本会话的自动整理',
        pauseHint: '只影响这个会话；手动整理仍然可用。',
        cooldown: '上次整理没有完成（当时约 {at}）。上下文再增长 {grow} 后会重试；在那之前由默认压缩兜底。',
        disabledNote: '自整理在插件设置里关闭了（enabled = false），不会整理任何会话。',
        history: '本会话的整理记录',
        historyAll: '最近的整理（所有会话）',
        noHistory: '还没有整理记录。',
        auto: '自动',
        manual: '手动',
        rounds: '{n} 轮',
        steps: '{n} 步',
        outcome: { done: '完成', 'gave-up': '放弃', 'no-room': '空间不足', error: '出错', cancelled: '已取消', 'nothing-curatable': '无可整理' },
        end: { done: '返回完成', steps: '步数用完', restarts: '多次清空', 'no-room': '放不下', error: '请求出错' },
        roundTitle: '第 {n} 轮',
        roundMeta: '{end} · {steps} 步 · 清空 {restarts} 次 · {before} → {after}',
        foldedList: '折叠的节点：{list}',
        applied: '已应用',
        failed: '没能应用',
        summarize: '概括',
        drop: '省略',
        viewOriginal: '查看原文',
        showDialogue: '查看整理对话',
        hideDialogue: '收起整理对话',
        instruction: '整理说明',
        reasoning: '思考',
        results: '指令结果',
        restart: '清空往来（{reason}），已做的 {marks} 个标记保留',
        overflow: '服务端报告超出上下文',
        requestError: '请求出错：{error}',
        usage: '用量：未命中 {miss} · 命中缓存 {hit} · 输出 {out}',
        loading: '加载中…',
        retry: '重试',
        close: '关闭',
        error: '出错了：{error}',
        disconnected: '与主机的实时连接断开，正在重连…',
        archiveTitle: '原文存档',
        truncated: '（文件太大，只显示了前一部分）',
        settingsWhere: '参数在“插件”页这个插件的“配置”里修改，保存后立即生效。',
        dataDir: '记录和存档目录：{dir}',
        session: '会话 {id}',
        // configuration page
        cfgTitle: '自整理参数',
        cfgIntro: '这些参数保存在当前 profile 里，保存后立即对所有会话生效，不用重启。',
        cfgExample: '示例（1M 窗口、输出预留 256K）：整理阈值约 {threshold} · 返回完成需 ≤ {target} · 整理空间约 {room} · 默认压缩在 {basic}',
        cfgSave: '保存',
        cfgSaving: '保存中…',
        cfgSaved: '已保存，立即生效。',
        cfgRefused: '保存被拒绝：值无效，或者这个配置被更高优先级的层（例如启动参数里的 --patch）覆盖了。',
        cfgReadOnly: '当前配置不可写（被更高优先级的层覆盖了），这里只能查看。',
        cfgDiscard: '放弃修改',
        cfgOverridden: '已修改',
        cfgReset: '恢复默认',
        cfgInvalid: '{field} 的值无效',
        cfgNoForm: '当前环境没有提供配置表单。可以在 profile 的 cordis.patch.yml 里修改 self-curation-engine 的 curation 配置。当前生效的值：',
        cfgSummary: '整理阈值 = 窗口 × {pct}%{fixed}',
        cfgFixed: '（固定 {n}）',
        group: { basic: '何时整理', room: '黑屋子', protect: '保护与分段', other: '语言、存档与路由', test: '测试用' },
        f: {
          enabled: ['启用自整理', '关闭后完全交给默认压缩。'],
          roomRatio: ['留给整理的比例', '窗口中留给整理对话的比例。0.35 = 1M 窗口留约 367K，约 682K 时开始整理。'],
          thresholdTokens: ['固定整理阈值', '大于 0 时直接用这个 token 数（仍不超过默认压缩的位置）；0 = 按上面的比例算。'],
          targetRatio: ['整理目标比例', '返回完成时上下文必须 ≤ 阈值 × 这个比例。'],
          maxRounds: ['最多轮数', '一轮没完成就先应用标记，再开下一轮；超过这个轮数（或连续两轮没有进展）就放弃。'],
          maxSteps: ['每轮最多步数', '每轮最多调用模型几次。'],
          maxRestarts: ['每轮最多清空次数', '整理对话空间用完时清掉往来、保留标记的次数上限。'],
          maxOutputTokens: ['单次输出上限', '整理对话每次请求的输出上限，会随剩余空间自动收紧。'],
          minRoomRatio: ['折叠阈值', '整理空间少于窗口的这个比例时，最大的节点只显示开头和结尾，模型可以按编号读全文。'],
          retryGrowthTokens: ['放弃后的重试间隔', '一次整理放弃后，上下文要再增长这么多才自动重试。'],
          protectTailTokens: ['保护最近的内容', '最近这么多 tokens 原样保留，不能改动（特别大的单个节点除外）。'],
          segmentTokens: ['分段大小', '很长的一轮对话按大约这个大小拆成多个分段。'],
          safetyMarginTokens: ['安全余量', '整理阈值至少比主对话的输入上限低这么多。'],
          language: ['整理说明的语言', 'auto 跟随最近一条用户消息。'],
          archive: ['存档原文', '把被概括或省略的原文存成文件，替代文字里写上路径，模型可以用 read/grep 查看。'],
          provider: ['整理用的 provider', '留空 = 用对话本身的模型（缓存命中最好）。'],
          model: ['整理用的模型', '留空 = 用对话本身的模型。'],
          dataDir: ['数据目录', '整理记录和原文存档的位置；留空 = <DSH 目录>/data/self-curation。'],
          testRoomTokens: ['测试：整理空间', '只用于测试：假装整理对话只剩这么多空间。0 = 关闭。'],
          testWindowTokens: ['测试：窗口大小', '只用于测试：计算整理空间和折叠时假装窗口是这么大。0 = 关闭。'],
        },
      },
      en: {
        title: 'Self-curation',
        guide: 'Let the model curate its own context when it fills up; status and records',
        button: 'Curate',
        stateOff: 'Off',
        statePaused: 'Paused',
        stateBusy: 'Curating',
        stateQueued: 'Queued',
        stateIdle: 'Standing by',
        stateCold: 'Not loaded',
        context: 'Context',
        window: 'window',
        threshold: 'Curation threshold',
        target: 'Done at ≤',
        basic: 'Default compaction',
        room: 'Room',
        toThreshold: '{n} until the curation threshold',
        overThreshold: '{n} over the threshold; curation starts at the next step',
        noUsage: 'This session has not sent a request yet.',
        coldNote: 'The session is not loaded (for example after a restart); usage appears after its next request. Records are shown as usual.',
        progress: 'Round {round} · step {step} · ctx {used}/{window} · {marks} marks · plan → {projected}',
        progressOpening: 'Opening the curation room…',
        progressApplying: 'Round {round} ended; applying {marks} marks…',
        folded: '{n} large nodes folded',
        queued: 'One curation is queued: it runs before the next step (or when the session is next used, if it is not loaded).',
        cancelQueued: 'Cancel',
        curateNext: 'Curate now',
        curateNextHint: 'When idle, a turn opens for the curation and closes right after it, adding no message; during a task it runs before the next step. Threshold or not, with no size requirement.',
        pauseLabel: 'Pause automatic curation for this session',
        pauseHint: 'Only this session; manual curation still works.',
        cooldown: 'The last curation did not finish (at about {at}). It retries after {grow} more growth; until then the default compaction is the fallback.',
        disabledNote: 'Self-curation is turned off in the plugin settings (enabled = false).',
        history: 'Curations in this session',
        historyAll: 'Recent curations (all sessions)',
        noHistory: 'No curations yet.',
        auto: 'auto',
        manual: 'manual',
        rounds: '{n} rounds',
        steps: '{n} steps',
        outcome: { done: 'Done', 'gave-up': 'Gave up', 'no-room': 'No room', error: 'Error', cancelled: 'Cancelled', 'nothing-curatable': 'Nothing to curate' },
        end: { done: 'returned done', steps: 'out of steps', restarts: 'cleared too often', 'no-room': 'did not fit', error: 'request failed' },
        roundTitle: 'Round {n}',
        roundMeta: '{end} · {steps} steps · cleared {restarts}× · {before} → {after}',
        foldedList: 'Folded nodes: {list}',
        applied: 'Applied',
        failed: 'Not applied',
        summarize: 'Summary',
        drop: 'Omitted',
        viewOriginal: 'View original',
        showDialogue: 'Show the room dialogue',
        hideDialogue: 'Hide the room dialogue',
        instruction: 'Instruction',
        reasoning: 'Reasoning',
        results: 'Results',
        restart: 'Exchanges cleared ({reason}); {marks} marks kept',
        overflow: 'The provider reported a context overflow',
        requestError: 'Request failed: {error}',
        usage: 'Usage: uncached {miss} · cache hits {hit} · output {out}',
        loading: 'Loading…',
        retry: 'Retry',
        close: 'Close',
        error: 'Error: {error}',
        disconnected: 'Live connection to the host lost; reconnecting…',
        archiveTitle: 'Archived original',
        truncated: '(the file is large; only the first part is shown)',
        settingsWhere: 'Settings live in this plugin\'s Configure page under Plugins and apply as soon as they are saved.',
        dataDir: 'Records and archives: {dir}',
        session: 'Session {id}',
        cfgTitle: 'Self-curation settings',
        cfgIntro: 'Saved in the current profile and applied to every session at once, without a restart.',
        cfgExample: 'Example (1M window, 256K output reserve): curation at about {threshold} · done at ≤ {target} · room about {room} · default compaction at {basic}',
        cfgSave: 'Save',
        cfgSaving: 'Saving…',
        cfgSaved: 'Saved; in effect now.',
        cfgRefused: 'The save was refused: an invalid value, or a higher-priority layer (such as a --patch overlay) overrides this configuration.',
        cfgReadOnly: 'This configuration is overridden by a higher-priority layer and cannot be edited here.',
        cfgDiscard: 'Discard changes',
        cfgOverridden: 'changed',
        cfgReset: 'Reset',
        cfgInvalid: 'Invalid value for {field}',
        cfgNoForm: 'No settings form is available here. Edit the curation settings of self-curation-engine in the profile\'s cordis.patch.yml. Values in effect:',
        cfgSummary: 'Curation threshold = window × {pct}%{fixed}',
        cfgFixed: ' (fixed {n})',
        group: { basic: 'When to curate', room: 'The room', protect: 'Protection and segments', other: 'Language, archive and route', test: 'Testing' },
        f: {
          enabled: ['Enable self-curation', 'Off leaves everything to the default compaction.'],
          roomRatio: ['Room share', 'Share of the window kept for the curation dialogue. 0.35 keeps about 367K of a 1M window, so curation starts near 682K.'],
          thresholdTokens: ['Fixed threshold', 'Above 0, use this token count (still capped at the default compaction trigger); 0 uses the share above.'],
          targetRatio: ['Target ratio', 'Returning done needs the context at or below threshold × this ratio.'],
          maxRounds: ['Max rounds', 'An unfinished round applies its marks and a new round starts; past this many rounds (or two rounds without progress) the room gives up.'],
          maxSteps: ['Max steps per round', 'Model calls per round.'],
          maxRestarts: ['Max clears per round', 'Times a round may clear its exchanges (keeping marks) when it runs out of room.'],
          maxOutputTokens: ['Output cap', 'Output cap of each room call; it shrinks with the remaining room.'],
          minRoomRatio: ['Fold threshold', 'When the room is below this share of the window, the largest nodes show only their beginning and end; the model can read them in full by seq.'],
          retryGrowthTokens: ['Retry after giving up', 'After a room gives up, wait for this much growth before trying again.'],
          protectTailTokens: ['Protected recent tokens', 'The most recent tokens are kept verbatim (except a single huge node).'],
          segmentTokens: ['Segment size', 'Long turns are split into segments of about this size.'],
          safetyMarginTokens: ['Safety margin', 'The threshold stays at least this far below the main input limit.'],
          language: ['Instruction language', 'auto follows the latest user message.'],
          archive: ['Archive originals', 'Save the original of every curated range as a file whose path the replacement carries, readable with read/grep.'],
          provider: ['Room provider', 'Empty = the conversation\'s own model (best cache reuse).'],
          model: ['Room model', 'Empty = the conversation\'s own model.'],
          dataDir: ['Data directory', 'Where records and archives go; empty = <DSH home>/data/self-curation.'],
          testRoomTokens: ['Test: room size', 'Testing only: pretend the room has only this much space. 0 = off.'],
          testWindowTokens: ['Test: window size', 'Testing only: pretend the window is this size when sizing the room and folding. 0 = off.'],
        },
      },
    }

    function format(text, values) {
      return String(text).replace(/\{(\w+)\}/g, (_, key) => (values && key in values ? String(values[key]) : `{${key}}`))
    }

    function fmtTokens(tokens) {
      if (typeof tokens !== 'number' || !Number.isFinite(tokens)) return '?'
      const abs = Math.abs(tokens)
      if (abs >= 1e6) return `${(tokens / 1e6).toFixed(abs >= 1e7 ? 0 : 2)}M`
      if (abs >= 1e3) return `${(tokens / 1e3).toFixed(abs >= 1e5 ? 0 : 1)}K`
      return String(Math.round(tokens))
    }

    function fmtTime(iso, lang) {
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return ''
      return date.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    }

    function fmtDuration(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) return ''
      const seconds = Math.round(ms / 1000)
      if (seconds < 60) return `${seconds}s`
      return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`
    }

    function errorText(error) {
      return error instanceof Error ? error.message : String(error)
    }

    // ---------------------------------------------------------------- settings model
    const DEFAULTS = {
      enabled: true, roomRatio: 0.35, thresholdTokens: 0, targetRatio: 0.6, minRoomRatio: 0.08,
      protectTailTokens: 16000, segmentTokens: 24000, maxRounds: 6, maxSteps: 16, maxRestarts: 3,
      maxOutputTokens: 32000, retryGrowthTokens: 32000, safetyMarginTokens: 32768, language: 'auto',
      archive: true, provider: '', model: '', dataDir: '', testRoomTokens: 0, testWindowTokens: 0,
    }
    const FIELDS = [
      { group: 'basic', key: 'enabled', type: 'boolean' },
      { group: 'basic', key: 'roomRatio', type: 'number', min: 0.1, max: 0.6, step: 0.01 },
      { group: 'basic', key: 'thresholdTokens', type: 'integer', min: 0, step: 1000 },
      { group: 'basic', key: 'targetRatio', type: 'number', min: 0.05, max: 0.95, step: 0.05 },
      { group: 'room', key: 'maxRounds', type: 'integer', min: 1, step: 1 },
      { group: 'room', key: 'maxSteps', type: 'integer', min: 1, step: 1 },
      { group: 'room', key: 'maxRestarts', type: 'integer', min: 0, step: 1 },
      { group: 'room', key: 'maxOutputTokens', type: 'integer', min: 4096, step: 1024 },
      { group: 'room', key: 'minRoomRatio', type: 'number', min: 0.02, max: 0.5, step: 0.01 },
      { group: 'room', key: 'retryGrowthTokens', type: 'integer', min: 0, step: 1000 },
      { group: 'protect', key: 'protectTailTokens', type: 'integer', min: 0, step: 1000 },
      { group: 'protect', key: 'segmentTokens', type: 'integer', min: 0, step: 1000 },
      { group: 'protect', key: 'safetyMarginTokens', type: 'integer', min: 0, step: 1024 },
      { group: 'other', key: 'language', type: 'select', options: ['auto', 'zh', 'en'] },
      { group: 'other', key: 'archive', type: 'boolean' },
      { group: 'other', key: 'provider', type: 'string' },
      { group: 'other', key: 'model', type: 'string' },
      { group: 'other', key: 'dataDir', type: 'string' },
      { group: 'test', key: 'testRoomTokens', type: 'integer', min: 0, step: 1000 },
      { group: 'test', key: 'testWindowTokens', type: 'integer', min: 0, step: 1000 },
    ]
    const GROUPS = ['basic', 'room', 'protect', 'other', 'test']

    /** The plugin's threshold formula, for the example line (1M window, 256K reserve). */
    function examplePolicy(values) {
      const window = 1048576
      const reserve = 256000
      const basic = Math.floor(Math.min(window * 0.8, window - reserve - 65536))
      const byRoom = Math.floor(window * (1 - values.roomRatio))
      let threshold = values.thresholdTokens > 0 ? values.thresholdTokens : byRoom
      threshold = Math.min(threshold, basic, window - reserve - values.safetyMarginTokens)
      return { threshold, target: Math.floor(threshold * values.targetRatio), room: window - threshold, basic }
    }

    /** Parse one draft value; returns { ok, value }. */
    function parseField(field, raw) {
      if (field.type === 'boolean') return { ok: typeof raw === 'boolean', value: raw }
      if (field.type === 'select') return { ok: field.options.includes(raw), value: raw }
      if (field.type === 'string') return { ok: typeof raw === 'string', value: String(raw).trim() }
      const text = String(raw).trim()
      if (text === '') return { ok: false }
      const value = Number(text)
      if (!Number.isFinite(value)) return { ok: false }
      if (field.type === 'integer' && !Number.isInteger(value)) return { ok: false }
      if (field.min !== undefined && value < field.min) return { ok: false }
      if (field.max !== undefined && value > field.max) return { ok: false }
      return { ok: true, value }
    }

    // ---------------------------------------------------------------- styles
    const STYLE_ID = 'self-curation-style'
    const CSS = `
.scx-panel{display:flex;flex-direction:column;gap:16px;padding:14px 16px 24px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5;box-sizing:border-box;height:100%;overflow:auto}
.scx-page{display:flex;flex-direction:column;gap:18px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}
.scx-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.scx-title{font-size:15px;font-weight:600}
.scx-badge{display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 9px;border-radius:11px;font-size:12px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);white-space:nowrap}
.scx-badge::before{content:'';width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary)}
.scx-badge[data-state=idle]::before{background:var(--dsw-alias-state-success-primary)}
.scx-badge[data-state=busy]::before{background:var(--dsw-alias-brand-primary);animation:scx-pulse 1.2s ease-in-out infinite}
.scx-badge[data-state=queued]::before{background:var(--dsw-alias-brand-primary)}
.scx-badge[data-state=paused]::before,.scx-badge[data-state=off]::before{background:var(--dsw-alias-state-warn-primary)}
@keyframes scx-pulse{0%,100%{opacity:1}50%{opacity:.3}}
.scx-card{display:flex;flex-direction:column;gap:10px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}
.scx-sub{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.scx-note{font-size:12px;color:var(--dsw-alias-label-secondary)}
.scx-warn{font-size:12px;color:var(--dsw-alias-state-warn-primary)}
.scx-err{font-size:12px;color:var(--dsw-alias-state-error-primary)}
.scx-big{font-size:20px;font-weight:600;font-variant-numeric:tabular-nums}
.scx-big small{font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary);margin-left:4px}
.scx-bar{position:relative;height:10px;border-radius:5px;background:var(--dsw-alias-bg-layer-2);overflow:visible;margin:6px 0 4px}
.scx-fill{position:absolute;left:0;top:0;bottom:0;border-radius:5px;background:var(--dsw-alias-brand-primary);opacity:.85}
.scx-fill[data-over=true]{background:var(--dsw-alias-state-warn-primary)}
.scx-mark{position:absolute;top:-3px;bottom:-3px;width:2px;border-radius:1px;background:var(--dsw-alias-label-secondary)}
.scx-mark[data-kind=threshold]{background:var(--dsw-alias-state-warn-primary)}
.scx-mark[data-kind=target]{background:var(--dsw-alias-state-success-primary)}
.scx-legend{display:grid;grid-template-columns:auto 1fr;gap:2px 12px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.scx-key::before{content:'';display:inline-block;width:2px;height:10px;margin-right:6px;vertical-align:-1px;border-radius:1px}
.scx-key[data-kind=threshold]::before{background:var(--dsw-alias-state-warn-primary)}
.scx-key[data-kind=target]::before{background:var(--dsw-alias-state-success-primary)}
.scx-legend b{font-weight:500;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;text-align:right}
.scx-row{display:flex;align-items:center;gap:10px}
.scx-row-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.scx-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:28px;padding:0 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-primary);font-size:12px;cursor:pointer;white-space:nowrap}
.scx-btn:hover{background:var(--dsw-alias-bg-layer-2)}
.scx-btn:disabled{opacity:.5;cursor:default}
.scx-btn[data-primary=true]{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
.scx-btn[data-primary=true]:hover{opacity:.9}
.scx-link{border:none;background:none;padding:0;color:var(--dsw-alias-brand-primary);font-size:12px;cursor:pointer}
.scx-switch{position:relative;flex:none;width:34px;height:20px;border-radius:10px;border:none;padding:0;cursor:pointer;background:var(--dsw-alias-border-l2);transition:background .15s}
.scx-switch[aria-checked=true]{background:var(--dsw-alias-brand-primary)}
.scx-switch::after{content:'';position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-bg-base);transition:transform .15s}
.scx-switch[aria-checked=true]::after{transform:translateX(14px)}
.scx-switch:disabled{opacity:.5;cursor:default}
.scx-switch:focus-visible,.scx-btn:focus-visible,.scx-link:focus-visible,.scx-rec-head:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.scx-list{display:flex;flex-direction:column;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;overflow:hidden;background:var(--dsw-alias-bg-layer-1)}
.scx-rec{border-top:1px solid var(--dsw-alias-border-l1)}
.scx-rec:first-child{border-top:none}
.scx-rec-head{display:flex;align-items:center;gap:10px;width:100%;padding:9px 12px;border:none;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.scx-rec-head:hover{background:var(--dsw-alias-bg-layer-2)}
.scx-rec-body{display:flex;flex-direction:column;gap:12px;padding:4px 12px 12px}
.scx-chip{flex:none;display:inline-block;padding:0 7px;height:20px;line-height:20px;border-radius:10px;font-size:11px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
.scx-chip[data-outcome=done]{color:var(--dsw-alias-state-success-primary)}
.scx-chip[data-outcome=error],.scx-chip[data-outcome=no-room]{color:var(--dsw-alias-state-error-primary)}
.scx-chip[data-outcome=gave-up]{color:var(--dsw-alias-state-warn-primary)}
.scx-num{font-variant-numeric:tabular-nums}
.scx-dim{color:var(--dsw-alias-label-tertiary);font-size:12px}
.scx-mark-item{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2)}
.scx-mark-text{white-space:pre-wrap;word-break:break-word;font-size:12px;color:var(--dsw-alias-label-secondary);max-height:180px;overflow:auto}
.scx-pre{margin:0;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;line-height:1.5;max-height:360px;overflow:auto}
.scx-turn{display:flex;flex-direction:column;gap:4px}
.scx-turn-label{font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary);text-transform:uppercase;letter-spacing:.02em}
.scx-modal-back{position:fixed;inset:0;z-index:1000;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;padding:24px}
.scx-modal{box-sizing:border-box;width:min(900px,100%);max-height:100%;display:flex;flex-direction:column;gap:10px;padding:16px;border-radius:12px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);box-shadow:0 10px 32px rgba(0,0,0,.22)}
.scx-modal .scx-pre{max-height:none;flex:1;overflow:auto}
.scx-field{display:grid;grid-template-columns:minmax(0,1fr) 200px;gap:4px 16px;align-items:center;padding:10px 0;border-top:1px solid var(--dsw-alias-border-l1)}
.scx-field:first-of-type{border-top:none}
.scx-field-label{font-weight:500;display:flex;align-items:center;gap:8px}
.scx-field-desc{grid-column:1;font-size:12px;color:var(--dsw-alias-label-secondary)}
.scx-field-input{grid-column:2;grid-row:1/span 2;display:flex;justify-content:flex-end;align-items:center;gap:8px}
.scx-input{width:100%;height:30px;box-sizing:border-box;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px}
.scx-input:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}
.scx-input[data-invalid=true]{border-color:var(--dsw-alias-state-error-primary)}
.scx-tag{font-size:11px;color:var(--dsw-alias-brand-primary);font-weight:400}
.scx-group{display:flex;flex-direction:column;padding:4px 16px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}
.scx-group-title{font-size:13px;font-weight:600;margin:4px 0 -4px}
.scx-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.scx-trigger{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 8px;border:none;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;cursor:pointer;white-space:nowrap}
.scx-trigger:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.scx-trigger[data-state=busy],.scx-trigger[data-state=queued]{color:var(--dsw-alias-brand-primary)}
.scx-trigger[data-state=hot]{color:var(--dsw-alias-state-warn-primary)}
.scx-trigger svg{flex:none}
`

    function ensureStyle() {
      if (document.getElementById(STYLE_ID)) return () => undefined
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.setAttribute('data-plugin', PACKAGE)
      style.textContent = CSS
      document.head.appendChild(style)
      return () => style.remove()
    }

    function Glyph() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 36 36', fill: 'none', 'aria-hidden': true },
        h('rect', { x: 7.5, y: 9, width: 7.5, height: 3.4, rx: 1.7, fill: 'currentColor', opacity: 0.45 }),
        h('rect', { x: 7.5, y: 16.3, width: 13, height: 3.4, rx: 1.7, fill: 'currentColor', opacity: 0.7 }),
        h('rect', { x: 7.5, y: 23.6, width: 21, height: 3.4, rx: 1.7, fill: 'currentColor' }),
        h('path', { d: 'M24.6 18.9C28.3 17.6 29.2 12.5 25.6 10.4', stroke: 'currentColor', strokeWidth: 2.6, strokeLinecap: 'round' }),
        h('path', { d: 'M22.4 10.3L25.6 10.4L24.3 13.2', stroke: 'currentColor', strokeWidth: 2.6, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    // ---------------------------------------------------------------- data
    function createApi(remoteCtx) {
      const remote = () => remoteCtx.remote[NS]
      return {
        async request(request, signal) {
          const response = await remote().request(request, signal)
          if (!response || response.ok !== true) throw new Error((response && response.error && response.error.message) || 'Remote call failed')
          return response.value
        },
        watch(sessionId, signal) {
          return remote().watch(sessionId, signal)
        },
      }
    }

    function sleep(ms, signal) {
      return new Promise((resolve) => {
        const timer = setTimeout(resolve, ms)
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
      })
    }

    /** One live overview per session, shared by every component that shows it. */
    function createStores(api) {
      const stores = new Map()
      const empty = { data: null, error: null, connected: false }
      function storeOf(sessionId) {
        let store = stores.get(sessionId)
        if (store === undefined) {
          store = { state: empty, listeners: new Set(), refs: 0, stop: undefined }
          stores.set(sessionId, store)
        }
        return store
      }
      function emit(store, patch) {
        store.state = { ...store.state, ...patch }
        for (const listener of [...store.listeners]) listener()
      }
      function start(sessionId, store) {
        const controller = new AbortController()
        store.stop = () => controller.abort()
        const signal = controller.signal
        ;(async () => {
          try {
            emit(store, { data: await api.request({ action: 'overview', sessionId }, signal), error: null })
          } catch (error) {
            if (!signal.aborted) emit(store, { error: errorText(error) })
          }
          let attempt = 0
          while (!signal.aborted) {
            let handle
            try {
              handle = api.watch(sessionId, signal)
              for await (const frame of handle) {
                attempt = 0
                if (frame && frame.type === 'overview') emit(store, { data: frame.overview, error: null, connected: true })
              }
            } catch {
              if (signal.aborted) break
              emit(store, { connected: false })
            } finally {
              try { if (handle && typeof handle.dispose === 'function') handle.dispose() } catch { /* already closed */ }
            }
            if (signal.aborted) break
            attempt += 1
            await sleep(Math.min(15000, 500 * 2 ** attempt), signal)
          }
        })()
      }
      return {
        snapshot(sessionId) {
          return stores.get(sessionId)?.state ?? empty
        },
        subscribe(sessionId, listener) {
          const store = storeOf(sessionId)
          store.listeners.add(listener)
          store.refs += 1
          if (store.refs === 1) start(sessionId, store)
          return () => {
            store.listeners.delete(listener)
            store.refs -= 1
            if (store.refs === 0) {
              store.stop?.()
              stores.delete(sessionId)
            }
          }
        },
        put(sessionId, data) {
          const store = stores.get(sessionId)
          if (store !== undefined) emit(store, { data, error: null })
        },
      }
    }

    function useOverview(stores, sessionId) {
      const subscribe = useCallback((listener) => stores.subscribe(sessionId, listener), [stores, sessionId])
      const snapshot = useCallback(() => stores.snapshot(sessionId), [stores, sessionId])
      return useSyncExternalStore(subscribe, snapshot, snapshot)
    }

    function stateOf(data) {
      if (!data) return 'idle'
      if (!data.enabled) return 'off'
      if (data.busy || data.progress) return 'busy'
      if (data.requested) return 'queued'
      if (data.paused) return 'paused'
      if (!data.live) return 'cold'
      return 'idle'
    }

    function stateLabel(t, state) {
      return { off: t.stateOff, busy: t.stateBusy, queued: t.stateQueued, paused: t.statePaused, cold: t.stateCold, idle: t.stateIdle }[state]
    }

    // ---------------------------------------------------------------- shared pieces
    function Switch({ checked, onChange, disabled, label }) {
      return h('button', {
        type: 'button', role: 'switch', className: 'scx-switch', 'aria-checked': checked ? 'true' : 'false',
        'aria-label': label, disabled, onClick: () => onChange(!checked),
      })
    }

    function UsageBar({ t, tokens, policy }) {
      const scale = Math.max(policy.roomWindow ?? policy.window, tokens ?? 0, 1)
      const pct = value => `${Math.max(0, Math.min(100, (value / scale) * 100))}%`
      const marks = [
        { kind: 'target', at: policy.target, label: t.target },
        { kind: 'threshold', at: policy.threshold, label: t.threshold },
      ]
      return h('div', null,
        h('div', { className: 'scx-bar', role: 'img', 'aria-label': `${fmtTokens(tokens)} / ${fmtTokens(scale)}` },
          h('div', { className: 'scx-fill', 'data-over': tokens >= policy.threshold ? 'true' : 'false', style: { width: pct(tokens ?? 0) } }),
          marks.map(mark => h('div', { key: mark.kind, className: 'scx-mark', 'data-kind': mark.kind, style: { left: pct(mark.at) }, title: `${mark.label} ${fmtTokens(mark.at)}` }))))
    }

    function ArchiveModal({ api, t, path, onClose }) {
      const [state, setState] = useState({ loading: true })
      useEffect(() => {
        const controller = new AbortController()
        api.request({ action: 'archive', path }, controller.signal)
          .then(value => setState({ value }), error => { if (!controller.signal.aborted) setState({ error: errorText(error) }) })
        return () => controller.abort()
      }, [api, path])
      useEffect(() => {
        const onKey = (event) => { if (event.key === 'Escape') onClose() }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [onClose])
      return createPortal(h('div', { className: 'scx-modal-back', onClick: onClose },
        h('div', { className: 'scx-modal', role: 'dialog', 'aria-label': t.archiveTitle, onClick: event => event.stopPropagation() },
          h('div', { className: 'scx-head' },
            h('div', { className: 'scx-row-main' }, h('div', { className: 'scx-title' }, t.archiveTitle), h('div', { className: 'scx-dim' }, path)),
            h('button', { type: 'button', className: 'scx-btn', onClick: onClose }, t.close)),
          state.loading ? h('div', { className: 'scx-note' }, t.loading)
            : state.error ? h('div', { className: 'scx-err' }, format(t.error, { error: state.error }))
              : h(React.Fragment, null,
                state.value.truncated ? h('div', { className: 'scx-warn' }, t.truncated) : null,
                h('pre', { className: 'scx-pre' }, state.value.text)))), document.body)
    }

    function MarkItem({ t, mark, onOpen, failed }) {
      return h('div', { className: 'scx-mark-item' },
        h('div', { className: 'scx-row' },
          h('span', { className: 'scx-chip' }, mark.action === 'summarize' ? t.summarize : t.drop),
          h('span', { className: 'scx-num' }, `seq ${mark.spanLow}–${mark.spanHigh}`),
          h('span', { className: 'scx-dim scx-num' }, `${fmtTokens(mark.rangeTokens)} → ${fmtTokens(mark.replacementTokens)}`),
          h('span', { style: { flex: 1 } }),
          mark.archive ? h('button', { type: 'button', className: 'scx-link', onClick: () => onOpen(mark.archive) }, t.viewOriginal) : null),
        mark.text ? h('div', { className: 'scx-mark-text' }, mark.text) : null,
        failed ? h('div', { className: 'scx-err' }, mark.error) : null)
    }

    function Transcript({ t, entries }) {
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        entries.map((entry, index) => {
          switch (entry.role) {
            case 'instruction':
              return h('div', { key: index, className: 'scx-turn' }, h('div', { className: 'scx-turn-label' }, t.instruction), h('pre', { className: 'scx-pre' }, entry.text))
            case 'assistant':
              return h('div', { key: index, className: 'scx-turn' },
                h('div', { className: 'scx-turn-label' }, `${t.button} · ${entry.step}`),
                entry.reasoning ? h('details', null, h('summary', { className: 'scx-dim' }, t.reasoning), h('pre', { className: 'scx-pre' }, entry.reasoning)) : null,
                h('pre', { className: 'scx-pre' }, entry.text || (entry.calls || []).map(call => `${call.name}(${call.arguments})`).join('\n') || '—'))
            case 'results':
              return h('div', { key: index, className: 'scx-turn' }, h('div', { className: 'scx-turn-label' }, t.results), h('pre', { className: 'scx-pre' }, entry.text))
            case 'restart':
              return h('div', { key: index, className: 'scx-warn' }, format(t.restart, { reason: entry.reason, marks: entry.marks }))
            case 'overflow':
              return h('div', { key: index, className: 'scx-warn' }, t.overflow)
            case 'error':
              return h('div', { key: index, className: 'scx-err' }, format(t.requestError, { error: entry.error }))
            default:
              return null
          }
        }))
    }

    function sumUsage(usage) {
      return { miss: usage?.inputTokens ?? 0, hit: usage?.cacheReadTokens ?? 0, out: usage?.outputTokens ?? 0 }
    }

    function RecordDetail({ api, t, summary, onOpen }) {
      const [state, setState] = useState({ loading: true })
      const [dialogue, setDialogue] = useState({})
      useEffect(() => {
        const controller = new AbortController()
        api.request({ action: 'record', sessionId: summary.sessionId, id: summary.id }, controller.signal)
          .then(value => setState({ value }), error => { if (!controller.signal.aborted) setState({ error: errorText(error) }) })
        return () => controller.abort()
      }, [api, summary.sessionId, summary.id])
      if (state.loading) return h('div', { className: 'scx-note' }, t.loading)
      if (state.error) return h('div', { className: 'scx-err' }, format(t.error, { error: state.error }))
      const record = state.value
      const usage = sumUsage(record.usage)
      return h('div', { className: 'scx-rec-body' },
        h('div', { className: 'scx-dim' }, `${record.route?.provider ?? ''}/${record.route?.model ?? ''} · ${format(t.usage, { miss: fmtTokens(usage.miss), hit: fmtTokens(usage.hit), out: fmtTokens(usage.out) })}`),
        record.error ? h('div', { className: 'scx-err' }, record.error) : null,
        (record.rounds || []).map(round => h('div', { key: round.round, style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          h('div', { className: 'scx-sub' }, `${format(t.roundTitle, { n: round.round })} · ${format(t.roundMeta, { end: t.end[round.end] ?? round.end, steps: round.steps, restarts: round.restarts, before: fmtTokens(round.before), after: fmtTokens(round.after) })}`),
          round.error ? h('div', { className: 'scx-err' }, format(t.requestError, { error: round.error })) : null,
          (round.folded || []).length > 0 ? h('div', { className: 'scx-dim' }, format(t.foldedList, { list: round.folded.map(info => `seq ${info.seq} (${fmtTokens(info.tokens)})`).join(', ') })) : null,
          (round.applied || []).length > 0 ? h('div', { className: 'scx-turn' }, h('div', { className: 'scx-turn-label' }, `${t.applied} · ${round.applied.length}`),
            round.applied.map((mark, index) => h(MarkItem, { key: index, t, mark, onOpen }))) : null,
          (round.failed || []).length > 0 ? h('div', { className: 'scx-turn' }, h('div', { className: 'scx-turn-label' }, `${t.failed} · ${round.failed.length}`),
            round.failed.map((mark, index) => h(MarkItem, { key: index, t, mark, onOpen, failed: true }))) : null,
          h('div', null, h('button', { type: 'button', className: 'scx-link', onClick: () => setDialogue(open => ({ ...open, [round.round]: !open[round.round] })) },
            dialogue[round.round] ? t.hideDialogue : t.showDialogue)),
          dialogue[round.round] ? h(Transcript, { t, entries: round.transcript || [] }) : null)))
    }

    function RecordRow({ api, t, lang, summary, showSession, onOpen }) {
      const [open, setOpen] = useState(false)
      return h('div', { className: 'scx-rec' },
        h('button', { type: 'button', className: 'scx-rec-head', 'aria-expanded': open ? 'true' : 'false', onClick: () => setOpen(!open) },
          h('span', { className: 'scx-chip', 'data-outcome': summary.outcome }, t.outcome[summary.outcome] ?? summary.outcome),
          h('div', { className: 'scx-row-main' },
            h('div', { className: 'scx-num' }, `${fmtTokens(summary.before)} → ${fmtTokens(summary.after)}`),
            h('div', { className: 'scx-dim' }, [
              fmtTime(summary.startedAt, lang),
              summary.trigger === 'manual' ? t.manual : t.auto,
              format(t.rounds, { n: summary.rounds }),
              format(t.steps, { n: summary.steps }),
              fmtDuration(summary.durationMs),
              showSession ? format(t.session, { id: String(summary.sessionId).slice(-8) }) : null,
            ].filter(Boolean).join(' · '))),
          h('span', { className: 'scx-dim' }, open ? '▾' : '▸')),
        open ? h(RecordDetail, { api, t, summary, onOpen }) : null)
    }

    function RecordList({ api, t, lang, records, showSession }) {
      const [archive, setArchive] = useState(null)
      const close = useCallback(() => setArchive(null), [])
      if (!records || records.length === 0) return h('div', { className: 'scx-note' }, t.noHistory)
      return h(React.Fragment, null,
        h('div', { className: 'scx-list' }, records.map(summary => h(RecordRow, { key: summary.id, api, t, lang, summary, showSession, onOpen: setArchive }))),
        archive ? h(ArchiveModal, { api, t, path: archive, onClose: close }) : null)
    }

    // ---------------------------------------------------------------- session panel
    function SessionPanel({ api, stores, useLocale, sessionId }) {
      const { t, lang } = useLocale()
      const { data, error, connected } = useOverview(stores, sessionId)
      const [busy, setBusy] = useState(false)
      const [actionError, setActionError] = useState(null)
      const act = async (request) => {
        setBusy(true)
        setActionError(null)
        try {
          stores.put(sessionId, await api.request(request))
        } catch (failure) {
          setActionError(errorText(failure))
        } finally {
          setBusy(false)
        }
      }
      if (!data) {
        return h('div', { className: 'scx-panel' },
          h('div', { className: 'scx-title' }, t.title),
          error ? h('div', { className: 'scx-err' }, format(t.error, { error })) : h('div', { className: 'scx-note' }, t.loading))
      }
      const state = stateOf(data)
      const policy = data.policy
      const progress = data.progress
      const tokens = data.tokens
      return h('div', { className: 'scx-panel' },
        h('div', { className: 'scx-head' },
          h('div', { className: 'scx-title' }, t.title),
          h('span', { className: 'scx-badge', 'data-state': state }, stateLabel(t, state))),
        !data.enabled ? h('div', { className: 'scx-warn' }, t.disabledNote) : null,
        error && !connected ? h('div', { className: 'scx-warn' }, t.disconnected) : null,
        h('div', { className: 'scx-card' },
          h('div', { className: 'scx-sub' }, t.context),
          policy && typeof tokens === 'number'
            ? h(React.Fragment, null,
              h('div', { className: 'scx-big' }, fmtTokens(tokens), h('small', null, `/ ${fmtTokens(policy.window)} ${t.window}`)),
              h(UsageBar, { t, tokens, policy }),
              h('div', { className: 'scx-legend' },
                h('span', { className: 'scx-key', 'data-kind': 'threshold' }, t.threshold), h('b', null, fmtTokens(policy.threshold)),
                h('span', { className: 'scx-key', 'data-kind': 'target' }, t.target), h('b', null, fmtTokens(policy.target)),
                h('span', null, t.room), h('b', null, fmtTokens((policy.roomWindow ?? policy.window) - policy.threshold)),
                h('span', null, t.basic), h('b', null, fmtTokens(policy.basicThreshold))),
              h('div', { className: tokens >= policy.threshold ? 'scx-warn' : 'scx-note' },
                tokens >= policy.threshold
                  ? format(t.overThreshold, { n: fmtTokens(tokens - policy.threshold) })
                  : format(t.toThreshold, { n: fmtTokens(policy.threshold - tokens) })),
              data.route ? h('div', { className: 'scx-dim' }, `${data.route.provider}/${data.route.model}`) : null)
            : h('div', { className: 'scx-note' }, data.live ? (data.policyError ? format(t.error, { error: data.policyError }) : t.noUsage) : t.coldNote)),
        progress ? h('div', { className: 'scx-card' },
          h('div', { className: 'scx-sub' }, t.stateBusy),
          h('div', { className: 'scx-num' },
            progress.phase === 'opening' ? t.progressOpening
              : progress.phase === 'applying' ? format(t.progressApplying, { round: progress.round, marks: progress.marks ?? 0 })
                : format(t.progress, { round: progress.round, step: progress.step ?? 0, used: fmtTokens(progress.used), window: fmtTokens(progress.window), marks: progress.marks ?? 0, projected: fmtTokens(progress.projected) })),
          progress.folded ? h('div', { className: 'scx-dim' }, format(t.folded, { n: progress.folded })) : null) : null,
        data.requested && !progress ? h('div', { className: 'scx-card' },
          h('div', { className: 'scx-row' },
            h('div', { className: 'scx-row-main' }, h('div', { className: 'scx-note' }, t.queued)),
            h('button', { type: 'button', className: 'scx-btn', disabled: busy, onClick: () => act({ action: 'curate', sessionId, cancel: true }) }, t.cancelQueued))) : null,
        data.failedAt && !progress ? h('div', { className: 'scx-warn' }, format(t.cooldown, { at: fmtTokens(data.failedAt), grow: fmtTokens(data.config.retryGrowthTokens) })) : null,
        h('div', { className: 'scx-card' },
          h('div', { className: 'scx-row' },
            h('div', { className: 'scx-row-main' }, h('div', null, t.curateNext), h('div', { className: 'scx-dim' }, t.curateNextHint)),
            h('button', { type: 'button', className: 'scx-btn', 'data-primary': 'true', disabled: busy || !data.enabled || data.busy || data.requested, onClick: () => act({ action: 'curate', sessionId }) }, t.button)),
          h('div', { className: 'scx-row' },
            h('div', { className: 'scx-row-main' }, h('div', null, t.pauseLabel), h('div', { className: 'scx-dim' }, t.pauseHint)),
            h(Switch, { checked: !!data.paused, disabled: busy || !data.enabled, label: t.pauseLabel, onChange: value => act({ action: 'session', sessionId, paused: value }) })),
          actionError ? h('div', { className: 'scx-err' }, format(t.error, { error: actionError })) : null),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          h('div', { className: 'scx-sub' }, t.history),
          h(RecordList, { api, t, lang, records: data.history })),
        h('div', { className: 'scx-dim' }, t.settingsWhere),
        h('div', { className: 'scx-dim' }, format(t.dataDir, { dir: data.dataDir })))
    }

    // ---------------------------------------------------------------- composer button
    function ComposerButton({ stores, useLocale, sessionId, openTab }) {
      const { t } = useLocale()
      const { data } = useOverview(stores, sessionId)
      const state = stateOf(data)
      let text = t.button
      let tone = state
      if (state === 'busy') text = data.progress && data.progress.round ? `${t.stateBusy} ${data.progress.round}` : t.stateBusy
      else if (state === 'queued') text = t.stateQueued
      else if (state === 'paused' || state === 'off') text = `${t.button} · ${stateLabel(t, state)}`
      else if (data && data.policy && typeof data.tokens === 'number') {
        const pct = Math.round((data.tokens / data.policy.threshold) * 100)
        text = `${t.button} ${pct}%`
        if (pct >= 90) tone = 'hot'
      }
      return h('button', {
        type: 'button', className: 'scx-trigger', 'data-state': tone, title: t.title,
        onClick: openTab,
      }, h(Glyph), text)
    }

    // ---------------------------------------------------------------- configuration page
    function fieldValue(values, key) {
      return values && values[key] !== undefined ? values[key] : DEFAULTS[key]
    }

    function ConfigFields({ t, values, draft, setDraft, user, disabled, onReset }) {
      return GROUPS.map(group => h('div', { key: group, style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h('div', { className: 'scx-group-title' }, t.group[group]),
        h('div', { className: 'scx-group' }, FIELDS.filter(field => field.group === group).map((field) => {
          const [label, description] = t.f[field.key]
          const current = field.key in draft ? draft[field.key] : fieldValue(values, field.key)
          const parsed = parseField(field, current)
          const overridden = user !== undefined && user !== null && Object.prototype.hasOwnProperty.call(user, field.key)
          const set = value => setDraft(previous => ({ ...previous, [field.key]: value }))
          let input
          if (field.type === 'boolean') {
            input = h(Switch, { checked: !!current, disabled, label, onChange: set })
          } else if (field.type === 'select') {
            input = h('select', { className: 'scx-input', value: current, disabled, onChange: event => set(event.target.value), 'aria-label': label },
              field.options.map(option => h('option', { key: option, value: option }, option)))
          } else {
            input = h('input', {
              className: 'scx-input', type: field.type === 'string' ? 'text' : 'number', value: String(current ?? ''), disabled,
              step: field.step, min: field.min, max: field.max, 'data-invalid': parsed.ok ? 'false' : 'true', 'aria-label': label,
              onChange: event => set(event.target.value),
            })
          }
          return h('div', { key: field.key, className: 'scx-field' },
            h('div', { className: 'scx-field-label' }, label, overridden ? h('span', { className: 'scx-tag' }, t.cfgOverridden) : null,
              overridden && onReset ? h('button', { type: 'button', className: 'scx-link', disabled, onClick: () => onReset(field.key) }, t.cfgReset) : null),
            h('div', { className: 'scx-field-desc' }, t === DICT.en ? `${description} (${field.key})` : `${description}（${field.key}）`),
            h('div', { className: 'scx-field-input' }, input))
        }))))
    }

    function ConfigForm({ t, form }) {
      const snap = form.state
      const [draft, setDraft] = useState({})
      const [status, setStatus] = useState(null)
      const [saving, setSaving] = useState(false)
      if (!snap || snap.status === 'loading') return h('div', { className: 'scx-note' }, t.loading)
      if (snap.status !== 'ready') return h('div', { className: 'scx-warn' }, t.cfgReadOnly)
      const values = (snap.value && snap.value.curation) || {}
      const user = snap.user && typeof snap.user === 'object' ? snap.user.curation : undefined
      const merged = {}
      const invalid = []
      for (const field of FIELDS) {
        const raw = field.key in draft ? draft[field.key] : fieldValue(values, field.key)
        const parsed = parseField(field, raw)
        if (!parsed.ok) invalid.push(t.f[field.key][0])
        merged[field.key] = parsed.ok ? parsed.value : fieldValue(values, field.key)
      }
      const changed = FIELDS.filter(field => field.key in draft && parseField(field, draft[field.key]).ok && parseField(field, draft[field.key]).value !== fieldValue(values, field.key))
      const example = examplePolicy(merged)
      const save = async () => {
        setSaving(true)
        setStatus(null)
        try {
          const ok = await form.mutate(changed.map(field => ({ op: 'set', path: ['curation', field.key], value: parseField(field, draft[field.key]).value })), snap.revision)
          if (ok) {
            setDraft({})
            setStatus({ ok: true, text: t.cfgSaved })
          } else {
            setStatus({ ok: false, text: t.cfgRefused })
          }
        } catch (error) {
          setStatus({ ok: false, text: format(t.error, { error: errorText(error) }) })
        } finally {
          setSaving(false)
        }
      }
      const reset = async (key) => {
        setSaving(true)
        setStatus(null)
        try {
          const ok = await form.mutate([{ op: 'unset', path: ['curation', key] }], snap.revision)
          setDraft(previous => { const next = { ...previous }; delete next[key]; return next })
          setStatus(ok ? { ok: true, text: t.cfgSaved } : { ok: false, text: t.cfgRefused })
        } catch (error) {
          setStatus({ ok: false, text: format(t.error, { error: errorText(error) }) })
        } finally {
          setSaving(false)
        }
      }
      return h('div', { className: 'scx-page' },
        h('div', null, h('div', { className: 'scx-title' }, t.cfgTitle), h('div', { className: 'scx-note' }, t.cfgIntro)),
        !snap.writable ? h('div', { className: 'scx-warn' }, t.cfgReadOnly) : null,
        h('div', { className: 'scx-card' }, h('div', { className: 'scx-note scx-num' }, format(t.cfgExample, { threshold: fmtTokens(example.threshold), target: fmtTokens(example.target), room: fmtTokens(example.room), basic: fmtTokens(example.basic) }))),
        h(ConfigFields, { t, values, draft, setDraft, user, disabled: saving || !snap.writable, onReset: snap.writable ? reset : undefined }),
        h('div', { className: 'scx-actions' },
          h('button', { type: 'button', className: 'scx-btn', 'data-primary': 'true', disabled: saving || !snap.writable || changed.length === 0 || invalid.length > 0, onClick: save }, saving ? t.cfgSaving : t.cfgSave),
          Object.keys(draft).length > 0 ? h('button', { type: 'button', className: 'scx-btn', disabled: saving, onClick: () => { setDraft({}); setStatus(null) } }, t.cfgDiscard) : null,
          invalid.length > 0 ? h('span', { className: 'scx-err' }, format(t.cfgInvalid, { field: invalid.join('、') })) : null,
          status ? h('span', { className: status.ok ? 'scx-note' : 'scx-err' }, status.text) : null))
    }

    function ReadOnlyConfig({ api, t }) {
      const [state, setState] = useState({ loading: true })
      useEffect(() => {
        const controller = new AbortController()
        api.request({ action: 'overview' }, controller.signal).then(value => setState({ value }), error => { if (!controller.signal.aborted) setState({ error: errorText(error) }) })
        return () => controller.abort()
      }, [api])
      return h('div', { className: 'scx-page' },
        h('div', { className: 'scx-title' }, t.cfgTitle),
        h('div', { className: 'scx-warn' }, t.cfgNoForm),
        state.loading ? h('div', { className: 'scx-note' }, t.loading)
          : state.error ? h('div', { className: 'scx-err' }, format(t.error, { error: state.error }))
            : h('pre', { className: 'scx-pre' }, JSON.stringify(state.value.config, null, 2)))
    }

    function BundlePage({ api, t, lang }) {
      const [state, setState] = useState({ loading: true })
      const load = useCallback(() => {
        const controller = new AbortController()
        setState({ loading: true })
        api.request({ action: 'history', limit: 50 }, controller.signal).then(value => setState({ value }), error => { if (!controller.signal.aborted) setState({ error: errorText(error) }) })
        return () => controller.abort()
      }, [api])
      useEffect(load, [load])
      return h('div', { className: 'scx-page' },
        h('div', { className: 'scx-note' }, t.settingsWhere),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          h('div', { className: 'scx-head' }, h('div', { className: 'scx-sub' }, t.historyAll), h('button', { type: 'button', className: 'scx-btn', onClick: load }, t.retry)),
          state.loading ? h('div', { className: 'scx-note' }, t.loading)
            : state.error ? h('div', { className: 'scx-err' }, format(t.error, { error: state.error }))
              : h(RecordList, { api, t, lang, records: state.value.records, showSession: true })))
    }

    // ---------------------------------------------------------------- plugin
    return {
      inject: ['slots', 'remote'],
      async apply(ctx) {
        ctx.effect(ensureStyle, 'self-curation: styles')
        const unmountRemote = await ctx.remote.$mount(TYPERT_REMOTE)
        ctx.effect(() => unmountRemote, 'self-curation: Remote contribution')

        const localeService = ctx.get('locale')
        const subscribeLocale = listener => (localeService && localeService.subscribe ? localeService.subscribe(listener) : () => undefined)
        const langSnapshot = () => {
          const value = localeService && localeService.getSnapshot ? localeService.getSnapshot() : undefined
          const id = (value && value.active) || navigator.language || 'en'
          return String(id).toLowerCase().startsWith('zh') ? 'zh' : 'en'
        }
        const useLocale = () => {
          const lang = useSyncExternalStore(subscribeLocale, langSnapshot, langSnapshot)
          return useMemo(() => ({ lang, t: DICT[lang] }), [lang])
        }

        ctx.inject(['remote.selfCuration'], (remoteCtx) => {
          const api = createApi(remoteCtx)
          const stores = createStores(api)

          function RowConfig(props) {
            const { t } = useLocale()
            if (props.view !== 'page') {
              const value = props.form && props.form.state && props.form.state.value && props.form.state.value.curation
              const ratio = fieldValue(value, 'roomRatio')
              const fixed = fieldValue(value, 'thresholdTokens')
              return format(t.cfgSummary, { pct: Math.round((1 - ratio) * 100), fixed: fixed > 0 ? format(t.cfgFixed, { n: fmtTokens(fixed) }) : '' })
            }
            return props.form ? h(ConfigForm, { t, form: props.form }) : h(ReadOnlyConfig, { api, t })
          }
          function BundleConfig(props) {
            const { t, lang } = useLocale()
            if (props.view !== 'page') return t.title
            return h(BundlePage, { api, t, lang })
          }

          remoteCtx.slots.inject('plugins.row.config', () => remoteCtx.slots.register({ name: 'plugins.row.config', key: `${PACKAGE}#${ROW_ID}` }, RowConfig))
          remoteCtx.slots.inject('plugins.bundle.config', () => remoteCtx.slots.register({ name: 'plugins.bundle.config', key: PACKAGE }, BundleConfig))

          const openTab = () => {
            try {
              const sidebar = ctx.get('sidebarRight')
              if (sidebar && typeof sidebar.openTab === 'function') sidebar.openTab(TAB_KIND)
            } catch {
              // no session surface is mounted
            }
          }
          function Composer(props) {
            return h(ComposerButton, { stores, useLocale, sessionId: props.sessionId, openTab })
          }
          remoteCtx.slots.inject('conversation.input.left', () => remoteCtx.slots.register({
            name: 'conversation.input.left', id: 'self-curation', order: 45, label: () => DICT[langSnapshot()].title,
          }, Composer))

          remoteCtx.inject(['sidebarRightTabs'], (tabsCtx) => {
            function Body(props) {
              return h(SessionPanel, { api, stores, useLocale, sessionId: props.sessionId })
            }
            tabsCtx.effect(() => tabsCtx.sidebarRightTabs.register({
              id: TAB_ID,
              kind: TAB_KIND,
              title: () => DICT[langSnapshot()].title,
              guide: [{ id: TAB_ID, order: 60, title: () => DICT[langSnapshot()].title, description: () => DICT[langSnapshot()].guide }],
            }), 'self-curation: sidebar tab type')
            tabsCtx.slots.inject('sidebar.right.pane.tab', () => tabsCtx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, Body))
          })
        })
      },
    }
  },
})
