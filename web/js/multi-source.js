/**
 * 双平台搜索路由(2026-11 用户约定):
 * 1. 优先搜「主平台」——已登录的平台优先;双平台都登录时默认最近登录的那个;
 * 2. 主平台结果必须通过相关性校验(歌名/歌手命中),不达标视为「没有相关结果」;
 * 3. 不达标再到另一平台搜;另一平台未登录时就是匿名搜索(代理不带登录 cookie);
 * 4. 返回结果带 source 字段,UI 据此打来源标记。
 */
import * as api from './api.js';
import * as netease from './netease.js';

const SOURCE_KEY = 'vmp.source.primary.v1';
const MIN_RELEVANT = 360; // 与 api.rankByRelevance 同口径:分词全覆盖及以上才算相关

/** 归一化:全角转半角、小写、去空白与标点(与 api.js 内 rankByRelevance 同款) */
function normKey(s) {
  return String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s"'“”‘’()[\]【】<>《》,、。.!！?？:：;；\-—_/\\|·]/g, '');
}

/** 相关性最高分:精确 1000 / 前缀 820 / 包含 640 / 歌手 520 / 分词全覆盖 360 / 部分 140 */
export function bestRelevance(songs, keywords) {
  const q = normKey(keywords);
  if (!q) return 0;
  const tokens = String(keywords || '')
    .toLowerCase()
    .split(/\s+/)
    .map(normKey)
    .filter(Boolean);
  let best = 0;
  for (const s of songs) {
    const name = normKey(s.name);
    const artists = normKey(s.artists);
    let sc = 0;
    if (name === q) sc = 1000;
    else if (name.startsWith(q)) sc = 820;
    else if (name.includes(q)) sc = 640;
    else if (artists.includes(q)) sc = 520;
    else if (tokens.length > 1 && tokens.every((t) => name.includes(t) || artists.includes(t))) sc = 360;
    else if (tokens.some((t) => name.includes(t) || artists.includes(t))) sc = 140;
    if (sc > best) best = sc;
  }
  return best;
}

/** 平台登录态 */
export function isSourceLoggedIn(source) {
  return source === 'netease' ? netease.hasNeteaseLogin() : api.hasLogin();
}

/**
 * 主平台判定:显式选择 > 双登录时最近登录 > 唯一登录 > 默认酷狗。
 * 用户手动切过音源就尊重选择,直到再切。
 */
export function getPrimarySource() {
  try {
    const saved = localStorage.getItem(SOURCE_KEY);
    if (saved === 'kugou' || saved === 'netease') return saved;
  } catch { /* 存储不可用走默认 */ }
  let kgTs = 0;
  try {
    kgTs = Number(JSON.parse(localStorage.getItem('vmp.login.v1') || '{}')?.ts) || 0;
  } catch { /* 无酷狗登录 */ }
  const ne = netease.getNeteaseLogin();
  const neTs = Number(ne?.ts) || 0;
  if (ne && (!kgTs || neTs > kgTs)) return 'netease';
  return 'kugou';
}

/** 手动指定主平台(null = 恢复自动) */
export function setPrimarySource(source) {
  try {
    if (source === 'kugou' || source === 'netease') localStorage.setItem(SOURCE_KEY, source);
    else localStorage.removeItem(SOURCE_KEY);
  } catch { /* 存储不可用不影响本次会话 */ }
}

/** 单平台搜索 */
async function searchOne(source, keywords) {
  if (source === 'netease') {
    const songs = await netease.searchNetease(keywords);
    return songs.map((s) => ({ ...s, relevance: bestRelevance([s], keywords) }));
  }
  const songs = await api.searchSongs(keywords);
  return songs.map((s) => ({ ...s, relevance: bestRelevance([s], keywords) }));
}

/** 跨平台去重(同名同歌手视为同一首;主平台结果优先) */
function dedupe(songs) {
  const seen = new Set();
  const out = [];
  for (const s of songs) {
    const k = `${normKey(s.name)}|${normKey(String(s.artists).split('、')[0])}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out;
}

/**
 * 跨平台搜索 → {songs, primary, secondary, usedSecondary, fromFallback, error}。
 * 主平台相关结果达标时直接返回;否则去另一平台补搜并按相关度合并排序。
 */
export async function searchAcrossPlatforms(keywords) {
  const primary = getPrimarySource();
  const secondary = primary === 'netease' ? 'kugou' : 'netease';
  const out = { songs: [], primary, secondary, usedSecondary: false, fromFallback: false, error: '' };

  let first = [];
  try {
    first = await searchOne(primary, keywords);
  } catch { /* 主平台不可用时仍尝试次平台 */ }

  const firstOk = first.length && bestRelevance(first, keywords) >= MIN_RELEVANT;
  if (firstOk) {
    out.songs = first;
    return out;
  }

  let second = [];
  try {
    second = await searchOne(secondary, keywords);
  } catch (e) {
    out.error = String(e?.message || '搜索失败');
  }
  out.usedSecondary = true;
  // 主平台有弱相关结果也保留在前;次平台结果补在后面,统一按相关度稳定排序
  out.songs = dedupe([...first, ...second]).sort((a, b) => b.relevance - a.relevance);
  out.fromFallback = out.songs.length > 0 && second.some((s) => s.relevance >= MIN_RELEVANT);
  return out;
}

/** 来源显示名 */
export function sourceLabel(source) {
  return source === 'netease' ? '网易云' : '酷狗';
}
