/**
 * 桌词位置预设(共享模块):内置九宫格 + 自定义预设的存取与坐标换算。
 * 使用方:
 *  - 小窗 desktop-lyrics-view.js(实际执行移动、保存"当前位置")
 *  - 主窗视觉面板 fx-panel.js(桌词组里的同一套按钮,经 BroadcastChannel 下发命令)
 * 坐标按「当前窗口所在屏幕的可用工作区」算,贴边留 POS_MARGIN;自定义预设按相对比例存。
 */
export const DL_POS_KEY = 'vmp.dlPosPresets.v1';
export const POS_MARGIN = 16; // 贴边位置与屏幕边缘的留白(DIP)
export const POS_MAX_CUSTOM = 8;
export const BUILTIN_POS = {
  'top-left': [0, 0], 'top-center': [0.5, 0], 'top-right': [1, 0],
  'middle-left': [0, 0.5], center: [0.5, 0.5], 'middle-right': [1, 0.5],
  'bottom-left': [0, 1], 'bottom-center': [0.5, 1], 'bottom-right': [1, 1],
};

export const clamp01 = (v) => Math.min(1, Math.max(0, Number(v) || 0));

/** 指针是否落在窗口边缘的系统「调整大小」热区(8px)。
 *  小窗恢复可调整大小后,拖动条在边缘不启动 JS 拖动,把这段让给系统 resize(2026-12-27)。 */
export const DL_RESIZE_EDGE = 8;
export function isWindowResizeEdge(clientX, clientY, innerW, innerH) {
  return clientX <= DL_RESIZE_EDGE || clientY <= DL_RESIZE_EDGE
    || clientX >= innerW - DL_RESIZE_EDGE || clientY >= innerH - DL_RESIZE_EDGE;
}

/** 当前窗口所在屏幕的可用工作区(Chromium:screen 跟随窗口所在显示器) */
export function workArea() {
  const s = window.screen;
  return {
    left: Number.isFinite(s.availLeft) ? s.availLeft : 0,
    top: Number.isFinite(s.availTop) ? s.availTop : 0,
    width: s.availWidth || s.width || 1920,
    height: s.availHeight || s.height || 1080,
  };
}

/** 分数位置 → 屏幕坐标(0/1 边贴边时留 POS_MARGIN,0.5 时为正中) */
export function posFromFraction(fx, fy) {
  const a = workArea();
  const w = window.outerWidth || 560;
  const h = window.outerHeight || 300;
  const spanX = Math.max(0, a.width - w);
  const spanY = Math.max(0, a.height - h);
  let x = a.left + Math.round(spanX * clamp01(fx));
  let y = a.top + Math.round(spanY * clamp01(fy));
  if (fx <= 0) x += POS_MARGIN; else if (fx >= 1) x -= POS_MARGIN;
  if (fy <= 0) y += POS_MARGIN; else if (fy >= 1) y -= POS_MARGIN;
  return { x, y };
}

/** 当前窗口坐标 → 分数位置(保存自定义预设用) */
export function currentFraction() {
  const a = workArea();
  const w = window.outerWidth || 560;
  const h = window.outerHeight || 300;
  return {
    fx: clamp01((window.screenX - a.left) / Math.max(1, a.width - w)),
    fy: clamp01((window.screenY - a.top) / Math.max(1, a.height - h)),
  };
}

export function loadCustomPos() {
  try {
    const arr = JSON.parse(localStorage.getItem(DL_POS_KEY) || '[]');
    if (!Array.isArray(arr)) return [];
    return arr.filter((p) => p && typeof p.name === 'string'
      && Number.isFinite(Number(p.fx)) && Number.isFinite(Number(p.fy)))
      .slice(0, POS_MAX_CUSTOM)
      .map((p) => ({ name: p.name.slice(0, 12), fx: clamp01(p.fx), fy: clamp01(p.fy) }));
  } catch { return []; }
}

export function saveCustomPos(list) {
  try { localStorage.setItem(DL_POS_KEY, JSON.stringify(list.slice(0, POS_MAX_CUSTOM))); } catch { /* 忽略 */ }
}
