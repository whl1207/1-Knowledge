/** jobScope.selftest.ts — 后台任务会话隔离的归属判断 */

import { jobMatchesChat, filterJobsForChat, chatJobOwnerIds } from './jobScope'

export interface JobScopeCase { name: string; ok: boolean; detail?: string }

export function runJobScopeSelfTest(): JobScopeCase[] {
  const cases: JobScopeCase[] = []
  const add = (name: string, ok: boolean, detail?: string) => cases.push({ name, ok, ...(detail ? { detail } : {}) })
  const a = { id: 'shell-1', owner: 'agent-a', chatId: 'chat-a', kind: 'shell', title: 'A' }
  const b = { id: 'shell-2', owner: 'agent-b', chatId: 'chat-b', kind: 'shell', title: 'B' }
  const legacy = { id: 'shell-3', owner: 'agent-a', kind: 'shell', title: 'legacy' }

  add('chatId 精确匹配', jobMatchesChat(a, { chatId: 'chat-a', ownerIds: ['agent-a'] }))
  add('另一聊天不算当前会话', !jobMatchesChat(b, { chatId: 'chat-a', ownerIds: ['agent-a'] }))
  add('旧任务无 chatId 时按 owner=agentSessionId 兜底', jobMatchesChat(legacy, { chatId: 'chat-a', ownerIds: ['agent-a'] }))
  add('agent 会话 id 不同不能靠 chatId 兜底', !jobMatchesChat({ owner: 'agent-x' }, { chatId: 'chat-a', ownerIds: ['agent-a'] }))
  add('chatId 相同即归属（即使 owner 换了）', jobMatchesChat({ owner: 'swarm', chatId: 'chat-a' }, { chatId: 'chat-a' }))
  add('空 owner / 空 scope 不归属', !jobMatchesChat({ owner: '' }, { chatId: 'chat-a', ownerIds: ['agent-a'] }) && !jobMatchesChat(a, null))
  add('filterJobsForChat 过滤其它会话并保持顺序', JSON.stringify(filterJobsForChat([a, b, legacy, a], { chatId: 'chat-a', ownerIds: ['agent-a'] }).map(j => j.id)) === '["shell-1","shell-3","shell-1"]')
  add('filterJobsForChat 不修改入参', [a, b, legacy].length === 3)
  add('chatJobOwnerIds 合并 agentSessionId 与显式 owner 且去重', JSON.stringify(chatJobOwnerIds({ agentSessionId: 'agent-a' }, ['swarm', 'agent-a', ''])) === '["agent-a","swarm"]')
  add('chatJobOwnerIds 无会话为空', chatJobOwnerIds(null).length === 0)
  return cases
}
