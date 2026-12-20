/**
 * agent-mcp-service.ts — 把 AI-KM 智能体作为 MCP 工具暴露给外部 agent 框架。
 *
 * 一次 `agent_run` = 一个 Home 会话（chats/<chatId>/session.jsonl）。
 * 外部只拿到最终文本 / 状态；Home 里仍可看到完整会话与工具记录。
 *
 * 设计边界：
 * - 不读取渲染层 localStorage 中的预设；模型与系统提示由调用方传，或由
 *   AIKM_MCP_PROVIDER / AIKM_MCP_MODEL / AIKM_MCP_CONFIG 提供；
 * - 默认只读工具；写文件 / Shell 必须显式 allow_write=true；
 * - MCP 运行不启用交互工具（ask_user 会失败），避免外部客户端无人回答而挂死。
 */
import { app, BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import { join } from 'node:path'
import { createAgent, awaitAgentTurn, disposeAgent, getAgent, generateTextOnce, subscribeAgentEvents, resolveAnswer, setAgentGoal, setAgentBroadcastFilter } from './agent-loop'
import * as chatStore from './chat-store'
import { browserAgentService } from './browser-agent'
import type { AgentOptions } from '@/types/agent'

interface ServerSdkBundle {
  Server: any
  InMemoryTransport: any
  ListToolsRequestSchema: any
  CallToolRequestSchema: any
}

let sdkCache: ServerSdkBundle | null = null
async function getSdk(): Promise<ServerSdkBundle> {
  if (sdkCache) return sdkCache
  const [serverMod, inMemoryMod, typesMod] = await Promise.all([
    import(/* @vite-ignore */ '@modelcontextprotocol/sdk/server/index.js'),
    import(/* @vite-ignore */ '@modelcontextprotocol/sdk/inMemory.js'),
    import(/* @vite-ignore */ '@modelcontextprotocol/sdk/types.js'),
  ])
  sdkCache = {
    Server: (serverMod as any).Server ?? (serverMod as any).McpServer,
    InMemoryTransport: (inMemoryMod as any).InMemoryTransport,
    ListToolsRequestSchema: (typesMod as any).ListToolsRequestSchema,
    CallToolRequestSchema: (typesMod as any).CallToolRequestSchema,
  }
  return sdkCache
}

type RunStatus = 'queued' | 'running' | 'completed' | 'error' | 'cancelled'

/** 渲染层同步来的预设快照（不含 API Key / 工作区数据）。 */
export interface AgentMcpPresetSnapshot {
  id: string
  name: string
  description?: string
  systemPrompt: string
  tools: string[]
  maxSteps: number
  provider: string
  model: string
  baseUrl?: string
  /** 自定义来源的稳定 id（provider='custom' 时用于用量账本归到 custom:<id>） */
  sourceId?: number
  /** 预设的思考强度（none/low/medium/high/max）；MCP 调用方也可显式覆盖 */
  reasoningEffort?: string
  builtin?: boolean
}

export interface AgentMcpWorkspaceSnapshot {
  id: string
  name: string
  path: string
}

let presetCache: AgentMcpPresetSnapshot[] | null = null
let workspaceCache: AgentMcpWorkspaceSnapshot[] | null = null
let sandboxModeCache: 'safe' | 'workspace' | 'trusted' = 'safe'
/** 普通模式循环轮数（0 = 无上限）；MCP 为安全起见最多按 1000 步执行。 */
let generalMaxStepsCache = 0
let presetWriteChain: Promise<void> = Promise.resolve()

function presetFile(): string {
  return join(app.getPath('userData'), 'mcp-agent-presets.json')
}

function sanitizePresets(input: unknown): AgentMcpPresetSnapshot[] {
  const list = Array.isArray(input) ? input : []
  return list
    .filter((p: any) => p && typeof p === 'object' && String(p.id || '').trim())
    .map((p: any) => ({
      id: String(p.id).trim(),
      name: String(p.name || p.id).trim(),
      description: p.description ? String(p.description).slice(0, 500) : undefined,
      systemPrompt: String(p.systemPrompt || '').slice(0, 200_000),
      tools: Array.isArray(p.tools) ? p.tools.map(String).filter(Boolean).slice(0, 500) : [],
      maxSteps: Math.max(0, Math.min(1000, Number(p.maxSteps) || 0)),
      provider: String(p.provider || ''),
      model: String(p.model || ''),
      baseUrl: p.baseUrl ? String(p.baseUrl).slice(0, 2000) : undefined,
      sourceId: Number(p.sourceId) > 0 ? Number(p.sourceId) : undefined,
      reasoningEffort: ['none', 'low', 'medium', 'high', 'max', 'xhigh'].includes(String(p.reasoningEffort))
        ? String(p.reasoningEffort)
        : undefined,
      builtin: p.builtin === true,
    }))
}

function sanitizeWorkspaces(input: unknown): AgentMcpWorkspaceSnapshot[] {
  const list = Array.isArray(input) ? input : []
  return list
    .filter((w: any) => w && typeof w === 'object' && String(w.path || '').trim())
    .map((w: any) => ({
      id: String(w.id || w.path).trim(),
      name: String(w.name || w.path).trim(),
      path: String(w.path).trim(),
    }))
    .slice(0, 200)
}

export async function syncAgentMcpPresets(input: unknown): Promise<{ ok: boolean; count: number }> {
  const payload: any = input && typeof input === 'object' && !Array.isArray(input) ? input : { presets: input }
  const presets = sanitizePresets(payload?.presets)
  const workspaces = sanitizeWorkspaces(payload?.workspaces)
  const rawSandbox = String(payload?.settings?.sandboxMode || '')
  if (rawSandbox === 'safe' || rawSandbox === 'workspace' || rawSandbox === 'trusted') sandboxModeCache = rawSandbox
  if (payload?.settings?.generalMaxSteps !== undefined) {
    generalMaxStepsCache = Math.max(0, Math.min(1000, Number(payload.settings.generalMaxSteps) || 0))
  }
  presetCache = presets
  workspaceCache = workspaces
  presetWriteChain = presetWriteChain.then(async () => {
    await fsp.writeFile(presetFile(), JSON.stringify({ version: 1, savedAt: Date.now(), presets, workspaces, settings: { sandboxMode: sandboxModeCache, generalMaxSteps: generalMaxStepsCache } }, null, 2), 'utf8')
  }).catch((e) => {
    console.warn('[agent-mcp] 写入预设快照失败:', e?.message || e)
  })
  await presetWriteChain
  return { ok: true, count: presets.length }
}

async function loadAgentMcpSnapshot(): Promise<void> {
  if (presetCache && presetCache.length > 0 && workspaceCache) return
  try {
    const raw = await fsp.readFile(presetFile(), 'utf8')
    const parsed = JSON.parse(raw)
    presetCache = sanitizePresets(parsed?.presets)
    workspaceCache = sanitizeWorkspaces(parsed?.workspaces)
    const m = String(parsed?.settings?.sandboxMode || '')
    if (m === 'safe' || m === 'workspace' || m === 'trusted') sandboxModeCache = m
    if (parsed?.settings?.generalMaxSteps !== undefined) {
      generalMaxStepsCache = Math.max(0, Math.min(1000, Number(parsed.settings.generalMaxSteps) || 0))
    }
  } catch {
    presetCache = presetCache || []
    workspaceCache = workspaceCache || []
  }
}

export async function listAgentMcpPresets(): Promise<AgentMcpPresetSnapshot[]> {
  // 空缓存时重读一次磁盘：兼容启动早期同步尚未完成 / 测试 / 手工维护的场景。
  if (presetCache && presetCache.length > 0) return presetCache
  await loadAgentMcpSnapshot()
  return presetCache || []
}

export async function listAgentMcpWorkspaces(): Promise<AgentMcpWorkspaceSnapshot[]> {
  if (workspaceCache && workspaceCache.length > 0) return workspaceCache
  await loadAgentMcpSnapshot()
  return workspaceCache || []
}

interface McpAgentRun {
  id: string
  name: string
  parentRunId?: string
  depth: number
  chatId: string
  agentId: string
  task: string
  status: RunStatus
  output: string
  error?: string
  startedAt: number
  endedAt?: number
  promise: Promise<void>
  /** 主进程侧的事件投影：MCP 会话结束/刷新后仍保留工具步骤与 token 统计。 */
  units: any[]
  unitById: Map<string, any>
  /** unit 级修订号；快照按 after_rev 只返回变化步骤 */
  unitRevision: number
  revision: number
  plan: string | null
  todos: any[]
  goal: any
  /** 供 DSH 监管的增量事件（不含逐 token chunk）。 */
  events: any[]
  eventSeq: number
  turn: number
  step: number
  lastUsage?: any
  lastGenMs?: number
  lastTtftMs?: number
  completionTotal: number
  promptTotal: number
  timeoutMs: number
  agentReleased?: boolean
  unsubscribe?: () => void
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const n = Number(process.env[name])
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback
}

/** MCP 同时运行的 Agent 数；可用 AIKM_MCP_MAX_AGENTS 覆盖，设置页也可运行时修改。 */
let maxMcpAgents = envInt('AIKM_MCP_MAX_AGENTS', 8, 1, 64)
/** MCP 子智能体树深度；可用 AIKM_MCP_MAX_DEPTH 覆盖。 */
let maxMcpDepth = envInt('AIKM_MCP_MAX_DEPTH', 3, 1, 16)
const MCP_AGENT_IDLE_MS = envInt('AIKM_MCP_AGENT_IDLE_MS', 2 * 60 * 1000, 60_000, 24 * 60 * 60 * 1000)
const MCP_AUTO_ARCHIVE_MS = envInt('AIKM_MCP_AUTO_ARCHIVE_MS', 2 * 60 * 1000, 0, 7 * 24 * 60 * 60 * 1000)
const MCP_MAX_TOTAL_MEMORY_MB = envInt('AIKM_MCP_MAX_TOTAL_MEMORY_MB', 6144, 1024, 32768)
/** 已完成 MCP run 的内存保留：太旧或超过上限就清理，避免长跑几小时后 agent_list/状态表越拖越慢。 */
const MCP_RUN_TTL_MS = envInt('AIKM_MCP_RUN_TTL_MS', 6 * 60 * 60 * 1000, 60_000, 7 * 24 * 60 * 60 * 1000)
const MCP_MAX_FINISHED_RUNS = envInt('AIKM_MCP_MAX_FINISHED_RUNS', 200, 20, 2000)
let cleanupTimer: ReturnType<typeof setInterval> | null = null
let focusedAgentId: string | null = null

/** 当前打开的 MCP 会话才需要把流式事件送进渲染层；后台 24 个会话只写主进程日志。 */
export function setAgentMcpFocus(agentId: string | null | undefined): void {
  focusedAgentId = agentId ? String(agentId) : null
}

function totalAppMemoryMB(): number {
  try {
    const metrics = app.getAppMetrics()
    // workingSetSize 单位是 KB
    return Math.round(metrics.reduce((sum, m) => sum + (Number(m.memory?.workingSetSize) || 0), 0) / 1024)
  } catch {
    return 0
  }
}
let limitsLoaded = false

async function loadAgentMcpLimits(): Promise<void> {
  if (limitsLoaded) return
  limitsLoaded = true
  try {
    const parsed = JSON.parse(await fsp.readFile(join(app.getPath('userData'), 'mcp-agent-limits.json'), 'utf8'))
    const a = Number(parsed?.maxAgents)
    const d = Number(parsed?.maxDepth)
    if (Number.isFinite(a)) maxMcpAgents = Math.max(1, Math.min(64, Math.floor(a)))
    if (Number.isFinite(d)) maxMcpDepth = Math.max(1, Math.min(16, Math.floor(d)))
  } catch { /* 首次运行 / 文件不存在 */ }
}

export function getAgentMcpLimits(): { maxAgents: number; maxDepth: number } {
  return { maxAgents: maxMcpAgents, maxDepth: maxMcpDepth }
}

export function setAgentMcpLimits(input: { maxAgents?: unknown; maxDepth?: unknown }): { maxAgents: number; maxDepth: number } {
  const a = Number(input?.maxAgents)
  const d = Number(input?.maxDepth)
  if (Number.isFinite(a)) maxMcpAgents = Math.max(1, Math.min(64, Math.floor(a)))
  if (Number.isFinite(d)) maxMcpDepth = Math.max(1, Math.min(16, Math.floor(d)))
  void fsp.writeFile(join(app.getPath('userData'), 'mcp-agent-limits.json'), JSON.stringify(getAgentMcpLimits(), null, 2), 'utf8')
    .catch((e) => console.warn('[agent-mcp] 写入并发上限失败:', e?.message || e))
  return getAgentMcpLimits()
}
/** 长程 MCP 任务允许跑一天；旧实现硬编码 1 小时会在长任务上误杀。 */
const MAX_RUN_TIMEOUT_MS = 24 * 60 * 60 * 1000

const runs = new Map<string, McpAgentRun>()
let server: any = null

function summarizeValue(value: any, max = 1200): any {
  if (value === undefined || value === null) return value
  if (typeof value === 'string') return value.slice(0, max)
  try {
    const text = JSON.stringify(value)
    return text.length > max ? `${text.slice(0, max)}…` : value
  } catch {
    return String(value).slice(0, max)
  }
}

function pushRunEvent(run: McpAgentRun, type: string, payload: any = {}): void {
  const seq = ++run.eventSeq
  run.events.push({ seq, at: Date.now(), type, turn: run.turn, step: run.step, ...payload })
  if (run.events.length > 1000) run.events.splice(0, run.events.length - 1000)
}

function trackAgentRun(run: McpAgentRun): void {
  const upsert = (unit: any) => {
    const key = String(unit.id || '')
    const index = run.unitById.get(key)
    if (index !== undefined) {
      const prev = run.units[index]
      const next = { ...prev, ...unit }
      if (JSON.stringify(prev) !== JSON.stringify(next)) {
        run.unitRevision++
        run.revision++
        run.units[index] = { ...next, _rev: run.unitRevision }
      }
    } else {
      run.unitRevision++
      run.revision++
      run.unitById.set(key, run.units.length)
      run.units.push({ ...unit, _rev: run.unitRevision })
    }
  }
  run.unsubscribe = subscribeAgentEvents((ev: any) => {
    if (String(ev?.agentId || '') !== run.agentId) return
    const p: any = ev.payload || {}
    if (ev.type === 'agent/turn-start') {
      run.turn = Number(p.turn) || run.turn
      pushRunEvent(run, 'turn_start', { turn: run.turn })
    }
    if (ev.type === 'agent/step-start') {
      run.turn = Number(p.turn) || run.turn
      run.step = Number(p.step) || run.step
      pushRunEvent(run, 'step_start', { turn: run.turn, step: run.step })
    }
    if (ev.type === 'assistant/reasoning' && p.text) {
      pushRunEvent(run, 'reasoning', { text: String(p.text).slice(0, 1500) })
      upsert({
        id: `reasoning-${run.turn}-${run.step}`,
        status: 'running',
        stepType: 'reasoning',
        description: 'reasoning',
        result: String(p.text).slice(0, 8000),
        startTime: Date.now(),
      })
    }
    if (ev.type === 'assistant/chunk') {
      const id = `content-${run.turn}-${run.step}`
      const prev = run.units[run.unitById.get(id) ?? -1]
      upsert({
        id,
        status: 'running',
        stepType: 'content',
        description: 'content',
        result: `${prev?.result || ''}${String(p.content || '')}`,
        startTime: prev?.startTime || Date.now(),
      })
    }
    if (ev.type === 'assistant/message') {
      if (p.content) {
        upsert({
          id: `content-${run.turn}-${run.step}`,
          status: 'success',
          stepType: 'content',
          description: 'content',
          result: String(p.content),
          startTime: Date.now(),
          endTime: Date.now(),
        })
      }
      pushRunEvent(run, 'assistant_message', {
        text: String(p.content || '').slice(0, 2000),
        toolCalls: (Array.isArray(p.toolCalls) ? p.toolCalls : []).map((tc: any) => ({
          id: tc?.id || tc?.callId,
          name: tc?.name || tc?.function?.name,
        })),
      })
      for (const tc of Array.isArray(p.toolCalls) ? p.toolCalls : []) {
        const callId = String(tc?.id || tc?.callId || '')
        if (!callId) continue
        upsert({
          id: callId,
          status: 'running',
          stepType: 'tool',
          description: String(tc?.name || tc?.function?.name || ''),
          args: tc?.arguments ?? tc?.function?.arguments,
          startTime: Date.now(),
        })
      }
    }
    if (ev.type === 'tool/call') {
      const callId = String(p.callId || '')
      if (!callId) return
      pushRunEvent(run, 'tool_call', {
        callId,
        name: String(p.name || ''),
        args: summarizeValue(p.args),
      })
      upsert({
        id: callId,
        status: 'running',
        stepType: 'tool',
        description: String(p.name || ''),
        args: p.args,
        startTime: Number(p.startedAt) || Date.now(),
      })
    }
    if (ev.type === 'tool/result') {
      const callId = String(p.callId || '')
      if (!callId) return
      pushRunEvent(run, 'tool_result', {
        callId,
        name: String(p.name || ''),
        ok: p.ok === true,
        error: p.error ? String(p.error).slice(0, 1000) : undefined,
        value: summarizeValue(p.value),
        durationMs: Number(p.endedAt) && Number(p.startedAt) ? Number(p.endedAt) - Number(p.startedAt) : undefined,
      })
      const prev = run.units[run.unitById.get(callId) ?? -1]
      upsert({
        ...(prev || {}),
        id: callId,
        status: p.ok ? 'success' : 'error',
        stepType: 'tool',
        description: String(p.name || prev?.description || ''),
        result: p.value,
        error: p.error,
        startTime: Number(p.startedAt) || prev?.startTime || Date.now(),
        endTime: Number(p.endedAt) || Date.now(),
      })
    }
    if (ev.type === 'agent/turn-end') {
      pushRunEvent(run, 'turn_end', { reason: p.reason || p.status })
    }
    if (ev.type === 'agent/plan') {
      const nextPlan = p.plan || null
      if (run.plan !== nextPlan) { run.plan = nextPlan; run.revision++ }
      pushRunEvent(run, 'plan', { plan: nextPlan })
    }
    if (ev.type === 'agent/goal') {
      run.goal = p.goal || null
      run.revision++
      pushRunEvent(run, 'goal', { goal: summarizeValue(p.goal || null, 2000) })
    }
    if (ev.type === 'agent/todos') {
      run.todos = Array.isArray(p.todos) ? p.todos : []
      run.revision++
      pushRunEvent(run, 'todos', { todos: summarizeValue(p.todos, 3000) })
    }
    if (ev.type === 'agent/question') pushRunEvent(run, 'question', { question: summarizeValue(p, 2000) })
    if (ev.type === 'agent/error') pushRunEvent(run, 'error', { error: String(p.error || p.message || '').slice(0, 2000) })
    if (ev.type === 'agent/notice') pushRunEvent(run, 'notice', { message: String(p.message || '').slice(0, 1000) })
    if (ev.type === 'agent/step-end') {
      pushRunEvent(run, 'step_end', {
        usage: p.usage ? summarizeValue(p.usage, 500) : undefined,
        durationMs: Number(p.genMs) || undefined,
      })
      const u = p.usage
      if (u) {
        run.lastUsage = u
        run.completionTotal += Number(u.completionTokens) || 0
        run.promptTotal += Number(u.promptTokens) || 0
      }
      if (Number(p.genMs) > 0) run.lastGenMs = Number(p.genMs)
      if (Number(p.ttftMs) > 0) run.lastTtftMs = Number(p.ttftMs)
    }
  })
}

function broadcastChatsChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('chats-changed')
  }
}

function titleOf(task: string): string {
  const text = String(task || '').replace(/\s+/g, ' ').trim()
  return (text.slice(0, 48) || 'MCP agent task') + (text.length > 48 ? '…' : '')
}

function cleanGeneratedTitle(raw: string): string {
  return String(raw || '')
    .replace(/^```[\s\S]*?\n/, '')
    .replace(/```$/g, '')
    .replace(/^["'“”‘’#*\s]+|["'“”‘’#*\s]+$/g, '')
    .split('\n')[0]
    .trim()
    .slice(0, 40)
}

/** MCP 会话也使用与普通聊天相同的自动标题：拿任务 + 最终回答生成短标题。 */
async function generatePresetChatTitle(
  chatId: string,
  task: string,
  output: string,
  providerInfo: { provider: string; config: any; llmConfig: any },
): Promise<void> {
  try {
    const zh = /[\u3400-\u9fff]/.test(task)
    const prompt = zh
      ? `根据下面的用户任务和最终回答，生成一个简短的中文标题（不超过 10 个汉字）。只输出一行纯文本标题，不要引号、前缀、解释或 Markdown。\n\n任务：\n${task.slice(0, 2000)}\n\n最终回答：\n${output.slice(0, 1500)}`
      : `Create a concise title for this task from the user task and final answer. Return only one line of plain text, no quotes, prefix, explanation or Markdown. About 5 words.\n\nTask:\n${task.slice(0, 2000)}\n\nAnswer:\n${output.slice(0, 1500)}`
    const raw = await generateTextOnce({
      prompt,
      systemPrompt: 'You write very short conversation titles. Output only the title.',
      provider: providerInfo.provider,
      config: providerInfo.config,
      llmConfig: providerInfo.llmConfig,
      label: 'MCP 会话标题',
    })
    const title = cleanGeneratedTitle(raw)
    if (!title) return
    const current = await chatStore.loadChat(chatId)
    if (!current || current.titlePinned) return
    current.title = title
    current.titleAuto = true
    current.titleRefined = true
    await chatStore.saveChat(current)
    chatStore.invalidateChatCache(chatId)
    broadcastChatsChanged()
  } catch (e: any) {
    console.warn('[agent-mcp] 自动标题失败:', e?.message || e)
  }
}

function textResult(value: any): any {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  return { content: [{ type: 'text', text }] }
}

function errorResult(message: string): any {
  return { content: [{ type: 'text', text: message }], isError: true }
}

function defaultTools(allowWrite: boolean): string[] {
  return allowWrite
    ? ['read_file', 'list_dir', 'search_files', 'glob', 'write_file', 'replace_in_file', 'multi_replace', 'shell', 'run_code', 'web_search', 'web_fetch', 'update_plan', 'update_todo']
    : ['read_file', 'list_dir', 'search_files', 'glob', 'web_search', 'web_fetch', 'update_plan', 'update_todo']
}

function stringArray(value: any): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.map((x) => String(x)).filter(Boolean)
}

function providerConfig(args: any, preset?: AgentMcpPresetSnapshot | null): { provider: string; model: string; config: any; llmConfig: any } {
  const env = process.env
  const provider = String(args?.provider || preset?.provider || env.AIKM_MCP_PROVIDER || 'openai')
  const model = String(args?.model || preset?.model || env.AIKM_MCP_MODEL || '')
  let config: any = {}
  if (args?.config && typeof args.config === 'object') config = { ...args.config }
  else if (env.AIKM_MCP_CONFIG) {
    try { config = JSON.parse(String(env.AIKM_MCP_CONFIG)) } catch { /* ignore */ }
  }
  if (!config.base_url && preset?.baseUrl) config.base_url = preset.baseUrl
  if (args?.base_url) config.base_url = String(args.base_url)
  if (args?.api_key) config.apiKey = String(args.api_key)
  // 自定义来源账本按 id 聚合；MCP 的 config 是手工拼的，必须把 id 带上，
  // 否则会记成笼统的 custom，设置 → 模型 → 自定义来源里就看不到。
  const sourceId = Number(
    args?.custom_source_id
    ?? args?.source_id
    ?? preset?.sourceId
    ?? (args?.config && typeof args.config === 'object' ? args.config.id : NaN),
  )
  if (Number.isFinite(sourceId) && sourceId > 0 && !config.id) config.id = sourceId
  if (!model) throw new Error('missing model: pass model or set AIKM_MCP_MODEL')
  const rawReasoning = args?.reasoning_effort ?? args?.reasoningEffort ?? args?.think ?? preset?.reasoningEffort
  let reasoning = rawReasoning === true
    ? 'high'
    : ['none', 'low', 'medium', 'high', 'max', 'xhigh'].includes(String(rawReasoning || ''))
      ? String(rawReasoning)
      : 'none'
  // 对外统一为四档 none/low/high/max；medium、xhigh 作为历史兼容别名。
  if (reasoning === 'medium') reasoning = 'high'
  if (reasoning === 'xhigh') reasoning = 'max'
  return {
    provider,
    model,
    config,
    llmConfig: {
      model,
      temperature: Number(args?.temperature ?? 0.2),
      ...(reasoning !== 'none' ? { think: reasoning } : {}),
    },
  }
}

async function startRun(args: any): Promise<any> {
  const task = String(args?.task || '').trim()
  if (!task) throw new Error('task is required')
  await loadAgentMcpLimits()
  await loadAgentMcpSnapshot()
  const requestedSandbox = String(args?.sandbox_mode || '')
  const sandboxMode: 'safe' | 'workspace' | 'trusted' =
    requestedSandbox === 'safe' || requestedSandbox === 'workspace' || requestedSandbox === 'trusted'
      ? requestedSandbox
      : sandboxModeCache
  const presetId = String(args?.preset_id || args?.presetId || '').trim()
  const presetName = String(args?.preset_name || args?.presetName || '').trim()
  let preset: AgentMcpPresetSnapshot | null = null
  if (presetId || presetName) {
    const presets = await listAgentMcpPresets()
    preset = presets.find((p) => (presetId && p.id === presetId) || (!presetId && p.name === presetName)) || null
    if (!preset) throw new Error(`preset not found: ${presetId || presetName}（先用 agent_presets 查看可用预设）`)
  }
  const providerInfo = providerConfig(args, preset)
  const allowWrite = args?.allow_write === true && !preset
  // 工作区可按路径直传，也可用 Home 同步过来的 workspace_id / workspace_name 选择。
  const workspaceRef = String(args?.workspace_id || args?.workspaceId || args?.workspace_name || args?.workspaceName || '').trim()
  let workspacePath = String(args?.workspace || '').trim()
  if (workspaceRef) {
    const spaces = await listAgentMcpWorkspaces()
    const hit = spaces.find((w) => w.id === workspaceRef || w.name === workspaceRef || w.path === workspaceRef)
    if (!hit) throw new Error(`workspace not found: ${workspaceRef}（先用 agent_workspaces 查看可用工作区）`)
    workspacePath = hit.path
  }
  const parentRunId = String(args?.parent_run_id || args?.parentRunId || '').trim()
  const parent = parentRunId ? runs.get(parentRunId) : undefined
  if (parentRunId && !parent) throw new Error(`parent run not found: ${parentRunId}`)
  const maxDepth = Math.max(0, Math.min(maxMcpDepth, Number(args?.max_depth ?? maxMcpDepth) || 0))
  const depth = parent ? parent.depth + 1 : 1
  if (depth > maxDepth) throw new Error(`max agent depth exceeded: ${depth} > ${maxDepth}`)
  const runningCount = Array.from(runs.values()).filter((r) => r.status === 'queued' || r.status === 'running').length
  if (runningCount >= maxMcpAgents) throw new Error(`agent capacity exceeded: ${runningCount}/${maxMcpAgents}`)
  const memoryMb = totalAppMemoryMB()
  if (memoryMb > MCP_MAX_TOTAL_MEMORY_MB) {
    throw new Error(`memory pressure: AI-KM is using ${memoryMb} MB (limit ${MCP_MAX_TOTAL_MEMORY_MB} MB); finish or archive MCP runs before starting another`)
  }
  const requestedName = String(args?.name || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  let runName = requestedName || `agent-${runs.size + 1}`
  if (Array.from(runs.values()).some((r) => r.name === runName)) runName = `${runName}-${runs.size + 1}`
  const chatId = `mcp-${randomUUID()}`
  const runId = `run-${randomUUID()}`
  const run: McpAgentRun = {
    id: runId,
    name: runName,
    parentRunId: parent?.id,
    depth,
    chatId,
    agentId: '',
    task,
    status: 'queued',
    output: '',
    startedAt: Date.now(),
    promise: Promise.resolve(),
    units: [],
    unitById: new Map(),
    unitRevision: 0,
    revision: 0,
    plan: null,
    todos: [],
    goal: null,
    events: [],
    eventSeq: 0,
    turn: 0,
    step: 0,
    completionTotal: 0,
    promptTotal: 0,
    timeoutMs: 10 * 60 * 1000,
  }
  runs.set(runId, run)
  pushRunEvent(run, 'started', { name: run.name, parentRunId: run.parentRunId, task: task.slice(0, 500) })

  const requestedTools = stringArray(args?.tools)
  let selectedTools = requestedTools !== undefined
    ? requestedTools
    : (preset ? (preset.tools || []) : defaultTools(allowWrite))
  if (args?.goal) {
    // 目标要能自我收口，必须给 update_goal；计划/待办用于跨轮检查点。
    selectedTools = Array.from(new Set([...selectedTools, 'update_goal', 'update_plan', 'update_todo']))
  }
  // 与普通智能体预设同口径：优先显式 max_steps，其次预设 maxSteps，
  // 最后普通模式 generalAgentMaxSteps；0 表示无上限，MCP 安全上限 1000。
  const requestedMaxSteps = args?.max_steps !== undefined
    ? Number(args.max_steps)
    : (preset ? Number(preset.maxSteps) : generalMaxStepsCache)
  const effectiveMaxSteps = requestedMaxSteps === 0
    ? 1000
    : Math.max(1, Math.min(1000, Number(requestedMaxSteps) || 60))
  const options: AgentOptions = {
    chatId,
    systemPrompt: String(args?.system_prompt || preset?.systemPrompt || [
      'You are an AI-KM agent invoked by an external agent framework through MCP.',
      'Work only inside the provided workspace. Return a concise final result with evidence and file paths.',
      'You are a subagent: do not ask the user questions; make reasonable assumptions and state them.',
    ].join('\n')),
    provider: providerInfo.provider,
    config: providerInfo.config,
    llmConfig: providerInfo.llmConfig,
    tools: selectedTools,
    cwd: workspacePath || process.cwd(),
    maxSteps: effectiveMaxSteps,
    sandboxMode,
    allowThinking: String(providerInfo.llmConfig?.think || 'none') !== 'none',
    label: `MCP · ${preset?.name || titleOf(task)}`,
    timeZone: String(args?.time_zone || ''),
  } as AgentOptions

  const agent = createAgent(options)
  run.agentId = String(agent.id)
  trackAgentRun(run)
  if (args?.goal) {
    const goalText = String(args.goal).trim().slice(0, 2000)
    const maxRounds = Math.max(1, Math.min(256, Number(args?.goal_max_rounds ?? args?.goalMaxRounds) || 64))
    setAgentGoal(run.agentId, {
      text: goalText,
      status: 'active',
      armed: true,
      rounds: 0,
      maxRounds,
    })
  }
  const chat = {
    id: chatId,
    schemaVersion: 2,
    title: `MCP · ${preset?.name ? `${preset.name} · ` : ''}${titleOf(task)}`,
    createdAt: Date.now(),
    mode: 'agent' as const,
    mcpRunId: run.id,
    mcpPresetId: preset?.id,
    mcpPresetName: preset?.name,
    mcpOrigin: true,
    titleAuto: true,
    titleRefined: true,
    agentSessionId: run.agentId,
    messages: [
      { role: 'user' as const, content: task, timestamp: Date.now() },
      // 运行中占位：Home 通过 agentBridge 实时投影步骤；完成时主进程更新这一条。
      { role: 'assistant' as const, content: '', timestamp: Date.now(), isExecuting: true, streaming: false, executionType: 'skill' as const, agentViewId: run.agentId },
    ],
    config: {
      llmType: providerInfo.provider,
      model: providerInfo.model,
      temperature: Number(args?.temperature ?? 0.2),
      maxTokens: 256000,
      stream: true,
      // 让 Home 的思考强度指示器显示本次 MCP 实际使用的档位，
      // 而不是回退到全局设置。
      reasoningEffort: String(providerInfo.llmConfig?.think || 'none'),
      functionIndex: 0,
      kbTopK: 5,
      retrievalStrategy: 'similarity',
      ...(preset?.id ? { presetId: preset.id } : {}),
    },
    isGenerating: true,
    online: true,
    noWorkspace: !workspacePath,
    ...(workspacePath ? { workspace: workspacePath } : {}),
  }
  const chatSnapshot = chat
  await chatStore.saveChat(chat).catch((e) => console.warn('[agent-mcp] save chat start failed:', e))
  broadcastChatsChanged()

  run.status = 'running'
  const timeoutMs = Math.max(1000, Math.min(MAX_RUN_TIMEOUT_MS, Number(args?.timeout_ms) || 10 * 60 * 1000))
  run.timeoutMs = timeoutMs
  run.promise = (async () => {
    let outcome: any
    try {
      outcome = await awaitAgentTurn(run.agentId, task, { timeoutMs, source: 'mcp' })
      run.output = String(outcome?.output || '')
      run.error = outcome?.error
      run.status = outcome?.ok ? 'completed' : outcome?.cancelled ? 'cancelled' : 'error'
    } catch (e: any) {
      run.error = String(e?.message || e)
      run.status = 'error'
    } finally {
      run.endedAt = Date.now()
      pushRunEvent(run, 'settled', { status: run.status, output: String(run.output || '').slice(0, 2000), error: run.error || null })
      // 把最终结果写回 Home 会话；失败不影响 MCP 返回。
      try {
        chatStore.invalidateChatCache(chatId)
        const current = (await chatStore.loadChat(chatId)) || { ...chatSnapshot, messages: [...(chatSnapshot.messages || [])] }
        current.isGenerating = false
        current.online = false
        current.messages = Array.isArray(current.messages) ? current.messages : []
        const finalText = run.output || (run.error ? `（执行出错：${run.error}）` : '')
        const last = [...current.messages].reverse().find((m: any) => m?.role === 'assistant')
        if (last) {
          last.content = finalText
          last.isExecuting = false
          last.streaming = false
          last.executionTime = Number(last.executionTime) || (Date.now() - Number(last.timestamp || Date.now()))
          last.model = providerInfo.model
          if (run.units.length) last.executionUnits = run.units
          const usage = run.lastUsage
          if (usage) {
            const promptTokens = Number(usage.promptTokens) || run.promptTotal
            const completionTokens = Number(usage.completionTokens) || run.completionTotal
            const totalTokens = Number(usage.totalTokens) || promptTokens + completionTokens
            const ttftMs = Number(run.lastTtftMs) || 0
            // 事件里没有 genMs 时退回整轮耗时，至少让右上角有速度读数；
            // 有真实 genMs/TTFT 时仍按解码阶段计算。
            const durationMs = run.endedAt ? run.endedAt - run.startedAt : Date.now() - run.startedAt
            const genMs = Number(run.lastGenMs) > 0 ? Number(run.lastGenMs) : durationMs
            const decodeMs = ttftMs > 0 && genMs > ttftMs ? genMs - ttftMs : genMs
            const decodeSpeed = decodeMs > 0 && completionTokens > 0 ? completionTokens / (decodeMs / 1000) : 0
            last.tokenStats = {
              promptTokens,
              completionTokens,
              totalTokens,
              duration: durationMs,
              ...(decodeSpeed > 0 ? { speed: decodeSpeed, decodeSpeed, decodeMs } : {}),
              ...(ttftMs > 0 ? { ttftMs } : {}),
              ...(ttftMs > 0 && promptTokens > 0 ? { prefillSpeed: promptTokens / (ttftMs / 1000) } : {}),
            }
          }
          const toolUnits = run.units.filter((u) => u?.stepType === 'tool')
          if (toolUnits.length) {
            last.executionStats = {
              total: toolUnits.length,
              success: toolUnits.filter((u) => u.status === 'success').length,
              failed: toolUnits.filter((u) => u.status === 'error').length,
              time: run.endedAt ? run.endedAt - run.startedAt : Date.now() - run.startedAt,
            }
          }
        } else if (finalText) {
          current.messages.push({
            role: 'assistant',
            content: finalText,
            timestamp: Date.now(),
            executionType: 'skill',
            model: providerInfo.model,
          })
        }
        await chatStore.saveChat(current)
        chatStore.invalidateChatCache(chatId)
        broadcastChatsChanged()
      } catch (e: any) {
        console.warn('[agent-mcp] save chat finish failed:', e?.message || e)
      }
      run.unsubscribe?.()
      run.unsubscribe = undefined
      try { browserAgentService.closeOwnerTabs(run.agentId) } catch { /* 忽略 */ }
      // 保留 agent 以便 agent_send 在完成后继续同一会话；长时间不用的由 pruneAgentMcpRuns 回收。
      // 与普通聊天一致：完成后再异步润色标题，不阻塞 MCP 的最终结果返回。
      if (run.status === 'completed' && run.output) {
        void generatePresetChatTitle(chatId, task, run.output, providerInfo)
      }
    }
  })()

  if (args?.wait !== false) {
    await run.promise
    return {
      name: run.name,
      run_id: run.id,
      chat_id: run.chatId,
      status: run.status,
      output: run.output,
      error: run.error || null,
    }
  }
  return { name: run.name, run_id: run.id, chat_id: run.chatId, status: 'running' }
}

function runStatus(runId: string): McpAgentRun | null {
  return runs.get(String(runId || '')) || null
}

function findRun(target: string): McpAgentRun | null {
  const key = String(target || '').trim()
  if (!key) return null
  return runs.get(key) || Array.from(runs.values()).find((r) => r.name === key) || null
}

function publicRun(run: McpAgentRun, opts: { includeOutput?: boolean } = {}): any {
  const running = run.status === 'queued' || run.status === 'running'
  const last = run.events[run.events.length - 1]
  const result: any = {
    name: run.name,
    run_id: run.id,
    chat_id: run.chatId,
    parent_run_id: run.parentRunId || null,
    depth: run.depth,
    status: run.status,
    step: run.step,
    turn: run.turn,
    progress: running ? (last ? last.type : 'running') : run.status,
    next_after: run.eventSeq,
    error: run.error || null,
  }
  if (opts.includeOutput !== false) result.output = run.output
  return result
}

/** 当前打开会话的 Host 侧投影快照：Renderer 不再重放逐 token 事件。 */
export function getAgentMcpSnapshot(key: string, afterRevision = 0): any {
  const text = String(key || '')
  let run: McpAgentRun | undefined
  for (const item of runs.values()) {
    if (item.id === text || item.agentId === text || item.chatId === text) { run = item; break }
  }
  if (!run) return null
  const after = Math.max(0, Number(afterRevision) || 0)
  const units = run.units.map((u) => ({
    ...u,
    result: summarizeValue(u.result, 8000),
    error: u.error ? String(u.error).slice(0, 8000) : u.error,
  }))
  return {
    ...publicRun(run),
    revision: run.unitRevision,
    full: after <= 0,
    units: after > 0 ? units.filter((u) => Number(u._rev) > after) : units,
    plan: run.plan,
    todos: run.todos,
    goal: run.goal,
    lastUsage: run.lastUsage || null,
    lastGenMs: run.lastGenMs || 0,
    lastTtftMs: run.lastTtftMs || 0,
    promptTotal: run.promptTotal,
    completionTotal: run.completionTotal,
    startedAt: run.startedAt,
    endedAt: run.endedAt || null,
  }
}

/** 轻量会话状态表：侧边栏/状态栏不需要读取聊天正文。 */
export function getAgentMcpStatusTable(): Record<string, { status: string; updatedAt: number; run_id: string; name: string }> {
  const table: Record<string, { status: string; updatedAt: number; run_id: string; name: string }> = {}
  for (const run of runs.values()) {
    // Home 只关心活跃/排队状态；终态历史项太多时也会拖慢每 2 秒一次的状态轮询。
    if (run.status !== 'queued' && run.status !== 'running') continue
    table[run.chatId] = {
      status: run.status,
      updatedAt: run.endedAt || Date.now(),
      run_id: run.id,
      name: run.name,
    }
  }
  return table
}

async function waitForRun(run: McpAgentRun, timeoutMs: number, afterSeq = run.eventSeq): Promise<{ timedOut: boolean; event: any }> {
  const deadline = Date.now() + Math.max(0, Math.min(MAX_RUN_TIMEOUT_MS, timeoutMs))
  while (true) {
    if (run.eventSeq > afterSeq) return { timedOut: false, event: [...run.events].reverse().find((e) => e.seq > afterSeq) }
    if (run.status === 'completed' || run.status === 'error' || run.status === 'cancelled') return { timedOut: false, event: run.events[run.events.length - 1] }
    if (Date.now() >= deadline) return { timedOut: true, event: null }
    await new Promise((r) => setTimeout(r, 100))
  }
}

async function continueRun(run: McpAgentRun, message: string): Promise<void> {
  const agent = getAgent(run.agentId)
  if (!agent) throw new Error('agent is no longer live')
  run.status = 'running'
  run.output = ''
  run.error = undefined
  run.endedAt = undefined
  run.units = []
  run.unitById.clear()
  pushRunEvent(run, 'resumed', { message: message.slice(0, 2000) })
  const chat = await chatStore.loadChat(run.chatId)
  if (chat) {
    chat.isGenerating = true
    chat.online = true
    chat.messages = Array.isArray(chat.messages) ? chat.messages : []
    chat.messages.push({ role: 'user', content: message, timestamp: Date.now() })
    chat.messages.push({
      role: 'assistant', content: '', timestamp: Date.now(),
      isExecuting: true, streaming: false, executionType: 'skill', agentViewId: run.agentId,
    })
    await chatStore.saveChat(chat)
    chatStore.invalidateChatCache(run.chatId)
    broadcastChatsChanged()
  }
  trackAgentRun(run)
  run.promise = (async () => {
    try {
      const outcome = await awaitAgentTurn(run.agentId, message, { timeoutMs: run.timeoutMs, source: 'mcp' })
      run.output = String(outcome?.output || '')
      run.error = outcome?.error
      run.status = outcome?.ok ? 'completed' : outcome?.cancelled ? 'cancelled' : 'error'
    } catch (e: any) {
      run.error = String(e?.message || e)
      run.status = 'error'
    } finally {
      run.endedAt = Date.now()
      pushRunEvent(run, 'settled', { status: run.status, output: String(run.output || '').slice(0, 2000), error: run.error || null })
      try {
        const current = await chatStore.loadChat(run.chatId)
        if (current) {
          current.isGenerating = false
          current.online = false
          const last = [...(current.messages || [])].reverse().find((m: any) => m?.role === 'assistant')
          if (last) {
            last.content = run.output || (run.error ? `（执行出错：${run.error}）` : '')
            last.isExecuting = false
            last.streaming = false
            last.executionTime = Date.now() - Number(last.timestamp || Date.now())
            if (run.units.length) last.executionUnits = run.units
          }
          await chatStore.saveChat(current)
          chatStore.invalidateChatCache(run.chatId)
          broadcastChatsChanged()
        }
      } catch (e: any) {
        console.warn('[agent-mcp] save continued chat failed:', e?.message || e)
      }
      run.unsubscribe?.()
      run.unsubscribe = undefined
      try { browserAgentService.closeOwnerTabs(run.agentId) } catch { /* 忽略 */ }
    }
  })()
}

function artifactsOf(run: McpAgentRun): any[] {
  const out: any[] = []
  const seen = new Set<string>()
  for (const unit of run.units) {
    if (unit?.stepType !== 'tool') continue
    const value = unit.result
    const candidates = [
      value?.path,
      value?.absolutePath,
      value?.file,
      value?.outputPath,
      value?.value?.path,
      value?.value?.absolutePath,
    ].filter((x) => typeof x === 'string' && x)
    for (const path of candidates) {
      if (seen.has(path)) continue
      seen.add(path)
      out.push({ path, tool: unit.description, status: unit.status })
    }
  }
  return out
}

export function listAgentMcpToolNames(): string[] {
  return [
    'agent_workspaces', 'agent_presets',
    'agent_start', 'agent_run', 'agent_wait', 'agent_trace', 'agent_send', 'agent_answer',
    'agent_list', 'agent_cleanup', 'agent_interrupt', 'agent_result', 'agent_status', 'agent_cancel',
  ]
}

/** 共享给 /mcp/builtin-agent 的 Server（可同时连接多个 HTTP transport） */
async function ensureServer(): Promise<any> {
  const sdk = await getSdk()
  await loadAgentMcpLimits()
  startMcpCleanupMonitor()
  // 只让当前打开的 MCP run 进入 Renderer；后台 run 的 token/步骤仍完整写 session。
  setAgentBroadcastFilter((ev) => {
    let isMcpRun = false
    for (const run of runs.values()) {
      if (run.agentId === ev.agentId) { isMcpRun = true; break }
    }
    if (!isMcpRun) return true
    return !!focusedAgentId && ev.agentId === focusedAgentId
  })
  if (server) return server
  {
    server = new sdk.Server(
      { name: 'AI-KM Agent', version: '1.0.0' },
      { capabilities: { tools: {} } },
    )
    server.setRequestHandler(sdk.ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'agent_workspaces',
          description: 'List AI-KM workspaces that can be selected by workspace_id or workspace_name.',
          inputSchema: { type: 'object', properties: {} },
        },
        {
          name: 'agent_presets',
          description: 'List AI-KM agent presets that the user has explicitly allowed for MCP use.',
          inputSchema: { type: 'object', properties: {} },
        },
        {
          name: 'agent_start',
          description: 'Start an AI-KM agent immediately and return its name. Use agent_wait / agent_trace to observe and agent_send to steer.',
          inputSchema: {
            type: 'object',
            properties: {
              task: { type: 'string', description: 'Complete task instruction' },
              goal: { type: 'string', description: 'Optional persistent goal; enables automatic multi-round continuation' },
              goal_max_rounds: { type: 'number', description: 'Maximum automatic goal rounds; default 64, max 256' },
              name: { type: 'string', description: 'Optional short unique name, e.g. browser-research' },
              parent_run_id: { type: 'string', description: 'Parent run id for a subagent tree' },
              max_depth: { type: 'number', description: 'Maximum tree depth; default 3' },
              preset_id: { type: 'string' },
              preset_name: { type: 'string' },
              workspace: { type: 'string' },
              workspace_id: { type: 'string' },
              workspace_name: { type: 'string' },
              provider: { type: 'string' },
              model: { type: 'string' },
              base_url: { type: 'string' },
              api_key: { type: 'string' },
              system_prompt: { type: 'string' },
              tools: { type: 'array', items: { type: 'string' } },
              allow_write: { type: 'boolean' },
              sandbox_mode: { type: 'string', enum: ['safe', 'workspace', 'trusted'] },
              max_steps: { type: 'number', description: 'Per-turn step cap; inherits the selected preset by default; 0 = up to 1000' },
              reasoning_effort: { type: 'string', enum: ['none', 'low', 'high', 'max'], description: 'Thinking effort (4 levels); max maps to xhigh on compatible local gateways' },
              timeout_ms: { type: 'number', description: 'Run timeout; default 10 minutes, max 24 hours' },
            },
            required: ['task'],
          },
        },
        {
          name: 'agent_wait',
          description: 'Wait for a run to settle or produce a new event. Returns timedOut=false on a new event/completion.',
          inputSchema: {
            type: 'object',
            properties: {
              target: { type: 'string', description: 'Run name or run_id' },
              run_id: { type: 'string' },
              after_seq: { type: 'number', description: 'Last processed event sequence' },
              timeout_ms: { type: 'number', description: 'Default 30000' },
            },
          },
        },
        {
          name: 'agent_trace',
          description: 'Read incremental process events (steps, tools, plans, messages) for supervision.',
          inputSchema: {
            type: 'object',
            properties: {
              target: { type: 'string' },
              run_id: { type: 'string' },
              after_seq: { type: 'number' },
              wait_ms: { type: 'number' },
              types: { type: 'array', items: { type: 'string' } },
              include_text: { type: 'boolean' },
            },
          },
        },
        {
          name: 'agent_send',
          description: 'Send guidance to a running agent; it is applied at the next step boundary.',
          inputSchema: {
            type: 'object',
            properties: {
              target: { type: 'string' },
              run_id: { type: 'string' },
              message: { type: 'string' },
            },
            required: ['message'],
          },
        },
        {
          name: 'agent_answer',
          description: 'Answer a pending ask_user / plan-review question from a supervised MCP agent.',
          inputSchema: {
            type: 'object',
            properties: {
              target: { type: 'string' },
              run_id: { type: 'string' },
              ask_id: { type: 'string' },
              answer: { type: 'string' },
            },
            required: ['ask_id', 'answer'],
          },
        },
        {
          name: 'agent_list',
          description: 'List MCP agents in the current tree with status, depth, step and capacity. Archived outputs are omitted by default to keep the response small.',
          inputSchema: {
            type: 'object',
            properties: {
              limit: { type: 'number', description: 'Max agents to return; default 300, 0 = all' },
              offset: { type: 'number', description: 'Pagination offset; default 0' },
              status: { type: 'string', description: 'Optional status filter: queued/running/completed/error/cancelled' },
              active_only: { type: 'boolean', description: 'Only return queued/running agents' },
              include_output: { type: 'boolean', description: 'Include final output text (can be very large); default false' },
            },
          },
        },
        {
          name: 'agent_cleanup',
          description: 'Remove finished MCP runs from agent_list memory; running/queued runs are never removed. Optionally delete their Home chat archives.',
          inputSchema: {
            type: 'object',
            properties: {
              max_age_ms: { type: 'number', description: 'Only clean runs finished at least this old; default 0 = all finished' },
              status: { type: 'string', description: 'Optional finished status filter: completed/error/cancelled' },
              delete_chats: { type: 'boolean', description: 'Also delete the related Home chat archives; default false' },
            },
          },
        },
        {
          name: 'agent_interrupt',
          description: 'Ask a running agent to stop its current work.',
          inputSchema: {
            type: 'object',
            properties: { target: { type: 'string' }, run_id: { type: 'string' } },
          },
        },
        {
          name: 'agent_run',
          description: 'Run an AI-KM agent on a task. Defaults to waiting for the final answer; use agent_start for non-blocking starts.',
          inputSchema: {
            type: 'object',
            properties: {
              task: { type: 'string', description: 'Complete task instruction' },
              goal: { type: 'string', description: 'Optional persistent goal; enables automatic multi-round continuation' },
              goal_max_rounds: { type: 'number', description: 'Maximum automatic goal rounds; default 64, max 256' },
              name: { type: 'string', description: 'Optional short unique name for agent_send/agent_wait' },
              parent_run_id: { type: 'string', description: 'Parent run id for a subagent tree' },
              max_depth: { type: 'number', description: 'Maximum tree depth; default 3' },
              preset_id: { type: 'string', description: 'AI-KM preset id from agent_presets' },
              preset_name: { type: 'string', description: 'AI-KM preset name (alternative to preset_id)' },
              workspace: { type: 'string', description: 'Workspace directory; writes are limited to it' },
              workspace_id: { type: 'string', description: 'AI-KM workspace id from agent_workspaces' },
              workspace_name: { type: 'string', description: 'AI-KM workspace name (alternative to workspace_id)' },
              provider: { type: 'string', description: 'LLM provider (openai/deepseek/ollama/lmstudio/custom/...)' },
              model: { type: 'string', description: 'Model name' },
              base_url: { type: 'string' },
              api_key: { type: 'string', description: 'Optional; prefer environment variables' },
              system_prompt: { type: 'string' },
              tools: { type: 'array', items: { type: 'string' }, description: 'Optional tool allowlist' },
              allow_write: { type: 'boolean', description: 'Enable write/shell tools; default false' },
              sandbox_mode: { type: 'string', enum: ['safe', 'workspace', 'trusted'], description: 'Sandbox level; trusted is required for shell. Defaults to the AI-KM security setting.' },
              max_steps: { type: 'number', description: 'Per-turn step cap; inherits the selected preset by default; 0 = up to 1000' },
              reasoning_effort: { type: 'string', enum: ['none', 'low', 'high', 'max'], description: 'Thinking effort (4 levels); max maps to xhigh on compatible local gateways' },
              timeout_ms: { type: 'number', description: 'Run timeout; default 10 minutes, max 24 hours' },
              wait: { type: 'boolean', description: 'Default true: wait for final answer' },
            },
            required: ['task'],
          },
        },
        {
          name: 'agent_result',
          description: 'Wait for a background agent_run and return its final result.',
          inputSchema: {
            type: 'object',
            properties: {
              run_id: { type: 'string' },
              wait: { type: 'boolean', description: 'Default true' },
              timeout_ms: { type: 'number', description: 'Max wait; default 10 minutes' },
            },
            required: ['run_id'],
          },
        },
        {
          name: 'agent_status',
          description: 'Check an AI-KM agent run status.',
          inputSchema: { type: 'object', properties: { run_id: { type: 'string' } }, required: ['run_id'] },
        },
        {
          name: 'agent_cancel',
          description: 'Cancel a running AI-KM agent.',
          inputSchema: { type: 'object', properties: { run_id: { type: 'string' } }, required: ['run_id'] },
        },
      ],
    }))
    server.setRequestHandler(sdk.CallToolRequestSchema, async (request: any) => {
      const name = String(request?.params?.name || '')
      const args = request?.params?.arguments || {}
      try {
        if (name === 'agent_workspaces') {
          const spaces = await listAgentMcpWorkspaces()
          return textResult(spaces.map((w) => ({ id: w.id, name: w.name, path: w.path })))
        }
        if (name === 'agent_presets') {
          const presets = await listAgentMcpPresets()
          return textResult(presets.map((p) => ({
            id: p.id,
            name: p.name,
            description: p.description || '',
            tools: p.tools,
            model: p.model || null,
            builtin: p.builtin === true,
          })))
        }
        if (name === 'agent_start') return textResult(await startRun({ ...args, wait: false }))
        if (name === 'agent_run') return textResult(await startRun(args))
        if (name === 'agent_wait') {
          const run = findRun(args?.target || args?.run_id)
          if (!run) return errorResult('run not found')
          const afterSeq = Number(args?.after_seq ?? run.eventSeq)
          const wait = await waitForRun(run, Number(args?.timeout_ms) || 30_000, afterSeq)
          return textResult({ ...publicRun(run), timedOut: wait.timedOut, event: wait.event || null })
        }
        if (name === 'agent_trace') {
          const run = findRun(args?.target || args?.run_id)
          if (!run) return errorResult('run not found')
          const afterSeq = Number(args?.after_seq) || 0
          if (run.eventSeq <= afterSeq && Number(args?.wait_ms) > 0) {
            await waitForRun(run, Number(args.wait_ms), afterSeq)
          }
          const types = Array.isArray(args?.types) ? new Set(args.types.map(String)) : null
          const includeText = args?.include_text === true
          const events = run.events
            .filter((e) => e.seq > afterSeq && (!types || types.has(e.type)))
            .slice(-200)
            .map((e) => {
              if (includeText) return e
              const { text, args: toolArgs, value, ...rest } = e
              return { ...rest, ...(text ? { text: String(text).slice(0, 200) } : {}), ...(toolArgs ? { args: summarizeValue(toolArgs, 300) } : {}), ...(value ? { value: summarizeValue(value, 300) } : {}) }
            })
          return textResult({ ...publicRun(run), next_after: run.eventSeq, done: run.status === 'completed' || run.status === 'error' || run.status === 'cancelled', events })
        }
        if (name === 'agent_send') {
          const run = findRun(args?.target || args?.run_id)
          if (!run) return errorResult('run not found')
          const message = String(args?.message || '').trim()
          if (!message) return errorResult('message is required')
          if (run.status !== 'running' && run.status !== 'queued') {
            // DSH 的 send_message 对已完成子智能体开启新 turn；这里复用同一 agent 会话。
            if (run.endedAt && getAgent(run.agentId)) {
              await continueRun(run, message)
              return textResult({ accepted: true, continued: true, target: run.name, run_id: run.id, messageId: `msg-${Date.now()}` })
            }
            return textResult({ accepted: false, status: run.status, reason: 'run is not running and its agent is no longer live' })
          }
          const agent = getAgent(run.agentId)
          if (!agent) return errorResult('agent is no longer live')
          agent.steer(message)
          pushRunEvent(run, 'message', { from: 'supervisor', message: message.slice(0, 2000) })
          return textResult({ accepted: true, target: run.name, run_id: run.id, messageId: `msg-${Date.now()}` })
        }
        if (name === 'agent_answer') {
          const run = findRun(args?.target || args?.run_id)
          if (!run) return errorResult('run not found')
          const ok = resolveAnswer(run.agentId, String(args?.ask_id || ''), String(args?.answer || ''))
          return textResult({ accepted: ok, target: run.name, run_id: run.id })
        }
        if (name === 'agent_list') {
          const all = Array.from(runs.values())
          const statusFilter = String(args?.status || '').trim()
          const activeOnly = args?.active_only === true
          const filtered = all.filter((run) => {
            if (activeOnly && run.status !== 'queued' && run.status !== 'running') return false
            return !statusFilter || run.status === statusFilter
          })
          // 运行中的任务优先保留；历史完成项按时间倒序。默认只回 300 条且不带终态 output，
          // 避免 1000+ 历史会话把 agent_list 的 JSON 序列化拖到 20 秒以上。
          filtered.sort((a, b) => {
            const ar = a.status === 'queued' || a.status === 'running' ? 0 : 1
            const br = b.status === 'queued' || b.status === 'running' ? 0 : 1
            if (ar !== br) return ar - br
            return (b.endedAt || b.startedAt || 0) - (a.endedAt || a.startedAt || 0)
          })
          const requestedLimit = args?.limit === undefined ? 300 : Number(args.limit)
          const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
            ? Math.min(5000, Math.floor(requestedLimit))
            : 0
          const offset = Math.max(0, Math.floor(Number(args?.offset) || 0))
          const page = limit ? filtered.slice(offset, offset + limit) : filtered.slice(offset)
          const list = page.map((run) => publicRun(run, { includeOutput: args?.include_output === true }))
          const running = all.filter((r) => r.status === 'running' || r.status === 'queued').length
          return textResult({
            running,
            limit: maxMcpAgents,
            total: all.length,
            returned: list.length,
            truncated: page.length < filtered.length || offset > 0,
            agents: list,
          })
        }
        if (name === 'agent_cleanup') {
          const maxAge = Math.max(0, Number(args?.max_age_ms) || 0)
          const statusFilter = String(args?.status || '').trim()
          const deleteChats = args?.delete_chats === true
          const now = Date.now()
          let removed = 0
          let deletedChats = 0
          let skippedRunning = 0
          for (const [id, run] of [...runs]) {
            if (run.status === 'queued' || run.status === 'running') { skippedRunning++; continue }
            if (statusFilter && run.status !== statusFilter) continue
            const finishedAt = Number(run.endedAt) || Number(run.startedAt) || 0
            if (maxAge > 0 && now - finishedAt < maxAge) continue
            runs.delete(id)
            try { run.unsubscribe?.() } catch { /* ignore */ }
            try { browserAgentService.closeOwnerTabs(run.agentId) } catch { /* ignore */ }
            void disposeAgent(run.agentId).catch(() => { /* ignore */ })
            removed++
            if (deleteChats && run.chatId) {
              try {
                await chatStore.deleteChat(run.chatId)
                deletedChats++
              } catch { /* ignore */ }
            }
          }
          if (deletedChats > 0) broadcastChatsChanged()
          return textResult({ removed, deleted_chats: deletedChats, skipped_running: skippedRunning, remaining: runs.size })
        }
        if (name === 'agent_interrupt') {
          const run = findRun(args?.target || args?.run_id)
          if (!run) return errorResult('run not found')
          getAgent(run.agentId)?.cancel('user')
          return textResult({ accepted: true, target: run.name, run_id: run.id, status: run.status })
        }
        if (name === 'agent_status') {
          const run = findRun(args?.target || args?.run_id)
          if (!run) return errorResult('run not found')
          return textResult(publicRun(run))
        }
        if (name === 'agent_result') {
          const run = findRun(args?.target || args?.run_id)
          if (!run) return errorResult('run not found')
          if (args?.wait !== false) {
            const limit = Math.max(1000, Number(args?.timeout_ms) || 10 * 60 * 1000)
            await Promise.race([run.promise, new Promise((r) => setTimeout(r, limit))])
          }
          const toolUnits = run.units.filter((u) => u?.stepType === 'tool')
          return textResult({
            ...publicRun(run),
            artifacts: artifactsOf(run),
            checks: {
              tools: toolUnits.length,
              success: toolUnits.filter((u) => u.status === 'success').length,
              failed: toolUnits.filter((u) => u.status === 'error').length,
            },
            usage: run.lastUsage || null,
            steps: run.units.map((u) => ({
              id: u.id,
              type: u.stepType,
              tool: u.description,
              status: u.status,
              duration_ms: u.endTime && u.startTime ? u.endTime - u.startTime : undefined,
            })),
          })
        }
        if (name === 'agent_cancel') {
          const run = findRun(args?.target || args?.run_id)
          if (!run) return errorResult('run not found')
          const agent = getAgent(run.agentId)
          agent?.cancel('user')
          await Promise.race([run.promise, new Promise((r) => setTimeout(r, 5000))])
          return textResult({ run_id: run.id, status: run.status })
        }
        return errorResult(`unknown tool: ${name}`)
      } catch (e: any) {
        return errorResult(String(e?.message || e))
      }
    })
  }
  return server
}

export async function connectAgentMcpTransport(transport: any): Promise<void> {
  const srv = await ensureServer()
  await srv.connect(transport)
}

export async function createAgentMcpLocalServerPair(): Promise<{ server: any; clientTransport: any }> {
  const sdk = await getSdk()
  const srv = await ensureServer()
  const [clientTransport, serverTransport] = sdk.InMemoryTransport.createLinkedPair()
  await srv.connect(serverTransport)
  return { server: srv, clientTransport }
}

export const agentMcpService = {
  createLocalServerPair: createAgentMcpLocalServerPair,
  connectTransport: connectAgentMcpTransport,
  listToolNames: listAgentMcpToolNames,
}

/** MCP 多开时及时回收：释放空闲 agent/浏览器标签，并归档已完成会话。 */
function startMcpCleanupMonitor(): void {
  if (cleanupTimer) return
  cleanupTimer = setInterval(() => { void cleanupFinishedRuns() }, 60_000)
  if (typeof (cleanupTimer as any)?.unref === 'function') (cleanupTimer as any).unref()
}

async function cleanupFinishedRuns(): Promise<void> {
  const now = Date.now()
  let changedChats = false
  for (const run of runs.values()) {
    if (!run.endedAt) continue
    const age = now - run.endedAt
    if (!run.agentReleased && age >= MCP_AGENT_IDLE_MS) {
      run.agentReleased = true
      try { browserAgentService.closeOwnerTabs(run.agentId) } catch { /* 忽略 */ }
      try { await disposeAgent(run.agentId) } catch { /* 忽略 */ }
    }
    if (MCP_AUTO_ARCHIVE_MS > 0 && age >= MCP_AUTO_ARCHIVE_MS) {
      try {
        // 只改索引摘要：不再为了归档把整份大会话读进主进程。
        if (await chatStore.patchChatIndex(run.chatId, { archived: true, isGenerating: false, online: false })) {
          changedChats = true
        }
      } catch { /* 忽略 */ }
    }
  }
  if (changedChats) broadcastChatsChanged()
  // 自动清掉超过 24 小时的已完成 run 元数据，避免长期运行时 agent_list 无限增长。
  pruneAgentMcpRuns()
}

/** 清理已结束的 run 元数据，并保留最近一定数量，避免长跑积累。 */
export function pruneAgentMcpRuns(maxAgeMs = MCP_RUN_TTL_MS): void {
  const now = Date.now()
  const remove = (id: string, run: McpAgentRun) => {
    runs.delete(id)
    try { run.unsubscribe?.() } catch { /* ignore */ }
    try { browserAgentService.closeOwnerTabs(run.agentId) } catch { /* ignore */ }
    void disposeAgent(run.agentId).catch(() => { /* ignore */ })
  }
  for (const [id, run] of runs) {
    if (run.endedAt && now - run.endedAt > maxAgeMs) {
      remove(id, run)
    }
  }
  const finished = Array.from(runs.entries())
    .filter(([, run]) => !!run.endedAt)
    .sort((a, b) => Number(a[1].endedAt) - Number(b[1].endedAt))
  const excess = finished.length - MCP_MAX_FINISHED_RUNS
  for (let i = 0; i < excess; i++) {
    const [id, run] = finished[i]
    remove(id, run)
  }
}
