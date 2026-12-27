/**
 * 设置页(与 浏览/队列/视觉 同级抽屉标签):缓存位置 / 占用 / 清理缓存 / 是否连译文一起清。
 *
 * 磁盘缓存只在安装版可用:通过 preload 的 vmpShell.cacheInfo/cacheClear/cacheChooseDir
 * 走主进程(session.clearCache + dialog)。网页版没有 Electron API,降级为只清内存缓存,
 * 并提示「网页版缓存由浏览器管理」。
 */
import { player } from './player.js';
import { getQueueLimit, setQueueLimit, QUEUE_LIMIT_MIN, QUEUE_LIMIT_MAX, QUEUE_LIMIT_DEFAULT } from './queue-limit.js';
import { fetchUpdateInfo } from './update.js';
import {
  ACTIONS, getBindings, setBinding, resetBindings, comboLabel,
  beginCapture, onChange, initKeybindings, actionName,
  getGlobals, setGlobal, toAccelerator, hasModifier,
} from './keybindings.js';

const TRANS_KEY = 'vmp.lyricTrans.v1';
const FALLBACK_VERSION = '1.2.7';

let el = {};
let toastFn = (msg, warn) => {};

/** 译文缓存条数(按曲目 id/hash 计数) */
function transCount() {
  try {
    const s = JSON.parse(localStorage.getItem(TRANS_KEY) || '{}');
    return s && s.cache && typeof s.cache === 'object' ? Object.keys(s.cache).length : 0;
  } catch {
    return 0;
  }
}

function clearTranslationCache() {
  try {
    const s = JSON.parse(localStorage.getItem(TRANS_KEY) || '{}');
    s.cache = {};
    localStorage.setItem(TRANS_KEY, JSON.stringify(s));
    return true;
  } catch {
    return false;
  }
}

function renderDir(dir, custom) {
  el.cacheDir.textContent = dir || '—';
  el.cacheDir.title = dir || '';
  el.cacheDir.dataset.custom = custom ? '1' : '0';
}

async function refreshCacheInfo() {
  const shell = window.vmpShell || {};
  el.transCount.textContent = String(transCount());
  if (typeof shell.cacheInfo !== 'function') {
    // 浏览器模式:磁盘缓存由浏览器管理
    renderDir('由浏览器管理（网页版）', false);
    el.cacheSize.textContent = '—';
    el.chooseDir.disabled = true;
    el.hint.textContent = '网页版的磁盘缓存由浏览器管理，无法在这里查看或更改；安装版会显示实际缓存目录与占用。';
    return;
  }
  try {
    const info = await shell.cacheInfo();
    if (!info?.ok) return;
    renderDir(info.dir, info.custom);
    el.cacheSize.textContent = `${info.size} MB`;
    if (info.version) el.version.textContent = `v${info.version}`;
    el.chooseDir.disabled = false;
    el.hint.textContent = '更改缓存位置后需重启应用生效；缓存目录只存放播放过的音频片段与页面资源。';
  } catch {
    el.cacheSize.textContent = '读取失败';
  }
}

// ---------- 键位设置(只在设置页「键位」组内交互,分发逻辑在 keybindings.js) ----------
function keyRowHtml(a, bindings, globals, globalSupported) {
  const combo = bindings[a.id];
  const custom = combo !== a.def;
  const isGlobal = !!globals[a.id];
  const canGlobal = !!combo && !!toAccelerator(combo);
  const globalDisabled = !globalSupported || !canGlobal;
  let gTip;
  if (!globalSupported) gTip = '全局热键仅安装版可用（网页版无法在后台捕获系统按键）';
  else if (!combo) gTip = '请先绑定键位，再开启全局热键';
  else if (!canGlobal) gTip = '该键位不支持设为全局热键';
  else if (!hasModifier(combo)) gTip = '注意：单键设为全局会拦截其它程序对该键的输入';
  else gTip = '开启后 REKG 失焦 / 最小化时也能触发（前台仍由页面快捷键处理）';
  return `<div class="set-key-row">
    <div class="set-key-name">${a.name}</div>
    <button class="set-key-btn${custom ? ' custom' : ''}${combo ? '' : ' empty'}" data-action="${a.id}"
      data-combo="${combo}" title="点击后按下新组合键（Esc 取消，Backspace 清除）">${comboLabel(combo)}</button>
    <label class="set-key-global${isGlobal ? ' on' : ''}${isGlobal && combo && !hasModifier(combo) ? ' warn' : ''}${globalDisabled ? ' disabled' : ''}" title="${gTip}">
      <input type="checkbox" class="set-key-global-cb" data-action="${a.id}"${isGlobal ? ' checked' : ''}${globalDisabled ? ' disabled' : ''}>
      <span>全局</span>
    </label>
  </div>`;
}

function updateKeyGlobalHint() {
  if (!el.keyGlobalHint) return;
  const supported = typeof window.vmpShell?.setGlobalKeys === 'function';
  if (!supported) {
    el.keyGlobalHint.textContent = '全局热键仅安装版可用；网页版的全局开关置灰。';
    return;
  }
  const st = window.__APP_KEYS?.globalStatus;
  if (st && Array.isArray(st.failed) && st.failed.length) {
    el.keyGlobalHint.textContent = `全局热键注册失败：${st.failed.map((id) => actionName(id)).join('、')}（可能被系统或其它程序占用）`;
  } else if (st && st.count > 0) {
    el.keyGlobalHint.textContent = st.focused
      ? '全局热键已保存：REKG 失焦 / 最小化后生效（前台仍由页面快捷键处理）。'
      : `已在后台注册 ${st.count} 个全局热键。`;
  } else {
    el.keyGlobalHint.textContent = '全局热键仅在本应用失焦 / 最小化时生效；单键设为全局会抢占其它程序的该按键。';
  }
}

function renderKeyRows() {
  const list = el.keyList;
  if (!list) return;
  const bindings = getBindings();
  const globals = getGlobals();
  const globalSupported = typeof window.vmpShell?.setGlobalKeys === 'function';
  list.innerHTML = ACTIONS.map((a) => keyRowHtml(a, bindings, globals, globalSupported)).join('');
  // 合并而非覆盖:__APP_KEYS 里还有 last(最近命中的动作)与 capturing(录制态)
  window.__APP_KEYS = { ...(window.__APP_KEYS || {}), bindings, globals, globalSupported };
  updateKeyGlobalHint();
}

function confirmKey(result, actionId) {
  if (!result || result.canceled) return renderKeyRows();
  const btn = el.keyList?.querySelector(`.set-key-btn[data-action="${CSS.escape(actionId)}"]`);
  if (result.cleared) {
    setBinding(actionId, '');
    return renderKeyRows();
  }
  const r = setBinding(actionId, result.combo);
  if (!r.ok) {
    if (r.reason === 'conflict') toastFn(`「${comboLabel(r.combo)}」已用于「${r.who}」，先改掉那个再绑`, true);
    else if (r.reason === 'reserved') toastFn(`「${comboLabel(r.combo)}」是界面/系统保留键，换一个`, true);
    else toastFn('这个键位不能绑定', true);
    if (btn) btn.classList.remove('capturing');
    renderKeyRows();
    return;
  }
  renderKeyRows();
  if (getGlobals()[actionId] && !hasModifier(result.combo)) {
    toastFn(`注意：「${comboLabel(result.combo)}」是单键全局热键，会拦截其它程序对该键的输入`, true);
  } else {
    toastFn(`「${actionName(actionId)}」已改为 ${comboLabel(result.combo)}`);
  }
}

function bindKeyList() {
  el.keyList?.addEventListener('click', (e) => {
    const btn = e.target.closest?.('.set-key-btn');
    if (!btn) return;
    const actionId = btn.dataset.action;
    el.keyList.querySelectorAll('.set-key-btn').forEach((b) => {
      if (b !== btn) b.classList.remove('capturing');
      if (b !== btn) b.textContent = comboLabel(b.dataset.combo);
    });
    btn.classList.add('capturing');
    btn.textContent = '按键中…';
    beginCapture(actionId, (result) => confirmKey(result, actionId));
  });
  el.keyList?.addEventListener('change', (e) => {
    const cb = e.target.closest?.('.set-key-global-cb');
    if (!cb) return;
    const actionId = cb.dataset.action;
    const on = !!cb.checked;
    const r = setGlobal(actionId, on);
    if (!r.ok) {
      if (r.reason === 'unbound') toastFn('请先给这个动作绑定键位', true);
      else if (r.reason === 'unsupported') toastFn('该键位不支持设为全局热键', true);
      else toastFn('无法设置全局热键', true);
      renderKeyRows();
      return;
    }
    renderKeyRows();
    if (on) {
      const combo = getBindings()[actionId];
      if (combo && !hasModifier(combo)) {
        toastFn(`注意：单键「${comboLabel(combo)}」设为全局会拦截其它程序对该键的输入`, true);
      } else {
        toastFn(`「${actionName(actionId)}」全局热键已开启（应用失焦后生效）`);
      }
    } else {
      toastFn(`「${actionName(actionId)}」全局热键已关闭`);
    }
  });
}

/** 导出:切到设置页时刷新一次(缓存大小/译文条数会变,更新检查走 10 分钟缓存) */
export function refreshSettings() {
  if (!el.root) return;
  refreshCacheInfo();
  checkUpdate({ auto: true });
  renderKeyRows(); // 键位可能被上次会话/外部改动过,进页面按内存真值重绘
}

// ---------- 检查更新 ----------
// 只提示 + 打开 Release 页,不下载不安装;结果同时挂到 window.__APP_UPDATE 供测试断言
function setUpdateState(state, text, detail) {
  if (!el.updateState) return;
  el.updateState.dataset.state = state;
  el.updateState.textContent = text || '';
  el.updateState.title = detail || '';
  // 合并写入(别整个覆盖,last 里存着检查结果供「前往下载」用)
  window.__APP_UPDATE = { ...(window.__APP_UPDATE || {}), state, text: text || '' };
}

async function checkUpdate({ auto = false } = {}) {
  if (el.updateBtn) el.updateBtn.disabled = true;
  if (!auto) setUpdateState('checking', '正在检查…');
  const info = await fetchUpdateInfo({ refresh: !auto });
  if (el.updateBtn) el.updateBtn.disabled = false;
  // 合并写入:auto 模式没走 setUpdateState,这里不能假设对象已存在
  window.__APP_UPDATE = { ...(window.__APP_UPDATE || {}), last: info };

  if (info?.ok === false) {
    setUpdateState('error', `检查失败：${info.error || '未知原因'}`, info.error);
    return info;
  }
  if (!info?.latest) {
    setUpdateState('error', '检查失败：未取到版本号');
    return info;
  }
  if (info.current) el.version.textContent = `v${info.current}`;
  if (info.hasUpdate) {
    if (el.updateOpen) el.updateOpen.hidden = false;
    setUpdateState('update', `发现新版本 v${info.latest}（当前 v${info.current}）`, info.url);
  } else {
    if (el.updateOpen) el.updateOpen.hidden = true;
    setUpdateState('latest', `已是最新（v${info.current}）`);
  }
  return info;
}

async function openRelease() {
  const url = window.__APP_UPDATE?.last?.url;
  if (!url) {
    toastFn('版本信息还没有取到，请先点「检查更新」', true);
    return;
  }
  const shell = window.vmpShell || {};
  if (typeof shell.openExternal === 'function') {
    const r = await shell.openExternal(url);
    if (!r?.ok) toastFn('打开下载页失败：' + (r?.error || '未知错误'), true);
    return;
  }
  window.open(url, '_blank', 'noopener');
}

async function chooseDir() {
  const shell = window.vmpShell || {};
  if (typeof shell.cacheChooseDir !== 'function') {
    toastFn('网页版无法更改缓存位置', true);
    return;
  }
  const r = await shell.cacheChooseDir();
  if (r?.canceled) return;
  if (!r?.ok) {
    toastFn('更改失败：' + (r?.error || '未知错误'), true);
    return;
  }
  renderDir(r.dir, true);
  toastFn('缓存位置已保存，重启应用后生效');
}

async function clearCache() {
  const withTrans = !!el.clearTrans?.checked;
  const shell = window.vmpShell || {};
  let freed = 0;
  let diskSupported = typeof shell.cacheClear === 'function';
  if (diskSupported) {
    try {
      const r = await shell.cacheClear();
      if (!r?.ok) {
        toastFn('清理失败：' + (r?.error || '未知错误'), true);
        return;
      }
      freed = Math.max(0, Math.round(((r.before || 0) - (r.after || 0)) * 10) / 10);
    } catch {
      toastFn('清理失败：主进程无响应', true);
      return;
    }
  }
  // 内存取链缓存与译文缓存(可选)都在渲染进程侧清
  player.clearUrlCache();
  if (withTrans) clearTranslationCache();
  if (withTrans) el.clearTrans.checked = false;
  refreshCacheInfo();
  if (!diskSupported) toastFn('网页版缓存由浏览器管理，已清理内存缓存');
  else toastFn(freed > 0 ? `已清理缓存约 ${freed} MB` : '缓存已清理');
}

// ---------- 播放队列上限 ----------
function applyQueueLimit(n, note) {
  const limit = setQueueLimit(n);
  if (el.queueLimit) el.queueLimit.value = String(limit);
  if (el.queueLimitState) el.queueLimitState.textContent = `${note || '已保存'}：当前上限 ${limit} 首`;
  window.__APP_QUEUE_LIMIT = limit; // 测试标记
  toastFn(`${note || '队列上限已保存'}：${limit} 首`);
  return limit;
}

function saveQueueLimit() {
  const raw = el.queueLimit?.value;
  const n = Number(raw);
  if (!Number.isFinite(n) || String(raw).trim() === '') {
    toastFn(`请输入 ${QUEUE_LIMIT_MIN}–${QUEUE_LIMIT_MAX} 之间的数字`, true);
    return;
  }
  const limit = setQueueLimit(n); // 越界钳制
  applyQueueLimit(limit, limit === Math.floor(n) ? '队列上限已保存' : '已按范围自动调整并保存');
}

/** 初始化设置页(ui.js 的 initUI 调用一次) */
export function initSettingsPane(container, { toast } = {}) {
  if (!container) return;
  toastFn = typeof toast === 'function' ? toast : toastFn;
  el = { root: container };
  container.innerHTML = `
    <div class="settings-view">
      <div class="view-title">设置<span class="sub">缓存与数据</span></div>
      <div class="settings-group">
        <div class="settings-group-title">缓存</div>
        <div class="settings-row">
          <div class="settings-label">位置</div>
          <div class="settings-value" id="set-cache-dir">读取中…</div>
        </div>
        <div class="settings-row">
          <div class="settings-label">占用</div>
          <div class="settings-value" id="set-cache-size">统计中…</div>
        </div>
        <div class="settings-actions">
          <button class="chip" id="set-cache-refresh">刷新</button>
          <button class="chip" id="set-cache-choose">更改位置…</button>
        </div>
        <div class="settings-hint" id="set-cache-hint"></div>
        <label class="settings-check" for="set-clear-trans">
          <input type="checkbox" id="set-clear-trans">
          <span>同时清理 AI 歌词译文缓存（<span id="set-trans-count">0</span> 首）</span>
        </label>
        <div class="settings-actions">
          <button class="btn-accent" id="set-clear-btn">清理缓存</button>
        </div>
        <div class="settings-hint">清理磁盘缓存不会影响登录态、队列、歌单与本地导入的音乐。</div>
      </div>
      <div class="settings-group">
        <div class="settings-group-title">播放队列</div>
        <div class="settings-row">
          <div class="settings-label">队列上限</div>
          <div class="settings-value">
            <input type="number" class="settings-input" id="set-queue-limit" min="${QUEUE_LIMIT_MIN}" max="${QUEUE_LIMIT_MAX}" step="100" value="${QUEUE_LIMIT_DEFAULT}">
            <span class="settings-unit">首</span>
          </div>
        </div>
        <div class="settings-actions">
          <button class="chip" id="set-queue-limit-save">保存</button>
          <button class="chip" id="set-queue-limit-reset">恢复默认</button>
        </div>
        <div class="settings-hint">默认 ${QUEUE_LIMIT_DEFAULT} 首（${QUEUE_LIMIT_MIN}–${QUEUE_LIMIT_MAX}）。只限制新增入队，不会裁剪已有队列。</div>
        <div class="settings-hint" id="set-queue-limit-state"></div>
      </div>
      <div class="settings-group">
        <div class="settings-group-title">键位</div>
        <div class="settings-hint">点右侧按键后按下新组合键即生效；Esc 取消，Backspace / Delete 清除绑定。输入框内不触发，播放 / 切歌 / 音量以外的界面手势不受影响。右侧「全局」勾选后，REKG 失焦 / 最小化时也能触发。</div>
        <div class="set-key-list" id="set-key-list"></div>
        <div class="settings-hint" id="set-key-global-hint"></div>
        <div class="settings-actions">
          <button class="chip" id="set-key-reset">恢复默认键位</button>
        </div>
      </div>
      <div class="settings-group">
        <div class="settings-group-title">关于</div>
        <div class="settings-row">
          <div class="settings-label">版本</div>
          <div class="settings-value" id="set-version">v${FALLBACK_VERSION}</div>
        </div>
        <div class="settings-row">
          <div class="settings-label">数据源</div>
          <div class="settings-value">酷狗音乐 + 网易云音乐 + QQ 音乐（本地 API）</div>
        </div>
        <div class="settings-actions">
          <button class="chip" id="set-update-check">检查更新</button>
          <button class="chip" id="set-update-open" hidden>前往下载</button>
        </div>
        <div class="settings-hint" id="set-update-state">进入设置页时自动检查一次</div>
      </div>
    </div>`;
  el.cacheDir = container.querySelector('#set-cache-dir');
  el.cacheSize = container.querySelector('#set-cache-size');
  el.hint = container.querySelector('#set-cache-hint');
  el.clearTrans = container.querySelector('#set-clear-trans');
  el.transCount = container.querySelector('#set-trans-count');
  el.chooseDir = container.querySelector('#set-cache-choose');
  el.version = container.querySelector('#set-version');
  el.updateBtn = container.querySelector('#set-update-check');
  el.updateOpen = container.querySelector('#set-update-open');
  el.updateState = container.querySelector('#set-update-state');
  el.keyList = container.querySelector('#set-key-list');
  el.keyGlobalHint = container.querySelector('#set-key-global-hint');
  el.queueLimit = container.querySelector('#set-queue-limit');
  el.queueLimitState = container.querySelector('#set-queue-limit-state');
  container.querySelector('#set-cache-refresh')?.addEventListener('click', refreshCacheInfo);
  el.chooseDir?.addEventListener('click', chooseDir);
  container.querySelector('#set-clear-btn')?.addEventListener('click', clearCache);
  el.updateBtn?.addEventListener('click', () => checkUpdate());
  el.updateOpen?.addEventListener('click', openRelease);
  container.querySelector('#set-queue-limit-save')?.addEventListener('click', saveQueueLimit);
  container.querySelector('#set-queue-limit-reset')?.addEventListener('click', () => {
    if (el.queueLimit) el.queueLimit.value = String(QUEUE_LIMIT_DEFAULT);
    applyQueueLimit(QUEUE_LIMIT_DEFAULT, '已恢复默认上限');
  });
  if (el.queueLimit) el.queueLimit.value = String(getQueueLimit());
  window.__APP_QUEUE_LIMIT = getQueueLimit(); // 测试标记
  container.querySelector('#set-key-reset')?.addEventListener('click', () => {
    resetBindings();
    renderKeyRows();
    toastFn('键位已恢复默认');
  });
  initKeybindings(); // 幂等:页面在设置页被打开前也可能要用快捷键
  bindKeyList();
  renderKeyRows();
  onChange(() => renderKeyRows());
  window.addEventListener('vmp:key-global-status', () => updateKeyGlobalHint());
  refreshCacheInfo();
}
