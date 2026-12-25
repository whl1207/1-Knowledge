<template>
  <div
    class="ai-chat-container"
    :class="{ 'drop-files-active': dropFilesActive, narrow: isNarrowLayout }"
    @dragenter="onHomeDragEnter"
    @dragover="onHomeDragOver"
    @dragleave="onHomeDragLeave"
    @drop="onHomeDrop"
  >
    <!-- 拖入文件提示遮罩（桌面端与网页端一致：松开即加入待发送附件 / 知识库） -->
    <div v-if="dropFilesActive" class="drop-files-hint">
      <div class="drop-files-hint-card">
        <i class="fa fa-cloud-upload"></i>
        <span>{{ store.locales == 'zh' ? '松开即可添加文件 / 图片' : 'Drop to attach files / images' }}</span>
        <span class="drop-files-hint-sub">{{ currentChat.mode === 'retrieval'
          ? (store.locales == 'zh' ? '知识库模式：.kb 将作为知识库关联' : 'KB mode: .kb files become the knowledge base')
          : (store.locales == 'zh' ? '支持图片与 md / docx / pdf / txt / xlsx 等文档' : 'Images and md / docx / pdf / txt / xlsx documents') }}</span>
      </div>
    </div>
    <!-- 聊天列表侧边栏（收起时用宽度动画滑出，不再 v-show 直接消失） -->
    <div class="chat-sidebar" :class="{ collapsed: !showSidebar }" @contextmenu="onChatNavContextMenu">
      <!-- 顶部工具栏：搜索 + 新建聊天 -->
      <div class="chat-toolbar">
        <!-- 搜索框（展开状态） -->
        <div v-if="searchActive" class="chat-search-box">
          <i class="fa fa-search"></i>
          <input
            v-model="searchQuery"
            class="chat-search-input"
            :placeholder="store.locales == 'zh' ? '搜索聊天内容...' : 'Search chats...'"
            @keydown.esc="closeSearch"
          />
          <div v-if="searchQuery" class="chat-search-clear" @click="searchQuery = ''" :title="store.locales == 'zh' ? '清除' : 'Clear'">
            <i class="fa fa-times-circle"></i>
          </div>
        </div>
        <!-- 搜索按钮（收起状态） -->
        <div v-else class="chat-search-toggle" @click="openSearch" :title="store.locales == 'zh' ? '搜索聊天' : 'Search chats'">
          <i class="fa fa-search"></i>
        </div>
        <!-- 自动化任务（定时投递指令到对话） -->
        <div class="chat-new-btn chat-schedule-btn" @click="openSchedulePanel" :title="store.locales == 'zh' ? '自动化任务' : 'Scheduled tasks'">
          <i class="fa fa-clock-o"></i>
        </div>
        <!-- 新建聊天按钮 -->
        <div class="chat-new-btn" @click="onToolbarNewChat" :title="store.locales == 'zh' ? '新建聊天' : 'New chat'">
          <i class="fa fa-plus"></i>
        </div>
      </div>
      <!-- 普通聊天列表（vuedraggable 支持整行拖拽调整顺序；按工作区分组时禁用拖动，改由分组头分隔）。
           ⚠️ 拖动排序由 vuedraggable 实现，它要求 **#item 插槽的根上只有「每个条目一个节点」**：
           插槽里不能再放 HTML 注释 / 额外兄弟节点（开发构建会保留注释 → 节点数多于列表长度 →
           它会抛 "Item slot must have only one child" 并在 updated 钩子里崩成
           "Cannot read properties of undefined (reading 'updated')"）。分组头只能作为**条目内部**
           的 v-if 子节点（见下面 .chat-row-wrap 里那个 v-if）。 -->
      <draggable
        v-model="chatListEntries"
        item-key="key"
        class="chat-list scoll"
        :animation="150"
        ghost-class="chat-item-ghost"
        :disabled="chatOrderMode === 'workspace'"
        @end="onChatListDragEnd($event)"
      >
        <template #item="{ element }">
          <div class="chat-row-wrap">
            <div
              v-if="element.head"
              class="chat-group-head"
              :class="{ collapsed: element.collapsed }"
              :data-workspace="element.head.workspace"
              :draggable="chatOrderMode === 'workspace' && !element.head.noWorkspace && !element.head.mcpGroup && !element.head.externalGroup"
              @dragstart.stop="!element.head.noWorkspace && !element.head.mcpGroup && !element.head.externalGroup && onWorkspaceDragStart(element.head.workspace, $event)"
              @dragover.prevent.stop
              @drop.stop="!element.head.noWorkspace && !element.head.mcpGroup && !element.head.externalGroup && onWorkspaceDrop(element.head.workspace)"
              @dragend.stop="draggingWorkspace = ''"
              :title="(element.head.mcpGroup
                ? (store.locales == 'zh' ? 'MCP 调用会话' : 'MCP sessions')
                : element.head.externalGroup
                ? (store.locales == 'zh' ? '插件导入的微信会话' : 'Plugin-imported WeChat sessions')
                : (element.head.noWorkspace ? (store.locales == 'zh' ? '未选择工作区' : 'No workspace') : element.head.workspace))
                + (store.locales == 'zh' ? ' · 点击折叠/展开' : ' · click to collapse/expand')"
              @click="toggleWorkspaceCollapsed(element.head.workspace)"
              @contextmenu.prevent.stop="onChatNavContextMenu($event, null, element.head.workspace)"
            >
              <i class="fa" :class="element.collapsed ? 'fa-folder-o' : 'fa-folder-open-o'"></i>
              <span class="chat-group-name">{{ element.head.label }}</span>
              <span
                v-if="element.head.runningCount"
                class="chat-group-running"
                :title="store.locales == 'zh'
                  ? `${element.head.runningCount} 个会话正在运行`
                  : `${element.head.runningCount} chats running`"
              >
                <i class="fa fa-circle-o-notch fa-spin"></i>
                <span>{{ element.head.runningCount }}</span>
              </span>
              <!-- 在该工作区下新建对话：分组头右侧的 +（消息数量后面） -->
              <span
                v-if="!element.head.noWorkspace && !element.head.mcpGroup && !element.head.externalGroup"
                class="chat-group-add"
                :title="store.locales == 'zh'
                  ? `在「${element.head.label}」工作区新建对话`
                  : `New chat in ${element.head.label}`"
                @click.stop="createNewChat(element.head.workspace)"
              >
                <i class="fa fa-plus"></i>
              </span>
            </div>
            <div
              class="chat-item"
              :data-chat-id="element.chat.id"
              :draggable="chatOrderMode === 'workspace'"
              @dragstart.stop="onChatNativeDragStart(element.chat.id, $event)"
              @dragover.prevent.stop
              @drop.stop="onChatNativeDrop(element.chat.id)"
              @dragend.stop="nativeDraggingChatId = ''"
              v-show="isChatMatched(element.chat) && !element.collapsed"
              :class="{ 
                active: activeRootIndex === element.originalIndex,
                generating: isChatRunning(element.chat),
                'has-background-execution': globalExecutionState.isExecuting && globalExecutionState.chatId === element.chat.id && currentChatIndex !== element.originalIndex,
                'chat-retrieval': element.chat.mode === 'retrieval',
                'chat-workflow': element.chat.mode === 'workflow',
                'chat-agent': element.chat.mode === 'agent',
                'chat-agent2': element.chat.mode === 'agent2',
                'chat-swarm': element.chat.mode === 'swarm',
                archived: element.chat.archived
              }"
              @click="openChatFromList(element.chat.id)"
              @contextmenu.stop="onChatNavContextMenu($event, element.originalIndex)"
            >
              <div class="chat-item-body">
                <div class="chat-item-header">
                  <span class="chat-title">
                    <div v-if="element.chat.mode === 'normal'" class="mode-icon" title="普通模式">
                      <i class="fa fa-user-o"></i>
                    </div>
                    <div v-if="element.chat.mode === 'retrieval'" class="mode-icon" title="知识库模式">
                      <i class="fa fa-book"></i>
                    </div>
                    <div v-else-if="element.chat.mode === 'workflow'" class="mode-icon" title="工作流模式">
                      <i class="fa fa-stumbleupon"></i>
                    </div>
                    <div v-else-if="element.chat.mode === 'agent'" class="mode-icon" title="智能体（Agent 预设）">
                      <i class="fa fa-user-circle"></i>
                    </div>
                    <div v-else-if="element.chat.mode === 'agent2'" class="mode-icon" title="智能体（通用）">
                      <i class="fa fa-android"></i>
                    </div>
                    <div v-else-if="element.chat.mode === 'swarm'" class="mode-icon" title="集群（多智能体协作）">
                      <i class="fa fa-users"></i>
                    </div>
                    {{ element.chat.title || (store.locales == 'zh' ? `聊天 ${element.originalIndex + 1}` : `Chat ${element.originalIndex + 1}`) }}
                  </span>
                  <span class="chat-time">{{ getChatTimeText(element.chat) }}</span>
                  <div class="chat-item-right">
                    <!-- 当前聊天的运行指示器（生成中 / 集群运行中 / 后台执行）；删除走右键菜单 -->
                    <div v-if="isChatRunning(element.chat) || shouldShowBackgroundExecution(element.chat, element.originalIndex)" 
                     class="execution-indicator" 
                     :title="chatRunningTitle(element.chat)">
                      <i class="fa fa-spinner fa-spin"></i>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </template>
      </draggable>

    </div>
    
    <!-- 主聊天区域 -->
    <!-- 自动化任务：**替换消息导航右侧的全部面板**（对话面板 + 右侧栏），左侧聊天列表保留 -->
    <div v-if="showSchedulePanel" class="chat-main schedule-host">
      <SchedulePanel
        :chats="chats"
        :current-chat-id="currentChat?.id"
        :current-chat="currentChat"
        :sidebar-visible="showSidebar"
        @toggle-sidebar="toggleSidebar"
        @close="showSchedulePanel = false"
      />
    </div>
    <div v-show="!showSchedulePanel" class="chat-main" :class="{ 'sidebar-hidden': !showSidebar, 'empty-chat': isEmptyChat && !isTeamChat }"
      :style="{ '--composer-shift': composerShift + 'px' }">
      <!-- 聊天头部（项目组模式改用 SwarmTeamStream 顶栏：开关 + 标题与页签同排一行） -->
      <div v-if="!isTeamChat" class="chat-header" ref="chatHeaderRef" @wheel="handleHeaderWheel">
        <!-- 聊天列表开关（fa-bars）：纯图标（不用按钮盒子样式），初始不显示聊天列表，点这里展开 / 收起 -->
        <div class="sidebar-toggle-btn" @click="toggleSidebar"
          :title="showSidebar
            ? (store.locales=='zh' ? '隐藏聊天列表' : 'Hide chat list')
            : (store.locales=='zh' ? '显示聊天列表' : 'Show chat list')">
          <i class="fa fa-bars"></i>
        </div>
        <!-- 聊天标题（有历史消息时才显示；空白聊天时头部只留开关/模型等） -->
        <input 
          v-if="!isEmptyChat"
          :key="currentChat.id"
          :value="currentChat.title"
          :placeholder="currentChatFallbackTitle"
          :title="store.locales=='zh' ? '点击修改聊天标题' : 'Click to rename this chat'"
          class="chat-title-input"
          @input="onChatTitleInput"
          @change="onChatTitleChange"
        />
        <!-- 右上角运行信息（从左到右依次）：本会话累计多少轮多少步 → 对话消耗的 token
             （来源回报了缓存命中时带缓存命中比例）→ 上下文占用环。
             模型选择已移到输入区左下角（与模式等左侧控件同一行、同一套样式）。 -->
        <div v-if="!isEmptyChat" class="chat-header-stats">
          <span v-if="chatStatsSummaryTitle" class="chat-stat chat-stats-summary" :title="chatStatsSummaryTitle">
            <i class="fas fa-chart-line"></i>
          </span>
          <span v-if="agentProgressLabel" class="chat-stat chat-stat-progress" :title="agentProgressTitle">
            <i class="fas fa-sync-alt"></i>{{ agentProgressLabel }}
          </span>
          <span v-if="chatUsageLabel" class="chat-stat chat-stat-tokens" :title="chatUsageTitle">
            <i class="fas fa-coins"></i>{{ chatUsageLabel }}
          </span>
          <!-- 推理速度：最近一步模型请求的 tok/s（不含工具执行，与 DSH 同口径） -->
          <span v-if="chatSpeedLabel || prefillLive" class="chat-stat chat-stat-speed" :title="chatSpeedTitle">
            <i class="fas fa-tachometer"></i>{{ chatSpeedLabel }}
          </span>
          <span v-if="cacheHitLabel" class="chat-stat chat-stat-cache" :title="cacheHitTitle">
            <i class="fas fa-bolt"></i>{{ cacheHitLabel }}
          </span>
          <!-- 上下文占用圆环（参考 DeepSeek Harness） -->
          <div v-if="contextUsageVisible" class="context-usage" :title="contextUsageTooltip">
            <svg class="context-ring" viewBox="0 0 36 36">
              <circle class="context-ring-bg" cx="18" cy="18" r="15.5"></circle>
              <circle class="context-ring-val" cx="18" cy="18" r="15.5"
                :style="{ stroke: contextRingColor, strokeDasharray: contextRingLen + ' ' + contextRingCirc }"
                transform="rotate(-90 18 18)"></circle>
            </svg>
          </div>
        </div>
        <ShellJobsBadge :chat-id="String(currentChat.id || '')" :owner-ids="currentChatJobOwners" />
        <!-- 右侧栏开关（DSH 同款）：文件 / 终端 / 浏览器，配置按聊天各自保存；
             样式与左侧 fa-bars 开关一致（纯图标，无边框 / 无盒底） -->
        <div
          class="dock-toggle-btn"
          :class="{ active: dockState.open }"
          @click="toggleDock"
          :title="dockState.open
            ? (store.locales=='zh' ? '收起右侧栏' : 'Hide side panel')
            : (store.locales=='zh' ? '右侧栏：文件 / 终端 / 浏览器' : 'Side panel: Files / Terminal / Browser')"
        >
          <i class="fa fa-columns"></i>
        </div>
      </div>

      <!-- 模型选择面板（来源 + 模型合一）：teleport 到 body，
           避免被 chat-header 的 overflow 裁剪；位置按按钮矩形固定定位 -->
      <teleport to="body">
        <div v-if="modelPickerVisible" class="context-menu-overlay" @click="closeModelPicker" @contextmenu.prevent="closeModelPicker"></div>
        <div
          v-if="modelPickerVisible"
          class="model-picker-panel composer-panel"
          :class="{ above: modelPickerAbove }"
          :style="{ left: modelPickerPos.left + 'px', top: modelPickerPos.top + 'px' }"
          @click.stop
        >
          <!-- 顶部只有搜索框（不再有标题）：输入即过滤模型名 / 来源名，Esc 关闭，Enter 直接选第一个 -->
          <div class="model-picker-search">
            <i class="fa fa-search model-picker-search-icon"></i>
            <input
              ref="modelPickerSearchRef"
              v-model="modelPickerQuery"
              class="model-picker-search-input"
              type="text"
              spellcheck="false"
              :placeholder="store.locales=='zh' ? '搜索模型' : 'Search models'"
              @keydown.esc.stop="closeModelPicker"
              @keydown.enter.prevent="pickFirstModelMatch"
            />
            <i
              class="fas fa-sync-alt model-picker-refresh"
              :class="{ 'fa-spin': modelPickerRefreshing }"
              :title="store.locales=='zh' ? '刷新模型列表（探测当前来源）' : 'Refresh models (probe current source)'"
              @click.stop="refreshModelPicker"
            ></i>
          </div>
          <div class="model-picker-body scoll">
            <!-- 预设「跟随默认」但本聊天手动选过模型 → 可在这里改回跟随全局（搜索时不显示） -->
            <template v-if="!modelPickerQuery.trim() && chatFollowsPresetDefault && !chatFollowsGlobalModel">
              <div
                class="model-picker-item model-picker-follow"
                :title="store.locales=='zh'
                  ? '清除本聊天的模型覆盖，之后跟随「设置 → 模型」里的当前来源与模型'
                  : 'Clear this chat’s model override and follow Settings → Models again'"
                @click="followGlobalModelInPicker"
              >
                <i class="fa fa-undo"></i>
                <span class="model-picker-item-name">
                  {{ store.locales=='zh' ? `跟随默认（${globalModelLabel}）` : `Follow default (${globalModelLabel})` }}
                </span>
              </div>
              <div class="model-picker-divider"></div>
            </template>
            <template v-for="group in visibleModelPickerGroups" :key="group.key">
              <!-- 来源标题：点击 = 切到该来源并用它的默认模型，随后探测它的模型列表
                   （没探测过的来源（本地 Ollama / LM Studio 等）也能这样把模型刷出来） -->
              <div
                class="model-picker-group"
                :class="{ current: isCurrentSource(group) }"
                :title="store.locales=='zh'
                  ? '点击切换到这个来源并刷新它的模型列表'
                  : 'Click to switch to this source and refresh its models'"
                @click.stop="selectLlmSourceInPicker(group)"
              >
                <span class="model-picker-group-name">{{ group.label }}</span>
                <span v-if="isCurrentSource(group)" class="model-picker-group-current">
                  {{ store.locales=='zh' ? '当前' : 'current' }}
                </span>
                <span v-if="group.models.length" class="model-picker-group-count">{{ group.models.length }}</span>
                <span v-else class="model-picker-group-none">{{ store.locales=='zh' ? '暂无模型' : 'no models' }}</span>
              </div>
              <div
                v-for="model in group.models"
                :key="group.key + '::' + model"
                class="model-picker-item"
                :class="{ active: isModelPickerActive(group, model) }"
                :title="model"
                @click="pickModelInPicker(group, model)"
              >
                <span class="model-picker-item-name">
                  <!-- 搜索命中处高亮 -->
                  <template v-for="(part, pi) in modelPickerNameParts(model)" :key="pi">
                    <mark v-if="part.hit">{{ part.text }}</mark>
                    <template v-else>{{ part.text }}</template>
                  </template>
                </span>
                <i v-if="isModelPickerActive(group, model)" class="fa fa-check"></i>
              </div>
            </template>
            <div v-if="!modelPickerGroups.length" class="model-picker-group-empty">
              {{ store.locales=='zh' ? '没有启用的模型来源：请先在「设置 → 模型」中启用并配置' : 'No model source enabled — enable and configure one in Settings → Models' }}
            </div>
            <div v-else-if="!visibleModelPickerGroups.length && modelPickerQuery.trim()" class="model-picker-group-empty">
              {{ store.locales=='zh' ? '没有匹配的模型' : 'No matching model' }}
            </div>
            <!-- 未探测到模型的来源默认收起，点这里展开（点来源名即切换并探测）；搜索时不显示 -->
            <div
              v-if="modelPickerEmptyGroupCount"
              class="model-picker-footer"
              @click.stop="modelPickerShowEmpty = !modelPickerShowEmpty"
            >
              <i class="fa" :class="modelPickerShowEmpty ? 'fa-angle-up' : 'fa-angle-down'"></i>
              <span>{{ modelPickerShowEmpty
                ? (store.locales=='zh' ? '收起暂无模型的来源' : 'Hide sources without models')
                : (store.locales=='zh' ? `展开 ${modelPickerEmptyGroupCount} 个暂无模型的来源` : `Show ${modelPickerEmptyGroupCount} source(s) without models`) }}</span>
            </div>
          </div>
          <div v-if="!modelPickerQuery.trim()" class="model-picker-divider"></div>
          <!-- 思考强度：本聊天的覆盖值（缺省跟随「设置 → 模型」）。放在搜索框下方一条细行，
               不打断模型列表；搜索时隐藏，避免干扰结果 -->
          <div v-if="!modelPickerQuery.trim()" class="model-picker-effort">
            <span class="model-picker-effort-label">
              <i class="fa fa-lightbulb-o"></i>
              {{ store.locales=='zh' ? '思考强度' : 'Reasoning' }}
            </span>
            <div class="model-picker-effort-chips">
              <button
                v-for="opt in reasoningEffortOptions"
                :key="opt.value"
                type="button"
                class="model-picker-effort-chip"
                :class="{ active: effectiveReasoningEffort === opt.value, off: opt.value === 'none' && effectiveReasoningEffort !== 'none' }"
                :title="opt.title"
                @click.stop="setReasoningEffort(opt.value)"
              >{{ opt.label }}</button>
            </div>
            <button
              v-if="currentChat?.config?.reasoningEffort"
              type="button"
              class="model-picker-effort-reset"
              :title="store.locales=='zh' ? `恢复跟随设置页（当前 ${globalReasoningLabel}）` : `Follow Settings again (now ${globalReasoningLabel})`"
              @click.stop="setReasoningEffort(null)"
            ><i class="fa fa-undo"></i></button>
          </div>
        </div>
      </teleport>

      <!-- 消息区域 -->
      <div 
        class="message-container scoll"
        :class="{ 'is-team': isTeamChat }"
        id="messageContainer" 
        ref="messageContainer"
        @wheel="handleWheel"
        @scroll="handleScroll"
        @contextmenu.prevent="onMessageContextMenu"
      >
        <!-- Agent Teams（项目组）：独立消息栏；下方发送栏为共用控件 -->
        <SwarmTeamStream v-if="isTeamChat" :chat="currentChat">
          <!-- 顶栏左侧：聊天列表开关 + 聊天名称（原 chat-header 的两项，与工作台页签合并为一行） -->
          <template #head-left>
            <div class="sidebar-toggle-btn" @click="toggleSidebar"
              :title="showSidebar
                ? (store.locales=='zh' ? '隐藏聊天列表' : 'Hide chat list')
                : (store.locales=='zh' ? '显示聊天列表' : 'Show chat list')">
              <i class="fa fa-bars"></i>
            </div>
            <input
              v-if="!isEmptyChat"
              :key="currentChat.id"
              :value="currentChat.title"
              :placeholder="currentChatFallbackTitle"
              :title="store.locales=='zh' ? '点击修改聊天标题' : 'Click to rename this chat'"
              class="chat-title-input"
              @input="onChatTitleInput"
              @change="onChatTitleChange"
            />
            <!-- 右侧栏开关（项目组顶栏也要有；样式与左侧 fa-bars 开关一致） -->
            <div
              class="dock-toggle-btn"
              :class="{ active: dockState.open }"
              @click="toggleDock"
              :title="store.locales=='zh' ? '右侧栏：文件 / 终端 / 浏览器' : 'Side panel: Files / Terminal / Browser'"
            >
              <i class="fa fa-columns"></i>
            </div>
          </template>
        </SwarmTeamStream>
        <!-- 大会话正文加载中：先出骨架，避免主进程回放期间整块白屏 -->
        <div v-if="chatHydrating" class="chat-loading-skeleton" aria-busy="true">
          <div class="chat-skeleton-head">
            <i class="fa fa-circle-o-notch fa-spin"></i>
            <span>{{ store.locales=='zh' ? '正在打开对话…' : 'Opening conversation…' }}</span>
          </div>
          <div class="chat-skeleton-line w-70"></div>
          <div class="chat-skeleton-line w-92"></div>
          <div class="chat-skeleton-line w-84"></div>
          <div class="chat-skeleton-line w-60"></div>
          <div class="chat-skeleton-line w-88"></div>
          <div class="chat-skeleton-line w-45"></div>
        </div>
        <!-- 只加载了尾部窗口：按页补更早历史 -->
        <div v-if="!chatHydrating && currentChat.__windowed" class="chat-window-more">
          <button class="chat-window-more-btn" :disabled="historyLoading" @click="loadEarlierHistory">
            <i class="fa" :class="historyLoading ? 'fa-spinner fa-spin' : 'fa-history'"></i>
            {{ historyLoading
              ? (store.locales == 'zh' ? '正在加载更早消息…' : 'Loading earlier messages…')
              : (store.locales == 'zh' ? '加载更早消息' : 'Load earlier messages') }}
          </button>
        </div>
        <!-- 打开会话时默认折叠早期消息（对齐 DSH）：只展示最近一段，顶部可展开 -->
        <div v-if="!chatHydrating && !isTeamChat && hiddenHistoryCount > 0" class="history-collapse-bar">
          <button class="history-collapse-btn" @click="expandHistory">
            <i class="fa fa-history"></i>
            {{ store.locales=='zh' ? `已折叠 ${hiddenHistoryCount} 条更早消息` : `${hiddenHistoryCount} earlier messages collapsed` }}
            <span>{{ store.locales=='zh' ? '展开' : 'Show' }}</span>
          </button>
        </div>
        <div v-else-if="!chatHydrating && !isTeamChat && canCollapseHistory" class="history-collapse-bar">
          <button class="history-collapse-btn" @click="collapseHistory">
            <i class="fa fa-chevron-up"></i>
            {{ store.locales=='zh' ? '收起早期消息' : 'Collapse earlier messages' }}
          </button>
        </div>
        <!-- 合并的消息显示（集群模式的成员汇报同为 chat.messages 消息，共用同一渲染） -->
        <div 
          v-if="!isTeamChat && !chatHydrating"
          v-for="(message, index) in currentChat.messages.slice(historyStartIndex)" 
          :key="message.timestamp || index" 
          class="message-item"
          :class="{
            'user-message': message.role === 'user',
            'assistant-message': message.role === 'assistant',
            'system-message': message.role === 'system'
          }"
        >
          <div class="message-header">
            <span class="message-role">
              <!-- 集群成员消息：直接显示成员名（不加 🤖 前缀，也不再用工作流的 [名称] 后缀） -->
              <template v-if="message.swarmAgent">{{ message.swarmAgent.idx >= 0 ? message.swarmAgent.name : (store.locales=='zh' ? '群主' : 'Host') }}</template>
              <template v-else>{{ getRoleDisplay(message.role) }}</template>
            <span v-if="message.executionName && !message.swarmAgent" class="message-node-name">[{{ message.executionName }}]</span>
              <!-- 运行中引导：本条用户消息是作为「引导」投递给正在执行的智能体的 -->
              <span
                v-if="message.steer"
                class="message-steer-tag"
                :title="store.locales=='zh' ? '运行中引导：不打断本轮执行，智能体在下一个 step 带上该要求' : 'Live guidance: sent while the agent was running, applied at its next step'"
              >
                <i class="fa fa-bullhorn"></i>
                {{ store.locales=='zh' ? '引导' : 'Guidance' }}
              </span>
              <span v-if="message.isExecuting" class="execution-dot" title="执行中...">
                <i class="fa fa-circle-o-notch fa-spin"></i>
              </span>
            </span>
            
            <!-- 右侧信息：时间 + Token统计 -->
            <span class="message-right-info">
              <!-- 知识召回：每条助手消息关联自己那一轮的召回，点击在右侧栏查看 -->
              <span
                v-if="message.role === 'assistant' && message.kbInfo?.relevantBlocks?.length && !message.isExecuting"
                class="kb-recall-badge"
                :class="{ active: activeRecallKey === recallKeyOf(message, historyStartIndex + index) }"
                :title="store.locales=='zh' ? '在右侧栏查看本轮召回的知识片段' : 'View this turn’s recalled chunks in the side panel'"
                @click.stop="openRecallForMessage(message, historyStartIndex + index)"
              >
                <i class="fa fa-book"></i>
                <span>{{ message.kbInfo.relevantBlocks.length }}</span>
              </span>
              <!-- Token 统计 - 仅对 assistant 消息显示 -->
              <span
                v-if="message.role === 'assistant' && ((message.tokenStats && (message.tokenStats.prefillSpeed || message.tokenStats.decodeSpeed || message.tokenStats.speed)) || (message.isExecuting && prefillLive))"
                class="token-stats token-speed-compact"
                :title="message.isExecuting && prefillLive ? chatSpeedTitle : getTokenTooltip(message)"
              >
                <i class="fa fa-tachometer"></i>
              </span>
              
              <!-- 执行耗时 - 对 execution 消息显示 -->
              <span v-if="message.executionTime && message.executionTime > 0" class="execution-time" :title="store.locales=='zh' ? '执行耗时' : 'Execution Time'">
                <i class="fa fa-clock-o"></i>
                {{ (message.executionTime / 1000).toFixed(2) }}s
              </span>
              
              <!-- 时间 -->
              <span class="message-time">
                {{ formatTime(message.timestamp) }}
              </span>
            </span>
            
            <div class="action-button" @click.stop="deleteMessage(historyStartIndex + index)" title="删除">
              <i class="fa fa-times"></i>
            </div>
          </div>
          
          <!-- 图片预览区域 -->
          <div v-if="message.images && message.images.length > 0" class="image-preview-container">
            <div 
              v-for="(imageData, imgIndex) in message.images" 
              :key="imgIndex" 
              class="image-preview-item"
            >
              <img 
                :src="getImageSrc(imageData)" 
                alt="用户上传的图片"
                class="message-image"
                @click="openImagePreview(imageData)"
              />
              <div class="image-actions">
                <div class="image-action-button" @click.stop="removeImageFromMessage(historyStartIndex + index, imgIndex)" title="删除图片">
                  <i class="fa fa-times"></i>
                </div>
              </div>
            </div>
          </div>
          
          <!-- 知识库来源（仅助理消息显示） -->
          <div v-if="message.role === 'assistant' && message.webSearch && message.executionType !== 'skill'" class="web-search-info">
            <div v-if="message.webSearch.status === 'searching'" class="web-search-status">
              <i class="fa fa-globe fa-spin"></i>
              <span>{{ store.locales=='zh' ? '正在联网搜索...' : 'Searching the web...' }}</span>
              <span v-if="message.webSearch.query" class="web-search-query">“{{ message.webSearch.query }}”</span>
            </div>
            <div v-if="message.webSearch.results && message.webSearch.results.length > 0" class="web-search-sources">
              <div class="web-search-header">
                <i class="fa fa-globe"></i>
                <span>{{ store.locales=='zh' ? '联网搜索到' : 'Web search found' }} {{ message.webSearch.results.length }} {{ store.locales=='zh' ? '条结果' : 'results' }}</span>
              </div>
              <div v-for="(r, ri) in message.webSearch.results" :key="ri" class="web-search-item">
                <a v-if="r.url" :href="r.url" target="_blank" rel="noopener noreferrer" class="web-search-link" :title="r.url">{{ getWebSearchTitle(r, ri) }}</a>
                <span v-else class="web-search-link" :title="r.title || ('#' + (ri+1))">{{ r.title || ('#' + (ri+1)) }}</span>
                <div v-if="r.url" class="web-search-open" @click="openWebResult(r)" :title="store.locales=='zh' ? '打开网页' : 'Open webpage'">
                  <i class="fa fa-external-link"></i>
                </div>
              </div>
            </div>
          </div>
          <!-- 智能体/工作流模式：工具调用列表（tool-box 风格：标题 + 参数 + 结果，按时间线排列在内容之前） -->
          <div v-if="message.executionUnits && message.executionUnits.length" class="execution-unit-list">
            <!-- 整轮折叠开关：跑完的轮次可以「收起过程 / 查看过程」来回切（与档位的收起时机配合） -->
            <button
              v-if="showLiveStepHeader(message)"
              class="execution-fold-row execution-live-fold"
              :class="{ expanded: !isLiveStepCollapsed(message) }"
              @click="toggleLiveStepExpanded(message)"
            >
              <i class="fa" :class="isLiveStepCollapsed(message) ? 'fa-chevron-right' : 'fa-chevron-down'"></i>
              <span>{{ isLiveStepCollapsed(message)
                ? (store.locales == 'zh'
                  ? `运行中 · 已折叠 ${(message.executionUnits?.length || 1) - 1} 个已执行步骤 · 查看过程`
                  : `Running · ${(message.executionUnits?.length || 1) - 1} completed steps hidden · Show process`)
                : (store.locales == 'zh' ? '运行中 · 收起过程' : 'Running · Hide process') }}</span>
            </button>
            <button
              v-if="canFoldTurn(message)"
              class="execution-fold-row"
              :class="{ expanded: !isTurnFolded(message) }"
              @click="toggleTurnFolded(message)"
            >
              <i class="fa" :class="isTurnFolded(message) ? 'fa-chevron-right' : 'fa-chevron-down'"></i>
              <span>{{ isTurnFolded(message) ? turnFoldLabel(message) : (store.locales=='zh' ? '收起过程' : 'Hide details') }}</span>
            </button>
            <template v-if="!isTurnFolded(message)">
            <button
              v-if="hiddenUnitCount(message) > 0 && !isLiveStepCollapsed(message)"
              class="execution-earlier"
              :title="store.locales == 'zh' ? '加载更早的执行步骤（也会在上滑到顶部时自动加载）' : 'Load earlier steps (also loads when scrolling to the top)'"
              @click="loadEarlierUnits(message)"
            >
              <i class="fa fa-history"></i>
              {{ store.locales == 'zh'
                ? `显示更早的 ${hiddenUnitCount(message)} 个步骤`
                : `Show ${hiddenUnitCount(message)} earlier steps` }}
            </button>
            <template
              v-for="(unit, ui) in displayUnits(message)"
              :key="unit.id || unit.__groupKey || ui"
            >
            <!-- content 单元（每个 step 的中间说明/正文）：与 DSH 一样作为 assistant reply 展示，
                 不强行归入思考；是否在收起过程后只保留最终回答由展示策略决定。 -->
            <div
              v-if="unit.stepType === 'content'"
              class="message-content"
              v-html="renderMarkdown(unitResultText(unit))"
            ></div>
            <!-- 运行中引导单元：和工具同一套行样式（图标 + 标题 · 摘要 + 展开），只是图标与标题不同 -->
            <div
              v-else-if="!isToolUnitClosed(message.timestamp, unit.id || ui)"
              class="tool-box"
              :class="{ 'tool-box-collapsed': !isToolUnitExpanded(message.timestamp, unit.id || ui) }"
            >
              <div
                class="tool-box-header"
                :class="{ running: unit.status === 'running' }"
                @click="toggleToolUnitExpanded(message.timestamp, unit.id || ui)"
              >
                <i class="fa" :class="unitToolIcon(unit)"></i>
                <span class="tool-box-name" :title="unitLabel(unit)">{{ unitLabel(unit) }}</span>
                <!-- 折叠态单行：标题 · 摘要 · 后缀（大小/差异）· 状态胶囊，一行读完；
                     引导即使选了「简洁」也显示摘要——那是用户自己说的话，不能只剩一个标题 -->
                <template v-if="!isToolUnitExpanded(message.timestamp, unit.id || ui) && (stepPolicy.showSummaryLine || unit.stepType === 'guidance') && getToolCollapsedText(unit)">
                  <span class="tool-box-sep">·</span>
                  <span class="tool-box-summary" :title="getToolCollapsedText(unit)">{{ getToolCollapsedText(unit) }}</span>
                </template>
                <span v-if="unitSuffix(unit)" class="tool-box-suffix">{{ unitSuffix(unit) }}</span>
                <span v-if="unitDuration(unit)" class="tool-box-duration">{{ unitDuration(unit) }}</span>
                <!-- 写入 / 改写的文件的「打开」按钮：默认打开方式与知识管理一致（multi_replace 多文件时每个文件一个按钮）；
                     放在状态图标**左侧**，让所有步骤的状态图标都贴在最右，纵向看更整齐 -->
                <span
                  v-for="(p, pi) in openableToolPaths(unit)"
                  :key="'open' + pi"
                  class="tool-box-open"
                  :title="store.locales=='zh' ? `打开：${p}` : `Open: ${p}`"
                  @click.stop="openToolWrittenFile(p)"
                >
                  <i class="fa fa-external-link"></i>
                </span>
                <!-- 网页抓取：URL 可点（外部浏览器打开） -->
                <span
                  v-if="unitOpenUrl(unit)"
                  class="tool-box-open"
                  :title="store.locales=='zh' ? `打开链接：${unitOpenUrl(unit)}` : `Open link: ${unitOpenUrl(unit)}`"
                  @click.stop="openWebResult({ url: unitOpenUrl(unit) })"
                >
                  <i class="fa fa-external-link"></i>
                </span>
                <!-- 计划 / 清单步骤的关闭按钮：放在状态图标**左侧**，保证所有步骤的状态图标都贴在最右 -->
                <span
                  v-if="unit.description === 'update_plan' || unit.description === 'update_todo'"
                  class="tool-box-close"
                  :title="store.locales=='zh' ? '关闭' : 'Close'"
                  @click.stop="closeToolUnit(message.timestamp, unit.id || ui)"
                >
                  <i class="fa fa-times"></i>
                </span>
                <!-- 异常（非零退出 / 超时 / 信号）：中性胶囊 + 红点，代替状态图标（对齐 DSH） -->
                <span v-if="unitExitPill(unit)" class="tool-box-pill" :title="unitExitPillTitle(unit)">
                  <i class="fa fa-circle"></i>{{ unitExitPill(unit) }}
                </span>
                <span v-else-if="unit.stepType !== 'guidance'" class="tool-box-status" :class="unit.status">
                  <i v-if="unit.status === 'running'" class="fa fa-circle-o-notch fa-spin"></i>
                  <i v-else-if="unit.status === 'success'" class="fa fa-check-circle"></i>
                  <i v-else-if="unit.status === 'error'" class="fa fa-times-circle"></i>
                  <i v-else class="fa fa-clock-o"></i>
                </span>
                <!-- 展开/折叠：整行标题都可点（原先右侧还有一个箭头按钮，重复了，已移除） -->
              </div>
              <!-- 展开态：完整输入（参数/代码）与输出（结果/思考/计划）详情 -->
              <template v-if="isToolUnitExpanded(message.timestamp, unit.id || ui)">
                <div v-if="shouldShowUnitArgs(unit)" class="tool-code-box scoll">
                  <span v-if="unit.description === 'run_code' && getRunCodeProgram(unit)" v-html="highlightCodeHtml(getRunCodeProgram(unit), 'typescript')"></span>
                  <template v-else-if="unit.description === 'write_file'">
                    <div v-if="getWriteFilePath(unit)" :title="getWriteFilePath(unit)">{{ getWriteFilePath(unit) }}</div>
                  </template>
                  <template v-else>{{ unitArgsText(unit) }}</template>
                </div>
                <!-- 思考块：与普通步骤结果共用 tool-result-box，显示为「思考」步骤 -->
                <div v-else-if="unit.stepType === 'reasoning'" class="tool-result-box tool-result-prose scoll" v-html="renderMarkdown(unitResultText(unit))"></div>
                <!-- 计划/清单类工具：参数区省略；更新计划用 Markdown 渲染 -->
                <div v-else-if="unit.description === 'update_plan'" class="tool-plan-line scoll" v-html="renderMarkdown(unitArgsText(unit))"></div>
                <div v-else-if="unit.description === 'update_todo'" class="tool-plan-line scoll">{{ unitArgsText(unit) }}</div>
                <div v-if="shouldShowUnitResult(unit) && unit.error" class="tool-result-box tool-result-error scoll">{{ unit.error }}</div>
                <!-- 编辑类工具：行级差异预览（只展示变更块 ± 上下文，红绿着色；对齐 pi 的 edit diff） -->
                <template v-else-if="editDiffFilesOf(unit).length">
                  <div class="tool-diff-box scoll">
                    <template v-for="(f, fi) in editDiffFilesOf(unit)" :key="fi">
                      <div v-if="editDiffAllFiles(unit).length > 1" class="tool-diff-head" :title="f.path">{{ f.path }}</div>
                      <div class="tool-diff-lines">
                        <div
                          v-for="(l, li) in f.lines"
                          :key="li"
                          class="tool-diff-line"
                          :class="'td-' + l.t"
                        >
                          <span class="tool-diff-no">{{ l.o ?? '' }}</span>
                          <span class="tool-diff-no">{{ l.n ?? '' }}</span>
                          <span class="tool-diff-sign">{{ editDiffSign(l.t) }}</span>
                          <span class="tool-diff-text">{{ editDiffLineText(l) }}</span>
                        </div>
                      </div>
                      <div v-if="f.omitted" class="tool-diff-note">
                        {{ store.locales == 'zh' ? `… 另有 ${f.omitted} 行未显示` : `… ${f.omitted} more lines hidden` }}
                      </div>
                    </template>
                  </div>
                </template>
                <template v-else-if="unit.description === 'write_file'">
                  <!-- 内容（代码时高亮渲染）与 Python 的 result-box 一致。
                       running / error 时先标一行说明：流式参数≠已落盘，避免把「模型生成的内容」误认为写入成功。 -->
                  <div v-if="writeFileContentNote(unit)" class="tool-write-note" :class="{ error: unit.status === 'error' }">
                    {{ writeFileContentNote(unit) }}
                  </div>
                  <div v-if="getWriteFileContent(unit)" class="tool-result-box scoll" v-html="highlightCodeHtml(getWriteFileContent(unit), getWriteFileLang(unit))"></div>
                </template>
                <!-- PTC（run_code）：返回值 + console 日志 + 程序内实际调用的工具（对齐原脚手架「程序」页） -->
                <template v-else-if="unit.description === 'run_code'">
                  <div v-if="ptcOutputOf(unit)" class="tool-ptc-result">
                    <div v-if="ptcLogs(unit).length" class="tool-result-box scoll tool-ptc-logs">
                      <div v-for="(l, li) in ptcLogs(unit)" :key="li" class="tool-ptc-log" :class="l.type">
                        <span class="tool-ptc-log-tag">{{ l.type }}</span><span class="tool-ptc-log-text">{{ l.text }}</span>
                      </div>
                    </div>
                    <div class="tool-result-box scoll tool-ptc-return">{{ ptcResultText(unit) }}</div>
                    <div v-if="ptcInternalTools(unit).length" class="tool-ptc-internal">
                      <div class="tool-ptc-internal-head">
                        <i class="fa fa-sitemap"></i>
                        {{ store.locales == 'zh' ? '程序内调用的工具' : 'Tools called inside the program' }} ({{ ptcInternalTools(unit).length }})
                      </div>
                      <div v-for="(tc, ti) in ptcInternalTools(unit)" :key="ti" class="tool-ptc-internal-item" :class="tc.ok ? 'ok' : 'err'">
                        <i class="fa" :class="tc.ok ? 'fa-check-circle-o' : 'fa-times-circle-o'"></i>
                        <span class="tool-ptc-internal-name">{{ tc.name }}</span>
                        <span class="tool-ptc-internal-input" :title="tc.inputText">{{ tc.inputText }}</span>
                        <span v-if="tc.error" class="tool-ptc-internal-err">{{ tc.error }}</span>
                      </div>
                    </div>
                  </div>
                  <div v-else-if="unit.error" class="tool-result-box tool-result-error scoll">{{ unit.error }}</div>
                  <div v-else class="tool-result-box tool-ptc-running">
                    {{ store.locales == 'zh' ? '程序执行中…' : 'Running program…' }}
                  </div>
                </template>
                <div
                  v-else-if="shouldShowUnitResult(unit) && unitResultBody(unit)"
                  class="tool-result-box scoll"
                  :class="{ 'tool-result-prose': unit.stepType === 'guidance' }"
                >{{ unitResultBody(unit) }}</div>
              </template>
            </div>
            </template>
            </template>
          </div>
          
          <!-- 深度思考：与普通步骤共用 tool-box 样式，标题为「思考」 -->
          <div
            v-if="message.role === 'assistant' && renderedReasoning(message) && !(message.executionUnits && message.executionUnits.length) && currentChat?.mcpOrigin !== true"
            class="tool-box"
            :class="{ 'tool-box-collapsed': isMsgThinkCollapsed(message) }"
          >
            <div class="tool-box-header" @click="toggleMsgThinkCollapsed(message)">
              <i class="fa fa-lightbulb-o"></i>
              <span class="tool-box-name">{{ store.locales == 'zh' ? '思考' : 'Think' }}</span>
            </div>
            <div v-show="!isMsgThinkCollapsed(message)" class="tool-result-box tool-result-prose scoll" v-html="renderMarkdown(renderedReasoning(message))"></div>
          </div>
          <!-- 消息内容：生成中（含 step 间停顿，用 isExecuting 判断而非 streaming）若时间线已有
               content 单元展示正文，则隐藏消息区避免重复；完成后（finalReplyDone 已移除最后一个
               content 单元）由消息区显示最终输出。renderedContent 剥离 <think> 思考段 -->
          <div
            v-if="renderedContent(message) && !(message.isExecuting && message.executionUnits && message.executionUnits.some((u: any) => u.stepType === 'content'))"
            class="message-content"
            v-html="renderMarkdown(renderedContent(message))"
          ></div>

          <!-- 交付物卡片（present 声明；本轮结束后出现在最终回复之后，与 DSH turn tail 一致） -->
          <div
            v-if="message.role === 'assistant' && !message.isExecuting && deliverableFilesOf(message).length"
            class="deliverable-card"
          >
            <div class="deliverable-head">
              <i class="fa fa-gift"></i>
              <span>{{ store.locales == 'zh' ? '交付文件' : 'Deliverables' }}</span>
              <span class="deliverable-count">{{ deliverableFilesOf(message).length }}</span>
            </div>
            <div class="deliverable-list">
              <div
                v-for="(file, fi) in deliverableFilesOf(message)"
                :key="file.path + ':' + fi"
                class="deliverable-item"
                :title="file.description ? `${file.path}\n${file.description}` : file.path"
                @click="openDeliverableFile(file)"
              >
                <span class="deliverable-icon"><i class="fa" :class="deliverableIcon(file.path)"></i></span>
                <span class="deliverable-info">
                  <span class="deliverable-name">{{ deliverableName(file.path) }}</span>
                  <span class="deliverable-desc">{{ file.description || deliverableTypeLabel(file.path) }}</span>
                </span>
                <span class="deliverable-actions">
                  <span
                    v-if="deliverableCanOpenInDock(file)"
                    class="deliverable-action"
                    :title="store.singleWindowMode
                      ? (store.locales == 'zh' ? '在右侧面板打开' : 'Open in side panel')
                      : (store.locales == 'zh' ? '在文件窗口打开（当前为多窗口模式）' : 'Open in file window (multi-window mode)')"
                    :class="{ 'deliverable-action-window': !store.singleWindowMode }"
                    @click.stop="openDeliverableInDock(file)"
                  >
                    <i class="fa" :class="store.singleWindowMode ? 'fa-columns' : 'fa-window-restore'"></i>
                  </span>
                  <span
                    class="deliverable-action"
                    :title="store.locales == 'zh' ? '打开所在位置' : 'Reveal in folder'"
                    @click.stop="revealDeliverableFile(file)"
                  >
                    <i class="fa fa-folder-open-o"></i>
                  </span>
                  <span
                    class="deliverable-action"
                    :title="store.locales == 'zh' ? '选择用什么软件打开' : 'Open with…'"
                    @click.stop="openDeliverableWithDialog(file)"
                  >
                    <i class="fa fa-external-link"></i>
                  </span>
                </span>
              </div>
            </div>
          </div>
          
          <!-- 思考中占位（仅当完全无内容且生成中时显示；联网搜索中不显示；与 message-content 解耦，避免流式正文被隐藏时误显三点动画） -->
          <div
            v-if="!message.content && message.role === 'assistant' && historyStartIndex + index === currentChat.messages.length - 1 && currentChat.isGenerating && !(message.webSearch && message.webSearch.status === 'searching')"
            class="thinking-placeholder"
          >
            <div class="thinking-dots">
              <span></span>
              <span></span>
              <span></span>
            </div>
          </div>
          
          <!-- 文件附件（仅用户消息显示） -->
          <div v-if="message.role === 'user' && message.fileAttachments && message.fileAttachments.length > 0" class="message-file-attachments">
            <div 
              v-for="(file, fi) in message.fileAttachments" 
              :key="fi" 
              class="file-attachment-chip"
              :title="`${file.name} · ${file.charCount}字`"
            >
              <i class="fa fa-file-text-o"></i>
              <span class="file-attachment-name">{{ file.name }}</span>
              <span class="file-attachment-chars">{{ file.charCount }}字</span>
            </div>
          </div>
          
        </div>
      </div>
      
      <!-- 右键菜单 -->
      <teleport to="body">
        <div v-if="contextMenuVisible" class="context-menu-overlay" @click="hideContextMenu" @contextmenu.prevent="hideContextMenu"></div>
        <!-- 主页右键菜单与知识管理文件树（panel.vue）共用同一套样式：外层 .knowfile-menu 只作样式作用域、
             本身不参与布局；菜单用 style.css 的紧凑变体（12px 字号 / 24px 行高 / menuColor 底 / 4px 圆角 hover），
             .ctx-narrow 让它和文件树面板一样以 132px 起宽（长条目仍按内容撑开）。 -->
        <div v-if="contextMenuVisible" class="knowfile-menu">
          <div class="context-menu ctx-narrow" :style="{ left: contextMenuPos.x + 'px', top: contextMenuPos.y + 'px' }" @mouseleave="hideContextMenu">
            <!-- 消息区右键菜单 -->
            <template v-if="!isInputContextMenu">
              <div v-if="contextMenuTargetIndex !== null" class="menu-item" @click="copyFromMenu">
                <i class="fa fa-copy"></i> {{ store.locales=='zh' ? '复制文本' : 'Copy Text' }}
              </div>
              <div v-if="contextMenuTargetIndex !== null" class="menu-item" @click="ttsFromMenu">
                <i class="fa fa-volume-up"></i> {{ store.locales=='zh' ? '朗读文本' : 'Read Aloud' }}
              </div>
              <div v-if="contextMenuTargetIndex !== null" class="menu-item" @click="branchFromContextMenu">
                <i class="fa fa-code-fork"></i> {{ store.locales=='zh' ? '从此处分支' : 'Branch from here' }}
              </div>
              <div class="menu-item" @click="stopTTSFromMenu" v-if="isTTSSpeaking">
                <i class="fa fa-stop"></i> {{ store.locales=='zh' ? '停止朗读' : 'Stop Reading' }}
              </div>
              <!-- 工作步骤展示：档位 + 收起时机（与「设置 → 通用 → 基础」同源） -->
              <div class="menu-item has-submenu">
                <i class="fa fa-list-ul"></i>
                <span style="flex:1">{{ store.locales=='zh' ? '工作步骤展示' : 'Work Step Display' }}</span>
                <i class="fa fa-chevron-right" style="font-size:10px;width:auto"></i>
                <ul class="submenu">
                  <li v-for="opt in STEP_MODE_OPTIONS" :key="opt.id" @click.stop="setStepDetailMode(opt.id)">
                    <i class="fa" :class="store.UI.stepDetailMode === opt.id ? 'fa-check' : opt.icon"></i>
                    {{ opt.label }}
                  </li>
                </ul>
              </div>
              <div class="menu-item has-submenu">
                <i class="fa fa-crosshairs"></i>
                <span style="flex:1">{{ store.locales=='zh' ? '运行中显示' : 'While Running' }}</span>
                <i class="fa fa-chevron-right" style="font-size:10px;width:auto"></i>
                <ul class="submenu">
                  <li v-for="opt in LIVE_STEP_OPTIONS" :key="opt.id" @click.stop="setLiveStepMode(opt.id)">
                    <i class="fa" :class="store.UI.liveStepMode === opt.id ? 'fa-check' : opt.icon"></i>
                    {{ opt.label }}
                  </li>
                </ul>
              </div>
              <div class="menu-item has-submenu">
                <i class="fa fa-clock-o"></i>
                <span style="flex:1">{{ store.locales=='zh' ? '步骤收起时机' : 'Collapse Timing' }}</span>
                <i class="fa fa-chevron-right" style="font-size:10px;width:auto"></i>
                <ul class="submenu">
                  <li @click.stop="setStepCollapseTiming('completion')">
                    <i class="fa" :class="store.UI.stepCollapseTiming === 'completion' ? 'fa-check' : 'fa-clock-o'"></i>
                    {{ store.locales=='zh' ? '回答结束后' : 'On completion' }}
                  </li>
                  <li @click.stop="setStepCollapseTiming('next-input')">
                    <i class="fa" :class="store.UI.stepCollapseTiming === 'next-input' ? 'fa-check' : 'fa-clock-o'"></i>
                    {{ store.locales=='zh' ? '下次有新消息时' : 'On next message' }}
                  </li>
                </ul>
              </div>
              <div class="menu-item" @click="compactContextFromMenu">
                <i class="fa" :class="compactingContext ? 'fa-spinner fa-spin' : 'fa-compress'"></i>
                {{ compactingContext
                  ? (store.locales=='zh' ? '正在压缩上下文…' : 'Compacting context…')
                  : (store.locales=='zh' ? '压缩上下文' : 'Compact context') }}
              </div>
              <div class="menu-item" @click="clearCurrentChatFromMenu">
                <i class="fa fa-trash"></i> {{ store.locales=='zh' ? '清空聊天' : 'Clear Chat' }}
              </div>
              <div class="menu-item has-submenu">
                <i class="fa fa-download"></i>
                <span style="flex:1">{{ contextMenuTargetIndex !== null ? (store.locales=='zh' ? '导出此消息' : 'Export This Message') : (store.locales=='zh' ? '导出全部' : 'Export All') }}</span>
                <i class="fa fa-chevron-right" style="font-size:10px;width:auto"></i>
                <ul class="submenu">
                  <li v-if="store.root" @click.stop="exportChatToKbFromMenu"><i class="fa fa-book"></i> {{ store.locales=='zh' ? '知识库' : 'Knowledge Base' }}</li>
                  <li @click.stop="exportChatFromMenu"><i class="fa fa-file-text-o"></i> Markdown</li>
                  <li @click.stop="exportChatToWord"><i class="fa fa-file-word-o"></i> Word</li>
                </ul>
              </div>
            </template>
            <!-- 输入栏右键菜单：仅粘贴 -->
            <template v-if="isInputContextMenu">
              <div class="menu-item" @click="pasteToInput">
                <i class="fa fa-paste"></i> {{ store.locales=='zh' ? '粘贴' : 'Paste' }}
              </div>
              <div class="menu-item" @click="stopTTSFromMenu" v-if="isTTSSpeaking">
                <i class="fa fa-stop"></i> {{ store.locales=='zh' ? '停止朗读' : 'Stop Reading' }}
              </div>
            </template>
          </div>
        </div>
        <!-- 聊天列表（消息导航栏）右键菜单：排列方式 + 排序。外观同上面的消息菜单
             （同一套 .knowfile-menu 紧凑菜单 + .ctx-narrow 宽度），只额外带分组小标题。 -->
        <div v-if="chatNavMenuVisible" class="context-menu-overlay" @click="hideChatNavMenu" @contextmenu.prevent="hideChatNavMenu"></div>
        <div v-if="chatNavMenuVisible" class="knowfile-menu">
          <div
            ref="chatNavMenuRef"
            class="context-menu ctx-narrow chat-nav-menu"
            :style="{ left: chatNavMenuPos.x + 'px', top: chatNavMenuPos.y + 'px' }"
            @mouseleave="onChatNavMenuMouseLeave"
          >
            <!-- 右键工作区分组时：直接复用这个菜单，顶部多一项「在文件夹中显示」 -->
            <div v-if="wsMenuWorkspace && wsMenuWorkspace !== NO_WORKSPACE_GROUP && wsMenuWorkspace !== MCP_GROUP_KEY" class="menu-item chat-nav-ws-item" @click="revealWorkspaceInFolder">
              <i class="fa fa-folder-open-o"></i>
              <span class="menu-label">{{ store.locales == 'zh' ? '在文件夹中显示' : 'Show in folder' }}</span>
            </div>
            <!-- 一级项 → 二级子菜单：排列方式 / 排序 / 显示 / 该聊天的操作。
                 一级项右侧显示当前值，悬停或点击展开子菜单，避免所有选项挤在一屏。 -->
            <div class="chat-nav-item" @mouseleave="chatNavSubmenu = null">
              <div
                class="menu-item has-submenu"
                @mouseenter="chatNavSubmenu = 'order'"
                @click="chatNavSubmenu = 'order'"
              >
                <i class="fa fa-list-ul"></i>
                <span class="menu-label">{{ store.locales == 'zh' ? '排列方式' : 'Order' }}</span>
                <span class="chat-nav-current">{{ chatOrderModeLabel }}</span>
                <i class="fa fa-angle-right chat-nav-arrow"></i>
              </div>
              <div v-if="chatNavSubmenu === 'order'" class="context-menu ctx-narrow chat-nav-submenu" :class="{ 'submenu-flip': chatNavSubmenuFlip }" @click.stop>
                <div class="menu-item" :class="{ current: chatOrderMode === 'sequence' }" @click="setChatOrderMode('sequence')">
                  <i class="fa fa-list-ul"></i>
                  <span class="menu-label">{{ store.locales == 'zh' ? '按顺序（可拖动）' : 'By sequence (draggable)' }}</span>
                  <i v-if="chatOrderMode === 'sequence'" class="fa fa-check chat-nav-check"></i>
                </div>
                <div class="menu-item" :class="{ current: chatOrderMode === 'workspace' }" @click="setChatOrderMode('workspace')">
                  <i class="fa fa-object-group"></i>
                  <span class="menu-label">{{ store.locales == 'zh' ? '按工作区分组' : 'Group by workspace' }}</span>
                  <i v-if="chatOrderMode === 'workspace'" class="fa fa-check chat-nav-check"></i>
                </div>
              </div>
            </div>

            <div class="chat-nav-item" @mouseleave="chatNavSubmenu = null">
              <div
                class="menu-item has-submenu"
                @mouseenter="chatNavSubmenu = 'sort'"
                @click="chatNavSubmenu = 'sort'"
              >
                <i class="fa fa-sort-amount-desc"></i>
                <span class="menu-label">{{ store.locales == 'zh' ? '排序' : 'Sort' }}</span>
                <span class="chat-nav-current">{{ chatSortModeLabel }}</span>
                <i class="fa fa-angle-right chat-nav-arrow"></i>
              </div>
              <div v-if="chatNavSubmenu === 'sort'" class="context-menu ctx-narrow chat-nav-submenu" :class="{ 'submenu-flip': chatNavSubmenuFlip }" @click.stop>
                <div class="menu-item" :class="{ current: chatSortMode === 'last' }" @click="setChatSortMode('last')">
                  <i class="fa fa-clock-o"></i>
                  <span class="menu-label">{{ store.locales == 'zh' ? '最近更新' : 'Recently updated' }}</span>
                  <i v-if="chatSortMode === 'last'" class="fa fa-check chat-nav-check"></i>
                </div>
                <div class="menu-item" :class="{ current: chatSortMode === 'manual' }" @click="setChatSortMode('manual')">
                  <i class="fa fa-hand-pointer-o"></i>
                  <span class="menu-label">{{ store.locales == 'zh' ? '手动排序' : 'Manual' }}</span>
                  <i v-if="chatSortMode === 'manual'" class="fa fa-check chat-nav-check"></i>
                </div>
              </div>
            </div>

            <div class="chat-nav-item" @mouseleave="chatNavSubmenu = null">
              <div
                class="menu-item has-submenu"
                @mouseenter="chatNavSubmenu = 'view'"
                @click="chatNavSubmenu = 'view'"
              >
                <i class="fa fa-eye"></i>
                <span class="menu-label">{{ store.locales == 'zh' ? '显示' : 'View' }}</span>
                <span class="chat-nav-current">{{ chatNavViewLabel }}</span>
                <i class="fa fa-angle-right chat-nav-arrow"></i>
              </div>
              <!-- 归档筛选（对齐 DSH）：只影响列表显示，不改顺序、不删除 -->
              <div v-if="chatNavSubmenu === 'view'" class="context-menu ctx-narrow chat-nav-submenu" :class="{ 'submenu-flip': chatNavSubmenuFlip }" @click.stop>
                <div class="menu-item" :class="{ current: store.UI.showArchivedChats }" @click="toggleShowArchivedChats(); hideChatNavMenu()">
                  <i class="fa fa-archive"></i>
                  <span class="menu-label">{{ store.locales == 'zh' ? '显示已归档的聊天' : 'Show archived chats' }}</span>
                  <i v-if="store.UI.showArchivedChats" class="fa fa-check chat-nav-check"></i>
                </div>
              </div>
            </div>

            <!-- 右键分组头：整组归档 / 删除 -->
            <template v-if="chatNavMenuChatIndex === null && wsMenuWorkspace && chatNavMenuGroupChats.length">
              <div class="menu-divider"></div>
              <div class="menu-item" @click="archiveGroupFromSidebarMenu">
                <i class="fa fa-archive"></i>
                <span class="menu-label">{{ store.locales === 'zh'
                  ? `归档整组（${chatNavMenuGroupChats.length}）`
                  : `Archive group (${chatNavMenuGroupChats.length})` }}</span>
              </div>
              <div class="menu-item menu-danger" @click="deleteGroupFromSidebarMenu">
                <i class="fa fa-trash"></i>
                <span class="menu-label">{{ store.locales === 'zh'
                  ? `删除整组（${chatNavMenuGroupChats.length}）`
                  : `Delete group (${chatNavMenuGroupChats.length})` }}</span>
              </div>
            </template>
            <!-- 在具体聊天行上右键时：归档 / 删除直接放在一级（高频操作，不折叠） -->
            <template v-if="chatNavMenuChatIndex !== null">
              <div class="menu-divider"></div>
              <div class="menu-item" @click="archiveChatFromSidebarMenu">
                <i class="fa" :class="chatNavMenuChat?.archived ? 'fa-undo' : 'fa-archive'"></i>
                <span class="menu-label">{{ chatNavMenuChat?.archived
                  ? (store.locales == 'zh' ? '取消归档' : 'Unarchive')
                  : (store.locales == 'zh' ? '归档聊天' : 'Archive chat') }}</span>
              </div>
              <div class="menu-item menu-danger" @click="deleteChatFromSidebarMenu">
                <i class="fa fa-trash"></i>
                <span class="menu-label">{{ store.locales == 'zh' ? '删除聊天' : 'Delete Chat' }}</span>
              </div>
            </template>
          </div>
        </div>
        <!-- 分支树右键菜单（样式同上，与知识管理文件树菜单一致） -->
        <div v-if="branchContextMenuVisible" class="context-menu-overlay" @click="hideBranchContextMenu" @contextmenu.prevent="hideBranchContextMenu"></div>
        <div v-if="branchContextMenuVisible" class="knowfile-menu">
          <div ref="branchContextMenuRef" class="context-menu ctx-narrow" :style="{ left: branchContextMenuPos.x + 'px', top: branchContextMenuPos.y + 'px' }" @mouseleave="hideBranchContextMenu">
            <template v-if="branchContextMenuNode">
              <div class="menu-item" @click="deleteBranchFromContextMenu">
                <i class="fa fa-trash"></i> {{ branchContextMenuNode.depth === 0
                  ? (store.locales=='zh' ? '删除对话' : 'Delete Chat')
                  : (store.locales=='zh' ? '删除分支' : 'Delete Branch')
                }}
              </div>
              <div class="menu-divider"></div>
            </template>
            <div class="menu-item" @click="resetBranchView">
              <i class="fa fa-undo"></i> {{ store.locales=='zh' ? '重置视图' : 'Reset View' }}
            </div>
            <div class="menu-item" @click="toggleBranchTitles">
              <i class="fa" :class="showBranchTitles ? 'fa-check-square-o' : 'fa-square-o'"></i>
              {{ showBranchTitles
                ? (store.locales=='zh' ? '隐藏标题' : 'Hide Titles')
                : (store.locales=='zh' ? '显示标题' : 'Show Titles')
              }}
            </div>
          </div>
        </div>
      </teleport>
      
      <!-- 输入区域 -->
      <div class="input-area">
        <!-- 空聊天引导提示（仅没有任何历史消息时显示，随输入卡片一起垂直居中） -->
        <div v-if="isEmptyChat && !isTeamChat" class="empty-chat-hint">
          <div class="empty-chat-hint-title">{{ store.locales=='zh' ? '有什么可以帮你的？' : 'How can I help you today?' }}</div>
          <div class="empty-chat-hint-sub">{{ emptyChatHintSub }}</div>
        </div>
        
        <!-- 图片预览区域 -->
        <div v-if="currentUploads.length > 0" class="preview-area">
          <div class="preview-header">
            <span>{{store.locales === 'en' ? 'Uploaded items' : '已上传'}} ({{ currentUploads.length }})</span>
            <div class="clear-uploads-button" @click="clearAllUploads" title="清除所有">
              <i class="fa fa-trash"></i>
            </div>
          </div>
          <div class="preview-list scoll">
            <div 
              v-for="(item, index) in currentUploads" 
              :key="index" 
              class="preview-item-small"
            >
              <!-- 图片类型 -->
              <template v-if="item.kind === 'image'">
                <img 
                  :src="getImageSrc(item.data)" 
                  alt="预览图片"
                  class="preview-image"
                />
              </template>
              <!-- 文件类型 -->
              <template v-else>
                <div class="preview-file-icon">
                  <i class="fa fa-file-text-o"></i>
                </div>
              </template>
              <div class="preview-actions">
                <div class="preview-action-button" @click="removeUpload(index)" title="删除">
                  <i class="fa fa-times"></i>
                </div>
              </div>
              <div 
                class="preview-filename" 
                :title="item.kind === 'file' && item.charCount !== undefined ? `${item.name} · ${item.charCount}字` : item.name"
              >
                {{ item.name }}
              </div>
            </div>
          </div>
        </div>
        
        <!-- 待执行队列面板（运行中按 Enter 入队 / Ctrl+Enter 插队的消息）
             投递前都是渲染层的事实源：可编辑、拖动排序、置顶插队、单条删除、批量清除 -->
        <div v-if="pendingQueue().length" class="pending-queue-panel">
          <div class="pending-queue-list scoll">
            <div
              v-for="pq in pendingQueue()"
              :key="pq.id"
              class="pending-queue-item"
              :class="{ 'pq-pinned': pq.pinned, 'pq-dragging': draggingPendingId === pq.id }"
              :draggable="true"
              @dragstart="onPendingDragStart(pq.id, $event)"
              @dragover="onPendingDragOver"
              @drop.stop="onPendingDrop(pq.id)"
              @dragend="draggingPendingId = ''"
              :title="pq.text"
            >
              <template v-if="editingPendingId === pq.id">
                <textarea
                  class="pending-queue-edit-input"
                  v-model="editingPendingText"
                  rows="1"
                  @keydown.enter.exact.prevent="commitPendingEdit(pq.id)"
                  @keydown.esc.prevent="cancelPendingEdit"
                  @click.stop
                ></textarea>
                <span class="pending-queue-actions">
                  <span class="pq-action pq-action-save" :title="store.locales=='zh' ? '保存（Enter）' : 'Save (Enter)'" @click.stop="commitPendingEdit(pq.id)">
                    <i class="fa fa-check"></i>
                  </span>
                  <span class="pq-action" :title="store.locales=='zh' ? '取消（Esc）' : 'Cancel (Esc)'" @click.stop="cancelPendingEdit">
                    <i class="fa fa-times"></i>
                  </span>
                </span>
              </template>
              <template v-else>
              <span class="pending-queue-text">{{ pq.display || pq.text }}</span>
              <span class="pending-queue-actions">
                <span
                  v-if="isCurrentChatRunning"
                  class="pq-action pq-action-steer"
                  :class="{ active: steeringPendingId === pq.id }"
                  :title="store.locales=='zh' ? '插话发送：把这条消息投给正在执行的智能体（下一个 step 生效，不打断本轮）' : 'Steer: deliver this message into the running agent (next step, without interrupting)'"
                  @click.stop="steerPendingItem(pq.id)"
                >
                  <i class="fa" :class="steeringPendingId === pq.id ? 'fa-spinner fa-spin' : 'fa-paper-plane'"></i>
                </span>
                <span
                  class="pq-action"
                  :title="store.locales=='zh' ? '编辑这条排队消息' : 'Edit this queued message'"
                  @click.stop="editPendingItem(pq.id)"
                >
                  <i class="fa fa-pencil"></i>
                </span>
                <span
                  class="pq-action pq-action-remove"
                  :title="store.locales=='zh' ? '删除这条排队消息' : 'Remove this queued message'"
                  @click.stop="removePendingItem(pq.id)"
                >
                  <i class="fa fa-times"></i>
                </span>
              </span>
              </template>
            </div>
          </div>
        </div>

        <!-- 输入区域拖动条 -->
        <div
          class="input-resize-handle"
          @mousedown="onResizeStart"
          :title="store.locales=='zh' ? '拖动调整输入框高度' : 'Drag to resize input'"
        ></div>
        <!-- 没有可用模型时的引导：比只报「AI服务未连接」更好懂，配好后自动消失 -->
        <div v-if="needsModelSetup" class="model-setup-hint">
          <i class="fa fa-plug"></i>
          <span>{{ store.locales == 'zh' ? '还没有可用的模型来源，先配置一个再对话。' : 'No model source is configured yet — set one up before chatting.' }}</span>
          <button class="button model-setup-btn" @click="store.openSettings('llm')">
            {{ store.locales == 'zh' ? '去配置模型' : 'Set up a model' }}
          </button>
        </div>
        <!-- 输入模式。data-voice-composer：卡片内任何焦点都算「想往这张卡片的输入框里说话」
             （全局语音输入的落点解析会读它，见 services/asr/voiceTarget.ts）；点空白处由
             onComposerCardMouseDown 把光标交回输入框，否则焦点会掉到 body、语音输入找不到落点 -->
        <div class="input-container" data-voice-composer="true" @mousedown="onComposerCardMouseDown">
          <textarea
            v-model="inputText"
            :placeholder="getInputPlaceholder()"
            @keydown="onComposerKeydown"
            @contextmenu.prevent="onInputContextMenu"
            ref="textInput"
            class="message-input scoll"
            style="width:100%"
            rows="1"
          ></textarea>
          <div ref="composerControlsRef" class="input-controls" :class="{ 'controls-icon-only': composerControlsIconOnly }">
            <!-- 工作区选择（每个聊天各自一份；工作区决定智能体工作目录并注入上下文）：
                 面板里不再放说明文字，说明挂在 chip 的 title 上 -->
            <div v-if="showsWorkspaceChip" class="workspace-select-wrap">
              <span
                class="workspace-chip composer-chip"
                :class="{ empty: !chatWorkspacePath }"
                :title="workspaceChipTitle"
                @click.stop="toggleWorkspacePicker"
              >
                <i class="fa fa-folder-open-o"></i>
                <span class="workspace-chip-name composer-chip-label">{{ workspaceLabel }}</span>
                <i class="fa fa-caret-down workspace-chip-caret composer-chip-caret"></i>
              </span>
              <div v-if="showWorkspacePicker" class="workspace-picker composer-panel scoll" @click.stop>
                <!-- 跟随全局默认：清掉本聊天自己的选择 -->
                <div
                  class="workspace-picker-item composer-panel-item"
                  :class="{ active: followingDefaultWorkspace }"
                  @click="followDefaultWorkspace"
                >
                  <i class="fa" :class="followingDefaultWorkspace ? 'fa-check-square-o' : 'fa-square-o'"></i>
                  <span class="workspace-picker-name">{{ store.locales == 'zh' ? '跟随全局默认' : 'Follow global default' }}</span>
                  <span class="workspace-picker-path">{{ defaultWorkspacePath || (store.locales == 'zh' ? '（未设置）' : '(none)') }}</span>
                </div>
                <div
                  class="workspace-picker-item composer-panel-item"
                  :class="{ active: noWorkspaceSelected }"
                  :title="store.locales == 'zh' ? '不用任何工作区：智能体没有工作目录，也不回落到全局默认' : 'Use no workspace: the agent gets no working directory and does not fall back to the global default'"
                  @click="useNoWorkspace"
                >
                  <i class="fa" :class="noWorkspaceSelected ? 'fa-check-square-o' : 'fa-square-o'"></i>
                  <span class="workspace-picker-name">{{ store.locales == 'zh' ? '不使用工作区' : 'No workspace' }}</span>
                  <span class="workspace-picker-path">{{ store.locales == 'zh' ? '智能体无工作目录' : 'agent has no working directory' }}</span>
                </div>
                <div class="shared-kb-divider"></div>
                <div
                  v-for="w in workspaceList"
                  :key="w"
                  class="workspace-picker-item composer-panel-item"
                  :class="{ active: !followingDefaultWorkspace && w === chatWorkspaceOwn }"
                  :title="w"
                  @click="pickWorkspace(w)"
                >
                  <i class="fa" :class="(!followingDefaultWorkspace && w === chatWorkspaceOwn) ? 'fa-check-square-o' : 'fa-square-o'"></i>
                  <span class="workspace-picker-name">{{ baseNameOf(w) }}</span>
                  <span class="workspace-picker-path">{{ w }}</span>
                  <i
                    class="fa fa-times workspace-picker-remove"
                    :title="store.locales == 'zh' ? '从工作区列表移除（不删除磁盘文件，也不影响聊天已选目录）' : 'Remove from the workspace list (does not delete files)'"
                    @click.stop="removeWorkspacePath(w)"
                  ></i>
                </div>
                <div class="shared-kb-divider"></div>
                <div class="workspace-picker-item composer-panel-item" @click="addWorkspaceFromDialog">
                  <i class="fa fa-folder-open"></i>
                  <span>{{ store.locales == 'zh' ? '打开文件夹…' : 'Open folder…' }}</span>
                </div>
              </div>
            </div>
            <!-- 权限：对齐 DSH 的 permission-presets，一个选择器同时绑定沙箱模式与审批策略 -->
            <div v-if="showsPermissionChip" class="permission-select-wrap">
              <div
                class="mode-linked-chip composer-chip permission-chip"
                :class="{ active: showPermissionPicker, disabled: isAnyExecuting, 'permission-danger': currentPermission.sandboxMode === 'danger-full-access' }"
                :title="permissionChipTitle"
                @click.stop="togglePermissionPicker"
              >
                <i class="fa" :class="currentPermissionMeta.icon"></i>
                <span class="mode-linked-name composer-chip-label">{{ permissionLabel }}</span>
                <i class="fa fa-angle-down composer-chip-caret"></i>
              </div>
              <div v-if="showPermissionPicker" class="composer-panel permission-picker scoll" @click.stop>
                <div
                  v-for="p in PERMISSION_PRESETS"
                  :key="p.id"
                  class="composer-panel-item permission-option"
                  :class="{ active: currentPermission.preset === p.id }"
                  :title="store.locales == 'zh' ? p.descriptionZh : p.descriptionEn"
                  @click="selectPermissionPreset(p.id)"
                >
                  <i class="fa" :class="p.icon"></i>
                  <span class="composer-panel-name">{{ store.locales == 'zh' ? p.labelZh : p.labelEn }}</span>
                  <i v-if="currentPermission.preset === p.id" class="fa fa-check composer-panel-check"></i>
                </div>
              </div>
            </div>
            <!-- 对话模式：自研面板（原生 select 在窄窗口无法收成图标；
                 面板样式与其它输入区面板统一） -->
            <div class="mode-select-wrap">
              <!-- 顺序：工作区 → 对话模式 → 该模式的专属选项 -->
              <div
                class="mode-linked-chip composer-chip mode-trigger"
                :class="{ active: showModePicker, disabled: isAnyExecuting }"
                :title="currentModeTitle"
                @click.stop="toggleModePicker"
              >
                <i class="fa" :class="currentModeIcon"></i>
                <span class="mode-linked-name composer-chip-label">{{ currentModeLabel }}</span>
                <i class="fa fa-angle-down composer-chip-caret"></i>
              </div>
              <div v-if="showModePicker" class="composer-panel mode-picker scoll" @click.stop>
                <div
                  v-for="m in modeOptions"
                  :key="m.value"
                  class="composer-panel-item"
                  :class="{ active: modeSelectValue === m.value }"
                  @click="pickChatMode(m.value)"
                >
                  <i class="fa" :class="modeIconOf(m.value)"></i>
                  <span class="composer-panel-name">{{ m.label }}</span>
                  <i v-if="modeSelectValue === m.value" class="fa fa-check composer-panel-check"></i>
                </div>
              </div>

              <!-- 已关联项：点击重新选择对应的知识库/工作流/Agent 预设 -->
              <span
                v-if="currentChat.mode === 'retrieval'"
                class="mode-linked-chip composer-chip"
                :class="{ empty: getKbLinkedEmpty() }"
                @click="selectKnowledgeBase"
                :title="getKbButtonTitle()"
              >
                <i class="fa fa-book"></i>
                <span class="mode-linked-name composer-chip-label">{{ getKbLinkedLabel() }}</span>
              </span>
              <!-- 检索策略：自研面板，与其它输入区面板样式统一 -->
              <div
                v-if="currentChat.mode === 'retrieval'"
                class="mode-linked-chip composer-chip"
                :class="{ active: showStrategyPicker, disabled: isAnyExecuting }"
                :title="currentStrategyTitle"
                @click.stop="toggleStrategyPicker"
              >
                <i class="fa fa-filter"></i>
                <span class="mode-linked-name composer-chip-label">{{ currentStrategyLabel }}</span>
                <i class="fa fa-angle-down composer-chip-caret"></i>
              </div>
              <div v-if="currentChat.mode === 'retrieval' && showStrategyPicker" class="composer-panel strategy-picker scoll" @click.stop>
                <div
                  v-for="s in retrievalStrategyOptions"
                  :key="s.value"
                  class="composer-panel-item"
                  :class="{ active: currentChat.config.retrievalStrategy === s.value }"
                  @click="pickRetrievalStrategy(s.value)"
                >
                  <i class="fa fa-filter"></i>
                  <span class="composer-panel-name">{{ s.label }}</span>
                  <i v-if="currentChat.config.retrievalStrategy === s.value" class="fa fa-check composer-panel-check"></i>
                </div>
              </div>
              <!-- 召回数量：从聊天头部移到输入区，和知识库 / 策略等 chip 一起 -->
              <div
                v-if="currentChat.mode === 'retrieval' && currentChat.config.kbPath"
                class="kb-topk-chip composer-chip"
                :title="store.locales=='zh' ? '本轮从知识库召回的片段数量（3–20）' : 'Number of chunks retrieved from the knowledge base (3–20)'"
              >
                <i class="fa fa-cubes"></i>
                <span class="composer-chip-label">{{ store.locales=='zh' ? '召回' : 'TopK' }}</span>
                <input
                  class="kb-topk-input"
                  type="number"
                  min="3"
                  max="20"
                  step="1"
                  :value="currentChat.config.kbTopK || 5"
                  :disabled="isAnyExecuting"
                  @input="onKbTopKInput"
                />
              </div>
              <span
                v-if="currentChat.mode === 'agent' || currentChat.mode === 'agent2'"
                class="mode-linked-chip composer-chip agent-linked-chip"
                @click="toggleAgentPicker"
                :title="getAgentButtonTitle()"
              >
                <i class="fa fa-id-badge"></i>
                <span class="mode-linked-name composer-chip-label">{{ currentAgentLabel }}</span>
              </span>
              <span
                v-if="currentChat.mode === 'workflow'"
                class="mode-linked-chip composer-chip"
                :class="{ empty: !currentChat.config.workflowPath, error: workflowError }"
                @click="selectWorkflow"
                :title="getWorkflowButtonTitle()"
              >
                <i class="fa fa-stumbleupon"></i>
                <span class="mode-linked-name composer-chip-label">{{ currentChat.config.workflowPath ? getLinkedFileName(currentChat.config.workflowPath) : (store.locales=='zh' ? '选择工作流...' : 'Select Workflow...') }}</span>
              </span>

              <!-- 集群模式：先选运行方式，再选参与成员（勾选顺序即发言顺序） -->
              <div
                v-if="currentChat.mode === 'swarm'"
                class="mode-linked-chip composer-chip"
                :class="{ active: showSwarmRunModePicker, disabled: isAnyExecuting }"
                :title="swarmRunModeTitle"
                @click.stop="toggleSwarmRunModePicker"
              >
                <i class="fa fa-random"></i>
                <span class="mode-linked-name composer-chip-label">{{ currentSwarmRunModeLabel }}</span>
                <i class="fa fa-angle-down composer-chip-caret"></i>
              </div>
              <div v-if="currentChat.mode === 'swarm' && showSwarmRunModePicker" class="composer-panel swarm-runmode-picker scoll" @click.stop>
                <div
                  v-for="m in swarmRunModeOptions"
                  :key="m.value"
                  class="composer-panel-item"
                  :class="{ active: swarmRunMode === m.value }"
                  :title="m.desc"
                  @click="pickSwarmRunMode(m.value)"
                >
                  <i class="fa fa-random"></i>
                  <span class="composer-panel-name">{{ m.label }}</span>
                  <i v-if="swarmRunMode === m.value" class="fa fa-check composer-panel-check"></i>
                </div>
              </div>
              <span
                v-if="currentChat.mode === 'swarm'"
                class="mode-linked-chip composer-chip"
                :class="{ empty: !(currentChat.config.swarmPresetIds || []).length, error: swarmMissingPresets.length > 0 }"
                @click="toggleSwarmMemberPicker"
                :title="store.locales=='zh' ? '选择参与成员：勾选顺序即发言顺序（各成员使用自己预设里的模型）' : 'Pick members: tick order = speaking order (each member uses the model from its preset)'"
              >
                <i class="fa fa-users"></i>
                <span class="mode-linked-name composer-chip-label">{{ swarmChipLabel }}</span>
              </span>

              <!-- 集群成员浮层（成员多选 + 群主总结 + 管理预设；运行方式已移至输入区独立下拉） -->
              <div v-if="showSwarmMemberPicker" class="agent-preset-picker swarm-picker composer-panel scoll" @click.stop>
                <!-- 与模型选择面板一致的搜索行：按预设名 / 标签过滤成员 -->
                <div class="composer-panel-search">
                  <i class="fa fa-search composer-panel-search-icon"></i>
                  <input
                    v-model="agentPickerQuery"
                    type="text"
                    class="composer-panel-search-input"
                    :placeholder="store.locales=='zh' ? '搜索成员预设' : 'Search member presets'"
                    @keydown.esc.stop="agentPickerQuery = ''"
                  />
                  <i v-if="agentPickerQuery" class="fa fa-times-circle composer-panel-search-clear"
                    :title="store.locales=='zh' ? '清空' : 'Clear'" @click="agentPickerQuery = ''"></i>
                </div>
                <div v-if="!(store.agentPresets || []).length" class="preset-picker-empty">
                  {{ store.locales=='zh' ? '还没有预设：请先在「设置 → 智能体 → 管理」中创建' : 'No presets yet — create one in Settings → Agent → Manage' }}
                </div>
                <div v-else-if="!swarmPresetFiltered.length" class="preset-picker-empty">
                  {{ store.locales=='zh' ? '没有匹配的预设' : 'No matching presets' }}
                </div>
                <template v-else>
                  <div
                    v-for="p in swarmPresetFiltered"
                    :key="p.id"
                    class="preset-picker-item composer-panel-item"
                    :class="{ active: (currentChat.config.swarmPresetIds || []).includes(p.id) }"
                    @click="toggleSwarmMember(p.id)"
                    :title="store.locales=='zh' ? '点击勾选/取消（勾选顺序即发言顺序）' : 'Click to toggle (tick order = speaking order)'"
                  >
                    <i class="fa" :class="(currentChat.config.swarmPresetIds || []).includes(p.id) ? 'fa-check-square-o' : 'fa-square-o'"></i>
                    <span class="swarm-picker-name">{{ p.name || (store.locales=='zh' ? '未命名' : 'Unnamed') }}</span>
                    <span v-if="swarmMemberOrder(p.id) > 0" class="swarm-picker-order">{{ swarmMemberOrder(p.id) }}</span>
                  </div>
                  <template v-if="swarmMissingPresets.length">
                    <div class="shared-kb-divider"></div>
                    <div class="preset-picker-item composer-panel-item swarm-missing" @click="pruneSwarmMissing()">
                      <i class="fa fa-exclamation-triangle"></i>
                      <span>{{ (store.locales=='zh' ? '清理已失效引用 ' : 'Prune missing ') + swarmMissingPresets.length }}</span>
                    </div>
                  </template>
                </template>

                <!-- 管理预设 -->
                <div class="shared-kb-divider"></div>
                <div class="preset-picker-item composer-panel-item" @click="goManageAgentPresets()">
                  <i class="fa fa-cog"></i>
                  <span class="swarm-picker-name">{{ store.locales=='zh' ? '管理预设...' : 'Manage presets...' }}</span>
                </div>
              </div>

              <!-- 知识库模式：检索策略选择（样式与 mode-select 统一） -->
              <!-- 网页端（LAN 共享）智能体模式：复用客户端胶囊 + 预设浮层，选项数据直接来自主机 -->
              <!-- Agent 预设选择浮层（含「普通模式」） -->
              <div v-if="showAgentPresetPicker" class="agent-preset-picker composer-panel scoll" @click.stop>
                <!-- 与模型选择面板一致的搜索行：按名称 / 描述过滤智能体 -->
                <div class="composer-panel-search">
                  <i class="fa fa-search composer-panel-search-icon"></i>
                  <input
                    v-model="agentPickerQuery"
                    type="text"
                    class="composer-panel-search-input"
                    :placeholder="store.locales=='zh' ? '搜索智能体' : 'Search agents'"
                    @keydown.esc.stop="agentPickerQuery = ''"
                  />
                  <i v-if="agentPickerQuery" class="fa fa-times-circle composer-panel-search-clear"
                    :title="store.locales=='zh' ? '清空' : 'Clear'" @click="agentPickerQuery = ''"></i>
                </div>
                <div
                  v-for="a in agentPickerFiltered"
                  :key="a.id"
                  class="preset-picker-item composer-panel-item"
                  :class="{ active: isAgentItemActive(a) }"
                  :title="a.desc || a.name"
                  @click="selectAgentItem(a)"
                >
                  <i class="fa" :class="a.id === 'general' ? 'fa-android' : 'fa-user'"></i>
                  <span class="composer-panel-name">{{ a.name }}</span>
                  <i v-if="isAgentItemActive(a)" class="fa fa-check composer-panel-check"></i>
                </div>
                <div v-if="isBrowser && !agentPickerItems.length" class="preset-picker-empty">
                  {{ store.locales=='zh' ? '主机未开放任何智能体' : 'The host has not opened any agent' }}
                </div>
                <div v-else-if="!agentPickerFiltered.length" class="preset-picker-empty">
                  {{ store.locales=='zh' ? '没有匹配的智能体' : 'No matching agents' }}
                </div>
              </div>

              <!-- 浏览器模式：共享知识库（主机目录）/ 上传自己的文件 选择浮层 -->
              <div v-if="showSharedKbPicker" class="shared-kb-picker composer-panel scoll" @click.stop>
                <div class="preset-picker-item composer-panel-item" @click="openKbFilePicker(); showSharedKbPicker = false">
                  <i class="fa fa-upload"></i>
                  <span>{{ store.locales=='zh' ? '上传 .kb 知识库文件' : 'Upload .kb KB file' }}</span>
                </div>
                <div class="shared-kb-divider"></div>
                <div class="shared-kb-title">{{ store.locales=='zh' ? '共享知识库（主机目录）' : 'Shared KB (host folder)' }}</div>
                <div v-if="sharedKbLoading" class="preset-picker-empty"><i class="fa fa-spinner fa-spin"></i> {{ store.locales=='zh' ? '加载中...' : 'Loading...' }}</div>
                <div v-else-if="!sharedKbList.length" class="preset-picker-empty">{{ store.locales=='zh' ? '主机未配置知识库共享目录，或目录中没有 .kb' : 'No shared KB from the host folder' }}</div>
                <template v-else>
                  <div
                    v-for="f in sharedKbList"
                    :key="f.name"
                    class="preset-picker-item composer-panel-item"
                    :class="{ active: currentChat.config.sharedKb?.name === f.name }"
                    @click="pickSharedKb(f.name, f.size)"
                  >
                    <i class="fa fa-file-text-o"></i>
                    <span class="shared-kb-name">{{ f.name }}</span>
                  </div>
                </template>
              </div>
            </div>
            <!-- 文件/图片上传按钮（浏览器模式下知识库模式退化为上传文件）
                 生成 / 执行中也可以继续添加附件（随下一条消息发送，与前一轮互不影响） -->
            <div class="button composer-icon-btn" v-if="currentChat.mode === 'normal' || (isBrowser && currentChat.mode === 'retrieval')" @click="onUploadClick" :title="getUploadButtonTitle()">
              <i class="fa fa-paperclip"></i>
              <input 
                type="file" 
                ref="fileInput"
                @change="handleFileUpload"
                accept="image/*,.md,.docx,.doc,.pdf,.txt,.html,.htm,.json,.csv,.js,.py,.xlsx,.xls"
                multiple
                style="display: none;"
              />
              <input
                v-if="isBrowser"
                type="file"
                ref="kbFileInput"
                @change="handleKbFileUpload"
                accept=".kb"
                multiple
                style="display: none;"
              />
            </div>
            <!-- 模型选择（来源 + 模型合一）：放在输入区左下角控件簇的最右侧，
                 与模式 / 工作区等左侧控件同一套 chip 样式。
                 集群模式各成员用自己预设里的模型 → 隐藏；网页端由主机执行 → 隐藏。 -->
            <div
              v-if="currentChat.mode !== 'swarm' && !hostAgentMode"
              ref="modelPickerBtnRef"
              class="mode-linked-chip composer-chip model-chip"
              :class="{ active: modelPickerVisible, disabled: isAnyExecuting }"
              :title="modelPickerButtonTitle"
              @click="toggleModelPicker"
            >
              <i class="fa fa-cube"></i>
              <span class="mode-linked-name composer-chip-label">{{ currentModelNameLabel }}</span>
              <i class="fa fa-angle-down model-chip-caret composer-chip-caret"></i>
            </div>
            <!-- 生成状态 / 连接测试 / 执行提示：图标位占附件按钮右侧的空白，
                 只显示图标（完整提示在图标 title 上），大小与附件按钮一致 -->
            <div v-if="showStepInfoContainer" class="step-info-container">
              <!-- 错误只占一个图标位：「请求失败」与「连接测试失败」是同一次断连的两条记录，
                   合并显示（带模型名的那条优先），点击一次性清掉，避免三角和红叉并排 -->
              <div
                v-if="composerErrorText"
                class="step-indicator step-error clickable"
                :title="composerErrorText"
                @click="clearComposerError"
              >
                <i class="fa fa-exclamation-triangle"></i>
              </div>

              <!-- 连接测试中的旋转 / 成功提示（有错误时不显示，保持"只有一个图标"） -->
              <div v-else-if="connectionTestStatus" class="step-indicator" :class="connectionTestClass" :title="connectionTestStatus">
                <i :class="connectionTestIcon"></i>
              </div>

              <!-- 聊天生成状态（仅图标，提示见 title）- 普通对话时显示（step 状态为空时隐藏，避免 agent 模式出现空白指示器） -->
              <div v-if="currentChat.isGenerating && !isAnotherChatExecuting && (stepIcon || currentStep)" class="step-indicator" :class="stepIndicatorClass" :title="currentStep">
                <i :class="stepIcon || 'fa fa-refresh fa-spin'"></i>
              </div>

              <!-- 统一的执行状态（仅图标，提示见 title） - 只在当前聊天有执行时显示（工作流/技能） -->
              <div v-if="shouldShowExecution" class="step-indicator" :class="`step-${currentExecutionType}`" :title="getStepDescription()">
                <i class="fa" :class="getStepIcon()"></i>
              </div>

              <!-- 显示其他聊天后台执行提示（仅图标，提示见 title） -->
              <div v-else-if="isAnyExecuting && globalExecutionState.chatId !== currentChat.id" class="step-indicator step-info" :title="store.locales=='zh' ? '其他聊天正在后台执行中...' : 'Other chat executing in background...'">
                <i class="fa fa-info-circle"></i>
              </div>

              <!-- 检索统计信息 - 只在有检索结果且不是执行状态时显示（贴右） -->
              <div v-if="retrievalStats && !isExecuting && !shouldShowExecution" class="retrieval-stats">
                <div class="stat-item" title="总知识片段数量">
                  <i class="fa fa-cubes"></i>
                  <span>{{ retrievalStats.totalBlocks }}</span>
                </div>
                <div class="stat-item" title="返回的片段数量">
                  <i class="fa fa-check-circle"></i>
                  <span>{{ retrievalStats.returnedBlocks }}</span>
                </div>
                <div class="stat-item" title="最大相似度">
                  <i class="fa fa-line-chart"></i>
                  <span>{{ retrievalStats.maxSimilarity }}</span>
                </div>
                <div v-if="retrievalStats.averageSimilarity" class="stat-item" title="平均相似度">
                  <i class="fa fa-bar-chart"></i>
                  <span>{{ retrievalStats.averageSimilarity }}</span>
                </div>
              </div>
            </div>
            <!-- 右侧操作组：发送（语音输入统一由全局悬浮麦克风 / 快捷键负责） -->
            <div class="input-right-group">
              <!-- 停止生成 / 发送：同一位置互斥（生成/执行中显示停止，空闲显示发送） -->
              <div 
                v-if="showStopButton && !hasComposerDraft"
                class="button stop-button"
                @click="stopCurrentGeneration"
                :title="store.locales=='zh' ? '停止生成（同时清空待执行队列）' : 'Stop generation (also clears the queue)'"
              >
                <i class="fa fa-stop"></i>
              </div>
              <div 
                v-else
                class="button send-button" 
                :class="{ 'send-disabled': isSendButtonDisabled, 'queue-mode': queueMode }"
                @click="onSendButtonClick" 
                :disabled="isSendButtonDisabled"
                :title="getSendButtonTitle()"
              >
                <i class="fa" :class="queueMode ? 'fa-plus-square-o' : 'fa-play'"></i>
                <!-- 待执行队列条数角标：不打断当前执行，投递前可编辑（见输入框上方的队列面板） -->
                <span v-if="pendingQueue().length" class="send-queue-badge">{{ pendingQueue().length }}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
    
    <!-- 右侧栏（DSH 同款 dock）：文件 / 终端 / 浏览器 / 分支；宽度、标签页与开关按聊天各自保存；
         工作区也用这个聊天自己的（文件树根目录 / 终端 cwd 都跟随它）。
         分支对话视图也在这里作为一个标签，不再单独占一列。 -->
    <!-- 右侧栏开合动画：与左侧聊天列表同一套宽度滑动（内容定宽，过程中不重排） -->
    <Transition name="dock-slide">
      <div
        v-if="dockState.open"
        class="chat-dock-wrap"
        :class="{ narrow: isNarrowLayout }"
        :style="isNarrowLayout ? undefined : { width: dockState.width + 'px' }"
      >
    <ChatDock
      ref="chatDockRef"
      :tabs="dockVisibleTabs"
      :active-tab-id="dockVisibleActiveTabId"
      :width="dockState.width"
      :narrow="isNarrowLayout"
      :occluded="dockOccluded"
      :chat-workspace="chatWorkspacePath"
      :no-workspace="noWorkspaceSelected"
      :branch-available="hasBranches"
      :schedules-available="currentChatHasSchedules"
      :chat-id="String(currentChat.id || '')"
      :job-owner-ids="currentChatJobOwners"
      :zh="store.locales == 'zh'"
      @update:width="onDockResize"
      @resize-end="onDockResizeEnd"
      @activate="onDockActivate"
      @add="onDockAddTab"
      @configure="onDockConfigureTab"
      @close-tab="onDockCloseTab"
      @close="closeDock"
      @insert-text="insertDockText"
      @open-file="onDockOpenFile"
      @pick-file="onDockPickFile"
      @tab-view-change="onDockTabViewChange"
    >
      <template #branch>
        <div class="branch-tree-wrap">
          <div ref="d3TreeContainer" class="d3-tree-container" @contextmenu.prevent="onBranchPanelContextMenu($event)"></div>
        </div>
      </template>
      <!-- 待办清单：从输入框上方移到右侧栏标签页；AI 更新 update_todo 时自动建标签并打开 -->
      <template #todos>
        <div class="dock-agent-pane">
          <div v-if="currentChat.agentTodos && currentChat.agentTodos.length" class="agent-todos-panel dock-todos-panel">
            <div class="agent-todos-header">
              <i class="fa fa-tasks"></i>
              <span>{{ store.locales=='zh' ? '任务清单' : 'Todos' }}</span>
              <span class="agent-todos-count">{{ currentChat.agentTodos.filter(t => t.status === 'done').length }}/{{ currentChat.agentTodos.length }}</span>
              <span class="agent-todos-actions">
                <span class="agent-todos-action" :title="store.locales=='zh' ? '全部标记完成' : 'Mark all done'" @click="markAllTodosDone">
                  <i class="fa fa-check-square-o"></i>
                </span>
                <span class="agent-todos-action" :title="store.locales=='zh' ? '清空任务清单' : 'Clear todos'" @click="clearAgentTodos">
                  <i class="fa fa-trash-o"></i>
                </span>
              </span>
            </div>
            <div class="agent-todos-list scoll">
              <div
                v-for="t in currentChat.agentTodos"
                :key="t.id"
                class="agent-todo-item"
                :class="'at-' + t.status"
                @click="toggleAgentTodo(t.id)"
                :title="t.status === 'done' ? (store.locales=='zh' ? '点击恢复为未完成' : 'Click to mark not done') : (store.locales=='zh' ? '点击标记完成' : 'Click to mark done')"
              >
                <i class="fa" :class="t.status === 'done' ? 'fa-check-circle' : t.status === 'running' ? 'fa-circle-o-notch fa-spin' : t.status === 'cancelled' ? 'fa-ban' : 'fa-circle-o'"></i>
                <span class="agent-todo-title" :title="t.detail || t.title">{{ t.title }}</span>
              </div>
            </div>
          </div>
          <div v-else class="dock-agent-empty">
            <i class="fa fa-check-square-o"></i>
            <span>{{ store.locales=='zh' ? '暂无待办清单：智能体调用 update_todo 后会自动出现在这里' : 'No todos yet — they appear here after the agent calls update_todo' }}</span>
          </div>
        </div>
      </template>
      <!-- 执行计划：update_plan / exit_plan_mode 维护，AI 更新时自动建标签并打开 -->
      <template #plan>
        <div class="dock-agent-pane">
          <div class="dock-plan-mode" :class="{ active: currentChat.agentPlanMode }">
            <div class="dock-plan-mode-main">
              <i class="fa fa-lock" v-if="currentChat.agentPlanMode"></i>
              <i class="fa fa-unlock" v-else></i>
              <span>{{ currentChat.agentPlanMode
                ? (store.locales == 'zh' ? '计划模式：只读' : 'Plan mode: read-only')
                : (store.locales == 'zh' ? '普通模式：可执行' : 'Normal mode: writable') }}</span>
            </div>
            <button class="dock-goal-btn" @click="togglePlanMode">
              <i class="fa" :class="currentChat.agentPlanMode ? 'fa-play' : 'fa-pause'"></i>
              {{ currentChat.agentPlanMode ? (store.locales == 'zh' ? '解除限制' : 'Unlock') : (store.locales == 'zh' ? '进入计划模式' : 'Enter plan mode') }}
            </button>
          </div>
          <div v-if="currentChat.agentGoal" class="dock-goal-card">
            <div class="dock-goal-head">
              <i class="fa fa-bullseye"></i>
              <span class="dock-goal-label">{{ store.locales == 'zh' ? '当前目标' : 'Current goal' }}</span>
              <span class="dock-goal-status" :class="'is-' + currentChat.agentGoal.status">
                {{ currentChat.agentGoal.status === 'active' ? (currentChat.agentGoal.armed === false ? (store.locales == 'zh' ? '待继续' : 'Armed off') : (store.locales == 'zh' ? '进行中' : 'Active'))
                  : currentChat.agentGoal.status === 'paused' ? (store.locales == 'zh' ? '已暂停' : 'Paused')
                  : currentChat.agentGoal.status === 'blocked' ? (store.locales == 'zh' ? '已阻塞' : 'Blocked')
                  : (store.locales == 'zh' ? '已完成' : 'Completed') }}
              </span>
              <span class="dock-goal-rounds">
                {{ currentChat.agentGoal.rounds }}/{{ currentChat.agentGoal.maxRounds }}
                <button class="dock-goal-step" title="减少轮次" @click="setGoalMaxRounds(-1)">−</button>
                <button class="dock-goal-step" title="增加轮次" @click="setGoalMaxRounds(1)">+</button>
              </span>
            </div>
            <div class="dock-goal-text">{{ currentChat.agentGoal.text }}</div>
            <div v-if="currentChat.agentGoal.status === 'blocked' && currentChat.agentGoal.blockedReason" class="dock-goal-blocked">
              {{ currentChat.agentGoal.blockedReason.code }} · {{ currentChat.agentGoal.blockedReason.message }}
            </div>
            <div class="dock-goal-actions">
              <button v-if="currentChat.agentGoal.status === 'active' && currentChat.agentGoal.armed === false" class="dock-goal-btn" @click="setGoalState('active')">
                <i class="fa fa-play"></i>{{ store.locales == 'zh' ? '启用自动推进' : 'Arm continuation' }}
              </button>
              <button v-if="currentChat.agentGoal.status === 'active'" class="dock-goal-btn" @click="setGoalState('paused')">
                <i class="fa fa-pause"></i>{{ store.locales == 'zh' ? '暂停' : 'Pause' }}
              </button>
              <button v-else-if="currentChat.agentGoal.status === 'paused' || currentChat.agentGoal.status === 'blocked'" class="dock-goal-btn" @click="setGoalState('active')">
                <i class="fa fa-play"></i>{{ store.locales == 'zh' ? '继续' : 'Resume' }}
              </button>
              <button v-if="currentChat.agentGoal.status !== 'completed'" class="dock-goal-btn" @click="setGoalState('completed')">
                <i class="fa fa-check"></i>{{ store.locales == 'zh' ? '完成' : 'Complete' }}
              </button>
              <button class="dock-goal-btn" @click="clearGoal" :title="store.locales == 'zh' ? '清除目标' : 'Clear goal'">
                <i class="fa fa-times"></i>
              </button>
            </div>
          </div>
          <div v-if="currentChat.pendingPlanReview" class="dock-plan-review">
            <div class="dock-plan-review-title">
              <i class="fa fa-clipboard-check"></i>
              {{ store.locales == 'zh' ? '计划待确认' : 'Plan awaiting review' }}
            </div>
            <div class="dock-plan-review-hint">
              {{ store.locales == 'zh' ? '批准后开始执行；也可以继续完善并给反馈。' : 'Approve to start, or request changes with feedback.' }}
            </div>
            <textarea
              v-model="planReviewFeedback"
              class="dock-plan-review-input"
              :placeholder="store.locales == 'zh' ? '继续完善的意见（可选）' : 'Feedback for revision (optional)'"
              rows="2"
            ></textarea>
            <div class="dock-plan-review-actions">
              <button class="dock-goal-btn primary" @click="answerPlanReview('approve')">
                <i class="fa fa-check"></i>{{ store.locales == 'zh' ? '批准' : 'Approve' }}
              </button>
              <button class="dock-goal-btn" @click="answerPlanReview('keep')">
                <i class="fa fa-pencil"></i>{{ store.locales == 'zh' ? '继续完善' : 'Revise' }}
              </button>
              <button class="dock-goal-btn" @click="answerPlanReview('dismiss')">
                <i class="fa fa-times"></i>{{ store.locales == 'zh' ? '关闭' : 'Dismiss' }}
              </button>
            </div>
          </div>
          <div v-if="String(currentChat.agentPlan || '').trim()" class="dock-plan-md scoll" v-html="renderMarkdown(String(currentChat.agentPlan))"></div>
          <div v-else class="dock-agent-empty">
            <i class="fa fa-tasks"></i>
            <span>{{ store.locales=='zh' ? '暂无计划：智能体调用 update_plan 后会自动出现在这里' : 'No plan yet — it appears here after the agent calls update_plan' }}</span>
          </div>
        </div>
      </template>
      <!-- 会话轨迹：按轮次查看消息 / 工具 / 耗时 / token（DSH Trajectory 的只读投影） -->
      <template #trajectory>
        <ChatDockTrajectory :chat="currentChat" :zh="store.locales == 'zh'" />
      </template>
      <!-- 知识召回：按轮次查看本轮实际召回的切片（替代消息气泡里的 kb-sources） -->
      <template #recall>
        <ChatDockRecall
          :entries="recallEntries"
          :active-key="activeRecallKey"
          :zh="store.locales == 'zh'"
          @select="selectRecallEntry"
        />
      </template>
      <template #subagents>
        <ChatDockSubagents :agent-id="currentChat.agentSessionId || ''" :zh="store.locales == 'zh'" />
      </template>
      <template #cua>
        <ChatDockCua :root-id="currentChat.agentSessionId || ''" :zh="store.locales == 'zh'" />
      </template>
      <template #schedules>
        <ChatDockSchedules
          :tasks="currentChatScheduleTasks"
          :chat-id="String(currentChat.id || '')"
          :loading="currentChatSchedulesLoading"
          :zh="store.locales == 'zh'"
          @refresh="loadCurrentChatScheduleTasks"
        />
      </template>
    </ChatDock>
      </div>
    </Transition>
    
    <!-- 图片预览模态框 -->
    <div v-if="showImagePreview" class="image-preview-modal" @click="closeImagePreview">
      <div class="modal-content" @click.stop>
        <img :src="previewImageSrc" alt="预览图片" class="full-size-image" />
        <div class="modal-actions">
          <button class="modal-button" @click="downloadImage(previewImageSrc)" title="下载图片">
            <i class="fa fa-download"></i> <span>下载</span>
          </button>
          <button class="modal-button" @click="closeImagePreview" title="关闭">
            <i class="fa fa-times"></i> <span>关闭</span>
          </button>
        </div>
      </div>
    </div>

    <!-- Mermaid 图查看（放大/平移/导出，复用共享组件） -->
    <MermaidViewer ref="mermaidViewerRef" />

    <!-- 导出为 Word：另存为对话框（导出样式 + 保存位置；聊天无源目录时默认落系统下载目录） -->
    <WordExportDialog v-model="wordExportVisible" :markdown="wordExportMarkdown" :title="wordExportTitle" />

    <!-- 外部会话（微信等）：只读导入为聊天记录；导入后是一条普通聊天，发送时带上历史作为种子 -->
    <Teleport to="body">
      <div v-if="externalSessionsOpen" class="external-sessions-mask" @click.self="externalSessionsOpen = false">
        <div class="external-sessions-panel" role="dialog" aria-modal="true">
          <header class="external-sessions-head">
            <div class="external-sessions-title">
              <i class="fa fa-weixin"></i>
              <span>{{ store.locales == 'zh' ? '外部会话' : 'External sessions' }}</span>
              <span class="external-sessions-count">{{ externalSessions.length }}</span>
            </div>
            <div class="external-sessions-actions">
              <button class="external-sessions-btn" :disabled="externalSessionsLoading" @click="loadExternalSessions">
                <i class="fa fa-refresh" :class="{ 'fa-spin': externalSessionsLoading }"></i>
                {{ store.locales == 'zh' ? '刷新' : 'Refresh' }}
              </button>
              <button class="external-sessions-btn" @click="externalSessionsOpen = false">
                <i class="fa fa-times"></i>
              </button>
            </div>
          </header>
          <p class="external-sessions-hint">
            {{ store.locales == 'zh'
              ? '来自微信等渠道的 agent 会话。导入后出现在左侧聊天列表，可直接继续对话（历史会作为上下文带入）。'
              : 'Agent sessions from WeChat and other channels. Import one into the chat list to continue with its history as context.' }}
          </p>
          <div v-if="externalSessionsLoading" class="external-sessions-empty">
            <i class="fa fa-spinner fa-spin"></i>
            {{ store.locales == 'zh' ? '读取中…' : 'Loading…' }}
          </div>
          <div v-else-if="externalSessionsError" class="external-sessions-empty external-sessions-error">
            <i class="fa fa-exclamation-triangle"></i>
            {{ externalSessionsError }}
          </div>
          <div v-else-if="externalSessions.length === 0" class="external-sessions-empty">
            <i class="fa fa-inbox"></i>
            {{ store.locales == 'zh' ? '没有可导入的会话（微信里先聊一句）' : 'No sessions to import yet' }}
          </div>
          <div v-else class="external-sessions-list scoll">
            <button
              v-for="row in externalSessions"
              :key="row.id"
              class="external-sessions-row"
              :title="row.preview || row.id"
              @click="openExternalSessionRow(row)"
            >
              <span class="external-sessions-row-main">
                <span class="external-sessions-row-title">{{ row.title }}</span>
                <span class="external-sessions-row-preview">{{ row.preview || row.id }}</span>
              </span>
              <span class="external-sessions-row-meta">
                <span v-if="importedChatIndexFor(row.id) >= 0" class="external-sessions-imported">
                  {{ store.locales == 'zh' ? '已导入' : 'Imported' }}
                </span>
                <span v-else>{{ formatExternalTime(row.lastTs) }}</span>
                <i :class="importedChatIndexFor(row.id) >= 0 ? 'fa fa-external-link' : 'fa fa-download'"></i>
              </span>
            </button>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { aikmDsh, aikmIpcAvailable } from '@/lib/aikmIpc'
import { loadChatArchive, loadChatIndex, loadChatById, loadChatWindowById, deleteChatById, scheduleChatArchiveSave, flushChatArchiveSync, clearChatArchive } from '@/lib/chatArchive'
import SchedulePanel from '@/components/schedule/SchedulePanel.vue'
import { ackScheduleDelivery, listSchedules, onScheduleEvent, pendingScheduleDeliveries, reportScheduleExecution, type SchedulePendingItem, type ScheduleTask } from '@/lib/scheduleClient'
import { schedulesForChat } from '@/lib/chatSchedules'
import {
  SCHEDULED_RUN_QUEUE_KEY,
  enqueueScheduledRun,
  failScheduledRun,
  nextScheduledRunForChat,
  parseScheduledRunQueue,
  removeScheduledRun,
  serializeScheduledRunQueue,
  type ScheduledRunItem,
} from '@/lib/scheduledRunQueue'
import {
  PERMISSION_PRESETS,
  applySelectionToConfig,
  defaultSelectionFromGlobal,
  presetMeta,
  resolveChatPermission,
  selectionOfPreset,
  type PermissionPresetId,
  type PermissionSelection,
} from '@/shared/permissionPolicy'
import { projectSessionEvents } from '@/lib/agent/sessionLogImport'
import { chatJobOwnerIds, jobMatchesChat } from '@/shared/jobScope'
import { anyModelConfigured } from '@/components/onboarding/onboardingState'
import { ref, computed, watch, nextTick, onMounted, onUpdated, onBeforeUnmount, type Ref } from 'vue'
import { usestore } from '@/store'
import { retrieveKnowledge, resolveStrategyId } from '@/shared/kbRetrieval'
import { buildEmbedFallbackFromStore } from '@/shared/kbAiClient'
import { listSharedKbs, searchSharedKb, searchUploadedKbTexts } from '@/platform/lanKb'
import { getEnabledStrategies, setUserStrategies } from '@/shared/graphrag/strategy'
import { WorkflowChatRunner, type ChatWorkflowCallbacks } from '@/features/workflow/chatRunner'
import { parseDslYaml } from '@/features/workflow/dsl/codec'
import { validateAndNormalizeDsl } from '@/features/workflow/dsl/validator'
import { createFlowT } from '@/features/workflow/ui/locales'
import { isFlowDslPath } from '@/shared/flowFile'
import type { DslDocument } from '@/features/workflow/dsl/types'
import { hashContent, renderMermaidSvgLenient, getCachedSvgLenient, clearMermaidCache, ensureMermaidInit } from '@/lib/markdown/mermaid'
import MermaidViewer from '@/components/MermaidViewer.vue'
import WordExportDialog from '@/components/export/WordExportDialog.vue'
import { AIUtils } from '@/services/ai-utils'
import { chatFollowsGlobalLlm, deepSeekConfig, deepSeekStyleOf, normalizeLlmType, presetFollowsDefaultLlm, resolveLlmSource } from '@/shared/llmSources'
import { BUILTIN_AGENT_PRESET_IDS, builtinPresetDefaultsFromStore, ensureBuiltinAgentPresets } from '@/shared/builtinAgentPresets'
import {
  estimateChatContextTokens,
  resolveContextLimit,
  manualContextWindow,
  probedContextWindow,
  rememberProbedContextWindow,
  realContextWindowCacheKey,
  getCachedRealContextWindow,
  getCachedLoadedContextWindow,
  hasProbedRealContextWindow,
  contextWindowCacheAt,
  setCachedRealContextWindow,
} from '@/lib/contextUsage'
import { md, renderMarkdown, highlightCodeHtml, normalizeMermaidSource } from '@/lib/markdown/render'
// 上下文压缩（P0）：普通聊天发送前预算检查 + 旧轮次摘要 + 溢出后自动压缩重试
import { chatHistoryForRequest, compactChat, shouldCompactChat } from '@/lib/agent/chatCompact'
import { isContextOverflowError } from '@/shared/contextBudget'
// 输出上限默认值（与设置页 / 请求侧夹取同一份常量；老聊天的一次性迁移见 loadChatsFromStorage）
import { DEFAULT_MAX_TOKENS } from '@/shared/outputTokens'
// 输入框草稿：按聊天各自保存（读写纯函数，自测见 chatDraft.selftest.ts）
import { readChatDraft, writeChatDraft, resolveDraftChat } from '@/shared/chatDraft'
// 每个聊天自己的工作区 + 按工作区分组（读写纯函数，自测见 chatWorkspace.selftest.ts）
import { groupByWorkspace, readChatWorkspace } from '@/shared/chatWorkspace'
import { resolveToolFilePath } from '@/lib/agent/toolFilePath'
// 右侧栏（DSH 同款 dock）：标签页 / 宽度 / 当前标签的纯逻辑（自测见 chatDock.selftest.ts）
import {
  activateDockTab,
  addDockPlaceholder,
  addDockTab,
  closeDockTab,
  configureDockTab,
  defaultDockState,
  normalizeDockState,
  openBranchDockTab,
  openFileDockTab,
  setDockOpen as setDockOpenState,
  setDockTabView,
  setDockWidth as setDockWidthState,
  type ChatDockState,
  type ChatDockTabKind,
  type ChatDockRecallEntry,
} from '@/shared/chatDock'
import ChatDock from '@/components/home/ChatDock.vue'
import ChatDockTrajectory from '@/components/home/ChatDockTrajectory.vue'
import ChatDockRecall from '@/components/home/ChatDockRecall.vue'
import ChatDockSubagents from '@/components/home/ChatDockSubagents.vue'
import ChatDockCua from '@/components/home/ChatDockCua.vue'
import ChatDockSchedules from '@/components/home/ChatDockSchedules.vue'
import ShellJobsBadge from '@/components/home/ShellJobsBadge.vue'
// PTC（Code Mode）：run_code 输出解析（返回值 / console 日志 / 程序内调用的工具）
import { extractPtcRunOutput, formatPtcValue, type PtcRunOutput } from '@/lib/agent/ptc'
// 工作区根目录：与智能体工具的相对路径锚点（AgentOptions.cwd）保持同一来源
import { workspaceRoot } from '@/lib/agent/promptContext'
import type { EditDiffFilePreview } from '@/shared/editDiff'
import type { ChatMode, RelevantBlock, ExecutionUnit, WorkflowUnit, UploadItem, ChatMessage, ChatConfig, Chat, RetrievalStats } from '@/types/chat'
import {
  isEditTool as isStepEditTool,
  isResultFirstTool as isStepResultFirstTool,
  shouldFoldTurn,
  normalizeStepCollapseTiming,
  resolveLiveStepMode,
  stepDisplayPolicy,
} from '@/shared/stepDisplay'
import { useChatModels } from '@/composables/useChatModels'
import { usePendingQueue, type PendingQueueItem } from '@/composables/usePendingQueue'
import { useAgentPresetMcpSync } from '@/composables/useAgentPresetMcpSync'
import { useAgentRun, type AgentRunMeta } from '@/composables/useAgentRun'
import { useBackLayer } from '@/composables/useBackLayer'
import { BACK_ORDER } from '@/platform/backLayers'
import { agentBridge } from '@/platform/agentBridge'
import { mcpManager } from '@/platform/mcpManager'
import { buildAgentAttachmentContext } from '@/shared/fileAttachmentContext'
// 集群模式（多 Agent 协作）：成员 = Agent 预设引用（改预设即改成员），执行复用集群运行时
import { agents as swarmAgents, swarmMode, settings as swarmSettings, debateRounds as swarmDebateRounds, setSwarmRunChatId, running as swarmRunning, swarmRunChatId } from '@/store/swarmState'
import { runSwarm, runNamedTask, stopSwarm } from '@/store/swarmRunner'
import { applyMembers } from '@/composables/swarm/useSwarmMembers'
import { loadSkillList } from '@/composables/swarm/useSwarmAgents'
import { useTallLayout } from '@/composables/useTallLayout'
import SwarmTeamStream from '@/components/swarm/SwarmTeamStream.vue'
import { chatsRef, currentChatIndexRef, globalExecutionStateRef, workflowStartTimeRef, workflowErrorRef, ensureInitialChat } from '@/store/chats'
// 导入技能管理器
import { getSkillManager, type Skill } from '@/services/agentSkills'
import { ElMessage, ElMessageBox } from 'element-plus'
import * as d3 from 'd3'
import draggable from 'vuedraggable'
import { getPlatform, hasCapability, isHostGuestRuntime } from '@/platform'
import { droppedFilePath, isBinaryDocumentName } from '@/platform/droppedFile'
import { isReadFailureText, readFailureReason } from '@/shared/readText'
import { readChatModeSettings, CHAT_MODE_DEFS } from '@/shared/chatModes'

const store = usestore()
// 把允许 MCP 的预设快照同步给主进程（agent_run 用 preset_id 选择）
useAgentPresetMcpSync()

/**
 * 还没有任何可用模型来源 → 输入框上方给一条「去配置模型」提示。
 * 比只在发送时抛「AI服务未连接」更容易理解；配好后自动消失。
 */
const needsModelSetup = computed(() => !anyModelConfigured((store.AIconfig as any)?.llm))

// 局域网访客网页（主机投递）：知识库退化为上传文件、智能体交给主机执行。
// ⚠️ 不能写成「无 ipcRenderer」——安卓壳也没有 ipcRenderer，但它有真实文件系统与本地智能体循环。
const isBrowser = isHostGuestRuntime()

/**
 * 网页端（局域网共享）：主机能力概览（GET /api/agent/info）。
 * 关键：访客的可用模式 / 工具白名单以**主机**「设置 → 协作 → 权限」为准，
 * 不能读本机 localStorage 的 store.lan（那是访客自己的存档，与主机无关）。
 * 取到的模式白名单会缓存到本机，主机接口一时不可达时仍按上次结果展示（否则智能体模式会突然消失）。
 */
const LAN_HOST_MODES_KEY = 'lanHostGuestModes'
const lanHostGuestInfo = ref<import('@/platform/lanAgentClient').LanAgentInfo | null>(null)
const refreshLanHostGuestInfo = async () => {
  if (!isBrowser) return
  try {
    const { lanAgentTransport } = await import('@/platform/lanAgentClient')
    lanHostGuestInfo.value = await lanAgentTransport.info()
    // 主机可能刚改了「局域网共享 → 可见模块 / 插件」：每次轮询都同步到导航过滤
    store.applyLanGuestVisibility(lanHostGuestInfo.value)
    const modes = lanHostGuestInfo.value?.modes || []
    if (modes.length) {
      try { localStorage.setItem(LAN_HOST_MODES_KEY, JSON.stringify(modes)) } catch { /* 存储满等忽略 */ }
    }
  } catch (e) {
    console.warn('[lan-guest] 读取主机能力概览失败:', e)
    ElMessage.warning(store.locales == 'zh'
      ? '未能读取主机能力配置（可能主机未开启共享或已停止），对话模式按上次记录显示'
      : 'Could not read host capabilities (host sharing may be off) — modes fall back to the last known set')
  }
}

/** 访客可用的对话模式：本次取到的主机策略 → 上次缓存 → 本机存档默认 */
const hostGuestModes = computed<string[]>(() => {
  const live = lanHostGuestInfo.value?.modes
  if (Array.isArray(live) && live.length) return live
  try {
    const cached = JSON.parse(localStorage.getItem(LAN_HOST_MODES_KEY) || '[]')
    if (Array.isArray(cached) && cached.length) return cached
  } catch { /* 忽略脏数据 */ }
  return Array.isArray(store.lan?.guest?.modes) ? store.lan.guest.modes : ['normal', 'retrieval']
})

// 聊天领域类型已抽到 src/types/chat.ts（见上方 import type）

// ==================== 全局执行状态管理 ====================
// 全局执行状态提升为模块级共享 ref：切模块卸载后，后台技能/工作流执行仍更新同一状态
const globalExecutionState = globalExecutionStateRef as unknown as Ref<{
  isExecuting: boolean
  executionType: 'workflow' | 'skill' | null
  chatId: string | null
  skillLoading: boolean
  currentStep: string
  stepIcon: string
  stepIndicatorClass: string
  workflowRunner: WorkflowChatRunner | null
  abortController: AbortController | null
}>

// 技能管理器实例
const skillManager = getSkillManager(store)

// 技能相关状态
const availableSkills = ref<Skill[]>([])

// 响应式数据：chats 提升为模块级共享 ref（切模块卸载后后台执行仍写入同一数据源）
const isFirstInit = ensureInitialChat(createNewChatData)
const chats = chatsRef as Ref<Chat[]>
// 当前聊天索引提升为模块级共享 ref：卸载模块后保留现场，重进回到同一聊天栏
const currentChatIndex = currentChatIndexRef

// ==================== 外部会话（微信等渠道）导入 ====================
// 微信插件的会话是主进程 agent-loop 会话，不在 chats 里；这里把它们列为可导入项。
// 导入后是一条普通聊天（mode=agent2）：历史作为种子上下文，后续发送会新建 agent 接着聊。
interface ExternalSessionRow {
  id: string
  events: number
  lastTs: number
  createdAt: number
  provider: string
  model: string
  title: string
  preview: string
}
const externalSessionsOpen = ref(false)
const externalSessionsLoading = ref(false)
const externalSessionsError = ref('')
const externalSessions = ref<ExternalSessionRow[]>([])
/** 外部会话 → 已导入的聊天下标（-1 = 还没导入）；面板据此把“已导入”的也留在列表里 */
const importedChatIndexFor = (sessionId: string): number =>
  chats.value.findIndex((chat) => {
    const external = String((chat as any)?.externalSessionId || '').trim()
    if (external && external === sessionId) return true
    const agent = String((chat as any)?.agentSessionId || '').trim()
    return !!agent && agent === sessionId
  })

const formatExternalTime = (ts: number): string => {
  if (!ts) return ''
  const date = new Date(ts)
  const now = new Date()
  const sameDay = date.toDateString() === now.toDateString()
  return sameDay
    ? `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
    : `${date.getMonth() + 1}/${date.getDate()}`
}

const openExternalSessions = () => {
  externalSessionsOpen.value = true
  void loadExternalSessions()
}

/** 左侧导航栏右键菜单入口：先收菜单，再开面板 */
const openExternalSessionsFromNavMenu = () => {
  hideChatNavMenu()
  openExternalSessions()
}

const loadExternalSessions = async () => {
  if (!aikmIpcAvailable()) {
    externalSessionsError.value = '桌面端才支持导入外部会话'
    return
  }
  externalSessionsLoading.value = true
  externalSessionsError.value = ''
  try {
    const { aikmDsh } = await import('@/lib/aikmIpc')
    const rows = (await aikmDsh?.sessionLog?.agentSummaries?.()) || []
    // 不再过滤“已导入”：面板要能看到最近会话（已导入的显示徽标，点击直接跳转）
    externalSessions.value = rows
  } catch (error) {
    externalSessionsError.value = error instanceof Error ? error.message : String(error)
  } finally {
    externalSessionsLoading.value = false
  }
}

/** 面板行点击：已导入就跳到那条聊天，否则导入 */
const openExternalSessionRow = async (row: ExternalSessionRow) => {
  const index = importedChatIndexFor(row.id)
  if (index >= 0) {
    currentChatIndex.value = index
    externalSessionsOpen.value = false
    return
  }
  await importExternalSession(row)
}

const importExternalSession = async (row: ExternalSessionRow) => {  try {
    const { aikmDsh } = await import('@/lib/aikmIpc')
    const events = (await aikmDsh?.sessionLog?.agentEvents?.(row.id)) || []
    // 投影成聊天消息：按 turn 聚合工具调用 / 思考 / 正文（不再只取 user+assistant 两句）
    const messages: any[] = projectSessionEvents(events as any[])
    if (messages.length === 0) {
      externalSessionsError.value = '这个会话没有可导入的文本消息'
      return
    }
    const chat = createNewChatData()
    chat.title = row.title || `微信 ${row.id.slice(-6)}`
    chat.mode = 'agent2'
    chat.messages = messages
    const start = (events as any[]).find((event) => event?.type === 'session/start')
    for (const message of messages as any[]) {
      if (message.role !== 'assistant') continue
      message.isExecuting = false
      message.streaming = false
      message.executionType = 'skill'
      if (start?.model) message.model = String(start.model)
    }
    if (start?.provider && start.provider !== 'custom') {
      chat.config.llmType = String(start.provider)
      if (start.model) chat.config.model = String(start.model)
    } else if (start?.provider === 'custom' && start.model) {
      // 自定义来源必须能对上一个真实 source；对不上就保留当前全局配置，
      // 否则会把聊天钉在一个不存在的 source 上，发送时直接“启动智能体失败”。
      const sources = (store.AIconfig.llm as any)?.custom?.sources
      const index = Array.isArray(sources)
        ? sources.findIndex((source: any) => String(source?.model || '') === String(start.model))
        : -1
      if (index >= 0) {
        chat.config.llmType = 'custom'
        chat.config.model = String(start.model)
        chat.config.customSourceIndex = index
      }
    }
    // 记录来源会话：用于“已导入”跳转与溯源（不冒充 chat.agentSessionId）
    chat.externalSessionId = row.id
    ;(chat as any).externalMirror = true
    chat.agentSessionId = null
    chat.agentSessionSignature = null
    chats.value.unshift(chat)
    currentChatIndex.value = 0
    saveChats()
    externalSessionsOpen.value = false
  } catch (error) {
    externalSessionsError.value = error instanceof Error ? error.message : String(error)
  }
}
// ==================== 外部会话实时镜像（微信继续聊，这里同步显示） ====================
// 导入是一个快照；这里订阅 agent 事件，把**同一来源会话**（externalSessionId）的新消息、
// 工具步骤、运行状态实时写回导入的聊天，达到"在 home 里看着微信那边干活"的效果。
let stopExternalMirror: (() => void) | null = null

const mirrorChatForAgent = (agentId: string): any | undefined => {
  const id = String(agentId || '').trim()
  if (!id) return undefined
  return (chats.value || []).find(
    (chat: any) => String(chat?.externalSessionId || '') === id && chat?.externalMirror !== false,
  )
}

const mirrorAssistantMessage = (chat: any): any => {
  const last = chat.messages?.[chat.messages.length - 1]
  if (last && last.role === 'assistant' && last.__externalMirror && last.streaming) return last
  chat.messages.push({
    role: 'assistant',
    content: '',
    timestamp: Date.now(),
    streaming: true,
    isExecuting: true,
    executionType: 'skill',
    executionUnits: [],
    model: chat.config?.model,
    __externalMirror: true,
    __mirrorStartedAt: Date.now(),
  })
  return chat.messages[chat.messages.length - 1]
}

const handleExternalAgentEvent = (event: any) => {
  const agentId = String(event?.agentId || '')
  const chat = mirrorChatForAgent(agentId)
  if (!chat) return
  const payload = event?.payload && typeof event.payload === 'object' ? event.payload : {}
  const type = String(event?.type || '')
  const strip = (text: unknown): string => String(text || '').split(/\n{1,2}\[渠道：/)[0].trim()
  try {
    switch (type) {
      case 'user/message': {
        const content = strip(payload.content)
        if (!content) break
        chat.messages.push({ role: 'user', content, timestamp: Date.now() })
        break
      }
      case 'agent/turn-start': {
        chat.isGenerating = true
        const message = mirrorAssistantMessage(chat)
        message.__mirrorStartedAt = Date.now()
        if (typeof payload.turn === 'number') message.agentTurn = payload.turn
        break
      }
      case 'agent/step-start': {
        const message = mirrorAssistantMessage(chat)
        if (typeof payload.step === 'number') message.agentStep = payload.step
        break
      }
      case 'assistant/reasoning': {
        const text = String(payload.content || '')
        if (!text) break
        const message = mirrorAssistantMessage(chat)
        message.reasoning = String(message.reasoning || '') + text
        break
      }
      case 'assistant/chunk': {
        const text = String(payload.content || '')
        if (!text) break
        const message = mirrorAssistantMessage(chat)
        message.content = String(message.content || '') + text
        break
      }
      case 'assistant/message': {
        const message = mirrorAssistantMessage(chat)
        const text = String(payload.content || '')
        if (text) message.content = text
        break
      }
      case 'tool/call': {
        const message = mirrorAssistantMessage(chat)
        const units = Array.isArray(message.executionUnits) ? message.executionUnits : []
        message.executionUnits = [
          ...units,
          {
            id: String(payload.callId || `tool-${units.length}`),
            description: String(payload.name || 'tool'),
            args: payload.args,
            status: 'running',
            startTime: Date.now(),
          },
        ]
        break
      }
      case 'tool/result': {
        const message = mirrorAssistantMessage(chat)
        const units = Array.isArray(message.executionUnits) ? message.executionUnits : []
        const id = String(payload.callId || '')
        const index = units.findIndex((unit: any) => String(unit?.id || '') === id)
        if (index >= 0) {
          units[index] = {
            ...units[index],
            status: payload.ok === false ? 'error' : 'success',
            ...(payload.ok === false ? { error: String(payload.error || '工具执行失败') } : { result: payload.value }),
            endTime: Date.now(),
          }
          message.executionUnits = [...units]
        }
        break
      }
      case 'agent/status': {
        if (payload.status === 'error') {
          const message = mirrorAssistantMessage(chat)
          if (!message.content) message.content = '运行出错（详情见微信侧/日志）'
          message.streaming = false
          message.isExecuting = false
          chat.isGenerating = false
          saveChats()
        }
        break
      }
      case 'agent/turn-end':
      case 'turn/end': {
        const message = mirrorAssistantMessage(chat)
        const startedAt = Number(message.__mirrorStartedAt) || 0
        if (startedAt > 0) message.executionTime = Math.max(0, Date.now() - startedAt)
        message.streaming = false
        message.isExecuting = false
        chat.isGenerating = false
        saveChats()
        break
      }
      default:
        break
    }
  } catch {
    /* 镜像失败不能影响主流程 */
  }
}

const ensureExternalMirror = async () => {
  if (stopExternalMirror || !aikmIpcAvailable()) return
  try {
    const { aikmDsh } = await import('@/lib/aikmIpc')
    stopExternalMirror = aikmDsh?.agent?.onEvent?.(handleExternalAgentEvent) ?? null
  } catch {
    stopExternalMirror = null
  }
}

/** 后台任务出现时自动打开右侧栏的「后台任务」页（对齐 DSH 的任务面板）。 */
function autoOpenJobsDock(): void {
  let state = dockState.value
  let tab = state.tabs.find(t => t.kind === 'jobs')
  if (!tab) {
    state = addDockTab(state, 'jobs')
    tab = state.tabs[state.tabs.length - 1]
  }
  if (!tab) return
  state = setDockOpenState(activateDockTab(state, tab.id), true)
  dockState.value = state
  saveChats()
}

let stopJobsWatch: (() => void) | null = null
async function ensureJobsWatch(): Promise<void> {
  if (stopJobsWatch || !aikmIpcAvailable()) return
  try {
    const { aikmDsh } = await import('@/lib/aikmIpc')
    stopJobsWatch = aikmDsh?.jobs?.onEvent?.((ev: any) => {
      if (ev?.type !== 'job/start') return
      // agent 自身的 turn 不作为「后台任务」弹侧栏，避免每个回合都抢面板
      if (ev.job?.kind === 'agent') return
      // 只对当前聊天自己的后台任务自动展开。别的会话的 shell/subagent 在后台跑时，
      // 当前打开的聊天（以及它的右侧栏）必须保持原样，不能“别人的任务跳出来”。
      if (!jobMatchesChat(ev.job, { chatId: currentChat.value?.id, ownerIds: currentChatJobOwners.value })) return
      autoOpenJobsDock()
    }) ?? null
  } catch {
    stopJobsWatch = null
  }
}

onMounted(() => {
  void ensureExternalMirror()
  void ensureJobsWatch()
})
onBeforeUnmount(() => {
  stopExternalMirror?.()
  stopExternalMirror = null
  stopJobsWatch?.()
  stopJobsWatch = null
})

// 持久化当前聊天栏（供应用重启后恢复）。
// ⚠️ **不能加 immediate**：initialized 阶段会先把默认值 0 写进 localStorage，
// 而恢复手在 onMounted 的 loadChatsFromStorage() 里才读——读到的就是被覆盖掉的 0，
// 结果每次重启/刷新都只能打开第一个聊天（网页端与桌面端同样受影响）。
watch(currentChatIndex, (idx) => {
  localStorage.setItem('ai-chats-index', String(idx))
})
/**
 * 输入框内容：**按聊天分别保存**（与 DSH 一致——每个聊天栏管理自己的输入框）。
 *
 * 这里刻意用**本地 ref**而不是直接 computed 到 `chat.draft`：大对话里 `chats` 是深层
 * reactive，如果每敲一个字都写 `chat.draft`，会触发整棵聊天对象和消息区的依赖失效。
 * 现在输入只更新本地 ref；200ms 防抖后（以及切聊天/关闭前）再落回 chat.draft。
 */
const inputText = ref<string>('')
let draftOwnerId = ''
let draftWriteTimer: ReturnType<typeof setTimeout> | null = null
const flushChatDraft = () => {
  if (draftWriteTimer) { clearTimeout(draftWriteTimer); draftWriteTimer = null }
  if (!draftOwnerId) return
  const index = (chats.value || []).findIndex((c: any) => String(c?.id || '') === draftOwnerId)
  if (index >= 0) writeChatDraft(chats.value, index, inputText.value)
}
const readCurrentDraft = (): string => readChatDraft(chats.value, currentChatIndex.value)

// ==================== 输入框自动增高（对齐 DSH 的 composer） ====================
const textInput = ref<HTMLTextAreaElement | null>(null)
/** 用户拖动过的高度作为下限；内容更少时保持用户拖动的大小，内容更多时继续长高 */
const composerManualHeight = ref<number | null>(null)
const COMPOSER_MIN_HEIGHT = 42
const COMPOSER_MAX_HEIGHT = 240

const autoResizeComposer = () => {
  const el = textInput.value
  if (!el) return
  el.style.height = 'auto'
  el.style.overflowY = 'hidden'
  const min = composerManualHeight.value
    ? Math.max(COMPOSER_MIN_HEIGHT, composerManualHeight.value)
    : COMPOSER_MIN_HEIGHT
  el.style.minHeight = `${min}px`
  const natural = Math.max(el.scrollHeight, min)
  const height = Math.min(natural, COMPOSER_MAX_HEIGHT)
  el.style.height = `${height}px`
  el.style.overflowY = natural > COMPOSER_MAX_HEIGHT ? 'auto' : 'hidden'
}

watch(inputText, () => {
  void nextTick(autoResizeComposer)
  if (!draftOwnerId) return
  if (draftWriteTimer) clearTimeout(draftWriteTimer)
  draftWriteTimer = setTimeout(() => {
    draftWriteTimer = null
    const chat = (chats.value || []).find((c: any) => String(c?.id || '') === draftOwnerId)
    if (chat) chat.draft = inputText.value
  }, 200)
})
watch(() => chats.value[currentChatIndex.value]?.id, () => {
  // 切换聊天：先把上一栏的草稿同步落回旧聊天，再载入新聊天草稿。
  flushChatDraft()
  draftOwnerId = String(chats.value[currentChatIndex.value]?.id || '')
  inputText.value = readCurrentDraft()
  composerManualHeight.value = null
  void nextTick(autoResizeComposer)
  const chat = chats.value[currentChatIndex.value]
  if ((chat as any)?._lazy === true) void hydrateChat(chat)
}, { immediate: true })
onMounted(() => { void nextTick(autoResizeComposer) })

// ==================== 右侧栏（DSH 同款 dock）：每个聊天各自一份 ====================
// 与输入框草稿同一套做法：状态挂在 chat 上（chat.dock），随 chats 一起持久化。
// 旧存档没有这个字段时，loadChatsFromStorage 会补上归一化后的默认值（收起 + 文件/终端/浏览器三个标签）。
/** 兜底默认状态（正常路径不会用到：新聊天与旧存档都会在加载时写好 chat.dock） */
const DOCK_FALLBACK_STATE = defaultDockState()
const dockState = computed<ChatDockState>({
  get: () => chats.value[currentChatIndex.value]?.dock ?? DOCK_FALLBACK_STATE,
  set: (value: ChatDockState) => {
    const chat = chats.value[currentChatIndex.value]
    if (chat) chat.dock = value
  },
})

/** 右侧栏组件引用：切 / 关文件标签前问一下未保存内容（见 ChatDock.confirmLeaveActive） */
const chatDockRef = ref<any>(null)
/** 当前文件标签是否允许离开（没有未保存内容 / 用户已保存或选择不保存时返回 true） */
async function dockConfirmLeave(): Promise<boolean> {
  const r = await chatDockRef.value?.confirmLeaveActive?.()
  return r !== false
}

// 切换主面板（主页 → 知识管理等）会卸载整个主页（连带右侧栏文件标签）：
// 注册成全局守卫，App.vue 的 selectPanel 会先问一遍未保存内容。
const unregisterLeaveGuard = store.registerLeaveGuard(dockConfirmLeave)

/**
 * 多窗口模式：右侧栏不再承载「文件标签」（文件一律独立窗口打开，与历史行为一致）。
 * 单窗口模式下全部标签可见；切回单窗口时原来的文件标签恢复。
 */
const dockVisibleTabs = computed(() =>
  store.singleWindowMode ? dockState.value.tabs : dockState.value.tabs.filter((t) => t.kind !== 'file'),
)
/** 过滤后仍然有效的当前标签（当前标签是被隐藏的文件标签时，落到第一个可见标签） */
const dockVisibleActiveTabId = computed(() => {
  const tabs = dockVisibleTabs.value
  const id = dockState.value.activeTabId
  return tabs.some((t) => t.id === id) ? id : tabs[0]?.id
})
/** 当前激活的可见标签（分支视图是否打开由它决定：分支已并入右侧栏标签） */
const activeDockTabView = computed(() =>
  dockVisibleTabs.value.find((t) => t.id === dockVisibleActiveTabId.value),
)
/** 分支树视图是否**正在显示** = 右侧栏展开且当前激活的是 branch 标签（不再单独占一列） */
const showBranchView = computed(() =>
  dockState.value.open && activeDockTabView.value?.kind === 'branch',
)

/** 开关右侧栏（点头部图标） */
const toggleDock = async () => {
  if (!dockState.value.open && !(await dockConfirmLeave())) return
  dockState.value = setDockOpenState(dockState.value, !dockState.value.open)
  saveChats()
}
/** 收起右侧栏（标签条上的收起按钮 / 窄屏返回） */
const closeDock = async () => {
  if (!dockState.value.open) return
  if (!(await dockConfirmLeave())) return
  dockState.value = setDockOpenState(dockState.value, false)
  saveChats()
}
const onDockAddTab = async (kind?: ChatDockTabKind) => {
  if (!(await dockConfirmLeave())) return
  // 「+」不带 kind：先加一张空白新标签页（在页面里选类型，不弹图标下菜单）
  dockState.value = kind ? addDockTab(dockState.value, kind) : addDockPlaceholder(dockState.value)
  saveChats()
  if (kind === 'branch') renderBranchTreeSoon()
}
/** 空白新标签页里选定了类型：把这张页转成对应标签（分支复用唯一的分支标签） */
const onDockConfigureTab = async (id: string, kind: ChatDockTabKind) => {
  if (!(await dockConfirmLeave())) return
  dockState.value = configureDockTab(dockState.value, id, kind)
  saveChats()
  if (kind === 'branch') renderBranchTreeSoon()
}
const onDockCloseTab = async (id: string) => {
  // 只有关掉「当前正在编辑的文件」才需要问未保存；关别的标签不会卸载编辑器
  if (id === dockState.value.activeTabId && !(await dockConfirmLeave())) return
  const closing = dockState.value.tabs.find((t) => t.id === id)
  dockState.value = closeDockTab(dockState.value, id)
  // 右侧栏没有标签页后自动收起（空面板只用在「刚打开右侧栏、还没选类型」时）
  if (!dockState.value.tabs.length) dockState.value = setDockOpenState(dockState.value, false)
  saveChats()
  // 关掉的是文件标签：同时从全局「已打开文件」列表移除（知识管理标签栏共用这份列表）。
  // 别的聊天还开着同一个文件时保留，避免把那边正在看的标签一起关掉。
  if (closing?.kind === 'file' && closing.path) {
    const stillOpen = (chats.value || []).some((c: any) =>
      (c?.dock?.tabs || []).some((t: any) => t?.kind === 'file' && t?.path === closing.path),
    )
    if (!stillOpen) {
      // 有未保存内容时上面已经处理过（只在关当前标签时）；这里直接按路径关闭
      store.closeTabByPath(closing.path)
    }
  }
}
const onDockActivate = async (id: string) => {
  if (id === dockState.value.activeTabId) return
  if (!(await dockConfirmLeave())) return
  dockState.value = activateDockTab(dockState.value, id)
}
/** 新标签页 / 空面板里的「文件」按钮：打开系统文件框，选中后作为 file 标签打开 */
const onDockPickFile = async () => {
  const picked = await getPlatform().dialog.pickFile()
  if (!picked) return
  await onDockOpenFile({ path: String(picked) })
}

/**
 * 任务清单 / 计划是智能体在运行中产出的：第一次出现（或内容更新）时在右侧栏建对应标签页，
 * 面板已收起时自动展开并切过去。用户手动关掉标签后，内容不变就不会再被强行打开。
 */
const ensureAgentDockTab = (kind: 'todos' | 'plan') => {
  const chat: any = currentChat.value
  if (!chat) return
  const hasData = kind === 'todos'
    ? Array.isArray(chat.agentTodos) && chat.agentTodos.length > 0
    : (!!String(chat.agentPlan || '').trim() || !!chat.agentGoal || !!chat.pendingPlanReview)
  if (!hasData) return
  const existing = dockState.value.tabs.find((t) => t.kind === kind)
  if (!existing) {
    dockState.value = addDockTab(dockState.value, kind)
    saveChats()
    return
  }
  // 已有标签但右侧栏被收起：AI 更新时自动打开并切到该标签
  if (!dockState.value.open) {
    dockState.value = setDockOpenState(activateDockTab(dockState.value, existing.id), true)
    saveChats()
  } else if (kind === 'plan' && chat.pendingPlanReview && dockState.value.activeTabId !== existing.id) {
    // 计划待裁决是阻塞态：右侧栏已展开但停在别的标签时，主动切到「目标与计划」
    dockState.value = activateDockTab(dockState.value, existing.id)
    saveChats()
  }
}
/**
 * 文件树里点了文件：在当前右侧栏里以 file 标签打开。
 * 特殊文件（.kb / .task / 本地 .html / 系统打开类）仍走 store 的统一调度，不生成标签。
 */
const onDockOpenFile = async (payload: { path: string; view?: string; label?: string }) => {
  if (!payload?.path) return
  const name = String(payload.label || payload.path).replace(/\\/g, '/').split('/').pop() || payload.path
  const dot = name.lastIndexOf('.')
  const data = {
    path: payload.path,
    label: name,
    type: 'file',
    extension: dot >= 0 ? name.substring(dot).toLowerCase() : '',
  }
  // 多窗口模式：与历史行为一致，右侧栏点文件仍然是独立窗口 / 浮层，不生成文件标签
  if (!store.singleWindowMode) {
    store.openFileByMode({ ...data, ...(payload.view ? { view: payload.view } : {}) })
    return
  }
  if (!(await dockConfirmLeave())) return
  if (store.openSpecialFile(data)) return
  dockState.value = openFileDockTab(dockState.value, payload.path, payload.view)
  saveChats()
}
// 单窗口模式下，store.openFileWindow 在主页会把文件请求转到这里：放进右侧栏的文件标签，
// 而不是再叠一层全屏文件浮层（见 store.openFileWindow / homeOpenFileRequest）。
watch(() => store.homeOpenFileRequest, (req) => {
  if (!req?.payload?.path) return
  void onDockOpenFile({
    path: req.payload.path,
    view: req.payload.view,
    label: req.payload.label,
  })
})

/** 文件标签里切换了视图：写回该标签，切走再回来仍沿用 */
const onDockTabViewChange = (id: string, view: string) => {
  const tab = dockState.value.tabs.find((t) => t.id === id)
  dockState.value = setDockTabView(dockState.value, id, view)
  saveChats()
  // 同步到全局「已打开文件」列表：同一文件在知识管理标签里再打开时沿用最后选的视图
  if (tab?.kind === 'file' && tab.path && typeof store.setFileTabView === 'function') {
    store.setFileTabView(tab.path, view)
  }
}
const onDockResize = (width: number) => {
  dockState.value = setDockWidthState(dockState.value, width)
}
/** 拖宽结束才落盘（拖动过程只改内存，避免每移动一像素写一次 localStorage） */
const onDockResizeEnd = () => {
  saveChats()
  // 分支树的 SVG 是固定尺寸，侧栏变宽/变窄后重画一版
  if (showBranchView.value) renderBranchTreeSoon()
}
/**
 * 右侧栏「浏览器」标签的遮挡判断：网页区是原生视图（永远画在 DOM 之上），
 * 主窗口一出现盖住侧栏的浮层，就必须让它先藏起来，否则浮层会被压在网页下面。
 * （Element Plus 的对话框 / 消息框挂在 body 上，由 BrowserAgentShell 自己观察 body 处理。）
 */
const dockOccluded = computed(() =>
  !!store.settingsOpen
  || !!store.fileWindowOverlay
  || showImagePreview.value
  || wordExportVisible.value
  || contextMenuVisible.value
  || chatNavMenuVisible.value
)
/** 右侧栏「文件」标签的「插入路径」：追加进当前聊天的输入框草稿 */
const insertDockText = (text: string) => {
  const current = inputText.value
  inputText.value = current && !/\s$/.test(current) ? `${current} ${text}` : `${current}${text}`
  void nextTick(() => {
    const el = document.querySelector<HTMLTextAreaElement>('.message-input')
    el?.focus()
    el?.setSelectionRange(el.value.length, el.value.length)
  })
}

// ==================== 工作区（输入框左下角）：**每个聊天各自一份** ====================
// 与 DSH 同一套语义：工作区 = 智能体的工作目录。
// - 每个聊天可以指向不同目录（chat.workspace）；切聊天不会互相改目录，切模块/重启也各自保留；
// - 注入上下文：随 system prompt 写进「当前工作目录（工作区）」并作为 AgentOptions.cwd 交给工具做路径围栏
//   （见 lib/agent/promptContext.assembleAgentSystemPrompt 的 workspace 入参 + useAgentRun 的 cwd）；
// - 右侧栏「文件 / 终端」标签默认定位/开在这里（ChatDock 把 chatWorkspace 传下去）；
// - `store.root`（全局默认工作区）仍然保留：聊天没选过就跟随它，知识管理等「不在聊天里」的界面也继续用它。
const showWorkspacePicker = ref(false)
/** 当前聊天**自己**选的工作区（空串 = 跟随全局默认） */
const chatWorkspaceOwn = computed(() => String(chats.value[currentChatIndex.value]?.workspace || '').trim())
/** 当前聊天是否明确选择「不使用工作区」 */
const noWorkspaceSelected = computed(() => chats.value[currentChatIndex.value]?.noWorkspace === true)
/** 当前聊天实际生效的工作区（自己选过就用自己的，否则用全局默认；明确不使用则为空） */
const chatWorkspacePath = computed(() => readChatWorkspace(chats.value[currentChatIndex.value], store.root))
/** 全局默认工作区（聊天没选过时的兜底） */
const defaultWorkspacePath = computed(() => String(store.root || '').trim())
/** 是否跟随默认（用于浮层里给「跟随默认」打勾） */
const followingDefaultWorkspace = computed(() => !noWorkspaceSelected.value && !chatWorkspaceOwn.value)
/** 可选的路径集合：工作区注册表 + 本聊天的 + 全局默认（去重，保序） */
const workspaceList = computed<string[]>(() => {
  const out: string[] = []
  const push = (p: any) => {
    const v = String(p || '').trim()
    if (v && !out.includes(v)) out.push(v)
  }
  ;(Array.isArray(store.roots) ? store.roots : []).forEach(push)
  push(chatWorkspaceOwn.value)
  push(defaultWorkspacePath.value)
  return out
})
/** 路径末段（展示用） */
const baseNameOf = (p: string): string => {
  const parts = String(p || '').replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.length ? parts[parts.length - 1] : String(p || '')
}
const workspaceLabel = computed(() => {
  if (noWorkspaceSelected.value) return store.locales == 'zh' ? '无工作区' : 'No workspace'
  const p = chatWorkspacePath.value
  if (p) return baseNameOf(p)
  return store.locales == 'zh' ? '选择工作区' : 'Choose workspace'
})
const workspaceChipTitle = computed(() => {
  const zh = store.locales == 'zh'
  if (noWorkspaceSelected.value) {
    return zh
      ? '这个聊天未使用工作区：智能体没有工作目录，文件 / 终端也不会指向默认工作区。点这里可重新选择'
      : 'This chat uses no workspace: the agent has no working directory, and Files / Terminal do not fall back to the default workspace. Click to choose one'
  }
  const own = chatWorkspaceOwn.value
  const eff = chatWorkspacePath.value
  if (!eff) return zh ? '这个聊天还没有工作区：点这里选择（会注入智能体上下文）' : 'No workspace for this chat yet — click to choose (injected into the agent context)'
  const tail = zh
    ? (own ? '（这个聊天专用）' : '（跟随全局默认）')
    : (own ? ' (this chat only)' : ' (following the global default)')
  return (zh ? '这个聊天的工作区（智能体工作目录，会注入上下文）：' : 'This chat’s workspace (agent working directory, injected into context): ') + eff + tail
})
/**
 * 是否显示工作区选择器：只有真正会用到「这个聊天的工作区」的模式才显示。
 * - 智能体 / 技能：chat.workspace 作为工具 cwd 并注入 system prompt（见 useAgentRun / promptContext）；
 * - 普通 / 知识库：没有工具、也没有 cwd —— 对话与检索只把上下文交给模型；
 * - 工作流：节点文件一律走绝对路径，智能体 / 工具节点用的是**全局默认工作区**
 *   （presetOptions → workspaceRoot(store)），同样不读 chat.workspace。
 * 右侧栏「文件 / 终端」仍按 chatWorkspace 定位（未单独选过就跟随全局默认），所以隐藏它不会让
 * 右侧栏失去根目录，只是这些模式下不能按聊天改目录。
 */
const showsWorkspaceChip = computed(() => {
  const mode = currentChat.value?.mode || 'normal'
  return mode !== 'normal' && mode !== 'retrieval' && mode !== 'workflow'
})
const toggleWorkspacePicker = () => {
  const next = !showWorkspacePicker.value
  // 与同一行的其它浮层互斥，避免叠在一起
  closeComposerPanels()
  showWorkspacePicker.value = next
}
/** 把某个路径设为**这个聊天**的工作区（不动全局默认） */
const setChatWorkspace = (path: string) => {
  const chat = chats.value[currentChatIndex.value]
  if (!chat) return
  chat.workspace = String(path || '').trim() || undefined
  chat.noWorkspace = false
  showWorkspacePicker.value = false
  saveChats()
}
/**
 * 把路径登记进「工作区列表」（供所有聊天选用），但**不改变全局默认工作区**。
 * store.addRoot 会把全局当前项也切过去，而「当前工作区」现在是每个聊天自己的，
 * 所以这里登记完再把全局默认改回原来的值。
 */
const registerWorkspacePath = (path: string) => {
  if (!path || (store.roots || []).includes(path)) return
  const prev = String(store.root || '').trim()
  store.addRoot(path)
  if (prev && prev !== path) store.setActiveRoot(prev)
}
const pickWorkspace = (path: string) => {
  if (!path) return
  registerWorkspacePath(path)
  setChatWorkspace(path)
  const zh = store.locales == 'zh'
  ElMessage.success(zh ? `这个聊天的工作区已切换为：${baseNameOf(path)}` : `Workspace for this chat: ${baseNameOf(path)}`)
}
const followDefaultWorkspace = () => {
  setChatWorkspace('')
  const zh = store.locales == 'zh'
  ElMessage.success(zh ? '已改为跟随全局默认工作区' : 'Following the global default workspace')
}
/** 智能体对话：明确不使用工作区（不回落全局默认；工具 cwd 为空） */
const useNoWorkspace = () => {
  const chat = chats.value[currentChatIndex.value]
  if (!chat) return
  chat.workspace = undefined
  chat.noWorkspace = true
  showWorkspacePicker.value = false
  saveChats()
  const zh = store.locales == 'zh'
  ElMessage.success(zh ? '这个聊天已设为不使用工作区' : 'This chat now uses no workspace')
}
const addWorkspaceFromDialog = async () => {
  showWorkspacePicker.value = false
  try {
    const dir = await getPlatform().dialog.pickDirectory()
    if (!dir) return
    const isNew = !(store.roots || []).includes(dir)
    registerWorkspacePath(dir)
    setChatWorkspace(dir) // 打开文件夹的意图就是「这个聊天在这里干活」
    if (isNew) ElMessage.success(store.locales == 'zh' ? '已添加工作区' : 'Workspace added')
  } catch { /* 取消 / 当前环境不支持原生选择框：忽略 */ }
}
const removeWorkspacePath = (path: string) => {
  store.removeRoot(path)
}

// ==================== 聊天列表排列方式（顺序 / 按工作区分组）与排序 ====================
/** 排列方式的持久化键（全局偏好：与具体聊天无关） */
const CHAT_ORDER_KEY = 'ai-chats-order'
const chatOrderMode = ref<'sequence' | 'workspace'>(readChatOrderMode())
function readChatOrderMode(): 'sequence' | 'workspace' {
  try {
    return localStorage.getItem(CHAT_ORDER_KEY) === 'workspace' ? 'workspace' : 'sequence'
  } catch { return 'sequence' }
}
watch(chatOrderMode, (v) => {
  try { localStorage.setItem(CHAT_ORDER_KEY, v) } catch { /* 隐私模式等忽略 */ }
})

// ==================== 工作区分组折叠 ====================
/** 已折叠的工作区分组（按工作区绝对路径记录，跨重启保留） */
const CHAT_WS_COLLAPSED_KEY = 'ai-chats-ws-collapsed'
function readCollapsedWorkspaces(): Set<string> {
  try {
    const raw = localStorage.getItem(CHAT_WS_COLLAPSED_KEY)
    const arr = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(arr) ? arr.map((x: any) => String(x)) : [])
  } catch { return new Set() }
}
const collapsedWorkspaces = ref<Set<string>>(readCollapsedWorkspaces())
watch(collapsedWorkspaces, (v) => {
  try { localStorage.setItem(CHAT_WS_COLLAPSED_KEY, JSON.stringify([...v])) } catch { /* 忽略 */ }
}, { deep: true })
/** 点击分组头：折叠/展开该工作区下的会话 */
const toggleWorkspaceCollapsed = (workspace?: string) => {
  if (!workspace) return
  const next = new Set(collapsedWorkspaces.value)
  if (next.has(workspace)) next.delete(workspace)
  else next.add(workspace)
  collapsedWorkspaces.value = next
}

/**
 * 排序方式（全局偏好，默认「最后生成时间」）：
 * - last：最后生成时间倒序（最近有消息的排前面）；
 * - created：创建时间倒序；
 * - manual：用户拖动过聊天行后的自定义顺序（菜单里只作为当前状态展示，不在两个排序选项里）。
 */
type ChatSortMode = 'last' | 'manual'
const CHAT_SORT_KEY = 'ai-chats-sort'
const chatSortMode = ref<ChatSortMode>(readChatSortMode())
/** 工作区分组顺序（拖动分组头调整；空 = 回退到 store.roots） */
const CHAT_WORKSPACE_ORDER_KEY = 'ai-chat-workspace-order'
const workspaceGroupOrder = ref<string[]>(readWorkspaceGroupOrder())
function readWorkspaceGroupOrder(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(CHAT_WORKSPACE_ORDER_KEY) || '[]')
    return Array.isArray(raw) ? raw.map(String).filter(Boolean) : []
  } catch { return [] }
}
const draggingWorkspace = ref('')
const nativeDraggingChatId = ref('')
const onChatNativeDragStart = (id: string, e: DragEvent) => {
  nativeDraggingChatId.value = String(id)
  try { e.dataTransfer?.setData('text/plain', String(id)) } catch { /* 忽略 */ }
}
const onChatNativeDrop = (targetId: string) => {
  const from = nativeDraggingChatId.value
  nativeDraggingChatId.value = ''
  const target = chats.value.find((c) => String(c.id) === String(targetId))
  const dragged = chats.value.find((c) => String(c.id) === from)
  if (!from || !target || !dragged || from === String(targetId)) return
  const targetWorkspace = readChatWorkspace(target, store.root)
  if (targetWorkspace && readChatWorkspace(dragged, store.root) !== targetWorkspace) {
    dragged.workspace = targetWorkspace
    dragged.noWorkspace = false
  }
  const ids = chatListEntries.value.map((entry) => String(entry.chat.id)).filter((id) => id !== from)
  const at = ids.indexOf(String(targetId))
  if (at >= 0) ids.splice(at, 0, from)
  else ids.push(from)
  applyChatIdsOrder(ids)
  saveChats()
}
const onWorkspaceDragStart = (workspace: string, e: DragEvent) => {
  if (!workspace) return
  draggingWorkspace.value = workspace
  try { e.dataTransfer?.setData('text/plain', workspace) } catch { /* 忽略 */ }
}
const onWorkspaceDrop = (target: string) => {
  const from = draggingWorkspace.value
  draggingWorkspace.value = ''
  if (!from || !target || from === target) return
  const currentGroups = chatListEntries.value.map((e) => e.head?.workspace).filter(Boolean) as string[]
  const base = (workspaceGroupOrder.value.length ? [...workspaceGroupOrder.value] : [...(store.roots || [])])
  const fi = base.indexOf(from)
  const ti = base.indexOf(target)
  if (fi < 0 || ti < 0) {
    const cfi = currentGroups.indexOf(from)
    const cti = currentGroups.indexOf(target)
    if (cfi < 0 || cti < 0) return
    currentGroups.splice(cfi, 1)
    currentGroups.splice(cti, 0, from)
    workspaceGroupOrder.value = currentGroups
    try { localStorage.setItem(CHAT_WORKSPACE_ORDER_KEY, JSON.stringify(currentGroups)) } catch { /* 忽略 */ }
    return
  }
  base.splice(fi, 1)
  base.splice(ti, 0, from)
  workspaceGroupOrder.value = base
  try { localStorage.setItem(CHAT_WORKSPACE_ORDER_KEY, JSON.stringify(base)) } catch { /* 忽略 */ }
}
function readChatSortMode(): ChatSortMode {
  try {
    const v = localStorage.getItem(CHAT_SORT_KEY)
    // 旧版本还有 created；现在只保留「最近更新」和「手动排序」
    return v === 'manual' ? 'manual' : 'last'
  } catch { return 'last' }
}
watch(chatSortMode, (v) => {
  try { localStorage.setItem(CHAT_SORT_KEY, v) } catch { /* 隐私模式等忽略 */ }
})

/** 聊天列表（消息导航栏）右键菜单状态：排列方式 + 排序；在聊天行上右键时额外记住该行索引（菜单里带删除） */
const chatNavMenuVisible = ref(false)
const chatNavMenuPos = ref({ x: 0, y: 0 })
/** 菜单根节点：打开后量一次真实尺寸再决定「向下展开还是向上翻」 */
const chatNavMenuRef = ref<HTMLElement | null>(null)
const chatNavMenuChatIndex = ref<number | null>(null)
/** 当前展开的二级子菜单（悬停 / 点击一级项展开；null = 收起） */
const chatNavSubmenu = ref<null | 'order' | 'sort' | 'view'>(null)
/** 子菜单是否向左展开（右键位置靠窗口右边时，避免子菜单超出视口） */
const chatNavSubmenuFlip = ref(false)
/** 右键菜单里当前右键的那条聊天（用于「归档 / 取消归档」的状态与文案） */
const chatNavMenuChat = computed<Chat | undefined>(() =>
  chatNavMenuChatIndex.value === null ? undefined : chats.value[chatNavMenuChatIndex.value])
const hideChatNavMenu = () => {
  chatNavMenuVisible.value = false
  chatNavMenuChatIndex.value = null
  chatNavSubmenu.value = null
  wsMenuWorkspace.value = ''
}

// ==================== 工作区分组右键（复用聊天列表右键菜单） ====================
/** 当前右键的工作区（为空 = 普通聊天列表右键，不显示「在文件夹中显示」） */
const wsMenuWorkspace = ref('')
/** 在系统文件管理器中定位工作区文件夹 */
const revealWorkspaceInFolder = async () => {
  const dir = wsMenuWorkspace.value
  hideChatNavMenu()
  if (!dir) return
  try {
    const ok = await getPlatform().shell.revealInFolder(dir)
    if (ok) return
    const res = await getPlatform().shell.openWithSystemApp(dir)
    if (!res?.success) ElMessage.warning(store.locales == 'zh' ? `打开文件夹失败：${res?.error || dir}` : `Failed to open folder: ${res?.error || dir}`)
  } catch (e: any) {
    ElMessage.warning((store.locales == 'zh' ? '打开文件夹失败：' : 'Failed to open folder: ') + (e?.message || e))
  }
}
/** 菜单打开时刻：吸附定位后菜单会「跳」一下，跳变瞬间产生的 mouseleave 不能当成用户移开 */
let chatNavMenuOpenedAt = 0
/** 鼠标离开菜单主体：刚打开 250ms 内忽略（避免定位跳变把菜单立刻关掉） */
const onChatNavMenuMouseLeave = () => {
  if (Date.now() - chatNavMenuOpenedAt < 250) return
  hideChatNavMenu()
}
/** 一级项当前值（显示在右端，减少必须点开二级菜单才能确认状态的次数） */
const chatOrderModeLabel = computed(() => chatOrderMode.value === 'sequence'
  ? (store.locales == 'zh' ? '顺序' : 'Sequence')
  : (store.locales == 'zh' ? '按工作区' : 'By workspace'))
const chatSortModeLabel = computed(() =>
  chatSortMode.value === 'manual'
    ? (store.locales == 'zh' ? '手动排序' : 'Manual')
    : (store.locales == 'zh' ? '最近更新' : 'Recently updated'),
)
/** 「显示」一级项当前值 */
const chatNavViewLabel = computed(() => store.locales == 'zh'
  ? (store.UI.showArchivedChats ? '含已归档' : '不含归档')
  : (store.UI.showArchivedChats ? 'Archived shown' : 'Archived hidden'))

/**
 * 「最后生成时间」：最后一条消息的时间。
 * 助手消息在开始生成时就会写入 timestamp（占位消息），所以它同时代表最近一次生成活动；
 * 空聊天退回创建时间，保证排序键始终有值。
 */
function chatLastGeneratedAt(chat: Chat): number {
  const msgs = chat.messages || []
  for (let i = msgs.length - 1; i >= 0; i--) {
    const t = Number(msgs[i]?.timestamp) || 0
    if (t) return t
  }
  // 懒加载聊天没有正文：用索引里的 lastMessageAt，避免侧栏排序全部退回创建时间
  return Number((chat as any)._lastMessageAt) || Number(chat.createdAt) || 0
}

/** 按当前排序偏好排（新的在前）；manual 保持 chats 数组原顺序（拖动结果） */
function sortByChatMode<T extends { chat: Chat }>(items: T[]): T[] {
  const mode = chatSortMode.value
  if (mode === 'manual') return items
  // 最近更新：最后一条消息时间倒序（同一时间戳保持数组相对顺序）
  return [...items].sort((a, b) => chatLastGeneratedAt(b.chat) - chatLastGeneratedAt(a.chat))
}

const setChatOrderMode = (mode: 'sequence' | 'workspace') => {
  chatOrderMode.value = mode
  hideChatNavMenu()
}
const setChatSortMode = (mode: 'last' | 'manual') => {
  chatSortMode.value = mode
  hideChatNavMenu()
}

/**
 * 侧边栏渲染用的条目表（也是 draggable 的 v-model）：
 * - 先按当前排序偏好排（最后生成时间 / 创建时间 / 自定义顺序）；
 * - 顺序模式：排好的聊天行，拖动后会切到「自定义顺序」；
 * - 分组模式：按工作区排好序（组内保持排序结果），并在**每组第一条**上挂一个 `head`（分组头信息）；
 *   此模式下禁用拖动（跨组拖动语义不清），所以条目表不会被写回。
 *
 * ⚠️ 每个条目都必须永远带 `chat` 与 `originalIndex`（行模板直接读它们），
 * 且 **#item 插槽根上只能有这一个元素**（vuedraggable 的硬要求）。
 */
interface ChatListEntry {
  /** draggable 的 item-key 用（聊天 id 的字符串形式） */
  key: string
  chat: Chat
  originalIndex: number
  /** 分组头信息（仅分组模式、且仅每组第一条有） */
  head?: { workspace: string; label: string; noWorkspace?: boolean; mcpGroup?: boolean; externalGroup?: boolean; runningCount?: number; totalCount?: number }
  /** 该工作区分组是否已折叠（分组头可见、会话隐藏） */
  collapsed?: boolean
}

/** 无工作区分组的虚拟 key（只用于折叠状态，不会被当成真实路径）。 */
const NO_WORKSPACE_GROUP = '__no_workspace__'
/** MCP 外部运行会话的虚拟分组（只用于折叠状态，不会被当成工作区路径）。 */
const MCP_GROUP_KEY = '__mcp_sessions__'
/** 外部导入（微信等）会话的虚拟分组。 */
const EXTERNAL_GROUP_KEY = '__external_sessions__'

/**
 * MCP 运行状态表：Home 左侧的“正在运行”不能直接用 chat.isGenerating 统计，
 * 因为 agent_start 在 queued 阶段也会把新会话写成 isGenerating=true。
 * 只有 Host 状态表里真正处于 running 的会话才计入；queued 单独排队，不冒充运行中。
 */
const mcpRunStatusTable = ref<Record<string, { status?: string }>>({})
const mcpRunStatusReady = ref(false)
let mcpRunStatusTimer: ReturnType<typeof setInterval> | null = null
const refreshMcpRunStatus = async () => {
  try {
    const table = await mcpManager.getAgentStatusTable()
    mcpRunStatusTable.value = table && typeof table === 'object' ? table : {}
    mcpRunStatusReady.value = true
  } catch {
    // 旧主进程未提供状态表时保留 isGenerating 兜底，不能把运行中误判成空闲。
    mcpRunStatusReady.value = false
  }
}
const isMcpChatRunning = (chat: any): boolean => {
  if (!mcpRunStatusReady.value) return chat?.isGenerating === true
  return mcpRunStatusTable.value[String(chat?.id || '')]?.status === 'running'
}
onMounted(() => {
  void refreshMcpRunStatus()
  mcpRunStatusTimer = setInterval(() => { void refreshMcpRunStatus() }, 2000)
})
onBeforeUnmount(() => {
  if (mcpRunStatusTimer) clearInterval(mcpRunStatusTimer)
  mcpRunStatusTimer = null
})

const chatListEntries = computed<ChatListEntry[]>({
  get: () => {
    // 先按当前排序偏好排，再决定是顺序展示还是按工作区分组（组内同样是排好的顺序）
    const flat = sortByChatMode(
      chats.value
        .map((chat, idx) => ({ chat, originalIndex: idx }))
        .filter((it) => !it.chat.parentId)
        // 已归档的聊天默认隐藏（对齐 DSH 的归档筛选）；切换显示不改动排序与保存位置
        .filter((it) => store.UI.showArchivedChats === true || !it.chat.archived),
    )
    const asEntry = (it: { chat: Chat; originalIndex: number }): ChatListEntry =>
      ({ key: String(it.chat.id), chat: it.chat, originalIndex: it.originalIndex })

    if (chatOrderMode.value === 'sequence') return flat.map(asEntry)

    // 分组模式：搜索时先筛掉不匹配的聊天，空分组自然消失
    const visible = searchQuery.value.trim() ? flat.filter((it) => isChatMatched(it.chat)) : flat
    // MCP 外部运行单独成组，不再散落在各工作区 / 无工作区里。
    const mcpItems = visible.filter((it) => it.chat.mcpOrigin === true)
    // 插件（如微信）导入的外部会话也单独成组，避免混进工作区列表。
    const externalItems = visible.filter((it) => it.chat.mcpOrigin !== true && !!(it.chat as any).externalSessionId)
    const workspaceItems = visible.filter((it) => it.chat.mcpOrigin !== true && !(it.chat as any).externalSessionId)
    const groups = groupByWorkspace(
      workspaceItems,
      (it) => readChatWorkspace(it.chat, store.root),
      {
        emptyLabel: store.locales == 'zh' ? '未选择工作区' : 'No workspace',
        order: workspaceGroupOrder.value.length ? workspaceGroupOrder.value : (Array.isArray(store.roots) ? store.roots : []),
        // 无工作区的聊天放在左侧列表最上面，且不显示分组标题（它们没有归属工作区）
        emptyFirst: true,
      },
    )
    const out: ChatListEntry[] = []
    if (mcpItems.length) {
      const mcpCollapsed = collapsedWorkspaces.value.has(MCP_GROUP_KEY)
      mcpItems.forEach((it, i) => {
        out.push({
          ...asEntry(it),
          head: i === 0 ? {
            workspace: MCP_GROUP_KEY,
            label: 'MCP',
            mcpGroup: true,
            runningCount: mcpItems.filter((x) => isMcpChatRunning(x.chat)).length,
            totalCount: mcpItems.length,
          } : undefined,
          collapsed: mcpCollapsed,
        })
      })
    }
    if (externalItems.length) {
      const externalCollapsed = collapsedWorkspaces.value.has(EXTERNAL_GROUP_KEY)
      externalItems.forEach((it, i) => {
        out.push({
          ...asEntry(it),
          head: i === 0 ? {
            workspace: EXTERNAL_GROUP_KEY,
            label: store.locales == 'zh' ? '微信' : 'WeChat',
            externalGroup: true,
            runningCount: externalItems.filter((x) => (x.chat as any).isGenerating === true).length,
            totalCount: externalItems.length,
          } : undefined,
          collapsed: externalCollapsed,
        })
      })
    }
    for (const g of groups) {
      // 无工作区的聊天也作为一个可折叠分组；用虚拟 key 存折叠状态，绝不传给工作区选择器。
      const groupKey = g.workspace || NO_WORKSPACE_GROUP
      const isCollapsed = collapsedWorkspaces.value.has(groupKey)
      g.items.forEach((it, i) => {
        out.push({
          ...asEntry(it),
          head: i === 0 ? {
            workspace: groupKey,
            label: g.label,
            noWorkspace: !g.workspace,
            runningCount: g.items.filter((x) => x.chat.isGenerating === true).length,
            totalCount: g.items.length,
          } : undefined,
          collapsed: isCollapsed,
        })
      })
    }
    return out
  },
  set: (list) => {
    // 只有顺序模式会写回（分组模式已禁用拖动）；条目表与 rootChats 形状一致，直接交给它排序
    const sameOrder =
      list.length === chatListEntries.value.length &&
      list.every((e, i) => e.key === chatListEntries.value[i]?.key)
    if (sameOrder) return
    // 用户手动拖动即视为「自定义顺序」：否则下一次按「最后生成时间」重排会把刚拖好的位置冲掉
    if (chatSortMode.value !== 'manual') chatSortMode.value = 'manual'
    // 已归档且当前不可见的根聊天：**保留它们在根序列里的槽位**（对齐 DSH：归档筛选只影响显示，
    // 不改变保存的位置）。否则一次拖动会把它们全部挤到末尾，取消显示后顺序就乱了。
    const hiddenIds = new Set(
      chats.value
        .filter((c) => !c.parentId && c.archived && store.UI.showArchivedChats !== true)
        .map((c) => String(c.id)),
    )
    const queue = list.map((e) => e.chat)
    let qi = 0
    const nextRoots: Chat[] = []
    for (const c of chats.value) {
      if (c.parentId) continue
      if (hiddenIds.has(String(c.id))) {
        nextRoots.push(c) // 隐藏项占自己的槽位，不参与重排
        continue
      }
      nextRoots.push(queue[qi++] || c)
    }
    while (qi < queue.length) nextRoots.push(queue[qi++])
    rootChats.value = nextRoots.map((chat) => ({ chat, originalIndex: chats.value.indexOf(chat) }))
  },
})

/** 把拖拽后的聊天 id 顺序写回根聊天序列（保留归档隐藏项槽位） */
const applyChatIdsOrder = (ids: string[]) => {
  const byId = new Map(chats.value.map((chat) => [String(chat.id), chat]))
  const queue = ids.map((id) => byId.get(String(id))).filter(Boolean) as Chat[]
  if (!queue.length) return
  if (chatSortMode.value !== 'manual') chatSortMode.value = 'manual'
  const hiddenIds = new Set(
    chats.value
      .filter((c) => !c.parentId && c.archived && store.UI.showArchivedChats !== true)
      .map((c) => String(c.id)),
  )
  let qi = 0
  const nextRoots: Chat[] = []
  for (const c of chats.value) {
    if (c.parentId) continue
    if (hiddenIds.has(String(c.id))) { nextRoots.push(c); continue }
    nextRoots.push(queue[qi++] || c)
  }
  while (qi < queue.length) nextRoots.push(queue[qi++])
  rootChats.value = nextRoots.map((chat) => ({ chat, originalIndex: chats.value.indexOf(chat) }))
}

/**
 * vuedraggable 在分组模式下会移动 DOM，但 computed setter 在“分组头 + 条目”混合表里
 * 可能被 vuedraggable 的本地快照覆盖。这里在拖拽结束后直接按 DOM 顺序写回一次，
 * 保证分组模式下也能真正调整顺序。
 */
const onChatListDragEnd = (event?: any) => {
  void nextTick(() => {
    // 跨工作区拖动：把被拖动的聊天归到目标分组（vuedraggable 只移动 DOM，不改变 workspace）
    const moved = event?.item as HTMLElement | undefined
    const chatId = String(moved?.querySelector<HTMLElement>('.chat-item[data-chat-id]')?.dataset.chatId || '')
    if (chatId && moved) {
      let node = moved.previousElementSibling as HTMLElement | null
      let targetWorkspace = ''
      while (node) {
        const head = node.classList.contains('chat-group-head')
          ? node
          : node.querySelector<HTMLElement>('.chat-group-head')
        if (head) {
          targetWorkspace = String(head.dataset.workspace || '')
          break
        }
        node = node.previousElementSibling as HTMLElement | null
      }
      const chat = chats.value.find((c) => String(c.id) === chatId)
      if (chat && targetWorkspace && readChatWorkspace(chat, store.root) !== targetWorkspace) {
        chat.workspace = targetWorkspace
        chat.noWorkspace = false
        saveChats()
      }
    }
    const nodes = Array.from(document.querySelectorAll<HTMLElement>('.chat-list .chat-row-wrap .chat-item[data-chat-id]'))
    const ids = nodes.map((el) => String(el.dataset.chatId || '')).filter(Boolean)
    if (ids.length) applyChatIdsOrder(ids)
  })
}

const showSidebar = ref(false)  // 聊天列表侧边栏：初始不显示，由聊天标题左侧的 fa-bars 开关展开
// 手机模式（细长窗口「高宽比 > 16:9，典型如安卓竖屏」或窗口宽度过窄）：聊天列表与对话区不再并排，
// 而是各自占满整屏互相切换——进入主页先看到整屏聊天列表，点某条对话进入整屏对话，对话区左上角
// fa-bars 再回到列表（见样式 .narrow）。侧栏宽度固定 220px（--chat-sidebar-w）：窗口变窄不再把它
// 压到 150px，而是直接切进这套整屏做法（原来的 150px 一档已去掉）。
const isTallLayout = useTallLayout()
/** 手机模式的宽度阈值：窗口宽度不超过它即整屏切换。
    比样式里 @media (max-width: 768px) 断点更窄——640~768px 仍保留左右分栏（侧栏固定 220px），
    媒体查询里的窄屏字号微调照旧生效，只是不再触发手机模式 */
const MOBILE_MAX_WIDTH = 640
const isMobileWidth = ref(false)
const syncMobileWidth = (): void => {
  if (typeof window === 'undefined') return
  isMobileWidth.value = window.innerWidth <= MOBILE_MAX_WIDTH
}
const isNarrowLayout = computed(() => isTallLayout.value || isMobileWidth.value)

onMounted(() => {
  if (typeof window === 'undefined') return
  window.addEventListener('resize', syncMobileWidth)
  // 模型面板是 teleport 到 body 的 fixed 面板：窗口缩放后要跟着按钮重新落位
  window.addEventListener('resize', onWindowResizeForModelPicker)
  syncMobileWidth()
})
onBeforeUnmount(() => {
  unregisterLeaveGuard?.()
  if (typeof window === 'undefined') return
  window.removeEventListener('resize', syncMobileWidth)
  window.removeEventListener('resize', onWindowResizeForModelPicker)
  if (modelPickerRepositionRaf) { cancelAnimationFrame(modelPickerRepositionRaf); modelPickerRepositionRaf = 0 }
})

// ==================== 安卓返回手势（本模块内的界面栈） ====================
// 见文件后段 `useBackLayer('home', …)`：细长窗口下主页是「整屏聊天列表 ⇄ 整屏对话」两屏，
// 属于本模块自己的状态，因此由这里向系统返回手势声明「能否回退 / 怎么回退」。

// 聊天列表搜索
const searchActive = ref(false)
const searchQuery = ref('')
// 列表搜索会匹配消息正文：用户真的输入关键词时才补齐所有懒加载聊天
watch(searchQuery, (value) => {
  if (String(value || '').trim()) void hydrateAllChats()
})

/** 打开搜索框并聚焦 */
const openSearch = () => {
  searchActive.value = true
  nextTick(() => {
    document.querySelector<HTMLInputElement>('.chat-search-input')?.focus()
  })
}

/** 关闭搜索框并清空关键词 */
const closeSearch = () => {
  searchActive.value = false
  searchQuery.value = ''
}

/** 顶部新建聊天：关闭搜索后新建 */
const onToolbarNewChat = () => {
  searchActive.value = false
  searchQuery.value = ''
  createNewChat()
}

/** 聊天列表搜索匹配：标题 / 消息内容 / 模型名 / 模式名 */
const isChatMatched = (chat: Chat): boolean => {
  const q = searchQuery.value.trim().toLowerCase()
  if (!q) return true
  const text = [
    chat.title,
    chat.config.model,
    ...(chat.messages || []).map(m => m.content)
  ].filter(Boolean).join('\n').toLowerCase()
  return text.includes(q)
}
const showBranchTitles = ref(false)  // 分支树是否显示标题文字
const isTTSSpeaking = ref(false)
const autoScrollEnabled = ref(true)

const isUserScrolling = ref(false)
const scrollTimeout = ref<NodeJS.Timeout | null>(null)
const messageContainer = ref<HTMLElement | null>(null)
/** 输入区控件行：按实际可用宽度决定「文字 + 图标」还是「只显示图标」 */
const composerControlsRef = ref<HTMLElement | null>(null)
const composerControlsIconOnly = ref(false)
let composerControlsObserver: ResizeObserver | null = null
let composerControlsMutations: MutationObserver | null = null
let composerControlsFrame = 0
const showKbDetails = ref<Record<number, boolean>>({})

// 文件/图片上传相关状态
const currentUploads = ref<UploadItem[]>([])
const fileInput = ref<HTMLInputElement | null>(null)
// 浏览器模式知识库退化为上传文件的隐藏文件输入
const kbFileInput = ref<HTMLInputElement | null>(null)
// 浏览器模式：共享知识库（主机目录）选择浮层
const showSharedKbPicker = ref(false)
const sharedKbList = ref<{ name: string; size: number; mtime: number }[]>([])
const sharedKbLoading = ref(false)
const showImagePreview = ref(false)
const previewImageSrc = ref<string>('')
const previewImageData = ref<string | Uint8Array | ArrayBuffer>('')

// Mermaid 查看（复用共享组件 MermaidViewer：放大/平移/导出/适应窗口）
const mermaidViewerRef = ref<InstanceType<typeof MermaidViewer> | null>(null)
const openMermaidModal = (source: string) => { mermaidViewerRef.value?.open({ source }) }

// 状态变量
const retrievalStats = ref<RetrievalStats | null>(null)

// 打开联网搜索结果对应的网页
const openWebResult = (result: any) => {
  if (!result?.url) return
  // Electron 主进程通过 setWindowOpenHandler 拦截并调用 shell.openExternal 打开外部浏览器
  window.open(result.url, '_blank')
}

// 网页标题缓存，避免重复请求
const webTitleCache = new Map<string, string>()

// 后台获取联网搜索结果对应的真实网页标题（通过 Electron 主进程 IPC，浏览器环境自动跳过）
const enrichWebSearchTitles = async (results: any[]) => {
  if (!results || results.length === 0) return
  for (const r of results) {
    if (!r?.url) continue
    if (r.title && r.title !== r.url) continue // 已有真实标题，跳过
    if (webTitleCache.has(r.url)) {
      r.title = webTitleCache.get(r.url) || r.title
      continue
    }
    if (hasCapability('host.netFetch')) {
      getPlatform().host.web.fetchTitle(r.url)
        .then((title: string) => {
          if (title) {
            webTitleCache.set(r.url, title)
            r.title = title
          }
        })
        .catch(() => {})
    }
  }
}

// 获取联网搜索结果的显示标题：有真实标题用标题，否则从 URL 推导友好的显示名
const getWebSearchTitle = (r: any, index: number): string => {
  if (r.title && r.title !== r.url) return r.title
  if (r.url) {
    try {
      const u = new URL(r.url)
      const host = u.hostname.replace(/^www\./, '')
      const pathPart = u.pathname.split('/').filter(Boolean).pop()
      // 去掉常见文件扩展名/片段，让标题更友好
      const label = pathPart ? `${host}/${pathPart}` : host
      return decodeURIComponent(label).slice(0, 60)
    } catch (e) {
      return r.url
    }
  }
  return `#${index + 1}`
}

// 连接测试状态
// 连接测试状态（connectionTestStatus/Icon/Class/Timeout）已由 useChatModels 提供（见文末接线）

// 工作流相关状态
const workflowError = workflowErrorRef

// 右键菜单状态
const contextMenuVisible = ref(false)
const contextMenuPos = ref({ x: 0, y: 0 })
const contextMenuTargetIndex = ref<number | null>(null)
const isInputContextMenu = ref(false)
/** 右键「压缩上下文」进行中（避免重复触发） */
const compactingContext = ref(false)
/** 右键打开菜单时保存的用户选中文字 */
const contextMenuSelectedText = ref('')

// 分支树右键菜单状态
const branchContextMenuVisible = ref(false)
const branchContextMenuPos = ref({ x: 0, y: 0 })
const branchContextMenuNode = ref<any>(null)
const branchContextMenuRef = ref<HTMLElement | null>(null)

const hideContextMenu = () => {
  contextMenuVisible.value = false
  contextMenuTargetIndex.value = null
  isInputContextMenu.value = false
  contextMenuSelectedText.value = ''
}

/**
 * 聊天列表（消息导航栏）右键：工具栏、列表空白处、聊天行都能打开「消息排列 + 排序」菜单。
 * 在聊天行上右键时传入该行索引，菜单底部会多一项「删除聊天」；输入框保留系统粘贴菜单。
 */
/** 右键分组菜单作用到的会话（只统计根会话；MCP 组独立于工作区）。 */
const chatNavMenuGroupChats = computed(() => {
  const key = String(wsMenuWorkspace.value || '')
  if (!key || chatNavMenuChatIndex.value !== null) return []
  const roots = (chats.value || []).filter((c: any) => c && !c.parentId)
  if (key === MCP_GROUP_KEY) return roots.filter((c: any) => c.mcpOrigin === true)
  if (key === EXTERNAL_GROUP_KEY) return roots.filter((c: any) => c.mcpOrigin !== true && !!c.externalSessionId)
  if (key === NO_WORKSPACE_GROUP) {
    return roots.filter((c: any) => c.mcpOrigin !== true && !c.externalSessionId && !readChatWorkspace(c, store.root))
  }
  return roots.filter((c: any) => c.mcpOrigin !== true && !c.externalSessionId && readChatWorkspace(c, store.root) === key)
})

const onChatNavContextMenu = (e: MouseEvent, chatIndex: number | null = null, workspace = '') => {
  const target = e.target as HTMLElement | null
  if (!target) return
  if (chatIndex === null && target.closest('input, textarea, [contenteditable="true"]')) return
  e.preventDefault()
  hideContextMenu()
  branchContextMenuVisible.value = false
  chatNavMenuChatIndex.value = chatIndex
  // 只有右键分组头时才显示「在文件夹中显示」；右键聊天行/空白处不显示
  wsMenuWorkspace.value = chatIndex === null ? String(workspace || '') : ''
  chatNavSubmenu.value = null
  // 子菜单默认向右展开；右键位置靠近窗口右边（放不下 210px 子菜单）时改为向左
  chatNavSubmenuFlip.value = e.clientX > Math.max(8, window.innerWidth - 460)
  // 先按鼠标位置放（保持「菜单贴着指针」的手感），打开后再量真实高度决定是否向上翻。
  // 旧实现用固定常量 260 夹取 y：窗口不高时会被硬拽到很上面，看起来就像「菜单只会出现在上面」。
  const anchorX = Math.min(e.clientX, Math.max(8, window.innerWidth - 240))
  const anchorY = Math.min(e.clientY, Math.max(8, window.innerHeight - 40))
  chatNavMenuPos.value = { x: anchorX, y: anchorY }
  chatNavMenuOpenedAt = Date.now()
  chatNavMenuVisible.value = true
  void nextTick(() => {
    const el = chatNavMenuRef.value
    if (!el) return
    const margin = 8
    const rect = el.getBoundingClientRect()
    const width = rect.width || el.offsetWidth || 200
    const height = rect.height || el.offsetHeight || 240
    // 放不下就向指针的另一侧翻（右下角右键 → 菜单向上、向左展开），再兜底夹进视口
    let x = e.clientX
    let y = e.clientY
    if (x + width > window.innerWidth - margin) x = e.clientX - width
    if (y + height > window.innerHeight - margin) y = e.clientY - height
    chatNavMenuPos.value = {
      x: Math.max(margin, Math.min(x, Math.max(margin, window.innerWidth - width - margin))),
      y: Math.max(margin, Math.min(y, Math.max(margin, window.innerHeight - height - margin))),
    }
  })
}

const onMessageContextMenu = (e: MouseEvent) => {
  if (currentChat.value.messages.length === 0) return
  e.preventDefault()
  chatNavMenuVisible.value = false
  
  // 右键时保存用户选中的文字（点击菜单项后选中状态可能丢失）
  const sel = window.getSelection()
  contextMenuSelectedText.value = sel?.toString().trim() || ''
  
  // 查找右键点击的是哪条消息
  const target = e.target as HTMLElement
  const msgItem = target.closest('.message-item')
  if (msgItem) {
    const container = messageContainer.value
    if (container) {
      const items = container.querySelectorAll('.message-item')
      items.forEach((item, i) => {
        if (item === msgItem) {
          // DOM 只渲染 historyStartIndex 之后的尾部消息；右键索引必须换算成
          // currentChat.messages 的绝对索引，否则折叠/加载更早历史后会复制错消息。
          contextMenuTargetIndex.value = historyStartIndex.value + i
        }
      })
    }
  } else {
    contextMenuTargetIndex.value = null
  }
  
  contextMenuPos.value = {
    x: Math.min(e.clientX, window.innerWidth - 200),
    y: e.clientY
  }
  contextMenuVisible.value = true
}

const clearCurrentChatFromMenu = async () => {
  contextMenuVisible.value = false
  contextMenuTargetIndex.value = null
  await clearCurrentChat()
}

/**
 * 右键菜单手动压缩上下文：与发送前自动压缩同一套逻辑（旧轮次摘要写入 chat.compaction，
 * 可见消息不变）。不要求在阈值以上，用户想压就压。
 */
const compactContextFromMenu = async () => {
  hideContextMenu()
  const chat: any = currentChat.value
  if (!chat || !Array.isArray(chat.messages) || !chat.messages.length) return
  if (compactingContext.value) return
  const zh = store.locales == 'zh'
  if (chat.isGenerating || globalExecutionState.value.isExecuting) {
    ElMessage.warning(zh ? '正在生成中，等回答结束后再压缩上下文' : 'Still generating — compact after the current answer finishes')
    return
  }
  compactingContext.value = true
  try {
    const before = estimateChatContextTokens(chat)
    const res = await compactChat(chat, {
      summarize: async (prompt: string) => runOneShotLlm(prompt),
    })
    if (!res.ok) {
      ElMessage.warning(zh ? `没有压缩：${res.error || '可压缩内容不足'}` : `Nothing compacted: ${res.error || 'not enough old turns'}`)
      return
    }
    saveChats()
    const after = estimateChatContextTokens(chat)
    ElMessage.success(zh
      ? `已压缩 ${res.dropped} 条旧消息${res.fallback ? '（无 LLM 兜底摘要）' : ''}：约 ${formatTokenCompact(before)} → ${formatTokenCompact(after)} tokens`
      : `Compacted ${res.dropped} old messages${res.fallback ? ' (fallback summary)' : ''}: about ${formatTokenCompact(before)} → ${formatTokenCompact(after)} tokens`)
  } catch (e: any) {
    ElMessage.error(zh ? `压缩失败：${e?.message || e}` : `Compaction failed: ${e?.message || e}`)
  } finally {
    compactingContext.value = false
  }
}

const exportChatFromMenu = () => {
  const msgIdx = contextMenuTargetIndex.value
  contextMenuVisible.value = false
  contextMenuTargetIndex.value = null
  exportChat(msgIdx)
}

const exportChatToKbFromMenu = () => {
  const msgIdx = contextMenuTargetIndex.value
  contextMenuVisible.value = false
  contextMenuTargetIndex.value = null
  exportChatToKb(msgIdx)
}

// 「导出为 Word」另存为对话框的状态（Markdown 源 + 标题）
const wordExportVisible = ref(false)
const wordExportMarkdown = ref('')
const wordExportTitle = ref('文档')

const exportChatToWord = () => {
  const msgIdx = contextMenuTargetIndex.value
  contextMenuVisible.value = false
  contextMenuTargetIndex.value = null
  const chat = currentChat.value
  const title = chat.title?.trim() || `聊天${currentChatIndex.value + 1}`
  const messages = msgIdx !== null && chat.messages[msgIdx] ? [chat.messages[msgIdx]] : chat.messages
  // 将所有消息拼接为 markdown 文本，交给统一 Word 导出管线（含样式皮肤）
  const lines: string[] = []
  for (const msg of messages) {
    const time = new Date(msg.timestamp).toLocaleString('zh-CN')
    const roleLabel = msg.role === 'user' ? '👤 用户' : msg.role === 'assistant' ? '🤖 助理' : '⚙️ 系统'
    const cleanedMsg = stripToolBadges(msg.content || '')
    lines.push(`**${roleLabel}** · ${time}`)
    lines.push('')
    lines.push(cleanedMsg || '')
    lines.push('')
    lines.push('---')
    lines.push('')
  }
  // 弹出另存为对话框（导出样式 + 保存位置）；聊天没有源文件目录，默认落系统下载目录
  wordExportMarkdown.value = lines.join('\n')
  wordExportTitle.value = title
  wordExportVisible.value = true
}

const ttsFromMenu = () => {
  const idx = contextMenuTargetIndex.value
  if (idx !== null && currentChat.value.messages[idx]) {
    store.tts(currentChat.value.messages[idx].content)
    isTTSSpeaking.value = true
  }
  contextMenuVisible.value = false
  contextMenuTargetIndex.value = null
}

const stopTTSFromMenu = () => {
  store.stopTTS()
  isTTSSpeaking.value = false
  contextMenuVisible.value = false
  contextMenuTargetIndex.value = null
}

/** 右键菜单：从此处分支 */
const branchFromContextMenu = () => {
  const msgIdx = contextMenuTargetIndex.value
  if (msgIdx !== null) {
    createBranch(currentChatIndex.value, msgIdx)
  }
  contextMenuVisible.value = false
  contextMenuTargetIndex.value = null
}

const copyFromMenu = () => {
  // 优先复制右键时保存的选中文字
  if (contextMenuSelectedText.value) {
    copyMessage(contextMenuSelectedText.value)
  } else {
    const idx = contextMenuTargetIndex.value
    if (idx !== null && currentChat.value.messages[idx]) {
      copyMessage(currentChat.value.messages[idx].content)
    }
  }
  contextMenuVisible.value = false
  contextMenuTargetIndex.value = null
  contextMenuSelectedText.value = ''
}

// 输入框右键菜单：粘贴
const pasteToInput = async () => {
  try {
    const text = await navigator.clipboard.readText()
    if (text) {
      inputText.value += text
    }
  } catch (err) {
    console.error('粘贴失败:', err)
  }
  contextMenuVisible.value = false
  isInputContextMenu.value = false
}

const onInputContextMenu = (e: MouseEvent) => {
  chatNavMenuVisible.value = false
  contextMenuPos.value = {
    x: Math.min(e.clientX, window.innerWidth - 200),
    y: e.clientY
  }
  isInputContextMenu.value = true
  contextMenuTargetIndex.value = null
  contextMenuVisible.value = true
}


// ==================== 计算属性 ====================
const currentChat = computed(() => chats.value[currentChatIndex.value])
/**
 * 当前聊天可认领的后台任务 owner：
 *  - 本会话 agent 的 sessionId（shell/subagent job.owner = 该 id）；
 *  - 当前聊天正在运行的项目组（swarm job 的 owner='swarm'）。
 * 仅用于右侧栏/顶栏/自动展开的任务归属判断；不改变主进程的任务生命周期。
 */
const currentChatJobOwners = computed<string[]>(() => {
  const chat: any = currentChat.value
  if (!chat) return []
  const extra: string[] = []
  if (chat.mode === 'swarm' && String(swarmRunChatId.value || '') === String(chat.id || '')) extra.push('swarm')
  return chatJobOwnerIds(chat, extra)
})
/** 大会话正文从主进程加载期间先显示骨架，避免整块白屏。 */
const chatHydrating = ref(false)
/** 正在加载更早的窗口。 */
const historyLoading = ref(false)

// ==================== 知识召回（右侧栏，按轮次关联） ====================
/** 一条助手消息的稳定键：优先 requestId，旧存档没有时用 timestamp + 下标 */
const recallKeyOf = (message: any, index: number) =>
  `${String(message?.requestId || message?.timestamp || 0)}-${index}`

/** 当前对话里所有带召回结果的助手消息（每一轮一份，互不覆盖） */
const recallEntries = computed<ChatDockRecallEntry[]>(() => {
  const msgs: any[] = currentChat.value?.messages || []
  const out: ChatDockRecallEntry[] = []
  let userTurn = 0
  msgs.forEach((message, index) => {
    if (message?.role === 'user') userTurn += 1
    let blocks = message?.role === 'assistant' ? message?.kbInfo?.relevantBlocks : null
    let kbPath = message?.kbInfo?.kbPath || ''
    // 智能体模式：知识库检索来自 kb_search / kb_search_keyword 工具结果，不在 message.kbInfo 里
    if (message?.role === 'assistant' && (!Array.isArray(blocks) || !blocks.length)) {
      const kbUnits = (Array.isArray(message.executionUnits) ? message.executionUnits : [])
        .filter((u: any) => (u?.description === 'kb_search' || u?.description === 'kb_search_keyword') && u?.status === 'success' && Array.isArray(u?.result?.blocks) && u.result.blocks.length)
      if (kbUnits.length) {
        blocks = kbUnits.flatMap((u: any) => u.result.blocks)
        kbPath = String(kbUnits[0]?.result?.kbPaths?.[0] || kbUnits[0]?.result?.kbPath || 'agent-kb')
      }
    }
    if (!Array.isArray(blocks) || !blocks.length) return
    let question = ''
    for (let j = index - 1; j >= 0; j -= 1) {
      if (msgs[j]?.role === 'user') {
        question = String(msgs[j].content || '').replace(/\s+/g, ' ').trim().slice(0, 72)
        break
      }
    }
    out.push({
      key: recallKeyOf(message, index),
      turn: Math.max(1, userTurn),
      question,
      kbPath,
      blocks: blocks.map((b: any) => ({
        label: String(b?.label || ''),
        content: String(b?.content || ''),
        similarity: typeof b?.similarity === 'number' ? b.similarity : undefined,
      })),
    })
  })
  return out
})

/** 当前侧栏显示的召回轮次（默认最近一轮） */
const activeRecallKey = ref('')
watch(recallEntries, (list, previous) => {
  const lastKey = list.length ? list[list.length - 1].key : ''
  const previousLastKey = previous && previous.length ? previous[previous.length - 1].key : ''
  // 用户停在最新一轮时自动跟随新回复；手动选了旧轮次则保持不动
  if (!activeRecallKey.value || activeRecallKey.value === previousLastKey || !list.some((entry) => entry.key === activeRecallKey.value)) {
    activeRecallKey.value = lastKey
  }
}, { immediate: true })

const selectRecallEntry = (key: string) => {
  if (key) activeRecallKey.value = key
}

/** 输入区「召回数量」：夹在 3–20，写回当前聊天配置 */
const onKbTopKInput = (e: Event) => {
  const chat = currentChat.value
  if (!chat) return
  const raw = Number((e.target as HTMLInputElement).value)
  if (!Number.isFinite(raw)) return
  chat.config.kbTopK = Math.max(3, Math.min(20, Math.round(raw)))
  saveChats()
}

/** 打开（或切到）右侧栏的「知识召回」标签 */
const openRecallDock = () => {
  const existing = dockState.value.tabs.find((tab) => tab.kind === 'recall')
  if (existing) {
    dockState.value = setDockOpenState(activateDockTab(dockState.value, existing.id), true)
  } else {
    dockState.value = addDockTab(dockState.value, 'recall')
  }
  saveChats()
}

/** 点某条助手消息上的「召回 N」：选中该轮的召回并打开右侧栏 */
const openRecallForMessage = (message: any, index: number) => {
  activeRecallKey.value = recallKeyOf(message, index)
  openRecallDock()
}

// 智能体模式：kb_search 产生新的召回结果时，自动打开右侧「知识召回」。
// 用户正停在其他标签（文件 / 终端）时不抢焦点；仅在侧栏收起、空面板或已经在该标签时打开。
watch(() => recallEntries.value.length, (next, previous) => {
  if (next <= (previous || 0)) return
  const mode = String(currentChat.value?.mode || '')
  if (mode !== 'agent' && mode !== 'agent2') return
  const kind = activeDockTabView.value?.kind
  if (!dockState.value.open || !kind || kind === 'recall') openRecallDock()
})

// 切到不显示工作区选择器的模式（普通 / 知识库 / 工作流）时收掉浮层，避免切回来时它自己又弹出来。
// 放在 currentChat 之后：watch 建立时会立刻跑一次 getter 取旧值，提前会撞上 currentChat 的 TDZ。
watch(showsWorkspaceChip, (visible) => {
  if (!visible) showWorkspacePicker.value = false
})

/** 标题为空时与左侧列表完全一致的兜底文案（输入框用 placeholder 展示，不写进 chat.title） */
const currentChatFallbackTitle = computed(() =>
  store.locales == 'zh'
    ? `聊天 ${currentChatIndex.value + 1}`
    : `Chat ${currentChatIndex.value + 1}`,
)

/** 当前聊天没有任何历史消息（含未开始生成）：输入区在剩余空间里垂直居中 */
const isEmptyChat = computed(() => {
  const chat = currentChat.value
  if (!chat) return true
  if (chat.isGenerating) return false
  return (chat.messages?.length || 0) === 0
})

/** 打开/切回会话时折叠早期消息：默认只保留最近 10 条，顶部提供展开入口（对齐 DSH）。 */
const HISTORY_VISIBLE_LIMIT = 10
const expandedHistory = ref<Record<string, boolean>>({})
const historyStartIndex = computed(() => {
  const chat = currentChat.value
  const messages = chat?.messages || []
  if (!chat || expandedHistory.value[String(chat.id)]) return 0
  return Math.max(0, messages.length - HISTORY_VISIBLE_LIMIT)
})
/** 使用完整 messages 的绝对位置作为 key，窗口起点变化时旧消息 key 不变。 */
const messageListKey = (message: any, visibleIndex: number): string =>
  String(message?.timestamp || '') + '-' + (historyStartIndex.value + visibleIndex)
const hiddenHistoryCount = computed(() => historyStartIndex.value)
const canCollapseHistory = computed(() => {
  const chat = currentChat.value
  return !!chat && !!expandedHistory.value[String(chat.id)] && (chat.messages?.length || 0) > HISTORY_VISIBLE_LIMIT
})
const expandHistory = () => {
  const chat = currentChat.value
  if (chat) expandedHistory.value = { ...expandedHistory.value, [String(chat.id)]: true }
}
const collapseHistory = () => {
  const chat = currentChat.value
  if (!chat) return
  expandedHistory.value = { ...expandedHistory.value, [String(chat.id)]: false }
  void nextTick(() => {
    const el = messageContainer.value
    if (el) el.scrollTop = el.scrollHeight
  })
}

/** 空聊天的引导提示（按当前对话模式给一句更贴合的话） */
const emptyChatHintSub = computed(() => {
  const zh = store.locales === 'zh'
  switch (currentChat.value?.mode || 'normal') {
    case 'retrieval':
      return zh ? '先选择知识库，再提问：会先检索相关片段再作答' : 'Pick a knowledge base, then ask — relevant snippets are retrieved first'
    case 'workflow':
      return zh ? '先选择工作流，再描述要执行的任务' : 'Pick a workflow, then describe the task to run'
    case 'agent':
      return zh ? '交给智能体预设：自主规划并调用工具完成' : 'Hand it to an agent preset: it plans and uses tools autonomously'
    case 'agent2':
      return zh ? '交给普通模式：自主规划并调用工具完成' : 'Hand it to Normal mode: it plans and uses tools autonomously'
    case 'swarm':
      return zh ? '多智能体集群：拆解任务、分工协作完成' : 'Swarm: several agents split up and complete the work'
    default:
      return zh
        ? '直接提问，或上传 / 拖入文件、图片一起分析；也可切换下方模式做知识库检索、跑工作流或交给智能体'
        : 'Ask anything, or upload / drag in files and images for context; switch modes below for retrieval, workflows or agents'
  }
})

/**
 * 空聊天时输入区上移的距离（= 消息区高度的一半，即居中位置到贴底位置的距离）。
 * 用 transform + 过渡实现（auto 边距不能过渡）：发送第一条消息后输入区能「往下」平滑滑回常规位置。
 */
const composerShift = ref(0)
let composerResizeObserver: ResizeObserver | null = null
const updateComposerShift = () => {
  const box = messageContainer.value
  composerShift.value = box ? Math.max(0, Math.round(box.clientHeight / 2)) : 0
}
// 空态变化（发第一条消息 / 清空聊天 / 切到别的聊天）后重算位移：布局已更新再测量
watch(isEmptyChat, () => { void nextTick(updateComposerShift) })

let mermaidRenderTimer: number | null = null
let mermaidLastRunAt = 0
let mermaidRenderPendingForce = false
// 同一份源码的并发渲染去重（流式重建后可能反复命中同一个 wrapper）
const mermaidInflight = new Set<string>()
// 已确认无法渲染的源码（规范化后）：只显示一次源码兜底，避免每次流式更新都反复解析失败
const mermaidFailedCache = new Set<string>()

const clearPendingMermaidRender = () => {
  if (mermaidRenderTimer !== null) {
    clearTimeout(mermaidRenderTimer)
    mermaidRenderTimer = null
  }
}

// 节流调度（最小间隔 ~delay ms，且总是保留尾部一次执行）：
// 流式输出期间内容每 ~30ms 更新一次，若用 debounce 会把任务无限后延，
// 导致 mermaid 全部拖到「生成结束」才渲染——这里改为固定节流，持续流式也会定期触发。
const scheduleMermaidRender = (force = false, delay = 140) => {
  if (force) mermaidRenderPendingForce = true
  if (mermaidRenderTimer !== null) return
  const wait = Math.max(30, delay - (Date.now() - mermaidLastRunAt))
  mermaidRenderTimer = window.setTimeout(() => {
    mermaidRenderTimer = null
    const f = mermaidRenderPendingForce
    mermaidRenderPendingForce = false
    mermaidLastRunAt = Date.now()
    void renderMermaidDiagrams(f)
  }, wait)
}

watch(
  () => currentChat.value?.messages?.map((message) => `${message.timestamp}:${message.content}`).join('\n'),
  async () => {
    await nextTick()
    scheduleMermaidRender()
  },
  { flush: 'post', deep: true }
)

// 计算当前是否应该显示执行状态
const shouldShowExecution = computed(() => {
  return globalExecutionState.value.isExecuting && 
         globalExecutionState.value.chatId === currentChat.value.id
})

// 计算是否处于执行中
const isAnyExecuting = computed(() => globalExecutionState.value.isExecuting)

// 是否有其他聊天正在执行（不是当前聊天）
const isAnotherChatExecuting = computed(() => {
  return globalExecutionState.value.isExecuting && globalExecutionState.value.chatId !== currentChat.value.id
})

// 当前聊天是否在执行中
const isExecuting = computed(() => {
  const hasExecutingMessage = currentChat.value.messages.some(msg => msg.isExecuting === true)
  const isGenerating = currentChat.value.isGenerating === true
  const isGlobalExecutingForThisChat = globalExecutionState.value.isExecuting && 
                                       globalExecutionState.value.chatId === currentChat.value.id
  
  return hasExecutingMessage || isGenerating || isGlobalExecutingForThisChat
})

// 当前聊天是否有智能体会话正在执行（用于显示「停止」按钮；agent 不走 globalExecutionState）
const isAgentRunActive = computed(() =>
  (currentChat.value.messages || []).some(
    (m) => m.executionType === 'skill' && m.isExecuting === true
  )
)

// 是否显示「停止生成」按钮：四种模式任一在当前聊天生成/执行（普通/知识库流式 isGenerating、
// 工作流全局执行、智能体 skill 会话），或存在其它聊天后台全局执行（工作流等）
const showStopButton = computed(() => {
  // 集群模式：运行中显示停止（集群运行态不在 globalExecutionState 中）
  if (currentChat.value?.mode === 'swarm' && swarmRunning.value) return true
  if (isAnyExecuting.value) return true
  if (isAgentRunActive.value) return true
  const chat = currentChat.value
  if (!chat) return false
  if (chat.isGenerating === true) return true
  return (chat.messages || []).some(m => m.role === 'assistant' && m.isExecuting === true)
})

/**
 * 与 DSH 的 InputBar 一致：运行中且输入框为空时主按钮是「停止」；
 * 一旦有文字/附件，主按钮切成「发送/排队」，否则用户只能按 Enter。
 */
const hasComposerDraft = computed(() => !!inputText.value.trim() || currentUploads.value.length > 0)

/**
 * 当前聊天是否仍会写消息 / 仍在执行（待执行队列的出队闸门）。
 * 比 isExecuting 多两层：
 * - 智能体会话已 idle 但收尾投影（idle 事件）还没被监听器处理完 → 再等一拍，避免抢跑；
 * - 工作流/技能等全局执行若属于本聊天 → 同样要等。
 * 注意：不能用 isAnyExecuting（全局口径）——别的聊天在后台跑，本聊天该发的照发。
 */
const isCurrentChatRunning = computed(() => {
  if (isExecuting.value) return true
  // 智能体运行态不在 globalExecutionState 中，但输入框同样要能排队/插话。
  if (isAgentRunActive.value) return true
  if (currentChat.value?.isGenerating === true) return true
  const g = globalExecutionState.value
  if (g.isExecuting && g.chatId === currentChat.value?.id) return true
  return false
})

// ==================== 本地推理服务预填充实时指标（Strata /metrics） ====================
// 只在运行中轻量轮询；LM Studio 的 OpenAI 兼容端点没有 /metrics，读取失败就静默不显示。
const prefillLive = ref<{ state: string; read: number; total: number; promptTokens: number; reused: number; speed: number } | null>(null)
let prefillPollTimer: ReturnType<typeof setInterval> | null = null

const prefillEndpointOrigin = (): string => {
  try {
    const raw = String((store as any).currentAPIEndpoint || '').trim()
    if (!raw) return ''
    const u = new URL(raw)
    if (!/^https?:$/.test(u.protocol)) return ''
    const host = u.hostname.toLowerCase()
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) return ''
    return u.origin
  } catch {
    return ''
  }
}

const refreshPrefillLive = async (): Promise<void> => {
  const origin = prefillEndpointOrigin()
  if (!origin || !aikmIpcAvailable()) { prefillLive.value = null; return }
  try {
    const live = await aikmDsh?.prefill?.metrics?.(origin)
    prefillLive.value = live && (live.state === 'reading' || live.state === 'generating') ? live : null
  } catch {
    prefillLive.value = null
  }
}

const stopPrefillPolling = (): void => {
  if (prefillPollTimer) { clearInterval(prefillPollTimer); prefillPollTimer = null }
  prefillLive.value = null
}

const startPrefillPolling = (): void => {
  if (prefillPollTimer) return
  void refreshPrefillLive()
  prefillPollTimer = setInterval(() => { void refreshPrefillLive() }, 400)
}

watch(isCurrentChatRunning, (running) => {
  if (running) startPrefillPolling()
  else stopPrefillPolling()
}, { immediate: true })

onBeforeUnmount(stopPrefillPolling)

// ==================== 待执行队列（对齐 DSH：先排队，点「插话发送」才进下一步） ====================
// 运行中按 Enter 的输入不丢弃、不打断当前执行：先进入渲染层队列；用户点「插话发送」后
// 才通过 steer 通道投给正在执行的 agent（主进程 claimPendingSteer 在 step 结束时领取）。
// Ctrl+Enter = 置顶排队（只调整顺序）；「停止」(■) 才是真正打断。
// 队列在渲染层是唯一事实源：投递前可编辑 / 拖动排序 / 置顶插队 / 删除 / 批量删除。
const isChatBusyById = (chatId: string): boolean => {
  const chat = (chats.value || []).find((c: any) => String(c?.id) === String(chatId))
  if (!chat) return false
  const g = globalExecutionState.value
  if (g.isExecuting && String(g.chatId || '') === String(chatId)) return true
  if (chat.isGenerating === true) return true
  if ((chat.messages || []).some((m: any) => m?.isExecuting === true)) return true
  if (chat.mode === 'swarm' && swarmRunning.value && String(swarmRunChatId.value || '') === String(chatId)) return true
  return false
}

const {
  pending: pendingQueue,
  hasPending: hasPendingQueue,
  isQueueBusy,
  enqueue: enqueuePendingItem,
  removeItem: removePendingItem,
  removeItems: removePendingItems,
  updateItem: updatePendingItem,
  togglePin: togglePendingPin,
  reorder: reorderPendingQueue,
  moveBy: movePendingBy,
  clear: clearPendingQueue,
  clearAll: clearPendingQueueAll,
  flush: flushPendingQueue,
  restoreFromStorage: restorePendingQueue,
} = usePendingQueue({
  getChatId: () => currentChat.value?.id,
  isChatBusy: (chatId: string) => isChatBusyById(chatId),
  canFlush: (chatId: string) => currentChat.value?.id === chatId,
  /**
   * 投递时机（DSH：在**下一个 step 边界**进给正在跑的 agent，不打断本轮）：
   *
   * 关键是要赶在主进程 `claimPendingSteer()` **之前**把消息放进 inbox——它在该 step
   * 结束（工具跑完）时同步领取，领取到就 `owesWork=true` 继续下一步。所以：
   * - 本 step 的模型输出已产生（`stepSettled`）且**带工具调用** → 此刻投递最合适：
   *   主进程必然还有下一步（工具结果要回传），消息正好在本次 step 末尾被领取；
   * - 本 step **没有工具调用** → turn 会就此收尾，不要投（投进去只会变成没人订阅的
   *   游离 turn）；这类条目留给队列在收尾后按「新一轮任务」发送。
   *
   * 旧实现等「工具都跑完（awaitingTools=false）」再投，而那一刻主进程已经 claim 过，
   * 于是每条插队都要**晚一个 step** 才生效，看起来就像"插不进去"。
   *
   * 插队条目（pinned）享受的是**投递优先级**，时机门槛相同（安全第一）。
   */
  canDeliver: (chatId: string, item: PendingQueueItem) => {
    void item
    const chat = (chats.value || []).find((c: any) => c?.id === chatId)
    if (!chat) return false
    // 集群：成员会话由 steerRunningAgents 内部处理，且集群自己按轮次驱动，随时可投
    if (chat.mode === 'swarm') return true
    const viewId = findRunningAgentViewId(chat)
    if (!viewId) return false
    const view = agentBridge.get(viewId) as any
    if (!view) return false
    const lastStep = view.steps?.[view.steps.length - 1]
    const stepHasTools = (lastStep?.toolCalls?.length || 0) > 0
    return isAgentStepSettled(viewId) && stepHasTools
  },
  /** 运行中：通过 steer 通道投递（下一个 step 边界生效） */
  push: (chatId: string, item: PendingQueueItem) => pushQueuedToRunningAgent(chatId, item),
  /** 本轮已收尾 / 该模式没有 step 边界（普通聊天、知识库、工作流）：回退为新一轮任务 */
  sendAsNewTurn: (chatId: string, item: PendingQueueItem) => dispatchQueuedItem(chatId, item),
  onAfterSend: () => saveChats(),
  notify: (text: string) => { ElMessage.info(text) },
})

/**
 * 「本 step 的模型输出已经产生」信号（viewId → true）：来自 bridge 的 `view.stepSettled`
 * （agent/assistant/message 之后为真，step-start / turn-start 时清掉）。
 * 这是渲染层能拿到的最接近「step 边界」的时机——主进程在 step 结束后才 claimPendingSteer()，
 * 此刻投递的排队消息正好在下一个 step 被领取（不打断本轮，也不会变成没人监听的游离 turn）。
 */
const agentStepSettled = ref<Record<string, boolean>>({})
/** step 边界信号计数：用于 watch 触发队列续投（view 对象本身不是 Vue 响应式，不能用它当依赖） */
const agentStepSignal = ref(0)

/** 读某 view 的 step 边界信号（避免直接索引 ref 的 .value 报隐式 any） */
const isAgentStepSettled = (viewId: string): boolean => agentStepSettled.value[viewId] === true

/** 找某聊天里正在执行的 agent 会话 id（单智能体 / 预设 / 技能；集群由 steerRunningAgents 内部处理） */
const findRunningAgentViewId = (chat: any): string | undefined => {
  const msgs: any[] = chat?.messages || []
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    if (m && m.role === 'assistant' && m.isExecuting === true && m.executionType === 'skill' && m.agentViewId) {
      return String(m.agentViewId)
    }
  }
  return undefined
}

// agent 事件订阅：把「step 边界信号」投影到本地表并触发队列续投。
// 订阅与退订见 onMounted / onBeforeUnmount；bridge 的 on() 是「视图变化」回调，
// 这里只关心 view.stepSettled（本 step 的模型输出已产生 = 下一个 step 边界即将到来）。
let unsubAgentStepEvents: (() => void) | null = null
const subscribeAgentStepSignals = () => {
  if (unsubAgentStepEvents) return
  unsubAgentStepEvents = agentBridge.on((v) => {
    const settled = v.status === 'running' && v.stepSettled === true
    if (settled === isAgentStepSettled(v.id)) return
    agentStepSettled.value = { ...agentStepSettled.value, [v.id]: settled }
    if (settled) agentStepSignal.value++
  })
}

/**
 * 兜底清理：会话已经空闲（不是运行中）却还有排队的 inbox 条目——说明某条 steer 投递
 * 刚好卡在 turn 收尾之后，主进程会把它当成一个**新 turn** 跑起来，而渲染层对这一轮没有任何
 * 订阅（气泡不会更新、界面一直转圈）。这里在「由执行中转为空闲」的时刻把它丢弃：
 * `cancel(id, 'queue-cleanup', false)` 走 keepInbox=false，主进程会清空 inbox。
 * 队列里的条目本身不受影响（它们仍在渲染层队列里，随后按新一轮任务正常发送）。
 */
const dropLeftoverInboxForIdleChats = () => {
  for (const chat of (chats.value || []) as any[]) {
    if (!chat || chat.isGenerating === true) continue
    if ((chat.messages || []).some((m: any) => m?.isExecuting === true)) continue
    for (const m of (chat.messages || []) as any[]) {
      const viewId = m?.agentViewId
      if (!viewId) continue
      const view = agentBridge.get(String(viewId))
      if (!view || view.status === 'running' || view.status === 'stopping') continue
      if ((view.inbox || 0) > 0) void agentBridge.cancel(String(viewId), 'queue-cleanup', false).catch(() => { /* 尽力而为 */ })
    }
  }
}

/** 当前聊天是否处于「排队模式」（运行中）：此时 Enter 入队、Ctrl+Enter 置顶排队 */
const composerQueuing = computed(() =>
  isCurrentChatRunning.value || isQueueBusy(currentChat.value?.id)
)

/** 发送按钮是否显示「加入队列」样式（队列里有活待干） */
const queueMode = computed(() => hasPendingQueue() || isQueueBusy(currentChat.value?.id))

/**
 * 把当前输入组装成队列条目（文本 + 附件正文 + 图片）。
 * 附件正文与智能体/普通聊天同一格式前置进任务正文（入队后就不该再依赖输入区的附件状态）。
 */
const buildPendingItem = (opts?: { raw?: string }): Omit<PendingQueueItem, 'id' | 'at'> | null => {
  const raw = (opts?.raw ?? inputText.value).trim()
  if (!raw && currentUploads.value.length === 0) return null
  const { content, images, fileAttachments } = buildUserMessageFromUploads(raw)
  const fileBlocks = (fileAttachments || []).map(f =>
    `[文件: ${f.name} (${f.charCount}字)]\n\`\`\`\n${f.content}\n\`\`\``
  )
  const fileContext = fileBlocks.join('\n\n')
  const text = fileContext ? (content ? `${fileContext}\n\n${content}` : fileContext) : content
  if (!text.trim()) return null
  // 图片转 data URL 字符串（队列条目要能 JSON 序列化；图片本身不落盘，见 usePendingQueue）
  const imageUrls = (images || []).map((img: any) => (typeof img === 'string' ? img : '')).filter(Boolean)
  return {
    text,
    display: content.trim() || (fileAttachments?.length ? fileAttachments.map(f => f.name).join('、') : ''),
    mode: currentChat.value.mode,
    fileAttachments: (fileAttachments || []).map(f => ({ name: f.name, content: f.content, charCount: f.charCount })),
    images: imageUrls.length ? imageUrls : undefined,
  }
}

/**
 * 入队当前输入并清空输入区（运行中按 Enter / Ctrl+Enter 的路径）。
 * `pin=true`（Ctrl+Enter）= 置顶排队：只调整顺序，不自动投递；真正投递需点「插话发送」。
 */
const enqueueCurrentInput = (opts?: { pin?: boolean }): boolean => {
  const item = buildPendingItem()
  if (!item) return false
  const entry = enqueuePendingItem(item, { pin: opts?.pin })
  if (!entry) return false
  inputText.value = ''
  currentUploads.value = []
  autoScrollEnabled.value = true
  saveChats()
  // 注意：入队 ≠ 投递。运行中只进入队列，等用户点「插话发送」或本轮结束后
  // 才通过 steer / 新轮送出（与 DSH 的 QueueDock 一致）。
  return true
}

/**
 * 运行中投递：把队列条目通过 steer 通道交给正在执行的 agent 会话。
 * **不打断本轮**——主进程在下一个 step 边界领取（DSH 的 inbox/steer 语义）。
 * 返回实际受理的会话数（0 = 没有可接收的会话，条目会留在队首稍后重试）。
 */
/**
 * 运行中引导 → 记进「当前正在执行的 assistant 消息」的时间线（`guidance` 单元）。
 *
 * 为什么不再往对话底部 push 一条 user 消息：那样它永远排在整轮气泡之后，看起来像
 * "引导跑到了这一轮结束之后"，顺序观感很差。guidance 单元参与 `sortedExecutionUnits`
 * 的 startTime 排序，正好落在它被领取的那个 step 位置（模板与样式已就绪）。
 *
 * 返回 false 表示找不到正在执行的 assistant 消息（极小窗口 / 集群成员各自成消息），
 * 调用方回退为底部留痕。
 */
const appendGuidanceUnit = (chat: any, text: string): boolean => {
  const msgs: any[] = chat?.messages || []
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    if (!m || m.role !== 'assistant' || m.isExecuting !== true) continue
    const units = Array.isArray(m.executionUnits) ? m.executionUnits : []
    units.push({
      id: `guidance-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      status: 'success',
      stepType: 'guidance',
      result: text,
      startTime: Date.now(),
      endTime: Date.now(),
    })
    m.executionUnits = units
    return true
  }
  return false
}

const pushQueuedToRunningAgent = async (chatId: string, item: PendingQueueItem): Promise<number> => {
  const chat = (chats.value || []).find((c: any) => c?.id === chatId)
  if (!chat) return 0
  const delivered = await steerRunningAgents(chat, item.text)
  if (!delivered) return 0
  // 时间线留痕：插到正在执行的气泡里（它生效的位置），而不是对话最底部
  const inTimeline = chat.mode !== 'swarm' && appendGuidanceUnit(chat, item.display || item.text)
  if (!inTimeline) {
    // 回退：没有可挂载的执行中消息（如集群成员各自成消息）→ 仍然留一条带「引导」标记的用户消息
    const userMessage: ChatMessage = {
      role: 'user',
      content: item.display || item.text,
      timestamp: Date.now(),
      steer: true,
      images: item.images && item.images.length ? item.images : undefined,
      fileAttachments: item.fileAttachments && item.fileAttachments.length ? item.fileAttachments : undefined,
    }
    chat.messages.push(userMessage)
  }
  autoScrollEnabled.value = true
  if (currentChat.value?.id === chatId) scrollToBottom()
  saveChats()
  return delivered
}

/**
 * 把队列条目按聊天当前模式发出（真正调用发送入口）——本轮已收尾时的路径。
 * 发送函数都从输入区取附件，因此这里先把条目内容放回输入区，再调用对应模式。
 */
const dispatchQueuedItem = async (chatId: string, item: PendingQueueItem) => {
  const chat = (chats.value || []).find((c: any) => c?.id === chatId)
  if (!chat) return
  const idx = chats.value.indexOf(chat)
  if (idx >= 0 && currentChatIndex.value !== idx) currentChatIndex.value = idx
  // 队列条目只是「借用」输入区发送：先记下该聊天自己的草稿，发完再放回去
  // （草稿是按聊天分开的，不能因为发一条排队消息就把用户正在写的内容吞掉）
  const draftBeforeDispatch = chat.draft ?? ''
  inputText.value = item.text
  currentUploads.value = (item.fileAttachments || []).map((f) => ({
    kind: 'file' as const,
    data: '',
    name: f.name,
    size: f.content.length,
    path: f.path,
    parsedContent: f.content,
    charCount: f.charCount,
  }))
  autoScrollEnabled.value = true
  ensureChatFallbackTitle(chat, item.text)
  void maybeRefineChatTitle(chat, item.text)
  switch (chat.mode) {
    case 'swarm':
      await handleSwarmMode(item.text)
      break
    case 'skill':
    case 'agent2':
      if (isBrowser) await handleBrowserAgentMode(item.text)
      else await handleAgentLoopMode(item.text)
      break
    case 'agent':
      if (isBrowser) await handleBrowserAgentMode(item.text)
      else await handleAgentMode(item.text)
      break
    case 'workflow':
      await runWorkflow(item.text)
      break
    case 'retrieval':
      await sendChatMessage(item.text)
      break
    default:
      await sendChatMessage(item.text)
  }
  // 发送路径清空了输入区（即该聊天的草稿）：把用户原本的草稿还原回那一栏
  if (!chat.draft) chat.draft = draftBeforeDispatch
}

/** 输入区键盘：Enter=排队，Ctrl/Cmd+Enter=置顶排队，Shift+Enter=换行（真正插话需点队列里的「插话发送」） */
const onComposerKeydown = (e: KeyboardEvent) => {
  if (e.key !== 'Enter') return
  if (e.shiftKey) return // 换行（由模板的 shift.exact 处理）
  const mod = e.ctrlKey || e.metaKey
  // 只要处于「排队模式」（运行中/投递中）Enter 就入队；队列空不代表可以发送——
  // 本轮仍在跑时发送会被 isExecuting 拦下，输入内容反而丢失。
  const queuing = composerQueuing.value
  e.preventDefault()
  if (mod) {
    // Ctrl+Enter：置顶排队（只调整顺序，仍需点「插话发送」）
    if (queuing) {
      if (enqueueCurrentInput({ pin: true })) {
        ElMessage.success(store.locales == 'zh'
          ? '已置顶排队：不打断当前执行，点队列里的「插话发送」后才会在下一个 step 生效'
          : 'Moved to the front of the queue: use Steer in the queue to deliver it at the next step')
      }
      return
    }
    void sendMessage()
    return
  }
  if (queuing) {
    // Enter：排队；真正投递由用户点「插话发送」或本轮结束后触发
    if (enqueueCurrentInput()) {
      ElMessage.success(store.locales == 'zh'
        ? '已加入待执行队列：不打断当前执行；点「插话发送」或本轮结束后发送'
        : 'Queued: the run continues; click Steer or wait for the turn to finish')
    }
    return
  }
  void sendMessage()
}

/**
 * 发送按钮：空闲=发送；运行中（有内容）=加入待执行队列（与 Enter 同语义）。
 * 运行中按钮不再置灰——点击即入队，避免用户以为「运行中就不能输入」。
 */
const onSendButtonClick = () => {
  void sendMessage()
}

/** 输入卡片里「自己处理点击 / 需要自己拿焦点」的元素：卡片不抢它们的焦点 */
const COMPOSER_NON_BLANK_SELECTOR = [
  'button', 'a', 'select', 'option', 'label', 'input', 'textarea',
  '[contenteditable="true"]', '[tabindex]',
  '[role="button"]', '[role="combobox"]', '[role="listbox"]', '[role="menu"]',
  '[role="menuitem"]', '[role="option"]', '[role="slider"]', '[role="switch"]', '[role="checkbox"]',
  '.button',
].join(', ')

/**
 * 卡片里可能浮出来、自己还要滚动的面板（工作区选择器 / Agent 预设选择器 / 右键菜单）：
 * 点它们一律不接管焦点，否则拖它们的滚动条会被 preventDefault 搅乱
 */
const COMPOSER_POPUP_SELECTOR = '.workspace-picker, .agent-preset-picker, .context-menu, .scoll'

/**
 * 点中输入卡片的**空白处**（卡片内边距 / 操作行的空档）时，把光标交回输入框。
 *
 * 浏览器只在点中 textarea 本身时才移动焦点；点在卡片其余任何地方，焦点会留在原处（多半掉到 body）。
 * 而全局语音输入是按「当前焦点」找落点的（见 services/asr/voiceTarget.ts），
 * 于是「明明在输入区里，按快捷键却提示没有可写入的输入框、结果只能进剪贴板」。
 * 其它软件的输入框点哪儿都能写，这里对齐同一手感：点卡片 = 把光标放进输入框。
 * 只接管空白处：按钮 / 下拉 / 胶囊 / 可聚焦元素照常获得焦点（见 COMPOSER_NON_BLANK_SELECTOR）。
 */
const onComposerCardMouseDown = (e: MouseEvent) => {
  if (e.button !== 0) return // 右键留给输入框自己的右键菜单
  const card = e.currentTarget as HTMLElement | null
  const target = e.target as HTMLElement | null
  if (!card || !target || typeof target.closest !== 'function') return
  // 控件（按钮 / 下拉 / 可聚焦元素）和浮层（选择器面板）保持原有焦点行为
  if (target.closest(COMPOSER_NON_BLANK_SELECTOR)) return
  if (target.closest(COMPOSER_POPUP_SELECTOR)) return
  const el = card.querySelector<HTMLTextAreaElement>('textarea.message-input')
  if (!el || el.disabled || el.readOnly) return
  // 先挡掉这次点击的默认行为（移走焦点 / 清掉选区），再自己把光标放到文字末尾
  e.preventDefault()
  el.focus({ preventScroll: true })
  const end = el.value.length
  try { el.setSelectionRange(end, end) } catch { /* 少数输入类型不支持选区，忽略 */ }
}

/** 队列面板：插队 / 取消插队（只调整排队优先顺序；真正投递需点「插话发送」） */
const togglePendingItemPin = (id: string) => {
  const item = pendingQueue().find((it) => it.id === id)
  if (!item) return
  togglePendingPin(id)
  ElMessage.info(!item.pinned
    ? (store.locales == 'zh' ? '已置顶排队：排在普通排队消息之前（仍需点「插话发送」）' : 'Moved to the front of the queue (still needs Steer)')
    : (store.locales == 'zh' ? '已取消置顶排队' : 'Queue jump cancelled'))
}

/** 正在插话发送的队列条目（防连点；同一时间只投一条，保持顺序） */
const steeringPendingId = ref('')
const editingPendingId = ref('')
const editingPendingText = ref('')

/**
 * 手动「插话发送」：把一条排队消息通过 steer 通道投给正在执行的 agent，
 * 主进程在下一个 step 边界领取（不打断本轮）。这与 DSH 队列面板的
 * 「Steer queued message」一致：入队不等于投递，用户点按钮才插到下一步。
 */
const steerPendingItem = async (id: string) => {
  if (!isCurrentChatRunning.value) {
    ElMessage.info(store.locales == 'zh' ? '当前没有正在执行的智能体；排队消息会在本轮结束后作为新任务发送' : 'No running agent; the queued message will start a new turn')
    return
  }
  if (steeringPendingId.value) return
  const item = pendingQueue().find((it) => it.id === id)
  const chat = currentChat.value
  if (!item || !chat) return
  steeringPendingId.value = id
  try {
    const delivered = await pushQueuedToRunningAgent(chat.id, item)
    if (delivered) {
      removePendingItem(id)
      saveChats()
      ElMessage.success(store.locales == 'zh' ? '已插话发送：智能体将在下一个 step 带上这条要求' : 'Steered: the agent will pick it up at its next step')
    } else {
      ElMessage.warning(store.locales == 'zh' ? '当前没有可接收的智能体会话，消息仍留在队列' : 'No running agent session accepted it; the message stays queued')
    }
  } finally {
    steeringPendingId.value = ''
  }
}

/** 插话发送全部排队消息（按当前队列顺序，遇到失败即停，剩余保留） */
const steerAllPending = async () => {
  if (!isCurrentChatRunning.value) {
    ElMessage.info(store.locales == 'zh' ? '当前没有正在执行的智能体' : 'No running agent')
    return
  }
  if (steeringPendingId.value) return
  const chatId = currentChat.value?.id
  if (!chatId) return
  for (const item of [...pendingQueue()]) {
    if (!isCurrentChatRunning.value) break
    steeringPendingId.value = item.id
    try {
      const delivered = await pushQueuedToRunningAgent(chatId, item)
      if (!delivered) break
      removePendingItem(item.id)
      saveChats()
    } finally {
      steeringPendingId.value = ''
    }
  }
}

/** 队列面板：直接在队列条目上编辑（不把内容退回输入栏） */
const editPendingItem = (id: string) => {
  const item = pendingQueue().find((it) => it.id === id)
  if (!item) return
  editingPendingId.value = id
  editingPendingText.value = item.display || item.text
  void nextTick(() => {
    const el = document.querySelector<HTMLTextAreaElement>('.pending-queue-edit-input')
    el?.focus()
    el?.setSelectionRange(el.value.length, el.value.length)
  })
}

const cancelPendingEdit = () => {
  editingPendingId.value = ''
  editingPendingText.value = ''
}

/** 保存队列内联编辑：保留附件上下文，只替换用户输入部分。 */
const commitPendingEdit = (id: string) => {
  const item = pendingQueue().find((it) => it.id === id)
  if (!item) { cancelPendingEdit(); return }
  const display = editingPendingText.value.trim()
  if (!display) {
    ElMessage.warning(store.locales == 'zh' ? '内容不能为空' : 'Message cannot be empty')
    return
  }
  const fileBlocks = (item.fileAttachments || []).map((f) =>
    `[文件: ${f.name} (${f.charCount}字)]\n\`\`\`\n${f.content}\n\`\`\``
  )
  const fileContext = fileBlocks.join('\n\n')
  const text = fileContext ? `${fileContext}\n\n${display}` : display
  updatePendingItem(id, { text, display })
  cancelPendingEdit()
  saveChats()
}

/** 队列面板：全部清除（带确认） */
const clearPendingQueueConfirmed = async () => {
  const count = pendingQueue().length
  if (!count) return
  try {
    await ElMessageBox.confirm(
      store.locales == 'zh' ? `确定清空待执行队列（${count} 条）？` : `Clear all ${count} queued message(s)?`,
      store.locales == 'zh' ? '清空队列' : 'Clear queue',
      {
        confirmButtonText: store.locales == 'zh' ? '清空' : 'Clear',
        cancelButtonText: store.locales == 'zh' ? '取消' : 'Cancel',
        type: 'warning',
      },
    )
  } catch { return }
  clearPendingQueue()
  saveChats()
}

/** 队列面板：拖动排序（HTML5 拖放，与聊天列表拖拽一致的直接操作感） */
const draggingPendingId = ref<string>('')
const onPendingDragStart = (id: string, e: DragEvent) => {
  draggingPendingId.value = id
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    // Firefox 需要设置数据才认为拖拽有效
    e.dataTransfer.setData('text/plain', id)
  }
}
const onPendingDragOver = (e: DragEvent) => {
  if (!draggingPendingId.value) return
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
}
const onPendingDrop = (targetId: string) => {
  const from = draggingPendingId.value
  draggingPendingId.value = ''
  if (!from || from === targetId) return
  const ids = pendingQueue().map((it) => it.id)
  const fromIdx = ids.indexOf(from)
  const toIdx = ids.indexOf(targetId)
  if (fromIdx < 0 || toIdx < 0) return
  ids.splice(toIdx, 0, ids.splice(fromIdx, 1)[0])
  reorderPendingQueue(ids)
  saveChats()
}

/** 队列面板：上移 / 下移一位（键盘与触屏可用的排序入口） */
const movePendingItem = (id: string, delta: number) => {
  movePendingBy(id, delta)
  saveChats()
}

// 输入行内的「系统错误」提示（图标 + 悬停 title 显示完整错误）：
// 来源 1：请求失败（onError / 发送异常）直接写入；来源 2：对话里新增的「系统」消息（如集群执行的报错）。
// 目的：错误除了在对话里有一条消息，也能在输入行不占地方地提示（悬停看全文，点一下关闭）。
const systemErrorText = ref('')
const setSystemError = (text: string) => {
  const t = String(text || '').trim()
  if (t) systemErrorText.value = t
}

// 对话里出现新的「系统」消息（最后一条）→ 同步到输入行提示
watch(
  () => {
    const msgs: any[] = currentChat.value?.messages || []
    const last: any = msgs.length ? msgs[msgs.length - 1] : null
    // 只关心「新消息」与「系统消息内容变化」，避免流式时每次都触发
    return last ? `${last.timestamp}|${last.role}|${last.role === 'system' ? String(last.content || '').length : 0}` : ''
  },
  () => {
    const msgs: any[] = currentChat.value?.messages || []
    const last: any = msgs.length ? msgs[msgs.length - 1] : null
    if (last && last.role === 'system' && String(last.content || '').trim()) {
      systemErrorText.value = String(last.content).trim()
    }
  }
)
// 切换对话时清掉：错误提示不跨对话残留（重进模块时也不恢复旧错）
watch(currentChatIndex, () => { systemErrorText.value = '' })

// 输入框上方「步骤指示 + 统计」容器：仅当确有内容可显示时才渲染。
// 避免 agent 模式（step 状态为空）下仅因 currentChat.isGenerating / isExecuting
// 而出现空白容器 + 空白指示器（<i class=""></i> 空块）。
const showStepInfoContainer = computed(() => {
  if (systemErrorText.value) return true
  if (connectionTestStatus.value) return true
  if (shouldShowExecution.value) return true
  // 当前聊天生成指示器：step 状态非空才显示（agent 循环 step 为空时不占位）
  if (currentChat.value.isGenerating && !isAnotherChatExecuting.value && (stepIcon.value || currentStep.value)) return true
  // 其他聊天后台执行提示
  if (isAnyExecuting.value && globalExecutionState.value.chatId !== currentChat.value.id) return true
  // 检索统计（非执行状态时）
  if (retrievalStats.value && !isExecuting.value && !shouldShowExecution.value) return true
  return false
})

/**
 * 输入栏错误位：`systemErrorText`（请求失败）与 `connectionTestStatus`（连接测试失败）
 * 是同一次断连的两条记录——旧实现各渲染一个图标，一次失败会同时出现三角和红叉。
 * 这里合并成一个：文案带模型名的那条优先（更能指明是哪个模型连不上）。
 */
const composerErrorText = computed(() => {
  if (connectionTestClass.value === 'step-error' && connectionTestStatus.value) return connectionTestStatus.value
  return systemErrorText.value
})

function clearComposerError() {
  systemErrorText.value = ''
  // 连接失败提示有自己的 5s 计时器；手动清掉，免得点完三角红叉立刻补位
  if (connectionTestClass.value === 'step-error') connectionTestStatus.value = ''
}

const skillLoading = computed({
  get: () => globalExecutionState.value.skillLoading,
  set: (value) => { globalExecutionState.value.skillLoading = value }
})

const currentExecutionType = computed({
  get: () => globalExecutionState.value.executionType,
  set: (value) => { globalExecutionState.value.executionType = value }
})

const currentStep = computed({
  get: () => globalExecutionState.value.currentStep,
  set: (value) => { globalExecutionState.value.currentStep = value }
})

const stepIcon = computed({
  get: () => globalExecutionState.value.stepIcon,
  set: (value) => { globalExecutionState.value.stepIcon = value }
})

const stepIndicatorClass = computed({
  get: () => globalExecutionState.value.stepIndicatorClass,
  set: (value) => { globalExecutionState.value.stepIndicatorClass = value }
})

const abortController = computed({
  get: () => globalExecutionState.value.abortController,
  set: (value) => { globalExecutionState.value.abortController = value }
})

const workflowRunner = computed({
  get: () => globalExecutionState.value.workflowRunner,
  set: (value) => { globalExecutionState.value.workflowRunner = value }
})

const isSendButtonDisabled = computed(() => {
  const chat = currentChat.value
  const isSwarm = chat.mode === 'swarm'
  // 网页端（局域网共享）智能体模式：模型来自主机，不要求本端选模型
  const hostAgent = isBrowser && (chat.mode === 'agent' || chat.mode === 'agent2' || chat.mode === 'skill')
  // 运行中：输入不锁死——Enter / 点击发送按钮 = 加入待执行队列；点队列里的「插话发送」才进下一步
  const canQueueInput = composerQueuing.value && (!!inputText.value.trim() || currentUploads.value.length > 0)
  return Boolean(
    (!canQueueInput && isExecuting.value) ||
    // 集群：本对话的集群运行中不可重发（运行时为模块级单例，需等本轮结束）
    (!canQueueInput && isSwarm && swarmRunning.value) ||
    (!inputText.value.trim() && currentUploads.value.length === 0) ||
    // 集群不要求顶层模型（各成员用自己预设的模型）
    (!isSwarm && !hostAgent && !(isAgentLikeMode.value
      ? effectiveChatModelValue.value.model
      : chat.config.model))
  )
})

/** 网页端智能体模式（主机侧执行）：本端模型选择不参与，隐藏之 */
const hostAgentMode = computed(() =>
  isBrowser && (currentChat.value.mode === 'agent' || currentChat.value.mode === 'agent2' || currentChat.value.mode === 'skill')
)

/** 网页端可选的智能体（主机返回的 agents；按 id 去重，首位为普通模式） */
const hostGuestAgents = computed<Array<{ id: string; name: string; desc?: string }>>(() => {
  const list = lanHostGuestInfo.value?.agents
  const seen = new Set<string>()
  const out: Array<{ id: string; name: string; desc?: string }> = []
  for (const a of Array.isArray(list) ? list : []) {
    const id = String((a as any)?.id || '')
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, name: String((a as any)?.name || id), desc: (a as any)?.desc })
  }
  return out.length ? out : [{ id: 'general', name: store.locales == 'zh' ? '普通模式' : 'Normal mode' }]
})

/**
 * 智能体选择浮层的选项（与客户端同一个浮层组件）：
 * - 桌面端：普通模式 + 本机 Agent 预设；
 * - 网页端（LAN 共享）：**直接读主机返回的 agents**（主机只下发已开放的项）。
 */
const agentPickerItems = computed<Array<{ id: string; name: string; desc?: string; preset?: any }>>(() => {
  if (isBrowser) return hostGuestAgents.value.map((a) => ({ id: a.id, name: a.name, desc: a.desc }))
  return [
    { id: 'general', name: store.locales == 'zh' ? '普通模式' : 'Normal mode' },
    ...(store.agentPresets || []).map((p: any) => ({ id: String(p.id), name: p.name || (store.locales == 'zh' ? '未命名' : 'Unnamed'), preset: p })),
  ]
})

/** 网页端当前选用的智能体 */
const currentGuestAgentId = computed(() => currentChat.value?.config?.guestAgentId || 'general')

/** 胶囊显示名（网页端 = 主机开放的智能体名；桌面端 = 预设名/普通模式） */
const currentAgentLabel = computed(() => {
  if (isBrowser) return agentPickerItems.value.find((a) => a.id === currentGuestAgentId.value)?.name
    || (store.locales == 'zh' ? '普通模式' : 'Normal mode')
  return currentChat.value.config.presetId ? getAgentPresetName() : (store.locales == 'zh' ? '普通模式' : 'Normal mode')
})

/** 浮层项选中态：网页端看聊天级 guestAgentId；桌面端看 presetId */
const isAgentItemActive = (item: { id: string }) => {
  if (isBrowser) return currentGuestAgentId.value === item.id
  return item.id === 'general' ? !currentChat.value.config.presetId : currentChat.value.config.presetId === item.id
}

/** 智能体选择面板的搜索词（与模型选择面板一致：按名称 / 描述过滤） */
const agentPickerQuery = ref('')

/** 智能体列表（桌面端：普通模式 + 预设；网页端：主机开放的智能体） */
const agentPickerFiltered = computed(() => {
  const q = agentPickerQuery.value.trim().toLowerCase()
  if (!q) return agentPickerItems.value
  return agentPickerItems.value.filter((a) => (String(a.name || '') + ' ' + String(a.desc || '')).toLowerCase().includes(q))
})

/** 集群成员面板（搜索结果；勾选状态与顺序逻辑不变） */
const swarmPresetFiltered = computed(() => {
  const all = store.agentPresets || []
  const q = agentPickerQuery.value.trim().toLowerCase()
  if (!q) return all
  return all.filter((p: any) => (String(p.name || '') + ' ' + (p.tags || []).join(' ')).toLowerCase().includes(q))
})

/** 打开/关闭智能体浮层（打开时的主机能力刷新见下方 showAgentPresetPicker 的 watch） */
const toggleAgentPicker = () => {
  const next = !showAgentPresetPicker.value
  closeComposerPanels()
  agentPickerQuery.value = ''
  showAgentPresetPicker.value = next
}

/** 选中浮层里的项：网页端只改聊天级选择；桌面端沿用原有预设切换（含模型配置跟随） */
const selectAgentItem = (item: { id: string; preset?: any }) => {
  if (isBrowser) {
    const id = item.id === 'general' ? undefined : item.id
    currentChat.value.config.guestAgentId = id
    currentChat.value.config.presetId = undefined
    showAgentPresetPicker.value = false
    saveChats()
    return
  }
  if (item.preset) selectAgentPreset(item.preset)
  else selectGeneralAgent()
}

/** 分支树节点接口 */
interface BranchTreeNode {
  chat: Chat
  index: number
  children: BranchTreeNode[]
  depth: number
}

/** 构建分支树 */
const branchTree = computed<BranchTreeNode[]>(() => {
  const chatList = chats.value
  const map = new Map<string, BranchTreeNode>()
  const roots: BranchTreeNode[] = []

  // 先创建所有节点
  chatList.forEach((chat, idx) => {
    map.set(chat.id, { chat, index: idx, children: [], depth: 0 })
  })

  // 建立父子关系
  chatList.forEach((chat) => {
    const node = map.get(chat.id)!
    if (chat.parentId && map.has(chat.parentId)) {
      const parent = map.get(chat.parentId)!
      node.depth = parent.depth + 1
      parent.children.push(node)
    } else {
      roots.push(node)
    }
  })

  return roots
})

/** 根聊天列表（过滤掉所有分支聊天，只显示无 parentId 的根聊天）
 * 可写：拖拽排序时按根聊天顺序重排 chats.value，每个根的分支聊天跟随其一起移动 */
const rootChats = computed<{ chat: Chat; originalIndex: number }[]>({
  get: () => {
    return chats.value
      .map((chat, idx) => ({ chat, originalIndex: idx }))
      .filter(item => !item.chat.parentId)
  },
  set: (newList) => {
    const byId = new Map(chats.value.map(c => [c.id, c]))
    // 收集根聊天及其全部后代分支（家族）
    const familyOf = (rootId: string): Chat[] => {
      const out: Chat[] = []
      const seen = new Set<string>()
      const collect = (id: string) => {
        if (seen.has(id)) return
        seen.add(id)
        const c = byId.get(id)
        if (!c) return
        out.push(c)
        chats.value.forEach(child => {
          if (child.parentId === id) collect(child.id)
        })
      }
      collect(rootId)
      return out
    }
    const reordered: Chat[] = []
    const placed = new Set<string>()
    for (const item of newList) {
      if (placed.has(item.chat.id)) continue
      for (const c of familyOf(item.chat.id)) {
        if (!placed.has(c.id)) {
          reordered.push(c)
          placed.add(c.id)
        }
      }
    }
    // 防御：追加未被覆盖的聊天（正常不应发生）
    chats.value.forEach(c => {
      if (!placed.has(c.id)) {
        reordered.push(c)
        placed.add(c.id)
      }
    })
    // 拖动排序会改变 chats 数组下标；当前聊天必须跟着**同一个 chat.id** 走，
    // 否则顶部标题输入框（currentChat）会继续读旧下标，和左侧列表选中的那一行不是同一个聊天。
    const selectedId = chats.value[currentChatIndex.value]?.id
    chats.value = reordered
    if (selectedId) {
      const nextIndex = reordered.findIndex(c => c.id === selectedId)
      if (nextIndex >= 0) currentChatIndex.value = nextIndex
    }
    saveChats()
  }
})

/** 当前聊天所在分支家族是否有分支节点 */
const hasBranches = computed(() => currentBranchFamily.value.length > 1)

/** 检查指定聊天是否有子分支 */
const chatHasBranches = (chatId: string): boolean => {
  const findInTree = (nodes: BranchTreeNode[]): boolean => {
    for (const node of nodes) {
      if (node.chat.id === chatId) {
        return node.children.length > 0
      }
      if (findInTree(node.children)) return true
    }
    return false
  }
  return findInTree(branchTree.value)
}

/** 当前聊天的根祖先在 chats 中的索引（用于侧边栏高亮） */
const activeRootIndex = computed(() => {
  const currentId = currentChat.value.id
  const chatMap = new Map(chats.value.map(c => [c.id, c]))
  let chat = chatMap.get(currentId)
  if (!chat) return currentChatIndex.value
  while (chat.parentId && chatMap.has(chat.parentId)) {
    chat = chatMap.get(chat.parentId)!
  }
  return chats.value.findIndex(c => c.id === chat.id)
})

/** 当前聊天所在分支家族树（先序遍历扁平列表） */
const currentBranchFamily = computed<BranchTreeNode[]>(() => {
  const currentId = currentChat.value.id
  const chatMap = new Map(chats.value.map(c => [c.id, c]))

  // 找到当前聊天的根祖先
  let root = chatMap.get(currentId)
  if (!root) return []

  while (root.parentId && chatMap.has(root.parentId)) {
    root = chatMap.get(root.parentId)!
  }
  const rootId = root.id

  // 从 branchTree 中找到根节点，提取其完整子树
  const findRootInTree = (nodes: BranchTreeNode[]): BranchTreeNode | null => {
    for (const node of nodes) {
      if (node.chat.id === rootId) return node
      const found = findRootInTree(node.children)
      if (found) return found
    }
    return null
  }

  const rootNode = findRootInTree(branchTree.value)
  if (!rootNode) return []

  // 先序遍历收集子树节点
  const result: BranchTreeNode[] = []
  const traverse = (node: BranchTreeNode) => {
    result.push(node)
    for (const child of node.children) {
      traverse(child)
    }
  }
  traverse(rootNode)
  return result
})

const chatHeaderRef = ref<HTMLElement | null>(null)
const d3TreeContainer = ref<HTMLElement | null>(null)

// ==================== 辅助函数 ====================

// 判断是否应该显示后台执行指示器
const shouldShowBackgroundExecution = (chat: Chat, index: number) => {
  return globalExecutionState.value.isExecuting && 
         globalExecutionState.value.chatId === chat.id && 
         currentChatIndex.value !== index
}

// 该聊天是否正在执行：普通生成（isGenerating）或**集群运行**（swarmRunning 且本次运行属于该对话）。
// 用于聊天列表项的转圈图标 / 脉冲边框（与智能体运行时一致）。
const isChatRunning = (chat: Chat): boolean => {
  if (!chat) return false
  if (chat.isGenerating) return true
  return chat.mode === 'swarm' && swarmRunning.value && swarmRunChatId.value === chat.id
}

// 聊天列表项运行图标的悬停说明
const chatRunningTitle = (chat: Chat): string => {
  const zh = store.locales == 'zh'
  if (chat.mode === 'swarm' && swarmRunning.value && swarmRunChatId.value === chat.id) {
    return zh ? '集群运行中...' : 'Swarm running...'
  }
  if (chat.isGenerating) return zh ? '正在生成中...' : 'Generating...'
  return zh ? '后台执行中...' : 'Running in background...'
}

// 合并重复标签
const mergeDuplicateLabels = (blocks: RelevantBlock[]): Array<{label: string, contents: string[], similarity: number}> => {
  const mergedMap = new Map<string, {contents: string[], maxSimilarity: number}>()
  
  blocks.forEach(block => {
    if (!mergedMap.has(block.label)) {
      mergedMap.set(block.label, {
        contents: block.content ? [block.content] : [],
        maxSimilarity: block.similarity
      })
    } else {
      const existing = mergedMap.get(block.label)!
      if (block.content && block.content.trim()) {
        if (!existing.contents.includes(block.content)) {
          existing.contents.push(block.content)
        }
      }
      if (block.similarity > existing.maxSimilarity) {
        existing.maxSimilarity = block.similarity
      }
    }
  })
  
  return Array.from(mergedMap.entries()).map(([label, data]) => ({
    label,
    contents: data.contents,
    similarity: data.maxSimilarity
  }))
}

// 图片处理相关函数
const getImageSrc = (imageData: string | Uint8Array | ArrayBuffer): string => {
  if (typeof imageData === 'string') {
    if (imageData.startsWith('data:')) {
      return imageData
    }
    return `data:image/jpeg;base64,${imageData}`
  } else if (imageData instanceof Uint8Array || imageData instanceof ArrayBuffer) {
    const bytes = imageData instanceof Uint8Array ? imageData : new Uint8Array(imageData)
    const binary = bytes.reduce((acc, byte) => acc + String.fromCharCode(byte), '')
    const base64 = btoa(binary)
    return `data:image/jpeg;base64,${base64}`
  }
  return ''
}

const getImageName = (item: UploadItem): string => {
  return item.name || `file_${Date.now()}`
}

// 获取知识库按钮标题
const getKbButtonTitle = (): string => {
  if (currentChat.value.mode !== 'retrieval') {
    return store.locales=='zh' ? '点击切换到知识库模式' : 'Click to switch to retrieval mode'
  }
  // 浏览器模式：知识库退化为上传文件 / 共享 .kb
  if (isBrowser) {
    const shared = currentChat.value.config.sharedKb
    if (shared?.name) {
      return store.locales=='zh' ? `共享知识库：${shared.name}（点击切换/管理）` : `Shared KB: ${shared.name} (click to manage)`
    }
    const files = currentChat.value.config.kbFiles || []
    if (files.length === 0) {
      return store.locales=='zh' ? '选择主机共享知识库或上传文件（浏览器模式）' : 'Pick shared KB or upload files (browser mode)'
    }
    return store.locales=='zh' ? `已关联 ${files.length} 个文件（点击上传更多/管理）` : `${files.length} files linked (click to manage)`
  }
  const kbPath = currentChat.value.config.kbPath
  if (!kbPath) {
    return store.locales=='zh' ? '选择知识库文件' : 'Select knowledge base file'
  }
  
  const fileName = kbPath.split(/[\\/]/).pop() || kbPath
  return store.locales=='zh' ? `已关联: ${fileName}` : `Linked: ${fileName}`
}

// 获取工作流按钮标题
const getWorkflowButtonTitle = (): string => {
  if (currentChat.value.mode !== 'workflow') {
    return store.locales=='zh' ? '点击切换到工作流模式' : 'Click to switch to workflow mode'
  }
  
  const workflowPath = currentChat.value.config.workflowPath
  if (!workflowPath) {
    return store.locales=='zh' ? '选择工作流文件' : 'Select workflow file'
  }
  
  const fileName = workflowPath.split(/[\\/]/).pop() || workflowPath
  let title = store.locales=='zh' ? `工作流: ${fileName}` : `Workflow: ${fileName}`
  
  if (isExecuting.value && currentExecutionType.value === 'workflow') {
    title += store.locales=='zh' ? ' (运行中)' : ' (Running)'
  } else if (workflowError.value) {
    title += store.locales=='zh' ? ' (有错误)' : ' (Error)'
  }
  
  return title
}

// Agent 预设模式标签标题（合并后的「智能体」入口：普通模式 或 指定预设）
const getAgentButtonTitle = (): string => {
  if (currentChat.value.config.presetId) {
    const preset = store.agentPresets.find((c: any) => c.id === currentChat.value.config.presetId)
    const name = preset?.name || ''
    return store.locales=='zh'
      ? `Agent 预设：${name}（点击切换）`
      : `Agent preset: ${name} (click to switch)`
  }
  return store.locales=='zh' ? '普通模式（点击切换预设）' : 'Normal mode (click to switch preset)'
}

// 获取输入框占位符
const getInputPlaceholder = (): string => {
  // 运行中：Enter = 排队，Ctrl+Enter = 插队（都不打断本轮，在下一个 step 边界投给智能体）
  if (composerQueuing.value) {
    return store.locales == 'zh'
      ? '运行中：Enter 排队（下一个 step 带上），Ctrl+Enter 插队，Shift+Enter 换行'
      : 'Running: Enter queues (delivered at the next step), Ctrl+Enter jumps the queue, Shift+Enter for a new line'
  }
  switch (currentChat.value.mode) {
    case 'skill':
      return store.locales == 'zh' 
        ? '输入需求，AI将自动使用技能... (Enter发送，Shift+Enter换行)'
        : 'Enter your request, AI will use skills automatically... (Enter to send, Shift+Enter for new line)';
    case 'agent':
      return store.locales == 'zh'
        ? (currentChat.value.config.presetId ? '以 Agent 预设角色对话... (Enter发送，Shift+Enter换行)' : '以普通模式自主执行任务... (Enter发送，Shift+Enter换行)')
        : (currentChat.value.config.presetId ? 'Chat as the Agent preset role... (Enter to send, Shift+Enter for new line)' : 'Chat in Normal mode... (Enter to send, Shift+Enter for new line)');
    case 'agent2':
      return store.locales == 'zh'
        ? '以普通模式自主执行任务... (Enter发送，Shift+Enter换行)'
        : 'Chat in Normal mode... (Enter to send, Shift+Enter for new line)';
    case 'swarm':
      return store.locales == 'zh'
        ? '向集群派发任务，@成员名可点名... (Enter发送，Shift+Enter换行)'
        : 'Dispatch a task to the swarm; @member to name one... (Enter to send, Shift+Enter for new line)';
    case 'workflow':
    case 'retrieval':
      return store.locales == 'zh'
        ? '输入问题，将检索知识库后回答... (Enter发送，Shift+Enter换行)'
        : 'Enter question, will retrieve from knowledge base... (Enter to send, Shift+Enter for new line)';
    default:
      if (currentUploads.value.length > 0) {
        return store.locales == 'zh'
          ? '输入描述... (Enter发送，Shift+Enter换行)'
          : 'Enter description... (Enter to send, Shift+Enter for new line)';
      }
      return store.locales == 'zh'
        ? '输入消息... (Enter发送，Shift+Enter换行)'
        : 'Enter message... (Enter to send, Shift+Enter for new line)';
  }
}

// 获取发送按钮标题
const getSendButtonTitle = (): string => {
  if (skillLoading.value) {
    return 'Skill executing...'
  }
  // 队列待发：按钮表示「加入待执行队列」（运行中 Enter 同语义）
  if (composerQueuing.value) {
    return store.locales == 'zh'
      ? '加入待执行队列（不打断当前执行，下一个 step 带上；Ctrl+Enter 插队）(Enter)'
      : 'Add to queue (run continues; delivered at the next step — Ctrl+Enter to jump the queue) (Enter)'
  }
  if (isExecuting.value) {
    // 推理/执行中：输入框可打字起草，但发送需等本次推理结束（按钮禁用 + sendMessage 拦截）
    return store.locales == 'zh'
      ? '推理中… 完成后可发送'
      : 'Reasoning… send after it finishes'
  }
  switch (currentChat.value.mode) {
    case 'swarm':
      return store.locales == 'zh' ? '派发集群任务 (Enter)' : 'Dispatch swarm task (Enter)'
    case 'skill':
    case 'agent2':
    case 'agent':
      return store.locales == 'zh' ? '执行智能体任务 (Enter)' : 'Run Agent task (Enter)'
    case 'workflow':
      return 'Run workflow (Enter)'
    case 'retrieval':
      return '检索并回答 (Enter)'
    default:
      if (currentUploads.value.length > 0) {
        return store.locales == 'zh' ? '发送消息 (Enter)' : 'Send message (Enter)'
      }
      return store.locales == 'zh' ? '发送 (Enter)' : 'Send (Enter)'
  }
}

// Markdown 渲染函数（md 实例与渲染辅助已抽到 src/lib/markdown/render.ts）
ensureMermaidInit()

/** 将渲染好的 SVG 挂到 mermaid wrapper（替换隐藏源码，绑定点击放大） */
const mountSvgIntoWrapper = (wrapper: HTMLElement, rawText: string, hash: string, svgString: string) => {
  wrapper.innerHTML = ''
  const svgContainer = document.createElement('div')
  svgContainer.className = 'mermaid-rendered-svg mermaid-clickable'
  svgContainer.setAttribute('data-mermaid-hash', hash)
  svgContainer.setAttribute('data-mermaid-src', rawText)
  svgContainer.innerHTML = svgString
  svgContainer.addEventListener('click', (e) => {
    e.stopPropagation()
    openMermaidModal(rawText)
  })
  wrapper.appendChild(svgContainer)
}

/**
 * 判断某 mermaid wrapper 是否为「仍在生成的活动尾部」：
 * - 属于当前聊天最后一条消息，且当前聊天正在生成/执行；
 * - 并且是该消息内容区里最后一个有效节点（代码围栏可能还未闭合、图块仍在增长）。
 * 活动尾部的源码还在变，现在渲染会得到残缺图或反复重渲染，故等它不再是尾部
 * （模型继续写后面内容）或生成结束（force）后再渲染。
 */
const isLiveStreamingTail = (wrapper: HTMLElement): boolean => {
  const contentEl = wrapper.parentElement
  const container = messageContainer.value
  if (!contentEl || !container) return false
  const msgItem = contentEl.closest('.message-item')
  if (!msgItem) return false
  const items = container.querySelectorAll<HTMLElement>('.message-item')
  if (!items.length || items[items.length - 1] !== msgItem) return false
  if (!currentChat.value?.isGenerating && !isExecuting.value) return false
  const children = Array.from(contentEl.childNodes)
  for (let i = children.length - 1; i >= 0; i--) {
    const n = children[i]
    if (n.nodeType === Node.ELEMENT_NODE) return n === wrapper
    if (n.nodeType === Node.TEXT_NODE && n.textContent && n.textContent.trim()) return false
  }
  return true
}

/**
 * 流式生成中的 mermaid 块先给「生成中 / 渲染中」占位提示。
 * 源码在流式期间是隐藏的（.mermaid-src display:none），不提示就是一片空白，
 * 用户会以为没反应——直到生成结束图才突然出现。
 */
const setMermaidPlaceholder = (wrapper: HTMLElement, text: string) => {
  let ph = wrapper.querySelector<HTMLElement>('.mermaid-rendering')
  if (!ph) {
    ph = document.createElement('div')
    ph.className = 'mermaid-rendering'
    wrapper.appendChild(ph)
  }
  if (ph.dataset.mermaidText === text) return
  ph.dataset.mermaidText = text
  ph.innerHTML = `<i class="fa fa-circle-o-notch fa-spin"></i><span>${text}</span>`
}

/**
 * 同步恢复已缓存的 SVG：v-html 每次内容更新会重建整条消息 DOM（已渲染的图被清空），
 * 这里在每次 DOM 更新后立即把缓存里的图放回去——不重新解析，也没有空窗闪烁。
 * 返回是否发现「已定型但尚未渲染」的块（需要调度异步渲染）。
 */
const mountCachedMermaid = (): boolean => {
  const container = messageContainer.value
  if (!container) return false
  const wrappers = Array.from(container.querySelectorAll<HTMLElement>('.message-content .mermaid-wrapper'))
  if (!wrappers.length) return false
  let needsWork = false
  for (const wrapper of wrappers) {
    const srcEl = wrapper.querySelector<HTMLElement>('.mermaid-src')
    if (!srcEl) continue
    const rawText = srcEl.textContent?.trim() ?? ''
    if (!rawText) continue
    if (wrapper.querySelector('.mermaid-rendered-svg')) continue // 已恢复/已冻结
    if (wrapper.dataset.mermaidFailed) continue
    const normalizedText = normalizeMermaidSource(rawText)
    // 已确认无法渲染：显示源码兜底，不再反复尝试
    if (mermaidFailedCache.has(normalizedText)) {
      wrapper.innerHTML = `<pre class="mermaid-fallback">${md.utils.escapeHtml(rawText)}</pre>`
      continue
    }
    const svg = getCachedSvgLenient(rawText)
    if (!svg) {
      // 仍在增长的活动尾部：代码还没写完，先给「正在生成图表」占位（否则整块空白、毫无反馈）
      if (isLiveStreamingTail(wrapper)) {
        setMermaidPlaceholder(wrapper, store.locales == 'zh' ? '正在生成图表…' : 'Generating diagram…')
        continue
      }
      // 已定型但尚未渲染：需要触发异步渲染
      needsWork = true
      // 异步渲染期间显示「渲染中」占位符，避免切换聊天/初次进入时图表突然出现
      setMermaidPlaceholder(wrapper, store.locales == 'zh' ? '正在渲染 Mermaid 图…' : 'Rendering diagram…')
      continue
    }
    mountSvgIntoWrapper(wrapper, rawText, hashContent(rawText), svg)
  }
  return needsWork
}

/** DOM 每次更新后调用：恢复缓存图 + 有需要时调度工作拍 */
const refreshRenderedMermaid = () => {
  if (mountCachedMermaid()) {
    scheduleMermaidRender(false, 120)
  }
}

// 任何组件重渲染（消息正文/内容单元流式追加都会触发）后立即恢复缓存图，消除闪烁
onUpdated(() => {
  refreshRenderedMermaid()
})

/**
 * Mermaid 工作拍（节流触发）：只渲染「已定型」的图，完成后按源码哈希缓存。
 * - 已渲染过的块（wrapper 内已有 svg / 缓存命中）直接跳过 → 不会重复渲染该部分；
 * - 还在增长的活动尾部先跳过，等它定型后由后续工作拍渲染；
 * - force 用于生成结束/切换消息等兜底（把活动尾部也一并渲染）。
 */
const renderMermaidDiagrams = async (force = false) => {
  const messageContainerEl = messageContainer.value
  if (!messageContainerEl) return

  const wrappers = Array.from(messageContainerEl.querySelectorAll<HTMLElement>('.message-content .mermaid-wrapper'))
  if (!wrappers.length) return

  for (const wrapper of wrappers) {
    if (!wrapper.isConnected) continue
    const srcEl = wrapper.querySelector<HTMLElement>('.mermaid-src')
    if (!srcEl) continue

    const rawText = srcEl.textContent?.trim() ?? ''
    if (!rawText) continue
    const hash = wrapper.getAttribute('data-mermaid-hash') || hashContent(rawText)

    // 已有渲染结果 → 冻结，不再处理
    if (wrapper.querySelector('.mermaid-rendered-svg')) continue
    // 已确认失败 → 不再反复尝试
    if (wrapper.dataset.mermaidFailed) continue

    // 缓存命中：直接恢复（无需解析）
    const normalizedText = normalizeMermaidSource(rawText)
    // 已确认无法渲染：直接显示源码兜底，不再反复解析
    if (mermaidFailedCache.has(normalizedText)) {
      wrapper.innerHTML = `<pre class="mermaid-fallback">${md.utils.escapeHtml(rawText)}</pre>`
      continue
    }
    const cachedSvg = getCachedSvgLenient(rawText)
    if (cachedSvg) {
      mountSvgIntoWrapper(wrapper, rawText, hash, cachedSvg)
      continue
    }

    // 仍在生成的活动尾部：等它定型（force 用于生成结束/切换时的兜底渲染）；
    // 期间给出「正在生成图表」提示，避免整块空白
    if (!force && isLiveStreamingTail(wrapper)) {
      setMermaidPlaceholder(wrapper, store.locales == 'zh' ? '正在生成图表…' : 'Generating diagram…')
      continue
    }

    if (mermaidInflight.has(hash)) continue
    mermaidInflight.add(hash)
    try {
      const svgString = await renderMermaidSvgLenient(rawText)
      if (!wrapper.isConnected) continue
      mountSvgIntoWrapper(wrapper, rawText, hash, svgString)
    } catch (error) {
      console.error('Mermaid render failed:', error)
      if (!wrapper.isConnected) continue
      // 生成中仍可能增长的尾部不显示报错占位（避免闪烁）；否则显示源码兜底并记录失败，避免反复重试
      if (force || !isLiveStreamingTail(wrapper)) {
        mermaidFailedCache.add(normalizedText)
        wrapper.dataset.mermaidFailed = '1'
        wrapper.innerHTML = `<pre class="mermaid-fallback">${md.utils.escapeHtml(rawText)}</pre>`
      }
    } finally {
      mermaidInflight.delete(hash)
    }
  }
}

// 处理鼠标滚轮事件
const handleWheel = (event: WheelEvent) => {
  if (!messageContainer.value) return
  
  const container = messageContainer.value
  const isAtBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 10
  
  if (event.deltaY < 0 && !isAtBottom) {
    autoScrollEnabled.value = false
    isUserScrolling.value = true
    
    if (scrollTimeout.value) {
      clearTimeout(scrollTimeout.value)
    }
    scrollTimeout.value = setTimeout(() => {
      autoScrollEnabled.value = true
      isUserScrolling.value = false
    }, 30000)
  }
  
  if (isAtBottom) {
    autoScrollEnabled.value = true
    isUserScrolling.value = false
    if (scrollTimeout.value) {
      clearTimeout(scrollTimeout.value)
      scrollTimeout.value = null
    }
  }
}

// 处理滚动事件
const handleScroll = () => {
  if (!messageContainer.value) return
  
  const container = messageContainer.value
  const isAtBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 10
  
  if (isAtBottom) {
    autoScrollEnabled.value = true
    isUserScrolling.value = false
    if (scrollTimeout.value) {
      clearTimeout(scrollTimeout.value)
      scrollTimeout.value = null
    }
  }
  // 长步骤窗口：上滑到顶部时自动加载更早的步骤（等价于点开「显示更早的 N 个步骤」）
  if (container.scrollTop < 80) {
    const earlier = container.querySelector<HTMLElement>('.execution-earlier')
    earlier?.click()
  }
}

/**
 * 打开会话后锁定到最新消息。
 * 只做一次 nextTick 不够：Markdown / 字体 / 图片 / 折叠步骤会在随后几帧继续撑高内容，
 * 先设的 scrollTop 就会停在中途。这里跨几帧重复对齐，直到布局稳定。
 */
const settleChatScrollToBottom = async () => {
  for (let i = 0; i < 6; i++) {
    await nextTick()
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    if (messageContainer.value) messageContainer.value.scrollTop = messageContainer.value.scrollHeight
    await new Promise<void>((resolve) => setTimeout(resolve, 35))
  }
}

// 自动滚动到底部（低频调用：切换消息/发送等）
const scrollToBottom = () => {
  if (!messageContainer.value || !autoScrollEnabled.value) return
  
  nextTick(() => {
    const container = messageContainer.value
    if (container) {
      container.scrollTo({
        top: container.scrollHeight,
        behavior: 'smooth'
      })
    }
  })
}

// 流式高频滚动：rAF 合并（同一帧只滚一次），直接赋值避免 smooth 动画排队导致的迟钝
let autoScrollRaf = 0
const scheduleAutoScroll = () => {
  if (autoScrollRaf) return
  autoScrollRaf = requestAnimationFrame(() => {
    autoScrollRaf = 0
    const container = messageContainer.value
    if (container && autoScrollEnabled.value) {
      container.scrollTop = container.scrollHeight
    }
  })
}

// 流式渲染节流：保持 markdown 渲染（代码高亮/格式可见），但把频率限制到每 ~30ms 一次，
// 避免每个 chunk 都全量重渲染大消息导致的卡顿
let streamRenderTimer: ReturnType<typeof setTimeout> | null = null
let streamRenderFlush: (() => void) | null = null
const scheduleStreamRender = (flush: () => void) => {
  streamRenderFlush = flush
  if (streamRenderTimer !== null) return
  streamRenderTimer = setTimeout(() => {
    streamRenderTimer = null
    const fn = streamRenderFlush
    streamRenderFlush = null
    fn?.()
  }, 30)
}
const flushStreamRender = () => {
  if (streamRenderTimer !== null) {
    clearTimeout(streamRenderTimer)
    streamRenderTimer = null
  }
  const fn = streamRenderFlush
  streamRenderFlush = null
  fn?.()
}

// 处理头部滚轮事件
const handleHeaderWheel = (event: WheelEvent) => {
  const header = chatHeaderRef.value
  if (header) {
    header.scrollLeft += event.deltaY
    event.preventDefault()
  }
}

// ==================== D3 树状图渲染 ====================

const renderD3Tree = () => {
  const container = d3TreeContainer.value
  if (!container) return

  const family = currentBranchFamily.value
  if (!family.length) return

  const rootNode = family[0]

  // 清空容器
  container.innerHTML = ''

  // 使用 getBoundingClientRect 获取精确尺寸
  const rect = container.getBoundingClientRect()
  const width = Math.max(rect.width || 240, 240)
  const height = Math.max(rect.height || 400, 100)
  const isZh = store.locales == 'zh'

  // 创建 SVG（不设 CSS 宽高，由属性控制）
  const svg = d3.select(container)
    .append('svg')
    .attr('width', width)
    .attr('height', height)
    .style('display', 'block')

  const g = svg.append('g')

  // 缩放行为
  const zoom = d3.zoom<SVGSVGElement, unknown>()
    .scaleExtent([0.2, 4])
    .on('zoom', (event) => {
      g.attr('transform', event.transform)
    })

  svg.call(zoom)

  // 构建层级结构
  const root = d3.hierarchy(rootNode, d => d.children)
  const treeLayout = d3.tree<typeof rootNode>()
    .nodeSize([60, 80])

  const treeData = treeLayout(root)

  // 计算边界
  let x0 = Infinity, x1 = -Infinity
  let y0 = Infinity, y1 = -Infinity
  treeData.descendants().forEach(d => {
    if (d.x < x0) x0 = d.x
    if (d.x > x1) x1 = d.x
    if (d.y < y0) y0 = d.y
    if (d.y > y1) y1 = d.y
  })

  // 居中（横向 + 纵向）
  const treeWidth = x1 - x0 + 120
  const treeHeight = y1 - y0 + 80
  const scale = Math.min(width / treeWidth, height / treeHeight, 1.8)
  const tx = (width - (x0 + x1) * scale) / 2
  const ty = (height - (y0 + y1) * scale) / 2

  const initialTransform = d3.zoomIdentity.translate(tx, ty).scale(scale)
  svg.call(zoom.transform, initialTransform)

  // 绘制连接线
  g.selectAll('.link')
    .data(treeData.links())
    .enter()
    .append('path')
    .attr('fill', 'none')
    .attr('stroke', 'var(--borderColor)')
    .attr('stroke-width', 1.5)
    .attr('stroke-opacity', 0.5)
    .attr('d', d3.linkVertical<any, any>()
      .x(d => d.x)
      .y(d => d.y)
    )

  // 绘制节点
  const node = g.selectAll('.node')
    .data(treeData.descendants())
    .enter()
    .append('g')
    .attr('transform', d => `translate(${d.x},${d.y})`)
    .style('cursor', 'pointer')
    .on('click', (_event, d) => {
      // switchChat 是异步的（先处理未保存文件），切换完成后再由 switchToBranchChat
      // 在当前聊天的侧栏里重新打开 branch 标签并重绘高亮
      void switchToBranchChat({ chat: d.data.chat, index: d.data.index, children: [] as any, depth: d.data.depth })
    })
    .on('contextmenu', (event, d) => {
      event.preventDefault()
      event.stopPropagation()
      showBranchContextMenu(event.clientX, event.clientY, d)
    })

  // 圆形节点
  node.append('circle')
    .attr('r', d => d.data.index === currentChatIndex.value ? 15 : 13)
    .attr('fill', d => d.data.index === currentChatIndex.value
      ? 'var(--menuActiveColor)'
      : 'var(--backgroundColor)')
    .attr('stroke', d => d.data.index === currentChatIndex.value
      ? 'var(--fontActiveColor)'
      : 'var(--borderColor)')
    .attr('stroke-width', d => d.data.index === currentChatIndex.value ? 2.5 : 1.5)

  // 根节点装饰圆点
  node.append('circle')
    .attr('r', 3)
    .attr('fill', d => d.depth === 0 ? 'var(--fontActiveColor)' : 'transparent')
    .attr('stroke', 'none')

  // 可选的标题文字（由 showBranchTitles 控制）
  if (showBranchTitles.value) {
    node.append('text')
      .attr('text-anchor', 'middle')
      .attr('dy', 22)
      .attr('fill', 'var(--fontColor)')
      .attr('font-size', '9px')
      .text(d => {
        const title = d.data.chat.title || d.data.chat.branchLabel || `Chat ${d.data.index + 1}`
        return title.length > 10 ? title.substring(0, 9) + '...' : title
      })
  }

  // 鼠标悬浮提示（标题 + 消息数，始终显示）
  node.append('title')
    .text(d => {
      const title = d.data.chat.title || d.data.chat.branchLabel || `Chat ${d.data.index + 1}`
      return `${title}\n${d.data.chat.messages.length} ${isZh ? '条消息' : 'messages'}`
    })
}

/** 分支标签刚挂载 / 切换过去时，等布局稳定再画（下一帧容器才有尺寸） */
const renderBranchTreeSoon = () => {
  nextTick(() => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        renderD3Tree()
      })
    })
  })
}

// D3 树渲染 watcher：分支标签被激活时渲染
watch(showBranchView, (newVal) => {
  if (!newVal) return
  // 分支树要读所有聊天的最后一条消息预览：先补齐懒加载正文，再渲染
  void hydrateAllChats().then(() => renderBranchTreeSoon())
})

watch(currentBranchFamily, () => {
  if (showBranchView.value) {
    nextTick(() => renderD3Tree())
  }
}, { deep: true })

// 标题变更时重绘
watch(() => currentChat.value.title, () => {
  if (showBranchView.value) {
    renderD3Tree()
  }
})

// 设置连接测试状态
// 连接测试状态与模型管理已抽到 src/composables/useChatModels.ts（见文末接线）

// 格式化智能体模式消息的显示内容：翻译工具标记、隐藏闭合标记
/** 工具名称 → Font Awesome 图标映射 */
const toolIcons: Record<string, string> = {
  'read_file': 'fa-file-text-o',
  'write_file': 'fa-pencil-square-o',
  'replace_in_file': 'fa-eraser',
  'multi_replace': 'fa-files-o',
  'list_dir': 'fa-folder-open-o',
  'search_files': 'fa-search',
  'read_image': 'fa-image',
  'working_directory': 'fa-location-arrow',
  'job_list': 'fa-list',
  'glob': 'fa-sitemap',
  'web_search': 'fa-search',
  'web_fetch': 'fa-globe',
  'server-search': 'fa-globe',
  'server-search-query': 'fa-search',
  'server-search-visit': 'fa-external-link',
  'context-compact': 'fa-compress',
  'run_code': 'fa-file-code-o',
  'shell': 'fa-terminal',
  'kb_search': 'fa-book',
  'kb_search_keyword': 'fa-key',
  // Agentic（智能路由）知识库检索的工具单元图标
  'kb_prefetch': 'fa-bookmark-o',
  'file_search': 'fa-files-o',
  'entity_link': 'fa-bullseye',
  'entity_slice': 'fa-th-list',
  'graph_hop': 'fa-sitemap',
  'community_search': 'fa-users',
  'skill': 'fa-cubes',
  'mcp_call': 'fa-plug',
  'run_subagent': 'fa-sitemap',
  'export_word': 'fa-file-word-o',
  'update_plan': 'fa-tasks',
  'update_todo': 'fa-list-ol',
  'ask_user': 'fa-question-circle',
  'reasoning': 'fa-lightbulb-o'
}

/** 工具名称 → 中文/英文标签映射 */
const getToolLabel = (name: string): string => {
  const isZh = store.locales == 'zh'
  const labels: Record<string, string> = {
    'read_file': isZh ? '读取文件' : 'Read File',
    'write_file': isZh ? '写入文件' : 'Write File',
    'replace_in_file': isZh ? '替换片段' : 'Replace In File',
    'multi_replace': isZh ? '多处替换' : 'Multi Replace',
    'list_dir': isZh ? '列出目录' : 'List Directory',
    'search_files': isZh ? '搜索文件' : 'Search Files',
    'read_image': isZh ? '读取图片' : 'Read Image',
    'working_directory': isZh ? '工作目录' : 'Working Directory',
    'job_list': isZh ? '后台任务' : 'Jobs',
    'glob': isZh ? '查找文件' : 'Glob Files',
    'web_search': isZh ? '搜索' : 'Search',
    'web_fetch': isZh ? '获取网页' : 'Fetch Web',
    'server-search': isZh ? '服务端搜索' : 'Server Search',
    'server-search-query': isZh ? '搜索' : 'Search',
    'server-search-visit': isZh ? '访问网站' : 'Visited',
    'context-compact': isZh ? '上下文压缩' : 'Context compaction',
    'run_code': isZh ? '程序化调用' : 'Run Code',
    'shell': isZh ? '执行Shell' : 'Run Shell',
    'kb_search': isZh ? '知识库检索' : 'Knowledge Search',
    'kb_search_keyword': isZh ? '知识库关键词检索' : 'KB Keyword Search',
    // Agentic（智能路由）知识库检索的工具单元（与智能体工具卡片同一套标签/图标）
    'kb_prefetch': isZh ? '知识库预取' : 'KB pre-fetch',
    'file_search': isZh ? '文件搜索' : 'File Search',
    'entity_link': isZh ? '实体定位' : 'Entity Link',
    'entity_slice': isZh ? '实体切片' : 'Entity Slices',
    'graph_hop': isZh ? '图谱多跳' : 'Graph Hop',
    'community_search': isZh ? '社区搜索' : 'Community Search',
    'skill': isZh ? '技能' : 'Skill',
    'run_subagent': isZh ? '子智能体' : 'Subagent',
    'export_word': isZh ? '导出 Word' : 'Export Word',
    'update_plan': isZh ? '更新计划' : 'Update Plan',
    'update_todo': isZh ? '任务清单' : 'Todo',
    'ask_user': isZh ? '询问用户' : 'Ask User',
    'mcp_call': isZh ? 'MCP工具' : 'MCP Tool',
    'reasoning': isZh ? '思考' : 'Reasoning'
  }
  return labels[name] || name
}

/** 生成工具徽章 HTML */
const makeToolBadge = (toolName: string): string => {
  const icon = toolIcons[toolName] || 'fa-cog'
  const label = getToolLabel(toolName)
  return `<span class="tool-badge"><i class="fa ${icon}"></i> ${label}</span>`
}

// 格式化技能模式消息的显示内容
const formatToolDisplay = (content: string): string => {
  if (!content) return content
  // 将字面量 \n（反斜杠+n）替换为实际换行，修复 LLM 输出转义换行符的问题
  return content.replace(/\\n/g, '\n')
}

// 反转义 JSON 字符串的部分片段（不要求闭合引号，容忍流式截断）
const unescapePartialJsonString = (s: string): string => {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch !== '\\') { out += ch; continue }
    const next = s[i + 1]
    if (next === 'n') { out += '\n'; i++ }
    else if (next === 't') { out += '\t'; i++ }
    else if (next === 'r') { out += '\r'; i++ }
    else if (next === '"') { out += '"'; i++ }
    else if (next === '\\') { out += '\\'; i++ }
    else if (next === '/') { out += '/'; i++ }
    else if (next === 'u') {
      const hex = s.slice(i + 2, i + 6)
      if (/^[0-9a-fA-F]{4}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 5 }
      else out += ch
    } else { out += ch }
  }
  return out
}

// 流式字段提取缓存：同一份未闭合参数在一次渲染里会被多个模板表达式各取一次
// （进度字数 / 内容框 / 目标路径），50K 字符的 JSON 反复 parse + regex 会把「正在写入」的
// 滚动拖卡。只保留最近几份原文即可，旧参数随模型继续输出自然被淘汰。
const streamedFieldCache = new Map<string, string>()
const STREAMED_FIELD_CACHE_MAX = 8

// 从流式累积/未闭合的 JSON 参数中提取某个字符串字段的值（run_code→code、write_file→content、
// update_plan→plan 等；未闭合时从原文按 key 提取并容错反转义；未找到返回 ''）
const extractStreamedJsonField = (raw: string, key: string): string => {
  if (!raw) return ''
  const cacheKey = key + '\u0000' + raw
  const cached = streamedFieldCache.get(cacheKey)
  if (cached !== undefined) return cached
  let value = ''
  try {
    const obj = JSON.parse(raw)
    if (obj && typeof obj[key] === 'string') value = obj[key]
  } catch { /* 未闭合，走部分提取 */ }
  if (!value) {
    // 搜索 key 出现的任意位置（write_file 的 path 在前、content 在后，不能用「开头即 key」的匹配）
    const m = raw.match(new RegExp(`"${key}"\\s*:\\s*"([\\s\\S]*)$`))
    if (m) {
      const rest = m[1]
      // 找到未转义的闭合引号（偶数个反斜杠前缀）
      let end = -1
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] !== '"') continue
        let bs = 0
        let j = i - 1
        while (j >= 0 && rest[j] === '\\') { bs++; j-- }
        if (bs % 2 === 0) { end = i; break }
      }
      const content = end === -1 ? rest : rest.slice(0, end)
      value = unescapePartialJsonString(content)
    }
  }
  streamedFieldCache.set(cacheKey, value)
  if (streamedFieldCache.size > STREAMED_FIELD_CACHE_MAX) {
    const oldest = streamedFieldCache.keys().next().value
    if (oldest !== undefined) streamedFieldCache.delete(oldest)
  }
  return value
}

/** 提取 run_code 参数中的程序代码（已解析对象或流式未闭合 JSON 均支持） */
const getRunCodeProgram = (unit: any): string => {
  const args = unit?.args
  if (!args) return ''
  if (typeof args === 'string') return extractStreamedJsonField(args, 'code')
  return typeof args?.code === 'string' ? args.code : ''
}

/** run_code 单元 → PTC 执行输出（未完成时为 null） */
const ptcOutputOf = (unit: any): PtcRunOutput | null => {
  const raw = unit?.result !== undefined && unit?.result !== null ? unit.result : unit?.resultPreview
  return extractPtcRunOutput(raw)
}
/** 程序内 console 日志 */
const ptcLogs = (unit: any): PtcRunOutput['logs'] => ptcOutputOf(unit)?.logs || []
/** 程序内实际调用的工具（入参优先取 preview：模型可见值里已不再包含入参） */
const ptcInternalTools = (unit: any): Array<{ name: string; ok: boolean; error?: string; inputText: string }> => {
  const p = unit?.preview
  const calls: any[] = (p && p.kind === 'ptc-run' && Array.isArray(p.toolCalls))
    ? p.toolCalls
    : (ptcOutputOf(unit)?.toolCalls || [])
  return calls.map((tc: any) => ({
    name: tc.name,
    ok: tc.ok !== false,
    error: tc.error,
    inputText: (() => {
      try {
        const s = JSON.stringify(tc.input)
        return s && s.length > 140 ? s.slice(0, 140) + '…' : (s || '')
      } catch { return String(tc.input) }
    })(),
  }))
}/** run_code 返回值文本 */
const ptcResultText = (unit: any): string => formatPtcValue(ptcOutputOf(unit)?.result)

/** 提取 write_file 要写入的内容（已解析对象或流式未闭合 JSON 均支持） */const getWriteFileContent = (unit: any): string => {
  const args = unit.args
  if (!args) return ''
  if (typeof args === 'string') return extractStreamedJsonField(args, 'content')
  return typeof args?.content === 'string' ? args.content : ''
}

/**
 * 提取 write_file 目标路径（流式未闭合 JSON 时也能取到）。
 * 用通用的流式字段提取：既支持 `{"path":…,"content":…}`（path 在前），也支持 content 在前
 * 的写法；并且会做与完成态一致的反转义（否则流式期间会显示成 `D:\\a\\b`）。
 * 路径还没流出来时返回 ''——**不要**退回展示原始 JSON，那会把整份文件内容再刷一遍（见 unitArgsText）。
 * 另外：路径字符串**没闭合**时也返回 ''（对齐 DSH：`file_path` 闭合且解码成功后才展示可打开路径），
 * 否则界面上会出现半截 `D:\Project\2 Know`，点「打开」还会打开错位置。
 */
const getWriteFilePath = (unit: any): string => {
  const args = unit.args
  if (!args) return ''
  if (typeof args === 'string') {
    if (!isStreamedJsonStringClosed(args, 'path')) return ''
    return extractStreamedJsonField(args, 'path')
  }
  return typeof args?.path === 'string' ? args.path : ''
}

/** 流式 JSON 里 `"key": "…"` 的字符串是否已经出现闭合引号（考虑 `\"` / `\\` 转义） */
const isStreamedJsonStringClosed = (raw: string, key: string): boolean => {
  if (!raw) return false
  const m = raw.match(new RegExp(`(?:^|[{,])\\s*"${key}"\\s*:\\s*"`))
  if (!m || m.index === undefined) return false
  for (let i = m.index + m[0].length; i < raw.length; i++) {
    if (raw[i] === '\\') { i++; continue }
    if (raw[i] === '"') return true
  }
  return false
}

/** 数字千分位（写入字数 / 进度展示） */
const formatCharCount = (n: number): string => {
  const v = Math.max(0, Math.floor(Number(n) || 0))
  return v.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/**
 * 提取流式 JSON 里**同一个字段出现多次**时的全部取值（含尾部未闭合的那一段）。
 *
 * 用途：`multi_replace` 的参数是 `{"replacements":[{"old_string":…,"new_string":…}, …]}`，
 * 生成过程中模型会逐条吐 `new_string`，要统计"已经生成了多少字"就得把它们都收齐；
 * 用 `extractStreamedJsonField`（只取第一处）会严重低估。
 */
const extractStreamedStringList = (raw: string, key: string): string[] => {
  if (!raw) return []
  const out: string[] = []
  const re = new RegExp(`"${key}"\\s*:\\s*"`, 'g')
  let m: RegExpExecArray | null
  while ((m = re.exec(raw))) {
    const rest = raw.slice(m.index + m[0].length)
    // 未转义的闭合引号（偶数个反斜杠前缀）；找不到 = 这段还在流式生成中
    let end = -1
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] !== '"') continue
      let bs = 0
      let j = i - 1
      while (j >= 0 && rest[j] === '\\') { bs++; j-- }
      if (bs % 2 === 0) { end = i; break }
    }
    const content = end === -1 ? rest : rest.slice(0, end)
    out.push(unescapePartialJsonString(content))
    if (end === -1) break // 尾部未闭合：后面不会再有新字段
    re.lastIndex = m.index + m[0].length + end + 1
  }
  return out
}

/**
 * 编辑类工具（replace_in_file / multi_replace）**已生成**的新内容字数与替换条数。
 *
 * 为什么单独算：这两个工具的参数是一大段 JSON，生成过程中旧界面只能显示 `{"replacements":`
 * 这种原始片段——用户看不出模型到底写没写、写了多少。按 new_string 统计后就能像
 * write_file 一样显示「已生成 N 字 · M 处替换」，数字随流式参数递增。
 */
/** 编辑类工具的字段名：各家模型 / 插件工具的写法都认（schema 曾经漂过好几版） */
const EDIT_OLD_KEYS = ['old_string', 'oldText', 'old_text', 'find', 'search', 'old'] as const
const EDIT_NEW_KEYS = ['new_string', 'newText', 'new_text', 'replace', 'replaceText', 'replacement', 'new'] as const
/** 批量替换的数组字段名（多文件形式还会再嵌套一层） */
const EDIT_LIST_KEYS = ['replacements', 'edits', 'changes', 'patches', 'operations'] as const

const getEditGenerated = (unit: any): { chars: number; count: number; raw: number } => {
  const n = String(unit?.description || '')
  const none = { chars: 0, count: 0, raw: 0 }
  if (n !== 'replace_in_file' && n !== 'multi_replace') return none
  const args = unit?.args
  if (typeof args === 'string') {
    // 生成顺序通常是 path → old_string → new_string：**old_string 也要计入**，
    // 否则模型在写 old_string（往往是最长的那段）时进度会一直是「等待内容…」。
    let chars = 0
    for (const k of EDIT_OLD_KEYS) for (const s of extractStreamedStringList(args, k)) chars += s.length
    let newChars = 0
    let count = 0
    for (const k of EDIT_NEW_KEYS) {
      const list = extractStreamedStringList(args, k)
      count += list.length
      for (const s of list) newChars += s.length
    }
    return { chars: chars + newChars, count, raw: args.length }
  }
  if (args && typeof args === 'object') {
    const pick = (o: any, keys: readonly string[]): string => {
      for (const k of keys) if (typeof o?.[k] === 'string') return o[k]
      return ''
    }
    // 各种编辑类参数形状都尽量认：{replacements|edits|changes|patches|operations: [...]}，
    // 以及多文件形式 {edits:[{path, replacements:[...]}]}（嵌套一层）。
    const listOf = (o: any): any[] => {
      for (const k of EDIT_LIST_KEYS) {
        if (Array.isArray(o?.[k])) return o[k]
      }
      return []
    }
    const flatten = (items: any[], depth = 0): any[] => {
      if (!items.length || depth > 1) return items
      const out: any[] = []
      for (const it of items) {
        const nested = listOf(it)
        if (nested.length) out.push(...nested)
        else out.push(it)
      }
      return out
    }
    const reps: any[] = flatten(listOf(args).length ? listOf(args) : [args])
    let chars = 0
    let count = 0
    for (const rep of reps) {
      chars += pick(rep, EDIT_OLD_KEYS).length + pick(rep, EDIT_NEW_KEYS).length
      if (pick(rep, EDIT_NEW_KEYS)) count++
    }
    let raw = 0
    try { raw = JSON.stringify(args).length } catch { /* 循环引用等异常，忽略 */ }
    return { chars, count, raw }
  }
  return none
}

/** 编辑类工具的卡片进度文案（运行中显示已生成字数；成功后交给行尾的 `+N -M` 后缀） */
const unitEditProgress = (unit: any): string => {
  if (!unit || unit.stepType !== 'tool') return ''
  const n = String(unit.description || '')
  if (n !== 'replace_in_file' && n !== 'multi_replace') return ''
  const isZh = store.locales == 'zh'
  const { chars, count, raw } = getEditGenerated(unit)
  if (unit.status === 'running') {
    // 参数是对象 = 已经流完并解析成功，此刻是「工具在写盘」，不是「模型在生成参数」。
    // 旧实现两种阶段共用一句「参数生成中…（已接收 N 字）」，N 取的是整份 JSON 长度（常量），
    // 看起来就是「一直在生成、数字不动」。这里按阶段分开说。
    if (typeof unit.args !== 'string') {
      const parts = [isZh ? '正在写入…' : 'Writing…']
      if (count > 0) parts.push(isZh ? `${count} 处替换` : `${count} replacements`)
      return parts.join(' · ')
    }
    if (!chars) {
      // 还没解析出 old/new 字段（片段刚开头 / schema 变体）：至少把已接收的原始参数字数显示出来，
      // 不能一直停在「等待内容…」——用户会以为卡死。
      if (raw > 0) return isZh ? `参数生成中…（已接收 ${formatCharCount(raw)} 字）` : `Generating… (${formatCharCount(raw)} chars)`
      return isZh ? '等待内容…' : 'Waiting…'
    }
    const parts = [isZh ? `已生成 ${formatCharCount(chars)} 字` : `${formatCharCount(chars)} chars`]
    if (count > 0) parts.push(isZh ? `${count} 处替换` : `${count} replacements`)
    return parts.join(' · ')
  }
  if (unit.status === 'error') return isZh ? '未写入' : 'Not written'
  return ''
}

/**
 * write_file 的字符数：写入中取流式参数里已生成的 content 长度，
 * 成功时优先用工具结果里的 `bytes`（= 实际落盘内容长度，重开会话后仍准确）。
 */
const getWriteFileChars = (unit: any): number => {
  if (!unit || unit.description !== 'write_file') return 0
  const r = unit.result
  if (unit.status === 'success' && r && typeof r === 'object' && typeof r.bytes === 'number') return r.bytes
  return getWriteFileContent(unit).length
}

/**
 * write_file 卡片头部的进度文案。
 *
 * 为什么要有：模型生成整份文件内容时，一个 write_file 参数可能几万字、耗时以分钟计，
 * 旧界面只有一个转圈图标——状态一直不变，看起来就是卡死了。这里把「已生成多少字」
 * 显示在折叠摘要与展开后的内容框上方（tool-box-header 不再重复展示），数字随流式参数
 * 递增，长任务也能看出在推进。
 *
 * 注意：运行中显示「已生成」而不是「已写入」——参数还在流式拼接，**还没有落盘**；
 * 只有工具返回后结果里的 bytes 才是真实写入量。
 */
const unitWriteProgress = (unit: any): string => {
  if (!unit || unit.stepType !== 'tool' || unit.description !== 'write_file') return ''
  const isZh = store.locales == 'zh'
  const chars = getWriteFileChars(unit)
  if (unit.status === 'running') {
    if (!chars) return isZh ? '等待内容…' : 'Waiting…'
    // args 仍是字符串 = JSON 还没闭合（模型正在生成参数）；已解析成对象 = 工具已开始落盘
    const writing = typeof unit.args !== 'string'
    if (isZh) return `${writing ? '正在写入' : '已生成'} ${formatCharCount(chars)} 字`
    return writing ? `${formatCharCount(chars)} chars — writing` : `${formatCharCount(chars)} chars`
  }
  if (unit.status === 'success') {
    return chars ? (isZh ? `已写入 ${formatCharCount(chars)} 字` : `${formatCharCount(chars)} chars written`) : ''
  }
  // 参数解析失败 / 写入失败：流式内容并没有落盘，不能显示成「已写入」
  return isZh ? '未写入' : 'Not written'
}

/**
 * write_file 内容框上方的说明：只在「参数还在生成」或「失败」时出现。
 * 失败时模型生成的参数仍会展示（方便用户手动复制抢救），但必须标明**没有写入磁盘**——
 * 否则整份内容都渲染在卡片里，看起来就像已经写成功了。
 *
 * 运行中的说明里带上实时字数：卡片展开时正文在增长，这里也给出「已接收多少」，
 * 不必只靠折叠摘要判断是否在推进。
 */
const writeFileContentNote = (unit: any): string => {
  if (!unit || unit.description !== 'write_file') return ''
  const isZh = store.locales == 'zh'
  if (unit.status === 'running') {
    const chars = getWriteFileChars(unit)
    // 参数仍在流式生成：明确「未落盘」；参数已完整（工具开始写盘）：直接说正在写入
    const writing = typeof unit.args !== 'string'
    if (isZh) {
      if (writing) return chars > 0 ? `正在写入磁盘：${formatCharCount(chars)} 字` : '正在写入磁盘…'
      return chars > 0
        ? `正在接收内容：已生成 ${formatCharCount(chars)} 字（尚未写入磁盘）`
        : '正在接收内容（尚未写入磁盘）'
    }
    if (writing) return chars > 0 ? `Writing to disk — ${formatCharCount(chars)} chars` : 'Writing to disk…'
    return chars > 0
      ? `Receiving content — ${formatCharCount(chars)} chars so far (not written to disk yet)`
      : 'Receiving content — not written to disk yet'
  }
  if (unit.status === 'error') {
    return isZh ? '以下为模型生成的参数内容，未写入磁盘' : 'Model-generated arguments below — nothing was written to disk'
  }
  return ''
}

/** 工具写入 / 改写的文件路径（写入成功才有；write_file / replace_in_file 取 path，multi_replace 取每条替换的 path，export_word 取结果里的输出路径） */
const openableToolPaths = (unit: any): string[] => {
  const n = String(unit?.description || '')
  // 读类也给一个「打开」：和 DSH 一样，路径可点开（读完想直接在编辑器里看）
  if (n === 'read_file') {
    if (unit?.status && unit.status !== 'success') return []
    // 技能资源（read_file 带 skill 参数）的 args.path 是相对技能目录的路径，
    // 必须优先用工具解析后的绝对路径；否则会按聊天工作区拼出一个不存在的路径（ENOENT）。
    const absPath = unit?.result?.absPath
    if (absPath) return [String(absPath)]
    // 兼容旧消息（没有 absPath）：按 skill 名找到技能目录，再拼相对路径
    const skillName = String(unit?.args?.skill || '').trim()
    const relPath = String(unit?.args?.path || '').trim()
    if (skillName && relPath) {
      const skill = skillManager.getSkill(skillName)
        || skillManager.getSkills().find((s) => String(s.name || '').toLowerCase() === skillName.toLowerCase())
      if (skill?.path) {
        return [resolveToolFilePath(relPath, {
          chatWorkspace: skill.path,
          globalRoot: workspaceRoot(store),
          fallbackRoots: [],
        })]
      }
    }
    const p = unit?.result?.path || unit?.args?.path
    return p ? [String(p)] : []
  }
  const WRITE_TOOLS = ['write_file', 'replace_in_file', 'multi_replace', 'export_word']
  if (!WRITE_TOOLS.includes(n)) return []
  if (unit?.status && unit.status !== 'success') return []
  const out: string[] = []
  const push = (p: any) => {
    const s = String(p ?? '').trim()
    if (s && !out.includes(s)) out.push(s)
  }
  // 导出 Word：输出路径在工具结果里（可能是系统下载目录的绝对路径）
  if (n === 'export_word') {
    push(unit?.result?.path)
    return out
  }
  // 优先用工具侧记录的实际落盘绝对路径：它使用的是执行当时的 cwd（每聊天自己的工作区），
  // 不受之后切换全局工作区 / 读取旧记录影响。旧数据没有 absPath 时再走下面的相对路径拼接。
  const previewFiles = unit?.preview?.kind === 'edit-diff' && Array.isArray(unit.preview.files)
    ? unit.preview.files
    : []
  const previewAbsPaths = previewFiles.map((f: any) => f?.absPath).filter(Boolean)
  if (previewAbsPaths.length) {
    for (const p of previewAbsPaths) push(p)
    return out
  }
  const args = unit?.args
  if (!args) return out
  if (typeof args === 'string') {
    // 流式未闭合 JSON：从原文提取首个 path（避免文件内容里的 "path" 被误当作目标文件）
    push(extractStreamedJsonField(args, 'path'))
    return out
  }
  if (Array.isArray(args.replacements)) for (const r of args.replacements) push(r?.path)
  push(args.path)
  return out
}

/** 工具给的是相对路径时，按工作区根目录补成绝对路径（内置浏览器只接受绝对路径） */
const toAbsoluteToolPath = (p: string): string => {
  // 新工具结果优先走 preview.absPath（openableToolPaths 已处理，通常不会进到这里）。
  // 旧消息没有 absPath 时按「该聊天自己的工作区 → 全局工作区」兜底：agent 执行时的 cwd
  // 是 `readChatWorkspace(chat, store.root)`，全局 workspaceRoot(store) 之后可能被切到
  // 别的目录（例如技能目录），再用它拼相对路径就会打开不存在的文件（报 ENOENT）。
  return resolveToolFilePath(p, {
    chatWorkspace: readChatWorkspace(currentChat.value, store.root),
    globalRoot: workspaceRoot(store),
    fallbackRoots: store.roots || [],
  })
}

/**
 * 打开工具写入 / 改写的文件：与知识管理「打开」走同一套默认方式
 * （单窗口模式进主页右侧栏文件标签 / 知识管理标签；多窗口模式开独立窗口；
 *   本地 .html/.htm 也走文件视图（浏览用 iframe 渲染），不再另开内置浏览器窗口）。
 */
const openToolWrittenFile = (p: string) => {
  if (!p) return
  if (!aikmIpcAvailable()) {
    ElMessage.warning(store.locales == 'zh' ? '浏览器模式下无法打开本地文件' : 'Cannot open local files in browser mode')
    return
  }
  store.openFileByMode({ path: toAbsoluteToolPath(p), type: 'file' })
}

/** 本轮 present 交付物：优先读消息上的投影；旧消息从成功的 present 工具单元回退提取 */
const deliverableFilesOf = (message: any): Array<{ path: string; description?: string; turn?: number }> => {
  const explicit = Array.isArray(message?.deliverables) ? message.deliverables : []
  if (explicit.length) return explicit
  const out: Array<{ path: string; description?: string; turn?: number }> = []
  const seen = new Set<string>()
  for (const unit of message?.executionUnits || []) {
    if (unit?.description !== 'present' || unit?.status !== 'success') continue
    const files = Array.isArray(unit?.result?.files) ? unit.result.files : []
    for (const f of files) {
      const p = String(f?.path ?? '').trim()
      if (!p || seen.has(p)) continue
      seen.add(p)
      out.push({
        path: p,
        ...(f?.description ? { description: String(f.description) } : {}),
      })
    }
  }
  return out
}

const deliverableName = (p: string): string => {
  const parts = String(p || '').split(/[\\/]/)
  return parts[parts.length - 1] || p
}

const deliverableExt = (p: string): string => {
  const name = deliverableName(p)
  const i = name.lastIndexOf('.')
  return i >= 0 ? name.slice(i + 1).toLowerCase() : ''
}

const deliverableIcon = (p: string): string => {
  const ext = deliverableExt(p)
  if (['doc', 'docx', 'odt', 'rtf'].includes(ext)) return 'fa-file-word-o'
  if (['xls', 'xlsx', 'csv', 'ods'].includes(ext)) return 'fa-file-excel-o'
  if (['ppt', 'pptx', 'odp'].includes(ext)) return 'fa-file-powerpoint-o'
  if (ext === 'pdf') return 'fa-file-pdf-o'
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'bmp'].includes(ext)) return 'fa-file-image-o'
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return 'fa-file-archive-o'
  if (['md', 'txt', 'json', 'yml', 'yaml', 'xml', 'html', 'css', 'js', 'ts', 'vue'].includes(ext)) return 'fa-file-text-o'
  return 'fa-file-o'
}

const deliverableTypeLabel = (p: string): string => {
  const ext = deliverableExt(p)
  return ext ? ext.toUpperCase() : (store.locales == 'zh' ? '文件' : 'File')
}

const openDeliverableFile = (file: { path: string }) => {
  openToolWrittenFile(String(file?.path || ''))
}

const revealDeliverableFile = async (file: { path: string }) => {
  const path = toAbsoluteToolPath(String(file?.path || ''))
  if (!path) return
  const ok = await getPlatform().shell.revealInFolder(path)
  if (!ok) {
    ElMessage.warning(store.locales == 'zh' ? '当前环境无法打开所在位置' : 'Cannot reveal this file in the current environment')
  }
}

const openDeliverableWithDialog = async (file: { path: string }) => {
  const path = toAbsoluteToolPath(String(file?.path || ''))
  if (!path) return
  const res = await getPlatform().shell.openWithDialog(path)
  if (!res?.success && res?.error !== 'cancelled') {
    ElMessage.warning(store.locales == 'zh'
      ? `无法选择打开方式：${res?.error || '未知错误'}`
      : `Cannot open with dialog: ${res?.error || 'unknown error'}`)
  }
}

const DELIVERABLE_SYSTEM_OPEN_EXTS = [
  '.exe', '.msi', '.dll', '.apk', '.dmg', '.deb', '.rpm', '.iso', '.appimage',
  '.run', '.bin', '.flatpak', '.snap', '.zip', '.rar', '.7z', '.tar', '.gz',
  '.tgz', '.bz2', '.xz', '.zst',
]

/** 右侧面板只接收可由 AI-KM 文件视图渲染的文件；.kb / .task / 系统打开类隐藏按钮。 */
const deliverableCanOpenInDock = (file: { path: string }): boolean => {
  const path = toAbsoluteToolPath(String(file?.path || ''))
  if (!path) return false
  const lower = path.toLowerCase()
  if (lower.endsWith('.kb') || lower.endsWith('.task')) return false
  const ext = lower.substring(lower.lastIndexOf('.'))
  return !DELIVERABLE_SYSTEM_OPEN_EXTS.includes(ext)
}

const openDeliverableInDock = async (file: { path: string }) => {
  const path = toAbsoluteToolPath(String(file?.path || ''))
  if (!path) return
  const name = deliverableName(path)
  const dot = name.lastIndexOf('.')
  const ext = dot >= 0 ? name.substring(dot).toLowerCase() : ''
  const data = {
    path,
    label: name,
    type: 'file',
    extension: ext,
  }
  // 多窗口模式：右侧栏按设计不承载文件标签（dockVisibleTabs 过滤 file），
  // 必须走统一 openFileByMode 打开独立文件窗口；否则只写入被隐藏的 file tab，
  // 用户看到的就是“点在右侧面板打开没反应”。与 onDockOpenFile 保持同一口径。
  if (!store.singleWindowMode) {
    store.openFileByMode(data)
    return
  }
  if (store.openSpecialFile(data)) return
  if (!(await dockConfirmLeave())) return
  dockState.value = setDockOpenState(openFileDockTab(dockState.value, path), true)
  saveChats()
}

/** 根据 write_file 目标路径的扩展名推断代码语言（highlight.js） */
const getWriteFileLang = (unit: any): string => {
  const ext = getWriteFilePath(unit).toLowerCase().split('.').pop() || ''
  const langMap: Record<string, string> = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
    ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
    py: 'python', rb: 'ruby', go: 'go', rs: 'rust', dart: 'dart',
    java: 'java', c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', cc: 'cpp', cxx: 'cpp',
    cs: 'csharp', php: 'php', swift: 'swift', kt: 'kotlin', kts: 'kotlin',
    html: 'html', htm: 'html', css: 'css', scss: 'scss', less: 'less',
    json: 'json', md: 'markdown', markdown: 'markdown', yml: 'yaml', yaml: 'yaml',
    toml: 'ini', ini: 'ini', conf: 'ini',
    sh: 'bash', bash: 'bash', zsh: 'bash', bat: 'bat', cmd: 'bat', ps1: 'powershell',
    sql: 'sql', xml: 'xml', svg: 'xml', vue: 'vue', svelte: 'svelte',
    txt: 'plaintext', text: 'plaintext', log: 'plaintext',
  }
  return langMap[ext] || 'plaintext'
}

// 生成带工具类型标题的盒子 HTML（技能模式展示运行的工具类型）
const makeToolBoxHtml = (name: string, inner: string): string => {
  const icon = toolIcons[name] || 'fa-cog'
  const label = getToolLabel(name)
  return `<div class="tool-box"><div class="tool-box-header"><i class="fa ${icon}"></i>${label}</div>${inner}</div>`
}

// 获取步骤图标
const getStepIcon = (): string => {
  if (skillLoading.value) return 'fa-spinner fa-spin'
  if (currentExecutionType.value === 'workflow') return 'fa-stumbleupon fa-spin'
  if (currentExecutionType.value === 'skill') return 'fa-cubes fa-spin'
  return 'fa-spinner fa-spin'
}

// 获取步骤描述
const getStepDescription = (): string => {
  if (skillLoading.value) {
    return currentStep.value || (store.locales == 'zh' ? '正在执行技能...' : 'Executing skill...')
  }
  if (currentExecutionType.value === 'workflow') {
    return currentStep.value || (store.locales == 'zh' ? '工作流执行中...' : 'Workflow running...')
  }
  if (currentExecutionType.value === 'skill') {
    return currentStep.value || (store.locales == 'zh' ? '技能执行中...' : 'Skill executing...')
  }
  return currentStep.value || (store.locales == 'zh' ? '执行中...' : 'Executing...')
}

// ==================== 文件/图片上传相关方法 ====================

const triggerFileUpload = () => {
  if (fileInput.value) {
    fileInput.value.click()
  }
}

/** 图片 MIME → 扩展名映射 */
const imageExtMap: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg'
}

/** 判断是否为可解析的文档扩展名 */
const isParseableFile = (fileName: string): boolean => {
  const ext = fileName.toLowerCase().split('.').pop()
  return ['md', 'docx', 'doc', 'pdf', 'txt', 'html', 'htm', 'json', 'csv', 'js', 'py', 'xlsx', 'xls', 'kb'].includes(ext || '')
}

const handleFileUpload = async (event: Event) => {
  const target = event.target as HTMLInputElement
  const files = target.files
  if (!files || files.length === 0) return
  await addFilesAsUploads(Array.from(files))
  target.value = ''
}

/**
 * 把文件加入待发送附件（上传按钮与「拖入窗口」共用同一套逻辑）。
 * 图片 → 多模态附图；可解析文档 → 读取文本作为附件；其余类型提示不支持。
 */
const addFilesAsUploads = async (files: File[]) => {
  if (!files.length) return
  try {
    for (const file of files) {
      // 图片处理
      if (file.type.startsWith('image/')) {
        if (file.size > 5 * 1024 * 1024) {
          ElMessage.warning(`图片 ${file.name} 大小超过5MB限制`)
          continue
        }
        const base64String = await AIUtils.imageToBase64(file)
        const ext = imageExtMap[file.type] || '.png'
        currentUploads.value.push({
          kind: 'image',
          data: base64String,
          name: file.name || `image${ext}`,
          size: file.size
        })
        continue
      }

      // 文档文件处理（Markdown / Word / PDF 等）
      if (isParseableFile(file.name)) {
        if (file.size > 20 * 1024 * 1024) {
          ElMessage.warning(`文件 ${file.name} 大小超过20MB限制`)
          continue
        }

        // 拖入的文件必须先拿到磁盘真实路径：Electron 32 起 Chromium 移除了非标准的
        // `File.path`，只剩文件名；按文件名去读必然 ENOENT（见 platform/droppedFile.ts）。
        const filePath = droppedFilePath(file)
        // 桌面端：经平台层读取并解析（docx / pdf / xlsx 等需宿主解析）；
        // 无路径时（网页 / 安卓 / 虚拟文件来源）只能读文本：文本类直接 file.text()，
        // 二进制文档明确提示 —— File.text() 会把 zip / PDF 字节按 UTF-8 解成乱码，不能当正文。
        let parsedContent = ''
        if (filePath && hasCapability('fs.pathRead')) {
          try {
            parsedContent = await getPlatform().fs.readText(filePath)
          } catch (e: any) {
            ElMessage.error(store.locales == 'zh'
              ? `文件 ${file.name} 读取失败：${e?.message || '未知错误'}`
              : `Failed to read ${file.name}: ${e?.message || 'unknown error'}`)
            continue
          }
        } else if (isBinaryDocumentName(file.name)) {
          ElMessage.warning(store.locales == 'zh'
            ? `无法读取 ${file.name}：没有拿到文件的磁盘路径。请在桌面版中拖入，或先另存为 Markdown / PDF 后再上传。`
            : `Cannot read ${file.name}: its disk path is unavailable. Drop it into the desktop app, or save it as Markdown / PDF first.`)
          continue
        } else {
          parsedContent = await file.text()
        }

        if (isReadFailureText(parsedContent)) {
          // 主进程把读失败当文本返回（Error reading file / Excel file …），不能当正文附上
          const reason = readFailureReason(parsedContent)
          ElMessage.error(store.locales == 'zh'
            ? `文件 ${file.name} 读取失败：${reason}`
            : `Failed to read ${file.name}: ${reason}`)
          continue
        }

        const charCount = parsedContent.length
        currentUploads.value.push({
          kind: 'file',
          data: '',
          name: file.name,
          size: file.size,
          path: filePath,
          parsedContent: parsedContent,
          charCount: charCount
        })
      } else {
        ElMessage.warning(`不支持的文件类型: ${file.name}`)
        continue
      }
    }

    if (currentUploads.value.length > 0 && !inputText.value.trim()) {
      const textInput = document.querySelector('.message-input') as HTMLTextAreaElement
      if (textInput) {
        textInput.focus()
      }
    }

  } catch (error) {
    console.error('文件上传失败:', error)
    ElMessage.error('文件/图片上传失败，请重试')
  }
}

// ==================== 拖入窗口上传（桌面端与网页端一致） ====================

/** 是否有文件正在拖过聊天界面（用于显示提示遮罩） */
const dropFilesActive = ref(false)
/** 进入/离开计数：dragleave 会在子元素间反复触发，用计数避免提示闪烁 */
let dragDepth = 0

/** 只接管「文件」拖拽：聊天列表行的 vuedraggable 排序（非 Files）不受影响 */
const isFileDrag = (e: DragEvent): boolean => {
  const types = e.dataTransfer?.types
  if (!types) return false
  return Array.from(types).includes('Files')
}

const onHomeDragEnter = (e: DragEvent) => {
  if (!isFileDrag(e)) return
  dragDepth++
  dropFilesActive.value = true
}

const onHomeDragOver = (e: DragEvent) => {
  if (!isFileDrag(e)) return
  // 必须 preventDefault，否则浏览器/Electron 会直接打开被拖入的文件
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  dropFilesActive.value = true
}

const onHomeDragLeave = (e: DragEvent) => {
  if (!isFileDrag(e)) return
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) dropFilesActive.value = false
}

const onHomeDrop = async (e: DragEvent) => {
  const files = Array.from(e.dataTransfer?.files || [])
  dragDepth = 0
  dropFilesActive.value = false
  if (!files.length) return
  e.preventDefault()
  await routeDroppedFiles(files)
}

/** 拖入文件的去向：检索模式下的 .kb 直接关联为知识库，其余作为待发送附件 */
const routeDroppedFiles = async (files: File[]) => {
  const chat = currentChat.value
  const isKb = (f: File) => f.name.toLowerCase().endsWith('.kb')
  if (chat?.mode === 'retrieval') {
    const kbs = files.filter(isKb)
    const others = files.filter((f) => !isKb(f))
    if (kbs.length) {
      if (isBrowser) {
        await addKbFiles(kbs)
      } else {
        const p = droppedFilePath(kbs[0])
        if (p) {
          chat.config.kbPath = p
          if (chat.config.kbTopK === undefined) chat.config.kbTopK = 5
          saveChats()
          ElMessage.success(store.locales == 'zh' ? `已关联知识库: ${kbs[0].name}` : `Knowledge base linked: ${kbs[0].name}`)
        } else {
          await addFilesAsUploads(kbs)
        }
      }
    }
    if (others.length) await addFilesAsUploads(others)
    return
  }
  await addFilesAsUploads(files)
}

const removeUpload = (index: number) => {
  currentUploads.value.splice(index, 1)
}

const clearAllUploads = () => {
  currentUploads.value = []
}

/** 从 currentUploads 构建消息内容（文件内容前置）和图片数据 */
const buildUserMessageFromUploads = (message: string): {
  content: string
  images: Array<string | Uint8Array | ArrayBuffer> | undefined
  fileAttachments: Array<{ name: string; content: string; charCount: number; path?: string }> | undefined
} => {
  const imageData: Array<string | Uint8Array | ArrayBuffer> = []
  const fileAttachments: Array<{ name: string; content: string; charCount: number; path?: string }> = []

  for (const item of currentUploads.value) {
    if (item.kind === 'file' && item.parsedContent) {
      fileAttachments.push({
        name: item.name,
        content: item.parsedContent,
        charCount: item.charCount || item.parsedContent.length,
        path: item.path
      })
    } else if (item.kind === 'image') {
      imageData.push(item.data)
    }
  }

  return {
    content: message,
    images: imageData.length > 0 ? imageData : undefined,
    fileAttachments: fileAttachments.length > 0 ? fileAttachments : undefined
  }
}

const openImagePreview = (imageData: string | Uint8Array | ArrayBuffer) => {
  previewImageSrc.value = getImageSrc(imageData)
  previewImageData.value = imageData
  showImagePreview.value = true
}

const closeImagePreview = () => {
  showImagePreview.value = false
  previewImageSrc.value = ''
  previewImageData.value = ''
}

const downloadImage = (imageSrc: string) => {
  const link = document.createElement('a')
  link.href = imageSrc
  link.download = `image_${Date.now()}.png`
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
}

const removeImageFromMessage = async (messageIndex: number, imageIndex: number) => {
  const before = currentChat.value
  const target = before.messages[messageIndex]
  if (!target) return
  if (before.__windowed) await hydrateChatFull(before)
  const chat = currentChat.value
  const index = chat.messages.findIndex((m: any) =>
    m === target ||
    (m?.role === target.role && Number(m?.timestamp) === Number(target.timestamp) && String(m?.requestId || '') === String(target.requestId || ''))
  )
  const message = chat.messages[index]
  if (message?.images) {
    message.images.splice(imageIndex, 1)
    if (message.images.length === 0) delete message.images
    saveChats()
  }
}

// ==================== 初始化 ====================

// 智能体运行状态周期对账（只在实际存在「执行中的智能体消息」时才真正扫描，空闲时零开销）：
// 事件触发式对账（挂载/切聊天/停止兜底）无法覆盖「主进程异常退出/异常停止后永远等不到 idle 事件」
// 的场景——没有周期兜底时，残留的执行中消息会让该聊天永久转圈且无法发送。
// 此 3s 定时器确保任何卡死的执行中消息最终被清理解锁（已生成记录保留）。
let agentReconcileTimer: ReturnType<typeof setInterval> | null = null
const stopAgentReconcileTimer = () => {
  if (agentReconcileTimer !== null) {
    clearInterval(agentReconcileTimer)
    agentReconcileTimer = null
  }
}
const startAgentReconcileTimer = () => {
  stopAgentReconcileTimer()
  agentReconcileTimer = setInterval(() => {
    // 快筛：执行中的智能体消息必然伴随 chat.isGenerating=true（启动与清理解锁成对出现），
    // 空闲时只做 O(聊天数) 的顶层判断，不深入消息数组，避免周期扫描拖慢大历史。
    const anyActive = (chats.value || []).some((c: any) => c && c.isGenerating === true)
    if (anyActive) reconcileAgentRuns()
  }, 3000)
}

// ==================== 自动化任务（到点投递到对话收件箱） ====================
const showSchedulePanel = ref(false)
/** 打开自动化任务：整块替换消息导航右侧的面板（对话 + 右侧栏）；再点一次收起 */
const openSchedulePanel = () => {
  showSchedulePanel.value = !showSchedulePanel.value
}
let unsubScheduleDeliver: (() => void) | null = null
// 当前会话关联的定时任务：右侧快捷按钮与「定时任务」标签页的数据源。
// 归属判断在纯函数 chatSchedules.ts 中，包含创建者、目标会话、涉及/实际投递会话。
const currentChatScheduleTasks = ref<ScheduleTask[]>([])
const currentChatSchedulesLoading = ref(false)
const currentChatHasSchedules = computed(() => currentChatScheduleTasks.value.length > 0)
let currentChatScheduleSeq = 0
let currentChatScheduleTimer: ReturnType<typeof setInterval> | null = null
const currentChatScheduleId = () => String(currentChat.value?.id || '')
const loadCurrentChatScheduleTasks = async () => {
  const seq = ++currentChatScheduleSeq
  const chatId = currentChatScheduleId()
  if (!chatId || !aikmIpcAvailable()) {
    currentChatScheduleTasks.value = []
    currentChatSchedulesLoading.value = false
    return
  }
  currentChatSchedulesLoading.value = true
  try {
    const res = await listSchedules({ limit: 500 })
    if (seq !== currentChatScheduleSeq) return
    currentChatScheduleTasks.value = schedulesForChat(res?.items || [], currentChatScheduleId())
  } catch {
    if (seq === currentChatScheduleSeq) currentChatScheduleTasks.value = []
  } finally {
    if (seq === currentChatScheduleSeq) currentChatSchedulesLoading.value = false
  }
}
watch(currentChatScheduleId, () => {
  currentChatScheduleTasks.value = []
  void loadCurrentChatScheduleTasks()
}, { immediate: true })

/** 应用任务指定的执行智能体：agentPresetId = 用该预设；agentMode='normal' = 不带预设的普通对话 */
const applyScheduledAgent = (chat: any, tpl: any): boolean => {
  if (!chat || !tpl) return false
  if (tpl.agentMode === 'normal') {
    chat.mode = 'normal'
    if (chat.config) delete chat.config.presetId
    return true
  }
  if (tpl.agentMode === 'agent2' || tpl.agentMode === 'skill') {
    chat.mode = tpl.agentMode
    if (chat.config) delete chat.config.presetId
    return true
  }
  if (tpl.agentPresetId || tpl.agentMode === 'agent') {
    chat.mode = 'agent'
    chat.config = { ...(chat.config || {}), ...(tpl.agentPresetId ? { presetId: String(tpl.agentPresetId) } : {}) }
    return true
  }
  return false
}

// 主进程只负责「到点」；这里才是真正的执行收件箱。队列落 localStorage，按 chatId 在原会话
// 后台续跑（不切当前聊天、不改输入框），并用 taskId@occurrence 幂等。
const scheduledRunQueue = ref<ScheduledRunItem[]>([])
const scheduledRunRunning = ref<Record<string, boolean>>({})
const scheduledRunning = new Set<string>()
let scheduledFlushTimer: ReturnType<typeof setTimeout> | null = null
let scheduledDeliverInFlight = false
const persistScheduledRunQueue = () => {
  try {
    const raw = serializeScheduledRunQueue(scheduledRunQueue.value)
    if (raw) localStorage.setItem(SCHEDULED_RUN_QUEUE_KEY, raw)
    else localStorage.removeItem(SCHEDULED_RUN_QUEUE_KEY)
  } catch { /* 存储满：本次仍可在内存中运行 */ }
}
const restoreScheduledRunQueue = () => {
  try {
    scheduledRunQueue.value = parseScheduledRunQueue(localStorage.getItem(SCHEDULED_RUN_QUEUE_KEY))
  } catch { scheduledRunQueue.value = [] }
}
const kickScheduledFlush = (delay = 0) => {
  if (scheduledFlushTimer) clearTimeout(scheduledFlushTimer)
  scheduledFlushTimer = setTimeout(() => { scheduledFlushTimer = null; flushScheduledRuns() }, Math.max(0, delay))
}
const isBackgroundAgentMode = (mode: unknown): boolean => mode === 'agent' || mode === 'agent2' || mode === 'skill'
const waitForChatIdle = async (chatId: string, timeoutMs = 2 * 60 * 60 * 1000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  // 给 send() 一点时间把 isGenerating / view.running 置起来，避免紧接着的首次检查误判已完成。
  await new Promise((r) => setTimeout(r, 80))
  while (Date.now() < deadline) {
    if (!isChatBusyById(chatId)) return true
    await new Promise((r) => setTimeout(r, 250))
  }
  return !isChatBusyById(chatId)
}
const waitForAgentViewIdle = async (viewId: string, timeoutMs = 2 * 60 * 60 * 1000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  await new Promise((r) => setTimeout(r, 80))
  while (Date.now() < deadline) {
    const view = agentBridge.get(viewId) as any
    if (!view || (view.status !== 'running' && view.status !== 'stopping')) return true
    await new Promise((r) => setTimeout(r, 250))
  }
  return false
}

/**
 * 让定时任务在原生会话里自动开一轮：
 * - 智能体类聊天（agent/agent2/skill）：直接把目标聊天传给 useAgentRun，不依赖 currentChat；
 * - 普通 / 知识库等旧模式：仅在目标聊天当前空闲且处于前台时走旧发送路径；
 * - 非前台普通聊天暂时留在持久队列，等用户切到该聊天后自动续走，不抢当前会话焦点。
 */
const runScheduledItem = async (chat: any, item: ScheduledRunItem) => {
  if (scheduledRunning.has(item.id)) return
  scheduledRunning.add(item.id)
  scheduledRunRunning.value = { ...scheduledRunRunning.value, [item.id]: true }
  try {
    const meta: AgentRunMeta = { scheduleId: item.taskId, scheduleAt: item.scheduledAt, approvalPolicy: 'never', isolatedInput: true }
    let view: any = null
    let summary = ''
    if (isBackgroundAgentMode(chat.mode)) {
      if (chat.mode === 'agent') view = await handleAgentMode(item.prompt, chat, meta)
      else view = await handleAgentLoopMode(item.prompt, chat, meta)
      if (!view) throw new Error('智能体会话未能启动')
      void reportScheduleExecution({ taskId: item.taskId, scheduledAt: item.scheduledAt, chatId: String(chat.id), status: 'running' }).catch(() => { /* 状态回报失败不中止任务 */ })
      const settled = await waitForAgentViewIdle(String(view.id))
      if (!settled) throw new Error('定时任务执行超时（2 小时）')
      const finalView: any = agentBridge.get(String(view.id))
      summary = String(finalView?.lastAssistantContent || '').trim()
    } else if (String(currentChat.value?.id || '') === String(chat.id) && !isChatBusyById(chat.id)) {
      await dispatchQueuedItem(chat.id, { id: item.id, at: Date.now(), text: item.prompt, display: item.prompt, mode: chat.mode })
      void reportScheduleExecution({ taskId: item.taskId, scheduledAt: item.scheduledAt, chatId: String(chat.id), status: 'running' }).catch(() => { /* 忽略 */ })
      const settled = await waitForChatIdle(String(chat.id))
      if (!settled) throw new Error('定时任务执行超时（2 小时）')
      const reply = [...(chat.messages || [])].reverse().find((m: any) => m?.role === 'assistant' && String(m?.content || '').trim())
      summary = String(reply?.content || '').trim()
    } else {
      return
    }
    void reportScheduleExecution({ taskId: item.taskId, scheduledAt: item.scheduledAt, chatId: String(chat.id), status: 'completed', ...(summary ? { summary: summary.slice(0, 500) } : {}) }).catch(() => { /* 忽略 */ })
    scheduledRunQueue.value = removeScheduledRun(scheduledRunQueue.value, item.id)
    persistScheduledRunQueue()
  } catch (e: any) {
    console.warn('[schedule] 定时任务执行失败，保留待重试:', e)
    const before = scheduledRunQueue.value.length
    const errText = e?.message || String(e)
    scheduledRunQueue.value = failScheduledRun(scheduledRunQueue.value, item.id, errText)
    persistScheduledRunQueue()
    if (scheduledRunQueue.value.length < before) {
      // 重试耗尽：不只写控制台，也在目标聊天和界面给出明确失败卡，避免静默放弃。
      void reportScheduleExecution({ taskId: item.taskId, scheduledAt: item.scheduledAt, chatId: String(chat.id), status: 'failed', error: errText }).catch(() => { /* 忽略 */ })
      const zh = store.locales == 'zh'
      chat.messages = [...(chat.messages || []), {
        role: 'assistant',
        content: zh ? `⚠️ 定时任务「${item.title || item.taskId}」执行失败：${errText}` : `⚠️ Scheduled task "${item.title || item.taskId}" failed: ${errText}`,
        timestamp: Date.now(),
      }]
      saveChats()
      ElMessage.error(zh ? `定时任务「${item.title || item.taskId}」已连续失败，已停止重试` : `Scheduled task "${item.title || item.taskId}" failed repeatedly and was stopped`)
    }
  } finally {
    scheduledRunning.delete(item.id)
    const next = { ...scheduledRunRunning.value }
    delete next[item.id]
    scheduledRunRunning.value = next
    kickScheduledFlush(300)
  }
}

/** 扫描所有聊天：某个聊天空闲就把它的下一条定时任务拉起来，互不阻塞、不切前台。 */
const flushScheduledRuns = () => {
  const now = Date.now()
  for (const item of [...scheduledRunQueue.value]) {
    if (scheduledRunning.has(item.id)) continue
    const chat: any = (chats.value || []).find((c: any) => String(c?.id) === String(item.chatId))
    if (!chat || isChatBusyById(chat.id)) continue
    const runnable = isBackgroundAgentMode(chat.mode)
      || String(currentChat.value?.id || '') === String(chat.id || '')
    if (!runnable) continue
    if (nextScheduledRunForChat([item], chat.id, now) !== item && (!item.nextAttemptAt || item.nextAttemptAt > now)) continue
    void runScheduledItem(chat, item)
  }
  if (scheduledRunQueue.value.some((x) => x.nextAttemptAt && x.nextAttemptAt > now)) kickScheduledFlush(5000)
}

/** 把一条待投递落进目标聊天；返回是否已确认（ack） */
const deliverScheduledItem = async (item: SchedulePendingItem) => {
  const p = item.pending
  const tpl: any = p.target.chatTemplate
  let chatId = p.target.chatId || ''
  // new_chat_once 的目标聊天已被删除：清空旧绑定，重新走“新建并复用”，
  // 不把任务永远卡在一个不存在的 chatId 上。
  if (chatId && !chats.value.some((c: any) => String(c?.id) === chatId)) {
    if (p.target.kind === 'new_chat_once') chatId = ''
  }
  if (!chatId) {
    // new_chat_once / new_chat：新建对话（可套用创建时快照的模型配置 / 工作区 / 智能体）
    const created: any = createNewChatData()
    if (tpl?.config && typeof tpl.config === 'object') created.config = { ...created.config, ...tpl.config }
    if (tpl) {
      if (tpl.workspace) { created.workspace = String(tpl.workspace); created.noWorkspace = false }
      else if (tpl.noWorkspace) created.noWorkspace = true
    }
    applyScheduledAgent(created, tpl)
    const title = String(p.target.title || p.title || '').trim()
    if (title) created.title = title
    chats.value = [created, ...chats.value]
    chatId = created.id
    saveChats()
  } else if (!chats.value.some((c: any) => String(c?.id) === chatId)) {
    // 目标对话已被删除：确认掉，避免永远 pending（任务本身保留，下次投递会用新对话）
    await ackScheduleDelivery({ taskId: item.taskId, scheduledAt: p.scheduledAt })
    return
  }
  // 投递到已有对话时，也按任务指定的智能体切换（否则「用什么智能体执行」这个选项形同虚设）
  const targetChat: any = chats.value.find((c: any) => String(c?.id) === chatId)
  if (targetChat && applyScheduledAgent(targetChat, tpl)) saveChats()
  // 关键：投递 ≠ 往消息数组塞一条不会执行的 user 消息。先落渲染层的持久执行收件箱，
  // 再向主进程确认；目标聊天不是当前会话或正忙，也会在原 chatId 后台自动开一轮。
  const runItem: ScheduledRunItem = {
    id: `${item.taskId}@${p.scheduledAt}`,
    taskId: item.taskId,
    scheduledAt: p.scheduledAt,
    chatId,
    prompt: p.prompt,
    title: item.title || p.title || '',
    createdAt: Date.now(),
    attempts: 0,
  }
  const queued = enqueueScheduledRun(scheduledRunQueue.value, runItem)
  if (queued.added) {
    scheduledRunQueue.value = queued.items
    persistScheduledRunQueue()
  }
  await ackScheduleDelivery({ taskId: item.taskId, scheduledAt: p.scheduledAt, chatId })
  flushScheduledRuns()
}

/** 拉取所有未确认的投递并落进收件箱（启动补投 + 收到广播时调用） */
const deliverScheduledPending = async () => {
  if (scheduledDeliverInFlight) return
  scheduledDeliverInFlight = true
  try {
    const { items } = await pendingScheduleDeliveries()
    for (const item of items) {
      try { await deliverScheduledItem(item) } catch (e) { console.warn('[schedule] 单条定时投递处理失败:', e) }
    }
  } catch { /* 非桌面端没有调度服务 */ } finally { scheduledDeliverInFlight = false }
}

/**
 * 输入区控件的图标模式：按「文字全部展开时的真实宽度」与当前可用宽度比较。
 * 不能只看左侧几个 chip：右侧发送 / 执行按钮、执行状态也会占宽；也不能用固定容器阈值，
 * 否则某些宽度会误判成两行。这里用一个隐藏克隆量出展开宽度，再决定是否收起文字。
 */
const measureComposerControls = () => {
  const el = composerControlsRef.value
  if (!el || !el.isConnected) return
  const clone = el.cloneNode(true) as HTMLElement
  clone.classList.remove('controls-icon-only')
  clone.style.position = 'absolute'
  clone.style.left = '-10000px'
  clone.style.top = '0'
  clone.style.visibility = 'hidden'
  clone.style.pointerEvents = 'none'
  clone.style.width = 'max-content'
  clone.style.maxWidth = 'none'
  clone.style.flexWrap = 'nowrap'
  el.parentElement?.appendChild(clone)
  const needed = clone.scrollWidth || clone.getBoundingClientRect().width
  clone.remove()
  const next = needed > el.clientWidth + 0.5
  if (next !== composerControlsIconOnly.value) composerControlsIconOnly.value = next
}

const scheduleMeasureComposerControls = () => {
  if (composerControlsFrame) return
  composerControlsFrame = requestAnimationFrame(() => {
    composerControlsFrame = 0
    measureComposerControls()
  })
}

onMounted(() => {
  void nextTick(() => {
    const el = composerControlsRef.value
    if (!el) return
    if (typeof ResizeObserver !== 'undefined') {
      composerControlsObserver = new ResizeObserver(() => scheduleMeasureComposerControls())
      composerControlsObserver.observe(el)
    }
    if (typeof MutationObserver !== 'undefined') {
      composerControlsMutations = new MutationObserver(() => scheduleMeasureComposerControls())
      composerControlsMutations.observe(el, { childList: true, subtree: true, characterData: true })
    }
    scheduleMeasureComposerControls()
  })
})

onBeforeUnmount(() => {
  composerControlsObserver?.disconnect()
  composerControlsObserver = null
  composerControlsMutations?.disconnect()
  composerControlsMutations = null
  if (composerControlsFrame) cancelAnimationFrame(composerControlsFrame)
  composerControlsFrame = 0
})

onMounted(async () => {
  // 初次渲染后立即恢复/渲染已有消息里的 mermaid 图
  void nextTick(() => refreshRenderedMermaid())
  // 空聊天输入区居中：按消息区高度算位移（窗口缩放 / 输入框高度变化时由 ResizeObserver 重算）
  updateComposerShift()
  if (typeof ResizeObserver !== 'undefined') {
    composerResizeObserver = new ResizeObserver(() => updateComposerShift())
    const mainEl = messageContainer.value?.parentElement
    if (mainEl) composerResizeObserver.observe(mainEl)
    const inputEl = document.querySelector('.input-area') as HTMLElement | null
    if (inputEl) composerResizeObserver.observe(inputEl)
  }
  window.addEventListener('resize', updateComposerShift)
  // 手机模式（细长窗口或窄窗口）：列表/对话整屏切换；高宽比判定与窗口监听见 useTallLayout
  if (isFirstInit || chats.value.length === 0) {
    await loadChatsFromStorage()
  }
  migrateChatPermissions()
  // 待执行队列从存储恢复（只保留仍存在的聊天），并尝试续发已空闲聊天的条目
  restorePendingQueue(new Set((chats.value || []).map((c: any) => String(c?.id ?? ''))))
  void flushPendingQueue()
  restoreScheduledRunQueue()
  flushScheduledRuns()
  // agent 事件订阅：把「step 边界」信号投影给队列（决定排队消息何时投给正在跑的 agent）
  subscribeAgentStepSignals()
  // 周期对账兜底：异常停止/主进程失联导致收尾事件缺失时，自动清转圈解锁聊天
  startAgentReconcileTimer()
  // 监听设置页「清空聊天记录」事件
  window.addEventListener('ai-chats-cleared', onAiChatsCleared)
  // 关窗 / 刷新前把防抖中的存档同步送出去（invoke 可能来不及，用 send）
  window.addEventListener('beforeunload', onBeforeUnloadChatArchive)
  // 自动化任务：启动补投 + 订阅主进程的到点投递
  unsubScheduleDeliver = onScheduleEvent({
    changed: () => { void loadCurrentChatScheduleTasks() },
    deliver: () => { void deliverScheduledPending() },
  })
  currentChatScheduleTimer = setInterval(() => { void loadCurrentChatScheduleTasks() }, 15000)
  void deliverScheduledPending()
  // 监听设置独立窗口的聊天记录变更（导入/清空）→ 从本地存档重新加载
  unsubChatsChanged = getPlatform().events.on('chats-changed', onChatsChangedRemote)
  // 网页端（局域网共享）：拉取主机能力概览，决定可用对话模式（默认只含 普通 + 知识库）
  void refreshLanHostGuestInfo()
  checkCurrentModelConnection()
  if (isFirstInit) {
    // 首次初始化：普通聊天可从主进程磁盘缓冲续接（应用重启后恢复完整回答）
    resumeActiveChat()
  } else {
    // 重进模块：后台技能/工作流/普通流式仍写入共享 chats，恢复现场即可
    restoreExecutionView()
  }
  
  // 监听 store.skillsPath 的变化
  watch(() => store.skillsPath, async (newPath) => {
    // 智能体模式（含已并入的技能模式）需要技能目录：变化时重新加载
    if ((currentChat.value.mode === 'agent2' || currentChat.value.mode === 'skill') && newPath) {
      await loadSkills()
    }
  })
  
  watch(() => currentChat.value.messages.length, () => {
    if (currentChat.value.isGenerating || isExecuting.value) {
      scrollToBottom()
    }
  }, { immediate: true })
  
  watch(() => currentChat.value.isGenerating, (newVal) => {
    if (newVal) {
      autoScrollEnabled.value = true
      scrollToBottom()
      // 智能体模式不显示"正在生成回复"指示（agent 循环自带状态，避免 fa-refresh 残留）
      if (currentChat.value.mode === 'agent2' || currentChat.value.mode === 'skill' || currentChat.value.mode === 'agent') {
        return
      }
      // 设置初始步骤
      if (!globalExecutionState.value.currentStep) {
        setStep(store.locales == 'zh' ? '正在生成回复...' : 'Generating response...', 'fa fa-refresh fa-spin', 'step-generating')
      }
    } else {
      // 不清空步骤，让 onComplete 处理
    }
  })
  
  watch(() => currentChat.value.config, (newConfig) => {
    currentChat.value.online = false
    saveChats()
  }, { deep: true })
  
  watch(() => isExecuting.value, (newVal) => {
    if (newVal) {
      autoScrollEnabled.value = true
      scrollToBottom()
    }
  })

  // 待执行队列：运行中只排队，不自动投递；点「插话发送」才进 steer（与 DSH QueueDock 一致）。
  // 本轮收尾后，剩余条目回退为新一轮任务发送。
  watch(
    () => (chats.value || []).map((c: any) => (c?.isGenerating ? 1 : 0)).join('') + '|' +
      ((globalExecutionState.value.isExecuting ? globalExecutionState.value.chatId : '') || '') + '|' +
      (swarmRunning.value ? String(swarmRunChatId.value || '') : ''),
    (state, prev) => {
      // 由「执行中」变为「空闲」的时刻：清理残留 inbox（见上第 3 条）
      if (state !== prev) dropLeftoverInboxForIdleChats()
      void flushPendingQueue()
      flushScheduledRuns()
    }
  )
  // 非智能体的旧模式目标只能在当前前台运行：用户切到该聊天且空闲时自动续走
  watch(() => currentChat.value?.id, () => { kickScheduledFlush(0) })

  // 如果当前聊天是智能体模式（含已并入的技能模式），加载技能目录供 $技能名 触发
  if (currentChat.value.mode === 'agent2' || currentChat.value.mode === 'skill') {
    await loadSkills()
  }

  // 智能体运行状态对账：仅在本模块挂载（打开/重进）时跑一次——
  // 清理「主进程已结束但仍转圈/锁定」的残留状态，并恢复切模块期间漏掉的实时投影
  void nextTick(() => reconcileAgentRuns())
  
  // 点击外部关闭 Agent 预设选择浮层
  document.addEventListener('mousedown', onDocMouseDownForPresetPicker)
  
})

onBeforeUnmount(() => {
  flushChatDraft()
  clearPendingMermaidRender()
  // 停掉周期对账定时器（重新挂载会重新启动）
  stopAgentReconcileTimer()
  // 空聊天位移的监听清理
  composerResizeObserver?.disconnect()
  composerResizeObserver = null
  window.removeEventListener('resize', updateComposerShift)
  store.saveConfig()
  window.removeEventListener('ai-chats-cleared', onAiChatsCleared)
  window.removeEventListener('beforeunload', onBeforeUnloadChatArchive)
  unsubScheduleDeliver?.()
  unsubScheduleDeliver = null
  if (currentChatScheduleTimer) { clearInterval(currentChatScheduleTimer); currentChatScheduleTimer = null }
  if (scheduledFlushTimer) { clearTimeout(scheduledFlushTimer); scheduledFlushTimer = null }
  unsubChatsChanged?.()
  unsubChatsChanged = null
  if (scrollTimeout.value) {
    clearTimeout(scrollTimeout.value)
  }
  if (connectionTestTimeout.value) {
    clearTimeout(connectionTestTimeout.value)
  }
  // 切模块卸载：不中断技能/工作流执行、不中止 AI 会话——后台执行与普通流式
  // 继续写入模块级共享 chats，重进组件自动恢复实时状态
  // 仅持久化现场（供整体重启后恢复）
  saveChats()
  // 防抖中的最后一份必须同步送出：unmount 后 IPC 可能已来不及
  flushChatArchiveSync(chats.value)
  
  // 清理 Agent 预设浮层外部点击监听
  document.removeEventListener('mousedown', onDocMouseDownForPresetPicker)

  // 退订全部 agent 会话的流式订阅（不中断主进程执行；重进组件会重新订阅）
  disposeAgentRun?.()
  // 退订队列用的 step 边界事件订阅（重进组件会重新订阅）
  unsubAgentStepEvents?.()
  unsubAgentStepEvents = null
  
  // 语音输入统一由 App.vue 的全局语音输入负责（麦克风 / 热键 / ASR 实例）
})

// ==================== 技能相关函数 ====================

// 加载技能
const loadSkills = async (forceRefresh: boolean = false) => {
  if (!store.skillsPath) {
    //console.warn('技能路径未配置')
    return
  }
  
  if (!forceRefresh && availableSkills.value.length > 0) {
    //console.log('技能已加载，跳过扫描')
    return
  }
  
  skillLoading.value = true
  try {
    availableSkills.value = await skillManager.loadSkills(store.skillsPath)
    
    if (availableSkills.value.length > 0) {
      const skillNames = availableSkills.value.map(s => s.name).join(', ')
      //console.log(`可用技能: ${skillNames}`)
      
      // 智能体模式（agent2）：技能仅作静默预加载，不显示 step-success 成功指示
      if (currentChat.value.mode === 'agent2' || currentChat.value.mode === 'skill') {
        globalExecutionState.value.currentStep = ''
        globalExecutionState.value.stepIcon = ''
        globalExecutionState.value.stepIndicatorClass = ''
      } else {
        globalExecutionState.value.currentStep = store.locales == 'zh' 
          ? `已加载 ${availableSkills.value.length} 个技能`
          : `Loaded ${availableSkills.value.length} skills`
        globalExecutionState.value.stepIcon = 'fa fa-check-circle'
        globalExecutionState.value.stepIndicatorClass = 'step-success'
        
        setTimeout(() => {
          if (globalExecutionState.value.currentStep.includes('技能') || globalExecutionState.value.currentStep.includes('skill')) {
            globalExecutionState.value.currentStep = ''
          }
        }, 3000)
      }
    } else {
      console.warn('未找到任何技能文件')
      globalExecutionState.value.currentStep = store.locales == 'zh' 
        ? '未找到技能文件'
        : 'No skills found'
      globalExecutionState.value.stepIcon = 'fa fa-exclamation-triangle'
      globalExecutionState.value.stepIndicatorClass = 'step-error'
      
      setTimeout(() => {
        if (globalExecutionState.value.currentStep.includes('技能') || globalExecutionState.value.currentStep.includes('skill')) {
          globalExecutionState.value.currentStep = ''
        }
      }, 3000)
    }
  } catch (error) {
    console.error('加载技能失败:', error)
    globalExecutionState.value.currentStep = store.locales == 'zh' 
      ? '技能加载失败'
      : 'Skill loading failed'
    globalExecutionState.value.stepIcon = 'fa fa-exclamation-circle'
    globalExecutionState.value.stepIndicatorClass = 'step-error'
    
    setTimeout(() => {
      if (globalExecutionState.value.currentStep.includes('技能') || globalExecutionState.value.currentStep.includes('skill')) {
        globalExecutionState.value.currentStep = ''
      }
    }, 3000)
    
    availableSkills.value = []
  } finally {
    skillLoading.value = false
  }
}

// ==================== Agent 预设模式 ====================

// Agent 预设选择浮层显示状态
const showAgentPresetPicker = ref(false)

/**
 * 浮层打开期间定时刷新主机能力：主机改动「可用智能体 / 模式 / 工具」后，
 * 网页端不刷新页面也能看到更新（请求已加时间戳防缓存，主机会在现场重新下发一次）。
 */
let lanHostInfoTimer: ReturnType<typeof setInterval> | null = null
watch(showAgentPresetPicker, (open) => {
  if (lanHostInfoTimer) { clearInterval(lanHostInfoTimer); lanHostInfoTimer = null }
  if (open && isBrowser) {
    void refreshLanHostGuestInfo()
    lanHostInfoTimer = setInterval(() => void refreshLanHostGuestInfo(), 8000)
  }
})

/** 选择普通模式：清空预设，走通用 agent 循环（agent2 语义） */
const selectGeneralAgent = () => {
  currentChat.value.mode = 'agent2'
  currentChat.value.config.presetId = undefined
  currentChat.value.config.workflowPath = undefined
  currentChat.value.config.workflowData = undefined
  currentChat.value.config.kbPath = undefined
  showAgentPresetPicker.value = false
  saveChats()
}

/** 选择预设：切换当前聊天为 Agent 预设模式，并应用预设的模型配置。
 *  写回聊天配置 → 右上角「模型来源/模型种类」随预设一起更新；
 *  之后在右上角改动来源/模型时，执行以右上角（聊天配置）为准。
 *  预设「跟随默认」时不写具体来源 / 模型（留空 = 跟随全局），否则换全局模型后会被存档里的旧值钉住。 */
const selectAgentPreset = (preset: any) => {
  currentChat.value.mode = 'agent'
  currentChat.value.config.presetId = preset.id
  // 选中预设 = 以预设的模型配置为准；之前的聊天级手动覆盖一并失效
  currentChat.value.config.llmPinned = false
  const followsDefault = presetFollowsDefaultLlm(preset)
  if (followsDefault) {
    currentChat.value.config.llmType = ''
    currentChat.value.config.model = ''
    currentChat.value.config.customSourceIndex = undefined
  } else {
    const presetType = normalizeLlmType(preset.llmType) || currentChat.value.config.llmType || store.AIconfig.llm.type
    currentChat.value.config.llmType = presetType
    currentChat.value.config.model = preset.model || ''
    // 预设本身不绑定具体自定义来源（跟随全局激活来源）：切到 custom 预设时让右上角跟随该来源
    if (presetType === 'custom') {
      currentChat.value.config.customSourceIndex = store.AIconfig.llm.custom?.activeIndex ?? 0
    }
  }
  currentChat.value.config.temperature = typeof preset.temperature === 'number' ? preset.temperature : currentChat.value.config.temperature
  // 清除其他模式配置
  currentChat.value.config.workflowPath = undefined
  currentChat.value.config.workflowData = undefined
  currentChat.value.config.kbPath = undefined
  showAgentPresetPicker.value = false
  saveChats()
}

// ==================== 知识库模式切换 ====================

const selectKnowledgeBase = async () => {
  // 浏览器环境（LAN 共享）：弹出「共享知识库（主机目录）/ 上传自己的文件」选择浮层
  if (!hasCapability('dialog.native')) {
    await toggleSharedKbPicker()
    return
  }
  // 如果已经是检索模式，可以选择新的知识库或退出
  if (currentChat.value.mode === 'retrieval') {
    try {
      const filePath = await getPlatform().dialog.pickFile()
      if (filePath == null) {
        // 如果取消选择，退出检索模式
        currentChat.value.mode = 'normal'
        currentChat.value.config.kbPath = undefined
      } else if (filePath && filePath.endsWith('.kb')) {
        currentChat.value.config.kbPath = filePath
        if (currentChat.value.config.kbTopK === undefined) {
          currentChat.value.config.kbTopK = 5
        }
        console.log(`已关联知识库: ${filePath}`)
      } else if (filePath && !filePath.endsWith('.kb')) {
        ElMessage.warning('请选择.kb格式的知识库文件')
        return
      }
    } catch (error) {
      console.error('选择知识库文件失败:', error)
    }
  } else {
    // 切换到检索模式
    try {
      const filePath = await getPlatform().dialog.pickFile()
      if (filePath && filePath.endsWith('.kb')) {
        currentChat.value.mode = 'retrieval'
        // 清除其他模式的配置
        currentChat.value.config.workflowPath = undefined
        currentChat.value.config.workflowData = undefined
        currentChat.value.config.kbPath = filePath
        if (currentChat.value.config.kbTopK === undefined) {
          currentChat.value.config.kbTopK = 5
        }
        console.log(`已关联知识库: ${filePath}`)
      } else if (filePath && !filePath.endsWith('.kb')) {
        ElMessage.warning('请选择.kb格式的知识库文件')
      }
    } catch (error) {
      console.error('选择知识库文件失败:', error)
    }
  }
  saveChats()
}

// ==================== 浏览器模式：知识库退化为上传文件 ====================

// 加载主机共享目录中的 .kb（浏览器模式；由局域网 HTTP 服务提供）
const loadSharedKbs = async () => {
  sharedKbLoading.value = true
  try {
    const res = await listSharedKbs()
    sharedKbList.value = res.files || []
    return res.enabled
  } catch (e) {
    console.warn('获取共享知识库失败:', e)
    sharedKbList.value = []
    return false
  } finally {
    sharedKbLoading.value = false
  }
}

// 切换「共享知识库 / 上传」浮层（点击知识库标签触发）
const toggleSharedKbPicker = async () => {
  const next = !showSharedKbPicker.value
  closeComposerPanels()
  showSharedKbPicker.value = next
  if (showSharedKbPicker.value) await loadSharedKbs()
}

// 选用主机共享目录中的某个 .kb 作为本聊天知识库（与「上传文件」互斥）
const pickSharedKb = async (name: string, size?: number) => {
  const chat = currentChat.value
  chat.mode = 'retrieval'
  chat.config.sharedKb = { name, size }
  chat.config.kbFiles = []
  chat.config.kbPath = undefined
  chat.config.workflowPath = undefined
  chat.config.workflowData = undefined
  chat.config.presetId = undefined
  showSharedKbPicker.value = false
  saveChats()
  ElMessage.success(store.locales == 'zh' ? `已使用共享知识库：${name}` : `Using shared KB: ${name}`)
}

// 打开浏览器知识库文件选择器（无文件直接上传，有文件询问上传更多或清除）
const openKbFilePicker = async () => {
  // 走「上传自己的文件」入口：清除已关联的共享 .kb（二者互斥）
  currentChat.value.config.sharedKb = undefined
  const files = currentChat.value.config.kbFiles || []
  if (files.length > 0) {
    try {
      await ElMessageBox.confirm(
        store.locales == 'zh' ? '已有上传的 .kb 知识库，是否继续上传更多 .kb 文件？' : '.kb knowledge base already uploaded, upload more .kb files?',
        store.locales == 'zh' ? '知识库管理' : 'Knowledge Base',
        {
          confirmButtonText: store.locales == 'zh' ? '上传更多' : 'Upload More',
          cancelButtonText: store.locales == 'zh' ? '清除全部' : 'Clear All',
          distinguishCancelAndClose: true,
          type: 'info'
        }
      )
      // 确认 → 上传更多
      kbFileInput.value?.click()
    } catch (action: any) {
      // 取消（清除全部按钮）→ 清除；关闭弹窗 → 不处理
      if (action === 'cancel') {
        clearKbFiles()
      }
    }
    return
  }
  kbFileInput.value?.click()
}

// 清除浏览器模式的知识库（共享 .kb 与上传文件都清掉）
const clearKbFiles = () => {
  currentChat.value.config.kbFiles = []
  currentChat.value.config.sharedKb = undefined
  saveChats()
  ElMessage.info(store.locales == 'zh' ? '已清除知识库' : 'Knowledge base cleared')
}

// 浏览器模式知识库文件上传处理：读取文件内容持久化到当前聊天的 kbFiles
const handleKbFileUpload = async (event: Event) => {
  const target = event.target as HTMLInputElement
  const files = target.files
  if (!files || files.length === 0) return
  await addKbFiles(Array.from(files))
  target.value = ''
}

/** 把 .kb 加入当前聊天的知识库（上传按钮与「拖入窗口」共用） */
const addKbFiles = async (files: File[]) => {
  if (!files.length) return
  try {
    const chat = currentChat.value
    // 确保处于检索模式
    if (chat.mode !== 'retrieval') {
      chat.mode = 'retrieval'
      chat.config.workflowPath = undefined
      chat.config.workflowData = undefined
      chat.config.presetId = undefined
    }
    if (!chat.config.kbFiles) chat.config.kbFiles = []
    // 选择了上传自己的文件 → 清除主机共享 .kb（二者互斥）
    chat.config.sharedKb = undefined
    const MAX_KB_FILE = 50 * 1024 * 1024
    for (const file of files) {
      // 知识库模式仅允许 .kb；其他类型文件请切到「普通」模式作为附件上传
      if (!file.name.toLowerCase().endsWith('.kb')) {
        ElMessage.warning(store.locales == 'zh'
          ? `知识库模式仅支持 .kb 知识库文件（已跳过: ${file.name}）。其他类型文件请切换到「普通」模式作为附件上传。`
          : `KB mode only accepts .kb files (skipped: ${file.name}). Upload other files as attachments in Normal mode.`)
        continue
      }
      if (file.size > MAX_KB_FILE) {
        ElMessage.warning(`文件 ${file.name} 大小超过50MB限制`)
        continue
      }
      try {
        const text = await file.text()
        if (!text || text.length === 0) {
          ElMessage.warning(store.locales == 'zh' ? `文件 ${file.name} 内容为空` : `File ${file.name} is empty`)
          continue
        }
        // 校验为有效的 .kb（JSON 且含 blocks）
        let parsed: any = null
        try { parsed = JSON.parse(text) } catch { parsed = null }
        if (!parsed || !Array.isArray(parsed.blocks) || parsed.blocks.length === 0) {
          ElMessage.warning(store.locales == 'zh' ? `文件 ${file.name} 不是有效的 .kb 知识库` : `${file.name} is not a valid .kb file`)
          continue
        }
        chat.config.kbFiles.push({ name: file.name, content: text, charCount: text.length })
      } catch (e) {
        console.error(`读取文件 ${file.name} 失败:`, e)
        ElMessage.error(store.locales == 'zh' ? `文件 ${file.name} 读取失败` : `Failed to read ${file.name}`)
      }
    }
    if (chat.config.kbFiles.length > 0) {
      ElMessage.success(store.locales == 'zh' ? `已添加 ${chat.config.kbFiles.length} 个 .kb 知识库文件` : `${chat.config.kbFiles.length} .kb file(s) added as knowledge base`)
    }
    saveChats()
  } catch (e) {
    console.error('知识库文件上传失败:', e)
    ElMessage.error(store.locales == 'zh' ? '知识库文件上传失败' : 'Knowledge base file upload failed')
  }
}

// 上传按钮点击：普通模式上传附件；浏览器知识库模式上传知识库文件
const onUploadClick = () => {
  if (isBrowser && currentChat.value.mode === 'retrieval') {
    kbFileInput.value?.click()
  } else {
    triggerFileUpload()
  }
}

// 浏览器知识库模式已关联标签显示文本
const getKbLinkedLabel = (): string => {
  if (isBrowser) {
    const shared = currentChat.value.config.sharedKb
    if (shared?.name) return shared.name
    const files = currentChat.value.config.kbFiles || []
    if (files.length === 0) return store.locales == 'zh' ? '选择共享知识库或上传 .kb...' : 'Shared KB or upload .kb...'
    if (files.length === 1) return files[0].name
    return store.locales == 'zh' ? `已上传 ${files.length} 个文件` : `${files.length} files`
  }
  const kbPath = currentChat.value.config.kbPath
  return kbPath ? getLinkedFileName(kbPath) : (store.locales == 'zh' ? '选择知识库...' : 'Select KB...')
}

// 浏览器知识库模式已关联标签是否为空
const getKbLinkedEmpty = (): boolean => {
  if (isBrowser) {
    return !currentChat.value.config.sharedKb && (currentChat.value.config.kbFiles || []).length === 0
  }
  return !currentChat.value.config.kbPath
}

// 上传按钮标题（浏览器知识库模式提示上传文件作为知识库）
const getUploadButtonTitle = (): string => {
  if (isBrowser && currentChat.value.mode === 'retrieval') {
    return store.locales == 'zh' ? '上传 .kb 知识库文件（web 知识库仅支持 .kb）' : 'Upload .kb KB file (web KB mode only accepts .kb)'
  }
  return store.locales == 'zh' ? '上传文件或图片（普通模式附件）' : 'Upload File or Image (attachments in Normal mode)'
}

// ==================== 工作流模式切换 ====================

const selectWorkflow = async () => {
  // 浏览器环境不支持文件选择
  if (!hasCapability('dialog.native')) {
    ElMessage.warning(store.locales=='zh' ? '文件选择仅桌面版支持' : 'File selection is only supported in desktop app')
    return
  }
  // 如果已经是工作流模式，可以选择新的工作流或退出
  if (currentChat.value.mode === 'workflow') {
    try {
      const filePath = await getPlatform().dialog.pickFile({
        filters: [
          { name: '工作流文件', extensions: ['yml', 'yaml'] },
          { name: '所有文件', extensions: ['*'] }
        ]
      })
      
      if (filePath == null) {
        // 如果取消选择，退出工作流模式
        currentChat.value.mode = 'normal'
        currentChat.value.config.workflowPath = undefined
        currentChat.value.config.workflowData = undefined
        workflowError.value = false
      } else if (filePath && isFlowDslPath(filePath)) {
        await loadWorkflowFile(filePath)
      } else if (filePath) {
        ElMessage.warning(store.locales=='zh' ? '请选择 .flow.yml 格式的工作流文件' : 'Please pick a .flow.yml workflow file')
      }
    } catch (error: any) {
      console.error('选择工作流文件失败:', error)
    }
  } else {
    // 切换到工作流模式
    try {
      const filePath = await getPlatform().dialog.pickFile({
        filters: [
          { name: '工作流文件', extensions: ['yml', 'yaml'] },
          { name: '所有文件', extensions: ['*'] }
        ]
      })
      
      if (filePath && isFlowDslPath(filePath)) {
        currentChat.value.mode = 'workflow'
        // 清除其他模式的配置
        currentChat.value.config.kbPath = undefined
        await loadWorkflowFile(filePath)
      } else if (filePath) {
        ElMessage.warning(store.locales=='zh' ? '请选择 .flow.yml 格式的工作流文件' : 'Please pick a .flow.yml workflow file')
      }
    } catch (error: any) {
      console.error('选择工作流文件失败:', error)
    }
  }
  saveChats()
}

// ==================== 对话模式下拉框切换 ====================

// 模式下拉显示值：内部 mode 'agent2'（普通模式）在下拉中显示为 'agent'（智能体）
const modeSelectValue = computed(() => {
  return currentChat.value.mode === 'agent2' ? 'agent' : currentChat.value.mode
})

// 模式下拉选项（普通 / 知识库 / 工作流 / 智能体）
// 「智能体」= 普通模式（agent2 语义，默认）与 Agent 预设（agent）的统一入口：
// 选择「智能体」默认走普通模式，可在旁边的预设选择器中切换为某个预设。
const modeOptions = computed(() => {
  const isZh = store.locales == 'zh'
  const settings = readChatModeSettings(store.AIconfig)
  const enabled = new Set(settings.enabled)
  const current = modeSelectValue.value
  const all = CHAT_MODE_DEFS
    .filter((d) => enabled.has(d.value) || d.value === current)
    .map((d) => ({ value: d.value, label: isZh ? d.labelZh : d.labelEn }))
  // 浏览器模式（LAN 共享）：可用模式由主机「设置 → 协作 → 权限」的访客白名单决定
  // （默认只读 = 普通 + 知识库）。智能体模式由主机侧桥接（循环在主机跑，工具白名单/沙箱由主机定）。
  if (isBrowser) {
    const browserImplemented = new Set(['normal', 'retrieval', 'agent'])
    // 模式白名单来自主机（/api/agent/info，取不到时用上次缓存）；未取到时回退本机存档（旧行为）
    const allow = new Set<string>(hostGuestModes.value)
    // 兜底：主机把模式全关掉时至少保留「普通」，否则聊天无法使用
    if (!allow.size) allow.add('normal')
    return all.filter(m => browserImplemented.has(m.value) && allow.has(m.value))
  }
  return all
})

// ==================== 输入区统一「chip + 自研面板」 ====================
// 原生 select 在窄窗口无法收成图标，且输入区几个浮层（工作区 / 模式 / 模型 / 关联项）样式各异。
// 这里把模式 / 检索策略 / 集群运行方式也改成 chip + 面板，并统一用 .composer-chip / .composer-panel，
// 窄窗口（CSS 断点 560px）下所有 chip 自动收成图标（文字与箭头隐藏），点击仍弹出同一套面板。
const showModePicker = ref(false)
const showStrategyPicker = ref(false)
const showSwarmRunModePicker = ref(false)
const showPermissionPicker = ref(false)

/** 权限控件只在真正会调工具的会话模式展示；LAN 访客由主机的协作权限决定，不在访客端改。 */
const showsPermissionChip = computed(() =>
  !isBrowser && !!currentChat.value
  && ['agent', 'agent2', 'skill', 'swarm'].includes(String(currentChat.value.mode || '')))
const ensureChatPermission = (chat: any): PermissionSelection => {
  const cfg: any = chat?.config || (chat.config = {})
  if (cfg.permissionPreset === undefined && cfg.sandboxMode === undefined && cfg.approvalPolicy === undefined) {
    const def = defaultSelectionFromGlobal(store.pythonSandbox || (store.TrustedPython ? 'trusted' : 'safe'))
    Object.assign(cfg, applySelectionToConfig(cfg, def))
    return def
  }
  return resolveChatPermission(cfg, store.pythonSandbox)
}
const currentPermission = computed<PermissionSelection>(() => {
  const chat: any = currentChat.value
  if (!chat) return defaultSelectionFromGlobal('workspace')
  return resolveChatPermission(chat.config, store.pythonSandbox || (store.TrustedPython ? 'trusted' : 'safe'))
})
const currentPermissionMeta = computed(() => presetMeta(currentPermission.value.preset))
const permissionLabel = computed(() => store.locales == 'zh' ? currentPermissionMeta.value.labelZh : currentPermissionMeta.value.labelEn)
const permissionChipTitle = computed(() => {
  const p = currentPermission.value
  const desc = store.locales == 'zh' ? currentPermissionMeta.value.descriptionZh : currentPermissionMeta.value.descriptionEn
  return `${store.locales == 'zh' ? '会话权限' : 'Session permissions'}：${permissionLabel.value}（${p.sandboxMode} + approval ${p.approvalPolicy}）\n${desc}\n${permissionBackendSummary.value}\n${store.locales == 'zh' ? '点击切换（仅影响本聊天，下一条工具调用/下一轮生效）' : 'Click to change (this chat only; applies to the next tool call/turn)'}`
})
const permissionBackendSummary = computed(() => {
  const mode = currentPermission.value.sandboxMode
  if (mode === 'danger-full-access') return store.locales == 'zh' ? '后端：unrestricted · enforcement: none（无系统级隔离）' : 'Backend: unrestricted · enforcement: none (no OS isolation)'
  return store.locales == 'zh'
    ? '文件工具：app-path-policy（partial/本次调用强制） · shell：direct-shell（本轮未获批则拒绝） · Python：python-interpreter-guard（partial）'
    : 'Files: app-path-policy (partial/this call) · shell: direct-shell (denied unless granted) · Python: python-interpreter-guard (partial)'
})
const togglePermissionPicker = () => {
  if (isAnyExecuting.value || !showsPermissionChip.value) return
  const next = !showPermissionPicker.value
  closeComposerPanels()
  showPermissionPicker.value = next
}
const selectPermissionPreset = (id: PermissionPresetId) => {
  const sel = selectionOfPreset(id)
  if (!sel) return
  const chat: any = currentChat.value
  if (!chat) return
  Object.assign(chat.config, applySelectionToConfig(chat.config, sel))
  showPermissionPicker.value = false
  saveChats()
  const meta = presetMeta(id)
  ElMessage.success(store.locales == 'zh'
    ? `已切换为「${meta.labelZh}」：${sel.sandboxMode} + approval ${sel.approvalPolicy}（仅当前聊天）`
    : `Permissions set to ${meta.labelEn}: ${sel.sandboxMode} + approval ${sel.approvalPolicy} (this chat only)`)
}
/** 旧聊天/旧存档首次启动时 pin 一份权限快照；此后改全局默认不再影响旧聊天（对齐 DSH）。 */
const migrateChatPermissions = () => {
  let changed = false
  for (const chat of (chats.value || []) as any[]) {
    if (!chat?.config) continue
    if (chat.config.permissionPreset === undefined && chat.config.sandboxMode === undefined && chat.config.approvalPolicy === undefined) {
      const def = defaultSelectionFromGlobal(store.pythonSandbox || (store.TrustedPython ? 'trusted' : 'safe'))
      Object.assign(chat.config, applySelectionToConfig(chat.config, def))
      changed = true
    }
  }
  if (changed) saveChats()
}

/** 关闭输入区所有自研面板（打开一个前先清掉其它，避免叠层） */
const closeComposerPanels = () => {
  showModePicker.value = false
  showStrategyPicker.value = false
  showSwarmRunModePicker.value = false
  showPermissionPicker.value = false
  showWorkspacePicker.value = false
  showAgentPresetPicker.value = false
  showSharedKbPicker.value = false
  showSwarmMemberPicker.value = false
  agentPickerQuery.value = ''
  closeModelPicker()
}

/** 各对话模式在 chip / 面板里的图标 */
const MODE_ICONS: Record<string, string> = {
  normal: 'fa-comment-o',
  retrieval: 'fa-book',
  workflow: 'fa-stumbleupon',
  agent: 'fa-user-circle',
  agent2: 'fa-android',
  skill: 'fa-cubes',
  swarm: 'fa-users',
}
const modeIconOf = (mode: string): string => MODE_ICONS[String(mode)] || 'fa-comment-o'

const currentModeOption = computed(() => modeOptions.value.find(m => m.value === modeSelectValue.value) || modeOptions.value[0])
const currentModeLabel = computed(() => currentModeOption.value?.label || '')
const currentModeIcon = computed(() => modeIconOf(modeSelectValue.value))
const currentModeTitle = computed(() => {
  const label = currentModeLabel.value
  return store.locales == 'zh'
    ? '对话模式：' + label + '（点击切换）'
    : 'Chat mode: ' + label + ' (click to change)'
})

const toggleModePicker = () => {
  if (isAnyExecuting.value) return
  const next = !showModePicker.value
  closeComposerPanels()
  showModePicker.value = next
}
/** 面板里选中模式：复用原生 select 的切换逻辑（各模式的清理 / 迁移 / 打开选择器行为不变） */
const pickChatMode = async (mode: string) => {
  showModePicker.value = false
  if (!mode) return
  await onModeSelect({ target: { value: mode } } as any)
}

const currentStrategyOption = computed(() =>
  retrievalStrategyOptions.value.find(s => s.value === currentChat.value.config.retrievalStrategy))
const currentStrategyLabel = computed(() =>
  currentStrategyOption.value?.label || (store.locales == 'zh' ? '检索策略' : 'Strategy'))
const currentStrategyTitle = computed(() => {
  const label = currentStrategyLabel.value
  return store.locales == 'zh'
    ? '知识库检索策略：' + label + '（点击切换）'
    : 'Retrieval strategy: ' + label + ' (click to change)'
})
const toggleStrategyPicker = () => {
  if (isAnyExecuting.value) return
  const next = !showStrategyPicker.value
  closeComposerPanels()
  showStrategyPicker.value = next
}
const pickRetrievalStrategy = (value: string) => {
  showStrategyPicker.value = false
  if (!value) return
  currentChat.value.config.retrievalStrategy = value
  saveChats()
}

const currentSwarmRunModeLabel = computed(() =>
  swarmRunModeOptions.value.find(o => o.value === swarmRunMode.value)?.label || '')
const toggleSwarmRunModePicker = () => {
  if (isAnyExecuting.value) return
  const next = !showSwarmRunModePicker.value
  closeComposerPanels()
  showSwarmRunModePicker.value = next
}
const pickSwarmRunMode = (value: 'auto' | 'debate' | 'team') => {
  showSwarmRunModePicker.value = false
  swarmRunMode.value = value
}
/** 集群成员浮层（原 chip 内联开关；改为统一面板后同样互斥；带与模型面板一致的搜索行） */
const toggleSwarmMemberPicker = () => {
  const next = !showSwarmMemberPicker.value
  closeComposerPanels()
  agentPickerQuery.value = ''
  showSwarmMemberPicker.value = next
  if (showSwarmMemberPicker.value) syncSwarmMembers()
}

// 策略注册表（与 RAG 设置共享；配置 UI 写入 localStorage 后在此合并）
const strategyRegistryVersion = ref(0)
const loadPersistedStrategies = () => {
  try {
    const saved = JSON.parse(localStorage.getItem('knowrag_strategies') || '[]')
    setUserStrategies(saved)
  } catch {
    setUserStrategies([])
  }
}
loadPersistedStrategies()

// 知识库检索策略选项（与 RAG 设置中的策略配置一致，含自定义/改名策略；仅启用的策略可选）
const retrievalStrategyOptions = computed(() => {
  void strategyRegistryVersion.value
  return getEnabledStrategies().map(s => ({ value: s.id, label: s.label }))
})

// 从 .kb 文件读取保存的检索策略并应用到当前会话（策略名称对应不上时回退 similarity）
const syncStrategyFromKb = async (kbPath: string) => {
  if (!hasCapability('fs.pathRead') || !kbPath) return
  try {
    const content = await getPlatform().fs.readText(kbPath)
    const data = JSON.parse(content)
    const saved = data?.config?.searchConfig?.strategy
    if (saved) {
      currentChat.value.config.retrievalStrategy = resolveStrategyId(saved)
    }
  } catch (error) {
    console.warn('读取知识库保存的检索策略失败:', error)
  }
}

// 关联知识库后，优先使用 .kb 保存的检索策略
watch(() => currentChat.value.config.kbPath, (path) => {
  if (path) syncStrategyFromKb(path)
})

// 从路径取文件名（用于已关联标签显示）
const getLinkedFileName = (path: string): string => {
  return path.split(/[\\/]/).pop() || path
}

// 当前已选 Agent 预设名称
const getAgentPresetName = (): string => {
  const preset = store.agentPresets.find((c: any) => c.id === currentChat.value.config.presetId)
  return preset?.name || currentChat.value?.mcpPresetName || (store.locales=='zh' ? '未命名' : 'Unnamed')
}

// 点击模式下拉框：切换模式并触发对应的子项选择（知识库/工作流/技能/Agent 预设）
const onModeSelect = async (event: Event) => {
  const target = event.target as HTMLSelectElement
  const mode = target.value as ChatMode
  if (isAnyExecuting.value) return
  const chat = currentChat.value

  // 先关闭 Agent 预设浮层（若切到 agent 模式会重新打开）
  showAgentPresetPicker.value = false
  // 网页端智能体模式：切进来时立刻向主机重取一次智能体清单（避免首次打开时列表为空/过旧）
  if (isBrowser && (mode === 'agent' || mode === 'agent2' || mode === 'skill')) void refreshLanHostGuestInfo()

  // 选择的是当前模式：不重复处理（重新选择文件请点击旁边的已关联标签）
  if (chat.mode === mode) return

  switch (mode) {
    case 'normal': {
      chat.mode = 'normal'
      chat.config.kbPath = undefined
      chat.config.workflowPath = undefined
      chat.config.workflowData = undefined
      chat.config.presetId = undefined
      workflowError.value = false
      saveChats()
      break
    }
    case 'skill': {
      chat.mode = 'skill'
      chat.config.kbPath = undefined
      chat.config.workflowPath = undefined
      chat.config.workflowData = undefined
      chat.config.presetId = undefined
      workflowError.value = false
      saveChats()
      if (!store.skillsPath) {
        ElMessage.warning(store.locales == 'zh' ? '请先在配置中设置技能目录路径' : 'Please set the skills directory path in configuration')
      } else {
        globalExecutionState.value.currentStep = store.locales == 'zh' ? '正在扫描技能...' : 'Scanning skills...'
        globalExecutionState.value.stepIcon = 'fa fa-search fa-spin'
        globalExecutionState.value.stepIndicatorClass = 'step-skill-matching'
        await loadSkills(true)
        setTimeout(() => {
          if (globalExecutionState.value.currentStep.includes('技能') || globalExecutionState.value.currentStep.includes('skill')) {
            globalExecutionState.value.currentStep = ''
          }
        }, 2000)
      }
      break
    }
    case 'retrieval': {
      chat.mode = 'retrieval'
      chat.config.workflowPath = undefined
      chat.config.workflowData = undefined
      chat.config.presetId = undefined
      workflowError.value = false
      saveChats()
      // 不直接弹出文件选择框：等用户点击旁边的已关联标签（mode-linked-chip）后再选择知识库
      break
    }
    case 'workflow': {
      chat.mode = 'workflow'
      chat.config.kbPath = undefined
      chat.config.presetId = undefined
      workflowError.value = false
      saveChats()
      // 不直接弹出文件选择框：等用户点击旁边的已关联标签（mode-linked-chip）后再选择工作流
      break
    }
    case 'agent': {
      // 「智能体」统一入口：默认进入普通模式（agent2 语义，预设选择器可切到指定预设）
      chat.mode = 'agent2'
      chat.config.kbPath = undefined
      chat.config.workflowPath = undefined
      chat.config.workflowData = undefined
      chat.config.presetId = undefined
      workflowError.value = false
      saveChats()
      if (!agentBridge.available) {
        ElMessage.warning(store.locales == 'zh' ? '当前环境无法运行智能体（缺少智能体循环）' : 'Agent mode is unavailable in this environment')
      } else if (!isBrowser && store.skillsPath) {
        // 预热技能目录（供 $技能名 / 技能列表 / help 自动识别）
        void loadSkills(false)
      }
      break
    }
    case 'swarm': {
      // 集群：多 Agent 预设协作；成员由预设派生（config.swarmPresetIds），配置随对话保存
      chat.mode = 'swarm'
      chat.config.kbPath = undefined
      chat.config.workflowPath = undefined
      chat.config.workflowData = undefined
      chat.config.presetId = undefined
      workflowError.value = false
      if (!Array.isArray(chat.config.swarmPresetIds)) chat.config.swarmPresetIds = []
      // 兼容旧存档：已删除的「群主撮合」档位持久化为全员响应（避免残留旧值）
      if ((chat.config.swarmOptions?.runMode as string) === 'host') {
        chat.config.swarmOptions = { ...(chat.config.swarmOptions || {}), runMode: 'auto' }
      }
      saveChats()
      if (!agentBridge.available) {
        ElMessage.warning(store.locales == 'zh' ? '当前环境无法运行智能体集群（缺少智能体循环）' : 'Swarm mode is unavailable in this environment')
      } else if (!(store.agentPresets || []).length) {
        ElMessage.warning(store.locales == 'zh' ? '还没有 Agent 预设，请先在「设置 → 智能体 → 管理」中创建' : 'No agent presets yet — create one in Settings → Agent → Manage')
      } else if (store.skillsPath) {
        // 预热技能目录：成员若启用技能能力，执行时需按需加载 SKILL.md
        void loadSkillList()
      }
      break
    }
    case 'agent2': {
      // 智能体模式：Agent 循环 + 统一工具注册表（技能模式已并入，$技能名/技能列表/help 自动识别）
      chat.mode = 'agent2'
      chat.config.kbPath = undefined
      chat.config.workflowPath = undefined
      chat.config.workflowData = undefined
      chat.config.presetId = undefined
      workflowError.value = false
      saveChats()
      if (!agentBridge.available) {
        ElMessage.warning(store.locales == 'zh' ? '当前环境无法运行智能体（缺少智能体循环）' : 'Agent Loop mode is unavailable in this environment')
      } else if (!isBrowser && store.skillsPath) {
        // 预热技能目录（供 $技能名 / 技能列表 / help 自动识别）
        void loadSkills(false)
      }
      break
    }
  }
}

// ==================== 集群模式（多 Agent 预设协作） ====================
// 成员 = Agent 预设引用（config.swarmPresetIds，有序 = 发言顺序）；不做群内成员特化，
// 改预设即改成员。执行复用集群运行时（composables/swarm/swarmRunner）。

/** 成员选择浮层显隐 */
const showSwarmMemberPicker = ref(false)
/** 引用失效的预设 id（预设被删/改名），UI 提示后一键清理 */
const swarmMissingPresets = ref<string[]>([])

// ==================== 安卓返回手势（本模块内的界面栈） ====================
// 细长窗口（手机竖屏）下主页是「整屏聊天列表 ⇄ 整屏对话」两屏，属于本模块自己的状态，
// 系统返回手势看不到，因此在这里声明：① 先关掉本页浮层（预设 / 集群成员 / 共享知识库 / 分支树）
// ② 再看是否正处在某条对话 → 回到整屏聊天列表（等价于点对话区左上角的 fa-bars）。
const closeHomeOverlays = (): boolean => {
  if (modelPickerVisible.value) { closeModelPicker(); return true }
  if (showModePicker.value) { showModePicker.value = false; return true }
  if (showPermissionPicker.value) { showPermissionPicker.value = false; return true }
  if (showStrategyPicker.value) { showStrategyPicker.value = false; return true }
  if (showSwarmRunModePicker.value) { showSwarmRunModePicker.value = false; return true }
  if (showWorkspacePicker.value) { showWorkspacePicker.value = false; return true }
  if (showAgentPresetPicker.value) { showAgentPresetPicker.value = false; return true }
  if (showSwarmMemberPicker.value) { showSwarmMemberPicker.value = false; return true }
  if (showSharedKbPicker.value) { showSharedKbPicker.value = false; return true }
  if (showBranchView.value) {
    const id = activeDockTabView.value?.id
    if (id) { dockState.value = closeDockTab(dockState.value, id); saveChats() }
    return true
  }
  // 窄屏下右侧栏是整屏二级界面（文件 / 终端 / 浏览器 / 分支）：返回手势先退出它，再回聊天列表
  if (isNarrowLayout.value && dockState.value.open) { void closeDock(); return true }
  return false
}

useBackLayer(
  'home',
  BACK_ORDER.moduleNav,
  () => {
    // 设置浮层 / 应用内文件窗口盖在上面时不抢（它们各自有更高的优先级，见 platform/backLayers）
    if (store.settingsOpen || store.fileWindowOverlay) return false
    if (closeHomeOverlays()) return true
    return isNarrowLayout.value && !showSidebar.value
  },
  () => {
    if (closeHomeOverlays()) return
    showSidebar.value = true
  },
)

/** 运行方式（写回对话 config，随对话保存）
 *  兼容旧存档：已删除的「群主撮合」档位回落为「全员响应」（否则下拉会因无对应 option 显示空白） */
const swarmRunMode = computed({
  get: () => {
    const v = currentChat.value.config.swarmOptions?.runMode as string | undefined
    return (!v || v === 'host') ? 'auto' : (v as 'auto' | 'debate' | 'team')
  },
  set: (v: 'auto' | 'debate' | 'team') => {
    currentChat.value.config.swarmOptions = { ...(currentChat.value.config.swarmOptions || {}), runMode: v }
    saveChats()
  }
})

/** 项目组（Agent Teams）：使用独立消息栏（底部发送栏复用） */
const isTeamChat = computed(() =>
  currentChat.value.mode === 'swarm' && currentChat.value.config.swarmOptions?.runMode === 'team'
)

/** 成员在勾选列表中的序号（1 起；未选中返回 0）——同时表达发言顺序 */
const swarmMemberOrder = (id: string): number => (currentChat.value.config.swarmPresetIds || []).indexOf(id) + 1

/** 运行方式选项（输入区独立下拉；标签取短名，详细说明进 option.title 与下拉 title） */
const swarmRunModeOptions = computed(() => {
  const zh = store.locales == 'zh'
  return [
    { value: 'auto' as const, label: zh ? '全员响应' : 'All respond', desc: zh ? '所有选中成员依次就任务作答（默认）' : 'All selected members answer in turn (default)' },
    { value: 'debate' as const, label: zh ? '辩论' : 'Debate', desc: zh ? '多轮互驳，最后由群主中立总结' : 'Multi-round debate, host summarizes at the end' },
    { value: 'team' as const, label: zh ? '项目组' : 'Team', desc: zh ? 'Lead 编排：把目标拆成任务板，成员按依赖并行/串行执行' : 'Lead-led: splits the goal into a task board with dependencies' },
  ]
})

/** 运行方式下拉的悬停说明（当前档位） */
const swarmRunModeTitle = computed(() => {
  const cur = swarmRunModeOptions.value.find(o => o.value === swarmRunMode.value)
  if (!cur) return ''
  return `${store.locales == 'zh' ? '集群运行方式' : 'Swarm run mode'}：${cur.label} — ${cur.desc}`
})

/**
 * 集群成员 chip 文本：只表达成员选择（运行方式已由右侧下拉独立展示）。
 */
const swarmChipLabel = computed(() => {
  const zh = store.locales == 'zh'
  const ids = currentChat.value.config.swarmPresetIds || []
  if (!ids.length) return zh ? '选择成员...' : 'Pick members...'
  return zh ? `成员 ${ids.length}` : `${ids.length} members`
})

/** 把当前对话的成员预设同步进集群运行时（发送前 / 勾选后调用） */
const syncSwarmMembers = () => {
  const ids = currentChat.value.config.swarmPresetIds || []
  const { members, missing } = applyMembers(ids, swarmAgents)
  swarmMissingPresets.value = missing
  return members
}

/** 勾选 / 取消成员（顺序即发言顺序） */
const toggleSwarmMember = (id: string) => {
  const chat = currentChat.value
  const ids = [...(chat.config.swarmPresetIds || [])]
  const i = ids.indexOf(id)
  if (i >= 0) ids.splice(i, 1)
  else ids.push(id)
  chat.config.swarmPresetIds = ids
  saveChats()
  syncSwarmMembers()
}

/** 清理失效预设引用 */
const pruneSwarmMissing = () => {
  const chat = currentChat.value
  chat.config.swarmPresetIds = (chat.config.swarmPresetIds || []).filter(id => !swarmMissingPresets.value.includes(id))
  saveChats()
  syncSwarmMembers()
}

/** 跳转「设置 → 智能体 → 管理」管理成员配置（成员即预设，不做群内特化） */
const goManageAgentPresets = () => {
  showSwarmMemberPicker.value = false
  // 桌面版打开独立设置窗口并定位到「预设」；浏览器/LAN 模式退回窗口内浮层
  store.openSettings('agentpreset')
}

/** 把对话内的集群选项写入运行时（运行方式 / 群主 / 前文注入 / 辩论轮数） */
const applySwarmOptions = () => {
  const o = currentChat.value.config.swarmOptions || {}
  const runMode = o.runMode || 'auto'
  // 运行时用 swarmMode + settings.collabMode 组合表达两档（全员响应 / 辩论）+ 项目组；
  // 旧存档里的 host（群主撮合）已下线，这里一并回落为 mention（全员响应）
  swarmMode.value = runMode === 'debate' ? 'debate' : 'auto'
  swarmSettings.value = {
    ...swarmSettings.value,
    collabMode: runMode === 'team' ? 'team' : 'mention',
    enableHostSummary: false, // 旧「结束由群主总结」已下线，显式关掉避免残留
    managerAgentIdx: runMode === 'team' ? 0 : -1,
    injectHistory: o.injectHistory !== false,
  }
  swarmDebateRounds.value = o.debateRounds || 2
}

/** 解析任务文本中 @到的成员下标（未匹配返回空数组，由发送层回落为全员协作） */
const collectSwarmNamed = (text: string): number[] => {
  const out: number[] = []
  swarmAgents.value.forEach((a, i) => {
    const nm = (a.name || '').trim()
    if (nm && text.includes(`@${nm}`)) out.push(i)
  })
  return [...new Set(out)]
}

/** 集群模式发送入口：同步成员 → 应用选项 → @点名 或全员协作 */
const handleSwarmMode = async (message: string) => {
  const members = syncSwarmMembers()
  if (!members.length) {
    ElMessage.warning(store.locales == 'zh'
      ? '请先选择参与成员（点击输入区的成员标签）'
      : 'Please pick members first (click the member chip)')
    return
  }
  applySwarmOptions()
  // 附件只把路径交给成员（正文由成员用文件工具按需读取），不写进群聊「我」消息
  const attachmentContext = buildAgentAttachmentContext(buildUserMessageFromUploads(message).fileAttachments)
  // 本次运行归属当前对话：成员汇报写入它的 messages（与其它模式同一套渲染/持久化）
  setSwarmRunChatId(currentChat.value.id)
  // 复用同一个输入框状态：任务先捕获到局部变量，再清空输入框（与其它模式一致）
  inputText.value = ''
  currentUploads.value = []
  // 技能目录可能尚未预热（本对话未切换过模式、或本次会话刚启动）；扫描成本低，发送前刷新一次
  if (store.skillsPath) void loadSkillList()
  const named = collectSwarmNamed(message)
  if (named.length) await runNamedTask(named, message, { context: attachmentContext })
  else await runSwarm(message, undefined, { context: attachmentContext })
  // 首次任务完成后再做一次 LLM 标题润色（回退标题已在发送时落好）
  const chat = currentChat.value
  void maybeRefineChatTitle(chat)
}

// 点击模式选择区域外部时关闭 Agent 预设 / 共享知识库 / 集群成员 浮层
const onDocMouseDownForPresetPicker = (e: MouseEvent) => {
  // 工作区浮层独立判断（它不在 .mode-select-wrap 里）
  if (showWorkspacePicker.value) {
    const wsWrap = document.querySelector('.workspace-select-wrap') as HTMLElement | null
    if (!wsWrap || !wsWrap.contains(e.target as Node)) showWorkspacePicker.value = false
  }
  if (showPermissionPicker.value) {
    const permissionWrap = document.querySelector('.permission-select-wrap') as HTMLElement | null
    if (!permissionWrap || !permissionWrap.contains(e.target as Node)) showPermissionPicker.value = false
  }
  if (!showAgentPresetPicker.value && !showSharedKbPicker.value && !showSwarmMemberPicker.value
    && !showModePicker.value && !showStrategyPicker.value && !showSwarmRunModePicker.value) return
  const wrap = document.querySelector('.mode-select-wrap') as HTMLElement | null
  if (wrap && !wrap.contains(e.target as Node)) {
    showAgentPresetPicker.value = false
    showSharedKbPicker.value = false
    showSwarmMemberPicker.value = false
    showModePicker.value = false
    showStrategyPicker.value = false
    showSwarmRunModePicker.value = false
  }
}

const loadWorkflowFile = async (filePath: string) => {
  if (!hasCapability('fs.pathRead')) {
    ElMessage.error(store.locales=='zh' ? '文件读取仅桌面版支持' : 'File reading is only supported in desktop app')
    return
  }
  try {
    const content = await getPlatform().fs.readText(filePath)
    // 文件内容就是 Dify 应用 DSL（YAML），与知识管理里的工作流画布同一份格式
    const parsed = parseDslYaml(String(content ?? ''))
    const { document, issues } = validateAndNormalizeDsl(parsed)
    if (!document) {
      throw new Error(store.locales=='zh' ? '无效的工作流文件格式' : 'Invalid workflow file format')
    }
    
    const startNode = document.workflow.graph.nodes.find((node) => String(node.data.type) === 'start')
    const endNode = document.workflow.graph.nodes.find((node) => String(node.data.type) === 'end')
    
    if (!startNode) {
      throw new Error(store.locales=='zh' ? '工作流缺少开始节点' : 'Workflow has no start node')
    }
    
    if (!endNode) {
      throw new Error(store.locales=='zh' ? '工作流缺少结束节点' : 'Workflow has no end node')
    }
    
    currentChat.value.config.workflowPath = filePath
    currentChat.value.config.workflowData = document
    workflowError.value = false
    
    initWorkflowRunner()
    
    inputText.value = ''
    
    console.log(`已加载工作流: ${filePath}`)
    for (const issue of issues) console.warn(`[工作流] ${issue.level}: ${issue.message}`)
    
    try {
      const isValid = await validateWorkflow()
      if (!isValid) {
        ElMessage.warning(store.locales=='zh' ? '工作流验证失败，请检查配置' : 'Workflow validation failed, please check the configuration')
        workflowError.value = true
      }
    } catch (error: any) {
      ElMessage.error(`${store.locales=='zh' ? '工作流验证错误' : 'Workflow validation error'}: ${error.message}`)
      workflowError.value = true
    }
    
  } catch (error: any) {
    console.error('加载工作流失败:', error)
    ElMessage.error(`${store.locales=='zh' ? '加载工作流失败' : 'Failed to load workflow'}: ${error.message}`)
    currentChat.value.config.workflowPath = undefined
    currentChat.value.config.workflowData = undefined
    workflowError.value = true
  }
}

// ==================== 技能帮助和列表处理函数 ====================

// 处理技能帮助请求
const handleSkillHelp = async (skillName: string) => {
  try {
    const helpContent = await skillManager.getSkillHelp(skillName)
    
    const helpMessage: ChatMessage = {
      role: 'assistant',
      content: helpContent,
      timestamp: Date.now()
    }
    
    currentChat.value.messages.push(helpMessage)
    
    scrollToBottom()
    saveChats()
    
  } catch (error: any) {
    console.error('获取技能帮助失败:', error)
    
    const errorMessage: ChatMessage = {
      role: 'assistant',
      content: `获取技能帮助失败: ${error.message}`,
      timestamp: Date.now()
    }
    
    currentChat.value.messages.push(errorMessage)
    scrollToBottom()
  }
}

// 处理技能列表请求（只展示已启用的技能）
const handleSkillList = async () => {
  const disabled = new Set(store.disabledSkills || [])
  const skills = skillManager.getSkills().filter(s => !disabled.has(s.name))
  
  if (skills.length === 0) {
    const noSkillsMessage: ChatMessage = {
      role: 'assistant',
      content: store.locales == 'zh' 
        ? '📋 当前没有可用的技能。请先在配置中设置技能目录路径。' 
        : '📋 No skills available. Please set the skills directory path in configuration.',
      timestamp: Date.now()
    }
    currentChat.value.messages.push(noSkillsMessage)
  } else {
    let listContent = store.locales == 'zh' 
      ? `📋 **当前可用的技能列表（共 ${skills.length} 个）**\n\n` 
      : `📋 **Available Skills (${skills.length})**\n\n`
    
    skills.forEach((skill, index) => {
      listContent += `### ${index + 1}. ${skill.name}\n`
      listContent += `> ${skill.description}\n`
      
      if (skill.metadata.tags && skill.metadata.tags.length > 0) {
        listContent += `> ${store.locales == 'zh' ? '标签:' : 'Tags: '} \`${skill.metadata.tags.join('`, `')}\`\n`
      }
      
      const fileTotal = skill.fileCount ?? skill.files?.length ?? 0
      if (fileTotal > 0) {
        listContent += `>  ${fileTotal} ${store.locales == 'zh' ? '个文件' : 'Files'}\n`
      }
      
      listContent += '\n'
    })
    
    const listMessage: ChatMessage = {
      role: 'assistant',
      content: listContent,
      timestamp: Date.now()
    }
    
    currentChat.value.messages.push(listMessage)
  }
  
  scrollToBottom()
  saveChats()
}

// ==================== 停止执行函数 ====================

const stopExecution = (abortAI: boolean = true) => {
  //console.log('停止执行')
  
  if (globalExecutionState.value.workflowRunner) {
    globalExecutionState.value.workflowRunner.stop()
  }
  
  // abortAI=false（切模块卸载时）：不中止主进程 AI 会话，让其在后台继续缓冲完整回答
  if (abortAI && globalExecutionState.value.abortController) {
    globalExecutionState.value.abortController.abort()
  }
  
  // 记录「全局执行」所属的聊天，复位时只清该聊天的执行态——避免误把其它聊天里
  // 后台运行中的智能体/技能消息一并标停（保留其已生成记录）。
  const execChatId = globalExecutionState.value.chatId
  
  globalExecutionState.value = {
    isExecuting: false,
    executionType: null,
    chatId: null,
    skillLoading: false,
    currentStep: '',
    stepIcon: '',
    stepIndicatorClass: '',
    workflowRunner: null,
    abortController: null
  }
  
  const targetChats = execChatId
    ? chats.value.filter(c => c.id === execChatId)
    : (currentChat.value ? [currentChat.value] : [])
  targetChats.forEach(chat => {
    if (!chat) return
    const executingMessage = (chat.messages || []).find(msg => msg.isExecuting)
    if (executingMessage) {
      executingMessage.isExecuting = false
      executingMessage.streaming = false
      // 仅当没有已生成内容时写「已停止」提示，避免覆盖正在执行/已生成的部分结果
      if (!executingMessage.content) {
        executingMessage.content = store.locales=='zh' ? '执行已停止' : 'Execution stopped'
      }
    }
    if (chat.isGenerating) chat.isGenerating = false
  })
  
  nextTick(() => {
    //console.log('停止执行后状态:', globalExecutionState.value)
  })
  
  saveChats()
}

const setStep = (step: string, icon: string, stepClass: string) => {
  globalExecutionState.value.currentStep = step
  globalExecutionState.value.stepIcon = icon
  globalExecutionState.value.stepIndicatorClass = stepClass
}

// ==================== 保存和加载聊天 ====================

const saveChats = () => {
  // P1 起只提交已加载正文的聊天；索引里的懒加载项不会用空 messages 覆盖磁盘。
  // MCP 运行中由主进程掌管写入；运行结束后允许渲染层把实时投影出的
  // executionUnits / tokenStats 落盘（否则刷新后只剩最终正文，丢失步骤与统计）。
  const loaded = chats.value.filter((chat: any) =>
    chat && chat._lazy !== true && (chat as any).__windowed !== true
    && (chat.mcpOrigin !== true || chat.isGenerating !== true)
  )
  if (loaded.length) scheduleChatArchiveSave(loaded)
  localStorage.setItem('ai-chats-index', String(currentChatIndex.value))
}

/** 关窗 / 刷新前的尽力保存：用 send 不等回包，进程退出时也能送到主进程 */
const onBeforeUnloadChatArchive = () => {
  flushChatDraft()
  const loaded = chats.value.filter((chat: any) =>
    chat && chat._lazy !== true && (chat as any).__windowed !== true
    && (chat.mcpOrigin !== true || chat.isGenerating !== true)
  )
  if (loaded.length) flushChatArchiveSync(loaded)
}

// 任务清单 / 计划：智能体（update_todo / update_plan）第一次产出或内容更新时，
// 自动在右侧栏建对应标签页；面板收起时自动展开并切过去。必须在 currentChat / saveChats
// 定义之后注册（watch 会立即求值一次 getter）。
watch(
  () => [
    currentChat.value?.id,
    JSON.stringify(currentChat.value?.agentTodos || []),
    currentChat.value?.agentPlan || '',
    JSON.stringify(currentChat.value?.agentGoal || null),
    JSON.stringify(currentChat.value?.pendingPlanReview || null),
  ] as const,
  () => {
    ensureAgentDockTab('todos')
    ensureAgentDockTab('plan')
  },
  { flush: 'post' },
)

// 设置页「清空聊天记录」联动：外部清空存档后重置内存为单个空会话
const onAiChatsCleared = () => {
  // 全量清空前先释放所有聊天引用的智能体会话：否则旧会话仍在后台推理，
  // 并在清空后把结果写回已从列表移除的孤儿聊天对象。
  resetAllAgentSessions()
  for (const c of chats.value) c.messages = []
  currentUploads.value = []
  chats.value = [createNewChatData()]
  currentChatIndex.value = 0
  // 清空聊天记录时队列一并作废（队列条目指向的聊天已不存在）
  clearPendingQueueAll()
  void clearChatArchive()
  saveChats()
}

/**
 * 其它窗口（设置独立窗口）导入/清空聊天后的同步：两窗口共享同一份 ai-chats 存档，
 * 不重新加载的话主窗口下一次 saveChats 会把导入结果覆盖掉。
 * 正在执行/流式时不做整体替换（避免打断当前回答），只把新增的聊天追加进来。
 */
let unsubChatsChanged: (() => void) | null = null
const onChatsChangedRemote = async () => {
  try {
    const incoming: any[] = (await loadChatArchive()).chats || []
    // MCP 会话是主进程只读写入：即使它仍标 isGenerating，也要用最新存档刷新，
    // 否则本端会一直停留在“只有用户任务、没有回复”的旧快照。
    const busy = currentChat.value?.mcpOrigin !== true
      && (globalExecutionState.value.isExecuting || currentChat.value?.isGenerating === true)
    if (!busy) {
      if (Array.isArray(incoming) && incoming.length) {
        // 新增 MCP 会话只做增量合并，不能整表重载：
        // 重载会替换当前聊天并触发 chatHydrating 骨架，表现为当前会话闪一下。
        const known = new Set((chats.value || []).map((c: any) => String(c?.id ?? '')))
        const added = incoming.filter((c: any) => c && !known.has(String(c?.id ?? '')))
        if (added.length && currentChat.value) {
          const currentId = String(currentChat.value.id)
          // 原地插入，不替换 chats 数组：替换数组会让当前会话的 computed /
          // 消息容器在同一帧重新走一次挂载，视觉上就是闪一下。
          chats.value.unshift(...added)
          const idx = chats.value.findIndex((c: any) => String(c?.id ?? '') === currentId)
          currentChatIndex.value = idx >= 0 ? idx : currentChatIndex.value
          void nextTick(() => refreshRenderedMermaid())
          return
        }
        // MCP 的启动/标题/完成广播不应让聊天区整表重载，也不应改变当前打开的会话。
        // 只有“新增 MCP 会话”（上面的 added 分支）和 MCP 元数据变化时，按 id 原地合并：
        // 当前打开的 MCP 会话保持原对象、原滚动位置，正文由 MCP 镜像轮询维护；
        // 其它 MCP 会话在后台替换为最新投影，等用户切换过去时再实时镜像。
        const oldById = new Map((chats.value || []).map((c: any) => [String(c?.id ?? ''), c]))
        const onlyMcpChanges = incoming.every((c: any) => {
          if (c?.mcpOrigin === true) return true
          const old: any = oldById.get(String(c?.id ?? ''))
          return !!old && old.mcpOrigin !== true
            && old.archived === c.archived && old.isGenerating === c.isGenerating && old.title === c.title
        })
        if (onlyMcpChanges && incoming.length === chats.value.length) {
          const currentId = String(currentChat.value?.id || '')
          let needRefreshCurrent = false
          for (const c of incoming) {
            if (c?.mcpOrigin !== true) continue
            const id = String(c.id || '')
            const old: any = oldById.get(id)
            if (!old) continue
            if (id === currentId) {
              const oldCount = Array.isArray(old.messages) ? old.messages.length : 0
              const incomingCount = Array.isArray(c.messages) ? c.messages.length : 0
              // 仅当前会话自身增加了消息（例如 agent_send 续聊写入新 user/assistant 占位）才读回详情；
              // 别的 MCP 会话新建、改名或完成都不重载当前对话。
              if (incomingCount > oldCount) needRefreshCurrent = true
              continue
            }
            // 非当前会话不在视图中：原位替换为最新投影，不改变数组长度和当前下标。
            const pos = chats.value.findIndex((x: any) => String(x?.id || '') === id)
            if (pos >= 0) chats.value.splice(pos, 1, c)
          }
          if (needRefreshCurrent) {
            await loadChatsFromStorage()
            void nextTick(() => refreshRenderedMermaid())
            return
          }
          const currentNew = incoming.find((c: any) => c?.mcpOrigin === true && String(c.id) === currentId)
          if (currentNew && currentChat.value?.mcpOrigin === true) {
            // 只合并轻量元数据；不替换 messages / executionUnits，避免当前聊天闪一下或丢滚动位置。
            for (const key of ['title', 'titleAuto', 'titleRefined', 'archived', 'isGenerating', 'online']) {
              if (Object.prototype.hasOwnProperty.call(currentNew, key)) (currentChat.value as any)[key] = currentNew[key]
            }
          }
          void nextTick(() => refreshRenderedMermaid())
          return
        }
        await loadChatsFromStorage()
        void nextTick(() => refreshRenderedMermaid())
      } else {
        onAiChatsCleared() // 存档被清空
      }
      return
    }
    const known = new Set((chats.value || []).map((c: any) => String(c?.id ?? '')))
    const added = (Array.isArray(incoming) ? incoming : []).filter((c: any) => c && !known.has(String(c?.id ?? '')))
    if (!added.length) return
    chats.value = [...chats.value, ...added]
    saveChats()
    void nextTick(() => refreshRenderedMermaid())
  } catch { /* 存档损坏时忽略 */ }
}

/** 老聊天「最大令牌数」一次性迁移标记（16000 是旧全局默认值） */
const MAX_TOKENS_MIGRATION_KEY = 'ai-chats-max-tokens-migrated'
const LEGACY_DEFAULT_MAX_TOKENS = 16_000
/** 应用重启时发现的主进程 MCP 遗留会话；懒加载正文时也要把占位消息收口。 */
const staleMcpChatIds = new Set<string>()
let startupStaleReconciled = false

/**
 * P1 懒加载：索引里的聊天只有 meta + messages: []。
 * 切到某个聊天时再读它的 JSONL，并把完整对象替换回 chats 数组。
 */
async function hydrateChat(chat: any, opts?: { window?: boolean; windowBytes?: number }): Promise<any> {
  if (!chat || chat._lazy !== true) return chat
  const id = String(chat.id || '')
  const full = opts?.window ? await loadChatWindowById(id, opts.windowBytes) : await loadChatById(id)
  if (!full) return chat
  const index = chats.value.findIndex((c: any) => String(c?.id) === id)
  if (index < 0) return full
  const merged = {
    ...chat,
    ...full,
    messages: Array.isArray(full.messages) ? full.messages : [],
    _lazy: false,
    _messageCount: undefined,
    _lastMessageAt: undefined,
    __windowed: opts?.window === true && full.__windowed !== false,
  }
  if (staleMcpChatIds.has(id)) {
    staleMcpChatIds.delete(id)
    merged.isGenerating = false
    merged.online = false
    merged.messages = (merged.messages || []).map((m: any) => {
      if (m?.role !== 'assistant') return m
      if (m.isExecuting !== true) return m
      return {
        ...m,
        isExecuting: false,
        streaming: false,
        content: m.content || (store.locales == 'zh'
          ? '（MCP 任务在应用重启时中断，请重新运行）'
          : '(MCP task was interrupted by an app restart; please run it again)'),
      }
    })
  }
  chats.value.splice(index, 1, merged)
  return merged
}

/**
 * 窗口正文先显示，完整历史随后在后台换入。
 * 注意：窗口对象不会被 saveChats 写盘，避免把“只有尾部消息”的对象当成完整聊天覆盖日志。
 */
async function hydrateChatFull(chat: any): Promise<any> {
  if (!chat?.__windowed) return chat
  const id = String(chat.id || '')
  const full = await loadChatById(id)
  if (!full) return chat
  full.draft = chat.draft ?? full.draft
  full.__windowed = false
  delete full.__hasMoreHistory
  delete full.__oldestSeq
  const index = chats.value.findIndex((c: any) => String(c?.id) === id)
  if (index >= 0) chats.value.splice(index, 1, full)
  return full
}

/**
 * 窗口分页：每次把尾部读取范围扩大一倍，逐步把更早的消息补进当前窗口。
 * 这不是一次读完整份日志；只有窗口覆盖到文件头（__windowed=false）才结束。
 */
async function loadEarlierHistory(): Promise<void> {
  const chat = currentChat.value
  if (!chat?.__windowed || historyLoading.value) return
  const id = String(chat.id || '')
  const currentBytes = Number(chat.__windowBytes) || 8 * 1024 * 1024
  const nextBytes = Math.min(256 * 1024 * 1024, currentBytes * 2)
  historyLoading.value = true
  const container = messageContainer.value
  const beforeHeight = container?.scrollHeight || 0
  try {
    const next = await loadChatWindowById(id, nextBytes)
    if (!next) return
    next.draft = chat.draft ?? next.draft
    const index = chats.value.findIndex((c: any) => String(c?.id) === id)
    if (index < 0) return
    chats.value.splice(index, 1, next)
    await nextTick()
    if (container) {
      const delta = container.scrollHeight - beforeHeight
      if (delta > 0) container.scrollTop += delta
    }
  } catch (e: any) {
    ElMessage.error(e?.message || String(e))
  } finally {
    historyLoading.value = false
  }
}

/** 需要全量扫描（搜索 / 分支树 / 导出）时才把剩余正文补齐 */
async function hydrateAllChats(): Promise<void> {
  // 搜索 / 分支树 / 导出需要全量消息：懒加载项和尾部窗口项都要补齐。
  const pending = chats.value.filter((chat: any) => chat && (chat._lazy === true || chat.__windowed === true))
  if (!pending.length) return
  await Promise.all(pending.map((chat: any) => chat._lazy === true ? hydrateChat(chat) : hydrateChatFull(chat)))
}

const loadChatsFromStorage = async () => {
  try {
    const indexInfo = await loadChatIndex()
    // 新 MCP 会话通常插到索引最前面；如果只按数字下标恢复，当前会话会
    // “被换”成刚插入的会话，连续新增多个时就会闪烁。优先按 id 恢复。
    // 必须在 await 之后再取当前 id：等待期间用户可能刚点了另一个会话。
    const currentIdBeforeReload = String(currentChat.value?.id || '')
    const loadedChats = (indexInfo.chats || []).map((chat: any) => ({
      ...chat,
      messages: Array.isArray(chat.messages) ? chat.messages : [],
      _lazy: !Array.isArray(chat.messages),
      _messageCount: Number(chat.messageCount) || 0,
      _lastMessageAt: Number(chat.lastMessageAt) || 0,
    }))
    if (!startupStaleReconciled) {
      startupStaleReconciled = true
      // 进程已经重启，主进程里不可能还有 MCP run 存活；把索引里的“运行中”
      // 先复位，避免首页/分组一直转圈。正文占位在 hydrate 时再收口。
      for (const chat of loadedChats) {
        if (chat?.mcpOrigin === true && chat.isGenerating === true) {
          staleMcpChatIds.add(String(chat.id))
          chat.isGenerating = false
          chat.online = false
          if (Array.isArray(chat.messages) && chat.messages.length) {
            chat.messages = chat.messages.map((m: any) => m?.role === 'assistant' && m.isExecuting === true
              ? {
                  ...m,
                  isExecuting: false,
                  streaming: false,
                  content: m.content || (store.locales == 'zh'
                    ? '（MCP 任务在应用重启时中断，请重新运行）'
                    : '(MCP task was interrupted by an app restart; please run it again)'),
                }
              : m)
          }
        } else if (chat?.isGenerating === true && !chat.activeRequestId) {
          // 普通会话没有可续接的 requestId 也视为上次进程遗留，避免永久锁死。
          chat.isGenerating = false
          chat.online = false
        }
      }
    }
    if (Array.isArray(loadedChats) && loadedChats.length) {
      chats.value = loadedChats
      // 恢复关闭前的聊天栏（卸载模块回来回到同一栏）
      const savedIdx = parseInt(localStorage.getItem('ai-chats-index') || '0', 10)
      const currentById = currentIdBeforeReload
        ? chats.value.findIndex((c: any) => String(c?.id || '') === currentIdBeforeReload)
        : -1
      currentChatIndex.value = currentById >= 0
        ? currentById
        : (Number.isFinite(savedIdx) ? Math.min(Math.max(savedIdx, 0), chats.value.length - 1) : 0)
      // 只加载当前聊天正文；其它会话留在索引里，避免启动时把几十 MB 全部读入
      chatHydrating.value = true
      // 先让骨架完成一帧，再进入主进程的全量回放；大会话不会白屏。
      await nextTick()
      try {
        await hydrateChat(chats.value[currentChatIndex.value], { window: true })
      } finally {
        chatHydrating.value = false
      }
      // 打开时直接停在最新消息（早期消息默认折叠在顶部）。
      expandedHistory.value = {}
      autoScrollEnabled.value = true
      isUserScrolling.value = false
      await settleChatScrollToBottom()
      // 输出上限迁移只做一次：之后用户手动改回 16000 也不再被抬上去
      let maxTokensMigrated = false
      try { maxTokensMigrated = localStorage.getItem(MAX_TOKENS_MIGRATION_KEY) === '1' } catch { /* 隐私模式忽略 */ }
      let maxTokensLifted = false
      chats.value.forEach(chat => {
        // 兼容旧数据：如果没有mode字段，根据配置推断
        if (chat.mode === undefined) {
          if (chat.config.workflowPath) {
            chat.mode = 'workflow'
          } else if (chat.config.kbPath) {
            chat.mode = 'retrieval'
          } else {
            chat.mode = 'normal'
          }
        }

        // 技能模式已并入「智能体」：旧存档的 mode='skill' 一律迁移到 agent2
        if (chat.mode === 'skill') {
          chat.mode = 'agent2'
        }

        // 主页「PTC」模式已下线（改为内置「PTC 智能体」预设）：
        // 旧存档的 mode='code' 迁移为「智能体 + PTC 智能体」，能力目录随之改用预设自己的工具集
        if (chat.mode === 'code') {
          chat.mode = 'agent'
          chat.config.presetId = BUILTIN_AGENT_PRESET_IDS.ptc
          // 迁移可能早于 store.loadConfig（首页挂载先于主窗口配置加载）：这里兜底注入内置预设
          if (ensureBuiltinAgentPresets(store.agentPresets, builtinPresetDefaultsFromStore(store))) {
            store.saveConfig()
          }
        }

        // DeepSeek 单来源迁移：旧聊天绑定的历史别名 'deepseek-responses' → 'deepseek'
        // （接口样式跟随当前设置的 deepseek.api_style；缺失时回退当前全局来源）
        // 注意：**空来源不再补成具体来源** —— 空是「跟随全局 / 跟随预设默认」的语义
        // （见 shared/llmSources 的 presetFollowsDefaultLlm），
        // 补上当时的全局来源会把后续换来源钉死在聊天存档里。读取处用
        // effectiveChatModelValue / chatModelContext 解析生效值，不依赖这里的兜底。
        if (chat.config) {
          chat.config.llmType = normalizeLlmType(chat.config.llmType)
          // 输出上限：老存档的 16000 是旧全局默认值，一次性抬到新默认（用户显式改过的不动）；
          // 缺失（很老的存档 / 旧导入）也补上默认值，避免请求体里 max_tokens 为空
          if (typeof chat.config.maxTokens !== 'number' || !(chat.config.maxTokens > 0)) {
            chat.config.maxTokens = DEFAULT_MAX_TOKENS
          } else if (!maxTokensMigrated && chat.config.maxTokens === LEGACY_DEFAULT_MAX_TOKENS) {
            chat.config.maxTokens = DEFAULT_MAX_TOKENS
            maxTokensLifted = true
          }
        }
        
        if (chat.online === undefined) chat.online = false
        if (chat.config.functionIndex === undefined) chat.config.functionIndex = 0
        if (chat.config.kbTopK === undefined && chat.config.kbPath) {
          chat.config.kbTopK = 5
        }
        if (chat.config.retrievalStrategy === undefined) {
          chat.config.retrievalStrategy = 'similarity'
        }
        if (chat.isGenerating === undefined) chat.isGenerating = false
        // 右侧栏（每聊天独立）：旧存档没有这个字段 → 归一化补上默认值（收起 + 文件/终端/浏览器）
        // 归一化同时清掉脏数据（未知标签类型、重复 id、越界宽度），避免存档把界面搞坏
        chat.dock = normalizeDockState(chat.dock)
        
        // 兼容旧数据 - 使用类型断言处理可能的旧字段
        chat.messages.forEach((msg: any) => {
          // 将旧的工作流字段转换为新格式
          if (msg.isWorkflowRunning || msg.workflowResult) {
            msg.executionType = 'workflow'
            msg.isExecuting = msg.isWorkflowRunning
            if (msg.workflowStats) {
              msg.executionStats = {
                total: msg.workflowStats.totalNodes,
                success: msg.workflowStats.completedNodes,
                failed: msg.workflowStats.failedNodes,
                time: msg.workflowStats.executionTime,
                errors: msg.workflowStats.errors
              }
            }
            delete msg.isWorkflowRunning
            delete msg.workflowResult
            delete msg.workflowStats
          }
          
          // 将旧的技能字段转换为新格式
          if (msg.isSkillRunning || msg.skillResult) {
            msg.executionType = 'skill'
            msg.isExecuting = msg.isSkillRunning
            msg.executionName = msg.skillName
            if (msg.skillSteps) {
              msg.executionUnits = msg.skillSteps.map((step: any) => ({
                id: step.id,
                status: step.status,
                stepType: step.type,
                description: step.description,
                result: step.result,
                error: step.error,
                startTime: step.startTime,
                endTime: step.endTime
              }))
            }
            if (msg.skillStats) {
              msg.executionStats = {
                total: msg.skillStats.totalSteps,
                success: msg.skillStats.successSteps,
                failed: msg.skillStats.failedSteps,
                time: msg.skillStats.executionTime
              }
            }
            delete msg.isSkillRunning
            delete msg.skillResult
            delete msg.skillName
            delete msg.skillSteps
            delete msg.skillStats
          }

          // 应用重启后，技能/工作流的执行循环已死，把“执行中”标记为已中断；
          // 同步复位聊天级生成态（isGenerating/activeRequestId），避免重启后该聊天仍锁死/转圈无法发送
          // MCP 会话的 assistant 占位是在运行中实时投影的，不能被“应用重启迁移”
          // 误判成已中断（否则 MCP 任务一开始就显示“执行已中断”并停止镜像）。
          if (msg.isExecuting && chat.mcpOrigin !== true && (msg.executionType === 'skill' || msg.executionType === 'workflow')) {
            msg.isExecuting = false
            msg.streaming = false
            chat.isGenerating = false
            chat.activeRequestId = undefined
            if (!msg.content) {
              msg.content = store.locales=='zh' ? '（执行已中断，请重新运行）' : '(execution interrupted, please rerun)'
            }
          }
        })
        
        if ((chat as any)._lazy !== true && chat.config.workflowPath && chat.config.workflowData && chat.mode === 'workflow') {
          setTimeout(() => {
            initWorkflowRunner()
          }, 100)
        }
      })
      // 迁移完成：打标记（即使这次没抬到也记下，避免以后新建的 16000 被误判成旧默认值）
      if (!maxTokensMigrated) {
        try { localStorage.setItem(MAX_TOKENS_MIGRATION_KEY, '1') } catch { /* 隐私模式忽略 */ }
        if (maxTokensLifted) saveChats()
      }
      // 当前打开的遗留 MCP 会话在 hydrate 时已收口，把它写回索引/日志；
      // 其余懒加载会话的索引标记已先复位，不影响本轮保存。
      if (staleMcpChatIds.size === 0) saveChats()
    }
  } catch (e) {
    console.error('加载聊天记录失败:', e)
  }
}

function createNewChatData(): Chat {
  const isCustom = store.AIconfig.llm.type === 'custom'
  const customIndex = isCustom ? (store.AIconfig.llm.custom.activeIndex ?? 0) : undefined
  const perm = defaultSelectionFromGlobal(store.pythonSandbox || (store.TrustedPython ? 'trusted' : 'safe'))
  return {
    id: Date.now().toString(),
    schemaVersion: 2,
    agentSessionId: null,
    agentSessionSignature: null,
    title: '',
    messages: [],
    config: {
      llmType: store.AIconfig.llm.type,
      customSourceIndex: customIndex,
      model: getDefaultModel(store.AIconfig.llm.type, customIndex),
      temperature: store.AIconfig.llm.temperature,
      maxTokens: Math.floor(store.AIconfig.llm.max_tokens),
      stream: true,
      functionIndex: 0,
      kbPath: undefined,
      kbTopK: 5,
      retrievalStrategy: 'similarity',
      permissionPreset: perm.preset,
      sandboxMode: perm.sandboxMode,
      approvalPolicy: perm.approvalPolicy,
      workflowPath: undefined,
      workflowData: undefined
    },
    createdAt: Date.now(),
    online: false,
    isGenerating: false,
    // 新对话默认模式来自「设置 → 通用 → 基础 → 对话模式」；旧存档缺省时回退智能体
    mode: readChatModeSettings(store.AIconfig).default as Chat['mode'],
    // 新聊天默认不使用工作区（不回落全局默认）；需要时在输入框左下角选择
    noWorkspace: true,
    // 右侧栏（每聊天独立）：新聊天默认备好 文件/终端/浏览器 三个标签，但初始收起
    dock: defaultDockState(),
  }
}

function getDefaultModel(llmType: string, customIndex?: number): string {
  switch(llmType) {
    case 'custom': {
      const c = store.AIconfig.llm.custom
      const sources = Array.isArray(c.sources) ? c.sources : []
      const src = (typeof customIndex === 'number' && sources[customIndex]) ? sources[customIndex] : undefined
      return (src && src.model) || c.model || ''
    }
    case 'ollama':
      return store.AIconfig.llm.ollama.model || ''
    case 'lmstudio':
      return store.AIconfig.llm.lmstudio?.model || ''
    case 'openai':
      return store.AIconfig.llm.openai.model || 'gpt-4o-mini'
    case 'deepseek':
    case 'deepseek-responses': {
      // 单来源：默认模型取当前接口样式对应配置块（'deepseek-responses' 为历史别名）
      const dsCfg = deepSeekStyleOf(llmType, store.AIconfig.llm.deepseek) === 'responses'
        ? store.AIconfig.llm.deepseekResponses
        : store.AIconfig.llm.deepseek
      return dsCfg?.model || 'deepseek-flash'
    }
    case 'gpustack':
      return store.AIconfig.llm.gpustack?.model || ''
    // GLM / Kimi / MiMo：内置 OpenAI 兼容来源
    case 'glm':
    case 'kimi':
    case 'mimo':
      return (store.AIconfig.llm as any)[llmType]?.model || ''
    default:
      return ''
  }
}

/**
 * 新建聊天。
 * @param workspace 传入某个工作区路径时，新聊天直接归属该工作区（左侧分组头的 + 用）；
 *                  空串 / 不传 = 跟随全局默认工作区。
 */
const createNewChat = async (workspace?: string) => {
  // 新建聊天会切走当前聊天（侧栏里的文件标签随之卸载）：先处理未保存内容
  if (!(await dockConfirmLeave())) return
  currentUploads.value = []
  const chat = createNewChatData()
  const ws = String(workspace || '').trim()
  if (ws) {
    // 从某个工作区分组头「+」新建：明确归属该工作区（否则会被新聊天的 noWorkspace 默认吃掉）
    chat.workspace = ws
    chat.noWorkspace = false
    // 工作区旁的新建对话默认进入智能体模式（内部 mode = agent2，即「智能体」统一入口）
    chat.mode = 'agent2'
  }
  chats.value.push(chat)
  currentChatIndex.value = chats.value.length - 1
  // 细长布局：新建后直接进入整屏对话（列表收起），否则新对话被列表盖住、没法马上输入
  if (isNarrowLayout.value) showSidebar.value = false
  saveChats()
}

let switchChatSeq = 0
const switchChat = async (target: number | string) => {
  const seq = ++switchChatSeq
  currentUploads.value = []
  // 先把目标解析成稳定 id。MCP 委派会话可能在 await 期间被 unshift 到列表头部；
  // 此时旧数字下标已经指向另一个会话，按数字继续切换/加水会把用户正在看的会话换走。
  const targetId = typeof target === 'string'
    ? target
    : String(chats.value[target]?.id || '')
  if (!targetId) return
  const indexOfTarget = () => chats.value.findIndex((c: any) => String(c?.id || '') === targetId)

  if (String(currentChat.value?.id || '') === targetId) {
    // 已经是当前会话也要重新对齐：从别的模块回到 Home 时消息容器可能刚重建。
    await settleChatScrollToBottom()
    return
  }

  // 右侧栏有正在编辑的文件标签：先处理未保存内容（保存 / 不保存 / 取消）。
  // 切聊天会卸载侧栏组件，不拦一下会把编辑器的改动直接丢掉。
  if (!(await dockConfirmLeave()) || seq !== switchChatSeq) return

  let index = indexOfTarget()
  if (index < 0) return
  // 先把当前栏防抖中的草稿落回旧聊天，再切换索引。
  flushChatDraft()
  currentChatIndex.value = index
  // 输入框内容按聊天各自保存：切走的这一栏草稿即时落盘（重启后仍在，不必等下一次发送）
  saveChats()

  // 懒加载正文后再排版；打开时默认折叠早期消息并停在最新消息。
  chatHydrating.value = true
  await nextTick()
  try {
    // nextTick 期间可能又有新 MCP 会话插入：再次按 id 找下标，不能用旧 index。
    index = indexOfTarget()
    if (index >= 0) await hydrateChat(chats.value[index], { window: true })
  } finally {
    chatHydrating.value = false
  }
  if (seq !== switchChatSeq) return
  // hydrateChat 自身也 await 了磁盘读取：完成后再把当前下标对齐到同一个 id。
  index = indexOfTarget()
  if (index >= 0 && String(currentChat.value?.id || '') === targetId && currentChatIndex.value !== index) {
    currentChatIndex.value = index
  }
  if (String(currentChat.value?.id || '') !== targetId) return
  const openedChat = chats.value.find((c: any) => String(c?.id || '') === targetId)
  if (openedChat?.id) {
    expandedHistory.value = { ...expandedHistory.value, [String(openedChat.id)]: false }
  }
  autoScrollEnabled.value = true
  isUserScrolling.value = false
  
  // 切换聊天时，如果新聊天的侧栏正停在分支标签、但该聊天家族没有分支，则收起这张标签
  if (showBranchView.value && !hasBranches.value) {
    const id = activeDockTabView.value?.id
    if (id) {
      dockState.value = closeDockTab(dockState.value, id)
      saveChats()
    }
  }
  
  await checkCurrentModelConnection()
  if (seq !== switchChatSeq) return
  
  // 根据当前聊天的模式初始化
  if (currentChat.value.mode === 'workflow' && currentChat.value.config.workflowPath && currentChat.value.config.workflowData) {
    initWorkflowRunner()
  } else if (currentChat.value.mode === 'agent2' || currentChat.value.mode === 'skill') {
    // 智能体模式（含旧存档技能模式）：切换时加载技能目录供 $技能名 触发
    await loadSkills()
  }
  if (seq !== switchChatSeq) return
  
  // 清除临时状态
  retrievalStats.value = null
  globalExecutionState.value.currentStep = ''
  
  // 如果切到的聊天正在生成（切走时未完成），续接其主进程缓冲的完整回答
  if (currentChat.value.isGenerating && currentChat.value.activeRequestId) {
    resumeActiveChat()
  }

  // 智能体运行状态对账：切入/打开该聊天时兜底清理残留的「执行中」状态，
  // 并在该聊天存在切模块期间仍在后台运行的 agent 时恢复实时投影
  reconcileAgentRuns()

  // 等折叠后的消息完成布局，再锁定到最底部（与 DSH 打开会话的行为一致）。
  await settleChatScrollToBottom()
}

const deleteChat = async (index: number) => {
  if (chats.value.length <= 1) return
  
  if (globalExecutionState.value.isExecuting && globalExecutionState.value.chatId === chats.value[index].id) {
    try {
      await ElMessageBox.confirm(
        store.locales=='zh' ? '该聊天正在执行中，确定要删除吗？' : 'This chat is executing, are you sure you want to delete it?',
        store.locales == 'zh' ? '提示' : 'Confirm',
        { confirmButtonText: store.locales == 'zh' ? '确定' : 'OK', cancelButtonText: store.locales == 'zh' ? '取消' : 'Cancel', type: 'warning' }
      )
      stopExecution()
    } catch {
      return
    }
  }
  
  // 删除前取消该聊天仍执行中的智能体会话（避免主进程遗留孤儿 agent）
  const deletingChat = chats.value[index]
  // MCP 会话的写盘权在主进程；运行中删除会被主进程收尾时重新写回，
  // 表现为“删了又出现”。先等它完成（或停止）再删。
  if (deletingChat?.mcpOrigin === true && deletingChat.isGenerating === true) {
    ElMessage.warning(store.locales == 'zh'
      ? 'MCP 会话仍在运行，请等待完成或停止后再删除'
      : 'This MCP session is still running. Wait for it to finish or stop it before deleting.')
    return
  }
  if (deletingChat && (deletingChat.messages || []).some(
    (m: any) => m?.role === 'assistant' && m?.executionType === 'skill' && m?.isExecuting
  )) {
    stopAgentsInChat?.(deletingChat)
  }
  
  try {
    await ElMessageBox.confirm(
      store.locales == 'zh' ? '确定删除这个聊天吗？' : 'Are you sure you want to delete this chat?',
      store.locales == 'zh' ? '提示' : 'Confirm',
      { confirmButtonText: store.locales == 'zh' ? '确定' : 'OK', cancelButtonText: store.locales == 'zh' ? '取消' : 'Cancel', type: 'warning' }
    )
    
    chats.value[index].messages.forEach(msg => {
      delete showKbDetails.value[msg.timestamp]
    })
    
    const selectedId = currentChat.value?.id
    const deletedId = String(chats.value[index]?.id || '')
    chats.value.splice(index, 1)
    if (deletedId) void deleteChatById(deletedId)
    // 删除位置在当前聊天之前时，数组下标会整体前移：必须按 id 重新定位，
    // 否则顶部 chat-title-input 会继续读旧下标，显示成另一个聊天的标题。
    const nextIndex = selectedId ? chats.value.findIndex(c => c.id === selectedId) : -1
    currentChatIndex.value = nextIndex >= 0
      ? nextIndex
      : Math.max(0, Math.min(index, chats.value.length - 1))
    saveChats()
  } catch {
    // 用户取消删除
  }
}

const deleteChatFromSidebarMenu = async () => {
  const index = chatNavMenuChatIndex.value
  hideChatNavMenu()
  if (index !== null) {
    await deleteChat(index)
  }
}

/**
 * 归档 / 取消归档（对齐 DSH 的 session 归档）：只改列表可见性，**不删除任何消息**。
 * 归档后如果当前打开的就是它，内容仍留在这里；切走再想回来，先在右键菜单打开「显示已归档的聊天」。
 */
const archiveChatFromSidebarMenu = async () => {
  const index = chatNavMenuChatIndex.value
  if (index === null) return
  let chat: any = chats.value[index]
  hideChatNavMenu()
  if (!chat) return
  if (chat.mcpOrigin === true && chat.isGenerating === true) {
    ElMessage.warning(store.locales == 'zh'
      ? 'MCP 会话仍在运行，请等待完成或停止后再归档'
      : 'This MCP session is still running. Wait for it to finish or stop it before archiving.')
    return
  }
  // 索引项只有摘要（_lazy）时 saveChats 会跳过它，归档就写不进磁盘；
  // MCP 会话默认就是懒加载项，所以先补全再改 archived。
  if (chat._lazy === true) chat = await hydrateChat(chat)
  const nextArchived = !chat.archived
  if (nextArchived) chat.archived = true
  else delete chat.archived
  saveChats()
  if (nextArchived && store.UI.showArchivedChats !== true && currentChatIndex.value === index) {
    ElMessage.info(store.locales === 'zh'
      ? '已归档：该聊天已从列表隐藏。需要找回时，在聊天列表上右键勾选「显示已归档的聊天」'
      : 'Archived: hidden from the chat list. Right-click the list and enable “Show archived chats” to find it again.')
  }
}

/** 右键分组头：归档已完成的会话；运行中的会话跳过，不阻塞整组操作。 */
const archiveGroupFromSidebarMenu = async () => {
  const candidates = chatNavMenuGroupChats.value.filter((c: any) => c && c.archived !== true)
  const running = candidates.filter((c: any) => c.isGenerating === true)
  const targets = candidates.filter((c: any) => c.isGenerating !== true)
  hideChatNavMenu()
  if (!targets.length) {
    ElMessage.warning(store.locales == 'zh'
      ? '该组没有已完成的会话可归档'
      : 'No finished chats to archive in this group.')
    return
  }
  for (const target of targets) {
    const id = String(target.id)
    let chat: any = chats.value.find((c: any) => String(c?.id) === id)
    if (!chat) continue
    if (chat._lazy === true) chat = await hydrateChat(chat)
    chat.archived = true
  }
  saveChats()
  if (running.length) {
    ElMessage.info(store.locales == 'zh'
      ? `已归档 ${targets.length} 个已完成会话，跳过 ${running.length} 个运行中会话`
      : `Archived ${targets.length} finished chats; skipped ${running.length} running chats.`)
  }
}

/** 右键分组头：删除已完成的会话；运行中的会话保留，避免主进程收尾又写回。 */
const deleteGroupFromSidebarMenu = async () => {
  const all = chatNavMenuGroupChats.value.slice()
  const running = all.filter((c: any) => c?.isGenerating === true)
  const targets = all.filter((c: any) => c?.isGenerating !== true)
  hideChatNavMenu()
  if (!targets.length) {
    ElMessage.warning(store.locales == 'zh'
      ? '该组只有运行中的会话，没有可删除的已完成会话'
      : 'This group only has running chats; nothing finished to delete.')
    return
  }
  const count = targets.length
  try {
    await ElMessageBox.confirm(
      store.locales == 'zh'
        ? `确定删除 ${count} 个已完成会话吗？${running.length ? `（跳过 ${running.length} 个运行中会话）` : ''}`
        : `Delete ${count} finished chats?${running.length ? ` (${running.length} running chats will be kept.)` : ''}`,
      store.locales == 'zh' ? '提示' : 'Confirm',
      { confirmButtonText: store.locales == 'zh' ? '确定' : 'OK', cancelButtonText: store.locales == 'zh' ? '取消' : 'Cancel', type: 'warning' },
    )
  } catch { return }
  const selectedId = String(currentChat.value?.id || '')
  const ids = new Set(targets.map((c: any) => String(c.id)))
  chats.value = (chats.value || []).filter((c: any) => !ids.has(String(c?.id)))
  for (const id of ids) void deleteChatById(id)
  if (!chats.value.length) chats.value = [createNewChatData()]
  const nextIndex = selectedId ? chats.value.findIndex((c: any) => String(c?.id) === selectedId) : -1
  currentChatIndex.value = nextIndex >= 0 ? nextIndex : 0
  saveChats()
}

/** 显示 / 隐藏已归档的聊天（只影响列表筛选，不改排序与保存位置） */
const toggleShowArchivedChats = () => {
  store.UI.showArchivedChats = store.UI.showArchivedChats !== true
  store.saveConfig()
  hideChatNavMenu()
}

const hideBranchContextMenu = () => {
  branchContextMenuVisible.value = false
  branchContextMenuNode.value = null
}

/** 根据视口边界调整菜单位置，防止溢出 */
const adjustMenuToViewport = (x: number, y: number): { x: number, y: number } => {
  let adjustedX = x
  let adjustedY = y
  nextTick(() => {
    if (!branchContextMenuRef.value) return
    const rect = branchContextMenuRef.value.getBoundingClientRect()
    if (adjustedX + rect.width > window.innerWidth) {
      adjustedX = x - rect.width
    }
    if (adjustedY + rect.height > window.innerHeight) {
      adjustedY = y - rect.height
    }
    branchContextMenuPos.value = {
      x: Math.max(0, adjustedX),
      y: Math.max(0, adjustedY)
    }
  })
  return { x: adjustedX, y: adjustedY }
}

/** 显示分支上下文菜单（自动适配视口边界） */
const showBranchContextMenu = (x: number, y: number, node: any = null) => {
  branchContextMenuNode.value = node
  branchContextMenuPos.value = { x, y }
  branchContextMenuVisible.value = true
  adjustMenuToViewport(x, y)
}

/** 分支面板空白处右键 */
const onBranchPanelContextMenu = (event: MouseEvent) => {
  showBranchContextMenu(event.clientX, event.clientY)
}

/** 重置分支视图（居中铺满） */
const resetBranchView = () => {
  hideBranchContextMenu()
  renderD3Tree()
}

/** 切换分支标题显示 */
const toggleBranchTitles = () => {
  showBranchTitles.value = !showBranchTitles.value
  hideBranchContextMenu()
  renderD3Tree()
}

/** 删除分支节点及其所有子节点 */
const deleteBranchTree = async (node: any) => {
  const chatId = node.data.chat.id
  // 收集该节点及其所有后代在 chats 中的索引
  const indicesToRemove: number[] = []
  const collect = (n: any) => {
    const idx = chats.value.findIndex(c => c.id === n.data.chat.id)
    if (idx !== -1) indicesToRemove.push(idx)
    if (n.children) n.children.forEach((child: any) => collect(child))
  }
  collect(node)

  // 按从大到小排序，从后往前删除
  const selectedId = currentChat.value?.id
  indicesToRemove.sort((a, b) => b - a)
  const deletedIds: string[] = []
  for (const idx of indicesToRemove) {
    chats.value[idx].messages.forEach(msg => {
      delete showKbDetails.value[msg.timestamp]
    })
    deletedIds.push(String(chats.value[idx].id || ''))
    chats.value.splice(idx, 1)
  }
  for (const id of deletedIds) if (id) void deleteChatById(id)

  // 同 deleteChat：删掉前面的分支后，当前聊天要按 id 重新定位，不能沿用旧下标
  const nextIndex = selectedId ? chats.value.findIndex(c => c.id === selectedId) : -1
  currentChatIndex.value = nextIndex >= 0
    ? nextIndex
    : Math.max(0, Math.min(currentChatIndex.value, chats.value.length - 1))
  saveChats()
}

const deleteBranchFromContextMenu = async () => {
  const node = branchContextMenuNode.value
  hideBranchContextMenu()
  if (!node) return

  const isRoot = node.depth === 0
  try {
    await ElMessageBox.confirm(
      isRoot
        ? (store.locales == 'zh' ? '确定删除这个聊天吗？（分支也会被删除）' : 'Are you sure you want to delete this chat? (Branches will also be deleted)')
        : (store.locales == 'zh' ? `确定删除此分支及其所有子分支吗？` : 'Are you sure you want to delete this branch and all its sub-branches?'),
      store.locales == 'zh' ? '提示' : 'Confirm',
      { confirmButtonText: store.locales == 'zh' ? '确定' : 'OK', cancelButtonText: store.locales == 'zh' ? '取消' : 'Cancel', type: 'warning' }
    )
    await deleteBranchTree(node)
    // 删除后重绘树
    if (showBranchView.value) {
      nextTick(() => renderD3Tree())
    }
  } catch {
    // 用户取消
  }
}

const clearCurrentChat = async () => {
  try {
    await ElMessageBox.confirm(
      store.locales == 'zh' ? '确定清空当前聊天记录吗？' : 'Are you sure you want to clear the current chat history?',
      store.locales == 'zh' ? '提示' : 'Confirm',
      {
        confirmButtonText: store.locales == 'zh' ? '确定' : 'OK',
        cancelButtonText: store.locales == 'zh' ? '取消' : 'Cancel',
        type: 'warning'
      }
    )
    
    if (isExecuting.value || isAgentRunActive.value) {
      // 统一停止：工作流→stopExecution；智能体→取消会话并保留/清理；普通→abort
      stopCurrentGeneration()
    }
    // 尾部窗口不是完整消息集：清空前换完整历史，否则保存会跳过窗口、重载又回来。
    if (currentChat.value.__windowed) await hydrateChatFull(currentChat.value)
    // 清空 ≠ 暂停：还要释放智能体会话并清掉 sessionId / 签名 / 计划 / 待办，
    // 否则下一条消息会 resume 旧日志，带着清空前的推理与工具证据继续跑。
    // 放在 messages 置空之前：reset 需要从消息/待评审里收集仍在执行的 agentViewId。
    resetAgentChatSession(currentChat.value)
    // 已排队但还没投递的任务同样不能留：聊天已清空，它们没有可追加的目标。
    clearPendingQueue(currentChat.value.id)
    
    currentChat.value.messages.forEach(msg => {
      delete showKbDetails.value[msg.timestamp]
    })
    
    currentUploads.value = []
    currentChat.value.messages = []
    // 清空后重新提问应重新生成标题：重置标题来源标记与智能体执行展示状态
    currentChat.value.title = ''
    currentChat.value.titleAuto = false
    currentChat.value.titleRefined = false
    currentChat.value.titlePinned = false
    chatTitleFailures.delete(currentChat.value.id)
    currentChat.value.agentTodos = []
    currentChat.value.agentLastTool = null
    saveChats()
  } catch {
    // 用户取消操作，不做处理
  }
}

// ==================== 模型相关函数 ====================

// ==================== 模型配置 / 连接检测（已抽到 composables/useChatModels.ts） ====================
const {
  connectionTestStatus,
  connectionTestIcon,
  connectionTestClass,
  connectionTestTimeout,
  setConnectionTestStatus,
  updateStoreModelConfig,
  restoreStoreModelConfig,
  getCurrentModelFromStore,
  onModelTypeChange,
  checkCurrentModelConnection,
  testCurrentModelConnection,
  refreshModels,
} = useChatModels({
  getCurrentChat: () => currentChat.value,
  saveChats,
  getDefaultModel,
  // 预设「跟随默认」时聊天配置里的 llmType / model 为空 → 连接检测用实际生效的全局值
  getEffectiveLlm: () => ({
    provider: effectiveChatModelValue.value.provider,
    model: effectiveChatModelValue.value.model,
    customSourceIndex: effectiveChatModelValue.value.customSourceIndex,
  }),
})

/**
 * 模型下拉被点开时的刷新。
 * - 桌面端：只走本地探测（行为不变）。
 * - 网页端（局域网访客）：先本地探测（App 启动时已把地址对齐成主机的，经 /__proxy 探测的就是主机在用的服务），
 *   再向主机要一次「权威结果」并覆盖——主机用自己的配置现场探测，所以桌面端能刷出的模型网页端也能刷出，
 *   且本地探测失败时不会把主机给的列表清空。
 */
const onModelSelectRefresh = async () => {
  await refreshModels()
  if (!aikmIpcAvailable()) {
    try {
      const { syncHostLlmSources } = await import('@/platform/lanHostLlm')
      await syncHostLlmSources(store, true)
    } catch { /* 主机不可达：保留本地探测结果 */ }
  }
}

/**
 * 当前聊天绑定的 Agent 预设（仅 agent 模式）。
 * 预设的「跟随默认」表示来源与模型都读全局「设置 → 模型」的当前值 → 之后换来源 / 换环境无需重配预设。
 * 判定与解析统一走 shared/llmSources，勿在此另写一套 `||` 回退。
 */
const chatPreset = computed<any>(() => {
  const chat = currentChat.value
  if (!chat || chat.mode !== 'agent' || !chat.config?.presetId) return null
  return (store.agentPresets || []).find((p: any) => p.id === chat.config.presetId) || null
})
const chatFollowsPresetDefault = computed(() =>
  !!chatPreset.value && presetFollowsDefaultLlm(chatPreset.value))
/** 预设「跟随默认」且用户还没在聊天右上角手动选过来源 / 模型 → 这个聊天跟随全局当前值 */
const chatFollowsGlobalModel = computed(() =>
  chatFollowsGlobalLlm(chatPreset.value, currentChat.value?.config))

/**
 * 本聊天实际生效的来源 / 模型：
 * - 跟随默认且未手动改过：来源与模型都取全局当前值（**不读回退值**，否则换全局模型后仍走存档里的旧模型）；
 * - 跟随默认但右上角手动选过（llmPinned）：用聊天配置里的显式覆盖；
 * - 绑定来源的预设：聊天右上角优先（未选时用预设自己的值）；
 * - 无预设（普通模式 / 普通对话）：聊天配置优先，空则回退全局。
 */
const effectiveChatModelValue = computed<{ provider: string; model: string; customSourceIndex?: number }>(() => {
  const cfg: any = currentChat.value?.config || {}
  const preset: any = chatPreset.value
  if (chatFollowsGlobalModel.value) {
    // 模型名取全局当前来源的模型，仅用于「显示 / 是否已选模型」；请求仍由该来源的配置兜底
    const type = normalizeLlmType(String(store.AIconfig.llm.type || ''))
    const customIndex = store.AIconfig.llm.custom?.activeIndex ?? 0
    return {
      provider: type,
      model: String(getDefaultModel(type, customIndex) || ''),
      customSourceIndex: customIndex,
    }
  }
  return {
    provider: normalizeLlmType(String(cfg.llmType || preset?.llmType || store.AIconfig.llm.type || '')),
    // 绑定来源但没选模型的预设：用预设自己的模型兜底
    model: String(cfg.model || preset?.model || ''),
    customSourceIndex: typeof cfg.customSourceIndex === 'number' ? cfg.customSourceIndex : undefined,
  }
})

/** 当前聊天是否是「智能体 / 技能」模式：这些模式下预设未选模型时不该拦住发送 */
const isAgentLikeMode = computed(() =>
  ['agent', 'agent2', 'skill'].includes(String(currentChat.value?.mode || '')))

/** 模型来源下拉值：custom 编码为 `custom:<来源索引>`，从而把每个自定义来源作为独立选项 */
const llmTypeSelectModel = computed<string>({
  get: () => {
    const cfg = currentChat.value?.config
    if (!cfg) return ''
    // 预设「跟随默认」且未手动改过：来源显示全局当前来源（cfg.llmType 此时为空）；
    // 手动改过（llmPinned）则显示聊天自己的覆盖值，选择才不会弹回全局。
    const effectiveType = chatFollowsGlobalModel.value
      ? normalizeLlmType(String(store.AIconfig.llm.type || ''))
      : (cfg.llmType || (chatFollowsPresetDefault.value
        ? normalizeLlmType(String(store.AIconfig.llm.type || ''))
        : ''))
    if (effectiveType === 'custom') {
      const sources = store.AIconfig.llm.custom?.sources || []
      const enabledIdx = (sources as any[])
        .map((s, i) => ({ s, i }))
        .filter(({ s }) => !store.isLlmSourceDisabled('custom', s?.id))
        .map(({ i }) => i)
      let idx = typeof cfg.customSourceIndex === 'number'
        ? cfg.customSourceIndex
        : (store.AIconfig.llm.custom.activeIndex ?? 0)
      // 绑定的来源可能已被禁用/删除：回退到第一个启用的来源
      if (sources.length && !enabledIdx.includes(idx)) {
        idx = enabledIdx[0] ?? store.AIconfig.llm.custom.activeIndex ?? 0
      }
      return `custom:${idx}`
    }
    return effectiveType
  },
  set: (val: string) => {
    const chat = currentChat.value
    if (!chat) return
    if (typeof val === 'string' && val.startsWith('custom:')) {
      chat.config.llmType = 'custom'
      chat.config.customSourceIndex = parseInt(val.slice('custom:'.length), 10) || 0
    } else {
      chat.config.llmType = val
      chat.config.customSourceIndex = undefined
    }
    // 跟随默认的预设：这是用户在本聊天里的显式选择 → 之后不再被全局来源变化覆盖
    chat.config.llmPinned = true
    onModelTypeChange()
  },
})

/**
 * 模型种类下拉值。
 * 「跟随默认」且未手动改过时，聊天配置里的 model 是空串（表示跟随全局），
 * 不能直接 v-model 到它 —— 否则下拉会停在占位项 “select model”。
 * 这里显示实际生效的全局模型；用户一旦选择，就把选择钉在这个聊天上（llmPinned）。
 */
const chatModelSelectModel = computed<string>({
  get: () => {
    const cfg = currentChat.value?.config
    if (!cfg) return ''
    if (chatFollowsGlobalModel.value) return effectiveChatModelValue.value.model
    return String(cfg.model || '')
  },
  set: (val: string) => {
    const chat = currentChat.value
    if (!chat) return
    const value = String(val || '')
    // 跟随默认的聊天选回占位项 = 放弃本聊天的覆盖，重新跟随全局
    if (!value && chatFollowsPresetDefault.value) {
      chat.config.llmType = ''
      chat.config.model = ''
      chat.config.customSourceIndex = undefined
      chat.config.llmPinned = false
      saveChats()
      return
    }
    // 首次手动选模型：把当前生效来源一并钉住，避免之后换全局来源时来源 / 模型错配
    if (chatFollowsGlobalModel.value) {
      const eff = effectiveChatModelValue.value
      chat.config.llmType = eff.provider
      chat.config.customSourceIndex = eff.customSourceIndex
    }
    chat.config.model = value
    chat.config.llmPinned = true
    saveChats()
  },
})

// ==================== 模型选择面板（模型类型 + 模型合一） ====================
// 右上角只留一个按钮：点开列出所有启用来源下的可用模型（按来源分组），
// 选中一项即同时确定「来源 + 模型」，省去先选类型再选模型的两次下拉。

/** 面板分组：一个启用的来源一组（每个自定义来源单独一组） */
interface ModelPickerGroup {
  /** 分组唯一键（`ollama` / `custom:0`） */
  key: string
  /** 应用统一来源标识：`ollama` / `deepseek` / `custom` … */
  type: string
  /** 自定义来源索引（type === 'custom' 时有效） */
  customSourceIndex?: number
  label: string
  models: string[]
}

const modelPickerVisible = ref(false)
const modelPickerRefreshing = ref(false)
/** 是否展开「暂无模型」的来源（默认收起：面板先列出真正可选中的模型） */
const modelPickerShowEmpty = ref(false)
/** 搜索词：过滤模型名 / 来源名（面板顶部搜索框） */
const modelPickerQuery = ref('')
/** 面板位置（fixed 定位） */
const modelPickerPos = ref({ left: 0, top: 0 })
/**
 * 面板是否向上弹出：模型选择按钮已移到输入区左下角（贴近窗口底部），
 * 下方放不下面板时必须往上弹，否则会被视口底边挤成一条。
 */
const modelPickerAbove = ref(false)
const modelPickerBtnRef = ref<HTMLElement | null>(null)
const modelPickerSearchRef = ref<HTMLInputElement | null>(null)

/** 当前生效的来源 / 模型（按钮文字与面板里的勾选都用它，与两个旧下拉的 get 逻辑一致） */
const currentModelSelection = computed<{ type: string; customSourceIndex?: number; model: string }>(() => {
  const raw = String(llmTypeSelectModel.value || '')
  const isCustom = raw.startsWith('custom:')
  return {
    type: isCustom ? 'custom' : raw,
    customSourceIndex: isCustom ? (parseInt(raw.slice('custom:'.length), 10) || 0) : undefined,
    model: String(chatModelSelectModel.value || ''),
  }
})

const currentModelSourceLabel = computed(() =>
  getLlmTypeDisplayName(currentModelSelection.value.type, currentModelSelection.value.customSourceIndex)
  || (store.locales == 'zh' ? '未选择来源' : 'No source'))

const currentModelNameLabel = computed(() =>
  currentModelSelection.value.model || (store.locales == 'zh' ? '选择模型' : 'Select model'))

const modelPickerButtonTitle = computed(() => store.locales == 'zh'
  ? `当前模型：${currentModelSourceLabel.value} / ${currentModelNameLabel.value}（点击选择模型）`
  : `Current model: ${currentModelSourceLabel.value} / ${currentModelNameLabel.value} (click to pick)`)

/** 全局默认模型（「跟随默认」那一行显示用）：设置 → 模型 里当前来源的模型 */
const globalModelLabel = computed(() => {
  const type = normalizeLlmType(String(store.AIconfig.llm.type || ''))
  const idx = store.AIconfig.llm.custom?.activeIndex ?? 0
  const model = getDefaultModel(type, idx) || ''
  return `${getLlmTypeDisplayName(type, idx)}${model ? ' / ' + model : ''}`
})

/**
 * 某个来源当前的模型列表：探测到的 `available_models` + 已配置模型（置顶补入）。
 * 与 availableModels 的取法保持一致，但可按来源索引取自定义来源。
 */
const modelsForLlmSource = (type: string, customIndex?: number): string[] => {
  const llm = store.AIconfig.llm
  const arr = (v: any): string[] => (Array.isArray(v) ? v : [])
  let list: string[] = []
  let configured = ''
  switch (type) {
    case 'ollama':
      list = arr(llm.ollama?.available_models); configured = llm.ollama?.model || ''
      break
    case 'lmstudio':
      list = arr(llm.lmstudio?.available_models); configured = llm.lmstudio?.model || ''
      break
    case 'openai':
      list = arr(llm.openai?.available_models); configured = llm.openai?.model || ''
      break
    case 'deepseek': {
      // 单来源：模型列表取当前接口样式对应的配置块
      const cfg: any = deepSeekStyleOf(type, llm.deepseek) === 'responses' ? llm.deepseekResponses : llm.deepseek
      list = arr(cfg?.available_models); configured = cfg?.model || ''
      break
    }
    case 'gpustack':
      list = arr(llm.gpustack?.available_models); configured = llm.gpustack?.model || ''
      break
    // GLM / Kimi / MiMo：内置 OpenAI 兼容来源
    case 'glm':
    case 'kimi':
    case 'mimo':
      list = arr((llm as any)[type]?.available_models); configured = (llm as any)[type]?.model || ''
      break
    case 'anthropic':
      list = arr(llm.anthropic?.available_models); configured = llm.anthropic?.model || ''
      break
    case 'google':
      list = arr(llm.google?.available_models); configured = llm.google?.model || ''
      break
    case 'azure':
      list = arr(llm.azure?.available_models); configured = llm.azure?.deployment || ''
      break
    case 'custom': {
      const c = llm.custom
      const sources = Array.isArray(c?.sources) ? c.sources : []
      const src: any = typeof customIndex === 'number' ? sources[customIndex] : sources[c?.activeIndex ?? 0]
      list = arr(src?.available_models).length ? arr(src?.available_models) : arr(c?.available_models)
      configured = src?.model || c?.model || ''
      break
    }
    default:
      return []
  }
  const out: string[] = []
  for (const m of list) {
    const name = typeof m === 'string' ? m.trim() : ''
    if (name && !out.includes(name)) out.push(name)
  }
  if (configured && !out.includes(configured)) out.unshift(configured)
  return out
}

/** 面板内容：按 store 里的启用顺序分组，自定义来源拆成多条 */
const modelPickerGroups = computed<ModelPickerGroup[]>(() => {
  const groups: ModelPickerGroup[] = []
  const custom = store.AIconfig.llm.custom
  const customSources = Array.isArray(custom?.sources) ? custom.sources : []
  for (const type of (store.enabledLlmTypes || [])) {
    if (type === 'custom') {
      customSources.forEach((src: any, i: number) => {
        if (store.isLlmSourceDisabled('custom', src?.id)) return
        const name = src?.name && String(src.name).trim()
        groups.push({
          key: `custom:${i}`,
          type: 'custom',
          customSourceIndex: i,
          // 未命名的来源用序号区分（多个自定义来源同名时也能分辨）
          label: name || (store.locales == 'zh' ? `自定义 ${i + 1}` : `Custom ${i + 1}`),
          models: modelsForLlmSource('custom', i),
        })
      })
      continue
    }
    groups.push({
      key: type,
      type,
      label: getLlmTypeDisplayName(type),
      models: modelsForLlmSource(type),
    })
  }
  return groups
})

/** 面板里某项是否是当前选中（来源 + 模型都相同） */
const isCurrentSource = (group: ModelPickerGroup): boolean => {
  const sel = currentModelSelection.value
  if (sel.type !== group.type) return false
  if (group.type !== 'custom') return true
  return (sel.customSourceIndex ?? store.AIconfig.llm.custom?.activeIndex ?? 0) === (group.customSourceIndex ?? 0)
}

const isModelPickerActive = (group: ModelPickerGroup, model: string): boolean =>
  isCurrentSource(group) && currentModelSelection.value.model === model

/**
 * 面板里真正显示的分组：
 * - 未搜索：有模型的来源 + 当前来源；其余「暂无模型」的来源收在底部展开项里；
 * - 搜索中：来源名命中 → 该来源全部模型；否则只留模型名命中的项（空组不显示）。
 */
const visibleModelPickerGroups = computed<ModelPickerGroup[]>(() => {
  const groups = modelPickerGroups.value
  const q = modelPickerQuery.value.trim().toLowerCase()
  if (!q) {
    return modelPickerShowEmpty.value
      ? groups
      : groups.filter((g) => g.models.length > 0 || isCurrentSource(g))
  }
  const out: ModelPickerGroup[] = []
  for (const g of groups) {
    const sourceHit = g.label.toLowerCase().includes(q)
    const models = sourceHit ? g.models : g.models.filter((m) => m.toLowerCase().includes(q))
    if (models.length) out.push({ ...g, models })
  }
  return out
})

/** 被收起的「暂无模型」来源数量（0 = 底部不显示展开项；搜索时不显示） */
const modelPickerEmptyGroupCount = computed(() => {
  if (modelPickerQuery.value.trim()) return 0
  return modelPickerGroups.value.filter((g) => !g.models.length && !isCurrentSource(g)).length
})

/** 把模型名按搜索词切成「命中 / 未命中」片段，用于高亮 */
const modelPickerNameParts = (name: string): Array<{ text: string; hit: boolean }> => {
  const q = modelPickerQuery.value.trim()
  if (!q) return [{ text: name, hit: false }]
  const idx = name.toLowerCase().indexOf(q.toLowerCase())
  if (idx < 0) return [{ text: name, hit: false }]
  const out: Array<{ text: string; hit: boolean }> = []
  if (idx > 0) out.push({ text: name.slice(0, idx), hit: false })
  out.push({ text: name.slice(idx, idx + q.length), hit: true })
  if (idx + q.length < name.length) out.push({ text: name.slice(idx + q.length), hit: false })
  return out
}

/** 搜索框里按 Enter：直接选中当前列表里的第一个模型 */
const pickFirstModelMatch = () => {
  const group = visibleModelPickerGroups.value.find((g) => g.models.length > 0)
  const model = group?.models[0]
  if (group && model) pickModelInPicker(group, model)
}

const closeModelPicker = () => {
  modelPickerVisible.value = false
  modelPickerQuery.value = ''
  modelPickerAbove.value = false
}

/** 清除本聊天的模型覆盖，重新跟随全局（预设「跟随默认」时可用；与旧占位项语义一致） */
const followGlobalModelInPicker = () => {
  const chat = currentChat.value
  if (!chat) return
  chat.config.llmType = ''
  chat.config.model = ''
  chat.config.customSourceIndex = undefined
  chat.config.llmPinned = false
  saveChats()
  closeModelPicker()
}

/** 刷新模型列表：只探测当前生效来源（与旧「选择模型」下拉点开时的刷新一致） */
const refreshModelPicker = async () => {
  if (modelPickerRefreshing.value) return
  modelPickerRefreshing.value = true
  try { await onModelSelectRefresh() } finally { modelPickerRefreshing.value = false }
}

/**
 * 点击来源标题：把聊天切到这个来源（用它自己的默认模型，和旧「模型类型」下拉一致），
 * 然后探测它的模型列表 —— 没探测过的来源（本地 Ollama / LM Studio 等）也能在面板里刷出模型。
 * 面板保持打开，探测结果直接出现在该来源下面。
 */
const selectLlmSourceInPicker = async (group: ModelPickerGroup) => {
  const chat = currentChat.value
  if (!chat) return
  if (!isCurrentSource(group)) {
    const list = modelsForLlmSource(group.type, group.customSourceIndex)
    chat.config.llmType = group.type
    chat.config.customSourceIndex = group.type === 'custom' ? group.customSourceIndex : undefined
    chat.config.model = getDefaultModel(group.type, group.customSourceIndex) || list[0] || ''
    // 在本聊天里显式选定来源 → 不再跟随全局 / 预设默认
    chat.config.llmPinned = true
    chat.online = false
    saveChats()
  }
  await refreshModelPicker()
}

/**
 * 计算并落位模型面板（position: fixed，靠按钮矩形换算）。
 *
 * 打开时与**窗口尺寸变化时**都走这里：面板是 teleport 到 body 的 fixed 元素，
 * 只算一次的话缩放窗口后它就停在旧坐标上（离按钮越来越远）。
 */
const positionModelPicker = () => {
  const rect = modelPickerBtnRef.value?.getBoundingClientRect()
  const panelWidth = 240
  const margin = 8
  const left = rect ? Math.min(rect.left, window.innerWidth - panelWidth - margin) : margin
  // 按钮在输入区（贴近窗口底部）：下方空间不足面板最小可用高度时向上弹
  const minPanelSpace = Math.min(window.innerHeight * 0.5, 360)
  const spaceBelow = rect ? window.innerHeight - rect.bottom - margin : 0
  const above = !!rect && spaceBelow < minPanelSpace + 12
  const rawTop = rect ? (above ? rect.top - 4 : rect.bottom + 4) : 56
  modelPickerAbove.value = above
  modelPickerPos.value = {
    left: Math.max(margin, left),
    top: above ? Math.max(margin, rawTop) : Math.max(margin, Math.min(rawTop, window.innerHeight - 140)),
  }
}

/** 窗口缩放时重排面板位置：用 rAF 合并连续的 resize（拖拽缩放会连发几十次） */
let modelPickerRepositionRaf = 0
const onWindowResizeForModelPicker = () => {
  if (!modelPickerVisible.value) return
  if (modelPickerRepositionRaf) return
  modelPickerRepositionRaf = requestAnimationFrame(() => {
    modelPickerRepositionRaf = 0
    if (modelPickerVisible.value) positionModelPicker()
  })
}

const toggleModelPicker = () => {
  if (isAnyExecuting.value) return
  if (modelPickerVisible.value) { closeModelPicker(); return }
  // 打开前先关闭输入区其它自研面板（模式 / 策略 / 工作区 / 关联项），保证同一时刻只有一个面板
  closeComposerPanels()
  positionModelPicker()
  modelPickerShowEmpty.value = false
  modelPickerQuery.value = ''
  modelPickerVisible.value = true
  // 打开即可直接输入搜索
  void nextTick(() => modelPickerSearchRef.value?.focus())
  void refreshModelPicker()
}

// 布局变化（左侧聊天列表开合、右侧栏宽度 / 开合、进入窄屏整屏模式）也会让按钮位移：
// 面板开着时跟着重排，避免"面板停在旧位置、和按钮分家"。
watch(
  () => [showSidebar.value, dockState.value.open, dockState.value.width, isNarrowLayout.value, composerManualHeight.value, isEmptyChat.value],
  () => onWindowResizeForModelPicker(),
)

/**
 * 选中面板里的一项：来源与模型一起写进当前聊天配置。
 * 与旧「模型类型」下拉一致：换来源后原连接状态失效；显式选择即钉住本聊天（llmPinned）。
 */
const pickModelInPicker = (group: ModelPickerGroup, model: string) => {
  if (isModelPickerActive(group, model)) { closeModelPicker(); return }
  const chat = currentChat.value
  if (!chat) return
  const sourceChanged = !isCurrentSource(group)
  chat.config.llmType = group.type
  chat.config.customSourceIndex = group.type === 'custom' ? group.customSourceIndex : undefined
  chat.config.model = model
  chat.config.llmPinned = true
  if (sourceChanged) chat.online = false
  saveChats()
  closeModelPicker()
}

/**
 * 「思考强度」选项：与「设置 → 模型 → 推理强度」同一套档位（none/low/medium/high/max）。
 * 不支持推理的后端会由 ai-core 自动忽略/降级，所以这里不按来源隐藏。
 */
const reasoningEffortOptions = computed(() => {
  const zh = store.locales == 'zh'
  return [
    { value: 'none', label: zh ? '关闭' : 'Off', title: zh ? '直接作答，不做深度思考（最快、最省 token）' : 'Answer directly, no deep reasoning (fastest, cheapest)' },
    { value: 'low', label: zh ? '低' : 'Low', title: zh ? '轻度思考：只对复杂问题多推理几步' : 'Light reasoning: a few extra steps on hard questions' },
    { value: 'high', label: zh ? '高' : 'High', title: zh ? '深度思考：更慢，但复杂任务更稳' : 'Deep reasoning: slower, steadier on complex tasks' },
    { value: 'max', label: zh ? '最高' : 'Max', title: zh ? '最大推理预算：最慢，适合难题（后端支持才生效）' : 'Largest reasoning budget: slowest, for hard problems (if supported)' },
  ] as const
})
/** 本聊天实际生效的思考强度（本聊天覆盖 > 全局设置 > none） */
const effectiveReasoningEffort = computed(() => {
  const raw = String(currentChat.value?.config?.reasoningEffort || store.AIconfig.llm.think || 'none')
  return raw === 'medium' ? 'high' : raw
})
/** 全局设置的档位名（用于「恢复跟随」的提示） */
const globalReasoningLabel = computed(() => {
  const raw = String(store.AIconfig.llm.think || 'none')
  const v = raw === 'medium' ? 'high' : raw
  return reasoningEffortOptions.value.find((o) => o.value === v)?.label || v
})
/** 设置本聊天的思考强度；传 null = 清除覆盖、恢复跟随设置页 */
const setReasoningEffort = (value: 'none' | 'low' | 'medium' | 'high' | 'max' | null) => {
  const chat = currentChat.value
  if (!chat) return
  if (value === null) delete chat.config.reasoningEffort
  else chat.config.reasoningEffort = value
  saveChats()
  const zh = store.locales == 'zh'
  const label = value === null
    ? (zh ? `思考强度已恢复为跟随设置（${globalReasoningLabel.value}）` : `Reasoning now follows Settings (${globalReasoningLabel.value})`)
    : (zh ? `思考强度：${reasoningEffortOptions.value.find((o) => o.value === value)?.label}` : `Reasoning: ${reasoningEffortOptions.value.find((o) => o.value === value)?.label}`)
  ElMessage.success(label)
}

// 执行中 / 切换聊天时收起面板：面板里显示的是当前聊天的模型，切走即失效
watch(isAnyExecuting, (running) => { if (running) closeModelPicker() })
watch(currentChatIndex, () => closeModelPicker())
// ==================== 发送消息 - 统一入口 ====================

/**
 * 发送入口（与 DSH 输入区一致）：
 * - 空闲 → 正常发送本轮任务；
 * - 运行中 → **入队**（不打断当前执行），本轮收尾后自动按序发出；
 *   队列里的条目在发出前可以编辑 / 排序 / 删除（见输入框上方的待执行队列面板）。
 * `opts.forceNewTurn` 供「队列已确认可发送」的内部路径使用（跳过入队判断）。
 */
const sendMessage = async (opts?: { forceNewTurn?: boolean }) => {
  const message = inputText.value.trim()
  const forceNewTurn = opts?.forceNewTurn === true

  // 运行中：入队（不打断本轮）；用户点「插话发送」后才进下一个 step，或本轮结束后发送
  if (!forceNewTurn && (isCurrentChatRunning.value || (currentChat.value?.mode === 'swarm' && swarmRunning.value && swarmRunChatId.value === currentChat.value?.id))) {
    if (enqueueCurrentInput()) {
      ElMessage.success(store.locales == 'zh'
        ? '已加入待执行队列：不打断当前执行；点「插话发送」后才在下一个 step 生效（Ctrl+Enter 置顶排队）'
        : 'Queued: the run continues; click Steer to deliver it at the next step (Ctrl+Enter moves it to the front)')
    }
    return
  }

  // 仅拦截「当前对话」执行中：A 对话在后台推理时，切到 B 应能正常输入发送
  // （isAnyExecuting 是全局的，若用它拦截，任何对话执行时其它对话都无法发送）
  if (isExecuting.value) {
    return
  }

  // 网页端（局域网共享）智能体模式：模型与工具全由主机提供，不再要求本端选模型 / 连接可用
  const isHostAgentMode = isBrowser && (currentChat.value.mode === 'agent' || currentChat.value.mode === 'agent2' || currentChat.value.mode === 'skill')

  // 「智能体 / 技能」模式下预设可「跟随默认」：此时聊天配置里没有具体模型，
  // 但全局来源的模型依然可用（见 effectiveChatModelValue）→ 只要有生效模型就允许发送
  const requiredModel = isAgentLikeMode.value ? effectiveChatModelValue.value.model : currentChat.value.config.model
  if (!isHostAgentMode && !requiredModel) {
    console.log('请先选择模型')
    return
  }
  
  if (!message && currentUploads.value.length === 0) {
    console.log('请输入消息或上传文件')
    return
  }
  
  // 集群模式：模型来自各成员的 Agent 预设（群主用全局设置），与当前对话的模型配置无关 → 跳过连接检查
  if (!isHostAgentMode && currentChat.value.mode !== 'swarm' && !currentChat.value.online) {
    if(!testCurrentModelConnection()){
      try {
        await ElMessageBox.confirm('模型未连接，是否继续发送？', '提示', {
          confirmButtonText: '继续发送',
          cancelButtonText: '取消',
          type: 'warning'
        })
      } catch { return }
    }
  }

  // 参照 DSH：首条用户消息一发出就先落一个确定性回退标题；LLM 只做异步润色。
  ensureChatFallbackTitle(currentChat.value, message)
  // 标题只依赖首条用户消息，不依赖本轮产出 → 发送后立刻并发润色，不等推理 / 工作流结束
  // （智能体一轮可能跑很久，等结束才改名会让人以为「没自动命名」；在途去重 + 失败上限
  //  保证不会重复请求，结束时的兜底调用也会自行跳过）
  void maybeRefineChatTitle(currentChat.value, message)

  // 根据当前聊天模式处理（技能模式已并入「智能体」：mode='skill' 的旧存档统一走 agent 循环）
  switch (currentChat.value.mode) {
    case 'swarm':
      await handleSwarmMode(message)
      break
    case 'skill':
    case 'agent2':
      if (isBrowser) await handleBrowserAgentMode(message)
      else await handleAgentLoopMode(message)
      break
    case 'agent':
      if (isBrowser) await handleBrowserAgentMode(message)
      else await handleAgentMode(message)
      break
    case 'workflow':
      await runWorkflow(message)
      break
    case 'retrieval':
      await sendChatMessage(message)
      break
    default:
      await sendChatMessage(message)
  }
  // 本轮发送出去后不自动续投；剩余队列等本轮结束或用户点「插话发送」
}

// ==================== Agent 循环模式（agent2）/ 技能新路径 / 预设工具 ====================
// 执行逻辑已抽到 composables/useAgentRun.ts（此处仅接线，名称保持与模板一致）
const {
  buildAgentProviderConfig,
  attachAgentToChat,
  detachAgentFromChat,
  startAgentSessionInChat,
  handleAgentLoopMode,
  handleAgentPresetMode,
  handleBrowserAgentMode,
  /** 运行中投递（steer）：队列消息在 step 边界交给正在执行的会话，不打断本轮 */
  steerRunningAgents,
  reconcileAgentRuns,
  stopAgentsInChat,
  resetAgentChatSession,
  resetAllAgentSessions,
  disposeAgentRun,
} = useAgentRun({  getCurrentChat: () => currentChat.value,
  getChatById: (id: string) => (chats.value || []).find((c: any) => String(c?.id) === String(id)),
  saveChats,
  scrollToBottom,
  scheduleAutoScroll,
  buildUserMessageFromUploads,
  inputText,
  currentUploads,
  autoScrollEnabled,
  skillManager,
  onSkillList: () => handleSkillList(),
  onSkillHelp: (name: string) => handleSkillHelp(name),
  generateChatTitle: (_firstResponse: string, chat?: any) => maybeRefineChatTitle(chat ?? currentChat.value),
  // 智能体运行结束：清空步骤指示器（避免 step-success 等残留显示）
  clearStepIndicator: () => {
    globalExecutionState.value.currentStep = ''
    globalExecutionState.value.stepIcon = ''
    globalExecutionState.value.stepIndicatorClass = ''
  },
})

// ==================== MCP 会话实时镜像 ====================
// MCP 运行在主进程，不经过 Home 的发送路径；打开 MCP 会话时挂到 agentBridge，
// 复用普通智能体的步骤投影（思考/工具/正文）实时刷新，而不是等最终回复。
// 记录“挂到哪个 chat 对象”而不只是 chatId：chats-changed 会替换数组对象，
// 只按 id 去重会让镜像继续更新旧对象，新打开/新渲染的 MCP 会话看不到步骤。
const mcpMirrorAttached = new Map<string, { chat: any; viewId: string; timer?: ReturnType<typeof setTimeout> | null }>()
const attachOneMcpMirror = async (chat: any) => {
  // 索引里的 MCP 会话是懒加载项：必须先补齐正文，否则 attach 后的步骤/统计
  // 会被 saveChats 的 _lazy 过滤跳过，刷新后又只剩最终正文。
  if (chat?._lazy === true) {
    chat = await hydrateChat(chat)
  }
  const viewId = String(chat?.agentSessionId || '')
  if (!chat?.mcpOrigin || !viewId) return
  const attached = mcpMirrorAttached.get(String(chat.id))
  if (attached && attached.chat === chat && attached.viewId === viewId) return
  if (attached?.timer) clearTimeout(attached.timer)
  let assistant: any = [...(chat.messages || [])].reverse().find((m: any) => m?.role === 'assistant')
  if (!assistant) {
    assistant = { role: 'assistant', content: '', timestamp: Date.now(), isExecuting: true, streaming: false, executionType: 'skill' }
    chat.messages = [...(chat.messages || []), assistant]
  }
  assistant.agentViewId = viewId
  const entry: { chat: any; viewId: string; timer?: ReturnType<typeof setTimeout> | null; fallbackTried?: boolean; revision?: number } = { chat, viewId, timer: null, fallbackTried: false, revision: 0 }
  mcpMirrorAttached.set(String(chat.id), entry)
  const tick = async () => {
    if (mcpMirrorAttached.get(String(chat.id)) !== entry) return
    try {
      const snap: any = await mcpManager.getAgentSnapshot(viewId, entry.revision || 0)
      if (mcpMirrorAttached.get(String(chat.id)) !== entry) return
      if (!snap) {
        if (!entry.fallbackTried && chat.isGenerating === true) {
          entry.fallbackTried = true
          try {
            const view = await agentBridge.restore(viewId)
            if (view && (view.status === 'running' || view.status === 'stopping')) {
              attachAgentToChat(viewId, assistant, chat)
              agentBridge.refresh(viewId)
            }
          } catch { /* 旧主进程不支持 snapshot 时走桥接回退 */ }
        }
        entry.timer = setTimeout(() => { void tick() }, 800)
        return
      }
      // 双保险：只允许当前会话、且 chat_id 对得上的快照落地，避免后台 run
      // 因索引/对象切换被投到当前会话。
      if (String(currentChat.value?.id || '') !== String(chat.id)
        || (snap.chat_id && String(snap.chat_id) !== String(chat.id))) {
        entry.timer = null
        mcpMirrorAttached.delete(String(chat.id))
        return
      }
      const incoming = Array.isArray(snap.units)
        ? snap.units.map((u: any) => { const { _rev, ...rest } = u; return rest })
        : []
      if (snap.full || !entry.revision) {
        if (incoming.length) assistant.executionUnits = incoming
        else if (!Array.isArray(assistant.executionUnits)) assistant.executionUnits = []
      } else if (incoming.length) {
        if (!Array.isArray(assistant.executionUnits)) assistant.executionUnits = []
        for (const unit of incoming) {
          const index = assistant.executionUnits.findIndex((u: any) => String(u.id) === String(unit.id))
          if (index >= 0) assistant.executionUnits[index] = unit
          else assistant.executionUnits.push(unit)
        }
      }
      if (Number(snap.revision) > 0) entry.revision = Number(snap.revision)
      if (snap.plan !== undefined && chat.agentPlan !== snap.plan) chat.agentPlan = snap.plan
      if (Array.isArray(snap.todos)) {
        const nextTodos = JSON.stringify(snap.todos)
        if (JSON.stringify(chat.agentTodos || []) !== nextTodos) chat.agentTodos = snap.todos
      }
      if (snap.goal !== undefined && JSON.stringify(chat.agentGoal ?? null) !== JSON.stringify(snap.goal)) chat.agentGoal = snap.goal
      assistant.executionTime = snap.endedAt ? Math.max(0, snap.endedAt - snap.startedAt) : Math.max(0, Date.now() - snap.startedAt)
      assistant.model = assistant.model || ''
      if (snap.output) assistant.content = snap.output
      assistant.isExecuting = snap.status === 'running' || snap.status === 'queued'
      assistant.streaming = assistant.isExecuting
      if (snap.lastUsage) {
        const usage = snap.lastUsage
        const promptTokens = Number(usage.promptTokens) || snap.promptTotal || 0
        const completionTokens = Number(usage.completionTokens) || snap.completionTotal || 0
        const totalTokens = Number(usage.totalTokens) || promptTokens + completionTokens
        const genMs = Number(snap.lastGenMs) > 0 ? Number(snap.lastGenMs) : Math.max(0, Date.now() - snap.startedAt)
        assistant.tokenStats = {
          promptTokens,
          completionTokens,
          totalTokens,
          duration: genMs,
          ...(Number(snap.lastTtftMs) > 0 ? { ttftMs: Number(snap.lastTtftMs) } : {}),
        }
      }
      if (assistant.isExecuting) {
        chat.isGenerating = true
        chat.online = true
        entry.timer = setTimeout(() => { void tick() }, 500)
      } else {
        chat.isGenerating = false
        chat.online = false
        entry.timer = null
      }
    } catch {
      // 旧主进程没有 agentMcp:snapshot：回退到 agentBridge，保证 MCP 步骤仍能显示。
      if (!entry.fallbackTried && chat.isGenerating === true) {
        entry.fallbackTried = true
        try {
          const view = await agentBridge.restore(viewId)
          if (view && (view.status === 'running' || view.status === 'stopping')) {
            attachAgentToChat(viewId, assistant, chat)
            agentBridge.refresh(viewId)
          }
        } catch { /* ignore */ }
      }
      entry.timer = null
    }
  }
  void tick()
}
const detachOtherMcpMirrors = (keepChatId: string) => {
  for (const [id, entry] of mcpMirrorAttached) {
    if (id === keepChatId) continue
    if (entry.timer) clearTimeout(entry.timer)
    detachAgentFromChat(entry.viewId)
    mcpMirrorAttached.delete(id)
  }
}
/**
 * 只给当前打开的 MCP 会话挂实时投影。8 个 MCP 同时跑时，若全部挂载，
 * 每个 step / 工具结果都会复制进渲染层；这是界面 OOM 的主要来源。
 * 切到哪个会话再挂哪个，其它会话只保留主进程日志。
 */
const attachCurrentMcpMirror = async () => {
  const chat: any = currentChat.value
  // 即使索引里的 isGenerating 暂时滞后，只要当前是 MCP 会话就继续轮询；
  // snapshot 会给出真实 run 状态，避免“主进程在推理、前端一直没反应”。
  const keep = chat?.mcpOrigin === true ? String(chat.id) : ''
  void mcpManager.setAgentFocus(keep ? String(chat?.agentSessionId || '') : null)
  // 后台 MCP 的 token 流只保留在主进程；否则 8 个任务每秒都会把 chunk/工具事件
  // 推进 Vue 响应式对象，导致界面卡死。切到哪个会话，就解除哪个会话的静音。
  agentBridge.setMutedSessions(
    (chats.value || [])
      .filter((c: any) => c?.mcpOrigin === true && c?.isGenerating === true && String(c.id) !== keep)
      .map((c: any) => String(c.agentSessionId || ''))
      .filter(Boolean),
  )
  detachOtherMcpMirrors(keep)
  if (!keep) return
  await attachOneMcpMirror(chat)
}
watch(
  () => [currentChat.value?.id, currentChat.value?.isGenerating, (currentChat.value as any)?._lazy] as const,
  () => { void attachCurrentMcpMirror() },
  { immediate: true },
)
// chats-changed 会用新数组/新对象替换会话；对象替换后重新挂当前会话。
watch(() => chats.value, () => { void attachCurrentMcpMirror() }, { flush: 'post' })

/** Agent 预设模式发送：已迁移到 agent 循环 + 统一工具注册表（useAgentRun.handleAgentPresetMode）。
 *   systemPrompt = 预设提示（角色 + 知识库能力说明），能力槽 → 工具白名单，
 *   kbPaths = 预设关联知识库，seedHistory = 聊天历史种子保持上下文。 */
const handleAgentMode = async (message: string, targetChat?: any, meta?: AgentRunMeta) => {
  const chat = targetChat || currentChat.value
  const preset = store.agentPresets.find((c: any) => c.id === chat.config?.presetId)
  if (!preset) return
  return await handleAgentPresetMode(message, preset, chat, meta)
}


// ==================== 工作流相关函数 ====================

/** 取当前工作流里某个节点的 DSL 数据（步骤卡片的「参数」区用） */
const workflowNodeData = (nodeId: string): Record<string, any> | undefined => {
  const nodes = ((currentChat.value?.config?.workflowData as any)?.workflow?.graph?.nodes ?? []) as any[]
  const node = nodes.find((n) => String(n?.id) === String(nodeId))
  return (node?.data ?? undefined) as Record<string, any> | undefined
}

/** 步骤卡片的参数：只挑该节点最关键的输入（与智能体模式的工具参数区一致，避免整段 DSL） */
const workflowUnitArgs = (data: Record<string, any> | undefined): Record<string, any> | undefined => {
  if (!data) return undefined
  const pick = (keys: string[]): Record<string, any> | undefined => {
    const out: Record<string, any> = {}
    for (const key of keys) {
      const value = data[key]
      if (value === undefined || value === null || value === '') continue
      if (Array.isArray(value) && !value.length) continue
      if (typeof value === 'object' && !Array.isArray(value) && !Object.keys(value).length) continue
      out[key] = value
    }
    return Object.keys(out).length ? out : undefined
  }
  const selectorText = (value: unknown): string => (Array.isArray(value) ? value.filter(Boolean).join('.') : String(value ?? ''))

  switch (String(data.type)) {
    case 'start':
      return Array.isArray(data.variables) && data.variables.length
        ? { 输入变量: (data.variables as any[]).map((v) => `${v.label || v.variable}（${v.variable}）`) }
        : undefined
    case 'end':
      return Array.isArray(data.outputs) && data.outputs.length
        ? { 输出: (data.outputs as any[]).map((o) => `${o.variable} ← ${selectorText(o.value_selector)}`) }
        : undefined
    case 'llm':
      return {
        模型: data.model?.name ? `${data.model.provider} · ${data.model.name}` : '未配置',
        提示词: (Array.isArray(data.prompt_template) ? data.prompt_template as any[] : [])
          .map((m) => `${m.role}: ${m.text}`)
          .join('\n'),
      }
    case 'question-classifier':
      return {
        输入: selectorText(data.query_variable_selector),
        分类: (Array.isArray(data.classes) ? data.classes as any[] : []).map((c) => `${c.id} · ${c.label || c.name || ''}`),
      }
    case 'if-else':
      return {
        条件: (Array.isArray(data.cases) ? data.cases as any[] : []).map((c, index) => {
          const parts = (Array.isArray(c.conditions) ? c.conditions : []).map(
            (x: any) => `${selectorText(x.variable_selector)} ${x.comparison_operator || ''} ${x.value ?? ''}`.trim(),
          )
          return `case ${c.case_id || index + 1}: ${parts.join(` ${c.logical_operator || 'and'} `)}`
        }),
      }
    case 'code':
      return { 语言: data.code_language, 输入变量: (Array.isArray(data.variables) ? data.variables as any[] : []).map((v) => v.variable), 代码: data.code }
    case 'template-transform':
      return {
        模板: data.template,
        变量: (Array.isArray(data.variables) ? data.variables as any[] : []).map((v) => `${v.variable} ← ${selectorText(v.value_selector)}`),
      }
    case 'http-request':
      return pick(['url', 'method', 'headers', 'params', 'body'])
    case 'knowledge-retrieval':
    case 'ai-km-knowledge':
      return pick(['kb_path', 'query_variable_selector', 'retrieval_mode', 'multiple_retrieval_config'])
    case 'iteration':
      return pick(['iterator_selector', 'output_selector', 'is_parallel', 'error_handle_mode'])
    case 'loop':
      return pick(['loop_count', 'loop_variables', 'break_conditions', 'error_handle_mode'])
    case 'assigner':
    case 'variable-assigner':
      return {
        赋值: (Array.isArray(data.items) ? data.items as any[] : []).map(
          (i) => `${selectorText(i.variable_selector)} ${i.operation || i.write_mode || 'over-write'}`,
        ),
      }
    case 'parameter-extractor':
      return pick(['query', 'instruction', 'parameters', 'model'])
    case 'list-operator':
      return pick(['variable', 'filter_by', 'order_by', 'extract_by', 'limit'])
    case 'document-extractor':
      return pick(['variable_selector'])
    case 'tool':
    case 'ai-km-mcp':
      return pick(['tool_name', 'tool_parameters', 'mcp_server'])
    case 'ai-km-word':
      return pick(['template', 'style_path', 'dir_path', 'file_name', 'content_variable_selector'])
    case 'ai-km-csv':
      return pick(['file_path', 'delimiter', 'has_header', 'load_mode', 'preview_rows'])
    case 'ai-km-file':
      return pick(['file_path', 'file_mode', 'file_templates'])
    case 'ai-km-subflow':
      return pick(['subflow_path', 'subflow_name', 'variables'])
    default:
      return undefined
  }
}

/** 步骤卡片的结果：优先取该节点的主要输出（折叠态显示一行摘要，与智能体模式的工具结果一致） */const workflowUnitResultText = (nodeType: string, result: unknown): string => {
  let outputs: Record<string, any> = {}
  if (result && typeof result === 'object' && !Array.isArray(result)) outputs = result as Record<string, any>
  else if (typeof result === 'string') {
    try {
      const parsed = JSON.parse(result)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) outputs = parsed
    } catch {
      return result
    }
  }
  const primaryKeys = nodeType === 'llm'
    ? ['text', 'reasoning_content']
    : nodeType === 'answer'
      ? ['answer']
      : nodeType === 'http-request'
        ? ['body']
        : nodeType === 'template-transform' || nodeType === 'variable-aggregator'
          ? ['output']
          : ['text', 'output', 'answer', 'body', 'result']
  for (const key of primaryKeys) {
    const value = outputs[key]
    if (typeof value === 'string' && value.trim()) return value
    if (value !== undefined && value !== null && typeof value !== 'object') return String(value)
  }
  if (Object.keys(outputs).length) return prettyJson(outputs)
  return typeof result === 'string' ? result : ''
}

/** 工作流最终输出：聚合结果（JSON）转成易读文本——单个输出直接给值，多个输出列成列表 */
const formatWorkflowOutput = (raw: unknown): string => {
  const text = typeof raw === 'string' ? raw : prettyJson(raw)
  const trimmed = String(text ?? '').trim()
  if (!trimmed.startsWith('{')) return trimmed
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    const entries = Object.entries(parsed || {})
    if (!entries.length) return trimmed
    if (entries.length === 1) {
      const value = entries[0][1]
      return typeof value === 'string' ? value : prettyJson(value)
    }
    return entries.map(([key, value]) => `- **${key}**：${typeof value === 'string' ? value : prettyJson(value)}`).join('\n')
  } catch {
    return trimmed
  }
}

const initWorkflowRunner = () => {
  if (!currentChat.value.config.workflowData) {
    globalExecutionState.value.workflowRunner = null
    return
  }
  // 该聊天的工作流正在后台执行（切模块未中断）时复用现有 runner，避免重复创建
  const runningWorkflowMsg = currentChat.value.messages.find(m => m.isExecuting && m.executionType === 'workflow')
  if (runningWorkflowMsg && globalExecutionState.value.workflowRunner) {
    return
  }
  
  const callbacks: ChatWorkflowCallbacks = {
    onNodeStart: (nodeId, nodeName, nodeType) => {
      console.log(`工作流节点开始: ${nodeName} (${nodeType})`)
      
      const messages = currentChat.value.messages
      const workflowMessage = messages.find(msg => msg.isExecuting && msg.executionType === 'workflow')
      
      if (workflowMessage && workflowMessage.executionUnits) {
        const existingIndex = workflowMessage.executionUnits.findIndex(u => u.id === nodeId)
        const unit: WorkflowUnit = {
          id: nodeId,
          name: nodeName,
          nodeType: nodeType,
          status: 'running',
          startTime: Date.now(),
          args: workflowUnitArgs(workflowNodeData(nodeId))
        }
        
        if (existingIndex !== -1) {
          workflowMessage.executionUnits.splice(existingIndex, 1, { ...workflowMessage.executionUnits[existingIndex], ...unit })
        } else {
          workflowMessage.executionUnits.push(unit)
        }
        
        workflowMessage.executionUnits = [...workflowMessage.executionUnits]
        
        workflowMessage.executionProgress = {
          completed: workflowMessage.executionUnits.filter(u => u.status === 'success' || u.status === 'error').length,
          total: globalExecutionState.value.workflowRunner?.nodeCount ?? 0
        }
      }
      
      setStep(`执行节点: ${nodeName}`, 'fa fa-cog fa-spin', 'step-executing')
      scrollToBottom()
    },
    
    // 节点流式输出：写进该步骤卡片（折叠态就是单行摘要，展开可看全文），与智能体模式一致
    onNodeStream: (nodeId, _chunk, accumulated) => {
      const workflowMessage = currentChat.value.messages.find(msg => msg.isExecuting && msg.executionType === 'workflow')
      if (!workflowMessage?.executionUnits) return
      const index = workflowMessage.executionUnits.findIndex(u => u.id === nodeId)
      if (index === -1) return
      const unit = workflowMessage.executionUnits[index] as WorkflowUnit
      unit.streamContent = accumulated
      unit.status = 'running'
      workflowMessage.executionUnits.splice(index, 1, { ...unit })
      workflowMessage.executionUnits = [...workflowMessage.executionUnits]
      scheduleAutoScroll()
    },
    
    onNodeComplete: (nodeId, nodeName, nodeType, status, result) => {
      console.log(`工作流节点完成: ${nodeName} - ${status}`, result)
      
      const messages = currentChat.value.messages
      const workflowMessage = messages.find(msg => msg.isExecuting && msg.executionType === 'workflow')
      
      if (workflowMessage && workflowMessage.executionUnits) {
        const nodeIndex = workflowMessage.executionUnits.findIndex(u => u.id === nodeId)
        if (nodeIndex !== -1) {
          const unit = workflowMessage.executionUnits[nodeIndex] as WorkflowUnit
          let resultText = workflowUnitResultText(nodeType, result)
          // 结束节点常常没声明输出（对话型应用由「直接回复」节点给出正文）：用已执行的回复节点正文兜底，
          // 这样最后一张步骤卡片与消息正文一致，不会显示空 JSON
          if (!resultText && nodeType === 'end') {
            resultText = (workflowMessage.executionUnits as WorkflowUnit[])
              .filter((u) => u.nodeType === 'answer' && u.resultPreview)
              .map((u) => String(u.resultPreview))
              .join('\n\n')
          }
          const updatedUnit: WorkflowUnit = {
            ...unit,
            // 状态用对话侧的四态（pending/running/success/error），与智能体模式一致
            status: status,
            endTime: Date.now(),
            streamContent: undefined,
            resultPreview: resultText || unit.resultPreview
          }
          if (!resultText && status === 'error') {
            updatedUnit.error = typeof result === 'string' ? result : String(result ?? '')
          }
          
          workflowMessage.executionUnits.splice(nodeIndex, 1, updatedUnit)
          workflowMessage.executionUnits = [...workflowMessage.executionUnits]
        }
        
        workflowMessage.executionProgress = {
          completed: workflowMessage.executionUnits.filter(u => u.status === 'success' || u.status === 'error').length,
          total: globalExecutionState.value.workflowRunner?.nodeCount ?? 0
        }
      }
      
      scrollToBottom()
    },
    
    onNodeStatusUpdate: (nodeId, status, result) => {
      if (result) {
        try {
          const parsedResult = JSON.parse(result)
          // 修复1: 确保流式内容正确累积，不重复
          if (parsedResult.streaming && parsedResult.result) {
            const messages = currentChat.value.messages
            const workflowMessage = messages.find(msg => msg.isExecuting && msg.executionType === 'workflow')
            
            if (workflowMessage && workflowMessage.executionUnits) {
              const nodeIndex = workflowMessage.executionUnits.findIndex(u => u.id === nodeId)
              if (nodeIndex !== -1) {
                const unit = workflowMessage.executionUnits[nodeIndex] as WorkflowUnit
                if (unit.nodeType === 'reasoning') {
                  // 修复: 检查是否是重复发送，通过比较长度避免重复
                  const newContent = parsedResult.result
                  if (!unit.streamContent) {
                    unit.streamContent = ''
                  }
                  
                  // 避免重复累积 - 如果新内容不是现有内容的简单追加，则替换
                  // 这可以防止由于网络问题导致的内容重叠
                  if (!unit.streamContent.endsWith(newContent) && newContent.length > unit.streamContent.length) {
                    unit.streamContent = newContent
                  }
                  
                  unit.resultPreview = unit.streamContent
                  
                  if (unit.resultPreview && unit.resultPreview.length > 5000) {
                    unit.resultPreview = unit.resultPreview.substring(0, 5000) + '...'
                  }
                  
                  workflowMessage.executionUnits[nodeIndex] = { ...unit }
                  workflowMessage.executionUnits = [...workflowMessage.executionUnits]
                }
              }
            }
          }
        } catch {}
      }
    },
    
    onPythonError: (nodeId, nodeName, error, traceback) => {
      console.error(`工作流Python节点错误: ${nodeName} - ${error}`)
      
      const messages = currentChat.value.messages
      const workflowMessage = messages.find(msg => msg.isExecuting && msg.executionType === 'workflow')
      
      if (workflowMessage && workflowMessage.executionUnits) {
        const nodeIndex = workflowMessage.executionUnits.findIndex(u => u.id === nodeId)
        if (nodeIndex !== -1) {
          const updatedUnit = {
            ...workflowMessage.executionUnits[nodeIndex],
            error: error
          }
          workflowMessage.executionUnits.splice(nodeIndex, 1, updatedUnit)
          workflowMessage.executionUnits = [...workflowMessage.executionUnits]
        }
      }
      
      if (!workflowMessage?.executionStats) {
        workflowMessage!.executionStats = { total: 0, success: 0, failed: 0, time: 0, errors: [] }
      }
      if (!workflowMessage!.executionStats.errors) {
        workflowMessage!.executionStats.errors = []
      }
      workflowMessage!.executionStats.errors.push({
        id: nodeId,
        name: nodeName,
        error: error
      })
    },
    
    onDecisionBranchSelected: (nodeId, nodeName, branchId, branchName, reason) => {
      console.log(`决策节点分支选择: ${nodeName} -> ${branchName} (${branchId})`)
      
      const messages = currentChat.value.messages
      const workflowMessage = messages.find(msg => msg.isExecuting && msg.executionType === 'workflow')
      
      if (workflowMessage && workflowMessage.executionUnits) {
        const nodeIndex = workflowMessage.executionUnits.findIndex(u => u.id === nodeId)
        if (nodeIndex !== -1) {
          const unit = workflowMessage.executionUnits[nodeIndex] as WorkflowUnit
          const decisionText = `${store.locales=='zh' ? '选择分支: ' : 'Selected branch: '}${branchName}`
          const updatedUnit = {
            ...unit,
            decisionInfo: decisionText,
            // 折叠态摘要显示选中的分支（分支节点「结果」就是这个选择）
            resultPreview: unit.resultPreview || decisionText
          }
          workflowMessage.executionUnits.splice(nodeIndex, 1, updatedUnit)
          workflowMessage.executionUnits = [...workflowMessage.executionUnits]
        }
      }
      
      scrollToBottom()
    },
    
    onProgress: (completed, total, currentNode) => {
      const messages = currentChat.value.messages
      const workflowMessage = messages.find(msg => msg.isExecuting && msg.executionType === 'workflow')
      
      if (workflowMessage) {
        workflowMessage.executionProgress = {
          completed,
          total
        }
      }
    },
    
    onComplete: (success, finalResult, aggregatedResults) => {
      const messages = currentChat.value.messages
      const workflowMessageIndex = messages.findIndex(msg => msg.isExecuting && msg.executionType === 'workflow')
      
      if (workflowMessageIndex !== -1) {
        const workflowMessage = messages[workflowMessageIndex]
        workflowMessage.isExecuting = false
        workflowMessage.content = success ? formatWorkflowOutput(finalResult) : `${store.locales=='zh' ? '工作流执行失败: ' : 'Workflow execution failed: '}${finalResult}`
        workflowMessage.executionTime = Date.now() - workflowStartTime.value
        
        if (success && aggregatedResults && aggregatedResults.executionStats) {
          workflowMessage.executionStats = {
            total: aggregatedResults.executionStats.totalNodes,
            success: aggregatedResults.executionStats.completedNodes,
            failed: aggregatedResults.executionStats.failedNodes,
            time: aggregatedResults.executionStats.executionTime,
            errors: aggregatedResults.executionStats.errors
          }
        }
      }
      
      if (!success) {
        workflowError.value = true
      }
      
      globalExecutionState.value = {
        ...globalExecutionState.value,
        isExecuting: false,
        executionType: null,
        chatId: null,
        currentStep: '',
        stepIcon: '',
        stepIndicatorClass: ''
      }
      
      saveChats()
      
      setStep(success ? (store.locales=='zh' ? '工作流执行完成' : 'Workflow execution completed') : (store.locales=='zh' ? '工作流执行失败' : 'Workflow execution failed'), 
              success ? 'fa fa-check-circle' : 'fa fa-exclamation-circle', 
              success ? 'step-success' : 'step-error')
      
      setTimeout(() => {
        setStep('', '', '')
      }, 3000)
      
      scrollToBottom()
    },
    
    onLog: (message, level) => {
      //console.log(`[工作流 ${level}] ${message}`)
    }
  }
  
  globalExecutionState.value.workflowRunner = new WorkflowChatRunner({
    store,
    t: createFlowT(store.locales || 'zh'),
    document: currentChat.value.config.workflowData,
    callbacks,
  })
}

const workflowStartTime = workflowStartTimeRef

const validateWorkflow = async (): Promise<boolean> => {
  if (!globalExecutionState.value.workflowRunner || !currentChat.value.config.workflowData) {
    return false
  }
  
  try {
    const workflowData = currentChat.value.config.workflowData
    const graph = workflowData.workflow?.graph
    
    if (!graph || !Array.isArray(graph.nodes)) {
      throw new Error(store.locales=='zh' ? '无效的工作流文件格式' : 'Invalid workflow file format')
    }
    
    const nodeTypes = new Set(graph.nodes.map((node: any) => String(node.data.type)))
    const requiredTypes = ['start', 'end']
    
    for (const type of requiredTypes) {
      if (!nodeTypes.has(type)) {
        throw new Error(store.locales=='zh' ? `工作流缺少 ${type} 节点` : `Workflow has no ${type} node`)
      }
    }
    
    if (!Array.isArray(graph.edges)) {
      throw new Error(store.locales=='zh' ? '工作流连接数据无效' : 'Invalid workflow edges')
    }
    
    return true
  } catch (error: any) {
    console.error('工作流验证失败:', error)
    workflowError.value = true
    return false
  }
}

const runWorkflow = async (userInput: string) => {
  if (!globalExecutionState.value.workflowRunner || !currentChat.value.config.workflowData) {
    ElMessage.warning('工作流未正确初始化')
    return
  }
  
  const chatId = currentChat.value.id
  const currentChatData = currentChat.value
  
  workflowError.value = false
  
  globalExecutionState.value = {
    ...globalExecutionState.value,
    isExecuting: true,
    executionType: 'workflow',
    chatId: chatId
  }
  
  // 用户消息
  const { content: msgContent, images, fileAttachments } = buildUserMessageFromUploads(userInput)
  const userMessage: ChatMessage = {
    role: 'user',
    content: msgContent,
    timestamp: Date.now(),
    images,
    fileAttachments
  }
  currentChatData.messages.push(userMessage)
  currentUploads.value = []
  inputText.value = ''
  autoScrollEnabled.value = true
  scrollToBottom()
  
  // 该次执行的步骤统一挂在一条助手消息上（executionUnits → tool-box 时间线），
  // 与智能体模式的步骤样式一致
  const runner = globalExecutionState.value.workflowRunner
  const workflowMessage: ChatMessage = {
    role: 'assistant',
    content: '',
    timestamp: Date.now(),
    executionType: 'workflow',
    isExecuting: true,
    executionUnits: [],
    executionProgress: { completed: 0, total: runner?.nodeCount ?? 0 }
  }
  currentChatData.messages.push(workflowMessage)
  scrollToBottom()
  
  // 构建带文件内容的工作流输入
  let workflowInput = userInput
  if (userMessage.fileAttachments && userMessage.fileAttachments.length > 0) {
    const fileBlocks = userMessage.fileAttachments.map(f =>
      `[文件: ${f.name} (${f.charCount}字)]\n\`\`\`\n${f.content}\n\`\`\``
    )
    const fileContext = fileBlocks.join('\n\n')
    workflowInput = userInput ? `${fileContext}\n\n${userInput}` : fileContext
  }

  try {
    workflowStartTime.value = Date.now()
    
    if (!runner?.setStartNodeInput(workflowInput)) {
      throw new Error('设置起始节点输入失败')
    }
    
    // 回调由 runner 自带（initWorkflowRunner 里注册）：节点开始 / 流式 / 完成 / 分支都会写进
    // 上面那条助手消息的 executionUnits，渲染出来就是与智能体模式一致的步骤卡片列表
    await runner.run()

    // 工作流完成后润色标题（输入仍是首条用户消息，不用最后一条助手输出）
    void maybeRefineChatTitle(currentChatData)
    
  } catch (error: any) {
    console.error('运行工作流失败:', error)
    
    // 收尾：还在执行的步骤标记为失败，消息补上错误内容并结束执行态（与智能体模式一致）
    if (workflowMessage.executionUnits?.length) {
      workflowMessage.executionUnits = workflowMessage.executionUnits.map((unit: any) =>
        unit.status === 'running'
          ? { ...unit, status: 'error', endTime: Date.now(), error: unit.error || String(error?.message || error) }
          : unit,
      )
    }
    workflowMessage.isExecuting = false
    workflowMessage.streaming = false
    workflowMessage.content = workflowMessage.content
      || `${store.locales=='zh' ? '工作流执行失败: ' : 'Workflow execution failed: '} ${error?.message || error}`
    workflowMessage.executionTime = Date.now() - (workflowStartTime.value || Date.now())
    
    workflowError.value = true
    
    globalExecutionState.value = {
      ...globalExecutionState.value,
      isExecuting: false,
      executionType: null,
      chatId: null,
      currentStep: '',
      stepIcon: '',
      stepIndicatorClass: ''
    }
    
    setStep(store.locales=='zh' ? '工作流执行失败' : 'Workflow execution failed', 'fa fa-exclamation-circle', 'step-error')
    setTimeout(() => {
      setStep('', '', '')
    }, 3000)
  } finally {
    globalExecutionState.value = {
      ...globalExecutionState.value,
      isExecuting: false,
      executionType: null,
      chatId: null
    }
    saveChats()
    scrollToBottom()
  }
}

// ==================== 普通聊天消息发送（包含检索模式） ====================

// 生成主进程 AI 会话 id
const genRequestId = (): string => {
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

/** 记录首个流式 token 的时间（预填充/解码拆分的 TTFT 分母） */
const markFirstTokenAt = (message: any) => {
  if (message && !message._firstTokenAt) message._firstTokenAt = Date.now()
}

// 完成一条助手回复：写入最终内容 + token 统计 + 清理生成状态（发送与续接共用）
const completeAssistantReply = (chatData: any, content: string, metadata?: any) => {
  flushStreamRender()
  const lastMessage = chatData.messages[chatData.messages.length - 1]
  if (lastMessage?.role === 'assistant') {
    // 深度思考：把 <think>…</think> 从正文剥离，单独存 reasoning（供折叠展示 / 标题 / 统计），
    // 正文不再带标签，避免把思考内容污染历史与后续上下文回传
    const split = splitThinkText(content || '')
    content = split.content
    lastMessage.content = content
    if (split.reasoning) lastMessage.reasoning = split.reasoning
    lastMessage.streaming = false
    // 兜底：只要模型回复已结束，就关闭正在执行的 spinner；不再依赖 update_todo 是否同步更新。
    lastMessage.isExecuting = false

    // 记录 Token 统计（优先用 API 返回的 usage，缺失时估算）。
    // 注意：部分 OpenAI 兼容服务（本地 vLLM / llama.cpp / ninfer 等）流式只回
    // finish_reason、不回 usage，此时 metadata 里没有任何 token 字段。若直接按
    // metadata 取 0，界面会显示「0 tokens」且速度被隐藏，所以这里按输出内容估算。
    const meta = metadata || {}
    const promptTokens = Number(meta.prompt_tokens ?? meta.promptTokens ?? 0) || 0
    const reportedCompletion = meta.completion_tokens ?? meta.completionTokens
    // 输出 token 估算按正文 + 思考文本计算（思考 token 也计入 completion）
    const outputChars = (content || '').length + String(lastMessage.reasoning || '').length
    const completionTokens = (typeof reportedCompletion === 'number' && reportedCompletion > 0)
      ? reportedCompletion
      : Math.ceil(outputChars / 4)
    const totalTokens = Number(meta.total_tokens ?? meta.totalTokens ?? 0) || (promptTokens + completionTokens)
    const duration = Date.now() - (lastMessage._startTime || Date.now())
    const speed = duration > 0 && completionTokens > 0 ? (completionTokens / (duration / 1000)) : 0
    // 首 token 延迟：优先用流式回调实测，其次用后端 metadata。
    // 预填充速度 = promptTokens / TTFT；解码速度 = completionTokens / (总耗时 - TTFT)。
    const reportedTtft = Number(meta.ttft_ms ?? meta.ttftMs ?? 0) || 0
    const ttftMs = reportedTtft > 0
      ? reportedTtft
      : (lastMessage._firstTokenAt && lastMessage._startTime
        ? Math.max(1, Number(lastMessage._firstTokenAt) - Number(lastMessage._startTime))
        : 0)
    const prefillSpeed = ttftMs > 0 && promptTokens > 0 ? promptTokens / (ttftMs / 1000) : 0
    const decodeMs = ttftMs > 0 && duration > ttftMs ? duration - ttftMs : 0
    const decodeSpeed = decodeMs > 0 && completionTokens > 0 ? completionTokens / (decodeMs / 1000) : 0
    // 缓存命中（来源回报时才写）：0 命中也要记，界面才会显示「缓存 0%」而不是干脆不显示
    const cachedRaw = meta.cached_tokens ?? meta.cachedTokens
    const cacheReported = meta.cache_reported === true || meta.cacheReported === true || typeof cachedRaw === 'number'
    const cachedTokens = typeof cachedRaw === 'number' ? Math.max(0, cachedRaw) : 0
    lastMessage.tokenStats = {
      promptTokens,
      completionTokens,
      totalTokens,
      // 右上角速度与 DSH 同口径：解码阶段速度（已扣掉首 token 延迟）。
      // decodeSpeed 在无 TTFT 时为 0，退回总速度。
      speed: decodeSpeed > 0 ? decodeSpeed : (speed || 0),
      duration: duration || 0,
      ...(ttftMs > 0 ? { ttftMs } : {}),
      ...(prefillSpeed > 0 ? { prefillSpeed } : {}),
      ...(decodeMs > 0 ? { decodeMs } : {}),
      ...(decodeSpeed > 0 ? { decodeSpeed } : {}),
      ...(cacheReported
        ? { cachedTokens, promptTokensTotal: promptTokens, cacheReported: true }
        : {}),
    }
    delete lastMessage._startTime
    delete lastMessage._firstTokenAt
  }

  // 首条有效回复完成：若标题仍是回退值，用首条用户消息做一次 LLM 润色（不阻塞本轮回复）。
  void maybeRefineChatTitle(chatData)

  chatData.isGenerating = false
  chatData.activeRequestId = undefined
  chatData.messages.forEach((msg: any) => {
    if (msg?.role === 'assistant' && msg.isExecuting) {
      msg.isExecuting = false
      msg.streaming = false
    }
  })
  retrievalStats.value = null
  globalExecutionState.value.currentStep = ''
  globalExecutionState.value.stepIcon = ''
  globalExecutionState.value.stepIndicatorClass = ''
  globalExecutionState.value.abortController = null
  saveChats()
  scrollToBottom()
  void nextTick(() => {
    refreshRenderedMermaid()
    scheduleMermaidRender(true, 60)
  })

  // 自动朗读（设置 → 语音 → 合成 → 自动朗读）：助手回复收尾后把正文交给 TTS 队列。
  // 只念「当前正在看的会话」，后台会话完成不打扰；WeakSet 保证同一条消息只念一次
  // （completeAssistantReply 可能被 resume / 幂等收尾调用多次）。
  if (store.AIconfig.tts.autoSpeak) {
    const spokenMsg = chatData.messages[chatData.messages.length - 1]
    const sameChat = chatData?.id != null && currentChat.value?.id != null
      ? chatData.id === currentChat.value.id
      : chatData === currentChat.value
    if (sameChat && spokenMsg?.role === 'assistant' && !autoSpokenMessages.has(spokenMsg)) {
      const speakText = String(spokenMsg.content || '').trim()
      if (speakText) {
        autoSpokenMessages.add(spokenMsg)
        store.tts(speakText)
      }
    }
  }
}

// 已自动朗读过的消息（WeakSet：不落盘、不污染聊天记录）
const autoSpokenMessages = new WeakSet<object>()

// 重进模块时续接生成：用主进程按 requestId 缓冲的完整/部分回答恢复前端显示
/**
 * 解析 Qwen3/vLLM 深度思考的内联 <think>…</think> 标签（兼容流式中未闭合的段）：
 * - content：剥离思考后的正文；reasoning：思考文本（未闭合时开放标签后的内容都算思考）
 */
function splitThinkText(raw: string): { content: string; reasoning: string } {
  const text = String(raw || '')
  const openIdx = text.search(/<think>/i)
  if (openIdx === -1) {
    const closeIdx = text.search(/<\/think>/i)
    // 畸形输出兼容（GPUStack/vLLM 对 Qwen3 显式 enable_thinking 时只给 </think> 收尾、丢 <think> 开标签）：
    // 首个 </think> 之前的内容视为思考，其后为正文
    if (closeIdx === -1) return { content: text, reasoning: '' }
    return {
      content: text.slice(closeIdx + 8).replace(/<\/think>/gi, ''),
      reasoning: text.slice(0, closeIdx),
    }
  }
  const re = /<\/?think>/gi
  let content = ''
  let reasoning = ''
  let depth = 0
  let last = 0
  let m: RegExpExecArray | null
  re.lastIndex = 0
  while ((m = re.exec(text))) {
    const seg = text.slice(last, m.index)
    if (depth > 0) reasoning += seg
    else content += seg
    if (m[0].startsWith('</')) depth = Math.max(0, depth - 1)
    else depth++
    last = m.index + m[0].length
  }
  const tail = text.slice(last)
  if (depth > 0) reasoning += tail // 思考未闭合（仍在流式），尾部也属于思考
  else content += tail
  return { content, reasoning }
}
/** 消息可展示的思考文本：优先已归一化的 reasoning；旧格式（content 仍带 think 标签）现场拆分。
 * 兼容 GPUStack/vLLM 畸形输出（丢 <think> 开标签、只留 </think>）：把首个 </think> 前内容当思考 */
const renderedReasoning = (msg: any): string => {
  if (!msg || msg.role !== 'assistant') return ''
  if (msg.reasoning) return msg.reasoning
  const c = typeof msg.content === 'string' ? msg.content : ''
  return /<\/?think>/i.test(c) ? splitThinkText(c).reasoning : ''
}
/** 消息可展示的正文：剥离 think 标签（含畸形只收尾形态）后的内容（历史/流式均正确显示） */
const renderedContent = (msg: any): string => {
  if (!msg) return ''
  const c = typeof msg.content === 'string' ? msg.content : ''
  if (msg.reasoning || !/<\/?think>/i.test(c)) return c
  return splitThinkText(c).content
}
/** 思考块折叠状态：用户手动点过以手动为准；否则“思考中（未出正文）展开可见，出结果后自动折叠” */
const isMsgThinkCollapsed = (msg: any): boolean => {
  if (!msg) return true
  if (msg.thinkCollapsed !== undefined) return !!msg.thinkCollapsed
  // 未手动操作过：有正文（已出结果）→ 折叠；仍在思考（无正文）→ 展开以便实时查看思考过程
  const hasResult = renderedContent(msg).trim() !== ''
  return hasResult
}
const toggleMsgThinkCollapsed = (msg: any) => {
  if (!msg) return
  // 基于当前实际折叠态取反并显式固化（此后以手动选择为准，不再随流式自动切换）
  msg.thinkCollapsed = !isMsgThinkCollapsed(msg)
}
const resumeActiveChat = async () => {
  // 仅 Electron 模式有主进程会话可续接；浏览器/LAN 模式无主进程，跳过
  if (typeof window === 'undefined' || !aikmIpcAvailable()) return

  // 定位生成中的聊天：当前聊天未在生成时，扫描其它聊天（上次切走时正在生成的）
  let chat = currentChat.value
  let requestId = chat?.activeRequestId
  if (!requestId || !chat?.isGenerating) {
    const idx = chats.value.findIndex(c => c.isGenerating && c.activeRequestId)
    if (idx !== -1) {
      currentChatIndex.value = idx
      chat = chats.value[idx]
      requestId = chat?.activeRequestId
    }
  }
  if (!chat?.isGenerating || !requestId) return

  const lastMessage = chat.messages[chat.messages.length - 1]
  if (!lastMessage || lastMessage.role !== 'assistant') return

  const snap: any = await AIUtils.getSession(requestId).catch(() => null)
  if (!snap) {
    // 主进程会话已不存在（如过期清理）
    chat.isGenerating = false
    chat.activeRequestId = undefined
    if (!lastMessage.content) {
      lastMessage.content = store.locales=='zh' ? '（会话已失效，请重新提问）' : '(session expired, please retry)'
    }
    saveChats()
    return
  }

  const controller = new AbortController()
  globalExecutionState.value.abortController = controller

  const callbacks: any = {
    onStream: (chunk: string) => {
      const last = chat.messages[chat.messages.length - 1]
      if (last?.role === 'assistant') {
        markFirstTokenAt(last)
        last.content = (last.content || '') + chunk
      }
      scheduleAutoScroll()
      void nextTick(() => refreshRenderedMermaid())
    },
    onSearchStatus: (info: any) => {
      const lastMsg = chat.messages[chat.messages.length - 1]
      if (lastMsg && lastMsg.role === 'assistant') {
        lastMsg.webSearch = lastMsg.webSearch || { status: 'idle', results: [] }
        if (info.status === 'searching') {
          lastMsg.webSearch.status = 'searching'
          if (info.query) lastMsg.webSearch.query = info.query
        } else if (info.status === 'completed') {
          lastMsg.webSearch.status = 'completed'
          if (info.query) lastMsg.webSearch.query = info.query
          if (info.results && info.results.length > 0) {
            const existing = lastMsg.webSearch.results || []
            const seen = new Set(existing.map((r: any) => r?.url))
            const merged = [...existing]
            info.results.forEach((r: any) => {
              if (r?.url) {
                if (!seen.has(r.url)) {
                  seen.add(r.url)
                  merged.push(r)
                }
              } else if (!existing.includes(r)) {
                merged.push(r)
              }
            })
            lastMsg.webSearch.results = merged
            enrichWebSearchTitles(merged)
          }
        }
      }
      if (autoScrollEnabled.value) {
        void nextTick(() => scrollToBottom())
      }
    },
    onReasoning: (text: string) => {
      const lastMsg = chat.messages[chat.messages.length - 1]
      if (lastMsg?.role === 'assistant') {
        markFirstTokenAt(lastMsg)
        ;(lastMsg as any).reasoning = text
      }
    },
    onToolCalls: (calls: any[]) => {
      const lastMsg = chat.messages[chat.messages.length - 1]
      if (lastMsg?.role === 'assistant') {
        ;(lastMsg as any).toolCalls = calls
      }
    },
    onComplete: (content: string, metadata?: any) => {
      // 若期间用户已手动停止 / 已开始新一轮生成，丢弃旧会话收尾，避免覆盖新消息
      if (chat.activeRequestId !== requestId) return
      completeAssistantReply(chat, content, metadata)
    },
    onError: (error: Error) => {
      console.error('续接失败:', error)
      const lastMsg = chat.messages[chat.messages.length - 1]
      if (lastMsg?.role === 'assistant' && !lastMsg.content) {
        lastMsg.content = '抱歉，续接失败：' + error.message
      }
      chat.isGenerating = false
      chat.activeRequestId = undefined
      retrievalStats.value = null
      globalExecutionState.value.currentStep = ''
      globalExecutionState.value.stepIcon = ''
      globalExecutionState.value.stepIndicatorClass = ''
      globalExecutionState.value.abortController = null
      saveChats()
    },
    signal: controller.signal
  }

  if (snap.status === 'completed' || snap.status === 'aborted') {
    // 已完成：直接回放最终结果
    if (snap.toolCalls?.length) callbacks.onToolCalls?.(snap.toolCalls)
    if (snap.searchResults?.length) callbacks.onSearchStatus?.({ status: 'completed', results: snap.searchResults })
    if (snap.reasoning) callbacks.onReasoning?.(snap.reasoning)
    completeAssistantReply(chat, snap.content || '', snap.metadata)
  } else if (snap.status === 'error') {
    callbacks.onError(new Error(snap.error || 'AI 请求失败'))
  } else {
    // running：先用主进程缓冲的部分内容覆盖本地，再挂接实时监听继续接收
    if (snap.content) lastMessage.content = snap.content
    if (snap.searchResults?.length) callbacks.onSearchStatus?.({ status: 'completed', results: snap.searchResults })
    chat.isGenerating = true
    setStep(store.locales=='zh' ? '正在续接生成中...' : 'Resuming generation...', 'fa fa-refresh fa-spin', 'step-generating')
    AIUtils.attachLiveSession(requestId, callbacks)
  }
}

// 重进模块：恢复后台执行现场（步骤指示、滚动），但不自动跳转到执行中的聊天
// （currentChatIndex 已共享并持久化，回到卸载前所在的聊天栏）
const restoreExecutionView = () => {
  if (globalExecutionState.value.isExecuting && !globalExecutionState.value.currentStep) {
    setStep(
      store.locales=='zh' ? '执行中...' : 'Executing...',
      globalExecutionState.value.executionType === 'workflow' ? 'fa fa-cog fa-spin' : 'fa fa-cubes fa-spin',
      'step-executing'
    )
  }
  scrollToBottom()
}

// 后台执行产生输出（消息内容增长）时：
// - 若输出来自「当前正在查看」的对话 → 滚动到底部（保持查看进度）
// - 若来自其它对话 → 不强制跳转：用户主动切换后应停留在当前对话输入/推理，
//   不会被正在推理的其它对话拉回（侧边栏「后台执行」标识可提示用户自行点回）
const backgroundOutputLens: Record<string, number> = {}
watch(
  () => chats.value.map(c => {
    const executing = c.isGenerating ||
      (Array.isArray(c.messages) && c.messages.some((m: any) => m.isExecuting))
    const contentLen = (Array.isArray(c.messages) ? c.messages : [])
      .reduce((s: number, m: any) => s + (m.content ? m.content.length : 0), 0)
    return { id: c.id, executing, contentLen }
  }),
  (arr) => {
    for (const item of arr) {
      const prevLen = backgroundOutputLens[item.id] ?? item.contentLen
      if (item.executing && item.contentLen > prevLen) {
        // 仅当前查看的对话自身有输出时滚动；其它对话只记录长度，不切换 currentChatIndex
        if (item.id === currentChat.value?.id) {
          scrollToBottom()
        }
      }
      backgroundOutputLens[item.id] = item.contentLen
    }
  }
)

const sendChatMessageCore = async (message: string) => {
  const currentChatData = currentChat.value
  
  const { content: msgContent, images, fileAttachments } = buildUserMessageFromUploads(message)
  const userMessage: ChatMessage = {
    role: 'user',
    content: msgContent,
    timestamp: Date.now(),
    images,
    fileAttachments
  }
  
  currentChatData.messages.push(userMessage)
  currentChatData.isGenerating = true
  
  // 设置初始状态
  setStep(store.locales=='zh' ? '正在发送请求...' : 'Sending request...', 'fa fa-paper-plane', 'step-sending')
    // 新一轮请求开始：清掉上一次的系统错误提示
    systemErrorText.value = ''
  inputText.value = ''
  currentUploads.value = []
  
  autoScrollEnabled.value = true
  scrollToBottom()

  const originalType = store.AIconfig.llm.type
  const originalModel = getCurrentModelFromStore()
  // 快照自定义来源扁平配置（发送后恢复，避免聊天绑定的来源污染设置页当前激活来源）
  const originalCustom = originalType === 'custom'
    ? { ...store.AIconfig.llm.custom, available_models: [...(store.AIconfig.llm.custom.available_models || [])] }
    : null
  
  // 快照真实的聊天绑定来源：执行前写入 store 供请求层使用
  store.AIconfig.llm.type = normalizeLlmType(currentChatData.config.llmType)
  if (currentChatData.config.llmType === 'custom') {
    store.applyCustomSourceIndex(currentChatData.config.customSourceIndex)
  }
  updateStoreModelConfig(currentChatData.config)

  const kbPath = currentChatData.config.kbPath
  // 浏览器模式：知识库退化为上传文件（无 kbPath，使用 kbFiles）
  const kbFiles = currentChatData.config.kbFiles
  const browserKbActive = isBrowser && currentChatData.mode === 'retrieval' && !kbPath && kbFiles && kbFiles.length > 0
  let retrievedContext = message
  // 如果有文件附件，将文件内容注入到 LLM 上下文中（不显示在消息气泡中）
  if (userMessage.fileAttachments && userMessage.fileAttachments.length > 0) {
    const fileBlocks = userMessage.fileAttachments.map(f =>
      `[文件: ${f.name} (${f.charCount}字)]\n\`\`\`\n${f.content}\n\`\`\``
    )
    const fileContext = fileBlocks.join('\n\n')
    retrievedContext = message ? `${fileContext}\n\n${message}` : fileContext
  }
  let relevantBlocks: RelevantBlock[] = []
  // Agentic（智能路由）知识库检索的工具调用单元（检索阶段收集，助手消息创建后挂上）
  let kbAgentUnits: any[] | undefined
  // 使用局部变量存储 kbInfo，而不是全局变量
  let tempKbInfo: {
    kbPath: string
    relevantBlocks: RelevantBlock[]
    debugInfo?: any
  } | null = null

  // 知识库检索阶段（仅在检索模式且有知识库时）
  if (currentChatData.mode === 'retrieval' && kbPath) {
    try {
      setStep(store.locales=='zh' ? '正在检索知识库...' : `Retrieving knowledge base: ${kbPath}`, 'fa fa-search fa-spin', 'step-retrieving')
      
      const topK = currentChatData.config.kbTopK || 5
      const retrievalStrategy = resolveStrategyId(currentChatData.config.retrievalStrategy || 'similarity')

      // 知识库检索统一走全局 AI 来源（与聊天同一套 provider 配置），
      // 嵌入模型优先用 .kb 文件配置，缺失时回退到当前来源的默认嵌入模型/可用模型
      const _llmCfg = store.AIconfig?.llm
      // 单来源：DeepSeek 只传 'deepseek'，接口样式随 providerConfig.api_style 一起下发
      const _llmType = normalizeLlmType((_llmCfg?.type as string) || 'ollama')
      const _providerCfg = resolveLlmSource(_llmCfg, _llmType).config
      // 嵌入兜底（设置页「嵌入兜底」）：当前来源无嵌入能力时用该来源做向量化（默认 Ollama）
      const _embedFallback = buildEmbedFallbackFromStore(store)
      const retrievalResult = await retrieveKnowledge(
        message,
        kbPath,
        {
          topK: topK,
          summaryWeight: 0.7,
          strategy: retrievalStrategy,
          debug: true,
          // 对话模型（Agentic 智能路由需要：工具选择与检索词由对话模型决定；缺失时该策略自动回退相似度）
          chatModel: currentChatData.config.model || '',
          llmType: _llmType as any,
          providerConfig: _providerCfg || undefined,
          // 当前来源无嵌入模型时回退到「嵌入兜底」设置的来源（默认 Ollama；聊天仍用当前来源）
          embedFallbackType: _embedFallback?.llmType,
          embedFallbackProviderConfig: _embedFallback?.config,
          embedFallbackModel: _embedFallback?.embed,
          // 环境中缺少 .kb 配置的嵌入模型时：回退到可用模型（并告警维度不一致），避免直接报错
          missingModelStrategy: 'fallback'
        }
      )
      console.log(retrievalResult)
      retrievedContext = retrievalResult.context
      relevantBlocks = retrievalResult.relevantBlocks || []
      // Agentic（智能路由）策略：把检索过程的工具调用映射为工具单元（在助手消息上按 tool-box 样式展示，
      // 与智能体模式的工具卡片完全同一套渲染与样式）
      if (retrievalResult.agentSteps?.length) {
        const base = Date.now()
        kbAgentUnits = retrievalResult.agentSteps.map((st: any, i: number) => ({
          id: `kb-agent-${st.round}-${i}`,
          status: st.status === 'running' ? 'running' : st.status === 'done' ? 'success' : 'error',
          stepType: 'tool',
          description: st.kind === 'prefetch' ? 'kb_prefetch' : (st.tool || 'kb_agent'),
          args: st.args,
          result: st.result,
          startTime: base + i,
          endTime: base + i,
        }))
      }
      
      const lastUserMessageIndex = [...currentChatData.messages].reverse().findIndex(msg => msg.role === 'user')
      if (lastUserMessageIndex !== -1) {
        const actualIndex = currentChatData.messages.length - 1 - lastUserMessageIndex
        const userMsg = currentChatData.messages[actualIndex]
        userMsg.kbInfo = {
          kbPath: kbPath,
          relevantBlocks: relevantBlocks,
          debugInfo: retrievalResult.debugInfo
        }
        
        // 保存到临时变量，用于助理消息
        tempKbInfo = {
          kbPath: kbPath,
          relevantBlocks: relevantBlocks,
          debugInfo: retrievalResult.debugInfo
        }
      }
      
      if (retrievalResult.debugInfo) {
        const debug = retrievalResult.debugInfo
        retrievalStats.value = {
          totalBlocks: debug.totalBlocks,
          returnedBlocks: debug.selectedCount,
          maxSimilarity: `${(debug.similarityStats.max * 100).toFixed(1)}%`,
          averageSimilarity: `${(debug.similarityStats.avg * 100).toFixed(1)}%`
        }
      } else if (relevantBlocks && relevantBlocks.length > 0) {
        const maxSim = Math.max(...relevantBlocks.map(b => b.similarity))
        const avgSim = relevantBlocks.reduce((sum, b) => sum + b.similarity, 0) / relevantBlocks.length
        
        retrievalStats.value = {
          totalBlocks: relevantBlocks.length,
          returnedBlocks: relevantBlocks.length,
          maxSimilarity: `${(maxSim * 100).toFixed(1)}%`,
          averageSimilarity: `${(avgSim * 100).toFixed(1)}%`
        }
      }
      
      setStep(store.locales=='zh' ? '检索完成，正在思考...' : 'Retrieval complete, thinking...', 'fa fa-cog fa-spin', 'step-thinking')
      
    } catch (error) {
      setStep(store.locales=='zh' ? '检索失败，继续思考...' : 'Retrieval failed, continuing thinking...', 'fa fa-exclamation-triangle', 'step-error')
    }
  } else if (isBrowser && currentChatData.mode === 'retrieval' && !kbPath && currentChatData.config.sharedKb?.name) {
    // 浏览器模式：使用主机「局域网共享→知识库目录」中的现有 .kb（由主进程局域网服务完成检索）
    const sharedName = currentChatData.config.sharedKb.name
    setStep(store.locales=='zh' ? `正在检索共享知识库：${sharedName}...` : `Searching shared KB: ${sharedName}...`, 'fa fa-search fa-spin', 'step-retrieving')
    try {
      const topK = currentChatData.config.kbTopK || 5
      const res = await searchSharedKb(sharedName, message, topK)
      retrievedContext = (res && res.context) ? res.context : message
      relevantBlocks = (res?.blocks || []).map((b: any) => ({ label: b.label, content: b.content, similarity: b.similarity }))
      tempKbInfo = {
        kbPath: `shared://${sharedName}`,
        relevantBlocks: relevantBlocks,
        debugInfo: { totalBlocks: res.total, selectedCount: relevantBlocks.length }
      }
      // 挂到用户消息，便于展示召回片段
      const lastUserMessageIndex = [...currentChatData.messages].reverse().findIndex(msg => msg.role === 'user')
      if (lastUserMessageIndex !== -1) {
        const actualIndex = currentChatData.messages.length - 1 - lastUserMessageIndex
        const userMsg = currentChatData.messages[actualIndex]
        userMsg.kbInfo = { ...tempKbInfo }
      }
      const sims = relevantBlocks.map(b => b.similarity)
      retrievalStats.value = {
        totalBlocks: res.total || 0,
        returnedBlocks: relevantBlocks.length,
        maxSimilarity: sims.length ? `${(Math.max(...sims) * 100).toFixed(1)}%` : '0%',
        averageSimilarity: sims.length ? `${((sims.reduce((s, v) => s + v, 0) / sims.length) * 100).toFixed(1)}%` : '0%'
      }
      setStep(store.locales=='zh' ? '共享知识库检索完成，正在思考...' : 'Shared KB retrieved, thinking...', 'fa fa-cog fa-spin', 'step-thinking')
    } catch (e) {
      console.error('共享知识库检索失败:', e)
      setStep(store.locales=='zh' ? '共享知识库检索失败，继续思考...' : 'Shared KB search failed, continue...', 'fa fa-exclamation-triangle', 'step-error')
    }
  } else if (browserKbActive && kbFiles) {
    // 浏览器模式：知识库 = 上传的 .kb（web 模式仅允许 .kb）→ 本地词法检索；
    // 兼容旧存档中非 .kb 文本条目：仅作为兜底整段注入
    const kbEntries = kbFiles.filter(f => (f.name || '').toLowerCase().endsWith('.kb'))
    const legacyEntries = kbFiles.filter(f => !(f.name || '').toLowerCase().endsWith('.kb'))
    let didKbSearch = false
    if (kbEntries.length) {
      setStep(store.locales=='zh' ? '正在本地检索上传的 .kb 知识库...' : 'Searching uploaded .kb locally...', 'fa fa-search fa-spin', 'step-retrieving')
      const topK = currentChatData.config.kbTopK || 5
      try {
        const res = searchUploadedKbTexts(kbEntries.map(e => e.content || ''), message, topK)
        if (res && res.blocks && res.blocks.length) {
          didKbSearch = true
          retrievedContext = res.context
          relevantBlocks = res.blocks.map(b => ({ label: b.label, content: b.content, similarity: b.similarity }))
          tempKbInfo = {
            kbPath: `browser-kb://${kbEntries.map(e => e.name).join(',')}`,
            relevantBlocks,
            debugInfo: { totalBlocks: res.total, selectedCount: relevantBlocks.length, method: res.method }
          }
          const lastUserMessageIndex = [...currentChatData.messages].reverse().findIndex(msg => msg.role === 'user')
          if (lastUserMessageIndex !== -1) {
            const actualIndex = currentChatData.messages.length - 1 - lastUserMessageIndex
            const userMsg = currentChatData.messages[actualIndex]
            userMsg.kbInfo = { ...tempKbInfo }
          }
          const sims = relevantBlocks.map(b => b.similarity)
          retrievalStats.value = {
            totalBlocks: res.total,
            returnedBlocks: relevantBlocks.length,
            maxSimilarity: sims.length ? `${(Math.max(...sims) * 100).toFixed(1)}%` : '0%',
            averageSimilarity: sims.length ? `${((sims.reduce((s, v) => s + v, 0) / sims.length) * 100).toFixed(1)}%` : '0%'
          }
          setStep(store.locales=='zh' ? '本地 .kb 检索完成，正在思考...' : 'Local .kb searched, thinking...', 'fa fa-cog fa-spin', 'step-thinking')
        }
      } catch (e) {
        console.error('本地 .kb 检索失败:', e)
      }
    }
    // 旧存档非 .kb 文本：整段注入兜底（新上传已不再允许此类文件作为知识库）
    if (!didKbSearch && legacyEntries.length) {
      setStep(store.locales=='zh' ? '正在读取旧版知识库内容...' : 'Reading legacy KB content...', 'fa fa-book fa-spin', 'step-retrieving')
      const kbBlocks = legacyEntries.map(f =>
        `[知识库文件: ${f.name} (${f.charCount}字)]\n\`\`\`\n${f.content}\n\`\`\``
      )
      const kbContext = kbBlocks.join('\n\n')
      retrievedContext = message ? `${kbContext}\n\n${message}` : kbContext
      relevantBlocks = legacyEntries.map(f => ({ label: f.name, content: f.content, similarity: 1 }))
      const kbDebugInfo = {
        totalBlocks: legacyEntries.length,
        selectedCount: legacyEntries.length,
        similarityStats: { min: 1, max: 1, avg: 1 }
      }
      tempKbInfo = { kbPath: 'browser-kb', relevantBlocks, debugInfo: kbDebugInfo }
      const lastUserMessageIndex = [...currentChatData.messages].reverse().findIndex(msg => msg.role === 'user')
      if (lastUserMessageIndex !== -1) {
        const actualIndex = currentChatData.messages.length - 1 - lastUserMessageIndex
        const userMsg = currentChatData.messages[actualIndex]
        userMsg.kbInfo = { kbPath: 'browser-kb', relevantBlocks, debugInfo: kbDebugInfo }
      }
      retrievalStats.value = {
        totalBlocks: legacyEntries.length,
        returnedBlocks: legacyEntries.length,
        maxSimilarity: '100%',
        averageSimilarity: '100%'
      }
      setStep(store.locales=='zh' ? '知识库内容已加载，正在思考...' : 'KB loaded, thinking...', 'fa fa-cog fa-spin', 'step-thinking')
    } else if (!didKbSearch) {
      // .kb 检索无命中：不带额外知识上下文直接思考
      setStep(store.locales=='zh' ? '正在思考...' : 'Thinking...', 'fa fa-cog fa-spin', 'step-thinking')
    }
  } else {
    setStep(store.locales=='zh' ? '正在思考...' : 'Thinking...', 'fa fa-cog fa-spin', 'step-thinking')
  }
  
  // 生成主进程 AI 会话 id：切模块/中断后重进时用该 id 从主进程取回完整回答
  const requestId = genRequestId()
  const assistantMessage: ChatMessage = {
    role: 'assistant',
    content: '',
    timestamp: Date.now(),
    model: currentChatData.config.model,
    requestId,
    _startTime: Date.now()
  }
  currentChatData.activeRequestId = requestId

  // 如果有临时保存的 kbInfo，添加到助理消息
  if (tempKbInfo) {
    assistantMessage.kbInfo = { ...tempKbInfo }
  }
  // Agentic 知识库检索的工具调用轨迹：按智能体工具卡片（tool-box）样式排在消息内容之前
  if (kbAgentUnits?.length) {
    assistantMessage.executionUnits = kbAgentUnits
  }
  
  currentChatData.messages.push(assistantMessage)
  scrollToBottom()
  
  try {
    // 上下文压缩（P0）：发送前预算检查——占用过高先把旧轮次压成摘要，
    // 避免云端 400 中断、也避免本地后端静默截断 prompt 头部（"失忆"）
    if (await compactChatBeforeSend(currentChatData)) {
      ElMessage.info(store.locales == 'zh'
        ? '上下文占用较高，已自动压缩较早的对话（原消息仍保留在聊天里）'
        : 'Context was getting long — earlier turns were summarized (original messages are kept).')
    }
    // 请求消息构造（含压缩摘要水位）；溢出自愈重试时复用同一构造逻辑
    const rebuildChatMessages = () => {
      let list: any[] = userMessage.images && userMessage.images.length > 0
        ? buildMultimodalMessages(currentChatData, retrievedContext, userMessage.images)
        : buildMessagesWithFunction(currentChatData, retrievedContext)
      // Agent 预设模式：注入预设系统提示（角色设定已合并进预设 systemPrompt）
      if (currentChatData.mode === 'agent' && currentChatData.config.presetId) {
        const preset = store.agentPresets.find((c: any) => c.id === currentChatData.config.presetId)
        if (preset) {
          const sysContent = preset.systemPrompt?.trim()
            || (store.locales == 'zh' ? '你是一个乐于助人的AI助手。' : 'You are a helpful AI assistant.')
          list = [{ role: 'system', content: sysContent }, ...list]
        }
      }
      return list
    }
    let messages = rebuildChatMessages()
    // 流式渲染缓冲（节流：每 ~100ms 才写入一次消息，避免每 chunk 全量 markdown 重渲染卡顿）
    let streamBuffer = ''
    
    // 获取模型显示名称
    const modelDisplayName = getModelDisplayName(currentChatData.config)
    
    // 设置生成回复状态 - 显示模型名称
    if (currentChatData.mode === 'retrieval' && kbPath) {
      setStep(
        store.locales == 'zh' 
          ? `正在使用 ${modelDisplayName} 总结结论...` 
          : `Using ${modelDisplayName} to summarize...`,
        'fa fa-refresh fa-spin',
        'step-generating'
      )
    } else {
      setStep(
        store.locales == 'zh' 
          ? `正在使用 ${modelDisplayName} 生成回复...` 
          : `Using ${modelDisplayName} to generate response...`,
        'fa fa-refresh fa-spin',
        'step-generating'
      )
    }
    
    const controller = new AbortController()
    globalExecutionState.value.abortController = controller

    /** 失败收尾（原 onError 行为）：写错误消息 + 复位执行态 */
    const failChatSend = (error: Error) => {
      console.error('AI请求失败:', error)
      const lastMessage = currentChatData.messages[currentChatData.messages.length - 1]
      if (lastMessage.role === 'assistant') {
        lastMessage.content = '抱歉，请求失败：' + error.message
        // 清除开始时间标记
        delete lastMessage._startTime
      }
      // 除对话里的错误消息外，再在输入行给一个图标提示（悬停看全文）
      setSystemError('抱歉，请求失败：' + error.message)
      currentChatData.isGenerating = false
      currentChatData.activeRequestId = undefined
      retrievalStats.value = null
      // 修复3: 清除步骤指示器
      globalExecutionState.value.currentStep = ''
      globalExecutionState.value.stepIcon = ''
      globalExecutionState.value.stepIndicatorClass = ''
      globalExecutionState.value.abortController = null
      saveChats()
    }

    // 上下文超限不在 onError 里直接收尾：先记下，压缩旧轮次后自动重发一次
    let pendingOverflow = ''
    const sendCallbacks: any = {
        onStream: (chunk: string) => {
          markFirstTokenAt(currentChatData.messages[currentChatData.messages.length - 1])
          streamBuffer += chunk
          // 节流渲染：保持 markdown 渲染但限制频率（每 ~100ms 一次）
          scheduleStreamRender(() => {
            const last = currentChatData.messages[currentChatData.messages.length - 1]
            if (last?.role === 'assistant') {
              // 深度思考：流式中实时拆分，正文不含 <think>，思考内容单独进 reasoning（思考块展示）
              const split = splitThinkText(streamBuffer)
              last.content = split.content
              if (split.reasoning) last.reasoning = split.reasoning
            }
            scheduleAutoScroll()
            void nextTick(() => refreshRenderedMermaid())
          })
        },
        onReasoning: (text: string) => {
          // 深度思考过程：<think>…</think> 已在解析层剥离并经 onReasoning 推送（整段累积），
          // 实时写入消息 reasoning，供「💡思考过程」折叠块展示（思考中展开，出结果后自动折叠）
          const last = currentChatData.messages[currentChatData.messages.length - 1]
          if (last?.role === 'assistant') {
            markFirstTokenAt(last)
            last.reasoning = text
          }
          scheduleAutoScroll()
        },
        onSearchStatus: (info: any) => {
          const lastMessage = currentChatData.messages[currentChatData.messages.length - 1]
          if (lastMessage && lastMessage.role === 'assistant') {
            lastMessage.webSearch = lastMessage.webSearch || { status: 'idle', results: [] }
            if (info.status === 'searching') {
              lastMessage.webSearch.status = 'searching'
              if (info.query) lastMessage.webSearch.query = info.query
            } else if (info.status === 'completed') {
              lastMessage.webSearch.status = 'completed'
              if (info.query) lastMessage.webSearch.query = info.query
              if (info.results && info.results.length > 0) {
                // 累积去重合并（不覆盖），保证搜索过程中的链接持续显示不消失
                const existing = lastMessage.webSearch.results || []
                const seen = new Set(existing.map((r: any) => r?.url))
                const merged = [...existing]
                info.results.forEach((r: any) => {
                  if (r?.url) {
                    if (!seen.has(r.url)) {
                      seen.add(r.url)
                      merged.push(r)
                    }
                  } else if (!existing.includes(r)) {
                    merged.push(r)
                  }
                })
                lastMessage.webSearch.results = merged
                enrichWebSearchTitles(merged)
              }
            }
          }
          if (autoScrollEnabled.value) {
            void nextTick(() => scrollToBottom())
          }
        },
        onComplete: (content: string, metadata?: any) => {
          // 流结束：统一收尾（写最终内容 + token 统计 + 清理生成状态）。
          // 若期间用户已手动停止（activeRequestId 被清空）或已开始新一轮生成（换成新 id），
          // 丢弃本会话的收尾，避免用旧内容覆盖新消息 / 误触发标题生成。
          if (currentChatData.activeRequestId !== requestId) return
          completeAssistantReply(currentChatData, content, metadata)
        },
        onError: (error: Error) => {
          // 上下文超限（P0）：先不当失败收尾，交给外层压缩后自动重发一次
          if (isContextOverflowError(error.message)) {
            console.warn('[chat-compact] 上下文超限 → 压缩旧轮次后重发:', error.message)
            pendingOverflow = error.message
            return
          }
          failChatSend(error)
        },
        signal: controller.signal,
        requestId
    }

    // 发送（含上下文超限自愈）：首次失败若是「上下文超限」，压缩旧轮次后自动重发一次
    for (let effort = 0; ; effort++) {
      pendingOverflow = ''
      try {
        await store.sendToAI(messages, sendCallbacks)
      } catch (e) {
        if (!pendingOverflow) throw e
      }
      if (!pendingOverflow || effort >= 1) {
        if (pendingOverflow) failChatSend(new Error(pendingOverflow))
        break
      }
      const res = await compactChat(currentChatData, { summarize: runOneShotLlm })
      if (!res.ok) {
        failChatSend(new Error(pendingOverflow))
        break
      }
      messages = rebuildChatMessages()
      // 复位占位助手消息（首次失败时还没写入任何内容）
      const last = currentChatData.messages[currentChatData.messages.length - 1]
      if (last?.role === 'assistant') {
        last.content = ''
        last.streaming = true
        last._startTime = Date.now()
      }
      streamBuffer = ''
      currentChatData.isGenerating = true
      currentChatData.activeRequestId = requestId
      ElMessage.info(store.locales == 'zh'
        ? '上下文超限，已自动压缩较早的对话并重试'
        : 'Context limit exceeded — earlier turns were summarized and the request retried.')
    }
  } catch (error) {
    console.error('发送消息失败:', error)
    const lastMessage = currentChatData.messages[currentChatData.messages.length - 1]
    if (lastMessage.role === 'assistant') {
      lastMessage.content = '请求失败，请检查网络连接和模型配置'
    }
    // 输入行也提示（悬停看全文）
    setSystemError('请求失败，请检查网络连接和模型配置')
    
    currentChatData.isGenerating = false
    currentChatData.activeRequestId = undefined
    retrievalStats.value = null
    // 修复3: 清除步骤指示器
    globalExecutionState.value.currentStep = ''
    globalExecutionState.value.stepIcon = ''
    globalExecutionState.value.stepIndicatorClass = ''
    globalExecutionState.value.abortController = null
    saveChats()
  } finally {
    store.AIconfig.llm.type = originalType
    if (originalType === 'custom' && originalCustom) {
      // 恢复到「默认来源」而不是请求开始时的旧值：这一轮里设置页可能刚改过默认来源
      const c = store.AIconfig.llm.custom
      c.activeIndex = store.customDefaultIndex()
      store.applyCustomSourceIndex()
    } else if (originalType === currentChatData.config.llmType) {
      restoreStoreModelConfig(originalType, originalModel)
    }
    saveChats()
  }
}

/**
 * 发送入口包装：在整段发送流程（含检索阶段）标记「临时模型路由」。
 * 期间 saveConfig 不落盘 AIconfig —— 否则聊天绑定的来源/模型会被当成用户默认设置写死
 * （现象：改过的模型来源/配置重开又变回去）。内部 finally 仍负责把类型/模型还原。
 */
const sendChatMessage = async (message: string) => {
  store.beginTemporaryLlmRoute?.()
  try {
    await sendChatMessageCore(message)
  } finally {
    store.endTemporaryLlmRoute?.()
  }
}

const getTokenTooltip = (message: ChatMessage): string => {
  if (!message.tokenStats) return ''
  const stats = message.tokenStats
  const parts = []
  const speedLabel = stats.decodeSpeed ? '解码速度' : '速度'
  const shownSpeed = stats.decodeSpeed || stats.speed
  if (shownSpeed) parts.push(`${speedLabel}: ${shownSpeed.toFixed(1)} tok/s`)
  if (stats.prefillSpeed) {
    parts.push(`预填充速度: ${stats.prefillSpeed.toFixed(1)} tok/s`)
    parts.push('预填充进度: 100%')
  }
  return parts.join('\n')
}

/** ===== 上下文占用圆环（参考 DeepSeek Harness） ===== */
// token 估算、窗口上限解析（来源级手填 > 真实探测 > 模型/来源默认表 > 未知兜底）
// 与真实值缓存统一收敛在 @/lib/contextUsage
/**
 * 该聊天实际生效的「来源 + 模型」：智能体预设可在聊天未选模型时兜底提供。
 * 圆环分母与真实窗口探测都必须用它——否则聊天没选模型时会沿用上一个聊天探测到的
 * 分母（如上一轮 Ollama 的 131072 被用到 DeepSeek 聊天上）。
 */
const chatModelContext = computed(() => {
  // 跟随默认的预设：来源与模型一律取全局当前值（换全局模型后仍自动跟随，不会被聊天存档里的旧值钉住）
  const eff = effectiveChatModelValue.value
  return {
    provider: eff.provider,
    model: eff.model,
    customSourceIndex: eff.customSourceIndex,
  }
})
/** 真实窗口探测结果存在模块级 Map（跨聊天/跨模型缓存），Map 非响应式 → 用该 tick 通知分母重算 */
const contextWindowRealTick = ref(0)
/** 「已加载窗口」会随手动设置变化的本地后端（请求完成后值得重探） */
const LOAD_DEPENDENT_LLM_TYPES = new Set(['ollama', 'lmstudio'])
/** 请求完成后重探的最小间隔（毫秒）：已读到实际值时按此节流，避免每轮回复都发探测请求 */
const CTX_WINDOW_REFRESH_MS = 15_000
/** 尚未读到「已加载实际值」时的最小间隔：仍需尽快校正，但防突发重复请求 */
const CTX_WINDOW_REFRESH_MIN_MS = 2_000
/**
 * 异步读取模型真实上下文窗口（Ollama 实际 num_ctx / LM Studio / Google），按「来源+模型」缓存。
 * @param force 本轮请求刚结束：本地后端此刻模型才真正加载，而用户在 Ollama 侧手动调小的
 *   上下文长度只体现在 /api/ps 的已加载实例上 → 允许在节流窗口外重新探测一次。
 */
const loadContextWindowReal = async (force = false) => {
  const { provider, model, customSourceIndex } = chatModelContext.value
  const llm = store.AIconfig.llm
  if (!provider || !model) {
    // 无法判定模型（聊天与预设都没选）→ 清掉展示值，避免残留其它来源的分母
    llm.contextWindowReal = 0
    return
  }
  const key = realContextWindowCacheKey(provider, model, customSourceIndex)
  if (hasProbedRealContextWindow(key)) {
    llm.contextWindowReal = getCachedRealContextWindow(key) || 0
    // 重探条件：调用方要求（请求已完成）+ 窗口随加载而变的本地后端 + 已过节流窗口。
    // 云端来源（DeepSeek/OpenAI/…）的窗口不会因加载变化，命中否定缓存后不再发请求。
    const loadedKnown = getCachedLoadedContextWindow(key) !== undefined
    const refreshAfter = loadedKnown ? CTX_WINDOW_REFRESH_MS : CTX_WINDOW_REFRESH_MIN_MS
    const canRefresh = force
      && LOAD_DEPENDENT_LLM_TYPES.has(provider)
      && (Date.now() - contextWindowCacheAt(key)) > refreshAfter
    if (!canRefresh) return
  }
  // 探测用配置：DeepSeek 是单来源 + 接口样式，两种样式的 Key / 地址要互相补齐
  // （/models 需要鉴权；取错块就会漏掉 Key，只能回落标称窗口）
  const cfg = provider === 'deepseek' ? deepSeekConfig(llm) : ((llm as any)[provider] || {})
  // 用带来源的探测：loaded = 已加载实例真正生效的值（含 Ollama 手动设置的上下文长度），
  // 它才能压过「上次记住的值」；模型未加载时拿到的只能是模型上限（model-max）。
  const probe = await AIUtils.fetchModelContextWindowDetail(provider, cfg, model)
  setCachedRealContextWindow(key, probe?.limit || 0, probe?.from === 'loaded')
  contextWindowRealTick.value++ // Map 非响应式 → 手动通知分母重算
  // 记住实际读到的值（跨会话）：Ollama 手动设置的上下文长度只在模型已加载时读得到，
  // 卸载后就没了 → 持久化下来，下次启动尚未加载时不会错回退到模型上限。
  if (probe?.from === 'loaded' && rememberProbedContextWindow(llm, key, probe.limit)) store.saveConfig()
  // 竞态保护：探测期间可能已切来源/换模型，只有目标未变才回写展示值
  const now = chatModelContext.value
  if (now.provider === provider && now.model === model) llm.contextWindowReal = probe?.limit || 0
}
// 来源 / 模型变化时刷新（智能体预设的模型变化同样体现在 chatModelContext 上）
watch(
  () => [chatModelContext.value.provider, chatModelContext.value.model],
  () => { void loadContextWindowReal() },
  { immediate: true }
)
// 任何一轮生成结束（普通/知识库/智能体/工作流）后重探：本地后端此刻模型才真正加载，
// 而 Ollama 侧手动调小的上下文长度只体现在 /api/ps 的已加载实例上 → 让圆环分母跟上。
watch(
  () => currentChat.value?.isGenerating,
  (now, prev) => { if (prev === true && now === false) void loadContextWindowReal(true) }
)
/** 窗口上限（圆环分母）：手填覆盖 > 后端真实值 > 模型名默认 > 来源默认 > 未知兜底 */
const contextLimitInfo = computed(() => {
  void contextWindowRealTick.value // 依赖：探测（含请求完成后的重探）结束时刷新分母
  const { provider, model, customSourceIndex } = chatModelContext.value
  const key = realContextWindowCacheKey(provider, model, customSourceIndex)
  return resolveContextLimit({
    manual: manualContextWindow(store.AIconfig.llm, provider, customSourceIndex),
    // 已加载实例真正生效的值（最可信；Ollama 手动设置的上下文长度只有它能反映）
    realLoaded: getCachedLoadedContextWindow(key),
    // 模型未加载时 /api/ps 读不到 → 用「上次读到的实际值」，它比模型上限更接近实际
    probed: probedContextWindow(store.AIconfig.llm, key),
    real: getCachedRealContextWindow(key),
    provider,
    model,
  })
})
const contextLimit = computed(() => contextLimitInfo.value.limit)
/** 最后一条助手消息：圆环只认它（更早消息的 tokenStats 属于上一轮的旧上下文，不能当现值用） */
const lastAssistantMessage = computed(() => {
  const msgs = currentChat.value?.messages || []
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'assistant') return msgs[i]
  return undefined
})
/** 压缩后、真实 usage 还没回来的这段时间：用主进程算好的「压缩后」用量顶上（否则圆环停在旧值） */
const contextUsedFromCompaction = computed(() => {
  const cp: any = (currentChat.value as any)?.compaction
  // promptAt 只有智能体会话的压缩会写：普通聊天的压缩水位不接管圆环（那边仍用真实 usage）
  return Number(cp?.tokensAfter) > 0 && cp?.usageSeen !== true && cp?.promptAt !== undefined
})
/** 已用 token 是否来自后端回传的真实 usage（否则为估算值，tooltip 会标注「估算」） */
const contextUsedExact = computed(() =>
  !contextUsedFromCompaction.value && (lastAssistantMessage.value?.tokenStats?.promptTokens || 0) > 0
)
/** 已用 token：压缩后的估算 > 最后一条助手的真实 promptTokens > 按实际请求口径估算（见 lib/contextUsage） */
const contextUsedTokens = computed(() => {
  // 压缩刚结束：用「压缩后基线 + 之后新增内容」估算（estimateChatContextTokens 里已内置该基线）
  if (contextUsedFromCompaction.value) return estimateChatContextTokens(currentChat.value)
  return contextUsedExact.value
    ? (lastAssistantMessage.value!.tokenStats!.promptTokens)
    : estimateChatContextTokens(currentChat.value)
})
/** 无 assistant 消息时不显示圆环；集群模式不显示（每个成员各有独立上下文，该数值无意义） */
const contextUsageVisible = computed(() =>
  currentChat.value?.mode !== 'swarm' &&
  (currentChat.value?.messages || []).some((m) => m.role === 'assistant')
)
// ==================== 右上角运行信息（轮/步 · token · 缓存命中） ====================

/** token 数字缩写：1234 → 1.2k，1234567 → 1.2M（标题栏空间有限，不显示长数字） */
const formatTokenCompact = (n: number): string => {
  const v = Math.max(0, Number(n) || 0)
  if (v >= 1_000_000) return String(Number((v / 1_000_000).toFixed(v >= 10_000_000 ? 0 : 1))) + 'M'
  if (v >= 1000) return String(Number((v / 1000).toFixed(v >= 10_000 ? 0 : 1))) + 'k'
  return String(Math.round(v))
}

/**
 * 本会话累计「轮 / 步」：按 agentTurn 去重后取每轮最后一步编号求和。
 * - 轮 = 一次用户任务（会话内累计，取最大 turn 编号，跨轮 resume 时 turn 会持续递增）；
 * - 步 = 一次模型请求 + 它调用的工具；
 * 同一轮可能因为切模块重进产生多条 assistant 消息，按 turn 取 max(step) 避免重复计数。
 */
const agentSessionProgress = computed<{ turns: number; steps: number } | null>(() => {
  // 显式依赖 step 边界信号：v.step 已写入 message.agentStep，但确保流式/批量通知下
  // 右上角进度也会在每一步推进时重新求值，而不是等下一次消息级更新。
  void agentStepSignal.value
  const byTurn = new Map<number, number>()
  for (const m of (currentChat.value?.messages || []) as any[]) {
    if (m?.role !== 'assistant') continue
    const turn = Number(m.agentTurn) || 0
    if (turn <= 0) continue
    byTurn.set(turn, Math.max(byTurn.get(turn) || 0, Number(m.agentStep) || 0))
  }
  if (!byTurn.size) return null
  let steps = 0
  for (const s of byTurn.values()) steps += s
  return { turns: Math.max(...byTurn.keys()), steps }
})

/** 「共 N 轮 · M 步」 */
const agentProgressLabel = computed(() => {
  const p = agentSessionProgress.value
  if (!p) return ''
  return store.locales == 'zh'
    ? '共 ' + p.turns + ' 轮 · ' + p.steps + ' 步'
    : p.turns + ' turns · ' + p.steps + ' steps'
})
const agentProgressTitle = computed(() => {
  const p = agentSessionProgress.value
  if (!p) return ''
  return store.locales == 'zh'
    ? '本会话累计：' + p.turns + ' 轮、' + p.steps + ' 步（轮 = 一次任务；步 = 一次模型请求 + 它调用的工具）'
    : 'This chat in total: ' + p.turns + ' turns, ' + p.steps + ' steps (turn = one task; step = one model request plus its tool calls)'
})

/**
 * 本对话累计消耗 + 缓存命中：
 * - 累计 = 所有助手消息「单个 turn / 单次回复」的 totalTokens 之和；
 * - 缓存比例 = 所有回报过缓存的回复：命中 token 之和 / 输入 token 之和。
 */
const chatUsageStats = computed(() => {
  let total = 0
  let cached = 0
  let cachePrompt = 0
  for (const m of (currentChat.value?.messages || []) as any[]) {
    if (m?.role !== 'assistant' || !m.tokenStats) continue
    total += Number(m.tokenStats.totalTokens) || 0
    if (m.tokenStats.cacheReported) {
      cached += Number(m.tokenStats.cachedTokens) || 0
      cachePrompt += Number(m.tokenStats.promptTokensTotal ?? m.tokenStats.promptTokens) || 0
    }
  }
  const ratio = cachePrompt > 0 ? Math.max(0, Math.min(1, cached / cachePrompt)) : null
  return { total, cached, cachePrompt, ratio }
})

/** 对话消耗的 token（累计） */
const chatUsageLabel = computed(() => {
  const t = chatUsageStats.value.total
  if (!t) return ''
  return formatTokenCompact(t) + ' tok'
})
const chatUsageTitle = computed(() => {
  const s = chatUsageStats.value
  const lines = store.locales == 'zh'
    ? [
        '本对话累计消耗：' + s.total.toLocaleString() + ' tokens（输入 + 输出，含智能体每一轮工具调用）',
        s.ratio !== null ? '缓存命中：' + s.cached.toLocaleString() + ' / ' + s.cachePrompt.toLocaleString() + ' 输入 tokens' : '',
      ]
    : [
        'Tokens used in this chat: ' + s.total.toLocaleString() + ' (input + output, including every agent turn and tool call)',
        s.ratio !== null ? 'Cache hit: ' + s.cached.toLocaleString() + ' / ' + s.cachePrompt.toLocaleString() + ' input tokens' : '',
      ]
  return lines.filter(Boolean).join('\n')
})

/**
 * 推理速度（tok/s）：取最近一条带 speed 的助手消息。
 * speed 的口径 = 最近一步模型请求的**解码阶段**速度：
 * completionTokens / (genMs - ttftMs)，不含 prefill、工具执行与排队；
 * 与 DSH 的「xx tok/s」一致。用整条消息耗时或含 TTFT 的请求耗时都会把速度算低。
 */
const chatSpeedSample = computed<{ speed: number; completionTokens: number; duration: number; prefillSpeed: number } | null>(() => {
  const msgs = (currentChat.value?.messages || []) as any[]
  // 从最后一条助手消息往前找；若它正在生成但还没跑完第一步（没有 speed），
  // 不拿上一条的速度冒充本轮读数，宁可不显示。
  let lastAssistant: any = null
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i]?.role === 'assistant') { lastAssistant = msgs[i]; break }
  }
  const runningButNoSample = lastAssistant && !(Number(lastAssistant?.tokenStats?.speed) > 0)
    && (lastAssistant.streaming === true || lastAssistant.isExecuting === true)
  if (runningButNoSample) return null
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i]
    if (m?.role !== 'assistant' || !m.tokenStats) continue
    const speed = Number(m.tokenStats.speed) || 0
    if (speed > 0) {
      return {
        speed,
        completionTokens: Number(m.tokenStats.completionTokens) || 0,
        duration: Number(m.tokenStats.duration) || 0,
        prefillSpeed: Number(m.tokenStats.prefillSpeed) || 0,
      }
    }
  }
  return null
})
/** 速度文案：≥100 取整（避免抖动），否则保留一位小数 */
const chatSpeedLabel = computed(() => {
  const s = chatSpeedSample.value
  if (!s) return ''
  return (s.speed >= 100 ? String(Math.round(s.speed)) : s.speed.toFixed(1)) + ' tok/s'
})
const prefillLiveTitle = computed(() => {
  const live = prefillLive.value
  if (!live) return ''
  const pct = live.total > 0 ? Math.min(100, Math.round((live.read / live.total) * 100)) : null
  const lines = store.locales == 'zh'
    ? [
        pct != null ? `预填充进度：${pct}%` : '',
        live.speed > 0 ? `预填充速度：${live.speed.toFixed(1)} tok/s` : '',
      ]
    : [
        pct != null ? `Prefill progress: ${pct}%` : '',
        live.speed > 0 ? `Prefill speed: ${live.speed.toFixed(1)} tok/s` : '',
      ]
  return lines.filter(Boolean).join('\n')
})

const chatSpeedTitle = computed(() => {
  const s = chatSpeedSample.value
  if (!s) return prefillLiveTitle.value
  const live = prefillLive.value
  const prefillSpeed = (live?.speed || 0) > 0 ? live!.speed : s.prefillSpeed
  const prefillProgress = live && live.total > 0
    ? Math.min(100, Math.round((live.read / live.total) * 100))
    : null
  const lines = store.locales == 'zh'
    ? [
        `解码速度：${s.speed.toFixed(1)} tok/s`,
        prefillSpeed > 0 ? `预填充速度：${prefillSpeed.toFixed(1)} tok/s` : '',
        prefillProgress != null ? `预填充进度：${prefillProgress}%` : '',
      ]
    : [
        `Decode speed: ${s.speed.toFixed(1)} tok/s`,
        prefillSpeed > 0 ? `Prefill speed: ${prefillSpeed.toFixed(1)} tok/s` : '',
        prefillProgress != null ? `Prefill progress: ${prefillProgress}%` : '',
      ]
  return lines.filter(Boolean).join('\n')
})

/** 缓存命中比例：来源没回报缓存字段时不显示 */const cacheHitLabel = computed(() => {
  const ratio = chatUsageStats.value.ratio
  if (ratio === null) return ''
  const pct = Math.round(ratio * 100)
  return store.locales == 'zh' ? '缓存 ' + pct + '%' : 'Cache ' + pct + '%'
})
const cacheHitTitle = computed(() => {
  const s = chatUsageStats.value
  if (s.ratio === null) return ''
  const pct = Math.round(s.ratio * 100)
  return store.locales == 'zh'
    ? '输入缓存命中比例：' + pct + '%（命中 ' + s.cached.toLocaleString() + ' / 输入 ' + s.cachePrompt.toLocaleString() + ' tokens；仅统计来源回报了缓存字段的轮次）'
    : 'Prompt cache hit ratio: ' + pct + '% (' + s.cached.toLocaleString() + ' cached / ' + s.cachePrompt.toLocaleString() + ' input tokens; only turns where the provider reported cache usage)'
})

const contextRingCirc = 2 * Math.PI * 15.5
const contextUsagePct = computed(() => {
  if (!contextUsageVisible.value) return 0
  return Math.min(100, Math.round((contextUsedTokens.value / Math.max(1, contextLimit.value)) * 100))
})
const contextRingLen = computed(() => (contextUsagePct.value / 100) * contextRingCirc)
/** 占用率颜色：<70% 主题色，70~90% 橙，≥90% 红 */
const contextRingColor = computed(() => {
  const pct = contextUsagePct.value
  if (pct >= 90) return '#f56c6c'
  if (pct >= 70) return '#e6a23c'
  return 'var(--fontActiveColor)'
})
/** 分母来源说明（tooltip） */
const contextLimitSourceLabel = computed(() => {
  const zh = store.locales === 'zh'
  switch (contextLimitInfo.value.source) {
    case 'manual': return zh ? '手动设置' : 'manual'
    case 'real': return zh ? '模型实际 context' : 'model context'
    case 'probed': return zh ? '上次读到的实际值' : 'last seen actual'
    case 'model-default': return zh ? '模型上限（未读到实际值）' : 'model max (not probed)'
    case 'model-name': return zh ? '模型标称窗口' : 'model rated window'
    case 'provider-default': return zh ? '来源默认窗口' : 'provider default'
    default: return zh ? '来源未知，按 128K 估算' : 'source unknown, assumed 128K'
  }
})
const contextUsageTooltip = computed(() => {
  if (!contextUsageVisible.value) return ''
  const used = contextUsedTokens.value.toLocaleString()
  const limit = contextLimit.value.toLocaleString()
  const approx = contextUsedExact.value ? '' : (store.locales === 'zh' ? '（估算）' : ' (estimated)')
  return store.locales === 'zh'
    ? `上下文占用：${contextUsagePct.value}%\n已用约 ${used}${approx} / 上限 ${limit} tokens（${contextLimitSourceLabel.value}）`
    : `Context usage: ${contextUsagePct.value}%\n~${used}${approx} / ${limit} tokens (${contextLimitSourceLabel.value})`
})

/** 窄头部折叠成单个图标时，把所有运行信息合并到 title 里。 */
const chatStatsSummaryTitle = computed(() => {
  const overview: string[] = []
  if (agentProgressLabel.value) overview.push(agentProgressLabel.value)
  if (chatUsageLabel.value) overview.push(chatUsageLabel.value)
  if (chatSpeedLabel.value || prefillLive.value) overview.push(chatSpeedLabel.value || (store.locales === 'zh' ? '预填充中' : 'Prefilling'))
  if (cacheHitLabel.value) overview.push(cacheHitLabel.value)
  if (contextUsageVisible.value) overview.push((store.locales === 'zh' ? '上下文 ' : 'Context ') + contextUsagePct.value + '%')
  const details = [
    agentProgressTitle.value,
    chatUsageTitle.value,
    chatSpeedTitle.value,
    cacheHitTitle.value,
    contextUsageTooltip.value,
  ].filter(Boolean)
  return overview.length ? [overview.join(' · '), ...details].join('\n') : ''
})

const buildMultimodalMessages = (chat: Chat, context: string, images: Array<string | Uint8Array | ArrayBuffer>) => {
  // 历史由 chatCompact 统一构造：自动应用压缩水位（不改变可见消息）
  const historyMessages = chatHistoryForRequest(chat, true)

  const currentMessage = {
    role: 'user' as const,
    content: context,
    images: images
  }

  return [ ...historyMessages, currentMessage]
}

const buildMessagesWithFunction = (chat: Chat, context: string) => {
  const historyMessages = chatHistoryForRequest(chat, false)

  const lastMessage = {
    role: 'user' as const,
    content: context
  }

  return [ ...historyMessages, lastMessage]
}

/**
 * 发送前预算检查：占用达 80% 时先把旧轮次压成摘要。
 * 返回是否真的压缩了（调用方据此给用户一次可见提示）。
 */
const compactChatBeforeSend = async (chatData: any): Promise<boolean> => {
  if (!shouldCompactChat(chatData, contextLimit.value)) return false
  const used = estimateChatContextTokens(chatData)
  console.info(`[chat-compact] 占用约 ${(used / Math.max(1, contextLimit.value) * 100).toFixed(0)}%（${used}/${contextLimit.value} tokens）→ 压缩旧轮次`)
  const res = await compactChat(chatData, {
    summarize: async (prompt: string) => runOneShotLlm(prompt),
  })
  if (!res.ok) {
    console.warn('[chat-compact] 压缩未生效:', res.error)
    return false
  }
  console.info(`[chat-compact] 已压缩 ${res.dropped} 条消息${res.fallback ? '（无 LLM 兜底摘要）' : ''}`)
  return true
}

/** 一次性 LLM 调用（无工具）：供压缩摘要等旁路请求复用当前聊天模型配置 */
const runOneShotLlm = async (prompt: string): Promise<string> => {
  let out = ''
  await store.sendToAI([{ role: 'user', content: prompt }], {
    onStream: (chunk: string) => { out += chunk },
  })
  return out
}

// ==================== 输入框拖动缩放 ====================

/** 开始拖动调整输入框高度 */
const onResizeStart = (e: MouseEvent) => {
  e.preventDefault()
  const textarea = (e.currentTarget as HTMLElement).parentElement?.querySelector('.message-input') as HTMLTextAreaElement
  if (!textarea) return
  const startY = e.clientY
  const startHeight = textarea.offsetHeight

  const onMouseMove = (ev: MouseEvent) => {
    const delta = startY - ev.clientY // 上拖为正（变大），下拖为负（变小）
    const newHeight = Math.max(COMPOSER_MIN_HEIGHT, startHeight + delta)
    composerManualHeight.value = newHeight
    textarea.style.height = newHeight + 'px'
    textarea.style.minHeight = newHeight + 'px'
    // 移除 rows 属性，改用固定像素高度
    textarea.removeAttribute('rows')
  }

  const onMouseUp = () => {
    document.removeEventListener('mousemove', onMouseMove)
    document.removeEventListener('mouseup', onMouseUp)
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    void nextTick(autoResizeComposer)
  }

  document.addEventListener('mousemove', onMouseMove)
  document.addEventListener('mouseup', onMouseUp)
  document.body.style.cursor = 'row-resize'
  document.body.style.userSelect = 'none'
}

/**
 * 立即复位某聊天的「执行中」UI 状态：清转圈、解锁输入，但**保留**已生成的内容与
 * 工具时间线记录（智能体/普通对话未完成的部分原样留在聊天里，供后续继续读取上下文）。
 * 仅当「全局执行（工作流/技能）」确属该聊天时才一并复位全局字段，避免误停其它聊天的后台执行。
 */
const resetChatExecutionUi = (chatData: any) => {
  if (!chatData) return
  const g = globalExecutionState.value
  const wasGenerating = chatData.isGenerating === true
  if (g.chatId === chatData.id) {
    if (g.workflowRunner) g.workflowRunner.stop()
    g.isExecuting = false
    g.executionType = null
    g.chatId = null
    g.skillLoading = false
    g.workflowRunner = null
    g.abortController = null
    g.currentStep = ''
    g.stepIcon = ''
    g.stepIndicatorClass = ''
  }
  // 该聊天的「生成中/执行中」一律复位（普通流式不占用 global.chatId，仅置 isGenerating）
  chatData.isGenerating = false
  chatData.activeRequestId = undefined
  for (const m of chatData.messages || []) {
    if (m?.role === 'assistant' && m.isExecuting) {
      m.isExecuting = false
      m.streaming = false
    }
  }
  // 普通/知识库流式被中止且尚未产生任何内容时，给最后一条空助手消息补「已停止」提示，
  // 避免出现无法解释的空白气泡（已有部分内容则原样保留）。
  if (wasGenerating) {
    const last = chatData.messages?.[chatData.messages.length - 1]
    if (last && last.role === 'assistant' && !last.content) {
      const hadAnything = Boolean(
        (last.images && last.images.length) ||
        (last.executionUnits && last.executionUnits.length) ||
        (last.webSearch && last.webSearch.results && last.webSearch.results.length) ||
        (last.kbInfo && last.kbInfo.relevantBlocks && last.kbInfo.relevantBlocks.length)
      )
      if (!hadAnything) {
        last.content = store.locales == 'zh' ? '（已停止）' : '(Stopped)'
      }
    }
  }
  // 清掉当前聊天对应的主进程流式会话中止句柄（abort 已由调用方触发）
  if (g.abortController && currentChat.value?.id === chatData.id) {
    g.abortController = null
  }
  saveChats()
  void nextTick(() => refreshRenderedMermaid())
}

/**
 * 停止生成（四种模式统一入口）：
 *  - 普通 / 知识库（主进程流式会话）：abort → 主进程保留已生成内容并回传完成，立即复位解锁；
 *  - 工作流：stopExecution（终止节点执行并复位全局执行状态）；
 *  - 智能体（agent2 / agent 预设 / 技能）：取消会话但**保留记录**（供后续智能体读取上下文），立即复位解锁。
 */
const stopCurrentGeneration = () => {
  const chat = currentChat.value
  if (!chat) return

  // 停止 = 本聊天的工作全部放弃（与 DSH 的 cancel 清空 inbox 同语义）：
  // 待执行队列一并清空，避免「按了停止，队列又自动跑起来」。
  // 注：运行中的排队 / 插队（Enter / Ctrl+Enter）都**不打断执行**，只有这里的「停止」才中断本轮。
  clearPendingQueue(chat.id)

  cancelCurrentRun()
}

/**
 * 只中断当前轮，不动待执行队列。
 * 语义对齐 DSH 的 `cancel(cause, { keepInbox: true })`——留给需要「保留队列的中断」的调用方。
 */
const cancelCurrentRun = () => {
  const chat = currentChat.value
  const g = globalExecutionState.value
  if (!chat) return

  // 0) 集群：停止本轮所有成员会话（级联取消）
  if (chat.mode === 'swarm' && swarmRunning.value) {
    void stopSwarm()
    return
  }

  // 1) 工作流（当前聊天正在执行全局工作流）→ 统一停止并复位
  if (g.isExecuting && g.executionType === 'workflow' && g.chatId === chat.id) {
    stopExecution()
    return
  }

  // 2) 智能体：取消当前聊天所有执行中的 agent 会话并立即复位（保留已生成记录）。
  //    stopAgentsInChat 返回 true 表示确有会话被停止；再触发一次强制对账兜底，
  //    防止主进程 cancel 后 idle 事件缺失导致的残留转圈。
  if (stopAgentsInChat?.(chat)) {
    // 先让主进程把 tool/result(aborted)、step/end 发完，订阅仍保持；
    // 只有异常情况下才在 5 秒后强制对账（stopAgentsInChat 内部也留了兜底）。
    setTimeout(() => reconcileAgentRuns(false, chat.id), 300)
    return
  }

  // 3) 普通 / 知识库：中止主进程流式会话（abort 后主进程保留已生成内容并 emit done(aborted)，
  //    onComplete → completeAssistantReply 幂等收尾），本地立即复位解锁
  if (chat.isGenerating || g.abortController) {
    const ctl = g.abortController
    if (ctl) ctl.abort()
    resetChatExecutionUi(chat)
    return
  }

  // 4) 兜底：存在其它聊天/全局后台执行（如后台工作流）→ 停止全局执行
  if (g.isExecuting) {
    stopExecution()
    return
  }

  // 5) 最后兜底：复位当前聊天（防御，无副作用）
  resetChatExecutionUi(chat)
}

// ==================== 会话标题（参照 DSH：首条用户消息 + 即时回退 + 异步润色） ====================
// DSH 的 session-title 服务：标题只取「第一条符合条件的用户消息」，先落确定性回退，
// 再由异步提供方润色；较新的修订取代旧请求，用户重命名会钉住标题。
// 这里保留 AI-KM 的聊天模型解析逻辑，只替换输入与调度口径。
const TITLE_MAX_BYTES = 80
const TITLE_FALLBACK_BYTES = 40
const TITLE_MAX_INPUT_BYTES = 4096
/** 正在请求标题的聊天：同一聊天同一时刻只允许一个在途请求（发送时 + 结束时都会触发） */
const chatTitleInFlight = new Set<string>()
/** 本次运行中每个聊天的标题失败次数：最多重试一次，之后保留回退标题，不反复打扰模型 */
const chatTitleFailures = new Map<string, number>()
/** 每个聊天的标题修订号：只有最后发起的请求能提交结果 */
const chatTitleRevision = new Map<string, number>()

/** 按 UTF-8 字节截断，且不切断 Unicode 码点 */
function truncateUtf8Bytes(text: string, maxBytes: number): string {
  let out = ''
  let bytes = 0
  for (const ch of Array.from(String(text || ''))) {
    const n = new TextEncoder().encode(ch).length
    if (bytes + n > maxBytes) break
    out += ch
    bytes += n
  }
  return out
}

/** 去掉工具徽章、代码块、Markdown/HTML 标记，只留可读文本 */
function stripTitleNoise(raw: string): string {
  let s = String(raw || '')
  s = s.replace(/<span class="tool-badge">[\s\S]*?<\/span>/g, ' ')
  s = s.replace(/```[\s\S]*?```/g, ' ')
  s = s.replace(/`([^`]*)`/g, '$1')
  s = s.replace(/<[^>]+>/g, ' ')
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  s = s.replace(/[#>*_~]+/g, ' ')
  return s.replace(/\s+/g, ' ').trim()
}

/** 确定性回退标题：中文取前 10 个汉字，其它语言取前 5 个词，最多 40 字节 */
function fallbackChatTitle(raw: string): string {
  const clean = stripTitleNoise(raw)
  if (!clean) return ''
  const cjkCount = (clean.match(/[\u3400-\u9fff]/g) || []).length
  let candidate = ''
  if (cjkCount >= 2) {
    candidate = Array.from(clean.replace(/[，。！？；：、,.!?;:]/g, ' '))
      .slice(0, 10)
      .join('')
  } else {
    candidate = clean.split(/\s+/).slice(0, 5).join(' ')
  }
  candidate = candidate
    .replace(/^[\s，。！？；：、,.!?;:]+|[\s，。！？；：、,.!?;:]+$/g, '')
    .trim()
  return truncateUtf8Bytes(candidate, TITLE_FALLBACK_BYTES)
}

/** 清洗模型输出为单行标题（去思考段、前缀、引号、Markdown；硬上限 80 字节） */
function normalizeChatTitle(raw: string, maxBytes = TITLE_MAX_BYTES): string {
  const text = splitThinkText(String(raw || '')).content
  const line = text.split(/\r?\n/).map((s) => s.trim()).find((s) => s.length > 0) || ''
  let s = line.replace(/^(标题|title)\s*[:：]\s*/i, '')
  s = s.replace(/^[*"'“”‘’]+|[*"'“”‘’]+$/g, '')
  s = s.replace(/^#{1,6}\s*/, '')
  s = stripTitleNoise(s)
  s = s.replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
  s = s.replace(/[。；;]+$/g, '').trim()
  return truncateUtf8Bytes(s, maxBytes)
}

/** 第一条有文本的用户消息（DSH 的“首条符合条件的人类消息”） */
function firstUserMessageText(chat: any): string {
  for (const m of chat?.messages || []) {
    if (m?.role !== 'user') continue
    const text = typeof m.content === 'string' ? m.content : ''
    if (text.trim()) return text
  }
  return ''
}

/** 送给标题模型的输入：首条用户消息，按 DSH 的 4096 字节预算截断 */
function firstUserPromptText(chat: any, fallbackText = ''): string {
  const raw = firstUserMessageText(chat) || fallbackText
  return truncateUtf8Bytes(stripTitleNoise(raw), TITLE_MAX_INPUT_BYTES)
}

/** 用户手动改标题 → 钉住，自动流程不再覆盖 */
function markChatTitlePinned(chat: any, persist = true) {
  if (!chat) return
  chat.titlePinned = true
  chat.titleAuto = false
  if (persist) saveChats()
}

/**
 * 标题输入框：用 `:value` + 显式写回，而不是 `v-model`。
 *
 * 原因：`v-model` 在输入框仍处于聚焦 / IME 组合态时可能不把外部更新（首条消息的
 * 回退标题、LLM 自动润色）写回 DOM，表现为「左侧列表的 chat-title 已变，顶部
 * chat-title-input 还是旧值」。这里每次渲染都以 `currentChat.title` 为准；
 * 输入框再加 `:key="currentChat.id"`，切聊天时直接重建，避免复用上一个聊天的 DOM 值。
 */
function onChatTitleInput(e: Event) {
  const chat = currentChat.value
  if (!chat) return
  chat.title = (e.target as HTMLInputElement).value
  markChatTitlePinned(chat, false)
}
function onChatTitleChange() {
  markChatTitlePinned(currentChat.value, true)
}

/** 首条用户消息发出时立即落确定性回退标题（不等待模型） */
function ensureChatFallbackTitle(chat: any, currentText = '') {
  if (!chat || chat.titlePinned || chat.titleRefined) return
  // 旧存档/用户标题：非自动标题不覆盖
  if (chat.title && String(chat.title).trim() && chat.titleAuto !== true) return
  // 已有回退标题：保持，等待 LLM 润色
  if (chat.title && String(chat.title).trim()) return
  const source = firstUserMessageText(chat) || currentText
  const fallback = fallbackChatTitle(source)
  if (!fallback) return
  chat.title = fallback
  chat.titleAuto = true
  chat.titlePinned = false
  chat.titleRefined = false
  saveChats()
}

/**
 * 标题请求用的来源 / 模型（与「发送」同一套口径，别照抄聊天 config）：
 * - 预设「跟随默认」且用户没在右上角手动选过 → 全局当前来源与模型；
 * - 绑定来源的预设 → 聊天右上角优先，没选模型时用预设自己的模型兜底；
 * - 无预设（普通模式 / 普通对话）→ 聊天配置优先，空则回退全局。
 *
 * 旧实现直接拿 `chat.config` 拼配置：智能体模式下 config 里常常没有具体来源/模型
 * （跟随默认 / 由预设提供），于是标题请求发往空白模型而失败，标题一直停在回退值。
 */
function resolveChatTitleTarget(chat: any): { provider: string; model: string; customSourceIndex?: number } {
  const cfg: any = chat?.config || {}
  const llm = store.AIconfig.llm
  const preset: any = (store.agentPresets || []).find((p: any) => p && p.id === cfg.presetId) || null
  if (chatFollowsGlobalLlm(preset, cfg)) {
    const provider = normalizeLlmType(String(llm.type || ''))
    const customSourceIndex = llm.custom?.activeIndex ?? 0
    return { provider, model: String(getDefaultModel(provider, customSourceIndex) || ''), customSourceIndex }
  }
  return {
    provider: normalizeLlmType(String(cfg.llmType || preset?.llmType || llm.type || '')),
    model: String(cfg.model || preset?.model || ''),
    customSourceIndex: typeof cfg.customSourceIndex === 'number' ? cfg.customSourceIndex : undefined,
  }
}

/**
 * 尝试一次异步润色（回退标题已经在发送时落好）。
 *
 * 触发点有两处：首条消息**发出时立刻**并发跑一次（智能体 / 工作流要跑很久，等结束才改名
 * 用户会以为没生效），本轮到结束时再兜一次（覆盖发送时那次失败 / 首条消息晚于发送入库的情况）。
 * 在途去重 + 失败上限保证最多两次请求，成功后由 `titleRefined` 挡住后续所有调用。
 *
 * @param firstText 首条用户消息还没入库时（如智能体刚发出、消息随后才 append）用它兜底
 */
async function maybeRefineChatTitle(chatData?: any, firstText = '') {
  const chat = chatData ?? currentChat.value
  if (!chat) return
  if (chat.titlePinned || chat.titleRefined) return
  if (chat.title && String(chat.title).trim() && chat.titleAuto !== true) return
  if (!firstUserMessageText(chat) && !firstText) return
  if (chatTitleInFlight.has(chat.id)) return
  if ((chatTitleFailures.get(chat.id) || 0) >= 2) return
  chatTitleInFlight.add(chat.id)
  try {
    const ok = await generateChatTitle('', chat, firstText)
    if (!ok) chatTitleFailures.set(chat.id, (chatTitleFailures.get(chat.id) || 0) + 1)
  } finally {
    chatTitleInFlight.delete(chat.id)
  }
}

// 生成聊天标题的 LLM 润色入口。chatData 为实际所属聊天（后台推理完成时不能依赖
// currentChat.value —— 用户可能已切到其它聊天，导致标题被写到当前激活的聊天）。
// 参照 DSH：输入是首条用户消息，不是助手回复的前 100 字；标题不进入模型上下文。
/** @returns 是否成功写入润色后的标题（false = 保留回退标题，调用方据此记账重试） */
async function generateChatTitle(_firstResponse: string, chatData?: any, firstText = ''): Promise<boolean> {
  try {
    const targetChat: Chat = chatData ?? currentChat.value
    if (!targetChat || targetChat.titlePinned || targetChat.titleRefined) return false
    if (targetChat.title && String(targetChat.title).trim() && targetChat.titleAuto !== true) return false

    const userPrompt = firstUserPromptText(targetChat, firstText)
    if (!userPrompt) return false

    // LLM 失败也至少有确定性标题
    if (!targetChat.title || !String(targetChat.title).trim()) {
      const fallback = fallbackChatTitle(userPrompt)
      if (fallback) {
        targetChat.title = fallback
        targetChat.titleAuto = true
        saveChats()
      }
    }

    const revision = (chatTitleRevision.get(targetChat.id) || 0) + 1
    chatTitleRevision.set(targetChat.id, revision)

    // 标题语言跟随「消息本身」的语言（DSH 口径），而不是界面语言。
    const payload = JSON.stringify([userPrompt])
    const titlePrompt = /[\u3400-\u9fff]/.test(userPrompt)
      ? `请根据用户的第一条消息，为这段对话生成一个简短的中文标题（不超过 10 个汉字）。只输出一行纯文本标题，不要引号、前缀、解释或 Markdown。\n${payload}`
      : `Create a concise title for this conversation from the user's first message. Return only one line of plain text, with no quotes, prefix, explanation or Markdown. Aim for about 5 words.\n${payload}`

    // 标题生成必须用「目标聊天」实际生效的来源/模型（预设跟随默认时聊天配置里没有具体值），
    // 但**不能**去改写全局 store.AIconfig.llm：标题请求现在与智能体 / 工作流并发跑，
    // 改全局会把同时发出的其它请求串味（旧实现靠「快照 → 改全局 → 发送 → 还原」，
    // 并发时会互相踩，且 chat.config 为空时根本发不出去）。这里直接组装本次请求的配置。
    const target = resolveChatTitleTarget(targetChat)
    const { config: providerConfig } = resolveLlmSource(store.AIconfig.llm, target.provider, target.customSourceIndex)
    if (target.model) {
      providerConfig.model = target.model
      // azure 的「模型」就是部署名（端点按 deployment 拼）
      if (target.provider === 'azure') providerConfig.deployment = target.model
    }
    const base = store.AIconfig.llm
    const llmConfig: any = {
      ...base,
      type: target.provider,
      // 标题只要一行：关掉深度思考，避免模型输出「思考 + 标题」污染结果
      think: 'none',
      temperature: typeof targetChat.config?.temperature === 'number' ? targetChat.config.temperature : base.temperature,
      max_tokens: typeof targetChat.config?.maxTokens === 'number' ? targetChat.config.maxTokens : base.max_tokens,
    }

    const title = await AIUtils.sendChat(
      target.provider,
      providerConfig,
      llmConfig,
      [{ role: 'user', content: titlePrompt }],
      {},
    )

    // 后发请求优先：用户改名 / 更新的修订会让旧结果作废
    if (chatTitleRevision.get(targetChat.id) !== revision || targetChat.titlePinned) return false
    const cleanTitle = normalizeChatTitle(String(title || ''))
    if (!cleanTitle) return false
    targetChat.title = cleanTitle
    targetChat.titleAuto = true
    targetChat.titleRefined = true
    saveChats()
    return true
  } catch (error) {
    console.error('生成标题失败:', error)
    return false
  }
}

const deleteMessage = async (index: number) => {
  const before = currentChat.value
  const message = before.messages[index]
  if (!message) return
  // 尾部窗口只有最近消息：删除前必须换成完整历史，否则删了也不会写回日志。
  if (before.__windowed) await hydrateChatFull(before)
  const chat = currentChat.value
  const restoredIndex = chat.messages.findIndex((m: any) =>
    m === message ||
    (m?.role === message.role && Number(m?.timestamp) === Number(message.timestamp) && String(m?.requestId || '') === String(message.requestId || ''))
  )
  if (restoredIndex < 0) return
  delete showKbDetails.value[message.timestamp]
  chat.messages.splice(restoredIndex, 1)
  saveChats()
}

const copyMessage = async (content: string) => {
  try {
    await navigator.clipboard.writeText(content)
  } catch (err) {
    console.error('复制失败:', err)
    const textarea = document.createElement('textarea')
    textarea.value = content
    document.body.appendChild(textarea)
    textarea.select()
    document.execCommand('copy')
    document.body.removeChild(textarea)
  }
}

/** 去除消息内容中的工具调用徽章 HTML，保留工具执行结果 */
const stripToolBadges = (content: string): string => {
  if (!content) return content
  // 移除 <span class="tool-badge">...</span> 工具徽章
  return content.replace(/<span class="tool-badge">.*?<\/span>/g, '')
}

const exportChat = (messageIndex?: number | null) => {
  const chat = currentChat.value
  const now = new Date()
  
  let fileName = ''
  if (chat.title && chat.title.trim() !== '') {
    fileName = chat.title.replace(/[\\/:*?"<>|]/g, '_').trim()
  } else {
    fileName = `聊天${currentChatIndex.value + 1}`
  }
  
  const timestamp = now.toISOString().split('T')[0] + '_' + 
                   now.getHours().toString().padStart(2, '0') + 
                   now.getMinutes().toString().padStart(2, '0')
  // 单条消息导出时追加消息序号
  const suffix = messageIndex !== null && messageIndex !== undefined && chat.messages[messageIndex] ? `_msg${messageIndex + 1}` : ''
  fileName = `${fileName}${suffix}_${timestamp}.md`
  
  let markdownContent = ''
  
  // 封面信息（YAML frontmatter 会被 PPT 自动去除，这里直接用普通文字）
  markdownContent += `# ${chat.title || '对话记录'}\n\n`
  markdownContent += `> **导出时间**: ${now.toLocaleString('zh-CN')}\n`
  markdownContent += `> **模型类型**: ${getLlmTypeDisplayName(chat.config.llmType, chat.config.customSourceIndex)}\n`
  markdownContent += `> **模型名称**: ${chat.config.model || '未设置'}\n`
  if (chat.mode === 'retrieval' && chat.config.kbPath) {
    const kbName = chat.config.kbPath.split(/[\\/]/).pop() || chat.config.kbPath
    markdownContent += `> **知识库模式**: ${kbName}\n`
  }
  if (chat.mode === 'workflow' && chat.config.workflowPath) {
    const workflowName = chat.config.workflowPath.split(/[\\/]/).pop() || chat.config.workflowPath
    markdownContent += `> **工作流模式**: ${workflowName}\n`
  }
  if (chat.mode === 'skill') {
    markdownContent += `> **技能模式**: 已并入「智能体」\n`
  }
  const msgCount = messageIndex !== null && messageIndex !== undefined && chat.messages[messageIndex] ? 1 : chat.messages.length
  markdownContent += `> **消息数量**: ${msgCount}\n\n`
  markdownContent += `---\n\n`

  // 确定要导出的消息列表
  const exportMessages = messageIndex !== null && messageIndex !== undefined && chat.messages[messageIndex]
    ? [chat.messages[messageIndex]]
    : chat.messages

  // 将消息按 (用户+助理) 配对，每组作为一张 PPT 幻灯片
  let i = 0
  while (i < exportMessages.length) {
    const msg = exportMessages[i]
    const nextMsg = i + 1 < exportMessages.length ? exportMessages[i + 1] : null

    // 如果当前是用户消息且下一条是助理消息 → 配对作为一张幻灯片
    if (msg.role === 'user' && nextMsg && nextMsg.role === 'assistant') {
      const time = new Date(msg.timestamp).toLocaleString('zh-CN', {
        hour: '2-digit', minute: '2-digit', second: '2-digit'
      })
      // 幻灯片标题取用户消息的前 40 字
      const titleText = msg.content.trim().substring(0, 40).replace(/\n/g, ' ') || '问题'
      markdownContent += `## 👤 ${titleText}\n\n`
      markdownContent += `> 📅 ${time}\n\n`

      // 用户消息内容
      const cleanedUserContent = stripToolBadges(msg.content)
      if (cleanedUserContent.trim()) {
        markdownContent += `${cleanedUserContent}\n\n`
      }

      // 助理回复
      const asst = nextMsg
      const asstTime = new Date(asst.timestamp).toLocaleString('zh-CN', {
        hour: '2-digit', minute: '2-digit', second: '2-digit'
      })
      let header = `### 🤖 助理`
      if (asst.executionType) {
        const typeIcon = asst.executionType === 'workflow' ? '⚙️' : '🧩'
        const typeName = asst.executionType === 'workflow' ? '工作流' : '技能'
        header += ` ${typeIcon} ${typeName}生成`
        if (asst.executionName) header += ` (${asst.executionName})`
      } else if (asst.kbInfo?.relevantBlocks?.length) {
        header += ` 📚 知识库生成`
      }
      header += ` · ${asstTime}`
      markdownContent += `${header}\n\n`
      const cleanedAsstContent = stripToolBadges(asst.content || '')
      markdownContent += `${cleanedAsstContent || '*(空消息)*'}\n\n`

      // 助理消息的执行统计
      appendExecutionStats(asst)
      appendKbInfo(asst)

      i += 2 // 跳过已处理的两条消息
    } else {
      // 单条消息（无配对），作为独立幻灯片
      const time = new Date(msg.timestamp).toLocaleString('zh-CN', {
        hour: '2-digit', minute: '2-digit', second: '2-digit'
      })
      const roleIcon = msg.role === 'user' ? '👤' : msg.role === 'assistant' ? '🤖' : '⚙️'
      const roleLabel = msg.role === 'user' ? '用户' : msg.role === 'assistant' ? '助理' : '系统'
      const titleText = msg.content.trim().substring(0, 40).replace(/\n/g, ' ') || roleLabel
      markdownContent += `## ${roleIcon} ${titleText}\n\n`
      markdownContent += `> 📅 ${time}\n\n`
      if (msg.images && msg.images.length > 0) {
        markdownContent += `**📷 包含 ${msg.images.length} 张图片**\n\n`
      }
      const cleanedMsgContent = stripToolBadges(msg.content || '')
      markdownContent += `${cleanedMsgContent || '*(空消息)*'}\n\n`
      appendExecutionStats(msg)
      appendKbInfo(msg)
      i++
    }

    // 幻灯片之间用 --- 分隔（PPT 切分依据）
    if (i < exportMessages.length) {
      markdownContent += `---\n\n`
    }
  }

  // 追加执行统计（直接修改 markdownContent）
  function appendExecutionStats(msg: ChatMessage) {
    if (!msg.executionStats) return
    const typeName = msg.executionType === 'workflow' ? '工作流' : '技能'
    markdownContent += `**${typeName}执行统计:**\n\n`
    markdownContent += `- **总${msg.executionType === 'workflow' ? '节点' : '步骤'}数**: ${msg.executionStats.total}\n`
    markdownContent += `- **成功**: ${msg.executionStats.success}\n`
    markdownContent += `- **失败**: ${msg.executionStats.failed}\n`
    markdownContent += `- **执行耗时**: ${msg.executionStats.time}ms\n\n`
    if (msg.executionStats.errors && msg.executionStats.errors.length > 0) {
      markdownContent += `**执行错误:**\n\n`
      msg.executionStats.errors.forEach((error: any, errorIndex: number) => {
        markdownContent += `${errorIndex + 1}. **${error.name}**: ${error.error}\n`
      })
      markdownContent += `\n`
    }
  }

  // 追加知识库信息（直接修改 markdownContent）
  function appendKbInfo(msg: ChatMessage) {
    if (!msg.kbInfo?.relevantBlocks?.length) return
    markdownContent += `**召回文件标签 (${msg.kbInfo.relevantBlocks.length}个):**\n\n`
    const mergedTags = mergeDuplicateLabels(msg.kbInfo.relevantBlocks)
    mergedTags.forEach(tag => {
      markdownContent += `- **${tag.label}** (相似度: ${(tag.similarity * 100).toFixed(1)}%)\n`
      if (tag.contents && tag.contents.length > 0) {
        tag.contents.forEach((content: string, contentIndex: number) => {
          if (content && content.trim()) {
            markdownContent += `  ${contentIndex + 1}. ${content}\n`
          }
        })
      }
    })
    markdownContent += `\n`
  }
  
  const dataBlob = new Blob([markdownContent], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(dataBlob)
  
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

const exportChatToKb = async (messageIndex?: number | null) => {
  const chat = currentChat.value
  const rootDir = store.root
  if (!rootDir) return
  // 浏览器环境不支持写入本地文件
  if (!hasCapability('fs.pathWrite')) {
    ElMessage.warning(store.locales=='zh' ? '导出功能仅桌面版支持' : 'Export is only supported in desktop app')
    return
  }

  // 使用 store.root 作为导出目录
  const separator = rootDir.includes('\\') ? '\\' : '/'
  const dir = rootDir.replace(/[\\/]$/, '') // 去掉末尾分隔符
  
  const now = new Date()
  
  let fileName = ''
  if (chat.title && chat.title.trim() !== '') {
    fileName = chat.title.replace(/[\\/:*?"<>|]/g, '_').trim()
  } else {
    fileName = `聊天${currentChatIndex.value + 1}`
  }
  
  const timestamp = now.toISOString().split('T')[0] + '_' + 
                   now.getHours().toString().padStart(2, '0') + 
                   now.getMinutes().toString().padStart(2, '0')
  // 单条消息导出时追加消息序号
  const suffix = messageIndex !== null && messageIndex !== undefined && chat.messages[messageIndex] ? `_msg${messageIndex + 1}` : ''
  const fullFileName = `${fileName}${suffix}_${timestamp}.md`
  const filePath = `${dir}${separator}${fullFileName}`
  
  // 确定要导出的消息列表
  const exportMessages = messageIndex !== null && messageIndex !== undefined && chat.messages[messageIndex]
    ? [chat.messages[messageIndex]]
    : chat.messages
  
  let markdownContent = ''
  
  markdownContent += `---\n`
  markdownContent += `导出时间: ${now.toLocaleString('zh-CN')}\n`
  markdownContent += `模型类型: ${getLlmTypeDisplayName(chat.config.llmType, chat.config.customSourceIndex)}\n`
  markdownContent += `模型名称: ${chat.config.model || '未设置'}\n`
  if (chat.mode === 'retrieval' && chat.config.kbPath) {
    const kbName = chat.config.kbPath.split(/[\\/]/).pop() || chat.config.kbPath
    markdownContent += `知识库模式: ${kbName}\n`
    if (chat.config.kbTopK) {
      markdownContent += `知识库片段数: ${chat.config.kbTopK}\n`
    }
  }
  if (chat.mode === 'workflow' && chat.config.workflowPath) {
    const workflowName = chat.config.workflowPath.split(/[\\/]/).pop() || chat.config.workflowPath
    markdownContent += `工作流模式: ${workflowName}\n`
  }
  if (chat.mode === 'skill') {
    markdownContent += `技能模式: 已并入「智能体」\n`
  }
  markdownContent += `温度参数: ${chat.config.temperature}\n`
  markdownContent += `最大令牌: ${chat.config.maxTokens}\n`
  markdownContent += `消息数量: ${exportMessages.length}\n`
  markdownContent += `---\n\n`
  
  exportMessages.forEach((message, index) => {
    const time = new Date(message.timestamp).toLocaleString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
    
    const roleIcon = message.role === 'user' ? '👤' : 
                    message.role === 'assistant' ? '🤖' : '⚙️'
    
    const roleLabel = message.role === 'user' ? '用户' : 
                     message.role === 'assistant' ? '助理' : '系统'
    
    markdownContent += `### ${roleIcon} ${roleLabel}`
    
    if (message.executionType) {
      const typeIcon = message.executionType === 'workflow' ? '⚙️' : '🧩'
      const typeName = message.executionType === 'workflow' ? '工作流' : '技能'
      markdownContent += ` ${typeIcon} ${typeName}生成`
      if (message.executionName) {
        markdownContent += ` (${message.executionName})`
      }
    } else if (message.kbInfo?.relevantBlocks?.length) {
      markdownContent += ` 📚 知识库生成`
    }
    
    markdownContent += ` · ${time}\n\n`
    
    if (message.images && message.images.length > 0) {
      markdownContent += `**📷 包含 ${message.images.length} 张图片**\n\n`
    }
    
    const cleanedContent = stripToolBadges(message.content || '')
    if (cleanedContent.trim() !== '') {
      markdownContent += `${cleanedContent}\n\n`
    } else {
      markdownContent += `*(空消息)*\n\n`
    }
    
    if (message.executionStats) {
      const typeName = message.executionType === 'workflow' ? '工作流' : '技能'
      markdownContent += `**${typeName}执行统计:**\n\n`
      markdownContent += `- **总${message.executionType === 'workflow' ? '节点' : '步骤'}数**: ${message.executionStats.total}\n`
      markdownContent += `- **成功**: ${message.executionStats.success}\n`
      markdownContent += `- **失败**: ${message.executionStats.failed}\n`
      markdownContent += `- **执行耗时**: ${message.executionStats.time}ms\n\n`
      
      if (message.executionStats.errors && message.executionStats.errors.length > 0) {
        markdownContent += `**执行错误:**\n\n`
        message.executionStats.errors.forEach((error, errorIndex) => {
          markdownContent += `${errorIndex + 1}. **${error.name}**: ${error.error}\n`
        })
        markdownContent += `\n`
      }
    }
    
    if (message.kbInfo?.relevantBlocks?.length) {
      markdownContent += `**召回文件标签 (${message.kbInfo.relevantBlocks.length}个):**\n\n`
      
      const mergedTags = mergeDuplicateLabels(message.kbInfo.relevantBlocks)
      mergedTags.forEach(tag => {
        markdownContent += `- **${tag.label}** (相似度: ${(tag.similarity * 100).toFixed(1)}%)\n`
        if (tag.contents && tag.contents.length > 0) {
          tag.contents.forEach((content, contentIndex) => {
            if (content && content.trim()) {
              markdownContent += `  ${contentIndex + 1}. ${content}\n`
            }
          })
        }
      })
      markdownContent += `\n`
    }
    
    if (index < exportMessages.length - 1) {
      markdownContent += `---\n\n`
    }
  })
  
  try {
    await getPlatform().fs.writeText(filePath, markdownContent)
    const msg = store.locales=='zh' 
      ? `已导出到知识库: ${fullFileName}` 
      : `Exported to knowledge base: ${fullFileName}`
    ElMessage.success(msg)
    console.log(`聊天已导出到: ${filePath}`)
  } catch (error: any) {
    console.error('导出到知识库失败:', error)
    ElMessage.error(store.locales=='zh' ? '导出失败: ' + error.message : 'Export failed: ' + error.message)
  }
}

const toggleSidebar = () => {
  // 细长布局：列表与对话各占满整屏，bars 只承担「回到聊天列表」这一个方向
  // （对话中列表是收起的，所以此时点它必定是展开；列表铺满时对话区被隐藏，也没有 bars 可点）
  showSidebar.value = isNarrowLayout.value ? true : !showSidebar.value
}

// ==================== 手机模式（细长窗口 / 窄窗口） ====================

// 手机模式（细长窗口「高宽比 > 16:9，典型如安卓竖屏」，或窗口宽度不超过 MOBILE_MAX_WIDTH）：
// 聊天列表与对话区不再并排，而是各自占满整屏互相切换。高宽比判定与窗口监听统一在 useTallLayout 里
// （与知识管理共用同一份），宽度判定在本组件里（侧栏固定 220px，不再按宽度压窄）；
// 进入时先给聊天列表（此时它就是「主页」），离开则按桌面习惯收起，切换点即 showSidebar
// （true = 整屏聊天列表，false = 整屏对话）
watch(isNarrowLayout, (tall) => { showSidebar.value = tall }, { immediate: true })

/** 从整屏聊天列表点开某条对话：细长布局下收起列表，让对话占满整屏 */
const openChatFromList = (chatId: string) => {
  if (isNarrowLayout.value) showSidebar.value = false
  void switchChat(chatId)
}

// ==================== 分支对话 ====================

/** 从某条消息提取简短标签（取前 20 字） */
const getMessagePreview = (content: string, maxLen = 20): string => {
  if (!content) return '空消息'
  const cleaned = content.replace(/\n/g, ' ').trim()
  return cleaned.length > maxLen ? cleaned.substring(0, maxLen) + '...' : cleaned
}

/** 创建分支聊天 */
const createBranch = (parentIndex: number, msgIndex: number) => {
  const parentChat = chats.value[parentIndex]
  if (!parentChat) return

  // 复制父聊天的上下文（分支点之前的消息 + 配置）
  const branchMessages = parentChat.messages.slice(0, msgIndex + 1)
  const branchMsg = parentChat.messages[msgIndex]
  const label = branchMsg ? getMessagePreview(branchMsg.content, 25) : '分支'

  const branchChat: Chat = {
    ...createNewChatData(),
    parentId: parentChat.id,
    branchMsgIndex: msgIndex,
    branchLabel: label,
    title: label,
    messages: branchMessages.map(m => ({
      ...m,
      images: m.images ? [...m.images] : undefined,
      fileAttachments: m.fileAttachments ? m.fileAttachments.map(f => ({ ...f })) : undefined,
      kbInfo: m.kbInfo ? { ...m.kbInfo, relevantBlocks: m.kbInfo.relevantBlocks ? [...m.kbInfo.relevantBlocks] : undefined } : undefined,
      tokenStats: m.tokenStats ? { ...m.tokenStats } : undefined,
      webSearch: m.webSearch ? { ...m.webSearch, results: m.webSearch.results ? [...m.webSearch.results] : undefined } : undefined,
      executionUnits: m.executionUnits ? [...m.executionUnits] : undefined,
      deliverables: m.deliverables ? m.deliverables.map((d: any) => ({ ...d })) : undefined,
      executionStats: m.executionStats ? { ...m.executionStats, errors: m.executionStats.errors ? [...m.executionStats.errors] : undefined } : undefined,
      executionProgress: m.executionProgress ? { ...m.executionProgress } : undefined
    })),
    config: { ...parentChat.config }
  }

  chats.value.push(branchChat)
  currentChatIndex.value = chats.value.length - 1
  saveChats()
  
  // 自动切换到新聊天
  switchChat(currentChatIndex.value)
}

/**
 * 分支树节点点击：切换到该聊天，并在**目标聊天**的右侧栏里保持分支标签打开
 * （dock 状态是每个聊天一份；不重新打开的话，切过去后树会随旧聊天的侧栏一起消失）。
 */
const switchToBranchChat = async (node: BranchTreeNode) => {
  await switchChat(node.index)
  if (currentChatIndex.value !== node.index) return
  dockState.value = openBranchDockTab(dockState.value)
  saveChats()
  renderBranchTreeSoon()
}

const getModelDisplayName = (config: ChatConfig): string => {
  // 智能体模式下预设可「跟随默认」：那时聊天配置里没有具体来源 / 模型，
  // 显示与请求都用实际生效值（全局当前来源与模型）
  const eff = isAgentLikeMode.value ? effectiveChatModelValue.value : null
  const model = eff?.model || config.model
  const llmType = eff?.provider || config.llmType
  const customIdx = eff?.customSourceIndex ?? config.customSourceIndex
  if (model) {
    const name = model.length > 20 ? model.substring(0, 20) + '...' : model
    // 自定义来源：来源名 / 模型名（如 GPUStack / model），多来源下可区分
    if (llmType === 'custom') {
      return `${getCustomSourceNameByIndex(customIdx)} / ${name}`
    }
    return name
  }
  return getLlmTypeDisplayName(llmType, customIdx) + (store.locales == 'zh' ? ' (未选择)' : ' (not selected)')
}

/** 自定义来源显示名（默认名回退） */
function getCustomSourceLabel(src?: any): string {
  const name = src && src.name
  return (name && String(name).trim()) ? String(name).trim() : (store.locales == 'zh' ? '自定义' : 'Custom')
}

/** 按来源索引取自定义来源名；未指定时用当前激活来源 */
function getCustomSourceNameByIndex(index?: number): string {
  const c = store.AIconfig.llm.custom
  const sources = Array.isArray(c?.sources) ? c.sources : []
  const src = (typeof index === 'number' && sources[index]) ? sources[index] : sources[c?.activeIndex ?? 0]
  return getCustomSourceLabel(src)
}

/** 模型来源显示名：custom 显示自定义来源名（按索引，缺省取激活来源），其余用品牌名/首字母大写 */
const LLM_TYPE_LABELS: Record<string, string> = {
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  gpustack: 'GPUStack',
  anthropic: 'Anthropic',
  google: 'Google',
  azure: 'Azure',
}
function getLlmTypeDisplayName(type: string, customIndex?: number): string {
  if (type === 'custom') return getCustomSourceNameByIndex(customIndex)
  return LLM_TYPE_LABELS[type] || (type.charAt(0).toUpperCase() + type.slice(1))
}

const getRoleDisplay = (role: string): string => {
  // Agent 预设模式：助理显示预设角色名
  if (role === 'assistant' && currentChat.value && currentChat.value.mode === 'agent' && currentChat.value.config.presetId) {
    const preset = store.agentPresets.find((c: any) => c.id === currentChat.value.config.presetId)
    if (preset && preset.name) return preset.name
  }
  if (store.locales == 'zh') {
    const roles: Record<string, string> = {
      'user': '👤 用户',
      'assistant': '🤖 助理',
      'system': '⚙️ 系统'
    }
    return roles[role] || role;
  } else {
    const roles: Record<string, string> = {
      'user': '👤 User',
      'assistant': '🤖 Assistant',
      'system': '⚙️ System'
    }
    return roles[role] || role;
  }
}

const formatTime = (timestamp: number): string => {
  const date = new Date(timestamp)
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

/** 工具单元图标（智能体：工具名映射；工作流节点：默认齿轮） */
/** 工作流节点类型 → 图标（智能体模式按工具名取图标，工作流按节点类型取，两者风格一致） */
const workflowNodeIcons: Record<string, string> = {
  start: 'fa-play-circle',
  'start-placeholder': 'fa-play-circle',
  end: 'fa-stop-circle',
  answer: 'fa-comment-o',
  llm: 'fa-magic',
  'knowledge-retrieval': 'fa-book',
  'question-classifier': 'fa-tags',
  'if-else': 'fa-code-fork',
  code: 'fa-code',
  'template-transform': 'fa-file-text-o',
  'http-request': 'fa-exchange',
  tool: 'fa-wrench',
  'variable-aggregator': 'fa-object-group',
  'variable-assigner': 'fa-pencil-square-o',
  assigner: 'fa-pencil-square-o',
  'parameter-extractor': 'fa-filter',
  iteration: 'fa-refresh',
  'iteration-start': 'fa-sign-in',
  loop: 'fa-repeat',
  'loop-start': 'fa-sign-in',
  'loop-end': 'fa-sign-out',
  'document-extractor': 'fa-file-o',
  'list-operator': 'fa-list-ol',
  'ai-km-word': 'fa-file-word-o',
  'ai-km-csv': 'fa-table',
  'ai-km-file': 'fa-file-code-o',
  'ai-km-knowledge': 'fa-database',
  'ai-km-mcp': 'fa-plug',
  'ai-km-subflow': 'fa-sitemap'
}

const unitToolIcon = (unit: any): string => {
  if (unit.stepType === 'content') return 'fa-lightbulb-o'
  if (unit.stepType === 'reasoning') return 'fa-lightbulb-o'
  // 运行中引导与工具共用行样式，靠图标 + 标题区分
  if (unit.stepType === 'guidance') return 'fa-bullhorn'
  const toolName = unit.description
  if (toolName && toolIcons[toolName]) return toolIcons[toolName]
  const nodeIcon = workflowNodeIcons[String(unit.nodeType || '')]
  if (nodeIcon) return nodeIcon
  return unit.nodeType === 'python' ? 'fa-code' : 'fa-cog'
}

/** 工具单元标题（智能体：工具中文名；工作流：节点名；引导：用户引导） */
const unitLabel = (unit: any): string => {
  if (unit.stepType === 'reasoning') return store.locales == 'zh' ? '思考' : 'Think'
  if (unit.stepType === 'content') return store.locales == 'zh' ? '思考过程' : 'Thinking'
  if (unit.stepType === 'guidance') return store.locales == 'zh' ? '用户引导' : 'User guidance'
  const toolName = unit.description
  if (toolName) return getToolLabel(toolName)
  if (unit.name) return String(unit.name)
  return store.locales == 'zh' ? '工具调用' : 'Tool call'
}

/** 是否显示工具参数框（python 显示代码输入；计划/清单以文本形式单独呈现） */
const shouldShowUnitArgs = (unit: any): boolean => {
  const n = unit.description
  if (unit.stepType === 'reasoning' || unit.stepType === 'content') return false // 思考/正文走独立块，无参数区
  if (unit.stepType === 'guidance') return false // 引导只有正文（展开时由结果块渲染）
  if (n === 'update_plan' || n === 'update_todo') return false // 计划/清单直接以文本呈现，参数区省略
  if (n === 'server-search-visit') return false // 访问网站：无入参
  if (n === 'server-search-query') return false // 旧数据兼容（老卡片：查询词在结果区）
  if (n === 'context-compact') return false // 上下文压缩：无入参，状态写在结果区
  // write_file：参数区只展示目标路径。路径还没流出来（模型先写 content）时整个参数框都不显示 ——
  // 否则会退回展示原始 JSON，看起来就是「参数框和结果框显示同一份文件内容」。
  if (n === 'write_file' && !getWriteFilePath(unit)) return false
  // 差异优先：编辑类工具直接给 diff（参数 JSON 信息密度低，diff 本身就是"改了什么"）
  if (stepPolicy.value.diffFirst && isStepEditTool(n) && editDiffFilesOf(unit).length > 0) return false
  // 结果优先：读取/搜索类工具的入参（路径、查询词）已在折叠行摘要里，展开后先看结果
  if (stepPolicy.value.resultFirst && isStepResultFirstTool(n)) return false
  // server-search：查询词作为入参显示在参数区，结果在结果区（与 web_search 工具卡片一致）
  return true
}

/** 是否显示工具结果框（计划/清单/run_code 的结果分别由专用块渲染，省略通用结果框） */
const shouldShowUnitResult = (unit: any): boolean => {
  const n = unit.description
  if (unit.stepType === 'reasoning' || unit.stepType === 'content') return false
  if (n === 'update_plan' || n === 'update_todo') return false
  if (n === 'run_code') return false
  return true
}

/** 工具名 → 参数中用于流式展示的字符串字段 key（配合 extractStreamedJsonField，避免流式时显示原始 JSON） */
const toolArgStreamKey = (n: string): string | null => {
  switch (n) {
    case 'read_file':
    case 'list_dir':
    case 'write_file': return 'path'
    case 'run_code': return 'code'
    case 'shell': return 'command'
    case 'web_fetch': return 'url'
    case 'web_search':
    case 'server-search':
    case 'kb_search':
    case 'kb_search_keyword':
    case 'search_files': return 'query'
    case 'read_image': return 'path'
    case 'working_directory': return 'path'
    case 'glob': return 'pattern'
    case 'skill': return 'name'
    case 'ask_user': return 'question'
    case 'run_subagent': return 'prompt'
    case 'update_plan': return 'plan'
    default: return null
  }
}

/** 工具单元参数文本（按工具类型只提取关键参数，避免整段 JSON） */
const unitArgsText = (unit: any): string => {
  const args = unit.args
  if (args === undefined || args === null) return ''
  const n = unit.description
  const isZh = store.locales == 'zh'
  // 流式未闭合：args 是原始 JSON 字符串，按工具提取对应字段，避免展示原始 JSON
  if (typeof args === 'string') {
    if (n === 'update_todo') return isZh ? '待办清单更新中...' : 'Updating todos...'
    // 编辑类工具：参数是一大段 JSON（`{"replacements":[{"old_string":…`），生成中只显示进度，
    // 不把原始片段铺出来（用户看不出写了多少，还占地方）
    if (n === 'replace_in_file' || n === 'multi_replace') {
      return unitEditProgress(unit) || (isZh ? '参数生成中…' : 'Generating arguments…')
    }
    const key = toolArgStreamKey(n)
    if (key) {
      const v = extractStreamedJsonField(args, key)
      if (v !== '') return v
    }
    // 目标字段还没流出来（例如模型先写 content 再写 path）：**不要**退回展示原始 JSON ——
    // 那时 args 可能已经是整份文件内容 / 整段代码，会把「参数框」变成第二个结果框、刷屏还看不出是参数。
    // 短片段（小工具的正常入参）仍然原样显示。
    const raw = prettyJson(args)
    if (raw.length > 200) {
      return isZh ? `参数生成中…（已接收 ${raw.length} 字）` : `Generating arguments… (${raw.length} chars)`
    }
    return raw
  }
  switch (n) {
    case 'replace_in_file':
    case 'multi_replace': {
      // 编辑类：运行中给进度；完成后由差异块/结果块说明改了什么，这里不再重复整份 JSON
      const progress = unitEditProgress(unit)
      if (progress) return progress
      const reps = Array.isArray(args?.replacements) ? args.replacements.length : (typeof args?.old_string === 'string' ? 1 : 0)
      return reps > 0 ? (isZh ? `${reps} 处替换` : `${reps} replacements`) : ''
    }
    case 'run_code':
      // PTC：参数即模型提交的 TS 程序（模板里按 TS 高亮渲染）
      return typeof args?.code === 'string' ? args.code : prettyJson(args)
    case 'read_file':
    case 'list_dir':
      return typeof args?.path === 'string' ? args.path : prettyJson(args)
    case 'write_file':
      // 只显示目标路径，内容可能很长不展示
      if (typeof args?.path === 'string') return isZh ? `写入: ${args.path}` : `Write: ${args.path}`
      return prettyJson(args)
    case 'shell':
      return typeof args?.command === 'string' ? args.command : prettyJson(args)
    case 'web_fetch':
      return typeof args?.url === 'string' ? args.url : prettyJson(args)
    case 'web_search':
      return typeof args?.query === 'string' ? args.query : prettyJson(args)
    case 'server-search':
      // 服务端搜索（deepseek-responses）：查询词作为入参显示
      return typeof args?.query === 'string' ? args.query : prettyJson(args)
    case 'kb_search':
    case 'kb_search_keyword':
      return typeof args?.query === 'string' ? args.query : prettyJson(args)
    case 'skill':
      // 只显示技能名（loadSkill 的入参就是 name）
      return typeof args?.name === 'string' ? args.name : prettyJson(args)
    case 'mcp_call': {
      // 显示「服务 · 工具」（如 builtin-plugin-dev · plugin_dev_guide），参数只在有内容时附在后面
      const server = typeof args?.serverId === 'string' ? args.serverId : ''
      const tool = typeof args?.tool === 'string' ? args.tool : typeof args?.toolName === 'string' ? args.toolName : ''
      const head = [server, tool].filter(Boolean).join(' · ')
      const inner = args?.args && typeof args.args === 'object' && Object.keys(args.args).length ? prettyJson(args.args) : ''
      return [head || 'MCP', inner].filter(Boolean).join('\n')
    }
    case 'glob':
      return typeof args?.pattern === 'string' ? args.pattern : prettyJson(args)
    case 'search_files':
      if (typeof args?.query === 'string') {
        return args.filePattern ? `${args.query} (${args.filePattern})` : args.query
      }
      return prettyJson(args)
    case 'ask_user':
      return typeof args?.question === 'string' ? args.question : prettyJson(args)
    case 'run_subagent':
      if (typeof args?.prompt === 'string') {
        return args.prompt.length > 120 ? args.prompt.slice(0, 120) + '…' : args.prompt
      }
      return prettyJson(args)
    case 'update_plan': {
      // 只显示 plan 字段的值：对象取 plan；流式未闭合时从原文提取
      let plan: any = null
      if (args && typeof args === 'object') plan = args.plan
      else if (typeof args === 'string') plan = extractStreamedJsonField(args, 'plan')
      // 容错：参数里没拿到计划文本时，回退到工具返回值的 plan（模型偶发传 null/空 时兜底）
      if ((plan === undefined || plan === null || plan === '') && unit.result && typeof unit.result === 'object') {
        plan = unit.result.plan
      }
      return typeof plan === 'string' ? plan : ''
    }
    case 'update_todo':
      return Array.isArray(args?.todos)
        ? isZh ? `待办清单 (${args.todos.length} 项)` : `Todo list (${args.todos.length} items)`
        : prettyJson(args)
    default:
      return prettyJson(args)
  }
}

// ---------------------------------------------------------------------------
// 编辑类工具的差异预览（preview 由工具结果单独携带，不进模型上下文）
// ---------------------------------------------------------------------------

/** 取单元上的差异预览文件列表（无则空数组） */
const editDiffAllFiles = (unit: any): EditDiffFilePreview[] => {
  const p = unit?.preview
  if (!p || p.kind !== 'edit-diff' || !Array.isArray(p.files)) return []
  return p.files as EditDiffFilePreview[]
}

/** 可渲染差异的文件（排除新建：新建文件直接展示内容更直观） */
const editDiffFilesOf = (unit: any): EditDiffFilePreview[] =>
  editDiffAllFiles(unit).filter((f) => !!f && Array.isArray(f.lines) && f.lines.length > 0 && !f.created)

/** 折叠态摘要：`路径 +N -M`（多文件时汇总） */
const editDiffSummary = (unit: any): string => {
  const files = editDiffAllFiles(unit)
  if (!files.length || !files.some((f) => !!f?.stats)) return ''
  const added = files.reduce((a, f) => a + (f?.stats?.added || 0), 0)
  const removed = files.reduce((a, f) => a + (f?.stats?.removed || 0), 0)
  const stat = `+${added} -${removed}`
  if (files.length === 1) return `${files[0].path} ${stat}`
  return store.locales == 'zh' ? `${files.length} 个文件 ${stat}` : `${files.length} files ${stat}`
}

/** 差异行前缀符号（add/del；上下文与 gap 为空） */
const editDiffSign = (t: string): string => (t === 'add' ? '+' : t === 'del' ? '-' : '')

/** 差异行显示文本（gap 行显示省略提示） */
const editDiffLineText = (l: any): string => {
  if (l?.t !== 'gap') return String(l?.s ?? '')
  return store.locales == 'zh' ? `⋯ 省略 ${l.c ?? 0} 行` : `⋯ ${l.c ?? 0} lines hidden`
}

/** 工具单元结果文本（按工具类型只提取关键结果） */
const unitResultText = (unit: any): string => {
  const r = unit.result !== undefined && unit.result !== null
    ? unit.result
    : unit.resultPreview !== undefined && unit.resultPreview !== null
      ? unit.resultPreview
      : unit.streamContent
  if (r === undefined || r === null || r === '') return ''
  const n = unit.description
  const isZh = store.locales == 'zh'
  switch (n) {
    case 'reasoning':
      // 思考文本：直接返回全量字符串（流式更新）
      return typeof r === 'string' ? r : prettyJson(r)
    case 'run_code': {
      // PTC：折叠摘要 = 返回值（字符串直接用；无返回值时提示程序内调用了几次工具）
      const out = ptcOutputOf(unit)
      if (!out) return typeof r === 'string' ? r : ''
      if (typeof out.result === 'string' && out.result.trim()) return out.result
      if (out.toolCalls.length) {
        return isZh ? `程序内调用 ${out.toolCalls.length} 个工具` : `${out.toolCalls.length} tool call(s) inside the program`
      }
      return formatPtcValue(out.result)
    }
    case 'web_fetch': {
      if (typeof r === 'string') return r
      if (typeof r?.text === 'string' && r.text.trim()) return r.text
      return prettyJson(r)
    }
    case 'web_search': {
      if (typeof r === 'string') return r
      const results = Array.isArray(r?.results) ? r.results : Array.isArray(r) ? r : []
      if (results.length) {
        return results.map((it: any, i: number) => {
          const title = it?.title || ''
          const url = it?.url || ''
          // 卡片只展示短摘要：summary 是给模型读的长摘要（DeepSeek 600~800 字），全塞进气泡会刷屏
          const summary = it?.snippet || it?.summary || it?.text || ''
          const base = `${i + 1}. ${title}${url ? `\n   ${url}` : ''}`
          return summary ? `${base}\n   ${summary}` : base
        }).join('\n')
      }
      return prettyJson(r)
    }
    case 'mcp_call': {
      // MCP 返回的是 { content: [{ type: 'text', text }] }：只取文本，避免把 JSON 转义后的长文塞进气泡
      const data = r && typeof r === 'object' && 'data' in r ? (r as any).data : r
      if (typeof data === 'string') return data
      const parts = Array.isArray(data?.content) ? data.content : []
      const text = parts
        .map((c: any) => (typeof c?.text === 'string' ? c.text : ''))
        .filter(Boolean)
        .join('\n')
      if (text) return text
      return prettyJson(data ?? r)
    }
    case 'ask_user':
      if (typeof r === 'string') return r
      if (typeof r?.answer === 'string') return isZh ? `回答: ${r.answer}` : `Answer: ${r.answer}`
      return prettyJson(r)
    case 'context-compact': {
      // 上下文压缩卡片：摘要生成期间 / 结束 / 失败三态（result 为结构化状态，由主进程事件投影而来）
      const count = typeof r?.droppedMessages === 'number' ? r.droppedMessages : 0
      const before = typeof r?.tokensBefore === 'number' && r.tokensBefore > 0 ? Math.round(r.tokensBefore).toLocaleString() : ''
      const requestBefore = typeof r?.requestTokensBefore === 'number' && r.requestTokensBefore > 0 ? Math.round(r.requestTokensBefore).toLocaleString() : ''
      const after = typeof r?.tokensAfter === 'number' && r.tokensAfter > 0 ? Math.round(r.tokensAfter).toLocaleString() : ''
      if (r?.phase === 'running') {
        const chars = typeof r?.chars === 'number' && r.chars > 0 ? Math.round(r.chars).toLocaleString() : ''
        return isZh
          ? `正在压缩上下文…${chars ? `（摘要已生成 ${chars} 字）` : ''}`
          : `Compacting context…${chars ? ` (${chars} chars summarized)` : ''}`
      }
      if (r?.phase === 'failed') {
        return isZh ? '压缩未生效，本次沿用原历史' : 'Compaction did not take effect — history kept as is'
      }
      // 「压缩前 → 压缩后」必须是同一口径（整次请求）。以前拿"被替换那几条"去比整次请求，
      // 会出现「压缩前约 637 → 压缩后约 70,178」这种看起来越压越大的数字。
      const sizeText = requestBefore && after
        ? (isZh
          ? `（请求规模约 ${requestBefore} → ${after} tokens${before ? `；本次替换 ${count} 条约 ${before} tokens` : ''}）`
          : ` (request ~${requestBefore} → ${after} tokens${before ? `; ${count} message(s) replaced, ~${before} tokens` : ''})`)
        : (before
          ? (isZh ? `（本次替换约 ${before} tokens${count ? `，共 ${count} 条` : ''}）` : ` (~${before} tokens replaced${count ? `, ${count} message(s)` : ''})`)
          : '')
      // 压缩后仍接近原规模（<5% 降幅）时说清原因：大头在最近保留的上下文 / 大工具结果里，
      // 旧消息已经压成摘要，避免用户以为"压缩没执行"。
      const littleGain = !!requestBefore && !!after && Number(r.tokensAfter) >= Number(r.requestTokensBefore) * 0.95
      const note = littleGain
        ? (isZh ? '；主要占用在最近保留的上下文或工具结果里' : '; most usage is in the retained recent context / tool results')
        : ''
      return isZh
        ? `已压缩较早对话（原消息仍保留）${count ? `：已将 ${count} 条较早消息替换为摘要` : ''}${sizeText}${note}`
        : `Earlier turns were summarized (originals are kept)${count ? ` — ${count} earlier messages replaced by a summary` : ''}${sizeText}${note}`
    }
    case 'update_plan':
      // 只显示 plan 字段的值：对象取 plan；字符串视为 plan 本身；其余不显示
      if (r && typeof r === 'object') {
        return typeof r.plan === 'string' ? r.plan : ''
      }
      return typeof r === 'string' ? r : ''
    case 'update_todo':
      return typeof r?.count === 'number'
        ? (isZh ? `已更新待办清单 (${r.count} 项)` : `Todo list updated (${r.count} items)`)
        : prettyJson(r)
    case 'skill':
      // 只显示技能描述（loadSkill 返回的 description），不展示完整技能内容
      if (typeof r === 'string') return r
      if (typeof r?.description === 'string') return r.description
      return prettyJson(r)
    case 'shell': {
      // 只显示命令；退出状态交给行尾的中性胶囊（exit N / 超时 / 信号），别再混进正文
      return String(r?.command ?? '')
    }
    case 'read_image': {
      return isZh ? `读取图片 ${r?.path ?? ''}` : `Read image ${r?.path ?? ''}`
    }
    case 'working_directory': {
      return isZh ? `工作目录 → ${r?.cwd ?? ''}` : `Working directory → ${r?.cwd ?? ''}`
    }
    case 'job_list': {
      const n = Array.isArray(r?.jobs) ? r.jobs.length : 0
      return isZh ? `后台任务 ${n} 个` : `${n} background jobs`
    }
    case 'glob': {
      const found = Array.isArray(r?.files) ? r.files.length : 0
      return isZh ? `找到 ${found} 个文件` : `Found ${found} files`
    }
    case 'search_files': {
      const hits = typeof r?.totalHits === 'number' ? r.totalHits : (Array.isArray(r?.results) ? r.results.length : 0)
      return isZh ? `找到 ${hits} 处匹配` : `${hits} matches`
    }
    case 'read_file': {
      // 只给路径 + 行区间（正文按行渲染，卡片里再铺全文会刷屏）
      if (!r || typeof r !== 'object') return typeof r === 'string' ? r : prettyJson(r)
      const total = typeof r.totalLines === 'number' ? r.totalLines : 0
      const from = typeof r.offset === 'number' ? r.offset : 1
      const to = typeof r.endLine === 'number' ? r.endLine : from
      const range = total > 0 ? `${from}-${to}/${total}` : '0'
      return isZh
        ? `读取 ${r.path ?? ''}（${range} 行）`
        : `Read ${r.path ?? ''} (lines ${range})`
    }
    case 'write_file': {
      // 只给路径 + 行数/字数摘要（具体差异由编辑预览面板展示，避免整文件重复刷屏）
      if (!r || typeof r !== 'object') return typeof r === 'string' ? r : prettyJson(r)
      const st = r.stats ? ` +${r.stats.added} -${r.stats.removed}` : ''
      const createdTip = r.created ? (isZh ? '（新建）' : ' (new)') : ''
      const chars = typeof r.bytes === 'number' && r.bytes > 0
        ? (isZh ? ` · ${formatCharCount(r.bytes)} 字` : ` · ${formatCharCount(r.bytes)} chars`)
        : ''
      return `${isZh ? '写入' : 'Write'} ${r.path ?? ''}${createdTip}${st}${chars}`
    }
    case 'replace_in_file':
    case 'multi_replace': {
      if (!r || typeof r !== 'object') return typeof r === 'string' ? r : prettyJson(r)
      const st = r.stats ? ` +${r.stats.added} -${r.stats.removed}` : ''
      if (n === 'replace_in_file') return `${isZh ? '已修改' : 'Modified'} ${r.path ?? ''}${st}`
      const cnt = Array.isArray(r.files) ? r.files.length : 0
      return isZh ? `已修改 ${cnt} 个文件${st}` : `Modified ${cnt} files${st}`
    }
    default:
      if (typeof r === 'string') return r
      return prettyJson(r)
  }
}

/**
 * 展开后的「结果正文」：与折叠摘要分开。
 *
 * `unitResultText` 给的是**摘要**（读文件只显示路径+行区间、shell 只显示命令），
 * 折叠行用它很合适；但展开后如果仍用它，就会出现「上面参数是路径/命令，下面结果
 * 还是同一句路径/命令」——用户看不到真正的结果。这里对读文件/命令执行改用工具
 * 返回的 `modelText`（文件正文 / stdout+stderr），其他工具仍走摘要。
 */
const UNIT_RESULT_BODY_MAX = 20_000
/** 展开后应直接展示 modelText 的工具（折叠摘要只有路径/命令/计数，容易与参数区重复） */
const MODEL_TEXT_RESULT_TOOLS = new Set([
  'read_file', 'shell', 'glob', 'search_files', 'kb_search', 'kb_search_keyword',
  'job_list', 'job_output', 'working_directory', 'web_fetch',
])
const clampResultBody = (text: string): string => {
  if (!text) return ''
  if (text.length <= UNIT_RESULT_BODY_MAX) return text
  return text.slice(0, UNIT_RESULT_BODY_MAX)
    + `\n\n…（仅显示前 ${UNIT_RESULT_BODY_MAX} 字；完整内容见模型上下文或已落盘文件）`
}
const unitResultBody = (unit: any): string => {
  const r = unit?.result !== undefined && unit?.result !== null
    ? unit.result
    : unit?.resultPreview !== undefined && unit?.resultPreview !== null
      ? unit.resultPreview
      : unit?.streamContent
  if (r === undefined || r === null || r === '') return ''
  const n = unit?.description
  const isZh = store.locales == 'zh'
  // 读图：展开后给格式/大小，不再只重复路径
  if (n === 'read_image' && typeof r === 'object') {
    const mime = String(r.mime || '')
    const bytes = Number(r.bytes) || 0
    const size = bytes > 0 ? `${Math.round(bytes / 1024)} KB` : ''
    const meta = [mime, size].filter(Boolean).join(' · ')
    if (meta) return isZh ? `图片信息：${meta}` : `Image: ${meta}`
  }
  // 这些工具的折叠摘要只是「路径 / 命令 / 命中数」，展开后应当展示真正的结果：
  // 文件正文、stdout/stderr、文件列表、命中片段、后台任务列表、工作目录确认……
  // 统一优先用工具返回的 modelText（工具自己声明的“模型可见正文”）。
  if (MODEL_TEXT_RESULT_TOOLS.has(String(n)) && typeof r?.modelText === 'string' && r.modelText.trim()) {
    return clampResultBody(r.modelText)
  }
  const summary = unitResultText(unit)
  const argsText = unitArgsText(unit)
  // 通用兜底：摘要与参数文本一模一样（工具把入参原样回显）时，优先用 modelText / 原始结果，
  // 避免「上下都一样」；两者都不同则保持原有摘要。
  if (summary && argsText && summary.trim() === argsText.trim()) {
    if (typeof r?.modelText === 'string' && r.modelText.trim() && r.modelText.trim() !== summary.trim()) {
      return clampResultBody(r.modelText)
    }
    if (typeof r === 'string' && r.trim() !== summary.trim()) return clampResultBody(r)
  }
  return clampResultBody(summary)
}

/** 格式化 JSON（对象 → 缩进 JSON；字符串原样） */
const prettyJson = (val: any): string => {
  if (val === undefined || val === null) return ''
  if (typeof val === 'string') return val
  try {
    return JSON.stringify(val, null, 2)
  } catch {
    return String(val)
  }
}

/** 手动标记/取消任务完成（本地 UI 操作，保存聊天） */
const toggleAgentTodo = (todoId: string) => {
  const chat = currentChat.value
  if (!chat?.agentTodos) return
  const item = chat.agentTodos.find(t => t.id === todoId)
  if (!item) return

  if (item.status === 'done') {
    item.status = 'pending'
  } else if (item.status === 'running' || item.status === 'pending' || item.status === 'cancelled') {
    item.status = 'done'
  }

  saveChats()
}

/** 手动关闭的工具盒子（update_plan / update_todo 可关闭；key = 消息时间戳 + 单元 id） */
const closedToolUnits = ref<Record<string, boolean>>({})
const closedToolUnitKey = (msgTs: number, unitId: string | number) => `${msgTs}:${unitId}`
const isToolUnitClosed = (msgTs: number, unitId: string | number): boolean => !!closedToolUnits.value[closedToolUnitKey(msgTs, unitId)]
const closeToolUnit = (msgTs: number, unitId: string | number) => {
  closedToolUnits.value = { ...closedToolUnits.value, [closedToolUnitKey(msgTs, unitId)]: true }
}

// ---------------- 工作步骤展示（四档策略，对齐 DSH） ----------------

/** 当前生效的展示策略（设置 → 通用 → 基础，或聊天头部快捷切换） */
const stepPolicy = computed(() => stepDisplayPolicy(store.UI.stepDetailMode))
/** 收起时机：回答结束后 / 下次有新消息时 */
const stepCollapseTiming = computed(() => normalizeStepCollapseTiming(store.UI.stepCollapseTiming))
/** 运行中显示：all = 完整窗口；current = 只显示最新执行单元 */
const liveStepPolicy = computed(() => resolveLiveStepMode(store.UI.liveStepMode, store.UI.stepDetailMode))
/** 用户手动展开运行中过程的临时状态（key = 消息时间戳） */
const liveStepExpanded = ref<Record<string, boolean>>({})

/** 右键菜单里的「工作步骤展示」档位项（与设置页同源） */
const STEP_MODE_OPTIONS = computed(() => [
  { id: 'compact', icon: 'fa-bars', label: store.locales === 'zh' ? '简洁' : 'Compact' },
  { id: 'standard', icon: 'fa-list-ul', label: store.locales === 'zh' ? '标准' : 'Standard' },
  { id: 'detailed', icon: 'fa-list', label: store.locales === 'zh' ? '详细' : 'Detailed' },
  { id: 'verbose', icon: 'fa-th-list', label: store.locales === 'zh' ? '完全展开' : 'Verbose' },
] as Array<{ id: string; icon: string; label: string }>)

const setStepDetailMode = (mode: string) => {
  store.UI.stepDetailMode = mode as any
  store.saveConfig()
  hideContextMenu()
}

const setStepCollapseTiming = (timing: string) => {
  store.UI.stepCollapseTiming = timing as any
  store.saveConfig()
  hideContextMenu()
}

const LIVE_STEP_OPTIONS = computed(() => [
  { id: 'auto', icon: 'fa-magic', label: store.locales === 'zh' ? '跟随工作步骤档位' : 'Follow step mode' },
  { id: 'all', icon: 'fa-list', label: store.locales === 'zh' ? '始终显示完整运行窗口' : 'Always show running window' },
  { id: 'current', icon: 'fa-crosshairs', label: store.locales === 'zh' ? '只显示当前步骤' : 'Current step only' },
] as Array<{ id: string; icon: string; label: string }>)

const setLiveStepMode = (mode: string) => {
  store.UI.liveStepMode = mode as any
  store.saveConfig()
  hideContextMenu()
}

/** 运行中是否只显示当前一步（用户点开过程后临时完整显示）。 */
const hasLiveToolUnit = (message: any): boolean =>
  (message?.executionUnits || []).some((u: any) => u && u.stepType !== 'reasoning'
    && u.stepType !== 'content' && u.stepType !== 'guidance')

const isLiveStepCollapsed = (message: any): boolean => {
  if (currentChat.value?.isGenerating !== true || liveStepPolicy.value !== 'current' || !message?.isExecuting) return false
  const units = message?.executionUnits || []
  if (units.length <= 1 || !hasLiveToolUnit(message)) return false
  return liveStepExpanded.value[String(Number(message?.timestamp) || 0)] !== true
}

const showLiveStepHeader = (message: any): boolean => {
  // 以聊天级 isGenerating 作为最终闸门：MCP 消息的 isExecuting 可能因快照/重启残留，
  // 不能因此一直显示「运行中 · 收起过程」。
  return currentChat.value?.isGenerating === true
    && liveStepPolicy.value === 'current'
    && !!message?.isExecuting
    && (message?.executionUnits?.length || 0) > 1
    && hasLiveToolUnit(message)
}

const toggleLiveStepExpanded = (message: any) => {
  const key = String(Number(message?.timestamp) || 0)
  liveStepExpanded.value = { ...liveStepExpanded.value, [key]: !liveStepExpanded.value[key] }
}

/** 用户手动展开过的「整轮过程」（key = 消息时间戳）；手动展开优先于策略 */
const unfoldedTurns = ref<Record<string, boolean>>({})

/** 这一轮是否**可以**折叠（档位允许 + 跑完并记了耗时 + 确有工具步骤） */
const canFoldTurn = (message: any): boolean => {
  if (!stepPolicy.value.foldCompletedTurns) return false
  // 运行中的轮次不能出现「收起过程」的完成态折叠行。
  // MCP 快照在运行中也会写入 executionTime，旧判断会把它误认为已完成轮次。
  if (message?.isExecuting) return false
  const units = (message?.executionUnits || []) as any[]
  const hasToolUnit = units.some((u) => u && u.description
    && u.stepType !== 'content' && u.stepType !== 'guidance' && u.stepType !== 'reasoning')
  if (!hasToolUnit) return false
  // 只折「确实跑完并落了耗时」的轮次：老存档没有 executionTime，保持原样（避免升级后历史记录突然全被折起来）。
  // 外部导入的聊天是快照，旧数据可能没有 executionTime；它没有“老存档突袭折叠”的顾虑，允许按步骤折叠。
  const importedChat = !!currentChat.value?.externalSessionId
  if (!(Number(message?.executionTime) > 0) && !importedChat) return false
  return true
}

/** 这一轮的过程现在是否处于折叠状态 */
const isTurnFolded = (message: any): boolean => {
  const ts = Number(message?.timestamp) || 0
  if (ts && unfoldedTurns.value[ts]) return false
  if (!canFoldTurn(message)) return false
  let hasNewer = false
  if (stepCollapseTiming.value === 'next-input') {
    // O(1) 判断「后面还有没有消息」：和最后一条比时间戳即可（避免每条消息都 indexOf → O(n²)）
    const msgs = (currentChat.value?.messages || []) as any[]
    const lastTs = msgs.length ? Number(msgs[msgs.length - 1]?.timestamp) || 0 : 0
    hasNewer = lastTs > ts
  }
  // 三个条件（档位允许折叠 / 已跑完 / 收起时机）只在纯函数里定义一次，便于单测
  return shouldFoldTurn({
    policy: stepPolicy.value,
    isExecuting: message?.isExecuting === true,
    timing: stepCollapseTiming.value,
    hasNewerMessage: hasNewer,
    userExpanded: false,
  })
}

const toggleTurnFolded = (message: any) => {
  const ts = String(Number(message?.timestamp) || 0)
  unfoldedTurns.value = { ...unfoldedTurns.value, [ts]: !unfoldedTurns.value[ts] }
}

/** 折叠行文案：已执行 N 步（含耗时，若有） */
/** 工具过程按操作类别汇总（对齐 DSH 的 process summary，而不是只报一个总步数）。 */
const processCategoryOf = (unit: any): string => {
  const name = String(unit?.description || '')
  if (/^(read_file|read_image|list_dir|search_files|glob)$/.test(name)) return 'read'
  if (/^(write_file|replace_in_file|multi_replace)$/.test(name)) return 'write'
  if (/^(shell|run_code|job_|terminal)/.test(name)) return 'run'
  if (/^(web_search|web_fetch|server-search)/.test(name)) return 'web'
  if (/^(run_subagent|resume_subagent|close_subagent|list_agents)$/.test(name)) return 'agent'
  if (/^(update_plan|update_todo|exit_plan_mode|update_goal)$/.test(name)) return 'plan'
  return 'tool'
}
const processSummaryCache = new WeakMap<any[], { length: number; locale: string; text: string }>()
const processSummaryText = (units: any[]): string => {
  const cached = processSummaryCache.get(units)
  if (cached && cached.length === units.length && cached.locale === store.locales) return cached.text
  const counts = new Map<string, number>()
  for (const unit of units) {
    if (!unit || unit.stepType !== 'tool') continue
    const kind = processCategoryOf(unit)
    counts.set(kind, (counts.get(kind) || 0) + 1)
  }
  const zh: Record<string, string> = { read: '读取', write: '写入', run: '执行', web: '搜索', agent: '子代理', plan: '计划', tool: '工具' }
  const en: Record<string, string> = { read: 'read', write: 'write', run: 'run', web: 'search', agent: 'agents', plan: 'plan', tool: 'tools' }
  const labels = store.locales === 'zh' ? zh : en
  const text = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([kind, count]) => `${labels[kind] || labels.tool} ${count}`)
    .join(' · ')
  processSummaryCache.set(units, { length: units.length, locale: store.locales, text })
  return text
}

const turnFoldLabelCache = new WeakMap<any[], { length: number; ms: number; locale: string; label: string }>()
const turnFoldLabel = (message: any): string => {
  const units = (message?.executionUnits || []) as any[]
  const ms = Number(message?.executionTime) || 0
  const cached = turnFoldLabelCache.get(units)
  if (cached && cached.length === units.length && cached.ms === ms && cached.locale === store.locales) return cached.label
  const steps = units.filter((u) => u && u.description
    && u.stepType !== 'content' && u.stepType !== 'guidance' && u.stepType !== 'reasoning').length
  const secs = ms > 0 ? ` · ${(ms / 1000).toFixed(1)}s` : ''
  const process = processSummaryText(units)
  const suffix = process ? ` · ${process}` : ''
  const label = store.locales === 'zh'
    ? `已执行 ${steps} 步${suffix}${secs} · 查看过程`
    : `${steps} steps${suffix}${secs} · Show details`
  turnFoldLabelCache.set(units, { length: units.length, ms, locale: store.locales, label })
  return label
}

/**
 * 展示用的单元序列：排序 + （简洁档）隐藏已结束的思考段。
 *
 * 不做「同名工具合并」：DSH 的 `stepGrouping` 指的是**过程区整体**的分组（折叠/历史/不分组），
 * 不是把连续的同名工具调用合成一行。合并会让"想单独看某一次结果"时还要多展开一层，
 * 反而更麻烦——所以这里只保留一到四档的显隐差异。
 */
const filteredDisplayUnits = (message: any): any[] => {
  const units = (message?.executionUnits || []) as any[]
  // 推理也是普通步骤：展开后必须能看到已完成的思考，不能按旧“简洁档”直接隐藏。
  return units
}

/**
 * 长步骤窗口：一步 400 个工具调用时不要把 400 个 tool-box 全部挂到 DOM。
 * 只渲染最后 50 个；用户向上滚到顶部（或点「显示更早步骤」）时再按 50 递增加载，
 * 与 DSH 的历史步骤懒加载同一思路。已折叠的整轮不进入这里。
 */
const EXECUTION_UNIT_WINDOW = 50
const executionUnitWindows = ref<Record<string, number>>({})
const executionWindowKey = (message: any): string => String(Number(message?.timestamp) || 0)
const executionWindowSize = (message: any): number => {
  const key = executionWindowKey(message)
  return Math.max(EXECUTION_UNIT_WINDOW, Number(executionUnitWindows.value[key]) || EXECUTION_UNIT_WINDOW)
}
const hiddenUnitCount = (message: any): number => {
  const units = filteredDisplayUnits(message)
  return Math.max(0, units.length - executionWindowSize(message))
}
const displayUnits = (message: any): any[] => {
  const units = filteredDisplayUnits(message)
  // 运行中的「只显示当前步骤」：过程组折叠，只渲染最后一个执行单元；
  // 点开过程头后恢复窗口模式，全部历史仍可查看。
  if (isLiveStepCollapsed(message)) {
    return units.length ? [units[units.length - 1]] : []
  }
  const size = executionWindowSize(message)
  // 只对窗口内的 50 条排序，避免 8000+ 步时每次输入都全量 sort。
  const windowed = units.length > size ? units.slice(units.length - size) : units
  return sortedExecutionUnits(windowed)
}

/** 展开更早的步骤；把新增内容上方的高度补回 scrollTop，避免视口突然跳走 */
const loadEarlierUnits = (message: any) => {
  const key = executionWindowKey(message)
  const before = hiddenUnitCount(message)
  if (before <= 0) return
  const container = messageContainer.value
  const beforeHeight = container?.scrollHeight || 0
  executionUnitWindows.value = {
    ...executionUnitWindows.value,
    [key]: executionWindowSize(message) + EXECUTION_UNIT_WINDOW,
  }
  void nextTick(() => {
    if (!container) return
    const delta = container.scrollHeight - beforeHeight
    if (delta > 0) container.scrollTop += delta
  })
}

/** 工具卡片展开/折叠状态（key = 消息时间戳 + 单元 id）
 *  - 没有记录 → 用当前档位的默认值（详细/完全展开默认展开，简洁/标准默认折叠）；
 *  - 用户点过 → 以用户为准（策略切换不覆盖手动操作）。 */
const expandedToolUnits = ref<Record<string, boolean>>({})
const toolExpandedKey = (msgTs: number, unitId: string | number) => `${msgTs}:${unitId}`
const isToolUnitExpanded = (msgTs: number, unitId: string | number): boolean => {
  const k = toolExpandedKey(msgTs, unitId)
  const override = expandedToolUnits.value[k]
  return typeof override === 'boolean' ? override : stepPolicy.value.defaultExpanded
}
const toggleToolUnitExpanded = (msgTs: number, unitId: string | number) => {
  const k = toolExpandedKey(msgTs, unitId)
  expandedToolUnits.value = { ...expandedToolUnits.value, [k]: !isToolUnitExpanded(msgTs, unitId) }
}

/** 思考折叠项独立于工具卡片：默认收起，避免长 reasoning 抢占正文空间。 */
const reasoningExpandedUnits = ref<Record<string, boolean>>({})
const reasoningUnitKey = (msgTs: number, unitId: string | number) => `${msgTs}:reasoning:${unitId}`
const isReasoningExpanded = (msgTs: number, unitId: string | number): boolean => {
  return reasoningExpandedUnits.value[reasoningUnitKey(msgTs, unitId)] === true
}
const toggleReasoningExpanded = (msgTs: number, unitId: string | number) => {
  const key = reasoningUnitKey(msgTs, unitId)
  reasoningExpandedUnits.value = { ...reasoningExpandedUnits.value, [key]: !isReasoningExpanded(msgTs, unitId) }
}

/** 取最近一个完整段落的第一行作为折叠摘要（与 DSH 的 ReasoningRow 一致，不调用模型）。 */
const reasoningSummary = (unit: any): string => {
  const text = String(unitResultText(unit) || '').replace(/\r\n/g, '\n').trim()
  if (!text) return unit?.status === 'running' ? (store.locales == 'zh' ? '思考中…' : 'Thinking…') : ''
  const running = unit?.status === 'running'
  const paragraphs = text.split(/\n(?:[\t ]*\n)+/).map((p) => p.trim()).filter(Boolean)
  let source = text
  if (running && paragraphs.length > 1) {
    // 最后一段通常还在流式生成，取它前一个完整段落。
    source = paragraphs[paragraphs.length - 2]
  }
  const first = source.split('\n').map((line) => line.trim()).find(Boolean) || text.split('\n')[0] || ''
  const summary = first.replaceAll('**', '').replace(/\s+/g, ' ').trim()
  return summary.length > 160 ? `${summary.slice(0, 157)}…` : summary
}
/** 折叠态单行摘要：优先输出，其次输入/路径/错误；压缩换行与连续空白为单个空格（不换行、无多余空格） */
/**
 * 搜索 / 查找类工具的一行摘要：**关键词 + 命中数**。
 * 标准模式下卡片折叠着，只写「找到 N 处匹配」看不出在搜什么，这里把 query / pattern 一并带上。
 */
const toolSearchSummary = (unit: any): string => {
  const n = String(unit?.description || '')
  if (n !== 'search_files' && n !== 'glob') return ''
  const isZh = store.locales == 'zh'
  const args = unit?.args
  const rawArg = (k: string): string => {
    if (typeof args === 'string') return extractStreamedJsonField(args, k)
    if (args && typeof args === 'object' && typeof args[k] === 'string') return String(args[k])
    return ''
  }
  const keyword = rawArg('query') || rawArg('pattern')
  const r = unit?.result
  const parts: string[] = []
  if (keyword) parts.push(`“${keyword}”`)
  if (unit?.status === 'running') {
    parts.push(isZh ? '搜索中…' : 'searching…')
    return parts.join(' ')
  }
  if (unit?.status === 'error') {
    parts.push(isZh ? '失败' : 'failed')
    return parts.join(' ')
  }
  if (n === 'glob') {
    const found = Array.isArray(r?.files) ? r.files.length : 0
    parts.push(isZh ? `找到 ${found} 个文件` : `${found} files`)
  } else {
    const files = typeof r?.files === 'number' ? r.files : 0
    const hits = typeof r?.totalHits === 'number' ? r.totalHits : (Array.isArray(r?.results) ? r.results.length : 0)
    if (files) parts.push(isZh ? `${files} 个文件` : `${files} files`)
    parts.push(isZh ? `${hits} 处匹配` : `${hits} matches`)
  }
  return parts.join(' · ')
}

const getToolCollapsedText = (unit: any): string => {
  if (!unit) return ''
  // 搜索 / 查找：摘要里给出关键词 + 命中数（标准模式下不展开也能看明白）
  const searchSummary = toolSearchSummary(unit)
  if (searchSummary) return searchSummary.replace(/\s+/g, ' ').trim()
  // 编辑类工具：优先显示 `路径 +N -M`（对齐 pi 的 edit 摘要）
  const diffSummary = editDiffSummary(unit)
  if (diffSummary) return diffSummary.replace(/\s+/g, ' ').trim()
  let text = unitResultText(unit) || ''
  if (!String(text).trim() && unit.error) text = unit.error
  // 编辑类工具运行中：显示「已生成 N 字 · M 处替换」，而不是原始 JSON 片段
  if (!String(text).trim()) {
    const editProgress = unitEditProgress(unit)
    if (editProgress) text = editProgress
  }
  if (!String(text).trim()) {
    if (unit.description === 'write_file') {
      // 折叠态同时给出「写到哪」和「写了多少」：只显示路径时，用户仍然看不出模型是否在推进
      text = [getWriteFilePath(unit), unitWriteProgress(unit)].filter(Boolean).join(' · ')
    } else {
      text = unitArgsText(unit) || ''
    }
  }
  return String(text).replace(/\s+/g, ' ').trim()
}

/**
 * 执行单元按发生时间排序（思考 / 服务端搜索 / 工具调用按真实时间穿插展示）。
 * 使用 startTime 稳定排序；无 startTime 的旧数据保持原顺序。
 */
/** 字节数/字符数的紧凑标签（写文件后缀用；对齐 DSH 行尾的 NKB） */
const sizeLabel = (chars: number): string => {
  const v = Number(chars) || 0
  if (v <= 0) return ''
  if (v < 1024) return `${Math.floor(v)}B`
  const kb = v / 1024
  return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1)}KB`
}

/** 行尾后缀：写文件大小 / 编辑差异统计（失败与停止不显示，避免噪音） */
const unitSuffix = (unit: any): string => {
  if (!unit || unit.status === 'error') return ''
  const n = String(unit.description || '')
  if (isStepEditTool(n)) {
    const files = editDiffAllFiles(unit).filter((f: any) => !!f?.stats)
    if (!files.length) return ''
    const added = files.reduce((a: number, f: any) => a + (f.stats.added || 0), 0)
    const removed = files.reduce((a: number, f: any) => a + (f.stats.removed || 0), 0)
    return `+${added} -${removed}`
  }
  if (n === 'write_file') return sizeLabel(getWriteFileChars(unit))
  return ''
}

/** 单步耗时：跑完后显示（1.2s / 340ms）；引导不是"执行"，不显示耗时 */
const unitDuration = (unit: any): string => {
  if (unit?.stepType === 'guidance') return ''
  const start = Number(unit?.startTime) || 0
  const end = Number(unit?.endTime) || 0
  if (!start || !end || end < start) return ''
  const ms = end - start
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`
}

/** 有「退出状态」的工具：只有它们用中性胶囊（对齐 DSH：其它错误仍用错误色图标） */
const EXIT_PILL_TOOLS = new Set(['shell', 'run_code'])

/** 异常胶囊文案：exit N / 信号 / 超时；正常与运行中返回空（不显示胶囊） */
const unitExitPill = (unit: any): string => {
  if (!unit || !EXIT_PILL_TOOLS.has(String(unit.description || ''))) return ''
  if (unit.status === 'running') return ''
  const r = unit?.result
  if (!r || typeof r !== 'object') return ''
  if (r.timedOut) return store.locales === 'zh' ? '超时' : 'timed out'
  if (r.signal) return String(r.signal)
  const code = typeof r.exitCode === 'number' ? r.exitCode : undefined
  if (code !== undefined) return code === 0 ? '' : `exit ${code}`
  if (r.success === false) return store.locales === 'zh' ? '未正常退出' : 'no exit code'
  return ''
}

const unitExitPillTitle = (unit: any): string => {
  const r = unit?.result || {}
  const isZh = store.locales === 'zh'
  if (r?.timedOut) return isZh ? '执行超时，进程树已被终止' : 'Timed out; the process tree was killed'
  if (r?.signal) return isZh ? `被信号 ${r.signal} 终止` : `Killed by signal ${r.signal}`
  if (typeof r?.exitCode === 'number') return isZh ? `退出码 ${r.exitCode}（非零表示命令自身报告失败）` : `Exit code ${r.exitCode}`
  return isZh ? '没有拿到退出码（可能被中断）' : 'No exit code recorded'
}

/** 可点链接：网页抓取的 URL（与搜索结果一致，走外部浏览器） */
const unitOpenUrl = (unit: any): string => {
  if (String(unit?.description || '') !== 'web_fetch') return ''
  const url = unit?.result?.url || unit?.args?.url
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : ''
}

const sortedExecutionUnits = (units: any[] | undefined): any[] => {
  if (!units || units.length <= 1) return units || []
  return [...units].sort((a, b) => {
    const ta = a?.startTime || 0
    const tb = b?.startTime || 0
    if (ta && tb && ta !== tb) return ta - tb
    // 同时间戳：按 id 序号（reasoning-tl-N / server-search-q-N 等，N 递增即创建序）
    const na = Number(String(a?.id || '').match(/(\d+)$/)?.[1] || 0)
    const nb = Number(String(b?.id || '').match(/(\d+)$/)?.[1] || 0)
    if (na || nb) return na - nb
    return 0
  })
}

/** 全部标记完成 */
const markAllTodosDone = () => {
  const chat = currentChat.value
  if (!chat?.agentTodos) return
  chat.agentTodos.forEach(t => { t.status = 'done' })
  saveChats()
}

/** 清空任务清单 */
const clearAgentTodos = () => {
  const chat = currentChat.value
  if (!chat) return
  chat.agentTodos = []
  saveChats()
}

const planReviewFeedback = ref('')
watch(
  () => currentChat.value?.pendingPlanReview?.reviewId,
  () => { planReviewFeedback.value = '' },
)

const answerPlanReview = async (verdict: 'approve' | 'keep' | 'dismiss') => {
  const chat = currentChat.value
  const review = chat?.pendingPlanReview
  if (!chat || !review) return
  const sessionId = String(review.sessionId || chat.agentSessionId || '')
  const feedback = planReviewFeedback.value.trim()
  try {
    await agentBridge.answer(
      sessionId,
      review.reviewId,
      verdict,
      verdict === 'keep' && feedback ? [{ id: 'feedback', selected: [], custom: feedback }] : undefined,
    )
  } catch (e: any) {
    // 会话已结束：把裁决留给下一轮（与旧弹窗的补记语义一致），而不是把用户卡在评审上
    chat.planDecision = { verdict, feedback: feedback || undefined, plan: review.plan }
  }
  if (chat.pendingPlanReview?.reviewId === review.reviewId) chat.pendingPlanReview = null
  planReviewFeedback.value = ''
  saveChats()
}

const togglePlanMode = async () => {
  const chat = currentChat.value
  if (!chat) return
  const sessionId = String(chat.agentSessionId || '')
  if (!sessionId) {
    ElMessage.warning(store.locales == 'zh' ? '当前会话还没有智能体会话' : 'No agent session is active')
    return
  }
  try {
    const enabled = await agentBridge.setPlanMode(sessionId, !chat.agentPlanMode)
    chat.agentPlanMode = enabled
    saveChats()
  } catch (e: any) {
    ElMessage.error(e?.message || String(e))
  }
}

const setGoalState = async (status: 'active' | 'paused' | 'completed') => {
  const chat = currentChat.value
  if (!chat) return
  const goal = chat.agentGoal
  const sessionId = String(chat.agentSessionId || '')
  if (!sessionId) {
    ElMessage.warning(store.locales == 'zh' ? '当前会话没有可更新的智能体目标' : 'No agent goal session is active')
    return
  }
  try {
    const patch: Record<string, unknown> = { status }
    // 人工恢复是唯一重新 arm 的入口；同时带 revision 做 CAS，避免覆盖另一窗口的修改。
    if (status === 'active') patch.armed = true
    if (goal?.revision !== undefined) patch.revision = goal.revision
    if (status === 'active' && goal && goal.rounds >= goal.maxRounds) {
      patch.maxRounds = Math.min(256, goal.rounds + 1)
    }
    const next = await agentBridge.setGoal(sessionId, patch)
    chat.agentGoal = next
    saveChats()
  } catch (e: any) {
    ElMessage.error(e?.message || String(e))
  }
}

const setGoalMaxRounds = async (delta: number) => {
  const chat = currentChat.value
  const goal = chat?.agentGoal
  if (!chat || !goal) return
  const sessionId = String(chat.agentSessionId || '')
  if (!sessionId) return
  const maxRounds = Math.max(1, Math.min(256, goal.maxRounds + delta))
  if (maxRounds === goal.maxRounds) return
  try {
    const next = await agentBridge.setGoal(sessionId, {
      maxRounds,
      ...(goal.revision !== undefined ? { revision: goal.revision } : {}),
    })
    chat.agentGoal = next
    saveChats()
  } catch (e: any) {
    ElMessage.error(e?.message || String(e))
  }
}

const clearGoal = async () => {
  const chat = currentChat.value
  if (!chat) return
  const sessionId = String(chat.agentSessionId || '')
  if (sessionId) {
    try { await agentBridge.setGoal(sessionId, null) } catch (e) { /* 会话可能已释放 */ }
  }
  chat.agentGoal = null
  saveChats()
}

/**
 * 聊天列表时间显示：刚刚 / X分钟前 / 今天HH:mm / 今年M月D日 / 往年YYYY年M月D日。
 * 显示口径与排序口径一致 —— 按创建时间排序时显示创建时间，其余（默认 / 自定义顺序）显示最后生成时间，
 * 否则按「最后生成时间」排好的列表里时间看起来是乱的。
 */
const getChatTimeText = (chat: Chat): string => {
  // 列表始终显示「最近更新」时间；手动排序只改变位置，不改变时间含义
  const t = chatLastGeneratedAt(chat) || chat.createdAt || Date.now()
  const now = Date.now()
  const diff = now - t
  if (diff < 60 * 1000) {
    return store.locales === 'zh' ? '刚刚' : 'just now'
  }
  if (diff < 60 * 60 * 1000) {
    return store.locales === 'zh' ? `${Math.floor(diff / 60000)}分钟前` : `${Math.floor(diff / 60000)}m ago`
  }
  const date = new Date(t)
  const today = new Date()
  const isToday = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate()
  if (isToday) {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  }
  if (date.getFullYear() === today.getFullYear()) {
    return store.locales === 'zh' ? `${date.getMonth() + 1}月${date.getDate()}日` : `${date.getMonth() + 1}/${date.getDate()}`
  }
  return store.locales === 'zh' ? `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日` : `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`
}

const unitDisplayModes = ref<Map<string | number, 'single' | 'all'>>(new Map())

// 获取单元的显示模式
const getUnitDisplayMode = (unitId: string | number): 'single' | 'all' => {
  return unitDisplayModes.value.get(unitId) || 'single'
}

// 切换单元的显示模式
const toggleUnitDisplayMode = (unitId: string | number) => {
  const current = getUnitDisplayMode(unitId)
  unitDisplayModes.value.set(unitId, current === 'single' ? 'all' : 'single')
  
  // 如果是展开模式，滚动到该单元
  if (current === 'single') {
    nextTick(() => {
      // 找到对应的单元元素并滚动到可见位置
      const unitElement = document.querySelector(`[data-unit-id="${unitId}"]`)
      if (unitElement) {
        unitElement.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      }
    })
  }
}

// 当新单元创建时，默认设置为单行模式
// 在 onStepStart 或 onStream 中调用
const initUnitDisplayMode = (unitId: string | number) => {
  if (!unitDisplayModes.value.has(unitId)) {
    unitDisplayModes.value.set(unitId, 'single')
  }
}

// 在流式更新时，自动滚动到最新内容
const scrollDetailsContentToBottom = (element: HTMLElement) => {
  if (!element) return
  // 只在展开模式下自动滚动
  const unitId = element.closest('[data-unit-id]')?.getAttribute('data-unit-id')
  if (unitId && getUnitDisplayMode(unitId) === 'all') {
    element.scrollTop = element.scrollHeight
  }
}
</script>

<style scoped>
/* 样式保持不变，与原代码相同 */

.ai-chat-container {
  display: flex;
  height: 100%;
  background-color: var(--backgroundColor);
  position: relative;
  /* 聊天列表侧栏展开宽度（窄屏在媒体查询里改这个变量） */
  --chat-sidebar-w: 220px;
  /* 顶部三条栏统一行高：侧栏工具栏（搜索 / 新建）/ 聊天头部（标题 / 模型）/ 右侧栏标签条 */
  --topbar-h: 40px;
}

/* ====== 拖入文件提示 ====== */
.drop-files-hint {
  position: absolute;
  inset: 0;
  z-index: 3000;
  pointer-events: none; /* 不拦截拖放事件本身（dragover/drop 仍落在容器上） */
  display: flex;
  align-items: center;
  justify-content: center;
  background: color-mix(in srgb, var(--backgroundColor) 78%, transparent);
  border: 2px dashed var(--fontActiveColor);
  border-radius: 8px;
}
.drop-files-hint-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 18px 26px;
  border-radius: 10px;
  background: var(--menuColor);
  border: 1px solid var(--borderColor);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.25);
  font-size: 13px;
  color: var(--fontColor);
}
.drop-files-hint-card i { font-size: 26px; color: var(--fontActiveColor); }
.drop-files-hint-sub { font-size: 11px; opacity: 0.65; text-align: center; }

/* ====== 工作区选择（输入框左下角）：与模式胶囊同一套观感 ====== */
.workspace-select-wrap {
  position: relative;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
}
.workspace-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 190px;
  height: 29px;
  padding: 0 8px;
  box-sizing: border-box;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  background: var(--menuColor);
  color: var(--fontColor);
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  flex-shrink: 0;
  transition: all 0.15s ease;
}
.workspace-chip:hover { border-color: var(--fontActiveColor); color: var(--fontActiveColor); }
.workspace-chip.empty { color: var(--borderColor); font-style: italic; }
.workspace-chip i { font-size: 11px; flex-shrink: 0; }
.workspace-chip-name { overflow: hidden; text-overflow: ellipsis; }
.workspace-chip-caret { font-size: 10px; opacity: 0.6; }
/* ====== 输入区下拉：统一 chip（保持左侧原有观感）+ 统一面板 ======
   工作区 / 对话模式 / 检索策略 / 集群运行方式 / 关联项 / 模型共用同一套外壳与行样式；
   窄窗口（<=560px）下 chip 收成图标，点击仍弹出同一套面板。 */
.input-controls .composer-chip {
  flex-shrink: 0;
  user-select: none;
  /* 统一 29px：mode-linked-chip 未设 box-sizing，与工作区 chip 并排时会高 2px */
  box-sizing: border-box;
  height: 29px;
}
/* 召回数量：输入区 chip（从聊天头部的滑块移下来） */
.kb-topk-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0 8px;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  background-color: var(--menuColor);
  font-size: 11px;
  color: var(--fontColor);
  cursor: default;
}
.kb-topk-chip i { font-size: 11px; flex-shrink: 0; }
.kb-topk-chip .composer-chip-label { font-size: 11px; }
.kb-topk-input {
  width: 22px;
  height: 100%;
  margin: 0;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--fontColor);
  font-size: 11px;
  font-weight: 600;
  text-align: center;
  outline: none;
  appearance: textfield;
  -moz-appearance: textfield;
}
.kb-topk-input::-webkit-inner-spin-button,
.kb-topk-input::-webkit-outer-spin-button {
  -webkit-appearance: none;
  margin: 0;
}
.kb-topk-input:disabled { opacity: .55; }
.input-controls .composer-chip .composer-chip-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.input-controls .composer-chip .composer-chip-caret {
  flex-shrink: 0;
  font-size: 10px;
  opacity: 0.6;
}
.input-controls .composer-chip.active {
  border-color: var(--fontActiveColor);
  color: var(--fontActiveColor);
}
.input-controls .composer-chip.disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
/* 上传附件：与工作区 / 模式 / 模型等 chip 同款图标控件（29x29、同边框、同底色、同悬停反馈） */
.input-controls .button.composer-icon-btn {
  width: 29px;
  height: 29px;
  padding: 0;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  background-color: var(--menuColor);
  font-size: 12px;
  box-sizing: border-box;
}
.input-controls .button.composer-icon-btn:hover:not(.send-disabled):not(.disabled) {
  background-color: var(--menuColor);
  border-color: var(--fontActiveColor);
  color: var(--fontActiveColor);
}
/* 输入卡片可用宽度不足时：所有 chip 收成图标（只留图标 + 完整 title 提示），点击仍弹出同一套面板。
   用容器查询而不是窗口媒体查询：右侧栏展开 / 拖宽会让输入卡片变窄而窗口宽度不变。 */
/* 由脚本按「实际需要宽度」加类：只有真的容不下文字时才收成图标，
   不按固定容器阈值误判（右侧发送 / 执行按钮也要计入）。 */
.input-controls.controls-icon-only {
  flex-wrap: nowrap;
}
.input-controls.controls-icon-only .composer-chip {
  width: 29px;
  padding: 0;
  justify-content: center;
  gap: 0;
}
.input-controls.controls-icon-only .composer-chip .composer-chip-label,
.input-controls.controls-icon-only .composer-chip .composer-chip-caret {
  display: none;
}
.input-controls.controls-icon-only .composer-chip i {
  font-size: 12px;
}
.input-controls.controls-icon-only .composer-panel {
  min-width: 200px;
  max-width: 88vw;
}

/* 面板外壳：输入区所有下拉面板统一用这一套（圆角 / 阴影 / 内边距 / 行高完全一致） */
.composer-panel {
  position: absolute;
  left: 0;
  bottom: calc(100% + 6px);
  z-index: 1000;
  min-width: 220px;
  max-width: min(420px, 92vw);
  max-height: 340px;
  overflow-y: auto;
  padding: 5px;
  box-sizing: border-box;
  border: 1px solid var(--borderColor);
  border-radius: 8px;
  background: var(--menuColor);
  box-shadow: 0 -4px 20px rgba(0, 0, 0, 0.16);
}
/* 面板行：图标 + 名称 + （可选）右侧勾选；各面板共用 */
.composer-panel-item {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 8px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 12px;
  color: var(--fontColor);
  white-space: nowrap;
  min-width: 0;
}
.composer-panel-item > i:first-child {
  flex-shrink: 0;
  color: var(--fontActiveColor);
}
.composer-panel-item:hover {
  background: color-mix(in srgb, var(--fontActiveColor) 10%, transparent);
}
.composer-panel-item.active {
  background: color-mix(in srgb, var(--fontActiveColor) 15%, transparent);
  color: var(--fontActiveColor);
}
.composer-panel-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.composer-panel-check {
  flex-shrink: 0;
  margin-left: auto;
  font-size: 11px;
  color: var(--fontActiveColor);
}
/* 面板顶部搜索行（智能体 / 集群成员；与模型面板的搜索框同一套观感） */
.composer-panel-search {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  margin-bottom: 5px;
  border: 1px solid var(--borderColor);
  border-radius: 6px;
  flex-shrink: 0;
}
.composer-panel-search-icon {
  flex-shrink: 0;
  font-size: 10px;
  opacity: 0.55;
}
.composer-panel-search-input {
  flex: 1;
  min-width: 0;
  height: 20px;
  padding: 0;
  margin: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--fontColor);
  font-size: 11px;
}
.composer-panel-search-input::placeholder {
  color: color-mix(in srgb, var(--fontColor) 45%, transparent);
}
.composer-panel-search-clear {
  flex-shrink: 0;
  font-size: 10px;
  opacity: 0.5;
  cursor: pointer;
}
.composer-panel-search-clear:hover {
  opacity: 0.9;
}

.permission-select-wrap {
  position: relative;
  display: flex;
  align-items: center;
}
.input-controls .permission-chip.permission-danger {
  border-color: color-mix(in srgb, #e67e22 60%, var(--borderColor));
  color: #d35400;
}
.permission-picker {
  min-width: 190px;
  width: 210px;
  max-width: min(260px, 92vw);
}
.permission-option {
  padding: 6px 8px;
}

.workspace-picker {
  min-width: 240px;
  max-width: 420px;
}
.workspace-picker-item {
  min-width: 0;
}
.workspace-picker-name { flex-shrink: 0; }
.workspace-picker-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  opacity: 0.5;
}
.workspace-picker-remove { opacity: 0; font-size: 11px; padding: 2px; }
.workspace-picker-item:hover .workspace-picker-remove { opacity: 0.6; }
.workspace-picker-remove:hover { opacity: 1 !important; color: #e81123; }

/* ====== 右侧栏开关（chat-header 最右侧）：与左侧 fa-bars 开关完全同一套样式（无边框、无盒底，
   只有悬停底色与图标本身） ====== */
.dock-toggle-btn {
  margin: 0 0 0 2px;
  padding: 0;
  width: 26px;
  height: 26px;
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  background-color: transparent;
  color: var(--fontColor);
  font-size: 13px;
  border-radius: 6px;
  cursor: pointer;
  -webkit-app-region: no-drag;
  transition: background-color .15s ease, color .15s ease;
  /* 头部是横向滚动容器：贴右 + sticky，保证窗口再窄、元素再多也点得到这个开关。
     底色跟随头部背景（不透明），滚动时压在下面经过的内容之上不糊。 */
  margin-left: auto;
  position: sticky;
  right: 0;
  z-index: 2;
  background-color: var(--backgroundColor);
}
.dock-toggle-btn:hover {
  background-color: var(--menuActiveColor);
  color: var(--fontActiveColor);
}
.dock-toggle-btn.active {
  color: var(--fontActiveColor);
  background-color: var(--menuActiveColor);
}

/* ====== 分支图面板 - D3 树状图（作为右侧栏的 branch 标签内容） ====== */
.branch-tree-wrap {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  position: relative;
  overflow: hidden;
}

/* D3 树容器 */
.d3-tree-container {
  flex: 1;
  width: 100%;
  height: 100%;
  min-height: 0;
}

.d3-tree-container svg {
  display: block;
}

/* 侧边栏样式 */
.chat-sidebar {
  width: var(--chat-sidebar-w);
  border-right: 1px solid var(--borderColor);
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  overflow: hidden;
  /* 展开 / 收缩动画：宽度滑动（内容定宽，过程中不重排，整块随侧栏滑出） */
  transition: width .22s cubic-bezier(.22, .61, .36, 1), border-right-color .22s ease;
}

.chat-sidebar.collapsed {
  width: 0;
  border-right-width: 0;
  border-right-color: transparent;
}

/* 侧栏内容定宽：宽度动画时内容不重排；
   border-box 保证「内容宽 = 侧栏宽」（否则 padding 会让内容比侧栏宽 10px、右侧被裁掉） */
.chat-sidebar > .chat-toolbar,
.chat-sidebar > .chat-list {
  box-sizing: border-box;
  width: var(--chat-sidebar-w);
  flex-shrink: 0;
}

/* 顶部三条栏同一行高（--topbar-h，定义在 .ai-chat-container 上）：
   侧栏工具栏（搜索 + 新建聊天）/ 聊天头部（标题 + 模型）/ 右侧栏标签条 —— 三条对齐才协调 */
.chat-toolbar {
  display: flex;
  align-items: center;
  gap: 4px;
  box-sizing: border-box;
  height: var(--topbar-h);
  padding: 0 5px;
  border-bottom: 1px solid var(--borderColor);
  flex-shrink: 0;
}

.chat-search-toggle {
  flex: 1;
  min-width: 0;
  /* 高度与右侧聊天标题输入框 / 下拉框一致（30px） */
  height: 30px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  cursor: pointer;
  color: var(--fontColor);
  background-color: var(--backgroundColor);
  font-size: 12px;
  transition: all 0.15s ease;
}
.chat-search-toggle:hover {
  background-color: var(--menuActiveColor);
  color: var(--fontActiveColor);
}

.chat-search-box {
  flex: 1;
  min-width: 0;
  /* 高度与右侧聊天标题输入框 / 下拉框一致（30px） */
  height: 30px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 6px;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  background-color: var(--backgroundColor);
  color: var(--borderColor);
  font-size: 12px;
}
.chat-search-box > i {
  flex-shrink: 0;
  font-size: 12px;
}
.chat-search-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--fontColor);
  font-size: 12px;
}
.chat-search-clear {
  flex-shrink: 0;
  cursor: pointer;
  font-size: 12px;
  color: var(--borderColor);
}
.chat-search-clear:hover {
  color: var(--fontActiveColor);
}

.chat-new-btn {
  flex-shrink: 0;
  /* 高度与右侧聊天标题输入框 / 下拉框一致（30px） */
  width: 30px;
  height: 30px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  cursor: pointer;
  color: var(--fontColor);
  background-color: var(--backgroundColor);
  font-size: 12px;
  transition: all 0.15s ease;
}
.chat-new-btn:hover {
  background-color: var(--menuActiveColor);
  color: var(--fontActiveColor);
}

.button {
  margin: 0px;
  background-color: var(--backgroundColor);
}

.button.disabled {
  opacity: 0.5;
  cursor: not-allowed;
  pointer-events: none;
}

.button.send-disabled {
  cursor: not-allowed;
}

.chat-list {
  flex: 1;
  overflow-y: auto;
  padding: 5px;
}

.chat-item {
  display: flex;
  align-items: center;
  box-sizing: border-box;
  /* 与上方搜索/新建按钮、右侧标题框同高（30px） */
  min-height: 30px;
  padding: 4px 6px;
  margin-bottom: 4px;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  cursor: pointer;
  transition: all 0.2s ease;
  background-color: var(--backgroundColor);
  position: relative;
}

.chat-item:hover {
  background-color: var(--menuActiveColor);
}

/* 聊天列表拖拽排序（整行可拖拽，无拖动图标） */
.chat-item-body {
  flex: 1;
  min-width: 0;
}
.chat-item-ghost {
  opacity: 0.4;
}
/* 顺序 / 分组两种排列共用一份行模板：拖动幽灵类落在行外层包装上 */
.chat-item-ghost > .chat-item {
  opacity: 0.4;
}

/* 按工作区分组时的分组头（文件夹名 + 该组条数；完整路径在 title 上） */
.chat-group-head {
  display: flex;
  align-items: center;
  gap: 6px;
  box-sizing: border-box;
  /* 与会话行同高（.chat-item 的 min-height 30px + padding 4px 6px + margin 4px） */
  min-height: 30px;
  padding: 4px 6px;
  margin-bottom: 4px;
  font-size: 11px;
  color: var(--fontColor);
  opacity: 0.72;
  user-select: none;
  cursor: pointer;
  border-radius: 4px;
}
.chat-group-head:hover { opacity: 1; background: var(--menuColor); }
.chat-group-head.collapsed { opacity: 0.85; }
.chat-group-head > i { font-size: 11px; color: #f0b429; flex-shrink: 0; }
.chat-group-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 分组头右侧运行计数：只在该组有会话正在生成时出现 */
.chat-group-running {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 0 5px;
  height: 15px;
  border-radius: 7px;
  font-size: 10px;
  line-height: 1;
  color: var(--fontActiveColor);
  background: color-mix(in srgb, var(--fontActiveColor) 12%, transparent);
}
.chat-group-running i { font-size: 9px; }
/* 分组头右侧的新建按钮：与条数同一行，悬停高亮；点击只在本工作区下开新对话 */
.chat-group-add {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: 3px;
  cursor: pointer;
  opacity: 0.75;
  transition: opacity .15s, background-color .15s, color .15s;
}
.chat-group-add:hover {
  opacity: 1;
  color: var(--fontActiveColor);
  background-color: var(--menuActiveColor);
}

.chat-item.active {
  border-color: var(--fontActiveColor);
  background-color: var(--menuColor);
}

.chat-item.generating {
  border-color: var(--fontActiveColor);
  animation: pulse-border 2s infinite;
}

.chat-item.has-background-execution {
  border-color: rgba(255, 165, 0, 0.5);
  background-color: rgba(255, 165, 0, 0.05);
  animation: pulse-orange 2s infinite;
}

@keyframes pulse-orange {
  0% { border-color: rgba(255, 165, 0, 0.5); }
  50% { border-color: rgba(255, 165, 0, 0.2); }
  100% { border-color: rgba(255, 165, 0, 0.5); }
}

@keyframes pulse-border {
  0% { border-color: var(--fontActiveColor); }
  50% { border-color: rgba(var(--fontActiveColor-rgb), 0.3); }
  100% { border-color: var(--fontActiveColor); }
}

.chat-item-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  width: 100%;
  position: relative;
}

.chat-title {
  font-weight: bold;
  font-size: 12px;
  color: var(--fontColor);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
  min-width: 0;
  padding-right: 4px; /* 与右侧时间之间保留少量间距，尽可能多地显示标题 */
}

/* 已归档：整行变淡（唯一线索就是颜色；右键可取消归档） */
.chat-item.archived {
  opacity: .5;
}

.chat-item-right {
  display: flex;
  align-items: center;
  gap: 4px;
  position: absolute;
  right: 0px;
  /* 垂直居中：行高变化后时间/删除按钮不会贴到项的上边 */
  top: 50%;
  transform: translateY(-50%);
  z-index: 1;
}

/* 模式图标样式 */
.mode-icon {
  font-size: 10px;
  color: var(--fontColor);
  opacity: 0.7;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px; /* 固定宽度，保证不同图标占位一致 */
  flex-shrink: 0; /* 防止图标被压缩 */
  margin-right: 3px;
}

.chat-item.chat-retrieval .mode-icon {
  color: #f39c12;
}

.chat-item.chat-workflow .mode-icon {
  color: #3498db;
}

.chat-item.chat-skill .mode-icon {
  color: #9b59b6;
}

.chat-item.chat-agent .mode-icon {
  color: #16a085;
}

/* 智能体模式（agent2）：mode-icon 使用技能紫色 rgb(155, 89, 182)，与原版一致 */
.chat-item.chat-agent2 .mode-icon {
  color: #9b59b6;
}

/* 集群模式（swarm）：多智能体协作，使用青蓝色区分 */
.chat-item.chat-swarm .mode-icon {
  color: #2d8cf0;
}

/* Agent 预设选择浮层（外壳 / 行样式由 .composer-panel 统一提供，这里只调尺寸） */
.agent-preset-picker {
  min-width: 220px;
  max-width: 260px;
  max-height: 280px;
}
/* 集群成员浮层：失效引用（预设已删/改名）提示行 */
.preset-picker-item.swarm-missing {
  color: #e6a23c;
}
/* 集群成员浮层：比单纯预设列表内容多（成员 + 总结 + 管理预设），放宽高度与宽度 */
.agent-preset-picker.swarm-picker {
  min-width: 240px;
  max-width: 300px;
  max-height: 340px;
}
/* 集群成员浮层：名称自适应 + 勾选序号徽标（发言顺序） */
.swarm-picker-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.swarm-picker-order {
  flex-shrink: 0;
  min-width: 16px;
  height: 16px;
  line-height: 16px;
  padding: 0 4px;
  border-radius: 8px;
  font-size: 10px;
  text-align: center;
  color: var(--backgroundColor);
  background: #2d8cf0;
}
.preset-picker-empty {
  padding: 8px;
  font-size: 11px;
  color: var(--borderColor);
  text-align: center;
}

/* 浏览器模式：共享知识库 / 上传 选择浮层（外壳 / 行样式由 .composer-panel 统一提供） */
.shared-kb-picker {
  min-width: 240px;
  max-width: 300px;
  max-height: 260px;
  z-index: 1001;
}
.shared-kb-divider {
  height: 1px;
  background: var(--borderColor);
  margin: 4px 0;
}
.shared-kb-title {
  padding: 4px 8px 2px;
  font-size: 10px;
  color: var(--borderColor);
  white-space: nowrap;
}
.shared-kb-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 对话模式下拉框 */
.mode-select-wrap {
  position: relative;
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.mode-select {
  flex: 0 0 auto;
  width: 108px;
  height: 31px;
  padding: 0 4px;
  margin: 0;
  font-size: 12px;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  background-color: var(--backgroundColor);
  color: var(--fontColor);
  cursor: pointer;
}

.mode-select:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* 知识库检索策略选择：样式与 mode-select 统一，仅宽度不同 */
.strategy-select {
  width: 96px;
}

/* 集群运行方式下拉：与成员 chip 相邻（cluster 设置组），标签为短名，宽度够「全员响应」 */
.swarm-mode-select {
  width: 104px;
}

/* 已关联项标签（点击重新选择） */
.mode-linked-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 80px;
  height: 29px;
  padding: 0 8px;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  font-size: 11px;
  color: var(--fontColor);
  background-color: var(--menuColor);
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  flex-shrink: 0;
  transition: all 0.15s ease;
}

.mode-linked-chip:hover {
  border-color: var(--fontActiveColor);
  color: var(--fontActiveColor);
}

.mode-linked-chip i {
  font-size: 11px;
  flex-shrink: 0;
}

.mode-linked-chip.empty {
  color: var(--borderColor);
  font-style: italic;
}

.mode-linked-chip.error {
  border-color: rgba(231, 76, 60, 0.5);
  color: #e74c3c;
}

/* 智能体预设名按内容自适应：80px 会把「普通模式」截成「通用智…」。
   仍保留上限，避免超长自建预设把整行工具条挤爆。 */
.mode-linked-chip.agent-linked-chip {
  max-width: min(220px, 42vw);
}
.mode-linked-chip.agent-linked-chip .mode-linked-name {
  max-width: 180px;
}

.mode-linked-name {
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 浏览器模式：知识库文件清除按钮 */
.kb-clear-chip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  margin-left: 2px;
  border: 1px solid var(--borderColor);
  border-radius: 50%;
  font-size: 10px;
  color: var(--fontColor);
  background-color: var(--menuColor);
  cursor: pointer;
  flex-shrink: 0;
  transition: all 0.15s ease;
}
.kb-clear-chip:hover {
  border-color: #e74c3c;
  color: #e74c3c;
}

.execution-indicator {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-right: 2px;
  color: var(--fontActiveColor);
}

.execution-indicator i {
  font-size: 12px;
  animation: spin 2s infinite linear;
}

@keyframes spin {
  0% { transform: rotate(0deg); }
  100% { transform: rotate(359deg); }
}

.chat-time {
  flex-shrink: 0;
  font-size: 10px;
  color: var(--borderColor);
  white-space: nowrap;
  margin-left: 6px;
}

/* 悬浮（或右侧有生成/后台执行指示器）时隐藏时间，让删除按钮/指示器占据最右侧 */
.chat-item:hover .chat-time,
.chat-item.generating .chat-time,
.chat-item.has-background-execution .chat-time {
  display: none;
}

/* 主聊天区域 */
.chat-main {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 210px;
  position: relative;
}

/* 自动化任务占位：替换消息导航右侧的面板（对话 + 右侧栏），左侧聊天列表保留 */
.schedule-host { padding: 0; border: 0; }
.schedule-host > * { flex: 1 1 auto; min-height: 0; }

/* 右侧栏开合动画（与左侧聊天列表 .chat-sidebar 同一套宽度滑动）：
   wrapper 负责宽度过渡，ChatDock 内容保持自身宽度，动画过程中不重排内容。 */
.chat-dock-wrap {
  flex-shrink: 0;
  height: 100%;
  min-width: 0;
  /* 平时允许拖动热区伸出左侧 8px（位于原生 Office 视图之外）；仅开合动画期间裁切。 */
  overflow: visible;
}
.chat-dock-wrap.narrow {
  /* 窄屏右侧栏是 fixed 整屏二级界面，wrapper 不占布局宽度 */
  width: 0 !important;
  flex: 0 0 0;
  overflow: visible;
}
.dock-slide-enter-active,
.dock-slide-leave-active {
  transition: width .22s cubic-bezier(.22, .61, .36, 1), opacity .18s ease;
  overflow: hidden;
}
.chat-dock-wrap.dock-slide-enter-active,
.chat-dock-wrap.dock-slide-leave-active {
  overflow: hidden;
}
.dock-slide-enter-from,
.dock-slide-leave-to {
  width: 0 !important;
  opacity: 0;
}

.chat-header {
  padding: 1px 5px;
  border-bottom: 1px solid var(--borderColor);
  display: flex;
  align-items: center;
  flex-shrink: 0;
  container-type: inline-size;
  container-name: chat-header;
  box-sizing: border-box;
  /* 与侧栏工具栏 / 右侧栏标签条同一行高（--topbar-h） */
  height: var(--topbar-h);
  width: calc(100%);
  overflow-x: auto;
  overflow-y: hidden;
  white-space: nowrap;
  -webkit-overflow-scrolling: touch;
  gap: 5px;
  scrollbar-width: none;
  -ms-overflow-style: none;
}

.chat-header::-webkit-scrollbar {
  display: none;
}

/* 右上角运行信息（轮/步 · 对话消耗 token · 缓存命中 · 上下文环）：
   存在感做低——只留小图标 + 弱化文字，不做胶囊边框，避免抢聊天标题的视觉重量 */
.chat-header-stats {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}
/* 默认显示全部信息；只有头部宽度较窄时才折叠成单个统计图标（信息在 title 中）。 */
.chat-header-stats > .chat-stats-summary { display: none; }
@container chat-header (max-width: 500px) {
  .chat-header-stats { gap: 0; }
  .chat-header-stats > .chat-stat:not(.chat-stats-summary),
  .chat-header-stats > .context-usage { display: none; }
  .chat-header-stats > .chat-stats-summary { display: inline-flex; }
}
.chat-stat {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10px;
  line-height: 1;
  color: var(--fontColor);
  opacity: 0.55;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  cursor: default;
  user-select: none;
}
.chat-stat i {
  font-size: 9px;
  opacity: 0.85;
}
.chat-stat-progress,
.chat-stat-cache {
  opacity: 0.55;
}
/* 推理速度：比累计 token 稍显眼一点（它是"现在跑多快"，不是历史账） */
.chat-stat-speed {
  opacity: 0.7;
}
.chat-stat-speed i {
  color: var(--fontActiveColor);
}
.chat-stat:hover {
  opacity: 0.8;
}

/* 上下文占用圆环（chat-header 左侧）：比信息文字略小，弱化成状态点 */
.context-usage {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: default;
}
.context-ring {
  width: 16px;
  height: 16px;
}
.context-ring-bg {
  fill: none;
  stroke: var(--borderColor);
  stroke-width: 3;
}
.context-ring-val {
  fill: none;
  stroke-width: 3.5;
  stroke-linecap: round;
  transition: stroke-dasharray .3s ease, stroke .3s ease;
}

.chat-title-input {
  flex: 2;
  border: 0px;
  height: 30px;
  padding: 0 6px;
  margin: 0;
  background-color: var(--backgroundColor);
  min-width: 100px;
}

/* 集群「项目组」顶栏：标题与工作台页签同排，宽度不足时标题优先收缩（否则会盖住页签） */
.st-title .chat-title-input {
  flex: 1 1 auto;
  width: 0;
  min-width: 0;
}

/* 输入区左下角的模型选择芯片：外观与工作区 / 对话模式 / 已关联项同一套
   （基础样式来自 .mode-linked-chip：29px 高、同边框、同底色、同字号） */
.input-controls .model-chip {
  max-width: 200px;
  flex-shrink: 0;
}
.input-controls .model-chip .mode-linked-name {
  flex: 0 1 auto;
  min-width: 0;
}
.input-controls .model-chip-caret {
  flex-shrink: 0;
  font-size: 10px;
  opacity: 0.6;
}
.input-controls .model-chip.active {
  border-color: var(--fontActiveColor);
  color: var(--fontActiveColor);
}
.input-controls .model-chip.disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

/* 模型选择面板（teleport 到 body：fixed 定位，避免被 chat-header 的 overflow 裁剪）
   外壳视觉与输入区其它面板一致（.composer-panel 提供圆角 / 边框 / 阴影），这里是定位与高度覆盖 */
.model-picker-panel {
  position: fixed;
  bottom: auto;
  z-index: 1000;
  width: 240px;
  min-width: 0;
  max-width: min(420px, 92vw);
  max-height: 60vh;
  display: flex;
  flex-direction: column;
  background: var(--menuColor);
  border: 1px solid var(--borderColor);
  border-radius: 8px;
  box-shadow: 0 -4px 20px rgba(0, 0, 0, 0.16);
  overflow: hidden;
  padding: 5px;
  font-size: 12px;
  color: var(--fontColor);
}
/* 按钮在输入区（贴近窗口底部）：下方放不下面板时向上弹（top 取按钮上沿，用 -100% 上移） */
.model-picker-panel.above {
  transform: translateY(-100%);
}
/* 顶部搜索框（取代原来的「选择模型」标题）：与其它面板的行同宽、圆角内嵌 */
.model-picker-search {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  margin-bottom: 5px;
  border: 1px solid var(--borderColor);
  border-radius: 6px;
  flex-shrink: 0;
}
.model-picker-search-icon {
  flex-shrink: 0;
  font-size: 11px;
  opacity: 0.55;
}
.model-picker-search-input {
  flex: 1;
  min-width: 0;
  height: 22px;
  padding: 0 4px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--fontColor);
  font-size: 12px;
  outline: none;
  margin: 0px;
}
.model-picker-search-input::placeholder {
  color: color-mix(in srgb, var(--fontColor) 45%, transparent);
}
.model-picker-refresh {
  flex-shrink: 0;
  width: 16px;
  height: 16px;
  line-height: 16px;
  text-align: center;
  border-radius: 4px;
  cursor: pointer;
  /* 存在感做低：与搜索框里的图标同级，悬停才提亮 */
  color: var(--fontColor);
  font-size: 10px;
  opacity: 0.45;
}
.model-picker-refresh:hover {
  opacity: 0.85;
  background: color-mix(in srgb, var(--fontColor) 8%, transparent);
}
/* 思考强度：搜索框下方一条紧凑的「标签 + 分段按钮」，只占一行高度 */
.model-picker-effort {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  min-width: 0;
}
.model-picker-effort-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  font-size: 10px;
  color: color-mix(in srgb, var(--fontColor) 62%, transparent);
  white-space: nowrap;
}
.model-picker-effort-label i {
  font-size: 10px;
  opacity: 0.8;
}
.model-picker-effort-chips {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: 1;
  min-width: 0;
  padding: 2px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--fontColor) 6%, transparent);
}
.model-picker-effort-chip {
  flex: 1;
  min-width: 0;
  height: 20px;
  padding: 0 2px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: color-mix(in srgb, var(--fontColor) 72%, transparent);
  font-size: 10px;
  line-height: 20px;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: background-color .12s ease, color .12s ease;
}
.model-picker-effort-chip:hover {
  background: color-mix(in srgb, var(--fontColor) 10%, transparent);
  color: var(--fontColor);
}
.model-picker-effort-chip.active {
  background: var(--menuActiveColor);
  color: var(--fontActiveColor);
  font-weight: 600;
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--fontActiveColor) 45%, transparent);
}
/* 未选中「关闭」时把关闭档位压暗一点，避免一眼看成已启用 */
.model-picker-effort-chip.off {
  color: color-mix(in srgb, var(--fontColor) 45%, transparent);
}
.model-picker-effort-reset {
  flex-shrink: 0;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: color-mix(in srgb, var(--fontColor) 55%, transparent);
  font-size: 10px;
  cursor: pointer;
}
.model-picker-effort-reset:hover {
  background: color-mix(in srgb, var(--fontColor) 10%, transparent);
  color: var(--fontColor);
}
.model-picker-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0;
}
/* 来源分组标题（吸顶，长列表滚动时仍能看到自己属于哪个来源；点击 = 切到该来源并探测） */
.model-picker-group {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px 3px;
  font-size: 10px;
  color: color-mix(in srgb, var(--fontColor) 60%, transparent);
  white-space: nowrap;
  position: sticky;
  top: 0;
  background: var(--menuColor);
  z-index: 1;
  cursor: pointer;
  border-radius: 4px;
}
.model-picker-group:hover {
  background: color-mix(in srgb, var(--fontActiveColor) 8%, var(--menuColor));
}
.model-picker-group.current {
  color: var(--fontActiveColor);
}
.model-picker-group-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.model-picker-group-current {
  flex-shrink: 0;
  padding: 0 4px;
  border-radius: 3px;
  font-size: 9px;
  line-height: 14px;
  color: var(--fontActiveColor);
  background: color-mix(in srgb, var(--fontActiveColor) 14%, transparent);
}
.model-picker-group-count {
  flex-shrink: 0;
  min-width: 14px;
  height: 14px;
  line-height: 14px;
  padding: 0 4px;
  border-radius: 7px;
  text-align: center;
  font-size: 9px;
  background: color-mix(in srgb, var(--fontColor) 12%, transparent);
}
/* 来源下没有模型：与数量徽标同位置显示一行灰字 */
.model-picker-group-none {
  flex-shrink: 0;
  font-size: 9px;
  opacity: 0.7;
}
/* 底部「展开 N 个暂无模型的来源」 */
.model-picker-footer {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  margin-top: 2px;
  padding: 6px 8px;
  border-top: 1px solid var(--borderColor);
  font-size: 10px;
  color: color-mix(in srgb, var(--fontColor) 60%, transparent);
  cursor: pointer;
  white-space: nowrap;
}
.model-picker-footer:hover {
  color: var(--fontActiveColor);
  background: color-mix(in srgb, var(--fontActiveColor) 8%, transparent);
}
.model-picker-item {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 8px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
}
.model-picker-item-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* 搜索命中片段：只加色加粗，不加浏览器默认的黄底 */
.model-picker-item-name mark {
  background: transparent;
  color: var(--fontActiveColor);
  font-weight: 600;
}
.model-picker-item:hover {
  background: color-mix(in srgb, var(--fontActiveColor) 10%, transparent);
}
.model-picker-item.active {
  background: color-mix(in srgb, var(--fontActiveColor) 15%, transparent);
  color: var(--fontActiveColor);
}
.model-picker-item.active i {
  flex-shrink: 0;
  font-size: 11px;
}
.model-picker-group-empty {
  padding: 4px 8px 8px;
  font-size: 10px;
  line-height: 1.35;
  color: color-mix(in srgb, var(--fontColor) 55%, transparent);
  white-space: normal;
}
/* 「跟随默认」行：预设跟随默认时改回跟随全局 */
.model-picker-follow {
  color: var(--fontActiveColor);
}
.model-picker-follow i {
  flex-shrink: 0;
  width: 12px;
  text-align: center;
  font-size: 11px;
}
.model-picker-divider {
  height: 1px;
  background: var(--borderColor);
  margin: 4px 0;
}

/* 下拉列表项：也用正常背景色（否则展开的选项列表会跟着菜单底色） */
.mode-select option {
  background-color: var(--backgroundColor);
  color: var(--fontColor);
}

select {
  flex: 1;
  background-color: var(--backgroundColor);
}

/* 消息区域 */
.message-container {
  flex: 1;
  overflow-y: auto;
  /* 留白：左右不贴边，底部与下方输入卡片保留间距 */
  padding: 5px 5px 8px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-height: 0;
}
/* 集群「项目组」：顶栏与消息流自带内边距且需要贴边，容器不再留白（否则边界出现双份空隙） */
.message-container.is-team {
  padding: 0;
}

/* 聊天列表开关（fa-bars，chat-header 或项目组顶栏）：纯图标，不加按钮边框/底色 */
.sidebar-toggle-btn {
  margin: 0 2px 0 0;
  padding: 0;
  width: 26px;
  height: 26px;
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  background-color: transparent;
  color: var(--fontColor);
  font-size: 13px;
  border-radius: 6px;
  cursor: pointer;
  -webkit-app-region: no-drag;
  transition: background-color .15s ease, color .15s ease;
}
.sidebar-toggle-btn:hover {
  background-color: var(--menuActiveColor);
  color: var(--fontActiveColor);
}

/* 空聊天（还没有任何历史消息）：
   - 输入卡片用 transform 上移到剩余空间的垂直中部（位移量由 --composer-shift 提供）；
   - 卡片样式本身与有消息时完全相同（见 .input-container 基础规则），只是位置不同；
   - 卡片上方给出引导提示；
   - 发送第一条消息后 .empty-chat 移除 → 卡片平滑「往下」滑回贴底位置。 */
.chat-main.empty-chat .input-area {
  transform: translateY(calc(-1 * var(--composer-shift, 0px)));
}
/* 居中卡片不需要拖动高度（高度由内容决定） */
.chat-main.empty-chat .input-resize-handle {
  display: none;
}

/* 卡片内的配置行由 .input-controls 的基础对齐规则统一（空态与常规态一致，无需单列） */
/* 空聊天引导提示（与卡片同宽、居中对齐：宽度在 .empty-chat 分组规则里统一） */
.chat-main.empty-chat .empty-chat-hint {
  margin-bottom: 10px;
  text-align: center;
  user-select: none;
  animation: fadeIn .3s ease;
}
.chat-main.empty-chat .empty-chat-hint-title {
  font-size: 17px;
  font-weight: 600;
  color: var(--fontColor);
  margin-bottom: 4px;
}
.chat-main.empty-chat .empty-chat-hint-sub {
  font-size: 11px;
  line-height: 1.6;
  color: var(--fontColor);
  opacity: .6;
}

/* 集群模式：成员汇报与其它模式共用消息渲染，无需额外容器样式 */

.chat-window-more {
  display: flex;
  justify-content: center;
  padding: 6px 0 2px;
}

.chat-window-more-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 12px;
  border: 1px solid var(--borderColor);
  border-radius: 999px;
  background: transparent;
  color: var(--fontActiveColor);
  font-size: 11px;
  cursor: pointer;
}

.chat-window-more-btn:disabled { opacity: .6; cursor: default; }

.history-collapse-bar {
  display: flex;
  justify-content: center;
  padding: 2px 0 6px;
  flex: 0 0 auto;
}

.history-collapse-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 10px;
  border: 1px solid var(--borderColor);
  border-radius: 999px;
  background: transparent;
  color: var(--fontColor);
  opacity: .62;
  font-size: 11px;
  cursor: pointer;
}

.history-collapse-btn:hover {
  opacity: 1;
  border-color: var(--fontActiveColor);
  color: var(--fontActiveColor);
}

.history-collapse-btn span {
  color: var(--fontActiveColor);
}

.chat-loading-skeleton {
  margin: 10px 4px 16px;
  padding: 14px 16px;
  border: 1px solid var(--borderColor);
  border-radius: 8px;
  background: color-mix(in srgb, var(--fontColor) 3%, transparent);
}

.chat-skeleton-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
  font-size: 12px;
  color: var(--fontColor);
  opacity: .7;
}

.chat-skeleton-line {
  height: 8px;
  margin: 9px 0;
  border-radius: 999px;
  background: linear-gradient(90deg,
    color-mix(in srgb, var(--fontColor) 8%, transparent),
    color-mix(in srgb, var(--fontColor) 16%, transparent),
    color-mix(in srgb, var(--fontColor) 8%, transparent));
  background-size: 220% 100%;
  animation: chat-skeleton-shimmer 1.4s ease-in-out infinite;
}

.chat-skeleton-line.w-92 { width: 92%; }
.chat-skeleton-line.w-88 { width: 88%; }
.chat-skeleton-line.w-84 { width: 84%; }
.chat-skeleton-line.w-70 { width: 70%; }
.chat-skeleton-line.w-60 { width: 60%; }
.chat-skeleton-line.w-45 { width: 45%; }

@keyframes chat-skeleton-shimmer {
  0% { background-position: 180% 0; }
  100% { background-position: -80% 0; }
}

.message-item {
  border-radius: 6px;
  /* 历史消息离开视口后跳过布局/绘制；消息列表很长时显著降低输入和滚动成本。 */
  content-visibility: auto;
  contain-intrinsic-size: auto 120px;
  padding: 8px;
  min-width: 80px;
  max-width: 85%;
  animation: fadeIn 0.2s ease;
  position: relative;
  transition: all 0.2s ease;
}

@keyframes fadeIn {
  from { opacity: 0; transform: translateY(5px); }
  to { opacity: 1; transform: translateY(0); }
}

.user-message {
  margin-left: auto;
  border: 1px solid var(--borderColor);
}

.assistant-message {
  margin-right: auto;
  border: 1px solid var(--borderColor);
}

.execution-message {
  border-width: 2px;
}

/* 知识片段来源列表 */
.kb-sources {
  margin-top: 8px;
  border-top: 1px solid var(--borderColor, #e0e0e0);
  padding-top: 6px;
}

.kb-sources-header {
  font-size: 11px;
  color: var(--fontColor, #333);
  opacity: 0.7;
  margin-bottom: 4px;
  display: flex;
  align-items: center;
  gap: 4px;
}

.kb-block-item {
  font-size: 12px;
  margin-bottom: 3px;
  border: 1px solid var(--borderColor, #e0e0e0);
  border-radius: 4px;
  overflow: hidden;
  cursor: pointer;
  transition: border-color 0.15s;
}

.kb-block-item:hover {
  border-color: var(--accentColor, #0078d4);
}

.kb-block-header {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  background: var(--accentColorTransparent, rgba(0,120,212,0.05));
}

.kb-block-label {
  flex: 1;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.kb-block-score {
  font-size: 10px;
  color: var(--fontColor, #333);
  opacity: 0.6;
}

.kb-block-item .fa-chevron-down {
  font-size: 10px;
  transition: transform 0.2s;
  color: var(--fontColor, #333);
  opacity: 0.4;
}

.kb-block-item .fa-chevron-down.expanded {
  transform: rotate(180deg);
}

.kb-block-content {
  padding: 6px 8px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--fontColor, #333);
  white-space: pre-wrap;
  word-break: break-word;
  border-top: 1px solid var(--borderColor, #e0e0e0);
  max-height: 85px;
  overflow-y: auto;
}

/* 联网搜索状态与来源 */
.web-search-info {
  margin-top: 8px;
  border-top: 1px solid var(--borderColor, #e0e0e0);
  padding-top: 6px;
}

.web-search-status {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--accentColor, #0078d4);
  opacity: 0.85;
}

.web-search-query {
  color: var(--fontColor, #333);
  opacity: 0.6;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.web-search-sources {
  font-size: 12px;
}

.web-search-header {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--fontColor, #333);
  opacity: 0.7;
  margin-bottom: 4px;
}

.web-search-item {
  display: flex;
  align-items: center;
  margin-bottom: 3px;
  border: 1px solid var(--borderColor, #e0e0e0);
  border-radius: 4px;
  overflow: hidden;
  transition: border-color 0.15s;
}

.web-search-item:hover {
  border-color: var(--accentColor, #0078d4);
}

.web-search-link {
  flex: 1;
  min-width: 0;
  padding: 4px 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--accentColor, #0078d4);
  text-decoration: none;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.web-search-link:hover {
  text-decoration: underline;
}

.web-search-open {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 4px 10px;
  cursor: pointer;
  color: var(--fontColor, #333);
  opacity: 0.6;
  border-left: 1px solid var(--borderColor, #e0e0e0);
  background: var(--accentColorTransparent, rgba(0, 120, 212, 0.05));
  transition: all 0.15s;
}

.web-search-open:hover {
  opacity: 1;
  color: var(--accentColor, #0078d4);
}

.execution-running {
  animation: pulse-execution 2s infinite;
}

.execution-workflow {
  border-color: rgba(52, 152, 219, 0.3);
  background-color: rgba(52, 152, 219, 0.03);
}

.execution-skill {
  border-color: rgba(155, 89, 182, 0.3);
  background-color: rgba(155, 89, 182, 0.03);
}

.execution-running.execution-workflow {
  border-color: rgba(52, 152, 219, 0.5);
  background-color: rgba(52, 152, 219, 0.08);
  animation: pulse-workflow 2s infinite;
}

.execution-running.execution-skill {
  border-color: rgba(155, 89, 182, 0.5);
  background-color: rgba(155, 89, 182, 0.08);
  animation: pulse-skill 2s infinite;
}

@keyframes pulse-workflow {
  0% { border-color: rgba(52, 152, 219, 0.5); }
  50% { border-color: rgba(52, 152, 219, 0.2); }
  100% { border-color: rgba(52, 152, 219, 0.5); }
}

@keyframes pulse-skill {
  0% { border-color: rgba(155, 89, 182, 0.5); }
  50% { border-color: rgba(155, 89, 182, 0.2); }
  100% { border-color: rgba(155, 89, 182, 0.5); }
}

.message-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 4px;
  font-size: 10px;
  color: var(--borderColor);
  position: relative;
}

.message-role {
  font-weight: bold;
  color: var(--fontColor);
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

/* 运行中引导标记（用户消息是在智能体执行中作为 steer 投递的） */
.message-steer-tag {
  font-weight: normal;
  font-size: 11px;
  color: var(--accentColor, #0078d4);
  background: var(--accentColorTransparent, rgba(0, 120, 212, 0.1));
  border: 1px solid var(--accentColorTransparent, rgba(0, 120, 212, 0.25));
  padding: 0 6px;
  border-radius: 4px;
  white-space: nowrap;
}

.message-node-name {
  font-weight: normal;
  font-size: 12px;
  color: var(--accentColor, #0078d4);
  background: var(--accentColorTransparent, rgba(0,120,212,0.1));
  padding: 0 6px;
  border-radius: 4px;
  white-space: nowrap;
}

.message-node-name {
  font-weight: normal;
  font-size: 12px;
  color: var(--accentColor, #0078d4);
  background: var(--accentColorTransparent, rgba(0,120,212,0.1));
  padding: 0 6px;
  border-radius: 4px;
  white-space: nowrap;
}

.message-node-name {
  font-weight: normal;
  font-size: 12px;
  color: var(--accentColor, #0078d4);
  background: var(--accentColorTransparent, rgba(0,120,212,0.1));
  padding: 0 6px;
  border-radius: 4px;
  white-space: nowrap;
}

/* 思考中占位样式 */
.thinking-placeholder {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 24px;
}

.thinking-dots {
  display: flex;
  align-items: center;
  gap: 5px;
}

.thinking-dots span {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background-color: var(--fontActiveColor, #3498db);
  animation: thinkingBounce 1.4s ease-in-out infinite both;
}

.thinking-dots span:nth-child(1) {
  animation-delay: -0.32s;
}

.thinking-dots span:nth-child(2) {
  animation-delay: -0.16s;
}

.thinking-dots span:nth-child(3) {
  animation-delay: 0s;
}

@keyframes thinkingBounce {
  0%, 80%, 100% {
    transform: scale(0.6);
    opacity: 0.4;
  }
  40% {
    transform: scale(1);
    opacity: 1;
  }
}

@keyframes thinkingPulse {
  0%, 100% { opacity: 0.5; }
  50% { opacity: 1; }
}

/* highlight.js 自适应主题 — 使用 CSS 变量，随主题自动切换 */
.message-content :deep(.hljs) {
  color: var(--fontColor, #333);
  background: transparent;
}

.message-content :deep(.hljs-keyword),
.message-content :deep(.hljs-literal),
.message-content :deep(.hljs-built_in),
.message-content :deep(.hljs-type) {
  color: var(--hljs-keyword, #d73a49);
}

.message-content :deep(.hljs-string),
.message-content :deep(.hljs-regexp),
.message-content :deep(.hljs-addition),
.message-content :deep(.hljs-attribute) {
  color: var(--hljs-string, color-mix(in srgb, #032f62 55%, var(--fontColor)));
}

.message-content :deep(.hljs-number),
.message-content :deep(.hljs-boolean) {
  color: var(--hljs-number, #005cc5);
}

.message-content :deep(.hljs-title),
.message-content :deep(.hljs-title.class_),
.message-content :deep(.hljs-title.class_.inherited__),
.message-content :deep(.hljs-title.function_) {
  color: var(--hljs-title, #6f42c1);
}

.message-content :deep(.hljs-comment),
.message-content :deep(.hljs-quote) {
  color: var(--hljs-comment, #6a737d);
  font-style: italic;
}

.message-content :deep(.hljs-variable),
.message-content :deep(.hljs-template-variable) {
  color: var(--hljs-variable, #e36209);
}

.message-content :deep(.hljs-params) {
  color: var(--fontColor, #333);
}

.message-content :deep(.hljs-subst) {
  color: var(--hljs-subst, var(--fontColor));
  font-weight: 600;
  padding: 0 2px;
  border-radius: 2px;
}

.message-content :deep(.hljs-meta),
.message-content :deep(.hljs-selector-tag),
.message-content :deep(.hljs-section) {
  color: var(--hljs-meta, #22863a);
}

.message-content :deep(.hljs-deletion),
.message-content :deep(.hljs-selector-id) {
  color: var(--hljs-deletion, #b31d28);
}

.message-content :deep(.hljs-link) {
  text-decoration: underline;
}

/* HTML/XML 标签与标签名（nnfx-dark 中为白色，浅色主题下不可见，补红色系） */
.message-content :deep(.hljs-tag),
.message-content :deep(.hljs-name) {
  color: var(--hljs-keyword, #d73a49);
}
/* HTML 属性名 / 元信息字符串（补蓝绿色系，与 string 同色） */
.message-content :deep(.hljs-attr),
.message-content :deep(.hljs-meta-string),
.message-content :deep(.hljs-meta .hljs-string) {
  color: var(--hljs-string, color-mix(in srgb, #032f62 55%, var(--fontColor)));
}
/* 符号 / 列表标记（同变量橙色系） */
.message-content :deep(.hljs-symbol),
.message-content :deep(.hljs-bullet) {
  color: var(--hljs-variable, #e36209);
}
/* 纯代码片段：跟随正文 */
.message-content :deep(.hljs-code) {
  color: var(--fontColor, #333);
}
/* 选择器 class / 伪类（同 meta 绿色系） */
.message-content :deep(.hljs-selector-class),
.message-content :deep(.hljs-selector-pseudo) {
  color: var(--hljs-meta, #22863a);
}
/* 文档标签（@param/@return 等）：加粗增强 */
.message-content :deep(.hljs-doctag) {
  font-weight: 600;
}

.message-content :deep(pre) {
  background-color: var(--hljs-bg, rgba(0,0,0,0.04));
  padding: 6px;
  border-radius: 4px;
  overflow-x: auto;
  margin: 4px 0;
  font-size: 11px;
}

.message-content :deep(code) {
  background-color: var(--hljs-bg, rgba(0,0,0,0.04));
  padding: 2px 4px;
  border-radius: 3px;
  font-family: 'Courier New', monospace;
  font-size: 11px;
}

.execution-badge {
  font-size: 9px;
  padding: 1px 4px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  gap: 3px;
}

.execution-badge-workflow {
  background-color: rgba(52, 152, 219, 0.2);
  color: #3498db;
}

.execution-badge-skill {
  background-color: rgba(155, 89, 182, 0.2);
  color: #9b59b6;
}

.execution-badge-retrieval {
  background-color: rgba(243, 156, 18, 0.2);
  color: #f39c12;
}

.execution-progress {
  margin-left: 4px;
  font-size: 8px;
  opacity: 0.8;
}

.action-button {
  width: 20px;
  height: 20px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 3px;
  cursor: pointer;
  font-size: 11px;
  color: var(--fontColor);
  transition: all 0.2s ease;
}

.action-button:hover {
  background-color: var(--menuActiveColor);
  color: var(--fontActiveColor);
}

.message-content {
  word-wrap: break-word;
  line-height: 1.4;
  font-size: 13px;
}

.message-content :deep(p) {
  margin: 4px 0;
}

.message-content :deep(ul), .message-content :deep(ol) {
  margin: 4px 0;
  padding-left: 20px;
}

.message-content :deep(li) {
  margin: 2px 0;
}

.message-content :deep(.mermaid-wrapper) {
  margin: 8px 0;
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 6px;
  background-color: rgba(255, 255, 255, 0.03);
  overflow: hidden;
}

.message-content :deep(.mermaid-rendering) {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 44px;
  padding: 10px 12px;
  font-size: 12px;
  color: var(--fontColor);
  opacity: 0.7;
  user-select: none;
}

.message-content :deep(.mermaid-rendering .fa) {
  color: var(--fontColor);
}

.message-content :deep(.mermaid-rendered-svg) {
  overflow-x: auto;
  padding: 8px;
  cursor: pointer;
  transition: border-color 0.2s ease;
}

.message-content :deep(.mermaid-rendered-svg:hover) {
  border-color: rgba(52, 152, 219, 0.4);
}

.message-content :deep(.mermaid-rendered-svg svg) {
  max-width: 100%;
  height: auto;
  display: block;
  margin: 0 auto;
}

.message-content :deep(.mermaid-fallback) {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 11px;
  line-height: 1.4;
  color: var(--fontColor);
  padding: 8px;
}

.message-content :deep(.mermaid-clickable) {
  position: relative;
}

.message-content :deep(.mermaid-clickable)::after {
  font-family: 'Font Awesome 5 Free';
  font-weight: 900;
  content: '\f002';
  position: absolute;
  top: 4px;
  right: 4px;
  font-size: 14px;
  opacity: 0;
  transition: opacity 0.2s ease;
  pointer-events: none;
}

.message-content :deep(.mermaid-clickable:hover)::after {
  opacity: 0.7;
}

.message-content :deep(.mermaid svg) {
  max-width: 100%;
  height: auto;
}

.execution-status-container {
  margin: 0;
  padding: 5px;
  border-radius: 8px;
  animation: slideInDown 0.3s ease;
}

.execution-workflow .execution-status-container {
  border: 1px solid rgba(52, 152, 219, 0.3);
  background-color: rgba(52, 152, 219, 0.05);
}

.execution-skill .execution-status-container {
  border: 1px solid rgba(155, 89, 182, 0.3);
  background-color: rgba(155, 89, 182, 0.05);
}

@keyframes slideInDown {
  from {
    opacity: 0;
    transform: translateY(-10px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.execution-progress-bar {
  height: 6px;
  background-color: rgba(0, 0, 0, 0.1);
  border-radius: 3px;
  overflow: hidden;
  margin-bottom: 8px;
}

.progress-fill {
  height: 100%;
  border-radius: 3px;
  transition: width 0.3s ease;
}

.progress-workflow {
  background-color: #3498db;
}

.progress-skill {
  background-color: #9b59b6;
}

.execution-unit-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  overflow-y: auto;
}

.execution-unit-item {
  padding: 4px;
  border-radius: 4px;
  border-left: 3px solid #95a5a6;
  background-color: var(--backgroundColor);
}

.unit-skill.unit-pending {
  border-left-color: #95a5a6;
  opacity: 0.6;
}

.unit-skill.unit-running {
  border-left-color: #9b59b6;
  background-color: rgba(155, 89, 182, 0.05);
}

.unit-skill.unit-success {
  border-left-color: #2ecc71;
  background-color: rgba(46, 204, 113, 0.05);
}

.unit-skill.unit-error {
  border-left-color: #e74c3c;
  background-color: rgba(231, 76, 60, 0.05);
}

/* 智能体模式：工具调用列表（tool-box 风格容器） */
.execution-unit-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 4px;
}
.execution-unit-list :deep(.tool-box) {
  margin-top: 0;
}

/* 整轮折叠：跑完的轮次可「收起过程 / 查看过程」来回切 */
.execution-fold-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border: 1px dashed color-mix(in srgb, var(--fontColor) 22%, transparent);
  border-radius: 6px;
  background: transparent;
  color: color-mix(in srgb, var(--fontColor) 72%, transparent);
  font-size: 12px;
  cursor: pointer;
  text-align: left;
}
.execution-fold-row:hover {
  border-color: var(--fontActiveColor);
  color: var(--fontActiveColor);
}
.execution-fold-row.expanded {
  border-style: solid;
  border-color: transparent;
  padding: 2px 8px;
  opacity: .75;
}
.execution-fold-row.expanded:hover {
  border-color: color-mix(in srgb, var(--fontColor) 20%, transparent);
  color: var(--fontActiveColor);
}
.execution-fold-row .fa { font-size: 10px; }

/* 长步骤窗口：只渲染最近 N 步，向上滚/点击时加载更早步骤 */
.execution-earlier {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  align-self: flex-start;
  padding: 3px 8px;
  border: 1px dashed color-mix(in srgb, var(--fontColor) 22%, transparent);
  border-radius: 6px;
  background: transparent;
  color: color-mix(in srgb, var(--fontColor) 62%, transparent);
  font-size: 11px;
  cursor: pointer;
}
.execution-earlier:hover {
  border-color: var(--fontActiveColor);
  color: var(--fontActiveColor);
}
.execution-earlier .fa { font-size: 10px; }

/* 智能体模式：任务清单面板（输入框上方；可手动标记/清空） */
.agent-todos-panel {
  margin-bottom: 5px;
  border: 1px solid var(--borderColor, #333);
  border-radius: 6px;
  padding: 6px 8px;
  max-height: 90px;
  overflow-y: auto;
  flex-shrink: 0;
}
.agent-todos-header {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  margin-bottom: 4px;
}
.agent-todos-count { font-size: 11px; opacity: .6; margin-left: auto; }
.agent-todos-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-left: 4px;
}
.agent-todos-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 3px;
  cursor: pointer;
  font-size: 11px;
  opacity: .65;
  color: var(--fontColor);
  transition: all .15s;
}
.agent-todos-action:hover {
  opacity: 1;
  background-color: var(--menuActiveColor);
  color: var(--fontActiveColor);
}
.agent-todos-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  height:auto;
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: rgba(255, 255, 255, 0.2) transparent;
}
.agent-todos-list::-webkit-scrollbar {
  width: 7px;
}
.agent-todos-list::-webkit-scrollbar-thumb {
  background: rgba(255, 255, 255, 0.18);
  border-radius: 999px;
}
.agent-todos-list::-webkit-scrollbar-track {
  background: transparent;
}
.agent-todo-item {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  padding: 2px 4px;
  border-radius: 3px;
  cursor: pointer;
  transition: background-color .15s;
}
.agent-todo-item:hover { background-color: rgba(128, 128, 128, 0.08); }
.agent-todo-item.at-done { opacity: .55; }
.agent-todo-item.at-done i { color: #4CAF50; }
.agent-todo-item.at-running i { color: #2196F3; }
.agent-todo-item.at-cancelled i { color: #9e9e9e; }
.agent-todo-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
  min-width: 0;
}
.agent-todo-item.at-done .agent-todo-title { text-decoration: line-through; }

/* 右侧栏：待办清单 / 计划 标签页内容（从输入框上方移过来） */
.dock-agent-pane { height: 100%; min-height: 0; display: flex; flex-direction: column; }
.dock-todos-panel {
  flex: 1; min-height: 0; max-height: none; margin: 0;
  border: 0; border-radius: 0; padding: 8px 10px; box-sizing: border-box;
  display: flex; flex-direction: column;
}
.dock-todos-panel .agent-todos-header { flex-shrink: 0; }
.dock-todos-panel .agent-todos-list { flex: 1; min-height: 0; overflow-y: auto; }
.dock-plan-mode {
  flex: 0 0 auto; display: flex; align-items: center; gap: 8px;
  margin: 8px 8px 0; padding: 6px 8px; border: 1px solid var(--borderColor); border-radius: 6px;
  font-size: 11px; background: var(--menuColor);
}
.dock-plan-mode.active { border-color: #e6a23c; background: color-mix(in srgb, #e6a23c 8%, transparent); }
.dock-plan-mode-main { flex: 1; min-width: 0; display: flex; align-items: center; gap: 6px; }
.dock-plan-mode-main > i { color: var(--fontActiveColor); }
.dock-plan-mode.active .dock-plan-mode-main > i { color: #e6a23c; }
.dock-goal-card {
  flex: 0 0 auto; margin: 8px 8px 0; padding: 8px 10px;
  border: 1px solid var(--borderColor); border-radius: 6px;
  background: color-mix(in srgb, var(--fontActiveColor) 6%, transparent);
}
.dock-goal-head { display: flex; align-items: center; gap: 6px; font-size: 11px; }
.dock-goal-head > i { color: var(--fontActiveColor); }
.dock-goal-label { font-weight: 600; }
.dock-goal-status { font-size: 10px; padding: 1px 5px; border-radius: 8px; background: var(--borderColor); }
.dock-goal-status.is-active { color: #16a085; }
.dock-goal-status.is-paused { color: #e6a23c; }
.dock-goal-status.is-completed { color: #67c23a; }
.dock-goal-status.is-blocked { color: #f56c6c; }
.dock-goal-blocked { margin-top: 4px; font-size: 10px; line-height: 1.45; color: #f56c6c; opacity: .9; }
.dock-goal-rounds { margin-left: auto; font-size: 10px; opacity: .75; display: inline-flex; align-items: center; gap: 3px; }
.dock-goal-step { width: 16px; height: 16px; padding: 0; border: 1px solid var(--borderColor); border-radius: 3px; background: var(--menuColor); color: var(--fontColor); font-size: 10px; line-height: 1; cursor: pointer; }
.dock-goal-text { margin-top: 6px; font-size: 12px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; }
.dock-goal-actions { display: flex; gap: 6px; margin-top: 7px; justify-content: flex-end; }
.dock-goal-btn { display: inline-flex; align-items: center; gap: 4px; font-size: 10px; padding: 2px 7px; border: 1px solid var(--borderColor); border-radius: 4px; background: var(--menuColor); color: var(--fontColor); cursor: pointer; }
.dock-plan-review {
  flex: 0 0 auto; margin: 8px; padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--fontActiveColor) 45%, var(--borderColor));
  border-radius: 6px;
  background: color-mix(in srgb, var(--fontActiveColor) 5%, transparent);
}
.dock-plan-review-title { display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; }
.dock-plan-review-title > i { color: var(--fontActiveColor); }
.dock-plan-review-hint { margin-top: 4px; font-size: 10px; opacity: .6; line-height: 1.5; }
.dock-plan-review-input {
  width: 100%; box-sizing: border-box; margin-top: 6px; padding: 5px 7px;
  font-size: 11px; line-height: 1.5; resize: vertical; color: var(--fontColor);
  background: var(--backgroundColor); border: 1px solid var(--borderColor); border-radius: 4px; outline: none;
}
.dock-plan-review-actions { display: flex; gap: 6px; justify-content: flex-end; margin-top: 6px; }
.dock-plan-md {
  flex: 1; min-height: 0; overflow-y: auto;
  padding: 8px 10px; font-size: 12px; line-height: 1.65;
  word-break: break-word; color: var(--fontColor);
}
.dock-plan-md :deep(p) { margin: 4px 0; }
.dock-plan-md :deep(ul), .dock-plan-md :deep(ol) { margin: 4px 0; padding-left: 20px; }
.dock-plan-md :deep(li) { margin: 2px 0; }
.dock-plan-md :deep(h1), .dock-plan-md :deep(h2), .dock-plan-md :deep(h3), .dock-plan-md :deep(h4) {
  margin: 8px 0 4px; font-size: 13px; font-weight: 600;
}
.dock-plan-md :deep(code) {
  font-size: 11px; padding: 1px 4px; border-radius: 3px;
  background: color-mix(in srgb, var(--fontColor) 8%, transparent);
}
.dock-plan-md :deep(pre) {
  margin: 6px 0; padding: 6px 8px; border-radius: 5px; overflow-x: auto;
  background: color-mix(in srgb, var(--fontColor) 6%, transparent);
}
.dock-plan-md :deep(pre code) { background: transparent; padding: 0; }
.dock-plan-md :deep(strong) { font-weight: 600; }
.dock-plan-md :deep(table) { border-collapse: collapse; font-size: 11px; }
.dock-plan-md :deep(th), .dock-plan-md :deep(td) { border: 1px solid var(--borderColor); padding: 3px 6px; }
.dock-agent-empty {
  flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 8px; padding: 18px; text-align: center; font-size: 12px; line-height: 1.6; opacity: .55;
}
.dock-agent-empty i { font-size: 22px; }

/* ==================== 待执行队列面板（运行中 Enter 排队 / Ctrl+Enter 插队；
   投递前可编辑、拖动排序、置顶插队、删除、批量清除。不打断当前执行） ==================== */
/* 交付物卡片（present）：本轮结束后出现在最终回复之后 */
.deliverable-card {
  margin-top: 8px;
  border: 1px solid var(--borderColor);
  border-radius: 6px;
  overflow: hidden;
  background: var(--menuColor);
}
.deliverable-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 9px;
  font-size: 11px;
  font-weight: 600;
  border-bottom: 1px solid var(--borderColor);
  background: color-mix(in srgb, var(--fontActiveColor) 6%, transparent);
}
.deliverable-count {
  margin-left: auto;
  font-size: 10px;
  font-weight: 400;
  opacity: .6;
}
.deliverable-list { display: flex; flex-direction: column; }
.deliverable-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 9px;
  cursor: pointer;
  border-bottom: 1px solid color-mix(in srgb, var(--borderColor) 65%, transparent);
  transition: background .12s;
}
.deliverable-item:last-child { border-bottom: 0; }
.deliverable-item:hover { background: color-mix(in srgb, var(--fontActiveColor) 7%, transparent); }
.deliverable-icon {
  width: 26px; height: 26px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: center;
  border-radius: 5px;
  background: color-mix(in srgb, var(--fontColor) 8%, transparent);
  color: var(--fontActiveColor);
  font-size: 13px;
}
.deliverable-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.deliverable-name {
  font-size: 12px; color: var(--fontColor);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.deliverable-desc {
  font-size: 10px; opacity: .6;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.deliverable-actions { display: inline-flex; align-items: center; gap: 2px; flex-shrink: 0; }
.deliverable-action {
  width: 22px; height: 22px;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 4px;
  font-size: 11px;
  opacity: .55;
  cursor: pointer;
  transition: background .12s, opacity .12s;
}
.deliverable-item:hover .deliverable-action { opacity: 1; }
.deliverable-action:hover { color: var(--fontActiveColor); background: color-mix(in srgb, var(--fontColor) 10%, transparent); }

.pending-queue-panel {
  margin-bottom: 4px;
  border: 1px solid var(--borderColor, #333);
  border-radius: 6px;
  padding: 4px 5px;
  background: var(--backgroundColor);
  flex-shrink: 0;
}
.pending-queue-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
  max-height: 112px;
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: rgba(255, 255, 255, 0.2) transparent;
}
.pending-queue-list::-webkit-scrollbar { width: 7px; }
.pending-queue-list::-webkit-scrollbar-thumb {
  background: rgba(255, 255, 255, 0.18);
  border-radius: 999px;
}
.pending-queue-item {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  padding: 3px 4px;
  border-radius: 4px;
  cursor: grab;
  transition: background-color .15s;
}
.pending-queue-item:hover { background-color: rgba(128, 128, 128, 0.08); }
.pending-queue-item.pq-dragging { opacity: .45; }
/* 已插队（Ctrl+Enter）：左侧高亮细条 */
.pending-queue-item.pq-pinned {
  background-color: rgba(243, 156, 18, 0.10);
  box-shadow: inset 2px 0 0 #f39c12;
}
.pending-queue-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pending-queue-edit-input {
  flex: 1;
  min-width: 0;
  height: 22px;
  box-sizing: border-box;
  padding: 2px 5px;
  border: 1px solid var(--borderColor, #333);
  border-radius: 3px;
  background: var(--backgroundColor);
  color: var(--fontColor);
  font-family: inherit;
  font-size: 12px;
  line-height: 16px;
  resize: none;
  overflow: auto;
}
.pending-queue-edit-input:focus { outline: none; border-color: var(--fontActiveColor, #4c9aff); }
.pending-queue-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
  opacity: .72;
  transition: opacity .15s;
}
.pending-queue-item:hover .pending-queue-actions { opacity: 1; }
.pq-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: 3px;
  cursor: pointer;
  font-size: 11px;
  opacity: .7;
  color: var(--fontColor);
  transition: all .15s;
}
.pq-action:hover {
  opacity: 1;
  background-color: var(--menuActiveColor);
  color: var(--fontActiveColor);
}
.pq-action-steer { color: #13a8a8; }
.pq-action-steer:hover { color: #13a8a8; }
.pq-action-steer.active { color: #13a8a8; }
.pq-action-remove:hover { color: #e74c3c; }

/* 队列态发送按钮（运行中点击 = 加入待执行队列） */
.send-button.queue-mode {
  color: #f39c12;
}
/* 发送按钮需要作为角标的定位锚点 */
.send-button { position: relative; }
/* 发送按钮上的队列条数角标 */
.send-queue-badge {
  position: absolute;
  top: -4px;
  right: -4px;
  min-width: 14px;
  height: 14px;
  padding: 0 3px;
  border-radius: 7px;
  background-color: #f39c12;
  color: #fff;
  font-size: 9px;
  line-height: 14px;
  text-align: center;
  pointer-events: none;
}

.unit-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 11px;
  margin-bottom: 2px;
  padding-right: 4px;
}

.unit-header-left {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: 1;
  min-width: 0;
}

.unit-header-right {
  display: flex;
  align-items: center;
  gap: 6px;
}

.unit-header i {
  font-size: 10px;
  width: 12px;
}

.unit-type {
  font-size: 10px;
  color: #7f8c8d;
  background-color: rgba(0, 0, 0, 0.05);
  padding: 1px 4px;
  border-radius: 3px;
  white-space: nowrap;
}

.unit-description {
  font-size: 10px;
  color: var(--fontColor);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
  min-width: 0;
}

.unit-duration {
  font-size: 9px;
  color: #7f8c8d;
  background-color: rgba(0, 0, 0, 0.05);
  padding: 1px 4px;
  border-radius: 3px;
  white-space: nowrap;
}

.unit-index {
  font-size: 10px;
  color: #7f8c8d;
  background-color: rgba(0, 0, 0, 0.05);
  padding: 1px 6px;
  border-radius: 10px;
  white-space: nowrap;
}

.unit-details {
  padding: 0px;
  background-color: rgba(0, 0, 0, 0.02);
  border-radius: 4px;
  border: 1px solid rgba(0, 0, 0, 0.05);
  animation: fadeIn 0.2s ease;
}

.unit-stream-content,
.unit-result-preview {
  border-radius: 3px;
  background-color: var(--backgroundColor);
}

.details-content-wrapper {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 4px;
}

.details-content {
  flex: 1;
  font-size: 10px;
  color: var(--fontColor);
  line-height: 1.4;
  max-height: 200px;
  overflow-y: auto;
  padding: 5px;
  border-radius: 4px;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: monospace;
  transition: max-height 0.3s ease;
}

.details-content.single-line {
  max-height: 22px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  /* 添加以下属性，让内容从右向左滚动显示最新内容 */
  direction: rtl;
  text-align: left;
}


/* 展开模式 */
.details-content:not(.single-line) {
  max-height: 200px;
  overflow-y: auto;
}

/* 切换按钮 */
.toggle-details-btn {
  flex-shrink: 0;
  border-radius: 4px;
  color: var(--fontColor);
  cursor: pointer;
  padding: 2px 6px;
  font-size: 10px;
  transition: all 0.2s ease;
  opacity: 0.6;
  height: 22px;
  width: 22px;
  display: flex;
  align-items: center;
  justify-content: center;
  margin-top: 1px;
  margin-right: 1px;
  border:0px
}

.toggle-details-btn:hover {
  background: var(--menuActiveColor);
  opacity: 1;
  border-color: var(--fontActiveColor);
}

.toggle-details-btn i {
  font-size: 10px;
}

/* 滚动条美化 */
.details-content::-webkit-scrollbar {
  width: 3px;
  height: 3px;
}

.details-content::-webkit-scrollbar-track {
  background: var(--backgroundColor);
}

.details-content::-webkit-scrollbar-thumb {
  background: var(--borderColor);
  border-radius: 2px;
}

/* 单行模式的滚动条隐藏 */
.details-content.single-line::-webkit-scrollbar {
  display: none;
}

.unit-error-message {
  margin-top: 4px;
  padding: 4px;
  background-color: rgba(231, 76, 60, 0.1);
  border-radius: 4px;
  font-size: 10px;
  color: #e74c3c;
  display: flex;
  align-items: center;
  gap: 4px;
  border-left: 3px solid #e74c3c;
}

.execution-stats {
  margin-top: 10px;
  padding: 8px;
  border-radius: 6px;
}

.stats-workflow {
  border: 1px solid rgba(52, 152, 219, 0.2);
  background-color: rgba(52, 152, 219, 0.03);
}

.stats-skill {
  border: 1px solid rgba(155, 89, 182, 0.2);
  background-color: rgba(155, 89, 182, 0.03);
}

.stats-header {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  font-weight: bold;
  margin-bottom: 8px;
}

.stats-workflow .stats-header {
  color: #3498db;
}

.stats-skill .stats-header {
  color: #9b59b6;
}

.stats-grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 6px;
}

.stat-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 10px;
  color: var(--fontColor);
}

.stat-label {
  opacity: 0.7;
}

.stat-value {
  font-weight: bold;
}

.stats-workflow .stat-value {
  color: #3498db;
}

.stats-skill .stat-value {
  color: #9b59b6;
}

/* 工具返回结果可滚动容器（:deep 使 scoped 样式穿透 v-html 渲染的内容） */
:deep(.tool-result-box) {
  max-height: 320px;
  overflow-y: auto;
  overflow-x: auto;
  font-size: 11px;
  padding: 4px;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: monospace;
  margin-top: 4px;
}
/* 工具结果内的列表紧凑化（避免搜索结果等被 markdown 渲染出大间距 ol/li） */
:deep(.tool-result-box.tool-result-prose) {
  /* 运行中引导是用户自己写的话，用正文字体而不是等宽（与工具输出的机器文本区分） */
  font-family: inherit;
  font-size: 12px;
  line-height: 1.55;
  /* v-html 渲染的 Markdown 已生成 <p>/<br> 等块级结构；这里再继承父级的 pre-wrap
     会把标签之间的源码换行也当可见换行，导致展开的思考步骤出现大量空行。 */
  white-space: normal;
}
:deep(.tool-result-box ol),
:deep(.tool-result-box ul) {
  margin: 0;
  padding-left: 16px;
}
:deep(.tool-result-box li),
:deep(.tool-result-box p) {
  margin: 1px 0;
  line-height: 1.35;
}

/* Python 代码块（原生 function calling 下代码不在流式文本中，单独展示） */
:deep(.tool-code-box) {
  max-height: 320px;
  overflow-y: auto;
  overflow-x: auto;
  font-size: 11px;
  padding: 6px 8px;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: monospace;
  margin-top: 4px;
}

/* 工具盒子（标题 + 代码 + 结果，技能模式展示工具类型） */
:deep(.tool-box) {
  margin-top: 6px;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  overflow: hidden;
}
:deep(.tool-box-header) {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 8px;
  font-size: 11px;
  font-weight: 600;
  color: var(--fontColor);
  background-color: var(--menuColor);
  cursor: pointer;
  /* 没展开/收起箭头了：用悬停底色给出"整行可点"的反馈 */
  transition: filter .15s;
}
:deep(.tool-box-header:hover) {
  filter: brightness(.94);
}
:deep(.tool-box-header i) {
  font-size: 11px;
}
:deep(.tool-box .tool-code-box),
:deep(.tool-box .tool-result-box) {
  margin-top: 0;
  border: none;
  border-radius: 0;
  border-top: 1px solid var(--borderColor);
}
/* 编辑类工具的差异预览（变更块 ± 上下文，红绿着色；对齐 pi 的 edit diff 展示） */
.tool-diff-box {
  max-height: 420px;
  overflow: auto;
  font-size: 11px;
  font-family: monospace;
  line-height: 1.45;
  background-color: rgba(0, 0, 0, 0.03);
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  margin-top: 4px;
}
.tool-box .tool-diff-box {
  margin-top: 0;
  border: none;
  border-radius: 0;
  border-top: 1px solid var(--borderColor);
}
.tool-diff-head {
  position: sticky;
  top: 0;
  padding: 3px 8px;
  font-weight: 600;
  color: var(--fontActiveColor);
  background-color: var(--menuColor);
  border-bottom: 1px solid var(--borderColor);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tool-diff-line {
  display: flex;
  align-items: flex-start;
  padding: 0 4px;
  white-space: pre-wrap;
  word-break: break-word;
}
.tool-diff-no {
  flex: 0 0 34px;
  padding-right: 6px;
  text-align: right;
  opacity: .45;
  user-select: none;
}
.tool-diff-sign {
  flex: 0 0 10px;
  opacity: .8;
  user-select: none;
}
.tool-diff-text {
  flex: 1 1 auto;
  min-width: 0;
}
.td-add {
  background-color: rgba(63, 185, 80, 0.14);
}
.td-add .tool-diff-sign,
.td-add .tool-diff-text {
  color: #2ea043;
}
.td-del {
  background-color: rgba(248, 81, 73, 0.12);
}
.td-del .tool-diff-sign,
.td-del .tool-diff-text {
  color: #f85149;
}
.td-gap .tool-diff-text {
  opacity: .5;
  font-style: italic;
}
.tool-diff-note {
  padding: 2px 8px;
  font-size: 10px;
  opacity: .6;
  border-top: 1px dashed var(--borderColor);
}
/* 流式生成中的代码框（闪烁提示正在生成） */
:deep(.tool-code-box.streaming) {
  animation: toolStreamPulse 1.2s ease-in-out infinite;
}
@keyframes toolStreamPulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.55; }
}

/* 工具调用徽章（:deep 穿透 v-html） */
:deep(.tool-badge) {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  font-size: 11px;
  font-weight: 500;
  border-radius: 4px;
  background-color: var(--accentColorTransparent, rgba(0,120,212,0.1));
  border: 1px solid var(--borderColor);
  color: var(--fontColor);
  white-space: nowrap;
  vertical-align: middle;
  line-height: 1.6;
}
:deep(.tool-badge i) {
  font-size: 11px;
  opacity: 0.8;
}
:deep(.tool-badge:hover) {
  background-color: var(--menuActiveColor);
  border-color: var(--fontActiveColor);
}

/* 智能体模式工具调用（tool-box 风格）：标题、状态与错误结果 */
.tool-box-name {
  /* 关键：不参与压缩（flex-shrink: 0）——否则长摘要会把标题挤到 0 宽、看起来"消失了" */
  flex: 0 0 auto;
  max-width: 46%;
  min-width: 48px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 标题与摘要之间的分隔符（对齐 DSH 的 `标题 · 摘要`） */
.tool-box-sep {
  flex: none;
  opacity: .35;
}
/* 折叠态摘要：占满剩余宽度并省略（basis 0：不因内容太长反过来挤压标题） */
.tool-box-summary {
  flex: 1 1 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  opacity: .62;
}
/* 行尾后缀：写文件大小 / 编辑差异统计 */
.tool-box-suffix {
  flex: none;
  padding: 0 4px;
  border-radius: 3px;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  background: color-mix(in srgb, var(--fontColor) 10%, transparent);
  opacity: .75;
}
/* 行尾耗时 */
.tool-box-duration {
  flex: none;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  opacity: .5;
}
/* 异常胶囊：中性底色 + 红点（非零退出 / 超时 / 信号），替代状态图标 */
.tool-box-pill {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 16px;
  padding: 0 6px;
  border-radius: 8px;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  background: color-mix(in srgb, var(--fontColor) 10%, transparent);
  color: color-mix(in srgb, var(--fontColor) 80%, transparent);
  white-space: nowrap;
}
.tool-box-pill i {
  font-size: 6px;
  color: #f44336;
}
/* 运行中：一道高光从左向右扫过整行（比转圈更能表达"正在跑"，且不占位） */
.tool-box-header.running {
  position: relative;
  overflow: hidden;
}
.tool-box-header.running::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 35%;
  pointer-events: none;
  background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--fontActiveColor) 16%, transparent), transparent);
  animation: toolRowSweep 1.4s linear infinite;
}
@keyframes toolRowSweep {
  from { transform: translateX(-100%); }
  to { transform: translateX(330%); }
}
/* write_file 内容框上方的说明：running / error 时标明「尚未写入磁盘」 */
.tool-write-note {
  padding: 4px 8px 0;
  font-size: 11px;
  line-height: 1.5;
  opacity: .65;
}
.tool-write-note.error {
  color: #f44336;
  opacity: .9;
}
.tool-box-status {
  margin-left: auto;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
}
.tool-box-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: 3px;
  cursor: pointer;
  opacity: .55;
  flex-shrink: 0;
  transition: all .15s;
}
.tool-box-close:hover {
  opacity: 1;
  background-color: var(--menuActiveColor);
  color: var(--fontActiveColor);
}
/* 「打开」按钮（写入本地网页时出现在状态图标左侧）：按统一方式打开文件（标签 / 窗口） */
.tool-box-open {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: 3px;
  cursor: pointer;
  opacity: .55;
  flex-shrink: 0;
  transition: all .15s;
  color: var(--fontColor);
}
.tool-box-open:hover {
  opacity: 1;
  background-color: var(--menuActiveColor);
  color: var(--fontActiveColor);
}
.tool-box-open i {
  font-size: 10px;
}
.tool-box-status.running i { color: #2196F3; }
.tool-box-status.success i { color: #4CAF50; }
.tool-box-status.error i { color: #f44336; }
/* PTC（run_code）执行块：console 日志 / 返回值 / 程序内调用的工具 */
:deep(.tool-ptc-result) { display: flex; flex-direction: column; }
:deep(.tool-ptc-logs) { max-height: 160px; }
:deep(.tool-ptc-log) { display: flex; gap: 6px; line-height: 1.5; }
:deep(.tool-ptc-log-tag) { flex: none; width: 34px; font-size: 9px; text-transform: uppercase; opacity: .65; }
:deep(.tool-ptc-log.warn) { color: #FFC107; }
:deep(.tool-ptc-log.error) { color: #f44336; }
:deep(.tool-ptc-return) { max-height: 240px; }
:deep(.tool-ptc-running) { opacity: .75; font-style: italic; }
:deep(.tool-ptc-internal) { display: flex; flex-direction: column; gap: 2px; padding: 5px 8px; border-top: 1px solid var(--borderColor); }
:deep(.tool-ptc-internal-head) { display: flex; align-items: center; gap: 5px; font-size: 10px; opacity: .75; }
:deep(.tool-ptc-internal-item) { display: flex; align-items: center; gap: 6px; font-size: 11px; line-height: 1.5; }
:deep(.tool-ptc-internal-item.err) { color: #f44336; }
:deep(.tool-ptc-internal-item.ok > i) { color: #4CAF50; }
:deep(.tool-ptc-internal-name) { flex: none; font-weight: 500; }
:deep(.tool-ptc-internal-input) { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: .8; }
:deep(.tool-ptc-internal-err) { flex: none; max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
:deep(.tool-result-box.tool-result-error) {
  color: #f44336;
  background-color: rgba(244, 67, 54, 0.06);
}
/* tool-code-box 内嵌 highlight.js 代码（python 渲染）与容器对齐，去掉自带边框 */
:deep(.tool-code-box .hljs) {
  background: transparent;
  padding: 0;
  margin: 0;
  font-size: inherit;
  border: none;
  overflow-x: auto;
}
:deep(.tool-code-box .hljs code) {
  background: transparent;
  padding: 0;
  border: none;
}
/* tool-result-box 内嵌 write_file 内容高亮（同 code-box 对齐，去掉自带边框） */
:deep(.tool-result-box .hljs) {
  background: transparent;
  padding: 0;
  margin: 0;
  font-size: inherit;
  border: none;
  overflow-x: auto;
}
:deep(.tool-result-box .hljs code) {
  background: transparent;
  padding: 0;
  border: none;
}
/* 计划/清单类工具的文本行（update_plan / update_todo） */
.tool-plan-line {
  font-size: 12px;
  padding: 6px 8px;
  border-top: 1px solid var(--borderColor);
  word-break: break-word;
  color: var(--fontColor);
}
/* ---- 深度思考折叠块（home 普通聊天 <think>…</think> 展示） ---- */
.reasoning-step {
  margin: 2px 0 4px;
  border-left: 2px solid color-mix(in srgb, #d0a64a 38%, var(--borderColor, #e0e0e0));
  border-radius: 4px;
  background: color-mix(in srgb, #d0a64a 4%, transparent);
}

.reasoning-step-header {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 24px;
  padding: 3px 7px;
  cursor: pointer;
  color: var(--fontColor);
  opacity: .78;
  font-size: 12px;
}

.reasoning-step-header:hover,
.reasoning-step-header.running {
  opacity: 1;
}

.reasoning-step-header > .fa-lightbulb-o {
  color: #c9a34a;
  flex: 0 0 auto;
}

.reasoning-step-title {
  flex: 0 0 auto;
  font-weight: 600;
}

.reasoning-step-summary {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  opacity: .68;
}

.reasoning-step-status {
  flex: 0 0 auto;
  opacity: .6;
}

.reasoning-step-toggle {
  flex: 0 0 auto;
  margin-left: auto;
  opacity: .45;
  font-size: 10px;
}

.reasoning-step-body {
  max-height: 320px;
  overflow: auto;
  padding: 2px 10px 8px 24px;
  opacity: .82;
  font-size: 12.5px;
}

.think-block {
  margin: 4px 0 10px;
  border: 1px solid var(--borderColor, #e0e0e0);
  border-radius: 8px;
  background: color-mix(in srgb, #d0a64a 6%, transparent);
  overflow: hidden;
}
.think-block-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px;
  cursor: pointer;
  color: var(--fontColor, #888);
  font-size: 12px;
  user-select: none;
}
.think-block-header > i:first-child { color: #d0a64a; }
.think-block-header .think-toggle {
  margin-left: auto;
  font-size: 10px;
  color: var(--borderColor);
}
.think-block-body {
  padding: 0 12px 8px;
  max-height: 320px;
  overflow-y: auto;
  font-size: 12px;
  line-height: 1.5;
  color: var(--fontColor);
  opacity: 0.9;
  word-break: break-word;
}
.think-block-body :deep(p) { margin: 2px 0; }
.think-block-body :deep(pre),
.think-block-body :deep(code) { font-size: 11px; }
/* 思考块（reasoning 单元）：流式思维链，弱化配色 + 可滚动 */
.tool-reasoning-line {
  font-size: 12px;
  padding: 6px 8px;
  border-top: 1px solid var(--borderColor);
  word-break: break-word;
  color: var(--fontColor);
  opacity: 0.85;
  background-color: rgba(255, 193, 7, 0.04);
  max-height: 380px;
  overflow-y: auto;
}
/* 思考进行中：闪烁提示（复用 toolStreamPulse keyframes） */
.tool-reasoning-line.streaming {
  animation: toolStreamPulse 1.2s ease-in-out infinite;
}
/* 思考内容 markdown 紧凑排版，避免大间距 */
.tool-reasoning-line :deep(p) {
  margin: 2px 0;
}
.tool-reasoning-line :deep(ul),
.tool-reasoning-line :deep(ol) {
  margin: 2px 0;
  padding-left: 18px;
}
.tool-reasoning-line :deep(li) {
  margin: 1px 0;
  line-height: 1.45;
}
.tool-reasoning-line :deep(pre),
.tool-reasoning-line :deep(code) {
  font-size: 11px;
}
.tool-reasoning-line :deep(h1),
.tool-reasoning-line :deep(h2),
.tool-reasoning-line :deep(h3),
.tool-reasoning-line :deep(h4) {
  margin: 4px 0 2px;
  font-size: 13px;
}
.tool-reasoning-line :deep(strong) {
  font-weight: 600;
}
/* Markdown 渲染的计划内容：紧凑排版，避免大间距 */
.tool-plan-line :deep(p) {
  margin: 2px 0;
}
.tool-plan-line :deep(ul),
.tool-plan-line :deep(ol) {
  margin: 2px 0;
  padding-left: 18px;
}
.tool-plan-line :deep(li) {
  margin: 1px 0;
  line-height: 1.45;
}
.tool-plan-line :deep(pre),
.tool-plan-line :deep(code) {
  font-size: 11px;
}
.tool-plan-line :deep(h1),
.tool-plan-line :deep(h2),
.tool-plan-line :deep(h3),
.tool-plan-line :deep(h4) {
  margin: 4px 0 2px;
  font-size: 13px;
}
.tool-plan-line :deep(strong) {
  font-weight: 600;
}

.execution-error-summary {
  margin-top: 6px;
  padding: 4px 6px;
  background-color: rgba(231, 76, 60, 0.1);
  border-radius: 4px;
  font-size: 10px;
  color: #e74c3c;
  display: flex;
  align-items: center;
  gap: 4px;
}

/* 图片预览区域 */
/* 消息气泡中的文件附件标签 */
.message-file-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid rgba(52, 152, 219, 0.12);
}

.file-attachment-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  background-color: rgba(52, 152, 219, 0.08);
  border: 1px solid rgba(52, 152, 219, 0.15);
  border-radius: 4px;
  font-size: 11px;
  color: var(--fontColor);
  cursor: default;
  transition: background-color 0.15s ease;
}

.file-attachment-chip:hover {
  background-color: rgba(52, 152, 219, 0.15);
}

.file-attachment-chip i {
  font-size: 12px;
  color: var(--fontActiveColor);
}

.file-attachment-name {
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-attachment-chars {
  opacity: 0.6;
  font-size: 10px;
}

.image-preview-container {
  margin: 0px;
  padding: 0px;
  border: 1px solid rgba(52, 152, 219, 0.2);
  border-radius: 5px;
  background-color: rgba(52, 152, 219, 0.05);
}

.image-preview-item {
  position: relative;
  display: inline-block;
  margin: 0px;
  border-radius: 5px;
  overflow: hidden;
  transition: all 0.2s ease;
}

.image-preview-item:hover {
  transform: translateY(-2px);
  box-shadow: 0 4px 8px rgba(0,0,0,0.1);
}

.message-image {
  max-width: 200px;
  max-height: 200px;
  border-radius: 4px;
  cursor: pointer;
  transition: transform 0.2s ease;
}

.message-image:hover {
  transform: scale(1.05);
}

.image-actions {
  position: absolute;
  top: 4px;
  right: 4px;
  display: flex;
  gap: 4px;
  opacity: 0;
  transition: opacity 0.2s ease;
}

.image-preview-item:hover .image-actions {
  opacity: 1;
}

.image-action-button {
  width: 24px;
  height: 24px;
  display: flex;
  align-items: center;
  justify-content: center;
  background-color: rgba(0, 0, 0, 0.6);
  border-radius: 4px;
  color: white;
  cursor: pointer;
  transition: all 0.2s ease;
  font-size: 12px;
}

.image-action-button:hover {
  background-color: var(--fontActiveColor);
  transform: scale(1.1);
}

/* 输入区域的文件/图片预览 */
.preview-area {
  margin-bottom: 8px;
  padding: 8px;
  border: 1px solid rgba(52, 152, 219, 0.2);
  border-radius: 8px;
  background-color: rgba(52, 152, 219, 0.05);
}

.preview-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 6px;
  font-size: 12px;
  color: var(--fontColor);
  font-weight: 500;
}

.clear-uploads-button {
  padding: 2px 6px;
  border-radius: 4px;
  background-color: rgba(231, 76, 60, 0.1);
  color: #e74c3c;
  cursor: pointer;
  transition: all 0.2s ease;
  font-size: 11px;
}

.clear-uploads-button:hover {
  background-color: rgba(231, 76, 60, 0.2);
}

.preview-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  max-height: 100px;
  overflow-y: auto;
}

.preview-item-small {
  position: relative;
  width: 60px;
  height: 60px;
  border-radius: 4px;
  overflow: hidden;
  border: 1px solid rgba(52, 152, 219, 0.15);
}

.preview-image {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.preview-file-icon {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  background-color: rgba(52, 152, 219, 0.08);
  color: var(--fontColor);
  font-size: 22px;
}

.preview-actions {
  position: absolute;
  top: 2px;
  right: 2px;
  opacity: 0;
  transition: opacity 0.2s ease;
  z-index: 2;
}

.preview-item-small:hover .preview-actions {
  opacity: 1;
}

.preview-action-button {
  width: 18px;
  height: 18px;
  display: flex;
  align-items: center;
  justify-content: center;
  background-color: rgba(0, 0, 0, 0.6);
  border-radius: 50%;
  color: white;
  cursor: pointer;
  font-size: 10px;
}

.preview-filename {
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  background-color: rgba(0, 0, 0, 0.6);
  color: white;
  font-size: 9px;
  padding: 2px 4px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.preview-charcount {
  font-size: 8px;
  opacity: 0.85;
}

/* 图片预览模态框 */
.image-preview-modal {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background-color: rgba(0, 0, 0, 0.8);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
  animation: fadeIn 0.2s ease;
}

.modal-content {
  max-width: 90%;
  max-height: 90%;
  background-color: var(--backgroundColor);
  border-radius: 12px;
  padding: 5px;
  box-shadow: 0 10px 30px rgba(0,0,0,0.3);
}

.full-size-image {
  max-width: 100%;
  max-height: calc(90vh / var(--ui-zoom, 1) - 80px);
  border-radius: 5px;
  display: block;
  margin: 0 auto;
}

.modal-actions {
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 5px;
  margin-top: 5px;
}

.modal-button {
  padding: 5px;
  border: none;
  border-radius: 6px;
  background-color: var(--menuColor);
  color: var(--fontColor);
  cursor: pointer;
  transition: all 0.2s ease;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  flex: 1;
  min-width: 100px;
  font-size: 14px;
}

.modal-button i {
  font-size: 14px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.modal-button span {
  display: inline-block;
  text-align: center;
}

.modal-button {
  line-height: 1.5;
  height: 40px;
}
.modal-button:hover {
  background-color: var(--menuActiveColor);
  color: var(--fontActiveColor);
}

/* 知识库标签样式 */
.kb-tags-container {
  margin-top: 8px;
  padding: 6px;
  border: 1px solid rgba(52, 152, 219, 0.1);
  border-radius: 6px;
  font-size: 11px;
}

.kb-tags-header {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-bottom: 4px;
  color: var(--fontActiveColor);
  font-weight: 500;
  cursor: pointer;
  user-select: none;
  transition: all 0.2s ease;
}

.kb-tags-header i {
  font-size: 10px;
  transition: transform 0.2s ease;
}

.kb-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: 8px;
}

.kb-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  background-color: var(--backgroundColor);
  border: 1px solid var(--borderColor);
  border-radius: 12px;
  cursor: help;
  transition: all 0.2s ease;
  max-width: 200px;
  overflow: hidden;
}

.kb-tag:hover {
  border-color: var(--fontActiveColor);
  transform: translateY(-1px);
  box-shadow: 0 2px 4px rgba(0,0,0,0.1);
}

.tag-label {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--fontColor);
  font-size: 10px;
}

.tag-similarity {
  font-size: 9px;
  font-weight: bold;
  color: var(--fontActiveColor);
  min-width: 30px;
  text-align: right;
}

.kb-tag .tag-similarity {
  color: var(--similarity-color);
}

.kb-details {
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid rgba(52, 152, 219, 0.1);
}

.kb-detail-item {
  margin-bottom: 6px;
  padding: 4px;
  background-color: var(--backgroundColor);
  border-radius: 4px;
  border-left: 3px solid var(--fontActiveColor);
}

.kb-detail-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 2px;
  font-size: 10px;
}

.detail-label {
  font-weight: bold;
  color: var(--fontColor);
  max-width: 70%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.detail-similarity {
  font-size: 9px;
  font-weight: bold;
  color: var(--fontActiveColor);
}

.kb-detail-content {
  font-size: 10px;
  color: var(--fontColor);
  line-height: 1.3;
  max-height: 60px;
  overflow-y: auto;
  padding: 2px;
  border-radius: 2px;
}

/* 问答模式样式 */
.question-container {
  width: 100%;
  animation: slideIn 0.3s ease;
}

@keyframes slideIn {
  from {
    opacity: 0;
    transform: translateY(-10px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.question-message {
  font-size: 13px;
  color: var(--fontColor);
  padding-bottom: 5px;
  border-radius: 4px;
  word-break: break-word;
}

.question-input-area {
  width: 100%;
}

.question-textarea {
  width: calc(100% - 12px);
  min-height: 60px;
  max-height: 120px;
  font-size: 12px;
  padding: 5px;
  line-height: 1.4;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  resize: vertical;
  background-color: var(--backgroundColor);
  color: var(--fontColor);
  font-family: inherit;
}

.question-textarea:focus {
  outline: none;
  border-color: var(--fontActiveColor);
  box-shadow: 0 0 0 2px rgba(var(--fontActiveColor-rgb), 0.1);
}

.question-actions {
  display: flex;
  flex-direction: row;
  gap: 5px;
}

.question-actions .button {
  background-color: var(--backgroundColor);
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: all 0.2s ease;
  font-size: 12px;
}

.question-actions .button:hover {
  background-color: var(--menuActiveColor);
  color: var(--fontActiveColor);
}

.question-actions .button i {
  font-size: 14px;
}

/* 输入区域：空聊天与有消息时都是同一张「圆角矩形输入卡片」，
   区别只有垂直位置（空态居中、有消息时贴底）与卡片上方是否显示引导提示。 */
.input-area {
  /* 上边不再留空白：卡片紧贴消息区底部（仅左右/下保留间距） */
  padding: 0 6px 8px;
  flex-shrink: 0;
  position: relative;
  /* 空聊天→常规布局的位移过渡（居中↔贴底） */
  transition: transform .32s cubic-bezier(.22, .61, .36, 1);
}

/* 「还没有可用模型」提示条：贴在输入卡片上方，配好模型后自动消失 */
.model-setup-hint {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 6px;
  padding: 6px 10px;
  box-sizing: border-box;
  border: 1px dashed var(--borderColor);
  border-radius: 8px;
  background: var(--menuColor);
  color: var(--fontColor);
  font-size: 12px;
  line-height: 1.5;
}
.model-setup-hint > i { color: var(--fontActiveColor); flex-shrink: 0; }
.model-setup-hint > span { flex: 1; min-width: 0; opacity: .85; }
.model-setup-btn {
  flex-shrink: 0;
  height: 26px;
  margin: 0;
  padding: 0 10px;
  font-size: 12px;
}

/* 输入卡片：包住输入框与下方操作行（模式选择 / 附件 / 语音 / 发送）。
   有消息时**通栏**（不限制最大宽度）；只有空白聊天时才收窄居中（见下方 .empty-chat 规则）。 */
.input-container {
  box-sizing: border-box;
  width: 100%;
  padding: 8px 10px 6px;
  border: 1px solid var(--borderColor);
  border-radius: 10px;
  /* 卡片用正常背景色（卡片内的输入框 / 下拉框也是同一个色，整体素白） */
  background-color: var(--backgroundColor);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.07);
  transition: border-color .2s ease, box-shadow .2s ease, width .32s ease;
  /* 输入区芯片的折叠按「卡片实际可用宽度」判断（窗口不变、右侧栏展开/拖宽时也会跟着折叠） */
  container-type: inline-size;
  container-name: composer;
}
/* 聚焦时卡片高亮（现代输入条的典型反馈） */
.input-container:focus-within {
  border-color: var(--menuActiveColor);
  box-shadow: 0 12px 34px rgba(0, 0, 0, 0.12);
}
/* 卡片上方的任务清单 / 预览区：有消息时与卡片同宽（通栏，不限制最大宽度） */
.input-area > .agent-todos-panel,
.input-area > .pending-queue-panel,
.input-area > .preview-area {
  box-sizing: border-box;
  width: 100%;
}
/* 空白聊天：卡片 / 引导提示 / 上方面板统一收窄居中，保证三者对齐 */
.chat-main.empty-chat .input-container,
.chat-main.empty-chat .model-setup-hint,
.chat-main.empty-chat .empty-chat-hint,
.chat-main.empty-chat .input-area > .agent-todos-panel,
.chat-main.empty-chat .input-area > .pending-queue-panel,
.chat-main.empty-chat .input-area > .preview-area {
  width: min(820px, calc(100% - 20px));
  margin-left: auto;
  margin-right: auto;
}

/* 输入框拖动缩放条 - 完全不可见，仅悬停改变光标；
   绝对定位叠加在输入区顶部，不占布局高度（避免输入框上方多出一条空白挡住消息） */
.input-resize-handle {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 4px;
  z-index: 2;
  cursor: row-resize;
  user-select: none;
}

.step-info-container {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 5px;
  flex-wrap: wrap;
  gap: 5px;
}

.step-indicator {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  padding: 6px 10px;
  border-radius: 8px;
  animation: pulse 2s infinite;
  flex-shrink: 0;
}

.step-indicator.step-sending {
  background-color: rgba(52, 152, 219, 0.1);
  color: #3498db;
  border: 1px solid rgba(52, 152, 219, 0.2);
}

.step-indicator.step-retrieving {
  background-color: rgba(243, 156, 18, 0.1);
  color: #f39c12;
  border: 1px solid rgba(243, 156, 18, 0.2);
}

.step-indicator.step-thinking {
  background-color: rgba(46, 204, 113, 0.1);
  color: #2ecc71;
  border: 1px solid rgba(46, 204, 113, 0.2);
}

.step-indicator.step-generating {
  background-color: rgba(155, 89, 182, 0.1);
  color: #9b59b6;
  border: 1px solid rgba(155, 89, 182, 0.2);
}

.step-indicator.step-skill-matching {
  background-color: rgba(52, 152, 219, 0.1);
  color: #3498db;
  border: 1px solid rgba(52, 152, 219, 0.2);
}

.step-indicator.step-skill-executing {
  background-color: rgba(155, 89, 182, 0.1);
  color: #9b59b6;
  border: 1px solid rgba(155, 89, 182, 0.2);
}

.step-indicator.step-executing {
  background-color: rgba(46, 204, 113, 0.1);
  color: #2ecc71;
  border: 1px solid rgba(46, 204, 113, 0.2);
}

.step-indicator.step-progress {
  background-color: rgba(52, 152, 219, 0.1);
  color: #3498db;
  border: 1px solid rgba(52, 152, 219, 0.2);
}

.step-indicator.step-error {
  background-color: rgba(231, 76, 60, 0.1);
  color: #e74c3c;
  border: 1px solid rgba(231, 76, 60, 0.2);
}

.step-indicator.step-success {
  background-color: rgba(46, 204, 113, 0.1);
  color: #2ecc71;
  border: 1px solid rgba(46, 204, 113, 0.2);
}

.step-indicator.step-info {
  background-color: rgba(52, 152, 219, 0.1);
  color: #3498db;
  border: 1px solid rgba(52, 152, 219, 0.2);
}

.step-indicator.step-testing {
  background-color: rgba(52, 152, 219, 0.1);
  color: #3498db;
  border: 1px solid rgba(52, 152, 219, 0.2);
}

.step-indicator.step-workflow {
  background-color: rgba(52, 152, 219, 0.1);
  color: #3498db;
  border: 1px solid rgba(52, 152, 219, 0.2);
}

.step-indicator.step-skill {
  background-color: rgba(155, 89, 182, 0.1);
  color: #9b59b6;
  border: 1px solid rgba(155, 89, 182, 0.2);
}

.step-indicator i {
  font-size: 12px;
}

@keyframes pulse {
  0% { opacity: 0.9; }
  50% { opacity: 1; }
  100% { opacity: 0.9; }
}

.retrieval-stats {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 10px;
  background-color: rgba(52, 152, 219, 0.05);
  border: 1px solid rgba(52, 152, 219, 0.1);
  border-radius: 8px;
  padding: 4px 8px;
  margin-left: auto;
  flex-shrink: 0;
}

.retrieval-stats .stat-item {
  display: flex;
  align-items: center;
  gap: 4px;
  color: var(--fontColor);
  white-space: nowrap;
}

.retrieval-stats .stat-item i {
  font-size: 10px;
  color: var(--fontActiveColor);
}

.retrieval-stats .stat-item span {
  font-weight: bold;
  color: var(--fontActiveColor);
}

.message-input {
  box-sizing: border-box;
  width: 100%;
  min-height: 42px;
  max-height: 240px;
  font-size: 12px;
  /* 内边距与卡片一致地保持紧凑（文字区左右对称，不再留 20px 右侧空白） */
  padding: 6px 6px 2px;
  line-height: 1.4;
  /* 文字输入区：无边框，背景与下方下拉框一致（正常背景色） */
  border: 0;
  border-radius: 6px;
  background-color: var(--backgroundColor);
  resize: none;
  overflow-y: auto;
}

.input-controls {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 5px;
  /* 与输入框保持固定间距（空态卡片 / 常规态一致） */
  margin-top: 4px;
  /* 窗口/侧栏变窄时控件一行放不下：换行而不是溢出卡片
     （以前 nowrap + 不换行，工作区/模式/模型/附件/语音/发送 一排全是固定宽，窄面板一定溢出） */
  flex-wrap: wrap;
  row-gap: 4px;
  min-width: 0;
  max-width: 100%;
}
/* 可压缩的 chip：标题过长时让文字省略，别把整行顶出面板 */
.input-controls .composer-chip,
.input-controls .mode-linked-chip,
.input-controls .model-chip {
  min-width: 0;
  max-width: 100%;
}

/* 输入行操作控件（对话模式 / 附件 / 语音 / 发送）：统一为**无边框**控件——
   去掉边框与深色盒底，只保留图标 / 下拉；空聊天（居中卡片）与常规态外观完全一致，
   悬停 / 激活才给底色反馈。高度也统一（原本下拉 31px、按钮 23px 看着不齐）。 */
.input-controls .button,
.input-controls .mode-select {
  height: 29px;
  border-radius: 4px;
  box-shadow: none;
  color: var(--fontColor);
}
/* 图标按钮：无边框、透明底（幽灵样式） */
.input-controls .button {
  background-color: transparent;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 7px;
}
/* 下拉框：与左下角「工作区选择」完全同一套观感（同高、同边框、同底色、同字号） */
.input-controls .mode-select {
  height: 29px;
  padding: 0 8px;
  border: 1px solid var(--borderColor);
  border-radius: 4px;
  background-color: var(--menuColor);
  font-size: 11px;
  box-sizing: border-box;
}
.input-controls .button:hover:not(.send-disabled):not(.disabled) {
  background-color: var(--menuActiveColor);
  color: var(--fontActiveColor);
}
/* 下拉框悬浮：与工作区 chip 一致，只变边框/文字色 */
.input-controls .mode-select:hover:not(:disabled) {
  background-color: var(--menuColor);
  border-color: var(--fontActiveColor);
  color: var(--fontActiveColor);
}

/* 发送/语音等右侧操作组：整组贴到输入行最右侧（吃掉左侧空白），宽度按内容，不拉伸占满 */
.input-controls .input-right-group {
  margin-left: auto;
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 5px;
}
.input-controls .send-button {
  flex: 0 0 auto;
  min-width: 30px;
}

/* 生成状态 / 连接测试 / 执行提示 / 检索统计（原在输入框上方）：
   现占附件按钮右侧的空白，样式与输入卡片统一 —— 无边框、无深色底，只用弱化的文字色，
   过长时省略（不把右侧的语音/发送挤走）。 */
.input-controls .step-info-container {
  flex: 1 1 auto;
  min-width: 0;
  margin: 0;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  flex-wrap: nowrap;
  gap: 6px;
  overflow: hidden;
}
/* 状态图标：与附件按钮同尺寸（28px 方型幽灵控件），只显示图标，完整提示在 title 上 */
.input-controls .step-info-container .step-indicator {
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  min-width: 28px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background-color: transparent;
  animation: none;
  color: var(--fontActiveColor);
  opacity: .8;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: default;
}
.input-controls .step-info-container .step-indicator i {
  margin: 0;
  font-size: 13px;
}
/* 错误提示：保持红色 + 可点击关闭 */
.input-controls .step-info-container .step-indicator.step-error {
  color: #e74c3c;
}
.input-controls .step-info-container .step-indicator.clickable {
  cursor: pointer;
}
.input-controls .step-info-container .retrieval-stats {
  flex: 0 0 auto;
  margin-left: auto;
  padding: 0;
  border: 0;
  background-color: transparent;
  opacity: .6;
}

.parameter {
  display: flex;
  align-items: center;
  font-size: 11px;
  color: var(--fontColor);
}

.parameter label {
  white-space: nowrap;
  min-width: 20px;
  padding: 0px;
}

.param-slider {
  width: 80px;
  height: 4px;
  background: var(--borderColor);
  border-radius: 2px;
  outline: none;
}

.param-slider::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--fontActiveColor);
  cursor: pointer;
}

.checkbox-label {
  display: flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
  white-space: nowrap;
  padding: 0;
  font-size: 11px;
}

.checkbox-label input[type="checkbox"] {
  width: 12px;
  height: 12px;
  margin: 0;
}

.button.active {
  background-color: var(--menuActiveColor);
  color: var(--fontActiveColor);
}

.button.workflow-running,
.button.execution-active {
  animation: pulse-execution 2s infinite;
}

.button.workflow-error {
  background-color: rgba(231, 76, 60, 0.2);
  color: #e74c3c;
}

.button.execution-loading {
  background-color: rgba(155, 89, 182, 0.2);
  color: #9b59b6;
  animation: pulse-skill-button 2s infinite;
}
.unit-decision-info{
  font-size: 10px;
  color: var(--fontColor);
  background-color: rgba(0, 0, 0, 0.02);
  padding: 4px;
}

.message-right-info {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 10px;
  color: var(--borderColor);
  flex-shrink: 0;
}

/* 知识召回入口：每条助手消息一个，点击在右侧栏打开对应轮次 */
.kb-recall-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 0 5px;
  height: 18px;
  border: 1px solid var(--borderColor);
  border-radius: 9px;
  color: var(--fontColor);
  cursor: pointer;
  user-select: none;
  transition: border-color .15s, color .15s, background-color .15s;
}
.kb-recall-badge:hover,
.kb-recall-badge.active {
  border-color: var(--fontActiveColor);
  color: var(--fontActiveColor);
  background: var(--menuActiveColor);
}
.kb-recall-badge .fa { font-size: 9px; }

/* Token 统计样式 */
.token-stats {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 10px;
  color: var(--borderColor);
  padding: 1px 6px;
  border-radius: 10px;
  cursor: help;
  transition: all 0.2s ease;
}

.token-count {
  display: flex;
  align-items: center;
  gap: 3px;
}

.token-count i {
  font-size: 9px;
}

.token-speed {
  display: flex;
  align-items: center;
  gap: 3px;
}

.token-speed i {
  font-size: 9px;
}

.token-speed-split {
  gap: 7px;
  flex-wrap: wrap;
}

.token-speed-part {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  white-space: nowrap;
}

/* 窄窗口只留一个速度图标，完整读数放进 title */
.token-speed-compact {
  display: inline-flex;
  align-items: center;
  cursor: default;
}

/* 消息时间 */
.message-time {
  font-size: 10px;
  color: var(--fontColor);
  flex-shrink: 0;
}

/* 消息头部布局调整 */
.message-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 4px;
  font-size: 10px;
  color: var(--borderColor);
  position: relative;
  flex-wrap: wrap;
  gap: 4px;
}

.message-role {
  font-weight: bold;
  color: var(--fontColor);
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  flex: 1;
}

@keyframes pulse-execution {
  0% { box-shadow: 0 0 0 0 rgba(52, 152, 219, 0.4); }
  70% { box-shadow: 0 0 0 4px rgba(52, 152, 219, 0); }
  100% { box-shadow: 0 0 0 0 rgba(52, 152, 219, 0); }
}

@keyframes pulse-skill-button {
  0% { box-shadow: 0 0 0 0 rgba(155, 89, 182, 0.4); }
  70% { box-shadow: 0 0 0 4px rgba(155, 89, 182, 0); }
  100% { box-shadow: 0 0 0 0 rgba(155, 89, 182, 0); }
}

/* 手机模式（细长窗口「高宽比 > 16:9，如安卓竖屏」或窗口宽度过窄）：聊天列表与对话区不再并排，
   而是各自占满整屏互相切换——进主页先看到整屏聊天列表，点某条对话进整屏对话，对话区左上角
   fa-bars 再回到列表。由 home.vue 切换 .narrow 类（高宽比见 useTallLayout，宽度断点见 MOBILE_MAX_WIDTH）。
   宽度与内容都由 --chat-sidebar-w 推导，这里把它改成整屏宽即可；不加过渡，避免整屏切换时
   出现「列表滑动、对话已铺满」的半截画面。 */
.ai-chat-container.narrow {
  --chat-sidebar-w: 100%;
}
.ai-chat-container.narrow .chat-sidebar {
  border-right-width: 0;
  transition: none;
}
/* 列表占据整屏时隐藏对话区（含它顶部的 fa-bars），两者互斥 */
.ai-chat-container.narrow .chat-main:not(.sidebar-hidden) {
  display: none;
}

/* 响应式调整：窄屏字号微调（与脚本里的手机模式阈值 MOBILE_MAX_WIDTH 是两件事，
   这里只做尺寸微调，手机模式的整屏切换见 .narrow）；侧栏宽度保持 220px 不再变窄 */
@media (max-width: 768px) {
  .step-indicator {
    font-size: 10px;
    padding: 4px 8px;
  }
  
  .param-slider {
    width: 40px;
  }

  .retrieval-stats {
    font-size: 9px;
    gap: 8px;
    padding: 3px 6px;
  }
  
  .retrieval-stats .stat-item {
    gap: 3px;
  }
  
  .retrieval-stats .stat-item i {
    font-size: 9px;
  }
  
  .kb-tags-container {
    font-size: 10px;
  }
  
  .kb-tag {
    max-width: 150px;
    padding: 1px 4px;
  }
  
  .tag-label {
    font-size: 9px;
  }
  
  .tag-similarity {
    font-size: 8px;
    min-width: 25px;
  }
  
  .kb-detail-item {
    font-size: 9px;
  }
  
  .detail-label {
    max-width: 60%;
  }
  
  .typing-dots-inline {
    margin-left: 4px;
  }
  
  .typing-dots-inline span {
    width: 3px;
    height: 3px;
  }
  
  .stats-grid {
    grid-template-columns: repeat(2, 1fr);
  }

  .unit-type {
    min-width: 50px;
  }
}

/* 右键菜单样式 */
.context-menu-overlay {
  position: fixed;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  z-index: 999;
}

/* 菜单主体外观（底色 / 字号 / 行高 / 圆角 hover / 二级菜单 / 宽度）不在本组件重复定义：
   三个菜单（消息 / 聊天列表 / 分支树）统一复用 style.css 的「知识管理紧凑右键菜单」
   （.knowfile-menu 变体）+ panel.vue 的 .ctx-narrow 宽度，与文件树面板完全一致。
   这里只保留主页独有的两块：分组小标题、勾选图标。 */

.chat-nav-menu .chat-nav-section {
  padding: 2px 8px 4px;
  font-size: 10px;
  line-height: 16px;
  color: var(--fontColor);
  opacity: 0.55;
  user-select: none;
}

/* 勾选图标：共享规则把 .menu-item i 固定成 12px 宽，这里放开让它按图标自身大小显示 */
.chat-nav-menu .menu-item .chat-nav-check {
  width: auto;
  font-size: 11px;
  opacity: 0.9;
}

/* ====== 聊天列表右键菜单：一级项 + 二级子菜单 ======
   一级项右侧显示当前值 + 右箭头，悬停 / 点击展开子菜单（子菜单相对一级项定位，
   不再让所有选项挤在同一层）。 */
.chat-nav-menu .chat-nav-item {
  position: relative;
}
/* 右键工作区分组时置顶的「在文件夹中显示」：与下面的排列/排序项分开一层 */
.chat-nav-menu .chat-nav-ws-item {
  border-bottom: 1px solid var(--borderColor);
  margin-bottom: 3px;
  padding-bottom: 5px;
}
.chat-nav-menu .chat-nav-current {
  margin-left: auto;
  max-width: 96px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 10px;
  opacity: 0.5;
}
.chat-nav-menu .chat-nav-arrow {
  width: auto;
  margin-left: 2px;
  font-size: 11px;
  opacity: 0.55;
}
.chat-nav-menu .chat-nav-submenu {
  /* 覆盖共享 .context-menu 的 fixed 定位：子菜单要贴着所属一级项 */
  position: absolute;
  left: 100%;
  top: -5px;
  z-index: 100001;
  min-width: 210px;
  max-height: 280px;
  overflow-y: auto;
}
/* 窗口右边空间不足时向左展开 */
.chat-nav-menu .chat-nav-submenu.submenu-flip {
  left: auto;
  right: 100%;
}

/* ---------- 外部会话导入（微信等渠道） ---------- */
.external-sessions-mask {
  position: fixed;
  inset: 0;
  z-index: 100002;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.35);
}
.external-sessions-panel {
  width: min(560px, calc(100vw - 32px));
  max-height: min(72vh, 640px);
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 16px;
  border-radius: 12px;
  border: 1px solid var(--borderColor);
  background: var(--backgroundColor);
  color: var(--fontColor);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.28);
}
.external-sessions-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.external-sessions-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
  font-weight: 600;
}
.external-sessions-count {
  min-width: 20px;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 400;
  text-align: center;
  background: var(--menuActiveColor);
  color: var(--fontColor);
}
.external-sessions-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.external-sessions-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--borderColor);
  background: transparent;
  color: var(--fontColor);
  font-size: 12px;
  cursor: pointer;
}
.external-sessions-btn:hover:not(:disabled) {
  background: var(--menuActiveColor);
}
.external-sessions-btn:disabled {
  opacity: 0.6;
  cursor: default;
}
.external-sessions-hint {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  opacity: 0.7;
}
.external-sessions-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 28px 12px;
  font-size: 13px;
  opacity: 0.7;
}
.external-sessions-error {
  color: #e5484d;
  opacity: 1;
}
.external-sessions-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-y: auto;
  min-height: 0;
}
.external-sessions-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  padding: 10px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.external-sessions-row:hover {
  background: var(--menuActiveColor);
  border-color: var(--borderColor);
}
.external-sessions-row-main {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.external-sessions-row-title {
  font-size: 13px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.external-sessions-row-preview {
  font-size: 12px;
  opacity: 0.65;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.external-sessions-row-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  font-size: 11px;
  opacity: 0.65;
}
.external-sessions-imported {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--menuActiveColor);
  font-size: 10px;
  opacity: 0.9;
}

</style>
