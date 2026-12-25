/** Pure helpers for showing the scheduled tasks associated with one chat in the right dock. */
import type { ScheduleTask } from '@/lib/scheduleClient'

/** A task belongs to a chat when it was created there, delivered there, targeted there, or involved it. */
export function taskInvolvesChat(task: Partial<ScheduleTask> | null | undefined, chatId: string): boolean {
  const id = String(chatId || '').trim()
  if (!task || !id) return false
  if (String(task.createdByChatId || '') === id) return true
  if (Array.isArray(task.involvedChatIds) && task.involvedChatIds.some((x) => String(x) === id)) return true
  if (String(task.target?.chatId || '') === id) return true
  if (String(task.execution?.chatId || '') === id) return true
  if (task.lastDelivery && String(task.lastDelivery.chatId || '') === id) return true
  if (Array.isArray(task.deliveryHistory) && task.deliveryHistory.some((r) => String(r?.chatId || '') === id)) return true
  return false
}

export function schedulesForChat(tasks: ScheduleTask[] | null | undefined, chatId: string): ScheduleTask[] {
  return (Array.isArray(tasks) ? tasks : []).filter((task) => taskInvolvesChat(task, chatId))
}
