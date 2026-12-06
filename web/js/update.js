/**
 * 检查更新:只提示 + 提供下载页入口,不下载、不自动安装(先生 2026-12-06 定调)。
 *
 * 数据来自本地服务的 /api/update-check(由 Node 侧代问 GitHub Releases):
 * 页面不直连 GitHub —— 安装版 CSP 只放行本机 3000/3001,直连还会被网络/代理影响。
 */

/** v1.2.3 → [1,2,3];非数字段按 0 处理(1.2.3-beta → [1,2,3]) */
function versionParts(v) {
  return String(v || '')
    .trim()
    .replace(/^v/i, '')
    .split('.')
    .map((s) => {
      const m = /^\d+/.exec(s);
      return m ? Number(m[0]) : 0;
    });
}

/** a>b → 1,a<b → -1,相等 → 0。分段按数值比(1.2.10 > 1.2.9,字符串比会反) */
export function compareVersions(a, b) {
  const pa = versionParts(a);
  const pb = versionParts(b);
  const n = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < n; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** 取检查结果;服务端 10 分钟缓存,refresh=true 强制重查 */
export async function fetchUpdateInfo({ refresh = false } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch(`/api/update-check${refresh ? '?refresh=1' : ''}`, {
      cache: 'no-store',
      signal: ctl.signal,
    });
    if (!r.ok) return { ok: false, error: `本地服务返回 ${r.status}` };
    return await r.json();
  } catch (e) {
    return { ok: false, error: e?.name === 'AbortError' ? '请求超时' : '本地服务无响应' };
  } finally {
    clearTimeout(timer);
  }
}
