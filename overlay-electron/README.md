# Electron / HTML overlay（实验）

Electron 透明置顶窗口 + Canvas 渲染农场画面（状态存 `overlay/runtime/state.json`）。

## 状态

- **Windows**：Electron 三窗口（`main.js`/`renderer.js` + `zorder.ps1` 层级守护）；**macOS**：双窗口（under=floating / over=status），Dock 隐藏、跳过 zorder。
- **macOS / Linux**：World 检测到 `electron` 依赖后启动本目录；**没有实机测试**，欢迎反馈。
- 当前 Electron 渲染器覆盖：地面、作物、大树、稻草人、野草、掉落物、水特效、闪光粒子、收割粒子、掉落物弹跳/吸附、天气摇摆/压扁拉长。
- 尚未覆盖：两层 z-order（背景层在桌宠后、前景层在桌宠前）、桌宠隐藏联动、多屏跟随。
- 跨平台：Windows 三窗口 + zorder 守护；macOS 双窗口（NSWindowLevel floating/status），无需 zorder。

## 安装

`electron` 是 `custom-farm/package.json` 的 dependency：

```powershell
cd custom-farm
npm install
```

Coopanion 扩展页安装时也会安装扩展的运行时依赖 `electron`（`electron@^44.4.4`，与桌宠同版本），安装流程会按平台下载一次二进制（约 100MB）。没有 `electron` 时，World 会退而寻找托管 runtime 与系统里已有的 Electron；都找不到就只保留 WebUI。

## 直接运行

```powershell
node overlay-electron/launch.js `
  --state-path .\overlay\runtime\state.json `
  --assets-dir .\assets\sprites `
  --pid .\overlay-electron\runtime.pid `
  --log .\overlay-electron\runtime.log
```

## 限制

- Electron 窗口目前使用主显示器工作区，不跟随桌宠换屏。
- 透明窗口依赖系统合成器；Linux 需要桌面合成器，macOS 需要屏幕录制权限之外无特殊要求。
- 如果启动失败，World 会保留 WebUI（图层不显示）。
