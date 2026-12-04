let fs = null;
let path = null;
try {
  fs = require('node:fs');
  path = require('node:path');
} catch { /* WebView2 里没有 Node，状态由宿主注入 */ }

const q = new URLSearchParams(location.search);
const LAYER = q.get('layer') || 'all';
const hostMode = Boolean(window.__farmHost);
const statePath = q.get('state') || '';
const assetsDir = q.get('assets') || '';
const canvas = document.getElementById('scene');
const ctx = canvas.getContext('2d');
const images = new Map();
const Z = 2;
// 作物头顶水滴的帧数：素材 water_drip1~4_*.png 每个 stage 各 21 帧（80ms 一帧 = 1.68 秒一轮）。
// 4 个 stage 按作物高度选，帧数必须与素材实际帧数一致，否则帧号指到不存在的图上会直接不绘制。
const DRIP_FRAMES = 21;

let state = null;
let lastMtime = 0;
let firstState = true;
const seenFx = new Set();
const particles = [];
const splashes = [];
const collectFx = [];
const dropAnims = new Map();
const animalDrawX = new Map();
let animalLastAt = 0;

function assetUrl(name) {
  if (!name) return '';
  const file = name.replace(/\.png$/i, '') + '.png';
  if (window.__farmAssetsBase) return window.__farmAssetsBase + encodeURIComponent(file);
  if (!path) return '';
  const p = path.join(assetsDir, file);
  return encodeURI('file:///' + p.replace(/\\/g, '/').replace(/^\/+/, ''));
}

function image(name) {
  if (!name) return null;
  if (images.has(name)) return images.get(name);
  const img = new Image();
  img.src = assetUrl(name);
  images.set(name, img);
  return img;
}

function ready(img) { return img && img.complete && img.naturalWidth > 0; }

function applyState(next) {
  try {
    state = typeof next === 'string' ? JSON.parse(next) : next;
    processFx();
  } catch { /* 忽略坏帧 */ }
}
window.__farmApplyState = applyState;

function loadState() {
  if (hostMode) return;
  try {
    const st = fs.statSync(statePath);
    if (st.mtimeMs === lastMtime) return;
    lastMtime = st.mtimeMs;
    state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    processFx();
  } catch { state = null; }
}

function resize() {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(window.innerWidth * dpr));
  canvas.height = Math.max(1, Math.round(window.innerHeight * dpr));
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.imageSmoothingEnabled = false;
}

function groundY() {
  return window.innerHeight - Math.max(2, Number(state?.groundHeight) || 10);
}

function cropInfo(p) {
  const img = image(p.sprite || ((p.prefix || '') + '_' + (p.frame ?? p.level ?? 0)));
  const s = Z * (Number(state?.farm?.cropScale) || 1) * (p.dead ? (Number(state?.witherScale) || 1) : 1);
  return { img, w: ready(img) ? img.naturalWidth * s : 0, h: ready(img) ? img.naturalHeight * s : 0 };
}

/**
 * 作物头顶的水滴提示：**只给缺水的作物**显示。
 *
 * 判定口径由后端说了算：`state.json` 里每个 plot 带一个 `thirsty` 布尔（farm.js 的 DRY_BELOW），
 * 这里**不做任何水分比较**。这样图层和「缺水」事件永远是同一个口径，不会一个挂水滴一个说没缺水。
 *
 * 老 state.json 里没有 thirsty 字段 → 判 false（宁可少显示，也不满地滴水）；
 * 下一个 tick（5 秒）后端重写 state.json 就带上了。
 *
 * 历史：原来条件写反了（`if (p.dead || Number(p.water) < 0.9) continue;` 跳过的是**缺水**的，
 * 于是水浇足的作物反而一直挂着循环下落的水滴），看着像一直在下小雨点；
 * 后来改成 `water < 0.9`，但 0.9 和后端的 0.15 差 6 倍（新播种 0.55 立刻挂水滴），仍对不上。
 */
function dripVisible(plot) {
  if (!plot || plot.dead) return false;
  return plot.thirsty === true;
}

function spawnParticles(x, y, count, spread) {
  for (let i = 0; i < count; i += 1) {
    const name = 'crop_shiny_' + String(1 + Math.floor(Math.random() * 60)).padStart(2, '0');
    particles.push({
      name, x, y,
      vx: (Math.random() * 2 - 1) * 1.2 * spread,
      vy: -(0.9 + Math.random() * 1.7) * spread,
      born: performance.now(),
      life: 460 + Math.random() * 300,
      size: 12 + Math.random() * 8,
    });
  }
}

function addSplash(x, y, frames, per, w, h, duration = 0) {
  if (!frames.length) return;
  splashes.push({ x, y, frames, per, w, h, duration: Number(duration) || 0, born: performance.now() });
}

function startWater(x, plotId) {
  const st = state || {};
  const wf = st.waterFx || {};
  const pour = (wf.pour || ['water_pour_1', 'water_pour_2', 'water_pour_3', 'water_pour_4']).filter(Boolean);
  const burst = (wf.burst || ['water_burst_1', 'water_burst_2', 'water_burst_3', 'water_burst_4', 'water_burst_5', 'water_burst_6']).filter(Boolean);
  const p = (st.plots || []).find((row) => Number(row.id) === Number(plotId));
  const ci = p ? cropInfo(p) : { w: 0, h: 0 };
  const ws = Math.max(0.1, Math.min(3, Number(wf.scale) || 0.6));
  const duration = Math.max(0, Math.min(10000, Number(wf.durationMs) || 0));
  const gx = x * window.innerWidth;
  const g = groundY();
  if (pour.length) {
    const img = image(pour[0]);
    const dW = (img.naturalWidth || 16) * Z * ws;
    const dH = (img.naturalHeight || 16) * Z * ws;
    const rise = ci.h > 8 ? ci.h : 34 * Z;
    addSplash(gx, g - rise - dH + 6, pour, Math.max(10, Number(wf.pourMs) || 70), dW, dH, duration);
  }
  if (burst.length) {
    const img = image(burst[0]);
    addSplash(gx, g - (img.naturalHeight || 16) * Z * ws + 2, burst, Math.max(10, Number(wf.burstMs) || 80),
      (img.naturalWidth || 16) * Z * ws, (img.naturalHeight || 16) * Z * ws, duration);
  }
}

function processFx() {
  const list = Array.isArray(state?.fx) ? state.fx : [];
  if (firstState) {
    for (const f of list) seenFx.add(Number(f.id));
    firstState = false;
    return;
  }
  for (const f of list) {
    const id = Number(f.id);
    if (!Number.isFinite(id) || seenFx.has(id)) continue;
    seenFx.add(id);
    const x = Number(f.x) || 0;
    const g = groundY();
    if (f.kind === 'collect') {
      const icon = state.itemIcons?.[f.item] || ('icon_item_' + f.item);
      collectFx.push({ icon, x, toX: Number(f.toX ?? f.x) || x, born: performance.now(), ms: 700 });
    } else if (f.kind === 'water') {
      startWater(x, f.plot);
    } else if (f.kind === 'harvest') {
      spawnParticles(x, g - window.innerHeight * 0.42, 10, 1.2);
      spawnParticles(x, g - window.innerHeight * 0.10, 4, 0.8);
    } else if (f.kind === 'plant') {
      spawnParticles(x, g - 4, 6, 0.7);
    } else if (f.kind === 'weedBreak' || f.kind === 'pull') {
      addSplash(x * window.innerWidth, g - 26 * Z, ['smoke_ps_02_0', 'smoke_ps_02_1', 'smoke_ps_02_2', 'smoke_ps_02_3', 'smoke_ps_02_4', 'smoke_ps_02_5'], 70, 26 * Z, 26 * Z);
    }
  }
  if (seenFx.size > 80) {
    const keep = [...seenFx].slice(-50);
    seenFx.clear();
    keep.forEach((id) => seenFx.add(id));
  }
}

function drawFrames(e, now) {
  const age = now - e.born;
  const total = e.duration > 0 ? e.duration : e.frames.length * e.per;
  if (age >= total) return false;
  const per = e.duration > 0 ? e.duration / e.frames.length : e.per;
  const idx = Math.min(e.frames.length - 1, Math.floor(age / per));
  const img = image(e.frames[idx]);
  if (ready(img)) ctx.drawImage(img, e.x - e.w / 2, e.y, e.w, e.h);
  return true;
}

function draw(now) {
  const W = window.innerWidth;
  const H = window.innerHeight;
  ctx.clearRect(0, 0, W, H);
  if (!state) return;
  const g = groundY();
  const cs = Number(state.farm?.cropScale) || 1;
  // 'under'=bg+mid 合并（mac under 窗口）、'over'=仅 top（mac over 窗口）；Windows 保持 bg/mid/top 三层原语义。
  const showTop = LAYER === 'top' || LAYER === 'over' || LAYER === 'all';
  const showBg = LAYER === 'bg' || LAYER === 'under' || LAYER === 'all';
  const showMid = LAYER === 'mid' || LAYER === 'under' || LAYER === 'all';

  const groundName = state.ground?.tile;
  const gt = image(groundName);
  if (showBg && ready(gt)) {
    const tw = gt.naturalWidth * Z * cs;
    const th = gt.naturalHeight * Z * cs;
    // 缩放只影响内容大小，地面始终从 0 铺到屏幕底边。
    for (let x = 0; x < W; x += tw) ctx.drawImage(gt, x, g, tw, th);
  }

  const wf = state.weatherFx || { mode: 'both', swayAmp: 3.2, squash: 0, speed: 1 };
  const drawSprite = (img, x, bottom, scale = 1, phase = 0, kind = 'crop', flip = false) => {
    if (!ready(img)) return;
    const w = img.naturalWidth * Z * cs * scale;
    const h = img.naturalHeight * Z * cs * scale;
    const wave = Math.sin((now / 1000) * 2.1 * (Number(wf.speed) || 1) + phase);
    const mode = kind === 'decor' ? (wf.decorMode || wf.mode) : (wf.cropMode || wf.mode);
    const amp = Number(kind === 'decor' ? (wf.decorAmp ?? wf.swayAmp) : (wf.cropAmp ?? wf.swayAmp)) || 0;
    let angle = 0;
    if (mode === 'left') angle = -Math.abs(wave) * amp;
    else if (mode === 'right') angle = Math.abs(wave) * amp;
    else if (mode === 'none') angle = 0;
    else angle = wave * amp;
    const squash = wf.id === 'egg' ? (Number(wf.squash) || 0) : 0;
    const sq = squash * Math.sin((now / 1000) * 2.1 * (Number(wf.speed) || 1));
    ctx.save();
    ctx.translate(x * W, bottom);
    ctx.rotate(angle * Math.PI / 180);
    ctx.scale((flip ? -1 : 1) * (1 - 0.45 * sq), 1 + sq);
    ctx.drawImage(img, -w / 2, -h + 2, w, h);
    ctx.restore();
  };

  const furniture = Array.isArray(state.furniture) ? state.furniture : [];
  if (showBg) for (const f of furniture) if (f.layer === 'bottom') drawSprite(image(f.sprite), Number(f.x), g, Number(f.scale) || 1, Number(f.x) * 19, 'decor');
  if (showMid) for (const f of furniture) if (f.layer === 'mid') drawSprite(image(f.sprite), Number(f.x), g, Number(f.scale) || 1, Number(f.x) * 19, 'decor');

  const weeds = Array.isArray(state.weeds) ? state.weeds : [];
  if (showBg) for (const w of weeds) if (w.layer === 'bottom') drawSprite(image(w.sprite), Number(w.x), g, 1, Number(w.x) * 13, 'crop');
  if (showMid) for (const w of weeds) if (w.layer === 'mid') drawSprite(image(w.sprite), Number(w.x), g, 1, Number(w.x) * 13, 'crop');

  if (showBg) for (const p of state.plots || []) {
    if (p.layer !== 'bottom') continue;
    const ci = cropInfo(p);
    if (ready(ci.img)) drawSprite(ci.img, Number(p.x), g, 1, Number(p.id) * 1.7, 'crop');
  }
  if (showMid) for (const p of state.plots || []) {
    if (p.layer !== 'mid') continue;
    const ci = cropInfo(p);
    if (ready(ci.img)) drawSprite(ci.img, Number(p.x), g, 1, Number(p.id) * 1.7, 'crop');
  }

  const animals = Array.isArray(state.animals) ? state.animals : [];
  // 动物画在哪块窗口（与 showTop/showBg/showMid 对齐）：under=bg+mid、over=top。
  const animalLays = { bg: ['bg'], mid: ['mid'], top: ['top'], under: ['bg', 'mid'], over: ['top'], all: ['bg', 'mid', 'top'] }[LAYER] || [];
  if (animalLays.length) {
    const dt = animalLastAt ? Math.min(0.12, Math.max(0, (now - animalLastAt) / 1000)) : 0;
    animalLastAt = now;
    for (const a of animals) {
      const animalLayer = a.layer === 'bottom' ? 'bg' : a.layer;
      if (!animalLays.includes(animalLayer)) continue;
      let drawX = animalDrawX.get(a.id);
      if (!Number.isFinite(drawX) || Math.abs(drawX - Number(a.x)) > 0.25) drawX = Number(a.x);
      const target = Number(a.targetX);
      let arrived = false;
      if (a.action === 'walk' && Number.isFinite(target)) {
        const step = (Number(a.speed) || 0.012) * dt;
        const dx = target - drawX;
        if (Math.abs(dx) <= step) { drawX = target; arrived = true; }
        else drawX += Math.sign(dx) * step;
      } else {
        drawX += (Number(a.x) - drawX) * Math.min(1, dt * 10);
      }
      animalDrawX.set(a.id, drawX);
      // 渲染层先到终点时立刻切回待机帧，不等下一次 World tick 改 action。
      const settledSprite = arrived ? (a.idleSprite || a.sprite) : null;
      const frames = settledSprite ? [settledSprite] : (Array.isArray(a.frames) && a.frames.length ? a.frames : [a.sprite]);
      const frame = settledSprite ? 0 : Math.floor((Date.now() - (Number(a.startedAt) || Date.now())) / (Number(a.actionMs) || 220));
      const sprite = frames[((frame % frames.length) + frames.length) % frames.length] || a.sprite;
      drawSprite(image(sprite), drawX, g, Number(a.scale) || 0.2, drawX * 11, 'animal', a.dir < 0);
    }
  }

  if (showTop) for (const f of furniture) if (f.layer === 'top') drawSprite(image(f.sprite), Number(f.x), g, Number(f.scale) || 1, Number(f.x) * 19, 'decor');
  if (showTop) for (const w of weeds) if (w.layer === 'top') drawSprite(image(w.sprite), Number(w.x), g, 1, Number(w.x) * 13, 'crop');
  if (showTop) for (const p of state.plots || []) {
    if (p.layer !== 'top') continue;
    const ci = cropInfo(p);
    if (ready(ci.img)) drawSprite(ci.img, Number(p.x), g, 1, Number(p.id) * 1.7, 'crop');
  }

  if (showBg) for (const p of state.plots || []) {
    if (!dripVisible(p)) continue;
    const ci = cropInfo(p);
    if (!ci.h) continue;
    const stage = ci.h >= 28 * Z ? 4 : ci.h >= 20 * Z ? 3 : ci.h >= 12 * Z ? 2 : 1;
    const frame = String(Math.floor(now / 80) % DRIP_FRAMES).padStart(2, '0');
    const drip = image('water_drip' + stage + '_' + frame);
    if (!ready(drip)) continue;
    const dw = drip.naturalWidth * Z * (Number(state?.waterFx?.scale) || 0.6);
    const dh = drip.naturalHeight * Z * (Number(state?.waterFx?.scale) || 0.6);
    const off = ((Number(p.id) % 3) - 1) * ci.w * 0.18;
    ctx.globalAlpha = 0.9;
    ctx.drawImage(drip, Number(p.x) * W + off - dw / 2, g - ci.h + 2, dw, dh);
    ctx.globalAlpha = 1;
  }

  if (showBg) {
  const drops = Array.isArray(state.drops) ? state.drops : [];
  const dropIds = new Set();
  for (const d of drops) {
    const id = Number(d.id);
    dropIds.add(id);
    let a = dropAnims.get(id);
    if (!a) {
      a = { born: now, fromX: Number(d.fromX ?? d.x) || Number(d.x) || 0 };
      dropAnims.set(id, a);
    }
    const icon = image(state.itemIcons?.[d.item] || state.itemIcons?.[d.crop] || ('icon_item_' + d.crop));
    if (!ready(icon)) continue;
    const size = 32 * Z * (Number(state.dropScale) || 1);
    const age = (now - a.born) / 1000;
    let x = Number(d.x) * W;
    let y = g - size - 2;
    if (age < 0.5) {
      const t = age / 0.5;
      x = a.fromX * W + (x - a.fromX * W) * t;
      y = (g - size - 32) + 32 * t - 34 * Math.sin(Math.PI * t);
    } else {
      y += Math.sin((age - 0.5) * 4.2) * 1.5 - 2;
    }
    ctx.globalAlpha = 0.65;
    ctx.fillStyle = '#000';
    ctx.beginPath();
    ctx.ellipse(x, g + 1, size * 0.28, 2.5, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.drawImage(icon, x - size / 2, y, size, size);
  }
  for (const id of [...dropAnims.keys()]) if (!dropIds.has(id)) dropAnims.delete(id);

  for (let i = particles.length - 1; i >= 0; i -= 1) {
    const p = particles[i];
    const age = (now - p.born) / 1000;
    if (age * 1000 >= p.life) { particles.splice(i, 1); continue; }
    const img = image(p.name);
    if (!ready(img)) continue;
    const px = p.x * W + p.vx * 130 * age;
    const py = p.y + p.vy * 130 * age + 320 * age * age;
    ctx.globalAlpha = Math.max(0, 1 - (age * 1000) / p.life);
    ctx.drawImage(img, px - p.size / 2, py - p.size / 2, p.size, p.size);
    ctx.globalAlpha = 1;
  }

  for (let i = splashes.length - 1; i >= 0; i -= 1) {
    if (!drawFrames(splashes[i], now)) splashes.splice(i, 1);
  }

  for (let i = collectFx.length - 1; i >= 0; i -= 1) {
    const e = collectFx[i];
    const t = (now - e.born) / e.ms;
    if (t >= 1) { collectFx.splice(i, 1); continue; }
    const img = image(e.icon);
    if (!ready(img)) continue;
    const size = 32 * Z * (Number(state.dropScale) || 1) * (1 - 0.55 * t);
    const x = e.x * W + (e.toX * W - e.x * W) * t;
    const y = g - size - 2 - 0.32 * H * Math.sin(Math.PI * t);
    ctx.globalAlpha = 1 - 0.15 * t;
    ctx.drawImage(img, x - size / 2, y, size, size);
    ctx.globalAlpha = 1;
  }
  }
}

function loop(now) {
  draw(now);
  requestAnimationFrame(loop);
}

setInterval(loadState, 100);
window.addEventListener('resize', resize);
resize();
loadState();
requestAnimationFrame(loop);
