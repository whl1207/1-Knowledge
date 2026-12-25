import { taskInvolvesChat, schedulesForChat } from '@/lib/chatSchedules'
import type { ScheduleTask } from '@/lib/scheduleClient'

export function runChatSchedulesSelfTest(): Array<{ name: string; ok: boolean; detail?: string }> {
  const out: Array<{ name: string; ok: boolean; detail?: string }> = []
  const add = (name: string, ok: boolean, detail?: string) => out.push({ name, ok: !!ok, detail })
  const base: any = { id: 't1', title: 'T', prompt: 'P', target: { kind: 'chat', chatId: 'target' }, involvedChatIds: ['creator', 'target'] }
  add('空聊天 / 空任务不匹配', !taskInvolvesChat(null, 'creator') && !taskInvolvesChat(base, ''))
  add('创建者能看到', taskInvolvesChat(base, 'creator'))
  add('目标会话能看到', taskInvolvesChat(base, 'target'))
  add('无关会话看不到', !taskInvolvesChat(base, 'other'))
  add('involvedChatIds 命中', taskInvolvesChat({ involvedChatIds: ['generated-chat'] } as any, 'generated-chat'))
  add('lastDelivery.chatId 命中', taskInvolvesChat({ lastDelivery: { scheduledAt: '', deliveredAt: '', prompt: '', chatId: 'delivered' } } as any, 'delivered'))
  add('deliveryHistory chatId 命中', taskInvolvesChat({ deliveryHistory: [{ scheduledAt: '', deliveredAt: '', prompt: '', chatId: 'hist-chat' }] } as any, 'hist-chat'))
  const list = schedulesForChat([
    { ...base, id: 'a' },
    { ...base, id: 'b', involvedChatIds: ['other'] },
    { ...base, id: 'c', involvedChatIds: [], execution: { taskId: 'c', scheduledAt: '', startedAt: '', status: 'completed', chatId: 'creator' } },
  ] as ScheduleTask[], 'creator')
  add('列表过滤并保留顺序', list.map((t) => t.id).join(',') === 'a,c', list.map((t) => t.id).join(','))
  return out
}
