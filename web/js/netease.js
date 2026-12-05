/**
 * 网易云音乐客户端(2026-11 双平台接入)。
 * 全部请求经本地 3001 代理 /api/netease/* —— 代理在服务端持有 MUSIC_U 登录 cookie,
 * 前端只拿公开数据与登录状态(凭据永不进页面,详见 server.js 网易云代理注释)。
 * 返回的歌曲统一成与酷狗一致的 Song 形状,并带 source:'netease'。
 */
const BASE = '/api/netease';
const LOGIN_KEY = 'vmp.login.netease.v1';

/** 通用请求:自动带 timestamp 破上游 2 分钟响应缓存;d.ok=false 时抛错 */
async function call(path, params = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  }
  const res = await fetch(`${BASE}/${path}${qs.size ? '?' + qs : ''}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const d = await res.json();
  if (!d.ok) throw new Error(d.error || '网易云服务暂不可用');
  return d.data;
}

/** 网易云歌曲 → 统一 Song(source/id/name/artists/img/duration/fee/album) */
export function mapNeteaseSong(s) {
  if (!s || s.id == null) return null;
  const ar = s.ar || s.artists || [];
  const al = s.al || s.album || {};
  return {
    source: 'netease',
    id: s.id,
    hash: '',
    name: s.name || '未知歌曲',
    artists: ar.map((a) => a?.name).filter(Boolean).join('、') || '未知歌手',
    img: al.picUrl || al.img1v1Url || '',
    duration: s.dt ? Math.round(s.dt / 1000) : s.duration ? Math.round(s.duration / 1000) : undefined,
    fee: s.fee,
    album: al.name || '',
  };
}

/** 歌曲搜索 → Song[]。
 * ⚠️ 网易云 /search(type=1) 返回的曲目**不带 al 字段**(封面/专辑全空,实测 2026-11-21),
 * 直接映射会全是占位图 → 批量 /song/detail 按 id 补封面/专辑/时长;补全失败不阻塞搜索。 */
export async function searchNetease(keywords, limit = 30) {
  const d = await call('search', { keywords, type: 1, limit });
  const songs = (d?.result?.songs || []).map(mapNeteaseSong).filter(Boolean);
  if (songs.some((s) => !s.img || !s.album)) {
    try {
      const ids = songs.map((s) => s.id).join(',');
      const dd = await call('song/detail', { ids, timestamp: Date.now() });
      const byId = new Map((dd?.songs || []).map((x) => [x.id, mapNeteaseSong(x)]));
      for (const s of songs) {
        const full = byId.get(s.id);
        if (!full) continue;
        if (!s.img) s.img = full.img;
        if (!s.album) s.album = full.album;
        if (!s.duration) s.duration = full.duration;
      }
    } catch { /* 封面补全失败:保持占位图,不影响播放 */ }
  }
  return songs;
}

/**
 * 播放地址 → {urls, freeTrial, br, size}。
 * freeTrial 非空(VIP 曲的试听片段,通常 end=45s)表示当前身份无完整播放权限,
 * 最终是否可播由 player/api 层按「是否 VIP 登录」判定,不在曲目列表阶段猜。
 */
export async function resolveNeteaseUrl(id, level = 'exhigh') {
  const d = await call('song/url', { id, level, timestamp: Date.now() });
  const u = d?.data?.[0];
  if (!u || !u.url) return { urls: [], freeTrial: null, br: 0, size: 0, fee: u?.fee };
  return { urls: [u.url], freeTrial: u.freeTrialInfo || null, br: u.br || 0, size: u.size || 0, fee: u.fee };
}

/** 歌曲详情(封面/时长补全) → Song | null */
export async function getNeteaseDetail(id) {
  const d = await call('song/detail', { ids: id, timestamp: Date.now() });
  return mapNeteaseSong(d?.songs?.[0]) || null;
}

// ---------- 歌单(2026-12 接入「我的歌单」) ----------

/** 单次取曲批量:实测匿名 /song/detail 500 与 1000 均正常,取 500 留响应时间余量 */
const PLAYLIST_BATCH = 500;
/** 防御上限:网易云单歌单理论上限 2 万首,超过部分截断(避免异常数据拉爆内存) */
const PLAYLIST_MAX_TRACKS = 20000;

/**
 * 网易云歌单 → {id, name, cover, creator, trackCount, songs, truncated, mode}。
 * 取数策略(2026-12 先生定调):
 *   - 已登录 → /playlist/track/all 分页(limit/offset)循环取全量;
 *   - 未登录 → 匿名限流口径:/playlist/detail 的 trackIds + /song/detail 分批补全,
 *     上游能给多少取多少(实测匿名 trackIds 与 song/detail 均无 1000 首截断)。
 * 两种通道都按 total 收敛,truncated=true 表示撞到防御上限。
 * onProgress({fetched, total}) 供调用方显示进度(超长歌单可达数十秒)。
 */
export async function getNeteasePlaylist(id, onProgress) {
  const d = await call('playlist/detail', { id, timestamp: Date.now() });
  const pl = d?.playlist;
  if (!pl || pl.id == null) throw new Error('歌单不存在或已失效');
  const meta = {
    id: pl.id,
    name: pl.name || '网易云歌单',
    cover: pl.coverImgUrl || pl.picUrl || '',
    creator: pl.creator?.nickname || '',
    trackCount: Number(pl.trackCount || 0),
  };
  const total = Math.min(meta.trackCount || 0, PLAYLIST_MAX_TRACKS);
  const songs = [];
  const seen = new Set();
  const add = (list) => {
    for (const raw of list || []) {
      const s = mapNeteaseSong(raw);
      if (!s || s.id == null || seen.has(s.id)) continue;
      seen.add(s.id);
      songs.push(s);
    }
  };
  // 详情接口顺带带回前 1000 首完整对象,先收下(两条通道都能省掉一批请求)
  add(pl.tracks);
  const loggedIn = hasNeteaseLogin();
  const report = () => onProgress && onProgress({ fetched: songs.length, total: total || songs.length });
  if (loggedIn) {
    let offset = 0;
    while (offset < total) {
      const page = await call('playlist/track/all', {
        id,
        limit: PLAYLIST_BATCH,
        offset,
        timestamp: Date.now(),
      });
      const list = page?.songs || [];
      if (!list.length) break;
      const before = songs.length;
      add(list);
      offset += list.length;
      report();
      if (list.length < PLAYLIST_BATCH || songs.length === before) break;
    }
  } else {
    const ids = (pl.trackIds || []).map((x) => x?.id).filter((x) => x != null).slice(0, total);
    // detail 已带回的曲目不必重复请求
    const missing = ids.filter((x) => !seen.has(x));
    for (let i = 0; i < missing.length; i += PLAYLIST_BATCH) {
      const part = missing.slice(i, i + PLAYLIST_BATCH);
      const dd = await call('song/detail', { ids: part.join(','), timestamp: Date.now() });
      add(dd?.songs);
      report();
    }
  }
  report();
  return { ...meta, songs, truncated: (meta.trackCount || 0) > PLAYLIST_MAX_TRACKS, mode: loggedIn ? 'full' : 'anon' };
}

/** 歌词 → {lyric, tlyric}(tlyric 是官方译文,可能为空) */
export async function getNeteaseLyric(id) {
  const d = await call('lyric', { id, timestamp: Date.now() });
  return { lyric: d?.lrc?.lyric || '', tlyric: d?.tlyric?.lyric || '' };
}

// ---------- 登录 ----------

/** 二维码:取 key + 生成 base64 图(两步,上游接口如此) */
export async function getNeteaseQr() {
  const d = await call('login/qr/key', { timestamp: Date.now() });
  const key = d?.data?.unikey || '';
  if (!key) return { key: '', img: '' };
  const c = await call('login/qr/create', { key, qrimg: true, timestamp: Date.now() });
  return { key, img: c?.data?.qrimg || '' };
}

/** 扫码状态:800 过期 / 801 等待扫码 / 802 已扫码待确认 / 803 成功(cookie 已在服务端) */
export async function checkNeteaseQr(key) {
  const d = await call('login/qr/check', { key, timestamp: Date.now() });
  return Number(d?.code ?? 801);
}

/** 拉登录资料并落 localStorage(昵称/头像/VIP);未登录或上游失败返回 null 并清本地标记 */
export async function refreshNeteaseLogin() {
  try {
    const d = await call('login/status', { timestamp: Date.now() });
    const profile = d?.data?.profile;
    if (profile?.userId) {
      const info = {
        userId: profile.userId,
        nickname: profile.nickname || '网易云用户',
        avatar: profile.avatarUrl || '',
        vipType: profile.vipType || 0,
        vipLevel: profile.vipRights?.redVipLevel ?? 0,
        vipName: profile.vipRights?.redVipLevel > 0 ? '黑胶VIP' : profile.vipType > 0 ? '音乐包' : '',
        ts: Date.now(),
      };
      localStorage.setItem(LOGIN_KEY, JSON.stringify(info));
      return info;
    }
  } catch {
    // 上游暂不可用(服务未启动/网络抖动):保留本地标记,不当作已退出
    return getNeteaseLogin();
  }
  localStorage.removeItem(LOGIN_KEY);
  return null;
}

/** 本地登录标记(仅 UI 判定用;真实凭据在服务端 cookie 文件) */
export function getNeteaseLogin() {
  try {
    return JSON.parse(localStorage.getItem(LOGIN_KEY) || 'null');
  } catch {
    return null;
  }
}

export function hasNeteaseLogin() {
  return !!getNeteaseLogin()?.userId;
}

/** 是否 VIP(音乐包 vipType 10 / 黑胶 vipType 11,>0 即视为有 VIP 权益) */
export function isNeteaseVip(info = getNeteaseLogin()) {
  return !!info && Number(info.vipType) > 0;
}

/** 退出登录:服务端转发 /logout 清 cookie 文件,本地清标记 */
export async function logoutNetease() {
  try {
    await call('logout', { timestamp: Date.now() });
  } catch { /* 上游失败也清本地 */ }
  localStorage.removeItem(LOGIN_KEY);
}
