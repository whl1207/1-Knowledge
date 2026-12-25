/**
 * cua-service.ts — AI-KM 电脑操作服务（Windows 优先，参考 DSH Computer Use）
 *
 * 所有桌面权限、应用授权、窗口句柄/快照有效性、队列、审计与截图都在主进程收口。
 * 原生系统调用在独立 resources/native/cua-win-x64.exe 中执行，不进入 Electron 渲染层。
 */

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import readline from 'node:readline'
import { requestQuestions } from './agent-loop'

export class CuaError extends Error {
  code: string
  constructor(code: string, message: string) { super(message); this.name = 'CuaError'; this.code = code }
}

export interface CuaContext {
  agentId?: string
  sessionId?: string
  rootId?: string
  depth?: number
  approvalPolicy?: 'ask' | 'never'
  /** 定时任务等无人值守运行：不能弹应用授权，但交互式 never 预设仍可请求独立的应用同意 */
  unattended?: boolean
}

export interface CuaRecentOp {
  at: number
  method: string
  appId?: string
  appName?: string
  windowId?: string
  ok: boolean
  detail?: string
}

interface GrantRecord { decision: 'allow' | 'deny'; appName?: string; at: number }
interface GrantStore {
  version: 2
  always: Record<string, GrantRecord>
  session: Record<string, Record<string, GrantRecord>>
  /** DSH-style preference: whether the model may REQUEST system input. Actual input still needs per-session consent. */
  systemInputAllowed: boolean
}

interface Pending { resolve: (v: any) => void; reject: (e: any) => void; timer: ReturnType<typeof setTimeout> }

const METHODS = ['listApps', 'findApps', 'getWindows', 'getAccessibilityTree', 'getScreenshot', 'invoke', 'setValue', 'click', 'drag', 'scroll', 'pressKey', 'typeText', 'mouseMove', 'activate', 'show', 'launch']
/** Linux 没有可靠的窗口消息输入通道：指针/键盘统一走 XTest，因此需要会话级系统键鼠授权。 */
// clickElement on Linux performs an AT-SPI action (no XTest); coordinate click/drag/etc do.
const LINUX_SYSTEM_INPUT_METHODS = new Set(['click', 'drag', 'scroll', 'pressKey', 'typeText', 'mouseMove'])

function rootOf(ctx: CuaContext): string {
  return String(ctx?.rootId || ctx?.agentId || ctx?.sessionId || 'root')
}

function oneLine(v: unknown, max = 200): string {
  return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

class CuaService {
  private proc: ChildProcess | null = null
  private rl: readline.Interface | null = null
  private seq = 0
  private pending = new Map<string, Pending>()
  private paused = new Set<string>()
  private systemInputDecisions = new Map<string, 'allow' | 'deny'>()
  private systemInputAsking = new Set<string>()
  private latestSnapshot = new Map<string, string>()
  private lastShot = new Map<string, { width: number; height: number; sourceWidth: number; sourceHeight: number }>()
  /** Public window records discovered by getWindows; IDs stay usable in later cua_run_code calls. */
  private windowDetails = new Map<string, { appId: string; info: any }>()
  private recent: CuaRecentOp[] = []
  private auditLoaded = false
  private appNames = new Map<string, string>()
  private store: GrantStore = { version: 2, always: {}, session: {}, systemInputAllowed: true }
  private loaded = false
  private broadcastFn: ((channel: string, payload?: any) => void) | null = null
  private helperOverride: string | null = null

  setBroadcast(fn: ((channel: string, payload?: any) => void) | null): void { this.broadcastFn = fn }
  private changed(rootId?: string): void {
    try { this.broadcastFn?.('cua:changed', { rootId, at: Date.now() }) } catch { /* 忽略 */ }
  }

  setHelperPath(p: string | null): void { this.helperOverride = p; this.stopHelper() }

  helperPath(): string {
    if (this.helperOverride) return this.helperOverride
    const fileName = process.platform === 'win32'
      ? 'cua-win-x64.exe'
      : process.platform === 'linux' ? 'cua-linux-helper.py' : ''
    if (!fileName) return ''
    const candidates = [
      process.resourcesPath ? path.join(process.resourcesPath, 'native', fileName) : '',
      path.join(app.getAppPath(), 'resources', 'native', fileName),
      path.join(process.cwd(), 'resources', 'native', fileName),
    ].filter(Boolean)
    return candidates.find((p) => { try { return fs.existsSync(p) } catch { return false } }) || candidates[1] || ''
  }

  private helperArgv(): { command: string; args: string[]; path: string } | null {
    const helper = this.helperPath()
    if (!helper) return null
    if (process.platform === 'linux' || helper.endsWith('.py')) {
      const py = process.env.AIKM_CUA_PYTHON
        || ['/usr/bin/python3', '/usr/local/bin/python3'].find((p) => { try { return fs.existsSync(p) } catch { return false } })
        || ''
      if (!py) return null
      return { command: py, args: [helper], path: helper }
    }
    return { command: helper, args: [], path: helper }
  }

  isAvailable(): boolean {
    const h = this.helperArgv()
    if (!h) return false
    try { return fs.existsSync(h.path) && fs.existsSync(h.command) } catch { return false }
  }

  private ensureHelper(): ChildProcess {
    if (!this.isAvailable()) throw new CuaError('CUA_UNAVAILABLE', process.platform === 'linux'
      ? '电脑操作 Linux Helper 不可用：需要 python3 与 resources/native/cua-linux-helper.py'
      : '电脑操作原生 Helper 不可用：当前仅支持 Windows / Linux 桌面版')
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return this.proc
    const h = this.helperArgv()!
    const p = spawn(h.command, h.args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    this.proc = p
    this.rl = readline.createInterface({ input: p.stdout! })
    this.rl.on('line', (line) => {
      let msg: any
      try { msg = JSON.parse(line) } catch { return }
      const wait = this.pending.get(String(msg?.id || ''))
      if (!wait) return
      this.pending.delete(String(msg?.id || ''))
      clearTimeout(wait.timer)
      if (msg.ok) wait.resolve(msg)
      else wait.reject(new CuaError(String(msg.code || 'NATIVE_ERROR'), String(msg.error || '原生操作失败')))
    })
    p.on('exit', () => {
      if (this.proc !== p) return
      this.proc = null
      try { this.rl?.close() } catch { /* ignore */ }
      this.rl = null
      for (const [id, pnd] of this.pending) {
        clearTimeout(pnd.timer)
        pnd.reject(new CuaError('CUA_HELPER_EXITED', '电脑操作 Helper 已退出，请重试'))
        this.pending.delete(id)
      }
    })
    p.on('error', (e) => {
      if (this.proc !== p) return
      this.proc = null
      for (const [id, pnd] of this.pending) {
        clearTimeout(pnd.timer)
        pnd.reject(new CuaError('CUA_HELPER_FAILED', `电脑操作 Helper 启动/通信失败：${e?.message || e}`))
        this.pending.delete(id)
      }
    })
    p.stderr?.on('data', (d) => console.warn('[cua-helper]', String(d).slice(0, 500)))
    return p
  }

  private call(method: string, payload: Record<string, any> = {}, timeoutMs = 30_000): Promise<any> {
    const proc = this.ensureHelper()
    return new Promise((resolve, reject) => {
      const id = String(++this.seq)
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new CuaError('NATIVE_TIMEOUT', `电脑操作超时（${Math.round(timeoutMs / 1000)}s）：${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try { proc.stdin!.write(JSON.stringify({ id, method, ...payload }) + '\n') }
      catch (e: any) { clearTimeout(timer); this.pending.delete(id); reject(new CuaError('CUA_HELPER_FAILED', e?.message || String(e))) }
    })
  }

  stopHelper(): void {
    const p = this.proc
    this.proc = null
    try { p?.stdin?.end() } catch { /* ignore */ }
    try { p?.kill() } catch { /* ignore */ }
    try { this.rl?.close() } catch { /* ignore */ }
    this.rl = null
    for (const [id, pnd] of this.pending) {
      clearTimeout(pnd.timer)
      pnd.reject(new CuaError('CUA_HELPER_EXITED', '电脑操作 Helper 已重新启动，请重试'))
      this.pending.delete(id)
    }
  }

  dispose(): void {
    this.stopHelper()
    this.pending.clear()
  }

  // ---------------- grants / settings ----------------
  private storeFile(): string {
    return path.join(app.getPath('userData'), 'cua-grants.json')
  }
  /** Windows executable paths compare case-insensitively (DSH application permission semantics). */
  private canonicalAppId(id: string): string {
    const s = String(id || '')
    return process.platform === 'win32' && path.isAbsolute(s) ? path.normalize(s).toLowerCase() : s
  }
  private normalizeGrantMap(input: any): Record<string, GrantRecord> {
    const out: Record<string, GrantRecord> = {}
    if (input && typeof input === 'object') {
      for (const [rawId, rec] of Object.entries(input)) {
        if (!rec || typeof rec !== 'object') continue
        const id = this.canonicalAppId(rawId)
        const rec2 = rec as GrantRecord
        if (!out[id] || Number(rec2.at) >= Number(out[id].at)) out[id] = rec2
      }
    }
    return out
  }
  private loadStore(): void {
    if (this.loaded) return
    this.loaded = true
    try {
      if (fs.existsSync(this.storeFile())) {
        const raw = JSON.parse(fs.readFileSync(this.storeFile(), 'utf8'))
        if (raw && typeof raw === 'object') {
          const session: Record<string, Record<string, GrantRecord>> = {}
          if (raw.session && typeof raw.session === 'object') {
            for (const [rootId, grants] of Object.entries(raw.session)) session[rootId] = this.normalizeGrantMap(grants)
          }
          const legacyPreference = Number(raw.version) < 2
          const normalized: GrantStore = {
            version: 2,
            always: this.normalizeGrantMap(raw.always),
            session,
            // v1 defaulted this switch to false and used it as a direct permission gate.
            // v2 follows DSH: it only allows REQUESTS (on by default); real input always
            // requires a separate per-session approval in ensureSystemInputApproval().
            systemInputAllowed: legacyPreference ? true : raw.systemInputAllowed === true,
          }
          this.store = normalized
          if (JSON.stringify(normalized) !== JSON.stringify(raw)) this.saveStore()
        }
      }
    } catch { /* 损坏则重新开始 */ }
  }
  private saveStore(): void {
    try { fs.writeFileSync(this.storeFile(), JSON.stringify(this.store, null, 2), 'utf8') } catch (e) { console.warn('[cua] save grants failed', e) }
  }
  private appendAudit(op: CuaRecentOp): void {
    try {
      fs.appendFileSync(path.join(app.getPath('userData'), 'cua-audit.jsonl'), JSON.stringify(op) + '\n', 'utf8')
    } catch (e) { console.warn('[cua] append audit failed', e) }
  }
  private loadAuditTail(): void {
    if (this.auditLoaded) return
    this.auditLoaded = true
    if (this.recent.length) return
    try {
      const file = path.join(app.getPath('userData'), 'cua-audit.jsonl')
      if (!fs.existsSync(file)) return
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-300)
      for (const line of lines) {
        try { const op = JSON.parse(line); if (op && typeof op.at === 'number') this.recent.push(op) } catch { /* skip malformed row */ }
      }
      if (this.recent.length > 300) this.recent = this.recent.slice(-300)
    } catch { /* history display is best-effort; grants stay authoritative */ }
  }

  private decide(rootId: string, appId: string): GrantRecord | null {
    this.loadStore()
    const id = this.canonicalAppId(appId)
    const s = this.store.session[rootId]?.[id]
    if (s) return s
    return this.store.always[id] || null
  }

  private async authorize(app: any, ctx: CuaContext): Promise<void> {
    const rootId = rootOf(ctx)
    const appId = this.canonicalAppId(String(app.id || app.exePath || ''))
    if (!appId) throw new CuaError('APP_NOT_FOUND', '应用标识为空')
    const known = this.decide(rootId, appId)
    if (known?.decision === 'allow') return
    if (known?.decision === 'deny') throw new CuaError('APP_ACCESS_DENIED', `当前会话已拒绝访问应用「${app.name || appId}」`)
    if ((Number(ctx.depth) || 0) > 0) throw new CuaError('APP_APPROVAL_UNAVAILABLE', '子代理不能自行申请新应用授权：请把应用名称汇报给父代理，由根会话批准后重试。')
    if (ctx.unattended === true) throw new CuaError('APP_APPROVAL_UNAVAILABLE', '当前为定时任务/无人值守运行，不能弹出应用授权；请由用户在交互会话中批准该应用。')
    const agentId = String(ctx.agentId || ctx.sessionId || '')
    if (!agentId) throw new CuaError('APP_APPROVAL_UNAVAILABLE', '没有可询问的会话，无法申请应用授权')
    const appName = oneLine(app.name || app.displayName || path.basename(appId), 80)
    let answers: any
    try {
      answers = await requestQuestions(agentId, [{
        id: `cua-app-${Date.now().toString(36)}`,
        header: '电脑操作授权',
        question: `智能体请求读取并操作应用「${appName}」的窗口。\n\n允许后它可以查看该应用窗口内容并执行点击/输入；请只授权当前任务需要的应用。`,
        options: [
          { label: '允许此会话', description: '当前聊天及其子代理有效，重启后需重新批准' },
          { label: '始终允许', description: '保存到电脑操作授权列表，直到你撤销' },
          { label: '拒绝', description: '仅拒绝本次请求，下次仍会询问' },
          { label: '始终拒绝', description: '保存拒绝决定，直到你在右侧面板清除/撤销' },
        ],
      }])
    } catch (e: any) { throw new CuaError('APP_APPROVAL_UNAVAILABLE', `应用授权询问失败：${e?.message || e}`) }
    const selected = Array.isArray(answers?.[0]?.selected) ? answers[0].selected.map(String) : []
    const now = Date.now()
    const rec: GrantRecord = { decision: selected.includes('允许此会话') || selected.includes('始终允许') ? 'allow' : 'deny', appName, at: now }
    if (selected.includes('始终允许') || selected.includes('始终拒绝')) {
      this.store.always[appId] = rec
      // 清掉旧 session 覆盖，让 always 决策生效
      if (this.store.session[rootId]) delete this.store.session[rootId][appId]
    } else if (selected.includes('允许此会话') || selected.includes('拒绝')) {
      if (!this.store.session[rootId]) this.store.session[rootId] = {}
      this.store.session[rootId][appId] = rec
    }
    this.saveStore(); this.changed(rootId)
    if (rec.decision !== 'allow') throw new CuaError('APP_ACCESS_DENIED', `用户未允许操作应用「${appName}」`)
  }

  private requireAllowed(rootId: string, appId: string): void {
    const known = this.decide(rootId, appId)
    if (known?.decision !== 'allow') throw new CuaError('APP_ACCESS_DENIED', '应用授权不存在或已撤销，请重新选择应用并请求授权')
  }

  private entry(ctx: CuaContext, method: string, appId?: string, windowId?: string): { rootId: string; appName: string } {
    const rootId = rootOf(ctx)
    if (this.paused.has(rootId)) throw new CuaError('CUA_PAUSED', '当前会话的电脑操作已暂停，请在右侧「电脑操作」面板恢复')
    const appName = appId ? (this.appNames.get(appId) || path.basename(appId)) : ''
    return { rootId, appName }
  }

  private record(op: CuaRecentOp, rootId = ''): void {
    this.recent.push(op)
    if (this.recent.length > 300) this.recent = this.recent.slice(-300)
    this.appendAudit(op)
    try { this.broadcastFn?.('cua:changed', { rootId, at: op.at }) } catch { /* ignore */ }
  }

  /**
   * DSH-style session consent for real keyboard/mouse input. The profile setting only
   * permits requests; the first actual request in a live session asks the user and the
   * answer lives in memory until the session root changes or AI-KM restarts.
   * @returns true only when this call obtained a fresh approval (for automatic activation).
   */
  private async ensureSystemInputApproval(ctx: CuaContext): Promise<boolean> {
    const rootId = rootOf(ctx)
    if ((Number(ctx.depth) || 0) > 0) {
      throw new CuaError('SYSTEM_INPUT_UNAVAILABLE', '子代理不能直接控制系统键鼠；请使用窗口定向动作，或把需要系统输入的操作交给主代理。')
    }
    const existing = this.systemInputDecisions.get(rootId)
    if (existing === 'allow') return false
    if (existing === 'deny') throw new CuaError('SYSTEM_INPUT_DENIED', '用户已在当前会话拒绝系统键鼠授权，未发送输入；请继续使用不需要系统键鼠的操作。')
    if (this.systemInputAsking.has(rootId)) throw new CuaError('SYSTEM_INPUT_PENDING', '当前会话正在等待用户回答系统键鼠授权，请等它完成后再试。')
    if (ctx.unattended === true) throw new CuaError('SYSTEM_INPUT_APPROVAL_UNAVAILABLE', '定时任务/无人值守运行不能弹出系统键鼠授权；请由用户在交互会话中批准。')
    const agentId = String(ctx.agentId || ctx.sessionId || '')
    if (!agentId) throw new CuaError('SYSTEM_INPUT_APPROVAL_UNAVAILABLE', '没有可询问的会话，无法申请系统键鼠授权')
    this.systemInputAsking.add(rootId)
    let answered = false
    let granted = false
    try {
      const answers = await requestQuestions(agentId, [{
        id: 'cua-system-input',
        header: '系统键鼠授权',
        question: '允许智能体直接控制你的键盘和鼠标吗？',
        options: [
          { label: '允许此会话', description: '允许真实鼠标移动/点击和键盘输入，可能打断你当前的操作；仅本会话有效，重启 AI-KM 后失效' },
          { label: '拒绝', description: '本会话不再询问系统键鼠；仍可使用无障碍树、invoke/setValue、截图等非系统操作' },
        ],
      }])
      const answer = Array.isArray(answers) ? answers[0] : null
      const selected = Array.isArray(answer?.selected) ? answer.selected.map(String) : []
      answered = !!answer
      granted = answered && selected.length === 1 && selected[0] === '允许此会话' && !String(answer?.custom || '').trim()
    } catch (e: any) {
      throw new CuaError('SYSTEM_INPUT_APPROVAL_UNAVAILABLE', `系统键鼠授权询问失败，未发送输入：${e?.message || e}`)
    } finally {
      this.systemInputAsking.delete(rootId)
    }
    if (!answered) throw new CuaError('SYSTEM_INPUT_APPROVAL_CANCELLED', '系统键鼠授权被取消，未发送输入；继续使用非系统操作，除非用户主动要求重试。')
    this.systemInputDecisions.set(rootId, granted ? 'allow' : 'deny')
    this.changed(rootId)
    if (!granted) throw new CuaError('SYSTEM_INPUT_DENIED', '用户已拒绝当前会话的系统键鼠授权，未发送输入。')
    return true
  }

  /** 所有窗口操作统一入口：暂停检查 + 应用授权 + 原生调用 + 最近操作审计。 */
  private async rpc(ctx: CuaContext, method: string, payload: Record<string, any>, opts: { appId?: string; windowId?: string; timeoutMs?: number; detail?: string } = {}): Promise<any> {
    const appId = this.canonicalAppId(String(opts.appId || ''))
    const { rootId, appName } = this.entry(ctx, method, appId, opts.windowId)
    if (appId) this.requireAllowed(rootId, appId)
    let system = payload.useSystemInput === true
    if (process.platform === 'linux' && LINUX_SYSTEM_INPUT_METHODS.has(method)) {
      system = true
      payload.useSystemInput = true
    }
    if (system) {
      this.loadStore()
      if (!this.store.systemInputAllowed) throw new CuaError('SYSTEM_INPUT_DISABLED', '用户已在右侧「电脑操作」面板关闭「允许键鼠请求」，不能使用真实系统键鼠；请不要重试该系统输入。')
      const newlyApproved = await this.ensureSystemInputApproval(ctx)
      // The user may have paused, disabled requests or revoked the application while the
      // approval card was open; revalidate before the first input is dispatched.
      this.loadStore()
      if (!this.store.systemInputAllowed) throw new CuaError('SYSTEM_INPUT_DISABLED', '用户已关闭「允许键鼠请求」，本次未发送系统输入。')
      if (this.paused.has(rootId)) throw new CuaError('CUA_PAUSED', '当前会话的电脑操作已暂停，本次未发送系统输入。')
      if (appId) this.requireAllowed(rootId, appId)
      // DSH automatically reactivates the target after fresh system-input consent, before
      // dispatching that first operation. Later calls rely on the model/recent foreground.
      if (newlyApproved && appId && opts.windowId && method !== 'activate' && method !== 'show') {
        try {
          const activated = await this.call('activate', { appId, windowId: String(opts.windowId) }, 5_000)
          if (activated?.foregroundChanged === false) throw new Error('foregroundChanged=false')
        } catch (e: any) {
          throw new CuaError('SYSTEM_INPUT_APPROVED', `用户已允许当前会话使用系统键鼠，但自动激活目标窗口失败，本次未发送输入（${e?.message || e}）。请检查窗口状态，可调用 win.activate() 后再重试。`)
        }
      }
    }
    if (opts.windowId) payload.windowId = String(opts.windowId)
    if (appId) payload.appId = appId
    const started = Date.now()
    try {
      const r = await this.call(method, payload, opts.timeoutMs || (method === 'getAccessibilityTree' ? 45_000 : 30_000))
      const notDispatched = !!(r && typeof r === 'object' && r.dispatched === false)
      this.record({
        at: started, method, appId, appName, windowId: opts.windowId,
        ok: !notDispatched,
        detail: notDispatched ? `${r.reason || 'NOT_DISPATCHED'}: ${oneLine(r.message || 'no applicable action', 160)}` : opts.detail,
      }, rootId)
      return r
    } catch (e: any) {
      this.record({ at: started, method, appId, appName, windowId: opts.windowId, ok: false, detail: e?.code ? `${e.code}: ${oneLine(e.message, 160)}` : oneLine(e?.message, 180) }, rootId)
      throw e
    }
  }

  // ---------------- discovery / apps ----------------
  async capabilities(): Promise<any> {
    if (!this.isAvailable()) throw new CuaError('CUA_UNAVAILABLE', '电脑操作当前不可用：仅 Windows / Linux 桌面版且 Helper 可用')
    return await this.call('capabilities')
  }
  async listApps(): Promise<any[]> {
    if (!this.isAvailable()) return []
    const r = await this.call('listApps')
    const apps = (r.apps || []).map((a: any) => {
      const id = this.canonicalAppId(String(a.id || a.exePath || ''))
      this.appNames.set(id, String(a.name))
      return { ...a, id, exePath: this.canonicalAppId(String(a.exePath || a.id || '')) }
    })
    return apps
  }
  async findApps(query: string, maxAppMatches = 20): Promise<any[]> {
    if (!this.isAvailable()) return []
    const r = await this.call('findApps', { query: String(query ?? ''), maxAppMatches })
    const apps = (r.apps || []).map((a: any) => {
      const id = this.canonicalAppId(String(a.id || a.exePath || ''))
      this.appNames.set(id, String(a.name))
      return { ...a, id, exePath: this.canonicalAppId(String(a.exePath || a.id || '')) }
    })
    return apps
  }
  async getApp(selector: string, ctx: CuaContext): Promise<any> {
    if (!this.isAvailable()) throw new CuaError('CUA_UNAVAILABLE', '电脑操作当前不可用：仅 Windows / Linux 桌面版且 Helper 可用')
    const q = String(selector || '').trim()
    if (!q) throw new CuaError('INVALID_ARGUMENT', 'getApp(selector) 需要应用 id、exe 路径或名称')
    let apps = await this.listApps()
    let app = apps.find((a: any) => String(a.id).toLowerCase() === q.toLowerCase())
      || apps.find((a: any) => String(a.exePath || '').toLowerCase() === q.toLowerCase())
      || apps.find((a: any) => String(a.name || '').toLowerCase() === q.toLowerCase())
    if (!app) {
      if (fs.existsSync(q) && q.toLowerCase().endsWith('.exe')) {
        const exe = this.canonicalAppId(path.resolve(q))
        app = { id: exe, name: path.basename(q, '.exe'), exePath: exe, isRunning: false, windowCount: 0 }
      }
      else {
        const hits = apps.filter((a: any) => String(a.name || '').toLowerCase().includes(q.toLowerCase()))
        if (hits.length > 1) throw new CuaError('AMBIGUOUS_APP', `应用名称「${q}」匹配多个应用，请使用应用 id / exe 路径`)
        if (hits.length === 1) app = hits[0]
      }
    }
    if (!app) throw new CuaError('APP_NOT_FOUND', `未找到正在运行的应用「${q}」；可传绝对 exe 路径，或先让用户打开应用`)
    await this.authorize(app, ctx)
    if (!app.isRunning && app.exePath) {
      await this.call('launch', { exePath: app.exePath })
      app.isRunning = true
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 250))
        const wins = await this.call('getWindows', { appId: app.id }).catch(() => ({ windows: [] }))
        if ((wins.windows || []).length) break
      }
    }
    const canonicalId = this.canonicalAppId(String(app.id))
    this.appNames.set(canonicalId, String(app.name))
    app = { ...app, id: canonicalId, exePath: this.canonicalAppId(String(app.exePath || canonicalId)) }
    return app
  }
  async getWindows(appId: string, ctx: CuaContext): Promise<any[]> {
    const r = await this.rpc(ctx, 'getWindows', {}, { appId })
    const rows = r.windows || []
    const canonical = this.canonicalAppId(String(appId || ''))
    for (const row of rows) {
      const wid = String(row.windowId)
      this.windowDetails.delete(wid)
      this.windowDetails.set(wid, { appId: canonical, info: row })
    }
    while (this.windowDetails.size > 1000) {
      const first = this.windowDetails.keys().next().value
      if (first === undefined) break
      this.windowDetails.delete(first)
    }
    return rows
  }
  /** CuaApp.getWindow() can rebuild a Window after a new cua_run_code without another native request. */
  cachedWindowInfo(appId: string, windowId: string): any | null {
    const e = this.windowDetails.get(String(windowId))
    return e && e.appId === this.canonicalAppId(String(appId || '')) ? e.info : null
  }
  async launch(appId: string, ctx: CuaContext): Promise<any> {
    const exe = this.canonicalAppId(String(appId || ''))
    if (!exe || !path.isAbsolute(exe) || !exe.toLowerCase().endsWith('.exe') || !fs.existsSync(exe)) {
      throw new CuaError('APP_NOT_FOUND', 'launch() 需要已授权应用的绝对 exe 路径标识')
    }
    await this.rpc(ctx, 'launch', { exePath: exe }, { appId: exe, detail: 'launch new instance' })
    // 等待新实例创建窗口（单实例应用可能复用已有窗口，轮询有上限）。
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 250))
      const wins = await this.call('getWindows', { appId: exe }).catch(() => ({ windows: [] }))
      if ((wins.windows || []).length) break
    }
    return { launched: true }
  }
  async activate(appId: string, windowId: string | undefined, ctx: CuaContext): Promise<any> {
    let wid = windowId
    if (!wid) {
      const ws = await this.getWindows(appId, ctx)
      const w = ws.find((x: any) => x.isVisible && !x.isMinimized) || ws[0]
      if (!w) throw new CuaError('WINDOW_NOT_FOUND', '该应用没有可用窗口')
      wid = String(w.windowId)
    }
    return await this.rpc(ctx, 'activate', {}, { appId, windowId: wid })
  }
  async show(appId: string, windowId: string, ctx: CuaContext): Promise<any> {
    return await this.rpc(ctx, 'show', {}, { appId, windowId })
  }

  // ---------------- observation ----------------
  async getAccessibilityTree(ctx: CuaContext, appId: string, windowId: string, opts: any = {}): Promise<any> {
    const key = `${rootOf(ctx)}:${windowId}`
    // DSH semantics: a new read (and a failed read) invalidates the previous snapshot.
    this.latestSnapshot.delete(key)
    const r = await this.rpc(ctx, 'getAccessibilityTree', { maxElements: opts.maxElements, maxDepth: opts.maxDepth }, { appId, windowId })
    this.latestSnapshot.set(key, String(r.snapshotId))
    return { ...r, truncated: !!r.truncated, text: r.tree, tree: r.tree, snapshotId: r.snapshotId }
  }
  async getScreenshot(ctx: CuaContext, appId: string, windowId: string, opts: any = {}): Promise<any> {
    const r = await this.rpc(ctx, 'getScreenshot', { maxEdge: opts.maxEdge || 2048, maxBytes: opts.maxBytes || 2 * 1024 * 1024 }, { appId, windowId, timeoutMs: 60_000 })
    const key = `${rootOf(ctx)}:${windowId}`
    const width = Number(r.width), height = Number(r.height)
    this.lastShot.set(key, { width, height, sourceWidth: Number(r.sourceWidth) || width, sourceHeight: Number(r.sourceHeight) || height })
    return { mime: r.mime || 'image/png', data: r.data, width: Number(r.width), height: Number(r.height), __cuaImage: true }
  }
  private snapshotKey(ctx: CuaContext, windowId: string): string { return `${rootOf(ctx)}:${windowId}` }
  private checkSnapshot(ctx: CuaContext, windowId: string, snapshotId?: string): void {
    const latest = this.latestSnapshot.get(this.snapshotKey(ctx, windowId))
    if (!snapshotId || !latest || latest !== snapshotId) throw new CuaError('STALE_SNAPSHOT', '可访问性快照已失效：请先重新调用 win.getAccessibilityTree()')
  }

  // ---------------- actions ----------------
  async invoke(ctx: CuaContext, appId: string, windowId: string, snapshotId: string, elementId: string): Promise<any> {
    this.checkSnapshot(ctx, windowId, snapshotId)
    return await this.rpc(ctx, 'invoke', { snapshotId, elementId }, { appId, windowId, detail: `element ${elementId}` })
  }
  async setValue(ctx: CuaContext, appId: string, windowId: string, snapshotId: string, elementId: string, value: string): Promise<any> {
    this.checkSnapshot(ctx, windowId, snapshotId)
    return await this.rpc(ctx, 'setValue', { snapshotId, elementId, value: String(value) }, { appId, windowId, detail: `set value on ${elementId}` })
  }
  private pointFor(ctx: CuaContext, windowId: string, target: any, opts: any): { x: number; y: number } {
    if (!Array.isArray(target) || target.length < 2) throw new CuaError('INVALID_ARGUMENT', '坐标需要 [x, y]')
    let x = Number(target[0]), y = Number(target[1])
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new CuaError('INVALID_ARGUMENT', '坐标必须是数字')
    if (x < 0 || y < 0) throw new CuaError('INVALID_ARGUMENT', '坐标不能为负')
    const shot = this.lastShot.get(this.snapshotKey(ctx, windowId))
    if (opts?.normalized === true) {
      if (!shot) throw new CuaError('SCREENSHOT_REQUIRED', 'normalized 坐标需要先对当前窗口截图')
      if (x > 999 || y > 999) throw new CuaError('INVALID_ARGUMENT', 'normalized 坐标范围是 0..999 的整数')
      x = Math.round(x / 999 * shot.sourceWidth); y = Math.round(y / 999 * shot.sourceHeight)
    } else if (shot && shot.sourceWidth > 0 && shot.sourceHeight > 0) {
      // 模型给的是它看到的最新截图像素；截图为了限制体积/边长可能被缩小，投递前映射回窗口原始像素。
      x = Math.round(x * shot.sourceWidth / shot.width)
      y = Math.round(y * shot.sourceHeight / shot.height)
    }
    return { x: Math.round(x), y: Math.round(y) }
  }
  private async mouse(ctx: CuaContext, method: string, appId: string, windowId: string, target: any, opts: any = {}): Promise<any> {
    const p = this.pointFor(ctx, windowId, target, opts)
    if (opts?.useSystemInput === true) {
      const fg = await this.call('getRect', { windowId }).then((r) => ({ width: r.width, height: r.height })).catch(() => null)
      if (fg && (p.x > fg.width || p.y > fg.height)) throw new CuaError('INVALID_ARGUMENT', '坐标超出窗口尺寸')
    }
    const payload: any = { ...p, button: opts?.button || 'left', clickCount: opts?.clickCount || opts?.count || 1, holdMs: opts?.holdMs || 0, useSystemInput: opts?.useSystemInput === true }
    if (opts?.modifiers) payload.modifiers = opts.modifiers
    return await this.rpc(ctx, method, payload, { appId, windowId, detail: `${payload.button} @ ${p.x},${p.y}` })
  }
  async click(ctx: CuaContext, appId: string, windowId: string, targetOrElement: any, opts: any = {}): Promise<any> {
    if (Array.isArray(targetOrElement)) return await this.mouse(ctx, 'click', appId, windowId, targetOrElement, opts)
    const snap = String(opts?.snapshotId || '')
    this.checkSnapshot(ctx, windowId, snap)
    const payload: any = { snapshotId: snap, elementId: String(targetOrElement), button: opts?.button || 'left', useSystemInput: opts?.useSystemInput === true }
    return await this.rpc(ctx, 'clickElement', payload, { appId, windowId, detail: `element ${String(targetOrElement)}` })
  }
  async drag(ctx: CuaContext, appId: string, windowId: string, from: any, to: any, opts: any = {}): Promise<any> {
    const a = this.pointFor(ctx, windowId, from, opts), b = this.pointFor(ctx, windowId, to, opts)
    return await this.rpc(ctx, 'drag', { fromX: a.x, fromY: a.y, toX: b.x, toY: b.y, button: opts?.button || 'left', useSystemInput: opts?.useSystemInput === true }, { appId, windowId, detail: `${a.x},${a.y} → ${b.x},${b.y}` })
  }
  async scroll(ctx: CuaContext, appId: string, windowId: string, opts: any = {}): Promise<any> {
    const target = Array.isArray(opts?.at) ? opts.at : [opts?.x ?? 0, opts?.y ?? 0]
    const p = this.pointFor(ctx, windowId, target, opts)
    // Windows 的滚轮没有可靠的窗口消息通道（对齐 DSH）：一律走系统指针，因此需要系统键鼠开关和前台窗口。
    return await this.rpc(ctx, 'scroll', { x: p.x, y: p.y, deltaLinesY: Number(opts?.deltaLinesY) || 0, deltaLinesX: Number(opts?.deltaLinesX) || 0, useSystemInput: true }, { appId, windowId, detail: `${opts?.deltaLinesY || 0} lines` })
  }
  async pressKey(ctx: CuaContext, appId: string, windowId: string, key: string, modifiers: string[] = [], opts: any = {}): Promise<any> {
    const mods = Array.isArray(modifiers) ? modifiers.map(String) : []
    return await this.rpc(ctx, 'pressKey', { key: String(key || ''), modifiers: mods, useSystemInput: opts?.useSystemInput === true }, { appId, windowId, detail: `${mods.join('+')}+${key}` })
  }
  async typeText(ctx: CuaContext, appId: string, windowId: string, text: string, opts: any = {}): Promise<any> {
    // DSH on Windows: typeText/paste always use system keyboard input. Window messages are
    // not reliable for rich editors (Word receives WM_CHAR at the frame but inserts nothing),
    // so silently "dispatching" would be a false success. Linux is forced in rpc() below.
    const system = process.platform === 'win32' ? true : opts?.useSystemInput === true
    return await this.rpc(ctx, 'typeText', { text: String(text ?? ''), useSystemInput: system }, { appId, windowId, detail: `"${oneLine(text, 80)}"` })
  }
  async mouseMove(ctx: CuaContext, appId: string, windowId: string, target: any, opts: any = {}): Promise<any> {
    if (opts?.moveBy === true) return await this.rpc(ctx, 'mouseMove', { x: Number(target?.[0]) || 0, y: Number(target?.[1]) || 0, moveBy: true, useSystemInput: opts?.useSystemInput === true }, { appId, windowId })
    const p = this.pointFor(ctx, windowId, target, opts)
    return await this.rpc(ctx, 'mouseMove', { x: p.x, y: p.y, useSystemInput: opts?.useSystemInput === true }, { appId, windowId })
  }

  // ---------------- UI management ----------------
  getState(rootId: string): any {
    this.loadStore()
    this.loadAuditTail()
    rootId = String(rootId || '')
    const grants: any[] = []
    const seen = new Set<string>()
    for (const [appId, rec] of Object.entries(this.store.session[rootId] || {})) {
      seen.add(appId)
      grants.push({ appId, appName: this.appNames.get(appId) || rec.appName || path.basename(appId), decision: rec.decision, scope: 'session', at: rec.at })
    }
    for (const [appId, rec] of Object.entries(this.store.always)) {
      if (seen.has(appId)) continue
      grants.push({ appId, appName: this.appNames.get(appId) || rec.appName || path.basename(appId), decision: rec.decision, scope: 'always', at: rec.at })
    }
    const recent = this.recent.slice().reverse().slice(0, 60)
    const cutoff = Date.now() - 60_000
    const active = new Map<string, any>()
    for (const r of recent) if (r.appId && r.at >= cutoff) active.set(r.appId, { appId: r.appId, appName: r.appName || path.basename(r.appId), lastAt: r.at, running: !this.paused.has(rootId) })
    let capabilities: any = null, error = ''
    if (this.isAvailable()) {
      capabilities = process.platform === 'linux'
        ? {
            platform: 'linux', methods: METHODS, keyboard: ['system'], systemInput: true,
            appAccessibility: true, windowInput: false,
            sessionType: String(process.env.XDG_SESSION_TYPE || (process.env.WAYLAND_DISPLAY ? 'wayland' : 'x11')).toLowerCase(),
            accessibilityHint: 'AT-SPI2 需要 python3-gi 与 gir1.2-atspi-2.0；缺失时仍可截图与坐标操作',
          }
        : { platform: 'windows', methods: METHODS, keyboard: ['window', 'system'], systemInput: true, appAccessibility: false }
    } else {
      error = process.platform === 'win32'
        ? '电脑操作 Helper 未找到（resources/native/cua-win-x64.exe）'
        : process.platform === 'linux'
          ? '电脑操作 Linux Helper 未找到：需要 python3 与 resources/native/cua-linux-helper.py'
          : '当前平台暂不支持电脑操作（仅 Windows / Linux 桌面版）'
    }
    return {
      available: this.isAvailable(), rootId, capabilities, error,
      paused: this.paused.has(rootId), systemInputAllowed: this.store.systemInputAllowed,
      systemInputApproved: this.store.systemInputAllowed && this.systemInputDecisions.get(rootId) === 'allow',
      grants, activeApps: Array.from(active.values()), recent,
    }
  }
  revokeApp(rootId: string, appId: string): any {
    this.loadStore(); const r = String(rootId || ''), a = this.canonicalAppId(String(appId || ''))
    if (this.store.session[r]) delete this.store.session[r][a]
    delete this.store.always[a]
    this.saveStore(); this.changed(r); return this.getState(r)
  }
  setSystemInputAllowed(allowed: boolean): any {
    this.loadStore(); this.store.systemInputAllowed = allowed === true; this.saveStore(); this.changed(); return { systemInputAllowed: this.store.systemInputAllowed }
  }
  setPaused(rootId: string, paused: boolean): void {
    const r = String(rootId || ''); if (paused) this.paused.add(r); else this.paused.delete(r); this.changed(r)
  }
  reset(rootId: string): void {
    const r = String(rootId || '')
    for (const key of Array.from(this.latestSnapshot.keys())) if (key.startsWith(r + ':')) this.latestSnapshot.delete(key)
    for (const key of Array.from(this.lastShot.keys())) if (key.startsWith(r + ':')) this.lastShot.delete(key)
    this.stopHelper(); this.changed(r)
  }
}

export const cuaService = new CuaService()
