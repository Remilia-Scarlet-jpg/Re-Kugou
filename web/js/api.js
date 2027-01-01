/**
 * 酷狗 API 客户端(app_win.exe,:3000)+ 各数据源字段归一化。
 * 所有函数 async,失败抛错(由调用方转 toast)。
 */
import { CONFIG } from './config.js';
import * as netease from './netease.js';
import * as qq from './qq.js';

async function getJson(path, params = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  }
  const url = `${CONFIG.API_BASE}${path}${qs.size ? '?' + qs : ''}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** 多个来源的作者数组 → "周杰伦、方文山";元素可能是 {author_name|name} 或纯字符串 */
function joinArtists(authors, fallback) {
  const joined = (Array.isArray(authors) ? authors : [])
    .map((a) => (typeof a === 'string' ? a : a?.author_name || a?.name || ''))
    .filter(Boolean)
    .join('、');
  return joined || fallback || '未知歌手';
}

/** 统一歌曲结构:{source,hash,name,artists,img,duration};
 *  albumId/mixsongid 仅酷狗需要(加进歌单时 /playlist/tracks/add 要求带全,
 *  缺了上游可能回参数错误,见 2026-12-11 自己歌单加歌)。
 *  网易云曲目由 netease.js 产出 */
function normSong(raw) {
  return {
    source: raw.source || 'kugou',
    hash: raw.hash || '',
    name: raw.name || '未知歌曲',
    artists: raw.artists || '未知歌手',
    img: raw.img || '',
    duration: raw.duration,
    albumId: raw.albumId || '',
    mixsongid: raw.mixsongid || '',
  };
}

// ---------- 发现 ----------

/** 每日推荐 → Song[](time_length 新版为秒、旧版为毫秒,按量级兼容);
 * credentials 带 cookie:登录用户 userid 生效 → 个性化推荐;未登录 userid=0 → 通用推荐 30 首/天 */
export async function getRecommendSongs() {
  const d = await getJsonCred('/recommend/songs', { timestamp: Date.now() }); // timestamp 破 2 分钟缓存
  const list = d?.data?.song_list || [];
  return list.map((s) =>
    normSong({
      hash: s.hash,
      name: s.songname,
      artists: joinArtists(s.singerinfo, s.author_name),
      img: s.sizable_cover,
      duration: s.time_length
        ? s.time_length >= 1000
          ? Math.round(s.time_length / 1000)
          : s.time_length
        : undefined,
    })
  );
}

/** 榜单列表 → [{rankid,rankname,img}] */
export async function getRankLists() {
  const d = await getJson('/rank/list');
  return (d?.data?.info || []).map((r) => ({
    rankid: r.rankid,
    rankname: r.rankname || '未知榜单',
    img: r.banner_9 || r.img || r.custom_logo || '',
  }));
}

/** 榜单歌曲 → Song[]
 * lite 形状:audio_info 为对象(hash_128/hash)、时长在 deprecated.duration(毫秒);
 * 标准版 audio_info 为 hash 字符串,同样兼容 */
export async function getRankSongs(rankid, bannerImg = '') {
  const d = await getJson('/rank/audio', { rankid });
  const list = d?.data?.songlist || [];
  return list.map((s) => {
    const ai = s.audio_info;
    const hash =
      typeof ai === 'string'
        ? ai
        : ai?.hash_128 || ai?.hash || s.deprecated?.hash || s.trans_param?.ogg_128_hash || '';
    const ms = s.timelength || s.deprecated?.duration || (typeof ai === 'object' ? ai?.duration_128 : undefined);
    const hash320 = typeof ai === 'object' ? ai?.hash_320 || s.trans_param?.ogg_320_hash || '' : s.trans_param?.ogg_320_hash || '';
    return normSong({
      hash,
      hash320,
      name: s.songname,
      artists: joinArtists(s.authors, s.author_name),
      img: bannerImg,
      duration: ms ? Math.round(ms / 1000) : undefined,
    });
  });
}

// ---------- 专辑 ----------

/** 专辑搜索 → [{albumid,albumname,singer,img,intro}] */
export async function searchAlbums(keywords) {
  const d = await getJson('/search', { keywords, type: 'album', pagesize: 24 });
  return (d?.data?.lists || []).map((a) => ({
    albumid: a.albumid,
    albumname: a.albumname || '未知专辑',
    singer: a.singer || a.author_name || '未知歌手',
    img: a.img || '',
    intro: a.intro || '',
  }));
}

/** 专辑歌曲 → Song[](album_info 新版为字符串 URL、旧版为 {cover} 对象,兼容) */
export async function getAlbumSongs(albumid) {
  const d = await getJson('/album/songs', { id: albumid });
  return (d?.data?.songs || []).map((s) =>
    normSong({
      hash: s.audio_info?.hash,
      hash320: s.audio_info?.hash_320 || s.trans_param?.ogg_320_hash || '',
      name: s.base?.audio_name,
      artists: joinArtists(s.authors, s.base?.author_name),
      img: typeof s.album_info === 'string' ? s.album_info : s.album_info?.cover || '',
      duration: s.audio_info?.duration ? Math.round(s.audio_info.duration / 1000) : undefined,
    })
  );
}

// ---------- 歌曲 ----------

/** 归一化:全角转半角、小写、去空白与标点 —— 相关性打分用 */
function normKey(s) {
  return String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s"'“”‘’()[\]【】<>《》,、。.!！?？:：;；\-—_/\\|·]/g, '');
}

/** 词曲检索(v1/search/lyric)条目 → Song */
function mapLyricChannel(p) {
  return normSong({
    hash: p.FileHash || p.SQHash || '',
    hash320: p['320Hash'] || p.trans_param?.ogg_320_hash || '',
    name: p.SongName || '未知歌曲',
    artists: p.SingerName || '未知歌手',
    img: p.Image || '',
    duration: p.TimeLength || undefined, // 秒
    albumId: p.AlbumID || p.AlbumId || '',
    mixsongid: p.MixSongID || '',
  });
}

/** 歌名检索(v3/search/song)条目 → Song:字段与词曲通道不同(OriSongName / FileName="歌手 - 歌名" / Duration 秒) */
function mapSongChannel(p) {
  const file = String(p.FileName || '');
  const dash = file.indexOf(' - ');
  return normSong({
    hash: p.FileHash || '',
    hash320: p['320Hash'] || p.trans_param?.ogg_320_hash || '',
    name: p.OriSongName || (dash > 0 ? file.slice(dash + 3) : file) || '未知歌曲',
    artists: p.SingerName || '未知歌手',
    img: p.Image || p.AlbumImage || '',
    duration: p.Duration || undefined, // 秒
    albumId: p.AlbumID || '',
    mixsongid: p.MixSongID || '',
  });
}

/**
 * 按查询词重排:精确歌名 > 歌名前缀 > 歌名包含 > 歌手命中 > 分词全覆盖 > 部分命中。
 * 上游的词曲检索是按**歌词文字**排序的(实测搜 "the story unfolds" 时目标歌排第 5),
 * 所以拿到结果后自己再排一次;不命中的保留在后面不丢弃,同分时短标题优先、再按原顺序(稳定)。
 */
export function rankByRelevance(songs, keywords) {
  const q = normKey(keywords);
  if (!q) return songs;
  const tokens = String(keywords || '')
    .toLowerCase()
    .split(/\s+/)
    .map(normKey)
    .filter(Boolean);
  const scored = songs.map((s, i) => {
    const name = normKey(s.name);
    const artists = normKey(s.artists);
    let score = 0;
    if (name === q) score = 1000;
    else if (name.startsWith(q)) score = 820;
    else if (name.includes(q)) score = 640;
    else if (artists.includes(q)) score = 520;
    else if (tokens.length > 1 && tokens.every((t) => name.includes(t) || artists.includes(t))) score = 360;
    else if (tokens.some((t) => name.includes(t) || artists.includes(t))) score = 140;
    return { s, i, score, len: name.length };
  });
  scored.sort((a, b) => b.score - a.score || (a.score > 0 ? a.len - b.len : 0) || a.i - b.i);
  return scored.map((x) => x.s);
}

/**
 * 歌曲搜索 → Song[]。
 * **歌名检索优先**(`/search?type=song`,v3 通道):相关性正确(实测目标歌第 1)。
 * lite 模式该通道曾在 2026-08 报 152,2026-11-07 实测已恢复可用;为防上游再变,
 * 空结果/抛错时回退到 `type=lyric`(词曲检索,总能拿到可播放元数据)。
 * 两条通道的字段名不同,分别由 mapSongChannel / mapLyricChannel 归一;最后统一按相关度重排。
 */
export async function searchSongs(keywords) {
  let songs = [];
  try {
    const d = await getJson('/search', { keywords, type: 'song', pagesize: 30 });
    songs = (d?.data?.lists || []).map(mapSongChannel).filter((s) => s.hash);
  } catch {
    songs = [];
  }
  if (!songs.length) {
    const d = await getJson('/search', { keywords, type: 'lyric', pagesize: 30 });
    songs = (d?.data?.lists || []).map(mapLyricChannel).filter((s) => s.hash);
  }
  return rankByRelevance(songs, keywords);
}

// ---------- 歌单 ----------

/** 歌单搜索 → [{specialid,specialname,nickname,img,playCount}] */
export async function searchPlaylists(keywords) {
  const d = await getJson('/search', { keywords, type: 'special', pagesize: 24 });
  return (d?.data?.lists || []).map((p) => ({
    specialid: p.specialid,
    specialname: p.specialname || '未知歌单',
    nickname: p.nickname || '',
    img: p.img || '',
    playCount: p.total_play_count || p.play_count || '',
    // 收藏他人歌单需要原始歌单三要素(缺一上游会拒),列表页不一定都带,故各自兜底空串
    gid: p.global_collection_id || p.gid || '',
    userid: p.userid || p.create_userid || p.list_create_userid || '',
  }));
}

// ---------- 我的酷狗(账号信息 / 听歌排行 / 收藏歌单) ----------

/** 账号信息(/user/detail → v3/get_my_info):nickname、userid、vip 相关字段 */
export async function getUserDetail() {
  const d = await getJsonCred('/user/detail', { timestamp: Date.now() });
  return d?.data || null;
}

/** 听歌历史排行(/user/listen → v2/get_list):data.info 为按播放次数排序的曲目
 *  type = list_type:0 本周 / 1 全部(上游两套榜单,0 为空时前端会再试 1) */
export async function getListenRank(type = 0) {
  const d = await getJsonCred('/user/listen', { type, timestamp: Date.now() });
  return d?.data || null;
}

/**
 * 收藏他人歌单到自己的酷狗账号(/playlist/add → cloudlist v5/add_list):
 * type=1 表示收藏既有歌单,需带原始歌单的 listid/gid/创建者 userid;
 * token/userid 由服务端从 HttpOnly cookie 读取(前端不接触凭据)。
 */
export async function collectPlaylist({ name, listid, gid = '', createUserid = '' }) {
  const d = await getJsonCred('/playlist/add', {
    name: String(name || ''),
    type: 1,
    source: 1,
    list_create_listid: String(listid || ''),
    list_create_gid: String(gid || ''),
    list_create_userid: String(createUserid || ''),
    timestamp: Date.now(),
  });
  return d;
}

/**
 * 歌单曲目(经本地服务代理)。
 * - 数字歌单号 → m.kugou 老接口:仅前 10 首;私有歌单返回 error
 * - 链接/短链(含 t1.kugou.com App 分享)→ 服务端解析:
 *   分享页(wwwapi /share/)内嵌完整曲目列表(可达 100 首),无歌单名(name 为空)
 * specialid 为 http 链接时自动按 url= 发送。
 * → {id, name, songs:[Song], error:''}
 */
export async function getPlaylistSongs(specialid, url = '') {
  const link = /^https?:/i.test(String(specialid || '')) ? specialid : url;
  const q = link ? `url=${encodeURIComponent(link)}` : `id=${encodeURIComponent(specialid)}`;
  const res = await fetch(`${CONFIG.PLAYLIST_API}?${q}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const d = await res.json();
  if (!d.ok) return { id: '', name: '', songs: [], error: d.error || '歌单不可用' };
  return { id: String(d.id || specialid || ''), name: d.name || '', songs: d.songs || [], error: '' };
}

/** 酷狗账号歌单(自己的 listid)新版全量曲目接口返回的歌曲 → Song */
function mapKugouPlaylistRaw(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const hash = raw.hash || raw.filehash || raw.FileHash || '';
  if (!hash) return null;
  const file = String(raw.filename || raw.name || raw.file_name || '');
  const parts = file.split(' - ');
  const name = raw.songname || raw.song_name || raw.OriSongName || (parts.length > 1 ? parts.slice(1).join(' - ') : file) || '未知歌曲';
  const artists = raw.singername || raw.singer_name || raw.SingerName || (parts.length > 1 ? parts[0] : (raw.author_name || '未知歌手'));
  const ms = Number(raw.timelen ?? raw.duration_ms ?? 0);
  const duration = ms > 0 ? Math.round(ms / 1000) : (raw.duration != null ? Math.round(Number(raw.duration)) : undefined);
  return normSong({
    source: 'kugou',
    hash,
    name,
    artists,
    img: raw.cover || raw.img || raw.Image || raw.album_cover || '',
    duration,
    albumId: raw.album_id || raw.AlbumID || raw.albumid || '',
    mixsongid: raw.mixsongid || raw.mix_song_id || raw.MixSongID || '',
  });
}

/**
 * 酷狗账号歌单完整曲目(房间导入用)。
 * 走白名单新开放的 /playlist/track/all/new(listid + 登录 cookie;带 token 才能读自己的歌单)，
 * 逐页取,单页 300;失败返回 error,调用方不可退化成只有前 10 首的旧接口当成功。
 * 注:此接口的歌曲顺序由上游决定(不是时间倒序)。
 */
export async function getKugouAccountPlaylistTracks(listid, onProgress) {
  const id = String(listid || '').trim();
  if (!id) return { error: '缺少酷狗歌单 id' };
  const PAGE_SIZE = 300;
  const MAX_PAGES = 20;
  const songs = [];
  const seen = new Set();
  let total = 0;
  try {
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const q = new URLSearchParams({
        listid: id,
        page: String(page),
        pagesize: String(PAGE_SIZE),
        timestamp: String(Date.now()),
      });
      const res = await fetch(`${CONFIG.API_BASE}/playlist/track/all/new?${q}`, { credentials: 'include' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json();
      if (d?.status === 0) throw new Error(d?.error || d?.msg || '酷狗返回失败');
      const data = d?.data || {};
      const list = Array.isArray(data.songs) ? data.songs
        : Array.isArray(data.info) ? data.info
          : Array.isArray(d?.songs) ? d.songs : [];
      if (!total) {
        const n = Number(data.total ?? data.count ?? data.total_count ?? 0);
        if (Number.isFinite(n) && n > 0) total = n;
      }
      let added = 0;
      for (const raw of list) {
        const s = mapKugouPlaylistRaw(raw);
        if (!s || seen.has(s.hash)) continue;
        seen.add(s.hash);
        songs.push(s);
        added += 1;
      }
      if (onProgress) onProgress({ fetched: songs.length, total: total || songs.length });
      if (list.length < PAGE_SIZE || added === 0) break;
    }
    if (!songs.length) return { error: '酷狗歌单为空或无法读取' };
    return { id, name: '', songs, total: total || songs.length, truncated: total > songs.length };
  } catch (e) {
    return { error: String(e?.message || '酷狗账号歌单读取失败') };
  }
}

/**
 * 从用户粘贴的文本解析歌单:
 * - 网易云链接(music.163.com / y.music.163.com / 163cn.tv 短链)→ {neteaseId} 或 {neteaseUrl}
 * - QQ 音乐链接(y.qq.com / c.y.qq.com 带 disstid 或 playlist 路径)→ {qqId};
 *   短链 c.y.qq.com/base/fcgi-bin/u?__=xxxx 无法直接取 id → {qqUrl}(交给服务端跟跳转)
 * - 带歌单号的酷狗链接(plist/list/ID 或 yy/special/single/ID)→ {id};
 * - 其他酷狗链接(如 t1.kugou.com 短链)→ {url}(交给服务端解析);
 * - 纯数字(≥6 位,视为歌单号)→ {id};识别不了 → null。
 *
 * ⚠️ 判断顺序:网易云 → QQ → 酷狗。QQ 的 y.qq.com 与酷狗 no 冲突,但必须都在
 * 酷狗分支之前判完,否则带 qq.com 的链接会被当成酷狗链接交出去。
 */
export function parsePlaylistInput(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  // 网易云:分享文案里常带 uct2 之类的噪声参数,只认 host + 歌单 id
  const ne = t.match(/https?:\/\/[^\s"'<>]*(?:music\.163\.com|163cn\.tv)[^\s"'<>]*/i);
  if (ne) {
    const clean = ne[0].replace(/[。!?;:,、]+$/g, '');
    const idm = clean.match(/playlist\?[^#]*?\bid=(\d+)/i) ||
      clean.match(/playlist\/(\d+)/i) ||
      clean.match(/[#?&]id=(\d+)/i);
    if (idm) return { neteaseId: idm[1] };
    // 短链(163cn.tv/xxxx):id 藏在跳转目标里,交给服务端跟一次 Location
    if (/163cn\.tv/i.test(clean)) return { neteaseUrl: clean };
    return null;
  }
  // QQ 音乐:playlist/<id> / disstid=<id> / taoge.html?id=<id>;短链交给服务端
  const qqLink = t.match(/https?:\/\/[^\s"'<>]*(?:y\.qq\.com|qq\.com)[^\s"'<>]*/i);
  if (qqLink) {
    const clean = qqLink[0].replace(/[。!?;:,、]+$/g, '');
    const idm =
      clean.match(/playlist\/(\d+)/i) ||
      clean.match(/[?&#]disstid=(\d+)/i) ||
      clean.match(/taoge\.html[^#]*?\bid=(\d+)/i) ||
      clean.match(/[?&]id=(\d+)/i);
    if (idm) return { qqId: idm[1] };
    if (/c\.y\.qq\.com\/base\/fcgi-bin\/u/i.test(clean)) return { qqUrl: clean };
    return null;
  }
  const link = t.match(/https?:\/\/[^\s"'<>]*kugou\.com[^\s"'<>]*/i);
  if (link) {
    // 微信/聊天软件复制常带尾部中文标点,剥离后再拼 URL(否则服务端跳转失败)
    const clean = link[0].replace(/[。!?;:,、]+$/g, '');
    const idm = clean.match(/(?:plist\/list|special\/single)\/(\d+)/i);
    if (idm) return { id: idm[1] };
    return { url: clean };
  }
  const idm = t.match(/\d{6,}/);
  if (idm) return { id: idm[0] };
  return null;
}

// ---------- 网易云歌单(2026-12:「我的歌单」支持网易云分享链接) ----------

/** 短链解析:服务端只跟一次跳转读 Location,从中提歌单 id(见 server.js /api/netease-share) */
export async function resolveNeteaseShortLink(url) {
  const res = await fetch(`/api/netease-share?url=${encodeURIComponent(url)}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const d = await res.json();
  if (!d.ok) throw new Error(d.error || '短链解析失败');
  return String(d.id || '');
}

/**
 * 网易云歌单 → {id,name,cover,creator,trackCount,songs,truncated,mode,error}
 * payload:{neteaseId} 或 {neteaseUrl}(短链先解析);取数策略见 netease.getNeteasePlaylist。
 * 失败统一返回 error 字段(调用方 toast),不抛异常。
 */
export async function getNeteasePlaylist(payload, onProgress) {
  try {
    let id = payload?.neteaseId || '';
    if (!id && payload?.neteaseUrl) id = await resolveNeteaseShortLink(payload.neteaseUrl);
    if (!id) return { error: '无法从链接中识别网易云歌单 id' };
    const r = await netease.getNeteasePlaylist(id, onProgress);
    return r;
  } catch (e) {
    return { error: e?.message || '网易云歌单解析失败' };
  }
}

// ---------- QQ 音乐歌单(2026-12:三平台) ----------

/**
 * QQ 音乐歌单 → {id,name,cover,creator,trackCount,songs,truncated,error}
 * payload:{qqId} 或 {qqUrl}(短链);失败统一返回 error 字段,不抛异常。
 */
export async function getQqPlaylist(payload, onProgress) {
  try {
    const id = payload?.qqId || '';
    if (!id) return { error: '无法从链接中识别 QQ 音乐歌单 id' };
    return await qq.getQqPlaylist(id, onProgress);
  } catch (e) {
    return { error: e?.message || 'QQ 音乐歌单解析失败' };
  }
}

// ---------- 封面 ----------

/**
 * 歌曲封面补全(hash + album_id → /images,仅 lite 可用的签名接口)。
 * 分享歌单解析出的歌只有 hash + album_id 而无封面,由它补全;
 * 响应封面在 data[0].album[0].sizable_cover({size} 占位,由 fixImgUrl 替换)。
 * 失败返回 ''(调用方回退词曲检索/占位图)。
 */
export async function getSongCover(hash, albumId) {
  try {
    const d = await getJson('/images', { hash, album_id: albumId, count: 1 });
    return d?.data?.[0]?.album?.[0]?.sizable_cover || '';
  } catch {
    return '';
  }
}

// ---------- 歌词 ----------

/** 歌词检索 → {id,accesskey} 或 null */
export async function searchLyric(song) {
  try {
    const d = await getJson('/search/lyric', {
      hash: song.hash,
      keyword: song.name,
      duration: song.duration ? song.duration * 1000 : undefined,
    });
    const c = d?.candidates?.[0];
    if (!c?.id || !c?.accesskey) return null;
    return { id: c.id, accesskey: c.accesskey };
  } catch {
    return null;
  }
}

/** 歌词内容 → 解码后的 LRC 文本;失败返回 null */
export async function getLyric(id, accesskey) {
  const d = await getJson('/lyric', { id, accesskey, decode: 1, fmt: 'lrc' });
  return d?.decodeContent || d?.content || null;
}

// ---------- 播放地址 ----------

/**
 * 解析播放地址(经本地服务代理 trackercdn)。
 * → {urls:[...]} 或 {error:'...'};网络异常抛错。
 */
export async function resolvePlayUrl(hash) {
  const res = await fetch(`${CONFIG.URL_API}?hash=${encodeURIComponent(hash)}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const d = await res.json();
  if (!d.ok) return { urls: [], error: d.error };
  return { urls: d.urls || [] };
}

/**
 * 登录态优先音源:/song/url(trackercdn v5)返回可直播的 mp3 地址数组。
 * 实测:/song/url/new(v6)虽返回 320k 地址,但文件是 .mgg 加密格式,浏览器 <audio> 无法解码;
 * v5 带登录 cookie 返回明文 .mp3(含 VIP 锁定曲),未登录则被风控(20028)。
 * 返回空数组 = 失败/未授权,调用方回退公开音源链。
 */
export async function getSongUrlVip(hash, quality = '320') {
  try {
    // 带 timestamp 绕开 API 2 分钟缓存,保证每次拿到新地址
    const d = await getJsonCred('/song/url', { hash, quality, timestamp: Date.now() });
    if (d?.status !== 1) return [];
    const urls = [...(d.url || []), ...(d.backupUrl || [])];
    // 只收明文 mp3 直链(防 .mgg 加密格式)
    return urls.filter((u) => typeof u === 'string' && /\.mp3($|\?)/i.test(u));
  } catch {
    return [];
  }
}

/**
 * 统一取链(三平台,2026-12 扩展 QQ):
 * - 网易云:走 /api/netease/song/url;freeTrialInfo 非空 = 当前身份只有试听片段,
 *   按【用户约定】VIP 曲没有 VIP 权限直接判不可播(reason='vip'),不播放试听片段;
 * - QQ:走 /api/qq/song/url;purl 为空且 payplay=1 判 VIP 墙(reason='vip'),
 *   ⚠️ 与网易云不同,QQ 的付费曲**匿名连试听片段都没有**,不会出现 45s 片段;
 * - 酷狗:保持原逻辑(登录优先 320k,回退公开音源兜底)。
 * player.js 只认本函数,不再自己拼多条链。
 */
export async function resolveSongUrlForPlay(song) {
  if (song?.source === 'netease') {
    const r = await netease.resolveNeteaseUrl(song.id);
    if (!r.urls.length) return { urls: [], reason: 'vip' };
    if (r.freeTrial) return { urls: [], reason: 'vip', freeTrialEnd: r.freeTrial.end };
    return { urls: r.urls, br: r.br };
  }
  if (song?.source === 'qq') {
    const r = await qq.resolveQqUrl(song);
    if (!r.urls.length) return { urls: [], reason: r.needsVip ? 'vip' : 'unavailable' };
    return { urls: r.urls, br: r.br };
  }
  const hash = song?.hash || '';
  let urls = [];
  if (hasLogin()) {
    urls = await getSongUrlVip(song.hash320 || hash, '320');
    if (!urls.length) urls = await getSongUrlVip(hash, '128');
  }
  const fallback = await resolvePlayUrl(hash);
  urls = urls.concat((fallback.urls || []).filter((u) => !urls.includes(u)));
  return { urls };
}

// ---------- 登录 / VIP ----------

/**
 * 带凭证的请求(credentials:'include'):
 * 跨端口同 host,酷狗 API 的 Set-Cookie(token/userid)才能被浏览器保存并回传。
 */
async function getJsonCred(path, params = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  }
  const url = `${CONFIG.API_BASE}${path}${qs.size ? '?' + qs : ''}`;
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** 二维码登录:取 key 与二维码 PNG(data URL,由 API 直接返回,无需本地生成) */
export async function getQrKey() {
  // API 有 2 分钟响应缓存,相同 URL 返回缓存;加 timestamp 保证每次拿到新二维码
  const d = await getJsonCred('/login/qr/key', { timestamp: Date.now() });
  const q = d?.data || {};
  return { key: q.qrcode || '', img: q.qrcode_img || '' };
}

/** 扫码状态:0 过期 / 1 等待扫码 / 2 已扫码待确认 / 4 成功(此时 token cookie 已写入) */
export async function checkQrLogin(key) {
  // 关键:不带 timestamp 时相同 URL 会被 API 缓存 2 分钟,扫码后的状态永远拿不到
  const d = await getJsonCred('/login/qr/check', { key, timestamp: Date.now() });
  const status = Number(d?.data?.status ?? 0);
  if (status === 4) persistLoginCookies(d?.data);
  return status;
}

/**
 * 登录态持久化:SECURITY_RULES 规则6——token 不再由前端写 document.cookie
 * (服务端 Set-Cookie 已带 HttpOnly + Max-Age=31536000,浏览器/安装版重启不丢);
 * 前端仅把 token/userid 存 localStorage(vmp.login.v1)供 UI 判定登录态。
 */
export function persistLoginCookies(data) {
  if (!data || typeof document === 'undefined') return;
  const login = { token: data.token || '', userid: data.userid || '', ts: Date.now() };
  localStorage.setItem('vmp.login.v1', JSON.stringify(login));
}

/** 登录态判定:读 localStorage(vmp.login.v1);HttpOnly token cookie 前端读不到 */
export function hasLogin() {
  try {
    const s = JSON.parse(localStorage.getItem('vmp.login.v1') || 'null');
    return !!(s && s.token);
  } catch {
    return false;
  }
}

/**
 * 旧数据迁移(2026-08 安全改造):老版本把 token 写进了非 HttpOnly cookie;
 * 首次启动读到旧 token= cookie 时迁入 localStorage,并请求服务端 /auth/logout
 * 幂等清除旧 cookie(响应到达前 UI 仍能按 localStorage 判定登录态)。
 */
export function migrateLegacyLogin() {
  if (typeof document === 'undefined' || hasLogin()) return;
  const mt = document.cookie.match(/(?:^|;\s*)token=([^;]+)/);
  if (!mt || !mt[1]) return;
  const mu = document.cookie.match(/(?:^|;\s*)userid=([^;]+)/);
  persistLoginCookies({ token: mt[1], userid: mu ? mu[1] : '' });
  fetch(`${CONFIG.API_BASE}/auth/logout`, { method: 'POST', credentials: 'include' }).catch(() => {});
}

/** 用户 VIP 信息 → 原始 data;未登录/失败返回 null */
export async function getUserVip() {
  try {
    // timestamp:防同 URL 缓存(服务端也已排除 /user 路径缓存,双保险)
    const d = await getJsonCred('/user/vip/detail', { timestamp: Date.now() });
    const data = d?.data;
    if (!data || data.errmsg) return null;
    return data;
  } catch {
    return null;
  }
}

/** 退出登录:服务端 /auth/logout 清 9 键 cookie(HttpOnly 前端删不掉),本地清 localStorage;失败也清本地 */
export async function logoutKugou() {
  try {
    await fetch(`${CONFIG.API_BASE}/auth/logout`, { method: 'POST', credentials: 'include' });
  } catch {}
  localStorage.removeItem('vmp.login.v1');
}
