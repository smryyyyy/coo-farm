<h1 align="center">coo农场 · coo-farm</h1>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-22%2B-3C8732?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node 22+">
  <img src="https://img.shields.io/badge/Electron-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron">
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS-0078D8?style=flat-square" alt="Windows / macOS">
  <img src="https://img.shields.io/badge/World%20API-6-FF6F00?style=flat-square" alt="World API 6">
  <img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="MIT License">
</p>

<p align="center">
  给你的桌宠自定义一个农场：田地、作物、动物、天气、状态、道具、合成表和贴图全部可定制，桌宠在任务栏上沿种地，桌面图层实时渲染。<br>
  <b>macOS + Windows 双平台；所有配置在 Coopanion WebUI 里完成，不再需要独立背包窗口。</b>
</p>

---

## 功能特点

### 种田玩法

- **种**：桌宠走到田里，消耗 1 包种子种下一棵；不同作物有不同阶段和生长天数。
- **浇**：土会变干，浇一次浇透脚下一片；太久不浇会枯萎，枯萎后只能拔掉重种。
- **收**：熟了的作物产物**掉在地上**，走过去捡进背包。
- **重复收**：番茄、草莓、黄瓜、红辣椒、蓝莓、茄子可收多次；土豆、玉米、南瓜收一次就拔掉。
- **买卖**：作物、种子、消耗品、装饰可以卖；种子、食材、装饰可以在商店买。
- **消耗与状态**：作物和食物可以消耗，默认同时增加**饱食度**和**心情**；饱食度低于 30 进入「饥饿」，默认随机消耗，可改成「桌宠主动消耗」。
- **做菜**：用合成表把食材做成蛋炒饭、番茄炒蛋、意大利面等。
- **动物**：鸡等动物默认在中层随机游走/啄食，成年后定时掉蛋；幼崽可买、可卖，成年可卖，产物要走过去捡。
- **杂草**：田里会长杂草，可以拔掉，也可以收成道具。

### 可以自定义

- **农作物**：增删作物、阶段数、每阶段天数、产物卖价、种子买价、各阶段/种子/产物贴图。
- **杂草**：增删、阶段与天数、出现权重、上/中/下图层、收获物名字/价值/贴图。
- **地面**：内置草皮、导入自己的 PNG、地表高度、农田缩放倍率。
- **装饰物**：图标、摆放贴图、上/中/下图层、缩放、买价卖价。
- **天气**：增删天气（无风不可删）、持续时间、权重、作物/装饰摇摆方向与幅度、压扁幅度、速度、心情变化。
- **状态**：数值状态、开关状态、条件规则、消耗行为（随机消耗 / 桌宠主动消耗；消耗品池默认所有可消耗道具）。
- **道具**：种子/农作物/消耗品/装饰的买价卖价、能不能吃、吃掉后的状态效果、图标。
- **合成表**：1~4 个材料合成 1 个产物，桌宠可用 `cfarm_craft` 合成。
- **设置模板 ZIP**：在「游戏配置」顶部导出/导入全部设置、参数和引用贴图；可用「田园农场」默认模板（不含存档）。
- **环境提示词**：发给桌宠的静态提示词，写「收到状态事件怎么消耗、什么时候提醒主人」等。
- **安装路径**：在「游戏配置 → 安装」里直接改，改完自动搬运并重启图层。

### 桌面图层（双平台）

- **Windows**：图层拆成 `bg` / `mid` / `top` 三个透明窗口（`bg` 在桌宠下、`mid` 在桌宠后方/下层前方、`top` 是桌宠的 owned window 永远在上层）；`zorder.ps1` 层级守护每 500ms 重新确认桌宠窗口，桌宠重新置顶/显隐/点击/重建后自动重新挂 owner，防止图层整体翻转。
- **macOS**：改双窗口——`under`（floating 级，承载桌宠）+ `over`（status 级，承载徽章），Dock 隐藏、不出启动屏、跳过 zorder 守护。
- **托管 Electron**：逐级上溯找宿主已下载的 Electron 运行时（`runtimes/electron`），找到就零额外下载；宿主没提供时由扩展自己后台下载（约 100MB，走国内镜像，进度在「游戏配置 → 环境自检」里）。画面统一走 Electron（Windows 三窗口 + zorder 守护，macOS 双窗口）。

---

## 快速开始

### 1、从扩展市场安装（推荐）

在 Coopanion 扩展页搜索「coo农场」或 `coo-farm`，安装后启用 World。

扩展包自带 `overlay-electron` / `assets`，第一次启动会复制到安装目录，不需要另外准备项目文件夹。

### 2、本地开发

**macOS**：Coopanion 0.2.27 的界面里还没有「从本机目录安装」入口，走命令行（就是官方文档里的 `cd extensions && corepack pnpm add <目录>`）：

```bash
mkdir -p ~/Library/Application\ Support/Coopanion/extensions
cd ~/Library/Application\ Support/Coopanion/extensions
printf '{\n  "name": "cortico-extensions",\n  "private": true,\n  "dependencies": {}\n}\n' > package.json
touch pnpm-workspace.yaml
pnpm add --config.strict-dep-builds=false "link:/绝对路径/到/custom-farm"
```

装完重启进程（改完扩展代码也要重启才生效）：

```bash
curl -X POST http://127.0.0.1:17788/api/run/restart
```

> 装的是 link：改仓库里的代码重启即生效，不用重新打包。扩展第一次启动会把 `overlay-electron` / `assets` 复制到安装目录；Electron 运行时缺失时会自动后台下载（约 100MB，走国内镜像），进度见「游戏配置 → 环境自检」。

**Windows**：

```powershell
# 注册本地 link
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1

# 改完扩展代码后重启进程
Invoke-RestMethod -Method Post http://127.0.0.1:17788/api/run/restart

# 只重建 World（不会重新 import 源码）
Invoke-RestMethod -Method Post http://127.0.0.1:17788/api/worlds/restart
```

---

## 游戏配置（WebUI）

- **环境自检**：页面顶部检查 Electron 运行时；显示「缺少 Electron 运行时」；**下载中会显示已下载多少 MB（进度从 Electron 的下载缓存实时量出来），长时间没有新进展会被判定为卡住、自动停止并在冷却期后重试**；第一次启用缺运行时会推一次事件让桌宠转告主人。
- **性能**：图层节流可选「不节流（默认）/ 自动 / 节流」；改完自动重启图层，默认不节流保证收获动画跟手。
- Electron 是运行时依赖（`electron@^44.4.4`，与桌宠同版本）：Electron 44 的 npm 包**不会随安装下载二进制**（包内没有 postinstall），扩展会在检测到「包装上了但没有二进制」时后台执行它的 `install.js` 下载对应平台版本（约 100MB，默认走国内镜像 `npmmirror`，日志见安装目录 `electron-install.log`）；命中桌宠已下载的 Electron 或托管 runtime（逐级上溯找 `runtimes/electron`）时零下载。落地方式见仓库根 `MACOS-移植方案.md`。
- **安装路径**：默认 `<Coopanion 数据目录>\custom-farm`；修改后自动停图层、搬目录、重启。
- **显示器**：「自动」用主屏，或从下拉选任意一块屏幕；Electron 图层约 1 秒内移动过去。
- **备份存档**：把 `state.json` 和 `custom.json` 复制到 `data\farm\backups\backup-时间\`；「读取存档」只恢复 state.json，若里面有当前设置中不存在的物品/动物会警告并拒绝读取。
- **重置一切**：先自动备份，再清空存档和全部自定义设置，World 自动重启；安装路径和上传的 PNG 不会被删。
- **模板**：「设置模板」在「游戏配置」顶部；导入前会提示模板变更可能影响背包已有物品。

> 存档和自定义配置固定在 `data\home\companion\data\farm\`，不会跟着安装路径搬走。

## 默认内容

- **18 种作物**：土豆、胡萝卜、番茄、草莓、玉米、南瓜、甜菜根、蓝莓、小白菜、花椰菜、黄瓜、茄子、大蒜、菠萝、小萝卜、红辣椒、红洋葱、西瓜。
- **饱食 / 心情**：饱食度 0~100（初始 100，每游戏日 -5，低于 30 进入饥饿）；心情 0~100（初始 60，≥70 开心，<30 无聊）。
- **食物效果**：每种作物、米饭和意大利面默认同时加饱食度和心情；蛋炒饭、番茄炒蛋、鸡蛋、鲜肉也带效果。
- **默认天气 / 商店**：无风、微风、大风、彩蛋；默认商店和 4 张食物合成表。

## 文件与数据

| 路径 | 作用 |
|---|---|
| `custom-farm/` | 扩展本体：`src/` 逻辑、`dist/` WebUI、`tools/` 自测和打包脚本、`icon.png`、`describe.json` |
| `overlay-electron/` | Electron 桌面图层（`main.js` / `renderer.js` / `zorder.ps1`） |
| `assets/sprites/` | 内置作物/杂草/地面/装饰/图标 PNG |
| `scripts/` | 本地安装/停用脚本 |

数据文件：

- 存档 `state.json` / 自定义配置 `custom.json`：`data\home\companion\data\farm\`
- 上传贴图：`<安装目录>\assets\sprites\cust_*.png`
- 配置：`data\home\companion\config.json` → `worlds.farm`

## 兼容性

- Coopanion `>= 0.2.13`，World API `6`；Node.js `>= 22`（Coopanion 自带）。
- **双平台**：Windows 10/11 + macOS；Linux 暂不支持。`os` = `["win32","darwin"]`，扩展市场按 `os` 门禁安装（本机平台不在其中则禁用安装，手动装/pnpm 不受限）。
- Electron 是运行时依赖（`electron@^44.4.4`，与桌宠同版本）：安装时按平台下载一次（各平台约 100MB）；宿主若提供托管 runtime（逐级上溯找 `runtimes/electron`）则命中就不额外下载 —— **macOS 上目前宿主没有提供，一律走下载**。
- Windows 10/11 已实机测试；macOS 代码完成、待实机验证（floating 层级顺序 / status 是否压菜单栏 / 手动装后 World 加载）。

---

## 许可证

MIT License

---

## 致谢

本项目基于 [Coopanion_Custom_Farm]([https://github.com/LilyCooperative/Coopanion_Custom_Farm))修改而来，感谢原作者的出色设计。

---

*本软件由 AI 辅助编写。*

