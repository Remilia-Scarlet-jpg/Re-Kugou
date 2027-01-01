/**
 * 平台账号歌单(2026-12):拉取「自己账号下、自己创建的歌单」，并把歌曲写进去。
 *
 * 边界(先生 2026-12-11 定调):
 *   1. 必须登录 —— 未登录直接拒绝，不发请求；
 *   2. 只能写自己创建的歌单 —— 他人分享/收藏来的歌单只读，不进入本模块；
 *   3. 不跨平台 —— 酷狗歌只进酷狗歌单，网易云只进网易云，QQ 只进 QQ。
 *      三平台曲目标识互不通用(hash / id / songmid)，混加必然失败。
 *
 * ⚠️ 曲目按需现拉，不落 localStorage：歌单内容随账号变化，缓存只会显示过期数据。
 * 凭据全部在服务端 cookie 文件里，本模块只发同源请求。
 */
import { CONFIG } from './config.js';
import { hasLogin } from './api.js';
import * as netease from './netease.js';
import * as qq from './qq.js';

/** 三平台的展示名，供 UI 文案复用 */
export const SOURCE_LABEL = { kugou: '酷狗', netease: '网易云', qq: 'QQ 音乐' };

/** 请求平台接口(同源 3000)，credentials 带 cookie：酷狗身份走 HttpOnly cookie */
async function kugou(path, params = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  }
  const url = `${CONFIG.API_BASE}${path}${qs.size ? '?' + qs : ''}`;
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** 当前登录用户 id(酷狗)：从 localStorage 的登录标记读，仅用于展示与取歌单 */
function kugouUserId() {
  try {
    const d = JSON.parse(localStorage.getItem('vmp.login.v1') || 'null');
    return String(d?.userid || d?.userId || '');
  } catch {
    return '';
  }
}

/**
 * 拉取自己创建的歌单列表。
 * → [{ id, name, count, cover, source, creatable:true }]
 * 失败返回 []（调用方按空列表展示，不弹错——多数情况是未登录或没建过歌单）。
 *
 * 三平台口径:
 *   - 酷狗:/user/playlist 拿全部歌单，listid 即写句柄
 *   - 网易云:user/playlist?uid=自己 → 过滤 creator.userId===自己 && !subscribed
 *   - QQ:/user/songlist?id=uin → dirid 即写句柄(含 201「我喜欢」)
 */
export async function getMyCreatedPlaylists(source) {
  if (source === 'netease') return getNeteaseCreated();
  if (source === 'qq') return getQqCreated();
  return getKugouCreated();
}

/**
 * 房间页导入歌单用：已登录平台账号下的全部歌单（自建 + 收藏，只读）。
 * 与 getMyCreatedPlaylists 不同：这里允许只读收藏列表，也允许写入无关的元数据。
 * → [{ id, altId, name, count, cover, source, owned }]；未登录/失败返回 []。
 */
export async function getAllAccountPlaylists(source) {
  if (source === 'netease') return getAllNetease();
  if (source === 'qq') return getAllQq();
  return getAllKugou();
}

/** 该平台当前是否已登录（房间页导入歌单的场景：未登录就不展示账号歌单分组） */
export async function isAccountLoggedIn(source) {
  if (source === 'netease') return !!netease.getNeteaseLogin()?.userId;
  if (source === 'qq') {
    const info = await qq.getQqStatus().catch(() => null);
    return !!(info && info.loggedIn && info.uin);
  }
  return hasLogin();
}

/** 酷狗:自己账号的歌单(v7/get_all_list 已按登录 cookie 过滤为本人) */
async function getKugouCreated() {
  if (!hasLogin()) return [];
  const uid = kugouUserId();
  if (!uid) return [];
  try {
    const d = await kugou('/user/playlist', { pagesize: 100, timestamp: Date.now() });
    const lists = d?.data?.info || d?.data?.list || [];
    return lists
      .map((p) => ({
        id: String(p.listid ?? p.list_id ?? ''),
        name: p.listname || p.name || '未命名歌单',
        count: Number(p.songcount ?? p.song_count ?? p.count ?? 0),
        cover: p.pic || p.img || '',
        source: 'kugou',
        creatable: true,
      }))
      .filter((p) => p.id);
  } catch {
    return [];
  }
}

/** 酷狗:账号下全部歌单（分页；列表接口返回的条目原样保留，收藏项若有 owner 差异则标记 owned:false） */
async function getAllKugou() {
  if (!hasLogin()) return [];
  const uid = kugouUserId();
  if (!uid) return [];
  const out = [];
  const seen = new Set();
  try {
    for (let page = 1; page <= 10; page += 1) {
      const d = await kugou('/user/playlist', { pagesize: 100, page, timestamp: Date.now() });
      const lists = d?.data?.info || d?.data?.list || [];
      let added = 0;
      for (const p of lists) {
        const id = String(p.listid ?? p.list_id ?? '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        added += 1;
        const owner = p.userid ?? p.user_id ?? p.list_userid ?? p.create_userid;
        out.push({
          id,
          altId: String(p.global_collection_id ?? p.global_specialid ?? ''),
          name: p.listname || p.name || '未命名歌单',
          count: Number(p.songcount ?? p.song_count ?? p.count ?? 0),
          cover: p.pic || p.img || '',
          source: 'kugou',
          owned: owner == null ? true : String(owner) === uid,
        });
      }
      if (lists.length < 100 || !added) break;
    }
  } catch {
    /* 保留已取到的页 */
  }
  return out;
}

/** 网易云:只留自己创建且未订阅的歌单(收藏来的 creator 不是你) */
async function getNeteaseCreated() {
  const info = netease.getNeteaseLogin();
  if (!info?.userId) return [];
  try {
    const d = await callNetease('user/playlist', { uid: info.userId, limit: 100, timestamp: Date.now() });
    const lists = d?.playlist || [];
    return lists
      .filter((p) => String(p.creator?.userId) === String(info.userId) && !p.subscribed)
      .map((p) => ({
        id: String(p.id),
        name: p.name || '未命名歌单',
        count: Number(p.trackCount || 0),
        cover: p.coverImgUrl || '',
        source: 'netease',
        creatable: true,
      }));
  } catch {
    return [];
  }
}

/** 网易云:账号下全部歌单（自建 + 收藏，分页）；owned 用于 UI 标「收藏」 */
async function getAllNetease() {
  const info = netease.getNeteaseLogin();
  if (!info?.userId) return [];
  const uid = String(info.userId);
  const out = [];
  const seen = new Set();
  for (let offset = 0; offset < 2000; offset += 100) {
    let d;
    try {
      d = await callNetease('user/playlist', { uid, limit: 100, offset, timestamp: Date.now() });
    } catch {
      break;
    }
    const lists = Array.isArray(d?.playlist) ? d.playlist : [];
    let added = 0;
    for (const p of lists) {
      const id = String(p.id ?? '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      added += 1;
      out.push({
        id,
        altId: '',
        name: p.name || '未命名歌单',
        count: Number(p.trackCount || 0),
        cover: p.coverImgUrl || '',
        source: 'netease',
        owned: String(p.creator?.userId) === uid && !p.subscribed,
      });
    }
    if (lists.length < 100 || !added) break;
  }
  return out;
}

/** 网易云代理请求(与 netease.js 同一通道，这里单独走是为了拿完整 playlist 数组) */
async function callNetease(path, params = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  }
  const res = await fetch(`/api/netease/${path}${qs.size ? '?' + qs : ''}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const d = await res.json();
  if (!d.ok) throw new Error(d.error || '网易云服务暂不可用');
  return d.data;
}

/** QQ:dirid 才是写句柄；分享导入的 disstid 不可写，所以这里只认 dirid */
async function getQqCreated() {
  const info = await qq.getQqStatus();
  if (!info?.loggedIn || !info?.uin) return [];
  try {
    const qs = new URLSearchParams({ id: String(info.uin), timestamp: String(Date.now()) });
    const res = await fetch(`/api/qq/user/songlist?${qs}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json();
    if (!d.ok) throw new Error(d.error || 'QQ 音乐服务暂不可用');
    const list = d?.data?.data?.list || [];
    return list
      .map((p) => ({
        id: String(p.dirid ?? p.tid ?? ''),
        name: p.diss_name || p.name || '未命名歌单',
        count: Number(p.song_cnt ?? p.songnum ?? 0),
        cover: p.diss_cover || '',
        source: 'qq',
        creatable: true,
      }))
      .filter((p) => p.id);
  } catch {
    return [];
  }
}

/** QQ:账号下全部歌单（自建 + 收藏分页）；自建列表的 tid 才是 /songlist 的取曲 id，dirid 是写句柄 */
async function getAllQq() {
  const info = await qq.getQqStatus();
  if (!info?.loggedIn || !info?.uin) return [];
  const uin = String(info.uin);
  const out = [];
  const seen = new Set();
  const add = (p, owned) => {
    const fetchId = String(p.dissid ?? p.disstid ?? p.tid ?? p.dirid ?? '');
    if (!fetchId) return false;
    const uniq = `${fetchId}`;
    if (seen.has(uniq)) return false;
    seen.add(uniq);
    const altCandidates = [p.tid, p.dirid, p.dissid].filter((x) => x != null && String(x) !== fetchId);
    out.push({
      id: fetchId,
      altId: altCandidates.length ? String(altCandidates[0]) : '',
      name: p.diss_name || p.dissname || p.name || '未命名歌单',
      count: Number(p.song_cnt ?? p.songnum ?? p.song_count ?? 0),
      cover: p.diss_cover || p.cd_cover || p.pic || '',
      source: 'qq',
      owned,
    });
    return true;
  };
  // 自建
  try {
    const res = await fetch(`/api/qq/user/songlist?id=${encodeURIComponent(uin)}&timestamp=${Date.now()}`);
    if (res.ok) {
      const d = await res.json();
      if (d.ok) {
        const list = d?.data?.data?.list || d?.data?.list || [];
        for (const p of list) add(p, true);
      }
    }
  } catch { /* 收藏列表仍可尝试 */ }
  // 收藏（分页）
  try {
    let got = 0;
    for (let pageNo = 1; pageNo <= 20; pageNo += 1) {
      const res = await fetch(`/api/qq/user/collect/songlist?id=${encodeURIComponent(uin)}&pageNo=${pageNo}&pageSize=100&timestamp=${Date.now()}`);
      if (!res.ok) break;
      const d = await res.json();
      if (!d.ok) break;
      const data = d?.data?.data || d?.data || {};
      const list = Array.isArray(data.list) ? data.list : [];
      const before = out.length;
      for (const p of list) if (add(p, false)) got += 1;
      const addedNow = out.length - before;
      const total = Number(data.total) || 0;
      if (!list.length || list.length < 100 || (total && got >= total) || !addedNow) break;
    }
  } catch { /* ignore */ }
  return out;
}

/**
 * 把一首歌加进自己创建的歌单。**调用前必须先确认 song.source === target.source。**
 * → { ok:true } / { ok:false, error:'中文原因' }
 */
export async function addSongToPlatformPlaylist(source, playlistId, song) {
  if (!song) return { ok: false, error: '歌曲信息缺失' };
  if (String(song.source || 'kugou') !== String(source)) {
    return { ok: false, error: `跨平台不可加:${SOURCE_LABEL[song.source] || song.source} 的歌不能加进${SOURCE_LABEL[source] || source}歌单` };
  }
  if (source === 'netease') return addNetease(playlistId, song);
  if (source === 'qq') return addQq(playlistId, song);
  return addKugou(playlistId, song);
}

/** 酷狗:data = 歌名|hash|album_id|mixsongid(后两项缺一可能报参数错误，尽量带全) */
async function addKugou(listid, song) {
  if (!/^\d+$/.test(String(listid))) return { ok: false, error: '歌单 id 非法' };
  const hash = String(song.hash || '');
  if (!/^[0-9A-Fa-f]{32}$/.test(hash)) return { ok: false, error: '这首歌缺少有效的酷狗 hash，无法加入' };
  const data = [song.name || '', hash, song.albumId || 0, song.mixsongid || 0].join('|');
  try {
    const d = await kugou('/playlist/tracks/add', { listid, data, timestamp: Date.now() });
    if (Number(d?.status) === 1) return { ok: true };
    return { ok: false, error: d?.error || d?.msg || '酷狗返回失败' };
  } catch (e) {
    return { ok: false, error: e?.message || '加入失败' };
  }
}

/** 网易云:pid + ids(逗号分隔) */
async function addNetease(pid, song) {
  if (song.id == null) return { ok: false, error: '这首歌缺少网易云 id' };
  try {
    const d = await callNetease('playlist/track/add', { pid: String(pid), ids: String(song.id), timestamp: Date.now() });
    // 上游成功形状:{ status:200, body:{ code:200 } }
    const code = d?.body?.code ?? d?.code;
    if (Number(code) === 200) return { ok: true };
    return { ok: false, error: d?.body?.message || d?.message || '网易云返回失败' };
  } catch (e) {
    return { ok: false, error: e?.message || '加入失败' };
  }
}

/** QQ:mid + dirid(上游是 GET 形态) */
async function addQq(dirid, song) {
  if (!song.id) return { ok: false, error: '这首歌缺少 QQ songmid' };
  const qs = new URLSearchParams({ mid: String(song.id), dirid: String(dirid), timestamp: String(Date.now()) });
  try {
    const res = await fetch(`/api/qq/songlist/add?${qs}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json();
    if (!d.ok) return { ok: false, error: d.error || 'QQ 音乐服务暂不可用' };
    if (Number(d?.data?.result) === 100) return { ok: true };
    return { ok: false, error: d?.data?.errMsg || 'QQ 音乐返回失败' };
  } catch (e) {
    return { ok: false, error: e?.message || '加入失败' };
  }
}
