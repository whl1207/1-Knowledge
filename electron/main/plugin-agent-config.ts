/**
 * plugin-agent-config.ts — 每个插件的**委派配置**（额度上限 + D5 放宽开关）
 *
 * 用户在「设置 → 插件 → 插件权限」里调的东西落在这里；判定逻辑仍在契约层
 * （`src/lib/plugin/agentContract.ts` 的 `normalizePluginAgentLimits` / `delegableToolSet`），
 * 本模块只负责"存哪、怎么读、坏了怎么办"。
 *
 * 与 `plugin-grants.ts` / `plugin-agent-consent.ts` 同一套路：内存缓存 + 原子落盘（tmp → rename）+ 坏数据当默认。
 * 文件：`userData/plugin-agent-config.json`。
 *
 * ## 为什么默认值必须等于"面板出现之前的行为"
 *
 * 面板是**加法**：没被用户调过的插件，其额度（1 / 20）与放宽状态（全关）必须与历史行为**逐字节一致**。
 * 所以这里不写"默认放行"，`agentConfigOf` 对未知插件返回 `DEFAULT_*`，且存档里只存**被改过的项**。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { app } from 'electron'

import {
  DEFAULT_PLUGIN_AGENT_LIMITS,
  normalizePluginAgentLimits,
  type DelegationRelaxFlags,
  type PluginAgentLimits,
} from '@/lib/plugin/agentContract'

const CONFIG_FILE = 'plugin-agent-config.json'
const VERSION = 1

/** 存档里的原始形状（只在用户改过时才写项；读的时候一律过 normalize） */
interface StoredEntry {
  concurrency?: number
  callsPerHour?: number
  relaxInteraction?: boolean
  relaxFiles?: boolean
  relaxWeb?: boolean
  relaxCode?: boolean
  relaxKnowledge?: boolean
  relaxSubagent?: boolean
  relaxTeam?: boolean
  relaxBrowser?: boolean
  relaxBrowserExtra?: boolean
  relaxIntegration?: boolean
  /** 旧版本字段，读取时迁移到上面的能力域字段。 */
  relaxFs?: boolean
  relaxMcp?: boolean
  relaxSkills?: boolean
  relaxShell?: boolean
  /** 用户为该插件指定的**工作目录**（被委派 agent 的 cwd）。空 / 缺省 = 用调用方给的默认（知识库根） */
  workRoot?: string
}

interface ConfigStore {
  version: number
  byPlugin: Record<string, StoredEntry>
}

export interface PluginAgentConfig {
  limits: PluginAgentLimits
  relax: DelegationRelaxFlags
  /** 生效的工作目录；**空串 = 默认**（调用方给的知识库根）—— 与面板出现之前逐字节一致 */
  workRoot: string
}

/** 未配置插件的默认状态（= 面板出现之前的行为） */
export const DEFAULT_PLUGIN_AGENT_CONFIG: Readonly<PluginAgentConfig> = Object.freeze({
  limits: { ...DEFAULT_PLUGIN_AGENT_LIMITS },
  relax: Object.freeze({ interaction: false, files: false, web: false, code: false, knowledge: false, subagent: false, team: false, browser: false, browserExtra: false, integration: false }) as DelegationRelaxFlags,
  workRoot: '',
})

let store: ConfigStore | null = null

function storeFile(): string {
  return path.join(app.getPath('userData'), CONFIG_FILE)
}

function loadStore(): ConfigStore {
  if (store) return store
  const byPlugin: Record<string, StoredEntry> = {}
  try {
    const parsed = JSON.parse(readFileSync(storeFile(), 'utf8')) as Partial<ConfigStore>
    for (const [id, raw] of Object.entries(parsed?.byPlugin || {})) {
      if (!id || !raw || typeof raw !== 'object') continue
      const e: StoredEntry = {}
      if (Number.isFinite(Number((raw as StoredEntry).concurrency))) e.concurrency = Number((raw as StoredEntry).concurrency)
      if (Number.isFinite(Number((raw as StoredEntry).callsPerHour))) e.callsPerHour = Number((raw as StoredEntry).callsPerHour)
      if ((raw as StoredEntry).relaxInteraction === true) e.relaxInteraction = true
      if ((raw as StoredEntry).relaxFs === true) e.relaxFiles = true
      if ((raw as StoredEntry).relaxMcp === true) e.relaxIntegration = true
      if ((raw as StoredEntry).relaxFiles === true) e.relaxFiles = true
      if ((raw as StoredEntry).relaxWeb === true) e.relaxWeb = true
      if ((raw as StoredEntry).relaxSkills === true) e.relaxKnowledge = true
      if ((raw as StoredEntry).relaxKnowledge === true) e.relaxKnowledge = true
      if ((raw as StoredEntry).relaxShell === true) e.relaxCode = true
      if ((raw as StoredEntry).relaxCode === true) e.relaxCode = true
      if ((raw as StoredEntry).relaxSubagent === true) e.relaxSubagent = true
      if ((raw as StoredEntry).relaxTeam === true) e.relaxTeam = true
      if ((raw as StoredEntry).relaxBrowser === true) e.relaxBrowser = true
      if ((raw as StoredEntry).relaxBrowserExtra === true) e.relaxBrowserExtra = true
      if ((raw as StoredEntry).relaxIntegration === true) e.relaxIntegration = true
      const wr = (raw as StoredEntry).workRoot
      if (typeof wr === 'string' && wr.trim()) e.workRoot = path.resolve(wr)
      if (Object.keys(e).length) byPlugin[id] = e
    }
  } catch {
    /* 没有这个文件 / 文件坏了 → 全部按默认（最保守：额度不变、放宽全关） */
  }
  store = { version: VERSION, byPlugin }
  return store
}

function saveStore(): void {
  const current = store
  if (!current) return
  // `storeFile()` 放 try 里面：拿不到 userData 时降级而不是抛（同 budget / consent 的处置）
  try {
    const file = storeFile()
    mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(current, null, 2), 'utf8')
    renameSync(tmp, file)
  } catch (e) {
    console.warn('[plugin-agent-config] 保存委派配置失败（本次运行内仍然生效）:', e)
  }
}

/** 某插件的委派配置（未配置 → 默认值；坏数据自愈成默认） */
export function agentConfigOf(pluginId: string): PluginAgentConfig {
  const id = String(pluginId || '').trim()
  if (!id) {
    return { limits: { ...DEFAULT_PLUGIN_AGENT_LIMITS }, relax: { interaction: false, files: false, web: false, code: false, knowledge: false, subagent: false, team: false, browser: false, browserExtra: false, integration: false }, workRoot: '' }
  }
  const e = loadStore().byPlugin[id]
  return {
    limits: normalizePluginAgentLimits(e),
    relax: {
      interaction: e?.relaxInteraction === true,
      files: e?.relaxFiles === true,
      web: e?.relaxWeb === true,
      code: e?.relaxCode === true,
      knowledge: e?.relaxKnowledge === true,
      subagent: e?.relaxSubagent === true,
      team: e?.relaxTeam === true,
      browser: e?.relaxBrowser === true,
      browserExtra: e?.relaxBrowserExtra === true,
      integration: e?.relaxIntegration === true,
    },
    workRoot: typeof e?.workRoot === 'string' ? e.workRoot : '',
  }
}

/** 该插件是否被用户改过（面板用来区分"默认"与"已自定义"） */
export function isAgentConfigCustomized(pluginId: string): boolean {
  const id = String(pluginId || '').trim()
  return !!id && !!loadStore().byPlugin[id]
}

/** 写额度（过 normalize 后再存，于是"存进去的就是生效的"） */
export function setAgentLimits(pluginId: string, raw: unknown): PluginAgentConfig {
  const id = String(pluginId || '').trim()
  if (!id) return agentConfigOf('')
  const limits = normalizePluginAgentLimits(raw)
  const data = loadStore()
  const entry = data.byPlugin[id] ?? {}
  entry.concurrency = limits.concurrency
  entry.callsPerHour = limits.callsPerHour
  data.byPlugin[id] = entry
  saveStore()
  return agentConfigOf(id)
}

/** 写能力域开关（唯一能让被委派 agent 拿到额外能力域的入口） */
export function setAgentRelax(pluginId: string, raw: unknown): PluginAgentConfig {
  const id = String(pluginId || '').trim()
  if (!id) return agentConfigOf('')
  const src = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const data = loadStore()
  const entry = data.byPlugin[id] ?? {}
  const fields: Array<[string, keyof StoredEntry]> = [
    ['interaction', 'relaxInteraction'],
    ['files', 'relaxFiles'],
    ['web', 'relaxWeb'],
    ['code', 'relaxCode'],
    ['knowledge', 'relaxKnowledge'],
    ['subagent', 'relaxSubagent'],
    ['team', 'relaxTeam'],
    ['browser', 'relaxBrowser'],
    ['browserExtra', 'relaxBrowserExtra'],
    ['integration', 'relaxIntegration'],
  ]
  for (const [key, field] of fields) {
    if (src[key] === true) (entry as Record<string, unknown>)[field] = true
    else delete (entry as Record<string, unknown>)[field]
  }
  if (Object.keys(entry).length) data.byPlugin[id] = entry
  else delete data.byPlugin[id]
  saveStore()
  return agentConfigOf(id)
}

/**
 * 写**工作目录**（被委派 agent 的 cwd）。
 *
 * `''` / `null` = 回到默认（调用方给的知识库根）。
 *
 * ⚠️ 本函数**不做授权校验** —— 调用方（`plugin:agent-run` / `plugin:agent:config-set`）必须先确认
 * 该路径落在插件的**可写文件授权**之内。这里只负责存。
 * （校验放在两边而不是这里，是因为"读的时候"也要校验一次：授权可能在这之后被撤销。）
 */
export function setAgentWorkRoot(pluginId: string, raw: unknown): PluginAgentConfig {
  const id = String(pluginId || '').trim()
  if (!id) return agentConfigOf('')
  const target = typeof raw === 'string' ? raw.trim() : ''
  const data = loadStore()
  const entry = data.byPlugin[id] ?? {}
  if (target) entry.workRoot = path.resolve(target)
  else delete entry.workRoot
  if (Object.keys(entry).length) data.byPlugin[id] = entry
  else delete data.byPlugin[id]
  saveStore()
  return agentConfigOf(id)
}

/** 清掉某插件的委派配置（卸载 / 「清空全部数据」时调用；返回是否本来就有） */
export function clearAgentConfig(pluginId: string): boolean {
  const id = String(pluginId || '').trim()
  if (!id) return false
  const data = loadStore()
  if (!data.byPlugin[id]) return false
  delete data.byPlugin[id]
  saveStore()
  return true
}

/** 给「插件权限」页签看的总览 */
export function listAgentConfig(): Record<string, PluginAgentConfig> {
  const out: Record<string, PluginAgentConfig> = {}
  for (const id of Object.keys(loadStore().byPlugin)) out[id] = agentConfigOf(id)
  return out
}
