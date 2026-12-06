/**
 * QQ 音乐客户端(2026-12 第三数据源)。
 *
 * 与 netease.js 同构:所有请求经本地 3001 代理 /api/qq/*,登录 cookie 由服务端持有
 * (%APPDATA%\REKG\qq-cookie.json),前端只拿公开数据与登录状态。
 *
 * 与网易云的三个实质差异(实测,勿当成 bug):
 *   1) **付费曲匿名无链**:网易云给 45s 试听片段(freeTrialInfo),QQ 直接 purl 为空
 *      (result=104003)。所以这里用 pay.payplay 预判,别等取链失败才提示。
 *   2) **歌词无译文**:QQ 的 /lyric 恒返回 trans='' (实测 Shape of You/Dynamite/Lemon/Hello
 *      四首外文歌全 0B),外文歌只能走已有的 AI 翻译链路。
 *   3) **播放地址必须用 strMediaMid 拼**:付费曲的 media_mid ≠ songmid,用 songmid 拼会 404。
 *      搜索接口直接给 strMediaMid,详情接口给 file.media_mid。
 */
const BASE = '/api/qq';
const LOGIN_KEY = 'vmp.login.qq.v1';

/** 通用请求:d.ok=false 时抛错;带 timestamp 破上游缓存(服务端已排除,双保险) */
async function call(path, params = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  }
  const res = await fetch(`${BASE}/${path}${qs.size ? '?' + qs : ''}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const d = await res.json();
  if (!d.ok) throw new Error(d.error || 'QQ 音乐服务暂不可用');
  // 上游 qq-api 用 result 表达成败:100 成功,301 未登录,400/500 出错
  const up = d.data;
  if (up && typeof up === 'object' && 'result' in up && Number(up.result) !== 100) {
    const err = new Error(up.errMsg || `QQ 音乐接口返回 ${up.result}`);
    err.code = Number(up.result);
    throw err;
  }
  return up;
}

/** 封面:QQ 用专辑 mid 拼 y.gtimg.cn 固定路径(实测 300x300 / 500x500 均 200) */
export function qqCover(albumMid, size = 500) {
  if (!albumMid) return '';
  return `https://y.gtimg.cn/music/photo_new/T002R${size}x${size}M000${albumMid}.jpg`;
}

/**
 * QQ 搜索条目 → 统一 Song。
 * 字段来源:歌曲搜索列表(songname/songmid/strMediaMid/albummid/albumname/singer/interval/pay)。
 */
export function mapQqSong(s) {
  if (!s || (!s.songmid && !s.mid)) return null;
  const mid = s.songmid || s.mid;
  return {
    source: 'qq',
    id: mid,               // QQ 用 songmid 当主键(字符串)
    hash: '',
    mediaMid: s.strMediaMid || s.media_mid || mid, // 取链必需
    name: s.songname || s.name || '未知歌曲',
    artists: (s.singer || []).map((x) => x?.name).filter(Boolean).join('、') || '未知歌手',
    img: qqCover(s.albummid),
    duration: s.interval || undefined, // 秒
    album: s.albumname || '',
    // 付费标记:payplay=1 表示需要绿钻/购买才能播;0 可匿名播
    payplay: Number(s.pay?.payplay ?? 0),
    size320: Number(s.size320 || 0),
  };
}

/** 歌曲搜索 → Song[](QQ 返回的相关性已不错,再按统一规则重排) */
export async function searchQq(keywords, limit = 30) {
  const d = await call('search', { key: keywords, pageSize: limit, t: 0, timestamp: Date.now() });
  const list = d?.data?.list || [];
  return list.map(mapQqSong).filter(Boolean);
}

/**
 * 播放地址 → {urls, payplay, br, needsVip}。
 * purl 为空时按 payplay 判定:1 → 需要 VIP;0 → 上游真出问题了(不猜)。
 */
export async function resolveQqUrl(song) {
  const mid = song?.id || '';
  const mediaMid = song?.mediaMid || mid;
  if (!mid) return { urls: [], needsVip: false, payplay: 0 };
  // 优先 320,失败回退 128(免费曲常只有 128)
  const tries = [];
  if (Number(song.size320) > 0) tries.push('320');
  tries.push('128');
  for (const type of tries) {
    try {
      const d = await call('song/url', { id: mid, mediaId: mediaMid, type, timestamp: Date.now() });
      const url = d?.data;
      if (typeof url === 'string' && /^https?:/i.test(url)) {
        return { urls: [url], payplay: Number(song.payplay || 0), br: type === '320' ? 320 : 128, needsVip: false };
      }
    } catch { /* 换下一个码率 */ }
  }
  // 无链:payplay=1 才是 VIP 墙,否则当作上游异常
  return { urls: [], needsVip: Number(song.payplay || 0) === 1, payplay: Number(song.payplay || 0) };
}

/** 歌词 → {lyric, trans};QQ 的 trans 实测恒空,保留字段供未来兼容 */
export async function getQqLyric(songmid) {
  const d = await call('lyric', { songmid, timestamp: Date.now() });
  return { lyric: d?.data?.lyric || '', trans: d?.data?.trans || '' };
}

// ---------- 歌单 ----------

/** 防御上限:超过部分截断(避免异常数据拉爆内存) */
const PLAYLIST_MAX_TRACKS = 20000;

/**
 * QQ 歌单 → {id, name, cover, creator, trackCount, songs, truncated}。
 * 实测 qq-api 的 /songlist 一次就回全量(451 首歌单 274ms 全取到,上游不截断),
 * 所以**不做翻页** —— 它的路由本身也不透传 song_begin/song_num(传了也没用)。
 */
export async function getQqPlaylist(id, onProgress) {
  const d = await call('songlist', { id, timestamp: Date.now() });
  const data = d?.data;
  if (!data || !data.disstid) throw new Error('歌单不存在或已失效');
  const meta = {
    id: String(data.disstid || id),
    name: data.dissname || 'QQ 音乐歌单',
    cover: data.logo || '',
    creator: data.nickname || data.nick || '',
    trackCount: Number(data.songnum || data.total_song_num || 0),
  };
  const songs = [];
  const seen = new Set();
  for (const raw of data.songlist || []) {
    const s = mapQqSong(raw);
    if (!s || seen.has(s.id)) continue;
    seen.add(s.id);
    if (!s.img && raw.albummid) s.img = qqCover(raw.albummid);
    songs.push(s);
    if (songs.length >= PLAYLIST_MAX_TRACKS) break;
  }
  if (onProgress) onProgress({ fetched: songs.length, total: meta.trackCount || songs.length });
  return { ...meta, songs, truncated: (meta.trackCount || 0) > songs.length };
}

// ---------- 登录 ----------

/** 二维码(服务端自建:ptqrshow → data URL);两次调用语义:qr 取图,check 轮询 */
export async function getQqQr() {
  const r = await fetch('/api/qq-login/qr', { method: 'POST' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const d = await r.json();
  if (!d.ok) throw new Error(d.error || '二维码获取失败');
  return { img: d.img || '' };
}

/** 扫码状态:0 成功 / 66 未扫 / 67 已扫待确认 / 65 失效(与 QQ 原生 ptuiCB 码一致) */
export async function checkQqQr() {
  const r = await fetch('/api/qq-login/check', { method: 'POST' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/** 服务端登录态 → {loggedIn, uin} */
export async function getQqStatus() {
  try {
    const r = await fetch('/api/qq-status');
    if (!r.ok) return { loggedIn: false, uin: '' };
    return await r.json();
  } catch {
    return { loggedIn: false, uin: '' };
  }
}

/** 拉账号资料并落 localStorage(昵称/头像/绿钻);上游不可用保留本地标记 */
export async function refreshQqLogin() {
  try {
    const st = await getQqStatus();
    if (!st?.loggedIn) {
      localStorage.removeItem(LOGIN_KEY);
      return null;
    }
    // QQ 的账号资料接口要登录 cookie,失败就用 UIN 兜底显示
    let nickname = 'QQ 用户';
    let avatar = '';
    let vipName = '';
    try {
      const d = await call('user/detail', { id: st.uin, timestamp: Date.now() });
      const v = d?.data?.creator || d?.data?.userinfo || d?.data?.data || {};
      nickname = v.nickname || v.nick || nickname;
      avatar = v.headpic || v.avatar || '';
    } catch { /* 资料拿不到不影响登录态 */ }
    const info = { uin: st.uin, nickname, avatar, vipName, ts: Date.now() };
    localStorage.setItem(LOGIN_KEY, JSON.stringify(info));
    return info;
  } catch {
    return getQqLogin();
  }
}

export function getQqLogin() {
  try {
    return JSON.parse(localStorage.getItem(LOGIN_KEY) || 'null');
  } catch {
    return null;
  }
}

export function hasQqLogin() {
  return !!getQqLogin()?.uin;
}

/** 退出:服务端清 cookie 文件 + 本地清标记 */
export async function logoutQq() {
  try {
    await fetch('/api/qq-login/logout', { method: 'POST' });
  } catch { /* 上游失败也清本地 */ }
  localStorage.removeItem(LOGIN_KEY);
}
