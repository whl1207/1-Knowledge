/**
 * chat.ts — 聊天领域类型（从 home.vue 抽出，避免巨型组件承载类型定义）
 *
 * 依赖：DslDocument 来自工作流 DSL 层（仅类型引用）。
 * 供 home.vue 与各 composables（useChatSessions / useChatSend / ...）共用。
 */

import type { DslDocument } from '@/features/workflow/dsl/types'
import type { EditDiffPreview } from '@/shared/editDiff'
import type { PtcRunPreview } from '@/types/tool'
import type { ChatDockState } from '@/shared/chatDock'
import type { AgentGoal } from '@/types/agent'
import type { ApprovalPolicy, PermissionPresetId, SandboxMode } from '@/shared/permissionPolicy'

/** 聊天模式（每条聊天独立）
 *  code = 旧「主页 PTC 模式」（已下线，存档载入时迁移为 agent + 内置「PTC 智能体」预设，见 home.vue loadChatsFromStorage） */
export type ChatMode = 'normal' | 'retrieval' | 'workflow' | 'skill' | 'agent' | 'agent2' | 'swarm' | 'code'

/** 知识库相关片段（检索结果展示） */
export interface RelevantBlock {
  label: string
  content: string
  similarity: number
  summaryScore?: number
  sliceScore?: number
}

/** 统一的执行单元接口（技能步骤 / 工作流节点的统一展示形状） */
export interface ExecutionUnit {
  id: string | number
  status: 'pending' | 'running' | 'success' | 'error' | 'cancelled'

  // 技能步骤字段
  stepType?: string
  description?: string

  // 通用字段
  /** 工具入参（智能体模式工具调用展示） */
  args?: any
  result?: any
  resultPreview?: string
  streamContent?: string
  error?: string
  /** UI 专用差异预览（编辑类工具；来自工具结果 preview，不进模型上下文） */
  preview?: EditDiffPreview | PtcRunPreview

  // 时间信息
  startTime?: number
  endTime?: number
}

/** 工作流单元接口（扩展自 ExecutionUnit） */
export interface WorkflowUnit extends ExecutionUnit {
  name?: string
  nodeType?: string
  decisionInfo?: string
}

/** 上传项：图片或解析后的文件 */
export interface UploadItem {
  kind: 'image' | 'file'
  data: string | Uint8Array | ArrayBuffer // 图片数据(base64)或空字符串
  name: string
  size: number
  /** 文件在磁盘上的真实路径（桌面端拖入 / 选择时记录；网页 / 安卓 / 虚拟来源为空） */
  path?: string
  parsedContent?: string // 文件解析后的文本内容
  charCount?: number // 解析后的字符数
}

/** present 声明的交付文件（只记录路径与说明，不复制内容） */
export interface ChatDeliverable {
  path: string
  description?: string
  turn?: number
}

/** 聊天消息 */
export interface ChatMessage {
  role: 'user' | 'assistant' | 'system'
  content: string
  timestamp: number
  /** 定时任务投递到目标聊天的用户消息：taskId 与发生时刻，用于执行归属与幂等对账 */
  scheduleId?: string
  scheduleAt?: string
  model?: string
  kbInfo?: {
    kbPath: string
    relevantBlocks?: RelevantBlock[]
    debugInfo?: any
  }

  // 统一的执行相关字段
  executionType?: 'workflow' | 'skill'
  isExecuting?: boolean
  /** 流式输出中：true 时用纯文本渲染（避免每个 chunk 全量 markdown 重解析导致卡顿），结束置 false 渲染 markdown */
  streaming?: boolean
  /** 停止中：已请求取消，等待主进程发出最后的 tool/step 事件收口 */
  stopping?: boolean
  executionName?: string
  executionUnits?: (ExecutionUnit | WorkflowUnit)[]
  /** 时间线每次实际变更自增：供 v-memo 精确跳过未变化的历史消息。 */
  executionUnitsVersion?: number
  /** 本轮 present 声明的交付文件（去重后按首次声明顺序；仅助手消息） */
  deliverables?: ChatDeliverable[]
  executionProgress?: {
    completed: number
    total: number
  }
  executionTime?: number
  executionStats?: {
    total: number
    success: number
    failed: number
    time: number
    errors?: Array<{ id: string | number; name: string; error: string }>
  }

  // 添加图片支持
  images?: Array<string | Uint8Array | ArrayBuffer>

  // 上传的文件附件（仅用户消息）
  fileAttachments?: Array<{
    name: string
    content: string
    charCount: number
    /** 磁盘真实路径：智能体 / 集群模式只注入它，正文由模型用文件工具按需读取 */
    path?: string
  }>

  tokenStats?: {
    promptTokens: number // 输入 token 数
    completionTokens: number // 输出 token 数
    totalTokens: number // 总 token 数
    speed?: number // 右上角展示速度：优先解码速度 (tokens/秒)
    /** 预填充速度（promptTokens / 首 token 延迟） */
    prefillSpeed?: number
    /** 解码速度（completionTokens / 首 token 之后的生成耗时） */
    decodeSpeed?: number
    /** 首 token 延迟（毫秒） */
    ttftMs?: number
    /** 解码阶段耗时（毫秒） */
    decodeMs?: number
    duration?: number // 生成耗时 (毫秒)
    /** 输入中命中「前缀缓存」的 token 数（来源不报缓存时为 undefined） */
    cachedTokens?: number
    /**
     * 本会话 / 本轮的输入 token 之和（缓存命中率的分母）。
     * 智能体消息：本 turn 所有 step 的 prompt 之和；普通聊天：等于 promptTokens。
     */
    promptTokensTotal?: number
    /** 来源是否回报了缓存字段（0 命中也是有效信息：显示 0% 而不是「不显示」） */
    cacheReported?: boolean
  }

  /**
   * 智能体消息的轮 / 步（右上角「第 N 轮 · 第 M 步」）：
   * 最后一条 assistant 消息上的值即为最近一次（或正在进行的）执行的进度。
   */
  agentTurn?: number
  agentStep?: number

  // 联网搜索信息（DeepSeek Responses API 等服务端联网）
  webSearch?: {
    status: 'idle' | 'searching' | 'completed'
    query?: string
    results?: Array<{ title?: string; url?: string; snippet?: string; content?: string }>
  }

  _startTime?: number
  /** 主进程 AI 会话 id（断线续传用） */
  requestId?: string
  /** 智能体主进程会话 id（agentBridge view id；供运行状态对账 / 切模块重进恢复 / 停止映射） */
  agentViewId?: string
  /**
   * 该用户消息是在智能体**运行中**作为「引导」（steer）发送的：
   * 不打断当前执行，在下一个 step 边界被智能体读取（气泡上显示「引导」标记）。
   */
  steer?: boolean
  /**
   * 智能体会话启动时注入的固定上下文（system prompt + 工具 schema + 种子历史）的估算 token 数。
   * 这些内容不落在消息正文上（主进程持有），后端未回传 usage 时上下文圆环靠它估算（见 lib/contextUsage）。
   */
  ctxSeedTokens?: number
  /**
   * 本会话的「估算校准系数」键（`来源::模型`）：主进程实测到真实/估算比值后，渲染层据此
   * 记忆系数供后续会话与聊天模式复用（见 lib/contextUsage 的 getTokenScale / rememberTokenScale）。
   */
  ctxScaleKey?: string

  // 深度思考（<think>…</think>，Qwen3/vLLM 等）
  /** 思考内容（从正文剥离，单独折叠展示） */
  reasoning?: string
  /** 思考块手动折叠状态（用户点击后固化；未设置时按“思考中展开/出结果折叠”自动判定） */
  thinkCollapsed?: boolean

  /** 集群模式：本消息来自某成员的本次发言（成员汇报气泡） */
  swarmAgent?: {
    /** 成员下标；-1 = 系统/群主（中立 LLM） */
    idx: number
    /** 成员显示名（用于头像色与标题） */
    name: string
    /** 该成员本次调用序号（同一成员多次发言时递增） */
    seq?: number
    /** 本次调用状态（供头像 spinner / 失败标记） */
    status?: 'running' | 'done' | 'error'
    /** Agent Teams：本条汇报归属的任务 id（看板↔气泡联动） */
    taskId?: string
  }

  /** Agent Teams：本消息是一条协议通信（send_message 投影，折叠通信条） */
  swarmComm?: {
    /** 接收方显示名（'*' = 广播） */
    to: string
    kind: 'request' | 'inform' | 'handoff' | 'question' | 'reply'
    /** 一句话摘要（时间线展示） */
    summary: string
  }

  /** Agent Teams：本消息是协议生命周期事件（team_spawn / team_shutdown / task 变更等，折叠细条） */
  swarmProtocol?: { kind: string; text: string }

  /** Agent Teams：产出物卡片（post_artifact 预留） */
  swarmArtifact?: { name: string; path: string; bytes: number }
}

/** 每条聊天的独立配置 */
export interface ChatConfig {
  llmType: string
  model: string
  temperature: number
  maxTokens: number
  stream: boolean
  functionIndex: number
  /**
   * 本聊天的「思考强度」覆盖（模型选择面板里改；缺省 / undefined = 跟随「设置 → 模型」的全局值）。
   * none = 关闭深度思考；low/medium/high/max = 逐级加强（不支持该档位的后端由 ai-core 自动降级）。
   */
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high' | 'max'
  /** 输入区「权限」选择器：预设把沙箱模式与审批策略捆绑；切换只影响当前聊天（对齐 DSH session pin） */
  permissionPreset?: PermissionPresetId
  /** 本聊天固化的沙箱模式（canonical；旧存档缺失时从全局安全策略派生一次） */
  sandboxMode?: SandboxMode
  /** 本聊天固化的审批策略；子代理/定时运行固定为 never */
  approvalPolicy?: ApprovalPolicy
  kbPath?: string
  kbTopK?: number
  /** 知识库检索策略：similarity=相似度, ontology=本体, multiHop=多跳, community=社区, agentic=Agentic */
  retrievalStrategy?: string
  /** 浏览器模式（LAN 共享）下知识库退化为上传文件内容 */
  kbFiles?: Array<{ name: string; content: string; charCount: number }>
  /** 浏览器模式（LAN 共享）：使用主机「局域网共享→知识库目录」中的现有 .kb（只存引用，不落盘内容） */
  sharedKb?: { name: string; size?: number }
  workflowPath?: string
  workflowData?: DslDocument
  /** Agent 预设模式：选中的预设 id（mode='agent' 时生效） */
  presetId?: string
  /**
   * 智能体预设「跟随默认」时，用户是否在聊天右上角手动改过来源 / 模型。
   * false / 缺省 = 这个聊天跟随全局「设置 → 模型」的当前值（换来源后自动跟上）；
   * true = 用户显式选过，聊天配置里的 llmType / model 就是这个聊天的覆盖值。
   * 旧存档没有该字段 → 按「跟随全局」处理，避免历史遗留的 llmType / model 把全局换模型钉死。
   */
  llmPinned?: boolean
  /** 浏览器模式（LAN 共享）：选用的智能体（主机开放的 Agent 预设 id；'general'/空 = 通用智能体） */
  guestAgentId?: string
  /** 自定义来源：绑定的来源索引（llmType='custom' 时生效；缺省用设置页当前激活来源） */
  customSourceIndex?: number
  /** 集群模式：参与本次对话的 Agent 预设 id 列表（有序 = 发言顺序）；不落预案文件，改预设即改成员 */
  swarmPresetIds?: string[]
  /** 集群模式：运行方式等选项（随对话保存，不做群内成员特化） */
  swarmOptions?: {
    /**
     * 运行方式：
     * - auto=全员响应（默认）/ debate=辩论
     * - team=**项目组**（Agent Teams 范式：Lead 编排、任务板、结构化通信）
     * 注：旧的 host（群主撮合）档位已下线，读到时回落为 auto
     */
    runMode?: 'auto' | 'debate' | 'team'
    /** 把群聊前文注入成员提示词（默认开） */
    injectHistory?: boolean
    /** 辩论轮数（runMode='debate' 时生效） */
    debateRounds?: number
  }
}

/** 聊天会话 */
export interface Chat {
  id: string
  /** 聊天存档结构版本（2 起带持久 agent 会话字段；旧存档不再自动迁移，由显式导入转换） */
  schemaVersion?: number
  /**
   * 本聊天复用的 agent 会话 id（跨轮持久会话）。
   * 旧存档没有该字段时保持 null：不做自动接管，也不提供旧版格式的显式导入。
   */
  agentSessionId?: string | null
  /** 创建设置会话时的配置签名（模型/系统提示/工具集变化时切新会话） */
  agentSessionSignature?: string | null
  /**
   * 外部渠道（微信等）的原始会话 id。
   * 仅用于「已导入」去重与溯源；不参与 agent 恢复（导入后的继续对话会新建会话并用历史做种子）。
   */
  externalSessionId?: string | null
  title: string
  /**
   * 标题来源标记（对齐 DSH 的 title provider 归属）：
   * - titleAuto=true：当前标题由自动流程（即时回退或 LLM 润色）写入，可继续被自动流程更新；
   * - titleRefined=true：首条用户消息触发的 LLM 润色已完成，不再重复请求；
   * - titlePinned=true：用户手动改过标题，自动流程不得覆盖。
   * 旧存档没有这些字段：非空 title 视为用户标题，保持不覆盖。
   */
  titleAuto?: boolean
  titleRefined?: boolean
  titlePinned?: boolean
  /**
   * 已归档（对齐 DSH 的 session 归档）：默认从聊天列表里隐藏，但**不删除**。
   * 右键聊天列表可临时「显示已归档的聊天」；切换显示不改动排序与保存位置。
   */
  archived?: boolean
  /**
   * 上下文压缩水位（两种来源共用同一个字段）：
   * - **普通聊天**（lib/agent/chatCompact.ts）：`summary` + `coveredCount` + `tokensBefore`，前 N 条不再发送；
   * - **智能体会话**：`tokensAfter`（摘要 + 保留尾部的估算）供上下文占用圆环在真实 usage 回来前立即更新，
   *   `usageSeen` 之后让位给真实值。
   */
  compaction?: {
    /** 智能体压缩：压缩后的请求历史估算 token */
    tokensAfter?: number
    /** 压缩完成时间（智能体压缩用它统计"之后新增的消息"） */
    at?: number
    /** 压缩完成时最后一条助手消息的 promptTokens（判断"新 usage 是否已回来"） */
    promptAt?: number
    usageSeen?: boolean
    /** 普通聊天压缩：结构化摘要与已覆盖的消息条数 */
    summary?: string
    coveredCount?: number
    tokensBefore?: number
  }
  messages: ChatMessage[]
  /** 来自外部 MCP 的智能体运行（Home 列表可据此加来源标识）。 */
  mcpRunId?: string
  mcpPresetId?: string
  mcpPresetName?: string
  mcpOrigin?: boolean
  /** 大会话首屏尾部窗口：true 时只含最近消息，保存前必须先换完整历史。 */
  __windowed?: boolean
  /** 当前尾部窗口读取的字节数；加载更早历史时按倍扩大。 */
  __windowBytes?: number
  /** 尾部窗口是否还有更早事件（false = 已是完整历史）。 */
  __hasMoreHistory?: boolean
  /** 尾部窗口第一条事件的 seq。 */
  __oldestSeq?: number
  config: ChatConfig
  createdAt: number
  online?: boolean
  isGenerating?: boolean
  /** 当前生成中的主进程 AI 会话 id（切模块/中断后重进续接） */
  activeRequestId?: string
  /**
   * 输入框草稿：**每个聊天各自保存**（DSH 同款——切走再切回来，输入框里还是自己没发完的内容）。
   * 随 chats 一起持久化，因此切模块 / 重启后草稿仍在。
   */
  draft?: string
  /**
   * 这个聊天自己的**激活工作区**（智能体的工作目录；空 = 跟随全局默认工作区 store.root）。
   * 每个聊天可以不同：切聊天不会互相改目录。见 shared/chatWorkspace.ts。
   */
  workspace?: string
  /**
   * true = 这个聊天明确选择「不使用工作区」（智能体没有工作目录，也不回落到全局默认）。
   * 与 workspace 互斥：设置其一时会清掉另一个。见 shared/chatWorkspace.ts。
   */
  noWorkspace?: boolean
  /**
   * 右侧栏（DSH 同款 dock）：**每个聊天各自保存**开关 / 宽度 / 标签页集合 / 当前标签。
   * 标签类型为 文件 / 终端 / 浏览器（见 shared/chatDock.ts）。随 chats 一起持久化。
   */
  dock?: ChatDockState
  mode: ChatMode // 每个聊天的独立模式
  // 分支对话相关
  parentId?: string // 父聊天 ID，根聊天为 undefined
  branchMsgIndex?: number // 从父聊天的第几条消息分支（消息索引）
  branchLabel?: string // 分支节点显示标签（从分支消息提取）
  /** 智能体（agent2）模式的执行展示：当前任务的待办清单（update_todo 维护） */
  agentTodos?: TodoItem[]
  /**
   * 智能体模式的执行计划（update_plan / exit_plan_mode 维护）。
   * 与 agentTodos 一起随聊天存档落盘：重开聊天时作为 `seedPlan` 交回新会话，
   * 使「只记日志、最后一条胜出」的状态在跨进程后依旧延续（见 agentPlanState.ts）。
   */
  agentPlan?: string | null
  /** 计划模式：只读调查，批准后才解除写文件 / 执行命令限制 */
  agentPlanMode?: boolean
  /** 会话级目标（create_goal / update_goal 维护；GoalBar 与自动轮次） */
  agentGoal?: AgentGoal | null
  /**
   * 待用户裁决的计划评审（exit_plan_mode）——**聊天存档级的恢复源**。
   *
   * 进程重启后主进程的挂起评审已经消失，但这条记录还在：界面据此把弹窗重新摆出来，
   * 用户的选择会补记进会话日志（`plan/review-result`），并作为 `planDecision`
   * 交给下一次开场的新会话。回答后本字段清空。
   */
  pendingPlanReview?: { reviewId: string; plan: string; sessionId: string } | null
  /**
   * 「补答的评审裁决」：会话已经结束、用户事后才回答的那条决策。
   * 下一次创建 agent 会话时作为 `seedPlanDecision` 注入（写成一条已记录的 user 消息），
   * 注入后即清空——避免每轮重复投递同一条裁决。
   */
  planDecision?: { verdict: string; feedback?: string; plan?: string }
  /** 智能体模式最近一次工具调用快照（供输入区右侧展示；null 表示无） */
  agentLastTool?: { name: string; status: string; summary?: string } | null
}

/** Agent 待办项（与 types/agent.ts 的 TodoItem 对齐的展示形状） */
export interface TodoItem {
  id: string
  title: string
  status: 'pending' | 'running' | 'done' | 'cancelled'
  detail?: string
}

/** 知识库检索统计 */
export interface RetrievalStats {
  totalBlocks: number
  returnedBlocks: number
  maxSimilarity: string
  averageSimilarity?: string
}
