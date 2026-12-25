/**
 * cua-runtime.ts — 模型-facing Computer Use API + 受限程序运行时
 *
 * 程序只拿到 cua / inspect / console；没有 require/process/Electron/tools。
 * 每次 cua_run_code 都是新的作用域；应用/窗口对象可在一个程序内多处复用。
 */

import ts from 'typescript'
import vm from 'node:vm'
import type { ToolExecutionContext, ToolResult, ToolImage } from '@/types/tool'
import { cuaService, type CuaContext } from './cua-service'

export const CUA_TOOL_DESCRIPTION =
  '操作本机桌面应用（Windows；Linux X11/XWayland，Wayland 原生窗口受限）：在受限 TypeScript 程序中通过 cua 对象选择已授权应用、读取窗口 UI 无障碍树/截图，并执行点击、输入、滚动等操作。先用 cua.listApps()/findApps() 找到应用，再用 await cua.getApp(id或exe路径) 获取应用（首次会请求用户授权）；getWindows() 后按 title/className 选择稳定主窗口，不要假设 windows[0] 是主窗口或盲用 isOwned=true 的临时弹窗。优先用 getAccessibilityTree()+invoke(elementId) 的默认动作（不抢焦点），遵守树中 [invoke]/[setValue] 能力标记；dispatched:true 只表示已投递，必须重新截图/读树验证实际效果。Windows 的 typeText/paste 与所有平台的 scroll 一律走系统输入；首次系统键鼠请求会在对话中弹出会话级授权（右侧「允许键鼠请求」默认开启，但不会静默授予），用户同意后主进程会自动激活目标窗口并执行该次请求，后续仍建议先 win.activate() 确认前台；Word 等富编辑器会忽略后台 PostMessage，坐标点击/按键/拖动无效时改用 win.activate()+useSystemInput:true。每个 cua_run_code 是独立作用域：application/window ID 可在后续调用重新 getApp/getWindow 使用（动作时仍验证存活与归属），但元素 ID 必须在本程序内重新 getAccessibilityTree，不要把上一个程序的 elementId 当持久句柄。用 inspect(...) 输出文本/截图，未 inspect 的中间值不会进入上下文。子代理不能申请新应用授权。'

export const CUA_API_REFERENCE = [
  'AI-KM Computer Use API（Windows / Linux 桌面版，全部方法异步）',
  '',
  'cua.listApps() -> [{id,name,exePath,isRunning,windowCount}]   // 当前可见应用',
  'cua.findApps(query, {maxAppMatches?}) -> {apps}',
  'await cua.getApp(selector) -> app   // selector=应用 id/exe路径/名称；首次 requestQuestions 应用授权',
  'await app.getWindows() -> Window[]   // 每个窗口对象带 windowId,title,className,pid,bounds,x,y,width,height,isVisible,isMinimized,isOwned；主窗口优先',
  'await app.launch() / await app.activate(windowId?)   // launch 请求新实例，单实例应用可能复用已有窗口',
  'const win = app.getWindow(windowId)   // windowId 可来自本程序或之前 cua_run_code 的 getWindows；动作时验证存活/归属',
  'await win.show() / await win.activate()',
  '',
  'const tree = await win.getAccessibilityTree({maxElements?,maxDepth?})',
  '  // tree.text 每行有 [e1] elementId、value、开关状态及 [invoke]/[setValue]/[toggle]/[select]/[expand] 可用能力标记',
  'await win.invoke(elementId)       // -> {dispatched:boolean}; 无默认动作返回 dispatched:false（不是异常），可用 action/reason/message 判断',
  'await win.setValue(elementId, text)   // -> {dispatched:boolean}; 控件不支持写值/只读时 dispatched:false，不要盲目重试',
  'await win.click(elementId | [x,y], {button?,clickCount?,holdMs?,modifiers?,normalized?,useSystemInput?})',
  'await win.drag([x1,y1], [x2,y2], {button?,normalized?,useSystemInput?})',
  'await win.scroll({at?:[x,y],deltaLinesY?,deltaLinesX?,normalized?})   // 固定走系统指针：首次请求需会话级键鼠授权，目标须在前台',
  'await win.pressKey("Enter", ["ctrl","shift"]?, {useSystemInput?})',
  'await win.typeText("...") / await win.paste("...")   // Windows/Linux 均强制系统键盘：需开关、前台和焦点；paste 目前是 typeText 的别名',
  'await win.mouseMove([x,y] | {moveBy:true}, {useSystemInput?})',
  'const shot = await win.getScreenshot({maxEdge?,maxBytes?})',
  '  // inspect(shot) 返回图片给模型；也可读 shot.width/shot.height 配 normalized 坐标',
  '',
  '规则：',
  '1. 每次 cua_run_code 都是新作用域：窗口 ID 可跨调用复用，但元素 ID 只属于本程序最近一次 getAccessibilityTree 生成的 snapshotId，不要跨调用复用 e7/e28。快照会保持到下一次 getAccessibilityTree（新读取或失败读取会替换/作废它），但动作后 UI 可能已变化，应主动重新读取验证。invoke/setValue 返回 dispatched:false 时元素没有适用动作，先 inspect(result) 再改用截图坐标/键盘，不要原样重试。',
  '2. 坐标相对明确窗口的截图（原始像素）；{normalized:true} 时为 0..999 整数，需要先 getScreenshot。窗口移动/缩放用新截图。',
  '3. 系统输入与前后台：Windows 的 typeText/paste 与所有平台的 scroll 固定走系统键鼠；Windows 的 click/drag/pressKey/mouseMove 默认是后台 PostMessage（可能被 Word/UWP/WPF 等忽略），useSystemInput:true 才是真实前台键鼠。Linux 的坐标 click/drag/scroll、pressKey、typeText、mouseMove 一律走 XTest；Linux 的 win.click(elementId)、invoke、setValue 走 AT-SPI，不需要系统键鼠。首次真实键鼠请求会弹出会话级授权；用户同意后主进程会自动激活该窗口并执行当次调用（DSH 语义），授权仅当前会话有效，拒绝后本会话不要再请求；子代理与无人值守不可请求。右侧「允许键鼠请求」关闭时模型不能请求真实键鼠。后续调用仍建议显式 win.activate()；未在前台时返回 TARGET_NOT_FOREGROUND/foregroundChanged:false，不要继续盲试。',
  '4. app 授权按根会话/始终允许保存；同一根树的子代继承；子代理不能发起新的应用授权。拒绝/撤销后所有操作返回 APP_ACCESS_DENIED。',
  '5. 只用 inspect(...) 输出你需要的截图或值；不要把大段截图 base64 直接 JSON.stringify。',
  '6. 错误码：APP_ACCESS_DENIED / APP_APPROVAL_UNAVAILABLE / STALE_SNAPSHOT / WINDOW_NOT_FOUND / WINDOW_CHANGED / WINDOW_MINIMIZED / TARGET_NOT_FOREGROUND / SYSTEM_INPUT_DISABLED / SYSTEM_INPUT_UNAVAILABLE / SYSTEM_INPUT_PENDING / SYSTEM_INPUT_DENIED / SYSTEM_INPUT_APPROVAL_UNAVAILABLE / SYSTEM_INPUT_APPROVAL_CANCELLED / SYSTEM_INPUT_APPROVED / CUA_PAUSED / NATIVE_TIMEOUT / CUA_UNAVAILABLE。',
  '7. 限制：listApps/findApps 只列运行中的可见应用；Windows 后台窗口定向点击/按键/鼠标对部分框架（Word/Office、WinForms/WPF/WinUI/UWP）可能无效，返回 dispatched:true 只代表消息已投递、不代表文字已输入或按钮已生效，必须截图/读树确认；无效时请求会话级系统键鼠授权，在授权后使用 useSystemInput:true 坐标操作与 typeText。暂无按住/释放等低层接口。Linux 需要 DISPLAY（X11 会话或 Wayland 下的 XWayland），原生 Wayland 窗口无法按窗口枚举/控制；AT-SPI 需 python3-gi 与 gir1.2-atspi-2.0（缺失时截图与坐标输入仍可用）；非 ASCII 的 typeText 需要 xdotool（X11/XWayland）或 wtype（Wayland）。',
  '8. 选窗口与 Word：用 title/className 找主窗口（例如 Word 的 "文档1 - Word" / OpusApp），避免空标题的 Net UI Tool Window、菜单、工具提示等 isOwned 临时窗口；它们可能被一次 Escape 关闭，不要在已关闭的 windowId 上继续操作。invoke 只适用于有 [invoke]（或 Toggle/Select/Expand）的元素；setValue 只适用于有 [setValue] 的控件；Word 文档正文通常两者都不支持。编辑 Word 的可靠流程：重新读树/截图 → win.activate() 并确认 foregroundChanged/前台 → 用可见页面中心的截图坐标 win.click([x,y], {useSystemInput:true})（首次会请求会话授权，同意后自动激活并点击）→ win.typeText("...") → 截图确认；不要点 [offscreen] 的 Edit/页面元素，它们没有可点击边界。',
].join('\n')

function toCuaContext(ctx: ToolExecutionContext): CuaContext {
  const c: any = ctx
  return {
    agentId: c.agentId || c.sessionId,
    sessionId: c.sessionId,
    rootId: String(c.subagentRootId || c.agentId || c.sessionId || 'root'),
    depth: Number(c.swarmDepth) || 0,
    approvalPolicy: c.approvalPolicy === 'never' ? 'never' : 'ask',
    unattended: c.unattended === true,
  }
}

interface CuaRunState { cancelled: boolean; reason?: string }
function assertCuaActive(state: CuaRunState): void {
  if (!state.cancelled) return
  const err: any = new Error(state.reason || '电脑操作程序已取消')
  err.code = 'CUA_CANCELLED'
  throw err
}

class CuaWindow {
  snapshotId = ''
  // JavaScript private fields (not TS `private`, which still leaks through console.log / JSON.stringify).
  #svc: typeof cuaService
  #ctx: CuaContext
  constructor(svc: typeof cuaService, ctx: CuaContext, readonly appId: string, readonly windowId: string, readonly info: any) { this.#svc = svc; this.#ctx = ctx }
  private get c() { return this.#ctx }
  // DSH exposes plain window records; keep those public fields directly on the object too
  // so `windows[0].title` works without serializing private runtime state.
  get title() { return String(this.info?.title || '') }
  get className() { return String(this.info?.className || '') }
  get pid() { return Number(this.info?.pid) || 0 }
  get bounds() { return { x: Number(this.info?.x) || 0, y: Number(this.info?.y) || 0, width: Number(this.info?.width) || 0, height: Number(this.info?.height) || 0 } }
  get x() { return this.bounds.x }
  get y() { return this.bounds.y }
  get width() { return this.bounds.width }
  get height() { return this.bounds.height }
  get isVisible() { return this.info?.isVisible !== false }
  get isMinimized() { return this.info?.isMinimized === true }
  get isOwned() { return this.info?.isOwned === true }
  get isOnScreen() { return this.isVisible && !this.isMinimized }
  toJSON() { return { ...(this.info || {}), bounds: this.bounds, isOnScreen: this.isOnScreen } }
  async getAccessibilityTree(opts: any = {}) {
    const r = await this.#svc.getAccessibilityTree(this.c, this.appId, this.windowId, opts || {})
    this.snapshotId = String(r.snapshotId || '')
    return r
  }
  async getScreenshot(opts: any = {}) { return await this.#svc.getScreenshot(this.c, this.appId, this.windowId, opts || {}) }
  /** Compatibility aliases for common model typos; canonical names are getScreenshot/typeText. */
  async screenshot(opts: any = {}) { return await this.getScreenshot(opts || {}) }
  async invoke(elementId: string) { return await this.#svc.invoke(this.c, this.appId, this.windowId, this.snapshotId, String(elementId)) }
  async setValue(elementId: string, value: string) { return await this.#svc.setValue(this.c, this.appId, this.windowId, this.snapshotId, String(elementId), String(value)) }
  async click(target: any, opts: any = {}, maybeOpts: any = {}) {
    if (typeof target === 'number' && typeof opts === 'number') { target = [target, opts]; opts = maybeOpts || {} }
    return await this.#svc.click(this.c, this.appId, this.windowId, target, { ...(opts || {}), snapshotId: this.snapshotId })
  }
  async drag(from: any, to: any, opts: any = {}) { return await this.#svc.drag(this.c, this.appId, this.windowId, from, to, opts || {}) }
  async scroll(opts: any = {}) { return await this.#svc.scroll(this.c, this.appId, this.windowId, opts || {}) }
  async pressKey(key: string, modifiers: any = [], opts: any = {}) {
    const modNames = new Set(['ctrl', 'control', 'alt', 'shift', 'win', 'super'])
    let keyName = String(key || '').trim()
    let mods: string[] = Array.isArray(modifiers) ? modifiers.map(String) : []
    if (typeof modifiers === 'string' && modifiers.trim()) {
      // Common model mistake: pressKey("ctrl", "a") instead of pressKey("a", ["ctrl"]).
      if (modNames.has(keyName.toLowerCase()) && modifiers.trim().length === 1) { mods = [keyName]; keyName = modifiers.trim() }
      else mods = [modifiers]
    }
    if (keyName.includes('+')) {
      const parts = keyName.split('+').map((s) => s.trim()).filter(Boolean)
      if (parts.length > 1) { keyName = parts.pop() || keyName; mods = mods.concat(parts) }
    } else if (/\s/.test(keyName)) {
      const parts = keyName.split(/\s+/).filter(Boolean)
      if (parts.length > 1) { keyName = parts.pop() || keyName; mods = mods.concat(parts) }
    }
    return await this.#svc.pressKey(this.c, this.appId, this.windowId, keyName, mods, opts || {})
  }
  async typeText(text: string, opts: any = {}) { return await this.#svc.typeText(this.c, this.appId, this.windowId, text, opts || {}) }
  async type(text: string, opts: any = {}) { return await this.typeText(text, opts || {}) }
  async paste(text: string, opts: any = {}) { return await this.#svc.typeText(this.c, this.appId, this.windowId, text, opts || {}) }
  async mouseMove(target: any, opts: any = {}, maybeOpts: any = {}) {
    if (typeof target === 'number' && typeof opts === 'number') { target = [target, opts]; opts = maybeOpts || {} }
    if (!Array.isArray(target) && target && typeof target === 'object') return await this.#svc.mouseMove(this.c, this.appId, this.windowId, [target.x, target.y], { ...target, ...opts })
    return await this.#svc.mouseMove(this.c, this.appId, this.windowId, target, opts || {})
  }
  async show() { return await this.#svc.show(this.appId, this.windowId, this.c) }
  async activate() { return await this.#svc.activate(this.appId, this.windowId, this.c) }
}

class CuaApp {
  readonly id: string
  readonly name: string
  #wins: CuaWindow[] = []
  #svc: typeof cuaService
  #ctx: CuaContext
  #app: any
  constructor(svc: typeof cuaService, ctx: CuaContext, app: any) { this.#svc = svc; this.#ctx = ctx; this.#app = app; this.id = String(app.id); this.name = String(app.name || app.id) }
  get exePath() { return String(this.#app?.exePath || '') }
  get isRunning() { return this.#app?.isRunning === true }
  get windowCount() { return Number(this.#app?.windowCount) || 0 }
  toJSON() { return { id: this.id, name: this.name, exePath: this.exePath, isRunning: this.isRunning, windowCount: this.windowCount } }
  async getWindows() {
    const rows = await this.#svc.getWindows(this.id, this.#ctx)
    this.#wins = rows.map((r: any) => new CuaWindow(this.#svc, this.#ctx, this.id, String(r.windowId), r))
    return this.#wins
  }
  getWindow(windowId: string | number) {
    const id = String(windowId)
    let found = this.#wins.find((w) => w.windowId === id)
    if (found) return found
    // DSH keeps a provider-issued window ID usable across program calls. The native
    // helper validates liveness and app ownership on the first actual operation.
    const info = this.#svc.cachedWindowInfo(this.id, id) || { windowId: id }
    found = new CuaWindow(this.#svc, this.#ctx, this.id, id, info)
    this.#wins.push(found)
    return found
  }
  async activate(windowId?: string | number) { return await this.#svc.activate(this.id, windowId == null ? undefined : String(windowId), this.#ctx) }
  async launch() { await this.#svc.launch(this.id, this.#ctx); return this }
}

function createCuaApi(ctx: ToolExecutionContext, state: CuaRunState) {
  const c = toCuaContext(ctx)
  // 所有公开服务调用都经过取消检查；超时/用户中止后，程序中尚未发出的后续步骤会立即失败。
  // 已在执行中的单次原生调用通常在毫秒级完成，下一次调用前一定会被拦住。
  const svc: typeof cuaService = new Proxy(cuaService, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target)
      if (typeof value !== 'function') return value
      return (...args: any[]) => { assertCuaActive(state); return Reflect.apply(value, target, args) }
    },
  })
  return {
    async getCapabilities() { return await svc.capabilities() },
    async listApps() { return (await svc.listApps()).map((a: any) => ({ id: a.id, name: a.name, exePath: a.exePath, isRunning: a.isRunning, windowCount: a.windowCount })) },
    async findApps(query: string, opts: any = {}) { return { apps: await svc.findApps(String(query ?? ''), Number(opts?.maxAppMatches) || 20) } },
    async getApp(selector: string) { return new CuaApp(svc, c, await svc.getApp(String(selector ?? ''), c)) },
  }
}

function safeString(v: unknown): string {
  if (typeof v === 'string') return v
  if (v === undefined) return 'undefined'
  try {
    const seen = new WeakSet<object>()
    return JSON.stringify(v, (_k, val) => {
      if (val && typeof val === 'object') { if (seen.has(val)) return '[circular]'; seen.add(val) }
      return val
    }, 2)
  } catch { return String(v) }
}

function sanitizeResult(v: unknown): unknown {
  if (v && typeof v === 'object') {
    const o: any = v
    if (o.__cuaImage) return { image: true, mime: o.mime, width: o.width, height: o.height }
    if (Array.isArray(v)) return v.slice(0, 500).map(sanitizeResult)
    try { return JSON.parse(JSON.stringify(v, (_k, val) => (val && typeof val === 'object' && val.__cuaImage) ? { image: true, mime: val.mime, width: val.width, height: val.height } : val)) } catch { return String(v) }
  }
  return v
}

/** 执行 cua_run_code。返回 ToolResult，inspect 到的截图进入 ToolResult.images。 */
export async function cuaRunCodeHandler(input: any, execCtx: ToolExecutionContext): Promise<ToolResult> {
  const codeText = String(input?.code ?? '')
  if (!codeText.trim()) return { ok: false, error: 'code 参数必填' }
  if (!cuaService.isAvailable()) {
    try { await cuaService.capabilities() } catch (e: any) { return { ok: false, code: 'CUA_UNAVAILABLE', error: e?.message || String(e) } }
  }
  const timeoutMs = Math.min(600_000, Math.max(1_000, Number(input?.timeoutMs) || 180_000))
  const wrapped = `(async () => {\n${codeText}\n})()`
  let js = ''
  try {
    js = ts.transpileModule(wrapped, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, allowJs: true, strict: false }, fileName: 'cua-program.ts' }).outputText
  } catch (e: any) { return { ok: false, error: `程序编译失败: ${e?.message || String(e)}` } }
  const inspected: string[] = []
  const consoleLines: string[] = []
  const images: ToolImage[] = []
  const state: CuaRunState = { cancelled: false }
  const timers = new Set<any>()
  const intervals = new Set<any>()
  const timerErrors: any[] = []
  const runTimer = (fn: any, args: any[]) => {
    try {
      const r = fn(...args)
      if (r && typeof r.then === 'function') r.catch((e: any) => timerErrors.push(e))
    } catch (e) { timerErrors.push(e) }
  }
  const safeSetTimeout = (fn: any, ms?: number, ...args: any[]) => {
    const id = setTimeout(() => { timers.delete(id); runTimer(fn, args) }, ms)
    timers.add(id)
    return id
  }
  const safeClearTimeout = (id: any) => { timers.delete(id); clearTimeout(id) }
  const safeSetInterval = (fn: any, ms?: number, ...args: any[]) => {
    const id = setInterval(() => runTimer(fn, args), ms)
    intervals.add(id)
    return id
  }
  const safeClearInterval = (id: any) => { intervals.delete(id); clearInterval(id) }
  const inspect = (...values: unknown[]) => {
    for (const v of values) {
      if (v && typeof v === 'object' && (v as any).__cuaImage) {
        const img = v as any
        inspect_image(img)
        continue
      }
      inspected.push(safeString(v))
    }
  }
  const inspect_image = (img: any) => {
    const data = String(img.data || '')
    if (!data) return
    images.push({ mime: String(img.mime || 'image/png'), data, width: Number(img.width) || undefined, height: Number(img.height) || undefined })
    inspected.push(`[screenshot ${Number(img.width) || '?'}x${Number(img.height) || '?'} · image attached]`)
  }
  const capturedConsole = {
    log: (...a: unknown[]) => consoleLines.push(a.map(safeString).join(' ')),
    info: (...a: unknown[]) => consoleLines.push(a.map(safeString).join(' ')),
    warn: (...a: unknown[]) => consoleLines.push(a.map(safeString).join(' ')),
    error: (...a: unknown[]) => consoleLines.push(a.map(safeString).join(' ')),
  }
  const context: Record<string, unknown> = {
    cua: createCuaApi(execCtx, state), inspect, console: capturedConsole,
    setTimeout: safeSetTimeout, clearTimeout: safeClearTimeout, setInterval: safeSetInterval, clearInterval: safeClearInterval, Promise,
  }
  let script: vm.Script
  try { script = new vm.Script(js, { filename: 'cua-program.js' }) } catch (e: any) { return { ok: false, error: `程序解析失败: ${e?.message || String(e)}` } }
  const ctxObj = vm.createContext(context)
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    const runPromise = script.runInContext(ctxObj, { timeout: Math.max(1000, timeoutMs) }) as Promise<unknown>
    const timeoutPromise = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`cua_run_code 超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs) })
    const signal = execCtx.signal
    const abortPromise = signal ? new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error('电脑操作程序已取消'))
      if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true })
    }) : null
    const result = await Promise.race(abortPromise ? [runPromise, timeoutPromise, abortPromise] : [runPromise, timeoutPromise])
    if (timerErrors.length) throw timerErrors[0]
    const inspectedText = inspected.join('\n')
    return {
      ok: true,
      value: {
        result: sanitizeResult(result),
        logs: consoleLines.slice(-200),
        inspected: inspectedText.slice(0, 20000),
        images: images.map((i) => ({ mime: i.mime, width: i.width, height: i.height })),
        ...(images.length ? { note: 'inspected screenshots are attached as images; use them to choose next coordinates/elements' } : {}),
      },
      ...(images.length ? { images } : {}),
    }
  } catch (e: any) {
    state.cancelled = true
    state.reason = e?.message || String(e)
    return {
      ok: false,
      ...(e?.code ? { code: String(e.code) } : {}),
      error: `cua_run_code 执行失败: ${e?.message || String(e)}`,
      value: { logs: consoleLines.slice(-100), inspected: inspected.join('\n').slice(0, 20000) },
    }
  } finally {
    state.cancelled = true
    for (const id of timers) clearTimeout(id)
    for (const id of intervals) clearInterval(id)
    timers.clear(); intervals.clear()
    if (timer) clearTimeout(timer)
    if (execCtx.signal && onAbort) execCtx.signal.removeEventListener('abort', onAbort!)
  }
}

export function cuaGetApiReferenceHandler(): ToolResult {
  return { ok: true, value: { reference: CUA_API_REFERENCE } }
}

export function cuaResetHandler(_input: any, ctx: ToolExecutionContext): ToolResult {
  cuaService.reset(String((ctx as any).subagentRootId || ctx.agentId || ctx.sessionId || 'root'))
  return { ok: true, value: { reset: true, note: '电脑操作程序作用域/无障碍快照/窗口坐标已清空；应用授权保留。' } }
}
