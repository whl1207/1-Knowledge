/**
 * agentBridge.ts — Agent 循环的渲染进程桥接层
 *
 * 把 `window.dsh.agent.*`（IPC）封装为带**本地状态投影**的会话视图：
 * - 单例订阅 `agent:event`，把事件流投影为 `AgentSessionView`
 *   （status / turn / step / 流式文本 / 工具调用卡片 / plan / todos / 提问）；
 * - UI 组件订阅视图变化即可实时渲染，无需各自解析事件；
 * - 提供 create/send/steer/inject/cancel/answer/dispose 的异步封装与
 *   restore/refreshAll（页面刷新后恢复已存活的 agent）。
 *
 * 这是"聊天执行从 home.vue 拆分"的渲染侧核心：home.vue 只负责输入与消息
 * 列表，执行细节（循环/工具/状态）都在 agent 循环 + 本桥接层。
 */

import type { AgentEvent, AgentOptions, AgentStateView, AgentStatus, AgentStepUsage, TodoItem, AgentCompactionKind, AskUserAnswer, AskUserQuestion, RunReport, AgentGoal } from '@/types/agent'
import type { EditDiffPreview } from '@/shared/editDiff'
import type { PtcRunPreview } from '@/types/tool'
import { lanAgentTransport } from '@/platform/lanAgentClient'
import { rendererAgentTransport } from '@/platform/rendererAgent'
import { isHostGuestRuntime } from '@/platform'
import { aikmDsh, aikmIpcAvailable } from '@/lib/aikmIpc'
import { estimateTokens } from '@/shared/contextBudget'

/**
 * 传输层：桌面端 = `window.dsh.agent`（IPC），网页端（局域网共享）= `/api/agent/*`（HTTP + SSE）。
 * 除这四个方法外，其余可选能力（sdkDocs / declareConcurrency / 渲染层任务）在网页端不可用。
 */
interface AgentTransport {
  create(options: AgentOptions): Promise<{ id: string }>
  send(id: string, content: string, source?: string, images?: string[]): Promise<{ success: boolean }>
  steer(id: string, content: string): Promise<{ success: boolean; reason?: string }>
  inject(id: string, content: string): Promise<{ success: boolean }>
  cancel(id: string, cause?: string, keepInbox?: boolean): Promise<{ success: boolean }>
  answer(id: string, askId: string, message?: string, answers?: AskUserAnswer[]): Promise<{ success: boolean }>
  setGoal?(id: string, patch: Record<string, unknown> | null): Promise<{ goal: AgentGoal | null }>
  setPlanMode?(id: string, enabled: boolean): Promise<{ enabled: boolean }>
  subagents?(id: string): Promise<import('@/shared/subagentCatalog').SubagentCatalogSnapshot>
  subagentTranscript?(id: string): Promise<Array<{ role: string; content: string; name?: string }>>
  resumeSubagent?(parentId: string, childId: string, message: string): Promise<any>
  closeSubagent?(parentId: string, childId: string): Promise<any>
  dispose(id: string): Promise<{ success: boolean }>
  list(): Promise<any[]>
  state(id: string): Promise<AgentStateView>
  onEvent(cb: (ev: AgentEvent) => void): () => void
  /** 仅桌面端：PTC SDK 声明文本 / 编排级并发声明 / 渲染层任务接缝 */
  sdkDocs?(scope?: string, whitelist?: string[]): Promise<string>
  declareConcurrency?(scopeId: string, concurrency: number): Promise<{ success: boolean }>
  revokeConcurrency?(scopeId: string): Promise<{ success: boolean }>
}

/** 网页端（无窗口壳）判定：安卓壳 / 局域网访客 / 本地浏览器都属于这一类（都能跑渲染层智能体循环） */
function isBrowserRuntime(): boolean {
  return typeof window !== 'undefined' && !aikmIpcAvailable()
}

/** 渲染层所在浏览器的 IANA 时区（拿不到返回空串；供时间读数使用） */
function browserTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return typeof zone === 'string' ? zone : ''
  } catch {
    return ''
  }
}

/**
 * 解析当前环境的智能体传输层：
 * 1. 桌面端 → 主进程（`window.dsh.agent`，IPC）；
 * 2. 局域网访客网页（主机注入了 `__AIKM_HOST__`）→ 主机（`/api/agent/*`，HTTP + SSE）；
 * 3. 其余（**安卓壳 / 本地浏览器**）→ **渲染层智能体循环**（`platform/rendererAgent`）：
 *    没有主进程可依托，就在页面里跑循环，用平台能力（文件端口 / 检索 / 联网）执行工具。
 */
function resolveTransport(): AgentTransport | null {
  const dsh = aikmDsh?.agent
  if (dsh) return dsh as AgentTransport
  if (isHostGuestRuntime()) return lanAgentTransport as unknown as AgentTransport
  if (isBrowserRuntime()) return rendererAgentTransport() as unknown as AgentTransport
  return null
}

// ---------------------------------------------------------------------------
// 视图类型
// ---------------------------------------------------------------------------

export interface ToolCallView {
  callId: string
  name: string
  args: any
  status: 'running' | 'success' | 'error'
  result?: any
  error?: string
  /** UI 专用预览（编辑类差异 / PTC 程序内子调用入参；均不进模型上下文） */
  preview?: EditDiffPreview | PtcRunPreview
  startTime: number
  endTime?: number
  /** 工具参数原始累积串（agent/tool-args 流式累积；尽力解析为 args，失败时保留原文） */
  _argsRaw?: string
}

export interface StepView {
  turn: number
  step: number
  /** 流式增量（assistant/chunk 累积） */
  stream: string
  /** 完整内容（assistant/message 后） */
  content: string
  /** 思维链（assistant/reasoning 流式累积，全量文本） */
  reasoning: string
  toolCalls: ToolCallView[]
  startTime: number
  endTime?: number
}

/**
 * 上下文压缩状态（主进程 `agent/compaction` 事件投影）。
 * 供对话时间线显示一张「上下文压缩」卡片：生成摘要期间为 running，结束后转 success/failed。
 */
export interface CompactionView {
  /** 递增序号：每次压缩一个新单元（单元 id 用序号，多次压缩互不覆盖） */
  seq: number
  phase: 'idle' | 'running' | 'done' | 'failed'
  kind: AgentCompactionKind
  /** 被摘要替换掉的旧消息条数（phase='done' 时有效） */
  droppedMessages?: number
  /** 压缩前这些旧消息的估算 token（只代表被替换掉的那一段） */
  tokensBefore?: number
  /** 压缩前整次请求的估算 token（历史 + 工具 schema；与 tokensAfter 同口径） */
  requestTokensBefore?: number
  /** 压缩后的请求历史估算 token（摘要 + 保留的近期尾部；供界面立即更新上下文占用） */
  tokensAfter?: number
  /** 运行中：摘要已生成的字符数 */
  chars?: number
  startTime?: number
  endTime?: number
}

export interface AgentSessionView {
  id: string
  status: AgentStatus
  label?: string
  turn: number
  step: number
  inbox: number
  plan: string | null
  planMode: boolean
  goal: AgentGoal | null
  todos: TodoItem[]
  /** 最近一个 turn 的步骤时间线 */
  steps: StepView[]
  currentStream: string
  pendingQuestion: { askId: string; question: string; questions?: AskUserQuestion[] } | null
  /** 待评审的计划（exit_plan_mode）：挂起等待用户裁决，不结束 turn */
  pendingPlanReview: { reviewId: string; plan: string } | null
  /** 最近一次运行状态上报（report_run 工具；整值替换，null = 没有/已清除） */
  runReport: RunReport | null
  /** 服务端联网搜索状态（deepseek-responses web_search_call 投影；仅 UI 展示） */
  searchStatus: { status: string; query?: string; results?: Array<{ title?: string; url?: string }>; visitedUrls?: string[] } | null
  /** 上下文压缩状态（旧轮次摘要；start 事件到达后对话时间线显示「正在压缩上下文…」） */
  compaction: CompactionView
  /**
   * 服务端搜索事件队列（按到达顺序累积；useAgentRun 用已消费序号推进，不依赖快照对比）。
   * 事件类型：reasoning（推理全量文本快照）/ search（查询词）/ open（访问网页）/ done（结果）
   */
  searchEvents: Array<{ kind: 'reasoning' | 'search' | 'open' | 'done'; at: number; text?: string; len?: number; query?: string; url?: string; results?: Array<{ title?: string; url?: string }> }>
  /**
   * 是否「本 step 的模型输出已经产生」（agent/assistant/message 到达后为 true，
   * 下一个 step-start / turn-start 时清掉）。
   *
   * 用途：运行中入队的消息要投给正在跑的 agent（steer 通道），而主进程是在**一个 step 结束后**
   * 才 `claimPendingSteer()` 领取——本标志就是渲染层能拿到的、最接近该边界的时机。
   * 若在 step 中途投递，主进程本 step 不会领取，turn 恰好收尾时那条 steer 会变成
   * 「没人监听的游离 turn」；等到本标志为真再投就不会有这个问题。
   */
  stepSettled: boolean
  /** 本 view 生命周期内「step 输出已产生」的次数（供外部做去重/触发判断） */
  stepSettleCount: number
  /**
   * 本 step 是否「模型已给出工具调用、但还有工具没跑完」。
   *
   * 用途：判断本 step 是否还在工具阶段（界面用来显示"工具执行中"的形态）。
   *
   * 注意（踩过的坑）：**不要**用它当 steer 的投递闸门。等 `awaitingTools=false` 时，
   * 主进程已经在该 step 末尾 `claimPendingSteer()` 过了，投进去只能等**下一个** step
   * 才被领取——插队看起来就像没生效。正确的做法是「本 step 有工具调用就投」
   * （见 home.vue 的 canDeliver）：必然还有下一步，且能赶在本次 claim 之前进 inbox。
   */
  awaitingTools: boolean
  lastError?: string
  /** 运行期非致命提示（如 max_tokens 截断后自动续跑）：与 lastError 分开，不参与"会话失败"判定 */
  notice?: string
  disposed: boolean
  /** 本会话发出的最后一条完整 assistant 消息（供聊天区渲染） */
  lastAssistantContent: string
  /** 是否服务端搜索会话（deepseek-responses + web_search）：决定推理是否走事件队列切分思考段 */
  serverSearch: boolean
  /** 最近一步 LLM 的真实 token 用量（promptTokens = 真实上下文占用） */
  lastUsage?: AgentStepUsage
  /**
   * 最近一步的推理速度（tok/s = 该步 completionTokens / 模型请求耗时）。
   * 与「整条消息耗时」不同：不含工具执行与排队，界面上显示才与 DSH 的 xx tok/s 同口径。
   */
  lastSpeed?: number
  /** 最近一步模型请求总耗时（毫秒，不含工具执行） */
  lastGenMs?: number
  /** 最近一步首 token 延迟（毫秒） */
  lastTtftMs?: number
  /** 估算校准系数（主进程实测的「真实/估算」比值；渲染层按来源 + 模型持久化后回传复用） */
  tokenScale?: number
  /** 本会话累计消耗 token 数（所有 step 的 totalTokens 之和） */
  usageTotal: number
  /**
   * 本 turn（本轮任务）累计消耗 token 数。
   * 与 usageTotal 分开：跨轮 resume 时同一会话里会跑多个 turn，界面右上角
   * 「对话消耗」要按**单轮/单条消息**口径统计，不能把上一轮的用量带进新消息。
   */
  turnUsageTotal: number
  /** 本 turn 所有 step 的 prompt token 之和（缓存命中率的分母） */
  turnPromptTotal: number
  /** 本 turn 所有 step 命中「前缀缓存」的 prompt token 之和 */
  turnCachedTotal: number
  /** 本 turn 是否有任一步回报了缓存字段（来源不报缓存时界面不显示缓存比例） */
  turnCacheReported: boolean
}

type Listener = (view: AgentSessionView) => void

// ---------------------------------------------------------------------------
// 桥接实现
// ---------------------------------------------------------------------------

function createView(id: string, label?: string): AgentSessionView {
  return {
    id,
    status: 'idle',
    label,
    turn: 0,
    step: 0,
    inbox: 0,
    plan: null,
    planMode: false,
    goal: null,
    todos: [],
    steps: [],
    currentStream: '',
    pendingQuestion: null,
    pendingPlanReview: null,
    runReport: null,
    searchStatus: null,
    compaction: { seq: 0, phase: 'idle', kind: 'auto' },
    searchEvents: [],
    disposed: false,
    lastAssistantContent: '',
    serverSearch: false,
    usageTotal: 0,
    turnUsageTotal: 0,
    turnPromptTotal: 0,
    turnCachedTotal: 0,
    turnCacheReported: false,
    stepSettled: false,
    stepSettleCount: 0,
    awaitingTools: false,
  }
}

/** 实时桥接只保留 UI 需要的工具结果摘要，避免多个 MCP 会话把整页网页文本都驻留内存。 */
function capBridgeValue(value: any, budget = 20_000): any {
  if (value == null) return value
  if (typeof value === 'string') return value.length > budget ? `${value.slice(0, budget)}…` : value
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => capBridgeValue(v, Math.max(1000, Math.floor(budget / 4))))
  const out: any = {}
  let left = budget
  for (const [k, v] of Object.entries(value).slice(0, 50)) {
    if (left <= 0) break
    const next = capBridgeValue(v, Math.max(1000, Math.min(left, 6000)))
    out[k] = next
    left -= typeof next === 'string' ? next.length : 1000
  }
  return out
}

class AgentBridge {
  private sessions = new Map<string, AgentSessionView>()
  private listeners = new Set<Listener>()
  /** 后台 MCP 会话：不把流式事件投影进渲染层，切到该会话时再恢复。 */
  private mutedSessions = new Set<string>()
  private unsub: (() => void) | null = null
  /** 工具参数流式节流（长内容写入时合并通知，避免每 chunk 全量重渲染卡顿） */
  private toolArgsTimer: ReturnType<typeof setTimeout> | null = null
  /** 正文/思考流式通知合并：每帧最多一次，避免 100 tok/s 时每条 chunk 都投影整轮步骤。 */
  private streamNotifyTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** 传输层解析结果（避免每事件都探测 window） */
  private cachedTransport: AgentTransport | null = null

  /** 惰性订阅事件流（只在真正使用时订阅一次） */
  private ensureSubscribed(): void {
    if (this.unsub) return
    const transport = this.transportOrNull()
    if (!transport) return
    this.unsub = transport.onEvent((ev) => this.onEvent(ev))
  }

  private transportOrNull(): AgentTransport | null {
    // 只用命中的结果做缓存：null 可能是「预加载尚未注入」的瞬时状态，不应粘住
    if (this.cachedTransport) return this.cachedTransport
    const transport = resolveTransport()
    if (transport) this.cachedTransport = transport
    return transport
  }

  /** 取传输层（不可用时抛错，fail-loud） */
  private dshAgent(): AgentTransport {
    const transport = this.transportOrNull()
    if (!transport) {
      throw new Error('智能体不可用：桌面端需宿主 agent IPC（aikmDsh.agent）；安卓 / 网页端需能装载渲染层智能体循环')
    }
    return transport
  }

  get available(): boolean {
    return !!this.transportOrNull()
  }

  /**
   * 把 options 净化为纯 JSON（structured clone 安全）。
   * 即使 preload 未同步（旧构建），这里也保证不把 Vue reactive proxy /
   * 类实例等非克隆对象送进 IPC。
   */
  private sanitizeOptions(options: AgentOptions): AgentOptions {
    try {
      return JSON.parse(JSON.stringify(options))
    } catch (e) {
      console.error('[agentBridge] options 无法 JSON 序列化:', e)
      throw new Error('智能体配置包含无法序列化的值（可能混入了响应式对象/函数）')
    }
  }

  get(id: string): AgentSessionView | undefined {
    return this.sessions.get(id)
  }

  /** 设置后台静音会话（只影响渲染层投影，不影响主进程执行）。 */
  setMutedSessions(ids: string[]): void {
    this.mutedSessions = new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))
  }

  /** 外部挂接（如 MCP 会话镜像）恢复后手动触发一次投影通知。 */
  refresh(id: string): void {
    this.notify(String(id || ''))
  }

  list(): AgentSessionView[] {
    return Array.from(this.sessions.values())
  }

  /** 创建 agent 会话并返回视图 */
  async create(options: AgentOptions): Promise<AgentSessionView> {
    this.ensureSubscribed()
    const agent = this.dshAgent()
    // 浏览器时区：主进程与渲染层通常同机，但局域网访客 / 远程宿主可能不同。
    // 只在调用方没显式传时补上，供「时间读数」按用户所在时区解释日期与时间。
    const withZone: AgentOptions = options.timeZone
      ? options
      : { ...options, timeZone: browserTimeZone() }
    const { id } = await agent.create(this.sanitizeOptions(withZone))
    // 创建期间可能已有事件到达（onEvent 发现未知会话会先建占位视图）：
    // 此时必须沿用该视图，否则新空视图会覆盖已投影的状态/步骤（网页端 SSE 更易命中）。
    const existing = this.sessions.get(id)
    if (existing) {
      // 会话被 dispose 后同一份日志又被 resume：复用视图对象，但必须重置生命周期字段，
      // 否则 UI 会一直认为它已销毁。
      if (existing.disposed) Object.assign(existing, createView(id, options.label))
      if (!existing.label) existing.label = options.label
      return existing
    }
    const view = createView(id, options.label)
    // 注意：DeepSeek Responses 的服务端联网搜索已被官方移除（内置 web_search 被忽略），
    // 联网搜索改由本地 web_search 工具承担 → 不再存在「服务端搜索会话」的推理切分特例
    view.serverSearch = false
    this.sessions.set(id, view)
    return view
  }

  /**
   * 拉一次会话状态快照（**不建立视图**）。
   *
   * 与 `restore()` 的区别：会话可能早已结束（进程重启后的旧会话），此时主进程会
   * 从**日志折叠**出 plan / todos / 待裁决的计划评审；调用方只想读这份事实，
   * 不希望因此往 sessions 里塞一个假视图。拉不到（会话与日志都不在）返回 undefined。
   */
  async fetchState(id: string): Promise<AgentStateView | undefined> {
    this.ensureSubscribed()
    return await this.dshAgent().state(id).catch(() => undefined)
  }

  /** 页面刷新后恢复一个仍存活的 agent（从主进程拉状态） */
  async restore(id: string): Promise<AgentSessionView | undefined> {
    this.ensureSubscribed()
    const agent = this.dshAgent()
    const state: AgentStateView | undefined = await agent.state(id).catch(() => undefined)
    if (!state) return undefined
    let view = this.sessions.get(id)
    if (!view) {
      view = createView(id, state.label)
      this.sessions.set(id, view)
    }
    view.status = state.status
    view.turn = state.turn
    view.step = state.step
    view.plan = state.plan
    view.planMode = !!state.planMode
    view.goal = state.goal
    view.todos = state.todos
    view.inbox = state.pendingInbox
    view.lastError = state.lastError
    // 渲染层重载后必须把两个挂起态一并恢复，否则「正在等你的提问 / 评审」在界面上凭空消失
    // （主进程仍挂着 Promise，用户却再也看不到入口 —— 见「待我处理」面板）。
    view.pendingQuestion = state.pendingQuestion ?? null
    view.pendingPlanReview = state.pendingPlanReview ?? null
    view.runReport = state.runReport ?? null
    return view
  }

  /** 刷新全部活跃 agent 的视图（主进程 agent:list + 状态） */
  async refreshAll(): Promise<AgentSessionView[]> {
    this.ensureSubscribed()
    const agent = this.dshAgent()
    const summaries = await agent.list()
    for (const s of summaries) {
      if (!this.sessions.has(s.id)) {
        await this.restore(s.id)
      }
    }
    // 主进程已销毁的从本地清除
    const alive = new Set<string>(summaries.map((s) => s.id))
    for (const id of Array.from(this.sessions.keys())) {
      if (!alive.has(id)) this.sessions.delete(id)
    }
    return this.list()
  }

  // ---------------- 控制 ----------------

  /**
   * 发送用户任务（source 可选：区分输入来源，如 agent-batch / swarm）。
   * `images` 为多模态附图（data URL 字符串数组）——必须是字符串：
   * IPC 前会经 sanitizeOptions/structured clone，typed array 不安全。
   */
  async send(id: string, content: string, source?: string, images?: string[]): Promise<void> {
    await this.dshAgent().send(id, content, source, images)
    const view = this.sessions.get(id)
    if (view) {
      view.lastAssistantContent = ''
      view.currentStream = ''
      // 注意：不能在这里清空 view.steps。agent/turn-start 事件会在 runTurn 内
      // 与 step-start 同步顺序地统一重置 steps；若在此清空，会与「新 turn 早期
      // 事件已到达 bridge」形成竞争——第一个 step 的 assistant/message / tool/call
      // 会因 lastStep 为空而丢失，导致新任务的第 1 步（或继续后的首个步骤）显示为空。
      this.notify(id)
    }
  }

  /**
   * 运行中「转向/引导」（steer）：投递到最近 step 边界，运行中立即消费。
   * 返回是否被受理——`false` 表示该会话本轮已结束/正在停止（主进程判定，不是新任务），
   * 调用方应改为按「新任务」发送（见 useAgentRun.steerRunningAgents）。
   */
  async steer(id: string, content: string): Promise<boolean> {
    const res = await this.dshAgent().steer(id, content)
    return res?.success !== false
  }

  async inject(id: string, content: string): Promise<void> {
    await this.dshAgent().inject(id, content)
  }

  async cancel(id: string, cause?: string, keepInbox?: boolean): Promise<void> {
    await this.dshAgent().cancel(id, cause, keepInbox)
  }

  async setGoal(id: string, patch: Record<string, unknown> | null): Promise<AgentGoal | null> {
    const t = this.dshAgent()
    if (!t.setGoal) throw new Error('当前运行方式不支持修改目标')
    const res = await t.setGoal(id, patch)
    return res.goal ?? null
  }

  /** 订阅原始 agent 事件（子智能体目录等轻量 UI 用；调用方负责退订） */
  onAgentEvent(cb: (ev: AgentEvent) => void): () => void {
    return this.dshAgent().onEvent(cb)
  }

  async setPlanMode(id: string, enabled: boolean): Promise<boolean> {
    const t = this.dshAgent()
    if (!t.setPlanMode) throw new Error('当前运行方式不支持计划模式')
    const r = await t.setPlanMode(id, enabled)
    return !!r?.enabled
  }

  async subagents(id: string): Promise<import('@/shared/subagentCatalog').SubagentCatalogSnapshot> {
    const t = this.dshAgent()
    if (!t.subagents) throw new Error('当前运行方式不支持子智能体目录')
    return await t.subagents(id)
  }

  async subagentTranscript(id: string): Promise<Array<{ role: string; content: string; name?: string }>> {
    const t = this.dshAgent()
    if (!t.subagentTranscript) throw new Error('当前运行方式不支持子智能体会话记录')
    return await t.subagentTranscript(id)
  }

  async resumeSubagent(parentId: string, childId: string, message: string): Promise<any> {
    const t = this.dshAgent()
    if (!t.resumeSubagent) throw new Error('当前运行方式不支持续聊子智能体')
    return await t.resumeSubagent(parentId, childId, message)
  }

  async closeSubagent(parentId: string, childId: string): Promise<any> {
    const t = this.dshAgent()
    if (!t.closeSubagent) throw new Error('当前运行方式不支持关闭子智能体')
    return await t.closeSubagent(parentId, childId)
  }

  async answer(id: string, askId: string, message?: string, answers?: AskUserAnswer[]): Promise<void> {
    await this.dshAgent().answer(id, askId, message, answers)
    const view = this.sessions.get(id)
    if (view) {
      // 提问与计划评审共用这条通道：清了就不会再弹同一个
      view.pendingQuestion = null
      view.pendingPlanReview = null
      this.notify(id)
    }
  }

  /** PTC（Code Mode）：获取模型可见的 SDK 声明文本（scope / 能力白名单可选） */
  async getSdkDocs(scope?: string, whitelist?: string[]): Promise<string> {
    const transport = this.dshAgent()
    if (!transport.sdkDocs) return ''
    return transport.sdkDocs(scope, whitelist)
  }

  /** 声明编排级期望并发（AgentBatch 等运行期调用：让远端模型并发跟随自身并发数） */
  async declareConcurrency(scopeId: string, concurrency: number): Promise<void> {
    try { await this.dshAgent().declareConcurrency?.(scopeId, concurrency) } catch { /* 无桌面/旧构建忽略 */ }
  }

  /** 撤销编排级并发声明（运行结束/停止时调用） */
  async revokeConcurrency(scopeId: string): Promise<void> {
    try { await this.dshAgent().revokeConcurrency?.(scopeId) } catch { /* 忽略 */ }
  }

  async dispose(id: string): Promise<void> {
    await this.dshAgent().dispose(id)
    const view = this.sessions.get(id)
    if (view) {
      view.disposed = true
      this.notify(id)
    }
  }

  // ---------------- 订阅 ----------------

  on(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private notify(id: string): void {
    // 立即通知（assistant/message、step 边界、idle 等）要取消尚未执行的流式合并通知，
    // 否则同一帧内会先收到最终状态、再收到旧帧，造成“后台已进入下一步，前台还在流式”的错觉。
    const pending = this.streamNotifyTimers.get(id)
    if (pending) {
      clearTimeout(pending)
      this.streamNotifyTimers.delete(id)
    }
    const view = this.sessions.get(id)
    if (!view) return
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(view)
      } catch (e) {
        console.error('[agentBridge] 监听器异常:', e)
      }
    }
  }

  /** 流式正文/思考合并通知：最多 60fps，避免每个 token 都触发整轮步骤投影。 */
  private scheduleStreamNotify(id: string): void {
    if (this.streamNotifyTimers.has(id)) return
    const timer = setTimeout(() => {
      this.streamNotifyTimers.delete(id)
      this.notify(id)
    }, 16)
    this.streamNotifyTimers.set(id, timer)
  }

  /** 工具参数流式节流通知：合并连续的 agent/tool-args 事件，避免长内容每 chunk 全量重渲染卡顿 */
  private scheduleToolArgsNotify(id: string): void {
    if (this.toolArgsTimer) return
    this.toolArgsTimer = setTimeout(() => {
      this.toolArgsTimer = null
      this.notify(id)
    }, 50)
  }

  // ---------------- 事件投影 ----------------

  private lastStep(view: AgentSessionView): StepView | undefined {
    return view.steps[view.steps.length - 1]
  }

  /**
   * 按 callId 在**所有 step** 里找工具调用。
   *
   * 之前只看最后一个 step：一旦 step 边界（`agent/step-start`）比参数增量先到，
   * 后续增量就会被挂到新 step 上 —— 用户看到的那张卡片永远停在首个片段
   * （「参数生成中…（已接收 16 字）」不再变化），工具结果也可能落到另一张卡片上。
   */
  private findToolCall(view: AgentSessionView, callId: string): any | null {
    if (!callId) return null
    for (let i = view.steps.length - 1; i >= 0; i -= 1) {
      const hit = view.steps[i]?.toolCalls?.find((c) => c.callId === callId)
      if (hit) return hit
    }
    return null
  }

  private onEvent(ev: AgentEvent): void {
    if (this.mutedSessions.has(String(ev.agentId))) return
    let deferNotify = false
    let view = this.sessions.get(ev.agentId)
    if (!view) {
      // 该会话在本窗口「不知情」的情况下被创建（例：主窗口新建智能体、设置窗口里的智能体控制台已经打开，
      // 或本窗口在本控制台挂载前就已创建会话）。旧实现在这里直接 return，事件被静默丢弃，
      // 结果就是「新建的智能体不出现在控制台/列表里」。现改为先建占位视图让人看得到，再异步补齐状态。
      view = createView(ev.agentId)
      this.sessions.set(ev.agentId, view)
      void this.restore(ev.agentId).catch(() => { /* 主进程已销毁 / 旧构建无 state：保留占位视图 */ })
      this.notify(ev.agentId)
    }
    switch (ev.type) {
      case 'agent/status':
        view.status = ev.payload.status
        // turn 结束（idle）时清理挂起的提问 / 计划评审状态（取消、异常路径的兜底）
        if (ev.payload.status === 'idle') {
          view.pendingQuestion = null
          view.pendingPlanReview = null
        }
        // 不在运行：step 边界信号失效（避免用陈旧信号投递）
        if (ev.payload.status !== 'running') view.stepSettled = false
        break
      case 'agent/turn-start':
        view.turn = ev.payload.turn
        view.steps = []
        view.lastAssistantContent = ''
        view.searchStatus = null
        view.searchEvents = []
        view.stepSettled = false
        // 这些是「上一轮」的投影状态，不能带进新 turn 的 assistant 消息：
        // - lastUsage: 新消息还没发请求，先显示上一轮 token 数会看起来像已经跑了一轮；
        // - 本 turn 的 token / 缓存累计：新 turn 从 0 开始（usageTotal 是会话级累计，保留）；
        // - compaction：上一轮的压缩卡片会再次出现在新消息里（seq 保留，只把相位归零）；
        // - notice / lastError：上一轮的提示 / 错误不应在成功后再次弹出。
        view.lastUsage = undefined
        // 推理速度同理：新 turn 还没跑第一步，不能沿用上一轮的速度读数
        view.lastSpeed = undefined
        view.lastGenMs = undefined
        view.lastTtftMs = undefined
        view.turnUsageTotal = 0
        view.turnPromptTotal = 0
        view.turnCachedTotal = 0
        view.turnCacheReported = false
        view.compaction = { seq: view.compaction.seq, phase: 'idle', kind: 'auto' }
        view.notice = undefined
        view.lastError = undefined
        break
      case 'agent/step-start':
        view.step = ev.payload.step
        view.stepSettled = false
        view.awaitingTools = false
        view.steps.push({
          turn: ev.payload.turn,
          step: ev.payload.step,
          stream: '',
          content: '',
          reasoning: '',
          toolCalls: [],
          startTime: Date.now(),
        })
        if (view.steps.length > 500) view.steps.splice(0, view.steps.length - 500)
        break
      case 'agent/step-end': {
        const s = this.lastStep(view)
        if (s) s.endTime = Date.now()
        const u = ev.payload.usage
        if (u) {
          view.lastUsage = u
          view.usageTotal = (view.usageTotal || 0) + (u.totalTokens || 0)
          // 本 turn 口径：tokens / prompt 之和 / 缓存命中之和（界面右上角信息条用）
          view.turnUsageTotal = (view.turnUsageTotal || 0) + (u.totalTokens || 0)
          view.turnPromptTotal = (view.turnPromptTotal || 0) + (u.promptTokens || 0)
          if (u.cacheReported) {
            view.turnCacheReported = true
            view.turnCachedTotal = (view.turnCachedTotal || 0) + (u.cachedTokens || 0)
          }
        }
        if (typeof ev.payload.tokenScale === 'number') view.tokenScale = ev.payload.tokenScale
        // 推理速度：本步模型请求的**解码阶段**速度（genMs 含 prefill，必须减去 TTFT）。
        // 直接 completionTokens / genMs 会把首 token 延迟算进解码，短回答/工具步会明显偏低。
        const genMs = Number(ev.payload.genMs) || 0
        if (genMs > 0) {
          const ttftMs = Number(ev.payload.ttftMs) || 0
          const decodeMs = genMs > ttftMs ? genMs - ttftMs : genMs
          view.lastGenMs = genMs
          view.lastTtftMs = ttftMs
          const completion = Number(u?.completionTokens) || 0
          if (completion > 0) {
            view.lastSpeed = completion / (decodeMs / 1000)
          } else if (s) {
            // 本地后端（vLLM / llama.cpp 等）流式不回 usage：按本步文本估算输出 tokens，
            // 这样「xx tok/s」仍然有读数，只是标着估算口径。
            const est = estimateTokens((s.stream || '') + (s.reasoning || ''))
            if (est > 0) view.lastSpeed = est / (decodeMs / 1000)
          }
        }
        break
      }
      case 'assistant/chunk': {
        const s = this.lastStep(view)
        if (s) {
          s.stream += ev.payload.content
          view.currentStream = s.stream
        }
        deferNotify = true
        break
      }
      case 'assistant/reasoning': {
        const s = this.lastStep(view)
        if (s) s.reasoning = ev.payload.text
        deferNotify = true
        // 事件队列：推理全量文本快照（切分思考段用）。仅服务端搜索会话入队——
        // 普通智能体推理由 useAgentRun 的 projectSteps 聚合思考单元按 step 顺序展示；
        // 入队会触发搜索专用的思考段切分，导致思考框错序/重复/封口覆盖。
        if (view.serverSearch) {
          view.searchEvents.push({ kind: 'reasoning', at: Date.now(), text: String(ev.payload.text || ''), len: String(ev.payload.text || '').length })
        }
        break
      }
      case 'assistant/message': {
        const s = this.lastStep(view)
        if (s) {
          s.content = ev.payload.content
          s.stream = ''
          // 助手消息携带的工具调用先登记进步骤（tool/call 事件到达时按 callId 更新状态），
          // 保证工具名即使工具事件延迟/缺失也能显示
          const calls: any[] = Array.isArray((ev.payload as any).toolCalls) ? (ev.payload as any).toolCalls : []
          for (const tc of calls) {
            const callId = String(tc?.id || tc?.callId || '')
            if (!callId || s.toolCalls.some(c => c.callId === callId)) continue
            s.toolCalls.push({
              callId,
              name: String(tc?.name || tc?.function?.name || ''),
              args: tc?.arguments ?? tc?.function?.arguments ?? tc?.args ?? '',
              status: 'running',
              startTime: Date.now(),
            })
          }
        }
        view.currentStream = ''
        if (ev.payload.content) view.lastAssistantContent = ev.payload.content
        // step 边界信号：模型输出已产生，主进程随后结束本 step 并 claimPendingSteer，
        // 此刻投递的排队消息正好在下一个 step 边界被领取（见 stepSettled 注释）
        view.stepSettled = true
        view.stepSettleCount = (view.stepSettleCount || 0) + 1
        // 同一条消息里已登记的工具调用：在结果回来前算「工具还没跑完」（见 awaitingTools）
        view.awaitingTools = (view.steps[view.steps.length - 1]?.toolCalls || []).some((c) => c.status === 'running')
        break
      }
      case 'tool/call': {
        const s = this.lastStep(view)
        if (s) {
          const callId = String(ev.payload.callId || '')
          // 该 callId 可能已由 assistant/message 预登记：存在则补齐更准确的 name/args，
          // 避免同一工具调用登记两条（后登记的 running 空结果会覆盖前一条的结果）
          const existing = this.findToolCall(view, callId)
          if (existing) {
            if (ev.payload.name) existing.name = ev.payload.name
            // 主进程给出真实工具起点后，覆盖 assistant/message 预登记时的“到达时间”。
            if (Number(ev.payload.startedAt) > 0) existing.startTime = Number(ev.payload.startedAt)
            const incoming = ev.payload.args
            const incomingEmpty = !!incoming && typeof incoming === 'object' && !Array.isArray(incoming) && Object.keys(incoming).length === 0
            const streamedRaw = String(existing._argsRaw || '')
            const keepStreamed = streamedRaw.trim().length > 0 || (typeof existing.args === 'string' && existing.args.trim().length > 0)
            // 已经流式显示出来的参数内容不被随后的空 args 覆盖：参数解析失败（主进程回退成错误提示）
            // 或网关最终 payload 丢参时，界面上已流出的代码/命令不能变成 `{}`
            if (incoming !== undefined && incoming !== null && !(incomingEmpty && keepStreamed)) existing.args = incoming
          } else {
            s.toolCalls.push({
              callId,
              name: ev.payload.name,
              args: ev.payload.args,
              status: 'running',
              startTime: Number(ev.payload.startedAt) > 0 ? Number(ev.payload.startedAt) : Date.now(),
            })
          }
        }
        break
      }
      case 'tool/result': {
        const s = this.lastStep(view)
        // 用 callId 在所有 step 里找：step 边界与结果事件不一定同序
        const tc = this.findToolCall(view, String(ev.payload.callId || ''))
        if (tc) {
          tc.status = ev.payload.ok ? 'success' : 'error'
          tc.result = capBridgeValue(ev.payload.value)
          tc.error = String(ev.payload.error || '').slice(0, 8000)
          // UI 专用：编辑类工具的差异预览（不含在 result/value 里，不进模型上下文）
          if (ev.payload.preview) tc.preview = capBridgeValue(ev.payload.preview, 8000)
          // 优先用主进程真实结束时间；旧日志/旧主进程没有该字段时才用到达时间。
          if (Number(ev.payload.startedAt) > 0) tc.startTime = Number(ev.payload.startedAt)
          tc.endTime = Number(ev.payload.endedAt) > 0 ? Number(ev.payload.endedAt) : Date.now()
        }
        // 本 step 的工具都跑完了：主进程即将结束 step 并领取 steer（见 awaitingTools 注释）
        if (s) view.awaitingTools = s.toolCalls.some((c) => c.status === 'running')
        break
      }
      case 'agent/tool-args': {
        // 工具参数流式增量：模型生成 write_file 等长内容工具的参数期间，实时登记/更新
        // tool 单元，前端立即显示 tool-box + 流式代码内容（不再等整段参数生成完）。
        // 即使首帧 argsFragment 为空（仅带 callId/name）也先创建 tool 单元，让 tool-box 立刻出现
        const s = this.lastStep(view)
        if (s) {
          const callId = String(ev.payload.callId || '')
          const frag = String(ev.payload.argsFragment || '')
          const full = typeof ev.payload.argsRaw === 'string' ? ev.payload.argsRaw : ''
          if (!callId) break
          const existing = this.findToolCall(view, callId)
          if (existing) {
            existing.status = 'running'
            if (ev.payload.name) existing.name = ev.payload.name
            if (full) {
              existing._argsRaw = full
            } else if (frag) {
              // 兼容「增量片段」（OpenAI/DeepSeek 拼接）与「全量快照」（Gemini/Ollama 覆盖）：
              // 新串是旧串的前缀扩展 → 覆盖；否则拼接
              const prev = existing._argsRaw || ''
              existing._argsRaw = frag.length > prev.length && frag.startsWith(prev) ? frag : prev + frag
            }
            if (full || frag) {
              // 尽力解析为对象（JSON 未闭合时保留原始字符串，前端从原文流式提取 content）
              try { existing.args = JSON.parse(existing._argsRaw || '') } catch { existing.args = existing._argsRaw }
            }
          } else {
            s.toolCalls.push({
              callId,
              name: ev.payload.name || '',
              args: '',
              _argsRaw: full || frag,
              status: 'running',
              startTime: Date.now(),
            })
          }
        }
        // 节流通知（跳过末尾立即 notify，由节流器统一触发）
        this.scheduleToolArgsNotify(view.id)
        return
      }
      case 'agent/compaction':
        // 上下文压缩：start 起一张「上下文压缩」卡片（running），progress 更新摘要已生成字数，
        // end 收口（ok=false → failed）
        if (ev.payload.phase === 'start') {
          view.compaction = {
            seq: view.compaction.seq + 1,
            phase: 'running',
            kind: ev.payload.kind,
            startTime: Date.now(),
          }
        } else if (ev.payload.phase === 'progress') {
          view.compaction = {
            ...view.compaction,
            phase: 'running',
            chars: ev.payload.chars ?? view.compaction.chars,
          }
        } else {
          view.compaction = {
            ...view.compaction,
            phase: ev.payload.ok === false ? 'failed' : 'done',
            droppedMessages: ev.payload.droppedMessages ?? view.compaction.droppedMessages,
            tokensBefore: ev.payload.tokensBefore ?? view.compaction.tokensBefore,
            requestTokensBefore: ev.payload.requestTokensBefore ?? view.compaction.requestTokensBefore,
            tokensAfter: ev.payload.tokensAfter ?? view.compaction.tokensAfter,
            endTime: Date.now(),
          }
        }
        break
      case 'agent/question':
        view.pendingQuestion = { askId: ev.payload.askId, question: ev.payload.question, questions: ev.payload.questions }
        break
      case 'agent/plan-review':
        view.pendingPlanReview = { reviewId: ev.payload.reviewId, plan: ev.payload.plan }
        break
      case 'agent/plan':
        view.plan = ev.payload.plan
        break
      case 'agent/plan-mode':
        view.planMode = !!ev.payload.enabled
        break
      case 'agent/goal':
        view.goal = ev.payload.goal
        break
      case 'agent/todos':
        view.todos = ev.payload.todos
        break
      case 'agent/report':
        // 运行状态上报（report_run）：整值替换；「待我处理」面板据此派生 blocked/ready 条目
        view.runReport = ev.payload.report
        break
      case 'agent/search-status':
        // 服务端联网搜索结果累积去重（同一会话多次搜索追加，不覆盖已有结果）；
        // open_page 动作的访问网址累积到 visitedUrls（思考序列展示访问了哪些网站）
        {
          const prev = view.searchStatus
          const results = prev?.results || []
          const seen = new Set(results.map((r: any) => r?.url))
          const merged = [...results]
          for (const r of ev.payload.results || []) {
            if (r?.url) {
              if (!seen.has(r.url)) { seen.add(r.url); merged.push(r) }
            } else if (!merged.includes(r)) {
              merged.push(r)
            }
          }
          const visited = prev?.visitedUrls || []
          const action = ev.payload.action
          if (action?.type === 'open_page' && action?.url) {
            // 去掉 DeepSeek 注入的会话噪声片段（#ws_call_id=xxx），仅展示干净链接
            const u = String(action.url).replace(/#ws_call_id=[^#]*$/i, '')
            if (!visited.includes(u)) visited.push(u)
            // 事件队列：访问网页
            view.searchEvents.push({ kind: 'open', at: Date.now(), url: u })
          }
          // 本次事件的查询词：searching 事件直接带 query；DeepSeek search 动作带 queries/query
          let eventQuery = ev.payload.query ? String(ev.payload.query).trim() : ''
          if (!eventQuery && action?.type === 'search') {
            const qs = Array.isArray(action.queries) ? action.queries : (action.query ? [action.query] : [])
            eventQuery = String(qs[0] || '').trim()
          }
          // 统一记录查询词（含 action 来源），保证后续 completed 的 done 事件携带同一查询词，
          // 前端才能把「搜索（查询词）」与「结果」配对到同一张卡片
          const query = eventQuery || prev?.query
          // 事件队列：搜索（searching 事件带 query，或 search 动作带 queries/query）与完成（completed 带 results + 同一查询词）
          if ((ev.payload.status === 'searching' || action?.type === 'search') && eventQuery) {
            view.searchEvents.push({ kind: 'search', at: Date.now(), query: eventQuery })
          } else if (ev.payload.status === 'completed') {
            view.searchEvents.push({ kind: 'done', at: Date.now(), results: merged, query })
          }
          view.searchStatus = {
            status: ev.payload.status,
            query,
            results: merged,
            visitedUrls: visited,
          }
        }
        break
      case 'agent/inbox':
        view.inbox = ev.payload.pending
        break
      case 'agent/notice':
        // 运行期非致命提示（如 max_tokens 截断后自动续跑）：只更新提示文案，不动执行状态
        view.notice = ev.payload.message
        break
      case 'agent/error':
        view.lastError = ev.payload.message
        break
    }
    if (deferNotify) this.scheduleStreamNotify(ev.agentId)
    else this.notify(ev.agentId)
  }
}

/** 全局单例 */
export const agentBridge = new AgentBridge()
