/**
 * ipc-registry.ts — IPC 通道收编（命名空间注册 + 统一错误信封）
 *
 * 借鉴 DeepSeek-Harness 的命令/能力分层思想：
 * - 每个新通道形如 `<namespace>:<method>`（agent:create / sessionLog:derive …）；
 * - 统一返回 `{ ok, data } | { ok: false, error: { code, message } }`，
 *   渲染进程 `invokeIpc()` 解包并抛出带 code 的 `IPCError`；
 * - 注册集中在 `registerNamespacedIpc()`，一次调用挂载全部新通道；
 * - 既有 80+ 个裸通道（loadSkills / ai:start / executeShell …）保持原样，
 *   迁移清单见 docs/subsystems/ipc.md。
 */

import { ipcMain, BrowserWindow, app, type IpcMainInvokeEvent } from 'electron'
import * as path from 'node:path'
import * as fs from 'node:fs'
import { IPCError, toIpcError, type IpcResponse } from '@/types/ipc'
// 开发模式判定（唯一来源；见 run-mode.ts）
import { DEV_SERVER_URL } from './run-mode'
import * as aiService from './ai-service'
import * as agentLoop from './agent-loop'
import { sessionLog } from './session-log'
import { skillService } from './skill-service'
import { installSkillFolder } from './skill-install'
import { toolRegistry } from '@/shared/toolRegistry'
import { jobRegistry } from './job-registry'
import { credentialStore } from './credentials'
import { generateSdkDocs } from './code-sdk'
import * as usageLog from './usage-log'
import * as chatStore from './chat-store'
import { startAgentPresetWatch, stopAgentPresetWatch } from './agent-preset-watch'
import { syncAgentMcpPresets, getAgentMcpLimits, setAgentMcpLimits, setAgentMcpFocus, getAgentMcpSnapshot, getAgentMcpStatusTable } from './agent-mcp-service'
import { recordTiming } from './timing-log'
import * as schedule from './schedule-service'
import { cuaService } from './cua-service'
import { closeCachedKbVectorStore, isVectorStoreAvailable, kbdbPathFor, openCachedKbVectorStore, vectorStoreAvailability } from './kb-vector-store'
import { streamSlimLegacyKb } from './kb-stream-slim'
import { getSubagentCatalog, resumeSubagentForParent, closeSubagentForParent, disposeSubagentsForOwner } from './tools'

type IpcHandler = (payload: any, event: IpcMainInvokeEvent) => Promise<any> | any

const handlers = new Map<string, IpcHandler>()

/** 已经触发过「归档准入」的聊天 id（避免每次保存都重复删除任务） */
const archivedSeen = new Set<string>()

/**
 * 把任意值净化为纯 JSON（structured clone 安全）。
 * 防御纵深：即使渲染进程（旧 preload / 未走 JSON 净化的调用方）把 Vue
 * reactive proxy、类实例等非克隆对象送进来，也在此处被剥掉；返回值同理，
 * 避免主进程返回非克隆对象导致 `An object could not be cloned`。
 */
function toPlainJson(value: unknown): unknown {
  if (value === undefined) return undefined
  const text = JSON.stringify(value)
  if (text === undefined) return undefined
  return JSON.parse(text)
}

/** 同上，供推送类通道使用（`plugin:event` 的载荷要先净化再 send，否则会撞克隆错误） */
export function toPlainPayload(value: unknown): unknown {
  return toPlainJson(value)
}

/**
 * 只允许「应用自己的顶层文档」调用 IPC。
 *
 * 背景：渲染层会显示用户文件 / 模型输出 / 网页预览；一旦内容层被 XSS 击穿，
 * `window` 上的 IPC 桥就是权限放大器。这里做两道最低成本的边界：
 * 1. 拒绝子 frame（iframe / webview 内嵌页面）；
 * 2. 只接受 file:// 应用文档与本地 dev server 的 http 页面。
 *
 * 注意：不校验具体路由（hash 会变），只校验 origin/scheme；插件与自己开的窗口
 * 仍是同一份应用文档，因此不受影响。
 */
function isTrustedIpcSender(event: IpcMainInvokeEvent): boolean {
  try {
    const frame = event.senderFrame
    // 子 frame 一律拒绝（网页预览 / iframe 内的脚本不应拿到宿主 IPC）
    if (frame && frame.parent) return false
    const url = String(frame?.url || event.sender.getURL() || '')
    if (!url) return false
    if (url.startsWith('file://')) return true
    if (DEV_SERVER_URL && url.startsWith(DEV_SERVER_URL)) return true
    if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(url)) return true
    return false
  } catch {
    return false
  }
}

/** 注册一个命名空间通道；返回注销函数。重复注册直接抛错（fail-loud）。 */
export function registerIpc(channel: string, handler: IpcHandler): () => void {
  if (handlers.has(channel)) {
    throw new Error(`[ipc-registry] 通道重复注册: ${channel}`)
  }
  handlers.set(channel, handler)
  ipcMain.handle(channel, async (event, payload): Promise<IpcResponse<any>> => {
    try {
      if (!isTrustedIpcSender(event)) {
        throw new IPCError('FORBIDDEN', `拒绝来自不受信任文档的 IPC 调用: ${channel}`)
      }
      // 入参净化：结构化克隆前剥掉一切非 JSON 值
      const plainPayload = toPlainJson(payload)
      const data = await handler(plainPayload, event)
      // 返回值净化：避免把非克隆对象（如类实例、Proxy）发回渲染进程
      return { ok: true, data: toPlainJson(data) }
    } catch (err) {
      console.error(`[ipc] ${channel} 失败:`, err)
      return { ok: false, error: toIpcError(err) }
    }
  })
  return () => {
    handlers.delete(channel)
  }
}

/** 向所有窗口广播（用于 agent:event / skill:change 等推送通道） */
export function sendToAll(channel: string, payload: unknown): void {
  // 与 registerIpc 同样的净化：广播载荷也必须是纯 JSON，避免推送时
  // structured clone 失败（An object could not be cloned）。字符串/数字走快路径。
  const safe =
    typeof payload === 'string' || typeof payload === 'number' || payload === null || payload === undefined
      ? payload
      : toPlainJson(payload)
  BrowserWindow.getAllWindows().forEach((w) => {
    if (!w.isDestroyed()) w.webContents.send(channel, safe)
  })
}

/** 挂载全部命名空间通道（app ready 时调用一次） */
export function registerNamespacedIpc(): void {
  // ---------------- agentPresets:*（预设文件懒监听，只推变化路径） ----------------
  registerIpc('agentPresets:watch', async (payload) => {
    const dir = String(payload?.dir || '')
    return startAgentPresetWatch(dir, (paths) => sendToAll('agentPresets:changed', { dir, paths }))
  })
  registerIpc('agentPresets:unwatch', () => {
    stopAgentPresetWatch()
    return { ok: true }
  })
  /** 渲染层把「允许 MCP」的预设快照同步给主进程（agent_run 用 preset_id 选择） */
  registerIpc('agentPresets:sync', async (payload) => syncAgentMcpPresets(payload))
registerIpc('agentMcp:limits:get', () => getAgentMcpLimits())
registerIpc('agentMcp:limits:set', (payload) => setAgentMcpLimits(payload || {}))
registerIpc('agentMcp:focus', (payload) => {
  setAgentMcpFocus(String(payload?.agentId || payload || '') || null)
  return { ok: true }
})
registerIpc('agentMcp:snapshot', (payload) => getAgentMcpSnapshot(
  String(payload?.key || payload?.agentId || ''),
  Number(payload?.after_revision ?? payload?.afterRevision) || 0,
))
registerIpc('agentMcp:status', () => getAgentMcpStatusTable())

  // ---------------- sessionLog:*（会话事件日志，单一事实源） ----------------
  registerIpc('sessionLog:list', () => {
    return sessionLog.listSessions()
  })
  /**
   * 外部渠道（微信等）产生的 agent 会话摘要：首页「外部会话」用。
   * 只读：不改 agent、不写日志。
   */
  registerIpc('sessionLog:agentSummaries', () => {
    const clean = (text: unknown): string => (typeof text === 'string' ? text : '').replace(/\s+/g, ' ').trim()
    // 渠道提示会拼在用户正文后面（`你好\n\n[渠道：微信] ...`）：展示时剥掉，否则标题全是提示词
    const stripChannel = (text: string): string => text.split(/\n{1,2}\[渠道：/)[0].trim()
    const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text)
    const isNoise = (text: string): boolean =>
      /^Time sampled while preparing/i.test(text) ||
      /^Browser time zone for this request/i.test(text) ||
      /^\[渠道：/.test(text)
    const userText = (event: any): string => stripChannel(clean(event?.content))
    return sessionLog
      .listSessions()
      .filter((s) => s.events > 0)
      .sort((a, b) => b.lastTs - a.lastTs)
      .slice(0, 80)
      .map((meta) => {
        let events: ReturnType<typeof sessionLog.readAll>
        try {
          events = sessionLog.readAll(meta.id)
        } catch {
          return null
        }
        const start = events.find((e) => e.type === 'session/start') as any
        const users = events.filter((e) => e.type === 'user/message') as any[]
        const firstUser = users.find((e) => !isNoise(userText(e)))
        const lastUser = [...users].reverse().find((e) => !isNoise(userText(e)))
        const lastAssistant = [...events].reverse().find(
          (e) => e.type === 'assistant/message' && clean((e as any).content) !== '',
        ) as any
        const title = cut(firstUser ? userText(firstUser) : '', 40)
        if (!title) return null
        return {
          id: meta.id,
          events: meta.events,
          lastTs: meta.lastTs,
          createdAt: typeof start?.ts === 'number' ? start.ts : 0,
          provider: clean(start?.provider),
          model: clean(start?.model),
          title,
          // 没有助手回复时退回最后一条用户消息，面板不会看起来“空白/没有最近消息”
          preview: cut(clean(lastAssistant?.content) || (lastUser ? userText(lastUser) : ''), 80),
        }
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
  })

  // ---------------- chats:*（聊天存档：主进程单一事实源） ----------------
  /** 只读索引：会话摘要，不含 messages（渲染层 P1 懒加载入口） */
  registerIpc('chats:index', async () => chatStore.loadChatIndex())
  /** 按 id 读单个聊天正文 */
  registerIpc('chats:get', async (payload) => chatStore.loadChat(String(payload?.id || payload || '')))
  /** 首屏只读尾部窗口；完整历史由 chats:get 在保存/展开时再取。 */
  registerIpc('chats:get-window', async (payload) => chatStore.loadChatWindow(
    String(payload?.id || payload || ''),
    Number(payload?.bytes) || 8 * 1024 * 1024,
  ))
  /** 保存单个聊天（增量事件；主进程负责压缩） */
  registerIpc('chats:save-one', async (payload) => {
    const chat = payload?.chat
    if (!chat?.id) throw new IPCError('INVALID_ARGUMENT', '缺少 chat.id')
    await chatStore.saveChat(chat)
    return { savedAt: Date.now(), id: String(chat.id) }
  })
  /** 删除单个聊天（含目录 / 索引） */
  registerIpc('chats:delete', async (payload) => {
    await chatStore.deleteChat(String(payload?.id || payload || ''))
    return { ok: true }
  })
  /** 逻辑压缩聊天投影（仅追加 compaction 事件，不删除原始日志） */
  registerIpc('chats:compact', async (payload) => {
    await chatStore.compactChat(
      String(payload?.id || ''),
      Number(payload?.from) || 0,
      Number(payload?.to) || 0,
      String(payload?.summary || ''),
    )
    return { ok: true }
  })
  /** 读整份存档（兼容旧调用；新渲染层用 chats:index + chats:get） */
  registerIpc('chats:load', async () => chatStore.loadChats())
  /** 保存整份存档（渲染层防抖后调用；主进程合并写，失败不抛给对话流） */
  registerIpc('chats:save', async (payload) => {
    const chats = payload?.chats
    if (!Array.isArray(chats)) throw new IPCError('INVALID_ARGUMENT', 'chats 必须是数组')
    await chatStore.saveChats(chats)
    // 归档准入（对齐 DSH archiveAdmission）：聊天一旦归档，投递给它的任务随之删除
    const archived = chats
      .filter((c: any) => c && c.archived === true && c.id)
      .map((c: any) => String(c.id))
    for (const id of archived) {
      if (archivedSeen.has(id)) continue
      archivedSeen.add(id)
      void schedule.disposeForChat(id)
    }
    if (archived.length === 0 && archivedSeen.size) archivedSeen.clear()
    return { savedAt: Date.now(), chats: chats.length }
  })
  /** 清空存档（设置页「清空聊天记录」） */
  registerIpc('chats:clear', async () => {
    await chatStore.clearChats()
    return { ok: true }
  })
  /** 存档概况（诊断 / 设置页展示占用） */
  registerIpc('chats:stat', async () => chatStore.statChats())
  /**
   * 退出前的尽力保存：渲染层用 `send`（不等回包）把最后一份送过来。
   * 走 `on` 而不是 `invoke`，进程关闭时也能送达；**同步落盘**，
   * 因为此时异步写很可能赶不上进程退场（这是「关窗后会话丢失」的第二个隐患）。
   */
  ipcMain.on('chats:save-async', (_event, payload: any) => {
    const chats = payload?.chats
    if (Array.isArray(chats)) chatStore.saveChatsSync(chats)
  })

  /**
   * 渲染层性能埋点（fire-and-forget）：`<userData>/timing.log` 按行追加。
   * 只用于定位「打开某个面板卡几秒」这类问题；不返回任何内容。
   */
  ipcMain.on('diag:timing', (_event, payload: any) => {
    recordTiming(String(payload?.label || 'unknown'), Number(payload?.ms) || 0, payload?.extra ? String(payload.extra) : undefined)
  })

  // ---------------- schedule:*（自动化任务：持久化 + 计时 + 投递） ----------------
  // 到点投递通过 `schedule:deliver` 广播给渲染层；渲染层入队成功后 `schedule:ack` 写回执。
  schedule.setScheduleBroadcast(sendToAll)
  void schedule.loadSchedules()
  registerIpc('schedule:list', (payload) => schedule.listTasks(payload || {}))
  registerIpc('schedule:catalog', () => schedule.listTasks({ limit: 500 }))
  registerIpc('schedule:view', (payload) => schedule.viewTask(String(payload?.id || '')))
  registerIpc('schedule:history', (payload) => schedule.taskHistory(String(payload?.id || ''), payload?.limit))
  registerIpc('schedule:create', (payload) => schedule.createTask(payload))
  registerIpc('schedule:edit', (payload) => schedule.editTask(payload))
  registerIpc('schedule:run', (payload) => schedule.runTaskNow(String(payload?.id || '')))
  registerIpc('schedule:pending', () => ({ items: schedule.pendingDeliveries() }))
  registerIpc('schedule:ack', (payload) => schedule.ackDelivery(payload))
  registerIpc('schedule:reportExecution', (payload) => schedule.reportExecution(payload))
  registerIpc('schedule:deleteInactive', () => schedule.deleteInactive())
  registerIpc('schedule:chatDisposed', (payload) => schedule.disposeForChat(String(payload?.chatId || '')))
  // ---------------- cua:*（电脑操作：授权、状态与右侧面板控制） ----------------
  cuaService.setBroadcast(sendToAll)
  registerIpc('cua:state', (payload) => cuaService.getState(String(payload?.rootId || '')))
  registerIpc('cua:revokeApp', (payload) => cuaService.revokeApp(String(payload?.rootId || ''), String(payload?.appId || '')))
  registerIpc('cua:setSystemInput', (payload) => cuaService.setSystemInputAllowed(payload?.allowed === true))
  registerIpc('cua:pause', (payload) => { cuaService.setPaused(String(payload?.rootId || ''), true); return { paused: true } })
  registerIpc('cua:resume', (payload) => { cuaService.setPaused(String(payload?.rootId || ''), false); return { paused: false } })
  /** 读外部会话的全部事件（首页导入记录用） */
  registerIpc('sessionLog:agentEvents', (payload) => {
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
    if (!sessionId) throw new IPCError('INVALID_ARGUMENT', '缺少 sessionId')
    return sessionLog.readAll(sessionId)
  })
  registerIpc('sessionLog:search', (payload) => {
    const keyword = payload?.keyword
    if (typeof keyword !== 'string') throw new IPCError('INVALID_ARGUMENT', '缺少 keyword')
    return sessionLog.searchSessions(keyword)
  })
  registerIpc('sessionLog:events', (payload) => {
    const requestId = payload?.requestId
    if (!requestId) throw new IPCError('INVALID_ARGUMENT', '缺少 requestId')
    const { limit, beforeSeq } = payload || {}
    return aiService.getSessionEvents(requestId, {
      limit: typeof limit === 'number' && limit > 0 ? Math.floor(limit) : undefined,
      beforeSeq: typeof beforeSeq === 'number' && beforeSeq > 0 ? Math.floor(beforeSeq) : undefined,
    })
  })
  registerIpc('sessionLog:derive', (payload) => {
    const requestId = payload?.requestId
    if (!requestId) throw new IPCError('INVALID_ARGUMENT', '缺少 requestId')
    return aiService.deriveMessages(requestId)
  })
  registerIpc('sessionLog:integrity', (payload) => {
    const requestId = payload?.requestId
    if (!requestId) throw new IPCError('INVALID_ARGUMENT', '缺少 requestId')
    return aiService.checkSessionLogIntegrity(requestId)
  })
  registerIpc('sessionLog:append', (payload) => {
    const { requestId, type, event } = payload || {}
    if (!requestId || !type) throw new IPCError('INVALID_ARGUMENT', '缺少 requestId/type')
    if (type !== 'tool/result' && type !== 'user/message') {
      throw new IPCError('UNSUPPORTED', `不允许从渲染进程追加事件类型: ${type}`)
    }
    const res = aiService.appendSessionEvent(requestId, type, event)
    if (!res.success) throw new IPCError('INVALID_ARGUMENT', res.error || '追加失败')
    return { success: true }
  })
  registerIpc('sessionLog:clearAll', () => {
    sessionLog.clearAll()
    return { success: true }
  })
  registerIpc('sessionLog:clearBefore', (payload) => {
    const cutoffTs = payload?.cutoffTs
    const cutoff = typeof cutoffTs === 'number' && cutoffTs > 0 ? cutoffTs : null
    return { removed: sessionLog.clearBefore(cutoff) }
  })

  // ---------------- agent:*（Agent 循环标准化） ----------------
  registerIpc('agent:create', (payload) => {
    const options = payload?.options
    if (!options?.provider) throw new IPCError('INVALID_ARGUMENT', '缺少 provider')
    const agent = agentLoop.createAgent(options)
    return { id: agent.id }
  })
  registerIpc('agent:send', (payload) => {
    const { id, content, source, images } = payload || {}
    if (!id || content === undefined) throw new IPCError('INVALID_ARGUMENT', '缺少 id/content')
    const agent = agentLoop.getAgent(id)
    if (!agent) throw new IPCError('NOT_FOUND', `agent 不存在: ${id}`)
    agent.send(String(content), source, Array.isArray(images) ? images : undefined)
    return { success: true }
  })
  registerIpc('agent:steer', (payload) => {
    const { id, content } = payload || {}
    if (!id || content === undefined) throw new IPCError('INVALID_ARGUMENT', '缺少 id/content')
    const agent = agentLoop.getAgent(id)
    if (!agent) throw new IPCError('NOT_FOUND', `agent 不存在: ${id}`)
    // 「转向/引导」只投递给**正在执行的 turn**（在下一个 step 边界消费，不打断当前执行）。
    // 会话已 idle（本轮已结束）时 steer 会被驱动器当成新任务另开一轮，与调用方
    // （聊天区「运行中输入引导」）的预期不符 → 直接回报未受理，由渲染进程回退为正常发送。
    if (agent.status !== 'running') return { success: false, reason: 'not-running' }
    agent.steer(String(content))
    return { success: true }
  })
  registerIpc('agent:inject', (payload) => {
    const { id, content } = payload || {}
    if (!id || content === undefined) throw new IPCError('INVALID_ARGUMENT', '缺少 id/content')
    const agent = agentLoop.getAgent(id)
    if (!agent) throw new IPCError('NOT_FOUND', `agent 不存在: ${id}`)
    agent.inject(String(content))
    return { success: true }
  })
  registerIpc('agent:cancel', (payload) => {
    const { id, cause, keepInbox } = payload || {}
    if (!id) throw new IPCError('INVALID_ARGUMENT', '缺少 id')
    const agent = agentLoop.getAgent(id)
    if (!agent) throw new IPCError('NOT_FOUND', `agent 不存在: ${id}`)
    agent.cancel(cause || 'user', { keepInbox: !!keepInbox })
    return { success: true }
  })
  registerIpc('agent:list', () => agentLoop.listAgents())
  registerIpc('agent:dispose', async (payload) => {
    const { id } = payload || {}
    if (!id) throw new IPCError('INVALID_ARGUMENT', '缺少 id')
    await disposeSubagentsForOwner(String(id))
    await agentLoop.disposeAgent(id)
    return { success: true }
  })
  registerIpc('agent:tools', (payload) => {
    const { agentId, scope } = payload || {}
    return agentLoop.listAgentTools(agentId, scope)
  })
  registerIpc('agent:state', (payload) => {
    const { id } = payload || {}
    if (!id) throw new IPCError('INVALID_ARGUMENT', '缺少 id')
    const state = agentLoop.getAgentState(id)
    if (!state) throw new IPCError('NOT_FOUND', `agent 不存在: ${id}`)
    return state
  })
  registerIpc('agent:answer', (payload) => {
    const { id, askId, message, answers } = payload || {}
    if (!id || !askId) {
      throw new IPCError('INVALID_ARGUMENT', '缺少 id/askId')
    }
    // message 是旧式纯文本回答；answers 是结构化回答批（DSH answer batch）。
    // 两者都没有 = 用户直接取消（由调用方走 agent:cancel），这里不产生回答。
    if (message === undefined && !Array.isArray(answers)) {
      throw new IPCError('INVALID_ARGUMENT', '缺少 message 或 answers')
    }
    const ok = agentLoop.resolveAnswer(id, askId, message === undefined ? '' : String(message), Array.isArray(answers) ? answers : undefined)
    if (!ok) throw new IPCError('NOT_FOUND', `未找到待回答的问题: ${askId}`)
    return { success: true }
  })
  // 渲染层任务接缝：claim 抢占执行权（先到先得，避免多窗口重复执行）
  registerIpc('agent:set-goal', (payload) => {
    const { id, patch } = payload || {}
    if (!id) throw new IPCError('INVALID_ARGUMENT', '缺少 id')
    const goal = agentLoop.setAgentGoal(String(id), patch === null ? null : (patch || {}))
    return { goal }
  })
  registerIpc('agent:set-plan-mode', (payload) => {
    const { id, enabled } = payload || {}
    if (!id) throw new IPCError('INVALID_ARGUMENT', '缺少 id')
    agentLoop.setAgentPlanMode(String(id), !!enabled)
    return { enabled: !!enabled }
  })
  registerIpc('agent:subagent-transcript', (payload) => {
    const id = String(payload?.id || payload?.childId || '')
    if (!id) throw new IPCError('INVALID_ARGUMENT', '缺少 id')
    return sessionLog.deriveEntries(id).map(({ msg }: any) => ({
      role: msg.role,
      content: typeof msg.content === 'string' ? msg.content : '',
      ...(msg.name ? { name: msg.name } : {}),
    })).filter((m: any) => m.content)
  })
  registerIpc('agent:subagents', (payload) => {
    const id = String(payload?.id || payload?.parentId || '')
    if (!id) throw new IPCError('INVALID_ARGUMENT', '缺少 id')
    return getSubagentCatalog(id)
  })
  registerIpc('agent:resume-subagent', async (payload) => {
    const parentId = String(payload?.parentId || payload?.id || '')
    const childId = String(payload?.childId || '')
    const message = String(payload?.message || '')
    if (!parentId || !childId || !message.trim()) throw new IPCError('INVALID_ARGUMENT', '缺少 parentId/childId/message')
    return resumeSubagentForParent(parentId, childId, message)
  })
  registerIpc('agent:close-subagent', async (payload) => {
    const parentId = String(payload?.parentId || payload?.id || '')
    const childId = String(payload?.childId || '')
    if (!parentId || !childId) throw new IPCError('INVALID_ARGUMENT', '缺少 parentId/childId')
    return closeSubagentForParent(parentId, childId)
  })
  registerIpc('agent:renderer-claim', (payload) => {
    const { id, taskId } = payload || {}
    if (!id || !taskId) throw new IPCError('INVALID_ARGUMENT', '缺少 id/taskId')
    return { claimed: agentLoop.claimRendererTask(String(id), String(taskId)) }
  })
  // 渲染层任务接缝：回传执行结果（{ ok, value | error }）
  registerIpc('agent:renderer-result', (payload) => {
    const { id, taskId, result } = payload || {}
    if (!id || !taskId) throw new IPCError('INVALID_ARGUMENT', '缺少 id/taskId')
    const ok = agentLoop.resolveRendererTask(String(id), String(taskId), result)
    if (!ok) throw new IPCError('NOT_FOUND', `未找到待回传的渲染层任务: ${taskId}`)
    return { success: true }
  })
  // 编排并发意图：AgentBatch 等运行期把「远端大模型并发」拉到自身并发数；结束/停止时撤销
  registerIpc('agent:concurrency:declare', (payload) => {
    const scopeId = String(payload?.scopeId || '').trim()
    const concurrency = Number(payload?.concurrency)
    if (!scopeId || !Number.isFinite(concurrency)) throw new IPCError('INVALID_ARGUMENT', '缺少 scopeId 或非法 concurrency')
    agentLoop.declareRemoteConcurrency(scopeId, concurrency)
    return { success: true }
  })
  registerIpc('agent:concurrency:revoke', (payload) => {
    const scopeId = String(payload?.scopeId || '').trim()
    if (!scopeId) throw new IPCError('INVALID_ARGUMENT', '缺少 scopeId')
    agentLoop.revokeRemoteConcurrency(scopeId)
    return { success: true }
  })
  // 工作流智能体节点：创建 agent → 发送输入 → 等待收敛 → 返回最终 assistant 内容
  registerIpc('agent:run', async (payload) => {
    const { options, input, timeoutMs } = payload || {}
    if (!options?.provider) throw new IPCError('INVALID_ARGUMENT', '缺少 provider')
    return agentLoop.runAgentAndAwait(options, String(input ?? ''), timeoutMs)
  })
  // PTC（Code Mode）：生成模型可见的 SDK 声明文本（渲染进程取回后拼进系统提示词）
  registerIpc('agent:sdkDocs', (payload) => {
    return generateSdkDocs(payload?.scope, payload?.whitelist)
  })

  // ---------------- skill:*（技能多根发现 + watcher） ----------------
  registerIpc('skill:list', (payload) => {
    const roots = payload?.roots
    if (Array.isArray(roots)) skillService.setRoots(roots)
    return skillService.list()
  })
  registerIpc('skill:get', (payload) => {
    const name = payload?.name
    if (!name) throw new IPCError('INVALID_ARGUMENT', '缺少 name')
    const candidate = skillService.get(String(name))
    if (!candidate) throw new IPCError('NOT_FOUND', `技能不存在: ${name}`)
    return candidate
  })
  registerIpc('skill:refresh', () => {
    skillService.refresh()
    return { success: true }
  })
  // 「安装技能」：选一个技能文件夹 → 复制进技能目录（与「安装插件」同一套心智）
  registerIpc('skill:install', (payload) => installSkillFolder({
    root: String(payload?.root || ''),
    replace: payload?.replace === true,
    sourceDir: payload?.sourceDir ? String(payload.sourceDir) : undefined,
  }))

  // ---------------- tools:*（统一工具注册表） ----------------
  registerIpc('tools:list', (payload) => {
    // 不传 scope = 「设置 → 工具 → 注册表」要看**全部层**（含 plugin:<id>）。
    // 以前这里是 toolRegistry.snapshot(undefined)，而 snapshot/list 不给 scope 时**只返回全局层**，
    // 于是注册表面板永远看不到任何插件工具 —— 插件注册成功了也显示不出来（实测踩过）。
    // 传了 scope 的调用方（按 scope 列工具）语义不变。
    return payload?.scope ? toolRegistry.snapshot(payload.scope) : toolRegistry.snapshotAll()
  })
  registerIpc('tools:execute', async (payload) => {
    const { name, input, ctx } = payload || {}
    if (!name) throw new IPCError('INVALID_ARGUMENT', '缺少工具名')
    return toolRegistry.execute(String(name), input, ctx || {})
  })

  // ---------------- jobs:*（后台任务运行时，路线图 2.4） ----------------
  registerIpc('jobs:list', () => jobRegistry.list())
  registerIpc('jobs:get', (payload) => {
    const id = payload?.id
    if (!id) throw new IPCError('INVALID_ARGUMENT', '缺少 id')
    return jobRegistry.get(String(id))
  })
  registerIpc('jobs:cancel', (payload) => {
    const { id, cause } = payload || {}
    if (!id) throw new IPCError('INVALID_ARGUMENT', '缺少 id')
    jobRegistry.cancel(String(id), cause)
    return { success: true }
  })
  // 渲染进程长任务注册/上报（知识库构建、本体抽取等；owner 可传页面/会话标识）
  registerIpc('jobs:start', (payload) => {
    const { kind, owner, title } = payload || {}
    if (!kind || typeof kind !== 'string' || !title || typeof title !== 'string') {
      throw new IPCError('INVALID_ARGUMENT', '缺少 kind/title')
    }
    return jobRegistry.start(String(kind), String(owner || 'renderer'), String(title))
  })
  registerIpc('jobs:progress', (payload) => {
    const { id, progress, detail } = payload || {}
    if (!id) throw new IPCError('INVALID_ARGUMENT', '缺少 id')
    jobRegistry.progress(String(id), typeof progress === 'number' ? progress : null, detail)
    return { success: true }
  })
  registerIpc('jobs:complete', (payload) => {
    const { id, result } = payload || {}
    if (!id) throw new IPCError('INVALID_ARGUMENT', '缺少 id')
    jobRegistry.complete(String(id), result)
    return { success: true }
  })
  registerIpc('jobs:fail', (payload) => {
    const { id, error } = payload || {}
    if (!id || !error) throw new IPCError('INVALID_ARGUMENT', '缺少 id/error')
    jobRegistry.fail(String(id), String(error))
    return { success: true }
  })

  // ---------------- credentials:*（凭据接缝，路线图 2.3） ----------------
  registerIpc('credentials:list', () => credentialStore.list())
  registerIpc('credentials:set', (payload) => {
    const { name, value } = payload || {}
    if (!name || typeof name !== 'string' || !name.trim()) {
      throw new IPCError('INVALID_ARGUMENT', '缺少凭据名 name')
    }
    if (!value || typeof value !== 'string') {
      throw new IPCError('INVALID_ARGUMENT', '缺少凭据值 value')
    }
    return credentialStore.set(name.trim(), value)
  })
  registerIpc('credentials:delete', (payload) => {
    const { name } = payload || {}
    if (!name || typeof name !== 'string') throw new IPCError('INVALID_ARGUMENT', '缺少凭据名 name')
    return { success: credentialStore.delete(name) }
  })
  // 请求时按操作解析：渲染进程在发起 LLM 请求前用它把 apiKeyRef 换成明文
  // （仅用于构造请求头；管理 UI 仍只见脱敏信息）
  registerIpc('credentials:resolve', (payload) => {
    const { name } = payload || {}
    if (!name || typeof name !== 'string' || !name.trim()) {
      throw new IPCError('INVALID_ARGUMENT', '缺少凭据名 name')
    }
    return { value: credentialStore.resolveValue(name.trim()) }
  })

  // ---------------- interfaceConfig:*（界面配置随软件分发） ----------------
  // 开启后界面配置保存到软件根目录 interface-config.json，便于整机换机分发；
  // 开发版落在项目根目录，打包版落在 exe 所在目录。
  registerIpc('interfaceConfig:save', (payload) => {
    const config = payload?.config
    if (!config || typeof config !== 'object') throw new IPCError('INVALID_ARGUMENT', '缺少 config')
    const file = getInterfaceConfigPath()
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify(config, null, 2), 'utf8')
      return { success: true, path: file }
    } catch (err: any) {
      throw new IPCError('IO_ERROR', `写入界面配置文件失败: ${err?.message || err}`)
    }
  })
  registerIpc('interfaceConfig:load', () => {
    const file = getInterfaceConfigPath()
    if (!fs.existsSync(file)) return null
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      return null
    }
  })
  registerIpc('interfaceConfig:path', () => getInterfaceConfigPath())

  // ---------------- usage:*（模型用量账本，只读；见 usage-log.ts） ----------------
  // 按来源 × 本地日期聚合，渲染层只负责画图；不传参 = 全部历史（账本从启用起才有数据）。
  registerIpc('usage:summary', () => usageLog.summarize())

  // ---------------- kb:vector:*（知识库向量库 .kbdb，P0：存储 + 查询） ----------------
  // 说明：这是存储层，尚未接管现有检索路径；渲染层可以先用这些通道做迁移/对比实验。
  registerIpc('kb:vector:available', () => {
    const probe = vectorStoreAvailability()
    return {
      ...probe,
      electron: process.versions.electron,
      // 通道已注册本身就是一个信息：能收到这个返回，说明主进程至少有这版代码
      channel: 'kb:vector',
    }
  })

  const requireVectorStore = (): void => {
    if (!isVectorStoreAvailable()) {
      throw new IPCError('UNSUPPORTED', '当前运行时未内置 node:sqlite（.kbdb 向量库不可用）')
    }
  }
  /** 读库路径：正式 `.kbdb` 不存在时回退同目录的 `xxx.portable.kbdb`（拷贝/分享场景） */
  const resolveReadDbPath = (kbPath: string, explicit?: string): string => {
    const base = String(explicit || '').trim() || kbdbPathFor(kbPath)
    if (fs.existsSync(base)) return base
    const alt = base.replace(/\.kbdb$/i, '') + '.portable.kbdb'
    return fs.existsSync(alt) ? alt : base
  }
  const storeOf = (payload: any, opts: { readOnly?: boolean } = {}) => {
    const kbPath = String(payload?.kbPath || '').trim()
    if (!kbPath) throw new IPCError('INVALID_ARGUMENT', '缺少 kbPath')
    const explicit = String(payload?.kbdbPath || '').trim()
    const dbPath = opts.readOnly ? resolveReadDbPath(kbPath, explicit) : (explicit || kbdbPathFor(kbPath))
    return { kbPath, store: openCachedKbVectorStore(dbPath) }
  }

  registerIpc('kb:vector:stats', (payload) => {
    requireVectorStore()
    const kbPath = String(payload?.kbPath || '').trim()
    if (!kbPath) throw new IPCError('INVALID_ARGUMENT', '缺少 kbPath')
    const dbPath = resolveReadDbPath(kbPath, String(payload?.kbdbPath || '').trim())
    // 只查状态时不要顺手建库：文件不存在直接返回 exists:false（否则打开面板就会生成空 .kbdb）
    if (!fs.existsSync(dbPath)) {
      return {
        ok: true,
        exists: false,
        path: dbPath,
        stats: { chunks: 0, vectors: 0, dim: 0, model: '', metric: 'cosine', bytes: 0 },
      }
    }
    const store = openCachedKbVectorStore(dbPath)
    return { ok: true, exists: true, path: store.path, stats: store.stats(), portable: /\.portable\.kbdb$/i.test(store.path) }
  })

  /** 删除 `.kbdb`（含 -wal/-shm），并关掉缓存里的句柄 */
  registerIpc('kb:vector:delete', (payload) => {
    requireVectorStore()
    const kbPath = String(payload?.kbPath || '').trim()
    if (!kbPath) throw new IPCError('INVALID_ARGUMENT', '缺少 kbPath')
    const dbPath = String(payload?.kbdbPath || '').trim() || kbdbPathFor(kbPath)
    closeCachedKbVectorStore(dbPath)
    let removed = 0
    for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      try {
        if (fs.existsSync(f)) {
          fs.unlinkSync(f)
          removed += 1
        }
      } catch { /* 被占用时跳过，状态栏会提示 */ }
    }
    return { ok: true, removed }
  })

  /** 批量写入/更新切片向量（迁移或重新向量化后调用；hash 未变的块会跳过） */
  registerIpc('kb:vector:upsert', (payload) => {
    requireVectorStore()
    const { kbPath, store } = storeOf(payload)
    const chunks = Array.isArray(payload?.chunks) ? payload.chunks : []
    if (!chunks.length) throw new IPCError('INVALID_ARGUMENT', 'chunks 为空')
    const model = String(payload?.model || '')
    const dim = Number(payload?.dim) || Number(chunks[0]?.vector?.length) || 0
    if (!dim) throw new IPCError('INVALID_ARGUMENT', '缺少向量维度 dim')
    const quant = String(payload?.quant || '') === 'int8' ? 'int8' : ''
    store.writeMeta({
      kb_path: kbPath,
      model,
      dim,
      metric: String(payload?.metric || 'cosine'),
      ...(quant ? { quant } : {}),
    })
    const res = store.upsertChunks(chunks, quant ? { quant } : {})
    return { ok: true, ...res, stats: store.stats() }
  })

  /** topK 查询：返回命中的 id/分数，并按需回带正文（hydrate=false 时只给 id） */
  registerIpc('kb:vector:query', (payload) => {
    requireVectorStore()
    const { store } = storeOf(payload, { readOnly: true })
    const vector = Array.isArray(payload?.vector) ? payload.vector : []
    if (!vector.length) throw new IPCError('INVALID_ARGUMENT', '缺少查询向量')
    const topK = Math.max(1, Math.min(5000, Number(payload?.topK) || 10))
    const file = payload?.file ? String(payload.file) : undefined
    const hits = store.query(vector, topK, file ? { file } : undefined)
    const chunks = payload?.hydrate === false ? [] : store.getChunks(hits.map((h) => h.id))
    return { ok: true, hits, chunks, stats: store.stats() }
  })

  /** 按 id 取向量（检索时只取候选切片，避免把整库向量搬进渲染层） */
  registerIpc('kb:vector:vectors', (payload) => {
    requireVectorStore()
    const { store } = storeOf(payload, { readOnly: true })
    const ids = Array.isArray(payload?.ids) ? payload.ids.map((x: any) => String(x)).filter(Boolean) : []
    if (!ids.length) return { ok: true, vectors: [] }
    const map = store.getVectors(ids)
    return { ok: true, vectors: Array.from(map.entries()).map(([id, vector]) => ({ id, vector })) }
  })

  /** 文件级摘要向量（fileIndex）：3.2 下不写进 .kb，统一存库 */
  registerIpc('kb:vector:file-upsert', (payload) => {
    requireVectorStore()
    const { store } = storeOf(payload)
    const items = Array.isArray(payload?.items) ? payload.items : []
    if (!items.length) return { ok: true, written: 0, skipped: 0 }
    const res = store.upsertFileVectors(items, { quant: String(payload?.quant || '') })
    return { ok: true, ...res }
  })

  registerIpc('kb:vector:file-vectors', (payload) => {
    requireVectorStore()
    const { store } = storeOf(payload, { readOnly: true })
    const files = Array.isArray(payload?.files) ? payload.files.map((x: any) => String(x)).filter(Boolean) : []
    if (!files.length) return { ok: true, vectors: [] }
    const map = store.getFileVectors(files)
    return { ok: true, vectors: Array.from(map.entries()).map(([file, v]) => ({ file, vector: v.vector, hash: v.hash })) }
  })

  registerIpc('kb:vector:reconcile', (payload) => {
    requireVectorStore()
    const { store } = storeOf(payload)
    const blockIds = Array.isArray(payload?.blockIds) ? payload.blockIds.map((x: any) => String(x)) : []
    const files = Array.isArray(payload?.files) ? payload.files.map((x: any) => String(x)) : []
    return { ok: true, ...store.reconcile(blockIds, files) }
  })

  registerIpc('kb:vector:replace', (payload) => {
    requireVectorStore()
    const target = String(payload?.targetKbPath || '').trim()
    const temp = String(payload?.tempKbPath || '').trim()
    if (!target || !temp) throw new IPCError('INVALID_ARGUMENT', '缺少 targetKbPath/tempKbPath')
    const targetDb = kbdbPathFor(target)
    const tempDb = kbdbPathFor(temp)
    if (!fs.existsSync(tempDb)) throw new IPCError('INVALID_ARGUMENT', '临时向量库不存在')
    closeCachedKbVectorStore(targetDb)
    closeCachedKbVectorStore(tempDb)
    for (const f of [targetDb, `${targetDb}-wal`, `${targetDb}-shm`]) {
      try { if (fs.existsSync(f)) fs.rmSync(f, { force: true }) } catch { /* ignore */ }
    }
    fs.renameSync(tempDb, targetDb)
    return { ok: true, path: targetDb }
  })

  /** 超大 .kb（>512MB）流式迁移：边读边写 .kbdb + 瘦身 .kb，不整文件读入内存 */
  registerIpc('kb:vector:slim-large', async (payload) => {
    requireVectorStore()
    const kbPath = String(payload?.kbPath || '').trim()
    if (!kbPath) throw new IPCError('INVALID_ARGUMENT', '缺少 kbPath')
    if (!/\.kb$/i.test(kbPath)) throw new IPCError('INVALID_ARGUMENT', '不是 .kb 文件')
    return await streamSlimLegacyKb(kbPath)
  })

  /** 删除某个文件的所有切片（文件被删/改名时用） */
  registerIpc('kb:vector:delete-file', (payload) => {
    requireVectorStore()
    const { store } = storeOf(payload)
    const file = String(payload?.file || '').trim()
    if (!file) throw new IPCError('INVALID_ARGUMENT', '缺少 file')
    return { ok: true, deleted: store.deleteByFile(file), stats: store.stats() }
  })

  /** 只关句柄不删文件（移动知识库目录前用） */
  registerIpc('kb:vector:close', (payload) => {
    requireVectorStore()
    const kbPath = String(payload?.kbPath || '').trim()
    if (!kbPath) throw new IPCError('INVALID_ARGUMENT', '缺少 kbPath')
    const dbPath = String(payload?.kbdbPath || '').trim() || kbdbPathFor(kbPath)
    closeCachedKbVectorStore(dbPath)
    return { ok: true }
  })

  /** 导出干净单文件（拷给同事用；不带 -wal/-shm） */
  registerIpc('kb:vector:vacuum', (payload) => {
    requireVectorStore()
    const { store } = storeOf(payload)
    const target = String(payload?.target || '').trim() || `${store.path}.portable`
    store.vacuumInto(target)
    return { ok: true, target, bytes: fs.statSync(target).size }
  })
}

/** 软件根目录下的界面配置文件路径（生产=exe 所在目录；开发=项目根目录） */
function getInterfaceConfigPath(): string {
  // 用 run-mode 的判定（打包版不会被环境里残留的 dev 地址带偏到项目根目录）
  const rootDir = DEV_SERVER_URL
    ? path.join(__dirname, '../..') // electron/main → 项目根
    : path.dirname(app.getPath('exe'))
  return path.join(rootDir, 'interface-config.json')
}
