# AGENTS.md — 发布清单

参考官方：Cortico world 模板 AGENTS.md、docs/worlds.md、docs/extensions.md、Pal-AI-Lab/cortico-extensions 的 TAGS.md。

- [ ] 契约版本：cortico.api 须等于 pnpm check:extension <dir> 打印的 world 版本，其他值加载不了（当前 4，官方模板已 6，需确认目标宿主要求）。
- [ ] 自描述：改工具/事件/envPrompt 后跑 pnpm describe:extension <dir> 重新生成 dist/describe.json（或 node tools/gen-describe.mjs）。
- [ ] 标签：cortico.tags 列全符合 TAGS.md 的标签（含提示/警示类）；当前 game/companion/internal-state/experimental。
- [ ] CHANGELOG.md 给要发的版本加 ## <版本> 节（市场按它显示更新说明）。
- [ ] os 字段：本扩展跑 win32 + darwin，已在 package.json 声明；市场按 os 门禁安装。
- [ ] 画面（overlay-electron）是扩展自有机制，非官方扩展契约：Windows 依赖 zorder.ps1 插队守护，macOS 走 NSWindowLevel（under=floating / over=status），详见仓库根 MACOS-移植方案.md。
- [ ] pnpm check:extension <dir> 通过。
- [ ] 申请市场收录：在 Pal-AI-Lab/cortico-extensions 开标题为 [sync] <包名> 的 issue，机器人同步。
