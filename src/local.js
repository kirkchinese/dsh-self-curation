/**
 * Words for people: what the panel and the replies in the chat say about a conversation, in their language.
 * What a model reads is in prompts.js.
 * @module local
 */
export const LOCAL = {
  zh: {
    user: '用户',
    assistant: '助手',
    tool: '工具',
    agent: '代理消息',
    context: '注入',
    separator: '、',
    changed: (list, n) => `改动文件：${list}${n ? ` 等 ${n} 个文件` : ''}`,
    test: (summary, seq) => `最后一次测试：${summary}（seq ${seq}）`,
    points: { model: '模型存档', user: '手动存档' },
    saved: '已存档',
    edited: '（改过）',
    missing: '没有这个存档点。',
    restored: '已还原原文。',
    debugOff: '调试模式未开启。请在插件设置中开启，再整理一次。',
    expired: '整理现场已不在了。DSH 可能重启过，或后来又整理了 5 次。请重新整理后提问。',
    invalidQuestion: '请输入 1 到 4000 个字符的问题。',
    noAnswer: '模型没有返回文字，请重新提问。',
  },
  en: {
    user: 'user',
    assistant: 'assistant',
    tool: 'tool',
    agent: 'agent message',
    context: 'context',
    separator: ', ',
    changed: (list, n) => `Changed files: ${list}${n ? ` (${n} files)` : ''}`,
    test: (summary, seq) => `Last test: ${summary} (seq ${seq})`,
    points: { model: 'Model checkpoint', user: 'Manual checkpoint' },
    saved: 'Saved',
    edited: ' (edited)',
    missing: 'There is no such checkpoint.',
    restored: 'Restored original messages.',
    debugOff: 'Debug mode is off. Enable it in plugin settings and curate again.',
    expired: 'This curation is no longer open. DSH may have restarted or five newer curations ran. Curate again to ask.',
    invalidQuestion: 'Enter a question of 1 to 4000 characters.',
    noAnswer: 'The model returned no text. Ask again.',
  },
}
