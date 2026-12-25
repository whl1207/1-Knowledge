<template>
  <div class="cds-panel scoll">
    <div class="cds-head">
      <div class="cds-title">
        <i class="fa fa-clock-o"></i>
        <span>{{ T('定时任务', 'Scheduled tasks') }}</span>
        <span v-if="tasks.length" class="cds-count">{{ tasks.length }}</span>
      </div>
      <button class="cds-icon-btn" :title="T('刷新', 'Refresh')" @click="emit('refresh')">
        <i class="fa fa-refresh" :class="{ 'fa-spin': loading }"></i>
      </button>
    </div>

    <div v-if="loading && !tasks.length" class="cds-empty">
      <i class="fa fa-spinner fa-spin"></i>
      <span>{{ T('正在读取当前会话的定时任务…', 'Loading scheduled tasks for this chat…') }}</span>
    </div>
    <div v-else-if="!tasks.length" class="cds-empty">
      <i class="fa fa-clock-o"></i>
      <span>{{ T('当前会话没有关联的定时任务。', 'No scheduled tasks are associated with this chat.') }}</span>
    </div>
    <template v-else>
      <div v-for="task in tasks" :key="task.id" class="cds-card" :class="'status-' + task.status">
        <div class="cds-card-head">
          <span class="cds-card-title" :title="task.title || task.id">{{ task.title || task.id }}</span>
          <span class="cds-badge" :class="task.status">{{ statusText(task.status) }}</span>
        </div>

        <div class="cds-rule">
          <i class="fa fa-repeat"></i>
          <span>{{ taskRuleText(task) }}</span>
        </div>
        <div v-if="task.status === 'active' && task.scheduledAt" class="cds-line">
          <i class="fa fa-clock-o"></i>
          <span>{{ T('下次执行', 'Next run') }}：{{ fmtTime(task.scheduledAt) }}</span>
        </div>
        <div v-if="task.execution" class="cds-exec" :class="task.execution.status" :title="task.execution.error || task.execution.summary || ''">
          <i class="fa" :class="execIcon(task.execution.status)"></i>
          <span>{{ T('上次执行', 'Last run') }}：{{ executionText(task.execution.status) }}<template v-if="task.execution.endedAt"> · {{ fmtTime(task.execution.endedAt) }}</template></span>
        </div>
        <div v-if="task.execution?.error" class="cds-exec-detail error">{{ clip(task.execution.error, 180) }}</div>
        <div v-else-if="task.execution?.summary" class="cds-exec-detail">{{ clip(task.execution.summary, 180) }}</div>
        <div v-if="task.pending" class="cds-pending">
          <i class="fa fa-hourglass-half"></i>
          <span>{{ T('已进入投递队列，等待确认', 'Queued for delivery, awaiting acknowledgement') }} · {{ fmtTime(task.pending.scheduledAt) }}</span>
        </div>
        <div class="cds-target">
          <i class="fa fa-location-arrow"></i><span>{{ targetLabel(task) }}</span>
        </div>
        <div class="cds-prompt" :title="task.prompt">{{ clip(task.prompt, 220) }}</div>

        <div class="cds-actions">
          <button class="cds-action" :disabled="busy === task.id || task.status === 'ended'" :title="task.status === 'active' ? T('暂停这个任务', 'Pause this task') : T('恢复这个任务', 'Resume this task')" @click="toggleActive(task)">
            <i class="fa" :class="task.status === 'active' ? 'fa-pause' : 'fa-play'"></i>
            {{ task.status === 'active' ? T('暂停', 'Pause') : T('恢复', 'Resume') }}
          </button>
          <button class="cds-action" :disabled="busy === task.id || task.status === 'ended'" :title="T('立即向目标会话投递一次', 'Deliver once now to the target chat')" @click="runNow(task)">
            <i class="fa fa-bolt"></i>{{ T('立即运行', 'Run now') }}
          </button>
          <button class="cds-action" :disabled="historyLoading === task.id" @click="toggleHistory(task)">
            <i class="fa fa-history"></i>{{ historyOpen === task.id ? T('收起记录', 'Hide history') : T('运行记录', 'History') }}
          </button>
          <button class="cds-action danger" :disabled="busy === task.id" :title="T('删除这个定时任务', 'Delete this scheduled task')" @click="removeTask(task)">
            <i class="fa fa-trash-o"></i>{{ T('删除', 'Delete') }}
          </button>
        </div>

        <div v-if="historyOpen === task.id" class="cds-history">
          <div v-if="historyLoading === task.id" class="cds-history-empty">{{ T('正在读取运行记录…', 'Loading history…') }}</div>
          <div v-else-if="!history.length" class="cds-history-empty">{{ T('还没有投递记录', 'No deliveries yet') }}</div>
          <div v-for="(r, i) in history" :key="i" class="cds-history-row">
            <div class="cds-history-time">{{ fmtTime(r.deliveredAt) }} ← {{ fmtTime(r.scheduledAt) }}</div>
            <div class="cds-history-prompt">{{ clip(r.prompt, 240) }}</div>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { editSchedule, runScheduleNow, scheduleHistory, type ScheduleReceipt, type ScheduleTask } from '@/lib/scheduleClient'
import { describeTiming } from '@/shared/scheduleTime'

const props = defineProps<{ tasks: ScheduleTask[]; chatId: string; loading?: boolean; zh: boolean }>()
const emit = defineEmits<{ (e: 'refresh'): void }>()

const busy = ref('')
const historyOpen = ref('')
const history = ref<ScheduleReceipt[]>([])
const historyLoading = ref('')
const T = (a: string, b: string) => (props.zh ? a : b)

const statusText = (s: string) => s === 'active' ? T('已开启', 'Active') : s === 'paused' ? T('已暂停', 'Paused') : T('已结束', 'Ended')
const executionText = (s?: string) => {
  switch (s) {
    case 'queued': return T('待执行', 'Queued')
    case 'running': return T('执行中', 'Running')
    case 'completed': return T('已完成', 'Completed')
    case 'failed': return T('执行失败', 'Failed')
    case 'cancelled': return T('已取消', 'Cancelled')
    default: return T('等待状态', 'Pending')
  }
}
const execIcon = (s?: string) => s === 'completed' ? 'fa-check-circle' : s === 'failed' ? 'fa-exclamation-circle' : s === 'running' ? 'fa-spinner fa-spin' : s === 'cancelled' ? 'fa-ban' : 'fa-hourglass-half'
const clip = (s: unknown, max: number) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? t.slice(0, max) + '…' : t
}
const fmtTime = (iso?: string) => {
  if (!iso) return '—'
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return '—'
  try { return d.toLocaleString(props.zh ? 'zh-CN' : 'en-US', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) } catch { return iso }
}
const taskRuleText = (task: ScheduleTask) => {
  if (task.scheduleText) return task.scheduleText
  try { return describeTiming(task.timing, props.zh) } catch { return '' }
}
const targetLabel = (task: ScheduleTask) => {
  const target = task.target || ({} as any)
  if (target.kind === 'new_chat_once') return target.chatId
    ? T(`目标：复用会话 ${target.title || target.chatId}`, `Target: reuse chat ${target.title || target.chatId}`)
    : T('目标：首次投递时新建并复用会话', 'Target: new chat on first delivery, then reused')
  if (target.kind === 'new_chat') return T('目标：每次执行新建一个会话', 'Target: a new chat on every run')
  if (target.kind === 'chat') {
    if (String(target.chatId || '') === String(props.chatId || '')) return T('投递到当前会话', 'Delivered to this chat')
    return T('目标会话：', 'Target chat: ') + (target.title || target.chatId || '—')
  }
  return T('目标：未知', 'Target: unknown')
}

async function toggleActive(task: ScheduleTask) {
  busy.value = task.id
  try {
    const res = await editSchedule({ id: task.id, action: 'update', patch: { active: task.status !== 'active' } })
    if (!res.ok) ElMessage.error(res.message)
    else ElMessage.success(task.status === 'active' ? T('已暂停定时任务', 'Scheduled task paused') : T('已恢复定时任务', 'Scheduled task resumed'))
    emit('refresh')
  } catch (e: any) { ElMessage.error(T('操作失败：', 'Failed: ') + (e?.message || e)) } finally { busy.value = '' }
}

async function runNow(task: ScheduleTask) {
  busy.value = task.id
  try {
    const res = await runScheduleNow(task.id)
    if (!res.ok) ElMessage.error(res.message)
    else ElMessage.success(T('已投递，执行会在目标会话中进行', 'Delivered; it will run in the target chat'))
    emit('refresh')
  } catch (e: any) { ElMessage.error(T('立即运行失败：', 'Run now failed: ') + (e?.message || e)) } finally { busy.value = '' }
}

async function toggleHistory(task: ScheduleTask) {
  if (historyOpen.value === task.id) { historyOpen.value = ''; return }
  historyOpen.value = task.id
  history.value = []
  historyLoading.value = task.id
  try {
    const res = await scheduleHistory(task.id, 50)
    if (res.ok) history.value = res.records
    else ElMessage.error(res.message)
  } catch (e: any) { ElMessage.error(T('读取运行记录失败：', 'Failed to load history: ') + (e?.message || e)) } finally { if (historyLoading.value === task.id) historyLoading.value = '' }
}

async function removeTask(task: ScheduleTask) {
  try {
    await ElMessageBox.confirm(
      T(`删除「${task.title || task.id}」？已投递的消息不会撤回。`, `Delete “${task.title || task.id}”? Delivered messages stay.`),
      T('删除任务', 'Delete task'),
      { type: 'warning', confirmButtonText: T('删除', 'Delete'), cancelButtonText: T('取消', 'Cancel') },
    )
  } catch { return }
  busy.value = task.id
  try {
    const res = await editSchedule({ id: task.id, action: 'delete' })
    if (!res.ok) ElMessage.error(res.message)
    else {
      ElMessage.success(T('已删除定时任务', 'Scheduled task deleted'))
      if (historyOpen.value === task.id) { historyOpen.value = ''; history.value = [] }
    }
    emit('refresh')
  } catch (e: any) { ElMessage.error(T('删除失败：', 'Delete failed: ') + (e?.message || e)) } finally { busy.value = '' }
}

watch(() => props.chatId, () => { historyOpen.value = ''; history.value = []; historyLoading.value = ''; busy.value = '' })
// No local timers: the host refreshes the task list and owns the schedule:changed subscription.
onBeforeUnmount(() => { busy.value = '' })
</script>

<style scoped>
.cds-panel { height: 100%; overflow-y: auto; box-sizing: border-box; padding: 10px 12px 20px; font-size: 12px; color: var(--fontColor); }
.cds-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.cds-title { display: flex; align-items: center; gap: 6px; font-weight: 600; }
.cds-count { min-width: 17px; height: 17px; padding: 0 5px; border-radius: 9px; display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box; font-size: 10px; font-weight: 600; background: color-mix(in srgb, var(--fontActiveColor) 18%, transparent); color: var(--fontActiveColor); }
.cds-icon-btn { border: 0; background: transparent; color: var(--fontColor); cursor: pointer; padding: 3px 5px; opacity: .75; }
.cds-icon-btn:hover { opacity: 1; color: var(--fontActiveColor); }
.cds-empty { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 28px 12px; text-align: center; opacity: .7; line-height: 1.5; }
.cds-empty > i { font-size: 22px; opacity: .45; }
.cds-card { border: 1px solid var(--borderColor); border-radius: 7px; padding: 9px 10px; margin-bottom: 9px; background: color-mix(in srgb, var(--fontColor) 2%, transparent); }
.cds-card.status-paused { border-style: dashed; }
.cds-card.status-ended { opacity: .72; }
.cds-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
.cds-card-title { font-weight: 600; line-height: 1.4; min-width: 0; word-break: break-word; }
.cds-badge { flex-shrink: 0; font-size: 10px; line-height: 17px; padding: 0 6px; border-radius: 8px; color: #1b8a4a; background: color-mix(in srgb, #1b8a4a 14%, transparent); }
.cds-badge.paused { color: #b36b00; background: color-mix(in srgb, #b36b00 15%, transparent); }
.cds-badge.ended { color: var(--fontColor); background: color-mix(in srgb, var(--fontColor) 10%, transparent); }
.cds-rule { display: flex; align-items: flex-start; gap: 6px; margin-top: 6px; line-height: 1.45; }
.cds-rule i, .cds-line i, .cds-exec i, .cds-pending i, .cds-target i { width: 12px; text-align: center; opacity: .65; flex-shrink: 0; margin-top: 2px; }
.cds-line, .cds-exec, .cds-pending, .cds-target { display: flex; align-items: flex-start; gap: 6px; margin-top: 4px; font-size: 11px; line-height: 1.45; }
.cds-line, .cds-target { opacity: .7; }
.cds-exec.completed { color: #1b8a4a; }
.cds-exec.failed { color: #d35400; }
.cds-exec.running { color: var(--fontActiveColor); }
.cds-exec-detail { margin: 3px 0 0 18px; font-size: 11px; line-height: 1.45; opacity: .72; white-space: pre-wrap; overflow-wrap: anywhere; }
.cds-exec-detail.error { color: #d35400; opacity: .9; }
.cds-pending { color: #b36b00; }
.cds-prompt { margin-top: 7px; padding: 6px 7px; border-radius: 5px; background: color-mix(in srgb, var(--fontColor) 5%, transparent); line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 80px; overflow: hidden; }
.cds-actions { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 8px; }
.cds-action { display: inline-flex; align-items: center; gap: 4px; padding: 2px 6px; border: 1px solid var(--borderColor); border-radius: 5px; background: transparent; color: var(--fontColor); font-size: 11px; line-height: 19px; cursor: pointer; }
.cds-action:hover:not(:disabled) { color: var(--fontActiveColor); border-color: var(--fontActiveColor); }
.cds-action:disabled { opacity: .4; cursor: default; }
.cds-action.danger { color: #c0392b; }
.cds-action.danger:hover:not(:disabled) { color: #e74c3c; border-color: #e74c3c; }
.cds-history { margin-top: 8px; border-top: 1px dashed var(--borderColor); padding-top: 6px; }
.cds-history-empty { opacity: .55; padding: 4px 0; font-size: 11px; }
.cds-history-row { padding: 5px 0; border-bottom: 1px dashed color-mix(in srgb, var(--borderColor) 65%, transparent); }
.cds-history-time { opacity: .58; font-size: 10px; }
.cds-history-prompt { margin-top: 2px; font-size: 11px; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
