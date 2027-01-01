/**
 * 联机房间页窗口的 preload:只暴露窗口最小化/最大化/关闭,不暴露主应用的 vmpShell。
 * 房间窗口无边框(与主窗一致):把 ─ ✕ 注入页面顶栏,顶栏空白处可拖动、双击最大化/还原。
 * 页面加载失败或不是房间页(没有 .topbar)时显示兜底顶栏,避免无边框窗口关不掉。
 */
const { contextBridge, ipcRenderer } = require('electron');

const shell = {
  minimize: () => ipcRenderer.send('win:minimize'),
  toggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
  close: () => ipcRenderer.send('win:close'),
};

contextBridge.exposeInMainWorld('vmpPartyShell', shell);

const CSS = `
html.rekg-party-app .topbar { -webkit-app-region: drag; }
html.rekg-party-app .topbar button,
html.rekg-party-app .topbar input,
html.rekg-party-app .topbar a,
html.rekg-party-app .topbar select,
html.rekg-party-app .topbar textarea,
html.rekg-party-app .topbar [role="button"] { -webkit-app-region: no-drag; }
.rekg-win-controls { display: flex; align-items: center; gap: 2px; -webkit-app-region: no-drag; }
.rekg-win-btn {
  -webkit-app-region: no-drag;
  width: 30px; height: 28px; padding: 0; border: 0; border-radius: 999px;
  background: transparent; color: var(--text-2, #b6bec6);
  font: inherit; font-size: 14px; line-height: 1; cursor: pointer;
  display: flex; align-items: center; justify-content: center;
}
.rekg-win-btn:hover { background: rgba(255, 255, 255, .10); color: var(--ink, #e8ecef); }
.rekg-win-fallback {
  position: fixed; top: 0; left: 0; right: 0; height: 34px; z-index: 2147483647;
  display: flex; align-items: center; gap: 10px; padding: 0 12px;
  background: #0b0d11; color: #e8ecef; box-shadow: inset 0 1px 0 rgba(255, 255, 255, .10);
  font: 13px/1.2 "Microsoft YaHei", system-ui, sans-serif;
  -webkit-app-region: drag; user-select: none;
}
.rekg-win-title { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
html.rekg-party-fallback body { padding-top: 34px !important; }
`;

function makeControls() {
  const wrap = document.createElement('div');
  wrap.className = 'rekg-win-controls';
  const mk = (label, title, fn) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'rekg-win-btn';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.textContent = label;
    b.addEventListener('click', fn);
    return b;
  };
  wrap.append(mk('─', '最小化', shell.minimize), mk('✕', '关闭', shell.close));
  return wrap;
}

function boot() {
  const style = document.createElement('style');
  style.textContent = CSS;
  (document.head || document.documentElement).appendChild(style);
  document.documentElement.classList.add('rekg-party-app');

  const topbar = document.querySelector('.topbar');
  let dragHost;
  if (topbar) {
    (topbar.querySelector('.top-right') || topbar).appendChild(makeControls());
    dragHost = topbar;
  } else {
    const bar = document.createElement('div');
    bar.className = 'rekg-win-fallback';
    const title = document.createElement('span');
    title.className = 'rekg-win-title';
    title.textContent = document.title || 'RE:KG · 一起听';
    bar.append(title, makeControls());
    document.body.prepend(bar);
    document.documentElement.classList.add('rekg-party-fallback');
    dragHost = bar;
  }
  dragHost.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, input, a, select, textarea, [role="button"]')) return;
    shell.toggleMaximize();
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
else boot();
