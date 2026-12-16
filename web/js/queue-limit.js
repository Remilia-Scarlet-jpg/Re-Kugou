/**
 * 播放队列上限(用户可设置)。
 * 默认 = CONFIG.MAX_QUEUE_ITEMS(2026-12 先生定调:默认 5000 首)。
 * 持久化键 vmp.queuelimit.v1;注入式覆盖(max)仍走 CONFIG 与传入值取大者。
 * 只影响「新增入队」的拒绝阈值,不裁剪已有队列(2026-12 定调)。
 */
import { CONFIG } from './config.js';

export const QUEUE_LIMIT_KEY = 'vmp.queuelimit.v1';
export const QUEUE_LIMIT_DEFAULT = CONFIG.MAX_QUEUE_ITEMS;
export const QUEUE_LIMIT_MIN = 1;
export const QUEUE_LIMIT_MAX = 100000;

export function clampQueueLimit(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return QUEUE_LIMIT_DEFAULT;
  return Math.min(QUEUE_LIMIT_MAX, Math.max(QUEUE_LIMIT_MIN, Math.floor(v)));
}

/** 当前生效的队列上限(非法/损坏值回退默认) */
export function getQueueLimit() {
  try {
    const raw = localStorage.getItem(QUEUE_LIMIT_KEY);
    if (raw == null || raw === '') return QUEUE_LIMIT_DEFAULT;
    const d = JSON.parse(raw);
    const n = typeof d === 'object' && d !== null ? d.limit : d;
    return clampQueueLimit(n);
  } catch {
    return QUEUE_LIMIT_DEFAULT;
  }
}

/** 设置队列上限,返回钳制后实际生效的值并落盘 */
export function setQueueLimit(n) {
  const limit = clampQueueLimit(n);
  try {
    localStorage.setItem(QUEUE_LIMIT_KEY, JSON.stringify({ limit }));
  } catch { /* 存储不可用:内存值由调用方自持 */ }
  return limit;
}
