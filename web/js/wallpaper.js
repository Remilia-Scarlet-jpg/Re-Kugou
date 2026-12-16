/**
 * 壁纸模式:DOM 媒体层(#wallpaper-layer)位于透明 3D canvas 之下,音乐视觉悬浮其上。
 *
 * 图片:解码 → canvas 压缩 WebP dataURL(≤2200px/q0.84;>4.5MB 再降 1280/q0.72,
 * 仍超 → 存 IndexedDB blob 回放 objectURL)。
 * 视频:IndexedDB 库 vmp-wallpaper-v1/store media(>1000MB 拒绝),objectURL 回放;
 * >100MB 落库前弹提示,落库后请求存储持久化(防浏览器回收);大文件绝不转 dataURL。
 * 场景:Wallpaper Engine 工坊场景(.pkg)由 iframe(/scene-wallpaper.html)里的 WebWallGL
 * 实时渲染 —— 独立文档独占一个 WebGL 上下文,切走时整块回收;资源经 /api/we/files 供给。
 * 网页:Wallpaper Engine 工坊网页(project.json type=web)同样由 WebWallGL 宿主页挂载
 * (引擎替它建 sandbox iframe;HTML 由 server 注入 WE API shim / 属性 seed / 焦点围栏 / 存储桥)。
 * 工坊视频:同一条 /api/we/files 链路(支持 Range)直接喂给 #wallpaper-video,不落 IndexedDB。
 * 配置 vmp.wallpaper.v1:{enabled,type:'none|image|video|scene|web|wevideo',src|id|token|weFile,savedAt};
 * bgOpacity/bgZoom/bgBlur 订阅 fx.js → #wallpaper-layer CSS 变量。
 * 2D 回退模式壁纸被不透明 _bg 盖住 = 设计行为(不改 2D 引擎)。
 */
import { getFx, subscribe } from './fx.js';
import { toast } from './ui.js';
import { onHidden, onVisible, isHidden } from './lifecycle.js';
import { player } from './player.js';

const CFG_KEY = 'vmp.wallpaper.v1';
const DB_NAME = 'vmp-wallpaper-v1';
const STORE = 'media';
const IMAGE_ID = 'image';
const VIDEO_ID = 'video';
const MAX_VIDEO_BYTES = 1000 * 1024 * 1024; // 视频上限 1000MB
const SAVE_NOTIFY_BYTES = 100 * 1024 * 1024; // 超过则提示保存耗时
const MAX_DATAURL_BYTES = 4.5 * 1024 * 1024;
const MAX_SIDE = 2200;

const layer = document.getElementById('wallpaper-layer');
const img = document.getElementById('wallpaper-img');
const video = document.getElementById('wallpaper-video');
let cfg = { enabled: false, type: 'none' };
let imgUrl = '';
let videoUrl = '';
let hintEl = null;
let onVideoAccepted = null; // S14 测试钩子:拦截保存动作(验证上限判定,不实际落库)
let mediaWasPlaying = false; // 生命周期挂起前视频是否在播(恢复时决定是否续播)
let sceneFrame = null;      // 场景壁纸 iframe(WebGL 上下文独立文档)
let scenePoster = null;     // 场景壁纸首帧前的缩略图垫底(大 pkg 要下几十秒,别让用户看黑屏)
let sceneItems = [];        // 最近一次扫描到的场景清单(画廊用)
// ---------- 壁纸音量(部分壁纸自带声音) ----------
// 规则:bgVolume = 0 即静音(默认 0,不打扰);bgDuck 开启时音乐一响壁纸自动让位;
// 浏览器自动播放策略要求「带声播放」必须先有用户交互 → 首次交互前一律静音起步。
let audioUnlocked = false;
function desiredMuted() {
  const fx = getFx();
  if (!(fx.bgVolume > 0)) return true;                      // 音量 0 = 静音
  if (fx.bgDuck && player.state === 'playing') return true; // 音乐在响 → 壁纸让位
  return !audioUnlocked;
}
function audioState() {
  const fx = getFx();
  return {
    volume: video.volume,
    muted: video.muted,
    unlocked: audioUnlocked,
    volumeFx: fx.bgVolume,
    duck: !!fx.bgDuck,
    ducked: !!fx.bgDuck && player.state === 'playing',
  };
}
function applyWallpaperAudio() {
  const v = Math.min(1, Math.max(0, Number(getFx().bgVolume) || 0));
  try {
    video.volume = v;
    video.muted = desiredMuted();
  } catch { /* 元素未就绪:忽略 */ }
  // 场景壁纸同样受 bgVolume / bgDuck 支配:音量 0 或音乐让位时整块静音
  const fx = getFx();
  sceneCall('setVolume', fx.bgVolume > 0 && !(fx.bgDuck && player.state === 'playing') ? 1 : 0);
  window.__APP_WP_AUDIO = audioState(); // 测试标记
  updateHint(); // 提示行同步音量读数(未设置壁纸时 updateHint 自短路)
}
function unlockWallpaperAudio() {
  if (audioUnlocked) return;
  audioUnlocked = true;
  applyWallpaperAudio();
}

// ---------- IndexedDB(vmp-wallpaper-v1 / media) ----------
let db = null;
function openDb() {
  if (db) return Promise.resolve(db);
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => { db = req.result; resolve(db); };
    req.onerror = () => reject(req.error);
  });
}
function idbPut(id, blob) {
  return openDb().then((d) => new Promise((resolve, reject) => {
    const tx = d.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(blob, id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  }));
}
function idbGet(id) {
  return openDb().then((d) => new Promise((resolve, reject) => {
    const tx = d.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  }));
}
function idbClear() {
  return openDb().then((d) => new Promise((resolve, reject) => {
    const tx = d.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  }));
}
function idbCount() {
  return openDb().then((d) => new Promise((resolve, reject) => {
    const tx = d.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).count();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
}

// ---------- 媒体切换与配置 ----------
function showMedia(type) {
  img.hidden = type !== 'image';
  video.hidden = type !== 'video' && type !== 'wevideo';
  if (type !== 'scene' && type !== 'web' && sceneFrame) destroyScene(); // 切走场景/网页壁纸:整块 WebGL 上下文回收
  if (type !== 'video' && type !== 'wevideo') {
    try { video.pause(); } catch { /* 未载源时 pause 可能抛错,忽略 */ }
  }
}

// ---------- 场景壁纸(Wallpaper Engine:iframe + WebWallGL 实时渲染) ----------
// iframe 是独立文档:iframe 内不存在主页面 visualizer 的 WebGL 上下文竞争,切走时
// remove() 会把整块上下文一起释放(浏览器 WebGL 上下文上限约 16 个,堆起来会黑屏)。
function sceneCall(method, ...args) {
  if (!sceneFrame) return;
  try { sceneFrame.contentWindow?.__wp?.[method]?.(...args); } catch { /* 跨源/未就绪:忽略 */ }
}
function destroyScene() {
  if (scenePoster) { scenePoster.remove(); scenePoster = null; }
  if (!sceneFrame) return;
  sceneCall('destroy');
  sceneFrame.remove();
  sceneFrame = null;
}
/** 首帧看门狗:引擎 phase 到 live/error 就把垫底缩略图撤掉(超时 60s 兜底,防预览图永久挡住画面) */
function watchSceneFirstFrame(poster) {
  let tries = 0;
  const timer = setInterval(() => {
    tries++;
    if (poster !== scenePoster || tries > 120) { clearInterval(timer); return; }
    const st = sceneState();
    if (st.phase === 'live' || st.phase === 'error') {
      clearInterval(timer);
      poster.remove();
      if (scenePoster === poster) scenePoster = null;
    }
  }, 500);
}
function sceneUrl(item) {
  const q = new URLSearchParams({
    token: String(item.token || ''),
    src: String(item.src || item.file || 'scene.pkg'),
    fit: 'cover',
    fps: '60',
    muted: '1',
  });
  return `/scene-wallpaper.html?${q.toString()}`;
}
/** 应用一个场景/网页壁纸(画廊点击 / 启动恢复共用) */
function applyScene(item) {
  if (!item || !item.token) return;
  const kind = item.type === 'web' ? 'web' : 'scene';
  const label = kind === 'web' ? '网页壁纸' : '场景壁纸';
  destroyScene();
  img.removeAttribute('src');
  try { video.pause(); } catch { /* 未载源时忽略 */ }
  video.removeAttribute('src');
  showMedia('scene');
  // R2:大场景 pkg 有 100MB+,首帧要等一会儿 —— 先铺工坊预览图,出帧后自动撤掉
  if (item.preview) {
    const poster = document.createElement('img');
    poster.className = 'wallpaper-scene-poster';
    poster.alt = '';
    poster.src = item.preview;
    layer.appendChild(poster);
    scenePoster = poster;
    watchSceneFirstFrame(poster);
  }
  const f = document.createElement('iframe');
  f.className = 'wallpaper-scene';
  f.title = item.title || label;
  f.src = sceneUrl(item);
  layer.appendChild(f);
  sceneFrame = f;
  cfg = {
    enabled: true,
    type: kind,
    token: String(item.token),
    src: String(item.src || item.file || (kind === 'web' ? 'index.html' : 'scene.pkg')),
    title: item.title || '',
    savedAt: Date.now(),
  };
  saveCfg();
  setMarker(kind);
  updateHint();
  if (isHidden()) suspendMedia(); // 启动即最小化:别在后台跑 WebGL
}

// ---------- 工坊视频壁纸(Wallpaper Engine video 类型) ----------
// 与本地「选择视频」的区别:源是 /api/we/files(支持 Range 的磁盘流),不落 IndexedDB ——
// 工坊素材动辄几十上百 MB,复制一份进浏览器配额纯属浪费;文件在盘上就永远在,不必缓存。
// 与场景壁纸共用同一个画廊入口与 token 围栏,只是渲染层换成 <video> 循环播放。
function encodeRelPath(rel) {
  return String(rel || '').split('/').filter(Boolean).map(encodeURIComponent).join('/');
}
/** 工坊视频的播放地址(token = 目录 base64url,weFile = 目录内相对路径) */
function weVideoUrl(token, file) {
  return `/api/we/files/${encodeURIComponent(String(token))}/${encodeRelPath(file)}`;
}
/** 应用一个工坊视频壁纸(画廊点击 / 启动恢复共用) */
function applyWeVideo(item) {
  if (!item || !item.token || !item.file) return;
  destroyScene();
  img.removeAttribute('src');
  if (videoUrl) { URL.revokeObjectURL(videoUrl); videoUrl = ''; } // 切走本地视频:objectURL 不再需要
  showMedia('wevideo');
  video.muted = true; // 先静音起步(自动播放策略),起来后再按 fx 应用音量
  video.src = weVideoUrl(item.token, item.file);
  video.play().then(() => applyWallpaperAudio()).catch(() => { /* 策略拦截:静音待播,不报错 */ });
  cfg = {
    enabled: true,
    type: 'wevideo',
    token: String(item.token),
    weFile: String(item.file),
    title: item.title || '',
    savedAt: Date.now(),
  };
  saveCfg();
  setMarker('wevideo');
  updateHint();
  if (isHidden()) suspendMedia(); // 启动即最小化:别在后台解码
}

// ---------- 生命周期挂起/恢复(内存优化) ----------
// 隐藏时:暂停 + 摘除 src + load() 释放解码器帧缓冲(视频壁纸的「线程休眠」,内存大头)。
// 保留 objectURL 不 revoke:恢复时零 IDB 重读(大视频重读动辄数秒);压缩源 blob 由浏览器
// 落盘管理不占 JS 堆,解码帧才是真正的内存占用,摘 src 即可回收。
function suspendMedia() {
  if (!cfg.enabled) return;
  if (cfg.type === 'scene' || cfg.type === 'web') { sceneCall('pause'); return; } // 场景/网页壁纸:停 rAF,GPU 占用立刻下降
  if (cfg.type !== 'video' && cfg.type !== 'wevideo') return;
  mediaWasPlaying = !video.paused && !video.ended;
  try { video.pause(); } catch { /* 未载源时 pause 可能抛错,忽略 */ }
  video.removeAttribute('src');
  try { video.load(); } catch { /* 忽略 */ }
}
function resumeMedia() {
  if (!cfg.enabled) return;
  if (cfg.type === 'scene' || cfg.type === 'web') { sceneCall('resume'); return; }
  if (cfg.type === 'wevideo') {
    if (!video.getAttribute('src') && cfg.token && cfg.weFile) {
      // 工坊视频:源在磁盘上,重建地址即可,不像本地视频那样要等 IDB 重读
      video.src = weVideoUrl(cfg.token, cfg.weFile);
      if (mediaWasPlaying) video.play().catch(() => {});
      mediaWasPlaying = false;
    }
    return;
  }
  if (cfg.type !== 'video' || !videoUrl) return;
  if (video.getAttribute('src') === videoUrl) return; // 未挂起过,已在播
  video.src = videoUrl;
  if (mediaWasPlaying) video.play().catch(() => {});
  mediaWasPlaying = false;
}
function saveCfg() {
  try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch { /* 配额满忽略 */ }
}
function setMarker(type) { window.__APP_WALLPAPER = type; }
function updateHint() {
  if (!hintEl) return;
  const d2 = window.__APP_STARFIELD_3D === '1' ? '' : ' · 2D 模式不可见';
  hintEl.textContent = cfg.type === 'image' ? `图片壁纸(WebP 压缩)${d2}`
    : cfg.type === 'video' ? `视频壁纸(IndexedDB)${d2}${volumeHint()}`
    : cfg.type === 'wevideo' ? `视频壁纸${cfg.title ? ` · ${cfg.title}` : ''}(Wallpaper Engine)${d2}${volumeHint()}`
    : cfg.type === 'scene' ? `场景壁纸${cfg.title ? ` · ${cfg.title}` : ''}(Wallpaper Engine)${d2}`
    : cfg.type === 'web' ? `网页壁纸${cfg.title ? ` · ${cfg.title}` : ''}(Wallpaper Engine)${d2}${volumeHint()}`
    : `未设置${d2}`;
}

/** 音量状态读数(挂在「壁纸文件」提示行上):静音/音乐让位都看得见,不必猜 */
function volumeHint() {
  const fx = getFx();
  if (!(fx.bgVolume > 0)) return ' · 音量 0%(静音)';
  const pct = Math.round(fx.bgVolume * 100);
  if (fx.bgDuck && player.state === 'playing') return ` · 音量 ${pct}%(音乐播放中已让位)`;
  if (!audioUnlocked) return ` · 音量 ${pct}%(点一下页面即出声)`;
  return ` · 音量 ${pct}%`;
}

async function applyVideoBlob(blob) {
  await idbPut(VIDEO_ID, blob);
  if (videoUrl) URL.revokeObjectURL(videoUrl);
  videoUrl = URL.createObjectURL(blob);
  video.src = videoUrl;
  video.muted = true; // 先静音起步(带声自动播放会被浏览器策略拦),播放起来后再按 fx 应用音量
  video.play().then(() => applyWallpaperAudio()).catch(() => { /* 静音自动播放被策略拦截时静默 */ });
  img.removeAttribute('src');
  showMedia('video');
  cfg = { enabled: true, type: 'video', id: VIDEO_ID, savedAt: Date.now() };
  saveCfg();
  setMarker('video');
  updateHint();
  if (isHidden()) suspendMedia(); // 异步完成时窗口已隐藏(如启动即最小化)→ 立即休眠
}

function applyImageDataUrl(dataUrl) {
  if (imgUrl) URL.revokeObjectURL(imgUrl);
  imgUrl = '';
  img.src = dataUrl;
  video.removeAttribute('src');
  showMedia('image');
  cfg = { enabled: true, type: 'image', src: dataUrl, savedAt: Date.now() };
  saveCfg();
  setMarker('image');
  updateHint();
}

async function handleImageFile(file) {
  const url = URL.createObjectURL(file);
  try {
    const im = await new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = () => rej(new Error('图片解码失败'));
      i.src = url;
    });
    const draw = (maxSide, quality) => {
      const s = Math.min(1, maxSide / Math.max(im.width, im.height));
      const cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round(im.width * s));
      cv.height = Math.max(1, Math.round(im.height * s));
      cv.getContext('2d').drawImage(im, 0, 0, cv.width, cv.height);
      return cv.toDataURL('image/webp', quality);
    };
    let dataUrl = draw(MAX_SIDE, 0.84);
    if (dataUrl.length > MAX_DATAURL_BYTES) dataUrl = draw(1280, 0.72);
    if (dataUrl.length > MAX_DATAURL_BYTES) {
      // 两档降质后仍超:存 IndexedDB 回放(不占 localStorage 配额)
      const blob = await fetch(dataUrl).then((r) => r.blob());
      await idbPut(IMAGE_ID, blob);
      if (imgUrl) URL.revokeObjectURL(imgUrl);
      imgUrl = URL.createObjectURL(blob);
      img.src = imgUrl;
      video.removeAttribute('src');
      showMedia('image');
      cfg = { enabled: true, type: 'image', id: IMAGE_ID, savedAt: Date.now() };
      saveCfg();
      setMarker('image');
      updateHint();
      return;
    }
    applyImageDataUrl(dataUrl);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function handleVideoFile(file) {
  const cap = Number(window.__APP_WALLPAPER_MAX_VIDEO) || MAX_VIDEO_BYTES; // 测试钩子可调小
  if (file.size > cap) {
    toast(`视频超过 ${Math.round(cap / 1024 / 1024)}MB,已拒绝`, true);
    return;
  }
  // 配额预检:浏览器模式 IDB 配额按磁盘计,写满会静默失败;Electron 默认无限制
  try {
    const est = await navigator.storage.estimate();
    if (est.quota && est.usage != null && est.usage + file.size > est.quota) {
      toast('存储配额不足,无法保存该视频', true);
      return;
    }
  } catch { /* estimate 不可用(部分环境)跳过预检 */ }
  if (onVideoAccepted) { onVideoAccepted(file.size); return; } // S14 测试钩子:验证上限判定,不落库
  if (file.size > SAVE_NOTIFY_BYTES) toast('正在保存大视频,可能需要较长时间…');
  await applyVideoBlob(file);
  try { await navigator.storage.persist(); } catch { /* 尽力而为 */ }
  toast('视频壁纸已保存(IndexedDB)');
}

function clearWallpaper() {
  destroyScene();
  img.removeAttribute('src');
  video.pause();
  video.removeAttribute('src');
  if (imgUrl) { URL.revokeObjectURL(imgUrl); imgUrl = ''; }
  if (videoUrl) { URL.revokeObjectURL(videoUrl); videoUrl = ''; }
  showMedia('none');
  idbClear().catch(() => {});
  cfg = { enabled: false, type: 'none' };
  saveCfg();
  setMarker('none');
  updateHint();
}

// ---------- 启动恢复 ----------
async function restore() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(CFG_KEY) || '{}'); } catch { /* 损坏回退未设置 */ }
  if (saved.type === 'image') {
    if (saved.src) { applyImageDataUrl(saved.src); return; }
    if (saved.id === IMAGE_ID) {
      try {
        const blob = await idbGet(IMAGE_ID);
        if (blob) {
          if (imgUrl) URL.revokeObjectURL(imgUrl);
          imgUrl = URL.createObjectURL(blob);
          img.src = imgUrl;
          showMedia('image');
          cfg = { ...saved };
          setMarker('image');
          updateHint();
          return;
        }
      } catch { /* 数据库不可用回退未设置 */ }
    }
  } else if (saved.type === 'video' && saved.id === VIDEO_ID) {
    try {
      const blob = await idbGet(VIDEO_ID);
      if (blob) {
        if (videoUrl) URL.revokeObjectURL(videoUrl);
        videoUrl = URL.createObjectURL(blob);
        video.src = videoUrl;
        video.muted = true;
        video.play().then(() => applyWallpaperAudio()).catch(() => {});
        showMedia('video');
        cfg = { ...saved };
        setMarker('video');
        updateHint();
        if (isHidden()) suspendMedia(); // 启动恢复完成时窗口已隐藏 → 立即休眠
        return;
      }
    } catch { /* 同上 */ }
  } else if (saved.type === 'scene' && saved.token) {
    // 场景壁纸:只存 token + 主文件相对路径,清单里重新拉缩略图;服务端不再有该目录就静默回未设置
    applyScene({ token: saved.token, src: saved.src, title: saved.title });
    return;
  } else if (saved.type === 'web' && saved.token) {
    // 网页壁纸:同上;HTML 由服务端按 token 注入 WE shim,引擎自己挂 sandbox iframe
    applyScene({ type: 'web', token: saved.token, src: saved.src, title: saved.title });
    return;
  } else if (saved.type === 'wevideo' && saved.token && saved.weFile) {
    // 工坊视频:同上只存 token + 相对路径;目录被删/移走时 video 静默失败(黑底),用户重选即可
    applyWeVideo({ token: saved.token, file: saved.weFile, title: saved.title });
    return;
  }
  setMarker('none');
}

// ---------- 工坊壁纸画廊(视觉面板「壁纸文件」组入口) ----------
// 107 个工坊项目一次渲染会卡:只列可渲染类型(scene .pkg + video),缩略图 lazy 渐进加载。
function ensureSceneModal() {
  let modal = document.getElementById('wp-scene-modal');
  if (modal) return modal;
  modal = document.createElement('div');
  modal.className = 'login-modal';
  modal.id = 'wp-scene-modal';
  modal.innerHTML =
    '<div class="login-box wp-picker">'
    + '<div class="login-head"><span>Wallpaper Engine 壁纸</span><button class="chip" id="wp-scene-close">✕</button></div>'
    + '<div class="wp-picker-bar"><span id="wp-scene-status">正在扫描本机工坊…</span><button class="chip" id="wp-scene-refresh">刷新</button></div>'
    + '<div class="wp-scene-grid" id="wp-scene-grid"></div>'
    + '<div class="login-tip">只读取本机 Steam 工坊与本机项目的 project.json,不上传、不分发任何壁纸素材(版权归原作者)。</div>'
    + '</div>';
  document.body.appendChild(modal);
  modal.addEventListener('click', (e) => { if (e.target === modal) closeScenePicker(); });
  modal.querySelector('#wp-scene-close').addEventListener('click', closeScenePicker);
  modal.querySelector('#wp-scene-refresh').addEventListener('click', () => loadSceneList(true));
  modal.querySelector('#wp-scene-grid').addEventListener('click', (e) => {
    const btn = e.target.closest('.wp-scene-item');
    if (!btn) return;
    if (btn.dataset.type === 'video') {
      applyWeVideo({
        token: btn.dataset.token,
        file: btn.dataset.src,
        title: btn.dataset.title,
      });
      closeScenePicker();
      toast(`视频壁纸已启用:${btn.dataset.title || '未命名'}`);
      return;
    }
    applyScene({
      type: btn.dataset.type === 'web' ? 'web' : 'scene',
      token: btn.dataset.token,
      src: btn.dataset.src,
      title: btn.dataset.title,
      preview: btn.dataset.preview || '',
    });
    closeScenePicker();
    toast(`${btn.dataset.type === 'web' ? '网页壁纸' : '场景壁纸'}已启用:${btn.dataset.title || '未命名'}`);
  });
  return modal;
}
function closeScenePicker() {
  document.getElementById('wp-scene-modal')?.classList.remove('open');
}
function openScenePicker() {
  ensureSceneModal().classList.add('open');
  loadSceneList(false);
}
/** 可渲染的工坊类型:场景(.pkg)、视频、网页(2026-12 起同柜展出) */
const WE_LISTED_TYPES = new Set(['scene', 'video', 'web']);
const WE_KIND_LABEL = { scene: '场景', video: '视频', web: '网页' };
async function loadSceneList(force) {
  const modal = ensureSceneModal();
  const status = modal.querySelector('#wp-scene-status');
  const grid = modal.querySelector('#wp-scene-grid');
  status.textContent = '正在扫描本机工坊…';
  grid.textContent = '';
  try {
    const r = await fetch(`/api/we/inventory${force ? '?refresh=1' : ''}`, { cache: 'no-store' });
    const data = await r.json();
    if (!data || !data.ok) throw new Error(data?.error || '扫描失败');
    const items = (data.items || []).filter((it) => WE_LISTED_TYPES.has(it.type) && it.token && it.file);
    const scenes = items.filter((it) => it.type === 'scene');
    const videos = items.filter((it) => it.type === 'video');
    const webs = items.filter((it) => it.type === 'web');
    sceneItems = items;
    window.__APP_WP_SCENE_COUNT = scenes.length; // 测试标记
    window.__APP_WP_VIDEO_COUNT = videos.length; // 测试标记
    window.__APP_WP_WEB_COUNT = webs.length;     // 测试标记
    window.__APP_WP_ITEM_COUNT = items.length;   // 测试标记
    if (!items.length) {
      status.textContent = data.found
        ? '没有可用的壁纸(本机项目里没有场景、视频或网页壁纸)'
        : '没有找到 Wallpaper Engine(未检测到 Steam 工坊目录)';
      return;
    }
    const extra = Math.max(0, (data.total || 0) - items.length);
    status.textContent = `共 ${items.length} 个壁纸(场景 ${scenes.length} · 视频 ${videos.length} · 网页 ${webs.length})`
      + (extra ? `(另有 ${extra} 个图片项目未列出)` : '');
    const frag = document.createDocumentFragment();
    for (const it of items) {
      const b = document.createElement('button');
      b.className = 'wp-scene-item';
      b.dataset.token = it.token;
      b.dataset.src = it.file;
      b.dataset.type = it.type;
      b.dataset.title = it.title || '';
      b.dataset.preview = it.previewToken ? `/api/we/preview/${it.previewToken}` : '';
      b.title = it.title || '';
      const im = document.createElement('img');
      im.loading = 'lazy';
      im.alt = '';
      if (it.previewToken) im.src = `/api/we/preview/${it.previewToken}`;
      const cap = document.createElement('span');
      cap.textContent = it.title || it.id;
      const badge = document.createElement('i');
      badge.className = `wp-scene-badge wp-badge-${it.type}`;
      badge.textContent = WE_KIND_LABEL[it.type] || it.type;
      b.append(im, badge, cap);
      frag.appendChild(b);
    }
    grid.appendChild(frag);
  } catch {
    status.textContent = '扫描失败:请确认本地服务在运行(3001 端口)';
  }
}
/** iframe 渲染状态(测试/诊断用):phase = loading|live|error */
function sceneState() {
  if (!sceneFrame) return { present: false, phase: 'none' };
  let inner = null;
  try { inner = sceneFrame.contentWindow?.__wp?.state?.() || null; } catch { inner = null; }
  return { present: true, src: sceneFrame.src, phase: inner?.phase || 'loading', paused: !!inner?.paused, fps: inner?.fps || 0, error: inner?.error || '' };
}
/** 工坊视频壁纸状态(测试/诊断用):元素 src / 解出时长 / 是否在播 */
function weVideoState() {
  return {
    active: cfg.type === 'wevideo',
    src: video.getAttribute('src') || '',
    paused: video.paused,
    muted: video.muted,
    duration: Number.isFinite(video.duration) ? video.duration : 0,
    readyState: video.readyState,
    title: cfg.title || '',
  };
}

// ---------- 视觉面板文件区 ----------
function renderSection(rootEl) {
  const groupsEl = rootEl.querySelector('.fx-groups');
  if (!groupsEl) return;
  const g = document.createElement('div');
  g.className = 'fx-group';
  const title = document.createElement('div');
  title.className = 'fx-group-title';
  title.textContent = '壁纸文件';
  const row = document.createElement('div');
  row.className = 'fx-slot-row';
  const mkBtn = (id, label) => {
    const b = document.createElement('button');
    b.className = 'chip';
    b.id = id;
    b.textContent = label;
    row.appendChild(b);
    return b;
  };
  const hint = document.createElement('div');
  hint.className = 'fx-slot-hint';
  hint.id = 'wp-hint';
  hintEl = hint;

  const fileInp = document.createElement('input');
  fileInp.type = 'file';
  fileInp.hidden = true;
  const pick = (accept, handler) => {
    fileInp.accept = accept;
    fileInp.onchange = () => {
      const f = fileInp.files?.[0];
      fileInp.value = '';
      if (f) handler(f).catch(() => toast('壁纸设置失败', true));
    };
    fileInp.click();
  };
  mkBtn('wp-pick-image', '选择图片').addEventListener('click', () => pick('image/*', handleImageFile));
  mkBtn('wp-pick-video', '选择视频').addEventListener('click', () => pick('video/*', handleVideoFile));
  mkBtn('wp-scene-pick', '壁纸库…').addEventListener('click', openScenePicker);
  mkBtn('wp-clear', '清除').addEventListener('click', clearWallpaper);
  g.append(title, row, fileInp, hint);
  groupsEl.appendChild(g);
}

// ---------- 装配 ----------
export function initWallpaper(rootEl) {
  if (!layer || !img || !video) return;
  video.onerror = () => { /* noop:坏视频静默失败,防控制台噪声 */ };
  applyCssVars();
  subscribe((path) => {
    if (path === 'bgOpacity' || path === 'bgZoom' || path === 'bgBlur') applyCssVars();
    if (path === 'bgVolume' || path === 'bgDuck') {
      applyWallpaperAudio();
      // 用户主动拉音量却仍然没声:明确告知是「音乐时静音」在起作用,否则看起来就是坏的
      if (path === 'bgVolume' && getFx().bgVolume > 0 && getFx().bgDuck && player.state === 'playing') {
        toast('壁纸音量已调高,但「音乐时静音」开着 —— 音乐播放期间壁纸保持静音');
      }
    }
  });
  // 音乐开播/暂停 → 重新判定是否让位(bgDuck)
  player.on('statechange', applyWallpaperAudio);
  // 首次用户交互即解锁带声播放(自动播放策略);capture 阶段注册,不受其它处理器影响
  window.addEventListener('pointerdown', unlockWallpaperAudio, true);
  window.addEventListener('keydown', unlockWallpaperAudio, true);
  applyWallpaperAudio();
  renderSection(rootEl);
  updateHint();
  onHidden(suspendMedia);  // 生命周期:隐藏挂起(壁纸线程休眠)/恢复续播
  onVisible(resumeMedia);
  restore();
}

function applyCssVars() {
  const fx = getFx();
  layer.style.setProperty('--wp-opacity', String(fx.bgOpacity));
  layer.style.setProperty('--wp-zoom', String(fx.bgZoom));
  layer.style.setProperty('--wp-blur', `${fx.bgBlur}px`);
}

// CDP 测试入口(页面内合成 File/Blob 走完整管线)+ 状态标记
window.__APP_WALLPAPER = 'none';
window.__APP_WALLPAPER_MAX_VIDEO = MAX_VIDEO_BYTES; // 测试钩子:调小可测超限拒绝路径
window.__APP_WALLPAPER_API = { handleImageFile, handleVideoFile, applyVideoBlob, clearWallpaper, idbCount, setSaveHook: (fn) => { onVideoAccepted = fn; }, applyScene, sceneState, openScenePicker, applyWeVideo, weVideoState, loadSceneList };
// 壁纸音量测试钩子:state 读取当前生效值,unlock 模拟「首次用户交互」(合成 click 不算用户手势)
window.__APP_WP_AUDIO_API = { state: audioState, apply: applyWallpaperAudio, unlock: unlockWallpaperAudio };
