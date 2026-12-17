/**
 * chat-store.ts — 聊天存档的主进程存储。
 *
 * 参照 DSH 的 append-only 日志语义：
 * - 聊天事件和智能体事件共用 chats/<id>/session.jsonl；
 * - 任何时候都不按文件大小重写日志；
 * - 旧消息通过一条 compaction 事件在投影层折叠，原始事件仍保留；
 * - 历史格式只读迁移，迁移后的数据继续追加写入。
 *
 * 目录：
 *   <userData>/chats-index.json          # 会话摘要（不含 messages）
 *   <userData>/chats/<encoded-id>/session.jsonl
 *   <userData>/chats/<encoded-id>/chat.jsonl     # 旧版，仅迁移读取
 *   <userData>/chats.json                        # 旧版单文件，仅首次迁移
 *
 * 兼容：旧 API（loadChats / saveChats / saveChatsSync / clearChats / statChats）
 * 继续可用；渲染层新增 chats:index / chats:get / chats:save-one / chats:delete。
 */

import { app } from 'electron'
import { promises as fsp, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { atomicWrite } from './atomic-write'
import { sessionLog } from './session-log'

const LEGACY_FILE = 'chats.json'
const INDEX_FILE = 'chats-index.json'
const CHAT_DIR = 'chats'
const VERSION = 2

export interface ChatArchiveInfo {
  chats: any[]
  savedAt: number
  exists: boolean
}

export interface ChatIndexInfo {
  chats: any[]
  savedAt: number
  exists: boolean
}

interface ChatState {
  chat: any
  bytes: number
  lines: number
}

const stateCache = new Map<string, ChatState>()
const chatQueues = new Map<string, Promise<void>>()
/** DSH 式轻量压缩锁：同一聊天压缩期间，聊天保存等待，不允许穿插追加。 */
const compactionLocks = new Map<string, Promise<void>>()
/** 尾部窗口保存快照：只记录窗口之后新追加消息的 JSON，用于流式内容 replace。 */
const windowedSaves = new Map<string, { base: number; messages: string[] }>()
let indexMap: Map<string, any> | null = null
let indexWriteChain: Promise<void> = Promise.resolve()
let lastSavedAt = 0
let lastBytes = 0

function userData(): string {
  return app.getPath('userData')
}
function indexPath(): string {
  return join(userData(), INDEX_FILE)
}
function legacyPath(): string {
  return join(userData(), LEGACY_FILE)
}
function safeId(id: string): string {
  // 聊天 id 一般是时间戳；encodeURIComponent 不会带路径分隔符，足以防穿越
  return encodeURIComponent(String(id || '')).replace(/%/g, '_')
}
function chatDir(id: string): string {
  return join(userData(), CHAT_DIR, safeId(id))
}
function logPath(id: string): string {
  return join(chatDir(id), 'chat.jsonl') // 旧版聊天事件日志（只读迁移）
}
function sessionPath(id: string): string {
  return join(chatDir(id), 'session.jsonl') // 聊天 + 智能体共用的唯一物理日志
}

/** 供 MCP 外部智能体把 agent 日志绑定到 Home 会话的同一份文件。 */
export function chatSessionPath(id: string): string {
  return sessionPath(String(id))
}

/** 外部写入（MCP）后让主进程下次读取重新投影，避免 Home 拿到旧的只含任务的消息快照。 */
export function invalidateChatCache(id: string): void {
  stateCache.delete(String(id))
  windowedSaves.delete(String(id))
}
function sessionIdFor(id: string, agentSessionId?: string | null): string {
  return String(agentSessionId || '').trim() || `chat:${id}`
}
/** 会话摘要字段：去掉 messages 和内部懒加载标记 */
function metaOf(chat: any): any {
  const meta = { ...(chat || {}) }
  delete meta.messages
  delete meta._lazy
  delete meta._messageCount
  delete meta._lastMessageAt
  delete meta.__messageSeqs
  return meta
}

function lastMessageAtOf(chat: any): number {
  const list = Array.isArray(chat?.messages) ? chat.messages : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const t = Number(list[i]?.timestamp) || 0
    if (t) return t
  }
  return Number(chat?.createdAt) || 0
}

function summaryOf(chat: any): any {
  return {
    ...metaOf(chat),
    messageCount: Array.isArray(chat?.messages) ? chat.messages.length : 0,
    lastMessageAt: lastMessageAtOf(chat),
  }
}

function applyEvent(chat: any, event: any): any {
  if (!event || typeof event !== 'object') return chat
  const seq = Number(event.seq) || 0
  if (event.t === 'snapshot' || event.t === 'meta') {
    const next = event.chat && typeof event.chat === 'object' ? event.chat : {}
    const messages = Array.isArray(next.messages) ? next.messages : []
    return { ...next, messages, __messageSeqs: messages.map(() => 0) }
  }
  if (!chat) return chat
  if (event.t === 'patch') {
    return { ...chat, ...(event.p && typeof event.p === 'object' ? event.p : {}) }
  }
  if (event.t === 'msg') {
    const list = Array.isArray(chat.messages) ? [...chat.messages] : []
    const seqs = Array.isArray(chat.__messageSeqs) ? [...chat.__messageSeqs] : list.map(() => 0)
    const index = Number(event.i)
    if (event.op === 'append') {
      list.push(event.m)
      seqs.push(seq)
    } else if (event.op === 'replace' && Number.isInteger(index) && index >= 0 && index < list.length) {
      list[index] = event.m
      seqs[index] = seq
    } else if (event.op === 'delete' && Number.isInteger(index) && index >= 0 && index < list.length) {
      list.splice(index, 1)
      seqs.splice(index, 1)
    }
    return { ...chat, messages: list, __messageSeqs: seqs }
  }
  // 逻辑压缩：只影响投影，不删除原始事件。区间用事件 seq 定位，避免消息下标漂移。
  if (event.t === 'compaction' || event.t === 'compaction/summary') {
    const list = Array.isArray(chat.messages) ? [...chat.messages] : []
    const seqs = Array.isArray(chat.__messageSeqs) ? [...chat.__messageSeqs] : list.map(() => 0)
    const fromSeq = Number(event.fromSeq) || 0
    const toSeq = Number(event.toSeq) || 0
    const from = fromSeq > 0 ? Math.max(0, seqs.findIndex((s) => s >= fromSeq)) : Math.max(0, Number(event.from) || 0)
    let to = toSeq > 0 ? -1 : Math.min(list.length - 1, Number(event.to) || 0)
    if (toSeq > 0) for (let i = list.length - 1; i >= 0; i -= 1) if (seqs[i] <= toSeq) { to = i; break }
    if (from >= 0 && to >= from && list.length) {
      list.splice(from, to - from + 1, {
        role: 'assistant',
        content: String(event.summary || ''),
        timestamp: Number(event.ts) || Date.now(),
        compacted: true,
      })
      seqs.splice(from, to - from + 1, seq)
    }
    return { ...chat, messages: list, __messageSeqs: seqs }
  }
  return chat
}

function parseLog(text: string): { chat: any; lines: number } {
  let chat: any = null
  let lines = 0
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim()
    if (!line) continue
    try {
      const event = JSON.parse(line)
      chat = applyEvent(chat, event)
      lines += 1
    } catch {
      // 崩溃留下的半行：忽略，下一次写入前由压缩/重写修复
    }
  }
  if (!chat) return { chat: null, lines }
  if (!Array.isArray(chat.messages)) chat.messages = []
  return { chat, lines }
}

async function readState(id: string, force = false, agentSessionId?: string | null): Promise<ChatState | null> {
  if (!force) {
    const hit = stateCache.get(id)
    if (hit) return hit
  }
  const sid = sessionIdFor(id, agentSessionId)
  sessionLog.bindSessionFile(sid, sessionPath(id))
  if (agentSessionId) await migrateLegacyAgentLog({ id, agentSessionId })
  const projected = sessionLog.projectChat(sid)
  if (projected) {
    stateCache.set(id, { chat: projected, bytes: 0, lines: 0 })
    return stateCache.get(id) || null
  }
  // 旧版 chats/<id>/chat.jsonl：读一次并迁移到共用日志
  try {
    const parsed = parseLog(await fsp.readFile(logPath(id), 'utf8'))
    if (!parsed.chat) return null
    const state: ChatState = { chat: parsed.chat, bytes: 0, lines: parsed.lines }
    await writeInitial(parsed.chat)
    stateCache.set(id, state)
    return state
  } catch (e: any) {
    if (e?.code === 'ENOENT') return null
    throw e
  }
}

function cloneJSON<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

async function writeIndexNow(): Promise<void> {
  if (!indexMap) return
  const chats = [...indexMap.values()].map((entry) => cloneJSON(entry))
  const payload = { version: VERSION, savedAt: Date.now(), chats }
  const text = JSON.stringify(payload)
  await fsp.mkdir(userData(), { recursive: true }).catch(() => {})
  lastBytes = await atomicWrite(indexPath(), text)
  lastSavedAt = payload.savedAt
}

function scheduleIndexWrite(): void {
  indexWriteChain = indexWriteChain
    .then(() => writeIndexNow())
    .catch((e) => { console.error('[chat-store] 索引写入失败:', e) })
}

function putSummary(chat: any): void {
  // 不能在索引尚未加载时直接建空 Map：启动期并发保存 MCP 新会话会把
  // 已有索引整体覆盖成「只剩当前新建的会话」。这里同步读回已有索引再合并。
  if (!indexMap) ensureIndexMapSync()
  if (!indexMap) indexMap = new Map()
  indexMap.set(String(chat.id), summaryOf(chat))
  scheduleIndexWrite()
}

function removeSummary(id: string): void {
  if (!indexMap) return
  indexMap.delete(String(id))
  scheduleIndexWrite()
}

/** 只改索引摘要（用于 MCP 完成后的自动归档，避免为了一个 archived 字段加载整份聊天）。 */
export async function patchChatIndex(id: string, patch: Record<string, any>): Promise<boolean> {
  const map = await ensureIndex()
  const key = String(id || '')
  const old = map.get(key)
  if (!old) return false
  const next = { ...old, ...patch }
  const changed = Object.keys(patch).some((k) => old[k] !== next[k])
  if (!changed) return false
  map.set(key, next)
  await writeIndexNow()
  return true
}

async function ensureIndex(): Promise<Map<string, any>> {
  if (indexMap) return indexMap
  try {
    const text = await fsp.readFile(indexPath(), 'utf8')
    const parsed = JSON.parse(text)
    const list = Array.isArray(parsed?.chats) ? parsed.chats : []
    indexMap = new Map(list.map((c: any) => [String(c.id), c]))
    lastSavedAt = Number(parsed?.savedAt) || 0
    return indexMap
  } catch (e: any) {
    if (e?.code !== 'ENOENT') console.warn('[chat-store] 索引损坏，尝试恢复:', e)
  }
  indexMap = new Map()
  await migrateLegacyOrScan()
  return indexMap
}

/** 首次升级：把旧 chats.json 拆成每聊天一个日志；否则扫描已有 chat 目录恢复索引 */
async function migrateLegacyOrScan(): Promise<void> {
  if (!indexMap) indexMap = new Map()
  let migrated = false
  try {
    const text = await fsp.readFile(legacyPath(), 'utf8')
    const parsed = JSON.parse(text)
    const chats = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.chats) ? parsed.chats : [])
    for (const chat of chats) {
      if (!chat?.id) continue
      await writeInitial(chat)
      indexMap.set(String(chat.id), summaryOf(chat))
      migrated = true
    }
    if (migrated) {
      // 保留旧文件作为人工回滚点，不再作为事实源
      await fsp.rename(legacyPath(), `${legacyPath()}.migrated-${Date.now()}`).catch(() => {})
    }
  } catch (e: any) {
    if (e?.code !== 'ENOENT') console.warn('[chat-store] 旧存档迁移失败:', e)
  }
  if (!migrated) {
    // 索引丢了但目录还在：优先扫描新版 session.jsonl（旧版 chat.jsonl 仍兼容）。
    try {
      const root = join(userData(), CHAT_DIR)
      const dirs = await fsp.readdir(root, { withFileTypes: true }).catch(() => [])
      for (const dirent of dirs) {
        if (!dirent.isDirectory()) continue
        const sessionFile = join(root, dirent.name, 'session.jsonl')
        const legacyFile = join(root, dirent.name, 'chat.jsonl')
        try {
          if (await fsp.stat(sessionFile).then((s) => s.isFile()).catch(() => false)) {
            // 用目录名临时绑定物理文件；projectChat 只读文件内容，不依赖 sessionId 归属。
            const recoveryId = `recover-${dirent.name}`
            sessionLog.bindSessionFile(recoveryId, sessionFile)
            try {
              const chat = sessionLog.projectChat(recoveryId)
              if (chat?.id) indexMap.set(String(chat.id), summaryOf(chat))
            } finally {
              sessionLog.unbindSessionFile(recoveryId)
            }
          } else {
            const parsed = parseLog(await fsp.readFile(legacyFile, 'utf8'))
            if (parsed.chat?.id) indexMap.set(String(parsed.chat.id), summaryOf(parsed.chat))
          }
        } catch { /* 单个坏文件不影响其它会话 */ }
      }
    } catch { /* 尚无 chats 目录 */ }
  }
  await writeIndexNow().catch(() => {})
}

function initialLog(chat: any): string {
  const meta = metaOf(chat)
  const lines: string[] = [JSON.stringify({ t: 'meta', chat: meta })]
  for (const message of Array.isArray(chat?.messages) ? chat.messages : []) {
    lines.push(JSON.stringify({ t: 'msg', op: 'append', m: message }))
  }
  return lines.join('\n') + '\n'
}

/** 把旧的 session-logs/<agentId>.jsonl 搬进聊天唯一日志（一次性迁移） */
async function migrateLegacyAgentLog(chat: any): Promise<void> {
  const agentId = String(chat?.agentSessionId || '').trim()
  if (!agentId) return
  const safe = encodeURIComponent(agentId).replace(/%/g, '_')
  const oldPath = join(userData(), 'session-logs', `${safe}.jsonl`)
  const target = sessionPath(String(chat.id))
  if (oldPath === target) return
  try {
    const raw = await fsp.readFile(oldPath, 'utf8')
    if (!raw.trim()) return
    await fsp.mkdir(dirname(target), { recursive: true })
    const prefix = raw.endsWith('\n') ? raw : raw + '\n'
    await fsp.appendFile(target, prefix, 'utf8')
    await fsp.unlink(oldPath).catch(() => {})
  } catch (e: any) {
    if (e?.code !== 'ENOENT') console.warn('[chat-store] 迁移旧智能体日志失败:', e)
  }
}

async function writeInitial(chat: any): Promise<ChatState> {
  const id = String(chat.id)
  const sid = sessionIdFor(id, chat.agentSessionId)
  await migrateLegacyAgentLog(chat)
  await fsp.mkdir(dirname(sessionPath(id)), { recursive: true })
  sessionLog.bindSessionFile(sid, sessionPath(id))
  const text = initialLog(chat)
  for (const line of text.split('\n')) {
    if (line.trim()) sessionLog.appendRaw(sid, line)
  }
  await sessionLog.flush(sid)
  const projected = sessionLog.projectChat(sid)
  const state: ChatState = {
    chat: projected || cloneJSON(chat),
    bytes: text.length,
    lines: text.split('\n').filter(Boolean).length,
  }
  stateCache.set(id, state)
  return state
}

async function appendEvents(id: string, events: any[], agentSessionId?: string | null): Promise<void> {
  if (!events.length) return
  const sid = sessionIdFor(id, agentSessionId)
  await fsp.mkdir(dirname(sessionPath(id)), { recursive: true })
  sessionLog.bindSessionFile(sid, sessionPath(id))
  for (const event of events) sessionLog.appendRaw(sid, JSON.stringify(event))
  await sessionLog.flush(sid)
}

function diffEvents(oldChat: any, newChat: any): any[] {
  const events: any[] = []
  const oldMeta = metaOf(oldChat)
  const newMeta = metaOf(newChat)
  const patch: any = {}
  const keys = new Set([...Object.keys(oldMeta), ...Object.keys(newMeta)])
  for (const key of keys) {
    if (JSON.stringify(oldMeta[key]) !== JSON.stringify(newMeta[key])) patch[key] = newMeta[key]
  }
  if (Object.keys(patch).length) events.push({ t: 'patch', p: patch })

  const oldMsgs = Array.isArray(oldChat?.messages) ? oldChat.messages : []
  const newMsgs = Array.isArray(newChat?.messages) ? newChat.messages : []
  const common = Math.min(oldMsgs.length, newMsgs.length)
  for (let i = 0; i < common; i += 1) {
    if (JSON.stringify(oldMsgs[i]) !== JSON.stringify(newMsgs[i])) {
      events.push({ t: 'msg', op: 'replace', i, m: newMsgs[i] })
    }
  }
  for (let i = common; i < newMsgs.length; i += 1) {
    events.push({ t: 'msg', op: 'append', m: newMsgs[i] })
  }
  // 从尾部删，避免索引错位
  for (let i = oldMsgs.length - 1; i >= newMsgs.length; i -= 1) {
    events.push({ t: 'msg', op: 'delete', i })
  }
  return events
}

/**
 * 尾部窗口保存：不读完整日志，只把窗口之后的新消息作为 append/replace 追加。
 * 这样 656MB 的会话也能继续发送，不需要先把整份历史投影到渲染层。
 */
async function saveWindowedChat(chat: any): Promise<void> {
  const id = String(chat.id)
  const seqs = Array.isArray(chat.__messageSeqs) ? chat.__messageSeqs : []
  const messages = Array.isArray(chat.messages) ? chat.messages : []
  const all = messages.map((m: any) => JSON.stringify(m))
  let snap = windowedSaves.get(id)
  if (!snap) {
    snap = { base: seqs.length, messages: [] }
    windowedSaves.set(id, snap)
  }
  const events: any[] = []
  for (let i = snap.base; i < all.length; i += 1) {
    const local = i - snap.base
    if (local < snap.messages.length) {
      if (snap.messages[local] !== all[i]) {
        events.push({ t: 'msg', op: 'replace', i, m: messages[i] })
        snap.messages[local] = all[i]
      }
    } else {
      events.push({ t: 'msg', op: 'append', m: messages[i] })
      snap.messages.push(all[i])
    }
  }
  if (events.length) {
    await appendEvents(id, events, chat.agentSessionId)
    // 窗口保存走的是增量日志，不要留下旧的完整 stateCache。
    stateCache.delete(id)
  }
  // 不要用窗口里的消息数覆盖索引：只更新标题/最后时间，保留完整 messageCount。
  const map = await ensureIndex()
  const old = map.get(id)
  if (old) {
    old.lastMessageAt = Number(chat.lastMessageAt) || Date.now()
    if (chat.title) old.title = chat.title
    scheduleIndexWrite()
  } else {
    putSummary(chat)
  }
}

async function doSaveChat(chat: any): Promise<void> {
  if (!chat || !chat.id || chat._lazy === true) return
  await ensureIndex()
  const id = String(chat.id)
  if (chat.__windowed === true) {
    await saveWindowedChat(chat)
    return
  }
  const lock = compactionLocks.get(id)
  if (lock) await lock.catch(() => {})
  let state = await readState(id, false, chat.agentSessionId)
  if (!state) {
    state = await writeInitial(chat)
    putSummary(chat)
    return
  }
  const events = diffEvents(state.chat, chat)
  if (!events.length) {
    putSummary(chat)
    return
  }
  await appendEvents(id, events, chat.agentSessionId)
  state.lines += events.length
  state.chat = sessionLog.projectChat(sessionIdFor(id, chat.agentSessionId)) || cloneJSON(chat)
  // 影子校验：同一个物理日志回放出的聊天投影必须和渲染层提交的聊天一致。
  try {
    const projection = state.chat
    const expectedCount = Array.isArray(chat.messages) ? chat.messages.length : 0
    const actualCount = Array.isArray(projection?.messages) ? projection.messages.length : 0
    if (!projection || actualCount !== expectedCount || String(projection.title || '') !== String(chat.title || '')) {
      console.warn('[chat-store] 聊天投影不一致', {
        id,
        expectedCount,
        actualCount,
        expectedTitle: chat.title,
        actualTitle: projection?.title,
      })
    }
  } catch (e) {
    console.warn('[chat-store] 聊天投影校验失败:', e)
  }
  putSummary(chat)
}

/** 保存单个聊天（渲染层 P1 起的主力入口） */
export async function saveChat(chat: any): Promise<void> {
  if (!chat || !chat.id || chat._lazy === true) return
  const id = String(chat.id)
  const prev = chatQueues.get(id) || Promise.resolve()
  const next = prev
    .catch(() => { /* 前一次失败不阻塞后一次 */ })
    .then(() => doSaveChat(chat))
  chatQueues.set(id, next)
  try {
    await next
  } finally {
    if (chatQueues.get(id) === next) chatQueues.delete(id)
  }
}

/** 保持旧 API：保存一批聊天（只写非懒加载的） */
export async function saveChats(chats: any[]): Promise<void> {
  const list = Array.isArray(chats) ? chats.filter((c) => c && c.id && c._lazy !== true) : []
  if (!list.length) return
  await Promise.all(list.map((chat) => saveChat(chat)))
}

export async function flushChats(): Promise<void> {
  const pending = [...chatQueues.values()]
  if (pending.length) await Promise.allSettled(pending)
  await indexWriteChain.catch(() => {})
}

/** 同步保存单个聊天：退出前也走 append 事件，不重写历史日志 */
function ensureIndexMapSync(): void {
  if (indexMap) return
  indexMap = new Map()
  try {
    const parsed = JSON.parse(readFileSync(indexPath(), 'utf8'))
    const list = Array.isArray(parsed?.chats) ? parsed.chats : []
    for (const entry of list) if (entry?.id) indexMap.set(String(entry.id), entry)
  } catch { /* 首次运行 / 索引不存在 */ }
}

function saveChatSync(chat: any): void {
  if (!chat || !chat.id || chat._lazy === true) return
  const id = String(chat.id)
  const sid = sessionIdFor(id, chat.agentSessionId)
  try {
    mkdirSync(dirname(sessionPath(id)), { recursive: true })
    sessionLog.bindSessionFile(sid, sessionPath(id))
    let previous = stateCache.get(id)?.chat
    if (!previous) {
      try {
        const parsed = parseLog(readFileSync(sessionPath(id), 'utf8'))
        previous = parsed.chat || undefined
      } catch { /* 新聊天 / 尚无文件 */ }
    }
    const events = previous
      ? diffEvents(previous, chat)
      : initialLog(chat).split('\n').filter(Boolean).map((line) => JSON.parse(line))
    for (const event of events) sessionLog.appendRaw(sid, JSON.stringify(event))
    sessionLog.flushAllSync()
    stateCache.set(id, { chat: cloneJSON(chat), bytes: 0, lines: events.length })
    ensureIndexMapSync()
    indexMap!.set(id, summaryOf(chat))
  } catch (e) {
    console.error('[chat-store] 退出前同步写失败:', e)
  }
}

export function saveChatsSync(chats: any[]): void {
  const list = Array.isArray(chats) ? chats.filter((c) => c && c.id && c._lazy !== true) : []
  if (!list.length) return
  for (const chat of list) saveChatSync(chat)
  ensureIndexMapSync()
  try {
    const payload = { version: VERSION, savedAt: Date.now(), chats: [...(indexMap?.values() || [])] }
    const path = indexPath()
    const tmp = `${path}.sync-tmp`
    writeFileSync(tmp, JSON.stringify(payload), 'utf8')
    renameSync(tmp, path)
    lastSavedAt = payload.savedAt
  } catch (e) {
    console.error('[chat-store] 退出前同步写索引失败:', e)
  }
}

export function flushChatsSync(): void {
  // 退出路径只保留已加载聊天；每个聊天追加增量事件，不重写历史
  ensureIndexMapSync()
  for (const [id, state] of stateCache) {
    saveChatSync({ ...state.chat, id })
  }
}

export async function loadChatIndex(): Promise<ChatIndexInfo> {
  const map = await ensureIndex()
  const chats = [...map.values()].map((entry) => cloneJSON(entry))
  const exists = chats.length > 0
  return { chats, savedAt: lastSavedAt, exists }
}

/**
 * 聊天投影：只从 chat.jsonl 的事件回放得到 Chat。
 * `chats:get` / 懒加载 / 导出都走这里，不再把 messages 另存一份快照。
 */
export async function projectChat(id: string): Promise<any | null> {
  if (!id) return null
  const map = await ensureIndex()
  const summary = map.get(String(id))
  const state = await readState(String(id), false, summary?.agentSessionId)
  return state ? cloneJSON(state.chat) : null
}

/**
 * 大聊天首屏：只返回尾部窗口，不把完整日志塞给渲染层。
 * 该对象带 `__windowed=true`，渲染层在保存前必须先换回完整 snapshot。
 */
export async function loadChatWindow(id: string, maxTailBytes = 8 * 1024 * 1024): Promise<any | null> {
  if (!id) return null
  const map = await ensureIndex()
  const summary = map.get(String(id))
  const sid = sessionIdFor(String(id), summary?.agentSessionId)
  sessionLog.bindSessionFile(sid, sessionPath(String(id)))
  const chat = sessionLog.projectChatWindow(sid, Math.max(256 * 1024, Number(maxTailBytes) || 8 * 1024 * 1024))
  if (chat) chat.__windowBytes = Math.max(256 * 1024, Number(maxTailBytes) || 8 * 1024 * 1024)
  // 重新取窗口后，窗口基线变了，清掉旧的增量保存快照。
  windowedSaves.delete(String(id))
  if (!chat) return null
  if (summary) {
    // 尾部窗口可能看不到早期 title/config patch，用索引摘要补齐。
    if (summary.title) chat.title = summary.title
    if (summary.config) chat.config = summary.config
    if (summary.mode) chat.mode = summary.mode
    if (summary.agentSessionId) chat.agentSessionId = summary.agentSessionId
    if (summary.agentSessionSignature) chat.agentSessionSignature = summary.agentSessionSignature
    if (summary.messageCount) chat.messageCount = summary.messageCount
    if (summary.lastMessageAt) chat.lastMessageAt = summary.lastMessageAt
  }
  return cloneJSON(chat)
}

/**
 * 参照 DSH：压缩只追加 compaction 事件，投影隐藏旧消息，原始事件不删除。
 * fromSeq/toSeq 是消息事件的全局 seq（同一 session.jsonl 内）。
 */
export async function compactChat(id: string, fromSeq: number, toSeq: number, summary: string): Promise<void> {
  const sid = String(id)
  if (compactionLocks.has(sid)) throw new Error('compaction busy')
  let release!: () => void
  const lock = new Promise<void>((resolve) => { release = resolve })
  compactionLocks.set(sid, lock)
  try {
    const state = await readState(sid)
    if (!state) return
    const chat = state.chat
    const agentSessionId = chat.agentSessionId
    const seqs = Array.isArray(chat.__messageSeqs) ? chat.__messageSeqs : []
    const headSeq = Number(seqs[seqs.length - 1]) || 0
    const cid = `compact-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const at = Date.now()
    // 轻量事务锁：start 记录压缩开始时的消息头 seq，summary 提交前校验范围没有漂移。
    const start = { t: 'compaction/start', id: cid, headSeq, ts: at }
    const event = { t: 'compaction/summary', id: cid, fromSeq: Number(fromSeq), toSeq: Number(toSeq), headSeq, summary: String(summary || ''), ts: at }
    const end = { t: 'compaction/end', id: cid, ts: at }
    const sessionId = sessionIdFor(sid, agentSessionId)
    sessionLog.bindSessionFile(sessionId, sessionPath(sid))
    sessionLog.appendRaw(sessionId, JSON.stringify(start))
    await sessionLog.flush(sessionId)

    // 提交前重新投影，确认消息头没有变化；变了就放弃本次压缩，不写 summary。
    const latest = sessionLog.projectChat(sessionId)
    const latestSeqs = Array.isArray(latest?.__messageSeqs) ? latest.__messageSeqs : []
    const latestHead = Number(latestSeqs[latestSeqs.length - 1]) || 0
    if (!latest || latestHead !== headSeq) {
      sessionLog.appendRaw(sessionId, JSON.stringify({ ...end, error: 'range-changed' }))
      await sessionLog.flush(sessionId)
      return
    }

    for (const item of [event, end]) sessionLog.appendRaw(sessionId, JSON.stringify(item))
    await sessionLog.flush(sessionId)
    const next = applyEvent(state.chat, event)
    state.chat = next
    stateCache.set(sid, state)
    putSummary(next)
  } finally {
    compactionLocks.delete(sid)
    release()
  }
}

export async function loadChat(id: string): Promise<any | null> {
  return projectChat(id)
}

/** 兼容旧 API：返回全部完整聊天（工具 / 导出等低频路径用） */
export async function loadChats(): Promise<ChatArchiveInfo> {
  const index = await loadChatIndex()
  const chats: any[] = []
  for (const summary of index.chats) {
    const chat = await loadChat(String(summary.id))
    if (chat) chats.push(chat)
  }
  return { chats, savedAt: index.savedAt, exists: index.exists }
}

export async function deleteChat(id: string): Promise<void> {
  if (!id) return
  const sid = String(id)
  const queue = chatQueues.get(sid)
  if (queue) await queue.catch(() => {})
  const summary = (await ensureIndex()).get(sid)
  sessionLog.remove(sessionIdFor(sid, summary?.agentSessionId))
  stateCache.delete(sid)
  removeSummary(sid)
  try {
    await fsp.rm(chatDir(sid), { recursive: true, force: true })
  } catch (e) {
    console.warn('[chat-store] 删除聊天目录失败:', e)
  }
}

export async function clearChats(): Promise<void> {
  for (const queue of chatQueues.values()) await queue.catch(() => {})
  await indexWriteChain.catch(() => {})
  stateCache.clear()
  indexMap = new Map()
  // 聊天事件文件在 chats/<id>/session.jsonl，sessionLog 里同样登记了，先清掉内存缓存与映射
  for (const row of sessionLog.listSessions()) {
    if (String(row.id).startsWith('chat_')) sessionLog.remove(row.id)
  }
  try {
    await fsp.rm(join(userData(), CHAT_DIR), { recursive: true, force: true })
  } catch { /* ignore */ }
  await fsp.mkdir(userData(), { recursive: true }).catch(() => {})
  const payload = { version: VERSION, savedAt: Date.now(), chats: [] }
  lastBytes = await atomicWrite(indexPath(), JSON.stringify(payload))
  lastSavedAt = payload.savedAt
  try { await fsp.unlink(legacyPath()) } catch { /* ignore */ }
}

/** 存档概况：索引消息数 + 目录真实字节 */
export async function statChats(): Promise<{
  exists: boolean
  chats: number
  messages: number
  bytes: number
  savedAt: number
}> {
  const index = await loadChatIndex()
  const messages = index.chats.reduce((n, c: any) => n + (Number(c.messageCount) || 0), 0)
  let bytes = 0
  try {
    const root = join(userData(), CHAT_DIR)
    const dirs = await fsp.readdir(root, { withFileTypes: true })
    for (const dirent of dirs) {
      if (!dirent.isDirectory()) continue
      const sub = join(root, dirent.name)
      const files = await fsp.readdir(sub, { withFileTypes: true })
      for (const file of files) {
        if (!file.isFile()) continue
        try { bytes += (await fsp.stat(join(sub, file.name))).size } catch { /* ignore */ }
      }
    }
  } catch { /* 尚无目录 */ }
  return {
    exists: index.exists,
    chats: index.chats.length,
    messages,
    bytes: bytes || lastBytes,
    savedAt: index.savedAt || lastSavedAt,
  }
}
