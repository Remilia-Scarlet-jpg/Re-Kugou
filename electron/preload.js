/**
 * preload:向页面注入 window.__APP_CONFIG__(config.js 既有注入点)
 * 与 window.vmpShell(无边框窗口的最小化/关闭/最大化 + 生命周期通知 + 内存指标)。
 * contextIsolation + sandbox 全开,页面拿不到 ipcRenderer 本体。
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('__APP_CONFIG__', {
  electron: true,
  API_BASE: 'http://localhost:3000',
  URL_API: 'http://localhost:3001/api/url',
  PLAYLIST_API: 'http://localhost:3001/api/playlist',
});

contextBridge.exposeInMainWorld('vmpShell', {
  minimize: () => ipcRenderer.send('win:minimize'),
  close: () => ipcRenderer.send('win:close'),
  toggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
  // 生命周期:主窗 minimize/restore → 渲染进程挂起/恢复重型子系统(内存优化)
  onWindowHidden: (cb) => { ipcRenderer.on('app:hidden', (_e, hidden) => cb(Boolean(hidden))); },
  // 内存指标:app.getAppMetrics() 工作集快照(排查/测试用)
  getMetrics: () => ipcRenderer.invoke('app:metrics'),
  // 桌面歌词锁定:主窗下发锁定态(主进程据此轮询光标做命中判定 + setIgnoreMouseEvents)
  dlLock: (locked) => ipcRenderer.send('dl:lock', Boolean(locked)),
  // 主进程推送「现在能不能点」→ 小窗用它控制条淡入淡出(判定与穿透均在主进程;浏览器无此 API)
  onDlHit: (cb) => { ipcRenderer.on('dl:hit', (_e, hit) => cb(Boolean(hit))); },
  // 桌词小窗移动(drag / 位置预设):主进程用 setBounds 显式带尺寸,
  // 避免 1.5 缩放 DPI 下重复 window.moveTo 的累积舍入(每步 +1px 窗口越拖越宽)
  dlMoveTo: (x, y) => ipcRenderer.send('dl:move-to', Number(x), Number(y)),
  // 缓存管理(设置页):查询/清理磁盘缓存、选择缓存目录(改目录需重启生效)
  cacheInfo: () => ipcRenderer.invoke('app:cache-info'),
  cacheClear: () => ipcRenderer.invoke('app:cache-clear'),
  cacheChooseDir: () => ipcRenderer.invoke('app:cache-dir-choose'),
  // 检查更新:用系统浏览器打开 Release 页(主进程按主机白名单校验,只放行 github.com)
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  // 联机房间页:在应用内新开无边框窗口(不调系统浏览器);主进程会校验 URL 白名单
  openPartyWindow: (url) => ipcRenderer.invoke('app:open-party-window', url),
  // 全局热键(键位设置):主进程只在主窗失焦 / 最小化时注册系统级快捷键,触发回传动作 id
  setGlobalKeys: (list) => ipcRenderer.invoke('keys:set-global', list),
  onGlobalKey: (cb) => { ipcRenderer.on('keys:global-fired', (_e, id) => cb(id)); },
  onGlobalStatus: (cb) => { ipcRenderer.on('keys:global-status', (_e, st) => cb(st)); },
});
