/**
 * 文件标签的视图选择浮层（独立无边框、不可聚焦子窗口）。
 *
 * 为什么不用 Electron 原生 Menu：样式不可控、观感突兀。
 * 为什么不用主窗口 DOM：内嵌 Office 是原生 WebContentsView，永远盖在主渲染层之上。
 * 这里用透明无边框窗口承载原菜单样式（public/office-view-menu.html）：
 * - focusable:false + showInactive：不抢主窗口焦点，Office 原生视图不会因失焦而消失；
 * - alwaysOnTop：浮在 Office 之上，不隐藏、不缩小、不挤动 Office。
 */
import { BrowserWindow, ipcMain, screen } from 'electron'
import * as path from 'node:path'
import { DIST_DIR } from './run-mode'

export interface OfficeViewMenuPayload {
  items?: Array<{ value?: string; label?: string; icon?: string; active?: boolean }>
  styles?: Record<string, string>
}

const ITEM_HEIGHT = 29
const EDGE = 8

export function popupOfficeViewMenu(
  hostWindow: BrowserWindow,
  payload: OfficeViewMenuPayload,
): Promise<string | null | undefined> {
  const items = Array.isArray(payload?.items)
    ? payload.items.filter((item) => item && item.value)
    : []
  if (!items.length || hostWindow.isDestroyed()) return Promise.resolve(undefined)

  return new Promise((resolve) => {
    let settled = false
    let menuWindow: BrowserWindow | null = null
    const onPick = (event: Electron.IpcMainEvent, value: unknown) => {
      if (!menuWindow || event.sender.id !== menuWindow.webContents.id) return
      finish(typeof value === 'string' ? value : null)
    }
    const onCancel = (event: Electron.IpcMainEvent) => {
      if (event.sender.id === hostWindow.webContents.id) finish(null)
    }
    const onHostBlur = () => finish(null)
    const cleanup = () => {
      ipcMain.removeListener('office:view-menu-pick', onPick)
      ipcMain.removeListener('office:cancel-view-menu', onCancel)
      try { hostWindow.removeListener('blur', onHostBlur) } catch { /* ignore */ }
    }
    const finish = (value: string | null | undefined) => {
      if (settled) return
      settled = true
      cleanup()
      const win = menuWindow
      menuWindow = null
      try { if (win && !win.isDestroyed()) win.close() } catch { /* ignore */ }
      if (value) setTimeout(() => { try { if (!hostWindow.isDestroyed()) hostWindow.focus() } catch { /* ignore */ } }, 0)
      resolve(value)
    }

    try {
      // 由主进程读取真实 OSCursor 位置（DIP  screen 坐标），不受 renderer 缩放/窗口内容偏移影响。
      const cursor = screen.getCursorScreenPoint()
      const width = 188
      const height = items.length * ITEM_HEIGHT + EDGE * 2 + 10
      const x = Math.round(cursor.x) - 6
      const y = Math.round(cursor.y) + 12
      menuWindow = new BrowserWindow({
        width,
        height,
        x,
        y,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        show: false,
        hasShadow: false,
        focusable: false,
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false,
          sandbox: false,
        },
      })
      ipcMain.on('office:view-menu-pick', onPick)
      ipcMain.on('office:cancel-view-menu', onCancel)
      hostWindow.once('blur', onHostBlur)
      menuWindow.once('closed', () => {
        if (!settled) {
          settled = true
          cleanup()
          resolve(null)
        }
        menuWindow = null
      })
      menuWindow.webContents.once('did-fail-load', () => finish(undefined))
      menuWindow.webContents.once('did-finish-load', () => {
        if (settled || !menuWindow) return
        menuWindow.webContents.send('office:view-menu-init', { items, styles: payload?.styles || {} })
        // showInactive 不激活窗口、不抢焦点，主窗口与 Office 原生视图保持当前状态。
        menuWindow.showInactive()
      })
      void menuWindow.loadFile(path.join(DIST_DIR, 'office-view-menu.html')).catch(() => finish(undefined))
    } catch {
      finish(undefined)
    }
  })
}
