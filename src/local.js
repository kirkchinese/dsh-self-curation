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
  },
}
