/**
 * UI 层:视图渲染(推荐/榜单/专辑/歌单)+ 播放条 + 歌词抽屉 + toast。
 * 全部中文文案集中在本文件。
 */
import * as api from './api.js';
import * as netease from './netease.js';
import * as qq from './qq.js';
import { player } from './player.js';
import { LyricsView, findLineIndex } from './lyrics.js';
import * as localMusic from './local-music.js';
import { searchAcrossPlatforms, sourceLabel } from './multi-source.js';
import * as platformPlaylists from './platform-playlists.js';
import { fixImgUrl, formatTime, escapeHtml, PLACEHOLDER_IMG } from './utils.js';
import { isTransOn, setTransOn, getKeyStatus, saveKey, clearKey, persistKey } from './translate.js';
import { initSettingsPane, refreshSettings } from './settings.js';

const $ = (id) => document.getElementById(id);

/** 队列曲目唯一键:网易云 n:<id> / QQ q:<songmid> / 在线歌 hash / 本地歌 localId */
const songKey = (s) =>
  s?.source === 'netease' && s?.id != null
    ? `n:${s.id}`
    : s?.source === 'qq' && s?.id != null
      ? `q:${s.id}`
      : s?.hash || s?.localId || '';

const el = {
  main: $('main'),
  searchInput: $('search-input'),
  searchBtn: $('search-btn'),
  npCover: $('np-cover'),
  npName: $('np-name'),
  npArtist: $('np-artist'),
  npWrap: $('np-cover-wrap'),
  btnPlay: $('btn-play'),
  btnPrev: $('btn-prev'),
  btnNext: $('btn-next'),
  btnMode: $('btn-mode'),
  seek: $('seek'),
  timeCur: $('time-cur'),
  timeDur: $('time-dur'),
  volume: $('volume'),
  volumeNum: $('volume-num'),
  btnMute: $('btn-mute'),
  lyricToggle: $('lyric-toggle'),
  lyricDrawer: $('lyric-drawer'),
  lyricTitle: $('lyric-title'),
  lyricCover: $('lyric-cover'),
  lyricBody: $('lyric-body'),
  lyricClose: $('lyric-close'),
  // 全屏歌词(手机上的"桌词"替代:整屏大字,零权限、所有设备一致)
  lyricFull: $('lyric-full'),
  lyricFullBtn: $('lyric-full-btn'),
  lyricFullClose: $('lyric-full-close'),
  lyricFullTitle: $('lyric-full-title'),
  lyricFullPrev: $('lyric-full-prev'),
  lyricFullCur: $('lyric-full-cur'),
  lyricFullNext: $('lyric-full-next'),
  toasts: $('toasts'),
  loginModal: $('login-modal'),
  llmModal: $('llm-modal'),
  loginClose: $('login-close'),
  loginTitle: $('login-title'),
  loginTip: $('login-tip'),
  loginTabKugou: $('login-tab-kugou'),
  loginTabNetease: $('login-tab-netease'),
  loginTabQq: $('login-tab-qq'),
  qrImg: $('qr-img'),
  qrStatus: $('qr-status'),
  rightDrawer: $('right-drawer'),
  drawerTab: $('drawer-tab'),
  drawerClose: $('drawer-close'),
  drawerUser: $('drawer-user'),
  drawerUserTitle: $('drawer-user-title'),
  drawerUserSub: $('drawer-user-sub'),
  loginKugouBtn: $('login-kugou-btn'),
  loginNeteaseBtn: $('login-netease-btn'),
  loginQqBtn: $('login-qq-btn'),
  browsePane: $('browse-pane'),
  queuePane: $('queue-pane'),
  queueView: $('queue-view'),
  visualPane: $('visual-pane'),
  settingsPane: $('settings-pane'),
};

let currentView = 'recommend';
let searchType = 'song'; // 默认搜歌曲(2026-11-25 先生定调;专辑/歌单靠右侧滑动胶囊切换)
let pendingSearch = ''; // 当前搜索结果对应的关键词
let activeTab = 'browse'; // 抽屉当前标签页
const cache = {}; // 简单内存缓存,避免重复请求

export const lyricsView = new LyricsView({
  title: el.lyricTitle,
  body: el.lyricBody,
  onSeek: (sec) => player.seek(sec),
  toast,
});

// ---------- Toast ----------
export function toast(msg, warn = false) {
  const t = document.createElement('div');
  t.className = 'toast' + (warn ? ' warn' : '');
  t.textContent = msg;
  el.toasts.appendChild(t);
  setTimeout(() => t.remove(), 2600);
  // 最多保留 3 条,防止堆叠过高
  while (el.toasts.children.length > 3) el.toasts.firstChild.remove();
}

// ---------- 纯净模式(隐藏界面) ----------
/** 隐藏播放栏 / 右抽屉 / 边缘标签 / Electron 标题栏,只留壁纸与粒子。
 *  ⚠️ 歌词抽屉不在隐藏清单里(2026-11-16):已经打开的歌词页保留显示。
 *  恢复入口必须始终可达:右下角「显示界面」胶囊(平时透明不可点)+ Esc —— 少一个就会把人关在门外。 */
function setUiHidden(next) {
  const on = !!next;
  document.body.classList.toggle('ui-hidden', on);
  window.__APP_UI_HIDDEN = on ? '1' : '0'; // 测试标记
  if (on) toast('已进入纯净模式:按 Esc 或点右下角「显示界面」恢复');
}
window.__APP_UI_HIDDEN = '0'; // 模块加载即置初值(测试要能在未点击前就读到)

// ---------- 面板左右拉伸(歌词抽屉 / 右侧抽屉) ----------
/** 宽度上下限:上限 = 当前默认宽(左边界不能再往左),下限 = 默认的一半(先生 2026-11-16 定调) */
const PANEL_LIMITS = { lyric: { def: 380, min: 190 }, drawer: { def: 420, min: 210 } };
const PANEL_W_KEY = 'vmp.panelWidths.v1';

function loadPanelWidths() {
  try {
    const raw = JSON.parse(localStorage.getItem(PANEL_W_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}
const panelWidths = loadPanelWidths();

function panelClamp(name, w) {
  const lim = PANEL_LIMITS[name];
  const n = Number(w);
  if (!Number.isFinite(n)) return lim.def;
  return Math.round(Math.min(lim.def, Math.max(lim.min, n)));
}

/** 把宽度写进面板的 CSS 变量 —— 逐 move 调用即「内容实时回流」;顺带暴露测试标记 */
function applyPanelWidth(panel, name) {
  if (!panel) return;
  const w = panelClamp(name, panelWidths[name] ?? PANEL_LIMITS[name].def);
  panelWidths[name] = w;
  panel.style.setProperty('--panel-w', `${w}px`);
  window[name === 'lyric' ? '__APP_PANEL_LYRIC' : '__APP_PANEL_DRAWER'] = String(w);
}

/** 拖左边缘改宽:move/up 挂 window(指针移出面板也不断),不用 pointer capture —— 合成事件同样好使 */
function attachPanelResize(panel, name) {
  if (!panel) return;
  let dragging = false;
  let startX = 0;
  let startW = 0;
  panel.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const rect = panel.getBoundingClientRect();
    if (e.clientX - rect.left > 7) return; // 只认左边缘 7px 热区
    dragging = true;
    startX = e.clientX;
    startW = rect.width;
    panel.classList.add('resizing');
    document.body.classList.add('panel-resizing');
    e.preventDefault();
  });
  window.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    panelWidths[name] = panelClamp(name, startW - (e.clientX - startX));
    applyPanelWidth(panel, name);
  });
  const finish = () => {
    if (!dragging) return;
    dragging = false;
    panel.classList.remove('resizing');
    document.body.classList.remove('panel-resizing');
    try {
      localStorage.setItem(PANEL_W_KEY, JSON.stringify(panelWidths));
    } catch {
      /* 配额满就只在本次会话生效 */
    }
  };
  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', finish);
}

function initPanelResize() {
  applyPanelWidth(el.lyricDrawer, 'lyric');
  applyPanelWidth(el.rightDrawer, 'drawer');
  attachPanelResize(el.lyricDrawer, 'lyric');
  attachPanelResize(el.rightDrawer, 'drawer');
}

// ---------- 通用片段 ----------
// CSP(script-src 'self')下禁用内联 onerror 属性,封面失败回退改插入后绑定事件
const coverImg = (url, size, cls = 'card-cover') =>
  `<img class="${cls}" src="${escapeHtml(fixImgUrl(url, size) || PLACEHOLDER_IMG)}" loading="lazy">`;

/** 容器内全部封面图绑定失败回退(once,占位图本身不会失败,防循环) */
function bindCoverFallback(container) {
  if (!container) return;
  container.querySelectorAll('img').forEach((img) => {
    img.addEventListener('error', () => {
      if (img.src !== PLACEHOLDER_IMG) img.src = PLACEHOLDER_IMG;
    }, { once: true });
  });
}

const loadingBox = () => '<div class="state-box"><div class="spinner"></div>加载中…</div>';
const emptyBox = (msg) => `<div class="state-box">${escapeHtml(msg)}</div>`;

/** 来源角标:在线歌曲行/搜索卡片共用;本地歌与未知来源不显示 */
function srcTag(song) {
  if (!song || song.local) return '';
  const src = song.source;
  const label = src === 'netease' ? '网易云' : src === 'qq' ? 'QQ音乐' : src === 'kugou' ? '酷狗' : '';
  if (!label) return '';
  return `<span class="src-tag src-${src}">${label}</span>`;
}

// ---------- 歌曲展示模式:列表行 / 卡片网格(2026-12 先生要求,全站歌曲区都能切) ----------
/** 每种歌曲区各记一份偏好:默认值 = 该区原本的样子(推荐/搜索是卡片,歌曲列表/队列是行)。
 *  这样「全部都可选」,又不会把先生习惯的界面在升级后整个翻掉。 */
const VIEW_MODE_KEY = 'vmp.viewmode.v1';
const VIEW_MODE_DEFAULTS = { recommend: 'card', search: 'card', songs: 'list', queue: 'list' };
const ICON_LIST = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1.3"/><circle cx="4.5" cy="12" r="1.3"/><circle cx="4.5" cy="18" r="1.3"/></svg>';
const ICON_GRID = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.6" y="3.6" width="6.8" height="6.8" rx="1.6"/><rect x="13.6" y="3.6" width="6.8" height="6.8" rx="1.6"/><rect x="3.6" y="13.6" width="6.8" height="6.8" rx="1.6"/><rect x="13.6" y="13.6" width="6.8" height="6.8" rx="1.6"/></svg>';
const ICON_QUEUE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h10M4 12h10M4 18h6"/><path d="M17.5 13v7M14 16.5h7"/></svg>';
// 置顶/置底图标:双向叠箭头(jump to top / bottom)。
// 不用「箭头 + 顶部横杠」那种写法 —— 13px 下横杠+竖笔+箭头头会读成汉字「不」,反而看不懂(实测截图)
const ICON_TO_TOP = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 12 6-6 6 6"/><path d="m6 19 6-6 6 6"/></svg>';
const ICON_TO_BOTTOM = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 5 6 6 6-6"/><path d="m6 12 6 6 6-6"/></svg>';

const viewModes = (() => {
  const out = { ...VIEW_MODE_DEFAULTS };
  try {
    const saved = JSON.parse(localStorage.getItem(VIEW_MODE_KEY) || '{}');
    for (const k of Object.keys(out)) {
      if (saved && (saved[k] === 'list' || saved[k] === 'card')) out[k] = saved[k];
    }
  } catch { /* 存储不可用:全用默认 */ }
  return out;
})();
window.__APP_VIEW_MODE = { ...viewModes }; // 测试标记

function getViewMode(ctx) {
  return viewModes[ctx] === 'card' ? 'card' : 'list';
}

function setViewMode(ctx, mode) {
  if (mode !== 'list' && mode !== 'card') return;
  viewModes[ctx] = mode;
  try { localStorage.setItem(VIEW_MODE_KEY, JSON.stringify(viewModes)); } catch { /* 配额满只影响持久化 */ }
  window.__APP_VIEW_MODE = { ...viewModes };
}

/** 标题右侧的「列表 / 卡片」双段按钮(一处 HTML 模板,四类歌曲区共用) */
function viewToggleHtml(ctx) {
  const mode = getViewMode(ctx);
  return `<div class="view-toggle" data-ctx="${ctx}" role="group" aria-label="歌曲展示方式">
    <button class="vt-btn${mode === 'list' ? ' active' : ''}" data-mode="list" title="列表视图" aria-label="列表视图">${ICON_LIST}</button>
    <button class="vt-btn${mode === 'card' ? ' active' : ''}" data-mode="card" title="卡片视图" aria-label="卡片视图">${ICON_GRID}</button>
  </div>`;
}

function bindViewToggle(container, rerender) {
  container.querySelectorAll('.view-toggle .vt-btn').forEach((b) => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const ctx = b.closest('.view-toggle')?.dataset.ctx || 'songs';
      const mode = b.dataset.mode;
      if (getViewMode(ctx) === mode) return;
      setViewMode(ctx, mode);
      rerender?.(mode);
    });
  });
}

/** 歌曲行(榜单/专辑/歌单/队列共用);eq 由 markPlayingRows 动态插入。
    title 属性 = 完整「歌名 - 歌手」:面板可拖窄到 210px,歌名必被省略号截断,悬停要能看全(2026-11-25)
    opts.queue = 队列页:序号位换成「置顶 / 置底」两个按钮,并去掉播放钮 —— 抽屉只有 420px,
    序号+封面+歌名+时长+播放+收藏+移除会把歌名挤成「在这…」(2026-12 实测截图定调)。
    整行点击即播放,当前曲靠 .playing 底色与薄荷歌名标识。
    ⚠️ 置顶/置底是**点击直达**,不是拖拽:拖拽热区仍是整行(见 bindQueueDrag)。 */
function songRow(song, i, opts = {}) {
  const fullTitle = `${song.name || ''}${song.artists ? ' - ' + song.artists : ''}`;
  const lead = opts.queue
    ? `<div class="q-move">
         <button class="q-top" title="置顶">${ICON_TO_TOP}</button>
         <button class="q-bottom" title="置底">${ICON_TO_BOTTOM}</button>
       </div>`
    : `<div class="idx">${i + 1}</div>`;
  const actions = opts.queue
    ? `<button class="row-add" title="加入本地歌单">＋</button>
       <button class="q-remove" title="从队列移除">✕</button>`
    : `<button class="row-queue" title="设为下一首(Shift+点击 = 追加到队尾)">${ICON_QUEUE}</button>
       <button class="row-add" title="加入本地歌单">＋</button>`;
  return `
    <div class="song-row${opts.queue ? ' queue-row' : ''}" data-i="${i}" data-hash="${escapeHtml(songKey(song))}" title="${escapeHtml(fullTitle)}">
      ${lead}
      ${coverImg(song.img, 240, 'row-cover')}
      <div class="row-meta">
        <div class="row-name">${escapeHtml(song.name)}${srcTag(song)}</div>
        <div class="row-artist">${escapeHtml(song.artists)}</div>
      </div>
      <div class="row-tail">
        <div class="row-dur">${song.duration != null ? formatTime(song.duration) : '--:--'}</div>
        ${opts.queue ? '' : '<button class="row-play" title="播放">▶</button>'}
      </div>
      ${actions}
    </div>`;
}

/** 歌曲卡片(卡片视图):与 songRow 同一份数据,只是排版不同;queue 模式换成手柄+移除 */
function songCard(song, i, opts = {}) {
  const fullTitle = `${song.name || ''}${song.artists ? ' - ' + song.artists : ''}`;
  return `
    <div class="card song-card${opts.queue ? ' queue-drag-card' : ''}" data-i="${i}" data-hash="${escapeHtml(songKey(song))}" title="${escapeHtml(fullTitle)}">
      <div class="card-play-hint">
        ${coverImg(song.img, 480)}
        ${opts.queue ? '' : `<button class="card-queue" title="设为下一首(Shift+点击 = 追加到队尾)">${ICON_QUEUE}</button>`}
        ${opts.queue ? `<div class="q-move card-q-move">
          <button class="q-top" title="置顶">${ICON_TO_TOP}</button>
          <button class="q-bottom" title="置底">${ICON_TO_BOTTOM}</button>
        </div><button class="q-remove" title="从队列移除">✕</button>` : ''}
        <button class="play-badge" title="播放">▶</button>
        ${opts.queue ? '' : '<button class="card-add" title="加入本地歌单">＋</button>'}
      </div>
      <div class="card-name">${escapeHtml(song.name)}${srcTag(song)}</div>
      <div class="card-sub">${escapeHtml(song.artists || '')}${song.duration != null ? ' · ' + formatTime(song.duration) : ''}</div>
    </div>`;
}

/** 把一首歌加入播放队列。默认 = 插到当前播放曲之后(下一首);append=true 才追加队尾。
 *  ⚠️ 已在队列里的歌不再报「已在队列里」——把原位置搬到目标位置(2026-12 先生定调):
 *  默认 → 移到当前曲之后的下一首位置;Shift → 移到队尾;当前播放曲本身不动(只在提示里说明)。 */
function addSongToQueue(song, append = false) {
  if (!song) return;
  const key = songKey(song);
  const q = player.getQueue();
  const found = key ? q.findIndex((s) => songKey(s) === key) : -1;
  if (found >= 0) {
    if (append) {
      if (found === q.length - 1) return toast('已经是最后一首了');
      if (player.moveInQueue(found, 'bottom')) toast(`已把「${song.name}」移到队尾`);
      return;
    }
    if (found === player.index) return toast('这首歌正在播放中');
    if (found === player.index + 1) return toast('这首歌已经是下一首了');
    if (player.moveInQueue(found, 'next')) toast(`已把「${song.name}」移到下一首`);
    return;
  }
  const at = player.addToQueue(song, { next: !append });
  if (at == null) return;
  toast(append ? `已追加到队尾 · 共 ${player.getQueue().length} 首` : '已设为下一首');
}

/** 绑定一组歌曲条目(行/卡片通用):整块 = 播放;播放钮 = 播放;入队钮 = 入队;＋ = 本地歌单;
 *  ✕ = 移出队列;↑ = 置顶;↓ = 置底 */
function bindSongItems(container, songs, opts = {}) {
  if (!container) return;
  const { onPlay } = opts;
  container.querySelectorAll('[data-i]').forEach((item) => {
    const i = Number(item.dataset.i);
    const song = songs[i];
    if (!song) return;
    const play = () => (onPlay ? onPlay(i) : player.setQueue(songs, i));
    item.addEventListener('click', (e) => {
      // 置顶/置底是独立按钮,不能穿透成「播放」
      if (e.target.closest?.('.q-move')) return;
      play();
    });
    item.querySelector('.row-play, .play-badge')?.addEventListener('click', (e) => {
      e.stopPropagation();
      play();
    });
    item.querySelector('.row-queue, .card-queue')?.addEventListener('click', (e) => {
      e.stopPropagation();
      addSongToQueue(song, e.shiftKey);
    });
    item.querySelector('.row-add, .card-add')?.addEventListener('click', (e) => {
      e.stopPropagation();
      showAddToPlaylistUI(song);
    });
    item.querySelector('.q-remove')?.addEventListener('click', (e) => {
      e.stopPropagation();
      player.removeFromQueue(i);
    });
    // 置顶 / 置底:点击直达,不打断播放
    item.querySelector('.q-top')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (i === 0) return toast('已经是第一首了');
      if (player.moveInQueue(i, 'top')) toast(`「${song.name}」已置顶`);
    });
    item.querySelector('.q-bottom')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (i === player.getQueue().length - 1) return toast('已经是最后一首了');
      if (player.moveInQueue(i, 'bottom')) toast(`「${song.name}」已置底`);
    });
  });
}

// ---------- 队列拖拽排序:整首歌可拖,按上/下方向逐格移动 ----------
/** 拖拽热区 = 整首歌(整行 / 整卡)(2026-12 先生要求)。
 *  整行同时是「点击播放」,所以按下时先只记 pending,位移超过阈值才升级成拖拽 ——
 *  没超过阈值就松开 = 普通点击,照常播放。行内的按钮各自吃掉点击,不参与拖拽。
 *
 *  另有两颗快捷按钮(2026-12 先生第三轮定调):**↑ 置顶 / ↓ 置底,点击直达,不是拖拽**。
 *  拖动本身仍按方向逐格换位(向上拖上移、向下拖下移),两者互补:
 *  微调用拖、大跨调用按钮。 */
const QUEUE_DRAG_THRESHOLD = 4; // px:小于它视为手抖,仍按点击处理
const QUEUE_DRAG_EXCLUDE = '.q-move, .q-top, .q-bottom, .q-remove, .row-add, .card-add, .row-queue, .card-queue, .row-play, .play-badge';
const queueDrag = {
  list: null, el: null, active: false, pending: false, moved: false,
  sx: 0, sy: 0, baseY: 0, dy: 0, suppressUntil: 0,
};

function activateQueueDrag(e) {
  if (!queueDrag.el) return;
  queueDrag.pending = false;
  queueDrag.active = true;
  queueDrag.baseY = queueDrag.sy; // 位移从按下点算起
  queueDrag.dy = 0;
  queueDrag.el.style.transform = 'translateY(0)';
  queueDrag.el.classList.add('dragging');
  document.body.classList.add('queue-dragging');
  e?.preventDefault?.();
}

/** 按指针位置把拖拽行上移/下移:先算视觉位移(钳在列表内),再逐格与邻居换位 */
function stepQueueDrag(e) {
  const { list, el } = queueDrag;
  if (!list || !el) return;
  const listRect = list.getBoundingClientRect();
  // 行有自己的高度;钳制范围 = 不越出列表上下边界(拖到底就贴底,继续拖也不会飞出面板)
  const naturalTop = el.getBoundingClientRect().top - queueDrag.dy;
  const minDy = listRect.top - naturalTop;
  const maxDy = listRect.bottom - (naturalTop + el.offsetHeight);
  const lo = Math.min(minDy, maxDy);
  const hi = Math.max(minDy, maxDy);
  queueDrag.dy = Math.min(Math.max(e.clientY - queueDrag.baseY, lo), hi);
  el.style.transform = `translateY(${queueDrag.dy}px)`;

  // 换位:一次 move 里循环处理,快速拖动也能一次跨多格。
  // 触发点 = 相邻行的边界(不是「过中线」:中线要拖满整整一行才换,实测手感发滞)。
  // 两侧各留 SWAP_HYST 像素迟滞,指针停在边界上来回抖也不会反复横跳。
  const SWAP_HYST = 8;
  for (let guard = 0; guard < 200; guard++) {
    const items = [...list.querySelectorAll('[data-i]')];
    const i = items.indexOf(el);
    if (i === -1) break;
    const rect = el.getBoundingClientRect();
    const mid = rect.top + rect.height / 2;
    const prev = items[i - 1];
    const next = items[i + 1];
    let target = null;
    if (prev && mid < prev.getBoundingClientRect().bottom - SWAP_HYST) target = prev;
    else if (next && mid > next.getBoundingClientRect().top + SWAP_HYST) target = next;
    if (!target) break;
    // 记住换位前的视觉位置,换完补偿 baseY,画面不跳
    const before = rect.top;
    if (target === prev) list.insertBefore(el, prev);
    else list.insertBefore(next, el);
    queueDrag.baseY += el.getBoundingClientRect().top - before;
    queueDrag.dy = e.clientY - queueDrag.baseY;
    el.style.transform = `translateY(${queueDrag.dy}px)`;
    queueDrag.moved = true;
  }
}

function endQueueDrag(commit) {
  const list = queueDrag.list;
  const el = queueDrag.el;
  const moved = queueDrag.moved;
  const active = queueDrag.active;
  const order = list ? [...list.querySelectorAll('[data-i]')].map((n) => Number(n.dataset.i)) : [];
  queueDrag.active = false;
  queueDrag.pending = false;
  queueDrag.moved = false;
  queueDrag.el = null;
  queueDrag.dy = 0;
  if (el) {
    el.style.transform = '';
    el.classList.remove('dragging');
  }
  document.body.classList.remove('queue-dragging');
  if (!active || !list) return;
  // 拖过就必须重绘:DOM 被搬动后行上的 data-i 与事件闭包仍是旧下标,
  // 不重绑的话「拖完再点播放 / 移除」会作用到错误的歌(2026-12 实测);
  // 顺序非法时 setQueueOrder 返回 false,重绘同样能还原成原序。
  if (moved) {
    // 松手后浏览器会补发一次 click;拖完绝不能顺手触发「播放」。
    // 用时间窗而非布尔标记:拖拽后如果压根没补 click(纯合成事件/某些输入设备),
    // 布尔标记会一直留着,把用户下一次正常点击也吞掉(2026-12 实测)
    queueDrag.suppressUntil = Date.now() + 300;
    if (commit) player.setQueueOrder(order);
    renderQueue();
  }
}

window.addEventListener('pointermove', (e) => {
  if (queueDrag.pending && !queueDrag.active && queueDrag.el) {
    if (Math.hypot(e.clientX - queueDrag.sx, e.clientY - queueDrag.sy) < QUEUE_DRAG_THRESHOLD) return;
    activateQueueDrag(e);
  }
  if (!queueDrag.active) return;
  stepQueueDrag(e);
});
window.addEventListener('pointerup', () => endQueueDrag(true));
window.addEventListener('pointercancel', () => endQueueDrag(false));
// 拖拽真的发生过 → 吞掉紧随其后的那次 click(捕获阶段最稳:目标元素可能已被重绘替换)
document.addEventListener('click', (e) => {
  if (Date.now() >= queueDrag.suppressUntil) return;
  queueDrag.suppressUntil = 0;
  e.stopPropagation();
  e.preventDefault();
}, true);

/** 给队列列表挂整行拖拽(列表每次重渲染都是新节点,不会累积监听) */
function bindQueueDrag(list) {
  if (!list) return;
  queueDrag.list = list;
  // 封面是 <img>,按下拖动会触发浏览器原生图片拖拽(拖出一个半透明小图、还抢走 pointer 事件),
  // 整行可拖之后必须显式关掉它(2026-12)
  list.querySelectorAll('img').forEach((img) => { img.draggable = false; });
  list.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const el = e.target.closest?.('[data-i]');
    if (!el) return;
    if (e.target.closest?.(QUEUE_DRAG_EXCLUDE)) return; // 行内按钮:交给各自的 click
    queueDrag.pending = true;
    queueDrag.active = false;
    queueDrag.moved = false;
    queueDrag.el = el;
    queueDrag.sx = e.clientX;
    queueDrag.sy = e.clientY;
  });
  // 置顶/置底按钮自己处理 click(stopPropagation),这里只兜底一层:
  // 万一 click 从按钮漏出来,也不能穿透成「点这行 = 播放」
  list.addEventListener('click', (e) => {
    if (!e.target.closest?.('.q-move, .q-top, .q-bottom')) return;
    e.stopPropagation();
  });
}

// ---------- 加入本地歌单(推荐/搜索/榜单/歌单的在线歌均可收入)+ 歌单封面选择 ----------
/** 通用玻璃弹层:返回 { ov, menu, close };点击遮罩关闭 */
function overlayOpen(html) {
  const ov = document.createElement('div');
  ov.className = 'vmp-overlay';
  const menu = document.createElement('div');
  menu.className = 'vmp-menu';
  menu.innerHTML = html;
  ov.appendChild(menu);
  const close = () => ov.remove();
  ov.addEventListener('click', (e) => { if (e.target === ov) close(); });
  document.body.appendChild(ov);
  return { ov, menu, close };
}

/** 把一首歌(本地/在线/网易云/QQ)加入歌单:弹层选歌单或新建
 *  2026-12-11 起分两区:上半「本地歌单」(浏览器内,离线可播),下半「平台歌单」
 *  (写进账号,需对应平台登录)。平台区只列**自己创建**的歌单,他人歌单只读。 */
function showAddToPlaylistUI(song) {
  if (
    !song ||
    (!song.hash && !song.localId && !(song.source === 'netease' && song.id != null) && !(song.source === 'qq' && song.id != null))
  )
    return;
  const src = song.source || 'kugou';
  const srcName = sourceLabel(src);
  const lists = localMusic.getPlaylists();
  const rows = lists.length
    ? lists.map((pl) => {
        const count = (pl.songIds?.length || 0) + (pl.onlineSongs?.length || 0);
        return `<button class="vmp-item" data-id="${escapeHtml(pl.id)}"><span class="vmp-item-name">${escapeHtml(pl.name)}</span><span class="vmp-item-sub">${count} 首</span></button>`;
      }).join('')
    : '<div class="vmp-empty">还没有本地歌单</div>';
  const { menu, close } = overlayOpen(
    `<div class="vmp-head">加入歌单<span class="vmp-head-sub">${escapeHtml(song.name)}</span></div>
     <div class="vmp-sec">本地歌单</div>
     <div class="vmp-list">${rows}</div>
     <div class="vmp-sec">${escapeHtml(srcName)}账号歌单</div>
     <div class="vmp-list" id="vmp-plat-list"><div class="vmp-empty">读取中…</div></div>
     <div class="vmp-actions"><button class="vmp-btn" data-act="new">＋ 新建本地歌单</button><button class="vmp-btn" data-act="cancel">取消</button></div>`
  );
  menu.querySelectorAll('.vmp-item[data-id]').forEach((b) => {
    b.addEventListener('click', () => {
      const name = b.querySelector('.vmp-item-name').textContent;
      if (localMusic.addSongToPlaylist(b.dataset.id, song)) {
        syncLocalPlaylistCounts();
        toast(`已加入「${name}」`);
      } else {
        toast('加入失败,请重试', true);
      }
      close();
    });
  });
  menu.querySelector('[data-act=cancel]').addEventListener('click', close);
  menu.querySelector('[data-act=new]').addEventListener('click', () => {
    menu.innerHTML =
      `<div class="vmp-head">新建本地歌单</div>
       <div class="vmp-list"><input id="vmp-new-name" class="vmp-input" type="text" placeholder="歌单名称" value="${escapeHtml(song.name)}"></div>
       <div class="vmp-actions"><button class="vmp-btn" data-act="ok">创建并加入</button><button class="vmp-btn" data-act="cancel">取消</button></div>`;
    menu.querySelector('[data-act=cancel]').addEventListener('click', close);
    menu.querySelector('[data-act=ok]').addEventListener('click', async () => {
      const name = menu.querySelector('#vmp-new-name').value.trim() || song.name || '我的歌单';
      const pl = await localMusic.createPlaylist(name, [], []);
      if (localMusic.addSongToPlaylist(pl.id, song)) {
        insertMyPlaylist({ specialid: 'local:' + pl.id, specialname: name, img: '', count: 1, local: true });
        toast(`已创建「${name}」并加入`);
      }
      close();
    });
  });
  fillPlatformPlaylists(menu, song, close);
}

/** 测试钩子:直接打开「加入歌单」弹层(CDP 断言分区与未登录文案用,不参与业务逻辑) */
window.__APP_ADD_UI_TEST = (song) => {
  showAddToPlaylistUI(song);
  return true;
};

/** 平台歌单区:仅列自己在对应平台创建的歌单;未登录/为空/跨平台均给明确文案 */
async function fillPlatformPlaylists(menu, song, close) {
  const box = menu.querySelector('#vmp-plat-list');
  if (!box) return;
  const src = song.source || 'kugou';
  const srcName = sourceLabel(src);
  const logged =
    src === 'netease' ? !!netease.getNeteaseLogin()?.userId
    : src === 'qq' ? !!(await qq.getQqStatus().catch(() => ({})))?.loggedIn
    : api.hasLogin();
  if (!logged) {
    box.innerHTML = `<div class="vmp-empty">未登录${escapeHtml(srcName)}账号 —— 登录后才能把歌加进平台歌单</div>`;
    return;
  }
  const lists = await platformPlaylists.getMyCreatedPlaylists(src).catch(() => []);
  if (!lists.length) {
    box.innerHTML = `<div class="vmp-empty">${escapeHtml(srcName)}账号下还没有你创建的歌单(先在${escapeHtml(srcName)}里建一个)</div>`;
    return;
  }
  box.innerHTML = lists
    .map(
      (pl) =>
        `<button class="vmp-item" data-plat="${escapeHtml(pl.id)}"><span class="vmp-item-name">${escapeHtml(pl.name)}</span><span class="vmp-item-sub">${pl.count ? `${pl.count} 首` : ''}</span></button>`
    )
    .join('');
  box.querySelectorAll('.vmp-item[data-plat]').forEach((b) => {
    b.addEventListener('click', async () => {
      const name = b.querySelector('.vmp-item-name').textContent;
      b.disabled = true;
      const r = await platformPlaylists.addSongToPlatformPlaylist(src, b.dataset.plat, song);
      if (r.ok) {
        toast(`已加入「${name}」`);
        close();
      } else {
        toast(r.error || '加入失败', true);
        b.disabled = false;
      }
    });
  });
}

/** 图片 → 480×480 居中正方形 WebP(歌单自定义封面,控体积) */
function makeSquareCover(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const im = new Image();
    im.onload = () => {
      URL.revokeObjectURL(url);
      const S = 480;
      const cv = document.createElement('canvas');
      cv.width = cv.height = S;
      const ctx = cv.getContext('2d');
      const side = Math.min(im.width, im.height);
      ctx.drawImage(im, (im.width - side) / 2, (im.height - side) / 2, side, side, 0, 0, S, S);
      cv.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob fail'))), 'image/webp', 0.85);
    };
    im.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片解码失败')); };
    im.src = url;
  });
}

/** 歌单封面选择:歌单内歌曲封面缩略图 / 本机图片上传(压缩 480 WebP 存 IDB) */
async function showCoverPicker(pl) {
  const songs = localMusic.getPlaylistSongs(pl);
  const items = [];
  for (const s of songs) {
    let src = '';
    if (s.localId) {
      src = await localMusic.getCoverUrl(s.localId).catch(() => '');
    } else {
      src = fixImgUrl(s.img, 240);
    }
    if (src) items.push({ src, song: s });
  }
  const grid = items.length
    ? `<div class="plc-grid">${items.map((it, i) => `<button class="plc-item" data-i="${i}"><img src="${escapeHtml(it.src)}" alt=""></button>`).join('')}</div>`
    : '<div class="vmp-empty">歌单内暂无带封面的歌</div>';
  const { menu, close } = overlayOpen(
    `<div class="vmp-head">选择歌单封面</div>${grid}
     <div class="vmp-actions"><button class="vmp-btn" data-act="upload">📁 从本机选图片</button><button class="vmp-btn" data-act="cancel">取消</button></div>`
  );
  menu.querySelectorAll('.plc-item').forEach((b) => {
    b.addEventListener('click', async () => {
      await localMusic.setPlaylistCoverFromSong(pl.id, items[Number(b.dataset.i)].song);
      toast('封面已更新');
      close();
      renderMyPlaylists();
    });
  });
  menu.querySelector('[data-act=cancel]').addEventListener('click', close);
  menu.querySelector('[data-act=upload]').addEventListener('click', () => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'image/*';
    inp.onchange = async () => {
      const f = inp.files?.[0];
      inp.value = '';
      if (!f) return;
      try {
        await localMusic.setCustomCover(pl.id, await makeSquareCover(f));
        toast('封面已更新');
        close();
        renderMyPlaylists();
      } catch { toast('图片处理失败,请重试', true); }
    };
    inp.click();
  });
}

/** 标记当前播放行:加 .playing + 序号处插入均衡条 */
/** 标记当前播放条目:列表行加 .playing + 序号处插入均衡条;卡片视图整卡点亮(2026-12) */
export function markPlayingRows(hash) {
  document.querySelectorAll('.song-row.playing').forEach((r) => {
    if (r.dataset.hash !== hash) {
      r.classList.remove('playing');
      r.querySelector('.idx .eq')?.remove();
      if (r.querySelector('.idx')) r.querySelector('.idx').textContent = r.dataset.origIdx ?? '';
    }
  });
  document.querySelectorAll('.song-card.playing').forEach((c) => {
    if (c.dataset.hash !== hash) c.classList.remove('playing');
  });
  if (!hash) return;
  document.querySelectorAll(`.song-row[data-hash="${hash}"]`).forEach((r) => {
    r.classList.add('playing');
    const idx = r.querySelector('.idx');
    if (idx && !idx.querySelector('.eq')) {
      idx.dataset.origIdx = idx.textContent;
      idx.innerHTML = '<span class="eq"><span></span><span></span><span></span></span>';
    }
  });
  document.querySelectorAll(`.song-card[data-hash="${hash}"]`).forEach((c) => c.classList.add('playing'));
}

/** 本地歌封面:从 IDB 现取 objectURL 到渲染副本(原始队列对象不动,避免 blob URL 被持久化) */
const resolveLocalImgs = (songs) => Promise.all(songs.map(async (s) =>
  (s?.local && s.cover) ? { ...s, img: await localMusic.getCoverUrl(s.localId).catch(() => '') } : s));

// ---------- 右侧抽屉与队列 ----------
function openDrawer() {
  el.rightDrawer.classList.add('open');
}
function closeDrawer() {
  el.rightDrawer.classList.remove('open');
}
function toggleDrawer() {
  el.rightDrawer.classList.toggle('open');
}

/** 抽屉标签页切换:浏览 / 队列 / 视觉 / 设置 */
function switchTab(tab) {
  if (tab !== 'browse' && tab !== 'queue' && tab !== 'visual' && tab !== 'settings') return;
  activeTab = tab;
  el.rightDrawer.dataset.tab = tab; // CSS 据此收纳账号卡/搜索区(只有浏览页需要它们)
  document.querySelectorAll('.drawer-tab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tab);
  });
  el.browsePane.hidden = tab !== 'browse';
  el.queuePane.hidden = tab !== 'queue';
  el.visualPane.hidden = tab !== 'visual';
  el.settingsPane.hidden = tab !== 'settings';
  if (tab === 'queue') renderQueue();
  if (tab === 'settings') refreshSettings(); // 每次进设置页刷新缓存占用/译文条数
}

/** 队列页内检索词(只在播放队列里找,不影响全站搜索、不改队列本身) */
let queueQuery = '';

/** 列表内检索:按空格分词(AND),小写包含匹配歌名/歌手;返回保留原始下标的行 */
function filterRowsByQuery(display, query) {
  const words = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return display.map((s, i) => ({ s, i }));
  const out = [];
  display.forEach((s, i) => {
    const hay = `${s.name || ''} ${s.artists || ''}`.toLowerCase();
    if (words.every((w) => hay.includes(w))) out.push({ s, i });
  });
  return out;
}

/** 列表内检索框(歌单曲目/专辑曲目/推荐/搜索结果共用;队列页另有自己的 id) */
function listSearchHtml(query, placeholder = '在当前列表中检索歌曲 / 歌手') {
  return `<div class="queue-search">
    <input id="list-search-input" class="queue-search-input" type="search" placeholder="${placeholder}" autocomplete="off" spellcheck="false" value="${escapeHtml(query)}">
    <button id="list-search-clear" class="queue-search-clear" title="清空检索"${query ? '' : ' hidden'}>✕</button>
  </div>`;
}

/** 按搜索词过滤队列显示列表,保留原始队列下标(点击/移除/置顶置底都要用真实下标) */
function queueFiltered(display) {
  return filterRowsByQuery(display, queueQuery);
}

/**
 * 挂「列表内检索」:host 里必须有 #list-search-input / #list-search-clear / #list-search-area。
 * 只过滤当前显示的列表,数据与下标不变(过滤后的行 data-i 仍用原始下标);
 * queryRef 跨 paint 保存,切换列表/卡片视图时检索词不丢。
 */
function bindListSearch(host, display, songs, ctx, opts, queryRef) {
  const input = host.querySelector('#list-search-input');
  const clear = host.querySelector('#list-search-clear');
  const area = host.querySelector('#list-search-area');
  if (!input || !area) return;
  const paintArea = () => {
    const rows = filterRowsByQuery(display, queryRef.value);
    area.innerHTML = rows.length
      ? songCollectionHtml(rows.map((r) => r.s), ctx, { ...opts, indexMap: rows.map((r) => r.i) })
      : emptyBox('当前列表里没有匹配的歌曲');
    bindCoverFallback(area);
    const list = area.querySelector('.song-list, .song-cards');
    if (list) bindSongItems(list, songs, opts);
    const cur = player.getCurrent();
    if (cur) markPlayingRows(songKey(cur));
  };
  input.addEventListener('input', () => {
    queryRef.value = input.value;
    if (clear) clear.hidden = !queryRef.value;
    paintArea();
  });
  clear?.addEventListener('click', () => {
    queryRef.value = '';
    input.value = '';
    if (clear) clear.hidden = true;
    paintArea();
    input.focus();
  });
  paintArea();
}

/** 渲染播放队列:当前曲高亮(复用 markPlayingRows),点击任意行切歌;
 *  「队列」上下文同样支持列表/卡片切换;整行 / 整卡都能直接拖拽排序(2026-12 先生要求);
 *  队列页顶部搜索框只检索当前播放队列(2026-12 先生要求) */
async function renderQueue() {
  const q = player.getQueue();
  if (!q.length) {
    queueQuery = '';
    el.queueView.innerHTML = emptyBox('队列为空 · 去浏览页挑几首歌吧');
    return;
  }
  const display = await resolveLocalImgs(q); // 仅渲染用副本,不污染队列持久化数据
  if (player.getQueue() !== q) return renderQueue(); // await 期间队列被换过:重来
  const paint = () => {
    // 切视图复用同一份渲染数据,但队列可能在这期间被增删过(display 是旧快照):
    // 一旦发现队列换了,直接整段重来,避免画出过期的行
    if (player.getQueue() !== q || player.getQueue().length !== display.length) return renderQueue();
    const hadFocus = document.activeElement?.id === 'queue-search-input';
    el.queueView.innerHTML =
      `<div class="view-title">🗂 播放队列${viewToggleHtml('queue')}<span class="sub" id="queue-sub"></span></div>` +
      `<div class="queue-search">
         <input id="queue-search-input" class="queue-search-input" type="search" placeholder="在播放队列中搜索歌曲 / 歌手" autocomplete="off" spellcheck="false" value="${escapeHtml(queueQuery)}">
         <button id="queue-search-clear" class="queue-search-clear" title="清空搜索"${queueQuery ? '' : ' hidden'}>✕</button>
       </div>` +
      `<div id="queue-list"></div>`;
    const listBox = el.queueView.querySelector('#queue-list');
    const sub = el.queueView.querySelector('#queue-sub');
    const input = el.queueView.querySelector('#queue-search-input');
    const clearBtn = el.queueView.querySelector('#queue-search-clear');

    const paintList = () => {
      const rows = queueFiltered(display);
      listBox.innerHTML = rows.length
        ? songCollectionHtml(rows.map((r) => r.s), 'queue', { queue: true, indexMap: rows.map((r) => r.i) })
        : emptyBox('队列里没有匹配的歌曲');
      sub.textContent = queueQuery.trim()
        ? `匹配 ${rows.length} / 共 ${display.length} 首 · 只在播放队列中检索`
        : `共 ${display.length} 首 · 按住任意一首拖动排序 · 点击播放`;
      bindCoverFallback(listBox);
      const listEl = listBox.querySelector('.song-list, .song-cards');
      if (!listEl) return;
      bindSongItems(listEl, q, { onPlay: (i) => player.playAt(i) });
      // 搜索过滤时禁用拖拽:可见子集重排会打乱未显示的队列项(清空搜索即可恢复拖动)
      if (!queueQuery.trim()) bindQueueDrag(listEl);
      const cur = player.getCurrent();
      if (cur) markPlayingRows(songKey(cur));
    };

    input.addEventListener('input', () => {
      queueQuery = input.value;
      clearBtn.hidden = !queueQuery;
      paintList();
    });
    clearBtn.addEventListener('click', () => {
      queueQuery = '';
      input.value = '';
      clearBtn.hidden = true;
      paintList();
      input.focus();
    });
    bindViewToggle(el.queueView, paint);
    paintList();
    if (hadFocus) input.focus();
  };
  paint();
}

/** 歌曲集合:按当前模式输出列表行或卡片网格(ctx 决定偏好),行/卡片模板同源。
 *  opts.indexMap:过滤显示时,显示行 → 原始队列下标(缺省按顺序 0..n-1) */
function songCollectionHtml(songs, ctx, opts = {}) {
  const mode = getViewMode(ctx);
  const idxMap = Array.isArray(opts.indexMap) ? opts.indexMap : null;
  const items = songs.map((s, i) => {
    const k = idxMap ? idxMap[i] : i;
    return mode === 'card' ? songCard(s, k, opts) : songRow(s, k, opts);
  });
  return mode === 'card'
    ? `<div class="song-cards">${items.join('')}</div>`
    : `<div class="song-list">${items.join('')}</div>`;
}

/** 沉浸页退一层:点页面自带的返回键(专辑/歌单/榜单详情共用 .back-btn)。
    返回 false 表示当前不在子页面 —— 调用方继续走自己的逻辑(关面板)。 */
function goBackOneLevel() {
  const back = el.main.querySelector('.back-btn');
  if (!back) return false;
  back.click();
  return true;
}

// ---------- 视图路由 ----------
/** 子视图 → 归属的导航项。null = 该层不属于任何导航项(账号页 / 搜索结果),指示交给搜索框。
    搜索族(song / 带关键字的 album·playlist)一律 null:它们是从搜索框来的,不是从导航来的。 */
const VIEW_PARENT = { recommend: 'recommend', rank: 'rank', album: 'album', my: 'my', playlist: null, user: null, song: null };

/** 导航高亮:当前视图命中父项时,主项亮起;若当前正停在子页(.back-btn 存在),
 *  父项只留弱指示(.parent-active)——层级看得见,又不抢当前页的焦点。
 *  forceTop:路由切换时用。showView 执行时 #main 里还是上一页的内容,
 *  若上一页恰是子页(带返回键)会被误判成 subPage,所以路由侧强制按顶级算;
 *  子页渲染不经过 showView,由 MutationObserver 那条路径用 forceTop=false 补上。 */
function syncNavHighlight(name, forceTop = false) {
  const parent = Object.prototype.hasOwnProperty.call(VIEW_PARENT, name) ? VIEW_PARENT[name] : null;
  const isSubPage = !forceTop && !!el.main.querySelector('.back-btn');
  const isSelf = parent != null && parent === name && !isSubPage;
  const isParentOfSub = parent != null && parent === name && isSubPage;
  document.querySelectorAll('.nav-item').forEach((b) => {
    const v = b.dataset.view;
    b.classList.toggle('active', isSelf && v === parent);
    b.classList.toggle('parent-active', isParentOfSub && v === parent);
  });
  // 歌曲搜索结果不在四个导航项里(它们是「专辑/歌单」入口),于是让搜索框自己亮起表示「当前在搜索」
  document.querySelector('.drawer-search')?.classList.toggle('searching', name === 'song');
}

function showView(name, param) {
  currentView = name;
  // 所有视图都渲染在 #browse-pane 里:若此刻停在队列/视觉/设置,先切回浏览,
  // 否则内容会画进隐藏面板、用户什么也看不到(2026-11-25 搜索/导航只在浏览页显示后必须保证)
  if (activeTab !== 'browse') switchTab('browse');
  syncNavHighlight(name, true); // 路由切换:这一页必然是顶级视图,别被上一页残留的 .back-btn 带偏
  switch (name) {
    case 'recommend': return renderRecommend();
    case 'rank': return renderRankList();
    case 'song': return renderSongSearch(param ?? pendingSearch);
    case 'album': return renderAlbumSearch(param ?? pendingSearch);
    case 'playlist': return renderPlaylistSearch(param ?? pendingSearch);
    case 'my': return renderMyPlaylists();
    case 'user': return renderUserPage();
    default: console.warn('未知视图:', name);
  }
}

// ---------- 推荐 ----------
async function renderRecommend() {
  el.main.innerHTML = '<div class="view-title">✨ 每日推荐<span class="sub">猜你喜欢 · 点卡片即播</span></div>' + loadingBox();
  try {
    const songs = cache.recommend || (cache.recommend = await api.getRecommendSongs());
    if (!songs.length) return (el.main.innerHTML = emptyBox('推荐列表暂时为空'));
    const queryRef = { value: '' };
    const paint = () => {
      el.main.innerHTML = '<div class="view-title">✨ 每日推荐' + viewToggleHtml('recommend') +
        '<span class="sub">猜你喜欢 · 点卡片即播 · 悬停加号可加入队列</span></div>' +
        listSearchHtml(queryRef.value) +
        `<div id="list-search-area"></div>`;
      bindCoverFallback(el.main);
      bindViewToggle(el.main, paint);
      bindListSearch(el.main, songs, songs, 'recommend', {}, queryRef);
    };
    paint();
  } catch {
    el.main.innerHTML = emptyBox('加载失败');
    toast('无法连接音乐服务,请稍后重试', true);
  }
}

// ---------- 榜单 ----------
async function renderRankList() {
  el.main.innerHTML = '<div class="view-title">🏆 排行榜<span class="sub">官方榜单 · 点开即听</span></div>' + loadingBox();
  try {
    const ranks = cache.ranks || (cache.ranks = await api.getRankLists());
    if (!ranks.length) return (el.main.innerHTML = emptyBox('榜单暂时为空'));
    const cards = ranks.map(
      (r, i) => `
      <div class="card" data-i="${i}">
        <div class="card-play-hint">${coverImg(r.img, 480)}<button class="play-badge">▶</button></div>
        <div class="card-name">${escapeHtml(r.rankname)}</div>
        <div class="card-sub">点击查看榜单歌曲</div>
      </div>`
    );
    el.main.innerHTML = '<div class="view-title">🏆 排行榜<span class="sub">官方榜单 · 点开即听</span></div>' +
      `<div class="card-grid">${cards.join('')}</div>`;
    bindCoverFallback(el.main);
    el.main.querySelectorAll('.card').forEach((c) => {
      c.addEventListener('click', () => renderRankSongs(ranks[Number(c.dataset.i)]));
    });
  } catch {
    el.main.innerHTML = emptyBox('加载失败');
    toast('无法连接音乐服务,请稍后重试', true);
  }
}

async function renderRankSongs(rank) {
  el.main.innerHTML =
    `<div class="view-title"><button class="back-btn">‹ 返回榜单</button> ${escapeHtml(rank.rankname)}</div>` + loadingBox();
  el.main.querySelector('.back-btn').addEventListener('click', () => renderRankList());
  try {
    const songs = await api.getRankSongs(rank.rankid, rank.img);
    if (!songs.length) return (el.main.innerHTML = `<div class="view-title"><button class="back-btn">‹ 返回榜单</button> ${escapeHtml(rank.rankname)}</div>` + emptyBox('该榜单暂时没有歌曲'));
    renderSongListView(songs, rank.rankname, rank.img);
  } catch {
    el.main.innerHTML = `<div class="view-title"><button class="back-btn">‹ 返回榜单</button> ${escapeHtml(rank.rankname)}</div>` + emptyBox('加载失败');
    toast('无法连接音乐服务,请稍后重试', true);
  }
}

async function renderSongListView(songs, title, opts = {}) {
  const { coverUrl = '', sub = `共 ${songs.length} 首`, backLabel = '‹ 返回榜单', onBack = renderRankList } = opts;
  const display = await resolveLocalImgs(songs); // 仅渲染用副本,绑定仍用原始 songs
  const queryRef = { value: '' }; // 列表内检索词(切卡片/列表视图保留)
  const paint = () => {
    const withCover = display.map((s) => (coverUrl && !s.img ? { ...s, img: coverUrl } : s));
    el.main.innerHTML =
      `<div class="view-title"><button class="back-btn">${escapeHtml(backLabel)}</button> ${escapeHtml(title)}${viewToggleHtml('songs')}<span class="sub">${escapeHtml(sub)}</span></div>` +
      listSearchHtml(queryRef.value) +
      `<div id="list-search-area"></div>`;
    bindCoverFallback(el.main);
    el.main.querySelector('.back-btn').addEventListener('click', onBack);
    bindViewToggle(el.main, paint);
    bindListSearch(el.main, withCover, songs, 'songs', {}, queryRef);
  };
  paint();
}

// ---------- 歌曲 ----------
async function renderSongSearch(keyword) {
  pendingSearch = keyword || '';
  const title = keyword
    ? `🎵 搜索歌曲<span class="sub">「${escapeHtml(keyword)}」的结果</span>`
    : '🎵 歌曲<span class="sub">搜索歌名或歌手,例如:晴天 周杰伦</span>';
  if (!keyword) {
    el.main.innerHTML = `<div class="view-title">${title}</div>` + emptyBox('在顶部搜索框输入歌名或歌手开始探索');
    return;
  }
  el.main.innerHTML = `<div class="view-title">${title}</div>` + loadingBox();
  try {
    // 三平台搜索:主平台相关结果不够才去其它平台补搜(策略见 multi-source.js)
    const r = await searchAcrossPlatforms(keyword);
    const songs = r.songs;
    if (!songs.length) {
      el.main.innerHTML = `<div class="view-title">${title}</div>` + emptyBox('未找到相关歌曲,换个关键词试试');
      return;
    }
    // 补搜提示:说清「从哪些平台补的」,不再写死「两个平台」
    const others = (r.tried || []).filter((s) => s !== r.primary).map(sourceLabel);
    const srcHint = r.usedSecondary
      ? `<div class="search-src-hint">${
          r.fromFallback
            ? `主平台(${sourceLabel(r.primary)})无相关结果,已从 ${others.join(' / ') || sourceLabel(r.secondary)} 补搜`
            : `已合并 ${[sourceLabel(r.primary), ...others].join(' / ')} 的搜索结果`
        }</div>`
      : '';
    const queryRef = { value: '' };
    const paint = () => {
      el.main.innerHTML = `<div class="view-title">${title}${viewToggleHtml('search')}</div>${srcHint}` +
        listSearchHtml(queryRef.value) +
        `<div id="list-search-area"></div>`;
      bindCoverFallback(el.main);
      bindViewToggle(el.main, paint);
      bindListSearch(el.main, songs, songs, 'search', {}, queryRef);
    };
    paint();
  } catch {
    el.main.innerHTML = `<div class="view-title">${title}</div>` + emptyBox('加载失败');
    toast('无法连接音乐服务,请稍后重试', true);
  }
}

// ---------- 专辑 ----------
async function renderAlbumSearch(keyword) {
  pendingSearch = keyword || '';
  const title = keyword
    ? `💿 搜索专辑<span class="sub">「${escapeHtml(keyword)}」的结果</span>`
    : '💿 专辑<span class="sub">搜索歌手或专辑名,例如:周杰伦</span>';
  if (!keyword) {
    el.main.innerHTML = `<div class="view-title">${title}</div>` + emptyBox('在顶部搜索框输入关键词开始探索');
    return;
  }
  el.main.innerHTML = `<div class="view-title">${title}</div>` + loadingBox();
  try {
    const albums = await api.searchAlbums(keyword);
    if (!albums.length) {
      el.main.innerHTML = `<div class="view-title">${title}</div>` + emptyBox('未找到相关专辑,换个关键词试试');
      return;
    }
    const cards = albums.map(
      (a, i) => `
      <div class="card" data-i="${i}">
        <div class="card-play-hint">${coverImg(a.img, 480)}<button class="play-badge">▶</button></div>
        <div class="card-name">${escapeHtml(a.albumname)}</div>
        <div class="card-sub">${escapeHtml(a.singer)}</div>
      </div>`
    );
    el.main.innerHTML = `<div class="view-title">${title}</div><div class="card-grid">${cards.join('')}</div>`;
    bindCoverFallback(el.main);
    el.main.querySelectorAll('.card').forEach((c) => {
      c.addEventListener('click', () => renderAlbumSongs(albums[Number(c.dataset.i)]));
    });
  } catch {
    el.main.innerHTML = `<div class="view-title">${title}</div>` + emptyBox('加载失败');
    toast('无法连接音乐服务,请稍后重试', true);
  }
}

async function renderAlbumSongs(album) {
  el.main.innerHTML =
    `<div class="view-title"><button class="back-btn">‹ 返回专辑搜索</button> ${escapeHtml(album.albumname)}<span class="sub">${escapeHtml(album.singer)}</span></div>` + loadingBox();
  el.main.querySelector('.back-btn').addEventListener('click', () => renderAlbumSearch(pendingSearch));
  try {
    const songs = await api.getAlbumSongs(album.albumid);
    if (!songs.length) return (el.main.innerHTML = `<div class="view-title"><button class="back-btn">‹ 返回专辑搜索</button> ${escapeHtml(album.albumname)}</div>` + emptyBox('该专辑暂时没有歌曲'));
    const queryRef = { value: '' };
    const paint = () => {
      const display = songs.map((s) => (album.img && !s.img ? { ...s, img: album.img } : s));
      el.main.innerHTML =
        `<div class="view-title"><button class="back-btn">‹ 返回专辑搜索</button> ${escapeHtml(album.albumname)}${viewToggleHtml('songs')}<span class="sub">${escapeHtml(album.singer)} · 共 ${songs.length} 首</span></div>` +
        listSearchHtml(queryRef.value) +
        `<div id="list-search-area"></div>`;
      el.main.querySelector('.back-btn').addEventListener('click', () => renderAlbumSearch(pendingSearch));
      bindCoverFallback(el.main);
      bindViewToggle(el.main, paint);
      bindListSearch(el.main, display, songs, 'songs', {}, queryRef);
    };
    paint();
  } catch {
    el.main.innerHTML = `<div class="view-title"><button class="back-btn">‹ 返回专辑搜索</button> ${escapeHtml(album.albumname)}</div>` + emptyBox('加载失败');
    toast('无法连接音乐服务,请稍后重试', true);
  }
}

// ---------- 歌单 ----------
async function renderPlaylistSearch(keyword) {
  pendingSearch = keyword || '';
  const title = keyword
    ? `🎶 搜索歌单<span class="sub">「${escapeHtml(keyword)}」的结果</span>`
    : '🎶 歌单<span class="sub">搜索主题歌单,例如:轻音乐</span>';
  if (!keyword) {
    el.main.innerHTML = `<div class="view-title">${title}</div>` + emptyBox('在顶部搜索框输入关键词开始探索');
    return;
  }
  el.main.innerHTML = `<div class="view-title">${title}</div>` + loadingBox();
  try {
    const lists = await api.searchPlaylists(keyword);
    if (!lists.length) {
      el.main.innerHTML = `<div class="view-title">${title}</div>` + emptyBox('未找到相关歌单,换个关键词试试');
      return;
    }
    const cards = lists.map(
      (p, i) => `
      <div class="card" data-i="${i}">
        <div class="card-play-hint">${coverImg(p.img, 480)}<button class="play-badge">▶</button><button class="card-add card-star" title="收藏到我的酷狗账号">☆</button></div>
        <div class="card-name">${escapeHtml(p.specialname)}</div>
        <div class="card-sub">${escapeHtml(p.nickname)}${p.playCount ? ` · ${Number(p.playCount).toLocaleString()}次播放` : ''}</div>
      </div>`
    );
    el.main.innerHTML = `<div class="view-title">${title}</div><div class="card-grid">${cards.join('')}</div>`;
    bindCoverFallback(el.main);
    el.main.querySelectorAll('.card').forEach((c) => {
      const pl = lists[Number(c.dataset.i)];
      c.addEventListener('click', () => renderPlaylistSongs(pl));
      // ☆ 收藏到酷狗账号:stopPropagation,别把点击穿给「进歌单」
      c.querySelector('.card-star')?.addEventListener('click', (e) => {
        e.stopPropagation();
        collectPlaylistToKuGou(pl);
      });
    });
  } catch {
    el.main.innerHTML = `<div class="view-title">${title}</div>` + emptyBox('加载失败');
    toast('无法连接音乐服务,请稍后重试', true);
  }
}

/** 歌单曲目(m.kugou 老接口仅前 10 首;私有歌单提示无法获取) */
async function renderPlaylistSongs(list, opts = {}) {
  const backLabel = opts.backLabel || '‹ 返回歌单';
  const onBack = opts.onBack || (() => renderPlaylistSearch(pendingSearch));
  const back = () => el.main.querySelector('.back-btn')?.addEventListener('click', onBack);
  el.main.innerHTML =
    `<div class="view-title"><button class="back-btn">${escapeHtml(backLabel)}</button> ${escapeHtml(list.specialname)}</div>` + loadingBox();
  back();
  try {
    const { name, songs, error } = await api.getPlaylistSongs(list.specialid);
    const title = name || list.specialname;
    if (error) {
      el.main.innerHTML =
        `<div class="view-title"><button class="back-btn">${escapeHtml(backLabel)}</button> ${escapeHtml(title)}</div>` + emptyBox(error);
      back();
      toast(error, true);
      return;
    }
    const isLink = /^https?:/i.test(String(list.specialid || ''));
    renderSongListView(songs, title, {
      sub: isLink ? `共 ${songs.length} 首 · 分享链接完整列表` : `共 ${songs.length} 首 · 接口仅提供前 10 首`,
      backLabel,
      onBack,
    });
  } catch {
    el.main.innerHTML =
      `<div class="view-title"><button class="back-btn">${escapeHtml(backLabel)}</button> ${escapeHtml(list.specialname)}</div>` + emptyBox('加载失败');
    back();
    toast('无法连接歌单服务', true);
  }
}

// ---------- 我的歌单(粘贴链接/歌单号添加,本地保存) ----------
const MY_KEY = 'vmp.myplaylists.v1';

function loadMyPlaylists() {
  try {
    const a = JSON.parse(localStorage.getItem(MY_KEY) || '[]');
    return Array.isArray(a) ? a : [];
  } catch {
    return [];
  }
}

function saveMyPlaylists(list) {
  try {
    localStorage.setItem(MY_KEY, JSON.stringify(list));
  } catch {
    /* 存储满等异常忽略 */
  }
}

/** 本地歌单卡曲目数与实际(localMusic 状态)同步:加入/移除在线歌后调用 */
function syncLocalPlaylistCounts() {
  const mine = loadMyPlaylists();
  let dirty = false;
  for (const p of mine) {
    if (!p.local) continue;
    const pl = localMusic.getPlaylists().find((x) => x.id === String(p.specialid).slice(6));
    const n = pl ? (pl.songIds?.length || 0) + (pl.onlineSongs?.length || 0) : p.count;
    if (n !== p.count) { p.count = n; dirty = true; }
  }
  if (dirty) saveMyPlaylists(mine);
}

async function renderMyPlaylists() {
  const mine = loadMyPlaylists();
  // 本地卡封面解析:自定义上传 > 歌单级 URL > 本地歌封面 > 歌单内首曲封面 > 空
  const imgs = await Promise.all(mine.map(async (p) => {
    if (!p.local) return p.img || '';
    const pl = localMusic.getPlaylists().find((x) => x.id === String(p.specialid).slice(6));
    if (!pl) return '';
    if (pl.customCover) return localMusic.getCustomCoverUrl(pl.id).catch(() => '');
    if (pl.img) return fixImgUrl(pl.img, 480);
    if (pl.coverId) return localMusic.getCoverUrl(pl.coverId).catch(() => '');
    const first = localMusic.getPlaylistSongs(pl).find((s) => (s.localId && s.cover) || s.img);
    if (!first) return '';
    return first.localId ? localMusic.getCoverUrl(first.localId).catch(() => '') : fixImgUrl(first.img, 480);
  }));
  el.main.innerHTML =
    '<div class="view-title">📁 我的歌单<span class="sub">粘贴分享链接/歌单号(酷狗·网易云·QQ音乐均可),或输入歌单名搜索 · 公开歌单即可播放</span></div>' +
    `<div class="my-add">
       <div class="my-input-row">
         <input id="my-input" type="text" placeholder="粘贴歌单分享链接/歌单号,或输入歌单名(支持网易云 / QQ音乐)">
         <button id="my-add-btn">添加</button>
       </div>
       <button id="my-play-local">▶ 播放本地文件</button>
       <button id="my-new-local">＋ 新建本地歌单</button>
     </div>` +
    (mine.length
      ? `<div class="card-grid">${mine
          .map(
            (p, i) => {
              const isLink = /^https?:/i.test(String(p.specialid || ''));
              const isNe = p.source === 'netease' || /^nc:/i.test(String(p.specialid || ''));
              const isQq = p.source === 'qq' || /^qq:/i.test(String(p.specialid || ''));
              const sub = p.local
                ? `本地 · ${p.count} 首`
                : isNe
                  ? `${p.count ? `${p.count} 首` : '网易云歌单'}${p.mode === 'anon' && p.trackCount > p.count ? ' · 匿名前段' : ''}`
                  : isQq
                    ? `${p.count ? `${p.count} 首` : 'QQ 音乐歌单'}${p.creator ? ` · ${escapeHtml(p.creator)}` : ''}`
                    : `${p.count ? `${p.count} 首 · ` : ''}${isLink ? '分享链接' : `歌单号 ${escapeHtml(String(p.specialid))}`}`;
              return `
        <div class="card" data-i="${i}">
          <button class="card-remove" title="移除">✕</button>
          <button class="card-rename" title="重命名">✏️</button>
          <div class="card-play-hint">${coverImg(imgs[i], 480)}<button class="play-badge">▶</button></div>
          <div class="card-name">${escapeHtml(p.specialname)}${isNe ? '<span class="src-tag src-netease">网易云</span>' : isQq ? '<span class="src-tag src-qq">QQ音乐</span>' : ''}</div>
          <div class="card-sub">${sub}</div>
        </div>`;
            }
          )
          .join('')}</div>`
      : emptyBox('还没有添加歌单:在酷狗 App 打开你的歌单 → 右上角分享 → 复制链接,粘贴到上方即可'));
  bindCoverFallback(el.main);
  $('my-add-btn').addEventListener('click', addMyPlaylist);
  $('my-play-local').addEventListener('click', playLocalFiles);
  $('my-new-local').addEventListener('click', createLocalPlaylist);
  $('my-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addMyPlaylist();
  });
  el.main.querySelectorAll('.card-remove').forEach((b) => {
    b.addEventListener('click', (ev) => {
      ev.stopPropagation();
      removeMyPlaylist(Number(b.closest('.card').dataset.i));
    });
  });
  el.main.querySelectorAll('.card-rename').forEach((b) => {
    b.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const card = b.closest('.card');
      const idx = Number(card.dataset.i);
      const nameEl = card.querySelector('.card-name');
      nameEl.innerHTML = `<input class="card-rename-input" value="${escapeHtml(loadMyPlaylists()[idx]?.specialname || '')}">`;
      const inp = nameEl.querySelector('input');
      inp.focus();
      inp.select();
      const commit = () => {
        if (!inp.isConnected) return; // Enter 提交后重渲染触发 blur,防二次提交
        const v = inp.value.trim();
        const mine = loadMyPlaylists();
        if (v && mine[idx] && v !== mine[idx].specialname) {
          mine[idx].specialname = v;
          saveMyPlaylists(mine);
        }
        renderMyPlaylists();
      };
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') commit();
        else if (e.key === 'Escape') renderMyPlaylists();
      });
      inp.addEventListener('blur', commit);
    });
  });
  el.main.querySelectorAll('.card').forEach((c) => {
    c.addEventListener('click', () => {
      const pl = loadMyPlaylists()[Number(c.dataset.i)];
      if (!pl) return; // 渲染与点击之间歌单被移除时防 renderPlaylistSongs(list.specialname) 崩溃
      if (pl.local) return renderLocalPlaylist(pl);
      const opts = {
        backLabel: '‹ 返回我的歌单',
        onBack: () => renderMyPlaylists(),
      };
      if (pl.source === 'netease' || /^nc:/i.test(String(pl.specialid || ''))) return renderNeteasePlaylist(pl, opts);
      if (pl.source === 'qq' || /^qq:/i.test(String(pl.specialid || ''))) return renderQqPlaylist(pl, opts);
      renderPlaylistSongs(pl, opts);
    });
    // 本地歌单:点封面图 = 更换歌单封面(不触发打开歌单)
    c.querySelector('.card-play-hint img')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const pl = loadMyPlaylists()[Number(c.dataset.i)];
      if (!pl?.local) return;
      showCoverPicker(localMusic.getPlaylists().find((x) => x.id === String(pl.specialid).slice(6)));
    });
  });
}

/** 查重后写入「我的歌单」(本地歌单与分享歌单共用),返回是否插入成功 */
function insertMyPlaylist(entry) {
  const mine = loadMyPlaylists();
  if (mine.some((p) => String(p.specialid) === String(entry.specialid))) return false;
  mine.unshift(entry);
  saveMyPlaylists(mine);
  return true;
}

async function addMyPlaylist() {
  const input = $('my-input');
  const text = input.value.trim();
  if (!text) return toast('请先粘贴歌单链接或歌单号', true);
  const parsed = api.parsePlaylistInput(text);
  // 不是链接/歌单号 → 当歌单名搜索挑选(朋友常直接粘歌单名,不再死路提示)
  if (!parsed) return addMyPlaylistByName(text);
  // 网易云歌单:走第二数据源(登录全量 / 未登录按匿名口径),卡片带来源角标
  if (parsed.neteaseId || parsed.neteaseUrl) return addNeteasePlaylist(parsed);
  // QQ 音乐歌单:走第三数据源,一次取全量
  if (parsed.qqId) return addQqPlaylist(parsed);
  if (parsed.qqUrl) return toast('QQ 音乐短链请用 App 里的「分享 → 复制链接」,或在浏览器打开后取 playlist 链接', true);
  input.disabled = true;
  $('my-add-btn').disabled = true;
  try {
    const { id, name, songs, error } = await api.getPlaylistSongs(parsed.id || '', parsed.url || '');
    if (error) {
      toast(error, true);
      return;
    }
    // 分享页无歌单名、无歌单号:以原始链接为持久化键,名字给默认值(可重命名)
    const key = id || parsed.id || parsed.url || '';
    const title = name || `分享歌单(${songs.length}首)`;
    if (!insertMyPlaylist({ specialid: key, specialname: title, img: songs[0]?.img || '', count: songs.length })) {
      return toast('这个歌单已添加过');
    }
    renderMyPlaylists();
    toast(`已添加「${title}」`);
  } catch {
    toast('无法连接歌单服务', true);
  } finally {
    input.disabled = false;
    $('my-add-btn').disabled = false;
  }
}

/**
 * 网易云歌单加入「我的歌单」:
 * - 已登录 → track/all 分页取全量;未登录 → detail.trackIds + song/detail 分批,按匿名上限取
 * - 持久化键前缀 nc: (区分酷狗数字歌单号/分享链接),卡片带「网易云」角标
 * - 超长歌单拉取可达数十秒 → 按钮显示进度,期间禁用输入
 */
async function addNeteasePlaylist(parsed) {
  const input = $('my-input');
  const btn = $('my-add-btn');
  input.disabled = true;
  btn.disabled = true;
  const original = btn.textContent;
  try {
    const r = await api.getNeteasePlaylist(parsed, ({ fetched, total }) => {
      btn.textContent = total > fetched ? `拉取 ${fetched}/${total}` : `拉取 ${fetched}`;
    });
    if (r.error) {
      toast(r.error, true);
      return;
    }
    const key = `nc:${r.id}`;
    const title = r.name || `网易云歌单(${r.songs.length}首)`;
    const entry = {
      specialid: key,
      specialname: title,
      img: r.cover || r.songs[0]?.img || '',
      count: r.songs.length,
      source: 'netease',
      creator: r.creator || '',
      trackCount: r.trackCount || r.songs.length,
      truncated: !!r.truncated,
      mode: r.mode || 'anon',
    };
    if (!insertMyPlaylist(entry)) return toast('这个歌单已添加过');
    renderMyPlaylists();
    const tail = r.truncated ? `(仅取前 ${r.songs.length} 首)` : '';
    toast(`已添加「${title}」${r.songs.length} 首${tail}`);
  } catch {
    toast('无法连接网易云服务,请确认 :3002 已启动', true);
  } finally {
    input.disabled = false;
    btn.disabled = false;
    btn.textContent = original;
  }
}

/** 网易云歌单曲目页:本地不缓存曲目(歌单随账号变化),每次打开现拉 */
async function renderNeteasePlaylist(pl, opts = {}) {
  const backLabel = opts.backLabel || '‹ 返回我的歌单';
  const onBack = opts.onBack || renderMyPlaylists;
  const title = pl.specialname || '网易云歌单';
  el.main.innerHTML =
    `<div class="view-title"><button class="back-btn">${escapeHtml(backLabel)}</button> ${escapeHtml(title)}</div>` + loadingBox();
  el.main.querySelector('.back-btn').addEventListener('click', onBack);
  try {
    const r = await api.getNeteasePlaylist({ neteaseId: String(pl.specialid).replace(/^nc:/, '') });
    if (r.error) {
      el.main.innerHTML =
        `<div class="view-title"><button class="back-btn">${escapeHtml(backLabel)}</button> ${escapeHtml(title)}</div>` + emptyBox(r.error);
      el.main.querySelector('.back-btn').addEventListener('click', onBack);
      toast(r.error, true);
      return;
    }
    const subs = [`共 ${r.songs.length} 首`, r.mode === 'full' ? '登录态全量' : '匿名口径'];
    if (r.creator) subs.unshift(r.creator);
    if (r.truncated) subs.push(`超出上限,仅取前 ${r.songs.length} 首`);
    renderSongListView(r.songs, title, { coverUrl: r.cover, sub: subs.join(' · '), backLabel, onBack });
  } catch {
    el.main.innerHTML =
      `<div class="view-title"><button class="back-btn">${escapeHtml(backLabel)}</button> ${escapeHtml(title)}</div>` + emptyBox('加载失败');
    el.main.querySelector('.back-btn').addEventListener('click', onBack);
    toast('无法连接网易云服务,请确认 :3002 已启动', true);
  }
}

/**
 * QQ 音乐歌单加入「我的歌单」:
 * - 一次取全量(实测 qq-api 的 /songlist 不截断,451 首 274ms)
 * - 持久化键前缀 qq: (区分酷狗/网易云),卡片带「QQ音乐」角标
 */
async function addQqPlaylist(parsed) {
  const input = $('my-input');
  const btn = $('my-add-btn');
  input.disabled = true;
  btn.disabled = true;
  const original = btn.textContent;
  try {
    const r = await api.getQqPlaylist(parsed, ({ fetched, total }) => {
      btn.textContent = total > fetched ? `拉取 ${fetched}/${total}` : `拉取 ${fetched}`;
    });
    if (r.error) {
      toast(r.error, true);
      return;
    }
    const key = `qq:${r.id}`;
    const title = r.name || `QQ 音乐歌单(${r.songs.length}首)`;
    const entry = {
      specialid: key,
      specialname: title,
      img: r.cover || r.songs[0]?.img || '',
      count: r.songs.length,
      source: 'qq',
      creator: r.creator || '',
      trackCount: r.trackCount || r.songs.length,
      truncated: !!r.truncated,
    };
    if (!insertMyPlaylist(entry)) return toast('这个歌单已添加过');
    renderMyPlaylists();
    const tail = r.truncated ? `(仅取前 ${r.songs.length} 首)` : '';
    toast(`已添加「${title}」${r.songs.length} 首${tail}`);
  } catch {
    toast('无法连接 QQ 音乐服务,请确认 :3004 已启动', true);
  } finally {
    input.disabled = false;
    btn.disabled = false;
    btn.textContent = original;
  }
}

/** QQ 音乐歌单曲目页:本地不缓存曲目,每次打开现拉 */
async function renderQqPlaylist(pl, opts = {}) {
  const backLabel = opts.backLabel || '‹ 返回我的歌单';
  const onBack = opts.onBack || renderMyPlaylists;
  const title = pl.specialname || 'QQ 音乐歌单';
  el.main.innerHTML =
    `<div class="view-title"><button class="back-btn">${escapeHtml(backLabel)}</button> ${escapeHtml(title)}</div>` + loadingBox();
  el.main.querySelector('.back-btn').addEventListener('click', onBack);
  try {
    const r = await api.getQqPlaylist({ qqId: String(pl.specialid).replace(/^qq:/, '') });
    if (r.error) {
      el.main.innerHTML =
        `<div class="view-title"><button class="back-btn">${escapeHtml(backLabel)}</button> ${escapeHtml(title)}</div>` + emptyBox(r.error);
      el.main.querySelector('.back-btn').addEventListener('click', onBack);
      toast(r.error, true);
      return;
    }
    const subs = [`共 ${r.songs.length} 首`, 'QQ 音乐'];
    if (r.creator) subs.unshift(r.creator);
    if (r.truncated) subs.push(`超出上限,仅取前 ${r.songs.length} 首`);
    renderSongListView(r.songs, title, { coverUrl: r.cover, sub: subs.join(' · '), backLabel, onBack });
  } catch {
    el.main.innerHTML =
      `<div class="view-title"><button class="back-btn">${escapeHtml(backLabel)}</button> ${escapeHtml(title)}</div>` + emptyBox('加载失败');
    el.main.querySelector('.back-btn').addEventListener('click', onBack);
    toast('无法连接 QQ 音乐服务,请确认 :3004 已启动', true);
  }
}

/** 输入不是链接/歌单号 → 按歌单名搜索,点卡片直接加入「我的歌单」 */
async function addMyPlaylistByName(keyword) {
  const title = `🎶 按名称找歌单<span class="sub">「${escapeHtml(keyword)}」→ 点卡片加入我的歌单</span>`;
  el.main.innerHTML = `<div class="view-title"><button class="back-btn">‹ 返回我的歌单</button> ${title}</div>` + loadingBox();
  const back = () => el.main.querySelector('.back-btn')?.addEventListener('click', renderMyPlaylists);
  back();
  try {
    const lists = await api.searchPlaylists(keyword);
    if (!lists.length) {
      el.main.innerHTML =
        `<div class="view-title"><button class="back-btn">‹ 返回我的歌单</button> ${title}</div>` +
        emptyBox('未找到相关歌单:请确认输入的是分享链接/歌单号,或换个歌单名再搜');
      back();
      return;
    }
    const cards = lists.map(
      (p, i) => `
      <div class="card" data-i="${i}">
        <div class="card-play-hint">${coverImg(p.img, 480)}<button class="play-badge">▶</button></div>
        <div class="card-name">${escapeHtml(p.specialname)}</div>
        <div class="card-sub">${escapeHtml(p.nickname)}${p.playCount ? ` · ${Number(p.playCount).toLocaleString()}次播放` : ''}</div>
      </div>`
    );
    el.main.innerHTML = `<div class="view-title"><button class="back-btn">‹ 返回我的歌单</button> ${title}</div><div class="card-grid">${cards.join('')}</div>`;
    back();
    el.main.querySelectorAll('.card').forEach((c) => {
      c.addEventListener('click', () => {
        const p = lists[Number(c.dataset.i)];
        if (!p) return;
        const mine = loadMyPlaylists();
        if (mine.some((x) => String(x.specialid) === String(p.specialid))) {
          toast('这个歌单已添加过');
          return renderMyPlaylists();
        }
        mine.unshift({ specialid: String(p.specialid), specialname: p.specialname, img: p.img || '', count: 0 });
        saveMyPlaylists(mine);
        toast(`已添加「${p.specialname}」`);
        renderMyPlaylists();
      });
    });
  } catch {
    el.main.innerHTML =
      `<div class="view-title"><button class="back-btn">‹ 返回我的歌单</button> ${title}</div>` + emptyBox('加载失败');
    back();
    toast('无法连接音乐服务,请稍后重试', true);
  }
}

async function removeMyPlaylist(i) {
  const mine = loadMyPlaylists();
  const removed = mine.splice(i, 1)[0];
  saveMyPlaylists(mine);
  if (removed?.local) {
    // 保护集 = 内存队列中的本地歌 + 当前播放歌(会话内权威;localStorage 队列是防抖镜像可能过期,
    // 重启后若队列引用已删 blob,播放时报「本地文件读取失败」+ forgetSong 自愈,可接受)
    const protectedIds = [
      ...player.getQueue().filter((s) => s.localId).map((s) => s.localId),
      player.getCurrent()?.localId,
    ].filter(Boolean);
    await localMusic.removePlaylist(String(removed.specialid).slice(6), { protectedIds });
  }
  renderMyPlaylists();
  toast(`已移除「${removed?.specialname || ''}」`);
}

// ---------- 本地音频 / 本地歌单 ----------
/** 文件选择:与 wallpaper.js 同模式(createElement input + onchange 后重置 value 可重选) */
function pickFiles(multiple) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'audio/*,.mp3,.flac,.wav,.m4a,.aac,.ogg,.ape';
    input.multiple = !!multiple;
    input.onchange = () => {
      const files = Array.from(input.files || []);
      input.value = '';
      resolve(files);
    };
    input.click();
  });
}

/** 导入所选本地文件并整体替换队列播放(按钮「▶ 播放本地文件」;files 参数供测试直调) */
export async function playLocalFilesFromFiles(files) {
  if (!files?.length) return;
  try {
    const { songs, skipped } = await localMusic.importFiles(files);
    if (skipped.length) toast(`已跳过 ${skipped.length} 个文件`, true);
    if (!songs.length) return;
    player.setQueue(songs, 0);
    toast(`正在播放本地文件:${songs.map((s) => s.name).join('、')}`);
  } catch {
    toast('本地文件导入失败', true);
  }
}

async function playLocalFiles() {
  playLocalFilesFromFiles(await pickFiles(false));
}

/** 导入所选本地文件 → 建歌单 → 入「我的歌单」→ 立即播放(按钮「＋ 新建本地歌单」;files 供测试直调) */
export async function createLocalPlaylistFromFiles(files) {
  if (!files?.length) return;
  try {
    const { songs, skipped } = await localMusic.importFiles(files);
    if (skipped.length) toast(`已跳过 ${skipped.length} 个文件`, true);
    if (!songs.length) return;
    const name = songs.length > 1 ? `${songs[0].name} 等${songs.length}首` : songs[0].name;
    const pl = await localMusic.createPlaylist(name, songs.map((s) => s.localId), songs);
    insertMyPlaylist({ specialid: 'local:' + pl.id, specialname: name, img: '', count: songs.length, local: true });
    player.setQueue(songs, 0);
    toast(`已创建本地歌单「${name}」(${songs.length} 首)`);
  } catch {
    toast('本地文件导入失败', true);
  }
}

async function createLocalPlaylist() {
  createLocalPlaylistFromFiles(await pickFiles(true));
}

/** 本地歌单曲目页:本地歌 + 收入歌单的在线歌混合列表 */
function renderLocalPlaylist(pl) {
  const list = localMusic.getPlaylists().find((x) => x.id === String(pl.specialid).slice(6));
  const back = () => renderMyPlaylists();
  if (!list) {
    el.main.innerHTML =
      `<div class="view-title"><button class="back-btn">‹ 返回我的歌单</button> ${escapeHtml(pl.specialname)}</div>` +
      emptyBox('本地歌单数据缺失(文件可能已被移除)');
    el.main.querySelector('.back-btn').addEventListener('click', back);
    toast('本地歌单数据缺失', true);
    return;
  }
  const songs = localMusic.getPlaylistSongs(list);
  renderSongListView(songs, pl.specialname, {
    sub: `共 ${songs.length} 首 · 本地 + 在线`,
    backLabel: '‹ 返回我的歌单',
    onBack: back,
  });
}

// ---------- 登录(三平台)/ VIP ----------
let qrTimer = null;
let loginPlatform = 'kugou'; // 登录弹窗当前平台:三个按钮各管一个平台

function setQrStatus(msg, warn = false) {
  el.qrStatus.textContent = msg;
  el.qrStatus.classList.toggle('warn', warn);
}

async function startQrFlow() {
  clearInterval(qrTimer);
  qrTimer = null;
  if (el.qrImg) el.qrImg.src = '';
  setQrStatus('正在获取二维码…');
  if (loginPlatform === 'netease') return startNeteaseQr();
  if (loginPlatform === 'qq') return startQqQr();
  return startKugouQr();
}

/** 酷狗扫码(原逻辑):成功写 vmp.login.v1,服务端 Set-Cookie HttpOnly */
async function startKugouQr() {
  try {
    const { key, img } = await api.getQrKey();
    if (!key || !img) {
      setQrStatus('二维码获取失败,请重试', true);
      return;
    }
    el.qrImg.src = img;
    setQrStatus('请用酷狗音乐 App 扫码');
    qrTimer = setInterval(async () => {
      try {
        const st = await api.checkQrLogin(key);
        if (st === 4) {
          clearInterval(qrTimer);
          qrTimer = null;
          setQrStatus('登录成功 ✓');
          toast('酷狗登录成功');
          setTimeout(closeLoginModal, 600);
          refreshLoginState();
        } else if (st === 2) {
          setQrStatus('已扫码,请在手机上确认');
        } else if (st === 0) {
          setQrStatus('二维码已过期,重新获取…');
          startKugouQr();
        }
      } catch {
        /* 瞬时网络错误,下一轮重试 */
      }
    }, 2000);
  } catch {
    setQrStatus('二维码获取失败,请重试', true);
  }
}

/** 网易云扫码:803 成功时 cookie 已由 3001 代理写进服务端文件,这里只刷新资料 */
async function startNeteaseQr() {
  try {
    const { key, img } = await netease.getNeteaseQr();
    if (!key || !img) {
      setQrStatus('二维码获取失败,请重试', true);
      return;
    }
    el.qrImg.src = img;
    setQrStatus('请用网易云音乐 App 扫码');
    qrTimer = setInterval(async () => {
      try {
        const st = await netease.checkNeteaseQr(key);
        if (st === 803) {
          clearInterval(qrTimer);
          qrTimer = null;
          setQrStatus('登录成功 ✓');
          await netease.refreshNeteaseLogin();
          toast('网易云登录成功');
          setTimeout(closeLoginModal, 600);
          refreshLoginState();
        } else if (st === 802) {
          setQrStatus('已扫码,请在手机上确认');
        } else if (st === 800) {
          setQrStatus('二维码已过期,重新获取…');
          startNeteaseQr();
        }
      } catch {
        /* 瞬时网络错误,下一轮重试 */
      }
    }, 2000);
  } catch {
    setQrStatus('二维码获取失败,请重试', true);
  }
}

function openLoginModal(platform = 'kugou') {
  el.loginModal.classList.add('open');
  setLoginPlatform(platform);
}

/** QQ 音乐扫码:服务端自建 ptlogin2 链路,0 成功 / 67 已扫待确认 / 65 失效 / 66 未扫 */
async function startQqQr() {
  try {
    const { img } = await qq.getQqQr();
    if (!img) {
      setQrStatus('二维码获取失败,请重试', true);
      return;
    }
    el.qrImg.src = img;
    setQrStatus('请用手机 QQ 扫码(登录 QQ 音乐)');
    qrTimer = setInterval(async () => {
      try {
        const r = await qq.checkQqQr();
        if (r.code === 0) {
          clearInterval(qrTimer);
          qrTimer = null;
          setQrStatus('登录成功 ✓');
          await qq.refreshQqLogin();
          toast('QQ 音乐登录成功');
          setTimeout(closeLoginModal, 600);
          refreshLoginState();
        } else if (r.code === 67) {
          setQrStatus('已扫码,请在手机上确认');
        } else if (r.code === 65) {
          setQrStatus('二维码已过期,重新获取…');
          startQqQr();
        } else if (r.ok === false) {
          // 换取 cookie 失败(如未开通 QQ 音乐):停掉轮询,把服务端的原因照实说
          clearInterval(qrTimer);
          qrTimer = null;
          setQrStatus(r.error || '登录失败,请重试', true);
        }
      } catch {
        /* 瞬时网络错误,下一轮重试 */
      }
    }, 2000);
  } catch {
    setQrStatus('二维码获取失败,请重试', true);
  }
}

function closeLoginModal() {
  el.loginModal.classList.remove('open');
  clearInterval(qrTimer);
  qrTimer = null;
  if (el.qrImg) el.qrImg.src = '';
}

/** 登录弹窗平台切换:默认酷狗(保持既有扫码路径),网易云 / QQ 各走独立二维码与状态轮询 */
function setLoginPlatform(platform) {
  loginPlatform = platform === 'netease' ? 'netease' : platform === 'qq' ? 'qq' : 'kugou';
  el.loginTabKugou?.classList.toggle('active', loginPlatform === 'kugou');
  el.loginTabNetease?.classList.toggle('active', loginPlatform === 'netease');
  el.loginTabQq?.classList.toggle('active', loginPlatform === 'qq');
  const titles = { kugou: '扫码登录酷狗', netease: '扫码登录网易云', qq: '扫码登录 QQ 音乐' };
  if (el.loginTitle) el.loginTitle.textContent = titles[loginPlatform];
  if (el.loginTip) {
    el.loginTip.textContent =
      loginPlatform === 'netease'
        ? '网易云 VIP 歌曲需要该平台 VIP 账号;搜索会优先使用已登录的平台'
        : loginPlatform === 'qq'
          ? 'QQ 音乐付费歌曲需要绿钻;免费歌曲无需登录即可播放。扫码用的是手机 QQ'
          : '登录后展示你的 VIP 状态;VIP 歌曲可播放,音质最高 320k';
  }
  if (el.loginModal.classList.contains('open')) startQrFlow();
}

/** VIP 数据字段名不确定,防御式提取:类型 + 到期时间(实测 vip_type=6/is_vip=1,到期时间为 'YYYY-MM-DD HH:mm:ss' 字符串) */
function formatVipLabel(d) {
  const t = d?.vip_type ?? d?.vipType ?? d?.type ?? d?.union_vip ?? '';
  const isVip = d?.is_vip === 1 || d?.is_vip === '1' || d?.is_vip === true || t === 1 || t === '1' || t === true || /vip/i.test(String(t));
  let label = isVip ? '👑 VIP' : '已登录';
  const exp = d?.expire_time ?? d?.vip_expire_time ?? d?.expireTime ?? d?.end_time ?? d?.vip_end_time;
  let dt = null;
  if (exp !== undefined && exp !== null && exp !== '') {
    const n = Number(exp);
    if (Number.isFinite(n) && n > 0) dt = new Date(n < 1e12 ? n * 1000 : n);
    else if (typeof exp === 'string') dt = new Date(exp.replace(' ', 'T'));
  }
  if (dt && !Number.isNaN(dt.getTime())) {
    const pad = (x) => String(x).padStart(2, '0');
    label += ` · ${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
  }
  return label;
}

/** 登录态签名:任一平台登录/退出都视为变化,用于作废播放器的取链缓存 */
let lastAuthSig = '';

/** 登录态刷新(三平台):酷狗拉 VIP 详情,网易云 / QQ 以登录时落下的资料为准 */
export async function refreshLoginState() {
  const sig = `${api.hasLogin() ? '1' : '0'}:${netease.hasNeteaseLogin() ? '1' : '0'}:${qq.hasQqLogin() ? '1' : '0'}`;
  if (lastAuthSig && sig !== lastAuthSig) {
    // 未登录时缓存的「VIP 不可播」结果会持续 10 分钟,登录后必须立即作废
    // (否则表现为「登录了还要重启 APP 才生效」)
    player.clearUrlCache();
  }
  lastAuthSig = sig;
  if (api.hasLogin()) {
    // 已登录:VIP 详情失败(上游 502/风控)不得回退成「未登录」,按已登录展示
    let vip = null;
    try { vip = await api.getUserVip(); } catch { vip = null; }
    updateDrawerUser(vip);
    return;
  }
  updateDrawerUser(null);
}

/** 抽屉用户区:三平台状态 + 三个平台登录按钮(三个按钮各管一个平台,状态互不影响) */
function updateDrawerUser(kgVip) {
  const wrap = el.drawerUser;
  const kg = api.hasLogin();
  const ne = netease.hasNeteaseLogin();
  const neInfo = netease.getNeteaseLogin();
  const q = qq.hasQqLogin();
  const qInfo = qq.getQqLogin();
  wrap.dataset.logged = kg || ne || q ? '1' : '0';
  if (!kg && !ne && !q) {
    el.drawerUserTitle.textContent = '未登录';
    el.drawerUserSub.textContent = '酷狗 / 网易云 / QQ音乐 任选一个平台扫码登录';
  } else {
    const parts = [];
    if (kg) parts.push(kgVip ? formatVipLabel(kgVip) : '酷狗已登录');
    if (ne) parts.push(neInfo?.vipName ? `网易云 · ${neInfo.vipName}` : '网易云已登录');
    if (q) parts.push(qInfo?.vipName ? `QQ音乐 · ${qInfo.vipName}` : 'QQ音乐已登录');
    el.drawerUserTitle.textContent = parts.join(' / ');
    el.drawerUserSub.textContent = '点击进入我的账号';
  }
  if (el.loginKugouBtn) {
    el.loginKugouBtn.textContent = kg ? '酷狗已登录' : '酷狗登录';
    el.loginKugouBtn.classList.toggle('logged', kg);
  }
  if (el.loginNeteaseBtn) {
    el.loginNeteaseBtn.textContent = ne ? '网易云已登录' : '网易云登录';
    el.loginNeteaseBtn.classList.toggle('logged', ne);
  }
  if (el.loginQqBtn) {
    el.loginQqBtn.textContent = q ? 'QQ音乐已登录' : 'QQ音乐登录';
    el.loginQqBtn.classList.toggle('logged', q);
  }
}

/** 抽屉用户区:未登录任一平台 → 登录弹窗;已登录 → 进「我的账号」页(退出登录在页内) */
async function onDrawerUserClick() {
  if (!api.hasLogin() && !netease.hasNeteaseLogin() && !qq.hasQqLogin()) {
    openLoginModal('kugou');
    return;
  }
  wrapArmReset();
  openDrawer();
  switchTab('browse'); // 用户页渲染在浏览面板的 #main 里:必须先切回浏览标签,否则页在隐藏面板中
  showView('user');
}

function wrapArmReset() {
  el.drawerUser.dataset.arm = '';
}

// ---------- 我的酷狗(账号信息 / 听歌排行 / 退出登录) ----------
/** 本地登录态里已有的 UID 兜底(上游账号接口不可用时也必须看得到 UID) */
function localLoginInfo() {
  try {
    return JSON.parse(localStorage.getItem('vmp.login.v1') || '{}') || {};
  } catch {
    return {};
  }
}

/** 听歌排行条目兼容取值:上游字段名跨版本不统一,逐个兜底(含 audio_info 嵌套) */
function rankRowHtml(it, i) {
  const a = it?.audio_info || it || {};
  const name = a.songname || a.name || a.filename || a.audio_name || it?.songname || it?.name || '未知歌曲';
  const artist = a.singername || a.author_name || a.singer || it?.singername || it?.author_name || '';
  const cnt = Number(it?.playcount || it?.play_count || it?.total_play_count || it?.count || a.playcount || 0);
  return `<div class="rank-row">
    <span class="rank-idx">${i + 1}</span>
    <span class="rank-name">${escapeHtml(String(name))}</span>
    <span class="rank-sub">${escapeHtml(String(artist))}</span>
    <span class="rank-cnt">${cnt ? cnt.toLocaleString() + ' 次' : ''}</span>
  </div>`;
}

/** /user/listen 返回体里真正的曲目数组(各版本层级不同,逐个兜底) */
function pickRankArray(d) {
  const cands = [d?.info, d?.list, d?.songs, d?.data?.info, d?.data?.list, d?.data];
  for (const c of cands) if (Array.isArray(c) && c.length) return c;
  return [];
}

/** 账号卡骨架:已登录显示头像/昵称/UID/徽章 + 退出;未登录显示对应平台「登录」按钮 */
function accountCardHtml(platform, data) {
  const meta = {
    kugou: { name: '酷狗音乐', ph: '酷', sub: '未登录 · 登录后可用 VIP 音源', logoutId: 'user-logout' },
    netease: { name: '网易云音乐', ph: '网', sub: '未登录 · 登录后可用该平台 VIP 音源', logoutId: 'nc-logout' },
    qq: { name: 'QQ 音乐', ph: 'Q', sub: '未登录 · 免费曲可直接播,付费曲需绿钻', logoutId: 'qq-logout' },
  }[platform] || { name: '未知平台', ph: '?', sub: '未登录', logoutId: 'user-logout' };
  const name = data?.name || meta.name;
  const sub = data?.sub || meta.sub;
  const avatar = data?.avatar || '';
  const badge = data?.badge || '';
  const logged = !!data?.logged;
  return `
    <div class="account-head">
      ${avatar ? `<img class="user-avatar" src="${escapeHtml(avatar)}" alt="">` : `<div class="account-ph">${meta.ph}</div>`}
      <div class="user-info">
        <div class="user-name">${escapeHtml(name)}${badge ? `<span class="vip-badge">${escapeHtml(badge)}</span>` : ''}</div>
        <div class="user-sub">${escapeHtml(sub)}</div>
      </div>
    </div>
    ${logged
      ? `<button class="user-logout" id="${meta.logoutId}">退出登录</button>`
      : `<button class="platform-btn" data-login-platform="${platform}">登录</button>`}`;
}

/** 我的账号页:三平台账号卡各管各的登录/退出;下方保留酷狗听歌排行 */
async function renderUserPage() {
  const kgLocal = localLoginInfo();
  const kg = api.hasLogin();
  const ne = netease.hasNeteaseLogin();
  const neInfo = netease.getNeteaseLogin();
  const q = qq.hasQqLogin();
  const qInfo = qq.getQqLogin();
  el.main.innerHTML =
    '<div class="view-title">👤 我的账号<span class="sub">酷狗 + 网易云 + QQ 音乐 · 三平台账号</span></div>' +
    `<div class="account-grid">
      <div class="account-card" id="acct-kugou">${accountCardHtml('kugou', kg ? { logged: true, name: '酷狗用户', sub: `UID ${kgLocal.userid || '未知'}` } : null)}</div>
      <div class="account-card" id="acct-netease">${accountCardHtml('netease', ne ? { logged: true, name: neInfo?.nickname || '网易云用户', sub: `UID ${neInfo?.userId || ''}`, avatar: neInfo?.avatar, badge: neInfo?.vipName } : null)}</div>
      <div class="account-card" id="acct-qq">${accountCardHtml('qq', q ? { logged: true, name: qInfo?.nickname || 'QQ 用户', sub: `UIN ${qInfo?.uin || ''}`, avatar: qInfo?.avatar, badge: qInfo?.vipName } : null)}</div>
    </div>
    <div class="user-actions">
      <button class="chip" id="user-refresh" title="重新拉取账号信息">刷新</button>
      <button class="chip" id="user-llm" title="设置 AI 翻译密钥">AI 翻译</button>
    </div>
    <div class="view-title" style="margin-top:18px">🎧 听歌排行<span class="sub">酷狗账号 · 按播放次数排序</span></div>
    <div id="user-rank">${loadingBox()}</div>`;

  // 未登录卡上的「登录」按钮 → 打开对应平台扫码
  el.main.querySelectorAll('[data-login-platform]').forEach((b) => {
    b.addEventListener('click', () => openLoginModal(b.dataset.loginPlatform));
  });
  el.main.querySelector('#user-logout')?.addEventListener('click', async () => {
    await api.logoutKugou();
    refreshLoginState();
    toast('已退出酷狗登录');
    showView('user');
  });
  el.main.querySelector('#nc-logout')?.addEventListener('click', async () => {
    await netease.logoutNetease();
    refreshLoginState();
    toast('已退出网易云登录');
    showView('user');
  });
  el.main.querySelector('#qq-logout')?.addEventListener('click', async () => {
    await qq.logoutQq();
    refreshLoginState();
    toast('已退出 QQ 音乐登录');
    showView('user');
  });
  el.main.querySelector('#user-refresh')?.addEventListener('click', () => showView('user'));

  // 酷狗资料:失败只影响昵称/VIP,UID 仍来自本地登录态
  if (kg) {
    try {
      const info = await api.getUserDetail();
      if (info) {
        const name = info.nickname || info.username || info.nick_name || '酷狗用户';
        const avatar = info.pic || info.picture || info.headimg || '';
        const upUid = info.userid || kgLocal.userid || '未知';
        const vipEnd = info.vip_end_time || info.vipendtime || '';
        fillAccountCard('kugou', {
          name,
          sub: `UID ${upUid}${vipEnd ? ` · VIP ${String(vipEnd).slice(0, 10)}` : ''}`,
          avatar,
        });
      }
    } catch { /* 上游 502/风控:保留本地 UID 展示 */ }
  }

  // 网易云资料:以服务端登录态为准刷新一次(登录后昵称/头像/VIP)
  if (ne) {
    try {
      const info = await netease.refreshNeteaseLogin();
      if (info) {
        fillAccountCard('netease', {
          name: info.nickname,
          sub: `UID ${info.userId}`,
          avatar: info.avatar,
          badge: info.vipName,
        });
      }
    } catch { /* 上游暂不可用 */ }
  }

  // QQ 音乐资料:同上,服务端 cookie 为准刷新一次
  if (q) {
    try {
      const info = await qq.refreshQqLogin();
      if (info) {
        fillAccountCard('qq', {
          name: info.nickname,
          sub: `UIN ${info.uin}`,
          avatar: info.avatar,
          badge: info.vipName,
        });
      }
    } catch { /* 上游暂不可用 */ }
  }

  // 听歌排行(酷狗):未登录不请求,避免上游 502 噪声
  const rankBox = el.main.querySelector('#user-rank');
  if (!kg) {
    rankBox.innerHTML = emptyBox('登录酷狗账号后查看听歌排行');
    return;
  }
  // 听歌历史排行:list_type 0(本周)为空时再试 1(全部),两者都空才提示暂无
  let rows = [];
  for (const type of [0, 1]) {
    try {
      rows = pickRankArray(await api.getListenRank(type));
    } catch {
      rows = [];
    }
    if (rows.length) break;
  }
  if (!rows.length) {
    rankBox.innerHTML = emptyBox('暂无听歌排行(多听几首再来看看)');
  } else {
    rankBox.innerHTML = rows.slice(0, 20).map((it, i) => rankRowHtml(it, i)).join('');
  }
}

/** 更新账号卡文本/头像/徽章(不重渲染,保留已绑定事件) */
function fillAccountCard(platform, { name, sub, avatar, badge }) {
  const sel = platform === 'netease' ? '#acct-netease' : platform === 'qq' ? '#acct-qq' : '#acct-kugou';
  const card = el.main.querySelector(sel);
  if (!card) return;
  if (name) {
    const nameEl = card.querySelector('.user-name');
    if (nameEl) {
      nameEl.textContent = name;
      if (badge) nameEl.insertAdjacentHTML('beforeend', `<span class="vip-badge">${escapeHtml(badge)}</span>`);
    }
  }
  if (sub) {
    const subEl = card.querySelector('.user-sub');
    if (subEl) subEl.textContent = sub;
  }
  if (avatar) {
    let img = card.querySelector('.user-avatar');
    const ph = card.querySelector('.account-ph');
    if (!img) {
      img = document.createElement('img');
      img.className = 'user-avatar';
      img.alt = '';
      const head = card.querySelector('.account-head');
      head.insertBefore(img, ph || head.querySelector('.user-info'));
    }
    img.src = avatar;
    if (ph) ph.hidden = true;
  }
}

/** 收藏他人歌单(歌单搜索卡片上的 ☆):未登录先提示,失败按上游 msg 反馈 */
async function collectPlaylistToKuGou(p) {
  if (!api.hasLogin()) {
    toast('请先登录酷狗账号(抽屉顶部大标题)', true);
    return;
  }
  toast(`正在收藏「${p.specialname}」…`);
  try {
    const r = await api.collectPlaylist({
      name: p.specialname,
      listid: p.specialid,
      gid: p.gid,
      createUserid: p.userid,
    });
    if (r?.status === 1) {
      toast(`已收藏「${p.specialname}」到酷狗账号`);
    } else {
      toast(r?.error || r?.msg || '收藏失败(酷狗未返回成功)', true);
    }
  } catch {
    toast('收藏失败,请稍后重试', true);
  }
}

// ---------- 搜索 ----------
function doSearch() {
  const kw = el.searchInput.value.trim();
  if (!kw) {
    toast('请输入搜索关键词');
    el.searchInput.focus();
    return;
  }
  // 搜索区只在「浏览」页显示:若此刻停在队列/视觉/设置,先把面板切回浏览,
  // 否则结果会渲染在隐藏的 browse-pane 里,用户什么都看不到(2026-11-25 收纳搜索区后必须补这一步)
  if (activeTab !== 'browse') switchTab('browse');
  showView(searchType, kw);
  // 搜完收起,把高度还给结果列表;关键词保留在输入框里,点开搜索按钮时原样带回
  const box = $('drawer-search');
  if (box) box.dataset.open = '0';
  window.__APP_SEARCH_OPEN = '0';
  el.searchInput.blur();
}

// ---------- 播放条 ----------
function updatePlayerbar() {
  const cur = player.getCurrent();
  const state = player.state;

  // 播放/暂停图标
  el.btnPlay.textContent = state === 'playing' ? '⏸' : '▶';
  el.npWrap.classList.toggle('playing', state === 'playing');

  // 进度与时长
  const dur = player.getDuration();
  const pos = player.getPosition();
  el.timeDur.textContent = dur != null ? formatTime(dur) : '--:--';
  el.timeCur.textContent = formatTime(pos);
  if (dur != null) {
    el.seek.disabled = false;
    el.seek.value = String(pos);
    el.seek.max = String(dur);
  } else {
    el.seek.disabled = true;
    el.seek.value = '0';
  }
  const pct = dur ? (pos / dur) * 100 : 0;
  el.seek.style.setProperty('--fill', `${pct}%`);
}

/** 音量数字/滑杆/图标从 player 真值同步(快捷键、滑杆、静音按钮共用) */
function updateVolumeUI() {
  const v = Math.round(player.volume * 100);
  el.volume.value = String(v);
  el.volume.style.setProperty('--fill', `${v}%`);
  el.volumeNum.textContent = (player.muted ? 0 : v) + '%';
  el.btnMute.textContent = player.muted ? '🔇' : '🔊';
}

/** 播放模式按钮:图标 + 提示 + 状态标记(与兄弟钮同为灰,不再点亮薄荷色)。
 *  图标必须是单色 SVG 描边(currentColor 跟随按钮色):🔁/🔂/🔀 是彩色 emoji,
 *  由 Segoe UI Emoji 自带上色(蓝底白箭头),CSS 的 color 对它无效。 */
const MODE_UI = {
  order: {
    label: '顺序循环',
    icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 5H8a4 4 0 0 0-4 4"/><path d="m17 2 3 3-3 3"/><path d="M4 19h12a4 4 0 0 0 4-4"/><path d="m7 22-3-3 3-3"/></svg>',
  },
  'loop-one': {
    label: '单曲循环',
    icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 5H8a4 4 0 0 0-4 4"/><path d="m17 2 3 3-3 3"/><path d="M4 19h12a4 4 0 0 0 4-4"/><path d="m7 22-3-3 3-3"/><path d="M11.4 10.4 13 9.2V15"/></svg>',
  },
  shuffle: {
    label: '随机播放',
    icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h3.1a4 4 0 0 1 3.3 1.8l5.2 6.4A4 4 0 0 0 18 16h3"/><path d="m18 13 3 3-3 3"/><path d="M3 18h3.1a4 4 0 0 0 3.3-1.8l5.2-6.4A4 4 0 0 1 18 8h3"/><path d="m18 5 3 3-3 3"/></svg>',
  },
};

function updateModeBtn(mode) {
  const m = MODE_UI[mode] || MODE_UI.order;
  el.btnMode.innerHTML = m.icon;
  el.btnMode.dataset.mode = MODE_UI[mode] ? mode : 'order'; // 测试标记(图标是 SVG,textContent 恒为空)
  el.btnMode.title = `播放模式:${m.label} · 点击切换`;
  el.btnMode.classList.toggle('active', mode !== 'order');
}

function onSongChange({ song }) {
  el.npName.textContent = song?.name || '未在播放';
  el.npArtist.textContent = song?.artists || '从右侧挑选一首歌开始音乐之旅';
  el.npName.classList.toggle('marquee', (song?.name || '').length > 20);
  applySongCover(song);
  el.timeCur.textContent = '00:00';
  el.timeDur.textContent = song?.duration != null ? formatTime(song.duration) : '--:--';
  markPlayingRows(songKey(song));
  lyricsView.loadFor(song && !song.local ? song : null); // 本地歌无歌词源,不发空 hash 检索
  if (isLyricFullOpen()) renderLyricFull(lastLyricTick); // 全屏歌词跟着切歌刷新标题与内容
  fillCoverFallback(song);
}

/** 播放条 + 歌词抽屉封面统一设置(无歌清空,无图落占位音符;本地歌从 IDB 现取) */
function applySongCover(song) {
  if (song?.local && song.cover) {
    el.npCover.src = el.lyricCover.src = PLACEHOLDER_IMG;
    const tok = (song._coverReq = (song._coverReq || 0) + 1);
    localMusic.getCoverUrl(song.localId).then((u) => {
      if (tok !== song._coverReq || player.getCurrent() !== song || !u) return;
      el.npCover.src = u;
      el.lyricCover.src = u;
    }).catch(() => { /* 保持占位图 */ });
    return;
  }
  const src = song ? fixImgUrl(song.img, 240) || PLACEHOLDER_IMG : '';
  el.npCover.src = src;
  el.lyricCover.src = src;
}

/**
 * 封面补全:分享歌单/部分歌单号导入的歌没有封面(img 为空),
 * 先凭 album_id 走 /images(hash+album_id),拿不到再用词曲检索兜底。
 * 结果写回 song.img(队列/后续渲染共享),按需只查一次。
 */
async function fillCoverFallback(song) {
  if (!song || song.img || song.local) return; // 本地歌封面走 IDB,不发 /images、词曲网络检索
  // 网易云 / QQ:封面直接来自搜索/详情(QQ 用 albummid 拼 y.gtimg.cn),没有也不走酷狗接口
  if (song.source === 'netease' || song.source === 'qq') return;
  const token = (song._coverReq = (song._coverReq || 0) + 1);
  let img = '';
  if (song.albumId) img = await api.getSongCover(song.hash, song.albumId);
  if (!img) {
    try {
      const hits = await api.searchSongs(`${song.name} ${song.artists}`.trim());
      img = hits.find((h) => h.img)?.img || '';
    } catch { /* 网络异常保持占位图 */ }
  }
  if (token !== song._coverReq || !img) return; // 期间已切歌,丢弃过期结果
  song.img = img;
  if (player.getCurrent() === song) applySongCover(song);
}

// ---------- 歌词抽屉 ----------
function toggleLyric(force) {
  const open = force != null ? force : !el.lyricDrawer.classList.contains('open');
  el.lyricDrawer.classList.toggle('open', open);
  if (open && !player.getCurrent()) lyricsView.loadFor(null);
}

// ---------- 全屏歌词(手机上替代桌词小窗:整屏大字,零原生代码、零新权限) ----------
let lastLyricTick = 0; // 最近一次 timeupdate 的秒数,用来在打开瞬间定位当前行

const isLyricFullOpen = () => !!el.lyricFull && el.lyricFull.classList.contains('open');

/** 用 lyricsView 已解析好的行渲染「上一行 / 当前行 / 下一行」 */
function renderLyricFull(t) {
  if (!el.lyricFull) return;
  const song = player.getCurrent();
  if (el.lyricFullTitle) {
    el.lyricFullTitle.textContent = song ? `${song.name} · ${song.artists || ''}`.replace(/\s*·\s*$/, '') : '未在播放';
  }
  const lines = lyricsView.lines || [];
  if (!lines.length) {
    if (el.lyricFullPrev) el.lyricFullPrev.textContent = '';
    if (el.lyricFullCur) el.lyricFullCur.textContent = song ? (song.local ? '本地歌曲没有歌词' : '暂无歌词') : '未在播放';
    if (el.lyricFullNext) el.lyricFullNext.textContent = '';
    return;
  }
  const idx = Math.max(0, findLineIndex(lines, t));
  if (el.lyricFullPrev) el.lyricFullPrev.textContent = idx > 0 ? (lines[idx - 1]?.text || '') : '';
  const cur = lines[idx];
  if (el.lyricFullCur) {
    // 双语:译文以 .lyric-trans 挂在当前句下方(与抽屉/桌词同一套数据)
    el.lyricFullCur.innerHTML =
      escapeHtml(cur?.text || '') +
      (cur?.trans ? `<span class="lyric-trans">${escapeHtml(cur.trans)}</span>` : '');
  }
  if (el.lyricFullNext) el.lyricFullNext.textContent = lines[idx + 1]?.text || '';
}

function toggleLyricFull(force) {
  if (!el.lyricFull) return;
  const open = force != null ? force : !isLyricFullOpen();
  el.lyricFull.classList.toggle('open', open);
  window.__APP_LYRIC_FULL = open ? '1' : '0'; // 测试标记
  if (open) renderLyricFull(lastLyricTick);
}

// ---------- 初始化 ----------
export function initUI() {
  // 播放条/歌词抽屉封面失败兜底(CSP 下无内联 onerror;常驻监听,换 src 后同样受保护)
  [el.npCover, el.lyricCover].forEach((img) => {
    img.addEventListener('error', () => {
      if (img.src !== PLACEHOLDER_IMG) img.src = PLACEHOLDER_IMG;
    });
  });

  // 搜索(2026-11-25 改版):平时收起,点按钮展开输入行;类型走右侧滑动胶囊
  const searchBox = $('drawer-search');
  const searchToggle = $('search-toggle');
  const searchToggleLabel = $('search-toggle-label');
  const searchTypeBox = $('search-type');
  const SEARCH_META = {
    song: { idx: 0, label: '搜索歌曲', ph: '搜索歌曲…' },
    album: { idx: 1, label: '搜索专辑', ph: '搜索专辑…' },
    playlist: { idx: 2, label: '搜索歌单', ph: '搜索歌单…' },
  };

  function applySearchType(type, focusInput = false) {
    const meta = SEARCH_META[type] || SEARCH_META.song;
    searchType = type;
    searchTypeBox.dataset.active = String(meta.idx); // 滑动高亮的位移由 CSS 接管
    searchTypeBox.querySelectorAll('.st-btn').forEach((x) => x.classList.toggle('active', x.dataset.type === type));
    el.searchInput.placeholder = meta.ph;
    searchToggleLabel.textContent = meta.label;
    if (focusInput) el.searchInput.focus();
  }

  function setSearchOpen(open) {
    searchBox.dataset.open = open ? '1' : '0';
    if (open) {
      el.searchInput.focus();
      // 展开时把已有关键词回填,方便连着改词再搜
      if (pendingSearch && !el.searchInput.value) el.searchInput.value = pendingSearch;
    } else {
      el.searchInput.blur();
    }
  }
  window.__APP_SEARCH_OPEN = '0'; // 测试标记

  searchToggle?.addEventListener('click', () => {
    setSearchOpen(true);
    window.__APP_SEARCH_OPEN = '1';
  });
  searchTypeBox?.querySelectorAll('.st-btn').forEach((b) => {
    b.addEventListener('click', () => applySearchType(b.dataset.type));
  });
  applySearchType(searchType); // 初始:歌曲

  // 收起:每页一个「收起」由输入行的失焦承担会在点按钮时误触,所以给 Esc 与搜索完成两条路径
  el.searchBtn.addEventListener('click', doSearch);
  el.searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doSearch();
    if (e.key === 'Escape') { e.stopPropagation(); setSearchOpen(false); window.__APP_SEARCH_OPEN = '0'; }
  });

  // 侧栏导航
  document.querySelectorAll('.nav-item').forEach((b) => {
    b.addEventListener('click', () => showView(b.dataset.view));
  });

  // 右侧抽屉:边缘标签 / ✕ / Esc(左上角 RE:KG 悬浮 logo 已按先生要求删除,入口只剩边缘标签)
  el.drawerTab.addEventListener('click', toggleDrawer);
  el.drawerClose.addEventListener('click', closeDrawer);
  document.querySelectorAll('.drawer-tab-btn').forEach((b) => {
    b.addEventListener('click', () => switchTab(b.dataset.tab));
  });
  // 纯净模式:播放条右端「隐藏」进,右下角「显示界面」或 Esc 出(Esc 优先退出纯净模式)
  $('ui-hide-btn')?.addEventListener('click', () => setUiHidden(true));
  $('ui-show-btn')?.addEventListener('click', () => setUiHidden(false));
  initPanelResize(); // 面板左边缘拖拽改宽(宽度已落盘则按记录恢复)
  // Ctrl/Cmd + B:开合右侧面板(Notion / shadcn 的默认手势,2026-11-25 引入)。
  // 输入框里打字时不抢键;带修饰键不触发输入法组合,故不判 isComposing。
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'b' && e.key !== 'B') return;
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const t = e.target;
    if (t instanceof Element && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    e.preventDefault();
    toggleDrawer();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (el.llmModal && el.llmModal.classList.contains('open')) return closeLlmModal();
    if (isLyricFullOpen()) return toggleLyricFull(false);
    if (document.body.classList.contains('ui-hidden')) return setUiHidden(false);
    // 面板在沉浸页(专辑/歌单/榜单详情)时,Esc 先退回上一层,再按一次才关面板
    if (el.rightDrawer.classList.contains('open') && el.rightDrawer.classList.contains('immersive') && goBackOneLevel()) return;
    if (el.rightDrawer.classList.contains('open')) closeDrawer();
  });

  // 播放条
  el.btnPlay.addEventListener('click', () => player.toggle());
  el.btnNext.addEventListener('click', () => player.next());
  el.btnPrev.addEventListener('click', () => player.prev());
  el.btnMode.addEventListener('click', () => player.cyclePlayMode());
  el.seek.addEventListener('input', () => player.seek(Number(el.seek.value)));
  el.volume.addEventListener('input', () => player.setVolume(Number(el.volume.value) / 100));
  el.btnMute.addEventListener('click', () => player.setMuted(!player.muted));
  el.lyricToggle.addEventListener('click', () => toggleLyric());
  el.lyricClose.addEventListener('click', () => toggleLyric(false));

  // ---------- AI 歌词翻译:开关 + 密钥设置 ----------
  // 密钥只存在本地服务(写 %APPDATA%\REKG\llm-key.txt),页面只拿掩码。
  // 没配置密钥时点「译」不再只弹提示,而是直接打开设置弹窗(给用户一个可操作的位置)。
  const transBtn = $('lyric-trans-btn');
  let llmInfo = { configured: false, masked: '', source: '' };

  function syncTransBtn() {
    if (!transBtn) return;
    const on = isTransOn();
    transBtn.classList.toggle('on', on);
    transBtn.classList.toggle('err', on && !!lyricsView.transError); // 上次翻译失败的提示态
    transBtn.title = on
      ? lyricsView.transError
        ? `AI 译文:失败(${lyricsView.transError}),点击重试`
        : 'AI 译文:开(点击关闭)'
      : 'AI 译文:关(点击开启)';
  }

  function renderLlmStatus() {
    const box = $('llm-status');
    if (box) {
      if (llmInfo.offline) {
        box.textContent = '本地服务未连接,无法读写密钥(先把服务启动起来)。';
      } else if (llmInfo.configured) {
        const from = llmInfo.source === 'env' ? '来自环境变量' : '来自密钥文件';
        box.innerHTML = `已配置:<b>${escapeHtml(llmInfo.masked)}</b><span class="llm-from">(${from})</span>`;
      } else {
        box.textContent = '还没有配置密钥 —— 粘贴一个 sk- 开头的密钥保存后,外文歌就能显示中文译文。';
      }
    }
    const persistBtn = $('llm-persist');
    if (persistBtn) persistBtn.hidden = !(llmInfo.configured && llmInfo.source === 'env');
    window.__APP_LLM_KEY = llmInfo.configured ? '1' : '0';
    window.__APP_LLM_SOURCE = llmInfo.source || '';
  }

  async function refreshLlmStatus() {
    llmInfo = await getKeyStatus();
    renderLlmStatus();
    return llmInfo;
  }

  function openLlmModal() {
    if (!el.llmModal) return;
    el.llmModal.classList.add('open');
    window.__APP_LLM_MODAL = '1';
    refreshLlmStatus();
    setTimeout(() => $('llm-key-input')?.focus(), 60);
  }

  function closeLlmModal() {
    if (!el.llmModal) return;
    el.llmModal.classList.remove('open');
    window.__APP_LLM_MODAL = '0';
    const inp = $('llm-key-input');
    if (inp) inp.value = '';
  }

  window.__APP_LLM_MODAL = '0';
  if (el.llmModal) {
    el.llmModal.addEventListener('click', (e) => {
      if (e.target === el.llmModal) closeLlmModal();
    });
    $('llm-close')?.addEventListener('click', closeLlmModal);
    $('llm-save')?.addEventListener('click', async () => {
      const inp = $('llm-key-input');
      const key = (inp?.value || '').trim();
      if (!key.startsWith('sk-')) {
        toast('密钥应该是 sk- 开头');
        inp?.focus();
        return;
      }
      const r = await saveKey(key);
      if (!r?.ok) {
        toast(r?.error || '保存失败');
        return;
      }
      if (inp) inp.value = '';
      await refreshLlmStatus();
      setTransOn(true);
      syncTransBtn();
      toast('密钥已保存,正在补译文');
      closeLlmModal();
      lyricsView.retranslate();
    });
    $('llm-clear')?.addEventListener('click', async () => {
      const r = await clearKey();
      await refreshLlmStatus();
      syncTransBtn();
      toast(r?.envLocked ? '密钥来自环境变量,这里删不掉;请到系统环境变量里移除' : '已清除密钥');
    });
    $('llm-persist')?.addEventListener('click', async () => {
      const r = await persistKey();
      if (!r?.ok) {
        toast(r?.error || '保存失败');
        return;
      }
      await refreshLlmStatus();
      toast('已写入密钥文件');
    });
    refreshLlmStatus();
  }

  if (transBtn) {
    syncTransBtn();
    transBtn.addEventListener('click', async () => {
      // 上一次翻译失败 → 这一下当作「重试」,而不是把开关关掉
      if (lyricsView.transError) {
        setTransOn(true);
        syncTransBtn();
        await lyricsView.retranslate();
        syncTransBtn();
        return;
      }
      const st = await refreshLlmStatus();
      if (!st?.configured) return openLlmModal(); // 没密钥 → 直接给设置位置
      const on = !isTransOn();
      setTransOn(on);
      syncTransBtn();
      if (on) {
        await lyricsView.retranslate();
        syncTransBtn();
      } else {
        lyricsView.clearTrans();
      }
    });
  }
  // 「我的酷狗」页里的「AI 翻译」入口(页面会重渲染,故用事件委托)
  el.main?.addEventListener('click', (e) => {
    if (e.target instanceof Element && e.target.closest('#user-llm')) openLlmModal();
  });
  // 全屏歌词:抽屉头「大字」进,右上角 ✕ / Esc 出;点背景空白也算退出
  el.lyricFullBtn?.addEventListener('click', () => toggleLyricFull(true));
  el.lyricFullClose?.addEventListener('click', () => toggleLyricFull(false));
  el.lyricFull?.addEventListener('click', (e) => {
    if (e.target === el.lyricFull) toggleLyricFull(false); // 只点背景才退,点文字不退
  });

  // 点击播放条歌曲名 → 打开面板并切到队列标签页(歌单界面)
  el.npName.addEventListener('click', () => {
    openDrawer();
    switchTab('queue');
  });

  // 抽屉沉浸模式:主区出现返回按钮(歌曲列表页)时,隐藏抽屉头部/搜索/标签页/导航,
  // 让整个右侧面板进入歌单页面(返回后自动恢复)。
  // 导航归属也在这里同步:子页渲染不经过 showView,靠同一个观察者才能让父项弱指示跟上。
  const syncChrome = () => {
    el.rightDrawer.classList.toggle('immersive', !!el.main.querySelector('.back-btn'));
    syncNavHighlight(currentView);
  };
  syncChrome();
  new MutationObserver(syncChrome).observe(el.main, { childList: true, subtree: true });

  // 播放器事件 → UI
  player.on('statechange', updatePlayerbar);
  player.on('timeupdate', (t) => {
    updatePlayerbar();
    lastLyricTick = t;
    if (el.lyricDrawer.classList.contains('open')) lyricsView.update(t);
    if (isLyricFullOpen()) renderLyricFull(t);
  });
  player.on('songchange', onSongChange);
  player.on('toast', (msg) => toast(msg, true));
  player.on('volumechange', updateVolumeUI);
  player.on('playmodechange', updateModeBtn);
  updateModeBtn(player.getPlayMode()); // 初始图标(含 localStorage 恢复的模式)
  player.on('queuechange', ({ index }) => {
    const cur = player.getCurrent();
    if (cur) markPlayingRows(songKey(cur));
    if (activeTab === 'queue') renderQueue();
  });

  // 登录 / VIP(入口 = 抽屉用户区;三个平台按钮各管一个平台,状态互不影响)
  el.drawerUser.addEventListener('click', onDrawerUserClick);
  el.loginKugouBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    openLoginModal('kugou');
  });
  el.loginNeteaseBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    openLoginModal('netease');
  });
  el.loginTabKugou?.addEventListener('click', () => setLoginPlatform('kugou'));
  el.loginTabNetease?.addEventListener('click', () => setLoginPlatform('netease'));
  el.loginTabQq?.addEventListener('click', () => setLoginPlatform('qq'));
  el.loginQqBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    openLoginModal('qq');
  });
  el.loginClose.addEventListener('click', closeLoginModal);
  el.loginModal.addEventListener('click', (e) => {
    if (e.target === el.loginModal) closeLoginModal();
  });
  refreshLoginState();
  // 网易云:启动时用服务端 cookie 校验一次资料(失败保留本地标记,不清登录态)
  if (netease.hasNeteaseLogin()) netease.refreshNeteaseLogin().then(() => refreshLoginState());
  // QQ 音乐:同上,以服务端 cookie 文件为准(本地标记可能是旧的)
  if (qq.hasQqLogin()) qq.refreshQqLogin().then(() => refreshLoginState());

  // 音量初始值:player 已从 vmp.volume.v1 恢复上次的值,这里只把 UI 同步成它的真值
  // (⚠️ 旧代码在这写 player.setVolume(el.volume.value/100) 会把 HTML 默认 80% 强行盖上去,
  //   导致「音量不保存上次的值」;勿改回去)
  updateVolumeUI();
  updatePlayerbar();
  showView('recommend');
  initSettingsPane(el.settingsPane, { toast }); // 设置页(缓存位置/清理;与视觉页同级)
}
