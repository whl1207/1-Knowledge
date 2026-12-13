// store/index.ts 

import { defineStore } from "pinia"
import { nextTick, markRaw } from "vue"
import { clearChatArchive } from '@/lib/chatArchive'
import { TTSManager, createTTSManager } from '@/services/tts/manager'
import { normalizeQwen3Lang, qwen3ListVoices, resetQwen3Cache, QWEN3_REFERENCE_VOICE, gpustackListModels, gpustackListVoices } from '@/services/tts/qwen3'
import { qwenImageInfo } from '@/services/image/qwenImage'
import { AIUtils } from '@/services/ai-utils'
import type { McpServerConfig } from '@/types/mcp'
import { generateMcpServerId } from '@/types/mcp'
import { normalizeViewName } from '@/lib/knowFile/fileViews'
import { shouldSkipTextPreview } from '@/lib/knowFile/textPreview'
import { isFlowDslPath } from '@/shared/flowFile'
import { detectTaskScaffold, detectRetiredTaskScaffold, isTaskFile, isEmptyTaskFile, RETIRED_SCAFFOLD_LABELS, MERGED_SCAFFOLD_KEYS, MERGED_SCAFFOLD_LABELS } from '@/lib/taskFile'
import type { FileSortKey } from '@/lib/knowFile/fileSort'
import { DEFAULT_AGENT_MAX_STEPS, normalizeAgentMaxSteps } from '@/shared/agent-loop-rounds'
import { ensureBuiltinAgentPresets, refreshBuiltinAgentPresets, builtinPresetDefaultsFromStore, BUILTIN_PRESET_CAPABILITY_MIGRATION_VERSION } from '@/shared/builtinAgentPresets'
import { migratePresetToolBundles, syncCapabilityBooleans } from '@/lib/agent/capabilities'
import { normalizeWebSearchConfig, newWebSearchCustomSource, toCustomProviderId, type WebSearchConfig, type WebSearchCustomSource } from '@/shared/webSearch'
import { normalizeWebFetchConfig, type WebFetchConfig, type WebFetchChannelId } from '@/shared/webFetch'
import { BROWSER_SEARCH_ENGINES, DEFAULT_BROWSER_SEARCH_ENGINE } from '@/shared/browserSearch'
import { migrateLegacyContextWindow } from '@/lib/contextUsage'
import { deepSeekConfig, deepSeekStyleOf, migrateDeepSeekMerge, normalizeLlmType, normalizeLlmTypeList, DEEPSEEK_LEGACY_TYPE } from '@/shared/llmSources'
// 每次请求的输出上限默认值（与设置页 / 请求侧夹取共用同一份常量，避免各处写死不同数字）
import { DEFAULT_MAX_TOKENS } from '@/shared/outputTokens'
// 局域网访客（网页端）能力白名单：默认只读策略 + 旧存档归一化见 src/shared/lanGuest.ts
import { defaultLanGuestPolicy, normalizeLanGuestPolicy } from '@/shared/lanGuest'
import { ElMessage } from 'element-plus'
// 主面板 key 顺序（设置页「功能开关」据此隐藏/显示；当前面板被隐藏时自动跳到第一个可见面板）
// 来源改为 panel.main 槽位注册表：内置面板 + 插件贡献同一份数据。
// ⚠️ 必须走 vue-free 的 panelRegistry（不能 import panels.ts —— 那会形成
// store → panels → home.vue → store 的循环依赖，实测会抛 "Cannot access 'usestore' before initialization"）
import { panelKeys } from '@/lib/plugin/panelRegistry'
import { getPlatform, hasCapability } from '@/platform'
import type { OpenFileWindowPayload, OpenPluginPanelPayload } from '@/platform/contract'
// 语音输入默认快捷键 / 迁移判定：唯一来源（见 src/shared/asrShortcut.ts）
import { DEFAULT_ASR_SHORTCUT, LEGACY_ASR_SHORTCUTS, needsShortcutMigration } from '@/shared/asrShortcut'
import { aikmDsh, aikmIpc } from '@/lib/aikmIpc'
import { migrateLlmKeys } from '@/lib/llmCredentials'
declare global {
  interface Window {
    _refreshTimer: NodeJS.Timeout | null;
  }
}

// 目录树为只读静态数据（整体替换刷新，节点内容不再变化）：深度 markRaw 使其成为非响应式，
// el-tree 的深层 watch 在遍历到节点时经 __v_skip 短路，避免大目录下数秒的响应式转换/深层遍历开销
export function markRawTree(tree: any[]): any[] {
  const walk = (nodes: any[]): any[] => {
    for (const n of nodes) {
      if (n && Array.isArray(n.children) && n.children.length) walk(n.children)
      markRaw(n)
    }
    return nodes
  }
  return markRaw(walk(tree))
}
// 主面板导航按钮 key 顺序（设置页「功能开关」据此隐藏/显示；当前面板被隐藏时自动跳到第一个可见面板）
/**
 * 默认窗口交互模式（见 UI.windowMode）。
 * 有窗口壳的桌面默认「多窗口」（设置 / 文件 / 插件面板各自独立窗口，与历史行为一致）；
 * 安卓、局域网网页等单页面环境没有窗口壳，默认「单窗口」（标签页 + 页面内浮层）。
 */
export function defaultWindowMode(): 'single' | 'multi' {
    return hasCapability('window.chrome') ? 'multi' : 'single'
}

/**
 * 取路径最后一段作为文件夹名（各视图状态栏展示「当前文件夹」用）。
 * - `D:\proj\notes` / `/home/u/notes` → `notes`
 * - 根盘符（`D:\`、`/`）或空路径无法取末段时，回退为原样字符串（便于判断/展示）
 */
export function folderLabelOf(p: string): string {
    if (!p) return ''
    const trimmed = p.replace(/[\\/]+$/, '')
    if (!trimmed) return p
    const i = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'))
    return i >= 0 ? trimmed.slice(i + 1) : trimmed
}

/**
 * 路径比较用的归一化：统一分隔符 / 去掉结尾分隔符 / 忽略大小写。
 * 同一目录可能写成 `D:\a\b`、`D:/a/b` 或 `d:\A\B`（Windows 大小写不敏感），比较时必须算「同一个目录」。
 */
export function pathKeyOf(p: any): string {
    return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** p 是否就是 dir、或位于 dir 之下（按目录边界比较，`D:\ab` 不算在 `D:\a` 下） */
export function isPathInside(p: any, dir: any): boolean {
    const kp = pathKeyOf(p)
    const kd = pathKeyOf(dir)
    return !!kp && !!kd && (kp === kd || kp.startsWith(kd + '/'))
}

/**
 * 知识管理各「非文件」视图（日历 / 看板 / 表格 / 图谱 / 地图）的数据源目录：
 * 跟随文件视图的当前目录（`path`）；越出所有工作区（如直接打开外部文件）或为空时回退到当前工作区根（`root`）。
 * 这样这些视图与左侧文件树、顶部面包屑指向同一处，状态栏也就能可靠地显示「当前文件夹」。
 */
function dataDirOf(state: { path: string; root: string; roots?: string[] }): string {
    const p = String(state.path || '')
    if (!p) return state.root
    // 多工作区：path 落在哪个工作区就跟随它（只认当前工作区时，切到别的工作区的目录会被误回退到当前工作区根）
    const roots = (state.roots && state.roots.length ? state.roots : [state.root]).filter(Boolean)
    return roots.some((r) => isPathInside(p, r)) ? p : state.root
}

// 主题广播抑制标志：applyThemeFromBroadcast 应用其他窗口广播时置真，避免 setTheme 再广播造成循环
// （每个渲染进程是独立模块实例，此标志天然按窗口隔离）
let themeBroadcastGuard = false
// 上次广播的 UI 序列化串（同窗口内去重：仅在 UI 实际变化时向其它窗口广播一次）
let lastBroadcastUiJson = ''
// 上次广播的语言（语言不属于 UI，单独去重；否则只改语言时不会触发广播）
let lastBroadcastLocale = ''
// 上次下发主进程的搜索源配置（saveConfig 调用频繁，按序列化结果去重，避免重复 IPC）
let lastAppliedWebSearchJson = ''
/** DeepSeek 搜索凭据的签名（ref|inline）：变化时才重新走 IPC 解析 */
let lastDeepSeekKeySig = ''
/** 最近一次解析出的 DeepSeek 搜索明文 Key（非 Key 字段变更时也要带上，否则会把主进程里的 Key 覆盖成空） */
let lastResolvedDeepSeekSearchKey = ''
// 上次下发主进程的抓取通道配置（同上，按序列化结果去重）
let lastAppliedWebFetchJson = ''
/** DeepSeek 抓取凭据的签名（ref|inline）：变化时才重新走 IPC 解析 */
let lastDeepSeekFetchKeySig = ''
/** 最近一次解析出的 DeepSeek 抓取明文 Key（同上，防非 Key 字段变更把主进程 Key 清空） */
let lastResolvedDeepSeekFetchKey = ''

// 是否持久化标签栏（data/index）：独立文件窗口设 false，避免把新窗口打开的标签写进共享 localStorage，
// 导致主窗口重启后恢复出独立窗口产生的标签（标签栏只属于独立文件窗口，主窗口不渲染标签栏）
let persistTabs = true

// 「切到某个文件标签」请求的递增序号（见 store.knowOpenFileRequest / focusFileTab）
let knowFileRequestNonce = 0
// 「在主页右侧栏打开文件」请求的递增序号（见 store.homeOpenFileRequest）
let homeFileRequestNonce = 0
// 离开界面守卫（见 registerLeaveGuard / runLeaveGuards）：模块级数组，不进响应式状态
const leaveGuards: Array<() => boolean | Promise<boolean>> = []

// 是否持久化主面板导航（mainPanel）：独立窗口（设置/文件/浏览器）设 false。
// mainPanel 只在主窗口有意义，而独立窗口的 store 是「打开那一刻的快照」——
// 它写盘会把主窗口当前面板覆盖回旧值（现象：关闭设置子窗口后主窗口从「主页」跳回「学习」）。
let persistMainPanel = true

// 是否作为「设置写盘方」：仅设置独立窗口置真，saveConfig 时额外广播配置变更给其它窗口
let settingsConfigWriter = false

/**
 * 运行期「临时模型路由」的嵌套计数（聊天 / 集群把 store.AIconfig.llm 临时改成
 * 会话绑定的来源与模型，请求结束后才恢复）。
 *
 * 期间任何 saveConfig 都不能把这份临时值写进存档：否则「A 聊天用了 Ollama」
 * 会被当成用户把默认来源改成了 Ollama（现象：调整的模型来源/配置重开又没了）。
 * 由 beginTemporaryLlmRoute()/endTemporaryLlmRoute() 成对维护。
 */
let temporaryLlmRouteDepth = 0

/**
 * 是否持久化「工作区」相关键（root / roots / path / remoteRoots）。
 *
 * 为什么需要这个开关：工作区既能在主窗口里增删（文件面板 / 顶部工具栏），也能在设置窗口的
 * 「界面 → 工作区路径设置」里增删，而每个窗口各持一份内存副本。若所有窗口的 saveConfig 都
 * 无条件把自己那份写回共享 localStorage，就会出现「设置窗口开着 → 主窗口新增 / 切换工作区 →
 * 回设置窗口改任意一项配置（例如编辑智能体预设）」时用设置窗口的旧值（甚至空值）覆盖工作区列表，
 * 表现为「改完预设，工作区路径被清空」。
 *
 * 约定：只有主窗口在普通保存时写这几个键；工作区发生真实变更时一律走显式入口 saveWorkspace()
 * （它总是写入并通知其它窗口），因此独立窗口里的增删 / 切换依然能立即生效。
 */
let persistWorkspace = true

/**
 * 本窗口是否已执行过 loadConfig（读过 localStorage 里的工作区等配置）。
 * 未读之前内存里是默认值（root = ''），此时若因某个组件的早期保存触发 saveConfig，
 * 就会把空工作区写回去 —— 这正是「工作区路径被清空」的另一条路径，故一并挡掉。
 */
let configLoaded = false

/**
 * 「默认自定义来源」的唯一所有者（**按来源 id**，不按索引）。
 *
 * 参照 DSH 的 agentDefaultModel：默认模型/来源是一份**独立持久化的设置**，只由设置页
 * 「设为默认」这类显式入口写入；而「这个对话/这个工作流节点用哪个来源」属于**会话级选择**
 * （chat.config.customSourceIndex / 节点的 custom:<index>），路由时必须原样带上，
 * **绝不写回这份默认值**。
 *
 * 为什么必须拆开：`llm.custom.activeIndex` 一直被 home / 智能体 / 工作流当成「临时路由状态」
 * 改写（见 applyCustomSourceIndex 的调用点）。只要请求期间发生一次 saveConfig
 * （关窗口、改界面、预设任务落盘…），临时来源就会被当成默认写进存档——现象正是
 * 「设了第二个为默认，重新打开又回到第一个」。落盘时用 projectCustomDefault() 按这份默认值
 * 导出，临时值就再也进不了存档。
 */
let customDefaultSourceId: number | null = null

/**
 * 主窗口右侧可选的「全局视图」（顺序即设置页与顶部工具栏视图下拉的展示顺序）。
 * 主窗口一次只显示一个视图（单选），候选就是这几个；
 * 文件形式视图（浏览 / 源码编辑 / 可视编辑 / 思维导图 / 演示）不进这份清单 —— 文件一律在独立窗口打开，
 * 那边的可用视图按文件类型决定（见 FileWindow.vue 的 availableViews）；主窗口只在预览远程文件时
 * 自动切到「浏览」（见 explorer.vue 的 activeView），不需要用户配置。
 */
export const GLOBAL_VIEW_KEYS = ['文件', '看板', '表格', '图谱', '地图', '日历']
/** 主窗口默认视图（无有效存档时的兜底，避免右侧空白） */
export const DEFAULT_VIEW = GLOBAL_VIEW_KEYS[0]

/**
 * 是否为独立窗口的哈希（设置 / 文件 / 插件面板 / 浏览器窗口）。
 * 这些窗口不持有工作区、标签栏与主面板导航等主窗口状态，相关保存必须跳过。
 */
export const isAuxWindowHash = (hash: string): boolean =>
  /^#\/(settings-window|file-view|browser-agent|plugin-panel|voice-overlay)/.test(String(hash || ''))
if (typeof window !== 'undefined' && isAuxWindowHash(window.location?.hash)) persistWorkspace = false

/** 单独写入「工作区」相关键（root / roots / path / remoteRoots） */
function writeWorkspaceKeys(state: {
    root?: string
    roots?: string[]
    path?: string
    remoteRoots?: unknown[]
}): void {
    localStorage.setItem('root', JSON.stringify(state.root || ''))
    localStorage.setItem('roots', JSON.stringify(Array.isArray(state.roots) ? state.roots : []))
    localStorage.setItem('path', JSON.stringify(state.path || ''))
    localStorage.setItem('remoteRoots', JSON.stringify(Array.isArray(state.remoteRoots) ? state.remoteRoots : []))
}

/** 默认自定义来源在 sources 里的索引（按 id 认；找不到时回退 activeIndex，再回退 0） */
function customDefaultIndexOf(c: any): number {
    const srcs = Array.isArray(c?.sources) ? c.sources : []
    if (srcs.length === 0) return 0
    if (customDefaultSourceId !== null) {
        const byId = srcs.findIndex((s: any) => s && s.id === customDefaultSourceId)
        if (byId >= 0) return byId
    }
    const ai = typeof c?.activeIndex === 'number' ? c.activeIndex : 0
    return ai >= 0 && ai < srcs.length ? ai : 0
}

/**
 * 落盘投影：只导出「默认来源」的 activeIndex 与扁平字段。
 *
 * 运行期的 `activeIndex` / 扁平字段可能正被某个请求临时套用成它自己的来源
 * （见 applyCustomSourceIndex），那份临时值属于运行时状态，不该进存档——
 * 存档里只留默认值，重启后照旧是用户设的那个来源。
 */
function projectCustomDefault(c: any): any {
    if (!c || !Array.isArray(c.sources) || c.sources.length === 0) return c
    const idx = customDefaultIndexOf(c)
    const src = c.sources[idx]
    if (!src) return c
    return {
        ...c,
        activeIndex: idx,
        name: src.name || '',
        api_url: src.api_url || '',
        api_key: src.api_key || '',
        apiKeyRef: src.apiKeyRef || '',
        model: src.model || '',
        embed_model: src.embed_model || '',
        available_models: Array.isArray(src.available_models) ? src.available_models : [],
    }
}

/** 通知其它窗口（主窗口）从 localStorage 重新同步配置；仅「设置写盘方」发送 */
function broadcastSettingsChanged(uiJson: string, locales: string, aiConfigJson?: string): void {
    if (!settingsConfigWriter || typeof window === 'undefined') return
    if (!hasCapability('events.bus')) return
    try {
        getPlatform().events.emit('settings-config-changed', {
            ui: JSON.parse(uiJson),
            locales,
            // AI 配置也随广播一起带上：主窗口只 loadConfig 时如果被后续旧内存 saveConfig 覆盖，
            // 会出现「设置里改了默认模型来源、重启后又变回去」；这里直接同步内存。
            ...(aiConfigJson ? { aiConfig: JSON.parse(aiConfigJson) } : {}),
        })
    } catch (e) { /* 忽略 */ }
}

// ---------------------------------------------------------------------------
// 多窗口配置写盘：按 key 的乐观并发（避免旧窗口整份快照覆盖别处的新设置）
//
// 背景：每个窗口各持一份 store 内存快照。设置窗口、主窗口、文件/插件/浏览器子窗口
// 都会在各自的 saveConfig 里把 AIconfig / agentPresets / mcpServers / UI… 整份写回
// localStorage。只要两个窗口同时开着，最后写盘的那个就会用自己的旧值覆盖别人的新值
// （现象：设置里加了智能体 / 换了模型来源，重开设置又没了）。
//
// 做法：记录「本窗口上次同步到的值」（base）。写盘时三路比较：
//   - 本窗口没改过（next === base）而 localStorage 已被别人改过（stored !== base）
//     → 远端更新，**跳过写入**，不覆盖；
//   - 本窗口改过（next !== base）→ 本地写，最后一次修改生效；
//   - 都没改 → 照写（幂等）。
// 跳过写入时 base 保持旧值，后续仍不会覆盖远端；等到本窗口真正改动该 key 时才接管。
// 注意：base 必须用「上次读到的值」而不是「当前内存值」，否则跳过一次后下一次又会被当成
// 本地修改而覆盖远端。快照点 = loadConfig 末尾、syncConfigFromPeers 末尾。
// ---------------------------------------------------------------------------
const SHARED_CONFIG_KEYS = [
    'interfaceConfigMode', 'locales', 'pythonSandbox', 'AIconfig', 'customLlmSources',
    'llmSourceStatus', 'llmDisabledSources', 'llmCustomSourceStatus', 'UI', 'mapConfig',
    'agentPresets', 'generalAgentMaxSteps', 'mcpServers', 'webSearchConfig', 'webFetchConfig',
    'collab', 'remoteFs', 'lan', 'skillsPath', 'agentPresetPath', 'agentTools',
    'disabledSkills', 'skillStoreSources', 'pluginStoreSources',
    // 导航/标题/视图这类界面配置也被各窗口整份写回：一并做三路比较，避免子窗口把主窗口刚改的导航覆盖
    'hiddenNavs', 'hiddenExtras', 'customTitle', 'view', 'treeSort',
] as const

/** key → 本窗口上次同步到的序列化值（null = 当时不存在） */
const sharedConfigBase = new Map<string, string | null>()

/** 把当前 localStorage 里的共享配置快照成 base（loadConfig / syncConfigFromPeers 末尾调用） */
function snapshotSharedConfigBase(): void {
    if (typeof localStorage === 'undefined') return
    for (const key of SHARED_CONFIG_KEYS) sharedConfigBase.set(key, localStorage.getItem(key))
}

/**
 * 带三路比较地写一个共享配置键。
 * @returns true=已写入；false=远端更新（本地未改）而跳过
 */
function commitSharedConfig(key: string, next: string): boolean {
    if (typeof localStorage === 'undefined') return false
    const base = sharedConfigBase.has(key) ? (sharedConfigBase.get(key) ?? null) : null
    const stored = localStorage.getItem(key)
    // base 是本窗口上次读到的值：与它不同才算「本窗口改过」
    const localChanged = next !== base
    const remoteChanged = stored !== base
    if (remoteChanged && !localChanged) {
        // 别的窗口在本窗口读盘之后改过这个键，而本窗口没改它 → 以远端为准，不覆盖
        return false
    }
    localStorage.setItem(key, next)
    sharedConfigBase.set(key, next)
    return true
}

/** 解析 JSON 数组；不是数组返回 null */
function parseJsonArray(raw: string | null): any[] | null {
    if (!raw) return null
    try {
        const v = JSON.parse(raw)
        return Array.isArray(v) ? v : null
    } catch {
        return null
    }
}

/** 两个对象/值是否等价（预设对象来自同一份 JSON，键序稳定；这里再做一次排序兜底） */
function sameJsonValue(a: any, b: any): boolean {
    if (a === b) return true
    try { return stableJson(a) === stableJson(b) } catch { return false }
}
function stableJson(v: any): string {
    if (v === null || typeof v !== 'object') return JSON.stringify(v)
    if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']'
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}'
}

/**
 * 按 id 对「数组型配置」做三路合并（agentPresets 等）。
 *
 * 场景：设置窗口开着时，主窗口里的 AI 用 preset_write 新建了一个预设；
 * 用户在设置里又新建一个 → 两个窗口都「改过」agentPresets。
 * 纯 last-writer-wins 会让后者把前者的新增整份覆盖掉（现象：刚加的智能体又没了）。
 * 这里按 id 合并：
 * - 双方都有：本地改过用本地，否则远端改过用远端，都没改用本地；
 * - 只有本地有：本地新增 → 保留；远端删除且本地未改 → 尊重删除；
 * - 只有远端有：远端新增 → 保留；本地删除且远端未改 → 尊重删除。
 * 顺序：本地顺序在前，远端新增的按远端顺序追加。
 */
function mergeById(baseJson: string | null, storedJson: string | null, nextJson: string): string | null {
    const base = parseJsonArray(baseJson)
    const remote = parseJsonArray(storedJson)
    const local = parseJsonArray(nextJson)
    if (!base || !remote || !local) return null
    const idOf = (p: any): string => String(p?.id ?? '')
    const baseMap = new Map(base.map((p) => [idOf(p), p]))
    const remoteMap = new Map(remote.map((p) => [idOf(p), p]))
    const localMap = new Map(local.map((p) => [idOf(p), p]))
    const order: string[] = []
    const pushed = new Set<string>()
    for (const p of local) { const id = idOf(p); if (id && !pushed.has(id)) { pushed.add(id); order.push(id) } }
    for (const p of remote) { const id = idOf(p); if (id && !pushed.has(id)) { pushed.add(id); order.push(id) } }
    const out: any[] = []
    for (const id of order) {
        const inBase = baseMap.has(id)
        const inLocal = localMap.has(id)
        const inRemote = remoteMap.has(id)
        const b = baseMap.get(id)
        const l = localMap.get(id)
        const r = remoteMap.get(id)
        if (inLocal && inRemote) {
            const localChanged = !sameJsonValue(l, b)
            const remoteChanged = !sameJsonValue(r, b)
            out.push(localChanged ? l : (remoteChanged ? r : l))
        } else if (inLocal) {
            // 本地新增，或远端删除：本地改过就保留本地，否则尊重远端删除
            if (inBase && !inRemote && sameJsonValue(l, b)) continue
            out.push(l)
        } else if (inRemote) {
            // 远端新增，或本地删除：远端改过就保留远端，否则尊重本地删除
            if (inBase && !inLocal && sameJsonValue(r, b)) continue
            out.push(r)
        }
    }
    return JSON.stringify(out)
}

/**
 * commitSharedConfig 的「双方都改过时按 id 合并」版本。
 * @returns 最终写入的 JSON（跳过时返回 null）
 */
function commitSharedConfigMerged(key: string, next: string): string | null {
    if (typeof localStorage === 'undefined') return null
    const base = sharedConfigBase.has(key) ? (sharedConfigBase.get(key) ?? null) : null
    const stored = localStorage.getItem(key)
    const localChanged = next !== base
    const remoteChanged = stored !== base
    if (remoteChanged && !localChanged) return null
    let value = next
    if (remoteChanged && localChanged) {
        value = mergeById(base, stored, next) || next
    }
    localStorage.setItem(key, value)
    sharedConfigBase.set(key, value)
    return value
}

/**
 * 预设主题配色表（设置页「界面-主题」18 个预设主题；changeTheme 统一从表取值，
 * 下拉框由 Object.keys 生成，labelEn 供英文界面展示）
 */
/** 跨平台取父目录：Windows 盘符根 / Linux 根正确归位（返回父目录或空串） */
export function parentPathOf(p: string): string {
    if (!p) return ''
    const sep = p.includes('\\') ? '\\' : '/'
    const trimmed = p.replace(/[\\/]+$/, '')
    if (!trimmed) return ''
    const i = trimmed.lastIndexOf(sep)
    if (i <= 0) {
        if (sep === '/' && trimmed.startsWith('/')) return '/'
        return ''
    }
    return trimmed.substring(0, i)
}

/**
 * 面包屑：把绝对路径按层级拆成「可点击跳转」的分段。
 * 与 view_file.vue 的文件视图工具栏共用同一份实现，避免各视图各自实现出现差异。
 */
export function crumbsOf(p: string): { label: string; path: string }[] {
    if (!p) return []
    const sep = p.includes('\\') ? '\\' : '/'
    const isRootAbs = p.startsWith('/')
    const parts = p.split(sep).filter(Boolean)
    const arr: { label: string; path: string }[] = []
    let acc = ''
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i]
        acc = acc ? acc + sep + part : (isRootAbs ? '/' + part + sep : part + sep)
        arr.push({ label: part, path: acc })
    }
    return arr
}

/** 用户自建主题（存在 UI.customThemes；与内置 THEMES 分开，可添加 / 删除） */
export interface CustomTheme {
    name: string
    backgroundColor: string
    borderColor: string
    menuColor: string
    menuActiveColor: string
    fontColor: string
    fontActiveColor: string
}

export const THEMES: Record<string, { labelEn: string; backgroundColor: string; borderColor: string; menuColor: string; menuActiveColor: string; fontColor: string; fontActiveColor: string }> = {
    '浅蓝': { labelEn: 'Light Blue', backgroundColor: "#ffffff", borderColor: "#d0d7de", menuColor: "#fafcff", menuActiveColor: "#cde4ff", fontColor: "#1f2328", fontActiveColor: "#03254d" },
    '浅红': { labelEn: 'Light Red', backgroundColor: "#ffffff", borderColor: "#888888", menuColor: "#f0f0f0", menuActiveColor: "#ECD7D6", fontColor: "#111111", fontActiveColor: "#990000" },
    '深色': { labelEn: 'Dark', backgroundColor: "#0D1117", borderColor: "#30363D", menuColor: "#161617", menuActiveColor: "#24272E", fontColor: "#ffffff", fontActiveColor: "#CCA700" },
    '灰色': { labelEn: 'Gray', backgroundColor: "#1e1e1e", borderColor: "#444444", menuColor: "#303030", menuActiveColor: "#4c4c4c", fontColor: "#ffffff", fontActiveColor: "#ffff00" },
    '午夜蓝': { labelEn: 'Midnight Blue', backgroundColor: "#1a1b26", borderColor: "#414868", menuColor: "#24283b", menuActiveColor: "#06318d", fontColor: "#c0caf5", fontActiveColor: "#eaf556" },
    '樱花粉': { labelEn: 'Cherry Pink', backgroundColor: "#fef0f0", borderColor: "#f5c6c6", menuColor: "#fce4e4", menuActiveColor: "#f8b4b4", fontColor: "#8b3a3a", fontActiveColor: "#5c1a1a" },
    '海洋蓝': { labelEn: 'Ocean Blue', backgroundColor: "#eef5fb", borderColor: "#b3d4f0", menuColor: "#e0edf7", menuActiveColor: "#b8d8f0", fontColor: "#1a5276", fontActiveColor: "#0e2f44" },
    '极光绿': { labelEn: 'Aurora Green', backgroundColor: "#0d1b2a", borderColor: "#1b3a2a", menuColor: "#162a3a", menuActiveColor: "#1a4a3a", fontColor: "#8de0a0", fontActiveColor: "#00ff88" },
    '暗夜绿': { labelEn: 'Dark Green', backgroundColor: "#0a1f14", borderColor: "#1a3a28", menuColor: "#102a1c", menuActiveColor: "#1a4a30", fontColor: "#a8d5b8", fontActiveColor: "#4ade80" },
    '珊瑚橙': { labelEn: 'Coral Orange', backgroundColor: "#fef5ef", borderColor: "#fad1b0", menuColor: "#fce8d8", menuActiveColor: "#f8c8a8", fontColor: "#7a3a1a", fontActiveColor: "#cc5500" },
    '巧克力': { labelEn: 'Chocolate', backgroundColor: "#f5efe8", borderColor: "#d4bc9a", menuColor: "#ede0d0", menuActiveColor: "#dcc8a8", fontColor: "#3d2b1f", fontActiveColor: "#6b3a1a" },
}

/** 主题名归一化：THEMES 表是唯一真源（下拉选项由 Object.keys(THEMES) 生成），「自定义」是唯一允许的表外值。
 *  历史默认值写作 '浅蓝色'（多一个「色」），与表键 '浅蓝' 不匹配 → 新装软件的主题下拉框选不中任何项
 *  （浏览器显示第一项，但 v-model 值仍是 '浅蓝色'），且 changeTheme() 取不到配色。
 *  返回 true 表示发生了修正（调用方据此决定是否需要落盘）。 */
export function normalizeThemeName(ui: any): boolean {
    if (!ui || typeof ui !== 'object') return false
    // 旧版唯一自定义项：迁移成一个可命名、可删除的自建主题（颜色沿用当前值）
    if (ui.theme === '自定义') {
        const list: CustomTheme[] = Array.isArray(ui.customThemes) ? ui.customThemes : []
        let name = '我的主题'
        let n = 2
        while (list.some((t) => t?.name === name) || THEMES[name]) name = `我的主题 ${n++}`
        list.push({
            name,
            backgroundColor: ui.backgroundColor || '#ffffff',
            borderColor: ui.borderColor || '#d0d7de',
            menuColor: ui.menuColor || '#f6f8fa',
            menuActiveColor: ui.menuActiveColor || '#9ec4f0',
            fontColor: ui.fontColor || '#1f2328',
            fontActiveColor: ui.fontActiveColor || '#03254d',
        })
        ui.customThemes = list
        ui.theme = name
        return true
    }
    if (THEMES[ui.theme]) return false
    if (Array.isArray(ui.customThemes) && ui.customThemes.some((t: any) => t && t.name === ui.theme)) return false
    ui.theme = '浅蓝'
    return true
}

// 默认 AI 配置快照（「恢复默认 AI 配置」用）：state() 首次执行时捕获出厂默认值，
// 确保恢复结果与初始默认完全一致，不受后续 loadConfig 合并/用户修改影响
let DEFAULT_AIconfig: any = null
let _aiConfigCaptured = false
/**
 * `secureLlmCredentials()` 的重入闸。
 * 该动作用 `this.saveConfig()` 落盘，而 saveConfig 末尾又会调它 —— 没有闸会变成递归。
 */
let securingLlmKeys = false
export const usestore = defineStore('data', {
    // 创建state
    state: () => {
        const s = {
        root: "" as string, // 当前工作区路径（兼容旧字段，指向 roots 中的当前项）
        roots: [] as string[], // 工作区列表（支持多个工作区）
        path: "" as string, // 当前路径
        // 知识管理各全局视图（文件 / 看板 / 图谱 / 表格 / 地图 / 日历）共用的目录导航历史：
        // 顶部工具栏的后退 / 前进即移动这里的指针，栈内的当前项始终等于 path
        knowNavStack: [] as string[],
        knowNavIndex: -1 as number,
        // 顶部工具栏的搜索词（各全局视图共用一份，搜索框只在 explorer 里渲染一个）
        knowQuery: '' as string,
        // 顶部工具栏「刷新」递增计数：各视图 watch 它重新拉取自己的数据
        knowRefreshTick: 0 as number,
        skillsPath: "" as string, // 技能文件夹路径
        agentPresetPath: "" as string, // Agent 预设（.agent 文件）存储文件夹路径；空 = 本地存储（localStorage）
        // 工具管理：智能体/技能（Agent 循环）默认可调用的工具白名单（null=默认全集，[]=全部关闭，其他=仅启用列表中的工具）
        agentTools: null as string[] | null,
        // 技能管理：被禁用的技能名（开关关闭的技能不注入智能体、不被 skill 工具加载）
        disabledSkills: [] as string[],
        // 技能商店：用户自定义的 GitHub 技能源（owner/repo）
        skillStoreSources: [] as { name: string; url: string; type: string }[],
        /** 插件商店自定义来源（{ name, url }；url 为共享目录 /fs/store 或任意商店清单地址） */
        pluginStoreSources: [] as { name: string; url: string }[],
        tree: [] as any, // 目录结构
        treeSort: { by: 'name', order: 'asc' } as { by: FileSortKey; order: 'asc' | 'desc' }, // 文件树排序方式
        // 主进程文件树版本号：持久化在 store 使面板重挂载后仍可命中「数据未变」快路径，
        // 避免每次切换都整树回传（海量文件下内存暴涨）；初始 -1 强制首次加载
        treeVersion: -1 as number,
        // 应用内文件剪贴板：文件树 panel.vue 与「文件」视图 view_file.vue 共用一份
        // （paths = 已复制 / 已剪切的路径，cut = true 表示剪切，粘贴时移动）；仅会话内有效，不持久化
        fileClipboard: null as { paths: string[]; cut: boolean } | null,
        data: [] as any, // 打开的文件数据
        index: null as any, // 打开的文件序号
        view: [] as any, // 视图
        mainPanel: "主页" as any, // 主面板
        /** 旧存档 mainPanel='学习' 迁移标记：知识处理挂载后自动打开学习-总览 */
        pendingLearningOpen: false,
        /**
         * 导航栏插件收纳启动器（fa fa-th-large）是否已点开：
         * 为 true 时主内容区渲染「插件网格」而不是当前主面板（见 App.vue 的 plugin-launcher-active）。
         * 只在主窗口有效，不持久化（每次启动都从当前主面板开始，避免重启后停在一个「入口页」）。
         */
        pluginLauncherOpen: false as boolean,
        /**
         * 单窗口模式下主内容区是否正在显示「浏览器」模块（点击左侧/顶部地球图标切换）。
         * 不持久化：重启后回到主面板；多窗口模式仍打开独立浏览器窗口。
         */
        browserPanelOpen: false as boolean,
        /** 多窗口模式下独立浏览器窗口是否打开（主窗口导航图标激活态用；单窗口用 browserPanelOpen） */
        browserActive: false as boolean,
        /**
         * 单窗口环境（浏览器 / 安卓）以「应用内浮层」打开的插件面板参数：非空时 App.vue 渲染插件面板浮层。
         * 桌面版一律走真正的独立子窗口，这里保持 null（见 openPluginPanel）。
         */
        pluginPanelOverlay: null as OpenPluginPanelPayload | null,
        settingsOpen: false as boolean,
        settingsNav: '' as string,
        // 单窗口环境（安卓 / 网页端）的应用内文件窗口参数：非空时 App.vue 以浮层渲染 FileWindow。
        // 桌面版一律走真正的独立窗口，这里保持 null（见 openFileWindow）
        fileWindowOverlay: null as OpenFileWindowPayload | null,
        /**
         * 知识管理「把某个已打开的文件标签 activate」的请求（不持久化）。
         * 文件树 / 各视图点击文件后，由 store 统一发这个请求；explorer 收到后把右侧标签切到该文件。
         * nonce 保证「连续打开同一个文件」也会触发 watcher。
         */
        knowOpenFileRequest: null as { path: string; nonce: number } | null,
        /**
         * 知识管理右侧当前激活的**文件标签**路径（视图标签激活时为空串）。
         * 文件树据此高亮「正在看的文件」；不持久化，由 explorer 维护。
         */
        knowActiveFileTabPath: '' as string,
        /**
         * 知识管理右侧正在浏览的「远程工作区目录」（不持久化）。
         * 远程文件树里点文件夹 → 文件视图切到远程目录，展示 /fs/list 返回的条目；
         * 回到本地目录（点本地文件 / 文件夹）时清空，右侧恢复本地视图。
         */
        knowRemoteDir: null as { rootId: string; rel: string; label: string } | null,
        /** 远程目录的导航历史（与本地 knowNavStack 分开，互不污染） */
        knowRemoteNavStack: [] as Array<{ rootId: string; rel: string; label: string }>,
        knowRemoteNavIndex: -1 as number,
        /**
         * 单窗口模式下「在主页右侧栏打开文件」的请求（不持久化）。
         * 主页已经有文件标签的能力，因此单窗口模式里从主页打开文件时优先放进侧栏，
         * 不再叠一层全屏文件浮层（避免两个文件视图同时争用 store.index）。
         */
        homeOpenFileRequest: null as { payload: OpenFileWindowPayload; nonce: number } | null,
        // 自定义标题（设置页「界面-自定义标题」；非空时顶部标题固定不变，不再随当前面板变化）
        customTitle: '',
        // 界面配置随软件分发：开启后界面配置保存到软件根目录 interface-config.json（便于整机分发），关闭则存 localStorage
        interfaceConfigMode: false,
        // 功能开关：被隐藏的主面板导航按钮 key（设置页「界面-功能开关」控制，App.vue 导航栏据此过滤）
        hiddenNavs: [] as string[],
        /**
         * 功能开关（非主面板入口）：被隐藏的右上/左上/底部导航入口 key。
         * 目前有 'agent'（浏览器 Agent 的独立窗口入口）与 'attention'（待我处理）；
         * 设置页「通用 → 基础 → 导航与模块」控制。
         */
        hiddenExtras: [] as string[],
        /**
         * 局域网访客（网页端）可见性：由主机「协作 → 共享 → 局域网共享」下发。
         * 只在访客页使用；null = 未收到策略（不额外限制），[] = 一个都不给。
         * 与 hiddenNavs 叠加：主机允许 ∩ 访客本地未隐藏。
         */
        lanGuestVisibleNavs: null as string[] | null,
        /** 局域网访客可见的插件 id；null = 未收到策略（不额外限制），[] = 不共享插件 */
        lanGuestVisiblePlugins: null as string[] | null,
        kbPathToOpen: null as string | null, // 待加载的知识库(.kb)文件路径（从知识库打开时跳转到知识处理模块）
        locales: 'zh', // 语言
        TrustedPython: false, // 兼容旧字段（pythonSandbox 三态模式）
        pythonSandbox: 'workspace' as 'safe' | 'workspace' | 'trusted', // Python 执行沙箱模式（借鉴 Codex sandbox_mode）：safe=只读 / workspace=工作区写入 / trusted=完全访问
        mcpServers: [] as McpServerConfig[], // MCP 服务配置（设置页管理，localStorage 持久化）
        // 联网搜索源配置（设置页「工具 → 搜索」管理；默认 Bing 免 Key；localStorage 持久化并下发给主进程）
        webSearch: normalizeWebSearchConfig(null) as WebSearchConfig,
        // 网页抓取通道配置（设置页「工具 → 抓取」管理；默认 direct → browser，DeepSeek 抓取默认关闭）
        webFetch: normalizeWebFetchConfig(null) as WebFetchConfig,
        // 局域网协同文件编辑配置（设置页「基础-协作」管理，localStorage 持久化）
        collab: {
            enabled: false, // 主开关：关闭时编辑器状态栏不显示协同图标
            port: 3346, // WebSocket 协同服务端口（与 LAN 静态共享 3345 分离）
            maxMembers: 10, // 房间最大成员数（2~20）
            permissionMode: 'open' as 'open' | 'approve' | 'readonly', // 编辑权限：open=开放 / approve=请求-批准 / readonly=只读
            token: '', // 房间 Token（分享时为空则自动生成并回填）
            autoSaveSeconds: 30, // 宿主自动写盘间隔（秒）
            nickname: '', // 客户端名称（连接/加入时展示给其他成员）
        },
        // 远程文件共享服务配置（主机，设置页「协作」管理）
        remoteFs: {
            enabled: false, // 是否开启共享文件夹
            port: 3347, // HTTP 文件服务端口
            rootDir: '', // 共享根目录
            token: '', // 访问凭据
            // 局域网用户权限：readonly=只读（默认） / md=允许直接编辑 Markdown
            permission: 'readonly' as 'readonly' | 'md',
        },
        // 局域网共享：知识库目录 + 访客（网页端）能力白名单（主机，设置页「协作→共享 / 权限」配置）
        lan: {
            kbDir: '', // 供局域网网页端列出/读取 .kb 的共享目录
            // 访客权限（默认全只读，等价于「只能普通对话 + 知识库检索」）——
            // 详见 src/shared/lanGuest.ts；后续主进程 /api/agent/* 直接消费本策略
            guest: defaultLanGuestPolicy(),
            // 访客权限模型版本：权限页首版（无此字段）的 requireToken 默认 true，
            // 现改为默认「不需要令牌」→ 旧存档按版本标记回落新默认（详见 loadConfig）
            guestVersion: 2,
        },
        // 远程工作区（客户端，文件树下方分区显示）
        remoteRoots: [] as import('@/types/collab').RemoteRoot[],
        UI: {
            // 主题名必须与 THEMES 表键完全一致（多一个「色」就会让下拉框选不中、丢失当前主题）
            theme: '浅蓝',
            backgroundColor: "#ffffff",
            borderColor: "#d0d7de",
            menuColor: "#f6f8fa",
            menuActiveColor: "#9ec4f0",
            fontColor: "#1f2328",
            fontActiveColor: "#03254d",
            /** 用户自建主题（可命名、可删除；内置主题仍在 THEMES 表里） */
            customThemes: [] as CustomTheme[],
            /** 文件查看器默认选择：扩展名 → 查看器 id（空 = 自动按优先级） */
            fileViewerDefaults: {} as Record<string, string>,
            windowZoom: 100, // 窗口缩放比例（百分比，50~200；由主进程 window-zoom.json 持久化）
            navLayout: 'top' as 'top' | 'left' | 'bottom', // 导航栏布局：top=顶部（默认）/ left=左侧 / bottom=下方
            pluginNavMode: 'auto' as 'auto' | 'flat' | 'panel', // 插件导航：auto=放不下才收纳 / flat=始终平铺 / panel=始终收进可搜索的插件面板
            /**
             * 窗口交互模式（统一「打开文件 / 设置 / 插件面板」的落点）：
             *  - multi：多窗口（桌面默认）——设置、文件窗口、插件面板各开独立窗口；
             *  - single：单窗口（安卓 / 网页默认，也可在桌面手动选择）——一切都在主窗口内完成：
             *    文件进标签页、设置进页面内浮层、插件面板进页面内浮层。
             *
             * ⚠️ 初值固定为 'multi'，真正的默认值在 loadConfig 里按运行环境决定（见 defaultWindowMode）。
             * 不能在模块初始化时调 getPlatform()：那会把平台后端**过早缓存**，
             * 万一 preload / Capacitor 还没就绪，就会把整个窗口误判成 browser 后端（文件读取直接报
             * “IPC 不可用”），子窗口尤其容易踩到。
             */
            windowMode: 'multi' as 'single' | 'multi',
            closeToTray: false, // 关闭按钮行为：false=直接退出（默认）/ true=折叠到托管区（托盘，后台任务继续运行）
            // ↑ 主进程是唯一事实源（userData/app-behavior.json，见 electron/main/tray-service.ts），
            //   这里仅镜像一份供界面显示与关闭提醒判定，设置页改动经 IPC 下发主进程落盘
            browserHomeUrl: '', // 浏览器 Agent 默认首页（仅手动打开浏览器时首个标签加载）
            browserSaveDir: '', // 浏览器保存文件夹（离线保存网页 + 收藏书签落盘目录；留空=当前工作区根目录）
            browserNewTab: 'bookmarks' as string, // 新标签页内容：bookmarks=收藏夹网格（默认）/ blank=空白页（宽松类型：模板 select 绑定）
            browserSearchEngine: 'bing', // 地址栏搜索使用的引擎（bing/google/baidu/sogou/duckduckgo/custom，见 shared/browserSearch.ts）
            browserSearchTemplate: '', // 自定义搜索 URL 模板（含 {q} 占位符；仅 browserSearchEngine='custom' 时生效）
            browserGridCols: 0, // 新标签页收藏夹网格每行书签数（0=按窗口宽度自动）
            browserAllowEval: false, // 允许 AI 调用 browser_eval 执行任意 JS（默认关闭；改后即刻下发主进程）
            browserPageBudget: 8, // 每个 Agent 会话最多保留的页面数（超出回收最旧页）
            browserSnapshotInteractiveOnly: false, // 默认快照只输出可交互节点（省 token）
            browserDownloadDir: '', // 浏览器下载目录（留空=userData/browser-downloads）
            browserBlockDangerousDownloads: true, // 阻止 exe/msi/bat/ps1 等可执行文件下载
            browserMaxDownloadMB: 2048, // 单文件下载大小上限（MB，0=不限）
            browserShowActionCursor: true, // AI 动作时在页面内显示光标/标签（视觉反馈）
            browserClipDir: '网页剪藏', // 「保存 Markdown 到知识库」落点：知识库根目录下的子文件夹（留空=直接存根目录）
            browserClipFrontMatter: true, // Markdown 剪藏是否附带 YAML front matter（标题/来源/时间，便于知识库视图识别）
            browserShowBookmarks: true, // 顶部工具栏是否显示「收藏夹」图标
            browserShowDownloads: true, // 顶部工具栏是否显示「下载」图标
            browserShowHistory: true, // 顶部工具栏是否显示「历史」图标
            wordExportStylePath: '', // Word 导出样式文件（.docx，可选；留空则用内置默认样式）
            wordExportTemplate: 'gongwen', // Word 导出模板：gongwen=公文(GB/T 9704-2012)/cn=中文论文/en=英文论文(APA)/custom=自定义 .docx
            // 文字对齐模式（仅作用于「浏览视图」md_read 与「可视编辑渲染态」BlockEditor 两处）：
            //  - justify（默认）：用 CSS text-align: justify，浏览器原生两端对齐，不跑排版引擎
            //  - kp：开启 Knuth–Plass（K-P）最优断行 + 逐行拉伸的精细排版（长文首次渲染略慢）
            textAlignMode: 'justify' as 'justify' | 'kp',
            // 工作步骤展示档位（对齐 DSH 的 ui-chat.transcriptView）：
            // compact 简洁 / standard 标准 / detailed 详细 / verbose 完全展开
            stepDetailMode: 'standard' as 'compact' | 'standard' | 'detailed' | 'verbose',
            // 工作步骤收起时机（对齐 DSH 的 collapseTiming）：回答结束后 / 下次有新消息时
            stepCollapseTiming: 'completion' as 'completion' | 'next-input',
            // 运行中显示策略：auto 跟随档位 / all 显示完整窗口 / current 只显示最新执行单元
            liveStepMode: 'auto' as 'auto' | 'all' | 'current',
            // 聊天列表是否显示「已归档」的聊天（对齐 DSH 的归档筛选；默认隐藏）
            showArchivedChats: false as boolean,
        }, // 主题颜色
        AIconfig: {
            // 大模型配置
            llm: {
                // 支持的模型类型
                // 单来源键列表：DeepSeek 只有一个来源，接口样式由 deepseek.api_style 决定（历史 'deepseek-responses' 已合并）
                types: ['ollama', 'lmstudio', 'openai', 'deepseek', 'glm', 'kimi', 'mimo', 'gpustack', 'anthropic', 'google', 'azure', 'custom'],
                type: 'ollama', // 当前使用的类型
                // Ollama 配置
                ollama: {
                    model_url: 'http://127.0.0.1:11434',
                    model: '',
                    embed_model: '', // 默认嵌入模型（知识库向量化用）
                    available_models: [] as any[],
                },
                // LM Studio 配置 (兼容 OpenAI API)
                lmstudio: {
                    base_url: 'http://localhost:1234', // LM Studio 默认地址
                    model: '',
                    embed_model: '', // 默认嵌入模型（知识库向量化用）
                    available_models: [] as string[],
                    api_key: '', // 可选，LM Studio 默认不需要
                    apiKeyRef: '', // 凭据引用（路线图 2.3）：优先于 api_key
                },
                // OpenAI 兼容 API 配置 (包括 DeepSeek, OpenAI, 其他兼容API)
                openai: {
                    api_key: '',
                    base_url: 'https://api.openai.com/v1', // OpenAI 默认地址
                    model: 'gpt-4o-mini', // 默认模型
                    embed_model: '', // 默认嵌入模型（如 text-embedding-3-small）
                    available_models: [] as string[], // 可用的模型列表
                    apiKeyRef: '', // 凭据引用（路线图 2.3）
                },

                // DeepSeek 独立配置（与 OpenAI 分开，避免互相影响）
                deepseek: {
                    api_key: '',
                    base_url: 'https://api.deepseek.com', // DeepSeek 默认地址
                    api_style: 'chat' as 'chat' | 'responses', // 接口样式：chat=Chat Completions（默认）/ responses=Responses API
                    model: 'deepseek-flash', // 默认模型（官方模型名：deepseek-flash / deepseek-v4-pro）
                    embed_model: '', // 默认嵌入模型（DeepSeek 无官方嵌入 API，可填兼容网关的嵌入模型）
                    available_models: [] as string[], // 可用的模型列表
                    apiKeyRef: '', // 凭据引用（路线图 2.3）
                },
                
                // DeepSeek Responses API 配置（OpenAI Responses 格式；联网搜索由本地 web_search 工具承担）
                deepseekResponses: {
                    api_key: '',
                    base_url: 'https://api.deepseek.com',
                    model: 'deepseek-flash', // 官方模型名：deepseek-flash / deepseek-v4-pro
                    embed_model: '', // 默认嵌入模型（Responses 无嵌入接口，可留空）
                    available_models: [] as string[], // 可用的模型列表
                    apiKeyRef: '', // 凭据引用（路线图 2.3）
                },

                // 智谱 GLM / Moonshot Kimi / 小米 MiMo：内置的 OpenAI 兼容互联网来源
                // （地址按各家官方 OpenAI 兼容端点预填；模型名可留空后点「获取模型」）
                glm: {
                    api_key: '', apiKeyRef: '',
                    base_url: 'https://open.bigmodel.cn/api/paas/v4',
                    model: '', // 点「测试连接」会从 /models 自动拉取并回填
                    embed_model: '',
                    available_models: [] as string[],
                },
                kimi: {
                    api_key: '', apiKeyRef: '',
                    base_url: 'https://api.moonshot.cn/v1',
                    model: '',
                    embed_model: '',
                    available_models: [] as string[],
                },
                mimo: {
                    api_key: '', apiKeyRef: '',
                    base_url: 'https://api.xiaomimimo.com/v1',
                    model: 'mimo-v2.6-pro',
                    embed_model: '',
                    available_models: [] as string[],
                },

                // GPUStack 配置（内置来源，自托管推理服务平台；OpenAI 兼容端点默认在 /v1-openai 前缀下）
                gpustack: {
                    base_url: 'http://localhost', // GPUStack 服务地址（填裸地址即可，请求自动补 /v1-openai）
                    api_key: '',
                    model: '',
                    embed_model: '', // 默认嵌入模型（GPUStack 部署了嵌入模型时填写）
                    available_models: [] as string[],
                    apiKeyRef: '', // 凭据引用（路线图 2.3）
                },
                
                // Anthropic Claude 配置
                anthropic: {
                    api_key: '',
                    model: 'claude-3-haiku-20240307',
                    api_version: '2023-06-01',
                    embed_model: '', // 默认嵌入模型（Anthropic 无嵌入接口，可留空）
                    apiKeyRef: '', // 凭据引用（路线图 2.3）
                    available_models: [] as string[],
                },
                
                // Google Gemini 配置
                google: {
                    api_key: '',
                    model: 'gemini-pro',
                    embed_model: '', // 默认嵌入模型（如 text-embedding-004）
                    apiKeyRef: '', // 凭据引用（路线图 2.3）
                    available_models: [] as string[],
                },
                
                // Azure OpenAI 配置
                azure: {
                    api_key: '',
                    endpoint: '',
                    deployment: '',
                    embed_model: '', // 默认嵌入部署名（知识库向量化用）
                    api_version: '2024-02-15-preview',
                    apiKeyRef: '', // 凭据引用（路线图 2.3）
                    available_models: [] as string[],
                },
                
                // 自定义API配置（支持多个自定义来源：sources 列表 + activeIndex 当前激活；扁平字段始终为当前来源）
                custom: {
                    name: 'Custom', // 当前来源显示名（可重命名）
                    api_url: '',
                    api_key: '',
                    model: '',
                    embed_model: '', // 默认嵌入模型（自定义端点支持嵌入时填写）
                    headers: {} as Record<string, string>,
                    request_body: {} as any, // 自定义请求体
                    apiKeyRef: '', // 凭据引用（路线图 2.3）
                    available_models: [] as string[], // 从 api_url 推导 /models 拉取
                    sources: [{ // 所有自定义来源
                        id: 1,
                        name: 'Custom',
                        api_url: '',
                        api_key: '',
                        apiKeyRef: '',
                        model: '',
                        embed_model: '',
                        available_models: [] as string[],
                    }],
                    activeIndex: 0, // 当前激活的来源索引
                },
                
                // 通用配置
                online: false,
                temperature: 0.7,
                // 每次请求的输出上限（聊天创建时会快照到 chat.config.maxTokens）。
                // 32k：兼顾智能体写文件 / 长文生成不频繁截断，同时被请求侧按模型上限夹取，
                // 不会因为 gpt-4o / claude-3-haiku 这类小上限模型而 400（见 shared/outputTokens.ts）
                max_tokens: DEFAULT_MAX_TOKENS,
                // 上下文窗口上限（历史全局值；已被来源级 contextWindowByProvider 取代，
                // 旧存档里可能非 0，由 migrateLegacyContextWindow 一次性下沉到来源级后清零）
                contextWindow: 0,
                // 上下文窗口上限——来源级手填覆盖（key = llmType；自定义来源为 'custom:<激活索引>'）
                // 0/缺省 = 自动：后端真实值 > 模型名关键字 > 来源默认值 > 未知兜底（见 src/lib/contextUsage.ts）
                contextWindowByProvider: {} as Record<string, number>,
                // 自动读取到的模型真实上下文窗口（tokens），0=未读取/不可得；仅作展示参考，
                // 圆环分母改由 src/lib/contextUsage.ts 的按「来源+模型」缓存提供
                contextWindowReal: 0,
                // 上次实际读到的已加载窗口（键 = '来源/模型'，如 'ollama/qwen3.8:latest'）。
                // Ollama 手动设置的上下文长度只体现在已加载实例的 /api/ps 上，模型卸载后读不到，
                // 因此持久化记住，供下次启动（尚未加载时）继续用作圆环分母。
                contextWindowProbed: {} as Record<string, number>,
                top_p: 1,
                frequency_penalty: 0,
                presence_penalty: 0,
                stream: true,
                // 推理强度：'none' 关闭思考 / low / medium / high / max（统一档位，按后端能力映射下发）
                // - DeepSeek（chat + responses）：none/low/high/max；Ollama：low/medium/high；LM Studio：reasoning_effort
                // - 其它 OpenAI 兼容后端：chat_template_kwargs.enable_thinking
                think: 'none' as 'none' | 'low' | 'medium' | 'high' | 'max',
                // 嵌入兜底：当前来源不提供嵌入接口（DeepSeek / Anthropic 等）时，向量化改用该来源
                // llmType='' 表示不兜底；model 留空 = 用该来源自己的「默认嵌入模型」
                embeddingFallback: {
                    llmType: 'ollama' as string,
                    customSourceId: null as number | null, // llmType==='custom' 时指定用哪个自定义来源（null=当前激活来源）
                    model: '',
                },
                // 远端自托管后端（内网/公网 LM Studio / Ollama / custom）单后端在途流式请求上限（1~50，默认 2）
                remoteMaxInflight: 2,
            },
            
            // TTS配置 - 添加Qwen3-TTS类型
            tts: {
                type: '本地' as '本地' | 'indexTTS2' | 'Qwen3-TTS' | 'Kokoro' | 'Piper',
                url: 'http://localhost:9880/',
                voice: '四川方言', // 默认使用四川方言
                language: 'zh',
                audio: null as HTMLAudioElement | null,
                rate: 1.0,
                pitch: 1.0,
                emo: '正常',
                weight: 0.5,
                // 助手回复生成完自动朗读（所有引擎通用；见 home.vue 的 completeAssistantReply）
                autoSpeak: false,
                // Qwen3-TTS 配置（本地 Qwen3-TTS-AllinOne：Gradio 7862 + FastAPI 9880；或 GPUStack 的 OpenAI 兼容接口）
                qwen3: {
                    // 接入方式：local=本地/自建 Qwen3-TTS-AllinOne；gpustack=局域网 GPUStack
                    deploy: 'local' as 'local' | 'gpustack',
                    available_voices: [] as string[], // 音色列表（来自 /update_voices）
                    connected: false, // 连接状态
                    speed: 1.0, // 语速（0.1 ~ 2.5）
                    pitch: 1.0, // 音调（Qwen3 服务端不支持，保留字段兼容旧存档）
                    // 接口协议：auto=按地址自动识别（Gradio → /do_job；直连接口 → 一次 POST）
                    protocol: 'auto' as 'auto' | 'gradio' | 'api',
                    // 实际生效的接口（探测结果，仅展示用）：'' | 'gradio' | 'api' | 'gpustack'
                    transport: '' as '' | 'gradio' | 'api' | 'gpustack',
                    // 语言类型（服务端词表：Auto / Chinese / English …；旧存档的 zh 会自动映射）
                    lang: 'Auto',
                    // 模型类型：0.6B 小参数 / 1.7B 大参数（Gradio /do_job）
                    modelType: '0.6B' as '0.6B' | '1.7B',
                    // 分段大小（越大上下文一致性越好，但可能爆显存；100 ~ 900）
                    chunkSize: 200,
                    // 并行批次（显存小就改成 1，彻底串行）
                    batch: 8,
                    // GPUStack（局域网）配置：OpenAI 兼容 /v1-openai/audio/speech
                    gpustack: {
                        url: '', // GPUStack 服务地址，如 http://192.168.1.10:8080
                        apiKey: '', // API Key（没开鉴权就留空）
                        model: '', // GPUStack 里部署的 TTS 模型名，如 qwen3-tts
                        voice: '', // 音色（留空 = 用服务端默认音色）
                        lang: 'Auto', // 语言（Auto = 让服务端自动识别；其它值按服务端词表发送）
                        responseFormat: 'wav' as 'wav' | 'mp3' | 'opus' | 'aac' | 'flac' | 'pcm',
                        speed: 1.0, // 语速（0.25 ~ 4）
                        availableModels: [] as string[], // 服务端模型列表（/v1-openai/models）
                        availableVoices: [] as string[], // 服务端音色列表（/v1-openai/audio/voices，可能没有）
                        loadingModels: false,
                        loadingVoices: false,
                        modelsError: '',
                        voicesError: '',
                        connected: false, // GPUStack 连接状态（测试连接后回填）
                    },
                    voicesLoading: false, // 音色列表拉取中
                    voicesError: '', // 最近一次拉取音色列表的错误
                    // Qwen3-TTS-AllinOne 的安装目录（含 py312 与 app.py）；软件据此拉起服务，不写死在代码里
                    installDir: '',
                    // 随软件启动时自动拉起上面这个服务
                    autoStart: false,
                    // 服务是否由本应用启动并在运行（运行时状态，不持久化也无妨）
                    serviceRunning: false,
                    // 最近一次启动失败的原因（设置页展示）
                    serviceError: '',
                },
                // 本地 ONNX TTS（Kokoro / Piper）配置
                onnx: {
                    modelDir: '', // 模型目录（解压后的文件夹路径）
                    lang: 'en', // Kokoro 语言：en(中英混合，推荐)/zh(仅中文)
                    sid: 0, // 说话人 ID
                    speed: 1.0, // 语速
                    modelLoaded: false, // 模型是否已加载
                    loading: false, // 是否加载中
                    error: '', // 最近一次错误
                    sampleRate: 0, // 模型采样率
                    numSpeakers: 0, // 说话人数
                },
            },

            // 生图（Qwen-Image-Edit-2511 本地 Gradio 应用：默认 http://127.0.0.1:7861）
            // 只存"怎么调"的参数；模型 / 任务队列都在服务端，这里不碰
            image: {
                url: 'http://127.0.0.1:7861',
                modelType: 'Qwen(本地免费)', // 另一档：Banana2(收费)（云端，需 token）
                width: 1024,
                height: 1024,
                steps: 4,
                negative: '',
                lora1: 'None',
                lora2: 'None',
                /** 留空 = 用服务端 work/token.json 里保存的 token */
                token: '',
                connected: false,
                version: '', // 服务端 Gradio 版本（测试连接后回填）
                lastPrompt: '', // 上次用的提示词（重开设置页不用重打）
                // Qwen-Image-Edit-2511 的安装目录（含 py312 与 app.py）；软件据此拉起服务
                installDir: '',
                // 随软件启动时自动拉起上面这个服务
                autoStart: false,
                // 服务是否由本应用启动并在运行（运行时状态）
                serviceRunning: false,
                // 最近一次启动失败的原因（设置页展示）
                serviceError: '',
            },
            
            // ASR（语音识别）配置
            asr: {
                type: 'onnx-whisper' as 'whisper-api' | 'whisper-local' | 'onnx-whisper' | 'qwen3-asr' | 'funasr-online',
                language: 'zh-CN',
                // 录音设备（麦克风）设备 id；空 = 系统默认。多麦克风时用于避免选错设备
                inputDeviceId: '',
                // 语音输入悬浮框宽度（px；160~600）
                floatWidth: 270,
                continuous: false,
                autoSend: false,
                // 标点校验模式（全局，对所有识别引擎生效）：none=无 / local=本地ct-punc / llm=大模型
                punctMode: 'none' as 'none' | 'local' | 'llm',
                puncDir: '', // 本地标点模型目录（ct-punc onnx 目录；punctMode=local 时使用）
                shortcut: DEFAULT_ASR_SHORTCUT,
                // 系统级听写：应用在后台时把识别结果直接粘贴进当前前台应用（Windows/Linux）。
                // 关闭后，快捷键只在应用窗口内生效，不再尝试跨应用输入。
                // 只在 Windows / Linux 默认开启；macOS 没有对应注入实现，默认关闭。
                // 这里不用 hasCapability()：state() 可能在 IPC 桥领取前执行，避免把平台后端提前缓存错。
                systemWide: typeof navigator === 'undefined'
                    || (!/mac/i.test(navigator.platform || '') && !/android/i.test(navigator.userAgent || '')),
                // 系统级听写的触发方式：默认长按大写键说话（短按仍切换大小写）
                systemInputMode: 'hold' as 'toggle' | 'hold',
                // 系统级听写粘贴完成后恢复剪贴板原内容（关闭则把识别文字留在剪贴板）
                restoreClipboard: true,
                // 常驻悬浮麦克风按钮（右下角小圆钮，点一下就开始语音输入；可关掉，见语音输入设置）
                floatButton: true,
                // 悬浮麦克风位置（距右下角的像素偏移；拖动后记住）
                floatPos: { right: 14, bottom: 84 } as { right?: number; bottom?: number },
                // Whisper API 配置（OpenAI 兼容）
                whisper: {
                    url: 'https://api.openai.com/v1/audio/transcriptions',
                    api_key: '',
                    model: 'whisper-1',
                },
                // Qwen3-ASR 配置（Gradio 网页服务 /run 或 OpenAI 兼容端点：本地 vLLM / Docker / 云端）
                qwen3: {
                    url: 'http://127.0.0.1:7867',
                    // 接口协议：auto=按地址自动判断（.../audio/transcriptions → OpenAI 兼容，否则 Gradio）
                    protocol: 'auto' as 'auto' | 'gradio' | 'openai',
                    api_key: '',
                    model: 'Qwen/Qwen3-ASR-1.7B',
                    // Gradio（Qwen3-ASR 网页服务，API 名 /run）参数
                    langDisp: '自动识别', // 语种选择
                    returnTs: true, // 开启单词级时间戳
                    splitPunc: true, // 跟随结果文本标点断句
                    diarize: false, // 开启说话人角色识别
                    maxChars: 40, // 单行最大字符数
                    // 识别方式：whole=整段（松手后一次识别）/ segment=流式（VAD 分段准实时，边说边出）
                    mode: 'segment' as 'whole' | 'segment',
                    silenceMs: 800, // 停顿多久切段（毫秒）
                    overlapMs: 300, // 切点重叠，避免切在字中间丢音（毫秒）
                    maxSegmentMs: 15000, // 单段最长（毫秒，上限 180000 = 3 分钟）
                },
                // ONNX Whisper 本地配置
                onnx: {
                    modelPath: '', // ONNX 模型文件路径
                    modelLoaded: false,
                    loading: false,
                    loadProgress: 0,
                    provider: 'wasm', // wasm / webgl
                    useLocalWasm: false, // true=本地WASM文件, false=CDN
                    availableModels: [] as Array<{
                        name: string;
                        path: string;
                        size: string;
                    }>,
                },
                // FunASR 流式 Paraformer（官方 online）本地配置
                funasr: {
                    dir: '', // 模型目录（含 model_quant.onnx/decoder_quant.onnx/config.yaml/am.mvn/tokens.json）
                    refineModel: '', // 可选：离线单文件 onnx（如 sensevoice-small），松开时对整句“两遍精修”；空=不精修
                    vad: true, // 能量 VAD 自动断句（说话停顿自动出句并继续听）
                    punctMin: 60, // 批处理标点阈值（字，punctMode=llm 时）：原文先实时出，攒够此字数再大模型一次性补标点整体替换；0=关闭批处理(逐句)
                },
                // 可用的语音识别引擎列表
                availableEngines: [] as string[],
            },
            // 对话模式管理（设置 → 通用 → 基础）：默认启用前四个，集群默认关闭
            chatModes: {
                enabled: ['normal', 'retrieval', 'workflow', 'agent'] as string[],
                // 新对话默认模式（agent2 = 通用智能体；UI 下拉显示为「智能体」）
                default: 'agent2' as string,
            },
        },

        // 各模型来源的连接状态（模型设置页左侧列表；持久化，切换模块不丢失）
        llmSourceStatus: {} as Record<string, 'online' | 'offline' | 'untested'>,
        // 被禁用的模型来源（设置页左侧开关；内置=type key，自定义=`custom:<id>`；持久化）
        llmDisabledSources: [] as string[],
        // 各自定义来源的连接状态（按 source id；设置页左侧列表展示；持久化）
        llmCustomSourceStatus: {} as Record<number, 'online' | 'offline' | 'untested'>,
        
        // TTS管理器实例
        ttsManager: null as TTSManager | null,
        
        // 多模态支持：存储图片数据
        imageAttachments: [] as Array<{
            id: string;
            data: string | Uint8Array | ArrayBuffer;
            type: string;
            name?: string;
        }>,

        // 地图配置
        mapConfig: {
            tileProvider: 'offline', // 默认使用离线地图
            tileProviders: {
                // 离线地图（默认）：散文件瓦片已移除，离线底图由内置 MBTiles 包提供（见 map-tiles / view_map）
                offline: {
                    name: '离线地图',
                    url: '',
                    attribution: '',
                    minZoom: 4,
                    maxZoom: 10,
                    maxNativeZoom: 7,
                },
                gaode: {
                    name: '高德地图',
                    url: 'https://webrd01.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}',
                    attribution: '&copy; 高德地图',
                    minZoom: 2,
                    maxZoom: 18,
                },
                gaode_satellite: {
                    name: '高德卫星',
                    url: 'https://webst01.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}',
                    attribution: '&copy; 高德地图',
                    minZoom: 2,
                    maxZoom: 18,
                },
                arcgis: {
                    name: 'ArcGIS',
                    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
                    attribution: '&copy; Esri',
                    minZoom: 2,
                    maxZoom: 18,
                },
                openstreetmap_cn: {
                    name: 'OSM 中文标注',
                    url: 'https://{s}.tile.openstreetmap.de/{z}/{x}/{y}.png',
                    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
                    minZoom: 2,
                    maxZoom: 19,
                },
            } as Record<string, { name: string; url: string; attribution: string; minZoom: number; maxZoom: number; maxNativeZoom?: number }>,
        },

        /** Agent 模板（完整配置，可在 agent-card-header 选择应用） */
        agentPresets: [] as Array<{
            id: string
            name: string
            /** 是否为出厂内置预设（代码智能体 / 办公智能体）：不可删除，注入幂等 */
            builtin?: boolean
            /** 预设标签（用于预设面板 / 集群配置面板按名称和标签搜索） */
            tags: string[]
            /**
             * 模型来源：'' = **跟随默认**（读全局「设置 → 模型」的当前来源，换来源 / 换环境后无需重配）。
             * 判定统一走 shared/llmSources 的 presetFollowsDefaultLlm / resolvePresetLlmType，勿各自写 `||` 回退。
             */
            llmType: string
            /** 模型名：**跟随默认**时为空（由来源配置里的模型兜底） */
            model: string
            systemPrompt: string
            temperature: number
            selectedSkills: string[]
            kbTopK?: number
            loopPromptMode?: 'auto' | 'sections'
            loopSections?: Array<{ id: string; title: string; text: string }>
            /** 预设自带的循环轮数（单 turn 最大 step 数；唯一例外，未配置时回退 store.generalAgentMaxSteps） */
            maxSteps?: number
            capabilities: {
                readFiles: boolean
                executeCode: boolean
                webSearch: boolean
                accessKnowledgeBase: boolean
                browseWebsites: boolean
                writeFiles: boolean
                listDirs: boolean
                runShell: boolean
                runSubagent: boolean
                skills: boolean
                  askUser: boolean
                  updatePlan: boolean
                  updateTodo: boolean
                  mcpAccess: boolean
                  mcpServerIds?: string[]
                  mcpEquipmentIds?: string[]
                knowledgeBaseFiles: string[]
            }
        }>,
        /**
         * 通用智能体（未绑定预设时的默认入口）单个回合最大步数 / 循环轮数。
         * **循环轮数的唯一数据源**：除智能体预设自带的 preset.maxSteps 外，所有执行入口都读这里
         * （0 = 无上限且为默认；正数范围 1-1000；见 src/shared/agent-loop-rounds.ts）。
         */
        generalAgentMaxSteps: DEFAULT_AGENT_MAX_STEPS,
    };
    // 捕获 AI 配置出厂默认快照（state() 首次执行时尚未被 loadConfig 合并）
    if (!_aiConfigCaptured) {
        DEFAULT_AIconfig = JSON.parse(JSON.stringify(s.AIconfig))
        _aiConfigCaptured = true
    }
    return s
},
    
    // 计算属性
    getters: {
        // 获取当前模型的配置
        currentLLMConfig: (state) => {
            switch(state.AIconfig.llm.type) {
                case 'ollama':
                    return state.AIconfig.llm.ollama;
                case 'lmstudio':
                    return state.AIconfig.llm.lmstudio;
                case 'openai':
                    return state.AIconfig.llm.openai;
                case 'deepseek':
                case 'deepseek-responses':
                    // 单来源：按当前接口样式返回配置（带 api_style，请求层据此选 Chat / Responses）
                    // 注：'deepseek-responses' 仅为历史内存值兜底，配置已在 loadConfig 迁移为单来源
                    return deepSeekConfig(state.AIconfig.llm);
                case 'gpustack':
                    return state.AIconfig.llm.gpustack;
                case 'glm':
                    return state.AIconfig.llm.glm;
                case 'kimi':
                    return state.AIconfig.llm.kimi;
                case 'mimo':
                    return state.AIconfig.llm.mimo;
                case 'anthropic':
                    return state.AIconfig.llm.anthropic;
                case 'google':
                    return state.AIconfig.llm.google;
                case 'azure':
                    return state.AIconfig.llm.azure;
                case 'custom':
                    return (() => {
                        // 自定义来源：返回激活来源 sources[activeIndex] 与扁平字段合并的配置（来源数组为权威）
                        const c = state.AIconfig.llm.custom
                        const srcs = Array.isArray(c.sources) ? c.sources : []
                        const idx = (typeof c.activeIndex === 'number' && c.activeIndex >= 0 && c.activeIndex < srcs.length) ? c.activeIndex : 0
                        const src = srcs[idx]
                        if (!src) return c
                        return {
                            ...c,
                            ...src,
                            available_models: Array.isArray(src.available_models) && src.available_models.length
                                ? src.available_models
                                : (Array.isArray(c.available_models) ? c.available_models : []),
                        }
                    })()
                default:
                    return state.AIconfig.llm.ollama;
            }
        },
        
        // 检查是否有API密钥（内联 api_key 或凭据引用 apiKeyRef 任一即可）
        hasAPIKey: (state) => {
            const config = state.AIconfig.llm;
            const hasKey = (c: any) => !!(c?.api_key || c?.apiKeyRef);
            switch(config.type) {
                case 'ollama':
                    return true;
                case 'lmstudio':
                    return true;
                case 'openai':
                    return hasKey(config.openai);
                case 'deepseek':
                case 'deepseek-responses':
                    return hasKey(deepSeekConfig(config));
                case 'gpustack':
                    // GPUStack 为自托管服务：本地部署允许无密钥（与 ollama / lmstudio 一致）
                    return true;
                case 'glm':
                    return hasKey(config.glm);
                case 'kimi':
                    return hasKey(config.kimi);
                case 'mimo':
                    return hasKey(config.mimo);
                case 'anthropic':
                    return hasKey(config.anthropic);
                case 'google':
                    return hasKey(config.google);
                case 'azure':
                    return hasKey(config.azure);
                case 'custom':
                    return hasKey(config.custom);
                default:
                    return true;
            }
        },
        
        // 启用的模型来源类型列表（过滤掉被禁用的内置来源；custom 是否保留由 UI 层用 hasEnabledCustomSource 判断）
        enabledLlmTypes: (state) => {
            // 归一：历史存档里的 'deepseek-responses' 会合并进 'deepseek'（不再出现第二个 DeepSeek 来源）
            const all: string[] = normalizeLlmTypeList(
                state.AIconfig?.llm?.types || ['ollama', 'lmstudio', 'openai', 'deepseek', 'glm', 'kimi', 'mimo', 'gpustack', 'anthropic', 'google', 'azure', 'custom']
            )
            const disabled = normalizeLlmTypeList(state.llmDisabledSources)
            return all.filter((t: string) => !disabled.includes(t))
        },
        
        // 获取当前模型的API端点
        currentAPIEndpoint: (state) => {
            const config = state.AIconfig.llm;
            switch(config.type) {
                case 'ollama':
                    return `${config.ollama.model_url}/api/chat`;
                case 'lmstudio':
                    return `${config.lmstudio.base_url}/v1/chat/completions`;
                case 'openai':
                    return `${config.openai.base_url}/v1/chat/completions`;
                case 'deepseek':
                case 'deepseek-responses': {
                    const ds = deepSeekConfig(config);
                    return ds.api_style === 'responses'
                        ? `${ds.base_url}/responses`
                        : `${ds.base_url}/v1/chat/completions`;
                }
                case 'gpustack':
                    // GPUStack：裸地址自动补 /v1-openai/chat/completions（与自定义来源同一推导规则）
                    return AIUtils.buildCustomChatEndpoint(config.gpustack.base_url);
                // GLM / Kimi / MiMo：OpenAI 兼容端点（地址已带版本段，统一补 /chat/completions）
                case 'glm':
                case 'kimi':
                case 'mimo': {
                    const base = String((config as any)[config.type]?.base_url || '').replace(/\/+$/, '')
                    return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
                }
                case 'anthropic':
                    return 'https://api.anthropic.com/v1/messages';
                case 'google':
                    return `https://generativelanguage.googleapis.com/v1beta/models/${config.google.model}:generateContent`;
                case 'azure':
                    return `${config.azure.endpoint}/openai/deployments/${config.azure.deployment}/chat/completions?api-version=${config.azure.api_version}`;
                case 'custom':
                    return config.custom.api_url;
                default:
                    return '';
            }
        },
        
        // 检查TTS是否连接
        isTTSConnected: (state) => {
            const ttsConfig = state.AIconfig.tts;
            if (ttsConfig.type === 'Qwen3-TTS') {
                return ttsConfig.qwen3.connected;
            }
            if (ttsConfig.type === 'Kokoro' || ttsConfig.type === 'Piper') {
                return ttsConfig.onnx?.modelLoaded === true;
            }
            return true; // 本地和indexTTS2默认认为已连接
        },
        
        // 获取TTS类型列表
        ttsTypes: () => {
            return ['本地', 'indexTTS2', 'Qwen3-TTS', 'Kokoro', 'Piper'];
        },
        
        // 获取Qwen3-TTS可用声音列表
        qwen3TTSVoices: (state) => {
            if (state.AIconfig.tts.type === 'Qwen3-TTS') {
                const q = state.AIconfig.tts.qwen3
                // GPUStack 的音色与本地服务各自独立
                if (q?.deploy === 'gpustack') return q.gpustack?.availableVoices || []
                return q.available_voices;
            }
            return [];
        },
        
        // 获取图片附件
        imageAttachmentsCount: (state) => {
            return state.imageAttachments.length;
        },
        
        // 主窗口右侧可选的视图（单选，见 GLOBAL_VIEW_KEYS 的注释）：统一管理，新增视图只需在此添加
        // 「甘特」已合并进「日历」视图（日历状态栏可切换 月视图 / 周视图 / 甘特图）
        // 「看板」= 按属性分组（默认 状态）的卡片看板：快速新建 / 拖拽改值 / 归档 / 状态筛选，取代了原看板实现
        viewList: () => [...GLOBAL_VIEW_KEYS],

        /**
         * 是否「单窗口交互」：用户选择单窗口，或当前环境根本没有窗口壳（安卓 / 局域网网页）。
         * 打开文件 / 设置 / 插件面板的落点统一看这个值（见 openFileWindow / openSettings / openPluginPanel）。
         */
        singleWindowMode: (state) => state.UI.windowMode === 'single' || !hasCapability('window.chrome'),

        // 知识管理各视图的数据源目录（跟随文件视图当前目录，越出工作区则回退到工作区根）
        dataDir: (state) => dataDirOf(state),
        // 当前文件夹名称：知识管理各视图状态栏展示「当前文件夹」用（完整路径见 dataDir）
        folderName: (state) => folderLabelOf(dataDirOf(state)),
        // 顶部工具栏：当前目录的面包屑（可点击跳转；与文件视图同一份实现，显示真实路径而非回退后的数据源）
        knowCrumbs: (state) => crumbsOf(state.path || state.root),
        /** 当前是否正在浏览远程工作区目录（右侧文件视图会切到远程列表） */
        knowRemoteActive: (state) => !!state.knowRemoteDir,
        /** 远程目录的面包屑：第一段是远程工作区名，后续按 rel 逐级展开 */
        knowRemoteCrumbs: (state) => {
            const dir = state.knowRemoteDir
            if (!dir) return [] as Array<{ label: string; rel: string }>
            const root = state.remoteRoots.find((r: any) => r.id === dir.rootId)
            const crumbs: Array<{ label: string; rel: string }> = [
                { label: root?.name || root?.rootName || (state.locales === 'zh' ? '远程工作区' : 'Remote'), rel: '' },
            ]
            let acc = ''
            for (const part of String(dir.rel || '').split('/').filter(Boolean)) {
                acc = acc ? `${acc}/${part}` : part
                crumbs.push({ label: part, rel: acc })
            }
            return crumbs
        },
        knowCanBack: (state) => state.knowRemoteDir
            ? state.knowRemoteNavIndex > 0
            : state.knowNavIndex > 0,
        knowCanForward: (state) => state.knowRemoteDir
            ? state.knowRemoteNavIndex < state.knowRemoteNavStack.length - 1
            : state.knowNavIndex < state.knowNavStack.length - 1,
        knowCanUp: (state) => {
            if (state.knowRemoteDir) return !!state.knowRemoteDir.rel
            const p = state.path || state.root
            const parent = parentPathOf(p)
            return !!parent && parent !== p
        },
    },
    
    // 方法
    actions: {
        init() {
            // 初始化TTS管理器
            this.ttsManager = createTTSManager(
                this.AIconfig.tts,
                (state:any) => {
                    // 状态变化回调，可以在这里处理TTS状态变化
                }
            );
        },
        
        /**
         * 注册「离开当前界面前的守卫」：浏览器式未保存提示（主页右侧栏文件标签 / 知识管理文件标签）。
         * App.vue 切换主面板前会 await runLeaveGuards()，返回 false 就不切走。
         * @returns 注销函数（组件卸载时调用）
         */
        registerLeaveGuard(fn: () => boolean | Promise<boolean>) {
            if (typeof fn !== 'function') return () => {}
            leaveGuards.push(fn)
            return () => {
                const i = leaveGuards.indexOf(fn)
                if (i >= 0) leaveGuards.splice(i, 1)
            }
        },

        /** 依次询问所有守卫；任一返回 false（用户取消）就返回 false */
        async runLeaveGuards(): Promise<boolean> {
            for (const fn of [...leaveGuards]) {
                try {
                    if ((await fn()) === false) return false
                } catch (e) {
                    // 守卫自身异常不应把人卡死在当前界面：记录后继续
                    console.warn('[leave-guard] 守卫执行失败:', e)
                }
            }
            return true
        },

        // 重新缩放
        async resize() {
            await nextTick()
            if (document.createEvent) {
                var event = document.createEvent("HTMLEvents");
                event.initEvent("resize", true, true);
                window.dispatchEvent(event);
            }
        },
        
        // 初始化配置（关闭后自动重启）
        initConfig() {
            localStorage.clear()
            void getPlatform().window.restartApp()
        },
        
        // 恢复默认 AI 配置（仅 AIconfig 相关，不影响聊天记录/工作区等其它设置）
        resetAIconfig() {
            localStorage.removeItem('AIconfig')
            localStorage.removeItem('customLlmSources')
            localStorage.removeItem('llmSourceStatus')
            localStorage.removeItem('llmDisabledSources')
            localStorage.removeItem('llmCustomSourceStatus')
            // 用出厂默认快照重建（深拷贝，避免与快照共享引用后被响应式代理污染）
            this.AIconfig = JSON.parse(JSON.stringify(DEFAULT_AIconfig))
            this.saveConfig()
        },
        
        // 清空全部聊天记录（主进程 chats.json / 浏览器端 localStorage），并通知已挂载的主页聊天模块重置内存
        clearAllChats() {
            localStorage.removeItem('ai-chats-index')
            void clearChatArchive()
            if (typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('ai-chats-cleared'))
                // 独立设置窗口场景：通知其它窗口（主窗口）也重置内存，
                // 否则主窗口下一次 saveChats 会把已清空的记录写回去
                try { aikmIpc?.send?.('chats-changed') } catch { /* 忽略 */ }
            }
        },
        
        /**
         * 打开文件窗口（全应用唯一入口）。
         * - 桌面版：以真正的独立窗口打开（FileWindow 读 URL hash 里的参数）。
         * - 单窗口环境（安卓 / 网页端，无窗口壳）：退回**应用内浮层**，由 App.vue 渲染
         *   FileWindow（参数经 props 传入）——与「设置」在同样环境下的浮层回退一致，
         *   否则这些平台上的「打开文件」会静默无反应。
         */
        openFileWindow(payload: OpenFileWindowPayload) {
            if (hasCapability('window.chrome') && !this.singleWindowMode) {
                // 失败必须让用户看见：以前这里静默吞掉（点「打开」没反应又查不出原因）
                getPlatform().window.openFileWindow(payload).catch((e: any) => {
                    const zh = this.locales !== 'en'
                    ElMessage.error(zh
                        ? `打开文件窗口失败：${e?.message || e}`
                        : `Failed to open the file window: ${e?.message || e}`)
                })
                return
            }
            // 单窗口模式 + 当前就在主页：放进右侧栏的文件标签（主页本来就有这个能力）。
            // .task 的脚手架视图需要整屏，仍走下面的全屏浮层。
            // 与知识管理的处理一致：避免全屏文件浮层和主页文件标签同时挂载、争用 store.index。
            if (this.singleWindowMode && this.mainPanel === '主页' && !isTaskFile(payload.path) && !payload.remoteRootId) {
                this.homeOpenFileRequest = { payload: { ...payload }, nonce: ++homeFileRequestNonce }
                return
            }
            this.fileWindowOverlay = { ...payload }
        },

        /** 关闭应用内文件窗口浮层（桌面版独立窗口由窗口自己关闭） */
        closeFileWindowOverlay() {
            this.fileWindowOverlay = null
        },

        /**
         * 打开一个插件主面板（`panel.main` 槽位条目）：
         * - 桌面版：开一个真正的独立子窗口（每个插件面板一个，重复打开只聚焦），窗口里是
         *   「插件自己的图标栏 + 插件面板」，与主窗口的插件面板走同一份注册表；
         * - 浏览器 / 安卓（无窗口壳）：退回主窗口内的浮层（pluginPanelOverlay），
         *   保证「点插件一定看得到东西」而不是静默无反应。
         *
         * 调用方：导航栏收纳后的启动器网格（App.vue）与插件窗口自己的图标栏。
         */
        async openPluginPanel(payload: OpenPluginPanelPayload) {
            if (!payload?.key) return
            if (hasCapability('window.chrome') && !this.singleWindowMode) {
                try {
                    const opened = await getPlatform().window.openPluginPanelWindow(payload)
                    if (opened) return
                } catch (e: any) {
                    // 通道不存在（主进程未重启）等：降级浮层，并留下可排查的日志
                    console.warn('[openPluginPanel] 打开插件子窗口失败，回退窗口内浮层:', e)
                }
            }
            this.pluginPanelOverlay = { ...payload }
        },

        /** 关闭应用内插件面板浮层（桌面版独立窗口由窗口自己关闭） */
        closePluginPanelOverlay() {
            this.pluginPanelOverlay = null
        },

        /**
         * 打开「设置」。
         * - 桌面版：打开独立「设置」子窗口（无系统标题栏，顶栏可拖动）；窗口已存在则聚焦并切换分类。
         * - 浏览器/LAN 模式（无 ipcRenderer）：退回主窗口内浮层（settingsOpen）。
         * nav 为要定位的设置分类 id（如 agentpreset / mcp / tools）。
         */
        openSettings(nav = '') {
            if (nav) this.settingsNav = nav
            // 单窗口模式：设置作为页面内浮层（桌面也如此），不再另开窗口
            if (this.singleWindowMode) {
                this.settingsOpen = true
                return
            }
            if (typeof window !== 'undefined' && aikmIpc?.invoke) {
                try {
                    ;aikmIpc
                        .invoke('open-settings-window', nav ? { nav } : {})
                        .catch((err: any) => {
                            // 主进程未注册该通道（如开发时主进程未重启）时回退到窗口内浮层，并留下日志便于排查
                            console.warn('[openSettings] 打开设置独立窗口失败，回退窗口内浮层:', err)
                            this.settingsOpen = true
                        })
                } catch (e) {
                    this.settingsOpen = true
                }
            } else {
                this.settingsOpen = true
            }
        },

        /**
         * 把搜索源配置推给主进程（web_search 工具按该配置分发搜索源）。
         * 浏览器/LAN 模式无主进程（window.dsh 不可用）时静默跳过；
         * saveConfig 调用频繁，这里按序列化结果去重，仅在配置真变化时下发。
         *
         * **DeepSeek 官方搜索的凭据在这一步解析**：它明文只存主进程，
         * 所以先按 `apiKeyRef`（或内联 api_key）解析成明文，随配置一起下发。
         * 解析是异步的，因此关键字段（key/base_url/apiKeyRef）变化时才重新解析并推送。
         */
        applyWebSearchToMain() {
            const api = typeof window !== 'undefined' ? aikmDsh?.webSearch : null
            if (!api?.setConfig) return
            const ds = (this.webSearch as any)?.deepseek || {}
            const dsRef = String(ds.apiKeyRef || '')
            const dsInlineKey = String(ds.apiKey || '')
            // 关键字段签名：变了才需要重新解析凭据（避免每次 saveConfig 都走一次 IPC 解析）。
            // 「复用凭据」开关与对话凭据变化都要算进来：关掉复用必须让主进程丢掉之前解析出的 Key。
            const reuse = ds.reuseChatKey !== false
            const chatRef = String((this.AIconfig as any)?.llm?.deepseek?.apiKeyRef || '')
            const chatInline = String((this.AIconfig as any)?.llm?.deepseek?.api_key || '')
            const keySig = `${dsRef}|${dsInlineKey}|${reuse ? '1' : '0'}|${reuse ? `${chatRef}|${chatInline ? 'k' : ''}` : ''}`
            const needResolve = keySig !== lastDeepSeekKeySig
            if (needResolve) lastDeepSeekKeySig = keySig
            const payload: any = {
                ...this.webSearch,
                deepseek: JSON.parse(JSON.stringify((this.webSearch as any)?.deepseek || {})),
            }
            if (lastResolvedDeepSeekSearchKey && (reuse || dsInlineKey || dsRef)) {
                payload.deepseek.apiKey = lastResolvedDeepSeekSearchKey
            }
            if (needResolve) {
                this.buildWebSearchPayload()
                    .then((resolved) => {
                        lastResolvedDeepSeekSearchKey = String((resolved as any)?.deepseek?.apiKey || '')
                        // 清空去重标记：key 是异步解析出来的，同一份「非 key 字段」也要重新下发一次
                        lastAppliedWebSearchJson = ''
                        this.pushWebSearchConfig(api, resolved)
                    })
                    .catch(() => {
                        // 解析失败也照样下发一次（让主进程给出"未配置 Key"这类明确报错）；
                        // 沿用上次解析出的 Key，避免一次临时失败把主进程里可用的 Key 清空
                        lastDeepSeekKeySig = ''
                        this.pushWebSearchConfig(api, payload)
                    })
                return
            }
            this.pushWebSearchConfig(api, payload)
        },

        /**
         * 生成**带明文 Key** 的搜索配置（主进程下发 / 渲染层直接搜索共用）。
         *
         * 为什么必须有这一步：`apiKey` 明文只存在主进程凭据库，store 里可能只有 `apiKeyRef`；
         * 手机 / 网页端的渲染层执行者没有 IPC 凭据接缝，只有拿到解析后的 Key 才能直连 DeepSeek。
         */
        async buildWebSearchPayload(): Promise<WebSearchConfig> {
            const payload: any = JSON.parse(JSON.stringify(this.webSearch || {}))
            const ds: any = payload.deepseek || {}
            const key = await this.resolveDeepSeekSearchKey(String(ds.apiKeyRef || ''), String(ds.apiKey || ''))
            if (key) ds.apiKey = key
            payload.deepseek = ds
            return payload as WebSearchConfig
        },

        /**
         * 解析 DeepSeek 官方工具（搜索 / 抓取）的 Key。
         * 顺序：内联 Key → 凭据引用 → 对话里的 DeepSeek 凭据引用 → 对话里的内联 Key。
         * `allowChatReuse=false` 时只认前两项（用户关掉了「复用对话凭据」）。
         */
        async resolveDeepSeekKey(inlineKeys: string[], refs: string[], allowChatReuse = true): Promise<string> {
            for (const raw of inlineKeys) {
                const key = String(raw || '').trim()
                if (key) return key
            }
            const resolve = aikmDsh?.credentials?.resolve
            const names = [...refs]
            if (allowChatReuse) names.push(String((this.AIconfig as any)?.llm?.deepseek?.apiKeyRef || ''))
            for (const name of names.map((n) => String(n || '').trim()).filter(Boolean)) {
                try {
                    if (resolve) {
                        const r = await resolve(name)
                        if (r?.value) return String(r.value)
                    }
                } catch { /* 单个引用解析失败继续试下一个 */ }
            }
            if (!allowChatReuse) return ''
            return String((this.AIconfig as any)?.llm?.deepseek?.api_key || '')
        },

        /** 搜索用的 Key：自己的 Key / 凭据引用 → 对话的 DeepSeek 凭据（受 reuseChatKey 控制） */
        async resolveDeepSeekSearchKey(searchRef: string, inlineKey: string): Promise<string> {
            const reuse = (this.webSearch as any)?.deepseek?.reuseChatKey !== false
            return this.resolveDeepSeekKey([inlineKey], [searchRef], reuse)
        },

        /**
         * 抓取用的 Key：自己的 Key / 凭据引用优先；
         * 开启「复用」时再依次复用「工具 → 搜索」里填的 DeepSeek Key / 凭据引用 / 对话凭据。
         */
        async resolveDeepSeekFetchKey(fetchRef: string, inlineKey: string): Promise<string> {
            const inline = String(inlineKey || '').trim()
            if (inline) return inline
            // 自己的凭据引用优先（即使关掉「复用」也应生效）
            const ownRefKey = await this.resolveDeepSeekKey([], [fetchRef], false)
            if (ownRefKey) return ownRefKey
            const ds = (this.webSearch as any)?.deepseek || {}
            const reuse = this.webFetch?.deepseek?.reuseChatKey !== false
            if (!reuse) return ''
            return this.resolveDeepSeekKey(
                [String(ds.apiKey || '')],
                [String(ds.apiKeyRef || '')],
                true,
            )
        },

        /** 生成**带明文 Key** 的抓取配置（主进程下发 / 渲染层直接抓取共用） */
        async buildWebFetchPayload(): Promise<WebFetchConfig> {
            const payload: any = JSON.parse(JSON.stringify(this.webFetch || {}))
            const ds: any = payload.deepseek || {}
            const key = await this.resolveDeepSeekFetchKey(String(ds.apiKeyRef || ''), String(ds.apiKey || ''))
            if (key) ds.apiKey = key
            payload.deepseek = ds
            return payload as WebFetchConfig
        },

        /** 把抓取通道配置推给主进程（web_fetch 工具按该配置依次回退） */
        applyWebFetchToMain() {
            const api = typeof window !== 'undefined' ? aikmDsh?.webFetch : null
            if (!api?.setConfig) return
            const ds = (this.webFetch as any)?.deepseek || {}
            const dsRef = String(ds.apiKeyRef || '')
            const dsInlineKey = String(ds.apiKey || '')
            // 签名同时覆盖「复用」开关、搜索页的 DeepSeek 配置与对话凭据：
            // 任何一处变化都要重新解析（否则关掉复用后主进程仍拿着旧 Key）
            const reuse = ds.reuseChatKey !== false
            const dsSearch = (this.webSearch as any)?.deepseek || {}
            const chatRef = String((this.AIconfig as any)?.llm?.deepseek?.apiKeyRef || '')
            const chatInline = String((this.AIconfig as any)?.llm?.deepseek?.api_key || '')
            const keySig = [
                dsRef,
                dsInlineKey,
                reuse ? '1' : '0',
                reuse ? String(dsSearch.apiKey || '') : '',
                reuse ? String(dsSearch.apiKeyRef || '') : '',
                reuse ? chatRef : '',
                reuse && chatInline ? 'k' : '',
            ].join('|')
            const needResolve = keySig !== lastDeepSeekFetchKeySig
            if (needResolve) lastDeepSeekFetchKeySig = keySig
            const payload: any = {
                ...this.webFetch,
                deepseek: JSON.parse(JSON.stringify((this.webFetch as any)?.deepseek || {})),
            }
            if (lastResolvedDeepSeekFetchKey && (reuse || dsInlineKey || dsRef)) {
                payload.deepseek.apiKey = lastResolvedDeepSeekFetchKey
            }
            if (needResolve) {
                this.buildWebFetchPayload()
                    .then((resolved) => {
                        lastResolvedDeepSeekFetchKey = String((resolved as any)?.deepseek?.apiKey || '')
                        lastAppliedWebFetchJson = ''
                        this.pushWebFetchConfig(api, resolved)
                    })
                    .catch(() => {
                        lastDeepSeekFetchKeySig = ''
                        this.pushWebFetchConfig(api, payload)
                    })
                return
            }
            this.pushWebFetchConfig(api, payload)
        },

        /** 实际下发抓取配置（按序列化去重，失败时清空标记以便下次重试） */
        pushWebFetchConfig(api: any, payload: any) {
            try {
                const json = JSON.stringify(payload)
                if (json === lastAppliedWebFetchJson) return
                lastAppliedWebFetchJson = json
                Promise.resolve(api.setConfig(JSON.parse(json))).catch((e: any) => {
                    lastAppliedWebFetchJson = ''
                    console.warn('[webFetch] 下发抓取通道配置失败:', e)
                })
            } catch (e) {
                console.warn('[webFetch] 下发抓取通道配置异常:', e)
            }
        },

        /** 实际下发（按序列化去重，失败时清空标记以便下次重试） */
        pushWebSearchConfig(api: any, payload: any) {
            try {
                const json = JSON.stringify(payload)
                if (json === lastAppliedWebSearchJson) return
                lastAppliedWebSearchJson = json
                Promise.resolve(api.setConfig(JSON.parse(json))).catch((e: any) => {
                    lastAppliedWebSearchJson = ''
                    console.warn('[webSearch] 下发搜索源配置失败:', e)
                })
            } catch (e) {
                console.warn('[webSearch] 下发搜索源配置异常:', e)
            }
        },

        /** 更新搜索源配置（设置页保存触发：合并默认值 + 持久化 + 推送主进程） */
        updateWebSearchConfig(patch: Partial<WebSearchConfig>) {
            this.webSearch = normalizeWebSearchConfig({ ...this.webSearch, ...patch })
            this.saveConfig()
        },

        /**
         * 启用 / 停用某个搜索源（可同时启用多个）。
         * - 启用集合始终按 `order`（列表顺序）重排，即「列表位置 = 尝试顺序 / 优先级」
         * - 停用时至少保留一个源，最后一个不允许关闭（返回 false，由 UI 提示）
         */
        toggleWebSearchProvider(id: string) {
            const order: string[] = Array.isArray(this.webSearch?.order) ? [...this.webSearch.order] : []
            const enabled = new Set<string>(Array.isArray(this.webSearch?.providers) ? this.webSearch.providers : [])
            if (enabled.has(id)) {
                if (enabled.size <= 1) return false
                enabled.delete(id)
            } else {
                enabled.add(id)
            }
            const providers = (order.length ? order : [...enabled]).filter((x) => enabled.has(x))
            this.updateWebSearchConfig({ providers: providers as any })
            return true
        },

        /**
         * 拖动排序：把搜索源移动到列表的 toIndex（影响展示顺序，进而决定回退/聚合的尝试顺序）。
         * 已启用集合按新顺序重排，保证 `providers` 与 `order` 一致。
         */
        reorderWebSearchProvider(id: string, toIndex: number) {
            const order: string[] = Array.isArray(this.webSearch?.order) ? [...this.webSearch.order] : []
            const from = order.indexOf(id)
            if (from < 0) return
            const to = Math.max(0, Math.min(order.length - 1, toIndex))
            if (to === from) return
            order.splice(from, 1)
            order.splice(to, 0, id)
            const enabled = new Set<string>(Array.isArray(this.webSearch?.providers) ? this.webSearch.providers : [])
            this.updateWebSearchConfig({
                order: order as any,
                providers: order.filter((x) => enabled.has(x)) as any,
            })
        },

        /** 重置搜索源配置为出厂默认（Bing 单源 + 依次回退 + 8 条结果 + 清空全部 API Key） */
        resetWebSearchConfig() {
            this.webSearch = normalizeWebSearchConfig(null)
            this.saveConfig()
        },

        /**
         * 新增自定义（内网）搜索源：写入 `customs`，并把 `cs:<id>` 追加到列表末尾并默认启用。
         * 返回新源 id（设置页据此选中它进行配置）。
         */
        addWebSearchCustomSource(name?: string, kind?: 'searxng' | 'json') {
            const cs = newWebSearchCustomSource(name, kind)
            const pid = toCustomProviderId(cs.id)
            this.updateWebSearchConfig({
                customs: [...(this.webSearch?.customs || []), cs],
                order: [...(this.webSearch?.order || []), pid],
                providers: [...(this.webSearch?.providers || []), pid],
            })
            return cs.id
        },

        /** 更新自定义搜索源配置（名称 / 类型 / 地址 / 请求头 / 字段映射等；改完立即下发主进程） */
        updateWebSearchCustomSource(id: string, patch: Partial<WebSearchCustomSource>) {
            const customs = (this.webSearch?.customs || []).map((s) => (s.id === id ? { ...s, ...patch } : s))
            this.updateWebSearchConfig({ customs })
        },

        /** 删除自定义搜索源（同时从 order / providers 移除；清空后回退到默认 Bing，保证至少一个源） */
        removeWebSearchCustomSource(id: string) {
            const pid = toCustomProviderId(id)
            const customs = (this.webSearch?.customs || []).filter((s) => s.id !== id)
            const order = (this.webSearch?.order || []).filter((x) => x !== pid)
            const providers = (this.webSearch?.providers || []).filter((x) => x !== pid)
            this.updateWebSearchConfig({
                customs,
                order,
                providers: providers.length ? providers : ['bing'],
            })
        },

        // ==================== 网页抓取通道（设置页「工具 → 抓取」） ====================

        /** 更新抓取通道配置（合并默认值 + 持久化 + 推送主进程） */
        updateWebFetchConfig(patch: Partial<WebFetchConfig>) {
            this.webFetch = normalizeWebFetchConfig({ ...this.webFetch, ...patch })
            this.saveConfig()
        },

        /** 启用 / 停用某个抓取通道（至少保留一个，最后一个不允许关闭） */
        toggleWebFetchChannel(id: WebFetchChannelId) {
            const channels = { ...this.webFetch.channels }
            channels[id] = !channels[id]
            if (!channels.direct && !channels.deepseek && !channels.browser) return false
            this.updateWebFetchConfig({ channels })
            return true
        },

        /** 调整抓取通道顺序（决定失败后的回退顺序） */
        reorderWebFetchChannel(id: WebFetchChannelId, toIndex: number) {
            const order = [...this.webFetch.order]
            const from = order.indexOf(id)
            if (from < 0) return
            const to = Math.max(0, Math.min(order.length - 1, toIndex))
            if (to === from) return
            order.splice(from, 1)
            order.splice(to, 0, id)
            this.updateWebFetchConfig({ order })
        },

        /** 重置抓取通道配置为出厂默认（清空 DeepSeek Key，恢复 direct + browser） */
        resetWebFetchConfig() {
            this.webFetch = normalizeWebFetchConfig(null)
            this.saveConfig()
        },

        // 储存配置信息
        saveConfig() {
            // 读盘前内存里全是默认值：此时写盘会把工作区 / 模型 / 预设整份写成出厂值。
            // 正常路径下 App 在挂载前已 loadConfig；子组件早于父组件的 onMounted 触发的保存
            // 一律挡掉，等配置真正读进来后再写。
            if (!configLoaded) {
                console.warn('[saveConfig] 配置尚未加载，已跳过本次写入（避免用默认值覆盖存档）')
                return
            }
            // 诊断：llm.type 变更时打印调用栈，便于定位「重启后来源被改成 ollama」的写入点
            try {
                const savedRaw = localStorage.getItem('AIconfig')
                const prevType = savedRaw ? (JSON.parse(savedRaw)?.llm?.type) : 'none'
                const curType = this.AIconfig?.llm?.type
                // 临时路由期间的差异是预期行为（不落盘），不要刷诊断栈
                if (temporaryLlmRouteDepth === 0 && curType !== prevType) {
                    console.warn(`[AIconfig] llm.type 变更: ${prevType} → ${curType}\n` + new Error().stack)
                }
            } catch { /* 诊断日志，忽略解析错误 */ }
            // 工作区键（root / roots / path）：非主窗口不写（见 persistWorkspace），避免用旧值覆盖主窗口
            if (persistWorkspace && configLoaded) writeWorkspaceKeys(this)
            commitSharedConfig('skillsPath', JSON.stringify(this.skillsPath))
            // Agent 预设存储文件夹（与技能目录同策略）：持久化后重启仍以该文件夹里的 .agent 为准
            commitSharedConfig('agentPresetPath', JSON.stringify(this.agentPresetPath))
            commitSharedConfig('agentTools', JSON.stringify(this.agentTools))
            commitSharedConfig('disabledSkills', JSON.stringify(this.disabledSkills))
            commitSharedConfig('skillStoreSources', JSON.stringify(this.skillStoreSources))
            commitSharedConfig('pluginStoreSources', JSON.stringify(this.pluginStoreSources))
            // 独立窗口不持久化标签（见 persistTabs），避免污染主窗口标签栏
            if (persistTabs) {
                localStorage.setItem('data', JSON.stringify(this.data))
                localStorage.setItem('index', JSON.stringify(this.index))
            }
            commitSharedConfig('view', JSON.stringify(this.view))
            commitSharedConfig('treeSort', JSON.stringify(this.treeSort))
            // mainPanel 只在主窗口有意义：独立窗口写入会覆盖主窗口当前面板（见 persistMainPanel 注释）
            if (persistMainPanel) localStorage.setItem('mainPanel', JSON.stringify(this.mainPanel))
            commitSharedConfig('hiddenNavs', JSON.stringify(this.hiddenNavs))
            commitSharedConfig('hiddenExtras', JSON.stringify(this.hiddenExtras))
            commitSharedConfig('customTitle', JSON.stringify(this.customTitle))
            const wroteInterfaceConfigMode = commitSharedConfig('interfaceConfigMode', JSON.stringify(this.interfaceConfigMode))
            commitSharedConfig('locales', JSON.stringify(this.locales))
            // 安全策略（沙箱三态）：落盘后主窗口经 settings-config-changed → loadConfig 同步给 Agent 执行
            commitSharedConfig('pythonSandbox', JSON.stringify(this.pythonSandbox))
            // 自定义来源落盘投影：默认来源独立于「临时路由」，只导默认值（见 customDefaultSourceId 注释）。
            // 请求中途保存 / 关窗口保存都不会再把聊天或节点临时绑定的来源写成默认。
            const customPersisted = projectCustomDefault(this.AIconfig?.llm?.custom)
            const aiPayload = customPersisted === this.AIconfig?.llm?.custom
                ? this.AIconfig
                : { ...this.AIconfig, llm: { ...this.AIconfig.llm, custom: customPersisted } }
            // 临时模型路由期间（聊天/集群把 llm 临时改成会话绑定的来源）绝不落盘模型配置：
            // 那份值是运行时路由状态，不是用户设的默认来源。请求结束恢复后再由下一次保存写回。
            const inTemporaryLlmRoute = temporaryLlmRouteDepth > 0
            const wroteAiConfig = !inTemporaryLlmRoute && commitSharedConfig('AIconfig', JSON.stringify(aiPayload))
            // 自定义来源独立双写存档：与 AIconfig 保持一致；即使 AIconfig 合并异常也能从独立键恢复
            try {
                const cc = customPersisted
                const defSrc = Array.isArray(cc?.sources) ? cc.sources[customDefaultIndexOf(cc)] : undefined
                if (!inTemporaryLlmRoute) commitSharedConfig('customLlmSources', JSON.stringify({
                    sources: Array.isArray(cc?.sources) ? cc.sources : [],
                    activeIndex: typeof cc?.activeIndex === 'number' ? cc.activeIndex : 0,
                    // 默认来源按 id 持久化：来源增删/排序变化后仍然认得出是哪一个（参照 DSH 的 provider+model 选择）
                    defaultSourceId: defSrc && typeof defSrc.id === 'number' ? defSrc.id : null,
                    name: cc?.name || '',
                    api_url: cc?.api_url || '',
                    api_key: cc?.api_key || '',
                    apiKeyRef: cc?.apiKeyRef || '',
                    model: cc?.model || '',
                    embed_model: cc?.embed_model || '',
                    available_models: Array.isArray(cc?.available_models) ? cc.available_models : [],
                }))
            } catch (e) { /* 独立存档写入失败不影响主存档 */ }
            commitSharedConfig('llmSourceStatus', JSON.stringify(this.llmSourceStatus))
            commitSharedConfig('llmDisabledSources', JSON.stringify(this.llmDisabledSources))
            commitSharedConfig('llmCustomSourceStatus', JSON.stringify(this.llmCustomSourceStatus))
            const wroteUi = commitSharedConfig('UI', JSON.stringify(this.UI))
            commitSharedConfig('mapConfig', JSON.stringify(this.mapConfig))
            // 注意：装备/类型数据已迁移至 SwarmPlanner，不再在此管理
            // 预设是「两个窗口都可能在改」的数组：双方都改过时按 id 三路合并，
            // 避免设置窗口用旧列表覆盖掉主窗口里 AI 新建的预设（反之亦然）。
            {
                const localPresetJson = JSON.stringify(this.agentPresets)
                const mergedPresetJson = commitSharedConfigMerged('agentPresets', localPresetJson)
                if (mergedPresetJson && mergedPresetJson !== localPresetJson) {
                    try {
                        const mergedList = JSON.parse(mergedPresetJson)
                        if (Array.isArray(mergedList)) this.agentPresets = mergedList
                    } catch { /* 合并结果解析失败时保留内存原值 */ }
                }
            }
            commitSharedConfig('generalAgentMaxSteps', JSON.stringify(this.generalAgentMaxSteps))
            commitSharedConfig('mcpServers', JSON.stringify(this.mcpServers))
            // 联网搜索源配置（设置页「工具 → 搜索」；同时推送给主进程供 web_search 工具使用）
            commitSharedConfig('webSearchConfig', JSON.stringify(this.webSearch))
            this.applyWebSearchToMain()
            // 网页抓取通道配置（设置页「工具 → 抓取」；同时推送给主进程供 web_fetch 工具使用）
            commitSharedConfig('webFetchConfig', JSON.stringify(this.webFetch))
            this.applyWebFetchToMain()
            commitSharedConfig('collab', JSON.stringify(this.collab))
            commitSharedConfig('remoteFs', JSON.stringify(this.remoteFs))
            commitSharedConfig('lan', JSON.stringify(this.lan))
            if (persistWorkspace) localStorage.setItem('remoteRoots', JSON.stringify(this.remoteRoots))
            // 界面配置随软件分发：开启时同步写入软件根目录（fire-and-forget，界面配置以该文件为准）
            // 仅在本次真的写成（未被其它窗口的新值挡下）时写文件，避免用旧开关状态覆盖分发配置
            if (wroteInterfaceConfigMode && this.interfaceConfigMode && aikmDsh?.interfaceConfig) {
                aikmDsh.interfaceConfig.save(this.gatherInterfaceConfig()).catch(() => {})
            }
            // UI / 语言变更广播到其它窗口（子窗口/文件窗口等），保证其即时应用（如 Word 导出模板、主题、语言等）
            // 复用 notify-theme-change → theme-changed 通道；接收方 applyThemeFromBroadcast 合并 UI + 语言。
            // ⚠️ 只在 UI 真的写盘（未被其它窗口的新值挡下）时广播：否则会把本窗口的旧 UI 推给刚改过的窗口。
            const uiJson = JSON.stringify(this.UI)
            const locale = this.locales
            if (wroteUi && (uiJson !== lastBroadcastUiJson || locale !== lastBroadcastLocale)) {
                lastBroadcastUiJson = uiJson
                lastBroadcastLocale = locale
                if (typeof window !== 'undefined' && hasCapability('events.bus')) {
                    try {
                        getPlatform().events.emit('notify-theme-change', { ui: JSON.parse(uiJson), locales: locale })
                    } catch (e) { /* 无事件总线或序列化失败时忽略 */ }
                }
            }
            // 设置独立窗口写盘：额外广播一次完整配置变更，主窗口据此从 localStorage 重新同步
            // （AI 模型来源/工具开关/MCP/Agent 预设等不在 UI 广播范围内，主窗口内存不会自动更新）。
            // ⚠️ AIconfig 没写成（远端更新）时不能广播本窗口的旧副本，否则会把主窗口刚改的内存推回去。
            broadcastSettingsChanged(uiJson, locale, wroteAiConfig ? JSON.stringify(aiPayload) : undefined)
            // 注意：图片附件不保存到localStorage，因为可能很大
            // 顺手把内联的模型 API Key 搬进主进程凭据库（否则明文会留在 localStorage 里被插件读走）；
            // 无需等待：本函数保持同步，搬完由 secureLlmCredentials 自己再落盘一次。
            void this.secureLlmCredentials()
        },

        /**
         * 工作区变更的专用落盘入口（增删 / 切换工作区、远程工作区）。
         *
         * 与 saveConfig 的区别：**总是**写入 root / roots / path / remoteRoots，不受 persistWorkspace 限制——
         * 设置独立窗口里增删工作区属于用户的显式操作，必须落盘并通知主窗口；而它主动编辑其它配置时
         * 不该用自己那份旧的工作区副本去覆盖主窗口（见 persistWorkspace 注释）。
         * 主窗口（非设置写盘方）改工作区后无需广播：只有设置窗口会广播配置，它会自行从 localStorage 重读。
         */
        saveWorkspace() {
            writeWorkspaceKeys(this)
            broadcastSettingsChanged(JSON.stringify(this.UI), this.locales)
        },
        
        // 读取配置信息
        loadConfig() {
            // 延迟落盘标记：loadConfig 里的迁移（如 DeepSeek 单来源合并）会在
            // 读取 llmSourceStatus / llmDisabledSources 之前完成——若此时直接 saveConfig()，
            // 会用内存默认值覆盖这两份存档。统一到最后一次性落盘。
            let needPersist = false
            if (localStorage.getItem('root') !== null) {
                this.root = JSON.parse(localStorage.getItem('root')!)
            }
            if (localStorage.getItem('roots') !== null) {
                const parsed = JSON.parse(localStorage.getItem('roots')!)
                this.roots = Array.isArray(parsed) ? parsed.filter((x: any) => typeof x === 'string' && x) : []
            }
            // 兼容旧版本：仅有单个 root 时迁移为工作区列表
            if ((!this.roots || !this.roots.length) && this.root) {
                this.roots = [this.root]
            }
            // 确保当前 root 属于工作区列表；若不在则取列表第一项
            if (this.roots && this.roots.length && (!this.root || !this.roots.includes(this.root))) {
                this.root = this.roots[0]
                this.path = this.root
            }
            if (localStorage.getItem('path') !== null) {
                this.path = JSON.parse(localStorage.getItem('path')!)
            }
            // 工作区三键读完后即认为配置已加载：此后 saveConfig 才允许写工作区键
            // （见 persistWorkspace / configLoaded 注释：读盘前的内存是默认空值，写盘会清空工作区）
            configLoaded = true
            if (localStorage.getItem('skillsPath') !== null) {
                this.skillsPath = JSON.parse(localStorage.getItem('skillsPath')!)
            }
            // Agent 预设文件夹模式（旧存档没有该 key → 保持空 = 本地存储）
            if (localStorage.getItem('agentPresetPath') !== null) {
                try {
                    const p = JSON.parse(localStorage.getItem('agentPresetPath')!)
                    this.agentPresetPath = typeof p === 'string' ? p : ''
                } catch {
                    this.agentPresetPath = ''
                }
            }
            if (localStorage.getItem('agentTools') !== null) {
                const parsedTools = JSON.parse(localStorage.getItem('agentTools')!)
                // 未配置(null)/关闭([])/启用列表 均原样保留；非法值回退 null
                this.agentTools = Array.isArray(parsedTools) ? parsedTools : null
            } else {
                this.agentTools = null
            }
            if (localStorage.getItem('disabledSkills') !== null) {
                const parsed = JSON.parse(localStorage.getItem('disabledSkills')!)
                this.disabledSkills = Array.isArray(parsed) ? parsed.filter((x: any) => typeof x === 'string') : []
            } else {
                this.disabledSkills = []
            }
            if (localStorage.getItem('skillStoreSources') !== null) {
                const parsedStore = JSON.parse(localStorage.getItem('skillStoreSources')!)
                this.skillStoreSources = Array.isArray(parsedStore) ? parsedStore.filter((x: any) => x && typeof x.url === 'string') : []
            } else {
                this.skillStoreSources = []
            }
            if (localStorage.getItem('pluginStoreSources') !== null) {
                const parsedPluginStore = JSON.parse(localStorage.getItem('pluginStoreSources')!)
                this.pluginStoreSources = Array.isArray(parsedPluginStore)
                    ? parsedPluginStore.filter((x: any) => x && typeof x.url === 'string')
                    : []
            } else {
                this.pluginStoreSources = []
            }
            if (localStorage.getItem('data') !== null) {
                this.data = JSON.parse(localStorage.getItem('data')!)
            }
            if (localStorage.getItem('index') !== null) {
                this.index = JSON.parse(localStorage.getItem('index')!)
            }
            if (localStorage.getItem('view') !== null) {
                const parsedView = JSON.parse(localStorage.getItem('view')!)
                // 视图改名兼容：历史配置里的「编辑 / 块编辑 / 导图」归一化为「源码编辑 / 可视编辑 / 思维导图」
                // 「甘特」已合并进「日历」视图（日历状态栏可切换 月/周/甘特），旧配置迁移为「日历」并去重
                const mapped = Array.isArray(parsedView)
                    ? parsedView
                        .map((v: any) => (typeof v === 'string' ? normalizeViewName(v) : v))
                        .map((v: any) => (v === '甘特' ? '日历' : v))
                    : []
                // 主窗口一次只显示一个视图（单选）：只认全局视图里的第一个
                //（旧存档里的文件形式视图「浏览 / 源码编辑 / 可视编辑 / 思维导图 / 演示」不再由主窗口渲染）
                const firstGlobal = mapped.find((v: any) => GLOBAL_VIEW_KEYS.includes(v))
                this.view = firstGlobal ? [firstGlobal] : []
            }
            // 无有效视图时兜底「文件」，避免右侧空白
            if (!this.view || this.view.length === 0) {
                this.view = [DEFAULT_VIEW]
            }
            if (localStorage.getItem('treeSort') !== null) {
                this.treeSort = JSON.parse(localStorage.getItem('treeSort')!)
            }
            if (localStorage.getItem('mainPanel') !== null) {
                this.mainPanel = JSON.parse(localStorage.getItem('mainPanel')!)
                // 旧版模块名迁移：Agent CLI → Agent脚手架（2026-09 改名），
                //「Agent脚手架」又于 2026-10 从主面板移除（脚手架改为知识管理里的 .task 专属视图）→ 一律落到「知识管理」
                if (this.mainPanel === 'Agent CLI' || this.mainPanel === 'Agent脚手架') this.mainPanel = '知识管理'
                // 工作流面板已并为主面板「知识管理」里的 .flow 文件视图，旧存档不能落到已删除的面板
                if (this.mainPanel === '工作流管理') this.mainPanel = '知识管理'
                // 待办管理模块已删除（任务改在「知识管理 → 看板」视图里做），旧存档同样落到「知识管理」
                if (this.mainPanel === '灵感管理' || this.mainPanel === '待办管理') this.mainPanel = '知识管理'
                // 学习主面板已并入知识处理：旧存档迁移到知识处理，并由模块挂载后打开学习-总览
                if (this.mainPanel === '学习') {
                    this.mainPanel = '知识处理'
                    this.pendingLearningOpen = true
                }
            }
            // 旧存档：数据画布已并入知识管理（.data 文件视图），不能落到已删除的面板
            if (this.mainPanel === '数据画布') this.mainPanel = '知识管理'
            // 功能开关：被隐藏的主面板导航按钮（旧存档无此 key 时兜底为空数组，全部显示）
            if (localStorage.getItem('hiddenNavs') !== null) {
                const parsedNavs = JSON.parse(localStorage.getItem('hiddenNavs')!)
                this.hiddenNavs = this.migrateNavKeys(parsedNavs)
            } else {
                this.hiddenNavs = []
            }
            // 功能开关：被隐藏的非主面板入口（浏览器 Agent 等；旧存档无此 key 时兜底为空数组，全部显示）
            if (localStorage.getItem('hiddenExtras') !== null) {
                try {
                    const parsedExtras = JSON.parse(localStorage.getItem('hiddenExtras')!)
                    this.hiddenExtras = this.migrateExtraKeys(parsedExtras)
                } catch {
                    this.hiddenExtras = []
                }
            } else {
                this.hiddenExtras = []
            }
            // 自定义标题：界面设置定义后固定不变（无存档时为空）
            if (localStorage.getItem('customTitle') !== null) {
                const parsedTitle = JSON.parse(localStorage.getItem('customTitle')!)
                this.customTitle = typeof parsedTitle === 'string' ? parsedTitle : ''
            } else {
                this.customTitle = ''
            }
            // 界面配置随软件分发开关（默认关闭；开启后界面配置以根目录文件为准，由 loadRemoteInterfaceConfig 应用）
            if (localStorage.getItem('interfaceConfigMode') !== null) {
                this.interfaceConfigMode = JSON.parse(localStorage.getItem('interfaceConfigMode')!) === true
            } else {
                this.interfaceConfigMode = false
            }
            if (localStorage.getItem('locales') !== null) {
                this.locales = JSON.parse(localStorage.getItem('locales')!)
            }
            // 安全策略（沙箱三态）：Agent 执行代码 / 命令 / 联网的权限档位。
            // 必须落盘 + 跨窗口同步——设置界面在**独立窗口**里，而 Agent 跑在主窗口，
            // 只改内存值时主窗口永远停在默认的「工作区写入」，表现为「明明选了完全访问，
            // shell / Python 仍被沙箱拒绝」，且重启后选择也会丢。
            {
                const raw = localStorage.getItem('pythonSandbox')
                // 兼容两种写法：JSON（"trusted"）与裸字符串（trusted）
                const value = raw === null ? null : raw.replace(/^"|"$/g, '')
                if (value === 'safe' || value === 'workspace' || value === 'trusted') {
                    this.pythonSandbox = value
                } else if (raw === null) {
                    // 旧存档兼容：早期只有布尔字段 TrustedPython（true = 完全访问）；无该字段时保持默认档位
                    let legacyTrusted = false
                    try {
                        legacyTrusted = JSON.parse(localStorage.getItem('TrustedPython') || 'false') === true
                    } catch { /* 非法旧值按未开启处理 */ }
                    this.pythonSandbox = legacyTrusted ? 'trusted' : 'workspace'
                } else {
                    this.pythonSandbox = 'workspace'
                }
            }
            if (localStorage.getItem('AIconfig') !== null) {
                // 保存当前选中的模型，避免被覆盖
                const savedConfig = JSON.parse(localStorage.getItem('AIconfig')!)
                
                // 如果是Ollama配置，先保存选中的模型
                if (savedConfig.llm.type === 'ollama' && savedConfig.llm.ollama.model) {
                    savedConfig.llm.ollama.model = savedConfig.llm.ollama.model;
                }
                
                // 合并默认配置，确保新增的属性（如 asr）在旧配置中也有值
                this.AIconfig = {
                    ...this.AIconfig,
                    ...savedConfig,
                    llm: { ...this.AIconfig.llm, ...savedConfig.llm },
                    tts: { ...this.AIconfig.tts, ...savedConfig.tts },
                    asr: savedConfig.asr ? { ...this.AIconfig.asr, ...savedConfig.asr } : this.AIconfig.asr,
                    chatModes: {
                        ...(this.AIconfig as any).chatModes,
                        ...(savedConfig.chatModes || {}),
                    },
                }

                // 迁移（生图）：旧存档没有 image 字段时用默认；有则按默认补全新字段
                if (DEFAULT_AIconfig?.image) {
                    this.AIconfig.image = { ...DEFAULT_AIconfig.image, ...(this.AIconfig.image || {}) }
                }

                // 迁移（Qwen3-TTS 接入）：旧存档的 tts.qwen3 只有 available_voices/speed/pitch/voices_url，
                // 新增的 protocol / lang / modelType / chunkSize / batch 按默认补全；旧的 tts.language（'zh' 等）
                // 收敛到 qwen3.lang —— 服务端只认 Auto/Chinese/… 词表，直接发 'zh' 会被 500。
                // 老的 voices_url（写死的 /call/update_voices）已由服务地址自动探测取代。
                if (this.AIconfig.tts?.qwen3 && DEFAULT_AIconfig?.tts?.qwen3) {
                    const qwen3Old: any = this.AIconfig.tts.qwen3
                    const merged: any = { ...DEFAULT_AIconfig.tts.qwen3, ...qwen3Old }
                    merged.lang = normalizeQwen3Lang(qwen3Old?.lang ?? this.AIconfig.tts.language)
                    // GPUStack 子配置也要按默认补全（浅合并会让旧存档缺字段）
                    merged.gpustack = { ...DEFAULT_AIconfig.tts.qwen3.gpustack, ...(qwen3Old?.gpustack || {}) }
                    merged.deploy = qwen3Old?.deploy === 'gpustack' ? 'gpustack' : 'local'
                    delete merged.voices_url
                    this.AIconfig.tts.qwen3 = merged
                }

                // 迁移（标点校验全局化）：旧版本 useLLMPunctuation 布尔 + funasr.puncDir 子配置
                // → 新版本 asr.punctMode（'none'|'local'|'llm'）全局 + asr.puncDir 全局目录
                {
                    const oldAsr: any = savedConfig?.asr || {}
                    const asrNow: any = this.AIconfig.asr
                    if (!asrNow) { /* noop */ } else {
                        const oldLLM = oldAsr.useLLMPunctuation === true
                        const oldFunPunc = typeof oldAsr.funasr?.puncDir === 'string' && oldAsr.funasr.puncDir
                        // 旧版本没有显式 punctMode（新默认是 'none'）：按旧字段推断并迁移
                        if (oldAsr.punctMode === undefined && (oldLLM || oldFunPunc)) {
                            asrNow.punctMode = oldLLM ? 'llm' : 'local'
                        }
                        if (oldFunPunc && !asrNow.puncDir) asrNow.puncDir = oldFunPunc
                        // 清掉已废弃字段，避免残留
                        delete asrNow.useLLMPunctuation
                        if (asrNow.funasr) delete asrNow.funasr.puncDir
                        // 迁移（Qwen3-ASR 网页服务）：旧存档的 qwen3 无 protocol / Gradio 参数 → 合并默认值
                        // （asr 为浅合并，旧存档会整体覆盖 qwen3 对象，缺字段时按默认补全）
                        if (asrNow.qwen3 && DEFAULT_AIconfig?.asr?.qwen3) {
                            asrNow.qwen3 = { ...DEFAULT_AIconfig.asr.qwen3, ...asrNow.qwen3 }
                        }
                        // 迁移（系统级听写）：旧存档没有该开关时，只在真正支持的平台默认开启；
                        // macOS / 网页 / 安卓没有系统级输入能力，默认关闭，避免每次按热键都弹「不支持」。
                        if (typeof oldAsr.systemWide !== 'boolean') {
                            asrNow.systemWide = hasCapability('shell.systemInput')
                        }
                        if (typeof asrNow.restoreClipboard !== 'boolean') asrNow.restoreClipboard = true
                        // 迁移（触发方式）：旧存档没有该字段 → 默认长按；如果仍是旧默认快捷键
                        // Ctrl+Shift+F9 + 单点开关，也一并迁移到「CapsLock + 长按」。
                        if (typeof oldAsr.systemInputMode !== 'string') {
                            asrNow.systemInputMode = 'hold'
                        } else if (oldAsr.systemInputMode === 'toggle'
                            && LEGACY_ASR_SHORTCUTS.includes(String(oldAsr.shortcut || '').trim())) {
                            asrNow.systemInputMode = 'hold'
                        }
                    }
                }

                // 迁移（deepseek 与 openai 拆分）：旧版本 deepseek 配置共用 openai 对象。
                // 若旧数据没有独立 deepseek 字段，且 openai.base_url 指向 DeepSeek（说明用户曾用 deepseek 共用配置），
                // 则把 openai 的值复制到 deepseek，openai 恢复 OpenAI 官方默认——保证两边数据互不污染。
                if (!savedConfig.llm?.deepseek && savedConfig.llm?.openai) {
                    const oldOpenai = savedConfig.llm.openai
                    const isDeepSeekUrl = String(oldOpenai.base_url || '').includes('deepseek.com')
                    if (isDeepSeekUrl) {
                        this.AIconfig.llm.deepseek = {
                            api_key: oldOpenai.api_key || '',
                            base_url: oldOpenai.base_url || 'https://api.deepseek.com',
                            api_style: 'chat',
                            model: oldOpenai.model || 'deepseek-chat',
                            embed_model: oldOpenai.embed_model || '',
                            available_models: oldOpenai.available_models || [],
                            apiKeyRef: oldOpenai.apiKeyRef || '',
                        }
                        // openai 恢复独立默认（避免继续污染）
                        this.AIconfig.llm.openai = {
                            api_key: '',
                            base_url: 'https://api.openai.com/v1',
                            model: 'gpt-4o-mini',
                            embed_model: '',
                            available_models: [],
                            apiKeyRef: '',
                        }
                    }
                }

                // 迁移（推理强度）：旧版本 think 为布尔值 → 新版本统一为档位字符串
                // （'none' 关闭思考 / low / medium / high / max，UI 用「推理强度」下拉）
                if (typeof this.AIconfig.llm.think !== 'string') {
                    this.AIconfig.llm.think = this.AIconfig.llm.think ? 'high' : 'none'
                }
                // 迁移（DeepSeek Responses）：服务端联网搜索已被官方移除（内置 web_search 会被忽略），
                // 清理废弃开关；默认模型改为官方新名 deepseek-flash（旧名 deepseek-v4-flash 已映射同一模型）
                {
                    const dsr: any = this.AIconfig.llm.deepseekResponses
                    if (dsr) {
                        delete dsr.web_search
                        delete dsr.web_search_force
                        if (!dsr.model || dsr.model === 'deepseek-v4-flash') dsr.model = 'deepseek-flash'
                    }
                }

                // 迁移（DeepSeek 单来源）：历史上 DeepSeek 有两个并列来源（deepseek / deepseek-responses），
                // 旧存档的全局类型 llm.type 与来源列表 types 里的该键全部收敛为单一来源 'deepseek'
                // + deepseek.api_style（唯一事实源）；两个配置块的密钥/地址互相补齐，切样式不丢凭据。
                if (migrateDeepSeekMerge(this.AIconfig.llm)) needPersist = true

                // 迁移（多自定义来源）：旧配置无 sources 时从扁平 custom 播种；activeIndex 越界时重置
                const customLlm = this.AIconfig.llm.custom
                if (customLlm && (!Array.isArray(customLlm.sources) || customLlm.sources.length === 0)) {
                    customLlm.sources = [{
                        id: 1,
                        name: customLlm.name || 'Custom',
                        api_url: customLlm.api_url || '',
                        api_key: customLlm.api_key || '',
                        apiKeyRef: customLlm.apiKeyRef || '',
                        model: customLlm.model || '',
                        embed_model: customLlm.embed_model || '',
                        available_models: Array.isArray(customLlm.available_models) ? customLlm.available_models : [],
                    }]
                }
                if (customLlm && (typeof customLlm.activeIndex !== 'number' ||
                    customLlm.activeIndex < 0 || customLlm.activeIndex >= (customLlm.sources || []).length)) {
                    customLlm.activeIndex = 0
                }

                // 自定义来源：优先从独立存档恢复（双写保障，防止 AIconfig 合并异常导致来源丢失/空白）
                try {
                    const rawCustom = localStorage.getItem('customLlmSources')
                    if (rawCustom) {
                        const sc = JSON.parse(rawCustom)
                        const cc = this.AIconfig?.llm?.custom
                        if (cc && Array.isArray(sc?.sources) && sc.sources.length > 0) {
                            cc.sources = sc.sources
                            // 默认来源按 id 认（索引会随来源增删/排序漂移）；老存档没有 defaultSourceId 时回退 activeIndex
                            const defId = typeof sc.defaultSourceId === 'number' ? sc.defaultSourceId : null
                            const byId = defId === null ? -1 : cc.sources.findIndex((s: any) => s && s.id === defId)
                            cc.activeIndex = byId >= 0
                                ? byId
                                : ((typeof sc.activeIndex === 'number' && sc.activeIndex >= 0 && sc.activeIndex < sc.sources.length)
                                    ? sc.activeIndex : 0)
                            const defSrc = cc.sources[cc.activeIndex]
                            customDefaultSourceId = (defSrc && typeof defSrc.id === 'number') ? defSrc.id : null
                            cc.name = sc.name || ''
                            cc.api_url = sc.api_url || ''
                            cc.api_key = sc.api_key || ''
                            cc.apiKeyRef = sc.apiKeyRef || ''
                            cc.model = sc.model || ''
                            cc.embed_model = sc.embed_model || ''
                            cc.available_models = Array.isArray(sc.available_models) ? sc.available_models : []
                        }
                    }
                } catch (e) { /* 独立存档缺失/损坏则回退 AIconfig */ }

                // 扁平字段与激活来源对齐（防止存档里扁平字段被临时值污染，导致设置页显示空白/旧模型）
                try { this.applyCustomSourceIndex() } catch (e) { /* 忽略 */ }

                // 迁移（上下文窗口上限）：历史全局单值 → 按迁移时激活来源下沉为来源级覆盖值。
                // 全局值残留会让切换来源后的圆环分母沿用别的来源（如本地 8192 用到 DeepSeek 上）。
                if (migrateLegacyContextWindow(this.AIconfig.llm)) needPersist = true

                // 迁移（语音输入快捷键）：旧默认 Ctrl+Shift+Space 在不少机器上被别的软件占着，
                // 注册永远失败 + 一直提示。存档里若仍是**旧默认值**（说明用户没改过）就换成新默认；
                // 用户自己改过的组合一律不动。
                if (needsShortcutMigration(this.AIconfig.asr?.shortcut)) {
                    this.AIconfig.asr.shortcut = DEFAULT_ASR_SHORTCUT
                    needPersist = true
                }

                // 迁移（最大令牌数）：16000 是旧默认值，仍停在它的存档一次性抬到新默认；
                // 用户显式改过别的值不动。打标记只做一次——之后手动改回 16000 也不会被再次抬上去。
                try {
                    if (localStorage.getItem('llm-max-tokens-migrated') !== '1') {
                        if (this.AIconfig.llm?.max_tokens === 16_000) {
                            this.AIconfig.llm.max_tokens = DEFAULT_MAX_TOKENS
                            needPersist = true
                        }
                        localStorage.setItem('llm-max-tokens-migrated', '1')
                    }
                } catch { /* 隐私模式：忽略标记写入失败 */ }
            }
            if (localStorage.getItem('UI') !== null) {
                this.UI = JSON.parse(localStorage.getItem('UI')!)
                // 旧存档可能缺少 windowZoom，兜底为 100
                if (typeof this.UI.windowZoom !== 'number' || !isFinite(this.UI.windowZoom)) this.UI.windowZoom = 100
                // 旧存档可能缺少 navLayout，兜底为顶部导航
                if (this.UI.navLayout !== 'top' && this.UI.navLayout !== 'left' && this.UI.navLayout !== 'bottom') this.UI.navLayout = 'top'
                // 旧存档缺少插件导航模式：默认自动（放不下才收纳）
                if (this.UI.pluginNavMode !== 'flat' && this.UI.pluginNavMode !== 'panel') this.UI.pluginNavMode = 'auto'
                // 旧存档里的「文件打开方式」（fileOpenMode：新窗口 / 窗口内）已取消：文件一律在新窗口打开
                delete (this.UI as any).fileOpenMode
                // 旧存档里的「视图布局」（layout：横向 / 纵向）已取消：主窗口一次只显示一个视图，不再有并排方向
                delete (this.UI as any).layout
                // 旧存档可能缺少 closeToTray，兜底为直接退出（真实值以主进程 app-behavior.json 为准，启动时握手同步）
                if (typeof this.UI.closeToTray !== 'boolean') this.UI.closeToTray = false
                // 旧存档可能缺少 browserHomeUrl，兜底为空（浏览器 Agent 默认空白页）
                if (typeof this.UI.browserHomeUrl !== 'string') this.UI.browserHomeUrl = ''
                // 旧存档可能缺少 browserSaveDir，兜底为空（浏览器保存到当前工作区根目录）
                if (typeof this.UI.browserSaveDir !== 'string') this.UI.browserSaveDir = ''
                if (typeof this.UI.browserPageBudget !== 'number' || !Number.isFinite(this.UI.browserPageBudget)) this.UI.browserPageBudget = 8
                if (typeof this.UI.browserSnapshotInteractiveOnly !== 'boolean') this.UI.browserSnapshotInteractiveOnly = false
                if (typeof this.UI.browserDownloadDir !== 'string') this.UI.browserDownloadDir = ''
                if (typeof this.UI.browserBlockDangerousDownloads !== 'boolean') this.UI.browserBlockDangerousDownloads = true
                if (typeof this.UI.browserMaxDownloadMB !== 'number' || !Number.isFinite(this.UI.browserMaxDownloadMB)) this.UI.browserMaxDownloadMB = 2048
                if (typeof this.UI.browserShowActionCursor !== 'boolean') this.UI.browserShowActionCursor = true
                // 旧存档可能缺少新标签页内容设置，兜底为「收藏夹网格」
                if (this.UI.browserNewTab !== 'bookmarks' && this.UI.browserNewTab !== 'blank') this.UI.browserNewTab = 'bookmarks'
                // 旧存档可能缺少地址栏搜索引擎，兜底为必应；引擎名表外（含历史拼写）一律归一化
                if (typeof this.UI.browserSearchEngine !== 'string' || !BROWSER_SEARCH_ENGINES.some(e => e.id === this.UI.browserSearchEngine)) {
                    this.UI.browserSearchEngine = DEFAULT_BROWSER_SEARCH_ENGINE
                }
                // 旧存档可能缺少自定义搜索模板，兜底为空（自定义引擎未填时地址栏回退必应）
                if (typeof this.UI.browserSearchTemplate !== 'string') this.UI.browserSearchTemplate = ''
                // 旧存档可能缺少收藏夹网格列数，兜底为 0（自动）；只接受 0 或 3~12 的整数
                if (typeof this.UI.browserGridCols !== 'number' || !isFinite(this.UI.browserGridCols) || this.UI.browserGridCols < 0 || this.UI.browserGridCols > 12) {
                    this.UI.browserGridCols = 0
                } else {
                    this.UI.browserGridCols = Math.floor(this.UI.browserGridCols)
                }
                // 旧存档可能缺少「允许 AI 执行 JS」持久化开关，兜底为关闭（安全默认）
                if (typeof this.UI.browserAllowEval !== 'boolean') this.UI.browserAllowEval = false
                // 旧存档可能缺少 Markdown 剪藏目录，兜底为「网页剪藏」
                if (typeof this.UI.browserClipDir !== 'string') this.UI.browserClipDir = '网页剪藏'
                // 旧存档可能缺少 front matter 开关，兜底为开启
                if (typeof this.UI.browserClipFrontMatter !== 'boolean') this.UI.browserClipFrontMatter = true
  // 顶部工具栏图标开关：旧存档缺省时全部显示
  if (typeof this.UI.browserShowBookmarks !== 'boolean') this.UI.browserShowBookmarks = true
  if (typeof this.UI.browserShowDownloads !== 'boolean') this.UI.browserShowDownloads = true
  if (typeof this.UI.browserShowHistory !== 'boolean') this.UI.browserShowHistory = true
                // 旧存档可能缺少 wordExportStylePath，兜底为空（导出用内置默认样式）
                if (typeof this.UI.wordExportStylePath !== 'string') this.UI.wordExportStylePath = ''
                // 旧存档可能缺少 wordExportTemplate，兜底为公文模板
                if (typeof this.UI.wordExportTemplate !== 'string' || ['gongwen', 'cn', 'en', 'custom'].indexOf(this.UI.wordExportTemplate) === -1) this.UI.wordExportTemplate = 'gongwen'
                // 旧存档可能缺少 textAlignMode，兜底为浏览器原生两端对齐
                if (this.UI.textAlignMode !== 'justify' && this.UI.textAlignMode !== 'kp') this.UI.textAlignMode = 'justify'
                // 旧存档可能缺少工作步骤展示设置：档位兜底 standard、收起时机兜底 completion
                if (!['compact', 'standard', 'detailed', 'verbose'].includes(String(this.UI.stepDetailMode))) {
                    this.UI.stepDetailMode = 'standard'
                }
                if (!['completion', 'next-input'].includes(String(this.UI.stepCollapseTiming))) {
                    this.UI.stepCollapseTiming = 'completion'
                }
                if (!['auto', 'all', 'current'].includes(String(this.UI.liveStepMode))) {
                    this.UI.liveStepMode = 'auto'
                }
                // 旧存档缺少「显示已归档聊天」：默认隐藏
                if (typeof this.UI.showArchivedChats !== 'boolean') this.UI.showArchivedChats = false
                // 旧存档没有「窗口交互模式」：按运行环境给默认值（桌面多窗口 / 手机网页单窗口）
                if (this.UI.windowMode !== 'single' && this.UI.windowMode !== 'multi') this.UI.windowMode = defaultWindowMode()
                // 没有窗口壳的环境（安卓 / 局域网网页）无法多窗口：强制单窗口，避免设置页显示一个做不到的选项
                if (!hasCapability('window.chrome')) this.UI.windowMode = 'single'
                // 主题名归一化：旧存档里的 '浅蓝色' 等表外名称 → '浅蓝'（否则主题下拉框空白、changeTheme 失效）
                normalizeThemeName(this.UI)
                if (!this.UI.fileViewerDefaults || typeof this.UI.fileViewerDefaults !== 'object' || Array.isArray(this.UI.fileViewerDefaults)) {
                    this.UI.fileViewerDefaults = {}
                }
                this.setTheme()
            } else {
                // 首次启动没有任何 UI 存档：窗口模式按运行环境取默认值（桌面多窗口 / 手机网页单窗口）
                this.UI.windowMode = defaultWindowMode()
                if (!hasCapability('window.chrome')) this.UI.windowMode = 'single'
            }
            if (localStorage.getItem('llmSourceStatus') !== null) {
                const parsedStatus = JSON.parse(localStorage.getItem('llmSourceStatus')!)
                const status: Record<string, any> = (parsedStatus && typeof parsedStatus === 'object' && !Array.isArray(parsedStatus)) ? parsedStatus : {}
                // DeepSeek 单来源：历史 'deepseek-responses' 状态合并进 'deepseek'（任一 online 即 online）
                const legacyStatus = status['deepseek-responses']
                if (legacyStatus !== undefined) {
                    if (legacyStatus === 'online' || status['deepseek'] === undefined) {
                        status['deepseek'] = legacyStatus
                    }
                    delete status['deepseek-responses']
                }
                this.llmSourceStatus = status
            }
            if (localStorage.getItem('llmDisabledSources') !== null) {
                const parsedDisabled = JSON.parse(localStorage.getItem('llmDisabledSources')!)
                // DeepSeek 单来源：历史别名 'deepseek-responses' 的禁用标记丢弃——它原本只针对那个
                // 并列来源（用户通常只是不想看到重复条目），合并后若保留会连整个 DeepSeek 来源一起隐藏
                this.llmDisabledSources = normalizeLlmTypeList(
                    (Array.isArray(parsedDisabled) ? parsedDisabled : [])
                        .filter((x: any) => typeof x === 'string' && x !== DEEPSEEK_LEGACY_TYPE)
                )
            }
            if (localStorage.getItem('llmCustomSourceStatus') !== null) {
                const parsedCss = JSON.parse(localStorage.getItem('llmCustomSourceStatus')!)
                this.llmCustomSourceStatus = (parsedCss && typeof parsedCss === 'object' && !Array.isArray(parsedCss)) ? parsedCss : {}
            }
            if (localStorage.getItem('mapConfig') !== null) {
                this.mapConfig = JSON.parse(localStorage.getItem('mapConfig')!)
            }
            // 联网搜索源配置（缺字段/旧存档自动补齐默认值；读完后推送给主进程）
            try {
                const rawSearch = localStorage.getItem('webSearchConfig')
                this.webSearch = normalizeWebSearchConfig(rawSearch ? JSON.parse(rawSearch) : null)
            } catch (e) {
                console.warn('读取搜索源配置失败，回退默认值:', e)
                this.webSearch = normalizeWebSearchConfig(null)
            }
            this.applyWebSearchToMain()
            // 网页抓取通道配置（缺字段/旧存档自动补齐默认值；读完后推送给主进程）
            try {
                const rawFetch = localStorage.getItem('webFetchConfig')
                this.webFetch = normalizeWebFetchConfig(rawFetch ? JSON.parse(rawFetch) : null)
            } catch (e) {
                console.warn('读取抓取通道配置失败，回退默认值:', e)
                this.webFetch = normalizeWebFetchConfig(null)
            }
            this.applyWebFetchToMain()
            // 装备/类型数据（unmannedEquipment/movePlans/mapMarkers/装备配置）已迁移至 SwarmPlanner，不再从 localStorage 恢复
            // Agent 预设：优先读新 key 'agentPresets'；旧 key 'contactAgents' 兼容迁移
            const presetsRaw = localStorage.getItem('agentPresets') ?? localStorage.getItem('contactAgents')
            if (presetsRaw !== null) {
                const parsedAgentPresets = JSON.parse(presetsRaw)
                this.agentPresets = Array.isArray(parsedAgentPresets)
                    ? parsedAgentPresets.map((c: any) => {
                        // 旧版「角色」字段合并进系统提示词：角色不再作为独立字段维护
                        if (!c || typeof c !== 'object') return c
                        const role = typeof c?.role === 'string' ? c.role.trim() : ''
                        if (role) {
                            const sp = typeof c.systemPrompt === 'string' ? c.systemPrompt : ''
                            if (!sp.includes(role)) {
                                c.systemPrompt = sp ? `${role}\n\n${sp}` : role
                            }
                        }
                        delete c.role
                        // 单来源迁移：旧预设里的历史别名 'deepseek-responses' → 'deepseek'
                        if (c.llmType) c.llmType = normalizeLlmType(c.llmType)
                        return c
                    })
                    : []
            }
            // 通用智能体循环轮数（唯一数据源；默认 0 = 无上限，正数范围 1-1000；旧存档无此 key 时兜底默认值）
            if (localStorage.getItem('generalAgentMaxSteps') !== null) {
                const gv = Number(localStorage.getItem('generalAgentMaxSteps'))
                // 旧默认值 20 / 500（旧存档里从未改过该值时即为此）迁移到新默认 0（无上限）。
                // 明确配置过其它正数（如 200）的仍保留，避免把所有用户的手动设置一起抹掉。
                this.generalAgentMaxSteps = normalizeAgentMaxSteps(gv === 20 || gv === 500 ? DEFAULT_AGENT_MAX_STEPS : gv)
            }
            if (localStorage.getItem('mcpServers') !== null) {
                this.mcpServers = JSON.parse(localStorage.getItem('mcpServers')!).filter((s: any) => s && s.id !== 'builtin-swarm-control')
            }
            // 内置浏览器 Agent MCP 服务兜底注入（幂等；防旧存档缺失 / 误删后丢失浏览器工具）
            this.ensureBuiltinMcpServer()
            // 内置 Agent 预设兜底注入（幂等）：代码智能体 / 办公智能体，只补缺失项，不覆盖用户编辑
            if (ensureBuiltinAgentPresets(this.agentPresets as any[], builtinPresetDefaultsFromStore(this))) needPersist = true
            // 迁移（插件开发预设）：旧提示词要求模型去读仓库源码核对 API，装机后没有源码会满盘搜索 → 订正为 plugin_dev_guide 工具
            // ⚠️ 能力字段（enabledTools / mcpAccess / mcpServerIds）只做一次性迁移：
            // 这段以前每次 loadConfig 都"缺什么补什么"，用户取消勾选的内置工具下次启动又被加回来。
            const presetCapKey = 'builtin-preset-capability-migration'
            const presetCapDone = Number(localStorage.getItem(presetCapKey) || 0) >= BUILTIN_PRESET_CAPABILITY_MIGRATION_VERSION
            if (refreshBuiltinAgentPresets(this.agentPresets as any[], { capabilityMigration: !presetCapDone })) needPersist = true
            if (!presetCapDone) {
                try { localStorage.setItem(presetCapKey, String(BUILTIN_PRESET_CAPABILITY_MIGRATION_VERSION)) } catch { /* 忽略 */ }
            }
            // 把旧的「一份巨大 enabledTools」升级为「能力包 + 单工具覆盖」：
            // 之后新增工具只要登记进对应能力域，所有选该域的预设会自动获得它，
            // 同时保留用户原来的精确选择（未选中的工具写入 overrides.exclude）。
            let presetsBundled = false
            for (const p of this.agentPresets as any[]) {
                if (p?.capabilities && migratePresetToolBundles(p.capabilities)) {
                    syncCapabilityBooleans(p.capabilities)
                    presetsBundled = true
                }
            }
            if (presetsBundled) needPersist = true
            // 协同文件编辑配置（含默认值兜底，兼容旧存档无此 key）
            if (localStorage.getItem('collab') !== null) {
                try {
                    const raw = JSON.parse(localStorage.getItem('collab')!)
                    if (raw && typeof raw === 'object') {
                        const mode = raw.permissionMode
                        this.collab = {
                            enabled: raw.enabled === true,
                            port: typeof raw.port === 'number' && raw.port >= 1024 && raw.port <= 65535 ? raw.port : 3346,
                            maxMembers: typeof raw.maxMembers === 'number' && raw.maxMembers >= 2 && raw.maxMembers <= 20 ? raw.maxMembers : 10,
                            permissionMode: mode === 'approve' || mode === 'readonly' ? mode : 'open',
                            token: typeof raw.token === 'string' ? raw.token : '',
                            autoSaveSeconds: typeof raw.autoSaveSeconds === 'number' && raw.autoSaveSeconds > 0 ? raw.autoSaveSeconds : 30,
                            nickname: typeof raw.nickname === 'string' ? raw.nickname : '',
                        }
                    }
                } catch (e) {
                    console.warn('读取协同配置失败:', e)
                }
            }
            // 远程文件共享配置
            if (localStorage.getItem('remoteFs') !== null) {
                try {
                    const raw = JSON.parse(localStorage.getItem('remoteFs')!)
                    if (raw && typeof raw === 'object') {
                        this.remoteFs = {
                            enabled: raw.enabled === true,
                            port: typeof raw.port === 'number' && raw.port >= 1024 && raw.port <= 65535 ? raw.port : 3347,
                            rootDir: typeof raw.rootDir === 'string' ? raw.rootDir : '',
                            token: typeof raw.token === 'string' ? raw.token : '',
                            // 旧存档没有 permission：保持「只读」默认，不因升级而意外放宽
                            permission: raw.permission === 'md' ? 'md' : 'readonly',
                        }
                    }
                } catch (e) {
                    console.warn('读取远程文件共享配置失败:', e)
                }
            }
            // 局域网共享：知识库目录 + 访客权限白名单
            if (localStorage.getItem('lan') !== null) {
                try {
                    const raw = JSON.parse(localStorage.getItem('lan')!)
                    if (raw && typeof raw === 'object') {
                        const guest = normalizeLanGuestPolicy(raw.guest)
                        // 一次性迁移：权限页首版（无 guestVersion）requireToken 默认 true，
                        // 现改为默认 false → 旧存档强制回落到新默认；带版本标记后以用户设置为准
                        if (Number(raw.guestVersion || 0) < 2) guest.requireToken = false
                        this.lan = {
                            kbDir: typeof raw.kbDir === 'string' ? raw.kbDir : '',
                            // 旧存档无 guest：归一化为默认只读策略（不回退为「放开」）
                            guest,
                            guestVersion: 2,
                        }
                    }
                } catch (e) {
                    console.warn('读取局域网共享配置失败:', e)
                }
            }
            // 远程工作区列表
            if (localStorage.getItem('remoteRoots') !== null) {
                try {
                    const parsed = JSON.parse(localStorage.getItem('remoteRoots')!)
                    this.remoteRoots = Array.isArray(parsed)
                        ? parsed.filter((r: any) => r && typeof r.id === 'string' && typeof r.host === 'string')
                            .map((r: any) => ({ ...r, permission: r.permission === 'md' ? 'md' : 'readonly' }))
                        : []
                } catch (e) {
                    this.remoteRoots = []
                }
            }

            // 迁移结果统一落盘（此时 llmSourceStatus / llmDisabledSources 已读入内存，不会被覆盖）
            // 先记下「本窗口读到的共享配置」作为多窗口三路比较的基线；迁移改动会被视为本地修改并写盘。
            snapshotSharedConfigBase()
            if (needPersist) this.saveConfig()
            // 老装机升级：把历史遗留的内联 API Key 搬进主进程凭据库（幂等；浏览器/安卓无凭据接缝则不动）
            void this.secureLlmCredentials()
        },

        // ================ MCP 服务管理 ================

        /**
         * 确保内置 MCP 服务存在（幂等）：浏览器 Agent + Office Word + drawio 图表 + 文献检索 + PostgreSQL 查询。
         * 内置服务为进程内服务（builtin）：分别经主进程 browserAgentService /
         * officeService / drawioService / literatureService / postgresService 提供工具，
         * 不依赖外部进程；软件启动 / 设置页挂载时兜底注入，防止旧存档缺失或误删后丢失。
         */
        ensureBuiltinMcpServer(): void {
            if (!this.mcpServers.some(s => s && s.id === 'builtin-browser')) {
                this.mcpServers.unshift({
                    id: 'builtin-browser',
                    name: 'Web Agent',
                    transport: 'stdio',
                    builtin: true,
                    autoConnect: true,
                    enabled: true,
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                })
            }
            if (!this.mcpServers.some(s => s && s.id === 'builtin-office')) {
                this.mcpServers.push({
                    id: 'builtin-office',
                    name: 'Office Word',
                    transport: 'stdio',
                    builtin: true,
                    autoConnect: true,
                    enabled: true,
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                })
            }
            if (!this.mcpServers.some(s => s && s.id === 'builtin-drawio')) {
                this.mcpServers.push({
                    id: 'builtin-drawio',
                    name: 'drawio',
                    transport: 'stdio',
                    builtin: true,
                    autoConnect: true,
                    enabled: true,
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                })
            }
            if (!this.mcpServers.some(s => s && s.id === 'builtin-literature')) {
                this.mcpServers.push({
                    id: 'builtin-literature',
                    name: '文献检索',
                    transport: 'stdio',
                    builtin: true,
                    autoConnect: true,
                    enabled: true,
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                })
            }
            // PostgreSQL 只读查询：连接信息由用户在「配置 → 环境变量 env」里填写（此处给出可改的模板）
            if (!this.mcpServers.some(s => s && s.id === 'builtin-postgres')) {
                this.mcpServers.push({
                    id: 'builtin-postgres',
                    name: 'PostgreSQL 查询',
                    transport: 'stdio',
                    builtin: true,
                    autoConnect: true,
                    enabled: true,
                    env: {
                        PGHOST: '',
                        PGPORT: '5432',
                        PGDATABASE: '',
                        PGUSER: '',
                        PGPASSWORD: '',
                        // 大库（如 OpenAlex 快照）人名/模糊检索常需几十秒；单位毫秒
                        PG_MCP_STATEMENT_TIMEOUT_MS: '180000',
                    },
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                })
            }
            // 插件开发参考（builtin-plugin-dev）：让「插件设计师」与其它智能体 / 工作流 MCP 节点 /
            // 外部 MCP 客户端都能读到官方插件开发指南（详见 electron/main/plugin-dev/plugin-dev-service.ts）
            if (!this.mcpServers.some(s => s && s.id === 'builtin-plugin-dev')) {
                this.mcpServers.push({
                    id: 'builtin-plugin-dev',
                    name: '插件开发参考',
                    transport: 'stdio',
                    builtin: true,
                    autoConnect: true,
                    enabled: true,
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                })
            }
            // Agent 控制（builtin-agent）：AI-KM 智能体作为 MCP 工具，供 DSH 等外部框架调用
            if (!this.mcpServers.some(s => s && s.id === 'builtin-agent')) {
                this.mcpServers.push({
                    id: 'builtin-agent',
                    name: 'Agent 控制',
                    transport: 'stdio',
                    builtin: true,
                    autoConnect: true,
                    enabled: true,
                    timeoutMs: 600000,
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                })
            }
            // 智能体设计参考（builtin-agent-preset）：让「智能体设计师」自己读写预设
            // （读写在渲染层执行，详见 electron/main/agent-preset/agent-preset-service.ts）
            if (!this.mcpServers.some(s => s && s.id === 'builtin-agent-preset')) {
                this.mcpServers.push({
                    id: 'builtin-agent-preset',
                    name: '智能体设计参考',
                    transport: 'stdio',
                    builtin: true,
                    autoConnect: true,
                    enabled: true,
                    // 读写在渲染层、可能要做目录 / 技能库扫描：默认 60 秒太紧，给 180 秒
                    timeoutMs: 180000,
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                })
            } else {
                // 老存档兼容：显示名从「预设管理」改过来；并补上更宽松的调用超时（用户手动改过的不动）
                const presetSrv = this.mcpServers.find(s => s && s.id === 'builtin-agent-preset')
                if (presetSrv) {
                    let touched = false
                    if (presetSrv.name === '预设管理') {
                        presetSrv.name = '智能体设计参考'
                        touched = true
                    }
                    if (!presetSrv.timeoutMs) {
                        presetSrv.timeoutMs = 180000
                        touched = true
                    }
                    if (touched) presetSrv.updatedAt = Date.now()
                }
            }
            // 技能设计参考（builtin-skill-dev）：让「技能设计师」拿到技能目录 / 规范 / 模板并自检
            // （技能目录在渲染层，详见 electron/main/skill-dev/skill-dev-service.ts）
            if (!this.mcpServers.some(s => s && s.id === 'builtin-skill-dev')) {
                this.mcpServers.push({
                    id: 'builtin-skill-dev',
                    name: '技能设计参考',
                    transport: 'stdio',
                    builtin: true,
                    autoConnect: true,
                    enabled: true,
                    timeoutMs: 180000,
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                })
            }
            // 内置 MCP 的统一显示名（用户要的是“控制 / 设计”，不是内部服务名）。
            // 只改 builtin 项；用户自建服务不受影响。
            const builtinNames: Record<string, string> = {
                'builtin-agent': 'Agent 控制',
                'builtin-browser': '浏览器控制',
                'builtin-office': 'Office 控制',
                'builtin-drawio': '绘图控制',
                'builtin-literature': '文献检索',
                'builtin-postgres': 'PostgreSQL 查询',
                'builtin-plugin-dev': '插件设计',
                'builtin-agent-preset': '智能体设计',
                'builtin-skill-dev': '技能设计',
            }
            for (const s of this.mcpServers) {
                if (!s || s.builtin !== true) continue
                const name = builtinNames[String(s.id)]
                if (name && s.name !== name) {
                    s.name = name
                    s.updatedAt = Date.now()
                }
            }
            this.saveMcpServers()
        },

        /**
         * 确保出厂内置的 Agent 预设存在（幂等）：代码智能体 / 办公智能体。
         *
         * 与内置 MCP 服务同策略：按固定 id 判重，只补缺失项，**不覆盖**用户对内置预设的编辑；
         * 内置项在设置页不可删除（可编辑、可在聊天 / 工作流 / 集群 / 批量 / 网页端选到）。
         * 软件启动（loadConfig）、设置页挂载、扫描预设文件夹后都会调一次，
         * 防止旧存档缺失（老用户升级）或打开过预设文件夹后内置项丢失。
         * @returns 是否新增了预设
         */
        ensureBuiltinAgentPresets(): boolean {
            const changed = ensureBuiltinAgentPresets(this.agentPresets as any[], builtinPresetDefaultsFromStore(this))
            if (changed) this.saveConfig()
            return changed
        },

        /** 新增 MCP 服务并持久化 */
        addMcpServer(config: Partial<McpServerConfig>): McpServerConfig {
            const server: McpServerConfig = {
                id: generateMcpServerId(),
                name: config.name || '',
                transport: config.transport || 'stdio',
                command: config.command || '',
                args: config.args || '',
                env: config.env || {},
                serverUrl: config.serverUrl || '',
                headers: config.headers || {},
                autoConnect: config.autoConnect ?? true,
                enabled: config.enabled ?? true,
                createdAt: Date.now(),
                updatedAt: Date.now()
            }
            this.mcpServers.push(server)
            this.saveMcpServers()
            return server
        },

        /** 更新 MCP 服务并持久化 */
        updateMcpServer(id: string, patch: Partial<McpServerConfig>): void {
            const server = this.mcpServers.find(s => s.id === id)
            if (!server) return
            Object.assign(server, patch, { updatedAt: Date.now() })
            this.saveMcpServers()
        },

        /** 删除 MCP 服务并持久化（内置服务不可删除，避免浏览器 Agent 工具丢失） */
        removeMcpServer(id: string): void {
            const server = this.mcpServers.find(s => s.id === id)
            if (!server) return
            if (server.builtin) return
            this.mcpServers.splice(this.mcpServers.indexOf(server), 1)
            this.saveMcpServers()
        },

        /** 立即持久化 MCP 服务列表 */
        saveMcpServers() {
            localStorage.setItem('mcpServers', JSON.stringify(this.mcpServers))
        },
        
        async addTab(data: any) {
            // 远程文件：内容由调用方提供（data.content 已含预览内容），不再读本地磁盘
            // 注意：知识库(.kb)跳转已统一由 openFileByMode 处理，addTab 只负责标签操作
            const isRemote = data && data.isRemote === true
            let existIndex = null
            let i = 0
            while (i < this.data.length) {
                if (this.data[i].path == data.path) existIndex = i
                i++;
            }
            if (existIndex == null) {
                const isDataCanvas = !isRemote && String(data.path || '').toLowerCase().endsWith('.data')
                // 图片 / 音视频 / PDF / PPTX 不需要按文本读：安卓上 readText 会把整个文件经
                // 本地服务器拉回来再 TextDecoder 解码（几十 MB → 卡死 / OOM），而各自的
                // 播放器 / 预览器会自己按路径读流。
                const skipTextPreview = shouldSkipTextPreview(data.path)
                // 远程文件内容由调用方提供（data.content 已含预览内容），不再读本地磁盘
                // 数据画布（.data）内容由画布模块自己按路径读取（文件可能十几 MB）：这里仍读一份供「源码编辑」用，但跳过 frontmatter 解析
                const fileContent = isRemote
                    ? (data.content ?? '')
                    : skipTextPreview
                        ? ''
                        : await getPlatform().fs.readText(data.path)
                const attributes = (isRemote || isDataCanvas) ? {} : await getPlatform().fs.readMetadata(data.path)
                // 新标签插入到第一个位置
                this.data.unshift({
                    ...data, // 使用对象展开语法将原始数据的属性展开到新的对象中
                    attributes: attributes, // 添加属性
                    content: fileContent // 添加内容
                })
                this.index = 0
            } else {
                this.index = existIndex
                // 已打开的对象若缺失元数据（如 extension），用传入数据补齐，保证编辑器能识别文件类型
                const target = this.data[existIndex]
                if (target && data.extension && !target.extension) {
                    target.extension = data.extension
                }
                // 再次打开同一文件时，把调用方指定的视图（如右键「打开 → 源码编辑」）写回标签，
                // 标签栏据此恢复上次 / 指定的视图
                if (target && typeof data.view === 'string' && data.view) {
                    target.view = data.view
                }
                // 再次打开同一文件时同步目标页（Markdown 里点内嵌 .drawio 图表 → 定位到那一页）
                if (target && data.page != null && data.page !== '') {
                    target.page = data.page
                }
                // 远程标签：同步 quickPreview / 可编辑标记与最新内容（主机可能已改过文件）
                if (target && data && isRemote) {
                    if (typeof data.quickPreview === 'boolean') target.quickPreview = data.quickPreview
                    if (typeof data.remoteEditable === 'boolean') target.remoteEditable = data.remoteEditable
                    if (typeof data.content === 'string') target.content = data.content
                    if (typeof data.remoteBase64 === 'string') target.remoteBase64 = data.remoteBase64
                    if (typeof data.remoteText === 'string') target.remoteText = data.remoteText
                }
            }
            // 设定打开的路径（远程文件不改变本地工作区路径，也不退出远程目录浏览）
            if (!isRemote && data.type == 'file') {
                this.clearRemoteDir()
                this.path = parentPathOf(data.path);
            } else if (!isRemote) {
                this.clearRemoteDir()
                this.path = data.path
            }
        },

        /**
         * 特殊文件统一调度（**不走文件视图**）：返回 true 表示已经处理完，调用方不要再打开标签 / 窗口。
         *  - .kb  → 知识处理模块
         *  - .task → 独立窗口的「脚手架」专属视图（先做归属校验）
         *  - 可执行 / 压缩包 / 镜像等 → 系统默认应用
         * 注意：本地 .html/.htm **不再**改走内置浏览器——它们和普通文件一样进文件视图 / 标签页，
         * 浏览视图用 iframe 渲染网页、源码编辑改 HTML，这样才符合「文件都在窗口内打开」的统一交互。
         */
        openSpecialFile(data: any): boolean {
            const p = String(data?.path || '')
            if (!p) return true
            const isRemote = data?.isRemote === true
            if (!isRemote && p.toLowerCase().endsWith('.kb')) {
                this.openKbFile(p)
                return true
            }
            if (!isRemote && isTaskFile(p)) {
                void this.openTaskFileWindow(p)
                return true
            }
            const ext = p.substring(p.lastIndexOf('.')).toLowerCase()
            const SYSTEM_OPEN_EXTS = ['.exe', '.msi', '.dll', '.apk', '.dmg', '.deb', '.rpm', '.iso', '.appimage', '.run', '.bin', '.flatpak', '.snap', '.zip', '.rar', '.7z', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.zst']
            if (SYSTEM_OPEN_EXTS.includes(ext)) {
                getPlatform().shell.openWithSystemApp(p)
                return true
            }
            return false
        },

        /**
         * 文件的默认视图：有专属浏览视图的类型用「浏览」，其余（代码 / 未知类型）用「源码编辑」。
         * 与打开文件窗口时的判定保持一致。
         */
        defaultViewForPath(path: string): string {
            const ext = String(path || '').substring(String(path || '').lastIndexOf('.')).toLowerCase()
            const READ_EXTS = [
                '.md', '.html', '.htm', '.docx', '.doc',
                '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.svg', '.webp', '.ico', '.tiff', '.tif',
                '.mp4', '.avi', '.mov', '.wmv', '.flv', '.webm', '.mkv', '.m4v', '.3gp', '.mpg', '.mpeg',
                '.mp3', '.wav', '.flac', '.ogg', '.m4a', '.aac', '.opus', '.wma', '.ape', '.aiff',
                '.pdf', '.xlsx', '.xls', '.excalidraw', '.drawio', '.dio',
                '.flow.yml', '.flow.yaml', '.data', '.mmd', '.mermaid'
            ]
            return READ_EXTS.includes(ext) || isFlowDslPath(path) ? 'read' : 'edit'
        },

        /**
         * 把文件作为「打开标签」加入 store.data，并请求知识管理右侧标签栏切到它。
         * 供知识管理文件树 / 各视图 / 首页右侧栏共用：单窗口交互的落点就是标签页，不再另开窗口。
         * @returns 是否真的加入了一个文件标签（特殊类型如 .kb / .task / .html 返回 false）
         */
        async openFileInTab(data: any, view?: string): Promise<boolean> {
            if (!data || !data.path) return false
            if (this.openSpecialFile(data)) return false
            const isFile = data.type === 'file' || (data.extension != null && data.extension !== '')
            if (!isFile) return false
            const name = String(data.label || data.path).replace(/\\/g, '/').split('/').pop() || String(data.path)
            const dot = name.lastIndexOf('.')
            // 只有调用方**明确**给了视图才写回标签；没给就让文件窗口按文件类型取默认视图，
            // 这样「再次双击同一个文件」不会把用户切到的视图重置回默认。
            const openView = view || data.view || ''
            await this.addTab({
                ...data,
                path: data.path,
                label: data.label || name,
                type: 'file',
                extension: data.extension || (dot >= 0 ? name.substring(dot).toLowerCase() : ''),
                ...(openView ? { view: openView } : {}),
            })
            this.focusFileTab(data.path)
            return true
        },

        /** 请求知识管理把某个已打开的文件标签切到前台（nonce 让同一路径也能再次触发） */
        focusFileTab(path: string) {
            if (!path) return
            this.knowOpenFileRequest = { path, nonce: ++knowFileRequestNonce }
        },

        /**
         * 打开文件：
         *  - **单窗口模式**（安卓 / 网页 / 桌面手动选择）：知识管理里打开到右侧标签页；
         *  - **多窗口模式**（桌面默认）：与历史行为一致，开独立窗口 / 应用内浮层。
         * 特殊类型不走文件视图，见 openSpecialFile。
         */
        openFileByMode(data: any) {
            if (!data || !data.path) return
            if (this.openSpecialFile(data)) return
            const isFile = data.type === 'file' || (data.extension != null && data.extension !== '')
            if (!isFile) return
            const requestedView = String(data.view || '')
            // 单窗口 + 知识管理：文件显示在右侧标签页（可多标签覆盖视图，见 explorer.vue 的标签栏）。
            // 视图交给标签 / 文件窗口自己决定默认值；只有调用方明确指定（右键「打开 → 某视图」）才覆盖。
            if (this.singleWindowMode && this.mainPanel === '知识管理') {
                void this.openFileInTab({ ...data }, requestedView)
                return
            }
            this.openFileWindow({
                path: data.path,
                view: requestedView || this.defaultViewForPath(data.path),
                page: data.page,
            })
        },

        /** 打开知识库(.kb)文件：跳转到知识处理(knowRAG)模块并标记待加载文件 */
        openKbFile(path: string) {
            this.mainPanel = '知识处理'
            this.kbPathToOpen = path
        },

        /**
         * 打开脚手架任务(.task)文件：在独立窗口里用专属「脚手架」视图打开（单文件隔离在一个窗口）。
         * 打开前只读文件头做一次归属校验：已下线脚手架的旧文件、早期的画布文件（需改用 .data）
         * 与无法识别的旧文件给出提示并不打开；已并入 Agent脚手架 的旧脚手架按 pipeline 打开
         * （PipelineScaffold 读取时按特征键自动转换配置）。
         */
        async openTaskFileWindow(path: string) {
            const zh = this.locales !== 'en'
            // 只读文件头片段：结果/日志可能达上百 MB，避免整体读入渲染层（识别所需的键均在 JSON 开头）
            const res = await getPlatform().fs.readTaskFile(path, 262144)
            const content = res && res.success ? String(res.content || '') : ''
            if (content.trim()) {
                // 已下线脚手架的旧任务文件（如 PTC）：给出迁移提示（不再打开）
                const retired = detectRetiredTaskScaffold(content)
                if (retired) {
                    const label = RETIRED_SCAFFOLD_LABELS[retired]
                    ElMessage.warning(zh
                        ? `该任务文件属于已下线的「${label?.labelZh || retired}」脚手架，不再打开；该功能已迁移到主页对话模式的「PTC」`
                        : `This task file belongs to the retired "${label?.labelEn || retired}" scaffold; it no longer opens — the feature moved to the "PTC" chat mode on the Home page`)
                    return
                }
                const key = detectTaskScaffold(content)
                // 无 scaffold 标记、又非占位空文件的旧文件：无法判断归属，不打开
                if (!key && !isEmptyTaskFile(content)) {
                    ElMessage.warning(zh ? '无法识别该任务文件所属脚手架，已取消打开' : 'Unrecognized .task file: cannot tell which scaffold it belongs to')
                    return
                }
                // 「数据画布」已并入知识管理（.data 文件视图）：早期画布文件请改用 .data
                if (key === 'canvas') {
                    ElMessage.warning(zh
                        ? '画布文件已改用 .data 扩展名：请把该文件改名为 .data，再到「知识管理」里打开'
                        : 'Canvas files now use the .data extension: rename this file to .data and open it in Knowledge Management')
                    return
                }
                // 已并入「Agent脚手架」的旧脚手架（批量 / 表格推理 / 文件采集 / 链接采集）：提示后照常打开
                if (key && (MERGED_SCAFFOLD_KEYS as readonly string[]).includes(key)) {
                    const mergedLabel = MERGED_SCAFFOLD_LABELS[key]
                    ElMessage.info(zh
                        ? `该任务文件属于已并入「Agent脚手架」的${mergedLabel ? '「' + mergedLabel.labelZh + '」' : '旧脚手架'}，将自动转换为 Agent脚手架配置打开`
                        : `This task file belongs to the merged${mergedLabel ? ' "' + mergedLabel.labelEn + '"' : ''} scaffold — opening it with the Pipeline and converting automatically`)
                }
            }
            // .task 的专属视图固定在「浏览」位置（文件窗口按扩展名识别为脚手架视图）
            this.openFileWindow({ path, view: 'read' })
        },

        /** 记住某个文件标签当前选择的视图（标签栏切换 / 重新打开时沿用） */
        setFileTabView(filePath: string, view: string) {
            if (!filePath || !view) return
            const tab = this.data.find((d: any) => d && d.path === filePath)
            if (!tab || tab.view === view) return
            tab.view = view
            this.saveConfig()
        },

        /** 根据路径关闭对应的标签页 */
        closeTabByPath(filePath: string) {
            const idx = this.data.findIndex((d: any) => d.path === filePath)
            if (idx === -1) return
            this.data.splice(idx, 1)
            // 调整当前索引
            if (this.data.length === 0) {
                this.index = -1
            } else if (this.index >= this.data.length) {
                this.index = this.data.length - 1
            } else if (this.index > idx) {
                this.index--
            }
            // index 不变的情况：删除的标签在当前索引之后
        },
        
        backPath() {
            // 如果当前路径已经是 root 目录，则不执行任何操作
            if (this.path === this.root || this.path === "") {
                return;
            }

            // 如果当前路径在 root 目录下，则向上一级
            if (this.path.startsWith(this.root)) {
                const parentPath = parentPathOf(this.path);

                // 如果上一级目录是 root 目录，则将路径设置为 root
                if (parentPath === this.root) {
                    this.path = this.root;
                } else {
                    this.path = parentPath;
                }
            } else {
                // 如果当前路径不在 root 目录下，则不执行任何操作
                return;
            }
        },

        // ===== 知识管理全局视图的目录导航（顶部工具栏：后退 / 前进 / 向上 + 面包屑） =====
        /** 进入本地目录（记录导航历史；栈指针位置始终等于 path）；同时退出远程目录浏览 */
        knowEnterDir(dir: string) {
            this.clearRemoteDir()
            const target = String(dir || '')
            if (!target || target === this.path) return
            this.knowNavStack = this.knowNavStack.slice(0, this.knowNavIndex + 1)
            this.knowNavStack.push(target)
            this.knowNavIndex = this.knowNavStack.length - 1
            this.path = target
        },

        /** 进入远程工作区目录：右侧文件视图切到 /fs/list 的远程条目列表 */
        knowEnterRemoteDir(payload: { rootId: string; rel?: string; label?: string } | null) {
            if (!payload?.rootId) return
            const root = this.remoteRoots.find((r: any) => r.id === payload.rootId)
            if (!root) return
            const rel = String(payload.rel || '').replace(/^[/\\]+/, '').replace(/\\/g, '/')
            const label = String(payload.label || rel.split('/').filter(Boolean).pop() || root.name || '')
            const next = { rootId: root.id, rel, label }
            const cur = this.knowRemoteNavStack[this.knowRemoteNavIndex]
            if (cur && cur.rootId === next.rootId && cur.rel === next.rel) {
                this.knowRemoteDir = next
                return
            }
            this.knowRemoteNavStack = this.knowRemoteNavStack.slice(0, this.knowRemoteNavIndex + 1)
            this.knowRemoteNavStack.push(next)
            this.knowRemoteNavIndex = this.knowRemoteNavStack.length - 1
            this.knowRemoteDir = next
        },
        knowRemoteBack() {
            if (this.knowRemoteNavIndex <= 0) return
            this.knowRemoteNavIndex -= 1
            this.knowRemoteDir = this.knowRemoteNavStack[this.knowRemoteNavIndex]
        },
        knowRemoteForward() {
            if (this.knowRemoteNavIndex >= this.knowRemoteNavStack.length - 1) return
            this.knowRemoteNavIndex += 1
            this.knowRemoteDir = this.knowRemoteNavStack[this.knowRemoteNavIndex]
        },
        knowRemoteUp() {
            const dir = this.knowRemoteDir
            if (!dir?.rel) return
            const parts = String(dir.rel).split('/').filter(Boolean)
            parts.pop()
            this.knowEnterRemoteDir({ rootId: dir.rootId, rel: parts.join('/') })
        },
        /** 退出远程目录浏览，回到之前的本地目录 */
        clearRemoteDir() {
            if (!this.knowRemoteDir) return
            this.knowRemoteDir = null
            this.knowRemoteNavStack = []
            this.knowRemoteNavIndex = -1
        },
        knowBack() {
            if (this.knowRemoteDir) { this.knowRemoteBack(); return }
            if (this.knowNavIndex <= 0) return
            this.knowNavIndex -= 1
            this.path = this.knowNavStack[this.knowNavIndex]
        },
        knowForward() {
            if (this.knowRemoteDir) { this.knowRemoteForward(); return }
            if (this.knowNavIndex >= this.knowNavStack.length - 1) return
            this.knowNavIndex += 1
            this.path = this.knowNavStack[this.knowNavIndex]
        },
        knowUp() {
            if (this.knowRemoteDir) { this.knowRemoteUp(); return }
            const p = this.path || this.root
            if (!p) return
            const parent = parentPathOf(p)
            if (parent && parent !== p) this.knowEnterDir(parent)
        },
        /**
         * 外部改动 path（点文件树、打开文件、切换工作区）时把导航历史重置到当前位置。
         * 由顶部工具栏在 path 变化时调用，避免历史栈与真实路径脱节。
         */
        knowSyncNav() {
            const p = this.path || this.root
            if (this.knowNavStack[this.knowNavIndex] === p) return
            this.knowNavStack = p ? [p] : []
            this.knowNavIndex = p ? 0 : -1
        },
        /** 顶部工具栏「刷新」：递增计数，各视图 watch 后重新拉数据 */
        knowRefreshViews() {
            this.knowRefreshTick += 1
        },

        /** 添加工作区：注册到列表并设为当前工作区。返回是否新增（重复路径仅切换当前工作区并返回 false） */
        addRoot(path: string): boolean {
            if (!path) return false
            if (this.roots.includes(path)) {
                this.root = path
                this.path = path
                this.saveConfig()
                this.saveWorkspace()
                return false
            }
            this.roots.push(path)
            this.root = path
            this.path = path
            // 根集合变化：使文件树版本失效（否则主进程缓存仍有效 + 版本一致 → unchanged 快路径，新增根不显示）
            this.treeVersion = -1
            this.saveConfig()
            this.saveWorkspace()
            return true
        },

        /** 移除工作区（仅从列表移除，不删除磁盘文件）；若移除的是当前工作区，则切换为列表第一项 */
        removeRoot(path: string) {
            const idx = this.roots.indexOf(path)
            if (idx === -1) return
            this.roots.splice(idx, 1)
            if (this.root === path) {
                this.root = this.roots[0] || ''
                this.path = this.root
            }
            // 根集合变化：使文件树版本失效（否则剩余根缓存仍有效 + 版本一致 → unchanged 快路径，被删根残留）
            this.treeVersion = -1
            this.saveConfig()
            this.saveWorkspace()
        },

        /** 添加远程工作区 */
        addRemoteRoot(r: import('@/types/collab').RemoteRoot) {
            if (!r || !r.id) return
            const idx = this.remoteRoots.findIndex((x) => x.id === r.id)
            if (idx !== -1) this.remoteRoots[idx] = r
            else this.remoteRoots.push(r)
            this.saveConfig()
            this.saveWorkspace()
        },

        /** 移除远程工作区 */
        removeRemoteRoot(id: string) {
            this.remoteRoots = this.remoteRoots.filter((x) => x.id !== id)
            this.saveConfig()
            this.saveWorkspace()
        },

        /** 切换当前工作区 */
        setActiveRoot(path: string) {
            if (!path || !this.roots.includes(path)) return
            this.clearRemoteDir()
            if (this.root === path) return
            this.root = path
            this.path = path
            this.saveConfig()
            this.saveWorkspace()
        },
        
        /**
         * 选择主窗口右侧显示的视图（单选：切换即替换；重复点当前视图无变化）。
         * 只接受全局视图（GLOBAL_VIEW_KEYS）：文件形式视图由独立窗口按文件类型提供，不进主窗口。
         */
        selectView(str: string) {
            if (!GLOBAL_VIEW_KEYS.includes(str)) return
            if (this.view.length === 1 && this.view[0] === str) return
            this.view = [str]
            this.resize()
            this.saveConfig()
        },
        
        isView(str: string) {
            if (this.view.indexOf(str) == -1) {
                return false
            } else {
                return true
            }
        },
        
        /** 判断主面板导航按钮是否可见（本机隐藏 ∩ 主机给访客的可见清单） */
        isNavVisible(key: string) {
            if (this.lanGuestVisibleNavs && this.lanGuestVisibleNavs.indexOf(key) === -1) return false
            return this.hiddenNavs.indexOf(key) === -1
        },

        /**
         * 判断「非主面板入口」是否可见（默认全部可见）。
         * 目前有 'attention'（待我处理）与 'agent'（浏览器 Agent 的独立窗口入口）。
         */
        isExtraVisible(key: string) {
            if (this.lanGuestVisibleNavs && this.lanGuestVisibleNavs.indexOf(key) === -1) return false
            return this.hiddenExtras.indexOf(key) === -1
        },

        /**
         * 判断插件面板对局域网访客是否可见（只在访客页生效）。
         * 主机按**插件 id**授权（一个插件可能有多个面板）；未配置时不额外限制。
         */
        isGuestPluginPanelVisible(panelKey: string, pluginId: string): boolean {
            if (!this.lanGuestVisiblePlugins) return true
            if (!pluginId) return true
            return this.lanGuestVisiblePlugins.indexOf(pluginId) !== -1
                || this.lanGuestVisiblePlugins.indexOf(panelKey) !== -1
        },

        /** 应用主机 /api/agent/info 返回的可见性（访客页启动与轮询时调用；只接受数组） */
        applyLanGuestVisibility(info: { navs?: unknown; plugins?: unknown } | null) {
            if (!info || typeof info !== 'object') return
            if (Array.isArray(info.navs)) {
                this.lanGuestVisibleNavs = info.navs.filter((x): x is string => typeof x === 'string')
            }
            if (Array.isArray(info.plugins)) {
                const next = info.plugins.filter((x): x is string => typeof x === 'string')
                const changed = (this.lanGuestVisiblePlugins || []).join('\u0000') !== next.join('\u0000')
                this.lanGuestVisiblePlugins = next
                // 主机刚分享 / 取消插件：让渲染层插件运行时重新拉取清单并装载 / 卸载界面半边
                if (changed && this.lanGuestVisiblePlugins) {
                    void import('@/lib/plugin/runtime')
                        .then((m) => m.syncClientPlugins())
                        .catch(() => { /* 插件运行时不可用时忽略 */ })
                }
            }
        },

        /** 非主面板入口 key 的去重与清洗（只留字符串） */
        migrateExtraKeys(list: any): string[] {
            const out: string[] = []
            for (const x of Array.isArray(list) ? list : []) {
                if (typeof x === 'string' && x && out.indexOf(x) === -1) out.push(x)
            }
            return out
        },

        /** 切换非主面板入口的显示/隐藏（设置页「功能 → 导航与模块」） */
        toggleExtra(key: string) {
            const i = this.hiddenExtras.indexOf(key)
            if (i === -1) {
                this.hiddenExtras.push(key)
            } else {
                this.hiddenExtras.splice(i, 1)
            }
            this.saveConfig()
        },

        /**
         * 旧存档导航 key 迁移：已删除的模块（'工作流管理' / '待办管理' / '灵感管理'，
         * 以及 2026-10 起不再是主面板的 'Agent CLI' / 'Agent脚手架'）直接丢弃。
         * 只保留字符串、去重；localStorage 存档与分发的 interface-config.json 共用。
         */
        migrateNavKeys(list: any): string[] {
            const REMOVED = ['工作流管理', '待办管理', '灵感管理', 'Agent CLI', 'Agent脚手架']
            const out: string[] = []
            for (const x of Array.isArray(list) ? list : []) {
                if (typeof x !== 'string') continue
                if (REMOVED.indexOf(x) !== -1) continue
                if (out.indexOf(x) === -1) out.push(x)
            }
            return out
        },
        
        /** 切换主面板导航按钮显示/隐藏（设置页「功能开关」）；若当前面板被隐藏则自动跳到第一个可见面板 */
        toggleNav(key: string) {
            const i = this.hiddenNavs.indexOf(key)
            if (i === -1) {
                this.hiddenNavs.push(key)
            } else {
                this.hiddenNavs.splice(i, 1)
            }
            if (!this.isNavVisible(this.mainPanel)) {
                const first = panelKeys().find(k => this.isNavVisible(k))
                if (first) this.mainPanel = first
            }
            this.saveConfig()
        },
        
        /** 汇总当前界面配置（UI + 标题 + 功能开关 + 视图 + 语言），供根目录文件持久化 */
        gatherInterfaceConfig() {
            return {
                UI: JSON.parse(JSON.stringify(this.UI)),
                customTitle: this.customTitle,
                hiddenNavs: [...this.hiddenNavs],
                hiddenExtras: [...this.hiddenExtras],
                view: [...this.view],
                locales: this.locales,
            }
        },
        
        /** 应用界面配置（来自根目录 interface-config.json） */
        applyInterfaceConfig(cfg: any) {
            if (!cfg || typeof cfg !== 'object') return
            if (cfg.UI && typeof cfg.UI === 'object') {
                this.UI = { ...this.UI, ...cfg.UI }
                // 分发的 interface-config.json 同样可能来自历史版本（theme='浅蓝色'）
                normalizeThemeName(this.UI)
                // 没有窗口壳的环境（安卓 / 网页）无法多窗口：即使分发的配置写了 multi 也按单窗口工作
                if (!hasCapability('window.chrome')) this.UI.windowMode = 'single'
            }
            if (typeof cfg.customTitle === 'string') this.customTitle = cfg.customTitle
            if (Array.isArray(cfg.hiddenNavs)) this.hiddenNavs = this.migrateNavKeys(cfg.hiddenNavs)
            if (Array.isArray(cfg.hiddenExtras)) this.hiddenExtras = this.migrateExtraKeys(cfg.hiddenExtras)
            if (Array.isArray(cfg.view)) {
                // 主窗口一次只显示一个视图（单选）：只取全局视图里的第一个（历史配置可能带文件形式视图）
                const firstGlobal = cfg.view
                    .map((v: any) => (typeof v === 'string' ? normalizeViewName(v) : v))
                    .find((v: any) => GLOBAL_VIEW_KEYS.includes(v))
                this.view = firstGlobal ? [firstGlobal] : [DEFAULT_VIEW]
            }
            if (typeof cfg.locales === 'string') this.locales = cfg.locales
            this.setTheme()
        },
        
        /** 启动时加载根目录界面配置（仅开关开启时生效；开启后界面以该文件为准） */
        async loadRemoteInterfaceConfig() {
            if (!this.interfaceConfigMode) return
            if (!aikmDsh?.interfaceConfig) return
            try {
                const cfg = await aikmDsh.interfaceConfig.load()
                if (cfg) this.applyInterfaceConfig(cfg)
            } catch (e) {
                console.warn('加载根目录界面配置失败:', e)
            }
        },
        
        /** 切换「界面配置随软件分发」开关；开启时把当前界面配置写入软件根目录 */
        async setInterfaceConfigMode(on: boolean) {
            this.interfaceConfigMode = on
            if (on && aikmDsh?.interfaceConfig) {
                const res = await aikmDsh.interfaceConfig.save(this.gatherInterfaceConfig())
                this.saveConfig()
                return res
            }
            this.saveConfig()
            return { success: true, path: '' }
        },
        
        changeTheme() {
            // 内置主题取自 THEMES；自建主题取自 UI.customThemes；旧版 '自定义' 保持当前颜色。
            const builtin = THEMES[this.UI.theme]
            const custom = !builtin
                ? (this.UI.customThemes || []).find((t: CustomTheme) => t.name === this.UI.theme)
                : null
            const t: any = builtin || custom
            if (t) {
                // 用 spread 保留全部 UI 字段（含 customThemes / 后续新增字段），只覆盖颜色与主题名
                this.UI = {
                    ...this.UI,
                    theme: this.UI.theme,
                    backgroundColor: t.backgroundColor,
                    borderColor: t.borderColor,
                    menuColor: t.menuColor,
                    menuActiveColor: t.menuActiveColor,
                    fontColor: t.fontColor,
                    fontActiveColor: t.fontActiveColor,
                }
            }
            this.setTheme()
            // 立刻落盘 + 广播给其它窗口（含主窗口）：
            // 只调 setTheme 只发 notify-theme-change，主窗口不监听该通道（它走 settings-config-changed），
            // 于是主窗口要等设置窗口关闭（onBeforeUnmount 的 saveConfig）才跟着变主题。
            this.saveConfig()
        },

        /** 新增一个自建主题（可带自定义配色；缺省复制当前配色），并立即切换过去 */
        addCustomTheme(name: string, colors?: Partial<CustomTheme>) {
            const clean = String(name || '').trim()
            if (!clean) return false
            if (THEMES[clean] || clean === '自定义') return false
            const list: CustomTheme[] = Array.isArray(this.UI.customThemes) ? this.UI.customThemes : []
            if (list.some((t) => t.name === clean)) return false
            const theme: CustomTheme = {
                name: clean,
                backgroundColor: colors?.backgroundColor || this.UI.backgroundColor,
                borderColor: colors?.borderColor || this.UI.borderColor,
                menuColor: colors?.menuColor || this.UI.menuColor,
                menuActiveColor: colors?.menuActiveColor || this.UI.menuActiveColor,
                fontColor: colors?.fontColor || this.UI.fontColor,
                fontActiveColor: colors?.fontActiveColor || this.UI.fontActiveColor,
            }
            this.UI.customThemes = [...list, theme]
            this.UI.theme = clean
            this.changeTheme()
            return true
        },

        /** 删除自建主题；如果删的是当前主题则回到默认浅蓝 */
        removeCustomTheme(name: string) {
            const list = Array.isArray(this.UI.customThemes) ? this.UI.customThemes : []
            this.UI.customThemes = list.filter((t) => t.name !== name)
            if (this.UI.theme === name) {
                this.UI.theme = '浅蓝'
                this.changeTheme()
            } else {
                this.saveConfig()
            }
        },

        /** 恢复默认主题：删除全部自建主题并切回浅蓝（内置主题不受影响） */
        resetCustomThemes() {
            this.UI.customThemes = []
            this.UI.theme = '浅蓝'
            this.changeTheme()
        },

        /** 把当前颜色写回正在编辑的自建主题（颜色卡改色时调用） */
        syncActiveCustomTheme() {
            const name = String(this.UI.theme || '')
            const list = Array.isArray(this.UI.customThemes) ? this.UI.customThemes : []
            const idx = list.findIndex((t) => t.name === name)
            if (idx < 0) return
            list[idx] = {
                ...list[idx],
                backgroundColor: this.UI.backgroundColor,
                borderColor: this.UI.borderColor,
                menuColor: this.UI.menuColor,
                menuActiveColor: this.UI.menuActiveColor,
                fontColor: this.UI.fontColor,
                fontActiveColor: this.UI.fontActiveColor,
            }
            this.UI.customThemes = [...list]
            this.saveConfig()
        },
        
        setTheme() {
            document.documentElement.style.setProperty("--backgroundColor", this.UI.backgroundColor);
            document.documentElement.style.setProperty("--menuColor", this.UI.menuColor);
            document.documentElement.style.setProperty("--menuActiveColor", this.UI.menuActiveColor);
            document.documentElement.style.setProperty("--fontColor", this.UI.fontColor);
            document.documentElement.style.setProperty("--fontActiveColor", this.UI.fontActiveColor);
            document.documentElement.style.setProperty("--borderColor", this.UI.borderColor);
            // 原生控件（select 下拉、滚动条、日期选择器等）按主题明暗选择配色：
            // 否则深色主题下 select 的箭头/下拉仍是系统浅色，和界面主题不搭。
            const bgHex = String(this.UI.backgroundColor || '').trim()
            const m = /^#([0-9a-f]{6})$/i.exec(bgHex)
            if (m) {
                const n = parseInt(m[1], 16)
                const r = (n >> 16) & 255
                const g = (n >> 8) & 255
                const b = n & 255
                const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
                document.documentElement.style.setProperty('color-scheme', lum < 0.5 ? 'dark' : 'light')
            }
            // 上报主题背景色到主进程，作为新开窗口首帧后备背景（消除加载白屏）
            try { getPlatform().events.emit('theme-background-changed', this.UI.backgroundColor) } catch (e) { /* 无事件总线环境忽略 */ }
            // 广播完整主题 + 语言给其他窗口（任一窗口改主题/语言后，其它窗口立即跟随；
            // 收到广播应用时由 themeBroadcastGuard 抑制，避免循环）
            if (!themeBroadcastGuard) {
                try { getPlatform().events.emit('notify-theme-change', { ui: JSON.parse(JSON.stringify(this.UI)), locales: this.locales }) } catch (e) { /* 无事件总线环境忽略 */ }
            }
        },

        /**
         * 切换界面语言：立即持久化并广播给其它窗口。
         * 语言不在 UI 对象里，必须单独广播：否则设置窗口改语言后，独立文件窗口/浏览器窗口
         * 要等设置窗口关闭（onBeforeUnmount 的 saveConfig）才更新。
         */
        setLocale(v: string) {
            this.locales = v === 'en' ? 'en' : 'zh'
            this.saveConfig()
        },

        /** 应用其他窗口广播的主题/语言（更新 UI 并重设 CSS 变量），不重复上报避免循环 */
        applyThemeFromBroadcast(payload: any) {
            if (!payload || typeof payload !== 'object') return
            // 兼容两种载荷：新格式 { ui, locales }；旧格式（整个对象就是 UI）
            const ui = payload.ui && typeof payload.ui === 'object' ? payload.ui : payload
            const locale = typeof payload.locales === 'string' ? payload.locales : ''
            themeBroadcastGuard = true
            try {
                this.UI = { ...this.UI, ...ui }
                if (locale === 'zh' || locale === 'en') this.locales = locale
                lastBroadcastUiJson = JSON.stringify(this.UI) // 与广播源保持一致，抑制本窗口回传
                lastBroadcastLocale = this.locales
                this.setTheme()
            } finally {
                themeBroadcastGuard = false
            }
        },

        /** 设置是否持久化标签栏（独立文件窗口设 false，避免污染主窗口标签栏） */
        setPersistTabs(v: boolean) {
            persistTabs = v
        },

        /**
         * 设置是否持久化主面板导航 mainPanel（独立窗口设 false）。
         * 独立窗口不维护主窗口导航，写盘会把主窗口的面板覆盖回它打开时的旧值。
         */
        setPersistMainPanel(v: boolean) {
            persistMainPanel = v
        },

        /**
         * 设置是否持久化「工作区」键（独立窗口设 false，见 persistWorkspace）。
         * 独立窗口不维护工作区的日常保存，写盘会把主窗口的工作区覆盖回它打开时的旧值
         * （现象：在设置窗口里改任意配置，主窗口工作区路径被清空）。
         */
        setPersistWorkspace(v: boolean) {
            persistWorkspace = v
        },

        /**
         * 标记本窗口为「设置写盘方」（设置独立窗口调用）：
         * 之后每次 saveConfig 都额外广播 settings-config-changed，通知其它窗口（主窗口）同步配置。
         * 设置窗口是界面/AI/工具等配置的唯一编辑入口，主窗口内存里的配置不会自动感知这些修改。
         */
        setSettingsConfigWriter(v: boolean) {
            settingsConfigWriter = v
        },

        /**
         * 进入 / 退出「临时模型路由」：期间 saveConfig 跳过 AIconfig / customLlmSources 的落盘，
         * 避免聊天请求把会话级来源写成全局默认（见 temporaryLlmRouteDepth 注释）。
         * 成对调用；嵌套调用按深度计数。
         */
        beginTemporaryLlmRoute() {
            temporaryLlmRouteDepth++
        },
        endTemporaryLlmRoute() {
            temporaryLlmRouteDepth = Math.max(0, temporaryLlmRouteDepth - 1)
        },

        /**
         * 同步「设置独立窗口写盘后」的配置（仅主窗口调用）：
         * - UI 合并广播载荷（主题/语言/导航显隐/自定义标题/缩放/布局…）后重设 CSS 变量；
         * - 其余运行态配置（AI 模型来源 / 工具开关 / MCP / Agent 预设等）从 localStorage 重新读取。
         * 标签栏（data/index）与主面板导航（mainPanel）属主窗口自身运行态，设置窗口不维护，重载后原样保留。
         */
        syncConfigFromPeers(ui?: any, locale?: string, aiConfig?: any) {
            const tabs = this.data
            const tabIndex = this.index
            const panel = this.mainPanel // 主窗口当前面板：不能被配置重载带走（否则会跳回 localStorage 里的旧值）
            themeBroadcastGuard = true // 重载期间不向其它窗口回传，避免与设置窗口互相广播
            try {
                if (ui && typeof ui === 'object') this.UI = { ...this.UI, ...ui }
                this.loadConfig()
                // 设置窗口广播的 AI 配置是权威值：直接覆盖内存，避免主窗口之后用旧 AIconfig 回写 localStorage，
                // 导致「设置里改了默认模型来源，重启又变回旧来源」。
                if (aiConfig && typeof aiConfig === 'object') this.AIconfig = aiConfig
                // 广播载荷里的 custom.activeIndex 是设置窗口按「默认来源」导出的（见 projectCustomDefault），
                // 因此这里同步默认值本身；否则主窗口仍按旧默认落盘。
                {
                    const cc = this.AIconfig?.llm?.custom
                    const srcs = Array.isArray(cc?.sources) ? cc.sources : []
                    const src = srcs[typeof cc?.activeIndex === 'number' ? cc.activeIndex : 0]
                    if (src && typeof src.id === 'number') customDefaultSourceId = src.id
                }
                if (locale === 'zh' || locale === 'en') this.locales = locale
                this.data = tabs
                this.index = tabIndex
                this.mainPanel = panel
                // 广播同步完成后，本窗口内存 = 远端最新值：更新三路比较基线，
                // 否则下一次 saveConfig 会把「刚同步进来的值」当成自己的本地修改再写一遍。
                snapshotSharedConfigBase()
                this.setTheme()
            } finally {
                themeBroadcastGuard = false
            }
        },
        
        // TTS函数 - 使用TTS管理器
        tts(text: string) {
            if (!this.ttsManager) {
                this.init();
            }
            this.ttsManager?.play(text);
        },
        
        // 停止TTS
        stopTTS() {
            this.ttsManager?.stop();
        },
        
        // 获取TTS状态
        getTTSState() {
            if (!this.ttsManager) {
                this.init();
            }
            return this.ttsManager?.getTTSState() || {
                isSpeaking: false,
                isPaused: false,
                queueLength: 0,
                type: 'unknown'
            };
        },
        
        // 暂停/恢复TTS
        toggleTTS() {
            if (!this.ttsManager) {
                this.init();
            }
            this.ttsManager?.togglePause();
        },
        
        // 清理TTS资源
        cleanupTTSResources() {
            // 清理所有blob URL
            document.querySelectorAll('audio[src^="blob:"]').forEach(audio => {
                try {
                    const audioElement = audio as HTMLAudioElement;
                    audioElement.pause();
                    audioElement.src = '';
                } catch (error) {
                    console.error("清理音频资源时出错:", error);
                }
            });
        },
        
        // 更新TTS配置
        updateTTSConfig(config: any) {
            this.AIconfig.tts = { ...this.AIconfig.tts, ...config };
            if (this.ttsManager) {
                this.ttsManager.updateConfig(this.AIconfig.tts);
            }
        },
        
        // 测试Qwen3-TTS连接（本地：探测接口类型；GPUStack：拉模型列表 + 音色列表）
        async testQwen3TTSConnection(): Promise<{
            success: boolean;
            message: string;
            details?: any;
        }> {
            if (!this.ttsManager) {
                this.init();
            }
            // 手动测试 = 重新探测一次（清掉 60s 的接口缓存），否则刚启动服务还会读到旧结论
            resetQwen3Cache();

            try {
                const result = await this.ttsManager?.testQwen3TTSConnection() || { 
                    success: false, 
                    message: 'TTS管理器未初始化' 
                };
                
                const q = this.AIconfig.tts.qwen3
                // 根据结果中的 success 字段设置连接状态
                q.connected = result.success;
                const transport = result.details?.transport
                if (transport === 'gradio' || transport === 'api' || transport === 'gpustack') {
                    q.transport = transport;
                }
                // GPUStack：把这次拿到的模型 / 音色写回配置，下拉框立刻有值
                if (q.deploy === 'gpustack' && q.gpustack) {
                    const gs = q.gpustack
                    gs.connected = result.success
                    if (Array.isArray(result.details?.models)) gs.availableModels = result.details.models
                    if (Array.isArray(result.details?.voices)) {
                        gs.availableVoices = result.details.voices
                        if (!gs.voice && result.details.voices.length) gs.voice = result.details.voices[0]
                    }
                    if (!gs.model && result.details?.model) gs.model = result.details.model
                    if (result.success) this.saveConfig()
                }
                
                return result;
            } catch (error) {
                console.error("测试Qwen3-TTS连接失败:", error);
                this.AIconfig.tts.qwen3.connected = false;
                return {
                    success: false,
                    message: `测试连接失败: ${error instanceof Error ? error.message : String(error)}`
                };
            }
        },

        // 拉取 GPUStack 上的模型列表（GPUStack 通常同时部署了大模型，TTS 模型排在最前并自动选中）
        async loadGpuStackModels(): Promise<{
            success: boolean;
            message: string;
            models?: string[];
        }> {
            const q = this.AIconfig.tts.qwen3
            const gs: any = q?.gpustack
            if (!gs) return { success: false, message: 'GPUStack 配置缺失，请重新打开设置页' }
            if (!String(gs.url || '').trim()) {
                return { success: false, message: '请先填写 GPUStack 服务地址（形如 http://192.168.1.10:8080）' }
            }
            if (gs.loadingModels) return { success: false, message: '正在获取模型列表…' }
            gs.loadingModels = true
            gs.modelsError = ''
            try {
                const res = await gpustackListModels({ base: gs.url, apiKey: gs.apiKey })
                // 语音模型（名字里带 tts / speech / voice / audio）排前面，方便一眼找到
                const ttsLike = res.items.filter(id => /tts|speech|voice|audio/i.test(id))
                const rest = res.items.filter(id => !ttsLike.includes(id))
                gs.availableModels = [...ttsLike, ...rest]
                if (!gs.model) {
                    if (ttsLike.length) gs.model = ttsLike[0]
                    else if (res.items.length === 1) gs.model = res.items[0]
                }
                gs.connected = true
                q.connected = true
                q.transport = 'gpustack'
                this.saveConfig()
                return {
                    success: true,
                    message: res.items.length
                        ? `已获取 ${res.items.length} 个模型${gs.model ? `（当前：${gs.model}）` : ''}`
                        : '服务端没有已部署的模型',
                    models: gs.availableModels,
                }
            } catch (error: any) {
                const msg = error?.message || String(error)
                gs.modelsError = msg
                gs.connected = false
                return { success: false, message: msg }
            } finally {
                gs.loadingModels = false
            }
        },

        // 拉取 Qwen3-TTS 音色列表（本地走 Gradio /update_voices；GPUStack 走 /audio/voices，失败可手动填）
        async loadQwen3TTSVoices(): Promise<{
            success: boolean;
            message: string;
            voices?: string[];
        }> {
            const q = this.AIconfig.tts.qwen3;
            if (q.deploy === 'gpustack') return this.loadGpuStackVoices();
            if (q.voicesLoading) return { success: false, message: '正在获取音色列表…' };
            q.voicesLoading = true;
            q.voicesError = '';
            try {
                const res = await qwen3ListVoices({
                    base: this.AIconfig.tts.url || '',
                    protocol: q.protocol,
                });
                const voices = res.voices.filter(v => v && v !== QWEN3_REFERENCE_VOICE);
                q.available_voices = voices;
                q.connected = true;
                // 当前音色不在列表里（或还没选）→ 自动落到第一个，避免播放时才报错
                if (!this.AIconfig.tts.voice || !voices.includes(this.AIconfig.tts.voice)) {
                    if (voices.length) this.AIconfig.tts.voice = voices[0];
                }
                this.saveConfig();
                return {
                    success: true,
                    message: voices.length
                        ? `已获取 ${voices.length} 个音色`
                        : '服务端没有可用音色（请在网页服务的「音色列表」里添加音色）',
                    voices,
                };
            } catch (error: any) {
                const msg = error?.message || String(error);
                q.voicesError = msg;
                q.connected = false;
                return { success: false, message: msg };
            } finally {
                q.voicesLoading = false;
            }
        },

        // GPUStack 的音色列表（部分后端没有这个接口：失败时提示可直接手填音色名）
        async loadGpuStackVoices(): Promise<{
            success: boolean;
            message: string;
            voices?: string[];
        }> {
            const q = this.AIconfig.tts.qwen3
            const gs: any = q?.gpustack
            if (!gs) return { success: false, message: 'GPUStack 配置缺失，请重新打开设置页' }
            if (!String(gs.url || '').trim()) {
                return { success: false, message: '请先填写 GPUStack 服务地址（形如 http://192.168.1.10:8080）' }
            }
            if (gs.loadingVoices) return { success: false, message: '正在获取音色列表…' }
            gs.loadingVoices = true
            gs.voicesError = ''
            try {
                const res = await gpustackListVoices({ base: gs.url, apiKey: gs.apiKey, model: gs.model })
                gs.availableVoices = res.items
                // 当前音色不在列表里（或还没选）→ 自动落到第一个
                if (!gs.voice || !res.items.includes(gs.voice)) gs.voice = res.items[0] || gs.voice || ''
                gs.connected = true
                q.connected = true
                this.saveConfig()
                return { success: true, message: `已获取 ${res.items.length} 个音色`, voices: res.items }
            } catch (error: any) {
                const msg = error?.message || String(error)
                gs.voicesError = msg
                return { success: false, message: msg }
            } finally {
                gs.loadingVoices = false
            }
        },

        // 更新 Qwen3-TTS 选项（语言 / 模型 / 分段 / 并行批次 / 协议…）并同步到 TTS 管理器、落盘
        updateQwen3TTS(patch: Record<string, any>) {
            this.AIconfig.tts.qwen3 = { ...this.AIconfig.tts.qwen3, ...patch };
            if (patch && 'speed' in patch) this.AIconfig.tts.rate = this.AIconfig.tts.qwen3.speed;
            if (this.ttsManager) {
                this.ttsManager.updateConfig(this.AIconfig.tts);
            }
            this.saveConfig();
        },

        // ============ 本地 Python 应用（Qwen3-TTS / Qwen-Image-Edit）的启动 / 停止 ============
        // 两者都是独立安装的 Python 程序，主进程按「安装目录」拉起（等价于手动双击各自的 bat）。
        // 只停本应用启动的进程；端口上已有别人开的服务时直接沿用，不抢占。

        // 启动指定应用（id: 'qwen3tts' | 'qwenImage'）
        async startPythonAppService(id: 'qwen3tts' | 'qwenImage', silent = false): Promise<{ success: boolean; message: string }> {
            const cfg: any = id === 'qwen3tts' ? this.AIconfig.tts.qwen3 : this.AIconfig.image;
            const label = id === 'qwen3tts' ? 'Qwen3-TTS' : 'Qwen-Image-Edit';
            const dir = String(cfg?.installDir || '').trim();
            if (!dir) return { success: false, message: `请先设置 ${label} 的安装目录（含 py312 与 app.py）` };
            const api = getPlatform().host.pythonApps?.[id];
            if (!api) {
                return { success: false, message: '仅桌面版可以启动本地服务；手机 / 网页请用服务地址连接已在运行的服务' };
            }
            cfg.serviceError = '';
            try {
                const check = await api.check(dir);
                if (!check?.ok) {
                    cfg.serviceError = check?.error || '目录校验失败';
                    cfg.serviceRunning = false;
                    return { success: false, message: cfg.serviceError };
                }
                const res = await api.start(dir);
                if (!res?.ok) {
                    cfg.serviceError = res?.error || '启动失败';
                    cfg.serviceRunning = false;
                    return { success: false, message: cfg.serviceError };
                }
                // external = 端口上已有别人启动的服务，本应用没有子进程可管
                cfg.serviceRunning = !res.external;
                const message = res.external
                    ? `检测到已有 ${label} 服务在运行（不是本应用启动的），直接沿用`
                    : (res.alreadyRunning
                        ? '服务已在本应用内运行'
                        : `服务已启动（PID ${res.pid ?? '-'}），正在加载模型…`);
                if (!silent) ElMessage.success(message);
                return { success: true, message };
            } catch (error: any) {
                cfg.serviceError = error?.message || String(error);
                cfg.serviceRunning = false;
                return { success: false, message: cfg.serviceError };
            }
        },

        // 停止指定应用（只停本应用启动的那个进程）
        async stopPythonAppService(id: 'qwen3tts' | 'qwenImage', silent = false): Promise<{ success: boolean; message: string }> {
            const cfg: any = id === 'qwen3tts' ? this.AIconfig.tts.qwen3 : this.AIconfig.image;
            const label = id === 'qwen3tts' ? 'Qwen3-TTS' : 'Qwen-Image-Edit';
            const api = getPlatform().host.pythonApps?.[id];
            if (!api) return { success: false, message: '当前环境不支持停止本地服务' };
            try {
                const res = await api.stop();
                cfg.serviceRunning = false;
                if (!res?.ok) {
                    const msg = res?.error || '停止失败';
                    cfg.serviceError = msg;
                    return { success: false, message: msg };
                }
                cfg.serviceError = '';
                if (!silent) ElMessage.success(`已停止 ${label} 服务`);
                return { success: true, message: '已停止' };
            } catch (error: any) {
                const msg = error?.message || String(error);
                cfg.serviceError = msg;
                return { success: false, message: msg };
            }
        },

        // 刷新运行状态（设置页打开 / 轮询用）
        async refreshPythonAppStatus(id: 'qwen3tts' | 'qwenImage') {
            const cfg: any = id === 'qwen3tts' ? this.AIconfig.tts.qwen3 : this.AIconfig.image;
            const api = getPlatform().host.pythonApps?.[id];
            if (!api?.status) return null;
            try {
                const st = await api.status();
                cfg.serviceRunning = !!st?.running;
                return st;
            } catch {
                return null;
            }
        },

        // 应用启动时：勾了「随软件启动」且填了安装目录 → 静默拉起
        async ensurePythonAppReady(id: 'qwen3tts' | 'qwenImage'): Promise<void> {
            const cfg: any = id === 'qwen3tts' ? this.AIconfig.tts : this.AIconfig.image;
            const target: any = id === 'qwen3tts' ? cfg.qwen3 : cfg;
            // Qwen3-TTS 只在「当前语音类型 = Qwen3-TTS」时才自动拉起；GPUStack 模式没有本地服务可拉
            if (id === 'qwen3tts' && cfg.type !== 'Qwen3-TTS') return;
            if (id === 'qwen3tts' && target?.deploy === 'gpustack') return;
            if (!target?.autoStart || !String(target.installDir || '').trim()) return;
            const api = getPlatform().host.pythonApps?.[id];
            if (!api?.status) return;
            try {
                const st = await api.status();
                if (st?.running) {
                    target.serviceRunning = true;
                    return;
                }
            } catch { /* 下面继续尝试启动 */ }
            await this.startPythonAppService(id, true);
        },

        // ---- 兼容旧调用名（TTS 设置页 / App 启动用） ----
        startQwen3Service(silent = false) {
            return this.startPythonAppService('qwen3tts', silent);
        },
        stopQwen3Service(silent = false) {
            return this.stopPythonAppService('qwen3tts', silent);
        },
        refreshQwen3ServiceStatus() {
            return this.refreshPythonAppStatus('qwen3tts');
        },
        ensureQwen3ServiceReady() {
            return this.ensurePythonAppReady('qwen3tts');
        },

        // 设置Qwen3-TTS URL
        setQwen3TTSUrl(url: string) {
            this.AIconfig.tts.url = url;
            if (this.ttsManager) {
                this.ttsManager.updateConfig(this.AIconfig.tts);
            }
        },
        
        // 设置Qwen3-TTS声音
        setQwen3TTSVoice(voice: string) {
            this.AIconfig.tts.voice = voice;
            if (this.ttsManager) {
                this.ttsManager.updateConfig(this.AIconfig.tts);
            }
        },
        
        // 设置Qwen3-TTS语速
        setQwen3TTSSpeed(speed: number) {
            this.AIconfig.tts.qwen3.speed = speed;
            this.AIconfig.tts.rate = speed; // 同时更新通用语速设置
            if (this.ttsManager) {
                this.ttsManager.updateConfig(this.AIconfig.tts);
            }
        },
        
        // 设置Qwen3-TTS音调
        setQwen3TTSPitch(pitch: number) {
            this.AIconfig.tts.qwen3.pitch = pitch;
            this.AIconfig.tts.pitch = pitch; // 同时更新通用音调设置
            if (this.ttsManager) {
                this.ttsManager.updateConfig(this.AIconfig.tts);
            }
        },
        
        // 更新本地 ONNX TTS（Kokoro / Piper）配置并同步到 TTS 管理器
        updateOnnxTTS(config: Partial<any>) {
            this.AIconfig.tts.onnx = { ...this.AIconfig.tts.onnx, ...config };
            if (this.ttsManager) {
                this.ttsManager.updateConfig(this.AIconfig.tts);
            }
            this.saveConfig();
        },

        // 更新生图配置（服务地址 / 模型类型 / 尺寸 / 步数 / Lora / token…）
        updateImageConfig(patch: Record<string, any>) {
            this.AIconfig.image = { ...this.AIconfig.image, ...patch };
            this.saveConfig();
        },

        // 测试生图服务：读服务端 /config + /info，回填版本号与连接状态
        async testImageService(): Promise<{ success: boolean; message: string; version?: string }> {
            const base = String(this.AIconfig.image?.url || '').trim();
            if (!base) return { success: false, message: '未配置生图服务地址' };
            try {
                const info = await qwenImageInfo(base, true);
                this.AIconfig.image.connected = true;
                this.AIconfig.image.version = info.version;
                this.saveConfig();
                return {
                    success: true,
                    message: `连接成功 · Gradio ${info.version || '?'} · ${info.params.length} 个生成参数`,
                    version: info.version,
                };
            } catch (error: any) {
                this.AIconfig.image.connected = false;
                return { success: false, message: error?.message || String(error) };
            }
        },

        // 加载本地 ONNX TTS 模型（预建实例，返回模型信息）
        async loadOnnxTTS(): Promise<{ success: boolean; message: string; info?: any }> {
            const onnx = this.AIconfig.tts.onnx;
            if (!onnx?.modelDir) {
                return { success: false, message: '未设置模型目录' };
            }
            onnx.loading = true;
            onnx.error = '';
            try {
                if (!hasCapability('host.tts')) {
                    return { success: false, message: '当前环境不提供本地语音合成的模型加载' };
                }
                const info = await getPlatform().host.tts.load({
                    engine: this.AIconfig.tts.type,
                    modelDir: onnx.modelDir,
                    lang: onnx.lang,
                });
                onnx.modelLoaded = true;
                onnx.sampleRate = info?.sampleRate || 0;
                onnx.numSpeakers = info?.numSpeakers || 0;
                return {
                    success: true,
                    message: `模型加载成功（${onnx.numSpeakers} 个音色，${onnx.sampleRate}Hz）`,
                    info,
                };
            } catch (error: any) {
                onnx.modelLoaded = false;
                onnx.error = error?.message || String(error);
                return { success: false, message: onnx.error };
            } finally {
                onnx.loading = false;
            }
        },

        // 测试合成一段本地 ONNX 语音
        testOnnxTTS(): { success: boolean; message: string } {
            const text = this.locales === 'zh' ? '这是一个本地语音合成测试。' : 'This is a local TTS test.';
            this.tts(text);
            return { success: true, message: '已开始合成' };
        },
        
        // 获取AI配置
        // 确保当前 LLM 配置可用（尤其 ollama 本地模型，模型名不固定）：
        // model 为空时自动从 available_models 回填第一个真实模型；列表也为空则刷新探测一次。
        // 各页面发送/运行前调用，避免读到空 model 而报 "model not found" / "请先在AI配置中选择一个Ollama模型"。
        async ensureLlmReady() {
            const llm = this.AIconfig.llm
            if (!llm) return
            // 仅 ollama 需要自愈：本地模型名不固定；其余 provider 默认 model 云端真实存在
            if (String(llm.type || '').toLowerCase() !== 'ollama') return
            const ollama = llm.ollama
            if (!ollama) return
            if (ollama.model) return
            // 已有可用列表：直接选第一个，无需网络请求
            if (Array.isArray(ollama.available_models) && ollama.available_models.length > 0) {
                ollama.model = ollama.available_models[0]
                this.saveConfig()
                return
            }
            // 列表也为空：刷新一次（getAIconfig 会拉取并自动选第一个可用模型）
            await this.getAIconfig()
        },

        /**
         * 把当前（或指定索引）的自定义来源登记为「默认来源」——**唯一**允许改默认值的入口，
         * 由设置页「设为默认」、删除来源、新手引导等显式动作调用。
         * 请求路由请用 applyCustomSourceIndex()：那条路径只改运行时状态，不会动这份默认值。
         */
        markCustomSourceAsDefault(index?: number) {
            const c = this.AIconfig?.llm?.custom
            const srcs = Array.isArray(c?.sources) ? c.sources : []
            if (srcs.length === 0) { customDefaultSourceId = null; return }
            const idx = (typeof index === 'number' && index >= 0 && index < srcs.length)
                ? index
                : ((typeof c.activeIndex === 'number' && c.activeIndex >= 0 && c.activeIndex < srcs.length) ? c.activeIndex : 0)
            const src = srcs[idx]
            customDefaultSourceId = (src && typeof src.id === 'number') ? src.id : null
        },

        /** 默认自定义来源的索引（只读；索引由 id 现算，来源增删后不会漂） */
        customDefaultIndex(): number {
            return customDefaultIndexOf(this.AIconfig?.llm?.custom)
        },

        /**
         * 把某个自定义来源（默认当前激活）同步到扁平 custom。
         * home 按聊天绑定的自定义来源路由/测试时用：先 apply 聊天绑定的索引，
         * 请求结束后由调用方恢复设置页当前激活来源。
         *
         * ⚠️ 这里改的 activeIndex / 扁平字段是**运行时路由状态**，默认来源另由
         * markCustomSourceAsDefault() 持有，落盘时按那份默认值导出（见 projectCustomDefault），
         * 所以请求中途保存不会把临时来源写成默认。
         */
        applyCustomSourceIndex(index?: number) {
            const c = this.AIconfig?.llm?.custom
            if (!c || !Array.isArray(c.sources) || c.sources.length === 0) return
            const idx = (typeof index === 'number' && index >= 0 && index < c.sources.length)
                ? index
                : (typeof c.activeIndex === 'number' ? c.activeIndex : 0)
            const src = c.sources[idx]
            if (!src) return
            c.activeIndex = idx
            c.name = src.name || ''
            c.api_url = src.api_url || ''
            c.api_key = src.api_key || ''
            c.apiKeyRef = src.apiKeyRef || ''
            c.model = src.model || ''
            c.embed_model = src.embed_model || ''
            c.available_models = Array.isArray(src.available_models) ? src.available_models : []
        },

        /** 从 localStorage 重新加载 AIconfig（独立窗口/新模块打开时同步最新模型来源配置，避免用旧来源导致请求 URL 无效） */
        refreshAIconfigFromStorage() {
            const raw = localStorage.getItem('AIconfig')
            if (!raw) return
            try {
                const savedConfig = JSON.parse(raw)
                if (!savedConfig?.llm) return
                // 合并默认配置，确保结构完整（与 loadConfig 一致）
                this.AIconfig = {
                    ...this.AIconfig,
                    ...savedConfig,
                    llm: { ...this.AIconfig.llm, ...savedConfig.llm },
                    tts: { ...this.AIconfig.tts, ...savedConfig.tts },
                    asr: savedConfig.asr ? { ...this.AIconfig.asr, ...savedConfig.asr } : this.AIconfig.asr,
                    chatModes: {
                        ...(this.AIconfig as any).chatModes,
                        ...(savedConfig.chatModes || {}),
                    },
                }
                // 迁移（与 loadConfig 一致）：Qwen3-ASR 网页服务参数补全（asr 浅合并会整体覆盖 qwen3）
                if (this.AIconfig.asr?.qwen3 && DEFAULT_AIconfig?.asr?.qwen3) {
                    this.AIconfig.asr.qwen3 = { ...DEFAULT_AIconfig.asr.qwen3, ...this.AIconfig.asr.qwen3 }
                }
                // 迁移（与 loadConfig 一致）：Qwen3-TTS 参数补全（tts 浅合并会整体覆盖 qwen3）
                if (this.AIconfig.tts?.qwen3 && DEFAULT_AIconfig?.tts?.qwen3) {
                    const qwen3Old: any = this.AIconfig.tts.qwen3
                    const merged: any = { ...DEFAULT_AIconfig.tts.qwen3, ...qwen3Old }
                    merged.lang = normalizeQwen3Lang(qwen3Old?.lang ?? this.AIconfig.tts.language)
                    merged.gpustack = { ...DEFAULT_AIconfig.tts.qwen3.gpustack, ...(qwen3Old?.gpustack || {}) }
                    merged.deploy = qwen3Old?.deploy === 'gpustack' ? 'gpustack' : 'local'
                    delete merged.voices_url
                    this.AIconfig.tts.qwen3 = merged
                }
                // 迁移（与 loadConfig 一致）：生图配置补全
                if (DEFAULT_AIconfig?.image) {
                    this.AIconfig.image = { ...DEFAULT_AIconfig.image, ...(this.AIconfig.image || {}) }
                }
                // 迁移（与 loadConfig 一致）：think 布尔值 → 推理强度档位字符串；清理已废弃的 Responses 联网搜索配置
                if (typeof this.AIconfig.llm.think !== 'string') {
                    this.AIconfig.llm.think = this.AIconfig.llm.think ? 'high' : 'none'
                }
                {
                    const dsr: any = this.AIconfig.llm.deepseekResponses
                    if (dsr) {
                        delete dsr.web_search
                        delete dsr.web_search_force
                        if (!dsr.model || dsr.model === 'deepseek-v4-flash') dsr.model = 'deepseek-flash'
                    }
                }
                // 迁移（与 loadConfig 一致）：DeepSeek 两来源 → 单来源 + api_style
                if (migrateDeepSeekMerge(this.AIconfig.llm)) this.saveConfig()
                const customLlm = this.AIconfig.llm.custom
                // 多自定义来源：播种 / activeIndex 校验 / 独立存档恢复 / 扁平对齐（与 loadConfig 一致）
                if (customLlm && (!Array.isArray(customLlm.sources) || customLlm.sources.length === 0)) {
                    customLlm.sources = [{
                        id: 1,
                        name: customLlm.name || 'Custom',
                        api_url: customLlm.api_url || '',
                        api_key: customLlm.api_key || '',
                        apiKeyRef: customLlm.apiKeyRef || '',
                        model: customLlm.model || '',
                        embed_model: customLlm.embed_model || '',
                        available_models: Array.isArray(customLlm.available_models) ? customLlm.available_models : [],
                    }]
                }
                if (customLlm && (typeof customLlm.activeIndex !== 'number' ||
                    customLlm.activeIndex < 0 || customLlm.activeIndex >= (customLlm.sources || []).length)) {
                    customLlm.activeIndex = 0
                }
                try {
                    const rawCustom = localStorage.getItem('customLlmSources')
                    if (rawCustom) {
                        const sc = JSON.parse(rawCustom)
                        const cc = this.AIconfig?.llm?.custom
                        if (cc && Array.isArray(sc?.sources) && sc.sources.length > 0) {
                            cc.sources = sc.sources
                            const defId = typeof sc.defaultSourceId === 'number' ? sc.defaultSourceId : null
                            const byId = defId === null ? -1 : cc.sources.findIndex((s: any) => s && s.id === defId)
                            cc.activeIndex = byId >= 0
                                ? byId
                                : ((typeof sc.activeIndex === 'number' && sc.activeIndex >= 0 && sc.activeIndex < sc.sources.length)
                                    ? sc.activeIndex : 0)
                            const defSrc = cc.sources[cc.activeIndex]
                            customDefaultSourceId = (defSrc && typeof defSrc.id === 'number') ? defSrc.id : null
                            cc.name = sc.name || ''
                            cc.api_url = sc.api_url || ''
                            cc.api_key = sc.api_key || ''
                            cc.apiKeyRef = sc.apiKeyRef || ''
                            cc.model = sc.model || ''
                            cc.embed_model = sc.embed_model || ''
                            cc.available_models = Array.isArray(sc.available_models) ? sc.available_models : []
                        }
                    }
                } catch (e) { /* 独立存档缺失/损坏则回退 AIconfig */ }
                // 扁平字段与激活来源对齐（防止临时值污染，保证自定义推理等使用激活来源）
                try { this.applyCustomSourceIndex() } catch (e) { /* 忽略 */ }
                // 迁移（上下文窗口上限）：与 loadConfig 一致，全局单值 → 来源级
                if (migrateLegacyContextWindow(this.AIconfig.llm)) this.saveConfig()
                // 来源可能已变化：连接状态未知，置 false 让 sendToAI 用新来源重新检测
                this.AIconfig.llm.online = false
            } catch (e) {
                console.error('[AIconfig] 刷新失败:', e)
            }
        },

        /** 来源是否被禁用：内置传 type key；自定义传 customId */
        isLlmSourceDisabled(key: string, customId?: number): boolean {
            if (customId !== undefined && (this.llmDisabledSources || []).includes(`custom:${customId}`)) return true
            return (this.llmDisabledSources || []).includes(key)
        },
        /** 切换来源启停：内置传 type key；自定义传 customId */
        toggleLlmSource(key: string, customId?: number) {
            const id = customId !== undefined ? `custom:${customId}` : key
            const arr = this.llmDisabledSources || []
            const i = arr.indexOf(id)
            if (i >= 0) arr.splice(i, 1)
            else arr.push(id)
            this.saveConfig()
        },
        /** 是否存在已启用的自定义来源（决定是否展示 custom 类型选项） */
        hasEnabledCustomSource(): boolean {
            const c = this.AIconfig?.llm?.custom
            const sources = Array.isArray(c?.sources) ? c.sources : []
            return sources.some((s: any) => !(this.llmDisabledSources || []).includes(`custom:${s?.id}`))
        },

        async getAIconfig(typeOverride?: string) {
            const llmConfig = this.AIconfig.llm;
            // typeOverride：连接检测/刷新等场景按指定来源探测，不修改全局 llm.type，
            // 避免并发保存把临时类型（如 ollama）写进存档导致重启后来源回退
            const type = typeOverride || llmConfig.type;

            switch (type) {
                case 'ollama':
                    // 保存当前选中的模型
                    const currentModel = llmConfig.ollama.model;
                    const currentUrl = llmConfig.ollama.model_url;
                    
                    // 从localStorage获取保存的模型（始终执行，不判断currentModel是否为空）；
                    // 注意：不要求 saved type===ollama——全局类型切到 custom 后，ollama 模型选择也应记住
                    let savedModel = null;
                    try {
                        const savedConfig = localStorage.getItem('AIconfig');
                        if (savedConfig) {
                            const parsed = JSON.parse(savedConfig);
                            if (parsed.llm?.ollama?.model) {
                                savedModel = parsed.llm.ollama.model;
                            }
                        }
                    } catch (e) {
                        console.error('从localStorage读取模型失败:', e);
                    }
                    
                    const ollamaResult = await AIUtils.checkOllamaConnection(llmConfig.ollama);
                    // 探测失败（IPC 异常返回 null）时按离线处理并保留原模型列表，不中断整个配置加载
                    this.AIconfig.llm.online = !!ollamaResult?.online;
                    if (Array.isArray(ollamaResult?.available_models)) {
                        this.AIconfig.llm.ollama.available_models = ollamaResult.available_models;
                    }
                    
                    // 决定要恢复哪个模型（优先级）：
                    // 1) 当前内存已选模型 → 保持不变（即使不在最新列表也不跳成最新模型）
                    // 2) 未选时 → 用 localStorage 保存的模型（跨会话记忆，不依赖当时的全局来源类型）
                    // 3) 都为空 → 保持原值，不自动跳到最新（发送前由 ensureLlmReady 兜底自动回填）
                    const alreadySelected = String(currentModel || '').trim();
                    const available = ollamaResult?.available_models || [];
                    if (alreadySelected) {
                        // 已选模型保持不变，不覆盖
                    } else if (savedModel && available.includes(savedModel)) {
                        this.AIconfig.llm.ollama.model = savedModel;
                    } else if (ollamaResult?.model) {
                        // ollama 离线/拉取失败：保留探测返回的模型（不误清空）
                        this.AIconfig.llm.ollama.model = ollamaResult.model;
                    }
                    // 未选且无保存模型：保持原值，不自动跳到最新（发送前由 ensureLlmReady 兜底自动回填）
                    // 拉取失败且无任何模型时保持原值（不强制置空，避免丢失用户已配置的模型）
                    
                    // 恢复URL（防止被覆盖）
                    if (currentUrl) {
                        this.AIconfig.llm.ollama.model_url = currentUrl;
                    }
                    // 注意：此处不再内部 saveConfig——getAIconfig 也用于 home 连接检测等临时切换场景，
                    // 内部保存会把临时 type 写进 localStorage（导致重启后来源被粘成 ollama）。
                    // 需要持久化的调用方（refreshOllamaModels 等）会在调用后自行 saveConfig。
                    break;
                case 'lmstudio':
                    const lmstudioResult = await AIUtils.checkLMStudioConnection({
                        base_url: llmConfig.lmstudio.base_url,
                        model: llmConfig.lmstudio.model
                    });
                    this.AIconfig.llm.online = !!lmstudioResult?.online;
                    if (Array.isArray(lmstudioResult?.available_models)) {
                        this.AIconfig.llm.lmstudio.available_models = lmstudioResult.available_models;
                    }
                    if (lmstudioResult?.model) {
                        this.AIconfig.llm.lmstudio.model = lmstudioResult.model;
                    }
                    break;
                case 'openai':
                    const openaiCheckCfg = { ...llmConfig.openai, api_key: (await this.resolveApiKey(llmConfig.openai)) || llmConfig.openai.api_key };
                    const openaiResult = await AIUtils.checkOpenAIConnection(openaiCheckCfg);
                    this.AIconfig.llm.online = !!openaiResult?.online;
                    if (Array.isArray(openaiResult?.available_models)) {
                        this.AIconfig.llm.openai.available_models = openaiResult.available_models;
                    }
                    break;

                case 'custom': {
                    const customCheckCfg = { ...llmConfig.custom, api_key: (await this.resolveApiKey(llmConfig.custom)) || llmConfig.custom.api_key };
                    const customResult = await AIUtils.checkCustomConnection(customCheckCfg);
                    this.AIconfig.llm.online = !!customResult?.online;
                    // 拉取失败（空列表/瞬断）时保留已存在的模型列表，避免把已选下拉打回手填
                    const fetched = Array.isArray(customResult?.available_models) ? customResult.available_models : [];
                    if (fetched.length > 0) {
                        this.AIconfig.llm.custom.available_models = fetched;
                    }
                    // 已选模型不在列表时保留（不覆盖用户手填）；列表为空也保持原值
                    break;
                }

                case 'deepseek':
                case 'deepseek-responses': {
                    // 单来源：按当前接口样式探测（Chat 走 /models，Responses 走 Responses 探测），
                    // 模型列表回填到该样式自己的配置块（两种样式的模型各记一份）
                    const dsStyle = deepSeekStyleOf(type, llmConfig.deepseek);
                    const dsCfg = deepSeekConfig(llmConfig);
                    const dsCheckCfg = { ...dsCfg, api_key: (await this.resolveApiKey(dsCfg)) || dsCfg.api_key };
                    const dsResult: any = dsStyle === 'responses'
                        ? await AIUtils.checkDeepSeekResponsesConnection(dsCheckCfg)
                        : await AIUtils.checkOpenAIConnection(dsCheckCfg);
                    this.AIconfig.llm.online = !!dsResult?.online;
                    if (Array.isArray(dsResult?.available_models)) {
                        const target = dsStyle === 'responses' ? this.AIconfig.llm.deepseekResponses : this.AIconfig.llm.deepseek;
                        target.available_models = dsResult.available_models;
                    }
                    break;
                }

                case 'gpustack': {
                    // GPUStack：连接/模型列表探测复用自定义来源逻辑（api_url = base_url，裸地址自动推导 /v1-openai）
                    // ⚠️ 必须带上完整配置：凭据引用（apiKeyRef）与 headers 都在里面；只传 api_url+api_key
                    // 会把「用凭据管理里的 key」的来源测成 401（自定义来源能连、内置 GPUStack 连不上的根因）。
                    const gpuCfg = {
                        ...llmConfig.gpustack,
                        api_url: llmConfig.gpustack?.base_url || '',
                        api_key: (await this.resolveApiKey(llmConfig.gpustack)) || llmConfig.gpustack.api_key,
                    };
                    const gpuResult = await AIUtils.checkCustomConnection(gpuCfg);
                    this.AIconfig.llm.online = !!gpuResult?.online;
                    const gpuModels = Array.isArray(gpuResult?.available_models) ? gpuResult.available_models : [];
                    if (gpuModels.length > 0) this.AIconfig.llm.gpustack.available_models = gpuModels;
                    break;
                }

                // GLM / Kimi / MiMo：内置 OpenAI 兼容互联网来源，探测与模型回填与 GPUStack 同一套
                case 'glm':
                case 'kimi':
                case 'mimo': {
                    const cfg = (llmConfig as any)[type] || {};
                    const checkCfg = {
                        ...cfg,
                        api_url: cfg.base_url || '',
                        api_key: (await this.resolveApiKey(cfg)) || cfg.api_key,
                    };
                    const r: any = await AIUtils.checkCustomConnection(checkCfg);
                    this.AIconfig.llm.online = !!r?.online;
                    const models = Array.isArray(r?.available_models) ? r.available_models : [];
                    if (models.length > 0) (this.AIconfig.llm as any)[type].available_models = models;
                    break;
                }
                    
                case 'anthropic':
                    const anthropicCheckCfg = { ...llmConfig.anthropic, api_key: (await this.resolveApiKey(llmConfig.anthropic)) || llmConfig.anthropic.api_key };
                    const anthropicResult = await AIUtils.checkAnthropicConnection(anthropicCheckCfg);
                    this.AIconfig.llm.online = !!anthropicResult?.online;
                    break;
                    
                case 'google':
                    const googleCheckCfg = { ...llmConfig.google, api_key: (await this.resolveApiKey(llmConfig.google)) || llmConfig.google.api_key };
                    const googleResult = await AIUtils.checkGoogleConnection(googleCheckCfg);
                    this.AIconfig.llm.online = !!googleResult?.online;
                    break;
            }
        },

        /** 确保“默认/当前”来源在线：未探测则先跑一次连接检测（独立/子窗口同样适用）；仍不可用返回 false */
        async ensureDefaultModelOnline(): Promise<boolean> {
            if (this.AIconfig.llm.online) return true
            try {
                await this.getAIconfig()
            } catch (e) {
                console.warn('[LLM] 连接检测失败:', e)
            }
            return !!this.AIconfig.llm.online
        },

        /**
         * 测试单个模型来源的 API 状态（设置页每个来源配置块底部的「测试连接」按钮用）。
         * 成功时顺带回填可用模型列表，并把结果写入 llmSourceStatus（左侧来源列表的状态圆点）。
         * @param key     来源 key：ollama / lmstudio / openai / deepseek / deepseek-responses / anthropic / google / azure / custom
         * @param persist 是否立即落盘（批量测试时传 false，最后统一保存）
         */
        async testLlmSource(key: string, persist = true): Promise<{ ok: boolean; models: string[]; status: number }> {
            const llm = this.AIconfig.llm as any
            // 凭据接缝：apiKeyRef 优先，未配置时回退内联 api_key
            const withKey = async (cfg: any) => ({ ...cfg, api_key: (await this.resolveApiKey(cfg)) || cfg?.api_key })
            let ok = false
            let models: string[] = []
            let status = 0
            try {
                switch (key) {
                    case 'ollama': {
                        const r: any = await AIUtils.checkOllamaConnection(llm.ollama)
                        ok = !!r?.online; models = r?.available_models || []
                        if (models.length) llm.ollama.available_models = models
                        break
                    }
                    case 'lmstudio': {
                        const r: any = await AIUtils.checkLMStudioConnection({ base_url: llm.lmstudio.base_url, model: llm.lmstudio.model })
                        ok = !!r?.online; models = r?.available_models || []
                        if (models.length) llm.lmstudio.available_models = models
                        break
                    }
                    case 'openai': {
                        const r: any = await AIUtils.checkOpenAIConnection(await withKey(llm.openai))
                        ok = !!r?.online; models = r?.available_models || []
                        if (models.length) llm.openai.available_models = models
                        break
                    }
                    case 'deepseek':
                    case 'deepseek-responses': {
                        // 单来源：测当前接口样式（chat → /models；responses → Responses 探测），回填对应样式块
                        const style = deepSeekStyleOf(key, llm.deepseek)
                        const dsCfg = deepSeekConfig(llm)
                        const r: any = style === 'responses'
                            ? await AIUtils.checkDeepSeekResponsesConnection(await withKey(dsCfg))
                            : await AIUtils.checkOpenAIConnection(await withKey(dsCfg))
                        ok = !!r?.online; models = r?.available_models || []
                        if (models.length) {
                            const target = style === 'responses' ? llm.deepseekResponses : llm.deepseek
                            target.available_models = models
                        }
                        break
                    }
                    case 'anthropic': {
                        const r: any = await AIUtils.checkAnthropicConnection(await withKey(llm.anthropic))
                        ok = !!r?.online
                        break
                    }
                    case 'google': {
                        const r: any = await AIUtils.checkGoogleConnection(await withKey(llm.google))
                        ok = !!r?.online
                        break
                    }
                    case 'azure': {
                        const r: any = await AIUtils.checkAzureConnection(await withKey(llm.azure))
                        ok = !!r?.online; status = Number(r?.status || 0)
                        break
                    }
                    case 'gpustack': {
                        // GPUStack：内置来源，连接探测复用自定义来源逻辑（api_url = base_url）
                        // 传完整配置，withKey 才能按 apiKeyRef 解析凭据（与 custom 分支一致）
                        const gpuCfg = { ...llm.gpustack, api_url: llm.gpustack?.base_url || '' }
                        const r: any = await AIUtils.checkCustomConnection(await withKey(gpuCfg))
                        ok = !!r?.online; models = r?.available_models || []; status = Number(r?.status || 0)
                        if (models.length) llm.gpustack.available_models = models
                        break
                    }
                    // GLM / Kimi / MiMo：内置 OpenAI 兼容互联网来源（地址 / Key / 模型各自独立）
                    case 'glm':
                    case 'kimi':
                    case 'mimo': {
                        const cfg = (llm as any)[key] || {}
                        const r: any = await AIUtils.checkCustomConnection(await withKey({ ...cfg, api_url: cfg.base_url || '' }))
                        ok = !!r?.online; models = r?.available_models || []; status = Number(r?.status || 0)
                        if (models.length) { (llm as any)[key].available_models = models; if (!cfg.model) (llm as any)[key].model = models[0] }
                        break
                    }
                    case 'custom': {
                        const r: any = await AIUtils.checkCustomConnection(await withKey(llm.custom))
                        ok = !!r?.online; models = r?.available_models || []; status = Number(r?.status || 0)
                        // 回填当前激活自定义来源的模型列表（扁平字段 + sources[activeIndex] 同步）
                        if (models.length) {
                            llm.custom.available_models = models
                            const srcs = Array.isArray(llm.custom?.sources) ? llm.custom.sources : []
                            const idx = (typeof llm.custom?.activeIndex === 'number' && llm.custom.activeIndex >= 0 && llm.custom.activeIndex < srcs.length) ? llm.custom.activeIndex : 0
                            if (srcs[idx]) srcs[idx].available_models = models
                        }
                        break
                    }
                    default:
                        return { ok: false, models: [], status: 0 }
                }
            } catch (e) {
                console.warn('[LLM] 来源 API 状态测试失败:', key, e)
            }
            this.llmSourceStatus = { ...this.llmSourceStatus, [normalizeLlmType(key)]: ok ? 'online' : 'offline' }
            if (persist) this.saveConfig()
            return { ok, models, status }
        },

        // 测试全部模型来源的连接状态（模型设置页左侧列表用；逐来源 check，不依赖当前选中类型）
        // 复用 testLlmSource：顺带回填各来源的可用模型列表（智能体预设等模块的「模型」下拉依赖这份缓存）
        async testAllLlmSources() {
            const llmConfig = this.AIconfig.llm
            const keys = ['ollama', 'lmstudio', 'openai', 'deepseek', 'gpustack', 'anthropic', 'google', 'azure', 'custom']
            await Promise.all(keys.map(async (key) => {
                try {
                    await this.testLlmSource(key, false)
                } catch {
                    this.llmSourceStatus = { ...this.llmSourceStatus, [key]: 'offline' }
                }
            }))

            // 自定义来源：逐个来源测试连接（按 id 记录状态，供左侧列表展示）
            const customCfg = llmConfig.custom
            const customSrcs = Array.isArray(customCfg?.sources) ? customCfg.sources : []
            for (const src of customSrcs) {
                try {
                    if (!String(src?.api_url || '').trim()) {
                        this.llmCustomSourceStatus[src.id] = 'untested'
                        continue
                    }
                    const cfg = { ...src, api_key: (await this.resolveApiKey(src)) || src.api_key }
                    const r = await AIUtils.checkCustomConnection(cfg)
                    this.llmCustomSourceStatus[src.id] = r.online ? 'online' : 'offline'
                } catch {
                    this.llmCustomSourceStatus[src.id] = 'offline'
                }
            }

            this.saveConfig()
        },
        
        // 发送消息到AI（统一入口）- 支持多模态
        async sendToAI(messages: any[], options?: {
            onStream?: (chunk: string) => void,
            onComplete?: (content: string) => void,
            onError?: (error: Error) => void,
            onSearchStatus?: (info: any) => void, // 联网搜索状态回调
            onReasoning?: (text: string) => void, // 思维链文本回调（Responses API reasoning_text）
            webSearch?: boolean, // 显式覆盖联网搜索开关（未传则用全局配置）
            signal?: AbortSignal,  // 添加这一行
            tools?: any[],       // function calling 工具定义（OpenAI 兼容）
            toolChoice?: any,    // 工具选择策略（auto / none / {type:'function',function:{name}}）
            onToolCalls?: (calls: any[]) => void, // 工具调用结果回调（function calling）
            onToolCallArgs?: (callId: string, name: string, argsFragment: string) => void // 工具参数流式增量（function calling）
            requestId?: string, // 主进程 AI 会话 id（断线续传用）
        }) {
            const llmConfig = this.AIconfig.llm;

            // 自愈：ollama model 为空时自动回填真实模型（覆盖 CanvasView/home/knowRAG 等所有走 sendToAI 的入口）
            await this.ensureLlmReady();
            
            if (!this.AIconfig.llm.online) {
                // online 是上次连接检测的缓存标志，可能过期（如工作流 setAIModelConfig 后直接发送、自定义来源刚配好）。
                // 统一接口：先做一次实时连接检测，配置有效（能连通）则不误报"未连接"。
                try {
                    await this.getAIconfig();
                } catch (e) { /* 检测失败保持 offline，由下方统一报错 */ }
            }
            
            if (!this.AIconfig.llm.online) {
                const error = new Error('AI服务未连接，请先检查配置');
                options?.onError?.(error);
                throw error;
            }
            
            // 应用功能配置
            let finalMessages = [...messages];
            
            try {
                // 统一分派到 AIUtils.sendChat（与知识处理模块 kbAiClient 共用同一实现，
                // 所有 provider 的请求构建/凭据解析/流式/工具调用都在该单一入口完成）
                const providerConfig = this.currentLLMConfig
                return await AIUtils.sendChat(llmConfig.type, providerConfig, llmConfig, finalMessages, options)
            } catch (error) {
                console.error('AI请求失败:', error);
                options?.onError?.(error as Error);
                throw error;
            }
        },

        /** 对语音识别文本进行 LLM 校验与标点修正（asr.punctMode==='llm' 时由 asr-manager 调用） */
        async polishSpeechText(text: string): Promise<string> {
            if (!text || !text.trim()) return text
            if (!this.AIconfig.llm.online) {
                // 独立/子窗口或首次使用可能还没跑连接探测：先探测一次，真不可用再跳过
                try { await this.getAIconfig() } catch (e) { /* 探测失败继续走跳过分支 */ }
                if (!this.AIconfig.llm.online) {
                    console.warn('[ASR] 标点校验跳过：默认大模型不可用（探测后仍 offline），返回原文')
                    return text
                }
            }
            console.log(`[ASR] 标点校验开始：原文 ${text.length} 字`)
            try {
                const prompt = [
                    '请对以下语音识别得到的文字进行校对：修正同音/谐音错别字，补全缺失的中文标点符号，必要时适当分段。',
                    '要求：只输出校对后的文字本身，不要添加任何解释、引号、前后缀或多余内容。',
                    '',
                    text.trim()
                ].join('\n')
                let result = ''
                await this.sendToAI([{ role: 'user', content: prompt }], {
                    onStream: (chunk: string) => { result += chunk },
                })
                const polished = result.trim()
                console.log(`[ASR] 标点校验完成：${polished.length} 字`)
                return polished || text
            } catch (e) {
                console.error('[ASR] LLM 标点校验失败，返回原文:', e)
                return text
            }
        },

        /**
         * 把内联在 `AIconfig` 里的模型 API Key 搬进主进程凭据库（实现见 src/lib/llmCredentials.ts）。
         *
         * 动机：`AIconfig` 整份落在 localStorage，而界面半边插件与宿主**同 realm** —— 它能直接
         * `localStorage.getItem('AIconfig')` 读走明文再用 `fetch` 外带，`net` / `llm` 权限都拦不住
         * 环境网络能力。搬走后 localStorage 里只剩 `apiKeyRef`，明文只在主进程 credentials.json。
         *
         * 三条安全约束（别简化掉）：
         *  1. **只在有凭据接缝时执行**：浏览器 / 安卓没有 `aikmDsh.credentials`，整体跳过 ——
         *     宁可明文留着，也绝不为了这个不变式把用户的密钥弄丢；
         *  2. **先写成功才清明文**：`migrateLlmKeys` 里写失败就地保留原状（fail-open），
         *     不会出现"ref 指向不存在的凭据、明文又被清掉"这种不可恢复状态；
         *  3. **幂等**：没有明文时一次遍历就返回；有重入闸，因为落盘会回调 saveConfig 再调回本函数。
         */
        async secureLlmCredentials(): Promise<{ migrated: number; failed: number }> {
            if (securingLlmKeys) return { migrated: 0, failed: 0 }
            const credentials = aikmDsh?.credentials
            if (typeof credentials?.set !== 'function') return { migrated: 0, failed: 0 }
            securingLlmKeys = true
            try {
                const r = await migrateLlmKeys(this.AIconfig, {
                    set: (name: string, value: string) => credentials.set(name, value),
                })
                if (r.errors.length) {
                    // 明确说清"没有丢密钥"，否则看到这条日志的人会以为数据坏了
                    console.warn('[store] 部分 API Key 未能搬入凭据库（明文已保留，未丢密钥）:', r.errors)
                }
                if (r.migrated) this.saveConfig()
                return { migrated: r.migrated, failed: r.failed }
            } finally {
                securingLlmKeys = false
            }
        },

        /**
         * 凭据接缝（路线图 2.3）：请求时按操作解析 apiKeyRef → 明文。
         * 优先使用配置里的 apiKeyRef（从主进程凭据存储解析），
         * 未配置时回退内联 api_key（向后兼容）。
         */
        async resolveApiKey(config: any): Promise<string | null> {
            const ref = config?.apiKeyRef
            if (typeof ref === 'string' && ref.trim()) {
                try {
                    if (aikmDsh?.credentials?.resolve) {
                        const res = await aikmDsh.credentials.resolve(ref.trim())
                        if (res?.value) return res.value
                    }
                } catch (e) {
                    console.warn(`[store] 凭据 "${ref}" 解析失败:`, e)
                }
            }
            return config?.api_key || null
        },
        
        // 多模态相关方法
        
        // 添加图片附件
        async addImageAttachment(file: File | string): Promise<string> {
            let imageData: string | Uint8Array | ArrayBuffer;
            let imageType = 'image/jpeg';
            let imageName = '';
            
            if (typeof file === 'string') {
                // 如果是URL或base64字符串
                if (file.startsWith('http')) {
                    imageData = await AIUtils.imageUrlToBase64(file);
                } else {
                    imageData = file;
                }
                imageName = 'image_' + Date.now() + '.jpg';
            } else {
                // 如果是File对象
                imageData = await AIUtils.imageToBase64(file);
                imageType = file.type;
                imageName = file.name;
            }
            
            const id = 'img_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
            
            this.imageAttachments.push({
                id,
                data: imageData,
                type: imageType,
                name: imageName
            });
            
            return id;
        },
        
        // 移除图片附件
        removeImageAttachment(id: string) {
            const index = this.imageAttachments.findIndex(img => img.id === id);
            if (index !== -1) {
                this.imageAttachments.splice(index, 1);
            }
        },
        
        // 清除所有图片附件
        clearImageAttachments() {
            this.imageAttachments = [];
        },
        
        // 创建包含图片的消息
        createImageMessage(role: string, content: string, imageIds?: string[]) {
            const images: Array<string | Uint8Array> = [];
            
            if (imageIds && imageIds.length > 0) {
                imageIds.forEach(id => {
                    const attachment = this.imageAttachments.find(img => img.id === id);
                    if (attachment) {
                        if (typeof attachment.data === 'string') {
                            images.push(attachment.data);
                        } else if (attachment.data instanceof Uint8Array) {
                            images.push(attachment.data);
                        } else if (attachment.data instanceof ArrayBuffer) {
                            images.push(new Uint8Array(attachment.data));
                        }
                    }
                });
            }
            
            return AIUtils.createImageMessage(role, content, images);
        },
        
        copyToClipboard(text: string) {
            const tempTextArea = document.createElement('textarea')
            tempTextArea.value = text
            document.body.appendChild(tempTextArea)
            tempTextArea.select()
            document.execCommand('copy')
            document.body.removeChild(tempTextArea)
        },
        
        // 使用系统默认应用打开文件
        openByApp: async (path: string) => {
            await getPlatform().shell.openByApp(path)
        },
        
        StampToDate(date?: any) {
            if (date == undefined || !(date instanceof Date)) date = new Date()
            const year = date.getFullYear();
            const month = ('0' + (date.getMonth() + 1)).slice(-2);
            const day = ('0' + date.getDate()).slice(-2);
            const hour = ('0' + date.getHours()).slice(-2);
            const min = ('0' + date.getMinutes()).slice(-2);
            const sec = ('0' + date.getSeconds()).slice(-2);
            return `${year}-${month}-${day} ${hour}:${min}:${sec}`;
        },
        
        // 图标
        icon: function (extension: any) {
            let c = "fa fa-th"
            const ext = String(extension || '').toLowerCase()
            switch (ext) {
                case "folder":
                    c = "fa fa-folder";
                    break;
                case ".kb":
                    c = "fa fa-database";
                    break;
                case ".task":
                    // 脚手架任务文件（.task，一个文件 = 一个独立任务）：列表图标用任务清单，
                    // 与 .kb(fa-database) / .flow.yml(fa-stumbleupon) / .md(fa-file-text-o) 区分
                    c = "fa fa-tasks";
                    break;
                // Dify DSL 工作流（.flow.yml / .flow.yaml）：按完整双后缀上色，避免落到通用 YAML 图标
                case ".flow.yml":
                case ".flow.yaml":
                    c = "fa fa-stumbleupon";
                    break;
                case ".md":
                    c = "fa fa-file-text-o";
                    break;
                case ".txt":
                    c = "fa fa-file-text-o";
                    break;
                case ".ini":
                    c = "fa fa-cog";
                    break;
                case ".toml":
                case ".yaml":
                case ".yml":
                case ".cfg":
                case ".conf":
                case ".properties":
                case ".xml":
                    c = "fa fa-cog";
                    break;
                case ".pptx":
                    c = "fa fa-file-powerpoint-o";
                    break;
                case ".ppt":
                    c = "fa fa-file-powerpoint-o";
                    break;
                case ".doc":
                    c = "fa fa-file-word-o";
                    break;
                case ".docx":
                    c = "fa fa-file-word-o";
                    break;
                case ".xls":
                    c = "fa fa-file-excel-o";
                    break;
                case ".xlsx":
                    c = "fa fa-file-excel-o";
                    break;
                case ".zip":
                    c = "fa fa-file-archive-o";
                    break;
                case ".rar":
                    c = "fa fa-file-archive-o";
                    break;
                case ".png":
                    c = "fa fa-file-image-o ";
                    break;
                case ".jpg":
                    c = "fa fa-file-image-o ";
                    break;
                case ".jpeg":
                    c = "fa fa-file-image-o ";
                    break;
                case ".webp":
                    c = "fa fa-file-image-o ";
                    break;
                case ".pdf":
                    c = "fa fa-file-pdf-o";
                    break;
                case ".html":
                    c = "fa fa-file-code-o";
                    break;
                case ".js":
                    c = "fa fa-file-code-o";
                    break;
                case ".css":
                    c = "fa fa-file-code-o";
                    break;
                case ".json":
                    c = "fa fa-file-code-o";
                    break;
                case ".ts":
                    c = "fa fa-file-code-o";
                    break;
                case ".jsx":
                case ".tsx":
                case ".vue":
                case ".scss":
                case ".less":
                case ".sass":
                case ".java":
                case ".c":
                case ".h":
                case ".cpp":
                case ".hpp":
                case ".cs":
                case ".go":
                case ".rs":
                case ".rb":
                case ".php":
                case ".swift":
                case ".kt":
                case ".sql":
                case ".py":
                    c = "fa fa-file-code-o";
                    break;
                case ".sh":
                case ".bat":
                case ".cmd":
                case ".ps1":
                    c = "fa fa-terminal";
                    break;
                case ".csv":
                case ".tsv":
                    c = "fa fa-table";
                    break;
                case ".log":
                    c = "fa fa-file-text-o";
                    break;
                case ".mp4":
                case ".wmv":
                case ".avi":
                case ".flv":
                case ".webm":
                case ".mkv":
                case ".mov":
                case ".m4v":
                case ".3gp":
                case ".mpg":
                case ".mpeg":
                    c = "fa fa-file-video-o";
                    break;
                case ".mp3":
                case ".m4a":
                case ".flac":
                case ".wav":
                case ".ogg":
                case ".aac":
                case ".opus":
                case ".wma":
                case ".ape":
                case ".aiff":
                    c = "fa fa-file-audio-o";
                    break;
                case ".wb":
                    c = "fa fa-file-o";
                    break;
                case ".excalidraw":
                    c = "fa fa-paint-brush";
                    break;
                case ".drawio":
                case ".dio":
                    // 不用 fa-sitemap：与工作流文件 .flow 的 fa-stumbleupon 都是「节点分支」图形，肉眼易混
                    c = "fa fa-object-group";
                    break;
                case ".data":
                    c = "fa fa-object-group";
                    break;
                case ".mmd":
                case ".mermaid":
                    // 与块编辑器里的 Mermaid 图块同图标（lib/blockeditor/blockTypes.ts）
                    c = "fa fa-sitemap";
                    break;
                case ".exe":
                case ".msi":
                case ".dll":
                case ".apk":
                case ".dmg":
                case ".deb":
                case ".rpm":
                case ".appimage":
                case ".run":
                case ".bin":
                case ".flatpak":
                case ".snap":
                    c = "fa fa-cogs";
                    break;
                case ".iso":
                    c = "fa fa-compact-disc";
                    break;
                default:
                    c = "fa fa-th";
            }
            return c
        },
        
        // 切换模型类型（单来源：历史别名 'deepseek-responses' 归一到 'deepseek'）
        switchLLMType(type: string) {
            const t = normalizeLlmType(type)
            if (this.AIconfig.llm.types.includes(t)) {
                this.AIconfig.llm.type = t;
                this.AIconfig.llm.online = false;
                this.saveConfig();
            }
        },
        
        // 设置OpenAI兼容API配置
        setOpenAIConfig(config: {
            api_key: string;
            base_url?: string;
            model?: string;
        }) {
            if (config.api_key) {
                this.AIconfig.llm.openai.api_key = config.api_key;
            }
            if (config.base_url) {
                this.AIconfig.llm.openai.base_url = config.base_url;
            }
            if (config.model) {
                this.AIconfig.llm.openai.model = config.model;
            }
        },
        
        // 重置配置
        resetLLMConfig(type: string) {
            switch (type) {
                case 'ollama':
                    this.AIconfig.llm.ollama = {
                        model_url: 'http://127.0.0.1:11434',
                        model: '',
                        embed_model: '',
                        available_models: [],
                    };
                    break;
                case 'lmstudio':
                    this.AIconfig.llm.lmstudio = {
                        base_url: 'http://localhost:1234',
                        model: '',
                        embed_model: '',
                        available_models: [],
                        api_key: '',
                        apiKeyRef: '',
                    };
                    break;
                case 'openai':
                    this.AIconfig.llm.openai = {
                        api_key: '',
                        base_url: 'https://api.openai.com/v1',
                        model: 'gpt-4o-mini',
                        embed_model: '',
                        available_models: [],
                        apiKeyRef: '',
                    };
                    break;
                case 'deepseek':
                    this.AIconfig.llm.deepseek = {
                        api_key: '',
                        base_url: 'https://api.deepseek.com',
                        // 接口样式是「来源级」设置：重置连接参数不改样式
                        api_style: (this.AIconfig.llm.deepseek?.api_style === 'responses' ? 'responses' : 'chat'),
                        model: 'deepseek-flash',
                        embed_model: '',
                        available_models: [],
                        apiKeyRef: '',
                    };
                    break;
                case 'deepseek-responses':
                    // Responses 样式的凭据/模型记忆块（DeepSeek 单来源内的接口样式，不再是独立来源）
                    this.AIconfig.llm.deepseekResponses = {
                        api_key: '',
                        base_url: 'https://api.deepseek.com',
                        model: 'deepseek-flash',
                        embed_model: '',
                        available_models: [],
                        apiKeyRef: '',
                    };
                    break;
                case 'gpustack':
                    this.AIconfig.llm.gpustack = {
                        base_url: 'http://localhost',
                        api_key: '',
                        model: '',
                        embed_model: '',
                        available_models: [],
                        apiKeyRef: '',
                    };
                    break;
                case 'anthropic':
                    this.AIconfig.llm.anthropic = {
                        api_key: '',
                        model: 'claude-3-haiku-20240307',
                        api_version: '2023-06-01',
                        embed_model: '',
                        apiKeyRef: '',
                        available_models: [],
                    };
                    break;
                case 'google':
                    this.AIconfig.llm.google = {
                        api_key: '',
                        model: 'gemini-pro',
                        embed_model: '',
                        apiKeyRef: '',
                        available_models: [],
                    };
                    break;
                case 'azure':
                    this.AIconfig.llm.azure = {
                        api_key: '',
                        endpoint: '',
                        deployment: '',
                        embed_model: '',
                        api_version: '2024-02-15-preview',
                        apiKeyRef: '',
                        available_models: [],
                    };
                    break;
                case 'custom':
                    this.AIconfig.llm.custom = {
                        name: 'Custom',
                        api_url: '',
                        api_key: '',
                        model: '',
                        embed_model: '',
                        headers: {},
                        request_body: {},
                        apiKeyRef: '',
                        available_models: [],
                        sources: [{
                            id: Date.now(),
                            name: 'Custom',
                            api_url: '',
                            api_key: '',
                            apiKeyRef: '',
                            model: '',
                            embed_model: '',
                            available_models: [],
                        }],
                        activeIndex: 0,
                    };
                    customDefaultSourceId = null;
                    break;
            }
            this.AIconfig.llm.online = false;
        },
        
        // 测试API连接
        async testConnection() {
            try {
                await this.getAIconfig();
                return this.AIconfig.llm.online;
            } catch (error) {
                console.error('测试连接失败:', error);
                return false;
            }
        },
        
        // 设置TTS语速
        setTTSRate(rate: number) {
            this.AIconfig.tts.rate = rate;
            // 如果是Qwen3-TTS，同时更新特定配置
            if (this.AIconfig.tts.type === 'Qwen3-TTS') {
                this.AIconfig.tts.qwen3.speed = rate;
            }
            if (this.ttsManager) {
                this.ttsManager.setRate(rate);
            }
        },
        
        // 设置TTS音高
        setTTSPitch(pitch: number) {
            this.AIconfig.tts.pitch = pitch;
            // 如果是Qwen3-TTS，同时更新特定配置
            if (this.AIconfig.tts.type === 'Qwen3-TTS') {
                this.AIconfig.tts.qwen3.pitch = pitch;
            }
            if (this.ttsManager) {
                this.ttsManager.setPitch(pitch);
            }
        },
        
        // 设置TTS声音
        setTTSVoice(voice: string) {
            this.AIconfig.tts.voice = voice;
            if (this.ttsManager) {
                this.ttsManager.setVoice(voice);
            }
        },
        
        // 设置TTS语言
        setTTSLanguage(language: string) {
            this.AIconfig.tts.language = language;
            if (this.ttsManager) {
                this.ttsManager.setLanguage(language);
            }
        },
        
        // 设置TTS情感
        setTTSEmotion(emo: string) {
            this.AIconfig.tts.emo = emo;
            if (this.ttsManager) {
                this.ttsManager.setEmotion(emo);
            }
        },
        
        // 设置TTS权重
        setTTSWeight(weight: number) {
            this.AIconfig.tts.weight = weight;
            if (this.ttsManager) {
                this.ttsManager.setWeight(weight);
            }
        }
    }
})