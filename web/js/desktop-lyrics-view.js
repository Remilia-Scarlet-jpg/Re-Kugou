/**
 * 桌面歌词小窗:接收主窗节流快照 + 本地时间外推高亮(不等逐帧)。
 *
 * 协议(vmp-desktop-lyrics-v1):hello 请求全量 / state 主窗快照 / bye 关闭 /
 * heartbeat 2s(带窗口位置,主窗持久化)/ setFx 回写主窗 fx(字号/透明度单一写入口)。
 * 7s 无消息自关(主窗关闭或后台节流兜底);顶部手柄 window.moveBy 拖动
 * (对同源 opener 窗口有效)。
 * 测试标记:__APP_DESKTOP_LYRICS / __APP_LYRIC_RX_COUNT / __APP_DL_STATE。
 */
import { findLineIndex } from './lyrics.js';
import {
  BUILTIN_POS,
  posFromFraction, currentFraction, loadCustomPos, saveCustomPos, isWindowResizeEdge,
} from './dl-position.js';

const CHANNEL = 'vmp-desktop-lyrics-v1';
const HEARTBEAT_MS = 2000;
const SELF_CLOSE_MS = 7000;

const el = {
  root: document.getElementById('dl-root'),
  drag: document.getElementById('dl-drag'),
  current: document.getElementById('dl-current'),
  trans: document.getElementById('dl-trans'),
  next: document.getElementById('dl-next'),
  fontDown: document.getElementById('dl-font-down'),
  fontUp: document.getElementById('dl-font-up'),
  opacity: document.getElementById('dl-opacity'),
  pos: document.getElementById('dl-pos'),
  posMenu: document.getElementById('dl-pos-menu'),
  posGrid: document.getElementById('dl-pos-grid'),
  posName: document.getElementById('dl-pos-name'),
  posSave: document.getElementById('dl-pos-save'),
  posList: document.getElementById('dl-pos-list'),
  lock: document.getElementById('dl-lock'),
  close: document.getElementById('dl-close'),
};

const bc = new BroadcastChannel(CHANNEL);
let lastMsgAt = Date.now();
let snapshot = null;
let lastLineIdx = -1;
let lastHash = '';
let lastText = '';
let dragging = false; // 用户拖动透明度滑杆时,快照流不得回写顶回
let locked = false;   // 锁定态(状态来自主窗快照/广播;ES 模块严格模式,必须先声明

window.__APP_DESKTOP_LYRICS = '1';
window.__APP_LYRIC_RX_COUNT = 0;
window.__APP_DL_LOCKED = '0'; // 测试标记:锁定 = 主窗已让小窗鼠标穿透(安装版)

// Electron 模式(preload 注入):页面透明化(无边框透明置顶窗)
if (window.__APP_CONFIG__?.electron) {
  document.documentElement.dataset.electron = '1';
  window.__APP_DL_ELECTRON = '1';
}

/** 锁定态:这里只负责「外观」。**鼠标穿透的命中判定在 Electron 主进程**——
 *  它用 screen.getCursorScreenPoint() 自己轮询(顶部控制条命中带 ‖ 窗内 2s 内动过鼠标),
 *  再通过 dl:hit 把「现在能不能点」推给本窗口。之所以不在这里判:
 *  setIgnoreMouseEvents(true,{forward:true}) 的 mousemove 转发在 Windows 透明无边框窗上
 *  实测收不到(先生反馈「锁上后小窗的 🔒 点不到,只能回主窗解锁」就是这个原因)。
 *  浏览器 popup 没有穿透能力 → 控件恒为可点可见,这里只把 🔒 图标与拖拽开关切过去。 */
let hitActive = true; // 主进程下发的可点状态(浏览器模式恒 true)

function applyHit(next) {
  hitActive = !!next;
  window.__APP_DL_HIT = hitActive;
  document.documentElement.dataset.hit = hitActive ? '1' : '0';
}

function applyLock(next) {
  locked = !!next;
  window.__APP_DL_LOCKED = locked ? '1' : '0';
  document.documentElement.dataset.locked = locked ? '1' : '0';
  if (el.lock) {
    el.lock.textContent = locked ? '🔒' : '🔓';
    el.lock.title = locked
      ? '已锁定(鼠标不动时整窗穿透;把鼠标移到本条控制条上即可点击解锁)'
      : '锁定(锁定后鼠标不动时整窗穿透,鼠标移进顶部控制条就能点回来)';
  }
  // 浏览器模式没有穿透:控件常显常可点,不做淡出
  if (!window.vmpShell?.onDlHit) applyHit(!locked);
  if (locked) setPosMenu(false); // 锁定时收起位置预设菜单(否则会残留一块可点浮层)
}

// 命中状态由主进程推送(install 一次;浏览器模式下 vmpShell.onDlHit 不存在)
window.vmpShell?.onDlHit?.((hit) => applyHit(hit));

// ---------- 快照应用 ----------
function applySnapshot(s) {
  snapshot = s;
  if (typeof s.locked === 'boolean') applyLock(s.locked);
  window.__APP_LYRIC_RX_COUNT++;
  window.__APP_DL_STATE = {
    hash: s.hash, title: s.title, artist: s.artist,
    lyricLoaded: s.lyricLoaded, playing: s.playing, lineCount: s.lyric.length,
  };
  // 小窗只展示当前句 / 译文 / 下一句(2026-11-17 先生要求),不再写歌名与页脚信息
  // 拖动中不覆盖:快照流 150ms 一次,否则顶回滑杆/字号(连点后回声带同值,收敛一致)
  if (!dragging) {
    document.documentElement.style.setProperty('--dl-font-size', `${s.fontSize}px`);
    document.documentElement.style.setProperty('--dl-opacity', String(s.opacity));
    el.opacity.value = String(s.opacity);
  }
  // 颜色 / 译文大小:与拖动无关,每帧都可写(2026-11-19 新增,视觉面板「桌词」组可调)
  // 当前句字号(2026-12-27 新增,视觉面板「桌词」组可调;此前固定 24px)
  if (Number.isFinite(s.curFontSize)) {
    document.documentElement.style.setProperty('--dl-cur-size', `${s.curFontSize}px`);
  }
  if (Number.isFinite(s.transFontSize)) {
    document.documentElement.style.setProperty('--dl-trans-size', `${s.transFontSize}px`);
  }
  // 配色开关:colorDl 关 → 移除变量,回退 desktop-lyrics.css 里的默认色
  const useColor = s.colorDl !== false;
  if (useColor && typeof s.lyricColor === 'string') {
    document.documentElement.style.setProperty('--lyric-primary', s.lyricColor);
  } else {
    document.documentElement.style.removeProperty('--lyric-primary');
  }
  if (useColor && typeof s.transColor === 'string') {
    document.documentElement.style.setProperty('--dl-trans-color', s.transColor);
  } else {
    document.documentElement.style.removeProperty('--dl-trans-color');
  }
}

// ---------- 外推高亮渲染(100ms 节拍,外推平滑) ----------
function render() {
  if (!snapshot) return;
  const pb = snapshot.playback;
  const cap = Number.isFinite(pb.duration) && pb.duration > 0 ? pb.duration + 0.12 : Infinity;
  const t = Math.min(
    pb.time + (snapshot.playing ? (Date.now() - pb.receivedAt) / 1000 * pb.rate : 0),
    cap
  );
  const idx = findLineIndex(snapshot.lyric, t);
  const hash = snapshot.hash;
  if (idx === lastLineIdx && hash === lastHash) return;
  lastLineIdx = idx;
  lastHash = hash;
  const line = idx >= 0 ? snapshot.lyric[idx] : null;
  const nextLine = idx >= 0 && idx + 1 < snapshot.lyric.length ? snapshot.lyric[idx + 1] : null;
  const curText = line ? line.text : (snapshot.lyricLoaded ? '' : '暂无歌词');
  const curTrans = line?.trans || '';
  // 译文也算「换句」信号:同一句补上译文时要重放淡入
  const sig = `${curText}\u0001${curTrans}`;
  if (sig !== lastText) {
    lastText = sig;
    el.current.classList.remove('reenter');
    void el.current.offsetWidth; // 强制 reflow 重启动画
    el.current.classList.add('reenter');
  }
  el.current.textContent = curText;
  el.trans.textContent = curTrans;
  el.current.classList.toggle('nodata', !line && !snapshot.lyricLoaded);
  el.next.textContent = nextLine ? nextLine.text : '';
}
setInterval(render, 100);

// ---------- 通道 ----------
bc.onmessage = (e) => {
  const m = e.data || {};
  lastMsgAt = Date.now();
  if (m.type === 'state') applySnapshot(m.snapshot);
  else if (m.type === 'lock') applyLock(m.locked);
  else if (m.type === 'dl-place') applyBuiltinPos(m.pos);
  else if (m.type === 'dl-place-custom') applyCustomPos(m.item);
  else if (m.type === 'dl-save-pos') {
    if (saveCurrentAsPreset(m.name)) bc.postMessage({ type: 'dl-pos-changed' });
  }
  else if (m.type === 'dl-pos-changed') renderCustomPos();
  else if (m.type === 'bye') window.close();
};

bc.postMessage({ type: 'hello' }); // 就绪:请求全量快照
function sendHeartbeat() {
  bc.postMessage({
    type: 'heartbeat',
    x: window.screenX, y: window.screenY,
    w: window.outerWidth, h: window.outerHeight,
  });
}
setInterval(sendHeartbeat, HEARTBEAT_MS);

// 7s 无消息自关
setInterval(() => {
  if (Date.now() - lastMsgAt > SELF_CLOSE_MS) window.close();
}, 1000);

// ---------- 拖动(顶部手柄;控件点击不触发) ----------
// 2026-12-27 起 Electron 与浏览器统一走 JS 拖动(pointer 事件 + 主进程 setBounds / 浏览器 window.moveTo)。
// 旧版 Electron 用 -webkit-app-region:drag 走系统移动循环,而主进程拖动期间会高频调
// setAlwaysOnTop(SetWindowPos)—— 两者冲突会让拖动偶发失效;改 JS 拖动后可完全避开系统移动循环。
// @see electron/main.js 的 dlDragging 守护(拖动期间不调 setAlwaysOnTop)
let dragStart = null;
let dragMoved = false; // 区分「点击」与「拖动」:没真的移动时 pointerup 不强制上报
// 统一移动入口:Electron 走主进程 setBounds(显式带固定尺寸,避开 150% DPI 累积舍入),
// 浏览器 popup 走 window.moveTo。
function moveDlWindowTo(x, y) {
  const nx = Math.round(x);
  const ny = Math.round(y);
  if (window.__APP_CONFIG__?.electron && window.vmpShell?.dlMoveTo) {
    window.vmpShell.dlMoveTo(nx, ny);
  } else {
    window.moveTo(nx, ny);
  }
}
el.drag.addEventListener('pointerdown', (e) => {
  if (locked) return; // 锁定后禁止拖动(安装版整窗穿透,浏览器模式靠这里挡)
  if (e.button !== 0) return;
  if (e.target.closest('button, input')) return;
  // 窗口可调整大小(2026-12-27 恢复):落在边缘 8px 的按下交给系统 resize,不启动拖动
  if (window.__APP_CONFIG__?.electron && isWindowResizeEdge(e.clientX, e.clientY, window.innerWidth, window.innerHeight)) return;
  dragStart = { x: e.screenX, y: e.screenY, winX: window.screenX, winY: window.screenY };
  dragMoved = false;
  el.drag.setPointerCapture(e.pointerId);
  document.documentElement.dataset.dragging = '1';
});
el.drag.addEventListener('pointermove', (e) => {
  if (!dragStart) return;
  const nx = dragStart.winX + (e.screenX - dragStart.x);
  const ny = dragStart.winY + (e.screenY - dragStart.y);
  if (!dragMoved && Math.abs(nx - dragStart.winX) < 1 && Math.abs(ny - dragStart.winY) < 1) return;
  dragMoved = true;
  moveDlWindowTo(nx, ny);
});
const endDrag = () => {
  if (!dragStart) return;
  dragStart = null;
  document.documentElement.dataset.dragging = '0';
  if (dragMoved) sendHeartbeat(); // 位置立即落盘(下次打开回到原处)
};
el.drag.addEventListener('pointerup', endDrag);
el.drag.addEventListener('pointercancel', endDrag);

// ---------- 位置预设(2026-12-27 先生要求:下方居中 / 上方居中 / 居中 / 四角 等,支持自己预设) ----------
// 内置 9 个九宫格位置(基于当前屏幕可用工作区 availWidth/availHeight,自动避开任务栏);
// 自定义预设存 localStorage `vmp.dlPosPresets.v1`,以「可用区内的相对比例 fx/fy」保存,
// 换分辨率/换屏后按当前屏幕重新换算,不会跑到屏幕外。
function moveDlTo(x, y) {
  moveDlWindowTo(x, y);
  window.__APP_DL_POS_LAST = { x: Math.round(x), y: Math.round(y), at: Date.now() };
  setTimeout(sendHeartbeat, 150); // 让主窗尽快把新坐标持久化(不等 2s 心跳)
}

function applyBuiltinPos(id) {
  const f = BUILTIN_POS[id];
  if (!f) return;
  const p = posFromFraction(f[0], f[1]);
  moveDlTo(p.x, p.y);
}
function applyCustomPos(item) {
  if (!item) return;
  const p = posFromFraction(item.fx, item.fy);
  moveDlTo(p.x, p.y);
}

/** 重绘自定义预设列表(名字 + 应用 + 删除) */
function renderCustomPos() {
  if (!el.posList) return;
  el.posList.textContent = '';
  const list = loadCustomPos();
  list.forEach((item, i) => {
    const row = document.createElement('div');
    row.className = 'dl-pos-row';
    const apply = document.createElement('button');
    apply.className = 'chip dl-pos-apply';
    apply.dataset.i = String(i);
    apply.title = '应用自定义位置';
    apply.textContent = item.name;
    const del = document.createElement('button');
    del.className = 'chip dl-pos-del';
    del.dataset.i = String(i);
    del.title = '删除该预设';
    del.textContent = '✕';
    row.append(apply, del);
    el.posList.appendChild(row);
  });
  window.__APP_DL_POS_COUNT = list.length;
}

function setPosMenu(open) {
  if (!el.posMenu) return;
  const next = !!open && !locked; // 锁定态不允许开菜单(整窗穿透也点不到)
  el.posMenu.hidden = !next;
  if (next) renderCustomPos();
}

/** 把桌词当前位置保存为自定义预设(名字空则返回 false) */
function saveCurrentAsPreset(rawName) {
  const name = String(rawName || '').trim().slice(0, 12);
  if (!name) return false;
  const f = currentFraction();
  const list = loadCustomPos().filter((p) => p.name !== name); // 同名覆盖
  list.unshift({ name, fx: f.fx, fy: f.fy });
  saveCustomPos(list);
  renderCustomPos();
  return true;
}

if (el.pos) {
  el.pos.addEventListener('click', () => setPosMenu(el.posMenu.hidden));
  el.posGrid.addEventListener('click', (e) => {
    const btn = e.target.closest('.dl-pos-btn');
    if (!btn) return;
    applyBuiltinPos(btn.dataset.pos);
    setPosMenu(false);
  });
  el.posSave.addEventListener('click', () => {
    if (!saveCurrentAsPreset(el.posName.value)) { el.posName.focus(); return; }
    el.posName.value = '';
    bc.postMessage({ type: 'dl-pos-changed' });
  });
  el.posList.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const list = loadCustomPos();
    const item = list[Number(btn.dataset.i)];
    if (!item) return;
    if (btn.classList.contains('dl-pos-del')) {
      list.splice(Number(btn.dataset.i), 1);
      saveCustomPos(list);
      renderCustomPos();
      bc.postMessage({ type: 'dl-pos-changed' });
      return;
    }
    applyCustomPos(item);
    setPosMenu(false);
  });
  // 点菜单外 / Esc 关闭
  document.addEventListener('pointerdown', (e) => {
    if (el.posMenu.hidden) return;
    if (e.target.closest('#dl-pos-menu') || e.target.closest('#dl-pos')) return;
    setPosMenu(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !el.posMenu.hidden) setPosMenu(false);
  });
  renderCustomPos();
}

// ---------- 控件(本地立即生效 + 回写绝对目标值;主窗回推回声收敛) ----------
const curFont = () => {
  const v = parseFloat(document.documentElement.style.getPropertyValue('--dl-font-size'));
  return Number.isFinite(v) ? v : (snapshot?.fontSize || 40);
};
const fontStep = (d) => {
  const target = Math.min(64, Math.max(24, curFont() + d)); // 以本地实时值递增,连点不失效
  document.documentElement.style.setProperty('--dl-font-size', `${target}px`);
  bc.postMessage({ type: 'setFx', path: 'dlFontSize', value: target });
};
el.fontDown.addEventListener('click', () => fontStep(-2));
el.fontUp.addEventListener('click', () => fontStep(2));
el.opacity.addEventListener('pointerdown', () => { dragging = true; });
el.opacity.addEventListener('pointerup', () => { dragging = false; });
el.opacity.addEventListener('input', () => {
  const v = Number(el.opacity.value);
  document.documentElement.style.setProperty('--dl-opacity', String(v));
  bc.postMessage({ type: 'setFx', path: 'dlOpacity', value: v });
});
el.close.addEventListener('click', () => window.close());
// 锁定请求走主窗(状态与 IPC 都在主窗):小窗只发意图
el.lock?.addEventListener('click', () => bc.postMessage({ type: 'toggle-lock' }));
