/**
 * 键位设置(2026-12-12):播放控制的自定义快捷键。
 *
 * 只覆盖「播放 / 音量 / 切歌」这一组:动作少、误触代价低,也不会跟抽屉、搜索、Esc
 * 这些界面固定手势抢键。组合键按 event.code 记录(与键盘布局无关),修饰键统一顺序
 * Ctrl+Alt+Shift+Meta;空串 = 用户主动清除绑定(不是回退默认)。
 */
import { player } from './player.js';

const STORE_KEY = 'vmp.keybinds.v1';

const MOD_PROPS = [
  ['ctrlKey', 'Ctrl'],
  ['altKey', 'Alt'],
  ['shiftKey', 'Shift'],
  ['metaKey', 'Meta'],
];

/** 动作表:顺序即设置页顺序;repeat=按住不放连发(只有音量需要) */
export const ACTIONS = [
  { id: 'togglePlay', name: '播放 / 暂停', def: 'Space' },
  { id: 'next', name: '下一首', def: 'ArrowRight' },
  { id: 'prev', name: '上一首', def: 'ArrowLeft' },
  { id: 'seekForward', name: '快进 5 秒', def: 'Ctrl+ArrowRight' },
  { id: 'seekBackward', name: '快退 5 秒', def: 'Ctrl+ArrowLeft' },
  { id: 'volumeUp', name: '音量 +5%', def: 'ArrowUp', repeat: true },
  { id: 'volumeDown', name: '音量 -5%', def: 'ArrowDown', repeat: true },
  { id: 'mute', name: '静音切换', def: 'KeyM' },
];

/** 系统 / 界面已经占用的组合:绑上去会双触发或根本拦不住,直接拒绝 */
const RESERVED = new Set([
  'Escape', 'Tab',
  'Ctrl+KeyB', // 右侧抽屉开合(ui.js 固定手势)
  'Ctrl+KeyW', 'Ctrl+KeyT', 'Ctrl+KeyN', 'Ctrl+KeyR', // 浏览器关页/新标签/刷新
  'Alt+F4', 'F5', 'F11', 'F12',
]);

const MOD_CODES = new Set([
  'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight',
  'ShiftLeft', 'ShiftRight', 'MetaLeft', 'MetaRight',
]);

const CODE_LABELS = {
  Space: '空格', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
  Escape: 'Esc', Enter: 'Enter', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Del',
  Home: 'Home', End: 'End', PageUp: 'PgUp', PageDown: 'PgDn', Insert: 'Ins',
  Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\',
  Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backquote: '`',
  NumpadAdd: '+', NumpadSubtract: '-', NumpadMultiply: '*', NumpadDivide: '/',
  NumpadEnter: 'Enter', NumpadDecimal: '.',
};

const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');

// ---------- 读写 / 规范化 ----------
function readStore() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function writeStore(obj) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(obj));
  } catch { /* 存储不可用时静默降级(本次会话内仍生效) */ }
}

/** 盘上覆盖表 + 默认值 → 完整键位表 */
function loadBindings() {
  const ov = readStore();
  const out = {};
  for (const a of ACTIONS) {
    const v = Object.prototype.hasOwnProperty.call(ov, a.id) ? ov[a.id] : a.def;
    out[a.id] = v === null ? '' : (typeof v === 'string' ? v : a.def);
  }
  return out;
}

// 内存真值:keydown 不碰 localStorage;盘只在首次 init 与外部写入后被读
let current = loadBindings();
let index = null;

/** 当前生效的全部键位:{ actionId: 'Ctrl+ArrowRight' | '' } */
export function getBindings() {
  return { ...current };
}

/** 内存真值 → 覆盖表(只落与默认不同的项;清除写 null) */
function persist() {
  const ov = {};
  for (const a of ACTIONS) {
    const v = current[a.id];
    if (v === '') ov[a.id] = null;
    else if (v !== a.def) ov[a.id] = v;
  }
  writeStore(ov);
}

export function actionName(id) {
  return ACTIONS.find((a) => a.id === id)?.name || id;
}

// ---------- 组合串 / 展示 ----------
/** 事件 → 规范化组合串,顺序固定 Ctrl+Alt+Shift+Meta+Code */
function eventCode(e) {
  if (e.code) return e.code;
  if (e.key === ' ') return 'Space';
  if (e.key === 'Escape') return 'Escape';
  if (/^[a-z]$/i.test(e.key)) return 'Key' + e.key.toUpperCase();
  if (/^\d$/.test(e.key)) return 'Digit' + e.key;
  return e.key;
}

function comboFromEvent(e) {
  const mods = MOD_PROPS.filter(([prop]) => e[prop]).map(([, label]) => label);
  return [...mods, eventCode(e)].join('+');
}

function keyLabel(code) {
  if (CODE_LABELS[code]) return CODE_LABELS[code];
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^F\d{1,2}$/.test(code)) return code;
  return code;
}

/** 组合串 → 展示文案(未绑定 / Ctrl + → / 空格) */
export function comboLabel(combo) {
  if (!combo) return '未绑定';
  const parts = String(combo).split('+');
  const code = parts.pop();
  const mods = parts.map((m) => (m === 'Meta' ? (isMac ? 'Cmd' : 'Win') : m));
  return [...mods, keyLabel(code)].join(' + ');
}

// ---------- 分发 ----------
function runAction(id) {
  switch (id) {
    case 'togglePlay': player.toggle(); break;
    case 'next': player.next(); break;
    case 'prev': player.prev(); break;
    case 'seekForward': player.seek(player.getPosition() + 5); break;
    case 'seekBackward': player.seek(player.getPosition() - 5); break;
    case 'volumeUp': player.setVolume(player.volume + 0.05); break;
    case 'volumeDown': player.setVolume(player.volume - 0.05); break;
    case 'mute': player.setMuted(!player.muted); break;
    default: return false;
  }
  // 测试标记:按键确实命中了动作(播放器没队列时也能断言)
  window.__APP_KEYS = { ...(window.__APP_KEYS || {}), last: { action: id, at: Date.now() } };
  return true;
}

function matcher() {
  if (!index) {
    index = new Map();
    for (const [id, combo] of Object.entries(current)) if (combo) index.set(combo, id);
  }
  return index;
}

function onKeyDown(e) {
  if (capturing) return; // 录制中由捕获阶段接管
  if (e.isComposing || e.keyCode === 229) return; // 输入法组合中
  const t = e.target;
  if (t instanceof Element && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;

  const hit = matcher().get(comboFromEvent(e));
  if (!hit) return;
  const act = ACTIONS.find((a) => a.id === hit);
  if (e.repeat && !act?.repeat) return; // 方向键按住连发:切歌/播放只认第一下
  e.preventDefault();
  runAction(hit);
}

// ---------- 录制(设置页「修改」按钮) ----------
let capturing = null;
let captureCb = null;

function captureKey(e) {
  e.preventDefault();
  e.stopImmediatePropagation();
  // code 与 key 双判:部分输入法/合成事件只给其中一个(CDP 合成事件常只有 code)
  const isEsc = e.code === 'Escape' || e.key === 'Escape';
  const isClear = e.code === 'Backspace' || e.code === 'Delete' || e.key === 'Backspace' || e.key === 'Delete';
  if (isEsc && !e.ctrlKey && !e.altKey && !e.metaKey) return finishCapture({ canceled: true });
  if (isClear) return finishCapture({ cleared: true });
  if (MOD_CODES.has(e.code)) return; // 只按了修饰键,继续等真正的键
  if (e.isComposing) return;
  finishCapture({ combo: comboFromEvent(e) });
}

function capturePointer(e) {
  // 点键位按钮本身交给它的 click 处理(边录边取消会来回打架)
  if (e.target instanceof Element && e.target.closest('.set-key-btn')) return;
  finishCapture({ canceled: true });
}

function finishCapture(result) {
  if (!capturing) return;
  capturing = null;
  window.removeEventListener('keydown', captureKey, true);
  document.removeEventListener('pointerdown', capturePointer, true);
  const cb = captureCb;
  captureCb = null;
  syncMarker();
  if (cb && result) {
    try { cb(result); } catch { /* UI 回调异常不影响按键系统 */ }
  }
}

/** 进入录制:下一枚非修饰键写入该动作;Esc 取消,Backspace/Delete 清除 */
export function beginCapture(actionId, cb) {
  if (!ACTIONS.some((a) => a.id === actionId)) return false;
  if (capturing) {
    window.removeEventListener('keydown', captureKey, true);
    document.removeEventListener('pointerdown', capturePointer, true);
  }
  capturing = actionId;
  captureCb = typeof cb === 'function' ? cb : null;
  window.addEventListener('keydown', captureKey, true);
  document.addEventListener('pointerdown', capturePointer, true);
  syncMarker();
  return true;
}

/** 外部取消录制(通知 UI 重绘,不写入键位) */
export function cancelCapture() {
  finishCapture({ canceled: true });
}

// ---------- 变更 ----------
const listeners = new Set();

function syncMarker() {
  window.__APP_KEYS = {
    ...(window.__APP_KEYS || {}),
    bindings: { ...current },
    capturing: capturing || null,
  };
}

function notify() {
  index = null; // 让匹配表下次重建
  syncMarker();
  for (const fn of listeners) {
    try { fn(getBindings()); } catch { /* 订阅方异常不影响其它订阅 */ }
  }
}

/** 订阅键位变化(设置页重绘用);返回取消订阅函数 */
export function onChange(fn) {
  if (typeof fn !== 'function') return () => {};
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * 写入一个键位。
 * @param {string} id 动作 id
 * @param {string} combo 规范化组合串;传空串表示清除绑定
 * @returns {{ok:boolean, reason?:string, who?:string, combo?:string}}
 */
export function setBinding(id, combo) {
  if (!ACTIONS.some((a) => a.id === id)) return { ok: false, reason: 'unknown' };
  const next = typeof combo === 'string' ? combo.trim() : '';
  if (next) {
    if (RESERVED.has(next)) return { ok: false, reason: 'reserved', combo: next };
    const clash = ACTIONS.find((a) => a.id !== id && current[a.id] === next);
    if (clash) return { ok: false, reason: 'conflict', who: clash.name, combo: next };
  }
  current[id] = next;
  persist();
  notify();
  return { ok: true };
}

/** 全部恢复默认(删掉整个覆盖表;新版本新增的默认键位也会一并生效) */
export function resetBindings() {
  try { localStorage.removeItem(STORE_KEY); } catch { /* 忽略 */ }
  current = loadBindings();
  notify();
}

// ---------- 初始化 ----------
let inited = false;

/** 挂全局监听(幂等;main.js 与设置页都会调用) */
export function initKeybindings() {
  if (inited) return;
  inited = true;
  window.addEventListener('keydown', onKeyDown);
  syncMarker();
}
