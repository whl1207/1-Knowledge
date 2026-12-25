/**
 * subagent-manager.ts — 统一的子代理生命周期管理器（对齐 DSH ctx.subagents）
 *
 * 一个子代理只有一条记录：启动/运行/空闲/失败/取消、归属树、稳定名称、容量、完成输出、
 * 可冷恢复的配置快照都在这里。工具层只负责组装模型配置与 await turn；不再各维护一套
 * activeSubagents / resumableSubagents / historicalSubagents 映射。
 */

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { AgentOptions } from '@/types/agent'
import type { SubagentCatalogEntry, SubagentCatalogSnapshot } from '@/shared/subagentCatalog'
import { getAgent, getAgentState, disposeAgent, notifySubagentChanged } from './agent-loop'

export const SUBAGENT_MAX_DEPTH = 3
export const MAX_ACTIVE_SUBAGENTS = 8
export const MAX_HOT_SUBAGENTS = 20
export const SUBAGENT_HOT_TTL_MS = 2 * 60 * 60 * 1000

/** 可序列化、不含凭据的冷恢复快照：只存会话签名需要的组成字段，凭据恢复时从父上下文取。 */
export interface SubagentResumeSpec {
  rootId: string
  systemPrompt?: string
  provider: string
  model?: string
  tools?: string[] | null
  toolsPresentation?: 'native' | 'code'
  scope?: string
  cwd?: string
  label?: string
  maxSteps?: number
  sandboxMode?: 'safe' | 'workspace' | 'trusted'
  kbPaths?: string[]
  kbTopK?: number
  mcpServerIds?: string[]
  mcpEquipmentIds?: string[]
  disabledSkills?: string[]
  timeZone?: string
  timeContext?: boolean
  swarmDepth: number
  swarmChain?: string[]
}

export type SubagentStatus = 'running' | 'idle' | 'error' | 'cancelled'

export interface SubagentRecord {
  id: string
  parentId: string
  rootId: string
  depth: number
  name: string
  /** 从根到本节点的完整路径（不含 lead/），如 reviewer/checker */
  path: string
  label: string
  background: boolean
  startedAt: number
  updatedAt: number
  status: SubagentStatus
  lastOutput: string
  promptTokens?: number
  completionTokens?: number
  /** 仅本地 continuable 子代理有；没有此字段的旧目录项只能展示 */
  resume?: SubagentResumeSpec
}

export interface ActiveSubagentInfo {
  id: string
  label: string
  name: string
  path: string
  owner: string
  rootId: string
  depth: number
  startedAt: number
  background: boolean
}

export interface SubagentJobRef {
  childId: string
  label: string
  owner: string
  startedAt: number
}

const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/

export class SubagentManager {
  private records = new Map<string, SubagentRecord>()
  private jobs = new Map<string, SubagentJobRef>()
  private loaded = false
  readonly maxActive = MAX_ACTIVE_SUBAGENTS
  readonly maxDepth = SUBAGENT_MAX_DEPTH

  private file(): string {
    try { return path.join(app.getPath('userData'), 'subagent-catalog.json') } catch { return '' }
  }

  load(): void {
    if (this.loaded) return
    this.loaded = true
    const file = this.file()
    if (!file || !fs.existsSync(file)) return
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      const list = Array.isArray(raw?.entries) ? raw.entries : []
      for (const e of list) {
        if (!e || typeof e !== 'object') continue
        const id = String(e.id || '').trim()
        const parentId = String(e.parentId || '').trim()
        if (!id || !parentId) continue
        const label = String(e.label || 'subagent')
        const name = String(e.name || label.replace(/^subagent:/, '') || id).slice(0, 64)
        const rootId = String(e.rootId || parentId)
        const depth = Math.max(1, Math.floor(Number(e.depth) || 1))
        this.records.set(id, {
          id, parentId, rootId, depth,
          name,
          path: String(e.path || name),
          label,
          background: !!e.background,
          startedAt: Number(e.startedAt) || Date.now(),
          updatedAt: Number(e.updatedAt) || Date.now(),
          status: 'idle',
          lastOutput: String(e.lastOutput || ''),
          ...(Number(e.promptTokens) ? { promptTokens: Number(e.promptTokens) } : {}),
          ...(Number(e.completionTokens) ? { completionTokens: Number(e.completionTokens) } : {}),
          // 只有新格式（带合法 resume 快照 + provider）才可续聊；旧历史项保持只读展示。
          ...(e.resume && typeof e.resume === 'object' && e.resume.provider ? { resume: e.resume as SubagentResumeSpec } : {}),
        })
      }
    } catch { /* 损坏目录不阻塞 */ }
  }

  private persist(): void {
    const file = this.file()
    if (!file) return
    try {
      fs.writeFileSync(file, JSON.stringify({ version: 2, entries: [...this.records.values()].slice(-500) }, null, 2), 'utf8')
    } catch { /* 持久化失败不影响当前运行 */ }
  }

  /** 校验请求名；未指定时选当前父级下第一个空闲的 agent-N。 */
  allocateName(parentId: string, requested?: string): { ok: true; name: string; path: string } | { ok: false; error: string } {
    this.load()
    const req = String(requested || '').trim()
    let name = ''
    if (req) {
      if (req === 'lead' || !NAME_RE.test(req)) return { ok: false, error: '子代理 name 需为 1~32 位小写字母/数字/连字符，字母开头且不能是 lead' }
      if (this.findSiblingByName(parentId, req)) return { ok: false, error: `同级已存在名为 ${req} 的子代理` }
      name = req
    } else {
      for (let i = 1; i <= 999; i++) {
        const candidate = `agent-${i}`
        if (!this.findSiblingByName(parentId, candidate)) { name = candidate; break }
      }
      if (!name) return { ok: false, error: '当前父级的子代理名称已耗尽' }
    }
    const parent = this.records.get(parentId)
    return { ok: true, name, path: parent?.path ? `${parent.path}/${name}` : name }
  }

  private findSiblingByName(parentId: string, name: string): boolean {
    for (const r of this.records.values()) if (r.parentId === parentId && r.name === name) return true
    return false
  }

  /** 一个根树共享 maxActive 名额；根自身不占名额。 */
  capacityOf(rootId: string): { running: number; limit: number } {
    this.load()
    let running = 0
    for (const r of this.records.values()) if (r.rootId === rootId && r.status === 'running') running++
    return { running, limit: this.maxActive }
  }

  register(info: Omit<ActiveSubagentInfo, 'rootId' | 'depth' | 'path' | 'name'> & { rootId: string; depth: number; path: string; name: string; resume?: SubagentResumeSpec }): void {
    this.load()
    const old = this.records.get(info.id)
    this.records.set(info.id, {
      id: info.id,
      parentId: info.owner,
      rootId: info.rootId,
      depth: info.depth,
      name: info.name,
      path: info.path,
      label: info.label,
      background: info.background,
      startedAt: info.startedAt,
      updatedAt: Date.now(),
      status: 'running',
      lastOutput: old?.lastOutput || '',
      ...(old?.promptTokens ? { promptTokens: old.promptTokens } : {}),
      ...(old?.completionTokens ? { completionTokens: old.completionTokens } : {}),
      ...(info.resume ? { resume: info.resume } : old?.resume ? { resume: old.resume } : {}),
    })
    this.persist()
  }

  isActive(id: string): boolean {
    this.load()
    return this.records.get(id)?.status === 'running'
  }

  get(id: string): SubagentRecord | undefined {
    this.load()
    return this.records.get(id)
  }

  allActive(): ActiveSubagentInfo[] {
    this.load()
    return [...this.records.values()].filter((r) => r.status === 'running').map((r) => ({
      id: r.id, label: r.label, name: r.name, path: r.path, owner: r.parentId, rootId: r.rootId,
      depth: r.depth, startedAt: r.startedAt, background: r.background,
    }))
  }

  /** 标记一次激活结束：保留记录与 resume 快照，live Agent 会被上层按热缓存策略淘汰。 */
  settle(id: string, output: string, ok: boolean, scope?: { promptTokens?: number; completionTokens?: number }): SubagentRecord | undefined {
    this.load()
    const r = this.records.get(id)
    if (!r) return undefined
    r.lastOutput = String(output || '').slice(-8000) || r.lastOutput
    r.status = ok ? 'idle' : 'error'
    r.updatedAt = Date.now()
    if (scope?.promptTokens) r.promptTokens = scope.promptTokens
    if (scope?.completionTokens) r.completionTokens = scope.completionTokens
    this.persist()
    this.notify(r.parentId)
    this.pruneHot()
    return r
  }

  /** 热缓存只保留有限个 live Agent；淘汰只 dispose 内存会话，持久记录仍可冷恢复。 */
  pruneHot(now = Date.now()): void {
    const hot = [...this.records.values()]
      .filter((r) => r.resume && r.status !== 'running' && !!getAgent(r.id))
      .sort((a, b) => a.updatedAt - b.updatedAt)
    let excess = Math.max(0, hot.length - MAX_HOT_SUBAGENTS)
    for (const r of hot) {
      if (excess <= 0 && now - r.updatedAt <= SUBAGENT_HOT_TTL_MS) break
      void disposeAgent(r.id)
      if (excess > 0) excess--
    }
  }

  /** 在本树内按 id / name / full path / label 查找可续聊的空闲子代理。 */
  findResumable(ref: string, callerId: string, includeRunning = false): SubagentRecord | null {
    this.load()
    const key = String(ref || '').trim()
    if (!key) return null
    const caller = this.records.get(callerId)
    const callerRoot = caller?.rootId || callerId
    const candidates = [...this.records.values()].filter((r) => r.resume && (includeRunning || r.status !== 'running'))
    const inTree = (r: SubagentRecord) => r.rootId === callerRoot || r.parentId === callerId || r.rootId === callerId
    const direct = candidates.find((r) => r.id === key && inTree(r))
    if (direct) return direct
    return candidates.find((r) => inTree(r) && (
      r.name === key || r.path === key || r.label === key
      || r.label.replace(/^subagent:/, '') === key || r.label.endsWith(`:${key}`)
    )) || null
  }

  close(id: string): void {
    this.load()
    const r = this.records.get(id)
    this.records.delete(id)
    this.persist()
    if (r) this.notify(r.parentId)
  }

  notify(parentId?: string): void {
    try { if (parentId) notifySubagentChanged(parentId) } catch { /* 投影刷新失败不影响运行 */ }
  }

  listAgents(): any[] {
    this.load()
    const out: any[] = []
    for (const r of this.records.values()) {
      if (r.status === 'running') {
        out.push({ id: r.id, label: r.label, name: r.name, path: r.path, owner: r.parentId, rootId: r.rootId, background: r.background, startedAt: r.startedAt, runningMs: Date.now() - r.startedAt, status: 'running' })
      } else if (r.resume) {
        out.push({ id: r.id, label: r.label, name: r.name, path: r.path, owner: r.parentId, rootId: r.rootId, background: false, startedAt: r.updatedAt, runningMs: 0, status: 'idle', resumable: true })
      }
    }
    return out
  }

  /** 右侧栏 / 旧 getSubagentCatalog 的只读树投影（不启动 cold resume）。 */
  catalog(parentIdInput: string): SubagentCatalogSnapshot {
    this.load()
    const parentId = String(parentIdInput || '').trim()
    const seen = new Set<string>()
    const build = (owner: string, depth: number): SubagentCatalogEntry[] => {
      if (depth > this.maxDepth + 4) return []
      return [...this.records.values()].filter((r) => r.parentId === owner).map((r) => {
        if (seen.has(r.id)) return null
        seen.add(r.id)
        const live = getAgent(r.id)
        const state: any = getAgentState(r.id)
        const status: SubagentCatalogEntry['status'] = r.status === 'running' ? 'running'
          : r.status === 'error' ? 'error'
            : r.status === 'cancelled' ? 'cancelled'
              : r.lastOutput.trim() ? 'completed' : 'idle'
        return {
          id: r.id,
          parentId: r.parentId,
          label: r.label,
          name: r.name,
          mode: r.resume ? 'local' : 'one-shot',
          resumable: !!r.resume,
          ...(live ? {} : { historical: true }),
          status,
          background: r.background,
          startedAt: r.startedAt,
          updatedAt: r.updatedAt,
          durationMs: Math.max(0, (r.status === 'running' ? Date.now() : r.updatedAt) - r.startedAt),
          turn: Number(state?.turn) || 0,
          promptTokens: Number(state?.tokenUsage?.promptTokens) || r.promptTokens || 0,
          completionTokens: Number(state?.tokenUsage?.completionTokens) || r.completionTokens || 0,
          lastOutput: String(r.lastOutput || state?.lastAssistantContent || '').slice(-4000),
          children: build(r.id, depth + 1),
        } as SubagentCatalogEntry
      }).filter(Boolean) as SubagentCatalogEntry[]
    }
    const entries = parentId ? build(parentId, 0) : []
    const count = (l: SubagentCatalogEntry[]): number => l.reduce((n, x) => n + 1 + count(x.children), 0)
    const running = (l: SubagentCatalogEntry[]): number => l.reduce((n, x) => n + (x.status === 'running' ? 1 : 0) + running(x.children), 0)
    return { parentId, entries, total: count(entries), running: running(entries) }
  }

  async disposeForOwner(owner: string): Promise<number> {
    this.load()
    let n = 0
    for (const r of [...this.records.values()]) {
      if (r.parentId !== owner && r.rootId !== owner) continue
      this.records.delete(r.id)
      try { await disposeAgent(r.id) } catch { /* 忽略 */ }
      n++
    }
    if (n) this.persist()
    this.notify(owner)
    return n
  }

  // ---- 后台任务关联（JobRegistry id → 子代理） ----
  setJob(jobId: string, ref: SubagentJobRef): void { this.jobs.set(jobId, ref) }
  job(jobId: string): SubagentJobRef | undefined { return this.jobs.get(jobId) }
  deleteJob(jobId: string): void { this.jobs.delete(jobId) }
}

/** 构造冷恢复快照：绝不写入 config/llmConfig（可能包含 api_key）。 */
export function buildResumeSpec(options: AgentOptions, rootId: string): SubagentResumeSpec {
  const o: any = options
  return {
    rootId,
    systemPrompt: o.systemPrompt,
    provider: String(o.provider || 'ollama'),
    model: String(o.config?.model || o.llmConfig?.model || ''),
    tools: Array.isArray(o.tools) ? [...o.tools] : o.tools === null ? null : undefined,
    toolsPresentation: o.toolsPresentation,
    scope: o.scope,
    cwd: o.cwd,
    label: o.label,
    maxSteps: o.maxSteps,
    sandboxMode: o.sandboxMode,
    kbPaths: Array.isArray(o.kbPaths) ? [...o.kbPaths] : undefined,
    kbTopK: o.kbTopK,
    mcpServerIds: Array.isArray(o.mcpServerIds) ? [...o.mcpServerIds] : undefined,
    mcpEquipmentIds: Array.isArray(o.mcpEquipmentIds) ? [...o.mcpEquipmentIds] : undefined,
    disabledSkills: Array.isArray(o.disabledSkills) ? [...o.disabledSkills] : undefined,
    timeZone: o.timeZone,
    timeContext: o.timeContext,
    swarmDepth: Number(o.swarmDepth) || 1,
    swarmChain: Array.isArray(o.swarmChain) ? [...o.swarmChain] : undefined,
  }
}

export const subagentManager = new SubagentManager()
