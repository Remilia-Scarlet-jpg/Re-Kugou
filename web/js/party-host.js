/**
 * RE:KG 联机听歌 · 房主端(M2)
 *
 * - 创建房间后把主应用切换为「房间队列模式」:保存单人队列/播放模式 → 清空播放器(默认无歌播放)
 * - 队列权威在 party 服务:任何人可增删/排序/清空/点播;本模块把 room.state 映射到 player
 * - 待定(pending)曲目由房主端解析:优先命中搜索/歌单缓存里的平台线索,否则三平台搜索(主平台优先)
 * - 播放元数据 playback.update 广播;自然播完/主应用暂停通过 playback.report 上报
 * - 代理解析房间页发来的搜索(search.request)与歌单(playlist.request)请求
 *   (房间页在 :3006,局域网听众本机没有 :3000/:3002/:3004 数据源)
 */
import { player } from './player.js';
import * as api from './api.js';
import * as netease from './netease.js';
import * as qq from './qq.js';
import { searchAcrossPlatforms } from './multi-source.js';
import { fixImgUrl } from './utils.js';
import { parseLRC, parsePlainLyric } from './lyrics.js';
import * as platformPlaylists from './platform-playlists.js';
import { isTransOn, needsTranslation, translateLines } from './translate.js';

const META_THROTTLE_MS = 2000;
const STATE_TIMEOUT_MS = 6000;
const RESOLVE_FLUSH_MS = 120;
// 歌单全量回传:按 WS 128KB 单消息上限分批(每批 canonical 约 300~400B),队列 100 首上限不受影响
const PLAYLIST_BATCH_ITEMS = 150;
const RESOLVE_RETRY_MAX = 3;      // 解析搜索失败/空结果时的总尝试次数
const RESOLVE_RETRY_DELAY = 700;  // 重试间隔基数(递增)
const PLAYBACK_STUCK_MS = 25000;  // 播放卡在 resolving/loading 超过该时长视为异常
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function songHintId(song) {
  if (!song) return '';
  if (song.source === 'netease' || song.source === 'qq') return song.id != null ? String(song.id) : '';
  return song.hash ? String(song.hash) : '';
}

function hintKey(source, songId) {
  return `${source}:${songId}`;
}

function toCanonical(song) {
  const source = ['kugou', 'netease', 'qq', 'local'].includes(song?.source) ? song.source : 'kugou';
  // 酷狗搜索结果封面是 http://.../{size}/... 模板:必须先替换 {size} 再发给房间页,否则图片加载失败
  const rawCover = song?.img || song?.cover || '';
  const cover = rawCover ? fixImgUrl(String(rawCover), 480) : '';
  return {
    title: String(song?.name || song?.title || '').slice(0, 120),
    artists: String(song?.artists || '').slice(0, 120),
    duration: Math.max(0, Math.min(36000, Math.round(Number(song?.duration) || 0))),
    cover: (cover && /^https?:\/\//i.test(cover)) ? cover.slice(0, 500) : '',
    source,
    songId: songHintId(song) || null,
  };
}

const normText = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
const normArtist = (s) => normText(String(s || '').split(/[、,，/&]/)[0] || '');

export class PartyHost {
  constructor() {
    this.ws = null;
    this.room = null;
    this.you = null;
    this.name = '';
    this.stream = null;
    this.peers = new Map();          // memberId -> { pc, pendingIce }
    this.listeners = new Set();
    this._pendingState = null;
    this._stateTimer = null;
    this._lastMetaAt = 0;
    this._roomMode = false;
    this._solo = null;               // 进房前的单人队列/下标/播放模式
    this._applyingRoom = false;
    this.resolvedSongs = new Map();  // queueId -> Song(本机解析成功)
    this.songCache = new Map();      // `${source}:${songId}` -> Song(搜索/歌单缓存)
    this._resolving = new Set();
    this._resolveQueue = [];
    this._resolveTimer = null;
    this.lyricsCache = new Map();    // `${source}:${songId}` -> { lines, static }
    this._lyricsKey = null;
    this.iceServers = [];
    this.catalogRefs = new Map();    // 房间导入歌单:短 ref -> 宿主侧歌单描述
    this._catalogSeq = 0;
    this.mirrorToken = null;         // 房主镜像凭据(房间页复用房主成员身份,不占位置)
    this._stuckSince = 0;            // 播放卡住(resolving/loading)起始时间,用于异常检测
    this._coverTried = new WeakSet(); // 已尝试补封面的 Song,避免重复请求
    // 播放状态看门狗:房间在播但本机长时间卡在取链/加载 → 上报 playback.error 让服务端标记失败并接位
    this._watchTimer = setInterval(() => this._watchPlayback(), 8000);
    // 房主切换「AI 译文」开关时,重发当前曲目歌词(房间页跟随单人版)
    if (typeof window !== 'undefined') {
      window.addEventListener('vkg-trans-changed', () => this._onTransChanged());
    }
    this._bindPlayer();
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emitChange() {
    const st = this.getState();
    for (const fn of this.listeners) {
      try { fn(st); } catch { /* 订阅者异常忽略 */ }
    }
  }

  getState() {
    return {
      active: !!(this.room && this.you),
      connected: !!(this.ws && this.ws.readyState === 1),
      code: this.room?.code || null,
      hostId: this.room?.hostId || null,
      isHost: !!(this.room && this.you && this.room.hostId === this.you.id),
      members: Array.isArray(this.room?.members) ? this.room.members.map((m) => ({ id: m.id, name: m.name, isHost: m.isHost })) : [],
      peers: this.peers.size,
      name: this.name,
      hostToken: this.room && this.you && this.room.hostId === this.you.id ? (this.mirrorToken || null) : null,
      stream: this.stream ? this.stream.getAudioTracks().length : 0,
      playing: !!this.room?.playing,
      currentQueueId: this.room?.currentQueueId || null,
    };
  }

  _bindPlayer() {
    player.on('songchange', ({ song }) => {
      this._pushPlayback(true);
      this._reportAutoAdvance(song);
    });
    player.on('ended', (song) => this._onSongEnded(song));
    player.on('statechange', (s) => {
      this._pushPlayback(true);
      this._reportPlayState(s);
      if (s === 'error') this._reportPlaybackError();
    });
    player.on('durationchange', () => this._pushPlayback(true));
    player.on('timeupdate', () => this._pushPlayback(false));
  }

  _send(msg) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  _connect(url) {
    return new Promise((resolve, reject) => {
      let sock;
      try {
        sock = new WebSocket(url);
      } catch (e) {
        reject(e);
        return;
      }
      this.ws = sock;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { sock.close(); } catch { /* ignore */ }
        if (this.ws === sock) this.ws = null;
        reject(new Error('连接房间服务超时'));
      }, STATE_TIMEOUT_MS);
      sock.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._stopPing();
        this._pingTimer = setInterval(() => {
          if (this.ws === sock && sock.readyState === WebSocket.OPEN) {
            try { sock.send(JSON.stringify({ type: 'ping', t: Date.now() })); } catch { /* ignore */ }
          }
        }, 20000);
        resolve();
      };
      sock.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (this.ws === sock) this.ws = null;
          reject(new Error('无法连接房间服务'));
        }
      };
      sock.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        this._handleMessage(msg);
      };
      sock.onclose = () => {
        if (this.ws !== sock) return;
        this._stopPing();
        this.ws = null;
        this._dropRoom();
      };
    });
  }

  _stopPing() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
  }

  async createRoom({ wsUrl, name }) {
    if (this.room) this.leave();
    this.name = String(name || '游客').slice(0, 24);
    // 必须在用户点击手势内建立抓流(AudioContext 创建/唤醒)
    this.stream = await player.ensureCapture();
    this._roomMode = false;
    try { player.setAutoNextOnEnd(true); } catch { /* ignore */ }
    try {
      await this._connect(wsUrl);
    } catch (e) {
      this._releaseStream();
      throw e;
    }
    const created = new Promise((resolve, reject) => {
      this._pendingState = { resolve, reject };
      this._stateTimer = setTimeout(() => {
        if (!this._pendingState) return;
        const p = this._pendingState;
        this._pendingState = null;
        p.reject(new Error('创建房间超时'));
      }, STATE_TIMEOUT_MS);
    });
    if (!this._send({ type: 'room.create', name: this.name })) {
      this._releaseStream();
      throw new Error('房间服务未连接');
    }
    const state = await created;
    // 进房:保存单人队列与播放模式 → 清空播放器(联机默认无歌播放)
    this._solo = {
      songs: player.getQueue().slice(),
      index: player.index,
      playMode: player.getPlayMode(),
    };
    this._roomMode = true;
    try { player.setAutoNextOnEnd(false); } catch { /* ignore */ }
    try { player.setPlayMode('order'); } catch { /* ignore */ }
    try { player.clear(); } catch { /* ignore */ }
    this.room = state.room || this.room;
    this.you = state.you || this.you;
    this._syncPlayerFromRoom();
    this._emitChange();
    return { code: this.room?.code || '' };
  }

  _handleMessage(msg) {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'room.state') {
      this.room = msg.room || null;
      this.you = msg.you || null;
      this.mirrorToken = msg.you && msg.you.isHost && msg.you.mirrorToken ? String(msg.you.mirrorToken) : null;
      if (Array.isArray(msg.room?.iceServers)) this.iceServers = msg.room.iceServers;
      if (this._pendingState) {
        clearTimeout(this._stateTimer);
        const p = this._pendingState;
        this._pendingState = null;
        p.resolve(msg);
      }
      this._syncPeers();
      if (this._roomMode) {
        this._scheduleResolve();
        this._syncPlayerFromRoom();
        this._ensureLyricsForCurrent();
        this._pushPlayback(true);
      }
      this._emitChange();
      return;
    }
    if (msg.type === 'playback.seek') {
      // 任意成员发起 seek → 服务端广播 → 房主执行
      if (this._roomMode && player.getCurrent()) {
        try { player.seek(Number(msg.position) || 0); } catch { /* ignore */ }
      }
      return;
    }
    if (msg.type === 'signal') {
      this._handleSignal(msg);
      return;
    }
    if (msg.type === 'search.request') {
      this._handleSearchRequest(msg);
      return;
    }
    if (msg.type === 'playlist.request') {
      this._handlePlaylistRequest(msg);
      return;
    }
    if (msg.type === 'playlist.catalog.request') {
      this._handlePlaylistCatalogRequest(msg);
      return;
    }
    if (msg.type === 'error') {
      if (this._pendingState) {
        clearTimeout(this._stateTimer);
        const p = this._pendingState;
        this._pendingState = null;
        p.reject(new Error(msg.message || '房间错误'));
      }
    }
  }

  // ---------- 房间队列 → 播放器 ----------

  _syncPlayerFromRoom() {
    if (!this._roomMode || !this.room) return;
    const items = Array.isArray(this.room.queue?.items) ? this.room.queue.items : [];
    const list = [];
    for (const it of items) {
      if (it.status !== 'ready') continue;
      const song = this.resolvedSongs.get(it.queueId);
      if (!song) continue;
      list.push({ ...song, _rqid: it.queueId });
    }
    const curId = this.room.currentQueueId;
    const idx = curId ? list.findIndex((s) => s._rqid === curId) : -1;
    this._applyingRoom = true;
    try {
      player.syncRoomQueue(list, idx, !!this.room.playing);
    } catch { /* ignore */ } finally {
      this._applyingRoom = false;
    }
  }

  _scheduleResolve() {
    if (!this.room) return;
    const items = Array.isArray(this.room.queue?.items) ? this.room.queue.items : [];
    for (const it of items) {
      if (it.status !== 'pending' || this._resolving.has(it.queueId)) continue;
      this._resolving.add(it.queueId);
      this._resolveOne(it).catch(() => this._markResolved(it.queueId, false, null, '解析失败'));
    }
  }

  async _resolveOne(item) {
    const c = item.canonical || {};
    const cached = (c.source && c.songId)
      ? this.songCache.get(hintKey(c.source, c.songId))
      : null;
    if (cached) {
      this.resolvedSongs.set(item.queueId, cached);
      this._markResolved(item.queueId, true, cached);
      this._maybeFillCover(item.queueId, cached);
      return;
    }
    const query = `${c.title || ''} ${c.artists || ''}`.trim();
    if (!query) {
      this._markResolved(item.queueId, false, null, '缺少曲目信息');
      return;
    }
    // 解析失败重试:搜索抛错或空结果时最多再试 RESOLVE_RETRY_MAX-1 次(递增间隔),
    // 避免上游瞬时抖动把歌直接打成 failed(先生反馈「解析异常不报错无法播放」)
    let cands = [];
    for (let attempt = 0; attempt < RESOLVE_RETRY_MAX; attempt += 1) {
      let res = null;
      try { res = await searchAcrossPlatforms(query); } catch { res = null; }
      cands = (res && res.songs) || [];
      if (cands.length) break;
      if (attempt < RESOLVE_RETRY_MAX - 1) await sleep(RESOLVE_RETRY_DELAY * (attempt + 1));
    }
    if (!cands.length) {
      this._markResolved(item.queueId, false, null, '未找到匹配曲目（已重试）');
      return;
    }
    const nt = normText(c.title);
    const na = normArtist(c.artists);
    const best = cands.find((s) => normText(s.name) === nt && (!na || normArtist(s.artists) === na))
      || cands.find((s) => normText(s.name) === nt)
      || cands.find((s) => na && normArtist(s.artists) === na)
      || cands[0];
    if (c.duration && best.duration && normText(best.name) !== nt
      && Math.abs(Number(best.duration) - Number(c.duration)) > 15) {
      this._markResolved(item.queueId, false, null, '没有匹配的可用版本');
      return;
    }
    const sid = songHintId(best);
    const key = hintKey(best.source || 'kugou', sid);
    if (sid) this.songCache.set(key, best);
    this.resolvedSongs.set(item.queueId, best);
    this._markResolved(item.queueId, true, best);
    this._maybeFillCover(item.queueId, best);
  }

  _markResolved(queueId, ok, song, reason) {
    this._resolving.delete(queueId); // 解析结束(成功/失败)都释放,允许 queue.retry 重新解析
    this._resolveQueue.push(ok
      ? { queueId, status: 'ready', source: song?.source || 'kugou', songId: songHintId(song) || null, cover: song?.img || '' }
      : { queueId, status: 'failed', reason: reason || '解析失败' });
    if (this._resolveTimer) return;
    this._resolveTimer = setTimeout(() => {
      this._resolveTimer = null;
      const items = this._resolveQueue.splice(0);
      if (items.length) this._send({ type: 'queue.resolve', items });
    }, RESOLVE_FLUSH_MS);
  }

  /** 封面补全:解析出的歌可能只有 hash/id 没有封面,按平台补一次并回写队列 canonical.cover */
  async _fillCover(song) {
    if (!song) return '';
    // 已有封面也要规范化:{size} 模板不替换的话房间页图片加载必然失败
    if (song.img) {
      const fixed = fixImgUrl(String(song.img), 480);
      if (fixed !== song.img) song.img = fixed;
      return song.img;
    }
    try {
      if (song.source === 'netease' && song.id != null) {
        const d = await netease.getNeteaseDetail(song.id);
        if (d && d.img) { song.img = fixImgUrl(String(d.img), 480); return song.img; }
      } else if (song.source === 'qq') {
        const mid = song.albumMid || song.albummid || '';
        if (mid) { song.img = fixImgUrl(qq.qqCover(mid), 480); return song.img; }
      } else if (song.hash) {
        const c = await api.getSongCover(song.hash, song.albumId || song.album_id || '');
        if (c) { song.img = fixImgUrl(String(c), 480); return song.img; }
      }
    } catch { /* 补封面失败不阻塞播放 */ }
    return '';
  }

  _maybeFillCover(queueId, song) {
    if (!song || song.img || this._coverTried.has(song)) return;
    this._coverTried.add(song);
    this._fillCover(song).then((img) => {
      if (!img || !this._roomMode || !this.room) return;
      // 回写封面到房间队列项(服务端 queue.resolve 支持 cover 字段)
      this._send({
        type: 'queue.resolve',
        items: [{ queueId, status: 'ready', source: song.source || 'kugou', songId: songHintId(song) || null, cover: img }],
      });
    }).catch(() => {});
  }

  /** 本机播放出错(取链失败/解码失败):上报服务端把当前曲标记 failed 并接下一首,避免静默卡住 */
  _reportPlaybackError() {
    if (!this._roomMode || this._applyingRoom || !this.room) return;
    if (!this.you || this.room.hostId !== this.you.id) return;
    const cur = player.getCurrent();
    if (!cur || !cur._rqid) return;
    this._send({ type: 'playback.error', queueId: cur._rqid, reason: '播放失败（音源可能不可用）' });
  }

  /** 看门狗:房间在播但本机长时间卡在 resolving/loading(无报错)→ 视为异常上报 */
  _watchPlayback() {
    if (!this._roomMode || !this.room || !this.room.playing) { this._stuckSince = 0; return; }
    const cur = player.getCurrent();
    const busy = player.state === 'resolving' || player.state === 'loading';
    if (!busy || !cur || cur._rqid !== this.room.currentQueueId) { this._stuckSince = 0; return; }
    if (!this._stuckSince) { this._stuckSince = Date.now(); return; }
    if (Date.now() - this._stuckSince > PLAYBACK_STUCK_MS) {
      this._stuckSince = 0;
      this._send({ type: 'playback.error', queueId: cur._rqid, reason: '播放超时（音源无响应）' });
    }
  }

  _reportAutoAdvance(song) {
    if (!this._roomMode || this._applyingRoom || !this.room) return;
    if (song && song._rqid && song._rqid !== this.room.currentQueueId) {
      // 自然播完 / 主应用里切歌:把真实当前曲报给房间
      this._send({ type: 'playback.report', queueId: song._rqid, playing: true });
    }
  }

  /** 自然播完:告诉房间服务把这歌从队列剔除;下一首与「到队尾停止」都由服务端房间状态驱动 */
  _onSongEnded(song) {
    if (!this._roomMode || this._applyingRoom || !this.room) return;
    if (!this.you || this.room.hostId !== this.you.id) return;
    if (!song || !song._rqid) return;
    this._send({ type: 'playback.finished', queueId: song._rqid });
  }

  _reportPlayState(s) {
    if (!this._roomMode || this._applyingRoom || !this.room) return;
    const cur = player.getCurrent();
    if (!cur || !cur._rqid) return;
    if (s === 'playing' && !this.room.playing) this._send({ type: 'playback.report', playing: true });
    else if (s === 'paused' && this.room.playing) this._send({ type: 'playback.report', playing: false });
  }

  _pushPlayback(immediate) {
    if (!this._roomMode) return;
    if (!this.room || !this.you || this.room.hostId !== this.you.id) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    if (!immediate && now - this._lastMetaAt < META_THROTTLE_MS) return;
    const song = player.getCurrent();
    if (!song) return;
    this._lastMetaAt = now;
    let cover = String(song.img || song.cover || '');
    if (cover) cover = fixImgUrl(cover, 480); // 替换酷狗 {size} 模板占位
    if (cover && !/^https?:\/\//i.test(cover)) cover = '';
    // 播放页封面:本机当前曲没有封面时异步补一次,补到后立刻重推 playback.update
    if (!cover && !this._coverTried.has(song)) {
      this._coverTried.add(song);
      this._fillCover(song).then((img) => { if (img) this._pushPlayback(true); }).catch(() => {});
    }
    const duration = Math.round(Number(player.audio.duration) || Number(song.duration) || 0);
    const position = Math.round(Number(player.audio.currentTime) || 0);
    this._send({
      type: 'playback.update',
      playback: {
        title: String(song.name || '').slice(0, 120),
        artists: String(song.artists || '').slice(0, 120),
        cover: cover.slice(0, 500),
        duration,
        position,
        playing: !player.audio.paused && !!player.audio.src,
        source: song.source || '',
      },
    });
  }

  // ---------- 代理解析:搜索 / 歌单 ----------

  _handleSearchRequest(msg) {
    const query = String(msg.query || '').slice(0, 100);
    const requestId = msg.requestId || null;
    const to = msg.from;
    searchAcrossPlatforms(query).then((res) => {
      const items = [];
      for (const s of (res?.songs || []).slice(0, 20)) {
        const canon = toCanonical(s);
        if (!canon.title) continue;
        if (canon.source && canon.songId) this.songCache.set(hintKey(canon.source, canon.songId), s);
        items.push(canon);
      }
      this._send({ type: 'search.result', to, requestId, items });
    }).catch(() => {
      this._send({ type: 'search.result', to, requestId, items: [] });
    });
  }

  _catalogRef(desc) {
    this._catalogSeq += 1;
    const key = `c${this._catalogSeq}`;
    this.catalogRefs.set(key, desc);
    return key;
  }

  /** 房间导入要用的歌单目录：REKG「我的歌单」在线项 + 已登录平台的账号歌单（自建 + 收藏） */
  async _buildPlaylistCatalog() {
    const sections = [];
    let truncated = false;
    let total = 0;
    const MAX_PER_SECTION = 200;
    const MAX_TOTAL = 400;
    // 现有歌单：REKG 的「我的歌单」里保存的在线歌单；本地文件歌单不进房间目录
    try {
      const raw = JSON.parse(localStorage.getItem('vmp.myplaylists.v1') || '[]');
      const items = [];
      if (Array.isArray(raw)) {
        for (const p of raw) {
          if (!p || p.local) continue;
          if (total >= MAX_TOTAL || items.length >= MAX_PER_SECTION) { truncated = true; break; }
          const specialid = String(p.specialid || '').trim();
          if (!specialid) continue;
          let source = String(p.source || '').toLowerCase();
          if (!['kugou', 'netease', 'qq'].includes(source)) {
            if (/^nc:/i.test(specialid)) source = 'netease';
            else if (/^qq:/i.test(specialid)) source = 'qq';
            else source = 'kugou';
          }
          const name = String(p.specialname || '未命名歌单').slice(0, 120);
          const key = this._catalogRef({ kind: 'saved', source, specialid, name, count: Number(p.count) || 0 });
          items.push({ key, name, count: Math.max(0, Number(p.count) || 0), source });
          total += 1;
        }
      }
      if (items.length) sections.push({ id: 'saved', title: 'REKG 我的歌单', source: '', items });
    } catch { /* 我的歌单不可读时仍返回账号歌单 */ }
    for (const source of ['kugou', 'netease', 'qq']) {
      let logged = false;
      try { logged = await platformPlaylists.isAccountLoggedIn(source); } catch { logged = false; }
      if (!logged) continue;
      let lists = [];
      try { lists = await platformPlaylists.getAllAccountPlaylists(source); } catch { lists = []; }
      const items = [];
      for (const p of lists) {
        if (!p || !p.id) continue;
        if (total >= MAX_TOTAL || items.length >= MAX_PER_SECTION) { truncated = true; break; }
        const name = String(p.name || '未命名歌单').slice(0, 120);
        const key = this._catalogRef({
          kind: 'account', source, id: String(p.id), altId: p.altId ? String(p.altId) : '', name, count: Number(p.count) || 0,
        });
        const it = { key, name, count: Math.max(0, Number(p.count) || 0) };
        if (p.owned === true || p.owned === false) it.owned = p.owned;
        items.push(it);
        total += 1;
      }
      sections.push({
        id: `account-${source}`,
        title: `${platformPlaylists.SOURCE_LABEL[source] || source}账号歌单`,
        source,
        items,
      });
    }
    // WS 单条消息上限 128KB:给服务端留余量,按序列化字节数从尾部裁掉
    const budget = 100 * 1024;
    const jsonBytes = (secs) => {
      try { return new TextEncoder().encode(JSON.stringify({ sections: secs })).length; } catch { return 0; }
    };
    while (sections.length && jsonBytes(sections) > budget) {
      let removed = false;
      for (let i = sections.length - 1; i >= 0; i -= 1) {
        if (sections[i].items.length) {
          sections[i].items.pop();
          truncated = true;
          removed = true;
          break;
        }
      }
      if (!removed) break;
    }
    return { sections, truncated };
  }

  async _handlePlaylistCatalogRequest(msg) {
    const requestId = msg.requestId || null;
    const to = msg.from;
    try {
      const catalog = await this._buildPlaylistCatalog();
      this._send({
        type: 'playlist.catalog.result', to, requestId,
        sections: catalog.sections, truncated: catalog.truncated, error: '',
      });
    } catch (e) {
      this._send({
        type: 'playlist.catalog.result', to, requestId,
        sections: [], truncated: false, error: String(e?.message || '歌单列表加载失败'),
      });
    }
    return undefined;
  }

  async _fetchCatalogPlaylist(desc) {
    const source = desc.source;
    if (desc.kind === 'saved') {
      const sid = String(desc.specialid || '');
      if (source === 'netease') {
        const id = sid.replace(/^nc:/i, '');
        const r = await api.getNeteasePlaylist({ neteaseId: id });
        if (r?.error) throw new Error(r.error);
        return { name: r.name || desc.name || '', songs: r.songs || [], total: Number(r.trackCount) || (r.songs || []).length, truncated: !!r.truncated };
      }
      if (source === 'qq') {
        const id = sid.replace(/^qq:/i, '');
        const r = await api.getQqPlaylist({ qqId: id });
        if (r?.error) throw new Error(r.error);
        return { name: r.name || desc.name || '', songs: r.songs || [], total: Number(r.trackCount) || (r.songs || []).length, truncated: !!r.truncated };
      }
      if (/^https?:/i.test(sid)) {
        const r = await api.getPlaylistSongs(sid, sid);
        if (r?.error) throw new Error(r.error);
        return { name: r.name || desc.name || '', songs: r.songs || [], total: desc.count || (r.songs || []).length, truncated: false };
      }
      // 数字 id 的酷狗收藏卡：先走登录态完整接口，失败再退回旧接口
      let r = null;
      try { r = await api.getKugouAccountPlaylistTracks(sid); } catch { r = null; }
      if (!r || r.error || !Array.isArray(r.songs) || !r.songs.length) {
        const old = await api.getPlaylistSongs(sid, '');
        if (old?.error) throw new Error((r && r.error) || old.error);
        return { name: old.name || desc.name || '', songs: old.songs || [], total: desc.count || (old.songs || []).length, truncated: (old.songs || []).length < (desc.count || 0) };
      }
      return { name: desc.name || '', songs: r.songs, total: desc.count || Number(r.total) || r.songs.length, truncated: !!r.truncated || (desc.count > r.songs.length) };
    }
    const id = String(desc.id || '');
    if (source === 'netease') {
      const r = await api.getNeteasePlaylist({ neteaseId: id });
      if (r?.error) throw new Error(r.error);
      return { name: r.name || desc.name || '', songs: r.songs || [], total: Number(r.trackCount) || (r.songs || []).length, truncated: !!r.truncated };
    }
    if (source === 'qq') {
      let r = await api.getQqPlaylist({ qqId: id });
      if (r?.error && desc.altId && desc.altId !== id) {
        const alt = await api.getQqPlaylist({ qqId: desc.altId });
        if (!alt?.error) r = alt;
      }
      if (r?.error) throw new Error(r.error);
      return { name: r.name || desc.name || '', songs: r.songs || [], total: Number(r.trackCount) || (r.songs || []).length, truncated: !!r.truncated };
    }
    if (source === 'kugou') {
      let r = null;
      try { r = await api.getKugouAccountPlaylistTracks(id); } catch { r = null; }
      if ((!r || r.error || !Array.isArray(r.songs) || !r.songs.length) && desc.altId) {
        // 旧路径兜底：有的账号歌单条目带 global_collection_id，可用分享歌单 H5 接口取全量
        const alt = await api.getPlaylistSongs(desc.altId, '');
        if (!alt?.error && alt.songs?.length) r = { songs: alt.songs, name: alt.name || desc.name || '', total: (alt.songs || []).length, truncated: false };
      }
      if (!r || r.error || !Array.isArray(r.songs) || !r.songs.length) {
        // 最后兜底：酷狗旧接口数字 id 只回前 10 首，但至少能导入（会标 truncated）
        const old = await api.getPlaylistSongs(id, '');
        if (!old?.error && old.songs?.length) {
          r = { songs: old.songs, name: old.name || desc.name || '', total: desc.count || old.songs.length, truncated: true };
        }
      }
      if (!r || r.error || !Array.isArray(r.songs) || !r.songs.length) {
        throw new Error((r && r.error) || '酷狗账号歌单读取失败');
      }
      return {
        name: desc.name || r.name || '',
        songs: r.songs,
        total: desc.count || Number(r.total) || r.songs.length,
        truncated: !!r.truncated || (desc.count > r.songs.length),
      };
    }
    throw new Error('不支持的歌单来源');
  }

  async _handlePlaylistRequest(msg) {
    const requestId = msg.requestId || null;
    const to = msg.from;
    const url = String(msg.url || '').trim();
    const ref = String(msg.ref || '').trim();
    const failRes = (error) => this._send({
      type: 'playlist.result', to, requestId, name: '', total: 0, truncated: false, error, items: [],
    });
    try {
      let songs = [];
      let name = '';
      let total = 0;
      let truncated = false;
      if (ref) {
        const desc = this.catalogRefs.get(ref);
        if (!desc) return failRes('歌单列表已过期，请重新打开导入');
        const r = await this._fetchCatalogPlaylist(desc);
        songs = r.songs || [];
        name = r.name || desc.name || '';
        total = Number(r.total) || songs.length;
        truncated = !!r.truncated;
      } else {
        const parsed = api.parsePlaylistInput(url);
        if (!parsed) return failRes('无法识别歌单链接');
        if (parsed.neteaseId || parsed.neteaseUrl) {
          const r = await api.getNeteasePlaylist(parsed);
          if (r?.error) return failRes(r.error);
          songs = r.songs || [];
          name = r.name || '';
          total = Number(r.trackCount) || songs.length;
          truncated = !!r.truncated;
        } else if (parsed.qqId) {
          const r = await api.getQqPlaylist(parsed);
          if (r?.error) return failRes(r.error);
          songs = r.songs || [];
          name = r.name || '';
          total = Number(r.trackCount) || songs.length;
          truncated = !!r.truncated;
        } else if (parsed.qqUrl) {
          return failRes('QQ 音乐短链请用 App 内的「分享 → 复制链接」');
        } else {
          const r = await api.getPlaylistSongs(parsed.id || '', parsed.url || '');
          if (r?.error) return failRes(r.error);
          songs = r.songs || [];
          name = r.name || '';
          total = songs.length;
        }
      }
      const items = [];
      for (const s of songs) { // 全量回传:不再截到 100 首(100 只是队列上限,导入列表应展示完整歌单)
        const canon = toCanonical(s);
        if (!canon.title) continue;
        if (canon.source && canon.songId) this.songCache.set(hintKey(canon.source, canon.songId), s);
        items.push(canon);
      }
      // 按 WS 单消息上限分批发送,seq 递增、last 标记末批;房间页累积到末批再渲染
      const batches = Math.max(1, Math.ceil(items.length / PLAYLIST_BATCH_ITEMS));
      for (let b = 0; b < batches; b += 1) {
        this._send({
          type: 'playlist.result',
          to,
          requestId,
          name,
          total: total || songs.length,
          truncated,
          error: '',
          seq: b,
          last: b === batches - 1,
          items: items.slice(b * PLAYLIST_BATCH_ITEMS, (b + 1) * PLAYLIST_BATCH_ITEMS),
        });
      }
    } catch (e) {
      failRes(String(e?.message || '歌单解析失败'));
    }
    return undefined;
  }

  // ---------- 歌词广播(M3) ----------

  _ensureLyricsForCurrent() {
    if (!this._roomMode || !this.room) return;
    const qid = this.room.currentQueueId;
    if (!qid) {
      this._lyricsKey = null;
      return;
    }
    if (this._lyricsKey === qid) return;
    const song = this.resolvedSongs.get(qid);
    if (!song) return; // 等解析完成后的 room.state 再触发
    this._lyricsKey = qid;
    const base = hintKey(song.source || 'kugou', songHintId(song) || qid);
    const useAi = isTransOn();
    const key = useAi ? `${base}#ai` : base;
    if (this.lyricsCache.has(key)) {
      this._sendLyrics(qid, this.lyricsCache.get(key));
      return;
    }
    const sendIfCurrent = (data) => { if (this.room && this.room.currentQueueId === qid) this._sendLyrics(qid, data); };
    this._loadLyricFor(song).then((data) => {
      this._putLyricsCache(base, data);
      sendIfCurrent(data);
      if (!useAi) return;
      // AI 译文异步补齐(与单人版同一开关 / 同一缓存的翻译服务),补齐后再广播一次
      this._translateRoomLyrics(song, data).then((translated) => {
        if (translated === data) return; // 未翻译(开关关了 / 无需翻 / 失败):原文已经发过
        this._putLyricsCache(key, translated);
        if (isTransOn()) sendIfCurrent(translated);
      });
    }).catch(() => {
      sendIfCurrent({ static: false, lines: [] });
    });
  }

  _putLyricsCache(key, data) {
    if (!key || !data) return;
    if (this.lyricsCache.has(key)) this.lyricsCache.delete(key);
    if (this.lyricsCache.size >= 80) {
      const first = this.lyricsCache.keys().next().value;
      this.lyricsCache.delete(first);
    }
    this.lyricsCache.set(key, data);
  }

  /** 房主切换 AI 译文开关:清掉当前曲目的歌词缓存并重新广播(关闭时只保留接口自带译文) */
  _onTransChanged() {
    if (!this._roomMode || !this.room) return;
    const qid = this.room.currentQueueId;
    if (!qid) return;
    const song = this.resolvedSongs.get(qid);
    if (song) {
      const base = hintKey(song.source || 'kugou', songHintId(song) || qid);
      this.lyricsCache.delete(base);
      this.lyricsCache.delete(`${base}#ai`);
    }
    this._lyricsKey = null;
    this._ensureLyricsForCurrent();
  }

  /**
   * 房间页的 AI 译文:判据与 LyricsView._maybeTranslate 完全一致
   * (接口自带双语覆盖率 ≥60% 就不再翻;中文歌不翻;只补空缺行)。
   * 返回新的 data(不修改传入对象),失败静默保留原文。
   */
  async _translateRoomLyrics(song, data) {
    if (!data || data.static || !Array.isArray(data.lines) || !data.lines.length) return data;
    if (!isTransOn()) return data;
    const lines = data.lines.slice(0, 400).map((l) => ({
      time: l.time,
      text: String(l.text || ''),
      ...(l.trans ? { trans: l.trans } : {}),
    }));
    const total = lines.length;
    const have = lines.filter((l) => l.trans).length;
    if (have >= Math.max(2, Math.ceil(total * 0.6))) return data;
    const need = lines.filter((l) => !l.trans).map((l) => l.text);
    if (!needsTranslation(need)) return data;
    let r = null;
    try { r = await translateLines(song, lines.map((l) => l.text)); } catch { r = null; }
    if (!r?.ok) return data;
    let filled = 0;
    lines.forEach((l, i) => {
      if (!l.trans && r.translations[i]) {
        l.trans = r.translations[i];
        l.aiTrans = true;
        filled += 1;
      }
    });
    return filled ? { static: false, lines } : data;
  }

  async _loadLyricFor(song) {
    let lyric = '';
    if (song.source === 'netease' && song.id != null) {
      const r = await netease.getNeteaseLyric(song.id);
      lyric = r.lyric ? (r.tlyric ? `${r.lyric}\n${r.tlyric}` : r.lyric) : '';
    } else if (song.source === 'qq' && song.id != null) {
      const r = await qq.getQqLyric(song.id);
      lyric = r.lyric ? (r.trans ? `${r.lyric}\n${r.trans}` : r.lyric) : '';
    } else {
      const meta = await api.searchLyric(song);
      if (meta) lyric = await api.getLyric(meta.id, meta.accesskey);
    }
    let lines = parseLRC(lyric);
    let isStatic = false;
    if (!lines.length) {
      const plain = parsePlainLyric(lyric);
      if (plain.length) {
        lines = plain;
        isStatic = true;
      }
    }
    const name = String(song.name || '');
    const artists = String(song.artists || '');
    lines = lines.filter((l) => {
      const t = String(l.text || '');
      return !(t === name || t === `${name} - ${artists}` || t === `${artists} - ${name}`);
    });
    return { lines, static: isStatic };
  }

  _sendLyrics(queueId, data) {
    const lines = (Array.isArray(data?.lines) ? data.lines : []).slice(0, 400).map((l) => {
      const out = {
        time: typeof l.time === 'number' && Number.isFinite(l.time) ? l.time : null,
        text: String(l.text || '').slice(0, 500),
      };
      if (l.trans) out.trans = String(l.trans).slice(0, 500);
      return out;
    }).filter((l) => l.text);
    this._send({ type: 'lyrics.update', queueId, static: !!data?.static, lines });
  }

  // ---------- WebRTC 推流 ----------

  _syncPeers() {
    if (!this.room || !this.you || this.room.hostId !== this.you.id) {
      this._closeAllPeers();
      return;
    }
    const alive = new Set(this.room.members.map((m) => m.id));
    for (const id of [...this.peers.keys()]) {
      if (!alive.has(id)) this._closePeer(id);
    }
    for (const m of this.room.members) {
      if (m.id !== this.you.id && !this.peers.has(m.id)) this._makeOffer(m.id);
    }
  }

  async _makeOffer(memberId) {
    if (this.peers.has(memberId)) return;
    let pc;
    try {
      pc = new RTCPeerConnection({ iceServers: this.iceServers || [] });
    } catch {
      return;
    }
    const peer = { pc, pendingIce: [], restarts: 0, restartTimer: null };
    this.peers.set(memberId, peer);
    pc.onicecandidate = (ev) => {
      if (!ev.candidate) return;
      const cand = ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate;
      this._send({ type: 'signal', to: memberId, data: { kind: 'ice', candidate: cand } });
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') {
        if (peer.restarts < 3) {
          peer.restarts += 1;
          clearTimeout(peer.restartTimer);
          peer.restartTimer = setTimeout(() => { this._renegotiate(memberId).catch(() => {}); }, 600);
        }
      } else if (pc.connectionState === 'connected') {
        peer.restarts = 0;
      } else if (pc.connectionState === 'closed') {
        this._closePeer(memberId);
      }
      this._emitChange();
    };
    try {
      const tracks = this.stream ? this.stream.getAudioTracks() : [];
      for (const track of tracks) pc.addTrack(track, this.stream);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this._send({ type: 'signal', to: memberId, data: { kind: 'offer', sdp: pc.localDescription?.sdp || offer.sdp } });
    } catch {
      this._closePeer(memberId);
    }
    this._emitChange();
  }

  async _renegotiate(memberId) {
    const peer = this.peers.get(memberId);
    if (!peer) return;
    try {
      if (typeof peer.pc.restartIce === 'function') peer.pc.restartIce();
      const offer = await peer.pc.createOffer({ iceRestart: true });
      await peer.pc.setLocalDescription(offer);
      this._send({ type: 'signal', to: memberId, data: { kind: 'offer', sdp: peer.pc.localDescription?.sdp || offer.sdp } });
    } catch { /* ignore */ }
  }

  _handleSignal(msg) {
    const peer = this.peers.get(msg.from);
    if (!peer) return;
    const data = msg.data || {};
    if (data.kind === 'answer' && data.sdp) {
      peer.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp }).then(() => {
        for (const c of peer.pendingIce.splice(0)) peer.pc.addIceCandidate(c).catch(() => {});
      }).catch(() => {});
      return;
    }
    if (data.kind === 'ice' && data.candidate) {
      if (peer.pc.remoteDescription) peer.pc.addIceCandidate(data.candidate).catch(() => {});
      else peer.pendingIce.push(data.candidate);
    }
  }

  _closePeer(id) {
    const peer = this.peers.get(id);
    if (!peer) return;
    this.peers.delete(id);
    try {
      clearTimeout(peer.restartTimer);
      peer.pc.onconnectionstatechange = null;
      peer.pc.onicecandidate = null;
      peer.pc.close();
    } catch { /* ignore */ }
    this._emitChange();
  }

  _closeAllPeers() {
    let had = 0;
    for (const id of [...this.peers.keys()]) {
      const peer = this.peers.get(id);
      this.peers.delete(id);
      had += 1;
      try { clearTimeout(peer.restartTimer); peer.pc.close(); } catch { /* ignore */ }
    }
    if (had) this._emitChange();
  }

  _releaseStream() {
    try { player.releaseCapture(); } catch { /* ignore */ }
    this.stream = null;
  }

  _resetRoomState() {
    if (this._resolveTimer) {
      clearTimeout(this._resolveTimer);
      this._resolveTimer = null;
    }
    this._resolveQueue = [];
    this._resolving.clear();
    this.resolvedSongs.clear();
    this.songCache.clear();
    this.lyricsCache.clear();
    this._lyricsKey = null;
    this.catalogRefs.clear();
    this._catalogSeq = 0;
    this.mirrorToken = null;
    this._stopPing();
    if (this._pendingState) {
      clearTimeout(this._stateTimer);
      const p = this._pendingState;
      this._pendingState = null;
      p.reject(new Error('已取消'));
    }
    const wasRoom = this._roomMode || !!this._solo;
    this._roomMode = false;
    try { player.setAutoNextOnEnd(true); } catch { /* ignore */ }
    // 只在真的进过房间时动播放器:建房失败/连接失败不能清掉单人队列
    if (wasRoom) {
      try { player.clear(); } catch { /* ignore */ }
      if (this._solo) {
        try { player.setPlayMode(this._solo.playMode || 'order'); } catch { /* ignore */ }
        try { player.restoreQueue(this._solo.songs || [], this._solo.index); } catch { /* ignore */ }
      }
    }
    this._solo = null;
    this.room = null;
    this.you = null;
    this._lastMetaAt = 0;
    this._releaseStream();
  }

  /** 主动离开房间(结束推流) */
  leave() {
    if (this._pendingState) {
      clearTimeout(this._stateTimer);
      const p = this._pendingState;
      this._pendingState = null;
      p.reject(new Error('已取消'));
    }
    this._send({ type: 'room.leave' });
    this._stopPing();
    const sock = this.ws;
    this.ws = null;
    if (sock) {
      sock.onclose = null;
      try { sock.close(); } catch { /* ignore */ }
    }
    this._closeAllPeers();
    this._resetRoomState();
    this._emitChange();
  }

  _dropRoom() {
    this._closeAllPeers();
    this._resetRoomState();
    this._emitChange();
  }
}

export const partyHost = new PartyHost();
