/**
 * 场景壁纸渲染宿主(index.html 的 #wallpaper-layer 里以 iframe 嵌入的独立文档)
 *
 * 为什么是独立文档:WebWallGL 要独占一个 WebGL 上下文,放进主页面会与 three.js 视觉器
 * 抢上下文;iframe 天然隔离,也保证「切回图片/视频壁纸」时整块上下文一起回收。
 *
 * URL 参数:
 *   token  项目目录 token(server.js /api/we/inventory 返回的 item.token)
 *   src    主文件相对路径(如 scene.pkg / scene.json)
 *   fit    cover|contain|stretch(默认 cover)
 *   fps    30|60(默认 60;GPU 吃紧时主页面会降下发 30)
 *   muted  1 = 静音(默认),0 = 出一个可调音量
 *
 * 控制面 window.__wp(主页面同源直接访问 iframe.contentWindow.__wp):
 *   state() → { phase:'loading|live|error', error, fps, paused }
 *   pause() / resume() / setVolume(v) / setFit(fit) / capture(maxWidth) / destroy()
 */
const params = new URLSearchParams(location.search);
const TOKEN = params.get('token') || '';
const SRC = params.get('src') || '';
const FITS = new Set(['cover', 'contain', 'stretch']);
const fitOf = (v) => (FITS.has(v) ? v : 'cover');

const host = document.getElementById('wp');
const state = { phase: 'loading', error: '', fps: 0, paused: false };

function showError(message) {
  state.phase = 'error';
  state.error = String(message || '场景壁纸加载失败');
  if (!host) return;
  host.innerHTML = '';
  host.style.background = '#08090b';
  window.__wpState = state;
}

if (!window.WebWallGL) {
  showError('WebWallGL 引擎未加载');
} else if (!TOKEN || !SRC) {
  showError('缺少 token / src 参数');
} else {
  const { createScene, httpSource } = window.WebWallGL;
  // httpSource 的 baseUrl 是**项目目录**而不是文件:引擎自己会请求 <dir>/project.json,
  // 再按 project.json 的 file 字段拉 scene.pkg(scene 的 src 只用于诊断文案)。
  const dirUrl = `/api/we/files/${encodeURIComponent(TOKEN)}/`;
  let volume = params.get('muted') === '0' ? 1 : 0;

  const inst = createScene(host, {
    fit: fitOf(params.get('fit')),
    fps: Number(params.get('fps')) || 60,
    volume,
    onDiagnostic: (msg) => {
      // 引擎诊断只记最近一条,主页面按需展示(不写控制台,避免噪声)
      if (state.phase !== 'error') state.error = String(msg || '').slice(0, 300);
    },
  });

  inst.on?.('error', (err) => {
    if (state.phase === 'live') showError(err?.message || err);
  });

  inst.load(httpSource(dirUrl))
    .then(() => {
      state.phase = 'live';
      state.error = '';
      inst.setVolume(volume);
      // 背景色跟进:首帧出来前 iframe 透出的底色不该是纯黑
      const walk = (node) => {
        if (!node || !node.children) return;
        for (const el of node.querySelectorAll('canvas')) el.style.background = 'transparent';
      };
      try { walk(host); } catch { /* 忽略 */ }
    })
    .catch((err) => showError(err?.message || err));

  window.__wp = {
    state: () => ({ ...state, fps: Math.round(Number(inst.stats?.fps) || 0) }),
    pause() {
      try { inst.pause(); state.paused = true; } catch { /* 未就绪 */ }
    },
    resume() {
      try { inst.resume(); state.paused = false; } catch { /* 未就绪 */ }
    },
    setVolume(v) {
      volume = Math.max(0, Math.min(1, Number(v) || 0));
      try { inst.setVolume(volume); } catch { /* 未就绪 */ }
    },
    setFit(fit) {
      try { inst.setFit(fitOf(fit)); } catch { /* 未就绪 */ }
    },
    /** 测试用:抓第一帧做非空白判定(canvas 被跨源污染时返回 null) */
    capture(maxWidth) {
      const canvas = host.querySelector('canvas');
      if (!canvas || !canvas.width) return null;
      try {
        const limit = Number(maxWidth) || 0;
        if (!limit || canvas.width <= limit) return canvas.toDataURL('image/jpeg', 0.8);
        const off = document.createElement('canvas');
        off.width = limit;
        off.height = Math.max(1, Math.round(canvas.height * (limit / canvas.width)));
        off.getContext('2d').drawImage(canvas, 0, 0, off.width, off.height);
        return off.toDataURL('image/jpeg', 0.8);
      } catch {
        return null;
      }
    },
    destroy() {
      try { inst.destroy(); } catch { /* 已释放 */ }
    },
  };
  window.__wpState = state;
}

window.addEventListener('pagehide', () => {
  try { window.__wp?.destroy(); } catch { /* 忽略 */ }
});
