<!--
  PluginPermissionsPanel.vue — 「设置 → 插件 → 权限」

  用途：把**用户能授予插件的东西**集中成一张表 —— 声明权限、委派同意、并发 / 每小时额度、本小时用量、
  以及「被委派的智能体能不能碰文件 / MCP 工具」。

  设计取舍：
  - 额度与放宽开关落在**主进程**（`electron/main/plugin-agent-config.ts`），读写都要 confirm；
    这一页只是它的界面，不做任何本地判定（否则就会出现"界面显示的和实际生效的不是一回事"）。
  - 默认值与面板出现之前**逐字节一致**（并发 1 / 每小时 20、放宽全关），所以没被调过的插件显示「默认」。
  - 「撤销自定义」走 `reset` 分支整条删掉配置，而不是写回默认值 —— 后者会让界面一直显示「已自定义」。
  - 每一行独立保存：改完点「保存」并确认，避免"改一下弹一次框"。
  - **外观照「插件 → 商店」那一页**（同一套主题变量与排版约定），表格按"每行约 30px"压紧。
-->
<template>
  <div class="plugin-perms">
    <div class="settings-group">
      <div class="pp-topbar">
        <h3 class="pp-h3">
          <span>{{ zh ? '插件权限与额度' : 'Plugin permissions & budget' }}</span>
          <!-- 说明只留一个问号：悬浮显示。原来那两段常驻文字占掉了半屏，而它的受众是第一次打开的人 -->
          <i class="fa fa-question-circle pp-help" :title="helpText"></i>
        </h3>
        <div class="pp-topbar-actions">
          <label class="pp-search">
            <i class="fa fa-search"></i>
            <input
              v-model="search"
              type="search"
              :placeholder="zh ? '搜索插件 / 权限 / 状态' : 'Search plugins / permissions / status'"
              :aria-label="zh ? '搜索插件' : 'Search plugins'"
            />
          </label>
          <button
            class="pp-filter"
            :class="{ 'is-on': onlyEnabled }"
            :aria-pressed="onlyEnabled"
            :aria-label="zh ? '只显示当前已启用的插件' : 'Show enabled plugins only'"
            :title="zh ? '只显示当前已启用的插件' : 'Show enabled plugins only'"
            @click="onlyEnabled = !onlyEnabled"
          >
            <i class="fa fa-filter"></i>
          </button>
          <span class="pp-count">{{ (search.trim() || onlyEnabled) ? `${filteredRows.length} / ${rows.length}` : (zh ? `共 ${rows.length} 个插件` : `${rows.length} plugin(s)`) }}</span>
          <button class="pp-refresh" :disabled="loading" :title="zh ? '刷新' : 'Refresh'" @click="reload">
            <i class="fa fa-refresh" :class="{ 'fa-spin': loading }"></i>
          </button>
        </div>
      </div>

      <div v-if="!supported" class="pp-empty">
        <i class="fa fa-plug"></i>
        {{ zh ? '当前环境不支持（委派需要桌面端：网页 / 移动端没有主进程来执行预算）。' : 'Not supported here — delegation needs the desktop app (web/mobile has no main process to enforce the budget).' }}
      </div>

      <template v-else>
        <div v-if="!rows.length" class="pp-empty">
          <i class="fa fa-cube"></i> {{ zh ? '还没有已装的插件。' : 'No plugins installed yet.' }}
        </div>

        <div v-else-if="!filteredRows.length" class="pp-empty">
          <i class="fa fa-search"></i> {{ zh ? '没有匹配的插件。' : 'No matching plugins.' }}
        </div>

        <div v-else class="pp-cards">
          <section
            v-for="row in filteredRows"
            :key="row.pluginId"
            class="pp-card"
            :class="{ 'pp-row-off': !row.agentRunDeclared, 'pp-row-dirty': isDirty(row) }"
          >
            <header class="pp-card-head">
              <div class="pp-card-title" :title="`${row.name} · ${row.pluginId} · ${row.status}`">
                <span class="pp-name">{{ row.name }}</span>
                <span v-if="row.customized" class="pp-badge pp-badge-custom" :title="zh ? '这一行的额度 / 开关被你改过' : 'You changed this row’s budget or switches'">{{ zh ? '已自定义' : 'custom' }}</span>
              </div>
              <div class="pp-card-side">
                <div class="pp-perms" :title="row.permissions.length ? row.permissions.join(zh ? '、' : ', ') : (zh ? '未声明任何权限' : 'no permissions declared')">
                  <i class="fa fa-key pp-perms-label" :title="zh ? '声明权限' : 'Declared permissions'"></i>
                  <span v-if="!row.permissions.length" class="pp-none">{{ zh ? '无' : 'none' }}</span>
                  <span v-for="p in row.permissions" :key="p" class="pp-badge" :class="{ 'pp-badge-key': p === 'agent.run' }">{{ p }}</span>
                </div>
                <div class="pp-card-ops">
                  <template v-if="isDirty(row)">
                    <button class="pp-op pp-op-primary" :disabled="busy === row.pluginId" :title="zh ? '保存并确认' : 'Save and confirm'" @click="onSave(row)">
                      <i class="fa fa-check"></i>
                    </button>
                    <button class="pp-op" :disabled="busy === row.pluginId" :title="zh ? '放弃这次修改' : 'Discard these changes'" @click="discard(row)">
                      <i class="fa fa-times"></i>
                    </button>
                  </template>
                  <button
                    v-else-if="row.customized"
                    class="pp-op"
                    :title="zh ? '撤销自定义，回到默认（并发 1 / 每小时 20、能力域全关）' : 'Reset to defaults (1 concurrent / 20 per hour, all capability domains off)'"
                    @click="onResetConfig(row)"
                  >
                    <i class="fa fa-undo"></i>
                  </button>
                </div>
              </div>
            </header>

            <div class="pp-card-grid">
              <div class="pp-field pp-field-delegation">
                <span class="pp-label" :title="zh ? '委派智能体' : 'Delegation'">{{ zh ? '委派' : 'Delegate' }}</span>
                <div class="pp-control-line">
                  <button
                    class="pp-state"
                    :class="stateClass(row.consent)"
                    :disabled="!row.agentRunDeclared || busy === row.pluginId"
                    :title="consentTitle(row)"
                    @click="cycleConsent(row)"
                  >
                    <i class="fa" :class="stateIcon(row.consent)"></i>
                  </button>
                </div>
              </div>

              <div class="pp-field pp-field-budget">
                <span class="pp-label" :title="zh ? '额度 / 本小时用量' : 'Budget / used this hour'">{{ zh ? '额度' : 'Budget' }}</span>
                <div class="pp-control-line">
                  <input
                    class="pp-num"
                    type="number"
                    min="1"
                    max="200"
                    :disabled="!row.agentRunDeclared"
                    :value="draftOf(row).concurrency"
                    :title="zh ? '并发上限（默认 1，最大 200）' : 'Concurrency limit (default 1, max 200)'"
                    @input="edit(row, { concurrency: Number(($event.target as HTMLInputElement).value) })"
                  />
                  <span class="pp-sep">×</span>
                  <input
                    class="pp-num pp-num-wide"
                    type="number"
                    min="0"
                    max="200"
                    :disabled="!row.agentRunDeclared"
                    :value="draftOf(row).callsPerHour"
                    :title="zh ? '每小时调用上限（默认 20，最大 200；0 或点 ∞ = 无限）' : 'Calls per hour (default 20, max 200; 0 or ∞ = unlimited)'"
                    @input="edit(row, { callsPerHour: ($event.target as HTMLInputElement).value === '' ? draftOf(row).callsPerHour : Number(($event.target as HTMLInputElement).value) })"
                  />
                  <button
                    class="pp-inf"
                    :class="{ 'is-on': draftOf(row).callsPerHour === 0 }"
                    :disabled="!row.agentRunDeclared"
                    :title="zh ? '不限每小时次数（再点一次恢复 20 次/小时）' : 'Unlimited calls per hour (click again to restore 20/hour)'"
                    @click="edit(row, { callsPerHour: draftOf(row).callsPerHour === 0 ? 20 : 0 })"
                  >∞</button>
                  <span class="pp-usage" :title="zh ? '本小时已用 / 上限（滑动窗口）' : 'Used this hour / limit (sliding window)'">
                    <b>{{ row.callsInWindow }}</b><span class="pp-lim">/{{ draftOf(row).callsPerHour === 0 ? '∞' : draftOf(row).callsPerHour }}</span><span v-if="row.inFlight" class="pp-inflight">+{{ row.inFlight }}</span>
                  </span>
                  <i
                    class="fa fa-refresh pp-icon-link"
                    :title="zh ? '重置用量（撞上限时不必干等窗口滑过）' : 'Reset usage (no need to wait out the window)'"
                    @click="onResetUsage(row)"
                  ></i>
                </div>
              </div>

              <div class="pp-field pp-field-work">
                <span class="pp-label" :title="zh ? '工作目录' : 'Working directory'">{{ zh ? '目录' : 'Dir' }}</span>
                <select
                  class="pp-work-select"
                  :disabled="busy === row.pluginId"
                  :value="row.workRoot"
                  :title="workRootTitle(row)"
                  @change="onWorkRoot(row, ($event.target as HTMLSelectElement).value)"
                >
                  <option value="">{{ zh ? '默认（知识库根）' : 'Default (KB root)' }}</option>
                  <option v-for="opt in workRootChoices(row)" :key="opt" :value="opt" :title="opt">
                    {{ opt === row.workRoot && !row.workRootOptions.includes(opt) ? '⚠ ' : '' }}{{ baseName(opt) }}
                  </option>
                </select>
              </div>

              <div class="pp-field pp-field-approval">
                <span class="pp-label" :title="zh ? '工具审批' : 'Tool approval'">{{ zh ? '审批' : 'Approval' }}</span>
                <div class="pp-control-line">
                  <button
                    class="pp-state"
                    :class="stateClass(row.toolApproval)"
                    :disabled="!row.approvalTools.length || busy === row.pluginId"
                    :title="toolApprovalTitle(row)"
                    @click="cycleToolApproval(row)"
                  >
                    <i class="fa" :class="stateIcon(row.toolApproval)"></i>
                  </button>
                </div>
              </div>
            </div>

            <div class="pp-cap-block">
              <div class="pp-cap-head">
                <span class="pp-label">{{ zh ? '智能体能力域' : 'Agent capability domains' }}</span>
                <span class="pp-field-note">{{ zh ? '默认全部关闭' : 'All off by default' }}</span>
              </div>
              <div class="pp-cap-grid">
                <button
                  v-for="cap in capabilityDomains"
                  :key="cap.key"
                  class="pp-cap-btn"
                  :class="{
                    'is-on': capabilityOn(row, cap.key),
                    'is-off': !canRelaxDomain(row, cap.key),
                    'is-danger': cap.danger,
                  }"
                  :disabled="!canRelaxDomain(row, cap.key) || busy === row.pluginId"
                  :title="cap.title"
                  @click="toggleCapability(row, cap.key)"
                >
                  <i class="fa" :class="cap.icon"></i><span>{{ cap.label }}</span>
                </button>
              </div>
            </div>
          </section>
        </div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { usestore } from '@/store'
import { TOOL_GROUPS } from '@/lib/agent/toolGroups'
import {
  collectPluginAgentOverview,
  pluginAgentSupported,
  resetPluginAgentUsage,
  setPluginAgentConfig,
  setPluginAgentConsent,
  setPluginToolApproval,
  type PluginAgentOverviewRow,
} from '@/lib/plugin/pluginData'

const store = usestore()
const zh = computed(() => store.locales === 'zh')

/**
 * 这一页的全部说明（悬浮问号才显示）。
 *
 * 为什么收进 title：常驻两段文字要占掉半屏，而它的受众只有"第一次打开这一页的人"；
 * 用过一次之后，图标含义与额度上限都是噪音。
 */
const helpText = computed(() =>
  zh.value
    ? '这一页管的是「你授予了什么」——权限本身由插件清单声明，这里改不了。'
      + '三态图标：? 每次询问、✓ 已允许、⛔ 已拒绝，点一下切换（工具审批只管声明了 fs / shell 的插件，默认要问）。'
      + '额度＝并发 × 每小时（默认 1 / 20，上限 200 / 200；每小时填 0 或点 ∞ = 无限），旁边是本小时已用，点 ↻ 重置。'
      + '工作目录（文件夹图标）＝被委派智能体在哪个目录里工作：相对路径按它解析、写入也围在它里面，'
      + '所以只能从你授权过的「可写」文件夹里选（默认 = 知识库根；⚠ 它不是沙箱，命令仍能离开该目录）。'
      + '智能体能力域直接沿用「工具管理」页的分类：对话与计划、文件与目录、联网搜索、代码与命令、知识与技能、子代理、Agent Teams、浏览器自动化、浏览器扩展工具、MCP 与插件；全部默认关闭。'
      + '文件与目录还需插件自己声明 fs；联网搜索 / 浏览器只调用已配置的服务，MCP 只含你已在「MCP 服务」里配置并启用的服务。'
      + '代码与命令、子代理、Agent Teams、浏览器自动化属于高风险能力，只对可信插件开启。'
      + '额度与开关都落在主进程、写入前要确认，卸载插件会一并清掉。'
    : 'This page is what you grant — the permissions themselves come from each plugin manifest and cannot be changed here. '
      + 'Tri-state icons: ? asks, ✓ allowed, ⛔ denied — click to cycle (tool approval only concerns plugins declaring fs / shell; they ask by default). '
      + 'Budget = concurrency × per hour (default 1 / 20, ceilings 200 / 200; 0 or ∞ per hour = unlimited) with this hour’s usage beside it; click ↻ to reset. '
      + 'Working directory (folder icon) = where the delegated agent runs: relative paths resolve against it and writes stay inside it, so it can only be one of the folders you granted as writable (default = KB root; ⚠ not a sandbox — commands can still leave it). '
      + 'Agent capability domains reuse the Tool Management groups: Conversation & Plan, Files & Folders, Web Search, Code & Shell, Knowledge & Skills, Subagents, Agent Teams, Browser Automation, Browser Extras and MCP & Plugins. All are off by default. '
      + 'Files & Folders also requires the plugin to declare fs; Web Search / Browser only use configured services; MCP only covers servers you configured and enabled. '
      + 'Code & Shell, subagents, Agent Teams and browser automation are high-risk and should only be enabled for trusted plugins. '
      + 'Budgets and switches live in the main process, every write asks for confirmation, and uninstalling a plugin clears them.',
)
const supported = computed(() => pluginAgentSupported())

const rows = ref<PluginAgentOverviewRow[]>([])
const search = ref('')
const onlyEnabled = ref(false)
const filteredRows = computed(() => {
  const base = onlyEnabled.value ? rows.value.filter((row) => row.status === 'active') : rows.value
  const q = search.value.trim().toLowerCase()
  if (!q) return base
  return base.filter((row) => [
    row.name,
    row.pluginId,
    row.status,
    ...row.permissions,
    row.agentRunDeclared ? 'agent.run' : '',
  ].some((v) => String(v || '').toLowerCase().includes(q)))
})
const loading = ref(false)
/** 正在写盘的那一行（按钮禁用，防连点） */
const busy = ref('')

interface Draft {
  concurrency: number
  callsPerHour: number
  relaxInteraction: boolean
  relaxFiles: boolean
  relaxWeb: boolean
  relaxCode: boolean
  relaxKnowledge: boolean
  relaxSubagent: boolean
  relaxTeam: boolean
  relaxBrowser: boolean
  relaxBrowserExtra: boolean
  relaxIntegration: boolean
}
/** 只存被改动过的行；其余行直接读服务端值（避免"界面值"与"生效值"两套真相） */
const drafts = ref<Record<string, Draft>>({})

const draftOf = (row: PluginAgentOverviewRow): Draft =>
  drafts.value[row.pluginId] ?? {
    concurrency: row.limits.concurrency,
    callsPerHour: row.limits.callsPerHour,
    relaxInteraction: row.relax.interaction,
    relaxFiles: row.relax.files,
    relaxWeb: row.relax.web,
    relaxCode: row.relax.code,
    relaxKnowledge: row.relax.knowledge,
    relaxSubagent: row.relax.subagent,
    relaxTeam: row.relax.team,
    relaxBrowser: row.relax.browser,
    relaxBrowserExtra: row.relax.browserExtra,
    relaxIntegration: row.relax.integration,
  }

const isDirty = (row: PluginAgentOverviewRow): boolean => {
  const d = draftOf(row)
  return (
    d.concurrency !== row.limits.concurrency ||
    d.callsPerHour !== row.limits.callsPerHour ||
    d.relaxInteraction !== row.relax.interaction ||
    d.relaxFiles !== row.relax.files ||
    d.relaxWeb !== row.relax.web ||
    d.relaxCode !== row.relax.code ||
    d.relaxKnowledge !== row.relax.knowledge ||
    d.relaxSubagent !== row.relax.subagent
    || d.relaxTeam !== row.relax.team
    || d.relaxBrowser !== row.relax.browser
    || d.relaxBrowserExtra !== row.relax.browserExtra
    || d.relaxIntegration !== row.relax.integration
  )
}

type RelaxDraftKey = 'relaxInteraction' | 'relaxFiles' | 'relaxWeb' | 'relaxCode' | 'relaxKnowledge' | 'relaxSubagent' | 'relaxTeam' | 'relaxBrowser' | 'relaxBrowserExtra' | 'relaxIntegration'
const GROUP_DRAFT: Record<string, RelaxDraftKey> = {
  interaction: 'relaxInteraction',
  files: 'relaxFiles',
  web: 'relaxWeb',
  code: 'relaxCode',
  knowledge: 'relaxKnowledge',
  subagent: 'relaxSubagent',
  team: 'relaxTeam',
  browser: 'relaxBrowser',
  'browser-extra': 'relaxBrowserExtra',
  integration: 'relaxIntegration',
}
const DOMAIN_TITLES: Record<string, { zh: string; en: string }> = {
  interaction: { zh: '允许智能体提问、更新计划 / 待办、报告运行状态等对话与计划工具', en: 'Allow ask-user, plans, todos, run status and related Conversation & Plan tools' },
  files: { zh: '读取 / 搜索 / 写入被授权的工作区文件（需插件声明 fs）', en: 'Read, search and write granted workspace files (plugin must declare fs)' },
  web: { zh: '允许联网搜索与网页抓取', en: 'Allow web search and fetch' },
  code: { zh: '允许 shell 命令和 run_code（工具管理中的「代码与命令」域）；高风险', en: 'Allow shell and run_code (the Code & Shell tool group); high risk' },
  knowledge: { zh: '允许知识库检索与 AI-KM 技能', en: 'Allow knowledge-base search and AI-KM skills' },
  subagent: { zh: '允许子代理及其任务管理工具；高风险', en: 'Allow subagents and their job tools; high risk' },
  team: { zh: '允许 Agent Teams 协作工具；高风险', en: 'Allow Agent Teams collaboration tools; high risk' },
  browser: { zh: '允许浏览器自动化基础操作；高风险', en: 'Allow browser automation basics; high risk' },
  'browser-extra': { zh: '允许浏览器扩展操作（标签页、下载、eval 等）；高风险', en: 'Allow browser extras (tabs, downloads, eval, etc.); high risk' },
  integration: { zh: '允许 MCP 工具和插件集成能力', en: 'Allow MCP tools and plugin integration' },
}
const capabilityDomains = computed(() => TOOL_GROUPS
  .filter((group) => !!GROUP_DRAFT[group.id])
  .map((group) => ({
    key: group.id,
    draft: GROUP_DRAFT[group.id],
    icon: group.icon,
    label: zh.value ? group.labelZh : group.labelEn,
    title: (zh.value ? DOMAIN_TITLES[group.id]?.zh : DOMAIN_TITLES[group.id]?.en) || (zh.value ? group.labelZh : group.labelEn),
    danger: ['code', 'subagent', 'team', 'browser', 'browser-extra'].includes(group.id),
  })))

const canRelaxDomain = (row: PluginAgentOverviewRow, key: string): boolean => {
  if (!row.agentRunDeclared) return false
  if (key === 'files') return row.permissions.includes('fs')
  return true
}

const capabilityOn = (row: PluginAgentOverviewRow, key: string): boolean => {
  const cap = capabilityDomains.value.find((x) => x.key === key)
  return !!cap && draftOf(row)[cap.draft]
}

const toggleCapability = (row: PluginAgentOverviewRow, key: string) => {
  if (!canRelaxDomain(row, key)) return
  const cap = capabilityDomains.value.find((x) => x.key === key)
  if (!cap) return
  edit(row, { [cap.draft]: !draftOf(row)[cap.draft] } as Partial<Draft>)
}

const edit = (row: PluginAgentOverviewRow, patch: Partial<Draft>) => {
  drafts.value = { ...drafts.value, [row.pluginId]: { ...draftOf(row), ...patch } }
}

const discard = (row: PluginAgentOverviewRow) => {
  const next = { ...drafts.value }
  delete next[row.pluginId]
  drafts.value = next
}

const reload = async () => {
  loading.value = true
  try {
    rows.value = await collectPluginAgentOverview()
    drafts.value = {}
  } finally {
    loading.value = false
  }
}

onMounted(reload)

const onSave = async (row: PluginAgentOverviewRow) => {
  const d = draftOf(row)
  // 钳到面板承诺的区间（服务端还会再钳一次；这里只是别让用户看到自己填了 99 却生效 3）
  const limits = {
    concurrency: Math.max(1, Math.min(200, Math.floor(d.concurrency) || 1)),
    // 0 = 无限（合法值，不能 `|| 20` 吞掉）；非法值回落默认 20
    callsPerHour: (() => {
      const n = Math.floor(Number(d.callsPerHour))
      return Number.isFinite(n) && n >= 0 ? Math.min(200, n) : 20
    })(),
  }
  const relax = {
    interaction: d.relaxInteraction,
    files: d.relaxFiles,
    web: d.relaxWeb,
    code: d.relaxCode,
    knowledge: d.relaxKnowledge,
    subagent: d.relaxSubagent,
    team: d.relaxTeam,
    browser: d.relaxBrowser,
    browserExtra: d.relaxBrowserExtra,
    integration: d.relaxIntegration,
  }
  const relaxLabels = {
    interaction: zh.value ? '对话与计划' : 'Conversation & Plan',
    files: zh.value ? '文件与目录' : 'Files & Folders',
    web: zh.value ? '联网搜索' : 'Web Search',
    code: zh.value ? '代码与命令' : 'Code & Shell',
    knowledge: zh.value ? '知识与技能' : 'Knowledge & Skills',
    subagent: zh.value ? '子代理' : 'Subagents',
    team: 'Agent Teams',
    browser: zh.value ? '浏览器自动化' : 'Browser Automation',
    browserExtra: zh.value ? '浏览器扩展工具' : 'Browser Extras',
    integration: zh.value ? 'MCP 与插件' : 'MCP & Plugins',
  }
  const enabledDomains = (Object.keys(relax) as Array<keyof typeof relax>)
    .filter((k) => relax[k])
    .map((k) => relaxLabels[k])
  const relaxSummary = enabledDomains.length
    ? enabledDomains.join(zh.value ? '、' : ', ')
    : (zh.value ? '全部关闭' : 'all off')
  const perHourText = limits.callsPerHour === 0 ? (zh.value ? '无限' : 'unlimited') : `${limits.callsPerHour}`
  try {
    await ElMessageBox.confirm(
      zh.value
        ? `修改「${row.name}」的委派额度与能力域？\n副本：并发 ${limits.concurrency}、每小时 ${perHourText}`
          + `\n授权能力域：${relaxSummary}`
          + (enabledDomains.length ? '\n\n注意：开启后，被委派的智能体会拿到对应工具；代码与命令、子代理、Agent Teams、浏览器自动化属于高风险能力。' : '')
        : `Update delegation limits and capabilities for “${row.name}”?\nConcurrency ${limits.concurrency}, ${perHourText}/hour`
          + `\nCapability domains: ${relaxSummary}`
          + (enabledDomains.length ? '\n\nEnabled domains give the delegated agent the corresponding tools. Code & Shell, subagents, Agent Teams and browser automation are high risk.' : ''),
      zh.value ? '插件权限' : 'Plugin permissions',
      { type: 'warning', confirmButtonText: zh.value ? '确定' : 'OK', cancelButtonText: zh.value ? '取消' : 'Cancel' },
    )
  } catch {
    return
  }
  busy.value = row.pluginId
  try {
    const ok = await setPluginAgentConfig(row.pluginId, { limits, relax })
    if (ok) {
      ElMessage.success(zh.value ? '已保存' : 'Saved')
      await reload()
    } else {
      ElMessage.error(zh.value ? '保存失败（未连接到主进程？）' : 'Save failed (main process not reachable?)')
    }
  } finally {
    busy.value = ''
  }
}

const onResetConfig = async (row: PluginAgentOverviewRow) => {
  try {
    await ElMessageBox.confirm(
      zh.value
        ? `把「${row.name}」的委派设置恢复成默认？\n并发 1、每小时 20 次、能力域全部关闭。`
        : `Reset “${row.name}” to defaults?\n1 concurrent, 20/hour, all capability domains off.`,
      zh.value ? '插件权限' : 'Plugin permissions',
      { type: 'warning', confirmButtonText: zh.value ? '确定' : 'OK', cancelButtonText: zh.value ? '取消' : 'Cancel' },
    )
  } catch {
    return
  }
  busy.value = row.pluginId
  try {
    const ok = await setPluginAgentConfig(row.pluginId, { reset: true })
    if (ok) {
      ElMessage.success(zh.value ? '已恢复默认' : 'Reset')
      await reload()
    } else {
      ElMessage.error(zh.value ? '操作失败' : 'Failed')
    }
  } finally {
    busy.value = ''
  }
}

/**
 * 改写**工具审批**三态。与委派同意同一口径：弹一次确认（主进程还会再确认一次），
 * 改完重载 —— 这一页不做任何本地判定，显示的就是主进程的实况。
 */
const onToolApproval = async (row: PluginAgentOverviewRow, state: 'allow' | 'ask' | 'deny') => {
  if (state === row.toolApproval) return
  const label =
    state === 'allow'
      ? zh.value ? '以后不再询问，直接允许' : 'allow without asking again'
      : state === 'deny'
        ? zh.value ? '不再询问，直接拒绝' : 'refuse without asking'
        : zh.value ? '每次调用都重新询问' : 'ask on every call'
  try {
    await ElMessageBox.confirm(
      zh.value
        ? `把「${row.name}」的工具审批改成：${label}？\n（影响它的 ${row.approvalTools.length} 个工具：${row.approvalTools.join('、')}）`
        : `Set “${row.name}” tool approval to ${label}?`,
      zh.value ? '工具审批' : 'Tool approval',
      { type: 'warning', confirmButtonText: zh.value ? '确定' : 'OK', cancelButtonText: zh.value ? '取消' : 'Cancel' },
    )
  } catch {
    return
  }
  busy.value = row.pluginId
  try {
    const ok = await setPluginToolApproval(row.pluginId, state)
    if (ok) await reload()
    else ElMessage.error(zh.value ? '更新失败' : 'Update failed')
  } finally {
    busy.value = ''
  }
}

type TriState = 'allow' | 'ask' | 'deny'

/**
 * 三态控件的**纯展示层**：图标即状态，`title` 说明"现在是什么 + 点击会变成什么"。
 *
 * 为什么不用 `<select>`：这一页要压在一行里，而原生下拉在深色模式下是**白底下拉 + 继承来的
 * 白字**（面板把 background 覆盖成 transparent 时就更是如此）。图标按钮既避开这个坑，也比三选一
 * 的下拉窄得多。改状态仍走同一套确认流程（`onConsent` / `onToolApproval`），语义没变。
 */
const NEXT_STATE: Record<TriState, TriState> = { ask: 'allow', allow: 'deny', deny: 'ask' }
const stateIcon = (s: TriState) => (s === 'allow' ? 'fa-check-circle' : s === 'deny' ? 'fa-ban' : 'fa-question-circle')
const stateClass = (s: TriState) => (s === 'allow' ? 'is-allow' : s === 'deny' ? 'is-deny' : 'is-ask')
const stateLabel = (s: TriState) =>
  s === 'allow'
    ? zh.value ? '已允许' : 'allowed'
    : s === 'deny'
      ? zh.value ? '已拒绝' : 'denied'
      : zh.value ? '每次询问' : 'asks each time'
const nextLabel = (s: TriState) => stateLabel(NEXT_STATE[s])

const consentTitle = (row: PluginAgentOverviewRow) => {
  if (!row.agentRunDeclared) return zh.value ? '该插件未声明 agent.run，不能委派智能体' : 'This plugin does not declare agent.run'
  return zh.value
    ? `委派智能体：${stateLabel(row.consent)}（点击改为：${nextLabel(row.consent)}）`
    : `Agent delegation: ${stateLabel(row.consent)} (click for: ${nextLabel(row.consent)})`
}
const cycleConsent = (row: PluginAgentOverviewRow) => onConsent(row, NEXT_STATE[row.consent])

const toolApprovalTitle = (row: PluginAgentOverviewRow) => {
  if (!row.approvalTools.length) {
    return zh.value
      ? '该插件没有需要审批的工具（未声明 fs / shell）'
      : 'No tools need approval (the plugin declares no fs / shell)'
  }
  const list = row.approvalTools.join(zh.value ? '、' : ', ')
  return zh.value
    ? `工具审批：${stateLabel(row.toolApproval)}（点击改为：${nextLabel(row.toolApproval)}）\n会被问的工具：${list}`
    : `Tool approval: ${stateLabel(row.toolApproval)} (click for: ${nextLabel(row.toolApproval)})\nTools that ask: ${list}`
}
const cycleToolApproval = (row: PluginAgentOverviewRow) => onToolApproval(row, NEXT_STATE[row.toolApproval])

/**
 * 工作目录（被委派 agent 的 cwd）。
 *
 * 候选只有"用户授权过的**可写**文件夹"（主进程给的 `workRootOptions`）—— 因为这个目录同时是
 * `read_file` / `write_file` 的围栏（`rendererTools.ts` 用 `resolvePath(input.path, ctx.cwd)`），
 * 让插件或界面随便填一个路径就等于把围栏交出去。
 *
 * 授权被撤销后，旧值仍会出现在下拉里并带 ⚠（否则 select 的 value 匹配不上任何 option，会显示空白，
 * 用户不知道发生了什么）。那种情况下**运行时会被主进程拒绝**（fail-loud，不悄悄退回默认）。
 */
const baseName = (p: string) => String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(p)

const workRootChoices = (row: PluginAgentOverviewRow): string[] => {
  const list = [...row.workRootOptions]
  if (row.workRoot && !list.includes(row.workRoot)) list.unshift(row.workRoot)
  return list
}

const workRootTitle = (row: PluginAgentOverviewRow) => {
  const stale = !!row.workRoot && !row.workRootOptions.includes(row.workRoot)
  if (stale) {
    return zh.value
      ? `当前：${row.workRoot}\n⚠ 这个文件夹已经不在可写授权里了（授权被撤销？）—— 运行时会直接报错，请重新选一个或改回默认。`
      : `Current: ${row.workRoot}\n⚠ This folder is no longer a writable grant (revoked?) — runs will fail until you pick another or revert to default.`
  }
  const head = row.workRoot
    ? zh.value ? `当前：${row.workRoot}` : `Current: ${row.workRoot}`
    : zh.value ? '当前：默认（知识库根）' : 'Current: default (KB root)'
  const hint = row.workRootOptions.length
    ? zh.value
      ? `可选：${row.workRootOptions.join('、')}`
      : `Options: ${row.workRootOptions.join(', ')}`
    : zh.value
      ? '还没有可选的文件夹：先到「插件 → 管理 → 该插件 → 文件授权」点「允许写入某文件夹…」'
      : 'No folder to pick yet: first grant one under Plugins → Manage → this plugin → File access'
  return `${head}\n${hint}`
}

const onWorkRoot = async (row: PluginAgentOverviewRow, value: string) => {
  if (value === row.workRoot) return
  const label = value ? baseName(value) : zh.value ? '默认（知识库根）' : 'default (KB root)'
  try {
    await ElMessageBox.confirm(
      zh.value
        ? `把「${row.name}」被委派智能体的工作目录改成：${label}？\n相对路径会按这个目录解析，写入也围在它里面。`
        : `Set “${row.name}” delegated working directory to ${label}?\nRelative paths resolve against it and writes stay inside it.`,
      zh.value ? '工作目录' : 'Working directory',
      { type: 'warning', confirmButtonText: zh.value ? '确定' : 'OK', cancelButtonText: zh.value ? '取消' : 'Cancel' },
    )
  } catch {
    return
  }
  busy.value = row.pluginId
  try {
    const ok = await setPluginAgentConfig(row.pluginId, { cwd: value })
    if (ok) await reload()
    else ElMessage.error(zh.value ? '更新失败（该文件夹必须在可写授权内）' : 'Update failed (the folder must be a writable grant)')
  } finally {
    busy.value = ''
  }
}

const onConsent = async (row: PluginAgentOverviewRow, consent: 'allow' | 'ask' | 'deny') => {
  if (consent === row.consent) return
  const label =
    consent === 'allow'
      ? zh.value ? '以后不再询问，直接允许' : 'allow without asking again'
      : consent === 'deny'
        ? zh.value ? '不再询问，直接拒绝' : 'refuse without asking'
        : zh.value ? '每次调用都重新询问' : 'ask on every call'
  try {
    await ElMessageBox.confirm(
      zh.value ? `把「${row.name}」的委派改成：${label}？` : `Set “${row.name}” delegation to ${label}?`,
      zh.value ? '委派同意' : 'Delegation consent',
      { type: 'warning', confirmButtonText: zh.value ? '确定' : 'OK', cancelButtonText: zh.value ? '取消' : 'Cancel' },
    )
  } catch {
    return
  }
  busy.value = row.pluginId
  try {
    const ok = await setPluginAgentConsent(row.pluginId, consent)
    if (ok) await reload()
    else ElMessage.error(zh.value ? '更新失败' : 'Update failed')
  } finally {
    busy.value = ''
  }
}

const onResetUsage = async (row: PluginAgentOverviewRow) => {
  try {
    await ElMessageBox.confirm(
      zh.value
        ? `重置「${row.name}」本小时的委派计数？\n（并发上限不受影响）`
        : `Reset the hourly delegation counter for “${row.name}”?`,
      zh.value ? '委派额度' : 'Delegation budget',
      { type: 'warning', confirmButtonText: zh.value ? '确定' : 'OK', cancelButtonText: zh.value ? '取消' : 'Cancel' },
    )
  } catch {
    return
  }
  busy.value = row.pluginId
  try {
    const ok = await resetPluginAgentUsage(row.pluginId)
    if (ok) {
      ElMessage.success(zh.value ? '已重置' : 'Reset')
      await reload()
    } else {
      ElMessage.error(zh.value ? '重置失败' : 'Reset failed')
    }
  } finally {
    busy.value = ''
  }
}
</script>

<style scoped>
/* 外观照「插件 → 商店」那一页（同一个设置区里的兄弟页）。
   主题变量由运行时注入：--fontColor / --fontActiveColor / --borderColor / --menuColor / --menuActiveColor。 */
.plugin-perms {
  color: var(--fontColor);
}
/* 内边距必须由组件自带：Set.vue 的 .settings-group 是 scoped 样式，不会作用到子组件内部 */
.plugin-perms .settings-group {
  padding: 8px;
  margin-bottom: 0;
}
/* 标题与其它设置页一致：强调色 + 左侧竖条 + 下边框 */
.plugin-perms h3 {
  position: relative;
  color: var(--fontActiveColor);
  margin: 0 0 10px 0;
  padding: 0 0 8px 10px;
  border-bottom: 1px solid var(--borderColor);
  font-size: 14px;
  font-weight: 600;
}
.plugin-perms h3::before {
  content: '';
  position: absolute;
  left: 0;
  top: 3px;
  bottom: 9px;
  width: 3px;
  border-radius: 2px;
  background: var(--fontActiveColor);
}

/* ====== 标题右侧的问号（说明都挂它的 title 上）====== */
.pp-h3 {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.pp-topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  margin-bottom: 8px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--borderColor);
}
.pp-topbar .pp-h3 {
  flex: 1 1 220px;
  min-width: 0;
  margin: 0;
  padding-bottom: 0;
  border-bottom: 0;
}
.pp-topbar-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex-wrap: nowrap;
  margin-left: auto;
}
.pp-search {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 25px;
  padding: 0 7px;
  box-sizing: border-box;
  border: 1px solid var(--borderColor);
  border-radius: 5px;
  background-color: var(--backgroundColor);
  color: var(--fontColor);
  cursor: text;
}
.pp-search:focus-within {
  border-color: var(--fontActiveColor);
}
.pp-search i {
  font-size: 11px;
  opacity: 0.5;
  flex: 0 0 auto;
}
.pp-search input {
  width: 170px;
  min-width: 0;
  height: 22px;
  padding: 0;
  margin: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--fontColor);
  font-size: 11px;
}
.pp-search input::placeholder {
  color: var(--fontColor);
  opacity: 0.4;
}
.pp-refresh {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 25px;
  height: 25px;
  padding: 0;
  margin: 0;
  flex: 0 0 auto;
  border: 1px solid var(--borderColor);
  border-radius: 5px;
  background-color: var(--backgroundColor);
  color: var(--fontColor);
  font-size: 11px;
  cursor: pointer;
}
.pp-filter {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 25px;
  height: 25px;
  padding: 0;
  margin: 0;
  flex: 0 0 auto;
  border: 1px solid var(--borderColor);
  border-radius: 5px;
  background-color: var(--backgroundColor);
  color: var(--fontColor);
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
  opacity: 0.68;
}
.pp-filter:hover {
  opacity: 1;
  background-color: var(--menuActiveColor);
}
.pp-filter.is-on {
  opacity: 1;
  border-color: var(--fontActiveColor);
  color: var(--fontActiveColor);
  background-color: var(--menuActiveColor);
  font-weight: 600;
}
.pp-refresh:hover:not(:disabled) {
  background-color: var(--menuActiveColor);
  color: var(--fontActiveColor);
}
.pp-refresh:disabled {
  opacity: 0.5;
  cursor: default;
}
.pp-help {
  cursor: help;
  opacity: 0.55;
  font-size: 13px;
}
.pp-help:hover {
  opacity: 1;
  color: var(--fontActiveColor);
}

/* ====== 工具条与空态 ====== */
.pp-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.pp-count {
  font-size: 11px;
  opacity: 0.6;
  white-space: nowrap;
}
.pp-empty {
  padding: 14px;
  text-align: center;
  font-size: 12px;
  opacity: 0.7;
}
.pp-actions .button.small {
  padding: 2px 8px;
  font-size: 11px;
  height: 24px;
  cursor: pointer;
  border: 1px solid var(--borderColor);
  border-radius: 5px;
  background-color: var(--menuColor);
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}
.pp-actions .button.small:hover {
  background-color: var(--menuActiveColor);
}
.pp-actions .button.small.disabled {
  opacity: 0.6;
  cursor: default;
}

/* ====== 表格 ======
   紧凑目标：行高由 20px 的控件撑起（整行 ≈30px），字号 11px，单元格内边距 3px/6px。 */
.pp-table-wrap {
  overflow-x: auto;
}
.pp-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11px;
}
.pp-table th {
  text-align: left;
  padding: 4px 6px;
  font-size: 11px;
  font-weight: 600;
  color: var(--fontActiveColor);
  border-bottom: 1px solid var(--borderColor);
  white-space: nowrap;
}
/* 图标表头：宽度贴着内容（不写死宽度，否则带文字的「额度」会被裁掉），title 里是完整标题 */
.pp-table th.pp-th-icon {
  text-align: center;
  padding: 4px 2px;
  cursor: help;
  white-space: nowrap;
}
.pp-th-icon .pp-th-text {
  margin-left: 4px;
  font-weight: 600;
}
.pp-table td {
  padding: 3px 6px;
  border-bottom: 1px solid var(--borderColor);
  vertical-align: middle;
  line-height: 1.3;
}
.pp-center {
  text-align: center;
}
.pp-table tbody tr:hover td {
  background-color: var(--menuActiveColor);
}
.pp-row-off td {
  opacity: 0.5;
}
.pp-row-dirty td {
  background-color: var(--menuColor);
}
/* 插件列：名称 + 徽章 + id · 状态**压成一行**（这一列一旦两行，整张表每行都会跟着变两行） */
.pp-plugin {
  white-space: nowrap;
}
.pp-name {
  font-weight: 600;
  font-size: 12px;
  white-space: nowrap;
}
.pp-id {
  margin-left: 5px;
  font-size: 10px;
  opacity: 0.55;
  font-family: ui-monospace, Consolas, monospace;
}
/* 权限徽章：不换行（多了就裁掉，完整清单在 title 里）—— 同样是为了保住"一行" */
.pp-perms {
  max-width: 170px;
  white-space: nowrap;
  overflow: hidden;
}
.pp-none {
  opacity: 0.5;
}
.pp-badge {
  display: inline-block;
  padding: 0 5px;
  /* 不留底部外边距、并对齐中线：否则徽章会把行高顶高一点，"一行"就保不住了 */
  margin: 0 3px 0 0;
  vertical-align: middle;
  border: 1px solid var(--borderColor);
  border-radius: 8px;
  font-size: 10px;
  opacity: 0.85;
  white-space: nowrap;
}
.pp-badge-key {
  border-color: var(--fontActiveColor);
  color: var(--fontActiveColor);
}
.pp-badge-custom {
  border-color: #b45309;
  color: #b45309;
  margin-left: 4px;
}
/* 表单控件：**必须显式给背景与前景**。
   之前这里是 `background-color: transparent; color: inherit` —— 深色模式下原生输入/下拉
   的弹层是白底，而文字继承了 --fontColor（白），于是"白底白字"。
   全局 style.css 的 select 规则用的是 `color: var(--fontColor); background-color: var(--backgroundColor)`，
   这里跟着它走（两个变量随主题一起翻转，所以明暗两套都对）。 */
.pp-num {
  height: 20px;
  padding: 0 4px;
  margin: 0;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  background-color: var(--backgroundColor);
  color: var(--fontColor);
  font-size: 11px;
  box-sizing: border-box;
  width: 44px;
}
.pp-num-wide {
  width: 54px;
}
/* 「无限」开关：0 次/小时 = 不限制；点一下在 0 与 20 之间切换 */
.pp-inf {
  height: 20px;
  width: 20px;
  margin: 0 0 0 2px;
  padding: 0;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  background-color: var(--backgroundColor);
  color: var(--fontColor);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  opacity: 0.65;
}
.pp-inf.is-on {
  opacity: 1;
  color: var(--fontActiveColor);
  border-color: var(--fontActiveColor);
}
.pp-inf:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

/* ====== 三态图标按钮（委派 / 工具审批）====== */
.pp-state {
  width: 22px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  margin: 0;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  background-color: var(--backgroundColor);
  color: var(--fontColor);
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
}
.pp-state:hover:not(:disabled) {
  background-color: var(--menuActiveColor);
}
.pp-state:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.pp-state.is-allow {
  color: #16a34a;
  border-color: #16a34a;
}
.pp-state.is-deny {
  color: #e74c3c;
  border-color: #e74c3c;
}
.pp-state.is-ask {
  opacity: 0.75;
}

/* ====== 放宽开关（图标即开关）====== */
.pp-relax {
  white-space: nowrap;
}
.pp-toggle {
  width: 24px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  margin: 0 3px 0 0;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  background-color: var(--backgroundColor);
  color: var(--fontColor);
  font-size: 11px;
  line-height: 1;
  opacity: 0.45;
  cursor: pointer;
}
.pp-toggle.is-on {
  opacity: 1;
  color: var(--fontActiveColor);
  border-color: var(--fontActiveColor);
}
.pp-toggle.is-off {
  opacity: 0.3;
  cursor: not-allowed;
}
.pp-toggle:hover:not(:disabled) {
  background-color: var(--menuActiveColor);
}

/* ====== 行内图标动作（重置 / 保存 / 放弃 / 撤销自定义）====== */
.pp-icon-link {
  cursor: pointer;
  opacity: 0.55;
  font-size: 12px;
  padding: 0 2px;
}
.pp-icon-link:hover {
  opacity: 1;
  color: var(--fontActiveColor);
}
.pp-icon-link.is-save:hover {
  color: #16a34a;
}

/* 额度列：并发 × 每小时 · 本小时已用 + 重置，全部一行 */
.pp-budget {
  white-space: nowrap;
}
.pp-sep {
  opacity: 0.5;
  margin: 0 3px;
}
.pp-usage {
  margin-left: 6px;
  font-variant-numeric: tabular-nums;
  opacity: 0.8;
}
.pp-lim {
  opacity: 0.5;
  margin-left: 1px;
}
.pp-inflight {
  opacity: 0.6;
  margin-left: 2px;
}
/* 工作目录下拉：唯一的 select（候选是动态的，没法用图标表达）。
   深色适配沿用全局规则的口径：显式给背景与前景，否则原生弹层会是白底 + 继承来的白字。 */
.pp-work-select {
  width: 100%;
  max-width: 150px;
  height: 20px;
  padding: 0 2px;
  margin: 0;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  background-color: var(--backgroundColor);
  color: var(--fontColor);
  font-size: 11px;
  box-sizing: border-box;
}
.pp-work-select option {
  background-color: var(--backgroundColor);
  color: var(--fontColor);
}

/* 动作列：贴住图标宽度（不占一整列的文字宽度），改了才出现内容 —— 没有留白 */
.pp-ops {
  width: 1%;
  white-space: nowrap;
  text-align: right;
  padding-left: 2px;
}

/* ====== 响应式卡片（窄窗口不再依赖横向滚动看后面的列） ====== */
.pp-cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(390px, 100%), 1fr));
  align-items: start;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
}
.pp-card {
  min-width: 0;
  box-sizing: border-box;
  padding: 6px 8px 7px;
  border: 1px solid var(--borderColor);
  border-radius: 7px;
  background-color: var(--menuColor);
}
.pp-card.pp-row-off {
  opacity: 0.58;
}
.pp-card.pp-row-dirty {
  border-color: var(--fontActiveColor);
  box-shadow: inset 3px 0 0 var(--fontActiveColor);
}
.pp-card-head {
  display: flex;
  flex-wrap: nowrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 6px;
}
.pp-card-title {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 7px;
  min-width: 0;
  flex: 0 1 auto;
}
.pp-card-title .pp-name {
  white-space: normal;
  overflow-wrap: anywhere;
}
.pp-card-title .pp-id {
  white-space: normal;
  overflow-wrap: anywhere;
}
.pp-card-ops {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
}
.pp-card-side {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 4px 6px;
  flex: 1 1 auto;
  min-width: 0;
  margin-left: auto;
}
.pp-op {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 23px;
  height: 23px;
  padding: 0;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  background-color: var(--backgroundColor);
  color: var(--fontColor);
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
}
.pp-op:hover:not(:disabled) {
  background-color: var(--menuActiveColor);
}
.pp-op:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.pp-op-primary {
  border-color: var(--fontActiveColor);
  color: var(--fontActiveColor);
}
.pp-card .pp-perms {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 3px;
  max-width: none;
  margin: 0;
  white-space: normal;
  overflow: visible;
}
.pp-perms-label {
  font-size: 10px;
  opacity: 0.45;
  padding: 0 1px;
}
.pp-card-grid {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  margin-top: 4px;
}
.pp-field {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.pp-field-delegation {
  order: 1;
  flex: 0 0 auto;
}
.pp-field-budget {
  order: 3;
  flex: 1 1 190px;
  min-width: 0;
}
.pp-field-work {
  order: 4;
  flex: 1 1 160px;
}
.pp-field-approval {
  order: 2;
  flex: 0 0 auto;
}
.pp-label {
  font-size: 10px;
  font-weight: 600;
  opacity: 0.7;
  white-space: nowrap;
}
.pp-control-line {
  display: flex;
  align-items: center;
  flex-wrap: nowrap;
  gap: 2px;
  min-width: 0;
}
.pp-field-note {
  font-size: 9px;
  line-height: 1.4;
  opacity: 0.58;
}
.pp-field-budget .pp-num {
  width: 32px;
  padding: 0 2px;
  font-size: 10px;
}
.pp-field-budget .pp-num-wide {
  width: 40px;
}
.pp-field-budget .pp-inf {
  width: 18px;
  height: 18px;
  margin-left: 0;
  font-size: 11px;
}
.pp-field-budget .pp-sep {
  margin: 0 1px;
}
.pp-field-budget .pp-usage {
  margin-left: 2px;
  font-size: 10px;
}
.pp-field-budget .pp-icon-link {
  font-size: 11px;
  padding: 0 1px;
}
.pp-card .pp-work-select {
  width: auto;
  min-width: 90px;
  flex: 1 1 110px;
  max-width: none;
  height: 22px;
}
.pp-cap-block {
  margin-top: 5px;
  padding-top: 5px;
  border-top: 1px solid var(--borderColor);
}
.pp-cap-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
  margin-bottom: 3px;
}
.pp-cap-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 3px;
}
.pp-cap-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 21px;
  padding: 0 6px;
  border: 1px solid var(--borderColor);
  border-radius: 14px;
  background-color: var(--backgroundColor);
  color: var(--fontColor);
  font-size: 10px;
  white-space: nowrap;
  cursor: pointer;
  opacity: 0.52;
}
.pp-cap-btn:hover:not(:disabled) {
  opacity: 0.9;
  background-color: var(--menuActiveColor);
}
.pp-cap-btn.is-on {
  opacity: 1;
  border-color: var(--fontActiveColor);
  color: var(--fontActiveColor);
  background-color: var(--menuActiveColor);
  font-weight: 600;
}
.pp-cap-btn.is-on.is-danger {
  border-color: #d97706;
  color: #d97706;
}
.pp-cap-btn.is-off {
  opacity: 0.25;
  cursor: not-allowed;
}
.pp-cap-btn:disabled {
  cursor: not-allowed;
}
@media (max-width: 760px) {
  .pp-card {
    padding: 7px 9px;
  }
  .pp-search input {
    width: 120px;
  }
}
@media (max-width: 500px) {
  .pp-card-grid {
    grid-template-columns: 1fr;
  }
}
</style>
