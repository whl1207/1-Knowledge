import {
  SCHEDULED_RUN_MAX_ATTEMPTS,
  enqueueScheduledRun,
  failScheduledRun,
  nextScheduledRunForChat,
  parseScheduledRunQueue,
  removeScheduledRun,
  serializeScheduledRunQueue,
  type ScheduledRunItem,
} from './scheduledRunQueue'

export interface ScheduledRunQueueCase { name: string; ok: boolean; detail?: string }

export async function runScheduledRunQueueSelfTest(): Promise<ScheduledRunQueueCase[]> {
  const out: ScheduledRunQueueCase[] = []
  const add = (name: string, ok: boolean, detail = '') => out.push({ name, ok, ...(detail ? { detail } : {}) })
  const base = { taskId: 't1', scheduledAt: '2026-12-26T01:00:00.000Z', chatId: 'chat-a', prompt: 'check deploy', title: 'deploy', createdAt: 100 }
  const first = enqueueScheduledRun([], base)
  add('入队使用 taskId@occurrence 作为幂等键', first.added && first.items.length === 1 && first.items[0].id === 't1@2026-12-26T01:00:00.000Z')
  const dup = enqueueScheduledRun(first.items, base)
  add('重复补投同一次发生时刻不会重复入队', !dup.added && dup.items.length === 1)
  const nextOcc = enqueueScheduledRun(first.items, { ...base, scheduledAt: '2026-12-26T01:05:00.000Z' })
  add('不同发生时刻可作为新条目入队', nextOcc.added && nextOcc.items.length === 2)
  add('按 chatId 取队首', nextScheduledRunForChat(nextOcc.items, 'chat-a')?.scheduledAt === base.scheduledAt)
  add('其它聊天看不到该队列', nextScheduledRunForChat(nextOcc.items, 'chat-b') === null)
  const removed = removeScheduledRun(nextOcc.items, first.items[0].id)
  add('完成后只移除对应条目', removed.length === 1 && removed[0].scheduledAt === '2026-12-26T01:05:00.000Z')
  const failed = failScheduledRun(first.items, first.items[0].id, 'network', 1000)
  add('启动失败进入退避而非立刻重试', failed[0].attempts === 1 && failed[0].nextAttemptAt! > 1000 && nextScheduledRunForChat(failed, 'chat-a', 1001) === null)
  let retried = failed
  for (let i = 1; i < SCHEDULED_RUN_MAX_ATTEMPTS; i++) retried = failScheduledRun(retried, first.items[0].id, 'network', 1000)
  add('连续失败达到上限后移除坏任务', retried.length === 0)
  const round = parseScheduledRunQueue(serializeScheduledRunQueue(nextOcc.items))
  add('localStorage 序列化/恢复保留幂等键与正文', round.length === 2 && round[1].prompt === 'check deploy' && round[1].id === nextOcc.items[1].id)
  add('损坏/缺字段存档被安全丢弃', parseScheduledRunQueue('{bad').length === 0 && parseScheduledRunQueue(JSON.stringify([{ taskId: 'x' }])).length === 0)
  const empty: ScheduledRunItem[] = []
  add('空白 prompt/chatId 不入队', !enqueueScheduledRun(empty, { ...base, chatId: ' ', prompt: 'x' }).added && !enqueueScheduledRun(empty, { ...base, prompt: ' ' }).added)
  return out
}
