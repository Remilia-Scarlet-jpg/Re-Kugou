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
import { getUserDetail } from './api.js';
import { partyHost } from './party-host.js';
import { CONFIG } from './config.js';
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
  refreshPartyState({ autoStart: true });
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

// ---------- 联机听歌 · 独立房间服务(默认关闭,开启才监听 3006) ----------
const PARTY_KEY = 'vmp.party.v1';
const PARTY_PORT = 3006;
const PARTY_PUBLIC_URL = normalizePartyPublicUrl(CONFIG.PARTY_PUBLIC_URL) || '';
let partyHostBound = false;
let tunnelState = { ok: true, running: false, starting: false, url: '', error: '' };
let tunnelBusy = false;

function normalizePartyPublicUrl(raw) {
  try {
    const s = String(raw || '').trim();
    if (!s) return '';
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    return `${u.protocol}//${u.host}`;
  } catch {
    return '';
  }
}

function readPartyPrefs() {
  try {
    const s = JSON.parse(localStorage.getItem(PARTY_KEY) || 'null');
    const publicUrl = s ? normalizePartyPublicUrl(s.publicUrl) : '';
    const hasFlag = !!(s && typeof s.usePublicServer === 'boolean');
    return {
      enabled: !!(s && s.enabled),
      mode: s && s.mode === 'lan' ? 'lan' : 'local',
      publicUrl,
      autoTunnel: !!(s && s.autoTunnel),
      // 新版本默认走 RE:KG 公共服务器;旧存储若已填自定义公网地址则继续用它
      usePublicServer: hasFlag ? !!s.usePublicServer : !publicUrl,
    };
  } catch {
    return { enabled: false, mode: 'local', publicUrl: '', autoTunnel: false, usePublicServer: true };
  }
}

function usingPublicParty(prefs) {
  const p = prefs || readPartyPrefs();
  return !!p.usePublicServer && !!PARTY_PUBLIC_URL;
}

function partyHostingReady(prefs) {
  const p = prefs || readPartyPrefs();
  if (usingPublicParty(p)) return !!p.enabled;
  return !!((window.__APP_PARTY && window.__APP_PARTY.running) || p.publicUrl);
}

function writePartyPrefs(prefs) {
  try { localStorage.setItem(PARTY_KEY, JSON.stringify(prefs)); } catch { /* 忽略配额错误 */ }
}

async function partyApi(action, body) {
  const res = await fetch(`/api/party/${action}`, body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' }
    : { cache: 'no-store' });
  const data = await res.json().catch(() => null);
  if (!data) throw new Error('服务返回为空');
  return data;
}

function renderPartyState(prefs, st) {
  const publicUrl = prefs.publicUrl ?? readPartyPrefs().publicUrl;
  const autoTunnel = prefs.autoTunnel ?? readPartyPrefs().autoTunnel;
  const usePublic = usingPublicParty(prefs);
  if (el.partyEnabled) el.partyEnabled.checked = !!prefs.enabled;
  if (el.partyUsePublic) el.partyUsePublic.checked = usePublic;
  if (el.partyMode) el.partyMode.value = prefs.mode;
  if (el.partyPublic && document.activeElement !== el.partyPublic) el.partyPublic.value = publicUrl || '';
  if (el.partyTunnelAuto) el.partyTunnelAuto.checked = !!autoTunnel;
  if (el.partyLocalControls) el.partyLocalControls.hidden = usePublic;
  if (el.partyPublicModeHint) {
    el.partyPublicModeHint.hidden = !usePublic;
    if (usePublic && PARTY_PUBLIC_URL) {
      el.partyPublicModeHint.textContent = `公共服务器地址固定：${PARTY_PUBLIC_URL}（免配置；空闲 15 分钟会休眠，首次建房可能需等待约 1 分钟唤醒；房间在内存，重启即清空；音频仍走 P2P/TURN）`;
    }
  }
  const running = !!(st && st.running);
  if (el.partyState) {
    if (usePublic) {
      el.partyState.textContent = prefs.enabled
        ? `公共服务器 · ${PARTY_PUBLIC_URL}`
        : '未开启（公共服务器模式，勾选启用后可创建房间）';
    } else if (running) {
      const urls = [st.url, ...(Array.isArray(st.lanUrls) ? st.lanUrls : [])].filter(Boolean);
      el.partyState.textContent = `运行中 · ${[...new Set(urls)].join('　')}`;
    } else if (prefs.enabled) {
      el.partyState.textContent = '已开启但服务未运行（端口可能被占用），可关闭后重试';
    } else {
      el.partyState.textContent = '未开启（关闭时不监听端口）';
    }
  }
  const canOpen = running || !!publicUrl || (usePublic && !!prefs.enabled);
  if (el.partyOpen) el.partyOpen.disabled = !canOpen;
  window.__APP_PARTY = {
    enabled: !!prefs.enabled,
    mode: prefs.mode,
    running,
    usePublicServer: usePublic,
    status: st || null,
    publicUrl: usePublic ? PARTY_PUBLIC_URL : (publicUrl || ''),
    autoTunnel: usePublic ? false : !!autoTunnel,
  };
  updatePartyHostUi();
  renderTunnelUi();
}

async function refreshPartyState({ autoStart = false } = {}) {
  const prefs = readPartyPrefs();
  let st = null;
  try { st = await partyApi('status'); } catch { renderPartyState(prefs, null); return null; }
  // 公共服务器模式不需要本机 3006;旧版本留下的本机服务顺手停掉
  if (usingPublicParty(prefs) && st && st.running) {
    try { st = await partyApi('stop'); } catch { /* 状态会在下面照常渲染 */ }
  }
  if (prefs.enabled && !st.running && autoStart && !usingPublicParty(prefs)) {
    try { st = await partyApi('start', { mode: prefs.mode }); } catch { /* 状态行会显示未运行 */ }
  }
  renderPartyState(prefs, st);
  await fetchTunnelStatus();
  maybeAutoTunnel();
  return st;
}

async function onPartyToggle() {
  const enabled = !!el.partyEnabled?.checked;
  const mode = el.partyMode?.value === 'lan' ? 'lan' : 'local';
  const prefs = { ...readPartyPrefs(), enabled, mode };
  writePartyPrefs(prefs);
  if (usingPublicParty(prefs)) {
    if (!enabled && partyHost.getState().active) partyHost.leave();
    // 公共服务器模式不启动本机 3006;若之前本机服务/隧道还在跑,顺手停掉
    try { await partyApi('stop'); } catch { /* ignore */ }
    await fetchTunnelStatus();
    let st = null;
    try { st = await partyApi('status'); } catch { /* ignore */ }
    renderPartyState(prefs, st);
    toastFn(enabled ? '联机听歌已开启（RE:KG 公共服务器）' : '联机听歌已关闭');
    return;
  }
  try {
    if (!enabled && partyHost.getState().active) partyHost.leave();
    const st = await partyApi(enabled ? 'start' : 'stop', enabled ? { mode } : {});
    if (!st.ok) {
      if (enabled) {
        writePartyPrefs({ ...prefs, enabled: false });
        renderPartyState({ ...prefs, enabled: false }, st);
      } else {
        renderPartyState(prefs, null);
      }
      toastFn(`${enabled ? '启动' : '关闭'}联机听歌服务失败：${st.error || '未知错误'}`, true);
      return;
    }
    renderPartyState(prefs, st);
    await fetchTunnelStatus();
    if (enabled) maybeAutoTunnel();
    if (enabled) toastFn(mode === 'lan' ? '联机听歌已开启（局域网可加入）' : '联机听歌已开启（仅本机）');
    else toastFn('联机听歌已关闭');
  } catch {
    renderPartyState(readPartyPrefs(), null);
    toastFn('本地服务无响应', true);
  }
}

async function onPartyModeChange() {
  const mode = el.partyMode?.value === 'lan' ? 'lan' : 'local';
  const prefs = readPartyPrefs();
  if (usingPublicParty(prefs)) {
    renderPartyState(prefs, window.__APP_PARTY?.status || null);
    return;
  }
  writePartyPrefs({ ...prefs, mode });
  if (!prefs.enabled) {
    renderPartyState({ ...prefs, enabled: false, mode }, null);
    return;
  }
  if (partyHost.getState().active) partyHost.leave(); // 服务重启会断流,先收尾旧房间
  try {
    const st = await partyApi('start', { mode }); // 运行中切模式由服务端重启
    if (!st.ok) {
      toastFn(`切换监听模式失败：${st.error || '未知错误'}`, true);
      await refreshPartyState(); // 服务可能已停;把开关/状态行拉回真值
      return;
    }
    renderPartyState({ ...prefs, enabled: true, mode }, st);
    await fetchTunnelStatus();
    maybeAutoTunnel();
    toastFn(mode === 'lan' ? '已改为局域网监听（同网段可加入）' : '已改回仅本机监听');
  } catch {
    toastFn('本地服务无响应', true);
  }
}

function onPartyPublicChange() {
  if (!el.partyPublic) return;
  if (usingPublicParty(readPartyPrefs())) return; // 公共服务器模式下该输入框隐藏
  const raw = el.partyPublic.value.trim();
  const prefs = readPartyPrefs();
  if (!raw) {
    const next = { ...prefs, publicUrl: '' };
    writePartyPrefs(next);
    renderPartyState(next, window.__APP_PARTY?.status || null);
    toastFn('已清除公网地址');
    return;
  }
  const url = normalizePartyPublicUrl(raw);
  if (!url) {
    el.partyPublic.value = prefs.publicUrl || '';
    toastFn('公网地址无效：请填 http(s)://域名（可带端口）', true);
    return;
  }
  const next = { ...prefs, publicUrl: url };
  writePartyPrefs(next);
  el.partyPublic.value = url;
  renderPartyState(next, window.__APP_PARTY?.status || null);
  toastFn(`公网地址已保存：${url}`);
}

async function onPartyUsePublicChange() {
  const prefs = readPartyPrefs();
  const usePublicServer = !!(el.partyUsePublic && el.partyUsePublic.checked);
  if (usePublicServer === prefs.usePublicServer) return;
  if (partyHost.getState().active) partyHost.leave();
  const next = { ...prefs, usePublicServer };
  writePartyPrefs(next);
  if (usePublicServer) {
    try { await partyApi('stop'); } catch { /* ignore */ }
    await fetchTunnelStatus();
  } else if (next.enabled) {
    // 切回本机模式时,已开启则顺带启动本机 party 服务
    try {
      const st = await partyApi('start', { mode: next.mode });
      if (!st || !st.ok) {
        writePartyPrefs({ ...next, usePublicServer: true });
        renderPartyState({ ...next, usePublicServer: true }, window.__APP_PARTY?.status || null);
        toastFn(`切换到本机失败，已保留公共服务器模式：${(st && st.error) || '未知错误'}`, true);
        return;
      }
    } catch {
      writePartyPrefs({ ...next, usePublicServer: true });
      renderPartyState({ ...next, usePublicServer: true }, window.__APP_PARTY?.status || null);
      toastFn('切换到本机失败，已保留公共服务器模式', true);
      return;
    }
    await fetchTunnelStatus();
    maybeAutoTunnel();
  } else {
    await fetchTunnelStatus();
  }
  let st = null;
  try { st = await partyApi('status'); } catch { /* ignore */ }
  renderPartyState(next, st);
  toastFn(usePublicServer ? '已切换到 RE:KG 公共服务器（免配置）' : '已切换到本机 / 自定义公网地址');
}

// ---------- 联机听歌 · 自动公网隧道(Cloudflare Quick Tunnel) ----------
function partyPublicBase() {
  const prefs = readPartyPrefs();
  if (usingPublicParty(prefs)) return PARTY_PUBLIC_URL;
  if (prefs.publicUrl) return prefs.publicUrl;
  if (tunnelState && tunnelState.running && tunnelState.url) return tunnelState.url;
  return '';
}

async function fetchTunnelStatus() {
  try {
    const res = await fetch('/api/party/tunnel/status', { cache: 'no-store' });
    tunnelState = await res.json();
  } catch {
    tunnelState = { ok: false, running: false, starting: false, url: '', error: '本地服务无响应' };
  }
  renderTunnelUi();
  return tunnelState;
}

function renderTunnelUi() {
  const busy = tunnelBusy || !!tunnelState.starting;
  if (el.partyTunnelState) {
    if (busy) el.partyTunnelState.textContent = '隧道：正在启动…（首次通常 5–20 秒）';
    else if (tunnelState.running && tunnelState.url) el.partyTunnelState.textContent = `隧道运行中 · ${tunnelState.url}`;
    else if (tunnelState.error) el.partyTunnelState.textContent = `隧道：${tunnelState.error}`;
    else el.partyTunnelState.textContent = '隧道：未启动（需要本机已安装 cloudflared）';
  }
  const runningLocal = !!(window.__APP_PARTY && window.__APP_PARTY.running);
  if (el.partyTunnelStart) el.partyTunnelStart.disabled = busy || !!tunnelState.running || !runningLocal;
  if (el.partyTunnelStop) el.partyTunnelStop.hidden = !(tunnelState.running || tunnelState.starting);
  window.__APP_PARTY_TUNNEL = tunnelState;
}

async function startPartyTunnel(auto = false) {
  if (usingPublicParty()) {
    if (!auto) toastFn('当前使用公共服务器，无需启动隧道', true);
    return;
  }
  if (!(window.__APP_PARTY && window.__APP_PARTY.running)) {
    if (!auto) toastFn('请先开启联机听歌服务', true);
    return;
  }
  if (tunnelBusy || tunnelState.running || tunnelState.starting) return;
  tunnelBusy = true;
  tunnelState = { ...tunnelState, starting: true, error: '' };
  renderTunnelUi();
  try {
    const res = await fetch('/api/party/tunnel/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const data = await res.json();
    tunnelState = data;
    if (!data.running) toastFn(`隧道启动失败：${data.error || '未知错误'}`, true);
    else toastFn(`隧道已启动：${data.url}`);
  } catch {
    tunnelState = { ok: false, running: false, starting: false, url: '', error: '本地服务无响应' };
    if (!auto) toastFn('隧道启动失败：本地服务无响应', true);
  }
  tunnelBusy = false;
  renderTunnelUi();
}

async function stopPartyTunnel() {
  try {
    await fetch('/api/party/tunnel/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
  } catch { /* ignore */ }
  await fetchTunnelStatus();
}

function maybeAutoTunnel() {
  const prefs = readPartyPrefs();
  if (usingPublicParty(prefs)) return;
  if (!prefs.enabled || !prefs.autoTunnel) return;
  if (prefs.publicUrl) return; // 手动公网地址优先,不自动开隧道
  if (!(window.__APP_PARTY && window.__APP_PARTY.running)) return;
  if (tunnelBusy || tunnelState.running || tunnelState.starting) return;
  startPartyTunnel(true);
}

function onPartyAutoTunnelChange() {
  const prefs = readPartyPrefs();
  const next = { ...prefs, autoTunnel: !!(el.partyTunnelAuto && el.partyTunnelAuto.checked) };
  writePartyPrefs(next);
  renderPartyState(next, window.__APP_PARTY?.status || null);
  if (next.autoTunnel) maybeAutoTunnel();
  else if (tunnelState.running || tunnelState.starting) stopPartyTunnel();
}

function readJsonStorage(key) {
  try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
}

/** 昵称:复用已登录账号的昵称(按主平台优先),未登录 → 游客 */
async function partyAccountName() {
  let primary = '';
  try { primary = localStorage.getItem('vmp.source.primary.v1') || ''; } catch { /* ignore */ }
  const order = primary === 'qq'
    ? ['qq', 'netease', 'kugou']
    : primary === 'netease' ? ['netease', 'qq', 'kugou'] : ['kugou', 'netease', 'qq'];
  for (const p of order) {
    if (p === 'netease') {
      const s = readJsonStorage('vmp.login.netease.v1');
      if (s && (s.userId || s.nickname)) return String(s.nickname || '网易云用户').slice(0, 24);
    } else if (p === 'qq') {
      const s = readJsonStorage('vmp.login.qq.v1');
      if (s && (s.uin || s.nickname)) return String(s.nickname || 'QQ 用户').slice(0, 24);
    } else {
      const s = readJsonStorage('vmp.login.v1');
      if (s && s.token) {
        try {
          const info = await getUserDetail();
          const n = info && (info.nickname || info.username || info.nick_name);
          if (n) return String(n).slice(0, 24);
        } catch { /* 上游失败给默认名 */ }
        return '酷狗用户';
      }
    }
  }
  return '游客';
}

async function openPartyPage() {
  const st = window.__APP_PARTY && window.__APP_PARTY.status;
  const prefs = readPartyPrefs();
  if (usingPublicParty(prefs) && !prefs.enabled) {
    toastFn('请先勾选「启用联机听歌」', true);
    return;
  }
  const publicBase = partyPublicBase();
  if (!publicBase && (!st || !st.running)) {
    toastFn('请先开启联机听歌服务，或在设置里填写公网地址', true);
    return;
  }
  const lanUrls = Array.isArray(st?.lanUrls) ? st.lanUrls.filter(Boolean) : [];
  const base = publicBase || lanUrls[0] || st?.url || `http://127.0.0.1:${PARTY_PORT}/`;
  let url;
  try {
    url = new URL(base);
    const hs = partyHost.getState();
    const baseName = await partyAccountName();
    const hostToken = hs.active && hs.hostToken ? String(hs.hostToken) : '';
    url.search = '';
    url.searchParams.set('name', hs.active && !hostToken ? `${baseName}（房间页）` : baseName);
    if (hs.active && hs.code) url.searchParams.set('code', hs.code);
    // 房主房间页凭据:复用房主成员身份,不新增成员、不占名额(邀请链接不含该参数)
    if (hostToken) url.searchParams.set('hostToken', hostToken);
  } catch {
    toastFn('房间地址无效', true);
    return;
  }
  const shell = window.vmpShell || {};
  if (typeof shell.openPartyWindow === 'function') {
    const r = await shell.openPartyWindow(url.toString());
    if (!r || !r.ok) toastFn(`打开房间页失败：${(r && r.error) || '未知错误'}`, true);
    return;
  }
  // 旧壳没有 openPartyWindow 时才退回系统浏览器;浏览器版继续 window.open
  if (typeof shell.openExternal === 'function') {
    const r = await shell.openExternal(url.toString());
    if (!r || !r.ok) toastFn(`打开房间页失败：${(r && r.error) || '未知错误'}`, true);
    return;
  }
  window.open(url.toString(), '_blank', 'noopener');
}

// ---------- 联机听歌 · 房主端(M1:创建房间 + WebRTC 推流 + 邀请链接) ----------
function partyServiceWsUrl() {
  const prefs = readPartyPrefs();
  const remote = usingPublicParty(prefs) ? PARTY_PUBLIC_URL : prefs.publicUrl;
  if (remote) {
    try {
      const u = new URL(remote);
      return `${u.protocol === 'https:' ? 'wss' : 'ws'}://${u.host}/ws`;
    } catch { /* 回退本机 */ }
  }
  const port = window.__APP_PARTY?.status?.port || PARTY_PORT;
  return `ws://127.0.0.1:${port}/ws`;
}

// Render 免费实例空闲 15 分钟后休眠,约 1 分钟唤醒;用 /api/party/health 轮询唤醒后再建房。
// 主应用页面的 Origin(http://localhost:3001)在 party 服务的 health CORS 白名单里。
async function wakePublicPartyServer(timeoutMs = 90000) {
  if (!PARTY_PUBLIC_URL) return false;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const res = await fetch(`${PARTY_PUBLIC_URL}/api/party/health?wake=${Date.now()}`, { cache: 'no-store', signal: ctrl.signal });
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.ok && data.service === 'rekg-party') return true;
    } catch { /* 休眠中或还在唤醒 */ } finally {
      clearTimeout(timer);
    }
    const left = deadline - Date.now();
    if (left <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(3000, left)));
  }
  return false;
}

function partyInviteUrl() {
  const st = window.__APP_PARTY?.status;
  const code = partyHost.getState().code;
  if (!code) return '';
  const lanUrls = Array.isArray(st?.lanUrls) ? st.lanUrls.filter(Boolean) : [];
  const base = partyPublicBase() || lanUrls[0] || st?.url || `http://127.0.0.1:${PARTY_PORT}/`;
  try {
    const url = new URL(base);
    url.search = '';
    url.searchParams.set('code', code);
    return url.toString();
  } catch {
    return '';
  }
}

function updatePartyHostUi() {
  const hs = partyHost.getState();
  if (el.partyRoom) {
    el.partyRoom.textContent = hs.active
      ? `房间 ${hs.code} · ${hs.members.length} 人 · ${hs.peers} 路音频已连接`
      : '未创建房间';
  }
  const hostingReady = partyHostingReady();
  if (el.partyHostStart) el.partyHostStart.disabled = !hostingReady || hs.active;
  if (el.partyHostStop) el.partyHostStop.hidden = !hs.active;
  if (el.partyCopyInvite) el.partyCopyInvite.disabled = !(hs.active && hs.code);
  window.__APP_PARTY_HOST = { active: hs.active, code: hs.code, peers: hs.peers, hostId: hs.hostId, isHost: hs.isHost };
  return hs;
}

async function startPartyHost() {
  const prefs = readPartyPrefs();
  if (!partyHostingReady(prefs)) {
    toastFn(usingPublicParty(prefs) ? '请先勾选「启用联机听歌」' : '请先开启联机听歌服务，或在设置里填写公网地址', true);
    return;
  }
  if (partyHost.getState().active) {
    toastFn('已经在房间里了');
    return;
  }
  if (el.partyHostStart) el.partyHostStart.disabled = true; // 防连点重复建房
  // 必须在用户点击手势内先建/唤醒 AudioContext(后面查昵称可能 await 网络)
  try { await player.ensureCapture(); } catch { /* 抓流不可用会在下面建房时暴露 */ }
  if (usingPublicParty(prefs)) {
    toastFn('正在唤醒公共服务器…（休眠后首次约需 1 分钟）');
    if (el.partyState) el.partyState.textContent = '正在唤醒公共服务器…（休眠后首次约需 1 分钟）';
    const awake = await wakePublicPartyServer();
    if (el.partyState) el.partyState.textContent = `公共服务器 · ${PARTY_PUBLIC_URL}`;
    if (!awake) {
      toastFn('公共服务器唤醒超时，请稍后重试', true);
      updatePartyHostUi();
      return;
    }
  }
  const name = await partyAccountName();
  try {
    const info = await partyHost.createRoom({ wsUrl: partyServiceWsUrl(), name });
    toastFn(`房间已创建：${info.code}（用邀请链接让听众加入）`);
  } catch (e) {
    toastFn(`创建房间失败：${e && e.message ? e.message : e}`, true);
  }
  updatePartyHostUi();
}

function stopPartyHost() {
  if (!partyHost.getState().active) return;
  partyHost.leave();
  toastFn('房间已结束');
  updatePartyHostUi();
}

async function copyPartyInvite() {
  const url = partyInviteUrl();
  if (!url) {
    toastFn('请先创建房间', true);
    return;
  }
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(url);
      toastFn('邀请链接已复制');
      return;
    }
  } catch { /* 落到 prompt */ }
  window.prompt('复制邀请链接发给朋友：', url);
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
        <div class="settings-group-title">联机听歌</div>
        <div class="settings-hint">联机听歌默认使用 RE:KG 公共服务器（地址固定、免配置）；取消勾选「使用公共服务器」后可改成本机/局域网或自定义公网地址。房间 8 人、队列 100 首、每人每秒 1 次队列操作，仅文字聊天；创建房间会暂停并替换主应用的播放队列（默认无歌播放），退出房间恢复原单人队列；队列 / 点歌 / 歌单导入请在房间页操作。</div>
        <label class="settings-check" for="set-party-enabled">
          <input type="checkbox" id="set-party-enabled">
          <span>启用联机听歌</span>
        </label>
        <label class="settings-check" for="set-party-use-public">
          <input type="checkbox" id="set-party-use-public">
          <span>使用 RE:KG 公共服务器（默认，免配置）</span>
        </label>
        <div class="settings-hint" id="set-party-public-mode-hint"></div>
        <div id="set-party-local-controls">
          <div class="settings-row">
            <div class="settings-label">监听</div>
            <div class="settings-value">
              <select class="settings-input" id="set-party-mode" style="width:200px">
                <option value="local">仅本机（127.0.0.1）</option>
                <option value="lan">局域网（同网段可加入）</option>
              </select>
            </div>
          </div>
          <div class="settings-row">
            <div class="settings-label">公网地址</div>
            <div class="settings-value">
              <input class="settings-input" id="set-party-public" placeholder="https://party.example.com（可选）" maxlength="300" style="width:280px">
            </div>
          </div>
          <div class="settings-hint">可选：用 Cloudflare Tunnel / frp / 反代把本机 ${PARTY_PORT} 暴露成 HTTPS 后，把公网地址填这里；房主信令改走 wss://域名/ws，邀请链接与房间页也用它。留空 = 本机 / 局域网原地址。</div>
          <label class="settings-check" for="set-party-tunnel-auto">
            <input type="checkbox" id="set-party-tunnel-auto">
            <span>开启联机服务时自动启动隧道（Cloudflare Quick Tunnel）</span>
          </label>
          <div class="settings-actions">
            <button class="chip" id="set-party-tunnel-start">启动隧道</button>
            <button class="chip" id="set-party-tunnel-stop" hidden>停止隧道</button>
          </div>
          <div class="settings-hint" id="set-party-tunnel-state">隧道：未启动（安装版已内置 cloudflared；开发 / 网页版需要本机安装，Windows 可 winget install --id Cloudflare.cloudflared）</div>
        </div>
        <div class="settings-actions">
          <button class="chip" id="set-party-host-start">创建房间（开始推流）</button>
          <button class="chip" id="set-party-host-stop" hidden>结束房间</button>
        </div>
        <div class="settings-row">
          <div class="settings-label">房间</div>
          <div class="settings-value" id="set-party-room">未创建房间</div>
        </div>
        <div class="settings-actions">
          <button class="chip" id="set-party-copy-invite" disabled>复制邀请链接</button>
          <button class="chip" id="set-party-open">打开房间页</button>
        </div>
        <div class="settings-hint" id="set-party-state">未开启</div>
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
  el.partyEnabled = container.querySelector('#set-party-enabled');
  el.partyUsePublic = container.querySelector('#set-party-use-public');
  el.partyPublicModeHint = container.querySelector('#set-party-public-mode-hint');
  el.partyLocalControls = container.querySelector('#set-party-local-controls');
  el.partyMode = container.querySelector('#set-party-mode');
  el.partyOpen = container.querySelector('#set-party-open');
  el.partyState = container.querySelector('#set-party-state');
  el.partyHostStart = container.querySelector('#set-party-host-start');
  el.partyHostStop = container.querySelector('#set-party-host-stop');
  el.partyRoom = container.querySelector('#set-party-room');
  el.partyCopyInvite = container.querySelector('#set-party-copy-invite');
  el.partyPublic = container.querySelector('#set-party-public');
  el.partyTunnelAuto = container.querySelector('#set-party-tunnel-auto');
  el.partyTunnelStart = container.querySelector('#set-party-tunnel-start');
  el.partyTunnelStop = container.querySelector('#set-party-tunnel-stop');
  el.partyTunnelState = container.querySelector('#set-party-tunnel-state');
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
  el.partyEnabled?.addEventListener('change', onPartyToggle);
  el.partyUsePublic?.addEventListener('change', onPartyUsePublicChange);
  el.partyMode?.addEventListener('change', onPartyModeChange);
  el.partyOpen?.addEventListener('click', openPartyPage);
  el.partyHostStart?.addEventListener('click', startPartyHost);
  el.partyHostStop?.addEventListener('click', stopPartyHost);
  el.partyCopyInvite?.addEventListener('click', copyPartyInvite);
  el.partyPublic?.addEventListener('change', onPartyPublicChange);
  if (el.partyPublic) el.partyPublic.value = readPartyPrefs().publicUrl;
  el.partyTunnelAuto?.addEventListener('change', onPartyAutoTunnelChange);
  el.partyTunnelStart?.addEventListener('click', () => startPartyTunnel(false));
  el.partyTunnelStop?.addEventListener('click', stopPartyTunnel);
  if (!partyHostBound) {
    partyHostBound = true;
    partyHost.onChange(() => updatePartyHostUi());
  }
  refreshPartyState({ autoStart: true }); // 已保存为开启 → 应用启动时自动拉起;默认关闭时不监听端口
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
