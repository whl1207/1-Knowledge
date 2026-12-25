<!-- src/components/set/set.vue -->
<script setup lang="ts">
import { aikmDsh, aikmIpcAvailable } from '@/lib/aikmIpc'
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue'
import { usestore, THEMES } from '@/store'
import { deepSeekApiStyle } from '@/shared/llmSources'
import { CHAT_MODE_DEFS, readChatModeSettings, chatModeToStored } from '@/shared/chatModes'
import Help from '@/components/set/Help.vue'
import McpSettings from '@/components/set/McpSettings.vue'
import SkillManagement from '@/components/set/SkillManagement.vue'
import SkillStore from '@/components/set/SkillStore.vue'
import AgentPreset from '@/components/set/AgentPreset.vue'
import LlmSettings from '@/components/set/LlmSettings.vue'
import ToolSettings from '@/components/set/ToolSettings.vue'
import SearchSettings from '@/components/set/SearchSettings.vue'
import FetchSettings from '@/components/set/FetchSettings.vue'
import TtsSettings from '@/components/set/TtsSettings.vue'
import AsrSettings from '@/components/set/AsrSettings.vue'
import ImageGenSettings from '@/components/set/ImageGenSettings.vue'
import ToolRegistryPanel from '@/components/set/ToolRegistryPanel.vue'
import PluginManagement from '@/components/set/PluginManagement.vue'
import PluginStorePanel from '@/components/set/PluginStorePanel.vue'
import PluginDevPanel from '@/components/set/PluginDevPanel.vue'
import PluginPermissionsPanel from '@/components/set/PluginPermissionsPanel.vue'
import PluginSlot from '@/components/plugin/PluginSlot.vue'
import { useAllSlotEntries } from '@/lib/plugin/useSlots'
import { SETTINGS_CARD_SLOT, SETTINGS_TAB_SLOT } from '@/lib/plugin/coreSlots'
import { panelKeys } from '@/lib/plugin/panelRegistry'
import { SLOT_META_GROUP } from '@/shared/pluginSlots'
import BrowserSettingsPanel from '@/components/browser/BrowserSettingsPanel.vue'
import AgentConsole from '@/components/set/AgentConsole.vue'
import SessionLogPanel from '@/components/set/SessionLogPanel.vue'
import CredentialsPanel from '@/components/set/CredentialsPanel.vue'
import CollabSettings from '@/components/set/CollabSettings.vue'
import FileAssocSettings from '@/components/set/FileAssocSettings.vue'
import DataSettings from '@/components/set/DataSettings.vue'
import { ElMessage, ElMessageBox } from 'element-plus'
// 数据页（DataSettings.vue）与「常用操作」共用：占用统计 / 文件 IO / 聊天记录读取
import { LOCAL_STORAGE_LIMIT, MD_FILTERS, countEntries, formatBytes, lsTotalBytes, readLsJson, readStoredChats, saveTextFile, stampText } from '@/lib/settingsData'
import { chatArchiveStat } from '@/lib/chatArchive'
import { resetOnboarding, markOnboardingDone, writeOnboarding } from '@/components/onboarding/onboardingState'
// 从「常用操作 → 新手引导」重看时，直接渲染在设置里（设置可能是独立窗口，广播给主窗口会看不见）
import OnboardingWizard from '@/components/onboarding/OnboardingWizard.vue'
// 检查更新：读 GitHub Releases 最新版本，按平台挑安装包（下载交给系统浏览器）
import {
  assetsForPlatform,
  compareVersions,
  currentAppVersion,
  detectPlatform,
  fetchLatestRelease,
  formatAssetSize,
  platformLabel,
  releasesPageUrl,
  writeSkippedVersion,
  type LatestRelease,
  type ReleaseAsset,
} from '@/lib/updateCheck'
import { collectDiagnostics, copyToClipboard } from '@/lib/diagnostics'
import { getPlatform, hasCapability } from '@/platform'
import { useTallLayout } from '@/composables/useTallLayout'
import { useMobileBackScreen } from '@/composables/useBackLayer'
import { BACK_ORDER } from '@/platform/backLayers'

const store = usestore()

// ==================== 对话模式管理（通用 → 基础） ====================
const chatModeSettings = computed(() => readChatModeSettings(store.AIconfig))
const chatDefaultUi = computed({
  get: () => {
    const d = chatModeSettings.value.default
    return d === 'agent2' ? 'agent' : d
  },
  set: (value: string) => {
    const settings = chatModeSettings.value
    const stored = chatModeToStored(value)
    const enabled = settings.enabled.includes((value === 'agent2' ? 'agent' : value) as any)
      ? settings.enabled
      : [...settings.enabled, (value === 'agent2' ? 'agent' : value) as any]
    ;(store.AIconfig as any).chatModes = { enabled, default: stored }
    store.saveConfig()
  },
})

function isChatModeEnabled(value: string): boolean {
  return chatModeSettings.value.enabled.includes(value as any)
}

function toggleChatMode(value: string): void {
  const settings = chatModeSettings.value
  const enabled = [...settings.enabled]
  const at = enabled.indexOf(value as any)
  if (at >= 0) {
    if (enabled.length <= 1) {
      ElMessage.warning(store.locales === 'zh' ? '至少保留一个对话模式' : 'Keep at least one chat mode enabled')
      return
    }
    enabled.splice(at, 1)
  } else {
    enabled.push(value as any)
  }
  const currentDefault = settings.default
  const defaultMode = enabled.includes((currentDefault === 'agent2' ? 'agent' : currentDefault) as any)
    ? currentDefault
    : (enabled.includes('agent') ? 'agent2' : enabled[0])
  ;(store.AIconfig as any).chatModes = { enabled, default: defaultMode }
  store.saveConfig()
}

// 细长窗口（高宽比 > 16:9，如手机竖屏）：导航列表与设置内容不再并排，而是各占满整屏互相切换
//（与主页「聊天列表 ⇄ 对话」、知识管理「文件树抽屉 ⇄ 视图」同一套做法）
const isTallLayout = useTallLayout()
// 细长窗口下当前显示哪一屏：true = 设置分类列表，false = 设置内容；宽窗口下两者并排，本状态无意义。
// 起手看分类列表（手机上这就是「设置首页」）；从别处跳转（工具 / MCP / 预设…）时直接进内容
const showNavScreen = ref(true)

// ==================== 安卓返回手势（本模块内的界面栈） ====================
// 细长窗口下设置是「分类列表 ⇄ 设置内容」两屏；内容屏按返回回到分类列表
// （等价于点左上角 ←）。已在分类列表时不抢，交给 App 的「关闭设置」层处理。
useMobileBackScreen('settings:nav', isTallLayout, showNavScreen, BACK_ORDER.settingsNav)

// standalone：本组件作为「设置」独立子窗口的根组件渲染（窗口无系统标题栏，顶栏即拖动区）
// hideHeader：作为页面内浮层渲染时隐藏自带标题栏（单窗口模式复用主窗口上方导航栏，
//   顶栏标题显示「设置」、再点一次导航栏设置按钮收起，见 App.vue）
// initialNav：独立窗口首次打开时要定位的设置分类（主进程经 #/settings-window?nav=xxx 传入）
const props = defineProps<{ standalone?: boolean; hideHeader?: boolean; initialNav?: string }>()

// 定义导航分类（支持一级分组 + 二级子项）
interface NavItem {
  id: string
  icon?: string
  title_zh: string
  title_en: string
  children?: NavItem[]
}

const navTree = ref<NavItem[]>([
  {
    id: 'base-group',
    icon: 'fa fa-cog',
    title_zh: '通用',
    title_en: 'General',
    children: [
      { id: 'view', icon: 'fa fa-eye', title_zh: '基础', title_en: 'Basic' },
      { id: 'data', icon: 'fa fa-database', title_zh: '数据', title_en: 'Data' },
      { id: 'fileassoc', icon: 'fa fa-link', title_zh: '文件', title_en: 'Files' },
      { id: 'other', icon: 'fa fa-ellipsis-h', title_zh: '其他', title_en: 'Other' },
    ]
  },
  {
    // 模型（一级分组）：来源（各来源连接配置）→ 嵌入（嵌入兜底）→ 合成（TTS）→ 输入（ASR）→ 生图 → 凭据
    // 页面入口：来源 = LlmSettings（默认整页）；嵌入 = LlmSettings section="embed"；
    //           合成 = TtsSettings；输入 = AsrSettings；生图 = ImageGenSettings；凭据 = CredentialsPanel
    id: 'llm-group',
    icon: 'fa fa-comments',
    title_zh: '模型',
    title_en: 'Models',
    children: [
      { id: 'llm', icon: 'fa fa-server', title_zh: '来源', title_en: 'Sources' },
      { id: 'tts', icon: 'fa fa-volume-up', title_zh: '合成', title_en: 'TTS' },
      { id: 'asr', icon: 'fa fa-microphone', title_zh: '输入', title_en: 'ASR' },
      { id: 'imagegen', icon: 'fa fa-image', title_zh: '生图', title_en: 'Image' },
      // 原「嵌入」「凭据」合并到这里；页面顺序为 凭据 → 嵌入
      { id: 'llm-other', icon: 'fa fa-ellipsis-h', title_zh: '其他', title_en: 'Other' },
    ]
  },
  {
    // 协作（一级分组）：共享（局域网共享 / 共享文件夹）→ 协同（协同文件编辑）→ 权限（访客能力白名单）
    // 顺序即「先决定共享什么，再决定允许什么」；子项 id 中 'collab' 保留给「协同」，兼容旧链接 ?nav=collab
    id: 'collab-group',
    icon: 'fa fa-users',
    title_zh: '协作',
    title_en: 'Collaboration',
    children: [
      { id: 'share', icon: 'fa fa-globe', title_zh: '共享', title_en: 'Sharing' },
      { id: 'collab', icon: 'fa fa-users', title_zh: '协同', title_en: 'Collaborative Editing' },
      { id: 'perm', icon: 'fa fa-shield', title_zh: '权限', title_en: 'Permissions' },
    ]
  },
  {
    id: 'service-group',
    icon: 'fa fa-server',
    title_zh: '工具',
    title_en: 'Tools',
    children: [
      { id: 'tools', icon: 'fa fa-wrench', title_zh: '管理', title_en: 'Tools' },
      { id: 'search', icon: 'fa fa-search', title_zh: '搜索', title_en: 'Search' },
      { id: 'fetch', icon: 'fa fa-cloud-download', title_zh: '抓取', title_en: 'Fetch' },
      { id: 'mcp', icon: 'fa fa-plug', title_zh: 'MCP', title_en: 'MCP' },
      { id: 'toolregistry', icon: 'fa fa-list-ul', title_zh: '注册表', title_en: 'Registry' }
    ]
  },
  {
    // 技能（一级分组）：管理（本地技能启停 / 编辑）→ 商店（在线分发入口）
    // 顺序约定：技能 → 智能体 → 插件（三类都是「可扩展的能力」，从轻到重）
    id: 'skill-group',
    icon: 'fa fa-superpowers',
    title_zh: '技能',
    title_en: 'Skills',
    children: [
      { id: 'agentskill', icon: 'fa fa-drupal', title_zh: '管理', title_en: 'Management' },
      { id: 'agentskill-store', icon: 'fa fa-shopping-cart', title_zh: '商店', title_en: 'Store' }
    ]
  },
  {
    id: 'agent-group',
    icon: 'fa fa-android',
    title_zh: '智能体',
    title_en: 'Agent',
    children: [
      { id: 'agentpreset', icon: 'fa fa-address-book-o', title_zh: '管理', title_en: 'Manage' },
      { id: 'agentconsole', icon: 'fa fa-cogs', title_zh: '控制台', title_en: 'Console' },
      { id: 'sessionlog', icon: 'fa fa-list-alt', title_zh: '日志', title_en: 'Session Log' }
    ]
  },
  {
    // 插件（一级分组）：管理（本地插件启停 / 安装 / 详情）→ 商店（在线分发入口，P2 预留占位）→ 开发（把指令粘给大模型就能写插件）
    id: 'plugin-group',
    icon: 'fa fa-puzzle-piece',
    title_zh: '插件',
    title_en: 'Plugins',
    children: [
      { id: 'plugin', icon: 'fa fa-puzzle-piece', title_zh: '管理', title_en: 'Manage' },
      { id: 'plugin-perms', icon: 'fa fa-shield', title_zh: '权限', title_en: 'Permissions' },
      { id: 'plugin-store', icon: 'fa fa-shopping-cart', title_zh: '商店', title_en: 'Store' },
      { id: 'plugin-dev', icon: 'fa fa-code', title_zh: '开发', title_en: 'Develop' }
    ]
  },
  { id: 'help', icon: 'fa fa-question-circle', title_zh: '帮助', title_en: 'Help' }
])

// 当前激活的导航项（叶子 id；默认进入界面设置）
const activeNav = ref('view')

// 已展开的一级分组（默认只展开激活项所在分组；手风琴式：一次只展开一个，避免导航栏过长）
const expandedGroups = ref<Set<string>>(new Set(['base-group']))

/**
 * 插件贡献的设置页签（settings.tab 槽位）。
 * - 内置页签保持原 navTree 不变（零回归）；
 * - 插件条目按 `meta.group` 归入设置分组：默认归到内置的「插件」分组（id = plugin-group），
 *   也可指定其它分组 id（如 'base-group' = 通用、'service-group' = 工具）；
 * - 内容由右侧的 <PluginSlot name="settings.tab" :owner="activeNav"> 渲染。
 */
const extraSettingTabs = useAllSlotEntries(SETTINGS_TAB_SLOT)
/** 插件条目默认归入的分组（内置「插件」分组的 id） */
const PLUGIN_TAB_DEFAULT_GROUP = 'plugin-group'

const navTreeAll = computed<NavItem[]>(() => {
  const builtin = navTree.value
  const additions = new Map<string, NavItem[]>()
  for (const def of extraSettingTabs.value) {
    const groupId = String(def.meta?.[SLOT_META_GROUP] ?? PLUGIN_TAB_DEFAULT_GROUP)
    if (!additions.has(groupId)) additions.set(groupId, [])
    const zhTitle = def.titleZh || def.key
    additions.get(groupId)!.push({
      id: def.key,
      icon: def.icon || 'fa fa-puzzle-piece',
      title_zh: zhTitle,
      title_en: def.titleEn || zhTitle,
    })
  }
  if (!additions.size) return builtin

  const out: NavItem[] = []
  const consumed = new Set<string>()
  for (const group of builtin) {
    const extra = additions.get(group.id)
    if (!extra) {
      out.push(group)
      continue
    }
    // 指定已存在的分组 → 并入其子项（而不是新建分组，否则会出现两个同名分组）
    consumed.add(group.id)
    out.push({ ...group, children: [...(group.children ?? []), ...extra] })
  }
  // 剩余 id 不在内置分组里 → 新建分组（标题统一用「插件」，图标同插件页）
  for (const [groupId, children] of additions) {
    if (consumed.has(groupId)) continue
    out.push({ id: groupId, icon: 'fa fa-puzzle-piece', title_zh: '插件', title_en: 'Plugins', children })
  }
  return out
})

// 根据二级子项 id 找到其所属的一级分组 id
const findGroupByChild = (childId: string): string | undefined => {
  return navTreeAll.value.find(g => g.children?.some(c => c.id === childId))?.id
}

// 支持从 AgentSwarm 等模块跳转到指定设置模块
// 注意：findGroupByChild / expandedGroups 必须先于本 watch 声明（immediate 回调同步执行，否则 TDZ 报错）
// 应用导航定位（供 store.settingsNav 跳转 / 独立窗口首次定位 / 独立窗口再次跳转共用）
const applyNav = (nav: string) => {
  if (!nav) return
  // 旧链接兼容：'features'（功能）已并入 'view'（基础）；'credentials' / 'llm-embed'
  // 已合并进模型组的 'llm-other'（页面内顺序：凭据 → 嵌入）
  const alias = nav === 'features' ? 'view'
    : (nav === 'credentials' || nav === 'llm-embed') ? 'llm-other'
      : nav
  activeNav.value = alias
  // 跳转后只展开目标项所属分组
  const groupId = findGroupByChild(activeNav.value)
  expandedGroups.value = groupId ? new Set([groupId]) : new Set()
  // 细长窗口：跳转即进内容屏（用户是从别处被带到这一个设置页的，不该停在分类列表）
  if (isTallLayout.value) showNavScreen.value = false
}

watch(() => store.settingsNav, (nav) => {
  if (nav) {
    applyNav(nav)
    store.settingsNav = ''
  }
}, { immediate: true })

// ================ 设置搜索（按当前语言匹配分类与条目，点结果直接跳转） ================
const navKeyword = ref('')
interface NavHit { id: string; title: string; group: string; icon: string }
const navSearchHits = computed<NavHit[]>(() => {
  const kw = navKeyword.value.trim().toLowerCase()
  if (!kw) return []
  const out: NavHit[] = []
  for (const group of navTreeAll.value) {
    const groupTitle = getTitle(group)
    // 分类名命中（如「模型」）时，把它下面的条目全部列出来，否则搜分类名会一无所获
    const groupHit = groupTitle.toLowerCase().includes(kw) || group.id.toLowerCase().includes(kw)
    if (group.children?.length) {
      for (const child of group.children) {
        const title = getTitle(child)
        if (groupHit || title.toLowerCase().includes(kw) || child.id.toLowerCase().includes(kw)) {
          out.push({ id: child.id, title, group: groupTitle, icon: child.icon || 'fa fa-angle-right' })
        }
      }
    } else if (groupHit) {
      out.push({ id: group.id, title: groupTitle, group: '', icon: group.icon || 'fa fa-cog' })
    }
  }
  return out
})
const pickSearchHit = (id: string) => {
  applyNav(id)
  navKeyword.value = ''
}

// 手风琴式折叠/展开一级分组：点击哪个就只展开哪个，其他全部折叠
const toggleGroup = (id: string) => {
  const set = new Set(expandedGroups.value)
  if (set.has(id)) {
    // 已展开则整体折叠（收起当前分组）
    set.clear()
  } else {
    // 只展开当前分组，折叠其他所有分组
    set.clear()
    set.add(id)
  }
  expandedGroups.value = set
}

// 选中二级子项：只展开其所属分组，折叠其他所有分组
const selectNav = (id: string) => {
  activeNav.value = id
  const groupId = findGroupByChild(id)
  expandedGroups.value = groupId ? new Set([groupId]) : new Set()
}

/**
 * 点导航项：
 * - 宽窗口：两者并排，只改选中项（一级项沿用原行为，不动分组展开状态）；
 * - 细长窗口：整屏切换，点一下即进入该设置页（内容屏）。
 */
const onNavSelect = (id: string, isSub = false) => {
  if (isSub) selectNav(id)
  else activeNav.value = id
  if (isTallLayout.value) showNavScreen.value = false
}

// ================ 版本信息 ================
// 编译期由 vite define 注入（见 vite.config.ts），运行期不可变
const appVersion: string = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : ''
const buildTimeRaw: string = typeof __BUILD_TIME__ !== 'undefined' ? __BUILD_TIME__ : ''
// 将 ISO 构建时间格式化为本地时间 YYYY-MM-DD HH:mm:ss
const buildTimeText = computed(() => {
  if (!buildTimeRaw) return ''
  const d = new Date(buildTimeRaw)
  if (isNaN(d.getTime())) return buildTimeRaw
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
})

const openConsole = function() {
  getPlatform().window.toggleDevTools()
}
let serveState = ref(false)

if(hasCapability('events.bus')){
  getPlatform().events.on('server-status', (status: any) => {
    console.log(status)
    serveState.value = status
  })
}

// 协作设置（局域网共享/协同文件编辑/远程文件共享 + 知识库共享目录）已抽离为独立模块
// CollabSettings.vue，由模板 <CollabSettings /> 承载。

// 工作区列表管理（支持多个工作区）
const newWorkspacePath = ref('')
const addWorkspaceFromInput = () => {
  const p = newWorkspacePath.value.trim()
  if (!p) return
  const isNew = store.addRoot(p)
  newWorkspacePath.value = ''
  if (isNew) {
    ElMessage.success(store.locales === 'zh' ? '已添加工作区' : 'Workspace added')
  } else {
    ElMessage.warning(store.locales === 'zh' ? '该路径已在工作区列表中' : 'This path is already in the workspace list')
  }
}
const activateWorkspace = (path: string) => {
  store.setActiveRoot(path)
}
/**
 * 重看新手引导：直接在**当前窗口**里渲染（设置可能是独立窗口或主窗口内的浮层）。
 * 以前只广播给主窗口，结果设置窗口在前台时看起来「点了没反应」；现在点哪儿就在哪儿显示，
 * 完成标记仍是全局的，下次启动不会再自动弹。
 */
const showOnboardingGuide = ref(false)
const reopenOnboarding = () => {
  resetOnboarding()
  showOnboardingGuide.value = true
}
const onGuideStep = (step: number) => { writeOnboarding({ step, done: false }) }
const onGuideDone = () => { markOnboardingDone(); showOnboardingGuide.value = false }
const onGuideSuspend = () => { showOnboardingGuide.value = false }

// ================ 检查更新（GitHub Releases） ================
const updateChecking = ref(false)
const updateRelease = ref<LatestRelease | null>(null)
const updateAssets = ref<ReleaseAsset[]>([])
const updateOtherAssets = ref<ReleaseAsset[]>([])
const updatePlatform = detectPlatform(getPlatform().kind)
const currentVersion = currentAppVersion()
const updatePublishedText = computed(() => {
  const t = updateRelease.value?.publishedAt
  if (!t) return ''
  try { return new Date(t).toLocaleString(store.locales === 'zh' ? 'zh-CN' : 'en-US') } catch { return t }
})
/** 检查 GitHub 最新 Release；有更新就弹下载对话框，否则只提示已是最新 */
const checkForUpdates = async () => {
  if (updateChecking.value) return
  updateChecking.value = true
  try {
    const rel = await fetchLatestRelease()
    if (compareVersions(rel.version, currentVersion) <= 0) {
      ElMessage.success(store.locales === 'zh'
        ? `已是最新版本（v${currentVersion}）`
        : `You're on the latest version (v${currentVersion})`)
      return
    }
    const mine = assetsForPlatform(rel.assets, updatePlatform)
    const picked = new Set(mine.map((a) => a.name))
    updateAssets.value = mine
    updateOtherAssets.value = rel.assets.filter((a) => !picked.has(a.name))
    updateRelease.value = rel
  } catch (e: any) {
    ElMessage.warning(store.locales === 'zh'
      ? `检查更新失败：${e?.message || e}（也可以直接打开 GitHub Releases 页）`
      : `Update check failed: ${e?.message || e} (you can open the GitHub Releases page)`)
  } finally {
    updateChecking.value = false
  }
}
/** 下载交给系统浏览器：Electron 里 window.open 会被主进程接管为 shell.openExternal，大文件不经过渲染进程 */
const downloadUpdateAsset = (a: ReleaseAsset) => {
  try { window.open(a.url, '_blank', 'noopener') } catch { /* 忽略 */ }
}
const openReleasesPage = () => {
  try { window.open(updateRelease.value?.pageUrl || releasesPageUrl(), '_blank', 'noopener') } catch { /* 忽略 */ }
}
const closeUpdateDialog = () => { updateRelease.value = null }
/** 跳过此版本：只压制启动时的自动提醒（手动点「检查更新」仍会弹） */
const skipUpdateVersion = () => {
  const v = updateRelease.value?.version || ''
  if (v) writeSkippedVersion(v)
  ElMessage.info(store.locales === 'zh'
    ? `已跳过 v${v}：启动时不再提醒，手动检查仍会显示`
    : `Skipped v${v}: no startup reminder; manual checks still show it`)
  closeUpdateDialog()
}
/** Release 说明预览：去掉 Markdown 记号，最多取前面几行 */
const updateNotesText = computed(() => {
  const raw = updateRelease.value?.notes || ''
  return raw
    .split(/\r?\n/)
    .map((l) => l.replace(/^#{1,6}\s*/, '').replace(/^[-*+]\s+/, '· ').trim())
    .filter(Boolean)
    .slice(0, 8)
    .join('\n')
})

// ================ 诊断信息（复制给作者排障） ================
const collectingDiag = ref(false)
const diagText = ref('')
const diagVisible = ref(false)
const copyDiagnostics = async () => {
  if (collectingDiag.value) return
  collectingDiag.value = true
  try {
    const text = await collectDiagnostics()
    const ok = await copyToClipboard(text)
    if (ok) {
      ElMessage.success(store.locales === 'zh' ? '诊断信息已复制，可直接粘贴反馈' : 'Diagnostics copied to clipboard')
    } else {
      // 剪贴板被拒（部分环境没有权限）：把文本摊开，用户自己复制
      diagText.value = text
      diagVisible.value = true
      ElMessage.warning(store.locales === 'zh' ? '无法写入剪贴板，已打开文本，请手动复制' : 'Clipboard unavailable — text opened, copy it manually')
    }
  } catch (e: any) {
    ElMessage.warning((store.locales === 'zh' ? '收集诊断信息失败：' : 'Failed to collect diagnostics: ') + (e?.message || e))
  } finally {
    collectingDiag.value = false
  }
}
const removeWorkspace = (path: string) => {
  ElMessageBox.confirm(
    store.locales === 'zh' ? `确定要从工作区列表中移除 "${path}" 吗？（不会删除磁盘文件）` : `Remove workspace "${path}"? (files on disk are not deleted)`,
    store.locales === 'zh' ? '移除工作区' : 'Remove Workspace',
    { confirmButtonText: store.locales === 'zh' ? '确定' : 'OK', cancelButtonText: store.locales === 'zh' ? '取消' : 'Cancel', type: 'warning' }
  ).then(() => {
    store.removeRoot(path)
    ElMessage.success(store.locales === 'zh' ? '已移除工作区' : 'Workspace removed')
  }).catch(() => {})
}

const openFolder = async function() {
  let path = await getPlatform().dialog.pickDirectory()
  if(path!=null){
    // 添加为新的工作区并设为当前工作区（重复路径仅切换当前工作区，返回 false）
    const isNew = store.addRoot(path)
    newWorkspacePath.value = ''
    if (isNew) {
      ElMessage.success(store.locales === 'zh' ? '已添加工作区' : 'Workspace added')
    } else {
      ElMessage.warning(store.locales === 'zh' ? '该路径已在工作区列表中' : 'This path is already in the workspace list')
    }
  }
}
// 计算属性：根据当前语言获取标题
const getTitle = (item:any) => {
  return store.locales === 'zh' ? item.title_zh : item.title_en
}

/** 当前设置页标题（窄屏内容页的返回按钮与它同一行） */
const activeNavTitle = computed(() => {
  const id = activeNav.value
  for (const group of navTreeAll.value) {
    if (group.id === id) return getTitle(group)
    const child = group.children?.find((c) => c.id === id)
    if (child) return getTitle(child)
  }
  return ''
})

// 功能开关：控制 App.vue 导航栏按钮的显示/隐藏
// 主面板（与 store 的 MAIN_PANEL_KEYS 对齐）走 hiddenNav；非主面板但占用导航栏的入口（浏览器 Agent / 待我处理）走 hiddenExtras
const EXTRA_NAV_KEYS = ['agent', 'attention']
const navSwitches = computed(() => {
  const zh = store.locales === 'zh'
  const panels: { key: string; icon: string; label: string }[] = [
    { key: '主页', icon: 'fa fa-home', label: zh ? '主页' : 'Home' },
    { key: '知识管理', icon: 'fa fa-book', label: zh ? '知识管理' : 'Knowledge Management' },
    { key: '知识处理', icon: 'fa fa-layer-group', label: zh ? '知识库' : 'Knowledge Base' },
    { key: 'attention', icon: 'fa fa-inbox', label: zh ? '待我处理' : 'Needs me' },
    { key: 'agent', icon: 'fa fa-globe', label: zh ? '浏览器 Agent' : 'Browser Agent' }
  ]
  return panels.map(p => (EXTRA_NAV_KEYS.indexOf(p.key) !== -1
    ? { ...p, on: store.isExtraVisible(p.key), toggle: () => store.toggleExtra(p.key) }
    : { ...p, on: store.isNavVisible(p.key), toggle: () => store.toggleNav(p.key) }))
})

/** 注册表里是否还有可见的主面板（内置四个模块 + 插件面板；插件面板在「插件 → 管理」里启停，不在此页关闭） */
const anyVisiblePanel = () => panelKeys().some(k => store.isNavVisible(k))

/**
 * 功能开关点击：先切换，再判断「一个可用页面都不剩」——全部内置模块被关闭且没有插件面板时，
 * 主界面会进入空导航状态（App.vue 显示空导航提醒），
 * 设置页这里立刻给出一次同样的提醒，避免用户在独立设置窗口里看不出后果。
 */
const toggleNavSwitch = (sw: { key: string; label: string; toggle: () => void }) => {
  sw.toggle()
  if (anyVisiblePanel()) return
  ElMessage.warning({
    message: store.locales === 'zh'
      ? '所有主界面功能都已关闭，且没有启用的插件面板：主界面已没有可用页面。请重新开启一个模块，或在「插件 → 管理」中启用插件。'
      : 'All main-panel features are off and no plugin panel is enabled, so the main window has no usable page. Turn a module back on, or enable a plugin under Plugins → Manage.',
    duration: 6000,
  })
}

// 自定义主题色配置（设置页「自定义」主题色卡：色块 + 名称 + 十六进制值）
// UIColorKey 限定为 store.UI 中可编辑的 6 个颜色键，保证 store.UI[key] 索引类型安全
type UIColorKey = 'backgroundColor' | 'borderColor' | 'menuColor' | 'menuActiveColor' | 'fontColor' | 'fontActiveColor'

const customColors = computed<{ key: UIColorKey; label: string }[]>(() => [
  { key: 'backgroundColor', label: store.locales === 'zh' ? '背景颜色' : 'Background Color' },
  { key: 'menuColor', label: store.locales === 'zh' ? '菜单颜色' : 'Menu Color' },
  { key: 'menuActiveColor', label: store.locales === 'zh' ? '菜单激活色' : 'Active Menu Color' },
  { key: 'fontColor', label: store.locales === 'zh' ? '字体颜色' : 'Text Color' },
  { key: 'fontActiveColor', label: store.locales === 'zh' ? '激活字体色' : 'Active Text Color' },
  { key: 'borderColor', label: store.locales === 'zh' ? '边框颜色' : 'Border Color' }
])

// 主题选项：内置主题 + 用户自建主题（不再使用单一「自定义」下拉）
const themeOptions = computed(() => [
  ...Object.keys(THEMES),
  ...(Array.isArray(store.UI.customThemes) ? store.UI.customThemes.map((t: any) => String(t.name || '')) : []),
])
/** 该主题名是否用户自建 */
const isCustomThemeName = (t: string): boolean =>
  Array.isArray(store.UI.customThemes) && store.UI.customThemes.some((x: any) => x?.name === t)
// 主题显示名（中文直接用主题名；英文用 THEMES 内置 labelEn，自建主题用用户命名）
const themeLabel = (t: string) => {
  if (store.locales === 'zh') return t
  return THEMES[t]?.labelEn || t
}
/** 主题卡片的色块预览（自建主题 / 旧「自定义」用当前颜色） */
const themeSwatch = (t: string): string => {
  const custom = Array.isArray(store.UI.customThemes)
    ? store.UI.customThemes.find((x: any) => x?.name === t)
    : null
  const th: any = THEMES[t] || custom
  if (!th) {
    return `linear-gradient(135deg, ${store.UI.backgroundColor} 0 45%, ${store.UI.menuColor} 45% 72%, ${store.UI.fontActiveColor} 72%)`
  }
  return `linear-gradient(135deg, ${th.backgroundColor} 0 45%, ${th.menuColor} 45% 72%, ${th.fontActiveColor} 72%)`
}
const pickTheme = (t: string) => {
  if (store.UI.theme === t) return
  store.UI.theme = t
  store.changeTheme()
}
/** 添加主题弹窗：名称 + 6 个颜色 + 实时预览 */
const themeDraftVisible = ref(false)
const themeDraftName = ref('')
const themeDraft = ref<Record<string, string>>({})
const openAddTheme = () => {
  const zh = store.locales === 'zh'
  themeDraftName.value = zh ? `我的主题 ${(store.UI.customThemes?.length || 0) + 1}` : `My Theme ${(store.UI.customThemes?.length || 0) + 1}`
  themeDraft.value = {
    backgroundColor: store.UI.backgroundColor,
    menuColor: store.UI.menuColor,
    menuActiveColor: store.UI.menuActiveColor,
    fontColor: store.UI.fontColor,
    fontActiveColor: store.UI.fontActiveColor,
    borderColor: store.UI.borderColor,
  }
  themeDraftVisible.value = true
}
const closeAddTheme = () => { themeDraftVisible.value = false }
const confirmAddTheme = () => {
  const zh = store.locales === 'zh'
  const name = themeDraftName.value.trim()
  if (!name) { ElMessage.warning(zh ? '请输入主题名' : 'Please enter a theme name'); return }
  if (THEMES[name] || name === '自定义' || isCustomThemeName(name)) {
    ElMessage.warning(zh ? '主题名已存在' : 'Theme name already exists')
    return
  }
  if (!store.addCustomTheme(name, themeDraft.value)) {
    ElMessage.warning(zh ? '主题名已存在' : 'Theme name already exists')
    return
  }
  themeDraftVisible.value = false
}
/** 删除自建主题（当前主题会被删除时切回默认浅蓝） */
const removeTheme = async (name: string) => {
  const zh = store.locales === 'zh'
  try {
    await ElMessageBox.confirm(
      zh ? `删除主题「${name}」？` : `Delete theme “${name}”?`,
      zh ? '删除主题' : 'Delete Theme',
      { confirmButtonText: zh ? '删除' : 'Delete', cancelButtonText: zh ? '取消' : 'Cancel', type: 'warning' },
    )
    store.removeCustomTheme(name)
  } catch { /* 取消 */ }
}
/** 恢复默认主题：删除全部自建主题并切回浅蓝 */
const resetThemes = async () => {
  const zh = store.locales === 'zh'
  try {
    await ElMessageBox.confirm(
      zh ? '恢复默认主题？将删除全部自建主题并切回「浅蓝」，内置主题不受影响。' : 'Restore default themes? All custom themes will be deleted and the theme resets to Light Blue; built-in themes are untouched.',
      zh ? '恢复默认' : 'Restore Defaults',
      { confirmButtonText: zh ? '恢复' : 'Restore', cancelButtonText: zh ? '取消' : 'Cancel', type: 'warning' },
    )
    store.resetCustomThemes()
  } catch { /* 取消 */ }
}

// 监听模型类型变化，重置连接状态
watch(() => store.AIconfig.llm.type, (newType, oldType) => {
  store.AIconfig.llm.online = false
  // 只有在真正切换类型时才清空，而不是在初始化时
  if (oldType && oldType !== newType) {
    switch(newType) {
      case 'ollama':
        // 不要清空模型，只清空可用列表
        store.AIconfig.llm.ollama.available_models = []
        break
      case 'openai':
        store.AIconfig.llm.openai.available_models = []
        break
      case 'deepseek': {
        // 单来源：清空当前接口样式对应配置块的模型列表
        const dsTarget = deepSeekApiStyle(store.AIconfig.llm) === 'responses'
          ? store.AIconfig.llm.deepseekResponses
          : store.AIconfig.llm.deepseek
        dsTarget.available_models = []
        break
      }
      case 'gpustack':
        store.AIconfig.llm.gpustack.available_models = []
        break
    }
  }
})

// ================ Python环境设置相关代码 ================

// Python安装状态
const pythonInstallation = ref({
  installed: false,
  version: null,
  command: null
})

// 检查Python安装状态
const checkPythonInstallation = async () => {
  try {
    const result = await getPlatform().host.python.checkInstallation()
    pythonInstallation.value = result
    return result
  } catch (error) {
    console.error('检查Python安装失败:', error)
    return {
      installed: false,
      version: null,
      command: null
    }
  }
}

// 环境切换（Codex sandbox_mode 三态：safe=只读 / workspace=工作区写入 / trusted=完全访问）
const handleEnvironmentChange = async (envType: 'safe' | 'workspace' | 'trusted') => {
  store.pythonSandbox = envType
  // 立即落盘并广播：设置界面是独立窗口，而 Agent / 工作流在主窗口里执行，
  // 不写盘的话主窗口那半边仍用旧档位（选了「完全访问」也会被沙箱拒绝）。
  store.saveConfig()
}

// 新聊天默认权限：已有各自权限卡片（permissionPreset）的聊天不受这里的修改影响。
const approvalPolicyLabel = computed(() => {
  const zh = store.locales === 'zh'
  if ((store.pythonSandbox || 'workspace') === 'trusted') return zh ? '直接放行' : 'No Ask'
  return zh ? '请求时询问' : 'On Request'
})

// 权限策略说明（随执行环境实时变化，各环境有不同介绍）
const approvalPolicyDescription = computed(() => {
  const zh = store.locales === 'zh'
  const env = store.pythonSandbox || 'workspace'
  if (env === 'trusted') {
    return zh
      ? '完全访问：文件/命令直接放行；需要审批的操作自动拒绝（never）。'
      : 'Full access: file/commands run directly; operations that require approval are rejected (never).'
  }
  if (env === 'workspace') {
    return zh
      ? '工作区写入：只允许工作区内的文件写入；越界或提权操作逐次询问（ask）。'
      : 'Workspace write: writes stay inside the workspace; wider retries require approval (ask).'
  }
  return zh
    ? '只读：不改文件、不执行命令；更宽操作逐次询问（ask）。'
    : 'Read-only: no file changes or commands; wider retries require approval (ask).'
})

// 环境能力介绍（随执行环境实时变化，各环境有不同介绍）
const environmentCapabilitySummary = computed(() => {
  const zh = store.locales === 'zh'
  const env = store.pythonSandbox || 'workspace'
  if (env === 'trusted') {
    return zh
      ? '真实 enforcement：无 OS 级隔离；内置工具不限制路径。'
      : 'Actual enforcement: no OS isolation; built-in tools do not restrict paths.'
  }
  if (env === 'workspace') {
    return zh
      ? '真实 enforcement：内置文件工具由应用层强制工作区边界；Python 为解释器级 partial；尚非 OS 沙箱。'
      : 'Actual enforcement: built-in file tools enforce a workspace boundary in-app; Python is interpreter-level partial; not an OS sandbox yet.'
  }
  return zh
    ? '真实 enforcement：内置文件工具拒绝写入（应用层）；Python 为解释器级限制；尚非 OS 沙箱。'
    : 'Actual enforcement: built-in file tools deny writes in-app; Python has interpreter-level limits; not an OS sandbox yet.'
})
// ================ localStorage 占用统计（初始化按钮中显示） ================
// 容量上限与格式化见 @/lib/settingsData（与「数据」页同一口径）
const localStorageLimitText = `${LOCAL_STORAGE_LIMIT / (1024 * 1024)} MB`
const localStorageBytes = ref(0)

// 统计当前 localStorage 全部键值对占用（字节）
const refreshLocalStorageUsage = () => { localStorageBytes.value = lsTotalBytes() }

// 按钮中的占用文本，如 "24.5 KB / 100 MB · 0.02%"
const localStorageUsageText = computed(() => {
  const pct = (localStorageBytes.value / LOCAL_STORAGE_LIMIT) * 100
  return `${formatBytes(localStorageBytes.value)} / ${localStorageLimitText} · ${pct < 0.01 ? '<0.01' : pct.toFixed(1)}%`
})

// 进度条宽度百分比（0~100）
const localStoragePct = computed(() => {
  return Math.min((localStorageBytes.value / LOCAL_STORAGE_LIMIT) * 100, 100)
})

// ================ 「数据」页已拆为独立模块 ================
// 数据总览 / 数据清单 / 按类导入导出 → DataSettings.vue；共用工具函数 → @/lib/settingsData。


// 本机数据概览文本（初始化确认框用）：列出会被清空的各类数据数量
// 聊天存档已迁到主进程：模板里要同步读取，所以启动时拉一份概况缓存（chats/messages 计数）
const chatStat = ref({ chats: 0, messages: 0 })
void chatArchiveStat().then((s) => {
  chatStat.value = { chats: s.chats, messages: s.messages || 0 }
}).catch(() => { /* 读不到就保持 0 */ })

const localDataSummary = (): string => {
  const zh = store.locales === 'zh'
  const parts = [
    zh ? `聊天 ${chatStat.value.chats} 个会话（${chatStat.value.messages} 条消息）` : `chats: ${chatStat.value.chats} (${chatStat.value.messages} messages)`,
    zh ? `Agent 预设 ${countEntries(readLsJson('agentPresets'))} 个` : `agent presets: ${countEntries(readLsJson('agentPresets'))}`,
    zh ? `MCP ${countEntries(readLsJson('mcpServers'))} 个` : `MCP servers: ${countEntries(readLsJson('mcpServers'))}`,
  ]
  return parts.join(zh ? ' · ' : ' · ')
}

// 初始化确认（提示当前本机数据数量与占用，避免用户没备份就清空）
// 说明：消息用 HTML 换行（dangerouslyUseHTMLString），因为弹框内容渲染在 <p> 里、\n 会被折叠
const handleInitConfig = async () => {
  refreshLocalStorageUsage()
  const usage = localStorageUsageText.value
  const summary = localDataSummary()
  try {
    await ElMessageBox.confirm(
      store.locales === 'zh'
        ? `确定要初始化吗？所有配置将被清除，应用将自动重启。<br/>当前本机数据：${summary}（共 ${usage}）`
        : `Are you sure to initialize? All configurations will be cleared and the app will restart.<br/>Local data: ${summary} (${usage} in total)`,
      store.locales === 'zh' ? '提示' : 'Confirm',
      {
        dangerouslyUseHTMLString: true,
        confirmButtonText: store.locales === 'zh' ? '确定' : 'OK',
        cancelButtonText: store.locales === 'zh' ? '取消' : 'Cancel',
        type: 'warning',
      }
    )
    store.initConfig()
  } catch {
    // 用户取消操作，不做处理
  }
}

// 清空全部聊天记录
const handleClearChats = async () => {
  try {
    await ElMessageBox.confirm(
      store.locales === 'zh'
        ? '确定清空全部聊天记录吗？所有聊天与对话内容将被永久删除（不可恢复）。'
        : 'Clear all chat history? All chats and messages will be permanently deleted.',
      store.locales === 'zh' ? '提示' : 'Confirm',
      {
        confirmButtonText: store.locales === 'zh' ? '确定' : 'OK',
        cancelButtonText: store.locales === 'zh' ? '取消' : 'Cancel',
        type: 'warning',
      }
    )
    store.clearAllChats()
    ElMessage.success(store.locales === 'zh' ? '已清空全部聊天记录' : 'All chat history cleared')
    refreshLocalStorageUsage()
  } catch {
    // 用户取消操作，不做处理
  }
}

// ================ 聊天记录导入 / 导出 ================
// 聊天备份（导出/合并导入）与文件读写工具已抽到 @/lib/settingsData：
// readStoredChats / writeStoredChats / exportChats / importChats / saveTextFile / stampText / JSON_FILTERS / MD_FILTERS
// （数据页 DataSettings.vue 与下方「导出 Markdown」共用同一套实现）

// ================ 导出为 Markdown（人类可读归档；完整字段备份请用数据页的「导出聊天记录」） ================

/** 本地时间文本：YYYY-MM-DD HH:mm:ss */
const fmtDateTime = (ts?: number) => {
  const n = Number(ts)
  if (!n || !isFinite(n)) return ''
  const d = new Date(n)
  const p = (v: number) => String(v).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** 会话模式显示名 */
const CHAT_MODE_LABEL: Record<string, string> = {
  normal: '对话', retrieval: '知识库', workflow: '工作流', skill: '技能', agent: '智能体', agent2: '智能体', swarm: '集群',
}

/** 单个会话 → Markdown 片段（图片附件与工具入参不写入，避免体积失控；完整备份请用「导出聊天」） */
const chatToMarkdown = (chat: any, parentTitle = ''): string => {
  const zh = store.locales === 'zh'
  const lines: string[] = []
  lines.push(`## ${String(chat?.title || '').trim() || (zh ? '(未命名会话)' : '(untitled)')}`, '')
  const msgs: any[] = Array.isArray(chat?.messages) ? chat.messages : []
  const meta: string[] = []
  if (chat?.mode) meta.push(`${zh ? '模式' : 'Mode'}：${CHAT_MODE_LABEL[String(chat.mode)] || chat.mode}`)
  if (chat?.createdAt) meta.push(`${zh ? '创建' : 'Created'}：${fmtDateTime(chat.createdAt)}`)
  if (parentTitle) meta.push(`${zh ? '分支自' : 'Branch of'}：${parentTitle}`)
  meta.push(`${zh ? '消息' : 'Messages'}：${msgs.length}`)
  lines.push(`> ${meta.join(' · ')}`, '')
  for (const m of msgs) {
    const role = m?.role === 'user' ? (zh ? '用户' : 'User') : (m?.role === 'assistant' ? (zh ? '助手' : 'Assistant') : (zh ? '系统' : 'System'))
    const head = [fmtDateTime(m?.timestamp), m?.model].filter(Boolean).join(' · ')
    lines.push(`### ${role}${head ? `  <sub>${head}</sub>` : ''}`, '')
    const content = String(m?.content ?? '').trim()
    if (content) lines.push(content, '')
    const atts: any[] = Array.isArray(m?.fileAttachments) ? m.fileAttachments : []
    if (atts.length) {
      lines.push(zh ? '附件：' : 'Attachments:')
      for (const f of atts) lines.push(`- ${f?.name || (zh ? '未命名' : 'unnamed')}${f?.charCount ? `（${f.charCount} ${zh ? '字' : 'chars'}）` : ''}`)
      lines.push('')
    }
    if (Array.isArray(m?.images) && m.images.length) {
      lines.push(`> ${zh ? `含图片 ${m.images.length} 张（未写入 Markdown，完整备份请用「导出聊天」）` : `${m.images.length} image(s) omitted; use "Export Chats" for a full backup`}`, '')
    }
    if (m?.kbInfo?.kbPath) {
      const hits = Array.isArray(m.kbInfo.relevantBlocks) ? m.kbInfo.relevantBlocks.length : 0
      lines.push(`> ${zh ? '知识库' : 'Knowledge base'}：${m.kbInfo.kbPath}${hits ? `（${zh ? '命中' : 'hits'} ${hits}）` : ''}`, '')
    }
    const units: any[] = Array.isArray(m?.executionUnits) ? m.executionUnits : []
    if (units.length) {
      const ok = units.filter((u: any) => u?.status === 'success').length
      lines.push(`> ${zh ? '执行单元' : 'Execution units'}：${units.length}（${zh ? '成功' : 'ok'} ${ok}）`)
      for (const u of units) {
        const name = String(u?.name || u?.description || u?.stepType || u?.id || (zh ? '步骤' : 'step'))
        const st = u?.status === 'success' ? (zh ? '成功' : 'ok') : (u?.status === 'error' ? (zh ? '失败' : 'failed') : (zh ? '未完成' : 'pending'))
        lines.push(`> - ${name}：${st}${u?.error ? ` — ${String(u.error).slice(0, 120)}` : ''}`)
      }
      lines.push('')
    }
    const tk = m?.tokenStats
    if (tk?.totalTokens) {
      lines.push(`> tokens：${zh ? '输入' : 'in'} ${tk.promptTokens} / ${zh ? '输出' : 'out'} ${tk.completionTokens} / ${zh ? '合计' : 'total'} ${tk.totalTokens}`, '')
    }
  }
  return lines.join('\n')
}

/** 导出全部聊天记录为 Markdown：一个文件汇总所有会话，按创建时间排序并标注分支来源 */
const handleExportChatsMarkdown = async () => {
  const zh = store.locales === 'zh'
  const list = await readStoredChats()
  if (!list.length) {
    ElMessage.warning(zh ? '当前没有聊天记录可导出' : 'No chat history to export')
    return
  }
  const titleOf = (id: string) => {
    const p = list.find((c: any) => String(c?.id ?? '') === id)
    return p ? (String(p.title || '').trim() || (zh ? '(未命名会话)' : '(untitled)')) : ''
  }
  const sorted = [...list].sort((a: any, b: any) => Number(a?.createdAt || 0) - Number(b?.createdAt || 0))
  const head = [
    `# ${zh ? '聊天记录导出' : 'Chat History Export'}`,
    '',
    `> ${zh ? '导出时间' : 'Exported'}：${fmtDateTime(Date.now())} · ${zh ? '会话' : 'Chats'}：${sorted.length}`,
    '',
    '',
  ].join('\n')
  const body = sorted.map((c: any) => {
    const pid = c?.parentId != null ? String(c.parentId) : ''
    return chatToMarkdown(c, pid ? titleOf(pid) : '')
  }).join('\n---\n\n')
  try {
    const target = await saveTextFile(`ai-chats-${stampText()}.md`, head + body + '\n', 'text/markdown', MD_FILTERS)
    if (target === null) return
    ElMessage.success(zh ? `已导出 ${sorted.length} 个聊天为 Markdown${target ? ` → ${target}` : ''}` : `Exported ${sorted.length} chats as Markdown${target ? ` → ${target}` : ''}`)
  } catch (e: any) {
    ElMessage.error((zh ? '导出失败：' : 'Export failed: ') + (e?.message || String(e)))
  }
}

// ================ 数据管理与备份 ================
// 打开数据目录 / 清理缓存 / 清空会话日志 / 各类数据导入导出，均已归入「通用 → 数据」页（DataSettings.vue）。

/** 在系统文件管理器中打开某个工作区文件夹（工作区行右侧按钮；仅桌面版） */
const openWorkspaceFolder = async (p: string) => {
  const zh = store.locales === 'zh'
  if (!hasCapability('shell.systemOpen')) {
    ElMessage.warning(zh ? '浏览器模式下无法打开本机文件夹' : 'Not available in browser mode')
    return
  }
  try {
    const res = await getPlatform().shell.openWithSystemApp(p)
    if (res && res.success === false) ElMessage.error((zh ? '打开失败：' : 'Failed: ') + (res.error || ''))
  } catch (e: any) {
    ElMessage.error((zh ? '打开失败：' : 'Failed: ') + (e?.message || String(e)))
  }
}

// 恢复默认 AI 配置
const handleResetAIconfig = async () => {
  try {
    await ElMessageBox.confirm(
      store.locales === 'zh'
        ? '确定恢复默认 AI 配置吗？所有模型来源、API 密钥与参数设置将被重置为出厂默认值。'
        : 'Reset AI config to defaults? All model sources, API keys and parameters will be reset.',
      store.locales === 'zh' ? '提示' : 'Confirm',
      {
        confirmButtonText: store.locales === 'zh' ? '确定' : 'OK',
        cancelButtonText: store.locales === 'zh' ? '取消' : 'Cancel',
        type: 'warning',
      }
    )
    store.resetAIconfig()
    ElMessage.success(store.locales === 'zh' ? '已恢复默认 AI 配置' : 'AI config reset to defaults')
  } catch {
    // 用户取消操作，不做处理
  }
}

// 关闭设置：独立窗口模式关闭窗口；主窗口浮层模式隐藏浮层
const closeSettings = () => {
  if (props.standalone && hasCapability('window.chrome')) {
    store.saveConfig()
    getPlatform().window.close().catch(() => {})
    return
  }
  store.settingsOpen = false
}

// ================ 独立窗口按钮（standalone 模式下显示在顶栏右侧） ================
const isMaximized = ref(false)
const minimizeWindow = () => {
  getPlatform().window.minimize().catch(() => {})
}
const maximizeWindow = () => {
  isMaximized.value = !isMaximized.value
  getPlatform().window.toggleMaximize().catch(() => {})
}

// 独立窗口的系统菜单/任务栏标题（index.html 的 <title>AI-KM</title> 会覆盖主进程设置的标题）
const syncWindowTitle = () => {
  if (!props.standalone) return
  document.title = store.locales === 'zh' ? '设置' : 'Settings'
}
watch(() => store.locales, syncWindowTitle)

// 全屏切换（桌面版：通过主进程切换窗口全屏；顶栏已无全屏按钮，统一在此操作）
const isFullscreen = ref(false)
const toggleFullscreen = async () => {
  if (!hasCapability('window.chrome')) return
  isFullscreen.value = await getPlatform().window.toggleFullscreen()
}

// Esc 键关闭设置面板（浮层模式；独立窗口下设置内的弹窗本身用 Esc 取消，故不响应关窗）
const onSettingsKeydown = (e: KeyboardEvent) => {
  if (props.standalone) return
  if (e.key === 'Escape') closeSettings()
}

// ================ 窗口缩放 ================
// 缩放值以百分比存储（store.UI.windowZoom，默认 100 = 100%）
const ZOOM_PCT_MIN = 50
const ZOOM_PCT_MAX = 200

// 同步当前生效的缩放因子到输入框（桌面读主进程 zoomFactor；安卓/网页读根元素 CSS zoom）
const syncWindowZoom = async () => {
  try {
    const factor = await getPlatform().window.getZoom()
    if (typeof factor === 'number') {
      store.UI.windowZoom = Math.round(factor * 100)
    }
  } catch (e) {
    console.error('获取窗口缩放失败:', e)
  }
}

// 应用缩放（百分比 → 桌面改主进程 zoomFactor；安卓/网页改根元素 CSS zoom）
const applyWindowZoom = (pct: number) => {
  const clamped = Math.min(ZOOM_PCT_MAX, Math.max(ZOOM_PCT_MIN, Math.round(pct)))
  store.UI.windowZoom = clamped
  getPlatform().window.setZoom(clamped / 100).catch((e: any) => {
    console.error('设置窗口缩放失败:', e)
  })
}

// 输入框直接输入缩放百分比（change 时应用）
const onZoomInput = () => {
  applyWindowZoom(store.UI.windowZoom || 100)
}

// 步进调整（±10%）
const zoomStep = (step: number) => {
  applyWindowZoom((store.UI.windowZoom || 100) + step)
}

// 重置为 100%
const resetZoom = () => {
  applyWindowZoom(100)
}

// ================ 关闭按钮行为（直接退出 / 折叠到托管区） ================
// 主进程是唯一事实源（userData/app-behavior.json）：设置页只负责读写它，
// 并把生效值回写到 store.UI.closeToTray（主窗口据此决定“有任务时是否二次确认”）。
const syncCloseBehavior = async () => {
  if (!aikmIpcAvailable()) return
  try {
    const res = await getPlatform().app.getBehavior()
    if (res && typeof res.closeToTray === 'boolean') store.UI.closeToTray = res.closeToTray
  } catch (e) {
    console.error('获取关闭按钮行为失败:', e)
  }
}

const applyCloseBehavior = async () => {
  const zh = store.locales === 'zh'
  const want = !!store.UI.closeToTray
  if (!aikmIpcAvailable()) {
    store.UI.closeToTray = false
    ElMessage.warning(zh ? '浏览器模式下无法折叠到托管区' : 'Not available in browser mode')
    return
  }
  try {
    const res = await getPlatform().app.setBehavior({ closeToTray: want })
    const actual = !!(res && res.closeToTray)
    store.UI.closeToTray = actual
    store.saveConfig()
    if (want && !actual) {
      ElMessage.error(zh
        ? '当前系统环境不支持托盘，已保持“直接退出”'
        : 'Tray is unavailable on this system; kept “Quit directly”')
    } else {
      ElMessage.success(actual
        ? (zh ? '已开启：点击关闭按钮将折叠到托管区，后台任务继续运行' : 'Enabled: the close button now collapses to the tray')
        : (zh ? '已关闭：点击关闭按钮将直接退出软件' : 'Disabled: the close button now quits the app'))
    }
  } catch (e: any) {
    store.UI.closeToTray = !want
    ElMessage.error((zh ? '设置失败：' : 'Failed: ') + (e?.message || e))
  }
}

/**
 * 窗口交互模式切换：保存并提示「下一次打开」的落点。
 * 不强制关闭当前设置窗口——用户可能只是先改配置；桌面从单窗口切回多窗口后，
 * 下一次打开设置就会回到独立窗口（见 store.openSettings）。
 */
const onWindowModeChange = () => {
  const zh = store.locales === 'zh'
  store.saveConfig()
  const single = store.singleWindowMode
  ElMessage.success(zh
    ? (single
      ? '已切换为单窗口模式：文件在标签页打开，设置与插件以页面内浮层显示'
      : (hasCapability('window.chrome')
        ? '已切换为多窗口模式：设置 / 插件面板 / 其它模块打开的文件各开独立窗口'
        : '当前环境没有窗口壳，仍按单窗口方式工作'))
    : (single
      ? 'Single-window mode: files open in tabs, Settings and plugins appear in-page'
      : 'Multi-window mode: Settings, plugin panels and files from other modules get their own windows'))
}

// 配置随软件分发（下拉：关闭 / 开启）：开启后界面配置保存到软件根目录 interface-config.json，便于整机分发
const onPortableConfigChange = async (e: Event) => {
  const el = e.target as HTMLSelectElement
  const on = el.value === '1'
  if (on === store.interfaceConfigMode) return
  try {
    if (on) {
      const res = await store.setInterfaceConfigMode(true)
      ElMessage.success(
        store.locales === 'zh'
          ? '已开启：界面配置将保存到软件根目录\n' + res.path
          : 'Enabled: interface config will be saved to\n' + res.path
      )
    } else {
      await store.setInterfaceConfigMode(false)
      ElMessage.success(store.locales === 'zh' ? '已关闭：界面配置回到本机保存' : 'Disabled: interface config saved locally')
    }
  } catch (e: any) {
    // 失败时把下拉回退到实际状态（不跟着用户选的那项走，避免“看着开了其实没开”）
    el.value = store.interfaceConfigMode ? '1' : '0'
    ElMessage.error(store.locales === 'zh' ? '开启失败：' + (e?.message || e) : 'Failed: ' + (e?.message || e))
  }
}

// ================ Word 导出模板（公文/中文论文/英文论文/自定义 .docx，控制三处「导出为 Word」） ================
const wordExportTemplates = [
  { key: 'gongwen', labelZh: '公文（GB/T 9704-2012）', labelEn: 'Official (GB/T 9704-2012)' },
  { key: 'cn', labelZh: '中文论文（GB/T 7713.2-2022 参考）', labelEn: 'Chinese Paper' },
  { key: 'en', labelZh: '英文论文（APA 7th）', labelEn: 'English Paper (APA 7th)' },
  { key: 'custom', labelZh: '自定义 Word 模板', labelEn: 'Custom Word Template' },
]
const chooseWordExportStyle = async () => {
  if (!hasCapability('dialog.native')) return
  const path = await getPlatform().dialog.pickFile({
    filters: [{ name: 'Word 样式模板', extensions: ['docx'] }],
    properties: ['openFile'],
  })
  if (path) {
    store.UI.wordExportStylePath = path
    store.saveConfig()
    ElMessage.success(store.locales === 'zh' ? '已选择 Word 导出样式' : 'Word export style set')
  }
}
const clearWordExportStyle = () => {
  store.UI.wordExportStylePath = ''
  store.saveConfig()
  ElMessage.success(store.locales === 'zh' ? '已恢复默认样式' : 'Back to default style')
}

// ================ 离线地图包（MBTiles）管理 ================
let mbSources = ref([]) as any
let mbUnsub: (() => void) | null = null
const fmtMbSize = (b: number) => (b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : (b / 1024).toFixed(0) + ' KB')
const refreshMapTiles = async () => {
  try {
    mbSources.value = (await aikmDsh?.mapTiles?.list?.()) || []
  } catch (e) {
    mbSources.value = []
  }
}
const mountMapTile = async () => {
  try {
    const added = await aikmDsh?.mapTiles?.add?.()
    if (added) {
      await refreshMapTiles()
      ElMessage.success(store.locales === 'zh' ? `已挂载地图包：${added.name}` : `Mounted: ${added.name}`)
    }
  } catch (e: any) {
    ElMessage.error(store.locales === 'zh' ? '挂载失败：' + (e?.message || e) : 'Mount failed: ' + (e?.message || e))
  }
}
const unmountMapTile = async (id: string, name: string) => {
  try {
    await ElMessageBox.confirm(
      store.locales === 'zh' ? `确定移除地图包「${name}」？对应文件将被删除。` : `Remove map "${name}"? The file will be deleted.`,
      store.locales === 'zh' ? '移除地图包' : 'Remove map',
      { type: 'warning' }
    )
  } catch {
    return
  }
  try {
    await aikmDsh?.mapTiles?.remove?.(id)
    await refreshMapTiles()
    ElMessage.success(store.locales === 'zh' ? '已移除' : 'Removed')
  } catch (e: any) {
    ElMessage.error(store.locales === 'zh' ? '移除失败：' + (e?.message || e) : 'Remove failed: ' + (e?.message || e))
  }
}

// 其它窗口广播主题/语言时跟随（载荷 { ui, locales }；applyThemeFromBroadcast 内含抑制标志，不会回环广播）
const onPeerThemeChanged = (payload: any) => {
  store.applyThemeFromBroadcast(payload)
}

/** theme-changed 广播退订句柄（设置独立窗口挂载时登记） */
let unsubPeerTheme: (() => void) | null = null

/**
 * 窗口被系统关闭（Alt+F4 / 主进程销毁）时 Vue 的 onBeforeUnmount 不一定执行，
 * 设置页里有大量 v-model 输入靠「某次 saveConfig」顺带落盘。这里补一道 beforeunload，
 * 保证最后一次编辑能写进存档（saveConfig 内部有多窗口三路比较，不会覆盖别处的新值）。
 */
const flushSettingsOnUnload = () => { try { store.saveConfig() } catch { /* 忽略 */ } }

// 组件挂载时初始化
onMounted(async () => {
    // Esc 键关闭设置面板
    window.addEventListener('keydown', onSettingsKeydown)
    // 系统级关闭（Alt+F4）不保证跑 onBeforeUnmount：补一道落盘
    window.addEventListener('beforeunload', flushSettingsOnUnload)

    if (props.standalone) {
      // 独立窗口：顶栏即拖动区，窗口标题显示「设置」
      syncWindowTitle()
      // 独立窗口不持久化标签栏：避免关闭设置窗口时把主窗口的标签写回共享 localStorage
      store.setPersistTabs(false)
      // 同理不持久化主面板导航 mainPanel：否则关闭设置窗口会把主窗口导航覆盖回旧值
      store.setPersistMainPanel(false)
      // 同理不持久化工作区键（root/roots/path/remoteRoots）：设置窗口持有的可能是陈旧副本，
      // 保存任意配置（如编辑智能体预设）都会把主窗口的工作区列表覆盖回去（表现为「工作区路径被清空」）。
      // 本窗口里增删/切换工作区走 store.saveWorkspace()，仍会正常落盘并通知主窗口。
      store.setPersistWorkspace(false)
      // 本窗口为「设置写盘方」：每次保存后广播配置变更，主窗口据此重新同步（模型/工具/MCP/预设等）
      store.setSettingsConfigWriter(true)
      // 首次定位（主进程 hash 传入，如从 AgentSwarm 跳「预设」）
      applyNav(props.initialNav || '')
      // 设置窗口已存在时再次被要求跳转（主窗口再次点「设置 → 工具/MCP/技能」等）
      getPlatform().events.on('settings:navigate', (nav: any) => applyNav(String(nav ?? '')))
      // 其它窗口（主窗口内的设置页）改主题/语言时本窗口跟随（广播载荷 { ui, locales }）
      unsubPeerTheme = getPlatform().events.on('theme-changed', onPeerThemeChanged)
    }

    // 同步窗口缩放比例（主进程缩放广播在 App.vue 全局监听，避免重复注册）
    syncWindowZoom()

    // 同步关闭按钮行为（主进程配置为准）
    syncCloseBehavior()

    // 刷新 localStorage 占用统计
    refreshLocalStorageUsage()

    // 检查Python安装状态
    await checkPythonInstallation()
    
    if (store.AIconfig.llm.type === 'ollama') {
      // 先尝试从 localStorage 直接读取保存的模型
      try {
        const savedConfig = localStorage.getItem('AIconfig')
        if (savedConfig) {
          const parsed = JSON.parse(savedConfig)
          if (parsed.llm?.type === 'ollama' && parsed.llm.ollama?.model) {
              const savedModel = parsed.llm.ollama.model
              // 直接设置到 store
              store.AIconfig.llm.ollama.model = savedModel
          }
        }
      } catch (e) {
        console.error('恢复模型失败:', e)
      }
    }

    // 局域网共享/协同/远程文件共享状态已在 CollabSettings 子组件内自行刷新
    // 刷新离线 MBTiles 地图包列表 + 订阅变化
    await refreshMapTiles()
    if (aikmDsh?.mapTiles?.onChange) {
      mbUnsub = aikmDsh.mapTiles.onChange((list: any) => { mbSources.value = list || [] })
    }
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onSettingsKeydown)
  window.removeEventListener('beforeunload', flushSettingsOnUnload)
  unsubPeerTheme?.()
  unsubPeerTheme = null
  mbUnsub?.()
  mbUnsub = null
  store.saveConfig()
})
</script>

<template>
  <div class="settings-wrap" :class="{ standalone, tall: isTallLayout, 'header-hidden': hideHeader || isTallLayout }">
    <!-- 顶部标题栏：标题 + 版本 + 关闭/窗口按钮（独立窗口中整条即为窗口拖动区）
         单窗口模式下由主窗口上方导航栏承担（hideHeader），不再重复显示一条「设置」标题栏 -->
    <div v-if="!hideHeader && !isTallLayout" class="settings-header" :class="{ 'settings-header-drag': standalone }">
      <!-- 细长窗口：内容屏左上角的返回（回到设置分类列表） -->
      <div v-if="isTallLayout && !showNavScreen" class="settings-back" @click="showNavScreen = true"
        :title="store.locales === 'zh' ? '返回设置分类' : 'Back to settings list'">
        <i class="fa fa-arrow-left"></i>
      </div>
      <span class="settings-header-title">
        <i class="fa fa-cogs"></i>
        {{ store.locales === 'zh' ? '设置' : 'Settings' }}
      </span>
      <!-- 版本信息（弱化显示：默认仅版本号，悬停 title 显示构建时间） -->
      <span class="settings-header-version" :title="buildTimeText ? ((store.locales=='zh' ? '构建时间：' : 'Built: ') + buildTimeText) : ''">
        {{ appVersion }}
      </span>
      <!-- 独立窗口：最小化 / 最大化还原 / 关闭窗口（网页端无窗口壳，自动隐藏） -->
      <template v-if="standalone && hasCapability('window.chrome')">
        <div class="settings-winbtn" @click="minimizeWindow" :title="store.locales === 'zh' ? '最小化' : 'Minimize'">
          <i class="fa fa-minus"></i>
        </div>
        <div class="settings-winbtn" @click="maximizeWindow" :title="isMaximized ? (store.locales === 'zh' ? '向下还原' : 'Restore') : (store.locales === 'zh' ? '最大化' : 'Maximize')">
          <i class="fa" :class="isMaximized ? 'fa-compress' : 'fa-window-maximize'"></i>
        </div>
        <div class="settings-winbtn settings-winbtn-close" @click="closeSettings" :title="store.locales === 'zh' ? '关闭设置' : 'Close settings'">
          <i class="fa fa-times"></i>
        </div>
      </template>
      <!-- 单窗口 / 网页端的设置是页面内浮层（不是窗口）：用「返回」而不是窗口关闭 ×，
           避免和右上角的系统窗口关闭按钮混淆。细长窗口内容屏左上角已有「返回分类」，
           右侧必须改成 ×（关闭设置），否则会出现两个一模一样的左箭头。 -->
      <div v-else class="settings-close" @click="closeSettings" :title="isTallLayout ? (store.locales === 'zh' ? '关闭设置' : 'Close settings') : (store.locales === 'zh' ? '返回（关闭设置）' : 'Back (close settings)')">
        <i class="fa" :class="isTallLayout ? 'fa-times' : 'fa-arrow-left'"></i>
      </div>
    </div>
    <!-- 左侧导航栏（细长窗口下与右侧内容各占满整屏互相切换，见 .tall 样式） -->
    <div class="settings-container">
    <div class="settings-nav scoll" v-show="!isTallLayout || showNavScreen">
      <!-- 设置搜索：分类多、面板深，直接按名字跳过去 -->
      <div class="nav-search">
        <i class="fa fa-search"></i>
        <input v-model="navKeyword" :placeholder="store.locales == 'zh' ? '搜索设置项…' : 'Search settings…'"
               @keydown.esc="navKeyword = ''" />
        <i v-if="navKeyword" class="fa fa-times-circle nav-search-clear" :title="store.locales == 'zh' ? '清空' : 'Clear'"
           @click="navKeyword = ''"></i>
      </div>
      <template v-if="navKeyword">
        <div v-for="hit in navSearchHits" :key="hit.id" class="nav-item nav-hit" @click="pickSearchHit(hit.id)"
             :title="hit.group ? `${hit.group} / ${hit.title}` : hit.title">
          <i :class="hit.icon"></i>
          <span>{{ hit.title }}</span>
          <span v-if="hit.group" class="nav-hit-group">{{ hit.group }}</span>
        </div>
        <div v-if="!navSearchHits.length" class="nav-search-empty">
          {{ store.locales == 'zh' ? '没有匹配的设置项' : 'No matching setting' }}
        </div>
      </template>
      <template v-else>
      <template v-for="item in navTreeAll" :key="item.id">
        <!-- 一级分组（可折叠，含二级子项） -->
        <div v-if="item.children && item.children.length" class="nav-group">
          <div class="nav-group-header" @click="toggleGroup(item.id)" :title="getTitle(item)">
            <i :class="item.icon || 'fa fa-folder-open-o'"></i>
            <span>{{ getTitle(item) }}</span>
            <i class="fa nav-group-arrow" :class="expandedGroups.has(item.id) ? 'fa-chevron-down' : 'fa-chevron-right'"></i>
          </div>
          <div v-show="expandedGroups.has(item.id)" class="nav-group-children">
            <div
              v-for="child in item.children"
              :key="child.id"
              class="nav-item nav-item-sub"
              :class="{ active: activeNav === child.id }"
              @click="onNavSelect(child.id, true)"
              :title="getTitle(child)"
            >
              <i :class="child.icon || 'fa fa-angle-right'"></i>
              <span>{{ getTitle(child) }}</span>
            </div>
          </div>
        </div>
        <!-- 一级叶子项 -->
        <div
          v-else
          class="nav-item"
          :class="{ active: activeNav === item.id }"
          @click="onNavSelect(item.id)"
          :title="getTitle(item)"
        >
          <i :class="item.icon"></i>
          <span>{{ getTitle(item) }}</span>
        </div>
      </template>
      </template>
    </div>

    <!-- 右侧设置内容（细长窗口下与左侧导航各占满整屏互相切换，见 .tall 样式） -->
    <div class="settings-content scoll" v-show="!isTallLayout || !showNavScreen">
      <!-- 窄屏内容页：返回按钮放在标题左侧，不做整条标题栏 -->
      <div v-if="isTallLayout && !showNavScreen" class="settings-tall-head">
        <button
          class="settings-tall-back"
          :title="store.locales === 'zh' ? '返回设置分类' : 'Back to settings'"
          @click="showNavScreen = true"
        >
          <i class="fa fa-arrow-left"></i>
        </button>
        <span class="settings-tall-title">{{ activeNavTitle }}</span>
      </div>
      <!-- 系统状态（原「系统配置」改名：Python / 安全策略 / 本地存储等运行状态；随「其他」分区显示） -->
      <div v-if="activeNav === 'other'" class="settings-section">
        <div class="settings-group">
          <h3>{{ store.locales=='zh'?'系统状态' : 'System Status' }}</h3>

          <!-- Python 安装状态 -->
          <div class="form-group">
            <label>{{ store.locales=='zh'?'Python状态' : 'Python Status' }}</label>
            <div class="python-status" :class="{ installed: pythonInstallation.installed, 'not-installed': !pythonInstallation.installed }">
              <i :class="pythonInstallation.installed ? 'fa fa-check-circle' : 'fa fa-times-circle'"></i>
              <span>
                {{ pythonInstallation.installed ? 
                  (store.locales=='zh' ? `已安装 (${pythonInstallation.version})` : `Installed (${pythonInstallation.version})`) : 
                  (store.locales=='zh' ? '未安装' : 'Not installed')
                }}
              </span>
            </div>
          </div>

          <!-- 安全策略（原执行环境） -->
          <div class="form-group">
            <label>{{ store.locales=='zh'?'新聊天默认权限' : 'Default permissions for new chats' }}</label>
            <div class="environment-selector">
              <div 
                class="environment-option"
                :class="{ active: (store.pythonSandbox || 'workspace') === 'safe' }"
                @click="handleEnvironmentChange('safe')"
                :title="store.locales=='zh' ? '只读：内置文件工具拒绝写入；更宽操作逐次询问。当前为应用层策略，尚未接入 OS 级进程沙箱。' : 'Read-only: built-in file tools deny writes; wider retries need approval. Application-level policy, not an OS process sandbox yet.'"
              >
                <i class="fa fa-shield"></i>
                <span>{{ store.locales=='zh' ? '只读安全' : 'Read-only' }}</span>
              </div>
              <div 
                class="environment-option"
                :class="{ active: store.pythonSandbox === 'workspace' }"
                @click="handleEnvironmentChange('workspace')"
                :title="store.locales=='zh' ? '工作区写入：内置文件工具只允许写当前工作区；越界/提权逐次询问，Python 为解释器级限制。尚未接入 OS 级沙箱。' : 'Workspace write: built-in file tools only write inside the current workspace; wider retries need approval; Python is interpreter-level. Not an OS sandbox yet.'"
              >
                <i class="fa fa-pencil-square-o"></i>
                <span>{{ store.locales=='zh' ? '工作区写入' : 'Workspace' }}</span>
              </div>
              <div 
                class="environment-option"
                :class="{ active: store.pythonSandbox === 'trusted' }"
                @click="handleEnvironmentChange('trusted')"
                :title="store.locales=='zh' ? '完全访问：内置工具不限制路径、命令直接放行，需要审批的操作自动拒绝；无 OS 级隔离，请只用于可信任务。' : 'Full access: built-in tools do not restrict paths, commands run directly, approval-required actions are rejected; no OS isolation, trusted tasks only.'"
              >
                <i class="fa fa-unlock"></i>
                <span>{{ store.locales=='zh' ? '完全访问' : 'Full Access' }}</span>
              </div>
            </div>
          </div>

          <!-- 策略描述（原权限策略，由执行环境决定） -->
          <div class="form-group">
            <label>{{ store.locales=='zh'?'策略描述' : 'Policy Description' }}</label>
            <div class="config-description" style="margin-left:0;line-height:1.5;">
              <div v-if="store.pythonSandbox === 'trusted'" class="environment-warning">
                <i class="fa fa-exclamation-triangle"></i>
                <span>{{ store.locales=='zh' ? '警告：此环境无安全限制，请确保代码来源可信' : 'Warning: This environment has no safety restrictions, ensure code is from trusted sources' }}</span>
              </div>
              {{ approvalPolicyLabel }}：{{ approvalPolicyDescription }}
              <br />
              {{ environmentCapabilitySummary }}
            </div>
          </div>

          <!-- 本地存储占用（进度条 + 大小/容量文本） -->
          <div class="form-group">
            <label>{{ store.locales=='zh'?'本地存储' : 'Local Storage' }}</label>
            <div class="storage-usage">
              <div class="storage-bar" :title="localStorageUsageText">
                <div class="storage-bar-fill" :style="{ width: localStoragePct + '%' }"
                     :class="{ warn: localStoragePct > 70, danger: localStoragePct > 90 }"></div>
              </div>
              <span class="storage-text">{{ localStorageUsageText }}</span>
            </div>
          </div>
        </div>

      </div>

      <!-- 协作（一级分组）：共享 / 协同 / 权限——同一组件按 section 渲染（逻辑与状态集中在那里） -->
      <CollabSettings v-if="activeNav === 'share'" :store="store" section="share" />
      <CollabSettings v-else-if="activeNav === 'collab'" :store="store" section="collab" />
      <CollabSettings v-else-if="activeNav === 'perm'" :store="store" section="perm" />

      <!-- 界面设置 -->
      <div v-if="activeNav === 'view'" class="settings-section">
        <div class="settings-group">
          <h3>{{ store.locales=='zh'?'工作区路径设置' : 'Workspace Path Settings' }}</h3>
            <div class="form-group workspace-form">
              <label>{{ store.locales=='zh'?'工作区' : 'Workspace' }}</label>
              <!-- 工作区列表 + 添加入口：上下排列 -->
              <div class="workspace-stack">
                <div class="workspace-list" v-if="store.roots.length">
                  <div
                    v-for="root in store.roots"
                    :key="root"
                    class="workspace-item"
                    :class="{ active: root === store.root }"
                    :title="root"
                  >
                    <span class="workspace-path">{{ root }}</span>
                    <div class="workspace-actions">
                      <div class="button workspace-action activate" style="width:20px;" @click="activateWorkspace(root)"
                           :title="store.locales=='zh'?'设为当前工作区' : 'Set as active workspace'">
                        <i class="fa" :class="root === store.root ? 'fa-check-circle' : 'fa-circle-o'"></i>
                      </div>
                      <div class="button workspace-action" style="width:20px;" @click="openWorkspaceFolder(root)"
                           :title="store.locales=='zh'?'在系统文件管理器中打开该工作区文件夹' : 'Open this workspace folder in the file manager'">
                        <i class="fa fa-external-link"></i>
                      </div>
                      <div class="button workspace-action" style="width:20px;" @click="removeWorkspace(root)"
                           :title="store.locales=='zh'?'移除工作区' : 'Remove workspace'">
                        <i class="fa fa-times"></i>
                      </div>
                    </div>
                  </div>
                </div>
                <!-- 添加工作区 -->
                <div class="input-with-button">
                  <input v-model="newWorkspacePath" @keyup.enter="addWorkspaceFromInput"
                         :placeholder="store.locales=='zh'?'输入工作区路径或选择文件夹' : 'Enter path or select folder'"/>
                  <div class="button" style="width:20px;" @click="openFolder" :title="store.locales=='zh'?'选择文件夹并添加' : 'Select folder and add'">
                    <i class="fa fa-folder-open"></i>
                  </div>
                </div>
              </div>
            </div>
          <h3>{{ store.locales=='zh'?'软件界面' : 'Software UI' }}</h3>
          <div class="form-group">
            <label>{{ store.locales=='zh'?'语言/Language' : 'Language/语言' }}</label>
            <select v-model="store.locales" @change="store.setLocale(store.locales)">
              <option value="zh">{{ store.locales=='zh'?'中文' : 'Chinese' }}</option>
              <option value="en">{{ store.locales=='zh'?'英文' : 'English' }}</option>
            </select>
          </div>
          <div class="form-group">
            <label>{{ store.locales=='zh'?'导航栏布局' : 'Navbar Layout' }}</label>
            <select v-model="store.UI.navLayout" class="layout-select" @change="store.saveConfig()">
              <option value="top">{{ store.locales=='zh'?'顶部' : 'Top' }}</option>
              <option value="left">{{ store.locales=='zh'?'左侧' : 'Left' }}</option>
              <option value="bottom">{{ store.locales=='zh'?'下方' : 'Bottom' }}</option>
            </select>
          </div>
          <div class="form-group">
            <label>{{ store.locales=='zh'?'插件导航显示' : 'Plugin Navigation' }}</label>
            <select v-model="store.UI.pluginNavMode" class="layout-select" @change="store.saveConfig()"
                    :title="store.locales=='zh'
                      ? '平铺：插件图标始终排在导航栏；面板：始终收成一个可搜索的插件面板；自动：只有放不下时才收成面板'
                      : 'Flat: keep plugin icons in the navbar; Panel: always collapse them into a searchable panel; Auto: collapse only when they do not fit'">
              <option value="auto">{{ store.locales=='zh'?'自动（放不下时收纳）' : 'Auto (collapse when needed)' }}</option>
              <option value="flat">{{ store.locales=='zh'?'始终平铺' : 'Always flat' }}</option>
              <option value="panel">{{ store.locales=='zh'?'始终收起为插件面板' : 'Always collapsed panel' }}</option>
            </select>
          </div>
          <!-- 窗口交互模式：统一决定文件 / 设置 / 插件面板的打开落点（单页面环境推荐单窗口） -->
          <div class="form-group">
            <label>{{ store.locales=='zh'?'窗口模式' : 'Window Mode' }}</label>
            <select v-model="store.UI.windowMode" class="layout-select" @change="onWindowModeChange"
                    :title="store.locales=='zh'
                      ? '单窗口模式：一切都在主窗口内完成——文件在标签页里打开（主页右侧栏 / 知识管理右侧只有一个视图标签 + 文件标签），浏览器内嵌到主内容区，设置与插件面板以页面内浮层显示，适合安卓、手机网页等单页面环境。多窗口模式：与原来一致——设置 / 插件面板 / 文件 / 浏览器各开独立窗口，知识管理不显示标签栏，文件树点文件直接开窗口。安卓 / 网页端没有窗口壳，始终按单窗口方式工作。'
                      : 'Single-window: everything stays inside the main window — files open in tabs (Home dock / Knowledge Management shows one view tab plus file tabs), the browser opens inside the main content area, Settings and plugin panels appear as in-page overlays; best for Android and single-page web builds. Multi-window: the original behaviour — Settings, plugin panels, files and the browser get their own windows, Knowledge Management shows no tab bar, and clicking a file opens a window. Android and web builds have no window chrome and always run single-window.'">
              <option value="single">{{ store.locales=='zh'?'单窗口模式（标签页 / 页面内浮层）' : 'Single window (tabs / in-page overlays)' }}</option>
              <option value="multi" :disabled="!hasCapability('window.chrome')">{{ store.locales=='zh'?'多窗口模式（独立窗口）' : 'Multi-window (separate windows)' }}</option>
            </select>
          </div>
          <div class="form-group">
            <label>{{ store.locales=='zh'?'主题' : 'Theme' }}</label>
            <!-- 主题改成等宽 grid 卡片按钮；不再用 select -->
            <div class="theme-grid">
              <button
                v-for="t in themeOptions"
                :key="t"
                class="theme-option"
                :class="{ active: store.UI.theme === t }"
                :style="{ '--theme-swatch': themeSwatch(t) }"
                @click="pickTheme(t)"
              >
                <span class="theme-swatch"></span>
                <span class="theme-option-label">{{ themeLabel(t) }}</span>
                <i
                  v-if="isCustomThemeName(t)"
                  class="fa fa-times theme-option-remove"
                  :title="store.locales === 'zh' ? '删除该主题' : 'Delete this theme'"
                  @click.stop="removeTheme(t)"
                ></i>
              </button>
              <button class="theme-option theme-option-add" @click="openAddTheme">
                <i class="fa fa-plus"></i>
                <span>{{ store.locales === 'zh' ? '添加主题' : 'Add Theme' }}</span>
              </button>
              <button class="theme-option theme-option-reset" @click="resetThemes">
                <i class="fa fa-undo"></i>
                <span>{{ store.locales === 'zh' ? '恢复默认' : 'Restore Defaults' }}</span>
              </button>
            </div>
          </div>
          <!-- 文字对齐模式：仅作用于浏览视图（md_read）与可视编辑的渲染态（BlockEditor） -->
          <div class="form-group">
            <label>{{ store.locales=='zh'?'文字对齐' : 'Text Alignment' }}</label>
            <select v-model="store.UI.textAlignMode" @change="store.saveConfig()"
                    :title="store.locales=='zh'
                      ? '浏览视图与可视编辑渲染态的段落对齐：两端对齐（浏览器原生，默认）／K-P 最优断行（中文精细排版：K-P 断行 + 逐行拉伸，行末更齐，长文首次渲染稍慢）'
                      : 'Paragraph alignment for the reader view and the visual-editor rendered state: browser-native justify (default) / Knuth\u2013Plass optimal line breaking (finer CJK typesetting; slightly slower on long docs)'">
              <option value="justify">{{ store.locales=='zh'?'两端对齐（浏览器原生）' : 'Justify (browser native)' }}</option>
              <option value="kp">{{ store.locales=='zh'?'K-P 最优断行' : 'Knuth\u2013Plass optimal' }}</option>
            </select>
          </div>
          <!-- 关闭按钮行为：直接退出 / 折叠到托管区（托盘）
               —— 折叠后窗口只是隐藏，后台任务继续运行；鼠标悬停托盘图标可看任务数与进度 -->
          <div class="form-group">
            <label>{{ store.locales=='zh' ? '关闭按钮行为' : 'Close Button' }}</label>
            <select v-model="store.UI.closeToTray" class="layout-select" @change="applyCloseBehavior"
                    :title="store.locales=='zh'
                      ? '选择「折叠到托管区」后，点关闭只隐藏窗口、后台任务继续运行；鼠标悬停在托管区图标上可查看运行中的任务数与进度（含每个实例的已完成/总数与预计剩余时间），右键可退出。'
                      : 'With “Collapse to tray”, closing only hides the window while background tasks keep running. Hover the tray icon to see running tasks and progress; right-click to quit.'">
              <option :value="false">{{ store.locales=='zh' ? '直接退出软件' : 'Quit directly' }}</option>
              <option :value="true">{{ store.locales=='zh' ? '折叠到托管区（后台继续运行）' : 'Collapse to tray (keep running)' }}</option>
            </select>
          </div>
          <!-- 工作步骤展示（对齐 DSH 的 ui-chat.transcriptView + collapseTiming）：
               并入「软件界面」块——它只是过程展示的细节程度，不单独占一张卡 -->
          <div class="form-group">
            <label>{{ store.locales=='zh' ? '工作步骤展示' : 'Work Step Detail' }}</label>
            <select v-model="store.UI.stepDetailMode" class="layout-select" @change="store.saveConfig()"
                    :title="store.locales=='zh'
                      ? '对话里工具调用（读文件、执行命令、改文件等）显示多少细节。只影响过程展示，不影响最终回答。'
                      : 'How much detail to show for tool calls (reading files, running commands, edits). It only affects the process display, never the final answer.'">
              <option value="compact">{{ store.locales=='zh' ? '简洁：只显示工具名与状态' : 'Compact: tool name and status only' }}</option>
              <option value="standard">{{ store.locales=='zh' ? '标准：折叠为一行摘要，点开看详情' : 'Standard: one-line summary, expand for details' }}</option>
              <option value="detailed">{{ store.locales=='zh' ? '详细：默认展开参数与结果' : 'Detailed: show args and results by default' }}</option>
              <option value="verbose">{{ store.locales=='zh' ? '完全展开：全部展开，绝不自动收起' : 'Verbose: everything expanded, never folds' }}</option>
            </select>
          </div>
          <div class="form-group">
            <label>{{ store.locales=='zh' ? '运行中显示' : 'While Running' }}</label>
            <select v-model="store.UI.liveStepMode" class="layout-select" @change="store.saveConfig()"
                    :title="store.locales=='zh'
                      ? '推理过程中显示多少执行步骤。只影响运行中的过程展示，结束后仍按工作步骤展示档位处理。'
                      : 'How many steps to show while the agent is running. Finished turns still follow the Work Step Detail mode.'">
              <option value="auto">{{ store.locales=='zh' ? '跟随工作步骤档位（简洁/标准只显示当前步骤）' : 'Follow step mode (current step for compact/standard)' }}</option>
              <option value="all">{{ store.locales=='zh' ? '始终显示完整运行窗口' : 'Always show the running window' }}</option>
              <option value="current">{{ store.locales=='zh' ? '只显示当前步骤' : 'Current step only' }}</option>
            </select>
          </div>
          <div class="form-group">
            <label>{{ store.locales=='zh' ? '工作步骤收起' : 'Work Step Collapse' }}</label>
            <select v-model="store.UI.stepCollapseTiming" class="layout-select" @change="store.saveConfig()"
                    :title="store.locales=='zh'
                      ? '一轮回答结束后，过程展示什么时候收起：立即收起，或等你下次发消息时再收起。'
                      : 'When the step display folds after a turn: right away, or when you send the next message.'">
              <option value="completion">{{ store.locales=='zh' ? '回答结束后立即收起' : 'Fold when the answer finishes' }}</option>
              <option value="next-input">{{ store.locales=='zh' ? '下次有新消息时再收起' : 'Fold on the next message' }}</option>
            </select>
          </div>
          <!-- 窗口缩放（倒数第三） -->
          <div class="form-group">
            <label>{{ store.locales=='zh'?'窗口缩放' : 'Zoom' }}</label>
            <div class="zoom-control">
              <input type="number" v-model.number="store.UI.windowZoom" min="50" max="200" step="5"
                     @change="onZoomInput"
                     :title="store.locales=='zh'
                       ? '使用 Ctrl + / Ctrl - 可随时调整窗口缩放（50% ~ 200%），也可在此直接输入比例。'
                       : 'Use Ctrl + / Ctrl - to adjust window zoom (50% ~ 200%), or type a ratio here.'"/>
              <span class="range-value">%</span>
              <div class="button zoom-btn" @click="zoomStep(-10)" :title="store.locales=='zh'?'缩小' : 'Zoom out'">
                <i class="fa fa-search-minus"></i>
              </div>
              <div class="button zoom-btn" @click="zoomStep(10)" :title="store.locales=='zh'?'放大' : 'Zoom in'">
                <i class="fa fa-search-plus"></i>
              </div>
              <div class="button zoom-btn" @click="resetZoom" :title="store.locales=='zh'?'重置为 100%' : 'Reset to 100%'">
                <i class="fa fa-undo"></i>
              </div>
            </div>
          </div>
          <!-- 自定义软件标题（倒数第二）：定义后顶部标题固定不变，不再随当前面板变化 -->
          <div class="form-group">
            <label>{{ store.locales=='zh'?'软件标题' : 'Custom Title' }}</label>
            <input v-model="store.customTitle" @change="store.saveConfig()"
                   :placeholder="store.locales=='zh' ? '留空则显示当前面板名称' : 'Leave empty to show current panel name'"/>
          </div>
          <!-- 配置随软件分发（界面块最下方）：开启后界面配置保存到软件根目录 interface-config.json，便于整机分发 -->
          <div class="form-group">
            <label>{{ store.locales=='zh'?'配置随软件分发' : 'Portable Config' }}</label>
            <select class="layout-select" :value="store.interfaceConfigMode ? '1' : '0'" @change="onPortableConfigChange"
                    :title="store.locales=='zh'
                      ? '开启后界面配置保存到软件根目录 interface-config.json，软件拷贝到其他电脑仍按该配置显示；关闭则仅保存在本机。'
                      : 'When enabled, interface config is saved as interface-config.json next to the app, so it follows the software to other machines; when disabled, it is saved locally only.'">
              <option value="0">{{ store.locales=='zh'?'关闭（仅本机保存）' : 'Off (local only)' }}</option>
              <option value="1">{{ store.locales=='zh'?'开启（随软件分发）' : 'On (portable)' }}</option>
            </select>
          </div>
          <!-- 常用操作（自「系统」迁入）：置于路径设置下方；无 label，按钮行占满整行宽度 -->
          <div class="settings-group">
            <h3>{{ store.locales=='zh'?'常用操作' : 'Common Actions' }}</h3>
            <div class="form-group">
              <div class="action-grid">
                <div class="button" @click="openConsole()" :title="store.locales=='zh'?'开发者工具' : 'Developer Tools'">
                  <i class="fa fa-terminal"></i> {{ store.locales=='zh'?'控制台' : 'Console' }}
                </div>
                <div class="button" @click="toggleFullscreen" :title="store.locales=='zh'?'切换窗口全屏' : 'Toggle window fullscreen'">
                  <i class="fa" :class="isFullscreen ? 'fa-compress' : 'fa-expand'"></i>
                  {{ isFullscreen ? (store.locales=='zh'?'退出全屏' : 'Exit Fullscreen') : (store.locales=='zh'?'全屏' : 'Fullscreen') }}
                </div>
                <div class="button" @click="reopenOnboarding" :title="store.locales=='zh'?'重新打开新手引导（语言 / 工作区 / 模型配置）' : 'Reopen the setup guide (language / workspace / model)'">
                  <i class="fa fa-map-signs"></i> {{ store.locales=='zh'?'新手引导' : 'Setup Guide' }}
                </div>
                <div class="button" @click="checkForUpdates" :class="{ disabled: updateChecking }"
                     :title="store.locales=='zh'?'检查 GitHub 上的最新版本；有新版本可直接下载当前平台的安装包' : 'Check the latest release on GitHub; download the package for this platform when there is one'">
                  <i class="fa" :class="updateChecking ? 'fa-spinner fa-spin' : 'fa-cloud-download'"></i>
                  {{ store.locales=='zh'?'检查更新' : 'Check Updates' }}
                </div>
                <div class="button" @click="copyDiagnostics" :class="{ disabled: collectingDiag }"
                     :title="store.locales=='zh'?'复制版本 / 平台 / 数据目录 / 已配来源等诊断信息，方便反馈问题' : 'Copy version / platform / data folder / configured sources for bug reports'">
                  <i class="fa" :class="collectingDiag ? 'fa-spinner fa-spin' : 'fa-stethoscope'"></i>
                  {{ store.locales=='zh'?'诊断信息' : 'Diagnostics' }}
                </div>
                <div class="button" @click="handleInitConfig" :title="store.locales=='zh'?'初始化（将清除全部配置并重启）\n当前本机数据：' + localDataSummary() + '（共 ' + localStorageUsageText + '）' : 'initialization (clears all config and restarts)\nLocal data: ' + localDataSummary() + ' (' + localStorageUsageText + ')'">
                  <i class="fa fa-refresh"></i> {{ store.locales=='zh'?'初始化' : 'initialization' }}
                </div>
                <div class="button" @click="handleClearChats" :title="store.locales=='zh'?'清空全部聊天记录' : 'Clear all chat history'">
                  <i class="fa fa-trash"></i> {{ store.locales=='zh'?'清空聊天' : 'Clear Chats' }}
                </div>
                <div class="button" @click="handleExportChatsMarkdown" :title="store.locales=='zh'?'导出全部聊天记录为 Markdown（一个文件汇总所有会话，人类可读；图片附件与工具入参不写入，完整备份请用「数据」页的「导出聊天记录」）' : 'Export all chats as one human-readable Markdown file (image attachments and tool arguments are omitted; use Export Chats on the Data page for a full backup)'">
                  <i class="fa fa-file-text-o"></i> {{ store.locales=='zh'?'导出Markdown' : 'Export MD' }}
                </div>
                <div class="button" @click="handleResetAIconfig" :title="store.locales=='zh'?'恢复默认 AI 配置' : 'Reset AI config to defaults'">
                  <i class="fa fa-undo"></i> {{ store.locales=='zh'?'恢复AI配置' : 'Reset AI' }}
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- 导航与模块（原「通用 → 功能」页，2026-10 合并进「基础」）：导航入口开关 -->
        <div class="settings-group">
          <h3>{{ store.locales=='zh' ? '导航与模块' : 'Navigation & Modules' }}</h3>
          <div class="config-description" style="margin:0 0 8px 2px;">{{ store.locales=='zh'
            ? '主界面导航栏显示的顶层模块（主页、知识管理、知识库）与其他入口（待我处理、浏览器 Agent）。关闭某项即从导航栏隐藏。'
            : 'Entries shown in the main navbar: top-level modules (Home, Knowledge Management, Knowledge Processing) and other entries (Needs me, Browser Agent). Hiding one removes it from the navbar (left / top / bottom layouts alike).' }}</div>
          
          <!-- 空导航提醒固定显示（不再提供关闭选项） -->
          <div class="nav-switch-list">
            <div
              v-for="sw in navSwitches"
              :key="sw.key"
              class="nav-switch-item"
              :class="{ disabled: !sw.on }"
            >
              <div class="nav-switch-icon" :class="{ muted: !sw.on }">
                <i :class="sw.icon"></i>
              </div>
              <div class="nav-switch-info">
                <span class="nav-switch-name">{{ sw.label }}</span>
              </div>
              <div
                class="nav-switch-toggle"
                :class="{ on: sw.on }"
                :title="sw.on ? (store.locales=='zh' ? '点击隐藏' : 'Click to hide') : (store.locales=='zh' ? '点击显示' : 'Click to show')"
                @click="toggleNavSwitch(sw)"
              >
                <span class="nav-switch-knob"></span>
              </div>
            </div>
          </div>
        </div>

        <!-- 对话模式（放在基础页最后；开关样式与「导航与模块」一致） -->
        <div class="settings-group">
          <h3>{{ store.locales == 'zh' ? '对话模式' : 'Chat Modes' }}</h3>
          <div class="config-description" style="margin:0 0 8px 2px;">{{ store.locales == 'zh'
            ? '管理主页输入框可选的对话模式。默认启用普通、知识库、工作流、智能体；集群默认关闭。'
            : 'Choose which chat modes appear in the Home composer. Normal, Knowledge Base, Workflow and Agent are on by default; Swarm is off.' }}</div>
          <div class="nav-switch-list">
            <div
              v-for="mode in CHAT_MODE_DEFS"
              :key="mode.value"
              class="nav-switch-item"
              :class="{ disabled: !isChatModeEnabled(mode.value) }"
            >
              <div class="nav-switch-icon" :class="{ muted: !isChatModeEnabled(mode.value) }">
                <i class="fa" :class="mode.icon"></i>
              </div>
              <div class="nav-switch-info">
                <span class="nav-switch-name">{{ store.locales == 'zh' ? mode.labelZh : mode.labelEn }}</span>
              </div>
              <div
                class="nav-switch-toggle"
                :class="{ on: isChatModeEnabled(mode.value) }"
                :title="isChatModeEnabled(mode.value)
                  ? (store.locales == 'zh' ? '点击关闭' : 'Click to disable')
                  : (store.locales == 'zh' ? '点击开启' : 'Click to enable')"
                @click="toggleChatMode(mode.value)"
              >
                <span class="nav-switch-knob"></span>
              </div>
            </div>
          </div>
          <div class="form-group" style="margin-top:10px;">
            <label>{{ store.locales == 'zh' ? '首选模式' : 'Preferred mode' }}</label>
            <select v-model="chatDefaultUi" class="layout-select">
              <option
                v-for="mode in CHAT_MODE_DEFS.filter((m) => isChatModeEnabled(m.value))"
                :key="mode.value"
                :value="mode.value"
              >{{ store.locales == 'zh' ? mode.labelZh : mode.labelEn }}</option>
            </select>
          </div>
        </div>
      </div>

      <!-- 数据（通用/数据）：本机数据总览 + 数据清单（独立模块 DataSettings.vue） -->
      <DataSettings v-if="activeNav === 'data'" />

      <!-- 其他（通用/其他）：浏览器 / Word 导出 / 离线地图（MBTiles） -->
      <div v-if="activeNav === 'other'" class="settings-section">
        <!-- ① 浏览器 -->
        <div class="settings-group">
          <h3>{{ store.locales=='zh' ? '浏览器' : 'Browser' }}</h3>
          <div class="config-description" style="margin:0 0 8px 2px;">{{ store.locales=='zh'
            ? '浏览器 Agent 模块设置：「浏览器主页」仅从知识管理面板手动打开浏览器时作为首个标签加载（AI 调用不受影响）；「收藏夹」文件夹用于离线保存整页与收藏书签，留空则使用当前工作区根目录；新标签页默认整页显示收藏夹网格（可改为空白页），搜索栏已并入地址栏，关键词用所选引擎搜索；「保存 Markdown 到知识库」会把当前页正文转 Markdown 存到知识库根目录下的剪藏子文件夹。'
            : 'Browser Agent module settings: the home page loads as the first tab only when the browser is opened manually from Knowledge Management (AI calls are unaffected); the bookmark folder is used by “Save full page” and bookmarks, falling back to the active workspace root when empty. A new tab shows the bookmark grid (switchable to a blank page); search lives in the address bar with the selected engine. “Save Markdown to knowledge base” clips the article into a subfolder of the knowledge base root.' }}</div>
          <BrowserSettingsPanel />
        </div>
        <!-- ② Word 导出 -->
        <div class="settings-group">
          <h3>{{ store.locales=='zh' ? 'Word 导出' : 'Word Export' }}</h3>
          <div class="config-description" style="margin:0 0 8px 2px;">{{ store.locales=='zh'
            ? '所有「导出为 Word」（知识库文件 / 主页聊天 / Agent Swarm 输出）共用所选模板：公文（GB/T 9704-2012，默认）、中文论文、英文论文（APA 7th）。选择「自定义 Word 模板」后可导入任意 .docx，其正文/标题 1-6 段落样式（字体、字号、颜色、行距）会应用到导出文档；未选择文件时回退公文默认样式。'
            : 'Every "Export to Word" (knowledge files / home chat / Agent Swarm output) shares the selected template: Official (GB/T 9704-2012, default), Chinese Paper, or English Paper (APA 7th). Choose "Custom Word Template" to import any .docx whose body/heading paragraph styles (font, size, color, spacing) are applied to exported documents; if none is picked it falls back to the official style.' }}</div>
          <div class="form-group">
            <label>{{ store.locales=='zh' ? '模板' : 'Template' }}</label>
            <select v-model="store.UI.wordExportTemplate" class="layout-select" @change="store.saveConfig()">
              <option v-for="t in wordExportTemplates" :key="t.key" :value="t.key">
                {{ store.locales=='zh' ? t.labelZh : t.labelEn }}
              </option>
            </select>
          </div>
          <!-- 仅「自定义」模板才需要选择外部 .docx 作为样式来源 -->
          <div v-if="store.UI.wordExportTemplate === 'custom'" class="form-group">
            <label>{{ store.locales=='zh' ? '自定义样式文件' : 'Custom Style File' }}</label>
            <div class="input-with-button">
              <input :value="store.UI.wordExportStylePath" readonly
                     :placeholder="store.locales=='zh' ? '未选择（导出使用公文默认样式）' : 'None (fall back to official style)'"
                     :title="store.UI.wordExportStylePath || (store.locales=='zh' ? '选择 .docx 作为 Word 导出样式' : 'Pick a .docx as Word export style')"/>
              <div class="button" style="width:auto;padding:0 10px;" @click="chooseWordExportStyle"
                   :title="store.locales=='zh' ? '选择 .docx' : 'Pick .docx'">
                <i class="fa fa-folder-open"></i>
              </div>
              <div v-if="store.UI.wordExportStylePath" class="button" style="width:auto;padding:0 10px;" @click="clearWordExportStyle"
                   :title="store.locales=='zh' ? '清除自定义样式' : 'Reset'">
                <i class="fa fa-eraser"></i>
              </div>
            </div>
          </div>
        </div>
        <!-- ③ 离线地图（MBTiles） -->
        <div class="settings-group">
          <h3>{{ store.locales=='zh'?'离线地图（MBTiles）':'Offline Maps (MBTiles)' }}</h3>
          <div class="form-group" v-if="mbSources.length">
            <label>{{ store.locales=='zh'?'已挂载地图包':'Mounted Maps' }}</label>
            <div class="mb-list">
              <div class="mb-item" v-for="src in mbSources" :key="src.id">
                <i class="fa" :class="src.kind==='builtin' ? 'fa-archive' : 'fa-file-archive-o'"
                   :title="src.kind==='builtin' ? (store.locales=='zh'?'内置':'Built-in') : (store.locales=='zh'?'用户挂载':'User')"></i>
                <span class="mb-name" :title="src.name">
                  <span class="mb-text">{{ src.name }}</span>
                  <span class="mb-tag" v-if="src.kind==='builtin'">{{ store.locales=='zh'?'内置':'Built-in' }}</span>
                </span>
                <span class="mb-meta">z{{ src.minZoom }}~{{ src.maxZoom }} · {{ fmtMbSize(src.size) }} · {{ (src.format || '').toUpperCase() }}</span>
                <div class="button mb-remove" v-if="src.kind==='user'" @click="unmountMapTile(src.id, src.name)"
                     :title="store.locales=='zh'?'移除':'Remove'"><i class="fa fa-times"></i></div>
              </div>
            </div>
          </div>
          <div class="form-group">
            <label>{{ store.locales=='zh'?'操作':'Actions' }}</label>
            <div class="button-group">
              <div class="button" @click="mountMapTile"
                   :title="store.locales=='zh'?'选择一个 .mbtiles 文件挂载为离线地图':'Pick a .mbtiles file to mount as offline map'">
                <i class="fa fa-plus"></i> {{ store.locales=='zh'?'挂载新地图':'Mount Map' }}
              </div>
              <div class="button" @click="refreshMapTiles" :title="store.locales=='zh'?'刷新列表':'Refresh list'">
                <i class="fa fa-refresh"></i> {{ store.locales=='zh'?'刷新':'Refresh' }}
              </div>
            </div>
          </div>
          <div class="form-group" v-if="!mbSources.length">
            <div class="config-description" style="margin-left:0">
              {{ store.locales=='zh'
                ? '暂无离线地图包。点击「挂载新地图」选择 .mbtiles 文件即可离线使用（范围/层级取自包内 metadata）。内置地图包随软件分发，无需挂载。'
                : 'No offline map mounted. Click "Mount Map" and pick a .mbtiles file. The built-in map ships with the app.' }}
            </div>
          </div>
          <div class="form-group">
            <div class="config-description" style="margin-left:0">
              {{ store.locales=='zh'
                ? '支持标准 MBTiles（SQLite）格式。挂载后在「地图」视图右键 → 图源 → 离线地图包 中选择使用；文件会复制到应用数据目录。'
                : 'Standard MBTiles (SQLite) supported. Use it in Map view → right-click → Source → Offline Maps. Files are copied to the app data folder.' }}
            </div>
          </div>
        </div>
      </div>

      <!-- 文件关联（默认打开方式）：独立导航分类（通用 → 关联） -->
      <div v-if="activeNav === 'fileassoc'" class="settings-section">
        <FileAssocSettings />
      </div>

      <!-- 大模型设置（独立模块：左右布局，来源列表 + 配置） -->
      <div v-if="activeNav === 'llm'" class="settings-section llm-section">
        <LlmSettings section="sources" />
      </div>

      <!-- 其他（原「嵌入」+「凭据」合并；页面顺序：凭据 → 嵌入） -->
      <!-- 两个子面板各自已有标题和 settings-group，外层不要再包一层，避免双标题/嵌套 -->
      <div v-if="activeNav === 'llm-other'" class="settings-section llm-section">
        <CredentialsPanel />
        <LlmSettings section="embed" />
      </div>

      <!-- 语音设置（独立组件 TtsSettings.vue） -->
      <div v-if="activeNav === 'tts'" class="settings-section">
        <TtsSettings />
      </div>

      <!-- 语音输入设置（独立组件 AsrSettings.vue） -->
      <div v-if="activeNav === 'asr'" class="settings-section">
        <AsrSettings />
      </div>

      <!-- 生图设置（独立组件 ImageGenSettings.vue） -->
      <div v-if="activeNav === 'imagegen'" class="settings-section">
        <ImageGenSettings />
      </div>

      <!-- 帮助 -->
      <div v-if="activeNav === 'help'" class="settings-section">
        <div class="settings-group">
          <div class="form-group">
            <Help />
          </div>
        </div>
      </div>

      <!-- 技能管理 -->
      <div v-if="activeNav === 'agentskill'" class="settings-section skill-section">
        <SkillManagement />
        </div>

        <!-- 技能商店 -->
        <div v-if="activeNav === 'agentskill-store'" class="settings-section skill-section">
          <SkillStore />
      </div>

      <!-- 预设 -->
      <div v-if="activeNav === 'agentpreset'" class="settings-section skill-section">
        <AgentPreset />
      </div>

      <!-- 工具管理 -->
      <div v-if="activeNav === 'tools'" class="settings-section tool-section">
        <ToolSettings />
      </div>

      <!-- 联网搜索源（web_search 工具使用的搜索源配置；多源开关 + 策略，布局同「模型」页） -->
      <div v-if="activeNav === 'search'" class="settings-section llm-section">
        <SearchSettings :store="store" />
      </div>

      <!-- 网页抓取通道（web_fetch 工具的抓取方式：直接访问 / DeepSeek Fetch / 虚拟浏览器，可各自开关并排序） -->
      <div v-if="activeNav === 'fetch'" class="settings-section fetch-section">
        <FetchSettings :store="store" />
      </div>

      <!-- 工具注册表（主进程统一注册表只读视图） -->
      <div v-if="activeNav === 'toolregistry'" class="settings-section tool-section">
        <ToolRegistryPanel />
      </div>

      <!-- MCP 服务管理 -->
      <div v-if="activeNav === 'mcp'" class="settings-section skill-section">
        <McpSettings />
      </div>

      <!-- 智能体控制台（Agent 循环实时执行面板，含后台任务 / 会话事件日志 tab） -->
      <div v-if="activeNav === 'agentconsole'" class="settings-section agent-section">
        <AgentConsole />
      </div>

      <!-- 日志（独立二级菜单，自带头部与清空按钮） -->
      <div v-if="activeNav === 'sessionlog'" class="settings-section agent-section">
        <SessionLogPanel />
      </div>

      <!-- 插件（P0/P2 主进程插件宿主：发现 / 安装 / 启停 / 重载 / 日志 / 配置 / 详情 / 目录选择） -->
      <div v-if="activeNav === 'plugin'" class="settings-section tool-section">
        <PluginManagement />
      </div>

      <!-- 插件商店（P2 预留占位：在线分发通道后续版本提供，当前只说明本地安装方式） -->
      <div v-if="activeNav === 'plugin-store'" class="settings-section">
        <PluginStorePanel />
      </div>

      <!-- 插件权限（一张表：声明权限 / 委派同意 / 并发与每小时额度 / 用量 / D5 放宽开关） -->
      <div v-if="activeNav === 'plugin-perms'" class="settings-section">
        <PluginPermissionsPanel />
      </div>

      <!-- 插件开发（把可复制的指令粘给大模型即可写插件；含清单 / 槽位 / API 速查与排障提示词） -->
      <div v-if="activeNav === 'plugin-dev'" class="settings-section">
        <PluginDevPanel />
      </div>

      <!-- 插件贡献的设置页签（settings.tab 槽位；keyed 按 activeNav 分派） -->
      <PluginSlot :name="SETTINGS_TAB_SLOT" :owner="activeNav" />

      <!-- 插件贡献的设置卡片（settings.card 槽位；list + meta.target 归属到具体设置页） -->
      <PluginSlot :name="SETTINGS_CARD_SLOT" :owner="activeNav" />
      <!-- 兼容旧 target：'features'（功能）已并入 'view'（基础），插件卡片写 target:'features' 仍在基础页显示 -->
      <PluginSlot v-if="activeNav === 'view'" :name="SETTINGS_CARD_SLOT" owner="features" />
    </div>
    </div>
  </div>

  <!-- 添加主题：名称 + 颜色选择 + 实时预览（确认后一次性创建，不再单独维护颜色卡） -->
  <teleport to="body">
    <div v-if="themeDraftVisible" class="theme-dialog-overlay" @click.self="closeAddTheme">
      <div class="theme-dialog" @click.stop>
        <div class="theme-dialog-head">
          <i class="fa fa-paint-brush"></i>
          <span>{{ store.locales === 'zh' ? '添加主题' : 'Add Theme' }}</span>
        </div>
        <div class="theme-dialog-name">
          <label>{{ store.locales === 'zh' ? '主题名称' : 'Theme name' }}</label>
          <input v-model="themeDraftName" maxlength="40" @keydown.enter.prevent="confirmAddTheme" />
        </div>
        <div class="theme-dialog-colors">
          <label v-for="color in customColors" :key="color.key" class="theme-dialog-color">
            <span>{{ color.label }}</span>
            <input type="color" v-model="themeDraft[color.key]" />
            <code>{{ themeDraft[color.key] }}</code>
          </label>
        </div>
        <div
          class="theme-preview"
          :style="{
            backgroundColor: themeDraft.backgroundColor,
            borderColor: themeDraft.borderColor,
            color: themeDraft.fontColor,
          }"
        >
          <div class="theme-preview-head" :style="{ backgroundColor: themeDraft.menuColor, borderColor: themeDraft.borderColor }">
            {{ store.locales === 'zh' ? '主题预览' : 'Theme preview' }}
          </div>
          <div class="theme-preview-body">
            <span class="theme-preview-active" :style="{ backgroundColor: themeDraft.menuActiveColor, color: themeDraft.fontActiveColor }">
              {{ store.locales === 'zh' ? '选中项' : 'Selected' }}
            </span>
            <span>{{ store.locales === 'zh' ? '普通文字' : 'Body text' }}</span>
          </div>
        </div>
        <div class="theme-dialog-actions">
          <button class="theme-dialog-btn" @click="closeAddTheme">{{ store.locales === 'zh' ? '取消' : 'Cancel' }}</button>
          <button class="theme-dialog-btn primary" @click="confirmAddTheme">{{ store.locales === 'zh' ? '添加' : 'Add' }}</button>
        </div>
      </div>
    </div>

    <!-- 检查更新：有新版本时按当前平台列出安装包（下载交给系统浏览器） -->
    <div v-if="updateRelease" class="theme-dialog-overlay" @click.self="closeUpdateDialog">
      <div class="theme-dialog update-dialog" @click.stop>
        <div class="theme-dialog-head">
          <i class="fa fa-cloud-download"></i>
          <span>{{ store.locales === 'zh' ? `发现新版本 v${updateRelease.version}` : `Update available: v${updateRelease.version}` }}</span>
          <span class="update-current">{{ store.locales === 'zh' ? `当前 v${currentVersion}` : `you have v${currentVersion}` }}</span>
        </div>
        <div v-if="updatePublishedText" class="update-meta">
          {{ store.locales === 'zh' ? '发布于' : 'Published' }} {{ updatePublishedText }}
        </div>

        <div class="update-section-title">
          {{ store.locales === 'zh' ? `下载（${platformLabel(updatePlatform, true)}）` : `Download for ${platformLabel(updatePlatform, false)}` }}
        </div>
        <div v-if="updateAssets.length" class="update-assets">
          <button v-for="a in updateAssets" :key="a.name" class="update-asset" :title="a.name" @click="downloadUpdateAsset(a)">
            <i class="fa fa-download"></i>
            <span class="update-asset-name">{{ a.name }}</span>
            <span class="update-asset-size">{{ formatAssetSize(a.size) }}</span>
          </button>
        </div>
        <div v-else class="update-empty">
          {{ store.locales === 'zh' ? '当前平台没有匹配的安装包，请在 Release 页选择。' : 'No package matches this platform — pick one on the release page.' }}
        </div>

        <details v-if="updateOtherAssets.length" class="update-others">
          <summary>{{ store.locales === 'zh' ? `其他平台（${updateOtherAssets.length}）` : `Other platforms (${updateOtherAssets.length})` }}</summary>
          <div class="update-assets">
            <button v-for="a in updateOtherAssets" :key="a.name" class="update-asset" :title="a.name" @click="downloadUpdateAsset(a)">
              <i class="fa fa-download"></i>
              <span class="update-asset-name">{{ a.name }}</span>
              <span class="update-asset-size">{{ formatAssetSize(a.size) }}</span>
            </button>
          </div>
        </details>

        <pre v-if="updateNotesText" class="update-notes">{{ updateNotesText }}</pre>

        <div class="theme-dialog-actions">
          <button class="theme-dialog-btn" @click="skipUpdateVersion">
            {{ store.locales === 'zh' ? '跳过此版本' : 'Skip this version' }}
          </button>
          <button class="theme-dialog-btn" @click="openReleasesPage">{{ store.locales === 'zh' ? '打开 Release 页' : 'Open release page' }}</button>
          <button class="theme-dialog-btn primary" @click="closeUpdateDialog">{{ store.locales === 'zh' ? '关闭' : 'Close' }}</button>
        </div>
      </div>
    </div>
    <!-- 诊断信息（剪贴板不可用时展示文本，供手动复制） -->
    <div v-if="diagVisible" class="theme-dialog-overlay" @click.self="diagVisible = false">
      <div class="theme-dialog update-dialog" @click.stop>
        <div class="theme-dialog-head">
          <i class="fa fa-stethoscope"></i>
          <span>{{ store.locales === 'zh' ? '诊断信息' : 'Diagnostics' }}</span>
        </div>
        <textarea class="diag-text" readonly :value="diagText" rows="12"></textarea>
        <div class="theme-dialog-actions">
          <button class="theme-dialog-btn primary" @click="diagVisible = false">{{ store.locales === 'zh' ? '关闭' : 'Close' }}</button>
        </div>
      </div>
    </div>
  </teleport>

  <!-- 新手引导（从「常用操作 → 新手引导」重看）：盖在设置之上，完成 / 收起后回到设置 -->
  <OnboardingWizard
    v-if="showOnboardingGuide"
    :start-step="0"
    :force="true"
    @step="onGuideStep"
    @done="onGuideDone"
    @suspend="onGuideSuspend"
  />
</template>

<style scoped>
/* 设置面板整体：标题栏 + 设置内容 */
.settings-wrap {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  box-sizing: border-box;
}

/* 顶部标题栏：标题 + 关闭按钮 */
.settings-header {
  flex-shrink: 0;
  height: 34px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  padding: 0 8px 0 12px;
  background-color: var(--menuColor);
  border: 1px solid var(--borderColor);
  /* 与面板圆角一致，让上边框沿圆角走，避免圆角处被直线切掉 */
  border-top-left-radius: 5px;
  border-top-right-radius: 5px;
  user-select: none;
}

.settings-header-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--fontColor);
}

.settings-header-title i {
  color: var(--fontActiveColor);
}

/* 版本信息（弱化显示：小号、半透明、靠右，位于关闭按钮左侧；默认仅版本号，悬停 title 显示构建时间） */
.settings-header-version {
  margin-left: auto;
  font-size: 11px;
  color: var(--fontColor);
  opacity: 0.55;
  white-space: nowrap;
  user-select: none;
  cursor: default;
}

.settings-close {
  /* 独立窗口的顶栏整条是窗口拖动区，按钮需 no-drag 才能点击（同 .settings-back / .settings-winbtn） */
  -webkit-app-region: no-drag;
  width: 26px;
  height: 26px;
  border-radius: 5px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--fontColor);
  cursor: pointer;
  transition: all 0.2s ease;
  font-size: 14px;
}
.settings-close:hover {
  color: var(--fontActiveColor);
  background-color: var(--menuActiveColor);
}

/* ====== 独立窗口模式（standalone） ====== */
/* 顶栏即窗口拖动区：整条 -webkit-app-region: drag，交互元素需 no-drag 才能点击 */
.settings-header-drag {
  -webkit-app-region: drag;
  cursor: move;
}

/* 细长窗口（高宽比 > 16:9，如手机竖屏）：内容屏左上角的返回按钮（回到设置分类列表） */
.settings-back {
  flex-shrink: 0;
  width: 26px;
  height: 26px;
  margin-right: 4px;
  border-radius: 5px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--fontColor);
  cursor: pointer;
  transition: all 0.2s ease;
  font-size: 14px;
  /* 独立窗口的顶栏是窗口拖动区，按钮需 no-drag 才能点击 */
  -webkit-app-region: no-drag;
}
.settings-back:hover {
  color: var(--fontActiveColor);
  background-color: var(--menuActiveColor);
}

/* 独立窗口按钮（最小化 / 最大化还原 / 关闭） */
.settings-winbtn {
  width: 30px;
  height: 24px;
  margin-left: 2px;
  border-radius: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--fontColor);
  cursor: pointer;
  transition: all 0.2s ease;
  font-size: 12px;
  -webkit-app-region: no-drag;
}

.settings-winbtn:hover {
  color: var(--fontActiveColor);
  background-color: var(--menuActiveColor);
}

.settings-winbtn-close:hover {
  background-color: #e81123;
  color: #fff;
}

/* 独立窗口铺满整个无边框窗口：去掉浮层的圆角与四周描边 */
.settings-wrap.standalone .settings-header {
  border-radius: 0;
  border-left: none;
  border-right: none;
  border-top: none;
}

.settings-wrap.standalone .settings-container {
  border-radius: 0;
  border-left: none;
  border-right: none;
  border-bottom: none;
}

.settings-wrap.standalone .settings-nav {
  border-bottom-left-radius: 0;
}

/* 单窗口模式：自带标题栏隐藏时，内容区补回上边框与直角
   （那条下边框原本由标题栏提供；顶栏由主窗口上方导航栏承担） */
.settings-wrap.header-hidden .settings-container {
  border-top: 1px solid var(--borderColor);
  border-top-left-radius: 0;
  border-top-right-radius: 0;
}

.settings-container {
  flex: 1;
  min-height: 0;
  box-sizing: border-box;
  position: relative;
  display: flex;
  background-color: var(--backgroundColor);
  border: 1px solid var(--borderColor);
  border-top: none; /* 标题栏已有下边框，去掉重复上边框 */
  /* 与面板圆角一致，让下边框沿圆角走 */
  border-bottom-left-radius: 10px;

  border-bottom-right-radius: 10px;
}

.settings-nav {
  width: 170px;
  height: 100%;
  box-sizing: border-box;
  background-color: var(--menuColor);
  border-right: 1px solid var(--borderColor);
  display: flex;
  flex-direction: column;
  padding: 5px 5px;
  user-select: none;
  overflow-y: auto;
  /* 与容器/面板圆角一致，避免左下角直角露出 */
  border-bottom-left-radius: 5px;
}

/* ====== 设置搜索（左栏顶部） ====== */
.nav-search {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 2px 2px 6px;
  padding: 0 8px;
  height: 28px;
  box-sizing: border-box;
  border: 1px solid var(--borderColor);
  border-radius: 5px;
  background: var(--backgroundColor);
}
.nav-search > i.fa-search { font-size: 11px; opacity: .55; flex-shrink: 0; }
.nav-search input {
  flex: 1;
  min-width: 0;
  height: 100%;
  border: none;
  outline: none;
  background: transparent;
  color: var(--fontColor);
  font-size: 12px;
}
.nav-search-clear { font-size: 11px; opacity: .55; cursor: pointer; flex-shrink: 0; }
.nav-search-clear:hover { opacity: 1; }
.nav-hit-group { margin-left: auto; font-size: 10px; opacity: .5; white-space: nowrap; }
.nav-search-empty { padding: 10px 10px; font-size: 11px; opacity: .6; }
.nav-item.nav-hit { display: flex; align-items: center; gap: 8px; }

/* ====== 一级分组（可折叠） ====== */
.nav-group {
  display: flex;
  flex-direction: column;
}
.nav-group-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px 6px;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.5px;
  color: var(--fontColor);
  cursor: pointer;
  user-select: none;
  opacity: 0.8;
  transition: opacity 0.2s;
}
.nav-group-header:hover {
  opacity: 1;
}
.nav-group-header i {
  font-size: 14px;
  width: 20px;
  text-align: center;
}
.nav-group-header span {
  flex: 1;
  white-space: nowrap;
}
.nav-group-arrow {
  flex: 0 0 auto;
  width: auto !important;
  font-size: 12px !important;
  transition: transform 0.2s;
}
.nav-group-children {
  display: flex;
  flex-direction: column;
  margin: 0 0 4px 14px;
  padding-left: 6px;
  border-left: 1px solid var(--borderColor);
}

.nav-item {
  display: flex;
  align-items: center;
  padding: 8px 10px;
  margin-bottom: 5px;
  color: var(--fontColor);
  cursor: pointer;
  border-radius: 5px;
  transition: all 0.2s ease;
  gap: 10px;
}

.nav-item:hover {
  background-color: var(--menuActiveColor);
}

.nav-item.active {
  background-color: var(--menuActiveColor);
  color: var(--fontActiveColor);
}

.nav-item i {
  font-size: 12px;
  width: 16px;
  text-align: center;
}

.nav-item span {
  font-size: 13px;
  white-space: nowrap;
}

/* ====== 二级子项 ====== */
.nav-item-sub {
  padding: 7px 10px;
  margin-bottom: 3px;
  position: relative;
}
.nav-item-sub i {
  font-size: 12px;
  width: 16px;
}
.nav-item-sub span {
  font-size: 13px;
}
.nav-item-sub.active::before {
  content: '';
  position: absolute;
  left: -2px;
  top: 50%;
  transform: translateY(-50%);
  width: 3px;
  height: 16px;
  border-radius: 2px;
  background: var(--fontActiveColor);
}

.settings-content {
  flex: 1;
  box-sizing: border-box;
  overflow-x: hidden;
  overflow-y: auto;
  height: calc(100% - 0px);
  /* 与容器/面板圆角一致，避免右下角直角露出 */
  border-bottom-right-radius: 5px;
}

/* ====== 细长窗口（高宽比 > 16:9，如手机竖屏）：导航 / 内容各占满整屏互相切换 ======
   不再并排（并排会把设置内容挤到只剩一两百像素），由 showNavScreen 决定显示哪一屏；
   两屏都用 v-show 隐藏（不是 v-if）：切回来时表单状态还在。 */
.settings-wrap.tall .settings-nav,
.settings-wrap.tall .settings-content {
  width: 100%;
  box-sizing: border-box;
  border-right: 0;
  border-bottom-right-radius: 0;
}

/* 细长窗口也复用桌面版设置导航（搜索 + 分组 + 条目），不再换成手机专属的卡片列表；
   导航页整屏时限制最大宽度并居中，点击条目后进入内容页。 */
.settings-wrap.tall .settings-nav {
  width: 100%;
  max-width: 560px;
  margin: 0 auto;
  padding: 5px;
  gap: 0;
  background-color: var(--menuColor);
}
/* 细长窗口的内容页：返回按钮与页标题同一行，不做整条标题栏 */
.settings-tall-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px 2px;
  color: var(--fontColor);
  font-size: 13px;
  font-weight: 600;
  user-select: none;
}
.settings-tall-back {
  flex: none;
  width: 30px;
  height: 30px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--borderColor);
  border-radius: 6px;
  background: var(--menuColor);
  color: var(--fontColor);
  font-size: 13px;
  cursor: pointer;
}
.settings-tall-back:hover {
  border-color: var(--fontActiveColor);
  color: var(--fontActiveColor);
}
.settings-tall-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.settings-wrap.tall .nav-group {
  gap: 0;
  margin: 0;
  padding: 0;
}
/* 复用桌面版导航的缩进 / 行高 / 底色，不再把每一项画成独立卡片 */
.settings-wrap.tall .nav-group-children {
  gap: 0;
  margin: 0 0 4px 14px;
  padding-left: 6px;
  border-left: 1px solid var(--borderColor);
}
.settings-wrap.tall .nav-group-header,
.settings-wrap.tall .nav-item {
  box-sizing: border-box;
  width: auto;
  min-height: 0;
  padding: 8px 10px;
  margin-bottom: 5px;
  justify-content: flex-start;
  gap: 8px;
  border: 0;
  border-radius: 0;
  background-color: transparent;
  transition: background-color 0.15s ease, color 0.15s ease;
}
.settings-wrap.tall .nav-group-header {
  opacity: 0.8;
  font-size: 12px;
  font-weight: 600;
}
.settings-wrap.tall .nav-item-sub {
  min-height: 0;
  padding: 8px 10px;
  margin-bottom: 5px;
  background-color: transparent;
}
.settings-wrap.tall .nav-group-header span,
.settings-wrap.tall .nav-item span {
  display: inline;
  flex: 1;
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.settings-wrap.tall .nav-group-header i,
.settings-wrap.tall .nav-item i {
  width: 20px;
  font-size: 14px;
}
.settings-wrap.tall .nav-group-header:active,
.settings-wrap.tall .nav-item:active {
  transform: none;
  background-color: var(--menuActiveColor);
}
.settings-wrap.tall .nav-item.active {
  border: 0;
  background-color: var(--menuActiveColor);
  color: var(--fontActiveColor);
}
.settings-wrap.tall .nav-item-sub.active::before {
  display: block;
}

.settings-group {
  margin-bottom: 5px;
  padding: 8px;
}

.settings-group:last-child {
  margin-bottom: 0;
}

.settings-group h3 {
  position: relative;
  color: var(--fontActiveColor);
  margin: 0 0 10px 0;
  padding: 0 0 8px 10px;
  border-bottom: 1px solid var(--borderColor);
  font-size: 14px;
  font-weight: 600;
}

.settings-group h3::before {
  content: '';
  position: absolute;
  left: 0;
  top: 3px;
  bottom: 9px;
  width: 3px;
  border-radius: 2px;
  background: var(--fontActiveColor);
}

/* 嵌套分组（路径设置 / 常用操作 / 导航与模块等）不再二次内缩：
   否则行宽会比父级「界面」各行窄 16px，输入框看起来不一致 */
.settings-group .settings-group {
  padding-left: 0;
  padding-right: 0;
}

/* 大语言模型设置（独立模块）：占满设置内容区 */
.llm-section {
  height: 100%;
  min-height: 0;
}
.llm-section :deep(.llm-settings),
.llm-section :deep(.ws-settings) {
  height: 100%;
  min-height: 0;
}

/* 抓取设置（单页滚动，不需要左右分栏） */
.fetch-section {
  height: 100%;
  min-height: 0;
}
.fetch-section :deep(.wf-settings) {
  height: 100%;
  min-height: 0;
}

/* Agent 技能/预设管理：占满设置内容区 */
.skill-section {
  height: 100%;
  min-height: 0;
}
.skill-section :deep(.agent-skill),
.skill-section :deep(.agent-preset),
.skill-section :deep(.mcp-settings) {
  height: 100%;
  min-height: 0;
}

/* 工具管理 / 工具注册表：占满设置内容区（列表内部滚动） */
.tool-section {
  height: 100%;
  min-height: 0;
}
.tool-section :deep(.tool-settings),
.tool-section :deep(.tool-registry-panel) {
  height: 100%;
  min-height: 0;
}

/* 智能体控制台 / 会话事件日志：占满设置内容区 */
.agent-section {
  height: 100%;
  min-height: 0;
}
.agent-section :deep(.agent-console),
.agent-section :deep(.session-log-panel) {
  height: 100%;
  min-height: 0;
}

/* 表单组样式 */
.form-group {
  display: flex;
  align-items: center;
  margin-bottom: 5px;
}

/* 统一清零 form-group 内元素的 margin（防止全局样式污染导致行高超出） */
.form-group > * {
  margin: 0;
}

.form-group:last-child {
  margin-bottom: 0;
}

.form-group label {
  width: 120px;
  min-width: 120px;
  color: var(--fontColor);
  font-size: 14px;
  user-select: none;
  line-height: 1;
  flex-shrink: 0;
}

/* 设置项下方的补充说明（如「关闭按钮行为」的效果说明）：左对齐到输入框起点 */
.form-hint {
  padding-left: 120px;
  margin: -2px 0 6px 0;
  font-size: 11px;
  line-height: 1.5;
  color: #8a8f98;
  user-select: none;
}

.form-group input,
.form-group textarea {
  flex: 1;
  padding: 2px 4px;
  border: 1px solid var(--borderColor);
  border-radius: 5px;
  background-color: var(--menuColor);
  color: var(--fontColor);
  font-size: 14px;
  transition: border-color 0.2s ease;
  margin: 0px
}
/* 下拉框用正常背景色（不用菜单底色） */
.form-group select {
  background-color: var(--backgroundColor);
}
/* 统一输入框/下拉框高度（border-box 33px），与常用操作按钮、安全策略选项一致 */
.form-group input,
.form-group select {
  height: 33px;
  box-sizing: border-box;
}
/* 还原滑块自身高度，避免被上方统一高度破坏（checkbox 已有 16px 规则覆盖） */
.form-group input[type="range"] {
  height: auto;
}

.form-group input:focus,
.form-group select:focus,
.form-group textarea:focus {
  outline: none;
  border-color: var(--fontActiveColor);
}

.form-group input[type="range"] {
  flex: 1;
  margin-right: 10px;
}

.form-group input[type="checkbox"] {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  margin-right: 10px;
}

.form-group input[type="password"] {
  letter-spacing: 1px;
}

/* 带按钮的输入框 */
.input-with-button {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: stretch;
  gap: 5px;
}
/* input-with-button 内部：输入框占满剩余空间，按钮不溢出、与控件等高 */
.input-with-button > input,
.input-with-button > select {
  flex: 1;
  min-width: 0;
  margin: 0;
}
.input-with-button > .button {
  flex-shrink: 0;
  height: auto;
  align-self: stretch;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 0;
  padding: 0 6px;
  margin: 0;
  width: auto; /* 覆盖 .button 的 width: calc(100% - 20px) */
}

/* 工作区：label 左侧，列表与添加入口上下排列，样式与下方标准 input-with-button 统一 */
.workspace-form {
  align-items: flex-start;
}
.workspace-stack {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.workspace-stack .workspace-list {
  flex: none;
  width: 100%;
}
/* 添加入口行：与下方（工作流/集群路径）标准样式一致 —— input 自带边框，外层容器不包裹 */
.workspace-stack .input-with-button {
  flex: none;
  width: 100%;
}

/* 工作区列表（多工作区管理） */
.workspace-list {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
/* 工作区项：仿 input-with-button —— 内容（路径）仿输入框边框 + 右侧按钮，外层无边框 */
.workspace-item {
  display: flex;
  align-items: stretch;
  gap: 5px;
}
/* 覆盖全局 .active 背景（rgb 76,76,76）：激活项不加背景，仅按钮高亮标识 */
.workspace-item.active {
  background-color: transparent;
}
/* 当前激活工作区：不加背景，仅「设为当前」按钮高亮标识 */
.workspace-item.active .workspace-action.activate {
  color: var(--fontActiveColor);
  border-color: var(--fontActiveColor);
}
/* 路径仿输入框样式（与 .form-group input 完全一致：全局 height 27px + padding 2px 4px） */
.workspace-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 14px;
  color: var(--fontColor);
  padding: 2px 4px;
  border: 1px solid var(--borderColor);
  border-radius: 5px;
  background-color: var(--menuColor);
  height: 27px;
  line-height: 27px;
}
.workspace-actions {
  display: flex;
  gap: 4px;
  flex-shrink: 0;
}
/* 工作区项内按钮：与 input-with-button 内按钮样式一致（拉伸、紧凑内边距） */
.workspace-action {
  flex-shrink: 0;
  height: auto;
  align-self: stretch;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 0;
  padding: 0 6px;
  margin: 0;
  width: auto;
}

/* 带滑块的值显示 */
.input-with-slider {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 10px;
}

.slider-value {
  min-width: 30px;
  text-align: center;
  color: var(--fontColor);
  font-size: 14px;
}

/* 按钮带状态 */
.button-with-status {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 10px;
}

.status-text {
  color: var(--fontActiveColor);
  font-size: 14px;
}

/* 状态指示器 */
.status-indicator {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-radius: 5px;
  font-size: 14px;
}

.status-indicator.online {
  background-color: rgba(46, 204, 113, 0.2);
  color: #2ecc71;
  border: 1px solid rgba(46, 204, 113, 0.3);
}

.status-indicator.offline {
  background-color: rgba(231, 76, 60, 0.2);
  color: #e74c3c;
  border: 1px solid rgba(231, 76, 60, 0.3);
}

.status-indicator i {
  font-size: 16px;
}

/* 配置描述文本 */
.config-description {
  flex: 1;
  font-size: 10px;
  color: var(--fontColor);
  opacity: 0.7;
  margin-left: 5px;
}

/* 语音设置 */
.voice-settings {
  width: 100%;
}

.range-value {
  min-width: 40px;
  text-align: center;
  color: var(--fontColor);
  font-size: 14px;
}

/* ====== 开关区块分组（界面页三套开关：导航模块 / 实例类型 / 知识管理视图。
   三者同用 nav-switch-item 行，靠「区块标题条 + 底色」区分层级归属，避免混淆） ====== */
.module-block {
  display: flex;
  flex-direction: column;
  width: 100%;
  box-sizing: border-box;
  margin-bottom: 8px;
  padding: 8px 10px;
  border: 1px solid var(--borderColor);
  border-radius: 6px;
  background: color-mix(in srgb, var(--menuColor) 55%, transparent);
}
.module-block-head {
  margin-bottom: 8px;
  padding-bottom: 6px;
  border-bottom: 1px dashed var(--borderColor);
}
.module-block-title-row { display: flex; align-items: center; gap: 8px; }
.module-block-bar {
  width: 3px;
  height: 15px;
  border-radius: 2px;
  background: var(--fontActiveColor);
  flex-shrink: 0;
}
.module-block-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--fontActiveColor);
  user-select: none;
}
.module-block-title i { margin-right: 5px; }
.module-block-desc {
  display: block;
  margin: 5px 0 0 11px;
  font-size: 11px;
  color: var(--fontColor);
  opacity: 0.8;
  line-height: 1.5;
}
/* 区块内开关网格铺满整行（column 布局下取消 flex:1 的纵向拉伸） */
.module-block .nav-switch-list { flex: none; width: 100%; }
/* 区块内联行（如「视图布局」下拉） */
.module-block-inline {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
}
.module-block-inline > span {
  flex-shrink: 0;
  /* 区块内多行下拉的标签统一宽度，保证下拉起始列对齐（8em≈96px，容纳中英文最长标签） */
  width: 8em;
  font-size: 12px;
  color: var(--fontColor);
  user-select: none;
  white-space: nowrap;
}
.module-block-inline select {
  flex: 1;
  min-width: 0;
  height: 33px;
  box-sizing: border-box;
  padding: 2px 4px;
  border: 1px solid var(--borderColor);
  border-radius: 5px;
  background: var(--backgroundColor);
  color: var(--fontColor);
  font-size: 14px;
}
.module-block-inline select:focus { outline: none; border-color: var(--fontActiveColor); }

/* ====== 功能开关（导航栏按钮显示/隐藏，样式参照工具管理模块） ====== */
.nav-switch-list {
  flex: 1;
  min-width: 0;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 6px;
  align-content: start;
}
.nav-switch-item {
  display: flex; align-items: center; gap: 8px;
  padding: 7px 8px;
  border: 1px solid var(--borderColor); border-radius: 5px;
  background: var(--menuColor);
  transition: all .12s;
  min-width: 0;
}
.nav-switch-item:hover { border-color: var(--fontActiveColor); }
.nav-switch-item.disabled { opacity: 0.55; }
/* 知识管理视图列表是单选：当前视图高亮，其余保持普通行样式（不置灰） */
.nav-switch-item.active {
  border-color: var(--fontActiveColor);
  background: color-mix(in srgb, var(--fontActiveColor) 8%, var(--menuColor));
}
.nav-switch-icon {
  width: 32px; height: 32px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: center;
  background: color-mix(in srgb, var(--fontActiveColor) 10%, transparent);
  border-radius: 5px; color: var(--fontActiveColor); font-size: 15px;
}
.nav-switch-icon.muted { background: color-mix(in srgb, var(--fontColor) 8%, transparent); color: var(--fontColor); }
.nav-switch-info { flex: 1; min-width: 0; }
.nav-switch-name { font-size: 12px; font-weight: 600; }
.nav-switch-toggle {
  width: 30px; height: 16px; border-radius: 8px; flex-shrink: 0;
  background: var(--borderColor); position: relative; cursor: pointer;
  transition: all .15s;
}
.nav-switch-toggle .nav-switch-knob {
  position: absolute; top: 2px; left: 2px;
  width: 12px; height: 12px; border-radius: 50%;
  background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.25);
  transition: all .15s;
}
.nav-switch-toggle.on { background: var(--fontActiveColor); }
.nav-switch-toggle.on .nav-switch-knob { left: 16px; }

/* 协作面板的开关：单列占满一行，高度与下方输入元素一致（紧凑版） */
.collab-switch-list {
  flex: 1;
  min-width: 0;
  display: grid;
  grid-template-columns: 1fr;
  gap: 0;
}
.nav-switch-item.compact {
  padding: 1px 8px;
  height: 36px;
  box-sizing: border-box;
  align-items: center;
}
.nav-switch-item.compact .nav-switch-icon {
  width: 18px;
  height: 18px;
  font-size: 11px;
  border-radius: 4px;
}
.nav-switch-item.compact .nav-switch-info {
  display: flex;
  align-items: center;
}
.nav-switch-item.compact .nav-switch-name {
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* ================ 「数据」页样式已随组件移至 DataSettings.vue ================ */

/* 布局方向下拉（置于 label 右侧，与其它输入框一致） */
.layout-select {
  flex: 1;
  min-width: 0;
  box-sizing: border-box;
}

/* ====== 主题：等宽 grid 卡片（不用 select） ====== */
.theme-grid {
  flex: 1;
  min-width: 0;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(110px, 1fr));
  gap: 6px;
}
.theme-option {
  height: 34px;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 8px;
  box-sizing: border-box;
  border: 1px solid var(--borderColor);
  border-radius: 5px;
  background: var(--menuColor);
  color: var(--fontColor);
  font-size: 12px;
  cursor: pointer;
  text-align: left;
}
.theme-option:hover { border-color: var(--fontActiveColor); }
.theme-option.active {
  border-color: var(--fontActiveColor);
  background: color-mix(in srgb, var(--fontActiveColor) 10%, var(--menuColor));
  color: var(--fontActiveColor);
}
.theme-swatch {
  flex-shrink: 0;
  width: 14px;
  height: 14px;
  border-radius: 3px;
  border: 1px solid color-mix(in srgb, var(--borderColor) 70%, transparent);
  background: var(--theme-swatch);
}
.theme-option-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.theme-option-remove {
  flex-shrink: 0;
  margin-left: auto;
  font-size: 11px;
  opacity: .55;
}
.theme-option-remove:hover { opacity: 1; color: #e81123; }
.theme-option-add,
.theme-option-reset {
  justify-content: center;
  border-style: dashed;
  color: var(--fontColor);
  opacity: .8;
}
.theme-option-add:hover,
.theme-option-reset:hover { opacity: 1; }

/* 添加主题弹窗：名称 + 颜色 + 预览 */
.theme-dialog-overlay {
  position: fixed;
  inset: 0;
  z-index: 2200;
  background: rgba(0, 0, 0, 0.35);
  display: flex;
  align-items: center;
  justify-content: center;
}
.theme-dialog {
  width: min(520px, calc(100vw - 32px));
  max-height: calc(100vh - 48px);
  overflow-y: auto;
  box-sizing: border-box;
  padding: 14px;
  border: 1px solid var(--borderColor);
  border-radius: 8px;
  background: var(--backgroundColor);
  color: var(--fontColor);
  box-shadow: 0 12px 36px rgba(0, 0, 0, 0.28);
}
.theme-dialog-head {
  display: flex; align-items: center; gap: 7px;
  font-size: 14px; font-weight: 600; margin-bottom: 12px;
}
.theme-dialog-name {
  display: flex; align-items: center; gap: 8px; margin-bottom: 10px;
}
.theme-dialog-name label { width: 72px; flex-shrink: 0; font-size: 12px; }
.theme-dialog-name input {
  flex: 1; min-width: 0; height: 30px; box-sizing: border-box;
  padding: 0 8px; border: 1px solid var(--borderColor); border-radius: 4px;
  background: var(--menuColor); color: var(--fontColor);
}
.theme-dialog-colors {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  margin-bottom: 10px;
}
.theme-dialog-color {
  display: flex; align-items: center; gap: 6px;
  min-width: 0; height: 32px; padding: 0 8px;
  border: 1px solid var(--borderColor); border-radius: 5px;
  background: var(--menuColor); font-size: 11px;
}
.theme-dialog-color > span {
  flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.theme-dialog-color input[type="color"] {
  width: 22px; height: 22px; flex-shrink: 0; padding: 0; border: none; background: transparent; cursor: pointer;
}
.theme-dialog-color code { flex-shrink: 0; font-size: 10px; opacity: .6; }
.theme-preview {
  border: 1px solid var(--borderColor);
  border-radius: 6px;
  overflow: hidden;
  margin-bottom: 12px;
}
.theme-preview-head {
  padding: 5px 9px;
  font-size: 12px;
  border-bottom: 1px solid var(--borderColor);
}
.theme-preview-body {
  display: flex; align-items: center; gap: 10px;
  padding: 12px 9px; font-size: 12px;
}
.theme-preview-active {
  padding: 4px 10px; border-radius: 4px; font-size: 12px;
}
.theme-dialog-actions {
  display: flex; justify-content: flex-end; gap: 8px;
}
.theme-dialog-btn {
  height: 30px; padding: 0 14px; border-radius: 5px;
  border: 1px solid var(--borderColor); background: var(--menuColor);
  color: var(--fontColor); font-size: 12px; cursor: pointer;
}
.theme-dialog-btn.primary {
  border-color: var(--fontActiveColor);
  background: color-mix(in srgb, var(--fontActiveColor) 12%, var(--menuColor));
  color: var(--fontActiveColor);
}
.theme-dialog-btn:hover { border-color: var(--fontActiveColor); }

/* ====== 检查更新对话框（复用 theme-dialog 的底样式） ====== */
.update-dialog { width: min(560px, calc(100vw - 32px)); }
.update-current { margin-left: auto; font-size: 11px; font-weight: 400; opacity: .65; }
.update-meta { font-size: 11px; opacity: .65; margin: -4px 0 10px; }
.update-section-title { font-size: 12px; font-weight: 600; margin: 6px 0 6px; }
.update-assets { display: flex; flex-direction: column; gap: 6px; }
.update-asset {
  display: flex; align-items: center; gap: 8px; width: 100%; box-sizing: border-box;
  padding: 8px 10px; border: 1px solid var(--borderColor); border-radius: 6px;
  background: var(--menuColor); color: var(--fontColor); cursor: pointer;
  font-size: 12px; text-align: left; transition: border-color .15s, background .15s;
}
.update-asset:hover { border-color: var(--fontActiveColor); background: var(--menuActiveColor); }
.update-asset i { color: var(--fontActiveColor); flex-shrink: 0; }
.update-asset-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.update-asset-size { flex-shrink: 0; font-size: 10px; opacity: .6; }
.update-empty { font-size: 11px; opacity: .7; line-height: 1.6; padding: 8px 2px; }
.update-others { margin-top: 10px; }
.update-others summary { font-size: 11px; cursor: pointer; opacity: .75; margin-bottom: 6px; }
/* Release 说明预览：最多 8 行，超出滚动 */
.update-notes {
  margin: 10px 0 0;
  padding: 8px 10px;
  max-height: 120px;
  overflow: auto;
  border: 1px solid var(--borderColor);
  border-radius: 6px;
  background: var(--backgroundColor);
  color: var(--fontColor);
  font-size: 11px;
  line-height: 1.6;
  white-space: pre-wrap;
  opacity: .85;
}
/* 诊断文本：等宽、可全选 */
.diag-text {
  width: 100%;
  box-sizing: border-box;
  min-height: 220px;
  padding: 8px 10px;
  border: 1px solid var(--borderColor);
  border-radius: 6px;
  background: var(--menuColor);
  color: var(--fontColor);
  font-family: Consolas, 'Courier New', monospace;
  font-size: 11px;
  line-height: 1.5;
  resize: vertical;
}
/* 检查中：按钮变灰且不可重复点（事件里也做了并发保护） */
.action-grid .button.disabled { opacity: .55; pointer-events: none; }

/* 窗口缩放控制：输入框 + 步进/重置按钮 */
.zoom-control {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 5px;
}
.zoom-control > input {
  flex: 1;
  min-width: 0;
}
.zoom-control .zoom-btn {
  flex-shrink: 0;
  width: auto;
  height: 30px;
  min-width: 24px;
  padding: 0 6px;
  margin: 0;
}
.zoom-control .range-value {
  min-width: auto;
  flex-shrink: 0;
}

/* ====== 自定义主题色卡 ====== */
.color-settings {
  /* 与表单输入列对齐：标签位置留空，卡片整体右移 120px（label 宽度） */
  margin-left: 130px;
  /* 与下方「常用操作」等表单分隔 */
  margin-bottom: 5px;
  width: calc(100% - 130px);
  box-sizing: border-box;
}

.color-grid {
  flex: 1;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
  gap: 5px;
}

.color-card {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 5px;
  border: 1px solid var(--borderColor);
  border-radius: 8px;
  background-color: var(--menuColor);
  box-sizing: border-box;
  transition: border-color 0.2s ease, transform 0.2s ease, box-shadow 0.2s ease;
  cursor: pointer;
}

.color-card:hover {
  border-color: var(--fontActiveColor);
  transform: translateY(-1px);
  box-shadow: 0 3px 10px rgba(0, 0, 0, 0.12);
}

/* 色块：覆盖透明原生取色器，点击任意处唤起取色 */
.color-card-swatch {
  position: relative;
  flex: 0 0 42px;
  height: 42px;
  border-radius: 8px;
  border: 2px solid var(--borderColor);
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
}

.color-card-swatch input[type="color"] {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  padding: 0;
  margin: 0;
  border: none;
  opacity: 0;
  cursor: pointer;
}

/* 悬停时显示画笔徽标（白底保证任意色块上都可见） */
.color-card-swatch i {
  position: relative;
  z-index: 1;
  font-size: 12px;
  color: #333;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.8);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
  display: flex;
  align-items: center;
  justify-content: center;
  opacity: 0;
  transition: opacity 0.2s ease;
  pointer-events: none;
}

.color-card:hover .color-card-swatch i {
  opacity: 1;
}

.color-card-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.color-card-name {
  font-size: 13px;
  color: var(--fontColor);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.color-card-value {
  font-size: 12px;
  color: var(--fontColor);
  opacity: 0.65;
  font-family: Consolas, 'Courier New', monospace;
  letter-spacing: 0.3px;
  user-select: all;
}

/* 操作按钮网格：按可用宽度自动分列（每列不小于按钮最小宽度，宽屏可整排放下，窄屏自动换行） */
.action-grid {
  flex: 1;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 5px;
}
/* 覆盖 .button 默认宽度/高度，让按钮填满网格单元格并与上方输入框组等高（box-sizing 防止 padding/border 撑出单元格导致重叠） */
.action-grid .button {
  width: 100%;
  box-sizing: border-box;
  height: 33px; /* 与 .form-group input/select 及安全策略选项一致 */
  padding: 0 6px;
}
/* 本地存储占用：进度条 + 大小/容量文本 */
.storage-usage {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
}
.storage-bar {
  flex: 1;
  min-width: 0;
  height: 8px;
  border-radius: 4px;
  background-color: var(--borderColor);
  overflow: hidden;
  position: relative;
  cursor: default;
}
.storage-bar-fill {
  height: 100%;
  border-radius: 4px;
  background-color: var(--fontActiveColor);
  transition: width 0.3s ease;
}
.storage-bar-fill.warn {
  background-color: #e6a23c;
}
.storage-bar-fill.danger {
  background-color: #e74c3c;
}
.storage-text {
  flex-shrink: 0;
  font-size: 11px;
  color: var(--fontColor);
  opacity: 0.85;
  white-space: nowrap;
  user-select: all;
}

.button {
  border: 1px solid var(--borderColor);
  border-radius: 5px;
  background-color: var(--menuColor);
  color: var(--fontColor);
  cursor: pointer;
  transition: all 0.2s ease;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  font-size: 14px;
  white-space: nowrap;
  width:calc(100% - 20px);
  margin:0px;
  padding: 6px 6px;
}

.button:hover {
  background-color: var(--menuActiveColor);
  color: var(--fontActiveColor);
}

.button.active {
  background-color: var(--menuActiveColor);
  color: var(--fontActiveColor);
  border-color: var(--fontActiveColor);
}

.button i {
  font-size: 14px;
}

/* 按钮组样式 */
.button-group {
  flex: 1;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 8px;
}
/* 让按钮恰好填满网格单元格、右缘对齐；不引入 box-sizing，保持原有高度（全局 .button height:23px content-box）不变 */
.button-group .button {
  /* calc(100% - 14px) 抵消 .button 的 padding(6px*2) + border(1px*2)，使 border-box 宽度恰为 100% */
  width: calc(100% - 14px);
}

/* 操作与状态同行：按钮组占左侧，状态指示器靠右，不再单独占一行 */
.action-with-status {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: stretch;
  gap: 8px; /* 与按钮组内部按钮间隔一致，保证元素间隔相同 */
}
.action-with-status .button-group {
  flex: 1;
}
/* 行内按钮：统一高度 33px（border-box），恰好填满网格单元格 */
.action-with-status .button-group .button {
  height: 33px;
  box-sizing: border-box;
  width: 100%;
}
/* 状态指示器：与按钮等高（33px），内容垂直居中 */
.action-with-status .status-indicator {
  flex: none;
  margin-left: auto;
  white-space: nowrap;
  height: 33px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  padding: 0 12px;
}

/* 响应式调整 */
/* 窄窗口（宽度 ≤ 600px）且**不是**细长窗口时：导航退化成 40px 图标条（细长窗口走整屏的钢琴键列表，
   见下方 .settings-wrap.tall 的一组规则；用 :not(.tall) 把两者分开，否则手机上只会看到图标） */
@media (max-width: 600px) {
  /* 设置导航保持完整的「图标 + 文字」列表：不再在窄窗口收成 40px 图标条，
     避免看起来像被挤到左侧的一条工具栏。窄窗口只调整表单排版。 */

  .form-group {
    display: grid;
    /* 显式单列占满整行：避免隐式 auto 列宽度不确定 */
    grid-template-columns: 1fr;
  }
  
  .form-group label {
    width: 100%;
  }

  /* select/input/textarea 是替换元素，grid 默认的 justify-self:stretch 对它们不生效，
     需显式 width:100% 才能占满整行，保证右侧与其它行对齐（正常模式靠 flex:1，不受影响） */
  .form-group > input,
  .form-group > select,
  .form-group > textarea {
    width: 100%;
    min-width: 0;
    box-sizing: border-box;
    justify-self: stretch;
  }
  
  .config-description {
    margin-left: 0;
    margin-top: 5px;
  }
  
  .action-grid {
    grid-template-columns: repeat(2, 1fr);
  }

  .color-grid {
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 6px;
    margin-bottom: 5px;
  }

  .color-card-swatch {
    flex-basis: 36px;
    height: 36px;
  }

  /* 窄屏表单改为上下堆叠，取消左缩进，色卡占满整行 */
  .color-settings {
    margin-left: 0;
    width: 100%;
  }
  
  .button-group {
    grid-template-columns: repeat(2, 1fr);
  }
  
  .voice-settings .form-group {
    flex-direction: row;
    align-items: center;
  }
  
  .voice-settings .form-group label {
    width: 80px;
    min-width: 80px;
  }
  
  .input-with-slider {
    flex-direction: column;
    align-items: stretch;
    gap: 5px;
  }
  
  .slider-value {
    align-self: flex-end;
  }
}

/* Python状态指示器 */
.python-status {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-radius: 5px;
  font-size: 14px;
}

.python-status.installed {
  background-color: rgba(46, 204, 113, 0.2);
  color: #2ecc71;
  border: 1px solid rgba(46, 204, 113, 0.3);
}

.python-status.not-installed {
  background-color: rgba(231, 76, 60, 0.2);
  color: #e74c3c;
  border: 1px solid rgba(231, 76, 60, 0.3);
}

.python-status i {
  font-size: 16px;
}

/* 环境选择器 */
.environment-selector {
  flex: 1;
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
}

.environment-option {
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: center;
  height: 33px; /* 与输入框/常用操作按钮高度统一 */
  box-sizing: border-box;
  padding: 0 10px;
  border: 1px solid var(--borderColor);
  border-radius: 5px;
  background-color: var(--menuColor);
  color: var(--fontColor);
  cursor: pointer;
  transition: all 0.2s ease;
  gap: 6px;
  white-space: nowrap;
}

.environment-option:hover {
  background-color: var(--menuActiveColor);
}

.environment-option.active {
  background-color: var(--menuActiveColor);
  color: var(--fontActiveColor);
  border-color: var(--fontActiveColor);
}

.environment-option i {
  font-size: 16px;
}

.environment-option span {
  font-size: 14px;
  font-weight: 500;
  text-align: center;
}

/* 环境警告 */
.environment-warning {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  margin: 8px 0px;
  background-color: rgba(230, 162, 60, 0.15);
  border: 1px solid rgba(230, 162, 60, 0.3);
  border-radius: 6px;
  color: #e6a23c;
}

.environment-warning i {
  font-size: 16px;
}

.environment-warning span {
  font-size: 13px;
  font-weight: 500;
}

/* 环境测试 */
.environment-test {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.test-controls {
  display: flex;
  gap: 8px;
}

.test-result {
  padding: 6px;
  border-radius: 6px;
}

.test-result.success {
  background-color: rgba(46, 204, 113, 0.1);
  border: 1px solid rgba(46, 204, 113, 0.2);
}

.test-result.error {
  background-color: rgba(231, 76, 60, 0.1);
  border: 1px solid rgba(231, 76, 60, 0.2);
}

.result-header {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}

.result-header i {
  font-size: 16px;
}

.result-header i.fa-check-circle {
  color: #2ecc71;
}

.result-header i.fa-times-circle {
  color: #e74c3c;
}

.result-header strong {
  color: var(--fontActiveColor);
  font-size: 14px;
}

.result-content {
  max-height: 200px;
  overflow-y: auto;
  background-color: var(--backgroundColor);
  border-radius: 4px;
  padding: 10px;
}

.result-content pre {
  margin: 0;
  font-size: 12px;
  line-height: 1.4;
  white-space: pre-wrap;
  word-wrap: break-word;
  color: var(--fontColor);
}

/* 包管理 */
.package-management {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

/* 包搜索框 */
.package-search {
  position: relative;
  width: 100%;
}

.package-search input {
  width: calc(100% - 36px);
  padding: 4px 4px 4px 30px;
  margin: 0px;
  border: 1px solid var(--borderColor);
  border-radius: 6px;
  background-color: var(--menuColor);
  color: var(--fontColor);
  font-size: 14px;
  transition: all 0.2s ease;
}

.package-search i {
  position: absolute;
  left: 12px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--fontColor);
  opacity: 0.6;
}

/* 安装状态 */
.installation-status {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  background-color: rgba(52, 152, 219, 0.15);
  border: 1px solid rgba(52, 152, 219, 0.3);
  border-radius: 6px;
  color: #3498db;
}

.installation-status i {
  font-size: 16px;
}

.installation-status span {
  font-size: 14px;
  font-weight: 500;
}

/* 包列表容器 */
.package-list-container {
  max-height: 300px;
  overflow-y: auto;
  border: 1px solid var(--borderColor);
  border-radius: 6px;
  background-color: var(--menuColor);
}

/* 空包状态 */
.empty-packages {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 40px 20px;
  color: var(--fontColor);
  opacity: 0.6;
  gap: 12px;
}

.empty-packages i {
  font-size: 48px;
}

.empty-packages span {
  font-size: 14px;
  text-align: center;
}

/* 包项 */
.package-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 4px;
  border-bottom: 1px solid var(--borderColor);
  transition: all 0.2s ease;
}

.package-item:hover {
  background-color: var(--menuActiveColor);
}

.package-item:last-child {
  border-bottom: none;
}

.package-info {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.package-name {
  color: var(--fontActiveColor);
  font-size: 14px;
  font-weight: 600;
}

.package-version {
  color: var(--fontColor);
  font-size: 12px;
  opacity: 0.7;
}

.package-actions {
  display: flex;
  gap: 8px;
}

.button.small {
  width: auto;
  padding: 6px 10px;
  font-size: 12px;
}

/* 加载中 */
.loading-packages {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40px 20px;
  color: var(--fontColor);
  gap: 12px;
}

.loading-packages i {
  font-size: 24px;
}

.loading-packages span {
  font-size: 14px;
}

/* 包数量信息 */
.package-count {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  background-color: var(--backgroundColor);
  border-radius: 6px;
  border: 1px solid var(--borderColor);
}

.package-count i {
  color: var(--fontActiveColor);
  font-size: 14px;
}

.package-count span {
  color: var(--fontColor);
  font-size: 13px;
}

/* 响应式调整 */
@media (max-width: 600px) {
  /* 小窗下保持 3 列并排（与正常模式一致），不降为单列 */
  .environment-selector {
    grid-template-columns: repeat(3, 1fr);
  }
  
  .environment-option {
    padding: 10px 10px;
  }
  
  .environment-option i {
    font-size: 18px;
  }
  
  .environment-option span {
    font-size: 14px;
  }
  
  .package-item {
    flex-direction: row;
    align-items: flex-start;
    gap: 10px;
  }
  
  .package-actions {
    align-self: flex-end;
  }
  
  .test-controls {
    flex-direction: column;
  }
}

/* ASR 语音输入设置 */
.shortcut-input {
  flex: 1;
  display: flex;
  gap: 5px;
  align-items: center;
}

.shortcut-input input {
  cursor: pointer;
  background-color: var(--menuColor);
  user-select: none;
}

.shortcut-input input:focus {
  border-color: var(--fontActiveColor);
  background-color: var(--backgroundColor);
}

.shortcut-input input::selection {
  background: transparent;
}

.checkbox-group {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.checkbox-label {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  font-size: 14px;
  color: var(--fontColor);
}

.checkbox-label input[type="checkbox"] {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  margin: 0;
  cursor: pointer;
}

/* ASR 测试按钮录音状态 */
.button.recording {
  background-color: #e74c3c !important;
  color: white !important;
  border-color: #c0392b !important;
  animation: pulse 1.5s ease-in-out infinite;
}

@keyframes pulse {
  0%, 100% {
    transform: scale(1);
    box-shadow: 0 0 0 0 rgba(231, 76, 60, 0.4);
  }
  50% {
    transform: scale(1.02);
    box-shadow: 0 0 0 10px rgba(231, 76, 60, 0);
  }
}

/* fa-fade 动画（Font Awesome自带） */
.fa-fade {
  animation: fa-fade 1.5s ease-in-out infinite;
}

/* 局域网地址显示 */
.lan-addresses {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.lan-address-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  background-color: var(--backgroundColor);
  border: 1px solid var(--borderColor);
  border-radius: 5px;
}

.lan-address-item i {
  color: var(--fontActiveColor);
  font-size: 14px;
}

.lan-address-item code {
  flex: 1;
  min-width: 0;
  word-break: break-all;
  color: var(--fontActiveColor);
  font-size: 13px;
  font-weight: 600;
  background: none;
  user-select: all;
  cursor: pointer;
}
.lan-link-code:hover { text-decoration: underline; }

.lan-host-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--fontColor);
}
.lan-host-label code {
  font-size: 13px;
  font-weight: 600;
  color: var(--fontActiveColor);
  background: none;
  user-select: all;
  cursor: pointer;
}

/* 连接信息统一“复制”按钮（三个协作连接样式一致） */
.lan-copy-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  color: var(--fontActiveColor);
  background: var(--menuColor);
  cursor: pointer;
  font-size: 12px;
  transition: all 0.15s;
}
.lan-copy-btn:hover { background: var(--menuActiveColor); }
.lan-copy-btn:active { opacity: 0.7; }

/* ONNX 模型状态 */
.onnx-model-status {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 5px;
  font-size: 14px;
  background-color: rgba(46, 204, 113, 0.1);
  border: 1px solid rgba(46, 204, 113, 0.2);
  color: #2ecc71;
}

.onnx-model-status.loading {
  background-color: rgba(52, 152, 219, 0.1);
  border: 1px solid rgba(52, 152, 219, 0.2);
  color: #3498db;
}

.onnx-model-status i {
  font-size: 16px;
}
.fullscreen-btn{
  width: 24px;
  height: 17px;
  margin-left:5px; 
}

/* 离线地图（MBTiles）列表 */
.mb-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
}
.mb-item {
  height: 33px; /* 与 .button / .form-group input、select 高度统一（border-box） */
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 8px;
  background: var(--menuColor);
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  white-space: nowrap;
}
.mb-item > .fa {
  color: var(--primaryColor);
  flex-shrink: 0;
}
.mb-name {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  overflow: hidden;
}
.mb-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mb-tag {
  font-size: 10px;
  color: var(--primaryColor);
  border: 1px solid var(--borderColor);
  border-radius: 3px;
  padding: 0 3px;
  flex-shrink: 0;
}
.mb-meta {
  font-size: 11px;
  color: var(--borderColor);
  flex-shrink: 0;
}
.mb-remove {
  width: auto;
  margin: 0;
  padding: 0 8px;
  flex-shrink: 0;
}
</style>
