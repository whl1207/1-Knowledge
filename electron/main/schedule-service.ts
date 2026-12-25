/**
 * schedule-service.ts — 自动化任务（主进程：持久化 + 计时 + 投递）
 *
 * 复刻 DSH `dsh-schedule` 的核心契约，去掉 AI-KM 用不上的部分：
 *
 * - **任务 = 指令 + 时间 + 目的地**，不存执行结果；投递只证明「进了收件箱」，不代表模型执行成功；
 * - 时间规则七种收敛为六种（at / every / daily / weekly / cron / rrule），见 `@/shared/scheduleTime`；
 * - 目的地三种：`chat`（复用已有聊天）、`new_chat_once`（首次投递时建聊天，之后复用）、`new_chat`（每次新建）；
 * - **错过只补最近一次**：触发后把 `scheduledAt` 直接推进到「现在之后的第一次」，中间错过的合并；
 * - 投递先写 `pending`（崩溃/重启后仍在），渲染层入队成功后 `ack` 才写回执 —— at-least-once；
 * - 编辑带 `expectedUpdatedAt` 做 CAS（冲突返回 `schedule_conflict`），暂停/恢复不丢规则；
 * - 目标聊天归档时删除其任务（`disposeForChat`），删除任务不撤回已投递的消息；
 * - 存储：`<userData>/schedules.json`（原子写、宿主打开时整体载入内存校验）。
 *
 * 与 DSH 的差异（AI-KM 的架构决定）：真正「执行」必须由渲染层的 Agent 循环发起
 * （LLM 配置在渲染层），所以这里只负责到点把指令送进目标聊天的收件箱；
 * 窗口不在时投递保持 pending，下次启动由渲染层补投。
 */

import { app } from 'electron'
import { promises as fsp } from 'node:fs'
import { join } from 'node:path'
import { atomicWrite } from './atomic-write'
import { loadChat } from './chat-store'
import {
  describeTiming,
  nextOccurrence,
  normalizeTiming,
  type ScheduleTiming,
} from '@/shared/scheduleTime'

const FILE_NAME = 'schedules.json'
const VERSION = 2
const MAX_HISTORY = 200
/** 同一任务两次投递之间的最小间隔（DSH 默认 60s；`every` 的 60s 下限已由 timing 保证） */
const MIN_DELIVERY_GAP_MS = 60_000

export type ScheduleTargetKind = 'chat' | 'new_chat_once' | 'new_chat'

export interface ScheduleChatTemplate {
  workspace?: string
  noWorkspace?: boolean
  config?: Record<string, any>
  /** 新建/复用目标时使用的智能体预设；__normal__ = 普通对话 */
  agentPresetId?: string
  agentPresetName?: string
  agentMode?: 'agent' | 'normal' | 'agent2' | 'skill'
  /** 新建聊天时的权限快照（仅参考；实际权限仍由全局安全策略决定） */
  sandboxMode?: 'safe' | 'workspace' | 'trusted'
}

export interface ScheduleTarget {
  kind: ScheduleTargetKind
  /** kind='chat' 必有；new_chat_once 首次投递后回填 */
  chatId?: string
  /** 新建聊天时套用的模板（模型配置 / 工作区 / 智能体预设） */
  chatTemplate?: ScheduleChatTemplate
  /** 新聊天标题（空 = 用任务标题） */
  title?: string
}

/** 一次定时投递对应的执行状态；投递回执 ≠ 执行成功。 */
export interface ScheduleExecution {
  taskId: string
  scheduledAt: string
  chatId?: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  startedAt: string
  endedAt?: string
  summary?: string
  error?: string
}

export interface ScheduleReceipt {
  scheduledAt: string
  deliveredAt: string
  chatId?: string
  /** 投递内容快照（之后改任务不影响历史） */
  prompt: string
}

export interface SchedulePending {
  scheduledAt: string
  createdAt: string
  chatId?: string
  prompt: string
  title: string
  target: ScheduleTarget
}

export interface ScheduleTask {
  id: string
  title: string
  prompt: string
  timing: ScheduleTiming
  target: ScheduleTarget
  status: 'active' | 'paused' | 'ended'
  /** 已提交的下一次发生时刻（UTC ISO） */
  scheduledAt: string
  createdAt: string
  updatedAt: string
  lastDelivery?: ScheduleReceipt
  deliveryHistory: ScheduleReceipt[]
  /** 创建者 / 关注会话（用于归属和完成通知） */
  createdByChatId?: string
  involvedChatIds?: string[]
  /** 最近一次投递对应的执行状态 */
  execution?: ScheduleExecution | null
  /** 尚未被渲染层确认的投递（at-least-once；下次启动补投） */
  pending?: SchedulePending | null
}

export interface ScheduleError {
  ok: false
  code: string
  message: string
}

export type ScheduleResult<T> = ({ ok: true } & T) | ScheduleError

function filePath(): string {
  return join(app.getPath('userData'), FILE_NAME)
}

function nowIso(): string {
  return new Date().toISOString()
}

function newId(): string {
  return `sch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

// ---------------- 内存状态 ----------------

let tasks: ScheduleTask[] = []
let loaded = false
/** 广播回调（由 ipc 层注入，避免与服务层互相 import 成环） */
let broadcast: (channel: string, payload: unknown) => void = () => {}
let timer: ReturnType<typeof setTimeout> | null = null

export function setScheduleBroadcast(fn: (channel: string, payload: unknown) => void): void {
  broadcast = typeof fn === 'function' ? fn : () => {}
}

function emitChanged(): void {
  try {
    broadcast('schedule:changed', { at: nowIso() })
  } catch { /* 广播失败不影响任务 */ }
}

function emitDeliver(task: ScheduleTask, pending: SchedulePending): void {
  try {
    broadcast('schedule:deliver', { taskId: task.id, title: task.title, occurrences: [pending] })
  } catch { /* 忽略 */ }
}

// ---------------- 存储 ----------------

function sanitizeTarget(input: any): ScheduleTarget | null {
  const kind = String(input?.kind || '')
  if (kind !== 'chat' && kind !== 'new_chat_once' && kind !== 'new_chat') return null
  const chatId = typeof input?.chatId === 'string' && input.chatId.trim() ? input.chatId.trim() : undefined
  if (kind === 'chat' && !chatId) return null
  const rawTpl = input?.chatTemplate && typeof input.chatTemplate === 'object' ? input.chatTemplate : null
  let template: ScheduleChatTemplate | undefined
  if (rawTpl) {
    const tpl: ScheduleChatTemplate = {}
    if (typeof rawTpl.workspace === 'string' && rawTpl.workspace.trim()) tpl.workspace = rawTpl.workspace.trim()
    if (rawTpl.noWorkspace === true) tpl.noWorkspace = true
    if (rawTpl.config && typeof rawTpl.config === 'object') tpl.config = rawTpl.config
    if (typeof rawTpl.agentPresetId === 'string' && rawTpl.agentPresetId.trim()) tpl.agentPresetId = rawTpl.agentPresetId.trim()
    if (typeof rawTpl.agentPresetName === 'string' && rawTpl.agentPresetName.trim()) tpl.agentPresetName = rawTpl.agentPresetName.trim()
    if (rawTpl.agentMode === 'agent' || rawTpl.agentMode === 'normal' || rawTpl.agentMode === 'agent2' || rawTpl.agentMode === 'skill') tpl.agentMode = rawTpl.agentMode
    if (rawTpl.sandboxMode === 'safe' || rawTpl.sandboxMode === 'workspace' || rawTpl.sandboxMode === 'trusted') tpl.sandboxMode = rawTpl.sandboxMode
    if (Object.keys(tpl).length) template = tpl
  }
  return {
    kind,
    ...(chatId ? { chatId } : {}),
    ...(template ? { chatTemplate: template } : {}),
    ...(typeof input?.title === 'string' && input.title.trim() ? { title: input.title.trim() } : {}),
  }
}

/** 目标会话必须存在、未归档、不是子代理/MCP 只读会话。 */
async function validateTarget(target: ScheduleTarget): Promise<ScheduleError | null> {
  if (target.kind !== 'chat' && !target.chatId) return null
  const chatId = target.chatId
  if (!chatId) return { ok: false, code: 'schedule_target_invalid', message: '目标会话不存在' }
  const chat = await loadChat(chatId).catch(() => null)
  if (!chat) return { ok: false, code: 'schedule_target_invalid', message: '目标会话不存在或已被删除' }
  if (chat.archived === true) return { ok: false, code: 'schedule_target_invalid', message: '目标会话已归档，请选择其它会话' }
  if (chat.mcpOrigin === true) return { ok: false, code: 'schedule_target_invalid', message: '不能把定时任务投递到 MCP 只读会话' }
  if (chat.parentId) return { ok: false, code: 'schedule_target_invalid', message: '不能把定时任务投递到子智能体会话' }
  return null
}

function decodeTask(raw: any): ScheduleTask | null {
  if (!raw || typeof raw !== 'object') return null
  const id = String(raw.id || '').trim()
  const title = String(raw.title || '').trim()
  const prompt = String(raw.prompt || '').trim()
  if (!id || !title || !prompt) return null
  const timingCheck = normalizeTiming(raw.timing)
  if (!timingCheck.ok || !timingCheck.timing) return null
  const target = sanitizeTarget(raw.target)
  if (!target) return null
  const status = raw.status === 'paused' || raw.status === 'ended' ? raw.status : 'active'
  const scheduledAt = typeof raw.scheduledAt === 'string' && Number.isFinite(Date.parse(raw.scheduledAt))
    ? new Date(raw.scheduledAt).toISOString()
    : new Date(nextOccurrence(timingCheck.timing, Date.now()) || Date.now()).toISOString()
  const history: ScheduleReceipt[] = Array.isArray(raw.deliveryHistory)
    ? raw.deliveryHistory.filter((r: any) => r && typeof r.scheduledAt === 'string').slice(-MAX_HISTORY)
    : []
  return {
    id,
    title,
    prompt,
    timing: timingCheck.timing,
    target,
    status,
    scheduledAt,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : nowIso(),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : nowIso(),
    ...(typeof raw.createdByChatId === 'string' && raw.createdByChatId.trim() ? { createdByChatId: raw.createdByChatId.trim() } : {}),
    ...(Array.isArray(raw.involvedChatIds) ? { involvedChatIds: raw.involvedChatIds.map(String).filter(Boolean) } : {}),
    ...(raw.lastDelivery && typeof raw.lastDelivery === 'object' ? { lastDelivery: raw.lastDelivery } : {}),
    deliveryHistory: history,
    ...(raw.execution && typeof raw.execution === 'object' ? { execution: raw.execution } : {}),
    ...(raw.pending && typeof raw.pending === 'object' ? { pending: raw.pending } : {}),
  }
}

export async function loadSchedules(): Promise<void> {
  if (loaded) return
  loaded = true
  try {
    const text = await fsp.readFile(filePath(), 'utf8')
    const parsed = JSON.parse(text)
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.tasks) ? parsed.tasks : [])
    tasks = (list as any[]).map((raw) => decodeTask(raw)).filter((t): t is ScheduleTask => !!t)
  } catch (e: any) {
    if (e?.code !== 'ENOENT') {
      console.warn('[schedule] 读取任务文件失败，按空任务启动:', e)
      try { await fsp.copyFile(filePath(), `${filePath()}.corrupt-${Date.now()}`) } catch { /* 忽略 */ }
    }
    tasks = []
  }
  armTimer()
  startExecutionMonitor()
}

async function persist(): Promise<void> {
  try {
    await fsp.mkdir(app.getPath('userData'), { recursive: true }).catch(() => {})
    await atomicWrite(filePath(), JSON.stringify({ version: VERSION, savedAt: nowIso(), tasks }))
  } catch (e) {
    console.error('[schedule] 写入失败:', e)
  }
}

// ---------------- 计时 ----------------

function armTimer(): void {
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
  const next = tasks
    .filter((t) => t.status === 'active')
    .map((t) => Date.parse(t.scheduledAt))
    .filter((ms) => Number.isFinite(ms))
    .sort((a, b) => a - b)[0]
  if (!next) return
  const delay = Math.max(0, Math.min(next - Date.now(), 2 ** 31 - 1))
  timer = setTimeout(() => {
    timer = null
    void fireDue()
  }, delay)
  // 主进程退出时不要因为这个定时器挂住
  if (typeof (timer as any)?.unref === 'function') (timer as any).unref()
}

/** 触发所有到点任务（错过只补最近一次：推进到「现在之后」的第一次） */
export async function fireDue(): Promise<void> {
  await loadSchedules()
  const now = Date.now()
  let changed = false
  for (const task of tasks) {
    if (task.status !== 'active') continue
    const at = Date.parse(task.scheduledAt)
    if (!Number.isFinite(at) || at > now) continue
    // 复用目标同一时间只允许一个执行槽；上一次还在跑时跳过本次发生时刻。
    if (task.execution && (task.execution.status === 'queued' || task.execution.status === 'running')) {
      const next = nextOccurrence(task.timing, now)
      if (next) task.scheduledAt = new Date(next).toISOString()
      else task.status = 'ended'
      task.updatedAt = nowIso()
      changed = true
      continue
    }
    const targetError = await validateTarget(task.target)
    if (targetError) {
      task.status = 'ended'
      task.updatedAt = nowIso()
      changed = true
      continue
    }
    const occurrenceIso = new Date(at).toISOString()
    const pending: SchedulePending = {
      scheduledAt: occurrenceIso,
      createdAt: nowIso(),
      prompt: task.prompt,
      title: task.title,
      target: { ...task.target },
    }
    // 同一任务连错多次也只保留最近一次待投递
    task.pending = pending
    changed = true
    // 推进到下一次（中间错过的全部合并）
    let next = nextOccurrence(task.timing, now)
    // 最小投递间隔（`new_chat` 每次新建会话更贵，DSH 同样有间隔）
    for (let i = 0; next && i < 5; i++) {
      const last = task.lastDelivery ? Date.parse(task.lastDelivery.deliveredAt) : 0
      if (!last || next - last >= MIN_DELIVERY_GAP_MS) break
      next = nextOccurrence(task.timing, Math.max(next, last + MIN_DELIVERY_GAP_MS))
    }
    if (next) task.scheduledAt = new Date(next).toISOString()
    else task.status = 'ended'
    task.updatedAt = nowIso()
    emitDeliver(task, pending)
  }
  if (changed) {
    await persist()
    emitChanged()
  }
  armTimer()
}

// ---------------- 查询 ----------------

export function listTasks(query: { active?: boolean; limit?: number; offset?: number } = {}) {
  const limit = Math.max(1, Math.min(500, Number(query.limit) || 100))
  const offset = Math.max(0, Number(query.offset) || 0)
  let list = tasks.slice()
  if (query.active === true) list = list.filter((t) => t.status === 'active')
  if (query.active === false) list = list.filter((t) => t.status !== 'active')
  list.sort((a, b) => {
    const aActive = a.status === 'active' ? 0 : 1
    const bActive = b.status === 'active' ? 0 : 1
    if (aActive !== bActive) return aActive - bActive
    if (aActive === 0) return Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt)
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
  })
  return { items: list.slice(offset, offset + limit), total: list.length, limit, offset }
}

export function viewTask(id: string): ScheduleResult<{ task: ScheduleTask }> {
  const task = tasks.find((t) => t.id === id)
  if (!task) return { ok: false, code: 'schedule_not_found', message: '任务不存在' }
  return { ok: true, task }
}

export function taskHistory(id: string, limit = 50) {
  const task = tasks.find((t) => t.id === id)
  if (!task) return { ok: false as const, code: 'schedule_not_found', message: '任务不存在' }
  const n = Math.max(1, Math.min(MAX_HISTORY, Number(limit) || 50))
  return { ok: true as const, records: task.deliveryHistory.slice(-n).reverse() }
}

/** 尚未被渲染层确认的投递（启动时 / 窗口恢复后补投） */
export function pendingDeliveries(): Array<{ taskId: string; title: string; pending: SchedulePending }> {
  return tasks
    .filter((t) => !!t.pending)
    .map((t) => ({ taskId: t.id, title: t.title, pending: t.pending as SchedulePending }))
}

// ---------------- 增删改 ----------------

function validateBasics(title: string, prompt: string): ScheduleError | null {
  if (!title.trim()) return { ok: false, code: 'schedule_input_invalid', message: '标题不能为空' }
  if (title.trim().length > 120) return { ok: false, code: 'schedule_input_invalid', message: '标题最多 120 字' }
  if (!prompt.trim()) return { ok: false, code: 'schedule_input_invalid', message: '指令不能为空' }
  return null
}

export interface CreateInput {
  title: string
  prompt: string
  timing: any
  target: any
  createdByChatId?: string
  involvedChatIds?: string[]
}

export async function createTask(input: CreateInput): Promise<ScheduleResult<{ task: ScheduleTask }>> {
  await loadSchedules()
  const title = String(input?.title || '').trim()
  const prompt = String(input?.prompt || '').trim()
  const basic = validateBasics(title, prompt)
  if (basic) return basic
  const timingCheck = normalizeTiming(input?.timing)
  if (!timingCheck.ok || !timingCheck.timing) {
    return { ok: false, code: 'schedule_input_invalid', message: timingCheck.message || '时间规则不合法' }
  }
  const target = sanitizeTarget(input?.target)
  if (!target) return { ok: false, code: 'schedule_input_invalid', message: '目的地不合法' }
  const targetError = await validateTarget(target)
  if (targetError) return targetError
  const first = nextOccurrence(timingCheck.timing, Date.now())
  if (!first) return { ok: false, code: 'schedule_input_invalid', message: '这次时间规则没有未来的发生时刻' }
  const task: ScheduleTask = {
    id: newId(),
    title,
    prompt,
    timing: timingCheck.timing,
    target,
    status: 'active',
    scheduledAt: new Date(first).toISOString(),
    createdAt: nowIso(),
    updatedAt: nowIso(),
    ...(input.createdByChatId ? { createdByChatId: String(input.createdByChatId) } : {}),
    involvedChatIds: Array.from(new Set([
      ...(Array.isArray(input.involvedChatIds) ? input.involvedChatIds.map(String).filter(Boolean) : []),
      ...(input.createdByChatId ? [String(input.createdByChatId)] : []),
      ...(target.kind === 'chat' && target.chatId ? [target.chatId] : []),
    ])),
    deliveryHistory: [],
  }
  tasks.push(task)
  await persist()
  armTimer()
  emitChanged()
  return { ok: true, task }
}

export interface UpdateInput {
  id: string
  action: 'update' | 'delete'
  patch?: { title?: string; prompt?: string; timing?: any; target?: any; active?: boolean }
  expectedUpdatedAt?: string | null
}

export async function editTask(input: UpdateInput): Promise<ScheduleResult<{ task?: ScheduleTask; deleted?: boolean }>> {
  await loadSchedules()
  const task = tasks.find((t) => t.id === input?.id)
  if (!task) return { ok: false, code: 'schedule_not_found', message: '任务不存在' }
  if (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== null && input.expectedUpdatedAt !== task.updatedAt) {
    return { ok: false, code: 'schedule_conflict', message: '任务已被其它地方修改，请刷新后重试' }
  }
  if (input.action === 'delete') {
    tasks = tasks.filter((t) => t.id !== task.id)
    await persist()
    armTimer()
    emitChanged()
    return { ok: true, deleted: true }
  }
  const patch = input.patch || {}
  if (patch.title !== undefined) {
    const title = String(patch.title).trim()
    if (!title) return { ok: false, code: 'schedule_input_invalid', message: '标题不能为空' }
    if (title.length > 120) return { ok: false, code: 'schedule_input_invalid', message: '标题最多 120 字' }
    task.title = title
  }
  if (patch.prompt !== undefined) {
    const prompt = String(patch.prompt).trim()
    if (!prompt) return { ok: false, code: 'schedule_input_invalid', message: '指令不能为空' }
    task.prompt = prompt
  }
  if (patch.timing !== undefined) {
    const check = normalizeTiming(patch.timing)
    if (!check.ok || !check.timing) {
      return { ok: false, code: 'schedule_input_invalid', message: check.message || '时间规则不合法' }
    }
    task.timing = check.timing
    const next = nextOccurrence(task.timing, Date.now())
    if (!next) return { ok: false, code: 'schedule_input_invalid', message: '这次时间规则没有未来的发生时刻' }
    task.scheduledAt = new Date(next).toISOString()
    task.status = 'active'
  }
  if (patch.target !== undefined) {
    const target = sanitizeTarget(patch.target)
    if (!target) return { ok: false, code: 'schedule_input_invalid', message: '目的地不合法' }
    const targetError = await validateTarget(target)
    if (targetError) return targetError
    task.target = target
    task.involvedChatIds = Array.from(new Set([
      ...(Array.isArray(task.involvedChatIds) ? task.involvedChatIds : []),
      ...(task.createdByChatId ? [task.createdByChatId] : []),
      ...(target.kind === 'chat' && target.chatId ? [target.chatId] : []),
    ]))
  }
  if (patch.active !== undefined) {
    if (patch.active) {
      const next = nextOccurrence(task.timing, Date.now())
      if (!next) return { ok: false, code: 'schedule_input_invalid', message: '没有未来的发生时刻，无法恢复' }
      task.status = 'active'
      task.scheduledAt = new Date(next).toISOString()
    } else {
      task.status = 'paused'
    }
  }
  task.updatedAt = nowIso()
  await persist()
  armTimer()
  emitChanged()
  return { ok: true, task }
}

/** 立即执行：投递一次，但**不移动**下一次发生时刻（DSH 同语义） */
export async function runTaskNow(id: string): Promise<ScheduleResult<{ pending: SchedulePending }>> {
  await loadSchedules()
  const task = tasks.find((t) => t.id === id)
  if (!task) return { ok: false, code: 'schedule_not_found', message: '任务不存在' }
  if (task.status === 'ended') return { ok: false, code: 'schedule_input_invalid', message: '任务已结束，先恢复再执行' }
  if (task.execution && (task.execution.status === 'queued' || task.execution.status === 'running')) {
    return { ok: false, code: 'schedule_busy', message: '该任务上一次投递仍在执行，请稍后再试' }
  }
  const targetError = await validateTarget(task.target)
  if (targetError) return targetError
  const pending: SchedulePending = {
    scheduledAt: nowIso(),
    createdAt: nowIso(),
    prompt: task.prompt,
    title: task.title,
    target: { ...task.target },
  }
  task.pending = pending
  task.updatedAt = nowIso()
  await persist()
  emitDeliver(task, pending)
  emitChanged()
  return { ok: true, pending }
}

/**
 * 渲染层确认「已入队」：写回执 + 清 pending。
 * `chatId` 用于 `new_chat_once` 首次投递后回填目标；`new_chat` 只记历史。
 */
export async function ackDelivery(input: {
  taskId: string
  scheduledAt: string
  chatId?: string
}): Promise<ScheduleResult<{ task: ScheduleTask }>> {
  await loadSchedules()
  const task = tasks.find((t) => t.id === input?.taskId)
  if (!task) return { ok: false, code: 'schedule_not_found', message: '任务不存在' }
  const pending = task.pending
  if (!pending || pending.scheduledAt !== input.scheduledAt) {
    // 已被其它窗口确认 / 已被更新的投递覆盖：幂等返回
    return { ok: true, task }
  }
  const receipt: ScheduleReceipt = {
    scheduledAt: pending.scheduledAt,
    deliveredAt: nowIso(),
    prompt: pending.prompt,
    ...(input.chatId ? { chatId: input.chatId } : (pending.chatId ? { chatId: pending.chatId } : {})),
  }
  task.lastDelivery = receipt
  task.deliveryHistory = [...task.deliveryHistory, receipt].slice(-MAX_HISTORY)
  if (receipt.chatId) {
    const ids = Array.isArray(task.involvedChatIds) ? task.involvedChatIds : []
    if (!ids.includes(receipt.chatId)) task.involvedChatIds = [...ids, receipt.chatId].slice(-MAX_HISTORY)
  }
  if (task.target.kind === 'new_chat_once' && !task.target.chatId && receipt.chatId) {
    task.target.chatId = receipt.chatId
  }
  const execChatId = receipt.chatId || task.target.chatId
  task.execution = execChatId ? {
    taskId: task.id,
    scheduledAt: receipt.scheduledAt,
    chatId: execChatId,
    status: 'queued',
    startedAt: receipt.deliveredAt,
  } : null
  task.pending = null
  task.updatedAt = nowIso()
  await persist()
  emitChanged()
  return { ok: true, task }
}

/**
 * 渲染层直接回报本次投递对应的本轮执行状态（比轮询聊天消息更及时、准确）。
 * 只更新 `task.execution`，不改投递回执/下一次发生时刻；同一 occurrence 的后续回报
 * （含失败后定时队列重试成功）可以覆盖旧终态，旧 occurrence 的迟到回报直接忽略。
 */
export async function reportExecution(input: {
  taskId: string
  scheduledAt: string
  chatId?: string
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  summary?: string
  error?: string
}): Promise<ScheduleResult<{ task: ScheduleTask }>> {
  await loadSchedules()
  const task = tasks.find((t) => t.id === input?.taskId)
  if (!task) return { ok: false, code: 'schedule_not_found', message: '任务不存在' }
  const status = input?.status
  if (!['queued', 'running', 'completed', 'failed', 'cancelled'].includes(String(status))) {
    return { ok: false, code: 'schedule_input_invalid', message: '执行状态不合法' }
  }
  const scheduledAt = String(input?.scheduledAt || '')
  const current = task.execution
  if (!scheduledAt || (current && current.scheduledAt !== scheduledAt)) return { ok: true, task }
  if (!current && !input.chatId) return { ok: true, task }
  const now = nowIso()
  const terminal = status === 'completed' || status === 'failed' || status === 'cancelled'
  task.execution = {
    taskId: task.id,
    scheduledAt,
    ...(input.chatId || current?.chatId ? { chatId: input.chatId || current?.chatId } : {}),
    status,
    startedAt: current?.startedAt || now,
    ...(terminal ? { endedAt: now } : {}),
    ...(input.summary ? { summary: String(input.summary).slice(0, 500) } : current?.summary ? { summary: current.summary } : {}),
    ...(input.error ? { error: String(input.error).slice(0, 1000) } : {}),
  }
  if (input.chatId) {
    const ids = Array.isArray(task.involvedChatIds) ? task.involvedChatIds : []
    if (!ids.includes(input.chatId)) task.involvedChatIds = [...ids, input.chatId].slice(-MAX_HISTORY)
  }
  task.updatedAt = now
  await persist()
  emitChanged()
  return { ok: true, task }
}

// ---------------- 执行状态（投递 ≠ 执行） ----------------

const EXECUTION_STALE_MS = 2 * 60 * 60 * 1000
const EXECUTION_NO_START_MS = 15 * 60 * 1000
let executionTimer: ReturnType<typeof setInterval> | null = null

function startExecutionMonitor(): void {
  if (executionTimer) return
  executionTimer = setInterval(() => { void refreshExecutions() }, 10_000)
  if (typeof (executionTimer as any)?.unref === 'function') (executionTimer as any).unref()
}

async function refreshExecutions(): Promise<void> {
  await loadSchedules()
  let changed = false
  for (const task of tasks) {
    const exec = task.execution
    if (!exec || exec.status === 'completed' || exec.status === 'failed' || exec.status === 'cancelled') continue
    const chatId = exec.chatId || task.target.chatId
    if (!chatId) continue
    const chat = await loadChat(chatId).catch(() => null)
    if (!chat) {
      task.execution = { ...exec, status: 'failed', endedAt: nowIso(), error: '目标会话已不存在' }
      changed = true
      continue
    }
    const deliveredAt = Date.parse(exec.startedAt) || 0
    const messages = Array.isArray(chat.messages) ? chat.messages : []
    let userIndex = -1
    for (let i = 0; i < messages.length; i++) {
      const m: any = messages[i]
      if (!m || m.role !== 'user') continue
      const ts = Number(m.timestamp) || 0
      if (ts + 5000 < deliveredAt) continue
      if ((m.scheduleId && String(m.scheduleId) === task.id) || String(m.content || '').trim() === task.prompt.trim()) {
        userIndex = i
        break
      }
    }
    if (userIndex < 0) {
      if (Date.now() - deliveredAt > EXECUTION_NO_START_MS && !chat.isGenerating) {
        task.execution = { ...exec, status: 'failed', endedAt: nowIso(), error: '投递后未在目标会话中开始执行' }
        changed = true
      }
      continue
    }
    const reply: any = messages.slice(userIndex + 1).find((m: any) => m?.role === 'assistant')
    if (reply && reply.isExecuting !== true && String(reply.content || '').trim()) {
      task.execution = {
        ...exec,
        status: 'completed',
        endedAt: nowIso(),
        summary: String(reply.content).slice(0, 500),
      }
      changed = true
    } else if (reply?.isExecuting === true || chat.isGenerating === true) {
      if (exec.status !== 'running') {
        task.execution = { ...exec, status: 'running' }
        changed = true
      }
    } else if (Date.now() - deliveredAt > EXECUTION_STALE_MS) {
      task.execution = { ...exec, status: 'failed', endedAt: nowIso(), error: '执行超时或没有产生回复' }
      changed = true
    }
  }
  if (changed) {
    await persist()
    emitChanged()
  }
}

/** 外部事件投递（对应 DSH 的 ctx.schedule.submit）：不消耗定时发生时刻。 */
export async function submitToTask(id: string, text: string): Promise<ScheduleResult<{ pending: SchedulePending }>> {
  await loadSchedules()
  const task = tasks.find((t) => t.id === id)
  if (!task) return { ok: false, code: 'schedule_not_found', message: '任务不存在' }
  if (task.status !== 'active') return { ok: false, code: 'schedule_input_invalid', message: '任务未开启' }
  const content = String(text || '').trim()
  if (!content) return { ok: false, code: 'schedule_input_invalid', message: '投递内容不能为空' }
  const targetError = await validateTarget(task.target)
  if (targetError) return targetError
  const pending: SchedulePending = {
    scheduledAt: nowIso(),
    createdAt: nowIso(),
    prompt: content,
    title: task.title,
    target: { ...task.target },
  }
  task.pending = pending
  task.updatedAt = nowIso()
  await persist()
  emitDeliver(task, pending)
  emitChanged()
  return { ok: true, pending }
}

/** 目标聊天归档 / 删除：删除其任务（DSH 的 archiveAdmission） */
export async function disposeForChat(chatId: string): Promise<{ removed: number }> {
  await loadSchedules()
  if (!chatId) return { removed: 0 }
  const before = tasks.length
  tasks = tasks.filter((t) => {
    if (t.target.chatId !== chatId) return true
    if (t.target.kind === 'chat') return false
    // new_chat_once：清掉失效绑定，下次投递重新创建；任务本身保留。
    delete t.target.chatId
    t.execution = null
    t.updatedAt = nowIso()
    return true
  })
  const removed = before - tasks.length
  if (removed) {
    await persist()
    armTimer()
    emitChanged()
  }
  return { removed }
}

/** 清理全部已结束任务（暂停与活动保留） */
export async function deleteInactive(): Promise<{ removed: number }> {
  await loadSchedules()
  const before = tasks.length
  tasks = tasks.filter((t) => t.status !== 'ended')
  const removed = before - tasks.length
  if (removed) {
    await persist()
    emitChanged()
  }
  return { removed }
}

/** 供工具 / UI 的描述（任务 + 人类可读时间） */
export function decorateTask(task: ScheduleTask, zh = true) {
  return {
    ...task,
    scheduledAtLocal: new Date(task.scheduledAt).toLocaleString(zh ? 'zh-CN' : 'en-US', { hour12: false }),
    scheduleText: describeTiming(task.timing, zh),
  }
}
