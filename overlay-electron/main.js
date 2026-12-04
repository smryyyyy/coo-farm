const { app, BrowserWindow, screen } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

// 平台：Windows 用 Win32 zorder 插队；macOS 用 NSWindowLevel 分层（无跨进程 owned window）。
const IS_MAC = process.platform === 'darwin';

const argv = process.argv;
function arg(name, fallback = '') {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}

const statePath = path.resolve(arg('state-path', path.join(__dirname, '..', 'overlay', 'runtime', 'state.json')));
const screensPath = path.join(path.dirname(statePath), 'screens.json');

// userData 必须独立出来：Electron 的 single instance lock 是按 userData 目录算的。
// 我们用的是官方 Electron.app（app.name 就是 "Electron"），不显式设置的话会落到
// ~/Library/Application Support/Electron —— 那是所有用官方 Electron 的应用共用的目录，
// 别的应用先启动就会把我们的图层踢掉（Another instance of Electron is already running），
// 表现是桌面农场窗口莫名不出现。
// 必须在 requestSingleInstanceLock 之前设置：锁用的就是这个目录，顺序反了等于没隔离。
const userDataDir = path.join(path.dirname(statePath), 'electron-userdata');
try {
  fs.mkdirSync(userDataDir, { recursive: true });
  app.setPath('userData', userDataDir);
} catch {
  // 建不出来就退回默认目录，不让图层整个起不来 —— 但必须留下痕迹：
  // 默认目录是所有 Electron 应用共用的，single instance lock 会跟别人抢，
  // 正是这里要修的问题；静默退回等于这个 bug 原地复发且完全查不到。
  try { console.error('[electron] 无法设置独立 userData 目录（' + userDataDir + '），将退回默认目录（可能被其它 Electron 应用抢单实例锁）'); } catch { }
}
const assetsDir = path.resolve(arg('assets-dir', path.join(__dirname, '..', 'assets', 'sprites')));
const logPath = arg('log', '');
const pidPath = arg('pid', '');
const rawThrottle = String(arg('throttle', 'off'));
const THROTTLE = ['off', 'auto', 'on'].includes(rawThrottle) ? rawThrottle : 'off';
// 日志目录可能还不存在（首次启动 / 状态目录没建）：先建目录再开流。
// 并且必须监听 'error'：否则 createWriteStream 异步打开失败会变成未捕获异常，
// 整个图层进程直接崩溃，而调用方看不到任何原因。
let logStream = null;
if (logPath) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    logStream = fs.createWriteStream(logPath, { flags: 'a' });
    logStream.on('error', () => { logStream = null; });
  } catch { logStream = null; }
}
function log(s) {
  const line = new Date().toISOString() + ' [electron] ' + s + '\n';
  if (logStream) logStream.write(line);
}

function readState() {
  try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return null; }
}

function writePid() {
  if (!pidPath) return;
  try { fs.mkdirSync(path.dirname(pidPath), { recursive: true }); fs.writeFileSync(pidPath, String(process.pid)); } catch { }
}
function clearPid() {
  if (!pidPath) return;
  try { if (fs.readFileSync(pidPath, 'utf8').trim() === String(process.pid)) fs.unlinkSync(pidPath); } catch { }
}

let wins = [];
let topWin = null;
let zorder = null;
let quitting = false;
let leaseAt = Date.now();
let leaseMtime = 0;

/** 主程序停止/卸载后 state.json 不再更新，overlay 自动退出，避免留下桌面残影。 */
function checkLease() {
  try {
    const m = fs.statSync(statePath).mtimeMs;
    if (m !== leaseMtime) { leaseMtime = m; leaseAt = Date.now(); return; }
  } catch { /* 文件不存在按超时处理 */ }
  if (Date.now() - leaseAt > 20000) { log('state lease expired; exiting'); quit(); }
}

function listScreens() {
  const primary = screen.getPrimaryDisplay();
  return screen.getAllDisplays().map((d, i) => ({
    id: String(d.id),
    label: d.label || ('Display ' + (i + 1)),
    primary: d.id === primary.id,
    width: Math.round(d.bounds.width),
    height: Math.round(d.bounds.height),
  }));
}

function writeScreens() {
  try {
    fs.mkdirSync(path.dirname(screensPath), { recursive: true });
    fs.writeFileSync(screensPath, JSON.stringify(listScreens(), null, 2), 'utf8');
  } catch (e) { log('screens.json failed: ' + e.message); }
}

function displayFor(st) {
  const all = screen.getAllDisplays();
  const id = String(st?.screen ?? '');
  return all.find((d) => String(d.id) === id) || screen.getPrimaryDisplay();
}

function bounds() {
  const st = readState() || {};
  const h = Math.min(800, Math.max(120, Number(st.stripHeight) || 320));
  const wa = displayFor(st).workArea;
  return { x: Math.round(wa.x), y: Math.round(wa.y + wa.height - h), width: Math.round(wa.width), height: h };
}

/**
 * 平台相关的窗口模型与层级策略。
 * Windows: 3 块（bg/mid/top）全部 'screen-saver'，由 zorder.ps1 把它们插到桌宠窗口的正后/正前。
 * macOS:   2 块（无跨进程 owned window，改用 NSWindowLevel 阶梯）：
 *   under = bg+mid 合并，level 'floating'（与桌宠同级，靠「农场永不激活」落在桌宠之下）
 *   over  = 仅 top，level 'status'（硬保证高于桌宠的 floating）
 *   under 层确定用 'floating'（桌宠要浮在桌面/普通窗口之上）；不降级 normal（normal 会被普通窗口遮住桌宠，不可取）。
 */
function platformLayers() {
  if (IS_MAC) {
    return [
      { layer: 'under', level: 'floating' },
      { layer: 'over', level: 'status' },
    ];
  }
  return [
    { layer: 'bg', level: 'screen-saver' },
    { layer: 'mid', level: 'screen-saver' },
    { layer: 'top', level: 'screen-saver' },
  ];
}

// HWND 只在 Windows 有意义；mac 上 getNativeWindowHandle 返回 NSView 指针，不能用。
function hwndOf(win) {
  if (IS_MAC) return '';
  try {
    const buf = win.getNativeWindowHandle();
    return buf.readBigUInt64LE(0).toString();
  } catch { return ''; }
}

// 仅 Windows：拉起 Win32 插队守护（mac 无 owned window 机制，直接跳过）。
function startZOrder() {
  if (IS_MAC || quitting) return;
  if (wins.length !== 3 || wins.some((w) => !w || w.isDestroyed())) return;
  if (zorder && !zorder.killed) return;
  const bg = hwndOf(wins[0]);
  const mid = hwndOf(wins[1]);
  const top = hwndOf(wins[2]);
  if (!bg || !mid || !top) return;
  try {
    zorder = spawn('powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', path.join(__dirname, 'zorder.ps1'), '-Bg', bg, '-Mid', mid, '-Top', top],
      { stdio: 'ignore', windowsHide: true });
    zorder.on('exit', () => {
      log('zorder helper exited');
      zorder = null;
      if (!quitting) setTimeout(startZOrder, 1500);
    });
    zorder.on('error', (e) => { log('zorder helper error: ' + e.message); zorder = null; });
  } catch (e) {
    log('zorder helper spawn failed: ' + e.message);
  }
}

function createWindow(spec) {
  const b = bounds();
  const win = new BrowserWindow({
    ...b,
    transparent: true,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    closable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      backgroundThrottling: THROTTLE !== 'off',
    },
  });
  win.setAlwaysOnTop(true, spec.level);
  win.setIgnoreMouseEvents(true, { forward: true });
  if (THROTTLE === 'off') win.webContents.setBackgroundThrottling(false);
  if (IS_MAC) {
    // mac 上 skipTransformProcessType 与桌宠宿主保持一致，避免跨 workspace 行为异常。
    try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch { }
  } else {
    try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch { }
  }
  win.loadFile(path.join(__dirname, 'renderer.html'), { query: { state: statePath, assets: assetsDir, layer: spec.layer } });
  win.once('ready-to-show', () => {
    win.showInactive();
    setTimeout(() => {
      if (!win.isDestroyed()) {
        win.setAlwaysOnTop(true, spec.level);
        log(spec.layer + ' window shown');
      }
    }, 300);
  });
  win.on('closed', () => { if (!quitting) quit(); });
  log(spec.layer + ' window ' + b.width + 'x' + b.height + ' at ' + b.x + ',' + b.y);
  return win;
}

function fit() {
  if (!wins.length) return;
  const b = bounds();
  for (const win of wins) {
    if (!win || win.isDestroyed()) continue;
    const cur = win.getBounds();
    if (cur.x !== b.x || cur.y !== b.y || cur.width !== b.width || cur.height !== b.height) {
      win.setBounds(b);
      win.webContents.send('resize');
    }
  }
}

app.commandLine.appendSwitch('enable-transparent-visuals');
if (THROTTLE === 'off') {
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  // CalculateNativeWinOcclusion 是 Windows 专有，mac 上无意义，不开。
  if (!IS_MAC) app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (topWin && !topWin.isDestroyed()) topWin.showInactive(); });
  app.whenReady().then(() => {
    // mac 上农场进程不在 Dock 留图标、不抢激活。
    if (IS_MAC) {
      try { if (app.dock) app.dock.hide(); } catch { }
      try { app.setActivationPolicy('accessory'); } catch { }
    }
    writePid();
    writeScreens();
    const specs = platformLayers();
    for (const spec of specs) wins.push(createWindow(spec));
    topWin = wins[wins.length - 1] || null; // 最上层窗口（win=top / mac=over）
    if (!IS_MAC) setTimeout(startZOrder, 800);
    for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(event, fit);
    setInterval(checkLease, 5000);
    setInterval(fit, 1000);
    // 扩展升级会覆盖图层脚本；旧进程继续跑会出现新旧 zorder/渲染代码混用，主动退出让 World 拉起新代码。
    const watched = [__filename, path.join(__dirname, 'zorder.ps1'), path.join(__dirname, 'renderer.js')];
    const stamp = () => watched.map((f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } }).join(',');
    const initial = stamp();
    setInterval(() => {
      if (stamp() !== initial) { log('layer files changed; restarting overlay'); quit(); }
    }, 3000);
  });
}

function quit() {
  quitting = true;
  clearPid();
  try { if (zorder && !zorder.killed) zorder.kill(); } catch { }
  zorder = null;
  for (const win of wins) {
    try { if (win && !win.isDestroyed()) win.destroy(); } catch { }
  }
  wins = [];
  topWin = null;
  if (logStream) logStream.end();
  app.quit();
}
process.on('SIGTERM', quit);
process.on('SIGINT', quit);
app.on('before-quit', clearPid);
app.on('window-all-closed', () => quit());
