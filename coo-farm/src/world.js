/**
 * Coo 农场 World。
 *
 * 地里长着任意多棵作物（不重叠），每棵有自己的位置、等级、水分。
 * 熟了不发光：收下来的东西**掉在地上**，桌宠要走过去捡，捡起来才进背包。
 * 太久不浇水会枯萎；生长周期直接用真实配置数据（src/crops.js）。
 *
 *    cfarm_status    看田、看背包、看地上掉了什么
 *    cfarm_stand     站到某个位置（at 必填，来自 pet_move_to）
 *    cfarm_plant     在脚下种一棵（位置可自己挑，也可让世界随机）
 *    cfarm_water     浇水（先走到跟前，一次浇一片）
 *    cfarm_harvest   收脚下这棵，产物掉在地上
 *    cfarm_collect   把脚下的掉落物收进背包
 *
 * 刷新是纯代码 tick，只有「缺水 / 熟了 / 需要吃东西」才 pushEvent；
 * 「新的一天」要 dailyEvent=true 才推，绝不因刷新本身唤醒模型。
 */
import { spawn } from 'node:child_process';
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, copyFile, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CROPS, ROTATION } from './crops.js';
import { FarmCatalog } from './catalog.js';
import { live } from './catalog-state.js';
import { buildZip, readZip } from './zip.js';
import { bundleHome, defaultHome, EXTENSION_DIR, makePaths } from './paths.js';
import { CROP_PRICES, FURNITURE, FURNITURE_ENABLED, SEED_BY_CROP, SEED_BY_ID, SEEDS, sellPriceOf } from './shop.js';
import { normalizeWeathers, pickWeather, weatherById, weatherFxOf } from './weather.js';
import { advanceAnimal, animalItemOf, animalStage, animalView, normalizeAnimalState } from './animals.js';
import {
  DEFAULTS,
  DRY_BELOW,
  REACH,
  STATE_VERSION,
  X_MAX,
  X_MIN,
  advance,
  applyFarmSize,
  clamp01,
  clockText,
  collect,
  cropFromText,
  cropOf,
  harvest,
  harvestWeed,
  clearAt,
  isRipe,
  levelOf,
  migrate,
  moistureFactor,
  nearestPlot,
  newState,
  normalizeWeeds,
  overlayView,
  removeDeadAt,
  compareValue,
  tickStates,
  consumeActions,
  round2,
  buy,
  buyMany,
  placeFurniture,
  placeDecoration,
  plant,
  pull,
  seedWeeds,
  sell,
  stand,
  summary,
  water,
  waterTargets,
  weedTypeOf,
} from './farm.js';

/** Electron 图层冷启动宽限期：Electron 就绪前 pid 文件还没落盘，这段时间内不重复拉起图层。 */
const ELECTRON_LAUNCH_GRACE_MS = 15000;

/** Electron 运行时下载失败后的冷却期：期间不重试，避免每秒重下一次约 100MB。 */
const ELECTRON_INSTALL_RETRY_MS = 10 * 60 * 1000;

/**
 * 下载停滞多久算卡住：这段时间里缓存文件一点没长 → 判定下载死了，结束它走冷却期重试。
 * 用「进度没动」而不是「总时长」，这样慢但正常的下载不会被误杀。
 */
const ELECTRON_DOWNLOAD_STALL_MS = 5 * 60 * 1000;

/** 异步执行外部命令（枚举图层进程用），避免 stop() 路径上同步阻塞事件循环。 */
const execFileAsync = promisify(execFile);

/**
 * 一个目录是不是 electron 的 npm 包目录。
 * 认准 package.json 里 name 是 electron、且有 install.js —— 不然会把别的东西当成 electron 包。
 */
export function isElectronPkgDir(dir) {
  try {
    if (!existsSync(join(dir, 'package.json'))) return false;
    const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    if (!meta || meta.name !== 'electron') return false;
    return existsSync(join(dir, 'install.js'));
  } catch {
    return false;
  }
}

/**
 * 从 fromDir 的父级开始逐级上溯，找 electron 包目录。
 *
 * npm 市场安装走的是 pnpm isolated 布局：扩展包在
 *   .pnpm/<pkg>/node_modules/<scope>/<pkg>      ← 扩展自己（包内 node_modules 是空的）
 * 它的依赖 electron 却在**上一层**
 *   .pnpm/<pkg>/node_modules/electron
 * 只看包内 node_modules 会全部落空 → 发布后图层永远起不来，连自动下载都触发不了。
 * 每级同时看 <level>/node_modules/electron 与 <level>/electron，覆盖带 scope 与不带 scope 两种包名。
 *
 * 只上溯两层就够：pnpm isolated 的依赖在 .pnpm/<pkg>/node_modules/electron（带 scope 的包要上溯 2 层），
 * hoisted 布局的依赖在 workspace 根 node_modules/electron（同样 2 层内）。
 * 再往上就可能摸到用户自己 home 下的 node_modules/electron —— 扩展会往那儿跑 install.js 下 100MB，
 * 等于替用户改别人的目录，不能越界。
 */
/**
 * 选出要用的 electron 包目录。
 *
 * 主人显式指定了（cfg.electronPkgDir）→ **只看那个包**：指定无效就返回 null，
 * 绝不去别处自动发现。否则会静默跑到别处的 electron 去跑 install.js，往 pnpm store
 * 里解压几百 MB，主人从设置里根本看不到发生了什么（2026-12-04 buger 复核实证）。
 *
 * 没指定 → 按 dirs 的顺序自动发现，认准「package.json 里 name 是 electron + 有 install.js」。
 */
export function pickElectronPkgDir(pinned, dirs = []) {
  const p = String(pinned || '').trim();
  if (p) return isElectronPkgDir(p) ? p : null;
  for (const dir of dirs) {
    try { if (isElectronPkgDir(dir)) return dir; } catch { /* 读不到就跳过 */ }
  }
  return null;
}

export function findElectronPkgDir(fromDir, maxUp = 2) {
  let level = resolve(String(fromDir || ''));
  for (let i = 0; i < maxUp; i += 1) {
    const parent = dirname(level);
    if (!parent || parent === level) break;
    level = parent;
    for (const dir of [join(level, 'node_modules', 'electron'), join(level, 'electron')]) {
      if (isElectronPkgDir(dir)) return dir;
    }
  }
  return null;
}

/**
 * electron 包目录里的可执行文件：mac 是 .app 形态，Windows 是 electron.exe，Linux 是 electron。
 */
export function electronExeIn(pkgDir) {
  const dir = String(pkgDir || '');
  if (process.platform === 'darwin') return join(dir, 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron');
  return join(dir, 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
}

/**
 * Electron 可执行文件是不是真的能用 —— 不只是「文件在不在」。
 *
 * 踩坑（2026-12-03 本机实跑）：electron 的 install.js 解压 npm 包时，
 * 主二进制 Contents/MacOS/Electron **先**落盘，framework 里的符号链接
 * （Electron Framework → Versions/Current/Electron Framework）**最后**才建。
 * 只查文件是否存在，会在解压中途误判成「运行时已就绪」→ 提前拉起图层 →
 * dyld 直接报 "Library not loaded: @rpath/Electron Framework.framework/Electron Framework"
 * → macOS 弹「"Electron" 因为出现问题而无法打开」
 * （崩溃报告：~/Library/Logs/DiagnosticReports/Electron-*.ips）。
 *
 * 所以 mac 的 .app 形态必须连 rpath 目标一起验：符号链接链断了（Versions/Current
 * 还没建、目标文件还没落盘）一律判不可用。其它形态（Windows 的 electron.exe、
 * 宿主托管 runtime、主人手动指定的任意路径）只查文件存在。
 */
export function electronRuntimeComplete(exePath) {
  const file = String(exePath || '');
  if (!file) return false;
  if (!existsSync(file)) return false;
  const m = /Electron\.app[\\/]Contents[\\/]MacOS[\\/]/.exec(file);
  if (!m) return true;   // 不是 mac 的 .app 形态：只看文件存在
  const appDir = file.slice(0, m.index + 'Electron.app'.length);
  const framework = join(appDir, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Electron Framework');
  try {
    const st = statSync(framework);
    return st.isFile() && st.size > 0;
  } catch {
    return false;   // 符号链接链断了（解压没完）或目标缺失
  }
}

const ENV_PROMPT = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));
/** Electron 图层写出的显示器列表；配置页的「显示器」下拉用它。 */
let screenChoices = [];

export function screenOptions(language = 'zh') {
  const zh = String(language).toLowerCase().startsWith('zh');
  const out = [{ value: '', label: zh ? '自动（主屏）' : 'Auto (primary)' }];
  for (const [i, d] of screenChoices.entries()) {
    out.push({ value: String(d.id), label: String(d.label || (zh ? '显示器 ' : 'Display ') + (i + 1)) + (d.primary ? (zh ? '（主屏）' : ' (primary)') : '') });
  }
  return out;
}
const msg = (err) => (err instanceof Error ? err.message : String(err));

const pct = (x) => (x === null || x === undefined ? '?' : Math.round(Number(x) * 100));

const CROP_LIST = () => Object.values(CROPS).map((c) => c.name + '(' + c.key + ')').join('、');

export const FARM_TOOL_DECLS = [
  {
    name: 'cfarm_status',
    tags: ['read', 'snapshot'],
    description: '查看田地：每棵作物的位置 xPct（屏幕底部百分比）、等级、成熟进度、水分、是否熟了/枯萎了、还能收几次，以及背包里有什么、地上掉了什么、野草有几丛/哪些能收、摆放的装饰物在哪个位置、主人自定义的状态（数值 + 开关）当前是多少。最后一行「最近田里的变化」会列出最近少掉的棵和原因——田空了先看这行，别当成存档被清。想知道情况就查这个，田地不会主动推送生长进度。',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'cfarm_stand',
    tags: ['write'],
    description: '站到某个位置。at 必填：先用桌宠自己的 pet_move_to 走过去，再把到达的位置（回执里那个百分比除以 100）填进 at。给了 plot 还会顺便校验你有没有真的站到那棵旁边。播种、收割、捡东西都要靠它放行。',
    parameters: {
      type: 'object',
      properties: {
        at: { type: 'number', minimum: 0, maximum: 1, description: '你现在的位置（0~1），pet_move_to 回执里那个百分比除以 100。必填。' },
        plot: { type: 'integer', description: '可选：顺便声明你站在几号地旁边。' },
      },
      required: ['at'],
      additionalProperties: false,
    },
  },
  {
    name: 'cfarm_plant',
    tags: ['write'],
    description: '在脚下种一棵。必须先用 pet_move_to 走过去并 cfarm_stand 报好位置。种一棵要消耗 1 包对应种子（背包里的 seed_tomato 这种）；没有种子就自己补 1~2 包（cfarm_shop 看价、cfarm_buy 买），不用问主人。crop 可以填作物名（番茄/南瓜/玉米/土豆/草莓/小白菜等），不填就按轮作自动选；x 不填就种在脚下，也可以自己指定 0~1，但必须在当前农田范围内（农田始终以屏幕中心为中线，宽度可调）。默认允许轻微重叠，太挤会被拒绝并告诉你已经种在哪些百分比。',
    parameters: {
      type: 'object',
      properties: {
        crop: { type: 'string', description: '作物名或者 key；不填自动轮作。' },
        x: { type: 'number', minimum: 0, maximum: 1, description: '种在屏幕底部哪个位置；不填就种在脚下。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cfarm_water',
    tags: ['write'],
    description: '浇水：走到一棵旁边（先 pet_move_to + cfarm_stand），一次把够得着的这一片全浇透（含旁边几棵，不用一株一株浇）。给 plot 就以那棵为中心，省略就以你站的位置为中心。已经浇透的会跳过。太久不浇会枯萎，枯了浇不活，要拔掉重种。',
    parameters: {
      type: 'object',
      properties: {
        plot: { type: 'integer', description: '可选：以这棵为中心浇它和旁边够得着的；省略则浇你脚下够得着的全部。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cfarm_harvest',
    tags: ['write'],
    description: '收割脚下这棵熟的作物，或者一丛长成、带收获物的杂草。产物会掉在地上，不会直接进背包——收完再 cfarm_collect 才拿到手。必须站过去。番茄能收 4 次、草莓 5 次，收完退回中间等级继续长；小麦/土豆/卷心菜/玉米/南瓜只能收 1 次，收完就拔掉（所以收一次地里就少一棵，不是 bug）。杂草要长到最高阶段才收得动；没配收获物的杂草只能靠 cfarm_plant 铲掉。',
    parameters: {
      type: 'object',
      properties: {
        plot: { type: 'integer', description: '收哪一棵；省略则收脚下这棵。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cfarm_quickfarm',
    tags: ['write'],
    description: '一次完成脚下这一片的收、捡、补种、浇水。配合 pet_move_to 使用：先让桌宠走到 x 附近，再调用本工具，不需要再单独 cfarm_stand。默认收成熟作物并捡进背包、自动补同种种子（种子不够会尝试买）、给附近作物浇水；传入 clear:true 会先铲掉附近的枯苗/活作物再补种。返回每个动作的结果。',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number', description: '目标位置 0~1；省略则用当前站立位置。' },
        plot: { type: 'integer', description: '可选：以这块地为中心。' },
        crop: { type: 'string', description: '可选：补种指定作物；默认沿用被收作物的种类。' },
        clear: { type: 'boolean', description: '是否先铲掉附近枯死/挡路的作物。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cfarm_clear',
    tags: ['write'],
    description: '铲除脚下的作物或杂草：活的、枯的、野草都能铲，不产生收获物。要先用 pet_move_to + cfarm_stand 站到旁边；给 plot 可指定地号。用户说“拔掉/铲掉/清掉”活作物时用这个，不要用只拔枯苗的 cfarm_pull。',
    parameters: {
      type: 'object',
      properties: {
        plot: { type: 'integer', description: '铲哪一棵；省略则铲脚下最近的作物或杂草。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cfarm_pull',
    tags: ['write'],
    description: '拔掉一棵枯萎的作物（要站在它跟前）。枯萎的作物浇不活，只能拔掉重种；拔的时候会冒一团烟。',
    parameters: {
      type: 'object',
      properties: { plot: { type: 'integer', description: '拔哪一棵；省略则拔脚下这棵。' } },
      additionalProperties: false,
    },
  },
  {
    name: 'cfarm_sell',
    tags: ['write'],
    description: '把背包里有出售价的道具卖掉换金币（作物/种子/消耗品/装饰）。没在「道具自定义」里设出售价的不能卖。不给 count 就全卖。',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: '背包里的 item id 或名字，比如 tomato / 番茄 / seed_tomato。' },
        count: { type: 'integer', description: '卖几个；省略=全卖。' },
      },
      required: ['item'],
      additionalProperties: false,
    },
  },
  {
    name: 'cfarm_shop',
    tags: ['read'],
    description: '看商店：列出所有设了购买价的种子/消耗品/装饰（买价、卖价）。没设购买价的不在商店；没设出售价的不能卖。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['seed', 'consumable', 'decor', 'animal', 'furniture', 'all'], description: '看哪一类；默认 all。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cfarm_buy',
    tags: ['write'],
    description: '买设了购买价的道具（种子/消耗品/装饰）：id 是道具 id（seed_tomato），count 一次买几个；也可以 items:[{id,count}] 一次买多种。买来先进背包；装饰要再用 cfarm_place 摆。种子不够可以自己补 1~2 包，不用问；买装饰/大件先问主人。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '道具 id（seed_tomato / coffee / scarecrow）' },
        count: { type: 'integer', description: '买几个（默认 1，最多 99）' },
        items: {
          type: 'array',
          description: '一次买多种（推荐，省 token）：[{id:"seed_tomato",count:1},{id:"coffee",count:2}]',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              count: { type: 'integer' },
            },
            required: ['id'],
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cfarm_place',
    tags: ['write'],
    description: '把背包里的装饰道具放到农场地面上（消耗 1 个）。「上」层装饰和杂草同层，会清掉落点杂草；「下」层在作物后方、不清草。x 不填就放在你当前站的位置。必须先买/合成到背包里，且道具在「道具自定义」里配了摆放贴图。',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: '装饰道具 id 或名字（比如 scarecrow / 稻草人）' },
        x: { type: 'number', description: '放到屏宽的百分之几（0~1）；省略=你站的位置' },
      },
      required: ['item'],
      additionalProperties: false,
    },
  },
  {
    name: 'cfarm_collect',
    tags: ['write'],
    description: '把脚下够得着的掉落物收进背包。必须站过去（先 cfarm_stand 报位置）。地上没有就报错并告诉你掉落物在哪些百分比。',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'cfarm_consume',
    tags: ['write'],
    description: '吃掉背包里的作物 / 杂草收获物，用来缓解「饥饿」这类状态。需要主人先在「状态自定义」里配好消耗行为（触发状态 + 可消耗道具 + 状态效果）。item 不填就自动挑背包里第一种可吃的；count 默认 1。吃掉后会按配置加减状态值（通常是饱食度）。',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: '可选：产物 id 或名字（比如 tomato / 番茄）。不填自动挑。' },
        count: { type: 'integer', minimum: 1, maximum: 99, description: '吃几个，默认 1。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cfarm_craft',
    tags: ['write'],
    description: '按「道具合成表」消耗背包里的材料合成道具。recipe 填合成表 id；不填就列出所有合成表和材料。材料不够会报缺什么。',
    parameters: {
      type: 'object',
      properties: {
        recipe: { type: 'string', description: '合成表 id（不填=列出所有合成表）' },
      },
      additionalProperties: false,
    },
  },
];

/**
 * WebUI「配置」页签里的 Coo 农场玩法参数。
 *
 * 键是 `worlds.coo-farm.*`，必须与 `DEFAULTS` 里的键一一对应（dry-mount 会检查）。
 * 都是 hot：写回 config.json 后，下一次 tick 就按新值跑，不需要重启。
 */
function farmConfigGroups(language = 'zh', defaultHomePath = '') {
  const zh = String(language).toLowerCase().startsWith('zh');
  const t = (a, b) => (zh ? a : b);
  const num = (title, description, minimum, maximum, suffix) => ({
    type: 'number', title, description, minimum, maximum, 'x-hot': true,
    ...(suffix ? { 'x-suffix': suffix } : {}),
  });
  const int = (title, description, minimum, maximum, suffix) => ({
    type: 'integer', title, description, minimum, maximum, 'x-hot': true,
    ...(suffix ? { 'x-suffix': suffix } : {}),
  });
  const bool = (title, description) => ({ type: 'boolean', title, description, 'x-hot': true });
  const dir = (title, description) => ({
    type: 'string',
    title,
    description,
    'x-hot': true,
    'x-path': { kind: 'directory', ...(defaultHomePath ? { recommendedDir: defaultHomePath } : {}) },
  });

  return [
    {
      id: 'world:farm/interaction',
      owner: 'world:coo-farm',
      schema: {
        type: 'object',
        title: t('交互设置', 'Interaction'),
        description: t('控制成熟、浇水和收获时桌宠要发多少次请求。模板设置已移到「游戏模板」页；若本页部分设置没有显示，重新打开本页一次即可加载。', 'Controls how many pet requests ripening, watering and harvesting cause. Template settings moved to Game templates; if some settings are missing, reopen this page once.'),
        properties: {
          'worlds.coo-farm.farmMode': {
            type: 'string',
            title: t('种田交互模式', 'Farming interaction'),
            description: t('请求全部独立：每次只做一个动作；请求部分合并：走过去后一次完成收获、补种、浇水；全自动无请求：作物自动收进背包、自动买种子并补种浇水，不唤醒桌宠。', 'Independent requests: one action per request. Partly merged: walk once, then harvest, replant and water in one action. Fully automatic: harvest to bag, buy seeds, replant and water without waking the pet.'),
            'x-options': 'farm-modes',
            'x-hot': true,
          },
        },
      },
    },
    {
      id: 'world:farm/init',
      owner: 'world:coo-farm',
      schema: {
        type: 'object',
        title: t('初始化', 'Initialization'),
        description: t('新开局参数。', 'Initial values for a fresh game.'),
        properties: {
          'worlds.coo-farm.startCoins': int(t('新开局初始金币', 'Starting coins'), t('默认 120，只影响新开档。', 'Default 120; only affects a new save.'), 0, 100000),
          'worlds.coo-farm.resetCoinsNow': bool(t('重置金币', 'Reset coins'), t('打开后立即把当前金币重置为上面的初始金币。', 'Turn on to reset current coins to the starting amount above.')),
        },
      },
    },
    {
      id: 'world:farm/display',
      owner: 'world:coo-farm',
      schema: {
        type: 'object',
        title: t('显示', 'Display'),
        description: t('桌面图层放在哪块屏幕、用哪个引擎，以及是否显示。', 'Which screen and engine hosts the overlay, and whether it is shown.'),
        properties: {
          'worlds.coo-farm.screen': {
            type: 'string',
            title: t('显示器', 'Display'),
            description: t('图层放在哪块屏幕；「自动」跟随主屏。', 'Which display hosts the overlay; Auto uses the primary display.'),
            'x-options': 'farm-screens',
            'x-hot': true,
          },
          'worlds.coo-farm.overlayEngine': {
            type: 'string',
            title: t('图层引擎', 'Overlay engine'),
            description: t('自动：找备用 Electron，找不到就用托管 runtime；不会额外下载 Electron。', 'Auto finds a fallback Electron or uses the hosted runtime; no extra Electron download.'),
            'x-options': 'farm-engines',
            'x-hot': true,
          },
          'worlds.coo-farm.electronPath': {
            type: 'string',
            title: t('备用 Electron', 'Fallback Electron'),
            description: t('可选：electron.exe 路径。留空自动找安装目录/扩展包里的 electron。', 'Optional path to electron.exe; blank auto-detects it in the install/package folders.'),
            'x-path': { kind: 'file', extensions: ['exe'] },
            'x-hot': true,
          },
          'worlds.coo-farm.overlayEnabled': bool(t('写桌面图层的 state.json', 'Write the overlay state.json'), t('默认开。关掉后桌面农场停止更新。', 'On by default. Off stops the desktop farm from updating.')),
          'worlds.coo-farm.hideFarm': bool(t('隐藏农场', 'Hide farm'), t('勾选后停止桌面图层；农场仍在后台生长，取消勾选恢复。', 'Stop the desktop overlay; the farm keeps growing. Uncheck to show it again.')),
        },
      },
    },
    {
      id: 'world:farm/other',
      owner: 'world:coo-farm',
      schema: {
        type: 'object',
        title: t('其他设置', 'Other settings'),
        description: t('安装路径和图层性能等不常改的设置。', 'Less frequently changed settings such as install path and layer performance.'),
        properties: {
          'worlds.coo-farm.installPath': dir(
            t('安装路径', 'Install path'),
            t('默认 <Coopanion 数据目录>\\coo-farm；改完自动搬过去。', 'Defaults to <Coopanion data>\\coo-farm; the folder is moved automatically when changed.'),
          ),
          'worlds.coo-farm.throttle': {
            type: 'string',
            title: t('节流', 'Throttling'),
            description: t('不节流：禁用后台/遮挡节流（推荐）。自动：交给 Chromium。节流：允许后台和遮挡时降帧。', 'Off disables background/occlusion throttling (recommended). Auto lets Chromium decide. On allows lower frame rates when backgrounded or occluded.'),
            'x-options': 'farm-throttle',
            'x-hot': true,
          },
        },
      },
    },
  ];
}

export class FarmWorld {
  #host = null;
  #state = null;
  #started = false;
  #timer = null;
  #queue = Promise.resolve();
  #paths = null;
  #homeChanged = false;
  #previousHome = null;
  #layerEngineKey = '';
  #envCheckPending = false;
  #cmdTimer = null;
  #layerChild = null;
  #layerAt = 0;
  /** 上一次拉起 Electron 图层的时间（冷启动宽限期用）。 */
  #electronLaunchAt = 0;
  /** 图层是否曾经就绪过：崩溃后要立即重启，只有冷启动窗口内才等宽限期。 */
  #electronEverReady = false;
  /** Electron 运行时下载状态：idle / running / done / failed。bytes/updatedAt 让主人看得到进度。 */
  #electronInstall = { state: 'idle', at: 0, message: '', bytes: 0, updatedAt: 0, file: '' };
  /** 正在跑的下载子进程：卡住时要把它结束掉。 */
  #electronInstallChild = null;
  #hidden = false;
  /** 上一次 cfarm_status 的真实时间/游戏日：用来说明"这中间过了多久"，免得桌宠把走时当成跳档。 */
  #lastStatusAt = 0;
  #lastStatusDay = 0;
  #ripePending = new Set();
  #ripeTimer = null;
  /** 重启后的第一拍：合并模式要把已经成熟/缺水的地块重新汇总推送一次。 */
  #firstTick = true;
  /** 农场自定义（地面 / 作物 / 杂草），启动时从 data\farm\custom.json 载入。 */
  #catalog = null;

  constructor(opts = {}) {
    this.id = opts.id ?? 'coo-farm';
    this.cfg = opts.cfg ?? {};
    this.dataDir = opts.dataDir ?? process.cwd();
    this.botDir = opts.botDir ?? process.cwd();
    this.packageDir = opts.packageDir ?? process.cwd();
    this.persistConfig = typeof opts.persist === 'function' ? opts.persist : null;
    this.restartWorld = typeof opts.restart === 'function' ? opts.restart : null;
    // 是否由这个 World 管桌面图层的启停（单元测试里传 false，避免碰到真实图层）
    this.manageLayers = opts.manageLayers !== false;
    this.language = 'zh';
    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    this.random = typeof opts.random === 'function' ? opts.random : Math.random;
    this.setTimeoutImpl = opts.timers?.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutImpl = opts.timers?.clearTimeout ?? ((t) => clearTimeout(t));
  }

  // ------------------------------------------------------------------ 配置
  #num(key, min, max) {
    const override = this.#catalog?.settings?.[key];
    const raw = override === undefined || override === null ? this.cfg?.[key] : override;
    const fallback = Number(DEFAULTS[key]);
    const n = Number(raw === undefined || raw === null ? fallback : raw);
    const base = Number.isFinite(n) ? n : fallback;
    return Math.min(Math.max(base, min), max);
  }

  #flag(key) {
    const override = this.#catalog?.settings?.[key];
    const raw = override === undefined || override === null ? this.cfg?.[key] : override;
    if (raw === undefined || raw === null) return Boolean(DEFAULTS[key]);
    return Boolean(raw);
  }

  #cfgAll() {
    // 屏幕宽度以图层实际工作区为准：overlay 每次重排会写 runtime/screen.json。
    // 换电脑/改分辨率后这里自动跟上，格宽、作物间距和农田边界都是同一套 DIP。
    let screenWidth = this.#num('screenWidth', 640, 8192);
    try {
      const info = JSON.parse(readFileSync(join(dirname(this.overlayFile()), 'screen.json'), 'utf8'));
      if (Number.isFinite(info.width) && info.width >= 320) screenWidth = Math.round(info.width);
    } catch { /* 图层还没起来，用配置值 */ }
    const pointsPerDay = this.#num('pointsPerDay', 1, 100000);
    // 生长点/天改了：阈值要重算（days 不变，只是换算成生长点）
    try { this.#catalog?.setPointsPerDay(pointsPerDay); } catch { /* 目录没加载就算了 */ }
    // 浇水三项已搬到「农场自定义 → 生态」：以 custom.json 为准，config 只作首次默认值
    const water = this.#catalog?.status?.water ?? null;
    return {
      ...DEFAULTS,
      farmMode: ['independent', 'merge', 'auto'].includes(String(this.cfg?.farmMode ?? 'merge')) ? String(this.cfg?.farmMode ?? 'merge') : 'merge',
      screen: String(this.cfg?.screen ?? ''),
      overlayEngine: ['auto', 'electron'].includes(String(this.cfg?.overlayEngine ?? 'auto')) ? String(this.cfg?.overlayEngine ?? 'auto') : 'auto',
      electronPath: String(this.cfg?.electronPath ?? ''),
      throttle: ['off', 'auto', 'on'].includes(String(this.cfg?.throttle ?? 'off')) ? String(this.cfg?.throttle ?? 'off') : 'off',
      maxPlants: this.#num('maxPlants', 1, 64),
      screenWidth,
      zoom: this.#num('zoom', 1, 8),
      spriteGapPx: this.#num('spriteGapPx', 0, 64),
      cropGapScale: this.#num('cropGapScale', 0.5, 1.2),
      cropGapPct: this.#num('cropGapPct', 0, 10),
      cropScale: this.#num('cropScale', 0.3, 2.5),
      dropScale: this.#num('dropScale', 0.3, 3),
      groundHeight: this.#num('groundHeight', 2, 40),
      weathers: normalizeWeathers(this.#catalog?.settings?.weathers ?? DEFAULTS.weathers),
      stripHeight: this.#num('stripHeight', 120, 800),
      farmScale: this.#num('farmScale', 0.25, 2),
      farmCells: Math.round(this.#num('farmScale', 0.25, 2) * 48),
      startWeeds: this.#num('startWeeds', 0, 60),
      maxWeeds: this.#num('maxWeeds', 0, 60),
      weedPerDay: this.#num('weedPerDay', 0, 2),
      weedClearRadius: this.#num('weedClearRadius', 0, 0.2),
      pointsPerDay,
      realMinutesPerDay: this.#num('realMinutesPerDay', 0.005, 1440),
      maxStepDays: this.#num('maxStepDays', 0.01, 1000),
      dryPerDay: water ? Number(water.dryPerDay) : this.#num('dryPerDay', 0, 20),
      waterEnabled: water ? water.enabled !== false : true,
      waterWither: water ? water.wither !== false : true,
      waterGain: water ? Number(water.waterGain) : this.#num('waterGain', 0, 5),
      wiltDays: water ? Number(water.wiltDays) : this.#num('wiltDays', 0.01, 1000),
      drynessBase: this.#num('drynessBase', 0, 5),
      drynessGain: this.#num('drynessGain', 0, 10),
      sowMoisture: this.#num('sowMoisture', 0, 1),
      startMinute: this.#num('startMinute', 0, 1439),
      minutesPerDay: this.#num('minutesPerDay', 1, 1440),
      startCoins: this.#num('startCoins', 0, 1e9),
      stateDefs: this.#catalog?.states ?? [],
      stateRules: this.#catalog?.rules ?? [],
    };
  }

  #tickMs() {
    return Math.round(this.#num('tickIntervalMs', 1000, 3600000));
  }

  // ------------------------------------------------------------------ 安装目录
  #installMarker() {
    return join(this.dataDir, 'farm', 'install-home.txt');
  }

  #readInstallMarker() {
    try {
      const value = readFileSync(this.#installMarker(), 'utf8').trim();
      return value || null;
    } catch { return null; }
  }

  #writeInstallMarker(home) {
    try {
      mkdirSync(join(this.dataDir, 'farm'), { recursive: true });
      writeFileSync(this.#installMarker(), home, 'utf8');
    } catch { /* 只是个提示文件，写不了不影响 */ }
  }

  /** 把扩展包自带的 overlay / overlay-electron / assets 同步到 home。 */
  #copyBundleHome(target) {
    const source = bundleHome(this.packageDir);
    if (!source || resolve(source) === resolve(target)) return;
    // 只拷 overlay-electron / assets；overlay 代码目录已删（状态目录 overlay/runtime 运行时自建）
    for (const name of ['overlay-electron', 'assets']) {
      const src = join(source, name);
      const dst = join(target, name);
      if (!existsSync(src)) continue;
      try {
        mkdirSync(dirname(dst), { recursive: true });
        // 图层代码每次覆盖（升级扩展后能拿到新代码）；素材只补缺失文件，保留用户上传的 cust_*。
        cpSync(src, dst, {
          recursive: true,
          force: name !== 'assets',
          filter: (path) => {
            const normalized = path.replace(/\\/g, '/');
            if (normalized.includes('/overlay/runtime')) return false;
            if (normalized.includes('/overlay-electron/node_modules')) return false;
            return !/\.(log|pid)$/i.test(normalized);
          },
        });
      } catch (err) {
        this.#host?.log?.warn?.('Coo 农场：复制安装文件失败', { from: src, to: dst, err: msg(err) });
      }
    }
    // 内置动物帧是版本资源，升级时必须覆盖旧图；用户上传的 cust_* 仍保留。
    try {
      const srcSprites = join(source, 'assets', 'sprites');
      const dstSprites = join(target, 'assets', 'sprites');
      if (existsSync(srcSprites)) {
        mkdirSync(dstSprites, { recursive: true });
        for (const name of readdirSync(srcSprites)) {
          if (!/^animal_chicken_.*\.png$/i.test(name)) continue;
          copyFileSync(join(srcSprites, name), join(dstSprites, name));
        }
      }
    } catch (err) {
      this.#host?.log?.warn?.('Coo 农场：同步内置动物贴图失败', { err: msg(err) });
    }
    // Electron 的 node_modules 很大，不复制；用 junction 指回扩展包里的那一份。
    const modules = join(source, 'overlay-electron', 'node_modules');
    const targetModules = join(target, 'overlay-electron', 'node_modules');
    if (existsSync(modules) && !existsSync(targetModules)) {
      try {
        symlinkSync(modules, targetModules, process.platform === 'win32' ? 'junction' : 'dir');
      } catch { /* 没有 junction 时 launch.js 会从包的 node_modules 找 */ }
    }
  }

  /** 旧 home 搬到新 home；只搬三个目录，不搬存档和 custom.json。 */
  #moveHome(oldHome, target) {
    if (!oldHome || resolve(oldHome) === resolve(target) || !existsSync(oldHome)) return;
    const source = bundleHome(this.packageDir);
    if (resolve(oldHome) === resolve(source)) return; // 扩展包本身不能搬
    const oldResolved = resolve(oldHome);
    const targetResolved = resolve(target);
    if (targetResolved.startsWith(oldResolved + sep) || oldResolved.startsWith(targetResolved + sep)) return;
    mkdirSync(target, { recursive: true });
    for (const name of ['overlay', 'overlay-electron', 'assets']) {
      const src = join(oldHome, name);
      const dst = join(target, name);
      if (!existsSync(src) || existsSync(dst)) continue;
      try {
        renameSync(src, dst);
      } catch {
        try {
          cpSync(src, dst, { recursive: true });
          rmSync(src, { recursive: true, force: true });
        } catch (err) {
          this.#host?.log?.warn?.('Coo 农场：搬运安装目录失败', { from: src, to: dst, err: msg(err) });
        }
      }
    }
  }

  /** 解析配置里的安装路径：留空用 <dataDir>/coo-farm，并写回配置方便在游戏配置里看到。 */
  #prepareInstallHome() {
    const configured = String(this.cfg?.installPath ?? '').trim();
    // 测试/嵌入式使用时没有 persistConfig：直接用扩展包旁边的 home，不复制、不写配置。
    if (!configured && !this.persistConfig) {
      this.#paths = makePaths(bundleHome(this.packageDir));
      return this.#paths;
    }
    const fallback = defaultHome(this.dataDir);
    const target = resolve(configured || fallback);
    if (!configured && this.persistConfig) {
      try { this.persistConfig({ installPath: target }); } catch { /* 配置写不了就先用默认路径 */ }
    }
    const marker = this.#readInstallMarker();
    if (marker && resolve(marker) !== target) {
      this.#previousHome = resolve(marker);
      this.#homeChanged = true;
      this.#moveHome(marker, target);
    } else if (!marker && !existsSync(target)) {
      this.#homeChanged = true;
      const source = bundleHome(this.packageDir);
      if (source && resolve(source) !== target) this.#previousHome = resolve(source);
    }
    this.#copyBundleHome(target);
    this.#writeInstallMarker(target);
    this.#paths = makePaths(target);
    return this.#paths;
  }

  #homePath() {
    return this.#paths ?? this.#prepareInstallHome();
  }

  /** 游戏配置里改了安装路径：停图层 → 搬运 → 重建目录 → 重启图层。 */
  async #syncInstallHome() {
    const configured = String(this.cfg?.installPath ?? '').trim();
    const target = resolve(configured || defaultHome(this.dataDir));
    if (!this.#paths) { this.#prepareInstallHome(); return; }
    if (resolve(this.#paths.home) === target) return;
    await this.#stopLayers('安装路径变更');
    this.#moveHome(this.#paths.home, target);
    this.#copyBundleHome(target);
    this.#writeInstallMarker(target);
    this.#paths = makePaths(target);
    if (this.#catalog) {
      this.#catalog.spritesDir = this.#paths.assetsDir;
      try { this.#catalog.load(); } catch (err) {
        this.#host?.log?.warn?.('Coo 农场：新安装目录的素材读不出来', { err: msg(err) });
      }
    }
    this.#host?.log?.info?.('Coo 农场：安装路径已切换', { home: this.#paths.home });
    this.#ensureLayers('安装路径变更');
  }

  /** 备份存档：把 state.json 和 custom.json 复制到 data/farm/backups/backup-时间/。 */
  async #backupNow() {
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const stamp = d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '-' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
    const dir = join(this.dataDir, 'farm', 'backups', 'backup-' + stamp);
    await mkdir(dir, { recursive: true });
    const files = [];
    for (const [name, src] of [
      ['state.json', this.stateFile()],
      ['custom.json', join(this.dataDir, 'farm', 'custom.json')],
    ]) {
      try {
        if (!existsSync(src)) continue;
        await copyFile(src, join(dir, name));
        files.push(name);
      } catch (err) {
        this.#host?.log?.warn?.('Coo 农场：备份文件失败', { file: src, err: msg(err) });
      }
    }
    this.#host?.log?.info?.('Coo 农场：已备份存档', { dir, files });
    return {
      ok: true,
      path: dir,
      files,
      text: files.length ? '已备份到 ' + dir : '没有可备份的存档文件；已创建空备份目录 ' + dir,
    };
  }

  async #openBackups() {
    const dir = join(this.dataDir, 'farm', 'backups');
    await mkdir(dir, { recursive: true });
    if (process.platform === 'darwin') {
      try {
        const child = spawn('open', [dir], { detached: true, stdio: 'ignore' });
        child.unref();
        return { ok: true, path: dir, text: '已打开备份文件夹：' + dir };
      } catch (err) {
        throw new Error('打开备份文件夹失败：' + msg(err));
      }
    }
    if (process.platform !== 'win32') {
      return { ok: true, path: dir, text: '备份目录：' + dir };
    }
    try {
      const child = spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      return { ok: true, path: dir, text: '已打开备份文件夹：' + dir };
    } catch (err) {
      throw new Error('打开备份文件夹失败：' + msg(err));
    }
  }

  async #listBackups() {
    const root = join(this.dataDir, 'farm', 'backups');
    const backups = [];
    try {
      const names = await readdir(root, { withFileTypes: true });
      for (const ent of names) {
        if (!ent.isDirectory()) continue;
        const dir = join(root, ent.name);
        const stateFile = join(dir, 'state.json');
        const customFile = join(dir, 'custom.json');
        if (!existsSync(stateFile) && !existsSync(customFile)) continue;
        let mtime = 0;
        try { mtime = (await stat(stateFile)).mtimeMs; } catch { }
        backups.push({
          name: ent.name,
          path: dir,
          time: mtime ? new Date(mtime).toISOString() : null,
          hasState: existsSync(stateFile),
          hasCustom: existsSync(customFile),
        });
      }
    } catch { /* 没有备份 */ }
    backups.sort((a, b) => String(b.name).localeCompare(String(a.name)));
    return { ok: true, backups };
  }

  async #restoreBackup(name) {
    const clean = String(name ?? '').trim();
    if (!/^backup-[A-Za-z0-9_-]+$/.test(clean)) throw new Error('备份目录名不合法。');
    const dir = join(this.dataDir, 'farm', 'backups', clean);
    const stateFile = join(dir, 'state.json');
    if (!existsSync(stateFile)) throw new Error('这个备份里没有 state.json。');
    let incoming;
    try { incoming = JSON.parse(await readFile(stateFile, 'utf8')); } catch { throw new Error('备份里的 state.json 不是有效 JSON。'); }
    const known = new Set(Object.keys(live.items ?? {}));
    const badItems = new Set();
    for (const [id, n] of Object.entries(incoming.inventory ?? {})) {
      if (Number(n) > 0 && !known.has(id)) badItems.add(id);
    }
    for (const d of incoming.drops ?? []) if (d?.item && !known.has(d.item)) badItems.add(d.item);
    for (const f of incoming.furniture ?? []) if (f?.id && !known.has(f.id)) badItems.add(f.id);
    const badAnimals = (incoming.animals ?? []).filter((a) => !live.animals?.[a?.species]).map((a) => a?.species).filter(Boolean);
    if (badItems.size || badAnimals.length) {
      const parts = [];
      if (badItems.size) parts.push('物品：' + [...badItems].slice(0, 12).join('、'));
      if (badAnimals.length) parts.push('动物：' + [...new Set(badAnimals)].join('、'));
      throw new Error('这个存档含有当前设置里不存在的' + parts.join('；') + '。为防止背包/农场出现孤儿物品，已取消读取。请先导入匹配的模板或恢复对应设置。');
    }
    const auto = await this.#backupNow().catch(() => null);
    this.#state = null;
    await copyFile(stateFile, this.stateFile());
    this.#host?.log?.warn?.('Coo 农场：已读取备份存档', { backup: clean, autoBackup: auto?.path ?? null });
    if (this.restartWorld) this.setTimeoutImpl(() => { void this.restartWorld(); }, 300);
    return {
      ok: true,
      backup: auto?.path ?? null,
      text: '已读取备份 ' + clean + '（只读存档，不改当前设置）' + (auto?.path ? '；读前已自动备份到 ' + auto.path : '') + '。World 正在重启。',
    };
  }

  async #applyDefaultTemplate() {
    const catalog = this.#catalogOrThrow();
    const backup = await this.#backupNow().catch(() => null);
    const store = catalog.defaultStore();
    await writeFile(catalog.storePath, JSON.stringify(store, null, 2));
    catalog.load();
    const defaults = this.#templateWorldSettings();
    // 默认模板同时恢复可移植的玩法参数（不碰安装路径/屏幕）。
    for (const key of Object.keys(defaults)) {
      if (DEFAULTS[key] === undefined) continue;
      try { this.cfg[key] = DEFAULTS[key]; } catch { /* 只读代理 */ }
    }
    try { this.persistConfig?.(Object.fromEntries(Object.keys(defaults).filter((k) => DEFAULTS[k] !== undefined).map((k) => [k, DEFAULTS[k]]))); } catch { }
    this.#syncStateValues();
    await this.#saveOrThrow();
    this.#host?.log?.warn?.('Coo 农场：已应用默认模板 田园农场', { backup: backup?.path ?? null });
    return {
      ok: true,
      backup: backup?.path ?? null,
      text: '已应用默认模板「田园农场」' + (backup?.path ? '；旧设置备份在 ' + backup.path : '') + '。现有背包/田地按新设置解释，请检查物品是否仍然有效。',
    };
  }

  async #importBuiltinTemplate() {
    const file = join(EXTENSION_DIR, 'templates', 'tianye-farm.zip');
    if (!existsSync(file)) throw new Error('安装包里缺少内置模板 templates/tianye-farm.zip。');
    return this.#importTemplate(file);
  }

  async #importTemplateData(base64) {
    const raw = String(base64 ?? '');
    if (!raw) throw new Error('没有收到模板数据。');
    const buf = Buffer.from(raw, 'base64');
    if (!buf.length || buf.length > 64 * 1024 * 1024) throw new Error('模板文件大小不对。');
    const tmp = join(this.dataDir, 'farm', 'template-upload-' + process.pid + '-' + Date.now() + '.zip');
    await writeFile(tmp, buf);
    try { return await this.#importTemplate(tmp); }
    finally { try { await unlink(tmp); } catch { } }
  }

  async #initCurrentCoins() {
    this.#ensureStarted();
    const cfg = this.#cfgAll();
    const coins = Math.max(0, Math.round(Number(cfg.startCoins) || 0));
    await this.#mutate((state) => {
      state.coins = coins;
      state.lastMessage = '当前金币已初始化';
      return null;
    });
    this.#host?.log?.info?.('Coo 农场：当前金币已初始化', { coins });
    return { ok: true, coins, text: '当前金币已初始化为 ' + coins + '。' };
  }

  /** 重置一切：先备份，再删 state.json / custom.json，最后重启 World 重新生成默认目录。 */
  async #resetAll() {
    const backup = await this.#backupNow().catch(() => null);
    // 先断开内存里的 state，World 重启/停止时就不会把旧状态写回去。
    this.#state = null;
    for (const file of [this.stateFile(), join(this.dataDir, 'farm', 'custom.json')]) {
      try { await unlink(file); } catch { /* 文件本来就不存在 */ }
    }
    this.#host?.log?.warn?.('Coo 农场：已重置全部存档与设置', { backup: backup?.path ?? null });
    if (this.restartWorld) this.setTimeoutImpl(() => { void this.restartWorld(); }, 300);
    return {
      ok: true,
      backup: backup?.path ?? null,
      text: '已重置存档和自定义设置' + (backup?.path ? '；备份在 ' + backup.path : '') + '。World 正在重启。',
    };
  }

  /** 读取 Electron 图层写出的显示器列表，供游戏配置的「显示器」下拉使用。 */
  #refreshScreens() {
    try {
      const file = join(dirname(this.overlayFile()), 'screens.json');
      const list = JSON.parse(readFileSync(file, 'utf8'));
      if (Array.isArray(list) && list.length) {
        screenChoices = list.map((d) => ({
          id: String(d.id ?? ''),
          label: String(d.label ?? ''),
          primary: Boolean(d.primary),
        })).filter((d) => d.id);
      }
    } catch { /* 图层还没起来，保留上次的列表 */ }
  }

  /** 自定义目录：custom.json + 安装目录下的 assets\sprites。 */
  #createCatalog() {
    const home = this.#homePath();
    return new FarmCatalog({
      storePath: join(this.dataDir, 'farm', 'custom.json'),
      spritesDir: home.assetsDir,
      pointsPerDay: this.#num('pointsPerDay', 1, 100000),
      waterDefaults: {
        dryPerDay: this.#num('dryPerDay', 0, 20),
        waterGain: this.#num('waterGain', 0, 5),
        wiltDays: this.#num('wiltDays', 0.01, 1000),
      },
    });
  }

  #catalogOrThrow() {
    if (!this.#catalog) throw new Error('自定义目录还没加载。');
    return this.#catalog;
  }

  stateFile() {
    return join(this.dataDir, 'farm', 'state.json');
  }

  /** 图层状态文件。配置里给了就用配置，否则用安装目录。 */
  overlayFile() {
    const p = this.cfg?.overlayStatePath;
    if (typeof p === 'string' && p.trim()) return p.trim();
    return this.#homePath().overlayState;
  }

  envPromptVars() {
    return {};
  }

  // ------------------------------------------------------------------ 工具
  tools() {
    return FARM_TOOL_DECLS.map((decl) => ({
      ...decl,
      handler: (args) => this.#runTool(decl.name, args ?? {}),
    }));
  }

  async #runTool(name, args) {
    try {
      return await this.#serial(() => this.#tool(name, args));
    } catch (err) {
      return { text: '[' + name + ' 失败] ' + msg(err), failed: true };
    }
  }

  async #tool(name, args) {
    switch (name) {
      case 'cfarm_status': return this.#statusTool();
      case 'cfarm_stand': return await this.#standTool(args);
      case 'cfarm_plant': return await this.#plantTool(args);
      case 'cfarm_water': return await this.#waterTool(args);
      case 'cfarm_harvest': return await this.#harvestTool(args);
      case 'cfarm_collect': return await this.#collectTool();
    case 'cfarm_consume': return await this.#consumeTool(args);
    case 'cfarm_craft': return await this.#craftTool(args);
      case 'cfarm_quickfarm': return await this.#quickFarmTool(args);
      case 'cfarm_clear': return await this.#clearTool(args);
      case 'cfarm_pull': return await this.#pullTool(args);
      case 'cfarm_sell': return await this.#sellTool(args);
      case 'cfarm_shop': return this.#shopTool(args);
      case 'cfarm_buy': return await this.#buyTool(args);
      case 'cfarm_place': return await this.#placeTool(args);
      default: return { text: '[' + name + ' 失败] 不认识这个工具。', failed: true };
    }
  }

  /** 旧存档里删掉的作物/道具：清田、背包/种子、掉落和配方。 */
  #pruneRemovedCrops() {
    if (!this.#state) return;
    const valid = new Set(Object.keys(CROPS));
    const removed = ['chinese_cabbage', 'grape'];
    this.#state.plots = (this.#state.plots ?? []).filter((p) => valid.has(p.crop));
    this.#state.drops = (this.#state.drops ?? []).filter((d) => !d.crop || valid.has(d.crop));
    for (const key of removed) {
      delete this.#state.inventory?.[key];
      delete this.#state.inventory?.['seed_' + key];
    }
    delete this.#state.inventory?.seed_wheat;
    for (const key of ['wheat', 'flour']) delete this.#state.inventory?.[key];
    this.#state.furniture = (this.#state.furniture ?? []).filter((f) => f.id !== 'deco_haystack');
    delete this.#state.inventory?.deco_haystack;
    this.#catalog?.removeRecipesUsing(['chinese_cabbage', 'seed_chinese_cabbage', 'grape', 'seed_grape', 'wheat', 'flour']);
  }

  /** 清掉旧版本留在背包/田里的孤儿 id（比如旧家具 deco_16）：当前目录里没有这个道具就删。 */
  #pruneOrphanItems() {
    if (!this.#state) return;
    const known = new Set(Object.keys(live.items ?? {}));
    if (!known.size) return;
    let changed = false;
    for (const id of Object.keys(this.#state.inventory ?? {})) {
      if (known.has(id)) continue;
      delete this.#state.inventory[id];
      changed = true;
    }
    const beforeFurniture = (this.#state.furniture ?? []).length;
    this.#state.furniture = (this.#state.furniture ?? []).filter((f) => known.has(f.id));
    if (this.#state.furniture.length !== beforeFurniture) changed = true;
    const beforeDrops = (this.#state.drops ?? []).length;
    this.#state.drops = (this.#state.drops ?? []).filter((d) => known.has(d.item));
    if (this.#state.drops.length !== beforeDrops) changed = true;
    if (changed) this.#host?.log?.info?.('Coo 农场：清掉旧存档里已经不存在的道具');
  }
  #ensureStarted() {
    if (!this.#started || !this.#state) throw new Error('Coo 农场 World 还没启动；等它启用后再试。');
  }

  #peek() {
    const cfg = this.#cfgAll();
    const copy = structuredClone(this.#state);
    advance(copy, this.now(), cfg, () => 0);
    return copy;
  }

  #statusTool() {
    this.#ensureStarted();
    const s = summary(this.#peek(), this.#cfgAll());
    const here = this.#state.current ?? null;
    const lines = [
      '田地  ·  第 ' + s.day + ' 天 ' + s.clock + '  ·  ' + s.weather + '  ·  金币 ' + s.coins +
        '  ·  1 天 = ' + s.realMinutesPerDay + ' 分钟现实',
      '种着 ' + s.planted + '/' + s.max + ' 棵，' + s.ripe + ' 棵能收，' + s.dead + ' 棵枯了；背包 ' + s.bagTotal + ' 件；地上 ' + s.drops + ' 个掉落物。' +
        (s.animals ? '动物 ' + s.animals + ' 只。' : '') +
        (s.standingAt !== null ? '你在 ' + Math.round(s.standingAt * 100) + '%。' : '你还没报过位置。'),
    ];
    if (s.plots.length === 0) lines.push('  地是空的：走到想种的地方，cfarm_stand 之后 cfarm_plant。');
    if (this.#lastStatusAt && this.now() - this.#lastStatusAt >= 60_000) {
      const mins = Math.max(1, Math.round((this.now() - this.#lastStatusAt) / 60000));
      const away = mins >= 120 ? (Math.round(mins / 6) / 10) + ' 小时' : mins + ' 分钟';
      lines.push('距上次看田：' + away + ' 现实（第 ' + this.#lastStatusDay + ' 天 → 第 ' + s.day + ' 天，游戏时间走了 ' +
        Math.max(0, s.day - this.#lastStatusDay) + ' 天；1 天 = ' + s.realMinutesPerDay + ' 分钟现实）——这是走时，不是跳档。');
    }
    this.#lastStatusAt = this.now();
    this.#lastStatusDay = s.day;
    for (const p of s.plots) {
      const tag = p.dead ? '枯萎了，拔掉重种' : (p.ready ? '熟了，可以收' : ('还差约 ' + p.daysToRipe + ' 天（现实 ' + p.realMinutesToRipe + ' 分钟）'));
      const times = p.lifespan > 1 ? '已收 ' + p.harvests + '/' + p.lifespan + ' 次' : '只能收 1 次（收完就拔掉）';
      lines.push('  ' + p.id + ' 号 ' + p.crop + ' · ' + p.xPct + '% · 等级 ' + p.levelName + ' · 进度 ' + p.progress +
        '% · 土湿 ' + p.moisture + '%' + (p.dry ? '（干了）' : '') + ' · ' + times + ' · ' + tag);
    }
    // 田里少掉的棵都记了原因：桌宠不用再猜"是不是存档被清了"
    if (s.fieldLog.length) {
      const kk = { harvest: '收满次数拔掉', pull: '拔掉枯株', wilt: '干枯死掉', resize: '缩放删掉', replant: '重种时拔掉枯株', weedHarvest: '收走' };
      lines.push('最近田里的变化：' + s.fieldLog
        .map((e) => '第 ' + e.day + ' 天 ' + clockText(e.minute) + ' ' + (e.id ?? '?') + ' 号' + (CROPS[e.crop]?.name ?? e.crop) + ' ' + (kk[e.kind] ?? e.kind))
        .join('；') + '。');
    }
    if (s.weeds > 0) {
      if (s.weedRipe > 0) {
        lines.push('野草 ' + s.weeds + ' 丛，其中 ' + s.weedRipe + ' 丛长成能收：' +
          s.weedList.map((w) => w.name + '（' + w.xPct + '%）').join('、') + '。走过去 cfarm_harvest 收，产物掉地上再 cfarm_collect。');
      } else {
        lines.push('野草 ' + s.weeds + ' 丛（都还没长成；种东西时会把脚下的铲掉）。');
      }
    }
    if (s.decorations.length) {
      lines.push('摆放的装饰：' + s.decorations.map((d) => d.name + '（' + d.xPct + '%，' + (d.layer === 'top' ? '上层' : d.layer === 'mid' ? '中层' : '下层') + '）').join('、') + '。');
    }
    if (s.states.length) {
      lines.push('状态：' + s.states.map((st) => (st.kind === 'flag'
        ? st.name + (st.active ? '（生效）' : '（未生效）')
        : st.name + ' ' + st.value + (st.unit || '') + '/' + st.max)).join('、') + '。');
    }
    if (s.dropList.length) {
      lines.push('地上掉落：' + s.dropList.map((d) => d.item + '（' + d.xPct + '%）').join('、') + '。走过去 cfarm_collect 捡起来。');
    }
    const bag = Object.entries(s.bag);
    if (bag.length) {
      lines.push('背包：' + bag.map(([k, v]) => (cropFromText(k) ? cropOf(cropFromText(k)).name : k) + '×' + v).join('、') + '。');
    }
    if (s.ripe > 0) {
      const targets = s.plots.filter((p) => p.ready).map((p) => p.xPct + '%（' + p.id + ' 号）').join('、');
      lines.push('要收的：' + targets + '。先 pet_move_to 走过去，cfarm_stand 之后 cfarm_harvest。');
    }
    return { text: lines.join('\n') };
  }

  async #standTool(args) {
    this.#ensureStarted();
    const cfg = this.#cfgAll();
    const rawAt = args?.at;
    if (rawAt === undefined || rawAt === null || rawAt === '') {
      throw new Error('at 没给，我不能确认你走过去了。先去 pet_move_to 走到那儿，把到达的位置填进 at（比如 38% 就填 0.38）再调。');
    }
    const plotId = args?.plot === undefined || args?.plot === null ? null : Number(args.plot);
    await this.#mutate((state) => { stand(state, plotId, rawAt, cfg); return null; });
    const here = Math.round(Number(this.#state.standingAt) * 100);
    const near = nearestPlot(this.#state, this.#state.standingAt);
    const drops = this.#state.drops.filter((d) => Math.abs(Number(d.x) - Number(this.#state.standingAt)) <= REACH);
    const lines = ['记下了：你在 ' + here + '%。'];
    if (near) {
      const crop = cropOf(near.crop);
      lines.push('脚下是 ' + near.id + ' 号 ' + crop.name + '（等级 ' + (near.level + 1) + '/' + crop.levels + '，' +
        (near.dead ? '枯萎了' : (isRipe(near) ? '熟了' : '还没熟')) + '）。');
    } else {
      lines.push('脚下没有作物，这里可以种。');
    }
    if (drops.length) lines.push('这一带地上有 ' + drops.length + ' 个掉落物，可以 cfarm_collect。');
    return { text: lines.join('\n') };
  }

  async #plantTool(args) {
    this.#ensureStarted();
    const cfg = this.#cfgAll();
    const at = this.#state.standingAt;
    if (!Number.isFinite(Number(at))) throw new Error('还没报位置：先 pet_move_to 走过去，cfarm_stand 把 at 报上来，再来种。');
    const wanted = args?.crop ? cropFromText(args.crop) : null;
    if (args?.crop && !wanted) throw new Error('没有这种作物：' + args.crop + '。能种的是 ' + CROP_LIST() + '。');
    const x = args?.x === undefined || args?.x === null || args?.x === '' ? Number(at) : Number(args.x);
    const plot = await this.#mutate((state) => {
      removeDeadAt(state, x);
      return plant(state, { x, crop: wanted, cfg, random: this.random });
    });
    const crop = cropOf(plot.crop);
    const s = summary(this.#state, cfg);
    const seed = SEED_BY_CROP[crop.key];
    const seedLeft = Number(this.#state.inventory?.[seed?.id] ?? 0);
    return {
      text: [
        '你在 ' + pct(plot.x) + '% 种下了' + crop.name + '（' + plot.id + ' 号）。',
        seed ? '用了 1 包' + seed.name + '，背包还剩 ' + seedLeft + ' 包。' +
          (seedLeft === 0 ? '种子用完了。自己补 1~2 包：cfarm_buy {items:[{id:"' + seed.id + '",count:1}]}。' : '')
          : '',
        '它一共 ' + crop.levels + ' 级、' + crop.total + ' 生长点（游戏里 ' + Math.round(crop.total / cfg.pointsPerDay) + ' 天）；按当前水分大约 ' +
          Math.round((crop.total / (cfg.pointsPerDay * moistureFactor(plot.moisture, cfg))) * cfg.realMinutesPerDay) + ' 真实分钟后熟。' +
          (crop.lifespan > 1 ? '这是能反复收的作物：能收 ' + crop.lifespan + ' 次，收完退回第 ' + (crop.repeatLevel + 1) + ' 级继续长。' : '只能收一次。'),
        '现在种着 ' + s.planted + '/' + s.max + ' 棵。',
      ].filter(Boolean).join('\n'),
    };
  }

  async #waterTool(args) {
    this.#ensureStarted();
    const cfg = this.#cfgAll();
    const at = this.#requireHere();
    const raw = args?.plot;
    let plotId = raw === undefined || raw === null ? null : Number(raw);
    if (plotId !== null && !Number.isInteger(plotId)) throw new Error('plot 要是整数。');
    // 走到一棵旁边，一次把够得着的这一片（含邻近几棵）全浇了；不用一株一株挪位置
    if (plotId !== null) {
      const target = this.#state.plots.find((p) => Number(p.id) === plotId);
      if (!target) throw new Error(plotId + ' 号地没有作物。');
      if (target.dead) throw new Error(plotId + ' 号已经枯了，浇水救不活；走到跟前用 cfarm_plant 拔掉重种。');
      const gap = Math.abs(Number(target.x) - at);
      if (gap > REACH) {
        throw new Error(plotId + ' 号在 ' + pct(target.x) + '%，你站在 ' + pct(at) + '%，够不着。先 pet_move_to 走过去再浇。');
      }
    }
    const ids = waterTargets(this.#state.plots, at, plotId, REACH);
    if (!ids || ids.length === 0) {
      const near = nearestPlot(this.#state, at);
      if (!near) throw new Error('脚下没有作物，没什么可浇的。先 pet_move_to 走到要浇的那棵跟前。');
      throw new Error('最近的 ' + near.id + ' 号在 ' + pct(near.x) + '%，你站在 ' + pct(at) + '%，够不着。先 pet_move_to 走过去再浇。');
    }
    const result = await this.#mutate((state) => {
      const merged = { plots: [], fx: [], skipped: [] };
      for (const id of ids) {
        const one = water(state, cfg, id);
        merged.plots.push(...one.plots);
        merged.fx.push(...one.fx);
        merged.skipped.push(...one.skipped);
      }
      return merged;
    });
    if (result.plots.length === 0) {
      if (result.skipped.length > 0) return { text: '这几棵都浇透了（土湿 100%），不用再浇。' };
      throw new Error('脚下没有可浇的作物。');
    }
    // 回执压成一行：一次浇一片，模型不用为每棵单独再调一次（省 token）
    const idsText = result.plots.map((p) => p.id).join('、');
    const allFull = result.plots.every((p) => Number(p.moistureAfter) >= 0.999);
    const wetText = allFull
      ? '土湿都到 100%'
      : '土湿 ' + Math.round(Math.min(...result.plots.map((p) => Number(p.moistureBefore))) * 100) +
        '%→' + Math.round(Math.max(...result.plots.map((p) => Number(p.moistureAfter))) * 100) + '%';
    let text = '浇了 ' + result.plots.length + ' 棵（' + idsText + ' 号），' + wetText + '。';
    if (result.plots.length > 1) text += '旁边够得着的也一起浇了。';
    if (result.skipped.length > 0) {
      text += ' ' + result.skipped.map((p) => p.id).join('、') + ' 号本来就浇透了。';
    }
    return { text };
  }

  async #quickFarmTool(args) {
    this.#ensureStarted();
    const cfg = this.#cfgAll();
    let at = Number(args?.x);
    if (!Number.isFinite(at)) at = this.#requireHere();
    if (args?.plot !== undefined && args?.plot !== null) {
      const p = this.#state.plots.find((row) => Number(row.id) === Number(args.plot));
      if (!p) throw new Error(args.plot + ' 号地没有作物。');
      at = Number(p.x);
    }
    at = clamp01(at);
    const wantCrop = args?.crop ? cropFromText(args.crop) : null;
    const r = await this.#mutate((state) => {
      state.standingAt = at;
      const out = { at, harvested: [], collected: [], replanted: [], watered: [], cleared: [], skipped: [] };
      const nearby = (state.plots ?? [])
        .filter((p) => Math.abs(Number(p.x) - at) <= REACH)
        .sort((a, b) => Number(a.x) - Number(b.x));
      for (const p of nearby) {
        if (p.dead && args?.clear) {
          try {
            const c = clearAt(state, cfg, p.id, at);
            out.cleared.push(c);
          } catch { out.skipped.push('枯苗 ' + p.id); }
        }
      }
      const ripe = nearby.filter((p) => !p.dead && isRipe(p));
      for (const p of ripe) {
        const cropKey = p.crop;
        const x = Number(p.x);
        const h = harvest(state, cfg, p.id, this.random);
        out.harvested.push(...h.harvested);
        const got = (() => { try { return collect(state, cfg, x); } catch { return { collected: [] }; } })();
        out.collected.push(...(got.collected ?? []));
        if (h.removed.includes(p.id)) {
          const seed = SEED_BY_CROP[cropKey];
          if (seed) {
            let have = Number(state.inventory?.[seed.id] ?? 0);
            if (have < 1) {
              if (Number(state.coins) >= seed.buy) {
                try { buy(state, seed.id, 1); have = Number(state.inventory?.[seed.id] ?? 0); } catch { /* 买不到就跳过 */ }
              } else {
                // 金币不够：卖掉刚收的同类产物，凑一包种子
                for (const d of h.drops) {
                  const price = Number(live.items?.[d.item]?.sell) || 0;
                  if (price > 0 && Number(state.coins) < seed.buy && Number(state.inventory?.[d.item]) > 0) {
                    try { sell(state, cfg, d.item, 1); } catch { /* 忽略 */ }
                  }
                }
                if (Number(state.coins) >= seed.buy) {
                  try { buy(state, seed.id, 1); have = Number(state.inventory?.[seed.id] ?? 0); } catch { /* 忽略 */ }
                }
              }
            }
            if (have > 0) {
              try {
                const planted = plant(state, { x, crop: wantCrop ?? cropKey, cfg, random: this.random });
                out.replanted.push({ id: planted.id, crop: planted.crop, x: planted.x });
              } catch { out.skipped.push('补种 ' + cropKey); }
            } else out.skipped.push('缺种子 ' + cropKey);
          }
        }
      }
      const ids = waterTargets(state.plots, at, null, REACH);
      for (const id of ids) {
        try {
          const w = water(state, cfg, id);
          out.watered.push(...w.plots);
        } catch { /* 忽略单棵失败 */ }
      }
      const got = (() => { try { return collect(state, cfg, at); } catch { return { collected: [] }; } })();
      out.collected.push(...(got.collected ?? []));
      return out;
    });
    const lines = [];
    if (r.harvested.length) lines.push('收了：' + r.harvested.map((h) => h.crop + '×' + h.count).join('、'));
    if (r.collected.length) lines.push('捡起：' + r.collected.map((d) => (d.name ?? d.item) + '×' + d.count).join('、'));
    if (r.replanted.length) lines.push('补种：' + r.replanted.map((p) => p.crop + '（' + pct(p.x) + '%）').join('、'));
    if (r.watered.length) lines.push('浇水：' + r.watered.length + ' 棵');
    if (r.cleared.length) lines.push('铲除：' + r.cleared.length + ' 处');
    if (r.skipped.length) lines.push('跳过：' + r.skipped.join('、'));
    if (!lines.length) lines.push('这一片暂时没有可收、可种或可浇的。');
    return { text: '快速种田完成（' + pct(at) + '% 附近）。\n' + lines.join('\n') };
  }

  async #clearTool(args) {
    this.#ensureStarted();
    const cfg = this.#cfgAll();
    const at = this.#requireHere();
    const r = await this.#mutate((state) => clearAt(state, cfg, args?.plot, at));
    return { text: '铲掉了 ' + pct(r.x) + '% 的' + r.crop + (r.dead ? '（枯苗）' : '') + '，位置空出来了。想种就 cfarm_plant。' };
  }

  async #pullTool(args) {
    this.#ensureStarted();
    const cfg = this.#cfgAll();
    const at = this.#requireHere();
    const plots = this.#state.plots.filter((p) => !p.dead ? false : true);
    let target = null;
    if (args?.plot !== undefined && args?.plot !== null) {
      target = this.#state.plots.find((p) => Number(p.id) === Number(args.plot));
      if (!target) throw new Error(args.plot + ' 号地没有作物。');
    } else {
      target = nearestPlot(this.#state, at) ?? null;
      if (!target) throw new Error('脚下没有作物。');
      if (Math.abs(Number(target.x) - at) > REACH) throw new Error('脚下这棵在 ' + pct(target.x) + '%，你站在 ' + pct(at) + '%，够不着。');
    }
    const r = await this.#mutate((state) => pull(state, cfg, target.id));
    return { text: '把 ' + pct(r.x) + '% 那棵枯掉的' + r.crop + '拔掉了，腾出空地。想种就 cfarm_plant。' };
  }

  async #sellTool(args) {
    this.#ensureStarted();
    const cfg = this.#cfgAll();
    let key = String(args?.item ?? '').trim();
    // 支持：item id（seed_tomato / tomato）、道具中文名、作物中文名、"番茄种子"
    if (!this.#state.inventory?.[key]) {
      const byName = Object.keys(live.names ?? {}).find((id) => live.names[id] === key);
      if (byName && this.#state.inventory?.[byName]) key = byName;
    }
    if (!this.#state.inventory?.[key]) {
      const cropKey = cropFromText(key);
      if (cropKey && this.#state.inventory?.[cropKey]) key = cropKey;
      else if (key.endsWith('种子')) {
        const base = cropFromText(key.slice(0, -2));
        const sid = base ? (SEED_BY_CROP[base]?.id ?? 'seed_' + base) : null;
        if (sid && this.#state.inventory?.[sid]) key = sid;
      }
    }
    const r = await this.#mutate((state) => sell(state, cfg, key, args?.count));
    const s = summary(this.#state, cfg);
    const seedLine = this.#seedLine();
    return {
      text: '卖了 ' + r.count + ' 个' + (r.name ?? cropOf(key)?.name ?? key) + '（单价 ' + r.unit + '）→ +' + r.coins +
        ' 金币，现在有 ' + Math.floor(s.coins) + ' 金币。' + (r.left > 0 ? '背包还剩 ' + r.left + ' 个。' : '') +
        (seedLine ? ' ' + seedLine + '要补就 cfarm_buy（自己补 1~2 包，不用问）。' : ''),
    };
  }

  /** 背包里可卖的东西（作物 / 种子）与总价，给"钱不够/刚收获"时的一句话提示用。 */
  #sellableSummary() {
    const items = Object.entries(this.#state?.inventory ?? {})
      .map(([id, n]) => ({
        id,
        n: Number(n),
        unit: sellPriceOf(id),
        name: SEED_BY_ID[id]?.name ?? CROP_PRICES[id]?.name ?? id,
      }))
      .filter((x) => x.n > 0 && x.unit > 0);
    return {
      items,
      count: items.reduce((a, x) => a + x.n, 0),
      value: items.reduce((a, x) => a + x.unit * x.n, 0),
    };
  }

  #sellableLine() {
    const bag = this.#sellableSummary();
    if (!bag.count) return null;
    const top = bag.items
      .slice()
      .sort((a, b) => b.unit * b.n - a.unit * a.n)
      .slice(0, 3)
      .map((x) => x.name + '×' + x.n + '（' + x.unit + '）')
      .join('、');
    return '背包里 ' + bag.count + ' 件可卖 ' + bag.value + ' 金币（' + top + '）。';
  }

  /** 现在每种种子还剩几包。 */
  #seedStock() {
    const inv = this.#state?.inventory ?? {};
    const items = SEEDS.map((s) => ({ ...s, have: Number(inv[s.id] ?? 0) }));
    return { items, total: items.reduce((a, s) => a + s.have, 0) };
  }

  /** 种子少于等于 1 包时的一句话；够用就返回 null（不占回执）。 */
  #seedLine() {
    const st = this.#seedStock();
    if (st.total > 1) return null;
    const have = st.items.filter((s) => s.have > 0).map((s) => s.name + ' ' + s.have).join('、') || '一包都没有';
    const lack = st.items.filter((s) => s.have === 0 && s.buy > 0).slice().sort((a, b) => a.buy - b.buy).slice(0, 3)
      .map((s) => s.name + '（' + s.buy + '）').join('、');
    return '种子：' + have + (lack ? '；缺 ' + lack : '') + '。';
  }

  #shopTool(args) {
    this.#ensureStarted();
    if (args?.kind === 'furniture') {
      return { text: '家具下架了；现在用「道具自定义 → 装饰道具」加装饰，再用 cfarm_place 摆到地上。' };
    }
    const kind = ['seed', 'consumable', 'decor', 'animal', 'all'].includes(args?.kind) ? args.kind : 'all';
    const shop = Object.values(live.items ?? {}).filter((it) => it.shop === true);
    const groups = [
      ['seed', '种子（种一棵消耗 1 包）'],
      ['consumable', '消耗品'],
      ['animal', '动物幼崽（买回来去动物页放置）'],
      ['decor', '装饰（买回来用 cfarm_place 摆）'],
    ];
    const lines = ['商店（金币 ' + Math.floor(this.#state.coins ?? 0) + '）：'];
    for (const [g, title] of groups) {
      if (kind !== 'all' && kind !== g) continue;
      const rows = shop.filter((it) => it.kind === g);
      lines.push(title + '（买 / 卖）：');
      if (!rows.length) lines.push('  （这一类还没有上架的道具）');
      for (const it of rows) lines.push('  ' + it.id + ' · ' + it.name + ' · 买 ' + it.buy + ' / 卖 ' + (it.sell > 0 ? it.sell : '不卖'));
    }
    lines.push('买：cfarm_buy {items:[{id:"seed_tomato",count:1}]}（多种写一个 items 里，省 token；没上架的不在商店）。');
    lines.push('卖：cfarm_sell {item}（没设出售价的不能卖）。');
    return { text: lines.join('\n') };
  }

  async #buyTool(args) {
    this.#ensureStarted();
    const rawItems = Array.isArray(args?.items) && args.items.length
      ? args.items
      : [{ id: args?.id, count: args?.count }];
    const cart = rawItems.map((x) => ({
      id: String(x?.id ?? '').trim(),
      count: x?.count === undefined || x?.count === null ? 1 : Number(x.count),
    }));
    if (cart.some((x) => !x.id)) throw new Error('要买什么？给 id（seed_tomato）或 items:[{id,count}]。');
    if (cart.some((x) => !Number.isInteger(x.count) || x.count < 1)) throw new Error('count 要是正整数。');
    let r;
    try {
      r = await this.#mutate((state) => buyMany(state, cart));
    } catch (err) {
      const text = msg(err);
      if (/钱不够/.test(text)) {
        const line = this.#sellableLine();
        if (line) throw new Error(text + ' ' + line + '先 cfarm_sell，或者问主人一声要不要卖。');
      }
      throw err;
    }
    const s = summary(this.#state, this.#cfgAll());
    const parts = r.items.map((x) => x.count + ' 个' + x.name + '（' + x.price + '，背包 ' + x.left + ' 个）');
    return {
      text: '买了 ' + parts.join('、') + '，共 -' + r.total + ' 金币，还剩 ' + Math.floor(s.coins) + ' 金币。' +
        (r.items.some((x) => x.kind === 'decor') ? '装饰要摆就 cfarm_place {item:"id"}。' : ''),
    };
  }

  async #placeTool(args) {
    this.#ensureStarted();
    const raw = String(args?.item ?? args?.id ?? '').trim();
    if (!raw) throw new Error('要放什么？给装饰道具 id 或名字。');
    const item = live.items?.[raw] ?? Object.values(live.items ?? {}).find((it) => it.name === raw && it.kind === 'decor');
    if (!item || item.kind !== 'decor') throw new Error('「' + raw + '」不是装饰道具。');
    if (!item.sprite) throw new Error(item.name + ' 还没设置摆放贴图，去「道具自定义」上传。');
    const fallbackX = Number.isFinite(Number(this.#state.standingAt)) ? Number(this.#state.standingAt) : 0.5;
    const x = args?.x === undefined || args?.x === null ? fallbackX : Number(args.x);
    if (!Number.isFinite(x) || x < 0 || x > 1) throw new Error('x 是 0~1 的小数（屏宽百分比）。');
    const r = await this.#mutate((state) => placeDecoration(state, item, x));
    return { text: '把' + r.name + '放在了 ' + Math.round(r.x * 100) + '%' +
      (r.cleared ? '，清掉了 ' + r.cleared + ' 丛杂草' : '') + '。' };
  }

  #requireHere() {
    const at = this.#state.standingAt;
    if (!Number.isFinite(Number(at))) {
      throw new Error('还没报位置：先 pet_move_to 走过去，cfarm_stand 把 at 报上来。');
    }
    return Number(at);
  }

  async #harvestTool(args) {
    this.#ensureStarted();
    const cfg = this.#cfgAll();
    const at = this.#requireHere();
    let plotId = args?.plot === undefined || args?.plot === null ? null : Number(args.plot);
    if (plotId === null) {
      const near = nearestPlot(this.#state, at);
      if (!near) {
        // 脚下没作物：看看是不是一丛长成、带收获物的杂草
        const weed = this.#nearestWeed(at);
        if (weed) return await this.#harvestWeedTool(weed, at, cfg);
        throw new Error('你站在 ' + pct(at) + '%，脚下没有作物，也没有能收的杂草。走到那棵旁边再收。');
      }
      plotId = near.id;
    }
    const plot = this.#state.plots.find((p) => p.id === plotId);
    if (!plot) throw new Error('没有 ' + plotId + ' 号地了。');
    if (Math.abs(Number(plot.x) - at) > REACH + 0.01) {
      throw new Error('你站在 ' + pct(at) + '%，' + plotId + ' 号地在 ' + pct(plot.x) + '%，够不着。先 pet_move_to 走过去。');
    }
    if (plot.dead) throw new Error(plotId + ' 号地枯萎了，收不了。cfarm_plant 在同一个位置会把它拔掉重种。');
    if (!isRipe(plot)) {
      throw new Error(plotId + ' 号地还没熟（进度 ' + Math.round((plot.growth / cropOf(plot.crop).total) * 100) + '%）。');
    }
    const crop = cropOf(plot.crop);
    const result = await this.#mutate((state) => harvest(state, cfg, plotId, this.random));
    const item = result.harvested[0];
    if (!item) throw new Error('没收成，再试一次。');
    const lines = [
      '你收了 ' + item.id + ' 号地的' + item.crop + '，' + item.count + ' 个' + (item.name ?? crop.name) + '掉在 ' + pct(item.x) + '% 的地上。',
    ];
    if (result.removed.length) lines.push(crop.lifespan <= 1
      ? '这棵只能收 1 次，收完就拔掉了，位置空出来了（土豆/玉米/南瓜/胡萝卜都是这样）。'
      : '这棵收满 ' + crop.lifespan + ' 次了，已经拔掉，位置空出来了。');
    else lines.push('它退回第 ' + (crop.repeatLevel + 1) + ' 级继续长，还能再收 ' + Math.max(0, crop.lifespan - plot.harvests) + ' 次。');
    const s = summary(this.#state, cfg);
    if (s.dropList.length) lines.push('地上现在有：' + s.dropList.map((d) => d.item + '（' + d.xPct + '%）').join('、') + '。站在原地 cfarm_collect 就能捡。');
    // 收获时是"要不要卖"的触发点：只提一句，别每 tick 都问
    const sale = this.#sellableLine();
    if (sale) lines.push(sale + '钱不够买种子就 cfarm_sell；要卖先问主人一声。');
    const seedLine = this.#seedLine();
    if (seedLine) lines.push(seedLine + '要补就 cfarm_buy（自己补 1~2 包，不用问）。');
    return { text: lines.join('\n') };
  }

  #nearestWeed(at) {
    let best = null;
    let bestD = Infinity;
    for (const w of this.#state?.weeds ?? []) {
      const d = Math.abs(Number(w.x) - Number(at));
      if (d <= REACH + 0.01 && d < bestD) { bestD = d; best = w; }
    }
    return best;
  }

  async #harvestWeedTool(weed, at, cfg) {
    const type = weedTypeOf(weed);
    if (!type) throw new Error('这丛杂草没有可用的类型。');
    const lv = Number(weed.level ?? 0);
    if (lv < type.stages - 1) {
      throw new Error('你站在 ' + pct(at) + '%，脚下是一丛' + type.name + '（' + (lv + 1) + '/' + type.stages +
        ' 阶段），还没长成。等它长到最高阶段再来，或者 cfarm_plant 直接铲掉。');
    }
    if (!type.item || Number(type.value) <= 0) {
      throw new Error('脚下是一丛' + type.name + '，没有可收的产物。想清掉就 cfarm_plant 在这里种一棵。');
    }
    const result = await this.#mutate((state) => harvestWeed(state, cfg, weed.id, this.random));
    const lines = [
      '你收了 ' + pct(result.weed.x) + '% 的' + result.weed.name + '，' + result.drop.count + ' 个' +
        result.drop.name + '掉在 ' + pct(result.drop.x) + '% 的地上。',
      '站在原地 cfarm_collect 就能捡。',
    ];
    const s = summary(this.#state, cfg);
    if (s.dropList.length) lines.push('地上现在有：' + s.dropList.map((d) => d.item + '（' + d.xPct + '%）').join('、') + '。');
    return { text: lines.join('\n') };
  }

  async #collectTool() {
    this.#ensureStarted();
    const cfg = this.#cfgAll();
    const at = this.#requireHere();
    const result = await this.#mutate((state) => collect(state, cfg, at));
    const s = summary(this.#state, cfg);
    const got = result.collected.map((d) => (d.name ?? live.names[d.item] ?? d.item) + '×' + d.count).join('、');
    const lines = ['捡起来了：' + got + '（' + pct(result.at) + '% 附近）。', '背包现在 ' + s.bagTotal + ' 件。'];
    if (s.dropList.length) lines.push('地上还剩：' + s.dropList.map((d) => d.item + '（' + d.xPct + '%）').join('、') + '。');
    return { text: lines.join('\n') };
  }

  async #consumeTool(args) {
    this.#ensureStarted();
    const cfg = this.#cfgAll();
    const catalog = this.#catalogOrThrow();
    const actions = catalog.consume ?? [];
    const raw = args?.item ? String(args.item).trim() : '';
    const wanted = raw
      ? (Object.keys(live.names ?? {}).find((id) => id === raw || live.names[id] === raw) ?? raw)
      : '';
    const invOf = (id) => Number(this.#state.inventory?.[id] ?? 0);
    const actionFor = (id) => actions.find((a) => a.items.includes(id)) ?? null;
    let pick = null;
    if (wanted) {
      const def = live.items?.[wanted];
      if (!def) throw new Error('没有这个道具：' + wanted);
      if (!def.consumable) throw new Error(def.name + ' 被设成不可消耗了。');
      if (invOf(def.id) < 1) throw new Error('背包里没有' + def.name + '。');
      pick = { item: def.id, action: actionFor(def.id) };
    } else {
      const fromActions = actions
        .flatMap((a) => a.items.map((id) => ({ item: id, action: a })))
        .filter((c) => invOf(c.item) > 0 && live.items?.[c.item]?.consumable !== false);
      pick = fromActions[0] ?? Object.values(live.items ?? {})
        .filter((it) => it.consumable && invOf(it.id) > 0)
        .map((it) => ({ item: it.id, action: actionFor(it.id) }))[0] ?? null;
      if (!pick) throw new Error('背包里没有能消耗的道具。');
    }
    const have = invOf(pick.item);
    if (have < 1) throw new Error('背包里没有' + (live.names?.[pick.item] ?? pick.item) + '。');
    const count = Math.max(1, Math.min(99, Math.floor(Number(args?.count) || 1)));
    const result = await this.#mutate((state) => {
      const n = Number(state.inventory?.[pick.item] ?? 0);
      const take = Math.min(n, count);
      state.inventory[pick.item] = n - take;
      if (state.inventory[pick.item] <= 0) delete state.inventory[pick.item];
      const itemDef = live.items?.[pick.item];
      const effectSpec = Array.isArray(itemDef?.effects) && itemDef.effects.length
        ? itemDef.effects
        : (pick.action?.effectState ? [{ state: pick.action.effectState, delta: pick.action.effectDelta }] : []);
      const effects = [];
      for (const spec of effectSpec) {
        const def = catalog.states.find((s) => s.id === spec.state);
        if (!def || def.kind !== 'number') continue;
        const before = Number(state.states?.[def.id]?.value ?? def.initial);
        const after = Math.min(Number(def.max), Math.max(Number(def.min), before + Number(spec.delta ?? 0) * take));
        state.states = state.states ?? {};
        state.states[def.id] = { value: round2(after) };
        effects.push({ name: def.name, delta: round2(after - before), value: round2(after), max: def.max });
      }
      if (!effectSpec.some((s) => s.state === 'mood')) {
        const mood = catalog.states.find((s) => s.id === 'mood');
        if (mood) {
          const before = Number(state.states?.mood?.value ?? mood.initial);
          const after = Math.min(Number(mood.max), Math.max(Number(mood.min), before + 8 * take));
          state.states = state.states ?? {};
          state.states.mood = { value: round2(after) };
          effects.push({ name: mood.name, delta: round2(after - before), value: round2(after), max: mood.max });
        }
      }
      tickStates(state, catalog.states, catalog.rules, 0);
      if (pick.action) {
        state.stateActions = state.stateActions ?? {};
        state.stateActions[pick.action.id] = { lastAt: Number(state.elapsedDays) || 0 };
      }
      return { item: pick.item, name: live.names?.[pick.item] ?? pick.item, count: take, effects };
    });
    const lines = ['你吃了' + result.name + '×' + result.count + '。'];
    if (result.effects.length) {
      for (const e of result.effects) {
        lines.push(e.name + ' ' + (e.delta >= 0 ? '+' : '') + e.delta + '（现在 ' + e.value + '/' + e.max + '）。');
      }
    } else {
      lines.push('这个道具没有配置状态效果。');
    }
    const s = summary(this.#state, cfg);
    if (s.states.length) {
      lines.push('状态：' + s.states.map((st) => (st.kind === 'flag'
        ? st.name + (st.active ? '（生效）' : '（未生效）')
        : st.name + ' ' + st.value + (st.unit || '') + '/' + st.max)).join('、') + '。');
    }
    lines.push('背包现在 ' + s.bagTotal + ' 件。');
    return { text: lines.join('\n') };
  }

  async #craftTool(args) {
    this.#ensureStarted();
    const recipes = this.#catalogOrThrow().recipes;
    if (!recipes.length) throw new Error('还没有合成表，去「道具合成表」加一张。');
    const raw = String(args?.recipe ?? '').trim();
    const label = (id) => live.names?.[id] ?? id;
    if (!raw) {
      const lines = ['合成表：'];
      for (const r of recipes) {
        lines.push('  ' + r.id + '：' + r.inputs.map((i) => label(i.item) + '×' + i.count).join(' + ') +
          ' → ' + label(r.output.item) + '×' + r.output.count);
      }
      lines.push('要合成：cfarm_craft {recipe:"' + recipes[0].id + '"}。');
      return { text: lines.join('\n') };
    }
    const recipe = recipes.find((r) => r.id === raw);
    if (!recipe) throw new Error('没有这张合成表：' + raw);
    const need = recipe.inputs.map((row) => ({
      ...row,
      have: Number(this.#state.inventory?.[row.item] ?? 0),
    }));
    const missing = need.filter((row) => row.have < row.count);
    if (missing.length) {
      throw new Error('材料不够：' + missing.map((row) => label(row.item) + ' ' + row.have + '/' + row.count).join('、') + '。');
    }
    await this.#mutate((state) => {
      state.inventory = state.inventory ?? {};
      for (const row of recipe.inputs) {
        state.inventory[row.item] = Number(state.inventory[row.item] ?? 0) - row.count;
        if (state.inventory[row.item] <= 0) delete state.inventory[row.item];
      }
      state.inventory[recipe.output.item] = Number(state.inventory[recipe.output.item] ?? 0) + recipe.output.count;
      return null;
    });
    return {
      text: '合成了 ' + label(recipe.output.item) + '×' + recipe.output.count +
        '（消耗 ' + need.map((row) => label(row.item) + '×' + row.count).join('、') + '）。',
    };
  }

  // ------------------------------------------------------------------ 状态存取
  async #mutate(action) {
    this.#ensureStarted();
    const cfg = this.#cfgAll();
    const next = structuredClone(this.#state);
    const size = applyFarmSize(next, cfg, this.random);
    if (size.changed) {
      this.#host?.log?.info?.('Coo 农场：' + (next.lastMessage || '农田大小调整'), {
        from: size.oldCells, to: size.newCells, removed: size.removed, refunded: size.refunded,
        weedsRemoved: size.weedsRemoved, weedsAdded: size.weedsAdded,
      });
    }
    advance(next, this.now(), cfg, this.random);
    const result = action(next);
    next.v = STATE_VERSION;
    this.#state = next;
    await this.#saveOrThrow();
    return result;
  }

  /** 删除道具/作物/杂草定义后，把背包、已摆放装饰和掉落物里的引用一起清掉。 */
  async #purgeItemState(ids) {
    const set = new Set(ids.map(String));
    await this.#mutate((state) => {
      state.inventory = state.inventory ?? {};
      for (const id of set) delete state.inventory[id];
      state.furniture = (state.furniture ?? []).filter((f) => !set.has(String(f.id)));
      state.drops = (state.drops ?? []).filter((d) => !set.has(String(d.item)) && !set.has(String(d.crop)));
      return null;
    });
  }

  #stamp() {
    if (this.#state) this.#state.savedAt = new Date(this.now()).toISOString();
  }

  async #save() {
    if (!this.#state) return false;
    try {
      this.#stamp();
      await writeJsonAtomic(this.stateFile(), this.#state);
    } catch (err) {
      this.#host?.log?.warn?.('Coo 农场：状态没存下来', { file: this.stateFile(), err: msg(err) });
      return false;
    }
    await this.#saveOverlay();
    return true;
  }

  async #saveOrThrow() {
    if (!this.#state) return;
    try {
      this.#stamp();
      await writeJsonAtomic(this.stateFile(), this.#state);
    } catch (err) {
      throw new Error('存档没写下去（磁盘只读/被占用？）：' + msg(err));
    }
    await this.#saveOverlay();
  }

  async #saveOverlay() {
    if (this.#flag('hideFarm')) return;
    if (!this.#flag('overlayEnabled')) return;
    try {
      if (this.#state) {
        const cfg = this.#cfgAll();
        this.#state.cropScale = cfg.cropScale;
        this.#state.dropScale = cfg.dropScale;
        this.#state.groundHeight = cfg.groundHeight;
        this.#state.stripHeight = cfg.stripHeight;
        this.#state.screen = cfg.screen;
      }
      this.#refreshScreens();
      await writeJsonAtomic(this.overlayFile(), overlayView(this.#state));
    } catch (err) {
      this.#host?.log?.debug?.('Coo 农场：图层状态没写出去', { file: this.overlayFile(), err: msg(err) });
    }
  }

  async #loadOrInit() {
    const file = this.stateFile();
    try {
      const raw = await readFile(file, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.plots)) {
        const loaded = migrate(parsed, this.#cfgAll(), this.random);
        if (loaded) {
          // 修复历史存档：旧版 levelOf 在玉米这种 total/(levels-1) 不是整数的作物上
          // 永远到不了最高级（进度 100% 却卡在 5/6、收不了）。按 growth 重算一遍 level。
          let repaired = 0;
          for (const plot of loaded.plots) {
            if (plot.dead) continue;
            const lv = levelOf(cropOf(plot.crop), plot.growth);
            if (Number(plot.level) !== lv) {
              plot.level = lv;
              repaired++;
            }
          }
          if (repaired > 0) this.#host?.log?.info?.('Coo 农场：修复了 ' + repaired + ' 棵作物的等级（旧版玉米 5/6 bug）');
          this.#host?.log?.info?.('Coo 农场：读到存档', {
            file,
            from: parsed.v,
            to: loaded.v,
            day: loaded.day,
            minute: Math.round(loaded.minute),
            coins: loaded.coins,
            plots: loaded.plots.length,
            drops: loaded.drops.length,
            savedAt: loaded.savedAt ?? '(无)',
          });
          return loaded;
        }
        this.#host?.log?.warn?.('Coo 农场：存档版本不认识，重新开局', { file, v: parsed.v });
      }
    } catch (err) {
      if (err && typeof err === 'object' && err.code !== 'ENOENT') {
        this.#host?.log?.warn?.('Coo 农场：读存档失败，重新开局', { file, err: msg(err) });
      }
    }
    this.#host?.log?.info?.('Coo 农场：没有可用存档，开新局', { file });
    return newState(this.now(), this.#cfgAll(), this.random);
  }

  // ------------------------------------------------------------------ 时间推进
  #schedule() {
    if (!this.#started) return;
    if (this.#timer) {
      this.clearTimeoutImpl(this.#timer);
      this.#timer = null;
    }
    const timer = this.setTimeoutImpl(() => {
      this.#timer = null;
      void this.#serial(() => this.#tick())
        .catch((err) => this.#host?.log?.warn?.('Coo 农场：tick 失败', { err: msg(err) }))
        .finally(() => this.#schedule());
    }, this.#tickMs());
    if (timer && typeof timer.unref === 'function') timer.unref();
    this.#timer = timer;
  }

  async #tick() {
    if (!this.#started || !this.#state) return;
    await this.#syncInstallHome();
    await this.#syncLayerEngine();
    if (this.#envCheckPending) {
      this.#envCheckPending = false;
      await this.#runFirstEnvCheck();
    }
    const cfg = this.#cfgAll();
    if (this.cfg?.resetCoinsNow) {
      this.#state.coins = Math.max(0, Math.round(Number(cfg.startCoins) || 0));
      this.#state.lastMessage = '当前金币已初始化';
      try { this.cfg.resetCoinsNow = false; } catch { /* 只读代理 */ }
      this.persistConfig?.({ resetCoinsNow: false });
      this.#host?.log?.info?.('Coo 农场：当前金币已初始化（配置开关）', { coins: this.#state.coins });
    }
    this.#syncLayerVisibility();
    const now = this.now();
    const size = applyFarmSize(this.#state, cfg, this.random);
    if (size.changed) {
      this.#host?.log?.info?.('Coo 农场：' + (this.#state.lastMessage || '农田大小调整'), {
        from: size.oldCells, to: size.newCells, removed: size.removed, refunded: size.refunded,
        weedsRemoved: size.weedsRemoved, weedsAdded: size.weedsAdded,
      });
    }
    const beforeDays = Number(this.#state.elapsedDays) || 0;
    const result = advance(this.#state, now, cfg, this.random);
    const gameDays = Math.max(0, (Number(this.#state.elapsedDays) || 0) - beforeDays);
    this.#applyWeather(cfg, now);
    const weatherMoodChanges = this.#tickMood(cfg, now);
    const animalProducts = this.#tickAnimals(cfg, now, gameDays);
    if (cfg.farmMode === 'auto') {
      try { this.#autoFarm(cfg, result.becameRipe); } catch (err) {
        this.#host?.log?.warn?.('Coo 农场：自动种田失败', { err: msg(err) });
      }
    }
    if (result.cappedDays > 0) {
      // 关机/睡眠回来：只补算 maxStepDays 天，剩下的不补。否则一次 tick 就能跳几十天、整片田干死。
      this.#host?.log?.info?.('Coo 农场：离线/睡眠的时间已截断', {
        skippedGameDays: result.cappedDays,
        maxStepDays: cfg.maxStepDays,
        realMinutesPerDay: cfg.realMinutesPerDay,
      });
    }
    try { await this.#runStateActions(); } catch (err) {
      this.#host?.log?.warn?.('Coo 农场：状态消耗行为失败', { err: msg(err) });
    }
    try { await this.#pushMoodChanges([...(result.stateChanges ?? []), ...weatherMoodChanges]); } catch (err) {
      this.#host?.log?.warn?.('Coo 农场：心情提醒没送出去', { err: msg(err) });
    }
    const firstTick = this.#firstTick;
    if (cfg.farmMode === 'merge') {
      const ripeIds = (this.#state.plots ?? []).filter((p) => !p.dead && isRipe(p)).map((p) => p.id);
      const dryIds = (this.#state.plots ?? []).filter((p) => !p.dead && Number(p.moisture) < DRY_BELOW).map((p) => p.id);
      if (firstTick || result.becameRipe.length || result.becameDry.length) {
        try { await this.#pushWork(ripeIds, dryIds); } catch (err) { this.#host?.log?.warn?.('Coo 农场：合并提醒没送出去', { err: msg(err) }); }
      }
    } else if (cfg.farmMode !== 'auto') {
      if (result.becameRipe.length) {
        try { await this.#pushRipe(result.becameRipe); } catch (err) { this.#host?.log?.warn?.('Coo 农场：成熟提醒没送出去', { err: msg(err) }); }
      }
      if (result.becameDry.length) {
        try { await this.#pushDry(result.becameDry); } catch (err) { this.#host?.log?.warn?.('Coo 农场：缺水提醒没送出去', { err: msg(err) }); }
      }
    }
    this.#firstTick = false;
    if (animalProducts.length) {
      if (cfg.farmMode === 'auto') {
        for (const p of animalProducts) {
          this.#state.inventory[p.item] = (Number(this.#state.inventory[p.item]) || 0) + Math.max(1, Number(p.count) || 1);
          this.#state.drops = (this.#state.drops ?? []).filter((d) => d.id !== p.dropId);
        }
        this.#host?.log?.info?.('Coo 农场：动物产物已自动放进背包', { count: animalProducts.length });
      } else {
        try { await this.#pushProducts(animalProducts); } catch (err) { this.#host?.log?.warn?.('Coo 农场：动物产物提醒没送出去', { err: msg(err) }); }
      }
    }
    // 枯萎不单独唤醒模型：没有可执行的补救动作，等它下次看 status 就行。
    // 每天的那条提醒默认不发：桌宠每被唤醒一次都要花 token，而"又过了一天"对它没有行动价值。
    // 只有"熟了 / 缺水 / 吃东西"这种真的需要它动的事才推事件。
    if (result.newDay) {
      if (this.#flag('dailyEvent')) {
        try { await this.#pushDay(); } catch (err) { this.#host?.log?.warn?.('Coo 农场：新的一天提醒没送出去', { err: msg(err) }); }
      }
    }
    await this.#save();
    if (!this.#hidden) {
      try { this.#ensureLayers('巡检'); } catch { /* 忽略 */ }
    }
  }

  /** 全自动：收熟、产物直接进背包、自动买/卖种子、补种、浇水，不发请求。 */
  #autoFarm(cfg, justRipe = []) {
    const state = this.#state;
    if (!state) return;
    // 刚成熟的这一 tick 先保留成熟画面，下一 tick 再自动收，避免成熟阶段一闪而过。
    const hold = new Set((justRipe ?? []).map(Number));
    const ripe = state.plots.filter((p) => !p.dead && isRipe(p) && !hold.has(Number(p.id)));
    for (const plot of ripe) {
      const cropKey = plot.crop;
      const x = Number(plot.x);
      const h = harvest(state, cfg, plot.id, this.random);
      for (const drop of h.drops) {
        state.inventory[drop.item] = (Number(state.inventory[drop.item]) || 0) + drop.count;
        state.drops = state.drops.filter((d) => d.id !== drop.id);
      }
      const seed = SEED_BY_CROP[cropKey];
      if (h.removed.includes(plot.id) && seed) {
        let have = Number(state.inventory[seed.id] ?? 0);
        if (have < 1 && Number(state.coins) >= seed.buy) {
          try { buy(state, seed.id, 1); have = Number(state.inventory[seed.id] ?? 0); } catch { /* 买不到 */ }
        }
        if (have < 1) {
          // 金币不够：卖掉刚收的产物凑种子钱
          for (const drop of h.drops) {
            let guard = 0;
            while (Number(state.coins) < seed.buy && Number(state.inventory[drop.item] ?? 0) > 0 && guard++ < 99) {
              try { sell(state, cfg, drop.item, 1); } catch { break; }
            }
            if (Number(state.coins) >= seed.buy) break;
          }
          if (Number(state.coins) >= seed.buy) {
            try { buy(state, seed.id, 1); have = Number(state.inventory[seed.id] ?? 0); } catch { /* 买不到 */ }
          }
        }
        if (have > 0) {
          try { plant(state, { x, crop: cropKey, cfg, random: this.random }); } catch { /* 位置被占就留空 */ }
        }
      }
    }
    // 全自动模式：直接补满水分，不走 water()，避免每个 tick 都生成一次浇水特效。
    for (const plot of state.plots) {
      if (plot.dead) continue;
      plot.moisture = 1;
      plot.drySince = null;
    }
  }

  async #pushWork(ripeIds, dryIds) {
    const host = this.#host;
    if (!host?.pushEvent) return;
    const s = summary(this.#state, this.#cfgAll());
    const mine = s.plots.filter((p) => ripeIds.includes(p.id) || dryIds.includes(p.id));
    if (!mine.length) return;
    const lines = mine.map((p) => '  ' + p.id + ' 号' + p.crop + '（' + p.xPct + '%）' +
      (ripeIds.includes(p.id) ? '熟了' : '土干了')).join('\n');
    const first = mine.slice().sort((a, b) => Math.abs(a.x - (this.#state.standingAt ?? 0.5)) - Math.abs(b.x - (this.#state.standingAt ?? 0.5)))[0];
    await host.pushEvent({
      type: 'cfarm.work',
      source: this.id,
      senderKey: 'cfarm.work',
      origin: 'internal',
      ts: new Date().toISOString(),
      text: 'Coo 农场：这一片可以一起处理了：\n' + lines + '\n用 pet_move_to 走到 ' + first.xPct + '% 附近，然后只调用一次 cfarm_quickfarm {x:' + first.x + '}，一次完成收、捡、补种、浇水。',
      meta: { plots: mine.map((p) => p.id), x: first.x, xPct: first.xPct },
    }, { deliver: true, trigger: 'debounce' });
  }

  async #pushDry(ids) {
    const host = this.#host;
    if (!host?.pushEvent) return;
    const s = summary(this.#state, this.#cfgAll());
    const mine = s.plots.filter((p) => ids.includes(p.id));
    if (mine.length === 0) return;
    const list = mine.map((p) => '  ' + p.id + ' 号' + p.crop + '（' + p.xPct + '%）土湿只剩 ' + Math.round(p.moisture * 100) + '%').join('\n');
    await host.pushEvent({
      type: 'cfarm.dry',
      source: 'farm',
      senderKey: 'cfarm.dry',
      origin: 'world',
      ts: new Date().toISOString(),
      text: 'Coo 农场：' + mine.length + ' 棵渴了，再不浇就要枯：\n' + list + '\n走到跟前 cfarm_water 就行。',
      meta: { plots: mine.map((p) => p.id) },
    }, { deliver: true, trigger: 'debounce' });
  }

  #tickAnimals(cfg, now, gameDays) {
    const products = [];
    const list = this.#state?.animals;
    if (!Array.isArray(list) || !list.length) return products;
    if (!(this.#state.nextAnimalId > 0)) this.#state.nextAnimalId = 1;
    for (const animal of list) {
      const species = live.animals?.[animal.species];
      if (!species) continue;
      const dtSec = Math.min(5, Math.max(0, gameDays) * (Number(cfg.realMinutesPerDay) || 60) * 60);
      const made = advanceAnimal(animal, species, now, gameDays, this.random, dtSec);
      for (const p of made) {
        const id = this.#state.nextDropId++;
        this.#state.drops.push({
          id, item: p.item, crop: null, x: round2(p.x), fromX: round2(p.x),
          count: p.count, sprite: live.itemIcons?.[p.item] ?? 'icon_item_soil',
          animal: animal.id,
        });
        products.push({ ...p, dropId: id, animalId: animal.id });
      }
    }
    return products;
  }

  async #pushProducts(products) {
    const host = this.#host;
    if (!host?.pushEvent || !products.length) return;
    const text = products.slice(0, 6).map((p) =>
      (live.names?.[p.item] ?? p.item) + '×' + p.count + '（' + Math.round(p.x * 100) + '%）'
    ).join('、');
    await host.pushEvent({
      type: 'cfarm.product',
      source: this.id,
      senderKey: 'cfarm.product',
      origin: 'internal',
      ts: new Date(this.now()).toISOString(),
      text: 'Coo 农场：动物产物掉在地上了：' + text + '。走过去 cfarm_stand，再 cfarm_collect 捡进背包。',
      meta: { products: products.map((p) => ({ item: p.item, count: p.count, xPct: Math.round(p.x * 100), animal: p.animalId })) },
    }, { deliver: true, trigger: 'debounce' });
    host.log?.info?.('Coo 农场：动物产物', { count: products.length });
  }

  async #pushRipe(ids) {
    const host = this.#host;
    if (!host?.pushEvent) return;
    for (const id of ids ?? []) this.#ripePending.add(Number(id));
    if (this.#ripeTimer) return;
    // 相邻作物常在同一两秒内先后成熟；合并成一条 cfarm.ripe，别让桌宠收到一串。
    this.#ripeTimer = this.setTimeoutImpl(() => {
      this.#ripeTimer = null;
      void this.#flushRipe().catch((err) => this.#host?.log?.warn?.('Coo 农场：成熟提醒没送出去', { err: msg(err) }));
    }, 1200);
  }

  async #flushRipe() {
    const host = this.#host;
    if (!host?.pushEvent) return;
    const ids = [...this.#ripePending];
    this.#ripePending.clear();
    if (!ids.length) return;
    const s = summary(this.#state, this.#cfgAll());
    const mine = s.plots.filter((p) => ids.includes(p.id));
    if (!mine.length) return;
    await host.pushEvent({
      type: 'cfarm.ripe',
      source: this.id,
      senderKey: 'cfarm.ripe',
      origin: 'internal',
      ts: new Date(this.now()).toISOString(),
      text: 'Coo 农场：' + mine.map((p) => p.id + ' 号' + p.crop + '（' + p.xPct + '%）').join('、') +
        ' 熟了。走过去 cfarm_stand、cfarm_harvest，收完东西会掉在地上，再 cfarm_collect 捡进背包。',
      meta: { ids, spots: mine.map((p) => ({ id: p.id, xPct: p.xPct })) },
    }, { deliver: true, trigger: 'debounce' });
    host.log?.info?.('Coo 农场：成熟', { ids });
  }

  async #pushDay() {
    const host = this.#host;
    if (!host?.pushEvent) return;
    const s = summary(this.#state, this.#cfgAll());
    const dry = s.plots.filter((p) => !p.dead && !p.ready && p.moisture < 40).length;
    await host.pushEvent({
      type: 'cfarm.day',
      source: this.id,
      senderKey: 'cfarm.day',
      origin: 'internal',
      ts: new Date(this.now()).toISOString(),
      text: 'Coo 农场：第 ' + s.day + ' 天，天气' + s.weather + '。' + (s.ripe ? s.ripe + ' 棵能收。' : '') +
        (s.drops ? '地上有 ' + s.drops + ' 个掉落物没捡。' : '') + (dry ? dry + ' 棵土干了。' : '') + '背包 ' + s.bagTotal + ' 件。',
      meta: { day: s.day, weather: s.weather, ripe: s.ripe, drops: s.drops, dry },
    }, { deliver: true, trigger: 'debounce' });
    host.log?.info?.('Coo 农场：新的一天', { day: s.day, weather: s.weather });
  }

  #serial(task) {
    const run = () => task();
    const result = this.#queue.then(run, run);
    this.#queue = result.then(() => {}, () => {});
    return result;
  }

  // ------------------------------------------------------------------ WebUI
  webUi(language = 'zh') {
    this.language = language === 'en' ? 'en' : 'zh';
    const s = this.#state ? summary(this.#state, this.#cfgAll()) : null;
    const started = Boolean(s);
    return {
      label: 'Coo 农场',
      lamps: [{
        label: '田地',
        state: started ? 'online' : 'offline',
        hint: started ? (s.ripe > 0 ? s.ripe + ' 棵可收' : (s.drops > 0 ? s.drops + ' 个掉落物' : '生长中，' + s.clock)) : '未启动',
      }],
      badges: [
        { label: '背包', value: started ? s.bagTotal + ' 件' : '—', tone: started && s.bagTotal > 0 ? 'on' : 'off' },
        { label: '可收', value: started ? s.ripe + ' 棵' : '—', tone: started && s.ripe > 0 ? 'on' : 'off' },
        { label: '掉落', value: started ? s.drops + ' 个' : '—', tone: started && s.drops > 0 ? 'on' : 'off' },
        { label: '天数', value: started ? '第 ' + s.day + ' 天' : '—', tone: 'plain' },
      ],
      panels: [{
        id: 'bag',
        title: '背包',
        description: '背包、农场预览、摆放道具与手动合成；装饰在这里输入坐标放置。',
        getMethods: ['state'],
      }, {
        id: 'shop',
        title: '商店',
        description: '只列买价 > 0 的道具；点「买 1」放进背包。',
        getMethods: ['state'],
      }, {
        id: 'template',
        title: '游戏模板',
        description: '导出/导入设置模板、应用默认模板；模板页单独加载，不依赖游戏配置页。',
      }, {
        id: 'customize',
        title: '农场自定义',
        description: '农场地面、作物与杂草：增删、阶段天数、价值与贴图。',
        getMethods: ['state'],
      }, {
        id: 'animals',
        title: '动物自定义',
        description: '鸡等动物：幼崽/成年、动作帧、随机游走、产物、价格、放置与回收。',
        getMethods: ['state'],
      }, {
        id: 'ecology',
        title: '生态自定义',
        description: '生长条件与天气：时间、浇水、天气持续/概率、作物与装饰摇摆。',
        getMethods: ['state'],
      }, {
        id: 'status',
        title: '状态自定义',
        description: '自定义数值/开关状态与条件：比如饱食度低于 30 时进入饥饿。',
        getMethods: ['state'],
      }, {
        id: 'items',
        title: '道具自定义',
        description: '种子/农作物/消耗品/装饰：买卖价、消耗效果、贴图与摆放。',
        getMethods: ['state'],
      }],
      // 状态用 lamp + badges 展示，玩法参数放到下面的 config，走框架自带的「配置」页签。
      invoke: (panel, method, args) => this.invoke(panel, method, args),
      config: farmConfigGroups(language, defaultHome(this.dataDir)),
      promptDocs: [{
        key: 'worlds.' + this.id + '.env',
        title: '环境提示词',
        description: '发给桌宠的环境提示词：消耗/状态、节奏、工具用法。它是静态文字，不会跟作物/价格设置自动同步；具体数据以 cfarm_status / cfarm_shop 为准。',
        path: ENV_PROMPT,
        role: 'envPrompt',
      }],
    };
  }

  async invoke(panel, method, args = []) {
    return this.#serial(async () => {
      const cfg = this.#cfgAll();
      if (panel === 'manage') return this.#manageAction(method, args);
      if (panel === 'status') return this.#statusInvoke(method, args, cfg);
      if (panel === 'animals') return this.#animalInvoke(method, args);
      if (panel === 'bag') return this.#bagInvoke(method, args);
      if (panel === 'shop') return this.#shopInvoke(method, args);
      if (panel === 'items' && (method === 'saveRecipe' || method === 'removeRecipe')) return this.#recipesInvoke(method, args);
      if (panel === 'items') return this.#itemsInvoke(method, args);
      if (panel === 'recipes') return this.#recipesInvoke(method, args);
      if (panel === 'customize' || panel === 'ecology') return this.#customInvoke(method, args, cfg);
      if (method === 'state') {
        if (!this.#started) return { started: false, plots: [], bagTotal: 0 };
        return { started: true, ...summary(this.#state, cfg) };
      }
      if (method === 'water') {
        const plotId = args?.[0] === undefined || args?.[0] === null ? null : Number(args[0]);
        await this.#mutate((state) => water(state, cfg, plotId));
        return { started: true, ...summary(this.#state, cfg) };
      }
      if (method === 'harvest') {
        await this.#mutate((state) => harvest(state, cfg, null, this.random));
        return { started: true, ...summary(this.#state, cfg) };
      }
      if (method === 'plant') {
        const x = args?.[0] === undefined ? null : Number(args[0]);
        const crop = args?.[1] ? cropFromText(args[1]) : null;
        await this.#mutate((state) => plant(state, { x, crop, cfg, random: this.random }));
        return { started: true, ...summary(this.#state, cfg) };
      }
      throw new Error('不认识的方法：' + method);
    });
  }

  #settingsSnapshot() {
    const cfg = this.#cfgAll();
    const water = this.#catalog?.status?.water ?? { dryPerDay: 0.15, waterGain: 1, wiltDays: 2.2 };
    return {
      farmScale: cfg.farmScale,
      farmCells: cfg.farmCells,
      maxPlants: cfg.maxPlants,
      cropGapScale: cfg.cropGapScale,
      cropGapPct: cfg.cropGapPct,
      cropScale: cfg.cropScale,
      dropScale: cfg.dropScale,
      groundHeight: cfg.groundHeight,
      stripHeight: cfg.stripHeight,
      moodIntervalMin: this.#num('moodIntervalMin', 1, 1440),
      startWeeds: cfg.startWeeds,
      maxWeeds: cfg.maxWeeds,
      weedPerDay: cfg.weedPerDay,
      weedClearRadius: cfg.weedClearRadius,
      realMinutesPerDay: cfg.realMinutesPerDay,
      maxStepDays: cfg.maxStepDays,
      tickIntervalMs: this.#num('tickIntervalMs', 1000, 3600000),
      dailyEvent: this.#flag('dailyEvent'),
      water: {
        dryPerDay: Number(water.dryPerDay ?? 0.15),
        waterGain: Number(water.waterGain ?? 1),
        wiltDays: Number(water.wiltDays ?? 2.2),
      },
      weathers: cfg.weathers,
    };
  }

  async #manageAction(method, args = []) {
    if (method === 'backup') return this.#backupNow();
    if (method === 'reset') return this.#resetAll();
    if (method === 'initCoins') return this.#initCurrentCoins();
    if (method === 'check') return this.#envCheck();
    if (method === 'exportTemplate') return this.#exportTemplate();
    if (method === 'importTemplate') return this.#importTemplate(args?.[0]);
    if (method === 'importBuiltinTemplate') return this.#importBuiltinTemplate();
    if (method === 'importTemplateData') return this.#importTemplateData(args?.[0]);
    if (method === 'applyDefaultTemplate') return this.#applyDefaultTemplate();
    if (method === 'listBackups') return this.#listBackups();
    if (method === 'openBackups') return this.#openBackups();
    if (method === 'restoreBackup') return this.#restoreBackup(args?.[0]);
    if (method === 'setElectronPath') {
      const file = String(args?.[0] ?? '').trim();
      if (file && !existsSync(file)) throw new Error('找不到这个 Electron 文件：' + file);
      this.persistConfig?.({ electronPath: file });
      try { this.cfg.electronPath = file; } catch { /* cfg 可能是只读代理 */ }
      await this.#stopLayers('Electron 路径变更');
      this.#ensureLayers('Electron 路径变更');
      this.#layerEngineKey = this.#engine() + '|' + file + '|' + String(this.cfg?.throttle ?? 'off');
      return this.#envCheck();
    }
    if (method === 'setEngine') {
      const mode = String(args?.[0] ?? 'auto');
      if (!['auto', 'electron'].includes(mode)) throw new Error('不认识的图层引擎：' + mode);
      this.persistConfig?.({ overlayEngine: mode });
      try { this.cfg.overlayEngine = mode; } catch { /* cfg 可能是只读代理 */ }
      await this.#stopLayers('图层引擎变更');
      this.#ensureLayers('图层引擎变更');
      this.#layerEngineKey = this.#engine() + '|' + String(this.cfg?.electronPath ?? '') + '|' + String(this.cfg?.throttle ?? 'off');
      return this.#envCheck();
    }
    if (method === 'state') return { ok: true };
    throw new Error('不认识的存档操作：' + method);
  }

  /** 「农场自定义」页的数据面。统一返回最新 snapshot，面板不用再读一次。 */
  async #customInvoke(method, args, cfg) {
    if (['backup', 'reset', 'initCoins', 'check', 'setEngine', 'setElectronPath', 'exportTemplate', 'importTemplate', 'importBuiltinTemplate', 'importTemplateData', 'applyDefaultTemplate', 'listBackups', 'restoreBackup', 'openBackups'].includes(method)) {
      return this.#manageAction(method, args);
    }
    if (method === 'sprite') {
      const name = String(args?.[0] ?? '');
      return { $binary: this.#catalogOrThrow().spriteBase64(name) };
    }
    const catalog = this.#catalogOrThrow();
    const snap = () => ({ ...catalog.snapshot(), settings: this.#settingsSnapshot() });
    const after = async () => {
      try { await this.#saveOverlay(); } catch { /* 图层没写好不影响面板 */ }
      return snap();
    };
    switch (method) {
      case 'state':
        return { started: Boolean(this.#state), catalog: snap() };
      case 'saveSettings': {
        const input = args?.[0] ?? {};
        const { water, ...rest } = input;
        catalog.saveSettings(rest);
        if (water) {
          catalog.saveStatus({
            ...catalog.status,
            water: { ...catalog.status.water, ...water },
          });
        }
        if (input.weathers) this.#applyWeather(this.#cfgAll(), this.now());
        return after();
      }
      case 'applyWeatherNow': {
        const id = String(args?.[0] ?? '');
        const cur = weatherById(cfg.weathers, id);
        if (!cur) throw new Error('没有这种天气：' + id);
        this.#state.weatherId = cur.id;
        this.#state.weather = cur.name;
        this.#state.weatherUntil = this.now() + cur.duration * 1000;
        this.#state.weatherFx = weatherFxOf(cur);
        try { await this.#saveOverlay(); } catch { /* 图层没写好不影响切换 */ }
        return after();
      }
      case 'previewWeather': {
        const id = String(args?.[0] ?? '');
        const cur = weatherById(cfg.weathers, id);
        if (!cur) throw new Error('没有这种天气：' + id);
        this.#state.weatherId = cur.id;
        this.#state.weather = cur.name;
        this.#state.weatherUntil = this.now() + 5000;
        this.#state.weatherFx = weatherFxOf(cur);
        try { await this.#saveOverlay(); } catch { /* 图层没写好不影响预览 */ }
        return after();
      }
      case 'selectGround':
        catalog.selectGround(args?.[0]);
        return after();
      case 'addGround':
        catalog.addGround(args?.[0], args?.[1]);
        return after();
      case 'removeGround':
        catalog.removeGround(args?.[0]);
        return after();
      case 'saveCrop': {
        const input = args?.[0] ?? {};
        catalog.saveCrop(input);
        return after();
      }
      case 'removeCrop': {
        const key = String(args?.[0] ?? '');
        const crop = CROPS[key];
        if (!crop) throw new Error('没有这种作物：' + key);
        if (this.#compiledCropCount() <= 1) throw new Error('至少要留一种作物，不能全删光。');
        const n = (this.#state?.plots ?? []).filter((p) => p.crop === key).length;
        if (n > 0) throw new Error('田里还种着 ' + n + ' 棵' + crop.name + '，先收掉或拔掉再删。');
        catalog.removeCrop(key);
        await this.#purgeItemState([key, 'seed_' + key]);
        return after();
      }
      case 'resetCrop':
        catalog.resetCrop(args?.[0]);
        return after();
      case 'saveWeed': {
        const input = args?.[0] ?? {};
        catalog.saveWeed(input);
        return after();
      }
      case 'fillWeeds': {
        const cfg = this.#cfgAll();
        const added = seedWeeds(this.#state, { ...cfg, startWeeds: cfg.maxWeeds, weedFill: true }, this.random);
        await this.#saveOverlay();
        return { ...snap(), added: added.length, text: added.length ? '已补充 ' + added.length + ' 丛野草' : '没有空地可补杂草' };
      }
      case 'removeWeed': {
        const key = String(args?.[0] ?? '');
        const type = live.weeds?.[key];
        if (!type) throw new Error('没有这种杂草：' + key);
        const n = (this.#state?.weeds ?? []).filter((w) => (w.type ?? 'weed') === key).length;
        if (n > 0) throw new Error('田里还有 ' + n + ' 丛' + type.name + '，先铲掉再删。');
        catalog.removeWeed(key);
        await this.#purgeItemState(['weed_' + key]);
        return after();
      }
      case 'resetWeed':
        catalog.resetWeed(args?.[0]);
        return after();
      case 'saveStatus':
        catalog.saveStatus(args?.[0]);
        return after();
      case 'resetFx':
        catalog.resetFx();
        return after();
      case 'importSprite':
        return catalog.importSprite(args?.[0], args?.[1], args?.[2], args?.[3]);
      case 'exportTemplate':
        return await this.#exportTemplate();
      case 'importTemplate':
        await this.#importTemplate(args?.[0]);
        return after();
      default:
        throw new Error('农场自定义不支持这个方法：' + method);
    }
  }

  #templateWorldSettings() {
    const keys = [
      'farmScale', 'farmCells', 'maxPlants', 'cropGapScale', 'cropGapPct', 'cropScale', 'dropScale',
      'groundHeight', 'stripHeight', 'moodIntervalMin', 'startCoins', 'pointsPerDay',
      'realMinutesPerDay', 'maxStepDays', 'tickIntervalMs', 'dryPerDay', 'waterGain',
      'wiltDays', 'startWeeds', 'maxWeeds', 'weedPerDay', 'weedClearRadius', 'dailyEvent',
      'sowMoisture', 'throttle',
    ];
    const out = {};
    for (const key of keys) {
      const value = this.cfg?.[key] ?? DEFAULTS[key];
      if (value !== undefined) out[key] = value;
    }
    return out;
  }

  async #exportTemplate() {
    const catalog = this.#catalogOrThrow();
    try { catalog.persist(); } catch { /* 写不进去也尽量导出内存里的 */ }
    const entries = [
      {
        name: 'template.json',
        data: Buffer.from(JSON.stringify({
          format: 'coo-farm-template',
          version: 1,
          createdAt: new Date(this.now()).toISOString(),
        }, null, 2)),
      },
      { name: 'custom.json', data: await readFile(catalog.storePath) },
      { name: 'world.json', data: Buffer.from(JSON.stringify(this.#templateWorldSettings(), null, 2)) },
      { name: 'env-prompt.md', data: await readFile(ENV_PROMPT) },
    ];
    let files = [];
    try { files = await readdir(catalog.spritesDir); } catch { /* 没有自定义贴图 */ }
    const referenced = new Set();
    const collect = (value) => {
      if (typeof value === 'string') {
        if (/^[A-Za-z0-9_-]+$/.test(value)) referenced.add(value);
      } else if (Array.isArray(value)) {
        for (const v of value) collect(v);
      } else if (value && typeof value === 'object') {
        for (const v of Object.values(value)) collect(v);
      }
    };
    collect(catalog.store);
    for (const file of files.sort()) {
      const base = file.replace(/\.png$/i, '');
      if (!/^[A-Za-z0-9_-]+\.png$/i.test(file)) continue;
      if (!file.startsWith('cust_') && !referenced.has(base)) continue;
      entries.push({ name: 'sprites/' + file, data: await readFile(join(catalog.spritesDir, file)) });
    }
    const zip = buildZip(entries);
    return {
      $binary: { mime: 'application/zip', base64: zip.toString('base64') },
    };
  }

  async #importTemplate(srcPath) {
    const file = String(srcPath ?? '').trim();
    if (!file) throw new Error('没选 ZIP 文件。');
    if (!/\.zip$/i.test(file)) throw new Error('模板要选 .zip 文件。');
    if (!existsSync(file)) throw new Error('找不到这个文件：' + file);
    const buf = await readFile(file);
    if (buf.length > 64 * 1024 * 1024) throw new Error('ZIP 太大了（>64MB）。');
    const entries = readZip(buf);
    const customEntry = entries.find((e) => e.name === 'custom.json' || e.name === 'farm/custom.json');
    if (!customEntry) throw new Error('ZIP 里没有 custom.json，不像是 Coo 农场模板。');
    if (customEntry.data.length > 5 * 1024 * 1024) throw new Error('custom.json 太大了。');
    let raw;
    try { raw = JSON.parse(customEntry.data.toString('utf8')); } catch { throw new Error('custom.json 不是有效 JSON。'); }
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.crops) || !raw.crops.length) {
      throw new Error('custom.json 缺少作物设置。');
    }
    const meta = entries.find((e) => e.name === 'template.json');
    if (meta) {
      try {
        const info = JSON.parse(meta.data.toString('utf8'));
        if (info?.format && info.format !== 'coo-farm-template') throw new Error('模板格式不匹配：' + info.format);
      } catch (err) {
        if (/模板格式不匹配/.test(msg(err))) throw err;
      }
    }
    const sprites = entries.filter((e) => /^sprites\/[^/]+\.png$/i.test(e.name));
    const catalog = this.#catalogOrThrow();
    const backup = existsSync(catalog.storePath) ? await readFile(catalog.storePath) : null;
    const diskBackup = await this.#backupNow().catch(() => null);
    const spriteBackup = new Map();
    const spriteWritten = [];
    try {
      await mkdir(catalog.spritesDir, { recursive: true });
      await mkdir(dirname(catalog.storePath), { recursive: true });
      for (const entry of sprites) {
        const name = entry.name.split('/').pop();
        if (!/^[A-Za-z0-9_-]+\.png$/i.test(name)) throw new Error('模板贴图名不合法：' + name);
        if (entry.data.length > 4 * 1024 * 1024) throw new Error('模板贴图超过 4MB：' + name);
        if (entry.data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('模板贴图不是 PNG：' + name);
        const target = join(catalog.spritesDir, name);
        if (existsSync(target)) spriteBackup.set(name, await readFile(target));
        await writeFile(target, entry.data);
        spriteWritten.push(name);
      }
      const tmp = catalog.storePath + '.import-' + process.pid;
      await writeFile(tmp, Buffer.from(customEntry.data));
      await rename(tmp, catalog.storePath);
      catalog.load();
      const worldEntry = entries.find((e) => e.name === 'world.json');
      if (worldEntry) {
        try {
          const world = JSON.parse(worldEntry.data.toString('utf8'));
          if (world && typeof world === 'object') {
            for (const [key, value] of Object.entries(world)) {
              try { this.cfg[key] = value; } catch { /* 只读代理就只更新已知字段 */ }
            }
            this.persistConfig?.(world);
          }
        } catch { /* world.json 坏了不影响 custom 导入 */ }
      }
      const envEntry = entries.find((e) => e.name === 'env-prompt.md');
      if (envEntry && envEntry.data.length < 1024 * 1024) {
        await writeFile(ENV_PROMPT, envEntry.data);
      }
      this.#syncStateValues();
      await this.#saveOrThrow();
    } catch (err) {
      for (const name of spriteWritten) {
        const target = join(catalog.spritesDir, name);
        try {
          if (spriteBackup.has(name)) await writeFile(target, spriteBackup.get(name));
          else await unlink(target);
        } catch { /* 尽量恢复 */ }
      }
      if (backup) {
        try { await writeFile(catalog.storePath, backup); catalog.load(); } catch { /* 尽量恢复 */ }
      }
      throw new Error('导入模板失败（已尽量恢复原设置）：' + msg(err));
    }
    this.#host?.log?.info?.('Coo 农场：模板导入完成', { backup: diskBackup?.path ?? null });
    return catalog.snapshot();
  }

  #compiledCropCount() {
    return Object.keys(CROPS).length;
  }

  // ------------------------------------------------------------------ 道具自定义
  async #itemsInvoke(method, args) {
    const catalog = this.#catalogOrThrow();
    const snap = () => ({
      ...catalog.snapshotItems(),
      ...catalog.snapshotRecipes(),
    });
    const after = async () => {
      try { await this.#save(); } catch { /* 面板操作失败另报 */ }
      return snap();
    };
    switch (method) {
      case 'state':
        return snap();
      case 'saveItem':
        catalog.saveItem(args?.[0]);
        return after();
      case 'removeItem':
        catalog.removeItem(args?.[0]);
        await this.#purgeItemState([args?.[0]]);
        return after();
      case 'importSprite':
        return catalog.importSprite('item', String(args?.[0] ?? 'item'), String(args?.[1] ?? 'icon'), args?.[2]);
      case 'sprite':
        return { $binary: catalog.spriteBase64(args?.[0]) };
      case 'placeItem': {
        const r = await this.#placeItem(args?.[0], args?.[1]);
        return { ...snap(), ...r };
      }
      default:
        throw new Error('道具自定义不支持这个方法：' + method);
    }
  }

  async #placeItem(id, xArg) {
    const key = String(id ?? '');
    const item = live.items?.[key];
    if (!item || item.kind !== 'decor') throw new Error('不是装饰道具：' + key);
    if (!item.sprite) throw new Error(item.name + ' 还没有摆放贴图，先去「道具自定义」上传。');
    const wanted = xArg === undefined || xArg === null ? NaN : Number(xArg);
    const x = Number.isFinite(wanted)
      ? Math.min(1, Math.max(0, wanted))
      : (Number.isFinite(Number(this.#state?.standingAt)) ? Number(this.#state.standingAt) : 0.5);
    const r = await this.#mutate((state) => placeDecoration(state, item, x));
    return {
      text: '把' + r.name + '放在了 ' + Math.round(r.x * 100) + '%' +
        (r.cleared ? '，清掉了 ' + r.cleared + ' 丛杂草' : '') + '。',
    };
  }

  // ------------------------------------------------------------------ 背包 / 商店
  #bagSnapshot() {
    const inv = this.#state?.inventory ?? {};
    const items = Object.entries(inv)
      .filter(([, n]) => Number(n) > 0)
      .map(([id, count]) => {
        const def = live.items?.[id] ?? {};
        return {
          id,
          name: live.names?.[id] ?? id,
          icon: live.itemIcons?.[id] ?? 'icon_item_soil',
          count: Number(count),
          kind: def.kind ?? 'item',
          sell: sellPriceOf(id),
          placeable: (def.kind === 'decor' && Boolean(def.sprite)) || def.kind === 'animal',
          animal: def.kind === 'animal',
          animalSpecies: def.animalSpecies ?? null,
          animalStage: def.animalStage ?? null,
          consumable: Boolean(def.consumable),
          sprite: def.sprite ?? '',
        };
      })
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name, 'zh'));
    const shop = Object.values(live.items ?? {})
      .filter((it) => it.shop === true)
      .map((it) => ({
        id: it.id,
        name: it.name,
        icon: it.icon ?? 'icon_item_soil',
        buy: it.buy,
        sell: it.sell,
        kind: it.kind,
      }))
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name, 'zh'));
    const recipes = (this.#catalog?.recipes ?? []).map((r) => {
      const inputs = r.inputs.map((row) => ({
        item: row.item,
        count: row.count,
        name: live.names?.[row.item] ?? row.item,
        icon: live.itemIcons?.[row.item] ?? 'icon_item_soil',
        have: Number(inv[row.item] ?? 0),
      }));
      const output = {
        item: r.output.item,
        count: r.output.count,
        name: live.names?.[r.output.item] ?? r.output.item,
        icon: live.itemIcons?.[r.output.item] ?? 'icon_item_soil',
        have: Number(inv[r.output.item] ?? 0),
      };
      const max = inputs.length
        ? Math.min(...inputs.map((row) => Math.floor(row.have / row.count)))
        : 0;
      return { id: r.id, inputs, output, max };
    });
    return {
      coins: Math.floor(Number(this.#state?.coins ?? 0)),
      bagTotal: items.reduce((a, x) => a + x.count, 0),
      items,
      shop,
      recipes,
      preview: this.#previewSnapshot(),
    };
  }

  #previewSnapshot() {
    const view = overlayView(this.#state);
    const items = [];
    for (const p of view.plots ?? []) {
      items.push({
        key: 'crop:' + p.id,
        kind: 'crop',
        id: p.crop,
        plotId: p.id,
        name: p.name,
        icon: live.itemIcons?.[p.crop] ?? p.sprite ?? 'icon_item_soil',
        layer: 'crop',
        count: 1,
        positions: [{ x: p.x, sprite: p.sprite ?? '' }],
      });
    }
    for (const f of view.furniture ?? []) {
      items.push({
        key: 'decor:' + f.uid,
        kind: 'decor',
        id: f.id,
        uid: f.uid,
        name: live.names?.[f.id] ?? f.id,
        icon: live.itemIcons?.[f.id] ?? f.sprite ?? 'icon_item_soil',
        layer: f.layer ?? 'bottom',
        count: 1,
        positions: [{ x: f.x, sprite: f.sprite ?? '' }],
      });
    }
    for (const a of view.animals ?? []) {
      const sp = live.animals?.[a.species];
      const inst = (this.#state?.animals ?? []).find((x) => x.id === a.id);
      items.push({
        key: 'animal:' + a.id,
        kind: 'animal',
        id: a.species,
        animalId: a.id,
        uid: a.id,
        name: a.speciesName + '（' + a.stageName + '）',
        icon: a.sprite ?? 'animal_chicken_chick_idle_0',
        layer: 'animal',
        count: 1,
        adult: Boolean(sp && a.stage >= sp.stages.length - 1),
        sell: Number(sp?.prices?.adultSell) || 0,
        positions: [{ x: Number(inst?.anchor ?? a.x), range: Number(inst?.range ?? 0.16), sprite: a.sprite ?? '' }],
      });
    }
    items.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'crop' ? -1 : 1;
      const byName = a.name.localeCompare(b.name, 'zh');
      return byName !== 0 ? byName : Number(a.positions[0]?.x ?? 0) - Number(b.positions[0]?.x ?? 0);
    });
    return { ground: view.ground?.tile ?? '', items };
  }

  async #animalInvoke(method, args) {
    const catalog = this.#catalogOrThrow();
    switch (method) {
      case 'state': return this.#animalSnapshot();
      case 'saveAnimal': {
        const input = args?.[0] ?? {};
        const key = String(input.key ?? '');
        const old = live.animals?.[key];
        const nextStages = Array.isArray(input.stages) ? input.stages : old?.stages;
        if (old && Array.isArray(nextStages) && nextStages.length < (old.stages?.length ?? 0)) {
          const n = (this.#state?.animals ?? []).filter((a) => a.species === key).length;
          if (n > 0) throw new Error('农场里还有 ' + n + ' 只' + old.name + '，先收回或卖掉再删阶段（否则阶段编号会错）。');
        }
        const oldItems = (old?.stages ?? []).map((s) => String(s.item ?? '')).filter(Boolean);
        const saved = catalog.saveAnimal(input);
        const newItems = new Set((saved.stages ?? []).map((s) => String(s.item ?? '')).filter(Boolean));
        const gone = oldItems.filter((id) => !newItems.has(id));
        if (gone.length) await this.#purgeItemState(gone);
        return this.#animalSnapshot();
      }
      case 'removeAnimal': {
        const key = String(args?.[0] ?? '');
        const species = live.animals?.[key];
        if (!species) throw new Error('没有这种动物：' + key);
        const stageIds = (species.stages ?? []).map((s) => String(s.item ?? '')).filter(Boolean);
        const placed = new Set((this.#state?.animals ?? []).filter((a) => a.species === key).map((a) => a.id));
        const removed = catalog.removeAnimal(key);
        const removeIds = new Set([...stageIds, ...(removed.removedItems ?? [])]);
        await this.#mutate((state) => {
          state.animals = (state.animals ?? []).filter((a) => a.species !== key);
          state.drops = (state.drops ?? []).filter((d) => !placed.has(d.animal) && !removeIds.has(String(d.item)));
          state.inventory = state.inventory ?? {};
          for (const id of removeIds) delete state.inventory[id];
          return null;
        });
        return { ...this.#animalSnapshot(), text: '已删除物种「' + species.name + '」，同时清理了已放置、背包和商店里的对应道具。' };
      }
      case 'sprite':
        return { $binary: catalog.spriteBase64(args?.[0]) };
      case 'importAnimalSprite': {
        const r = catalog.importAnimalSprite(args?.[0], args?.[1], args?.[2], args?.[3], args?.[4]);
        return { ...this.#animalSnapshot(), ...r };
      }
      case 'importProductIcon': {
        const r = catalog.importAnimalProductIcon(args?.[0], args?.[1], args?.[2]);
        return { ...this.#animalSnapshot(), ...r };
      }
      case 'place': {
        const input = args?.[0] && typeof args[0] === 'object' ? args[0] : { item: args?.[0], x: args?.[1], range: args?.[2] };
        const itemId = String(input.item ?? '');
        const x = Number(input.x);
        const range = Number(input.range ?? 0.16);
        const item = live.items?.[itemId];
        if (!item || item.kind !== 'animal') throw new Error('这不是动物幼崽/成年道具。');
        const species = live.animals?.[item.animalSpecies];
        if (!species) throw new Error('找不到这种动物。');
        const stage = Math.max(0, Number(item.animalStage) || 0);
        if (!(Number(this.#state.inventory?.[itemId]) > 0)) throw new Error('背包里没有这只动物。');
        if (!Number.isFinite(Number(x))) throw new Error('锚点位置不对。');
        const anchor = clamp01(x);
        const rad = Math.min(0.45, Math.max(0.02, Number.isFinite(range) ? range : 0.16));
        this.#state.inventory[itemId] -= 1;
        if (this.#state.inventory[itemId] <= 0) delete this.#state.inventory[itemId];
        this.#state.nextAnimalId = Math.max(1, Number(this.#state.nextAnimalId) || 1);
        const id = 'a_' + this.#state.nextAnimalId++;
        this.#state.animals.push({
          id, species: species.key, stage, ageDays: 0,
          x: anchor, anchor, range: rad, dir: 1,
          action: 'idle', actionUntil: this.now() + 1200, actionStartedAt: this.now(),
          targetX: null, nextProductAt: 0,
        });
        await this.#save();
        return this.#animalSnapshot();
      }
      case 'reclaim': {
        const id = String(args?.[0] ?? '');
        const idx = (this.#state.animals ?? []).findIndex((a) => a.id === id);
        if (idx < 0) throw new Error('没有这只动物。');
        const animal = this.#state.animals[idx];
        const species = live.animals?.[animal.species];
        const item = animalItemOf(species, animal.stage);
        if (item) this.#state.inventory[item] = (Number(this.#state.inventory[item]) || 0) + 1;
        this.#state.animals.splice(idx, 1);
        await this.#save();
        return this.#animalSnapshot();
      }
      case 'sell': {
        const id = String(args?.[0] ?? '');
        const idx = (this.#state.animals ?? []).findIndex((a) => a.id === id);
        if (idx < 0) throw new Error('没有这只动物。');
        const animal = this.#state.animals[idx];
        const species = live.animals?.[animal.species];
        if (!species) throw new Error('找不到这种动物。');
        if (animal.stage < species.stages.length - 1) throw new Error('这只还没成年，不能按成年价卖。');
        const price = Math.max(0, Number(species.prices?.adultSell) || 0);
        this.#state.coins = (Number(this.#state.coins) || 0) + price;
        this.#state.animals.splice(idx, 1);
        await this.#save();
        return { ...this.#animalSnapshot(), sold: price };
      }
      default: throw new Error('不认识的动物操作：' + method);
    }
  }

  #animalSnapshot() {
    const inventory = this.#state?.inventory ?? {};
    const stock = Object.values(live.items ?? {})
      .filter((it) => it.kind === 'animal' && Number(inventory[it.id]) > 0)
      .map((it) => ({ id: it.id, name: it.name, count: Number(inventory[it.id]), icon: it.icon, species: it.animalSpecies, stage: it.animalStage }));
    return {
      animals: (this.#catalog?.animals ?? []).map((a) => ({
        ...a,
        preview: a.stages.map((s) => s.sprites?.idle?.[0] ?? null),
      })),
      placed: (this.#state?.animals ?? []).map((a) => {
        const sp = live.animals?.[a.species];
        return sp ? { ...animalView(sp, a), anchor: a.anchor, range: a.range, adult: a.stage >= sp.stages.length - 1, item: animalItemOf(sp, a.stage), sell: sp.prices?.adultSell ?? 0 } : null;
      }).filter(Boolean),
      stock,
      coins: Math.round(Number(this.#state?.coins) || 0),
    };
  }

  async #shopInvoke(method, args) {
    switch (method) {
      case 'state':
        return this.#bagSnapshot();
      case 'buy':
        return this.#bagInvoke('buy', args);
      case 'sprite':
        return this.#bagInvoke('sprite', args);
      default:
        throw new Error('商店不支持这个方法：' + method);
    }
  }

  async #bagInvoke(method, args) {
    const catalog = this.#catalogOrThrow();
    switch (method) {
      case 'state':
        return this.#bagSnapshot();
      case 'sprite':
        return { $binary: catalog.spriteBase64(args?.[0]) };
      case 'sell': {
        const cfg = this.#cfgAll();
        const r = await this.#mutate((state) => sell(state, cfg, args?.[0], args?.[1]));
        return {
          ...this.#bagSnapshot(),
          text: '卖了 ' + r.count + ' 个' + r.name + '，+' + r.coins + ' 金币。',
        };
      }
      case 'buy': {
        const r = await this.#mutate((state) => buy(state, args?.[0], args?.[1]));
        return {
          ...this.#bagSnapshot(),
          text: '买了 ' + (r.item?.name ?? String(args?.[0] ?? '道具')) + '×' + (r.count ?? 1) +
            '，-' + r.price + ' 金币。',
        };
      }
      case 'placeItem': {
        const r = await this.#placeItem(args?.[0], args?.[1]);
        return { ...this.#bagSnapshot(), ...r };
      }
      case 'placeAnimal': {
        const r = await this.#animalInvoke('place', args);
        return { ...this.#bagSnapshot(), ...r, text: '动物已放到农场。' };
      }
      case 'moveDecor': {
        const uid = args?.[0];
        const x = Math.min(1, Math.max(0, Number(args?.[1])));
        if (!Number.isFinite(x)) throw new Error('位置不对。');
        const owned = (this.#state?.furniture ?? []).find((f) => String(f.uid) === String(uid));
        if (!owned) throw new Error('农场里没有这个装饰。');
        await this.#mutate((state) => {
          const f = (state.furniture ?? []).find((row) => String(row.uid) === String(uid));
          if (f) f.x = x;
          return null;
        });
        return { ...this.#bagSnapshot(), text: '已把装饰移动到 ' + Math.round(x * 100) + '%。' };
      }
      case 'moveAnimal': {
        const id = String(args?.[0] ?? '');
        const x = Math.min(1, Math.max(0, Number(args?.[1])));
        const rad = Math.min(0.45, Math.max(0.02, Number(args?.[2])));
        if (!Number.isFinite(x)) throw new Error('位置不对。');
        const animal = (this.#state?.animals ?? []).find((a) => a.id === id);
        if (!animal) throw new Error('农场里没有这只动物。');
        await this.#mutate((state) => {
          const a = (state.animals ?? []).find((row) => row.id === id);
          if (!a) return null;
          a.anchor = x;
          a.x = x;
          a.range = Number.isFinite(rad) ? rad : a.range;
          a.targetX = null;
          a.action = 'idle';
          a.actionStartedAt = this.now();
          a.actionUntil = this.now() + 1600;
          return null;
        });
        return { ...this.#bagSnapshot(), text: '已把动物移动到 ' + Math.round(x * 100) + '%，范围 ' + Math.round((Number.isFinite(rad) ? rad : 0.16) * 100) + '%。' };
      }
      case 'reclaimAnimal': {
        const r = await this.#animalInvoke('reclaim', args);
        return { ...this.#bagSnapshot(), ...r, text: '动物已收回背包。' };
      }
      case 'sellAnimal': {
        const r = await this.#animalInvoke('sell', args);
        return { ...this.#bagSnapshot(), ...r, text: '成年动物已出售，+' + (r.sold ?? 0) + ' 金币。' };
      }
      case 'removeCrop': {
        const raw = args?.[0];
        const plots = this.#state?.plots ?? [];
        let plot = plots.find((p) => String(p.id) === String(raw));
        if (!plot) plot = plots.find((p) => p.crop === String(raw));
        if (!plot) throw new Error('田里没有这株作物。');
        const name = live.names?.[plot.crop] ?? plot.crop;
        await this.#mutate((state) => {
          state.plots = state.plots.filter((p) => p.id !== plot.id);
          return null;
        });
        return { ...this.#bagSnapshot(), text: '铲除了 1 棵' + name + '。' };
      }
      case 'recycleDecor': {
        const raw = args?.[0];
        const furniture = this.#state?.furniture ?? [];
        let owned = furniture.find((f) => String(f.uid) === String(raw));
        if (!owned) owned = furniture.find((f) => f.id === String(raw));
        if (!owned) throw new Error('农场里没有这个装饰。');
        const name = live.names?.[owned.id] ?? owned.id;
        await this.#mutate((state) => {
          state.furniture = state.furniture.filter((f) => f.uid !== owned.uid);
          state.inventory = state.inventory ?? {};
          state.inventory[owned.id] = Number(state.inventory[owned.id] ?? 0) + 1;
          return null;
        });
        return { ...this.#bagSnapshot(), text: '回收了 1 个' + name + '，已经放回背包。' };
      }
      case 'craft': {
        const id = String(args?.[0] ?? '');
        const n = Math.max(1, Math.min(99, Math.floor(Number(args?.[1]) || 1)));
        const recipe = catalog.recipes.find((r) => r.id === id);
        if (!recipe) throw new Error('没有这张合成表：' + id);
        const inv = this.#state?.inventory ?? {};
        const missing = recipe.inputs.filter((row) => Number(inv[row.item] ?? 0) < row.count * n);
        if (missing.length) {
          throw new Error('材料不够：' + missing.map((row) =>
            (live.names?.[row.item] ?? row.item) + ' ' + Number(inv[row.item] ?? 0) + '/' + (row.count * n)).join('、') + '。');
        }
        await this.#mutate((state) => {
          state.inventory = state.inventory ?? {};
          for (const row of recipe.inputs) {
            state.inventory[row.item] = Number(state.inventory[row.item] ?? 0) - row.count * n;
            if (state.inventory[row.item] <= 0) delete state.inventory[row.item];
          }
          state.inventory[recipe.output.item] = Number(state.inventory[recipe.output.item] ?? 0) + recipe.output.count * n;
          return null;
        });
        return {
          ...this.#bagSnapshot(),
          text: '合成了 ' + (live.names?.[recipe.output.item] ?? recipe.output.item) + '×' + (recipe.output.count * n) + '。',
        };
      }
      default:
        throw new Error('背包不支持这个方法：' + method);
    }
  }

  // ------------------------------------------------------------------ 道具合成表
  async #recipesInvoke(method, args) {
    const catalog = this.#catalogOrThrow();
    const after = async () => {
      try { await this.#save(); } catch { /* 面板操作失败另报 */ }
      return catalog.snapshotRecipes();
    };
    switch (method) {
      case 'state':
        return catalog.snapshotRecipes();
      case 'saveRecipe':
        catalog.saveRecipe(args?.[0]);
        return after();
      case 'removeRecipe':
        catalog.removeRecipe(args?.[0]);
        return after();
      default:
        throw new Error('道具合成表不支持这个方法：' + method);
    }
  }

  // ------------------------------------------------------------------ 自定义状态
  #statusSnapshot() {
    const catalog = this.#catalogOrThrow();
    const defs = catalog.states;
    const rules = catalog.rules;
    const liveVals = this.#state?.states ?? {};
    const nameOf = (id) => defs.find((d) => d.id === id)?.name ?? id;
    const items = Object.entries(live.names ?? {})
      .filter(([id]) => live.consumables?.some((it) => it.id === id) && live.itemIcons?.[id])
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    return {
      states: defs.map((d) => ({
        ...d,
        value: d.kind === 'flag' ? null : round2(Number(liveVals[d.id]?.value ?? d.initial)),
        active: d.kind === 'flag' ? Boolean(liveVals[d.id]?.active ?? d.initialActive) : null,
      })),
      rules: rules.map((r) => ({
        ...r,
        sourceName: nameOf(r.source),
        targetName: nameOf(r.target),
        current: compareValue(liveVals[r.source]?.value, r.op, r.value),
      })),
      consume: (catalog.consume ?? []).map((c) => ({
        ...c,
        triggerName: nameOf(c.trigger),
        itemNames: c.items.map((id) => live.names?.[id] ?? id),
      })),
      items,
      ops: ['<', '<=', '>', '>=', '==', '!='],
      exampleExists: defs.some((d) => d.name === '饱食度') || defs.some((d) => d.name === '饥饿'),
    };
  }

  /** 状态定义变了以后：补齐新状态、丢掉已删状态、按初始值/规则重算一遍。 */
  #syncStateValues() {
    if (!this.#state) return;
    const defs = this.#catalog?.states ?? [];
    if (!this.#state.states || typeof this.#state.states !== 'object') this.#state.states = {};
    tickStates(this.#state, defs, this.#catalog?.rules ?? [], 0);
  }

  /** 推一条“状态触发了消耗”的事件给桌宠。 */
  async #pushStateEvent(text, meta) {
    const host = this.#host;
    if (!host?.pushEvent) return;
    await host.pushEvent({
      type: 'cfarm.state',
      source: this.id,
      senderKey: 'cfarm.state',
      origin: 'internal',
      ts: new Date(this.now()).toISOString(),
      text,
      meta,
    }, { deliver: true, trigger: 'debounce' });
  }

  /** 每个 tick 调一次：触发状态生效后，自动/提醒桌宠消耗配置里的道具。 */
  async #runStateActions(onlyTriggers = null) {
    const catalog = this.#catalog;
    if (!catalog || !(catalog.consume?.length)) return;
    const results = consumeActions(this.#state, catalog.states, catalog.rules, catalog.consume, this.#state.elapsedDays, onlyTriggers, this.random);
    for (const r of results) {
      const meta = { trigger: r.action.trigger, action: r.action.id, item: r.item ?? null, count: r.count ?? 0 };
      if (r.missing) {
        if (r.action.auto) continue;
        const names = r.action.items.map((id) => live.names?.[id] ?? id).join('、');
        await this.#pushStateEvent('「' + r.triggerName + '」生效了：背包里暂时没有池子里的可消耗道具（' + names +
          '）。可以先看 cfarm_craft 合成表，材料够就做一个池子里的消耗品，再 cfarm_consume；材料也不够再提醒主人。', meta);
        continue;
      }
      if (r.promptOnly) {
        const names = r.choices?.length ? r.choices.map((c) => c.name).join('、') : r.itemName;
        await this.#pushStateEvent('「' + r.triggerName + '」生效了：背包里有' + names +
          '。自己挑一个能消耗的，用 cfarm_consume {item:"..."} 消耗；如果池子里没有或想换，可以先看 cfarm_craft，材料够就做一个池子里的消耗品再消耗。日常合成不用问主人，具体怎么说按环境提示词。', meta);
        continue;
      }
      // auto（随机消耗）：只改数值/背包，不推事件、不唤醒桌宠。
    }
  }

  async #statusInvoke(method, args) {
    const catalog = this.#catalogOrThrow();
    const after = async () => {
      this.#syncStateValues();
      try { await this.#save(); } catch { /* 保存失败由面板另报 */ }
      return this.#statusSnapshot();
    };
    switch (method) {
      case 'state':
        return this.#statusSnapshot();
      case 'saveState':
        catalog.saveState(args?.[0]);
        return after();
      case 'removeState':
        catalog.removeState(args?.[0]);
        return after();
      case 'saveRule':
        catalog.saveRule(args?.[0]);
        return after();
      case 'removeRule':
        catalog.removeRule(args?.[0]);
        return after();
      case 'saveConsume':
        catalog.saveConsume(args?.[0]);
        return after();
      case 'removeConsume':
        catalog.removeConsume(args?.[0]);
        return after();
      case 'addExample':
        catalog.addExample();
        return after();
      case 'setValue': {
        const id = String(args?.[0] ?? '');
        const def = catalog.states.find((s) => s.id === id);
        if (!def) throw new Error('没有这个状态：' + id);
        const raw = args?.[1];
        let value = 0;
        if (def.kind === 'flag') {
          value = Boolean(raw);
        } else {
          value = Number(raw);
          if (!Number.isFinite(value)) throw new Error('数值不对。');
          value = Math.min(Number(def.max), Math.max(Number(def.min), value));
        }
        await this.#mutate((state) => {
          state.states = state.states ?? {};
          state.states[id] = def.kind === 'flag' ? { active: Boolean(value) } : { value: round2(value) };
          // 手动改完立刻按规则重算开关状态，保证存下去的也是重算后的结果
          tickStates(state, catalog.states, catalog.rules, 0);
          return null;
        });
        return this.#statusSnapshot();
      }
      default:
        throw new Error('状态自定义不支持这个方法：' + method);
    }
  }

  /**
   * 停止两块桌面图层。返回 Promise：World 重启时先等旧守护真的退出，
   * 否则紧接着的 -Ensure 会被这个 -Stop 杀掉（竞态）。
   */
  /** 游戏配置里的「隐藏农场」开关：停止/恢复桌面图层，不停止农场 tick。 */
  /** 按天气持续时间/权重推进天气；视觉参数写入 state.weatherFx。 */
  #applyWeather(cfg, now) {
    if (!this.#state) return;
    const list = normalizeWeathers(cfg.weathers);
    let cur = weatherById(list, this.#state.weatherId);
    if (!cur || !this.#state.weatherUntil || now >= Number(this.#state.weatherUntil)) {
      cur = pickWeather(list, this.random);
      this.#state.weatherId = cur.id;
      this.#state.weather = cur.name;
      this.#state.weatherUntil = now + cur.duration * 1000;
    }
    this.#state.weather = cur.name;
    this.#state.weatherFx = weatherFxOf(cur);
  }
  /** 按真实分钟结算天气对心情的影响。返回 happy/bored 的变化。 */
  #tickMood(cfg, now) {
    if (!this.#state) return [];
    const defs = cfg.stateDefs ?? [];
    const moodDef = defs.find((d) => d.id === 'mood');
    if (!moodDef) return [];
    const interval = Math.max(1, Number(cfg.moodIntervalMin ?? 10)) * 60000;
    const last = Number(this.#state.moodAt);
    if (!Number.isFinite(last) || last <= 0) { this.#state.moodAt = now; return []; }
    if (now - last < interval) return [];
    const steps = Math.floor((now - last) / interval);
    this.#state.moodAt = last + steps * interval;
    const weather = (cfg.weathers ?? []).find((w) => w.id === this.#state.weatherId);
    const delta = Number(weather?.mood ?? 0) * steps;
    if (delta !== 0) {
      this.#state.states = this.#state.states ?? {};
      const before = Number(this.#state.states.mood?.value ?? moodDef.initial);
      const after = Math.min(Number(moodDef.max), Math.max(Number(moodDef.min), before + delta));
      this.#state.states.mood = { value: round2(after) };
    }
    const beforeFlags = {};
    for (const id of ['happy', 'bored']) beforeFlags[id] = Boolean(this.#state.states?.[id]?.active);
    const changes = tickStates(this.#state, defs, cfg.stateRules ?? [], 0);
    return changes.filter((c) => (c.id === 'happy' || c.id === 'bored') && c.to === true);
  }

  /** happy / bored 变成 true 时推一条事件，让桌宠说话或吃东西。 */
  async #pushMoodChanges(changes) {
    if (!Array.isArray(changes) || !changes.length) return;
    const seen = new Set();
    for (const c of changes) {
      if (c.to !== true || seen.has(c.id)) continue;
      seen.add(c.id);
      const mood = this.#state?.states?.mood?.value;
      if (c.id === 'happy') {
        await this.#pushStateEvent('心情很好（' + mood + '/100），想和主人说句话。', { mood, moodState: 'happy' });
      } else if (c.id === 'bored') {
        await this.#pushStateEvent('有点无聊（' + mood + '/100），想吃点东西，或者和主人聊两句。', { mood, moodState: 'bored' });
      }
    }
  }

  async #syncLayerEngine() {
    const key = this.#engine() + '|' + String(this.cfg?.electronPath ?? '') + '|' + String(this.cfg?.throttle ?? 'off');
    if (!this.#layerEngineKey) { this.#layerEngineKey = key; return; }
    if (key === this.#layerEngineKey) return;
    this.#layerEngineKey = key;
    await this.#stopLayers('图层引擎变更').catch(() => {});
    this.#ensureLayers('图层引擎变更');
  }

  #syncLayerVisibility() {
    const hide = this.#flag('hideFarm');
    if (hide === this.#hidden) return;
    this.#hidden = hide;
    if (hide) void this.#stopLayers('隐藏农场');
    else this.#ensureLayers('显示农场');
  }

  async #stopLayers(reason, home = null) {
    if (!this.manageLayers) { return; }
    const killed = [];
    try {
      for (const name of ['electron.pid']) {
        const pidFile = join(this.dataDir, 'farm', name);
        if (!existsSync(pidFile)) continue;
        const pid = Number(readFileSync(pidFile, 'utf8').trim());
        if (pid > 0) { try { process.kill(pid); killed.push(pid); } catch { } }
        try { unlinkSync(pidFile); } catch { }
      }
    } catch { }
    // 历史残留：重复拉起产生的其它图层实例没有各自的 pid 记录（pid 文件被后来的实例覆写），
    // 只按 pid 文件停会漏掉它们、窗口留在桌面上。按命令行带本扩展图层 main.js 的特征一并停掉。
    try {
      const paths = home ? makePaths(home) : this.#homePath();
      for (const pid of await this.#overlayPids(paths)) {
        if (killed.includes(pid)) continue;
        try { process.kill(pid); killed.push(pid); } catch { }
      }
    } catch { }
    this.#host?.log?.info?.('Coo 农场：正在停止桌面图层' + (reason ? '（' + reason + '）' : ''));
    // 等进程真正退出：mac 上 SIGTERM 需要时间，不等的话旧窗口会残留，
    // 新实例会被 Electron 的 single instance lock 挡掉。
    const deadline = Date.now() + 2000;
    while (killed.length && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      for (let i = killed.length - 1; i >= 0; i -= 1) {
        try { process.kill(killed[i], 0); } catch { killed.splice(i, 1); }
      }
    }
  }

  /**
   * 确保桌面图层在跑：拉起 Electron 图层（idempotent，pid 活着就不重复起）。
   * 只 -Ensure，绝不杀健康的图层 —— 以前"巡检发现不在 → 杀掉重启"正是背景层消失的原因。
   */
  #engine() {
    const v = String(this.cfg?.overlayEngine ?? 'auto');
    return ['auto', 'electron'].includes(v) ? v : 'auto';
  }

  /** 找可用的 Electron 可执行文件：配置路径 → 安装目录 → 扩展包 → 开发目录 →（mac）托管 runtime。 */
  #electronCandidates(paths) {
    const configured = String(this.cfg?.electronPath ?? '').trim();
    const rows = [];
    const add = (label, file) => {
      if (!file || rows.some((r) => r.path === file)) return;
      // 只查「文件在不在」不够：electron 解压中途主二进制已就位、framework 里的符号链接
      // 还没建，那样拉起图层会撞上 dyld 的 "Library not loaded"（见 electronRuntimeComplete）。
      rows.push({ label, path: file, ok: electronRuntimeComplete(file) });
    };
    if (configured) add('配置的 Electron', configured);

    // 主人显式指定了 electron 包目录（cfg.electronPkgDir）→ 就只看那个包，不再去别处自动发现。
    // 既符合「electron 装在这里」的意图，也让测试能隔离机器上真实安装的 electron。
    const pinned = String(this.cfg?.electronPkgDir ?? '').trim();
    if (pinned) {
      add('指定包目录的 Electron', electronExeIn(pinned));
      return rows;
    }
    const isMac = process.platform === 'darwin';
    // 托管 runtime 优先：桌宠已下载的 Electron，零下载复用（版本与桌宠一致）。
    // runtimes 在 Coopanion home 根下（与 companion 平级）；从 farm home 逐级上溯找它，
    // 不写死层级，兼容数据目录布局变化。
    let cursor = paths.home;
    for (let i = 0; i < 8; i += 1) {
      const runtimeRoot = join(cursor, 'runtimes', 'electron');
      if (existsSync(runtimeRoot)) {
        try {
          for (const ver of readdirSync(runtimeRoot)) {
            const dir = join(runtimeRoot, ver);
            for (const exe of [join(dir, 'electron.exe'), join(dir, 'Electron.app', 'Contents', 'MacOS', 'Electron'), join(dir, 'electron')]) {
              if (existsSync(exe)) add('托管 runtime ' + ver, exe);
            }
          }
        } catch { /* 读不到托管 runtime 目录 */ }
        break;
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    if (isMac) {
      // mac 上可执行文件形态是 Electron.app/Contents/MacOS/Electron
      const macExe = (dir) => join(dir, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron');
      add('扩展包自带 Electron', macExe(EXTENSION_DIR));
      add('安装目录 Electron', macExe(paths.electronDir));
      add('安装目录 node_modules', macExe(paths.home));
      add('开发目录 Electron', macExe(join(EXTENSION_DIR, 'overlay-electron')));
      // npm 市场安装（pnpm isolated）：依赖在扩展包目录的上一层
      const upPkg = findElectronPkgDir(EXTENSION_DIR);
      if (upPkg) add('扩展包上级 Electron', join(upPkg, 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron'));
    } else {
      const name = process.platform === 'win32' ? 'electron.exe' : 'electron';
      add('扩展包自带 Electron', join(EXTENSION_DIR, 'node_modules', 'electron', 'dist', name));
      add('安装目录 Electron', join(paths.electronDir, 'node_modules', 'electron', 'dist', name));
      add('安装目录 node_modules', join(paths.home, 'node_modules', 'electron', 'dist', name));
      add('开发目录 Electron', join(EXTENSION_DIR, 'overlay-electron', 'node_modules', 'electron', 'dist', name));
      // npm 市场安装（pnpm isolated）：依赖在扩展包目录的上一层
      const upPkg = findElectronPkgDir(EXTENSION_DIR);
      if (upPkg) add('扩展包上级 Electron', join(upPkg, 'dist', name));
    }
    return rows;
  }

  #electronExe(paths) {
    return this.#electronCandidates(paths).find((r) => r.ok)?.path ?? null;
  }

  /** Electron overlay 是否可用：launch.js 和 electron 可执行文件都在。 */
  #electronReady(paths) {
    return existsSync(join(paths.electronDir, 'launch.js')) && Boolean(this.#electronExe(paths));
  }

  /**
   * 列出属于本扩展的 Electron 图层进程。
   * 判据 = 命令行里带本扩展图层 main.js 的绝对路径：每个图层实例都是
   * `launch.js → spawn(<electron>, [<main.js>, ...])` 拉起来的，命令行里必然带它。
   * 只按这条路径匹配，**不按进程名**——用户自己的 Electron 应用命令��里没有这个路径，
   * 不会被误杀（Electron 的渲染/GPU 子进程也不含该路径，随主进程退出即可）。
   */
  async #overlayPids(paths) {
    const found = [];
    // 同一目录可能有两种写法（mac 的 /var → /private/var 符号链接），两种都匹配。
    const dirs = new Set([paths.electronDir]);
    try { dirs.add(realpathSync(paths.electronDir)); } catch { /* 目录还不存在就只用原路径 */ }
    const needles = [...dirs].map((dir) => join(dir, 'main.js'));
    try {
      if (process.platform === 'win32') {
        const needle = needles.map((p) => p.replace(/'/g, "''"));
        const script = "$ErrorActionPreference='SilentlyContinue'; Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and (" + needle.map((n) => "$_.CommandLine.Contains('" + n + "')").join(' -or ') + ") } | ForEach-Object { $_.ProcessId }";
        const { stdout: out } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 15000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
        for (const part of String(out || '').split(/\s+/)) {
          const pid = Number(part);
          if (pid > 0) found.push(pid);
        }
      } else {
        const { stdout: out } = await execFileAsync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', timeout: 10000, maxBuffer: 4 * 1024 * 1024 });
        for (const line of String(out || '').split('\n')) {
          const m = /^\s*(\d+)\s+(.*)$/.exec(line);
          if (!m) continue;
          if (needles.some((n) => m[2].includes(n))) found.push(Number(m[1]));
        }
      }
    } catch (err) {
      // 枚举失败只能退回「按 pid 文件停」，此时可能有图层残留 —— 必须留下痕迹，否则查不到原因。
      this.#host?.log?.warn?.('Coo 农场：枚举桌面图层进程失败（本次只按 pid 文件停止，可能有残留图层）', { err: msg(err) });
      return found;
    }
    return found;
  }

  /** 找到已装上、但二进制可能还没下载的 electron npm 包目录。 */
  #electronPkgDir(paths) {
    // 主人手动指定的包目录 → 就只看那个包。候选侧（#electronCandidates）已经排他，
    // 这里必须一致：否则指定的目录无效时会静默 fallback 到别处的 electron 去跑 install.js，
    // 往 pnpm store 里解压几百 MB，主人在设置里根本看不到发生了什么。
    const pinned = String(this.cfg?.electronPkgDir ?? '').trim();
    const dirs = [
      join(EXTENSION_DIR, 'node_modules', 'electron'),
      join(paths.home, 'node_modules', 'electron'),
      join(paths.electronDir, 'node_modules', 'electron'),
    ];
    // npm 市场安装（pnpm isolated）时依赖在扩展包目录的上一层，必须上溯才找得到。
    const up = findElectronPkgDir(EXTENSION_DIR);
    if (up) dirs.push(up);
    // 指定了就只看那个包（无效就是无效，不去别处找）；没指定才按顺序自动发现。
    return pickElectronPkgDir(pinned, dirs);
  }

  /** Electron 下载缓存目录（@electron/get 的默认位置；可用配置或 ELECTRON_CACHE 覆盖）。 */
  #electronCacheDir() {
    const configured = String(this.cfg?.electronCacheDir ?? '').trim();
    if (configured) return configured;
    if (process.env.ELECTRON_CACHE) return process.env.ELECTRON_CACHE;
    if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || '', 'electron', 'Cache');
    if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'electron');
    return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'electron');
  }

  /** 看下载缓存里最新的那个 zip 有多大 —— 主人要能看到「下到哪儿了」。 */
  #electronDownloadProgress() {
    const dir = this.#electronCacheDir();
    let best = null;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const sub = join(dir, entry.name);
        let items = [];
        try {
          items = entry.isDirectory() ? readdirSync(sub, { withFileTypes: true }) : [entry];
        } catch { continue; }
        for (const item of items) {
          if (!item.isFile() || !/\.zip$/i.test(item.name)) continue;
          const file = join(sub, item.name);
          try {
            const st = statSync(file);
            if (!best || st.mtimeMs > best.mtimeMs) best = { bytes: st.size, file, mtimeMs: st.mtimeMs };
          } catch { /* 读不到就跳过 */ }
        }
      }
    } catch { /* 还没有缓存目录 */ }
    return best;
  }

  /** 下载中：刷新进度，并判断是不是卡住了（长时间一点没长）。 */
  #updateElectronProgress() {
    const prog = this.#electronDownloadProgress();
    const bytes = prog ? prog.bytes : 0;
    if (bytes !== Number(this.#electronInstall.bytes || 0)) {
      this.#electronInstall = { ...this.#electronInstall, bytes, file: prog ? prog.file : '', updatedAt: this.now() };
    }
    const last = Number(this.#electronInstall.updatedAt || this.#electronInstall.at || 0);
    if (!last) return;
    const idle = this.now() - last;
    if (idle <= ELECTRON_DOWNLOAD_STALL_MS) return;
    const mins = Math.round(idle / 60000);
    this.#electronInstall = {
      ...this.#electronInstall,
      state: 'failed',
      at: this.now(),
      message: '下载 ' + mins + ' 分钟没有新进度（可能卡住了），已停止',
    };
    try { this.#electronInstallChild?.kill('SIGTERM'); } catch { /* 已经退出 */ }
    this.#electronInstallChild = null;
    this.#host?.log?.warn?.('Coo 农场：Electron 运行时下载长时间没有进展，已停止（冷却期后自动重试）', { minutes: mins });
  }

  /** 给主人看的下载进度文案。 */
  #electronInstallText() {
    const st = this.#electronInstall;
    const bytes = Number(st.bytes || 0);
    if (!bytes) return '进行中：正在连镜像，还没收到数据';
    const mb = (bytes / 1024 / 1024).toFixed(1);
    const idleSec = Math.max(0, Math.round((this.now() - Number(st.updatedAt || st.at || this.now())) / 1000));
    const stuck = idleSec >= 60 ? '（已经 ' + idleSec + ' 秒没有新进度）' : '';
    return '进行中：已下载 ' + mb + ' MB' + stuck;
  }

  /**
   * electron 包**下载解压**是否已完成（path.txt 是 install.js 结束才写的，dist 在解压一开始就出现）。
   *
   * 分工要分清：这里只回答「要不要再下载一次」，**不**回答「能不能启动图层」——
   * 能不能启动由 #electronCandidates 的 electronRuntimeComplete 说了算。
   * 两者混在一起会出事：解压刚结束、framework 符号链接还没落盘时，这里若判成「没装好」
   * 就会重跑一次 install.js，白白重复解压 100MB。
   */
  #electronBinaryReady(pkgDir) {
    try {
      return existsSync(join(pkgDir, 'path.txt')) && existsSync(join(pkgDir, 'dist'));
    } catch { return false; }
  }

  /**
   * electron@44 的 npm 包不再随安装下载二进制（包内没有 postinstall），必须显式跑它的 install.js。
   * 检测到「包装上了但二进制没有」时后台下载一次；下载完成后下一个 tick 自动启动图层。
   * 默认走国内镜像（GitHub Releases 直连在国内很慢）。
   */
  /** 失败后距下次自动重试还有几分钟（0 = 现在就可重试）。 */
  #electronRetryInMinutes() {
    if (this.#electronInstall.state !== 'failed') return 0;
    const since = this.#electronInstall.at ? this.now() - this.#electronInstall.at : Infinity;
    if (since >= ELECTRON_INSTALL_RETRY_MS) return 0;
    return Math.max(1, Math.ceil((ELECTRON_INSTALL_RETRY_MS - since) / 60000));
  }

  #ensureElectronRuntime(paths) {
    if (this.#electronInstall.state === 'running') {
      // 下载中：不重复下载，但每 tick 刷新进度，并判断是不是卡住了。
      this.#updateElectronProgress();
      return false;
    }
    // 下载失败后的冷却期：这段时间内不再重试（否则每个 tick 都会重下一次 100MB）。
    if (this.#electronRetryInMinutes() > 0) return false;
    const pkgDir = this.#electronPkgDir(paths);
    if (!pkgDir) return false;
    if (this.#electronBinaryReady(pkgDir)) {
      this.#electronInstall = { state: 'done', at: Date.now(), message: '' };
      return false;
    }
    if (this.#electronInstall.state === 'done') return false;
    const logFile = join(dirname(this.overlayFile()), 'electron-install.log');
    try { mkdirSync(dirname(logFile), { recursive: true }); } catch { }
    try {
      const child = spawn(process.execPath, [join(pkgDir, 'install.js')], {
        cwd: pkgDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ELECTRON_MIRROR: process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/' },
      });
      this.#electronInstallChild = child;
      this.#electronInstall = { state: 'running', at: this.now(), message: '正在下载 Electron 运行时（约 100MB）', bytes: 0, updatedAt: this.now(), file: '' };
      const write = (chunk) => { try { appendFileSync(logFile, String(chunk)); } catch { } };
      child.stdout?.on('data', write);
      child.stderr?.on('data', write);
      child.on('exit', (code) => {
        const ok = code === 0 && this.#electronBinaryReady(pkgDir);
        this.#electronInstallChild = null;
        // 停滞被主动停掉时状态已经是 failed，别把「没有进展」的原因覆盖成退出码。
        if (ok) {
          this.#electronInstall = { state: 'done', at: this.now(), message: '', bytes: 0, updatedAt: 0, file: '' };
        } else if (this.#electronInstall.state !== 'failed') {
          this.#electronInstall = { state: 'failed', at: this.now(), message: '下载失败（退出码 ' + code + '），日志：' + logFile };
        }
        this.#host?.log?.[ok ? 'info' : 'warn']?.('Coo 农场：Electron 运行时' + (ok ? '下载完成' : '下载失败'), { log: logFile });
        try { child.stdout?.unref?.(); child.stderr?.unref?.(); } catch { }
      });
      child.on('error', (err) => {
        this.#electronInstall = { state: 'failed', at: this.now(), message: msg(err) };
      });
      child.unref();
      this.#host?.log?.info?.('Coo 农场：正在下载 Electron 运行时（约 100MB，下完自动启动图层）', { log: logFile });
      return true;
    } catch (err) {
      this.#electronInstall = { state: 'failed', at: Date.now(), message: msg(err) };
      return false;
    }
  }

  #electronPidAlive() {
    try {
      const pidFile = join(this.dataDir, 'farm', 'electron.pid');
      if (!existsSync(pidFile)) return false;
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      if (!(pid > 0)) return false;
      process.kill(pid, 0);
      return true;
    } catch { return false; }
  }

  #startElectron(paths) {
    if (!this.#electronReady(paths)) return false;
    if (this.#electronPidAlive()) return true;
    const exe = this.#electronExe(paths);
    if (!exe) return false;
    try {
      const launcher = join(paths.electronDir, 'launch.js');
      const pidFile = join(this.dataDir, 'farm', 'electron.pid');
      const logFile = join(dirname(this.overlayFile()), 'electron.log');
      const child = spawn(process.execPath, [launcher, '--electron', exe, '--throttle', String(this.cfg?.throttle ?? 'off'), '--state-path', this.overlayFile(), '--assets-dir', paths.assetsDir, '--pid', pidFile, '--log', logFile], { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
      child.unref();
      this.#layerChild = child;
      this.#layerAt = Date.now();
      this.#electronLaunchAt = Date.now();
      this.#host?.log?.info?.('Coo 农场：已拉起 Electron overlay（等待就绪）', { electron: exe });
      return true;
    } catch (err) {
      this.#host?.log?.warn?.('Coo 农场：Electron overlay 没起来', { err: msg(err) });
      return false;
    }
  }

  #ensureLayers(reason) {
    if (!this.manageLayers || this.#flag('hideFarm')) { return; }
    // 桌面图层状态不写时（overlayEnabled 关）不启动图层：否则图层没有数据、
    // 运行目录也不会被创建，Electron 会崩溃并被巡检反复拉起（无限重启）。
    if (!this.#flag('overlayEnabled')) { return; }
    const paths = this.#homePath();
    const engine = this.#engine();
    const exe = this.#electronExe(paths);
    if (engine === 'electron' && !exe) {
      this.#host?.log?.warn?.('Coo 农场：选择 Electron 图层，但没有找到 electron.exe');
    }
    if (this.#electronReady(paths)) {
      if (this.#electronPidAlive()) { this.#electronEverReady = true; return; }
      // 冷启动窗口：Electron 就绪前 pid 文件还没落盘，此时重复拉起会开出多个图层。
      // 只有「还没成功起来过」才等宽限期；崩溃过后仍立即重启（保留自愈）。
      if (!this.#electronEverReady) {
        const since = this.#electronLaunchAt ? Date.now() - this.#electronLaunchAt : Infinity;
        if (since < ELECTRON_LAUNCH_GRACE_MS) return;
      }
      this.#startElectron(paths);
      return;
    }
    const downloading = this.#ensureElectronRuntime(paths);
    this.#host?.log?.warn?.('Coo 农场：没有可用的 Electron 运行时，桌面图层暂不启动' + (downloading ? '（已在后台下载约 100MB，下完自动启动）' : ''));
  }

  /** 第一次启用时自动做一次环境自检；有问题就让桌宠给主人发一条提示。 */
  async #runFirstEnvCheck() {
    if (!this.#state || this.#state.envCheckedAt) return;
    const check = this.#envCheck();
    this.#state.envCheckedAt = new Date(this.now()).toISOString();
    this.#state.envLastCheck = { ok: check.ok, engine: check.engine, message: check.message, at: this.#state.envCheckedAt };
    if (!check.ok) {
      const text = 'Coo 农场环境自检发现问题：\n' + check.message +
        '\n请把这个问题告诉主人：打开 Coopanion 设置 → 游戏配置 → 环境自检，按提示指定备用 Electron 或用托管 runtime。';
      try {
        this.#host?.pushEvent?.({
          type: 'cfarm.env',
          source: this.id,
          senderKey: 'cfarm.env',
          origin: 'internal',
          ts: new Date(this.now()).toISOString(),
          text,
          meta: { env: check },
        }, { deliver: true, trigger: 'debounce' });
      } catch (err) {
        this.#host?.log?.warn?.('Coo 农场：环境问题提醒没送出去', { err: msg(err) });
      }
    }
    try { await this.#save(); } catch { /* 下次启动再说 */ }
  }

  /** 游戏配置里的「环境自检」。 */
  #envCheck() {
    const paths = this.#homePath();
    const candidates = this.#electronCandidates(paths);
    const exe = candidates.find((r) => r.ok)?.path ?? null;
    const engine = this.#engine();
    const electronOk = Boolean(exe);
    const ok = electronOk;
    const lines = [
      '平台：' + process.platform + ' / Node ' + process.version,
      '图层引擎：' + engine,
      'Electron：' + (electronOk ? '✓ ' + exe : '✗ 缺少 Electron 运行时'),
      'Electron 运行时下载：' + (this.#electronInstall.state === 'running' ? this.#electronInstallText()
        : this.#electronInstall.state === 'done' ? '✓ 已完成'
          : this.#electronInstall.state === 'failed'
            ? ('✗ ' + this.#electronInstall.message + '，将在 ' + this.#electronRetryInMinutes() + ' 分钟后自动重试')
            : '未开始'),
    ];
    if (!electronOk) lines.push('没有找到可用的 Electron 运行时，桌面图层不会启动。扩展自带的 Electron 依赖在安装时按平台下载一次；若被安装流程跳过，可在「游戏配置 → 图层引擎」指定备用 Electron 路径。');
    return {
      ok,
      engine,
      platform: process.platform,
      node: process.version,
      electron: { ok: electronOk, path: exe },
      electronInstall: { ...this.#electronInstall },
      electronCandidates: candidates,
      message: lines.join('\n'),
      text: ok ? '环境自检通过：Electron 运行时可用' : '环境自检未通过：缺少 Electron 运行时',
    };
  }

  /**
   * 不再做周期巡检。
   * 旧版每 90 秒检查一次 weeds.pid，发现"不在"就重启整组图层 —— 结果把健康的
   * 背景层也一起杀掉，日志停在 snapshot 却没有任何 closed/CAUGHT（外部 Stop-Process）。
   * 现在：图层进程由 Electron 侧自己看护，World 只在启动时确保一次。
   */

  /** 背包/图层 -> World 的命令文件（UI 不能直接调工具，用文件当通道）。 */
  commandDir() {
    return join(dirname(this.overlayFile()), 'commands');
  }

  commandFile() {
    return join(this.commandDir(), 'pending.json');
  }

  async #drainCommands() {
    const dir = this.commandDir();
    let files = [];
    try { files = (await readdir(dir)).filter((f) => f.endsWith('.json')).sort(); } catch { return; }
    if (files.length === 0) return;
    const list = [];
    for (const name of files) {
      const file = join(dir, name);
      try {
        const raw = await readFile(file, 'utf8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) list.push(...parsed); else list.push(parsed);
      } catch { /* 写了一半的文件，跳过 */ }
      try { await unlink(file); } catch { /* 已经被删 */ }
    }
    if (list.length === 0) return;
    const cfg = this.#cfgAll();
    const done = [];
    for (const cmd of list) {
      try { done.push(await this.#applyCommand(cmd, cfg)); }
      catch (err) { done.push({ ok: false, text: msg(err) }); }
    }
    this.#state.lastMessage = done.map((d) => d.text).join('；');
    await this.#save().catch(() => {});
    for (const d of done) if (d.ok) this.#host?.log?.info?.('Coo 农场：' + d.text);
  }

  async #applyCommand(cmd, cfg) {
    const kind = String(cmd?.cmd ?? '');
    if (kind === 'sell') {
      const r = sell(this.#state, cfg, cmd.item, cmd.count);
      return { ok: true, text: '卖了 ' + r.count + ' 个' + (r.name ?? r.item) + '，+' + r.coins + ' 金币（余 ' + Math.floor(this.#state.coins) + '）' };
    }
    if (kind === 'buy') {
      const r = buy(this.#state, cmd.id, cmd.count);
      const boughtName = r.item?.name ?? r.seed?.name ?? r.spec?.name ?? String(cmd.id ?? '道具');
      return { ok: true, text: '买了' + boughtName + '×' + (r.count ?? 1) + '（-' + r.price + ' 金币），背包 ' + (r.left ?? 0) };
    }
    if (kind === 'placePending') {
      const uid = Number(cmd.uid);
      this.#state.pendingPlace = Number.isFinite(uid) ? uid : null;
      return { ok: true, text: this.#state.pendingPlace ? '点桌面上的草地放下家具' : '取消放置' };
    }
    if (kind === 'place') {
      const r = placeFurniture(this.#state, cmd.uid, cmd.x);
      return { ok: true, text: r.placed ? '把家具放到了 ' + Math.round(r.x * 100) + '%' : '家具收起来了' };
    }
    if (kind === 'placeItem') {
      const item = live.items?.[String(cmd.item ?? '')];
      if (!item || item.kind !== 'decor') throw new Error('不是装饰道具：' + String(cmd.item ?? ''));
      if (!item.sprite) throw new Error(item.name + ' 还没有摆放贴图。');
      const x = cmd.x === undefined || cmd.x === null ? 0.5 : Number(cmd.x);
      const r = placeDecoration(this.#state, item, x);
      return {
        ok: true,
        text: '把' + r.name + '放到了 ' + Math.round(r.x * 100) + '%' +
          (r.cleared ? '，清掉了 ' + r.cleared + ' 丛杂草' : ''),
      };
    }
    return { ok: false, text: '不认识的命令：' + kind };
  }

  /**
   * 老版本的 world id 是 `farm`，配置在 `worlds.farm` 段。改成 `coo-farm` 之后宿主按新 id 取段
   * （`world.ts` 的 `section()`），老设置（农田缩放、显示器、Electron 路径…）会全部退回默认值。
   * 这里把它们一次性搬过来。
   *
   * 只搬配置，**不动存档**：存档目录名 `data/farm/` 是本文件里硬编码的子目录名，与 world id 无关。
   * 用标记文件保证只迁一次 —— 否则用户把某项改回默认值后，会被老段的值又覆盖回去。
   */
  #migrateLegacyWorldConfig() {
    if (this.id !== 'coo-farm') return;
    const marker = join(this.dataDir, 'farm', '.id-migrated-from-farm');
    if (existsSync(marker)) return;
    const file = join(this.botDir, 'config.json');
    // 还没有部署配置就没有老段可迁：静默返回，别当故障报（单测/预装环境都是这种形态）。
    if (!existsSync(file)) return;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      const legacy = raw?.worlds?.farm;
      if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
        const patch = {};
        for (const [key, value] of Object.entries(legacy)) {
          if (key === 'enabled') continue;   // 启用开关归宿主管，不替用户改
          if (!(key in DEFAULTS)) continue;  // 老段里的未知键不带过去
          patch[key] = value;
        }
        if (Object.keys(patch).length) {
          this.persistConfig?.(patch);
          this.#host?.log?.info?.('Coo 农场：老 worlds.farm 配置已迁到 worlds.coo-farm', { keys: Object.keys(patch).join(',') });
        }
      }
      mkdirSync(join(this.dataDir, 'farm'), { recursive: true });
      writeFileSync(marker, new Date().toISOString(), 'utf8');
    } catch (err) {
      this.#host?.log?.warn?.('Coo 农场：老配置迁移没成功（设置会退回默认值）', { err: msg(err) });
    }
  }

  // ------------------------------------------------------------------ 生命周期
  async start(host) {
    if (this.#started) return;
    this.#host = host;
    try {
      this.#migrateLegacyWorldConfig();
      this.#prepareInstallHome();
      if (this.#homeChanged) {
        if (this.#previousHome) await this.#stopLayers('安装路径迁移', this.#previousHome);
        await this.#stopLayers('安装路径迁移');
      }
      this.#catalog = this.#createCatalog();
      try {
        this.#catalog.load();
      } catch (err) {
        host?.log?.warn?.('Coo 农场：自定义目录读不出来，先用默认作物/杂草', { err: msg(err) });
      }
      this.#state = await this.#loadOrInit();
      this.#pruneRemovedCrops();
      this.#pruneOrphanItems();
      this.#state.current = null;
      this.#state.standingAt = null;
      // 老存档的 drySince 是按"游戏分钟"存的，换成按"累计游戏日"之后要清一次，免得永远不枯萎
      if (!Number.isFinite(this.#state.elapsedDays) || this.#state.elapsedDays === 0) {
        this.#state.elapsedDays = 0;
        for (const plot of this.#state.plots) plot.drySince = null;
      }
      const cfg = this.#cfgAll();
      this.#applyWeather(cfg, this.now());
      // 启动阶段的任何异常都不能往外抛：World 起不来会连带整个 App 起不来（桌宠一起消失）。
      try {
        // 历史数据里可能混着'花'或没有 type/kind，统一成当前杂草目录
        normalizeWeeds(this.#state);
        this.#state.animals = normalizeAnimalState(this.#state.animals);
        if (!(this.#state.nextAnimalId > 0)) this.#state.nextAnimalId = 1;
        const size = applyFarmSize(this.#state, cfg, () => Math.random());
        if (size.changed) {
          host?.log?.info?.('Coo 农场：' + (this.#state.lastMessage || '农田大小调整'), {
            from: size.oldCells, to: size.newCells, removed: size.removed, refunded: size.refunded,
            weedsRemoved: size.weedsRemoved, weedsAdded: size.weedsAdded,
          });
        }
        seedWeeds(this.#state, cfg, () => Math.random());
        const init = advance(this.#state, this.now(), cfg, () => 0);
        if (init.cappedDays > 0) {
          host?.log?.info?.('Coo 农场：离线/睡眠的时间已截断', {
            skippedGameDays: init.cappedDays,
            maxStepDays: cfg.maxStepDays,
            realMinutesPerDay: cfg.realMinutesPerDay,
          });
        }
        await this.#runStateActions();
        await this.#save();
      } catch (err) {
        host?.log?.error?.('Coo 农场：启动初始化失败（已忽略，继续用空田跑）', { err: msg(err) });
      }
      this.#started = true;
      this.#firstTick = true;
      this.#schedule();
      this.#cmdTimer = setInterval(() => { void this.#drainCommands(); }, 1000);
      if (this.persistConfig && this.cfg?.farmMode === undefined) {
        try { this.persistConfig({ farmMode: 'merge' }); this.cfg.farmMode = 'merge'; } catch { /* 默认仍是 merge */ }
      }
      if (this.persistConfig && this.cfg?.throttle === undefined) {
        try { this.persistConfig({ throttle: 'off' }); this.cfg.throttle = 'off'; } catch { /* 默认仍是 off */ }
      }
      this.#hidden = this.#flag('hideFarm');
      this.#layerEngineKey = this.#engine() + '|' + String(this.cfg?.electronPath ?? '') + '|' + String(this.cfg?.throttle ?? 'off');
      if (!this.#hidden) { try { this.#ensureLayers(); } catch { /* 忽略 */ } }
      this.#envCheckPending = Boolean(this.#host?.pushEvent);
      // 不做周期巡检：巡检会触发"杀掉再起"，和正在启动的进程互相打断（这就是之前反复缺层的原因）
      if (typeof this.#cmdTimer?.unref === 'function') this.#cmdTimer.unref();
      const s = summary(this.#state, cfg);
      host?.log?.info?.('Coo 农场已就绪', {
        day: s.day,
        clock: s.clock,
        plants: s.planted,
        bag: s.bagTotal,
        drops: s.drops,
        tickIntervalMs: this.#tickMs(),
        stateFile: this.stateFile(),
        overlayFile: this.#flag('overlayEnabled') ? this.overlayFile() : '(关闭)',
      });
    } catch (err) {
      this.#started = false;
      this.#state = null;
      this.#host = null;
      throw err;
    }
  }

  async stop() {
    if (!this.#started && !this.#timer) return;
    this.#started = false;
    if (this.#timer) {
      this.clearTimeoutImpl(this.#timer);
      this.#timer = null;
    }
    await this.#queue;
    await this.#save();
    // 桌宠 App 退出 / 禁用 Coo 农场时，图层也跟着退（正常退出的快路径；
    // 崩溃退出时靠 Electron 图层自身退出）
    await this.#stopLayers('World 停止').catch(() => {});
    this.#state = null;
    this.#host = null;
  }
}

/** 原子写：先写 .tmp 再 rename，图层那边永远读不到半截文件。 */
export async function writeJsonAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
  try {
    await rename(tmp, file);
  } catch (err) {
    try { await unlink(tmp); } catch { /* 清不掉就算了 */ }
    throw err;
  }
}

export { advance, CROPS, ROTATION, STATE_VERSION, X_MIN, X_MAX, clockText, clamp01, cropOf, isRipe, moistureFactor, overlayView, summary, water, harvest, plant, stand, collect };
