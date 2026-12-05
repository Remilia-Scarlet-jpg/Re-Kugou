/**
 * 设置页(与 浏览/队列/视觉 同级抽屉标签):缓存位置 / 占用 / 清理缓存 / 是否连译文一起清。
 *
 * 磁盘缓存只在安装版可用:通过 preload 的 vmpShell.cacheInfo/cacheClear/cacheChooseDir
 * 走主进程(session.clearCache + dialog)。网页版没有 Electron API,降级为只清内存缓存,
 * 并提示「网页版缓存由浏览器管理」。
 */
import { player } from './player.js';

const TRANS_KEY = 'vmp.lyricTrans.v1';
const FALLBACK_VERSION = '1.1.9';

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
    if (info.version) el.version.textContent = info.version;
    el.chooseDir.disabled = false;
    el.hint.textContent = '更改缓存位置后需重启应用生效；缓存目录只存放播放过的音频片段与页面资源。';
  } catch {
    el.cacheSize.textContent = '读取失败';
  }
}

/** 导出:切到设置页时刷新一次(缓存大小/译文条数会变) */
export function refreshSettings() {
  if (el.root) refreshCacheInfo();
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
        <div class="settings-group-title">关于</div>
        <div class="settings-row">
          <div class="settings-label">版本</div>
          <div class="settings-value" id="set-version">${FALLBACK_VERSION}</div>
        </div>
        <div class="settings-row">
          <div class="settings-label">数据源</div>
          <div class="settings-value">酷狗音乐 + 网易云音乐（本地 API）</div>
        </div>
      </div>
    </div>`;
  el.cacheDir = container.querySelector('#set-cache-dir');
  el.cacheSize = container.querySelector('#set-cache-size');
  el.hint = container.querySelector('#set-cache-hint');
  el.clearTrans = container.querySelector('#set-clear-trans');
  el.transCount = container.querySelector('#set-trans-count');
  el.chooseDir = container.querySelector('#set-cache-choose');
  el.version = container.querySelector('#set-version');
  container.querySelector('#set-cache-refresh')?.addEventListener('click', refreshCacheInfo);
  el.chooseDir?.addEventListener('click', chooseDir);
  container.querySelector('#set-clear-btn')?.addEventListener('click', clearCache);
  refreshCacheInfo();
}
