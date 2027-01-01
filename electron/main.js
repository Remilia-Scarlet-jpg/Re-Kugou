/**
 * RE:KG Electron 壳主进程。
 *
 * 启动序列:单实例锁 → 端口预检(3000/3001)→ utilityProcess 拉起两个内嵌服务
 * (api/app.js 以 env platform=lite 运行 + 根 server.js)→ HTTP 就绪轮询 →
 * 无边框主窗 loadURL http://localhost:3001(保持 cookie/BroadcastChannel/window.open 同源)。
 * 退出时显式 kill 两个子进程(Windows 父进程退出不会杀子进程,否则端口残留)。
 *
 * 桌词小窗:setWindowOpenHandler 拦截 window.open('/desktop-lyrics.html'),
 * 覆写为无边框透明置顶 BrowserWindow;页面内 moveBy 拖动/7s 自关逻辑零改动。
 */
const { app, BrowserWindow, Menu, dialog, ipcMain, utilityProcess, screen, session, shell, globalShortcut } = require('electron');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');

// 安全:打包版剥离调试端口开关(--remote-debugging-port 等会让任何本机进程
// 无鉴权接管 CDP)。逃生门 REKG_ALLOW_DEBUG=1 仅供交付测试机(CLAUDE.md 测试约定)。
// 必须在 app ready 前调用,Chromium 解析命令行开关的时机在此之前。
if (app.isPackaged && !process.env.REKG_ALLOW_DEBUG) {
  for (const s of ['remote-debugging-port', 'inspect', 'inspect-brk', 'remote-debugging-address']) {
    app.commandLine.removeSwitch(s);
  }
}

// 更名迁移(星际音乐 → RE:KG,2026-08-14):productName 改 REKG 后,userData 默认目录
// 从 %APPDATA%\星际音乐 变为 %APPDATA%\REKG;启动早期把旧目录原地改名,
// 登录态/队列/壁纸/视觉参数等本地数据全部保留(目标已存在或改名失败则跳过)。
try {
  const oldDir = path.join(app.getPath('appData'), '星际音乐');
  const newDir = path.join(app.getPath('appData'), 'REKG');
  if (fs.existsSync(oldDir) && !fs.existsSync(newDir)) fs.renameSync(oldDir, newDir);
} catch (e) {
  console.log('[vmp:main] userData migrate skipped: ' + (e?.message || e));
}

// ---------- 缓存目录(设置页可改,重启生效) ----------
// Chromium 磁盘缓存默认在 %APPDATA%\REKG\Cache;设置页把选择写进 cache-dir.json,
// 下次启动用 disk-cache-dir 开关切过去(Chromium 只认启动参数,运行时改不了)。
const CACHE_DIR_FILE = path.join(app.getPath('userData'), 'cache-dir.json');
let customCacheDir = '';
try {
  const cfg = JSON.parse(fs.readFileSync(CACHE_DIR_FILE, 'utf8'));
  if (cfg && typeof cfg.dir === 'string' && cfg.dir) customCacheDir = cfg.dir;
} catch { /* 未设置过 */ }
if (customCacheDir) {
  try {
    fs.mkdirSync(customCacheDir, { recursive: true });
    app.commandLine.appendSwitch('disk-cache-dir', customCacheDir);
  } catch (e) {
    console.log('[vmp:main] custom cache dir unusable: ' + (e?.message || e));
    customCacheDir = '';
  }
}

const API_PORT = 3000;
const WEB_PORT = 3001;
const NETEASE_PORT = 3002; // 网易云 API(双平台接入 2026-11)
const QQ_PORT = 3004; // QQ 音乐 API(三平台接入 2026-12)
const APP_ID = 'com.vmp.starmusic';

// api 闭包经 extraResources 入包(asar 外、resources/staging/api)。from 必须是
// build/staging 整层:filter.js 硬编码拒绝 relative === "node_modules" 的根级条目,
// node_modules 只有作为子层(api/node_modules)才能通过过滤;dev 模式用项目根 api/。
// server.js 在 asar 内,utilityProcess 可直跑
const API_ENTRY = app.isPackaged
  ? path.join(process.resourcesPath, 'staging', 'api', 'app.js')
  : path.join(__dirname, '..', 'api', 'app.js');
const WEB_ENTRY = path.join(__dirname, '..', 'server.js');
// 网易云 API:打包后来自 extraResources staging/netease-api;dev 模式用项目根 tools/netease-api
// (开发机需先在该目录 npm install,否则该服务起不来 —— 不致命,酷狗主链路不受影响)
const NETEASE_ENTRY = app.isPackaged
  ? path.join(process.resourcesPath, 'staging', 'netease-api', 'app.js')
  : path.join(__dirname, '..', 'tools', 'netease-api', 'app.js');
// QQ 音乐 API:打包后来自 extraResources staging/qq-api;dev 模式用项目根 tools/qq-api
// (与网易云同策略:起不来不 fatal,只是 QQ 音乐功能暂不可用)
// qq-api 的入口是 bin/www(不是 app.js —— 它自己创建 http server 并读 PORT 环境变量)
const QQ_ENTRY = app.isPackaged
  ? path.join(process.resourcesPath, 'staging', 'qq-api', 'bin', 'www')
  : path.join(__dirname, '..', 'tools', 'qq-api', 'bin', 'www');

let apiProc = null;
let serverProc = null;
let ncmProc = null;
let qqProc = null;
let mainWindow = null;
let partyWindow = null; // 联机房间页(应用内独立窗口,2027-01-01)
let quitting = false;

app.setAppUserModelId(APP_ID); // 任务栏分组/通知归属
Menu.setApplicationMenu(null); // 去掉默认菜单 = 去掉 Ctrl+R / Ctrl+Shift+I 等加速键

// ---------- 单实例锁(顺带防止双开导致 3000/3001 端口自冲突) ----------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(bootstrap).catch((err) => fatal(`启动失败:${err && err.message}`));
}

// ---------- 工具 ----------
/** 当前磁盘缓存目录:自定义优先,否则 userData/Cache */
function currentCacheDir() {
  return customCacheDir || path.join(app.getPath('userData'), 'Cache');
}

/** 递归统计目录占用(MB,一位小数);目录不存在/文件被占用返回已统计部分 */
function dirSizeMB(dir) {
  let bytes = 0;
  (function walk(p) {
    let entries = [];
    try { entries = fs.readdirSync(p, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(p, e.name);
      try {
        if (e.isDirectory()) walk(full);
        else if (e.isFile()) bytes += fs.statSync(full).size;
      } catch { /* 清理中的文件跳过 */ }
    }
  })(dir);
  return Math.round((bytes / 1048576) * 10) / 10;
}

function portBusy(port) {
  return new Promise((res) => {
    const s = net.connect({ port, host: '127.0.0.1' });
    s.once('connect', () => { s.destroy(); res(true); });
    s.once('error', () => res(false));
  });
}

function probeHttp(port) {
  return new Promise((res) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 800 }, (r) => {
      r.resume(); // 任何 HTTP 响应都算就绪(根路径 404/302 不影响)
      res(true);
    });
    req.on('error', (e) => res({ ok: false, err: e.code || e.message }));
    req.on('timeout', () => { req.destroy(); res({ ok: false, err: 'timeout' }); });
    req.on('response', () => {});
  });
}

async function waitFor(port, ms, childDead) {
  const t0 = Date.now();
  let lastErr = '';
  while (Date.now() - t0 < ms) {
    if (childDead()) return { ok: false, err: 'child exited' }; // child 已退出(如 EADDRINUSE)→ 快速失败
    const r = await probeHttp(port);
    if (r === true) return { ok: true };
    lastErr = (r && r.err) || 'no-answer';
    await new Promise((rr) => setTimeout(rr, 250));
  }
  return { ok: false, err: 'timeout, last=' + lastErr };
}

function fatal(msg) {
  console.error('[vmp:main] FATAL: ' + msg);
  dialog.showErrorBox('RE:KG', msg);
  app.quit();
}

function forkService(entry, env, tag) {
  // 备选降级:child_process.fork(entry, [], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...env } })
  const p = utilityProcess.fork(entry, [], {
    env: { ...process.env, ...env },
    stdio: 'pipe',
    serviceName: tag,
  });
  p.stdout.on('data', (d) => process.stdout.write(`[${tag}] ${d}`));
  p.stderr.on('data', (d) => process.stderr.write(`[${tag}:err] ${d}`));
  p.on('spawn', () => console.log(`[vmp:main] ${tag} spawn ok`));
  p.on('error', (e) => console.log(`[vmp:main] ${tag} fork error: ${e?.message || e}`));
  return p;
}

// ---------- 启动 ----------
async function bootstrap() {
  // 端口预检(单实例锁已挡自身双开,这里挡 start.bat 等服务占用)
  for (const p of [API_PORT, WEB_PORT]) {
    if (await portBusy(p)) {
      return fatal(`端口 ${p} 已被其他程序占用,请关闭占用程序后重试。\n\n本应用需要本地端口 3000 与 3001。`);
    }
  }

  // 拉起内嵌服务(硬性规则:酷狗 API 必须 lite 概念版模式;HOST 双保险只绑回环)
  apiProc = forkService(API_ENTRY, { platform: 'lite', PORT: String(API_PORT), HOST: '127.0.0.1' }, 'kugou-api');
  serverProc = forkService(WEB_ENTRY, { PORT: String(WEB_PORT) }, 'vmp-server');
  watchChild(apiProc, '酷狗 API 服务(:3000)');
  watchChild(serverProc, '本地服务(:3001)');

  // 网易云 API(第二数据源):不阻塞主窗启动,未就绪也不 fatal(酷狗主链路不受影响,
  // 前端会提示网易云暂不可用)。端口已被占用时跳过内置 fork —— 占用者若是用户手跑的
  // 网易云 API,双平台功能仍然可用。
  if (await portBusy(NETEASE_PORT)) {
    console.warn(`[vmp:main] 端口 ${NETEASE_PORT} 已被占用,跳过内置网易云 API(若占用者是网易云 API 则功能可用)`);
  } else {
    ncmProc = forkService(NETEASE_ENTRY, { PORT: String(NETEASE_PORT), HOST: '127.0.0.1' }, 'netease-api');
    waitFor(NETEASE_PORT, 30000, () => !ncmProc || typeof ncmProc.exitCode === 'number').then((r) => {
      if (!r.ok) console.warn('[vmp:main] 网易云 API 未就绪,双平台功能暂不可用:', r.err);
    });
  }

  // QQ 音乐 API(第三数据源):同上,不阻塞、不 fatal。qq-api 的 bin/www 只认 PORT 环境变量,
  // 且 server.listen 不指定 host(会绑 0.0.0.0)—— 这里通过 HOST 环境变量无效,
  // 但它是回环开发服务,不进局域网可接受;真正对外只有 3001。
  if (await portBusy(QQ_PORT)) {
    console.warn(`[vmp:main] 端口 ${QQ_PORT} 已被占用,跳过内置 QQ 音乐 API(若占用者是 QQMusicApi 则功能可用)`);
  } else {
    qqProc = forkService(QQ_ENTRY, { PORT: String(QQ_PORT), QQ: '1234567' }, 'qq-api');
    waitFor(QQ_PORT, 30000, () => !qqProc || typeof qqProc.exitCode === 'number').then((r) => {
      if (!r.ok) console.warn('[vmp:main] QQ 音乐 API 未就绪,QQ 音乐功能暂不可用:', r.err);
    });
  }

  // 注意:utilityProcess.exitCode 运行中为 undefined(实测,非文档所述 null),退出后为数字
  const okApi = await waitFor(API_PORT, 15000, () => !apiProc || typeof apiProc.exitCode === 'number');
  const okWeb = await waitFor(WEB_PORT, 15000, () => !serverProc || typeof serverProc.exitCode === 'number');
  if (!okApi.ok || !okWeb.ok) {
    return fatal(`内置音乐服务启动失败,应用即将关闭。\n(api: ${okApi.err} / web: ${okWeb.err})`);
  }

  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    frame: false,            // 无边框,页面内自绘控件(electron-shell.js)
    title: 'RE:KG',          // 页面加载前的瞬态标题(index.html <title> 同名)
    backgroundColor: '#08090b', // 与 --bg token 一致,防白闪
    show: false,             // ready-to-show 再显示
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  installWindowOpenHandler(mainWindow);

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => { mainWindow = null; app.quit(); });
  // 内存优化:最小化/还原通知渲染进程(lifecycle.js 据此挂起壁纸视频解码与 3D 渲染)
  mainWindow.on('minimize', () => mainWindow.webContents.send('app:hidden', true));
  mainWindow.on('restore', () => mainWindow.webContents.send('app:hidden', false));
  // 全局热键:失焦 / 最小化注册,聚焦 / 还原按焦点判定(restore 后可能还没聚焦,统一走 applyGlobalKeys)
  for (const ev of ['blur', 'minimize', 'focus', 'restore']) mainWindow.on(ev, applyGlobalKeys);
  mainWindow.loadURL(`http://localhost:${WEB_PORT}`);
}

// ---------- 桌词小窗(拦截 window.open,覆写为无边框透明置顶) ----------
// 锁定时要对「小窗」这个 BrowserWindow 调 setIgnoreMouseEvents,而请求可能来自主窗
// (锁上后小窗自己收不到点击)→ 必须持有实例引用,不能按 e.sender 反推。
let lyricsWindow = null;

// ---------- 全局热键(键位设置,2026-12-16) ----------
// 页面把已勾选「全局」的键位列表发过来;主进程在**主窗失焦/最小化时**才用 globalShortcut 注册,
// 聚焦时一律 unregisterAll(前台由页面 keydown 处理,输入框守卫仍有效,也不会双触发)。
// 触发时把动作 id 发回渲染进程——动作表与执行逻辑只在 keybindings.js 一处。
const GLOBAL_KEY_IDS = new Set([
  'togglePlay', 'next', 'prev', 'seekForward', 'seekBackward', 'volumeUp', 'volumeDown', 'mute',
]);
let globalKeyList = []; // [{id, accelerator}]
let globalFailed = [];  // 本次注册失败的动作 id(被系统/其它程序占用或 accelerator 非法)
let globalRegistered = 0;

function sendGlobalStatus() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send('keys:global-status', {
      focused: mainWindow.isFocused(),
      active: globalRegistered > 0,
      count: globalRegistered,
      total: globalKeyList.length,
      failed: [...globalFailed],
    });
  } catch { /* 窗口正在销毁 */ }
}

/** 按当前焦点决定注册/注销;只统计实际注册成功的数量 */
function applyGlobalKeys() {
  try { globalShortcut.unregisterAll(); } catch { /* 忽略 */ }
  globalRegistered = 0;
  globalFailed = [];
  if (!mainWindow || mainWindow.isDestroyed() || !globalKeyList.length) return sendGlobalStatus();
  if (mainWindow.isFocused()) return sendGlobalStatus(); // 前台:交给页面 keydown
  for (const { id, accelerator } of globalKeyList) {
    let ok = false;
    try {
      ok = globalShortcut.register(accelerator, () => {
        const w = mainWindow;
        if (!w || w.isDestroyed() || w.isFocused()) return; // 兜底:聚焦态不双触发
        try { w.webContents.send('keys:global-fired', id); } catch { /* 忽略 */ }
      });
    } catch { ok = false; }
    if (ok) globalRegistered += 1;
    else globalFailed.push(id);
  }
  sendGlobalStatus();
}

// ---------- 置顶保活(2026-12-05 先生反馈「点击一下桌词它就沉到桌面」) ----------
// 现象:桌词小窗本该压在所有应用之上,但点它一下之后就沉到别的窗口下面。
// `alwaysOnTop: true` 只在创建那一刻写一次 WS_EX_TOPMOST(0x8)。之后窗口的 z-order 由系统
// 在每次激活/焦点切换/穿透状态变更时重排,下面每一条都足以让它掉出置顶层:
//   ① 点击小窗 → 焦点切换 → 系统重排激活窗口
//   ② setIgnoreMouseEvents 切换(锁定态下每 60ms 就抖一次,见 applyDlIgnore)
//   ③ 窗口移动/重绘(顶部手柄 app-region:drag 拖动走的是系统非客户区路径)
//   ④ 别的程序抢置顶(播放器、输入法候选框、置顶工具等)
// 隔离环境里 ①②③ 单独都复现不出来(实测 WS_EX_TOPMOST 位始终保留),说明触发者是
// 组合条件或本机第三方软件,无法用"找到那一条"的方式根治 → 只能用**无条件周期断言**兜底:
// 每 DL_TOP_MS 重设一次置顶。SetWindowPos(HWND_TOPMOST) 带 NOACTIVATE/NOZORDER 语义,
// 不抢焦点、不改变尺寸,开销微秒级(实测),对任何未知的降级路径都有效。
// ⚠️ 只调 setAlwaysOnTop,绝不用 moveTop():Windows 上 moveTop 是 SetWindowPos(HWND_TOP),
//    会**清掉** WS_EX_TOPMOST,反而把窗口踢出置顶层(实测坑,勿加)。
// ⚠️ 别拿 isAlwaysOnTop() 当判据:它读 Electron 自己的标志位,不是真正的 WS_EX_TOPMOST,
//    OS 把窗口踢出置顶层时它照样返回 true(实测),用它做 if 条件 = 兜底永远不触发。
const DL_TOP_MS = 400; // 400ms:人眼察觉不到一次重排的间隔,而 CPU 开销可忽略
let dlTopTimer = null;
// 拖动中暂停置顶断言(2026-12-27 先生反馈「桌词有概率卡死无法移动」):
// 原实现在拖动时每个 move 事件都调 setAlwaysOnTop(SetWindowPos),并叠加 400ms 看门狗。
// 「卡死」未稳定复现,但这种高频 SetWindowPos 与系统 SC_MOVE 模态移动循环存在冲突风险 →
// 拖动期间 pinLyricsTop 一律 no-op,松开鼠标(移动停下 500ms / 'moved' 事件)后再补一次置顶。
let dlDragging = false;
let dlDragResetTimer = null;

function noteDlDragActivity() {
  dlDragging = true;
  clearTimeout(dlDragResetTimer);
  dlDragResetTimer = setTimeout(() => {
    dlDragging = false;
    pinLyricsTop();
  }, 500);
}

function endDlDrag() {
  clearTimeout(dlDragResetTimer);
  dlDragging = false;
  pinLyricsTop();
}

function pinLyricsTop() {
  if (!lyricsWindow || lyricsWindow.isDestroyed()) return;
  if (dlDragging) return; // 拖动中绝不碰 z-order(会打断系统移动循环 → 卡死)
  // Windows 不分 level(macOS 才有 floating/screen-saver 分级),传 screen-saver 无害且语义明确
  lyricsWindow.setAlwaysOnTop(true, 'screen-saver');
}

function stopDlTopWatch() {
  if (dlTopTimer) { clearInterval(dlTopTimer); dlTopTimer = null; }
}

function startDlTopWatch() {
  stopDlTopWatch();
  dlTopTimer = setInterval(() => {
    if (!lyricsWindow || lyricsWindow.isDestroyed()) return stopDlTopWatch();
    if (dlDragging) return; // 拖动中不刷 z-order
    if (!lyricsWindow.isVisible()) return; // 不可见时不必刷 z-order
    pinLyricsTop();
  }, DL_TOP_MS);
}

function installWindowOpenHandler(win) {
  win.webContents.on('did-create-window', (child, details) => {
    if (!/desktop-lyrics\.html/.test(details?.url || '')) return;
    lyricsWindow = child;
    resetDlMoveSize(); // 新窗口尺寸可能不同,重新取基准
    // 创建即抬到最高层(先做一次,别等第一个 400ms 周期)
    child.setAlwaysOnTop(true, 'screen-saver');
    // 状态变化时补一次(不含 move —— 原实现 move 每帧都触发放置顶调用,与拖动循环冲突风险高)
    for (const ev of ['focus', 'blur', 'show', 'restore']) child.on(ev, pinLyricsTop);
    // 拖动守护:will-move/move 只标记「正在拖」,绝不在此调 setAlwaysOnTop;
    // 'moved' 松开鼠标后恢复置顶断言
    child.on('will-move', noteDlDragActivity);
    child.on('move', noteDlDragActivity);
    child.on('moved', endDlDrag);
    // 用户拖动边缘调整大小 → 下次 JS 拖动必须用新尺寸(否则 setBounds 会把窗口弹回旧尺寸)。
    // 必须用 will-resize(只在用户手动调整边缘时触发)而不是 resize:150% DPI 下程序化 setBounds
    // 也会让 resize 以 +1px 触发,若在拖动中清尺寸缓存,下一次 move-to 会读到变大的尺寸并累积(拖动时窗口变大)
    child.on('will-resize', resetDlMoveSize);
    // 系统主动报告「不再是置顶」时立刻拉回(最直接的信号)
    child.on('always-on-top-changed', (_e, onTop) => { if (!onTop) pinLyricsTop(); });
    startDlTopWatch();
    if (dlLocked) startDlHitPoll(); // 重开小窗且仍处于锁定态 → 立刻恢复命中轮询
    child.on('closed', () => {
      if (lyricsWindow === child) lyricsWindow = null;
      stopDlHitPoll();
      stopDlTopWatch();
      clearTimeout(dlDragResetTimer);
      dlDragging = false;
      resetDlMoveSize();
    });
  });
  // 主窗被激活/还原时顺手补一次(只留低频事件,去掉 move/resize 避免拖动主窗时刷屏)
  for (const ev of ['focus', 'restore']) win.on(ev, pinLyricsTop);
  win.webContents.setWindowOpenHandler((details) => {
    if (!/^https?:\/\/(localhost|127\.0\.0\.1):3001\//.test(details.url)) {
      return { action: 'deny' }; // 只放行本应用页面
    }
    const f = details.features || '';
    const num = (k, d) => {
      const m = f.match(new RegExp('(?:^|,)\\s*' + k + '=(-?\\d+)'));
      return m ? Number(m[1]) : d;
    };
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: num('width', 560),
        height: num('height', 300),
        x: num('left', undefined), // 主窗已按 vmp.desktopLyrics.v1 持久化位置传 left/top
        y: num('top', undefined),
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        maximizable: false,
        minimizable: false,
        fullscreenable: false,
        resizable: true, // 恢复可调整大小(用户反馈 1.2.7 无法调整窗口大小);边缘让给系统 resize,拖动条边缘 8px 不启动拖动
        alwaysOnTop: true, // 浏览器版做不到的系统级置顶
        skipTaskbar: true,
        webPreferences: {
          preload: path.join(__dirname, 'preload.js'),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          backgroundThrottling: false, // 100ms 渲染定时器 + 心跳不受节流
        },
      },
    };
  });
}

// ---------- 窗口控件 IPC ----------
ipcMain.on('win:minimize', (e) => BrowserWindow.fromWebContents(e.sender)?.minimize());ipcMain.on('win:close', (e) => BrowserWindow.fromWebContents(e.sender)?.close());
// ---------- 桌面歌词锁定:命中判定由主进程轮询光标(唯一来源) ----------
// 为什么不交给渲染进程:setIgnoreMouseEvents(true,{forward:true}) 的 mousemove 转发在
// Windows + 透明无边框窗上实测不可靠(先生反馈「锁上后小窗的 🔒 点不到,只能回主窗解锁」)。
// 主进程用 screen.getCursorScreenPoint() 自己算,完全不依赖事件转发。
// 规则:光标不在窗内 → 整窗穿透;**只有落在右上角控件区(顶部 44px × 右侧 240px)才临时取消穿透**,让 🔒 可点。
// ⚠️ 2026-11-17 先生反馈「锁定后点不到桌词后面的地方」——旧规则是「窗内 2 秒内动过鼠标也可点」,
// 但点击必然伴随鼠标移动,于是鼠标一进歌词区域就永远"可点",歌词区等于完全挡住桌面,锁定形同虚设。
// 现在彻底去掉时间宽限,只认控件区矩形:歌词本体的每一寸都立即穿透。
const DL_HOT_H = 44; // 控件区高度(DIP;含 A−/A+/透明度/🔒/✕ 那一行)
const DL_HOT_W = 320; // 控件区宽度(DIP,贴窗口右边缘;2026-12-27 加入「位置」后 6 控件约 262 + 右内边距 20,留余量防边缘漏点)
let dlLocked = false;
let dlHitTimer = null;
let dlIgnoring = null; // 已下发的 ignore 值(去抖,避免每 60ms 调一次 API)

function applyDlIgnore(next) {
  if (!lyricsWindow || lyricsWindow.isDestroyed()) return;
  if (dlIgnoring === next) return;
  dlIgnoring = next;
  lyricsWindow.setIgnoreMouseEvents(next, { forward: true });
  // 切换穿透会改动窗口样式(WS_EX_TRANSPARENT / WS_EX_LAYERED),系统会顺带重排 z-order
  // → 每次切换后补一次置顶断言(2026-12-05,「点击桌词就沉底」的通路之一)
  pinLyricsTop();
  // 把「现在能不能点」推回小窗,供控制条淡入淡出(纯展示,判定已在这里完成)
  try { lyricsWindow.webContents.send('dl:hit', !next); } catch { /* 窗口正在销毁 */ }
}

function tickDlHit() {
  if (!lyricsWindow || lyricsWindow.isDestroyed()) return stopDlHitPoll();
  if (!dlLocked) return applyDlIgnore(false);
  const pt = screen.getCursorScreenPoint();
  const b = lyricsWindow.getBounds();
  const inside = pt.x >= b.x && pt.x <= b.x + b.width && pt.y >= b.y && pt.y <= b.y + b.height;
  if (!inside) return applyDlIgnore(true); // 光标不在窗内:整窗穿透
  const inControls = pt.y - b.y <= DL_HOT_H && pt.x >= b.x + b.width - DL_HOT_W;
  applyDlIgnore(!inControls);
}

function startDlHitPoll() {
  // 60ms 一次:GetCursorPos 极廉价,而间隔过长会出现「刚移进控件区就点」落空(状态还没翻转)
  if (!dlHitTimer) dlHitTimer = setInterval(tickDlHit, 60);
  tickDlHit();
}
function stopDlHitPoll() {
  if (dlHitTimer) { clearInterval(dlHitTimer); dlHitTimer = null; }
  dlIgnoring = null;
}

// 主窗切换锁定态 → 启停轮询(锁定时才轮询,平时零开销)
ipcMain.on('dl:lock', (_e, locked) => {
  dlLocked = Boolean(locked);
  if (!lyricsWindow || lyricsWindow.isDestroyed()) return;
  if (dlLocked) startDlHitPoll();
  else { stopDlHitPoll(); applyDlIgnore(false); }
});
// 桌词小窗移动(JS 拖动 / 位置预设) —— 2026-12-27
// 为什么走主进程 setBounds 而不是渲染进程 window.moveTo:实测 1.5 缩放(150% DPI)下,
// 对奇数 DIP 横坐标重复 moveTo/setPosition 会累积 +1px 舍入,窗口越拖越宽(562→582…);
// setBounds 显式带当前宽高则不累积(最多 1px 取整)。尺寸仅在首次调用时取一次并记住,
// 避免把已增长的宽度当基准。
let dlMoveSize = null; // { width, height } 拖动期间固定尺寸
ipcMain.on('dl:move-to', (_e, x, y) => {
  if (!lyricsWindow || lyricsWindow.isDestroyed()) return;
  const nx = Math.round(Number(x));
  const ny = Math.round(Number(y));
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) return;
  if (!dlMoveSize) {
    const b = lyricsWindow.getBounds();
    dlMoveSize = { width: b.width, height: b.height };
  }
  lyricsWindow.setBounds({ x: nx, y: ny, width: dlMoveSize.width, height: dlMoveSize.height });
});
// 小窗重开/关闭时清掉尺寸缓存(下一次窗口尺寸可能不同)
function resetDlMoveSize() { dlMoveSize = null; }
ipcMain.on('win:toggle-maximize', (e) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (w) { w.isMaximized() ? w.unmaximize() : w.maximize(); }
});

// 全局热键键位列表同步(渲染进程 → 主进程):只收白名单动作 id,accelerator 限可打印 ASCII + 长度
ipcMain.handle('keys:set-global', (_e, list) => {
  const arr = Array.isArray(list) ? list : [];
  const seen = new Set();
  globalKeyList = [];
  for (const it of arr.slice(0, 32)) {
    if (!it || typeof it !== 'object') continue;
    const { id, accelerator } = it;
    if (typeof id !== 'string' || !GLOBAL_KEY_IDS.has(id) || seen.has(id)) continue;
    if (typeof accelerator !== 'string' || accelerator.length < 1 || accelerator.length > 64) continue;
    if (!/^[\x21-\x7E]+$/.test(accelerator)) continue;
    seen.add(id);
    globalKeyList.push({ id, accelerator });
  }
  applyGlobalKeys();
  return {
    focused: !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()),
    active: globalRegistered > 0,
    count: globalRegistered,
    total: globalKeyList.length,
    failed: [...globalFailed],
  };
});

// 内存指标(排查/测试用):渲染进程 invoke app:metrics 读取各进程工作集,
// 用于验证最小化挂起前后的内存变化(生命周期优化的量化依据)
ipcMain.handle('app:metrics', () =>
  app.getAppMetrics().map((m) => ({
    pid: m.pid,
    type: m.type,
    cpu: m.cpu?.percentCPUUsage ?? null,
    memKB: Math.round((m.memory?.workingSetSize || 0) / 1024),
  })));

// ---------- 缓存管理(设置页) ----------
ipcMain.handle('app:cache-info', () => ({
  ok: true,
  dir: currentCacheDir(),
  custom: !!customCacheDir,
  size: dirSizeMB(currentCacheDir()),
  version: app.getVersion(),
}));
ipcMain.handle('app:cache-clear', async () => {
  const dir = currentCacheDir();
  const before = dirSizeMB(dir);
  try {
    await session.defaultSession.clearCache();
    return { ok: true, dir, before, after: dirSizeMB(dir) };
  } catch (e) {
    return { ok: false, error: String(e?.message || e), dir, before };
  }
});
ipcMain.handle('app:cache-dir-choose', async () => {
  const opts = { title: '选择缓存目录', properties: ['openDirectory', 'createDirectory'] };
  try {
    const r = mainWindow ? await dialog.showOpenDialog(mainWindow, opts) : await dialog.showOpenDialog(opts);
    if (r.canceled || !r.filePaths?.length) return { ok: false, canceled: true };
    const dir = r.filePaths[0];
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(CACHE_DIR_FILE, JSON.stringify({ dir }, null, 2), 'utf8');
    customCacheDir = dir;
    return { ok: true, dir, restart: true };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

// ---------- 检查更新:用系统浏览器打开 Release 页 ----------
// 检查更新(Release)与联机房间页(公网隧道 / 自建反代):放行任意 https;http 仅放行端口 3006 的回环 / 私网 IPv4(本地房间页)
const PARTY_HOST_RE = /^(127\.0\.0\.1|localhost|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/;
ipcMain.handle('app:open-external', async (_e, url) => {
  let u;
  try { u = new URL(String(url || '')); } catch { return { ok: false, error: 'bad url' }; }
  const isHttps = u.protocol === 'https:';
  const isParty = u.protocol === 'http:' && u.port === '3006' && PARTY_HOST_RE.test(u.hostname);
  if (u.username || u.password || (!isHttps && !isParty)) {
    return { ok: false, error: 'blocked' };
  }
  try {
    await shell.openExternal(u.toString());
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
});

// ---------- 联机房间页:应用内独立窗口(不调系统浏览器) ----------
// 房间页可能来自本机 / 局域网 :3006,也可能是公网 https(quick tunnel / 自建反代 / ngrok)。
// 独立 session 分区:与主窗 cookie 隔离;对 ngrok 域名注入其官方文档允许的
// ngrok-skip-browser-warning 头,免得主应用里的房间窗口也被 ngrok 首次 Visit 提示页拦住
// (浏览器邀请链接的访客仍是普通浏览器,该提示页照旧出现一次)。
const PARTY_PARTITION = 'persist:rekg-party';
const NGROK_HOST_RE = /(^|\.)(ngrok-free\.dev|ngrok-free\.app|ngrok\.io|ngrok\.app)$/i;
let partySessionPrepared = false;
function preparePartySession(win) {
  if (partySessionPrepared) return;
  partySessionPrepared = true;
  try {
    win.webContents.session.webRequest.onBeforeSendHeaders((details, callback) => {
      const headers = details.requestHeaders || {};
      try {
        const host = new URL(details.url).hostname;
        if (NGROK_HOST_RE.test(host)) headers['ngrok-skip-browser-warning'] = '1';
      } catch { /* 非法 URL 不需要额外头 */ }
      callback({ requestHeaders: headers });
    });
  } catch (e) {
    partySessionPrepared = false;
    console.warn('[vmp:main] party session header hook failed:', e?.message || e);
  }
}
ipcMain.handle('app:open-party-window', async (_e, rawUrl) => {
  let u;
  try { u = new URL(String(rawUrl || '')); } catch { return { ok: false, error: 'bad url' }; }
  const isHttps = u.protocol === 'https:';
  const isParty = u.protocol === 'http:' && u.port === '3006' && PARTY_HOST_RE.test(u.hostname);
  if (u.username || u.password || (!isHttps && !isParty)) return { ok: false, error: 'blocked' };
  const target = u.toString();

  if (partyWindow && !partyWindow.isDestroyed()) {
    if (partyWindow.isMinimized()) partyWindow.restore();
    partyWindow.show();
    partyWindow.focus();
    try {
      if (partyWindow.webContents.getURL() !== target) await partyWindow.loadURL(target);
      return { ok: true, reused: true };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  }

  partyWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 860,
    minHeight: 580,
    frame: false,            // 与主窗一致:无边框,顶栏控件由 party-preload.js 注入
    title: 'RE:KG · 一起听',
    backgroundColor: '#F3EFE7', // 房间页暖纸底,防白闪
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'party-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: false, // 最小化时仍要让房间页的 WebRTC / 定时器正常工作
      partition: PARTY_PARTITION,
    },
  });
  preparePartySession(partyWindow);
  const origin = u.origin;
  // 房间页不需要弹新窗;同时禁止窗口内跳到别的 origin(?code= 重定向仍同源)。
  partyWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  partyWindow.webContents.on('will-navigate', (ev, nextUrl) => {
    try { if (new URL(nextUrl).origin === origin) return; } catch { /* fall through */ }
    ev.preventDefault();
  });
  partyWindow.on('closed', () => { partyWindow = null; });
  partyWindow.loadURL(target).catch((e) => console.warn('[vmp:main] party window load failed:', e?.message || e));
  return { ok: true };
});

// ---------- 生命周期 ----------
// 注意:注册必须在 fork 之后(bootstrap 内调用),模块顶层时 proc 还是 null
function watchChild(p, name) {
  p.on('exit', (code) => {
    if (!quitting) fatal(`${name} 意外退出(code ${code}),应用即将关闭。`);
  });
}

app.on('before-quit', () => {
  quitting = true;
  try { globalShortcut.unregisterAll(); } catch {}
  try { apiProc?.kill(); } catch {}
  try { serverProc?.kill(); } catch {}
  try { ncmProc?.kill(); } catch {}
  try { qqProc?.kill(); } catch {}
});
app.on('window-all-closed', () => app.quit());
