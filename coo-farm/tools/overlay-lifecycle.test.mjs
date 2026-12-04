/**
 * 桌面图层生命周期的行为回归测试（不装进 Coopanion 也能跑）。
 * 用法：node tools/overlay-lifecycle.test.mjs
 *
 * 覆盖本轮修的 5 个缺陷：
 *   H1 日志目录不存在不再崩溃（overlay-electron/main.js 先建目录 + 给 logStream 挂 error 监听）
 *   H2 冷启动宽限期内不重复拉起图层（world.js 的 ELECTRON_LAUNCH_GRACE_MS）
 *   H3 overlayEnabled=false 时不启动图层（world.js #ensureLayers 开头）
 *   M1 图层状态文件路径一致（--state-path 必须是 overlayFile()）
 *   M2 停止图层后进程确实退出（world.js #stopLayers 轮询等进程消失）
 *   M3 停止桌面图层时清理掉**全部**残留的 Electron 图层进程（world.js #overlayPids）
 *   M4 Electron 运行时下载失败后有冷却期，不会每个 tick 重下一次约 100MB
 *   M7 Electron 运行时没解压完整时不拉起图层（framework 符号链接链必须完整）
 *   M8 图层 Electron 用独立的 userData 目录（不和别的 Electron 应用抢单实例锁）
 *   M9 作物头顶的水滴只给缺水的作物，且阈值只有后端一处（图层只读 thirsty，不再各判各的）
 *   M10 指定的 electron 包目录是排他的（无效就不去别处自动发现，免得静默下 100MB）
 *
 * 手法：把 cfg.electronPath 指到一个「假 electron」可执行文件上，接管整条
 * 启动链路（world → launch.js → 假 electron），假 electron 把收到的 argv 记到文件里供断言。
 * 真实 Electron / 真实安装目录 / 真实数据库一概不碰。
 */
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, mkdtempSync, chmodSync, copyFileSync, rmSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';

import { FarmWorld } from '../src/index.js';
import { electronRuntimeComplete, findElectronPkgDir, pickElectronPkgDir } from '../src/world.js';
import { DRY_BELOW, advance, newState, overlayView } from '../src/farm.js';

/** 仓库根目录（overlay-electron/main.js、launch.js 的真身都在这）。 */
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
/** 扩展包目录。 */
const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));
const OVERLAY_SRC = join(REPO_ROOT, 'overlay-electron');

// 仓库布局不对就直接报错，别让后面的断言变成看不懂的失败
for (const f of [join(PACKAGE_DIR, 'src', 'world.js'), join(OVERLAY_SRC, 'main.js'), join(OVERLAY_SRC, 'launch.js')]) {
  if (!existsSync(f)) {
    console.error('找不到 ' + f + '：仓库布局不对？');
    process.exit(2);
  }
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok, detail });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail ? '  —  ' + detail : ''));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
async function waitFor(fn, timeoutMs = 5000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

/** 假 electron：把 argv 记进记录文件；行为由环境变量控制。 */
const FAKE_ELECTRON_SRC = [
  '#!/usr/bin/env node',
  "'use strict';",
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  'const argv = process.argv.slice(2);',
  'function argOf(name) {',
  "  const i = argv.indexOf('--' + name);",
  "  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : '';",
  '}',
  "const record = process.env.FAKE_ELECTRON_RECORD || '';",
  'if (record) {',
  "  try { fs.appendFileSync(record, JSON.stringify({ pid: process.pid, argv: argv }) + '\\n'); } catch (e) { /* 忽略 */ }",
  '}',
  'const exitCode = Number(process.env.FAKE_ELECTRON_EXIT_CODE || 0);',
  'if (exitCode) { process.exit(exitCode); }',
  "const delay = Number(process.env.FAKE_ELECTRON_DELAY_MS || 0);",
  "const keepAlive = process.env.FAKE_ELECTRON_KEEP_ALIVE !== '0';",
  "const noPid = process.env.FAKE_ELECTRON_NO_PID === '1';",
  'function writePid() {',
  '  if (noPid) return;',
  "  const pidPath = argOf('pid');",
  '  if (!pidPath) return;',
  '  try {',
  '    fs.mkdirSync(path.dirname(pidPath), { recursive: true });',
  '    fs.writeFileSync(pidPath, String(process.pid));',
  '  } catch (e) { /* 忽略 */ }',
  '}',
  "process.on('SIGTERM', () => {",
  "  const pidPath = argOf('pid');",
  '  if (pidPath) { try { if (fs.readFileSync(pidPath, \'utf8\').trim() === String(process.pid)) fs.unlinkSync(pidPath); } catch (e) { /* 忽略 */ } }',
  '  process.exit(0);',
  '});',
  'function boot() {',
  '  writePid();',
  '  if (keepAlive) setInterval(() => {}, 1000);',
  '}',
  'if (delay > 0) setTimeout(boot, delay); else boot();',
  '',
].join('\n');

/** 最小 electron 桩：只提供 overlay-electron/main.js 启动期用到的 API。 */
const ELECTRON_STUB_SRC = [
  "'use strict';",
  "const fs = require('node:fs');",
  "// 记录 app 的关键调用（设置 userData / 申请单实例锁），供断言检查调用顺序",
  "const CALLS_FILE = process.env.ELECTRON_STUB_CALLS || '';",
  'function record(name, extra) {',
  "  if (!CALLS_FILE) return;",
  "  try { fs.appendFileSync(CALLS_FILE, JSON.stringify(Object.assign({ name }, extra || {})) + '\\n'); } catch { }",
  '}',
  'const app = {',
  '  commandLine: { appendSwitch() {} },',
  "  requestSingleInstanceLock: () => { record('requestSingleInstanceLock'); return true; },",
  "  setPath(pathName, value) { record('setPath', { pathName, value }); },",
  '  on() {},',
  '  whenReady: () => Promise.resolve(),',
  '  quit() { process.exit(0); },',
  '  dock: { hide() {} },',
  '  setActivationPolicy() {},',
  '};',
  'class BrowserWindow {',
  '  constructor() {',
  '    this.webContents = { send() {}, setBackgroundThrottling() {} };',
  '    this._bounds = { x: 0, y: 0, width: 100, height: 100 };',
  '  }',
  '  setAlwaysOnTop() {}',
  '  setIgnoreMouseEvents() {}',
  '  loadFile() {}',
  '  once() {}',
  '  on() {}',
  '  showInactive() {}',
  '  getBounds() { return this._bounds; }',
  '  setBounds(b) { this._bounds = b; }',
  '  isDestroyed() { return false; }',
  '  destroy() {}',
  '}',
  "const display = { id: '0', label: 'Fake', primary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } };",
  'const screen = { getPrimaryDisplay: () => display, getAllDisplays: () => [display], on() {} };',
  'module.exports = { app, BrowserWindow, screen };',
  '',
].join('\n');

// ---------------------------------------------------------------- 脚手架
const tmpRoot = mkdtempSync(join(tmpdir(), 'farm-overlay-lifecycle-'));

/** 扩展包「自带 home」：launch.js / main.js 用仓库里的真身，素材目录留空即可。 */
const BUNDLE = join(tmpRoot, 'bundle');
mkdirSync(join(BUNDLE, 'overlay-electron'), { recursive: true });
mkdirSync(join(BUNDLE, 'assets', 'sprites'), { recursive: true });
copyFileSync(join(OVERLAY_SRC, 'launch.js'), join(BUNDLE, 'overlay-electron', 'launch.js'));
copyFileSync(join(OVERLAY_SRC, 'main.js'), join(BUNDLE, 'overlay-electron', 'main.js'));

/** 假 electron 可执行文件。 */
const FAKE_ELECTRON = join(tmpRoot, 'fake-electron');
writeFileSync(FAKE_ELECTRON, FAKE_ELECTRON_SRC, 'utf8');
chmodSync(FAKE_ELECTRON, 0o755);

const strayPids = new Set();

function resetFakeEnv(record, opts = {}) {
  process.env.FAKE_ELECTRON_RECORD = record;
  process.env.FAKE_ELECTRON_DELAY_MS = String(opts.delayMs ?? 0);
  process.env.FAKE_ELECTRON_EXIT_CODE = String(opts.exitCode ?? 0);
  process.env.FAKE_ELECTRON_KEEP_ALIVE = opts.keepAlive === false ? '0' : '1';
  if (opts.noPid) process.env.FAKE_ELECTRON_NO_PID = '1';
  else delete process.env.FAKE_ELECTRON_NO_PID;
}

function readRecords(record) {
  if (!existsSync(record)) return [];
  return readFileSync(record, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function argOf(argv, name) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : '';
}

function makeHost(logs) {
  return {
    pushEvent: async () => ({}),
    store: { range: () => [], latestCursor: () => 0 },
    modelFacts: {},
    log: {
      info: (t, m) => logs.push(['info', t, m]),
      warn: (t, m) => logs.push(['warn', t, m]),
      error: (t, m) => logs.push(['error', t, m]),
      debug: (t, m) => logs.push(['debug', t, m]),
    },
  };
}

/** 一个 world 用例的临时环境：dataDir / 安装目录 home / 状态文件 / 记录文件。 */
function setupCase(name) {
  const dir = join(tmpRoot, name);
  const dataDir = join(dir, 'data');
  const home = join(dataDir, 'coo-farm');
  mkdirSync(dataDir, { recursive: true });
  return {
    dir,
    dataDir,
    home,
    overlayState: join(dir, 'overlay-state.json'),
    record: join(dir, 'fake-electron.jsonl'),
    pidFile: join(dataDir, 'farm', 'electron.pid'),
  };
}

function baseCfg(c, extra = {}) {
  return {
    farmMode: 'merge',
    overlayEnabled: true,
    overlayStatePath: c.overlayState,
    installPath: c.home,
    electronPath: FAKE_ELECTRON,
    overlayEngine: 'electron',
    throttle: 'off',
    tickIntervalMs: 1000,
    screenWidth: 2048,
    pointsPerDay: 288,
    maxPlants: 8,
    startCoins: 500,
    realMinutesPerDay: 0.02,
    ...extra,
  };
}

function makeWorld(cfg, c, logs, nowFn) {
  return new FarmWorld({
    cfg,
    dataDir: c.dataDir,
    botDir: c.dataDir,
    packageDir: BUNDLE,
    now: nowFn || (() => Date.now()),
    random: () => 0.5,
    manageLayers: true,
  });
}

async function stopWorld(world) {
  try { await world.stop(); } catch { /* 忽略 */ }
}

function killStrays() {
  for (const pid of strayPids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* 已经没了 */ }
  }
  strayPids.clear();
}

/**
 * 按 world.js #overlayPids 的判据自己枚举一遍：命令行里带本扩展图层 main.js 的进程。
 * 测试用来独立核对「stop() 之后一个都不剩」，不依赖 world 内部实现。
 */
function psOverlayPids(needles) {
  const hits = [];
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', timeout: 10000 });
    for (const line of String(out || '').split('\n')) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (!m) continue;
      if (needles.some((n) => m[2].includes(n))) hits.push(Number(m[1]));
    }
  } catch { /* 枚举不了就当没查到 */ }
  return hits;
}

/** 图层 main.js 的命令行特征串：未解析路径 + realpath（mac 的 /var → /private/var）。 */
function overlayNeedles(home) {
  const dir = join(home, 'overlay-electron');
  const out = [join(dir, 'main.js')];
  try { out.push(join(realpathSync(dir), 'main.js')); } catch { /* 目录没了就只用原路径 */ }
  return out;
}

// ---------------------------------------------------------------- H1
/**
 * H1：日志目录不存在时图层进程不能崩。
 * main.js 现在先 mkdirSync 再开流，并给 logStream 挂 error 监听。
 * 用 electron 桩跑真实的 main.js（副本），断言进程不退出、日志文件被创建。
 */
async function testH1() {
  const dir = join(tmpRoot, 'h1');
  const appDir = join(dir, 'overlay-electron');
  mkdirSync(join(appDir, 'node_modules', 'electron'), { recursive: true });
  copyFileSync(join(OVERLAY_SRC, 'main.js'), join(appDir, 'main.js'));
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'overlay-electron-test', version: '0.0.0', main: 'main.js', type: 'commonjs' }), 'utf8');
  writeFileSync(join(appDir, 'node_modules', 'electron', 'package.json'), JSON.stringify({ name: 'electron', version: '0.0.0', main: 'index.js' }), 'utf8');
  writeFileSync(join(appDir, 'node_modules', 'electron', 'index.js'), ELECTRON_STUB_SRC, 'utf8');

  // 日志目录不存在：修复前 createWriteStream 打开失败 → 未捕获异常 → 整个进程崩
  const logPath = join(dir, 'runtime', 'not', 'created', 'yet', 'electron.log');
  const child = spawn(process.execPath, [
    join(appDir, 'main.js'),
    '--log', logPath,
    '--pid', join(dir, 'electron.pid'),
    '--state-path', join(dir, 'state.json'),
    '--assets-dir', join(dir, 'assets'),
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  let stdout = '';
  let exited = null;
  child.stdout.on('data', (d) => { stdout += String(d); });
  child.stderr.on('data', (d) => { stderr += String(d); });
  child.on('exit', (code, signal) => { exited = { code, signal }; });

  await sleep(1500);

  check('H1 日志目录不存在时图层进程不崩溃', exited === null,
    exited ? ('进程已退出 code=' + exited.code + ' signal=' + exited.signal + ' stderr=' + stderr.slice(0, 200)) : '进程仍在运行');
  check('H1 日志目录被自动创建', existsSync(join(dir, 'runtime', 'not', 'created', 'yet')), join(dir, 'runtime'));
  check('H1 日志文件最终被创建', existsSync(logPath), logPath);
  const logText = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
  check('H1 日志里写进了内容', logText.includes('[electron]'), logText.slice(0, 120) || '(空)');
  check('H1 没有未捕获异常', !/Unhandled 'error' event|Unhandled error/.test(stderr), stderr.slice(0, 200) || '(无 stderr)');

  try { child.kill('SIGKILL'); } catch { /* 已经退出 */ }
  await sleep(100);
}

/**
 * H1 续：日志流开不了时（路径是个目录）必须有 error 监听兜住，
 * 否则异步的 'error' 事件会变成未捕获异常把图层进程带走。
 */
async function testH1b() {
  const dir = join(tmpRoot, 'h1b');
  const appDir = join(dir, 'overlay-electron');
  mkdirSync(join(appDir, 'node_modules', 'electron'), { recursive: true });
  copyFileSync(join(OVERLAY_SRC, 'main.js'), join(appDir, 'main.js'));
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'overlay-electron-test', version: '0.0.0', main: 'main.js', type: 'commonjs' }), 'utf8');
  writeFileSync(join(appDir, 'node_modules', 'electron', 'package.json'), JSON.stringify({ name: 'electron', version: '0.0.0', main: 'index.js' }), 'utf8');
  writeFileSync(join(appDir, 'node_modules', 'electron', 'index.js'), ELECTRON_STUB_SRC, 'utf8');

  // 日志路径是个目录 → createWriteStream 必然打开失败
  const logPath = join(dir, 'electron.log');
  mkdirSync(logPath, { recursive: true });
  const child = spawn(process.execPath, [
    join(appDir, 'main.js'),
    '--log', logPath,
    '--pid', join(dir, 'electron.pid'),
    '--state-path', join(dir, 'state.json'),
    '--assets-dir', join(dir, 'assets'),
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  let exited = null;
  child.stderr.on('data', (d) => { stderr += String(d); });
  child.on('exit', (code, signal) => { exited = { code, signal }; });

  await sleep(1500);

  check('H1 日志流打开失败时进程不崩溃（有 error 监听）', exited === null,
    exited ? ('进程已退出 code=' + exited.code + ' stderr=' + stderr.slice(0, 200)) : '进程仍在运行');
  check('H1 日志流打开失败时没有未捕获异常', !/Unhandled 'error' event|Unhandled error/.test(stderr), stderr.slice(0, 200) || '(无 stderr)');

  try { child.kill('SIGKILL'); } catch { /* 已经退出 */ }
  await sleep(100);
}

// ---------------------------------------------------------------- H2
/**
 * H2：冷启动宽限期。假 electron 延迟 3 秒才写 pid 文件，
 * world 持续跑 9 秒，图层只能被拉起 1 次（修复前每次巡检都会重复拉起）。
 */
async function testH2() {
  const c = setupCase('h2');
  const logs = [];
  resetFakeEnv(c.record, { delayMs: 3000 });
  const world = makeWorld(baseCfg(c), c, logs);
  try {
    await world.start(makeHost(logs));
    await sleep(9000);
    const recs = readRecords(c.record);
    check('H2 冷启动宽限期内图层只被拉起 1 次', recs.length === 1, '拉起 ' + recs.length + ' 次');
    check('H2 假 electron 最终就绪（pid 文件已落盘）', existsSync(c.pidFile), c.pidFile);
    // 记录里可能有多个（修复前会重复拉起）：全部登记，收尾时统一清掉
    for (const r of recs) strayPids.add(r.pid);
  } finally {
    await stopWorld(world);
    killStrays();
  }
}

// ---------------------------------------------------------------- H3
/** H3：overlayEnabled=false 时一个图层进程都不许起。 */
async function testH3() {
  const c = setupCase('h3');
  const logs = [];
  resetFakeEnv(c.record, { delayMs: 0 });
  const world = makeWorld(baseCfg(c, { overlayEnabled: false }), c, logs);
  try {
    await world.start(makeHost(logs));
    await sleep(8000);
    const recs = readRecords(c.record);
    check('H3 overlayEnabled=false 时不拉起图层', recs.length === 0, '拉起 ' + recs.length + ' 次');
    check('H3 overlayEnabled=false 时没有写 electron.pid', !existsSync(c.pidFile), c.pidFile);
    for (const r of recs) strayPids.add(r.pid);
  } finally {
    await stopWorld(world);
    killStrays();
  }
}

// ---------------------------------------------------------------- M1
/**
 * M1：图层拿到的 --state-path 必须和 World 的 overlayFile() 一致。
 * cfg.overlayStatePath 有值 → 用它；没值 → <安装目录>/overlay/runtime/state.json。
 */
async function testM1() {
  // 情形一：配置了 overlayStatePath
  const c1 = setupCase('m1-custom');
  const logs1 = [];
  resetFakeEnv(c1.record, { delayMs: 0 });
  const world1 = makeWorld(baseCfg(c1), c1, logs1);
  try {
    await world1.start(makeHost(logs1));
    await waitFor(() => readRecords(c1.record).length > 0, 5000);
    const recs = readRecords(c1.record);
    const got = recs[0] ? argOf(recs[0].argv, 'state-path') : '';
    check('M1 配了 overlayStatePath 时 --state-path 就是它', got === c1.overlayState, '拿到 ' + JSON.stringify(got) + '，期望 ' + JSON.stringify(c1.overlayState));
    check('M1 没有回落到安装目录的默认状态文件', got !== join(c1.home, 'overlay', 'runtime', 'state.json'), got);
    for (const r of recs) strayPids.add(r.pid);
  } finally {
    await stopWorld(world1);
    killStrays();
  }

  // 情形二：没配 overlayStatePath → 用安装目录下的默认位置
  const c2 = setupCase('m1-default');
  const logs2 = [];
  resetFakeEnv(c2.record, { delayMs: 0 });
  const cfg2 = baseCfg(c2);
  delete cfg2.overlayStatePath;
  const world2 = makeWorld(cfg2, c2, logs2);
  try {
    await world2.start(makeHost(logs2));
    await waitFor(() => readRecords(c2.record).length > 0, 5000);
    const recs = readRecords(c2.record);
    const got = recs[0] ? argOf(recs[0].argv, 'state-path') : '';
    check('M1 没配 overlayStatePath 时 --state-path 是安装目录默认位置', got === join(c2.home, 'overlay', 'runtime', 'state.json'), '拿到 ' + JSON.stringify(got));
    for (const r of recs) strayPids.add(r.pid);
  } finally {
    await stopWorld(world2);
    killStrays();
  }
}

// ---------------------------------------------------------------- M2
/** M2：world.stop() 返回后，图层进程必须真的没了。 */
async function testM2() {
  const c = setupCase('m2');
  const logs = [];
  resetFakeEnv(c.record, { delayMs: 0 });
  const world = makeWorld(baseCfg(c), c, logs);
  try {
    await world.start(makeHost(logs));
    const got = await waitFor(() => existsSync(c.pidFile), 6000);
    check('M2 图层进程已就绪（pid 文件存在）', got, c.pidFile);
    const pid = got ? Number(readFileSync(c.pidFile, 'utf8').trim()) : 0;
    check('M2 停止前图层进程活着', pid > 0 && alive(pid), 'pid=' + pid);
    const t0 = Date.now();
    await world.stop();
    const cost = Date.now() - t0;
    check('M2 stop() 返回后图层进程已退出', !(pid > 0 && alive(pid)), 'pid=' + pid + ' 仍在=' + alive(pid));
    check('M2 stop() 等到了进程退出（没有立刻返回）', cost >= 100, 'stop 用了 ' + cost + 'ms');
    check('M2 stop() 后 pid 文件被清掉', !existsSync(c.pidFile), c.pidFile);
    if (pid > 0) strayPids.add(pid);
  } finally {
    await stopWorld(world);
    killStrays();
  }
}

// ---------------------------------------------------------------- M3
/**
 * M3：停止桌面图层时要清理掉**全部**残留的 Electron 图层进程，不只是 pid 文件里那一个。
 *
 * 真实缺陷：Electron 每次启动都覆写同一个 data/farm/electron.pid，历史上被重复拉起
 * 而残留的其它图层实例没有各自的 pid 记录 —— 只按 pid 文件停会漏掉它们，窗口留在
 * 桌面上、还占着 Electron 的 single instance lock。
 *
 * 构造残留：先让 world 正常拉起 1 个图层实例，再用**同一个 home 下的 launch.js**
 * （同一条启动链路、同一个 main.js、同一个 pid 文件）额外拉起 2 个实例 —— 与历史上
 * 「重复拉起」完全同构。pid 文件最终只记录其中 1 个，另外 2 个就是「无记录残留」。
 *
 * 断言：world.stop() 返回后，3 个实例的 pid 全部不存在；再按 #overlayPids 的判据
 * 独立枚举一遍，也一个都不剩。
 */
async function testM3() {
  const c = setupCase('m3');
  const logs = [];
  resetFakeEnv(c.record, { delayMs: 0 });
  const world = makeWorld(baseCfg(c), c, logs);
  try {
    await world.start(makeHost(logs));
    const ready = await waitFor(() => existsSync(c.pidFile), 6000);
    check('M3 第一个图层实例已就绪（pid 文件存在）', ready, c.pidFile);

    // 重复拉起：和 world 走同一条链路（home 下的 launch.js → 假 electron），
    // 传同一个 pid 文件 —— 每次启动都会覆写它，历史残留就是这么来的。
    const launcher = join(c.home, 'overlay-electron', 'launch.js');
    const assetsDir = join(c.home, 'assets', 'sprites');
    const logFile = join(dirname(c.overlayState), 'electron.log');
    for (let i = 0; i < 2; i += 1) {
      const child = spawn(process.execPath, [
        launcher,
        '--electron', FAKE_ELECTRON,
        '--throttle', 'off',
        '--state-path', c.overlayState,
        '--assets-dir', assetsDir,
        '--pid', c.pidFile,
        '--log', logFile,
      ], { detached: true, stdio: 'ignore' });
      child.unref();
    }

    const all = await waitFor(() => readRecords(c.record).length >= 3, 10000);
    const recs = readRecords(c.record);
    check('M3 造出了 3 个图层实例', all && recs.length >= 3, '记录了 ' + recs.length + ' 个');
    const pids = recs.map((r) => r.pid).filter((p) => p > 0);
    for (const pid of pids) strayPids.add(pid);

    // pid 文件只记得住 1 个 pid → 另外那些就是「pid 文件里没有的残留」
    const filePid = existsSync(c.pidFile) ? Number(readFileSync(c.pidFile, 'utf8').trim()) : 0;
    const orphans = pids.filter((p) => p !== filePid);
    check('M3 pid 文件只记录 1 个实例（其余是无记录残留）', filePid > 0 && pids.length >= 3 && orphans.length >= 2,
      'pid 文件=' + filePid + ' 全部=' + JSON.stringify(pids) + ' 无记录残留=' + JSON.stringify(orphans));

    // 让枚举用的 ps 变慢：若 #overlayPids 还是同步执行，stop() 会把事件循环卡住，
    // 期间心跳不会走动（断言会红）；改成异步后心跳持续推进（断言绿）。
    const fakeBin = join(tmpRoot, 'bin');
    mkdirSync(fakeBin, { recursive: true });
    const slowPs = join(fakeBin, 'ps');
    // 标记路径与忙等时长**内插**进脚本，不走环境变量：慢命令要真的慢 1.5s，
    // 否则「同步实现会冻结事件循环」这条判据根本测不出差别。
    const markerFile = join(c.dir, 'ps-marker.txt');
    const psDelayMs = 1500;
    writeFileSync(slowPs, [
      '#!/usr/bin/env node',
      "'use strict';",
      "const { spawnSync } = require('node:child_process');",
      "const fs = require('node:fs');",
      'const marker = ' + JSON.stringify(markerFile) + ';',
      'const delay = ' + psDelayMs + ';',
      // 带 pid：测试据此判断「枚举还在后台跑」（进程活着）还是「已同步跑完」（进程已退出）
      "if (marker) { try { fs.writeFileSync(marker, 'start:' + process.pid); } catch {} }",
      'const end = Date.now() + delay;',
      'while (Date.now() < end) { /* 忙等，模拟慢命令 */ }',
      "if (marker) { try { fs.writeFileSync(marker, 'end:' + process.pid); } catch {} }",
      "const r = spawnSync('/bin/ps', process.argv.slice(2), { encoding: 'utf8' });",
      '// 必须同步写 fd 1：pipe 模式下 process.stdout.write 是异步的，紧接着 exit 会丢掉未 flush 的数据（截断在 64KB）。',
      'try { fs.writeSync(1, r.stdout || \'\'); } catch {}',
      'process.exit(r.status ?? 0);',
    ].join('\n'), 'utf8');
    chmodSync(slowPs, 0o755);
    const origPath = process.env.PATH || '';
    process.env.PATH = fakeBin + ':' + origPath;
    let beats = 0;
    let maxLag = 0;          // 事件循环被冻结的最长时长（同步实现会≈ps 的耗时）
    let lastBeat = Date.now();
    const heartbeat = setInterval(() => {
      const now = Date.now();
      const lag = now - lastBeat - 5;
      if (lag > maxLag) maxLag = lag;
      lastBeat = now;
      beats += 1;
    }, 5);
    const stopStart = Date.now();
    lastBeat = stopStart;    // 只统计 stop() 期间的冻结，前面造残留进程的耗时不算
    maxLag = 0;
    const stopPromise = world.stop();
    // stop() 调用本身若同步执行 ps，会把调用方卡住整整一个 ps 的耗时（约 1.5s）。
    const syncBlockMs = Date.now() - stopStart;
    await sleep(200);
    const beatsDuring = beats;
    // 等假 ps 真正跑起来（它启动后第一件事就是写 start:<pid>，随后忙等 1.5s）。
    // 不能「固定 sleep 之后读一次」：假 ps 是 node 脚本，冷启动可能比 sleep 还久，
    // 那种读法两种实现都拿到「文件还不存在」，等于没判别力。
    // 读到 pid 后看它**是否还活着**：异步版 → 还在忙等（活着）；同步版 → 早已跑完（已退出）。
    let psPid = 0;
    const markerDeadline = Date.now() + 8000;
    while (Date.now() < markerDeadline) {
      if (existsSync(markerFile)) {
        const m = /^(?:start|end):(\d+)$/.exec(readFileSync(markerFile, 'utf8').trim());
        if (m) { psPid = Number(m[1]); break; }
      }
      await sleep(20);
    }
    const psStillRunning = psPid > 0 && alive(psPid);
    await stopPromise;
    const stopMs = Date.now() - stopStart;
    clearInterval(heartbeat);
    process.env.PATH = origPath;
    check('M3 stop() 调用没有同步阻塞（进程枚举已异步化）', syncBlockMs < 200,
      '同步阻塞=' + syncBlockMs + 'ms（同步实现会卡满 ps 的耗时）');
    check('M3 stop() 期间事件循环仍在推进', beatsDuring > 0,
      '心跳=' + beatsDuring + ' stop 总耗时=' + stopMs + 'ms');
    // 判据 2：同步实现下 ps 的忙等会把事件循环**冻结**整整一个 ps 的耗时。这个冻结发生在
    // stop() 的微任务里（stop() 调用本身照样立即返回），所以上面的 syncBlockMs 测不到它，
    // 必须看周期任务的滞后量：同步实现 ≈1500ms，异步实现 <10ms。
    check('M3 停止期间事件循环没有被冻结（周期任务滞后在阈值内）', maxLag < 200,
      '事件循环最大滞后=' + maxLag + 'ms（同步实现会冻结到 ps 忙等结束）');
    // 判据 3：异步实现下 stop() 返回后 ps 还在后台忙等（进程活着）；
    // 同步实现下 ps 早已跑完（进程已退出）。
    check('M3 停止期间进程枚举在后台进行（ps 仍在运行）', psStillRunning,
      '假 ps pid=' + psPid + ' 仍活着=' + psStillRunning + '（同步实现下此刻已跑完退出）');

    // 等 OS 把已退出的 detached 进程收干净（僵尸会让 kill(pid,0) 仍返回成功）。
    // 进程真的没被杀的话它会一直活着，这个等待不会把失败等成成功。
    await waitFor(() => pids.every((p) => !alive(p)), 3000);
    const aliveOnes = pids.filter((p) => alive(p));
    check('M3 stop() 后全部残留的图层实例都退出了（含 pid 文件没记的那些）', pids.length >= 3 && aliveOnes.length === 0,
      '全部 pid=' + JSON.stringify(pids) + ' 仍活着=' + JSON.stringify(aliveOnes));
    check('M3 stop() 后 pid 文件里没记的残留实例也退出了', orphans.length >= 2 && orphans.every((p) => !alive(p)),
      '无记录残留=' + JSON.stringify(orphans) + ' 仍活着=' + JSON.stringify(orphans.filter((p) => alive(p))));

    // 独立枚举再核对一遍：命令行里带本扩展图层 main.js 的进程应该一个都不剩
    const left = psOverlayPids(overlayNeedles(c.home));
    check('M3 stop() 后再按 main.js 特征枚举也没有残留图层进程', left.length === 0, '仍匹配到 ' + JSON.stringify(left));
  } finally {
    await stopWorld(world);
    killStrays();
  }
}

// ---------------------------------------------------------------- M4
/**
 * M4：Electron 运行时下载失败后要有冷却期，不能每个 tick 重新下载一次（约 100MB）。
 *
 * 构造：造一个「包装上了但没有二进制」的 electron 目录（package.json + install.js），
 * install.js 每被调用一次就往计数文件追加一行并以非 0 退出 —— 模拟下载失败。
 * cfg.electronPath 指向不存在的路径 → 没有可用 Electron → world 走「自动下载」分支。
 *
 * 断言：失败后冷却期内（默认 10 分钟）多个 tick 过去也不再重复下载；
 * 把注入时钟推进过冷却期后会自动再试一次。
 */
async function testM4() {
  const c = setupCase('m4');
  const logs = [];
  const countFile = join(c.dir, 'install-attempts.txt');
  const pkgDir = join(c.home, 'node_modules', 'electron');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'electron', version: '44.4.4' }), 'utf8');
  writeFileSync(join(pkgDir, 'install.js'), [
    '#!/usr/bin/env node',
    "'use strict';",
    "const fs = require('node:fs');",
    "const f = process.env.FAKE_INSTALL_COUNT_FILE || '';",
    "if (f) { try { fs.appendFileSync(f, 'attempt\\n'); } catch {} }",
    'process.exit(1);',
  ].join('\n'), 'utf8');

  // 注入可推进的时钟：world 用 now() 判断退避是否到期
  let clock = Date.now();
  // electronPkgDir 指向本用例的假包目录：扩展包自带的 electron 目录在仓库里是真实存在的
  // （pnpm install 装上了），不指定的话这里会跑到真 install.js 上、真的去下 100MB。
  const cfg = baseCfg(c, { electronPath: join(c.dir, 'no-such-electron'), electronPkgDir: pkgDir, electronCacheDir: join(c.dir, 'electron-cache') });
  const world = makeWorld(cfg, c, logs, () => clock);
  const attempts = () => (existsSync(countFile) ? readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length : 0);
  process.env.FAKE_INSTALL_COUNT_FILE = countFile;
  try {
    await world.start(makeHost(logs));
    const tried = await waitFor(() => attempts() >= 1, 8000);
    check('M4 缺 Electron 时确实触发了下载', tried, '尝试次数=' + attempts());

    // 冷却期内：多个 tick 过去也不该再下载
    await sleep(3500);
    const duringCooldown = attempts();
    check('M4 下载失败后冷却期内不重复下载', duringCooldown === 1, '尝试次数=' + duringCooldown);

    // 冷却期过后（注入时钟推进 11 分钟）应自动再试一次
    clock += 11 * 60 * 1000;
    const retried = await waitFor(() => attempts() >= 2, 8000);
    check('M4 冷却期过后会自动再试一次', retried, '尝试次数=' + attempts());
  } finally {
    await stopWorld(world);
    killStrays();
    delete process.env.FAKE_INSTALL_COUNT_FILE;
  }
}

// ---------------------------------------------------------------- M5
/**
 * M5：npm 市场安装形态（pnpm isolated 布局）下也要找得到 electron 包目录。
 *
 * 真实布局（2026-12-03 本机实测）：扩展包在
 *   .pnpm/<pkg>/node_modules/<scope>/<pkg>      ← 扩展自己，**包内 node_modules 是空的**
 * 依赖 electron 却在上一层
 *   .pnpm/<pkg>/node_modules/electron
 * 只看包内 node_modules 会全部落空 → 发布后图层永远起不来，连自动下载都触发不了。
 *
 * 断言：从包目录上溯能找到那个 electron 包目录；没有 electron、或者那不是 electron 包时，
 * 一律不认（返回 null），绝不误认别的东西。
 */
async function testM5() {
  const c = setupCase('m5');
  const pnpmRoot = join(c.dir, '.pnpm', '@acme+coo-farm@1.0.0', 'node_modules');
  const pkgDir = join(pnpmRoot, '@acme', 'coo-farm');
  const depDir = join(pnpmRoot, 'electron');
  mkdirSync(join(pkgDir, 'node_modules'), { recursive: true });   // 包内 node_modules：空的
  mkdirSync(depDir, { recursive: true });
  writeFileSync(join(depDir, 'package.json'), JSON.stringify({ name: 'electron', version: '44.12.0' }), 'utf8');
  writeFileSync(join(depDir, 'install.js'), '// fake install\n', 'utf8');

  check('M5 确实是 registry 布局（包内 node_modules 为空）',
    !existsSync(join(pkgDir, 'node_modules', 'electron')) && existsSync(depDir),
    '包内=' + join(pkgDir, 'node_modules', 'electron') + ' 上一层=' + depDir);

  const found = findElectronPkgDir(pkgDir);
  check('M5 registry 布局下能上溯找到 electron 包目录', found === depDir,
    '找到=' + found + ' 期望=' + depDir);

  // 没有 electron 时不认
  const plain = join(c.dir, 'plain');
  mkdirSync(join(plain, 'node_modules'), { recursive: true });
  const none = findElectronPkgDir(plain);
  check('M5 没有 electron 时返回 null（不误认）', none === null, '返回=' + none);

  // 名字不对的包不认（哪怕目录就叫 electron）
  const fakeRoot = join(c.dir, 'fake-root');
  const fakePkg = join(fakeRoot, 'node_modules', 'electron');
  mkdirSync(fakePkg, { recursive: true });
  writeFileSync(join(fakePkg, 'package.json'), JSON.stringify({ name: 'not-electron' }), 'utf8');
  writeFileSync(join(fakePkg, 'install.js'), '// x\n', 'utf8');
  const notElectron = findElectronPkgDir(fakeRoot);
  check('M5 不是 electron 的包不认', notElectron === null, '返回=' + notElectron);

  // 无 scope 的包（本项目发布形态 coo-farm）：依赖同样在上一层，上溯 1 层就到
  const plainRoot = join(c.dir, '.pnpm', 'coo-farm@1.0.0', 'node_modules');
  const plainPkg = join(plainRoot, 'coo-farm');
  const plainDep = join(plainRoot, 'electron');
  mkdirSync(join(plainPkg, 'node_modules'), { recursive: true });
  mkdirSync(plainDep, { recursive: true });
  writeFileSync(join(plainDep, 'package.json'), JSON.stringify({ name: 'electron', version: '44.12.0' }), 'utf8');
  writeFileSync(join(plainDep, 'install.js'), '// fake install\n', 'utf8');
  const plainFound = findElectronPkgDir(plainPkg);
  check('M5 无 scope 的包名（coo-farm）也能上溯找到 electron', plainFound === plainDep,
    '找到=' + plainFound + ' 期望=' + plainDep);
}

// ---------------------------------------------------------------- M6
/**
 * M6：Electron 运行时下载要让主人看得到进度；卡住（长时间没有新进度）要能被判定出来。
 *
 * 构造：假 install.js 往缓存目录写一个 zip 占位文件，然后永远挂着不退出（模拟下载卡住）。
 * 断言：环境自检里能看到「已下载 X MB」；推进假时钟越过停滞阈值后状态转 failed
 * —— 不再让主人看着一个永远「进行中」的假进度。
 */
async function testM6() {
  const c = setupCase('m6');
  const countFile = join(c.dir, 'install-attempts.txt');
  const pkgDir = join(c.home, 'node_modules', 'electron');
  const cacheDir = join(c.dir, 'electron-cache');
  mkdirSync(pkgDir, { recursive: true });
  mkdirSync(join(cacheDir, 'hash'), { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'electron', version: '44.4.4' }), 'utf8');
  writeFileSync(join(pkgDir, 'install.js'), [
    '#!/usr/bin/env node',
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const f = process.env.FAKE_INSTALL_COUNT_FILE || '';",
    "if (f) { try { fs.appendFileSync(f, 'attempt\\n'); } catch {} }",
    "const dir = process.env.ELECTRON_CACHE || '';",
    "if (dir) { try { fs.mkdirSync(path.join(dir, 'hash'), { recursive: true }); fs.writeFileSync(path.join(dir, 'hash', 'electron-v44.4.4-darwin-arm64.zip'), 'x'.repeat(512 * 1024)); } catch {} }",
    'setInterval(() => {}, 1000);',
  ].join('\n'), 'utf8');

  let clock = Date.now();
  const logs = [];
  const cfg = baseCfg(c, {
    electronPath: join(c.dir, 'no-such-electron'),
    electronPkgDir: pkgDir,
    electronCacheDir: cacheDir,
  });
  const world = makeWorld(cfg, c, logs, () => clock);
  const attempts = () => (existsSync(countFile) ? readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length : 0);
  process.env.FAKE_INSTALL_COUNT_FILE = countFile;
  process.env.ELECTRON_CACHE = cacheDir;
  try {
    await world.start(makeHost(logs));
    const started = await waitFor(() => attempts() >= 1, 8000);
    check('M6 下载已启动', started, '尝试次数=' + attempts());

    // 进度可见：环境自检那行要能看到已下载多少 MB
    const progressed = await waitFor(async () => {
      const info = await world.invoke('manage', 'check');
      return /已下载\s+[\d.]+\s*MB/.test(String(info.message || ''));
    }, 8000);
    const info = await world.invoke('manage', 'check');
    const dlLine = String(info.message || '').split('\n').filter((l) => l.includes('Electron 运行时下载'));
    check('M6 环境自检里能看到下载进度', progressed, JSON.stringify(dlLine));
    check('M6 进度状态带上了字节数', Number(info.electronInstall?.bytes || 0) > 0, 'bytes=' + info.electronInstall?.bytes);

    // 卡住：推进假时钟越过停滞阈值 → 判定失败，不再假装在下载
    clock += 6 * 60 * 1000;
    const stalled = await waitFor(async () => {
      const st = await world.invoke('manage', 'check');
      return st.electronInstall?.state === 'failed';
    }, 8000);
    const after = await world.invoke('manage', 'check');
    check('M6 长时间没进度会被判定为卡住', stalled, 'state=' + after.electronInstall?.state + ' message=' + after.electronInstall?.message);
    check('M6 卡住后冷却期内不重复下载', attempts() === 1, '尝试次数=' + attempts());
  } finally {
    await stopWorld(world);
    killStrays();
    delete process.env.FAKE_INSTALL_COUNT_FILE;
    delete process.env.ELECTRON_CACHE;
  }
}

// ---------------------------------------------------------------- M7
/**
 * M7：Electron 运行时没解压完整时不能拉起图层。
 *
 * 真实事故（2026-12-03 本机实跑）：electron 的 install.js 解压 npm 包时，
 * 主二进制 Contents/MacOS/Electron 先落盘，framework 里的符号链接
 * （Electron Framework → Versions/Current/Electron Framework）最后才建。
 * 只查「文件在不在」会在解压中途误判就绪 → 提前拉起图层 → dyld 报
 * "Library not loaded: @rpath/Electron Framework.framework/Electron Framework"
 * → macOS 弹「"Electron" 因为出现问题而无法打开」。
 *
 * 构造一个 mac 形态的假 electron 包：主二进制在、顶层 framework 符号链接缺失（= 解压中途）。
 * 断言：断链判不可用、补齐后判可用、Windows 形态不受 mac 规则影响；
 * 端到端（darwin）断链时图层根本不启动，补齐后才启动。
 */
async function testM7() {
  const c = setupCase('m7');
  const logs = [];

  // 造 mac 形态的假 electron 包
  const pkgDir = join(c.dir, 'electron-pkg');
  const appDir = join(pkgDir, 'dist', 'Electron.app');
  const macExe = join(appDir, 'Contents', 'MacOS', 'Electron');
  const fwRoot = join(appDir, 'Contents', 'Frameworks', 'Electron Framework.framework');
  mkdirSync(join(appDir, 'Contents', 'MacOS'), { recursive: true });
  mkdirSync(join(fwRoot, 'Versions', 'A'), { recursive: true });
  writeFileSync(macExe, FAKE_ELECTRON_SRC, 'utf8');   // 假主二进制：可执行的 node 脚本
  chmodSync(macExe, 0o755);
  writeFileSync(join(fwRoot, 'Versions', 'A', 'Electron Framework'), 'x'.repeat(64));
  symlinkSync('A', join(fwRoot, 'Versions', 'Current'));
  // 故意不建顶层 "Electron Framework -> Versions/Current/Electron Framework"：这就是「解压中途」

  check('M7 断链的 mac 运行时判为不可用', electronRuntimeComplete(macExe) === false, macExe);

  // 端到端：断链时唯一候选不可用 → 图层根本不该启动（darwin 专属：要造 .app 形态）
  if (process.platform === 'darwin') {
    const cfg = baseCfg(c, {
      electronPath: join(c.dir, 'no-such-electron'),
      electronPkgDir: pkgDir,
    });
    const world = makeWorld(cfg, c, logs);
    resetFakeEnv(c.record, { delayMs: 0 });
    try {
      await world.start(makeHost(logs));
      await sleep(2500);   // 等两个 tick
      // 判据用「假 electron 有没有被调用」，不用「pid 文件没出现」：
      // 假 electron 是断链包里那个受控的主二进制 —— 判定失效时它会被启动并留下调用记录，
      // 判定生效时它根本不该被碰。这条与环境无关（不依赖真实 electron 在不在）。
      const recs = readRecords(c.record);
      check('M7 运行时没解压完整时图层不启动（假 electron 没被调用）', recs.length === 0,
        '调用记录=' + recs.length + ' pid 文件存在=' + existsSync(c.pidFile));
    } finally {
      await stopWorld(world);
      killStrays();
    }
  }

  // 补上顶层符号链接 = 解压完成
  symlinkSync(join('Versions', 'Current', 'Electron Framework'), join(fwRoot, 'Electron Framework'));
  check('M7 符号链接齐全后判为可用', electronRuntimeComplete(macExe) === true, macExe);

  // 端到端：完整后图层能启动
  if (process.platform === 'darwin') {
    const cfg = baseCfg(c, {
      electronPath: join(c.dir, 'no-such-electron'),
      electronPkgDir: pkgDir,
    });
    resetFakeEnv(c.record, { delayMs: 0 });
    const world = makeWorld(cfg, c, logs);
    try {
      await world.start(makeHost(logs));
      const started = await waitFor(() => readRecords(c.record).length > 0, 8000);
      check('M7 运行时完整后图层能启动', started,
        '调用记录=' + readRecords(c.record).length + ' pid 文件=' + c.pidFile);
    } finally {
      await stopWorld(world);
      killStrays();
    }
  }

  // Windows 形态：只看文件存在，不受 mac 的 framework 规则影响
  const winExe = join(c.dir, 'dist', 'electron.exe');
  mkdirSync(join(c.dir, 'dist'), { recursive: true });
  writeFileSync(winExe, 'x');
  check('M7 Windows 形态只看文件存在', electronRuntimeComplete(winExe) === true, winExe);

  check('M7 文件不存在判为不可用', electronRuntimeComplete(join(c.dir, 'no-such-exe')) === false, '');
}

// ---------------------------------------------------------------- M8
/**
 * M8：图层 Electron 必须用独立的 userData 目录。
 *
 * 隐患（2026-12-03 本机实测）：overlay-electron/main.js 从没设过 app.setPath('userData')，
 * 而我们用的是官方 Electron.app（app.name 就是 "Electron"）→ userData 落到
 * ~/Library/Application Support/Electron —— 那是所有用官方 Electron 的应用共用的目录。
 * Electron 的 single instance lock 是按 userData 目录算的：别的应用先启动，
 * 我们的图层就会被踢掉，表现为桌面农场窗口莫名不出现。
 *
 * 断言：main.js 调了 setPath('userData', <状态文件同级的 electron-userdata>)，
 * 目录被创建，且 setPath 发生在申请单实例锁之前（锁按这个目录算，顺序反了等于没隔离）。
 */
async function testM8() {
  const dir = join(tmpRoot, 'm8');
  const appDir = join(dir, 'overlay-electron');
  mkdirSync(join(appDir, 'node_modules', 'electron'), { recursive: true });
  copyFileSync(join(OVERLAY_SRC, 'main.js'), join(appDir, 'main.js'));
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'overlay-electron-test', version: '0.0.0', main: 'main.js', type: 'commonjs' }), 'utf8');
  writeFileSync(join(appDir, 'node_modules', 'electron', 'package.json'), JSON.stringify({ name: 'electron', version: '0.0.0', main: 'index.js' }), 'utf8');
  writeFileSync(join(appDir, 'node_modules', 'electron', 'index.js'), ELECTRON_STUB_SRC, 'utf8');

  const callsFile = join(dir, 'stub-calls.jsonl');
  const statePath = join(dir, 'runtime', 'state.json');
  const child = spawn(process.execPath, [
    join(appDir, 'main.js'),
    '--log', join(dir, 'runtime', 'electron.log'),
    '--pid', join(dir, 'electron.pid'),
    '--state-path', statePath,
    '--assets-dir', join(dir, 'assets'),
  ], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ELECTRON_STUB_CALLS: callsFile } });
  let stderr = '';
  let exited = null;
  child.stderr.on('data', (d) => { stderr += String(d); });
  child.on('exit', (code, signal) => { exited = { code, signal }; });

  // 等「已申请单实例锁」这个可观测信号（main.js 同步执行到 lock 是最后一步），
  // 而不是固定 sleep —— 慢机器上固定 sleep 会假绿。
  const reachedLock = await waitFor(
    () => existsSync(callsFile) && readFileSync(callsFile, 'utf8').includes('requestSingleInstanceLock'),
    8000,
  );
  check('M8 图层跑到了申请单实例锁这一步', reachedLock, callsFile);
  await sleep(100);

  const calls = existsSync(callsFile)
    ? readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const setPathCall = calls.find((c) => c.name === 'setPath');
  const lockCall = calls.find((c) => c.name === 'requestSingleInstanceLock');
  const expectDir = join(dir, 'runtime', 'electron-userdata');

  check('M8 图层给 Electron 设了独立的 userData 目录', Boolean(setPathCall) && setPathCall.pathName === 'userData',
    JSON.stringify(setPathCall || null));
  check('M8 userData 目录落在扩展自有目录里（状态文件同级）',
    Boolean(setPathCall) && setPathCall.value === expectDir,
    '实际=' + (setPathCall ? setPathCall.value : '(没调用)') + ' 期望=' + expectDir);
  check('M8 userData 目录被创建了', existsSync(expectDir), expectDir);
  check('M8 setPath 发生在申请单实例锁之前（锁按 userData 目录算）',
    Boolean(setPathCall) && Boolean(lockCall) && calls.indexOf(setPathCall) < calls.indexOf(lockCall),
    '调用顺序=' + calls.map((c) => c.name).join(','));
  check('M8 隔离 userData 没有让图层进程崩掉', exited === null,
    exited ? ('进程已退出 code=' + exited.code + ' signal=' + exited.signal + ' stderr=' + stderr.slice(0, 200)) : '进程仍在运行');

  try { child.kill('SIGKILL'); } catch { /* 已经退出 */ }
  await sleep(100);
}

// ---------------------------------------------------------------- M9
/**
 * M9：作物头顶的水滴提示只给缺水的作物，而且要用满素材帧数。
 *
 * 真实事故（2026-12-03 主人实跑发现）：农田缩放调到 2 倍后，24 棵土豆头顶的水滴
 * 被抬到画面很高处，横贯桌面看着像「一直在下小雨点」。根因是判定条件写反了 ——
 * `if (p.dead || Number(p.water) < 0.9) continue;` 跳过的是**缺水**的作物，
 * 于是水浇足的作物反而一直挂着循环下落的水滴。
 *
 * 帧数别数错：素材 water_drip1~4_*.png 是**每个 stage 各 21 帧**（00–20），
 * 4 个 stage 合计 84 张 —— 84 是总数，不是每 stage 的帧数，代码里的 % 21 本来就是对的。
 *
 * 断言：判定函数从**真实源码**里取出来直接执行（不是文本匹配）：
 * 满水不挂、缺水挂、枯萎不挂；渲染帧数与素材实际帧数一致；绘制处确实调用了它。
 */
async function testM9() {
  const src = readFileSync(join(OVERLAY_SRC, 'renderer.js'), 'utf8');

  // 从真实源码里取出判定函数来执行
  const m = /function dripVisible\([^)]*\)\s*\{([\s\S]*?)\n\}/.exec(src);
  let dripVisible = null;
  if (m) {
    try { dripVisible = new Function('plot', m[1]); } catch { dripVisible = null; }
  }
  check('M9 能从真实源码取出水滴判定函数', typeof dripVisible === 'function',
    m ? m[1].slice(0, 120) : '没找到 dripVisible');
  if (typeof dripVisible === 'function') {
    check('M9 后端说渴的作物挂水滴', dripVisible({ thirsty: true, dead: false }) === true, 'thirsty=true');
    check('M9 后端说没渴的作物不挂水滴', dripVisible({ thirsty: false, dead: false }) === false, 'thirsty=false');
    check('M9 枯萎的作物不挂水滴', dripVisible({ thirsty: true, dead: true }) === false, 'dead=true');
    check('M9 老 state.json（没有 thirsty 字段）不挂水滴', dripVisible({ water: 0.1, dead: false }) === false, 'water=0.1 无 thirsty');
    // 阈值只许在后端：图层要是自己又比一次水分，两套口径迟早又对不上（buger 报过的 H2）
    const body = m[1];
    const selfCompare = /\bwater\b/.test(body) || /<\s*0?\.\d/.test(body);
    check('M9 图层判定里没有任何水分阈值', selfCompare === false, selfCompare ? '函数体里还在比水分：' + body.slice(0, 120) : '只读 thirsty');
  }

  // 后端真跑：thirsty 必须和 DRY_BELOW 同口径，枯萎的不算
  {
    const mk = (id, moisture, dead = false) => ({
      id, crop: 'potato', x: 0.5, level: 0, growth: 0, moisture, harvests: 0,
      drySince: null, dryNotified: false, dead, ripeNotified: false,
    });
    // 绝对值锚定（不用 DRY_BELOW ± x 相对构造 —— 那样阈值被改大改小断言会自己跟着变，抓不到漂移）。
    // 缺水线现在是 0.15：0.2 还不算渴、0.1 才算渴。**要改这条线，这里和 farm.js 的 DRY_BELOW 一起改。**
    const st = newState(1000, {}, () => 0.5);
    st.plots = [mk(1, 1), mk(2, 0.2), mk(3, 0.1), mk(4, 0, true)];
    const got = overlayView(st).plots.map((p) => p.thirsty);
    check('M9 后端 thirsty 只在跌破缺水线时为真', JSON.stringify(got) === '[false,false,true,false]',
      'moisture=[1,0.2,0.1,0(枯)] → ' + JSON.stringify(got));

    // 缺水事件和 thirsty 必须同源：同一个 plot，跌破才推事件；没跌破的既不推事件也不渴
    const st2 = newState(1000, {}, () => 0.5);
    st2.plots = [mk(11, 0.16), mk(12, 0.5), mk(13, 1)];
    st2.lastTickMs = 1000;
    const dayMs = 60 * 60 * 1000; // 默认 60 真实分钟 = 1 游戏日，蒸发 0.15
    const res = advance(st2, 1000 + dayMs, undefined, () => 0.5);
    const thirsty2 = overlayView(st2).plots.map((p) => p.thirsty);
    check('M9 缺水事件与 thirsty 共用同一个阈值',
      res.becameDry.includes(11) && !res.becameDry.includes(12) && !res.becameDry.includes(13) &&
      thirsty2[0] === true && thirsty2[1] === false && thirsty2[2] === false,
      '一天后 moisture=[0.01,0.35,0.85] becameDry=' + JSON.stringify(res.becameDry) + ' thirsty=' + thirsty2.join(','));
  }

  // 源码层面：水分阈值字面量只许出现一次（DRY_BELOW 的定义处）
  {
    const farmSrc = readFileSync(join(PACKAGE_DIR, 'src', 'farm.js'), 'utf8');
    const worldSrc = readFileSync(join(PACKAGE_DIR, 'src', 'world.js'), 'utf8');
    const literal = /moisture\s*<\s*0?\.\d+/g;
    const hits = (farmSrc.match(literal) || []).length + (worldSrc.match(literal) || []).length;
    const defs = (farmSrc.match(/export const DRY_BELOW = 0?\.\d+;/) || []).length;
    const uses = (farmSrc.match(/DRY_BELOW/g) || []).length + (worldSrc.match(/DRY_BELOW/g) || []).length;
    check('M9 水分阈值字面量全仓库只剩 DRY_BELOW 一处', hits === 0 && defs === 1 && uses >= 4,
      '字面量比较=' + hits + ' 定义=' + defs + ' 引用=' + uses);
  }

  // 帧数：代码里的模数要跟素材**单个 stage** 的实际帧数一致（4 个 stage 各 21 帧，别数成 84）
  const sprites = join(REPO_ROOT, 'assets', 'sprites');
  const perStage = [1, 2, 3, 4].map((n) =>
    readdirSync(sprites).filter((f) => new RegExp('^water_drip' + n + '_\\d+\\.png$').test(f)).length);
  const cm = /const DRIP_FRAMES = (\d+);/.exec(src);
  check('M9 水滴帧数与素材实际帧数一致', Boolean(cm) && Number(cm[1]) === perStage[0],
    '代码=' + (cm ? cm[1] : '(没有)') + ' 素材每 stage=' + perStage.join('/'));
  check('M9 四个 stage 的水滴帧数一致', new Set(perStage).size === 1, '各 stage=' + perStage.join('/'));

  // 绘制处确实用了判定函数（防止「定义了却没改绘制逻辑」）
  const used = /if \(!dripVisible\(p\)\) continue;/.test(src);
  check('M9 绘制处改用 dripVisible 判定', used, used ? '已改' : '绘制处仍是旧条件');
}

// ---------------------------------------------------------------- M10
/**
 * M10：主人指定的 electron 包目录必须是排他的 —— 指定无效就返回 null，绝不去别处自动发现。
 *
 * buger 复核发现（2026-12-04）：候选侧（#electronCandidates）已经排他，但下载侧
 * （#electronPkgDir）只做了「优先」没做「排他」→ 主人的指定目录无效时会静默 fallback
 * 到别处的 electron 去跑 install.js，往 pnpm store 里解压几百 MB，主人毫不知情。
 *
 * 断言（纯函数，环境无关、零真下载风险）：指定有效就用它；指定不存在 / 不是 electron 包
 * 就返回 null（**不**去 dirs 里找）；没指定才按 dirs 顺序自动发现。
 */
async function testM10() {
  const c = setupCase('m10');
  const good = join(c.dir, 'good-electron');
  mkdirSync(good, { recursive: true });
  writeFileSync(join(good, 'package.json'), JSON.stringify({ name: 'electron', version: '44.12.0' }), 'utf8');
  writeFileSync(join(good, 'install.js'), '// fake\n', 'utf8');

  const notElectron = join(c.dir, 'not-electron');
  mkdirSync(notElectron, { recursive: true });
  writeFileSync(join(notElectron, 'package.json'), JSON.stringify({ name: 'not-electron' }), 'utf8');
  writeFileSync(join(notElectron, 'install.js'), '// x\n', 'utf8');

  const fallback = join(c.dir, 'fallback-electron');
  mkdirSync(fallback, { recursive: true });
  writeFileSync(join(fallback, 'package.json'), JSON.stringify({ name: 'electron' }), 'utf8');
  writeFileSync(join(fallback, 'install.js'), '// x\n', 'utf8');

  const picked = pickElectronPkgDir(good, [fallback]);
  check('M10 指定了有效的包目录就用它', picked === good, '得到=' + picked);
  const missing = pickElectronPkgDir(join(c.dir, 'no-such-dir'), [fallback]);
  check('M10 指定的包目录不存在就返回 null（不去别处找）', missing === null, '得到=' + missing);
  const wrong = pickElectronPkgDir(notElectron, [fallback]);
  check('M10 指定的目录不是 electron 包就返回 null', wrong === null, '得到=' + wrong);
  const auto = pickElectronPkgDir('', [notElectron, fallback]);
  check('M10 没指定时按顺序自动发现', auto === fallback, '得到=' + auto);
  const none = pickElectronPkgDir('', [notElectron]);
  check('M10 都没找到时返回 null', none === null, '得到=' + none);
}

// ---------------------------------------------------------------- 跑
try {
  await testH1();
  await testH1b();
  await testH2();
  await testH3();
  await testM1();
  await testM2();
  await testM3();
  await testM4();
  await testM5();
  await testM6();
  await testM7();
  await testM8();
  await testM9();
  await testM10();
} finally {
  for (const key of ['FAKE_ELECTRON_RECORD', 'FAKE_ELECTRON_DELAY_MS', 'FAKE_ELECTRON_EXIT_CODE', 'FAKE_ELECTRON_KEEP_ALIVE', 'FAKE_ELECTRON_NO_PID']) {
    delete process.env[key];
  }
  killStrays();
  rmSync(tmpRoot, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' 通过');
if (failed.length) {
  console.log('失败项：');
  failed.forEach((f) => console.log('  - ' + f.name + ' ' + f.detail));
  process.exit(1);
}
