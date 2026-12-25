import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  checkWritablePath,
  fileToolEnforcementReport,
  makeEnforcementReport,
  pythonEnforcementReport,
  resolvePolicy,
  shellEnforcementReport,
} from './sandbox-policy'

export interface SandboxPolicyCase { name: string; ok: boolean; detail?: string }

export async function runSandboxPolicySelfTest(): Promise<SandboxPolicyCase[]> {
  const out: SandboxPolicyCase[] = []
  const add = (name: string, ok: boolean, detail = '') => out.push({ name, ok, ...(detail ? { detail } : {}) })
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aikm-sandbox-'))
  const ws = path.join(tmp, 'workspace')
  const inside = path.join(ws, 'sub', 'a.txt')
  const outside = path.join(tmp, 'outside.txt')
  fs.mkdirSync(path.dirname(inside), { recursive: true })
  try {
    const readOnly = resolvePolicy('safe', { workspaceRoot: ws })
    const workspace = resolvePolicy('workspace', { workspaceRoot: ws })
    const full = resolvePolicy('trusted', { workspaceRoot: ws })
    add('旧别名归一到 canonical 模式', readOnly.mode === 'read-only' && workspace.mode === 'workspace-write' && full.mode === 'danger-full-access')
    add('read-only 拒绝所有写入', !checkWritablePath(readOnly, inside).ok && !checkWritablePath(readOnly, outside).ok)
    add('workspace-write 允许工作区内（含尚不存在子路径）', checkWritablePath(workspace, inside).ok)
    add('workspace-write 拒绝工作区外', !checkWritablePath(workspace, outside).ok)
    add('workspace-write 无工作区时 fail-closed', !checkWritablePath(resolvePolicy('workspace-write', {}), inside).ok)
    add('danger-full-access 不做路径限制', checkWritablePath(full, outside).ok)
    add('额外可写根只在 workspace-write 生效', checkWritablePath(resolvePolicy('workspace-write', { workspaceRoot: ws, additionalWritableRoots: [tmp] }), outside).ok
      && !checkWritablePath(resolvePolicy('read-only', { workspaceRoot: ws, additionalWritableRoots: [tmp] }), outside).ok)
    add('未知模式 fail-closed 到只读', resolvePolicy('unknown').mode === 'read-only')
    const r1 = fileToolEnforcementReport(workspace)
    add('文件工具报告真实后端不是 OS 沙箱', r1.backend === 'app-path-policy' && r1.scope === 'this-call' && r1.limitations.some((x) => x.includes('不是操作系统沙箱')))
    const r2 = shellEnforcementReport(full)
    add('完全访问 shell 诚实报告 none', r2.backend === 'direct-shell' && r2.enforcement === 'none')
    const r3 = pythonEnforcementReport(workspace)
    add('Python 报告解释器级 partial', r3.backend === 'python-interpreter-guard' && r3.enforcement === 'partial' && r3.limitations.length > 0)
    add('报告不再由 mode 猜测 full', makeEnforcementReport(readOnly, { backend: 'probe', enforcement: 'none', scope: 'this-call', governedEffects: [], limitations: ['unavailable'] }).enforcement === 'none')
    // 符号链接逃逸（无权限创建链接的 Windows 环境跳过）
    try {
      const link = path.join(ws, 'link-out')
      fs.symlinkSync(tmp, link, 'junction')
      add('workspace-write 不因目录链接放行外部目标', !checkWritablePath(workspace, path.join(link, 'outside.txt')).ok)
    } catch { /* 环境不支持链接时不做该平台断言 */ }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* 忽略 */ }
  }
  return out
}
