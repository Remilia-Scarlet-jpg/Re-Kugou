/**
 * 三平台搜索路由(2026-12 扩展 QQ 音乐)。
 *
 * 规则(沿用 2026-11 双平台约定):
 * 1. 优先搜「主平台」——显式选择 > 最近登录 > 默认酷狗;
 * 2. 主平台结果必须过相关性校验(≥360 = 分词全覆盖),不达标视为「没有相关结果」;
 * 3. 依次尝试其余平台(按登录优先),仍不达标就把所有结果按相关度合并;
 * 4. 结果带 source 字段,UI 据此打来源角标。
 */
import * as api from './api.js';
import * as netease from './netease.js';
import * as qq from './qq.js';

const SOURCE_KEY = 'vmp.source.primary.v1';
const MIN_RELEVANT = 360; // 与 api.rankByRelevance 同口径:分词全覆盖及以上才算相关

export const SOURCES = ['kugou', 'netease', 'qq'];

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
  if (source === 'netease') return netease.hasNeteaseLogin();
  if (source === 'qq') return qq.hasQqLogin();
  return api.hasLogin();
}

/** 平台登录时间戳(用于「最近登录优先」) */
function loginTs(source) {
  try {
    if (source === 'netease') return Number(netease.getNeteaseLogin()?.ts) || 0;
    if (source === 'qq') return Number(qq.getQqLogin()?.ts) || 0;
    return Number(JSON.parse(localStorage.getItem('vmp.login.v1') || '{}')?.ts) || 0;
  } catch {
    return 0;
  }
}

/**
 * 主平台判定:显式选择 > 最近登录 > 默认酷狗。
 * 用户手动切过音源就尊重选择,直到再切。
 */
export function getPrimarySource() {
  try {
    const saved = localStorage.getItem(SOURCE_KEY);
    if (SOURCES.includes(saved)) return saved;
  } catch { /* 存储不可用走默认 */ }
  let best = 'kugou';
  let bestTs = 0;
  for (const s of SOURCES) {
    const ts = loginTs(s);
    if (ts > bestTs) {
      bestTs = ts;
      best = s;
    }
  }
  return best;
}

/** 手动指定主平台(null = 恢复自动) */
export function setPrimarySource(source) {
  try {
    if (SOURCES.includes(source)) localStorage.setItem(SOURCE_KEY, source);
    else localStorage.removeItem(SOURCE_KEY);
  } catch { /* 存储不可用不影响本次会话 */ }
}

/** 单平台搜索 */
async function searchOne(source, keywords) {
  let songs;
  if (source === 'netease') songs = await netease.searchNetease(keywords);
  else if (source === 'qq') songs = await qq.searchQq(keywords);
  else songs = await api.searchSongs(keywords);
  return songs.map((s) => ({ ...s, relevance: bestRelevance([s], keywords) }));
}

/** 跨平台去重(同名同歌手视为同一首;先到的优先 = 主平台优先) */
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
 * 若主平台相关结果达标,就直接返回;否则依次补搜其余平台并按相关度合并。
 * 兼容旧字段:secondary 仍返回「首个尝试的次平台」,新增 tried 记录全部尝试顺序。
 */
export async function searchAcrossPlatforms(keywords) {
  const primary = getPrimarySource();
  const rest = SOURCES.filter((s) => s !== primary);
  // 次平台顺序:已登录的排前面,同类按登录时间倒序
  rest.sort((a, b) => {
    const la = isSourceLoggedIn(a) ? 1 : 0;
    const lb = isSourceLoggedIn(b) ? 1 : 0;
    if (la !== lb) return lb - la;
    return loginTs(b) - loginTs(a);
  });
  const out = {
    songs: [],
    primary,
    secondary: rest[0],
    usedSecondary: false,
    fromFallback: false,
    tried: [primary],
    error: '',
  };

  let first = [];
  try {
    first = await searchOne(primary, keywords);
  } catch { /* 主平台不可用时仍尝试其它平台 */ }

  if (first.length && bestRelevance(first, keywords) >= MIN_RELEVANT) {
    out.songs = first;
    return out;
  }

  // 依次补搜,任何一家达标就可以停(保留已拿到的最好结果)
  let acc = [...first];
  let satisfied = false;
  for (const src of rest) {
    out.tried.push(src);
    out.usedSecondary = true;
    try {
      const got = await searchOne(src, keywords);
      if (got.length && bestRelevance(got, keywords) >= MIN_RELEVANT) satisfied = true;
      acc = dedupe([...acc, ...got]);
    } catch (e) {
      if (!out.error) out.error = String(e?.message || '搜索失败');
    }
    if (satisfied) break;
  }
  out.songs = acc.sort((a, b) => b.relevance - a.relevance);
  out.fromFallback = out.songs.length > 0 && out.songs.some((s) => s.source !== primary && s.relevance >= MIN_RELEVANT);
  return out;
}

/** 来源显示名 */
export function sourceLabel(source) {
  if (source === 'netease') return '网易云';
  if (source === 'qq') return 'QQ音乐';
  return '酷狗';
}
