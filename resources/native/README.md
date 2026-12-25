# resources/native — Office 编辑器的原生依赖

内嵌的 Excel 编辑器（GenOffice 内核）把工作簿的打开与保存全部交给一个 Rust 侧车进程
`xlsx-sidecar`（上游 `apps/sheets/native/xlsx-engine`）。**它是必需件**：缺了它
`workbook:select` 会以 `spawn … ENOENT` 失败，界面上的表现就是「打开 .xlsx 是一张空表」。

## 获取

```bash
npm run office:build:native
```

- 本机有 Rust 工具链时：脚本直接 `cargo build --release` 编译，并把可执行文件复制到这里；
- 已在别处编译好时：用环境变量 `XLSX_SIDECAR_PATH` 指向它，再跑同一条命令（脚本会复制过来）。

### 没有 Rust 工具链时：从官方安装包取现成的（已验证可用）

官方 Windows 安装包会把同一个文件放在 `resources/native/` 下，取出来即可（8.6 MB）：

```powershell
$dir = "$env:TEMP\genoffice-sidecar"; New-Item -ItemType Directory -Force $dir | Out-Null
$url = 'https://ghproxy.net/https://github.com/genspark-ai/genoffice/releases/download/v0.11.727/GenOfficeSetup-v0.11.727-x64.exe'
curl.exe -L -o "$dir\setup.exe" $url          # 直连 release-assets 常被墙，故走 ghproxy 等镜像
Start-Process "$dir\setup.exe" -ArgumentList '/S', "/D=$dir\app" -Wait   # 静默装到临时目录（免管理员）
Copy-Item "$dir\app\resources\native\xlsx-sidecar.exe" resources\native\ -Force
Start-Process "$dir\app\Uninstall GenOffice.exe" -ArgumentList '/S' -Wait # 卸掉临时安装
Remove-Item -Recurse -Force $dir
```

实测记录（2026-10-14）：v0.11.727 的 `xlsx-sidecar.exe` 与 `vendor/genoffice`（commit `aff3d20`）
协议兼容 —— 真实 .xlsx 能正常打开并流式加载（196 行的样本文件首屏即出）。上游新版本后
若出现打开异常，优先怀疑这里版本错配。

## 加载顺序

主进程 `electron/main/office-host.ts` 的 `resolveXlsxSidecarPath()` 依次查找：

1. 环境变量 `XLSX_SIDECAR_PATH`
2. 本目录（开发态优先，即 `resources/native/xlsx-sidecar[.exe]`）
3. `vendor/genoffice/apps/sheets/native/xlsx-engine/target/release/xlsx-sidecar[.exe]`（cargo 原始产物）

打包后只认 `<resources>/native/xlsx-sidecar[.exe]`（见 `electron-builder.json5` 的 `extraResources`），
因此发布前务必先执行 `npm run office:build:native`。

## 电脑操作 Helper（Windows / Linux）

### Windows
`cua-win-x64.exe` 是电脑操作的独立原生进程（UIA、窗口截图、窗口定向/系统输入），源码在
`native/cua-windows/CuaHelper.cs`。它用 Windows 自带的 .NET Framework `csc.exe` 编译，不依赖
.NET SDK；执行 `node scripts/build-cua-helper.mjs` 重新生成，`npm run dev` / `start` / Windows
打包脚本会自动先编译。

该文件与 `xlsx-sidecar` 一样不入库，但经上面的 `extraResources` 随安装包分发到
`<resources>/native/cua-win-x64.exe`。

### Linux
`cua-linux-helper.py` 是跨平台构建脚本从 `native/cua-linux/cua_linux_helper.py` 复制生成的
Linux Helper（不需要编译），经 `extraResources` 随 Linux 安装包分发。运行时需要系统自带的
`python3`、`libX11.so.6` 和 `libXtst.so.6`；`npm run dev` / `start` / `build-linux` 会先执行
`scripts/build-cua-helper.mjs` 并做 Python 语法检查。

- 支持 **X11 会话和 Wayland 会话下的 XWayland 窗口**（`DISPLAY` 指向 X11/XWayland）。
- AT-SPI2 无障碍（可选，但推荐）：Ubuntu/Debian 安装 `python3-gi`、`gir1.2-atspi-2.0`，
  并确保桌面无障碍桥已启用；缺失时仍可用截图和坐标输入，但 `getAccessibilityTree` /
  `invoke` / `setValue` 返回 `AX_UNAVAILABLE`。
- 坐标点击、拖动、滚轮、按键和 `typeText` 在 Linux 上统一走 XTest 系统输入。右侧「电脑操作」
  的「允许键鼠请求」默认开启，但只允许模型发起请求；本会话第一次真实键鼠操作会在对话中请求授权，
  同意后 AI-KM 自动激活目标窗口并执行，重启/新会话后重新审批。`invoke` / `setValue` 走 AT-SPI，不需要该授权。
- 非 ASCII 文本输入复用 `xdotool`（X11/XWayland）或 `wtype`（Wayland）完成；缺少时返回
  `TEXT_INPUT_UNAVAILABLE`，仍可用 AT-SPI `setValue` 写入。
- 纯 Wayland 原生窗口不允许任意枚举/按窗口截图，因此不在支持范围；这类会话只能操作
  XWayland 应用。受支持的 Linux 系统需能执行 `python3`；可用 `AIKM_CUA_PYTHON` 覆盖解释器路径。
