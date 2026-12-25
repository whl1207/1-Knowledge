/**
 * Build the Computer Use helpers:
 *  - Windows native helper with the in-box .NET Framework compiler;
 *  - copy the Linux Python helper into resources/native on every platform (so a
 *    Windows-built tree also contains it for cross-packaging/source handoff).
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const resources = join(root, 'resources', 'native')
const linuxSrc = join(root, 'native', 'cua-linux', 'cua_linux_helper.py')
const linuxOut = join(resources, 'cua-linux-helper.py')
if (existsSync(linuxSrc)) {
  mkdirSync(resources, { recursive: true })
  copyFileSync(linuxSrc, linuxOut)
  if (process.platform !== 'win32') { try { chmodSync(linuxOut, 0o755) } catch { /* ignore */ } }
  if (process.platform === 'linux') {
    const py = process.env.AIKM_CUA_PYTHON || '/usr/bin/python3'
    const check = spawnSync(py, ['-c', 'import ast,sys; ast.parse(open(sys.argv[1],encoding="utf-8").read(), sys.argv[1])', linuxOut], { stdio: 'inherit' })
    if (check.status !== 0) { console.error('[cua-native] Linux helper syntax check failed'); process.exit(check.status || 1) }
  }
  console.log(`[cua-native] Linux helper ready: ${linuxOut}`)
}
if (process.platform !== 'win32') {
  console.log('[cua-native] Windows native helper skipped on', process.platform)
  process.exit(0)
}
const fw = join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319')
const csc = join(fw, 'csc.exe')
if (!existsSync(csc)) {
  console.error('[cua-native] csc.exe not found:', csc)
  process.exit(1)
}
const out = join(resources, 'cua-win-x64.exe')
mkdirSync(dirname(out), { recursive: true })
const args = [
  '/nologo', '/optimize+', '/target:exe', '/platform:x64', `/out:${out}`,
  `/reference:${join(fw, 'WPF', 'UIAutomationClient.dll')}`,
  `/reference:${join(fw, 'WPF', 'UIAutomationTypes.dll')}`,
  `/reference:${join(fw, 'WPF', 'WindowsBase.dll')}`,
  `/reference:${join(fw, 'System.Drawing.dll')}`,
  `/reference:${join(fw, 'System.Windows.Forms.dll')}`,
  `/reference:${join(fw, 'System.Web.Extensions.dll')}`,
  join(root, 'native', 'cua-windows', 'CuaHelper.cs'),
]
const r = spawnSync(csc, args, { stdio: 'inherit' })
if (r.status !== 0) process.exit(r.status || 1)
console.log(`[cua-native] built ${out} (${statSync(out).size} bytes)`)
