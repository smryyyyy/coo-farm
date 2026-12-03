# coo农场（coo-farm）移植与维护交接

> 载体：主人 2026-12-03 从 `~/Desktop/Coopanion_Custom_Farm-main` 迁到 `/Users/sunshuo/Documents/GitHub/coo农场`（git 仓库，remote `smryyyyy/coo-farm`）后重建。
> 旧 Desktop 目录已被搬空，原始交接文档丢失，本文件是新的唯一载体。

## 1. 定位与现状

- 目标：把桌宠扩展做成 **macOS + Windows 双平台**，主人接手维护并发布到 npm 市场。
- 旧包 `@lily-cooperative/custom-farm` **不再维护**；新包名 **`coo-farm`**（主人 2026-12-03 拍板；registry 实查三个候选均未被占用）。无 scope、无需额外发布权限；连带影响：本机 link 安装的目录名会从 `@lily-cooperative/custom-farm` 变成 `coo-farm`，**改名后要重新装一次**。
- 画面（overlay-electron）是**扩展自有机制**，非官方扩展契约：官方 Cortico World 模板无画面、无 WebUI 面板。
- 官方契约已对齐：`cortico.api=6`（与官方 world 模板一致）、`cortico.tags`、`describe.json`、`cortico-world` 关键字齐全。

## 2. 仓库结构与发布流（动手前必读）

| 位置 | 内容 |
|---|---|
| `custom-farm/` | **npm 包目录**：`src/`（World 逻辑）、`dist/`（WebUI bundle）、`tools/`（selftest / pack-prepare / pack-clean / gen-describe）、`package.json`、`describe.json`、`icon.png` |
| `overlay-electron/` | **Electron 画面**：`main.js`（窗口层级）、`renderer.js`（Canvas 渲染）、`zorder.ps1`（Windows 插队守护） |
| `assets/sprites/` | 367 张 PNG 素材 |
| `overlay/` | **已删除**（原 WPF/PowerShell 自绘 + WebView2 + 其守护脚本），见 §4 |
| `scripts/` | Windows 本地安装/停用脚本 |

发布流：`npm pack` 前 `prepack` 跑 `custom-farm/tools/pack-prepare.mjs`（把根 `overlay-electron/`、`assets/` 拷进包），`postpack` 跑 `pack-clean.mjs` 清理。**改画面要改根 `overlay-electron/`，不是包内**（包内那份是打包时临时生成的）。

## 3. 本轮已完成的改造

### 3.1 双平台画面（平台无关内核 + 分平台层级）

- `overlay-electron/main.js`：新增 `platformLayers()`
  - **Windows 不变**：3 窗口（bg/mid/top，level screen-saver）+ `zorder.ps1` 插队守护。
  - **macOS**：2 窗口——`under`（floating，承载 bg+mid）/ `over`（status，承载 top）；Dock 隐藏、`setActivationPolicy('accessory')`、不出启动屏、跳过 zorder。
  - `under` 层**已定案用 floating**（桌宠要浮在普通窗口之上；normal 会被普通窗口遮住，不取）。
- `overlay-electron/renderer.js`：`showTop/showBg/showMid` 增加 `LAYER='under'/'over'`，动物分支有 `animalLays` 映射表。
- `custom-farm/src/world.js`：`#electronCandidates` 增加 darwin 分支（逐级上溯找 `runtimes/electron`，最多 8 级，不写死层级）。

### 3.2 砍掉 WPF / WebView2（主人拍板「砍掉」）

删除：`overlay/` 整个目录、`#startWpf` / `#wpfPidAlive` / `#webviewRuntime`、图层引擎的 `wpf` 选项、`paths.overlayDir/overlayScript/webviewDir`、`#envCheck` 的 WPF 检测、`#stopLayers` 里的 `restart-layers.ps1 -Stop` 调用。
**保留**：`paths.overlayState`（= `home/overlay/runtime/state.json`，是图层**状态文件**路径，不是代码目录；写它的 `writeJsonAtomic` 会 `mkdir -p`，删目录后仍能自建）。

### 3.3 身份字段与文档

| 字段 | 值 |
|---|---|
| 仓库 | `https://github.com/smryyyyy/coo-farm`（repository / homepage / bugs 三处已改） |
| author | **已删除**（主人裁定非必要） |
| 版权 | `Copyright (c) 2026 smryyyyy`（根 + 包内两份 LICENSE） |
| 版本 | `1.0.0` |
| 显示名 | `coo农场 / coo-farm`（package description、cortico.displayName、locales、根/包 README、CHANGELOG） |
| `os` | `["win32","darwin"]` |
| 图标 | `logo.png`（稻穗）缩 512×512 → `custom-farm/icon.png` + `assets/icon.png` |
| README | 按 `~/Documents/GitHub/Vitals/README.md` 格式重写（居中 H1 + shields badges + 分模块 `## 功能特点`） |

### 3.4 selftest 既有崩溃已修（188/188 确定性）

原「成熟事件推送」段崩在第 477 行（`cfarm.ripe` 推不出 → TypeError），还原对照证明是**既有 bug**、非本轮引入。
根因：selftest 假时钟 `setTimeout` 单槽被 `#schedule` 重武装独占，清掉 ripe 的 1200ms 防抖（生产真实 setTimeout 并发无此问题）。
修法（只改脚手架、不动产品）：`pendingTimers` 按 handle 并发 Map（记 dueAt/delay）+ 主 tick 无条件触发 + 一次性定时器按 dueAt 到期 + 等**全部**主 tick 重武装（多个 world 共享 timers）。

## 4. 验证基线（当前全绿）

```bash
cd custom-farm && npm test                            # selftest + 图层生命周期回归，一次跑完
cd custom-farm && node tools/selftest.mjs     # → 188/188 通过，11 个事件，38 条日志，exit 0
cd custom-farm && node tools/overlay-lifecycle.test.mjs   # → 图层生命周期行为回归
node --check src/{world,index,paths,farm,catalog}.js
node tools/pack-prepare.mjs                  # → copied overlay-electron, assets（不再报缺 overlay）
grep -rn 'WPF\|WebView2\|webview' src/ ../README.md ../custom-farm/README.md describe.json   # → 无输出（注意是包内那份 describe.json，仓库根没有这个文件）
grep -rn 'restart-layers\|overlay\.ps1\|overlay-webview' src/ ../scripts/                     # → 无输出
```

## 5. 独立代码审查（buger / verifier）结论 —— 未修项

已修（发布物与代码矛盾）：包内 README 的 WPF 段落、`describe.json` 未重生成、displayName 三方不一致、CHANGELOG 版本不一致、AGENTS.md 写错 api、uninstall/install.ps1 指向已删脚本、目录注释残留。

**未修（需授权）**：
- **H1 ✅已修**：main.js 建日志流前先 mkdir 日志目录、给 logStream 加 'error' 监听（不再变成未捕获异常）；world 侧文案由「已启动」改为「已拉起（等待就绪）」。
- **H2 ✅已修**：新增 `#electronLaunchAt` + `#electronEverReady` + 模块级 `ELECTRON_LAUNCH_GRACE_MS=15000`；冷启动窗口内（还没成功起来过）不重复拉起，崩溃过后仍立即重启（保留自愈）。
- **H3 ✅已修**：`#ensureLayers` 在 `overlayEnabled` 关闭时直接 return，不再启动没有数据的图层（消除 ENOENT 崩溃 + 无限重启循环）。
- **H4 ✅已按方案 A 落地（主人 2026-12-03 拍板）**：electron@44 无 postinstall（实测 npm/pnpm 装完无 dist/path.txt，平台子包 404），因此改为**扩展自己在缺二进制时后台跑 electron 的 `install.js`**（`#ensureElectronRuntime`，默认 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`，日志 `electron-install.log`，下载完下一个 tick 自动起图层）；`#envCheck` 增加「Electron 运行时下载：进行中/已完成/失败」一行。候选顺序仍是 托管 runtime（零下载）→ 扩展包自带 → 安装目录 → 开发目录。**宿主是否提供 `runtimes/electron` 仍待真机确认**（本机 mac 未找到该目录，命中则完全零下载）。
- **行为回归验证 ✅已补齐**：`custom-farm/tools/overlay-lifecycle.test.mjs`（**41 条**断言，真进程/真信号/真文件）—— 假 electron 可执行文件接管 `world → launch.js → 假 electron` 整条真实链路，H1 另用 electron 桩跑真实的 `overlay-electron/main.js` 副本。**41/41 通过、退出码 0**；各批修复逐个反向控制（回退后 H1 7 条红、H2 拉起 4 次、H3/M1/M2 各 2 条红、破坏 `#overlayPids` → 残留清理 3 条红、改回同步枚举 → 阻塞判据 2 条红、破坏上溯查找 → registry 布局 1 条红）证明断言有识别力。并入 `npm test`（selftest + 回归）。
- **残留图层进程清理 ✅已修**：`#stopLayers` 原来只终止 `electron.pid` 里那一个 pid（每次启动都覆写同一文件），重复拉起残留的其它图层实例不会被停掉（窗口留桌面 + 占着 single instance lock）。现新增 `#overlayPids(paths)`：按**命令行含本扩展图层 main.js 绝对路径**枚举全部图层实例（mac/Linux 用 `ps -axo pid=,command=`，Windows 用 `Get-CimInstance Win32_Process` 过滤 CommandLine），停止时合并 pid 文件一起全部终止；路径同时匹配未解析路径与 realpath（mac 的 `/var` → `/private/var` 符号链接）。**绝不按进程名粗杀**——用户自己的 Electron 应用命令行里没有这个路径。
- **下载退避 ✅已修**：Electron 运行时下载失败后进入 10 分钟冷却期（`ELECTRON_INSTALL_RETRY_MS`），不再每个 tick（默认 1 秒）重下一次约 100MB；冷却期过后自动再试（网络恢复后仍能装上）。退避计时走 world 注入的 `this.now()`，测试可用假时钟推进。`#envCheck` 显示「✗ …将在 X 分钟后自动重试」。
- **下载进度可见 ✅已修（主人 2026-12-03 要求「修进度让用户看到」）**：electron 的 `install.js` 自己不吐进度（`downloadArtifact` 没传 progressCallback，stdout 静默）→ 改为扩展每 tick 去 `@electron/get` 的缓存目录（mac `~/Library/Caches/electron`，win `%LOCALAPPDATA%/electron/Cache`，可用 `cfg.electronCacheDir` 或 `ELECTRON_CACHE` 覆盖）量**最新那个 zip 的字节数**（zip 在 `<hash>/` 子目录里，扫描两层），写进 `#electronInstall.bytes` → `#envCheck` 那行显示「进行中：已下载 43.2 MB」。WebUI 不用改：它渲染的就是后端 `message`（`dist/webui.js` 的 `status.textContent = data.message`）。**顺带把「卡住」变成看得见的**：缓存文件超过 5 分钟（`ELECTRON_DOWNLOAD_STALL_MS`）没长 → 判定卡住 → 结束下载子进程、状态转 failed（写明「下载 N 分钟没有新进度」）→ 走既有 10 分钟冷却期自动重试；退出码非 0 的失败路径不变。
- **停止图层不再阻塞事件循环 ✅已修**：`#overlayPids` 原用 `execFileSync` 同步跑 `ps` / `powershell.exe`（超时 10s/15s），位于 `stop()` 路径上会把宿主事件循环卡住（Windows 最坏 15 秒）。现改为 `promisify(execFile)` 异步执行，`#stopLayers` 里 `await`；判定规则（命令行含本扩展图层 main.js 绝对路径，含 realpath 变体）原样保留；另加 `maxBuffer: 4MB`（ps 输出在繁忙机器上可能超过默认 1MB）。回归测试用「PATH 劫持的慢 ps」（忙等 1.5 秒）验证枚举期间事件循环未被冻结 —— 判据是**周期任务的最大滞后 < 200ms**（同步实现会冻结到 ps 忙等结束，实测反向控制下滞后 2031ms）＋**假 ps 进程此刻仍存活**（异步版还在后台跑，同步版早已跑完退出）；反向控制（副本把 `execFileAsync` 换成同步外观 shim）→ 这两条判据同时变红。**踩过的坑（务必留给下一轮）**：① 原来的判据是「`stop()` 调用本身的同步阻塞时长 < 200ms」，**它没有识别力** —— `world.stop()` 在 `#stopLayers` 之前先 `await this.#queue` / `await this.#save()`，所以同步实现的阻塞点落在**微任务里**，`stop()` 调用照样立即返回（实测同步阻塞=0ms，反向控制后该断言仍绿）；② 也不能「固定 sleep 之后读一次标记文件」—— 假 ps 是 node 脚本，冷启动可能比 sleep 还久，读到的会是「文件还不存在」，两种实现都绿；③ 慢 ps 的标记路径与忙等时长必须**内插**进脚本（不走 env），env 传递一旦没到位，delay 变 0、慢命令退化成快命令，整条判据失效。结论：**判据要基于「进程是否还活着」这类不依赖采样时机的可观测量**。
- **回归测试现状**：`tools/overlay-lifecycle.test.mjs` 共 **53 条断言全绿**（H1 7 条 + H2 2 条 + H3 2 条 + M1 3 条 + M2 5 条 + M3 10 条 + M4 3 条 + M5 5 条 + M6 5 条 + M7 6 条 + M8 5 条；M3 里 4 条是「停止不阻塞事件循环」，M5 里 5 条是「npm 市场安装形态下找得到 electron（含无 scope 形态）」，M6 里 5 条是「下载进度可见 + 卡住能判定」，M7 里 6 条是「Electron 运行时没解压完整就不拉起图层」，M8 里 5 条是「图层用独立 userData 目录」）。每批新断言都做了反向控制（在 /tmp 副本上破坏实现 → 对应断言变红）证明有识别力；`npm test` = selftest 188/188 + 回归 53/53，退出码 0。
- **M1 ✅已修**：`--state-path` 改用 `this.overlayFile()`（与写 state 的路径一致，宿主配了 `overlayStatePath` 也不会白屏）。
- **M2 ✅已修**：`#stopLayers` 改为 async，发 SIGTERM 后轮询等进程真正退出（上限 2s），避免旧窗口残留被 single instance lock 挡掉。
- **Electron 包目录可指定 ✅已加**：`#electronPkgDir` 支持 `cfg.electronPkgDir`（配置指定优先）。起因：仓库里 `pnpm install` 装上 electron 之后，扩展包自带的 electron 目录必然存在 → 回归测试里造的假包抢不到 → M4 三条断言变红，而且会把测试带到**真 install.js** 上（真去下 100MB）。有了可指定的入口，M4 注入自己的假目录，既不误触真下载，主人也能指定 electron 装在别处。
- **首次启动崩溃 ✅已修（2026-12-03 本机实跑发现）**：主人把扩展装进本机后，macOS 弹「"Electron" 因为出现问题而无法打开」。**不是安装失败，是首次启动崩溃，17 秒后已自愈**（随后图层窗口正常显示）。崩溃报告 `~/Library/Logs/DiagnosticReports/Electron-2026-12-03-172114.ips`：`termination.namespace = DYLD`、`indicator = "Library missing"`、`"Library not loaded: @rpath/Electron Framework.framework/Electron Framework"`、`terminated at launch`。**根因链**：① electron 的 `install.js` 解压 npm 包时，**主二进制 `Contents/MacOS/Electron` 先落盘，framework 里的符号链接（`Electron Framework → Versions/Current/Electron Framework`）最后才建**（本机实测两个符号链接的 mtime = 17:21:19，而崩溃发生在 17:21:11）；② `#electronCandidates` 的就绪判定只查「文件在不在」→ 解压中途被误判成「运行时已就绪」→ 提前拉起图层 → dyld 解析 `@rpath` 时找不到目标 → SIGABRT → macOS 弹那个框；③ 17:21:28 自愈重启成功（`electron.log`：`under window 1440x320 at 0,485` / `over window 1440x320 at 0,485` / 两层 `window shown`）。**修法**：新增导出纯函数 `electronRuntimeComplete(exePath)` —— mac 的 `.app` 形态除了主二进制存在，还要求 `Contents/Frameworks/Electron Framework.framework/Electron Framework` 能被 stat 到（符号链接链 `Versions/Current → A` 完整、目标可读）；其它形态（Windows 的 `electron.exe`、宿主托管 runtime、主人手动指定的路径）只查文件存在。`#electronCandidates` 的 `ok` 改用它。**分工别搞混**：`#electronBinaryReady`（path.txt + dist）只回答「要不要再下载一次」，**不能**也加符号链接校验 —— 解压刚结束、符号链接还没落盘时若判成「没装好」就会重跑 `install.js`、白白重复解压 100MB；「能不能启动图层」一律由候选层的 `electronRuntimeComplete` 说了算。
- **仓库放在同步盘目录下会放大这个竞态**：本机仓库在 `~/Documents/GitHub/coo农场`，被 FileProvider 接管（xattr 有 `com.apple.fileprovider.fpfs#P`），符号链接落盘比主二进制晚约 8 秒 —— 窗口从「几乎为零」被放大到「肉眼可见」。反过来，electron 官方 zip 本身**不含 bundle 签名**（`codesign` 显示 `adhoc,linker-signed`，zip 内无 `_CodeSignature` 条目），所以「签名残缺」与本次崩溃无关，别往签名方向查。
- **图层 userData 目录已隔离 ✅已修（2026-12-03）**：`overlay-electron/main.js` 原先从没设过 `app.setPath('userData')` → 我们用的是官方 Electron.app（app.name 就是 `"Electron"`），userData 落到 `~/Library/Application Support/Electron` —— 那是**所有用官方 Electron 的应用共用的目录**（本机实测：图层 helper 进程的 `--user-data-dir` 就是它，里面堆着图层写的 Cache / DIPS / DawnGraphiteCache）。Electron 的 single instance lock 是按 userData 目录算的：别的应用先启动，我们的图层就会被踢掉（"Another instance of Electron is already running"），表现是桌面农场窗口莫名不出现。现改为在 `requestSingleInstanceLock()` **之前** `app.setPath('userData', <statePath 同级>/electron-userdata)`：目录固定不随机（随机会每次启动都丢缓存、首启变慢，还会留一堆垃圾目录）；建不出来就退回默认目录，不让图层整个起不来。**顺序是关键** —— 锁用的就是这个目录，setPath 放在 lock 之后就等于没隔离。回归 M8 五条（用 electron 桩记录 app 的调用序列：设了 userData / 目录位置 / 目录被创建 / setPath 在 lock 之前 / 进程没崩）；反向控制（把 setPath 去掉）→ 3 条红。
- **describe.json 是生成物，改了源码必须重生成 ⚠️已踩坑**：`describe.json` 由 `node tools/gen-describe.mjs` 从 `src/index.js` 的 `definition.describe` 生成，**不是手写文件** —— 改了源码里的工具/事件描述而不重生成，随包发布的就是旧文案。上一轮清 WPF 残留时就是这么漏的：当时的验证命令写的是 `grep -rn 'WPF\|WebView2' ... ../describe.json`，那个路径（仓库根）**根本不存在**，grep 无输出被当成「全清了」，而真正随包发布的 `custom-farm/describe.json` 里还写着「第一次启用时环境自检发现 Electron/**WPF** 运行时缺失」—— 宿主与市场看到的描述与实际实现矛盾。直到 2026-12-03 发布前核对才发现，已用 `gen-describe.mjs` 重新生成对齐（15 tools / 7 events，diff 只 2 行）。**规矩：任何改 `src/index.js` 里 describe 定义或事件文案的改动，收尾都要跑一遍 `node tools/gen-describe.mjs` 再 `git diff --stat -- custom-farm/describe.json` 确认。**
- **指定包目录改为排他 ✅已加**：`cfg.electronPkgDir` 一旦指定，`#electronCandidates` 就**只看那个包**，不再去别处自动发现。两个理由：① 符合主人「electron 装在这里」的意图；② 修掉了**测试失真** —— 本机 17:22 真 electron 的 `dist` 解压出来后，仓库里 `custom-farm/node_modules/electron/dist/Electron.app/...` 必然存在，回归测试里注入的假包抢不到候选 → M4 三条 + M6 五条**当场变红**（基线实测 33/41）。加排他分支后，回归测试在「机器上已装 electron」与「没装」两种状态下结果一致。
- **安装形态实测（2026-12-03，本机）**：宿主装本机目录 = **link 语义**（实测 `pnpm add <目录>` 把依赖装进**源目录的 node_modules**）→ 扩展的 `EXTENSION_DIR/node_modules/electron` 命中 ✓ **本机安装可直接用**；但 **npm 市场安装**是 pnpm isolated 布局（包在 `.pnpm/<pkg>/node_modules/<scope>/<pkg>`，依赖在**上一层** `.pnpm/<pkg>/node_modules/electron`，包内 node_modules 为空）→ 原候选**不命中** → 发布后扩展找不到 electron、也触发不了自动下载 → **已修**：新增导出函数 `findElectronPkgDir(fromDir, maxUp = 2)`（从扩展包目录的父级逐级上溯，每级看 `<level>/node_modules/electron` 与 `<level>/electron`，并用 `isElectronPkgDir` 认准「package.json 里 name 是 electron + 有 install.js」，绝不误认），`#electronPkgDir` 与 `#electronCandidates`（mac 的 `dist/Electron.app/...`、win 的 `dist/electron.exe`）都接上了它。**只上溯 2 层**：pnpm isolated 的依赖在 `.pnpm/<pkg>/node_modules/electron`（带 scope 的包要 2 层）、hoisted 的在 workspace 根 `node_modules/electron`（同样 2 层内）；再往上就可能摸到用户自己 home 下的 `node_modules/electron`，扩展会往那儿跑 `install.js` 下 100MB，等于替用户改别人的目录。回归 M5 用真实 registry 布局（包内 node_modules 为空、依赖在上一层）断言它命中，且没有 electron、名字不对时都不认。
- **本机安装前置**：`custom-farm/` 必须先 `pnpm install`（electron 装到 `custom-farm/node_modules`）；electron@44 无 postinstall，二进制靠扩展首次启动时自跑 `install.js` 下载（`world.js` 里已显式传 `ELECTRON_MIRROR` 默认走 npmmirror 镜像）。
- 低优先级：`#stopLayers` 的 `home` 参数已无用；`install.ps1` 的 `-NoOverlay` 只剩提示。

## 6. 待主人拍板

1. **npm 包名**：`coo-farm`（无 scope，需先查 npm 是否被占）/ `@smryyyyy/coo-farm`（需账号有该 scope 发布权限）/ `coopanion-coo-farm`。
2. ~~mac 的 Electron 来源~~ **已定**：方案 A —— 扩展首次启动时检测到 electron 包缺二进制就后台下载（约 100MB，国内镜像），下完自动起图层；若宿主提供 `runtimes/electron` 则优先复用、零下载（该路径待真机确认）。
3. **§6 两个取舍**已定一个（under=floating）；WPF 已砍。
4. **npm 发布**：主人没弄过 npm 发布，最后再一步步带（账号/token → `npm publish` → 去 `Pal-AI-Lab/cortico-extensions` 开 `[sync] <包名>` issue 触发市场收录）。
5. **实机验证（agent 做不了）**：mac 三个点（floating 同级跨进程顺序、status 是否压菜单栏/Dock、手动装后 World 是否加载）；Windows 托管 runtime 路径形态 + 三窗口/zorder 未回归。

## 7. 发布前检查清单

- [ ] `cd custom-farm && node tools/selftest.mjs` → 188/188、exit 0
- [ ] `node tools/gen-describe.mjs` 后 describe.json 无陈旧文案
- [ ] `node tools/pack-prepare.mjs && npm pack --dry-run` 确认包内含 src/dist/overlay-electron/assets/templates/icon.png/describe.json/README/CHANGELOG/AGENTS/LICENSE
- [ ] `pnpm check:extension <包目录>`（需 pnpm + 宿主工具链）复核 `cortico.api`
- [ ] git 提交（含 `logo.png`；`custom-farm/dist` 为 build 产物且当前未被 git 跟踪 → 决定进不进版本库）
- [ ] `npm publish` + 市场收录 issue
