import { app, BrowserWindow, shell, ipcMain, dialog, globalShortcut, Menu, nativeImage, screen, net, session, clipboard, webContents, type WebContents } from 'electron'
import { release, networkInterfaces } from 'node:os'
import { join, dirname, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as fs from 'fs'
import * as path from 'path'
import * as http from 'http'
import { Worker } from 'worker_threads'
import { spawn, execFile } from 'node:child_process'
import yaml from 'js-yaml'
import mammoth from "mammoth"
import { wordToMarkdown } from './office/word-to-markdown'
import { asNodeBytes, asUint8 } from './buffer-view'

// 启动期崩溃留痕（尤其 e2e/无窗口环境：Electron 退出时可能不打印任何 stderr）
try {
  const log = join(app.getPath('temp'), 'aikm-main-crash.log')
  // 追加而不是覆盖：二次启动（单实例退出）会经过这里，之前的
  // render-process-gone / OOM 现场必须保留下来，不能被启动行冲掉。
  try {
    if (fs.existsSync(log) && fs.statSync(log).size > 2 * 1024 * 1024) {
      fs.renameSync(log, `${log}.1`)
    }
  } catch { /* 轮转失败不影响启动 */ }
  fs.appendFileSync(log, `[startup ${new Date().toISOString()}] pid=${process.pid} e2e=${process.env.AIKM_BROWSER_E2E || ''}\n`)
  process.on('uncaughtException', (err: any) => {
    try { fs.appendFileSync(log, `uncaught: ${err?.stack || err}\n`) } catch { /* 忽略 */ }
  })
  process.on('unhandledRejection', (err: any) => {
    try { fs.appendFileSync(log, `rejection: ${err?.stack || err}\n`) } catch { /* 忽略 */ }
  })
} catch { /* 忽略 */ }
import xlsx from 'xlsx'
// PDF 文本提取：主进程是 Node 环境，必须用 pdfjs 的 **legacy 构建**
// （现代构建面向浏览器，在 Node 里会在导入时打印 "Warning: Please use the `legacy` build…"）
import * as PDFJS from 'pdfjs-dist/legacy/build/pdf.mjs'
import { pythonService } from './python-service'
import { trustedPythonService } from './trusted-python-service'
import { shellService } from './shell-service'
// 主进程控制台日志（默认安静；见 log.ts）：INFO 级不输出，warn/error 一行、不带堆栈噪声
import { isVerbose, logInfo, logWarn } from './log'
// 开发模式判定 / 产物路径 / preload 解析（唯一来源：打包版不会被残留的 dev 地址带偏）
import { DEV_SERVER_URL, DIST_DIR, DIST_ELECTRON_DIR, INDEX_HTML, PUBLIC_DIR, resolvePreload } from './run-mode'
// 「这份文档到底跑没跑 preload」的握手 + 自助恢复（Electron ≤42 的 DevTools/初始空文档竞态，见该文件头注释）
import { guardPreload } from './preload-guard'
// 文件树懒加载底座：单层读取 / 文件名全树搜索 / 有预算的整树快照（不依赖 electron，可独立自测）
import { FS_LIST_SKIP, boundedTreeScan, invalidateDirCache, readDirPage, searchNamesWalk } from './fs-list'
// 右侧栏「终端」标签的后端：真 PTY（node-pty，见 terminal-service.ts）
import { disposeAllTerminals, registerTerminalIpc } from './terminal-service'
import { resolvePolicy, isShellAllowed, pythonEnforcementReport, shellEnforcementReport } from './sandbox-policy'
import { credentialStore } from './credentials'
import { flowAwareExt } from './file-ext'
import { mcpService } from './mcp-service'
import { mcpExposeServer, MCP_EXPOSE_PORT } from './mcp-expose'
import { browserAgentService } from './browser-agent'
import { cuaService } from './cua-service'
import { importChromiumLogins } from './browser/chrome-import'
import {
  registerOfficeHostIpc,
  registerOfficeSchemes,
  disposeWindowViews,
  disposeAll as disposeOfficeViews,
  resolveEditorType,
  isEditorAvailable,
} from './office-host'
import { registerOfficeAiIpc } from './office-ai'
import { postgresService } from './postgres/postgres-service'
import * as aiService from './ai-service'
import { lmStudioCli } from './lmstudio-cli'
import { sessionLog } from './session-log'
import * as chatStore from './chat-store'
import { cleanupSpillDirs } from './tool-spill'
import { skillService, parseSkillMetadata } from './skill-service'
import { registerNamespacedIpc, sendToAll } from './ipc-registry'
import {
  registerCoreTools,
  setWebSearchConfig,
  getWebSearchConfig,
  runWebSearch,
  setWebFetchConfig,
  getWebFetchConfig,
  runWebFetch,
  listShellJobsForUi,
  killShellJobForUi,
  dismissShellJobForUi,
} from './tools'
import { setAgentBroadcast } from './agent-loop'
import { setKbTextReader, setKbVectorDbAdapter } from '@/shared/kbRetrieval'
import { setKbHostCredentialResolver } from '@/shared/kbAiClient'
import { isVectorStoreAvailable, kbdbPathFor, openCachedKbVectorStore } from './kb-vector-store'
// 插件宿主（P0）：插件工具必须在建窗口/建会话之前注册好，见 app.whenReady
import { initPluginHost, registerPluginIpc } from './plugin-ipc'
import { registerPluginFilesIpc } from './plugin-files'
import { registerPluginAgentIpc } from './plugin-agent'
import { pluginBrowserViewService, registerPluginBrowserViewIpc } from './plugin-browser-view'
import { registerPluginToolApproval, registerPluginToolApprovalIpc } from './plugin-tool-approval'
import { attachPluginEventForwarding, registerPluginEventsIpc } from './plugin-events'
import { pluginHost } from './plugin-host'
// 局域网访客（网页端）主机侧执行层（P3 令牌/并发 + P4 智能体桥，见该文件头注释）
import {
  acquireLanSlot,
  disposeAllLanGuestSessions,
  getLanGuestPolicy,
  handleLanAgentApi,
  lanGuestDenied,
  lanGuestInfo,
  lanGuestToken,
  lanGuestTokenRequired,
  lanUnlockPageHtml,
  setLanGuestAgents,
  setLanGuestLlm,
  setLanGuestPolicy,
  setLanMaxConcurrent,
  setLanModelSources,
  setLanPolicyRequester,
  setLanShareDir,
  setLocalGeneralAgent,
  getLanModelSources,
  probeLanModelSources,
  refreshPolicyFromRenderer,
} from './lan-guest'
import { LAN_GUEST_COOKIE } from '@/shared/lanGuest'
import { LAN_FS_PREFIX, handleLanFsRequest, lanFsCapability } from './lan-fs-api'
import { registerTtsIpc, disposeTtsService } from './tts-service'
import { registerPythonAppIpc, disposePythonApps } from './python-app-service'
import { registerCollabIpc, stopCollab } from './collab-service'
import { registerRemoteFsIpc, stopRemoteFsAll } from './remote-fs-service'
// 系统级听写：把识别文本粘贴进当前前台应用（Windows: PowerShell/SendInput；Linux: xdotool/wtype）
import {
  injectSystemText,
  systemDictationStatus,
  disposeSystemDictation,
} from './system-dictation'
// 系统级听写的置顶悬浮提示（独立、非激活、鼠标穿透的小窗口）
import {
  updateVoiceOverlay,
  disposeVoiceOverlay,
  isVoiceOverlayWindow,
} from './voice-overlay'
// 全局键盘抬起事件：Electron globalShortcut 只有 keydown，长按说话必须额外监听 keyup。
// ⚠️ uiohook-napi 是**可选的原生模块**，不能在主进程顶层 `import`：
//   1) 它在 import 阶段就会 dlopen 原生二进制；预编译产物缺失 / 架构不匹配时（例：Linux arm64
//      安装包里带的 linux-arm64 预编译其实是 x86-64），顶层 import 会让主进程在创建窗口之前
//      直接抛错退出 —— 用户看到的就是「只有进程、没有界面」；
//   2) 它只服务于「按住说话」的全局 keyup 监听，加载失败应该只禁用这个模式，而不是拖垮整个软件。
// 因此改为按需加载：第一次真正要用时再 require，失败只记一条可读日志并降级为单点快捷键。
type UiohookApi = { uIOhook: any; UiohookKey: Record<string, number> }
let uiohookApi: UiohookApi | null = null
let uiohookLoadError = ''
function loadUiohook(): UiohookApi | null {
  if (uiohookApi) return uiohookApi
  if (uiohookLoadError) return null
  try {
    const require_ = createRequire(import.meta.url)
    const mod: any = require_('uiohook-napi')
    if (!mod?.uIOhook || !mod?.UiohookKey) throw new Error('uiohook-napi 缺少 uIOhook / UiohookKey 导出')
    uiohookApi = { uIOhook: mod.uIOhook, UiohookKey: mod.UiohookKey }
    return uiohookApi
  } catch (err: any) {
    uiohookLoadError = `全局按键监听不可用（uiohook-napi 加载失败，长按说话将退回单点模式）：${err?.message || err}`
    logWarn('uiohook', uiohookLoadError)
    return null
  }
}
import { initMapTiles, registerMapTilesIpc } from './map-tiles'
import { registerFileAssocIpc, syncFileTypeIcons } from './file-assoc'
import { getGlobalZoom, setGlobalZoom, stepZoom, excludeFromAppZoom } from './window-zoom'
// 托盘（「托管区」）：关闭按钮行为（直接退出 / 折叠到托盘）+ 悬停显示后台任务数与进度
import { trayService } from './tray-service'
import { randomUUID } from 'crypto'
import { TextDecoder } from 'util'
import { createRequire } from 'node:module'

globalThis.__filename = fileURLToPath(import.meta.url)
globalThis.__dirname = dirname(__filename)

// The built directory structure
// 用类型确定的局部常量（string）替代 process.env.*（类型为 string | undefined）传给 join()
// ⚠️ 开发模式判定与产物路径统一在 run-mode.ts（打包版不会被环境变量里的 dev server 地址带偏）
const distElectron = DIST_ELECTRON_DIR
const distDir = DIST_DIR
const publicDir = PUBLIC_DIR
process.env.DIST_ELECTRON = distElectron
process.env.DIST = distDir
process.env.VITE_PUBLIC = publicDir

// V8 堆上限（可选）：默认保持 Electron 原生上限；确实要跑超大会话时，
// 用 AIKM_MAX_OLD_SPACE_MB 显式抬高（例如 8192），必须在 app ready 前设置。
const configuredHeapMb = Number(process.env.AIKM_MAX_OLD_SPACE_MB)
if (Number.isFinite(configuredHeapMb) && configuredHeapMb >= 1024) {
  const heapMb = Math.min(32768, Math.floor(configuredHeapMb))
  app.commandLine.appendSwitch('js-flags', `--max-old-space-size=${heapMb}`)
}

// Disable GPU Acceleration for Windows 7
if (release().startsWith('6.1')) app.disableHardwareAcceleration()

// Chromium 自己的控制台输出默认压到只留 FATAL：
// 驱动/合成相关的 ERROR 噪声（如 `ui\gl\direct_composition_support.cc: AMD VideoProcessorGetOutputExtension failed`）
// 对用户没有意义，却会在每次启动时刷一行；需要排查看 `AIKM_VERBOSE=1`（此时不限制 Chromium 日志级别）。
// 注意必须在 app ready 之前设置。
if (!isVerbose()) app.commandLine.appendSwitch('log-level', '3')

// 电脑操作用 UI Automation 读取 AI-KM 自身窗口时需要 Chromium 暴露完整无障碍树。
// 开启后其它应用读取本应用的 AX 树也可用；它只影响可访问性元数据，不授予任何系统输入能力。
app.commandLine.appendSwitch('force-renderer-accessibility')

// Set application name for Windows 10+ notifications
if (process.platform === 'win32') app.setAppUserModelId(app.getName())

// ==================== 开发版与打包版并存 ====================
// Electron 的单实例锁是基于 userData 路径生成的（%APPDATA%/<app 名>）。
// 开发版使用独立的 userData 目录（<app 名>-dev），这样「npm run dev」
// 启动的实例与打包安装的实例可以同时运行，且各自的设置、缓存、
// 窗口状态（window-bounds.json）互不干扰。
const IS_DEV = !!DEV_SERVER_URL
if (IS_DEV) {
  app.setPath('userData', path.join(app.getPath('appData'), `${app.getName()}-dev`))
}
// 真实 Electron e2e：独立临时 userData，避免与正在运行的开发/正式实例抢单实例锁与配置
if (process.env.AIKM_BROWSER_E2E === '1') {
  app.setPath('userData', path.join(app.getPath('temp'), `aikm-browser-e2e-${process.pid}`))
}

// Linux Wayland：Electron 的 globalShortcut 默认拿不到全局热键，需要走 XDG portal。
// 不开这个开关时，系统级听写在 Wayland 上会表现为「按快捷键没反应」。
if (process.platform === 'linux' && String(process.env.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland') {
  app.commandLine.appendSwitch('enable-features', 'GlobalShortcutsPortal')
}

if (process.env.AIKM_BROWSER_E2E !== '1' && !app.requestSingleInstanceLock()) {
  app.quit()
  process.exit(0)
}

const boundsFilePath = path.join(app.getPath('userData'), 'window-bounds.json');

let win: BrowserWindow | null = null
// preload 产物路径按实际存在的选，并在缺失时大声报错（否则渲染层会静默变成「网页模式」）。
// 每次创建窗口时现算：dev 期间产物可能正在被重写，不要在模块加载时把结果固化。
const url: string = DEV_SERVER_URL
const indexHtml = INDEX_HTML

// ==================== 启动参数解析 ====================
// 支持 --browser[=<url>] 或 --browser <url>：直接启动「浏览器 Agent」窗口（不进入软件本体）。
// 例： AI-KM.exe --browser                 → 打开浏览器 Agent 窗口（空白新标签）
//      AI-KM.exe --browser=https://x.com   → 打开浏览器并进入该网址
//      AI-KM.exe --browser https://x.com   → 同上
const LAUNCH_ARG: { browser: boolean; url: string } = (() => {
  const argv = process.argv || []
  const idx = argv.findIndex(a => a === '--browser' || a.startsWith('--browser='))
  if (idx < 0) return { browser: false, url: '' }
  let browserUrl = ''
  const inline = argv[idx].match(/^--browser=(.*)$/)
  if (inline?.[1]) browserUrl = inline[1]
  else {
    const next = argv[idx + 1]
    if (next && /^https?:\/\//i.test(next)) browserUrl = next
  }
  return { browser: true, url: browserUrl }
})()

// ==================== 文件类型关联（双击文件 / 系统「打开方式」） ====================
// 系统把待打开的文件经由命令行参数交给主进程（Windows/Linux），macOS 走 open-file 事件。
// 例：AI-KM.exe "D:\docs\笔记.md"（打包版）；开发版用 --open-file=<路径> 显式指定。

/** 交给系统默认应用打开的类型（压缩包 / 可执行 / 镜像等本软件不适合预览的文件） */
const SYSTEM_OPEN_EXTS = [
  '.exe', '.msi', '.dll', '.apk', '.dmg', '.deb', '.rpm', '.iso', '.appimage', '.run', '.bin', '.flatpak', '.snap',
  '.zip', '.rar', '.7z', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.zst',
]

/** 单次最多打开的文件数（多选一批打开时，避免瞬间创建过多窗口） */
const MAX_OPEN_FILES = 10

/** 是否为磁盘上真实存在的文件（用于排除开关参数 / 目录 / 不存在的路径） */
function isRealFile(p: string): boolean {
  try { return fs.statSync(p).isFile() } catch { return false }
}

/**
 * 从命令行参数中解析「待打开文件」：
 *  - 打包版：文件关联/双击打开会把裸路径作为参数传入（AI-KM.exe "a\b.md"）
 *  - 开发版（npm run dev）的 argv 会带项目目录等，故只认显式 --open-file=<路径>，避免误开
 *  - 跳过 argv[0]（可执行文件路径 / dev 下的 '.'）与所有 - 开头的开关（如 --browser）
 */
function parseOpenFileArgs(argv: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--open-file') {
      const next = argv[i + 1]
      if (next && isRealFile(next)) out.push(path.resolve(next))
      i++
    } else if (a.startsWith('--open-file=')) {
      const v = a.slice('--open-file='.length)
      if (v && isRealFile(v)) out.push(path.resolve(v))
    }
  }
  if (app.isPackaged) {
    for (const a of argv.slice(1)) {
      if (!a || a.startsWith('-')) continue
      if (isRealFile(a)) out.push(path.resolve(a))
    }
  }
  return Array.from(new Set(out))
}

// 启动参数携带的待打开文件（应用 ready 后再打开窗口）
const PENDING_FILE_OPENS: string[] = parseOpenFileArgs(process.argv)

/**
 * 统一处理窗口内的 http(s) 外链：交给系统默认浏览器打开，而不是新开一个 Electron 窗口。
 * 不注册这套处理的窗口里点 <a target="_blank"> 会由 Electron 默认行为开一个无边框子窗口
 * （没有地址栏 / 返回键，用户会误以为「点了没反应」）。
 *  - 新建窗口（target="_blank" / window.open）：一律拒绝，改为 openExternal
 *  - 页面内跳转（will-navigate）：http(s) 拦截并交给默认浏览器，其余 scheme（file:// 等）放行
 */
function attachExternalLinkHandling(target: BrowserWindow): void {
  const openExternally = (rawUrl: string): boolean => {
    if (!/^https?:\/\//i.test(rawUrl)) return false
    shell.openExternal(rawUrl)
    return true
  }
  target.webContents.setWindowOpenHandler(({ url }) => {
    openExternally(url)
    return { action: 'deny' }
  })
  target.webContents.on('will-navigate', (event, url) => {
    if (openExternally(url)) event.preventDefault()
  })
}

// ==================== 崩溃 / 无响应诊断 ====================
// 背景：大工作区曾出现「闪退」，但应用没有任何一处监听渲染进程退出，
// 用户只能看到窗口消失，事后也无从定位。这里统一留痕：
//  - render-process-gone：渲染进程崩溃（最常见是内存不足 OOM）→ 写日志 + 询问是否重载；
//  - unresponsive：主线程卡住（长时间扫描/死循环）→ 写日志；
//  - child-process-gone：GPU/工具进程异常 → 写日志。
// 日志落在系统临时目录的 aikm-main-crash.log（与启动期异常同一份），便于用户回传。
function appendCrashLog(line: string): void {
  try {
    fs.appendFileSync(join(app.getPath('temp'), 'aikm-main-crash.log'), `[${new Date().toISOString()}] ${line}\n`)
  } catch { /* 忽略 */ }
}

let crashDialogOpen = false
let lastRendererTelemetry: any = null
ipcMain.on('app:renderer-telemetry', (_event, payload) => {
  if (payload && typeof payload === 'object') lastRendererTelemetry = payload
})

app.on('render-process-gone', (_event, webContents, details) => {
  const reason = String(details?.reason || 'unknown')
  appendCrashLog(`render-process-gone reason=${reason} exitCode=${details?.exitCode}`)
  // 下次再遇到 OOM 时至少能知道是哪个页面 / 哪个 URL，而不是只有一行 reason。
  try {
    appendCrashLog(`renderer url=${webContents.getURL() || ''} title=${webContents.getTitle() || ''}`)
    if (lastRendererTelemetry) appendCrashLog(`renderer telemetry=${JSON.stringify(lastRendererTelemetry)}`)
    const memoryInfo = (webContents as any).getProcessMemoryInfo?.()
    if (memoryInfo?.then) {
      void memoryInfo.then((info) => {
        appendCrashLog(`renderer memory=${JSON.stringify(info)}`)
      }).catch(() => { /* 进程已退出 */ })
    }
    try {
      const metrics = app.getAppMetrics().map((m) => ({
        pid: m.pid,
        type: m.type,
        memoryKB: m.memory?.workingSetSize || 0,
      }))
      appendCrashLog(`app metrics=${JSON.stringify(metrics)}`)
    } catch { /* 忽略 */ }
  } catch { /* 忽略 */ }
  if (reason === 'clean-exit') return
  if (crashDialogOpen) return
  const target = BrowserWindow.fromWebContents(webContents)
  // 文件独立窗口（FileWindow）崩了不打扰用户：只留痕，下次打开会重建
  if (!target || target === win) {
    crashDialogOpen = true
    const opts: Electron.MessageBoxOptions = {
      type: 'error',
      title: '界面进程内存耗尽',
      message: '界面进程因内存不足退出（OOM）。这不一定是目录过大，也可能是某个页面/插件的一次性大对象。',
      detail: `原因：${reason}\n页面：${webContents.getTitle() || ''}\n日志：${join(app.getPath('temp'), 'aikm-main-crash.log')}`,
      buttons: ['重新加载', '忽略'],
      defaultId: 0,
      cancelId: 1,
    }
    const asked = target ? dialog.showMessageBox(target, opts) : dialog.showMessageBox(opts)
    void asked.then((r) => {
      crashDialogOpen = false
      if (r.response === 0) {
        try { target?.reload() } catch { /* 窗口已销毁 */ }
      }
    }).catch(() => { crashDialogOpen = false })
  }
})

app.on('child-process-gone', (_event, details) => {
  appendCrashLog(`child-process-gone type=${details?.type} reason=${details?.reason} exitCode=${details?.exitCode}`)
})

// ==================== 窗口创建 ====================

async function createWindow() {
  win = new BrowserWindow({
    title: 'AI-KM',
    width: 900,
    height: 600,
    minWidth: 350,
    minHeight: 300,
    icon: join(publicDir, 'favicon.ico'),
    // 消除闪白：初始不显示，首帧渲染完成（ready-to-show）后再显示；后备背景用当前主题色
    show: false,
    backgroundColor: themeBackgroundColor,
    // 去掉系统标题栏：titleBarStyle 仅 macOS 生效，Linux 上必须用 frame:false 才能真正无边框。
    // 渲染层通过 -webkit-app-region: drag 的顶栏（panel-header）实现窗口拖动。
    ...(process.platform === 'linux' ? { frame: false } : { titleBarStyle: 'hidden' }),
    webPreferences: {
      preload: resolvePreload(),
      // 明确写出安全边界：渲染层只通过 preload 的窄接口访问主进程。
      // webSecurity 仍为 false（历史原因：本地 file:// 图片 / drawio 资源），
      // 因此内容级消毒（Markdown / v-html）是必须的另一半防线。
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: false,
      // 折叠到托管区后窗口不可见：Chromium 默认会节流后台窗口的定时器，
      // 会让渲染层驱动的后台任务（智能体循环 / 采集 / 工作流）变慢，也让托盘任务进度停止更新
      backgroundThrottling: false
    },
  })
  // 「首份文档必须跑过 preload」的兜底：没跑就重载一次（Electron ≤42 已知行为，见该文件头注释）
  guardPreload(win)

  // 主线程无响应（大目录同步扫描 / 死循环）留痕：只写日志，不弹窗打断
  win.on('unresponsive', () => appendCrashLog('main window unresponsive'))
  win.on('responsive', () => appendCrashLog('main window responsive again'))

  
  if (process.platform === 'linux') {
    win.setMenuBarVisibility(false)
    Menu.setApplicationMenu(null)
  }
  
  if (fs.existsSync(boundsFilePath)) {
    const bounds = JSON.parse(fs.readFileSync(boundsFilePath, { encoding: 'utf8' }));
    win.setBounds(bounds);
  }
  
  // 窗口缩放：所有窗口（含本窗口）统一由 window-zoom.ts 的 browser-window-created 钩子套用全局比例

  // 窗口缩放快捷键：Ctrl + = / + 放大，Ctrl + - 缩小（改写全局比例并同步到所有窗口）
  globalShortcut.register('CommandOrControl+=', () => { stepZoom(0.1) })
  globalShortcut.register('CommandOrControl+-', () => { stepZoom(-0.1) })
  
  if (DEV_SERVER_URL) {
    win.loadURL(url)
    // ⚠️ 千万不要在 loadURL() 之后**紧接着** openDevTools()：DevTools 附着时会做 Runtime.enable，
    // 那会在「首个文档提交之前」给该帧的初始空文档创建脚本上下文，而 Electron ≤42 会因此把这份空文档
    // 上的 preload 用掉并把帧标成已注入 —— 真正提交的文档就再也不会执行 preload，渲染层拿不到 IPC 桥，
    // 界面静默退化成网页模式（重新加载一次才好）。
    // 等首个文档提交（did-navigate 只对「已提交的主框架导航」触发，初始空文档不会触发）之后再开，
    // 时序上就绕开了这个坑。兜底另见 preload-guard.ts。
    const devWin = win
    devWin.webContents.once('did-navigate', () => {
      if (!devWin.isDestroyed()) devWin.webContents.openDevTools({ mode: 'undocked' })
    })
  } else {
    win.loadFile(indexHtml)
  }

  // 首帧渲染完成后显示窗口，避免加载期白屏；did-finish-load 兜底防止极端情况窗口不出现
  const mainWin = win
  mainWin.once('ready-to-show', () => {
    if (!mainWin.isDestroyed()) mainWin.show()
  })

  win.webContents.on('did-finish-load', () => {
    if (!mainWin.isDestroyed() && !mainWin.isVisible()) mainWin.show()
    win?.webContents.send('main-process-message', new Date().toLocaleString())
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https:')) shell.openExternal(url)
    return { action: 'deny' }
  })
  
  win.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    shell.openExternal(url);
  })

  // 关闭按钮行为 = 折叠到托管区：拦截本次关闭，只隐藏窗口（后台任务继续运行）
  // 直接退出模式 / 正在退出应用时 shouldHideOnClose() 返回 false，走正常关闭
  win.on('close', (event) => {
    if (trayService.shouldHideOnClose()) {
      event.preventDefault()
      trayService.hideMainWindow(mainWin)
    }
  })

  // 设置里已开启「折叠到托管区」时，主窗口一创建就准备好托盘图标
  trayService.ensureTray()

  // 主窗口关闭时一并关闭「设置」独立窗口（否则应用会因仍有窗口存活而不退出）
  win.on('closed', () => {
    // 释放主窗口引用：仍可能有其它窗口存活（如「浏览器 Agent」窗口），此时 window-all-closed
    // 不会触发，若继续留着这个已销毁的引用，后续 second-instance（从桌面图标再次启动）/
    // 托盘 / 广播等路径再操作它就会抛 “Object has been destroyed”。
    if (win === mainWin) win = null
    // 渲染层就绪标记复位：下次重新创建主窗口后需重新握手
    mainWindowUiReady = false
    // 主窗口已真正关闭（直接退出模式，或托盘模式下正在退出）→ 托盘失去意义
    trayService.destroyTray()
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.close()
    // 系统悬浮窗是常驻辅助窗口：主窗口真关闭时一并销毁，避免它把「所有窗口已关闭」
    // 的退出判定一直挡住（隐藏的辅助窗口也算存活窗口）。
    disposeVoiceOverlay()
    voiceHostWebContentsId = null
    lastVoiceState = null
  })
}

// ==================== 应用生命周期 ====================

app.whenReady().then(async () => {
  // 上次「清理缓存」有被进程占用的目录未删掉：启动时窗口尚未创建、无进程占用，此刻补清；
  // 全部清掉才移除标记，仍有残留则保留给下次启动（避免删一半）。
  // 不 await：缓存清扫可能遍历大目录，不应该挡首屏；失败只记日志。
  try {
    if (fs.existsSync(cacheCleanPendingPath())) {
      void cleanUserDataCache(false).then((r) => {
        if (!r.failed.length) fs.rmSync(cacheCleanPendingPath(), { force: true })
        logInfo('userdata-cache', `startup sweep: freed ${r.freed} B, removed ${r.removed.length}, still locked ${r.failed.length}`
          + (r.failed.length ? ` [${r.failed.join(', ')}]` : ''))
      }).catch((e) => logWarn('userdata-cache', 'startup sweep failed', e))
    }
  } catch (e) {
    logWarn('userdata-cache', 'startup sweep failed', e)
  }
  // Python 探测/初始化不挡首屏：工具真正执行时会等待服务就绪
  void pythonService.initialize().catch((e) => console.warn('[python] init failed', e))
  // 工具结果 spill 目录清扫（best-effort，只删形如 aikm-spill-XXXXXX 的旧临时目录）。
  // spill 是缓存语义：过期即删，模型拿到"文件不存在"会重跑工具，不影响正确性。
  try {
    const removedSpills = cleanupSpillDirs()
    if (removedSpills > 0) logInfo('tool-spill', `startup sweep removed ${removedSpills} stale spill dir(s)`)
  } catch (e) {
    console.warn('[tool-spill] 启动清扫失败（忽略）:', e)
  }
  // 凭据接缝（路线图 2.3）：加载主进程受保护的 credentials.json
  credentialStore.load()
  // PostgreSQL MCP：注入作者消歧持久缓存文件（跨会话复用，避免重复扫大表）
  postgresService.setResolveCacheFile(path.join(app.getPath('userData'), 'pg-author-cache.json'))
  // 统一工具注册表：注册核心工具（read_file / write_file / run_code / kb_search / skill …）
  registerCoreTools()
  // 命名空间 IPC 通道（agent:* / sessionLog:* / skill:* / tools:*）
  registerNamespacedIpc()
  // 插件通道（plugin:*）与插件宿主（P0）：宿主在窗口创建前加载，
  // 保证「首个 agent 会话就能看到插件工具」；加载失败不阻断启动（降级为无插件）。
  registerPluginIpc()
  registerPluginFilesIpc()
  registerPluginAgentIpc()
  registerPluginBrowserViewIpc()
  pluginBrowserViewService.setWindowProvider(() => win)
  // 插件工具的审批执行点（pre-execute 门禁）：声明了 fs / shell 的插件，其工具默认要用户确认。
  // 必须在插件宿主起来之后注册 —— 它按工具名归因到已装插件。
  registerPluginToolApproval()
  registerPluginToolApprovalIpc()
  // 插件观测事件的界面半边通道（对齐 DSH 的 ctx.remote.$on + 允许名单）：
  // 订阅 + 把 scoped 事件推给订阅了它的窗口
  registerPluginEventsIpc()
  attachPluginEventForwarding()
  await initPluginHost().catch((e) => console.error('[plugin] 宿主初始化失败（降级为无插件）:', e))
  // 本地 ONNX TTS（Kokoro / Piper）主进程服务
  registerTtsIpc()
  // 独立安装的本地 Python 应用（Qwen3-TTS / Qwen-Image-Edit）：按设置里的安装目录拉起 / 停止
  registerPythonAppIpc()
  // 局域网协同文件编辑（WebSocket 服务器 + 房间管理）
  registerCollabIpc()
  // 局域网远程文件共享（HTTP：目录列表 / 预览 / 下载；可授权编辑 Markdown）
  registerRemoteFsIpc()
  // MBTiles 离线地图包服务：内置包扫描 + 用户包挂载注册表 + 瓦片读取
  registerMapTilesIpc()
  // 文件关联（默认打开方式）读写：设置 → 其他 → 文件关联
  registerFileAssocIpc()
  // 已关联类型的图标校正：安装包 / 旧版写入的 DefaultIcon 都是「软件图标」，这里换成
  // 各类型自己的图标（PDF 红色、Markdown 蓝色…）。不阻塞启动，失败只记日志。
  syncFileTypeIcons().catch((e) => console.warn('[file-assoc] 同步文件类型图标失败:', e))
  // 托盘（托管区）：读取「关闭按钮行为」配置 + 注册 app-behavior / tray:* IPC
  // （托盘图标本身随主窗口创建，见 createWindow；以 --browser 启动无主窗口时不建托盘）
  trayService.init({
    iconPath: join(publicDir, 'icon.png'),
    getMainWindow: () => win,
    // 右键菜单「设置…」：打开 / 聚焦设置独立窗口并定位到「基础」
    openSettings: (nav) => openSettingsWindowFromTray(nav || 'view'),
  })
  // 离线地图包只影响地图视图，不阻塞首屏
  void initMapTiles(join(publicDir, 'maps')).catch((e) => console.warn('[map-tiles] init failed', e))
  if (LAUNCH_ARG.browser) {
    // 启动参数 --browser：直接打开「浏览器 Agent」窗口，不创建软件本体主窗口
    browserAgentService.ensureWindow(LAUNCH_ARG.url)
  } else {
    const startupFiles = PENDING_FILE_OPENS.splice(0)
    // 文件关联 / 双击打开：只有「需要主窗口承载的类型」才创建主窗口。
    // 目前只有 .kb 知识库需要（要跳到主窗口的「知识处理」模块）；md / 图片 / 代码等
    // 仅在文件独立窗口（FileWindow）中打开，避免每次双击文件都多弹一个主窗口。
    const needsMainWindow = startupFiles.length === 0
      || startupFiles.some(f => extname(f).toLowerCase() === '.kb')
    if (needsMainWindow) createWindow()
    if (startupFiles.length) openFilesWithApp(startupFiles)
  }
  // MCP 服务状态广播：推送给渲染进程（设置页 / 工作流监听 mcp-status-changed）
  mcpService.setBroadcast((payload) => {
    win?.webContents.send('mcp-status-changed', payload)
  })
  // 把内置 MCP 服务（Office Word / 浏览器 Agent）暴露为 Streamable HTTP（供其他软件连接，需本应用保持运行）
  const mcpExposePort = Number(process.env.MCP_EXPOSE_PORT) || MCP_EXPOSE_PORT
  mcpExposeServer.start(mcpExposePort).catch((err) => logWarn('mcp-expose', 'start failed (MCP endpoint unavailable)', err))
  // 页面发起的下载（drawio 内嵌编辑器的导出兜底）：默认会静默进系统下载目录，这里改为落到图表目录并提示
  setupDownloadFallback()
  // AI 会话事件广播：流式 chunk / 完成 / 错误推送给所有窗口（ai-utils 按 requestId 过滤）
  aiService.setBroadcast((payload) => {
    BrowserWindow.getAllWindows().forEach((w) => {
      if (!w.isDestroyed()) w.webContents.send('ai:event', payload)
    })
  })
  // Agent 循环事件广播：turn/step/tool/状态变化推送给所有窗口
  setAgentBroadcast((ev) => {
    sendToAll('agent:event', ev)
    // 同一份事件再按**作用域**转发给插件：只发给委派这次 run 的那个插件
    //（DSH 靠 Scoped<Agent> 做到"agent 作用域的监听器只收到那个 agent"；这里是它的显式版）
    pluginHost.forwardAgentEvent(ev)
  })

  // 知识库检索的向量库适配器（.kbdb）：主进程直接读 SQLite，不经过渲染层 IPC
  registerKbVectorAdapter()
  // 技能目录变更广播：skill-service 的 watcher 发现 added/removed/changed 后
  // 推送 skill:change，渲染进程增量刷新技能列表
  skillService.onChange((kind, names) => {
    BrowserWindow.getAllWindows().forEach((w) => {
      if (!w.isDestroyed()) w.webContents.send('skill:change', { kind, names })
    })
  })
  // 访客智能体桥：网页端请求 /api/agent/info 时，由主进程回头让渲染层重新下发一次最新策略
  setLanPolicyRequester(() => requestGuestPolicyFromRenderer())
  // 任何窗口加载完成都拉一次访客权限策略（策略在渲染层 localStorage，主进程启动时不知道）
  app.on('web-contents-created', (_e, contents) => {
    contents.on('did-finish-load', () => requestGuestPolicyFromRenderer())
  })
  // 真实 Electron 浏览器 e2e（仅显式环境变量触发；正常启动完全不走这里）
  if (process.env.AIKM_BROWSER_E2E === '1') {
    void import('./browser/e2e')
      .then((m) => m.runBrowserE2E())
      .catch((err) => { console.error('[browser-e2e] failed', err); app.exit(1) })
  }
})

app.on('window-all-closed', () => {
  win = null
  if (process.platform !== 'darwin') app.quit()
})

// 应用开始退出：此后不再把「关闭主窗口」拦截为折叠到托管区
app.on('before-quit', () => {
  trayService.markQuitting()
  // 终端会话是真的 shell 进程：退出前一律结束，避免留下孤儿进程
  disposeAllTerminals()
  // 会话日志是异步批量写的：退出前把待写队列同步刷盘，避免最后几条 turn/tool 事件丢失
  try { sessionLog.flushAllSync() } catch (e) { console.warn('[session-log] quit flush failed', e) }
  // 聊天存档同理：合并写可能还在队列里，退出前同步刷一次，避免最后一次会话丢失
  try { chatStore.flushChatsSync() } catch (e) { console.warn('[chat-store] quit flush failed', e) }
})

app.on('second-instance', (_event, commandLine) => {
  const args = (Array.isArray(commandLine) && commandLine.length ? commandLine : process.argv) || []
  const wantsBrowser = args.some(a => a === '--browser' || a.startsWith('--browser='))
  if (wantsBrowser) {
    // 再次以 --browser 启动（应用已在运行）：打开/聚焦浏览器 Agent 窗口
    browserAgentService.ensureWindow()
    return
  }
  // 携带文件参数（双击文件 / 系统「打开方式」再次启动）→ 打开对应文件独立窗口
  const files = parseOpenFileArgs(args)
  if (files.length) {
    openFilesWithApp(files)
    return
  }
  // 主窗口可能已销毁但应用仍在运行（「浏览器 Agent」等窗口还开着）→ 走下面的重建分支
  if (win && !win.isDestroyed()) {
    // 渲染进程已崩溃但主窗口对象还在：不要只 focus 一张空白窗口，直接重建页面。
    if (win.webContents.isCrashed()) {
      try { win.webContents.reload() } catch { /* 窗口可能正在退出 */ }
    }
    if (win.isMinimized()) win.restore()
    // 折叠到托管区时窗口只是隐藏，visible=false 需要 show() 才能唤回
    if (!win.isVisible()) win.show()
    win.focus()
    return
  }
  // 没有主窗口（仅浏览器 Agent 在运行 / 主窗口已关闭）→ 进入软件本体
  createWindow()
})

// macOS：Finder 双击 / 「打开方式」通过 open-file 事件下发文件路径（可能早于 app ready，先入队）
app.on('open-file', (event, filePath) => {
  event.preventDefault()
  if (!filePath) return
  if (!app.isReady()) {
    PENDING_FILE_OPENS.push(filePath)
    return
  }
  openFilesWithApp([filePath])
})

app.on('activate', () => {
  const allWindows = BrowserWindow.getAllWindows()
  if (allWindows.length) {
    const first = allWindows[0]
    if (first.isMinimized()) first.restore()
    if (!first.isVisible()) first.show()
    first.focus()
  } else if (LAUNCH_ARG.browser) {
    // 以 --browser 启动、窗口全关后重新激活（macOS dock 点击）→ 回到浏览器 Agent
    browserAgentService.ensureWindow(LAUNCH_ARG.url)
  } else {
    createWindow()
  }
})

app.on('will-quit', () => {
  trayService.destroyTray()
  try { cuaService.dispose() } catch (e) { console.warn('[cua] dispose failed', e) }
  browserAgentService.dispose()
  disposeOfficeViews()
  postgresService.closeAll().catch((err) => console.error('[pg-mcp] close error', err))
  mcpService.shutdown().catch((err) => console.error('[mcp] shutdown error', err))
  mcpExposeServer.close().catch((err) => console.error('[mcp-expose] close error', err))
  disposeTtsService()
  disposePythonApps()
  stopCollab().catch(() => {})
  stopRemoteFsAll()
  // 系统级听写：关闭常驻 PowerShell 助手、全局按键监听与悬浮提示窗
  stopAsrHoldHook()
  disposeSystemDictation()
  disposeVoiceOverlay()
  // 插件宿主：卸载全部插件（撤销其注册与后台资源）
  pluginHost.dispose().catch((err) => console.error('[plugin] dispose error', err))
})

// ==================== IPC 处理器 ====================

ipcMain.handle('open-win', (_, arg) => {
  const childWindow = new BrowserWindow({
    webPreferences: {
      preload: resolvePreload(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })
  guardPreload(childWindow)

  if (DEV_SERVER_URL) {
    childWindow.loadURL(`${url}#${arg}`)
  } else {
    childWindow.loadFile(indexHtml, { hash: arg })
  }
})

// 新窗口首帧后备背景色：由渲染进程主题变化时上报缓存，避免加载期纯白
let themeBackgroundColor = '#f6f8fa'
ipcMain.on('theme-background-changed', (_e, color: string) => {
  if (typeof color === 'string' && /^#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$/.test(color)) {
    themeBackgroundColor = color
  }
})

// ==================== 文件独立窗口（FileWindow.vue） ====================
// 三类调用方共用：渲染进程 IPC、文件类型关联（双击打开 / 系统「打开方式」）、second-instance 转发。
// 同一文件 + 同一视图只保留一个窗口（重复打开时聚焦已有窗口，而不是无限新建）。
// pathKey → (viewKey → 窗口)；viewKey 为 'default' 表示「未指定视图」，由渲染层按扩展名推断。
const fileWindowsByPath = new Map<string, Map<string, BrowserWindow>>()

/** 窗口映射 key：绝对路径（Windows 大小写不敏感） */
function fileWindowKey(p: string): string {
  const abs = path.resolve(p)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

/** 视图 key：空/未知视图归入 default（渲染层按文件类型自行推断默认视图） */
function fileWindowViewKey(view?: string): string {
  return (view || '').trim() || 'default'
}

/** 关闭时从映射中移除（仅当映射仍指向该窗口，避免误删同路径新开的窗口） */
function unregisterFileWindow(pathKey: string, viewKey: string, target: BrowserWindow) {
  const byView = fileWindowsByPath.get(pathKey)
  if (!byView) return
  if (byView.get(viewKey) === target) {
    byView.delete(viewKey)
    if (!byView.size) fileWindowsByPath.delete(pathKey)
  }
}

/**
 * 创建 / 聚焦「文件独立窗口」（FileWindow.vue）。
 * @param view read（浏览）/ edit（源码编辑）/ blockedit（可视编辑）/ mindmap（思维导图）/ presentation（演示）；
 *             省略或未知值时由渲染层按文件扩展名推断（代码类 → 源码编辑，其余 → 浏览）
 *             （中文名与 src/lib/knowFile/fileViews.ts 保持一致，改那里时这里一起改）
 */
function openFileWindow(opts: {
  path: string
  view?: string
  remoteRootId?: string
  remoteRel?: string
  label?: string
  /** 打开后定位到的页（1 起的序号 / 页名）：Markdown 内嵌图表点击时带上 */
  page?: string | number
}): BrowserWindow | null {
  const filePath = opts.path
  if (!filePath) return null
  const view = (opts.view || '').trim()
  const pathKey = fileWindowKey(filePath)
  const viewKey = fileWindowViewKey(view)
  const byView = fileWindowsByPath.get(pathKey)

  // 同一文件已经打开过：
  //  - 指定视图 → 命中「同视图」窗口；不同视图属不同需求，另开一个
  //  - 未指定视图（文件关联双击）→ 聚焦该文件任意已有窗口，避免重复开窗
  if (byView) {
    let exist = byView.get(viewKey)
    if (!exist && !view) exist = Array.from(byView.values())[0]
    if (exist && !exist.isDestroyed()) {
      // 指定了页 → 通知该窗口直接切页（窗口已加载完才发，否则消息会被丢掉）
      if (opts.page != null && opts.page !== '') {
        const payload = { path: filePath, page: opts.page }
        if (exist.webContents.isLoading()) {
          exist.webContents.once('did-finish-load', () => {
            if (!exist!.isDestroyed()) exist!.webContents.send('file-window-set-page', payload)
          })
        } else {
          exist.webContents.send('file-window-set-page', payload)
        }
      }
      if (exist.isMinimized()) exist.restore()
      exist.focus()
      return exist
    }
    if (exist) unregisterFileWindow(pathKey, viewKey, exist)
  }

  const fileName = opts.label
    || filePath.replace(/\\/g, '/').split('/').pop()
    || '文件'
  // 视图 → 窗口标题映射（read/edit/blockedit/mindmap/presentation）；
  // view 缺省时标题先只写文件名，渲染层挂载后会按实际视图重设 document.title
  const viewLabelMap: Record<string, string> = {
    read: '浏览',
    office: 'Office 编辑',
    edit: '源码编辑',
    blockedit: '可视编辑',
    mindmap: '思维导图',
    presentation: '演示',
  }
  const viewLabel = viewLabelMap[view] || ''
  const childWindow = new BrowserWindow({
    title: viewLabel ? `${fileName} - ${viewLabel}` : fileName,
    width: 1000,
    height: 700,
    minWidth: 400,
    minHeight: 300,
    icon: join(publicDir, 'favicon.ico'),
    // 与主窗口一致：Linux 完全无边框（frame:false），配合 FileWindow 顶栏 drag 区拖动
    ...(process.platform === 'linux' ? { frame: false } : { titleBarStyle: 'hidden' }),
    // 消除闪白：初始不显示，首帧渲染完成（ready-to-show）后再显示；后备背景用当前主题色
    show: false,
    backgroundColor: themeBackgroundColor,
    webPreferences: {
      preload: resolvePreload(),
      // 文件窗口会渲染用户/外部来源的 Markdown，绝不能给它 Node 能力。
      // 与内容消毒（sanitizeHtml）叠加：即使消毒漏了一种标签，也无法 require/child_process。
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: false
    },
  })
  guardPreload(childWindow)
  // 登记到映射表（同一路径的多个视图各自一个窗口），窗口关闭时清理
  if (byView) byView.set(viewKey, childWindow)
  else fileWindowsByPath.set(pathKey, new Map([[viewKey, childWindow]]))
  // 文件窗口内的外链（Markdown / PDF 里的网址等）走系统默认浏览器
  attachExternalLinkHandling(childWindow)
  const childWcId = childWindow.webContents.id
  childWindow.on('closed', () => {
    // 托盘里该窗口的后台任务登记一并清掉（否则任务会一直挂在托盘菜单上）
    trayService.forgetWindow(childWcId)
    unregisterFileWindow(pathKey, viewKey, childWindow)
    // 该窗口内的 Office 编辑器视图（WebContentsView）随窗口一并回收
    disposeWindowViews(childWindow)
  })

  // 有后台任务运行中且已开启「折叠到托管区」：关窗改为隐藏（任务继续跑），
  // 之后可从托盘右键菜单点该任务（或「隐藏的窗口」里的条目）唤回这个窗口。
  childWindow.on('close', (event) => {
    if (trayService.shouldHideFileWindowOnClose(childWindow)) {
      event.preventDefault()
      trayService.hideChildWindow(childWindow)
    }
  })

  // 首帧渲染完成后显示窗口，避免加载期白屏；did-finish-load 兜底防止极端情况窗口不出现
  childWindow.once('ready-to-show', () => {
    if (!childWindow.isDestroyed()) childWindow.show()
  })
  childWindow.webContents.on('did-finish-load', () => {
    if (!childWindow.isDestroyed() && !childWindow.isVisible()) childWindow.show()
  })

  // 未保存提示：渲染进程 beforeunload 阻止关闭时，通知其弹出保存提示（默认保持窗口打开）
  childWindow.webContents.on('will-prevent-unload', () => {
    if (!childWindow.isDestroyed()) {
      childWindow.webContents.send('file-window-close-request')
    }
  })

  // 远程只读文件：额外透传 remoteRootId/remoteRel/label，供 FileWindow 在独立渲染进程内直接走 HTTP 拉取。
  // view 缺省时不带该参数，由 FileWindow 按扩展名推断默认视图。
  let hash = `/file-view?path=${encodeURIComponent(filePath)}`
  if (view) hash = `/file-view?view=${encodeURIComponent(view)}&path=${encodeURIComponent(filePath)}`
  if (opts.remoteRootId) hash += `&rid=${encodeURIComponent(opts.remoteRootId)}`
  if (opts.remoteRel) hash += `&rel=${encodeURIComponent(opts.remoteRel)}`
  if (opts.label) hash += `&label=${encodeURIComponent(opts.label)}`
  if (opts.page != null && opts.page !== '') hash += `&page=${encodeURIComponent(String(opts.page))}`
  if (DEV_SERVER_URL) {
    childWindow.loadURL(`${url}#${hash}`)
  } else {
    childWindow.loadFile(indexHtml, { hash })
  }
  return childWindow
}

ipcMain.handle('open-file-window', async (_, opts: {
  path: string
  view?: string
  remoteRootId?: string
  remoteRel?: string
  label?: string
  page?: string | number
}) => {
  openFileWindow(opts)
})

// ==================== 文件关联 / 命令行打开文件 ====================

/** 主窗口渲染层是否已挂载完成（就绪前到达的「主窗口内打开」请求先排队，避免消息丢失） */
let mainWindowUiReady = false
const pendingMainWindowOpens: string[] = []

function flushPendingMainWindowOpens() {
  if (!mainWindowUiReady || !win || win.isDestroyed()) return
  while (pendingMainWindowOpens.length) {
    win.webContents.send('open-file-request', { path: pendingMainWindowOpens.shift()! })
  }
}

/** 请求「用主窗口打开文件」（.kb 知识库等需跳转主界面模块的类型） */
function requestOpenInMainWindow(filePath: string) {
  // 主窗口不存在（例如此前只打开了文件独立窗口）→ 先补建主窗口，渲染层就绪后再投递
  if (!win || win.isDestroyed()) {
    pendingMainWindowOpens.push(filePath)
    createWindow()
    return
  }
  if (mainWindowUiReady) {
    win.webContents.send('open-file-request', { path: filePath })
    return
  }
  pendingMainWindowOpens.push(filePath)
}

/**
 * 有专属「浏览」视图、默认应以浏览打开的类型
 * （与 src/store/index.ts 里 openFileByMode 的 READ_EXTS 保持一致，两边修改需同步）
 */
const READ_VIEW_EXTS = [
  '.md', '.markdown', '.mdown', '.mkd', '.mdx',
  '.html', '.htm',
  '.docx', '.doc',
  '.pdf', '.xlsx', '.xls', '.csv', '.excalidraw', '.flow', '.workflow', '.flow.yml', '.flow.yaml', '.data', '.mmd', '.mermaid',
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.svg', '.webp', '.ico', '.tiff', '.tif',
  '.mp4', '.avi', '.mov', '.wmv', '.flv', '.webm', '.mkv', '.m4v', '.3gp', '.mpg', '.mpeg',
  '.mp3', '.wav', '.flac', '.ogg', '.m4a', '.aac', '.opus', '.wma', '.ape', '.aiff',
]

/** 文件关联打开时的默认视图：有专属浏览视图的类型 → 浏览(read)，其余（代码/文本/未知）→ 源码编辑(edit) */
function pickDefaultView(filePath: string): string {
  // 内嵌 Office 内核已构建时，Word / Excel / PPT 直接进真编辑器；
  // 未构建（或类型不支持）时维持原默认视图，行为与接入前完全一致
  const officeType = resolveEditorType(filePath)
  if (officeType && isEditorAvailable(officeType)) return 'office'
  return READ_VIEW_EXTS.includes(flowAwareExt(filePath).toLowerCase()) ? 'read' : 'edit'
}

/**
 * 打开一批文件（文件类型关联双击 / 系统「打开方式」/ 命令行参数）：
 *  - .kb 知识库：交主窗口渲染层（跳转「知识处理」）
 *  - 系统打开类（压缩包 / 可执行 / 镜像等）：交给系统默认应用
 *  - 其余：文件独立窗口（FileWindow.vue）
 */
function openFilesWithApp(files: string[]) {
  const list = (files || []).filter(isRealFile).slice(0, MAX_OPEN_FILES)
  if (!list.length) return
  logInfo('open-file', `pending files: ${list.join(' | ')}`)
  // 主窗口已存在时前置（启动过程中主窗口尚未 ready-to-show，由它自己显示，这里不抢显示）
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore()
    if (win.isVisible()) win.focus()
  }
  for (const f of list) {
    const ext = extname(f).toLowerCase()
    if (ext === '.kb') { requestOpenInMainWindow(f); continue }
    if (SYSTEM_OPEN_EXTS.includes(ext)) { shell.openPath(f).catch(() => {}); continue }
    openFileWindow({ path: f, view: pickDefaultView(f) })
  }
}

// 主窗口渲染层挂载完成握手：文件关联打开 .kb 等请求据此在就绪后投递
ipcMain.handle('main-window-ui-ready', () => {
  mainWindowUiReady = true
  flushPendingMainWindowOpens()
  return true
})

// ==================== 设置独立窗口 ====================
// 「设置」由主窗口内浮层改为独立子窗口：与主窗口一致的无系统标题栏方案
// （macOS 用 titleBarStyle:hidden，Linux 必须 frame:false），
// 顶部标题栏（Set.vue 的 .settings-header）作为 -webkit-app-region: drag 拖动区。
// 作用域：桌面版；浏览器/LAN 模式（无 ipcRenderer）仍在主窗口内显示浮层。
let settingsWin: BrowserWindow | null = null

/** 把设置窗口开合状态告诉主窗口（导航按钮高亮等 UI 用） */
function notifySettingsWindowState() {
  if (win && !win.isDestroyed()) {
    win.webContents.send('settings-window-state', { open: !!settingsWin && !settingsWin.isDestroyed() })
  }
}

/** 创建/显示设置独立窗口；nav 为要定位的设置分类（如 agentpreset） */
/**
 * 把 target 窗口相对「锚点窗口」水平/垂直居中（锚点不存在时按其所在屏幕工作区居中）。
 * 注意：要在尺寸确定后调用（新建后立即调一次 + ready-to-show 再调一次），否则 DPI 缩放会让位置略有偏差。
 */
function centerOverWindow(target: BrowserWindow, anchor?: BrowserWindow | null): void {
  if (!target || target.isDestroyed()) return
  try {
    const b = target.getBounds()
    const a = anchor && !anchor.isDestroyed() ? anchor.getBounds() : null
    if (a) {
      target.setPosition(
        Math.round(a.x + (a.width - b.width) / 2),
        Math.round(a.y + (a.height - b.height) / 2),
      )
      return
    }
    const wa = screen.getDisplayMatching(b).workArea
    target.setPosition(
      Math.round(wa.x + (wa.width - b.width) / 2),
      Math.round(wa.y + (wa.height - b.height) / 2),
    )
  } catch { /* 定位失败不影响功能 */ }
}

function createSettingsWindow(nav = '', anchor?: BrowserWindow | null): BrowserWindow {
  if (settingsWin && !settingsWin.isDestroyed()) return settingsWin
  // 默认尺寸：约为主窗口的 80%（此前 92% 偏大），上限 1280×900，
  // 并受屏幕工作区限制，同时保证不比主窗口更大
  const mainBounds = win && !win.isDestroyed() ? win.getBounds() : null
  const mainW = mainBounds?.width || 900
  const mainH = mainBounds?.height || 600
  const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi)
  // 屏幕工作区（排除任务栏）：窗口不能超出可视范围
  const workArea = screen.getPrimaryDisplay().workAreaSize
  const winW = Math.min(
    clamp(Math.round(mainW * 0.8), 800, 1280),
    Math.max(700, mainW - 24),
    Math.max(700, workArea.width - 60),
  )
  const winH = Math.min(
    clamp(Math.round(mainH * 0.8), 560, 900),
    Math.max(480, mainH - 24),
    Math.max(480, workArea.height - 60),
  )
  const w = new BrowserWindow({
    title: '设置',
    width: winW,
    height: winH,
    minWidth: 680,
    minHeight: 480,
    icon: join(publicDir, 'favicon.ico'),
    // 无系统标题栏/菜单（与主窗口一致的无边框方案；拖动由渲染层顶栏 drag 区提供）
    ...(process.platform === 'linux' ? { frame: false } : { titleBarStyle: 'hidden' }),
    // 无系统菜单：Windows/Linux 隐藏菜单栏（macOS 应用菜单属系统级，不随窗口）
    autoHideMenuBar: true,
    // 消除闪白：初始不显示，首帧渲染完成（ready-to-show）后再显示；后备背景用当前主题色
    show: false,
    backgroundColor: themeBackgroundColor,
    webPreferences: {
      preload: resolvePreload(),
      webSecurity: false,
    },
  })
  settingsWin = w
  guardPreload(w)
  // 设置窗口内的外链（帮助页「设计参考」/ 更新日志、搜索设置等）走系统默认浏览器
  attachExternalLinkHandling(w)
  if (process.platform !== 'darwin') w.setMenuBarVisibility(false)
  // 相对主窗口居中（主窗口不可用时退到请求方窗口 / 屏幕）：
  // 新建即调一次，ready-to-show（尺寸已定）再调一次，避免 DPI 舍入造成偏心
  const anchorWin = anchor && !anchor.isDestroyed() ? anchor : (win && !win.isDestroyed() ? win : null)
  centerOverWindow(w, anchorWin)
  w.once('ready-to-show', () => {
    centerOverWindow(w, anchorWin)
    if (!w.isDestroyed()) w.show()
  })
  w.webContents.on('did-finish-load', () => {
    if (!w.isDestroyed() && !w.isVisible()) w.show()
  })
  w.on('closed', () => {
    settingsWin = null
    notifySettingsWindowState()
  })
  // 首次定位通过 hash 传入（渲染进程 setup 阶段即可读取，无 IPC 时序问题）
  const hash = nav ? `/settings-window?nav=${encodeURIComponent(nav)}` : '/settings-window'
  if (DEV_SERVER_URL) {
    w.loadURL(`${url}#${hash}`)
  } else {
    w.loadFile(indexHtml, { hash })
  }
  notifySettingsWindowState()
  return w
}

// 查询设置独立窗口是否已打开（主窗口渲染进程重载后恢复导航按钮高亮）
ipcMain.handle('get-settings-window-state', () => ({
  open: !!settingsWin && !settingsWin.isDestroyed(),
}))

/**
 * 托盘右键菜单「设置…」入口：与渲染层 store.openSettings 一致，走设置独立窗口。
 * 窗口已打开 → 聚焦并切换分类（页面尚未加载完则等 did-finish-load 再发，避免消息丢失）。
 */
function openSettingsWindowFromTray(nav = 'view'): void {
  const anchor = win && !win.isDestroyed() ? win : null
  if (settingsWin && !settingsWin.isDestroyed()) {
    const w = settingsWin
    if (w.isMinimized()) w.restore()
    w.show()
    w.focus()
    if (nav) {
      if (w.webContents.isLoading()) {
        w.webContents.once('did-finish-load', () => {
          if (!w.isDestroyed()) w.webContents.send('settings:navigate', nav)
        })
      } else {
        w.webContents.send('settings:navigate', nav)
      }
    }
    return
  }
  createSettingsWindow(nav, anchor)
}

ipcMain.handle('close-settings-window', () => {
  try {
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.close()
    return { ok: true }
  } catch (error: any) {
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('open-settings-window', (event, payload?: { nav?: string }) => {
  try {
    const nav = typeof payload?.nav === 'string' ? payload.nav : ''
    if (settingsWin && !settingsWin.isDestroyed()) {
      const w = settingsWin
      if (w.isMinimized()) w.restore()
      w.show()
      w.focus()
      // 窗口已存在：切换分类走 IPC 推送（页面仍在加载时等加载完成再发，避免消息丢失）
      if (nav) {
        if (w.webContents.isLoading()) {
          w.webContents.once('did-finish-load', () => {
            if (!w.isDestroyed()) w.webContents.send('settings:navigate', nav)
          })
        } else {
          w.webContents.send('settings:navigate', nav)
        }
      }
      return { ok: true, focused: true }
    }
    createSettingsWindow(nav, BrowserWindow.fromWebContents(event.sender))
    return { ok: true, created: true }
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) }
  }
})

// ==================== 插件面板子窗口（导航栏插件图标收纳后的启动器入口） ====================
//
// 背景：插件多到导航栏放不下时，主窗口把插件图标收纳成 `fa fa-th-large` 启动器，
// 点插件以「子窗口形态」打开 —— 这里就是那个子窗口。
//
// 与「文件独立窗口」同一套做法：渲染层经 `#/plugin-panel?id=<插件面板 key>` 定位，
// 子窗口自己跑一份插件运行时（src/main.ts → initPluginRuntime），
// 于是它自己就能注册出插件面板，主窗口不需要传组件、也不需要跨窗口传状态。
// 每个插件面板一个窗口（重复打开只聚焦），关掉即销毁。
const pluginPanelWindows = new Map<string, BrowserWindow>()

function openPluginPanelWindow(opts: { key: string; title?: string; icon?: string; pluginId?: string }, anchor?: BrowserWindow | null): BrowserWindow | null {
  const key = String(opts?.key || '').trim()
  if (!key) return null

  const exist = pluginPanelWindows.get(key)
  if (exist && !exist.isDestroyed()) {
    if (exist.isMinimized()) exist.restore()
    exist.show()
    exist.focus()
    return exist
  }
  if (exist) pluginPanelWindows.delete(key)

  const title = String(opts?.title || '').trim() || '插件'
  const childWindow = new BrowserWindow({
    title,
    width: 1000,
    height: 700,
    minWidth: 420,
    minHeight: 300,
    icon: join(publicDir, 'favicon.ico'),
    // 与主窗口 / 文件窗口一致：Linux 完全无边框，配合壳顶栏的 drag 区拖动
    ...(process.platform === 'linux' ? { frame: false } : { titleBarStyle: 'hidden' }),
    // 消除闪白：初始不显示，首帧渲染完成（ready-to-show）后再显示；后备背景用当前主题色
    show: false,
    backgroundColor: themeBackgroundColor,
    webPreferences: {
      preload: resolvePreload(),
      webSecurity: false,
    },
  })
  pluginPanelWindows.set(key, childWindow)
  guardPreload(childWindow)
  attachExternalLinkHandling(childWindow)

  const childWcId = childWindow.webContents.id
  childWindow.on('closed', () => {
    trayService.forgetWindow(childWcId)
    if (pluginPanelWindows.get(key) === childWindow) pluginPanelWindows.delete(key)
  })

  // 相对主窗口居中（主窗口已关时退回请求方窗口 / 屏幕）
  const anchorWin = anchor && !anchor.isDestroyed() ? anchor : (win && !win.isDestroyed() ? win : null)
  centerOverWindow(childWindow, anchorWin)

  // 首帧渲染完成后显示窗口，避免加载期白屏；did-finish-load 兜底防止极端情况窗口不出现
  childWindow.once('ready-to-show', () => {
    centerOverWindow(childWindow, anchorWin)
    if (!childWindow.isDestroyed()) childWindow.show()
  })
  childWindow.webContents.on('did-finish-load', () => {
    if (!childWindow.isDestroyed() && !childWindow.isVisible()) childWindow.show()
  })

  // 面板 key 可能是中文（历史 key 如「知识管理」），一律 URL 编码后放进 hash，渲染层解码
  let hash = `/plugin-panel?id=${encodeURIComponent(key)}`
  if (opts?.title) hash += `&title=${encodeURIComponent(String(opts.title))}`
  // 带上归属插件 id：面板子窗口只需要装这一个插件的界面半边，
  // 否则每个窗口都要把全部插件（几十个 client.mjs、约 9MB）重新 import 一遍 → 打开要等好几秒
  if (opts?.pluginId) hash += `&plugin=${encodeURIComponent(String(opts.pluginId))}`
  if (DEV_SERVER_URL) {
    childWindow.loadURL(`${url}#${hash}`)
  } else {
    childWindow.loadFile(indexHtml, { hash })
  }
  return childWindow
}

ipcMain.handle('open-plugin-panel-window', async (event, payload?: { key?: string; pluginId?: string; title?: string; icon?: string }) => {
  try {
    const key = typeof payload?.key === 'string' ? payload.key : ''
    if (!key) return false
    const w = openPluginPanelWindow(
      { key, title: payload?.title, icon: payload?.icon, pluginId: typeof payload?.pluginId === 'string' ? payload.pluginId : '' },
      BrowserWindow.fromWebContents(event.sender),
    )
    return !!w && !w.isDestroyed()
  } catch (err: any) {
    logWarn('plugin-panel-window', 'open failed', err)
    return false
  }
})

// ==================== Office 编辑器宿主（Word / Excel / PPT，WebContentsView 内嵌 GenOffice） ====================
// 视图挂在「发起打开的文件窗口」上；渲染层只负责上报占位区矩形。
// 注意：renderer 的自定义协议（genoffice-app://）特权必须在 app ready 之前登记 ——
// 这里是模块作用域，恰好满足时机要求。
registerOfficeSchemes()
registerOfficeHostIpc()
// Office 编辑器请求的 AI / 环境 / 知识库通道（模型来自 AI-KM 设置，配置由渲染层推送）
registerOfficeAiIpc()

// ==================== 浏览器 Agent（M0/M1：独立窗口 + 内嵌 WebContentsView + 进程内 MCP server） ====================
// 入口按钮 / MCP 工具首次导航都会惰性创建窗口；壳 UI 通过这些通道控制地址栏 / 前进后退 / 刷新 / 停止
ipcMain.handle('browser-agent:open', async (_e, payload: { url?: string } = {}) => {
  try {
    const w = browserAgentService.ensureWindow(payload?.url || '')
    return { ok: true, visible: !w.isDestroyed() }
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) }
  }
})
ipcMain.handle('browser-agent:navigate', async (_e, payload: { url?: string } = {}) => {
  try {
    await browserAgentService.navigate(payload?.url || '')
    return { ok: true }
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) }
  }
})
ipcMain.handle('browser-agent:action', async (_e, payload: { action?: string } = {}) => {
  try {
    switch (payload?.action) {
      case 'back': browserAgentService.goBack(); break
      case 'forward': browserAgentService.goForward(); break
      case 'reload': browserAgentService.reload(); break
      case 'stop': browserAgentService.stop(); break
      default: return { ok: false, error: '未知 action' }
    }
    return { ok: true }
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) }
  }
})
ipcMain.handle('browser-agent:state', async () => {
  return { ok: true, data: browserAgentService.stateSnapshot }
})
ipcMain.handle('browser-agent:set-eval', async (_e, payload: { enabled?: boolean } = {}) => {
  browserAgentService.setAllowEval(!!payload?.enabled)
  return { ok: true }
})
// 壳右侧「设置」停靠栏展开/收起：让网页视图让出右侧宽度（DOM 侧栏与原生网页并排，互不遮挡）
ipcMain.handle('browser-agent:set-rail', async (_e, payload: { open?: boolean; width?: number } = {}) => {
  browserAgentService.setSideRail(!!payload?.open, payload?.width)
  return { ok: true }
})
// 紧凑模式：窗口过小时壳隐藏地址/工具条（仅保留标签栏），网页区同步上移
ipcMain.handle('browser-agent:set-compact', async (_e, payload: { compact?: boolean } = {}) => {
  browserAgentService.setCompact(!!payload?.compact)
  return { ok: true }
})
// 底部状态栏（轻提示区）：壳内无提示时收起为 0，有提示时让出 24px，网页视图同步铺满/缩短
ipcMain.handle('browser-agent:set-bottom-bar', async (_e, payload: { visible?: boolean } = {}) => {
  browserAgentService.setBottomBar(!!payload?.visible)
  return { ok: true }
})

// ==================== 浏览器停靠（主页右侧栏「浏览器」标签） ====================
// 原生 WebContentsView 挂到**主窗口**上，位置由侧栏里的渲染层上报（与 Office 编辑器同一套做法：
// 渲染层给 getBoundingClientRect 的 CSS px，主进程按该窗口的 zoomFactor 换算成 DIP）。
ipcMain.handle('browser-agent:attach-dock', async (event, payload: { owner?: string } = {}) => {
  try {
    const host = BrowserWindow.fromWebContents(event.sender)
    if (!host) return { ok: false, error: '宿主窗口不可用' }
    const res = browserAgentService.attachDock(host, payload?.owner)
    return res.ok ? { ok: true, data: browserAgentService.stateSnapshot } : res
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) }
  }
})
ipcMain.handle('browser-agent:set-dock-rect', async (event, payload: { rect?: any; owner?: string } = {}) => {
  const r = payload?.rect
  const rect = r && ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(Number(r[k])))
    ? { x: Number(r.x), y: Number(r.y), width: Number(r.width), height: Number(r.height) }
    : null
  // 渲染层给的是 CSS px，必须按窗口缩放换算（缩放≠100% 时否则会错位）
  const zoom = typeof event.sender.getZoomFactor === 'function' ? event.sender.getZoomFactor() : 1
  browserAgentService.setDockRect(rect, zoom, payload?.owner)
  return { ok: true }
})
ipcMain.handle('browser-agent:set-dock-visible', async (_e, payload: { visible?: boolean; owner?: string } = {}) => {
  browserAgentService.setDockVisible(!!payload?.visible, payload?.owner)
  return { ok: true }
})
ipcMain.handle('browser-agent:detach-dock', async (_e, payload: { owner?: string } = {}) => {
  browserAgentService.detachDock(payload?.owner)
  return { ok: true }
})
ipcMain.handle('browser-agent:set-overlay', async (_e, payload: { visible?: boolean } = {}) => {
  browserAgentService.setOverlay(!!payload?.visible)
  return { ok: true }
})
ipcMain.handle('browser-agent:set-config', async (_e, payload: any = {}) => {
  return { ok: true, data: browserAgentService.setConfig(payload) }
})
ipcMain.handle('browser-agent:get-config', async () => {
  return { ok: true, data: browserAgentService.getConfig() }
})
ipcMain.handle('browser-agent:site-data-info', async () => {
  return { ok: true, data: await browserAgentService.siteDataInfo() }
})
ipcMain.handle('browser-agent:clear-site-data', async () => {
  return { ok: true, data: await browserAgentService.clearSiteData() }
})
ipcMain.handle('browser-agent:learnings-list', async () => {
  return { ok: true, data: browserAgentService.listLearnings() }
})
ipcMain.handle('browser-agent:learnings-delete', async (_e, payload: { host?: string } = {}) => {
  return { ok: true, data: browserAgentService.removeLearning(String(payload?.host || '')) }
})
ipcMain.handle('browser-agent:export-training', async (_e, payload: { host?: string } = {}) =>
  browserAgentService.exportTrainingPackage(String(payload?.host || '')))
ipcMain.handle('browser-agent:record-start', async () => browserAgentService.startRecording())
ipcMain.handle('browser-agent:record-stop', async (_e, payload: { save?: boolean } = {}) =>
  browserAgentService.stopRecording(payload?.save !== false))
ipcMain.handle('browser-agent:playbooks-list', async (_e, payload: { host?: string } = {}) => {
  return { ok: true, data: browserAgentService.listPlaybooks(payload?.host ? String(payload.host) : undefined) }
})
ipcMain.handle('browser-agent:playbooks-get', async (_e, payload: { host?: string; name?: string } = {}) => {
  return { ok: true, data: browserAgentService.getPlaybook(String(payload?.host || ''), String(payload?.name || '')) }
})
ipcMain.handle('browser-agent:playbooks-approve', async (_e, payload: { host?: string; name?: string; approved?: boolean } = {}) => {
  return { ok: true, data: browserAgentService.approvePlaybook(String(payload?.host || ''), String(payload?.name || ''), !!payload?.approved) }
})
ipcMain.handle('browser-agent:playbooks-delete', async (_e, payload: { host?: string; name?: string } = {}) => {
  return { ok: true, data: browserAgentService.deletePlaybook(String(payload?.host || ''), String(payload?.name || '')) }
})
ipcMain.handle('browser-agent:pick-download-dir', async () => {
  const res = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
  return { ok: !res.canceled, path: res.canceled ? '' : (res.filePaths[0] || '') }
})
ipcMain.handle('browser-agent:import-logins', async (_e, payload: { browser?: string } = {}) => {
  const kind = payload?.browser === 'edge' ? 'edge' : 'chrome'
  return { ok: true, data: await importChromiumLogins(kind) }
})
ipcMain.handle('browser-agent:is-docked', async () => {
  return { ok: true, data: { docked: browserAgentService.isDocked() } }
})
ipcMain.handle('browser-agent:close', async () => {
  browserAgentService.close()
  return { ok: true }
})
// 多标签页管理
ipcMain.handle('browser-agent:add-tab', async (_e, payload: { url?: string } = {}) => {
  try {
    await browserAgentService.addTab(payload?.url || undefined)
    return { ok: true }
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) }
  }
})
ipcMain.handle('browser-agent:switch-tab', async (_e, payload: { id?: string } = {}) => {
  browserAgentService.switchTab(String(payload?.id || ''))
  return { ok: true }
})
ipcMain.handle('browser-agent:close-tab', async (_e, payload: { id?: string } = {}) => {
  browserAgentService.closeTab(String(payload?.id || ''))
  return { ok: true }
})
// 拖拽调整标签顺序
ipcMain.handle('browser-agent:move-tab', async (_e, payload: { id?: string; toIndex?: number } = {}) => {
  browserAgentService.moveTab(String(payload?.id || ''), Number(payload?.toIndex))
  return { ok: true }
})
// 手动回收 AI 会话产生的标签页（窗口内建能力；保留用户正在查看的标签；仅作手动入口，空闲时也会自动回收）
ipcMain.handle('browser-agent:recycle-agent-tabs', async () => {
  try {
    const closed = browserAgentService.recycleAgentTabs()
    return { ok: true, closed }
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) }
  }
})
ipcMain.handle('browser-agent:open-file', async (_e, payload: { path?: string } = {}) => {
  try {
    if (!payload?.path) return { ok: false, error: '缺少 path' }
    await browserAgentService.openFile(payload.path)
    return { ok: true }
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) }
  }
})
// 内置浏览器打开外部 URL（设置页文档链接等；已有窗口时新标签打开，无窗口时首标签直达）
ipcMain.handle('browser-agent:open-url', async (_e, payload: { url?: string } = {}) => {
  try {
    if (!payload?.url) return { ok: false, error: '缺少 url' }
    await browserAgentService.openUrl(payload.url)
    return { ok: true }
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) }
  }
})
ipcMain.handle('browser-agent:set-theme', async (_e, payload: { ui?: any } = {}) => {
  browserAgentService.setTheme(payload?.ui)
  return { ok: true }
})
ipcMain.handle('browser-agent:save-page', async (_e, payload: { mode?: string; root?: string } = {}) => {
  const mode = payload?.mode === 'full' ? 'full' : 'link'
  return browserAgentService.saveActivePage(mode, payload?.root || undefined)
})
// 页面操作「保存 Markdown 到知识库」：正文净化 + turndown 转 Markdown，落到 知识库根/subdir（默认子目录名由渲染层传入）
ipcMain.handle('browser-agent:save-markdown', async (_e, payload: { root?: string; subdir?: string; frontMatter?: boolean } = {}) => {
  return browserAgentService.saveActivePageAsMarkdown({
    root: payload?.root,
    subdir: payload?.subdir,
    frontMatter: payload?.frontMatter !== false,
  })
})
ipcMain.handle('browser-agent:devtools', async () => {
  browserAgentService.openDevTools()
  return { ok: true }
})
// 浏览器缓存：查询大小 / 清理
ipcMain.handle('browser-agent:cache-info', async () => browserAgentService.cacheInfo())
ipcMain.handle('browser-agent:clear-cache', async () => browserAgentService.clearCache())
// 收藏夹/新标签页 favicon（批量取，主进程缓存到磁盘，避免每次联网加载）
ipcMain.handle('browser-agent:favicon-batch', async (_e, payload: { hosts?: string[] } = {}) =>
  browserAgentService.faviconBatch(Array.isArray(payload?.hosts) ? payload.hosts : []))
// 文件化书签（工作区 书签/ 目录）
ipcMain.handle('browser-agent:save-bookmark', async (_e, payload: { root?: string; url?: string; title?: string } = {}) => {
  return browserAgentService.saveBookmark(String(payload?.root || ''), String(payload?.url || ''), String(payload?.title || ''))
})
ipcMain.handle('browser-agent:list-bookmarks', async (_e, payload: { root?: string } = {}) => {
  return browserAgentService.listBookmarks(String(payload?.root || ''))
})
ipcMain.handle('browser-agent:remove-bookmark', async (_e, payload: { root?: string; path?: string } = {}) => {
  return browserAgentService.removeBookmark(String(payload?.root || ''), String(payload?.path || ''))
})
ipcMain.handle('browser-agent:update-bookmark', async (_e, payload: { root?: string; path?: string; title?: string; url?: string } = {}) => {
  return browserAgentService.updateBookmark(String(payload?.root || ''), String(payload?.path || ''), String(payload?.title || ''), String(payload?.url || ''))
})
// 收藏夹整理：移动书签到其它目录 / 同目录重排 / 新建文件夹
ipcMain.handle('browser-agent:bookmark-move', async (_e, payload: { root?: string; srcPath?: string; dstDirRel?: string } = {}) => {
  return browserAgentService.moveBookmark(String(payload?.root || ''), String(payload?.srcPath || ''), String(payload?.dstDirRel || ''))
})
ipcMain.handle('browser-agent:bookmark-reorder', async (_e, payload: { root?: string; order?: string[] } = {}) => {
  return browserAgentService.reorderBookmarks(String(payload?.root || ''), Array.isArray(payload?.order) ? payload.order : [])
})
ipcMain.handle('browser-agent:bookmark-mkdir', async (_e, payload: { root?: string; name?: string } = {}) => {
  return browserAgentService.createBookmarkFolder(String(payload?.root || ''), String(payload?.name || ''))
})
// 收藏夹导入/导出（兼容浏览器导出的 Netscape 书签 HTML，如 favorites_*.html）：选文件/保存位置由系统对话框完成
ipcMain.handle('browser-agent:import-bookmarks', async (e, payload: { root?: string } = {}) => {
  const root = String(payload?.root || '')
  const win = e.sender && !e.sender.isDestroyed() ? BrowserWindow.fromWebContents(e.sender) : null
  const opts: Electron.OpenDialogOptions = {
    title: '导入浏览器书签（Netscape HTML）',
    buttonLabel: '导入',
    filters: [{ name: '书签 HTML', extensions: ['html', 'htm'] }],
    properties: ['openFile'],
  }
  const picked = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  if (picked.canceled || !picked.filePaths?.length) return { ok: false, canceled: true }
  return browserAgentService.importBookmarksFile(root, picked.filePaths[0])
})
ipcMain.handle('browser-agent:export-bookmarks', async (e, payload: { root?: string } = {}) => {
  const root = String(payload?.root || '')
  const win = e.sender && !e.sender.isDestroyed() ? BrowserWindow.fromWebContents(e.sender) : null
  const d = new Date()
  const defaultPath = `favorites_${d.getFullYear()}_${d.getMonth() + 1}_${d.getDate()}.html`
  const opts: Electron.SaveDialogOptions = {
    title: '导出收藏为浏览器书签（Netscape HTML）',
    buttonLabel: '导出',
    defaultPath,
    filters: [{ name: '书签 HTML', extensions: ['html'] }],
  }
  const picked = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
  if (picked.canceled || !picked.filePath) return { ok: false, canceled: true }
  return browserAgentService.exportBookmarksFile(root, picked.filePath)
})
// 收藏夹：删除文件夹 / 清空文件夹 / 清空全部（主进程内均有越界与“仅书签目录”安全检查）
ipcMain.handle('browser-agent:remove-bookmark-folder', async (_e, payload: { root?: string; path?: string } = {}) => {
  return browserAgentService.removeBookmarkFolder(String(payload?.root || ''), String(payload?.path || ''))
})
ipcMain.handle('browser-agent:clear-bookmark-folder', async (_e, payload: { root?: string; path?: string } = {}) => {
  return browserAgentService.clearBookmarkFolderContents(String(payload?.root || ''), String(payload?.path || ''))
})
// 收藏夹：重命名文件夹（目录改名，内部书签/子目录随之移动；主进程有越界与“仅书签目录”安全检查）
ipcMain.handle('browser-agent:bookmark-rename-folder', async (_e, payload: { root?: string; path?: string; name?: string } = {}) => {
  return browserAgentService.renameBookmarkFolder(String(payload?.root || ''), String(payload?.path || ''), String(payload?.name || ''))
})
ipcMain.handle('browser-agent:clear-bookmarks', async (_e, payload: { root?: string } = {}) => {
  return browserAgentService.clearBookmarks(String(payload?.root || ''))
})

// ===== 接管 / 暂停（P1）：用户暂停后该 Agent 会话的浏览器工具调用会被拒绝 =====
ipcMain.handle('browser-agent:pause-agent', async (_e, payload: { owner?: string } = {}) =>
  browserAgentService.pauseAgent(payload?.owner))
ipcMain.handle('browser-agent:resume-agent', async (_e, payload: { owner?: string } = {}) =>
  browserAgentService.resumeAgent(payload?.owner))
ipcMain.handle('browser-agent:handoff-agent', async (_e, payload: { owner?: string } = {}) =>
  browserAgentService.handOffAgent(payload?.owner))
// ===== 下载（P1）：列表 / 打开 / 在文件夹中显示 / 清空 =====
ipcMain.handle('browser-agent:downloads-list', async () => browserAgentService.listDownloads())
ipcMain.handle('browser-agent:download-open', async (_e, payload: { id?: string } = {}) =>
  browserAgentService.openDownload(String(payload?.id || '')))
ipcMain.handle('browser-agent:download-reveal', async (_e, payload: { id?: string } = {}) =>
  browserAgentService.showDownloadInFolder(String(payload?.id || '')))
ipcMain.handle('browser-agent:download-control', async (_e, payload: { id?: string; action?: string; path?: string } = {}) =>
  browserAgentService.controlDownload(String(payload?.id || ''), String(payload?.action || ''), payload?.path ? String(payload.path) : undefined))
ipcMain.handle('browser-agent:downloads-clear', async () => browserAgentService.clearDownloads())
// ===== 浏览历史 / 最近关闭（P1） =====
ipcMain.handle('browser-agent:history-list', async (_e, payload: { query?: string; limit?: number } = {}) =>
  browserAgentService.listHistory(String(payload?.query || ''), Number(payload?.limit) || 200))
ipcMain.handle('browser-agent:history-clear', async () => browserAgentService.clearHistory())
ipcMain.handle('browser-agent:history-remove', async (_e, payload: { id?: string } = {}) =>
  browserAgentService.removeHistory(String(payload?.id || '')))
ipcMain.handle('browser-agent:recently-closed', async () => browserAgentService.recentlyClosed())
ipcMain.handle('browser-agent:restore-closed', async (_e, payload: { id?: string } = {}) =>
  browserAgentService.restoreClosed(String(payload?.id || '')))

// ==================== 清理 userData 缓存/临时文件（设置-系统-常用操作） ====================
// 只删除 Chromium/Electron 可自动再生成的缓存目录，绝不触碰软件数据：
// 配置(Local Storage / Preferences / window-zoom.json 等)、IndexedDB / databases / WebStorage、
// AI 会话记录(session-logs / ai-sessions)、Network(cookie 等)、credentials.json 全部保留。
const USERDATA_SAFE_CACHE_DIRS = [
  'Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'blob_storage',
  'VideoDecodeStats', 'shared_proto_db', 'Service Worker', 'Dictionaries',
  'Shared Dictionary', 'Session Storage',
]
/**
 * Word 预览图片缓存目录（与 docxMediaDir() 同名）：
 * 由 Word→Markdown 转换生成，可按需重建（重开 Word 文件即重新提取），
 * 因此也纳入「清理缓存」的统计与清理范围。
 */
const DOCX_MEDIA_DIR_NAME = 'docx-media'
// 运行中被占用(EPERM/EBUSY)而删不掉的目录：写此标记文件，下次启动（无进程占用）时补清
const CACHE_CLEAN_PENDING_MARK = '.cache-clean-pending'
const cacheCleanPendingPath = () => join(app.getPath('userData'), CACHE_CLEAN_PENDING_MARK)

/** 递归统计目录占用字节数（统计失败按 0 处理） */
function dirSize(dir: string): number {
  if (!fs.existsSync(dir)) return 0
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).reduce((sum, entry) => {
      const p = join(dir, entry.name)
      if (entry.isDirectory()) return sum + dirSize(p)
      try { return sum + (fs.statSync(p).size || 0) } catch { return sum }
    }, 0)
  } catch {
    return 0
  }
}

/** 仅清理缓存目录：先让 Chromium 自清 HTTP 磁盘缓存（能删除它自己仍在占用的条目/句柄，避免 EPERM），
 *  再删除其余目录。返回释放字节数 / 成功与失败目录。
 *  includeDocxMedia：是否同时清理 Word 预览图片缓存（docx-media）。手动「清理缓存」时为 true；
 *  启动补清（针对上次被进程占用的 Chromium 目录）为 false —— 否则重启后已恢复的 Word 标签页图片会失效。
 *
 *  注意：**不在这里打日志**。Cache / Dictionaries / Shared Dictionary 被 Chromium 自己占着而删不掉
 *  在 Windows 上是常态（EPERM），逐目录 console.warn 会把启动日志刷满堆栈；失败目录由调用方汇总成一行。 */
async function cleanUserDataCache(includeDocxMedia = true): Promise<{ freed: number; removed: string[]; failed: string[] }> {
  const base = app.getPath('userData')
  const removed: string[] = []
  const failed: string[] = []
  let freed = 0
  // 先由 Chromium 清理 HTTP 缓存（Cache 目录）：它能在自身运行时安全删除占用中的条目，释放绝大部分空间
  try { await session.defaultSession.clearCache() } catch { /* ignore */ }
  const targets = includeDocxMedia ? [...USERDATA_SAFE_CACHE_DIRS, DOCX_MEDIA_DIR_NAME] : USERDATA_SAFE_CACHE_DIRS
  for (const name of targets) {
    const dir = join(base, name)
    if (!fs.existsSync(dir)) continue
    const size = dirSize(dir)
    try {
      fs.rmSync(dir, { recursive: true, force: true })
      removed.push(name)
      freed += size
    } catch {
      failed.push(name)
    }
  }
  // 重建已删除的空目录，避免个别依赖目录存在的组件异常（docx-media 下次转换时会自动重建）
  for (const name of removed) {
    try { fs.mkdirSync(join(base, name), { recursive: true }) } catch { /* ignore */ }
  }
  return { freed, removed, failed }
}

/** 全部可清理缓存目录的当前总占用（字节） */
function totalSafeCacheSize(): number {
  const base = app.getPath('userData')
  let total = 0
  for (const name of USERDATA_SAFE_CACHE_DIRS) total += dirSize(join(base, name))
  // Word 预览图片缓存同样属于可清理缓存，计入展示占用
  total += dirSize(join(base, DOCX_MEDIA_DIR_NAME))
  return total
}

// 查询可清理的缓存占用（设置页确认框/提示用）
ipcMain.handle('userdata-cache-info', () => {
  return { ok: true, bytes: totalSafeCacheSize() }
})

// 执行清理
ipcMain.handle('clean-userdata-cache', async () => {
  try {
    const before = totalSafeCacheSize()
    const res = await cleanUserDataCache()
    const after = totalSafeCacheSize()
    // 存在被占用删不掉的目录：写标记，等下次启动（无进程占用）时补清
    if (res.failed && res.failed.length) {
      try { fs.writeFileSync(cacheCleanPendingPath(), new Date().toISOString(), 'utf8') } catch { /* ignore */ }
    }
    logInfo('userdata-cache', `manual cleanup: removed ${res.removed.length}`
      + (res.failed.length ? `, locked ${res.failed.length} [${res.failed.join(', ')}] (retry at next launch)` : ''))
    return { ok: true, freed: Math.max(0, before - after), removed: res.removed, failed: res.failed }
  } catch (e: any) {
    return { ok: false, error: String(e?.message || e) }
  }
})

// 主题变化广播：主窗口切换主题后通知其他窗口跟随
ipcMain.on('notify-theme-change', (event, ui) => {
  if (!ui || typeof ui !== 'object') return
  const senderId = event.sender.id
  BrowserWindow.getAllWindows().forEach((w) => {
    if (!w.isDestroyed() && w.webContents.id !== senderId) {
      w.webContents.send('theme-changed', ui)
    }
  })
})

// 设置独立窗口写盘广播：通知其它窗口（主窗口）从 localStorage 重新同步配置。
// 仅转发来自设置窗口的消息，避免其它窗口误触发主窗口全量重载。
ipcMain.on('settings-config-changed', (event, payload) => {
  if (!settingsWin || settingsWin.isDestroyed()) return
  if (event.sender.id !== settingsWin.webContents.id) return
  const senderId = event.sender.id
  BrowserWindow.getAllWindows().forEach((w) => {
    if (!w.isDestroyed() && w.webContents.id !== senderId) {
      w.webContents.send('settings-config-changed', payload)
    }
  })
})

// 聊天记录变更广播：设置窗口（独立窗口）导入/清空聊天后，通知其它窗口（主窗口）从 localStorage 重新加载。
// 两个窗口共享同一份 ai-chats 存档，不广播的话主窗口下一次 saveChats 会把导入结果覆盖掉。
ipcMain.on('chats-changed', (event) => {
  const senderId = event.sender.id
  BrowserWindow.getAllWindows().forEach((w) => {
    if (!w.isDestroyed() && w.webContents.id !== senderId) {
      w.webContents.send('chats-changed')
    }
  })
})

// 文件内容变更广播（通道 B：任一窗口保存文件后，通知各窗口刷新预览）
// 注意：必须包含发起窗口自身——独立文件窗口在「编辑视图」保存后切回「浏览视图」时，
// 需要本窗口也收到广播才能用最新内容刷新预览；否则只有其他窗口会更新（原 bug）。
ipcMain.handle('notify-file-changed', (event, { path: filePath, content }: { path: string; content?: string }) => {
  if (!filePath) return
  BrowserWindow.getAllWindows().forEach((w) => {
    if (!w.isDestroyed()) {
      w.webContents.send('file-content-changed', { path: filePath, content })
    }
  })
})

/** 根据 webContents id 返回对应的 BrowserWindow */
function getWinBySender(senderId: number): BrowserWindow | null {
  // 优先匹配主窗口
  if (win && !win.isDestroyed()) {
    if (win.webContents.id === senderId) {
      logInfo('getWinBySender', `-> mainWindow ${senderId}`)
      return win
    }
  }
  // fallback: 按 id 遍历所有窗口
  const found = BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && w.webContents.id === senderId)
  logInfo('getWinBySender', `fallback ${senderId} ${found ? 'found' : 'null'}`)
  return found || win
}

/**
 * IPC 操作的「归属窗口」：优先发起请求的窗口，其次主窗口，最后任意存活窗口。
 *
 * 为什么发起方优先：原生对话框（选文件夹 / 保存文件）会以 parent 窗口为锚点并把它带到前台。
 * 设置独立窗口里点「打开文件夹」时，如果 parent 写成主窗口，Windows 会把主窗口抬到前面、
 * 把设置窗口压到后面——这正是「设置里打开文件夹，软件跳到主窗口」的原因。
 *
 * 旧代码还曾直接用主窗口（win!）：主窗口关闭后它就是已销毁对象，调用其 API 会抛
 * “Object has been destroyed”。能发出 IPC 说明发起方窗口一定存活，故这里保证返回存活窗口。
 */
function ipcOwnerWindow(senderId: number): BrowserWindow {
  const sender = BrowserWindow.getAllWindows()
    .find(w => !w.isDestroyed() && w.webContents.id === senderId)
  if (sender) return sender
  if (win && !win.isDestroyed()) return win
  return BrowserWindow.getAllWindows().find(w => !w.isDestroyed())!
}

ipcMain.handle('toggle-fullscreen', (event) => {
  const target = getWinBySender(event.sender.id)
  if (!target) return false
  if (target.isFullScreen()) {
    target.setFullScreen(false)
  } else {
    target.setFullScreen(true)
  }
  return target.isFullScreen()
})

ipcMain.handle('minimize-window', (event) => {
  getWinBySender(event.sender.id)?.minimize()
})

ipcMain.handle('maximize-window', (event) => {
  const target = getWinBySender(event.sender.id)
  if (!target) return
  if (target.isMaximized()) {
    target.unmaximize()
  } else {
    target.maximize()
  }
})

ipcMain.handle('close-window', (event) => {
  getWinBySender(event.sender.id)?.close()
})

// 窗口缩放：读取 / 设置 / 步进（设置页输入、Ctrl+±、Ctrl+滚轮共用）
// 读写的都是**全局**缩放：任一窗口调整后，软件内所有窗口一起变（实现见 window-zoom.ts）
ipcMain.handle('window:zoomGet', () => ({ factor: getGlobalZoom() }))

ipcMain.handle('window:zoomSet', (_event, { factor }: { factor: number }) => {
  const n = typeof factor === 'number' && isFinite(factor) ? factor : getGlobalZoom()
  return { factor: setGlobalZoom(n) }
})

ipcMain.handle('window:zoomStep', (_event, { delta }: { delta: number }) => {
  const d = typeof delta === 'number' && isFinite(delta) ? delta : 0.1
  return { factor: stepZoom(d) }
})

// ==================== 联网搜索源配置（设置页「工具 → 搜索」） ====================
// 渲染进程把设置页配置推给主进程（webSearch:set-config），web_search 工具按该配置分发搜索源；
// webSearch:test 供设置页「测试搜索」按钮直接验证当前配置是否可用（返回 success 而非 ok，避免被 IPC 信封误判）。
ipcMain.handle('webSearch:get-config', () => getWebSearchConfig())

ipcMain.handle('webSearch:set-config', (_event, cfg?: unknown) => setWebSearchConfig(cfg))

ipcMain.handle(
  'webSearch:test',
  async (_event, payload?: { query?: string; config?: unknown; provider?: string }) => {
    const query = String(payload?.query || '').trim() || 'OpenAI'
    // 携带配置时同步落库（测试的就是设置页所见配置）
    let cfg = payload && 'config' in payload ? setWebSearchConfig(payload.config) : getWebSearchConfig()
    // 指定 provider 时只测该源（设置页每张源卡片各自的「测试」按钮；与启用状态无关）
    const only = String(payload?.provider || '').trim()
    if (only) cfg = { ...cfg, providers: [only] as any, strategy: 'fallback' }
    const started = Date.now()
    try {
      const r = await runWebSearch(query, cfg)
      return {
        success: true,
        query: r.query,
        provider: r.provider,
        providers: r.providers,
        via: r.via,
        elapsedMs: r.elapsedMs,
        results: r.results,
      }
    } catch (e: any) {
      return { success: false, error: e?.message || String(e), elapsedMs: Date.now() - started }
    }
  },
)

// ==================== 本地推理服务指标（Strata /metrics） ====================
// 渲染层直接 fetch 本地服务会被 CORS 拦住，交给主进程取一次短超时快照；
// 只允许本机回环地址，避免变成任意 SSRF 出口。
ipcMain.handle('prefill:metrics', async (_event, endpoint?: unknown) => {
  const raw = String(endpoint || '').trim()
  if (!raw) return null
  try {
    const u = new URL(raw)
    if (!/^https?:$/.test(u.protocol)) return null
    const host = u.hostname.toLowerCase()
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) return null
    const res = await fetch(new URL('/metrics', u.origin), {
      signal: AbortSignal.timeout(1500),
      headers: { accept: 'application/json' },
    })
    if (!res.ok) return null
    const data: any = await res.json()
    const live = data?.live
    if (!live || typeof live !== 'object') return null
    return {
      state: String(live.state || ''),
      read: Number(live.prompt_read) || 0,
      total: Number(live.prompt_total) || 0,
      promptTokens: Number(live.prompt_tokens) || 0,
      reused: Number(live.reused) || 0,
      speed: Number(live.prefill_tok_s_mean) || 0,
    }
  } catch {
    return null
  }
})

// ==================== 网页抓取通道配置（设置页「工具 → 抓取」） ====================
// 与搜索源同一套模式：渲染进程把配置推给主进程（webFetch:set-config），web_fetch 按配置依次回退；
// webFetch:test 供设置页「测试抓取」直接验证当前通道链（返回 success 而非 ok，避免被 IPC 信封误判）。
ipcMain.handle('webFetch:get-config', () => getWebFetchConfig())

ipcMain.handle('webFetch:set-config', (_event, cfg?: unknown) => setWebFetchConfig(cfg))

ipcMain.handle(
  'webFetch:test',
  async (_event, payload?: { url?: string; config?: unknown }) => {
    const url = String(payload?.url || '').trim() || 'https://example.com'
    const cfg = payload && 'config' in payload ? setWebFetchConfig(payload.config) : getWebFetchConfig()
    const started = Date.now()
    try {
      const r = await runWebFetch(url, cfg)
      return {
        success: true,
        url: r.url,
        via: r.via,
        elapsedMs: Date.now() - started,
        chars: r.length,
        preview: r.text.slice(0, 500),
      }
    } catch (e: any) {
      return { success: false, url, error: e?.message || String(e), elapsedMs: Date.now() - started }
    }
  },
)

// ==================== 文件树（懒加载） ====================
// 这里只做通道转发：真正的读取、预算、取消与缓存都在 fs-list.ts
//（不依赖 electron，可独立跑自测；见 scripts/run-selftests.mjs 的 fsList 套件）。
//
// 背景：旧实现把整个工作区扫成一棵树再经 IPC 回传。选 D 盘这类工作区
//（本机实测 204,016 个目录 / 1,673,401 个文件）会构造上百万个节点、序列化数百 MB，
// 主进程或渲染进程直接 OOM —— 用户看到的就是「闪退」。
// 现在展开某个目录才读**一层**，内存只与「用户实际展开过的目录数」成正比。

ipcMain.handle('listDir', async (_event, dirPath, opts) => {
  try {
    return await readDirPage(dirPath, opts?.offset, opts?.limit)
  } catch (e: any) {
    return { entries: [], total: 0, truncated: false, error: String(e?.message || e) }
  }
})

// ---- 按文件名全树搜索（文件树搜索框） ----
// 只比文件名、只读目录项；三重预算（结果数 / 深度 / 时间）+ 请求序号取消：
// 用户继续输入时旧请求会在 128 个条目内自行退出，不会叠加成多个全盘扫描。
const nameSearchSeq = new Map<number, number>()
let nameSearchSeqFallback = 0

ipcMain.handle('searchNames', async (event, payload) => {
  const senderId = event.sender.id
  const requestId = Number(payload?.requestId) || 0
  const token = requestId || ++nameSearchSeqFallback
  nameSearchSeq.set(senderId, token)
  try {
    return await searchNamesWalk({
      roots: Array.isArray(payload?.roots) ? payload.roots : [],
      keyword: String(payload?.keyword || ''),
      maxResults: payload?.maxResults,
      maxDepth: payload?.maxDepth,
      budgetMs: payload?.budgetMs,
      isStale: () => nameSearchSeq.get(senderId) !== token,
    })
  } catch (e: any) {
    return { results: [], truncated: false, scanned: 0, elapsedMs: 0, error: String(e?.message || e) }
  }
})

// ==================== CollectFile 文件夹递归扫描 ====================
// 支持扩展名过滤与排除目录剪枝（避免遍历 node_modules 等大目录）
// 自然排序：数字段按数值比较（1.md < 2.md < 10.md < 100.md），非数字段按字典序比较
function naturalCompare(a: string, b: string): number {
  const re = /(\d+)|(\D+)/g
  const aParts = a.match(re) || []
  const bParts = b.match(re) || []
  const n = Math.min(aParts.length, bParts.length)
  for (let i = 0; i < n; i++) {
    const ap = aParts[i]
    const bp = bParts[i]
    const aNum = /^\d+$/.test(ap)
    const bNum = /^\d+$/.test(bp)
    if (aNum && bNum) {
      const diff = parseInt(ap, 10) - parseInt(bp, 10)
      if (diff !== 0) return diff
      // 数值相等（如 001 与 1）时按原始长度升序，保证排序稳定
      if (ap.length !== bp.length) return ap.length - bp.length
    } else {
      if (ap !== bp) return ap < bp ? -1 : 1
    }
  }
  return aParts.length - bParts.length
}

function scanFolderRecursive(
  dir: string,
  opts: { extensions: string[]; excludeDirs: string[]; excludeFiles: string[]; maxFiles: number },
  out: any[] = [],
  rootPath: string = dir
): any[] {
  // 硬上限兜底：调用方传 maxFiles=0（不限）时也不能无限扫盘
  const cap = opts.maxFiles > 0 ? Math.min(opts.maxFiles, 50000) : 50000
  if (out.length >= cap) return out
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (opts.maxFiles > 0 && out.length >= opts.maxFiles) break
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (opts.excludeDirs.includes(entry.name)) continue
      scanFolderRecursive(fullPath, opts, out, rootPath)
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase()
      if (opts.extensions.length > 0 && !opts.extensions.includes(ext)) continue
      if (opts.excludeFiles.some(p => matchesFilePattern(entry.name, p))) continue
      let size = 0
      try { size = fs.statSync(fullPath).size } catch { /* ignore */ }
      out.push({
        filePath: fullPath,
        relativePath: path.relative(rootPath, fullPath),
        fileName: entry.name,
        extension: ext,
        size
      })
    }
  }
  // 按相对路径自然排序：同目录文件聚在一起，数字文件名按数值顺序（1.md、2.md、…、10.md）
  out.sort((a, b) => naturalCompare(a.relativePath, b.relativePath))
  return out
}

function matchesFilePattern(fileName: string, pattern: string): boolean {
  if (!pattern) return false
  if (pattern.includes('*')) {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
    try {
      return new RegExp('^' + escaped + '$').test(fileName)
    } catch {
      return false
    }
  }
  return fileName === pattern
}

ipcMain.handle('scanFolder', (event, { folderPath, extensions, excludeDirs, excludeFiles, maxFiles }) => {
  try {
    if (!folderPath) return { success: false, error: '未指定文件夹路径' }
    const files = scanFolderRecursive(folderPath, {
      extensions: (extensions || []).map((e: string) => String(e).toLowerCase()),
      excludeDirs: excludeDirs || [],
      excludeFiles: excludeFiles || [],
      maxFiles: maxFiles || 0
    })
    return { success: true, files }
  } catch (error: any) {
    return { success: false, error: error.message }
  }
})

// Windows 系统保留文件/目录（根目录常见）：列出时跳过，避免无权限 stat/readdir 报错
const SYSTEM_ENTRIES = new Set([
  'system volume information', '$recycle.bin', 'dumpstack.log.tmp',
  'pagefile.sys', 'hiberfil.sys', 'swapfile.sys',
  '$windows.~bt', '$windows.~ws', '$winreagent'
])

/** 图谱 / 学习等「摊平目录树」接口的节点预算：超限即停，避免百万文件工作区把主进程撑爆 */
const FLAT_TREE_MAX_NODES = 20000

function getFiles(folderPath: string, depth: number, fileList: any[] = []): any[] {
  if (fileList.length >= FLAT_TREE_MAX_NODES) return fileList
  let files: string[]
  try {
    files = fs.readdirSync(folderPath);
  } catch {
    // 无权限读取目录（如 System Volume Information），跳过该目录
    return fileList;
  }
  depth--;

  for (const file of files) {
    if (fileList.length >= FLAT_TREE_MAX_NODES) break
    // 跳过系统保留项（根目录常见，stat/readdir 会权限报错）
    if (SYSTEM_ENTRIES.has(file.toLowerCase())) continue;
    const filePath = path.join(folderPath, file);
    let stats: fs.Stats
    try {
      stats = fs.statSync(filePath);
    } catch {
      // 权限受限条目（如 DumpStack.log.tmp）无法 stat，跳过
      continue;
    }
    if (stats.isDirectory() && depth > 0) {
      getFiles(filePath, depth, fileList);
    } else {
      const fileExtension = flowAwareExt(filePath);
      let fileData = {
        label: path.basename(filePath),
        type: stats.isDirectory() ? 'folder' : 'file',
        path: filePath,
        extension: stats.isDirectory() ? 'folder' : fileExtension,
        mtime: stats.mtimeMs,
        size: stats.size,
        // Unix 下无扩展名可执行文件（+x 权限位）标记为可执行，用于统一图标/系统打开
        executable: process.platform !== 'win32' && !stats.isDirectory() && (stats.mode & 0o111) !== 0,
        attributes: {}
      }
      try {
        fileData.attributes = getConfig(filePath)
      } catch { /* 元数据读取失败忽略 */ }
      fileList.push(fileData);
    }
  }
  return fileList;
}

async function getFilesRelation(folderPath: string, depth: number, parentIndex: number | undefined, fileList: any[] = [], relationList: any[] = []): Promise<{ fileList: any[], relationList: any[] }> {
  if (depth <= 0 || fileList.length >= FLAT_TREE_MAX_NODES) return { fileList, relationList };

  let dirents: fs.Dirent[]
  try {
    dirents = await fs.promises.readdir(folderPath, { withFileTypes: true })
  } catch {
    return { fileList, relationList } // 单个目录不可读：跳过，不影响其它目录
  }

  for (const dirent of dirents) {
    if (fileList.length >= FLAT_TREE_MAX_NODES) break
    if (FS_LIST_SKIP.has(dirent.name.toLowerCase())) continue
    const filePath = path.join(folderPath, dirent.name)
    let isDir = dirent.isDirectory()
    let stats: any = null
    try {
      if (dirent.isFile() || isDir) {
        stats = await fs.promises.stat(filePath)
      } else {
        // 符号链接等特殊类型：stat 解析（失败则跳过）
        stats = await fs.promises.stat(filePath)
        isDir = stats.isDirectory()
      }
    } catch {
      continue // 扫描期间被删 / 权限受限：跳过该条
    }

    const fileData = {
      id: fileList.length,
      label: dirent.name,
      type: isDir ? 'folder' : 'file',
      path: filePath,
      extension: isDir ? 'folder' : flowAwareExt(filePath),
      size: stats.size,
      mtime: stats.mtimeMs,
      attributes: {}
    }
    
    if (fileData.extension === '.md' || fileData.type === 'folder') {
      fileData.attributes = getConfig(filePath)
    }
    
    fileList.push(fileData)
    
    if (parentIndex !== undefined) {
      relationList.push({ source: parentIndex, target: fileData.id })
    }

    if (isDir && depth > 1) {
      await getFilesRelation(filePath, depth - 1, fileData.id, fileList, relationList)
    }
  }
  
  return { fileList, relationList }
}

function getConfig(fullPath: string): any {
  try {
    let isFolder = fs.statSync(fullPath).isDirectory()
    fullPath = isFolder ? (fullPath + "\\.README.md") : (fullPath)
    if (path.extname(fullPath) != '.md') return {}
    if (fs.existsSync(fullPath)) {
      // 只读文件头部（YAML frontmatter 位于文件开头），避免整文件读取的开销
      const fd = fs.openSync(fullPath, 'r')
      let fileContent = ''
      try {
        const buf = Buffer.alloc(8192)
        const bytes = fs.readSync(fd, asUint8(buf), 0, buf.length, 0)
        fileContent = buf.toString('utf8', 0, bytes)
      } finally {
        fs.closeSync(fd)
      }
      const matches = fileContent.match(/^---\r?\n([\s\S]+?)\r?\n---/)
      if (matches && matches.length > 1) {
        const yamlHeader = matches[1]
        try {
          const headerObj = yaml.load(yamlHeader)
          return headerObj
        } catch (error) {
          console.error('Failed to parse YAML header:', error)
          return {}
        }
      } else {
        return {}
      }
    } else {
      return {}
    }
  } catch (error) {
    console.error('An error occurred while trying to load the js-yaml module:', error);
    return {}
  }
}

ipcMain.handle('getConfig', (event, path) => {
  if (path) {
    return getConfig(path)
  }
})

ipcMain.handle('saveFileMetadata', async (event, filePath, metadata) => {
  try {
    if (!filePath || path.extname(filePath) !== '.md') return false
    if (!fs.existsSync(filePath)) return false

    const fileContent = fs.readFileSync(filePath, 'utf8')
    const matches = fileContent.match(/^---\r?\n([\s\S]+?)\r?\n---\r?\n?/)
    const rest = matches ? fileContent.slice(matches[0].length) : (matches === null ? fileContent : '')

    const yamlStr = yaml.dump(metadata || {})
    const newContent = `---\n${yamlStr}---\n${rest}`

    fs.writeFileSync(filePath, newContent, 'utf8')
    // 写 frontmatter 也是「自己改的」：不应在浏览视图弹「文件已修改」
    markSelfWrite(filePath)
    return true
  } catch (error) {
    console.error('保存文件元数据失败:', error)
    return false
  }
})

ipcMain.handle('getFiles', (event, folderPath, n) => {
  if (folderPath) {
    const files = getFiles(folderPath, n, [])
    return files
  }
})

ipcMain.handle('getFilesRelation', async (event, folderPath, n) => {
  if (folderPath) {
    const { fileList, relationList } = await getFilesRelation(folderPath, n, undefined)
    return { fileList, relationList }
  }
})

ipcMain.handle('selectFile', async (event, payload) => {
  const { filters, properties } = (payload && typeof payload === 'object') ? payload as any : {} as any
  // 用「发起请求的窗口」作为父窗口：此前一律用主窗口 win，
  // 导致子窗口（FileWindow）发起的选择框会把主窗口变成模态禁用状态
  // （Windows 上点击被禁用的窗口会响系统提示音、且要等对话框销毁后才恢复）
  const parent = BrowserWindow.fromWebContents(event.sender) || win
  const opts: Electron.OpenDialogOptions = {
    properties: properties || ['openFile'],
    ...(filters ? { filters } : {})
  }
  const result = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts)

  if (!result.canceled) {
    return result.filePaths[0];
  } else {
    return null;
  }
});

// 多选文件对话框（返回全部选中路径；selectFile 只回第一个，合并 PDF 这类多文件场景用这个）
ipcMain.handle('selectFiles', async (event, payload) => {
  const { filters, properties } = (payload && typeof payload === 'object') ? payload as any : {} as any
  const parent = BrowserWindow.fromWebContents(event.sender) || win
  const props: string[] = Array.isArray(properties) ? [...properties] : ['openFile']
  if (!props.includes('multiSelections')) props.push('multiSelections')
  const opts: Electron.OpenDialogOptions = {
    properties: props as Electron.OpenDialogOptions['properties'],
    ...(filters ? { filters } : {})
  }
  const result = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts)
  return result.canceled ? [] : result.filePaths
});

// 保存文件对话框（导出场景，如 Agent 预设 .agent 文件、Word 导出选保存位置）
ipcMain.handle('saveFileDialog', async (event, payload) => {
  const { defaultPath, filters } = payload || {}
  // 用发起请求的窗口作为父窗口：否则子窗口（FileWindow）里发起会挂到主窗口上
  const parent = BrowserWindow.fromWebContents(event.sender) || win
  const opts: Electron.SaveDialogOptions = {
    defaultPath: defaultPath || 'export.agent',
    filters: filters || [
      { name: 'Agent Preset', extensions: ['agent'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  }
  const result = parent ? await dialog.showSaveDialog(parent, opts) : await dialog.showSaveDialog(opts)
  if (!result.canceled && result.filePath) {
    return result.filePath
  }
  return null
})

/**
 * 导出 .docx（Word）：渲染层把已生成的字节（base64）与目标路径交给主进程直写。
 * - targetPath 非绝对路径（只有文件名）时落到系统下载目录；
 * - overwrite=false（默认）时重名自动追加 (1)，避免静默覆盖；
 * 返回 { ok, path }，path 为实际落盘路径（用于提示用户存到哪里）。
 */
ipcMain.handle('exportDocx', async (_event, payload) => {
  const { base64, targetPath, overwrite } = payload || {}
  if (typeof base64 !== 'string' || !base64) return { ok: false, error: '缺少导出内容' }
  try {
    const raw = String(targetPath || '').trim() || 'document.docx'
    const target = path.isAbsolute(raw) ? raw : path.join(app.getPath('downloads'), raw)
    const finalPath = overwrite ? target : uniqueFilePath(target)
    writeExportFile(finalPath, undefined, base64)
    logInfo('export-docx', `saved: ${finalPath}`)
    return { ok: true, path: finalPath }
  } catch (error: any) {
    console.error('[export-docx] 写盘失败', error)
    return { ok: false, error: String(error?.message || error) }
  }
})

ipcMain.handle('openFolderDialog', async (event) => {
  const result = await dialog.showOpenDialog(ipcOwnerWindow(event.sender.id), {
    properties: ['openDirectory']
  });

  if (!result.canceled) {
    return result.filePaths[0];
  } else {
    return null;
  }
});

// ====== 大表格后台解析（worker_threads，避免阻塞主进程导致白屏） ======
// 同一路径可能被并发读取（例如实例首次激活时 onMounted/onActivated 各触发一次恢复，
// 或两个窗口打开同一任务）：
//   · tableParseInFlight —— 同一路径正在解析时复用同一个 Promise，避免重复解析整张表；
//   · refs 引用计数 —— 只有最后一个读者调用 done 时才释放，避免「先结束的读者把后一个读者的缓存删掉」。
const tableParseCache = new Map<string, { rows: any[][]; total: number; refs: number; usedAt: number }>()
const tableParseInFlight = new Map<string, Promise<any[][]>>()
/** 引用计数不为 0 也不该长期滞留（读者崩溃/刷新时兜底清理）：闲置超过该时长即释放 */
const TABLE_PARSE_IDLE_MS = 10 * 60 * 1000

function releaseIdleTableParseCache() {
  const now = Date.now()
  for (const [k, v] of tableParseCache) {
    if (now - v.usedAt > TABLE_PARSE_IDLE_MS) tableParseCache.delete(k)
  }
}

// xlsx 入口绝对路径：dev 指向 node_modules/xlsx/xlsx.js；打包后指向 app.asar/node_modules/xlsx/xlsx.js。
// worker eval 的 require 基于进程工作目录解析，找不到 asar 内的 xlsx，必须用绝对路径加载。
const nodeRequire = createRequire(import.meta.url)
const XLSX_ENTRY = nodeRequire.resolve('xlsx')

function parseTableInWorker(filePath: string): Promise<any[][]> {
  return new Promise((resolve, reject) => {
    const workerCode = `
      const { parentPort, workerData } = require('worker_threads');
      const xlsx = require(workerData.xlsxPath);
      const fs = require('fs');
      const path = require('path');
      try {
        const filePath = workerData.filePath;
        const ext = path.extname(filePath).toLowerCase();
        let rows;
        if (ext === '.csv' || ext === '.txt') {
          const text = fs.readFileSync(filePath, 'utf-8');
          const wb = xlsx.read(text, { type: 'string' });
          rows = xlsx.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });
        } else {
          const wb = xlsx.readFile(filePath);
          rows = xlsx.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });
        }
        parentPort.postMessage({ ok: true, rows });
      } catch (e) {
        parentPort.postMessage({ ok: false, error: String((e && e.message) || e) });
      }
    `;
    const worker = new Worker(workerCode, { eval: true, workerData: { filePath, xlsxPath: XLSX_ENTRY } });
    let settled = false;
    const finish = (fn: () => void) => { if (!settled) { settled = true; fn() } };
    worker.once('message', (msg: any) => {
      worker.terminate();
      if (msg && msg.ok) finish(() => resolve(msg.rows))
      else finish(() => reject(new Error(msg?.error || '表格解析失败')));
    });
    worker.once('error', (e) => { worker.terminate(); finish(() => reject(e)) });
    worker.once('exit', (code) => { finish(() => { if (code !== 0) reject(new Error('表格解析线程异常退出: ' + code)) }) });
  });
}

// 开始解析：后台线程解析整个表格并缓存，返回总行数（同一路径并发调用共享一次解析）
ipcMain.handle('parseTableFile:start', async (event, filePath: string) => {
  try {
    releaseIdleTableParseCache()
    let parsing = tableParseInFlight.get(filePath)
    if (!parsing) {
      parsing = parseTableInWorker(filePath).finally(() => tableParseInFlight.delete(filePath))
      tableParseInFlight.set(filePath, parsing)
    }
    const rows = await parsing
    const exist = tableParseCache.get(filePath)
    if (exist) {
      exist.refs += 1
      exist.usedAt = Date.now()
    } else {
      tableParseCache.set(filePath, { rows, total: rows.length, refs: 1, usedAt: Date.now() })
    }
    return { success: true, total: rows.length };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
});

// 分批取解析结果（避免超大 JSON 一次性过 IPC 内存翻倍）
ipcMain.handle('parseTableFile:chunk', async (event, filePath: string, offset: number, limit: number) => {
  const entry = tableParseCache.get(filePath);
  if (!entry) return { success: false, error: '表格解析缓存不存在（可能已被释放）' };
  entry.usedAt = Date.now()
  const rows = entry.rows.slice(offset, offset + limit);
  return { success: true, rows };
});

// 解析完成，释放缓存：引用计数归零才真正释放（并发读者互不影响）
ipcMain.handle('parseTableFile:done', async (event, filePath: string) => {
  const entry = tableParseCache.get(filePath);
  if (entry) {
    entry.refs -= 1;
    entry.usedAt = Date.now();
    if (entry.refs <= 0) tableParseCache.delete(filePath);
  }
  return { success: true };
});

// 保存任务状态文件 (.task)
ipcMain.handle('saveTaskFile', async (event, content: string) => {
  const result = await dialog.showSaveDialog(ipcOwnerWindow(event.sender.id), {
    title: '保存任务状态',
    defaultPath: `task_${new Date().toISOString().slice(0, 10)}.task`,
    filters: [{ name: '任务文件', extensions: ['task'] }]
  });

  if (!result.canceled && result.filePath) {
    try {
      await fs.promises.writeFile(result.filePath, content, 'utf-8');
      return { success: true, path: result.filePath };
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  }
  return { success: false, error: '用户取消' };
});

// 读取任务状态文件 (.task)
ipcMain.handle('loadTaskFile', async (event) => {
  const result = await dialog.showOpenDialog(ipcOwnerWindow(event.sender.id), {
    title: '读取任务状态',
    properties: ['openFile'],
    filters: [{ name: '任务文件', extensions: ['task'] }]
  });

  if (!result.canceled && result.filePaths.length > 0) {
    try {
      const content = fs.readFileSync(result.filePaths[0], 'utf-8');
      return { success: true, content, path: result.filePaths[0] };
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  }
  return { success: false, error: '用户取消' };
});

// 读取指定路径的任务状态文件 (.task)：供「知识管理双击 .task → 跳转对应脚手架并加载」使用（不弹对话框）
// maxBytes 传入时只读文件开头片段（用于识别任务所属脚手架，避免把上百 MB 的任务文件整体读进渲染层）
ipcMain.handle('readTaskFile', async (event, filePath: string, maxBytes?: number) => {
  try {
    if (maxBytes && maxBytes > 0) {
      const handle = await fs.promises.open(filePath, 'r');
      try {
        const buf = Buffer.alloc(maxBytes);
        const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
        return { success: true, content: buf.subarray(0, bytesRead).toString('utf-8'), path: filePath, partial: true };
      } finally {
        await handle.close();
      }
    }
    const content = await fs.promises.readFile(filePath, 'utf-8');
    return { success: true, content, path: filePath };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
});

// ===== 实例关联任务文件（Agent脚手架多开） =====
// 默认落点：userData/tasks（不受工作区/网盘影响，始终可写；路径可在导航栏 tooltip 查看）
const defaultTaskFilesDir = () => path.join(app.getPath('userData'), 'tasks')

// 写入指定路径的任务文件（覆盖写，目录不存在则创建）：供「实例关联文件」保存使用（不弹对话框）
ipcMain.handle('writeTaskFile', async (event, filePath: string, content: string) => {
  try {
    if (!filePath) throw new Error('缺少任务文件路径');
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(filePath, content, 'utf-8');
    return { success: true, path: filePath };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
});

// 新建实例时立即创建任务文件：返回唯一路径（同名自动追加 -2 / -3 序号），保证「一实例一文件」
ipcMain.handle('createTaskFile', async (event, opts: { baseName?: string; dir?: string; content?: string }) => {
  try {
    const dir = opts?.dir || defaultTaskFilesDir();
    await fs.promises.mkdir(dir, { recursive: true });
    // 文件名清洗：去掉 Windows 非法字符，限长
    const raw = String(opts?.baseName || 'task').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim() || 'task';
    const base = raw.slice(0, 60);
    let filePath = path.join(dir, `${base}.task`);
    let n = 2;
    while (true) {
      try {
        await fs.promises.access(filePath);
        filePath = path.join(dir, `${base}-${n++}.task`);
      } catch { break; } // 不存在 → 可用
    }
    await fs.promises.writeFile(filePath, opts?.content ?? '', 'utf-8');
    return { success: true, path: filePath };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
});

// 批量查询任务文件状态（供导航栏 L0 显示大小/修改时间/缺失标记；不读内容，成本极低）
ipcMain.handle('statTaskFiles', async (event, paths: string[]) => {
  const out: { path: string; exists: boolean; size?: number; mtime?: number }[] = [];
  for (const p of Array.isArray(paths) ? paths : []) {
    try {
      const st = await fs.promises.stat(p);
      out.push({ path: p, exists: st.isFile(), size: st.size, mtime: st.mtimeMs });
    } catch {
      out.push({ path: p, exists: false });
    }
  }
  return out;
});

// 定时自动保存任务快照：写到参考任务文件（referencePath）所在目录，文件名附加保存时间，不弹对话框
ipcMain.handle('saveTaskFileAuto', async (event, referencePath: string, content: string) => {
  try {
    if (!referencePath) throw new Error('缺少参考任务路径');
    const dir = path.dirname(referencePath);
    const base = path.basename(referencePath, path.extname(referencePath));
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
    const filePath = path.join(dir, `${base}_${stamp}.task`);
    await fs.promises.writeFile(filePath, content, 'utf-8');
    return { success: true, path: filePath };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
});

// 导出 PDF：隐藏窗口渲染 HTML → printToPDF → 保存
// landscape：幻灯片导出要横向纸张；不传 = 保持原来的竖版（md_read 等调用方不受影响）
// outline：Markdown 标题列表；传入时给 PDF 补书签（目录），让 PDF 阅读器（含本软件的 PdfViewer）能显示目录
ipcMain.handle('exportPdf', async (event, { html, title, landscape, outline }: { html: string; title: string; landscape?: boolean; outline?: { title: string; level: number }[] }) => {
  const result = await dialog.showSaveDialog(ipcOwnerWindow(event.sender.id), {
    title: '导出 PDF',
    defaultPath: `${title || '文档'}.pdf`,
    filters: [{ name: 'PDF 文档', extensions: ['pdf'] }]
  })
  if (result.canceled || !result.filePath) {
    return { success: false, error: '用户取消' }
  }
  let pdfWin: BrowserWindow | null = null
  const tmpFile = path.join(app.getPath('temp'), `pdf-export-${Date.now()}.html`)
  try {
    fs.writeFileSync(tmpFile, html, 'utf-8')
    pdfWin = new BrowserWindow({
      show: false,
      width: 900,
      height: 1200,
      // ⚠️ 必须用独立 partition：本窗口加载的是 file:// 临时文件，与应用窗口同源，
      // 共用会话时会共享「同源缩放」（应用设了 150% 它也会变 150%，导致 printToPDF 变形；
      // 而把它压回 100% 又会把应用窗口的缩放一起拉回去）。
      webPreferences: { offscreen: true, partition: 'pdf-export' }
    })
    // 内部导出窗口：不参与全局缩放
    excludeFromAppZoom(pdfWin)
    await pdfWin.loadFile(tmpFile)
    const pdfData = await pdfWin.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      ...(landscape === true ? { landscape: true } : {})
    })
    pdfWin.destroy()
    pdfWin = null
    try { fs.unlinkSync(tmpFile) } catch { /* ignore */ }
    // Markdown 导出带标题时补 PDF 书签（目录）；目录失败不影响导出结果，照常写原始 PDF
    let outBytes = asUint8(pdfData)
    let toc = false
    if (Array.isArray(outline) && outline.length) {
      try {
        const { addPdfOutline } = await import('./pdf-outline')
        const withToc = await addPdfOutline(new Uint8Array(pdfData), outline)
        if (withToc) { outBytes = withToc; toc = true }
      } catch (err) {
        console.warn('[exportPdf] 目录生成失败（PDF 照常导出）:', err)
      }
    }
    fs.writeFileSync(result.filePath, asNodeBytes(outBytes))
    return { success: true, path: result.filePath, toc }
  } catch (error: any) {
    console.error('导出 PDF 失败:', error)
    if (pdfWin && !pdfWin.isDestroyed()) pdfWin.destroy()
    try { fs.unlinkSync(tmpFile) } catch { /* ignore */ }
    return { success: false, error: error.message }
  }
})

// 导出「原文 + 译文叠加层」PDF：先打印透明底的译文层，再用 pdf-lib 逐页叠到原 PDF 上。
// 这样原 PDF 的页面尺寸、图片与矢量内容都原样保留，译文是矢量文字（可搜索 / 可复制），
// 文件也不会因为逐页截图而膨胀。调用方（PdfViewer 全文翻译）会保证叠加层页数 = 原 PDF 页数。
//
// 兼容模式（imageBased=true）：加密 / xref 损坏的 PDF 无法被 pdf-lib 解析（典型报错
// “Expected instance of PDFDict, but got instance of undefined”），这时调用方会在 html 里
// 内联「原页面截图 + 译文块」，宿主直接打印保存，完全不碰 pdf-lib。
ipcMain.handle('exportPdfOverlay', async (event, payload: {
  html: string
  title: string
  defaultPath?: string
  pdfPath?: string
  pdfBase64?: string
  imageBased?: boolean
}) => {
  const html = String(payload?.html || '')
  if (!html) return { success: false, error: '缺少译文叠加层内容' }
  const imageBased = payload?.imageBased === true
  let stage = '读取原 PDF'
  let doc: any = null
  let PDFDocumentClass: any = null
  try {
    if (!imageBased) {
      let src: Buffer | null = null
      if (payload?.pdfPath) src = fs.readFileSync(payload.pdfPath)
      else if (payload?.pdfBase64) src = Buffer.from(String(payload.pdfBase64), 'base64')
      if (!src || !src.length) return { success: false, error: '缺少原始 PDF 数据' }

      stage = '加载原 PDF'
      PDFDocumentClass = (await import('pdf-lib')).PDFDocument
      try {
        doc = await PDFDocumentClass.load(asUint8(src), { ignoreEncryption: true, updateMetadata: false })
        // 页树解析是懒加载的：这里主动触发一次，坏 xref / 加密对象会在此暴露
        doc.getPageCount()
      } catch (error: any) {
        console.error('[exportPdfOverlay] 原 PDF 无法用 pdf-lib 解析，改走兼容模式:', error)
        return {
          success: false,
          code: 'pdf-lib-unreadable',
          error: `原 PDF 无法用 pdf-lib 解析：${String(error?.message || error)}`,
        }
      }
    }

    const result = await dialog.showSaveDialog(ipcOwnerWindow(event.sender.id), {
      title: '导出 PDF',
      defaultPath: String(payload?.defaultPath || `${payload?.title || '文档'}.pdf`),
      filters: [{ name: 'PDF 文档', extensions: ['pdf'] }]
    })
    if (result.canceled || !result.filePath) {
      return { success: false, error: '用户取消' }
    }

    if (imageBased) {
      stage = '生成兼容模式 PDF'
      const pdfData = await withPrintWindow(html, (wc) =>
        wc.printToPDF({ printBackground: true, preferCSSPageSize: true }),
      )
      stage = '写入 PDF'
      fs.writeFileSync(result.filePath, asNodeBytes(asUint8(pdfData)))
      return { success: true, path: result.filePath }
    }

    stage = '生成译文叠加层'
    // 叠加层用 CSS 的 @page 尺寸打印（preferCSSPageSize），页面尺寸与页面坐标都沿用 PDF 原始尺寸
    const overlayBytes = await withPrintWindow(html, (wc) =>
      wc.printToPDF({ printBackground: true, preferCSSPageSize: true }),
    )
    const overlay = await PDFDocumentClass.load(asUint8(overlayBytes), { ignoreEncryption: true })
    if (overlay.getPageCount() !== doc.getPageCount()) {
      return {
        success: false,
        error: `译文叠加层页数与原 PDF 不一致（${overlay.getPageCount()}/${doc.getPageCount()}）`,
      }
    }
    stage = '合并译文层'
    // 直接复用已加载的原文档（而不是 copyPages 到新文档），以保留书签 / 链接等原有结构
    for (let i = 0; i < doc.getPageCount(); i++) {
      const page = doc.getPage(i)
      const size = page.getSize()
      const embedded = await doc.embedPage(overlay.getPage(i))
      page.drawPage(embedded, { x: 0, y: 0, width: size.width, height: size.height })
    }
    stage = '写入 PDF'
    // 不更新表单字段外观：这份 PDF 只做叠加，不该动原有表单；同时绕开 pdf-lib 对
    // 某些缺字段的 AcroForm 做 appearance 更新时的异常（典型报错 Expected instance of PDFDict）
    fs.writeFileSync(result.filePath, asNodeBytes(await doc.save({ updateFieldAppearances: false })))
    return { success: true, path: result.filePath, pages: doc.getPageCount() }
  } catch (error: any) {
    console.error(`[exportPdfOverlay] ${stage}失败:`, error)
    return { success: false, error: `${stage}失败：${String(error?.message || error)}` }
  }
})

// ==================== 导出 Excel ====================
/** Excel 单元格最长字符数（xlsx 规范上限；超长会被 SheetJS 直接报错，导致整个导出失败） */
const MAX_EXCEL_CELL_CHARS = 32767
/**
 * 单元格清洗（与渲染层同一套规则，兜底其它调用方）：去 XML 非法控制字符 + 截到 Excel 单元格上限。
 * 超长单元格会让 xlsx 直接报 “Text length must not exceed 32767 characters”，导致整份导出失败。
 */
const sanitizeExcelCell = (v: any): string => {
  if (v === null || v === undefined) return ''
  let s = typeof v === 'string' ? v : (typeof v === 'object' ? JSON.stringify(v) : String(v))
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
  if (s.length > MAX_EXCEL_CELL_CHARS) {
    const mark = '…（内容超长，已在导出时截断）'
    s = s.slice(0, MAX_EXCEL_CELL_CHARS - mark.length) + mark
  }
  return s
}
const sanitizeExcelRows = (data: Record<string, any>[]): Record<string, string>[] =>
  (data || []).map((row) => {
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(row || {})) out[k] = sanitizeExcelCell(v)
    return out
  })

/** 一次性导出（小数据 / 旧调用方）：选路径 → 建表 → 落盘 */
ipcMain.handle('exportExcel', async (event, { data, filename }: { data: Record<string, any>[]; filename: string }) => {
  const result = await dialog.showSaveDialog(ipcOwnerWindow(event.sender.id), {
    title: '导出数据',
    defaultPath: `${filename}.xlsx`,
    filters: [{ name: 'Excel 文件', extensions: ['xlsx'] }]
  });

  if (!result.canceled && result.filePath) {
    try {
      const workbook = xlsx.utils.book_new()
      const worksheet = xlsx.utils.json_to_sheet(sanitizeExcelRows(data))
      xlsx.utils.book_append_sheet(workbook, worksheet, 'Sheet1')
      xlsx.writeFile(workbook, result.filePath)
      return { success: true, path: result.filePath }
    } catch (error: any) {
      return { success: false, error: error.message }
    }
  }
  return { success: false, error: '用户取消' }
});

/**
 * 分片式导出（大表格导出时渲染层逐片发过来，主进程逐片追加到同一张工作表）：
 * - 渲染层每片几千行，片间让出事件循环 → 界面不卡、还能显示进度；
 * - 主进程不再一次性 json_to_sheet 几十万行（那是导出卡顿的主因），改为每片 sheet_add_json 追加；
 * - 最后 exportExcel:done 一次性落盘。
 */
type ExcelExportSession = { filePath: string; header: string[]; ws: any | null; count: number }
let excelExportSession: ExcelExportSession | null = null

ipcMain.handle('exportExcel:start', async (event, { filename, header }: { filename: string; header?: string[] }) => {
  excelExportSession = null
  const result = await dialog.showSaveDialog(ipcOwnerWindow(event.sender.id), {
    title: '导出数据',
    defaultPath: `${filename}.xlsx`,
    filters: [{ name: 'Excel 文件', extensions: ['xlsx'] }]
  })
  if (result.canceled || !result.filePath) return { success: false, error: '用户取消' }
  excelExportSession = { filePath: result.filePath, header: Array.isArray(header) ? header.map(h => String(h)) : [], ws: null, count: 0 }
  return { success: true, path: result.filePath }
})

ipcMain.handle('exportExcel:chunk', async (_event, { rows, header }: { rows: Record<string, any>[]; header?: string[] }) => {
  const session = excelExportSession
  if (!session) return { success: false, error: '导出会话已结束' }
  try {
    const safe = sanitizeExcelRows(rows)
    if (Array.isArray(header) && header.length) session.header = header.map(h => String(h))
    const opts: any = session.header.length ? { header: session.header } : {}
    if (!session.ws) {
      session.ws = xlsx.utils.json_to_sheet(safe, opts)
    } else if (safe.length) {
      // origin: -1 = 追加到已有内容之后（表头已由第一片写入）
      xlsx.utils.sheet_add_json(session.ws, safe, { ...opts, skipHeader: true, origin: -1 })
    }
    session.count += safe.length
    return { success: true, count: session.count }
  } catch (error: any) {
    excelExportSession = null
    return { success: false, error: error.message }
  }
})

ipcMain.handle('exportExcel:done', async () => {
  const session = excelExportSession
  excelExportSession = null
  if (!session) return { success: false, error: '导出会话已结束' }
  try {
    const workbook = xlsx.utils.book_new()
    const worksheet = session.ws || xlsx.utils.json_to_sheet([], session.header.length ? { header: session.header } : {})
    xlsx.utils.book_append_sheet(workbook, worksheet, 'Sheet1')
    xlsx.writeFile(workbook, session.filePath)
    return { success: true, path: session.filePath, rows: session.count }
  } catch (error: any) {
    return { success: false, error: error.message }
  }
})

/** 中止导出：丢掉会话（不写文件、不留半成品） */
ipcMain.handle('exportExcel:abort', async () => {
  excelExportSession = null
  return { success: true }
})


async function readPdf(filePath: string): Promise<string> {
  const fileBuffer = fs.readFileSync(filePath)
  const uint8 = new Uint8Array(fileBuffer)
  const loadingTask = PDFJS.getDocument({ data: uint8 })
  const pdfDocument = await loadingTask.promise
  const pageCount = pdfDocument.numPages;
  let textContent = '';

  for (let i = 1; i <= pageCount; i++) {
    const page = await pdfDocument.getPage(i);
    const content = await page.getTextContent();
    const strings = (content as { items: { str: string }[] }).items.map(item => item.str);
    textContent += strings.join(' ');
  }
  return textContent;
}

// 单独提取 Word 文档中的图片（不参与文字转 Markdown，供独立调用，例如需要单独保存/展示图片时使用）
async function extractWordImages(filePath: string): Promise<{
  images: { index: number; alt: string; contentType: string; base64: string }[]
}> {
  const images: { index: number; alt: string; contentType: string; base64: string }[] = []
  // 注意：convertImage 必须作为 convertToHtml 的第二个参数（options），写在 input 里会被 mammoth 忽略
  await mammoth.convertToHtml({ path: filePath }, {
    convertImage: (mammoth.images as any).imgElement(async (image: any) => {
      const base64 = await image.read('base64')
      images.push({
        index: images.length,
        alt: image.altText || '',
        contentType: image.contentType || 'image/png',
        base64
      })
      return { src: `data:${image.contentType || 'image/png'};base64,${base64}` }
    })
  } as any)
  return { images }
}

function convertToMarkdown(data: any[]): string {
  let markdown = '';
  const headers = data[0];
  markdown += '| ' + headers.join(' | ') + ' |\n';
  markdown += '| ' + headers.map(() => '---').join(' | ') + ' |\n';
  for (let i = 1; i < data.length; i++) {
    markdown += '| ' + data[i].join(' | ') + ' |\n';
  }
  return markdown;
}

// ==================== CSV → Markdown 表格 ====================
// 兼容带引号的字段（内含逗号/换行、转义引号 ""）、CRLF 行尾、BOM，
// 以及中文 Windows 常见的 GBK/GB2312 编码（Excel 导出 CSV 默认编码）。
// 单元格中的竖线转义为 \|，单元格内换行折叠为空格，保证生成的 Markdown 表格始终结构完整。
/** 文本文件解码：BOM → UTF-8 → GBK 回退。Windows 中文环境常见 GBK 文本。 */
function decodeTextBuffer(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return new TextDecoder('utf-8').decode(asUint8(buf.subarray(3)))
  }
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    return new TextDecoder('utf-16le').decode(asUint8(buf.subarray(2)))
  }
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    return new TextDecoder('utf-16be').decode(asUint8(buf.subarray(2)))
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(asUint8(buf))
  } catch {
    return new TextDecoder('gbk').decode(asUint8(buf))
  }
}

function readTextFileDecoded(filePath: string): string {
  return decodeTextBuffer(fs.readFileSync(filePath))
}

function decodeCsvBuffer(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return new TextDecoder('utf-8').decode(asUint8(buf.subarray(3))); // 去 UTF-8 BOM
  }
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    return new TextDecoder('utf-16le').decode(asUint8(buf.subarray(2))); // UTF-16LE BOM
  }
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    return new TextDecoder('utf-16be').decode(asUint8(buf.subarray(2))); // UTF-16BE BOM
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(asUint8(buf));
  } catch {
    // UTF-8 解码失败 → 回退 GBK（Windows 中文环境 Excel 导出的 CSV 常见编码）
    return new TextDecoder('gbk').decode(asUint8(buf));
  }
}

// 状态机式 CSV 解析：正确处理引号包裹的字段（含逗号、转义引号 ""、内嵌换行）、CRLF
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; } // 转义引号 "" → "
        else { inQuotes = false; i++; }
      } else {
        field += ch;
        i++;
      }
    } else if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i++;
    } else if (ch === ',') {
      row.push(field);
      field = '';
      i++;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++; // CRLF 视为一个换行
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
      i++;
    } else {
      field += ch;
      i++;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function csvToMarkdown(rows: string[][]): string {
  // 过滤全空行（含仅有空单元格的行）
  const dataRows = rows.filter(r => r.some(c => String(c).trim() !== ''));
  if (dataRows.length === 0) return '';
  const cleanCell = (c: string): string => {
    let s = String(c ?? '')
      .replace(/\r\n|\r|\n/g, ' ')   // 单元格内换行（CRLF/LF/CR）折叠为空格（Markdown 行内不允许换行）
      .replace(/[ \t]+/g, ' ')
      .trim();
    return s.replace(/\|/g, '\\|'); // 竖线转义，避免破坏表格结构
  };
  const colCount = Math.max(...dataRows.map(r => r.length));
  let md = '| ' + dataRows[0].map((_, i) => cleanCell(dataRows[0][i] ?? '')).join(' | ') + ' |\n';
  md += '|' + Array.from({ length: colCount }, () => '---').join('|') + '|\n';
  for (let i = 1; i < dataRows.length; i++) {
    const row = dataRows[i];
    const cells = Array.from({ length: colCount }, (_, j) => cleanCell(row[j] ?? ''));
    md += '| ' + cells.join(' | ') + ' |\n';
  }
  return md;
}

async function createFile(directoryPath: string, fileName: string): Promise<string | null> {
  try {
    if (!fs.existsSync(directoryPath)) {
      throw new Error(`目录 ${directoryPath} 不存在`);
    }

    const filePath = path.join(directoryPath, fileName);

    if (fs.existsSync(filePath)) {
      throw new Error(`文件 ${filePath} 已存在`);
    }

    fs.writeFileSync(filePath, '');
    return filePath;
  } catch (error) {
    console.error('创建文件失败:', error);
    return null;
  }
}

ipcMain.handle('createFile', async (event, directoryPath: string, fileName: string) => {
  return await createFile(directoryPath, fileName);
});

ipcMain.handle('createFolder', async (event, directoryPath: string, folderName: string) => {
  try {
    if (!fs.existsSync(directoryPath)) return null;
    const folderPath = path.join(directoryPath, folderName);
    if (fs.existsSync(folderPath)) return null;
    fs.mkdirSync(folderPath);
    return folderPath;
  } catch (error) {
    console.error('创建文件夹失败:', error);
    return null;
  }
});

// ==================== 文件复制 ====================

ipcMain.handle('copyFile', async (event, sourcePath: string, targetDir: string) => {
  try {
    if (!fs.existsSync(sourcePath)) {
      return { success: false, error: '源文件不存在' };
    }
    if (!fs.existsSync(targetDir)) {
      return { success: false, error: '目标文件夹不存在' };
    }

    const stats = fs.statSync(sourcePath);
    const baseName = path.basename(sourcePath);
    const ext = path.extname(baseName);
    const nameWithoutExt = path.basename(baseName, ext);

    // 生成不重复的目标路径
    let targetPath = path.join(targetDir, baseName);
    let counter = 1;
    while (fs.existsSync(targetPath)) {
      targetPath = path.join(targetDir, `${nameWithoutExt}_副本${counter}${ext}`);
      counter++;
    }

    if (stats.isDirectory()) {
      fs.cpSync(sourcePath, targetPath, { recursive: true });
    } else {
      fs.copyFileSync(sourcePath, targetPath);
    }
    return { success: true, newPath: targetPath };
  } catch (error: any) {
    console.error('复制文件失败:', error);
    return { success: false, error: error.message };
  }
});

// 取单个路径信息：用异步 stat —— 同步 stat 遇到离线网络盘 / 休眠外置盘会把主进程
//（以及整个界面）钉住到系统超时；刷新工作区时每个根都会调一次，必须非阻塞。
async function getInf(filePath: string): Promise<any> {
  try {
    const stats = await fs.promises.stat(filePath);
    const type = stats.isDirectory() ? 'folder' : 'file';
    const label = path.basename(filePath);
    const extension = type === 'folder' ? 'folder' : flowAwareExt(filePath);
    return { type, label, extension };
  } catch (error) {
    console.error(`Error getting file info for path ${filePath}:`, error);
    return null;
  }
}

ipcMain.handle('getInf', async (event, path: string) => {
  return await getInf(path);
});

// 删除到回收站（Windows/Linux/macOS 通用）：优先 shell.trashItem 移入系统回收站，
// 失败（如目标位于无回收站概念的盘符/远程挂载等）则退回永久删除
const trashOrDelete = async (targetPath: string): Promise<boolean> => {
  try {
    await shell.trashItem(targetPath)
    return true
  } catch (err) {
    console.warn(`[主进程] 移入回收站失败，退回永久删除: ${targetPath}`, err)
    return false
  }
}

ipcMain.handle('deleteFile', async (event, filePath) => {
  try {
    logInfo('main', `delete-file requested: ${filePath}`)
    if (await trashOrDelete(filePath)) {
      logInfo('main', `moved to trash: ${filePath}`)
      return true
    }
    // 退回永久删除
    fs.unlinkSync(filePath)
    logInfo('main', `file deleted: ${filePath}`)
    return true;
  } catch (err) {
    console.error(`[主进程] 删除文件失败: ${filePath}`, err);
    return false;
  }
});

ipcMain.handle('deleteFolder', async (event, folderPath) => {
  const deleteFolderRecursive = (folderPath: string) => {
    if (fs.existsSync(folderPath)) {
      fs.readdirSync(folderPath).forEach((file) => {
        const curPath = path.join(folderPath, file);
        if (fs.lstatSync(curPath).isDirectory()) {
          deleteFolderRecursive(curPath);
        } else {
          fs.unlinkSync(curPath);
        }
      });
      fs.rmdirSync(folderPath);
    }
  };

  try {
    // 优先整体移入回收站（shell.trashItem 支持目录）
    if (!(await trashOrDelete(folderPath))) {
      // 退回永久递归删除
      deleteFolderRecursive(folderPath);
    }
    return { success: true };
  } catch (error) {
    console.error('删除文件夹失败:', error);
    throw error;
  }
});

ipcMain.handle('isDirectory', (event, filePath) => {
  try {
    const stats = fs.statSync(filePath);
    return stats.isDirectory();
  } catch (error) {
    return false;
  }
});

ipcMain.handle('getRelativePath', (event, fromFile: string, toFile: string) => {
  try {
    const fromDir = path.dirname(fromFile);
    const relativePath = path.relative(fromDir, toFile);
    return relativePath.replace(/\\/g, '/');
  } catch (error) {
    console.error('getRelativePath error:', error);
    return null;
  }
});

ipcMain.handle('resolveRelativePath', (event, baseFile: string, relativePath: string) => {
  try {
    const baseDir = path.dirname(baseFile);
    const resolved = path.resolve(baseDir, relativePath.replace(/\//g, '\\'));
    return resolved;
  } catch (error) {
    console.error('resolveRelativePath error:', error);
    return null;
  }
});

ipcMain.handle('openInFolder', async (event, filePath) => {
  try {
    if (!fs.existsSync(filePath)) {
      throw new Error(`路径不存在: ${filePath}`);
    }
    shell.showItemInFolder(filePath);
    return true;
  } catch (error) {
    console.error('打开文件位置失败:', error);
    throw error;
  }
});

// 打开本机应用数据目录（设置页「数据 → 数据目录 / 会话日志」）：
// userData 下有配置、缓存、会话日志、Word 预览图片缓存等，排障/备份时直接定位；
// 可传 sub（相对子目录，如 session-logs）打开其中某一类数据，目录不存在时自动创建。
ipcMain.handle('open-data-dir', async (_e, payload?: { sub?: string }) => {
  const base = app.getPath('userData');
  // 只允许单层相对子目录：拒绝绝对路径与 .. ，避免越界打开任意目录
  const sub = typeof payload?.sub === 'string' ? payload.sub.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '';
  const safeSub = sub && !sub.includes('..') && !/^[a-zA-Z]:/.test(sub) ? sub : '';
  const dir = safeSub ? path.join(base, safeSub) : base;
  try {
    if (safeSub && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const err = await shell.openPath(dir);
    if (err) return { success: false, error: err, path: dir };
    return { success: true, path: dir };
  } catch (e: any) {
    return { success: false, error: String(e?.message || e), path: dir };
  }
});

// 读取本机应用数据目录路径（不打开；设置页「数据」展示用；sub 同 open-data-dir）
ipcMain.handle('data-dir-path', (_e, payload?: { sub?: string }) => {
  try {
    const base = app.getPath('userData');
    const sub = typeof payload?.sub === 'string' ? payload.sub.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '';
    const safeSub = sub && !sub.includes('..') && !/^[a-zA-Z]:/.test(sub) ? sub : '';
    return { success: true, path: safeSub ? path.join(base, safeSub) : base };
  } catch (e: any) {
    return { success: false, error: String(e?.message || e), path: '' };
  }
});

// 用系统默认应用打开文件（Excel/Word/PDF 等交给系统应用编辑/查看）
ipcMain.handle('openWithSystemApp', async (event, filePath: string) => {
  try {
    if (!fs.existsSync(filePath)) {
      return { success: false, error: `路径不存在: ${filePath}` };
    }
    const err = await shell.openPath(filePath);
    if (err) {
      return { success: false, error: err };
    }
    return { success: true };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
});

// 打开系统的「打开方式」选择器（Windows 的 Open With / macOS 的应用选择）
ipcMain.handle('openWithDialog', async (_event, filePath: string) => {
  try {
    if (!filePath || !fs.existsSync(filePath)) {
      return { success: false, error: `路径不存在: ${filePath}` };
    }
    if (process.platform === 'win32') {
      await new Promise<void>((resolve, reject) => {
        const child = spawn('rundll32.exe', ['shell32.dll,OpenAs_RunDLL', filePath], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        })
        child.once('error', reject)
        child.once('spawn', () => {
          child.unref()
          resolve()
        })
      })
      return { success: true }
    }
    if (process.platform === 'darwin') {
      const app = await new Promise<string>((resolve, reject) => {
        execFile(
          'osascript',
          ['-e', 'POSIX path of (choose application with prompt "Choose an application to open this file")'],
          { timeout: 120000 },
          (err, stdout) => err ? reject(err) : resolve(String(stdout || '').trim()),
        )
      })
      if (!app) return { success: false, error: 'cancelled' }
      await new Promise<void>((resolve, reject) => {
        const child = spawn('open', ['-a', app, filePath], { stdio: 'ignore' })
        child.once('error', reject)
        child.once('exit', (code) => code === 0 ? resolve() : reject(new Error('open failed')))
      })
      return { success: true }
    }
    // Linux 没有统一的系统应用选择器：退回默认应用，仍保留「打开所在位置」能力。
    const err = await shell.openPath(filePath)
    return err ? { success: false, error: err } : { success: true }
  } catch (error: any) {
    return { success: false, error: error?.message || String(error) }
  }
})

ipcMain.handle('readFileBase64', async (event, filePath) => {
  try {
    const fileBuffer = fs.readFileSync(filePath)
    const base64 = fileBuffer.toString('base64')
    const ext = path.extname(filePath).toLowerCase()
    let mime = 'application/octet-stream'
    if (ext === '.pdf') mime = 'application/pdf'
    else if (ext === '.png') mime = 'image/png'
    else if (ext === '.jpg' || ext === '.jpeg') mime = 'image/jpeg'
    return `data:${mime};base64,${base64}`
  } catch (error: any) {
    return `Error reading file: ${error.message}`
  }
})

// 音视频/媒体扩展名：读取内容前先拦截，避免把数百 MB 的媒体文件整体按 UTF-8 读入内存
const MEDIA_EXT = new Set(['.mp4', '.avi', '.mkv', '.mov', '.wmv', '.flv', '.webm', '.m4v', '.mpg', '.mpeg', '.3gp', '.ts', '.rm', '.rmvb', '.vob', '.mp3', '.wav', '.flac', '.aac', '.ogg', '.wma', '.m4a', '.opus', '.mid', '.midi', '.amr'])

/**
 * Word 预览图片的落盘目录（userData 下持久目录）。
 * 标签内容会持久化到 localStorage，图片必须以 file:/// 引用而非内联 base64，
 * 且目录需跨重启有效 —— 不能放系统临时目录。
 */
function docxMediaDir(): string {
  return join(app.getPath('userData'), DOCX_MEDIA_DIR_NAME)
}

ipcMain.handle('readFile', async (event, filePath) => {
  // 检查是否为目录，避免 EISDIR 错误
  try {
    if (fs.statSync(filePath).isDirectory()) {
      return `Error reading file: EISDIR: illegal operation on a directory, read '${filePath}'`;
    }
  } catch (e: any) {
    return `Error reading file: ${e.message}`;
  }
  
  // 扩展名统一小写：Windows 上 .DOCX / .XLSX 很常见，原样比较会漏进「按纯文本读」分支，
  // 把 zip 字节解成乱码（拖入/选择 Word、Excel 时表现为内容不对而不是报错）
  const fileExtension = path.extname(filePath).toLowerCase();
  
  if (fileExtension == ".md" || fileExtension == "" || fileExtension == ".kb") {
    try {
      return readTextFileDecoded(filePath);
    } catch (error: any) {
      return `Error reading file: ${error.message}`;
    }
  } else if (fileExtension == ".docx" || fileExtension == ".doc") {
    try {
      // 统一走 office/word-to-markdown（按文件头分派）：
      //  - .docx → mammoth：提取图片（落盘 file:/// 引用）、标题输出 atx（目录依赖）、
      //    表格输出管道表格、回填自动编号、OMML 公式转 LaTeX
      //  - .doc（Word 97-2003）→ word-extractor 取纯文本，输出段落 + 管道表格
      return await wordToMarkdown({ filePath, mediaDir: docxMediaDir() })
    } catch (err) {
      console.error(err);
      throw err;
    }
  } else if (fileExtension == ".pdf") {
    const result = await readPdf(filePath)
    return result
  } else if (fileExtension == ".xlsx" || fileExtension == ".xls") {
    try {
      const workbook = xlsx.readFile(filePath);
      let allMarkdownContent = '';

      workbook.SheetNames.forEach(sheetName => {
        const worksheet = workbook.Sheets[sheetName]
        const jsonData = xlsx.utils.sheet_to_json(worksheet, { header: 1 })
        const markdownContent = convertToMarkdown(jsonData)
        allMarkdownContent += `## ${sheetName}\n\n`
        allMarkdownContent += markdownContent + '\n\n'
      })
      return allMarkdownContent
    } catch (error: any) {
      return `Error reading Excel file: ${error.message}`;
    }
  } else if (fileExtension == ".html" || fileExtension == ".htm") {
    try {
      // 返回原始 HTML 内容（源码编辑视图需要完整代码；浏览视图通过 iframe 加载原始文件，不依赖此处文本）
      return readTextFileDecoded(filePath);
    } catch (error: any) {
      return `Error reading HTML file: ${error.message}`;
    }
  } else if (fileExtension == ".js" || fileExtension == ".javascript") {
    try {
      return readTextFileDecoded(filePath);
    } catch (error: any) {
      return `Error reading JavaScript file: ${error.message}`;
    }
  } else if (fileExtension == ".py" || fileExtension == ".python") {
    try {
      return readTextFileDecoded(filePath);
    } catch (error: any) {
      return `Error reading Python file: ${error.message}`;
    }
  } else if (fileExtension == ".txt") {
    try {
      return readTextFileDecoded(filePath);
    } catch (error: any) {
      return `Error reading text file: ${error.message}`;
    }
  } else if (fileExtension == ".json") {
    try {
      const jsonContent = readTextFileDecoded(filePath);
      try {
        const parsed = JSON.parse(jsonContent);
        return JSON.stringify(parsed, null, 2);
      } catch {
        return jsonContent;
      }
    } catch (error: any) {
      return `Error reading JSON file: ${error.message}`;
    }
  } else if (fileExtension == ".csv") {
    try {
      const buf = fs.readFileSync(filePath);
      return csvToMarkdown(parseCsv(decodeCsvBuffer(buf)));
    } catch (error: any) {
      return `Error reading CSV file: ${error.message}`;
    }
  } else if (MEDIA_EXT.has(fileExtension)) {
    // 音视频等媒体文件：不读取内容，避免整文件 UTF-8 解码造成卡顿与内存膨胀
    return `[媒体文件 - 不读取内容]`;
  } else {
    try {
      return readTextFileDecoded(filePath);
    } catch (error: any) {
      return `不支持的文件格式：${fileExtension}\n错误信息：${error.message}`;
    }
  }
});

// ── 数据节点专用：流式读取 CSV/TSV/TXT（避免大数据整文件读入内存导致卡顿） ──
// 返回 { ok, total, headers, rows, size, truncated, tooLarge?, error? }
function streamDataRows(filePath: string, opts: {
  delimiter?: string
  hasHeader?: boolean
  maxRows?: number      // >0：仅加载前 N 行（提前停止读取）
  previewRows?: number  // 保留前 N 行作为预览（非 collectAll 模式）
  collectAll?: boolean  // 是否收集全部行（构建 batches 用）
}): Promise<{ ok: boolean; total: number; headers: string[]; rows: any[]; size: number; truncated: boolean; error?: string }> {
  return new Promise((resolve) => {
    const delimiter = (opts.delimiter || ',').charAt(0)
    const hasHeader = opts.hasHeader !== false
    const maxRows = Math.max(0, opts.maxRows || 0)
    const collectAll = !!opts.collectAll
    const previewRows = collectAll ? 0 : Math.max(0, opts.previewRows ?? 100)
    // 需要保留的行数：collectAll 时 = maxRows（0=全部）；否则 = previewRows
    const keepRows = collectAll ? maxRows : previewRows

    const headers: string[] = []
    const rows: any[] = []
    let total = 0
    let size = 0
    let firstRow = true
    let truncated = false
    let done = false
    const finish = (r: { ok: boolean; total: number; headers: string[]; rows: any[]; size: number; truncated: boolean; error?: string }) => {
      if (done) return
      done = true
      resolve(r)
    }

    let field = ''
    let row: string[] = []
    let inQuotes = false

    const flushRow = () => {
      row.push(field)
      field = ''
      // 去掉最后一个字段的尾部 \r（CRLF）
      if (row.length > 0 && row[row.length - 1].endsWith('\r')) {
        row[row.length - 1] = row[row.length - 1].slice(0, -1)
      }
      if (firstRow) {
        firstRow = false
        if (hasHeader) {
          if (row.length > 0 && row[0].charCodeAt(0) === 0xFEFF) row[0] = row[0].slice(1)
          headers.push(...row.map(h => h.trim()))
          row = []
          return
        }
      }
      total++
      if (keepRows === 0 || total <= keepRows) {
        if (headers.length > 0) {
          const o: Record<string, any> = {}
          headers.forEach((h, i) => { o[h] = row[i] !== undefined ? row[i] : '' })
          rows.push(o)
        } else {
          rows.push([...row])
        }
      }
      row = []
    }

    const stream = fs.createReadStream(filePath, { encoding: 'utf-8' })
    // 注意：@types/node 20.19+ / TS6 下 'data' 参数类型为 string | Buffer（即使设置了 encoding），
    // 因此这里不能直接标注 chunk: string，需在回调解包成文本。
    stream.on('data', (chunk: string | Buffer) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
      size += Buffer.byteLength(text, 'utf-8')
      for (let i = 0; i < text.length; i++) {
        const ch = text[i]
        if (inQuotes) {
          if (ch === '"') {
            if (text[i + 1] === '"') { field += '"'; i++ }
            else inQuotes = false
          } else field += ch
        } else {
          if (ch === '"') inQuotes = true
          else if (ch === delimiter) { row.push(field); field = '' }
          else if (ch === '\n') { flushRow() }
          else field += ch
        }
      }
      // maxRows>0 时提前停止读取（只加载前 N 行）
      if (maxRows > 0 && total >= maxRows) {
        truncated = true
        stream.destroy()
      }
    })
    stream.on('close', () => {
      // destroy() 触发的关闭：不再处理末尾残余
      finish({ ok: true, total, headers, rows, size, truncated })
    })
    stream.on('end', () => {
      if (field !== '' || row.length > 0) flushRow()
      finish({ ok: true, total, headers, rows, size, truncated })
    })
    stream.on('error', (e) => {
      finish({ ok: false, total: 0, headers: [], rows: [], size, truncated: false, error: e.message })
    })
  })
}

// 数据节点读取：流式统计/预览/收集
ipcMain.handle('readDataFile', async (event, payload) => {
  // 先归一化成 any 再解构：`any | {}` 这种联合类型做解构会触发 TS2525（每个被解构变量都报缺默认值）
  const input: any = (payload && typeof payload === 'object') ? payload : {}
  const { filePath, delimiter, hasHeader, maxRows, previewRows, collectAll } = input
  if (!filePath) return { ok: false, error: '缺少文件路径' }
  const ext = path.extname(filePath).toLowerCase()

  if (ext === '.json') {
    try {
      const stat = fs.statSync(filePath)
      if (stat.size > 5 * 1024 * 1024) {
        return { ok: true, total: -1, headers: [], rows: [], size: stat.size, tooLarge: true, error: 'JSON 文件过大，请改用 CSV，或使用 Python 节点/工具读取' }
      }
      const content = fs.readFileSync(filePath, 'utf-8')
      const parsed = JSON.parse(content)
      const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.rows) ? parsed.rows : [])
      const headers = list.length > 0 && typeof list[0] === 'object' && list[0] !== null ? Object.keys(list[0]) : []
      const limit = collectAll ? (maxRows > 0 ? maxRows : list.length) : Math.max(0, previewRows ?? 100)
      return { ok: true, total: list.length, headers, rows: list.slice(0, limit), size: stat.size, truncated: list.length > limit }
    } catch (e: any) {
      return { ok: false, error: e.message }
    }
  }

  return streamDataRows(filePath, { delimiter, hasHeader, maxRows, previewRows, collectAll })
});

// 单独提取 Word 文档中的图片（独立于文字转 Markdown 的 readFile）
ipcMain.handle('extractWordImages', async (event, filePath) => {
  try {
    return await extractWordImages(filePath)
  } catch (error: any) {
    console.error('[主进程] 提取 Word 图片失败', error)
    return { error: error.message || '提取 Word 图片失败' }
  }
});

ipcMain.handle('openAndReadFile', async (event, type) => {
  const result = await dialog.showOpenDialog(ipcOwnerWindow(event.sender.id), {
    title: '打开文件',
    filters: [{
      name: type,
      extensions: type,
    }],
    buttonLabel: '打开'
  });

  if (!result.canceled && result.filePaths.length > 0) {
    const filePath = result.filePaths[0];
    try {
      const fileContent = fs.readFileSync(filePath, 'utf-8');
      return fileContent;
    } catch (error: any) {
      return `Error reading file: ${error.message}`;
    }
  } else {
    return "";
  }
});

ipcMain.handle('saveFile', async (event, filePath, fileContent) => {
  try {
    fs.writeFileSync(filePath, fileContent);
    markSelfWrite(filePath);
    return true;
  } catch (error) {
    console.error(error);
    return false;
  }
});

// 二进制落盘（PDF 页面整理等场景）：saveFile 走 UTF-8 文本，二进制必须走 base64 这一条
ipcMain.handle('writeFileBase64', async (event, filePath, base64) => {
  try {
    const pure = String(base64 || '').includes('base64,') ? String(base64).slice(String(base64).indexOf('base64,') + 7) : String(base64 || '')
    fs.writeFileSync(String(filePath), Buffer.from(pure, 'base64'));
    markSelfWrite(String(filePath));
    return true;
  } catch (error) {
    console.error('[writeFileBase64]', error);
    return false;
  }
});

// 同步写盘：drawio 取消自动保存后，关窗前的 beforeunload 里要用同步 IPC 兜底落盘
// （异步 invoke 在窗口销毁后不保证执行）
ipcMain.on('saveFileSync', (event, filePath, fileContent) => {
  try {
    fs.writeFileSync(String(filePath), String(fileContent ?? ''), 'utf8');
    markSelfWrite(String(filePath));
    event.returnValue = true;
  } catch (error) {
    console.error('[saveFileSync] 写盘失败', error);
    event.returnValue = false;
  }
});

// ==================== drawio 内嵌编辑器的「导出 / 另存为」 ====================
// 编辑器的「文件 → 导出为 → 下载 / 设备」在内嵌模式下有两条内部路径，本应用里都会「点了没反应」：
//   ① EditorUi.prototype.doSaveLocalFile → 造 <a download href="blob:"> 交给浏览器下载：
//      Electron 会静默写进系统下载目录（不弹框、不提示）
//   ② window.showSaveFilePicker（设备 / 另存为到设备）→ File System Access API：
//      Electron 只有 API 外壳、没接原生选择框，Promise 永不 settle（直接挂死）
// 渲染层（Drawio.vue + src/shared/drawioExportBridge.ts）把 ① 改为调用下面三个 IPC 弹原生「另存为」，
// ② 覆写成同一套 IPC；另外再加 will-download 兜底，万一仍走了浏览器下载也不会静默丢文件。

/** 当前打开的 .drawio 文件所在目录（渲染层同步，作为导出/下载的默认落地目录） */
let drawioExportDir = '';

/** 写盘：content 为文本、base64 为二进制（base64 可带 data URI 前缀） */
function writeExportFile(filePath: string, content?: string, base64?: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  if (typeof base64 === 'string' && base64.length > 0) {
    const pure = base64.includes('base64,') ? base64.slice(base64.indexOf('base64,') + 7) : base64
    fs.writeFileSync(filePath, Buffer.from(pure, 'base64'))
  } else {
    fs.writeFileSync(filePath, String(content ?? ''), 'utf8')
  }
}

/** 目标文件已存在时追加 (1)、(2)…（导入/下载兜底路径使用，避免静默覆盖） */
function uniqueFilePath(filePath: string): string {
  if (!fs.existsSync(filePath)) return filePath
  const dir = path.dirname(filePath)
  const ext = path.extname(filePath)
  const base = path.basename(filePath, ext)
  for (let i = 1; i < 1000; i++) {
    const candidate = path.join(dir, `${base} (${i})${ext}`)
    if (!fs.existsSync(candidate)) return candidate
  }
  return filePath
}

ipcMain.handle('drawio-export-dir', async (_event, dir) => {
  drawioExportDir = String(dir || '')
  return true
})

// 弹「另存为」并写盘（drawio 的下载 / 设备导出走这里）
ipcMain.handle('drawio-export-save', async (event, payload) => {
  const { defaultPath, title, filters, content, base64 } = payload || {}
  const parent = BrowserWindow.fromWebContents(event.sender) || win
  const opts: Electron.SaveDialogOptions = {
    title: title || undefined,
    defaultPath: String(defaultPath || 'export.drawio'),
    filters: Array.isArray(filters) && filters.length ? filters : [{ name: 'All Files', extensions: ['*'] }],
  }
  const result = parent ? await dialog.showSaveDialog(parent, opts) : await dialog.showSaveDialog(opts)
  if (result.canceled || !result.filePath) return { canceled: true }
  try {
    writeExportFile(result.filePath, content, base64)
    return { canceled: false, path: result.filePath }
  } catch (e: any) {
    console.error('[drawio-export] 写盘失败', e)
    return { canceled: false, error: String(e?.message || e) }
  }
})

// 只弹对话框拿路径（showSaveFilePicker 桥接用；数据稍后再 write）
ipcMain.handle('drawio-export-pick', async (event, payload) => {
  const { defaultPath, title, filters } = payload || {}
  const parent = BrowserWindow.fromWebContents(event.sender) || win
  const opts: Electron.SaveDialogOptions = {
    title: title || undefined,
    defaultPath: String(defaultPath || 'untitled.drawio'),
    filters: Array.isArray(filters) && filters.length ? filters : [{ name: 'All Files', extensions: ['*'] }],
  }
  const result = parent ? await dialog.showSaveDialog(parent, opts) : await dialog.showSaveDialog(opts)
  if (result.canceled || !result.filePath) return { canceled: true }
  return { canceled: false, path: result.filePath }
})

// 往已确定路径写内容（showSaveFilePicker 的 createWritable().close() 走这里）
ipcMain.handle('drawio-export-write', async (_event, payload) => {
  const { path: target, content, base64 } = payload || {}
  if (!target) return { ok: false, error: '缺少目标路径' }
  try {
    writeExportFile(String(target), content, base64)
    return { ok: true, path: String(target) }
  } catch (e: any) {
    console.error('[drawio-export] 写入失败', e)
    return { ok: false, error: String(e?.message || e) }
  }
})

/**
 * 把图片写进系统剪贴板（drawio「复制为图片」用，粘贴到 Word / PPT / 微信等）。
 * 渲染层负责把图表 SVG 光栅化成 PNG（高清倍率由用户选），这里只做「进剪贴板」：
 *  - image：PNG 二进制（nativeImage）→ 提供位图格式
 *  - html：`<img src="data:image/png;base64,…" width height>` → Word/PPT 会按这个尺寸排版
 *    （与 drawio 官方 copyImage 的写法一致，否则 4 倍图粘进去会大到离谱）
 */
ipcMain.handle('clipboard-write-image', async (_event, payload) => {
  const { base64, html } = payload || {}
  if (!base64) return { ok: false, error: '缺少图片数据' }
  try {
    const buf = Buffer.from(String(base64).replace(/^data:[^,]*,/, ''), 'base64')
    const img = nativeImage.createFromBuffer(buf)
    if (img.isEmpty()) return { ok: false, error: '图片数据无法解析' }
    const data: { image: Electron.NativeImage; html?: string } = { image: img }
    if (html) data.html = String(html)
    clipboard.write(data)
    const size = img.getSize()
    return { ok: true, width: size.width, height: size.height }
  } catch (e: any) {
    console.error('[clipboard] 写入图片失败', e)
    return { ok: false, error: String(e?.message || e) }
  }
})

/**
 * 下载兜底：Electron 默认把页面发起的下载静默写进系统下载目录（不弹框、不提示）。
 * 落到「当前图表所在目录」（没有则系统下载目录），完成后再告知渲染层提示用户。
 * 正常情况走不到这里 —— drawio 的导出已被上面的 IPC 接管。
 */
function setupDownloadFallback(): void {
  const onWillDownload = (_event: any, item: any, webContents: any) => {
    // 浏览器 Agent 的标签由 browser-agent.ts 自己接管（保存到 userData/browser-downloads 并进下载列表），
    // 这里必须让路，否则会把它的路径覆盖成 drawio 目录/系统下载目录。
    if (webContents && !webContents.isDestroyed?.() && browserAgentService.ownsWebContents(webContents.id)) return
    const name = String(item.getFilename() || 'download')
    const dir = drawioExportDir && fs.existsSync(drawioExportDir) ? drawioExportDir : app.getPath('downloads')
    const target = uniqueFilePath(path.join(dir, name))
    try {
      item.setSavePath(target)
    } catch (e) {
      console.warn('[download] setSavePath 失败，改用 Electron 默认行为', e)
      return
    }
    logInfo('download', `saved: ${target}`)
    item.once('done', (_e: any, state: string) => {
      logInfo('download', `${state} -> ${target}`)
      if (state === 'completed' && webContents && !webContents.isDestroyed()) {
        webContents.send('app-download-done', { path: target, name })
      }
    })
  }
  session.defaultSession.on('will-download', onWillDownload)
  app.on('session-created', (sess) => sess.on('will-download', onWillDownload))
}

// ==================== drawio 图表 → PDF / 打印（本地打印通道） ====================
// drawio 内嵌模式的「导出为 → PDF」会把 SVG 上传到它的云端导出服务换 PDF（离线直接失败），
// 「文件 → 打印」则调 window.print()（Electron 下什么都不发生）。
// 两者都在渲染层被截住（src/shared/drawioExportBridge.ts），把当前页 SVG 传到这里：
// 隐藏窗口渲染 SVG → printToPDF（存成 PDF 文件）或 print()（系统打印对话框）。
// 注意：只能拿「当前页」——内嵌协议没有切换页面导出的能力。

/** SVG 根元素的像素尺寸（drawio 导出带 width/height，兜底读 viewBox） */
function svgSizePx(svg: string): { w: number; h: number } {
  const unit = (raw?: string) => {
    if (!raw) return 0
    const n = parseFloat(raw)
    if (!Number.isFinite(n)) return 0
    return /pt/i.test(raw) ? (n * 96) / 72 : n
  }
  const w = unit(/\bwidth="([\d.]+(?:pt|px)?)"/i.exec(svg)?.[1])
  const h = unit(/\bheight="([\d.]+(?:pt|px)?)"/i.exec(svg)?.[1])
  if (w > 0 && h > 0) return { w, h }
  const vb = /viewBox="\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*"/i.exec(svg)
  if (vb) return { w: parseFloat(vb[1]) || 0, h: parseFloat(vb[2]) || 0 }
  return { w: 0, h: 0 }
}

/**
 * 把图表 SVG 包成可打印的 HTML。
 *  - 给了纸张尺寸（drawio 页面格式）→ 页面就是这个尺寸，图形等比缩放居中，
 *    横竖方向与 drawio 里设置的一致（A4 横向就是横向 PDF）；
 *  - 没给（页面视图关闭 / 老文件）→ 页面尺寸 = 图形尺寸 + 边距，仍按内容裁剪。
 *  - theme：light（默认，白底）/ dark（深底，给深色图表用）；同时写死 color-scheme，
 *    避免 light-dark() 跟随系统/应用主题变化。
 */
function buildDiagramHtml(
  svg: string,
  page?: { width?: number; height?: number },
  theme?: 'light' | 'dark',
): string {
  const pad = 24
  const dark = theme === 'dark'
  const bg = dark ? '#1f1f1f' : '#ffffff'
  const scheme = dark ? 'dark' : 'light'
  const pw = Math.round(Number(page?.width) || 0)
  const ph = Math.round(Number(page?.height) || 0)
  if (pw > 0 && ph > 0) {
    return `<!doctype html><html><head><meta charset="utf-8"><style>
@page { size: ${pw}px ${ph}px; margin: 0; }
:root { color-scheme: ${scheme}; }
html, body { margin: 0; padding: 0; background: ${bg}; overflow: hidden; }
.dg { width: ${pw}px; height: ${ph}px; box-sizing: border-box; padding: ${pad}px; overflow: hidden; }
.dg > svg { display: block; width: 100%; height: 100%; }
</style></head><body><div class="dg">${svg}</div></body></html>`
  }
  const size = svgSizePx(svg)
  const w = Math.max(200, Math.round((size.w || 800) + pad * 2))
  const h = Math.max(200, Math.round((size.h || 600) + pad * 2))
  return `<!doctype html><html><head><meta charset="utf-8"><style>
@page { size: ${w}px ${h}px; margin: 0; }
:root { color-scheme: ${scheme}; }
html, body { margin: 0; padding: 0; background: ${bg}; }
.dg { box-sizing: border-box; padding: ${pad}px; }
.dg > svg { display: block; }
</style></head><body><div class="dg">${svg}</div></body></html>`
}

/** 隐藏窗口渲染 HTML 并执行动作（导出 PDF / 打印）；独立 partition 避免应用缩放影响 */
async function withPrintWindow<T>(
  html: string,
  fn: (wc: Electron.WebContents) => Promise<T>,
  offscreen = true,
): Promise<T> {
  const tmpFile = path.join(app.getPath('temp'), `drawio-print-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.html`)
  let printWin: BrowserWindow | null = null
  try {
    fs.writeFileSync(tmpFile, html, 'utf-8')
    printWin = new BrowserWindow({
      show: false,
      width: 900,
      height: 1200,
      webPreferences: { offscreen, partition: 'pdf-export' },
    })
    excludeFromAppZoom(printWin)
    await printWin.loadFile(tmpFile)
    return await fn(printWin.webContents)
  } finally {
    if (printWin && !printWin.isDestroyed()) printWin.destroy()
    try {
      fs.unlinkSync(tmpFile)
    } catch {
      /* ignore */
    }
  }
}

// drawio「导出为 → PDF」：本地打印通道（逐页 printToPDF → pdf-lib 合并），离线可用
ipcMain.handle('drawio-export-pdf', async (event, payload) => {
  const { defaultPath, title } = payload || {}
  const theme: 'light' | 'dark' = payload?.theme === 'dark' ? 'dark' : 'light'
  const pages: Array<{ svg: string; width?: number; height?: number }> = Array.isArray(payload?.pages) && payload.pages.length
    ? payload.pages
    : payload?.svg
      ? [{ svg: String(payload.svg) }]
      : []
  if (!pages.length) return { error: '缺少图表内容' }
  const parent = BrowserWindow.fromWebContents(event.sender) || win
  const opts: Electron.SaveDialogOptions = {
    title: title || '导出为 PDF',
    defaultPath: String(defaultPath || 'diagram.pdf'),
    filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
  }
  const result = parent ? await dialog.showSaveDialog(parent, opts) : await dialog.showSaveDialog(opts)
  if (result.canceled || !result.filePath) return { canceled: true }
  try {
    const { PDFDocument } = await import('pdf-lib')
    const merged = await PDFDocument.create()
    for (const page of pages) {
      const svg = String(page?.svg || '')
      if (!svg) continue
      const html = buildDiagramHtml(svg, page, theme)
      const pdfData = await withPrintWindow(html, (wc) => wc.printToPDF({ printBackground: true, preferCSSPageSize: true }))
      const doc = await PDFDocument.load(asUint8(pdfData), { ignoreEncryption: true })
      const copied = await merged.copyPages(doc, doc.getPageIndices())
      for (const p of copied) merged.addPage(p)
    }
    if (merged.getPageCount() === 0) return { canceled: false, error: '没有可导出的页' }
    fs.writeFileSync(result.filePath, asNodeBytes(await merged.save()))
    return { canceled: false, path: result.filePath, pages: merged.getPageCount() }
  } catch (e: any) {
    console.error('[drawio-pdf] 导出失败', e)
    return { canceled: false, error: String(e?.message || e) }
  }
})

// ==================== 导出幻灯片 PDF（一页一张，逐页打印后合并）====================
/**
 * 为什么要「逐页单独打印再合并」，而不是把整套幻灯片放进一个 HTML：
 * 一个文档里放 N 个「按页面尺寸缩放过的页面盒」时，Chromium 的打印分页会把这些盒子再拆开
 * （页数翻好几倍，且单靠 CSS 关不掉）；而**单页文档**只会打印成一页，稳定可靠。
 * 所以这里逐页 printToPDF，再用 pdf-lib 合并；页数 = 幻灯片数。
 */
ipcMain.handle('exportSlidesPdf', async (event, payload: { head: string; slides: string[]; tail: string; title?: string }) => {
  const slides = Array.isArray(payload?.slides) ? payload.slides : []
  if (!slides.length) return { success: false, error: '没有可导出的页' }
  const head = String(payload?.head || '')
  const tail = String(payload?.tail || '')
  const result = await dialog.showSaveDialog(ipcOwnerWindow(event.sender.id), {
    title: '导出 PDF',
    defaultPath: `${payload?.title || 'slides'}.pdf`,
    filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
  })
  if (result.canceled || !result.filePath) return { success: false, error: '用户取消' }
  try {
    const { PDFDocument } = await import('pdf-lib')
    const merged = await PDFDocument.create()
    for (let i = 0; i < slides.length; i++) {
      const bytes = await withPrintWindow(head + slides[i] + tail, (wc) =>
        wc.printToPDF({ printBackground: true, pageSize: 'A4', landscape: true }),
      )
      const doc = await PDFDocument.load(asUint8(bytes), { ignoreEncryption: true })
      const pages = await merged.copyPages(doc, doc.getPageIndices())
      for (const p of pages) merged.addPage(p)
    }
    const out = await merged.save()
    // pdf-lib 给的是 Uint8Array；写盘走 asNodeBytes 的类型垫片（@types/node 20 与 TS 6 的泛型 Buffer 仍互不兼容）
    fs.writeFileSync(result.filePath, asNodeBytes(out))
    return { success: true, path: result.filePath, pages: merged.getPageCount() }
  } catch (error: any) {
    console.error('[exportSlidesPdf] 导出失败:', error)
    return { success: false, error: String(error?.message || error) }
  }
})

// drawio「文件 → 打印」：本地打印通道（系统打印对话框）
ipcMain.handle('drawio-export-print', async (_event, payload) => {
  const { svg } = payload || {}
  if (!svg) return { error: '缺少图表内容' }
  try {
    const html = buildDiagramHtml(String(svg))
    await withPrintWindow(
      html,
      (wc) =>
        new Promise<void>((resolve) => {
          wc.print({ silent: false, printBackground: true }, (ok, failureReason) => {
            if (!ok) console.warn('[drawio-print] 打印未完成:', failureReason)
            resolve()
          })
        }),
      false,
    )
    return { ok: true }
  } catch (e: any) {
    console.error('[drawio-print] 打印失败', e)
    return { error: String(e?.message || e) }
  }
})

// 远程文件下载：把渲染进程传来的字节数组写入目标目录
ipcMain.handle('saveRemoteDownload', async (event, payload) => {
  try {
    const dir = payload?.dir
    const name = payload?.name
    const data = payload?.data
    if (!dir || !name || !Array.isArray(data)) {
      return { success: false, error: '参数无效' }
    }
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      return { success: false, error: '目标目录不存在' }
    }
    const target = join(dir, name)
    fs.writeFileSync(target, asUint8(Buffer.from(data)))
    return { success: true, path: target }
  } catch (error: any) {
    return { success: false, error: error?.message || '保存失败' }
  }
});

// 远程 Word(.docx / .doc) 预览：接收 base64，主进程按文件头分派后转 Markdown
ipcMain.handle('docxToMarkdown', async (_event, payload: { base64?: string }) => {
  try {
    const base64 = payload?.base64
    if (!base64) return { error: '参数无效' }
    const buf = Buffer.from(base64, 'base64')
    // 与本地 readFile 的 Word 分支完全同款实现（.docx：图片落盘 / atx 标题 / 管道表格 /
    // 编号回填 / 公式 LaTeX；.doc：纯文本段落 + 管道表格）
    return await wordToMarkdown({ buffer: buf, mediaDir: docxMediaDir() })
  } catch (error: any) {
    console.error('[docxToMarkdown] 转换失败:', error)
    return { error: error?.message || 'Word 转换失败' }
  }
});

ipcMain.on('openTreePath', function (event, p) {
  dialog.showOpenDialog({
    properties: [p],
    title: '请选择位置，并读取树形关系',
    buttonLabel: '选择'
  }).then(result => {
    event.sender.send('selectedTreePath', result)
  })
})

ipcMain.on('closeWindow', () => {
  app.quit()
})

ipcMain.on('restartApp', () => {
  app.relaunch()
  app.quit()
})

ipcMain.handle('openByApp', async (event, path) => {
  const isWindows = process.platform === 'win32';
  if (isWindows) {
    if (path != "") {
      fs.exists(path, (exists: any) => {
        if (exists) shell.openPath(path)
      })
    }
  }
});

// 获取网页 <title>，用于显示联网搜索结果的网页标题（后台调用，失败返回空串）
ipcMain.handle('fetchWebPageTitle', async (event, url: string) => {
  try {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return ''
    const res = await net.fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9'
      },
      signal: AbortSignal.timeout(8000)
    })
    if (!res.ok) return ''
    const html = await res.text()
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
    if (titleMatch && titleMatch[1]) {
      return titleMatch[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 200)
    }
    return ''
  } catch (e) {
    return ''
  }
})

ipcMain.on('dev', (event) => {
  const target = ipcOwnerWindow(event.sender.id)
  if (target.webContents.isDevToolsOpened()) {
    target.webContents.closeDevTools();
  } else {
    target.webContents.openDevTools({ mode: "undocked", activate: true });
  }
})

ipcMain.handle('openFile', async (event) => {
  const result = await dialog.showOpenDialog(ipcOwnerWindow(event.sender.id), {
    properties: ['openFile']
  })

  if (!result.canceled && result.filePaths.length > 0) {
    const filePath = result.filePaths[0]
    const content = fs.readFileSync(filePath, 'utf-8')
    return { content, filePath }
  }

  return { content: null, filePath: null }
})

ipcMain.handle('showDialog', async (event, options) => {
  const result = await dialog.showMessageBox(options);
  return result;
});

ipcMain.handle('readFileBinary', async (event, filePath) => {
  try {
    if (!fs.existsSync(filePath)) {
      throw new Error(`文件不存在: ${filePath}`)
    }
    const fileBuffer = fs.readFileSync(filePath)
    return new Uint8Array(fileBuffer)
  } catch (error) {
    console.error('读取二进制文件失败:', error)
    return null
  }
})

ipcMain.handle('search', async (event, path, filterText) => {
  // 内容搜索同样是「大工作区杀手」：这里给它一份 8 秒 / 10 万条目预算，
  // 超预算就返回已找到的部分，绝不无限扫盘（文件树搜索已改走 searchNames）。
  return search(path, filterText, path, [], 1, { visited: 0, maxVisited: 100000, deadline: Date.now() + 8000 })
});

const SEARCH_SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', 'dist', 'dist-electron', 'build', 'release', 'out', 'coverage', '.next', '.nuxt', '.cache', '.gradle', '.idea', '.vs', 'vendor', 'android', 'ios', 'resources', '__pycache__', '.venv', 'venv'])

interface ContentSearchBudget { visited: number; maxVisited: number; deadline: number }

async function search(storePath: string, filterText: string, dirPath: string = storePath, results: any[] = [], floor: number = 1, budget?: ContentSearchBudget): Promise<any[]> {
  if (floor > 10 || results.length >= 2000) return results
  if (budget && (budget.visited >= budget.maxVisited || Date.now() > budget.deadline)) return results
  let filterTexts = filterText.split(" ")
  if (filterTexts.indexOf("") > -1) {
    filterTexts.splice(filterTexts.indexOf(""), 1)
  }

  let list: string[]
  try {
    list = await fs.promises.readdir(dirPath)
  } catch {
    return results // 单个目录不可读：跳过
  }

  for (let itemPath of list) {
    if (budget && (++budget.visited >= budget.maxVisited || Date.now() > budget.deadline)) return results
    if (SEARCH_SKIP_DIRS.has(String(itemPath).toLowerCase())) continue
    const fullPath = path.join(dirPath, itemPath)
    let fileStat: fs.Stats
    try {
      fileStat = await fs.promises.stat(fullPath)
    } catch {
      continue // 扫描期间被删 / 权限受限
    }
    const isFile = fileStat.isFile()
    const dir = {
      label: path.basename(itemPath),
      path: path.join(dirPath, itemPath),
      extension: flowAwareExt(itemPath),
      // 明确文件 / 文件夹：渲染层据此按「文件操作」设置打开（新窗口 / 软件内），
      // 文件夹仍走软件内（进入该目录），文件在软件内打开时当前目录取其父目录
      type: isFile ? 'file' : 'folder',
    } as any

    if (!isFile) {
      await search(storePath, filterText, fullPath, results, floor + 1, budget)
    }

    let nameCount = 0
    for (let i = 0; i < filterTexts.length; i++) {
      if (dir.label.indexOf(filterTexts[i]) > -1) {
        nameCount++
      }
    }

    let contentArr = []
    let length = 12

    // 只读不太大的 Markdown：整文件读入是内容搜索最贵的一步，2MB 以上跳过
    if (dir.extension == ".md" && fileStat.size <= 2 * 1024 * 1024) {
      try {
        dir.content = await fs.promises.readFile(path.join(dirPath, itemPath), 'utf-8')
      } catch {
        dir.content = ''
      }

      let count = 0
      for (let i = 0; i < filterTexts.length; i++) {
        if (dir.content.indexOf(filterTexts[i]) > -1) {
          count++
        }
      }

      if (filterTexts.length && count >= filterTexts.length) {
        let index = 0
        let num = 0
        while (index != -1) {
          num++
          let nextIndex = Infinity

          for (let i = 0; i < filterTexts.length; i++) {
            if (dir.content.indexOf(filterTexts[i], index) > -1 && dir.content.indexOf(filterTexts[i], index) < nextIndex) {
              nextIndex = dir.content.indexOf(filterTexts[i], index)
            }
          }

          if (nextIndex == Infinity || nextIndex == index) {
            break
          } else if (nextIndex > index) {
            let str = dir.content.slice(Math.max(0, nextIndex - length), Math.min(dir.content.length, nextIndex + length))
            contentArr.push(str)
            index = nextIndex + length
          }
        }
        dir.arr = contentArr
      }
    }

    if (nameCount >= filterTexts.length || contentArr.length > 0) {
      results.push(dir)
    }
  }

  return results
}

// ==================== Python 相关 ====================

ipcMain.handle('installPythonPackageWithEnvironment', async (event, { packageName, environment = 'safe' }) => {
  try {
    let result
    if (environment === 'trusted') {
      result = await trustedPythonService.installPackage(packageName)
    } else {
      result = await pythonService.installPackage(packageName)
    }
    return result
  } catch (error: any) {
    return {
      success: false,
      message: `安装包 ${packageName} 失败: ${error.message}`,
      error: error.message
    }
  }
})

ipcMain.handle('listPythonPackagesWithEnvironment', async (event, environment = 'safe') => {
  try {
    let result
    if (environment === 'trusted') {
      result = await trustedPythonService.listPackages()
    } else {
      result = await pythonService.listPackages()
    }
    return result
  } catch (error: any) {
    return {
      success: false,
      error: error.message
    }
  }
})

ipcMain.handle('executePython', async (event, params) => {
  logInfo('main', 'executePython requested')
  
  try {
    if (!params) {
      console.error('[主进程] 错误: 参数为空')
      return {
        success: false,
        error: '参数不能为空',
        timestamp: Date.now()
      }
    }
    
    const { code, environment, cwd } = params
    logInfo('main', `executePython: env=${environment ?? null} codeChars=${code?.length || 0}`)
    
    if (!code || typeof code !== 'string') {
      return {
        success: false,
        error: '代码内容不能为空',
        timestamp: Date.now()
      }
    }
    
    // 归一化沙箱模式：统一策略解析（三态字符串 'safe'/'workspace'/'trusted'，
    // 兼容旧 boolean（true=trusted, false=safe）；未知输入 fail-closed 到 safe）
    const policy = resolvePolicy(environment, { workspaceRoot: cwd })
    const sandboxMode = policy.mode
    const enforcementReport = pythonEnforcementReport(policy)
    
    logInfo('main', `python sandbox: mode=${sandboxMode} backend=${enforcementReport.backend} enforcement=${enforcementReport.enforcement}`)
    try {
      // danger-full-access → 直接执行；read-only/workspace-write → 解释器级检查（保留旧 python-service 三态别名）
      const result = sandboxMode === 'danger-full-access'
        ? await trustedPythonService.executeCode(code, '', cwd)
        : await pythonService.executeCode(code, '', cwd, policy.legacyMode as 'safe' | 'workspace')
      
      logInfo('main', `${sandboxMode} python finished`, {
        success: result.success,
        outputLength: result.output?.length || 0,
        error: result.error?.substring(0, 100) || '无错误'
      })
      return {
        success: result.success,
        result: result.result,
        output: result.output,
        error: result.error,
        logs: result.logs,
        executionTime: result.executionTime,
        rawOutput: result.rawOutput,
        // Python 进程的工作目录（默认 store.root，未提供时为主进程 cwd）
        cwd: cwd || process.cwd(),
        // 沙箱策略报告（路线图 2.5：统一策略解析 + enforcement 报告）
        sandbox: policy,
        enforcementReport,
      }
    } catch (error: any) {
      console.error(`[主进程] ${sandboxMode} 环境执行异常:`, error)
      return {
        success: false,
        error: `${sandboxMode} 环境执行异常: ${error.message}`,
        stack: error.stack,
        timestamp: Date.now()
      }
    }
  } catch (error: any) {
    console.error('[主进程] IPC处理器异常:', error)
    return {
      success: false,
      error: `IPC处理器异常: ${error.message}`,
      stack: error.stack,
      timestamp: Date.now()
    }
  }
})

ipcMain.handle('executeShell', async (event, params) => {
  logInfo('main', 'executeShell requested')
  try {
    const { command, cwd, environment } = params || {}
    if (!command || typeof command !== 'string') {
      return { success: false, error: '命令不能为空' }
    }
    // 沙箱策略统一（路线图 2.5）：shell 是最高危执行面，仅 trusted 放行（fail-closed）
    const policy = resolvePolicy(environment, { workspaceRoot: cwd })
    if (!isShellAllowed(policy)) {
      const msg = `shell 执行被策略拒绝：当前模式 ${policy.mode}（direct-shell 后端仅在 danger-full-access 下放行）。` +
        `可在当前聊天输入区切换权限，或由工具发起一次性审批。`
      console.warn(`[主进程] ${msg}`)
      return { success: false, error: msg, sandbox: policy, enforcementReport: shellEnforcementReport(policy), denied: true }
    }
    const result = await shellService.executeCommand(command, { cwd })
    logInfo('main', 'shell finished', {
      success: result.success,
      stdoutLength: result.stdout?.length || 0,
      stderrLength: result.stderr?.length || 0,
      exitCode: result.exitCode,
      executionTime: result.executionTime
    })
    return {
      ...result,
      // 工作目录（默认工作区根目录，未提供时为主进程 cwd）
      cwd: cwd || process.cwd(),
      sandbox: policy,
      enforcementReport: shellEnforcementReport(policy),
    }
  } catch (error: any) {
    console.error('[主进程] shell 执行异常:', error)
    return { success: false, error: `shell 执行异常: ${error.message}` }
  }
})

// ==================== 后台 shell 任务（主页顶栏「后台命令」面板） ====================
// 只读列表 + 停止；输出是"看而不取"的（不影响模型 job_output 的消费游标）。
ipcMain.handle('shell-jobs:list', () => {
  try { return { ok: true, jobs: listShellJobsForUi() } } catch (e: any) { return { ok: false, jobs: [], error: e?.message || String(e) } }
})
ipcMain.handle('shell-jobs:kill', (_event, id: string) => killShellJobForUi(String(id || '')))
ipcMain.handle('shell-jobs:dismiss', (_event, id: string) => dismissShellJobForUi(String(id || '')))

// ==================== 终端（主页右侧栏「终端」标签：真 PTY） ====================
// 与上面的 executeShell 不同：终端是人自己敲命令的交互界面，**不看安全策略**，任何档位都放行；
// 走 node-pty 提供 TTY：交互式程序、颜色、Ctrl+C 都正常。通道 terminal:create/write/resize/kill（见 terminal-service.ts）
registerTerminalIpc()

// ==================== 工作区文本搜索（供 agent search_files 工具，借鉴 Codex code_search / grep） ====================
// 默认跳过依赖/构建/版本控制目录，避免搜索结果被污染
const SEARCH_IGNORE_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', 'dist', 'dist-electron', 'release', '.vscode', '.idea', '__pycache__', '.venv', 'venv', 'out', 'build', 'coverage', 'target', 'miniprogram_npm', '.mypy_cache', '.pytest_cache'])
const SEARCH_BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.pdf', '.zip', '.rar', '.7z', '.exe', '.dll', '.so', '.dylib', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.mp4', '.mp3', '.wav', '.db', '.sqlite', '.node', '.wasm'])

ipcMain.handle('searchInWorkspace', async (event, params) => {
  try {
    const { root, query, path: subPath, filePattern, maxResults = 30, matchFileName = true, maxFileSizeMB = 2 } = params || {}
    if (!root || typeof root !== 'string') return { success: false, error: '缺少工作区根目录 root' }
    if (!query || typeof query !== 'string' || !query.trim()) return { success: false, error: '缺少搜索关键词 query' }
    const results = await searchTextInWorkspace(root, query.trim(), {
      subPath, filePattern, maxResults, matchFileName, maxFileSizeMB
    })
    return { success: true, results }
  } catch (error: any) {
    console.error('[主进程] searchInWorkspace 异常:', error)
    return { success: false, error: `搜索异常: ${error.message}` }
  }
})

// 递归遍历工作区，返回匹配 query 的文件/行（内容匹配为主，文件名匹配为补充）
async function searchTextInWorkspace(
  root: string,
  query: string,
  opts: { subPath?: string; filePattern?: string; maxResults?: number; matchFileName?: boolean; maxFileSizeMB?: number }
): Promise<any[]> {
  const baseDir = opts.subPath ? path.join(root, opts.subPath) : root
  if (!fs.existsSync(baseDir)) return []
  const results: any[] = []
  const maxResults = opts.maxResults || 30
  const maxFileSize = (opts.maxFileSizeMB || 2) * 1024 * 1024
  const queryLower = query.toLowerCase()

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 12 || results.length >= maxResults) return
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (results.length >= maxResults) return
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SEARCH_IGNORE_DIRS.has(entry.name)) continue
        await walk(full, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      // 扩展名过滤
      const ext = path.extname(entry.name).toLowerCase()
      if (opts.filePattern) {
        const pattern = opts.filePattern.toLowerCase().replace(/^\./, '')
        if (ext !== '.' + pattern) continue
      }
      if (SEARCH_BINARY_EXT.has(ext)) continue
      const rel = path.relative(root, full).split(path.sep).join('/')

      // 内容匹配（逐行）
      let contentMatched = false
      try {
        const stat = await fs.promises.stat(full)
        if (stat.size <= maxFileSize) {
          const content = await fs.promises.readFile(full, 'utf8')
          const lines = content.split(/\r?\n/)
          for (let i = 0; i < lines.length; i++) {
            if (results.length >= maxResults) return
            const line = lines[i]
            if (line.toLowerCase().includes(queryLower)) {
              contentMatched = true
              results.push({
                file: rel,
                type: 'content',
                lineNumber: i + 1,
                line: line.substring(0, 400),
                preview: line.trim().substring(0, 200),
                matches: 1
              })
            }
          }
        }
      } catch {
        // 忽略二进制/编码读取失败
      }
      // 文件名匹配（内容未命中时补充，帮助定位）
      if (!contentMatched && opts.matchFileName !== false && entry.name.toLowerCase().includes(queryLower)) {
        if (results.length >= maxResults) return
        results.push({ file: rel, type: 'filename', lineNumber: 0, line: '', preview: entry.name, matches: 1 })
      }
    }
  }

  await walk(baseDir, 0)
  return results.slice(0, maxResults)
}

ipcMain.handle('checkPythonInstallation', async () => {
  return await pythonService.checkInstallation()
})

ipcMain.handle('validatePythonCode', async (event, code) => {
  return pythonService.validateCodeSecurity(code)
})

// ==================== Agent Skills 功能 ====================
// 技能多根发现与变更监听由 skill-service 统一管理（docs/subsystems/skills.md）：
// loadSkills 委托 skillService（兼容 string | string[] 传参，行为不变），
// 目录变更经 skill:change 事件推送给渲染进程。

ipcMain.handle('loadSkills', async (event, skillsPath) => {
  try {
    const roots = Array.isArray(skillsPath) ? skillsPath : [skillsPath]
    skillService.setRoots(roots)
    return skillService.list()
  } catch (error) {
    console.error('加载技能失败:', error)
    throw error
  }
})

ipcMain.handle('previewSkill', async (event, skillPath) => {
  try {
    const skillMdPath = path.join(skillPath, 'SKILL.md')
    if (!fs.existsSync(skillMdPath)) {
      throw new Error('SKILL.md 不存在')
    }
    
    const content = fs.readFileSync(skillMdPath, 'utf8')
    const metadata = parseSkillMetadata(content)
    
    const files = fs.readdirSync(skillPath).filter(f => {
      const filePath = path.join(skillPath, f)
      return fs.statSync(filePath).isFile()
    })
    
    return {
      metadata: metadata || {},
      content: content,
      files: files
    }
  } catch (error) {
    console.error('预览技能失败:', error)
    throw error
  }
})

ipcMain.handle('getSkillFile', async (event, skillPath, filename) => {
  try {
    const filePath = path.join(skillPath, filename)
    const realSkillPath = fs.realpathSync(skillPath)
    const realFilePath = fs.realpathSync(filePath)
    
    if (!realFilePath.startsWith(realSkillPath)) {
      throw new Error('不允许访问技能文件夹外的文件')
    }
    
    if (!fs.existsSync(filePath)) {
      throw new Error('文件不存在')
    }
    
    const stats = fs.statSync(filePath)
    if (stats.isDirectory()) {
      throw new Error('不能读取文件夹')
    }
    
    const ext = path.extname(filePath).toLowerCase()
    if (ext === '.py' || ext === '.js' || ext === '.json' || ext === '.txt' || ext === '.md') {
      const content = fs.readFileSync(filePath, 'utf8')
      return { type: 'text', content }
    } else {
      return { type: 'binary', path: filePath }
    }
  } catch (error) {
    console.error('读取技能文件失败:', error)
    throw error
  }
})

ipcMain.handle('executeSkillScript', async (event, skillPath, scriptName, args = []) => {
  try {
    const scriptPath = path.join(skillPath, 'scripts', scriptName)
    const realSkillPath = fs.realpathSync(skillPath)
    const realScriptPath = fs.realpathSync(scriptPath)
    
    if (!realScriptPath.startsWith(realSkillPath)) {
      throw new Error('不允许执行技能文件夹外的脚本')
    }
    
    if (!fs.existsSync(scriptPath)) {
      throw new Error('脚本不存在')
    }
    
    const stats = fs.statSync(scriptPath)
    if (stats.isDirectory()) {
      throw new Error('不能执行文件夹')
    }
    
    const ext = path.extname(scriptPath).toLowerCase()
    
    if (ext === '.py') {
      const code = fs.readFileSync(scriptPath, 'utf8')
      const result = await pythonService.executeCode(code)
      return result
    } else if (ext === '.js') {
      const code = fs.readFileSync(scriptPath, 'utf8')
      try {
        const func = new Function('args', code)
        const result = func(args)
        return { success: true, result }
      } catch (error: any) {
        return { success: false, error: error.message }
      }
    } else if (ext === '.sh' || ext === '.bat') {
      const { exec } = require('child_process')
      return new Promise((resolve) => {
        exec(`"${scriptPath}" ${args.join(' ')}`, (error: any, stdout: any, stderr: any) => {
          if (error) {
            resolve({ success: false, error: error.message, stderr })
          } else {
            resolve({ success: true, output: stdout })
          }
        })
      })
    } else {
      throw new Error(`不支持的脚本类型: ${ext}`)
    }
  } catch (error: any) {
    console.error('执行技能脚本失败:', error)
    return { success: false, error: error.message }
  }
})

ipcMain.handle('writeFile', async (event, filePath, content) => {
  logInfo('main', `write-file requested: ${filePath}`)
  
  try {
    if (!filePath) {
      throw new Error('文件路径不能为空')
    }
    
    const directory = path.dirname(filePath)
    if (!fs.existsSync(directory)) {
      logInfo('main', `creating directory: ${directory}`)
      fs.mkdirSync(directory, { recursive: true })
    }
    
    fs.writeFileSync(filePath, content, 'utf8')
    markSelfWrite(filePath)
    
    logInfo('main', `file written: ${filePath}`)
    return {
      success: true,
      path: filePath
    }
  } catch (error: any) {
    console.error(`[主进程] 写入文件失败: ${filePath}`, error)
    return {
      success: false,
      error: error.message
    }
  }
})

/**
 * 按 base64 写文件（二进制内容，如技能 / 插件商店包里的图片）。
 * `writeFile` 只支持 utf8，二进制必须走这条，否则内容会被破坏。
 */
ipcMain.handle('writeBase64', async (event, filePath, base64) => {
  try {
    if (!filePath) throw new Error('文件路径不能为空')
    const directory = path.dirname(filePath)
    if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(filePath, Buffer.from(String(base64 || ''), 'base64'))
    markSelfWrite(filePath)
    return { success: true, path: filePath }
  } catch (error: any) {
    console.error(`[主进程] 写入二进制文件失败: ${filePath}`, error)
    return { success: false, error: error.message }
  }
})

ipcMain.handle('ensureDir', async (event, dirPath) => {
  try {
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true })
      logInfo('main', `directory created: ${dirPath}`)
    }
    return { success: true }
  } catch (error: any) {
    console.error(`[主进程] 创建目录失败: ${dirPath}`, error)
    return { success: false, error: error.message }
  }
})

// ==================== 文件重命名 ====================

ipcMain.handle('renameFile', async (event, oldPath: string, newName: string) => {
  try {
    if (!fs.existsSync(oldPath)) {
      return { success: false, error: '文件不存在' };
    }

    const dir = path.dirname(oldPath);
    const newPath = path.join(dir, newName);

    if (fs.existsSync(newPath)) {
      return { success: false, error: '目标文件已存在' };
    }

    fs.renameSync(oldPath, newPath);
    return { success: true, newPath };
  } catch (error: any) {
    console.error('重命名失败:', error);
    return { success: false, error: error.message };
  }
});

// ==================== 文件移动（拖拽） ====================

ipcMain.handle('moveFile', async (event, sourcePath: string, targetDir: string) => {
  try {
    if (!fs.existsSync(sourcePath)) {
      return { success: false, error: '源文件不存在' };
    }
    if (!fs.existsSync(targetDir)) {
      return { success: false, error: '目标文件夹不存在' };
    }

    const fileName = path.basename(sourcePath);
    const newPath = path.join(targetDir, fileName);

    if (fs.existsSync(newPath)) {
      return { success: false, error: '目标位置已存在同名文件' };
    }

    fs.renameSync(sourcePath, newPath);
    return { success: true, newPath };
  } catch (error: any) {
    console.error('移动文件失败:', error);
    return { success: false, error: error.message };
  }
});

// ==================== 文件系统监听 ====================

let watchers: fs.FSWatcher[] = [];
let watchTimeout: NodeJS.Timeout | null = null;
/** 一次防抖窗口内累积的「发生变化的目录」：渲染层据此只刷新对应节点，不做整树重扫 */
let pendingWatchDirs = new Set<string>();
let pendingWatchType = 'change';

// 关闭所有文件夹监听
function closeAllWatchers() {
  for (const w of watchers) {
    try { w.close(); } catch (_) {}
  }
  watchers = [];
}

// 启动文件夹监听（支持单个路径或路径数组：多工作区）
ipcMain.handle('startWatching', async (event, folderPath: string | string[]) => {
  try {
    // 停止之前的监听
    closeAllWatchers();
    pendingWatchDirs = new Set();

    const paths = (Array.isArray(folderPath) ? folderPath : [folderPath])
      .filter((p: string) => p && fs.existsSync(p));
    if (!paths.length) {
      return { success: true };
    }

    for (const p of paths) {
      let w: fs.FSWatcher
      try {
        w = fs.watch(p, { recursive: true }, (eventType, filename) => {
          // filename 可能为 null（平台差异）；递归监听时它是相对被监听根的子路径
          const rel = filename ? String(filename) : ''
          const changedDir = rel ? path.dirname(path.join(p, rel)) : p
          // 目录列表缓存失效：改动目录本身与父目录（新建/删除/改名会改父目录 mtime，
          // 但事件到下一次 listDir 之间仍可能命中旧缓存）
          invalidateDirCache(changedDir)
          pendingWatchDirs.add(changedDir)
          if (eventType === 'rename') pendingWatchType = 'rename'

          // 防抖：避免短时间内多次触发（连续写入时以最后一次为准，期间变更的目录会累积）
          if (watchTimeout) clearTimeout(watchTimeout);
          watchTimeout = setTimeout(() => {
            const dirs = [...pendingWatchDirs]
            pendingWatchDirs = new Set()
            // 通知渲染进程文件系统变化。
            // dir/dirs = 发生变化的目录：渲染层只刷新这些目录对应的树节点；
            // 未展开的目录无需处理（下次展开时会重新 listDir）。
            if (win && !win.isDestroyed()) {
              win.webContents.send('fileSystemChanged', {
                type: pendingWatchType,
                file: rel || null,
                folder: p,
                dir: dirs[0] || p,
                dirs,
              });
            }
            watchTimeout = null;
            pendingWatchType = 'change';
          }, 300);
        });
      } catch (e: any) {
        // 单个根监听失败（权限 / 不支持递归监听的路径）不影响其它根
        console.warn('[watch] 无法监听目录:', p, e?.message || e)
        continue
      }
      watchers.push(w);
    }

    return { success: true };
  } catch (error: any) {
    console.error('启动文件监听失败:', error);
    return { success: false, error: error.message };
  }
});

// 停止文件监听
ipcMain.handle('stopWatching', async () => {
  try {
    closeAllWatchers();
    if (watchTimeout) {
      clearTimeout(watchTimeout);
      watchTimeout = null;
    }
    // 树缓存跨面板切换保留：重开时由顶层签名 + 目录 mtime 指纹廉价校验，
    // 数据未变则直接命中缓存，避免每次切换都全量重扫数万文件并整树回传
    return { success: true };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
});

// ==================== 单文件变更监听（用于预览自动刷新） ====================

// ── 单文件变更监听（每个窗口可以各看各的文件） ──────────────────────────────
// 旧实现只有**一个全局** watcher，而且事件只发给主窗口 `win`：
// 用子窗口打开文件后，(1) 子窗口永远收不到变更事件，(2) 还会把主窗口正在看的文件监听顶掉。
// 现改为「路径 → watcher + 订阅窗口集合」：同一文件被多个窗口打开时共享一个 watcher，
// 事件按窗口各自订阅时传入的路径原样回传（渲染层用字符串比较匹配）。
interface FileWatchSubscriber {
  sender: WebContents
  /** 订阅方传入的原始路径：通知时原样带回，避免大小写 / 相对路径写法不同导致匹配失败 */
  requestPath: string
}
interface FileWatchEntry {
  watcher: fs.FSWatcher
  lastMtime: number
  timer: NodeJS.Timeout | null
  subscribers: Map<number, FileWatchSubscriber>
}

const fileWatchEntries = new Map<string, FileWatchEntry>()

/**
 * 应用自己刚写过的文件：watcher 看到这些变更时不再提示「文件已修改」。
 * 否则在软件里编辑并保存（或保存标签 / 属性写 frontmatter）后，浏览视图会立刻弹出
 * 「文件已修改，重新加载」——内容明明就是自己刚保存的。
 */
const recentSelfWrites = new Map<string, number>()
const SELF_WRITE_GRACE_MS = 3000

/** 路径归一（Windows 不区分大小写）：同一文件的不同写法共用一个 watcher */
function fileWatchKey(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** 记录一次「应用自己写盘」（在写成功之后调用） */
function markSelfWrite(filePath: string) {
  try {
    recentSelfWrites.set(fileWatchKey(filePath), Date.now())
    if (recentSelfWrites.size > 200) {
      const cutoff = Date.now() - SELF_WRITE_GRACE_MS
      for (const [k, ts] of recentSelfWrites) if (ts < cutoff) recentSelfWrites.delete(k)
    }
  } catch { /* 路径异常不影响写盘本身 */ }
}

function isRecentSelfWrite(key: string): boolean {
  const ts = recentSelfWrites.get(key)
  if (!ts) return false
  if (Date.now() - ts > SELF_WRITE_GRACE_MS) {
    recentSelfWrites.delete(key)
    return false
  }
  return true
}

function closeFileWatch(key: string) {
  const entry = fileWatchEntries.get(key)
  if (!entry) return
  if (entry.timer) clearTimeout(entry.timer)
  try { entry.watcher.close() } catch { /* 已关闭 */ }
  fileWatchEntries.delete(key)
}

/** 退订某窗口在某个文件上的监听；没有订阅者了才真正关掉 watcher */
function removeFileWatchSubscriber(key: string, id: number) {
  const entry = fileWatchEntries.get(key)
  if (!entry) return
  entry.subscribers.delete(id)
  if (entry.subscribers.size === 0) closeFileWatch(key)
}

ipcMain.handle('watchFile', async (event, filePath: string) => {
  try {
    if (!filePath || !fs.existsSync(filePath)) {
      return { success: false, error: '文件不存在' }
    }

    const key = fileWatchKey(filePath)
    let entry = fileWatchEntries.get(key)
    if (!entry) {
      const created: FileWatchEntry = {
        // 先占位，拿到 watcher 后再回填（回调里只引用 created）
        watcher: null as unknown as fs.FSWatcher,
        lastMtime: fs.statSync(filePath).mtimeMs,
        timer: null,
        subscribers: new Map(),
      }
      const onWatchEvent = (eventType: fs.WatchEventType) => {
        // change = 原地保存；rename = 原子保存（写临时文件再改名）/ 删除。
        // 原子保存如果不处理，Windows 上既收不到变更，watcher 也可能悄悄失效。
        if (eventType !== 'change' && eventType !== 'rename') return

        // 防抖
        if (created.timer) clearTimeout(created.timer)
        created.timer = setTimeout(() => {
          created.timer = null
          try {
            if (!fs.existsSync(filePath)) return
            const currentMtime = fs.statSync(filePath).mtimeMs
            // 只有 mtime 变化才通知（避免重复触发）
            if (currentMtime === created.lastMtime) return
            created.lastMtime = currentMtime
            // 自己刚保存的文件：只更新 mtime，不向各窗口发「外部变更」
            if (isRecentSelfWrite(key)) return
            for (const [id, sub] of [...created.subscribers]) {
              if (sub.sender.isDestroyed()) {
                created.subscribers.delete(id)
                continue
              }
              sub.sender.send('watchedFileChanged', { path: sub.requestPath })
            }
            if (created.subscribers.size === 0) closeFileWatch(key)
          } catch {
            /* 文件在通知前被删除 / 被占用：忽略本次 */
          } finally {
            // 原子保存后原 watch 可能已经跟丢：重新挂到当前路径上，后续保存才收得到
            if (eventType === 'rename' && fs.existsSync(filePath) && fileWatchEntries.get(key) === created) {
              try {
                created.watcher.close()
              } catch { /* 已失效 */ }
              try {
                created.watcher = fs.watch(filePath, onWatchEvent)
              } catch {
                /* 重新挂失败：下次 watchFile 会重建 */
              }
            }
          }
        }, 200)
      }
      created.watcher = fs.watch(filePath, onWatchEvent)
      fileWatchEntries.set(key, created)
      entry = created
    }

    const id = event.sender.id
    if (!entry.subscribers.has(id)) {
      // 窗口销毁时自动退订（同一窗口重复 watch 同一文件不会重复注册监听器）
      event.sender.once('destroyed', () => removeFileWatchSubscriber(key, id))
    }
    entry.subscribers.set(id, { sender: event.sender, requestPath: filePath })
    return { success: true }
  } catch (error: any) {
    console.error('启动文件监听失败:', error)
    return { success: false, error: error.message }
  }
})

ipcMain.handle('unwatchFile', async (event) => {
  try {
    // 渲染层不传路径（历史上是全局单 watcher）：退订该窗口的**全部**订阅。
    // 每个窗口同时只看一个文件，所以与旧语义一致，又不会误伤别的窗口。
    const id = event.sender.id
    for (const [key, entry] of [...fileWatchEntries]) {
      entry.subscribers.delete(id)
      if (entry.subscribers.size === 0) closeFileWatch(key)
    }
    return { success: true }
  } catch (error: any) {
    return { success: false, error: error.message }
  }
})

// 刷新多个工作区文件树（多工作区支持）
// ⚠️ 文件树已改为按目录懒加载（listDir），这里仅作为**兼容通道**保留：
// 带硬预算（节点数 / 深度），超限返回 truncated，绝不整盘扫描。
ipcMain.handle('refreshMultiTree', async (event, folderPaths: string[]) => {
  try {
    const paths = (Array.isArray(folderPaths) ? folderPaths : [])
      .filter((p: string) => p && fs.existsSync(p));
    const { tree, truncated, version } = await boundedTreeScan(paths)
    return { success: true, unchanged: false, tree, version, truncated };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
});

// ==================== ASR 语音识别 - 全局快捷键 ====================

let registeredASRShortcut: string | null = null

// 注册 ASR 全局快捷键
ipcMain.handle('registerASRShortcut', async (event, shortcut: string) => {
  // 先注销旧的快捷键
  if (registeredASRShortcut) {
    globalShortcut.unregister(registeredASRShortcut)
    registeredASRShortcut = null
  }
  
  // 只校验快捷键**本身**，不要连主窗口一起要求：系统级快捷键注册根本不需要窗口。
  // 踩过的坑：以文件关联（双击 .md / 图片等）启动时按设计**不建主窗口**（见 whenReady 里的
  // needsMainWindow），只开「文件独立窗口」，win 恒为 null；而文件窗口的 App.vue 同样会
  // initGlobalVoice → syncShortcut，于是这里的 `!win` 让主键和两组备选**全部**报
  // 「无效的快捷键」——用户看到「注册失败（备选组合也不可用）：无效的快捷键」，
  // 以为是组合冲突，实际组合是好的。同理适用于「主窗口已关、只剩文件窗口」的情形。
  const accel = String(shortcut || '').trim()
  if (!accel) return { success: false, error: '无效的快捷键' }
  
  try {
    // 将快捷键格式转换为 Electron 格式
    // 例如: "Ctrl+Shift+Space" -> "Ctrl+Shift+Space"
    // 注意：Alt+Space 是 Windows 系统菜单快捷键，会造成冲突
    // Electron 的 globalShortcut 不支持按键弹起检测，
    // 所以使用按下/弹起切换模式
    const electronShortcut = accel
      .replace('Win', 'CommandOrControl')
    
    const success = globalShortcut.register(electronShortcut, () => {
      // 长按模式由 uiohook 同时处理 keydown/keyup；globalShortcut 在启用长按后会注销，
      // 这里再兜一层，避免注销前的极短窗口里重复触发。
      if (asrHoldMode) return
      // 按下快捷键时，通知渲染进程切换 ASR 状态。
      // 投递给「当前聚焦的那个窗口」：全局语音输入在每个窗口各自初始化，谁在前台就把热键给谁
      // （于是在设置窗口 / 文件窗口 / 浏览器 Agent 窗口里也能直接说话输入当前焦点所在的输入框），
      // 没有聚焦窗口时退回主窗口；主窗口不存在（例如只开了文件窗口）则退回任意存活窗口 ——
      // 否则按了没反应，反而像是注册失败。
      // 已经有一个语音会话在跑（可能是系统级听写，宿主在主窗口）：
      // 此时无论焦点跑到哪个窗口，热键都应该是「结束本次会话」，而不是在另一个窗口再起一套录音。
      if (lastVoiceState?.phase && lastVoiceState.phase !== 'idle' && voiceHostWebContentsId != null) {
        const host = webContents.fromId(voiceHostWebContentsId)
        if (host && !host.isDestroyed()) {
          host.send('asr-shortcut-toggle', { system: lastVoiceState.mode === 'system' })
          return
        }
      }

      const focused = BrowserWindow.getFocusedWindow()
      // 前台不是本应用（或只有我们的非激活悬浮窗 / 窗口已隐藏/最小化）→ 本次是「系统级听写」：
      // 识别结果由主进程粘贴到当前前台应用，而不是写进应用内 DOM。
      // 隐藏窗口在某些平台仍可能被 getFocusedWindow() 返回；不额外判可见性的话，
      // 会走 DOM 路径并可能把字写进一个用户根本看不见的输入框。
      const focusedUsable = !!focused
        && !isVoiceOverlayWindow(focused)
        && focused.isVisible()
        && !focused.isMinimized()
      const system = !focusedUsable
      const target = (focusedUsable ? focused : null)
        || (win && !win.isDestroyed() ? win : null)
        || BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && !isVoiceOverlayWindow(w))

      // 长按模式：先等 300ms。按得极短（误触/短按）时不启动录音，也不弹面板，
      // 让这个按键保持系统原本的行为；真正按住超过阈值才通知渲染层开始。
      if (system && asrHoldMode) {
        if (holdKeyHeld) return
        holdKeyHeld = true
        const targetWin = target
        if (!targetWin || targetWin.isDestroyed()) return
        holdStartTimer = setTimeout(() => {
          holdStartTimer = null
          if (!targetWin.isDestroyed()) {
            targetWin.webContents.send('asr-shortcut-toggle', { system: true })
          }
        }, HOLD_START_DELAY_MS)
        return
      }

      target?.webContents?.send('asr-shortcut-toggle', { system })
    })
    
    if (success) {
      registeredASRShortcut = accel
      return { success: true }
    } else {
      // register() 返回 false 有两种原因：被别的软件占用，或 Electron 不认这个按键名；
      // 不写清「也可能是组合不受支持」时，用户只会反复换组合而找不到原因。
      return { success: false, error: '快捷键注册失败，可能已被其它软件占用，或系统不支持该组合' }
    }
  } catch (error: any) {
    return { success: false, error: error.message }
  }
})

// 注销 ASR 全局快捷键
ipcMain.handle('unregisterASRShortcut', async () => {
  if (registeredASRShortcut) {
    globalShortcut.unregister(registeredASRShortcut)
    logInfo('ASR', `global shortcut unregistered: ${registeredASRShortcut}`)
    registeredASRShortcut = null
  }
  return { success: true }
})

// 获取当前 ASR 快捷键状态
ipcMain.handle('getASRShortcutStatus', async () => {
  return {
    // 长按模式走 uiohook，不注册 globalShortcut，但热键仍然有效
    registered: !!registeredASRShortcut || asrHoldMode,
    shortcut: registeredASRShortcut || (asrHoldMode ? asrHoldShortcut : null)
  }
})

// ==================== 长按说话：全局 keyup 监听 ====================

let asrHoldMode = false
let asrHoldKeycode: number | null = null
let asrHookStarted = false
let asrHookAttached = false
let asrHookError = ''
/** 按键松开时语音会话还没上报 active（启动竞态）：在状态到达后补发一次 stop */
let holdReleasePendingUntil = 0
/** 长按模式的「最短按住时间」：低于这个时长视为误触/短按，不启动录音和面板 */
const HOLD_START_DELAY_MS = 300
let holdKeyHeld = false
let holdStartTimer: NodeJS.Timeout | null = null
/** 长按模式使用的快捷键（此时 globalShortcut 会注销，完全由 uiohook 检测） */
let asrHoldShortcut = ''
/** CapsLock 作快捷键：按下会切换系统状态，长按触发听写时需补按一次恢复 */
let holdCapsToggled = false
/** 注入 CapsLock 恢复时，忽略 uiohook 自己产生的按键事件 */
let ignoreHoldEventsUntil = 0

/** 把快捷键里的主键（如 Ctrl+Shift+F9 的 F9）映射成 uiohook 的 keycode */
function mainKeycodeOf(accelerator: string): number | null {
  const key = String(accelerator || '').split('+').pop()?.trim()
  if (!key) return null
  const normalized = /^f\d{1,2}$/i.test(key)
    ? key.toUpperCase()
    : (key.length === 1 ? key.toUpperCase() : key)
  const aliases: Record<string, string> = {
    ' ': 'Space',
    Spacebar: 'Space',
    Esc: 'Escape',
    Return: 'Enter',
    Del: 'Delete',
    Ins: 'Insert',
    PgUp: 'PageUp',
    PgDn: 'PageDown',
    Up: 'ArrowUp',
    Down: 'ArrowDown',
    Left: 'ArrowLeft',
    Right: 'ArrowRight',
  }
  const name = aliases[normalized] || normalized
  const code = loadUiohook()?.UiohookKey?.[name]
  return typeof code === 'number' ? code : null
}

/** 当前快捷键要求的修饰键是否与这次按键完全一致 */
function matchesHoldShortcut(e: { ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean; metaKey?: boolean }): boolean {
  const parts = asrHoldShortcut.split('+').map(p => p.trim().toLowerCase())
  const cmdOrCtrl = parts.includes('commandorcontrol')
  const wantCtrl = parts.includes('ctrl') || parts.includes('control') || (cmdOrCtrl && process.platform !== 'darwin')
  const wantMeta = parts.includes('meta') || parts.includes('command') || (cmdOrCtrl && process.platform === 'darwin')
  const wantShift = parts.includes('shift')
  const wantAlt = parts.includes('alt')
  return !!e.ctrlKey === wantCtrl
    && !!e.shiftKey === wantShift
    && !!e.altKey === wantAlt
    && !!e.metaKey === wantMeta
}

/** 应用窗口在前台时不走系统长按逻辑，交给窗口自己的 keydown/keyup */
function voiceFocusedWindowUsable(): BrowserWindow | null {
  const focused = BrowserWindow.getFocusedWindow()
  if (!focused || isVoiceOverlayWindow(focused)) return null
  if (!focused.isVisible() || focused.isMinimized()) return null
  return focused
}

function restoreCapsLockIfNeeded(): void {
  if (!holdCapsToggled) return
  holdCapsToggled = false
  // 长按 CapsLock 触发听写时，按下那一下已经切换了大小写；这里补按一次恢复原状态。
  ignoreHoldEventsUntil = Date.now() + 500
  const api = loadUiohook()
  if (!api) return
  try { api.uIOhook.keyTap(api.UiohookKey.CapsLock) } catch { /* 忽略 */ }
}

function onGlobalKeydownForHold(e: { keycode?: number; ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean; metaKey?: boolean }): void {
  if (!asrHoldMode || asrHoldKeycode == null) return
  if (Date.now() < ignoreHoldEventsUntil) return
  if (Number(e?.keycode) !== asrHoldKeycode) return
  if (!matchesHoldShortcut(e)) return
  if (holdKeyHeld) return
  // 已经有一个会话（例如上一次卡住）→ 不再叠加
  if (lastVoiceState?.phase && lastVoiceState.phase !== 'idle') return

  holdKeyHeld = true
  holdCapsToggled = asrHoldKeycode === (loadUiohook()?.UiohookKey.CapsLock as number)
  // 长按模式完全由这里处理（窗口内也已让行）：前台是本应用就走 DOM 落点，否则走系统粘贴
  const focusedUsable = voiceFocusedWindowUsable()
  const system = !focusedUsable
  const target = focusedUsable
    || (win && !win.isDestroyed() ? win : null)
    || BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && !isVoiceOverlayWindow(w))
  if (!target || target.isDestroyed()) {
    holdKeyHeld = false
    restoreCapsLockIfNeeded()
    return
  }

  // 短按（<300ms）不启动：不清除系统按键行为，CapsLock 仍按正常逻辑切换
  holdStartTimer = setTimeout(() => {
    holdStartTimer = null
    // 超过阈值 = 确实在长按听写，先把 CapsLock 切换恢复掉，避免录制期间大小写被改
    restoreCapsLockIfNeeded()
    if (!target.isDestroyed()) {
      target.webContents.send('asr-shortcut-toggle', { system })
    }
  }, HOLD_START_DELAY_MS)
}

function onGlobalKeyupForHold(e: { keycode?: number }): void {
  if (Date.now() < ignoreHoldEventsUntil) {
    // 恢复 CapsLock 的注入事件也会走这里；匹配到主键就清掉按住标记，
    // 否则下一次真实按键会被 holdKeyHeld 永久挡住。
    if (asrHoldKeycode != null && Number(e?.keycode) === asrHoldKeycode) holdKeyHeld = false
    return
  }
  if (!asrHoldMode || asrHoldKeycode == null) return
  if (Number(e?.keycode) !== asrHoldKeycode) return
  holdKeyHeld = false
  // 还没到最短按住时间：这是短按，取消启动；不弹面板、不录音。
  // 注意不要恢复 CapsLock——这次短按本来就该按系统默认行为切换大小写。
  if (holdStartTimer) {
    clearTimeout(holdStartTimer)
    holdStartTimer = null
    holdReleasePendingUntil = 0
    holdCapsToggled = false
    return
  }
  if (!lastVoiceState || lastVoiceState.phase === 'idle') {
    // 会话可能还在异步启动（模型/麦克风预热）：记下这次松开，等 active 状态到了立刻补 stop
    holdReleasePendingUntil = Date.now() + 1500
    return
  }
  if (voiceHostWebContentsId == null) return
  const host = webContents.fromId(voiceHostWebContentsId)
  if (!host || host.isDestroyed()) return
  try { host.send('asr-hold-stop') } catch { /* 忽略 */ }
}

function startAsrHoldHook(): boolean {
  if (asrHookStarted) return true
  const api = loadUiohook()
  if (!api) {
    asrHookStarted = false
    asrHookError = uiohookLoadError || '全局按键监听不可用'
    return false
  }
  try {
    if (!asrHookAttached) {
      api.uIOhook.on('keydown', onGlobalKeydownForHold)
      api.uIOhook.on('keyup', onGlobalKeyupForHold)
      asrHookAttached = true
    }
    api.uIOhook.start()
    asrHookStarted = true
    asrHookError = ''
    return true
  } catch (e: any) {
    asrHookStarted = false
    asrHookError = String(e?.message || e)
    if (asrHookAttached) {
      try { api.uIOhook.off('keydown', onGlobalKeydownForHold) } catch { /* 忽略 */ }
      try { api.uIOhook.off('keyup', onGlobalKeyupForHold) } catch { /* 忽略 */ }
      asrHookAttached = false
    }
    logWarn('ASR', `long-press hook failed: ${asrHookError}`)
    return false
  }
}

function stopAsrHoldHook(): void {
  holdKeyHeld = false
  if (holdStartTimer) { clearTimeout(holdStartTimer); holdStartTimer = null }
  restoreCapsLockIfNeeded()
  if (!asrHookStarted) return
  const api = loadUiohook()
  if (!api) { asrHookStarted = false; return }
  try { api.uIOhook.stop() } catch { /* 忽略 */ }
  asrHookStarted = false
}

// 渲染层在「设置 → 语音 → 输入 → 触发方式」变化时调用
ipcMain.handle('asr:set-hold-mode', async (_event, payload?: { enabled?: boolean; shortcut?: string }) => {
  const requested = !!payload?.enabled
  asrHoldMode = false
  if (!requested) {
    asrHoldKeycode = null
    asrHoldShortcut = ''
    stopAsrHoldHook()
    return { success: true, supported: true }
  }
  asrHoldShortcut = String(payload?.shortcut || '')
  // 原生监听模块不可用（如 Linux arm64 预编译架构不匹配）→ 明确告诉界面退回单点模式，
  // 不要抛出异常（异常会打断 ASR 设置页，而长按只是可选的增强功能）。
  if (!loadUiohook()) {
    stopAsrHoldHook()
    return { success: false, supported: false, error: uiohookLoadError || '全局按键监听不可用，请使用单点开关' }
  }
  // Wayland 下 libuiohook 拿不到原生全局按键（XWayland 也只看得到 X11 窗口），
  // 强行开启会表现为「松手停不下来」，因此直接退回单点开关。
  if (process.platform === 'linux' && /wayland/i.test(String(process.env.XDG_SESSION_TYPE || ''))) {
    stopAsrHoldHook()
    return { success: false, supported: false, error: 'Wayland 不支持全局按键抬起监听，请使用单点开关' }
  }
  asrHoldKeycode = mainKeycodeOf(String(payload?.shortcut || ''))
  if (asrHoldKeycode == null) {
    stopAsrHoldHook()
    return { success: false, supported: false, error: '当前快捷键不支持长按识别' }
  }
  const ok = startAsrHoldHook()
  asrHoldMode = ok
  // 长按模式必须注销 globalShortcut：否则系统收不到 CapsLock 等按键，
  // 短按就无法执行它本来的功能（大写键不能切换大小写）。改由 uiohook 检测按下/抬起。
  if (ok && registeredASRShortcut) {
    try { globalShortcut.unregister(registeredASRShortcut) } catch { /* 忽略 */ }
    registeredASRShortcut = null
  }
  return {
    success: ok,
    supported: ok,
    error: ok ? undefined : (asrHookError || '全局按键监听启动失败（Linux Wayland 可能不支持）'),
  }
})

// ==================== 系统级听写：把识别文本粘贴到前台应用 ====================

// 当前语音会话的「宿主窗口」：谁在跑 ASR，状态就由谁发上来。
// 独立悬浮窗只负责显示，不跑 ASR；它把「结束 / 取消」动作回传给这个宿主。
let voiceHostWebContentsId: number | null = null
let lastVoiceState: any = null

ipcMain.handle('system-dictation:status', async () => systemDictationStatus())

ipcMain.handle('system-dictation:inject', async (_event, payload?: { text?: string; restoreClipboard?: boolean }) => {
  const text = String(payload?.text ?? '')
  // 如果录音期间用户把焦点切回了本应用（主窗口 / 设置 / 悬浮窗），
  // 再发 Ctrl+V 会粘到我们自己窗口里。此时不粘贴，把文字留在剪贴板让用户手动处理。
  const focused = BrowserWindow.getFocusedWindow()
  if (focused && focused.isVisible() && !focused.isMinimized() && !isVoiceOverlayWindow(focused)) {
    return {
      success: false,
      copied: true,
      error: '本应用窗口在前台，已跳过系统粘贴（文字已复制到剪贴板）',
    }
  }
  const result = await injectSystemText(text, {
    restoreClipboard: payload?.restoreClipboard !== false,
  })
  if (!result.success) {
    logWarn('ASR', `system dictation inject failed: ${result.error || 'unknown'}`)
  }
  return result
})

// 渲染层（语音宿主）每次状态变化都会发上来；主进程据此显示 / 隐藏系统悬浮窗。
ipcMain.on('voice:state', (event, state?: any) => {
  const active = (state?.phase && state.phase !== 'idle')
    || (state?.mode === 'system' && !!state?.notice)
  if (active) {
    voiceHostWebContentsId = event.sender.id
    lastVoiceState = state
    updateVoiceOverlay(state)
    // 长按模式：若按键在 active 状态上报前就已松开，这里补发 stop（DOM / system 都适用）
    if (asrHoldMode && holdReleasePendingUntil && Date.now() <= holdReleasePendingUntil) {
      holdReleasePendingUntil = 0
      const host = webContents.fromId(event.sender.id)
      if (host && !host.isDestroyed()) {
        try { host.send('asr-hold-stop') } catch { /* 忽略 */ }
      }
    }
    return
  }
  // 只有当前宿主发来的「空闲」才允许收起悬浮窗：
  // 其它窗口初始化时也会发 idle，不能让它把正在进行的系统听写关掉。
  if (event.sender.id === voiceHostWebContentsId) {
    lastVoiceState = state
    updateVoiceOverlay(state)
  }
})

// 悬浮窗加载完成后补发一次当前状态（它可能比会话晚创建）
ipcMain.on('voice:overlay-ready', (event) => {
  if (lastVoiceState) {
    try { event.sender.send('voice:overlay-state', lastVoiceState) } catch { /* 忽略 */ }
  }
})

// 悬浮窗上的按钮（目前整窗鼠标穿透，保留通道以便以后做可交互浮层）
ipcMain.on('voice:overlay-action', (_event, action?: string) => {
  if (voiceHostWebContentsId == null) return
  const wc = webContents.fromId(voiceHostWebContentsId)
  if (!wc || wc.isDestroyed()) return
  try { wc.send('voice:overlay-action', String(action || '')) } catch { /* 忽略 */ }
})

// ==================== 局域网共享服务器 ====================

const LAN_SERVER_DEFAULT_PORT = 3345
let lanServer: http.Server | null = null
let lanServerPort = LAN_SERVER_DEFAULT_PORT
// 局域网共享知识库（设置页「协作→局域网共享」配置）：网页端从该目录选择共享 .kb；
// 主机嵌入配置用于 /api/kb/search 对共享 .kb 做向量检索（与建库模型保持一致）
let lanKbDir = ''
let lanKbEmbedConfig: { llmType?: string; base?: string; model?: string; apiKey?: string } | null = null
// 无向量 .kb（精简模式）的按需向量缓存：key=库名+嵌入模型+内容，避免每次问答重复嵌入
const lanKbVecCache = new Map<string, number[]>()

/** 简易内容哈希（作缓存 key） */
function lanTextHash(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return String(h >>> 0)
}

/** 获取本机所有 LAN IP 地址 */
function getLanIPs(): string[] {
  const ips: string[] = []
  const interfaces = networkInterfaces()
  for (const name of Object.keys(interfaces)) {
    const iface = interfaces[name]
    if (!iface) continue
    for (const info of iface) {
      // 只取 IPv4 且非内环地址
      if (info.family === 'IPv4' && !info.internal) {
        ips.push(info.address)
      }
    }
  }
  return ips
}

/** MIME 类型映射 */
const mimeTypes: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
}

/** 把主进程当前实际持有的访客策略（模式/工具/模型）推给所有窗口：设置页据此核对是否已生效 */
function broadcastLanGuestState() {
  let info: any = null
  try {
    info = lanGuestInfo()
  } catch (e) {
    console.warn('[lan-guest] 生成访客状态失败:', e)
    return
  }
  BrowserWindow.getAllWindows().forEach((w) => {
    if (!w.isDestroyed()) w.webContents.send('lan:guest-state', info)
  })
}

/**
 * 向渲染层“拉”访客权限策略（渲染层收到后回 `lan:setGuest`）。
 *
 * 为什么需要：策略存在渲染层 localStorage，而主进程每次启动都是默认值
 * （只开普通 + 知识库）。开发模式下主进程会因 HMR 反复重启，重启后渲染层不会重新
 * 挂载 → 没人再推送 → 主进程一直停在默认策略，网页端就看不到已经开启的「智能体」模式。
 * 因此在「页面加载完成」与「启动共享」两个时机主动请求，并重试几次以避开渲染层监听注册的时序。
 */
function requestGuestPolicyFromRenderer() {
  for (const delay of [0, 800, 2400]) {
    setTimeout(() => {
      BrowserWindow.getAllWindows().forEach((w) => {
        if (!w.isDestroyed()) w.webContents.send('lan:request-guest-policy')
      })
    }, delay)
  }
}

/** 向渲染进程推送服务器状态 */
function notifyLanServerStatus() {
  const running = lanServer !== null
  const ips = running ? getLanIPs() : []
  // 推给**所有窗口**（不能只推主窗口：设置独立窗口里才是「启动/停止共享」的操作入口，
  // 只推主窗口会导致设置页看不到地址更新，必须手动刷新才出现）
  const payload = {
    running,
    port: running ? lanServerPort : 0,
    ips,
  }
  BrowserWindow.getAllWindows().forEach((w) => {
    if (!w.isDestroyed()) w.webContents.send('lan-server-status', payload)
  })
}

// ==================== 局域网共享知识库（/api/kb/*） ====================
/** 查询参数解析（手动拆分查询串，避免 URLSearchParams 兼容差异） */
function parseLanQuery(rawUrl: string): Record<string, string> {
  const out: Record<string, string> = {}
  const qIdx = rawUrl.indexOf('?')
  if (qIdx === -1) return out
  for (const part of rawUrl.substring(qIdx + 1).split('&')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    try { out[decodeURIComponent(part.substring(0, eq))] = decodeURIComponent(part.substring(eq + 1)) } catch { /* ignore */ }
  }
  return out
}

/** 只允许裸文件名且必须以 .kb 结尾（拦截路径穿越） */
function safeLanKbName(name: string): string | null {
  const n = String(name || '').replace(/\\/g, '/').split('/').pop() || ''
  if (!n || !n.toLowerCase().endsWith('.kb')) return null
  if (n.includes('\0')) return null
  return n
}

/** 列出共享目录下的 .kb 文件 */
function listLanKbFiles() {
  if (!lanKbDir) return { enabled: false, dir: '', files: [] }
  try {
    if (!fs.existsSync(lanKbDir)) return { enabled: true, dir: lanKbDir, files: [] }
    const files = fs.readdirSync(lanKbDir)
      .filter(n => n.toLowerCase().endsWith('.kb'))
      .map(n => {
        try {
          const st = fs.statSync(join(lanKbDir, n))
          return { name: n, size: st.size, mtime: st.mtimeMs }
        } catch { return { name: n, size: 0, mtime: 0 } }
      })
      .sort((a, b) => b.mtime - a.mtime)
    return { enabled: true, dir: lanKbDir, files }
  } catch (e: any) {
    return { enabled: true, dir: lanKbDir, files: [], error: e?.message || String(e) }
  }
}

/** 读取共享目录下 .kb 的 JSON（不存在/越权返回 null） */
function readLanKbFile(name: string): any | null {
  const n = safeLanKbName(name)
  if (!n) return null
  try {
    const p = join(lanKbDir, n)
    if (!lanKbDir || !path.resolve(p).startsWith(path.resolve(lanKbDir))) return null
    const raw = fs.readFileSync(p, 'utf8')
    return JSON.parse(raw)
  } catch { return null }
}

/** 用主机嵌入配置把文本向量化（ollama / openai 兼容）；不可用返回 null */
async function lanEmbedQuery(text: string, model?: string): Promise<number[] | null> {
  const cfg = lanKbEmbedConfig
  const base = cfg?.base?.trim()
  const m = model || cfg?.model || ''
  if (!cfg || !base || !m) return null
  try {
    const type = (cfg.llmType || 'ollama').toLowerCase()
    if (type === 'ollama') {
      const resp = await fetch(`${base.replace(/\/+$/, '')}/api/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: m, input: text, truncate: true }),
      })
      if (!resp.ok) return null
      const data: any = await resp.json()
      return Array.isArray(data?.embeddings?.[0]) ? data.embeddings[0] : null
    }
    const basePath = base.endsWith('/v1-openai') || base.endsWith('/v1') ? base : `${base}/v1`
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (cfg.apiKey) headers['Authorization'] = `Bearer ${cfg.apiKey}`
    const resp = await fetch(`${basePath.replace(/\/+$/, '')}/embeddings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: m, input: text }),
    })
    if (!resp.ok) return null
    const data: any = await resp.json()
    const it = data?.data?.[0]
    return Array.isArray(it?.embedding) ? it.embedding : null
  } catch (e) {
    console.warn('[lan-kb] 向量化失败:', (e as Error)?.message)
    return null
  }
}

/** 余弦相似度 */
function lanCos(a: number[], b: number[]): number {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
  if (!na || !nb) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

/** 中文按二元组 + 英文按词 分词 */
function lanTokenize(text: string): string[] {
  const out = new Set<string>()
  const lower = String(text || '').toLowerCase()
  const words = lower.match(/[a-z0-9_]+/g) || []
  for (const w of words) if (w.length > 1) out.add(w)
  const cjk = lower.replace(/[^\u4e00-\u9fff]/g, '')
  for (let i = 0; i + 1 < cjk.length; i++) out.add(cjk.slice(i, i + 2))
  if (cjk.length === 1) out.add(cjk)
  return Array.from(out)
}

/** 纯文本关键词命中打分（向量不可用时的词法回退） */
function lanLexicalScore(queryTokens: string[], text: string): number {
  if (!queryTokens.length) return 0
  const lower = String(text || '').toLowerCase()
  let hit = 0
  for (const token of queryTokens) if (lower.includes(token)) hit++
  return hit / queryTokens.length
}

/**
 * 处理 /api/llm/sources（网页端模型来源对齐）。
 * 默认按需现场探测（主机用自己的配置连自己的服务，因此与桌面端结果一致）；
 * `?cached=1` 只返回最近一次下发的快照，不触发探测。
 */
async function handleLanLlmSources(res: http.ServerResponse, urlPath: string) {
  const send = (code: number, obj: any) => {
    res.statusCode = code
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.end(JSON.stringify(obj))
  }
  try {
    // 模型来源探测较慢（每个来源最慢 3.5s、并发执行）：网页端首次加载 / 点刷新时按需探测；
    // `?cached=1` 只取主机最近一次下发的快照（不探测）。
    const cached = /[?&]cached=1(?:&|$)/.test(urlPath)
    if (!cached) {
      // 主机刚在设置里改过来源 / 地址时也能拿到最新的（渲染层会重新下发一次，节流 2s）
      await refreshPolicyFromRenderer()
    }
    const data = cached ? getLanModelSources() : await probeLanModelSources()
    if (!data?.llm) {
      send(503, { ok: false, error: '主机尚未下发模型来源配置（请先在主机打开一次「设置 → 协作 → 权限」页）' })
      return
    }
    send(200, { ok: true, llm: data.llm, disabled: data.disabled })
  } catch (e: any) {
    send(500, { ok: false, error: e?.message || String(e) })
  }
}

/** 处理 /api/kb/*（list / read / search），由局域网请求处理器调用 */
async function handleLanKbApi(req: http.IncomingMessage, res: http.ServerResponse, urlPath: string) {
  const send = (code: number, obj: any) => {
    res.statusCode = code
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.end(JSON.stringify(obj))
  }
  if (!lanKbDir) { send(503, { ok: false, enabled: false, error: '未配置知识库共享目录' }); return }

  // urlPath 可能带查询串（/api/kb/search?name=…）：路由匹配需去掉查询部分
  const pathOnly = urlPath.includes('?') ? urlPath.substring(0, urlPath.indexOf('?')) : urlPath

  if (pathOnly === '/api/kb/list') {
    send(200, listLanKbFiles())
    return
  }

  const query = parseLanQuery(req.url || '')
  if (pathOnly === '/api/kb/read') {
    const n = safeLanKbName(query.name || '')
    if (!n) { send(400, { ok: false, error: 'Invalid name' }); return }
    const data = readLanKbFile(n)
    if (!data) { send(404, { ok: false, error: 'KB not found' }); return }
    send(200, data)
    return
  }

  if (pathOnly === '/api/kb/search') {
    const n = safeLanKbName(query.name || '')
    if (!n) { send(400, { ok: false, error: 'Invalid name' }); return }
    const q = String(query.query || '').trim()
    if (!q) { send(400, { ok: false, error: 'Missing query' }); return }
    const topK = Math.min(20, Math.max(1, parseInt(query.topK || '5', 10) || 5))
    const data = readLanKbFile(n)
    if (!data || !Array.isArray(data.blocks)) { send(404, { ok: false, error: 'KB not found or empty' }); return }
    const blocks = (data.blocks as any[]).filter(b => b && typeof b.A === 'string' && b.A.trim())
    if (!blocks.length) { send(200, { ok: true, method: 'none', blocks: [], context: q }); return }

    // 并发闸门（P3）：向量检索与聊天共用同一额度（保护主机 GPU / 模型）；拿不到额度直接 429
    try {
      const releaseSlot = await acquireLanSlot(30_000)
      res.on('close', () => releaseSlot())
    } catch (e: any) {
      send(429, { ok: false, code: 'BUSY', error: e?.message || '主机访客并发已满' })
      return
    }

    const kbModel = data.config?.embedModel as string | undefined
    const tokens = lanTokenize(q)

    // —— 懒补全切片向量：.kb 未存向量（精简模式）时，用主机嵌入按需向量化（会话内按内容缓存），
    //    使 web 与桌面一致地使用向量余弦，而不是词法打分导致相似度普遍 100% ——
    const embedBase = lanKbEmbedConfig?.base?.trim()
    const embedOk = !!(embedBase && kbModel)
    if (embedOk) {
      const prefix = `${n}\u0000${kbModel}\u0000`
      const need: { b: any; key: string; text: string }[] = []
      for (const b of blocks) {
        if (Array.isArray(b.A_vector) && b.A_vector.length > 0) continue
        const key = prefix + (b.contentHash ? String(b.contentHash) : lanTextHash(b.A))
        const cached = lanKbVecCache.get(key)
        if (cached) { b.A_vector = cached; continue }
        need.push({ b, key, text: b.A })
      }
      for (let start = 0; start < need.length; start += 16) {
        const batch = need.slice(start, start + 16)
        for (const it of batch) {
          try {
            const vec = await lanEmbedQuery(it.text, kbModel)
            if (vec && vec.length) { it.b.A_vector = vec; lanKbVecCache.set(it.key, vec) }
          } catch { /* 单条失败忽略 */ }
        }
      }
    }

    const hasVectorsNow = blocks.some((b: any) => Array.isArray(b.A_vector) && b.A_vector.length > 0)
    let method = 'lexical'
    let scored: { b: any; s: number }[]
    const qv = hasVectorsNow ? await lanEmbedQuery(q, kbModel) : null
    if (qv && qv.length && hasVectorsNow) {
      scored = blocks.map((b: any) => ({ b, s: Math.max(0, lanCos(qv, b.A_vector || [])) }))
      method = 'dense'
    } else {
      scored = blocks.map((b: any) => ({ b, s: lanLexicalScore(tokens, b.A) }))
    }
    scored.sort((a, c) => c.s - a.s)
    const top = scored.slice(0, topK).filter(x => x.s > 0)
    const context = (top.length ? q + '\n\n参考资料：\n' : q) + top.map(x => `《${x.b.label || ''}》：${x.b.A}`).join('\n')
    const blocksOut = top.map(x => ({ label: x.b.label || '', content: x.b.A, similarity: Number(x.s.toFixed(4)) }))
    send(200, { ok: true, method, model: kbModel || '', total: blocks.length, blocks: blocksOut, context })
    return
  }

  send(404, { ok: false, error: 'Unknown API' })
}

// ==================== 网页端提问日志（web → 主机 /__proxy 聊天落 sessionLog） ====================
/** 判断代理请求体是否为聊天类（含 messages），并提取用户问题 / 系统提示 */
function lanProxyChatBody(body: Buffer): { question: string; system: string } | null {
  if (!body || !body.length) return null
  let obj: any = null
  try { obj = JSON.parse(body.toString('utf8')) } catch { return null }
  const pools: any[] = []
  if (Array.isArray(obj.messages)) pools.push(obj.messages)
  if (Array.isArray(obj.body?.messages)) pools.push(obj.body.messages)
  if (!pools.length) return null
  let question = ''
  let system = ''
  for (const pool of pools) {
    for (const m of pool) {
      if (!m || typeof m !== 'object') continue
      const content = typeof m.content === 'string' ? m.content : ''
      if (m.role === 'system' && !system) system = content
      else if (m.role === 'user' && content) {
        // 知识库检索会把「问题 + 参考资料」拼进 user content：只记录问题主体
        const cutIdx = content.search(/\n*参考资料[：:]/)
        question = (cutIdx !== -1 ? content.slice(0, cutIdx) : content).trim()
      }
    }
  }
  if (!question) return null
  return { question: question.slice(0, 4000), system: system.slice(0, 2000) }
}

/** 从（SSE data: 行 / ollama 裸 JSON 行 / 整段 JSON）响应中提取助手文本 */
function extractProxyAssistantText(raw: string): string {
  let acc = ''
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim()
    if (!s || s === 'data: [DONE]') continue
    const jsonStr = s.startsWith('data:') ? s.slice(5).trim() : s
    if (!jsonStr) continue
    let o: any = null
    try { o = JSON.parse(jsonStr) } catch { continue }
    const delta = o?.choices?.[0]?.delta?.content
    if (typeof delta === 'string') { acc += delta; continue }
    const c = o?.choices?.[0]?.message?.content ?? o?.message?.content ?? o?.response
    if (typeof c === 'string') acc += c
  }
  if (!acc && raw.trim()) {
    try {
      const o = JSON.parse(raw)
      const c = o?.choices?.[0]?.message?.content ?? o?.response
      if (typeof c === 'string') acc = c
    } catch { /* ignore */ }
  }
  return acc.trim()
}

/** 创建并启动 LAN HTTP 服务器 */
/**
 * 给局域网共享的**入口页**注入「宿主运行时」标记：网页端据此注册 HTTP 版平台后端
 * （见 src/platform/host），从而在网页里获得主机的文件能力。
 *
 * 每次请求现算，因此主机改权限档位 / 换共享目录后，访客刷新即生效，无需重启服务。
 */
/**
 * 注册知识库检索的 `.kbdb` 适配器（主进程直接用 SQLite store，不经渲染层 IPC）。
 * 没有 node:sqlite 的运行时直接跳过，检索自动回退 `.kb` 内联向量。
 */
function registerKbVectorAdapter(): void {
  // 主进程知识库检索（kb_search）不能走渲染层 getPlatform().fs.readText：注入 Node fs，
  // 以及主进程凭据解析器（apiKeyRef → 明文，供云端嵌入/对话模型使用）。
  setKbTextReader(async (kbPath: string) => String(await fs.promises.readFile(kbPath, 'utf8')))
  setKbHostCredentialResolver((ref: string) => credentialStore.resolveValue(ref))
  if (!isVectorStoreAvailable()) return
  setKbVectorDbAdapter({
    async has(kbPath: string): Promise<boolean> {
      try {
        const dbPath = kbdbPathFor(kbPath)
        if (!fs.existsSync(dbPath)) return false
        return openCachedKbVectorStore(dbPath).stats().vectors > 0
      } catch {
        return false
      }
    },
    async count(kbPath: string): Promise<number> {
      try {
        const dbPath = kbdbPathFor(kbPath)
        if (!fs.existsSync(dbPath)) return 0
        return openCachedKbVectorStore(dbPath).stats().vectors
      } catch {
        return 0
      }
    },
    async query(kbPath: string, vector: number[], topK: number) {
      return openCachedKbVectorStore(kbdbPathFor(kbPath)).query(vector, topK)
    },
    async vectors(kbPath: string, ids: string[]) {
      return openCachedKbVectorStore(kbdbPathFor(kbPath)).getVectors(ids)
    },
    async fileVectors(kbPath: string, files: string[]) {
      try {
        const dbPath = kbdbPathFor(kbPath)
        if (!fs.existsSync(dbPath)) return new Map<string, { vector: number[]; hash: string }>()
        return openCachedKbVectorStore(dbPath).getFileVectors(files)
      } catch {
        return new Map<string, { vector: number[]; hash: string }>()
      }
    },
  })
}

function withHostRuntime(html: Buffer | string): Buffer | string {  const isBuf = Buffer.isBuffer(html)
  const text = isBuf ? html.toString('utf8') : String(html)
  const guestPolicy = getLanGuestPolicy()
  const cap = lanFsCapability(lanKbDir, guestPolicy?.guestFs === 'write')
  const boot = `<script>window.__AIKM_HOST__=${JSON.stringify({
    fs: cap.fs,
    rootName: cap.root,
    // 导航可见性随入口页一起下发：网页端首帧就按主机策略收好导航，避免先闪出全部模块
    navs: guestPolicy?.navs,
    plugins: guestPolicy?.plugins,
  })};</script>`
  const out = /<\/head>/i.test(text) ? text.replace(/<\/head>/i, `${boot}</head>`) : boot + text
  return isBuf ? Buffer.from(out, 'utf8') : out
}

async function startLanServer(port: number): Promise<{ success: boolean; error?: string }> {
  if (lanServer) {
    return { success: false, error: '服务器已在运行' }
  }

  // 确认 dist 目录存在且包含完整构建产物
  const distDir = process.env.DIST || join(__dirname, '../../dist')
  if (!fs.existsSync(distDir)) {
    return { success: false, error: `构建目录不存在: ${distDir}，请先运行 npm run build` }
  }
  if (!fs.existsSync(join(distDir, 'index.html'))) {
    return { success: false, error: `构建产物不完整（缺少 dist/index.html），请先运行 npm run build 生成前端产物（当前目录: ${distDir}）` }
  }

  return new Promise((resolve) => {
    lanServerPort = port
    lanServer = http.createServer((req, res) => {
      // 统一添加 CORS 头（代理和静态资源都需要）
      res.setHeader('Access-Control-Allow-Origin', '*')
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')

      // OPTIONS 预检请求直接返回
      if (req.method === 'OPTIONS') {
        res.statusCode = 204
        res.end()
        return
      }

      let urlPath = req.url || '/'

      // ===== 访问令牌（P3）：主机开启「访问令牌」后，接口与静态站都需要令牌 =====
      // 接口：Authorization: Bearer / X-AIKM-Token / ?token= / Cookie 任一即可；
      // 静态站：首次带 ?token= 访问时换成 Cookie 并跳回干净地址（静态资源无法带自定义头）。
      if (lanGuestTokenRequired()) {
        const denied = lanGuestDenied(req)
        if (denied) {
          const isApi = urlPath.startsWith('/api/') || urlPath.startsWith('/__proxy')
          const qToken = parseLanQuery(req.url || '').token || ''
          if (!isApi && qToken && qToken === lanGuestToken()) {
            // 令牌有效（denied 为空时不会走到这里）→ 换 Cookie + 跳到去掉 token 的地址
            const cleanUrl = (req.url || '/').replace(/([?&])token=[^&]*/, '$1').replace(/[?&]$/, '') || '/'
            res.statusCode = 302
            res.setHeader('Set-Cookie', `${LAN_GUEST_COOKIE}=${encodeURIComponent(qToken)}; Path=/; Max-Age=2592000; SameSite=Lax`)
            res.setHeader('Location', cleanUrl)
            res.end()
            return
          }
          res.statusCode = denied.status
          if (isApi) {
            res.setHeader('Content-Type', 'application/json; charset=utf-8')
            res.end(JSON.stringify(denied.body))
          } else {
            res.setHeader('Content-Type', 'text/html; charset=utf-8')
            res.end(lanUnlockPageHtml())
          }
          return
        }
      }

      // ===== 主机文件能力（网页端 platform.host 的宿主机侧）：/api/fs/* =====
      // 权限档位来自访客策略（off / read / write，默认 off）；路径一律限制在共享目录内
      if (urlPath.startsWith(LAN_FS_PREFIX)) {
        const guestPolicy = getLanGuestPolicy()
        void handleLanFsRequest(
          req,
          res,
          urlPath,
          { root: lanKbDir, allowWrite: guestPolicy?.guestFs === 'write' },
          (key: string) => parseLanQuery(req.url || '')[key] || '',
        ).catch((e: any) => {
          res.statusCode = 500
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.end(JSON.stringify({ ok: false, error: String(e?.message || e) }))
        })
        return
      }

      // ===== 主机能力概览（网页端据此注册平台能力） =====
      if (urlPath.startsWith('/api/host/info')) {
        const caps = lanFsCapability(lanKbDir, getLanGuestPolicy()?.guestFs === 'write')
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: true, fs: caps.fs, rootName: caps.root }))
        return
      }

      // ===== 共享插件（网页端导航里的插件面板）=====
      // 仅返回主机在「协作 → 共享 → 局域网共享」里勾选的插件；bundle 也只允许这些 id。
      // 插件界面半边在访客浏览器里执行，但工具调用仍走访客白名单，不会获得额外主机权限。
      if (urlPath.startsWith('/api/plugins')) {
        const guestPolicy = getLanGuestPolicy()
        const allowed = new Set(Array.isArray(guestPolicy?.plugins) ? guestPolicy.plugins : [])
        const route = urlPath.split('?')[0]
        const sendJson = (code: number, body: unknown) => {
          res.statusCode = code
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.setHeader('Cache-Control', 'no-store')
          res.end(JSON.stringify(body))
        }
        if (req.method !== 'GET') {
          sendJson(405, { ok: false, error: '仅支持 GET' })
          return
        }
        if (route === '/api/plugins/list') {
          const plugins = pluginHost.list()
            .filter((p) => allowed.has(p.id) && p.status === 'active' && p.hasClient)
            .map((p) => ({
              id: p.id,
              name: p.name,
              version: p.version,
              apiVersion: p.apiVersion,
              description: p.description,
              dir: '',
              relDir: '',
              folder: '',
              status: 'active',
              enabled: true,
              permissions: [],
              inject: [],
              tools: [],
              services: [],
              hasMain: false,
              hasClient: true,
              clientEntry: p.clientEntry,
              config: {},
              declaredSlots: [],
              error: null,
              loadedAt: p.loadedAt,
            }))
          sendJson(200, { plugins, rootDir: '', customRoot: false, services: [] })
          return
        }
        if (route === '/api/plugins/bundle') {
          const id = parseLanQuery(req.url || '').id || ''
          if (!id || !allowed.has(id)) {
            sendJson(403, { ok: false, error: '该插件未共享给局域网用户' })
            return
          }
          try {
            const bundle = pluginHost.readClientBundle(id)
            sendJson(200, bundle)
          } catch (e: any) {
            sendJson(404, { ok: false, error: String(e?.message || e) })
          }
          return
        }
        sendJson(404, { ok: false, error: '未知接口' })
        return
      }

      // ===== 访客智能体桥（P4）：/api/agent/*（主机侧跑 agent 循环 + SSE 事件流） =====
      if (urlPath.startsWith('/api/agent')) {
        void handleLanAgentApi(req, res, urlPath)
        return
      }

      // ===== API 代理路由 =====
      if (urlPath.startsWith('/__proxy')) {
        // 手动解析查询字符串（兼容所有环境，避免 URLSearchParams / new URL 解析差异）
        const rawUrl = req.url || ''
        const qIdx = rawUrl.indexOf('?')
        let targetUrl = ''
        if (qIdx !== -1) {
          const qs = rawUrl.substring(qIdx + 1)
          for (const part of qs.split('&')) {
            const eqIdx = part.indexOf('=')
            if (eqIdx !== -1 && part.substring(0, eqIdx) === 'url') {
              targetUrl = decodeURIComponent(part.substring(eqIdx + 1))
              break
            }
          }
        }
        logInfo('lan-server', `proxy request: ${rawUrl} -> ${targetUrl}`)
        if (!targetUrl) {
          res.statusCode = 400
          res.end(JSON.stringify({ error: 'Missing "url" parameter' }))
          return
        }

        // 先收集完 body，再发起代理请求（确保 Content-Length 正确设置）
        const bodyChunks: any[] = []
        req.on('data', (chunk: any) => bodyChunks.push(chunk))
        req.on('end', async () => {
          try {
            const target = new URL(targetUrl)
            const targetPort = target.port || (target.protocol === 'https:' ? 443 : 80)
            const body = Buffer.concat(bodyChunks)

            logInfo('lan-server', `proxy: ${req.method} ${targetUrl} body=${body.length} bytes`)

            // 网页端提问日志：识别聊天类请求 → 新建会话并记录用户问题
            // （web 无桌面主进程会话，经 /__proxy 代理的聊天在此落 sessionLog，供「设置→日志」检视）
            let lanWebSession: string | null = null
            let lanChatBody: { question: string; system: string } | null = null
            try {
              lanChatBody = lanProxyChatBody(body)
              const chat = lanChatBody
              if (chat) {
                lanWebSession = `lan_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
                sessionLog.append(lanWebSession, 'session/start', {
                  createdAt: Date.now(),
                  systemPrompt: chat.system,
                })
                sessionLog.append(lanWebSession, 'user/message', {
                  content: chat.question,
                  source: `lan-web ${String((req as any).socket?.remoteAddress || '')}`,
                })
              }
            } catch (e) {
              console.warn('[lan-server] 网页提问日志失败:', e)
            }

            // 并发闸门（P3）：聊天类请求占用访客额度（与 /api/kb/search、访客智能体共用），
            // 保护主机 GPU / 模型；流式响应结束（res close）即释放。嵌入等非聊天请求不占额度。
            if (lanChatBody) {
              try {
                const releaseSlot = await acquireLanSlot(30_000)
                res.on('close', () => releaseSlot())
              } catch (e: any) {
                res.statusCode = 429
                res.setHeader('Content-Type', 'application/json; charset=utf-8')
                res.end(JSON.stringify({ ok: false, code: 'BUSY', error: e?.message || '主机访客并发已满' }))
                return
              }
            }

            // 构造要转发的头（只转发必要项）
            const forwardHeaders: Record<string, string> = {}
            if (req.headers['content-type']) {
              forwardHeaders['Content-Type'] = req.headers['content-type'] as string
            }
            if (req.headers['authorization']) {
              forwardHeaders['Authorization'] = req.headers['authorization'] as string
            }
            if (req.headers['accept']) {
              forwardHeaders['Accept'] = req.headers['accept'] as string
            }
            if (body.length > 0) {
              forwardHeaders['Content-Length'] = String(body.length)
            }

            const proxyReq = http.request({
              hostname: target.hostname,
              port: targetPort,
              path: target.pathname + target.search,
              method: req.method,
              headers: forwardHeaders,
            }, (proxyRes) => {
              logInfo('lan-server', `proxy response: ${proxyRes.statusCode}`)
              res.statusCode = proxyRes.statusCode || 200
              const hopByHop = ['transfer-encoding', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade']
              for (let i = 0; i < proxyRes.rawHeaders.length; i += 2) {
                const key = proxyRes.rawHeaders[i].toLowerCase()
                if (!hopByHop.includes(key)) {
                  res.setHeader(proxyRes.rawHeaders[i], proxyRes.rawHeaders[i + 1])
                }
              }
              // 网页端提问日志：流式响应结束后记录助手回答并结束会话
              let webAnswerBuf = ''
              if (lanWebSession) {
                proxyRes.on('data', (chunk: any) => {
                  try { if (webAnswerBuf.length < 4 * 1024 * 1024) webAnswerBuf += chunk.toString('utf8') } catch { /* ignore */ }
                })
                proxyRes.on('end', () => {
                  try {
                    const answer = extractProxyAssistantText(webAnswerBuf)
                    if (answer) sessionLog.append(lanWebSession!, 'assistant/message', { content: answer.slice(0, 200000) })
                    sessionLog.append(lanWebSession!, 'session/end', { status: 'completed' })
                  } catch (e) {
                    console.warn('[lan-server] 网页回答落日志失败:', e)
                  }
                })
              }
              proxyRes.pipe(res)
            })

            proxyReq.on('error', (err) => {
              console.error('[lan-server] 代理失败:', err.message)
              if (!res.headersSent) {
                res.statusCode = 502
                res.end(JSON.stringify({ error: `Proxy error: ${err.message}` }))
              }
            })

            proxyReq.setTimeout(120000, () => {
              proxyReq.destroy()
              if (!res.headersSent) {
                res.statusCode = 504
                res.end(JSON.stringify({ error: 'Proxy timeout' }))
              }
            })

            if (body.length > 0) proxyReq.write(body)
            proxyReq.end()

          } catch (e: any) {
            console.error('[lan-server] 代理处理异常:', e.message)
            if (!res.headersSent) {
              res.statusCode = 400
              res.end(JSON.stringify({ error: `Proxy error: ${e.message}` }))
            }
          }
        })
        return
      }

      // ===== 局域网共享知识库 API（网页端 home 知识库模式列出/检索共享目录 .kb） =====
      if (urlPath.startsWith('/api/kb/')) {
        void handleLanKbApi(req, res, urlPath)
        return
      }

      // ===== 主机模型来源（网页端对齐主机的来源开关 / 地址 / 模型） =====
      if (urlPath.startsWith('/api/llm/sources')) {
        void handleLanLlmSources(res, urlPath)
        return
      }

      // ===== 静态文件服务 =====
      // 去掉查询参数
      const pathOnly = req.url!.includes('?') ? req.url!.substring(0, req.url!.indexOf('?')) : req.url!

      // SPA 支持：没有扩展名的路径都返回 index.html
      const ext = extname(pathOnly)
      let filePath = ext ? join(distDir, pathOnly) : join(distDir, 'index.html')

      // 安全检查：防止路径穿越
      const resolved = path.resolve(filePath)
      if (!resolved.startsWith(path.resolve(distDir))) {
        res.statusCode = 403
        res.end('Forbidden')
        return
      }

      // 读取文件
      fs.readFile(resolved, (err, data) => {
        if (err) {
          // 文件不存在 → 返回 index.html（SPA 路由回退）
          if (err.code === 'ENOENT') {
            const indexPath = join(distDir, 'index.html')
            fs.readFile(indexPath, (err2, data2) => {
              if (err2) {
                res.statusCode = 500
                res.end(`Internal Server Error: ${indexPath} 不存在，请先运行 npm run build 生成前端产物`)
                return
              }
              res.statusCode = 200
              res.setHeader('Content-Type', 'text/html; charset=utf-8')
              // index.html 不缓存：主机重新构建后访客刷新即拿到新版本（否则会继续用旧界面）
              res.setHeader('Cache-Control', 'no-cache')
              res.end(withHostRuntime(data2))
            })
            return
          }
          res.statusCode = 500
          res.end(`Internal Server Error: ${err.message}`)
          return
        }

        // 用实际文件路径的扩展名判断 MIME 类型
        const fileExt = extname(resolved)
        const mime = mimeTypes[fileExt] || 'application/octet-stream'
        res.statusCode = 200
        res.setHeader('Content-Type', `${mime}; charset=utf-8`)
        // 构建产物：assets/ 下的文件名带内容哈希可长缓存；入口页不缓存
        if (resolved.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
        } else if (fileExt === '.html') {
          res.setHeader('Cache-Control', 'no-cache')
        }
        res.end(fileExt === '.html' ? withHostRuntime(data) : data)
      })
    })

    lanServer.on('error', (err: NodeJS.ErrnoException) => {
      // 端口被占用时自动顺延，使开发版与打包版可以各自启动局域网共享
      if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE' && lanServerPort < port + 20) {
        lanServerPort += 1
        logInfo('lan-server', `port ${lanServerPort - 1} busy, switched to ${lanServerPort}`)
        try {
          lanServer!.listen(lanServerPort, '0.0.0.0', () => {
            notifyLanServerStatus()
            resolve({ success: true })
          })
        } catch (e) {
          lanServer = null
          notifyLanServerStatus()
          resolve({ success: false, error: (e as Error).message })
        }
        return
      }
      lanServer = null
      notifyLanServerStatus()
      resolve({ success: false, error: err.message })
    })

    lanServer.listen(port, '0.0.0.0', () => {
      notifyLanServerStatus()
      broadcastLanGuestState()
      // 启动共享时主动拉一次策略：确保「先启动共享、后改设置」也能拿到最新白名单
      requestGuestPolicyFromRenderer()
      resolve({ success: true })
    })
  })
}

/** 停止 LAN HTTP 服务器 */
async function stopLanServer(): Promise<{ success: boolean }> {
  if (!lanServer) {
    return { success: false }
  }
  // 访客智能体会话随服务一起结束（防悬空 agent / 挂起 SSE）
  disposeAllLanGuestSessions()
  return new Promise((resolve) => {
    lanServer!.close(() => {
      lanServer = null
      notifyLanServerStatus()
      resolve({ success: true })
    })
    // 强制关闭所有连接
    lanServer!.closeAllConnections?.()
  })
}

/** 获取 LAN 服务器状态 */
function getLanServerInfo() {
  return {
    running: lanServer !== null,
    port: lanServer ? lanServerPort : 0,
    ips: getLanIPs(),
  }
}

// 局域网共享 IPC
ipcMain.handle('startLanServer', async (_, port?: number) => {
  return await startLanServer(port || LAN_SERVER_DEFAULT_PORT)
})

ipcMain.handle('stopLanServer', async () => {
  return await stopLanServer()
})

ipcMain.handle('getLanServerInfo', async () => {
  return getLanServerInfo()
})

// 局域网共享知识库目录/嵌入配置（渲染进程「协作→局域网共享」维护）
ipcMain.handle('lan:setKbDir', async (_e, dir?: string) => {
  lanKbDir = typeof dir === 'string' ? dir : ''
  // 共享目录同时是访客智能体的文件围栏根（工具的相对路径锚点）
  setLanShareDir(lanKbDir)
  return { success: true }
})
ipcMain.handle('lan:getKbDir', async () => ({ dir: lanKbDir }))

// 访客（网页端）权限策略 + 主机模型（P3/P4）：渲染进程在「协作 → 权限」改动后推送；
// 主进程据此校验令牌、限并发、并给访客智能体兑上主机模型与工具白名单
ipcMain.handle('lan:setGuest', async (_e, payload?: any) => {
  const p = setLanGuestPolicy(payload?.policy)
  setLanMaxConcurrent(p.maxConcurrent)
  setLanGuestLlm(payload?.llm)
  // 主机可用的模型来源（网页端据此对齐来源开关 / 地址 / 模型；仅 payload 带该字段时覆盖）
  if (payload && Object.prototype.hasOwnProperty.call(payload, 'modelSources')) setLanModelSources(payload.modelSources)
  // 访客可用智能体档案（渲染层组装：预设提示词/工具/知识库/MCP），主进程据此叠加盟客策略限制。
  // ⚠️ 仅在 payload 明确带 agents 时才覆盖：局部下发（旧版本渲染层）不能把清单清空。
  if (payload && Object.prototype.hasOwnProperty.call(payload, 'agents')) setLanGuestAgents(payload.agents)
  // 本机通用智能体（未按访客白名单裁剪）：插件会话默认用它推理
  if (payload && Object.prototype.hasOwnProperty.call(payload, 'generalAgent')) setLocalGeneralAgent(payload.generalAgent)
  // 诊断日志（默认静默，AIKM_VERBOSE=1 输出）：网页端能不能用智能体模式完全取决于这条策略是否到位
  logInfo('lan-guest', `guest policy updated: modes=[${p.modes.join(',')}]`
    + ` tools=${Array.isArray(p.tools) ? p.tools.length : 'default'} maxSteps=${p.maxSteps} maxConcurrent=${p.maxConcurrent}`
    + ` token=${p.requireToken ? 'required' : 'not required'}`
    + ` agents=${Array.isArray(payload?.agents) ? payload.agents.map((a: any) => a?.name).join('/') || 'none' : 'none'}`
    + ` model=${payload?.llm?.provider || '-'}/${payload?.llm?.config?.model || 'source default'}`)
  // 回推生效状态：设置页「主机当前生效」直接照它显示（挂载时也会主动拉一次）
  broadcastLanGuestState()
  return { success: true, policy: p }
})
ipcMain.handle('lan:getGuest', async () => ({
  policy: getLanGuestPolicy(),
  info: lanGuestInfo(),
}))
ipcMain.handle('lan:setEmbed', async (_e, cfg?: any) => {
  lanKbEmbedConfig = cfg && typeof cfg === 'object'
    ? { llmType: String(cfg.llmType || ''), base: String(cfg.base || ''), model: String(cfg.model || ''), apiKey: String(cfg.apiKey || '') }
    : null
  return { success: true }
})

// ==================== MCP 服务 IPC ====================
// 配置由渲染进程持有（localStorage），按 serverId 传入主进程缓存连接。

ipcMain.handle('mcp:connect', async (_e, payload) => {
  return await mcpService.connect(payload.serverId, payload.config)
})

ipcMain.handle('mcp:disconnect', async (_e, { serverId }) => {
  await mcpService.disconnect(serverId)
  return { success: true }
})

ipcMain.handle('mcp:listTools', async (_e, payload) => {
  return await mcpService.listTools(payload.serverId, payload.config)
})

ipcMain.handle('mcp:callTool', async (_e, payload) => {
  return await mcpService.callTool(payload.serverId, payload.config, payload.toolName, payload.args)
})

ipcMain.handle('mcp:test', async (_e, { config }) => {
  return await mcpService.testConnection(config)
})

ipcMain.handle('mcp:getStatus', async (_e, { serverId }) => {
  return mcpService.getStatus(serverId)
})

ipcMain.handle('mcp:disconnectAll', async () => {
  await mcpService.disconnectAll()
  return { success: true }
})

// 内置服务对外 HTTP 暴露状态（供设置页「说明」区展示外部软件接入方式）
ipcMain.handle('mcp-expose-info', async () => mcpExposeServer.info())
// 按端点开关对外暴露（各内置服务端点各自可开关）
ipcMain.handle('mcp-expose-set', async (_e, payload) => {
  return mcpExposeServer.setEnabled(String(payload?.id || ''), payload?.enabled !== false)
})

// ==================== AI 会话 IPC（主进程执行全部 AI 请求 + 断线续传缓冲） ====================
// 渲染进程 ai-utils.ts 通过 IPC 桥把请求委托给主进程，主进程缓冲完整回答并落盘，
// 前端切模块/中断后可用 ai:get 取回完整回答，ai:event 实时推送流式事件。

ipcMain.handle('ai:start', async (_e, payload) => {
  return await aiService.start(payload)
})

ipcMain.handle('ai:get', async (_e, { requestId }) => {
  return await aiService.get(requestId)
})

ipcMain.handle('ai:abort', async (_e, { requestId }) => {
  return await aiService.abort(requestId)
})

ipcMain.handle('ai:release', async (_e, { requestId }) => {
  return await aiService.release(requestId)
})

ipcMain.handle('ai:list', async () => {
  return await aiService.list()
})

ipcMain.handle('ai:check', async (_e, payload) => {
  return await aiService.check(payload)
})

ipcMain.handle('ai:contextWindow', async (_e, payload) => {
  return await aiService.fetchModelContextWindow(payload)
})

ipcMain.handle('ai:contextWindowDetail', async (_e, payload) => {
  return await aiService.fetchModelContextWindowDetail(payload)
})

// LM Studio 模型清单（type / state：哪些已加载）——设置页「模型 → LM Studio」用
ipcMain.handle('ai:lmstudioModels', async (_e, payload) => {
  return await aiService.listLmStudioModels(payload)
})

// LM Studio 命令行（lms）：已加载实例清单 / 加载模型 / 卸载模型
// （REST API 不提供加载卸载，官方路径就是 lms load / lms unload）
ipcMain.handle('ai:lmstudioCli', async (_e, payload) => {
  return await lmStudioCli(payload || {})
})

// Ollama 模型清单（已安装 + 已加载 + 逐模型明细）与加载 / 卸载
ipcMain.handle('ai:ollamaModels', async (_e, payload) => {
  return await aiService.listOllamaModels(payload)
})
ipcMain.handle('ai:ollamaModelAction', async (_e, payload) => {
  return await aiService.ollamaModelAction(payload)
})
