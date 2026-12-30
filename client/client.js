// Browser half of @kirkchinese/dsh-self-curation.
// Plain JavaScript loaded by the Harness client module loader: React comes from the
// module table, styles use only --dsw-alias-* theme tokens, and every Host call goes
// through the authenticated Typert Remote channel (`ctx.remote.selfCuration`).
//
// Seats: a right-sidebar page ("Self-curation") for the open session, the same page
// for a conversation that has a panel of its own (a Citer topic), a composer button
// that opens the one that fits, the plugin row's configuration page (volatile
// settings written through the Host settings form), and the bundle page (recent
// curations).
window.__ModuleLoader__.load({
  id: '@kirkchinese/dsh-self-curation',
  factory(require) {
    const React = require('react')
    const {
      Button, Input, Switch, StateDot, Modal, IconLayersOutlineRegular: Layers,
      IconArchiveOutlineRegular: Archive, IconChevronDownOutlineRegular: Down,
      IconChevronRightOutlineRegular: Right, IconWarningOutlineRegular: Warning,
    } = require('@deepseek-ai/dsh-client-ui-primitives/client')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState, useSyncExternalStore } = React

    const PACKAGE = '@kirkchinese/dsh-self-curation'
    /** Replacing the package brings a new page at once, but DSH keeps the other half until it restarts. */
    const VERSION = '1.0.0-rc.12'
    const ROW_ID = 'self-curation-engine'
    const TAB_ID = PACKAGE
    const TAB_KIND = 'self-curation'
    const ASIDE_ID = `${PACKAGE}/aside`
    const ASIDE_KIND = 'self-curation-aside'
    /** The page of a conversation that is not the one on screen. The tab keeps its address over a reload. */
    const ASIDE_ADDRESS = 'dsh-resource://self-curation/'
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

    // ---------------------------------------------------------------- data
    function createApi(remoteCtx) {
      const remote = () => remoteCtx.remote[NS]
      return {
        open(sessionId) {
          remoteCtx.get('uiWorkspace')?.openSession(sessionId)
        },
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
      const empty = { data: null, error: null, connected: null }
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

    function errorText(error) {
      return error instanceof Error ? error.message : String(error)
    }

    function tokens(value) {
      if (!Number.isFinite(value)) return '—'
      if (value >= 1e6) return `${+(value / 1e6).toFixed(2)}M`
      if (value >= 1000) return `${+(value / 1000).toFixed(value >= 1e5 ? 0 : 1)}K`
      return String(Math.round(value))
    }

    function size(bytes = 0) {
      if (bytes < 1024 ** 2) return `${Math.ceil(bytes / 1024)} KB`
      return `${+(bytes / 1024 ** 2).toFixed(1)} MB`
    }

    function time(value, t) {
      if (!value || isNaN(new Date(value).getTime())) return ''
      return new Date(value).toLocaleString(t.locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    }

    const DICT = {
      zh: {
        locale: 'zh-CN', title: '自整理上下文', aside: title => `这里管的是${title ? `「${title}」` : '另一个对话'}，不是主对话。`, other: '另一个对话', guide: '查看用量、整理上下文，或对照原文还原改动。',
        button: '整理', buttonOff: '整理 · 关', used: '上下文用量', at: n => `${n} 时整理`, left: n => `还能聊约 ${n} token，之后模型会自己整理一次。`,
        retry: n => `再聊约 ${n} token，模型会再试一次。`, later: n => `再聊约 ${n} token，模型才会再次整理。`,
        due: '已到整理线，模型会在下一步开始前整理。', fallback: 'DSH 自带的压缩可能先开始。',
        about: n => `约 ${n}`, estimated: {
          replaced: '这是估算：压缩或整理之后还没发过消息。DSH 其他地方显示的用量这时通常偏高，发一条消息后就会更新。',
          model: '这是估算：换模型之后还没发过消息。不同模型对同样内容的计数不一样。',
        },
        cold: '下次发消息后，这里会显示上下文用量。', disabled: '自整理已关闭，由 DSH 自带的压缩处理。',
        disabledAlone: '自整理已关闭，DSH 自带的压缩也不会自动开始。快满时请输入 /compact。',
        automatic: '自动整理这个对话', manualOnly: '这个对话不自动整理。',
        off: n => `这个对话不自动整理。最晚用到约 ${n} 时，由 DSH 自带的压缩处理。`,
        offAlone: '这个对话不自动整理，DSH 自带的压缩也不会自动开始。快满时请手动整理。',
        subagent: '子智能体默认只手动整理。可在高级设置里开启自动整理。', follows: '子智能体对话跟随父对话，请到父对话里打开或关闭。',
        first: '模型会原样保留重要内容，概括或省略其余部分。',
        try: '先试一次', start: '整理一次', note: '可选要求，例如：保留接口细节', tooLong: '要求最多 2000 个字，请缩短后再整理。', request: '你的要求：',
        queued: '已排队，这一步结束后整理。', nextUse: '下次使用这个对话时整理。', cancel: '取消',
        working: '正在整理上下文', short: '整理中', saved: n => `已整理 ${n} 处`, applying: '正在保存改动', stop: '停止', stopping: '正在停止…',
        keep: '停止后，已整理的部分会保留。', projected: n => `预计整理后约 ${n} token`,
        modelAsked: '模型申请', notes: '整理要点', pending: '模型已申请答完这轮再整理', cancelRequest: '取消整理', editNotes: '修改要点', addNotes: '补充要点', saveNotes: '保存要点',
        ask: '申请整理', afterTurn: '答完再整理', beforeStep: '下一步前整理', declined: '未安排', inspect: '查看详情',
        notesLimit: '请写 1 到 16000 字。', staleNotes: '没能保存。请检查这次整理是否已开始。',
        requestAt: n => n ? `${n} 起可申请` : '申请不限用量', automaticAt: n => `${n} 自动整理`,
        waiting: '模型暂时还不能自己申请。加上这个功能会让它把全文重读一遍，所以等这个对话闲置一个多小时，或空闲时整理过一次之后再加。到线自动整理不受影响。',
        timeline: '存档与整理', savePoint: '存档', newPoint: '保存存档点', savedPoint: '已存档', saveOnly: '只存档，不整理',
        pointTitle: '标题', pointNotes: '要点（可选）', pointLabel: '要点', emptyPoints: '做完一段工作时，可以存下进度，稍后从这里查看原文。',
        pointKinds: { user: '手动存档', model: '模型存档', compaction: '压缩前', curation: '整理前' }, readPoint: '查看原文', noText: '这段没有文字消息。',
        pageBack: '上一页', pageNext: '下一页', older: '更早的记录', history: '最近的整理 · 所有对话', empty: '还没有整理记录。',
        manual: '手动', auto: '自动', whileIdle: '闲置时', minutes: '分钟', done: '整理完成', nothing: '这次没有需要整理的内容。', notesOnly: '要点已更新',
        stopped: '已停止', cancelled: '已取消', interrupted: '程序退出或插件关闭，整理中断', partial: '没整理到位',
        unchanged: '没有改动', kept: '保留已整理的部分', more: '对话可以继续。',
        summarized: n => `概括 ${n} 处`, dropped: n => `省略 ${n} 处`, failed: n => `另有 ${n} 处未改动。`,
        duration: s => s < 60 ? `用时 ${s} 秒` : `用时 ${Math.floor(s / 60)} 分 ${s % 60} 秒`,
        space: (used, all) => `整理过程占用 ${used}，可用 ${all}。`,
        details: '查看改动', collapse: '收起', turn: n => `第 ${n} 轮对话`, original: '原文', summary: '概括', omitted: '省略', why: '省略说明',
        roles: { user: '用户', assistant: '助手', tool: '工具结果', context: '系统注入', checkpoint: '之前的概括', system: '系统提示', developer: '工具变更' },
        compare: '对照原文', noArchive: '没有可用的存档，原文仍在对话记录里。', truncated: '原文太长，只显示开头部分。',
        restore: '还原这一处', restored: '已还原', restoredRow: '已还原一处原文。', restoreCut: '还原中断了，可以再试一次。',
        restoreTitle: '还原这段原文？',
        asUser: '原文会以一条用户消息的形式放回当前对话，取代整理后的文字。',
        reread: n => `如果缓存还在、模型和线路没变，下次请求要重新读约 ${n} token。`, noReread: '如果缓存还在、模型和线路没变，下次请求不用重读。',
        hold: '还原后会超过整理线，自动整理会等上下文再增长一些。',
        compact: '还原后会超过 DSH 的压缩线。下次发消息时，DSH 会立即概括上下文。',
        reason: { unloaded: '请先打开这个对话，发一条消息后再试。', busy: '对话正在进行，结束后就能还原。', superseded: '这段内容后来又被整理过。', missing: '找不到对应的对话记录，无法还原。', done: '已还原，无需再操作。' },
        storage: '所有对话的存档', unlimited: '不限', full: '存档已满。整理会继续，新原文只留在对话记录里。请提高上限或清空存档。',
        nothingLeft: '只剩整理记录，已经没有原文副本。',
        clear: '清空存档', clearTitle: '清空所有对话的存档？',
        loss: '所有对话的原文副本和整理过程会被删除，无法恢复。以后不能再从这里对照原文，模型也不能从存档读回。',
        remains: '对话记录不变。整理时间、改动位置等少量信息仍会占用空间。', cleared: '存档已清空，原文仍在对话记录里。',
        warning: '注意', path: '设置 → 运行增强 → 缓存与上下文',
        mode: '订阅插件可能先压缩。请将「压缩决策模式」改为「保守」。',
        idle: '订阅插件可能在闲置时压缩。请关闭「缓存到期前顺手压缩」。',
        other: name => `${name} 也会压缩上下文。请在「插件」里停用它，避免重复压缩。`,
        images: (count, used, limit) => `${count} 张图片约 ${used}，超过 ${limit}，模型可能看不到部分图片。请调高上限并保存。`,
        imagePath: '设置 → 订阅服务 → ChatGPT → 增强功能 → 请求图片上限',
        updated: '插件已更新。请重启 DSH，再刷新页面。',
        loading: '正在读取…', close: '关闭', refresh: '刷新', reconnect: '连接断开，正在重连…', unavailable: '暂时无法读取整理状态。',
        settings: '自整理设置', change: '修改设置', where: '要改设置，点下面「包含的组件」里的「自整理上下文」。', intro: '保存后对所有对话生效。',
        save: '保存', saving: '保存中…', savedConfig: '已保存', discard: '放弃修改', reset: '恢复默认',
        refused: '保存失败。请检查数值或刷新后重试。', readOnly: '当前配置只能查看。', invalid: '请检查：',
        range: (min, max) => `请输入 ${min} 到 ${max} 之间的数值。`, least: n => `请输入不小于 ${n} 的整数。`, lessMargin: '额外预留太大，没有给整理留出空间，请调小。',
        interview: '问问整理的模型', usual: '常用的几个问题', usualTopics: ['哪句说明难懂', '查了什么，查到没有', '最拿不准什么', '想做却做不到的', '上次整理留下的够不够用'],
        ask: '问', askUsual: '问常用的几个', askWhat: '想问它什么', asking: '正在等它回答…', askCost: '不问就不会发请求。每问一次，它都要把整理时的上下文重读一遍；缓存还在时便宜得多。', askClosed: '现在问不了了：只留着最近 5 次整理，重启 DSH 或关掉调试模式后也会清掉。',
        read: (all, cached, out) => `读 ${all}（缓存 ${cached}），写 ${out}`,
        advanced: '高级', example: '示例（1M 上下文）', threshold: n => `上下文用到 ${n} 时整理`,
        fixed: n => `按固定值 ${n} token 触发，优先于百分比`, limited: n => `最多留 ${n} token 给整理，优先于百分比`, actual: n => `实际在约 ${n} token 时整理。`,
        mostSpace: (n, most) => n === 1 ? `有记录的一次整理用了 ${most} token。` : `有记录的最近 ${n} 次整理最多用了 ${most} token。`,
        from: n => `按自动整理线的比例算，约 ${n} token 起可申请。`, unrestricted: '不限用量。到自动整理线的 60% 时提醒模型。',
        rooms: ['继续整理', '直接放行'],
        capacity: (room, basic) => `留给整理 ${room} token · DSH 默认压缩：${basic}`,
        noSpace: '当前设置没有为整理留出空间。', own: '对话自己的模型', custom: '指定模型', provider: '提供方 ID', model: '模型 ID',
        conversations: {
          all: ['所有对话', '不想自动整理的，在那个对话的整理面板顶部单独关。'],
          chosen: ['只整理我打开的对话', '在对话里点输入框旁的「整理」，打开面板顶部的开关。也可以输入 /curate on。'],
          none: ['关闭', '所有对话都不整理，手动也不行。压缩交给 DSH，存档点还能用。'],
        },
        times: '次', rounds: '轮',
        fields: {
          conversations: ['自动整理哪些对话'], roomRatio: ['什么时候自动整理'],
          roomLimitTokens: ['最多给整理留多少空间', '查原文、写概括要用的空间。默认最多留 100K，窗口大的模型因此可以晚一点再整理：细节留得更久，但每一步重读的也更多。选不限就按上面的百分比，整理得更早，更省 token。'],
          modelRequests: ['模型可以主动整理', '只在开着自动整理的对话里生效。关闭后，新对话不提供申请工具。'],
          idleCuration: ['闲置时先整理', n => `闲置满 ${n} 分钟、上下文又很大时，先整理一次。之后接着聊就不用重读全文；如果不再聊，这次就白花了。`],
          idleRatio: ['上下文到多大才整理', (p, n) => `自动整理线的 ${p}%，约 ${n} token。`],
          idleMinutes: ['闲置多久后整理', '从最后一次请求开始计时。重启后不补做。'],
          requestRatio: ['模型可以从多少开始申请'], roomFull: ['整理空间用完时', '两种方式都保留已做的改动。继续整理会清掉整理时的往来；直接放行会回到对话。'],
          archiveLimitMB: ['存档空间上限', '所有对话共用，0 表示不限。'], model: ['整理用的模型', '默认沿用对话的模型和缓存。'],
          thresholdTokens: ['固定整理线', '设为 0 时由百分比和预留上限决定。'], subagents: ['自动整理子智能体对话', '跟随父对话：父对话自动整理时才整理。'], archive: ['存档原文', '关闭后，新原文只保留在对话记录里。'],
          debug: ['调试模式', '留着最近 5 次整理时的上下文，可以回头问那个模型：哪里难懂，什么没做成。有人问才发请求；重启 DSH 后清掉。'],
          protectTailTokens: ['另外保留最近多少内容', '最新的提问、最后的答复和还没读过的工具结果默认保留，单条特别长的消息除外。'],
          segmentTokens: ['长对话分段大小', '把过长的一轮对话分成小段，便于单独整理。'], minRoomRatio: ['空间不足时折叠长消息', '剩余空间低于窗口的这个比例，而且不到预留的三分之一时，模型先看首尾，按需读全文。'],
          maxRounds: ['最多整理几轮', '一轮没整理完，先保留已做的改动再继续。'], maxSteps: ['每轮最多请求模型几次'],
          maxRestarts: ['每轮最多腾出几次空间', '空间用完时清除整理过程，保留已做的改动。'], maxOutputTokens: ['每次请求的输出上限'],
          retryGrowthTokens: ['再增加多少才整理', '整理后等上下文增长再自动整理或接受模型申请。手动整理不受影响。'], safetyMarginTokens: ['额外预留空间', '至少提前这么多开始整理，避免达到输入上限。'],
          dataDir: ['数据目录', '留空使用 DSH 默认位置。改目录不会搬走旧记录。'],
        },
      },
      en: {
        locale: 'en-US', title: 'Self-curation', aside: title => `This page belongs to ${title ? `“${title}”` : 'another conversation'}, not to the main one.`, other: 'another conversation', guide: 'Check context usage, curate now, or review and restore passages.',
        button: 'Curate', buttonOff: 'Curate · off', used: 'Context used', at: n => `Curate at ${n}`, left: n => `About ${n} tokens left before the model curates this conversation.`,
        retry: n => `The model will try again after about ${n} more tokens.`, later: n => `Automatic curation will wait for about ${n} more tokens.`,
        due: 'The model will curate before the next step.', fallback: ' DSH may compact the context first.',
        about: n => `~${n}`, estimated: {
          replaced: 'Estimated: no message has been sent since the compaction or curation. The usage DSH shows elsewhere is usually too high until you send one.',
          model: 'Estimated: no message has been sent to this model yet. Models count the same content differently.',
        },
        cold: 'Usage will appear after your next message.', disabled: 'Self-curation is off. DSH handles compaction.',
        disabledAlone: 'Self-curation is off, and DSH will not compact by itself either. Type /compact before the conversation fills up.',
        automatic: 'Auto-curate this conversation', manualOnly: 'This conversation is not curated automatically.',
        off: n => `This conversation is not curated automatically. DSH will compact it at about ${n} tokens at the latest.`,
        offAlone: 'This conversation is not curated automatically, and DSH will not compact it either. Curate it yourself before it fills up.',
        subagent: 'Subagents only curate on request. Enable automatic curation in Advanced.', follows: 'A subagent goes along with the conversation that started it. Turn it on or off there.',
        first: 'The model keeps important details as written and summarizes or omits the rest.',
        try: 'Try it now', start: 'Curate now', note: 'Optional, e.g. keep API details', tooLong: 'Shorten your request to 2,000 characters or fewer.', request: 'Your request: ',
        queued: 'Queued for the end of this step.', nextUse: 'Queued for the next time you use this conversation.', cancel: 'Cancel',
        working: 'Curating context', short: 'Curating', saved: n => `${n} ${n === 1 ? 'change' : 'changes'}`, applying: 'Saving changes', stop: 'Stop', stopping: 'Stopping…',
        keep: 'Stopping keeps changes made so far.', projected: n => `Estimated size: ${n} tokens`,
        modelAsked: 'Model request', notes: 'Curation notes', pending: 'The model requested curation after this turn', cancelRequest: 'Cancel curation', editNotes: 'Edit notes', addNotes: 'Add notes', saveNotes: 'Save notes',
        ask: 'Request curation', afterTurn: 'After this turn', beforeStep: 'Before the next step', declined: 'Not scheduled', inspect: 'Inspect',
        notesLimit: 'Enter 1 to 16,000 characters.', staleNotes: 'Could not save. Check whether curation has already started.',
        requestAt: n => n ? `Requests from ${n}` : 'No request minimum', automaticAt: n => `Automatic at ${n}`,
        waiting: 'The model can’t request curation yet. Adding the tool now would make it reread the whole conversation. It will get the tool after a little over an hour of inactivity or a curation while idle. Automatic curation still works.',
        timeline: 'Checkpoints and curations', savePoint: 'Save', newPoint: 'Save checkpoint', savedPoint: 'Checkpoint saved', saveOnly: 'Save only, without curating',
        pointTitle: 'Title', pointNotes: 'Notes (optional)', pointLabel: 'Notes', emptyPoints: 'Save your progress at a milestone, then return here to read the originals.',
        pointKinds: { user: 'Manual checkpoint', model: 'Model checkpoint', compaction: 'Before compaction', curation: 'Before curation' }, readPoint: 'Read originals', noText: 'No text messages in this passage.',
        pageBack: 'Previous page', pageNext: 'Next page', older: 'Older entries', history: 'Recent curations · All conversations', empty: 'No curations yet.',
        manual: 'Manual', auto: 'Automatic', whileIdle: 'While idle', minutes: 'min', done: 'Curated', nothing: 'Nothing needed curating this time.', notesOnly: 'Notes renewed',
        stopped: 'Stopped', cancelled: 'Cancelled', interrupted: 'DSH or the plugin stopped during curation', partial: 'Curation incomplete',
        unchanged: 'No changes', kept: 'Changes kept', more: 'You can keep chatting.',
        summarized: n => `${n} summarized`, dropped: n => `${n} omitted`, failed: n => `Could not apply ${n} more.`, duration: s => s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`,
        space: (used, all) => `The curation itself used ${used} of ${all} available.`,
        details: 'Review changes', collapse: 'Collapse', turn: n => `Turn ${n}`, original: 'Original', summary: 'Summary', omitted: 'Omitted', why: 'Reason for omission',
        roles: { user: 'User', assistant: 'Assistant', tool: 'Tool result', context: 'Added by the system', checkpoint: 'Earlier summary', system: 'System prompt', developer: 'Tool update' },
        compare: 'Compare with original', noArchive: 'No archive available. The original is still in the conversation log.', truncated: 'Showing only the beginning of this long original.',
        restore: 'Restore this passage', restored: 'Restored', restoredRow: 'One passage was restored.', restoreCut: 'The restore was cut off. You can try again.',
        restoreTitle: 'Restore this passage?',
        asUser: 'The original text will replace the curated passage as one user message in this conversation.',
        reread: n => `If the cache is still available and the model and provider stay the same, the next request will reread about ${n} tokens.`,
        noReread: 'If the cache is still available and the model and provider stay the same, nothing needs to be reread.',
        hold: 'This exceeds the curation threshold. Automatic curation will wait for more messages.',
        compact: 'This exceeds the DSH compaction threshold. DSH will summarize the context on your next message.',
        reason: { unloaded: 'Open this conversation and send a message first.', busy: 'This conversation is still running. You can restore once it has finished.', superseded: 'This passage has been curated again.', missing: 'The original conversation record is unavailable.', done: 'Already restored.' },
        storage: 'Archives · All conversations', unlimited: 'Unlimited', full: 'Archives are full. Curation continues, but new originals stay only in the conversation log. Increase the limit or clear archives.',
        nothingLeft: 'Only curation records are left, no copies of the originals.',
        clear: 'Clear archives', clearTitle: 'Clear archives for all conversations?',
        loss: 'This permanently deletes archived originals and curation transcripts. You will lose comparisons here and the model will lose access to those copies.',
        remains: 'Conversation logs stay intact. Dates and change locations will still take up some space.', cleared: 'Archive cleared. Originals remain in the conversation log.',
        warning: 'Attention', path: 'Settings → Agent runtime → Cache and context',
        mode: 'The subscription plugin may compact first. Set Compaction decision mode to Conservative.',
        idle: 'The subscription plugin may compact while idle. Turn off Compact before cache expires.',
        other: name => `${name} also compacts context. Disable it in Plugins to avoid duplicate compaction.`,
        images: (count, used, limit) => `${count} images use about ${used}, exceeding ${limit}. The model may miss images. Raise the limit and save.`,
        imagePath: 'Settings → Subscriptions → ChatGPT → Enhancements → Request image limit',
        updated: 'The plugin was updated. Restart DSH, then reload this page.',
        loading: 'Loading…', close: 'Close', refresh: 'Refresh', reconnect: 'Connection lost. Reconnecting…', unavailable: 'Curation status is unavailable.',
        settings: 'Self-curation settings', change: 'Change settings', where: 'To change settings, select Self-curation under Components below.', intro: 'Applies to all conversations when saved.',
        save: 'Save', saving: 'Saving…', savedConfig: 'Saved', discard: 'Discard changes', reset: 'Reset', refused: 'Could not save. Check the values or refresh and try again.',
        readOnly: 'These settings are read-only.', invalid: 'Check: ',
        range: (min, max) => `Enter a value from ${min} to ${max}.`, least: n => `Enter a whole number of at least ${n}.`, lessMargin: 'This leaves no room for curation. Enter a smaller value.',
        interview: 'Ask the model that curated', usual: 'The usual questions', usualTopics: ['what was hard to follow', 'what it looked up, and whether it found it', 'what it was least sure about', 'what it wanted to do and couldn’t', 'whether the last curation had left enough'],
        ask: 'Ask', askUsual: 'Ask the usual questions', askWhat: 'What do you want to ask?', asking: 'Waiting for its answer…', askCost: 'Nothing is sent unless you ask. For every question it rereads the context it had during the curation, which costs much less while the cache is alive.', askClosed: 'It can’t be asked any more: only the last five curations are kept for that, until DSH restarts or debug mode is turned off.',
        read: (all, cached, out) => `${all} read (${cached} cached), ${out} written`,
        advanced: 'Advanced', example: 'Example (1M context)', threshold: n => `Curate at ${n} of context`,
        fixed: n => `Fixed trigger of ${n} tokens overrides this percentage`, limited: n => `The limit of ${n} tokens for curation overrides this percentage`, actual: n => `Curation starts at about ${n} tokens.`,
        mostSpace: (n, most) => n === 1 ? ` The one curation on record used ${most} tokens.` : ` The last ${n} curations on record used at most ${most} tokens.`,
        from: n => `A share of the automatic threshold. Requests start at about ${n} tokens.`, unrestricted: 'No minimum. Remind the model at 60% of the automatic threshold.',
        rooms: ['Continue curating', 'Return to chat'],
        capacity: (room, basic) => `${room} tokens for curation · DSH compaction: ${basic}`,
        noSpace: 'These settings leave no room for curation.', own: 'Conversation model', custom: 'Custom model', provider: 'Provider ID', model: 'Model ID',
        conversations: {
          all: ['All conversations', 'To leave one out, turn it off at the top of its Curate panel.'],
          chosen: ['Only the ones I turn on', 'To turn one on, select Curate next to the message box and use the switch at the top of the panel, or type /curate on.'],
          none: ['Off', 'No conversation is curated, not even by hand. Compaction is left to DSH; checkpoints still work.'],
        },
        times: 'times', rounds: 'rounds',
        fields: {
          conversations: ['Curate automatically'], roomRatio: ['When to curate automatically'],
          roomLimitTokens: ['Most space to keep for curation', 'For looking up originals and writing summaries. At most 100K by default, so that curation starts later in large windows: details stay longer, but every step rereads more. With Unlimited the percentage above decides: curation starts earlier and takes fewer tokens.'],
          modelRequests: ['Let the model request curation', 'Only in conversations with automatic curation on. Turn this off to omit the tool from new conversations.'],
          idleCuration: ['Curate while idle', n => `After ${n} minutes of inactivity, curate a large context once. That saves rereading the full conversation when you return. If you don’t return, the extra call is wasted.`],
          idleRatio: ['Minimum context size', (p, n) => `${p}% of the automatic threshold, about ${n} tokens.`],
          idleMinutes: ['Idle delay', 'Measured from the last request. Missed runs are not made up after a restart.'],
          requestRatio: ['When the model can ask'], roomFull: ['When curation space runs out', 'Both keep changes. Continue clears the working dialogue; return goes straight back to chat.'],
          archiveLimitMB: ['Archive limit', 'Shared across conversations. Set to 0 for no limit.'], model: ['Curation model', 'Use the same model by default to reuse cached context.'],
          thresholdTokens: ['Fixed trigger', 'Set to 0 to go by the percentage and the space limit.'], subagents: ['Auto-curate subagent conversations', 'Only when the conversation that started them is curated automatically.'], archive: ['Archive originals', 'When off, new originals stay only in the conversation log.'],
          debug: ['Debug mode', 'Keeps what the model had in front of it during the last five curations, so that you can ask it how they went: what was hard to follow, what it couldn’t do. Nothing is sent unless somebody asks. Gone when DSH restarts.'],
          protectTailTokens: ['Extra recent content to keep', 'The latest question, the last answer and unread tool results are kept by default, except for unusually large messages.'],
          segmentTokens: ['Passage size', 'Split long turns into passages the model can curate individually.'], minRoomRatio: ['Fold long messages', 'When less than this share of the window is free, and less than a third of the space kept for curation, show the ends first. The model can read more on demand.'],
          maxRounds: ['Maximum rounds', 'Keep changes between rounds of an unfinished curation.'], maxSteps: ['Model calls per round'],
          maxRestarts: ['Maximum resets per round', 'If space runs out, discard working notes but keep changes.'], maxOutputTokens: ['Output limit per call'],
          retryGrowthTokens: ['Growth before curating again', 'Wait for this much growth before automatic or model-requested curation. Manual curation is always available.'], safetyMarginTokens: ['Extra headroom', 'Start at least this far below the input limit.'],
          dataDir: ['Data directory', 'Leave empty for the DSH default. Existing records do not move.'],
        },
      },
    }

    // DSH makes a chat item of every command. Those that show nothing here (`switched`, `engineCommand`) leave no gap either.
    function ensureStyle() {
      const style = document.createElement('style')
      style.dataset.plugin = PACKAGE
      style.textContent = `
.scx-panel,.scx-page,.scx-chat,.scx-dialog{color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size,14px);line-height:1.55;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.scx-panel{box-sizing:border-box;height:100%;overflow:auto;padding:2px 20px 24px;container-type:inline-size}
.scx-section{display:grid;gap:12px;grid-template-columns:minmax(0,1fr);padding:18px 0}
.scx-section+.scx-section,.scx-entry+.scx-entry,.scx-field+.scx-field{border-top:1px solid var(--dsw-alias-border-l1)}
.scx-row,.scx-between,.scx-inline{display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px}
.scx-between{justify-content:space-between}
.scx-inline{gap:6px}
.scx-stack{display:grid;grid-template-columns:minmax(0,1fr);gap:8px}
.scx-label{font-weight:550}
.scx-note,.scx-chat{color:var(--dsw-alias-label-secondary);font-size:var(--dsh-content-font-size-secondary,13px)}
.scx-error{color:var(--dsw-alias-state-error-primary)}
.scx-warn{color:var(--dsw-alias-state-warn-primary)}
.scx-usage{display:flex;gap:6px;align-items:baseline;flex-wrap:wrap}
.scx-usage strong{font-size:1.75em;line-height:1.18;font-weight:550}
.scx-bar{position:relative;height:7px;background:var(--dsw-alias-interactive-bg-active);border-radius:8px;margin:4px 0}
.scx-fill{height:100%;border-radius:inherit;background:var(--dsw-alias-link)}
.scx-tick{position:absolute;top:-3px;height:13px;width:2px;background:var(--dsw-alias-label-primary);border-radius:1px}
.scx-key{display:inline-block;background:var(--dsw-alias-label-primary);width:3px;height:11px;border-radius:2px}
.scx-tick[data-line=request],.scx-key[data-line=request]{background:var(--dsw-alias-state-warn-primary);width:3px}
.scx-notes{font:inherit;color:inherit;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);padding:8px;resize:vertical;width:100%;box-sizing:border-box;min-height:7em}
.scx-box,.scx-warning{padding:12px 14px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-interactive-bg-hover)}
.scx-warning{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 8%,transparent);font-size:var(--dsh-content-font-size-secondary,13px)}
.scx-warning .scx-note{margin-top:4px;font-size:.94em}
.scx-box>.scx-stack+.scx-note{margin-top:10px}
.scx-link,.scx-disclosure,.scx-trigger{font:inherit;line-height:inherit;color:inherit;background:none;border:0;padding:0;text-align:start;cursor:pointer;border-radius:var(--dsw-radius-sm)}
.scx-link{color:color-mix(in srgb,var(--dsw-alias-link) 78%,var(--dsw-alias-label-primary));font-size:var(--dsh-content-font-size-secondary,13px)}
.scx-link:hover{text-decoration:underline}
.scx-disclosure,.scx-trigger{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%}
.scx-disclosure{padding:4px 0;overflow-wrap:anywhere;white-space:pre-line}
.scx-disclosure:hover,.scx-trigger:hover{color:var(--dsw-alias-label-primary)}
.scx-disclosure svg,.scx-trigger svg{flex:none}
.scx-trigger{height:28px;padding:0 8px;font-size:13px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.scx-trigger:hover{background:var(--dsw-alias-interactive-bg-hover)}
.scx-trigger[data-state=busy]{color:var(--dsw-alias-link)}
.scx-trigger[data-state=hot]{color:var(--dsw-alias-state-warn-primary)}
.scx-chat{padding:2px 0;width:100%;box-sizing:border-box}
[data-chat-node-key*=commandswitch-],[data-chat-node-key*=commandsave-],[data-chat-node-key*=commandcurate-]{margin-top:0!important}
.scx-result{display:flex;align-items:center;flex-wrap:wrap;gap:4px 12px}
.scx-result>.scx-disclosure{flex:0 1 auto}
.scx-summary{gap:2px;flex:1}
.scx-panel .scx-disclosure{width:100%}
.scx-panel .scx-disclosure>span:first-child{align-self:flex-start;margin-top:6px;flex:none}
.scx-result .scx-inline{flex-wrap:nowrap}
.scx-entry{padding:12px 0}
.scx-timeline{border-inline-start:1px solid var(--dsw-alias-border-l1);margin-inline-start:4px;padding-inline-start:15px;display:grid;gap:18px;grid-template-columns:minmax(0,1fr)}
.scx-point{position:relative;gap:5px}
.scx-point:before{content:'';position:absolute;inset-inline-start:-20px;top:6px;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary);outline:2px solid var(--dsw-alias-bg-primary)}
.scx-point[data-kind=curation]:before{background:var(--dsw-alias-label-primary)}
.scx-originals .scx-passage{max-height:55vh}
.scx-passage{white-space:pre-wrap;max-height:14em;overflow:auto}
.scx-pending .scx-passage{max-height:13.2em}
.scx-message+.scx-message{margin-top:1em}
.scx-compare{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(270px,100%),1fr));gap:16px}
.scx-compare>.scx-stack{align-content:start}
.scx-compare .scx-passage{max-height:50vh;background:var(--dsw-alias-interactive-bg-hover);padding:12px;border-radius:var(--dsw-radius-sm)}
.scx-dialog[role=dialog]{width:min(460px,100%);max-height:100%}
.scx-dialog.scx-wide[role=dialog]{width:min(920px,100%)}
.scx-scroll{overflow:auto}
.scx-page{container-type:inline-size;display:grid;grid-template-columns:minmax(0,1fr);gap:14px}
.scx-group{padding:0 16px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md)}
.scx-field{display:flex;justify-content:space-between;gap:12px;align-items:center;padding:14px 0}
.scx-field .scx-inline{flex-wrap:nowrap}
.scx-field>.scx-stack{gap:3px}
.scx-field input{min-width:0}
.scx-number{width:108px}
.scx-field select{background:var(--dsw-alias-bg-layer-1);color:inherit;border:1px solid var(--dsw-alias-border-l2);padding:7px 9px;border-radius:var(--dsw-radius-sm);font:inherit;max-width:100%}
.scx-controls{flex:none;max-width:100%;display:grid;justify-items:end;gap:6px}
.scx-panel summary,.scx-page summary{cursor:pointer}
.scx-panel details[open]>summary,.scx-page details[open]>summary{margin-bottom:10px}
@container(max-width:460px){.scx-field:not([data-toggle=true]){align-items:start;flex-direction:column}.scx-controls{justify-items:start}}
@container(max-width:310px){.scx-section{padding:14px 0;gap:10px}.scx-usage strong{font-size:1.5em}.scx-box,.scx-warning{padding:10px}}
`
      document.head.appendChild(style)
      return () => style.remove()
    }

    const div = (className, ...children) => h('div', { className }, ...children)
    const note = (...children) => div('scx-note', ...children)
    /** Text that scrolls on its own can be reached and scrolled with the keyboard. */
    const passage = (label, ...children) => h('div', { className: 'scx-passage', role: 'region', 'aria-label': label, tabIndex: 0 }, ...children)
    const link = (text, onClick) => h('button', { type: 'button', className: 'scx-link', onClick }, text)
    const icon = (Icon, size = 16) => h(Icon, { size, 'aria-hidden': true })
    const delta = (from, to) => `${tokens(from)} → ${tokens(to)}`

    // Abort on close or session change; never show the previous passage while a new one loads.
    function useRequest(api, request, revision) {
      const [result, setResult] = useState({})
      const key = JSON.stringify({ request, revision })
      useEffect(() => {
        const controller = new AbortController()
        api.request(JSON.parse(key).request, controller.signal).then(
          value => setResult({ key, value }),
          error => { if (!controller.signal.aborted) setResult({ key, error: errorText(error) }) })
        return () => controller.abort()
      }, [api, key])
      return result.key === key ? result : {}
    }

    function useAction() {
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      async function run(work) {
        setBusy(true)
        setError('')
        try { await work() } catch (failure) { setError(errorText(failure)) } finally { setBusy(false) }
      }
      return { busy, run, error: error && h('div', { role: 'alert', className: 'scx-error' }, error) }
    }

    function Progress({ app, t, sessionId, progress: p, chat }) {
      const { busy, run, error } = useAction()
      const stop = () => run(async () => app.stores.put(sessionId, await app.api.request({ action: 'stop', sessionId })))
      const status = p.stopping ? t.stopping : p.phase === 'applying' ? t.applying : t.working
      return div(chat ? 'scx-row' : 'scx-stack scx-box',
        div(chat ? 'scx-row' : 'scx-between',
          h('span', { className: 'scx-inline', role: 'status' }, h(StateDot, { state: 'ongoing' }),
            [status, p.marks > 0 && t.saved(p.marks)].filter(Boolean).join(' · ')),
          h(Button, { variant: 'outline', size: 'sm', onClick: stop, disabled: busy || p.stopping }, t.stop)),
        !chat && p.projected != null && note(t.projected(tokens(p.projected))),
        !chat && p.note && note(t.request, p.note), note(t.keep), error)
    }

    function Confirm({ t, title, confirm, onClose, onConfirm, warning, children }) {
      const { busy, run, error } = useAction()
      return h(Modal, {
        open: true, title, tone: warning ? 'warning' : undefined, closeLabel: t.close,
        className: 'scx-dialog', contentClassName: 'scx-scroll', onClose: () => { if (!busy) onClose() },
        footer: h(React.Fragment, null,
          h(Button, { disabled: busy, onClick: onClose, 'data-modal-autofocus': true }, confirm ? t.cancel : t.close),
          confirm && h(Button, { variant: 'primary', disabled: busy, onClick: () => run(onConfirm) }, confirm)),
      }, div('scx-stack', children, error))
    }

    function RestoreDialog({ app, t, summary, mark, onClose, onRestored }) {
      const { sessionId, id } = summary
      const params = { sessionId, id, mark }
      const [attempt, setAttempt] = useState(0)
      const { value, error } = useRequest(app.api, { action: 'restore-preview', ...params }, attempt)
      const last = useRef()
      if (value) last.current = value
      const preview = last.current
      // A conversation comes to rest by itself. Look again, so that nobody has to close this and come back.
      useEffect(() => {
        if (value?.reason !== 'busy') return
        const timer = setTimeout(() => setAttempt(attempt + 1), 1000)
        return () => clearTimeout(timer)
      }, [value])
      const restore = async () => {
        const result = await app.api.request({ action: 'restore', ...params })
        if (!result.sessionId) throw new Error(t.reason[result.reason] ?? t.reason.missing)
        onClose()
        onRestored?.()
        // Do not let an overview failure invite a second restore after a successful write.
        app.api.request({ action: 'overview', sessionId }).then(data => app.stores.put(sessionId, data), () => {})
      }
      const warning = preview?.overCompaction ? t.compact : preview?.overThreshold ? t.hold : null
      return h(Confirm, { t, title: t.restoreTitle, warning: !!warning, onClose,
        confirm: preview?.possible && t.restore, onConfirm: restore },
        error ? div('scx-error', error) : !preview ? note(t.loading) : !preview.possible ? t.reason[preview.reason] ?? t.reason.missing :
          h(React.Fragment, null,
            div('', t.asUser),
            div('scx-label', `${delta(preview.tokensNow, preview.tokensAfter)} tokens`),
            note(preview.rereadTokens > 0 ? t.reread(tokens(preview.rereadTokens)) : t.noReread), warning && div('scx-warning', warning)))
    }

    function Original({ app, t, mark, onClose }) {
      const { value, error } = useRequest(app.api, { action: 'archive', path: mark.archive })
      return h(Modal, { open: true, title: t.compare, closeLabel: t.close, onClose, className: 'scx-dialog scx-wide', contentClassName: 'scx-scroll' },
        div('scx-compare',
          div('scx-stack', div('scx-label', t.original),
            error ? note(t.noArchive) : !value ? note(t.loading) : passage(t.original, value.messages.map(({ role, text }, index) =>
              h('div', { key: index, className: 'scx-message' }, note(t.roles[role]), text))), value?.truncated && note(t.truncated)),
          div('scx-stack', div('scx-label', mark.action !== 'drop' ? t.summary : t.why), passage(mark.action !== 'drop' ? t.summary : t.why, mark.text || t.omitted))))
    }

    function Passage({ app, t, summary, mark, index, onRestored }) {
      const [dialog, setDialog] = useState(null)
      const close = () => setDialog(null)
      const { firstTurn, lastTurn, from, opening } = mark.origin ?? {}
      const turn = firstTurn && t.turn(lastTurn > firstTurn ? `${firstTurn}–${lastTurn}` : firstTurn)
      const archived = mark.archive && !summary.cleared
      return div('scx-entry scx-stack',
        div('scx-between', div('scx-label', [turn, time(from, t)].filter(Boolean).join(' · ')), note(delta(mark.ownRange ?? mark.rangeTokens, mark.ownTokens ?? mark.replacementTokens))),
        opening && note(opening),
        !summary.cleared && div('scx-passage', h('span', { className: 'scx-label' }, mark.action !== 'drop' ? t.summary : t.omitted), mark.text && ` · ${mark.text}`),
        mark.facts && note(mark.facts),
        !archived && !summary.cleared && note(t.noArchive),
        div('scx-row', archived ? link(t.compare, () => setDialog('compare')) : mark.replacementSeq != null && link(t.readPoint, () => setDialog('originals')),
          mark.restored ? note(t.restored) : link(t.restore, () => setDialog('restore'))),
        dialog === 'compare' && h(Original, { app, t, mark, onClose: close }),
        dialog === 'originals' && h(LogOriginals, { app, t, sessionId: summary.sessionId, seq: mark.replacementSeq, close }),
        dialog === 'restore' && h(RestoreDialog, { app, t, summary, mark: index, onClose: close, onRestored }))
    }

    function Changes({ app, t, summary, onRestored }) {
      const { value, error } = useRequest(app.api, { action: 'record', sessionId: summary.sessionId, id: summary.id })
      if (!value) return error ? div('scx-error', error) : note(t.loading)
      // The restore API indexes writes, not their chronological display order.
      const entries = value.rounds.flatMap(round => round.applied ?? []).map((mark, index) => ({ mark, index }))
      entries.sort((a, b) => a.mark.spanLow - b.mark.spanLow)
      return div('scx-box',
        value.note && note(t.request, value.note), value.cleared && note(t.cleared),
        value.notes && div('scx-stack', div('scx-label', t.notes), passage(t.notes, value.notes)),
        summary.failed > 0 && note(t.failed(summary.failed)),
        entries.map(({ mark, index }) => h(Passage, { key: index, app, t, summary: value, mark, index, onRestored })),
        summary.spaceUsed > 0 && note(t.space(tokens(summary.spaceUsed), tokens(summary.space))))
    }

    /** Debug mode: what the model that curated says about it, and more questions to it. */
    function Interview({ app, t, summary }) {
      const { sessionId, id } = summary
      // The list on the plugin page is read once. What is new since then comes from the conversation.
      const { data } = useOverview(app.stores, sessionId)
      const s = data?.history.find(item => item.id === id) ?? summary
      const { value } = useRequest(app.api, { action: 'record', sessionId, id }, s.asked)
      const [question, setQuestion] = useState('')
      const action = useAction()
      // What is there stays while the next answer is fetched.
      const known = useRef([])
      if (value) known.current = value.interview ?? []
      /** Without words of one's own, the usual questions. */
      const ask = words => action.run(async () => {
        await app.api.request({ action: 'ask', sessionId, id, question: words })
        if (words) setQuestion('')
      })
      const topics = n => t.usualTopics.slice(0, n).map((topic, i) => `${i + 1} ${topic}`).join(' · ')
      const cost = ({ usage: u, durationMs }) => u && note([t.read(tokens((u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0)), tokens(u.cacheReadTokens ?? 0), tokens(u.outputTokens ?? 0)),
        t.duration(Math.max(1, Math.round((durationMs ?? 0) / 1000)))].join(' · '))
      return div('scx-box scx-stack', div('scx-label', t.interview),
        known.current.map(({ usual, question: asked, answer, error, ...rest }, index) => h('div', { key: index, className: 'scx-stack' },
          usual ? div('', div('scx-label', t.usual), note(topics(/^5\. /m.test(asked) ? 5 : 4))) : div('scx-label', asked),
          answer ? passage(t.interview, answer) : div('scx-error', error), cost(rest))),
        s.asking && div('scx-inline', h(StateDot, { state: 'ongoing' }), t.asking),
        s.open ? h(React.Fragment, null,
          div('scx-row', h(Input, { value: question, placeholder: t.askWhat, 'aria-label': t.askWhat, disabled: action.busy, onChange: e => setQuestion(e.target.value) }),
            h(Button, { size: 'sm', variant: 'outline', disabled: action.busy || s.asking || !question.trim(), onClick: () => ask(question.trim()) }, t.ask),
            !known.current.some(({ usual }) => usual) && h(Button, { size: 'sm', variant: 'outline', disabled: action.busy || s.asking, title: topics(5), onClick: () => ask() }, t.askUsual)), note(t.askCost)) : note(t.askClosed),
        action.error)
    }

    function RecordRow({ app, t, summary: s, chat, onRestored, point }) {
      const [open, setOpen] = useState(false)
      const toggle = useRef(null)
      // The button that was pressed is gone after a restore.
      const restored = () => { setTimeout(() => toggle.current?.focus()); onRestored?.() }
      const changed = s.summarized + s.dropped > 0
      const notesOnly = !changed && s.notesChanged
      const nothing = !changed && !notesOnly && ['done', 'nothing-curatable'].includes(s.outcome)
      const partial = ['error', 'gave-up', 'no-room'].includes(s.outcome)
      const title = nothing ? t.nothing : notesOnly && s.outcome === 'done' ? t.notesOnly : partial ? t.partial : (t[s.outcome] ?? t.done)
      const details = changed ? [delta(s.before, s.after), s.summarized > 0 && t.summarized(s.summarized),
        s.dropped > 0 && t.dropped(s.dropped), t.duration(Math.max(1, Math.round(s.durationMs / 1000)))] : notesOnly ? s.outcome !== 'done' && [t.notesOnly] : !nothing && [t.unchanged]
      const kept = changed && ['stopped', 'cancelled', 'interrupted'].includes(s.outcome) && t.kept
      const text = [title, kept, ...(details || []), partial && t.more].filter(Boolean).join(' · ')
      const label = !chat && changed ? h('span', { className: 'scx-stack scx-summary' },
        h('span', { className: 'scx-label' }, `${title} · ${details[0]}`),
        h('span', { className: 'scx-note' }, [...details.slice(1), kept, partial && t.more].filter(Boolean).join(' · '))) : text
      const status = partial || s.outcome === 'interrupted' ? 'warning' : s.outcome === 'done' && changed ? 'done' : 'idle'
      return div(chat ? 'scx-chat scx-stack' : 'scx-stack',
        !chat && div('scx-between', note([point && `#${point.number}`, time(s.startedAt, t), s.trigger === 'model' ? t.modelAsked : s.trigger === 'manual' ? t.manual : s.trigger === 'idle' ? t.whileIdle : t.auto].filter(Boolean).join(' · '))),
        div('scx-result',
          changed || s.notes || point ? h('button', { ref: toggle, className: 'scx-disclosure', type: 'button', title: open ? t.collapse : changed ? t.details : t.notes, 'aria-expanded': open, onClick: () => setOpen(!open) },
            h(StateDot, { state: status }), label, icon(open ? Down : Right, 14)) : div('scx-inline', h(StateDot, { state: status }), text)),
        point?.opening && note(point.opening),
        open && point && h(PointDetails, { app, t, sessionId: s.sessionId, point, omitNotes: !!s.notes }),
        open && h(Changes, { key: `${s.cleared}:${s.restored}`, app, t, summary: s, onRestored: restored }),
        open && !s.cleared && (s.open || s.asking || s.asked > 0) && h(Interview, { app, t, summary: s }))
    }

    function nextTrigger(data) {
      if (!data?.automatic || !data.policy) return null
      return Math.max(data.policy.threshold, data.holdUntil ?? 0)
    }

    /** Who keeps this conversation from filling up, and how full it is. */
    function Usage({ app, t, sessionId, data }) {
      const { busy, run, error } = useAction()
      const { policy, tokens: used, progress, history, enabled, subagent } = data
      const choose = automatic => run(async () => app.stores.put(sessionId, await app.api.request({ action: 'session', sessionId, automatic })))
      const next = nextTrigger(data)
      const known = policy && Number.isFinite(used)
      const active = known && next && !progress && !data.requested
      const showRequests = !!next && !subagent && data.config.modelRequests
      const lines = next ? [
        ...(showRequests ? [['request', policy.requestAt, t.requestAt(policy.requestAt && tokens(policy.requestAt))]] : []),
        ['auto', next, t.automaticAt(tokens(next))],
      ] : []
      const retry = ['error', 'gave-up', 'no-room'].includes(history[0]?.outcome)
      let hint
      if (!enabled) hint = policy && !policy.compactsAt ? t.disabledAlone : t.disabled
      else if (subagent && !data.config.subagents) hint = t.subagent
      else if (!data.automatic) hint = !policy ? t.manualOnly : policy.compactsAt ? t.off(tokens(policy.compactsAt)) : t.offAlone
      else if (active) {
        const left = tokens(next - used)
        hint = used >= next ? t.due : next > policy.threshold ? (retry ? t.retry(left) : t.later(left)) : t.left(left)
        if (policy.compactsAt && next > policy.compactsAt) hint += t.fallback
      }
      return div('scx-section',
        enabled && !subagent && div('scx-between', div('scx-label', t.automatic),
          h(Switch, { label: t.automatic, checked: data.automatic, disabled: busy, onChange: choose })),
        error,
        enabled && subagent && data.config.subagents && note(t.follows),
        div('scx-between', div('scx-label', t.used), known && note(`${Math.round(used / policy.window * 100)}%`)),
        known ? h(React.Fragment, null,
          div('scx-usage', h('strong', null, data.estimated ? t.about(tokens(used)) : tokens(used)), note(`/ ${tokens(policy.window)} tokens`)),
          h('div', { className: 'scx-bar' },
            h('div', { className: 'scx-fill', style: { width: `${Math.min(100, used / policy.window * 100)}%` } }),
            lines.map(([key, count, label]) => h('span', { key, className: 'scx-tick', 'data-line': key, title: label, style: { left: `${Math.min(100, count / policy.window * 100)}%` } }))),
          !!lines.length && div('scx-between scx-note', lines.map(([key, , label]) => h('span', { key, className: 'scx-inline' }, h('i', { className: 'scx-key', 'data-line': key }), label))),
          data.estimated && note(t.estimated[data.estimated]),
          showRequests && data.toolPending && note(t.waiting))
          : note(data.policyError ? t.unavailable : t.cold),
        hint && note(hint),
        !enabled && div('', link(t.change, app.openSettings)))
    }

    function Warnings({ t, warnings, full }) {
      const mode = warnings.some(w => w.code === 'subscription-mode')
      const idle = warnings.some(w => w.code === 'subscription-idle')
      const image = warnings.find(w => w.code === 'image-limit')
      const others = warnings.filter(w => w.code === 'other-compactor')
      if (!mode && !idle && !image && !full && !others.length) return null
      return div('scx-section',
        div('scx-inline scx-label', h('span', { className: 'scx-inline scx-warn' }, icon(Warning)), t.warning),
        (mode || idle) && div('scx-warning', mode && div('', t.mode), idle && div('', t.idle), note(t.path)),
        image && div('scx-warning', t.images(image.images, size(image.bytes), size(image.limitBytes)), note(t.imagePath)),
        others.map(w => h('div', { key: w.plugin, className: 'scx-warning' }, t.other(w.plugin))),
        full && div('scx-warning', t.full))
    }

    function Storage({ t, app, storage, busy }) {
      const [clear, setClear] = useState(false)
      const confirm = async () => {
        await app.api.request({ action: 'storage-clear' })
        setClear(false)
      }
      return div('scx-section',
        div('scx-inline scx-label', icon(Archive), t.storage),
        div('scx-between', note(`${size(storage.bytes)} / ${storage.limitBytes ? size(storage.limitBytes) : t.unlimited}`),
          h(Button, { size: 'sm', variant: 'outline', disabled: busy || !storage.originals, onClick: () => setClear(true) }, t.clear)),
        storage.bytes > 0 && !storage.originals && note(t.nothingLeft),
        div('', link(t.change, app.openSettings)),
        clear && h(Confirm, { t, title: t.clearTitle, confirm: t.clear, warning: true, onConfirm: confirm, onClose: () => setClear(false) },
          div('', t.loss), note(t.remains)))
    }

    function Pending({ app, t, sessionId, request, cancel, cancelling }) {
      const [draft, setDraft] = useState(null)
      const { busy, run, error } = useAction()
      const invalid = draft !== null && (!draft.trim() || draft.length > 16000)
      const save = () => run(async () => {
        const data = await app.api.request({ action: 'notes', sessionId, turn: request.turn, notes: draft.trim() })
        app.stores.put(sessionId, data)
        setDraft(null)
      })
      return div('scx-section', div('scx-label', t.pending),
        draft === null ? request.notes && div('scx-box scx-pending', div('scx-label', t.pointLabel), passage(t.notes, request.notes)) : h('textarea', {
          className: 'scx-notes', 'aria-label': t.notes, value: draft, rows: 6, autoFocus: true, disabled: busy, onChange: e => setDraft(e.target.value),
        }), invalid && div('scx-error', t.notesLimit), error && div('scx-error', t.staleNotes),
        div('scx-row', draft === null ? link(request.notes ? t.editNotes : t.addNotes, () => setDraft(request.notes)) : h(React.Fragment, null,
          h(Button, { variant: 'primary', size: 'sm', disabled: busy || invalid, onClick: save }, t.saveNotes), link(t.discard, () => setDraft(null))),
        h(Button, { size: 'sm', variant: 'outline', disabled: busy || cancelling, onClick: cancel }, t.cancelRequest)))
    }

    function LogOriginals({ app, t, sessionId, number, seq, close }) {
      const [pages, setPages] = useState([{ start: 0, offset: 0 }])
      const lang = t.locale.startsWith('zh') ? 'zh' : 'en'
      const { value, error } = useRequest(app.api, { action: 'originals', sessionId, number, seq, lang, ...pages.at(-1) })
      return h(Modal, { open: true, title: `${t.original} · ${number ? `#${number}` : `seq ${seq}`}`, closeLabel: t.close, onClose: close,
        className: 'scx-dialog scx-wide', contentClassName: 'scx-scroll', footer: div('scx-row',
          h(Button, { size: 'sm', disabled: pages.length <= 1, onClick: () => setPages(pages.slice(0, -1)) }, t.pageBack),
          note(String(pages.length)), h(Button, { size: 'sm', disabled: !value?.next, onClick: () => setPages([...pages, value.next]) }, t.pageNext)) },
      error ? div('scx-error', error) : !value ? note(t.loading) : !value.messages.length ? note(t.noText) : div('scx-originals', passage(t.original,
        value.messages.map(m => h('div', { key: m.seq, className: 'scx-message' }, note(`${m.label} · ${time(m.time, t)} · seq ${m.seq}`), m.text)))))
    }

    function PointDetails({ app, t, sessionId, point, omitNotes }) {
      const [reading, setReading] = useState(false)
      const { value, error } = useRequest(app.api, { action: 'checkpoint', sessionId, number: point.number })
      const facts = point.facts?.[t.locale.startsWith('zh') ? 'zh' : 'en']
      return div('scx-stack', error && note(error), !omitNotes && value?.notes && div('scx-box', div('scx-label', t.pointLabel), passage(t.notes, value.notes)),
        facts && note(facts), point.count > 0 && div('', link(t.readPoint, () => setReading(true))),
        reading && h(LogOriginals, { app, t, sessionId, number: point.number, close: () => setReading(false) }))
    }

    function PointRow({ app, t, sessionId, point }) {
      const [open, setOpen] = useState(false)
      const label = t.pointKinds[point.kind]
      const title = point.title || point.opening || label
      return div('scx-stack', note([`#${point.number}`, time(point.time, t), title !== label && label, point.bytes && size(point.bytes)].filter(Boolean).join(' · ')),
        h('button', { type: 'button', className: 'scx-disclosure', 'aria-expanded': open, onClick: () => setOpen(!open) },
          h('span', { className: 'scx-label' }, title), icon(open ? Down : Right, 14)),
        open && h(PointDetails, { app, t, sessionId, point }))
    }

    function Timeline({ app, t, sessionId, data }) {
      const [past, setPast] = useState([])
      useEffect(() => { setPast([]) }, [data.timeline?.points[0]?.commandId])
      const [saving, setSaving] = useState(false)
      const [title, setTitle] = useState('')
      const [notes, setNotes] = useState('')
      const action = useAction()
      const points = [data.timeline, ...past].flatMap(p => p?.points ?? [])
      const history = [data, ...past].flatMap(p => p.history ?? [])
      const records = new Map(history.map(s => [s.commandId, s]))
      const more = (past.at(-1) ?? data.timeline)?.more
      const rows = points.map(point => {
        const summary = records.get(point.commandId)
        records.delete(point.commandId)
        return { point, summary, key: point.commandId, at: point.time }
      })
      for (const s of records.values()) if (!more || Date.parse(s.startedAt) >= rows.at(-1)?.at) rows.push({ summary: s, key: s.id, at: Date.parse(s.startedAt) })
      rows.sort((a, b) => b.at - a.at)
      const save = () => action.run(async () => {
        const result = await app.api.request({ action: 'save', sessionId, title, notes })
        app.stores.put(sessionId, result)
        setSaving(false); setTitle(''); setNotes('')
      })
      const older = () => action.run(async () => setPast([...past, await app.api.request({ action: 'timeline', sessionId, offset: points.length })]))
      return div('scx-section', div('scx-between', div('scx-label', t.timeline), data.live && !saving && h(Button, { size: 'sm', variant: 'outline', onClick: () => setSaving(true) }, t.newPoint)),
        saving && div('scx-stack', h(Input, { value: title, maxLength: 80, placeholder: t.pointTitle, 'aria-label': t.pointTitle, autoFocus: true, onChange: e => setTitle(e.target.value) }),
          h('textarea', { className: 'scx-notes', rows: 4, maxLength: 16000, value: notes, 'aria-label': t.pointNotes, placeholder: t.pointNotes, onChange: e => setNotes(e.target.value) }),
          div('scx-row', h(Button, { size: 'sm', variant: 'primary', disabled: !title.trim() || action.busy, onClick: save }, t.savePoint), link(t.cancel, () => setSaving(false)))),
        action.error, !rows.length && !saving && note(t.emptyPoints),
        !!rows.length && div('scx-timeline', rows.map(({ point, summary, key }) => key !== data.progress?.commandId && h('div', { key, className: 'scx-point scx-stack', 'data-kind': summary ? 'curation' : point.kind },
          summary ? h(RecordRow, { app, t, summary, point }) : h(PointRow, { app, t, sessionId, point })))),
        more && h(Button, { size: 'sm', variant: 'outline', disabled: action.busy, onClick: older }, t.older))
    }

    function SessionPanel({ app, sessionId, aside }) {
      const t = app.useLocale()
      const { data, error, connected } = useOverview(app.stores, sessionId)
      const [request, setRequest] = useState('')
      const [empty, setEmpty] = useState(false)
      const action = useAction()
      if (!data) return div('scx-panel', div('scx-section', error ? t.unavailable : t.loading))
      if (data.version !== VERSION) return div('scx-panel', div('scx-section', t.updated))
      const { progress, requested, enabled, storage } = data
      const tooLong = request.trim().length > 2000
      const last = data.history.find(s => !progress || s.commandId !== progress.commandId)
      const act = (name, args) => action.run(async () => {
        const value = await app.api.request({ action: name, sessionId, ...args })
        app.stores.put(sessionId, value)
        if (name === 'curate') { setRequest(''); setEmpty(value.when === 'now' && value.tokens == null) }
      })
      return div('scx-panel',
        aside !== undefined && note(t.aside(aside)), connected === false && note(t.reconnect),
        h(Usage, { app, t, sessionId, data }),
        progress && div('scx-section', h(Progress, { app, t, sessionId, progress })),
        !progress && requested && (data.modelRequest?.when === 'turn_end'
          ? h(Pending, { key: `${sessionId}:${data.modelRequest.turn}`, app, t, sessionId, request: data.modelRequest, cancelling: action.busy, cancel: () => act('stop') })
          : div('scx-section', div('scx-between', data.live ? t.queued : t.nextUse,
            h(Button, { size: 'sm', variant: 'outline', disabled: action.busy, onClick: () => act('stop') }, t.cancel)), data.note && note(t.request, data.note))),
        h(Warnings, { t, warnings: data.coexist?.warnings ?? [], full: storage?.full }),
        enabled && ((!progress && !requested) || action.error || (empty && data.tokens == null)) && div('scx-section',
          !progress && !requested && h(React.Fragment, null,
            !last && div('', t.first),
            h(Input, { value: request, 'aria-invalid': tooLong, placeholder: t.note, 'aria-label': t.note, disabled: action.busy, onChange: e => setRequest(e.target.value) }),
            tooLong && div('scx-error', t.tooLong),
            div('scx-row', h(Button, { variant: 'primary', onClick: () => act('curate', { note: request.trim() }), disabled: action.busy || data.busy || tooLong }, last ? t.start : t.try))),
          empty && data.tokens == null && note(t.nothing), action.error),
        h(Timeline, { key: sessionId, app, t, sessionId, data }),
        storage && h(Storage, { app, t, storage, busy: data.busy }))
    }

    function ComposerButton({ app, sessionId, open }) {
      const t = app.useLocale()
      const { data } = useOverview(app.stores, sessionId)
      const next = nextTrigger(data)
      const near = next && data.tokens >= next * 0.9
      const warn = data?.coexist?.warnings.length || data?.storage?.full
      const busy = !!data?.progress
      const outdated = data && data.version !== VERSION
      const off = data && !outdated && !data.automatic
      const text = busy ? t.short : off ? t.buttonOff : t.button
      const hint = outdated ? `${t.title} · ${t.updated}` : busy ? t.working : warn ? `${t.title} · ${t.warning}` : off ? `${t.title} · ${data.enabled ? t.manualOnly : t.conversations.none[0]}` : next && data.tokens != null ? `${t.title} · ${tokens(data.tokens)} / ${tokens(data.policy.window)} · ${t.at(tokens(next))}` : t.title
      return h('button', { type: 'button', className: 'scx-trigger', title: hint, 'aria-label': hint,
        'data-state': busy ? 'busy' : (near || warn) ? 'hot' : 'idle', onClick: () => open(sessionId) },
      busy ? h(StateDot, { state: 'ongoing' }) : icon(warn ? Warning : Layers), text)
    }

    // DSH folds ordinary engine commands into the turn process. Project just these
    // runs at turn level, leaving user commands (including /curate status) in place.
    const CHAT_KIND = 'self-curation'
    const engineCommand = id => typeof id === 'string' && id.startsWith('curate-')
    /** Internal switch and checkpoint records belong in the panel, not in chat. */
    const switched = id => typeof id === 'string' && /^(?:switch|save)-/.test(id)
    const chatDefinition = {
      kind: CHAT_KIND, target: 'chat',
      match(event) {
        if (event.type !== 'command/run' && event.type !== 'command/done') return null
        const id = event.data.commandId
        if (!engineCommand(id)) return null
        if (event.type === 'command/done') return { id, role: 'update' }
        return event.data.name === 'curate' ? { id, role: 'start' } : null
      },
      start: (_, { event }) => ({ commandId: event.data.commandId, seq: event.seq, outcome: null }),
      update: ({ state }, { event }) => ({ ...state, outcome: event.data }),
      buildViewNode({ state, key, id, start }) {
        if (!state) return null
        return { key, id, kind: CHAT_KIND, target: 'chat', groupTree: 'turn', anchorSeq: state.seq,
          location: start?.location ?? { kind: 'unresolved' }, visibility: 'visible', data: state }
      },
    }

    /** The row of one curation: live while it runs, then what its record says. */
    function ChatRow({ app, sessionId, command }) {
      const t = app.useLocale()
      const { data, error } = useOverview(app.stores, sessionId)
      const { commandId, outcome } = command
      if (data?.progress?.commandId === commandId) {
        return div('scx-chat', h(Progress, { app, t, sessionId, progress: data.progress, chat: true }))
      }
      const summary = data?.history.find(item => item.commandId === commandId)
      if (summary) return h(RecordRow, { app, t, summary, chat: true })
      if (outcome?.text) return div('scx-chat', outcome.text)
      return div('scx-chat', !data && !error ? t.loading : !outcome && data?.live ? t.working : t.unavailable)
    }

    /** What a person typed. A request for a curation has nothing to say once the curation has its own row. */
    function TypedRow({ app, sessionId, command }) {
      const t = app.useLocale()
      const { data } = useOverview(app.stores, sessionId)
      const { args, outcome } = command
      const request = !/^\s*(?:(?:on|off|pause|resume|stop|cancel|status)\s*$|save(?:\s|$))/i.test(args ?? '')
      if (request && outcome?.kind === 'success') return data?.requested ? div('scx-chat', t.queued) : null
      return outcome ? div('scx-chat', outcome.text) : null
    }

    /** The row a restored passage leaves in the chat. */
    function RestoreRow({ app, outcome }) {
      const t = app.useLocale()
      const done = outcome?.kind === 'success'
      // It is written in one go, so a row without an end was cut off by DSH stopping.
      return div('scx-chat', div('scx-inline', h(StateDot, { state: done ? 'done' : 'warning' }), done ? t.restoredRow : outcome?.text ?? t.restoreCut))
    }

    function RequestRow({ app, block, phase, useDisclosure, inspect }) {
      const t = app.useLocale()
      const { expanded, toggle } = useDisclosure()
      const notes = block.args.text('notes')
      const when = block.args.text('when')
      const result = phase === 'result' && block.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
      const rejected = block.isError || block.meta?.accepted === false
      // Rows written by 1.0.0-rc.4 and before say later, now and the older sentence.
      const saved = ['none', 'later'].includes(when) && !block.isError
      const deferred = /不能在下一步之前整理|Not possible before the next step|立即整理被系统拒绝|Immediate curation declined/.test(result || '')
      const timing = rejected ? t.declined : ['next_step', 'now'].includes(when) && !deferred ? t.beforeStep : t.afterTurn
      return div('scx-request scx-stack scx-note',
        h('button', { type: 'button', className: 'scx-disclosure', 'aria-expanded': expanded, onClick: toggle },
          icon(Layers), saved ? (phase === 'result' ? t.savedPoint : t.saveOnly) : `${t.ask} · ${timing}`, icon(expanded ? Down : Right, 14)),
        expanded && div('scx-box scx-stack', result && div(block.isError ? 'scx-error' : '', result),
          notes && passage(t.notes, notes), inspect && div('', link(t.inspect, inspect))))
    }

    function registerChat(ctx, app) {
      ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key: 'curate_context' },
        props => h(RequestRow, { ...props, app })))
      if (typeof ctx.uiConversation.events?.register !== 'function') return
      // Only replace DSH's fallback when both chat slots are mounted.
      ctx.slots.inject('conversation.chat.node', () => ctx.slots.inject('conversation.chat.commandview', () => {
        const releaseNode = ctx.slots.register({ name: 'conversation.chat.node', key: CHAT_KIND },
          ({ node, sessionId }) => h(ChatRow, { app, sessionId, command: node.data }))
        const releaseEvent = ctx.uiConversation.events.register(chatDefinition)
        const releaseCommand = ctx.slots.register({ name: 'conversation.chat.commandview', key: 'curate' },
          ({ node, sessionId }) => engineCommand(node.commandId) || switched(node.commandId) ? null : h(TypedRow, { app, sessionId, command: node }))
        const releaseRestore = ctx.slots.register({ name: 'conversation.chat.commandview', key: 'curate-restore' },
          ({ node }) => h(RestoreRow, { app, outcome: node.outcome }))
        return () => { releaseRestore(); releaseCommand(); releaseEvent(); releaseNode() }
      }))
    }

    // Percentages are edited the way readers see them. The host stores the
    // *unused* share of the window for roomRatio. The request line is a choice.
    const defaults = {
      conversations: 'all', roomRatio: 0.35, roomLimitTokens: 100_000, modelRequests: true, requestRatio: '60', roomFull: 'continue', archiveLimitMB: 1024, model: '', provider: '',
      thresholdTokens: 0, idleCuration: false, idleRatio: 0.8, idleMinutes: 50, subagents: false, archive: true,
      protectTailTokens: 0, segmentTokens: 24000, minRoomRatio: 0.08, maxRounds: 6,
      maxSteps: 16, maxRestarts: 3, maxOutputTokens: 32000, retryGrowthTokens: 32000,
      safetyMarginTokens: 32768, dataDir: '', debug: false,
    }
    const bounds = { roomRatio: [40, 90], idleRatio: [10, 100], idleMinutes: [1, 1440], minRoomRatio: [2, 50], maxRounds: [1], maxSteps: [1], maxOutputTokens: [4096] }
    const roomLimits = [0, 200_000, 150_000, 120_000, 100_000, 80_000]
    const percent = n => +(n * 100).toFixed(6)
    const displayed = (key, value) => key === 'roomRatio' ? percent(1 - value) : key === 'minRoomRatio' || key === 'idleRatio' ? percent(value) : value

    function parse(key, raw) {
      if (typeof defaults[key] === 'string') return raw.trim()
      if (typeof defaults[key] === 'boolean') return raw
      const n = Number(raw)
      const [min, max] = bounds[key] ?? [0]
      if (raw === '' || !Number.isFinite(n) || n < min || n > max) return undefined
      if (key.endsWith('Ratio')) return (key === 'roomRatio' ? 100 - n : n) / 100
      return Number.isSafeInteger(n) ? n : undefined
    }

    function ConfigForm({ app, t, form, sessionId }) {
      const snap = form?.state
      const [draft, setDraft] = useState({})
      const [custom, setCustom] = useState(null)
      const [status, setStatus] = useState('')
      const { value: overview } = useRequest(app.api, { action: 'overview', sessionId })
      const { value: recent } = useRequest(app.api, { action: 'history', limit: 50 })
      const action = useAction()
      if (form && (!snap || snap.status === 'loading')) return note(t.loading)
      const values = { ...defaults, ...(snap?.value?.curation ?? overview?.config) }
      const current = { ...values }
      const invalid = []
      const operations = []
      for (const [key, raw] of Object.entries(draft)) {
        if (raw === null) {
          current[key] = snap.base?.curation?.[key] ?? defaults[key]
          operations.push({ op: 'unset', path: ['curation', key] })
          continue
        }
        const value = parse(key, raw)
        if (value === undefined) invalid.push(t.fields[key][0])
        else if (value !== values[key]) {
          current[key] = value
          operations.push({ op: 'set', path: ['curation', key], value })
        }
      }
      const routed = custom ?? !!(current.provider || current.model)
      if (routed && (!current.provider || !current.model)) invalid.push(t.fields.model[0])
      const policy = overview?.policy ?? { window: 1000000, reserve: 128000, compactsAt: 800000 }
      const byRatio = policy.window * (1 - current.roomRatio)
      const byLimit = current.roomLimitTokens > 0 ? policy.window - current.roomLimitTokens : 0
      const byRoom = Math.floor(Math.max(byRatio, byLimit))
      const measured = (recent?.records ?? []).map(item => item.spaceUsed).filter(used => used > 0)
      const threshold = Math.min(current.thresholdTokens || byRoom, policy.compactsAt ?? Infinity, policy.window - policy.reserve - current.safetyMarginTokens)
      const source = overview?.policy ? overview.route?.model ?? t.own : t.example
      const active = snap?.status === 'ready' && snap.writable
      const disabled = !active || action.busy
      const change = patch => { setStatus(''); setDraft(prev => ({ ...prev, ...patch })) }
      const discard = () => { setCustom(null); setDraft({}); setStatus('') }
      const save = () => action.run(async () => {
        if (!await form.mutate(operations, snap.revision)) throw new Error(t.refused)
        discard()
        setStatus(t.savedConfig)
      })
      const basic = ['conversations', 'roomRatio', 'roomLimitTokens', 'modelRequests', 'requestRatio', 'idleCuration', 'idleRatio', 'roomFull', 'archiveLimitMB', 'model']
      const units = { archiveLimitMB: 'MB', idleMinutes: t.minutes, maxRounds: t.rounds, maxSteps: t.times, maxRestarts: t.times }
      function field(key) {
        if ((key === 'idleRatio' || key === 'idleMinutes') && !current.idleCuration) return null
        if ((key === 'requestRatio' && !current.modelRequests) || (key === 'maxRestarts' && current.roomFull === 'return')) return null
        const [label, description] = t.fields[key]
        const raw = draft[key] ?? displayed(key, current[key])
        const set = value => change({ [key]: value })
        const toggle = typeof defaults[key] === 'boolean'
        const options = { disabled, value: raw, 'aria-label': label, onChange: event => set(event.target.value) }
        const overridden = snap?.user?.curation?.[key] !== undefined || (key === 'model' && snap?.user?.curation?.provider !== undefined)
        let control
        let hint = description
        if (key === 'idleCuration') hint = description(current.idleMinutes)
        if (key === 'idleRatio') hint = threshold > 0 ? description(percent(current.idleRatio), tokens(Math.floor(threshold * current.idleRatio))) : t.noSpace
        if (toggle) control = h(Switch, { label, disabled, checked: raw, onChange: set })
        else if (key === 'conversations') {
          control = h('select', options, Object.entries(t.conversations).map(([value, [name]]) => h('option', { key: value, value }, name)))
          hint = t.conversations[raw][1]
        }
        else if (key === 'requestRatio') {
          control = h('select', options, ['40', '50', '60', '70', '80', '0'].map(v => h('option', { key: v, value: v }, v === '0' ? t.unlimited : `${v}%`)))
          hint = raw === '0' ? t.unrestricted : threshold > 0 ? t.from(tokens(Math.floor(threshold * Number(raw) / 100))) : t.noSpace
        }
        else if (key === 'roomFull') control = h('select', options, ['continue', 'return'].map((v, i) => h('option', { key: v, value: v }, t.rooms[i])))
        else if (key === 'roomLimitTokens') {
          const choices = [...new Set([...roomLimits, values[key]])].sort((a, b) => (b || Infinity) - (a || Infinity))
          control = h('select', options, choices.map(n => h('option', { key: n, value: n }, n === 0 ? t.unlimited : tokens(n))))
          if (measured.length > 0) hint += t.mostSpace(measured.length, tokens(Math.max(...measured)))
        }
        else if (key === 'model') {
          control = h(React.Fragment, null,
            h('select', { disabled, value: routed ? 'custom' : 'own', 'aria-label': label, onChange: event => {
              const custom = event.target.value === 'custom'
              setCustom(custom)
              change(custom ? { provider: values.provider, model: values.model } : { provider: '', model: '' })
            } }, h('option', { value: 'own' }, t.own), h('option', { value: 'custom' }, t.custom)),
            routed && h(Input, { disabled, value: draft.provider ?? current.provider, placeholder: t.provider, 'aria-label': t.provider, onChange: e => change({ provider: e.target.value }) }),
            routed && h(Input, { ...options, placeholder: t.model, 'aria-label': t.model }))
        } else if (key === 'dataDir') control = h(Input, options)
        else {
          const [min, max] = bounds[key] ?? [0]
          const ratio = key.endsWith('Ratio')
          control = div('scx-inline', h(Input, { ...options, className: 'scx-number', type: 'number', min, max, step: ratio ? 'any' : 1,
            'aria-invalid': parse(key, raw) === undefined }), note(units[key] ?? (ratio ? '%' : 'tokens')))
          if (key === 'roomRatio') {
            const explanation = current.thresholdTokens ? t.fixed(tokens(current.thresholdTokens)) : byLimit > byRatio ? t.limited(tokens(current.roomLimitTokens)) : t.threshold(`${displayed(key, current[key])}%`)
            hint = `${explanation} · ${source} · ${threshold > 0 ? t.actual(tokens(threshold)) : t.noSpace}`
          }
          if (key === 'safetyMarginTokens' && threshold <= 0) hint = t.lessMargin
          if (parse(key, raw) === undefined) hint = h('span', { className: 'scx-error', role: 'alert' }, max === undefined ? t.least(min) : t.range(`${min}${ratio ? '%' : ''}`, `${max}${ratio ? '%' : ''}`))
        }
        const reset = () => {
          if (key === 'model') { setCustom(null); change({ model: null, provider: null }) }
          else set(null)
        }
        return h('div', { key, className: 'scx-field', 'data-toggle': toggle },
          div('scx-stack', div('scx-row', div('scx-label', label), !disabled && overridden && draft[key] !== null && link(t.reset, reset)), hint && note(hint)),
          div('scx-controls', control))
      }
      return div('scx-page',
        div('scx-between', div('scx-label', t.settings), note(active ? t.intro : t.readOnly)),
        div('scx-group', basic.map(field)),
        h('details', null, h('summary', { className: 'scx-label' }, t.advanced),
          div('scx-stack', threshold > 0 && note(`${source} · ${t.capacity(tokens(policy.window - threshold), policy.compactsAt ? tokens(policy.compactsAt) : '—')}`),
            div('scx-group', Object.keys(defaults).filter(key => key !== 'provider' && !basic.includes(key)).map(field)))),
        active && div('scx-row', h(Button, { variant: 'primary', onClick: save, disabled: disabled || !operations.length || !!invalid.length || (threshold <= 0 && current.conversations !== 'none') }, action.busy ? t.saving : t.save),
          Object.keys(draft).length > 0 && h(Button, { onClick: discard, disabled }, t.discard),
          invalid.length > 0 && div('scx-error', t.invalid, invalid.join(', ')), action.error, status && note(status)))
    }

    function BundlePage({ app, t }) {
      const [revision, setRevision] = useState(0)
      const refresh = () => setRevision(n => n + 1)
      return div('scx-page', note(t.where),
        div('scx-between', div('scx-label', t.history), h(Button, { size: 'sm', variant: 'outline', onClick: refresh }, t.refresh)),
        h(Recent, { key: revision, app, t, refresh }))
    }

    function Recent({ app, t, refresh }) {
      const { value, error } = useRequest(app.api, { action: 'history', limit: 50 })
      if (!value) return note(error ?? t.loading)
      if (!value.records.length) return note(t.empty)
      return div('', value.records.map(summary => h('div', { key: summary.id, className: 'scx-entry' },
        link(app.sessionTitle(summary.sessionId), () => app.api.open(summary.sessionId)),
        h(RecordRow, { app, t, summary, onRestored: refresh }))))
    }

    return {
      inject: ['slots', 'remote'],
      async apply(ctx) {
        ctx.effect(ensureStyle, 'self-curation: styles')
        const unmountRemote = await ctx.remote.$mount(TYPERT_REMOTE)
        ctx.effect(() => unmountRemote, 'self-curation: Remote contribution')
        const locale = ctx.get('locale')
        const subscribe = listener => locale?.subscribe(listener) ?? (() => {})
        const dictionary = () => String(locale?.getSnapshot().active ?? navigator.language).startsWith('zh') ? DICT.zh : DICT.en
        ctx.inject(['remote.selfCuration'], c => {
          const api = createApi(c)
          const list = () => ctx.get('sessions')?.list
          const sessions = () => list()?.getSnapshot().byId ?? {}
          // A topic is not in the list before its panel has loaded it.
          const titleOf = id => sessions()[id]?.displayTitle || sessions()[id]?.title || ''
          const app = {
            api, stores: createStores(api), useLocale: () => useSyncExternalStore(subscribe, dictionary, dictionary),
            openSettings: () => ctx.get('pluginNavigation')?.openBundle(PACKAGE),
            sessionTitle: id => titleOf(id) || id.slice(-8),
          }
          function RowConfig({ form, view }) {
            const t = app.useLocale()
            if (view !== 'page') {
              const { conversations, thresholdTokens, roomRatio } = { ...defaults, ...form?.state?.value?.curation }
              const when = thresholdTokens ? t.at(tokens(thresholdTokens)) : t.threshold(`${displayed('roomRatio', roomRatio)}%`)
              const [which] = t.conversations[conversations]
              return conversations === 'none' ? which : `${which} · ${when}`
            }
            const sessionId = Object.values(sessions()).find(item => item.retainedBy?.mainView > 0)?.id
            return h(ConfigForm, { app, t, form, sessionId })
          }
          function BundleConfig({ view }) {
            const t = app.useLocale()
            return view === 'page' ? h(BundlePage, { app, t }) : t.title
          }
          c.slots.inject('plugins.row.config', () => c.slots.register({ name: 'plugins.row.config', key: `${PACKAGE}#${ROW_ID}` }, RowConfig))
          c.slots.inject('plugins.bundle.config', () => c.slots.register({ name: 'plugins.bundle.config', key: PACKAGE }, BundleConfig))
          c.inject(['uiConversation'], chat => registerChat(chat, app))
          const idOf = address => {
            try { return decodeURIComponent(address.slice(ASIDE_ADDRESS.length)) } catch { return '' }
          }
          // A conversation can have its message box somewhere else than in the main column: a Citer topic lives in the
          // sidebar. Its page opens in a window of its own, beside it, since the tab belongs to the conversation on screen.
          const open = sessionId => {
            const sidebar = ctx.get('sidebarRight')
            const shown = sidebar?.mounted?.getSnapshot()
            if (shown === undefined || shown === sessionId) sidebar?.openTab(TAB_KIND)
            else sidebar.openResource(`${ASIDE_ADDRESS}${encodeURIComponent(sessionId)}`, { kind: ASIDE_KIND, destination: 'float' })
          }
          const useTitleOf = id => useSyncExternalStore(listener => list()?.subscribe(listener) ?? (() => {}), () => titleOf(id))
          function Aside({ useTabInfo }) {
            const id = idOf(useTabInfo().tab.contentId)
            return h(SessionPanel, { key: id, app, sessionId: id, aside: useTitleOf(id) })
          }
          function AsideTitle({ useTabInfo }) {
            const title = useTitleOf(idOf(useTabInfo().tab.contentId))
            const t = app.useLocale()
            return `${t.button} · ${title || t.other}`
          }
          c.slots.inject('conversation.input.left', () => c.slots.register({
            name: 'conversation.input.left', id: 'self-curation', order: 45, label: () => dictionary().title,
          }, ({ sessionId }) => h(ComposerButton, { app, sessionId, open })))
          c.inject(['sidebarRightTabs'], tabs => {
            tabs.effect(() => tabs.sidebarRightTabs.register({
              id: TAB_ID, kind: TAB_KIND, title: () => dictionary().title,
              guide: [{ id: TAB_ID, order: 60, title: () => dictionary().title, description: () => dictionary().guide }],
            }), 'self-curation: sidebar tab type')
            tabs.slots.inject('sidebar.right.pane.tab.title', () => tabs.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID }, () => app.useLocale().button))
            tabs.slots.inject('sidebar.right.pane.tab', () => tabs.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID },
              ({ sessionId }) => h(SessionPanel, { key: sessionId, app, sessionId })))
            tabs.effect(() => tabs.sidebarRightTabs.register({
              id: ASIDE_ID, kind: ASIDE_KIND, patterns: [`${ASIDE_ADDRESS}**`], canOpen: address => address.startsWith(ASIDE_ADDRESS) && idOf(address) !== '',
              title: address => `${dictionary().button} · ${titleOf(idOf(address)) || dictionary().other}`,
            }), 'self-curation: page of a conversation in a panel of its own')
            tabs.slots.inject('sidebar.right.pane.tab.title', () => tabs.slots.register({ name: 'sidebar.right.pane.tab.title', key: ASIDE_ID }, AsideTitle))
            tabs.slots.inject('sidebar.right.pane.tab', () => tabs.slots.register({ name: 'sidebar.right.pane.tab', key: ASIDE_ID }, Aside))
          })
        })
      },
    }
  },
})
