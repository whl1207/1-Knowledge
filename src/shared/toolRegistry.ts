/**
 * toolRegistry.ts — 统一工具注册表 + pre/execute/post 执行管线
 *
 * 借鉴 DeepSeek-Harness 工具子系统（docs/subsystems/tools.md）：
 * - **作用域化注册**：`register(def, scope?)` 按 scope 分层（host 层 + 每
 *   agent/preset 层）；读取时合并全局层与调用方作用域，最近层同名条目胜出；
 *   注册返回 disposer（对齐"注册即副作用、卸载即撤销"）；
 * - **把关的执行管线**：`pre-execute → execute → post-execute`。pre 钩子可
 *   改写入参、短路跳过 handler；post 钩子可改写结果；handler 抛异常统一转
 *   成 `{ ok: false }`，绝不把异常当成功；
 * - **事件**：`tool/pre-execute` / `tool/post-execute` / `tool/error` 携带
 *   快照，供审计、审批与 UI 使用；
 * - 主进程与渲染进程共用本文件（无 DOM 依赖）；主进程在
 *   `electron/main/tools.ts` 注册核心工具。
 *
 * 统一执行入口：`execute(name, input, ctx)` —— 所有技能步骤 / 工作流节点 /
 * agent 循环的工具调用都应汇聚到这里，消灭"每处一套执行逻辑"。
 */

import { brand, isValidToolName, type ToolName } from '@/types/ids'
import {
  type ToolDefinition,
  type ToolResult,
  type ToolExecutionContext,
  type ToolPreHook,
  type ToolPostHook,
  type ToolRegistryEvent,
  type ToolRegistryEventMap,
  type ToolRegistrySnapshot,
} from '@/types/tool'

/**
 * 未声明 timeoutMs 的工具统一兜底（P3）。
 * 与 DSH 的「timeoutMs 仅声明、由策略包装层强制执行」不同，AI-KM 的注册表本身
 * 已经实现了 timeout/abort 竞速；这里只补一个默认值，避免插件工具或新工具
 * 忘记声明时把整个 agent turn 永久卡住。需要更长的工具可显式声明更大的 timeoutMs。
 */
const DEFAULT_TOOL_TIMEOUT_MS = 10 * 60 * 1000

// ---------------------------------------------------------------------------
// 最小类型化事件发射器
// ---------------------------------------------------------------------------

type Listener<E> = (event: E) => void

class TinyEmitter {
  private listeners = new Map<string, Set<(event: ToolRegistryEvent) => void>>()

  on(type: keyof ToolRegistryEventMap | string, listener: (event: ToolRegistryEvent) => void): () => void {
    let set = this.listeners.get(type as string)
    if (!set) {
      set = new Set()
      this.listeners.set(type as string, set)
    }
    set.add(listener)
    return () => set.delete(listener)
  }

  emit(event: ToolRegistryEvent): void {
    const set = this.listeners.get(event.type as string)
    if (!set) return
    for (const listener of Array.from(set)) {
      try {
        listener(event)
      } catch (e) {
        console.error(`[toolRegistry] 事件监听器异常 (${String(event.type)}):`, e)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 工具注册表
// ---------------------------------------------------------------------------

const GLOBAL_SCOPE = '__global__'

export class ToolRegistry {
  private global = new Map<ToolName, ToolDefinition>()
  private scoped = new Map<string, Map<ToolName, ToolDefinition>>()
  private preHooks: ToolPreHook[] = []
  private postHooks: ToolPostHook[] = []
  private emitter = new TinyEmitter()

  // ---------------- 注册 ----------------

  /**
   * 注册工具（可带作用域）。返回 disposer：注销该工具并撤销其副作用。
   * 作用域规则：无 scope → 全局层；有 scope → 该 agent/preset 的层。
   */
  register(def: ToolDefinition, scope?: string): () => void {
    if (!def?.name) throw new Error('[toolRegistry] 工具缺少 name')
    if (!isValidToolName(def.name)) {
      throw new Error(`[toolRegistry] 非法工具名（须 snake_case）: ${def.name}`)
    }
    const layer = scope ? this.layer(scope) : this.global
    if (layer.has(def.name)) {
      throw new Error(`[toolRegistry] 工具已注册: ${def.name}${scope ? ` (scope=${scope})` : ''}`)
    }
    layer.set(def.name, def)
    this.emitter.emit({ type: 'tool/registered', name: def.name, scope })
    return () => {
      layer.delete(def.name)
      this.emitter.emit({ type: 'tool/unregistered', name: def.name, scope })
    }
  }

  /** 注销工具（等价于调用 register 返回的 disposer） */
  unregister(name: string, scope?: string): void {
    const layer = scope ? this.scoped.get(scope) : this.global
    layer?.delete(name as ToolName)
  }

  // ---------------- 查询 ----------------

  /**
   * 读取工具：先查调用方作用域层（含链上最近层），再回退全局层。
   * 同名字段在同一层内禁止重复注册（register 时即拒绝）。
   */
  get(name: string, scope?: string): ToolDefinition | undefined {
    const n = name as ToolName
    if (scope) {
      const scopedDef = this.scoped.get(scope)?.get(n)
      if (scopedDef) return scopedDef
    }
    return this.global.get(n)
  }

  /**
   * 按名在**任意层**查找工具（全局层优先，其次各 scope 层）。
   *
   * 为什么必须补这个方法：`get(name, scope)` 只有两跳 —— **该 scope 层 → 全局层**。
   * 而**插件工具注册在 `plugin:<插件 id>` 这一层**（见 electron/main/plugin-tools.ts），
   * 于是从一个普通 agent 会话（scope 是 preset/agent id）**永远解析不到插件工具**：
   *   - 「设置 → 工具 → 注册表」能列出它们（走 snapshotAll），用户勾得上；
   *   - 但发给模型的工具清单（agent-loop 的 visibleTools）解析不出来 → 一个都进不去；
   *   - 执行侧同理 → 调用只会得到「未知工具」。
   * 表现就是"勾了却完全用不上"（实测踩到，且极难从界面看出原因）。
   *
   * 语义边界：这里只做**解析**，不做判权。插件工具本来就只有"插件被启用且用户在白名单里
   * 显式勾选"两条都成立时才会被调用方拿着名字来这里查找，所以按名解析是安全的；
   * 真正能不能执行仍由调用方的白名单（引擎守卫）与插件宿主的判权决定。
   */
  getAnywhere(name: string): ToolDefinition | undefined {
    const n = name as ToolName
    const g = this.global.get(n)
    if (g) return g
    for (const layer of this.scoped.values()) {
      const d = layer.get(n)
      if (d) return d
    }
    return undefined
  }

  /** 列出可见工具（合并作用域层 + 全局层，按名排序） */
  list(scope?: string): ToolDefinition[] {
    const byName = new Map<ToolName, ToolDefinition>()
    if (scope) {
      for (const [name, def] of this.scoped.get(scope) ?? []) {
        byName.set(name, def)
      }
    }
    for (const [name, def] of this.global) {
      if (!byName.has(name)) byName.set(name, def)
    }
    return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name))
  }

  /** 只读快照（供 IPC 序列化与 UI） */
  snapshot(scope?: string): ToolRegistrySnapshot[] {
    return this.list(scope).map((d) => ({
      name: d.name,
      description: d.description,
      scope,
      hasInputSchema: !!d.inputSchema,
    }))
  }

  /**
   * 列出**所有层**可见的工具（全局层 + 每一个 scope 层），供「设置 → 工具 → 注册表」展示。
   *
   * 为什么需要它：`list()` 不给 scope 时**只返回全局层**，于是注册表面板（它不带 scope 调用）
   * 只看得到内置工具，**所有插件工具都不可见**——而面板的说明文字恰恰写着"实际注册的工具
   * （含作用域）"。结果是：插件工具到底有没有注册成功，在这个诊断面板里根本看不出来
   * （实测踩过：插件明明已装载、8 个工具都在 scope 层，面板却一个都不显示）。
   *
   * 每条带上它真实所在的 `scope`（全局层为 undefined），同名时以**先出现的 scope 层**为准
   * （与 `list(scope)` 的"scope 层优先"一致），再补上全局层里没被遮蔽的工具。
   */
  snapshotAll(): ToolRegistrySnapshot[] {
    const byName = new Map<ToolName, ToolRegistrySnapshot>()
    for (const [scope, layer] of this.scoped) {
      for (const [name, def] of layer) {
        if (byName.has(name)) continue
        byName.set(name, { name: def.name, description: def.description, scope, hasInputSchema: !!def.inputSchema })
      }
    }
    for (const [name, def] of this.global) {
      if (byName.has(name)) continue
      byName.set(name, { name: def.name, description: def.description, hasInputSchema: !!def.inputSchema })
    }
    return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name))
  }

  // ---------------- 管线钩子 ----------------

  /** 注册 pre-execute 钩子（可改写 input / 短路 / 拒绝）；返回 disposer */
  addPreHook(hook: ToolPreHook): () => void {
    this.preHooks.push(hook)
    return () => {
      this.preHooks = this.preHooks.filter((h) => h !== hook)
    }
  }

  /** 注册 post-execute 钩子（可改写结果）；返回 disposer */
  addPostHook(hook: ToolPostHook): () => void {
    this.postHooks.push(hook)
    return () => {
      this.postHooks = this.postHooks.filter((h) => h !== hook)
    }
  }

  // ---------------- 事件 ----------------

  on<K extends keyof ToolRegistryEventMap>(
    type: K,
    listener: (event: ToolRegistryEvent & { type: K }) => void,
  ): () => void {
    return this.emitter.on(type, listener as (event: ToolRegistryEvent) => void)
  }

  // ---------------- 执行管线 ----------------

  /**
   * 统一执行入口：
   *   pre-execute 钩子（按注册序，可短路）→ handler → post-execute 钩子。
   * - 工具不存在 → `{ ok: false, error: 'UNKNOWN_TOOL' }`（fail-loud）；
   * - handler 抛异常 → 捕获并转为 `{ ok: false }`（绝不冒充成功）；
   * - 支持 AbortSignal（ctx.signal），handler 自行响应取消。
   */
  async execute(name: string, input: any, ctx: ToolExecutionContext = {}): Promise<ToolResult> {
    // 先按调用方 scope 解析，再**跨层兜底** —— 插件工具在 `plugin:<id>` 层，
    // 而调用方 scope 是 preset/agent id，两跳的 get() 够不到它（否则会出现
    // "工具已经列给模型了、模型一调用却报未知工具"这种自相矛盾的状态）。
    const def = this.get(name, ctx.scope) || this.getAnywhere(name)
    if (!def) {
      const result: ToolResult = { ok: false, error: `未知工具: ${name}` }
      this.emitter.emit({ type: 'tool/error', name: name as ToolName, error: result.error! })
      return result
    }

    // ---- pre-execute 阶段 ----
    let currentInput = input
    for (const hook of this.preHooks) {
      let out: any
      try {
        out = await hook({ name: def.name, input: currentInput, ctx })
      } catch (err: any) {
        // 前置钩子（插件审批 / 权限门禁 / 审计）抛错时不能把整个 agent turn 打断：
        // 转成一次「本次调用未执行」的工具失败，模型可以据此改道或向用户说明。
        const message = `工具 ${def.name} 的前置校验失败，本次调用未执行：${err?.message || String(err)}`
        this.emitter.emit({ type: 'tool/error', name: def.name, error: message })
        return { ok: false, error: message, code: 'TOOL_HOOK_ERROR', retryable: false }
      }
      if (out && typeof out === 'object') {
        if ('skip' in out && out.skip) {
          const shortCircuit: ToolResult = out.result ?? { ok: true, value: null }
          this.emitter.emit({
            type: 'tool/pre-execute',
            name: def.name,
            input: currentInput,
            ctx: { ...ctx },
          })
          this.emitter.emit({
            type: 'tool/post-execute',
            name: def.name,
            input: currentInput,
            ctx: { ...ctx },
            result: shortCircuit,
          })
          return shortCircuit
        }
        if ('input' in out && out.input !== undefined) currentInput = out.input
      }
    }
    this.emitter.emit({ type: 'tool/pre-execute', name: def.name, input: currentInput, ctx: { ...ctx } })

    // ---- execute 阶段 ----
    let result: ToolResult
    const external = ctx?.signal
    const controller = new AbortController()
    let declaredTimeout = Number(def.timeoutMs)
    if (typeof def.getTimeoutMs === 'function') {
      try {
        const dynamicTimeout = Number(def.getTimeoutMs(currentInput, ctx))
        if (Number.isFinite(dynamicTimeout) && dynamicTimeout > 0) declaredTimeout = dynamicTimeout
      } catch (err) {
        console.error(`[toolRegistry] 工具 ${def.name} 的动态超时计算失败，回退静态超时:`, err)
      }
    }
    const timeoutMs = Number.isFinite(declaredTimeout) && declaredTimeout > 0
      ? declaredTimeout
      : DEFAULT_TOOL_TIMEOUT_MS
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const handlerCtx: ToolExecutionContext = { ...ctx, signal: controller.signal }
    let externalAborted = !!external?.aborted
    let resolveAbort: ((r: ToolResult) => void) | null = null
    const abortPromise = new Promise<ToolResult>((resolve) => {
      resolveAbort = resolve
      if (externalAborted) resolve({ ok: false, error: '工具调用已取消（turn cancelled）', code: 'ABORTED' })
    })
    const onAbort = () => {
      externalAborted = true
      controller.abort(external?.reason)
      resolveAbort?.({ ok: false, error: '工具调用已取消（turn cancelled）', code: 'ABORTED' })
    }
    if (external) {
      if (external.aborted) controller.abort(external.reason)
      else external.addEventListener('abort', onAbort, { once: true })
    }
    try {
      const handlerPromise = Promise.resolve().then(() => {
        if (externalAborted) return { ok: false, error: '工具调用已取消（turn cancelled）', code: 'ABORTED' } as ToolResult
        return def.handler(currentInput, handlerCtx)
      })
      // 取消也要能立即收口：handler 不观察 signal 时不能把 turn 永远卡住。
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        const timeoutPromise = new Promise<ToolResult>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true
            const reason = new Error(`工具 ${def.name} 执行超时（${Math.round(timeoutMs)}ms）`)
            reason.name = 'ToolTimeoutError'
            controller.abort(reason)
            resolve({
              ok: false,
              error: `工具 ${def.name} 执行超时（${Math.round(timeoutMs)}ms），本次调用已放弃。可缩小任务范围或调高超时后重试。`,
              code: 'TOOL_TIMEOUT',
              retryable: true,
            })
          }, timeoutMs)
        })
        result = await Promise.race([handlerPromise, timeoutPromise, abortPromise])
        // 超时 / 取消后 handler 仍可能在后台继续；吞掉它后续的 rejection
        void handlerPromise.catch(() => { /* 已由 timeout/abort 收口 */ })
      } else {
        result = await Promise.race([handlerPromise, abortPromise])
        void handlerPromise.catch(() => { /* 已由 abort 收口 */ })
      }
    } catch (err: any) {
      if (externalAborted) {
        result = { ok: false, error: '工具调用已取消（turn cancelled）', code: 'ABORTED' }
      } else if (err?.name === 'AbortError' || controller.signal.aborted) {
        result = {
          ok: false,
          error: timedOut ? `工具 ${def.name} 执行超时` : '工具调用已取消',
          code: timedOut ? 'TOOL_TIMEOUT' : 'ABORTED',
          retryable: timedOut,
        }
      } else {
        result = {
          ok: false,
          error: err?.message || String(err),
          code: 'TOOL_ERROR',
        }
      }
    } finally {
      if (timer) clearTimeout(timer)
      if (external) external.removeEventListener('abort', onAbort)
    }
    if (!result || typeof result !== 'object') {
      result = { ok: true, value: result }
    }
    if (result.ok === undefined) result = { ...result, ok: true }

    // ---- post-execute 阶段 ----
    for (const hook of this.postHooks) {
      try {
        const out = await hook({ name: def.name, input: currentInput, ctx, result })
        if (out && typeof out === 'object') result = out
      } catch (err: any) {
        // 后置钩子是「加工结果」，失败不应把已经成功的工具调用变成失败，更不能中断 agent。
        console.error(`[toolRegistry] 工具 ${def.name} 的后置钩子异常（已忽略）:`, err)
      }
    }
    this.emitter.emit({
      type: 'tool/post-execute',
      name: def.name,
      input: currentInput,
      ctx: { ...ctx },
      result: { ...result },
    })
    if (!result.ok) {
      this.emitter.emit({ type: 'tool/error', name: def.name, error: result.error || '工具执行失败' })
    }
    return result
  }

  // ---------------- 内部 ----------------

  private layer(scope: string): Map<ToolName, ToolDefinition> {
    let m = this.scoped.get(scope)
    if (!m) {
      m = new Map()
      this.scoped.set(scope, m)
    }
    return m
  }
}

/** 全局单例（主进程与渲染进程共享同一注册表语义；进程内各自实例） */
export const toolRegistry = new ToolRegistry()

/** 便捷构造工具定义（省去手写 handler 签名） */
export function defineTool(
  name: string,
  description: string,
  handler: ToolDefinition['handler'],
  extra: Partial<Omit<ToolDefinition, 'name' | 'description' | 'handler'>> = {},
): ToolDefinition {
  return { name: brand(name), description, handler, ...extra }
}
