/**
 * scheduledRunQueue.ts — 定时任务在渲染层的「待执行收件箱」纯逻辑
 *
 * 主进程 schedule-service 只负责到点把指令送进收件箱；真正的 Agent turn 在渲染层执行。
 * 这个队列按 chatId 持久化，保证目标任务不是当前打开的聊天、或当前正忙时，也能在原会话
 * 后台续跑；`id` 使用 taskId + scheduledAt 作为幂等键，重启补投不会重复开轮。
 */

export interface ScheduledRunItem {
  /** 幂等键：`<taskId>@<scheduledAt>` */
  id: string
  taskId: string
  scheduledAt: string
  chatId: string
  prompt: string
  title: string
  createdAt: number
  attempts: number
  /** 失败退避：到这个时间之前不重试 */
  nextAttemptAt?: number
  lastError?: string
}

export const SCHEDULED_RUN_QUEUE_KEY = 'ai-chat-scheduled-run-queue'
export const SCHEDULED_RUN_MAX_ATTEMPTS = 3

export function scheduledRunId(taskId: string, scheduledAt: string): string {
  return `${String(taskId || '').trim()}@${String(scheduledAt || '').trim()}`
}

export function parseScheduledRunQueue(raw: string | null | undefined): ScheduledRunItem[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const seen = new Set<string>()
    const out: ScheduledRunItem[] = []
    for (const x of parsed) {
      if (!x || typeof x !== 'object') continue
      const taskId = String(x.taskId || '').trim()
      const scheduledAt = String(x.scheduledAt || '').trim()
      const chatId = String(x.chatId || '').trim()
      const prompt = String(x.prompt || '')
      const id = String(x.id || scheduledRunId(taskId, scheduledAt))
      if (!id || !taskId || !scheduledAt || !chatId || !prompt.trim() || seen.has(id)) continue
      seen.add(id)
      out.push({
        id,
        taskId,
        scheduledAt,
        chatId,
        prompt,
        title: String(x.title || ''),
        createdAt: Number(x.createdAt) || Date.now(),
        attempts: Math.max(0, Math.floor(Number(x.attempts) || 0)),
        ...(Number.isFinite(Number(x.nextAttemptAt)) && Number(x.nextAttemptAt) > 0 ? { nextAttemptAt: Number(x.nextAttemptAt) } : {}),
        ...(x.lastError ? { lastError: String(x.lastError).slice(0, 1000) } : {}),
      })
    }
    return out.slice(0, 500)
  } catch {
    return []
  }
}

export function serializeScheduledRunQueue(items: ScheduledRunItem[]): string | null {
  return items.length ? JSON.stringify(items.slice(0, 500)) : null
}

/** 入队；同一 taskId+occurrence 已存在时不重复添加 */
export function enqueueScheduledRun(
  items: ScheduledRunItem[],
  item: Omit<ScheduledRunItem, 'id' | 'createdAt' | 'attempts'> & { id?: string; createdAt?: number },
): { items: ScheduledRunItem[]; added: boolean } {
  const id = String(item.id || scheduledRunId(item.taskId, item.scheduledAt))
  if (!id.trim() || !String(item.chatId || '').trim() || !String(item.prompt || '').trim()) return { items, added: false }
  if (items.some((x) => x.id === id)) return { items, added: false }
  const entry: ScheduledRunItem = {
    ...item,
    id,
    createdAt: Number(item.createdAt) || Date.now(),
    attempts: 0,
  }
  return { items: [...items, entry], added: true }
}

export function removeScheduledRun(items: ScheduledRunItem[], id: string): ScheduledRunItem[] {
  return items.filter((x) => x.id !== id)
}

/** 一次启动失败：指数退避；达到上限后移除，避免坏任务无限重试 */
export function failScheduledRun(items: ScheduledRunItem[], id: string, error: string, now = Date.now()): ScheduledRunItem[] {
  const out: ScheduledRunItem[] = []
  for (const it of items) {
    if (it.id !== id) { out.push(it); continue }
    const attempts = (Number(it.attempts) || 0) + 1
    if (attempts >= SCHEDULED_RUN_MAX_ATTEMPTS) continue
    out.push({ ...it, attempts, lastError: String(error || '').slice(0, 1000), nextAttemptAt: now + Math.min(5 * 60_000, 5_000 * 2 ** (attempts - 1)) })
  }
  return out
}

/** 某聊天当前可运行的第一条（跳过退避中的条目；保留入队顺序） */
export function nextScheduledRunForChat(items: ScheduledRunItem[], chatId: string, now = Date.now()): ScheduledRunItem | null {
  return items.find((x) => x.chatId === chatId && (!x.nextAttemptAt || x.nextAttemptAt <= now)) || null
}
