# Changelog

## 0.50.0（占位，起始版本号以最终发布为准）

双平台版：macOS + Windows。

- 画面层平台分治：Windows 保持 3 窗口 + zorder.ps1 插队守护不变；macOS 改 2 窗口（under=floating 桌宠 / over=status 徽章），Dock 隐藏、不出启动屏、跳过 zorder.ps1。
- 托管 Electron 候选支持 macOS：逐级上溯找 runtimes/electron，复用桌宠已下载的 Electron，零额外下载。
- 修复既有 selftest「成熟事件推送」段崩溃：假时钟单槽改为按 handle 并发 Map，主 tick 无条件触发、一次性定时器按 dueAt 到期、等全部主 tick 重武装；selftest 现为 188/188 确定性通过。
- package.json 的 os 声明双平台 ["win32","darwin"]（Coopanion 扩展市场按 os 门禁安装；手动安装/pnpm 不受限）。

> 发布前务必跑 pnpm check:extension <包目录>，确认当前 Cortico/Coopanion 要求的 cortico.api 契约版本；若高于 4，需升级并适配接口后再发。
